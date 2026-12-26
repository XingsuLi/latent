import { useComputed, useSignal } from '@preact/signals'
import { kelvin } from '../../shared/color.ts'
import { sampleCurve } from '../../shared/curve.ts'
import { defaults, same, type CurveChannel, type Point, type Wheel } from '../../shared/params.ts'
import type { ScopeData } from '../engine/types.ts'
import { commit, loadLUT } from '../model/app.ts'
import { startDrag } from '../model/gesture.ts'
import { basename } from '../model/paths.ts'
import { clipWarning, edit, panelPhoto, params, saveSettings, scopes, setIn, waveform } from '../model/state.ts'
import {
  bandColors, bandNames, Hint, IconButton, PanelSection, Plot, PSlider, Segmented, temperatureTrack, tintTrack, Toggle, Track,
} from './Controls.tsx'

type Group = 'light' | 'color' | 'curves' | 'hsl' | 'grading' | 'bw' | 'detail' | 'effects' | 'optics' | 'lut'

/** 面板分区对应的那一组参数：是否改过、怎么重置。整组分两步取，别的分区在拖动时这里不重新比较 */
function useGroup<K extends Group>(key: K, label: string) {
  const value = useComputed(() => params.value[key])
  return {
    value,
    modified: useComputed(() => !same(value.value, defaults[key]())),
    reset: () => { edit(p => ({ ...p, [key]: defaults[key]() })); commit(label) },
  }
}

export function AdjustPanel() {
  const raw = useComputed(() => panelPhoto.value?.info.isRAW === true)
  return (
    <div class="panel-scroll">
      <LightSection />
      <ColorSection />
      <CurvesSection />
      <HSLSection />
      <GradingSection />
      <BWSection />
      <DetailSection />
      <EffectsSection />
      <OpticsSection />
      {raw.value && <RawSection />}
      <LUTSection />
    </div>
  )
}

function LightSection() {
  const { modified, reset } = useGroup('light', '重置光线')
  return (
    <PanelSection title="光线" modified={modified} reset={reset}>
      <PSlider title="曝光" path="light.exposure" range={[-5, 5]} scale={1} digits={2} suffix=" EV" />
      <PSlider title="对比度" path="light.contrast" />
      <PSlider title="亮度" path="light.brightness" />
      <PSlider title="高光" path="light.highlights" />
      <PSlider title="阴影" path="light.shadows" />
      <PSlider title="白色" path="light.whites" />
      <PSlider title="黑色" path="light.blacks" />
    </PanelSection>
  )
}

function ColorSection() {
  const { modified, reset } = useGroup('color', '重置色彩')
  return (
    <PanelSection title="色彩" modified={modified} reset={reset}>
      <PSlider title="色温" path="color.temperature" gradient={temperatureTrack} />
      <KelvinHint />
      <PSlider title="色调" path="color.tint" gradient={tintTrack} />
      <PSlider title="自然饱和度" path="color.vibrance" />
      <PSlider title="饱和度" path="color.saturation" />
    </PanelSection>
  )
}
function KelvinHint() {
  const text = useComputed(() => {
    const raw = panelPhoto.value?.info.raw
    return raw && `RAW 白平衡：${Math.trunc(kelvin(raw, params.value.color.temperature))} K（拍摄时 ${Math.trunc(raw.asShotTemp)} K）`
  })
  return text.value ? <Hint>{text}</Hint> : null
}

// ---------- 曲线 ----------

function CurvesSection() {
  const { modified, reset } = useGroup('curves', '重置曲线')
  return (
    <PanelSection title="曲线" modified={modified} reset={reset}>
      <CurveEditor />
      <Hint>点击曲线添加控制点并拖动；把控制点拖出方框即可删除。</Hint>
    </PanelSection>
  )
}

const channels: [CurveChannel, string][] = [['master', 'RGB'], ['red', '红'], ['green', '绿'], ['blue', '蓝']]
const channelTint: Record<CurveChannel, string> = { master: '#fff', red: '#ff453a', green: '#32d74b', blue: 'rgb(89 140 255)' }

