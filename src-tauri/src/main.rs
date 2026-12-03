// Paloma · 桌面 Agent 小精灵。
// 窗口尺寸/透明/置顶在 tauri.conf.json 声明；Rust 侧只承担网页做不到的事：
// 系统级拖动期间的松手判定与透明区域的点击穿透（见 drag_settle.rs）。
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::sync::Arc;
use tauri::Manager;

mod drag_settle;

fn main() {
    tauri::Builder::default()
        .manage(Arc::new(drag_settle::InteractionState::default()))
        .invoke_handler(tauri::generate_handler![
            drag_settle::begin_drag_watch,
            drag_settle::place_window,
            drag_settle::window_rect,
            drag_settle::set_interaction_shape
        ])
        .setup(|app| {
            let handle = app.handle().clone();
            let state = handle.state::<Arc<drag_settle::InteractionState>>().inner().clone();
            tauri::async_runtime::spawn(drag_settle::run_cursor_watcher(handle, state));
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
