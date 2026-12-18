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
  /** 终止归因："exit" = g++ 正常退出（退出码可归因）；"cancelled" = 被取消（error 为降级文案，非编译错误） */
  terminalReason?: string;
  /** 审计目录（meta.json / output.log / stderr.log / cmdline.txt 四件套所在路径） */
  auditDir?: string;
}
/** 代码抓取的结构化元数据：只描述来源与完整性，不参与语义路由。 */
export interface WebAiCaptureMetadata {
  language: "cpp" | "python" | "html" | "diff" | "unknown";
  lineCount: number;
  blockCount: number;
  truncated: boolean;
  completenessIssue: string;
  sessionKey: string;
  sourceMessage: string;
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
  /**
   * 原始全量回复文本（含 markdown 标记与全部碎片代码块，未做任何前端截断校验）。
   * 架构级重构：抓取到的一切原样传给后端 refine_web_code 缝合，绝不在前端做半吊子校验。
   */
  raw?: string;
  capture?: WebAiCaptureMetadata;
}
/** 用户手动点击网页代码块「复制」后精准回传的片段（与自动抓取分开，不自动编译） */
export interface WebAiManualCode {
  code: string;
  bytes: number;
  source: string;
  seq?: number;
  ts: number;
}
export function onWebAiManualCode(cb: (p: WebAiManualCode) => void): Promise<() => void> {
  return listen<WebAiManualCode>("web-ai-manual-code", (e) => cb(e.payload));
}
/**
 * 流式中断抢救（web-ai-partial）：网页 AI 生成到一半被中断（网络/后端/刷新），
 * 桥接已把「已生成的部分代码」抢救并补齐结构，作为断点续传锚点回传。
 * 注意：这不是完整程序，绝不用于编译，只用于让下一次生成「从断点续写」。
 */
export interface WebAiPartial {
  code: string;
  bytes: number;
  /** 提问序号：属于哪一轮被中断的生成 */
  seq?: number;
  /** 语言（html / cpp / python），用于续传锚点的代码围栏标签 */
  lang?: string;
  /** 中断原因（no-growth / reply-timeout 等） */
  reason?: string;
  ts: number;
}
export function onWebAiPartial(cb: (p: WebAiPartial) => void): Promise<() => void> {
  return listen<WebAiPartial>("web-ai-partial", (e) => cb(e.payload));
}
/** 网页桥接状态（ready / sent / captured / input-missing 等） */
export interface WebAiStatus {
  stage: string;
  message?: string;
  ts: number;
  /** 当前提问序号（sent 时用于同步主窗口的接受序号） */
  seq?: number;
}
/**
 * 桥接求助：JS 注入被富文本编辑器忽略（千问 Lexical 等），请求平台用
 * OS 级真实粘贴（系统剪贴板 + 真实点击 + Ctrl+V）把文本送进输入框。
 */
