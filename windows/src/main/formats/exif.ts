// EXIF 就是一个小 TIFF。读：从各种容器里找到它；写：导出时重新生成一份干净的（不带 MakerNote 和缩略图）。
import type { Bytes } from './bytes.ts'
import { memory } from './bytes.ts'
import { exifItem, walk } from './bmff.ts'

export const T = { BYTE: 1, ASCII: 2, SHORT: 3, LONG: 4, RATIONAL: 5, SBYTE: 6, UNDEFINED: 7, SSHORT: 8, SLONG: 9, SRATIONAL: 10, FLOAT: 11, DOUBLE: 12, IFD: 13 } as const
const unit: Record<number, number> = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8, 13: 4 }
/** 字节序翻转时按多大的单元翻：有理数是两个 4 字节整数 */
const swap: Record<number, number> = { 3: 2, 4: 4, 5: 4, 8: 2, 9: 4, 10: 4, 11: 4, 12: 8, 13: 4 }

/** data 一律是小端 */
export interface Entry { type: number; count: number; data: Buffer }
export type IFD = Map<number, Entry>
export interface Exif { image: IFD; photo: IFD; gps: IFD }

export const tag = {
  description: 0x10e, make: 0x10f, model: 0x110, orientation: 0x112, xRes: 0x11a, yRes: 0x11b, resUnit: 0x128, software: 0x131, dateTime: 0x132,
  artist: 0x13b, copyright: 0x8298, exifIFD: 0x8769, gpsIFD: 0x8825, exposureTime: 0x829a, fNumber: 0x829d, iso: 0x8827, exifVersion: 0x9000,
  dateOriginal: 0x9003, makerNote: 0x927c, focalLength: 0x920a, colorSpace: 0xa001, pixelX: 0xa002, pixelY: 0xa003, interopIFD: 0xa005, lensMake: 0xa433, lensModel: 0xa434,
} as const

// ---------- 读 ----------

interface Ref { type: number; count: number; at: number }
/** 按需读取的 TIFF 结构。文件可能是坏的，所以任何越界、过大的值都当作不存在。 */
export class Tiff {
  readonly bytes: Bytes
  readonly base: number
  readonly little: boolean
  readonly first: number
  constructor(bytes: Bytes, base: number, little: boolean) {
    this.bytes = bytes; this.base = base; this.little = little
    this.first = this.u32(4)
  }

  /** ORF、RW2 的魔数和标准 TIFF 不同，其余结构一样 */
  static open(bytes: Bytes, base = 0): Tiff | null {
    const h = bytes.read(base, 4).toString('latin1')
    if (/^II(\*\0|U\0|RO|RS)$/.test(h)) return new Tiff(bytes, base, true)
    if (/^MM(\0\*|OR)$/.test(h)) return new Tiff(bytes, base, false)
    return null
  }

  private u16(o: number) { const b = this.bytes.read(this.base + o, 2); return b.length < 2 ? 0 : this.little ? b.readUInt16LE() : b.readUInt16BE() }
  private u32(o: number) { const b = this.bytes.read(this.base + o, 4); return b.length < 4 ? 0 : this.little ? b.readUInt32LE() : b.readUInt32BE() }

  ifd(offset: number): { refs: Map<number, Ref>; next: number } {
    const refs = new Map<number, Ref>()
    const n = offset >= 8 ? this.u16(offset) : 0
    if (!n || n > 4096) return { refs, next: 0 }
    for (let i = 0; i < n; i++) {
      const p = offset + 2 + i * 12, type = this.u16(p + 2), count = this.u32(p + 4), size = unit[type] * count
      if (!(size > 0)) continue
      refs.set(this.u16(p), { type, count, at: size > 4 ? this.u32(p + 8) : p + 8 })
    }
    return { refs, next: this.u32(offset + 2 + n * 12) }
  }

  entry(r: Ref | undefined, limit = 64 << 10): Entry | null {
    if (!r) return null
    const size = unit[r.type] * r.count
    if (size > limit) return null
    const data = Buffer.from(this.bytes.read(this.base + r.at, size))
    if (data.length < size) return null
    const s = swap[r.type]
    if (!this.little && s) { if (s === 2) data.swap16(); else if (s === 4) data.swap32(); else data.swap64() }
    return { type: r.type, count: r.count, data }
  }

