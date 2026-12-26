// 解码线程池。主进程只负责派活，解码、编码、识别都在这里的线程里做，界面不会卡。
import os from 'node:os'
import { Worker } from 'node:worker_threads'
import { UserError, describe } from './errors.ts'
import type { Ops } from './worker/decoder.ts'

/** 数字越大越先做：正在打开的照片 > 眼前的缩略图、导出 > 其余 */
export const priority = { photo: 2, normal: 1, idle: 0 } as const

interface Job {
  op: keyof Ops; args: unknown[]; level: number; order: number
  /** 照片路径。同一张照片的任务交给同一个线程，那里留着它解包好的数据 */
  key: string | null
  transfer: ArrayBuffer[]
  resolve(v: any): void; reject(e: Error): void
}
interface Slot { worker: Worker; ready: boolean; job: Job | null; key: string | null; used: number; timer?: NodeJS.Timeout; rest?: NodeJS.Timeout }

const giveUp = 5 * 60_000            // 损坏的文件可能让解码库陷入死循环
const heavy = 300 << 20              // WASM 内存只增不减。涨到这么大又闲了一阵的线程，换个新的，把内存还给系统
const rest = 20_000

export class Pool {
  private readonly slots: Slot[] = []
  private queue: Job[] = []
  private order = 0
  private closed = false
  private failures = 0             // 接连有几个线程还没准备好就退出了
  private readonly keep: number
  private readonly script: string

  constructor(script: string) {
    // 解包到 app.asar.unpacked 里的文件要用真实路径加载
    this.script = script.replace(/app\.asar(?=[\\/])/, 'app.asar.unpacked')
    this.keep = os.totalmem() > 12 * 2 ** 30 ? 2 : 1          // 最多为几张照片留着解码器
    const n = Math.min(Math.max(os.availableParallelism() - 1, 2), 4)
    for (let i = 0; i < n; i++) this.slots.push(this.spawn())
  }

  run<K extends keyof Ops>(op: K, args: Parameters<Ops[K]>, o: { level?: number; key?: string; transfer?: ArrayBuffer[] } = {}): Promise<Awaited<ReturnType<Ops[K]>>> {
    return new Promise((resolve, reject) => {
      if (this.closed) return reject(new UserError('正在退出'))
      if (this.failures >= 8) return reject(new UserError('图像组件无法加载，请重新安装 Latent'))
      this.queue.push({ op, args, level: o.level ?? priority.idle, order: this.order++, key: o.key ?? null, transfer: o.transfer ?? [], resolve, reject })
      this.pump()
    })
  }

  /** 不再需要这张照片：取消还没开始的任务，丢掉留着的解码器 */
  release(key: string): void {
    this.queue = this.queue.filter(j => j.key !== key || (j.reject(new UserError('已取消')), false))
    for (const s of this.slots) if (s.key === key) { if (s.job) s.key = null; else this.drop(s) }
  }

  close(): void {
    this.closed = true
    for (const s of this.slots) void s.worker.terminate()
  }

  private spawn(): Slot {
    const worker = new Worker(this.script, { name: 'decoder' }), slot: Slot = { worker, ready: false, job: null, key: null, used: 0 }
    worker.on('message', (r: any) => {
      if (r.ready) { slot.ready = true; this.failures = 0; return }
      const job = this.finish(slot)
      if (r.fatal) this.replace(slot)
      else if (!slot.key && r.holding) this.drop(slot)          // 做到一半时照片已经被放弃了
      clearTimeout(slot.rest)
      if (r.heap > heavy) slot.rest = setTimeout(() => { if (!slot.key && !slot.job) this.replace(slot) }, rest).unref()
      if (r.error) job?.reject(r.clean ? new UserError(r.error.message) : new UserError(describe(r.error)))
      else job?.resolve(r.value)
      this.trim()
      this.pump()
    })
    const died = (e?: Error) => {
      if (this.closed || !this.slots.includes(slot)) return
      const job = this.finish(slot)
      if (!slot.ready && ++this.failures >= 8) {              // sharp 的 DLL 不见了之类：再开多少个也一样
        this.slots.splice(this.slots.indexOf(slot), 1)
        for (const j of [job, ...this.queue.splice(0)]) j?.reject(new UserError('图像组件无法加载，请重新安装 Latent'))
        return
      }
      this.replace(slot)
      job?.reject(new UserError(e && 'code' in e && e.code === 'ERR_WORKER_OUT_OF_MEMORY' ? '内存不足' : '解码器意外退出，文件可能已损坏'))
      this.pump()
    }
    worker.on('error', died)
    worker.on('exit', () => died())
    worker.unref()
    return slot
  }

  private finish(s: Slot): Job | null {
    const job = s.job
    clearTimeout(s.timer)
    s.job = null
    s.used = this.order
    return job
  }

  private replace(s: Slot): void {
    const i = this.slots.indexOf(s)
    if (i < 0 || this.closed) return
    this.slots[i] = this.spawn()
    void s.worker.terminate()
  }

  private drop(s: Slot): void {
    s.key = null
    this.start(s, { op: 'drop', args: [], level: 0, order: 0, key: null, transfer: [], resolve() {}, reject() {} })
  }
  /** 留着解码器的线程超过上限时，放掉最久没用的 */
  private trim(): void {
    const held = this.slots.filter(s => s.key).sort((a, b) => a.used - b.used)
    for (const s of held.slice(0, Math.max(held.length - this.keep, 0))) if (!s.job) this.drop(s)
  }

  private pump(): void {
    this.queue.sort((a, b) => b.level - a.level || b.order - a.order)       // 同级的后来先做：眼前刚出现的格子先加载
    for (let i = 0; i < this.queue.length;) {
      const s = this.pick(this.queue[i])
      if (s) this.start(s, this.queue.splice(i, 1)[0]); else i++
    }
  }

  private pick(j: Job): Slot | null {
    const idle = this.slots.filter(s => !s.job)
    if (!idle.length) return null
    if (j.key) {
      const home = this.slots.find(s => s.key === j.key)
      if (home) return home.job ? null : home                 // 解码器在那边，等一等比重新读文件快
      const held = this.slots.filter(s => s.key).length
      return (held < this.keep ? idle.find(s => !s.key) : idle.filter(s => s.key).sort((a, b) => a.used - b.used)[0]) ?? idle[0]
    }
    // 总留一个空闲线程给下一张要打开的照片
    return idle.length > 1 ? idle.find(s => !s.key) ?? idle[0] : null
  }

  private start(s: Slot, j: Job): void {
    s.job = j
    if (j.key) s.key = j.key
    s.timer = setTimeout(() => void s.worker.terminate(), giveUp).unref()
    s.worker.postMessage({ op: j.op, args: j.args }, j.transfer)
  }
}
