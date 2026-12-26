// 渲染引擎对外的接口。实现在同目录的其他文件里；界面代码只依赖这里和 index.ts 的导出。
import type { EditParameters, Point, Size } from '../../shared/params.ts'
import type { ExportColorSpace, Level, PhotoInfo, PixelBuffer, Viewport } from '../../shared/api.ts'

export type PreviewMode = 'normal' | 'peaking' | 'falseColor' | 'red' | 'green' | 'blue' | 'luma'
export const previewModes: PreviewMode[] = ['normal', 'peaking', 'falseColor', 'red', 'green', 'blue', 'luma']
export const previewTitles: Record<PreviewMode, string> = {
  normal: '正常', peaking: '峰值对焦', falseColor: '伪色曝光', red: '红色通道', green: '绿色通道', blue: '蓝色通道', luma: '亮度',
}

export interface RenderOptions {
  uncropped: boolean            // 裁剪模式：显示拉直后但未裁剪的整幅画面
  original: boolean             // 只保留几何变换，其余恢复默认（用于前后对比）
  overlayMask: string | null    // 把这个蒙版用红色叠加显示出来
  preview: PreviewMode
  clipHi: boolean
  clipLo: boolean
}
export const plainOptions: RenderOptions = {
  uncropped: false, original: false, overlayMask: null, preview: 'normal', clipHi: false, clipLo: false,
}

export interface ScopeData {
  red: Float32Array; green: Float32Array; blue: Float32Array; luma: Float32Array   // 各 256 级，已归一化到 0...1
  waveform: ImageData | null
  clipHi: number; clipLo: number   // 溢出像素占比
}

/** 一张已打开的照片：像素按级别懒加载，GPU 纹理由引擎管理 */
export interface Photo {
  readonly info: PhotoInfo
  readonly fullSize: Size
  readonly defaultParams: EditParameters
  /** 主体蒙版；undefined = 还没识别，null = 识别过但没有主体 */
  subject: { width: number; height: number; data: Uint8Array } | null | undefined
  has(level: Level): boolean
  /** 确保某个级别的像素已就绪。同一级别并发调用只会加载一次 */
  load(level: Level): Promise<void>
  dispose(): void
}

export interface Engine {
  createPhoto(info: PhotoInfo, load: (level: Level) => Promise<PixelBuffer>): Photo

  /**
   * 画到画布上。画布的像素尺寸 = CSS 尺寸 × devicePixelRatio，由引擎调整。
   * 需要的级别还没就绪时先用现有的最好级别画，同时开始加载，加载完调用 onNeedsRedraw。
   */
  draw(photo: Photo, params: EditParameters, view: { width: number; height: number; dpr: number; viewport: Viewport }, opt: RenderOptions): void
  /** 只把画布清成底色 */
  clear(view: { width: number; height: number; dpr: number }): void
  onNeedsRedraw: (() => void) | null

  /** 渲染成 8 位 sRGB 位图，最长边不超过 maxEdge */
  image(photo: Photo, params: EditParameters, level: Level, maxEdge: number, opt?: RenderOptions): Promise<ImageData>
  scopes(photo: Photo, params: EditParameters): Promise<ScopeData | null>
  /** 读取原图某一点的颜色（gamma 编码 RGB），供颜色范围蒙版的吸管使用 */
  sampleColor(photo: Photo, params: EditParameters, at: Point): [number, number, number] | null
  /** 载入 LUT，之后 params.lut.path 指向它时才会生效 */
  setLUT(path: string, lut: { size: number; rgb: Float32Array } | null): void
  hasLUT(path: string): boolean

  /** 导出尺寸（缩放之前）：裁剪后的像素尺寸，四舍五入到整数 */
  exportSize(photo: Photo, params: EditParameters): Size
  /** 按从上到下的顺序分块渲染全尺寸成品，每次给出若干整行 RGB。空白处填黑 */
  exportRows(photo: Photo, params: EditParameters, o: { colorSpace: ExportColorSpace; sixteenBit: boolean },
             sink: (rows: Uint8Array | Uint16Array, done: number) => Promise<void>): Promise<void>
}
