//! IPC 命令层：前端只通过这些命令与壳交互。

pub mod android;
pub mod app;
pub mod brain;
pub mod build;
pub mod env;
pub mod exe;
pub mod fetch_url;
pub mod gui_probe;
pub mod icon;
pub mod orchestrator;
pub mod project;
pub mod patch;
pub mod plugins;
pub mod scrapling_bridge;
pub mod syntax_check;
pub mod toolchain;
