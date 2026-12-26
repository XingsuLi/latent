// 界面的全部状态。每一项是一个 signal，组件只在自己读到的那几项变化时重画：
// 拖滑块时 params 每帧都在变，胶片条和文件夹树完全不受影响。
import { batch, computed, signal } from '@preact/signals'
import { defaultSettings, type PhotoEntry, type Settings, type Viewport } from '../../shared/api.ts'
import { mat3, resolveGeometry } from '../../shared/geometry.ts'
import { defaults, type EditParameters, type HistoryEntry, type Mask, type Point, type Size, type Spot } from '../../shared/params.ts'
import type { Photo, PreviewMode, RenderOptions, ScopeData } from '../engine/types.ts'
import { api } from './env.ts'

export type Tool = 'adjust' | 'crop' | 'mask' | 'heal'
export const toolTitles: Record<Tool, string> = { adjust: '调整', crop: '裁剪', mask: '蒙版', heal: '修复' }
export const tools = Object.keys(toolTitles) as Tool[]
/** 右侧面板显示什么：当前工具的参数、历史记录、还是照片信息 */
export type SidePane = 'tools' | 'history' | 'info'

// ---------- 图库 ----------

export const roots = signal<string[]>([])
export const currentFolder = signal<string | null>(null)
/** 点了文件夹、内容还没读回来的那一小会儿，先把它标成选中 */
export const pendingFolder = signal<string | null>(null)
export const expanded = signal<ReadonlySet<string>>(new Set())
export const libraryVersion = signal(0)
export const browsing = signal(true)
export const sidePane = signal<SidePane>('tools')
export const newFolderParent = signal<string | null>(null)
export const items = signal<PhotoEntry[]>([])
export const itemIndex = computed(() => new Map(items.value.map((p, i) => [p.path, i])))
export const edited = signal<ReadonlySet<string>>(new Set())

// ---------- 会记住的界面设置 ----------

export const thumbSize = signal(defaultSettings.thumbSize)
export const sidebarVisible = signal(defaultSettings.sidebarVisible)
export const waveform = signal(defaultSettings.waveform)
export const sections = signal<Record<string, boolean>>({})

export function saveSettings(patch: Partial<Settings>): void {
  void api.settings.set(patch).catch(e => console.error('设置保存失败', e))
}

// ---------- 当前照片 ----------

export const currentPath = signal<string | null>(null)
/** 解码完成、可以编辑的照片。刚点开、还在后台解码时为 null，此时 opening 为 true、画布先显示预览图。 */
export const source = signal<Photo | null>(null)
export const opening = signal(false)
/** RAW 里相机写好的预览图（blob URL）。没有时画布先显示缩略图 */
export const embedded = signal<string | null>(null)
/** 渲染引擎已经画出了当前照片，可以撤掉预览图了 */
export const drawn = signal(false)
export const lastPhoto = signal<Photo | null>(null)
export const isOpen = computed(() => source.value !== null || opening.value)
export const editing = computed(() => !browsing.value && isOpen.value)
/** 参数面板用来决定显示哪些控件：解码期间沿用上一张的，免得面板来回跳 */
export const panelPhoto = computed(() => source.value ?? (opening.value ? lastPhoto.value : null))
export const params = signal<EditParameters>(defaults.params())
export const history = signal<HistoryEntry[]>([])
export const historyIndex = signal(0)
export const canUndo = computed(() => historyIndex.value > 0)
export const canRedo = computed(() => historyIndex.value < history.value.length - 1)

let lastEdit = -Infinity
/** 用户刚刚还在调整：后台的预读和缩略图先别抢 GPU */
export const activeWithin = (ms: number) => performance.now() - lastEdit < ms
export const resetActivity = () => { lastEdit = -Infinity }

/** 修改参数的唯一入口。f 返回的新对象与旧的共享没动过的部分。照片还没载入好时不做任何事。 */
export function edit(f: (p: EditParameters) => EditParameters): void {
  if (!source.value) return
  lastEdit = performance.now()
  params.value = f(params.value)
}

/** EditParameters 里所有数值字段的路径，例如 'light.exposure' */
type Paths<T> = { [K in keyof T & string]:
  T[K] extends number ? K : T[K] extends unknown[] ? never : T[K] extends object ? `${K}.${Paths<T[K]>}` : never }[keyof T & string]
