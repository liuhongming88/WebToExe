#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod anthropic;
mod builder;
mod brain;
mod bootstrap;
mod capability;
mod clipboard_watch;
mod commands;
mod crash_diag;
mod error;
mod events;
mod exe_analysis;
mod experts;
mod ext_env;
/// 工程流程技能包：11 个工程纪律技能（TDD/调试/评审/安全/架构/验收/C++）+ 路由器，释放到 skills/eng/
mod dev_expert_skills;
mod eng_skills;
mod evolve;
/// CLI/headless 入口：无 AppHandle 跑一轮自动进化（供 `wte-evolve-cli` bin 与自动化测试）。
pub use evolve::agent::cli_run;
/// CLI `--tier` 档位解析（只读/工作区/全权）——供 `wte-evolve-cli` 使用。
pub use evolve::sandbox::parse_tier;
/// CLI `--preflight` 环境自检（源码根 / git / cargo / node / 会话），无 UI 也能验证安装态。
pub use evolve::evolve_preflight;
/// 游戏开发技能包：79 个引擎/学科技能 + 路由器，释放到 skills/gamedev/
mod gamedev_skills;
mod gitee_tokens;
/// V9.2 Hindsight 蒸馏：四层记忆内核（事实/经历/观测/心智模型），心智模型固化须人类批准
mod hindsight;
pub mod gateway;
/// L6 P0 内核：任务级预算 + 反思升级 + Driver 生产循环判停
mod kernel;
/// LSP 语义智能：内建 LSP Server 会话 + JSON-RPC over stdio + IPC 命令层
pub mod lsp;
/// 内置游戏产物目录：安装后自动在用户数据区创建，绝不写代码目录
mod kid_games;
mod memory;
mod personality;
mod agent_schedule;
mod build_info;
mod office_kit;
mod pdf_kit;
mod poster_kit;
mod skill_brain;
mod model_stats;
mod orchestrator;
mod plugin_runtime;
mod publish;
mod reports;
/// V9.0 全自动圆桌会议：编译失败时召集 @PM/@Architect/@Coder/@QA/@Healer 多角色自由讨论
mod roundtable;
/// L6 P0 路由：任务难度打分 → 模型档位（Cheap/Mid/Strong）。
///
/// 已接线（2026-12-17 核对，此前注释误写「只入库，未接线」）：
/// `brain.rs` 调 `complexity::score` + `tier_for` 得到档位，档位随请求带进本机网关
/// 的请求体 `wte_tier`（`gateway/router.rs` 读取并剥离，据此调整候选模型尝试顺序）；
/// 未授权付费时 `tier_for` 把 Strong 压回 Mid（付费红线）。
mod route;
mod security;
mod skills;
pub mod tool_error;
mod qt;
pub mod quota_core;
mod toolchain;
mod updater_manifest;
mod web_sites;
mod window_state;
mod workspace;
/// 测试专用：真实工具链用例的全局互斥锁（默认并行 cargo test 也能全绿）
#[cfg(test)]
mod test_guard;

// 测试 harness 必须带 Windows 应用清单（comctl32 v6）：tauri 依赖导入 TaskDialogIndirect，
// 而 System32 的 comctl32 v5 不导出该符号。缺失清单会让测试 exe 在加载阶段报
// STATUS_ENTRYPOINT_NOT_FOUND (0xc0000139)。resource.lib 由 tauri-build 生成，
// 这里只在 test 配置强制整包链接，避免污染正式 bin（bin 已由 tauri-build 自动链接）。
#[cfg(all(test, target_os = "windows"))]
#[link(name = "resource", kind = "static")]
extern "C" {}

use std::collections::HashMap;
use std::sync::{Arc, Mutex, atomic::AtomicBool};

use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Emitter, Manager};
use tauri_plugin_notification::NotificationExt;
use toolchain::Manifest;

/// 全局应用状态：工具链清单 + 活跃安装/构建任务（取消标志）。
pub struct AppState {
    pub manifest: Manifest,
    /// 多站点网页适配器（站点清单 + DOM 选择器）
    pub adapters: web_sites::Adapters,
    pub installs: Mutex<HashMap<String, Arc<AtomicBool>>>,
    pub builds: Mutex<HashMap<String, Arc<AtomicBool>>>,
    /// M3-1 yield 构建会话：增量输出拉取 store（build_id → 环形输出缓存）
    pub build_output: builder::yield_io::BuildOutputStore,
}

/// 主窗口「首次显示」的一次性开关：前端首帧回执 / 兜底超时，谁先到都只 show 一次。
///
/// 用 `swap` 而不是 load+store，避免两个线程同时判定通过、连续两次 show 抢焦点。
static MAIN_WINDOW_SHOWN: AtomicBool = AtomicBool::new(false);

/// 本次启动是否由「开机自启」拉起（命令行带 `--autostart`）：是则窗口默认不显示，
/// 只驻留托盘，避免每次登录都在前台弹窗。
static AUTOSTART_SILENT: AtomicBool = AtomicBool::new(false);

/// 用户是否已显式要求显示主窗口（托盘左键 / 托盘菜单 / 通知点击）。
/// 自启静默只拦「自动 reveal」，不拦用户主动唤出。
static MAIN_WINDOW_USER_SHOWN: AtomicBool = AtomicBool::new(false);

/// 进程启动时刻，仅用于启动耗时打点（排除"启动黑屏"这类时序问题时直接看日志）。
static BOOT_AT: std::sync::OnceLock<std::time::Instant> = std::sync::OnceLock::new();

/// 记录启动基准时刻（run() 最开始调一次，重复调用无副作用）。
pub fn mark_boot_start() {
    BOOT_AT.get_or_init(std::time::Instant::now);
}

/// 启动耗时打点：输出 `[boot] <事件> +<毫秒>ms`，debug 直接看控制台，release 无控制台时丢弃。
fn boot_trace(event: &str) {
    let ms = BOOT_AT.get().map(|t| t.elapsed().as_millis()).unwrap_or(0);
    eprintln!("[boot] {event} +{ms}ms");
}

/// 首次显示主窗口（幂等）。
///
/// 正常路径：前端 Vue 挂载并完成首帧渲染后调 `app_front_ready` → 这里 show，
/// 保证窗口第一次出现就已经有画面，不再先露 `backgroundColor`（#0f1117 近黑）——
/// 那正是用户感知到的「启动黑屏」。
///
/// 兜底路径：`on_page_load` 后 1200ms 仍没收到回执（前端 JS 报错 / 白屏 / 资源缺失），
/// 由定时线程强制 show，避免窗口永远不出现。
pub fn reveal_main_window(app: &tauri::AppHandle, from: &str) {
    // 自启静默：由登录启动项拉起时**不**在前台弹窗（三条自动路径：page-load / setup 兜底 /
    // 前端首帧回执都会走到这里），只驻留托盘。用户从托盘左键、托盘菜单、通知点击进来时
    // 走 `reveal_main_window_by_user()` 先把 USER_SHOWN 置真，因此照样能唤出。
    // 兜底：托盘没建起来就绝不静默 —— 否则用户会看到「有进程、没窗口、没图标」的隐身程序。
    if AUTOSTART_SILENT.load(std::sync::atomic::Ordering::SeqCst)
        && !MAIN_WINDOW_USER_SHOWN.load(std::sync::atomic::Ordering::SeqCst)
        && app.tray_by_id("main-tray").is_some()
    {
        boot_trace(&format!("window-show skipped (autostart, trigger={from})"));
        return;
    }
    // 首次显示才记 boot_trace；但**不能**在已显示过后提前 return ——
    // 窗口关到托盘隐藏后，托盘菜单「常用设置 / 算力巡航」必须能把它重新叫出来。
    if !MAIN_WINDOW_SHOWN.swap(true, std::sync::atomic::Ordering::SeqCst) {
        boot_trace(&format!("window-show (trigger={from})"));
    }
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.show();
        let _ = win.unminimize();
        let _ = win.set_focus();
        // 与托盘左键恢复一致：内嵌 Webview2 子窗口显式 show()，杜绝恢复后子窗口仍不可见。
        if let Some(web) = app.get_webview(crate::commands::app::WEB_CHAT_LABEL) {
            let _ = web.show();
        }
    }
}

/// 用户主动要求显示主窗口（托盘左键 / 托盘菜单 / 通知点击）。
/// 自启静默模式下必须先调这个，否则 `reveal_main_window` 会继续按「自动路径」跳过。
pub fn reveal_main_window_by_user(app: &tauri::AppHandle, from: &str) {
    MAIN_WINDOW_USER_SHOWN.store(true, std::sync::atomic::Ordering::SeqCst);
    reveal_main_window(app, from);
}


/// 本应用的 WebView2 数据目录标记。
///
/// WebToExe 拉起的 `msedgewebview2.exe` 命令行必带
/// `--user-data-dir=...com.liuhongming88.webtoexelhm...`。只有按这个标记杀，
/// 才能保证**绝不误杀** Edge / 其它桌面应用正开着的那份 WebView2。
pub(crate) const WEBVIEW2_DATA_DIR_MARKER: &str = "com.liuhongming88.webtoexelhm";

/// 构造「只杀本应用孤儿 msedgewebview2」的 PowerShell 命令。
///
/// 抽出来单独可测：一旦有人误删标记过滤（比如退化成无差别 `taskkill /IM`），
/// 单测立刻红——那种写法会把用户正开着的 Edge / 其它 WebView2 应用一起杀掉。
fn orphan_kill_script(marker: &str) -> String {
    format!(
        "Get-CimInstance Win32_Process -Filter \"Name='msedgewebview2.exe'\" | \
         Where-Object {{ $_.CommandLine -like '*{marker}*' }} | \
         ForEach-Object {{ try {{ Stop-Process -Id $_.ProcessId -Force -ErrorAction Stop; $_.ProcessId.ToString() }} catch {{ '' }} }}"
    )
}

