import { useComputed } from '@preact/signals'
import { constrainCrop, flip, maximizeCrop, rotateQuarter } from '../../shared/geometry.ts'
import {
  defaults, maskKinds, maskTitles, same, type GeometryParams, type Mask, type MaskKind, type Size, type Spot,
} from '../../shared/params.ts'
import { addMask, commit, deleteMask, deleteSpot } from '../model/app.ts'
import {
  brushErase, brushFeather, brushFlow, brushSize, cropAspect, cropFree, currentMask, edit, geo, getIn, params, selectedMask, selectedSpot,
  setIn, setTool, showMaskOverlay, source, spotHeal, spotRadius, subjectBusy, updateMask, updateSpot,
} from '../model/state.ts'
import {
  AdjSlider, Hint, IconButton, openMenu, PanelSection, PSlider, Segmented, Spinner, temperatureTrack, tintTrack, Toggle, type SliderOptions,
} from './Controls.tsx'
import { Icon, type IconName } from './Icons.tsx'

// ---------- 裁剪 ----------

/** null = 自由，'original' = 照片本来的比例 */
const ratios: [string, number | 'original' | null][] = [
  ['自由', null], ['原始', 'original'], ['1:1', 1], ['5:4', 1.25], ['4:3', 4 / 3], ['3:2', 1.5],
  ['16:10', 1.6], ['16:9', 16 / 9], ['2:1', 2], ['21:9', 21 / 9],
]

const setGeometry = (f: (g: GeometryParams, size: Size) => GeometryParams) => {
  const size = source.value?.fullSize
  if (size) edit(p => ({ ...p, geometry: f(p.geometry, size) }))
}

export function CropPanel() {
  const straighten = useComputed(() => params.value.geometry.straighten)
  const original = geo.value ? geo.value.preSize.width / geo.value.preSize.height : null
  const current = cropAspect.value
  // 容差要小：不少相机的"原始"是 1.4986 这样的值，不能和 3:2 同时亮起
  const isCurrent = (r: number | 'original' | null) => {
    const want = r === 'original' ? original : r
    if (want === null || current === null) return want === current
    return Math.abs(current - want) < 0.001 || Math.abs(current - 1 / want) < 0.001
  }

  function setAspect(r: number | 'original' | null): void {
    const now = geo.value
    if (!now) return
    let aspect = r === 'original' ? original : r
    // 竖构图的照片默认给竖向比例
    if (typeof r === 'number' && now.cropRect.height > now.cropRect.width) aspect = 1 / r
    cropFree.value = aspect === null
    setGeometry((g, size) => aspect === null ? { ...g, aspect } : maximizeCrop({ ...g, aspect }, size, aspect))
    commit('宽高比')
  }
  function swap(): void {
    if (current === null) return
    setGeometry((g, size) => maximizeCrop({ ...g, aspect: 1 / current }, size, 1 / current))
    commit('横竖互换')
  }
  const turn = (icon: IconName, label: string, f: (g: GeometryParams) => GeometryParams) =>
    <IconButton class="btn" icon={icon} label={label} onClick={() => { setGeometry((g, size) => constrainCrop(f(g), size)); commit(label) }} />

  return (
    <div class="panel-scroll">
      <PanelSection title="宽高比">
        <div class="ratios" role="group" aria-label="宽高比">
          {ratios.map(([title, r]) => <button key={title} class={`btn ${isCurrent(r) ? 'accent' : ''}`} aria-pressed={isCurrent(r)}
            onClick={() => setAspect(r)}>{title}</button>)}
        </div>
        <button class="btn" disabled={current === null} onClick={swap}><Icon name="swap" size={14} />横竖互换</button>
      </PanelSection>
      <PanelSection title="旋转与翻转">
        <AdjSlider title="拉直" value={straighten.value} range={[-45, 45]} scale={1} digits={1} suffix="°" snap={0}
          set={v => setGeometry((g, size) => constrainCrop({ ...g, straighten: v }, size))} end={() => commit('拉直')} />
        <div class="quarters">
          {turn('rotateLeft', '逆时针 90°', g => rotateQuarter(g, false))}
          {turn('rotateRight', '顺时针 90°', g => rotateQuarter(g, true))}
          {turn('flipH', '水平翻转', g => flip(g, true))}
          {turn('flipV', '垂直翻转', g => flip(g, false))}
        </div>
      </PanelSection>
      <PanelSection title="透视">
        <PSlider title="垂直" path="geometry.perspV" label="垂直透视" />
        <PSlider title="水平" path="geometry.perspH" label="水平透视" />
        <Hint>透视校正后四角会出现空白，请把裁剪框收进画面内。</Hint>
      </PanelSection>
      <div class="crop-actions">
        <button class="btn large primary" title="回车" onClick={() => setTool('adjust')}>完成</button>
        <button class="btn large" onClick={() => {
          cropFree.value = false
          setGeometry(() => defaults.geometry())
          commit('重置裁剪')
        }}>重置裁剪</button>
      </div>
    </div>
  )
}

