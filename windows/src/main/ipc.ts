// 页面能调用的全部操作。页面虽然是自己写的，参数仍逐个检查：类型不对就直接拒绝，不带进后面的文件操作。
import { BrowserWindow, dialog, ipcMain, nativeImage, shell, type FileFilter, type IpcMainInvokeEvent, type OpenDialogOptions } from 'electron'
import path from 'node:path'
import { formatInfo, type ExportFormat, type ExportRequest, type Level } from '../shared/api.ts'
import { UserError, describe } from './errors.ts'
import type { Exporter } from './exporter.ts'
import { classify, createFolder, listFolder, movePhoto } from './library.ts'
import { normalizePath, photoExtensions } from './paths.ts'
import type { Photos } from './photos.ts'
import type { EditStore, SettingsStore, ThumbCache } from './store.ts'

export interface Services { settings: SettingsStore; edits: EditStore; thumbs: ThumbCache; photos: Photos; exporter: Exporter }

const bad = () => new UserError('参数不正确')
const file = (v: unknown): string => {
  if (typeof v !== 'string' || !v || v.length > 32767 || v.includes('\0') || !path.isAbsolute(v)) throw bad()
  return v
}
const oneOf = <T extends string>(v: unknown, all: readonly T[]): T => { if (!all.includes(v as T)) throw bad(); return v as T }
const string = (v: unknown, max = 1000): string => { if (typeof v !== 'string' || v.length > max) throw bad(); return v }
const object = (v: unknown): any => { if (!v || typeof v !== 'object' || Array.isArray(v)) throw bad(); return v }
const id = (v: unknown): number => { if (!Number.isInteger(v)) throw bad(); return v as number }
const bytes = (v: unknown): Uint8Array => { if (!(v instanceof Uint8Array)) throw bad(); return v }

function exportRequest(v: unknown): ExportRequest {
  const r = object(v), s = object(r.settings), t = object(r.target), pixels = r.width * r.height
  if (!Number.isInteger(r.width) || !Number.isInteger(r.height) || r.width < 1 || r.height < 1 || pixels > 1e9 || !(s.scale > 0 && s.scale <= 1)) throw bad()
  const kind = oneOf(t.kind, ['file', 'folder', 'measure'] as const)
  return {
    source: file(r.source), width: r.width, height: r.height,
    settings: {
      format: oneOf(s.format, Object.keys(formatInfo) as ExportFormat[]), scale: s.scale, colorSpace: oneOf(s.colorSpace, ['sRGB', 'displayP3', 'adobeRGB'] as const),
      sixteenBit: s.sixteenBit === true, keepMetadata: s.keepMetadata === true, suffix: string(s.suffix, 100),
    },
    target: kind === 'measure' ? { kind } : { kind, path: file(t.path) },
  }
}

const photoFilter: FileFilter[] = [{ name: '照片', extensions: photoExtensions }, { name: '所有文件', extensions: ['*'] }]
const piece = 16 << 20       // 像素分块送给页面，免得几百 MB 的一次拷贝卡住主进程

