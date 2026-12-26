// 生成测试用的合成照片：不依赖任何真实照片，CI 上也能跑。
//   node test/make-fixtures.mjs <输出目录>
// synth.jpg  3000×2000，含渐变天空、山形边缘、纹理、色卡、噪点、过曝的太阳，带 EXIF
// synth.dng  3000×2000 的 Bayer RAW，内嵌 JPEG 预览
import fs from 'node:fs'
import path from 'node:path'
import sharp from 'sharp'

const dir = process.argv[2] ?? 'test/out'
fs.mkdirSync(dir, { recursive: true })
const W = 3000, H = 2000

// ---- 场景：线性 sRGB，0...1 为正常范围，太阳处超过 1 ----
const patches = [[.8, .1, .1], [.1, .7, .1], [.1, .15, .8], [.8, .7, .1], [.7, .1, .7], [.1, .7, .7],
                 [.9, .9, .9], [.18, .18, .18], [.45, .3, .2], [.02, .02, .02], [.6, .35, .1], [.3, .5, .2]]
let seed = 7
const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff
const ridge = Array.from({ length: W }, (_, x) =>
  0.42 + 0.05 * Math.sin(x / 190) + 0.03 * Math.sin(x / 61 + 1) + 0.012 * Math.sin(x / 17 + 2) + 0.004 * Math.sin(x / 5))
function scene(x, y, out) {
  const u = x / W, v = y / H
  let r, g, b
  if (v < ridge[x]) {
    const t = v / 0.45
    r = 0.10 + 0.55 * t * t; g = 0.18 + 0.30 * t; b = 0.55 - 0.15 * t
    const d = Math.hypot((u - 0.72) * 1.5, v - 0.2)
    if (d < 0.05) r = g = b = 2.2
    else { const glow = 0.25 * Math.exp(-(d - 0.05) * 9); r += glow; g += glow * 0.8; b += glow * 0.5 }
  } else {
    const t = (v - ridge[x]) / (1 - ridge[x])
    const tex = 0.75 + 0.25 * Math.sin(x / 7 + Math.sin(y / 11) * 3) * Math.sin(y / 5)
    r = (0.16 * (1 - t) + 0.015) * tex; g = (0.13 * (1 - t) + 0.02) * tex; b = (0.07 * (1 - t) + 0.015) * tex
  }
  const cx = Math.floor(u * 12), cy = Math.floor((v - 0.7) / 0.08)
  if (v > 0.7 && v < 0.86 && u * 12 - cx > 0.08 && (v - 0.7) / 0.08 - cy > 0.08) [r, g, b] = patches[(cx + cy * 5) % 12]
  out[0] = r; out[1] = g; out[2] = b
}
const enc = v => v <= 0.0031308 ? v * 12.92 : 1.055 * Math.min(v, 1) ** (1 / 2.4) - 0.055

// ---- JPEG ----
const px = Buffer.alloc(W * H * 3), c = [0, 0, 0]
for (let y = 0, i = 0; y < H; y++) for (let x = 0; x < W; x++, i += 3) {
  scene(x, y, c)
  const n = (rnd() + rnd() - 1) * 5
  for (let k = 0; k < 3; k++) px[i + k] = Math.max(0, Math.min(255, Math.round(enc(c[k]) * 255 + n)))
}
const image = () => sharp(px, { raw: { width: W, height: H, channels: 3 } })
await image().withExif({
  IFD0: { Make: 'Latent', Model: 'Synthetic One', Orientation: '1' },
  IFD2: { ExposureTime: '1/250', FNumber: '28/10', ISOSpeedRatings: '200', FocalLength: '35/1', LensModel: 'Test 35mm F2.8', DateTimeOriginal: '2026:01:02 03:04:05' },
  IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '40/1 54/1 0/1', GPSLongitudeRef: 'W', GPSLongitude: '73/1 7/1 0/1' },
}).jpeg({ quality: 95, chromaSubsampling: '4:4:4' }).toFile(path.join(dir, 'synth.jpg'))

// ---- DNG：RGGB，16 位未压缩，黑电平 512，白电平 16383 ----
const mul = (a, b) => Array.from({ length: 9 }, (_, i) => [0, 1, 2].reduce((s, k) => s + a[Math.floor(i / 3) * 3 + k] * b[k * 3 + i % 3], 0))
const xyzToCam = [0.7034, -0.0804, -0.1014, -0.4420, 1.2564, 0.2058, -0.0851, 0.1994, 0.5758]
const M = mul(xyzToCam, [0.4124564, 0.3575761, 0.1804375, 0.2126729, 0.7151522, 0.0721750, 0.0193339, 0.1191920, 0.9503041])
const neutral = [0, 1, 2].map(i => M[i * 3] + M[i * 3 + 1] + M[i * 3 + 2]), nmax = Math.max(...neutral)
const black = 512, white = 16383, raw = new Uint16Array(W * H)
for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
  scene(x, y, c)
  const ch = y & 1 ? (x & 1 ? 2 : 1) : (x & 1 ? 1 : 0)
  const v = (M[ch * 3] * c[0] + M[ch * 3 + 1] * c[1] + M[ch * 3 + 2] * c[2]) / nmax
  raw[y * W + x] = Math.max(0, Math.min(white, Math.round(black + v * 0.6 * (white - black) + (rnd() + rnd() - 1) * 30)))
}
const preview = await image().resize(1500).jpeg({ quality: 85 }).toBuffer()
const LONG = 4, SHORT = 3, BYTE = 1, ASCII = 2, RATIONAL = 5, SRATIONAL = 10, SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 10: 8 }
const rat = v => [Math.round(v * 10000), 10000]
const exif = [[33434, RATIONAL, [1, 250]], [33437, RATIONAL, [28, 10]], [34855, SHORT, [200]], [36867, ASCII, '2026:01:02 03:04:05\0'], [37386, RATIONAL, [35, 1]]]
const previewIFD = [[254, LONG, [1]], [256, LONG, [1500]], [257, LONG, [1000]], [258, SHORT, [8, 8, 8]], [259, SHORT, [7]], [262, SHORT, [6]],
  [273, LONG, ['preview']], [277, SHORT, [3]], [278, LONG, [1000]], [279, LONG, [preview.length]], [284, SHORT, [1]]]
