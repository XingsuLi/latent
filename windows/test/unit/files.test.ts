// 路径规则、存档和移动文件。Windows 的规则用 path.win32 在任何系统上都能测。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { byName, exportName, fnv1a, folderName, hasIllegal, isHidden, isPhoto, isRaw, normalizePath, parseArgs, pathKey } from '../../src/main/paths.ts'
import { restoreBounds } from '../../src/main/bounds.ts'
import { classify, createFolder, listFolder, movePhoto } from '../../src/main/library.ts'
import { checkDestination } from '../../src/main/exporter.ts'
import { describe } from '../../src/main/errors.ts'
import { EditStore, SettingsStore, ThumbCache, moveFile, packDocument, parseDocument, writeAtomic } from '../../src/main/store.ts'
import { defaults, same, type EditDocument } from '../../src/shared/params.ts'

const win = path.win32 as typeof path.posix
const temp = (t: { after(f: () => void): void }) => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'latent-')))
  t.after(() => fs.rmSync(d, { recursive: true, force: true }))
  return d
}
const document = (exposure: number): EditDocument => {
  const params = defaults.params()
  params.light.exposure = exposure
  return { history: [{ id: 'a', label: '打开', params: defaults.params() }, { id: 'b', label: '曝光', params }], historyIndex: 1 }
}

test('fnv1a：与 64 位整数的定义一致', () => {
  const reference = (s: string) => {
    let h = 14695981039346656037n
    for (const b of Buffer.from(s)) h = ((h ^ BigInt(b)) * 1099511628211n) & 0xffffffffffffffffn
    return h.toString(16).padStart(16, '0')
  }
  for (const s of ['', 'a', 'foobar', 'C:\\Users\\李\\图片\\IMG_0001.CR3', '\u00ff\u0000x'.repeat(50)]) assert.equal(fnv1a(s), reference(s))
  assert.equal(fnv1a('foobar'), '85944171f73967e8')
  assert.equal(fnv1a('bar', fnv1a('foo')), fnv1a('foobar'), '可以接着算')
})

test('路径：统一写法', () => {
  const n = (p: string) => normalizePath(p, win)
  assert.equal(n('c:\\Photos\\'), 'C:\\Photos')
  assert.equal(n('c:/Photos/a/../b.jpg'), 'C:\\Photos\\b.jpg')
  assert.equal(n('d:'), 'D:\\'); assert.equal(n('d:\\'), 'D:\\')
  assert.equal(n('\\\\nas\\share\\x\\'), '\\\\nas\\share\\x')
  assert.equal(n('\\\\?\\C:\\long\\a.jpg'), 'C:\\long\\a.jpg')
  assert.equal(n('\\\\?\\UNC\\nas\\share\\a.jpg'), '\\\\nas\\share\\a.jpg')
  assert.equal(normalizePath('/a/b/', path.posix), '/a/b')
  assert.equal(pathKey('c:\\Photos\\IMG.JPG', win), pathKey('C:/photos/img.jpg', win))
  assert.notEqual(pathKey('/a/IMG.JPG', path.posix), pathKey('/a/img.jpg', path.posix))
})

test('文件名：类型、排序、隐藏项、导出名、文件夹名', () => {
  assert.ok(isPhoto('C:\\a\\B.JPG') && isPhoto('x.heic') && isPhoto('x.Cr3') && !isPhoto('a.txt') && !isPhoto('jpg'))
  assert.ok(isRaw('x.ARW') && !isRaw('x.jpg'))
  const sorted = ['图10', 'b', 'IMG_10.jpg', 'img_9.jpg', '图9', 'A', 'IMG_1.jpg', '啊', 'IMG 中', 'IMG z'].map(name => ({ name })).sort(byName).map(x => x.name)
  assert.deepEqual(sorted, ['A', 'b', 'IMG z', 'IMG 中', 'IMG_1.jpg', 'img_9.jpg', 'IMG_10.jpg', '啊', '图9', '图10'])
  for (const h of ['.git', 'desktop.ini', 'Thumbs.db', '$RECYCLE.BIN', 'System Volume Information']) assert.ok(isHidden(h), h)
  assert.ok(!isHidden('$x') && !isHidden('photo.jpg'))
  assert.equal(exportName('C:\\p\\a.b.CR2', '-edited', 'jpg', 1, win), 'a.b-edited.jpg')
  assert.equal(exportName('C:\\p\\a.CR2', '', 'jpg', 3, win), 'a-3.jpg')
  assert.ok(hasIllegal('a/b') && hasIllegal('a:b') && hasIllegal('x"') && !hasIllegal('-修图 1'))
  assert.equal(folderName('  旅行/2026: 春 '), '旅行-2026- 春')
  assert.equal(folderName('尾点...'), '尾点')
  for (const bad of ['', '  ', '...', 'CON', 'nul.txt', 'com1', 'LPT9']) assert.equal(folderName(bad), null, bad)
  assert.equal(folderName('console'), 'console')
})

