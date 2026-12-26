// 文件格式：EXIF、ICC、JPEG/PNG/TIFF/AVIF 的附加信息、BMP、.cube，以及导出和 RAW 的数值部分。
import test from 'node:test'
import assert from 'node:assert/strict'
import sharp from 'sharp'
import { memory } from '../../src/main/formats/bytes.ts'
import { boxes, colorBox, exifItem, tagAVIF, walk } from '../../src/main/formats/bmff.ts'
import { decodeBMP } from '../../src/main/formats/bmp.ts'
import { parseCube } from '../../src/main/formats/cube.ts'
import { Tiff, ascii, exifBlob, exportExif, long, num, rational, readExif, short, tag, text, undef, writeTIFF, type Exif } from '../../src/main/formats/exif.ts'
import { adobeProfile, buildICC, decodeSRGB, p3Profile, parseICC, srgbProfile } from '../../src/main/formats/icc.ts'
import { hasICC, jpegSize, orientJPEG, tagJPEG } from '../../src/main/formats/jpeg.ts'
import { acceptable, findPreview } from '../../src/main/formats/preview.ts'
import { encodeTIFF } from '../../src/main/formats/tiff.ts'
import { encode, exportSize } from '../../src/main/worker/encode.ts'
import { meanLuma, solveBaseGain, toP3, toSRGB8 } from '../../src/main/worker/pixels.ts'
import { infoRows, levelSize } from '../../src/main/worker/source.ts'
import { hasSubject } from '../../src/main/worker/subject.ts'
import { defaultExport, type ExportSettings, type PixelBuffer } from '../../src/shared/api.ts'
import { rawTone, type RawInfo } from '../../src/shared/color.ts'

const sample = (): Exif => ({
  image: new Map([[tag.make, ascii('佳能')], [tag.model, ascii('R5')], [tag.copyright, ascii('©李')]]),
  photo: new Map([[tag.exposureTime, rational(1 / 250)], [tag.fNumber, rational(2.8)], [tag.iso, short(200)], [tag.lensModel, ascii('50mm')], [tag.dateOriginal, ascii('2026:01:02 03:04:05')]]),
  gps: new Map([[1, ascii('N')], [2, rational(40, 54, 0)], [3, ascii('W')], [4, rational(73, 7, 0)]]),
})
const image = (channels: 3 | 4 = 3) => sharp({ create: { width: 40, height: 30, channels, background: { r: 200, g: 60, b: 90, alpha: 1 } } })

test('EXIF：写出再读回，大端也能读', () => {
  const e = readExif(memory(exifBlob(sample())))!
  assert.equal(text(e.image, tag.make), '佳能'); assert.equal(text(e.photo, tag.lensModel), '50mm')
  assert.ok(Math.abs(num(e.photo, tag.exposureTime)! - 1 / 250) < 1e-9); assert.equal(num(e.photo, tag.fNumber), 2.8); assert.equal(num(e.photo, tag.iso), 200)
  assert.deepEqual([...e.gps.keys()], [1, 2, 3, 4]); assert.equal(e.orientation, 1)

  const big = Buffer.alloc(8 + 2 + 24 + 4 + 8)              // MM：方向 = 6，曝光时间 = 1/8（直接写在第一个 IFD 里）
  big.write('MM\0*', 'latin1'); big.writeUInt32BE(8, 4); big.writeUInt16BE(2, 8)
  big.writeUInt16BE(tag.orientation, 10); big.writeUInt16BE(3, 12); big.writeUInt32BE(1, 14); big.writeUInt16BE(6, 18)
  big.writeUInt16BE(tag.exposureTime, 22); big.writeUInt16BE(5, 24); big.writeUInt32BE(1, 26); big.writeUInt32BE(38, 30)
  big.writeUInt32BE(1, 38); big.writeUInt32BE(8, 42)
  const b = readExif(memory(big))!
  assert.equal(b.orientation, 6); assert.equal(num(b.photo, tag.exposureTime), 0.125)
})

