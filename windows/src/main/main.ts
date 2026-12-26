import { Menu, app, dialog, ipcMain, type BrowserWindow } from 'electron'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { LaunchInfo } from '../shared/api.ts'
import { Exporter } from './exporter.ts'
import { handle, handleIPC } from './ipc.ts'
import { buildMenu } from './menu.ts'
import { normalizePath, parseArgs } from './paths.ts'
import { Photos } from './photos.ts'
import { Pool } from './pool.ts'
import { EditStore, SettingsStore, ThumbCache } from './store.ts'
import { createWindow, guardClose } from './window.ts'

const args = parseArgs(process.argv.slice(app.isPackaged ? 1 : 2), process.cwd())
/** 测试和无界面渲染用独立的数据目录，不碰用户真正的图库。LATENT_TEST 可以是 1，也可以直接写一个目录。 */
const isolated = !!process.env.LATENT_TEST || !!args.render
const testing = isolated || args.script !== null
const { roaming, local } = dataDirs()
app.setPath('userData', roaming)
app.setPath('sessionData', path.join(local, 'Session'))        // Chromium 自己的缓存不放进会漫游的目录
app.setAppUserModelId('com.xingsuli.latent')

function dataDirs(): { roaming: string; local: string } {
  const test = process.env.LATENT_TEST
  if (test && path.isAbsolute(test)) return { roaming: test, local: test }
  // macOS 上只用来开发，换个名字，免得和真正的 macOS 版共用数据
  const name = (process.platform === 'win32' ? 'Latent' : 'Latent-Electron') + (isolated ? '-Test' : '')
  const base = app.getPath('appData')
  return { roaming: path.join(base, name), local: path.join(process.platform === 'win32' ? process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local') : base, name) }
}

let window: BrowserWindow | null = null
let waiting = args.open          // 页面准备好之前收到的路径，由 launch() 一并交给它
let ready = false
function openPaths(paths: string[]): void {
  if (!paths.length) return
  if (ready && window) window.webContents.send('open-paths', paths); else waiting = [...waiting, ...paths]
}

app.on('open-file', (e, p) => { e.preventDefault(); openPaths([normalizePath(p)]) })
app.on('second-instance', (_, __, ___, data) => {
  if (window?.isMinimized()) window.restore()
  window?.focus()
  openPaths((data as { open: string[] }).open)
})
app.on('window-all-closed', () => app.quit())

// 路径由第二个进程自己解析好再带过来：Chromium 转交的命令行里混着它的开关，顺序也会变
if (isolated || app.requestSingleInstanceLock({ open: args.open })) void app.whenReady().then(start)
else app.quit()

function start(): void {
  for (const d of [roaming, local]) fs.mkdirSync(d, { recursive: true })
  const settings = new SettingsStore(roaming), edits = new EditStore(roaming), thumbs = new ThumbCache(local)
  const pool = new Pool(path.join(__dirname, 'decoder.mjs')), photos = new Photos(pool, edits, thumbs), exporter = new Exporter(pool)
  void thumbs.prune()

  const w = window = createWindow({ dataDir: roaming, show: args.render ? 'hidden' : testing ? 'inactive' : 'normal' })
  Menu.setApplicationMenu(buildMenu(() => window))
  handleIPC(w, { settings, edits, thumbs, photos, exporter })
  handle(w, 'launch', (): LaunchInfo => {
    const open = waiting
    waiting = []; ready = true
    return { platform: process.platform, version: app.getVersion(), testing: isolated, debug: !!process.env.LATENT_DEBUG, open, script: args.script, render: args.render }
  })
  handle(w, 'popupMenu', (x, y) => { Menu.getApplicationMenu()?.popup({ window: w, x: Math.round(Number(x)) || 0, y: Math.round(Number(y)) || 0 }) })
  if (testing) handleTests(w)
  if (!args.render) guardClose(w)
  w.on('closed', () => { window = null })
  w.webContents.on('render-process-gone', (_, d) => {
    if (d.reason === 'clean-exit') return
    if (testing) { console.error('render-process-gone', d.reason); return app.exit(70) }
    const again = dialog.showMessageBoxSync(w, { type: 'error', message: '界面意外停止了', detail: '已保存的调整不会丢失。', buttons: ['重新载入', '退出'], noLink: true }) === 0
    if (again) w.webContents.reload(); else app.exit(1)
  })

  let flushed = false
  app.on('will-quit', e => {
    if (flushed) return
    e.preventDefault()
    void Promise.all([settings.flush(), edits.flush(), exporter.flush()]).then(() => { flushed = true; pool.close(); app.quit() })
  })
}

/** 自动化测试专用，平时不注册 */
function handleTests(w: BrowserWindow): void {
  handle(w, 'test.screenshot', async p => fs.promises.writeFile(String(p), (await w.webContents.capturePage(undefined, { stayHidden: true })).toPNG()))
  handle(w, 'test.writeFile', (p, data) => fs.promises.writeFile(String(p), data as Uint8Array))
  handle(w, 'test.log', line => console.log(String(line)))
  ipcMain.handle('test.exit', (_, code) => app.exit(Number(code) || 0))
}
