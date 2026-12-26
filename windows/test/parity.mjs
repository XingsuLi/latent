// 把两组同名图片逐像素对比（通常是 macOS 版与本版各渲染一遍的结果）。
//   node test/parity.mjs <参考目录> <待测目录> [输出差异图的目录]
// 参考图可以是缩小过的 JPEG（test/fixtures/mac），这时先把待测的 PNG 缩到同样大小再比
// 指标都以 8 位灰阶为单位：mean = 平均绝对误差，p99 = 99% 的像素误差不超过它，bias = 平均偏移（R/G/B）
import fs from 'node:fs'
import path from 'node:path'
import sharp from 'sharp'

const [, , refDir, outDir, diffDir] = process.argv
// 含随机噪声或算法本来就不同的项目放宽要求，其余应当几乎看不出差别
const limits = { effects: 16, detail: 4, subject: 12, peaking: 6 }
let failed = 0
const read = f => sharp(f).flatten({ background: '#000' }).toColourspace('srgb').raw().toBuffer({ resolveWithObject: true })
const names = fs.readdirSync(refDir).filter(f => /\.(png|jpg)$/.test(f)).sort()
const results = await Promise.all(names.map(async f => {
  const name = f.slice(0, -4), test = path.join(outDir, name + '.png')
  if (!fs.existsSync(test)) return { name, missing: true }
  const a = await read(path.join(refDir, f)), size = await sharp(test).metadata()
  const small = f.endsWith('.jpg') && size.width > a.info.width
    && Math.abs(size.width / size.height / (a.info.width / a.info.height) - 1) < 0.01
  const b = await read(small ? await sharp(test).resize(a.info.width, a.info.height, { fit: 'fill', kernel: 'lanczos3' }).png().toBuffer() : test)
  if (a.info.width !== b.info.width || a.info.height !== b.info.height)
    return { name, size: `${a.info.width}×${a.info.height} ≠ ${b.info.width}×${b.info.height}` }
  const hist = new Uint32Array(256), sum = [0, 0, 0], n = a.data.length
  const diff = diffDir ? Buffer.alloc(n) : null
  let total = 0
  for (let i = 0; i < n; i++) {
    const d = b.data[i] - a.data[i], e = Math.abs(d)
    hist[e]++; total += e; sum[i % 3] += d
    if (diff) diff[i] = Math.min(255, e * 8)
  }
  let p99 = 0
  for (let c = 0; p99 < 256 && (c += hist[p99]) < n * 0.99; p99++);
  if (diff) {
    fs.mkdirSync(diffDir, { recursive: true })
    await sharp(diff, { raw: { width: a.info.width, height: a.info.height, channels: 3 } }).png().toFile(path.join(diffDir, name + '.png'))
  }
  return { name, mean: total / n, p99, bias: sum.map(s => (s / (n / 3)).toFixed(2)).join(' ') }
}))
for (const r of results) {
  const limit = limits[r.name] ?? 1.5
  const ok = !r.missing && !r.size && r.mean <= limit
  if (!ok) failed++
  console.log(`${ok ? '✓' : '✗'} ${r.name.padEnd(12)} ` + (r.missing ? '缺失' : r.size ? `尺寸不同 ${r.size}`
    : `mean ${r.mean.toFixed(2).padStart(6)}  p99 ${String(r.p99).padStart(3)}  bias ${r.bias}   (≤${limit})`))
}
console.log(failed ? `${failed} 项未达标` : '全部达标')
process.exit(failed ? 1 : 0)
