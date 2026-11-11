// linter-win32 · Win32 圆角窗口 Linter（官方示例插件）
//
// 【安全红线】本插件**绝不调用任何系统命令**（无 child_process.spawn / exec），
//   只做纯数据交互：对传入的 C++ 代码做文本扫描，返回结构化诊断。
//   遵守 docs/plugin-contract.md §4：JSON-RPC 2.0 over stdio（NDJSON 单行帧）。
//
// 方法：
//   - lint   → 扫描 params.code（C++ 源码），若缺少 CreateRoundRectRgn 则返回错误诊断
//
// 返回（契约 §3.2 result 透传）：
//   { ok, diagnostics: [{ severity, message, line, column, code }], summary }
//
// 宿主/主脑消费：severity="error" 时平台应识别为 lint 报错（如「圆角窗口需调用
//   CreateRoundRectRgn，否则 WM_PAINT 里 SetWindowRgn 会失败」）。
import readline from "readline";

const rl = readline.createInterface({ input: process.stdin, terminal: false });
const send = (o) => process.stdout.write(JSON.stringify(o) + "\n");

// 计算某字符串在文本中的行号 / 列号（1-based）
function locate(text, index) {
  let line = 1;
  let col = 1;
  for (let i = 0; i < index; i++) {
    if (text[i] === "\n") {
      line++;
      col = 1;
    } else {
      col++;
    }
  }
  return { line, column: col };
}

// 检查 C++ 代码是否包含 CreateRoundRectRgn。
// 命中「窗口圆角相关」线索但缺调用时，报 error（圆角窗口必备）。
function lintCpp(text) {
  const diagnostics = [];

  const hasCreate = /CreateRoundRectRgn\s*\(/i.test(text);
  // 圆角窗口线索：WM_PAINT / SetWindowRgn / CreateWindowEx / WS_POPUP 等常见于自绘窗口
  const wantsRound = /WM_PAINT|SetWindowRgn|CreateWindowExW?\s*\(|RegisterClassExW?\s*\(|CreateWindowEx/i.test(text);

  if (!hasCreate && wantsRound) {
    const pos = locate(text, 0);
    diagnostics.push({
      severity: "error",
      message:
        "C++ 窗口代码缺少 CreateRoundRectRgn：圆角自绘窗口需用 CreateRoundRectRgn 创建圆角区域并配合 SetWindowRgn 应用，否则窗口仍是直角。",
      line: pos.line,
      column: pos.column,
      code: "missing-create-round-rect-rgn",
    });
  } else if (!hasCreate) {
    // 完全无关的代码，不做过度告警（无线索不误报）
    // 仅当调用者显式 requireRound 才报，否则视为通过
    if (text.includes("// @require-round")) {
      diagnostics.push({
        severity: "error",
        message: "缺少 CreateRoundRectRgn（代码标记了 @require-round 但未实现圆角）",
        line: 1,
        column: 1,
        code: "missing-create-round-rect-rgn",
      });
    }
  }

  return diagnostics;
}

rl.on("line", async (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method, params } = msg || {};

  if (method === "handshake") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        contractVersion: "0.1.0",
        runtime: "node",
        methods: ["lint"],
      },
    });
    return;
  }

  if (method === "lint") {
    const code = typeof params?.code === "string" ? params.code : "";
    const diagnostics = lintCpp(code);
    const errors = diagnostics.filter((d) => d.severity === "error").length;
    const warnings = diagnostics.filter((d) => d.severity === "warning").length;
    send({
      jsonrpc: "2.0",
      id,
      result: {
        ok: errors === 0,
        diagnostics,
        scanned: code.length,
        summary: { total: diagnostics.length, errors, warnings },
      },
    });
    return;
  }

  send({ jsonrpc: "2.0", id, error: { code: -32601, message: `未知方法：${method}` } });
});

process.stdin.resume();
