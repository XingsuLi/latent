import fs from 'node:fs'
import path from 'node:path'
import { LibRaw, LibRawError } from '@colorhythm/libraw-wasm'
import sharp from 'sharp'
import { levelLongEdge, type Level, type PixelBuffer } from '../../shared/api.ts'
import { asShotWhite, type RawInfo, type Vec3 } from '../../shared/color.ts'
import { memory } from '../formats/bytes.ts'
import { Tiff, ascii, long, rational, readExif, short, tag, type Exif } from '../formats/exif.ts'
import { acceptable, findPreview } from '../formats/preview.ts'
import { resize, shotOf } from './bitmap.ts'
import { asset } from './heic.ts'
import { meanLuma, solveBaseGain } from './pixels.ts'
import { DecodeError, infoRows, levelSize, type Source } from './source.ts'

let module: any
async function load(): Promise<any> {
  const wasm = fs.readFileSync(asset('libraw.wasm'))
  return module ??= await LibRaw.initialize(wasm.buffer.slice(wasm.byteOffset, wasm.byteOffset + wasm.byteLength) as ArrayBuffer)
}
export const rawHeap = (): number => module?.HEAPU8.length ?? 0

function guard<T>(f: () => T): T {
  try { return f() } catch (e) {
    if (!(e instanceof LibRawError)) throw e
    throw new DecodeError(e.code === -2 ? '不支持这台相机的 RAW 格式' : e.code === -100007 ? '内存不足' : 'RAW 文件已损坏')
  }
}

export async function openLibRaw(data: Buffer): Promise<LibRaw> {
  await load()
  const lr = new LibRaw()
  await lr.waitUntilReady()
  try { guard(() => lr.open(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength))) } catch (e) { lr.dispose(); throw e }
  return lr
}

/** LibRaw 的方向编号（按位：4 = 转置，2 = 上下翻，1 = 左右翻）→ EXIF 的 1...8 */
const exifOrientation = [1, 2, 4, 3, 5, 8, 6, 7]
const visible = (lr: LibRaw) => ({ width: lr.getActiveWidth(), height: lr.getActiveHeight() })

export interface RawPreview { jpeg: Buffer; orientation: number; width: number; height: number }

/** 文件头里能直接找到的预览都不合用时，再请 LibRaw 找（奥林巴斯等藏在厂商私有标签里的） */
export async function libRawPreview(lr: LibRaw, minEdge: number): Promise<RawPreview | null> {
  try {
    lr.unpackThumb()
    const t = lr.dcrawMakeMemThumb(), size = visible(lr)
    if (!acceptable(t, size, minEdge)) return null
    const jpeg = t.type_ === 'LIBRAW_IMAGE_JPEG' ? Buffer.from(t.data)
      : t.type_ === 'LIBRAW_IMAGE_BITMAP' && t.bits === 8 && (t.colors === 3 || t.colors === 1)
        ? await sharp(t.data, { raw: { width: t.width, height: t.height, channels: t.colors } }).jpeg({ quality: 90 }).toBuffer() : null
    return jpeg && { jpeg, orientation: exifOrientation[lr.getFlip()] ?? 1, width: t.width, height: t.height }
  } catch { return null }
}

/** EXIF 读不出来的 RAW（X3F、MRW 等不是 TIFF 结构的），用 LibRaw 解析出的拍摄参数拼一份 */
export function libRawExif(lr: LibRaw): Exif {
  const c = lr.getIParams(), o = lr.getImgOther(), e: Exif = { image: new Map(), photo: new Map(), gps: new Map() }
  if (c.make) e.image.set(tag.make, ascii(c.make))
  if (c.model) e.image.set(tag.model, ascii(c.model))
  if (o.artist) e.image.set(tag.artist, ascii(o.artist))
  if (o.shutter > 0) e.photo.set(tag.exposureTime, rational(o.shutter))
  if (o.aperture > 0) e.photo.set(tag.fNumber, rational(o.aperture))
  if (o.focal_len > 0) e.photo.set(tag.focalLength, rational(o.focal_len))
  if (o.iso_speed > 0) e.photo.set(tag.iso, o.iso_speed < 65536 ? short(Math.round(o.iso_speed)) : long(Math.round(o.iso_speed)))
  if (o.timestamp > 0n) {
    const d = new Date(Number(o.timestamp) * 1000), p = (n: number) => String(n).padStart(2, '0')
    e.photo.set(tag.dateOriginal, ascii(`${d.getFullYear()}:${p(d.getMonth() + 1)}:${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`))
  }
  return e
}
/** 镜头名：先看标准字段，再看厂商私有标签。绑定库算错了后者的偏移（少了对齐的 2 字节），所以按 libraw_lensinfo_t 的布局直接读。 */
export function libRawLens(lr: LibRaw): string | null {
  const p = module._libraw_get_lensinfo((lr as any).lr), at = (o: number) => Buffer.from(module.HEAPU8.slice(p + o, p + o + 128)).toString('utf8').replace(/\0[^]*$/, '').trim()
  return at(148) || at(568) || null
}

