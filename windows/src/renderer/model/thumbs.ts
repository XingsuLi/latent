// 图库缩略图。磁盘缓存在主进程，这里管的是：只加载眼前的、最新出现的先加载、内存里只留一部分。
import { effect, signal, type Signal } from '@preact/signals'
import type { EditParameters } from '../../shared/params.ts'
import type { Photo } from '../engine/types.ts'
import { api, engine, sleep } from './env.ts'
import { openPhoto, prepareRender, release, retain } from './photos.ts'
import { activeWithin, itemIndex, opening } from './state.ts'

export interface Thumb { url: string; width: number; height: number }

const store = new Map<string, Signal<Thumb | null>>()
const pins = new Map<string, number>()         // 正显示在屏幕上的
const loaded = new Set<string>()               // 有图的，最近加载的在最后
const limit = 600

/** 照片的宽高比，图被清出内存后也留着：胶片条靠它排版 */
export const aspects = new Map<string, number>()
export const aspectsVersion = signal(0)

export function thumb(path: string): Signal<Thumb | null> {
  let s = store.get(path)
  if (!s) store.set(path, s = signal(null))
  return s
}

function forget(path: string): void {
  const s = store.get(path)
  if (s?.value) URL.revokeObjectURL(s.value.url)
  if (s) s.value = null
  loaded.delete(path)
}
/** 换文件夹后，别的文件夹的缩略图都不要了 */
export function keepOnly(paths: ReadonlyMap<string, unknown>): void {
  for (const p of [...store.keys()]) if (!paths.has(p)) { forget(p); store.delete(p); aspects.delete(p) }
}
export function dropThumb(path: string): void { forget(path); store.delete(path); aspects.delete(path) }

// 同一张照片的新图可能比旧图先到（正在读缓存时用户又改了一步），用代号挡住过期的
const generation = new Map<string, number>()

async function show(path: string, blob: Blob, gen: number): Promise<void> {
  const url = URL.createObjectURL(blob), img = new Image()
  img.src = url
  try { await img.decode() } catch { URL.revokeObjectURL(url); return }
  if (!itemIndex.value.has(path) || (generation.get(path) ?? 0) !== gen) { URL.revokeObjectURL(url); return }
  forget(path)
  thumb(path).value = { url, width: img.naturalWidth, height: img.naturalHeight }
  loaded.add(path)
  const aspect = img.naturalWidth / img.naturalHeight
  if (aspects.get(path) !== aspect) { aspects.set(path, aspect); aspectsVersion.value++ }
  if (loaded.size > limit) for (const p of loaded) {
    if (!pins.has(p)) { forget(p); if (loaded.size <= limit) break }
  }
}

// ---------- 按需加载 ----------

const waiting: string[] = []           // 后进先出：快速滚动时，眼前刚出现的格子先加载
const pending = new Set<string>()
let running = 0

/** 格子出现在屏幕上时调用，返回的函数在它离开时调用 */
export function pinThumb(path: string): () => void {
  pins.set(path, (pins.get(path) ?? 0) + 1)
  if (!thumb(path).value) request(path)
  return () => {
    const n = (pins.get(path) ?? 1) - 1
    if (n > 0) pins.set(path, n); else pins.delete(path)
  }
}

function request(path: string): void {
  if (!pending.has(path)) { pending.add(path); waiting.push(path); pump() }
}
/** 原文件被别的程序改过了，重新加载 */
export function reloadThumb(path: string): void {
  generation.set(path, (generation.get(path) ?? 0) + 1)
  if (pins.has(path)) request(path); else forget(path)
}

function pump(): void {
  // 正在打开照片时只留一路，别跟它抢磁盘
  while (running < (opening.value ? 1 : 4) && waiting.length) {
    const path = waiting.pop()!
    if (!pins.has(path)) { pending.delete(path); continue }      // 已经滚过去了
    running++
    void load(path).catch(() => {}).finally(() => { running--; pending.delete(path); pump() })
  }
}
export function startThumbs(): void { effect(() => { if (!opening.value) pump() }) }

async function load(path: string): Promise<void> {
  const gen = generation.get(path) ?? 0
  const r = await api.thumbs.get(path)
  if (r.image) await show(path, new Blob([r.image as Uint8Array<ArrayBuffer>]), gen)
  if (r.render && !jobs.has(path)) enqueue(path, { params: r.render, photo: null })
}

// ---------- 编辑过的照片由渲染引擎画 ----------

interface Job { params: EditParameters; photo: Photo | null }
const jobs = new Map<string, Job>()       // 同一张照片只留最新的一次
let rendering = false

function enqueue(path: string, job: Job): void {
  const old = jobs.get(path)?.photo
  jobs.set(path, job)
  if (old) release(old)
  generation.set(path, (generation.get(path) ?? 0) + 1)
  if (!rendering) void renderAll()
}
/** 改完一步之后更新图库里的缩略图 */
export function refreshThumb(path: string, photo: Photo, params: EditParameters): void {
  enqueue(path, { params, photo: retain(photo) })
}
export const thumbsBusy = () => running > 0 || rendering

async function renderAll(): Promise<void> {
  rendering = true
  while (jobs.size) {
    // 用户还在调整、或者照片正在打开时先等等
    for (let t = 0; t < 5000 && (opening.value || activeWithin(250)); t += 50) await sleep(50)
    const [path, job] = [...jobs].pop()!
    jobs.delete(path)
    if (!job.photo && !pins.has(path)) continue       // 已经滚过去了，下次看到时再画
    const gen = generation.get(path) ?? 0
    let photo = job.photo
    try {
      photo ??= await openPhoto(path)
      const blob = await renderThumb(photo, job.params)
      await show(path, blob, gen)
      await api.thumbs.put(path, job.params, new Uint8Array(await blob.arrayBuffer()))
    } catch (e) {
      console.warn('缩略图渲染失败', path, e)
      // 没渲染成功就先用相机预览顶着，不存盘，下次再试
      const plain = thumb(path).value ? null : await api.photo.embedded(path).catch(() => null)
      if (plain) await show(path, new Blob([plain as Uint8Array<ArrayBuffer>]), gen)
    } finally { if (photo) release(photo) }
  }
  rendering = false
}

async function renderThumb(photo: Photo, p: EditParameters): Promise<Blob> {
  const params = photo.info.isRAW ? p : { ...p, raw: photo.defaultParams.raw }
  await prepareRender(photo, params)
  const level = photo.has('proxy') ? 'proxy' : 'thumb'
  await photo.load(level)
  const img = await engine.image(photo, params, level, 480)
  const c = new OffscreenCanvas(img.width, img.height), ctx = c.getContext('2d')!
  ctx.putImageData(img, 0, 0)
  ctx.globalCompositeOperation = 'destination-over'      // 旋转、透视留下的空白垫上图库的底色
  ctx.fillStyle = '#121212'
  ctx.fillRect(0, 0, c.width, c.height)
  return c.convertToBlob({ type: 'image/jpeg', quality: 0.85 })
}
