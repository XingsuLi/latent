import { signal, useComputed, useSignal, useSignalEffect, type ReadonlySignal } from '@preact/signals'
import type { ComponentChildren } from 'preact'
import { useEffect, useLayoutEffect, useRef } from 'preact/hooks'
import { commit } from '../model/app.ts'
import { focusCanvas } from '../model/canvas.ts'
import { startDrag } from '../model/gesture.ts'
import { edit, getIn, params, saveSettings, sections, setIn, type NumberPath } from '../model/state.ts'
import { Icon, type IconName } from './Icons.tsx'

const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi)

// ---------- 滑块 ----------

interface TrackProps {
  label: string; value: number; text: string; range: [number, number]; def: number
  set: (v: number) => void
  end?: () => void
  /** 吸附到默认值的范围，占整个量程的比例；0 = 不吸附 */
  snap?: number
  /** 键盘每按一下的变化量 */
  step: number
  /** 只能停在这个数的整数倍上 */
  quantum?: number
  gradient?: string
  plain?: boolean
  class?: string
}
const knob = 12

/**
 * 滑块的轨道。支持：拖动、单击跳转、靠近默认值时吸附、双击复位、按住 Alt（或 Shift）拖动为精细模式（灵敏度约 1/7）。
 * 用 Tab 键选中后可以用方向键调整。
 */
export function Track(p: TrackProps) {
  const [lo, hi] = p.range, span = hi - lo, keyed = useRef(false)
  const at = (v: number) => `calc(${knob / 2}px + ${(v - lo) / span} * (100% - ${knob}px))`
  const width = `calc(${Math.abs(p.value - p.def) / span} * (100% - ${knob}px))`
  const latest = useRef(p), shown = useRef(p.value)
  latest.current = p
  shown.current = p.value
  const put = (v: number) => {
    const q = p.quantum, next = clamp(q ? Math.round(v / q) * q : v, lo, hi)
    if (next === shown.current) return
    shown.current = next              // 两次重画之间可能来好几个事件，不能只看上次画出来的值
    latest.current.set(next)
  }

  function down(e: PointerEvent): void {
    if (e.button !== 0) return
    focusCanvas()
    const box = (e.currentTarget as Element).getBoundingClientRect(), usable = Math.max(box.width - knob, 1)
    const startX = e.clientX, start = p.value
    const move = (m: PointerEvent) => {
      if (m.altKey || m.shiftKey) { put(start + (m.clientX - startX) / usable * span * 0.15); return }
      const v = lo + clamp((m.clientX - box.left - knob / 2) / usable, 0, 1) * span
      put(Math.abs(v - p.def) < span * (p.snap ?? 0.012) ? p.def : v)
    }
    move(e)
    startDrag(e, { move, end: aborted => { if (!aborted) latest.current.end?.() } })
  }

  function key(e: KeyboardEvent): void {
    const dir = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1, PageUp: 10, PageDown: -10 }[e.key]
    const v = e.key === 'Home' ? lo : e.key === 'End' ? hi : dir && Math.round(p.value / p.step + dir * (e.shiftKey ? 10 : 1)) * p.step
    if (v === undefined || e.ctrlKey || e.metaKey) return
    e.preventDefault()
    keyed.current = true
    put(v)
  }
  const settle = () => { if (keyed.current) { keyed.current = false; latest.current.end?.() } }

  return (
    <div class={`track ${p.class ?? ''}`} role="slider" tabIndex={0} aria-label={p.label} aria-valuemin={lo} aria-valuemax={hi}
      aria-valuenow={p.value} aria-valuetext={p.text} onPointerDown={down} onDblClick={() => { p.set(p.def); p.end?.() }}
      onKeyDown={key} onKeyUp={settle} onBlur={settle}>
      <div class="rail" style={{ background: p.gradient && `linear-gradient(to right, ${p.gradient})`, opacity: p.gradient ? '.8' : '' }} />
      {!p.gradient && !p.plain && <div class="fill" style={{ left: at(Math.min(p.value, p.def)), width }} />}
      <div class="knob" style={{ left: at(p.value) }} />
    </div>
  )
}

export interface SliderOptions {
  range?: [number, number]; def?: number; scale?: number; digits?: number; gradient?: string; suffix?: string; snap?: number
}