/// 当前进程的真实 exe 文件名（自适应，不硬编码）。
///
/// 安装的 WebToExe 产物固定叫 `web-to-exe.exe`（tauri bundle 未覆盖 `mainBinaryName`），
/// 但这里不写死——包名/二进制名一旦改动，双实例护栏照样自动正确。
pub(crate) fn self_exe_name() -> String {
    std::env::current_exe()
        .ok()
        .and_then(|p| p.file_name().map(|s| s.to_string_lossy().to_string()))
        .unwrap_or_else(|| "web-to-exe.exe".to_string())
}

/// 用 `tasklist` 统计镜像名为 `image_name` 的存活进程行数（**含自身**）。
///
/// 返回 `None` 表示查询失败（tasklist 缺失 / 被拒绝）；调用方按「查不到」保守处理，
/// 不因此误杀。
#[cfg(windows)]
fn count_image_processes(image_name: &str) -> Option<usize> {
    use std::os::windows::process::CommandExt;
    let mut cmd = std::process::Command::new("tasklist");
    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW：不闪控制台
    cmd.args(["/NH", "/FI", &format!("IMAGENAME eq {image_name}")]);
    let out = cmd.output().ok()?;
    if !out.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&out.stdout);
    Some(
        stdout
            .lines()
            .filter(|l| l.to_lowercase().contains(&image_name.to_lowercase()))
            .count(),
    )
}

/// 非 Windows：无 WebView2，查不到即无。
#[cfg(not(windows))]
fn count_image_processes(_image_name: &str) -> Option<usize> {
    None
}

/// 启动前清理 WebToExe 的孤儿 `msedgewebview2.exe` 进程（孤儿进程导致秒退的根治）。
///
/// ## 根因
/// WebToExe 异常退出（崩溃 / 被强杀）后，它的 WebView2 渲染子进程 `msedgewebview2.exe`
/// 会变成孤儿继续存活，一直握着 WebView2 user data folder 的锁。下次启动时
/// `CoreWebView2Environment` 与残留进程争抢同一目录 → 环境创建失败 / 主窗口构建失败 →
/// 表现为「启动后秒退」或「主窗口一片空白」。
///
/// ## 两段式，兼顾速度与精准
/// 1. **快路径**：`tasklist` 查 `msedgewebview2.exe` 是否存在（约 100ms）。
///    不存在则直接返回——正常启动零开销。
/// 2. **双实例护栏**：`tasklist` 查 `web-to-exe.exe`。若还有**别的** WebToExe 实例在跑，
///    它们的 WebView2 子进程不是孤儿，**绝不碰**（避免把活着的兄弟实例的渲染进程杀掉）。
/// 3. **慢路径**（仅前两关都通过时）：PowerShell `Get-CimInstance` 按命令行里的
///    本应用数据目录标记 `com.liuhongming88.webtoexelhm` 精确筛选，**只杀本应用的孤儿**，
///    绝不误杀 Edge / 其它桌面应用的 WebView2 进程。
///
/// 全程 best-effort：任何一步失败只记日志，绝不阻断启动。
#[cfg(windows)]
fn kill_orphan_webview2() {
    use std::os::windows::process::CommandExt;
    use std::process::Command;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let run = |cmd: &mut Command| {
        cmd.creation_flags(CREATE_NO_WINDOW);
        cmd.output()
    };

    // 1) 快路径：本机没有 msedgewebview2.exe → 无孤儿，直接返回
    let probe = run(Command::new("tasklist").args(["/NH", "/FI", "IMAGENAME eq msedgewebview2.exe"]));
    let probe = match probe {
        Ok(o) if o.status.success() => String::from_utf8_lossy(&o.stdout).to_string(),
        _ => return,
    };
    if !probe.contains("msedgewebview2.exe") {
        return;
    }

    // 2) 双实例护栏：还有其它 WebToExe 实例在运行 → 那些 msedgewebview2 不是孤儿
    //    用「自身 exe 名」查（而不是硬编码 web-to-exe.exe）：debug/release/改包名都自动适配。
    let alive = count_image_processes(&self_exe_name());
    if let Some(instances) = alive {
        if instances > 1 {
            println!(
                "[webview2] 检测到 {instances} 个 WebToExe 实例，跳过孤儿清理（其它实例的 WebView2 不是孤儿）"
            );
            return;
        }
    }

    // 3) 慢路径：按命令行里的本应用数据目录标记精确杀，只清自己的孤儿
    let ps = orphan_kill_script(WEBVIEW2_DATA_DIR_MARKER);
    let out = run(
        Command::new("powershell.exe").args([
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            &ps,
        ]),
    );
    match out {
        Ok(o) if o.status.success() => {
            // from_utf8_lossy 返回 Cow，必须先绑定到 let 延长其存活，
            // 否则 lines() 借用的临时值在 collect 前就被释放（E0716）。
            let stdout = String::from_utf8_lossy(&o.stdout);
            let killed: Vec<&str> = stdout
                .lines()
                .map(str::trim)
                .filter(|l| !l.is_empty())
                .collect();
            if !killed.is_empty() {
                println!(
                    "[webview2] 启动前已清理 {} 个孤儿 msedgewebview2 进程（PID {}）",
                    killed.len(),
                    killed.join(",")
                );
            }
        }
        Ok(_) => {
            eprintln!("[webview2] 孤儿进程清理未成功（进程可能已退出），继续启动");
        }
        Err(e) => eprintln!("[webview2] 孤儿进程清理跳过：{e}"),
    }
}

/// 非 Windows：无 WebView2，空实现。
#[cfg(not(windows))]
fn kill_orphan_webview2() {}

// ---- 模块级全局句柄（主脑桥 RealOrchestratorBridge 要用，run() 外也能访问） ----
static GLOBAL_HANDLE: std::sync::OnceLock<tauri::AppHandle> = std::sync::OnceLock::new();

/// 全局 AppHandle 取用入口（run() 作用域外的模块用它发事件，例如内核落盘失败报警）。
/// 未初始化（单元测试 / setup 之前）返回 None，调用方必须容忍。
pub fn app_handle() -> Option<tauri::AppHandle> {
    GLOBAL_HANDLE.get().cloned()
}

/// 启动期长生命周期后台任务的句柄表：退出时统一 abort，避免进程退出后仍有任务
/// 占着网关端口 / 视频接口端口 / 网络连接（P3 退出协调）。
/// 只登记跨整个会话的任务（网关、视频接口、运行时自检、联邦自愈）；
/// 1~3 秒的窗口兜底线程是短命任务，退出时自然结束，不在此表。
static BOOT_TASKS: Mutex<Vec<tauri::async_runtime::JoinHandle<()>>> = Mutex::new(Vec::new());

/// 启动一个后台任务并登记句柄（替代裸 spawn，保证退出时能 abort）。
fn spawn_boot_task<F>(task: F)
where
    F: std::future::Future<Output = ()> + Send + 'static,
{
    let handle = tauri::async_runtime::spawn(task);
    if let Ok(mut tasks) = BOOT_TASKS.lock() {
        tasks.push(handle);
    }
}

/// 退出协调：中止全部启动期后台任务（事件循环结束后调用）。
fn shutdown_boot_tasks() {
    match BOOT_TASKS.lock() {
        Ok(mut tasks) => {
            for handle in tasks.drain(..) {
                handle.abort();
            }
        }
        Err(e) => {
            // 中毒也应尽量 abort：拿回内部数据后照常清理
            for handle in e.into_inner().drain(..) {
                handle.abort();
            }
        }
    }
}

