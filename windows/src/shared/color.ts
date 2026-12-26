import type { ColorParams, RawParams } from './params.ts'
import { mat3, type Mat3 } from './geometry.ts'

/** 线性 sRGB（D65）→ XYZ */
export const srgbToXYZ: Mat3 = [0.4124564, 0.3575761, 0.1804375, 0.2126729, 0.7151522, 0.0721750, 0.0193339, 0.1191920, 0.9503041]
export const xyzToSRGB: Mat3 = mat3.inverse(srgbToXYZ)
/** 线性 Display P3 → XYZ */
export const p3ToXYZ: Mat3 = [0.4865709, 0.2656677, 0.1982173, 0.2289746, 0.6917385, 0.0792869, 0, 0.0451134, 1.0439444]
/** 线性 Adobe RGB (1998) → XYZ */
export const adobeToXYZ: Mat3 = [0.5767309, 0.1855540, 0.1881852, 0.2973769, 0.6273491, 0.0752741, 0.0270343, 0.0706872, 0.9911085]
export const p3ToSRGB: Mat3 = mat3.mul(xyzToSRGB, p3ToXYZ)
export const srgbToP3: Mat3 = mat3.inverse(p3ToSRGB)
export const srgbToAdobe: Mat3 = mat3.mul(mat3.inverse(adobeToXYZ), srgbToXYZ)

export type Vec3 = [number, number, number]
const mulVec = (m: Mat3, [x, y, z]: Vec3): Vec3 =>
  [m[0] * x + m[1] * y + m[2] * z, m[3] * x + m[4] * y + m[5] * z, m[6] * x + m[7] * y + m[8] * z]
const lumaOf = ([r, g, b]: Vec3) => 0.2126 * r + 0.7152 * g + 0.0722 * b

/** 位图照片的白平衡与曝光：线性 sRGB 上的三个增益，保持中性灰亮度不变。与 macOS 版 wbGain 相同。 */
export function wbGain(temperature: number, tint: number, exposure: number): Vec3 {
  const g: Vec3 = [Math.exp(temperature * 0.30), Math.exp(-tint * 0.22), Math.exp(-temperature * 0.30)]
  const e = 2 ** exposure / lumaOf(g)
  return [g[0] * e, g[1] * e, g[2] * e]
}

// ---------- 色温 / 色调 ↔ xy（Robertson 等温线法，与 DNG 规范的定义一致） ----------

const robertson: [r: number, u: number, v: number, t: number][] = [
  [0, 0.18006, 0.26352, -0.24341], [10, 0.18066, 0.26589, -0.25479], [20, 0.18133, 0.26846, -0.26876],
  [30, 0.18208, 0.27119, -0.28539], [40, 0.18293, 0.27407, -0.30470], [50, 0.18388, 0.27709, -0.32675],
  [60, 0.18494, 0.28021, -0.35156], [70, 0.18611, 0.28342, -0.37915], [80, 0.18740, 0.28668, -0.40955],
  [90, 0.18880, 0.28997, -0.44278], [100, 0.19032, 0.29326, -0.47888], [125, 0.19462, 0.30141, -0.58204],
  [150, 0.19962, 0.30921, -0.70471], [175, 0.20525, 0.31647, -0.84901], [200, 0.21142, 0.32312, -1.0182],
  [225, 0.21807, 0.32909, -1.2168], [250, 0.22511, 0.33439, -1.4512], [275, 0.23247, 0.33904, -1.7298],
  [300, 0.24010, 0.34308, -2.0637], [325, 0.24792, 0.34655, -2.4681], [350, 0.25591, 0.34951, -2.9641],
  [375, 0.26400, 0.35200, -3.5814], [400, 0.27218, 0.35407, -4.3633], [425, 0.28039, 0.35577, -5.3762],
  [450, 0.28863, 0.35714, -6.7262], [475, 0.29685, 0.35823, -8.5955], [500, 0.30505, 0.35907, -11.324],
  [525, 0.31320, 0.35968, -15.628], [550, 0.32129, 0.36011, -23.325], [575, 0.32931, 0.36038, -40.770],
  [600, 0.33724, 0.36051, -116.45],
]
const tintScale = -3000
const unit = (u: number, v: number): [number, number] => { const l = Math.hypot(u, v); return [u / l, v / l] }

export function xyToTemperature(x: number, y: number): { temp: number; tint: number } {
  const k = 1.5 - x + 6 * y, u = 2 * x / k, v = 3 * y / k
  let lastDt = 0, lastD: [number, number] = [0, 0]
  for (let i = 1; i < robertson.length; i++) {
    const [r, tu, tv, t] = robertson[i]
    const d = unit(1, t)
    let dt = -(u - tu) * d[1] + (v - tv) * d[0]
    if (dt <= 0 || i === robertson.length - 1) {
      dt = -Math.min(dt, 0)
      const f = i === 1 ? 0 : dt / (lastDt + dt || 1)
      const [r0, u0, v0] = robertson[i - 1]
      const du = u - (u0 * f + tu * (1 - f)), dv = v - (v0 * f + tv * (1 - f))
      const n = unit(d[0] * (1 - f) + lastD[0] * f, d[1] * (1 - f) + lastD[1] * f)
      return { temp: 1e6 / Math.max(r0 * f + r * (1 - f), 1), tint: (du * n[0] + dv * n[1]) * tintScale }
    }
    lastDt = dt; lastD = d
  }
  return { temp: 5500, tint: 0 }
}

