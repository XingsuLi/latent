import type { BrushStroke, Mask, Size } from '../../shared/params.ts'
import { type GPU, type Img } from './gl.ts'

const longEdge = 2048
const maxEntries = 16     // 一张照片最多留这么多个画笔蒙版的位图，超出时丢掉最久没用的（需要时会重画）

/** 已经画进位图的一笔。坐标摊平存一份，不引用参数对象：界面可能会原地修改它 */
interface Drawn { radius: number; feather: number; flow: number; erase: boolean; pts: number[] }
interface Entry { img: Img; drawn: Drawn[]; version: number }

let versions = 0

const sameTip = (a: Drawn, b: BrushStroke) =>
  a.radius === b.radius && a.feather === b.feather && a.flow === b.flow && a.erase === b.erase
/** a 的点是不是 b 的开头一段 */
function isPrefix(a: Drawn, b: BrushStroke, whole: boolean): boolean {
  const n = a.pts.length / 2
  if (!sameTip(a, b) || (whole ? n !== b.points.length : n > b.points.length)) return false
  for (let i = 0; i < n; i++) if (a.pts[i * 2] !== b.points[i].x || a.pts[i * 2 + 1] !== b.points[i].y) return false
  return true
}

/**
 * 画笔蒙版的位图缓存。笔触以"一串圆形软印章"的方式画进一张单通道纹理。
 * 拖动时参数里只是多了几个点，所以只补画新增的部分；撤销等情况下前缀对不上，才整张重画。
 */
export class BrushCache {
  private entries = new Map<string, Entry>()

  /** version 在内容每次变化时都换一个新值，可以直接当缓存键用 */
  get(gpu: GPU, mask: Mask, source: Size): { img: Img; version: number } {
    const k = longEdge / Math.max(source.width, source.height)
    let e = this.entries.get(mask.id)
    if (e) this.entries.delete(mask.id)        // 重新插入，让 Map 的顺序就是使用的先后
    else {
      const w = Math.max(1, Math.trunc(source.width * k)), h = Math.max(1, Math.trunc(source.height * k))
      e = { img: gpu.image({ x: 0, y: 0, w, h }, 'r16f'), drawn: [], version: 0 }
    }
    this.entries.set(mask.id, e)
    if (this.entries.size > maxEntries) this.drop(this.entries.keys().next().value!)

    const { drawn } = e, next = mask.strokes, last = drawn.length - 1
    const grows = e.version > 0 && next.length >= drawn.length && drawn.every((d, i) => isPrefix(d, next[i], i < last))
    if (grows && next.length === drawn.length && (last < 0 || next[last].points.length * 2 === drawn[last].pts.length)) return e

    if (!grows) {
      drawn.length = 0
      gpu.gl.bindFramebuffer(gpu.gl.FRAMEBUFFER, e.img.tex.fbo)
      gpu.gl.clearColor(0, 0, 0, 1)
      gpu.gl.clear(gpu.gl.COLOR_BUFFER_BIT)
    }
    for (let i = Math.max(drawn.length - 1, 0); i < next.length; i++) {
      const s = next[i], done = drawn[i]?.pts.length ?? 0
      stamp(gpu, e.img, s, done / 2)
      const { radius, feather, flow, erase } = s
      drawn[i] ??= { radius, feather, flow, erase, pts: [] }
      for (const p of s.points.slice(done / 2)) drawn[i].pts.push(p.x, p.y)
    }
    e.version = ++versions
    return e
  }

  private drop(id: string) { this.entries.get(id)!.img.release(); this.entries.delete(id) }
  clear() { for (const id of [...this.entries.keys()]) this.drop(id) }
}

/** 补画一笔中第 drawn 个点之后的部分 */
function stamp(gpu: GPU, img: Img, s: BrushStroke, drawn: number) {
  if (drawn >= s.points.length) return
  const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi)
  const { w, h } = img, r = Math.max(1, s.radius * w), spacing = Math.max(1, r * 0.25)
  const dabs: number[] = []
  if (drawn === 0) dabs.push(s.points[0].x * w, s.points[0].y * h)
  for (let i = Math.max(drawn - 1, 0); i < s.points.length - 1; i++) {
    const x0 = s.points[i].x * w, y0 = s.points[i].y * h, x1 = s.points[i + 1].x * w, y1 = s.points[i + 1].y * h
    const n = Math.max(1, Math.trunc(Math.hypot(x1 - x0, y1 - y0) / spacing))
    for (let k = 1; k <= n; k++) dabs.push(x0 + (x1 - x0) * k / n, y0 + (y1 - y0) * k / n)
  }
  gpu.run('dab', img, {
    uSize: [w, h], uRadius: r, uInner: clamp(1 - s.feather, 0, 0.98), uFlow: clamp(s.flow, 0.02, 1), uValue: s.erase ? 0 : 1,
  }, { blend: true, dabs: new Float32Array(dabs) })
}
