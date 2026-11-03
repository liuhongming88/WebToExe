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

fn chrono_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 子进程日志攒批推流：每 100ms 或累积满 20 行合并为一条 `build://log` 事件。
///
/// 逐行 emit 在 g++ 大量告警/长输出时会打爆 IPC 通道（每行一次事件+JSON 序列化），
/// 攒批后 CPU 占用显著下降。多行文本以 \n 连接放在 line 字段，前端原样展示。
pub async fn batched_log_pump<R>(
    app: tauri::AppHandle,
    build_id: String,
    stream: &'static str,
    reader: R,
) where
    R: tokio::io::AsyncRead + Unpin,
{
    use tokio::io::AsyncBufReadExt;

    let flush = |pending: &mut Vec<String>| {
        if pending.is_empty() {
            return;
        }
        let joined = pending.join("\n");
        pending.clear();
        emit_build(
            &app,
            &build_id,
            "log",
            serde_json::json!({
                "stream": stream,
                "line": joined,
                "ts": chrono_ms(),
            }),
        );
    };

    let mut buf = tokio::io::BufReader::new(reader);
    let mut pending: Vec<String> = Vec::new();
    let mut tick = tokio::time::interval(std::time::Duration::from_millis(100));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut line = String::new();
    loop {
        tokio::select! {
            n = buf.read_line(&mut line) => {
                match n {
                    Ok(0) => break,               // EOF
                    Ok(_) => {
                        let t = line.trim_end().to_string();
                        line.clear();
                        if !t.is_empty() {
                            pending.push(t);
                            if pending.len() >= 20 {
                                flush(&mut pending);
                            }
                        }
                    }
                    Err(_) => break,
                }
            }
            _ = tick.tick() => {
                flush(&mut pending);
            }
        }
    }
    flush(&mut pending);
}