test('命令行', () => {
  assert.deepEqual(parseArgs(['C:\\a.jpg', '--flag', 'b.jpg', '--open', 'd:\\x\\'], 'C:\\cwd', win), { open: ['C:\\a.jpg', 'C:\\cwd\\b.jpg', 'D:\\x'], script: null, render: null })
  assert.deepEqual(parseArgs(['--script', 'tool crop; zoom 100'], 'C:\\', win).script, 'tool crop; zoom 100')
  assert.deepEqual(parseArgs(['--render', 'in.jpg', 'out.png', 'curves'], 'C:\\w', win).render, { input: 'C:\\w\\in.jpg', output: 'C:\\w\\out.png', test: 'curves' })
  assert.deepEqual(parseArgs(['--open'], 'C:\\', win).open, [])
})

test('窗口位置：显示器变了也要看得见', () => {
  const main = { x: 0, y: 0, width: 1920, height: 1040 }, second = { x: 1920, y: 0, width: 2560, height: 1400 }
  const saved = { bounds: { x: 2000, y: 100, width: 2000, height: 1200 }, maximized: false }
  assert.deepEqual(restoreBounds(null, [main]), { width: 1440, height: 900 })
  assert.deepEqual(restoreBounds(saved, [main, second]), saved.bounds)
  assert.deepEqual(restoreBounds(saved, [main]), { width: 1920, height: 1040 }, '第二块屏幕拔掉了')
  assert.deepEqual(restoreBounds({ bounds: { x: 100, y: -500, width: 1200, height: 800 }, maximized: false }, [main]), { width: 1200, height: 800 }, '标题栏在屏幕外')
  assert.deepEqual(restoreBounds(null, [{ x: 0, y: 0, width: 1280, height: 680 }]), { width: 1280, height: 680 })
})

test('设置：修补缺失和不合法的值，写入后能读回', async t => {
  const dir = temp(t)
  fs.writeFileSync(path.join(dir, 'settings.json'), '{"roots":["/a",3],"thumbSize":5000,"sections":{"光线":false,"x":1}}')
  const s = new SettingsStore(dir)
  assert.deepEqual(s.get().roots, ['/a']); assert.equal(s.get().thumbSize, 320); assert.deepEqual(s.get().sections, { 光线: false })
  void s.set({ waveform: true }); void s.set({ thumbSize: 150 })
  await s.flush()
  const again = new SettingsStore(dir).get()
  assert.equal(again.waveform, true); assert.equal(again.thumbSize, 150)
  fs.writeFileSync(path.join(dir, 'settings.json'), '{坏')
  assert.deepEqual(new SettingsStore(dir).get().roots, [])
})

test('编辑记录：存取、损坏时报错、连续保存以最后一次为准', async t => {
  const store = new EditStore(temp(t)), photo = '/p/a.jpg'
  assert.equal(await store.load(photo), null)
  await Promise.all([1, 2, 3].map(n => store.save(photo, document(n))))
  const back = await store.load(photo)
  assert.equal(back!.history[1].params.light.exposure, 3); assert.equal(back!.historyIndex, 1)
  const [name] = await store.all()
  assert.equal(name, EditStore.id(photo)); assert.equal((await store.all()).size, 1, '没有留下临时文件')
  const file = path.join((store as any).dir, name)
  for (const bad of ['', '{', '{"history":[],"historyIndex":0}', JSON.stringify({ ...document(1), historyIndex: 9 })]) {
    fs.writeFileSync(file, bad)
    await assert.rejects(store.load(photo), /已损坏/)
    assert.equal(fs.readFileSync(file, 'utf8'), bad, '损坏的文件原样留着')
  }
  assert.throws(() => store.save(photo, { history: [], historyIndex: 0 }), /已损坏/)
})

