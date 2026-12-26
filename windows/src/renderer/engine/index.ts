import { type EditParameters, type Point, type Size, clone } from '../../shared/params.ts'
import { p3ToSRGB, rawGain, rawTone, srgbToAdobe, srgbToP3 } from '../../shared/color.ts'
import { mat3, resolveGeometry } from '../../shared/geometry.ts'
import type { ExportColorSpace, Level, PhotoInfo, PixelBuffer, Viewport } from '../../shared/api.ts'
import { clip, GPU, grow, type Img, outer, overlaps, type R } from './gl.ts'
import { Checkpoints, PhotoImpl, type Pixels } from './photo.ts'
import { makeSpace, Pipeline, type Plan, type Space, type Wide } from './pipeline.ts'
import { computeScopes } from './scopes.ts'
import { type Engine, type Photo, plainOptions, type RenderOptions, type ScopeData } from './types.ts'

const background = [0.09, 0.09, 0.095]
const linear = (v: number) => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
const reductions = [0.25, 0.3536, 0.5, 0.7071, 1]
const frameBudget = 40       // 拖动时一帧最多花多少毫秒，估计会超过就先画粗略的
const settle = 250           // 停手多少毫秒后换回精细画面

export function createEngine(canvas: HTMLCanvasElement): WebGLEngine { return new WebGLEngine(canvas) }

