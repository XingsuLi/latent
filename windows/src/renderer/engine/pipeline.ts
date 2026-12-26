// 渲染管线：把参数翻译成一串绘制步骤，对应 macOS 版的 Renderer.swift。
// 每一步都能只算任意一个矩形：从要显示的区域往回推出每一步需要多大的输入，再从头往后算。
import { defaults, same, type EditParameters, type Mask, type Size, type Wheel } from '../../shared/params.ts'
import { mat3, resolveGeometry, type Mat3 } from '../../shared/geometry.ts'
import { curveLUT } from '../../shared/curve.ts'
import { p3ToSRGB, rawGain, wbGain } from '../../shared/color.ts'
import { clip, contains, type Format, type GPU, grow, Img, outer, overlaps, type R, type Tex } from './gl.ts'
import type { Checkpoints, PhotoImpl, Pixels } from './photo.ts'
import type { RenderOptions } from './types.ts'

/** 在哪份像素上、以多大的尺寸渲染。W×H 是工作尺寸，可以比像素本身小：显示不需要那么多像素时先缩小再算 */
export interface Space { pixels: Pixels; W: number; H: number; scale: number }

export function makeSpace(photo: PhotoImpl, pixels: Pixels, reduce = 1): Space {
  const W = Math.max(1, Math.round(pixels.buf.width * reduce)), H = Math.max(1, Math.round(pixels.buf.height * reduce))
  return { pixels, W, H, scale: W / photo.fullSize.width }
}

interface Soft { img: Img; f: number }
/** 某一步要用的模糊图 */
interface Blur {
  key: string; sigma: number; alpha: boolean
  pad(r: R): R                      // 要算 r 处的模糊值，上一步得提供多大一块
  source(src: Img, r: R): Img       // 被模糊的图：通常就是上一步的结果
  sourceNeed(r: R): R
  get(src: Img, r: R): Soft
}
/** 导出时预先算好的整幅模糊图，见 prepare */
export type Wide = Map<string, Soft>

interface Stage {
  key: string
  blur?: Blur
  mark?: string                                             // 结果存进存档时用的名字
  need(r: R): R                                             // 算出 r 需要上一步的哪块区域
  run(src: Img, r: R, before: (r: R) => Img): Img           // before：上一步在别处的结果（只有污点修复用得到）
}
type Add = (key: unknown, need: Stage['need'], run: Stage['run'], blur?: Blur) => void
export interface Plan {
  stages: Stage[]
  W: number; H: number     // 成品在工作尺寸下的像素数
  size: Size               // 成品的全分辨率尺寸
  scale: number
  yShift: number           // 高度取整的余数。macOS 版以左下角对齐，差的那不到一个像素都留在顶部
}

const tileSize = 512, apron = 3          // 每块多带 3 像素边，缩小时在块边界上也能取到邻居
const curveSamples = 1024

function erf(x: number): number {
  const t = 1 / (1 + 0.3275911 * Math.abs(x))
  const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x)
  return x < 0 ? -y : y
}

/** 模糊分几档缩小、缩小后用多大的高斯核。缩小（面积平均）与放大（B 样条）本身带来的模糊要从 sigma 里扣掉 */
function blurSetup(sigma: number) {
  let f = 1
  while (sigma / f >= 4) f *= 2
  const s = f === 1 ? sigma : Math.sqrt((sigma * sigma + 1 / 12 - (f * f - 1) / 12) / (f * f) - 5 / 12)
  return { f, s, radius: Math.ceil(s * 3.3) }
}
const blurPad = (sigma: number) => { const { f, radius } = blurSetup(sigma); return f === 1 ? radius : f * (radius + 3) }

/** B 样条放大 r 处的像素需要缩小图的哪些格子 */
function cells(r: R, f: number): R {
  const x = Math.floor(r.x / f) - 2, y = Math.floor(r.y / f) - 2
  return { x, y, w: Math.floor((r.x + r.w - 1) / f) + 3 - x, h: Math.floor((r.y + r.h - 1) / f) + 3 - y }
}

/** 按像素面积积分的高斯权重，相邻两个合并成一次线性采样 */
function blurTaps(s: number, radius: number): number[] {
  const w = Array.from({ length: radius + 2 }, (_, i) => i > radius ? 0 : erf((i + 0.5) / s / Math.SQRT2) - erf((i - 0.5) / s / Math.SQRT2))
  const sum = w[0] + 2 * w.slice(1).reduce((a, b) => a + b, 0), out = [0, w[0] / sum]
  for (let i = 1; i <= radius; i += 2) { const t = w[i] + w[i + 1]; out.push(i + w[i + 1] / t, t / sum) }
  return out
}

function hueRGB(h: number): [number, number, number] {
  const f = (n: number) => { const k = (n + h * 6) % 6; return 1 - Math.max(0, Math.min(k, 4 - k, 1)) }
  return [f(5), f(3), f(1)]
}
function wheelVec(w: Wheel): number[] {
  const [r, g, b] = hueRGB(w.hue), l = 0.2126 * r + 0.7152 * g + 0.0722 * b, k = w.sat * 0.3
  return [(r - l) * k, (g - l) * k, (b - l) * k, w.lum * 0.6]
}

