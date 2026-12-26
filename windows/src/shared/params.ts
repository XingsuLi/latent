// 一张照片的全部编辑 = 这一个对象。原图永远不被修改，撤销、复制粘贴、存盘都只是在复制/替换它。
// 字段名与 macOS 版的 EditParameters.swift 一一对应。
// 约定：除特别说明外，滑块值范围 -1...1（界面上显示为 -100...100）。

export interface Point { x: number; y: number }
export interface Size { width: number; height: number }
export interface Rect { x: number; y: number; width: number; height: number }

export interface RawParams {
  boost: number          // 0...1，默认影调曲线的强度
  boostShadow: number    // 0...2，暗部提亮的强度，1 = 默认
  lumaNR: number         // 0...1
  colorNR: number        // 0...1
  sharpness: number
  contrast: number
  detail: number
  moire: number
  localToneMap: number
  edr: number            // 0...2，高光压缩的宽容度
  gamutMapping: boolean
  lensCorrection: boolean
}
export interface LightParams {
  exposure: number       // EV，-5...5
  contrast: number; brightness: number; highlights: number; shadows: number; whites: number; blacks: number
}
export interface ColorParams { temperature: number; tint: number; vibrance: number; saturation: number }
export type CurvePoint = Point
export interface CurveSet { master: CurvePoint[]; red: CurvePoint[]; green: CurvePoint[]; blue: CurvePoint[] }
export type CurveChannel = keyof CurveSet
/** 8 个色带：红 橙 黄 绿 青 蓝 紫 洋红 */
export interface HSLParams { hue: number[]; sat: number[]; lum: number[] }
export interface Wheel { hue: number /* 0...1 */; sat: number /* 0...1 */; lum: number /* -1...1 */ }
export interface GradingParams { shadows: Wheel; midtones: Wheel; highlights: Wheel; balance: number; blending: number }
export interface BWParams { enabled: boolean; mix: number[] }
export interface DetailParams {
  sharpen: number         // 0...1
  sharpenRadius: number   // 0.5...3
  noiseReduction: number  // 0...1
  texture: number; clarity: number; dehaze: number
}
export interface EffectParams {
  vignette: number; vignetteMidpoint: number; vignetteFeather: number; vignetteRoundness: number
  grain: number; grainSize: number; fade: number; glow: number   // 都是 0...1
}
export interface OpticsParams { distortion: number; caRed: number; caBlue: number; lensVignette: number }
export interface GeometryParams {
  quarterTurns: number    // 顺时针 90° 的次数
  flipH: boolean; flipV: boolean
  straighten: number      // 度，-45...45
  perspV: number; perspH: number
  cropCenter: Point; cropSize: Size
  aspect: number | null   // 锁定的宽高比；null = 自由
}
export interface LUTParams { path: string | null; intensity: number }
export interface LocalAdjust {
  exposure: number; contrast: number; highlights: number; shadows: number
  saturation: number; temperature: number; tint: number; clarity: number
}
export interface BrushStroke {
  points: Point[]         // 原图归一化坐标，左上角为原点
  radius: number          // 以原图宽度为单位
  feather: number; flow: number; erase: boolean
}
export type MaskKind = 'linear' | 'radial' | 'brush' | 'luminance' | 'color' | 'subject'
export const maskKinds: MaskKind[] = ['linear', 'radial', 'brush', 'luminance', 'color', 'subject']
export const maskTitles: Record<MaskKind, string> = {
  linear: '线性渐变', radial: '径向渐变', brush: '画笔', luminance: '亮度范围', color: '颜色范围', subject: '主体识别',
}
export interface Mask {
  id: string; kind: MaskKind; name: string; enabled: boolean; invert: boolean; opacity: number
  p0: Point; p1: Point                                   // 线性渐变：p0 处效果最强，p1 处为零
  center: Point; rx: number; ry: number; angle: number   // 径向渐变：半径以原图宽度为单位
  feather: number
  strokes: BrushStroke[]
  lumLo: number; lumHi: number; rangeFeather: number     // 亮度范围
  targetR: number; targetG: number; targetB: number      // 颜色范围（gamma 编码的 RGB）
  tolerance: number
  adj: LocalAdjust
}
export interface Spot {
  id: string; center: Point; source: Point
  radius: number          // 以原图宽度为单位
  feather: number; heal: boolean; opacity: number
}
export interface EditParameters {
  raw: RawParams; light: LightParams; color: ColorParams; curves: CurveSet; hsl: HSLParams
  grading: GradingParams; bw: BWParams; detail: DetailParams; effects: EffectParams; optics: OpticsParams
  geometry: GeometryParams; lut: LUTParams; masks: Mask[]; spots: Spot[]
}
export interface HistoryEntry { id: string; label: string; params: EditParameters }
export interface EditDocument { history: HistoryEntry[]; historyIndex: number }

