// 拖动结算与窗口几何直控：
// 一、系统级拖动（startDragging）期间 WebView 的事件流被切断，网页收不到松手，
//     所以由 Rust 侧轮询鼠标左键判定松手，位置稳定后读取窗口位置并广播给前端。
//     吸附判定只做"离屏幕顶边近不近"这一件事，几何与动画全在前端（morph.ts / shapes.ts）。
// 二、窗口定位与读取直接走 SetWindowPos / GetWindowRect，作为窗口几何的单一出口。
//     注意：跨缩放系数的多屏环境下，外部测量工具（如 system-aware 的 PowerShell 截屏脚本）
//     读到的坐标会被按主屏缩放系数虚拟化（显示值 = 真实值 × 主屏缩放），排查时以
//     GetWindowRect / DWM 扩展帧边界为准，不要信外部工具的读数。

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};
use windows_sys::Win32::Foundation::RECT;
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_LBUTTON};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    GetWindowRect, SetWindowPos, SWP_NOACTIVATE, SWP_NOZORDER, SWP_NOSIZE,
};

/// 轮询左键的间隔
const POLL_MS: u64 = 16;
/// 松手后等待窗口移动循环退出的静默期
const SETTLE_QUIET_MS: u64 = 150;
/// 窗口顶距屏幕顶不超过这么多物理像素视为"拖到了顶边"
const SNAP_TOP_PX: i32 = 72;
/// 监视超时：拖了 30 秒还没松手就放弃监视，避免悬挂任务
const WATCH_TIMEOUT_MS: u64 = 30_000;

#[derive(Serialize, Clone)]
pub struct DragSettled {
    /// 结算时窗口左上角的物理坐标
    pub x: i32,
    pub y: i32,
    /// 窗口顶是否贴着屏幕顶边（吸附方向）
    pub snap_top: bool,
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

#[tauri::command]
pub async fn begin_drag_watch(app: AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn(async move {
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
        if unsafe { GetWindowRect(hwnd as _, &mut rect) } == 0 {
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
