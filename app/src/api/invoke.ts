// Tauri invoke 封装：所有后端 IPC 调用统一走这里。
import { invoke } from "@tauri-apps/api/core";

export interface AppErrorPayload {
  code: string;
  message: string;
  detail?: string;
}

/** MCP Hub 工具信息（mcp_hub.rs / McpToolInfo） */
export interface McpToolInfo {
  name: string;
  description: string;
  inputSchema?: Record<string, unknown> | null;
  serverId: string;
  serverName: string;
}

/** 托盘挂机状态机快照（后端 tray_idle.rs / TraySnapshot） */
export interface TraySnapshot {
  phase: "idle" | "queued" | "running";
  queued: number;
  running: number;
  label: string | null;
  finished: number;
}

export function errMsg(e: unknown): string {
  const x = e as AppErrorPayload;
  if (x && x.message) return x.message;
  return String(e);
}

/** Tauri JS bridge 是否已就绪（dev 模式 HMR / 首帧加载期间可能未注入） */
export function isTauriReady(): boolean {
  try {
    // Tauri v2 在 window 上挂 __TAURI_INTERNALS__（dev 模式首帧前可能不存在）
    const w = window as unknown as Record<string, unknown>;
    return typeof w.__TAURI_INTERNALS__ !== "undefined";
  } catch {
    return false;
  }
}

/** 安全版 invoke：Tauri 未就绪时返回 null 而不是抛出 "Cannot read properties of undefined"。
 *  只有首帧/热重载期间需要它，正常流程仍然直接用强类型的 `invoke()`。 */
export async function invokeSafe<T>(cmd: string, args?: Record<string, unknown>): Promise<T | null> {
  if (!isTauriReady()) return null;
  try {
    return await invoke<T>(cmd, args ?? {});
  } catch {
    return null;
  }
}

/** 网页站点元信息（来自 src-tauri/resources/adapters.json） */
export interface WebSiteInfo {
  id: string;
  name: string;
  category: string;
  description: string;
  /** 站点强项：语音交互 / 快速响应 / 代码纯逻辑 等 */
  strengths: string[];
  /** 语音首选站点（豆包）：切换模型弹窗与工作台会加专属标签 */
  voicePreferred: boolean;
  url: string;
  hosts: string[];
  /** 网页加载就绪等待超时（毫秒）：千问等慢站点首次启动需要更长时间 */
  readyTimeoutMs: number;
  /** 发送提示词后等待「已发送」确认的超时（毫秒）：滑块验证场景需要更长等待 */
  sendTimeoutMs: number;
  /** 是否为用户自定义站点（可删除） */
  isCustom?: boolean;
}

export interface WebSitesPayload {
  defaultSite: string;
  sites: WebSiteInfo[];
}

/** 第三方扩展环境（OpenCV / FFmpeg）引导条目 */
export interface ExtEnvInfo {
  id: string;
  name: string;
  hint: string;
  url: string;
  urlLabel: string;
  configured: boolean;
  root?: string;
}

/** API 兜底生成配置：网页路由全部失败时用该接口直接生成代码 */
export interface ApiFallbackConfig {
  enabled: boolean;
  baseUrl: string;
  model: string;
  /** 云端网关的 Bearer Key；本地免 Key 服务留空 */
  apiKey: string;
  timeoutMs: number;
  /** 上游协议：openai（默认）/ anthropic（原生 Messages API） */
  apiKind?: "openai" | "anthropic";
}

/** 多智体辩论：编译失败时先请审查员给建议，再把建议 + 报错回传主脑 */
export interface DebateConfig {
  enabled: boolean;
  /** 审查员模型名（走同一个网关）；留空 = 用主模型 */
  reviewerModel: string;
  /** 最多辩论轮数（1~3） */
  maxRounds: number;
}

/** 一个 OpenAI / Anthropic 兼容网关配置（providers.json 数组中的一项） */
export interface Provider {
  id: string;
  name: string;
  baseUrl: string;
  /** 云端网关的 Bearer Key；本地免 Key 服务留空 */
  apiKey: string;
  model: string;
  /** 上游协议：openai（默认）/ anthropic（原生 Messages API，自动转换并改用 x-api-key） */
  apiKind?: "openai" | "anthropic";
}

/** 模型列表拉取结果：ok=false 时仅作为提示，仍允许手动填写模型名 */
export interface GatewayModels {
  ok: boolean;
  models: string[];
  message: string;
  /** 实际请求的 /models 地址，便于排查 */
  endpoint: string;
}

/** 副大脑（本地 OpenAI 兼容网关）配置 */
export interface BrainConfig {
  enabled: boolean;
  /** 副脑引擎：rpa（默认，走右侧网页 AI）/ api（OpenAI 兼容网关） */
  engine: "rpa" | "api";
  baseUrl: string;
  model: string;
  /** 云端网关的 Bearer Key；本地 Ollama 等免 Key 服务留空 */
  apiKey: string;
  /** 交叉审查：主模型生成后先交给备选模型审查，再本地编译 */
  crossReview: boolean;
  timeoutMs: number;
  /** 网页路由全部失败时的 API 兜底生成 */
  apiFallback: ApiFallbackConfig;
  /** 多智体辩论（编译失败时引入审查员） */
  debate: DebateConfig;
  /** 多供应商网关（持久化在 providers.json） */
  providers: Provider[];
  /** 当前激活的 Provider id */
  activeProviderId: string;
  /** API 手动配置模式：勾选后（除网页 AI 外）大脑/副脑全部直连所选 API 平台，绕过本地 8787 网关 */
  manualApiMode?: boolean;
  /** 当前激活 Provider 的上游协议 */
  apiKind?: "openai" | "anthropic";
}

/** 审查员回传结果：usedBrain=false 时前端降级为普通重试 */
export interface ReviewResult {
  advice: string;
  usedBrain: boolean;
  reviewer: string;
  note?: string;
  /** V9.0 token 计量：本轮审查消耗 token 总数（上游不给 usage → 0） */
  tokens: number;
}

/** 构建产物（dist/*.exe） */
export interface Artifact {
  name: string;
  path: string;
  bytes: number;
  /** 修改时间（毫秒时间戳） */
  modifiedMs: number;
  /** 产物所属的项目根（跨项目产物列表用；单项目查询时不填） */
  root?: string;
  /** 构建模式（kid/pro/dev）：由构建时写下的 <产物>.wte-meta.json 侧车回传，产物列表据此渲染专属 Logo */
  mode?: string;
  /** 中文展示名（侧车 title）：物理文件叫 snake.exe，列表显示「贪吃蛇」；缺省回退 name */
  displayName?: string;
}

/** 本地文件预览结果（图片 → data URL；文本/代码 → 只读内容） */
export interface LocalFilePreview {
  name: string;
  path: string;
  /** image=可内联放大；text=只读面板；other=交给系统默认程序 */
  kind: "image" | "text" | "other";
  ext: string;
  bytes: number;
  text?: string | null;
  dataUrl?: string | null;
  /** 文本是否因超过上限被截断 */
  truncated: boolean;
}

/** 自举打包结果 */
export interface PackageResult {
  ok: boolean;
  root: string;
  installer?: string | null;
  tail: string;
}

/** API 兜底生成结果 */
export interface ApiGenerateResult {
  ok: boolean;
  code: string;
  model: string;
  /** code=检测到代码块；chat=纯文字回复（分析/说明，不落盘不编译） */
  kind?: "code" | "chat";
  /** kind=chat 时的完整文字回复 */
  text?: string;
  note?: string;
}

/** P1 函数调用：模型返回的一个工具调用（arguments 是 JSON 字符串） */
export interface ToolCallResult {
  id: string;
  name: string;
  arguments: string;
}

/** Draft & Refine：网页碎片代码缝合结果（refined=false 表示代码已完整未调 API） */
export interface RefineResult {
  ok: boolean;
  code: string;
  model: string;
  refined: boolean;
  note?: string;
}

/** P1 带工具的副脑对话结果 */
export interface ToolChatResult {
  ok: boolean;
  content: string;
  tool_calls: ToolCallResult[];
  model: string;
  note?: string;
}

/** 远程仓库页面文本抓取结果（开发者模式上下文注入用） */
export interface FetchUrlResult {
  ok: boolean;
  /** 抓取并去标签后的可读文本（成功时非空） */
  text: string;
  /** 失败原因（ok=false 时） */
  error?: string | null;
}

// ---------------------------------------------------------------------------
// 🎁 Token 福利聚合（V8.0 用户增长）—— 后端 commands/welfare.rs 为唯一数据源
// ---------------------------------------------------------------------------

/** 一条福利活动（前端一张卡牌） */
export interface WelfareCampaignDto {
  id: string;
  platform: string;
  emoji: string;
  quota: string;
  claimUrl: string;
  deadline: string;
  desc: string;
  tags: string[];
  /** 分步领取指引（代领照着走） */
  guide?: string[];
  probeUrl?: string;
  probeKeywords?: string[];
}

/** 活动核实状态：在线 / 已结束 / 未识别（SPA 空壳或拦截）/ 不可达 */
export type WelfareProbeStatus = "live" | "ended" | "unknown" | "unreachable";

/** 单条核实结果 */
export interface WelfareProbeDto {
  id: string;
  status: WelfareProbeStatus;
  http: number;
  title: string;
  latencyMs: number;
  /** 命中的判定词（空=未命中） */
  matched: string;
  deadline?: string | null;
  error?: string | null;
}

/** welfare_load 返回：活动列表 + 领取状态 + 落盘路径 */
export interface WelfareLoadDto {
  campaigns: WelfareCampaignDto[];
  claimed: Record<string, string>;
  streak: number;
  lastClaimDate: string;
  lastSync: number;
  /** 上次 Token 雷达扫描时间（毫秒；0=从未） */
  lastRadar: number;
  storePath: string;
  fresh: boolean;
}

/** welfare_sync 返回：全量核实汇总 */
export interface WelfareSyncDto {
  checked: number;
  live: number;
  ended: number;
  unknown: number;
  unreachable: number;
  results: WelfareProbeDto[];
  campaigns: WelfareCampaignDto[];
  lastSync: number;
  elapsedMs: number;
}

/** Token 雷达提取的单条福利（本地 LLM 从厂商官方页结构化提取） */
export interface RadarItemDto {
  platform: string;
  freeQuota: string;
  condition: string;
  activityLink: string;
  deadline?: string;
  sourceUrl?: string;
}

/** 单个源的雷达扫描结果 */
export interface RadarSourceResultDto {
  id: string;
  url: string;
  ok: boolean;
  /** 实际走到的降级层级：regex（Tier2）/ llm（Tier3）/ skipped（静默放弃） */
  stage: string;
  /** 抓取超时（>5s）= true */
  timeout: boolean;
  /** LLM 输出但校验被丢弃的条数 */
  filtered: number;
  bodyChars: number;
  items: number;
  latencyMs: number;
  error?: string | null;
}

/** welfare_radar 返回：Token 雷达扫描（抓厂商官方页 → 本地 LLM 提取 JSON → 渲染卡牌） */
export interface WelfareRadarDto {
  ok: boolean;
  rateLimited: boolean;
  retryAfterSecs: number;
  /** 成功获取 X 条新福利（Tier2 正则命中 + Tier3 LLM 校验通过） */
  fetched: number;
  /** 已过滤 Y 条无效数据（LLM 校验丢弃 + 正则未命中静默） */
  filtered: number;
  /** 任一源抓取超时（>5s）= true → 前端提示「网络超时，已使用本地数据」 */
  timeout: boolean;
  items: RadarItemDto[];
  sources: RadarSourceResultDto[];
  campaigns: WelfareCampaignDto[];
  lastRadar: number;
  elapsedMs: number;
}

/** V9.0 免费算力巡航引擎 · 事件（冷却/切换/搜寻/领取/全灭/复探） */
export interface CruiseEventDto {
  ts: number;
  kind: string;
  node: string;
  detail: string;
}
/** V9.0 巡航每日统计账本（跨天自动清零） */
export interface CruiseStatsDto {
  date: string;
  pools_found: number;
  pools_verified: number;
  quota_claimed_yuan: number;
  switchovers: number;
  coolings: number;
  claims_attempted: number;
  claims_succeeded: number;
  last_scan_at: string;
}
/** V9.0 巡航引擎实时状态 */
export interface CruiseStatusDto {
  engine_online: boolean;
  stats?: CruiseStatsDto;
  healthy: number;
  degraded: number;
  total: number;
  discovered: number;
  discovered_total: number;
  seconds_since_last_scan: number;
  scan_allowed: boolean;
  events: CruiseEventDto[];
}

/** prompts.chat 提示词单条命中（V8.0 生态王牌） */
export interface PromptHit {
  id: string;
  slug: string;
  title: string;
  description?: string | null;
  type: string;
  author: string;
  category?: string | null;
  tags: string[];
  votes: number;
  contentPreview?: string | null;
  link?: string | null;
}

/** prompts.chat 提示词搜索结果（MCP 远程端点，ok=false 时 error 可读） */
export interface PromptSearchResult {
  ok: boolean;
  query: string;
  count: number;
  prompts: PromptHit[];
  nextCursor?: string | null;
  error?: string | null;
  elapsedMs: number;
}

/** prompts.chat 单条提示词全文（「一键存为技能」用；ok=false 时降级到 contentPreview） */
export interface PromptGetResult {
  ok: boolean;
  content: string;
  error?: string | null;
}

/** Scrapling 兜底引擎返回的单个代码块（code 模式） */
export interface ScraplingBlock {
  lang: string;
  code: string;
}

/** Scrapling 兜底抓取结果（Rust fetch_via_scrapling 统一载荷） */
export interface ScraplingFetchResult {
  ok: boolean;
  /** 实际内容形态：markdown / text / code / html / error */
  content_type: string;
  /** markdown/text/html 模式的主内容文本；code 模式为空 */
  text: string;
  /** code 模式的代码块列表 */
  blocks: ScraplingBlock[];
  title?: string | null;
  /** 实际使用的抓取器：stealth / http */
  fetcher_used?: string | null;
  error?: string | null;
}

/** Scrapling 兜底引擎 /health 探测结果（设置页连通性指示灯） */
export interface ScraplingHealth {
  reachable: boolean;
  version?: string | null;
  http_ready?: boolean | null;
  stealth_ready?: boolean | null;
  error?: string | null;
}

/** WTE 引擎 内置无头浏览器抓取结果（Rust wte_fetch 载荷，camelCase 对齐 serde） */
export interface WteFetchResult {
  ok: boolean;
  /** wte_hunter=真引擎（V8 渲染 + 指纹伪装）；builtin-http=二进制缺失后的降级抓取 */
  engine: string;
  url: string;
  /** 网页标题（html 取 <title>，markdown/text 取首个标题行） */
  title: string;
  /** 抓取正文（markdown 默认；已按 256KB 截断） */
  output: string;
  format: string;
  status: number | null;
  elapsedMs: number;
  truncated: boolean;
  /** 降级原因：engine=builtin-http 时必填，主脑据此判断是否拿到 JS 渲染结果 */
  degradedReason: string | null;
  stderrTail: string | null;
}

/** M2 语法预检门禁结果（g++ -fsyntax-only 逐文件快检） */
export interface SyntaxFileReport {
  /** 相对 root 的正斜杠路径，如 src/main.cpp */
  file: string;
  ok: boolean;
  /** stderr 中含 error: 的原始行（带行号），每文件最多 30 行 */
  errors: string[];
}
export interface SyntaxReport {
  ok: boolean;
  files: SyntaxFileReport[];
  duration_ms: number;
  /** 实际检查的文件数；0 = 工具链不可用/无源码，门禁未跑（放行） */
  checked: number;
}

/** M3-1 yield：一次增量拉取的输出片（stream=stdout/stderr，line=单行） */
export interface BuildOutputLine {
  stream: string;
  line: string;
}
/** M3-1 yield：getBuildOutput 的返回（nextOffset 供下次传回，alive=false 表示构建已结束） */
export interface BuildOutputSlice {
  lines: BuildOutputLine[];
  nextOffset: number;
  alive: boolean;
}

