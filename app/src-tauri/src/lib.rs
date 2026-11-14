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
