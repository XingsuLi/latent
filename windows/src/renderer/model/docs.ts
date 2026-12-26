// 编辑记录的读写。存盘是异步的，所以同一张照片的"读"必须排在还没写完的"存"后面，否则会读到旧内容。
import type { EditDocument, EditParameters } from '../../shared/params.ts'
import type { Photo } from '../engine/types.ts'
import { api, errorText } from './env.ts'
import { edited } from './state.ts'

const writing = new Map<string, Promise<void>>()
const versions = new Map<string, number>()
/** 每存一次加一。读的人据此判断自己手里的是不是最新的 */
export const docVersion = (path: string) => versions.get(path) ?? 0

export const currentOf = (doc: EditDocument): EditParameters => doc.history[doc.historyIndex].params

export async function loadDoc(path: string): Promise<EditDocument | null> {
  await writing.get(path)?.catch(() => {})
  const doc = await api.edits.load(path)
  if (doc && !doc.history[doc.historyIndex]) throw new Error('编辑记录已损坏')
  return doc
}

export class DocError extends Error {}

/** 读出编辑记录；没有的话从这张照片自己的默认参数开始。读不出来时抛 DocError，绝不能当成"没有编辑过" */
export async function openDoc(path: string, photo: Photo): Promise<EditDocument> {
  const doc = await loadDoc(path).catch(e => { throw new DocError(`无法读取编辑记录：${errorText(e)}`) })
  if (!doc) return { history: [{ id: crypto.randomUUID(), label: '打开', params: photo.defaultParams }], historyIndex: 0 }
  if (photo.info.isRAW) return doc
  const raw = photo.defaultParams.raw
  return { ...doc, history: doc.history.map(h => ({ ...h, params: { ...h.params, raw } })) }
}

export function saveDoc(path: string, doc: EditDocument): Promise<void> {
  const before = writing.get(path)
  const job = (async () => {
    await before?.catch(() => {})
    await api.edits.save(path, doc)
    versions.set(path, docVersion(path) + 1)
    if (!edited.value.has(path)) edited.value = new Set(edited.value).add(path)
  })()
  writing.set(path, job)
  const done = () => { if (writing.get(path) === job) writing.delete(path) }
  job.then(done, done)
  return job
}

/** 在历史末尾接一步。最多留 200 步 */
export function appendStep(doc: EditDocument, label: string, params: EditParameters): EditDocument {
  const history = [...doc.history.slice(0, doc.historyIndex + 1), { id: crypto.randomUUID(), label, params }].slice(-200)
  return { history, historyIndex: history.length - 1 }
}
