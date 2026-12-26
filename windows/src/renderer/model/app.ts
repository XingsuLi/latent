// 打开与切换照片、历史记录、复制粘贴、示波器、蒙版。对应 macOS 版的 AppModel.swift。
import { batch, effect } from '@preact/signals'
import { adoptLook, defaults, maskTitles, same, type EditDocument, type MaskKind } from '../../shared/params.ts'
import type { Photo } from '../engine/types.ts'
import { focusCanvas, redraw } from './canvas.ts'
import { appendStep, currentOf, DocError, loadDoc, openDoc, saveDoc } from './docs.ts'
import { api, debugLog, engine, errorText } from './env.ts'
import { abortGesture } from './gesture.ts'
import { basename } from './paths.ts'
import {
  cancelPreload, ensureLUT, ensureSubject, getReady, openPhoto, prepare, release, retain, schedulePreload,
  setDirection, trimReady, updateReady,
} from './photos.ts'
import {
  browsing, canRedo, canUndo, center, clipboard, cropFree, currentPath, drawn, edit, embedded, flash, history, historyIndex, isOpen,
  itemIndex, items, lastPhoto, opening, params, resetActivity, scopes, selectedMask, selectedSpot, showExport, showMaskOverlay, showOriginal,
  source, subjectBusy, zoom,
} from './state.ts'
import { refreshThumb } from './thumbs.ts'

// ---------- 打开与切换 ----------

/** 每换一张照片就加一。后台送回来的结果代号对不上就作废 */
let token = 0
/** 切换之前要等存盘，等的过程中用户可能又点了别处：以最后一次为准 */
let navigation = 0
export function navigate(): () => boolean { const n = ++navigation; return () => n === navigation }

export async function select(path: string): Promise<void> {
  const latest = navigate()
  if (path === currentPath.value && isOpen.value) { browsing.value = false; focusCanvas(); return }
  if (!(await persist()) || !latest()) return
  const index = itemIndex.value
  setDirection((index.get(path) ?? 0) >= (index.get(currentPath.value ?? '') ?? 0))
  const hit = getReady(path)
  batch(() => {
    leave()
    opening.value = true
    currentPath.value = path
    params.value = lastPhoto.value?.defaultParams ?? defaults.params()
    browsing.value = false
    // 已经提前解码好的直接换上，画面不会先糊一下
    if (hit) { finishOpening(hit.photo, hit.doc); drawn.value = true }
  })
  trimReady()
  focusCanvas()
  if (hit) debugLog(`open ${basename(path)} ready: instant`)
  else await load(path)
}

/** 放下当前照片。只清状态、不存盘，调用前必须已经存好 */
function leave(): void {
  token++
  abortGesture()              // 拖到一半的滑块、画笔不能接着作用到下一张照片上
  cancelPreload()
  setSource(null)
  if (embedded.value) URL.revokeObjectURL(embedded.value)
  embedded.value = null
  drawn.value = false
  opening.value = false
  subjectBusy.value = false
  cropFree.value = false
  showOriginal.value = false
  showExport.value = false
  currentPath.value = null
  selectedMask.value = null
  selectedSpot.value = null
  zoom.value = null
  center.value = { x: 0.5, y: 0.5 }
  scopes.value = null
  history.value = []
  historyIndex.value = 0
  historyDirty = false
  thumbDirty = false
}

function setSource(p: Photo | null): void {
  const old = source.value
  if (p) retain(p)
  source.value = p
  if (old) release(old)
}

/** 一边送出一张能马上看的预览，一边读文件、解码，解码好了再换成可编辑的照片 */
async function load(path: string): Promise<void> {
  const mine = token, alive = () => mine === token, start = performance.now()
  const log = (what: string) => debugLog(`open ${basename(path)} ${what}: ${Math.round(performance.now() - start)} ms`)
  void showEmbedded(path, alive).then(shown => { if (shown) log('preview') })
  try {
    const r = await prepare(path, () => !alive())
    if (!r) return
    if (alive()) { batch(() => finishOpening(r.photo, r.doc)); log('ready') }
    release(r.photo)
  } catch (e) {
    console.error(e)
    if (alive()) await failOpening(e instanceof DocError ? e.message : `无法打开 ${basename(path)}：${errorText(e)}`)
  }
}

async function showEmbedded(path: string, alive: () => boolean): Promise<boolean> {
  const doc = await loadDoc(path).catch(() => null)
  if (!alive() || source.value) return false
  // 编辑过的照片：面板先显示它的数值，画面用改过的缩略图顶着。相机预览是没改过的样子，不能用
  if (doc) { params.value = currentOf(doc); return false }
  const bytes = await api.photo.embedded(path).catch(() => null)
  if (!bytes || !alive() || source.value) return false
  const url = URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>])), img = new Image()
  img.src = url
  const ok = await img.decode().then(() => true, () => false)
  if (!ok || !alive() || source.value) { URL.revokeObjectURL(url); return false }
  embedded.value = url
  return true
}

