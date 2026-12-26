// 解码线程的入口。主进程每次只派一个任务过来，做完才派下一个；大缓冲区以转移所有权的方式送回，不拷贝。
import fs from 'node:fs'
import { isMarkedAsUntransferable, parentPort } from 'node:worker_threads'
import sharp, { type Sharp } from 'sharp'
import { levelLongEdge, type ExportRequest, type Level, type PixelBuffer } from '../../shared/api.ts'
import { memory, withFile } from '../formats/bytes.ts'
import { parseCube } from '../formats/cube.ts'
import { readExif, tag, text, ascii, type Exif } from '../formats/exif.ts'
import { buildICC } from '../formats/icc.ts'
import { hasICC, orientJPEG, readIPTC } from '../formats/jpeg.ts'
import { acceptable, findPreview } from '../formats/preview.ts'
import { isRaw } from '../paths.ts'
import { decodeOptions, identify, openBitmap, readBitmap } from './bitmap.ts'
import { encode } from './encode.ts'
import { heifHeap, isHEIC, openHEIC } from './heic.ts'
import { toSRGB8 } from './pixels.ts'
import { libRawExif, libRawLens, libRawPreview, openLibRaw, openRAW, rawHeap, type RawPreview } from './raw.ts'
import { DecodeError, levelSize, type Source } from './source.ts'
import { detectSubject } from './subject.ts'

sharp.cache(false)          // 每张照片只解一两次，缓存留着只占内存
sharp.concurrency(Math.max(1, Math.min(4, sharp.concurrency())))

/** 上一张打开的照片：同一张照片换一级像素时不用重新读文件和解包 */
let held: { key: string; source: Source } | null = null
const drop = () => { held?.source.dispose(); held = null }

async function open(file: string): Promise<Source> {
  const { data, size } = await readBitmap(file)
  return isRaw(file) ? openRAW(file, data) : isHEIC(data) ? openHEIC(file, data) : openBitmap(file, data, size)
}
async function hold(file: string, stamp: string): Promise<Source> {
  const key = file + '\0' + stamp
  if (held?.key !== key) { drop(); held = { key, source: await open(file) } }
  return held!.source
}

/** 相机写在 RAW 里的预览，方向和色彩空间都已标好 */
async function preview(file: string, minEdge: number): Promise<{ jpeg: Buffer; width: number; height: number } | null> {
  const { quick, adobe } = withFile(file, b => {
    const p = findPreview(b)
    return { quick: p && acceptable(p, p.full, minEdge) ? { ...p, jpeg: Buffer.from(b.read(p.at, p.length)) } : null, adobe: readExif(b)?.adobeRGB }
  })
  let p: RawPreview | null = quick
  if (!p) {
    const lr = await openLibRaw(fs.readFileSync(file))
    try { p = await libRawPreview(lr, minEdge) } finally { lr.dispose() }
  }
  if (!p) return null
  const b = memory(p.jpeg)
  return { ...p, jpeg: orientJPEG(p.jpeg, b, p.orientation, adobe && !hasICC(b) ? buildICC('adobeRGB') : null) }
}

const thumbEdge = 480
async function thumbnail(file: string): Promise<Buffer> {
  const finish = (img: Sharp, alpha: boolean) => alpha ? img.png().toBuffer() : img.jpeg({ quality: 85 }).toBuffer()
  const shrink = (data: Buffer) => sharp(data, decodeOptions).resize(thumbEdge, thumbEdge, { fit: 'inside', withoutEnlargement: true })
  if (isRaw(file)) {
    const p = await preview(file, 320).catch(() => null), small = p && await finish(shrink(p.jpeg), false).catch(() => null)
    if (small) return small
  } else {
    const { data } = await readBitmap(file)
    if (!isHEIC(data)) {
      const meta = await identify(data)
      // 嵌了 ICC 的 sharp 会自己转成 sRGB；只在别处标了色彩空间的，走下面自己转
      if (meta.icc || !(meta.format === 'heif' || readExif(memory(data))?.adobeRGB)) return finish(shrink(data), meta.hasAlpha)
    }
  }
  const source = await open(file)
  try {
    const px = source.ready?.pixels ?? await source.pixels('thumb'), { width, height, channels } = px
    const size = levelSize(width, height, thumbEdge)
    return await finish(sharp(toSRGB8(px, source.info.raw), { raw: { width, height, channels } }).resize(size.width, size.height, { fit: 'fill' }), channels === 4)
  } finally { source.dispose() }
}