  numbers(r: Ref | undefined): number[] { const e = this.entry(r); return e ? values(e) : [] }
}

export function values(e: Entry): number[] {
  const d = e.data, out: number[] = []
  for (let i = 0; i < e.count; i++) {
    switch (e.type) {
      case T.BYTE: case T.UNDEFINED: case T.ASCII: out.push(d[i]); break
      case T.SBYTE: out.push(d.readInt8(i)); break
      case T.SHORT: out.push(d.readUInt16LE(i * 2)); break
      case T.SSHORT: out.push(d.readInt16LE(i * 2)); break
      case T.LONG: case T.IFD: out.push(d.readUInt32LE(i * 4)); break
      case T.SLONG: out.push(d.readInt32LE(i * 4)); break
      case T.RATIONAL: out.push(d.readUInt32LE(i * 8) / d.readUInt32LE(i * 8 + 4)); break
      case T.SRATIONAL: out.push(d.readInt32LE(i * 8) / d.readInt32LE(i * 8 + 4)); break
      case T.FLOAT: out.push(d.readFloatLE(i * 4)); break
      case T.DOUBLE: out.push(d.readDoubleLE(i * 8)); break
    }
  }
  return out
}

export function num(ifd: IFD, t: number): number | null {
  const e = ifd.get(t), v = e ? values(e)[0] : undefined
  return v !== undefined && Number.isFinite(v) ? v : null
}
export function text(ifd: IFD, t: number): string | null {
  const e = ifd.get(t)
  return e ? e.data.toString('utf8').replace(/\0[^]*$/, '').trim() || null : null
}

// 会原样带走的标签。与像素位置、压缩方式有关的（SubjectArea、FocalPlane…、CFAPattern）裁剪缩放之后就不对了，不带。
const imageTags = new Set<number>([tag.description, tag.make, tag.model, tag.xRes, tag.yRes, tag.resUnit, tag.dateTime, tag.artist, tag.copyright])
const photoTags = new Set<number>([
  tag.exposureTime, tag.fNumber, 0x8822, 0x8824, tag.iso, 0x8830, 0x8831, 0x8832, 0x8833, 0x8834, 0x8835, tag.exifVersion, tag.dateOriginal, 0x9004,
  0x9010, 0x9011, 0x9012, 0x9101, 0x9201, 0x9202, 0x9203, 0x9204, 0x9205, 0x9206, 0x9207, 0x9208, 0x9209, tag.focalLength, 0x9286, 0x9290, 0x9291, 0x9292,
  0x9400, 0x9401, 0x9402, 0x9403, 0x9404, 0x9405, 0xa000, tag.colorSpace, tag.pixelX, tag.pixelY, 0xa215, 0xa217, 0xa300, 0xa301, 0xa401, 0xa402, 0xa403, 0xa404, 0xa405, 0xa406, 0xa407,
  0xa408, 0xa409, 0xa40a, 0xa40c, 0xa420, 0xa430, 0xa431, 0xa432, tag.lensMake, tag.lensModel, 0xa435, 0xa460, 0xa461, 0xa462,
])

export interface ExifInfo extends Exif { orientation: number; /** 相机设成 Adobe RGB 又没嵌配置文件时，只在这里留个记号 */ adobeRGB: boolean }

