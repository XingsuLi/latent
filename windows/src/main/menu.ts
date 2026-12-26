import { Menu, app, dialog, shell, type BrowserWindow, type MenuItemConstructorOptions } from 'electron'
import path from 'node:path'
import type { MenuCommand } from '../shared/api.ts'

/** 与 macOS 版相同的菜单。窗口的标题栏是自绘的，看不到菜单栏，但快捷键照样由它响应；点标题栏上的菜单按钮时整个弹出来。 */
export function buildMenu(window: () => BrowserWindow | null): Menu {
  const cmd = (label: string, command: MenuCommand, accelerator?: string, more: MenuItemConstructorOptions = {}): MenuItemConstructorOptions =>
    ({ label, accelerator, click: () => window()?.webContents.send('menu', command), ...more })
  const line: MenuItemConstructorOptions = { type: 'separator' }
  const mac = process.platform === 'darwin'
  return Menu.buildFromTemplate([
    ...(mac ? [{ role: 'appMenu' } as MenuItemConstructorOptions] : []),
    { label: '文件', submenu: [
      cmd('打开…', 'open', 'CmdOrCtrl+O'),
      cmd('添加文件夹到图库…', 'addFolder', 'CmdOrCtrl+Shift+O'),
      cmd('导出…', 'export', 'CmdOrCtrl+E'),
      ...(mac ? [] : [line, { label: '退出', role: 'quit' } as MenuItemConstructorOptions]),
    ] },
    { label: '编辑', submenu: [
      cmd('撤销', 'undo', 'CmdOrCtrl+Z'),
      cmd('重做', 'redo', 'CmdOrCtrl+Shift+Z'),
      cmd('重做', 'redo', 'CmdOrCtrl+Y', { visible: false }),
      line,
      { label: '剪切', role: 'cut' }, { label: '复制', role: 'copy' }, { label: '粘贴', role: 'paste' }, { label: '全选', role: 'selectAll' },
      line,
      cmd('复制调整', 'copyEdits', 'CmdOrCtrl+Shift+C'),
      cmd('粘贴调整', 'pasteEdits', 'CmdOrCtrl+Shift+V'),
      cmd('全部重置', 'resetAll', 'CmdOrCtrl+Shift+R'),
    ] },
    { label: '画面', submenu: [
      cmd('图库 / 编辑', 'toggleLibrary', 'CmdOrCtrl+L'),
      line,
      cmd('适应窗口', 'zoomFit', 'CmdOrCtrl+0'),
      cmd('100%', 'zoom100', 'CmdOrCtrl+1'),
      cmd('200%', 'zoom200', 'CmdOrCtrl+2'),
      cmd('放大', 'zoomIn', 'CmdOrCtrl+='),
      cmd('缩小', 'zoomOut', 'CmdOrCtrl+-'),
      line,
      cmd('溢出警告', 'clipWarning', 'CmdOrCtrl+J'),
      { label: '预览模式', submenu: [
        cmd('正常', 'preview.normal'), cmd('峰值对焦', 'preview.peaking'), cmd('伪色曝光', 'preview.falseColor'),
        cmd('红色通道', 'preview.red'), cmd('绿色通道', 'preview.green'), cmd('蓝色通道', 'preview.blue'), cmd('亮度', 'preview.luma'),
      ] },
      line,
      cmd('上一张', 'previous', 'CmdOrCtrl+['),
      cmd('下一张', 'next', 'CmdOrCtrl+]'),
    ] },
    { label: '工具', submenu: [
      cmd('调整', 'tool.adjust', 'CmdOrCtrl+Alt+1'), cmd('裁剪', 'tool.crop', 'CmdOrCtrl+Alt+2'),
      cmd('蒙版', 'tool.mask', 'CmdOrCtrl+Alt+3'), cmd('修复', 'tool.heal', 'CmdOrCtrl+Alt+4'),
    ] },
    { label: '帮助', submenu: [
      { label: `关于 Latent ${app.getVersion()}`, click: () => about(window()) },
      { label: '第三方许可', click: () => void shell.openPath(notices()) },
    ] },
  ])
}

const notices = () => app.isPackaged ? path.join(process.resourcesPath, 'THIRD-PARTY-NOTICES.txt') : path.join(app.getAppPath(), 'build/THIRD-PARTY-NOTICES.txt')

function about(w: BrowserWindow | null): void {
  const options = {
    type: 'info' as const, title: '关于 Latent', message: `Latent ${app.getVersion()}`, buttons: ['好'], noLink: true,
    detail: `非破坏性照片编辑器\n\nElectron ${process.versions.electron} · Chromium ${process.versions.chrome}`,
  }
  void (w ? dialog.showMessageBox(w, options) : dialog.showMessageBox(options))
}
