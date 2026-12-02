//! V9.0 免费算力巡航引擎 · 命令层
//!
//! 前端「算力巡航」与后台主脑通过这些命令观测/驱动巡航引擎：
//! - `cruise_status`  拉取实时状态（统计 + 健康/冷却节点数 + 事件流）
//! - `cruise_scan_now` 立即触发一次全网雷达扫描（5 分钟节流，force 绕过）
//! - `cruise_probe`   手动探活单个冷却节点，或复探全部冷却节点
//! - `cruise_events`  拉取最近事件（供控制台实时流）
//! - `cruise_claim`   自动领取福利脚手架：在网页 AI Webview 注入点击脚本
//! - `cruise_claim_report` 领取结果回传（页面 JS 调用，写统计 + 事件）

use serde_json::{json, Value};

use crate::error::AppError;
use crate::gateway::cruise;

/// 巡航引擎实时状态：统计 + 节点健康分布 + 最近事件。
#[tauri::command]
pub async fn cruise_status() -> Result<Value, AppError> {
    let Some(engine) = cruise::global() else {
        return Ok(json!({ "engine_online": false }));
    };
    let stats = engine.stats.snapshot();
    let snap = crate::gateway::health::global()
        .map(|h| h.snapshot_all(None))
        .unwrap_or_default();
    let degraded = snap.iter().filter(|s| s.state == "degraded").count();
    let healthy = snap.len().saturating_sub(degraded);
    let events = engine.log.recent(40);
    Ok(json!({
        "engine_online": true,
        "stats": serde_json::to_value(&stats).unwrap_or(Value::Null),
        "healthy": healthy,
        "degraded": degraded,
        "total": snap.len(),
        "discovered": cruise::discovered_count(),
        "discovered_total": cruise::discovered_total(),
        "synced": crate::gateway::sync::synced_count(),
        "seconds_since_last_sync": crate::gateway::sync::seconds_since_last_sync(),
        "seconds_since_last_scan": cruise::seconds_since_last_scan(),
        "scan_allowed": cruise::scan_eligible(false),
        "events": serde_json::to_value(&events).unwrap_or(Value::Null),
    }))
}

/// 立即触发全网雷达扫描（GitHub/Gitee 搜 free-api → README 解析 → 探活 → 入池）。
#[tauri::command]
pub async fn cruise_scan_now(force: Option<bool>) -> Result<Value, AppError> {
    let force = force.unwrap_or(false);
    if !cruise::scan_eligible(force) {
        return Ok(json!({
            "ok": false,
            "rate_limited": true,
            "retry_after_secs": 300,
            "seconds_since_last_scan": cruise::seconds_since_last_scan(),
        }));
    }
    let Some(engine) = cruise::global() else {
        return Err(AppError::internal().with_detail("巡航引擎未启动"));
    };
    cruise::mark_scan_started();
    // 雷达找「网关」、同步找「新模型」：两件事并行跑，用户不必排队等两轮网络。
    let (report, sync) = tokio::join!(
        cruise::run_radar_scan(&engine.log, &engine.stats),
        crate::gateway::sync::sync_free_models_locked(&engine.log)
    );
    Ok(json!({
        "ok": true,
        "report": serde_json::to_value(&report).unwrap_or(Value::Null),
        "sync": serde_json::to_value(&sync).unwrap_or(Value::Null),
    }))
}

/// 发现池列表：免 Token 端点爬取结果（来源仓库 / 探活状态 / 是否已自动入池）。
///
/// 与 `cruise_status` 的计数互补：这里给出「爬到了哪些端点」的明细，
/// 供前端【Token 福利 → 免 Token 端点爬取】逐条展示与复探。
#[tauri::command]
pub async fn cruise_endpoints() -> Result<Value, AppError> {
    Ok(json!({ "ok": true, "endpoints": cruise::discovered_snapshot() }))
}

/// 手动探活：传 node 探单个；不传则复探所有冷却中的发现池节点。
#[tauri::command]
pub async fn cruise_probe(node: Option<String>) -> Result<Value, AppError> {
    let Some(engine) = cruise::global() else {
        return Err(AppError::internal().with_detail("巡航引擎未启动"));
    };
    match node {
        Some(id) => {
            let ok = cruise::probe_node(&id, &engine.log).await;
            Ok(json!({ "ok": true, "recovered": ok }))
        }
        None => {
            let mut recovered = 0u64;
            if let Some(health) = crate::gateway::health::global() {
                // 复用复探逻辑：统计恢复数需读返回，这里简单触发一次
                let before = cruise::discovered_count();
                let _ = cruise::reprobe_cooled(health, &engine.log).await;
                let after = cruise::discovered_count();
                recovered = after.saturating_sub(before) as u64;
            }
            Ok(json!({ "ok": true, "recovered": recovered }))
        }
    }
}