export type NumberPath = Paths<EditParameters> | `hsl.${'hue' | 'sat' | 'lum'}.${number}` | `bw.mix.${number}`

export const getIn = (o: unknown, path: string): any => path.split('.').reduce((v: any, k) => v?.[k], o)
export function setIn<T>(o: T, path: string, value: unknown): T {
  const [head, ...rest] = path.split('.')
  const copy: any = Array.isArray(o) ? [...o] : { ...o }
  copy[head] = rest.length ? setIn(copy[head], rest.join('.'), value) : value
  return copy
}

export const updateMask = (id: string, patch: Partial<Mask>) =>
  edit(p => ({ ...p, masks: p.masks.map(m => m.id === id ? { ...m, ...patch } : m) }))
export const updateSpot = (id: string, patch: Partial<Spot>) =>
  edit(p => ({ ...p, spots: p.spots.map(s => s.id === id ? { ...s, ...patch } : s) }))

// ---------- 工具状态 ----------

export const tool = signal<Tool>('adjust')
/** 用户这次裁剪时点了"自由"。换照片或离开裁剪工具后恢复默认（锁定原始比例） */
export const cropFree = signal(false)
export const selectedMask = signal<string | null>(null)
export const showMaskOverlay = signal(true)
export const brushSize = signal(0.05)
export const brushFeather = signal(0.6)
export const brushFlow = signal(0.6)
export const brushErase = signal(false)
export const spotRadius = signal(0.015)
export const spotHeal = signal(true)
export const selectedSpot = signal<string | null>(null)
export const subjectBusy = signal(false)

export function setTool(t: Tool): void {
  batch(() => {
    cropFree.value = false
    if ((t === 'crop') !== (tool.value === 'crop')) { zoom.value = null; center.value = { x: 0.5, y: 0.5 } }
    tool.value = t
    sidePane.value = 'tools'
  })
}

export const currentMask = computed(() => params.value.masks.find(m => m.id === selectedMask.value) ?? null)

// ---------- 面板数据 ----------

export const scopes = signal<ScopeData | null>(null)
export const clipboard = signal<EditParameters | null>(null)
export const status = signal<string | null>(null)
export const showExport = signal(false)
export const exportProgress = signal<number | null>(null)

let statusTimer = 0
export function flash(text: string): void {
  status.value = text
  clearTimeout(statusTimer)
  statusTimer = window.setTimeout(() => { status.value = null }, 2500)
}

// ---------- 画面与视口 ----------

export const showOriginal = signal(false)      // 按住照片（或按住 \ 键）时为 true
export const preview = signal<PreviewMode>('normal')
export const clipWarning = signal(false)
export const zoom = signal<number | null>(null)
export const center = signal<Point>({ x: 0.5, y: 0.5 })
export const viewSize = signal<Size>({ width: 900, height: 600 })
export const dpr = signal(window.devicePixelRatio)
export const cursor = signal<Point | null>(null)

const geometry = computed(() => params.value.geometry)
export const geo = computed(() => source.value ? resolveGeometry(geometry.value, source.value.fullSize) : null)

/** 裁剪时实际锁定的宽高比，null = 自由。没指定过比例、裁剪框也还是原始形状的照片，默认锁定原始比例；
 *  已经自由裁剪过的照片保持自由。 */
export const cropAspect = computed(() => {
  const g = geometry.value
  if (g.aspect !== null) return g.aspect
  if (cropFree.value || Math.abs(g.cropSize.width - g.cropSize.height) >= 1e-6 || !geo.value) return null
  return geo.value.preSize.width / geo.value.preSize.height
})

export const fitPadding = computed(() => tool.value === 'crop' ? 0.84 : 0.95)
const outSize = computed<Size>(() => {
  if (!geo.value) return { width: 1, height: 1 }
  return tool.value === 'crop' ? geo.value.displaySize : geo.value.outputSize
})
export const fitZoom = computed(() => {
  const o = outSize.value, v = viewSize.value
  return Math.max(Math.min(v.width / o.width, v.height / o.height) * fitPadding.value, 1e-4)
})
export const viewport = computed<Viewport>(() => ({
  pane: { x: 0, y: 0, ...viewSize.value }, outSize: outSize.value, zoom: zoom.value ?? fitZoom.value, center: center.value,
}))
export const zoomPercent = computed(() => Math.round(viewport.value.zoom * dpr.value * 100))

