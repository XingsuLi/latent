import { batch, useComputed, useSignal, useSignalEffect } from '@preact/signals'
import { useEffect, useLayoutEffect, useRef } from 'preact/hooks'
import type { PhotoEntry } from '../../shared/api.ts'
import { pasteEditsTo, select } from '../model/app.ts'
import { api, errorText, shortcut } from '../model/env.ts'
import {
  addFolderPanel, createSubfolder, crumbs, loadBranch, movePanel, movePhotos, open, openFolder, openPanel, refreshLibrary, removeRoot, toggleExpanded,
  trash, tree,
} from '../model/library.ts'
import { basename, samePath } from '../model/paths.ts'
import { hover } from '../model/photos.ts'
import {
  clipboard, currentFolder, currentPath, edited, expanded, flash, itemIndex, items, libraryVersion, newFolderParent, pendingFolder, roots,
  saveSettings, thumbSize,
} from '../model/state.ts'
import { pinThumb, thumb } from '../model/thumbs.ts'
import { Dialog, Hint, IconButton, openMenu, Track } from './Controls.tsx'
import { Icon } from './Icons.tsx'

const reveal = (path: string) => { void api.files.reveal(path).catch(e => flash(errorText(e))) }

// ---------- 拖放 ----------

/** 正从网格里往外拖的照片。系统拖放把它变成了普通文件，拖回自己窗口时靠它认出来 */
let dragged: string | null = null
function droppedPaths(e: DragEvent): string[] {
  const files = [...e.dataTransfer?.files ?? []].map(f => api.files.pathOf(f)).filter(Boolean)
  return files.length ? files : dragged ? [dragged] : []
}
/** 照片或文件夹拖进窗口 = 打开。从网格里拖出来又松在原处的不算 */
export function dropOnWindow(e: DragEvent): void {
  e.preventDefault()
  const paths = droppedPaths(e).filter(p => !samePath(p, dragged))
  dragged = null
  void open(paths)
}
function startPhotoDrag(e: DragEvent, path: string): void {
  e.preventDefault()          // 交给系统来拖，这样能直接拖进资源管理器或别的程序
  dragged = path
  api.files.startDrag(path)
}

// ---------- 左侧栏：文件夹树 ----------

export function LibrarySidebar() {
  return (
    <nav class="sidebar" aria-label="图库">
      <header>
        <span>图库</span>
        <IconButton icon="refresh" label="重新读取文件夹内容" size={15} onClick={() => void refreshLibrary()} />
        <IconButton icon="plus" label={`添加文件夹到图库  ${shortcut('Ctrl+Shift+O')}`} size={15} onClick={() => void addFolderPanel()} />
      </header>
      {roots.value.length
        ? <div class="tree">{roots.value.map(r => <FolderRow key={r} path={r} name={basename(r)} depth={0} />)}</div>
        : <div class="tree-empty">
            <Hint>图库是空的。添加一个放照片的文件夹，它和里面的子文件夹就会出现在这里。</Hint>
            <button class="btn" onClick={() => void addFolderPanel()}>添加文件夹…</button>
          </div>}
    </nav>
  )
}