const main = [[254, LONG, [0]], [256, LONG, [W]], [257, LONG, [H]], [258, SHORT, [16]], [259, SHORT, [1]], [262, SHORT, [32803]],
  [271, ASCII, 'Latent\0'], [272, ASCII, 'Synthetic One\0'], [273, LONG, ['raw']], [274, SHORT, [1]], [277, SHORT, [1]], [278, LONG, [H]],
  [279, LONG, [W * H * 2]], [284, SHORT, [1]], [330, LONG, ['previewIFD']], [33421, SHORT, [2, 2]], [33422, BYTE, [0, 1, 1, 2]], [34665, LONG, ['exif']],
  [50706, BYTE, [1, 4, 0, 0]], [50707, BYTE, [1, 1, 0, 0]], [50708, ASCII, 'Latent Synthetic One\0'], [50711, SHORT, [1]], [50713, SHORT, [1, 1]],
  [50714, LONG, [black]], [50717, LONG, [white]], [50721, SRATIONAL, xyzToCam.flatMap(rat)], [50728, RATIONAL, neutral.flatMap(v => rat(v / nmax))], [50778, SHORT, [21]]]
const count = ([, t, v]) => typeof v === 'string' ? v.length : t === RATIONAL || t === SRATIONAL ? v.length / 2 : v.length
const ifdSize = d => 6 + d.length * 12 + d.reduce((s, e) => { const n = count(e) * SIZE[e[1]]; return s + (n > 4 ? n + (n & 1) : 0) }, 0)
const at = { main: 8 }
at.exif = at.main + ifdSize(main); at.previewIFD = at.exif + ifdSize(exif)
at.preview = at.previewIFD + ifdSize(previewIFD); at.raw = at.preview + preview.length + (preview.length & 1)
const head = Buffer.alloc(at.raw)
head.write('II', 0); head.writeUInt16LE(42, 2); head.writeUInt32LE(at.main, 4)
function writeIFD(pos, d) {
  let ext = pos + 6 + d.length * 12
  head.writeUInt16LE(d.length, pos)
  d.forEach((e, i) => {
    const [tag, type, v] = e, p = pos + 2 + i * 12, n = count(e), bytes = n * SIZE[type]
    head.writeUInt16LE(tag, p); head.writeUInt16LE(type, p + 2); head.writeUInt32LE(n, p + 4)
    let q = p + 8
    if (bytes > 4) { head.writeUInt32LE(ext, q); q = ext; ext += bytes + (bytes & 1) }
    if (typeof v === 'string') head.write(v, q, 'latin1')
    else v.forEach((w, k) => {
      const x = typeof w === 'string' ? at[w] : w
      if (type === BYTE) head.writeUInt8(x, q + k); else if (type === SHORT) head.writeUInt16LE(x, q + k * 2)
      else if (type === SRATIONAL) head.writeInt32LE(x, q + k * 4); else head.writeUInt32LE(x, q + k * 4)
    })
  })
}
writeIFD(at.main, main); writeIFD(at.exif, exif); writeIFD(at.previewIFD, previewIFD)
preview.copy(head, at.preview)
fs.writeFileSync(path.join(dir, 'synth.dng'), Buffer.concat([head, Buffer.from(raw.buffer)]))

// ---- 一个简单的 .cube：青橙色调 ----
const n = 17, lines = ['TITLE "teal-orange"', `LUT_3D_SIZE ${n}`]
for (let bl = 0; bl < n; bl++) for (let g = 0; g < n; g++) for (let r = 0; r < n; r++) {
  const [R, G, B] = [r, g, bl].map(v => v / (n - 1)), l = 0.2126 * R + 0.7152 * G + 0.0722 * B
  lines.push([R + 0.12 * l - 0.02, G + 0.02 * l, B + 0.10 * (1 - l) - 0.04 * l].map(v => Math.max(0, Math.min(1, v)).toFixed(6)).join(' '))
}
fs.writeFileSync(path.join(dir, 'teal-orange.cube'), lines.join('\n') + '\n')
console.log('fixtures →', dir)
