// 一张打开着的照片。三种实现：位图（sharp）、HEIC（libheif）、RAW（LibRaw）。
import { levelLongEdge, type Level, type PhotoInfo, type PixelBuffer } from '../../shared/api.ts'

export interface Source {
  info: PhotoInfo
  pixels(level: Level): Promise<PixelBuffer>
  /** 解码时顺带得到、打开后马上就会用到的一级像素 */
  ready?: { level: Level; pixels: PixelBuffer }
  dispose(): void
}

/** 解码线程抛出的、可以直接给用户看的错误 */
export class DecodeError extends Error {}

/** 各级的像素尺寸：长边取整，另一边按比例四舍五入，绝不放大 */
export function levelSize(width: number, height: number, level: Level | number): { width: number; height: number } {
  const edge = typeof level === 'number' ? level : level === 'full' ? Infinity : levelLongEdge[level], s = edge / Math.max(width, height)
  return s >= 1 ? { width, height } : { width: Math.max(1, Math.round(width * s)), height: Math.max(1, Math.round(height * s)) }
}

const fileSize = (n: number) => {
  // 与 macOS 的 ByteCountFormatter（.file）一致：1000 进制，KB 取整、MB 一位小数、GB 两位小数，末尾的 0 不写
  const units: [string, number, number][] = [['KB', 1e3, 0], ['MB', 1e6, 1], ['GB', 1e9, 2]]
  if (n < 1000) return `${n} 字节`
  const [u, k, digits] = units.find(([, k, digits]) => Number((n / k).toFixed(digits)) < 1000) ?? units[2]
  return `${Number((n / k).toFixed(digits))} ${u}`
}

export interface Shot {
  make?: string | null; model?: string | null; lens?: string | null; focal?: number | null; aperture?: number | null; exposure?: number | null
  iso?: number | null; date?: string | null; profile?: string | null; depth?: number | null
}

/** 照片信息面板的各行，名称、顺序和格式与 macOS 版的 InfoPanel.rows 相同 */
export function infoRows(o: { name: string; type: string; width: number; height: number; fileSize: number }, s: Shot): [string, string][] {
  const r: [string, string][] = [['文件', o.name], ['类型', o.type],
    ['尺寸', `${o.width} × ${o.height}（${(o.width * o.height / 1e6).toFixed(1)} MP）`], ['大小', fileSize(o.fileSize)]]
  const cam = [s.make, s.model].filter(Boolean)
  if (cam.length) r.push(['相机', cam.join(' ')])
  if (s.lens) r.push(['镜头', s.lens])
  if (s.focal) r.push(['焦距', `${s.focal.toFixed(0)} mm`])
  if (s.aperture) r.push(['光圈', `f/${s.aperture.toFixed(1)}`])
  if (s.exposure && s.exposure > 0) r.push(['快门', s.exposure >= 0.4 ? `${s.exposure.toFixed(1)} s` : `1/${Math.round(1 / s.exposure)} s`])
  if (s.iso) r.push(['ISO', String(s.iso)])
  if (s.date) r.push(['拍摄', s.date])
  if (s.profile) r.push(['色彩', s.profile])
  if (s.depth) r.push(['位深', `${s.depth} 位`])
  return r
}
