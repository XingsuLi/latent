// 把一个目录里的 PNG 拼成一张带文件名的总览图：node test/sheet.mjs <目录> <输出.jpg> [列数]
import fs from 'node:fs'
import path from 'node:path'
import sharp from 'sharp'
const [, , dir, out, cols = '5'] = process.argv
const names = fs.readdirSync(dir).filter(f => /\.(png|jpg)$/.test(f)).sort(), C = +cols, W = 380, H = 280
const tiles = await Promise.all(names.map(async (f, i) => ([
  { input: await sharp(path.join(dir, f)).resize(W - 8, H - 28, { fit: 'inside' }).toBuffer(), left: (i % C) * W + 4, top: Math.floor(i / C) * H + 24 },
  { input: Buffer.from(`<svg width="${W}" height="22"><text x="4" y="16" fill="#fff" font-size="14" font-family="sans-serif">${f}</text></svg>`), left: (i % C) * W, top: Math.floor(i / C) * H },
])))
await sharp({ create: { width: C * W, height: Math.ceil(names.length / C) * H, channels: 3, background: '#181818' } })
  .composite(tiles.flat()).jpeg({ quality: 85 }).toFile(out)
