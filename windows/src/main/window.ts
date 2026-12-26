import { BrowserWindow, ipcMain, screen, session } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { minimum, restoreBounds, type Saved } from './bounds.ts'
import { writeAtomic } from './store.ts'

export function createWindow(o: { dataDir: string; show: 'normal' | 'inactive' | 'hidden' }): BrowserWindow {
  const file = path.join(o.dataDir, 'window.json')
  let saved: Saved | null = null
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8'))
    if ([v.bounds.x, v.bounds.y, v.bounds.width, v.bounds.height].every(Number.isFinite)) saved = { bounds: v.bounds, maximized: v.maximized === true }
  } catch { /* 第一次启动，或文件坏了：用默认大小 */ }
  const primary = screen.getPrimaryDisplay(), areas = [primary, ...screen.getAllDisplays().filter(d => d.id !== primary.id)].map(d => d.workArea)
  const w = new BrowserWindow({
    ...restoreBounds(saved, areas), minWidth: Math.min(minimum.width, ...areas.map(a => a.width)), minHeight: Math.min(minimum.height, ...areas.map(a => a.height)),
    show: false, backgroundColor: '#121212', title: 'Latent', icon: path.join(__dirname, 'icon.png'),
    ...(process.platform === 'darwin' ? { titleBarStyle: 'hiddenInset' as const }
      : { titleBarStyle: 'hidden' as const, titleBarOverlay: { color: '#1b1b1b', symbolColor: '#9a9a9a', height: 44 } }),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false,
      backgroundThrottling: o.show === 'normal',       // 测试时窗口常常不在前台甚至不显示，画面仍要照常更新
    },
  })
  lockDown(w)
  w.once('ready-to-show', () => {
    if (o.show === 'hidden') return
    if (saved?.maximized && o.show === 'normal') w.maximize()
    if (o.show === 'normal') w.show(); else w.showInactive()
  })
  let timer: NodeJS.Timeout | undefined
  const remember = () => {
    clearTimeout(timer)
    timer = setTimeout(() => {
      if (!w.isDestroyed() && !w.isMinimized() && !w.isFullScreen()) void writeAtomic(file, JSON.stringify({ bounds: w.getNormalBounds(), maximized: w.isMaximized() }), false).catch(() => {})
    }, 300)
  }
  if (o.show !== 'hidden') for (const e of ['resize', 'move', 'maximize', 'unmaximize'] as const) w.on(e as 'resize', remember)
  void w.loadFile(path.join(__dirname, 'index.html'))
  return w
}

/** 页面只能是本地的 index.html：不许跳转、不许开新窗口、不许访问网络、不给任何权限 */
function lockDown(w: BrowserWindow): void {
  const c = w.webContents
  c.setWindowOpenHandler(() => ({ action: 'deny' }))
  c.on('will-navigate', e => e.preventDefault())
  c.on('will-attach-webview', e => e.preventDefault())
  const s = session.defaultSession
  s.setPermissionRequestHandler((_, __, answer) => answer(false))
  s.setPermissionCheckHandler(() => false)
  s.webRequest.onBeforeRequest((r, answer) => answer({ cancel: !/^(file|blob|data|devtools|chrome-extension):/.test(r.url) }))
}

/**
 * 关闭前先请界面把没存的编辑存好。界面收到请求会立刻应一声，存好后再给出结果：
 * 几秒内连应都不应说明页面卡死了，不再等它；应了却迟迟没有结果时，用户再点一次关闭就直接关。
 */
export function guardClose(w: BrowserWindow): void {
  let state: 'open' | 'asking' | 'leaving' = 'open', since = 0, timer: NodeJS.Timeout | undefined
  const leave = () => { clearTimeout(timer); state = 'leaving'; if (!w.isDestroyed()) w.close() }
  const force = () => { if (!w.isDestroyed()) w.destroy() }        // 页面卡死时普通的关闭也要等它回应，只能强行关
  const mine = (e: Electron.IpcMainEvent) => !w.isDestroyed() && e.sender === w.webContents
  const heard = (e: Electron.IpcMainEvent) => { if (mine(e)) clearTimeout(timer) }
  const answer = (e: Electron.IpcMainEvent, ok: unknown) => { if (mine(e) && state === 'asking') { if (ok === false) { clearTimeout(timer); state = 'open' } else leave() } }
  ipcMain.on('close.heard', heard)
  ipcMain.on('close.answer', answer)
  w.on('close', e => {
    if (state === 'leaving' || w.webContents.isCrashed()) return
    e.preventDefault()
    if (state === 'asking') { if (Date.now() - since > 4000) force(); return }
    state = 'asking'; since = Date.now()
    timer = setTimeout(force, 4000)
    w.webContents.send('close.ask')
  })
  // 注销或关机：系统只给几秒钟，不等答复，让界面赶紧把编辑存下来
  w.on('query-session-end', () => w.webContents.send('close.ask'))
  w.on('closed', () => { ipcMain.off('close.heard', heard); ipcMain.off('close.answer', answer) })
}