// ---------- 蒙版 ----------

type MaskPath = 'feather' | 'lumLo' | 'lumHi' | 'rangeFeather' | 'tolerance' | 'opacity' | `adj.${keyof Mask['adj']}`

/** 绑定到选中蒙版某个字段的滑块 */
function MSlider({ title, path, ...options }: SliderOptions & { title: string; path: MaskPath }) {
  const value = useComputed(() => currentMask.value ? getIn(currentMask.value, path) as number : options.def ?? 0)
  return <AdjSlider title={title} value={value.value} {...options} end={() => commit(`蒙版：${title}`)}
    set={v => { const m = currentMask.value; if (m) updateMask(m.id, setIn(m, path, v)) }} />
}

export function MaskPanel() {
  const list = useComputed(() => params.value.masks).value
  const kind = useComputed(() => currentMask.value?.kind ?? null).value
  const changed = useComputed(() => currentMask.value !== null && !same(currentMask.value.adj, defaults.adj()))
  return (
    <div class="panel-scroll">
      <PanelSection title="蒙版列表">
        <button class="btn" aria-haspopup="menu" onClick={e => {
          const r = e.currentTarget.getBoundingClientRect()
          openMenu(r.left, r.bottom + 4, maskKinds.map(k => ({ title: maskTitles[k], icon: k, action: () => addMask(k) })))
        }}><Icon name="plus" size={13} />添加蒙版</button>
        {!list.length && <Hint>蒙版让调整只作用于画面的一部分：比如只压暗天空、只提亮人脸。</Hint>}
        {list.map(m => <MaskRow key={m.id} mask={m} />)}
        {!!list.length && <Toggle title="显示红色覆盖层" help="O" on={showMaskOverlay.value} set={v => { showMaskOverlay.value = v }} />}
      </PanelSection>
      {kind && <PanelSection title="范围"><ShapeControls key={selectedMask.value} kind={kind} /></PanelSection>}
      {kind && <PanelSection title="局部调整" modified={changed} reset={() => {
        if (currentMask.value) updateMask(currentMask.value.id, { adj: defaults.adj() })
        commit('重置局部调整')
      }}>
        <MSlider title="曝光" path="adj.exposure" range={[-4, 4]} scale={1} digits={2} suffix=" EV" />
        <MSlider title="对比度" path="adj.contrast" />
        <MSlider title="高光" path="adj.highlights" />
        <MSlider title="阴影" path="adj.shadows" />
        <MSlider title="饱和度" path="adj.saturation" />
        <MSlider title="色温" path="adj.temperature" gradient={temperatureTrack} />
        <MSlider title="色调" path="adj.tint" gradient={tintTrack} />
        <MSlider title="清晰度" path="adj.clarity" />
      </PanelSection>}
    </div>
  )
}

function MaskRow({ mask: m }: { mask: Mask }) {
  const select = () => { selectedMask.value = m.id }
  return (
    <div class={`mask-row ${m.id === selectedMask.value ? 'selected' : ''}`}>
      <button class="mask-name" aria-pressed={m.id === selectedMask.value} onClick={select}><Icon name={m.kind} size={15} /><span>{m.name}</span></button>
      <IconButton icon={m.enabled ? 'eye' : 'eyeOff'} label={m.enabled ? '停用蒙版' : '启用蒙版'} onClick={() => {
        updateMask(m.id, { enabled: !m.enabled })
        commit(m.enabled ? '停用蒙版' : '启用蒙版')
      }} />
      <IconButton icon="trash" label="删除蒙版" onClick={() => deleteMask(m.id)} />
    </div>
  )
}

