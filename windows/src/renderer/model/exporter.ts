// 导出。渲染在这里（GPU），编码和落盘在主进程；"预计文件大小"走同一条路径，所以预估值就是真实值。
import { colorSpaces, formatInfo, type ExportSettings, type ExportTarget } from '../../shared/api.ts'
import type { EditParameters } from '../../shared/params.ts'
import type { Photo } from '../engine/types.ts'
import { persist } from './app.ts'
import { currentOf, openDoc } from './docs.ts'
import { api, engine, errorText } from './env.ts'
import { basename, illegalName } from './paths.ts'
import { openPhoto, prepareRender, release, retain } from './photos.ts'
import { currentPath, exportProgress, flash, items, params, source } from './state.ts'

/** 换了格式之后，之前选的色彩空间和位深可能不再适用 */
export function applicable(s: ExportSettings): ExportSettings {
  const spaces = colorSpaces(s.format)
  return {
    ...s, sixteenBit: s.sixteenBit && formatInfo[s.format].deep,
    colorSpace: spaces.includes(s.colorSpace) ? s.colorSpace : spaces[0],
  }
}

/** progress 收到 0...1；返回 false 表示不用继续了 */
async function encode(photo: Photo, p: EditParameters, settings: ExportSettings, target: ExportTarget,
                      progress: (done: number) => boolean): Promise<{ path: string | null; bytes: number } | null> {
  await prepareRender(photo, p)
  const s = applicable(settings), { width, height } = engine.exportSize(photo, p)
  const job = await api.export.begin({ source: photo.info.path, width, height, settings: s, target })
  const cancelled = new Error('cancelled')
  let rows = 0
  try {
    await engine.exportRows(photo, p, s, async data => {
      await api.export.write(job, data)
      rows += data.length / (width * 3)
      if (!progress(rows / height)) throw cancelled
    })
    return await api.export.finish(job)
  } catch (e) {
    await api.export.abort(job).catch(() => {})
    if (e === cancelled) return null
    throw e
  }
}

/** 按当前设置真的编码一遍，得到文件大小。cancelled 为真时尽快停下并返回 null */
export async function measure(settings: ExportSettings, cancelled: () => boolean): Promise<number | null> {
  const photo = source.value
  if (!photo) return null
  retain(photo)
  try { return (await encode(photo, params.value, settings, { kind: 'measure' }, () => !cancelled()))?.bytes ?? null }
  finally { release(photo) }
}

export async function exportOne(settings: ExportSettings, path: string): Promise<void> {
  const photo = source.value, p = params.value
  if (!photo) return
  retain(photo)
  exportProgress.value = 0
  let message: string
  try {
    const out = await encode(photo, p, settings, { kind: 'file', path }, done => { exportProgress.value = done; return true })
    message = `已导出 ${basename(out?.path ?? path)}`
  } catch (e) { message = `导出失败：${errorText(e)}` } finally { release(photo) }
  exportProgress.value = null
  flash(message)
}

/** 每张照片用它自己存下的编辑。个别照片失败不影响其余的 */
export async function exportAll(settings: ExportSettings, folder: string): Promise<void> {
  if (illegalName.test(settings.suffix)) { flash('文件名后缀不能包含 \\ / : * ? " < > |'); return }
  if (!(await persist())) return
  const list = items.value, currentPhoto = source.value
  // 还在载入的照片，参数以存盘的为准
  const current = currentPhoto && { path: currentPath.value, photo: retain(currentPhoto), params: params.value }
  let done = 0, failed = 0
  exportProgress.value = 0
  for (const [i, { path }] of list.entries()) {
    let photo: Photo | null = null
    try {
      photo = path === current?.path ? retain(current.photo) : await openPhoto(path)
      const p = path === current?.path ? current.params : currentOf(await openDoc(path, photo))
      await encode(photo, p, settings, { kind: 'folder', path: folder }, part => {
        exportProgress.value = (i + part) / list.length
        return true
      })
      done++
    } catch (e) { console.error('导出失败', path, e); failed++ } finally { if (photo) release(photo) }
    exportProgress.value = (i + 1) / list.length
  }
  if (current) release(current.photo)
  exportProgress.value = null
  flash(failed ? `导出 ${done} 张，失败 ${failed} 张` : `已导出 ${done} 张照片`)
}