/** 树里的一行，展开时递归画出子文件夹。子文件夹只在这一行出现时才去读磁盘。 */
function FolderRow({ path, name, depth }: { path: string; name: string; depth: number }) {
  const branch = useComputed(() => tree.value.get(path)).value
  const unfolded = useComputed(() => expanded.value.has(path)).value
  const selected = useComputed(() => samePath(pendingFolder.value ?? currentFolder.value, path)).value
  const target = useSignal(false)
  useSignalEffect(() => { void libraryVersion.value; void loadBranch(path) })
  const kids = branch?.folders ?? []

  const drag = (e: DragEvent) => {
    if (!e.dataTransfer?.types.includes('Files')) return
    e.preventDefault(); e.stopPropagation()
    e.dataTransfer.dropEffect = 'copy'      // Windows 上系统拖拽只允许复制和链接，写成移动会被拒绝；真正的移动由 movePhotos 来做
    target.value = true
  }
  const context = (e: MouseEvent) => {
    e.preventDefault()
    openMenu(e.clientX, e.clientY, [
      { title: '新建子文件夹…', action: () => { newFolderParent.value = path } },
      { title: '在资源管理器中显示', action: () => reveal(path) },
      ...depth === 0 ? [null, { title: '从图库移除（不删除文件）', action: () => void removeRoot(path) }] : [],
    ])
  }
  return (
    <>
      <div class={`folder ${selected ? 'selected' : ''} ${target.value ? 'target' : ''}`} style={{ paddingLeft: `${depth * 14 + 2}px` }}
        title={path} onContextMenu={context} onDragOver={drag} onDragLeave={() => { target.value = false }}
        onDrop={e => {
          e.preventDefault(); e.stopPropagation()
          target.value = false
          void movePhotos(droppedPaths(e), path)
        }}>
        <button class="twist" aria-label={unfolded ? '收起' : '展开'} aria-expanded={unfolded} disabled={!kids.length}
          onClick={() => toggleExpanded(path)}><Icon name="chevron" size={10} /></button>
        <button class="folder-name" aria-current={selected ? 'true' : undefined} onClick={() => void openFolder(path)}>
          <Icon name="folder" size={16} filled={selected} />
          <span>{name}</span>
          {!!branch?.count && <small>{branch.count}</small>}
        </button>
      </div>
      {unfolded && kids.map(k => <FolderRow key={k.path} path={k.path} name={k.name} depth={depth + 1} />)}
    </>
  )
}

export function NewFolderDialog() {
  const name = useSignal(''), parent = newFolderParent.value
  if (!parent) return null
  const close = () => { newFolderParent.value = null; name.value = '' }
  return (
    <Dialog title="新建文件夹" close={close} submit={() => { void createSubfolder(name.value, parent); close() }}>
      <p>会在「{basename(parent)}」里新建一个子文件夹。</p>
      <input class="text-field" type="text" placeholder="名称" aria-label="名称" autofocus value={name.value}
        onInput={e => { name.value = e.currentTarget.value }} />
      <footer>
        <span class="spacer" />
        <button type="button" class="btn large" onClick={close}>取消</button>
        <button type="submit" class="btn large primary" disabled={!name.value.trim()}>创建</button>
      </footer>
    </Dialog>
  )
}

// ---------- 中间：当前文件夹的照片网格 ----------

export function LibraryGrid() {
  const folder = currentFolder.value
  if (!folder) return <div class="library"><EmptyState /></div>
  const path = crumbs.value
  return (
    <div class="library">
      <header class="grid-head">
        {path.map((p, i) => i === path.length - 1
          ? <h1 key={p}>{basename(p)}</h1>
          : <><button key={p} class="crumb" onClick={() => void openFolder(p)}>{basename(p)}</button><Icon name="chevron" size={10} /></>)}
        <span class="count">{items.value.length} 张照片</span>
        <span class="spacer" />
        <Icon name="dots" size={14} class="dots" />
        <Track class="mini size" plain label="缩略图大小" text={`${Math.round(thumbSize.value)}`} value={thumbSize.value} range={[110, 320]} def={180}
          step={10} snap={0} set={v => { thumbSize.value = v }} end={() => saveSettings({ thumbSize: thumbSize.value })} />
        <Icon name="grid" size={14} />
      </header>
      {items.value.length ? <Cells key={folder} /> : (
        <div class="empty">
          <Icon name="photos" size={40} />
          <p>这个文件夹里没有照片</p>
          <Hint>在左边选一个子文件夹，或者把照片拖进窗口。</Hint>
        </div>
      )}
    </div>
  )
}

function EmptyState() {
  return (
    <div class="empty">
      <Icon name="photos" size={52} />
      <h1>添加一个照片文件夹开始</h1>
      <p>也可以把照片或文件夹直接拖进窗口。支持 JPEG、PNG、TIFF、HEIC 以及各家相机的 RAW</p>
      <div class="row">
        <button class="btn large primary" onClick={() => void addFolderPanel()}>添加文件夹…</button>
        <button class="btn large" onClick={() => void openPanel()}>打开照片…</button>
      </div>
    </div>
  )
}

const gap = 6, rowGap = 10, margin = 12, captionHeight = 20

