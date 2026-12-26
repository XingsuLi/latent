// 画布：什么时候重画、鼠标怎么操作。对应 macOS 版的 CanvasView.swift。
import { batch, effect, signal } from '@preact/signals'
import { cropFits, mat3, resolveGeometry, type ResolvedGeometry } from '../../shared/geometry.ts'
import {
  defaults, type BrushStroke, type GeometryParams, type Mask, type Point, type Rect, type Size,
} from '../../shared/params.ts'
import type { Viewport } from '../../shared/api.ts'
import { drawOverlay } from '../views/CanvasOverlay.ts'
import { commit, deferScopes } from './app.ts'
import { engine } from './env.ts'
import { abortGesture, startDrag } from './gesture.ts'
import {
  browsing, brushErase, brushFeather, brushFlow, brushSize, canvasMap, cropAspect, currentMask, cursor, dpr, drawn, edit, geo, pan, params,
  renderOptions, selectedSpot, setZoom, showOriginal, source, spotHeal, spotRadius, tool, toView, updateMask, updateSpot, viewport, viewSize,
  zoom, zoomBy, zoomTo,
} from './state.ts'

// ---------- 重画 ----------

let stage: HTMLElement, overlay: HTMLCanvasElement
/** 与参数无关的重画理由：某一级像素、LUT 或主体蒙版刚刚到位 */
const revision = signal(0)
export const redraw = () => { revision.value++ }
export const focusCanvas = () => stage?.focus({ preventScroll: true })

let imageStale = false, frame = 0
function requestFrame(image: boolean): void {
  imageStale ||= image
  frame ||= requestAnimationFrame(render)
}

/** 把积攒的变化画出来。同一帧里不管变了多少次都只画一次 */
export function render(): void {
  cancelAnimationFrame(frame)
  frame = 0
  const { width, height } = viewSize.value
  if (width < 1 || height < 1) return
  if (imageStale && !browsing.value) {
    imageStale = false
    const view = { width, height, dpr: dpr.value }, photo = source.value
    if (photo) {
      engine.draw(photo, params.value, { ...view, viewport: viewport.value }, renderOptions())
      drawn.value = true
    } else engine.clear(view)
  }
  drawOverlay(overlay, width, height, dpr.value)
}

export function startCanvas(stageElement: HTMLElement, overlayElement: HTMLCanvasElement): () => void {
  stage = stageElement; overlay = overlayElement
  engine.onNeedsRedraw = redraw
  // 读到的 signal 就是重画的条件，不用另外维护一张依赖清单
  const stops = [
    effect(() => {
      void revision.value; void params.value; void source.value; void viewport.value; void dpr.value
      renderOptions()
      if (!browsing.value) requestFrame(true)
    }),
    effect(() => {
      void canvasMap.value; void params.value; void currentMask.value; void selectedSpot.value; void cursor.value
      void brushSize.value; void brushFeather.value; void brushErase.value; void spotRadius.value; void showOriginal.value
      requestFrame(false)
    }),
  ]
  // 按物理像素量尺寸：125%、150% 缩放下 CSS 尺寸换算出来常常差一个像素，画面就会发虚。换显示器时也会触发
  const observer = new ResizeObserver(([entry]) => {
    const box = entry.devicePixelContentBoxSize[0], scale = window.devicePixelRatio
    if (!box.inlineSize || !box.blockSize) return
    batch(() => {
      dpr.value = scale
      viewSize.value = { width: box.inlineSize / scale, height: box.blockSize / scale }
    })
    render()          // 当场画好，缩放窗口时画面才不会被拉伸一帧
  })
  observer.observe(stage, { box: 'device-pixel-content-box' })
  stage.addEventListener('wheel', onWheel, { passive: false })
  return () => { stops.forEach(f => f()); observer.disconnect(); stage.removeEventListener('wheel', onWheel) }
}

// ---------- 滚轮与触控板 ----------

let lastWheel = 0, fromMouse = false

