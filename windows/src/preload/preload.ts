// 沙箱里的桥。页面拿到的只有 window.latent；ipcRenderer、通道名都不暴露给它。
import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { LatentAPI, MenuCommand } from '../shared/api.ts'

const bridge = {
  invoke: (channel: string, args: unknown[]): Promise<{ value?: any; error?: string }> => ipcRenderer.invoke(channel, ...args),
  pathOf: (file: File) => webUtils.getPathForFile(file),
  startDrag: (path: string) => ipcRenderer.send('files.startDrag', path),
  onMenu(f: (c: MenuCommand) => void) {
    return listen('menu', (c: MenuCommand) => {
      // 正在输入框里打字时，撤销/重做针对的是文字
      if ((c === 'undo' || c === 'redo') && typing()) document.execCommand(c); else f(c)
    })
  },
  onOpenPaths: (f: (paths: string[]) => void) => listen('open-paths', f),
  onBeforeClose(f: () => Promise<boolean>) { savers.add(f); return () => { savers.delete(f) } },
}
type Bridge = typeof bridge

function listen<T>(channel: string, f: (v: T) => void) {
  const g = (_: unknown, v: T) => f(v)
  ipcRenderer.on(channel, g)
  return () => { ipcRenderer.off(channel, g) }
}
function typing(): boolean {
  const e = document.activeElement
  return e instanceof HTMLTextAreaElement || (e instanceof HTMLElement && e.isContentEditable) ||
    (e instanceof HTMLInputElement && !/^(range|checkbox|radio|button|submit|color|file)$/.test(e.type))
}

const savers = new Set<() => Promise<boolean>>()
ipcRenderer.on('close.ask', async () => {
  ipcRenderer.send('close.heard')
  const answers = await Promise.all([...savers].map(f => f().catch(() => false)))
  ipcRenderer.send('close.answer', answers.every(Boolean))
})

// 接口对象直接在页面的世界里组装：几百 MB 的像素分块取来，在页面自己的内存里拼成一整块，少一次整块拷贝。
// 这个函数会被转成源码送过去执行，不能引用外面的任何东西。
contextBridge.executeInMainWorld({
  args: [bridge],
  func: (b: Bridge) => {
    const call = async (channel: string, ...args: unknown[]) => {
      const r = await b.invoke(channel, args)
      if (r.error !== undefined) throw new Error(r.error)
      return r.value
    }
    const to = (channel: string) => (...args: unknown[]) => call(channel, ...args)
    const pixels: LatentAPI['photo']['pixels'] = async (path, level) => {
      const { bytes, id, piece, data, ...rest } = await call('photo.pixels', path, level)
      let all: Uint8Array = data
      if (!all) {
        all = new Uint8Array(bytes)
        let next = 0
        const fetch = async () => { while (next * piece < bytes) { const i = next++; all.set(await call('photo.piece', id, i), i * piece) } }
        await Promise.all([fetch(), fetch(), fetch()])
      }
      return { ...rest, data: rest.encoding === 'srgb8' ? all : new Uint16Array(all.buffer, all.byteOffset, bytes / 2) }
    }
    const api: LatentAPI = {
      launch: to('launch'),
      settings: { get: to('settings.get'), set: to('settings.set') },
      dialog: { openPhotos: to('dialog.openPhotos'), openFolders: to('dialog.openFolders'), openLUT: to('dialog.openLUT'), saveFile: to('dialog.saveFile') },
      files: {
        classify: to('files.classify'), list: to('files.list'), createFolder: to('files.createFolder'), move: to('files.move'),
        trash: to('files.trash'), reveal: to('files.reveal'), pathOf: b.pathOf, startDrag: b.startDrag,
      },
      edits: { load: to('edits.load'), save: to('edits.save') },
      thumbs: { get: to('thumbs.get'), put: to('thumbs.put') },
      photo: { embedded: to('photo.embedded'), open: to('photo.open'), pixels, release: to('photo.release'), subject: to('photo.subject'), lut: to('photo.lut') },
      export: { begin: to('export.begin'), write: to('export.write'), finish: to('export.finish'), abort: to('export.abort') },
      popupMenu: to('popupMenu'),
      onMenu: b.onMenu, onOpenPaths: b.onOpenPaths, onBeforeClose: b.onBeforeClose,
      test: { screenshot: to('test.screenshot'), writeFile: to('test.writeFile'), log: to('test.log'), exit: to('test.exit') },
    }
    for (const group of Object.values(api)) Object.freeze(group)
    Object.defineProperty(window, 'latent', { value: Object.freeze(api), enumerable: true })
  },
})