/** 几千张照片时也只建出眼前这几行的格子 */
function Cells() {
  const box = useRef<HTMLDivElement>(null)
  const width = useSignal(0), height = useSignal(0), top = useSignal(0)
  const layout = useComputed(() => {
    const avail = width.value - 2 * margin, columns = Math.max(Math.floor((avail + gap) / (thumbSize.value + gap)), 1)
    const cell = Math.floor(Math.min((avail - gap * (columns - 1)) / columns, thumbSize.value * 1.35))
    return { columns, cell, left: Math.floor((width.value - columns * cell - (columns - 1) * gap) / 2), row: cell + captionHeight + rowGap }
  })
  const first = useComputed(() => Math.max(Math.floor((top.value - margin) / layout.value.row) - 2, 0) * layout.value.columns)
  const last = useComputed(() => Math.ceil((top.value + height.value) / layout.value.row + 2) * layout.value.columns)

  useLayoutEffect(() => {
    const el = box.current!, measure = () => batch(() => { width.value = el.clientWidth; height.value = el.clientHeight })
    measure()
    const i = currentPath.value === null ? undefined : itemIndex.value.get(currentPath.value)
    if (i !== undefined) {                  // 回到图库时停在刚才那张
      const { row, columns, cell } = layout.value;
      (el.firstElementChild as HTMLElement).style.height = `${totalHeight()}px`       // 列数刚量出来，先把总高度改对才滚得到
      el.scrollTop = margin + Math.floor(i / columns) * row + cell / 2 - el.clientHeight / 2
      top.value = el.scrollTop
    }
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])
  const totalHeight = () => 2 * margin + Math.ceil(items.value.length / layout.value.columns) * layout.value.row - rowGap

  const { columns, cell, left, row } = layout.value, from = first.value
  return (
    <div class="grid-scroll" ref={box} onScroll={e => { top.value = e.currentTarget.scrollTop }}>
      <div class="grid" style={{ height: `${totalHeight()}px` }}>
        {width.value > 0 && items.value.slice(from, last.value).map((p, k) => {
          const i = from + k
          return <PhotoCell key={p.path} photo={p} size={cell} x={left + (i % columns) * (cell + gap)} y={margin + Math.floor(i / columns) * row} />
        })}
      </div>
    </div>
  )
}

/** 一个格子：方形的位置里按照片的真实比例完整显示，横图上下留白、竖图左右留白，不裁切 */
function PhotoCell({ photo, size, x, y }: { photo: PhotoEntry; size: number; x: number; y: number }) {
  const { path, name } = photo
  const selected = useComputed(() => currentPath.value === path).value, changed = useComputed(() => edited.value.has(path)).value
  useEffect(() => pinThumb(path), [path])
  const t = thumb(path).value, room = size - 16
  const aspect = t ? t.width / t.height : 1.5, w = Math.min(room, room * aspect), h = w / aspect
  return (
    <div class={`cell ${selected ? 'selected' : ''}`} style={{ transform: `translate(${x}px, ${y}px)`, width: `${size}px` }}
      role="button" tabIndex={0} aria-label={name} draggable onClick={() => void select(path)}
      onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); void select(path) } }}
      onPointerEnter={() => hover(path, true)} onPointerLeave={() => hover(path, false)}
      onDragStart={e => startPhotoDrag(e, path)} onContextMenu={e => photoMenu(e, path)}>
      <div class="cell-frame" style={{ height: `${size}px` }}>
        <div class={t ? 'photo' : 'photo loading'} style={{ width: `${w}px`, height: `${h}px` }}>
          {t && <img src={t.url} alt="" draggable={false} />}
          {t && changed && <span class="badge" title="这张照片有编辑记录"><Icon name="adjust" size={12} /></span>}
        </div>
      </div>
      <Name text={name} />
    </div>
  )
}

/** 名字太长时省略中间，留住结尾的编号和扩展名 */
export function Name({ text }: { text: string }) {
  const cut = Math.max(text.length - 9, 0)
  return <span class="name"><span>{text.slice(0, cut)}</span><span>{text.slice(cut)}</span></span>
}

/** 网格和胶片条共用的右键菜单 */
export function photoMenu(e: MouseEvent, path: string): void {
  e.preventDefault()
  openMenu(e.clientX, e.clientY, [
    { title: '编辑', action: () => void select(path) },
    { title: '粘贴调整', disabled: !clipboard.value, action: () => void pasteEditsTo(path) },
    null,
    { title: '在资源管理器中显示', action: () => reveal(path) },
    { title: '移动到…', action: () => void movePanel(path) },
    { title: '移到回收站', action: () => void trash(path) },
  ])
}
