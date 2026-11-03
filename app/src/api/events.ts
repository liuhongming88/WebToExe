// Tauri 事件监听封装：后端事件流统一入口。
import { listen } from "@tauri-apps/api/event";

export interface ToolchainProgress {
  id: string;
  stage: string;
  percent?: number;
  message?: string;
  downloadedBytes?: number;
  totalBytes?: number;
}
export interface ToolchainDone {
  id: string;
  ok: boolean;
  state: string;
  error?: string;
}
export interface BuildLog {
  buildId: string;
  stream: "stdout" | "stderr";
  line: string;
  ts: number;
}
export interface BuildProgress {
  buildId: string;
  stage: string;
  message?: string;
}
export interface BuildDone {
  buildId: string;
  ok: boolean;
  outputPath?: string;
  exitCode?: number;
  /** 结构化错误码（如 BUILD_CANCELED / BUILD_TIMEOUT），终态判定以此为准 */
  code?: string;
  error?: string;
  durationMs: number;
  /** 是否按 Win32 GUI 子系统（-mwindows）构建：GUI 程序探针超时视为正常 */
  gui?: boolean;
}
/** 网页注入脚本回传的代码块 */
export interface WebAiCode {
  code: string;
  bytes: number;
  source: string;
  /** 代码是否出现在本轮提示词发送之后（用于忽略页面历史代码） */
  afterPrompt: boolean;
  /** 提问序号：代码属于哪一轮提问（用户手动提问/平台代发都会自增） */
  seq?: number;
  ts: number;
}
/** 网页桥接状态（ready / sent / captured / input-missing 等） */
export interface WebAiStatus {
  stage: string;
  message?: string;
  ts: number;
  /** 当前提问序号（sent 时用于同步主窗口的接受序号） */
  seq?: number;
}
/** 用户手动提问后网页桥接状态 */
export interface WebAiUserPrompt {
  text: string;
  ts: number;
  /** 提问序号 */
  seq?: number;
}
/** 自举打包（npx tauri build）的单行输出 */
export interface PackageLog {
  stream: "info" | "stdout" | "stderr";
  line: string;
  ts: number;
}

/** 返回取消函数 */
export function onToolchainProgress(
  cb: (p: ToolchainProgress) => void,
): Promise<() => void> {
  return listen<ToolchainProgress>("toolchain://progress", (e) => cb(e.payload));
}
export function onToolchainDone(cb: (p: ToolchainDone) => void): Promise<() => void> {
  return listen<ToolchainDone>("toolchain://done", (e) => cb(e.payload));
}
export function onBuildLog(cb: (p: BuildLog) => void): Promise<() => void> {
  return listen<BuildLog>("build://log", (e) => cb(e.payload));
}
export function onBuildProgress(cb: (p: BuildProgress) => void): Promise<() => void> {
  return listen<BuildProgress>("build://progress", (e) => cb(e.payload));
}
export function onBuildDone(cb: (p: BuildDone) => void): Promise<() => void> {
  return listen<BuildDone>("build://done", (e) => cb(e.payload));
}
export function onWebAiCode(cb: (p: WebAiCode) => void): Promise<() => void> {
  return listen<WebAiCode>("web-ai-code", (e) => cb(e.payload));
}
export function onWebAiStatus(cb: (p: WebAiStatus) => void): Promise<() => void> {
  return listen<WebAiStatus>("web-ai-status", (e) => cb(e.payload));
}
export function onWebAiUserPrompt(cb: (p: WebAiUserPrompt) => void): Promise<() => void> {
  return listen<WebAiUserPrompt>("web-ai-user-prompt", (e) => cb(e.payload));
}
/** 副脑 RPA 回复（web-ai-brain-reply） */
export interface WebAiBrainReply {
  ok: boolean;
  text?: string;
  reason?: string;
}
export function onWebAiBrainReply(cb: (p: WebAiBrainReply) => void): Promise<() => void> {
  return listen<WebAiBrainReply>("web-ai-brain-reply", (e) => cb(e.payload));
}
/** 网页精简 DOM（web-ai-dom，自愈用） */
export function onWebAiDom(cb: (p: { dom: string }) => void): Promise<() => void> {
  return listen<{ dom: string }>("web-ai-dom", (e) => cb(e.payload));
}
export function onPackageLog(cb: (p: PackageLog) => void): Promise<() => void> {
  return listen<PackageLog>("package://log", (e) => cb(e.payload));
}
