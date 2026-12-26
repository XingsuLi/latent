import { defaults, type EditParameters, type Size } from '../../shared/params.ts'
import type { Level, PhotoInfo, PixelBuffer } from '../../shared/api.ts'
import { BrushCache } from './brush.ts'
import { type GPU, type Img, type R, type Tex, contains } from './gl.ts'
import type { Photo } from './types.ts'

/** 某个级别的像素。id 全局唯一，用作显存里那些小块的缓存键 */
export interface Pixels { id: number; buf: PixelBuffer }
let ids = 0

/** 渲染过程中间结果的存档：参数没变的那几步不用重算 */
export class Checkpoints {
  private marks = new Map<string, { key: string; img: Img }>()
  private only: string | undefined
  /** only：只存这一步，其余的不留 */
  constructor(only?: string) { this.only = only }
  /** 返回的图像没有增加引用计数 */
  find(key: string, rect: R): Img | undefined {
    for (const m of this.marks.values()) if (m.key === key && contains(m.img, rect)) return m.img
  }
  put(mark: string, key: string, img: Img) {
    if (this.only && mark !== this.only) return
    const old = this.marks.get(mark)
    this.marks.set(mark, { key, img: img.retain() })
    old?.img.release()
  }
  /** 只留下 keys 里还用得上的 */
  prune(keys: Set<string>) {
    for (const [k, m] of this.marks) if (!keys.has(m.key)) { this.marks.delete(k); m.img.release() }
  }
  clear() { this.prune(new Set()) }
}

export class PhotoImpl implements Photo {
  readonly info: PhotoInfo
  readonly fullSize: Size
  readonly defaultParams: EditParameters = defaults.params()
  subject: Photo['subject']

  readonly pixels: Partial<Record<Level, Pixels>> = {}
  /** 整幅画面（适应窗口、示波器）、放大后可见的局部、拖动时的粗略画面，各有一套存档 */
  readonly fit = new Checkpoints()
  readonly zoomed = new Checkpoints()
  readonly quick = new Checkpoints()
  readonly brushes = new BrushCache()
  subjectTex: { from: object; version: number; tex: Tex } | null = null
  readonly failed = new Set<Level>()
  /** 正在导出：这时 dispose 只做标记，等导出完再真的释放 */
  pins = 0
  disposed = false

  private fetch: (level: Level) => Promise<PixelBuffer>
  private loading = new Map<Level, Promise<void>>()
  private onDispose: (p: PhotoImpl) => void

  constructor(info: PhotoInfo, fetch: (level: Level) => Promise<PixelBuffer>, onDispose: (p: PhotoImpl) => void) {
    this.info = info
    this.fullSize = { width: info.width, height: info.height }
    if (info.raw) this.defaultParams.raw.colorNR = 0.25      // 去马赛克之后总会有些彩色噪点，macOS 版的系统解码默认也会去掉
    this.fetch = fetch
    this.onDispose = onDispose
  }

  /** 小照片的 proxy 就是原图尺寸，这时 full 与它是同一份，不重复加载 */
  data(level: Level): Pixels | undefined {
    const { full, proxy } = this.pixels
    return this.pixels[level] ?? (level === 'full' && proxy?.buf.width === this.info.width && proxy.buf.height === this.info.height ? proxy
      : level === 'proxy' && full && Math.max(full.buf.width, full.buf.height) <= 3072 ? full : undefined)
  }
  has(level: Level) { return !!this.data(level) }

  load(level: Level): Promise<void> {
    if (this.has(level)) return Promise.resolve()
    let p = this.loading.get(level)
    if (!p) {
      p = this.fetch(level).then(
        buf => { if (!this.disposed) this.pixels[level] = { id: ++ids, buf } },
        e => { this.failed.add(level); throw e },
      ).finally(() => this.loading.delete(level))
      this.loading.set(level, p)
    }
    return p
  }

  dispose() {
    this.disposed = true
    if (this.pins === 0) { this.onDispose(this); for (const k of Object.keys(this.pixels)) delete this.pixels[k as Level] }
  }
  unpin() { if (--this.pins === 0 && this.disposed) this.dispose() }

  /** 放掉占用的显存（原图的小块由 Pipeline 管）。像素还在内存里，需要时会重新上传 */
  freeGPU(gpu: GPU) {
    for (const c of [this.fit, this.zoomed, this.quick, this.brushes]) c.clear()
    if (this.subjectTex) gpu.gl.deleteTexture(this.subjectTex.tex.id)
    this.subjectTex = null
  }
}
