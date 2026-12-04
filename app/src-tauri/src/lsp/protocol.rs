//! LSP JSON-RPC 协议层（纯函数 + serde 类型）：
//! - JSON-RPC 2.0 消息构造 / 解析（request / notification / response / error）；
//! - LSP 位置换算（0-based 行号 + UTF-16 character 偏移）；
//! - 全部为纯函数，便于单测，不依赖进程 / IPC。
//!
//! 背景：任务交接「LSP 语义智能」—— 前端 LSP Client → Tauri IPC Bridge → LSP Server。
//! 这里先把跨层共享的协议核心搭好，会话级生命周期（spawn / didOpen / didChange / 请求）
//! 放在 `crate::lsp` 的会话管理器中。

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// JSON-RPC 2.0 请求 / 通知（notification 无 id）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JsonRpcRequest {
    pub jsonrpc: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<i64>,
    pub method: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub params: Option<Value>,
}

impl JsonRpcRequest {
    pub fn new(id: i64, method: impl Into<String>, params: Value) -> Self {
        Self {
            jsonrpc: "2.0".to_string(),
            id: Some(id),
            method: method.into(),
            params: Some(params),
        }
    }

    /// LSP 通知（没有 id）：例如 `textDocument/didOpen`、`textDocument/publishDiagnostics`。
    pub fn notification(method: impl Into<String>, params: Value) -> Self {
        Self {
            jsonrpc: "2.0".to_string(),
            id: None,
            method: method.into(),
            params: Some(params),
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct JsonRpcError {
    pub code: i64,
    #[serde(default)]
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JsonRpcResponse {
    pub jsonrpc: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<JsonRpcError>,
}

/// 编码为单行 JSON（LSP stdio 端约定一行一个 message）。
pub fn encode_message(msg: &JsonRpcRequest) -> String {
    serde_json::to_string(msg).unwrap_or_else(|_| r#"{"jsonrpc":"2.0","error":{"code":-32700,"message":"encode failed"}}"#.to_string())
}

/// 解码一行 JSON 为响应；非响应 / 解析失败返回 None。
pub fn decode_response(line: &str) -> Option<JsonRpcResponse> {
    serde_json::from_str(line).ok()
}

/// LSP 位置：0-based 行号 + UTF-16 code unit 偏移（character）。
pub fn to_lsp_position(line: i32, character: i32) -> (i32, i32) {
    (line.max(0), character.max(0))
}

/// 把字符序号换算成 UTF-16 code unit 序号（BMP 以上双码位字符按 2 计）。
pub fn utf16_of_chars(text: &str, char_idx: usize) -> usize {
    text.chars()
        .take(char_idx)
        .map(|c| if (c as u32) > 0xFFFF { 2 } else { 1 })
        .sum()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn request_roundtrip() {
        let msg = JsonRpcRequest::new(7, "textDocument/definition", json!({}));
        let line = encode_message(&msg);
        let v: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(v["jsonrpc"], "2.0");
        assert_eq!(v["id"], 7);
        assert_eq!(v["method"], "textDocument/definition");
        assert!(v.get("params").is_some());

        let resp: JsonRpcResponse = serde_json::from_str(&line).unwrap();
        assert_eq!(resp.id, Some(7));
        assert!(resp.error.is_none());
        assert!(resp.result.is_none());
    }

    #[test]
    fn notification_has_no_id() {
        let msg = JsonRpcRequest::notification("textDocument/didOpen", json!({}));
        let v = serde_json::from_str::<JsonRpcRequest>(&encode_message(&msg)).unwrap();
        assert!(v.id.is_none());
        assert_eq!(v.method, "textDocument/didOpen");
    }

    #[test]
    fn error_response_parses() {
        let line = r#"{"jsonrpc":"2.0","id":3,"error":{"code":-32601,"message":"Method not found"}}"#;
        let resp: JsonRpcResponse = serde_json::from_str(line).unwrap();
        let err = resp.error.expect("error should exist");
        assert_eq!(err.code, -32601);
        assert_eq!(err.message, "Method not found");
        assert!(resp.result.is_none());
    }

    #[test]
    fn position_helpers() {
        assert_eq!(to_lsp_position(0, 0), (0, 0));
        assert_eq!(to_lsp_position(-2, -1), (0, 0));
        assert_eq!(utf16_of_chars("héllo", 2), 2); // é 是 BMP 单宽字符
        assert_eq!(utf16_of_chars("a𝄞b", 2), 3); // 𝄞 是 surrogate pair → 双码位
    }
}
