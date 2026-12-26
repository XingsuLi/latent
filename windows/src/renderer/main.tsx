import { render } from 'preact'
import { createEngine } from './engine/index.ts'
import { runHeadless } from './headless.ts'
import { persist, startScopes } from './model/app.ts'
import { startCommands } from './model/commands.ts'
import { setup } from './model/env.ts'
import { open, restoreLibrary } from './model/library.ts'
import { runScript } from './model/script.ts'
import { startThumbs } from './model/thumbs.ts'
import { ContentView } from './views/ContentView.tsx'
import { dropOnWindow } from './views/LibraryViews.tsx'

const api = window.latent, launch = await api.launch(), canvas = document.createElement('canvas')

async function start(): Promise<void> {
  const engine = await createEngine(canvas)
  if (launch.render) { await api.test.exit(await runHeadless(engine, api, launch.render)); return }
  document.documentElement.dataset.platform = launch.platform
  setup(api, engine, launch)
  await restoreLibrary(await api.settings.get())
  startScopes()
  startThumbs()
  startCommands()
  api.onOpenPaths(paths => void open(paths))
  api.onBeforeClose(() => {
    (document.activeElement as HTMLElement | null)?.blur()       // 键入到一半的数值也算数
    return persist()
  })
  window.addEventListener('dragover', e => e.preventDefault())
  window.addEventListener('drop', dropOnWindow)
  render(<ContentView canvas={canvas} />, document.body)
  await open(launch.open)
  if (launch.script) await runScript(launch.script)
}

start().catch(async e => {
  console.error(e)
  document.body.textContent = `无法启动：${e instanceof Error ? e.message : e}`
  document.body.className = 'fatal'
  if (launch.render) { await api.test.log(String(e?.stack ?? e)); await api.test.exit(1) }
})
