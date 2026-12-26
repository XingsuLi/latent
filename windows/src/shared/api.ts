// 主进程与界面之间的全部约定。界面跑在沙箱里，读写磁盘、解码、编码都通过这里的接口完成。
import type { EditDocument, EditParameters, Point } from './params.ts'
import type { RawInfo } from './color.ts'

// ---------- 像素 ----------

/**
 * - srgb8：8 位 sRGB（Uint8Array）
 * - p3_16：16 位 Display P3，传递函数与 sRGB 相同（Uint16Array）。带其他 ICC 配置的、以及 16 位的位图都转成它
 * - camera16：16 位线性相机 RGB，已乘拍摄时的白平衡（Uint16Array），见 RawInfo
 */
export type PixelEncoding = 'srgb8' | 'p3_16' | 'camera16'
export interface PixelBuffer {
  width: number; height: number
  channels: 3 | 4            // 4 = 带透明度（非预乘）
  encoding: PixelEncoding
  data: Uint8Array | Uint16Array   // 紧密排列，左上角在前
}
/** thumb：长边 ≤768；proxy：长边 ≤3072；full：原始尺寸。方向都已转正，宽高比一致。 */
export type Level = 'thumb' | 'proxy' | 'full'
export const levelLongEdge = { thumb: 768, proxy: 3072 } as const

export interface PhotoInfo {
  path: string
  isRAW: boolean
  width: number; height: number      // 全尺寸（方向已转正）
  raw: RawInfo | null
  fileSize: number
  /** 照片信息面板直接显示的行：[名称, 内容] */
  rows: [string, string][]
}

// ---------- 图库 ----------

export interface FolderEntry { path: string; name: string }
export interface PhotoEntry { path: string; name: string; size: number; mtime: number; edited: boolean }
export interface FolderListing { folders: FolderEntry[]; photos: PhotoEntry[] }

export interface Settings {
  roots: string[]
  currentFolder: string | null
  thumbSize: number                    // 110...320
  sidebarVisible: boolean
  waveform: boolean
  sections: Record<string, boolean>    // 面板分区的展开状态，键为分区标题
}
export const defaultSettings: Settings = {
  roots: [], currentFolder: null, thumbSize: 180, sidebarVisible: true, waveform: false, sections: {},
}

// ---------- 导出 ----------

export type ExportFormat = 'jpeg' | 'png' | 'tiff' | 'avif'
export type ExportColorSpace = 'sRGB' | 'displayP3' | 'adobeRGB'
export interface ExportSettings {
  format: ExportFormat
  scale: number              // 像素尺寸相对原图（裁剪后）的比例，1 = 原始尺寸
  colorSpace: ExportColorSpace
  sixteenBit: boolean        // 仅 PNG / TIFF
  keepMetadata: boolean
  suffix: string
}
export const defaultExport: ExportSettings = {
  format: 'jpeg', scale: 1, colorSpace: 'sRGB', sixteenBit: false, keepMetadata: true, suffix: '-edited',
}
export const formatInfo: Record<ExportFormat, { title: string; ext: string; quality: boolean; deep: boolean }> = {
  jpeg: { title: 'JPEG', ext: 'jpg', quality: true, deep: false },
  png: { title: 'PNG', ext: 'png', quality: false, deep: true },
  tiff: { title: 'TIFF', ext: 'tiff', quality: false, deep: true },
  avif: { title: 'AVIF', ext: 'avif', quality: true, deep: false },
}
/** 压缩质量不单独设置，跟着尺寸线性变化：100% → 95，25% 及以下 → 75。 */
export const exportQuality = (scale: number) => 0.75 + 0.20 * Math.min(Math.max((scale - 0.25) / 0.75, 0), 1)
/** AVIF 的色彩空间只支持 sRGB 和 Display P3 */
export const colorSpaces = (f: ExportFormat): ExportColorSpace[] =>
  f === 'avif' ? ['sRGB', 'displayP3'] : ['sRGB', 'displayP3', 'adobeRGB']

export type ExportTarget =
  | { kind: 'file'; path: string }       // 用户在保存对话框里选好的位置；可以覆盖已有文件，但绝不能是原图本身
  | { kind: 'folder'; path: string }     // 批量导出：文件名 = 原名 + 后缀，重名时加 -2、-3，绝不覆盖
  | { kind: 'measure' }                  // 只编码、不落盘，用来得到真实的文件大小
export interface ExportRequest {
  source: string                         // 原图路径，用来取元数据和起文件名
  width: number; height: number          // 传入像素的尺寸（缩放之前）
  settings: ExportSettings
  target: ExportTarget
}

// ---------- 接口 ----------

export type MenuCommand =
  | 'open' | 'addFolder' | 'export' | 'undo' | 'redo' | 'copyEdits' | 'pasteEdits' | 'resetAll'
  | 'toggleLibrary' | 'zoomFit' | 'zoom100' | 'zoom200' | 'zoomIn' | 'zoomOut' | 'clipWarning'
  | 'previous' | 'next' | 'tool.adjust' | 'tool.crop' | 'tool.mask' | 'tool.heal'
  | 'preview.normal' | 'preview.peaking' | 'preview.falseColor' | 'preview.red' | 'preview.green' | 'preview.blue' | 'preview.luma'

