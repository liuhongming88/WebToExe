//! IPC 命令层：前端只通过这些命令与壳交互。

pub mod abort;
pub mod android;
pub mod app;
pub mod book_extract;
pub mod brain;
pub mod build;
pub mod ccache;
pub mod ccache_policy;
/// 本地语义代码索引：符号 + 代码块 BM25，供 Project RAG 检索
pub mod code_index;
pub mod computer_use;
pub mod computer_use_os;
pub mod computer_use_probe;
pub mod connectors;
pub mod craft;
/// V9.0 免费算力巡航引擎命令层（状态/扫描/探活/事件/自动领取）
pub mod cruise;
pub mod debate;
pub mod desktop_look;
pub mod dsh_market;
pub mod diagnostics;
pub mod env;
pub mod external_tools;
pub mod fetch_url;
/// 文件树 CRUD：新建目录 / 删除 / 重命名（移动）
pub mod file_ops;
pub mod fs;
pub mod gateway;
/// Git 集成：状态 / 差异 / 暂存 / 提交 / 分支 / 日志（复用工具链托管 Git）
pub mod git;
pub mod gui_probe;
pub mod icon;
pub mod kernel;
pub mod lsp;
pub mod mcp_hub;
pub mod mcp_presets;
/// V9.1 多端协同：本机 AI 工具发现/启动/任务注入/窗口管理
pub mod multiend;
pub mod openmotion;
pub mod orchestrator;
pub mod os_tools;
pub mod patch;
pub mod plugin_probe;
pub mod plugins;
pub mod profile;
pub mod project;
pub mod prompt_mcp;
pub mod remote_link;
/// 写盘并发保护（revision / CAS）＋ 写入版本台账
pub mod revision;
pub mod scrapling_bridge;
pub mod skill_translate;
pub mod syntax_check;
/// P0 内嵌系统终端：项目根目录内的真实 PTY 会话
pub mod terminal;
pub mod toolchain;
pub mod tray_idle;
pub mod exe_plugin;
pub mod tunnel;
pub mod ui_cloner;
pub mod ui_tree;
#[cfg(windows)]
pub mod ui_tree_win;
pub mod upgrade_center;
pub mod video;

pub mod video_tools;
pub mod web_acquire;
pub mod welfare;
pub mod write_guard;
pub mod wte_engine;
