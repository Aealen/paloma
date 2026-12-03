// 拖动结算与窗口几何直控：
// 一、系统级拖动（startDragging）期间 WebView 的事件流被切断，网页收不到松手，
//     所以由 Rust 侧轮询鼠标左键判定松手，位置稳定后读取窗口位置并广播给前端。
//     吸附判定只做"离屏幕顶边近不近"这一件事，几何与动画全在前端（morph.ts / shapes.ts）。
// 二、窗口定位与读取直接走 SetWindowPos / GetWindowRect，作为窗口几何的单一出口。
//     注意：跨缩放系数的多屏环境下，外部测量工具（如 system-aware 的 PowerShell 截屏脚本）
//     读到的坐标会被按主屏缩放系数虚拟化（显示值 = 真实值 × 主屏缩放），排查时以
//     GetWindowRect / DWM 扩展帧边界为准，不要信外部工具的读数。

use serde::Serialize;
use std::sync::{atomic::{AtomicBool, AtomicU8, Ordering}, Arc};
use tauri::{AppHandle, Emitter, Manager, State};
use windows_sys::Win32::Foundation::{POINT, RECT};
use windows_sys::Win32::UI::HiDpi::{
    GetDpiForWindow, SetThreadDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
};
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_LBUTTON};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    GetCursorPos, GetWindowRect, SetWindowPos, SWP_NOACTIVATE, SWP_NOZORDER, SWP_NOSIZE,
};

/// 轮询左键的间隔
const POLL_MS: u64 = 16;
/// 松手后等待窗口移动循环退出的静默期
const SETTLE_QUIET_MS: u64 = 150;
/// 窗口顶距屏幕顶不超过这么多物理像素视为"拖到了顶边"
const SNAP_TOP_PX: i32 = 72;
/// 监视超时：拖了 30 秒还没松手就放弃监视，避免悬挂任务
const WATCH_TIMEOUT_MS: u64 = 30_000;
/// cursor watcher 轮询间隔
const CURSOR_POLL_MS: u64 = 16;
/// 命中形状边缘迟滞（物理像素）：光标从外往内时多留一点，减少锯齿边缘抖动
const HIT_SLOP_PX: f64 = 2.0;
/// 切换 ignore 状态后至少保持一段时间，避免刚放开光标就又把鼠标事件吞掉
const IGNORE_MIN_MS: u64 = 100;

#[derive(Serialize, Clone)]
pub struct DragSettled {
    /// 结算时窗口左上角的物理坐标
    pub x: i32,
    pub y: i32,
    /// 窗口顶是否贴着屏幕顶边（吸附方向）
    pub snap_top: bool,
}

/// 单一交互 watcher 的共享状态：0=ball，1=island，2=morph
#[derive(Default)]
pub struct InteractionState {
    pub shape: AtomicU8,
    pub dragging: AtomicBool,
    pub ignore_cursor: AtomicBool,
}

impl InteractionState {
    pub fn set_shape(&self, shape: u8) {
        self.shape.store(shape, Ordering::Release);
    }

    fn lock_for_drag(&self) {
        self.dragging.store(true, Ordering::Release);
    }

    fn unlock_after_drag(&self) {
        self.dragging.store(false, Ordering::Release);
    }
}

/// 在当前线程的 per-monitor DPI 上下文中执行物理坐标 API。
fn with_physical_coords<T>(f: impl FnOnce() -> T) -> T {
    unsafe {
        let previous = SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        let result = f();
        if !previous.is_null() {
            SetThreadDpiAwarenessContext(previous);
        }
        result
    }
}

