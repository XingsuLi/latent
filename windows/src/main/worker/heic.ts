// HEIC/HEIF：sharp 自带的 libheif 没有 HEVC 解码器，所以用 WASM 版的 libheif，直接调它的 C 接口。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import factory from 'libheif-js/libheif-wasm/libheif.js'
import type { PixelBuffer } from '../../shared/api.ts'
import { memory } from '../formats/bytes.ts'
import { readExif } from '../formats/exif.ts'
import { p3Profile, parseICC, srgbProfile, type Profile } from '../formats/icc.ts'
import { maxPixels, resize, shotOf } from './bitmap.ts'
import { toP3 } from './pixels.ts'
import { DecodeError, infoRows, levelSize, type Source } from './source.ts'

export const asset = (name: string) => path.join(path.dirname(fileURLToPath(import.meta.url)), name)

let module: any
const load = () => module ??= factory({ wasmBinary: fs.readFileSync(asset('libheif.wasm')) })
export const heifHeap = (): number => module?.HEAPU8.length ?? 0

/** 按内容判断，不看扩展名：iPhone 导出的 .jpg 里常常其实是 HEIC */
export const isHEIC = (b: Buffer) => b.toString('latin1', 4, 8) === 'ftyp' && !/^(avif|avis|crx)/.test(b.toString('latin1', 8, 12))

export function openHEIC(file: string, data: Buffer): Source {
  const M = load(), scratch = M._malloc(32), out = scratch + 16
  const u32 = (p: number) => new DataView(M.HEAPU8.buffer).getUint32(p, true)
  const check = () => { if (u32(scratch)) throw new DecodeError(u32(scratch) === 6 ? '内存不足' : '无法识别的 HEIC 文件，或文件已损坏') }
  const ctx = M._heif_context_alloc()
  let handle = 0
  const dispose = () => {
    if (handle) M._heif_image_handle_release(handle)
    M._heif_context_free(ctx); M._free(scratch)
  }
  let width: number, height: number, bits: number, channels: 3 | 4, profile: Profile
  try {
    const p = M._malloc(data.length)
    if (!p) throw new DecodeError('内存不足')
    M.HEAPU8.set(data, p)
    M._heif_context_read_from_memory(scratch, ctx, p, data.length, 0)      // 它会自己留一份
    M._free(p); check()
    M._heif_context_get_primary_image_handle(scratch, ctx, out); check()
    handle = u32(out)
    // 方向（irot/imir）和裁剪由 libheif 处理，这里拿到的已经是转正后的尺寸；EXIF 里的方向不能再用一遍
    width = M._heif_image_handle_get_width(handle); height = M._heif_image_handle_get_height(handle)
    if (!(width > 0 && height > 0 && width * height <= maxPixels)) throw new DecodeError('图片尺寸不正确')
    bits = M._heif_image_handle_get_luma_bits_per_pixel(handle)
    channels = M._heif_image_handle_has_alpha_channel(handle) ? 4 : 3
    profile = colorProfile()
  } catch (e) { dispose(); throw e }

  function colorProfile(): Profile {
    const n = M._heif_image_handle_get_raw_color_profile_size(handle)
    if (n > 0) {
      const p = M._malloc(n)
      M._heif_image_handle_get_raw_color_profile(scratch, handle, p)
      const icc = parseICC(Buffer.from(M.HEAPU8.slice(p, p + n)))
      M._free(p)
      if (icc?.convert) return icc
    }
    M._heif_image_handle_get_nclx_color_profile(scratch, handle, out)
    if (u32(scratch)) return srgbProfile
    const nclx = u32(out), primaries = u32(nclx + 4)
    M._heif_nclx_color_profile_free(nclx)
    return primaries === 12 ? p3Profile : srgbProfile
  }

  let decoded: Uint8Array | Uint16Array | null = null
  const decode = () => {
    const deep = bits > 8, chroma = (deep ? 14 : 10) + (channels === 4 ? 1 : 0)      // 交错 RGB(A)，8 位或 16 位小端
    M._heif_decode_image(scratch, handle, out, 1, chroma, 0); check()
    const img = u32(out), plane = M._heif_image_get_plane_readonly(img, 10, out), stride = u32(out)
    const row = width * channels * (deep ? 2 : 1), px = new Uint8Array(row * height)
    for (let y = 0; y < height; y++) px.set(M.HEAPU8.subarray(plane + y * stride, plane + y * stride + row), y * row)
    M._heif_image_release(img)
    if (!deep) return px
    const wide = new Uint16Array(px.buffer), k = 65535 / (2 ** bits - 1)
    for (let i = 0; i < wide.length; i++) wide[i] = wide[i] * k + 0.5
    return wide
  }
  return {
    info: {
      path: file, isRAW: false, width, height, raw: null, fileSize: data.length,
      rows: infoRows({ name: path.basename(file), type: path.extname(file).slice(1).toUpperCase(), width, height, fileSize: data.length },
        { ...shotOf(readExif(memory(data))), profile: profile.name, depth: bits }),
    },
    async pixels(level): Promise<PixelBuffer> {
      decoded ??= decode()                      // HEVC 解码慢，整幅只解一次，各级都从它缩小
      const size = levelSize(width, height, level), px = await resize(decoded, { width, height }, channels, size)
      if (profile.isSRGB && px instanceof Uint8Array) return { ...size, channels, encoding: 'srgb8', data: px === decoded ? px.slice() : px }
      return { ...size, channels, encoding: 'p3_16', data: toP3(px, channels, profile) }
    },
    dispose,
  }
}