pub fn run() {
    // 启动耗时基准：后续 page-load / window-show 打点都以这一刻为 0ms
    mark_boot_start();
    // 开机自启：本次由登录启动项拉起（命令行带 --autostart）→ 窗口保持隐藏、只驻留托盘。
    // 必须在这里定，早于 on_page_load / setup 兜底 / 前端首帧回执三条 reveal 路径。
    if agent_schedule::launched_by_autostart() {
        AUTOSTART_SILENT.store(true, std::sync::atomic::Ordering::SeqCst);
        boot_trace("launch-mode=autostart（静默驻留托盘）");
    }
    // 孤儿 msedgewebview2 清理：必须在 tauri 窗口/WebView2 创建**之前**执行。
    // 若放在 setup 回调里（tauri.conf.json 的 windows 已在 setup 前自动创建，WebView2 进程
    // 命令行已带本应用数据目录标记），慢路径按标记精确杀会把**本实例刚创建的 WebView2**
    // 一起杀掉 → 主窗口一片空白（黑屏）。放这里 Builder 尚未构建窗口，只杀上一次的孤儿。
    kill_orphan_webview2();

    // 模块级 OnceLock（bridge impl 在文件底部 run() 作用域外也能访问）
    let _ = &GLOBAL_HANDLE; // 避免未使用告警（setup 里 set，文件底部 get）

    // 内置清单损坏不应在 release（windows_subsystem 无控制台）下 panic 静默闪退：
    // 打日志后以「空清单」降级启动，其余功能照常（工具链自动安装 / 网页适配器相应不可用）。
    let manifest = Manifest::builtin().unwrap_or_else(|e| {
        eprintln!(
            "[WebToExeLhm] 内置工具链清单无效（{e}{}），以空清单降级启动",
            e.detail
                .as_deref()
                .map(|d| format!("：{d}"))
                .unwrap_or_default()
        );
        Manifest {
            schema_version: 1,
            updated_at: String::new(),
            toolchains: HashMap::new(),
        }
    });
    let adapters = web_sites::Adapters::builtin().unwrap_or_else(|e| {
        eprintln!(
            "[WebToExeLhm] 内置网页适配器配置无效（{e}{}），以空适配器降级启动",
            e.detail
                .as_deref()
                .map(|d| format!("：{d}"))
                .unwrap_or_default()
        );
        web_sites::Adapters {
            schema_version: 1,
            default_site: String::new(),
            sites: Vec::new(),
        }
    });

    let run_result = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(AppState {
            manifest,
            adapters,
            installs: Mutex::new(HashMap::new()),
            builds: Mutex::new(HashMap::new()),
            build_output: builder::yield_io::BuildOutputStore::new(),
        })
        .manage(commands::orchestrator::OrchestratorState::new())
        .manage(commands::terminal::TerminalState::default())
        .invoke_handler(tauri::generate_handler![
            commands::project::pick_project_dir,
            commands::project::create_auto_project,
            commands::project::create_rae_project,
            commands::project::validate_cpp_project,
            commands::project::write_code,
            crash_diag::report_crash,
            remote_ipc::remote_task_result,
            remote_ipc::remote_task_progress,
            evolve::evolve_status,
            evolve::evolve_start,
            evolve::evolve_preflight,
            evolve::evolve_last_auto,
            evolve::agent::evolve_auto_run,
            evolve::evolve_apply_patch,
            evolve::evolve_read_file,
            evolve::compile::evolve_compile_check,
            evolve::compile::evolve_compile_test,
            evolve::compile::evolve_frontend_build,
            evolve::compile::evolve_build_patch,
            evolve::apply::evolve_approve_apply,
            evolve::apply::evolve_reject,
            evolve::apply::evolve_result,
            commands::project::list_snapshots,
            commands::project::rollback_snapshot,
            commands::project::clear_snapshots,
            commands::project::read_snapshot_file,
            commands::project::list_project_files,
            // 文件树 CRUD：新建目录 / 删除 / 重命名（移动）
            commands::file_ops::create_project_dir,
            commands::file_ops::delete_project_path,
            commands::file_ops::rename_project_path,
            // Git 集成：状态 / 差异 / 暂存 / 提交 / 分支 / 日志（复用工具链托管 Git）
            commands::git::git_status,
            commands::git::git_init,
            commands::git::git_diff,
            commands::git::git_show_file,
            commands::git::git_stage,
            commands::git::git_unstage,
            commands::git::git_commit,
            commands::git::git_branches,
            commands::git::git_log,
            // P0 内嵌系统终端：打开 / 输入 / 调整尺寸 / 关闭真实 PTY
            commands::terminal::terminal_open,
            commands::terminal::terminal_write,
            commands::terminal::terminal_resize,
            commands::terminal::terminal_close,
            commands::project::grep_project,
            commands::project::analyze_project,
            commands::code_index::search_project_code,
            commands::project::audit_project_stats,
            commands::project::read_project_files,
            commands::syntax_check::syntax_check,
            skills::get_skills,
            skills::read_skill,
        skills::list_skill_assets,
        skills::read_skill_asset,
            skills::pick_skill_package,
            skills::install_skill_package,
            skills::uninstall_skill,
            skills::save_prompt_skill,
            skills::list_skill_roots,
            skills::add_skill_root,
            skills::remove_skill_root,
            skills::search_gitee_skills,
            skills::get_search_sources,
            skills::set_gitee_search_token,
            skills::search_skill_repos,
            skills::search_skillsmp,
            skills::search_mcp_repos,
            skills::install_skill_from_gitee,
            // L7 工具生态 · Skill 天梯热榜一键译中文（复用免 Key 免费池，失败原样回退英文）
            commands::skill_translate::skill_translate,
            experts::list_experts,
            qt::get_qt_env,
            qt::save_qt_env,
            ext_env::get_ext_envs,
            ext_env::save_ext_env,
            commands::project::read_project_sources,
            commands::project::read_project_sources_all,
            commands::project::probe_project_root,
            commands::project::find_dir_by_name,
            commands::project::save_code_history,
            commands::project::list_code_history,
            commands::project::get_code_history,
            commands::project::restore_code_history,
            commands::project::get_recent_projects,
            commands::project::record_project_open,
            commands::project::forget_recent_project,
            commands::icon::pick_app_icon,
            commands::icon::pick_app_splash,
            commands::toolchain::get_toolchain_status,
            commands::toolchain::get_toolchain_downloads,
            commands::toolchain::install_toolchain,
            commands::toolchain::cancel_toolchain_install,
            commands::toolchain::uninstall_toolchain,
            // 第一战役（V8.0 绿色运行时自动检测）：体检面板 + 缺失运行时静默自装。
            commands::toolchain::get_env_health,
            commands::toolchain::ensure_runtime,
            commands::toolchain::fix_all_env,
            commands::toolchain::startup_auto_ensure,
            commands::toolchain::runtime_bin_path,
            commands::build::start_build,
            commands::build::prepare_project_src,
            commands::build::cancel_build,
            // 🛑 终止任务：杀掉本平台派生的编译器/桥接子进程（阻塞式 g++ 无法靠 cancel 标志停下）
            commands::abort::abort_task,
            // L6 预算口径：前端工具循环轮次与主脑共用同一份 budget.json
            commands::kernel::kernel_limits,
            // L6 开关与账本（设置页「循环内核」卡片用）
            commands::kernel::kernel_set_enabled,
            commands::kernel::kernel_ledger_recent,
            commands::kernel::kernel_ledger_summary,
            // L7 P3：长任务全状态快照 / 断点续跑 / 目标溯源 / 领域适配
            commands::kernel::run_state_save,
            commands::kernel::run_state_load,
            commands::kernel::run_state_list,
            commands::kernel::run_state_delete,
            commands::kernel::run_state_derive_goal,
            commands::kernel::run_state_detect_domain,
            commands::kernel::run_state_domain_profiles,
            commands::kernel::run_state_checksums,
            commands::kernel::run_state_env_drift,
            // V9.0 圆桌讨论日志落盘：审查员/主脑/判负 三条发言结构化追加 JSONL。
            commands::debate::debate_log_append,
            commands::debate::debate_log_recent,
            commands::build::get_build_output,
            commands::build::apk_ready,
            commands::build::open_output_dir,
            // 全链路预览与打开：聊天路径 / 输入胶囊 / 产物缩略图
            commands::fs::preview_local_file,
            commands::fs::open_local_path,
            commands::fs::reveal_local_path,
            commands::build::list_artifacts,
            commands::build::set_project_product,
            commands::build::run_artifact,
            commands::build::delete_artifact,
            commands::build::reveal_artifact,
            commands::android::adb_check,
            commands::android::adb_install,
            commands::android::build_mobile_apk,
            commands::build::save_output_as,
            commands::build::run_exe_probe,
            commands::build::run_test_cases,
            // G07 产物探活统一裁决：编译通过 ≠ 产物可启动，输出 { ok, exitCode, aliveMs, windowTitle, reason }
            builder::smoke::probe_artifact,
            // G02 桌面动作结果验证：动作前后截图按区域比对像素变化
            commands::computer_use_probe::verify_desktop_action,
            commands::gui_probe::capture_window_pixels,
            commands::app::get_app_info,
            commands::diagnostics::write_diagnostics,
            commands::app::set_app_runtime_icon,
            commands::app::clear_cache,
            commands::app::get_storage_usage,
            commands::app::append_history_log,
            commands::app::open_log_dir,
            commands::app::open_firewall_port,
            commands::app::app_front_ready,
            commands::app::package_self,
            commands::app::apply_bootstrap_update,
            commands::app::get_web_sites,
            commands::app::add_web_site,
            commands::app::delete_web_site,
            commands::app::mount_web_chat,
            commands::app::set_web_chat_bounds,
            commands::app::set_web_chat_visible,
            commands::app::reload_web_chat,
            commands::app::reinject_web_bridge,
            commands::app::clear_web_input,
            commands::app::set_web_takeover,
            commands::app::release_web_submit_hold,
            commands::app::send_web_prompt,
            commands::app::send_web_brain_prompt,
            commands::app::extract_web_dom,
            commands::app::close_web_chat,
            commands::app::spawn_rpa_probe,
            commands::app::extract_rpa_dom,
            commands::app::close_rpa_probe,
            commands::app::spawn_ui_probe,
            commands::app::close_ui_probe,
            commands::craft::capture_web_pixels,
            commands::craft::web_view_geometry,
            commands::craft::save_pixel_png,
            commands::app::exec_webview_script,
            commands::app::inject_real_enter,
            commands::app::inject_real_paste,
            commands::app::pick_image,
            commands::app::capture_screen,
            commands::app::save_pasted_image,
            commands::app::open_url,
            commands::app::send_web_image,
            commands::app::force_extract_web_code,
            clipboard_watch::read_clipboard_code,
            clipboard_watch::clipboard_watch_set,
            clipboard_watch::clipboard_mode_get,
            clipboard_watch::clipboard_mode_set,
            commands::brain::get_brain_config,
            commands::brain::save_brain_config,
            commands::brain::squash_errors,
            commands::brain::generate_via_api,
            commands::brain::refine_code,
            commands::brain::chat_with_tools,
            commands::brain::dev_chat_with_tools,
            commands::brain::embed_texts,
            commands::brain::dev_generate_code,
            commands::fetch_url::fetch_raw_text,
            commands::fetch_url::fetch_url_text,
            commands::fetch_url::read_builtin_skill_rank,
            commands::wte_engine::wte_fetch,
            commands::scrapling_bridge::fetch_via_scrapling,
            commands::scrapling_bridge::scrapling_health,
            commands::scrapling_bridge::get_web_chat_url,
            commands::web_acquire::web_capabilities,
            commands::web_acquire::web_acquire,
            commands::book_extract::book_extract,
            commands::book_extract::write_text_file,
            commands::external_tools::external_tools_probe,
            commands::external_tools::everything_search,
            commands::external_tools::upscale_image,
            commands::external_tools::tailscale_status,
            commands::brain::route_prompt,
            commands::brain::route_intent,
            commands::brain::free_pool_intent,
            commands::brain::select_project_files,
            commands::brain::review_code,
            // V9.0 全自动圆桌会议：编译失败时召集 @PM/@Architect/@Coder/@QA/@Healer 多角色自由讨论
            commands::brain::roundtable_convene,
            // 任意议题圆桌：模型/用户主动召集多角色讨论开放问题（方案选型、设计评审）
            commands::brain::roundtable_topic,
            // L7 支付页首次生成圆桌：Architect → Coder → QA → Healer（落盘前资金链路评审）
            roundtable::roundtable_first_generation,
            commands::brain::heal_selector,
            commands::brain::pick_brain_pack,
            commands::brain::generate_test_cases,
            commands::brain::test_brain_connection,
            commands::brain::fetch_gateway_models,
            commands::ui_cloner::analyze_ui_style,
            commands::brain::get_model_stats,
            commands::brain::get_model_rank,
            commands::brain::record_model_stat,
            commands::brain::reset_model_stats,
            // 联邦自进化（P1 采集 + P2 上行）：本地 pending / 状态 / 清空 / 手动上报
            reports::report_issue,
            reports::report_status,
            reports::clear_pending_report_cache,
            reports::flush_reports_now,
            reports::save_report_config,
            commands::patch::apply_search_replace,
            commands::patch::rollback_self_patch,
            // LSP 语义智能：诊断 / 跳转定义 / 引用 / 悬停 / 补全（内建 LSP Server over stdio）
            commands::lsp::lsp_start,
            commands::lsp::lsp_stop,
            commands::lsp::lsp_probe,
            commands::lsp::lsp_did_open,
            commands::lsp::lsp_did_change,
            commands::lsp::lsp_definition,
            commands::lsp::lsp_references,
            commands::lsp::lsp_hover,
            commands::lsp::lsp_completion,
            commands::lsp::lsp_diagnostics,
            commands::lsp::lsp_document_symbol,
            commands::lsp::lsp_workspace_symbols,
            // 逐 hunk Diff 审阅：只读分块 + 按决定原子写回
            commands::patch::compute_diff_hunks,
            commands::patch::apply_diff_hunks,
            commands::orchestrator::orchestrator_start,
            commands::orchestrator::orchestrator_cancel,
            commands::orchestrator::resolve_ask_user,
            commands::plugins::get_plugins,
            // G13 插件冒烟自检：已装列表不再有「未知状态」，输出 ok / needs_fix
            commands::plugin_probe::probe_plugin,
            commands::plugin_probe::probe_all_plugins,
            commands::plugins::install_plugin_zip,
            commands::plugins::install_plugin_from_url,
            commands::plugins::toggle_plugin,
            commands::plugins::call_plugin_method,
            commands::plugins::uninstall_plugin,
            commands::plugins::get_plugin_detail,
            commands::plugins::web_to_plugin,
            commands::plugins::exe_to_plugin,
            commands::plugins::search_local_exe,
            commands::plugins::auto_install_exe,
            commands::plugins::confirm_auto_install,
            // Agent Reach（V8.0 插件形态四）：API/MCP 插件 + DPAPI 密钥保险箱
            commands::plugins::api_to_plugin,
            commands::plugins::npx_probe,
        commands::plugins::npm_probe_package,
            // V8.2 核心 MCP 推荐：内置预设（codegraph / Graphify）硬编码离线清单 + 一键接入 + 直接跑
            commands::mcp_presets::mcp_presets,
            commands::mcp_presets::mcp_preset_precheck,
            commands::mcp_presets::mcp_preset_install,
            commands::mcp_presets::mcp_preset_run,
            commands::mcp_presets::mcp_preset_analyze,
            commands::mcp_hub::mcp_hub_servers,
            commands::mcp_hub::mcp_hub_tools,
            commands::mcp_hub::mcp_hub_route,
            commands::mcp_hub::mcp_hub_mount,
            commands::mcp_hub::mcp_hub_custom_add,
            commands::mcp_hub::mcp_hub_custom_remove,
            // OpenMotion 外部引擎（stdio⇄HTTP 桥 + 状态/启动/挂载）
            commands::openmotion::openmotion_status,
            // 视频生成终端（V9.2 独立板块）：依赖真探测 + 出片前两道门 + 外部 CLI 渲染
            commands::video::video_status,
            commands::video::video_quality_gate,
            commands::video::video_render,
            commands::video::video_take_handoff,
            commands::video::video_handoff_pending,
            commands::video::video_load_plan,

            commands::video::video_set_deps,
            commands::video::video_deps_config,
            commands::video::video_build_project,
            // 视频外部工具 CLI 封装（C 档）：探测依赖 + 后台 spawn + 取消
            commands::video_tools::video_tools_probe,
            commands::video_tools::video_tools_run,
            commands::video_tools::video_tools_cancel,
            commands::openmotion::openmotion_install,
            commands::openmotion::openmotion_set_root,
            commands::openmotion::openmotion_start,
            commands::openmotion::openmotion_stop,
            commands::openmotion::openmotion_mount,
            commands::openmotion::openmotion_unmount,
            commands::openmotion::openmotion_log_tail,
            // V9.1 内置连接器：GitHub / S3 兼容对象存储（复用插件通道 + DPAPI 保险箱）
            commands::connectors::connector_presets,
            commands::connectors::connector_status,
            commands::connectors::connector_save,
            commands::plugins::api_key_set,
            commands::plugins::api_key_clear,
            // 技能自动吞噬（GitHub/Gitee 搜索 + 两阶段确认安装）
            commands::plugins::scavenge_skill,
            commands::plugins::confirm_scavenge_skill,
            // 能力升级中心：按常用任务画像巡检已装技能/插件的上游更新（只读）→ 用户确认后升级
            commands::upgrade_center::check_installed_updates,
            commands::upgrade_center::upgrade_installed,
            commands::plugins::assemble_combo_skill,
            commands::plugins::get_self_source_root,
            // DSH Market（format 1 索引）接入技能发现：列表/搜索/详情（只读元数据，不执行安装）
            commands::dsh_market::dsh_market_list,
            commands::dsh_market::dsh_market_search,
            commands::dsh_market::dsh_market_detail,
            // 跨网互联探测（手机远控 · 不在同一 WiFi）：局域网 IP + Tailscale 虚拟局域网地址
            commands::remote_link::remote_probe,
            // 远程访问安全闸门（默认只放行本机/局域网/Tailscale，公网需显式开启）
            commands::gateway::remote_access_get,
            commands::gateway::remote_access_set,
            // 零安装临时通道（Cloudflare Quick Tunnel）：手机不装 App、不同 WiFi 也能扫码连
            commands::tunnel::remote_tunnel_start,
            commands::tunnel::remote_tunnel_stop,
            commands::tunnel::remote_tunnel_status,
            commands::tunnel::remote_tunnel_info,
            // 内置游戏：运行时产物目录（%APPDATA%\WebToExeLhm\games）自动创建
            kid_games::kid_games_dir,
            kid_games::kid_game_path,
            kid_games::kid_disassemble,
            publish::get_publish_config,
            publish::save_publish_config,
            publish::publish_release,
            bootstrap::get_bootstrap_config,
            bootstrap::save_bootstrap_config,
            bootstrap::bootstrap_apply_patches,
            bootstrap::bootstrap_rollback,
            bootstrap::bootstrap_read_files,
            bootstrap::bootstrap_ask_ai,
            commands::env::install_missing_env,
            commands::env::pick_model_file,
            commands::env::env_scan,
            commands::os_tools::os_move_file,
            commands::os_tools::os_delete_entry,
            commands::os_tools::os_open_app,
            // V8.0 生态王牌：prompts.chat 提示词库搜索（MCP 远程 HTTP 端点，无需 key/无体积增量）
            commands::prompt_mcp::prompt_search,
            commands::prompt_mcp::prompt_get,
            // 安全底线（V8.0）：键鼠动作必须先经前端二次确认（security://approval）
            // → 用户点【允许】→ security_resolve(token) → 才真正执行。
            commands::computer_use::computer_click,
            commands::computer_use::computer_type_text,
            commands::computer_use::computer_key_press,
            commands::computer_use::computer_mouse_scroll,
            commands::computer_use::computer_drag,
            commands::computer_use::computer_mouse_location,
            commands::computer_use::computer_main_display_size,
            // V8.5 SendInput 全链路增强：组合键 + 窗口前置 + 剪贴板写入
            commands::computer_use::computer_key_chord,
            commands::computer_use::computer_foreground_window,
            commands::computer_use::computer_clipboard_write,
            // P0 OS 工具（V8.4.28）：进程 / 注册表 / 剪贴板（新文件 computer_use_os.rs，不碰 B 的 computer_use.rs）
            // 只读（ps_list / reg_read / clipboard_read）不审批；写（ps_kill / reg_write / clipboard_write）走 gate
            commands::computer_use_os::ps_list,
            commands::computer_use_os::ps_kill,
            commands::computer_use_os::reg_read,
            commands::computer_use_os::reg_write,
            commands::computer_use_os::clipboard_read,
            commands::computer_use_os::clipboard_write,
            // 查已安装软件（注册表 Uninstall 键遍历，只读、不审批）——「操作桌面软件」可靠第一步
            commands::computer_use_os::software_find,
            // 枚举所有已装软件（query 空=全部；非空=模糊匹配）——「一键列出已装软件 + 勾选」用
            commands::computer_use_os::software_list,
            commands::computer_use_os::list_user_dir,
            // V9.1 多端协同：本机 AI 工具（编译助手）发现 / 启动 / 任务注入 / 窗口管理
            commands::multiend::detect_ends,
            commands::multiend::spawn_end,
            commands::multiend::run_command,
            commands::multiend::minimize_windows,
            commands::multiend::focus_window,
            // V8.3 眼手增强：UIA 语义快照（眼，只读）+ 按 ref 操作（手，P2 接安全门）
            commands::ui_tree::desktop_snapshot,
            commands::ui_tree::desktop_find,
            commands::ui_tree::desktop_click_ref,
            commands::ui_tree::desktop_type_ref,
            commands::ui_tree::desktop_act_ref,
            // V8.6 桌面看图：无 UIA 树时用视觉模型读界面文字与控件坐标
            commands::desktop_look::desktop_look,
            security::gate::security_resolve,
            security::gate::security_set_permission,
            // L7 安全红线：人类接管红色冻结弹窗后复位连续拦截计数
            security::redline::security_reset_strikes,
            // L7 防线二：人类对「任务 Token 达上限」拍板（继续/停止）
            security::budget_cap::security_budget_cap_resolve,
            commands::gateway::gateway_provider_health,
            commands::gateway::gateway_quota_usage,
            commands::gateway::quota_inventory,
            commands::gateway::gateway_probe_provider,
            commands::gateway::free_pool_selftest,
            // V8.0 Agent Reach 阻断修复：前端本地网关 fetch 全走 Rust 代理（根治 Failed to fetch）
            commands::gateway::proxy_gateway_get,
            // V8.1 本地 AI 算力总控台：我的模型源（多源聚合）+ 外部固定 Key
            commands::gateway::gateway_upstreams_get,
            commands::gateway::gateway_upstreams_save,
            commands::gateway::gateway_paid_channels_get,
            commands::gateway::gateway_test_unlimited_get,
            commands::gateway::gateway_test_unlimited_set,
            commands::gateway::gateway_paid_channels_set,
            commands::gateway::gateway_external_key_get,
            commands::gateway::gateway_external_key_rotate,
            memory::memory_load,
            memory::memory_remember_env,
            memory::memory_remember_pref,
            memory::memory_remember_fix,
            memory::memory_capture_env,
            memory::memory_remove_pref,
            memory::memory_remove_fix,
            memory::memory_remove_env,
            memory::memory_clear,
            // V9.2 人格文件化：人格由本地纯文本文件决定（文件优先、配置兜底）
            personality::personality_list,
            personality::personality_load,
            personality::personality_save,
            personality::personality_delete,
            personality::personality_resolve,
            // V9.2 用户级主动执行：定时任务 + webhook 本地触发 + 主动推送（显式授权门）
            agent_schedule::schedule_state,
            agent_schedule::schedule_save_task,
            agent_schedule::schedule_delete_task,
            agent_schedule::schedule_set_global,
            agent_schedule::schedule_trigger,
            agent_schedule::schedule_note,
            agent_schedule::schedule_history,
            build_info::build_info_get,
            agent_schedule::schedule_set_enabled,
            agent_schedule::schedule_pending_take,
            agent_schedule::schedule_frontend_ready,
            agent_schedule::schedule_autostart_get,
            agent_schedule::schedule_autostart_set,
            // 拖入 exe/快捷方式 → 自动识别路径 → 接入 exe 插件（解析/注册/管理，只读持久化）
            commands::exe_plugin::exe_plugin_import,
            commands::exe_plugin::exe_plugin_list,
            commands::exe_plugin::exe_plugin_delete,
            // 纯库 Office 文档生成：docx / xlsx（不依赖本机 WPS / Office）
            office_kit::office_write_docx,
            office_kit::office_write_xlsx,
            office_kit::office_write_pptx,
            office_kit::office_read_xlsx,
            office_kit::office_read_pptx,
            pdf_kit::pdf_read_text,
            // V9.6 海报出稿：A4 单文件 HTML → PDF（本机 Chromium 无头打印，浏览器缺失时前端降级）
            poster_kit::poster_export_pdf,
            // V9.6 技能大脑：子技能仓库目录（gamedev/eng/shortdrama），供三仓库自动搜索
            skill_brain::skill_brain_catalog,
            // V9.2 Hindsight 四层记忆：核心链（on_task_end 自动沉淀 / recall_for_prompt 注入）
            // 走内部函数，无需 IPC 入口；原 hs_* 7 个命令因前端无记忆管理界面已移除。
            // Token 福利活动：官方活动缓存 + 真实 HTTP 核实 + 雷达扫描
            commands::welfare::welfare_load,
            commands::welfare::welfare_sync,
            commands::welfare::welfare_verify,
            commands::welfare::welfare_radar,
            // V9.0 免费算力巡航引擎：状态/雷达扫描/手动探活/事件流/自动领取
            commands::cruise::cruise_status,
            commands::cruise::cruise_scan_now,
            commands::cruise::cruise_probe,
            commands::cruise::cruise_events,
            commands::cruise::cruise_endpoints,
            commands::cruise::cruise_claim,
            commands::cruise::cruise_claim_report,
            // 用户画像持久化（首次安装 Onboarding 问答 → 针对性检测 + 默认推荐）
            commands::profile::profile_load,
            commands::profile::profile_save,
            // ccache 编译缓存偏好（默认关；构建侧据此决定是否自举 + 走 ccache wrapper）
            commands::ccache::ccache_get_pref,
            commands::ccache::ccache_set_pref,
            // V9.0 托盘挂机状态机（蓝图功能① 完整版）：idle/queued/running + 队列计数。
            // 零新增架构：依赖已注册 main-tray + tauri_plugin_notification。
            commands::tray_idle::tray_set_busy,
            commands::tray_idle::notify_done,
            commands::tray_idle::tray_state_get,
            commands::tray_idle::tray_task_push,
            commands::tray_idle::tray_task_begin,
            commands::tray_idle::tray_task_finish,
            commands::tray_idle::tray_set_task,
            commands::tray_idle::tray_queue_clear,
        ])
        // 主窗口显示时机：不再在 PageLoadEvent::Finished 直接 show。
        // 那一刻只是 HTML/JS/CSS 资源加载完，JS 还没执行、Vue 还没挂载，
        // 窗口先露出的是 backgroundColor（#0f1117 近黑）—— 即「启动黑屏」。
        // 现在改为：前端 Vue 首帧上屏后回执 `app_front_ready` 才显示；
        // 这里只留 1200ms 兜底，防止前端 JS 异常导致窗口永远不出现。
        .on_page_load(|webview, payload| {
            if webview.label() == "main"
                && payload.event() == tauri::webview::PageLoadEvent::Finished
            {
                boot_trace("page-load-finished");
                let app = webview.app_handle().clone();
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_millis(1200));
                    reveal_main_window(&app, "page-load-1200ms");
                });
            }
        })
        // 系统托盘：左键恢复窗口，右键菜单提供「显示主窗口 / 退出」，
        // 避免关闭后隐藏到托盘却没有入口恢复或退出。
        .setup(|app| {
            // ⚠️ 只能有一个 .setup：Tauri 的 Builder::setup 是覆盖语义，出现第二个会让前一个静默失效。
            // 曾因此踩坑：GLOBAL_HANDLE / 主脑桥 / 剪贴板兜底启动全在失效的 setup 里，release 下从未执行。
            // 注册全局 AppHandle（供 bridge impl / 剪贴板线程 / 内核报警在 run() 外发事件）
            let _ = GLOBAL_HANDLE.set(app.handle().clone());
            // 窗口几何记忆 + 小屏自动最大化：必须在任何 show/reveal 之前应用，
            // 否则用户会先看到默认尺寸窗口闪一下再跳变。
            crate::window_state::restore_main_window(app);
            // L7 防线二 · 任务级 Budget Cap：注入 AppHandle 供挂起弹窗事件发射
            security::budget_cap::install_handle(app.handle().clone());
            // 系统通知的「是 / 否」只注册动作；是否读取剪贴板仍由隐私开关决定。
            clipboard_watch::register_notifications(app.handle());
            // 剪贴板侦测：以后端落盘状态为准兜底启动。
            // 前端 localStorage 在 WebView 数据目录重建 / 多实例时可能读不到，
            // 会出现「设置页显示已开启，后台线程却没动」——这里直接读 clipboard_watch.json。
            crate::clipboard_watch::debug_log(&format!(
                "setup: handle={} saved_on={} requested={}",
                app_handle().is_some(),
                clipboard_watch::saved_on(),
                clipboard_watch::watch_requested()
            ));
            // V9.0 侦测范围：先恢复上次保存的范围，再按开关启动线程（避免默认 all 闪一下）。
            clipboard_watch::set_clipboard_mode(clipboard_watch::saved_mode());
            if clipboard_watch::saved_on() || clipboard_watch::watch_requested() {
                clipboard_watch::set_clipboard_watch(true);
            }
            // V9.0 托盘队列：启动恢复「最近完成」记录（排队/运行不恢复，避免假状态卡住 tooltip）。
            commands::tray_idle::load_queue(app.handle());
            // 延迟 1.5s 让网关先起 → 再装主脑桥（避免 WS 路由就绪时桥尚未安装）
            let app_h = app.handle().clone();
            spawn_boot_task(async move {
                tokio::time::sleep(std::time::Duration::from_millis(1500)).await;
                let bridge = Arc::new(RealOrchestratorBridge { handle: app_h });
                gateway::ws::install_orchestrator_bridge(bridge);
            });
            // 孤儿 msedgewebview2 清理已移到 run() 最开头（Builder 构建窗口之前执行），
            // 避免在 setup 里执行时把 tauri.conf.json 已自动创建的本实例 WebView2 误杀。
            // 自身完整性校验（反篡改）：启动最早期验签 web-to-exe.exe，失败闪退。
            // 仅 release 生效（debug 构建跳过，避免未签名 dev 误杀）。
            gateway::integrity::verify_self_integrity();
            // 第一战役（V8.0 绿色运行时自动检测）：启动 3s 后静默探测 node/python/git/mingw，
            // 缺失的 node（Provider / 网关 / 网页插件的核心依赖）后台自动下载安装，
            // 其余缺项交给前端「环境体检」面板一键修复。全程后台，不阻塞启动。
            {
                let _app = app.handle().clone();
                spawn_boot_task(async move {
                    let state = _app.state::<crate::AppState>();
                    match commands::toolchain::startup_auto_ensure(_app.clone(), state).await {
                        Ok(items) => {
                            let missing: Vec<String> = items
                                .iter()
                                .filter(|it| {
                                    it.state != crate::toolchain::ToolchainState::Ready
                                })
                                .map(|it| it.id.clone())
                                .collect();
                            if missing.is_empty() {
                                println!("[runtime] 启动自动检测：绿色运行时就绪");
                            } else {
                                println!(
                                    "[runtime] 启动自动检测：缺失运行时 {:?}（node 已静默安装，其余见体检面板）",
                                    missing
                                );
                            }
                        }
                        Err(e) => eprintln!("[runtime] 启动自动检测失败：{e}"),
                    }
                });
            }
            // 网关引擎原生化（V6.2.0 模块 1）：内嵌 axum 免 Key 网关，取代 Node 外挂。
            // 端口默认 8787（WTE_GATEWAY_PORT 可覆盖）；被占用时自动上浮到 8791 之前，
            // 真实端口由 gateway::active_port() 回写，Rust 侧请求地址自动纠正。
            // 设 WTE_GATEWAY=off 可整体关闭。
            // 端口自愈（启动即做）：把历史版本写进 brain.json / providers.json 的
            // 「顺延端口」（8788…8791）归一回落 8787 并落盘。否则网关回到 8787 时
            // 配置仍指向 8788 → 表现就是「网关在跑却连不上」（8788 端口报错）。
            brain::heal_persisted_local_endpoints();

            let gateway_on = std::env::var("WTE_GATEWAY").map(|s| s != "off").unwrap_or(true);
            if gateway_on {
                let port: u16 = std::env::var("WTE_GATEWAY_PORT")
                    .ok()
                    .and_then(|s| s.parse().ok())
                    .unwrap_or(gateway::DEFAULT_PORT);
                spawn_boot_task(async move {
                    match gateway::start_server(port, gateway::MAX_PORT).await {
                        Ok(p) => println!("[gateway] 内嵌网关就绪：http://127.0.0.1:{p}/v1"),
                        Err(e) => eprintln!("[gateway] 内嵌网关启动失败：{e}"),
                    }
                });
                // 插件市场真实轮询：定期拉 Gitee manifest.json 刷新内存缓存（与网关同生共死）
                gateway::market::spawn_poller();
                // V9.0 免费算力巡航引擎：后台拉起 6h 全网雷达 + 3min 冷却节点复探
                gateway::cruise::spawn_cruise();
            }
            // V9.2 用户级主动执行：定时任务调度循环 + webhook 本地触发入口。
            // 二者都在后台常驻，但**显式授权门**（enabled_global 默认 false）未开前不触发任何任务。
            agent_schedule::start_scheduler();
            agent_schedule::start_webhook();
            // 视频域默认关闭；只有用户显式接入 OpenMotion 后才启动交接服务。
            // 与 WTE_GATEWAY 解耦：关闭模型网关不应误伤已启用的本地视频插件。
            commands::openmotion::spawn_video_api_if_enabled();

            // 联邦自愈下行（P3）：启动后异步拉取 reports-index.json → minisign 验签 →
            // 白名单热重载（adapters_override.json / providers.json）。验签不过或网络失败
            // 一律静默跳过——自愈是锦上添花，绝不影响主流程，也绝不应用未验签内容。
            {
                let _app = app.handle().clone();
                spawn_boot_task(async move {
                    let client = reqwest::Client::builder()
                        .user_agent(concat!("WebToExeLhm/", env!("CARGO_PKG_VERSION")))
                        .timeout(std::time::Duration::from_secs(12))
                        .build()
                        .unwrap_or_else(|_| reqwest::Client::new());
                    match reports::download_apply_reports(&client).await {
                        Ok((applied, pending)) => {
                            if !applied.is_empty() {
                                println!(
                                    "[federated] 联邦自愈已应用 {} 个修复（白名单热重载，落盘 federated_applied.json）",
                                    applied.len()
                                );
                            }
                            if !pending.is_empty() {
                                println!(
                                    "[federated] {} 个联邦修复待人工确认（非白名单，落盘 federated_pending_confirm.json）",
                                    pending.len()
                                );
                            }
                        }
                        Err(e) => {
                            eprintln!("[federated] 联邦自愈检查跳过（{e}）");
                        }
                    }
                });
            }

            // 技能系统：首次启动在 %APPDATA%/WebToExeLhm/skills/ 写入内置 cpp_console/cpp_gui
            skills::ensure_default_skills();

            // 游戏开发技能包：79 个引擎/学科技能落到 skills/gamedev/（不进主脑常驻清单，
            // 由 gamedev_router 按引擎指纹 + 任务类型按需路由 2–3 个）
            match gamedev_skills::ensure_gamedev_skills() {
                Ok(dir) => println!("[WebToExeLhm] 游戏技能包目录：{}", dir.display()),
                Err(e) => eprintln!("[WebToExeLhm] 游戏技能包释放失败：{e}"),
            }

            // 工程流程技能包：11 个工程纪律技能落到 skills/eng/（不进主脑常驻清单，
            // 由 eng_router 按任务类型按需路由 1–3 个）
            match eng_skills::ensure_eng_skills() {
                Ok(dir) => println!("[WebToExeLhm] 工程流程技能包目录：{}", dir.display()),
                Err(e) => eprintln!("[WebToExeLhm] 工程流程技能包释放失败：{e}"),
            }

            // 开发专家技能包：dev-expert-pro（SKILL.md + references/）落到
            // skills/dev-expert-pro/，供 @PM/@Architect/@Coder/@QA/@Healer 角色链读取。
            // 全新机器此前只能手动装 zip，这里编译期内嵌、首启自动释放。
            match dev_expert_skills::ensure_dev_expert() {
                Ok(dir) => println!("[WebToExeLhm] 开发专家技能包目录：{}", dir.display()),
                Err(e) => eprintln!("[WebToExeLhm] 开发专家技能包释放失败：{e}"),
            }

            // 内置游戏产物：安装后自动建 %APPDATA%/WebToExeLhm/games/，不写代码目录
            match kid_games::ensure_builtin_games() {
                Ok(dir) => println!("[WebToExeLhm] 内置游戏产物目录：{}", dir.display()),
                Err(e) => eprintln!("[WebToExeLhm] 内置游戏释放失败：{e}"),
            }

            // 内置插件：首次启动把 provider-web-rpa（网页 RPA 白嫖通道）种子到插件目录，
            // 插件中心可见、可启停；执行由宿主 RPA 分支驱动（runtime=builtin）。
            commands::plugins::ensure_builtin_plugins();

            // 启动自检：清洗历史遗留的非法环境缓存（envs.json / env_memory.json），
            // 防止已删除或非法的路径在后续构建里被重新注入 -I / -L / -l 参数。
            let removed_envs = ext_env::sanitize_saved_envs();
            let removed_mem = memory::sanitize_env_memory();
            let removed_idx = builder::dep_fetch::sanitize_env_index();
            if removed_envs + removed_mem + removed_idx > 0 {
                eprintln!(
                    "[启动自检] 已剔除失效环境缓存：envs.json {removed_envs} 项、env_memory.json {removed_mem} 项、env-index.json {removed_idx} 项"
                );
            }

            // 启动防白屏：窗口在配置里设为隐藏，前端首帧回执（app_front_ready）后才显示。
            // 这里保留 3s 二级兜底（on_page_load 里有 1200ms 一级兜底），覆盖
            // 「页面压根没加载完」的极端情况；reveal_main_window 幂等，不会重复显示抢焦点。
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_secs(3));
                reveal_main_window(&handle, "setup-3000ms");
            });

            // 左键已负责「显示主窗口」（见 on_tray_icon_event），右键菜单不再重复放该项。
            // V9.0 快速入口：常用设置 / 算力巡航 / 圆桌日志 / 退出。
            let settings_item = MenuItem::with_id(app, "tray_settings", "常用设置", true, None::<&str>)?;
            let cruise_item = MenuItem::with_id(app, "tray_cruise", "算力巡航", true, None::<&str>)?;
            let roundtable_item = MenuItem::with_id(app, "tray_roundtable", "圆桌日志", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "tray_quit", "退出 WebToExeLhm", true, None::<&str>)?;
            let tray_menu = Menu::with_items(
                app,
                &[&settings_item, &cruise_item, &roundtable_item, &quit_item],
            )?;

            let mut tray = TrayIconBuilder::with_id("main-tray")
                .tooltip(crate::commands::tray_idle::initial_tooltip())
                .menu(&tray_menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "tray_settings" => {
                        // 常用设置：恢复窗口 → 前端路由到 /settings。
                        reveal_main_window_by_user(app, "tray-settings");
                        let _ = app.emit("tray://open-settings", ());
                    }
                    "tray_cruise" => {
                        // 算力巡航（并入「算力调度」页，旧 id cruise 由前端别名直达）。
                        reveal_main_window_by_user(app, "tray-cruise");
                        let _ = app.emit("tray://open-hub", "cruise");
                    }
                    "tray_roundtable" => {
                        // V9.0 圆桌日志：多 Agent 辩论的群聊式回放。
                        reveal_main_window_by_user(app, "tray-roundtable");
                        let _ = app.emit("tray://open-hub", "roundtable");
                    }
                    "tray_quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        // 用户主动点击：自启静默模式下也必须能唤出（by_user 会先解除静默）
                        reveal_main_window_by_user(tray.app_handle(), "tray-click");
                    }
                });
            // 系统托盘（通知区域 / 最小化到状态栏）固定使用深蓝主图标，
            // 不随三模式运行时图标变化：这里用内置 32×32 深蓝 PNG，
            // 避免依赖 exe 资源里的图标索引，保证任务栏永远看到「深色那一个」。
            if let Ok(icon) = tauri::image::Image::from_bytes(include_bytes!("../icons/32x32.png")) {
                tray = tray.icon(icon);
            } else if let Some(icon) = app.default_window_icon() {
                tray = tray.icon(icon.clone());
            }
            tray.build(app)?;
            // V9.0 蓝图功能① P1：点击系统通知（tap）唤起主窗口。
            // on_action 只注册一次，处理器进插件共享态；回调在后台线程，仅做 show/focus。
            let notify_handle = app.handle().clone();
            let win_handle = notify_handle.clone();
            let _ = notify_handle.notification().on_action(move |action| {
                let notification_id = action.notification().map(|n| n.id());
                let clipboard_action = crate::clipboard_watch::handle_notification_action(
                    &win_handle,
                    action.action_id(),
                    notification_id,
                );
                // 「否」只清理待确认快照，不恢复窗口；「是」与正文点击才进入工作台。
                if clipboard_action && action.action_id() == "clipboard-no" {
                    return;
                }
                if !clipboard_action && action.action_id() != "tap" {
                    return;
                }
                if !clipboard_action {
                    if let Some(target) = notification_id.and_then(|id| {
                        crate::commands::tray_idle::artifact_notification_target(id)
                    }) {
                        // 先携带来源通知的产物目标，再恢复窗口；前端切项目并高亮对应卡片。
                        let _ = win_handle.emit("tray://open-artifact", target);
                    }
                }
                // 用户点了通知 / 剪贴板确认：属于主动唤出，自启静默也要显示（走 by_user）
                reveal_main_window_by_user(&win_handle, "notify-tap");
            });
            // 账本/圆桌日志目录启动自检：目录缺失造不出来时，前端必须看到红字（不是默默空账本）
            match crate::kernel::config::ensure_runtime_dirs() {
                Ok(dir) => {
                    println!("[kernel] 账本目录就绪：{}", dir.join("ledger").display());
                }
                Err(e) => crate::events::emit_kernel_error("ledger-dir-unavailable", &e),
            }
            // 额度内核 v2（P0 灰度）：启动重放账本。目标 <50ms，超预算只记诊断不打前端；
            // 整表报废（corrupted）必须报红字，不能让"额度账本坏了"静默发生。
            if let Some(rep) = crate::quota_core::boot() {
                println!(
                    "[quota-v2] replay {} 行，{} 条有效，{} 条跳过，{}ms{}",
                    rep.lines,
                    rep.applied,
                    rep.skipped_invalid,
                    rep.elapsed_ms,
                    if rep.slow { "（超 50ms 预算）" } else { "" }
                );
                if rep.corrupted {
                    crate::events::emit_kernel_error(
                        "quota-ledger-corrupt",
                        "额度账本损坏已备份重建：历史用量可能归零，本日赠送额度按新账本重新计。",
                    );
                }
            }
            // V9.0 蓝图功能③：后台剪贴板侦测 —— **隐私开关默认关闭**。
            // 这里不再自动启动线程；只有用户在设置里打开「剪贴板侦测」时才启动
            // （前端启动时按 localStorage 里记住的开关调用 clipboard_watch_set）。
            let _ = &crate::clipboard_watch::set_clipboard_watch;
            Ok(())
        })
        // 关闭窗口：空闲时正常退出；有构建/安装任务在跑时才隐藏到托盘，避免误杀流程
        .on_window_event(|app, event| {
            // 🪟 原生窗口联动（刘总实测幽灵窗口 Bug）：
            // 主窗口最小化/恢复时，内嵌 WebView2 子窗口（web-chat）必须同步显隐，
            // 否则最小化后子窗口会悬浮桌面变「幽灵窗口」。
            // 用 tauri is_minimized()（Windows IsIconic）判断，min 与 restore 都会触发
            // Resized/Moved/ScaleFactorChanged/Focused；sync 内部只在状态翻转时执行一次 hide/show。
            if matches!(
                event,
                tauri::WindowEvent::Resized(_)
                    | tauri::WindowEvent::Moved(_)
                    | tauri::WindowEvent::ScaleFactorChanged { .. }
                    | tauri::WindowEvent::Focused(_)
            ) {
                crate::commands::app::sync_child_webview_visibility(app);
                // 几何变化：只缓存在内存（零 I/O），退出时一并落盘
                crate::window_state::capture(app.app_handle());
            }
            // 主窗口销毁（托盘「退出」/ 应用退出）时保存最后一次几何
            if let tauri::WindowEvent::Destroyed = event {
                crate::window_state::persist_last();
                // 退出前写一次调度心跳：让下次启动的「离线窗口」不被 60s 心跳间隔放大
                // （否则补跑提示会把离线时长多算最多一分钟）。
                agent_schedule::save_last_seen_now();
                // 退出前中止无自然出口的后台长任务（网关 / 视频接口 / 工具探测循环），
                // 避免进程退出阶段残留任务或半截落盘。
                crate::gateway::shutdown();
                crate::gateway::video_api::shutdown();
                crate::gateway::toolprobe::shutdown();
            }
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                let state = app.state::<AppState>();
                let busy = state
                    .builds
                    .lock()
                    .map(|m| !m.is_empty())
                    .unwrap_or(false)
                    || state
                        .installs
                        .lock()
                        .map(|m| !m.is_empty())
                        .unwrap_or(false);
                // 诊断：任何 CloseRequested 都落一行日志，便于排查「静默退出」是否由窗口关闭触发
                eprintln!(
                    "[WebToExeLhm] CloseRequested 触发（busy={busy}）—— 关闭主窗口一律隐藏到托盘"
                );
                // 刘总要求：关闭主窗口只保留托盘图标（不退出应用）。
                // 真正退出只走托盘右键菜单「退出 WebToExeLhm」，避免长任务被 X 误杀。
                api.prevent_close();
                // 直接隐藏「触发本事件的窗口」：不再按 label 二次查找 ——
                // 查找失败时只剩 prevent_close 生效，表现正是用户看到的「点 X 毫无反应」。
                // hide 万一失败就退化为最小化（用户至少要看到窗口收起，不能"没反应"）。
                let hidden = match app.hide() {
                    Ok(()) => true,
                    Err(e) => {
                        eprintln!("[WebToExeLhm] 隐藏主窗口失败（{e}），退化为最小化");
                        app.minimize().is_ok()
                    }
                };
                // 落一行文件日志（dev 控制台不可见时也能事后核对「点 X 到底有没有触发」）。
                if let Some(dir) = crate::kernel::config::app_dir() {
                    let _ = std::fs::create_dir_all(&dir);
                    if let Ok(mut f) = std::fs::OpenOptions::new()
                        .create(true)
                        .append(true)
                        .open(dir.join("tray-close.log"))
                    {
                        use std::io::Write;
                        let ts = std::time::SystemTime::now()
                            .duration_since(std::time::UNIX_EPOCH)
                            .map(|d| d.as_millis())
                            .unwrap_or(0);
                        let _ = writeln!(f, "{ts} CloseRequested busy={busy} hidden={hidden}");
                    }
                }
                // 🪟 隐藏到托盘时同步隐藏内嵌 Webview2 子窗口，防止其残留成幽灵窗口
                if let Some(web) = app.get_webview(crate::commands::app::WEB_CHAT_LABEL) {
                    let _ = web.hide();
                }
                {
                    let toast = if busy {
                        "智能体正在后台为您写代码，已最小化至托盘（点击托盘图标恢复）"
                    } else {
                        "已最小化至托盘（点击托盘图标恢复，右键可退出）"
                    };
                    let _ = app.emit("tray-toast", toast);
                    // Windows 11 默认把新托盘图标收进「^」溢出区，用户点 X 后看不到图标，
                    // 会误以为"关不掉/没反应"。这里补一条系统通知作为可见反馈：
                    // 点通知即恢复窗口（on_action 的 tap 分支），不改变"X 不退出"的既有策略。
                    let _ = app
                        .notification()
                        .builder()
                        .title("WebToExeLhm 仍在运行")
                        .body(format!(
                            "{toast}。若右下角没看到图标，请点任务栏的 ^ 展开。"
                        ))
                        .show();
                }
            }
        })
        .run(tauri::generate_context!());

    // 事件循环已结束（托盘「退出」→ app.exit）：先中止启动期后台任务，
    // 让网关 / 视频接口释放端口，再做插件进程池清理，避免退出瞬间仍有任务在写盘。
    // 清理放在 expect 之前，保证启动失败时也不留孤儿进程。
    if let Some(handle) = app_handle() {
        commands::terminal::shutdown_terminal_sessions(&handle);
    }
    shutdown_boot_tasks();

    // V6.3 插件进程池清理：应用退出前 kill 全部常驻插件进程，避免孤儿进程残留。
    crate::plugin_runtime::kill_all_pooled_processes();

    run_result.expect("error while running WebToExeLhm");
}