test('移动照片：记录跟着走，失败时两边都不丢', async t => {
  const dir = temp(t), store = new EditStore(path.join(dir, 'data')), at = (...p: string[]) => path.join(dir, ...p)
  for (const d of ['a', 'b']) fs.mkdirSync(at(d))
  fs.writeFileSync(at('a', 'x.jpg'), 'X'); await store.save(at('a', 'x.jpg'), document(2))
  assert.equal(await movePhoto(at('a', 'x.jpg'), at('b'), store), at('b', 'x.jpg'))
  assert.equal(fs.readFileSync(at('b', 'x.jpg'), 'utf8'), 'X'); assert.ok(!fs.existsSync(at('a', 'x.jpg')))
  assert.equal((await store.load(at('b', 'x.jpg')))!.history[1].params.light.exposure, 2); assert.equal(await store.load(at('a', 'x.jpg')), null)

  fs.writeFileSync(at('a', 'x.jpg'), 'NEW')
  await assert.rejects(movePhoto(at('a', 'x.jpg'), at('b'), store), /已有同名文件/)
  assert.equal(fs.readFileSync(at('a', 'x.jpg'), 'utf8'), 'NEW'); assert.equal(fs.readFileSync(at('b', 'x.jpg'), 'utf8'), 'X')

  fs.rmSync(at('b', 'x.jpg'))            // 照片没了但记录还在：不能把别人的记录盖掉
  await assert.rejects(movePhoto(at('a', 'x.jpg'), at('b'), store), /编辑记录/)
  assert.ok(fs.existsSync(at('a', 'x.jpg')) && !fs.existsSync(at('b', 'x.jpg')))

  fs.writeFileSync(at('a', 'y.jpg'), 'Y'); await store.save(at('a', 'y.jpg'), document(1))
  await assert.rejects(movePhoto(at('a', 'y.jpg'), at('没有'), store))
  assert.ok(fs.existsSync(at('a', 'y.jpg'))); assert.ok(await store.load(at('a', 'y.jpg'))); assert.equal(await store.load(at('没有', 'y.jpg')), null)
  assert.equal(await movePhoto(at('a', 'y.jpg'), at('a'), store), at('a', 'y.jpg'), '原地不动')
})

test('移动文件：不覆盖、不留残余', async t => {
  const dir = temp(t), at = (p: string) => path.join(dir, p)
  fs.writeFileSync(at('a'), 'A'); fs.writeFileSync(at('b'), 'B')
  await assert.rejects(moveFile(at('a'), at('b')), { code: 'EEXIST' })
  assert.equal(fs.readFileSync(at('b'), 'utf8'), 'B')
  await assert.rejects(moveFile(at('missing'), at('c')), { code: 'ENOENT' })
  assert.deepEqual(fs.readdirSync(dir).sort(), ['a', 'b'])
  await writeAtomic(at('b'), 'B2'); assert.equal(fs.readFileSync(at('b'), 'utf8'), 'B2')
  fs.mkdirSync(at('d'))
  await assert.rejects(writeAtomic(at('d'), 'x')); assert.deepEqual(fs.readdirSync(dir).sort(), ['a', 'b', 'd'])
})

test('列文件夹：自然排序、跳过隐藏项、标出编辑过的', async t => {
  const dir = temp(t), store = new EditStore(path.join(dir, '.data')), at = (p: string) => path.join(dir, p)
  for (const n of ['IMG_10.jpg', 'IMG_9.JPG', '.x.jpg', 'desktop.ini', 'n.txt', 'r.nef']) fs.writeFileSync(at(n), 'x')
  for (const n of ['文件夹 2', '文件夹 10', '$RECYCLE.BIN']) fs.mkdirSync(at(n))
  await store.save(at('r.nef'), document(1))
  const l = (await listFolder(dir + path.sep, store))!
  assert.deepEqual(l.photos.map(p => p.name), ['IMG_9.JPG', 'IMG_10.jpg', 'r.nef']); assert.deepEqual(l.photos.map(p => p.edited), [false, false, true])
  assert.deepEqual(l.folders.map(p => p.name), ['文件夹 2', '文件夹 10'])
  assert.equal(await listFolder(at('没有'), store), null)
  assert.deepEqual((await classify([dir + path.sep, at('r.nef'), at('n.txt'), at('没有.jpg')])).map(c => c.kind), ['folder', 'photo', 'other', 'other'])
  await createFolder(dir, '新的'); await assert.rejects(createFolder(dir, '新的'), /已有名为/)
})

test('导出目标不能是原图', async t => {
  const dir = temp(t), at = (p: string) => path.join(dir, p)
  fs.writeFileSync(at('a.jpg'), 'A'); fs.writeFileSync(at('b.jpg'), 'B'); fs.linkSync(at('a.jpg'), at('hard.jpg'))
  await assert.rejects(checkDestination(at('a.jpg'), at('a.jpg')), /保留原图/)
  await assert.rejects(checkDestination(at('a.jpg'), at('hard.jpg')), /保留原图/)
  await checkDestination(at('a.jpg'), at('b.jpg')); await checkDestination(at('a.jpg'), at('new.jpg'))
})