/**
 * 鼠标滚轮缩放；精确式触控板双指滑动平移、捏合缩放。三者发的是同一种事件，只能靠数值区分：
 * - 捏合：浏览器会带上 ctrlKey，deltaY 是缩放比例的对数 × 100，比滚轮的一格小得多
 * - 滚轮：wheelDelta 是 120 的整数倍，且只有一个方向；触控板则是细碎的小数值。
 *   触控板偶尔也会凑出 120，所以只在一段滑动的开头判断一次
 */
function onWheel(e: WheelEvent): void {
  e.preventDefault()
  if (!source.value) return
  const at = local(e), { wheelDeltaX: wx, wheelDeltaY: wy } = e as WheelEvent & { wheelDeltaX: number; wheelDeltaY: number }
  if (e.ctrlKey && e.deltaMode === 0 && Math.abs(e.deltaY) * dpr.value < 90) { zoomBy(Math.exp(-e.deltaY / 100), at); return }
  if (e.timeStamp - lastWheel > 200) fromMouse = e.deltaMode !== 0 || wx + wy !== 0 && wx * wy === 0 && (wx + wy) % 120 === 0
  lastWheel = e.timeStamp
  if (!fromMouse) pan(-e.deltaX, -e.deltaY)
  else if (wy) zoomBy(Math.exp(wy / 120 * 0.15), at)
  else pan(wx / 2, 0)
}

// ---------- 鼠标 ----------

type CropHandle = 'move' | 'tl' | 'tr' | 'br' | 'bl' | 'top' | 'right' | 'bottom' | 'left'
type Action =
  | { kind: 'none' }
  | { kind: 'pan'; last: Point }
  | { kind: 'crop'; handle: CropHandle; rect: Rect; geometry: GeometryParams; start: Point }
  | { kind: 'maskPoint'; id: string; part: number }
  | { kind: 'brush'; id: string; stroke: BrushStroke }
  | { kind: 'spot'; id: string; source: boolean; grab: Point }

const local = (e: MouseEvent): Point => {
  const r = stage.getBoundingClientRect()
  return { x: e.clientX - r.left, y: e.clientY - r.top }
}
const near = (a: Point, b: Point, d = 11) => Math.hypot(a.x - b.x, a.y - b.y) <= d

let holdTimer = 0
function endHold(): void {
  clearTimeout(holdTimer)
  holdTimer = 0
  showOriginal.value = false
}

export function pointerDown(e: PointerEvent): void {
  if (!source.value || (e.button !== 0 && e.button !== 1)) return
  focusCanvas()
  const at = local(e)
  cursor.value = at
  let action: Action = e.button === 1 ? { kind: 'pan', last: at } : beginAction(at)
  deferScopes(action.kind === 'crop')
  if (action.kind === 'pan' && e.button === 0 && tool.value !== 'crop') {
    // 按住照片不动约 0.2 秒 → 显示原图，松开恢复。短按、双击、以及放大后的拖动平移都不会触发
    holdTimer = window.setTimeout(() => { showOriginal.value = true }, 200)
  }
  startDrag(e, {
    move(m) {
      const p = local(m)
      cursor.value = p
      if (action.kind === 'pan') {
        // 放大状态下，在原图出现之前就拖动了 → 这是平移，不是长按
        if (holdTimer && !showOriginal.value && zoom.value !== null && !near(p, at, 4)) { clearTimeout(holdTimer); holdTimer = 0 }
        pan(p.x - action.last.x, p.y - action.last.y)
        action = { kind: 'pan', last: p }
      } else if (action.kind === 'brush') {
        // 画得快时一帧里有好几个采样点，都用上，笔触才圆滑
        const samples = m.getCoalescedEvents()
        action = extendStroke(action, samples.length ? samples.map(local) : [p])
      } else continueAction(action, p)
    },
    end(aborted) {
      endHold()
      deferScopes(false)
      if (aborted) return
      if (action.kind === 'crop') commit('裁剪')
      else if (action.kind === 'maskPoint') commit('调整蒙版')
      else if (action.kind === 'brush') commit(brushErase.value ? '擦除蒙版' : '画笔')
      else if (action.kind === 'spot') commit('污点修复')
    },
  })
}

