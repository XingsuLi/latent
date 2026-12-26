/** 一次按下—拖动—松开。end 一定会被调用恰好一次；aborted 表示照片或参数已经被换掉，不能再提交 */
export interface Drag { move(e: PointerEvent): void; end(aborted: boolean): void }

let abort: (() => void) | null = null
/** 换照片、撤销时调用 */
export const abortGesture = () => abort?.()

/**
 * 监听挂在 window 上而不是控件上：拖动途中控件可能被卸载（例如按快捷键换了工具），这样照样能收尾。
 * 指针被系统收走、窗口失去焦点都当作松开。同一时间只允许一个手势。
 */
export function startDrag(e: PointerEvent, drag: Drag): void {
  if (abort) { drag.end(true); return }
  const el = e.currentTarget as Element
  if (e.isTrusted) el.setPointerCapture(e.pointerId)
  const move = (m: PointerEvent) => { if (m.pointerId === e.pointerId) drag.move(m) }
  const up = (u: PointerEvent) => { if (u.pointerId === e.pointerId) finish(false) }
  const blur = () => finish(false)
  function finish(aborted: boolean): void {
    abort = null
    window.removeEventListener('pointermove', move)
    window.removeEventListener('pointerup', up)
    window.removeEventListener('pointercancel', up)
    window.removeEventListener('blur', blur)
    drag.end(aborted)
  }
  abort = () => finish(true)
  window.addEventListener('pointermove', move)
  window.addEventListener('pointerup', up)
  window.addEventListener('pointercancel', up)
  window.addEventListener('blur', blur)
}
