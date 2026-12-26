// 随机读取：元数据和相机预览只占 RAW 文件的一小部分，按需读几段比读完整个文件快一个数量级（尤其是 SD 卡）。
import fs from 'node:fs'

export interface Bytes {
  readonly size: number
  /** 越界部分被截掉，所以返回的可能比要求的短 */
  read(offset: number, length: number): Buffer
}

export function memory(data: Uint8Array): Bytes {
  const b = Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  return { size: b.length, read: (o, n) => b.subarray(Math.max(o, 0), Math.max(Math.min(o + n, b.length), 0)) }
}

/** 小段读取走 64 KB 的窗口缓存，免得解析一个 IFD 就发几百次系统调用 */
export function withFile<T>(path: string, use: (b: Bytes) => T): T {
  const fd = fs.openSync(path, 'r')
  try {
    const size = fs.fstatSync(fd).size, page = 64 << 10
    let at = -1, window = Buffer.alloc(0)
    const fetch = (o: number, n: number) => {
      const buf = Buffer.allocUnsafe(Math.max(Math.min(n, size - o), 0))
      let got = 0
      while (got < buf.length) {
        const k = fs.readSync(fd, buf, got, buf.length - got, o + got)
        if (k <= 0) break
        got += k
      }
      return buf.subarray(0, got)
    }
    return use({
      size,
      read(o, n) {
        if (o < 0 || o >= size || n <= 0) return Buffer.alloc(0)
        if (n > page / 2) return fetch(o, n)
        if (at < 0 || o < at || o + n > at + window.length) { at = Math.max(o - 1024, 0); window = fetch(at, page) }
        return window.subarray(o - at, o - at + n)
      },
    })
  } finally { fs.closeSync(fd) }
}