function CurveEditor() {
  const channel = useSignal<CurveChannel>('master')
  const points = useComputed(() => params.value.curves[channel.value])
  const setPoints = (v: Point[]) => edit(p => ({ ...p, curves: { ...p.curves, [channel.value]: v } }))

  function draw(ctx: CanvasRenderingContext2D, w: number, h: number): void {
    const tint = channelTint[channel.value], line = (color: string, width: number) => { ctx.strokeStyle = color; ctx.lineWidth = width; ctx.stroke() }
    ctx.beginPath()
    for (const t of [0.25, 0.5, 0.75]) { ctx.moveTo(w * t, 0); ctx.lineTo(w * t, h); ctx.moveTo(0, h * t); ctx.lineTo(w, h * t) }
    line('rgb(255 255 255 / .1)', 0.5)
    const data = scopes.value
    if (data) {
      const levels = channel.value === 'master' ? data.luma : data[channel.value]
      ctx.beginPath()
      ctx.moveTo(0, h)
      levels.forEach((v, i) => ctx.lineTo(i / 255 * w, h * (1 - v * 0.9)))
      ctx.lineTo(w, h)
      ctx.globalAlpha = 0.14; ctx.fillStyle = tint; ctx.fill(); ctx.globalAlpha = 1
    }
    ctx.beginPath(); ctx.moveTo(0, h); ctx.lineTo(w, 0)
    ctx.setLineDash([3, 3]); line('rgb(255 255 255 / .18)', 0.7); ctx.setLineDash([])
    ctx.beginPath()
    sampleCurve(points.value, 128).forEach((v, i) => ctx.lineTo(i / 127 * w, h * (1 - v)))
    line(tint, 1.6)
    for (const p of points.value) for (const [r, color] of [[4.5, '#000'], [3.5, tint]] as const) {
      ctx.beginPath(); ctx.arc(p.x * w, (1 - p.y) * h, r, 0, 2 * Math.PI); ctx.fillStyle = color; ctx.fill()
    }
  }

  function down(e: PointerEvent): void {
    if (e.button !== 0) return
    const box = (e.currentTarget as Element).getBoundingClientRect()
    const place = (m: PointerEvent) => ({ x: m.clientX - box.left, y: m.clientY - box.top })
    const value = (q: Point) => ({
      x: Math.min(Math.max(q.x / box.width, 0), 1), y: Math.min(Math.max(1 - q.y / box.height, 0), 1),
    })
    const at = place(e), distance = (p: Point) => Math.hypot(p.x * box.width - at.x, (1 - p.y) * box.height - at.y)
    const near = points.value.map(distance), hit = near.indexOf(Math.min(...near))
    let index = hit
    if (near[hit] >= 14) {
      const p = value(at), after = points.value.findIndex(q => q.x > p.x)
      index = after < 0 ? points.value.length : after
      setPoints(points.value.toSpliced(index, 0, p))
    }
    let last = at
    const move = (m: PointerEvent) => {
      last = place(m)
      const p = value(last), all = points.value
      const lo = index > 0 ? all[index - 1].x + 0.01 : 0, hi = index < all.length - 1 ? all[index + 1].x - 0.01 : 1
      setPoints(all.with(index, { x: Math.min(Math.max(p.x, lo), Math.max(lo, hi)), y: p.y }))
    }
    move(e)
    startDrag(e, { move, end(aborted) {
      if (aborted) return
      const outside = last.x < -24 || last.y < -24 || last.x > box.width + 24 || last.y > box.height + 24
      if (outside && index > 0 && index < points.value.length - 1) setPoints(points.value.toSpliced(index, 1))
      commit('曲线')
    } })
  }

  return (
    <>
      <Segmented label="通道" options={channels} value={channel.value} set={v => { channel.value = v }} />
      <Plot class="curve" draw={draw} onPointerDown={down} role="img" aria-label="曲线编辑器" />
    </>
  )
}

// ---------- HSL ----------

type HSLMode = 'sat' | 'hue' | 'lum'

function HSLSection() {
  const { modified, reset } = useGroup('hsl', '重置 HSL')
  const mode = useSignal<HSLMode>('sat'), bw = useComputed(() => params.value.bw.enabled)
  const gradient = (i: number) => mode.value === 'hue' ? [bandColors[(i + 7) % 8], bandColors[i], bandColors[(i + 1) % 8]].join()
    : mode.value === 'sat' ? `#98989d, ${bandColors[i]}` : `black, ${bandColors[i]}, white`
  return (
    <PanelSection title="HSL 分色" modified={modified} reset={reset}>
      <Segmented<HSLMode> label="调整" options={[['sat', '饱和度'], ['hue', '色相'], ['lum', '明度']]} value={mode.value}
        set={v => { mode.value = v }} />
      {bandNames.map((name, i) => <PSlider key={mode.value + i} title={name} label={`HSL ${name}`} path={`hsl.${mode.value}.${i}`}
        gradient={gradient(i)} />)}
      {bw.value && <Hint>黑白模式已开启，HSL 暂不生效（请用下方的黑白混合器）。</Hint>}
    </PanelSection>
  )
}

// ---------- 色彩分级 ----------

function GradingSection() {
  const { modified, reset } = useGroup('grading', '重置色彩分级')
  return (
    <PanelSection title="色彩分级" modified={modified} reset={reset}>
      <div class="wheels">
        <WheelControl title="阴影" zone="shadows" />
        <WheelControl title="中间调" zone="midtones" />
        <WheelControl title="高光" zone="highlights" />
      </div>
      <PSlider title="平衡" path="grading.balance" />
      <PSlider title="混合" path="grading.blending" range={[0, 1]} def={0.5} />
    </PanelSection>
  )
}

