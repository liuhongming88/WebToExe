//! 网关引擎原生化 · POC 冒烟测试
//!
//! 验证三条链路（真实启动内嵌 axum 网关 + reqwest 请求）：
//! 1. GET /health            → ok:true
//! 2. GET /v1/models         → 免 Key 池目录 >= 28 款
//! 3. POST /v1/chat/completions（具体模型 + auto）→ SSE data: 帧
//!
//! 端口用内核动态分配（bind :0 拿空闲端口），规避 Windows TIME_WAIT 导致的
//! 同端口连续 rebind 失败（cargo test 重复跑同一测试文件时尤其明显）。

use serde_json::json;
use web_to_exe_lib::gateway;

/// 用内核分配的空闲端口启动网关（规避 TIME_WAIT 端口冲突，测试可重复跑）。
async fn start_test_server() -> u16 {
    let probe = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("探测空闲端口失败");
    let port = probe.local_addr().unwrap().port();
    drop(probe);
    gateway::start_server(port, port)
        .await
        .expect("测试网关启动失败")
}

/// 同上，但可注入每日配额限额（冒烟测试避免并行 env 串扰）。
async fn start_test_server_with_limits(limits: Option<(u64, u64)>) -> u16 {
    let probe = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("探测空闲端口失败");
    let port = probe.local_addr().unwrap().port();
    drop(probe);
    gateway::start_server_with_limits(port, port, limits)
        .await
        .expect("测试网关启动失败")
}

/// 1) 健康检查 + 2) 模型目录：本地断言，不依赖外网。
#[tokio::test(flavor = "multi_thread")]
async fn smoke_health_and_models() {
    let port = start_test_server().await;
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

/// 上游不可用的状态码：这两条用例依赖真实免费模型，对方限流/欠费/故障时网关会退回 502。
/// 按本文件既有约定「失败打印不硬断」，此时跳过而不是把外网波动当成本仓库回归。
fn upstream_unavailable(status: u16) -> bool {
    matches!(status, 401 | 403 | 429 | 502 | 503 | 504)
}

/// 3) 具体模型 + auto：真实调上游 SSE（外部网络，超时兜底，失败打印不硬断）。
#[tokio::test(flavor = "multi_thread")]
async fn smoke_chat_stream() {
    let port = start_test_server().await;
    let client = reqwest::Client::new();
    let token = gateway::gateway_token();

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
            .header("Authorization", format!("Bearer {token}"))
            .json(&body)
            .send(),
    )
    .await
    .expect("上游请求超时（60s）")
    .expect("具体模型上游请求失败");
    if upstream_unavailable(resp.status().as_u16()) {
        eprintln!(
            "[smoke3] 上游暂不可用（HTTP {}），跳过具体模型 SSE 断言",
            resp.status()
        );
        return;
    }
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
            .header("Authorization", format!("Bearer {token}"))
            .json(&body2)
            .send(),
    )
    .await
    .expect("auto 请求超时（90s）")
    .expect("auto 上游请求失败");
    if upstream_unavailable(resp2.status().as_u16()) {
        eprintln!(
            "[smoke3] 上游暂不可用（auto HTTP {}），跳过 auto SSE 断言",
            resp2.status()
        );
        return;
    }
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
    let port = start_test_server().await;
    let client = reqwest::Client::new();
    let token = gateway::gateway_token();
    let body = json!({
        "model": "gpt-oss-20b",
        "messages": [{ "role": "user", "content": "say hi in 3 words" }],
        "stream": false,
    });
    let resp = tokio::time::timeout(
        std::time::Duration::from_secs(60),
        client
            .post(format!("http://127.0.0.1:{port}/v1/chat/completions"))
            .header("Authorization", format!("Bearer {token}"))
            .json(&body)
            .send(),
    )
    .await
    .expect("非流式请求超时（60s）")
    .expect("非流式上游请求失败");
    if upstream_unavailable(resp.status().as_u16()) {
        eprintln!(
            "[smoke4] 上游暂不可用（HTTP {}），跳过非流式断言",
            resp.status()
        );
        return;
    }
    assert_eq!(resp.status(), 200, "非流式应返回 200");
    let v: serde_json::Value = resp.json().await.expect("非流式 JSON 解析失败");
    let content = v["choices"][0]["message"]["content"].as_str().unwrap_or("");
    assert!(!content.is_empty(), "非流式应返回非空 content");
    eprintln!(
        "[smoke4] 非流式 JSON OK，content 前 100 字：{}",
        &content[..content.len().min(100)]
    );
}