test('缩略图缓存：校验值随文件和参数变化，超限时先删最旧的', async t => {
  const dir = temp(t), cache = new ThumbCache(dir), stat = { size: 10, mtimeMs: 5 }, p = defaults.params()
  const a = ThumbCache.stamp('/a.jpg', stat, null), b = ThumbCache.stamp('/a.jpg', stat, p)
  assert.ok(!a.equals(b)); assert.ok(!a.equals(ThumbCache.stamp('/a.jpg', { ...stat, mtimeMs: 6 }, null)))
  const { light, ...rest } = p
  assert.ok(b.equals(ThumbCache.stamp('/a.jpg', stat, { ...rest, light })), '与键的顺序无关')
  const q = { ...p, raw: { ...p.raw, boost: 0.5 } }
  assert.ok(b.equals(ThumbCache.stamp('/a.jpg', stat, q)), 'RAW 参数不影响位图'); assert.ok(!ThumbCache.stamp('/a.nef', stat, p).equals(ThumbCache.stamp('/a.nef', stat, q)))
  await cache.save('/a.jpg', a, Buffer.from('picture'))
  assert.equal((await cache.load('/a.jpg', a))!.toString(), 'picture'); assert.equal(await cache.load('/a.jpg', b), null); assert.equal(cache.latest('/a.jpg')!.toString(), 'picture')
  for (const [i, n] of ['/1', '/2', '/3'].entries()) {
    await cache.save(n, a, Buffer.alloc(100))
    fs.utimesSync((cache as any).file(n), 1000 + i, 1000 + i)
  }
  await cache.prune(130)
  assert.equal(await cache.load('/1', a), null); assert.equal(await cache.load('/2', a), null); assert.ok(await cache.load('/3', a))
})

test('错误说明', () => {
  assert.equal(describe(Object.assign(new Error('ENOSPC: no space'), { code: 'ENOSPC' })), '磁盘空间不足')
  assert.match(describe(new Error('boom')), /意外的错误（boom）/)
})

test('编辑记录：相同的笔触只存一份，读回后内容一致，旧格式也能读', () => {
  const stroke = { ...defaults.stroke(), points: Array.from({ length: 50 }, (_, i) => ({ x: i / 50, y: 0.5 })) }
  const mask = { ...defaults.mask('brush', '画笔 1'), strokes: [stroke] }
  const step = (n: number) => ({ id: String(n), label: '画笔', params: { ...defaults.params(), masks: [{ ...mask, strokes: Array.from({ length: n }, () => stroke) }] } })
  const doc = { history: [step(1), step(2), step(40)], historyIndex: 2 }
  const packed = packDocument(doc), back = parseDocument(JSON.parse(packed))
  assert.ok(same(back, doc))
  assert.ok(packed.length < JSON.stringify(doc).length / 5)
  assert.equal(back.history[0].params.masks[0].strokes[0], back.history[2].params.masks[0].strokes[39], '各步共享同一个笔触对象')
  assert.ok(same(parseDocument(JSON.parse(JSON.stringify(doc))), doc), '没有 strokes 表的旧格式')
})

test('移动照片：对方其实已经移好、只是应答丢了时，不删除唯一的一份', async t => {
  const dir = temp(t), a = path.join(dir, 'a.jpg'), b = path.join(dir, 'b.jpg'), rename = fs.promises.rename
  fs.writeFileSync(a, 'photo')
  t.mock.method(fs.promises, 'rename', async (x: string, y: string) => { await rename(x, y); throw Object.assign(new Error('lost'), { code: 'UNKNOWN' }) })
  await moveFile(a, b)
  assert.equal(fs.readFileSync(b, 'utf8'), 'photo')
})

test('移动照片：退出前的 flush 会等移动做完', async t => {
  const dir = temp(t), store = new EditStore(dir), a = path.join(dir, 'a.jpg'), b = path.join(dir, 'b.jpg')
  fs.writeFileSync(a, 'photo')
  await store.save(a, document(1))
  void store.movePhoto(a, b)
  await store.flush()
  assert.ok(fs.existsSync(b) && !fs.existsSync(a))
  assert.equal((await store.load(b))?.history.length, 2)
  assert.equal(await store.load(a), null)
})

test('窗口大小：屏幕比最小尺寸还小时，不超出屏幕', () => {
  const area = { x: 0, y: 0, width: 1097, height: 569 }
  assert.deepEqual(restoreBounds(null, [area]), { width: 1097, height: 569 })
})
