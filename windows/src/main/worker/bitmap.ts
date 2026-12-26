import fs from 'node:fs'
import path from 'node:path'
import sharp, { type Sharp } from 'sharp'
import type { Level, PixelBuffer } from '../../shared/api.ts'
import { memory } from '../formats/bytes.ts'
import { decodeBMP } from '../formats/bmp.ts'
import { colorBox } from '../formats/bmff.ts'
import { num, readExif, tag, text, type Exif } from '../formats/exif.ts'
import { adobeProfile, p3Profile, parseICC, srgbProfile, type Profile } from '../formats/icc.ts'
import { toP3 } from './pixels.ts'
import { DecodeError, infoRows, levelSize, type Shot, type Source } from './source.ts'

export const shotOf = (e: Exif | null): Shot => e ? {
  make: text(e.image, tag.make), model: text(e.image, tag.model), lens: text(e.photo, tag.lensModel), focal: num(e.photo, tag.focalLength),
  aperture: num(e.photo, tag.fNumber), exposure: num(e.photo, tag.exposureTime), iso: num(e.photo, tag.iso), date: text(e.photo, tag.dateOriginal),
} : {}

/** 像素上限，挡住声称自己有几十亿像素的坏文件 */
export const maxPixels = 4e8
export const decodeOptions = { failOn: 'none', limitInputPixels: maxPixels, autoOrient: true } as const

export async function resize(data: Uint8Array | Uint16Array, from: { width: number; height: number }, channels: 3 | 4, to: { width: number; height: number }): Promise<Uint8Array | Uint16Array> {
  if (from.width === to.width && from.height === to.height) return data
  const img = sharp(data, { raw: { ...from, channels }, limitInputPixels: maxPixels }).resize(to.width, to.height, { fit: 'fill', kernel: 'lanczos3' })
  return (await rawPixels(img, data instanceof Uint16Array)).data
}

/** 取出 sharp 处理好的像素，不做任何色彩转换 */
export async function rawPixels(img: Sharp, deep: boolean): Promise<{ data: Uint8Array | Uint16Array; channels: number }> {
  const { data, info } = await (deep ? img.toColourspace('rgb16').raw({ depth: 'ushort' }) : img.toColourspace('srgb').raw()).toUint8Array()
  return { data: deep ? new Uint16Array(data.buffer as ArrayBuffer, data.byteOffset, data.byteLength / 2) : data, channels: info.channels }
}

/** 读入位图文件，返回 sharp 认得的数据 */
export async function readBitmap(file: string): Promise<{ data: Buffer; size: number }> {
  const data = await fs.promises.readFile(file), size = data.length
  if (!size) throw new DecodeError('文件是空的')
  if (data.toString('latin1', 0, 2) !== 'BM' || size < 54) return { data, size }
  const b = decodeBMP(data)
  if (!b) throw new DecodeError('不支持这种 BMP')
  const { width, height, channels } = b
  return { data: await sharp(b.data, { raw: { width, height, channels }, limitInputPixels: maxPixels }).png({ compressionLevel: 0 }).toBuffer(), size }
}

export async function identify(data: Buffer) {
  const meta = await sharp(data, decodeOptions).metadata().catch(() => null)
  // 改了扩展名的 SVG 之类 sharp 也能打开，但它们不是照片，还可能引用别的文件
  if (!meta || !['jpeg', 'png', 'webp', 'tiff', 'gif', 'heif'].includes(meta.format)) throw new DecodeError('无法识别的图片格式，或文件已损坏')
  return meta
}

export async function openBitmap(file: string, data: Buffer, fileSize: number): Promise<Source> {
  const meta = await identify(data)
  const { width, height } = meta.autoOrient, exif = readExif(memory(data)), nclx = meta.format === 'heif' ? colorBox(memory(data)) : null
  const icc = meta.icc ?? nclx?.icc, embedded = icc && parseICC(Buffer.from(icc))
  const usable = embedded && embedded.gray === meta.channels < 3         // 有的软件把灰度配置文件错嵌进彩色图片
  const profile: Profile = usable ? embedded : nclx?.primaries === 12 ? p3Profile : exif?.adobeRGB ? adobeProfile : srgbProfile
  const managed = !profile.convert || meta.space === 'cmyk'      // 查找表型的配置文件和 CMYK 交给 lcms
  const deep = !managed && meta.depth !== 'uchar'
  const pixels = async (level: Level): Promise<PixelBuffer> => {
    const size = levelSize(width, height, level)
    let img = sharp(data, { ...decodeOptions, ignoreIcc: !managed })
    if (managed) {
      img = img.withIccProfile('p3')
      if (meta.icc) img = img.pipelineColourspace('xyz')        // 经由 XYZ 直达 P3，不先裁到 sRGB
    }
    if (size.width !== width || size.height !== height) img = img.resize(size.width, size.height, { fit: 'fill', kernel: 'lanczos3' })
    let { data: px, channels: n } = await rawPixels(img, deep).catch(() => { throw new DecodeError('文件已损坏') })
    if (n < 3 || px.length !== size.width * size.height * n) throw new DecodeError('文件已损坏')
    if (n > 4) {                  // TIFF 里存了好几个选区：只要颜色
      const all = px, few = deep ? new Uint16Array(size.width * size.height * 3) : new Uint8Array(size.width * size.height * 3)
      for (let i = 0, o = 0; i < all.length; i += n, o += 3) { few[o] = all[i]; few[o + 1] = all[i + 1]; few[o + 2] = all[i + 2] }
      px = few; n = 3
    }
    const channels = n as 3 | 4
    return !managed && profile.isSRGB && !deep ? { ...size, channels, encoding: 'srgb8', data: px }
      : { ...size, channels, encoding: 'p3_16', data: toP3(px, channels, managed ? p3Profile : profile) }
  }
  return {
    info: {
      path: file, isRAW: false, width, height, raw: null, fileSize,
      rows: infoRows({ name: path.basename(file), type: path.extname(file).slice(1).toUpperCase(), width, height, fileSize },
        { ...shotOf(exif), profile: meta.space === 'cmyk' && !meta.icc ? 'CMYK' : profile.name, depth: meta.bitsPerSample ?? { uchar: 8, ushort: 16, float: 32 }[meta.depth as string] ?? null }),
    },
    pixels, dispose() {},
  }
}