/** 标题、可以直接键入的数值、轨道 */
export function AdjSlider({ title, value, set, end, range = [-1, 1], def = 0, scale = 100, digits = 0, gradient, suffix = '', snap }:
  SliderOptions & { title: string; value: number; set: (v: number) => void; end?: () => void }) {
  const typing = useSignal(false)
  const number = (value * scale).toFixed(digits), zero = Number(number) === 0
  const text = (zero ? number.replace('-', '') : range[0] < 0 && value > 0 ? '+' + number : number) + suffix
  return (
    <div class="slider">
      <div class="slider-head">
        <span>{title}</span>
        {typing.value
          ? <NumberField initial={number} label={title} done={v => {
              typing.value = false
              if (v === null) return
              const next = clamp(v / scale, ...range)
              if (next !== value) { set(next); end?.() }
            }} />
          : <button class={`number ${value === def ? '' : 'changed'}`} tabIndex={-1} title="点击输入数值"
              onClick={() => { typing.value = true }}>{text}</button>}
      </div>
      <Track label={title} text={text} {...{ value, set, end, range, def, gradient, snap }}
        step={(digits === 2 ? 0.05 : 10 ** -digits) / scale} />
    </div>
  )
}

/** 键入数值。回车或点别处确认，Esc 取消；没按回车就切走了，也算数 */
function NumberField({ initial, label, done }: { initial: string; label: string; done: (v: number | null) => void }) {
  const input = useRef<HTMLInputElement>(null), finished = useRef(false)
  const finish = (accept: boolean) => {
    if (finished.current) return
    finished.current = true
    // 可以带正负号、单位或 %；解析不了就当作取消
    const text = input.current!.value.replace(/[，,]/g, '.').replaceAll('−', '-').replace(/[^0-9.-]/g, '')
    done(accept && text && Number.isFinite(Number(text)) ? Number(text) : null)
    focusCanvas()          // 把键盘焦点还给画布，单键快捷键才继续有效
  }
  useLayoutEffect(() => {
    const el = input.current!
    el.focus(); el.select()
    return () => { input.current ??= el; finish(true) }
  }, [])
  return <input ref={input} class="number-field" type="text" inputMode="decimal" aria-label={label} defaultValue={initial}
    onBlur={() => finish(true)} onKeyDown={e => {
      if (e.key === 'Enter' && !e.isComposing) finish(true)
      else if (e.key === 'Escape') finish(false)
      else return
      e.stopPropagation()
    }} />
}

/** 绑定到 EditParameters 某个字段的滑块，松手时自动记入历史 */
export function PSlider({ title, path, label = title, ...options }: SliderOptions & { title: string; path: NumberPath; label?: string }) {
  const value = useComputed(() => getIn(params.value, path) as number)
  return <AdjSlider title={title} value={value.value} set={v => edit(p => setIn(p, path, v))} end={() => commit(label)} {...options} />
}

// ---------- 分区 ----------

/** 可折叠的面板分区。被修改过时标题旁出现小圆点和"重置"。 */
export function PanelSection({ title, modified, reset, children }: {
  title: string; modified?: ReadonlySignal<boolean>; reset?: () => void; children: ComponentChildren
}) {
  const open = useComputed(() => sections.value[title] ?? true)
  return (
    <section class="section">
      <header>
        <button class="section-title" aria-expanded={open.value} onClick={() => {
          sections.value = { ...sections.value, [title]: !open.value }
          saveSettings({ sections: sections.value })
        }}><Icon name="chevron" size={11} />{title}</button>
        {modified?.value && <i class="dot" />}
        {modified?.value && reset && <button class="section-reset" onClick={reset}>重置</button>}
      </header>
      {open.value && <div class="section-body">{children}</div>}
    </section>
  )
}

export const Hint = ({ children }: { children: ComponentChildren }) => <p class="hint">{children}</p>

// ---------- 小控件 ----------

export function IconButton({ icon, label, onClick, disabled, active, size = 16, class: className }: {
  icon: IconName; label: string; onClick: (e: MouseEvent) => void; disabled?: boolean; active?: boolean; size?: number; class?: string
}) {
  return (
    <button class={`icon-button ${active ? 'active' : ''} ${className ?? ''}`} title={label} aria-label={label} aria-pressed={active}
      disabled={disabled} onClick={onClick}><Icon name={icon} size={size} /></button>
  )
}

export function Segmented<T extends string | number | boolean>({ options, value, set, label }: {
  options: [T, string][]; value: T; set: (v: T) => void; label: string
}) {
  return (
    <div class="segmented" role="radiogroup" aria-label={label}>
      {options.map(([v, title]) =>
        <button key={title} role="radio" aria-checked={v === value} onClick={() => { if (v !== value) set(v) }}>{title}</button>)}
    </div>
  )
}

export function Toggle({ title, on, set, help }: { title: string; on: boolean; set: (on: boolean) => void; help?: string }) {
  return <button type="button" class="toggle" role="switch" aria-checked={on} title={help} onClick={() => set(!on)}>{title}<i /></button>
}

export const Spinner = ({ label }: { label?: string }) => <span class="spinner" role="progressbar" title={label} aria-label={label ?? '请稍候'} />

// ---------- 在 canvas 上画的小图 ----------