/// 6) 动态 Token 鉴权（安全加固）：无 token / 错 token → 401；正确 token 但坏消息 → 400。
#[tokio::test(flavor = "multi_thread")]
async fn smoke_auth_required() {
    let port = start_test_server().await;
    let client = reqwest::Client::new();
    let body = json!({
        "model": "gpt-oss-120b",
        "messages": [{ "role": "user", "content": "hi" }],
        "stream": false,
    });
    let url = format!("http://127.0.0.1:{port}/v1/chat/completions");

    // 无 Authorization → 401
    let r = client.post(&url).json(&body).send().await.expect("请求失败");
    assert_eq!(r.status(), 401, "无 token 应 401");
    let v: serde_json::Value = r.json().await.unwrap();
    assert_eq!(v["error"]["code"], json!("unauthorized"), "错误码应为 unauthorized");

    // 错误 token → 401
    let r = client
        .post(&url)
        .header("Authorization", "Bearer wrong-token")
        .json(&body)
        .send()
        .await
        .expect("请求失败");
    assert_eq!(r.status(), 401, "错 token 应 401");

    // 正确 token + 空 messages → 400（鉴权通过，走消息校验）
    let r = client
        .post(&url)
        .header("Authorization", format!("Bearer {}", gateway::gateway_token()))
        .json(&json!({ "model": "auto", "messages": [] }))
        .send()
        .await
        .expect("请求失败");
    assert_eq!(r.status(), 400, "鉴权通过后空 messages 应 400");
    eprintln!("[smoke6] 动态 Token 鉴权 OK：401/401/400 均符合预期");
}

/// 7) 每日配额熔断：把请求限额压到 1，第 2 次 → 429 quota_exceeded。
///    （第 1 次用空 messages 快速返回 400，不耗上游；配额检查在消息校验之前。）
///    限额经 start_server_with_limits 注入，不污染全局 env（冒烟测试并行，避免串扰）。
#[tokio::test(flavor = "multi_thread")]
async fn smoke_quota_exceeded() {
    let port = start_test_server_with_limits(Some((1, 100_000))).await;
    let client = reqwest::Client::new();
    let url = format!("http://127.0.0.1:{port}/v1/chat/completions");
    let body = json!({ "model": "auto", "messages": [] });
    let auth = format!("Bearer {}", gateway::gateway_token());

    // 第 1 次：鉴权过、配额放行、空 messages → 400（不耗上游）
    let r = client
        .post(&url)
        .header("Authorization", &auth)
        .json(&body)
        .send()
        .await
        .expect("请求失败");
    assert_eq!(r.status(), 400, "第 1 次应 400（消息校验）");

    // 第 2 次：配额超限 → 429
    let r = client
        .post(&url)
        .header("Authorization", &auth)
        .json(&body)
        .send()
        .await
        .expect("请求失败");
    assert_eq!(r.status(), 429, "第 2 次应 429（配额超限）");
    let v: serde_json::Value = r.json().await.unwrap();
    assert_eq!(v["error"]["code"], json!("quota_exceeded"), "错误码应为 quota_exceeded");
    assert!(
        v["error"]["message"].as_str().unwrap_or("").contains("今日"),
        "提示应含「今日」字样"
    );
    eprintln!("[smoke7] 每日配额熔断 OK：400 → 429 quota_exceeded");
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

    let port = start_test_server().await;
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