/** 项目历史源码（用于增量开发时注入上下文） */
export interface SourceFileInfo {
  path: string;
  code: string;
  bytes: number;
}

export interface SourceBundle {
  files: SourceFileInfo[];
  totalBytes: number;
  /** 源码总量超过 512 KB，已按文件顺序截断 */
  truncated: boolean;
}

/** 项目目录体检结果：选完目录就知道它是不是真的「项目源码目录」 */
export interface RootProbe {
  exists: boolean;
  sourceFiles: number;
  topEntries: number;
  preview: string[];
  looksLikeInstallDir: boolean;
  /** 空 = 正常；非空 = 选错目录的具体原因 */
  reason: string;
}

/** history.json 中的快照元信息 */
export interface HistoryMeta {
  id: string;
  label: string;
  ts: number;
  root: string;
  totalBytes: number;
  fileCount: number;
}

/** 含完整源码的历史快照 */
export interface HistoryEntry extends HistoryMeta {
  files: Array<{ path: string; code: string }>;
}

/** 本地存储占用（cache / toolchains 两个目录的实际大小） */
export interface StorageUsage {
  root: string;
  cacheBytes: number;
  toolchainBytes: number;
}

/** 模型排名条目（与自动路由同一套评分规则） */
export interface ModelRankEntry {
  id: string;
  name: string;
  rating: number;
  winRate: number;
  avgLatencyMs: number;
  score: number;
}

/** 连通性测试结果 */
export interface BrainConnection {
  ok: boolean;
  latencyMs: number;
  message: string;
}

/** 单个模型的战绩（文件 model_stats.json 使用 snake_case） */
export interface ModelStat {
  compile_success_count: number;
  compile_fail_count: number;
  fixed_count: number;
  probe_fail_count: number;
  timeout_count: number;
  avg_latency_ms: number;
  latency_samples: number;
  score: number;
  updated_at: number;
}

export interface ModelStats {
  models: Record<string, ModelStat>;
}

/** 联邦问题报告（后端 reports.rs Report；字段 snake_case，含脱敏后的 signature） */
export interface FederationReport {
  schema: string;
  fingerprint: string;
  reported_at: string;
  platform: string;
  app_version: string;
  os_build: string;
  stage: string;
  error_class: string;
  signature: string;
  detail?: string;
  machine: string;
}

/** 联邦上报状态（不返回 token） */
export interface FederationStatus {
  /** 本地待发送报告条数 */
  pending: number;
  /** report_config.json 总开关 */
  enabled: boolean;
  /** enabled + owner/repo/token 齐备，才允许真正上行 */
  configured: boolean;
  /** 收集仓库 owner/repo（未配置为空串） */
  repo: string;
}

/** 最近项目（工作区记忆，%APPDATA%/WebToExeLhm/workspace.json，新→旧最多 10 条） */
export interface RecentProject {
  path: string;
  /** 最后使用的技能名（决定 C++/Python 流水线） */
  skill: string;
  /** 最后打开时间（epoch 毫秒） */
  ts: number;
  /** 最后状态备注（如「构建成功 · main.exe」） */
  note: string;
}

/** 报错清洗结果：usedBrain=false 表示走了本地正则兜底 */
export interface SquashResult {
  text: string;
  usedBrain: boolean;
  note?: string;
}

/** 任务路由结果：target 为站点 id（如 deepseek / kimi） */
export interface RouteResult {
  target: string;
  prompt: string;
  usedBrain: boolean;
  note?: string;
  /** 得分顺延的备选站点（首选失败/10 秒无响应时降级使用） */
  alternatives: string[];
  rating: number;
  winRate: number;
  avgLatencyMs: number;
}

/** 第三层：副脑意图路由结果（source = brain 副脑判断 | local 本地关键词兜底） */
export interface IntentResult {
  ok: boolean;
  /** brain = 副脑判断；local = 本地关键词兜底；free-pool = 免 Key 免费池兜底（方案①） */
  source: "brain" | "local" | "free-pool";
  /** code = 写程序；chat = 纯文字回复；analyze = 检查现有代码 */
  intent_type: "code" | "chat" | "analyze" | "research";
  /** cpp | html | python | ""（仅 code 时有意义） */
  language: "cpp" | "html" | "python" | "";
  /** console | gui | web | mobile | dashboard | ""（细分交付形态） */
  ui_type: "console" | "gui" | "web" | "mobile" | "dashboard" | "";
  /** WHAT 功能域语义：game|tool|data|network|vision|audio|""（副脑先判「做什么」，再推技术栈） */
  domain: "game" | "tool" | "data" | "network" | "vision" | "audio" | "";
  /** 置信度 0-100：<70 触发需求澄清弹窗（Grill-Me），不直接发主脑 */
  confidence: number;
  note?: string;
}

/** Project RAG：单文件结构分析（路径 + 签名） */
export interface AnalyzedFile {
  path: string;
  bytes: number;
  signatures: string[];
}

export interface AnalyzeResult {
  files: AnalyzedFile[];
  totalBytes: number;
}

/** 崩溃来源（平台内核 / 插件 / MCP / 目标程序） */
export type CrashSource = "kernel" | "plugin" | "mcp" | "target";
/** 结构化崩溃报告：crash://detected 事件载荷；reportCrash 入参（省略 ts） */
export interface CrashReport {
  source: CrashSource;
  subject: string;
  exitCode: number | null;
  stderrTail: string;
  context: string;
  ts?: number;
}

/** 技能元信息（skills/ 目录下的散装 .md 或技能包目录 <id>/） */
/** 技能包内可读资料条目（多文件技能包的 references/ 等，按需加载） */
export interface SkillAsset {
  /** 包内相对路径，如 references/harmonyos.md */
  path: string;
  bytes: number;
}

export interface SkillMeta {
  name: string;
  title: string;
  bytes: number;
  /** 目标语言：python / cpp（决定写入文件名与构建流水线） */
  language: string;
  /** 技能包描述（散装 md 为空串） */
  description: string;
  /** 技能包版本（散装 md 为空串） */
  version: string;
  /** 是否为 zip 技能包安装（skills/<id>/ 目录） */
  packaged: boolean;
  /** 角色身份（如「资深 C++ 工程师」；散装 md / 旧技能包为空串 = 普通技能） */
  role: string;
  /** 工作流 SOP（如「1.分析需求 -> 2.设计结构 -> 3.输出代码」） */
  workflow: string;
  /** 交付标准（修复闭环会带回给 AI；散装 md / 旧技能包为空串） */
  successMetrics: string;
}

/** Gitee 技能仓库条目（技能发现弹窗使用） */
export interface GiteeSkillRepo {
  owner: string;
  repo: string;
  name: string;
  description: string;
  stars: number;
  updatedAt: string;
  htmlUrl: string;
}

/** 技能仓库候选（Gitee + GitHub 双源合并后的统一结构） */
export interface SkillRepo {
  /** 来源："gitee" | "github" */
  source: string;
  owner: string;
  repo: string;
  name: string;
  description: string;
  stars: number;
  updatedAt: string;
  htmlUrl: string;
  /** GitHub 默认分支；Gitee 源为空串 */
  defaultBranch: string;
}

/** 双源搜索分页结果（懒加载） */
export interface SkillRepoPage {
  items: SkillRepo[];
  page: number;
  perPage: number;
  hasMore: boolean;
  total: number;
}

// ---------- DSH Market（format 1 索引）技能发现（Rust 侧已精简，杜绝原始 JSON 透传） ----------

/** DSH Market 精简插件条目（~300B） */
export interface DshPluginLite {
  /** DSH 包名（npm 包名 / git 仓库名），唯一标识 */
  name: string;
  /** 标题（zh 优先，en 回退） */
  title: string;
  description: string;
  author: string;
  category: string;
  keywords: string[];
  /** 风险/验证标签：risk-low / install-verified / install-unverified / risk-* */
  labels: string[];
  /** npm（可一键 npx 接入）/ git（引导去仓库） */
  sourceType: string;
  latestVersion: string;
  latestPublishTs: number;
  repositoryUrl: string;
  stars: number;
  downloads: number;
  rank: number;
}

/** DSH 插件版本条目（详情用） */
export interface DshVersionInfo {
  version: string;
  publishTimestamp: number;
  sourceType: string;
  sourceUrl?: string;
  enginesDsh?: string;
}

/** DSH 单插件详情（精简条目 + 全部版本，发布时间倒序） */
export interface DshPluginDetail extends DshPluginLite {
  versions: DshVersionInfo[];
}

/** DSH 索引分页页 */
export interface DshMarketPage {
  /** 固定 1（DSH format 1） */
  format: number;
  title: string;
  /** 分类目录（供下拉筛选） */
  categories: string[];
  total: number;
  page: number;
  pageSize: number;
  plugins: DshPluginLite[];
  /** 索引拉取/落盘时刻（Unix 秒） */
  cachedAt: number;
  /** true = 命中缓存（内存或磁盘） */
  cacheHit: boolean;
  /** true = 网络失败回退了过期磁盘缓存 */
  stale: boolean;
}

/** 副大脑 RAG 选文件结果：usedBrain=false 时前端走本地启发式 */
export interface SelectFilesResult {
  files: string[];
  usedBrain: boolean;
  note?: string;
}

/** 一键发布配置（存 %APPDATA%/WebToExeLhm/publish.json） */
export interface PublishConfig {
  /** 平台：gitee | github */
  platform: string;
  /** 私人访问令牌 */
  token: string;
  /** 默认发布仓库，格式 owner/name */
  repo: string;
}

/** 开发者自举配置（存 %APPDATA%/WebToExeLhm/bootstrap.json） */
export interface BootstrapConfig {
  /** 是否开启开发者自举模式 */
  enabled: boolean;
  /** 绑定的平台源码根目录（通常 .../WebUI编译器/app） */
  sourceRoot: string;
}

/** 单个自举补丁：相对源码根的路径 + 完整新内容 */
export interface BootstrapPatch {
  path: string;
  content: string;
}

/** 打补丁结果：成功写入项 + 已生成 .bak 备份项 */
export interface BootstrapApplyResult {
  applied: string[];
  backups: string[];
}

/** 安全读取到的源码片段 */
export interface BootstrapSourceFile {
  path: string;
  content: string;
}

/** 模块二 · Rust 补丁失败明细 */
export interface RustPatchFailure {
  index: number;
  code: "EMPTY_SEARCH" | "NOT_FOUND" | "AMBIGUOUS";
  message: string;
}

/** 模块二 · Rust apply_search_replace 返回 */
export interface RustApplyPatchResult {
  ok: boolean;
  newCode: string;
  applied: number;
  failures: RustPatchFailure[];
}

/** Craft 像素裁图 · capture_web_pixels 返回：右侧已挂载网页的物理分辨率像素图 */
export interface CaptureWebPixels {
  /** 是否抓取成功 */
  ok: boolean;
  /** 右侧网页是否已挂载（false = 未挂载，应引导用户先打开网页） */
  mounted: boolean;
  /** 网页处于隐藏态（右栏折叠）时的提示 */
  hidden?: boolean;
  /** 失败/未就绪的提示文案 */
  message?: string;
  /** 完整分辨率 PNG（base64 data URI），供前端在原图像素坐标上精确裁切 */
  image?: string;
  /** 物理像素宽 */
  pixelWidth?: number;
  /** 物理像素高 */
  pixelHeight?: number;
}

/** web_view_geometry 返回：右侧网页在屏幕物理像素下的原点与尺寸（滑块自动化坐标换算用） */
export interface WebViewGeometry {
  ok: boolean;
  mounted: boolean;
  message?: string;
  /** 网页左上角在屏幕上的物理像素 X */
  screenX?: number;
  /** 网页左上角在屏幕上的物理像素 Y */
  screenY?: number;
  pixelWidth?: number;
  pixelHeight?: number;
}

/** computer_drag 返回 */
export interface DragResult {
  ok: boolean;
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
  steps: number;
}

/** book_extract 章节索引项 */
export interface BookChapterInfo {
  index: number;
  title: string;
  file: string;
  chars: number;
}

/** book_extract 返回：正文已落盘，模型按章节读取 */
export interface BookExtractResult {
  title: string;
  /** pdf / epub / docx / html / text */
  format: string;
  source: string;
  workDir: string;
  totalChars: number;
  chapters: BookChapterInfo[];
  truncated: boolean;
  notes: string[];
}

/** 外部效率工具探测结果 */
export interface ExternalToolStatus {
  id: string;
  name: string;
  available: boolean;
  path: string;
  /** cli / gui / duplicate */
  kind: string;
  note: string;
}

/** Everything 单条命中 */
export interface FileHit {
  path: string;
  name: string;
  dir: string;
}

/** Everything 搜索结果 */
export interface EverythingResult {
  query: string;
  hits: FileHit[];
  truncated: boolean;
  elapsedMs: number;
}

/** Upscayl 放大结果 */
export interface UpscaleResult {
  input: string;
  output: string;
  scale: number;
  model: string;
  elapsedMs: number;
}

/** Tailscale 状态 */
export interface TailscaleStatus {
  backendState: string;
  selfIp: string;
  peers: number;
  onlinePeers: number;
}

/** computer_click 返回 */
export interface ClickResult {
  ok: boolean;
  x: number;
  y: number;
  button: string;
}

/** computer_key_press / computer_type_text / computer_mouse_scroll 返回 */
export interface KeyResult {
  ok: boolean;
  key: string;
}

/** computer_key_chord 返回 */
export interface ChordResult {
  ok: boolean;
  keys: string[];
}

/** computer_foreground_window 返回 */
export interface ForegroundResult {
  ok: boolean;
  title: string;
  hwnd: number;
}

/** computer_clipboard_write 返回 */
export interface ClipboardResult {
  ok: boolean;
  len: number;
}

/** computer_mouse_location 返回（主屏物理像素） */
export interface PointResult {
  x: number;
  y: number;
}

/** computer_main_display_size 返回（主屏物理像素） */
export interface SizeResult {
  width: number;
  height: number;
}

/** 模块四 · 深度 GUI 探针返回：EnumWindows + PrintWindow + GetDIBits 采样后统计 */
export interface WindowPixels {
  /** pid 名下是否找到可见窗口 */
  found: boolean;
  width: number;
  height: number;
  avgR: number;
  avgG: number;
  avgB: number;
  /** 亮度标准差（0 = 纯色） */
  stddev: number;
  /** 4bit/通道量化后的颜色数 */
  uniqueColors: number;
  pureWhite: boolean;
  pureBlack: boolean;
  /** 综合空白判定（未找到 / 白 / 黑 / stddev<3 / unique≤2） */
  isBlank: boolean;
  sampleCount: number;
  candidateWindows: number;
}

/** V8.3 眼手增强 · UIA 语义节点（带绑定快照的 ref） */
export interface UiNodeDto {
  /** 绑定快照代次的引用，形如 @s8f3k2p9:e8 */
  reference: string;
  /** 控件类型：Button / Edit / ComboBox / MenuItem / ... */
  role: string;
  /** 控件名（UI Automation Name） */
  name: string;
  automationId?: string;
  /** 屏幕矩形 [x, y, width, height]（物理像素） */
  rect: [number, number, number, number];
  enabled: boolean;
  /** 支持的模式：Invoke / Value */
  actions: string[];
}

export interface DesktopSnapshotDto {
  snapshotId: string;
  app: string;
  refCount: number;
  tree: UiNodeDto[];
  truncated: boolean;
  skeleton: boolean;
}

export interface DesktopFindDto {
  snapshotId: string;
  matches: UiNodeDto[];
}

export interface DesktopActDto {
  ok: boolean;
  reference: string;
  action: string;
}

/** V8.6 看图结果：视觉模型读出的界面文字与可点控件坐标（相对截图左上角物理像素） */
export interface DesktopLookDto {
  ok: boolean;
  imagePath: string;
  summary: string;
  texts: string[];
  controls: Array<{ name: string; role: string; x: number; y: number }>;
  /** vision = 结构化识图；ocr = 系统 OCR 兜底（只有文字）；vision-text = 只有自然语言；fallback = 未识图 */
  source: string;
  message: string;
  raw: string;
}