test('EXIF：导出时换掉方向、尺寸和软件名，丢掉不该带的', () => {
  const src = sample()
  src.image.set(tag.software, ascii('别的软件'))
  const blob = writeTIFF(new Map([...src.image, [tag.orientation, short(6)]]), [[tag.exifIFD, new Map([...src.photo, [tag.makerNote, undef(Buffer.alloc(5000, 7))], [0x9214, short(1, 2)]])], [tag.gpsIFD, src.gps]])
  const read = readExif(memory(blob))!
  assert.equal(read.orientation, 6); assert.ok(!read.photo.has(tag.makerNote) && !read.photo.has(0x9214))
  const out = readExif(memory(exifBlob(exportExif(read, 600, 400, true))))!
  assert.equal(out.orientation, 1); assert.equal(num(out.photo, tag.pixelX), 600); assert.equal(num(out.photo, tag.pixelY), 400); assert.equal(num(out.photo, tag.colorSpace), 1)
  const t = Tiff.open(memory(exifBlob(exportExif(read, 1, 1, false))))!, root = t.ifd(t.first).refs
  assert.equal(t.entry(root.get(tag.software))!.data.toString(), 'Latent\0'); assert.equal(text(out.image, tag.copyright), '©李')
})

test('EXIF：坏数据不会抛错或死循环', () => {
  const good = exifBlob(sample())
  for (let i = 0; i < 400; i++) {
    const b = Buffer.from(good.subarray(0, i % 7 ? good.length : i * good.length / 400))
    for (let k = 0; k < 4 && b.length; k++) b[(i * 7919 + k * 104729) % b.length] = (i * 31 + k * 17) & 255
    readExif(memory(b)); findPreview(memory(b))
  }
  assert.equal(readExif(memory(Buffer.from('hello'))), null)
})

test('ICC：自己生成的配置文件能被自己和 lcms 认出来', async () => {
  for (const [space, ref] of [['sRGB', srgbProfile], ['displayP3', p3Profile], ['adobeRGB', adobeProfile]] as const) {
    const icc = buildICC(space), p = parseICC(icc)!
    assert.equal(icc.readUInt32BE(0), icc.length); assert.equal(p.isSRGB, space === 'sRGB')
    p.convert!.toP3.forEach((v, i) => assert.ok(Math.abs(v - ref.convert!.toP3[i]) < 5e-4, `${space} 矩阵 ${i}`))
    for (const v of [0, 0.02, 0.3, 0.7, 1]) assert.ok(Math.abs(p.convert!.curves[1](v) - ref.convert!.curves[1](v)) < 1e-4)
    // sharp（lcms）把带这个配置文件的图转成 sRGB，与我们自己的转换对照
    const jpeg = tagJPEG(await image().jpeg({ quality: 100, chromaSubsampling: '4:4:4' }).toBuffer(), null, icc)
    const a = await sharp(jpeg).raw().toBuffer(), own = await sharp(jpeg, { ignoreIcc: true }).raw().toBuffer()
    const b = toSRGB8({ width: 40, height: 30, channels: 3, encoding: 'p3_16', data: toP3(own, 3, p) }, null)
    for (let c = 0; c < 3; c++) assert.ok(Math.abs(a[c] - b[c]) <= 1, `${space} ${[...a.subarray(0, 3)]} ≠ ${[...b.subarray(0, 3)]}`)
  }
  assert.equal(parseICC(Buffer.alloc(200)), null)
  assert.equal(decodeSRGB(1), 1)
})

test('转成 Display P3：P3 原值照搬，sRGB 纯色落在正确的位置', () => {
  const p3 = parseICC(buildICC('displayP3'))!, px = Uint8Array.from({ length: 768 }, (_, i) => i / 3)
  assert.deepEqual([...toP3(px, 3, p3)], [...px].map(v => v * 257))
  const red = toP3(Uint8Array.from([255, 0, 0, 255, 255, 255]), 3, srgbProfile)      // sRGB 红在 P3 里是 (0.9175, 0.2003, 0.1386)
  ;[0.9175, 0.2003, 0.1386, 1, 1, 1].forEach((v, i) => assert.ok(Math.abs(red[i] / 65535 - v) < 1e-3))
  const back = toSRGB8({ width: 1, height: 1, channels: 4, encoding: 'p3_16', data: Uint16Array.from([...red.subarray(0, 3), 32896]) }, null)
  assert.deepEqual([...back], [255, 0, 0, 128])
})