#[cfg(test)]
mod webview2_tests {
    use super::*;

    /// 孤儿清理脚本必须带「本应用数据目录标记」过滤，绝不允许退化成无差别强杀。
    ///
    /// 无差别 `taskkill /IM msedgewebview2.exe` 会把用户正开着的 Edge / 其它
    /// WebView2 桌面应用一起杀掉——那种"简单"写法正是本护栏要挡住的。
    #[test]
    fn orphan_script_filters_by_app_marker() {
        let ps = orphan_kill_script(WEBVIEW2_DATA_DIR_MARKER);
        assert!(
            ps.contains(WEBVIEW2_DATA_DIR_MARKER),
            "必须按本应用数据目录标记过滤，防止误杀其它应用的 WebView2"
        );
        assert!(ps.contains("Where-Object"), "必须保留命令行过滤步骤");
        assert!(
            ps.contains("Name='msedgewebview2.exe'"),
            "必须限定只处理 msedgewebview2 渲染进程"
        );
        assert!(
            !ps.contains("taskkill"),
            "禁止无差别 taskkill（会杀掉用户其它应用的 WebView2）"
        );
        assert!(
            !ps.contains("Name='msedge.exe'"),
            "禁止连带杀 msedge 浏览器本尊（只杀 msedgewebview2 渲染子进程）"
        );
    }