function finishOpening(photo: Photo, doc: EditDocument): void {
  setSource(photo)
  lastPhoto.value = photo
  opening.value = false
  history.value = doc.history
  historyIndex.value = doc.historyIndex
  params.value = currentOf(doc)
  if (params.value.masks.some(m => m.kind === 'subject')) detectSubject()       // 停用的也识别好，重新启用时马上能用
  resetActivity()
  schedulePreload(50)
}

async function failOpening(message: string): Promise<void> {
  await closePhoto()
  browsing.value = true
  flash(message)
}

export async function closePhoto(): Promise<boolean> {
  if (!(await persist())) return false
  batch(() => { leave(); lastPhoto.value = null })
  return true
}
/** 原文件已经不在了（刚移到回收站），不用再存盘 */
export function abandonPhoto(): void { batch(() => { leave(); lastPhoto.value = null }) }

export function selectNeighbor(delta: number): void {
  const i = currentPath.value === null ? undefined : itemIndex.value.get(currentPath.value)
  const next = i === undefined ? undefined : items.value[i + delta]
  if (next) void select(next.path)
}

/** 在图库网格和编辑界面之间切换 */
export function toggleLibrary(): void {
  if (!browsing.value) { void persist(); browsing.value = true }
  else if (isOpen.value) { browsing.value = false; focusCanvas() }
}

// ---------- 历史记录 ----------

let historyDirty = false, thumbDirty = false
let saving: Promise<boolean> | null = null

/** 把历史记录写盘。返回 false 表示没存成 */
async function save(): Promise<boolean> {
  while (saving || historyDirty) {
    if (saving) { if (!(await saving)) return false; continue }
    const path = currentPath.value!, doc = { history: history.value, historyIndex: historyIndex.value }
    historyDirty = false
    saving = saveDoc(path, doc).then(() => { updateReady(path, doc); return true }, e => {
      if (currentPath.value === path) historyDirty = true
      flash(`编辑记录保存失败：${errorText(e)}`)
      return false
    }).finally(() => { saving = null })
  }
  if (thumbDirty) { thumbDirty = false; refreshThumb(currentPath.value!, source.value!, history.value[historyIndex.value].params) }
  return true
}

const uncommitted = () => {
  const now = history.value[historyIndex.value]
  return source.value !== null && now !== undefined && !same(now.params, params.value)
}

/** 离开当前照片之前调用：连同拖到一半、还没提交的调整一起存好。返回 false 表示没存成，这时不能离开 */
export async function persist(): Promise<boolean> {
  do {                                                      // 存盘的工夫用户可能还在改
    if (uncommitted()) recordStep('调整')
    if (!(await save())) return false
  } while (uncommitted())
  return true
}

/** 一次交互（拖完一个滑块、画完一笔）结束时调用，把当前参数记入历史 */
export function commit(label: string): void {
  if (!uncommitted()) return
  recordStep(label)
  void save()
}

function recordStep(label: string): void {
  const doc = appendStep({ history: history.value, historyIndex: historyIndex.value }, label, params.value)
  batch(() => { history.value = doc.history; historyIndex.value = doc.historyIndex })
  thumbDirty = historyDirty = true
}

export function jump(index: number): void {
  const step = history.value[index]
  if (!step || !source.value) return
  abortGesture()
  batch(() => { historyIndex.value = index; edit(() => step.params); fixSelection() })
  void ensureLUT(params.value).then(() => { redraw(); void computeScopes() })
  if (params.value.masks.some(m => m.kind === 'subject')) detectSubject()
  thumbDirty = historyDirty = true
  void save()
}
export const undo = () => { if (canUndo.value) jump(historyIndex.value - 1) }
export const redo = () => { if (canRedo.value) jump(historyIndex.value + 1) }

function fixSelection(): void {
  if (!params.value.masks.some(m => m.id === selectedMask.value)) selectedMask.value = null
  if (!params.value.spots.some(s => s.id === selectedSpot.value)) selectedSpot.value = null
}

export function resetAll(): void {
  const photo = source.value
  if (!photo) return
  batch(() => { edit(() => photo.defaultParams); fixSelection() })
  commit('全部重置')
}

export function copyEdits(): void {
  if (!source.value) return
  clipboard.value = params.value
  flash('已复制调整')
}

export function pasteEdits(): void {
  const look = clipboard.value
  if (!source.value || !look) return
  edit(p => adoptLook(p, look))
  void ensureLUT(params.value).then(() => { redraw(); void computeScopes() })
  commit('粘贴调整')
}

