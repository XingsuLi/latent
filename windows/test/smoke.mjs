// 对打包好的程序做无界面渲染测试：node test/smoke.mjs <Latent 可执行文件> [程序参数…]
// 1. 渲染全部测试项，与 macOS 版的结果逐像素对比  2. RAW 能解码  3. 四种导出格式都能写出并读回
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import sharp from 'sharp'

const [, , exe, ...pre] = process.argv
const photos = path.resolve('test/out/photos'), out = path.resolve('test/out/render')
fs.rmSync(out, { recursive: true, force: true })
fs.mkdirSync(path.join(out, 'raw'), { recursive: true })
const run = (input, output, test) => {
  const t = Date.now()
  const r = spawnSync(exe, [...pre, '--render', path.join(photos, input), path.join(out, output), test],
    { encoding: 'utf8', timeout: 240_000, env: { ...process.env, LATENT_TEST: '1' } })
  console.log(`--render ${input} ${output} ${test}: 退出码 ${r.status}，${((Date.now() - t) / 1000).toFixed(1)} s`)
  if (r.status !== 0) { console.log(r.stdout, r.stderr, r.error ?? ''); process.exit(1) }
  return r.stdout
}
console.log(run('synth.jpg', '', 'all'))
run('synth.dng', 'raw/identity.png', 'identity')
const raw = await sharp(path.join(out, 'raw/identity.png')).stats()
const [r, g, b] = raw.channels.map(c => c.mean)
console.log('RAW 平均值', r.toFixed(0), g.toFixed(0), b.toFixed(0))
if (Math.min(r, g, b) < 40 || Math.max(r, g, b) > 200) { console.log('RAW 渲染结果不正常'); process.exit(1) }
for (const f of ['jpg', 'png', 'tiff', 'avif']) {
  run('synth.jpg', `export.${f}`, 'export:0.5')
  const m = await sharp(path.join(out, `export.${f}`)).metadata()
  console.log(`  ${f}: ${m.width}×${m.height} ${m.format} EXIF ${m.exif ? '有' : '无'}`)
  if (m.width !== 1500 || m.height !== 1000) { console.log('导出尺寸不对'); process.exit(1) }
}
const cmp = spawnSync(process.execPath, ['test/parity.mjs', 'test/fixtures/mac', out, path.join(out, 'diff')], { stdio: 'inherit' })
process.exit(cmp.status)