export function temperatureToXY(temp: number, tint: number): { x: number; y: number } {
  const r = 1e6 / temp
  let i = 0
  while (i < robertson.length - 2 && r >= robertson[i + 1][0]) i++
  const a = robertson[i], b = robertson[i + 1]
  const f = (b[0] - r) / (b[0] - a[0])
  const n1 = unit(1, a[3]), n2 = unit(1, b[3])
  const n = unit(n1[0] * f + n2[0] * (1 - f), n1[1] * f + n2[1] * (1 - f))
  const u = a[1] * f + b[1] * (1 - f) + n[0] * tint / tintScale
  const v = a[2] * f + b[2] * (1 - f) + n[1] * tint / tintScale
  return { x: 1.5 * u / (u - 4 * v + 2), y: v / (u - 4 * v + 2) }
}

// ---------- RAW ----------

/** 解码后的 RAW：相机原始色彩空间、线性、已乘拍摄时的白平衡系数 */
export interface RawInfo {
  /** 相机 RGB（已做白平衡，中性灰 = (1,1,1)）→ 线性 sRGB，行优先，每行之和为 1 */
  camToSRGB: number[]
  /** 相机对 D65 白光的响应的倒数（LibRaw 的 pre_mul，绿色归一为 1） */
  daylightMul: Vec3
  /** 像素值里已经乘进去的白平衡系数（绿色归一为 1） */
  cameraMul: Vec3
  /** 归一化到 0...1 的像素值中，传感器第一个通道饱和时对应的值。像素值先除以它，1.0 才是"传感器的白" */
  whiteLevel: number
  /** 让默认画面的明暗与相机预览一致的增益，乘在线性值上 */
  baseGain: number
  asShotTemp: number
  asShotTint: number
}

const limit = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi)

/** 某个色温/色调的光源照在白纸上时，相机三个通道的响应 */
function cameraNeutral(raw: Pick<RawInfo, 'camToSRGB' | 'daylightMul'>, temp: number, tint: number): Vec3 {
  const { x, y } = temperatureToXY(temp, tint)
  const cam = mulVec(mat3.mul(mat3.inverse(raw.camToSRGB), xyzToSRGB), [x / y, 1, (1 - x - y) / y])
  return cam.map((v, i) => Math.max(v / raw.daylightMul[i], 1e-4)) as Vec3
}

/** 由相机记录的白平衡系数反推拍摄时的色温和色调 */
export function asShotWhite(raw: Pick<RawInfo, 'camToSRGB' | 'daylightMul' | 'cameraMul'>): { temp: number; tint: number } {
  const wbd = raw.cameraMul.map((m, i) => raw.daylightMul[i] / m) as Vec3
  const xyz = mulVec(mat3.mul(srgbToXYZ, raw.camToSRGB), wbd)
  const s = xyz[0] + xyz[1] + xyz[2]
  const { temp, tint } = xyToTemperature(xyz[0] / s, xyz[1] / s)
  return { temp: limit(temp, 2000, 25000), tint: limit(tint, -150, 150) }
}

/** 色温滑块（-1...1）对应的开尔文数 */
export const kelvin = (raw: RawInfo, temperature: number) => limit(raw.asShotTemp * Math.exp(temperature * 0.7), 2000, 25000)

/** RAW 的白平衡在相机空间里做：返回乘在相机 RGB 上的三个系数，滑块为 0 时恒为 (1,1,1)，且中性灰的亮度不变 */
export function rawGain(raw: RawInfo, c: Pick<ColorParams, 'temperature' | 'tint'>): Vec3 {
  if (c.temperature === 0 && c.tint === 0) return [1, 1, 1]
  const from = cameraNeutral(raw, raw.asShotTemp, raw.asShotTint)
  const to = cameraNeutral(raw, kelvin(raw, c.temperature), limit(raw.asShotTint + c.tint * 60, -150, 150))
  const k = from.map((v, i) => v / to[i]) as Vec3
  const l = Math.max(lumaOf(mulVec(raw.camToSRGB, k)), 1e-4)
  return [k[0] / l, k[1] / l, k[2] / l]
}

const filmic = (v: number) => v * (2.51 * v + 0.03) / (v * (2.43 * v + 0.59) + 0.14)

/**
 * RAW 的默认影调曲线（线性进、线性出，逐通道）。着色器里有一份一模一样的实现，改这里时两边一起改。
 * x = 线性 sRGB × baseGain × 2^曝光；white = max(baseGain, 1)，也就是"传感器的白"在 0 EV 时的值，映射到 1。
 */
export function rawTone(x: number, p: Pick<RawParams, 'boost' | 'boostShadow' | 'edr'>, white: number): number {
  const v = Math.max(x, 0)
  let y = v * (1 - p.boost) + filmic(v) / filmic(white * (1 + p.edr)) * p.boost
  const t = limit(y / 0.25, 0, 1)
  y *= 2 ** ((p.boostShadow - 1) * 0.9 * (1 - t * t * (3 - 2 * t)))
  return y
}
