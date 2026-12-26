// 图库 = 用户添加的若干个磁盘文件夹。应用不导入、不复制照片，只是浏览这些文件夹。对应 macOS 版的 Library.swift。
import { batch, computed, signal } from '@preact/signals'
import type { FolderEntry, FolderListing, Settings } from '../../shared/api.ts'
import { abandonPhoto, closePhoto, navigate, pasted, persist, select } from './app.ts'
import { api, errorText } from './env.ts'
import { basename, dirname, isInside, samePath } from './paths.ts'
import { cancelPreload, dropReady } from './photos.ts'
import {
  browsing, currentFolder, currentPath, edited, expanded, flash, itemIndex, items, libraryVersion, pendingFolder, roots, saveSettings, sections,
  sidebarVisible, thumbSize, waveform,
} from './state.ts'
import { dropThumb, keepOnly, reloadThumb } from './thumbs.ts'

const order = new Intl.Collator('zh-Hans-CN', { numeric: true, sensitivity: 'base' })

// ---------- 文件夹树 ----------

/** 树里每一行要用的内容：子文件夹和照片张数。只有这一行出现时才去读磁盘 */
export interface Branch { folders: FolderEntry[]; count: number }
export const tree = signal<ReadonlyMap<string, Branch>>(new Map())
const branchVersion = new Map<string, number>()

export async function loadBranch(path: string): Promise<void> {
  const version = libraryVersion.value
  if (branchVersion.get(path) === version) return
  branchVersion.set(path, version)
  const listing = await api.files.list(path).catch(() => null)
  if (branchVersion.get(path) === version) setBranch(path, listing)
}
function setBranch(path: string, listing: FolderListing | null): void {
  tree.value = new Map(tree.value).set(path, { folders: listing?.folders ?? [], count: listing?.photos.length ?? 0 })
}

/** 这个文件夹属于图库里的哪个根文件夹 */
const rootOf = (folder: string) => roots.value.find(r => isInside(folder, r)) ?? null
/** 从图库根文件夹往下、直到 folder 的上一级 */
function parents(folder: string): string[] {
  const root = rootOf(folder), out: string[] = []
  for (let p = folder; root && !samePath(p, root) && dirname(p) !== p;) out.unshift(p = dirname(p))
  return out
}
/** 从图库根文件夹到当前文件夹的路径，用作可点击的面包屑 */
export const crumbs = computed(() => currentFolder.value ? [...parents(currentFolder.value), currentFolder.value] : [])

function expand(paths: string[]): void {
  if (paths.some(p => !expanded.value.has(p))) expanded.value = new Set([...expanded.value, ...paths])
}
export function toggleExpanded(path: string): void {
  const next = new Set(expanded.value)
  if (!next.delete(path)) next.add(path)
  expanded.value = next
}
/** 展开到某个文件夹的所有上级，让它在树里可见 */
const reveal = (folder: string) => expand(parents(folder))

function setRoots(list: string[]): void {
  roots.value = list
  saveSettings({ roots: list })
}
function addRoot(path: string): void {
  if (rootOf(path)) { reveal(path); return }
  // 新根若包含旧根，旧根并入
  setRoots([...roots.value.filter(r => !isInside(r, path)), path].sort((a, b) => order.compare(basename(a), basename(b))))
  expand([path])
}

export async function removeRoot(path: string): Promise<void> {
  if (currentFolder.value && isInside(currentFolder.value, path)) {
    navigate()
    if (!(await closePhoto())) return
    clearFolder()
    saveSettings({ currentFolder: null })
  }
  setRoots(roots.value.filter(r => r !== path))
}

function clearFolder(): void {
  batch(() => { currentFolder.value = null; items.value = [] })
  keepOnly(itemIndex.value)
}

function showListing(folder: string, listing: FolderListing): void {
  batch(() => {
    currentFolder.value = folder
    items.value = listing.photos
    edited.value = new Set(listing.photos.filter(p => p.edited).map(p => p.path))
    setBranch(folder, listing)
  })
  keepOnly(itemIndex.value)
}

/** 返回是否真的打开了。中途用户又点了别的文件夹时以最后一次为准 */
export async function openFolder(path: string): Promise<boolean> {
  const latest = navigate()
  pendingFolder.value = path
  const done = () => { if (latest()) pendingFolder.value = null }
  const stays = currentPath.value !== null && samePath(dirname(currentPath.value), path)
  if (!(stays ? await persist() : await closePhoto()) || !latest()) { done(); return false }
  const listing = await api.files.list(path).catch(() => null)
  if (!latest()) return false
  done()
  if (!listing) { flash(`找不到文件夹「${basename(path)}」`); return false }
  cancelPreload()
  showListing(path, listing)
  saveSettings({ currentFolder: path })
  reveal(path)
  browsing.value = true
  return true
}

