import type { GeometryParams, Point, Rect, Size } from './params.ts'

/**
 * 3×3 齐次矩阵（行优先）。旋转、翻转、透视、裁剪平移都能写成它，于是整条几何链可以乘成一个矩阵：
 * 渲染时只做一次重采样（画质损失最小），而它的逆矩阵正好把屏幕上的点击换算回原图坐标。
 * 所有坐标都以左上角为原点、y 轴向下。
 */
export type Mat3 = readonly number[]

export const mat3 = {
  identity: [1, 0, 0, 0, 1, 0, 0, 0, 1] as Mat3,
  translation: (x: number, y: number): Mat3 => [1, 0, x, 0, 1, y, 0, 0, 1],
  scale: (x: number, y: number): Mat3 => [x, 0, 0, 0, y, 0, 0, 0, 1],
  rotation: (a: number): Mat3 => [Math.cos(a), -Math.sin(a), 0, Math.sin(a), Math.cos(a), 0, 0, 0, 1],
  mul(...ms: Mat3[]): Mat3 {
    return ms.reduce((a, b) => {
      const r = new Array<number>(9)
      for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) {
        r[i * 3 + j] = a[i * 3] * b[j] + a[i * 3 + 1] * b[3 + j] + a[i * 3 + 2] * b[6 + j]
      }
      return r
    })
  },
  apply(m: Mat3, p: Point): Point {
    const w = m[6] * p.x + m[7] * p.y + m[8]
    const d = Math.abs(w) < 1e-12 ? 1e-12 : w
    return { x: (m[0] * p.x + m[1] * p.y + m[2]) / d, y: (m[3] * p.x + m[4] * p.y + m[5]) / d }
  },
  inverse(m: Mat3): Mat3 {
    const [a, b, c, d, e, f, g, h, i] = m
    const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g
    let det = a * A + b * B + c * C
    if (Math.abs(det) < 1e-15) det = 1e-15
    return [A / det, (c * h - b * i) / det, (b * f - c * e) / det,
            B / det, (a * i - c * g) / det, (c * d - a * f) / det,
            C / det, (b * g - a * h) / det, (a * e - b * d) / det]
  },
  /** 把四个点映射到另外四个点的单应矩阵（顺序：左上、右上、右下、左下） */
  homography: (from: Point[], to: Point[]): Mat3 => mat3.mul(squareToQuad(to), mat3.inverse(squareToQuad(from))),
}

/** 单位正方形 (0,0)(1,0)(1,1)(0,1) → 任意四边形（Heckbert 公式） */
function squareToQuad(q: Point[]): Mat3 {
  const [{ x: x0, y: y0 }, { x: x1, y: y1 }, { x: x2, y: y2 }, { x: x3, y: y3 }] = q
  const dx1 = x1 - x2, dx2 = x3 - x2, dy1 = y1 - y2, dy2 = y3 - y2
  const sx = x0 - x1 + x2 - x3, sy = y0 - y1 + y2 - y3
  let det = dx1 * dy2 - dx2 * dy1
  if (Math.abs(det) < 1e-12) det = 1e-12
  const g = (sx * dy2 - dx2 * sy) / det
  const h = (dx1 * sy - sx * dy1) / det
  return [x1 - x0 + g * x1, x3 - x0 + h * x3, x0,
          y1 - y0 + g * y1, y3 - y0 + h * y3, y0,
          g, h, 1]
}

/**
 * 几何参数解析后的结果。坐标系一共三个：
 * - 原图 S：W0×H0
 * - 展示帧 D：做完翻转/90°旋转/透视/拉直之后、裁剪之前的外接矩形（裁剪模式下看到的就是它）
 * - 输出 O：裁剪后的最终画面
 */
export interface ResolvedGeometry {
  srcSize: Size
  preSize: Size        // 拉直之前的尺寸（W1×H1）
  displaySize: Size
  toDisplay: Mat3      // S → D
  preToDisplay: Mat3   // 拉直前坐标 → D
  cropRect: Rect       // 在 D 中
  toOutput: Mat3       // S → O
  outputSize: Size
  isIdentity: boolean
}

