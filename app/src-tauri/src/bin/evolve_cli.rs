//! wte-evolve-cli —— 无 UI 驱动「全自动进化」链路（验证 / 自动化 / CI 用）。
//!
//! 等价于 GUI 的「🤖 全自动进化」，但不开窗口、不 emit UI 日志：
//!   git clone 影子沙箱 → 种子预筛 → 模型受限动作（list/read/edit/check/finish）
//!   → 每步回灌真实 cargo check → 编译通过后（可选 --auto-finish）跑 cargo test --lib。
//!
//! 用法：
//!   wte-evolve-cli --brief "给 app/src-tauri/src/evolve/mod.rs 顶部加一行注释" [--steps 12] [--auto-finish]
//!
//! 安全不变式与 GUI 路径完全一致：写盘仍走沙箱 `resolve_inside` + 防符号链接逃逸，
//! 模型不能执行任意命令；出包（签名私钥 / 启动器 / 人类 Token 授权）仍只属 GUI 路径。

use web_to_exe_lib::cli_run;

#[tokio::main]
async fn main() {
    let mut brief: Option<String> = None;
    let mut steps: Option<u32> = None;
    let mut auto_finish = false;
    let mut preflight = false;
    let mut tier = web_to_exe_lib::parse_tier("workspace");

    let mut args = std::env::args().skip(1);
    while let Some(a) = args.next() {
        match a.as_str() {
            "--brief" | "-b" => brief = args.next(),
            "--steps" | "-s" => steps = args.next().and_then(|v| v.parse().ok()),
            "--auto-finish" => auto_finish = true,
            "--preflight" => preflight = true,
            "--tier" | "-t" => {
                if let Some(v) = args.next() {
                    tier = web_to_exe_lib::parse_tier(&v);
                }
            }
            "--help" | "-h" => {
                eprintln!(
                    "用法：wte-evolve-cli --brief \"进化目标\" [--steps N] [--auto-finish] [--tier read-only|workspace|full] | --preflight"
                );
                return;
            }
            other => {
                eprintln!("未知参数：{other}");
                eprintln!(
                    "用法：wte-evolve-cli --brief \"进化目标\" [--steps N] [--auto-finish] [--tier read-only|workspace|full] | --preflight"
                );
                std::process::exit(2);
            }
        }
    }

    // 环境自检：只想确认「这台机器现在能不能进化」时用，不 clone、不调模型。
    if preflight {
        let pf = web_to_exe_lib::evolve_preflight();
        match serde_json::to_string_pretty(&pf) {
            Ok(s) => println!("{s}"),
            Err(e) => eprintln!("[evolve-cli] 预检序列化失败：{e}"),
        }
        std::process::exit(if pf.can_auto_run { 0 } else { 1 });
    }

    let brief = match brief {
        Some(b) if !b.trim().is_empty() => b,
        _ => {
            eprintln!("错误：需要 --brief \"进化目标\"");
            std::process::exit(2);
        }
    };

    match cli_run(Some(brief), steps, Some(auto_finish), tier).await {
        Ok(r) => {
            println!(
                "[evolve-cli] ok={} steps={} edits={} last_check_ok={} state={}",
                r.ok, r.steps, r.edits, r.last_check_ok, r.state
            );
            if !r.summary.is_empty() {
                println!("[evolve-cli] summary={}", r.summary);
            }
            if let Some(pe) = &r.patch_zip {
                println!("[evolve-cli] patch_zip={pe}");
            }
            if let Some(le) = &r.last_error {
                println!("[evolve-cli] last_error={le}");
            }
            std::process::exit(if r.ok { 0 } else { 1 });
        }
        Err(e) => {
            eprintln!("[evolve-cli] 失败：{} {}", e.code, e.message);
            std::process::exit(1);
        }
    }
}