export interface LaunchInfo {
  platform: string           // process.platform；界面文案一律按 Windows 写，只有快捷键在 darwin 上用 ⌘ 代替 Ctrl
  version: string
  testing: boolean           // 设了 LATENT_TEST：使用独立的数据目录
  debug: boolean
  open: string[]             // 命令行或"打开方式"传进来的路径
  script: string | null      // --script：自动化测试脚本
  render: { input: string; output: string; test: string } | null   // --render：无界面渲染
}

export interface LatentAPI {
  launch(): Promise<LaunchInfo>

  settings: {
    get(): Promise<Settings>
    set(patch: Partial<Settings>): Promise<void>
  }

  dialog: {
    /** 选照片（可多选）。取消时返回空数组。 */
    openPhotos(): Promise<string[]>
    /** 选文件夹。title 是对话框标题，button 是确认按钮的文字。取消时返回空数组。 */
    openFolders(o: { title: string; button: string; multiple?: boolean; defaultPath?: string }): Promise<string[]>
    openLUT(): Promise<string | null>
    saveFile(o: { defaultName: string; format: ExportFormat }): Promise<string | null>
  }

  files: {
    /** 路径规范化并判断类型（去掉结尾的斜杠、统一盘符大小写），之后所有接口都用规范化后的路径当键 */
    classify(paths: string[]): Promise<{ path: string; kind: 'folder' | 'photo' | 'other' }[]>
    /** 列出子文件夹和照片，按 Windows 资源管理器的自然顺序排序。文件夹不存在时返回 null。 */
    list(folder: string): Promise<FolderListing | null>
    createFolder(parent: string, name: string): Promise<string>
    /** 移动照片，编辑记录跟着走。目标已有同名文件时抛错。返回新路径。 */
    move(path: string, folder: string): Promise<string>
    /** 移到回收站 */
    trash(path: string): Promise<void>
    /** 在资源管理器中显示 */
    reveal(path: string): Promise<void>
    /** 拖进窗口的 File 对象对应的磁盘路径 */
    pathOf(file: File): string
    /** 把照片拖出窗口（交给资源管理器或别的程序） */
    startDrag(path: string): void
  }

  edits: {
    /** 没有编辑记录时返回 null；记录损坏时抛错 */
    load(path: string): Promise<EditDocument | null>
    save(path: string, doc: EditDocument): Promise<void>
  }

  thumbs: {
    /**
     * 图库缩略图（长边 480 的 JPEG/PNG 文件数据）。
     * - image：可以直接显示
     * - render：这张照片有编辑记录但缓存已失效，需要界面用渲染引擎画一张再 put 回来
     */
    get(path: string): Promise<{ image: Uint8Array | null; render: EditParameters | null }>
    /** 存下渲染好的缩略图。params 是渲染时用的参数，用来算校验值 */
    put(path: string, params: EditParameters, jpeg: Uint8Array): Promise<void>
  }

  photo: {
    /** 相机写在 RAW 里的预览图（文件数据）。没有、太小或构图不一致时返回 null */
    embedded(path: string): Promise<Uint8Array | null>
    /** 读取照片信息；打不开时抛错。解码结果留在主进程的缓存里，之后取 pixels 会很快 */
    open(path: string): Promise<PhotoInfo>
    pixels(path: string, level: Level): Promise<PixelBuffer>
    /** 释放主进程里的缓存 */
    release(path: string): Promise<void>
    /** 识别前景主体，返回灰度蒙版（0...255，左上角在前，宽高比与照片一致）；没有明显主体时返回 null */
    subject(path: string): Promise<{ width: number; height: number; data: Uint8Array } | null>
    /** 解析 .cube：rgb 按 r 变化最快排列，长度 = size³×3。解析不了返回 null */
    lut(path: string): Promise<{ size: number; rgb: Float32Array } | null>
  }

  export: {
    begin(req: ExportRequest): Promise<number>
    /** 按从上到下的顺序写入若干行 RGB 像素（8 位 Uint8Array 或 16 位 Uint16Array，已编码到目标色彩空间） */
    write(job: number, rows: Uint8Array | Uint16Array): Promise<void>
    /** 编码并落盘，返回最终路径（measure 时为 null）和文件字节数 */
    finish(job: number): Promise<{ path: string | null; bytes: number }>
    abort(job: number): Promise<void>
  }

  /** 窗口没有菜单栏（标题栏是自绘的），点标题栏上的菜单按钮时在指定位置弹出完整菜单 */
  popupMenu(x: number, y: number): Promise<void>

  /** 以下 on… 都返回取消订阅的函数 */
  onMenu(f: (c: MenuCommand) => void): () => void
  onOpenPaths(f: (paths: string[]) => void): () => void
  /** 窗口即将关闭：界面把没存的编辑存好后返回 true；返回 false 则取消关闭 */
  onBeforeClose(f: () => Promise<boolean>): () => void

  /** 自动化测试用 */
  test: {
    screenshot(path: string): Promise<void>
    writeFile(path: string, data: Uint8Array): Promise<void>
    log(line: string): Promise<void>
    exit(code: number): Promise<void>
  }
}

declare global { interface Window { latent: LatentAPI } }

/** 视图坐标（CSS 像素，左上角为原点）中的画面位置 */
export interface Viewport {
  pane: { x: number; y: number; width: number; height: number }
  outSize: { width: number; height: number }
  zoom: number         // 一个图像像素占多少 CSS 像素
  center: Point        // 视图中心对准的归一化输出坐标
}