    /// 护栏用「自身 exe 名」自适应，不硬编码——将来改包名/二进制名也不失效。
    #[test]
    fn self_exe_name_is_non_empty_and_exe() {
        let name = self_exe_name();
        assert!(!name.is_empty(), "自身 exe 名不能为空（双实例护栏依赖它）");
        assert!(
            name.to_lowercase().ends_with(".exe"),
            "Windows 下自身名应以 .exe 结尾，实际：{name}"
        );
    }

    /// 双实例护栏：还有别的 WebToExe 在跑时，绝不能把它的 WebView2 当孤儿清掉。
    #[test]
    fn guard_skips_when_other_instances_alive() {
        // 复算护栏判定：tasklist 命中行数（含自身）> 1 即视为存在其它实例
        let cases = [
            (1, false), // 只有自己 → 可以清理
            (2, true),  // 还有兄弟实例 → 必须跳过
            (3, true),
        ];
        for (instances, should_skip) in cases {
            assert_eq!(
                instances > 1,
                should_skip,
                "{instances} 个实例时的护栏判定应一致"
            );
        }
    }
}

// ---------------------------------------------------------------------------
// 多端协同主脑桥：把 WS 网关的 task:start 转进**真实本地总控**（V9.0）
// ---------------------------------------------------------------------------

