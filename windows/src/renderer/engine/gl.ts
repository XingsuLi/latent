// WebGL2 的薄封装：着色器程序、纹理池、一次"全屏绘制"。
import { sources } from './shaders.ts'

/** 像素矩形，左上角为原点。坐标是整幅画面里的位置，不是纹理里的位置 */
export interface R { x: number; y: number; w: number; h: number }

export const grow = (r: R, p: number): R => ({ x: r.x - p, y: r.y - p, w: r.w + 2 * p, h: r.h + 2 * p })
export const contains = (a: R, b: R) => b.x >= a.x && b.y >= a.y && b.x + b.w <= a.x + a.w && b.y + b.h <= a.y + a.h
export const overlaps = (a: R, b: R) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
/** 裁到画面内。完全在画面外的矩形变成边上的一条像素：超出边缘的采样取的正是那条像素 */
export function clip(r: R, W: number, H: number): R {
  const x = Math.min(Math.max(r.x, 0), W - 1), y = Math.min(Math.max(r.y, 0), H - 1)
  return { x, y, w: Math.min(Math.max(r.x + r.w, x + 1), W) - x, h: Math.min(Math.max(r.y + r.h, y + 1), H) - y }
}
/** 浮点边界向外取整 */
export function outer(x0: number, y0: number, x1: number, y1: number): R {
  const x = Math.floor(x0), y = Math.floor(y0)
  return { x, y, w: Math.ceil(x1) - x, h: Math.ceil(y1) - y }
}

export type Format = 'rgba16f' | 'rgba32f' | 'r16f' | 'r32f' | 'rgba8' | 'rgba16ui'
const G = WebGL2RenderingContext
const internal: Record<Format, number> = {
  rgba16f: G.RGBA16F, rgba32f: G.RGBA32F, r16f: G.R16F, r32f: G.R32F, rgba8: G.RGBA8, rgba16ui: G.RGBA16UI,
}
const bytesPerPixel: Record<Format, number> = { rgba16f: 8, rgba32f: 16, r16f: 2, r32f: 4, rgba8: 4, rgba16ui: 8 }

export interface Tex { id: WebGLTexture; target: number; w: number; h: number }
interface Target extends Tex { fbo: WebGLFramebuffer; format: Format; bytes: number }

/** 一块图像：纹理 + 它在整幅画面里的位置。纹理可能比 w×h 大，只有左上角那部分有效。引用计数归零时还给纹理池 */
export class Img implements R {
  readonly tex: Target; readonly x: number; readonly y: number; readonly w: number; readonly h: number
  private refs = 1
  private gpu: GPU
  constructor(gpu: GPU, tex: Target, r: R) {
    this.gpu = gpu; this.tex = tex; this.x = r.x; this.y = r.y; this.w = r.w; this.h = r.h
  }
  get shared() { return this.refs > 1 }
  retain(): this { this.refs++; return this }
  release() { if (--this.refs === 0) this.gpu.recycle(this.tex) }
}

export type Uniform = number | boolean | readonly number[] | Float32Array | Img | Tex
interface Slot { loc: WebGLUniformLocation; type: number; unit: number }   // unit < 0：不是纹理
interface Program { id: WebGLProgram; uniforms: Map<string, Slot> | null }

export class GPU {
  readonly gl: WebGL2RenderingContext
  readonly maxSize: number
  /** 能否渲染到 32 位浮点纹理并在上面叠加（16 位导出用） */
  readonly deep: boolean
  /** 为 true 时线性采样改用着色器里的全精度插值：硬件插值的权重只有 8 位 */
  exact = false
  /** 设备已重置：手里的纹理都失效了，不用也不能再删 */
  dead = false
  /** 闲置纹理最多占这么多显存 */
  poolLimit = 256 << 20
  private programs = new Map<string, Program>()
  private free: Target[] = []
  private freeBytes = 0
  private vao: WebGLVertexArrayObject
  private blank: Record<number, Tex>

