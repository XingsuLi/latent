import { useComputed } from '@preact/signals'
import { useEffect } from 'preact/hooks'
import { previewModes, previewTitles, type PreviewMode } from '../engine/types.ts'
import { redo, resetAll, toggleLibrary, undo } from '../model/app.ts'
import { api, shortcut } from '../model/env.ts'
import { basename } from '../model/paths.ts'
import {
  canRedo, canUndo, clipWarning, currentFolder, currentPath, editing, exportProgress, isOpen, itemIndex, items, opening, preview,
  saveSettings, setTool, setZoom, showExport, sidebarVisible, sidePane, source, status, tool, tools, toolTitles, zoomPercent,
} from '../model/state.ts'
import { AdjustPanel, ScopesView } from './AdjustPanels.tsx'
import { CanvasView } from './CanvasView.tsx'
import { IconButton, MenuHost, Spinner } from './Controls.tsx'
import { Icon } from './Icons.tsx'
import { LibraryGrid, LibrarySidebar, Name, NewFolderDialog } from './LibraryViews.tsx'
import { ExportSheet, Filmstrip, HistoryPanel, InfoPanel } from './SidePanels.tsx'
import { CropPanel, HealPanel, MaskPanel } from './ToolPanels.tsx'

/** 整体布局：左边文件夹树｜中间图库网格或编辑画布｜右边工具面板 + 竖排工具栏 */
export function ContentView({ canvas }: { canvas: HTMLCanvasElement }) {
  return (
    <>
      <TitleBar />
      <main>
        {sidebarVisible.value && <LibrarySidebar />}
        <div class="center">
          {/* 画布始终留在页面里（不随切换销毁渲染引擎），图库网格盖在它上面 */}
          <div class="editor" inert={!editing.value}>
            <CanvasBar />
            <CanvasView canvas={canvas} />
            {items.value.length > 0 && <Filmstrip />}
          </div>
          {!editing.value && <LibraryGrid />}
          <Hud />
        </div>
        {editing.value && <RightSidebar />}
      </main>
      <ExportSheet />
      <NewFolderDialog />
      <MenuHost />
    </>
  )
}

function TitleBar() {
  const on = editing.value, title = on && currentPath.value ? basename(currentPath.value) : 'Latent'
  useEffect(() => { document.title = on ? `${title} - Latent` : title }, [title])          // 任务栏上显示的名字
  return (
    <header class="titlebar">
      <div>
        <IconButton icon="menu" label="菜单" onClick={e => {
          const r = (e.currentTarget as Element).getBoundingClientRect()
          void api.popupMenu(Math.round(r.left), Math.round(r.bottom + 2))
        }} />
        <IconButton icon="sidebar" label="显示或隐藏文件夹栏" size={18} onClick={() => {
          sidebarVisible.value = !sidebarVisible.value
          saveSettings({ sidebarVisible: sidebarVisible.value })
        }} />
        {/* 没有打开照片时不显示，免得出现一个点不了的按钮 */}
        {isOpen.value && <button class="switch-view" title={on ? '回到图库网格  G 或 Esc' : '回到正在编辑的照片  G'} onClick={toggleLibrary}>
          <Icon name={on ? 'grid' : 'adjust'} size={16} />{on ? '图库' : '继续编辑'}
        </button>}
        <h1><Name text={title} /></h1>
        <span class="spacer" />
        <IconButton icon="undo" label={`撤销  ${shortcut('Ctrl+Z')}`} size={18} disabled={!on || !canUndo.value} onClick={undo} />
        <IconButton icon="redo" label={`重做  ${shortcut('Ctrl+Shift+Z')}`} size={18} disabled={!on || !canRedo.value} onClick={redo} />
        <IconButton icon="reset" label={`全部重置  ${shortcut('Ctrl+Shift+R')}`} size={18} disabled={!on || !source.value} onClick={resetAll} />
        <IconButton icon="export" label={`导出  ${shortcut('Ctrl+E')}`} size={18} disabled={!source.value} onClick={() => { showExport.value = true }} />
      </div>
    </header>
  )
}

