import type { Bytes } from './bytes.ts'
import { jpegSegments, short, tag, writeTIFF } from './exif.ts'

const segment = (marker: number, ...parts: Buffer[]) => {
  const h = Buffer.from([0xff, marker, 0, 0]), n = parts.reduce((s, p) => s + p.length, 2)
  h.writeUInt16BE(n, 2)
  return Buffer.concat([h, ...parts])
}
const exifHead = Buffer.from('Exif\0\0', 'latin1')

/** 从帧头读出尺寸。无损 JPEG（DNG、CR2 用它压 RAW 数据）不是预览图，返回 null。 */
export function jpegSize(b: Bytes, at = 0): { width: number; height: number } | null {
  for (const [m, p] of jpegSegments(b, at)) {
    if (m < 0xc0 || m > 0xcf || m === 0xc4 || m === 0xc8 || m === 0xcc) continue
    const d = b.read(p, 6)
    return m <= 0xc2 && d.length === 6 && d[0] === 8 ? { height: d.readUInt16BE(1), width: d.readUInt16BE(3) } : null
  }
  return null
}

/** 把 EXIF 和 ICC 插到编码好的 JPEG 里，像素数据不动。EXIF 放不下（上限 64 KB）时不写。 */
export function tagJPEG(jpeg: Buffer, exif: Buffer | null, icc: Buffer | null, iptc: Buffer | null = null): Buffer {
  let at = 2
  if (jpeg[2] === 0xff && jpeg[3] === 0xe0) at += 2 + jpeg.readUInt16BE(4)      // JFIF 段必须排在最前面
  const parts: Buffer[] = []
  if (exif && exif.length < 65500) parts.push(segment(0xe1, exifHead, exif))
  if (icc) {
    const max = 65500, n = Math.ceil(icc.length / max)
    for (let i = 0; i < n; i++) parts.push(segment(0xe2, Buffer.from('ICC_PROFILE\0', 'latin1'), Buffer.from([i + 1, n]), icc.subarray(i * max, (i + 1) * max)))
  }
  if (iptc && iptc.length < 65500) parts.push(segment(0xed, Buffer.from('Photoshop 3.0\0', 'latin1'), iptc))
  return Buffer.concat([jpeg.subarray(0, at), ...parts, jpeg.subarray(at)])
}

/** JPEG 里的 IPTC（关键词、标题、版权）：只取 APP13 里的 0x0404 这一块，旧缩略图、分辨率等不带 */
export function readIPTC(b: Bytes): Buffer | null {
  for (const [m, at, n] of jpegSegments(b)) {
    if (m !== 0xed || b.read(at, 14).toString('latin1') !== 'Photoshop 3.0\0') continue
    const d = b.read(at + 14, n - 14)
    for (let p = 0; p + 12 <= d.length && d.toString('latin1', p, p + 4) === '8BIM';) {
      const name = p + 6 + ((d[p + 6] + 2) & ~1), size = name + 4 <= d.length ? d.readUInt32BE(name) : 0, end = name + 4 + size + (size & 1)
      if (d.readUInt16BE(p + 4) === 0x404 && end <= d.length) return Buffer.from(d.subarray(p, end))
      p = end
    }
  }
  return null
}

export const hasICC = (b: Bytes) => [...jpegSegments(b)].some(([m, at]) => m === 0xe2 && b.read(at, 11).toString('latin1') === 'ICC_PROFILE')

/** 相机预览的方向写在 RAW 里，自己带的标记不可靠：去掉原有的 EXIF，换成只含方向的一段。浏览器解码时会照着转。 */
export function orientJPEG(jpeg: Buffer, b: Bytes, orientation: number, icc: Buffer | null): Buffer {
  const keep: Buffer[] = [jpeg.subarray(0, 2)]
  let end = 2
  for (const [m, at, n] of jpegSegments(b)) {
    if (m !== 0xe1) keep.push(jpeg.subarray(end, at + n))
    end = at + n
  }
  return tagJPEG(Buffer.concat([...keep, jpeg.subarray(end)]), writeTIFF(new Map([[tag.orientation, short(orientation)]])), icc)
}
