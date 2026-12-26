import type { CurvePoint, CurveSet } from './params.ts'

/** 三次 Hermite 样条（Fritsch–Carlson 单调版）：保证曲线不会在控制点之间来回过冲。 */
export function sampleCurve(points: CurvePoint[], count: number): Float32Array {
  const out = new Float32Array(count)
  const p = [...points].sort((a, b) => a.x - b.x)
  const n = p.length
  if (n < 2) { for (let i = 0; i < count; i++) out[i] = i / (count - 1); return out }
  const d: number[] = []
  for (let i = 0; i < n - 1; i++) d[i] = (p[i + 1].y - p[i].y) / Math.max(p[i + 1].x - p[i].x, 1e-6)
  const m = new Array<number>(n).fill(0)
  m[0] = d[0]; m[n - 1] = d[n - 2]
  for (let i = 1; i < n - 1; i++) m[i] = d[i - 1] * d[i] <= 0 ? 0 : (d[i - 1] + d[i]) / 2
  for (let i = 0; i < n - 1; i++) {
    if (d[i] === 0) { m[i] = 0; m[i + 1] = 0; continue }
    const a = m[i] / d[i], b = m[i + 1] / d[i], s = a * a + b * b
    if (s > 9) { const t = 3 / Math.sqrt(s); m[i] = t * a * d[i]; m[i + 1] = t * b * d[i] }
  }
  let seg = 0
  for (let k = 0; k < count; k++) {
    const x = k / (count - 1)
    let y: number
    if (x <= p[0].x) y = p[0].y
    else if (x >= p[n - 1].x) y = p[n - 1].y
    else {
      while (seg < n - 2 && x > p[seg + 1].x) seg++
      const h = p[seg + 1].x - p[seg].x
      const t = (x - p[seg].x) / Math.max(h, 1e-6), t2 = t * t, t3 = t2 * t
      y = (2 * t3 - 3 * t2 + 1) * p[seg].y + (t3 - 2 * t2 + t) * h * m[seg]
        + (-2 * t3 + 3 * t2) * p[seg + 1].y + (t3 - t2) * h * m[seg + 1]
    }
    out[k] = Math.min(Math.max(y, 0), 1)
  }
  return out
}

/** 把主曲线与分通道曲线合成为一张 RGBA 浮点查找表：out = master(channel(x)) */
export function curveLUT(c: CurveSet, count: number): Float32Array {
  const m = sampleCurve(c.master, count)
  const ch = [c.red, c.green, c.blue].map(p => sampleCurve(p, count))
  const out = new Float32Array(count * 4).fill(1)
  for (let i = 0; i < count; i++) for (let k = 0; k < 3; k++) {
    const f = ch[k][i] * (count - 1)
    const i0 = Math.min(Math.trunc(f), count - 1), i1 = Math.min(i0 + 1, count - 1)
    out[i * 4 + k] = m[i0] + (m[i1] - m[i0]) * (f - i0)
  }
  return out
}