fn point_hits_shape(shape: u8, rect: &RECT, point: &POINT, scale: f64, margin: f64) -> bool {
    let x = point.x as f64 - rect.left as f64;
    let y = point.y as f64 - rect.top as f64;
    let width = (rect.right - rect.left) as f64;
    let height = (rect.bottom - rect.top) as f64;

    match shape {
        0 => {
            let radius_x = 48.0 * scale + margin;
            let radius_y = 48.0 * scale + margin;
            if radius_x <= 0.0 || radius_y <= 0.0 { return false; }
            let dx = (x - width / 2.0) / radius_x;
            let dy = (y - height / 2.0) / radius_y;
            dx * dx + dy * dy <= 1.0
        }
        1 => {
            if x < -margin || y < -margin || x > width + margin || y > height + margin {
                return false;
            }
            let radius = (10.0 * scale + margin).max(0.0);
            if radius == 0.0 { return true; }
            if y > height - radius && x < radius {
                let dx = x - radius;
                let dy = y - (height - radius);
                return dx * dx + dy * dy <= radius * radius;
            }
            if y > height - radius && x > width - radius {
                let dx = x - (width - radius);
                let dy = y - (height - radius);
                return dx * dx + dy * dy <= radius * radius;
            }
            true
        }
        _ => false,
    }
}

/// 按真实光标与当前图形轮廓判断是否需要IgnoreCursor，同步完成、不跨 await。
/// 任何一步取不到就沿用当前状态，避免穿透判定失败时把输入锁死。
fn probe_ignore(app: &AppHandle, shape: u8, current_ignore: bool) -> bool {
    let hwnd = match main_hwnd(app) {
        Ok(h) => h,
        Err(_) => return current_ignore,
    };
    let mut rect = RECT { left: 0, top: 0, right: 0, bottom: 0 };
    let mut cursor = POINT { x: 0, y: 0 };
    let (rect_ok, cursor_ok, dpi) = with_physical_coords(|| unsafe {
        (
            GetWindowRect(hwnd as _, &mut rect),
            GetCursorPos(&mut cursor),
            GetDpiForWindow(hwnd as _),
        )
    });
    if rect_ok == 0 || cursor_ok == 0 || dpi == 0 {
        return current_ignore;
    }
    let scale = dpi as f64 / 96.0;
    let margin = if current_ignore { -HIT_SLOP_PX } else { HIT_SLOP_PX };
    !point_hits_shape(shape, &rect, &cursor, scale, margin)
}

/// 唯一 cursor watcher：拖动时锁定接收；morph 时全窗穿透；稳定形态按真实图形轮廓命中。
pub async fn run_cursor_watcher(app: AppHandle, state: Arc<InteractionState>) {
    let mut last_toggle = std::time::Instant::now();
    loop {
        let Some(win) = app.get_webview_window("main") else {
            tokio::time::sleep(std::time::Duration::from_millis(CURSOR_POLL_MS)).await;
            continue;
        };

        let dragging = state.dragging.load(Ordering::Acquire);
        let shape = state.shape.load(Ordering::Acquire);
        let current_ignore = state.ignore_cursor.load(Ordering::Acquire);
        let should_ignore = if dragging {
            false
        } else if shape == 2 {
            true
        } else {
            probe_ignore(&app, shape, current_ignore)
        };

        if should_ignore != current_ignore && last_toggle.elapsed().as_millis() as u64 >= IGNORE_MIN_MS {
            if win.set_ignore_cursor_events(should_ignore).is_ok() {
                state.ignore_cursor.store(should_ignore, Ordering::Release);
                last_toggle = std::time::Instant::now();
            }
        }
        tokio::time::sleep(std::time::Duration::from_millis(CURSOR_POLL_MS)).await;
    }
}