function WheelControl({ title, zone }: { title: string; zone: 'shadows' | 'midtones' | 'highlights' }) {
  const wheel = useComputed(() => params.value.grading[zone]), { hue, sat, lum } = wheel.value
  const set = (patch: Partial<Wheel>) => edit(p => setIn(p, `grading.${zone}`, { ...p.grading[zone], ...patch }))
  const end = () => commit(`分级：${title}`)
  function down(e: PointerEvent): void {
    if (e.button !== 0) return
    const box = (e.currentTarget as Element).getBoundingClientRect(), r = box.width / 2
    const move = (m: PointerEvent) => {
      const dx = m.clientX - box.left - r, dy = m.clientY - box.top - r, turn = Math.atan2(dy, dx) / (2 * Math.PI)
      set({ hue: turn < 0 ? turn + 1 : turn, sat: Math.min(Math.hypot(dx, dy) / (r - 5), 1) })
    }
    move(e)
    startDrag(e, { move, end: aborted => { if (!aborted) end() } })
  }
  const a = hue * 2 * Math.PI, at = (v: number) => `calc(50% + ${v * sat} * (50% - 5px))`
  return (
    <div class="wheel">
      <div class="wheel-disc" onPointerDown={down} onDblClick={() => { set({ hue: 0, sat: 0 }); end() }} title="拖动选择色相和饱和度，双击复位">
        <i style={{ left: at(Math.cos(a)), top: at(Math.sin(a)) }} />
      </div>
      <span>{title}</span>
      <Track class="mini" plain label={`${title}明度`} text={String(Math.round(lum * 100))} value={lum} range={[-1, 1]} def={0} step={0.01}
        set={v => set({ lum: v })} end={end} />
    </div>
  )
}

// ---------- 黑白 ----------

function BWSection() {
  const { value, modified, reset } = useGroup('bw', '重置黑白'), on = useComputed(() => value.value.enabled)
  return (
    <PanelSection title="黑白" modified={modified} reset={reset}>
      <Toggle title="转为黑白" on={on.value} set={v => { edit(p => setIn(p, 'bw.enabled', v)); commit(v ? '转为黑白' : '恢复彩色') }} />
      {on.value && bandNames.map((name, i) =>
        <PSlider key={i} title={name} label={`黑白混合 ${name}`} path={`bw.mix.${i}`} gradient={`black, ${bandColors[i]}, white`} />)}
      {on.value && <Hint>各滑块控制原本这种颜色的区域在黑白画面里有多亮。</Hint>}
    </PanelSection>
  )
}

// ---------- 细节、效果、镜头 ----------

function DetailSection() {
  const { modified, reset } = useGroup('detail', '重置细节')
  return (
    <PanelSection title="细节" modified={modified} reset={reset}>
      <PSlider title="纹理" path="detail.texture" />
      <PSlider title="清晰度" path="detail.clarity" />
      <PSlider title="去雾" path="detail.dehaze" />
      <PSlider title="锐化" path="detail.sharpen" range={[0, 1]} />
      <PSlider title="锐化半径" path="detail.sharpenRadius" range={[0.5, 3]} def={1} scale={1} digits={1} suffix=" px" />
      <PSlider title="降噪" path="detail.noiseReduction" range={[0, 1]} />
      <Hint>锐化和降噪请放大到 100% 查看（双击画面）。</Hint>
    </PanelSection>
  )
}

function EffectsSection() {
  const { value, modified, reset } = useGroup('effects', '重置效果')
  const vignette = useComputed(() => value.value.vignette !== 0), grain = useComputed(() => value.value.grain > 0)
  return (
    <PanelSection title="效果" modified={modified} reset={reset}>
      <PSlider title="暗角" path="effects.vignette" />
      {vignette.value && <>
        <PSlider title="暗角中点" path="effects.vignetteMidpoint" range={[0, 1]} def={0.5} />
        <PSlider title="暗角羽化" path="effects.vignetteFeather" range={[0, 1]} def={0.7} />
        <PSlider title="暗角圆度" path="effects.vignetteRoundness" range={[0, 1]} />
      </>}
      <PSlider title="颗粒" path="effects.grain" range={[0, 1]} />
      {grain.value && <PSlider title="颗粒大小" path="effects.grainSize" range={[0, 1]} def={0.3} />}
      <PSlider title="褪色" path="effects.fade" range={[0, 1]} />
      <PSlider title="柔光" path="effects.glow" range={[0, 1]} />
    </PanelSection>
  )
}

