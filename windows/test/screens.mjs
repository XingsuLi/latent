// 启动真正的界面，跑一段操作脚本并截图：node test/screens.mjs <Latent 可执行文件> [程序参数…]
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const [, , exe, ...pre] = process.argv
const root = path.resolve('test/out'), demo = path.join(root, 'demo'), shots = path.join(root, 'shots')
for (const d of [demo, shots]) fs.rmSync(d, { recursive: true, force: true })
for (const [from, to] of [['synth.jpg', '湖边/IMG_2001.jpg'], ['synth.dng', '湖边/IMG_2002.dng'], ['synth.jpg', '山间/清晨/IMG_3001.jpg']]) {
  fs.mkdirSync(path.dirname(path.join(demo, to)), { recursive: true })
  fs.copyFileSync(path.join(root, 'photos', from), path.join(demo, to))
}
fs.mkdirSync(shots, { recursive: true })
const shot = n => `shot ${path.join(shots, n + '.png')}`
const lake = path.join(demo, '湖边')
const script = ['expandall', `folder ${lake}`, 'wait 2500', shot('1-library'),
  'photo 0', 'ready', 'wait 800', 'exposure 0.4', 'wait 800', shot('2-adjust'),
  'tool crop', 'straighten 6', 'wait 600', shot('3-crop'),
  'tool mask', 'mask radial', 'maskexp 1.2', 'wait 600', shot('4-mask'),
  'tool heal', 'drag 0.3,0.3,0.31,0.3', 'wait 600', shot('5-heal'),
  'sheet', 'wait 3500', shot('6-export'), 'key Escape',
  'photo 1', 'ready', 'pane info', 'wait 1200', shot('7-raw-info'), 'state', 'quit'].join('; ')
const r = spawnSync(exe, [...pre, '--open', demo, '--script', script],
  { encoding: 'utf8', timeout: 240_000, env: { ...process.env, LATENT_TEST: '1' } })
console.log(r.stdout, r.stderr)
const made = fs.readdirSync(shots)
console.log(`退出码 ${r.status}，截图 ${made.length} 张：${made.join(' ')}`)
process.exit(r.status === 0 && made.length === 7 ? 0 : 1)
