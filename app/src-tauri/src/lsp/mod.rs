//! LSP 语义智能 · 会话层：前端 LSP Client → Tauri IPC Bridge → 内建 LSP Server（JSON-RPC over stdio）。
//!
//! 职责：
//! 1. 按语言启动内建 LSP Server 进程（rust-analyzer / tsserver / pyright / vue-tsserver）；
//! 2. `initialize` 握手 + 能力缓存；
//! 3. `textDocument/didOpen` / `textDocument/didChange` 推送编辑；
//! 4. `textDocument/definition|references|hover|completion|diagnostic` 语义查询；
//! 5. `shutdown` / `exit` 收尾，会话按项目根清理。
//!
//! 设计约束（来自任务交接文档）：
//! - 查询走 JSON-RPC request + oneshot 响应通道，带超时（默认 30s）；
//! - 进程 IO 走 std::process（与 evolve/compile 等既有管线同款），读循环走 std::thread；
//! - 进程级错误 / 未初始化 / 语言不支持 → `AppError`（前端可据此降级回编译器诊断管线）。

pub mod protocol;

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::{Arc, OnceLock};
use std::sync::atomic::Ordering;
use std::time::Duration;

use serde_json::{json, Value};
use crate::error::AppError;
use crate::lsp::protocol::JsonRpcRequest;

use tokio::sync::oneshot;
use tokio::time::timeout;

/// 内建 LSP Server 实现（语言 → 二进制 + 启动参数）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LspLanguage {
    Rust,
    TypeScript,
    Python,
    Vue,
    Go,
    Cpp,
}

impl LspLanguage {
    pub fn from_id(id: &str) -> Option<Self> {
        match id.trim().to_lowercase().as_str() {
            "rust" | "rs" => Some(Self::Rust),
            "typescript" | "ts" | "javascript" | "js" | "tsx" | "jsx" => Some(Self::TypeScript),
            "python" | "py" => Some(Self::Python),
            "vue" | "vue-ts" | "vue-tsserver" => Some(Self::Vue),
            "go" | "golang" => Some(Self::Go),
            "c" | "cpp" | "cc" | "cxx" | "h" | "hpp" | "clangd" => Some(Self::Cpp),
            _ => None,
        }
    }

    pub fn id(&self) -> &'static str {
        match self {
            Self::Rust => "rust",
            Self::TypeScript => "typescript",
            Self::Python => "python",
            Self::Vue => "vue",
            Self::Go => "go",
            Self::Cpp => "cpp",
        }
    }

    fn server_binary(&self) -> Option<&'static str> {
        match self {
            Self::Rust => Some("rust-analyzer"),
            Self::TypeScript => Some("tsserver"),
            Self::Python => Some("pyright"),
            Self::Vue => Some("vue-tsserver"),
            Self::Go => Some("gopls"),
            Self::Cpp => Some("clangd"),
        }
    }

    fn server_args(&self) -> Vec<&'static str> {
        match self {
            Self::Rust => vec!["--stdio"],
            Self::TypeScript => vec!["--stdio"],
            Self::Python => vec![],
            Self::Vue => vec![],
            Self::Go => vec![],
            Self::Cpp => vec!["--background-index=false"],
        }
    }

    /// 真实二进制探针：spawn 后以 `--version` 等待退出（8s 超时），
    /// 成功 = 进程可启动且就绪；失败/超时 = 不可用（供前端在启动前降级 / 提示安装）。
    pub fn probe(&self) -> Result<bool, AppError> {
        let bin = self.server_binary().ok_or_else(|| AppError::new("LSP_UNSUPPORTED", format!("LSP 暂不支持语言: {}", self.id())))?;
        self.probe_with(bin)
    }

    /// 真实二进制探针（支持自定义二进制覆盖路径）：spawn bin --version，8s 超时判定可用。
    fn probe_with(&self, bin: &str) -> Result<bool, AppError> {
        let mut cmd = Command::new(bin);
        cmd.arg("--version");
        cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(_) => return Ok(false),
        };
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(8);
        loop {
            match child.try_wait().map_err(|e| AppError::new("LSP_PROBE", format!("LSP 探针等待失败: {e}"))) {
                Ok(Some(_)) => return Ok(true),
                Ok(None) => {
                    if std::time::Instant::now() >= deadline {
                        let _ = child.kill();
                        let _ = child.wait();
                        return Ok(false);
                    }
                    std::thread::sleep(std::time::Duration::from_millis(50));
                }
                Err(e) => return Err(AppError::new("LSP_PROBE", format!("LSP 探针失败: {e}"))),
            }
        }
    }
}