/** create_rae_project 返回的完整项目元信息（RAE 证据循环） */
export interface ProjectMeta {
  /** 唯一 projectId（.wte/meta.json 落盘） */
  projectId: string;
  /** 净化后的项目名 */
  name: string;
  /** 原始项目/需求标题（中文），前端展示层用 */
  title: string;
  /** 英文物理目录名（proj_xxx），不含中文字符 */
  dir: string;
  /** 项目绝对路径 */
  root: string;
  /** cpp | python | html | blank */
  template: string;
  /** 初始版本 v0.1.0 */
  version: string;
  /** 创建时间毫秒时间戳 */
  createdAt: number;
  /** 入口文件相对路径（blank 为空串） */
  entryFile: string;
  /** 初始占位源码（直接喂代码预览） */
  initialCode: string;
  /** 占位已写入，初始状态即可编译/运行 */
  compileReady: boolean;
}

// ================= 插件系统（万物皆可插件 · docs/plugin-contract.md） =================

/** 插件类型：决定宿主如何调度与暴露该插件（契约 §2.1）
 *  "verify"：构建后验证插件，由构建成功钩子（agent.ts runVerifyHooks）调用
 *  "api"（V8.0 Agent Reach）：直连外部 API/MCP 服务，主脑可经 callApi 触达 */
export type PluginType = "provider" | "toolchain" | "skill" | "linter" | "verify" | "api";

/** 插件运行状态（契约 §3.2） */
export type PluginStatus =
  | "installed"
  | "running"
  | "ready"
  | "idle"
  | "busy"
  | "load_failed"
  | "crashed"
  | "disabled";

/** 入口运行时（契约 §2.1） */
export type PluginRuntime = "node" | "deno" | "bun" | "exe" | "none";

/** 插件清单项（契约 §3.3 + manifest.author 供 UI 展示） */
export interface PluginInfo {
  id: string;
  name: string;
  version: string;
  type: PluginType;
  runtime: PluginRuntime;
  status: PluginStatus;
  enabled: boolean;
  methods: string[];
  /** 毫秒时间戳 */
  installedAt: number;
  description: string;
  /** 插件作者（来自 manifest.author，UI 展示用） */
  author: string;
  /** V6.5 GUI 插件：交互类型 "cli"（默认，命令行/stdout）| "gui"（图形界面，无 stdout） */
  interactionType?: string;
  /** V6.5 GUI 插件：启动参数模板（如 `--input {input} --output {output}`），主脑用 vars 替换 */
  exeArgsTemplate?: string;
  /** V6.5 GUI 插件：产物联动检查清单（预期输出文件） */
  outputFiles?: string[];
}

/** G13 插件自检单项结论 */
export interface PluginProbeCheck {
  name: string;
  ok: boolean;
  detail: string;
}

/** G13 插件冒烟自检结论：ok=可用 / needs_fix=待修 / unknown=找不到 */
export interface PluginProbeInfo {
  id: string;
  state: "ok" | "needs_fix" | "unknown";
  checks: PluginProbeCheck[];
  reason: string;
}

/** G07 产物探活统一裁决 */
export interface SmokeVerdict {
  ok: boolean;
  exitCode: number | null;
  aliveMs: number;
  windowTitle?: string | null;
  reason: string;
}

/** Self-Improving 级别二：组合技能的一个工具步骤（来自主脑 toolLoop 成功调用） */
export interface ComboStep {
  /** 工具名（apply_patch / write_file / read_file / compile …） */
  name: string;
  /** 调用参数（JSON 对象，直接透传记录） */
  args: Record<string, unknown>;
}

/** call_plugin_method 参数（契约 §3.3） */
export interface CallPluginParams {
  pluginId: string;
  method: string;
  /** 透传给插件，宿主不解释 */
  params: Record<string, unknown>;
  /** 可选 JSON-RPC id（缺省由宿主生成） */
  id?: number;
  /** 可选流式回调事件名（缺省 plugin://stream） */
  streamEvent?: string;
}

/** 插件侧错误（稳定错误码，契约 §3.3） */
export interface PluginRpcError {
  code: string;
  message: string;
  detail?: string;
}

/** call_plugin_method 返回（契约 §3.3） */
export interface CallPluginResult {
  pluginId: string;
  /** 回填请求 id */
  id: number;
  ok: boolean;
  result?: unknown;
  error?: PluginRpcError;
}

/** `plugin://stream` 事件负载（契约 §4.5：delta / done 增量帧，宿主注入 pluginId/id/ts） */
export interface PluginStreamEvent {
  pluginId: string;
  /** 回填请求 id */
  id: number;
  /** 宿主注入时间戳 */
  ts: number;
  /** 流式增量文本 */
  delta?: string;
  /** 终态标记（携带 result） */
  done?: boolean;
  /** done 终态结果 */
  result?: unknown;
}

/** 免费渠道健康度单项（后端 `gateway::health::HealthSnapshot`，经 IPC 直读，零 HTTP） */
export interface ProviderHealthItem {
  id: string;
  name: string;
  /** 渠道来源：ovh / kilo / pollinations / custom … */
  source: string;
  /** true = 极客保险箱用户私有节点；false = 系统内置免费节点 */
  private: boolean;
  /** 私有渠道 id（用于齿轮跳回保险箱定位），内置节点为 null；绝不是 Key */
  channel_id: string | null;
  /** 健康度评分；降级中为 null（后端 -inf 不合法 JSON） */
  score: number | null;
  success_rate: number;
  latency_ms: number;
  success: number;
  total: number;
  /** healthy / degraded / unknown */
  state: string;
  /** 降级剩余秒数（0 = 未降级） */
  degraded_secs_left: number;
  last_error: string | null;
  /** 所在渠道今日已用 Token（厂商级预算，同渠道各模型共用） */
  budget_used?: number;
  /** 所在渠道今日 Token 限额（0 = 不限） */
  budget_limit?: number;
  /** 今日预算是否已用尽（用尽后 auto 自动跳过该渠道） */
  budget_exhausted?: boolean;
  /**
   * 工具调用能力（Tool Calling 兼容性，网关后台探活）：
   * true = 会正确回 tool_calls；false = 哑巴模型（带 tools 的请求会被网关跳过）；null/undefined = 未探或缓存过期。
   */
  tool_support?: boolean | null;
  /** 距上次工具能力探测多少秒（null = 从没探过） */
  tool_checked_secs_ago?: number | null;
}

/** 渠道频控账本单项（后端 `gateway::ratelimit::RateSnapshot`） */
export interface ProviderRateItem {
  id: string;
  used: number;
  limit: number;
  window_secs: number;
  reset_in_secs: number;
  exhausted: boolean;
}

export interface ProviderHealthPayload {
  ok: boolean;
  providers: ProviderHealthItem[];
  rate: ProviderRateItem[];
  note: string;
}

/** 设备级今日免费额度（后端 `gateway_quota_usage`，只读看板） */
export interface GatewayQuotaUsage {
  ok: boolean;
  date?: string;
  requests?: number;
  tokens?: number;
  requestLimit?: number;
  tokenLimit?: number;
  note?: string;
}

/** 一键测试连接结果（后端 `gateway_probe_provider`，用户显式点击，允许私有渠道） */
export interface ProviderProbeResult {
  ok: boolean;
  /** 是否结论性（false = 限流/网络抖动等未判定，不代表渠道坏） */
  conclusive: boolean;
  latencyMs: number;
  status: number | null;
  error: string | null;
}

/** V8.1 我的模型源：单个模型（OpenAI 兼容 chat/completions） */
export interface UpstreamModel {
  id: string;
  name?: string;
  description?: string;
  vision?: boolean;
}

/** V8.1 我的模型源：一个私有渠道（付费 Key / 中转站 / 自建服务） */
export interface UpstreamChannel {
  id: string;
  source?: string;
  endpoint: string;
  priority?: number;
  /** 上游协议：openai（默认）/ anthropic（原生 Messages API） */
  apiKind?: "openai" | "anthropic";
  models: UpstreamModel[];
  /** 读取时后端补充：该渠道是否已存私有 Key（DPAPI 密文） */
  hasKey?: boolean;
  /** 保存时使用：新填/更新的明文 Key（只用于本次加密落盘，不写配置文件） */
  apiKey?: string;
  /** 保存时使用：清除该渠道已存 Key */
  clearKey?: boolean;
}

export interface UpstreamsPayload {
  ok: boolean;
  path: string;
  channels: UpstreamChannel[];
  /** 当前聚合后的模型总数（内置免费池 + 私有源） */
  poolCount: number;
  port: number;
  baseUrl: string;
  /** 环境变量覆盖了配置路径时的实际路径（提示用户保存不生效） */
  envOverride?: string | null;
}

export interface GatewayExternalKeyPayload {
  ok: boolean;
  key: string;
  baseUrl: string;
  model: string;
}

/** 能力升级中心 · 已安装项的升级候选（后端 check_installed_updates 返回） */
export interface UpgradeCandidate {
  kind: "skill" | "plugin";
  id: string;
  name: string;
  currentVersion: string;
  /** 上游版本（release tag / commit 短 sha；空 = 内容有更新） */
  latestVersion: string;
  source: "gitee" | "github";
  /** owner/repo */
  repo: string;
  reason: string;
  installedAt: number;
  /** 推断出的任务域（game/tool/data/network/vision/audio/空） */
  domain: string;
}

/** 能力升级结果 */
export interface UpgradeOutcome {
  kind: "skill" | "plugin";
  id: string;
  name: string;
  version: string;
}

