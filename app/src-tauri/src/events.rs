//! 事件发射公共模块：把壳内事件推送给前端。

use tauri::Emitter;

pub fn emit_toolchain(app: &tauri::AppHandle, id: &str, event: &str, payload: serde_json::Value) {
    let name = format!("toolchain://{}", event);
    let mut p = payload;
    if let Some(obj) = p.as_object_mut() {
        obj.insert("id".to_string(), serde_json::json!(id));
    }
    if let Err(e) = app.emit(&name, p) {
        eprintln!("[WebToExe] toolchain 事件发射失败 {}: {}", name, e);
    }
}

pub fn emit_build(app: &tauri::AppHandle, build_id: &str, event: &str, payload: serde_json::Value) {
    let name = format!("build://{}", event);
    let mut p = payload;
    if let Some(obj) = p.as_object_mut() {
        obj.insert("buildId".to_string(), serde_json::json!(build_id));
    }
    if let Err(e) = app.emit(&name, p) {
        eprintln!("[WebToExe] build 事件发射失败 {}: {}", name, e);
    }
}
