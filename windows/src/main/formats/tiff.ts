import zlib from 'node:zlib'
import { promisify } from 'node:util'
import { long, rational, short, tag, undef, writeTIFF, type Exif, type IFD } from './exif.ts'

const deflate = promisify(zlib.deflate)

/**
 * RGB TIFF：Deflate 压缩 + 水平差分，按条带分块。libvips 写的 TIFF 带不了 EXIF，所以自己写；
 * 各条带交给线程池同时压缩，比单线程快几倍。
 */
export async function encodeTIFF(px: Uint8Array | Uint16Array, width: number, height: number, icc: Buffer, exif: Exif | null): Promise<Buffer> {
  const deep = px instanceof Uint16Array, row = width * 3, perStrip = Math.max(1, Math.floor((1 << 20) / (row * (deep ? 2 : 1))))
  const strips = await Promise.all(Array.from({ length: Math.ceil(height / perStrip) }, (_, i) => {
    const src = px.subarray(i * perStrip * row, Math.min((i + 1) * perStrip, height) * row)
    const d = deep ? new Uint16Array(src.length) : new Uint8Array(src.length)
    for (let y = 0; y < src.length; y += row) {
      d[y] = src[y]; d[y + 1] = src[y + 1]; d[y + 2] = src[y + 2]
      for (let x = y + 3; x < y + row; x++) d[x] = src[x] - src[x - 3]
    }
    return deflate(new Uint8Array(d.buffer), { level: 6 })
  }))
  const image: IFD = new Map([
    ...(exif?.image ?? []),
    [0x100, long(width)], [0x101, long(height)], [0x102, short(...(deep ? [16, 16, 16] : [8, 8, 8]))], [0x103, short(8)], [0x106, short(2)],
    [0x111, long(...strips.map(() => 0))], [0x115, short(3)], [0x116, long(perStrip)], [0x117, long(...strips.map(s => s.length))],
    [0x11c, short(1)], [0x13d, short(2)], [0x8773, undef(icc)],
  ])
  if (!image.has(tag.xRes)) { image.set(tag.xRes, rational(72)); image.set(tag.yRes, rational(72)); image.set(tag.resUnit, short(2)) }
  const subs: [number, IFD][] = exif ? [[tag.exifIFD, exif.photo], [tag.gpsIFD, exif.gps]] : []
  // 条带的位置要等文件头的长度定了才知道，而文件头的长度与填什么数无关：先拼一遍量长度，再填上真实位置
  let at = writeTIFF(image, subs).length
  image.set(0x111, long(...strips.map(s => { const p = at; at += s.length + (s.length & 1); return p })))
  return Buffer.concat([writeTIFF(image, subs), ...strips.flatMap(s => s.length & 1 ? [s, Buffer.alloc(1)] : [s])])
}