const ring = (v: number[]) => [...v, v[0]]                  // 色相是环形的，末尾接回开头

export class Pipeline {
  readonly gpu: GPU
  /** 高精度模式：中间结果用 32 位浮点（16 位导出） */
  private deep = false
  private tiles = new Map<string, { tex: Tex; rect: R; bytes: number }>()
  private tileBytes = 0
  private tileBudget = 0
  private curve: { key: string; tex: Tex } | null = null
  readonly luts = new Map<string, { size: number; rgb: Float32Array; version: number; tex: Tex | null }>()

  constructor(gpu: GPU) { this.gpu = gpu; this.setLean(false) }

  /** 平时原图小块的缓存要放得下 2400 万像素的 RAW，否则 100% 查看时每帧都要重新上传；导出时把显存让给渲染本身 */
  setLean(on: boolean) { this.tileBudget = (on ? 96 : 320) << 20; this.gpu.poolLimit = (on ? 128 : 256) << 20 }

  setDeep(on: boolean) { this.deep = on && this.gpu.deep; this.gpu.exact = this.deep }
  private get color(): Format { return this.deep ? 'rgba32f' : 'rgba16f' }

  // ---------- 工具 ----------

  private draw(name: string, r: R, u: Parameters<GPU['run']>[2], format = this.color): Img {
    const out = this.gpu.image(r, format)
    this.gpu.run(name, out, u)
    return out
  }

  /** src 必须覆盖 need 向外扩 blurPad(sigma)（画面边缘除外，边缘以外按最外一圈像素延伸） */
  private blur(src: Img, sigma: number, need: R, alpha: boolean): Soft {
    const { f, radius } = blurSetup(sigma), area = f > 1 ? cells(need, f) : need
    const small = f > 1 || alpha ? this.shrink(src, f, f > 1 ? grow(area, radius) : src, alpha) : src.retain()
    return { img: this.gauss(small, sigma, area), f }
  }

  /** 缩小 f 倍。cell 是缩小后的坐标 */
  private shrink(src: Img, f: number, cell: R, alpha: boolean, into?: Img): Img {
    let img = src.retain(), left = f
    do {                              // 大倍数分两次缩：一次最多 8 倍
      const uF = Math.min(left, 8), u = { uS: img, uF, uAlpha: alpha && left === f }
      left /= uF
      const r = { x: cell.x * left, y: cell.y * left, w: cell.w * left, h: cell.h * left }, last = left === 1
      if (last && into) this.gpu.run('down', into, u, { part: cell })
      const next = last && into ? into.retain() : this.draw('down', r, u, src.tex.format)
      img.release(); img = next
    } while (left > 1)
    return img
  }

  /** 横竖两遍高斯。会释放 src */
  private gauss(src: Img, sigma: number, area: R): Img {
    const { f, s, radius } = blurSetup(sigma), uTap = blurTaps(s, radius), uN = uTap.length / 2, format = src.tex.format
    const wide = { x: area.x, y: area.y - radius, w: area.w, h: area.h + 2 * radius }
    const h = this.draw('gauss', f === 1 ? clipTo(wide, src) : wide, { uS: src, uDir: [1, 0], uN, uTap }, format)
    src.release()
    const v = this.draw('gauss', area, { uS: h, uDir: [0, 1], uN, uTap }, format)
    h.release()
    return v
  }

