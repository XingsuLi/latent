import { useLayoutEffect, useRef } from 'preact/hooks'
import { mouseDown, pointerDown, pointerHover, pointerLeave, startCanvas } from '../model/canvas.ts'
import { currentPath, drawn, embedded, fitPadding, isOpen, viewSize } from '../model/state.ts'
import { thumb } from '../model/thumbs.ts'

/** 主画布：最下面是渲染引擎的画布，中间是解码期间顶替的预览图，最上面是裁剪框等覆盖层 */
export function CanvasView({ canvas }: { canvas: HTMLCanvasElement }) {
  const stage = useRef<HTMLDivElement>(null), overlay = useRef<HTMLCanvasElement>(null)
  useLayoutEffect(() => {
    canvas.className = 'layer'
    stage.current!.prepend(canvas)
    return startCanvas(stage.current!, overlay.current!)
  }, [])
  return (
    <div class="stage" ref={stage} tabIndex={-1} aria-label="画布" onPointerDown={pointerDown} onMouseDown={mouseDown}
      onPointerMove={pointerHover} onPointerLeave={pointerLeave} onContextMenu={e => e.preventDefault()}>
      <Placeholder />
      <canvas class="layer overlay" ref={overlay} />
    </div>
  )
}

/** 位置与"适应窗口"时正常渲染的画面一致，换成真正的画面时不会跳一下 */
function Placeholder() {
  if (!isOpen.value || drawn.value || !currentPath.value) return null
  const small = thumb(currentPath.value).value, src = embedded.value ?? small?.url
  if (!src) return null
  return <img class="placeholder" src={src} alt="" key={src} onLoad={fit} ref={el => { if (el?.complete) fit({ currentTarget: el }) }} />
}
function fit({ currentTarget: img }: { currentTarget: HTMLImageElement }): void {
  const { width, height } = viewSize.value, k = Math.min(width / img.naturalWidth, height / img.naturalHeight) * fitPadding.value
  img.style.width = `${img.naturalWidth * k}px`
  img.style.height = `${img.naturalHeight * k}px`
}