export class WebGLEngine implements Engine {
  onNeedsRedraw: (() => void) | null = null
  private canvas: HTMLCanvasElement
  private gl: WebGL2RenderingContext
  private pipe: Pipeline
  private gamut = matchMedia('(color-gamut: p3)')
  private current: PhotoImpl | null = null
  private photos = new Set<PhotoImpl>()
  /** 最近一次整幅画面是怎么算的，示波器接着用它的中间结果 */
  private fitted: { photo: PhotoImpl; space: Space; slot: Checkpoints } | null = null
  /** 实测的速度：每一步、每百万像素多少毫秒 */
  private cost = 0
  private measuring = false
  private lastDraw = 0
  private coarse = 0          // 正在用的粗略比例；0 = 精细。一次拖动期间不变，这样中间结果才能重复使用
  private refine: ReturnType<typeof setTimeout> | undefined
  /** 显卡设备重置期间为未完成状态；导出等异步任务等它恢复后接着做 */
  private ready = Promise.resolve()

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas
    const gl = canvas.getContext('webgl2', { alpha: false, antialias: false, depth: false, powerPreference: 'high-performance' })
    if (!gl) throw new Error('这台电脑的显卡或驱动不支持 WebGL 2')
    this.gl = gl
    this.pipe = new Pipeline(new GPU(gl))
    let restored = () => {}
    canvas.addEventListener('webglcontextlost', e => {
      e.preventDefault()       // 不拦下来的话浏览器不会再恢复
      this.ready = new Promise(f => { restored = f })
      for (const p of this.photos) this.pipe.freePhoto(p)
      this.pipe.gpu.dead = true
    })
    canvas.addEventListener('webglcontextrestored', () => {
      const { luts } = this.pipe
      this.pipe = new Pipeline(new GPU(gl))
      for (const [k, l] of luts) this.pipe.luts.set(k, { ...l, tex: null })
      restored()
      this.onNeedsRedraw?.()
    })
  }

  createPhoto(info: PhotoInfo, load: (level: Level) => Promise<PixelBuffer>): PhotoImpl {
    const p = new PhotoImpl(info, load, p => {
      this.photos.delete(p)
      this.pipe.freePhoto(p)
      this.pipe.gpu.trim()
      if (this.current === p) this.current = null
      if (this.fitted?.photo === p) this.fitted = null
    })
    this.photos.add(p)
    return p
  }

  // ---------- 显示 ----------

  /** 换一张照片时，上一张占用的显存就不用留了 */
  private focus(photo: PhotoImpl) {
    if (this.current === photo) return
    if (this.current) this.pipe.freePhoto(this.current)
    this.pipe.gpu.trim()
    this.current = photo
  }

  /** zpx：一个图像像素占多少屏幕像素。显示用不了那么多像素时缩小了再算，4K 窗口里看几千万像素的照片也不会慢 */
  private pick(photo: PhotoImpl, zpx: number): Space | null {
    const long = Math.max(photo.fullSize.width, photo.fullSize.height)
    const proxyScale = (photo.data('proxy')?.buf.width ?? 0) / photo.fullSize.width || Math.min(1, 3072 / long)
    const want: Level = zpx > proxyScale * 1.05 ? 'full' : 'proxy'
    if (!photo.has(want) && !photo.failed.has(want)) {
      photo.load(want).then(() => { if (this.current === photo) this.onNeedsRedraw?.() }, e => console.error(e))
    }
    const px = photo.data(want) ?? photo.data(want === 'full' ? 'proxy' : 'full') ?? photo.data('thumb')
    return px ? this.reduced(photo, px, zpx) : null
  }
  private reduced(photo: PhotoImpl, px: Pixels, zpx: number): Space {
    const have = px.buf.width / photo.fullSize.width, long = Math.max(px.buf.width, px.buf.height)
    return makeSpace(photo, px, reductions.find(r => have * r >= zpx * 1.2 && long * r >= 1536) ?? 1)
  }

  private resize(view: { width: number; height: number; dpr: number }): boolean {
    const { gl, canvas } = this, w = Math.max(1, Math.round(view.width * view.dpr)), h = Math.max(1, Math.round(view.height * view.dpr))
    if (canvas.width !== w) canvas.width = w
    if (canvas.height !== h) canvas.height = h
    const space = this.gamut.matches ? 'display-p3' : 'srgb'
    if (gl.drawingBufferColorSpace !== space) gl.drawingBufferColorSpace = space
    return !gl.isContextLost()
  }

  clear(view: { width: number; height: number; dpr: number }): void {
    if (!this.resize(view)) return
    const { gl } = this
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    // 三个分量几乎相等，P3 与 sRGB 的编码值相差不到 0.1 个灰阶
    gl.clearColor(background[0], background[1], background[2], 1)
    gl.clear(gl.COLOR_BUFFER_BIT)
  }

  draw(photo: Photo, params: EditParameters, view: { width: number; height: number; dpr: number; viewport: Viewport }, opt: RenderOptions): void {
    const p = photo as PhotoImpl, zpx = view.viewport.zoom * view.dpr
    this.focus(p)
    clearTimeout(this.refine)
    let space = this.pick(p, zpx)
    if (!space) return this.clear(view)
    if (!this.resize(view)) return
    let plan = this.pipe.plan(p, params, opt, space), at = this.locate(plan, view)
    if (!at) return this.clear(view)
    let slot = at.partial ? p.zoomed : p.fit, work = this.pipe.pending(plan, at.r, slot) * at.r.w * at.r.h / 1e6

    // 显卡慢、参数又多时，连续拖动期间先用较低的分辨率算，停手后再补一张精细的
    const dragging = performance.now() - this.lastDraw < settle, ms = work * this.cost, have = space.W / space.pixels.buf.width
    if (work === 0 || !dragging) this.coarse = 0
    else if (!this.coarse && ms > frameBudget) {
      const options = reductions.filter(r => r < have && r > have * 0.3).reverse()
      this.coarse = options.find(r => ms * (r / have) ** 2 <= frameBudget) ?? options.at(-1) ?? 0
    }
    if (this.coarse) {
      space = makeSpace(p, space.pixels, this.coarse)
      plan = this.pipe.plan(p, params, opt, space)
      at = this.locate(plan, view)
      if (!at) return this.clear(view)
      slot = p.quick
      work = this.pipe.pending(plan, at.r, slot) * at.r.w * at.r.h / 1e6
      this.refine = setTimeout(() => { this.lastDraw = 0; this.onNeedsRedraw?.() }, settle)
    } else p.quick.clear()
    if (!at.partial) { p.zoomed.clear(); this.fitted = { photo: p, space, slot } }

    const img = this.pipe.render(plan, at.r, slot)
    const wide = this.gl.drawingBufferColorSpace === 'display-p3', uTo = wide ? srgbToP3 : mat3.identity
    const uBg = background.map(linear)
    this.present(img, plan, at, { uTo, uBg: wide ? [0, 1, 2].map(i => uTo[i * 3] * uBg[0] + uTo[i * 3 + 1] * uBg[1] + uTo[i * 3 + 2] * uBg[2]) : uBg })
    img.release()
    this.lastDraw = performance.now()
    if (work > 0 && !this.measuring) this.measure(work)
  }

  private async measure(work: number) {
    this.measuring = true
    const t = performance.now()
    await this.pipe.gpu.finished()
    const c = (performance.now() - t) / work
    this.cost = this.cost ? (this.cost + c) / 2 : c
    this.measuring = false
  }

  /** 画面落在画布的什么位置、需要算成品的哪一块。完全看不见时返回 null */
  private locate(plan: Plan, { dpr, viewport: vp }: { dpr: number; viewport: Viewport }): { x: number; y: number; k: number; r: R; partial: boolean } | null {
    const { width: cw, height: ch } = this.canvas, zpx = vp.zoom * dpr, k = zpx / plan.scale     // k：一个成品像素占多少屏幕像素
    let x = (vp.pane.x + vp.pane.width / 2) * dpr - vp.center.x * plan.size.width * zpx
    let y = (vp.pane.y + vp.pane.height / 2) * dpr - vp.center.y * plan.size.height * zpx - plan.yShift * k
    if (Math.abs(k - 1) < 1e-3) { x = Math.round(x); y = Math.round(y) }      // 100% 时像素对齐，画面才是锐利的
    const all: R = { x: 0, y: 0, w: plan.W, h: plan.H }
    const seen = grow(outer(-x / k, -y / k, (cw - x) / k, (ch - y) / k), k < 1 ? Math.ceil(2 / k) + 1 : 2)
    if (!overlaps(seen, all)) return null
    const c = clip(seen, plan.W, plan.H)
    if (c.w * c.h >= all.w * all.h * 0.6) return { x, y, k, r: all, partial: false }
    // 只看得到一小部分时只算那部分。范围对齐到 256，小幅平移就不用重算
    const lo = (v: number) => Math.floor(v / 256) * 256, hi = (v: number) => Math.ceil(v / 256) * 256
    const r = { x: lo(c.x), y: lo(c.y), w: hi(c.x + c.w) - lo(c.x), h: hi(c.y + c.h) - lo(c.y) }
    return { x, y, k, r: clip(r, plan.W, plan.H), partial: true }
  }

  private present(img: Img, plan: Plan, at: { x: number; y: number; k: number }, u: { uTo: readonly number[]; uBg: number[] }) {
    const { gpu } = this.pipe, uSize = [plan.W, plan.H], step = 1 / at.k
    if (step <= 1.001) {
      gpu.run('view', null, { ...u, uS: img, uSize, uMap: [step, step, -at.x * step, -at.y * step], uNearest: at.k >= 2 && plan.scale > 0.999 })     // 放大到 200% 以上时显示真实像素格
      return
    }
    const rows = gpu.image({ x: 0, y: img.y, w: this.canvas.width, h: img.h }, 'rgba16f'), flags = { uClampEdge: false, uKeepAlpha: false }
    gpu.run('resize', rows, { ...u, ...flags, uS: img, uSize, uSecond: false, uMap: [step, -at.x * step] })
    gpu.run('resize', null, { ...u, ...flags, uS: rows, uSize, uSecond: true, uMap: [step, -at.y * step] })
    rows.release()
  }

  // ---------- 位图与示波器 ----------

  /** 把成品缩到 w×h 并编码成 8 位 sRGB。alpha：保留透明度；否则叠在黑底上 */
  private shrink(img: Img, plan: Plan, w: number, h: number, scale: number, alpha: boolean): Img {
    const { gpu } = this.pipe, out = gpu.image({ x: 0, y: 0, w, h }, 'rgba8')
    const u = { uTo: mat3.identity, uBg: [0, 0, 0], uSize: [plan.W, plan.H], uKeepAlpha: alpha, uClampEdge: true }
    if (scale >= 1) gpu.run('encode8', out, { ...u, uS: img, uAdobe: false })
    else {
      const rows = gpu.image({ x: 0, y: 0, w, h: plan.H }, 'rgba16f')
      gpu.run('resize', rows, { ...u, uS: img, uSecond: false, uMap: [1 / scale, 0] })
      gpu.run('resize', out, { ...u, uS: rows, uSecond: true, uMap: [1 / scale, 0] })
      rows.release()
    }
    return out
  }

  async image(photo: Photo, params: EditParameters, level: Level, maxEdge: number, opt: RenderOptions = plainOptions): Promise<ImageData> {
    const p = photo as PhotoImpl
    await p.load(level)
    await this.ready
    const px = p.data(level)
    if (!px) throw new Error('照片已关闭')
    // 要的图远小于原图时不必按原尺寸算
    const long = Math.max(p.fullSize.width, p.fullSize.height), space = level === 'full' && long > maxEdge ? this.reduced(p, px, maxEdge / long) : makeSpace(p, px)
    const plan = this.pipe.plan(p, params, opt, space), k = Math.min(1, maxEdge / Math.max(plan.W, plan.H))
    const w = Math.max(1, Math.floor(plan.W * k)), h = Math.max(1, Math.floor(plan.H * k))
    const img = this.pipe.render(plan, { x: 0, y: 0, w: plan.W, h: plan.H }, null), small = this.shrink(img, plan, w, h, k, true)
    img.release()
    if (p !== this.current) this.pipe.freePhoto(p)       // 图库缩略图：画完就放
    try { return new ImageData(new Uint8ClampedArray((await this.pipe.gpu.read(small)).buffer as ArrayBuffer), w, h) }
    finally { small.release() }
  }

  async scopes(photo: Photo, params: EditParameters): Promise<ScopeData | null> {
    const p = photo as PhotoImpl
    if (!p.has('proxy') && !p.has('full')) await p.load('proxy')
    await this.ready
    const px = p.data('proxy') ?? p.data('full')
    if (!px || p.disposed) return null
    // 与适应窗口时的画面用同一份中间结果，多数时候只需要再缩小一次
    const f = this.fitted?.photo === p && this.fitted.space.pixels === px ? this.fitted : { space: this.reduced(p, px, 0), slot: p.fit }
    const plan = this.pipe.plan(p, params, plainOptions, f.space)
    if (plan.W <= 1 || plan.H <= 1) return null
    const k = Math.min(1, 256 / Math.max(plan.W, plan.H)), w = Math.max(2, Math.trunc(plan.W * k)), h = Math.max(2, Math.trunc(plan.H * k))
    const img = this.pipe.render(plan, { x: 0, y: 0, w: plan.W, h: plan.H }, f.slot), small = this.shrink(img, plan, w, h, k, false)
    img.release()
    try { return computeScopes(await this.pipe.gpu.read(small) as Uint8Array, w, h) }
    catch { return null }                                // 显卡设备重置：恢复后会重画，也会重新请求
    finally { small.release() }
  }

  sampleColor(photo: Photo, params: EditParameters, at: Point): [number, number, number] | null {
    const p = photo as PhotoImpl, buf = (p.data('proxy') ?? p.data('full') ?? p.data('thumb'))?.buf
    if (!buf || buf.width < 3 || buf.height < 3) return null
    const unit = (v: number) => Math.min(Math.max(v, 0), 1), info = p.info.raw
    const x0 = Math.floor(unit(at.x) * (buf.width - 3)), y0 = buf.height - 3 - Math.floor((1 - unit(at.y)) * (buf.height - 3)), sum = [0, 0, 0]
    for (let y = y0; y < y0 + 3; y++) for (let x = x0; x < x0 + 3; x++) {
      const i = (y * buf.width + x) * buf.channels, v = [0, 1, 2].map(k => buf.data[i + k])
      const mul = (m: readonly number[], c: number[]) => [0, 1, 2].map(k => m[k * 3] * c[0] + m[k * 3 + 1] * c[1] + m[k * 3 + 2] * c[2])
      let c: number[]
      if (buf.encoding === 'camera16' && info) {
        const g = rawGain(info, params.color), white = Math.max(info.baseGain, 1), gain = info.baseGain * 2 ** params.light.exposure
        c = mul(info.camToSRGB, v.map((n, k) => n / 65535 / info.whiteLevel * g[k])).map(n => rawTone(n * gain, params.raw, white))
      } else if (buf.encoding === 'p3_16') c = mul(p3ToSRGB, v.map(n => linear(n / 65535)))
      else c = v.map(n => linear(n / 255))
      c.forEach((n, k) => { sum[k] += n / 9 })
    }
    const [r, g, b] = sum.map(n => Math.max(n, 0) ** (1 / 2.2))
    return [r, g, b]
  }

  // ---------- LUT ----------

  private lutVersion = 0
  setLUT(path: string, lut: { size: number; rgb: Float32Array } | null): void {
    const { luts, gpu } = this.pipe, old = luts.get(path)
    if (old?.tex) gpu.gl.deleteTexture(old.tex.id)
    if (lut) luts.set(path, { ...lut, version: ++this.lutVersion, tex: null }); else luts.delete(path)
  }
  hasLUT(path: string) { return this.pipe.luts.has(path) }

  // ---------- 导出 ----------

  exportSize(photo: Photo, params: EditParameters): Size {
    const { width, height } = resolveGeometry(params.geometry, photo.fullSize).outputSize
    return { width: Math.max(1, Math.round(width)), height: Math.max(1, Math.round(height)) }
  }

  /** tile：分块边长，只有测试时才指定 */
  async exportRows(photo: Photo, params: EditParameters, o: { colorSpace: ExportColorSpace; sixteenBit: boolean; tile?: number },
                   sink: (rows: Uint8Array | Uint16Array, done: number) => Promise<void>): Promise<void> {
    const p = photo as PhotoImpl, q = clone(params), deep = o.sixteenBit       // 导出是异步的，期间界面可能会改参数
    const encode = { uTo: { sRGB: mat3.identity, displayP3: srgbToP3, adobeRGB: srgbToAdobe }[o.colorSpace], uAdobe: o.colorSpace === 'adobeRGB', uKeepAlpha: false }
    for (const m of q.masks) m.id += ' 导出'       // 画笔位图按 id 缓存，别和界面上正在画的那份互相覆盖
    // 范围蒙版要反复读取未调整的画面，存一份
    const slot = q.masks.some(m => m.enabled && (m.kind === 'luminance' || m.kind === 'color')) ? new Checkpoints('base') : null
    const wide: Wide = new Map(), drop = () => { for (const b of wide.values()) b.img.release(); wide.clear() }
    let prepared: Pipeline | null = null
    p.pins++
    try {
      await p.load('full')
      const px = p.data('full')
      if (!px) throw new Error('照片已关闭')
      const plan = () => this.pipe.plan(p, q, plainOptions, makeSpace(p, px))
      /** 在选定的精度下同步执行一段绘制；两段之间界面可以照常重画 */
      const section = <T>(f: () => T): T => { this.pipe.setDeep(deep); try { return f() } finally { this.pipe.setDeep(false) } }

      await this.ready
      const { W, H } = plan(), source = [px.buf.width, px.buf.height] as const
      let tile = o.tile ?? this.tileSize(plan(), deep, null), sweep = !o.tile && tile < 2048
      const render = async (r: R) => {
        for (;;) {
          await this.ready
          const { pipe } = this
          let out: Img | undefined
          try {
            if (sweep && prepared !== pipe) {
              drop()
              const steps = pipe.prepare(plan, ...source, wide)
              // 等的是上上步，这样显卡手里总有一步在排队，不会空转
              for (let last = Promise.resolve(); !section(() => steps.next()).done;) { await last; last = pipe.gpu.finished() }
              prepared = pipe
            }
            out = section(() => {
              const img = pipe.render(plan(), r, slot, wide), out = pipe.gpu.image(r, deep ? 'rgba16ui' : 'rgba8')
              pipe.gpu.run(deep ? 'encode16' : 'encode8', out, { ...encode, uS: img })
              img.release(); slot?.clear(); return out
            })
            return await pipe.gpu.read(out)
          } catch (e) {
            if (!pipe.gpu.dead && !this.gl.isContextLost()) throw e
            await new Promise(f => setTimeout(f, 50))       // 设备重置：等浏览器发出通知，恢复后重算这一块
          } finally { out?.release() }
        }
      }

      this.pipe.setLean(true)
      if (sweep) {
        await render({ x: 0, y: 0, w: 1, h: 1 })            // 先把整幅的模糊图备好，再决定块能取多大
        tile = this.tileSize(plan(), deep, wide)
      }
      for (let y = 0; y < H; y += tile) {
        const h = Math.min(tile, H - y), rows = deep ? new Uint16Array(W * h * 3) : new Uint8Array(W * h * 3)
        for (let x = 0; x < W; x += tile) {
          const w = Math.min(tile, W - x), data = await render({ x, y, w, h })
          for (let j = 0, i = 0; j < h; j++) for (let n = (j * W + x) * 3, end = n + w * 3; n < end; n += 3, i += 4) {
            rows[n] = data[i]; rows[n + 1] = data[i + 1]; rows[n + 2] = data[i + 2]
          }
        }
        // 每次最多交出 16 MB：这些数据还要跨进程传递。必须用 slice 复制，传 subarray 会把整块缓冲区都带上
        const step = Math.max(1, Math.floor((16 << 20) / (W * 3 * rows.BYTES_PER_ELEMENT)))
        for (let j = 0; j < h; j += step) await sink(h <= step ? rows : rows.slice(j * W * 3, (j + step) * W * 3), (y + Math.min(j + step, h)) / H)
      }
    } finally {
      drop()
      this.pipe.setLean(false)
      p.unpin()
      if (p !== this.current) this.pipe.freePhoto(p)
      this.pipe.gpu.trim()
    }
  }

  /** 块越大，边缘的重复计算越少；但算上模糊等需要的边距后，纹理不能太大 */
  private tileSize(plan: Plan, deep: boolean, wide: Wide | null): number {
    const limit = Math.min(deep ? 2560 : 3072, this.pipe.gpu.maxSize)
    return [2048, 1536, 1024, 768].find(t => {
      const r = this.pipe.footprint(plan, clip({ x: Math.floor((plan.W - t) / 2), y: Math.floor((plan.H - t) / 2), w: t, h: t }, plan.W, plan.H), wide)
      return Math.max(r.w, r.h) <= limit
    }) ?? 512
  }
}