/// 单个项目根的 LSP 会话。
pub struct LspSession {
    root: String,
    language: String,
    child: std::sync::Mutex<Child>,
    stdin: std::sync::Mutex<std::io::BufWriter<ChildStdin>>,
    initialized: std::sync::atomic::AtomicBool,
    capabilities: std::sync::Mutex<Value>,
    version: std::sync::atomic::AtomicI64,
    next_id: std::sync::atomic::AtomicI64,
    pending: std::sync::Mutex<HashMap<i64, oneshot::Sender<Value>>>,
    diags: std::sync::Mutex<HashMap<String, Vec<Value>>>,
}

impl LspSession {
    fn spawn(root: &str, language: &str, bin_override: Option<&str>) -> Result<Self, AppError> {
        let lang = LspLanguage::from_id(language)
            .ok_or_else(|| AppError::new("LSP_UNSUPPORTED", format!("LSP 暂不支持语言: {language}")))?;
        let bin = bin_override
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| lang.server_binary().unwrap().to_string());
        let args = lang.server_args();
        let mut cmd = Command::new(&bin);
        for a in args {
            cmd.arg(a);
        }
        cmd.stdin(Stdio::piped());
        cmd.stdout(Stdio::piped());
        cmd.stderr(Stdio::null());
        let mut child = cmd.spawn().map_err(|e| AppError::new("LSP_SPAWN_FAILED", format!("启动 LSP Server {bin} 失败: {e}")))?;
        let stdin = child.stdin.take().expect("LSP stdin should be piped");
        let stdout = child.stdout.take().expect("LSP stdout should be piped");
        let pending: std::sync::Mutex<HashMap<i64, oneshot::Sender<Value>>> = std::sync::Mutex::new(HashMap::new());
        let diags: std::sync::Mutex<HashMap<String, Vec<Value>>> = std::sync::Mutex::new(HashMap::new());
        lsp_read_loop(stdout, pending, diags);
        Ok(Self {
            root: root.to_string(),
            language: language.to_string(),
            child: std::sync::Mutex::new(child),
            stdin: std::sync::Mutex::new(std::io::BufWriter::new(stdin)),
            initialized: std::sync::atomic::AtomicBool::new(false),
            capabilities: std::sync::Mutex::new(Value::Null),
            version: std::sync::atomic::AtomicI64::new(0),
            next_id: std::sync::atomic::AtomicI64::new(1),
            pending: std::sync::Mutex::new(HashMap::new()),
            diags: std::sync::Mutex::new(HashMap::new()),
        })
    }

    async fn send(&self, msg: &JsonRpcRequest) -> Result<(), AppError> {
        let body = protocol::encode_message(msg);
        let mut guard = self.stdin.lock().map_err(|_| AppError::new("LSP_IO", "LSP stdin mutex 异常"))?;
        let w: &mut std::io::BufWriter<std::process::ChildStdin> = &mut *guard;
        w.write_all(body.as_bytes()).map_err(|e| AppError::new("LSP_IO", format!("LSP 写消息失败: {e}")))?;
        w.write_all(b"\n").map_err(|e| AppError::new("LSP_IO", format!("LSP 写消息换行失败: {e}")))?;
        w.flush().map_err(|e| AppError::new("LSP_IO", format!("LSP 刷消息缓冲失败: {e}")))?;
        Ok(())
    }

    async fn notify(&self, method: &str, params: Value) -> Result<(), AppError> {
        let msg = JsonRpcRequest::notification(method, params);
        self.send(&msg).await
    }

    async fn request(&self, method: &str, params: Value) -> Result<Value, AppError> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = oneshot::channel();
        self.pending.lock().map_err(|_| AppError::new("LSP_IO", "LSP pending mutex 异常"))?.insert(id, tx);
        let msg = JsonRpcRequest::new(id, method, params);
        self.send(&msg).await?;
        let outcome = timeout(Duration::from_secs(30), rx).await;
        match outcome {
            Ok(Ok(v)) => Ok(v),
            Ok(Err(_)) => Err(AppError::new("LSP_TIMEOUT", "LSP 响应通道关闭")),
            Err(_) => Err(AppError::new("LSP_TIMEOUT", format!("LSP 请求超时: {method}"))),
        }
    }

    async fn did_open(&self, uri: &str, text: &str) -> Result<Value, AppError> {
        if !self.initialized.load(Ordering::SeqCst) {
            return Err(AppError::new("LSP_NOT_INITIALIZED", "LSP 会话未完成 initialize"));
        }
        let version = self.version.fetch_add(1, Ordering::SeqCst) + 1;
        self.notify(
            "textDocument/didOpen",
            json!({ "textDocument": { "uri": uri, "languageId": self.language, "version": version, "text": text } }),
        )
        .await?;
        Ok(Value::Bool(true))
    }

    async fn did_change(&self, uri: &str, text: &str) -> Result<Value, AppError> {
        if !self.initialized.load(Ordering::SeqCst) {
            return Err(AppError::new("LSP_NOT_INITIALIZED", "LSP 会话未完成 initialize"));
        }
        let version = self.version.fetch_add(1, Ordering::SeqCst) + 1;
        self.notify(
            "textDocument/didChange",
            json!({ "textDocument": { "uri": uri, "version": version }, "contentChanges": [{ "text": text }] }),
        )
        .await?;
        Ok(Value::Bool(true))
    }

    async fn definition(&self, uri: &str, line: i32, character: i32) -> Result<Value, AppError> {
        if !self.initialized.load(Ordering::SeqCst) {
            return Err(AppError::new("LSP_NOT_INITIALIZED", "LSP 会话未完成 initialize"));
        }
        self.request(
            "textDocument/definition",
            json!({ "textDocument": { "uri": uri }, "position": { "line": line, "character": character } }),
        )
        .await
    }

    async fn references(&self, uri: &str, line: i32, character: i32) -> Result<Value, AppError> {
        if !self.initialized.load(Ordering::SeqCst) {
            return Err(AppError::new("LSP_NOT_INITIALIZED", "LSP 会话未完成 initialize"));
        }
        self.request(
            "textDocument/references",
            json!({ "textDocument": { "uri": uri }, "position": { "line": line, "character": character } }),
        )
        .await
    }

    async fn hover(&self, uri: &str, line: i32, character: i32) -> Result<Value, AppError> {
        if !self.initialized.load(Ordering::SeqCst) {
            return Err(AppError::new("LSP_NOT_INITIALIZED", "LSP 会话未完成 initialize"));
        }
        self.request(
            "textDocument/hover",
            json!({ "textDocument": { "uri": uri }, "position": { "line": line, "character": character } }),
        )
        .await
    }

    async fn completion(&self, uri: &str, line: i32, character: i32) -> Result<Value, AppError> {
        if !self.initialized.load(Ordering::SeqCst) {
            return Err(AppError::new("LSP_NOT_INITIALIZED", "LSP 会话未完成 initialize"));
        }
        self.request(
            "textDocument/completion",
            json!({ "textDocument": { "uri": uri }, "position": { "line": line, "character": character } }),
        )
        .await
    }

    /// 文档内符号大纲：`textDocument/documentSymbol`（跨文件重构前先看本文件结构）。
    async fn document_symbol(&self, uri: &str) -> Result<Value, AppError> {
        if !self.initialized.load(Ordering::SeqCst) {
            return Err(AppError::new("LSP_NOT_INITIALIZED", "LSP 会话未完成 initialize"));
        }
        self.request(
            "textDocument/documentSymbol",
            json!({ "textDocument": { "uri": uri } }),
        )
        .await
    }

    /// 跨文件符号检索：`workspace/symbol`（按 query 找全局符号，跨文件重构刚需）。
    async fn workspace_symbols(&self, query: &str) -> Result<Value, AppError> {
        if !self.initialized.load(Ordering::SeqCst) {
            return Err(AppError::new("LSP_NOT_INITIALIZED", "LSP 会话未完成 initialize"));
        }
        self.request("workspace/symbol", json!({ "query": query })).await
    }

    async fn diagnostics(&self, uri: &str) -> Result<Value, AppError> {
        if !self.initialized.load(Ordering::SeqCst) {
            return Err(AppError::new("LSP_NOT_INITIALIZED", "LSP 会话未完成 initialize"));
        }
        let diags = self.diags.lock().map_err(|_| AppError::new("LSP_IO", "LSP diags mutex 异常"))?;
        Ok(Value::Array(diags.get(uri).cloned().unwrap_or_default()))
    }

    async fn shutdown(&self) -> Result<Value, AppError> {
        if !self.initialized.load(Ordering::SeqCst) {
            return Ok(Value::Bool(true));
        }
        let res = self.request("shutdown", json!({ "id": 0 })).await;
        let _ = self.notify("exit", json!({}));
        res
    }
}

