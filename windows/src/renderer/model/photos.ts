// 照片对象的生命周期：谁在用、什么时候释放，以及"已经解码好、点开就能用"的那几张。
import type { EditDocument, EditParameters } from '../../shared/params.ts'
import type { Photo } from '../engine/types.ts'
import { currentOf, docVersion, openDoc } from './docs.ts'
import { api, engine, sleep } from './env.ts'
import { activeWithin, browsing, currentPath, itemIndex, items, opening, source } from './state.ts'
import { thumbsBusy } from './thumbs.ts'

// ---------- 引用计数：画布、备用缓存、缩略图和导出可能同时用着同一张 ----------

const users = new Map<Photo, number>()
export function retain(p: Photo): Photo { users.set(p, (users.get(p) ?? 0) + 1); return p }
export function release(p: Photo): void {
  const n = (users.get(p) ?? 1) - 1
  if (n > 0) { users.set(p, n); return }
  users.delete(p)
  p.dispose()
  const path = p.info.path
  if (![...users.keys()].some(o => o.info.path === path)) void api.photo.release(path).catch(() => {})
}

/** 打开一张照片。用完要 release */
export async function openPhoto(path: string): Promise<Photo> {
  const info = await api.photo.open(path)
  return retain(engine.createPhoto(info, level => api.photo.pixels(path, level)))
}

// ---------- 渲染前的准备 ----------

const loadingLUT = new Map<string, Promise<void>>()
export async function ensureLUT(p: EditParameters): Promise<void> {
  const path = p.lut.path
  if (!path || engine.hasLUT(path)) return
  let job = loadingLUT.get(path)
  if (!job) {
    job = api.photo.lut(path).catch(() => null).then(lut => { engine.setLUT(path, lut) }).finally(() => loadingLUT.delete(path))
    loadingLUT.set(path, job)
  }
  return job
}

const detecting = new WeakMap<Photo, Promise<void>>()
export function ensureSubject(photo: Photo): Promise<void> {
  if (photo.subject !== undefined) return Promise.resolve()
  let job = detecting.get(photo)
  if (!job) {
    job = api.photo.subject(photo.info.path).then(m => { photo.subject = m }).finally(() => detecting.delete(photo))
    detecting.set(photo, job)
  }
  return job
}

export const needsSubject = (p: EditParameters) => p.masks.some(m => m.enabled && m.kind === 'subject')
/** 渲染成品（导出、缩略图）之前，LUT 和主体蒙版必须都已就绪 */
export async function prepareRender(photo: Photo, p: EditParameters): Promise<void> {
  await ensureLUT(p)
  if (!needsSubject(p)) return
  await ensureSubject(photo)
  if (!photo.subject) throw new Error('无法生成主体蒙版')
}

// ---------- 备用照片 ----------

interface Ready { path: string; stamp: string; photo: Photo; doc: EditDocument }
const capacity = 6
const ready: Ready[] = []            // 最近用过的在最后
const busy = new Map<string, Promise<void>>()

/** 文件被别的程序改过之后，大小或修改时间会变，备用的那份就不能再用 */
function stampOf(path: string): string {
  const i = itemIndex.value.get(path)
  return i === undefined ? '' : `${items.value[i].size}|${items.value[i].mtime}`
}

export function getReady(path: string): Ready | null {
  const i = ready.findIndex(e => e.path === path)
  if (i < 0) return null
  const [e] = ready.splice(i, 1)
  if (e.stamp !== stampOf(path)) { release(e.photo); return null }
  ready.push(e)
  return e
}
export function dropReady(path: string): void {
  const i = ready.findIndex(e => e.path === path)
  if (i >= 0) release(ready.splice(i, 1)[0].photo)
}
/** 编辑记录存盘后同步更新备用的那份，翻回来时直接就是最新的 */
export function updateReady(path: string, doc: EditDocument): void {
  const e = ready.find(e => e.path === path)
  if (e) e.doc = doc
}
/** 最多留 6 张；其中放大看过、带着全尺寸像素的，除了正在编辑的只再留一张，不然内存吃不消 */
export function trimReady(): void {
  while (ready.length > capacity) release(ready.shift()!.photo)
  let big = 0
  for (const e of ready.toReversed()) {
    const { width, height } = e.photo.fullSize
    if (e.photo === source.value || !e.photo.has('full') || width * height < 8e6 || ++big <= 1) continue
    dropReady(e.path)
  }
}