/** 按物理像素绘制，任何缩放比例下都清晰。draw 里读到的 signal 变化时自动重画 */
export function Plot({ draw, class: className, ...rest }: {
  draw: (ctx: CanvasRenderingContext2D, width: number, height: number) => void; class?: string
  onPointerDown?: (e: PointerEvent) => void; role?: 'img'; 'aria-label'?: string
}) {
  const canvas = useRef<HTMLCanvasElement>(null), size = useSignal({ w: 0, h: 0, scale: 1 })
  useEffect(() => {
    const observer = new ResizeObserver(([e]) => {
      const box = e.devicePixelContentBoxSize[0]
      size.value = { w: box.inlineSize, h: box.blockSize, scale: window.devicePixelRatio }
    })
    observer.observe(canvas.current!, { box: 'device-pixel-content-box' })
    return () => observer.disconnect()
  }, [])
  useSignalEffect(() => {
    const { w, h, scale } = size.value, c = canvas.current
    if (!c || !w || !h) return
    if (c.width !== w || c.height !== h) { c.width = w; c.height = h }
    const ctx = c.getContext('2d')!
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    ctx.clearRect(0, 0, w, h)
    ctx.setTransform(scale, 0, 0, scale, 0, 0)
    ctx.save()
    draw(ctx, w / scale, h / scale)
    ctx.restore()
  })
  return <canvas ref={canvas} class={className} {...rest} />
}

// ---------- 弹出菜单 ----------

export type MenuItem = { title: string; icon?: IconName; disabled?: boolean; action: () => void } | null      // null = 分隔线
const menu = signal<{ x: number; y: number; items: MenuItem[] } | null>(null)
export function openMenu(x: number, y: number, items: MenuItem[]): void { menu.value = { x, y, items } }

export function MenuHost() {
  const m = menu.value
  return m && <Menu key={`${m.x},${m.y}`} {...m} />
}

function Menu({ x, y, items }: { x: number; y: number; items: MenuItem[] }) {
  const box = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = box.current!, before = document.activeElement as HTMLElement | null
    // 靠近窗口边缘时往里收，不让菜单伸到外面
    el.style.left = `${Math.max(Math.min(x, innerWidth - el.offsetWidth - 6), 6)}px`
    el.style.top = `${Math.max(Math.min(y, innerHeight - el.offsetHeight - 6), 6)}px`
    el.focus()
    const close = (e: Event) => { if (!(e.target instanceof Node && el.contains(e.target))) menu.value = null }
    const events = ['pointerdown', 'wheel', 'blur', 'resize'] as const
    events.forEach(t => window.addEventListener(t, close, { capture: true, passive: true }))
    return () => {
      events.forEach(t => window.removeEventListener(t, close, { capture: true }))
      before?.focus({ preventScroll: true })
    }
  }, [])
  function key(e: KeyboardEvent): void {
    const all = [...box.current!.querySelectorAll<HTMLElement>('button:not(:disabled)')], i = all.indexOf(document.activeElement as HTMLElement)
    if (e.key === 'ArrowDown') all[(i + 1) % all.length]?.focus()
    else if (e.key === 'ArrowUp') all.at(i <= 0 ? -1 : i - 1)?.focus()
    else if (e.key === 'Escape' || e.key === 'Tab') menu.value = null
    else return
    e.preventDefault(); e.stopPropagation()
  }
  return (
    <div class="menu" role="menu" tabIndex={-1} ref={box} onKeyDown={key} onContextMenu={e => e.preventDefault()}>
      {items.map((item, i) => item
        ? <button key={i} role="menuitem" disabled={item.disabled} onPointerMove={e => e.currentTarget.focus()}
            onClick={() => { menu.value = null; item.action() }}>
            {item.icon && <Icon name={item.icon} size={15} />}{item.title}
          </button>
        : <hr key={i} />)}
    </div>
  )
}

/** 弹窗。Esc 关闭，回车等于按下主按钮 */
export function Dialog({ title, close, submit, children }: {
  title: string; close: () => void; submit: () => void; children: ComponentChildren
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const el = ref.current!
    el.showModal()
    return () => { el.close(); focusCanvas() }
  }, [])
  return (
    <dialog ref={ref} aria-label={title} onCancel={e => { e.preventDefault(); close() }}>
      <form onSubmit={e => { e.preventDefault(); submit() }}><h2>{title}</h2>{children}</form>
    </dialog>
  )
}

export const bandColors = ['#ff453a', '#ff9f0a', '#ffd60a', '#32d74b', '#5ac8f5', '#0a84ff', '#bf5af2', '#ff375f']
export const bandNames = ['红', '橙', '黄', '绿', '青', '蓝', '紫', '洋红']
export const temperatureTrack = 'rgb(64 128 255), white, rgb(255 191 51)'
export const tintTrack = 'rgb(77 217 89), white, rgb(242 77 230)'