/// LSP stdio 读取线程：解析响应 → oneshot resolve；通知 → 收 publishDiagnostics。
fn lsp_read_loop(
    stdout: ChildStdout,
    pending: std::sync::Mutex<HashMap<i64, oneshot::Sender<Value>>>,
    diags: std::sync::Mutex<HashMap<String, Vec<Value>>>,
) {
    std::thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        let mut line = String::new();
        loop {
            line.clear();
            let n = match reader.read_line(&mut line) {
                Ok(n) => n,
                Err(_) => break,
            };
            if n == 0 {
                break;
            }
            let t = line.trim();
            if t.is_empty() {
                continue;
            }
            let Ok(v) = serde_json::from_str::<Value>(t) else { continue };
            if let Some(id) = v.get("id").and_then(|x| x.as_i64()) {
                let mut map = pending.lock().map_err(|_| ()).unwrap();
                if let Some(tx) = map.remove(&id) {
                    let _ = tx.send(v.get("result").cloned().unwrap_or(Value::Null));
                }
            } else if let Some(method) = v.get("method").and_then(|x| x.as_str()) {
                if method == "textDocument/publishDiagnostics" {
                    let uri = v.pointer("/params/textDocumentUri").and_then(|x| x.as_str()).map(|s| s.to_string());
                    let diags_list = v.pointer("/params/diagnostics").and_then(|x| x.as_array()).cloned().unwrap_or_default();
                    if let Some(uri) = uri {
                        diags.lock().map_err(|_| ()).unwrap().insert(uri, diags_list);
                    }
                }
            }
        }
    });
}

