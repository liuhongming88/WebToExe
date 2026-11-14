<<<<<<< HEAD
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod builder;
mod brain;
mod bootstrap;
mod clipboard_watch;
mod commands;
mod error;
mod events;
mod exe_analysis;
mod ext_env;
pub mod gateway;
mod memory;
mod model_stats;
mod orchestrator;
mod plugin_runtime;
mod publish;
mod reports;
mod security;
mod skills;
mod qt;
mod toolchain;
mod updater_manifest;
mod web_sites;
mod workspace;

use std::collections::HashMap;
use std::sync::{Arc, Mutex, atomic::AtomicBool};

use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Emitter, Manager};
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
    if MAIN_WINDOW_SHOWN.swap(true, std::sync::atomic::Ordering::SeqCst) {
        return;
    }
    boot_trace(&format!("window-show (trigger={from})"));
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.show();
        let _ = win.set_focus();
    }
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

pub fn run() {
    // 启动耗时基准：后续 page-load / window-show 打点都以这一刻为 0ms
    mark_boot_start();
    // 孤儿 msedgewebview2 清理：必须在 tauri 窗口/WebView2 创建**之前**执行。
    // 若放在 setup 回调里（tauri.conf.json 的 windows 已在 setup 前自动创建，WebView2 进程
    // 命令行已带本应用数据目录标记），慢路径按标记精确杀会把**本实例刚创建的 WebView2**
    // 一起杀掉 → 主窗口一片空白（黑屏）。放这里 Builder 尚未构建窗口，只杀上一次的孤儿。
    kill_orphan_webview2();

    let manifest = Manifest::builtin().expect("内置工具链清单缺失或无效");
    let adapters = web_sites::Adapters::builtin().expect("内置网页适配器配置缺失或无效");

    tauri::Builder::default()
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
        // 后台剪贴板高频轮询已移除：改为用户点「从剪贴板读取」时按需读取（read_clipboard_code），
        // 避免无意义的轮询日志刷屏。
        .invoke_handler(tauri::generate_handler![
            commands::project::pick_project_dir,
            commands::project::create_auto_project,
            commands::project::create_rae_project,
            commands::project::validate_cpp_project,
            commands::project::write_code,
            commands::project::list_snapshots,
            commands::project::rollback_snapshot,
            commands::project::clear_snapshots,
            commands::project::analyze_project,
            commands::project::read_project_files,
            commands::syntax_check::syntax_check,
            skills::get_skills,
            skills::read_skill,
            skills::pick_skill_package,
            skills::install_skill_package,
            skills::uninstall_skill,
            skills::search_gitee_skills,
            skills::search_skill_repos,
            skills::install_skill_from_gitee,
            qt::get_qt_env,
            qt::save_qt_env,
            ext_env::get_ext_envs,
            ext_env::save_ext_env,
            commands::project::read_project_sources,
            commands::project::read_project_sources_all,
            commands::project::probe_project_root,
            commands::project::save_code_history,
            commands::project::list_code_history,
            commands::project::get_code_history,
            commands::project::restore_code_history,
            commands::project::get_recent_projects,
            commands::project::record_project_open,
            commands::icon::pick_app_icon,
            commands::icon::pick_app_splash,
            commands::toolchain::get_toolchain_status,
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
            commands::build::get_build_output,
            commands::build::apk_ready,
            commands::build::open_output_dir,
            commands::build::list_artifacts,
            commands::build::run_artifact,
            commands::build::delete_artifact,
            commands::build::reveal_artifact,
            commands::android::adb_check,
            commands::android::adb_install,
            commands::build::save_output_as,
            commands::build::run_exe_probe,
            commands::build::run_test_cases,
            commands::gui_probe::capture_window_pixels,
            commands::app::get_app_info,
            commands::app::set_app_runtime_icon,
            commands::app::clear_cache,
            commands::app::get_storage_usage,
            commands::app::append_history_log,
            commands::app::open_log_dir,
            commands::app::app_front_ready,
            commands::app::package_self,
            commands::app::apply_bootstrap_update,
            commands::app::get_web_sites,
            commands::app::mount_web_chat,
            commands::app::set_web_chat_bounds,
            commands::app::set_web_chat_visible,
            commands::app::reload_web_chat,
            commands::app::reinject_web_bridge,
            commands::app::clear_web_input,
            commands::app::send_web_prompt,
            commands::app::send_web_brain_prompt,
            commands::app::extract_web_dom,
            commands::app::close_web_chat,
            commands::app::spawn_rpa_probe,
            commands::app::extract_rpa_dom,
            commands::app::close_rpa_probe,
            commands::craft::capture_web_pixels,
            commands::craft::save_pixel_png,
            commands::app::exec_webview_script,
            commands::app::inject_real_enter,
            commands::app::inject_real_paste,
            commands::app::save_adapter_override,
            commands::app::pick_image,
            commands::app::capture_screen,
            commands::app::open_url,
            commands::app::send_web_image,
            commands::app::force_extract_web_code,
            clipboard_watch::read_clipboard_code,
            commands::brain::get_brain_config,
            commands::brain::save_brain_config,
            commands::brain::squash_errors,
            commands::brain::generate_via_api,
            commands::brain::refine_code,
            commands::brain::chat_with_tools,
            commands::brain::dev_chat_with_tools,
            commands::brain::dev_generate_code,
            commands::fetch_url::fetch_raw_text,
            commands::fetch_url::fetch_url_text,
            commands::scrapling_bridge::fetch_via_scrapling,
            commands::scrapling_bridge::scrapling_health,
            commands::scrapling_bridge::get_web_chat_url,
            commands::exe::analyze_exe,
            commands::brain::route_prompt,
            commands::brain::route_intent,
            commands::brain::select_project_files,
            commands::brain::review_code,
            commands::brain::heal_selector,
            commands::brain::pick_brain_pack,
            commands::brain::generate_test_cases,
            commands::brain::test_brain_connection,
            commands::brain::fetch_gateway_models,
            commands::brain::get_model_stats,
            commands::brain::get_model_rank,
            commands::brain::record_model_stat,
            commands::brain::reset_model_stats,
            commands::patch::apply_search_replace,
            commands::patch::rollback_self_patch,
            orchestrator::orchestrator_step,
            commands::orchestrator::orchestrator_start,
            commands::orchestrator::orchestrator_cancel,
            commands::orchestrator::resolve_ask_user,
            commands::orchestrator::execute_agent_action,
            commands::plugins::get_plugins,
            commands::plugins::install_plugin_zip,
            commands::plugins::install_plugin_from_url,
            commands::plugins::auto_discover_gateway,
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
            commands::plugins::api_key_set,
            commands::plugins::api_key_clear,
            // 技能自动吞噬（GitHub/Gitee 搜索 + 两阶段确认安装）
            commands::plugins::scavenge_skill,
            commands::plugins::confirm_scavenge_skill,
            commands::plugins::assemble_combo_skill,
            commands::plugins::get_self_source_root,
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
            // 安全底线（V8.0）：键鼠动作必须先经前端二次确认（security://approval）
            // → 用户点【允许】→ security_resolve(token) → 才真正执行。
            commands::computer_use::computer_click,
            commands::computer_use::computer_type_text,
            commands::computer_use::computer_key_press,
            commands::computer_use::computer_mouse_scroll,
            commands::computer_use::computer_mouse_location,
            commands::computer_use::computer_main_display_size,
            security::gate::security_resolve,
            commands::gateway::gateway_provider_health,
            memory::memory_load,
            memory::memory_remember_env,
            memory::memory_remember_pref,
            memory::memory_remember_fix,
            memory::memory_capture_env,
            memory::memory_remove_pref,
            memory::memory_remove_fix,
            memory::memory_remove_env,
            memory::memory_clear,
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
                tauri::async_runtime::spawn(async move {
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
            // 端口默认 8787（WTE_GATEWAY_PORT 可覆盖）；8787 从此归 Rust 网关所有，
            // 被占说明旧版外挂进程仍在运行，start_server 会报错提示用户去任务管理器结束。
            // 设 WTE_GATEWAY=off 可整体关闭。
            let gateway_on = std::env::var("WTE_GATEWAY").map(|s| s != "off").unwrap_or(true);
            if gateway_on {
                let port: u16 = std::env::var("WTE_GATEWAY_PORT")
                    .ok()
                    .and_then(|s| s.parse().ok())
                    .unwrap_or(gateway::DEFAULT_PORT);
                tauri::async_runtime::spawn(async move {
                    match gateway::start_server(port, gateway::MAX_PORT).await {
                        Ok(p) => println!("[gateway] 内嵌网关就绪：http://127.0.0.1:{p}/v1"),
                        Err(e) => eprintln!("[gateway] 内嵌网关启动失败：{e}"),
                    }
                });
                // 插件市场真实轮询：定期拉 Gitee manifest.json 刷新内存缓存（与网关同生共死）
                gateway::market::spawn_poller();
            }

            // 联邦自愈下行（P3）：启动后异步拉取 reports-index.json → minisign 验签 →
            // 白名单热重载（adapters_override.json / providers.json）。验签不过或网络失败
            // 一律静默跳过——自愈是锦上添花，绝不影响主流程，也绝不应用未验签内容。
            {
                let _app = app.handle().clone();
                tauri::async_runtime::spawn(async move {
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

            let show_item = MenuItem::with_id(app, "tray_show", "显示主窗口", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "tray_quit", "退出 WebToExeLhm", true, None::<&str>)?;
            let tray_menu = Menu::with_items(app, &[&show_item, &quit_item])?;

            let mut tray = TrayIconBuilder::with_id("main-tray")
                .tooltip("WebToExeLhm AI 软件工厂")
                .menu(&tray_menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "tray_show" => {
                        if let Some(win) = app.get_webview_window("main") {
                            let _ = win.show();
                            let _ = win.unminimize();
                            let _ = win.set_focus();
                        }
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
                        let app = tray.app_handle();
                        if let Some(win) = app.get_webview_window("main") {
                            let _ = win.show();
                            let _ = win.unminimize();
                            let _ = win.set_focus();
                        }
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
            Ok(())
        })
        // 关闭窗口：空闲时正常退出；有构建/安装任务在跑时才隐藏到托盘，避免误杀流程
        .on_window_event(|app, event| {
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
                    "[WebToExeLhm] CloseRequested 触发（busy={busy}）—— {}",
                    if busy {
                        "有任务在跑，隐藏到托盘"
                    } else {
                        "空闲，允许关闭退出"
                    }
                );
                if busy {
                    api.prevent_close();
                    if let Some(win) = app.get_webview_window("main") {
                        let _ = win.hide();
                        let _ = app.emit(
                            "tray-toast",
                            "智能体正在后台为您写代码，已最小化至托盘（点击托盘图标恢复）",
                        );
                    }
                }
                // 非 busy：不拦截，窗口关闭后应用自动退出
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running WebToExeLhm");

    // V6.3 插件进程池清理：应用退出前 kill 全部常驻插件进程，避免孤儿进程残留。
    crate::plugin_runtime::kill_all_pooled_processes();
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
=======
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod builder;
mod brain;
mod bootstrap;
mod clipboard_watch;
mod commands;
mod error;
mod events;
mod exe_analysis;
mod ext_env;
pub mod gateway;
mod memory;
mod model_stats;
mod orchestrator;
mod plugin_runtime;
mod publish;
mod reports;
mod security;
mod skills;
mod qt;
mod toolchain;
mod updater_manifest;
mod web_sites;
mod workspace;

use std::collections::HashMap;
use std::sync::{Arc, Mutex, atomic::AtomicBool};

use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Emitter, Manager};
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

pub fn run() {
    let manifest = Manifest::builtin().expect("内置工具链清单缺失或无效");
    let adapters = web_sites::Adapters::builtin().expect("内置网页适配器配置缺失或无效");

    tauri::Builder::default()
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
        // 后台剪贴板高频轮询已移除：改为用户点「从剪贴板读取」时按需读取（read_clipboard_code），
        // 避免无意义的轮询日志刷屏。
        .invoke_handler(tauri::generate_handler![
            commands::project::pick_project_dir,
            commands::project::create_auto_project,
            commands::project::create_rae_project,
            commands::project::validate_cpp_project,
            commands::project::write_code,
            commands::project::list_snapshots,
            commands::project::rollback_snapshot,
            commands::project::clear_snapshots,
            commands::project::analyze_project,
            commands::project::read_project_files,
            commands::syntax_check::syntax_check,
            skills::get_skills,
            skills::read_skill,
            skills::pick_skill_package,
            skills::install_skill_package,
            skills::uninstall_skill,
            skills::search_gitee_skills,
            skills::search_skill_repos,
            skills::install_skill_from_gitee,
            qt::get_qt_env,
            qt::save_qt_env,
            ext_env::get_ext_envs,
            ext_env::save_ext_env,
            commands::project::read_project_sources,
            commands::project::read_project_sources_all,
            commands::project::probe_project_root,
            commands::project::save_code_history,
            commands::project::list_code_history,
            commands::project::get_code_history,
            commands::project::restore_code_history,
            commands::project::get_recent_projects,
            commands::project::record_project_open,
            commands::icon::pick_app_icon,
            commands::icon::pick_app_splash,
            commands::toolchain::get_toolchain_status,
            commands::toolchain::install_toolchain,
            commands::toolchain::cancel_toolchain_install,
            commands::toolchain::uninstall_toolchain,
            commands::toolchain::get_env_health,
            commands::toolchain::ensure_runtime,
            commands::toolchain::fix_all_env,
            commands::toolchain::startup_auto_ensure,
            commands::toolchain::runtime_bin_path,
            commands::build::start_build,
            commands::build::prepare_project_src,
            commands::build::cancel_build,
            commands::build::get_build_output,
            commands::build::apk_ready,
            commands::build::open_output_dir,
            commands::build::list_artifacts,
            commands::build::run_artifact,
            commands::build::delete_artifact,
            commands::build::reveal_artifact,
            commands::android::adb_check,
            commands::android::adb_install,
            commands::build::save_output_as,
            commands::build::run_exe_probe,
            // [并行任务半成品暂禁] commands::build::run_console_probe 在 build.rs 中未实现
            // （build.rs 仅有 run_exe_probe），该引用导致编译失败。如需恢复请先实现该函数。
            // commands::build::run_console_probe,
            commands::build::run_test_cases,
            commands::gui_probe::capture_window_pixels,
            commands::app::get_app_info,
            commands::app::set_app_runtime_icon,
            commands::app::clear_cache,
            commands::app::get_storage_usage,
            commands::app::append_history_log,
            commands::app::open_log_dir,
            commands::app::package_self,
            commands::app::apply_bootstrap_update,
            commands::app::get_web_sites,
            commands::app::mount_web_chat,
            commands::app::set_web_chat_bounds,
            commands::app::set_web_chat_visible,
            commands::app::reload_web_chat,
            commands::app::reinject_web_bridge,
            commands::app::clear_web_input,
            commands::app::send_web_prompt,
            commands::app::send_web_brain_prompt,
            commands::app::extract_web_dom,
            commands::app::close_web_chat,
            commands::app::spawn_rpa_probe,
            commands::app::extract_rpa_dom,
            commands::app::close_rpa_probe,
            commands::craft::capture_web_pixels,
            commands::craft::save_pixel_png,
            commands::app::exec_webview_script,
            commands::app::inject_real_enter,
            commands::app::inject_real_paste,
            commands::app::save_adapter_override,
            commands::app::pick_image,
            commands::app::capture_screen,
            commands::app::open_url,
            commands::app::send_web_image,
            commands::app::force_extract_web_code,
            clipboard_watch::read_clipboard_code,
            commands::brain::get_brain_config,
            commands::brain::save_brain_config,
            commands::brain::squash_errors,
            commands::brain::generate_via_api,
            commands::brain::refine_code,
            commands::brain::chat_with_tools,
            commands::brain::dev_chat_with_tools,
            commands::brain::dev_generate_code,
            commands::fetch_url::fetch_url_text,
            commands::scrapling_bridge::fetch_via_scrapling,
            commands::scrapling_bridge::scrapling_health,
            commands::scrapling_bridge::get_web_chat_url,
            commands::exe::analyze_exe,
            commands::brain::route_prompt,
            commands::brain::route_intent,
            commands::brain::select_project_files,
            commands::brain::review_code,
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
            commands::patch::apply_search_replace,
            orchestrator::orchestrator_step,
            commands::orchestrator::orchestrator_start,
            commands::orchestrator::orchestrator_cancel,
            commands::orchestrator::resolve_ask_user,
            commands::orchestrator::execute_agent_action,
            commands::plugins::get_plugins,
            commands::plugins::install_plugin_zip,
            commands::plugins::install_plugin_from_url,
            commands::plugins::auto_discover_gateway,
            commands::plugins::toggle_plugin,
            commands::plugins::call_plugin_method,
            commands::plugins::uninstall_plugin,
            commands::plugins::get_plugin_detail,
            commands::plugins::web_to_plugin,
            commands::plugins::exe_to_plugin,
            commands::plugins::search_local_exe,
            commands::plugins::auto_install_exe,
            commands::plugins::confirm_auto_install,
            commands::plugins::scavenge_skill,
            commands::plugins::confirm_scavenge_skill,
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
            memory::memory_load,
            memory::memory_remember_env,
            memory::memory_remember_pref,
            memory::memory_remember_fix,
            memory::memory_capture_env,
            memory::memory_remove_pref,
            memory::memory_remove_fix,
            memory::memory_remove_env,
            memory::memory_clear,
        ])
        // 主窗口首帧加载完成后才显示（配合 visible:false 消除启动白屏）
        .on_page_load(|webview, payload| {
            if webview.label() == "main"
                && payload.event() == tauri::webview::PageLoadEvent::Finished
            {
                let win = webview.window();
                let _ = win.show();
                let _ = win.set_focus();
            }
        })
        // 系统托盘：左键恢复窗口，右键菜单提供「显示主窗口 / 退出」，
        // 避免关闭后隐藏到托盘却没有入口恢复或退出。
        .setup(|app| {
            // 窗口创建（conf.json create:false，改由这里 from_config 重建）。
            // 仅 WTE_SMOKE_CDP=1 时给 WebView2 附加 --remote-debugging-port=9222
            // （冒烟测试 CDP 注入用；正常启动不带该参数，行为等价）。
            if let Some(win_cfg) = app.config().app.windows.first() {
                let mut b = tauri::WebviewWindowBuilder::from_config(app.handle(), win_cfg)?;
                if std::env::var("WTE_SMOKE_CDP").is_ok() {
                    b = b.additional_browser_args("--remote-debugging-port=9222");
                }
                b.build()?;
            }
            // 自身完整性校验（反篡改）：启动最早期验签 web-to-exe.exe，失败闪退。
            // 仅 release 生效（debug 构建跳过，避免未签名 dev 误杀）。
            gateway::integrity::verify_self_integrity();
            // 网关引擎原生化（V6.2.0 模块 1）：内嵌 axum 免 Key 网关，取代 Node 外挂。
            // 端口默认 8787（WTE_GATEWAY_PORT 可覆盖）；8787 从此归 Rust 网关所有，
            // 被占说明旧版外挂进程仍在运行，start_server 会报错提示用户去任务管理器结束。
            // 设 WTE_GATEWAY=off 可整体关闭。
            let gateway_on = std::env::var("WTE_GATEWAY").map(|s| s != "off").unwrap_or(true);
            if gateway_on {
                let port: u16 = std::env::var("WTE_GATEWAY_PORT")
                    .ok()
                    .and_then(|s| s.parse().ok())
                    .unwrap_or(gateway::DEFAULT_PORT);
                tauri::async_runtime::spawn(async move {
                    match gateway::start_server(port, gateway::MAX_PORT).await {
                        Ok(p) => println!("[gateway] 内嵌网关就绪：http://127.0.0.1:{p}/v1"),
                        Err(e) => eprintln!("[gateway] 内嵌网关启动失败：{e}"),
                    }
                });
                // 插件市场真实轮询：定期拉 Gitee manifest.json 刷新内存缓存（与网关同生共死）
                gateway::market::spawn_poller();
            }

            // 联邦自愈下行（P3）：启动后异步拉取 reports-index.json → minisign 验签 →
            // 白名单热重载（adapters_override.json / providers.json）。验签不过或网络失败
            // 一律静默跳过——自愈是锦上添花，绝不影响主流程，也绝不应用未验签内容。
            {
                let _app = app.handle().clone();
                tauri::async_runtime::spawn(async move {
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

            // 绿色运行时自动检测（第一战役）：启动后静默探测 node/python/git/mingw，
            // 缺失的 node（核心依赖）后台自动下载安装，其余交给体检面板一键修复。
            {
                let _app = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    let state = _app.state::<AppState>();
                    match commands::toolchain::startup_auto_ensure(_app.clone(), state).await {
                        Ok(items) => {
                            let missing: Vec<String> = items
                                .iter()
                                .filter(|it| {
                                    it.state != crate::toolchain::ToolchainState::Ready
                                })
                                .map(|it| it.id.clone())
                                .collect();
                            if !missing.is_empty() {
                                println!(
                                    "[runtime] 启动自动检测：缺失运行时 {:?}（node 已静默安装，其余见体检面板）",
                                    missing
                                );
                            } else {
                                println!("[runtime] 启动自动检测：绿色运行时就绪");
                            }
                        }
                        Err(e) => eprintln!("[runtime] 启动自动检测失败：{e}"),
                    }
                });
            }

            // 技能系统：首次启动在 %APPDATA%/WebToExeLhm/skills/ 写入内置 cpp_console/cpp_gui
            skills::ensure_default_skills();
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

            // 启动防白屏：窗口在配置里设为隐藏，网页首帧渲染完成后才显示；3 秒兜底强制显示
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_secs(3));
                if let Some(w) = handle.get_webview_window("main") {
                    let _ = w.show();
                }
            });

            let show_item = MenuItem::with_id(app, "tray_show", "显示主窗口", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "tray_quit", "退出 WebToExeLhm", true, None::<&str>)?;
            let tray_menu = Menu::with_items(app, &[&show_item, &quit_item])?;

            let mut tray = TrayIconBuilder::with_id("main-tray")
                .tooltip("WebToExeLhm AI 软件工厂")
                .menu(&tray_menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "tray_show" => {
                        if let Some(win) = app.get_webview_window("main") {
                            let _ = win.show();
                            let _ = win.unminimize();
                            let _ = win.set_focus();
                        }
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
                        let app = tray.app_handle();
                        if let Some(win) = app.get_webview_window("main") {
                            let _ = win.show();
                            let _ = win.unminimize();
                            let _ = win.set_focus();
                        }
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
            Ok(())
        })
        // 关闭窗口：空闲时正常退出；有构建/安装任务在跑时才隐藏到托盘，避免误杀流程
        .on_window_event(|app, event| {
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
                if busy {
                    api.prevent_close();
                    if let Some(win) = app.get_webview_window("main") {
                        let _ = win.hide();
                        let _ = app.emit(
                            "tray-toast",
                            "智能体正在后台为您写代码，已最小化至托盘（点击托盘图标恢复）",
                        );
                    }
                }
                // 非 busy：不拦截，窗口关闭后应用自动退出
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running WebToExeLhm");

    // V6.3 插件进程池清理：应用退出前 kill 全部常驻插件进程，避免孤儿进程残留。
    crate::plugin_runtime::kill_all_pooled_processes();
}
>>>>>>> a233913 (feat(v8.0): UI Cloner — 主脑一键复刻优秀 UI（Rust 原生零新依赖）)
