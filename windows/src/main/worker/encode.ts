import sharp from 'sharp'
import { exportQuality, type ExportRequest } from '../../shared/api.ts'
import { memory } from '../formats/bytes.ts'
import { tagAVIF } from '../formats/bmff.ts'
import { exifBlob, exportExif, type Exif } from '../formats/exif.ts'
import { buildICC } from '../formats/icc.ts'
import { tagJPEG } from '../formats/jpeg.ts'
import { tagPNG } from '../formats/png.ts'
import { encodeTIFF } from '../formats/tiff.ts'
import { maxPixels } from './bitmap.ts'
import { DecodeError } from './source.ts'

export const exportSize = (width: number, height: number, scale: number) => scale < 0.999
  ? { width: Math.max(1, Math.round(width * Math.max(scale, 0.05))), height: Math.max(1, Math.round(height * Math.max(scale, 0.05))) } : { width, height }

/** 编码成完整的文件数据。像素已经在目标色彩空间里了，这里只缩放、压缩、写上配置文件和元数据，不再动颜色。 */
export async function encode(px: Uint8Array | Uint16Array, req: Pick<ExportRequest, 'width' | 'height' | 'settings'>, source: Exif | null, iptc: Buffer | null = null): Promise<Buffer> {
  const s = req.settings, { width, height } = exportSize(req.width, req.height, s.scale), deep = px instanceof Uint16Array
  if (s.format === 'jpeg' && Math.max(width, height) > 65535) throw new DecodeError('JPEG 的边长不能超过 65535 像素，请缩小尺寸或换一种格式')
  if (s.format === 'avif' && Math.max(width, height) > 16384) throw new DecodeError('AVIF 的边长不能超过 16384 像素，请缩小尺寸或换一种格式')
  let img = sharp(px, { raw: { width: req.width, height: req.height, channels: 3 }, limitInputPixels: maxPixels * 4 })
  if (width !== req.width || height !== req.height) {
    // 在线性光下缩放（与 macOS 版一致），细密的高反差纹理缩小后才不会变暗
    img = img.pipelineColourspace('scrgb').resize(width, height, { fit: 'fill', kernel: 'lanczos3' })
  }
  img = img.toColourspace(deep ? 'rgb16' : 'srgb')
  const exif = source && exportExif(source, width, height, s.colorSpace === 'sRGB'), blob = exif && exifBlob(exif)
  const icc = buildICC(s.colorSpace), q = exportQuality(s.scale), quality = Math.round(q * 100), chromaSubsampling = q >= 0.9 ? '4:4:4' : '4:2:0'
  switch (s.format) {
    case 'jpeg': return tagJPEG(await img.jpeg({ quality, chromaSubsampling }).toBuffer(), blob, icc, iptc)
    case 'png': return tagPNG(await img.png({ compressionLevel: 6, adaptiveFiltering: true }).toBuffer(), blob, icc, s.colorSpace)
    case 'tiff': {
      const { data } = await img.raw({ depth: deep ? 'ushort' : 'uchar' }).toUint8Array()
      return encodeTIFF(deep ? new Uint16Array(data.buffer as ArrayBuffer, data.byteOffset, data.byteLength / 2) : data, width, height, icc, exif)
    }
    case 'avif': {
      const file = await img.avif({ quality, chromaSubsampling, effort: 2 }).toBuffer()
      return tagAVIF(file, memory(file), s.colorSpace === 'displayP3' ? 12 : 1, blob)
    }
  }
}