export async function restoreLibrary(s: Settings): Promise<void> {
  batch(() => {
    roots.value = s.roots
    thumbSize.value = Math.min(Math.max(s.thumbSize, 110), 320)
    sidebarVisible.value = s.sidebarVisible
    waveform.value = s.waveform
    sections.value = s.sections
  })
  const last = s.currentFolder && rootOf(s.currentFolder) ? [s.currentFolder] : []
  for (const f of [...last, ...s.roots]) {
    if (currentFolder.value) return
    const listing = await api.files.list(f).catch(() => null)
    // 读磁盘的工夫用户可能已经自己打开了别的文件夹
    if (listing && !currentFolder.value && !pendingFolder.value) { showListing(f, listing); reveal(f) }
  }
}

export async function refreshLibrary(): Promise<void> {
  libraryVersion.value++
  const folder = currentFolder.value
  if (!folder) return
  const listing = await api.files.list(folder).catch(() => null)
  if (currentFolder.value !== folder) return
  if (!listing) { if (await closePhoto()) clearFolder(); return }
  const before = new Map(items.value.map(p => [p.path, p]))
  showListing(folder, listing)
  branchVersion.set(folder, libraryVersion.value)
  for (const p of listing.photos) {
    const old = before.get(p.path)
    if (old && (old.size !== p.size || old.mtime !== p.mtime)) reloadThumb(p.path)
  }
}

export async function createSubfolder(name: string, parent: string): Promise<void> {
  if (!name.trim()) return
  try {
    await api.files.createFolder(parent, name)         // 不合法的字符由主进程替换
    expand([parent])
    await refreshLibrary()
  } catch (e) { flash(`无法新建文件夹：${errorText(e)}`) }
}

// ---------- 打开 ----------

/** 打开文件夹会把它加入图库；打开单张照片会把它所在的文件夹加入图库并直接进入编辑 */
export async function open(paths: string[]): Promise<void> {
  if (!paths.length) return
  const found = await api.files.classify(paths)
  const folders = found.filter(f => f.kind === 'folder').map(f => f.path), photo = found.find(f => f.kind === 'photo')?.path
  folders.forEach(addRoot)
  if (photo) {
    const folder = dirname(photo)
    addRoot(folder)
    if (!samePath(currentFolder.value, folder) && !(await openFolder(folder))) return
    if (!itemIndex.value.has(photo)) await refreshLibrary()        // 刚刚才放进这个文件夹的
    const item = items.value.find(p => samePath(p.path, photo))
    if (item) await select(item.path); else flash(`无法打开 ${basename(photo)}`)
  } else if (folders.length) await openFolder(folders.at(-1)!)
  else flash('没有找到可以打开的图片')
}

export async function openPanel(): Promise<void> { await open(await api.dialog.openPhotos()) }
export async function addFolderPanel(): Promise<void> {
  await open(await api.dialog.openFolders({ title: '选择要加入图库的文件夹', button: '添加', multiple: true }))
}

// ---------- 照片文件操作 ----------

function removeItem(path: string): void {
  items.value = items.value.filter(p => p.path !== path)
  dropThumb(path)
  dropReady(path)
}

/** 把当前文件夹里的照片移到另一个文件夹，编辑记录跟着照片走 */
export async function movePhotos(paths: string[], folder: string): Promise<void> {
  const mine = items.value.map(i => i.path).filter(i => paths.some(p => samePath(p, i)) && !samePath(dirname(i), folder))
  if (!mine.length) return
  const name = basename(folder)
  let moved = 0, problem: string | null = null
  for (const path of mine) {
    try {
      const there = await api.files.list(folder)
      if (there?.photos.some(p => p.name.toLowerCase() === basename(path).toLowerCase())) {
        problem = `「${name}」里已有同名文件 ${basename(path)}`
        continue
      }
      await pasted(path)
      // 当前照片先存盘再关掉；正在载入的也要停下来，免得记录写到旧位置
      if (path === currentPath.value) { navigate(); if (!(await closePhoto())) return }
      removeItem(path)             // 先从列表里拿掉：跨磁盘要复制好几秒，这期间不能再点开它
      flash(`正在移动 ${basename(path)}…`)
      try { await api.files.move(path, folder) } catch (e) { await refreshLibrary(); throw e }
      moved++
    } catch (e) { problem = `移动失败：${errorText(e)}` }
  }
  if (moved) libraryVersion.value++
  if (problem) flash(problem); else if (moved) flash(`已把 ${moved} 张照片移到「${name}」`)
}

export async function movePanel(path: string): Promise<void> {
  const [folder] = await api.dialog.openFolders({
    title: `把 ${basename(path)} 移动到…`, button: '移动', defaultPath: currentFolder.value ?? undefined,
  })
  if (folder) await movePhotos([path], folder)
}

export async function trash(path: string): Promise<void> {
  const latest = navigate(), index = itemIndex.value.get(path) ?? 0
  await pasted(path)
  if (path === currentPath.value && !(await persist())) return
  try { await api.files.trash(path) } catch (e) { flash(`无法移到回收站：${errorText(e)}`); return }
  const next = items.value[index + 1] ?? items.value[index - 1]
  if (path === currentPath.value) {
    const stay = !browsing.value
    abandonPhoto()
    removeItem(path)
    if (stay && next && latest()) void select(next.path); else browsing.value = true
  } else removeItem(path)
  libraryVersion.value++
  flash('已移到回收站')
}