export const api = {
  pickProjectDir: () => invoke<{ path: string | null }>("pick_project_dir"),
  /** 未选目录时自动在默认工作区建项目目录（需求词 + 时间戳），返回英文物理目录名 */
  createAutoProject: (name: string, baseDir?: string) =>
    invoke<{ root: string; name: string; projectId: string; title: string }>(
      "create_auto_project",
      {
        name,
        baseDir: baseDir ?? null,
      },
    ),
  /** RAE 规范项目创建：建 src/ + .wte/ 骨架，返回完整 ProjectMeta */
  createRaeProject: (projectName: string, rootDir?: string, template?: string) =>
    invoke<ProjectMeta>("create_rae_project", {
      projectName,
      rootDir: rootDir ?? null,
      template: template ?? null,
    }),
  validateCppProject: (root: string) =>
    invoke<{ ok: boolean; entry_files: string[]; errors: string[] }>("validate_cpp_project", {
      root,
    }),
  writeCode: (
    root: string,
    code: string,
    language?: "cpp" | "python" | "html",
    skipHtmlValidation?: boolean,
    /** A 级守卫：本轮 read_file 过的相对路径；传数组＝严格模式（覆盖命门文件前必须先读过） */
    readPaths?: string[],
  ) =>
    invoke<{
      entryPath: string;
      files: Array<{ path: string; bytes: number }>;
      backup: string | null;
      /** 写入目标是平台自身源码：前端改动热重载，Rust 改动需重启 */
      selfUpdate: boolean;
      /** Diff 增量结果：补丁已应用到本地原文件 */
      diff?: {
        applied: number;
        /** REPLACE 片段里的非空行（前端绿色高亮） */
        addedLines: string[];
        /** 应用补丁后的完整源码 */
        newCode: string;
      };
      /** 落盘前的本地自动修复记录（MinGW 宽字符 L"" 等），无修复时不返回 */
      fixes?: string[];
    }>("write_code", {
      root,
      code,
      language: language ?? null,
      skipHtmlValidation: skipHtmlValidation ?? null,
      readPaths: readPaths ?? null,
    }),
  /** 读取 <root>/src/ 下的全部源码（增量开发时作为上下文发给网页） */
  readProjectSources: (root: string) => invoke<SourceBundle>("read_project_sources", { root }),
  /** 项目目录体检：全量语言扫整个项目根，回答「这是不是真的项目源码目录」 */
  probeProjectRoot: (root: string) => invoke<RootProbe>("probe_project_root", { root }),
  /** 全量源码读取：扫整个项目根（非 C++ 专用），供分析任意项目注入真实源码 */
  readProjectSourcesAll: (root: string) => invoke<SourceBundle>("read_project_sources_all", { root }),
  /** Project RAG 第一步：递归 src/ 提取目录树 + 函数/类签名 */
  analyzeProject: (root: string) => invoke<AnalyzeResult>("analyze_project", { root }),
  /** Project RAG 第二步：只读取点名文件的完整源码（白名单过滤） */
  readProjectFiles: (root: string, paths: string[]) =>
    invoke<SourceBundle>("read_project_files", { root, paths }),
  /** 副大脑 RAG 选文件：按「目录树+签名」挑出相关文件，失败返回空列表走启发式 */
  selectProjectFiles: (requirement: string, tree: string, candidates: string[]) =>
    invoke<SelectFilesResult>("select_project_files", { requirement, tree, candidates }),
  /** 技能列表（%APPDATA%/WebToExeLhm/skills/*.md） */
  getSkills: () => invoke<SkillMeta[]>("get_skills"),
  /** 读取技能 md 全文（拼到系统 Prompt 最前方；ext__ 前缀读外部只读技能） */
  readSkill: (name: string) => invoke<string>("read_skill", { name }),
  /** 技能包内资料清单（references/scripts 等；多文件技能包按需加载） */
  listSkillAssets: (name: string) => invoke<SkillAsset[]>("list_skill_assets", { name }),
  /** 读取技能包内单个资料文件（相对路径，后端只读校验防路径穿越） */
  readSkillAsset: (name: string, rel: string) =>
    invoke<string>("read_skill_asset", { name, rel }),
  /** 崩溃诊断：上报结构化报告，后端返回只读诊断指令（不写盘、不改代码） */
  reportCrash: (report: CrashReport) => invoke<string>("report_crash", { report }),
  /** 弹出文件对话框选择技能包 zip；用户取消返回 null */
  pickSkillPackage: () => invoke<string | null>("pick_skill_package"),
  /** 安装技能包：解压 zip 到 skills/<id>/（防路径穿越，同名覆盖升级） */
  installSkillPackage: (zipPath: string) =>
    invoke<SkillMeta>("install_skill_package", { zipPath }),
  /** 卸载技能：删除技能包目录或散装 md（内置技能不可卸载） */
  uninstallSkill: (name: string) => invoke<void>("uninstall_skill", { name }),
  /** 一键把提示词存成技能：写入 skills/prompt-<slug>/（manifest+prompt.md，同名覆盖更新） */
  savePromptSkill: (args: { idHint: string; title: string; content: string; description?: string }) =>
    invoke<SkillMeta>("save_prompt_skill", {
      idHint: args.idHint,
      title: args.title,
      content: args.content,
      description: args.description ?? "",
    }),
  /** 用户关联的本地技能根目录列表（如桌面 SKILL 专家库；只读合并进技能库） */
  listSkillRoots: () => invoke<string[]>("list_skill_roots"),
  /** 关联一个本地技能根目录（其下 <dir>/SKILL.md 技能包实时进技能库，绝不写回源目录） */
  addSkillRoot: (path: string) => invoke<string[]>("add_skill_root", { path }),
  /** 取消关联（只删关联记录，不动源目录文件） */
  removeSkillRoot: (path: string) => invoke<string[]>("remove_skill_root", { path }),
  /** Gitee 技能搜索：query 为空时后端默认搜 WebToExeLhm-Skill */
  searchGiteeSkills: (query: string) =>
    invoke<GiteeSkillRepo[]>("search_gitee_skills", { query }),
  /** V8.0 技能仓库双源懒加载搜索：Gitee + GitHub 合并分页（page 从 1 开始） */
  searchSkillRepos: (query: string, page: number, perPage = 20) =>
    invoke<SkillRepoPage>("search_skill_repos", { query, page, perPage }),
  /** SkillsMP 社区市场搜索（天梯第三源）：GET skillsmp.com/api/v1/skills/search，按 star 降序 */
  searchSkillsMp: (query: string, page = 1, perPage = 20) =>
    invoke<SkillRepoPage>("search_skillsmp", { query, page, perPage }),
  /** GitHub 高星 MCP 搜索（只读发现，不执行仓库代码；按 Star 降序） */
  searchMcpRepos: (query: string, page = 1, perPage = 20) =>
    invoke<SkillRepoPage>("search_mcp_repos", { query, page, perPage }),
  /** 从 Gitee 仓库一键安装技能包（下载 master/main.zip 后复用本地安装流程） */
  installSkillFromGitee: (owner: string, repo: string) =>
    invoke<SkillMeta>("install_skill_from_gitee", { owner, repo }),
  // ---------- DSH Market（format 1 索引）技能发现（只读元数据，不执行安装） ----------
  /** DSH 插件市场分页列表（source: top-rank 精选 / index 全量；force 跳过缓存强拉） */
  dshMarketList: (opts?: { source?: string; page?: number; pageSize?: number; category?: string; force?: boolean }) =>
    invoke<DshMarketPage>("dsh_market_list", {
      source: opts?.source ?? null,
      page: opts?.page ?? null,
      pageSize: opts?.pageSize ?? null,
      category: opts?.category ?? null,
      force: opts?.force ?? null,
    }),
  /** DSH 插件市场关键词搜索（后端 limit 上限 50） */
  dshMarketSearch: (query: string, opts?: { source?: string; category?: string; limit?: number }) =>
    invoke<DshPluginLite[]>("dsh_market_search", {
      query,
      source: opts?.source ?? null,
      category: opts?.category ?? null,
      limit: opts?.limit ?? null,
    }),
  /** DSH 单插件详情（含全部版本；source 缺省先 top-rank 后全量 index 兜底） */
  dshMarketDetail: (name: string, source?: string) =>
    invoke<DshPluginDetail>("dsh_market_detail", { name, source: source ?? null }),
  // ---------- 插件系统（docs/plugin-contract.md §3.1） ----------
  /** 枚举已安装插件清单 */
  getPlugins: () => invoke<PluginInfo[]>("get_plugins"),
  /** G13 插件冒烟自检：所有已装插件 → ok / needs_fix / unknown */
  probePlugins: () => invoke<PluginProbeInfo[]>("probe_all_plugins"),
  /** G13 单个插件自检 */
  probePlugin: (id: string) => invoke<PluginProbeInfo>("probe_plugin", { id }),
  /** 安装/更新插件（zip 包）；allowOverwrite 允许同名覆盖升级 */
  installPluginZip: (archivePath: string, allowOverwrite = true) =>
    invoke<PluginInfo>("install_plugin_zip", { archivePath, allowOverwrite }),
  /** 从 URL 下载并安装/更新插件（http/https，复用 install_zip_to 防 Zip Slip）；fileName 可选（仅取扩展名） */
  installPluginFromUrl: (url: string, fileName?: string) =>
    invoke<PluginInfo>("install_plugin_from_url", { url, fileName: fileName ?? null }),
  /** 切换插件启用/禁用（契约状态机） */
  togglePlugin: (id: string, enable: boolean) =>
    invoke<void>("toggle_plugin", { id, enable }),
  /** 调用插件方法（JSON-RPC over stdio；流式增量经 plugin://stream 回调，契约 §3.1） */
  callPluginMethod: (params: CallPluginParams) =>
    invoke<CallPluginResult>("call_plugin_method", { params }),
  /** 卸载插件；purgeData=true 整目录删除，false 保留插件内 data/（契约 §3.1） */
  uninstallPlugin: (pluginId: string, purgeData = false) =>
    invoke<void>("uninstall_plugin", { pluginId, purgeData }),
  /** 读取单插件详情（元数据 + 运行状态，契约 §3.1） */
  getPluginDetail: (pluginId: string) =>
    invoke<PluginInfo>("get_plugin_detail", { pluginId }),
  /**
   * 一键网页转插件：前端 extractDom 抓到的 DOM → 后端生成符合契约的插件
   * （plugin.json + index.mjs + dom.html + .contract.json → zip → install_zip_to 安装），
   * 返回安装后的插件清单项（契约 §3.3）。
   */
  webToPlugin: (dom: string, name?: string) =>
    invoke<PluginInfo>("web_to_plugin", { dom, name: name ?? null }),
  /**
   * 一键本地 EXE 转插件：复制 exe 到 plugins/<id>/bin/ + 生成符合契约的插件
   * （type=skill|toolchain，get_system_prompt 让主脑感知 + runExe 调用 exe），返回 PluginInfo。
   */
  exeToPlugin: (opts: {
    exePath: string;
    name?: string;
    description?: string;
    exeArgs?: string;
    toolType?: "skill" | "toolchain";
    /** V6.5 GUI 插件：交互类型（cli/gui），GUI 程序未指定时自动升级 gui */
    interactionType?: "cli" | "gui";
    /** V6.5 GUI 插件：启动参数模板（如 `--input {input} --output {output}`） */
    exeArgsTemplate?: string;
    /** V6.5 GUI 插件：产物联动检查清单 */
    outputFiles?: string[];
  }) =>
    invoke<PluginInfo>("exe_to_plugin", {
      exePath: opts.exePath,
      name: opts.name ?? null,
      description: opts.description ?? null,
      exeArgs: opts.exeArgs ?? null,
      toolType: opts.toolType ?? null,
      interactionType: opts.interactionType ?? null,
      exeArgsTemplate: opts.exeArgsTemplate ?? null,
      outputFiles: opts.outputFiles ?? null,
    }),
  /**
   * 主脑自主吞噬（V6.3）：按关键字搜索本机 exe（常用目录递归 + where 兜底）。
   * 返回多个候选时前端弹窗让用户确认选哪个。
   */
  searchLocalExe: (keyword: string) =>
    invoke<Array<{ path: string; name: string }>>("search_local_exe", { keyword }),
  /**
   * 主脑自动吞噬编排：搜索 → 唯一则直接封装成插件（status=installed），
   * 多个则返回候选取舍（status=needs_choice，前端弹窗确认后再 confirmAutoInstall）。
   */
  autoInstallExe: (keyword: string) =>
    invoke<
      | { status: "installed"; info: PluginInfo }
      | {
          status: "needs_choice";
          keyword: string;
          candidates: Array<{ path: string; name: string }>;
        }
    >("auto_install_exe", { keyword }),
  /** 用户在候选弹窗点选后恢复封装（后端复验黑名单） */
  confirmAutoInstall: (exePath: string) =>
    invoke<PluginInfo>("confirm_auto_install", { exePath }),
  /**
   * V8.0 Agent Reach · 一键 API/MCP 转插件：填 API 地址（rest）或 MCP 启动命令（mcp），
   * 平台自动生成 plugin.json（type=api + apiKind + endpoint + credentialRef）+ index.mjs 适配器。
   * apiKey 非空时后端 DPAPI 加密落盘到 secrets/<id>.bin，plugin.json 只留引用，绝不明文。
   * 返回安装后的 PluginInfo（type="api"）。
   */
  apiToPlugin: (opts: {
    endpoint: string;
    apiKind?: "rest" | "mcp";
    name?: string;
    description?: string;
    apiKey?: string;
  }) =>
    invoke<PluginInfo>("api_to_plugin", {
      endpoint: opts.endpoint,
      apiKind: opts.apiKind ?? "rest",
      name: opts.name ?? null,
      description: opts.description ?? null,
      apiKey: opts.apiKey ?? null,
    }),
  /**
   * DSH 一键接入前置探测：宿主是否找得到可用的 npx（托管绿色 Node / PATH / 常见安装位置）。
   * available=false 时前端应友好提示并自动环境自愈，避免拉起时弹 Windows 系统错误框。
   */
  npxProbe: () =>
    invoke<{ available: boolean; path: string; safeCwd: string }>("npx_probe"),
  /**
   * npm 包形态预检（DSH 市场接入前必查）：`npm view` 读真实 package.json。
   * `dshBundle && !hasBin && !hasMain` = DSH 宿主插件（Cordis patch），npx 拉不起来；
   * `runnable` 才代表可以 `npx -y name@ver` 当 MCP server 拉起。
   */
  npmProbePackage: (name: string, version?: string | null) =>
    invoke<{
      ok: boolean;
      spec: string;
      name?: string;
      version?: string;
      hasBin: boolean;
      hasMain: boolean;
      dshBundle: boolean;
      runnable: boolean;
      detail: string;
    }>("npm_probe_package", { name, version: version ?? null }),
  // ---- V8.2 核心 MCP 推荐（内置预设：codegraph / Graphify）----
  /** 内置预设清单（编译期硬编码，离线可用） */
  mcpPresets: () =>
    invoke<
      {
        id: string;
        name: string;
        summary: string;
        command: string;
        requires: string[];
        homepage: string;
        sample: string;
      }[]
    >("mcp_presets"),
  /** 前置依赖探测（node / npx / uv 是否可用） */
  mcpPresetPrecheck: (presetId: string) =>
    invoke<{ id: string; ok: boolean; missing: string[]; detail: string; command: string }>(
      "mcp_preset_precheck",
      { presetId },
    ),
  /** 【一键接入】：生成平台原生 MCP 插件（幂等，入 plugins 目录） */
  mcpPresetInstall: (presetId: string) =>
    invoke<{
      ok: boolean;
      pluginId: string;
      name: string;
      command: string;
      visible: boolean;
      precheck: { ok: boolean; missing: string[]; detail: string };
    }>("mcp_preset_install", { presetId }),
  /** 跑一次预设命令（【立刻分析本项目】/ 主脑 mcp_run 共用） */
  mcpPresetRun: (opts: { presetId: string; args?: string; cwd?: string; timeoutMs?: number }) =>
    invoke<{
      ok: boolean;
      code: number | null;
      ms: number;
      cwd: string;
      command: string;
      stdout: string;
      stderr: string;
    }>("mcp_preset_run", {
      presetId: opts.presetId,
      args: opts.args ?? "",
      cwd: opts.cwd ?? null,
      timeoutMs: opts.timeoutMs ?? null,
    }),
  /**
   * 【立刻分析本项目】：建索引 → 统计 → 检索入口，一次拿回真实输出。
   * 与 mcpPresetRun 的区别是它做的是产品动作（会自动补索引、空结果给英文提示）。
   */
  mcpPresetAnalyze: (opts: { presetId: string; query?: string; cwd?: string; timeoutMs?: number }) =>
    invoke<{
      ok: boolean;
      preset: string;
      name: string;
      cwd: string;
      log: string;
      output: string;
      steps: Array<Record<string, unknown>>;
    }>("mcp_preset_analyze", {
      presetId: opts.presetId,
      query: opts.query ?? null,
      cwd: opts.cwd ?? null,
      timeoutMs: opts.timeoutMs ?? null,
    }),
  /** V9.0 MCP Hub：统一编目（已安装服务 + 内置未安装预设） */
  mcpHubServers: () =>
    invoke<
      Array<{
        id: string;
        name: string;
        description: string;
        endpoint: string;
        installed: boolean;
        enabled: boolean;
        tools: McpToolInfo[];
        toolCount: number;
        error?: string | null;
      }>
    >("mcp_hub_servers"),
  /** V9.0 MCP Hub：扫描某个服务的 tools/list */
  mcpHubTools: (serverId: string) => invoke<McpToolInfo[]>("mcp_hub_tools", { serverId }),
  /** V9.0 MCP Hub：按工具名自动路由到对应 MCP 服务并 tools/call */
  mcpHubRoute: (opts: { tool: string; arguments?: Record<string, unknown>; serverId?: string }) =>
    invoke<{
      serverId: string;
      serverName: string;
      tool: string;
      result: Record<string, unknown>;
      ms: number;
    }>("mcp_hub_route", {
      tool: opts.tool,
      arguments: opts.arguments ?? null,
      serverId: opts.serverId ?? null,
    }),
  /** V9.0 MCP Hub：一键挂载内置预设并预取工具 */
  mcpHubMount: (presetId: string) => invoke<Record<string, unknown>>("mcp_hub_mount", { presetId }),
  /** V8.0 Agent Reach · 更新/设置已安装 API 插件的密钥（DPAPI 加密落盘，幂等） */
  apiKeySet: (pluginId: string, apiKey: string) =>
    invoke<{ ok: boolean }>("api_key_set", { pluginId, apiKey }),
  /** V8.0 Agent Reach · 清除已安装 API 插件的密钥（卸载时调用，幂等） */
  apiKeyClear: (pluginId: string) =>
    invoke<{ ok: boolean }>("api_key_clear", { pluginId }),
  /**
   * V8.0 能力缺口自主补全：GitHub 搜索（Star 排序）→ 顶部仓库 README → 免费 LLM 评估。
   * 评估通过返回 status=awaiting（前端黄卡【允许/拒绝】），评估不通过报错。
   */
  scavengeSkill: (keyword: string) =>
    invoke<
      | {
          status: "awaiting";
          keyword: string;
          repo: {
            fullName: string;
            htmlUrl: string;
            stars: number;
            description: string;
            defaultBranch: string;
            readmeExcerpt: string;
            reason: string;
          };
        }
    >("scavenge_skill", { keyword }),
  /** V8.0 用户点【允许并安装】后：下载 + 安全扫描 + 契约 + 热重载，返回 PluginInfo */
  confirmScavengeSkill: (repoUrl: string, keyword: string) =>
    invoke<PluginInfo>("confirm_scavenge_skill", { repoUrl, keyword }),
  /**
   * 能力升级中心 · 只读巡检已装技能/插件的上游更新。
   * domains = 常用任务画像的 top 域；传空数组 = 手动全量检查。
   */
  checkInstalledUpdates: (domains: string[]) =>
    invoke<UpgradeCandidate[]>("check_installed_updates", { domains }),
  /** 能力升级中心 · 用户确认后升级（技能备份回滚 / 插件原子替换） */
  upgradeInstalled: (kind: "skill" | "plugin", id: string) =>
    invoke<UpgradeOutcome>("upgrade_installed", { kind, id }),
  /**
   * Self-Improving 级别二 · 技能自组装：把主脑最近一次复杂任务中成功执行的
   * 工具调用序列（JSON-RPC 式调用）打包成一个可复用的 .js 技能插件。
   * 返回组装后的 PluginInfo（type=skill，主脑经 getSystemPrompt 感知）。
   */
  assembleComboSkill: (opts: {
    name: string;
    description?: string;
    requirement?: string;
    steps: ComboStep[];
  }) =>
    invoke<PluginInfo>("assemble_combo_skill", {
      name: opts.name,
      description: opts.description ?? "",
      requirement: opts.requirement ?? "",
      steps: opts.steps,
    }),
  /**
   * Self-Improving 级别三 · 源码自举：返回平台自身源码根（已安装发行版无源码返回 null）。
   * 主脑经 read_self_source / apply_self_patch 自改源码。
   */
  getSelfSourceRoot: () => invoke<string | null>("get_self_source_root"),
  /**
   * OS 级移动/重命名（跨盘符）。全路径拦截：系统目录 / 项目骨架一律拒绝。
   * projectRoot 为空时仅允许在用户目录与临时目录内操作。
   */
  osMoveFile: (src: string, dst: string, projectRoot?: string) =>
    invoke<{ ok: boolean; src: string; dst: string }>("os_move_file", {
      src,
      dst,
      projectRoot: projectRoot ?? null,
    }),
  /**
   * OS 级删除。confirm != true 只返回 preview（文件数）不删除——
   * 铁律「先 list_dir 确认再删」由主脑 Prompt + 本参数双重保证。
   */
  osDeleteEntry: (
    path: string,
    confirm: boolean,
    recursive: boolean,
    projectRoot?: string,
  ) =>
    invoke<{
      ok: boolean;
      path: string;
      deleted: boolean;
      preview: number | null;
      freedBytes: number;
    }>("os_delete_entry", { path, confirm, recursive, projectRoot: projectRoot ?? null }),
  /** 打开外部应用（白名单：浏览器 / 编辑器 / 系统应用，或允许目录内可执行文件） */
  osOpenApp: (target: string, args?: string[], projectRoot?: string) =>
    invoke<{ ok: boolean; target: string; launched: boolean }>("os_open_app", {
      target,
      args: args ?? null,
      projectRoot: projectRoot ?? null,
    }),
  /** 编译成功后保存当前源码快照到 history.json */
  saveCodeHistory: (root: string, label: string) =>
    invoke<HistoryMeta>("save_code_history", { root, label }),
  /** 历史版本列表（按项目根过滤，新→旧） */
  listCodeHistory: (root?: string) =>
    invoke<HistoryMeta[]>("list_code_history", { root: root ?? null }),
  /** 取含完整源码的历史快照（用于预览） */
  getCodeHistory: (id: string) => invoke<HistoryEntry>("get_code_history", { id }),
  /** 回滚到指定历史版本：写回 src/ 并清理快照之外的源码 */
  restoreCodeHistory: (root: string, id: string) =>
    invoke<{ entryPath: string; files: Array<{ path: string; bytes: number }> }>(
      "restore_code_history",
      { root, id },
    ),
  /** 检查点（M1-D）：列出每轮 AI 重写前的自动快照（旧→新） */
  listSnapshots: (root: string) =>
    invoke<Array<{ round: number; tsMs: number; files: string[] }>>("list_snapshots", { root }),
  /** 回到第 N 轮：还原该轮快照的文件并删除该轮及更新轮的快照 */
  rollbackSnapshot: (root: string, round: number) =>
    invoke<string[]>("rollback_snapshot", { root, round }),
  /** 构建成功后清理全部检查点快照 */
  clearSnapshots: (root: string) => invoke<boolean>("clear_snapshots", { root }),
  getToolchainStatus: (id: string) =>
    invoke<{
      id: string;
      state: "unknown" | "checking" | "missing" | "installing" | "ready" | "error";
      version?: string;
      installPath?: string;
      error?: string;
    }>("get_toolchain_status", { id }),
  installToolchain: (id: string) =>
    invoke<{ accepted: boolean }>("install_toolchain", { id }),
  cancelToolchainInstall: (id: string) =>
    invoke<{ ok: boolean }>("cancel_toolchain_install", { id }),
  /** 卸载工具链：删除安装目录并清除安装记录 */
  uninstallToolchain: (id: string) =>
    invoke<{ ok: boolean; freedBytes: number }>("uninstall_toolchain", { id }),
  /** 静默确保运行时就绪（已就绪直接返回，否则自动下载安装）；供触发点无感调用 */
  ensureRuntime: (id: string) =>
    invoke<{
      id: string;
      state: "missing" | "ready" | "error";
      version?: string;
      installPath?: string;
      error?: string;
    }>("ensure_runtime", { id }),
  /** 环境体检：Node / Python / Git / MinGW 四件套状态（只读，无下载副作用） */
  getEnvHealth: () =>
    invoke<
      {
        id: string;
        displayName: string;
        state: "missing" | "ready" | "error";
        version?: string;
        installPath?: string;
        error?: string;
      }[]
    >("get_env_health"),
  /** 一键修复：静默补齐所有缺失运行时，返回修复后体检清单 */
  fixAllEnv: () =>
    invoke<
      {
        id: string;
        displayName: string;
        state: "missing" | "ready" | "error";
        version?: string;
        installPath?: string;
        error?: string;
      }[]
    >("fix_all_env"),
  /** 解析运行时主 bin 绝对路径（空串表示未就绪） */
  runtimeBinPath: (id: string) => invoke<string>("runtime_bin_path", { id }),
  /** 缓存与工具链目录的实际占用 */
  getStorageUsage: () => invoke<StorageUsage>("get_storage_usage"),
  /**
   * 算力健康度（V8.0 步骤 4）：直读网关侧 ProviderHealthPool + RateLedger 内存态。
   * 与 HTTP `GET /v1/provider-health` 同源同结构，走 IPC 免端口探测/CORS。
   */
  gatewayProviderHealth: () => invoke<ProviderHealthPayload>("gateway_provider_health"),
  /** 设备级今日免费额度（请求次数 / Token 估算，UTC 跨天重置） */
  gatewayQuotaUsage: () => invoke<GatewayQuotaUsage>("gateway_quota_usage"),
  gatewayProbeProvider: (id: string) => invoke<ProviderProbeResult>("gateway_probe_provider", { id }),
  /** V8.1：我的模型源（多源聚合）读取；Key 只回 hasKey，不回明文 */
  gatewayUpstreamsGet: () => invoke<UpstreamsPayload>("gateway_upstreams_get"),
  /** V8.1：保存模型源（私有 Key DPAPI 加密落盘 + 网关模型池热重载） */
  gatewayUpstreamsSave: (channels: UpstreamChannel[]) =>
    invoke<{ ok: boolean; path: string; count: number; poolCount: number; envOverride?: string | null }>(
      "gateway_upstreams_save",
      { config: { channels } },
    ),
  /** V8.1：获取网关外部固定 Key（供 Cursor / Cline 等外部 Agent 直接调用本地网关） */
  gatewayExternalKeyGet: () => invoke<GatewayExternalKeyPayload>("gateway_external_key_get"),
  /** V8.1：轮换外部固定 Key（旧 Key 立刻失效） */
  gatewayExternalKeyRotate: () => invoke<GatewayExternalKeyPayload>("gateway_external_key_rotate"),
  /** 免费/付费路由：读取是否允许 auto 使用私有（付费）渠道（默认 false） */
  gatewayPaidChannelsGet: () => invoke<{ ok: boolean; allow: boolean }>("gateway_paid_channels_get"),
  /** 免费/付费路由：显式授权 / 撤销付费渠道参与 auto 调度 */
  gatewayPaidChannelsSet: (allow: boolean) =>
    invoke<{ ok: boolean; allow: boolean }>("gateway_paid_channels_set", { allow }),
  /**
   * V8.0 阻断修复：本地网关 fetch 全走 Rust 代理（根治 Failed to fetch）。
   * Rust 底层请求 127.0.0.1:8787，不通自动扫 8788/8789；前端绝不直连端口。
   * 返回 { ok, status, body, port }；body 为原始字符串，调用方自行 JSON.parse。
   */
  proxyGatewayGet: (path: string, headers?: Record<string, string>) =>
    invoke<{ ok: boolean; status: number; body: string; port: number }>("proxy_gateway_get", {
      path,
      headers: headers ?? null,
    }),
  /** 构建产物模式：kid=儿童 / pro=专业（默认）/ dev=开发者，决定注入的专属 Logo 与标题 Emoji */
  startBuild: (root: string, type: string, outputDir?: string, buildId?: string, mode?: "kid" | "pro" | "dev", sourceHtmlPath?: string) =>
    invoke<{ buildId: string }>("start_build", { root, type, outputDir, buildId, mode: mode ?? "pro", sourceHtmlPath }),
  /**
   * 语言物理绝缘：写入前清理 src/ 里其它语言的残留源码（有残留时连 dist/ 旧产物一起清空）；
   * `entry` 传需求点名的入口名（`snake.cpp`）时，会把 src/main.cpp 就地改名成它。
   * 返回 { removed: 清掉的残留数, entry: 真正改成的名（null=没改） }。
   */
  prepareProjectSrc: (root: string, language: string, entry?: string) =>
    invoke<{ removed: number; entry: string | null }>("prepare_project_src", { root, language, entry }),
  cancelBuild: (buildId: string) => invoke<{ ok: boolean }>("cancel_build", { buildId }),
  /**
   * 🛑 终止任务：强制结束本平台派生的编译/桥接子进程（g++ / cc1plus / node / python…）。
   * 只沿本进程的子进程链匹配，`dist/` 产物 exe 不在白名单，不会被误杀。
   */
  abortTask: () =>
    invoke<{ killed: string[]; skipped: string[] }>("abort_task", {}),
  /**
   * L6 预算口径：前端工具循环轮次与主脑共用 `%APPDATA%/WebToExeLhm/budget.json`。
   * 关闭（默认）时 `frontMaxTurns` 仍为 6，开启后与主脑轮次对齐（封顶 40）。
   */
  kernelLimits: () =>
    invoke<{
      enabled: boolean;
      maxRounds: number;
      frontMaxTurns: number;
      maxTokens: number;
      maxWallMs: number;
      configPath: string;
      ledgerPath: string;
    }>("kernel_limits", {}),
  /** 打开/关闭 L6 预算内核（只改 enabled，其余 limits/reflect 原样保留） */
  kernelSetEnabled: (enabled: boolean) =>
    invoke<{
      enabled: boolean;
      maxRounds: number;
      frontMaxTurns: number;
      maxTokens: number;
      maxWallMs: number;
      configPath: string;
      ledgerPath: string;
    }>("kernel_set_enabled", { enabled }),
  /** 账本最近 N 条（默认 5，封顶 30）；文件不存在返回空数组 */
  kernelLedgerRecent: (limit = 5) =>
    invoke<
      Array<{
        taskId: string;
        ts: number;
        score: number;
        bucket: string;
        tier: string;
        rounds: number;
        tokens: number;
        costCents: number;
        ok: boolean;
        stopReason: string;
        l6Enabled?: boolean;
      }>
    >("kernel_ledger_recent", { limit }),
  /** 账本汇总（默认最近 24 小时）：任务数 / 成功数 / 轮次 / Token / 金额（分） */
  kernelLedgerSummary: (hours = 24) =>
    invoke<{
      tasks: number;
      okTasks: number;
      rounds: number;
      tokens: number;
      costCents: number;
    }>("kernel_ledger_summary", { hours }),
  /** V9.0 圆桌讨论日志落盘：追加一条结构化 JSONL（失败静默，不影响辩论主流程） */
  debateLogAppend: (record: {
    source: string;
    speaker: string;
    round: number;
    viewpoint: string;
    conclusion: string;
    divergence: string;
    project: string;
  }) => invoke<null>("debate_log_append", { record }),
  /** 读取最近 N 条圆桌日志（默认 100，后端封顶 500） */
  debateLogRecent: (limit = 100) =>
    invoke<
      Array<{
        ts: number;
        source: string;
        speaker: string;
        round: number;
        viewpoint: string;
        conclusion: string;
        divergence: string;
        project: string;
      }>
    >("debate_log_recent", { limit }),
  /**
   * M3-1 yield 构建会话：按 offset 增量拉取构建输出（与 build://log 事件互补，
   * 用于补齐历史与断点续传）。offset 首次传 0，返回 nextOffset 供下次使用。
   */
  getBuildOutput: (buildId: string, offset: number) =>
    invoke<BuildOutputSlice>("get_build_output", { buildId, offset }),
  /** 安卓 APK 打包环境是否可用（内置壳模板可释放即 true；false 时 H5 降级为 Windows Web 桌面应用） */
  apkReady: () => invoke<boolean>("apk_ready"),
  openOutputDir: (path: string) => invoke<{ ok: boolean }>("open_output_dir", { path }),
  /** 当前项目 dist/ 下的构建产物（按修改时间倒序） */
  listArtifacts: (root: string) => invoke<Artifact[]>("list_artifacts", { root }),
  /**
   * 把本轮需求点名的产物名写进 `<项目>/.wte/meta.json`：
   *   product = snake（物理文件名）、productTitle = 贪吃蛇（列表展示名）。
   * 不传 product 则清除物理名覆盖，回退中文 title。
   */
  setProjectProduct: (root: string, product: string, title?: string) =>
    invoke<{ ok: boolean }>("set_project_product", { root, product, title }),
  /** 直接运行 dist/ 下的 exe 产物 */
  runArtifact: (root: string, path: string) =>
    invoke<{ ok: boolean }>("run_artifact", { root, path }),
  /** 删除 dist/ 下的某个构建产物（产物列表的垃圾桶按钮） */
  deleteArtifact: (root: string, path: string) =>
    invoke<{ ok: boolean }>("delete_artifact", { root, path }),
  /** 在系统文件管理器中定位并选中 dist/ 下的构建产物（「打开」按钮） */
  revealArtifact: (root: string, path: string) =>
    invoke<{ ok: boolean }>("reveal_artifact", { root, path }),
  /** 读取本地文件做预览：图片 → data URL，文本/代码 → 只读内容 */
  previewLocalFile: (path: string) => invoke<LocalFilePreview>("preview_local_file", { path }),
  /** 用系统默认程序打开本地文件（图片看原图、文本进默认编辑器、exe/apk 直接启动） */
  openLocalPath: (path: string) => invoke<void>("open_local_path", { path }),
  /** 在系统文件管理器中定位本地文件 / 打开所在目录 */
  revealLocalPath: (path: string) => invoke<void>("reveal_local_path", { path }),
  /** 检测 ADB 与已连接手机（available=false 时 note 为环境引导话术） */
  adbCheck: () => invoke<{ available: boolean; devices: string[]; note: string }>("adb_check"),
  /** 把 dist/ 下的 APK 一键安装到已连接手机 */
  adbInstall: (root: string, path: string) =>
    invoke<{ ok: boolean; output: string }>("adb_install", { root, path }),
  /** 一键生成手机端 APK：内置单文件 H5 + 平台内置壳模板（无需 Android SDK），产物复制到桌面 */
  buildMobileApk: () =>
    invoke<{ ok: boolean; apkPath: string; note: string }>("build_mobile_apk"),
  /** 一键放行防火墙入站端口（弹 UAC，供手机配对访问网关） */
  openFirewallPort: (port?: number) =>
    invoke<{ ok: boolean }>("open_firewall_port", { port: port ?? null }),
  /** 跨网互联探测：本机局域网 IP + Tailscale 虚拟局域网地址（手机 4G 远控用，不需手填） */
  remoteProbe: () =>
    invoke<{
      gatewayPort: number;
      lanIp: string | null;
      tailscale: {
        installed: boolean;
        online: boolean;
        ip: string | null;
        dnsName: string | null;
        exe: string | null;
      };
      cloudflared: boolean;
      recommend: string;
    }>("remote_probe"),

  /** 读取「允许公网访问」开关（默认关闭，关闭时仅本机/局域网/Tailscale 可访问网关） */
  remoteAccessGet: () =>
    invoke<{ allowRemote: boolean; gatewayPort: number }>("remote_access_get"),
  /** 设置「允许公网访问」开关（落盘持久化） */
  remoteAccessSet: (allow: boolean) =>
    invoke<{ allowRemote: boolean; updatedAt: number; gatewayPort: number }>("remote_access_set", {
      allow,
    }),
  /** 开启零安装临时通道（Cloudflare Quick Tunnel）；首次会下载 cloudflared，约 10~30 秒 */
  remoteTunnelStart: () =>
    invoke<{ url: string; host: string; port: number; pairPage: string }>("remote_tunnel_start"),
  /** 关闭临时通道（公网域名立即失效） */
  remoteTunnelStop: () => invoke<boolean>("remote_tunnel_stop"),
  /** 查询临时通道是否仍在运行 */
  remoteTunnelStatus: () => invoke<boolean>("remote_tunnel_status"),

  // ---- 一键发布（Gitee / GitHub Release）----
  getPublishConfig: () => invoke<PublishConfig>("get_publish_config"),
  savePublishConfig: (cfg: PublishConfig) => invoke<PublishConfig>("save_publish_config", { cfg }),
  /** 创建 Release 并上传附件；进度走 publish://log 事件，返回 Release 网页链接 */
  publishRelease: (tagName: string, title: string, notes: string, filePath: string) =>
    invoke<{ ok: boolean; url: string }>("publish_release", { tagName, title, notes, filePath }),
  /** 弹出系统「另存为」对话框，把编译产物复制到用户选择的位置 */
  saveOutputAs: (path: string) =>
    invoke<{ saved: boolean; path: string | null }>("save_output_as", { path }),
  /** 执行日志批量落盘（历史记录，按天一个文件） */
  appendHistoryLog: (day: string, lines: string[]) =>
    invoke<{ ok: boolean }>("append_history_log", { day, lines }),
  /** 在资源管理器中打开日志目录 */
  openLogDir: () => invoke<{ ok: boolean }>("open_log_dir"),
  /** 运行探针：带超时启动 exe，捕获 stdout/stderr，用于运行时错误判定。
   *  deepProbe=true 时 GUI 分支会在 Kill 前抓一次窗口像素（模块四）。 */
  runExeProbe: (path: string, timeoutMs = 3000, input?: string, deepProbe = false, launcher = false) =>
    invoke<{
      exitCode: number | null;
      timedOut: boolean;
      stdout: string;
      stderr: string;
      durationMs: number;
      interactive: boolean;
      inputSent: boolean;
      /** 异常秒退：退出码 0、运行不足 0.5 秒且无任何输出 */
      instantExit: boolean;
      /** 子进程 pid；0 = 未拿到 */
      pid: number;
      /** 模块四 · 深度 GUI 探针抓到的窗口像素；未开启或非 GUI 时为 null */
      pixels?: WindowPixels | null;
      /** G07 产物探活：超时驻留时读到的窗口标题（控制台程序为空） */
      windowTitle?: string | null;
    }>("run_exe_probe", {
      path,
      timeoutMs,
      input: input ?? null,
      deepProbe: deepProbe || null,
      launcher: launcher || null,
    }),
  /** 模块四 · 独立窗口像素探针：给一个 pid 抓一次窗口，判定空白/黑屏/白屏 */
  captureWindowPixels: (pid: number) => invoke<WindowPixels>("capture_window_pixels", { pid }),
  /** G07 产物探活统一裁决：一次调用返回 ok / 退出码 / 存活时长 / 窗口标题 / 原因 */
  probeArtifact: (path: string, timeoutMs = 3000, launcher = false) =>
    invoke<SmokeVerdict>("probe_artifact", { path, timeoutMs, launcher }),
  /** G02 桌面动作验证：动作前后截图按区域比对像素变化（rect = [x,y,w,h]） */
  verifyDesktopAction: (
    before: string,
    after: string,
    rect?: number[] | null,
    tolerance?: number,
  ) =>
    invoke<{ changed: boolean; ratio: number; reason: string }>("verify_desktop_action", {
      before,
      after,
      rect: rect ?? null,
      tolerance: tolerance ?? null,
    }),
  /** V8.3 眼 · UIA 语义快照：读窗口无障碍树，返回带 ref 的语义节点（只读） */
  desktopSnapshot: (app?: string, skeleton?: boolean) =>
    invoke<DesktopSnapshotDto>("desktop_snapshot", { app: app ?? null, skeleton: skeleton ?? false }),
  /** V8.3 眼 · 按名称查找语义节点（只读） */
  desktopFind: (name: string, app?: string) =>
    invoke<DesktopFindDto>("desktop_find", { name, app: app ?? null }),
  /** V8.3 手 · 按 ref 点击（底层；P2 接安全门后由工具层调用） */
  desktopClickRef: (reference: string) => invoke<DesktopActDto>("desktop_click_ref", { reference }),
  /** V8.3 手 · 按 ref 输入文本（底层；P2 接安全门后由工具层调用） */
  desktopTypeRef: (reference: string, text: string) =>
    invoke<DesktopActDto>("desktop_type_ref", { reference, text }),
  /** V8.6 眼 · 看图：截图（或指定图片）→ 视觉模型 → 界面文字 + 控件坐标 */
  desktopLook: (imagePath?: string, question?: string) =>
    invoke<DesktopLookDto>("desktop_look", {
      imagePath: imagePath ?? null,
      question: question ?? null,
    }),
  /** AI 自动测试：请求副大脑根据源码生成 stdin/stdout 测试用例（失败返回空 cases） */
  generateTestCases: (root: string, language: "cpp" | "python" | "html") =>
    invoke<{
      cases: Array<{ input: string; expectedOutput: string }>;
      usedBrain: boolean;
      note?: string;
    }>("generate_test_cases", { root, language }),
  /** 逐条运行测试用例：写入 stdin、捕获 stdout 与期望值比对 */
  runTestCases: (path: string, cases: Array<{ input: string; expectedOutput: string }>, timeoutMs?: number) =>
    invoke<{
      total: number;
      passed: number;
      failed: number;
      cases: Array<{
        input: string;
        expectedOutput: string;
        actualOutput: string;
        stderr?: string;
        passed: boolean;
        timedOut: boolean;
        exitCode: number | null;
      }>;
    }>("run_test_cases", { path, cases, timeoutMs: timeoutMs ?? null }),
  /** 站点清单（「切换模型」弹窗使用） */
  getWebSites: () => invoke<WebSitesPayload>("get_web_sites"),
  /** 一键添加网页：输入网址即注册为自定义站点并落盘（同域名复用，不重复添加） */
  addWebSite: (url: string) =>
    invoke<{ ok: boolean; existed: boolean; siteId: string; name: string; url: string }>(
      "add_web_site",
      { url },
    ),
  /** 删除自定义站点（内置站点豆包/DeepSeek 等不能删，返回 WEB_SITE_BUILTIN 错误码） */
  deleteWebSite: (siteId: string) =>
    invoke<{ ok: boolean; name: string; remaining: number }>("delete_web_site", { siteId }),
  /** 在右栏矩形内挂载（或切换站点）子 Webview；坐标为主窗口客户区逻辑像素；visible=启动屏/弹窗闸门（false 时原生层直接隐藏创建） */
  mountWebChat: (
    siteId: string | undefined,
    x: number,
    y: number,
    width: number,
    height: number,
    themeMode?: "dark" | "light" | "kid" | "off",
    visible?: boolean,
  ) =>
    invoke<{ ok: boolean; existed: boolean; siteId: string; url: string }>("mount_web_chat", {
      siteId: siteId ?? null,
      x,
      y,
      width,
      height,
      themeMode: themeMode ?? null,
      visible: visible ?? null,
    }),
  /** 仅更新子 Webview 矩形（右栏缩放时调用）；返回回读的**实际**矩形（含位置），用于判断是否真正落地 */
  setWebChatBounds: (x: number, y: number, width: number, height: number) =>
    invoke<{
      ok: boolean;
      mounted: boolean;
      x?: number;
      y?: number;
      width?: number;
      height?: number;
    }>("set_web_chat_bounds", {
      x,
      y,
      width,
      height,
    }),
  /** 显示/隐藏子 Webview（打开弹窗或离开工作台时隐藏，页面状态保留） */
  setWebChatVisible: (visible: boolean) =>
    invoke<{ ok: boolean; mounted: boolean; visible?: boolean }>("set_web_chat_visible", { visible }),
  /** 刷新右侧 AI 网页（内容空白/半截时手动重载） */
  reloadWebChat: () => invoke<{ ok: boolean; mounted: boolean }>("reload_web_chat"),
  /** 强制重新注入网页桥接脚本（不清空对话），RPA 选择器失效时一键救场 */
  reinjectWebBridge: () => invoke<{ ok: boolean; mounted: boolean; error?: string }>("reinject_web_bridge"),
  /** 降级切站前清空网页输入框（防止上一个站点的残留文本） */
  clearWebInput: () => invoke<{ ok: boolean; mounted: boolean; error?: string }>("clear_web_input"),
  /**
   * 网页输入框接管开关：开启后，用户在网页 AI 输入框手动发送会先被拦下，
   * 由平台完成需求分析/技能挂载后再把「协议 + 原话」统一发出。
   * 专业模式挂载时开启；开发者模式 / 未挂载时关闭。
   */
  setWebTakeover: (enabled: boolean) =>
    invoke<{ ok: boolean; mounted: boolean; enabled?: boolean; error?: string }>(
      "set_web_takeover",
      { enabled },
    ),
  /** 平台处理结束（发送 / 不发送 / 失败）后释放网页输入框的等待锁，允许发下一条 */
  releaseWebSubmitHold: () =>
    invoke<{ ok: boolean; mounted: boolean; error?: string }>("release_web_submit_hold"),
  sendWebPrompt: (text: string) =>
    invoke<{ ok: boolean; mode?: "direct" | "file"; chars?: number; parts?: number; file?: string }>(
      "send_web_prompt",
      { text },
    ),
  /** 截图转代码：弹出文件对话框选择本地图片；取消返回 null */
  pickImage: () => invoke<string | null>("pick_image"),
  /** 一键截屏：截取全屏并返回临时 PNG 路径 + 缩略图 dataURL */
  captureScreen: () => invoke<{ path: string; preview: string }>("capture_screen"),
  /** Craft 像素裁图：抓右侧已挂载网页的物理分辨率像素图（base64 data URI，供精确框选裁切） */
  captureWebPixels: () => invoke<CaptureWebPixels>("capture_web_pixels"),
  /** 右侧网页的屏幕原点与物理尺寸（滑块验证码自动拖拽的坐标换算） */
  webViewGeometry: () => invoke<WebViewGeometry>("web_view_geometry"),
  /** OS 级鼠标拖拽（拟人轨迹）：用于滑块验证码，仍走安全审批 */
  computerDrag: (x1: number, y1: number, x2: number, y2: number, durationMs?: number) =>
    invoke<DragResult>("computer_drag", {
      x1,
      y1,
      x2,
      y2,
      durationMs: durationMs ?? null,
    }),
  /** OS 级点击（SendInput 物理点击）：Rust 先弹安全审批，允许后才执行 */
  computerClick: (x: number, y: number, button: "left" | "right" | "middle" = "left") =>
    invoke<ClickResult>("computer_click", { x, y, button }),
  /** OS 级文本输入（SendInput Unicode，不依赖剪贴板）：走安全审批 */
  computerTypeText: (text: string) => invoke<KeyResult>("computer_type_text", { text }),
  /** OS 级单键按下（enter / tab / esc / f5 …）：走安全审批 */
  computerKeyPress: (key: string) => invoke<KeyResult>("computer_key_press", { key }),
  /** OS 级组合键（["ctrl","shift","t"]）：走安全审批 */
  computerKeyChord: (keys: string[]) => invoke<ChordResult>("computer_key_chord", { keys }),
  /** OS 级滚轮（dx 横向 / dy 纵向）：走安全审批 */
  computerMouseScroll: (dx: number, dy: number) =>
    invoke<KeyResult>("computer_mouse_scroll", { dx, dy }),
  /** OS 级窗口前置（按标题子串匹配）：走安全审批 */
  computerForegroundWindow: (titleContains: string) =>
    invoke<ForegroundResult>("computer_foreground_window", { titleContains }),
  /** OS 级剪贴板写入（Rust 原生 API，不受焦点/CSP 影响）：走安全审批 */
  computerClipboardWrite: (text: string) =>
    invoke<ClipboardResult>("computer_clipboard_write", { text }),
  /** 只读：当前鼠标位置（主屏物理像素） */
  computerMouseLocation: () => invoke<PointResult>("computer_mouse_location"),
  /** 只读：主屏分辨率（主屏物理像素） */
  computerMainDisplaySize: () => invoke<SizeResult>("computer_main_display_size"),
  /** Craft 像素裁图：把前端 canvas 裁切得到的 PNG（base64 data URI）弹「另存为」写盘 */
  savePixelPng: (dataUri: string, defaultName?: string) =>
    invoke<{ saved: boolean; path?: string }>("save_pixel_png", {
      dataUri,
      defaultName: defaultName ?? null,
    }),
  /** 截图转代码：把本地图片经 RPA 注入网页附件框并自动发送指令 */
  sendWebImage: (imagePath: string, prompt?: string) =>
    invoke<{ ok: boolean; fileName: string; bytes: number }>("send_web_image", {
      imagePath,
      prompt: prompt ?? null,
    }),
  /** 用系统默认浏览器打开外链（仅 http/https） */
  openUrl: (url: string) => invoke<void>("open_url", { url }),
  /** Qt 环境：读取已保存的 Qt MinGW 工具链路径（未配置返回 null） */
  getQtEnv: () => invoke<{ qtRoot: string } | null>("get_qt_env"),
  /** Qt 环境：校验并保存 Qt MinGW 工具链路径（如 C:\Qt\6.5.0\mingw_64） */
  saveQtEnv: (qtRoot: string) => invoke<{ qtRoot: string }>("save_qt_env", { qtRoot }),
  /** 第三方扩展环境：引导中心列表（OpenCV / FFmpeg） */
  getExtEnvs: () => invoke<ExtEnvInfo[]>("get_ext_envs"),
  /** 第三方扩展环境：严格校验并保存（自动修正时返回 corrected） */
  saveExtEnv: (lib: string, root: string) =>
    invoke<{ root: string; corrected?: string | null }>("save_ext_env", { lib, root }),
  /** 副脑 RPA 代发：结果经 web-ai-brain-reply 事件回传 */
  sendWebBrainPrompt: (prompt: string, timeoutMs?: number) =>
    invoke<{ ok: boolean }>("send_web_brain_prompt", { prompt, timeoutMs }),
  /** 自愈：提取网页精简 DOM（web-ai-dom 事件回传） */
  extractWebDom: () => invoke<{ ok: boolean }>("extract_web_dom"),
  /** 自愈：关闭右侧网页 webview（下次挂载按新选择器重建） */
  closeWebChat: () => invoke<{ ok: boolean }>("close_web_chat"),
  /** 后台 RPA 探测：拉起不可见 Webview 加载目标 URL（网页插件接入用，不占可见网页区） */
  spawnRpaProbe: (url: string, themeMode?: string | null) =>
    invoke<{ ok: boolean }>("spawn_rpa_probe", { url, themeMode: themeMode ?? null }),
  /** 后台 RPA 探测：在不可见 Webview 里提取精简 DOM（web-ai-dom 事件回传） */
  extractRpaDom: () => invoke<{ ok: boolean }>("extract_rpa_dom"),
  /** 后台 RPA 探测：关闭不可见 Webview（拿完结果 / 出错都调用，避免残留） */
  closeRpaProbe: () => invoke<{ ok: boolean }>("close_rpa_probe"),
  /** 本地 HTML 验收探针：隐藏 Webview 加载 file:// 页面并自动点击，结果经 probe-ui-result 事件回传 */
  spawnUiProbe: (htmlPath: string) =>
    invoke<{ ok: boolean }>("spawn_ui_probe", { htmlPath }),
  /** 关闭本地 HTML 验收探针 */
  closeUiProbe: () => invoke<{ ok: boolean }>("close_ui_probe"),
  /** 向前端子 Webview 注入任意 JS（主题 CSS 注入、bridge 方法调用等） */
  execWebviewScript: (script: string) =>
    invoke<{ ok: boolean; mounted: boolean; error?: string }>("exec_webview_script", { script }),
  /** 反自动化兜底：在指定逻辑坐标注入 OS 级真实输入（点击聚焦 + 回车键） */
  injectRealEnter: (x: number, y: number) => invoke<{ ok: boolean }>("inject_real_enter", { x, y }),
  /** 终极兜底：OS 级真实粘贴（写系统剪贴板 + 真实点击输入框 + Ctrl+V） */
  injectRealPaste: (x: number, y: number, text: string) =>
    invoke<{ ok: boolean }>("inject_real_paste", { x, y, text }),
  /** 自愈：副脑 API 根据 DOM 推导新选择器并落盘覆盖 */
  healSelector: (siteId: string, kind: "input" | "reply", dom: string) =>
    invoke<{ newSelector: string; oldSelector: string }>("heal_selector", { siteId, kind, dom }),
  /** 副脑扩展包：选择本地 JSON 并解析关键字段 */
  pickBrainPack: () =>
    invoke<{ baseUrl: string; model: string; apiKey: string; timeoutMs?: number } | null>(
      "pick_brain_pack",
    ),
  /** 手动兜底：读取系统剪贴板并提取 C++ 代码（中栏「从剪贴板读取代码」） */
  readClipboardCode: () => invoke<{ code: string; bytes: number }>("read_clipboard_code"),
  /** 剪贴板侦测开关（V9 功能③）：默认关；打开后后端才启动序列号侦测线程 */
  clipboardWatchSet: (enabled: boolean) => invoke<boolean>("clipboard_watch_set", { enabled }),
  /**
   * 手动/自动兜底：让网页桥接立即全页扫描代码块并通过 web-ai-code 回传。
   * @param skipValidate true = 跳过桥接的完整性校验（已知代码被截断时用，否则桥接会拒收，
   *   自动兜底永远抓不到东西）；false/缺省 = 保留校验（不确定是否完整时用）。
   */
  forceExtractWebCode: (skipValidate = false) =>
    invoke<{ ok: boolean }>("force_extract_web_code", { skipValidate }),
  getBrainConfig: () => invoke<BrainConfig>("get_brain_config"),
  saveBrainConfig: (config: BrainConfig) =>
    invoke<BrainConfig>("save_brain_config", { config }),
  /** 测试副大脑连通性：不抛错，用 ok=false + message 表示失败 */
  testBrainConnection: (config: BrainConfig) =>
    invoke<BrainConnection>("test_brain_connection", { config }),
  /** 拉取网关模型列表（GET {baseUrl}/models）；404 时返回 ok=false 的温和提示 */
  fetchGatewayModels: (baseUrl: string, apiKey: string) =>
    invoke<GatewayModels>("fetch_gateway_models", { baseUrl, apiKey }),
  /** 🎨 UI Cloner：截图或网址 → 设计令牌（Rust 原生，零新依赖）。
   *  imagePath 传本地截图绝对路径；url 传 http(s) 网址。二者给其一。
   *  成功时 tokens 含强约束注入块（tokensBlock），前端写入 designTokens 后随下次代码生成注入 System Prompt。 */
  analyzeUiStyle: (imagePath?: string | null, url?: string | null) =>
    invoke<UiStyleOutcome>("analyze_ui_style", {
      imagePath: imagePath ?? null,
      url: url ?? null,
    }),
  getModelStats: () => invoke<ModelStats>("get_model_stats"),
  /** 模型排名（交叉审查选备选模型、战绩排序共用） */
  getModelRank: () => invoke<ModelRankEntry[]>("get_model_rank"),
  /** 记录模型战绩：success / fixed / compile_fail / probe_fail / timeout / latency */
  recordModelStat: (
    model: string,
    event: "success" | "fixed" | "compile_fail" | "probe_fail" | "timeout" | "latency",
    latencyMs?: number,
  ) => invoke<ModelStat>("record_model_stat", { model, event, latencyMs: latencyMs ?? null }),
  resetModelStats: () => invoke<{ ok: boolean }>("reset_model_stats"),
  // ---- 联邦自进化（P1 采集 / P2 上行）：报告只落本地，默认不外发 ----
  /** 采集一份脱敏问题报告（写本地 pending，不发网络） */
  reportIssue: (args: {
    stage: string;
    errorClass: string;
    signature: string;
    detail?: string | null;
    repro?: unknown;
    fixAction?: { kind: string; applied: boolean; target?: string; description?: string } | null;
    usage?: unknown;
  }) =>
    invoke<FederationReport>("report_issue", {
      stage: args.stage,
      errorClass: args.errorClass,
      signature: args.signature,
      detail: args.detail ?? null,
      repro: args.repro ?? null,
      fixAction: args.fixAction ?? null,
      usage: args.usage ?? null,
    }),
  /** 联邦上报状态：待发送条数 + 通道是否已配置（不返回 token） */
  federationStatus: () => invoke<FederationStatus>("report_status"),
  /** 清空本地待发送报告 */
  clearPendingReports: () => invoke<number>("clear_pending_report_cache"),
  /** 立即上报（仅 report_config.json 已启用且配置完整时可用） */
  flushReportsNow: () =>
    invoke<{ sent: number; failed: number; remaining: number }>("flush_reports_now"),
  /** 保存反馈仓库上报配置（token 前后空白自动 trim） */
  saveReportConfig: (p: {
    enabled: boolean;
    owner: string;
    repo: string;
    token: string;
    endpoint?: string;
  }) => invoke<{ enabled: boolean; owner: string; repo: string; endpoint: string }>("save_report_config", p),
  /** 编译报错清洗：后端保证不抛错，失败时返回本地正则压缩结果 */
  squashErrors: (raw: string) => invoke<SquashResult>("squash_errors", { raw }),
  /** 多智体辩论：请审查员审查「代码 + 报错」；后端保证不抛错 */
  reviewCode: (code: string, error: string) =>
    invoke<ReviewResult>("review_code", { code, error }),
  /** 自举打包：在平台自身源码目录执行 npx tauri build */
  packageSelf: (root?: string) =>
    invoke<PackageResult>("package_self", { root: root ?? null }),
  /** 自举更新：写临时 bat → 静默安装新包 → 重启；后端启动脚本后立即退出当前进程 */
  applyBootstrapUpdate: (setupPath: string, appExePath?: string | null) =>
    invoke<void>("apply_bootstrap_update", { setupPath, appExePath: appExePath ?? null }),
  /** API 兜底生成：网页路由全部失败时直接调用保存的 OpenAI 兼容接口 */
  /** language 按当前技能传 cpp/python/html：H5 兜底必须生成 HTML，不能按 C++ 提取 */
  generateViaApi: (requirement: string, language?: string) =>
    invoke<ApiGenerateResult>("generate_via_api", { requirement, language }),
  /** Draft & Refine：网页碎片代码缝合（补全缺失的 </html>/括号），已完整时直通 */
  refineCode: (raw: string) =>
    invoke<RefineResult>("refine_code", { rawCode: raw }),
  /** P1 工具循环：带 OpenAI function calling 的副脑对话（后端只透传，工具由前端执行） */
  chatWithTools: (messages: unknown[], tools: unknown[], maxTokens?: number) =>
    invoke<ToolChatResult>("chat_with_tools", {
      messages,
      tools,
      maxTokens: maxTokens ?? null,
    }),
  /** P1 工具循环 · 开发者模式：走「开发者网关」配置（顶层 baseUrl/model/apiKey），
   *  不受 API 兜底开关限制；DevTerminal 需求经 toolRegistry 调 write_file / compile。 */
  devChatWithTools: (messages: unknown[], tools: unknown[], maxTokens?: number, model?: string) =>
    invoke<ToolChatResult>("dev_chat_with_tools", {
      messages,
      tools,
      maxTokens: maxTokens ?? null,
      model: model ?? null,
    }),
  /** 🚀 开发者模式：直连外脑网关生成代码（不受 API 兜底开关限制，按语言提取代码块）。
   * stage：分阶段路由标记（module=写码 / repair=修复轮），DSH 网关按此挑模型，外部网关忽略
   * model / persona：多智能体团队岗位覆盖 —— model 为空沿用网关 auto；persona 拼在 system 最前 */
  generateDevCode: (requirement: string, language: string, stage?: string, model?: string, persona?: string) =>
    invoke<ApiGenerateResult>("dev_generate_code", {
      requirement,
      language,
      stage: stage ?? null,
      model: model ?? null,
      persona: persona ?? null,
    }),
  /** 开发者模式：抓取远程仓库页面文本（http/https，Rust 端 reqwest 去标签后返回可读文本） */
  fetchUrlText: (url: string) => invoke<FetchUrlResult>("fetch_url_text", { url }),
  /** 🕷 WTE 引擎 内置无头浏览器（on-demand 工具 wte_fetch 的后端）：
   *  Rust 端用 std::process::Command 调 resources/bin/wte_hunter.exe（10s 强制超时、超时 kill）；
   *  二进制缺失时自动降级内置 HTTP 抓取，并在 degradedReason 里写明。 */
  wteFetch: (args: {
    url: string;
    waitForSelector?: string;
    extractJs?: string;
    output?: "markdown" | "text" | "html";
    timeoutSecs?: number;
  }) =>
    invoke<WteFetchResult>("wte_fetch", {
      url: args.url,
      waitForSelector: args.waitForSelector ?? null,
      extractJs: args.extractJs ?? null,
      output: args.output ?? null,
      timeoutSecs: args.timeoutSecs ?? null,
    }),
  /** V8.0 Skill 天梯热榜：拉取官方维护的 skill-rank.json 原始文本（no_proxy 直连，不剥 HTML，供 JSON.parse） */
  fetchRawText: (url: string) => invoke<FetchUrlResult>("fetch_raw_text", { url }),
  /** Skill 天梯热榜 · 随包内置榜单：读 resources/skill-rank.json（编译期内嵌，离线可用、零网络等待） */
  readBuiltinSkillRank: () => invoke<FetchUrlResult>("read_builtin_skill_rank"),
  /** 🎁 Token 福利：读取本地 JSON 库（活动列表 + 领取状态 + 连续天数 + 上次同步） */
  welfareLoad: () => invoke<WelfareLoadDto>("welfare_load"),
  /** 🎁 Token 福利：领取状态落盘（%APPDATA%/WebToExeLhm/welfare/state.json，原子写） */
  welfareSave: (claimed: Record<string, string>, streak: number, lastClaimDate: string) =>
    invoke<{ ok: boolean; path: string }>("welfare_save", {
      state: { claimed, streak, lastClaimDate },
    }),
  /** 🎁 Token 福利：原子领取（后端独占读写 store，自动推进连续天数，落 claims.json） */
  welfareClaim: (id: string) =>
    invoke<{ ok: boolean; already: boolean; streak: number; lastClaimDate: string }>(
      "welfare_claim",
      { id },
    ),
  /** 🎁 Token 福利：并发抓取全部福利源（真实 HTTP 核实活动是否在线，结果缓存落盘） */
  welfareSync: () => invoke<WelfareSyncDto>("welfare_sync"),
  /** 🎁 Token 福利：单条重新核实 */
  welfareVerify: (id: string) => invoke<WelfareProbeDto>("welfare_verify", { id }),
  /** 📡 Token 雷达（隐藏彩蛋）：抓白名单厂商官方页 → 本地免费池 LLM 提取 JSON →
   *  落盘 free_tokens.json → 合并回活动列表。安全红线：不抓 AIHOT；节流 300s。 */
  welfareRadar: () => invoke<WelfareRadarDto>("welfare_radar"),
  /** 🚀 V9.0 免费算力巡航引擎：实时状态（统计 + 健康/冷却节点 + 事件流） */
  cruiseStatus: () => invoke<CruiseStatusDto>("cruise_status"),
  /** 🚀 立即触发全网雷达扫描（GitHub/Gitee free-api → 解析 README → 探活入池），5 分钟节流 */
  cruiseScanNow: (force?: boolean) =>
    invoke<{
      ok: boolean;
      rate_limited?: boolean;
      retry_after_secs?: number;
      report?: { repos_scanned: number; new_found: number; new_verified: number };
    }>("cruise_scan_now", { force: force ?? false }),
  /** 🚀 手动探活冷却节点（传 id 探单个，不传复探全部发现池节点） */
  cruiseProbe: (node?: string) =>
    invoke<{ ok: boolean; recovered: number | boolean }>("cruise_probe", { node: node ?? null }),
  /** 🚀 拉取最近事件流（控制台实时滚动） */
  cruiseEvents: (limit?: number) =>
    invoke<{ events: CruiseEventDto[] }>("cruise_events", { limit: limit ?? 40 }),
  /** 🚀 自动领取福利：在网页 AI Webview 注入通用点击脚本，结果异步回传事件流 */
  cruiseClaim: (url?: string, selectorHint?: string, tokenId?: string) =>
    invoke<{
      ok: boolean;
      mounted?: boolean;
      pending?: boolean;
      hint?: string;
      error?: string;
      imported?: string | null;
    }>("cruise_claim", { url: url ?? null, selector_hint: selectorHint ?? null, token_id: tokenId ?? null }),
  /** 用户画像持久化：首次安装 Onboarding 问答采集（年纪/身份/用途/平台偏好），
   *  落盘 %APPDATA%/WebToExeLhm/profile.json，重启不丢。 */
  profileLoad: () => invoke<UserProfile>("profile_load"),
  profileSave: (profile: UserProfile) => invoke<{ ok: boolean }>("profile_save", { profile }),
  /** ccache 编译缓存偏好：读取 / 保存（默认关）。构建侧据此做确定性分派。 */
  ccacheGetPref: () => invoke<CcachePref>("ccache_get_pref"),
  ccacheSetPref: (pref: CcachePref) => invoke<{ ok: boolean }>("ccache_set_pref", { pref }),
  /** V8.0 生态王牌：prompts.chat 提示词库搜索（MCP 远程 HTTP 端点，无需 key、零体积增量）。
   *  纯 HTTP 无状态 JSON-RPC tools/call；limit 默认 10 上限 50；type/category/tag/cursor 可选。 */
  promptSearch: (args: {
    query: string;
    limit?: number;
    promptType?: string;
    category?: string;
    tag?: string;
    cursor?: string;
  }) =>
    invoke<PromptSearchResult>("prompt_search", {
      query: args.query,
      limit: args.limit ?? 10,
      promptType: args.promptType ?? null,
      category: args.category ?? null,
      tag: args.tag ?? null,
      cursor: args.cursor ?? null,
    }),
  /** 拉取单条提示词全文（MCP get_prompt）：搜索只回预览，存技能必须拿全文。
   *  slug 优先、id 兜底；失败 ok=false，前端降级用 contentPreview。 */
  promptGet: (args: { slug: string; id?: string }) =>
    invoke<PromptGetResult>("prompt_get", { slug: args.slug, id: args.id ?? null }),
  /** V8.0 安全网关：主脑调键鼠动作时 Rust 挂起并发 security://approval 事件；
   *  用户点【允许/拒绝】后回传一次性 Token（opId = 事件里的 op_id），底层才真正执行。
   *  注意：本命令不上 toolRegistry——主脑永远拿不到 token。 */
  securityResolve: (opId: string, approve: boolean, token: string) =>
    invoke<void>("security_resolve", { opId, approve, token }),
  /** 同步「权限审批级别」到 Rust 安全网关：full = 常规操作不再弹确认框
   *  （删除 / 结束进程 / 写注册表仍逐个确认；系统目录由底层路径红线硬拦截）。 */
  securitySetPermission: (level: "manual" | "auto" | "full") =>
    invoke<void>("security_set_permission", { level }),
  /** Scrapling 兜底引擎：抓取当前页面并返回代码块/文本（mode 默认 markdown；自动兜底传 code） */
  fetchViaScrapling: (url: string, mode: string) =>
    invoke<ScraplingFetchResult>("fetch_via_scrapling", { url, mode }),
  /** Scrapling 兜底引擎：ping /health（设置页连通性指示灯 / 启动预检） */
  scraplingHealth: () => invoke<ScraplingHealth>("scrapling_health"),
  /** 统一采集能力矩阵：10 个开源采集项目 + 内置引擎的可用状态与安装提示。 */
  webCapabilities: (force?: boolean) =>
    invoke<{
      engines: Array<{
        id: string;
        name: string;
        kind: string;
        available: boolean;
        oneLine: string;
        bestFor: string[];
        installHint: string;
        license: string;
        repo: string;
      }>;
      recommended: string;
      python: string | null;
    }>("web_capabilities", { force }),
  /** 统一采集入口：auto 自动选择已可用引擎，返回 markdown/text/html/code/json。 */
  webAcquire: (args: {
    url: string;
    engine?: string;
    mode?: "markdown" | "text" | "html" | "code" | "browser" | "stealth";
    examples?: string[];
    timeoutSecs?: number;
  }) =>
    invoke<{
      ok: boolean;
      engine: string;
      engineName: string;
      url: string;
      contentType: string;
      content: string;
      title: string | null;
      truncated: boolean;
      elapsedMs: number;
      degradedReason: string | null;
      notes: string[];
    }>("web_acquire", {
      url: args.url,
      engine: args.engine,
      mode: args.mode,
      examples: args.examples,
      timeoutSecs: args.timeoutSecs,
    }),
  /** book-to-skill 抽取：PDF/EPUB/DOCX/HTML/TXT → 章节文件，返回章节索引，供按需读取。 */
  bookExtract: (path: string, outDir?: string) =>
    invoke<BookExtractResult>("book_extract", { path, outDir: outDir ?? null }),
  /** 知识通道：在项目根内写任意文本文件（SKILL.md / chapters / 索引），受根目录约束。 */
  writeTextFile: (
    root: string,
    path: string,
    content: string,
    append?: boolean,
    /** A 级守卫：本轮 read_file 过的相对路径；传数组＝严格模式 */
    readPaths?: string[],
  ) =>
    invoke<{ path: string; bytes: number; created: boolean; backup?: string }>("write_text_file", {
      root,
      path,
      content,
      append: append ?? null,
      readPaths: readPaths ?? null,
    }),
  /** 10 个 Windows 效率工具的安装与接入状态（cli / gui / duplicate）。 */
  externalToolsProbe: () => invoke<ExternalToolStatus[]>("external_tools_probe"),
  /** Everything 文件名/路径搜索（需要 es.exe；毫秒级、只读）。 */
  everythingSearch: (query: string, limit?: number) =>
    invoke<EverythingResult>("everything_search", { query, limit: limit ?? null }),
  /** Upscayl 本地 AI 放大（调用 realesrgan-ncnn-vulkan，图片不出本机）。 */
  upscaleImage: (input: string, output?: string, scale?: number, model?: string) =>
    invoke<UpscaleResult>("upscale_image", {
      input,
      output: output ?? null,
      scale: scale ?? null,
      model: model ?? null,
    }),
  /** Tailscale 只读状态（BackendState / 本机 IP / 节点在线数）。 */
  tailscaleStatus: () => invoke<TailscaleStatus>("tailscale_status"),
  /** 读取当前网页聊天 Webview 的真实 URL（Scrapling 兜底抓「当前页」用；未挂载返回空串） */
  getWebChatUrl: () => invoke<string>("get_web_chat_url"),
  /** M2 语法预检门禁：g++ -fsyntax-only 逐文件快检（<1s），只拦确定语法错误，工具链异常一律放行 */
  syntaxCheck: (root: string) =>
    invoke<SyntaxReport>("syntax_check", { root }),
  /** 需求路由：后端保证不抛错，副大脑不可用时按本地关键词兜底 */
  routePrompt: (requirement: string) =>
    invoke<RouteResult>("route_prompt", { requirement }),
  /** 第三层：副脑意图路由（强制 JSON 判断；副脑不可用回退本地关键词）
   * context：之前几轮的真实需求（对话上下文），仅供副脑消歧义（如「刚才那个方案」）。 */
  routeIntent: (requirement: string, context?: string) =>
    invoke<IntentResult>("route_intent", { requirement, context: context ?? null }),
  /** 免 Key 免费池意图兜底（方案①）：副脑不可用/未命中语言时，免费池静默判断用户意图。
   * 零成本、免配置、永不抛错（失败静默回退本地关键词）。 */
  freePoolIntent: (requirement: string, context?: string) =>
    invoke<IntentResult>("free_pool_intent", { requirement, context: context ?? null }),
  getAppInfo: () => invoke<{ version: string; platform: string }>("get_app_info"),
  /** V6.0 主脑入口：登记任务并发射 orchestrator://log 接管事件（taskStore 用） */
  orchestratorStart: (taskId: string, prompt: string, root: string) =>
    invoke<{ taskId: string; accepted: boolean }>("orchestrator_start", {
      taskId,
      prompt,
      root,
    }),
  /** 取消一个正在运行的主脑任务（置取消标志，后续主脑循环熔断） */
  orchestratorCancel: (taskId: string) =>
    invoke<boolean>("orchestrator_cancel", { taskId }),
  /**
   * 主脑推理中途提问（ask_user）回传：把用户选择交给后端，恢复被暂停的主脑循环。
   * 契约：id = orchestrator://ask_user 事件里的 id；choice = 点选的 phrase 或自由文本。
   * 空串 = 用户取消/跳过，由后端决定重问或继续。
   */
  resolveAskUser: (id: string, choice: string) =>
    invoke<{ ok: boolean }>("resolve_ask_user", { id, choice }),
  /**
   * 切换「运行时」窗口图标（任务栏 / 窗口左上角 / Alt+Tab）：
   * kid=粉色、dev=亮蓝、pro（专业/正常）=深蓝。
   * 只改运行中窗口，绝不修改桌面 .lnk 快捷方式。
   */
  setRuntimeIcon: (mode: "kid" | "pro" | "dev") =>
    invoke<{ ok: boolean }>("set_app_runtime_icon", { mode }),
  /** 选择一张 PNG 作为应用图标：转多尺寸 ICO 写入 <root>/assets/app.ico，下次构建自动注入 exe。
   *  返回 null = 用户取消；ok=false + error = 选图后处理失败。 */
  pickAppIcon: (root: string) =>
    invoke<{
      ok: boolean;
      icoPath: string | null;
      bytes: number;
      sizes: number[];
      canceled: boolean;
      error: string | null;
    } | null>("pick_app_icon", { root }),
  /** 选择一张 PNG 作为 Web 桌面应用的启动屏：校验后写入 <root>/assets/splash.png，
   *  下次 H5→exe 构建以 RCDATA 内嵌，启动器先显示再拉起浏览器。
   *  返回 null = 用户取消；ok=false + error = 选图后处理失败。 */
  pickAppSplash: (root: string) =>
    invoke<{
      ok: boolean;
      pngPath: string | null;
      bytes: number;
      canceled: boolean;
      error: string | null;
    } | null>("pick_app_splash", { root }),
  clearCache: () => invoke<{ ok: boolean; freedBytes: number }>("clear_cache"),
  /** V9.0 最小挂机：托盘忙/闲状态（兼容入口，内部等价 begin/finish）。 */
  traySetBusy: (busy: boolean, label?: string) =>
    invoke<void>("tray_set_busy", { busy, label: label ?? null }),
  /** V9.0 最小挂机：任务完成系统通知。尽力而为，失败不抛。 */
  notifyDone: (title: string, body: string) => invoke<void>("notify_done", { title, body }),
  /** 托盘挂机状态机快照（idle/queued/running + 队列/运行数） */
  trayStateGet: () => invoke<TraySnapshot>("tray_state_get"),
  /** 任务入队（还没开跑） */
  trayTaskPush: (label?: string) =>
    invoke<TraySnapshot>("tray_task_push", { label: label ?? null }),
  /** 任务真正开跑（id 用于配对 finish） */
  trayTaskBegin: (id: string, label?: string) =>
    invoke<TraySnapshot>("tray_task_begin", { id, label: label ?? null }),
  /** 任务收尾：出队 + 可选完成通知 */
  trayTaskFinish: (id: string, ok: boolean, title?: string, body?: string, notify = true) =>
    invoke<TraySnapshot>("tray_task_finish", {
      id,
      ok,
      title: title ?? null,
      body: body ?? null,
      notify,
    }),
  /** 设置/清空托盘 tooltip 的「当前任务」文案（只影响提示，不改变排队相位）。
   *  主脑写码 / 对话 / 桌面操作等未走挂机队列的长任务用它把进度显示在托盘。 */
  traySetTask: (label?: string | null) =>
    invoke<TraySnapshot>("tray_set_task", { label: label ?? null }),
  /** 最近打开的项目列表（工作区记忆） */
  getRecentProjects: () => invoke<RecentProject[]>("get_recent_projects"),
  /** 记录一次项目打开/状态更新（同路径去重上移；note 为空时保留旧状态） */
  recordProjectOpen: (path: string, skill: string, note: string) =>
    invoke<void>("record_project_open", { path, skill, note }),
  /** 开发者自举：读取/保存配置（开关 + 绑定源码根） */
  getBootstrapConfig: () => invoke<BootstrapConfig>("get_bootstrap_config"),
  saveBootstrapConfig: (config: BootstrapConfig) =>
    invoke<BootstrapConfig>("save_bootstrap_config", { config }),
  /** 安全打补丁：先备份 .bak 再写入源码根内的相对路径 */
  bootstrapApplyPatches: (root: string, patches: BootstrapPatch[]) =>
    invoke<BootstrapApplyResult>("bootstrap_apply_patches", { root, patches }),
  /** 编译失败回滚：用 .bak 还原指定文件 */
  bootstrapRollback: (root: string, paths: string[]) =>
    invoke<string[]>("bootstrap_rollback", { root, paths }),
  /** 读取源码根内的文件片段作为 AI 上下文（单文件上限 256KB） */
  bootstrapReadFiles: (root: string, paths: string[]) =>
    invoke<BootstrapSourceFile[]>("bootstrap_read_files", { root, paths }),
  /** 把修复 Prompt 发给副大脑，返回原始 Markdown（含 ```rust/ts 文件名 代码块） */
  bootstrapAskAi: (prompt: string) => invoke<string>("bootstrap_ask_ai", { prompt }),
  /** 模块二 · Rust 补丁：读文件 → 应用 SEARCH/REPLACE → 成功回写。
   *  backup=true（源码自举域）时，写入前先快照原始内容到自举沙箱，供 rollbackSelfPatch 一键还原。 */
  applySearchReplace: (root: string, path: string, patchText: string, backup = false) =>
    invoke<RustApplyPatchResult>("apply_search_replace", {
      root,
      path,
      patchText,
      backup,
    }),
  /** Self-Improving 级别四 · 自举沙箱：把平台自身源码文件还原到最近一次自改前的快照。 */
  rollbackSelfPatch: (root: string, path: string) =>
    invoke<{ ok: boolean; path: string; restoredBytes: number }>("rollback_self_patch", {
      root,
      path,
    }),
  /** 环境自治部署：授权后端下载并部署缺失依赖/大模型（进度经 env://install-progress 事件回传）。
   *  ok=false + error = 下载/部署失败；canceled=true = 用户中途取消；降级走 close，不触发本命令。 */
  installMissingEnv: (libName: string) =>
    invoke<{ ok: boolean; libName: string; error?: string; canceled?: boolean }>(
      "install_missing_env",
      { libName },
    ),
  /** V6.5 环境全自动供给：返回全部已部署依赖库 + 工具链可用状态（主脑 check_env 数据源） */
  envScan: () =>
    invoke<
      Array<{
        id: string;
        kind: "lib" | "toolchain";
        present: boolean;
        version?: string;
        includeDir?: string;
      }>
    >("env_scan"),
  /** 环境自治部署：为 Whisper 等大模型选择本地模型文件（.bin / .gguf / .onnx / .pt 等）。
   *  返回 null = 用户取消；ok=false + error = 选择后处理失败。 */
  pickModelFile: (libName?: string) =>
    invoke<{
      ok: boolean;
      path: string | null;
      name: string | null;
      bytes: number;
      canceled: boolean;
      error: string | null;
    } | null>("pick_model_file", { libName: libName ?? null }),
  /** 记忆管理 Agent：读取三本长期记忆库（env / prefs / fixes） */
  memoryLoad: () => invoke<MemoryBundle>("memory_load"),
  /** 记忆管理 Agent：记录一条环境经验（已部署的第三方库 → 路径），返回当前条数 */
  memoryRememberEnv: (lib: string, path: string, project: string) =>
    invoke<number>("memory_remember_env", { lib, path, project }),
  /** 记忆管理 Agent：记录一条用户偏好，返回当前条数 */
  memoryRememberPref: (key: string, value: string) =>
    invoke<number>("memory_remember_pref", { key, value }),
  /** 记忆管理 Agent：记录一条「报错 → 解决方案」，返回当前条数 */
  memoryRememberFix: (error: string, fix: string, req?: string) =>
    invoke<number>("memory_remember_fix", { error, fix, req: req ?? null }),
  /** 记忆管理 Agent：扫描项目内已部署的库目录并沉淀成环境经验，返回新增条数 */
  memoryCaptureEnv: (root: string) => invoke<number>("memory_capture_env", { root }),
  /** 记忆管理 Agent：删除一条用户偏好，返回剩余条数 */
  memoryRemovePref: (key: string) => invoke<number>("memory_remove_pref", { key }),
  /** 记忆管理 Agent：删除一条踩坑修复，返回剩余条数 */
  memoryRemoveFix: (error: string) => invoke<number>("memory_remove_fix", { error }),
  /** 记忆管理 Agent：删除一条环境经验（按库名），返回剩余条数 */
  memoryRemoveEnv: (lib: string) => invoke<number>("memory_remove_env", { lib }),
  /** 记忆管理 Agent：一键清空记忆库（env | prefs | fixes | all） */
  memoryClear: (kind: string) => invoke<void>("memory_clear", { kind }),
};

