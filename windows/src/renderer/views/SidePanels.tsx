import { computed, useComputed, useSignal } from '@preact/signals'
import { useEffect, useLayoutEffect, useRef } from 'preact/hooks'
import {
  colorSpaces, defaultExport, exportQuality, formatInfo, type ExportColorSpace, type ExportFormat, type ExportSettings, type PhotoEntry,
} from '../../shared/api.ts'
import { jump, select } from '../model/app.ts'
import { api } from '../model/env.ts'
import { applicable, exportAll, exportOne, measure } from '../model/exporter.ts'
import { stem } from '../model/paths.ts'
import { hover } from '../model/photos.ts'
import { browsing, currentFolder, currentPath, flash, geo, history, historyIndex, itemIndex, items, showExport, source } from '../model/state.ts'
import { aspects, aspectsVersion, pinThumb, thumb } from '../model/thumbs.ts'
import { Dialog, Hint, Spinner, Toggle, Track } from './Controls.tsx'
import { photoMenu } from './LibraryViews.tsx'

// ---------- 右侧面板里的"历史"与"信息" ----------

export function HistoryPanel() {
  const list = useRef<HTMLOListElement>(null), count = history.value.length
  useLayoutEffect(() => { list.current?.lastElementChild?.scrollIntoView({ block: 'nearest' }) }, [count])
  return (
    <>
      <header class="pane-head">历史记录</header>
      {count
        ? <ol class="history" ref={list}>
            {history.value.map((h, i) => (
              <li key={h.id}>
                <button class={i > historyIndex.value ? 'undone' : ''} aria-current={i === historyIndex.value ? 'step' : undefined} onClick={() => jump(i)}>
                  <span>{h.label}</span><small>{i}</small>
                </button>
              </li>
            ))}
          </ol>
        : <div class="pane-empty"><Hint>打开照片后，每一步操作都会记录在这里。</Hint></div>}
    </>
  )
}

export function InfoPanel() {
  const rows = source.value?.info.rows
  return (
    <>
      <header class="pane-head">照片信息</header>
      <div class="panel-scroll">
        {rows ? <dl class="info selectable">{rows.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>
          : <div class="info"><Hint>还没有打开照片。</Hint></div>}
      </div>
    </>
  )
}

// ---------- 底部胶片条 ----------

const frameHeight = 54, frameGap = 5, padding = 10
/** 宽度跟着照片比例走；特别宽或特别窄的限制一下，避免一张全景图占掉半条 */
const frameWidth = (p: PhotoEntry) => Math.round(frameHeight * Math.min(Math.max(aspects.get(p.path) ?? 1.5, 0.55), 2.4))
/** 每一格的左边缘，最后一项是整条的长度 */
const offsets = computed(() => {
  void aspectsVersion.value
  const xs = new Float64Array(items.value.length + 1)
  xs[0] = padding
  items.value.forEach((p, i) => { xs[i + 1] = xs[i] + frameWidth(p) + frameGap })
  return xs
})
/** 横坐标 x 落在第几格 */
function frameAt(xs: Float64Array, x: number): number {
  let lo = 0, hi = xs.length - 1
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (xs[mid] <= x) lo = mid; else hi = mid - 1 }
  return lo
}

export function Filmstrip() {
  const box = useRef<HTMLDivElement>(null), left = useSignal(0), width = useSignal(0)
  const first = useComputed(() => Math.max(frameAt(offsets.value, left.value) - 3, 0))
  const last = useComputed(() => frameAt(offsets.value, left.value + width.value) + 4)
  /** 用户自己滚动过之后，就不再盯着当前这张 */
  const following = useRef(true), before = useRef(offsets.value)

  const follow = (smooth: boolean) => {
    const el = box.current!, xs = offsets.value, i = currentPath.value === null ? undefined : itemIndex.value.get(currentPath.value)
    if (i === undefined) return
    const calm = matchMedia('(prefers-reduced-motion: reduce)').matches
    el.scrollTo({ left: (xs[i] + xs[i + 1] - frameGap - el.clientWidth) / 2, behavior: smooth && !calm ? 'smooth' : 'instant' })
  }
  useLayoutEffect(() => {
    const el = box.current!
    const observer = new ResizeObserver(() => { width.value = el.clientWidth; if (following.current) follow(false) })
    observer.observe(el)
    return () => observer.disconnect()
  }, [])
  const path = currentPath.value, hidden = browsing.value, xs = offsets.value
  useLayoutEffect(() => { following.current = true; follow(true) }, [path])
  useLayoutEffect(() => { if (!hidden) follow(false) }, [hidden])
  // 缩略图陆续到齐时格子的宽度会变：让眼前的照片留在原地，不要跳
  useLayoutEffect(() => {
    const el = box.current!, old = before.current, i = frameAt(old, el.scrollLeft)
    before.current = xs
    if (old === xs || old.length !== xs.length) return
    if (following.current) follow(false); else el.scrollLeft += xs[i] - old[i]
  }, [xs])

  return (
    <div class="filmstrip" ref={box} role="group" aria-label="胶片条" onScroll={e => { left.value = e.currentTarget.scrollLeft }}
      onPointerDown={() => { following.current = false }} onWheel={e => {
        following.current = false
        if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) e.currentTarget.scrollLeft += e.deltaY      // 普通滚轮只有竖直方向
      }}>
      <div style={{ width: `${xs[xs.length - 1] - frameGap + padding}px` }}>
        {items.value.slice(first.value, last.value).map((p, k) =>
          <Frame key={p.path} photo={p} x={xs[first.value + k]} width={frameWidth(p)} />)}
      </div>
    </div>
  )
}

