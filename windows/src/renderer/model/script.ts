// 自动化测试：--script "tool crop; drag 0,0,0.2,0.2; shot a.png; state; quit"
// drag、hold、click、wheel 都是往页面里投递事件，走的是和真实操作完全相同的代码路径。
import { defaults, maskKinds, type MaskKind, type Point } from '../../shared/params.ts'
import { constrainCrop } from '../../shared/geometry.ts'
import { previewModes, type PreviewMode } from '../engine/types.ts'
import { addMask, commit, persist, resetAll, scopesBusy, select, undo } from './app.ts'
import { redraw, render } from './canvas.ts'
import { api, sleep } from './env.ts'
import { createSubfolder, loadBranch, movePhotos, openFolder, tree } from './library.ts'
import { basename } from './paths.ts'
import { hover } from './photos.ts'
import {
  browsing, canvasMap, clipWarning, cropFree, currentFolder, currentMask, currentPath, dpr, drawn, edit, expanded, getIn, history, historyIndex, items,
  opening, params, preview, roots, selectedMask, selectedSpot, setIn, setTool, setZoom, showExport, sidePane, source, status, subjectBusy, tool,
  tools, toView, updateMask, viewport, zoom, zoomPercent, type SidePane, type Tool,
} from './state.ts'
import { thumbsBusy } from './thumbs.ts'

export async function runScript(script: string): Promise<void> {
  await sleep(1200)
  for (const line of script.split(';').map(s => s.trim()).filter(Boolean)) {
    try { await exec(line) } catch (e) { await api.test.log(`命令失败: ${line} — ${e instanceof Error ? e.stack : e}`) }
    await sleep(350)
  }
}

const stage = () => document.querySelector<HTMLElement>('.stage')!
/** 归一化画面坐标 → 窗口坐标 */
function screen(n: Point): Point {
  const v = toView(viewport.value, n), r = stage().getBoundingClientRect()
  return { x: v.x + r.left, y: v.y + r.top }
}

function pointer(el: Element, type: string, p: Point, buttons: number): void {
  const init = { bubbles: true, cancelable: true, composed: true, clientX: p.x, clientY: p.y, buttons, button: type.endsWith('move') ? -1 : 0 }
  el.dispatchEvent(new PointerEvent(type, { ...init, pointerId: 1, isPrimary: true, pointerType: 'mouse' }))
}
function dragOn(el: Element, points: Point[], steps: number): void {
  pointer(el, 'pointerdown', points[0], 1)
  points.slice(1).forEach((b, i) => {
    const a = points[i]
    for (let k = 1; k <= steps; k++) pointer(el, 'pointermove', { x: a.x + (b.x - a.x) * k / steps, y: a.y + (b.y - a.y) * k / steps }, 1)
  })
  pointer(el, 'pointerup', points.at(-1)!, 0)
}

async function until(done: () => boolean, timeout = 30000): Promise<void> {
  for (let t = 0; !done(); t += 20) {
    if (t > timeout) throw new Error('等待超时')
    await sleep(20)
  }
}

/** 等当前照片解码完、按当前缩放需要的精度画出来；图库里则等缩略图都到齐 */
async function settle(): Promise<void> {
  await until(() => !opening.value && !subjectBusy.value)
  const photo = source.value
  if (photo && !browsing.value) {
    const full = Math.max(photo.fullSize.width, photo.fullSize.height), need = viewport.value.zoom * dpr.value
    await photo.load(need > Math.min(1, 3072 / full) * 1.05 ? 'full' : 'proxy')
    redraw(); render()
    await until(() => drawn.value && !scopesBusy())
  }
  await sleep(50)
  await until(() => !thumbsBusy())
}