test('JPEG：插入和替换元数据，读尺寸', async () => {
  const jpeg = await image().jpeg().toBuffer()
  assert.deepEqual(jpegSize(memory(jpeg)), { width: 40, height: 30 })
  const tagged = tagJPEG(jpeg, exifBlob(sample()), buildICC('displayP3')), m = await sharp(tagged).metadata()
  assert.equal(m.icc!.length, buildICC('displayP3').length); assert.equal(text(readExif(memory(tagged))!.image, tag.model), 'R5'); assert.ok(hasICC(memory(tagged)) && !hasICC(memory(jpeg)))
  const turned = orientJPEG(tagged, memory(tagged), 6, null), t = await sharp(turned).metadata()
  assert.equal(t.orientation, 6); assert.ok(t.icc); assert.equal(text(readExif(memory(turned))!.image, tag.model), null)
  assert.deepEqual(await sharp(turned).raw().toBuffer(), await sharp(tagged).raw().toBuffer(), '像素数据没动')
})

test('TIFF：8 位和 16 位都能被 libtiff 原样读回', async () => {
  const w = 700, h = 1000
  for (const deep of [false, true]) {
    const px = new (deep ? Uint16Array : Uint8Array)(w * h * 3).map((_, i) => (i * 7919) % (deep ? 65536 : 256))
    const file = await encodeTIFF(px, w, h, buildICC('adobeRGB'), sample()), m = await sharp(file).metadata()
    assert.deepEqual([m.width, m.height, m.depth, m.icc!.length], [w, h, deep ? 'ushort' : 'uchar', buildICC('adobeRGB').length])
    const img = sharp(file, { ignoreIcc: true }), back = await (deep ? img.toColourspace('rgb16').raw({ depth: 'ushort' }) : img.raw()).toBuffer()
    assert.ok(back.equals(Buffer.from(px.buffer)))
    assert.equal(num(readExif(memory(file))!.gps, 2), 40)
  }
})

test('AVIF：补上色彩标记和 EXIF，图像不变', async () => {
  const plain = await image().avif({ quality: 90, effort: 0 }).toBuffer(), before = await sharp(plain).raw().toBuffer()
  for (const exif of [null, exifBlob(sample())]) {
    const file = tagAVIF(plain, memory(plain), 12, exif), b = memory(file)
    assert.equal([...walk(b, ['meta', 'iprp', 'ipco'])].filter(x => x.type === 'colr').length, 1); assert.equal(colorBox(b).primaries, 12)
    assert.ok([...boxes(b, 0, b.size)].at(-1)!.end === file.length)
    assert.deepEqual(exifItem(b), exif); assert.ok((await sharp(file, { ignoreIcc: true }).raw().toBuffer()).equals(before))
  }
})

test('导出：每种格式都带对配置文件和元数据，数值不变', async () => {
  const w = 60, h = 40, colors = [[128, 128, 128], [255, 0, 0], [0, 0, 255]]
  for (const format of ['jpeg', 'png', 'tiff', 'avif'] as const) for (const sixteenBit of [false, true]) for (const colorSpace of ['sRGB', 'displayP3'] as const) for (const scale of [1, 0.5]) {
    const deep = sixteenBit && (format === 'png' || format === 'tiff'), k = deep ? 257 : 1
    const px = new (deep ? Uint16Array : Uint8Array)(w * h * 3)
    for (let i = 0; i < w * h; i++) colors[Math.floor(i % w / 20)].forEach((v, c) => { px[i * 3 + c] = v * k })
    const settings: ExportSettings = { ...defaultExport, format, sixteenBit, colorSpace, scale }, name = `${format} ${sixteenBit} ${colorSpace} ${scale}`
    const file = await encode(px, { width: w, height: h, settings }, sample()), m = await sharp(file).metadata()
    assert.deepEqual([m.width, m.height], [w * scale, h * scale], name); assert.equal(m.depth, deep ? 'ushort' : 'uchar', name)
    if (format === 'avif') assert.equal(colorBox(memory(file)).primaries, colorSpace === 'sRGB' ? 1 : 12, name)
    else assert.equal(parseICC(Buffer.from(m.icc!))!.isSRGB, colorSpace === 'sRGB', name)
    const e = readExif(memory(file))!
    assert.equal(text(e.photo, tag.lensModel), '50mm', name); assert.equal(num(e.photo, tag.pixelX), w * scale, name); assert.ok(e.gps.size, name)
    const raw = await sharp(file, { ignoreIcc: true }).raw().toBuffer(), W = w * scale
    colors.forEach((c, i) => c.forEach((v, j) => assert.ok(Math.abs(raw[(h * scale / 2 * W + (i * 20 + 10) * scale) * 3 + j] - v) <= 3, `${name} 色块 ${i}`)))
    const clean = readExif(memory(await encode(px, { width: w, height: h, settings }, null)))
    assert.ok(!clean || (!clean.image.has(tag.make) && !clean.photo.size && !clean.gps.size), name + ' 不带元数据')
  }
  assert.deepEqual(exportSize(4001, 3001, 0.5), { width: 2001, height: 1501 }); assert.deepEqual(exportSize(10, 10, 0.9995), { width: 10, height: 10 })
})