export function resolveGeometry(p: GeometryParams, s: Size): ResolvedGeometry {
  const W0 = s.width, H0 = s.height
  const k = ((p.quarterTurns % 4) + 4) % 4
  const W1 = k % 2 === 0 ? W0 : H0, H1 = k % 2 === 0 ? H0 : W0

  // 透视：把矩形的一条边向内收，形成梯形
  const q = [{ x: 0, y: 0 }, { x: W1, y: 0 }, { x: W1, y: H1 }, { x: 0, y: H1 }]
  const kx = 0.25 * W1, ky = 0.25 * H1
  if (p.perspV > 0) { q[0].x += p.perspV * kx; q[1].x -= p.perspV * kx }
  else { q[3].x += -p.perspV * kx; q[2].x -= -p.perspV * kx }
  if (p.perspH > 0) { q[0].y += p.perspH * ky; q[3].y -= p.perspH * ky }
  else { q[1].y += -p.perspH * ky; q[2].y -= -p.perspH * ky }

  // 翻转与 90° 旋转只是"原图的哪个角落到哪个角"的置换
  const src = [{ x: 0, y: 0 }, { x: W0, y: 0 }, { x: W0, y: H0 }, { x: 0, y: H0 }]
  const dst = [0, 1, 2, 3].map(i => {
    let j = i
    if (p.flipH) j = [1, 0, 3, 2][j]
    if (p.flipV) j = [3, 2, 1, 0][j]
    return q[(j + k) % 4]
  })
  const H = mat3.homography(src, dst)

  const a = p.straighten * Math.PI / 180
  const c = Math.abs(Math.cos(a)), sn = Math.abs(Math.sin(a))
  const W2 = W1 * c + H1 * sn, H2 = W1 * sn + H1 * c
  const R = mat3.mul(mat3.translation(W2 / 2, H2 / 2), mat3.rotation(a), mat3.translation(-W1 / 2, -H1 / 2))

  const cD = mat3.apply(R, { x: p.cropCenter.x * W1, y: p.cropCenter.y * H1 })
  const cw = p.cropSize.width * W1, ch = p.cropSize.height * H1
  const cropRect = { x: cD.x - cw / 2, y: cD.y - ch / 2, width: cw, height: ch }
  const toDisplay = mat3.mul(R, H)
  const toOutput = mat3.mul(mat3.translation(-cropRect.x, -cropRect.y), toDisplay)
  return {
    srcSize: s, preSize: { width: W1, height: H1 }, displaySize: { width: W2, height: H2 },
    toDisplay, preToDisplay: R, cropRect, toOutput, outputSize: { width: cw, height: ch },
    isIdentity: toOutput.every((v, i) => Math.abs(v - mat3.identity[i]) < 1e-9)
      && Math.abs(cw - W0) < 0.01 && Math.abs(ch - H0) < 0.01,
  }
}

/** 裁剪框的四个角是否都落在（拉直前的）画面内 */
export function cropFits(p: GeometryParams, s: Size): boolean {
  const g = resolveGeometry(p, s)
  const inv = mat3.inverse(g.preToDisplay)
  const { x, y, width: w, height: h } = g.cropRect
  const eps = 0.5
  return [{ x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h }].every(c => {
    const q = mat3.apply(inv, c)
    return q.x >= -eps && q.y >= -eps && q.x <= g.preSize.width + eps && q.y <= g.preSize.height + eps
  })
}

const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi)

/** 拉直角度变化后，若裁剪框露出了画面外的空白，就以中心为基准等比缩小到刚好放得下 */
export function constrainCrop(p: GeometryParams, s: Size): GeometryParams {
  const g = { ...p, cropCenter: { x: clamp(p.cropCenter.x, 0.02, 0.98), y: clamp(p.cropCenter.y, 0.02, 0.98) } }
  if (cropFits(g, s)) return g
  const full = g.cropSize
  const at = (k: number) => ({ ...g, cropSize: { width: full.width * k, height: full.height * k } })
  let lo = 0, hi = 1
  for (let i = 0; i < 24; i++) {
    const mid = (lo + hi) / 2
    if (cropFits(at(mid), s)) lo = mid; else hi = mid
  }
  return at(lo)
}

/** 在当前角度下把裁剪框放到最大（可选锁定宽高比 = 宽/高，单位为像素比） */
export function maximizeCrop(p: GeometryParams, s: Size, aspect: number | null): GeometryParams {
  const g = resolveGeometry(p, s)
  let w = 1, h = 1
  if (aspect != null) {
    const pr = g.preSize.width / g.preSize.height
    if (aspect > pr) h = pr / aspect; else w = aspect / pr
  }
  return constrainCrop({ ...p, cropCenter: { x: 0.5, y: 0.5 }, cropSize: { width: w, height: h } }, s)
}

export function rotateQuarter(p: GeometryParams, clockwise: boolean): GeometryParams {
  const c = p.cropCenter, z = p.cropSize
  return {
    ...p,
    quarterTurns: (p.quarterTurns + (clockwise ? 1 : 3)) % 4,
    cropCenter: clockwise ? { x: 1 - c.y, y: c.x } : { x: c.y, y: 1 - c.x },
    perspV: clockwise ? p.perspH : -p.perspH,
    perspH: clockwise ? -p.perspV : p.perspV,
    cropSize: { width: z.height, height: z.width },
    aspect: p.aspect == null ? null : 1 / p.aspect,
  }
}

/** 以当前看到的画面为准做水平/垂直翻转 */
export function flip(p: GeometryParams, horizontal: boolean): GeometryParams {
  const odd = p.quarterTurns % 2 !== 0
  const g = { ...p, straighten: -p.straighten, cropCenter: { ...p.cropCenter } }
  if (horizontal !== odd) g.flipH = !g.flipH; else g.flipV = !g.flipV
  if (horizontal) { g.cropCenter.x = 1 - g.cropCenter.x; g.perspH = -g.perspH }
  else { g.cropCenter.y = 1 - g.cropCenter.y; g.perspV = -g.perspV }
  return g
}