function ShapeControls({ kind }: { kind: MaskKind }) {
  const inverted = useComputed(() => currentMask.value?.invert ?? false)
  return (
    <>
      {kind === 'linear' && <Hint>拖动画面上的两个圆点：实心点处效果最强，空心点处渐变为零。</Hint>}
      {kind === 'radial' && <>
        <MSlider title="羽化" path="feather" range={[0, 1]} def={0.5} />
        <Hint>拖动中心移动；拖动两个空心点改变大小，横轴端点还能旋转。</Hint>
      </>}
      {kind === 'brush' && <BrushControls />}
      {kind === 'luminance' && <>
        <MSlider title="下限" path="lumLo" range={[0, 1]} />
        <MSlider title="上限" path="lumHi" range={[0, 1]} def={0.4} />
        <MSlider title="过渡" path="rangeFeather" range={[0, 0.5]} def={0.15} />
      </>}
      {kind === 'color' && <>
        <div class="row"><TargetColor /><Hint>在画面上点击，选取要调整的颜色。</Hint></div>
        <MSlider title="容差" path="tolerance" range={[0.01, 0.6]} def={0.12} />
        <MSlider title="过渡" path="rangeFeather" range={[0, 0.5]} def={0.15} />
      </>}
      {kind === 'subject' && (subjectBusy.value ? <div class="row"><Spinner /><Hint>正在识别主体…</Hint></div>
        : source.value?.subject ? <Hint>已自动选中前景主体。打开「反相」即可改为选中背景。</Hint>
        : <Hint>没有识别到主体。可以改用画笔或渐变蒙版。</Hint>)}
      <Toggle title="反相" on={inverted.value} set={v => {
        if (currentMask.value) updateMask(currentMask.value.id, { invert: v })
        commit('蒙版反相')
      }} />
      <MSlider title="强度" path="opacity" range={[0, 1]} def={1} />
    </>
  )
}

function TargetColor() {
  const color = useComputed(() => {
    const m = currentMask.value
    return m ? `rgb(${[m.targetR, m.targetG, m.targetB].map(v => Math.round(v * 255)).join(' ')})` : ''
  })
  return <i class="swatch" style={{ background: color.value }} />
}

function BrushControls() {
  const empty = useComputed(() => !currentMask.value?.strokes.length)
  return (
    <>
      <AdjSlider title="画笔大小" value={brushSize.value} set={v => { brushSize.value = v }} range={[0.004, 0.4]} def={0.05} scale={1000} />
      <AdjSlider title="羽化" value={brushFeather.value} set={v => { brushFeather.value = v }} range={[0, 1]} def={0.6} />
      <AdjSlider title="流量" value={brushFlow.value} set={v => { brushFlow.value = v }} range={[0.05, 1]} def={0.6} />
      <Segmented label="画笔" options={[[false, '涂抹'], [true, '擦除']]} value={brushErase.value} set={v => { brushErase.value = v }} />
      <button class="btn" disabled={empty.value} onClick={() => {
        if (currentMask.value) updateMask(currentMask.value.id, { strokes: [] })
        commit('清空笔触')
      }}>清空笔触</button>
      <Hint>在画面上拖动涂抹。[ ] 调大小，X 切换擦除；按住鼠标中键拖动（或触控板双指滑动）平移画面。</Hint>
    </>
  )
}

// ---------- 修复 ----------

const healModes: [boolean, string][] = [[true, '修复'], [false, '仿制']]

export function HealPanel() {
  const count = useComputed(() => params.value.spots.length).value
  const spot = useComputed(() => params.value.spots.find(s => s.id === selectedSpot.value) ?? null).value
  const slider = (s: Spot, title: string, key: 'radius' | 'feather' | 'opacity', range: [number, number], def: number, scale = 100) =>
    <AdjSlider title={title} value={s[key]} set={v => updateSpot(s.id, { [key]: v })} end={() => commit(`污点：${title}`)}
      range={range} def={def} scale={scale} />
  return (
    <div class="panel-scroll">
      <PanelSection title="新污点">
        <AdjSlider title="大小" value={spotRadius.value} set={v => { spotRadius.value = v }} range={[0.003, 0.15]} def={0.015} scale={1000} />
        <Segmented label="方式" options={healModes} value={spotHeal.value} set={v => { spotHeal.value = v }} />
        <Hint>在瑕疵上单击即可放置。修复 = 取样处的纹理 + 目标处的明暗色彩，边缘更自然；仿制 = 原样复制。</Hint>
      </PanelSection>
      {spot && <PanelSection title="选中的污点">
        {slider(spot, '大小', 'radius', [0.003, 0.15], 0.015, 1000)}
        {slider(spot, '羽化', 'feather', [0.05, 1], 0.4)}
        {slider(spot, '不透明度', 'opacity', [0, 1], 1)}
        <Segmented label="方式" options={healModes} value={spot.heal} set={v => { updateSpot(spot.id, { heal: v }); commit('修复模式') }} />
        <button class="btn" onClick={() => deleteSpot(spot.id)}>删除这个污点</button>
        <Hint>拖动实线圆移动位置；拖动虚线圆选择取样来源。</Hint>
      </PanelSection>}
      <PanelSection title="全部">
        <span class="count">共 {count} 处</span>
        <button class="btn" disabled={!count} onClick={() => {
          selectedSpot.value = null
          edit(p => ({ ...p, spots: [] }))
          commit('清除全部污点')
        }}>清除全部</button>
      </PanelSection>
    </div>
  )
}