function Hud() {
  const p = exportProgress.value
  return (
    <div class={`hud ${items.value.length && editing.value ? 'above-strip' : ''}`} role="status">
      {p !== null && <div class="pill"><progress value={p} />正在导出…</div>}
      {status.value && <div class="pill">{status.value}</div>}
    </div>
  )
}

/** 画布上方的一条：左边是"返回图库"和当前文件，右边是预览模式、溢出警告、缩放 */
function CanvasBar() {
  const path = currentPath.value, index = path === null ? undefined : itemIndex.value.get(path)
  const off = !source.value || tool.value === 'crop'
  return (
    <div class="canvas-bar">
      <div>
        <button class="back" title="返回图库  Esc 或 G" onClick={toggleLibrary}>
          <Icon name="back" size={12} /><span>{currentFolder.value ? basename(currentFolder.value) : '图库'}</span>
        </button>
        {path !== null && index !== undefined && <>
          <Name text={basename(path)} />
          <small class="count">{index + 1} / {items.value.length}</small>
          {opening.value && <Spinner label="正在解码，完成后即可编辑" />}
        </>}
        <span class="spacer" />
        {tool.value === 'adjust' && <small class="tip">按住照片看原图</small>}
        <select aria-label="预览模式" title="预览模式：峰值对焦、伪色曝光、单通道等" disabled={off} value={preview.value}
          onChange={e => { preview.value = e.currentTarget.value as PreviewMode }}>
          {previewModes.map(m => <option key={m} value={m}>预览：{previewTitles[m]}</option>)}
        </select>
        <button class={`btn warn ${clipWarning.value ? 'accent' : ''}`} aria-pressed={clipWarning.value} disabled={off}
          title="标出溢出的高光（红）和死黑（蓝）  J" onClick={() => { clipWarning.value = !clipWarning.value }}>
          <Icon name="warning" size={13} /><span class="warn-text">溢出警告</span></button>
        <ZoomPercent />
        <button class="btn" disabled={off} title={shortcut('Ctrl+0')} onClick={() => setZoom(null)}>适应</button>
        <button class="btn" disabled={off} title={`${shortcut('Ctrl+1')}，或双击画面`} onClick={() => setZoom(100)}>100%</button>
        <button class="btn" disabled={off} title={shortcut('Ctrl+2')} onClick={() => setZoom(200)}>200%</button>
      </div>
    </div>
  )
}
const ZoomPercent = () => <output class="zoom">{source.value ? `${zoomPercent.value}%` : ''}</output>

// ---------- 右侧：参数面板 + 竖排工具栏 ----------

const toolPanels = { adjust: AdjustPanel, crop: CropPanel, mask: MaskPanel, heal: HealPanel }

function RightSidebar() {
  const Panel = toolPanels[tool.value], pane = sidePane.value
  return (
    <aside inert={!source.value}>{/* 解码完成前不能调整 */}
      <div class="panel">
        <ScopesView />
        {pane === 'history' ? <HistoryPanel /> : pane === 'info' ? <InfoPanel /> : <Panel />}
      </div>
      <ToolRail />
    </aside>
  )
}

/** 最右侧的竖排图标栏：上面四个是会改变画布交互的工具，下面两个只切换面板内容 */
function ToolRail() {
  const active = useComputed(() => sidePane.value === 'tools' ? tool.value : sidePane.value).value
  return (
    <div class="rail-tools" role="toolbar" aria-label="工具" aria-orientation="vertical">
      {tools.map(t => <IconButton key={t} icon={t} size={18} label={`${toolTitles[t]}  ${t[0].toUpperCase()}`} active={active === t} onClick={() => setTool(t)} />)}
      <hr />
      <IconButton icon="history" size={18} label="历史记录" active={active === 'history'} onClick={() => { sidePane.value = 'history' }} />
      <IconButton icon="info" size={18} label="照片信息" active={active === 'info'} onClick={() => { sidePane.value = 'info' }} />
    </div>
  )
}
