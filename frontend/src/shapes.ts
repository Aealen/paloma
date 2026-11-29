// 形态与窗口几何。屏幕坐标一律用物理像素，只有写进页面时才除以缩放比换成 CSS 像素，
// 避免 125% 缩放下逻辑/物理混算。
import type { Monitor } from '@tauri-apps/api/window'

export type Shape = 'ball' | 'island'

// 各形态的窗口尺寸（逻辑像素）。岛态下 .island 铺满整个窗口，所以改这里就是改岛的尺寸。
export const SHAPES: Record<Shape, { width: number; height: number }> = {
  ball: { width: 144, height: 104 },
  island: { width: 320, height: 38 },
}

// 球体直径（逻辑像素），与 styles.css 的 .ball 一致
export const BALL_DIAMETER = 96

/** 物理像素的矩形 */
export interface Rect {
  left: number
  top: number
  width: number
  height: number
}

export function physicalSize(shape: Shape, monitor: Monitor): { width: number; height: number } {
  return {
    width: Math.round(SHAPES[shape].width * monitor.scaleFactor),
    height: Math.round(SHAPES[shape].height * monitor.scaleFactor),
  }
}

/** 岛窗口：贴着显示器顶边水平居中 */
export function islandWindowRect(monitor: Monitor): Rect {
  const size = physicalSize('island', monitor)
  return {
    left: monitor.position.x + Math.round((monitor.size.width - size.width) / 2),
    top: monitor.position.y,
    ...size,
  }
}

/** 球窗口：给定窗口左上角在屏幕上的物理坐标 */
export function ballWindowRect(monitor: Monitor, left: number, top: number): Rect {
  return { left, top, ...physicalSize('ball', monitor) }
}

/** 球体本身（不含窗口四周留白）的物理矩形：球在窗口里水平、垂直居中 */
export function ballBodyRect(monitor: Monitor, window: Rect): Rect {
  const size = Math.round(BALL_DIAMETER * monitor.scaleFactor)
  return {
    left: window.left + Math.round((window.width - size) / 2),
    top: window.top + Math.round((window.height - size) / 2),
    width: size,
    height: size,
  }
}
