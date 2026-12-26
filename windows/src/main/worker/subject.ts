// 主体识别：U²-Net（小型版）给出 320×320 的粗蒙版，再用引导滤波贴合原图的边缘。
import fs from 'node:fs'
import os from 'node:os'
import * as ort from 'onnxruntime-web'
import { asset } from './heic.ts'
import { resize } from './bitmap.ts'
import { levelSize } from './source.ts'

const net = 320, refined = 1024
let session: Promise<ort.InferenceSession> | null = null
function load() {
  ort.env.wasm.numThreads = Math.min(4, Math.max(1, os.availableParallelism() - 1))      // 它自己会再开几个线程，4 个以上不再变快
  return session ??= ort.InferenceSession.create(fs.readFileSync(asset('u2netp.onnx')), { executionProviders: ['wasm'] })
}

export interface MaskImage { width: number; height: number; data: Uint8Array }

export async function detectSubject(rgb: Uint8Array, width: number, height: number): Promise<MaskImage | null> {
  const small = await resize(rgb, { width, height }, 3, { width: net, height: net }), n = net * net
  // 归一化方式与模型训练时一致：先除以最大值，再减均值、除以标准差
  let max = 1
  for (const v of small) if (v > max) max = v
  const input = new Float32Array(n * 3), mean = [0.485, 0.456, 0.406], std = [0.229, 0.224, 0.225]
  for (let c = 0; c < 3; c++) for (let i = 0; i < n; i++) input[c * n + i] = (small[i * 3 + c] / max - mean[c]) / std[c]
  const s = await load(), out = await s.run({ [s.inputNames[0]]: new ort.Tensor('float32', input, [1, 3, net, net]) })
  const coarse = out[s.outputNames[0]].data as Float32Array
  if (!hasSubject(coarse)) return null

  const size = levelSize(width, height, refined), guideRGB = await resize(rgb, { width, height }, 3, size)
  const count = size.width * size.height, guide = new Float32Array(count), mask = new Float32Array(count)
  for (let i = 0; i < count; i++) guide[i] = (guideRGB[i * 3] * 0.2126 + guideRGB[i * 3 + 1] * 0.7152 + guideRGB[i * 3 + 2] * 0.0722) / 255
  for (let y = 0; y < size.height; y++) {          // 双线性放大
    const v = Math.min(Math.max((y + 0.5) / size.height * net - 0.5, 0), net - 1), y0 = Math.min(Math.floor(v), net - 2), ty = v - y0
    for (let x = 0; x < size.width; x++) {
      const u = Math.min(Math.max((x + 0.5) / size.width * net - 0.5, 0), net - 1), x0 = Math.min(Math.floor(u), net - 2), tx = u - x0, i = y0 * net + x0
      mask[y * size.width + x] = (coarse[i] * (1 - tx) + coarse[i + 1] * tx) * (1 - ty) + (coarse[i + net] * (1 - tx) + coarse[i + net + 1] * tx) * ty
    }
  }
  const fine = guidedFilter(guide, mask, size.width, size.height, Math.round(refined / net * 3), 1e-3)
  // 滤波会在主体内外留下一点灰，把两头压平
  return { ...size, data: Uint8Array.from(fine, v => { const t = Math.min(Math.max((v - 0.1) / 0.8, 0), 1); return Math.round(t * t * (3 - 2 * t) * 255) }) }
}

/** 模型对任何画面都会给出点什么。有把握的区域太小、或者几乎铺满画面，都算没有明显的主体。 */
export function hasSubject(p: ArrayLike<number>): boolean {
  let sure = 0, vague = 0
  for (let i = 0; i < p.length; i++) { if (p[i] > 0.8) sure++; else if (p[i] > 0.2) vague++ }
  return sure > p.length * 0.005 && sure < p.length * 0.95 && sure > vague * 0.5
}

/** 引导滤波（He 等，2010）：输出在局部是引导图的线性函数，所以蒙版的边缘会落到照片的边缘上 */
function guidedFilter(I: Float32Array, p: Float32Array, w: number, h: number, r: number, eps: number): Float32Array {
  const blur = (a: Float32Array) => boxBlur(a, w, h, r), mul = (a: Float32Array, b: Float32Array) => a.map((v, i) => v * b[i])
  const mI = blur(I), mp = blur(p), cII = blur(mul(I, I)), cIp = blur(mul(I, p))
  const a = cIp.map((v, i) => (v - mI[i] * mp[i]) / (cII[i] - mI[i] * mI[i] + eps)), b = mp.map((v, i) => v - a[i] * mI[i])
  const ma = blur(a), mb = blur(b)
  return I.map((v, i) => ma[i] * v + mb[i])
}

function boxBlur(src: Float32Array, w: number, h: number, r: number): Float32Array {
  const pass = (a: Float32Array, n: number, lines: number, step: number, stride: number) => {
    const out = new Float32Array(a.length)
    for (let l = 0; l < lines; l++) {
      const o = l * stride
      let sum = 0, count = 0
      for (let i = 0; i < Math.min(r, n); i++) { sum += a[o + i * step]; count++ }
      for (let i = 0; i < n; i++) {
        if (i + r < n) { sum += a[o + (i + r) * step]; count++ }
        if (i - r - 1 >= 0) { sum -= a[o + (i - r - 1) * step]; count-- }
        out[o + i * step] = sum / count
      }
    }
    return out
  }
  return pass(pass(src, w, h, 1, w), h, w, w, 1)
}
