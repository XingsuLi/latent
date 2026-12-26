import type { ScopeData } from './types.ts'

/** 直方图与波形图。px 是缩到最长边 256 以内的成品（RGBA，8 位 sRGB），所以代价很低 */
export function computeScopes(px: Uint8Array, w: number, h: number): ScopeData {
  const red = new Float32Array(256), green = new Float32Array(256), blue = new Float32Array(256), luma = new Float32Array(256)
  const wh = 128, wave = new Float32Array(w * wh * 3)
  let hi = 0, lo = 0
  for (let y = 0, i = 0; y < h; y++) for (let x = 0; x < w; x++, i += 4) {
    const r = px[i], g = px[i + 1], b = px[i + 2]
    red[r]++; green[g]++; blue[b]++
    luma[Math.min(255, (r * 54 + g * 183 + b * 19) >> 8)]++
    if (r >= 254 || g >= 254 || b >= 254) hi++
    if (r <= 1 && g <= 1 && b <= 1) lo++
    wave[((wh - 1 - (r >> 1)) * w + x) * 3]++
    wave[((wh - 1 - (g >> 1)) * w + x) * 3 + 1]++
    wave[((wh - 1 - (b >> 1)) * w + x) * 3 + 2]++
  }
  // 归一化时忽略两端的尖峰，否则一小片纯黑/纯白会把整条曲线压扁
  let peak = 1
  for (let i = 1; i < 255; i++) peak = Math.max(peak, red[i], green[i], blue[i])
  for (const c of [red, green, blue, luma]) for (let i = 0; i < 256; i++) c[i] = Math.min(c[i] / peak, 1)

  const bytes = new Uint8ClampedArray(w * wh * 4).fill(255), gain = 255 / Math.max(Math.trunc(h / 8), 1)
  for (let i = 0; i < w * wh; i++) for (let k = 0; k < 3; k++) bytes[i * 4 + k] = Math.trunc(Math.min(255, 20 + wave[i * 3 + k] * gain))
  return { red, green, blue, luma, waveform: new ImageData(bytes, w, wh), clipHi: hi / (w * h), clipLo: lo / (w * h) }
}