export function readTIFF(t: Tiff): ExifInfo {
  const out: ExifInfo = { image: new Map(), photo: new Map(), gps: new Map(), orientation: 1, adobeRGB: false }
  const take = (refs: Map<number, Ref>, allowed: (n: number) => boolean, to: IFD) => {
    for (const [k, r] of refs) {
      if (to.has(k) || !allowed(k)) continue
      const e = t.entry(r, 8 << 10)
      if (e) to.set(k, e)
    }
  }
  const root = t.ifd(t.first).refs
  take(root, k => imageTags.has(k), out.image)
  const o = t.numbers(root.get(tag.orientation))[0]
  if (o >= 1 && o <= 8) out.orientation = o
  const exif = t.numbers(root.get(tag.exifIFD))[0], gps = t.numbers(root.get(tag.gpsIFD))[0]
  if (exif) {
    const refs = t.ifd(exif).refs
    take(refs, k => photoTags.has(k), out.photo)
    const interop = t.numbers(refs.get(tag.interopIFD))[0], index = interop ? t.entry(t.ifd(interop).refs.get(1)) : null
    out.adobeRGB = index?.data.toString('latin1', 0, 3) === 'R03' || num(out.photo, tag.colorSpace) === 2
  }
  take(root, k => photoTags.has(k), out.photo)        // 有的 RAW 把拍摄参数直接写在第一个 IFD 里
  if (gps) take(t.ifd(gps).refs, k => k <= 0x1f, out.gps)
  return out
}

/** JPEG 里除图像数据以外的各段：[标记, 段内容的起点, 长度] */
export function* jpegSegments(b: Bytes, base = 0): Generator<[marker: number, at: number, length: number]> {
  if (b.read(base, 2).toString('hex') !== 'ffd8') return
  for (let p = base + 2; ;) {
    const h = b.read(p, 4)
    if (h.length < 4 || h[0] !== 0xff) return
    if (h[1] === 0xff) { p++; continue }          // 填充字节
    if (h[1] === 0xda || h[1] === 0xd9) return
    const n = h.readUInt16BE(2)
    yield [h[1], p + 4, n - 2]
    p += 2 + n
  }
}

function locate(b: Bytes): Tiff[] {
  const one = (t: Tiff | null) => t ? [t] : []
  const head = b.read(0, 16), sig = head.toString('latin1')
  if (head[0] === 0xff && head[1] === 0xd8) {
    for (const [m, at] of jpegSegments(b)) if (m === 0xe1 && b.read(at, 6).toString('latin1') === 'Exif\0\0') return one(Tiff.open(b, at + 6))
    return []
  }
  if (sig.startsWith('\x89PNG')) {
    for (let p = 8; p + 12 <= b.size;) {
      const h = b.read(p, 8)
      if (h.toString('latin1', 4) === 'eXIf') return one(Tiff.open(b, p + 8))
      p += 12 + h.readUInt32BE()
    }
    return []
  }
  if (sig.startsWith('RIFF') && sig.slice(8, 12) === 'WEBP') {
    for (let p = 12; p + 8 <= b.size;) {
      const h = b.read(p, 8), n = h.readUInt32LE(4)
      if (h.toString('latin1', 0, 4) === 'EXIF') return one(Tiff.open(b, b.read(p + 8, 4).toString('latin1') === 'Exif' ? p + 14 : p + 8))
      p += 8 + n + (n & 1)
    }
    return []
  }
  if (sig.startsWith('FUJIFILMCCD-RAW')) {          // RAF：完整的 JPEG 预览自带 EXIF
    const at = b.read(84, 4)
    if (at.length === 4) for (const [m, p] of jpegSegments(b, at.readUInt32BE())) if (m === 0xe1) return one(Tiff.open(b, p + 6))
    return []
  }
  if (sig.slice(4, 8) === 'ftyp') {
    if (sig.slice(8, 11) === 'crx') {               // CR3：IFD0、EXIF、GPS 各是一个独立的 TIFF
      const cmt = new Map([...walk(b, ['moov', 'uuid'])].map(x => [x.type, x.at]))
      return ['CMT1', 'CMT2', 'CMT4'].flatMap(k => cmt.has(k) ? one(Tiff.open(b, cmt.get(k)!)) : [])
    }
    const item = exifItem(b)
    return item ? one(Tiff.open(memory(item))) : []
  }
  return one(Tiff.open(b))
}