export const toView = (vp: Viewport, n: Point): Point => ({
  x: vp.pane.x + vp.pane.width / 2 + (n.x - vp.center.x) * vp.outSize.width * vp.zoom,
  y: vp.pane.y + vp.pane.height / 2 + (n.y - vp.center.y) * vp.outSize.height * vp.zoom,
})
export const toNorm = (vp: Viewport, v: Point): Point => ({
  x: vp.center.x + (v.x - vp.pane.x - vp.pane.width / 2) / (vp.outSize.width * vp.zoom),
  y: vp.center.y + (v.y - vp.pane.y - vp.pane.height / 2) / (vp.outSize.height * vp.zoom),
})

/** 视图坐标 ↔ 原图归一化坐标（经过几何变换矩阵及其逆矩阵） */
export interface CanvasMap {
  vp: Viewport
  size: Size
  toView(p: Point): Point
  toSource(v: Point): Point
  /** 原图中"以图宽为单位"的长度在屏幕上大约是多少 CSS 像素 */
  length(widthUnits: number): number
}
export const canvasMap = computed<CanvasMap | null>(() => {
  const g = geo.value, vp = viewport.value
  if (!g) return null
  const m = tool.value === 'crop' ? g.toDisplay : g.toOutput, inv = mat3.inverse(m), size = g.srcSize
  return {
    vp, size,
    toView(p) {
      const o = mat3.apply(m, { x: p.x * size.width, y: p.y * size.height })
      return toView(vp, { x: o.x / vp.outSize.width, y: o.y / vp.outSize.height })
    },
    toSource(v) {
      const n = toNorm(vp, v), s = mat3.apply(inv, { x: n.x * vp.outSize.width, y: n.y * vp.outSize.height })
      return { x: s.x / size.width, y: s.y / size.height }
    },
    length: u => u * size.width * vp.zoom,
  }
})

export function setZoom(percent: number | null): void {
  batch(() => {
    zoom.value = percent === null ? null : percent / 100 / dpr.value
    if (percent === null) center.value = { x: 0.5, y: 0.5 }
  })
}

const clampCenter = (c: Point): Point => ({ x: Math.min(Math.max(c.x, 0), 1), y: Math.min(Math.max(c.y, 0), 1) })

/** 缩放到 z，并让视图坐标 at 处的那个像素保持在原地 */
function zoomAround(z: number, at: Point): void {
  const vp = viewport.value, n = toNorm(vp, at)
  batch(() => {
    zoom.value = z
    center.value = clampCenter({
      x: n.x - (at.x - vp.pane.width / 2) / (vp.outSize.width * z),
      y: n.y - (at.y - vp.pane.height / 2) / (vp.outSize.height * z),
    })
  })
}

export function zoomBy(factor: number, at: Point): void {
  if (!source.value) return
  const now = viewport.value.zoom, fit = fitZoom.value
  const z = Math.min(Math.max(now * factor, fit * 0.5), 16 / dpr.value)
  if (z <= fit * 1.02 && factor < 1 && zoom.value !== null && now >= fit) setZoom(null)
  else zoomAround(z, at)
}
export function zoomTo(percent: number, at: Point): void {
  if (source.value) zoomAround(percent / 100 / dpr.value, at)
}
export function pan(dx: number, dy: number): void {
  if (!source.value) return
  const vp = viewport.value
  center.value = clampCenter({
    x: center.value.x - dx / (vp.outSize.width * vp.zoom), y: center.value.y - dy / (vp.outSize.height * vp.zoom),
  })
}

export function renderOptions(): RenderOptions {
  const crop = tool.value === 'crop', plain = crop || showOriginal.value
  return {
    uncropped: crop,
    original: !crop && showOriginal.value,
    overlayMask: !plain && tool.value === 'mask' && showMaskOverlay.value ? selectedMask.value : null,
    preview: plain ? 'normal' : preview.value,
    clipHi: !plain && clipWarning.value,
    clipLo: !plain && clipWarning.value,
  }
}
