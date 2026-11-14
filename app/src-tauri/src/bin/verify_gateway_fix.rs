//! 临时验证工具：同进程启动网关 + 带动态 token 调 chat/completions。
//! 复现用户真实场景：model = free-pool/auto，stream = true（读取 SSE 流）。
//! 用法：cargo run --release --bin verify_gateway_fix [model] [stream]
//!   默认 model=free-pool/auto stream=true —— 完全复现「写代码」主通道请求。
use std::time::Duration;

use futures_util::StreamExt;

#[tokio::main]
async fn main() {
    let port: u16 = 8799;
    let model = std::env::args().nth(1).unwrap_or_else(|| "free-pool/auto".into());
    let stream = std::env::args().nth(2).unwrap_or_else(|| "true".into());
    eprintln!("[verify] 同进程启动网关 :{port}（动态 token 鉴权 + no_proxy 转发修复）…");
    match web_to_exe_lib::gateway::start_server_with_limits(port, port, Some((100, 100_000))).await {
        Ok(_) => eprintln!("[verify] 网关已就绪"),
        Err(e) => {
            eprintln!("[verify] 网关启动失败：{e}");
            std::process::exit(1);
        }
    }
    let token = web_to_exe_lib::gateway::gateway_token();
    eprintln!("[verify] token 已取（同进程，与网关一致），model={model} stream={stream}");

    let body = serde_json::json!({
        "model": model,
        "messages": [{"role":"user","content":"只回复两个字：正常"}],
        "stream": stream == "true",
        "max_tokens": 512,
    });
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(150))
        .build()
        .unwrap();
    let url = format!("http://127.0.0.1:{port}/v1/chat/completions");
    let t0 = std::time::Instant::now();
    match client
        .post(&url)
        .header("Authorization", format!("Bearer {token}"))
        .header("Content-Type", "application/json")
        .json(&body)
        .send()
        .await
    {
        Ok(resp) => {
            let status = resp.status();
            if stream == "true" && status.is_success() {
                // 流式：读 SSE 首块 + 总字节数
                let mut stream = resp.bytes_stream();
                let mut first_chunk: Option<Vec<u8>> = None;
                let mut total: usize = 0;
                let mut chunks: usize = 0;
                let mut first_ms = 0u128;
                while let Some(item) = stream.next().await {
                    match item {
                        Ok(b) => {
                            if first_chunk.is_none() {
                                first_ms = t0.elapsed().as_millis();
                                first_chunk = Some(b.to_vec());
                            }
                            total += b.len();
                            chunks += 1;
                            if total > 65536 || chunks > 200 {
                                break; // 足够判定，不用读完
                            }
                        }
                        Err(e) => {
                            println!("[verify] ❌ 流读错误：{e}");
                            std::process::exit(1);
                        }
                    }
                }
                let head = String::from_utf8_lossy(first_chunk.as_deref().unwrap_or(b""));
                let head_trunc = &head[..head.len().min(160)];
                println!("[verify] HTTP {status} · 首字 {first_ms}ms · 累计 {total}B/{chunks}块");
                println!("[verify] 首块: {head_trunc}");
                println!("[verify] ✅ 网关→上游流式成功（无 502）");
            } else {
                let text = resp.text().await.unwrap_or_default();
                println!("[verify] HTTP {status} · {}ms", t0.elapsed().as_millis());
                println!("[verify] body: {}", &text[..text.len().min(600)]);
                if status.is_success() {
                    println!("[verify] ✅ 网关→上游转发成功（修复生效，无 502）");
                } else {
                    println!("[verify] ❌ 仍非 2xx（需排查，见 body）");
                }
            }
        }
        Err(e) => println!("[verify] ❌ 请求失败：{e}"),
    }
}