export interface WebAiRealPaste {
  text: string;
  /** 输入框中心相对网页视口的 CSS 逻辑坐标；缺省时由前端按右栏布局估算 */
  x?: number;
  y?: number;
  seq?: number;
  ts?: number;
}
/** 用户手动提问后网页桥接状态 */
export interface WebAiUserPrompt {
  text: string;
  ts: number;
  /** 提问序号 */
  seq?: number;
}
/** 自动打回结果：桥接侧注入纠错指令后的回报 */
export interface WebAiReject {
  /** sent=已发送；blocked=输入框有用户内容，未抢占 */
  status: "sent" | "blocked";
  reason?: string;
  ts: number;
  /** 发送后的提问序号 */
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
/** 网页输入框接管：用户手动发送被拦下，等待平台注入协议后统一发送 */
export type WebAiUserSubmit = Pick<WebAiUserPrompt, "text" | "ts">;
export function onWebAiUserSubmit(cb: (p: WebAiUserSubmit) => void): Promise<() => void> {
  return listen<WebAiUserSubmit>("web-ai-user-submit", (e) => cb(e.payload));
}
/**
 * 接管开关真实状态回报（F2：消灭「假成功」）。
 * 桥接每次 setTakeOver 都会回一条，`applied=false` 或 `miss="bridge-not-ready"`
 * 表示宿主 eval 看似成功、实际没落到桥接上，前端据此自动重试。
 */
export interface WebAiTakeover {
  /** 桥接里真实生效的值；未注入时为 null */
  enabled: boolean | null;
  /** 宿主期望的值；boot 自报时为 null */
  expect?: boolean | null;
  /** enabled === expect；未知时为 null */
  applied?: boolean | null;
  /** 失败原因：bridge-not-ready = 页面导航中桥接尚未注入 */
  miss?: string;
  /** 页面加载完成后的自报基线（此时接管必然是关的） */
  boot?: boolean;
  ts?: number;
}
export function onWebAiTakeover(cb: (p: WebAiTakeover) => void): Promise<() => void> {
  return listen<WebAiTakeover>("web-ai-takeover", (e) => cb(e.payload));
}
export function onWebAiRealPaste(cb: (p: WebAiRealPaste) => void): Promise<() => void> {
  return listen<WebAiRealPaste>("web-ai-realpaste", (e) => cb(e.payload));
}
/** 网页弹窗探测：页面内出现/关闭大覆盖弹窗（登录框、对话框、遮罩层等）时通知宿主 */
export interface WebAiModal {
  open: boolean;
  ts?: number;
}
export function onWebAiModal(cb: (p: WebAiModal) => void): Promise<() => void> {
  return listen<WebAiModal>("web-ai-modal", (e) => cb(e.payload));
}
/** 桥接请求：注入完成后立刻用 OS 级真实回车发送（不依赖网页自身的发送回调） */
export interface WebAiRealEnter {
  seq?: number;
  ts?: number;
}
export function onWebAiRealEnter(cb: (p: WebAiRealEnter) => void): Promise<() => void> {
  return listen<WebAiRealEnter>("web-ai-realenter", (e) => cb(e.payload));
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
/** 网页 AI 的完整回复文本（web-ai-reply）：静默判定时回传，聊天模式按 seq 覆盖渲染 */
export interface WebAiReply {
  text: string;
  ts: number;
  /** 提问序号：同一 seq 的后续事件是全文更新（流式续写后重发），不是新消息 */
  seq?: number;
}
export function onWebAiReply(cb: (p: WebAiReply) => void): Promise<() => void> {
  return listen<WebAiReply>("web-ai-reply", (e) => cb(e.payload));
}
/** 自动打回结果（web-ai-reject）：注入了纠错指令 / 因用户正在输入而放弃 */
export function onWebAiReject(cb: (p: WebAiReject) => void): Promise<() => void> {
  return listen<WebAiReject>("web-ai-reject", (e) => cb(e.payload));
}
/** 网页精简 DOM（web-ai-dom，自愈用） */
export function onWebAiDom(cb: (p: { dom: string }) => void): Promise<() => void> {
  return listen<{ dom: string }>("web-ai-dom", (e) => cb(e.payload));
}
export function onPackageLog(cb: (p: PackageLog) => void): Promise<() => void> {
  return listen<PackageLog>("package://log", (e) => cb(e.payload));
}
/** 自举进化：沙箱编译/测试/打包的单行流式日志（evolve://log） */
export function onEvolveLog(cb: (p: { stage: string; stream: string; line: string }) => void): Promise<() => void> {
  return listen<{ stage: string; stream: string; line: string }>("evolve://log", (e) => cb(e.payload));
}
/** 自举进化：补丁包就绪，请求人类最高级别授权（evolve://approval） */
export function onEvolveApproval(cb: (p: { session: unknown; message: string }) => void): Promise<() => void> {
  return listen<{ session: unknown; message: string }>("evolve://approval", (e) => cb(e.payload));
}
/** 🚀 开发者模式：外脑网关 SSE 增量（stream: true 时逐 token 回传） */
export interface DevStreamDelta {
  text: string;
  /** true = 写文件工具的参数正文（代码本体），终端按代码原样铺开，不过滤协议围栏 */
  code?: boolean;
}
export function onDevStream(cb: (p: DevStreamDelta) => void): Promise<() => void> {
  return listen<DevStreamDelta>("dev-stream", (e) => cb(e.payload));
}
/** 自动降级：主通道连接失败，后端已开始切换备用通道（前端打印黄字 WARN） */
export interface DevFallback {
  /** 备用通道说明，如「备用 API 通道」/「内置免费池」 */
  label?: string;
  /** 主通道失败的错误码（如 BRAIN_HTTP_ERROR / BRAIN_UNAVAILABLE） */
  code?: string;
  /** 真实失败原因（如 HTTP 402 余额不足 / 模型不存在） */
  reason?: string;
}
export function onDevFallback(cb: (p: DevFallback) => void): Promise<() => void> {
  return listen<DevFallback>("dev-fallback", (e) => cb(e.payload));
}
/** 流式容错提示：断流后已提取前段代码 / 正在自动重试（前端打印黄字 WARN） */
export interface DevWarn {
  text: string;
}
export function onDevWarn(cb: (p: DevWarn) => void): Promise<() => void> {
  return listen<DevWarn>("dev-warn", (e) => cb(e.payload));
}
/** 用户级主动执行：定时任务/webhook 到点（agent-schedule:fire）——前端调总控派发 + 主动推送 */
export interface AgentScheduleFire {
  /** 本次执行唯一 ID：回执 scheduleNote 时带上，用于从待执行队列确认移除 */
  runId?: string;
  id: string;
  name: string;
  prompt: string;
  target: string;
  /** 执行方式：prompt（模型回合）/ tool（直调工具） */
  runType: string;
  toolName: string;
  toolInput: string;
  /** 是否为「离线期间错过、启动后补跑」的触发 */
  missed?: boolean;
  /** 补跑时的离线时长（秒；正常到点为 0） */
  gapSecs?: number;
  /**
   * 是否为「待执行队列补发」的重放（前端本地标记，后端不下发）：
   * 上次可能已执行但没来得及回执，at-least-once 会再送一次。
   */
  replay?: boolean;
}
export function onAgentScheduleFire(cb: (p: AgentScheduleFire) => void): Promise<() => void> {
  return listen<AgentScheduleFire>("agent-schedule:fire", (e) => cb(e.payload));
}
/** adb install 实时输出（adb://install-log）：按 \r / \n 分段推送，进度百分比也逐段刷新 */
export interface AdbInstallLog {
  stream: "stdout" | "stderr";
  line: string;
}
export function onAdbInstallLog(cb: (p: AdbInstallLog) => void): Promise<() => void> {
  return listen<AdbInstallLog>("adb://install-log", (e) => cb(e.payload));
}
/** 一键发布进度（publish://log）：创建 Release → 上传附件 → 完成 */
export interface PublishLog {
  line: string;
}
export function onPublishLog(cb: (p: PublishLog) => void): Promise<() => void> {
  return listen<PublishLog>("publish://log", (e) => cb(e.payload));
}

/** 环境自治部署：构建检测到缺失依赖/大模型时后端发出的通知（missing_env_detected） */
export interface MissingEnvDetected {
  /** 库名 / 模型名，如 opencv / whisper.cpp / ffmpeg */
  libName: string;
  /** 预估大小（MB），未知时为 undefined */
  sizeMB?: number;
  /** 下载来源说明（官网 / GitHub Release 直链描述），未知时为 undefined */
  source?: string;
  /** 来源 URL（供「去官网」跳转），未知时为 undefined */
  sourceUrl?: string;
  /** 资源类别：lib=普通编译库；model=大模型（Whisper 等，需提供本地导入入口） */
  kind?: "lib" | "model";
  /** 附加说明（缺失原因、降级后果等） */
  message?: string;
  /** 是否允许「强制降级」（无该依赖也能构建），默认 true */
  degradable?: boolean;
  /** 构建 ID（若有，降级/取消时可回传） */
  buildId?: string;
}
export function onMissingEnvDetected(cb: (p: MissingEnvDetected) => void): Promise<() => void> {
  return listen<MissingEnvDetected>("missing_env_detected", (e) => cb(e.payload));
}

/** 环境自治部署：授权下载后的实时进度（env://install-progress） */
export interface EnvInstallProgress {
  libName: string;
  /** 0-100；未知时用 downloadedBytes/totalBytes 推算 */
  percent?: number;
  downloadedBytes?: number;
  totalBytes?: number;
  /** 阶段文案（下载中 / 校验 / 解压 / 部署 / 完成） */
  stage?: string;
  message?: string;
  /** 是否失败（ok=false 时用 message 显示原因） */
  failed?: boolean;
}
export function onEnvInstallProgress(cb: (p: EnvInstallProgress) => void): Promise<() => void> {
  return listen<EnvInstallProgress>("env://install-progress", (e) => cb(e.payload));
}

/**
 * 主脑推理中途提问（orchestrator://ask_user）· 契约（与后端 resolve_ask_user 成对）：
 * 后端把 ask_user 动作从主脑协议下沉为「双向对话工具」，推理中途停下来问用户，
 * 前端用 ClarifyModal（泛化版 Grill-Me）渲染 question/options，选定后回传 resolve_ask_user。
 * options 可空 = 纯自由文本提问；dims 可空 = 不展示分维置信度。
 */
export interface AskUserOption {
  /** 选项稳定 key（console/gui/... 或后端自定义） */
  key: string;
  title: string;
  desc?: string;
  /** 点选后回传给主脑的显式短语（用户选它即代表这句意图） */
  phrase: string;
}
export interface AskUserDim {
  label: string;
  val: number;
}
export interface AskUserPayload {
  /** 本次提问 id：回传 resolve_ask_user 时原样带出，供后端恢复对应循环 */
  id: string;
  question: string;
  options?: AskUserOption[];
  dims?: AskUserDim[];
}
export function onAskUser(cb: (p: AskUserPayload) => void): Promise<() => void> {
  return listen<AskUserPayload>("orchestrator://ask_user", (e) => cb(e.payload));
}
