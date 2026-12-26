// 图库就是磁盘上的文件夹：应用不导入、不复制照片，只是浏览它们。
import fs from 'node:fs'
import path from 'node:path'
import type { FolderEntry, FolderListing, PhotoEntry } from '../shared/api.ts'
import { UserError } from './errors.ts'
import { byName, folderName, isHidden, isPhoto, normalizePath } from './paths.ts'
import { EditStore, exists } from './store.ts'

const fsp = fs.promises

/** 限制同时进行的磁盘请求数：太少浪费时间，太多会把网络盘和存储卡压垮 */
async function mapLimit<T, R>(items: T[], limit: number, f: (x: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length)
  let next = 0
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await f(items[i]) }
  }))
  return out
}

export async function listFolder(folder: string, edits: EditStore): Promise<FolderListing | null> {
  const dir = normalizePath(folder)
  let kids: fs.Dirent[]
  try { kids = await fsp.readdir(dir, { withFileTypes: true }) } catch (e) {
    if (['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code!)) return null
    throw e
  }
  kids = kids.filter(k => !isHidden(k.name))
  const folders: FolderEntry[] = kids.filter(k => k.isDirectory()).map(k => ({ path: path.join(dir, k.name), name: k.name }))
  const edited = await edits.all()
  const found = await mapLimit(kids.filter(k => !k.isDirectory() && (k.isSymbolicLink() || isPhoto(k.name))), 32, async (k): Promise<PhotoEntry | null> => {
    const file = path.join(dir, k.name), s = await fsp.stat(file).catch(() => null)        // 列表过程中被删掉的就跳过
    if (s?.isDirectory()) folders.push({ path: file, name: k.name })                        // 指向文件夹的链接
    return s?.isFile() && isPhoto(k.name) ? { path: file, name: k.name, size: s.size, mtime: s.mtimeMs, edited: edited.has(EditStore.id(file)) } : null
  })
  return { folders: folders.sort(byName), photos: found.filter(p => p !== null).sort(byName) }
}

export async function classify(paths: string[]): Promise<{ path: string; kind: 'folder' | 'photo' | 'other' }[]> {
  const listed = new Map<string, Promise<string[]>>()
  return mapLimit(paths, 16, async p => {
    const file = await trueCase(normalizePath(p), listed), s = await fsp.stat(file).catch(() => null)
    return { path: file, kind: s?.isDirectory() ? 'folder' : s?.isFile() && isPhoto(file) ? 'photo' : 'other' }
  })
}

/** 换成磁盘上实际的大小写。命令行里敲的 c:\photos\img.jpg 要和列文件夹得到的 IMG.JPG 是同一个字符串，界面才认得出是同一张。 */
async function trueCase(file: string, listed: Map<string, Promise<string[]>>): Promise<string> {
  const { root } = path.parse(file)
  let at = root
  for (const part of file.slice(root.length).split(path.sep).filter(Boolean)) {
    if (!listed.has(at)) listed.set(at, fsp.readdir(at).catch(() => []))        // 一次拖进来几百张时，同一个文件夹只列一遍
    const names = await listed.get(at)!, lower = part.toLowerCase()
    at = path.join(at, names.includes(part) ? part : names.find(n => n.toLowerCase() === lower) ?? part)
  }
  return at
}

export async function createFolder(parent: string, name: string): Promise<string> {
  const n = folderName(name)
  if (!n) throw new UserError('这个名称不能用作文件夹名')
  const dir = path.join(normalizePath(parent), n)
  try { await fsp.mkdir(dir) } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new UserError(`已有名为「${n}」的文件夹`)
    throw e
  }
  return dir
}

export async function movePhoto(file: string, folder: string, edits: EditStore): Promise<string> {
  const from = normalizePath(file), dir = normalizePath(folder), to = path.join(dir, path.basename(from))
  if (path.dirname(from) === dir) return from
  const taken = () => new UserError(`「${path.basename(dir) || dir}」里已有同名文件 ${path.basename(from)}`)
  if (await exists(to)) throw taken()
  try { await edits.movePhoto(from, to) } catch (e) { throw (e as NodeJS.ErrnoException).code === 'EEXIST' ? taken() : e }
  return to
}
