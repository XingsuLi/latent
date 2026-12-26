// 沙箱里的界面用不了 node 的 path 模块，这里只实现界面需要的几个函数。
// Windows 上两种斜杠都是分隔符、路径不分大小写，盘符根目录（C:\）和网络共享（\\服务器\共享）不能再往上走。
import { launch } from './env.ts'

const windows = () => launch.platform === 'win32'
const isSeparator = (c: string) => c === '/' || (c === '\\' && windows())
const fold = (p: string) => windows() ? p.replaceAll('/', '\\').toLowerCase() : p

function rootLength(p: string): number {
  if (!windows()) return p.startsWith('/') ? 1 : 0
  return /^(?:[A-Za-z]:[\\/]?|[\\/]{2}[^\\/]+[\\/][^\\/]+[\\/]?)/.exec(p)?.[0].length ?? 0
}
function lastSeparator(p: string): number {
  let i = p.length - 1
  while (i >= 0 && !isSeparator(p[i])) i--
  return i
}

export function dirname(p: string): string {
  const root = rootLength(p), i = lastSeparator(p)
  return i < root ? p.slice(0, root) : p.slice(0, i)
}
export function basename(p: string): string {
  const root = rootLength(p)
  if (p.length > root) return p.slice(lastSeparator(p) + 1)
  return p.split(/[\\/]/).filter(Boolean).pop() ?? p      // "C:\" → "C:"，"\\nas\photo" → "photo"
}
export function stem(p: string): string {
  const name = basename(p), dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(0, dot) : name
}
export const samePath = (a: string | null, b: string | null) => a !== null && b !== null && fold(a) === fold(b)
export function isInside(p: string, folder: string): boolean {
  const a = fold(p), b = fold(folder)
  return a === b || a.startsWith(isSeparator(b.at(-1) ?? '') ? b : b + (windows() ? '\\' : '/'))
}
/** Windows 不允许出现在文件名里的字符 */
export const illegalName = /[\\/:*?"<>|]/
