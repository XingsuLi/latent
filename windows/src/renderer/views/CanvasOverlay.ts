// 画在画布上方的矢量覆盖层：裁剪框、蒙版手柄、画笔光标、污点圆圈、"原图"提示。它不接收鼠标事件。
import type { Point, Rect } from '../../shared/params.ts'
import { cropFrame, maskHandles } from '../model/canvas.ts'
import {
  brushErase, brushFeather, brushSize, canvasMap, currentMask, cursor, geo, params, selectedSpot, showOriginal, source, spotRadius, tool,
  type CanvasMap,
} from '../model/state.ts'

let ctx: CanvasRenderingContext2D

export function drawOverlay(canvas: HTMLCanvasElement, width: number, height: number, dpr: number): void {
  const w = Math.round(width * dpr), h = Math.round(height * dpr)
  if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h }
  ctx = canvas.getContext('2d')!
  ctx.setTransform(1, 0, 0, 1, 0, 0)
  ctx.clearRect(0, 0, w, h)
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  const map = canvasMap.value
  if (!source.value || !map) return
  if (tool.value === 'crop') drawCrop(width, height, map)
  else {
    if (tool.value === 'mask') drawMask(map)
    else if (tool.value === 'heal') drawSpots(map)
    if (showOriginal.value) tag('原图', { x: width / 2, y: 22 })
  }
}

function tag(text: string, p: Point): void {
  ctx.font = '500 12px "Segoe UI Variable Text", "Segoe UI", "Microsoft YaHei UI", system-ui'
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  const w = ctx.measureText(text).width + 16
  ctx.fillStyle = 'rgb(0 0 0 / .55)'
  ctx.beginPath(); ctx.roundRect(p.x - w / 2, p.y - 11, w, 22, 6); ctx.fill()
  ctx.fillStyle = '#fff'
  ctx.fillText(text, p.x, p.y + 0.5)
}

const accent = 'rgb(255 84 94)'
const circle = (c: Point, r: number) => { const p = new Path2D(); p.arc(c.x, c.y, r, 0, 2 * Math.PI); return p }
function polyline(points: Point[]): Path2D {
  const p = new Path2D()
  for (const q of points) p.lineTo(q.x, q.y)
  return p
}
function stroke(path: Path2D, color: string, width: number, dash: number[] = []): void {
  ctx.strokeStyle = color
  ctx.lineWidth = width
  ctx.setLineDash(dash)
  ctx.stroke(path)
}
/** 深色描边打底，在亮的和暗的画面上都看得清 */
function outline(path: Path2D, dash: number[] = [], color = '#fff'): void {
  stroke(path, 'rgb(0 0 0 / .55)', 3, dash)
  stroke(path, color, 1.2, dash)
}
function handle(p: Point, filled: boolean): void {
  ctx.fillStyle = 'rgb(0 0 0 / .5)'; ctx.fill(circle(p, 7.5))
  ctx.fillStyle = filled ? '#fff' : accent; ctx.fill(circle(p, 6))
}

function drawCrop(width: number, height: number, map: CanvasMap): void {
  const g = geo.value!, r: Rect = cropFrame(map.vp, g), x1 = r.x + r.width, y1 = r.y + r.height
  const dim = new Path2D()
  dim.rect(0, 0, width, height); dim.rect(r.x, r.y, r.width, r.height)
  ctx.fillStyle = 'rgb(0 0 0 / .6)'
  ctx.fill(dim, 'evenodd')
  for (const t of [1 / 3, 2 / 3]) {
    const x = r.x + r.width * t, y = r.y + r.height * t
    stroke(polyline([{ x, y: r.y }, { x, y: y1 }]), 'rgb(255 255 255 / .35)', 0.7)
    stroke(polyline([{ x: r.x, y }, { x: x1, y }]), 'rgb(255 255 255 / .35)', 0.7)
  }
  const frame = new Path2D()
  frame.rect(r.x, r.y, r.width, r.height)
  stroke(frame, '#fff', 1.2)
  const L = 18
  ctx.lineCap = 'square'
  for (const [x, y, dx, dy] of [[r.x, r.y, 1, 1], [x1, r.y, -1, 1], [x1, y1, -1, -1], [r.x, y1, 1, -1]]) {
    stroke(polyline([{ x: x + L * dx, y }, { x, y }, { x, y: y + L * dy }]), '#fff', 3.5)
  }
  ctx.lineCap = 'butt'
  tag(`${Math.round(g.cropRect.width)} × ${Math.round(g.cropRect.height)}`, { x: r.x + r.width / 2, y: Math.max(r.y - 18, 14) })
}

function drawMask(map: CanvasMap): void {
  const m = currentMask.value, s = map.size, c = cursor.value
  if (!m) return
  if (m.kind === 'linear') {
    const d = { x: (m.p1.x - m.p0.x) * s.width, y: (m.p1.y - m.p0.y) * s.height }
    const len = Math.max(Math.hypot(d.x, d.y), 1e-3), ext = Math.hypot(s.width, s.height)
    const n = { x: -d.y / len * ext / s.width, y: d.x / len * ext / s.height }
    const line = (p: Point) => polyline([{ x: p.x - n.x, y: p.y - n.y }, { x: p.x + n.x, y: p.y + n.y }].map(map.toView))
    const a = map.toView(m.p0), b = map.toView(m.p1)
    outline(line(m.p0))
    outline(line(m.p1), [5, 4])
    outline(polyline([a, b]), [2, 3])
    handle(a, true)
    handle(b, false)
  } else if (m.kind === 'radial') {
    const cx = m.center.x * s.width, cy = m.center.y * s.height, ca = Math.cos(m.angle), sa = Math.sin(m.angle)
    const ellipse = (k: number) => polyline(Array.from({ length: 73 }, (_, j) => {
      const t = j / 72 * 2 * Math.PI, ex = Math.cos(t) * m.rx * k * s.width, ey = Math.sin(t) * m.ry * k * s.width
      return map.toView({ x: (cx + ca * ex - sa * ey) / s.width, y: (cy + sa * ex + ca * ey) / s.height })
    }))
    outline(ellipse(1))
    outline(ellipse(Math.max(1 - m.feather, 0.02)), [4, 4])
    maskHandles(m, s).forEach((p, i) => handle(map.toView(p), i === 0))
  } else if (m.kind === 'brush' && c) {
    const r = Math.max(map.length(brushSize.value), 2)
    outline(circle(c, r), [], brushErase.value ? '#ff453a' : '#fff')
    stroke(circle(c, r * Math.max(1 - brushFeather.value, 0.05)), 'rgb(255 255 255 / .6)', 1, [3, 3])
  } else if (m.kind === 'color' && c) {
    outline(polyline([{ x: c.x - 9, y: c.y }, { x: c.x + 9, y: c.y }]))
    outline(polyline([{ x: c.x, y: c.y - 9 }, { x: c.x, y: c.y + 9 }]))
  }
}

function drawSpots(map: CanvasMap): void {
  for (const s of params.value.spots) {
    const selected = s.id === selectedSpot.value, r = Math.max(map.length(s.radius), 3)
    const c = map.toView(s.center), q = map.toView(s.source), color = selected ? '#ffd60a' : '#fff'
    outline(circle(c, r), [], color)
    if (!selected) continue
    stroke(polyline([c, q]), 'rgb(255 255 255 / .7)', 1, [3, 3])
    outline(circle(q, r), [4, 3], color)
  }
  if (cursor.value) stroke(circle(cursor.value, Math.max(map.length(spotRadius.value), 3)), 'rgb(255 255 255 / .7)', 1)
}
