//! LSP 语义智能 IPC 命令层：前端 → Rust LSP 会话（JSON-RPC over stdio）。
//!
//! 与 `crate::lsp` 会话管理器一一对应：
//! - `lsp_start` / `lsp_stop`：会话生命周期；
//! - `lsp_did_open` / `lsp_did_change`：文本同步（全量 contentChanges）；
//! - `lsp_definition` / `lsp_references` / `lsp_hover` / `lsp_completion` / `lsp_diagnostics`：
//!   语义查询 + 诊断快照。
//!
//! 设计：查询失败 / 会话未初始化 / 语言不支持 → `AppError`；前端据此降级回编译器
//! 诊断管线（`src/stores/diagnostics.ts` 的 parseCompilerOutput），绝不让 LSP 层拖垮主流程。

use crate::error::AppError;
use crate::lsp;
use serde_json::Value;

fn manager() -> &'static lsp::LspSessionManager {
    lsp::LspSessionManager::global()
}

/// 启动内建 LSP Server（按项目根 + 语言 + 可选自定义二进制）。语言优先级：TS/JS → Rust → Vue → Python。
#[tauri::command]
pub async fn lsp_start(root: String, language: String, binary: Option<String>) -> Result<Value, AppError> {
    manager().start(&root, &language, binary.as_deref()).await
}

/// 关闭 LSP 会话（进程退出 + 会话清理）。
#[tauri::command]
pub async fn lsp_stop(root: String) -> Result<Value, AppError> {
    manager().stop(&root).await
}

/// LSP Server 二进制可用性探针（不建会话，不留进程；支持自定义二进制覆盖）；前端据此决定是否启动会话。
#[tauri::command]
pub async fn lsp_probe(language: String, binary: Option<String>) -> Result<Value, AppError> {
    manager().probe_language(&language, binary.as_deref()).await
}

/// 打开文档：`textDocument/didOpen`。
#[tauri::command]
pub async fn lsp_did_open(root: String, uri: String, text: String) -> Result<Value, AppError> {
    manager().did_open(&root, &uri, &text).await
}

/// 全量文本编辑：`textDocument/didChange`（contentChanges 用完整文本，语义安全）。
#[tauri::command]
pub async fn lsp_did_change(root: String, uri: String, text: String) -> Result<Value, AppError> {
    manager().did_change(&root, &uri, &text).await
}

/// 跳转定义：`textDocument/definition`。
#[tauri::command]
pub async fn lsp_definition(root: String, uri: String, line: i32, character: i32) -> Result<Value, AppError> {
    manager().definition(&root, &uri, line, character).await
}

/// 查找引用：`textDocument/references`。
#[tauri::command]
pub async fn lsp_references(root: String, uri: String, line: i32, character: i32) -> Result<Value, AppError> {
    manager().references(&root, &uri, line, character).await
}

/// 悬停信息：`textDocument/hover`。
#[tauri::command]
pub async fn lsp_hover(root: String, uri: String, line: i32, character: i32) -> Result<Value, AppError> {
    manager().hover(&root, &uri, line, character).await
}

/// 补全：`textDocument/completion`。
#[tauri::command]
pub async fn lsp_completion(root: String, uri: String, line: i32, character: i32) -> Result<Value, AppError> {
    manager().completion(&root, &uri, line, character).await
}

/// 文档内符号大纲：`textDocument/documentSymbol`。
#[tauri::command]
pub async fn lsp_document_symbol(root: String, uri: String) -> Result<Value, AppError> {
    manager().document_symbol(&root, &uri).await
}

/// 跨文件符号检索：`workspace/symbol`（按 query 找全局符号）。
#[tauri::command]
pub async fn lsp_workspace_symbols(root: String, query: String) -> Result<Value, AppError> {
    manager().workspace_symbols(&root, &query).await
}

/// 诊断快照：`publishDiagnostics` 通知写入后读取。
#[tauri::command]
pub async fn lsp_diagnostics(root: String, uri: String) -> Result<Value, AppError> {
    manager().diagnostics(&root, &uri).await
}