let decoding = 0
let waiting: (() => void)[] = []

/**
 * 解码照片并读好编辑记录，返回值里的 photo 用完要 release。被取消时返回 null，打不开时抛错。
 * 同一张照片若已经有人在准备，就等它的结果，不重复解码。
 */
export async function prepare(path: string, cancelled: () => boolean): Promise<Ready | null> {
  while (busy.has(path)) await busy.get(path)
  const hit = getReady(path)
  if (hit) { retain(hit.photo); return hit }
  if (cancelled()) return null

  let finish!: () => void
  busy.set(path, new Promise(r => { finish = r }))
  const stamp = stampOf(path)
  let photo: Photo | null = null, counted = false
  try {
    // 飞快地连按方向键时，中途那些照片还没轮到就已经取消了，不会白白解码
    while (decoding >= 3) { await new Promise<void>(r => waiting.push(r)); if (cancelled()) return null }
    decoding++; counted = true
    photo = await openPhoto(path)
    if (cancelled()) return null
    await photo.load('proxy')
    let doc: EditDocument, version: number
    do {
      version = docVersion(path)
      doc = await openDoc(path, photo)
      await ensureLUT(currentOf(doc))
    } while (version !== docVersion(path))
    const e: Ready = { path, stamp, photo: retain(photo), doc }
    ready.push(e)
    photo = null                 // 交给调用者了
    trimReady()
    return e
  } finally {
    if (photo) release(photo)
    if (counted) { decoding--; const w = waiting; waiting = []; w.forEach(f => f()) }
    busy.delete(path)
    finish()
  }
}

// ---------- 提前准备 ----------
// 先后次序：正在打开的照片 > 用户正在拖的滑块 > 眼前的缩略图 > 提前准备。排在后面的主动让路。

let hovered: string | null = null
let forward = true
let preloadTimer = 0
let preloadToken = 0
export const setDirection = (f: boolean) => { forward = f }
export const cancelPreload = () => { preloadToken++; clearTimeout(preloadTimer) }

/** 鼠标停在一张照片上，多半接着就要点它 */
export function hover(path: string, on: boolean): void {
  if (on) { hovered = path; schedulePreload(80) } else if (hovered === path) hovered = null
}

export function schedulePreload(delay: number): void {
  clearTimeout(preloadTimer)
  preloadTimer = window.setTimeout(() => void preload(), delay)
}

async function preload(): Promise<void> {
  const token = ++preloadToken, stopped = () => token !== preloadToken
  const list: string[] = []
  if (hovered && (hovered !== currentPath.value || !source.value)) list.push(hovered)
  const i = browsing.value || !currentPath.value ? undefined : itemIndex.value.get(currentPath.value)
  if (i !== undefined) {
    const d = forward ? 1 : -1
    list.push(...[i + d, i + 2 * d, i - d].map(k => items.value[k]?.path).filter(p => p !== undefined))
  }
  for (const path of list) {
    while (!stopped() && (opening.value || thumbsBusy() || activeWithin(1000))) await sleep(50)
    if (stopped()) return
    try {
      // 解码到一半时用户正好点开了它：接着做完，不要从头再来
      const r = await prepare(path, () => stopped() && currentPath.value !== path)
      if (r) release(r.photo)
    } catch { /* 打不开的照片等用户真的点开时再报错 */ }
  }
}