#[derive(Serialize)]
pub struct NativeRect {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

/// 主窗口的 Win32 句柄
fn main_hwnd(app: &AppHandle) -> Result<*mut core::ffi::c_void, String> {
    let win = app
        .get_webview_window("main")
        .ok_or_else(|| "窗口不存在".to_string())?;
    let hwnd = win.hwnd().map_err(|e| format!("拿不到窗口句柄: {e}"))?;
    Ok(hwnd.0)
}

/// 系统视角的窗口矩形（物理像素，真实值）
#[tauri::command]
pub fn window_rect(app: AppHandle) -> Result<NativeRect, String> {
    let hwnd = main_hwnd(&app)?;
    let mut rect = RECT { left: 0, top: 0, right: 0, bottom: 0 };
    let ok = unsafe { GetWindowRect(hwnd as _, &mut rect) };
    if ok == 0 {
        return Err("GetWindowRect 失败".to_string());
    }
    Ok(NativeRect {
        x: rect.left,
        y: rect.top,
        width: rect.right - rect.left,
        height: rect.bottom - rect.top,
    })
}

/// 直接用物理坐标放置窗口；宽高省略时只挪位置不改尺寸
#[tauri::command]
pub fn place_window(
    app: AppHandle,
    x: i32,
    y: i32,
    width: Option<u32>,
    height: Option<u32>,
) -> Result<(), String> {
    let hwnd = main_hwnd(&app)?;
    let mut flags = SWP_NOZORDER | SWP_NOACTIVATE;
    let (cx, cy) = match (width, height) {
        (Some(w), Some(h)) => (w as i32, h as i32),
        _ => {
            flags |= SWP_NOSIZE;
            (0, 0)
        }
    };
    let ok = unsafe { SetWindowPos(hwnd as _, std::ptr::null_mut(), x, y, cx, cy, flags) };
    if ok == 0 {
        return Err("SetWindowPos 失败".to_string());
    }
    Ok(())
}

/// 拖动监视结束时（含提前返回）一定要解除输入锁定
struct DragGuard(Arc<InteractionState>);

impl Drop for DragGuard {
    fn drop(&mut self) {
        self.0.unlock_after_drag();
    }
}

#[tauri::command]
pub async fn begin_drag_watch(
    app: AppHandle,
    state: State<'_, Arc<InteractionState>>,
) -> Result<(), String> {
    let state = state.inner().clone();
    state.lock_for_drag();
    tauri::async_runtime::spawn(async move {
        let _guard = DragGuard(state);
        // 等左键松开。GetAsyncKeyState 的最高位表示当前是否按下；
        // 合成/程序化触发时左键本来就没按着，第一轮就通过，正好直接结算当前位置
        let started = std::time::Instant::now();
        loop {
            let pressed = (unsafe { GetAsyncKeyState(VK_LBUTTON as i32) } as u16) & 0x8000 != 0;
            if !pressed {
                break;
            }
            if started.elapsed().as_millis() as u64 >= WATCH_TIMEOUT_MS {
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(POLL_MS)).await;
        }

        // 静默一期，等系统的窗口移动循环完全退出、窗口位置不再变化
        tokio::time::sleep(std::time::Duration::from_millis(SETTLE_QUIET_MS)).await;

        let hwnd = match main_hwnd(&app) {
            Ok(h) => h,
            Err(_) => return,
        };
        let mut rect = RECT { left: 0, top: 0, right: 0, bottom: 0 };
        if with_physical_coords(|| unsafe { GetWindowRect(hwnd as _, &mut rect) }) == 0 {
            return;
        }
        let Some(win) = app.get_webview_window("main") else {
            return;
        };
        let Some(monitor) = win.current_monitor().ok().flatten() else {
            return;
        };
        let snap_top = rect.top - monitor.position().y <= SNAP_TOP_PX;
        let _ = win.emit(
            "paloma:drag-settled",
            DragSettled {
                x: rect.left,
                y: rect.top,
                snap_top,
            },
        );
    });
    Ok(())
}

/// 前端切换形态时同步命中形状：ball / island / morph
#[tauri::command]
pub fn set_interaction_shape(
    shape: String,
    state: State<'_, Arc<InteractionState>>,
) -> Result<(), String> {
    let value = match shape.as_str() {
        "ball" => 0,
        "island" => 1,
        "morph" => 2,
        other => return Err(format!("未知形态 {other}")),
    };
    state.set_shape(value);
    Ok(())
}
