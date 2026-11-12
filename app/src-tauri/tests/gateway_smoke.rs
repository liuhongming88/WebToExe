//! 网关引擎原生化 · POC 冒烟测试
//!
//! 验证三条链路（真实启动内嵌 axum 网关 + reqwest 请求）：
//! 1. GET /health            → ok:true
//! 2. GET /v1/models         → 免 Key 池目录 >= 28 款
//! 3. POST /v1/chat/completions（具体模型 + auto）→ SSE data: 帧
//!
//! 测试端口用 8797/8796（避开运行中的外挂 8787，避免端口冲突）。

use serde_json::json;
use web_to_exe_lib::gateway;

/// 1) 健康检查 + 2) 模型目录：本地断言，不依赖外网。
#[tokio::test(flavor = "multi_thread")]
async fn smoke_health_and_models() {
    let port = gateway::start_server(8797, 8797).await.expect("端口 8797 绑定失败");
    let client = reqwest::Client::new();

    // 1) /health
    let h: serde_json::Value = client
        .get(format!("http://127.0.0.1:{port}/health"))
        .send()
        .await
        .expect("health 请求失败")
        .json()
        .await
        .expect("health JSON 解析失败");
    assert_eq!(h["ok"], json!(true), "health.ok 应为 true");
    assert_eq!(h["gateway"], json!("free-gateway"), "gateway 标识应一致");
    eprintln!("[smoke1] /health OK: {h}");

    // 2) /v1/models
    let m: serde_json::Value = client
        .get(format!("http://127.0.0.1:{port}/v1/models"))
        .send()
        .await
        .expect("models 请求失败")
        .json()
        .await
        .expect("models JSON 解析失败");
    let data = m["data"].as_array().expect("data 应为数组");
    assert!(data.len() >= 28, "免 Key 池模型数应 >= 28，实际 {}", data.len());
    let has_auto = data.iter().any(|x| x["id"] == json!("auto"));
    let has_gpt_oss = data.iter().any(|x| x["id"] == json!("gpt-oss-120b"));
    assert!(has_auto, "应包含 auto 伪模型");
    assert!(has_gpt_oss, "应包含 gpt-oss-120b");
    eprintln!("[smoke1] /v1/models OK: {} 款（含 auto/fast）", data.len());
}

/// 3) 具体模型 + auto：真实调上游 SSE（外部网络，超时兜底，失败打印不硬断）。
#[tokio::test(flavor = "multi_thread")]
async fn smoke_chat_stream() {
    let port = gateway::start_server(8796, 8796).await.expect("端口 8796 绑定失败");
    let client = reqwest::Client::new();

    // 具体模型 gpt-oss-120b（OVH 匿名档）
    let body = json!({
        "model": "gpt-oss-120b",
        "messages": [{ "role": "user", "content": "say hi in 3 words" }],
        "stream": true,
    });
    let resp = tokio::time::timeout(
        std::time::Duration::from_secs(60),
        client
            .post(format!("http://127.0.0.1:{port}/v1/chat/completions"))
            .json(&body)
            .send(),
    )
    .await
    .expect("上游请求超时（60s）")
    .expect("具体模型上游请求失败");
    assert_eq!(resp.status(), 200, "具体模型应返回 200");
    let text = resp.text().await.unwrap_or_default();
    assert!(text.contains("data:"), "应含 SSE data 帧");
    assert!(text.contains("[DONE]") || text.contains("finish_reason"), "应有终止帧");
    eprintln!(
        "[smoke3] 具体模型 SSE OK，收到 {} 字节，片段：{}",
        text.len(),
        &text[..text.len().min(160)]
    );

    // auto：自动切换（候选链试首字）
    let body2 = json!({
        "model": "auto",
        "messages": [{ "role": "user", "content": "say hi in 3 words" }],
        "stream": true,
    });
    let resp2 = tokio::time::timeout(
        std::time::Duration::from_secs(90),
        client
            .post(format!("http://127.0.0.1:{port}/v1/chat/completions"))
            .json(&body2)
            .send(),
    )
    .await
    .expect("auto 请求超时（90s）")
    .expect("auto 上游请求失败");
    assert_eq!(resp2.status(), 200, "auto 应返回 200");
    let text2 = resp2.text().await.unwrap_or_default();
    assert!(text2.contains("data:"), "auto 应含 SSE data 帧");
    eprintln!(
        "[smoke3] auto SSE OK，收到 {} 字节，片段：{}",
        text2.len(),
        &text2[..text2.len().min(160)]
    );
}

/// 4) 非流式（stream=false）：brain.rs 的 chat 函数走此路径，必须返回聚合 JSON。
#[tokio::test(flavor = "multi_thread")]
async fn smoke_chat_nonstream() {
    let port = gateway::start_server(8795, 8795).await.expect("端口 8795 绑定失败");
    let client = reqwest::Client::new();
    let body = json!({
        "model": "gpt-oss-20b",
        "messages": [{ "role": "user", "content": "say hi in 3 words" }],
        "stream": false,
    });
    let resp = tokio::time::timeout(
        std::time::Duration::from_secs(60),
        client
            .post(format!("http://127.0.0.1:{port}/v1/chat/completions"))
            .json(&body)
            .send(),
    )
    .await
    .expect("非流式请求超时（60s）")
    .expect("非流式上游请求失败");
    assert_eq!(resp.status(), 200, "非流式应返回 200");
    let v: serde_json::Value = resp.json().await.expect("非流式 JSON 解析失败");
    let content = v["choices"][0]["message"]["content"].as_str().unwrap_or("");
    assert!(!content.is_empty(), "非流式应返回非空 content");
    eprintln!(
        "[smoke4] 非流式 JSON OK，content 前 100 字：{}",
        &content[..content.len().min(100)]
    );
}

/// 5) 插件市场真实轮询：refresh_market 拉真实 Gitee manifest 替换 seed，
///    再经 /api/market/plugins 返回真实数据（真实 desc 含「Rust 网关」，seed 不含）。
#[tokio::test(flavor = "multi_thread")]
async fn smoke_market_poll() {
    // 真实拉取 Gitee manifest（替换内置 seed）
    let n = gateway::market::refresh_market()
        .await
        .expect("市场清单拉取失败");
    assert!(n >= 1, "市场应至少 1 款，实际 {n}");
    eprintln!("[market] refresh_market OK：{n} 款（真实 manifest 已替换 seed）");

    let port = gateway::start_server(8794, 8794).await.expect("端口 8794 绑定失败");
    let client = reqwest::Client::new();
    let v: serde_json::Value = client
        .get(format!("http://127.0.0.1:{port}/api/market/plugins"))
        .send()
        .await
        .expect("市场请求失败")
        .json()
        .await
        .expect("市场 JSON 解析失败");
    let plugins = v["plugins"].as_array().expect("plugins 应为数组");
    assert!(!plugins.is_empty(), "市场非空");
    let has_provider = plugins.iter().any(|p| p["id"] == json!("provider-dsh-free"));
    assert!(has_provider, "应含 provider-dsh-free");
    let desc = plugins
        .iter()
        .find(|p| p["id"] == json!("provider-dsh-free"))
        .and_then(|p| p["description"].as_str())
        .unwrap_or("");
    // 真实 manifest 的 description 含「Rust 网关」（seed 不含），证明 Mock 已被真实数据替换
    assert!(
        desc.contains("Rust 网关"),
        "应来自真实 manifest（当前 desc={desc}）"
    );
    eprintln!(
        "[market] 真实清单 OK：{} 款，provider-dsh-free desc 含「Rust 网关」",
        plugins.len()
    );
}