/** DNG 的默认裁切，相对有效区左上角、转正之前。越界或没写就不裁 */
function defaultCrop(data: Buffer, size: { width: number; height: number }) {
  const t = Tiff.open(memory(data)), root = t?.ifd(t.first).refs
  if (t && root?.has(0xc612)) for (const o of [t.first, ...t.numbers(root.get(0x14a))]) {
    const r = t.ifd(o).refs, [width, height] = t.numbers(r.get(0xc620)).map(Math.round), [x, y] = r.has(0xc61f) ? t.numbers(r.get(0xc61f)).map(Math.round) : [0, 0]
    if (t.numbers(r.get(0xfe))[0] === 0 && width > 0 && height > 0 && x >= 0 && y >= 0 && x + width <= size.width && y + height <= size.height) return { x, y, width, height }
  }
  return null
}

/** 绿色归一为 1；第 4 个系数（第二个绿）常常是 0，不参与 */
function multipliers(get: (i: number) => number): Vec3 | null {
  const m = [get(0), get(1), get(2)]
  return m.every(v => Number.isFinite(v) && v > 1e-5) ? [m[0] / m[1], 1, m[2] / m[1]] : null
}

export async function openRAW(file: string, data: Buffer): Promise<Source> {
  const lr = await openLibRaw(data)
  try {
    guard(() => lr.unpack())
    // 三色传感器输出相机原始色彩；四色和黑白传感器没有 3×3 的相机矩阵可用，改让 LibRaw 直接转成线性 sRGB
    const native = lr.getColors() === 3, mono = lr.getColors() === 1
    const daylight = native && multipliers(i => lr.getPreMul(i)) || [1, 1, 1] as Vec3
    const camera = native && multipliers(i => lr.getCamMul(i)) || null
    const matrix = native ? [0, 1, 2].flatMap(i => [0, 1, 2].map(j => lr.getRgbCam(i, j))) : [1, 0, 0, 0, 1, 0, 0, 0, 1]
    const sensor = visible(lr), aspect = lr.getPixelAspect(), flip = lr.getFlip()
    const crop = aspect === 1 && defaultCrop(data, sensor) || { x: 0, y: 0, ...sensor }, size = { width: crop.width, height: crop.height }
    if (aspect > 0 && aspect < 1) size.height = Math.floor(size.height / aspect + 0.5)
    else if (aspect > 1) size.width = Math.floor(size.width * aspect + 0.5)
    const upright = (s: { width: number; height: number }) => flip & 4 ? { width: s.height, height: s.width } : s

    let state: 'half' | 'full' | null = null      // 解码器里现在留着哪一种结果，同一种不用重算
    const process = (half: boolean) => {
      const want = half ? 'half' : 'full'
      if (state === want) return
      state = null
      lr.setHalfSize(half ? 1 : 0); lr.setDemosaic(3); lr.setOutputColor(native ? 0 : 1); lr.setOutputBps(16)
      lr.setGamma(0, 1); lr.setGamma(1, 1); lr.setNoAutoBright(1); lr.setHighlight(2)
      lr.setUseCameraWb(camera || !native && !mono ? 1 : 0)
      // 相机没记白平衡时 LibRaw 会改用自动白平衡，那样就不知道乘了多少；明确指定按日光处理
      if (native && !camera) { daylight.forEach((v, i) => lr.setUserMul(i, v)); lr.setUserMul(3, 1) }
      guard(() => lr.dcrawProcess())
      state = want
    }
    /** 取出处理结果并转正。直接从 libraw_data_t 的第一个字段（image 指针）读，省掉一份几百 MB 的中间拷贝。 */
    const extract = () => {
      const { width: w, height: h } = visible(lr), heap = module.HEAPU8.buffer
      const src = new Uint16Array(heap, new DataView(heap).getUint32((lr as any).lr, true), w * h * 4)
      const k = w < sensor.width * 0.75 ? 0.5 : 1, whole = crop.width === sensor.width && crop.height === sensor.height
      const x0 = Math.floor(crop.x * k), y0 = Math.floor(crop.y * k), cw = whole ? w : Math.floor(crop.width * k), ch = whole ? h : Math.floor(crop.height * k)
      const s = upright({ width: cw, height: ch }), out = new Uint16Array(s.width * s.height * 3)
      const index = (row: number, col: number) => {
        if (flip & 4) [row, col] = [col, row]
        if (flip & 2) row = ch - 1 - row
        if (flip & 1) col = cw - 1 - col
        return (y0 + row) * w + x0 + col
      }
      const first = index(0, 0), dx = (index(0, 1) - first) * 4, dy = (index(1, 0) - first) * 4
      const g = mono ? 0 : 1, b = mono ? 0 : 2
      for (let y = 0, o = 0; y < s.height; y++) {
        for (let x = 0, p = first * 4 + y * dy; x < s.width; x++, p += dx, o += 3) { out[o] = src[p]; out[o + 1] = src[p + g]; out[o + 2] = src[p + b] }
      }
      return { ...s, data: out }
    }
    const long1 = Math.max(size.width, size.height), halfEdge = Math.ceil(long1 / 2)
    const pixels = async (level: Level): Promise<PixelBuffer> => {
      const edge = level === 'full' ? long1 : Math.min(levelLongEdge[level], long1)
      process(level !== 'full' && (halfEdge >= 2300 || edge <= halfEdge))
      const px = extract(), to = levelSize(full.width, full.height, level)
      const smaller = level !== 'full' && to.width < px.width ? to : px       // 半尺寸解码可能比要求的略小，绝不放大
      return { width: smaller.width, height: smaller.height, channels: 3, encoding: 'camera16', data: await resize(px.data, px, 3, smaller) as Uint16Array }
    }

    let full = upright(size)
    let ready = await pixels('proxy')
    if (Math.abs(ready.width / ready.height / (full.width / full.height) - 1) > 0.01) {    // 斜排传感器等特例：尺寸以实际解码为准
      process(false)
      const { width, height } = extract()
      full = { width, height }
      ready = await pixels('proxy')
    }
    const applied = [0, 1, 2].map(i => lr.getPreMul(i))       // 处理之后，这里就是 LibRaw 实际乘的系数
    const base = { camToSRGB: matrix, daylightMul: daylight, cameraMul: camera ?? daylight }
    const whiteLevel = native ? Math.min(...applied) / Math.max(...applied) : 1
    const white = asShotWhite(base)
    const raw: RawInfo = { ...base, whiteLevel, asShotTemp: white.temp, asShotTint: white.tint, baseGain: await baseGain(ready, { ...base, whiteLevel }) }

    async function baseGain(px: PixelBuffer, info: Pick<RawInfo, 'camToSRGB' | 'whiteLevel'>): Promise<number> {
      const p = findPreview(memory(data))
      const own = p && (acceptable(p, size, 160) || Math.max(p.width, p.height) >= 320)
        ? { jpeg: data.subarray(p.at, p.at + p.length) } : await libRawPreview(lr, 160)
      if (own) {
        const small = await sharp(own.jpeg, { failOn: 'none' }).resize(256, 256, { fit: 'inside' }).toColourspace('srgb').raw().toBuffer({ resolveWithObject: true }).catch(() => null)
        if (small) return solveBaseGain(px, info, meanLuma(small.data, small.info.channels), flip & 4 ? small.info.height / small.info.width : small.info.width / small.info.height)
      }
      // 没有预览可参考：按"18% 灰曝在传感器白的 1/8 处"的通用测光习惯，增益为 1；DNG 会额外写明该补多少
      const t = Tiff.open(memory(data)), ev = t ? t.numbers(t.ifd(t.first).refs.get(0xc62a))[0] ?? 0 : 0
      return Math.min(Math.max(2 ** ev, 0.5), 8)
    }

    const exif = readExif(memory(data)), shot = shotOf(exif?.photo.size ? exif : libRawExif(lr))
    return {
      info: {
        path: file, isRAW: true, ...full, raw, fileSize: data.length,
        rows: infoRows({ name: path.basename(file), type: 'RAW', ...full, fileSize: data.length }, { ...shot, lens: shot.lens ?? libRawLens(lr), depth: 16 }),
      },
      pixels, ready: { level: 'proxy', pixels: ready }, dispose: () => lr.dispose(),
    }
  } catch (e) { lr.dispose(); throw e }
}