test('导出：缩小在线性光下进行', async () => {
  const w = 64, px = new Uint8Array(w * w * 3).map((_, i) => ((Math.floor(i / 3) + Math.floor(i / 3 / w)) & 1) * 255)       // 黑白棋盘
  const file = await encode(px, { width: w, height: w, settings: { ...defaultExport, format: 'png', scale: 0.5 } }, null), v = (await sharp(file).raw().toBuffer())[(16 * 32 + 16) * 3]
  assert.ok(Math.abs(v - 188) <= 2, `一半亮度应编码成 188，得到 ${v}`)
})

test('BMP：各种位深，自上而下和自下而上', () => {
  const make = (bits: number, rows: number[][], palette: number[] = [], down = false) => {
    const head = Buffer.alloc(54), pal = Buffer.from(palette), body = Buffer.concat(rows.map(r => Buffer.concat([Buffer.from(r), Buffer.alloc(-r.length & 3)])))
    head.write('BM'); head.writeUInt32LE(54 + pal.length, 10); head.writeUInt32LE(40, 14); head.writeInt32LE(2, 18); head.writeInt32LE(down ? -2 : 2, 22)
    head.writeUInt16LE(bits, 28)
    return decodeBMP(Buffer.concat([head, pal, body]))
  }
  const want = [255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255]
  assert.deepEqual([...make(24, [[255, 0, 0, 255, 255, 255], [0, 0, 255, 0, 255, 0]])!.data], want)
  assert.deepEqual([...make(24, [[0, 0, 255, 0, 255, 0], [255, 0, 0, 255, 255, 255]], [], true)!.data], want)
  assert.deepEqual([...make(4, [[0x23], [0x01]], [0, 0, 255, 0, 0, 255, 0, 0, 255, 0, 0, 0, 255, 255, 255, 0])!.data], want)
  assert.deepEqual([...make(16, [[0x1f, 0, 0xff, 0x7f], [0, 0x7c, 0xe0, 0x03]])!.data], want)
  assert.equal(make(24, [[1]]), null)
})

test('.cube', () => {
  const lines = ['TITLE "x"', '# 注释', 'LUT_3D_SIZE 2', 'DOMAIN_MIN 0 0 0', '0 0 0', '1 0 0', '0 1 0', '1 1 0', '0 0 1', '1 0 1', '0 1 1', '1 1 .5']
  const c = parseCube(Buffer.from(lines.join('\r\n')))!
  assert.equal(c.size, 2); assert.equal(c.rgb.length, 24); assert.deepEqual([...c.rgb.subarray(3, 6)], [1, 0, 0]); assert.equal(c.rgb[23], 0.5)
  assert.equal(parseCube(Buffer.from(lines.slice(0, -1).join('\n'))), null); assert.equal(parseCube(Buffer.from('不是 LUT')), null)
})

