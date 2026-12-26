// 像素格式之间的转换。所有大缓冲区都从这里过，循环写得直白一些，换来接近原生的速度。
import type { PixelBuffer } from '../../shared/api.ts'
import { p3ToSRGB, rawTone, type RawInfo } from '../../shared/color.ts'
import { mat3 } from '../../shared/geometry.ts'
import { decodeSRGB, encodeSRGB, type Profile } from '../formats/icc.ts'

const N = 65535
let encode16: Uint16Array | null = null, encode8: Uint8Array | null = null
/** 线性值（0...65535）→ sRGB 曲线编码后的 16 位 / 8 位值 */
const table16 = () => encode16 ??= Uint16Array.from({ length: N + 1 }, (_, i) => Math.round(encodeSRGB(i / N) * N))
const table8 = () => encode8 ??= Uint8Array.from({ length: N + 1 }, (_, i) => Math.round(encodeSRGB(i / N) * 255))

/** 把带配置文件的位图转成 16 位 Display P3 */
export function toP3(src: Uint8Array | Uint16Array, channels: 3 | 4, profile: Profile): Uint16Array {
  const { curves, toP3: m } = profile.convert!, max = src instanceof Uint8Array ? 255 : N, up = N / max
  const out = new Uint16Array(src.length)
  if (m === mat3.identity && curves.every(c => c === decodeSRGB)) {
    for (let i = 0; i < src.length; i++) out[i] = src[i] * up      // 本来就是 Display P3：原值照搬
    return out
  }
  const [r, g, b] = curves.map((c, i) => curves.indexOf(c) < i ? null : Float32Array.from({ length: max + 1 }, (_, v) => Math.min(Math.max(c(v / max), 0), 1) * N))
  const R = r!, G = g ?? R, B = b ?? (curves[2] === curves[1] ? G : R), enc = table16()
  const [a0, a1, a2, a3, a4, a5, a6, a7, a8] = m
  for (let i = 0; i < src.length; i += channels) {
    const x = R[src[i]], y = G[src[i + 1]], z = B[src[i + 2]]
    const p = a0 * x + a1 * y + a2 * z + 0.5, q = a3 * x + a4 * y + a5 * z + 0.5, s = a6 * x + a7 * y + a8 * z + 0.5
    out[i] = enc[p < 0 ? 0 : p > N ? N : p | 0]; out[i + 1] = enc[q < 0 ? 0 : q > N ? N : q | 0]; out[i + 2] = enc[s < 0 ? 0 : s > N ? N : s | 0]
    if (channels === 4) out[i + 3] = src[i + 3] * up
  }
  return out
}

/** RAW 在默认参数下的样子（逐通道影调曲线之后的 sRGB 编码值）。x 按 0...white×4 量化成表，超出的部分早已是纯白。 */
function toneTable(raw: RawInfo): { table: Uint8Array; scale: number } {
  const white = Math.max(raw.baseGain, 1), p = { boost: 1, boostShadow: 1, edr: 0 }, n = 1 << 16
  const table = Uint8Array.from({ length: n }, (_, i) => Math.round(encodeSRGB(Math.min(rawTone(i / n * white * 4, p, white), 1)) * 255))
  return { table, scale: n / (white * 4) }
}

/** 转成 8 位 sRGB，供缩略图和主体识别用。RAW 按默认参数显影。 */
export function toSRGB8(px: PixelBuffer, raw: RawInfo | null): Uint8Array {
  if (px.encoding === 'srgb8') return px.data as Uint8Array
  const src = px.data, c = px.channels, out = new Uint8Array(src.length)
  let m: readonly number[], lin: Float32Array, enc: Uint8Array, last: number
  if (px.encoding === 'p3_16') {
    m = p3ToSRGB; enc = table8(); last = N
    lin = Float32Array.from({ length: N + 1 }, (_, v) => decodeSRGB(v / N) * N)
  } else {
    const t = toneTable(raw!), k = raw!.baseGain / raw!.whiteLevel / N * t.scale
    m = raw!.camToSRGB; enc = t.table; last = enc.length - 1
    lin = Float32Array.from({ length: N + 1 }, (_, v) => v * k)
  }
  const [a0, a1, a2, a3, a4, a5, a6, a7, a8] = m
  for (let i = 0; i < src.length; i += c) {
    const x = lin[src[i]], y = lin[src[i + 1]], z = lin[src[i + 2]]
    const p = a0 * x + a1 * y + a2 * z + 0.5, q = a3 * x + a4 * y + a5 * z + 0.5, s = a6 * x + a7 * y + a8 * z + 0.5
    out[i] = enc[p < 0 ? 0 : p > last ? last : p | 0]; out[i + 1] = enc[q < 0 ? 0 : q > last ? last : q | 0]; out[i + 2] = enc[s < 0 ? 0 : s > last ? last : s | 0]
    if (c === 4) out[i + 3] = src[i + 3] / 257
  }
  return out
}

const luma = (r: number, g: number, b: number) => 0.2126 * r + 0.7152 * g + 0.0722 * b

/** 整幅画面编码后的平均亮度（0...1） */
export function meanLuma(rgb: Uint8Array, channels: number): number {
  let s = 0
  for (let i = 0; i < rgb.length; i += channels) s += luma(rgb[i], rgb[i + 1], rgb[i + 2])
  return s / (rgb.length / channels) / 255
}

/**
 * 求 baseGain：让默认影调下画面的平均亮度等于相机预览的平均亮度。
 * 各家相机的测光习惯和 RAW 白点差别很大，跟着相机自己的预览走，打开时的明暗才和拍的时候看到的一样。
 */
export function solveBaseGain(px: PixelBuffer, raw: Pick<RawInfo, 'camToSRGB' | 'whiteLevel'>, target: number, aspect = px.width / px.height): number {
  const { data: d, channels: c } = px, m = raw.camToSRGB, k = 1 / raw.whiteLevel / N
  // 取 120×120 个点就够准。每行错开一点，免得固定间隔正好和画面里的规则纹理对上
  const n = 120, samples: number[] = [], near = aspect / (px.width / px.height), r = Math.abs(near - 1) < 0.02 ? 1 : near, fw = Math.min(r, 1), fh = Math.min(1 / r, 1)     // 预览的画幅可能更窄：只看正中同样比例的一块
  for (let j = 0; j < n * n; j++) {
    const row = Math.floor(j / n), u = 0.5 + ((j % n + row * 0.618 % 1) / n - 0.5) * fw, v = 0.5 + ((row + 0.5) / n - 0.5) * fh
    const i = (Math.floor(v * px.height) * px.width + Math.floor(u * px.width)) * c
    const x = d[i] * k, y = d[i + 1] * k, z = d[i + 2] * k
    samples.push(m[0] * x + m[1] * y + m[2] * z, m[3] * x + m[4] * y + m[5] * z, m[6] * x + m[7] * y + m[8] * z)
  }
  const p = { boost: 1, boostShadow: 1, edr: 0 }
  const mean = (gain: number) => {
    const white = Math.max(gain, 1), f = (v: number) => encodeSRGB(Math.min(rawTone(v * gain, p, white), 1))
    let s = 0
    for (let i = 0; i < samples.length; i += 3) s += luma(f(samples[i]), f(samples[i + 1]), f(samples[i + 2]))
    return s / (samples.length / 3)
  }
  let lo = Math.log2(0.5), hi = Math.log2(8)
  for (let i = 0; i < 14; i++) { const mid = (lo + hi) / 2; if (mean(2 ** mid) < target) lo = mid; else hi = mid }
  return 2 ** ((lo + hi) / 2)
}