/** 双击：适应窗口 ↔ 100%。双击间隔和容许的抖动由系统设置决定，所以用 mousedown 的计数而不自己计时 */
export function mouseDown(e: MouseEvent): void {
  if (e.button === 1) e.preventDefault()        // 否则 Windows 上会出现自动滚动的罗盘
  if (e.button !== 0 || e.detail !== 2 || tool.value !== 'adjust' || !source.value) return
  abortGesture()            // 第二次按下时已经开始的平移和长按
  if (zoom.value === null) zoomTo(100, local(e)); else setZoom(null)
}

const arrows: Record<CropHandle, string> = {
  move: 'move', tl: 'nwse-resize', br: 'nwse-resize', tr: 'nesw-resize', bl: 'nesw-resize',
  top: 'ns-resize', bottom: 'ns-resize', left: 'ew-resize', right: 'ew-resize',
}
export function pointerHover(e: PointerEvent): void {
  if (e.buttons) return
  const at = local(e)
  cursor.value = at
  const handle = tool.value === 'crop' && geo.value ? cropHandle(at, viewport.value, geo.value) : null
  stage.style.cursor = handle ? arrows[handle] : ''
}
export function pointerLeave(): void { cursor.value = null }

function beginAction(at: Point): Action {
  const map = canvasMap.value, g = geo.value
  if (!map || !g) return { kind: 'none' }
  if (tool.value === 'crop') {
    const handle = cropHandle(at, map.vp, g)
    if (handle) {
      // 真的开始拉框了，才把默认比例记到这张照片上
      const geometry = handle === 'move' ? params.value.geometry : { ...params.value.geometry, aspect: cropAspect.value }
      return { kind: 'crop', handle, rect: g.cropRect, geometry, start: at }
    }
  } else if (tool.value === 'mask' && currentMask.value) {
    const m = currentMask.value
    if (m.kind === 'linear' || m.kind === 'radial') {
      const handles = maskHandles(m, map.size)
      // 径向蒙版的轴端点优先于中心，避免半径很小时抓不到
      for (let part = handles.length - 1; part >= 0; part--) {
        if (near(map.toView(handles[part]), at)) return { kind: 'maskPoint', id: m.id, part }
      }
    } else if (m.kind === 'brush') {
      const stroke: BrushStroke = {
        radius: brushSize.value, feather: brushFeather.value, flow: brushFlow.value, erase: brushErase.value, points: [map.toSource(at)],
      }
      updateMask(m.id, { strokes: [...m.strokes, stroke] })
      return { kind: 'brush', id: m.id, stroke }
    } else if (m.kind === 'color') {
      const c = engine.sampleColor(source.value!, params.value, map.toSource(at))
      if (c) { updateMask(m.id, { targetR: c[0], targetG: c[1], targetB: c[2] }); commit('取色') }
      return { kind: 'none' }
    }
  } else if (tool.value === 'heal') {
    const action = beginSpot(at)
    if (action) return action
  }
  return { kind: 'pan', last: at }
}

function beginSpot(at: Point): Action | null {
  const map = canvasMap.value!, p = map.toSource(at)
  for (const s of params.value.spots.toReversed()) {
    const reach = Math.max(map.length(s.radius), 8)
    if (selectedSpot.value === s.id && near(map.toView(s.source), at, reach)) {
      return { kind: 'spot', id: s.id, source: true, grab: { x: p.x - s.source.x, y: p.y - s.source.y } }
    }
    if (near(map.toView(s.center), at, reach)) {
      selectedSpot.value = s.id
      return { kind: 'spot', id: s.id, source: false, grab: { x: p.x - s.center.x, y: p.y - s.center.y } }
    }
  }
  if (p.x < 0 || p.x > 1 || p.y < 0 || p.y > 1) return null
  const r = spotRadius.value
  let from: Point = { x: p.x + r * 2.6, y: p.y }
  if (from.x + r > 1) from = { x: p.x - r * 2.6, y: p.y }
  if (from.x - r < 0) from = { x: p.x, y: Math.min(Math.max(p.y + r * 2.6 * map.size.width / map.size.height, 0), 1) }
  const spot = { ...defaults.spot(p, from), radius: r, heal: spotHeal.value }
  batch(() => {
    edit(q => ({ ...q, spots: [...q.spots, spot] }))
    selectedSpot.value = spot.id
  })
  return { kind: 'spot', id: spot.id, source: false, grab: { x: 0, y: 0 } }
}