test('RAW 预览：从文件头里挑最大的 JPEG，太小或比例不对的不要', async () => {
  const jpeg = await image().jpeg().toBuffer(), small = await image().resize(20, 15).jpeg().toBuffer()
  const build = (a: number, b: number) => writeTIFF(new Map([[0x100, long(400)], [0x101, long(300)], [tag.orientation, short(8)], [0x201, long(a)], [0x202, long(small.length)]]),
    [[0x14a, new Map([[0x103, short(6)], [0x111, long(b)], [0x117, long(jpeg.length)]])]])
  const head = build(0, 0).length, file = Buffer.concat([build(head, head + small.length), small, jpeg]), p = findPreview(memory(file))!
  assert.deepEqual([p.width, p.height, p.orientation, p.at], [40, 30, 8, head + small.length]); assert.deepEqual(p.full, { width: 400, height: 300 })
  assert.ok(acceptable(p, p.full, 40)); assert.ok(!acceptable(p, p.full, 41)); assert.ok(!acceptable(p, { width: 300, height: 200 }, 10)); assert.ok(acceptable(p, null, 10))
})

test('RAW：baseGain 让平均亮度与预览一致', () => {
  const w = 300, h = 200, data = new Uint16Array(w * h * 3).map((_, i) => 200 + (Math.floor(i / 3) * 37) % 20000)
  const px: PixelBuffer = { width: w, height: h, channels: 3, encoding: 'camera16', data }, base = { camToSRGB: [1, 0, 0, 0, 1, 0, 0, 0, 1], whiteLevel: 0.6 }
  const develop = (baseGain: number) => toSRGB8(px, { ...base, baseGain } as RawInfo)
  for (const gain of [0.7, 1, 1.6, 3]) {
    const found = solveBaseGain(px, base, meanLuma(develop(gain), 3))
    assert.ok(Math.abs(found / gain - 1) < 0.03, `${gain} → ${found}`)
  }
  assert.ok(Math.abs(solveBaseGain(px, base, 0) - 0.5) < 1e-3); assert.ok(Math.abs(solveBaseGain(px, base, 1) - 8) < 0.01, '夹在 0.5...8 之间')
  const one = develop(1.6), i = 3 * 777, x = data[i] / 65535 / 0.6 * 1.6, y = rawTone(x, { boost: 1, boostShadow: 1, edr: 0 }, 1.6)
  assert.ok(Math.abs(one[i] - 255 * (y <= 0.0031308 ? y * 12.92 : 1.055 * y ** (1 / 2.4) - 0.055)) <= 1, '查表显影与公式一致')
})

test('尺寸、信息面板、主体判断', () => {
  assert.deepEqual(levelSize(6000, 4000, 'proxy'), { width: 3072, height: 2048 }); assert.deepEqual(levelSize(3000, 2000, 'proxy'), { width: 3000, height: 2000 })
  assert.deepEqual(levelSize(4000, 6001, 'thumb'), { width: 512, height: 768 }); assert.deepEqual(levelSize(10000, 3, 'thumb'), { width: 768, height: 1 })
  const rows = infoRows({ name: 'a.jpg', type: 'JPG', width: 6000, height: 4000, fileSize: 12_345_678 }, { make: 'Canon', model: 'R5', focal: 35, aperture: 2, exposure: 1 / 250, iso: 200, depth: 8 })
  assert.deepEqual(rows, [['文件', 'a.jpg'], ['类型', 'JPG'], ['尺寸', '6000 × 4000（24.0 MP）'], ['大小', '12.3 MB'], ['相机', 'Canon R5'], ['焦距', '35 mm'], ['光圈', 'f/2.0'], ['快门', '1/250 s'], ['ISO', '200'], ['位深', '8 位']])
  const size = (n: number) => infoRows({ name: '', type: '', width: 1, height: 1, fileSize: n }, { exposure: 2 })
  for (const [n, s] of [[999, '999 字节'], [1500, '2 KB'], [999_499, '999 KB'], [999_500, '1 MB'], [1_049_000, '1 MB'], [99_960_000, '100 MB'], [999_950_000, '1 GB'], [1_234_567_890, '1.23 GB']] as const) assert.equal(size(n)[3][1], s)
  assert.equal(size(1)[4][1], '2.0 s')
  const p = (sure: number, vague: number) => Array.from({ length: 1000 }, (_, i) => i < sure ? 0.95 : i < sure + vague ? 0.5 : 0.01)
  assert.ok(hasSubject(p(200, 50))); assert.ok(!hasSubject(p(0, 300))); assert.ok(!hasSubject(p(3, 0))); assert.ok(!hasSubject(p(990, 5))); assert.ok(!hasSubject(p(50, 400)))
})