const zeros = () => [0, 0, 0, 0, 0, 0, 0, 0]
const identity = (): CurvePoint[] => [{ x: 0, y: 0 }, { x: 1, y: 1 }]

export const defaults = {
  raw: (): RawParams => ({
    boost: 1, boostShadow: 1, lumaNR: 0, colorNR: 0, sharpness: 0, contrast: 0, detail: 0, moire: 0,
    localToneMap: 0, edr: 0, gamutMapping: true, lensCorrection: true,
  }),
  light: (): LightParams => ({ exposure: 0, contrast: 0, brightness: 0, highlights: 0, shadows: 0, whites: 0, blacks: 0 }),
  color: (): ColorParams => ({ temperature: 0, tint: 0, vibrance: 0, saturation: 0 }),
  curves: (): CurveSet => ({ master: identity(), red: identity(), green: identity(), blue: identity() }),
  hsl: (): HSLParams => ({ hue: zeros(), sat: zeros(), lum: zeros() }),
  wheel: (): Wheel => ({ hue: 0, sat: 0, lum: 0 }),
  grading: (): GradingParams => ({
    shadows: defaults.wheel(), midtones: defaults.wheel(), highlights: defaults.wheel(), balance: 0, blending: 0.5,
  }),
  bw: (): BWParams => ({ enabled: false, mix: zeros() }),
  detail: (): DetailParams => ({ sharpen: 0, sharpenRadius: 1, noiseReduction: 0, texture: 0, clarity: 0, dehaze: 0 }),
  effects: (): EffectParams => ({
    vignette: 0, vignetteMidpoint: 0.5, vignetteFeather: 0.7, vignetteRoundness: 0, grain: 0, grainSize: 0.3, fade: 0, glow: 0,
  }),
  optics: (): OpticsParams => ({ distortion: 0, caRed: 0, caBlue: 0, lensVignette: 0 }),
  geometry: (): GeometryParams => ({
    quarterTurns: 0, flipH: false, flipV: false, straighten: 0, perspV: 0, perspH: 0,
    cropCenter: { x: 0.5, y: 0.5 }, cropSize: { width: 1, height: 1 }, aspect: null,
  }),
  lut: (): LUTParams => ({ path: null, intensity: 1 }),
  adj: (): LocalAdjust => ({
    exposure: 0, contrast: 0, highlights: 0, shadows: 0, saturation: 0, temperature: 0, tint: 0, clarity: 0,
  }),
  mask: (kind: MaskKind, name: string): Mask => ({
    id: crypto.randomUUID(), kind, name, enabled: true, invert: false, opacity: 1,
    p0: { x: 0.5, y: 0.25 }, p1: { x: 0.5, y: 0.6 },
    center: { x: 0.5, y: 0.5 }, rx: 0.25, ry: 0.18, angle: 0, feather: 0.5,
    strokes: [], lumLo: 0, lumHi: 0.4, rangeFeather: 0.15,
    targetR: 0.3, targetG: 0.5, targetB: 0.8, tolerance: 0.12, adj: defaults.adj(),
  }),
  stroke: (): BrushStroke => ({ points: [], radius: 0.05, feather: 0.6, flow: 0.6, erase: false }),
  spot: (center: Point, source: Point): Spot => ({
    id: crypto.randomUUID(), center, source, radius: 0.02, feather: 0.4, heal: true, opacity: 1,
  }),
  params: (): EditParameters => ({
    raw: defaults.raw(), light: defaults.light(), color: defaults.color(), curves: defaults.curves(), hsl: defaults.hsl(),
    grading: defaults.grading(), bw: defaults.bw(), detail: defaults.detail(), effects: defaults.effects(),
    optics: defaults.optics(), geometry: defaults.geometry(), lut: defaults.lut(), masks: [], spots: [],
  }),
}