/// LSP 会话管理器：按项目根持有会话，避免跨项目串号 / 资源泄漏。
pub struct LspSessionManager {
    sessions: std::sync::Mutex<HashMap<String, Arc<LspSession>>>,
}

static LSP_MANAGER: OnceLock<LspSessionManager> = OnceLock::new();

impl LspSessionManager {
    pub fn global() -> &'static Self {
        LSP_MANAGER.get_or_init(|| LspSessionManager { sessions: std::sync::Mutex::new(HashMap::new()) })
    }

    fn norm(root: &str) -> String {
        root.trim().replace('\\', "/").to_string()
    }

    async fn acquire(&self, root: &str) -> Result<Arc<LspSession>, AppError> {
        let key = Self::norm(root);
        let guard = self.sessions.lock().map_err(|_| AppError::new("LSP_IO", "LSP 会话 map 异常"))?;
        let handle = guard.get(&key).cloned().ok_or_else(|| AppError::new("LSP_SESSION_NOT_FOUND", format!("LSP 会话不存在: {root}")))?;
        Ok(handle)
    }

    pub async fn start(&self, root: &str, language: &str, binary: Option<&str>) -> Result<Value, AppError> {
        let key = Self::norm(root);
        {
            let mut map = self.sessions.lock().map_err(|_| AppError::new("LSP_IO", "LSP 会话 map 异常"))?;
            map.remove(&key);
        }
        let session = LspSession::spawn(&key, language, binary)?;
        let handle = Arc::new(session);
        self.sessions.lock().map_err(|_| AppError::new("LSP_IO", "LSP 会话 map 异常"))?.insert(key, handle);
        let h = self.acquire(root).await?;
        let s: &LspSession = &*h;
        let init = s
            .request(
                "initialize",
                json!({
                    "processId": std::process::id(),
                    "rootUri": format!("file://{}", s.root),
                    "capabilities": { "textDocumentSync": 1 },
                }),
            )
            .await?;
        s.initialized.store(true, Ordering::SeqCst);
        {
            let mut caps = s.capabilities.lock().map_err(|_| AppError::new("LSP_IO", "LSP caps mutex 异常"))?;
            *caps = init.clone();
        }
        Ok(init)
    }

    pub async fn stop(&self, root: &str) -> Result<Value, AppError> {
        let key = Self::norm(root);
        let mut map = self.sessions.lock().map_err(|_| AppError::new("LSP_IO", "LSP 会话 map 异常"))?;
        let handle = map.remove(&key).ok_or_else(|| AppError::new("LSP_SESSION_NOT_FOUND", format!("LSP 会话不存在: {root}")))?;
        drop(map);
        let s: &LspSession = &*handle;
        let mut child = s.child.lock().map_err(|_| AppError::new("LSP_IO", "LSP child mutex 异常"))?;
        let _ = child.kill();
        Ok(Value::Bool(true))
    }

    /// LSP Server 二进制可用性探针（不建会话，不留进程）：语言 + 可选自定义二进制 → 可用性。
    pub async fn probe_language(&self, language: &str, binary: Option<&str>) -> Result<Value, AppError> {
        let lang = LspLanguage::from_id(language).ok_or_else(|| AppError::new("LSP_UNSUPPORTED", format!("LSP 暂不支持语言: {language}")))?;
        let bin = binary.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).unwrap_or_else(|| lang.server_binary().unwrap().to_string());
        let available = lang.probe_with(&bin).unwrap_or(false);
        Ok(json!({ "language": language, "available": available, "binary": bin }))
    }

    pub async fn did_open(&self, root: &str, uri: &str, text: &str) -> Result<Value, AppError> {
        let handle = self.acquire(root).await?;
        let s: &LspSession = &*handle;
        s.did_open(uri, text).await
    }

    pub async fn did_change(&self, root: &str, uri: &str, text: &str) -> Result<Value, AppError> {
        let handle = self.acquire(root).await?;
        let s: &LspSession = &*handle;
        s.did_change(uri, text).await
    }

    pub async fn definition(&self, root: &str, uri: &str, line: i32, character: i32) -> Result<Value, AppError> {
        let handle = self.acquire(root).await?;
        let s: &LspSession = &*handle;
        s.definition(uri, line, character).await
    }

    pub async fn references(&self, root: &str, uri: &str, line: i32, character: i32) -> Result<Value, AppError> {
        let handle = self.acquire(root).await?;
        let s: &LspSession = &*handle;
        s.references(uri, line, character).await
    }

    pub async fn hover(&self, root: &str, uri: &str, line: i32, character: i32) -> Result<Value, AppError> {
        let handle = self.acquire(root).await?;
        let s: &LspSession = &*handle;
        s.hover(uri, line, character).await
    }

    pub async fn completion(&self, root: &str, uri: &str, line: i32, character: i32) -> Result<Value, AppError> {
        let handle = self.acquire(root).await?;
        let s: &LspSession = &*handle;
        s.completion(uri, line, character).await
    }

    pub async fn document_symbol(&self, root: &str, uri: &str) -> Result<Value, AppError> {
        let handle = self.acquire(root).await?;
        let s: &LspSession = &*handle;
        s.document_symbol(uri).await
    }

    pub async fn workspace_symbols(&self, root: &str, query: &str) -> Result<Value, AppError> {
        let handle = self.acquire(root).await?;
        let s: &LspSession = &*handle;
        s.workspace_symbols(query).await
    }

    pub async fn diagnostics(&self, root: &str, uri: &str) -> Result<Value, AppError> {
        let handle = self.acquire(root).await?;
        let s: &LspSession = &*handle;
        s.diagnostics(uri).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn probe_missing_binary_reports_unavailable() {
        // 不存在的二进制 → spawn 失败 → probe_with 返回 false（前端可据此降级）
        let lang = LspLanguage::Rust;
        assert!(!lang.probe_with("/definitely/not/a/real/binary-probe").unwrap());
    }

    #[test]
    fn probe_unsupported_language_is_rejected() {
        assert!(LspLanguage::from_id("unknown-lang-xyz").is_none());
    }

    #[test]
    fn parses_go_and_cpp_languages() {
        assert_eq!(LspLanguage::from_id("go"), Some(LspLanguage::Go));
        assert_eq!(LspLanguage::from_id("golang"), Some(LspLanguage::Go));
        assert_eq!(LspLanguage::from_id("cpp"), Some(LspLanguage::Cpp));
        assert_eq!(LspLanguage::from_id("clangd"), Some(LspLanguage::Cpp));
        assert_eq!(LspLanguage::Go.server_binary(), Some("gopls"));
        assert_eq!(LspLanguage::Cpp.server_binary(), Some("clangd"));
    }
}