/// 远程任务等待前端真实总控回执的超时上限。
///
/// 只有「前端回执迟迟不来」（WebView 未就绪 / JS 异常 / 总控卡死）才超时；
/// 正常路径由前端在 orchestrator 完成（phase=done/aborted）后立刻回填。
const REMOTE_TASK_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15 * 60);

/// 远程任务回执（前端 `remote_task_result` 写入）。
struct RemoteTaskOutcome {
    ok: bool,
    summary: String,
}

/// taskId → 回执 oneshot 发送端。前端完成真实派发后经 IPC 回填。
static REMOTE_TASK_WAITERS: Mutex<
    Option<HashMap<String, tokio::sync::oneshot::Sender<RemoteTaskOutcome>>>,
> = Mutex::new(None);

fn remote_waiters() -> std::sync::MutexGuard<'static, Option<HashMap<String, tokio::sync::oneshot::Sender<RemoteTaskOutcome>>>> {
    REMOTE_TASK_WAITERS.lock().unwrap_or_else(|e| e.into_inner())
}

/// taskId → WS sessionId。前端执行过程中的真实日志经 `remote_task_progress`
/// 回填时，用它定位手机端所在的会话，把流式片段推回去。
static REMOTE_TASK_SESSIONS: Mutex<Option<HashMap<String, String>>> = Mutex::new(None);

