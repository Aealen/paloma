// 窗口几何的直控出口：走 Rust 的 Win32 SetWindowPos / GetWindowRect（drag_settle.rs）。
// 运行时自带的 setPosition/outerPosition 在多屏混合缩放下会把物理坐标按错误的
// 缩放系数换算（实测窗口在 scale=1 的副屏时写入被按主屏的 1.25 放大、读取返回虚拟化
// 的期望值），所以窗口位置与尺寸一律绕开它，这里读写都是系统真实值。
import { invoke } from '@tauri-apps/api/core'

export interface PhysicalRect {
  x: number
  y: number
  width: number
  height: number
}

/** 系统真实窗口矩形（物理像素） */
export function nativeRect(): Promise<PhysicalRect> {
  return invoke<PhysicalRect>('window_rect')
}

/** 用物理坐标放置窗口；宽高省略时只挪位置 */
export function placeWindow(x: number, y: number, width?: number, height?: number): Promise<void> {
  return invoke('place_window', {
    x: Math.round(x),
    y: Math.round(y),
    width: width === undefined ? null : Math.round(width),
    height: height === undefined ? null : Math.round(height),
  })
}

/**
 * 告诉 Rust 侧当前的命中形状，点击穿透按它判断：
 * ball = 球体椭圆，island = 岛圆角轮廓，morph = 过渡期间整窗穿透。
 */
export function setInteractionShape(shape: 'ball' | 'island' | 'morph'): Promise<void> {
  return invoke('set_interaction_shape', { shape })
}
