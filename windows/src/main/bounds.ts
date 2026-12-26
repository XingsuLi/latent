import type { Rect } from '../shared/params.ts'

export interface Saved { bounds: Rect; maximized: boolean }
export const minimum = { width: 1080, height: 640 }

/** 上次的窗口位置。显示器可能已经拔掉或换了分辨率：标题栏落不到任何屏幕上时回到主屏幕居中，太大时缩到放得下。 */
export function restoreBounds(saved: Saved | null, areas: Rect[]): Partial<Rect> & { width: number; height: number } {
  const b = saved?.bounds, area = b && areas.find(a =>
    Math.min(b.x + b.width, a.x + a.width) - Math.max(b.x, a.x) >= 200 && b.y >= a.y - 10 && b.y + 44 <= a.y + a.height)
  const fit = (want: number, min: number, room: number) => Math.max(min, Math.min(want, room))
  if (!b || !area) return { width: fit(b?.width ?? 1440, minimum.width, areas[0].width), height: fit(b?.height ?? 900, minimum.height, areas[0].height) }
  return { x: b.x, y: b.y, width: fit(b.width, minimum.width, area.width), height: fit(b.height, minimum.height, area.height) }
}
