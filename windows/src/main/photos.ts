// 照片的打开、取像素和缩略图：把界面的请求变成线程池的任务，并记住刚打开的几张。
import fs from 'node:fs'
import type { Level, PhotoInfo, PixelBuffer } from '../shared/api.ts'
import type { EditParameters } from '../shared/params.ts'
import { isRaw, normalizePath } from './paths.ts'
import { priority, type Pool } from './pool.ts'
import { ThumbCache, type EditStore } from './store.ts'

const fsp = fs.promises
const stampOf = (s: { size: number; mtimeMs: number }) => `${s.size}|${s.mtimeMs}`

interface Opened { stamp: string; info: Promise<PhotoInfo>; ready: { level: Level; pixels: PixelBuffer } | null }

export class Photos {
  private readonly opened = new Map<string, Opened>()      // 最近用过的在最后
  private readonly pool: Pool
  private readonly edits: EditStore
  private readonly thumbs: ThumbCache
  constructor(pool: Pool, edits: EditStore, thumbs: ThumbCache) { this.pool = pool; this.edits = edits; this.thumbs = thumbs }

  async open(path: string): Promise<PhotoInfo> {
    const file = normalizePath(path), stamp = stampOf(await fsp.stat(file)), old = this.opened.get(file)
    this.opened.delete(file)
    if (old?.stamp === stamp) { this.opened.set(file, old); return old.info }        // 文件没换过；同一张正在打开时共用那一次的结果
    const entry: Opened = { stamp, ready: null, info: this.pool.run('open', [file, stamp], { level: priority.photo, key: file }).then(r => { entry.ready = r.ready; return r.info }) }
    this.opened.set(file, entry)
    entry.info.catch(() => { if (this.opened.get(file) === entry) this.opened.delete(file) })
    while (this.opened.size > 8) this.opened.delete(this.opened.keys().next().value!)
    return entry.info
  }

  async pixels(path: string, level: Level): Promise<PixelBuffer> {
    const file = normalizePath(path), entry = this.opened.get(file)
    await entry?.info
    if (entry?.ready?.level === level) { const px = entry.ready.pixels; entry.ready = null; return px }      // 界面拿走后就由显卡保管，这边不再留
    return this.pool.run('pixels', [file, entry?.stamp ?? stampOf(await fsp.stat(file)), level], { level: priority.photo, key: file })
  }

  release(path: string): void {
    const file = normalizePath(path)
    this.opened.delete(file)
    this.pool.release(file)
  }

  async embedded(path: string): Promise<Uint8Array | null> {
    const file = normalizePath(path)
    return isRaw(file) ? this.pool.run('embedded', [file], { level: priority.photo }).catch(() => null) : null
  }

  async subject(path: string) {
    const file = normalizePath(path)
    return this.pool.run('subject', [file, stampOf(await fsp.stat(file))], { level: priority.normal, key: file })
  }

  lut(path: string) { return this.pool.run('lut', [normalizePath(path)], { level: priority.normal }) }

  async thumb(path: string): Promise<{ image: Uint8Array | null; render: EditParameters | null }> {
    const file = normalizePath(path), stat = await fsp.stat(file).catch(() => null)
    if (!stat) return { image: null, render: null }
    const doc = await this.edits.load(file).catch(() => null), params = doc && doc.history[doc.historyIndex].params       // 记录坏了就按没改过的显示
    const stamp = ThumbCache.stamp(file, stat, params), cached = await this.thumbs.load(file, stamp)
    if (cached || params) return { image: cached, render: cached ? null : params }
    const image = await this.pool.run('thumb', [file], { level: priority.normal }).catch(() => null)
    if (image) await this.thumbs.save(file, stamp, image).catch(() => {})
    return { image, render: null }
  }

  async putThumb(path: string, params: EditParameters, image: Uint8Array): Promise<void> {
    const file = normalizePath(path)
    await this.thumbs.save(file, ThumbCache.stamp(file, await fsp.stat(file), params), image)
  }
}