  /** 原图的一小块，按需上传 */
  private tile(px: Pixels, tx: number, ty: number): { tex: Tex; rect: R } {
    const key = `${px.id}/${tx},${ty}`, hit = this.tiles.get(key)
    if (hit) { this.tiles.delete(key); this.tiles.set(key, hit); return hit }
    const { gl } = this.gpu, { width, height, channels, data } = px.buf, int = data instanceof Uint16Array
    const x = Math.max(tx * tileSize - apron, 0), y = Math.max(ty * tileSize - apron, 0)
    const w = Math.min((tx + 1) * tileSize + apron, width) - x, h = Math.min((ty + 1) * tileSize + apron, height) - y
    const id = this.gpu.texture(gl.TEXTURE_2D, false)
    gl.texStorage2D(gl.TEXTURE_2D, 1, int ? (channels === 4 ? gl.RGBA16UI : gl.RGB16UI) : channels === 4 ? gl.RGBA8 : gl.RGB8, w, h)
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, width)
    gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, x)
    gl.pixelStorei(gl.UNPACK_SKIP_ROWS, y)
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, int ? (channels === 4 ? gl.RGBA_INTEGER : gl.RGB_INTEGER) : channels === 4 ? gl.RGBA : gl.RGB,
      int ? gl.UNSIGNED_SHORT : gl.UNSIGNED_BYTE, data)
    for (const k of [gl.UNPACK_ROW_LENGTH, gl.UNPACK_SKIP_PIXELS, gl.UNPACK_SKIP_ROWS]) gl.pixelStorei(k, 0)
    const t = { tex: { id, target: gl.TEXTURE_2D, w, h }, rect: { x, y, w, h }, bytes: w * h * (int ? 8 : 4) }
    this.tiles.set(key, t)
    this.tileBytes += t.bytes
    for (const k of this.tiles.keys()) { if (this.tileBytes <= this.tileBudget) break; this.dropTile(k) }
    return t
  }
  private dropTile(key: string) {
    const t = this.tiles.get(key)!
    this.gpu.gl.deleteTexture(t.tex.id)
    this.tileBytes -= t.bytes
    this.tiles.delete(key)
  }
  /** 放掉一张照片占用的显存，包括原图小块 */
  freePhoto(photo: PhotoImpl) {
    for (const p of Object.values(photo.pixels)) for (const k of [...this.tiles.keys()]) if (k.startsWith(p.id + '/')) this.dropTile(k)
    photo.freeGPU(this.gpu)
  }

  private curveTexture(p: EditParameters): Tex {
    const key = JSON.stringify(p.curves), { gl } = this.gpu
    if (this.curve?.key !== key) {
      if (this.curve) gl.deleteTexture(this.curve.tex.id)
      const id = this.gpu.texture(gl.TEXTURE_2D, false)
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, curveSamples, 1, 0, gl.RGBA, gl.FLOAT, curveLUT(p.curves, curveSamples))
      this.curve = { key, tex: { id, target: gl.TEXTURE_2D, w: curveSamples, h: 1 } }
    }
    return this.curve.tex
  }

  private lutTexture(path: string): Tex {
    const l = this.luts.get(path)!, { gl } = this.gpu, n = l.size
    if (!l.tex) {
      const data = new Float32Array(n ** 3 * 4)
      for (let i = 0; i < n ** 3; i++) for (let k = 0; k < 3; k++) data[i * 4 + k] = Math.min(Math.max(l.rgb[i * 3 + k], 0), 1)
      const id = this.gpu.texture(gl.TEXTURE_3D, true)
      gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGBA16F, n, n, n, 0, gl.RGBA, gl.FLOAT, data)
      l.tex = { id, target: gl.TEXTURE_3D, w: n, h: n }
    }
    return l.tex
  }

  private subjectTexture(photo: PhotoImpl): PhotoImpl['subjectTex'] {
    const s = photo.subject, { gl } = this.gpu
    if (!s) return null
    if (photo.subjectTex?.from !== s) {
      if (photo.subjectTex) gl.deleteTexture(photo.subjectTex.tex.id)
      const id = this.gpu.texture(gl.TEXTURE_2D, true)
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, s.width, s.height, 0, gl.RED, gl.UNSIGNED_BYTE, s.data)
      photo.subjectTex = { from: s, version: (photo.subjectTex?.version ?? 0) + 1, tex: { id, target: gl.TEXTURE_2D, w: s.width, h: s.height } }
    }
    return photo.subjectTex
  }

  // ---------- 原图 ----------

  /** RAW 的曝光、白平衡、影调曲线都在这里做，能用上传感器的全部动态范围 */
  private develop(photo: PhotoImpl, s: Space, p: EditParameters, r: R): Img {
    const { buf } = s.pixels, info = buf.encoding === 'camera16' ? photo.info.raw : null
    const noisy = info && (p.raw.lumaNR > 0 || p.raw.colorNR > 0)
    // 半径按全尺寸像素定义：缩小后的预览里噪点本来就已经平均掉了
    const sigma = Math.max(0.5, 0.8 * s.scale), uReach = [p.raw.lumaNR, 1 + 2 * p.raw.colorNR].map(v => Math.max(0.7, (0.5 + 1.5 * v) * s.scale))
    const near = clip(grow(r, Math.ceil(Math.max(...uReach) * 2) + 1), s.W, s.H), area = noisy ? clip(grow(near, blurPad(sigma)), s.W, s.H) : r
    const out = this.gpu.image(area, this.color), sx = buf.width / s.W, sy = buf.height / s.H
    const tone = { uTone: [p.raw.boost, p.raw.boostShadow, p.raw.edr], uSensorWhite: Math.max(info?.baseGain ?? 1, 1) }
    const uniforms = {
      ...tone, uStep: [sx, sy], uEncoding: { srgb8: 0, p3_16: 1, camera16: 2 }[buf.encoding], uAlpha: buf.channels === 4,
      uGamut: p.raw.gamutMapping, uFinish: !noisy, uMatrix: info ? info.camToSRGB : p3ToSRGB, uGain: info ? rawGain(info, p.color) : [1, 1, 1],
      uWhite: info?.whiteLevel ?? 1, uScale: info ? info.baseGain * 2 ** p.light.exposure : 1,
    }
    // 每个输出像素由它中心所在的那一小块负责
    const range = (at: number, n: number, step: number) => [Math.floor((at + 0.5) * step / tileSize), Math.floor((at + n - 0.5) * step / tileSize)]
    const edge = (t: number, step: number) => Math.ceil(t * tileSize / step - 0.5)
    const [tx0, tx1] = range(area.x, area.w, sx), [ty0, ty1] = range(area.y, area.h, sy)
    for (let ty = ty0; ty <= ty1; ty++) for (let tx = tx0; tx <= tx1; tx++) {
      const x = tx === tx0 ? area.x : edge(tx, sx), y = ty === ty0 ? area.y : edge(ty, sy)
      const part = { x, y, w: (tx === tx1 ? area.x + area.w : edge(tx + 1, sx)) - x, h: (ty === ty1 ? area.y + area.h : edge(ty + 1, sy)) - y }
      const { tex, rect } = this.tile(s.pixels, tx, ty)
      this.gpu.run(buf.data instanceof Uint16Array ? 'develop16' : 'develop8', out,
        { ...uniforms, uT: tex, uTile: [rect.x, rect.y, rect.w, rect.h] }, { part })
    }
    if (!noisy) return out
    const b = this.blur(out, sigma, near, buf.channels === 4)
    const clean = this.draw('rawNoise', r, { ...tone, uS: out, uB: b.img, uBf: b.f, uReach, uAmount: [p.raw.lumaNR, p.raw.colorNR] })
    out.release(); b.img.release()
    return clean
  }

  // ---------- 主管线 ----------

  plan(photo: PhotoImpl, params: EditParameters, opt: RenderOptions, s: Space): Plan {
    const p = opt.original ? { ...photo.defaultParams, geometry: params.geometry } : params
    const { W, H, scale } = s, unit = Math.max(W, H) / 3000     // 半径类参数以"长边 3000 像素"为基准，保证预览与导出一致
    const kernelWB = s.pixels.buf.encoding !== 'camera16', alpha = s.pixels.buf.channels === 4
    const all: R = { x: 0, y: 0, w: W, h: H }
    const pad = (sigma: number) => (r: R) => clip(grow(r, blurPad(sigma)), W, H)
    const asIs = (r: R) => r
    const stages: Stage[] = []
    const add: Add = (key, need, run, blur) => stages.push({ key: (stages.at(-1)?.key ?? '') + '\n' + JSON.stringify(key), need, run, blur })
    const soften = (sigma: number, from?: Pick<Blur, 'source' | 'sourceNeed'>): Blur => {
      const b: Blur = {
        key: `${stages.at(-1)!.key}#${sigma},${!!from}`, sigma, alpha: alpha && !from, source: src => src.retain(), sourceNeed: asIs, ...from,
        pad: r => this.wide?.has(b.key) ? r : b.sourceNeed(pad(sigma)(r)),
        get: (src, r) => {
          const ready = this.wide?.get(b.key)
          if (ready) { ready.img.retain(); return ready }
          const i = b.source(src, pad(sigma)(r)), out = this.blur(i, sigma, r, b.alpha)
          i.release(); return out
        },
      }
      return b
    }
    /** 只需要一张模糊图的步骤 */
    const withBlur = (name: string, b: Blur, u: Record<string, number>) => add([name, u], b.pad, (src, r) => {
      const q = b.get(src, r), out = this.draw(name, r, { uS: src, uB: q.img, uBf: q.f, ...u })
      q.img.release(); return out
    }, b)

    add([s.pixels.id, W, H, kernelWB ? 0 : [p.raw, p.light.exposure, p.color.temperature, p.color.tint]], asIs, (_, r) => this.develop(photo, s, p, r))

    // 1. 镜头校正
    const o = p.optics, half = [W / 2, H / 2]
    if (o.distortion !== 0) {
      const k = o.distortion * 0.3, reach = Math.hypot(W, H) / 2
      add(['distort', k], r => {     // 映射是连续的，边界上的点就决定了范围
        const xs: number[] = [], ys: number[] = []
        for (let i = 0; i <= 64; i++) for (const [x, y] of [[i / 64, 0], [i / 64, 1], [0, i / 64], [1, i / 64]]) {
          const dx = (r.x + r.w * x - W / 2) / reach, dy = (r.y + r.h * y - H / 2) / reach, f = (1 + k * (dx * dx + dy * dy)) / (k > 0 ? 1 + k : 1)
          xs.push(W / 2 + dx * f * reach); ys.push(H / 2 + dy * f * reach)
        }
        return clip(grow(outer(Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)), 2), W, H)
      }, (src, r) => this.draw('distort', r, { uS: src, uC: [...half, reach], uK: k }))
    }
    if (o.caRed !== 0 || o.caBlue !== 0 || o.lensVignette !== 0) {
      const shift = o.caRed !== 0 || o.caBlue !== 0 ? Math.ceil(Math.max(W, H) * 0.004 + 2) : 0
      add(['lens', o.caRed, o.caBlue, o.lensVignette], r => clip(grow(r, shift), W, H),
        (src, r) => this.draw('lens', r, { uS: src, uC: half, uK: [o.caRed * 0.004, o.caBlue * 0.004], uV: o.lensVignette * 0.6 }))
    }

    // 2. 污点修复
    if (p.spots.some(q => q.radius * W > 0.5)) add(p.spots, asIs, (src, r, before) => this.spots(src, r, before, p.spots, W, H, alpha))

    // 3. 降噪
    const d = p.detail
    if (d.noiseReduction > 0) add(['nr', d.noiseReduction], r => clip(grow(r, 2), W, H),
      (src, r) => this.draw('denoise', r, { uS: src, uLevel: d.noiseReduction * 0.08, uSharp: 0.4 }))
    if (stages.length > 1) stages.at(-1)!.mark = 'pre'

    // 4–5. 影调与基础色彩 → 曲线 → HSL/黑白 → 色彩分级 → LUT
    this.colorStage(p, kernelWB, unit, add, soften)

    // 6. 去雾、纹理、清晰度、锐化、柔光
    if (d.dehaze > 0) {
      const radius = Math.trunc(Math.max(1, 6 * unit)), mono = this.deep ? 'r32f' : 'r16f'
      withBlur('dehaze', soften(10 * unit, {
        sourceNeed: r => clip(grow(r, radius), W, H),
        source: (src, r) => {
          const a = this.draw('darkest', clip({ x: r.x, y: r.y - radius, w: r.w, h: r.h + 2 * radius }, W, H), { uS: src, uDir: [1, 0], uR: radius, uFirst: true }, mono)
          const b = this.draw('darkest', r, { uS: a, uDir: [0, 1], uR: radius, uFirst: false }, mono)
          a.release(); return b
        },
      }), { uAmount: d.dehaze })
    } else if (d.dehaze < 0) add(['dehaze', d.dehaze], asIs, (src, r) => this.draw('dehaze', r, { uS: src, uBf: 1, uAmount: d.dehaze }))
    if (d.texture !== 0 || d.clarity !== 0) {
      const small = 2.5 * unit, large = d.clarity !== 0 ? soften(28 * unit) : undefined
      add(['detail', d.texture, d.clarity], r => {
        const a = d.texture !== 0 ? pad(small)(r) : r, b = large?.pad(r) ?? r
        return contains(a, b) ? a : b
      }, (src, r) => {
        const b = d.texture !== 0 ? this.blur(src, small, r, alpha) : null, c = large?.get(src, r)
        const out = this.draw('detail', r, { uS: src, uB: (b ?? c)!.img, uBf: b?.f ?? 1, uC: (c ?? b)!.img, uCf: c?.f ?? 1, uAmount: [d.texture, d.clarity] })
        b?.img.release(); c?.img.release(); return out
      }, large)
    }
    if (d.sharpen > 0) withBlur('sharpen', soften(Math.max(0.3, d.sharpenRadius * 1.7 * scale)), { uAmount: d.sharpen * 1.6 })
    if (p.effects.glow > 0) withBlur('glow', soften(18 * unit), { uAmount: p.effects.glow * 0.8 })

    // 7. 局部调整
    const base = (r: R) => this.eval(stages, 0, r, this.slot, false)
    if (stages.length > 1 && !stages.at(-1)!.mark && p.masks.some(m => m.enabled)) stages.at(-1)!.mark = 'look'
    let over: Mask | null = null
    for (const m of p.masks) {
      if (!m.enabled) continue
      if (!this.maskTexture(m, photo).ok) continue
      if (opt.overlayMask === m.id) over = m
      const a = m.adj
      if (same(a, defaults.adj()) || m.opacity <= 0) continue
      const blur = a.clarity !== 0 ? soften(28 * unit) : undefined
      add(this.maskKey(m, photo), blur?.pad ?? asIs, (src, r) => {
        const b = blur?.get(src, r), ranged = m.kind === 'luminance' || m.kind === 'color' ? base(r) : null
        const out = this.draw('local', r, {
          uS: src, ...this.maskUniforms(m, photo, W, H), ...(ranged && { uBase: ranged }), ...(b && { uB: b.img }), uBf: b?.f ?? 1,
          uGain: wbGain(a.temperature, a.tint, a.exposure), uP1: [a.contrast, a.highlights, a.shadows, a.saturation], uP2: [a.clarity, m.opacity],
        })
        b?.img.release(); ranged?.release(); return out
      }, blur)
    }
    if (over) {
      const m = over
      add(['overlay', this.maskKey(m, photo)], asIs, (src, r) => {
        const ranged = m.kind === 'luminance' || m.kind === 'color' ? base(r) : null
        const out = this.draw('overlay', r, { uS: src, ...this.maskUniforms(m, photo, W, H), ...(ranged && { uBase: ranged }) })
        ranged?.release(); return out
      })
    }

    // 8–10. 几何（整条变换链合成一个矩阵，只重采样一次）→ 暗角与颗粒（作用在裁剪后的画面上）→ 预览模式
    const geo = resolveGeometry(p.geometry, photo.fullSize)
    const M = opt.uncropped ? geo.toDisplay : geo.toOutput, size = opt.uncropped ? geo.displaySize : geo.outputSize
    const plain = geo.isIdentity, oW = plain ? W : Math.max(1, Math.round(size.width * scale)), oH = plain ? H : Math.max(1, Math.round(size.height * scale))
    const yShift = oH - size.height * scale
    const back: Mat3 = mat3.mul(mat3.scale(W / photo.fullSize.width, H / photo.fullSize.height), mat3.inverse(M), mat3.scale(1 / scale, 1 / scale), mat3.translation(0, -yShift))
    const e = p.effects, vig = !opt.uncropped && e.vignette !== 0, grain = !opt.uncropped && e.grain > 0
    const mode = { normal: opt.clipHi || opt.clipLo ? 1 : 0, peaking: 0, falseColor: 2, red: 3, green: 4, blue: 5, luma: 6 }[opt.preview]
    if (!plain || vig || grain || mode > 0) {
      const long = Math.max(photo.fullSize.width, photo.fullSize.height)
      add(['finish', plain ? 0 : [M, oW, oH], vig && [e.vignette, e.vignetteMidpoint, e.vignetteFeather, e.vignetteRoundness], grain && [e.grain, e.grainSize], mode, opt.clipHi, opt.clipLo],
        plain ? asIs : r => {
          const corners = [[r.x, r.y], [r.x + r.w, r.y], [r.x + r.w, r.y + r.h], [r.x, r.y + r.h]]
          if (corners.some(([x, y]) => back[6] * x + back[7] * y + back[8] < 1e-3)) return all    // 越过了透视的地平线
          const q = corners.map(([x, y]) => mat3.apply(back, { x, y })), xs = q.map(c => c.x), ys = q.map(c => c.y)
          return clip(grow(outer(Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)), 2), W, H)
        },
        (src, r) => this.draw('finish', r, {
          uS: src, uWarp: !plain, uInverse: mat3.mul(mat3.translation(-src.x, -src.y), back, mat3.translation(r.x, r.y)),
          uBox: [-src.x, -src.y, W - src.x, H - src.y], uHalf: [oW / 2, oH / 2],
          uVig: vig ? [e.vignette, e.vignetteMidpoint, e.vignetteFeather, e.vignetteRoundness] : [0, 0, 0, 0],
          uGrain: [grain ? e.grain : 0, Math.max(0.5, (0.7 + e.grainSize * 3) * scale * long / 3000)],
          uMode: mode, uClip: [+opt.clipHi, +opt.clipLo],
        }))
    }
    if (opt.preview === 'peaking') add('peaking', r => clip(grow(r, 1), oW, oH), (src, r) => this.draw('peaking', r, { uS: src }))
    stages[0].mark = 'base'
    if (stages.length > 1) stages.at(-1)!.mark = 'final'
    return { stages, W: oW, H: oH, size, scale, yShift }
  }

  private colorStage(p: EditParameters, kernelWB: boolean, unit: number, add: Add, soften: (sigma: number) => Blur) {
    const l = p.light, c = p.color, g = p.grading, def = defaults.params()
    const toneOn = (kernelWB && (c.temperature !== 0 || c.tint !== 0 || l.exposure !== 0)) || l.contrast !== 0 || l.highlights !== 0
      || l.shadows !== 0 || l.whites !== 0 || l.blacks !== 0 || l.brightness !== 0 || c.vibrance !== 0 || c.saturation !== 0
    const curveOn = !same(p.curves, def.curves), hsl = p.bw.enabled ? 2 : !same(p.hsl, def.hsl) ? 1 : 0
    const gradeOn = !same(g, def.grading) || p.effects.fade !== 0
    const lut = p.lut.path != null && p.lut.intensity > 0 ? this.luts.get(p.lut.path) : undefined
    if (!toneOn && !curveOn && !hsl && !gradeOn && !lut) return
    const blur = toneOn && (l.highlights !== 0 || l.shadows !== 0) ? soften(22 * unit) : undefined
    const z = [0, 0, 0, 0, 0, 0, 0, 0]
    add(['color', toneOn && [l, c], curveOn && p.curves, hsl === 2 ? p.bw : hsl && p.hsl, gradeOn && [g, p.effects.fade], lut && [lut.version, p.lut.intensity]],
      blur?.pad ?? (r => r), (src, r) => {
        const b = blur?.get(src, r)
        const out = this.draw('color', r, {
          uS: src, ...(b && { uB: b.img }), uBf: b?.f ?? 1, uRegional: !!b, uToneOn: toneOn, uCurveOn: curveOn, uGradeOn: gradeOn, uHSL: hsl,
          uGain: kernelWB ? wbGain(c.temperature, c.tint, l.exposure) : [1, 1, 1],
          uP1: [l.contrast, l.highlights, l.shadows, l.whites], uP2: [l.blacks, l.brightness, c.vibrance, c.saturation],
          ...(curveOn && { uCurve: this.curveTexture(p) }),
          uHue: ring(hsl === 2 ? z : p.hsl.hue), uSat: ring(hsl === 2 ? z : p.hsl.sat), uLum: ring(hsl === 2 ? p.bw.mix : p.hsl.lum),
          uSh: wheelVec(g.shadows), uMid: wheelVec(g.midtones), uHi: wheelVec(g.highlights), uBB: [g.balance, g.blending, p.effects.fade, 0],
          uLutN: lut?.size ?? 0, uLutMix: Math.min(p.lut.intensity, 1), ...(lut && { uLut: this.lutTexture(p.lut.path!) }),
        })
        b?.img.release(); return out
      }, blur)
  }

  // ---------- 蒙版 ----------

  /** 画笔、主体蒙版的位图。ok = false：主体还没识别出来，这个蒙版先当不存在 */
  private maskTexture(m: Mask, photo: PhotoImpl): { ok: boolean; tex?: Tex | Img; version: number } {
    if (m.kind === 'brush') { const b = photo.brushes.get(this.gpu, m, photo.fullSize); return { ok: true, tex: b.img, version: b.version } }
    if (m.kind === 'subject') { const t = this.subjectTexture(photo); return { ok: !!t, tex: t?.tex, version: t?.version ?? 0 } }
    return { ok: true, version: 0 }
  }
  private maskKey(m: Mask, photo: PhotoImpl) {
    const { strokes: _, name: _n, ...rest } = m
    return ['mask', rest, this.maskTexture(m, photo).version]
  }
  private maskUniforms(m: Mask, photo: PhotoImpl, W: number, H: number) {
    const inner = 1 - Math.min(Math.max(m.feather, 0.01), 1)
    const [uM1, uM2]: number[][] = {
      linear: [[m.p0.x * W, m.p0.y * H, m.p1.x * W, m.p1.y * H], [0, 0, 0, 0]],
      radial: [[m.center.x * W, m.center.y * H, Math.max(m.rx * W, 1), Math.max(m.ry * W, 1)], [Math.cos(m.angle), Math.sin(m.angle), inner, 0]],
      brush: [[0, 0, 0, 0], [0, 0, 0, 0]], subject: [[0, 0, 0, 0], [0, 0, 0, 0]],
      luminance: [[m.lumLo, m.lumHi, m.rangeFeather, 0], [0, 0, 0, 0]],
      color: [[m.targetR, m.targetG, m.targetB, 1], [m.tolerance, m.rangeFeather, 0, 0]],
    }[m.kind]
    const { tex } = this.maskTexture(m, photo)
    return { uKind: { linear: 0, radial: 1, brush: 2, subject: 2, luminance: 3, color: 4 }[m.kind], uM1, uM2, uExt: [W, H], uInvert: m.invert, ...(tex && { uTex: tex }) }
  }

  // ---------- 污点修复 ----------

  /**
   * 每个污点只在自己的小矩形内运算，再贴回画面。后面的污点可能从前面修好的地方取样，所以必须按顺序来。
   * 取样处可能在 r 之外（放大查看或分块导出时），这时单独把那一小块也算出来，而不是把 r 扩大到包住它。
   */
  private spots(src: Img, r: R, before: (r: R) => Img, spots: EditParameters['spots'], W: number, H: number, alpha: boolean): Img {
    const list = spots.map(s => {
      const radius = s.radius * W, cx = s.center.x * W, cy = s.center.y * H, dx = (s.source.x - s.center.x) * W, dy = (s.source.y - s.center.y) * H
      const sigma = s.heal ? Math.max(1.5, radius * 0.4) : 0, pad = s.heal ? blurPad(sigma) + 2 : 2
      const target = outer(cx - radius, cy - radius, cx + radius, cy + radius), source = outer(cx + dx - radius, cy + dy - radius, cx + dx + radius, cy + dy + radius)
      return { s, radius, cx, cy, dx, dy, sigma, pad, target, source }
    }).filter(q => q.radius > 0.5)
    // 从后往前：哪些额外的区域会被用到，用到第几个污点为止
    const areas: { rect: R; until: number; img: Img }[] = [{ rect: r, until: list.length, img: src }]
    const holder = (need: R, i: number) => areas.find(a => a.until >= i && contains(a.rect, need))
    for (let i = list.length - 1; i >= 0; i--) {
      const q = list[i]
      if (!areas.some(a => overlaps(a.rect, q.target))) continue
      const need = [grow(clip(q.source, W, H), q.pad), ...(q.s.heal ? [grow(clip(q.target, W, H), q.pad)] : [])]
      for (const n of need.map(n => clip(n, W, H))) if (!holder(n, i)) areas.push({ rect: n, until: i, img: src })
    }
    areas.forEach((a, k) => {
      const from = k === 0 ? src : before(a.rect)
      a.img = this.draw('copy', a.rect, { uS: from })      // 要在上面贴补丁，不能动存档里的那张
      if (k > 0) from.release()
    })
    list.forEach((q, i) => {
      const hit = areas.filter(a => a.until > i && overlaps(a.rect, q.target))
      if (!hit.length) return
      const spot = clip(grow(q.target, 1), W, H), from = clip(q.source, W, H)
      const source = holder(clip(grow(from, q.pad), W, H), i)!.img
      const b = q.s.heal ? this.blur(holder(clip(grow(clip(q.target, W, H), q.pad), W, H), i)!.img, q.sigma, spot, alpha) : null
      // 取样圆可能伸到画面外面；大半径的模糊图可以直接算出那部分（按边缘像素延伸）
      const c = q.s.heal ? this.blur(source, q.sigma, q.sigma < 4 ? clip(grow(from, 1), W, H) : grow(q.source, 1), alpha) : null
      const fix = this.draw('patch', spot, {
        uS: source, ...(b && c && { uB: b.img, uBf: b.f, uC: c.img, uCf: c.f }),
        uSpot: [q.cx, q.cy, q.radius, Math.max(q.s.feather, 0.05)], uQ: [q.dx, q.dy, +q.s.heal, q.s.opacity],
      })
      for (const a of hit) this.gpu.run('copy', a.img, { uS: fix }, { part: clipTo(spot, a.rect), blend: true })
      for (const t of [b?.img, c?.img, fix]) t?.release()
    })
    for (const a of areas.slice(1)) a.img.release()
    return areas[0].img
  }

  // ---------- 执行 ----------

  private slot: Checkpoints | null = null
  private wide: Wide | null = null

  private eval(stages: Stage[], i: number, r: R, slot: Checkpoints | null, keep: boolean): Img {
    const s = stages[i], hit = slot?.find(s.key, r)
    if (hit) return hit.retain()
    let img: Img
    if (i === 0) img = s.run(null as never, r, null as never)
    else {
      const src = this.eval(stages, i - 1, s.need(r), slot, keep)
      img = s.run(src, r, q => this.eval(stages, i - 1, q, slot, false))
      src.release()
    }
    if (keep && s.mark) slot?.put(s.mark, s.key, img)
    return img
  }

  /** 算出成品的 r 区域。返回的图像可能比 r 大；用完要 release */
  render(plan: Plan, r: R, slot: Checkpoints | null, wide: Wide | null = null): Img {
    this.slot = slot; this.wide = wide
    try { return this.eval(plan.stages, plan.stages.length - 1, r, slot, true) }
    finally {
      slot?.prune(new Set(plan.stages.map(s => s.key)))
      this.slot = this.wide = null
    }
  }

  /**
   * 分块导出时，几个大半径模糊叠在一起会让每一块都要多算上千像素的边。模糊图本来就只有几十分之一大，
   * 所以先逐块扫一遍整幅画面，把每张模糊图完整地算好，之后各块就几乎不需要边距了。
   * 每做完一小块就交出控制权，界面不会卡住；调用方负责在每次继续前切换精度。
   */
  *prepare(makePlan: () => Plan, W: number, H: number, wide: Wide): Generator<void> {
    const n = makePlan().stages.length, T = 2048
    for (let i = 1; i < n; i++) {
      const at = makePlan().stages[i].blur, { f, radius } = blurSetup(at?.sigma ?? 0)
      if (!at || f < 8) continue
      const area = cells({ x: 0, y: 0, w: W, h: H }, f), all = grow(area, radius)
      const sheet = this.gpu.image(all, this.color)
      try {
        for (let y = 0; y < H; y += T) for (let x = 0; x < W; x += T) {
          const plan = makePlan(), b = plan.stages[i].blur!, r = clip({ x, y, w: T, h: T }, W, H)
          this.wide = wide
          const src = this.eval(plan.stages, i - 1, b.sourceNeed(r), null, false), from = b.source(src, r)
          // 画面边缘的块还负责边缘以外的格子
          const x0 = x === 0 ? all.x : x / f, y0 = y === 0 ? all.y : y / f, x1 = x + T >= W ? all.x + all.w : (x + T) / f, y1 = y + T >= H ? all.y + all.h : (y + T) / f
          this.shrink(from, f, { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }, b.alpha, sheet).release()
          src.release(); from.release()
          this.wide = null
          yield
        }
      } catch (e) { this.wide = null; sheet.release(); throw e }
      wide.set(at.key, { img: this.gauss(sheet, at.sigma, area), f })
    }
  }

  /** 算出成品的 r 区域还有多少步要做；其余的能用存档 */
  pending(plan: Plan, r: R, slot: Checkpoints): number {
    const n = plan.stages.length
    for (let i = n - 1; i >= 0; r = plan.stages[i--].need(r)) if (slot.find(plan.stages[i].key, r)) return n - 1 - i
    return n
  }

  /** 算出成品的 r 区域需要读原图的多大一块 */
  footprint(plan: Plan, r: R, wide: Wide | null = null): R {
    this.wide = wide
    try { return plan.stages.reduceRight((a, s) => s.need(a), r) } finally { this.wide = null }
  }
}

const clipTo = (a: R, b: R): R => {
  const x = Math.max(a.x, b.x), y = Math.max(a.y, b.y)
  return { x, y, w: Math.max(0, Math.min(a.x + a.w, b.x + b.w) - x), h: Math.max(0, Math.min(a.y + a.h, b.y + b.h) - y) }
}