function continueAction(a: Action, at: Point): void {
  const map = canvasMap.value
  if (!map) return
  if (a.kind === 'crop') {
    updateCrop(a, { x: (at.x - a.start.x) / map.vp.zoom, y: (at.y - a.start.y) / map.vp.zoom }, map.size)
    return
  }
  const p = map.toSource(at)
  if (a.kind === 'maskPoint') {
    const m = params.value.masks.find(m => m.id === a.id)
    if (!m) return
    if (m.kind === 'linear') updateMask(m.id, a.part === 0 ? { p0: p } : { p1: p })
    else if (a.part === 0) updateMask(m.id, { center: p })
    else {
      const v = { x: (p.x - m.center.x) * map.size.width, y: (p.y - m.center.y) * map.size.height }
      const r = Math.max(Math.hypot(v.x, v.y) / map.size.width, 0.005)
      updateMask(m.id, a.part === 1 ? { rx: r, angle: Math.atan2(v.y, v.x) } : { ry: r })
    }
  } else if (a.kind === 'spot') {
    const s = params.value.spots.find(s => s.id === a.id), to = { x: p.x - a.grab.x, y: p.y - a.grab.y }
    if (!s) return
    if (a.source) updateSpot(s.id, { source: to })
    else updateSpot(s.id, { center: to, source: { x: s.source.x + to.x - s.center.x, y: s.source.y + to.y - s.center.y } })
  }
}

/** 只换掉最后一笔，其余笔触原样共享 */
function extendStroke(a: Extract<Action, { kind: 'brush' }>, at: Point[]): Action {
  const map = canvasMap.value, mask = params.value.masks.find(m => m.id === a.id)
  if (!map || !mask) return a
  const points = [...a.stroke.points]
  for (const p of at.map(map.toSource)) {
    const last = points[points.length - 1]
    if (Math.hypot(p.x - last.x, p.y - last.y) >= a.stroke.radius * 0.12) points.push(p)
  }
  if (points.length === a.stroke.points.length) return a
  const stroke = { ...a.stroke, points }
  updateMask(a.id, { strokes: [...mask.strokes.slice(0, -1), stroke] })
  return { ...a, stroke }
}

/** 蒙版的控制点（原图归一化坐标）。线性：[p0, p1]；径向：[中心, 横轴端点, 纵轴端点] */
export function maskHandles(m: Mask, s: Size): Point[] {
  if (m.kind === 'linear') return [m.p0, m.p1]
  if (m.kind !== 'radial') return []
  const c = { x: m.center.x * s.width, y: m.center.y * s.height }, ca = Math.cos(m.angle), sa = Math.sin(m.angle)
  const ax = m.rx * s.width, ay = m.ry * s.width
  return [m.center,
    { x: (c.x + ca * ax) / s.width, y: (c.y + sa * ax) / s.height },
    { x: (c.x + sa * ay) / s.width, y: (c.y - ca * ay) / s.height }]
}

// ---------- 裁剪框 ----------

/** 裁剪框在视图里的位置 */
export function cropFrame(vp: Viewport, g: ResolvedGeometry): Rect {
  const r = g.cropRect, d = g.displaySize
  const a = toView(vp, { x: r.x / d.width, y: r.y / d.height })
  const b = toView(vp, { x: (r.x + r.width) / d.width, y: (r.y + r.height) / d.height })
  return { x: a.x, y: a.y, width: b.x - a.x, height: b.y - a.y }
}

