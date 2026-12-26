// 存盘：设置、每张照片的编辑记录、缩略图缓存。照片文件夹里不写任何东西。
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { defaultSettings, type Settings } from '../shared/api.ts'
import { defaults, normalize, type EditDocument, type EditParameters } from '../shared/params.ts'
import { UserError } from './errors.ts'
import { fnv1a, isRaw, pathKey } from './paths.ts'

const fsp = fs.promises
const code = (e: unknown) => (e as NodeJS.ErrnoException)?.code ?? ''
export const exists = (p: string) => fsp.lstat(p).then(() => true, () => false)

/** Windows 上杀毒软件和索引服务会短暂占住刚写好的文件，改名、删除时要多试几次 */
export async function retry<T>(f: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try { return await f() } catch (e) {
      if (i >= 8 || !/^(EPERM|EBUSY|EACCES)$/.test(code(e))) throw e
      await new Promise(r => setTimeout(r, 10 * 2 ** i))      // 总共约 2.5 秒
    }
  }
}

/** 先写临时文件再改名：断电、崩溃或磁盘满的时候，原来的内容都还在 */
export async function writeAtomic(file: string, data: string | Uint8Array, flush = true): Promise<void> {
  const temp = `${file}.${randomUUID()}.tmp`
  try {
    await fsp.writeFile(temp, data, { flag: 'wx', flush })
    await retry(() => fsp.rename(temp, file))
  } catch (e) { await fsp.rm(temp, { force: true }).catch(() => {}); throw e }
}

/**
 * 移动文件，可以跨磁盘，但绝不覆盖已有的文件（目标存在时抛 EEXIST）。失败时原文件一定还在，也不会留下半个新文件。
 * 系统的改名操作会直接盖掉目标，所以先用"独占创建"的空文件占住名字，再改名盖掉它；这个办法在存储卡的 exFAT 上也管用。
 */
export async function moveFile(from: string, to: string): Promise<void> {
  await (await fsp.open(to, 'wx')).close()
  const temp = path.join(path.dirname(to), `.latent-${randomUUID()}.tmp`)
  try {
    try { return await retry(() => fsp.rename(from, to)) } catch (e) { if (code(e) !== 'EXDEV') throw e }
    const before = await fsp.stat(from)
    await fsp.copyFile(from, temp, fs.constants.COPYFILE_EXCL)
    const h = await fsp.open(temp, 'r+')
    try {
      if ((await h.stat()).size !== before.size) throw Object.assign(new Error('copy'), { code: 'EIO' })
      await h.utimes(before.atime, before.mtime)
      await h.sync()
    } finally { await h.close() }
    await retry(() => fsp.rename(temp, to))
    await retry(() => fsp.unlink(from))
  } catch (e) {
    await fsp.rm(temp, { force: true }).catch(() => {})
    await fsp.rm(to, { force: true }).catch(() => {})
    throw e
  }
}

// ---------- 设置 ----------

export class SettingsStore {
  private readonly file: string
  private value: Settings
  private writing: Promise<void> = Promise.resolve()
  constructor(dir: string) {
    this.file = path.join(dir, 'settings.json')
    this.value = readSettings(this.file)
  }
  get(): Settings { return this.value }
  set(patch: Partial<Settings>): Promise<void> {
    this.value = cleanSettings({ ...this.value, ...patch })
    // 排队写，保证最后一次的内容最后落盘；中间的几次会读到同一个最新值
    return this.writing = this.writing.catch(() => {}).then(() => writeAtomic(this.file, JSON.stringify(this.value, null, 1)))
  }
  flush(): Promise<void> { return this.writing.catch(() => {}) }
}
/** 设置坏了不影响照片，恢复默认即可 */
function readSettings(file: string): Settings {
  try { return cleanSettings(JSON.parse(fs.readFileSync(file, 'utf8'))) } catch { return cleanSettings({}) }
}
function cleanSettings(v: any): Settings {
  const d = defaultSettings, strings = (a: unknown) => Array.isArray(a) ? a.filter(x => typeof x === 'string') : []
  return {
    roots: strings(v?.roots),
    currentFolder: typeof v?.currentFolder === 'string' ? v.currentFolder : null,
    thumbSize: Number.isFinite(v?.thumbSize) ? Math.min(Math.max(v.thumbSize, 110), 320) : d.thumbSize,
    sidebarVisible: typeof v?.sidebarVisible === 'boolean' ? v.sidebarVisible : d.sidebarVisible,
    waveform: typeof v?.waveform === 'boolean' ? v.waveform : d.waveform,
    sections: Object.fromEntries(Object.entries(v?.sections && typeof v.sections === 'object' ? v.sections : {}).filter((e): e is [string, boolean] => typeof e[1] === 'boolean')),
  }
}

// ---------- 编辑记录 ----------

/** 每张照片一个 JSON 旁注文件，文件名是路径的哈希 */
export class EditStore {
  private readonly dir: string
  private readonly queue = new Map<string, Promise<void>>()
  constructor(dir: string) {
    this.dir = path.join(dir, 'Edits')
    fs.mkdirSync(this.dir, { recursive: true })
  }
  static id(photo: string): string { return fnv1a(pathKey(photo)) + '.json' }
  private file(photo: string) { return path.join(this.dir, EditStore.id(photo)) }