function Frame({ photo: { path, name }, x, width }: { photo: PhotoEntry; x: number; width: number }) {
  const selected = useComputed(() => currentPath.value === path).value
  useEffect(() => pinThumb(path), [path])
  const t = thumb(path).value
  return (
    <button class={`frame ${selected ? 'selected' : ''}`} style={{ left: `${x}px`, width: `${width}px` }} title={name} aria-label={name}
      aria-current={selected ? 'true' : undefined} onClick={() => void select(path)}
      onPointerEnter={() => hover(path, true)} onPointerLeave={() => hover(path, false)} onContextMenu={e => photoMenu(e, path)}>
      {t && <img src={t.url} alt="" draggable={false} />}
    </button>
  )
}

// ---------- 导出 ----------

const spaceTitles: Record<ExportColorSpace, string> = { sRGB: 'sRGB', displayP3: 'Display P3', adobeRGB: 'Adobe RGB' }

function bytes(n: number): string {
  const units = ['B', 'KB', 'MB', 'GB'], i = Math.min(Math.floor(Math.log2(Math.max(n, 1)) / 10), 3)
  return `${(n / 1024 ** i).toFixed(i > 1 ? 1 : 0)} ${units[i]}`
}

export function ExportSheet() {
  return showExport.value && source.value ? <ExportForm path={currentPath.value!} /> : null
}

function ExportForm({ path }: { path: string }) {
  const state = useSignal<ExportSettings>(defaultExport), s = state.value, info = formatInfo[s.format]
  const estimate = useSignal<number | 'failed' | null>(null)
  const set = (patch: Partial<ExportSettings>) => { state.value = applicable({ ...s, ...patch }) }
  const close = () => { showExport.value = false }

  // 会影响文件大小的设置一变就重新预估
  useEffect(() => {
    let stale = false
    estimate.value = null
    // 拖滑块时不停地变，等停下来 0.3 秒再真的编码一次，得到的就是实际文件大小
    const timer = setTimeout(async () => {
      const n = await measure(s, () => stale).catch(e => { console.error('估算失败', e); return null })
      if (!stale) estimate.value = n ?? 'failed'
    }, 300)
    return () => { stale = true; clearTimeout(timer) }
  }, [s.format, s.scale, s.colorSpace, s.sixteenBit, s.keepMetadata])

  async function one(): Promise<void> {
    const out = await api.dialog.saveFile({ defaultName: `${stem(path)}${s.suffix}.${info.ext}`, format: s.format })
    if (!out) return
    if (currentPath.value !== path) { flash('照片已经换了，没有导出'); return }
    close()
    await exportOne(s, out)
  }
  async function all(): Promise<void> {
    const from = currentFolder.value
    const [folder] = await api.dialog.openFolders({ title: '选择导出文件夹', button: '导出到这里' })
    if (!folder) return
    if (currentFolder.value !== from) { flash('文件夹已经换了，没有导出'); return }
    close()
    await exportAll(s, folder)
  }

  const out = geo.value!.outputSize, original = source.value!.info.fileSize, n = estimate.value
  return (
    <Dialog title="导出" close={close} submit={() => void one()}>
      <div class="form">
        <label for="format">格式</label>
        <select id="format" value={s.format} onChange={e => set({ format: e.currentTarget.value as ExportFormat })}>
          {Object.entries(formatInfo).map(([f, i]) => <option key={f} value={f}>{i.title}</option>)}
        </select>
        {info.deep && <Toggle title="16 位色深" on={s.sixteenBit} set={sixteenBit => set({ sixteenBit })} />}
        <label for="space">色彩空间</label>
        <select id="space" value={s.colorSpace} onChange={e => set({ colorSpace: e.currentTarget.value as ExportColorSpace })}>
          {colorSpaces(s.format).map(c => <option key={c} value={c}>{spaceTitles[c]}</option>)}
        </select>
        <span>尺寸</span>
        <div class="row">
          <Track plain label="尺寸" text={`${Math.round(s.scale * 100)}%`} value={s.scale} range={[0.1, 1]} def={1} snap={0} step={0.05} quantum={0.05}
            set={scale => set({ scale })} />
          <output>{Math.round(s.scale * 100)}%</output>
        </div>
        <div class="row presets">
          {[1, 0.75, 0.5, 0.25].map(v => <button key={v} type="button" class={`btn ${Math.abs(s.scale - v) < 0.001 ? 'accent' : ''}`}
            onClick={() => set({ scale: v })}>{v * 100}%</button>)}
        </div>
        <Toggle title="保留拍摄信息（EXIF / GPS）" on={s.keepMetadata} set={keepMetadata => set({ keepMetadata })} />
        <label for="suffix">批量导出的文件名后缀</label>
        <input id="suffix" class="text-field" type="text" value={s.suffix} spellcheck={false} onInput={e => set({ suffix: e.currentTarget.value })} />
      </div>
      <div class="estimate" aria-live="polite">
        <p>{Math.round(out.width * s.scale)} × {Math.round(out.height * s.scale)} 像素
          {info.quality && ` · 压缩质量 ${Math.round(exportQuality(s.scale) * 100)}`}</p>
        <div class="row">
          {n === null ? <><Spinner /><span>正在计算文件大小…</span></>
            : n === 'failed' ? <span>无法估算文件大小</span>
            : <><b>预计 {bytes(n)}</b>{original > 0 && <span>原文件 {bytes(original)} 的 {Math.round(n / original * 100)}%</span>}</>}
        </div>
      </div>
      <footer>
        <button type="button" class="btn large" onClick={close}>取消</button>
        <span class="spacer" />
        <button type="button" class="btn large" disabled={items.value.length < 2} onClick={() => void all()}>导出全部 {items.value.length} 张…</button>
        <button type="submit" class="btn large primary" autofocus>导出当前照片…</button>
      </footer>
    </Dialog>
  )
}
