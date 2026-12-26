// 路径和文件名的规则。产品跑在 Windows 上，但也要能在 macOS 上测试，所以路径实现（path.win32 / path.posix）可以传进来。
import nodePath from 'node:path'

type PlatformPath = typeof nodePath.posix

const bitmap = 'jpg jpeg jpe jfif png tif tiff webp bmp gif heic heif hif avif'.split(' ')
const raw = 'dng cr2 cr3 crw nef nrw arw srf sr2 raf rw2 orf pef srw raw rwl iiq 3fr fff mrw x3f erf kdc dcr mos mef gpr'.split(' ')
const rawSet = new Set(raw), all = new Set([...bitmap, ...raw])
export const photoExtensions = [...all]

const ext = (p: string) => nodePath.extname(p).slice(1).toLowerCase()
export const isRaw = (p: string) => rawSet.has(ext(p))
export const isPhoto = (p: string) => all.has(ext(p))

/** 统一成一种写法，这样路径才能直接当键和做相等比较：去掉结尾的斜杠（盘符根目录除外）、盘符大写、去掉 \\?\ 前缀 */
export function normalizePath(p: string, lib: PlatformPath = nodePath): string {
  if (lib.sep !== '\\') return lib.resolve(p)
  const plain = p.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '')
  return lib.resolve(/^[a-z]:$/i.test(plain) ? plain + '\\' : plain).replace(/^[a-z]:/, d => d.toUpperCase())
}

/** 存档和缓存用的键。Windows 的文件名不分大小写，C:\A.jpg 和 c:\a.JPG 是同一张照片。 */
export const pathKey = (p: string, lib: PlatformPath = nodePath) => {
  const n = normalizePath(p, lib)
  return lib.sep === '\\' ? n.toLowerCase() : n
}

/** FNV-1a（64 位），用来给每张照片的存档起文件名。拆成高低 32 位算，比 BigInt 快一个数量级。 */
export function fnv1a(data: Uint8Array | string, seed = 'cbf29ce484222325'): string {
  const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : data
  let hi = parseInt(seed.slice(0, 8), 16) | 0, lo = parseInt(seed.slice(8), 16) | 0
  for (const b of bytes) {                 // 质数 = 2^40 + 0x1b3
    lo ^= b
    const l = (lo & 0xffff) * 0x1b3, m = (lo >>> 16) * 0x1b3 + (l >>> 16)
    hi = (Math.imul(hi, 0x1b3) + Math.floor(m / 65536) + (lo << 8)) | 0
    lo = (m << 16) | (l & 0xffff)
  }
  return (hi >>> 0).toString(16).padStart(8, '0') + (lo >>> 0).toString(16).padStart(8, '0')
}

const collator = new Intl.Collator('zh', { numeric: true, sensitivity: 'base' })
const han = /^\p{Script=Han}/u, letter = /^\p{L}/u
/** 资源管理器的顺序：数字按大小比（IMG_9 在 IMG_10 前面），不分大小写，中文按拼音排在字母后面（ICU 的中文规则会把它放到字母前面） */
export function byName(a: { name: string }, b: { name: string }): number {
  const x = a.name.toLowerCase(), y = b.name.toLowerCase()
  let i = 0
  while (i < x.length && x[i] === y[i]) i++
  const p = x.slice(i, i + 2), q = y.slice(i, i + 2)
  if (letter.test(p) && letter.test(q) && han.test(p) !== han.test(q)) return han.test(p) ? 1 : -1
  return collator.compare(x, y) || (a.name < b.name ? -1 : 1)
}

export const isHidden = (name: string) => name.startsWith('.') || /^(desktop\.ini|thumbs\.db|\$recycle\.bin|system volume information)$/i.test(name)

const illegal = /[\\/:*?"<>|\x00-\x1f]/
export const hasIllegal = (s: string) => illegal.test(s)
/** 把用户输入的文件夹名变成 Windows 允许的名字；不行就返回 null */
export function folderName(input: string): string | null {
  const n = input.replace(new RegExp(illegal.source, 'g'), '-').trim().replace(/[. ]+$/, '')
  return !n || n.length > 200 || /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i.test(n) ? null : n
}

/** 批量导出的文件名：原名 + 后缀，重名时依次加 -2、-3 */
export const exportName = (source: string, suffix: string, extension: string, n: number, lib: PlatformPath = nodePath) =>
  `${lib.parse(source).name}${suffix}${n > 1 ? `-${n}` : ''}.${extension}`

export interface Launch { open: string[]; script: string | null; render: { input: string; output: string; test: string } | null }
/** 命令行：<路径…> [--open <路径>] [--script <脚本>] [--render <输入> <输出> <测试名>]。其余 -- 开头的是 Chromium 的开关。 */
export function parseArgs(args: string[], cwd: string, lib: PlatformPath = nodePath): Launch {
  const out: Launch = { open: [], script: null, render: null }, full = (p: string) => normalizePath(lib.resolve(cwd, p), lib)
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '--open' && i + 1 < args.length) out.open.push(full(args[++i]))
    else if (a === '--script' && i + 1 < args.length) out.script = args[++i]
    else if (a === '--render' && i + 3 < args.length) out.render = { input: full(args[++i]), output: full(args[++i]), test: args[++i] }
    else if (a && !a.startsWith('-')) out.open.push(full(a))
  }
  return out
}