/** 深比较。参数对象只含普通对象、数组、数字、字符串、布尔和 null。 */
export function same(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== 'object' || typeof b !== 'object' || !a || !b) return a === b   // 让 0 与 -0 相等
  if (Array.isArray(a) !== Array.isArray(b)) return false
  const ka = Object.keys(a), kb = Object.keys(b)
  return ka.length === kb.length && ka.every(k => same((a as any)[k], (b as any)[k]))
}

export function clone<T>(v: T): T { return structuredClone(v) }

/** 把另一份参数里的"风格"部分（影调、色彩、效果）拷过来，保留自己的几何、蒙版、修复和 RAW 解码设置。 */
export function adoptLook(p: EditParameters, from: EditParameters): EditParameters {
  const { light, color, curves, hsl, grading, bw, detail, effects, lut } = clone(from)
  return { ...p, light, color, curves, hsl, grading, bw, detail, effects, lut }
}

/** 读旧存档时补齐缺少的字段，并丢掉类型不对的值，这样以后新增参数不会让旧记录打不开。 */
export function normalize(input: unknown, pool: unknown[] = [], seen = new Map<unknown, BrushStroke>()): EditParameters {
  const fill = (def: any, v: any): any => {
    if (Array.isArray(def)) return Array.isArray(v) && v.length === def.length && v.every(n => Number.isFinite(n)) ? v : def
    if (def && typeof def === 'object') {
      const o: any = {}
      for (const k of Object.keys(def)) o[k] = fill(def[k], v && typeof v === 'object' ? v[k] : undefined)
      return o
    }
    if (typeof def === 'number') return Number.isFinite(v) ? v : def
    return typeof v === typeof def ? v : def
  }
  const points = (v: any): Point[] => (Array.isArray(v) ? v : [])
    .filter(p => p && Number.isFinite(p.x) && Number.isFinite(p.y)).map(p => ({ x: p.x, y: p.y }))
  const src: any = input && typeof input === 'object' ? input : {}
  const out = defaults.params()
  for (const k of ['raw', 'light', 'color', 'hsl', 'grading', 'bw', 'detail', 'effects', 'optics'] as const) {
    (out as any)[k] = fill(out[k], src[k])
  }
  for (const k of ['master', 'red', 'green', 'blue'] as const) {
    const p = points(src.curves?.[k])
    if (p.length >= 2) out.curves[k] = p
  }
  const { aspect: _, ...geo } = out.geometry
  out.geometry = { ...fill(geo, src.geometry), aspect: Number.isFinite(src.geometry?.aspect) ? src.geometry.aspect : null }
  out.lut = {
    path: typeof src.lut?.path === 'string' ? src.lut.path : null,
    intensity: Number.isFinite(src.lut?.intensity) ? src.lut.intensity : 1,
  }
  out.masks = (Array.isArray(src.masks) ? src.masks : []).filter((m: any) => m && maskKinds.includes(m.kind)).map((m: any) => {
    const { strokes: _s, ...rest } = defaults.mask(m.kind, String(m.name ?? maskTitles[m.kind as MaskKind]))
    const strokes = (Array.isArray(m.strokes) ? m.strokes : []).map((v: any) => {
      const s: any = typeof v === 'number' ? pool[v] : v, known = seen.get(s)
      if (known) return known
      const { points: _p, ...st } = defaults.stroke(), out = { ...fill(st, s), points: points(s?.points) }
      seen.set(s, out)
      return out
    }).filter((s: BrushStroke) => s.points.length > 0)
    return { ...fill(rest, m), strokes }
  })
  out.spots = (Array.isArray(src.spots) ? src.spots : [])
    .filter((s: any) => points([s?.center]).length && points([s?.source]).length)
    .map((s: any) => fill(defaults.spot(s.center, s.source), s))
  return out
}
