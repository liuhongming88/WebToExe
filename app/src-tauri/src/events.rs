//! 事件发射公共模块：把壳内事件推送给前端。

use tauri::Emitter;

pub fn emit_toolchain<R: tauri::Runtime>(app: &tauri::AppHandle<R>, id: &str, event: &str, payload: serde_json::Value) {
    let name = format!("toolchain://{}", event);
    let mut p = payload;
    if let Some(obj) = p.as_object_mut() {
        obj.insert("id".to_string(), serde_json::json!(id));
    }
    if let Err(e) = app.emit(&name, p) {
        eprintln!("[WebToExeLhm] toolchain 事件发射失败 {}: {}", name, e);
    }
}

pub fn emit_build(app: &tauri::AppHandle, build_id: &str, event: &str, payload: serde_json::Value) {
    let name = format!("build://{}", event);
    let mut p = payload;
    if let Some(obj) = p.as_object_mut() {
        obj.insert("buildId".to_string(), serde_json::json!(build_id));
    }
    if let Err(e) = app.emit(&name, p) {
        eprintln!("[WebToExeLhm] build 事件发射失败 {}: {}", name, e);
    }
}

/// 内核级「必须让用户看见」的错误（账本落盘失败等）。
///
/// 为什么独立一个通道：L6 账本是验收命门，写入失败以前被 `let _ = append(...)` 吞掉，
/// 结果是"预算开着、账本一条没有、谁也不知道"。这里统一发 `kernel://error`，
/// 前端必须红字 + toast，绝不静默。
pub fn emit_kernel_error(code: &str, message: &str) {
    let Some(app) = crate::app_handle() else {
        // setup 之前 / 单元测试：只落 stderr，不 panic
        eprintln!("[kernel][{code}] {message}");
        return;
    };
    let payload = serde_json::json!({ "code": code, "message": message });
    if let Err(e) = app.emit("kernel://error", payload) {
        eprintln!("[kernel][{code}] 事件发射失败: {e} / {message}");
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
/// 日志行的旁路收集器：日志泵在 emit 给前端的同时，把原始行也攒在这里。
/// 用途：构建失败时把**完整 stderr**塞进 BuildDone.error，避免前端日志被裁剪后只剩一句
/// 「编译失败」，导致 AI 拿不到真实红字只能瞎改。
pub type LineSink = std::sync::Arc<std::sync::Mutex<Vec<String>>>;

/// 旁路缓冲上限（行）：stderr 再长也只留最后这些行，够定位错误且不撑爆内存
const SINK_MAX_LINES: usize = 400;

pub async fn batched_log_pump<R>(
    app: tauri::AppHandle,
    build_id: String,
    stream: &'static str,
    reader: R,
) where
    R: tokio::io::AsyncRead + Unpin,
{
    batched_log_pump_to(app, build_id, stream, reader, None, None).await;
}

/// 带旁路收集的日志泵：sink 为 Some 时，每一行都同时写进 sink。
/// `yield_push` 为 Some 时，每 flush 一批前把该批逐行推给 M3-1 yield store
/// （构建输出增量缓存）；None 表示不接入（非 cpp17 构建或开关关闭）。
pub async fn batched_log_pump_to<R>(
    app: tauri::AppHandle,
    build_id: String,
    stream: &'static str,
    reader: R,
    sink: Option<LineSink>,
    yield_push: Option<Box<dyn Fn(&str, &str) + Send + Sync>>,
) where
    R: tokio::io::AsyncRead + Unpin,
{
    use tokio::io::AsyncBufReadExt;

    let flush = |pending: &mut Vec<String>| {
        if pending.is_empty() {
            return;
        }
        // M3-1：构建输出增量缓存（在 emit 前逐行推，保证拉取时序先于事件）
        if let Some(push) = &yield_push {
            for l in pending.iter() {
                push(stream, l);
            }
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
                            if let Some(s) = &sink {
                                if let Ok(mut v) = s.lock() {
                                    v.push(t.clone());
                                    if v.len() > SINK_MAX_LINES {
                                        let drop_n = v.len() - SINK_MAX_LINES;
                                        v.drain(0..drop_n);
                                    }
                                }
                            }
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