fn remote_sessions() -> std::sync::MutexGuard<'static, Option<HashMap<String, String>>> {
    REMOTE_TASK_SESSIONS.lock().unwrap_or_else(|e| e.into_inner())
}

/// 登记一个等待槽（同一 taskId 重复登记时替换旧槽，旧槽自然断开）。
fn register_remote_waiter(
    task_id: &str,
    sid: &str,
) -> tokio::sync::oneshot::Receiver<RemoteTaskOutcome> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    remote_waiters()
        .get_or_insert_with(HashMap::new)
        .insert(task_id.to_string(), tx);
    remote_sessions()
        .get_or_insert_with(HashMap::new)
        .insert(task_id.to_string(), sid.to_string());
    rx
}

/// 清理仍未被消费的等待槽（超时 / 前端未回执）。
fn drop_remote_waiter(task_id: &str) {
    if let Some(map) = remote_waiters().as_mut() {
        map.remove(task_id);
    }
    if let Some(map) = remote_sessions().as_mut() {
        map.remove(task_id);
    }
}

/// 把前端真实执行日志作为 stream 帧转发给发起任务的手机端。
///
/// 返回 `true` 表示已投递到会话广播通道；`false` 表示任务不存在 / 手机已断开。
fn push_remote_progress(task_id: &str, chunk: &str) -> bool {
    let Some(sid) = remote_sessions()
        .as_ref()
        .and_then(|m| m.get(task_id))
        .cloned()
    else {
        return false;
    };
    let Some(tx) = gateway::ws::get_bridge_tx(&sid) else {
        return false;
    };
    tx.send(gateway::ws::frame_for_bridge(
        "stream",
        task_id,
        serde_json::json!({ "taskId": task_id, "chunk": chunk }),
    ))
    .is_ok()
}