async function metadata(file: string): Promise<Exif | null> {
  const e = withFile(file, readExif)
  if (!isRaw(file) || (e && e.photo.size && text(e.photo, tag.lensModel))) return e
  // 镜头名在很多 RAW 里只写在厂商私有标签中，LibRaw 认得
  const lr = await openLibRaw(fs.readFileSync(file)).catch(() => null)
  if (!lr) return e
  try {
    const out = e?.photo.size ? e : libRawExif(lr), lens = libRawLens(lr)
    if (lens) out.photo.set(tag.lensModel, ascii(lens))
    return out
  } finally { lr.dispose() }
}

const ops = {
  async open(file: string, stamp: string) {
    const s = await hold(file, stamp), ready = s.ready ?? null
    s.ready = undefined       // 像素转移给主进程之后，这边就不能再用了
    return { info: s.info, ready }
  },
  async pixels(file: string, stamp: string, level: Level): Promise<PixelBuffer> {
    const s = await hold(file, stamp), ready = s.ready
    s.ready = undefined
    return ready?.level === level ? ready.pixels : s.pixels(level)
  },
  async drop() { drop() },
  async embedded(file: string): Promise<Uint8Array | null> {
    const p = await preview(file, 1000)
    if (!p || Math.max(p.width, p.height) <= levelLongEdge.proxy * 1.15) return p && p.jpeg
    // 四五千万像素的整幅预览，界面解起来比这里缩一下再解还慢
    return sharp(p.jpeg, decodeOptions).resize(levelLongEdge.proxy, levelLongEdge.proxy, { fit: 'inside' }).jpeg({ quality: 90 }).toBuffer()
  },
  thumb: thumbnail,
  async subject(file: string, stamp: string) {
    const s = await hold(file, stamp), px = await s.pixels('proxy'), rgb = toSRGB8(px, s.info.raw), { width, height, channels } = px
    return detectSubject(channels === 3 ? rgb : rgb.filter((_, i) => i % 4 !== 3), width, height)
  },
  async lut(file: string) { return parseCube(fs.readFileSync(file)) },
  async encode(px: Uint8Array | Uint16Array, req: ExportRequest) {
    return encode(px, req, req.settings.keepMetadata ? await metadata(req.source) : null, req.settings.keepMetadata ? withFile(req.source, readIPTC) : null)
  },
}
export type Ops = typeof ops

/** 收集结果里可以转移的缓冲区。从 Node 内存池里切出来的、由 sharp 自己分配的，都只能拷贝。 */
function buffers(v: any, out: ArrayBuffer[] = []): ArrayBuffer[] {
  if (ArrayBuffer.isView(v)) { if (v.byteLength === v.buffer.byteLength && v.buffer instanceof ArrayBuffer && !isMarkedAsUntransferable(v.buffer)) out.push(v.buffer) }
  else if (v && typeof v === 'object') for (const x of Object.values(v)) buffers(x, out)
  return out
}

parentPort!.postMessage({ ready: true })
parentPort!.on('message', async ({ op, args }: { op: keyof Ops; args: any[] }) => {
  let reply: any
  try { reply = { value: await (ops[op] as (...a: any[]) => Promise<any>)(...args) } } catch (e: any) {
    // WASM 内存耗尽或内部崩溃之后，这个模块实例就不能再用了，请主进程换一个新线程
    const fatal = e instanceof WebAssembly.RuntimeError || e?.name === 'RuntimeError' || /abort/i.test(String(e?.message))
    reply = { error: e instanceof DecodeError ? { message: e.message } : { message: String(e?.message ?? e), code: e?.code }, clean: e instanceof DecodeError, fatal }
    if (fatal) held = null
  }
  reply.heap = rawHeap() + heifHeap()
  reply.holding = held !== null
  parentPort!.postMessage(reply, buffers(reply.value))
})
