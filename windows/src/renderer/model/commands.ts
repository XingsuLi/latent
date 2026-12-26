// 菜单命令和画布上的单键快捷键
import type { MenuCommand } from '../../shared/api.ts'
import { copyEdits, deleteMask, deleteSpot, pasteEdits, redo, resetAll, selectNeighbor, toggleLibrary, undo } from './app.ts'
import { api } from './env.ts'
import { addFolderPanel, openPanel } from './library.ts'
import {
  browsing, brushErase, brushSize, clipWarning, isOpen, preview, selectedMask, selectedSpot, setTool, setZoom, showExport, showMaskOverlay,
  showOriginal, source, spotRadius, tool, tools, viewSize, zoomBy, type Tool,
} from './state.ts'
import type { PreviewMode } from '../engine/types.ts'

const middle = () => ({ x: viewSize.value.width / 2, y: viewSize.value.height / 2 })
const commands: Partial<Record<MenuCommand, () => void>> = {
  open: () => void openPanel(),
  addFolder: () => void addFolderPanel(),
  export: () => { if (source.value) showExport.value = true },
  undo, redo, copyEdits, pasteEdits, resetAll, toggleLibrary,
  zoomFit: () => setZoom(null),
  zoom100: () => setZoom(100),
  zoom200: () => setZoom(200),
  zoomIn: () => zoomBy(1.3, middle()),
  zoomOut: () => zoomBy(1 / 1.3, middle()),
  clipWarning: () => { clipWarning.value = !clipWarning.value },
  previous: () => selectNeighbor(-1),
  next: () => selectNeighbor(1),
}

const typing = () => {
  const el = document.activeElement
  return el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement && el.type === 'text'
}
const modal = () => document.querySelector('dialog[open], .menu') !== null

function runCommand(c: MenuCommand): void {
  if (modal()) return
  if (typing()) (document.activeElement as HTMLElement).blur()       // 键入到一半的数值先算在当前照片上
  if (c.startsWith('tool.')) setTool(c.slice(5) as Tool)
  else if (c.startsWith('preview.')) preview.value = c.slice(8) as PreviewMode
  else commands[c]?.()
}

/** 单键快捷键。焦点在输入框里、有弹窗开着时不响应 */
function keyDown(e: KeyboardEvent): void {
  if (e.key === 'Alt') { e.preventDefault(); return }     // 单独按 Alt 会把焦点抢去菜单，而它在滑块上是"精细模式"
  if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || e.isComposing || typing() || modal()) return
  const focused = document.activeElement
  // 用 Tab 键选中了某个控件时，回车和空格归它
  if ((e.key === 'Enter' || e.key === ' ') && focused?.matches(':is(button, select, [role=button]):focus-visible')) return
  if (canvasKey(e)) e.preventDefault()
}

/** 返回是否处理了 */
function canvasKey(e: KeyboardEvent): boolean {
  const key = e.key.toLowerCase()
  if (browsing.value || !isOpen.value) {            // 图库网格盖在上面时，只响应"回到编辑"
    if (key !== 'enter' && key !== 'escape' && key !== 'g') return false
    toggleLibrary()
    return true
  }
  const scale = (k: number) => {
    brushSize.value = Math.min(Math.max(brushSize.value * k, 0.004), 0.4)
    spotRadius.value = Math.min(Math.max(spotRadius.value * k, 0.003), 0.15)
  }
  const letter = tools.find(t => t[0] === key)
  if (letter) { setTool(letter); return true }
  switch (key) {
    case 'arrowleft': selectNeighbor(-1); break
    case 'arrowright': selectNeighbor(1); break
    case 'backspace': case 'delete':
      if (tool.value === 'heal' && selectedSpot.value) deleteSpot(selectedSpot.value)
      else if (tool.value === 'mask' && selectedMask.value) deleteMask(selectedMask.value)
      break
    case 'enter': case 'escape':                     // 离开当前工具；已经在"调整"时 Esc 返回图库
      if (tool.value !== 'adjust') setTool('adjust')
      else if (key === 'escape') toggleLibrary()
      break
    case '\\': if (!e.repeat) showOriginal.value = true; break
    case 'g': toggleLibrary(); break
    case 'j': clipWarning.value = !clipWarning.value; break
    case 'o': showMaskOverlay.value = !showMaskOverlay.value; break
    case 'x': brushErase.value = !brushErase.value; break
    case '[': scale(0.85); break
    case ']': scale(1 / 0.85); break
    default: return false
  }
  return true
}

/** 鼠标点按钮不应该把焦点留在按钮上，否则接着按回车、空格会再点一次。点别处时，正在输入的数值照常提交 */
function keepFocus(e: MouseEvent): void {
  const target = e.target as Element, focused = document.activeElement
  if (target.closest('input, textarea, select, .selectable')) return
  if (typing()) (focused as HTMLElement).blur()
  if (!target.closest('[draggable=true]')) e.preventDefault()
}

export function startCommands(): void {
  api.onMenu(runCommand)
  window.addEventListener('keydown', keyDown)
  window.addEventListener('keyup', e => {
    if (e.key === 'Alt') e.preventDefault()
    if (e.key === '\\') showOriginal.value = false
  })
  window.addEventListener('blur', () => { showOriginal.value = false })       // 切走窗口时收不到松开按键的事件
  document.addEventListener('mousedown', keepFocus)
}