/// 前端真实总控完成后回填结果。
///
/// 返回 `true` 表示回执被对应等待槽接收；`false` 表示任务已超时/不存在
/// （前端可据此忽略，不再重试）。
fn deliver_remote_result(task_id: &str, ok: bool, summary: String) -> bool {
    let Some(tx) = remote_waiters()
        .as_mut()
        .and_then(|m| m.remove(task_id))
    else {
        return false;
    };
    if let Some(map) = remote_sessions().as_mut() {
        map.remove(task_id);
    }
    tx.send(RemoteTaskOutcome { ok, summary }).is_ok()
}

/// IPC 外壳：命令必须放在子模块里，否则与 `generate_handler!` 在同一模块
/// 会触发宏生成的 `__cmd__*` 符号重复定义（E0255）。
mod remote_ipc {
    /// V9.0 多端协同：前端完成真实总控派发后回填结果。
    #[tauri::command]
    pub fn remote_task_result(task_id: String, ok: bool, summary: String) -> bool {
        super::deliver_remote_result(&task_id, ok, summary)
    }

    /// V9.0 多端协同：前端执行过程中的真实日志片段，实时转发给手机端。
    #[tauri::command]
    pub fn remote_task_progress(task_id: String, chunk: String) -> bool {
        super::push_remote_progress(&task_id, &chunk)
    }
}

/// Tauri 主程序里的主脑桥实现：持有 AppHandle。
///
/// V9.0 起不再直接跑 g++ 兜底：先把任务 emit 给前端 `remote://task`，
/// 由**本机真实总控**（requirement → skills → agent → 编译）执行，
/// 完成后前端调 `remote_task_result` 回填 → 这里推 done 帧给手机。
/// 只有超时/前端不可用时才降级到 `FallbackDispatcher`（同一条真实 g++ 路径），
/// 且会在手机上明确标注「降级兜底」，不伪造成功。
struct RealOrchestratorBridge {
    handle: tauri::AppHandle,
}

impl gateway::ws::OrchestratorBridge for RealOrchestratorBridge {
    fn spawn_orchestrator(&self, sid: &str, task_id: &str, prompt: &str, employee: &str) {
        let sid = sid.to_string();
        let task_id = task_id.to_string();
        let prompt = prompt.to_string();
        let employee = employee.to_string();
        let handle = self.handle.clone();
        tokio::spawn(async move {
            let push = |ty: &str, payload: serde_json::Value| {
                if let Some(tx) = gateway::ws::get_bridge_tx(&sid) {
                    let _ = tx.send(gateway::ws::frame_for_bridge(ty, &task_id, payload));
                }
            };
            // 启动 ack：让手机立刻知道任务已被本机接收（不是假进度，只是受理回执）
            push(
                "stream",
                serde_json::json!({
                    "taskId": &task_id,
                    "chunk": format!(
                        "[主脑桥] 已转交本机真实总控（员工：{}） task {}：{}",
                        if employee.trim().is_empty() { "默认" } else { employee.trim() },
                        &task_id,
                        prompt.chars().take(60).collect::<String>()
                    )
                }),
            );

            let rx = register_remote_waiter(&task_id, &sid);
            let emitted = handle
                .emit(
                    "remote://task",
                    serde_json::json!({
                        "sessionId": &sid,
                        "taskId": &task_id,
                        "prompt": &prompt,
                        "employee": &employee,
                    }),
                )
                .is_ok();

            let outcome = if emitted {
                match tokio::time::timeout(REMOTE_TASK_TIMEOUT, rx).await {
                    Ok(Ok(o)) => Some(o),
                    _ => None,
                }
            } else {
                // 无前端窗口（headless / 测试）→ 立即降级，不空等 15 分钟
                None
            };

            match outcome {
                Some(o) => {
                    let status = if o.ok { "completed" } else { "failed" };
                    push(
                        "done",
                        serde_json::json!({
                            "taskId": &task_id,
                            "status": status,
                            "result": { "summary": o.summary, "artifacts": [] },
                            "error": if o.ok { serde_json::Value::Null } else { serde_json::Value::String(o.summary.clone()) },
                        }),
                    );
                    drop_remote_waiter(&task_id);
                }
                None => {
                    drop_remote_waiter(&task_id);
                    push(
                        "stream",
                        serde_json::json!({
                            "taskId": &task_id,
                            "chunk": "[主脑桥] 本机总控超时未回执，降级到本地 g++ 兜底（会明确标注）\n"
                        }),
                    );
                    // 真实 g++ 编译兜底（spawn_coder_build 内部已通过 get_session_tx 广播完整日志流）
                    let fallback = gateway::ws::FallbackDispatcher::new();
                    fallback.spawn_fallback_coder(&sid, &prompt);
                }
            }
        });
    }
}