  constructor(gl: WebGL2RenderingContext) {
    this.gl = gl
    const float = gl.getExtension('EXT_color_buffer_float')
    if (!float && !gl.getExtension('EXT_color_buffer_half_float')) throw new Error('显卡不支持浮点渲染')
    this.deep = !!float && !!gl.getExtension('EXT_float_blend')
    gl.getExtension('KHR_parallel_shader_compile')
    this.maxSize = gl.getParameter(gl.MAX_TEXTURE_SIZE)
    this.vao = gl.createVertexArray()!
    // 没用到的采样器也得绑一张纹理，否则可能碰巧还绑着正在画的那张而报错
    this.blank = Object.fromEntries([gl.TEXTURE_2D, gl.TEXTURE_3D].map(target => {
      const id = this.texture(target, false)
      if (target === gl.TEXTURE_2D) gl.texStorage2D(target, 1, gl.RGBA8, 1, 1); else gl.texStorage3D(target, 1, gl.RGBA8, 1, 1, 1)
      return [target, { id, target, w: 1, h: 1 }]
    }))
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)
    gl.pixelStorei(gl.PACK_ALIGNMENT, 1)
    // 一次把所有程序都交给驱动并行编译，第一次拖滑块时就不会卡
    for (const [name, [vs, fs]] of Object.entries(sources)) {
      const id = gl.createProgram()!
      for (const [type, src] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]] as const) {
        const s = gl.createShader(type)!
        gl.shaderSource(s, src); gl.compileShader(s); gl.attachShader(id, s); gl.deleteShader(s)
      }
      gl.linkProgram(id)
      this.programs.set(name, { id, uniforms: null })
    }
  }

  private program(name: string): Program {
    const { gl } = this, p = this.programs.get(name)!
    if (!p.uniforms) {
      if (!gl.getProgramParameter(p.id, gl.LINK_STATUS) && !gl.isContextLost()) {
        const logs = (gl.getAttachedShaders(p.id) ?? []).map(s => gl.getShaderInfoLog(s))
        throw new Error(`着色器 ${name} 编译失败：${gl.getProgramInfoLog(p.id)} ${logs.join('\n')}`)
      }
      p.uniforms = new Map()
      let unit = 0
      for (let i = 0; i < (gl.getProgramParameter(p.id, gl.ACTIVE_UNIFORMS) ?? 0); i++) {
        const u = gl.getActiveUniform(p.id, i)!
        const sampler = u.type === gl.SAMPLER_2D || u.type === gl.UNSIGNED_INT_SAMPLER_2D || u.type === gl.SAMPLER_3D
        p.uniforms.set(u.name.replace('[0]', ''), { loc: gl.getUniformLocation(p.id, u.name)!, type: u.type, unit: sampler ? unit++ : -1 })
      }
    }
    return p
  }

  /** 从池里取一块能放下 r 的纹理。尺寸向上取整到 128，平移、缩放时大小略有变化也能重复使用 */
  image(r: R, format: Format): Img {
    const w = Math.min(Math.ceil(r.w / 128) * 128, this.maxSize), h = Math.min(Math.ceil(r.h / 128) * 128, this.maxSize)
    const i = this.free.findIndex(t => t.w === w && t.h === h && t.format === format)
    if (i >= 0) {
      const [t] = this.free.splice(i, 1)
      this.freeBytes -= t.bytes
      return new Img(this, t, r)
    }
    const { gl } = this, id = this.texture(gl.TEXTURE_2D, format !== 'rgba16ui' && !format.endsWith('32f'))
    gl.texStorage2D(gl.TEXTURE_2D, 1, internal[format], w, h)
    const fbo = gl.createFramebuffer()!
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo)
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, id, 0)
    return new Img(this, { id, target: gl.TEXTURE_2D, w, h, fbo, format, bytes: w * h * bytesPerPixel[format] }, r)
  }

  recycle(t: Target) {
    if (this.dead) return
    this.free.push(t)
    this.freeBytes += t.bytes
    this.trim(this.poolLimit)
  }

  /** 从最久没用的开始删，直到闲置纹理不超过 limit 字节 */
  trim(limit = 0) {
    while (this.freeBytes > limit) {
      const t = this.free.shift()!
      this.freeBytes -= t.bytes
      this.gl.deleteFramebuffer(t.fbo)
      this.gl.deleteTexture(t.id)
    }
  }

  /** 新建并绑定一张纹理，由调用方填内容 */
  texture(target: number, linear: boolean): WebGLTexture {
    const { gl } = this, id = gl.createTexture()!, f = linear ? gl.LINEAR : gl.NEAREST
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(target, id)
    gl.texParameteri(target, gl.TEXTURE_MIN_FILTER, f)
    gl.texParameteri(target, gl.TEXTURE_MAG_FILTER, f)
    for (const w of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T, gl.TEXTURE_WRAP_R]) gl.texParameteri(target, w, gl.CLAMP_TO_EDGE)
    return id
  }

  /**
   * 用某个程序把 dst（null = 画布）画满。纹理类型的输入会顺带把它的区域传给同名加 r 的 uniform。
   * part：只画这一块；blend：预乘 alpha 叠加；dabs：每个实例一个圆点（见 brush.ts）
   */
  run(name: string, dst: Img | null, uniforms: Record<string, Uniform>, o: { part?: R; blend?: boolean; dabs?: Float32Array } = {}) {
    const { gl } = this, p = this.program(name)
    gl.useProgram(p.id)
    const set = (key: string, v: number | boolean | readonly number[] | Float32Array) => {
      const u = p.uniforms!.get(key)
      if (!u || u.unit >= 0) return
      const a = typeof v === 'object' ? v as readonly number[] : [+v]
      switch (u.type) {
        case gl.FLOAT: gl.uniform1fv(u.loc, a); break
        case gl.FLOAT_VEC2: gl.uniform2fv(u.loc, a); break
        case gl.FLOAT_VEC3: gl.uniform3fv(u.loc, a); break
        case gl.FLOAT_VEC4: gl.uniform4fv(u.loc, a); break
        case gl.FLOAT_MAT3: gl.uniformMatrix3fv(u.loc, true, a); break
        case gl.INT_VEC2: gl.uniform2iv(u.loc, a); break
        case gl.INT_VEC4: gl.uniform4iv(u.loc, a); break
        default: gl.uniform1i(u.loc, a[0])
      }
    }
    for (const [k, v] of Object.entries(uniforms)) {
      if (typeof v === 'object' && 'w' in v) set(k + 'r', v instanceof Img ? [v.x, v.y, v.w, v.h] : [0, 0, v.w, v.h])
      else set(k, v as number)
    }
    for (const [k, u] of p.uniforms!) if (u.unit >= 0) {
      const v = uniforms[k], t = v instanceof Img ? v.tex : v as Tex ?? this.blank[u.type === gl.SAMPLER_3D ? gl.TEXTURE_3D : gl.TEXTURE_2D]
      gl.activeTexture(gl.TEXTURE0 + u.unit)
      gl.bindTexture(t.target, t.id)
      gl.uniform1i(u.loc, u.unit)
    }
    set('uOrigin', dst ? [dst.x, dst.y] : [0, 0])
    set('uFlip', dst ? 0 : gl.drawingBufferHeight)
    set('uExact', this.exact)

    gl.bindFramebuffer(gl.FRAMEBUFFER, dst?.tex.fbo ?? null)
    if (dst) gl.viewport(0, 0, dst.w, dst.h); else gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight)
    if (o.part) {
      gl.enable(gl.SCISSOR_TEST)
      gl.scissor(o.part.x - (dst?.x ?? 0), o.part.y - (dst?.y ?? 0), o.part.w, o.part.h)
    }
    if (o.blend) { gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA) }
    if (o.dabs) {
      const buf = gl.createBuffer()
      gl.bindBuffer(gl.ARRAY_BUFFER, buf)
      gl.bufferData(gl.ARRAY_BUFFER, o.dabs, gl.STREAM_DRAW)
      gl.bindVertexArray(this.vao)
      gl.enableVertexAttribArray(0)
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0)
      gl.vertexAttribDivisor(0, 1)
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, o.dabs.length / 2)
      gl.bindVertexArray(null)
      gl.deleteBuffer(buf)
    } else gl.drawArrays(gl.TRIANGLES, 0, 3)
    if (o.blend) gl.disable(gl.BLEND)
    if (o.part) gl.disable(gl.SCISSOR_TEST)
  }

  /** 等到目前为止提交的绘制全部做完 */
  async finished(): Promise<void> {
    const { gl } = this, sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0)
    gl.flush()
    while (sync && !gl.isContextLost()) {
      const s = gl.clientWaitSync(sync, 0, 0)
      if (s === gl.ALREADY_SIGNALED || s === gl.CONDITION_SATISFIED) break
      await pause()
    }
    gl.deleteSync(sync)
  }

  /** 异步读回一块 rgba8 / rgba16ui 图像：先让 GPU 拷进缓冲区，等它做完再取，不会让界面停下来等 */
  async read(img: Img): Promise<Uint8Array | Uint32Array> {
    const { gl } = this, deep = img.tex.format === 'rgba16ui', n = img.w * img.h * 4
    const out = deep ? new Uint32Array(n) : new Uint8Array(n)
    const buf = gl.createBuffer()
    gl.bindFramebuffer(gl.FRAMEBUFFER, img.tex.fbo)
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buf)
    gl.bufferData(gl.PIXEL_PACK_BUFFER, out.byteLength, gl.STREAM_READ)
    gl.readPixels(0, 0, img.w, img.h, deep ? gl.RGBA_INTEGER : gl.RGBA, deep ? gl.UNSIGNED_INT : gl.UNSIGNED_BYTE, 0)
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null)
    await this.finished()
    if (gl.isContextLost()) throw new Error('显卡设备已重置')
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buf)
    gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, out)
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null)
    gl.deleteBuffer(buf)
    return out
  }
}

/** 窗口不可见时浏览器会把定时器限制到每秒一次，改用消息通道 */
const pause = () => new Promise<void>(done => {
  if (document.visibilityState === 'visible') { setTimeout(done, 1); return }
  const c = new MessageChannel()
  c.port1.onmessage = () => { c.port1.close(); done() }
  c.port2.postMessage(0)
})
