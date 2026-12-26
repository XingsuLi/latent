import type { LatentAPI, LaunchInfo } from '../../shared/api.ts'
import type { Engine } from '../engine/types.ts'

// 启动时由 main.tsx 填好，之后整个界面都从这里取
export let api: LatentAPI
export let engine: Engine
export let launch: LaunchInfo

export function setup(a: LatentAPI, e: Engine, l: LaunchInfo): void { api = a; engine = e; launch = l }

/** 快捷键提示：界面统一写 Ctrl，只有在 Mac 上调试时才换成 ⌘ */
export const shortcut = (keys: string) =>
  launch.platform === 'darwin' ? keys.replace('Ctrl+', '⌘').replace('Shift+', '⇧') : keys

export const errorText = (e: unknown) => e instanceof Error ? e.message : String(e)

export const debugLog = (text: string) => { if (launch.debug) console.log(text) }

export const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms))