export function handleIPC(w: BrowserWindow, s: Services): void {
  const pick = async (o: OpenDialogOptions) => { const r = await dialog.showOpenDialog(w, o); return r.canceled ? [] : r.filePaths.map(p => normalizePath(p)) }
  const outgoing = new Map<number, { data: Uint8Array; left: number }>()
  let nextId = 1

  const handlers: Record<string, (...a: unknown[]) => unknown> = {
    'settings.get': () => s.settings.get(),
    'settings.set': patch => s.settings.set(object(patch)),

    'dialog.openPhotos': () => pick({ title: '选择照片（支持 JPEG、PNG、TIFF、HEIC 与各家相机 RAW）', filters: photoFilter, properties: ['openFile', 'multiSelections'] }),
    'dialog.openFolders': o => {
      const { title, button, multiple, defaultPath } = object(o)
      return pick({ title: string(title), message: string(title), buttonLabel: string(button), defaultPath: defaultPath === undefined ? undefined : file(defaultPath),
        properties: ['openDirectory', 'createDirectory', ...(multiple ? ['multiSelections' as const] : [])] })
    },
    'dialog.openLUT': async () => (await pick({ title: '选择 LUT 文件', filters: [{ name: '3D LUT', extensions: ['cube'] }], properties: ['openFile'] }))[0] ?? null,
    'dialog.saveFile': async o => {
      const r = object(o), format = formatInfo[oneOf(r.format, Object.keys(formatInfo) as ExportFormat[])], extensions = [...new Set([format.ext, ...({ jpg: ['jpeg'], tiff: ['tif'] }[format.ext] ?? [])])]
      const a = await dialog.showSaveDialog(w, { title: '导出', buttonLabel: '导出', defaultPath: string(r.defaultName, 32767), filters: [{ name: format.title, extensions }] })
      if (a.canceled || !a.filePath) return null
      return extensions.includes(path.extname(a.filePath).slice(1).toLowerCase()) ? a.filePath : `${a.filePath}.${format.ext}`
    },

    'files.classify': p => { if (!Array.isArray(p)) throw bad(); return classify(p.map(file)) },
    'files.list': p => listFolder(file(p), s.edits),
    'files.createFolder': (p, name) => createFolder(file(p), string(name)),
    'files.move': (p, folder) => movePhoto(file(p), file(folder), s.edits),
    'files.trash': p => shell.trashItem(normalizePath(file(p))).catch(() => { throw new UserError('文件正被其他程序使用、没有权限，或这个磁盘没有回收站（存储卡、U 盘、网络盘）') }),
    'files.reveal': p => shell.showItemInFolder(normalizePath(file(p))),

    'edits.load': p => s.edits.load(file(p)),
    'edits.save': (p, doc) => s.edits.save(file(p), object(doc)),

    'thumbs.get': p => s.photos.thumb(file(p)),
    'thumbs.put': (p, params, image) => s.photos.putThumb(file(p), object(params), bytes(image)),

    'photo.embedded': p => s.photos.embedded(file(p)),
    'photo.open': p => s.photos.open(file(p)),
    'photo.release': p => s.photos.release(file(p)),
    'photo.subject': p => s.photos.subject(file(p)),
    'photo.lut': p => s.photos.lut(file(p)),
    'photo.pixels': async (p, level) => {
      const { data, ...rest } = await s.photos.pixels(file(p), oneOf(level, ['thumb', 'proxy', 'full'] as Level[]))
      const all = new Uint8Array(data.buffer, data.byteOffset, data.byteLength), key = nextId++
      if (all.length <= piece) return { ...rest, bytes: all.length, data: all }
      outgoing.set(key, { data: all, left: Math.ceil(all.length / piece) })
      return { ...rest, bytes: all.length, id: key, piece }
    },
    'photo.piece': (key, index) => {
      const o = outgoing.get(id(key)), at = id(index) * piece
      if (!o || at < 0 || at >= o.data.length) throw bad()
      if (--o.left <= 0) outgoing.delete(id(key))
      return o.data.slice(at, at + piece)            // 必须拷出来：直接发 subarray 会把整块内存都序列化过去
    },

    'export.begin': r => s.exporter.begin(exportRequest(r)),
    'export.write': (job, rows) => { if (!(rows instanceof Uint8Array || rows instanceof Uint16Array)) throw bad(); s.exporter.write(id(job), rows) },
    'export.finish': job => s.exporter.finish(id(job)),
    'export.abort': job => s.exporter.abort(id(job)),
  }
  // 页面重新载入之后，上一个页面没取完的像素、没做完的导出都作废
  w.webContents.on('did-start-loading', () => { outgoing.clear(); s.exporter.reset() })
  for (const [name, f] of Object.entries(handlers)) handle(w, name, f)

  ipcMain.on('files.startDrag', (e, p) => {
    if (e.sender !== w.webContents) return
    try {
      const at = normalizePath(file(p)), thumb = s.thumbs.latest(at), image = thumb ? nativeImage.createFromBuffer(thumb) : nativeImage.createEmpty()
      const icon = image.isEmpty() ? nativeImage.createFromPath(path.join(__dirname, 'icon.png')) : image
      e.sender.startDrag({ file: at, icon: icon.resize(icon.getAspectRatio() > 1 ? { width: 96 } : { height: 96 }) })
    } catch { /* 文件刚好被删掉了：不拖就是 */ }
  })
}

/** 只回应自己窗口的主页面。错误装在返回值里带回去，页面那边再抛出来，这样信息里不会混进 Electron 的英文前缀。 */
export function handle(w: BrowserWindow, name: string, f: (...a: unknown[]) => unknown): void {
  ipcMain.handle(name, async (e: IpcMainInvokeEvent, ...args) => {
    if (e.sender !== w.webContents || e.senderFrame !== w.webContents.mainFrame) return { error: '拒绝访问' }
    try { return { value: await f(...args) } } catch (error) {
      if (process.env.LATENT_DEBUG) console.error(name, error)
      return { error: describe(error) }
    }
  })
}