const pasting = new Map<string, Promise<void>>()
/** 移动、删除一张照片之前，等它的粘贴做完 */
export const pasted = (path: string): Promise<void> => pasting.get(path) ?? Promise.resolve()
/** 粘贴到网格或胶片条里的某一张，不用先打开它 */
export async function pasteEditsTo(path: string): Promise<void> {
  const job = pasted(path).then(() => paste(path)).catch(e => flash(`无法粘贴调整：${errorText(e)}`))
  pasting.set(path, job)
  await job
  if (pasting.get(path) === job) pasting.delete(path)
}
async function paste(path: string): Promise<void> {
  const look = clipboard.value
  if (!look) return
  if (path === currentPath.value) { if (source.value) pasteEdits(); else flash('照片还在载入，请稍候再粘贴'); return }
  let photo: Photo
  try { photo = await openPhoto(path) } catch { flash(`无法打开 ${basename(path)}`); return }
  try {
    const doc = await openDoc(path, photo)
    // 读记录、存盘的工夫，用户可能把这一张打开了：那就粘贴到打开的这份上，免得互相覆盖
    if (path === currentPath.value && source.value) { pasteEdits(); return }
    const now = currentOf(doc), next = adoptLook(now, look)
    if (!same(now, next)) {
      const changed = appendStep(doc, '粘贴调整', next)
      await saveDoc(path, changed)
      updateReady(path, changed)
      refreshThumb(path, photo, next)
      if (path === currentPath.value && source.value) pasteEdits()
    }
    flash(`已粘贴到 ${basename(path)}`)
  } catch (e) { flash(`无法粘贴调整：${errorText(e)}`) } finally { release(photo) }
}

// ---------- 示波器 ----------

let scopeBusy = false, scopePending = false, scopesDeferred = false
export const scopesBusy = () => scopeBusy

/** 同时最多算一次，期间又有变化就在算完后补算最新的 */
async function computeScopes(): Promise<void> {
  const photo = source.value
  if (!photo || scopesDeferred) return
  if (scopeBusy) { scopePending = true; return }
  scopeBusy = true
  const data = await engine.scopes(photo, params.value).catch(() => null)
  scopeBusy = false
  if (source.value === photo) scopes.value = data
  if (scopePending) { scopePending = false; void computeScopes() }
}
/** 拖动裁剪框期间先不算，松手后再算一次 */
export function deferScopes(on: boolean): void {
  if (scopesDeferred === on) return
  scopesDeferred = on
  if (!on) void computeScopes()
}

// ---------- 蒙版 ----------

export function addMask(kind: MaskKind): void {
  if (!source.value) return
  const title = maskTitles[kind], n = params.value.masks.filter(m => m.kind === kind).length + 1
  const mask = defaults.mask(kind, `${title} ${n}`)
  batch(() => {
    edit(p => ({ ...p, masks: [...p.masks, mask] }))
    selectedMask.value = mask.id
    showMaskOverlay.value = true
  })
  commit(`添加蒙版：${title}`)
  if (kind === 'subject') detectSubject()
}

export function deleteMask(id: string): void {
  batch(() => {
    edit(p => ({ ...p, masks: p.masks.filter(m => m.id !== id) }))
    if (selectedMask.value === id) selectedMask.value = params.value.masks.at(-1)?.id ?? null
  })
  commit('删除蒙版')
}

export function deleteSpot(id: string): void {
  batch(() => {
    selectedSpot.value = null
    edit(p => ({ ...p, spots: p.spots.filter(s => s.id !== id) }))
  })
  commit('删除污点')
}

function detectSubject(): void {
  const photo = source.value
  if (!photo || photo.subject || subjectBusy.value) return
  subjectBusy.value = true
  void ensureSubject(photo).catch(e => console.error('主体识别失败', e)).then(() => {
    if (source.value !== photo) return
    subjectBusy.value = false
    if (!photo.subject) flash('这张照片里没有识别到明显的主体')
    redraw()
    void computeScopes()
  })
}

export async function loadLUT(): Promise<void> {
  const mine = token, path = await api.dialog.openLUT()
  if (!path || mine !== token) return
  const lut = await api.photo.lut(path).catch(() => null)
  if (mine !== token) return
  if (!lut) { flash('无法解析这个 LUT 文件'); return }
  engine.setLUT(path, lut)
  edit(p => ({ ...p, lut: { ...p.lut, path } }))
  commit('载入 LUT')
}

/** 参数或照片一变就重算示波器 */
export function startScopes(): void { effect(() => { void params.value; void source.value; void computeScopes() }) }