/** 环境经验：某个第三方库部署在哪个目录 */
export interface EnvMemory {
  lib: string;
  path: string;
  project: string;
  ts: number;
}

/** 用户偏好：键值对（UI 风格 / 语言 / 参数等） */
export interface PrefMemory {
  key: string;
  value: string;
  ts: number;
}

/** 踩坑修复：报错特征 → 生效的修复要点 */
export interface FixMemory {
  error: string;
  fix: string;
  /** Self-Improving 级别一：触发修复的用户需求（旧库可能为空） */
  req?: string;
  ts: number;
}

/** 三本长期记忆库快照 */
export interface MemoryBundle {
  env: EnvMemory[];
  prefs: PrefMemory[];
  fixes: FixMemory[];
}

/** 🎨 UI Cloner 设计令牌（Rust 后端 analyze_ui_style 返回，camelCase） */
export interface UiStyleTokens {
  primaryColor: string;
  bgColor: string;
  textColor: string;
  accentGradient: string;
  borderRadius: string;
  fontFamily: string;
  fontSize: string;
  darkMode: boolean;
  spacing: string;
  layoutHint: string;
  summary: string;
  /** 强约束注入块（agent.ts 拼进 System Prompt 的「界面设计规范 · 强制」） */
  tokensBlock: string;
}