  /** 所有编辑记录的文件名。列文件夹时查这个集合，不用逐张照片去问磁盘 */
  async all(): Promise<Set<string>> { return new Set(await fsp.readdir(this.dir).catch(() => [])) }

  async load(photo: string): Promise<EditDocument | null> {
    await this.queue.get(this.file(photo))?.catch(() => {})
    let raw: string
    try { raw = await fsp.readFile(this.file(photo), 'utf8') } catch (e) { if (code(e) === 'ENOENT') return null; throw e }
    return parseDocument(raw)
  }

  save(photo: string, doc: EditDocument): Promise<void> {
    const file = this.file(photo), data = JSON.stringify(parseDocument(doc))
    const job = (this.queue.get(file) ?? Promise.resolve()).catch(() => {}).then(() => writeAtomic(file, data))
    this.queue.set(file, job)
    const done = () => { if (this.queue.get(file) === job) this.queue.delete(file) }
    job.then(done, done)
    return job
  }

  /** 移动照片，编辑记录跟着走。顺序保证了无论在哪一步失败，照片和记录都还在原处。 */
  async movePhoto(from: string, to: string): Promise<void> {
    await this.queue.get(this.file(from))?.catch(() => {})
    const a = this.file(from), b = this.file(to), edited = await exists(a)
    if (edited && a !== b) {
      try { await fsp.copyFile(a, b, fs.constants.COPYFILE_EXCL) } catch (e) {
        if (code(e) !== 'EEXIST') throw e
        throw new UserError('目标位置还留有一份同名照片的编辑记录')
      }
    } else if (!edited && await exists(b)) throw new UserError('目标位置还留有一份同名照片的编辑记录')
    try { await moveFile(from, to) } catch (e) { if (edited && a !== b) await fsp.rm(b, { force: true }); throw e }
    if (edited && a !== b) await fsp.rm(a, { force: true }).catch(() => {})
  }
  /** 等所有还没写完的记录落盘 */
  async flush(): Promise<void> { await Promise.allSettled(this.queue.values()) }
}

/** 损坏的记录必须报错，不能当作没有编辑过：那样用户一改动，原来的记录就被盖掉了 */
export function parseDocument(input: unknown): EditDocument {
  let d: any = input
  if (typeof input === 'string') try { d = JSON.parse(input) } catch { d = null }
  if (!Array.isArray(d?.history) || !Number.isInteger(d.historyIndex) || !d.history[d.historyIndex] || !d.history.every((h: any) => h?.params && typeof h.params === 'object')) {
    throw new UserError('编辑记录文件已损坏')
  }
  return {
    history: d.history.map((h: any) => ({ id: typeof h.id === 'string' ? h.id : randomUUID(), label: String(h.label ?? '调整'), params: normalize(h.params) })),
    historyIndex: d.historyIndex,
  }
}

// ---------- 缩略图缓存 ----------

/** 每张照片一个文件：8 字节校验值 + 图片数据。照片或编辑参数变了，校验值就对不上，旧文件会被直接覆盖。可以随时整个删掉。 */
export class ThumbCache {
  private readonly dir: string
  constructor(dir: string) {
    this.dir = path.join(dir, 'Thumbs')
    fs.mkdirSync(this.dir, { recursive: true })
  }
  private file(photo: string) { return path.join(this.dir, fnv1a(pathKey(photo)) + '.thumb') }

  /** 由文件大小、修改时间和编辑参数算出的校验值 */
  static stamp(photo: string, stat: { size: number; mtimeMs: number }, params: EditParameters | null): Buffer {
    let h = fnv1a(`v1|${stat.size}|${stat.mtimeMs}`)
    if (params) {
      const p = normalize(params)             // 顺带把键的顺序固定下来
      if (!isRaw(photo)) p.raw = defaults.raw()       // 这些参数对位图不起作用
      h = fnv1a(JSON.stringify(p), h)
    }
    return Buffer.from(h, 'hex')
  }
  private static match(d: Buffer, stamp: Buffer) { return d.length > 8 && d.subarray(0, 8).equals(stamp) ? d.subarray(8) : null }

  async load(photo: string, stamp: Buffer): Promise<Buffer | null> {
    return ThumbCache.match(await fsp.readFile(this.file(photo)).catch(() => Buffer.alloc(0)), stamp)
  }
  /** 拖拽图标用：必须在事件里同步给出，新旧都行 */
  latest(photo: string): Buffer | null { try { return fs.readFileSync(this.file(photo)).subarray(8) } catch { return null } }
  async save(photo: string, stamp: Buffer, image: Uint8Array): Promise<void> { await writeAtomic(this.file(photo), Buffer.concat([stamp, image]), false) }

  /** 超过上限时从最旧的开始删 */
  async prune(limit = 300 << 20): Promise<void> {
    const files: { file: string; size: number; time: number }[] = []
    for (const name of await fsp.readdir(this.dir).catch(() => [])) {
      const file = path.join(this.dir, name), s = await fsp.stat(file).catch(() => null)
      if (s?.isFile()) files.push({ file, size: s.size, time: s.mtimeMs })
    }
    let total = files.reduce((n, f) => n + f.size, 0)
    for (const f of files.sort((a, b) => a.time - b.time)) {
      if (total <= limit) return
      if (await fsp.rm(f.file).then(() => true, () => false)) total -= f.size
    }
  }
}
