import { render } from 'preact'
import { createEngine } from './engine/index.ts'
import { runHeadless } from './headless.ts'
import { persist, startScopes } from './model/app.ts'
import { startCommands } from './model/commands.ts'
import { setup, sleep } from './model/env.ts'
import { open, restoreLibrary } from './model/library.ts'
import { runScript } from './model/script.ts'
import { startThumbs } from './model/thumbs.ts'
import { ContentView } from './views/ContentView.tsx'
import { dropOnWindow } from './views/LibraryViews.tsx'

const api = window.latent, early: string[] = []
let started = false
// 启动还没完成时，用户可能又从资源管理器双击了一张：先记下，准备好了再打开
api.onOpenPaths(paths => { if (started) void open(paths); else early.push(...paths) })
const launch = await api.launch(), canvas = document.createElement('canvas')

async function start(): Promise<void> {
  const engine = await createEngine(canvas)
  if (launch.render) { await api.test.exit(await runHeadless(engine, api, launch.render)); return }
  document.documentElement.dataset.platform = launch.platform
  setup(api, engine, launch)
  // 图库里有连不上的网络盘时要等到超时。不让它挡住界面，剩下的在后台继续恢复
  await Promise.race([restoreLibrary(await api.settings.get()), sleep(400)])
  startScopes()
  startThumbs()
  startCommands()
  api.onBeforeClose(() => {
    (document.activeElement as HTMLElement | null)?.blur()       // 键入到一半的数值也算数
    return persist()
  })
  window.addEventListener('dragover', e => e.preventDefault())
  window.addEventListener('drop', dropOnWindow)
  render(<ContentView canvas={canvas} />, document.body)
  started = true
  await open([...launch.open, ...early])
  if (launch.script) await runScript(launch.script)
}

start().catch(async e => {
  console.error(e)
  document.body.textContent = `无法启动：${e instanceof Error ? e.message : e}`
  document.body.className = 'fatal'
  if (launch.render) { await api.test.log(String(e?.stack ?? e)); await api.test.exit(1) }
})