/// 拉取最近事件流（控制台实时滚动用）。
#[tauri::command]
pub async fn cruise_events(limit: Option<u64>) -> Result<Value, AppError> {
    let n = limit.unwrap_or(40) as usize;
    let events = cruise::global()
        .map(|e| e.log.recent(n))
        .unwrap_or_default();
    Ok(json!({ "events": serde_json::to_value(&events).unwrap_or(Value::Null) }))
}

// ---------------------------------------------------------------------------
// 自动领取福利脚手架（机制 #2）
// ---------------------------------------------------------------------------

/// 注入网页 AI Webview 的通用领取脚本：
/// 1) 按 selector_hint 或文案（领取/claim/免费额度/立即领取）找按钮并点击；
/// 2) 延时后扫描页面提取额度（元/¥/credits）；
/// 3) 若页面暴露 __TAURI__ 则回传 cruise_claim_report，否则写 window.__CRUISE_CLAIM_RESULT__。
fn claim_inject_script(
    selector_hint: Option<&str>,
    token_id: Option<&str>,
    url: Option<&str>,
) -> String {
    let hint = selector_hint.unwrap_or("");
    let tid = token_id.unwrap_or("");
    let src_url = url.unwrap_or("");
    format!(
        r#"(function(){{
  try {{
    var hint = {hint:?};
    var tid = {tid:?};
    var src = {src_url:?};
    var candidates = [];
    if (hint) {{ try {{ candidates = candidates.concat(Array.prototype.slice.call(document.querySelectorAll(hint))); }} catch(e){{}} }}
    var all = Array.prototype.slice.call(document.querySelectorAll('button, a, [role="button"], .btn, [class*="claim"], [class*="receive"], [class*="lingqu"]'));
    all.forEach(function(el){{ if (candidates.indexOf(el) < 0) candidates.push(el); }});
    var clicked = null;
    for (var i=0; i<candidates.length; i++) {{
      var t = (candidates[i].textContent || '').trim();
      if (/(领取|立即领取|免费领取|claim|get it free|apply|领取福利|薅羊毛)/i.test(t) && t.length < 40) {{
        try {{ candidates[i].click(); clicked = t; break; }} catch(e){{}}
      }}
    }}
    setTimeout(function(){{
      var txt = document.body ? (document.body.innerText || '') : '';
      var quotaText = '';
      var yuan = 0;
      var m1 = txt.match(/([0-9]+(?:\.[0-9]+)?)\s*(元|¥|CNY|RMB)/i);
      var m2 = txt.match(/(?:额度|credits?|quota)[^\d]{{0,8}}([0-9]+(?:\.[0-9]+)?)/i);
      if (m1) {{ quotaText = m1[0]; yuan = parseFloat(m1[1]); }}
      else if (m2) {{ quotaText = m2[0]; yuan = parseFloat(m2[1]); }}
      // 机制 #2 的后半段：领取成功后若页面露出 BaseURL / Key，一并回传，
      // Rust 侧探活通过后自动加密落盘并合成平台 API 配置。
      var apiKey = '';
      var km = txt.match(/(sk-[A-Za-z0-9_-]{{16,}})/);
      if (!km) km = txt.match(/(?:api[_-]?key|access[_-]?token|token)[\s:：=]*["']?([A-Za-z0-9_-]{{16,}})/i);
      if (km) apiKey = km[1];
      var baseUrl = '';
      var urls = txt.match(/https?:\/\/[^\s"'<>]+/g) || [];
      for (var ui=0; ui<urls.length; ui++) {{
        if (/\/v1(?:\/|$)/.test(urls[ui])) {{ baseUrl = urls[ui]; break; }}
      }}
      var result = {{ clicked: !!clicked, clicked_text: clicked, quota_text: quotaText, yuan: yuan, token_id: tid, url: src, api_key: apiKey, base_url: baseUrl, at: Date.now() }};
      window.__CRUISE_CLAIM_RESULT__ = result;
      try {{
        if (window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke) {{
          window.__TAURI__.core.invoke('cruise_claim_report', {{ result: result }});
        }}
      }} catch(e) {{ console.warn('[cruise] report failed', e); }}
    }}, 2200);
  }} catch(e) {{ console.warn('[cruise] claim inject error', e); }}
}})();"#
    )
}

/// 自动领取：若给 url 先导航网页 AI Webview 到领取页，再注入通用点击脚本。
/// 结果异步回传（页面需能调用 __TAURI__，否则落 window.__CRUISE_CLAIM_RESULT__）。
///
/// L7 防线二 · 白嫖防滥用：autoClaim 默认 12 小时冷却（`force=true` 绕过，供用户手动）。
#[tauri::command]
pub async fn cruise_claim(
    app: tauri::AppHandle,
    url: Option<String>,
    selector_hint: Option<String>,
    token_id: Option<String>,
    force: Option<bool>,
) -> Result<Value, AppError> {
    use tauri::Manager;
    // 白嫖防滥用：自动领取（force 未传）必须过 12 小时冷却，防止脚本反复薅免费额度封号。
    if !cruise::claim_eligible(force.unwrap_or(false)) {
        return Ok(json!({
            "ok": false,
            "rate_limited": true,
            "retry_after_secs": cruise::CLAIM_COOLDOWN_SECS,
            "seconds_since_last_claim": cruise::seconds_since_last_claim(),
            "hint": format!(
                "自动领取每 {} 小时只准 1 次（防线二 · 白嫖防滥用）；您可稍后再试或手动领取。",
                cruise::CLAIM_COOLDOWN_SECS / 3600
            ),
        }));
    }
    cruise::mark_claim_started();
    let Some(web) = app.get_webview(crate::commands::app::WEB_CHAT_LABEL) else {
        return Ok(
            json!({ "ok": false, "mounted": false, "hint": "请先打开「网页 AI」窗口，并登录对应平台后再领取" }),
        );
    };
    if let Some(engine) = cruise::global() {
        engine.stats.add_claim_attempt();
        engine.log.push(
            "claimed",
            token_id.as_deref().unwrap_or(""),
            format!("开始自动领取：{}", url.as_deref().unwrap_or("当前网页")),
        );
    }
    // 若指定了领取页，先导航过去
    if let Some(ref u) = url {
        let nav = format!(
            "(function(){{ try {{ window.location.href = {u:?}; }} catch(e){{}} }})();",
            u = u
        );
        let _ = web.eval(&nav);
        // 等页面加载（硬延时，简单可靠；领取页多为静态活动页）
        tokio::time::sleep(std::time::Duration::from_millis(3800)).await;
    }
    let script = claim_inject_script(
        selector_hint.as_deref(),
        token_id.as_deref(),
        url.as_deref(),
    );
    match web.eval(&script) {
        Ok(_) => Ok(
            json!({ "ok": true, "pending": true, "hint": "已注入领取脚本，结果将回传至控制台事件流" }),
        ),
        Err(e) => Ok(json!({ "ok": false, "mounted": true, "error": e.to_string() })),
    }
}

/// 领取结果回传（由注入页面的 JS 通过 __TAURI__.invoke 调用）：写统计 + 推事件。
#[tauri::command]
pub async fn cruise_claim_report(result: Value) -> Result<Value, AppError> {
    let yuan = result.get("yuan").and_then(|v| v.as_f64()).unwrap_or(0.0);
    let clicked = result
        .get("clicked")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let quota_text = result
        .get("quota_text")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let token_id = result
        .get("token_id")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if yuan > 0.0 {
        if let Some(e) = cruise::global() {
            e.stats.add_claimed(yuan);
            e.log.push(
                "claimed",
                token_id,
                format!("自动领取成功：{quota_text}（≈ {yuan} 元额度）"),
            );
        }
    } else if clicked {
        if let Some(e) = cruise::global() {
            e.stats.add_claimed(0.0);
            e.log.push(
                "claimed",
                token_id,
                format!("已点击领取：{quota_text}（未识别到数值额度）"),
            );
        }
    }

    // 机制 #2 后半段：领取页若露出 BaseURL + Key，探活通过后自动合成 API 配置。
    let base_url = result
        .get("base_url")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let api_key = result.get("api_key").and_then(|v| v.as_str()).unwrap_or("");
    let source = result
        .get("url")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("自动领取页");
    let mut imported: Option<String> = None;
    if !base_url.trim().is_empty() && !api_key.trim().is_empty() {
        if let Some(e) = cruise::global() {
            imported =
                cruise::import_claimed_pool(base_url, api_key, source, &e.log, &e.stats).await;
            if imported.is_none() {
                e.log.push(
                    "claimed",
                    token_id,
                    "领取页暴露了 BaseURL/Key，但探活未通过或端点已存在，未导入配置",
                );
            }
        }
    }
    Ok(json!({ "ok": true, "recorded": yuan > 0.0 || clicked, "imported": imported }))
}