export function readExif(b: Bytes): ExifInfo | null {
  let found: Tiff[] = []
  try { found = locate(b) } catch { /* 容器是坏的，当作没有 EXIF */ }
  if (!found.length) return null
  const out = readTIFF(found[0])
  if (found.length > 1) {                           // CR3
    const all = (t: Tiff | undefined, to: IFD, ok: (k: number) => boolean) => {
      if (t) for (const [k, r] of t.ifd(t.first).refs) { const e = ok(k) ? t.entry(r, 8 << 10) : null; if (e) to.set(k, e) }
    }
    all(found[1], out.photo, k => photoTags.has(k))
    all(found[2], out.gps, k => k <= 0x1f)
  }
  return out
}

// ---------- 写 ----------

export const ascii = (s: string): Entry => { const data = Buffer.from(s + '\0', 'utf8'); return { type: T.ASCII, count: data.length, data } }
export const short = (...v: number[]): Entry => { const data = Buffer.alloc(v.length * 2); v.forEach((x, i) => data.writeUInt16LE(x, i * 2)); return { type: T.SHORT, count: v.length, data } }
export const long = (...v: number[]): Entry => { const data = Buffer.alloc(v.length * 4); v.forEach((x, i) => data.writeUInt32LE(x, i * 4)); return { type: T.LONG, count: v.length, data } }
export const rational = (...v: number[]): Entry => {
  const data = Buffer.alloc(v.length * 8)
  v.forEach((x, i) => {
    // 1/250 这样的快门保持成 1/250，其余用万分之一的精度
    const d = x > 0 && x < 1 && Math.abs(1 / x - Math.round(1 / x)) < 1e-3 / x ? Math.round(1 / x) : 0
    data.writeUInt32LE(d ? 1 : Math.round(x * 10000), i * 8); data.writeUInt32LE(d || 10000, i * 8 + 4)
  })
  return { type: T.RATIONAL, count: v.length, data }
}
export const undef = (data: Buffer): Entry => ({ type: T.UNDEFINED, count: data.length, data })

/** 生成一个小端 TIFF：主 IFD 在前，子 IFD 依次跟在后面，大于 4 字节的值紧跟各自的 IFD */
export function writeTIFF(root: IFD, subs: [pointer: number, ifd: IFD][] = []): Buffer {
  const size = (d: IFD) => 6 + d.size * 12 + [...d.values()].reduce((s, e) => s + (e.data.length > 4 ? e.data.length + (e.data.length & 1) : 0), 0)
  const used = subs.filter(([, d]) => d.size > 0), main: IFD = new Map(root)
  for (const [k] of used) main.set(k, long(0))
  let at = 8 + size(main)
  for (const [k, d] of used) { main.set(k, long(at)); at += size(d) }
  const out = Buffer.alloc(at)
  out.write('II*\0', 'latin1'); out.writeUInt32LE(8, 4)
  let p = 8
  for (const d of [main, ...used.map(([, d]) => d)]) {
    let q = p + 6 + d.size * 12
    out.writeUInt16LE(d.size, p); p += 2
    for (const [k, e] of [...d].sort((a, b) => a[0] - b[0])) {
      out.writeUInt16LE(k, p); out.writeUInt16LE(e.type, p + 2); out.writeUInt32LE(e.count, p + 4)
      if (e.data.length > 4) { out.writeUInt32LE(q, p + 8); e.data.copy(out, q); q += e.data.length + (e.data.length & 1) } else e.data.copy(out, p + 8)
      p += 12
    }
    p = q
  }
  return out
}

/** 导出用的 EXIF：方向已经转正，尺寸换成新的，软件名改成 Latent */
export function exportExif(src: Exif, width: number, height: number, srgb: boolean): Exif {
  const image: IFD = new Map(src.image), photo: IFD = new Map(src.photo)
  image.set(tag.orientation, short(1))
  image.set(tag.software, ascii('Latent'))
  if (!photo.has(tag.exifVersion)) photo.set(tag.exifVersion, undef(Buffer.from('0232')))
  photo.set(tag.colorSpace, short(srgb ? 1 : 0xffff))
  photo.set(tag.pixelX, long(width))
  photo.set(tag.pixelY, long(height))
  return { image, photo, gps: src.gps }
}

export const exifBlob = (e: Exif): Buffer => writeTIFF(e.image, [[tag.exifIFD, e.photo], [tag.gpsIFD, e.gps]])