function OpticsSection() {
  const { modified, reset } = useGroup('optics', '重置镜头校正')
  return (
    <PanelSection title="镜头校正" modified={modified} reset={reset}>
      <PSlider title="畸变" path="optics.distortion" />
      <PSlider title="暗角补偿" path="optics.lensVignette" />
      <PSlider title="色差 红/青" path="optics.caRed" gradient={`${bandColors[4]}, white, ${bandColors[0]}`} />
      <PSlider title="色差 蓝/黄" path="optics.caBlue" gradient={`${bandColors[2]}, white, ${bandColors[5]}`} />
    </PanelSection>
  )
}

// ---------- RAW ----------

function RawSection() {
  const def = panelPhoto.value?.defaultParams.raw ?? defaults.raw()
  const raw = useComputed(() => params.value.raw)
  const modified = useComputed(() => !same(raw.value, panelPhoto.value?.defaultParams.raw ?? defaults.raw()))
  return (
    <PanelSection title="RAW 解码" modified={modified} reset={() => { edit(p => ({ ...p, raw: def })); commit('重置 RAW 解码') }}>
      <PSlider title="影调增强" path="raw.boost" range={[0, 1]} def={def.boost} />
      <PSlider title="阴影增强" path="raw.boostShadow" range={[0, 2]} def={def.boostShadow} />
      <PSlider title="扩展动态范围" path="raw.edr" range={[0, 2]} def={def.edr} />
      <PSlider title="亮度降噪" path="raw.lumaNR" range={[0, 1]} def={def.lumaNR} />
      <PSlider title="色彩降噪" path="raw.colorNR" range={[0, 1]} def={def.colorNR} />
      <Toggle title="色域映射" on={raw.value.gamutMapping} set={v => { edit(p => setIn(p, 'raw.gamutMapping', v)); commit('色域映射') }} />
    </PanelSection>
  )
}

// ---------- LUT ----------

function LUTSection() {
  const { value, modified, reset } = useGroup('lut', '移除 LUT'), path = useComputed(() => value.value.path)
  return (
    <PanelSection title="LUT" modified={modified} reset={reset}>
      <div class="row">
        <span class="file-name" title={path.value ?? undefined}>{path.value ? basename(path.value) : '未载入'}</span>
        <button class="btn" onClick={() => void loadLUT()}>载入 .cube…</button>
      </div>
      {path.value && <PSlider title="强度" path="lut.intensity" range={[0, 1]} def={1} />}
    </PanelSection>
  )
}

// ---------- 示波器 ----------

export function ScopesView() {
  const wave = waveform.value
  return (
    <div class="scopes">
      <div class="scope-frame">
        <Plot class="scope" draw={wave ? drawWaveform : drawHistogram} key={String(wave)} role="img" aria-label={wave ? '波形图' : '直方图'} />
        <ClipDots />
      </div>
      <div class="row">
        <Segmented label="示波器" options={[[false, '直方图'], [true, '波形图']]} value={wave}
          set={v => { waveform.value = v; saveSettings({ waveform: v }) }} />
        <IconButton class="btn" icon="warning" size={14} active={clipWarning.value} label="在画面上标出溢出的高光（红）和死黑（蓝）  J"
          onClick={() => { clipWarning.value = !clipWarning.value }} />
      </div>
    </div>
  )
}

function ClipDots() {
  const lo = useComputed(() => (scopes.value?.clipLo ?? 0) > 0.0005), hi = useComputed(() => (scopes.value?.clipHi ?? 0) > 0.0005)
  if (!scopes.value) return null
  return <><i class={`clip lo ${lo.value ? 'on' : ''}`} title="死黑" /><i class={`clip hi ${hi.value ? 'on' : ''}`} title="高光溢出" /></>
}

const histogram: [keyof Pick<ScopeData, 'red' | 'green' | 'blue'>, string][] =
  [['red', 'rgb(230 38 38 / .75)'], ['green', 'rgb(26 191 51 / .75)'], ['blue', 'rgb(51 89 255 / .75)']]
function drawHistogram(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  const data = scopes.value
  if (!data) return
  ctx.globalCompositeOperation = 'lighter'
  for (const [channel, color] of histogram) {
    ctx.beginPath()
    ctx.moveTo(2, h)
    data[channel].forEach((v, i) => ctx.lineTo(2 + i / 255 * (w - 4), h * (1 - Math.sqrt(v) * 0.96)))
    ctx.lineTo(w - 2, h)
    ctx.fillStyle = color
    ctx.fill()
  }
}
function drawWaveform(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  const image = scopes.value?.waveform
  if (!image) return
  const c = new OffscreenCanvas(image.width, image.height)
  c.getContext('2d')!.putImageData(image, 0, 0)
  ctx.drawImage(c, 0, 0, w, h)
}