async function exec(line: string): Promise<void> {
  const space = line.indexOf(' '), cmd = space < 0 ? line : line.slice(0, space), arg = space < 0 ? '' : line.slice(space + 1).trim()
  const nums = arg.split(',').map(Number), points: Point[] = []
  for (let k = 0; k + 1 < nums.length; k += 2) points.push({ x: nums[k], y: nums[k + 1] })
  const item = items.value[Number(arg)]
  switch (cmd) {
    case 'tool': setTool(tools.includes(arg as Tool) ? arg as Tool : 'adjust'); break
    case 'mask': if (maskKinds.includes(arg as MaskKind)) addMask(arg as MaskKind); break
    case 'hold': {
      const p = screen(points[0])
      pointer(stage(), 'pointerdown', p, 1)
      await sleep(nums[2] * 1000)
      pointer(stage(), 'pointerup', p, 0)
      break
    }
    case 'preview': preview.value = previewModes.includes(arg as PreviewMode) ? arg as PreviewMode : 'normal'; break
    case 'clip': clipWarning.value = true; break
    case 'zoom': setZoom(arg ? nums[0] : null); break
    case 'grid': browsing.value = true; break
    case 'photo': if (item) void select(item.path); break         // 不等它：快速切换正是要测的
    case 'pane': sidePane.value = ['tools', 'history', 'info'].includes(arg) ? arg as SidePane : 'tools'; break
    case 'expandall':
      for (const r of roots.value) {
        await loadBranch(r)
        expanded.value = new Set([...expanded.value, r, ...tree.value.get(r)?.folders.map(f => f.path) ?? []])
      }
      break
    case 'folder': case 'moveto': {
      const [folder] = await api.files.classify([arg])
      if (cmd === 'folder') await openFolder(folder.path)
      else if (items.value[0]) await movePhotos([items.value[0].path], folder.path)
      break
    }
    case 'newfolder': if (currentFolder.value) await createSubfolder(arg, currentFolder.value); break
    case 'drag': if (canvasMap.value) dragOn(stage(), points.map(screen), 12); break
    case 'hover': if (item) hover(item.path, true); break
    case 'cropfree': cropFree.value = true; break
    case 'maskexp':
      if (currentMask.value) updateMask(currentMask.value.id, { adj: { ...currentMask.value.adj, exposure: nums[0] } })
      commit('蒙版：曝光')
      break
    case 'straighten': {
      const size = source.value?.fullSize
      if (size) edit(p => ({ ...p, geometry: constrainCrop({ ...p.geometry, straighten: nums[0] }, size) }))
      commit('拉直')
      break
    }
    case 'exposure': edit(p => ({ ...p, light: { ...p.light, exposure: nums[0] } })); commit('曝光'); break
    case 'wdrag': {
      const el = document.elementFromPoint(points[0].x, points[0].y)
      if (el) dragOn(el, points, 6)
      break
    }
    case 'sheet': showExport.value = true; break
    case 'undo': undo(); break
    case 'reset': resetAll(); break

    case 'ready': await settle(); break
    case 'wait': await sleep(nums[0]); break
    case 'shot': await api.test.screenshot(arg); break
    case 'set': {
      const [path, value] = arg.split(/\s+/)
      edit(p => setIn(p, path, typeof getIn(p, path) === 'boolean' ? value !== '0' : Number(value)))
      commit(path)
      break
    }
    case 'key': {
      const el = document.activeElement ?? document.body
      for (const type of ['keydown', 'keyup']) el.dispatchEvent(new KeyboardEvent(type, { key: arg, bubbles: true, cancelable: true }))
      break
    }
    case 'click': {
      const [p] = points, el = document.elementFromPoint(p.x, p.y)
      if (!el) break
      dragOn(el, [p], 1)
      const event = (type: string) => new MouseEvent(type, { bubbles: true, cancelable: true, clientX: p.x, clientY: p.y, detail: 1 })
      for (const type of ['mousedown', 'mouseup', 'click']) el.dispatchEvent(event(type))
      break
    }
    case 'wheel': {
      const [p] = points, el = document.elementFromPoint(p.x, p.y)
      // 每 100 算滚轮的一格
      const init = { bubbles: true, cancelable: true, clientX: p.x, clientY: p.y, deltaY: nums[2], wheelDeltaY: -nums[2] * 1.2 }
      el?.dispatchEvent(new WheelEvent('wheel', init as WheelEventInit))
      break
    }
    case 'state': await api.test.log(JSON.stringify({
      tool: tool.value, browsing: browsing.value, opening: opening.value, zoom: zoom.value, zoomPercent: source.value && zoomPercent.value,
      center: viewport.value.center, geometry: params.value.geometry, history: history.value.map(h => h.label), historyIndex: historyIndex.value,
      file: currentPath.value && basename(currentPath.value), folder: currentFolder.value, items: items.value.length,
      masks: params.value.masks.length, selectedMask: selectedMask.value && currentMask.value?.name,
      strokes: params.value.masks.map(m => m.strokes.map(s => s.points.length)),
      spots: params.value.spots.length, selectedSpot: selectedSpot.value !== null, status: status.value,
      changed: Object.keys(defaults.params()).filter(k => JSON.stringify((params.value as any)[k]) !== JSON.stringify((history.value[0]?.params as any)?.[k])),
    })); break
    case 'quit': await persist(); await api.test.exit(0); break
    default: await api.test.log(`未知测试命令: ${line}`)
  }
}
