import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { formatInfo, type ExportRequest } from '../shared/api.ts'
import { UserError } from './errors.ts'
import { exportName, hasIllegal, normalizePath, pathKey } from './paths.ts'
import { priority, type Pool } from './pool.ts'
import { moveFile, retry } from './store.ts'

const fsp = fs.promises
interface Job { req: ExportRequest; px: Uint8Array | Uint16Array; filled: number }

export class Exporter {
  private readonly jobs = new Map<number, Job>()
  private next = 1
  private readonly writing = new Set<Promise<unknown>>()
  private readonly pool: Pool
  constructor(pool: Pool) { this.pool = pool }

  async begin(r: ExportRequest): Promise<number> {
    const req = { ...r, source: normalizePath(r.source) }
    if (req.target.kind === 'folder' && hasIllegal(req.settings.suffix)) throw new UserError('文件名后缀不能包含 \\ / : * ? " < > |')
    if (req.target.kind === 'file') await checkDestination(req.source, req.target.path)
    const n = req.width * req.height * 3
    let px: Uint8Array | Uint16Array
    try { px = req.settings.sixteenBit && formatInfo[req.settings.format].deep ? new Uint16Array(n) : new Uint8Array(n) } catch { throw new UserError('内存不足') }
    this.jobs.set(this.next, { req, px, filled: 0 })
    return this.next++
  }

  write(id: number, rows: Uint8Array | Uint16Array): void {
    const j = this.job(id)
    if (rows.constructor.name !== j.px.constructor.name || j.filled + rows.length > j.px.length) throw new UserError('渲染失败')
    j.px.set(rows, j.filled)
    j.filled += rows.length
  }

  async finish(id: number): Promise<{ path: string | null; bytes: number }> {
    const { req, px, filled } = this.job(id)
    this.jobs.delete(id)
    if (filled !== px.length) throw new UserError('渲染失败')
    const data = await this.pool.run('encode', [px, req], { level: priority.normal, transfer: [px.buffer as ArrayBuffer] })
    const job = publish(req, data)
    this.writing.add(job)
    try { return { path: await job, bytes: data.length } } finally { this.writing.delete(job) }
  }

  /** 退出前等正在写的那个文件写完，不留下临时文件 */
  async flush(): Promise<void> { await Promise.allSettled(this.writing) }
  abort(id: number): void { this.jobs.delete(id) }
  /** 页面重新载入或崩溃后，没做完的任务不会再有人来收尾 */
  reset(): void { this.jobs.clear() }

  private job(id: number): Job {
    const j = this.jobs.get(id)
    if (!j) throw new UserError('导出任务不存在')
    return j
  }
}

/** 导出可以覆盖别的文件，但绝不能是原图：大小写不同的路径、硬链接、符号链接都算同一个文件 */
export async function checkDestination(source: string, target: string): Promise<void> {
  const refuse = () => { throw new UserError('请选择其他文件名，以保留原图') }
  if (pathKey(source) === pathKey(target)) refuse()
  const [a, b] = await Promise.all([source, target].map(p => fsp.stat(p, { bigint: true }).catch(() => null)))
  if (a && b && a.ino !== 0n && a.dev === b.dev && a.ino === b.ino) refuse()
}

/** 先在目标文件夹里写好临时文件，再一步换成正式的名字，中途失败不会留下半个文件 */
async function publish(req: ExportRequest, data: Uint8Array): Promise<string | null> {
  const { target, settings, source } = req
  if (target.kind === 'measure') return null
  const dir = normalizePath(target.kind === 'file' ? path.dirname(target.path) : target.path), temp = path.join(dir, `.latent-${randomUUID()}.tmp`)
  try {
    await fsp.writeFile(temp, data, { flag: 'wx', flush: true })
    if (target.kind === 'file') {
      await checkDestination(source, target.path)          // 编码期间目标可能被换成了原图的链接
      await retry(() => fsp.rename(temp, target.path))
      return target.path
    }
    for (let n = 1; ; n++) {
      const to = path.join(dir, exportName(source, settings.suffix, formatInfo[settings.format].ext, n))
      try { await moveFile(temp, to); return to } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e }
    }
  } catch (e) { await fsp.rm(temp, { force: true }).catch(() => {}); throw e }
}
