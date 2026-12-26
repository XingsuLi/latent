// 找出相机写在 RAW 里的最大一张 JPEG 预览。只读文件头和预览本身（几 MB），不碰几十 MB 的传感器数据。
import type { Bytes } from './bytes.ts'
import { Tiff, readExif } from './exif.ts'
import { boxes } from './bmff.ts'
import { jpegSize } from './jpeg.ts'

export interface Preview {
  at: number; length: number; width: number; height: number
  orientation: number                                   // RAW 的方向，1...8
  full: { width: number; height: number } | null        // RAW 的全尺寸（转正之前）；从文件头看不出来时为 null
}

export function findPreview(b: Bytes): Preview | null {
  const found: { at: number; length: number }[] = []
  let full: Preview['full'] = null, orientation = 1
  const sig = b.read(0, 16).toString('latin1')
  if (sig.startsWith('FUJIFILMCCD-RAW')) {
    const h = b.read(84, 8)
    if (h.length === 8) found.push({ at: h.readUInt32BE(), length: h.readUInt32BE(4) })
    orientation = readExif(b)?.orientation ?? 1
  } else if (sig.slice(4, 11) === 'ftypcrx') {
    orientation = readExif(b)?.orientation ?? 1
    for (const x of boxes(b, 0, b.size)) {              // PRVW 盒子：几十字节的头，后面就是 JPEG
      if (x.type !== 'uuid' || x.end - x.at > 32 << 20) continue
      const skip = b.read(x.at, 256).indexOf('ffd8ff', 0, 'hex')
      if (skip >= 0) found.push({ at: x.at + skip, length: x.end - x.at - skip })
    }
  } else {
    const t = Tiff.open(b)
    if (!t) return null
    const seen = new Set<number>(), queue = [t.first]
    while (queue.length && seen.size < 32) {
      const o = queue.shift()!
      if (seen.has(o)) continue
      seen.add(o)
      const { refs, next } = t.ifd(o), n = (tag: number) => t.numbers(refs.get(tag))
      if (o === t.first) orientation = n(0x112)[0] || 1
      const w = n(0x100)[0] ?? 0, h = n(0x101)[0] ?? 0
      if (w * h > (full ? full.width * full.height : 0)) full = { width: w, height: h }
      const crop = n(0xc620)                            // DNG：DefaultCropSize 才是看得见的尺寸
      if (crop.length === 2 && crop[0] > 0 && crop[1] > 0) full = { width: crop[0], height: crop[1] }
      const border = [4, 5, 6, 7].map(k => n(k)[0])     // RW2：传感器的有效区域
      if (sig.startsWith('IIU') && o === t.first && border.every(v => v >= 0)) full = { width: border[3] - border[1], height: border[2] - border[0] }
      const jpg = refs.get(0x2e)                        // RW2：整张 JPEG 直接放在一个标签里
      if (jpg && sig.startsWith('IIU')) found.push({ at: jpg.at, length: jpg.count })
      if (n(0x201)[0] && n(0x202)[0]) found.push({ at: n(0x201)[0], length: n(0x202)[0] })
      const strips = n(0x111), sizes = n(0x117)
      if (strips.length === 1 && [6, 7].includes(n(0x103)[0])) found.push({ at: strips[0], length: sizes[0] })
      queue.push(...n(0x14a))
      if (next) queue.push(next)
    }
  }
  let best: Preview | null = null
  for (const f of found) {
    const s = f.at + f.length <= b.size ? jpegSize(b, f.at) : null
    if (s && s.width * s.height > (best ? best.width * best.height : 0)) best = { ...f, ...s, orientation, full }
  }
  return best
}

/** 太小或构图与 RAW 不一致（比如相机按 16:9 拍、RAW 仍是 3:2）的预览不能用。 */
export function acceptable(p: { width: number; height: number }, full: { width: number; height: number } | null, minEdge: number): boolean {
  if (Math.max(p.width, p.height) < minEdge) return false
  return !full || Math.abs(p.width / p.height / (full.width / full.height) - 1) < 0.02
}