/** 🎨 UI Cloner 结果（ok=false 时 tokens 为 null，message 带原因） */
export interface UiStyleOutcome {
  ok: boolean;
  tokens: UiStyleTokens | null;
  raw: string;
  source: string;
  message: string;
}

/** 用户画像（首次安装 Onboarding 问答采集，可选填写） */
export interface UserProfile {
  /** 年龄段："0-9" | "10-17" | "18-30" | "31-60" | "60+" */
  age: string | null;
  /** 身份："student" | "developer" | "professional" | "casual" */
  role: string | null;
  /** 主要用途："play" | "learn" | "game_dev" | "software_dev" | "coding" */
  usage: string | null;
  /** 平台偏好："web" | "desktop" | "mobile" */
  platform: string | null;
  /** 采集时间（ISO 8601） */
  createdAt: string | null;
  /** 是否已完成画像 */
  done: boolean;
}

/** ccache 编译缓存偏好（ccache 能力阶段 2/3；默认关，路径可回滚）。
 *  落盘 %APPDATA%/WebToExeLhm/ccache.json。构建侧据此做确定性分派（agent 只读结果，不靠提示词命中）。 */
export interface CcachePref {
  /** 是否启用编译缓存（默认 false）。 */
  enabled: boolean;
  /** 最近一次自检结果："hit" | "miss"；null 表示尚未自检。 */
  lastSelftest: string | null;
  /** 自检时间戳（ISO 8601，审计用）。 */
  lastSelftestAt: string | null;
}

/**
 * 汇总「当前项目 + 最近项目」dist/ 下的全部产物。
 * 每个游戏/软件都是独立项目目录，只扫当前项目必然只看到一个，
 * 所以产物列表（左栏 + 儿童模式游戏大厅）统一走这里，按修改时间倒序。
 */
export async function listAllArtifacts(currentRoot?: string | null): Promise<Artifact[]> {
  const roots = new Set<string>();
  if (currentRoot && currentRoot.trim()) roots.add(currentRoot);
  try {
    for (const r of await api.getRecentProjects()) roots.add(r.path);
  } catch {
    // 工作区记忆不可读时只看当前项目
  }
  const all: Artifact[] = [];
  await Promise.all(
    [...roots].map(async (root) => {
      try {
        const list = await api.listArtifacts(root);
        for (const a of list) all.push({ ...a, root });
      } catch {
        // 项目已被删除 / 不可访问：跳过，不影响其它项目
      }
    }),
  );
  return all.sort((a, b) => b.modifiedMs - a.modifiedMs);
}