function cropHandle(at: Point, vp: Viewport, g: ResolvedGeometry): CropHandle | null {
  const { x: x0, y: y0, width, height } = cropFrame(vp, g), x1 = x0 + width, y1 = y0 + height
  if (near(at, { x: x0, y: y0 }, 14)) return 'tl'
  if (near(at, { x: x1, y: y0 }, 14)) return 'tr'
  if (near(at, { x: x1, y: y1 }, 14)) return 'br'
  if (near(at, { x: x0, y: y1 }, 14)) return 'bl'
  const inX = at.x > x0 && at.x < x1, inY = at.y > y0 && at.y < y1
  if (inX && Math.abs(at.y - y0) < 9) return 'top'
  if (inX && Math.abs(at.y - y1) < 9) return 'bottom'
  if (inY && Math.abs(at.x - x0) < 9) return 'left'
  if (inY && Math.abs(at.x - x1) < 9) return 'right'
  return inX && inY ? 'move' : null
}

/**
 * 鼠标拖到了画面外时，不是整步作废（那样裁剪框会原地不动，手感像卡住），
 * 而是走到还放得下的最远处；移动整个框时再沿着边继续滑。
 */
function updateCrop(a: Extract<Action, { kind: 'crop' }>, d: Point, size: Size): void {
  const fit = (v: Point): GeometryParams | null => {
    const g = cropGeometry(a.handle, a.rect, a.geometry, v, size)
    return cropFits(g, size) ? g : null
  }
  /** 从 p（放得下）朝 q 走，返回放得下的最远点 */
  const reach = (p: Point, q: Point): Point => {
    if (fit(q)) return q
    const at = (k: number) => ({ x: p.x + (q.x - p.x) * k, y: p.y + (q.y - p.y) * k })
    let lo = 0, hi = 1
    for (let i = 0; i < 14; i++) { const mid = (lo + hi) / 2; if (fit(at(mid))) lo = mid; else hi = mid }
    return at(lo)
  }
  let v = reach({ x: 0, y: 0 }, d)
  if (a.handle === 'move') {
    v = reach(v, { x: d.x, y: v.y })
    v = reach(v, { x: v.x, y: d.y })
  }
  const g = fit(v), c = params.value.geometry
  if (!g) return
  // 框没有动（例如从满画面继续往外拉）就什么都不改，免得平白多一条编辑记录。
  // 不足 1 像素也算没动：cropFits 有半像素容差
  const moved = Math.max(Math.abs(g.cropSize.width - c.cropSize.width), Math.abs(g.cropSize.height - c.cropSize.height),
    Math.abs(g.cropCenter.x - c.cropCenter.x), Math.abs(g.cropCenter.y - c.cropCenter.y))
  if (moved * Math.max(size.width, size.height) >= 1) edit(p => ({ ...p, geometry: g }))
}

function cropGeometry(h: CropHandle, s: Rect, g: GeometryParams, d: Point, size: Size): GeometryParams {
  const minSide = 32, right = s.x + s.width, bottom = s.y + s.height
  const west = h === 'tl' || h === 'bl' || h === 'left', east = h === 'tr' || h === 'br' || h === 'right'
  const north = h === 'tl' || h === 'tr' || h === 'top', south = h === 'bl' || h === 'br' || h === 'bottom'
  let w = Math.max(s.width + (east ? d.x : west ? -d.x : 0), minSide)
  let k = Math.max(s.height + (south ? d.y : north ? -d.y : 0), minSide)
  let x = s.x + d.x, y = s.y + d.y
  if (h !== 'move') {
    if (g.aspect !== null) {
      const byHeight = !west && !east || (north || south) && Math.abs(d.x) * (s.height / s.width) <= Math.abs(d.y)
      if (byHeight) w = k * g.aspect; else k = w / g.aspect
    }
    // 以被拖动手柄的对侧为锚点重建矩形；只拖一条边、又锁定了比例时，另一个方向从中间往两边伸缩
    x = west ? right - w : east ? s.x : s.x + (s.width - w) / 2
    y = north ? bottom - k : south ? s.y : s.y + (s.height - k) / 2
  }
  const res = resolveGeometry(g, size)
  const c = mat3.apply(mat3.inverse(res.preToDisplay), { x: x + w / 2, y: y + k / 2 })
  return {
    ...g,
    cropCenter: { x: c.x / res.preSize.width, y: c.y / res.preSize.height },
    cropSize: { width: w / res.preSize.width, height: k / res.preSize.height },
  }
}
