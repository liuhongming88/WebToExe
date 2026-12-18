// 后端 IPC 的 DTO / 配置类型集中定义（由 invoke.ts 统一 re-export）。
import type { IntentTaskDraft } from "../utils/intentUnderstanding";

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

/** OpenMotion 外部引擎状态（openmotion.rs / OpenMotionStatus） */
export interface OpenMotionStatus {
  root: string;
  configured: boolean;
  valid: boolean;
  nodePath: string;
  nodeVersion: string;
  nodeOk: boolean;
  depsInstalled: boolean;
  kitRegistered: boolean;
  serviceUp: boolean;
  running: boolean;
  mounted: boolean;
  serverId: string;
  mcpUrl: string;
  /**
   * 本地渲染三件套探测（ffmpeg / ffprobe / Chrome）。
   * `depsInstalled`（npm ci 完成）不等于能出片——实测 ffmpeg 不在 PATH 时 render 直接失败，
   * 所以面板上的「渲染」一栏以 ready 为准。
   */
  renderDeps?: { ffmpeg: string; ffprobe: string; chrome: string; ready: boolean };
  hint: string;
}

/** 托盘任务最近完成记录（后端 tray_idle.rs / FinishedTask） */
export interface TrayFinishedTask {
  label: string;
  ok: boolean;
  /** Unix 毫秒 */
  atMs: number;
}

/** 托盘挂机状态机快照（后端 tray_idle.rs / TraySnapshot） */
export interface TraySnapshot {
  phase: "idle" | "queued" | "running";
  queued: number;
  running: number;
  label: string | null;
  finished: number;
  recent: TrayFinishedTask[];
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
  /** 调试开关「随机池」：开启后免费网关 auto 调度把 28 个免费模型随机打散，避免集中 429 */
  freePoolShuffle?: boolean;
  /** 免费算力来源（2026-12-17）：
   *  direct（默认）= 无 Key 时后端直连 Pollinations/OVH 境外匿名池（老行为）；
   *  gateway = 无 Key 时改落本地 8787 网关，免费算力由网关统一调度（预算/熔断/记账生效）。 */
  freePoolMode?: "direct" | "gateway" | "";
  /** 语义召回用的向量嵌入模型名（走 apiFallback 的 baseUrl+apiKey，端点 /embeddings）；留空=未启用向量召回 */
  embeddingModel?: string;
  /** 关闭模型思考链（reasoning）：推理模型（商汤 sensenova-6.8 等）只回思考、正文迟迟不来时勾选。
   *  后端对 OpenAI 通道带 reasoning_effort:none 尝试禁用；网关不支持则忽略（content stall 兜底不无限等）。 */
  disableReasoning?: boolean;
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

/** 一条福利活动。 */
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

/** welfare_load 返回：活动列表 + 扫描时间 + 落盘路径 */
export interface WelfareLoadDto {
  campaigns: WelfareCampaignDto[];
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

/** welfare_radar 返回：抓厂商官方页 → 本地 LLM 提取 JSON → 更新活动列表。 */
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
  /** 自动同步免费模型目录后已入池的模型数 */
  synced: number;
  /** 距上次成功同步秒数（u64::MAX = 从未成功） */
  seconds_since_last_sync: number;
  seconds_since_last_scan: number;
  scan_allowed: boolean;
  events: CruiseEventDto[];
}

/** V9.0 巡航发现池 · 免 Token API 端点（爬取结果明细） */
export interface CruiseEndpointDto {
  id: string;
  name: string;
  /** 完整 chat/completions 地址 */
  endpoint: string;
  /** /v1/models 探活地址 */
  modelsUrl: string;
  source: string;
  /** 是否带 Key（Key 只以 DPAPI 密文保存在保险箱，前端只知有/无） */
  hasKey: boolean;
  foundAt: string;
  /** true = 探活通过并已自动并入模型池 */
  verified: boolean;
  /** 来源仓库（展示用） */
  repo: string;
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
  /**
   * 磁盘原文 sha256（对完整文件算，不随 code 截断变化）。
   * 写回时当 CAS 期望值传回后端：读到之后别人先改过 → 拒绝写入，不会静默覆盖。
   * 老后端/读失败时为空串，等价于不校验。
   */
  sha?: string;
}

export interface SourceBundle {
  files: SourceFileInfo[];
  totalBytes: number;
  /** 源码总量超过 512 KB，已按文件顺序截断 */
  truncated: boolean;
}

/** 本地语义代码索引的最佳命中块（每个文件保留得分最高的一块） */
export interface CodeIndexHit {
  path: string;
  line: number;
  endLine: number;
  score: number;
  excerpt: string;
  symbols: string[];
}

export interface CodeIndexSearch {
  files: string[];
  hits: CodeIndexHit[];
  indexedFiles: number;
  indexedChunks: number;
  reusedFiles: number;
  cacheHit: boolean;
  truncated: boolean;
}

/** 项目文件树节点（list_project_files）：只含路径、字节数与修改时间，内容按需读取 */
export interface ProjectFileEntry {
  path: string;
  bytes: number;
  /** 最后修改时间（Unix 毫秒）；0 = 读不到。网页实时预览用它判断项目是否变化 */
  mtimeMs: number;
}

/** 文件树 CRUD 结果（create_project_dir / delete_project_path / rename_project_path） */
export interface PathOpResult {
  path: string;
  /** "file" | "dir" */
  kind: string;
}

/** 快照文件内容（read_snapshot_file）：Diff 审阅左栏，present=false 表示该轮还没有此文件 */
export interface SnapshotFileContent {
  path: string;
  present: boolean;
  code: string;
}

/** 全局搜索命中行（grep_project）：路径为项目相对路径 */
export interface GrepHit {
  path: string;
  line: number;
  text: string;
}

/** 全局搜索结果（命令面板「全局搜索」） */
export interface GrepResult {
  hits: GrepHit[];
  filesScanned: number;
  truncated: boolean;
}

/** 项目目录体检结果：选完目录就知道它是不是真的「项目源码目录」 */
export interface RootProbe {
  exists: boolean;
  sourceFiles: number;
  topEntries: number;
  preview: string[];
  /** 递归源码文件名样本（最多 12 项，相对项目根的路径）；用于判项目主体语言 */
  sourceSample?: string[];
  /** 按顶层目录聚合的源码文件数（最多 12 组，降序）；用于分析前给出项目骨架 */
  topDirs?: Array<{ path: string; files: number }>;
  looksLikeInstallDir: boolean;
  /** 是否是平台自身源码目录（app/ 或仓库根）：不能作为构建项目根 */
  looksLikePlatformSource?: boolean;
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
  /**
   * brain = 副脑判断；local = 本地关键词兜底；free-pool = 免 Key 免费池兜底（方案①）；
   * web-ai = 用户已挂载的网页 AI 兜底（独立真实通道，不得冒充副脑）。
   */
  source: "brain" | "local" | "free-pool" | "web-ai";
  /** code = 写程序；chat = 纯文字回复；analyze = 检查现有代码；desktop = 操作真实桌面/窗口/键鼠 */
  intent_type: "code" | "chat" | "analyze" | "research" | "desktop";
  /** cpp | html | python | ""（仅 code 时有意义） */
  language: "cpp" | "html" | "python" | "";
  /** console | gui | web | mobile | dashboard | ""（细分交付形态） */
  ui_type: "console" | "gui" | "web" | "mobile" | "dashboard" | "";
  /** WHAT 功能域语义：game|tool|data|network|vision|audio|""（副脑先判「做什么」，再推技术栈） */
  domain: "game" | "tool" | "data" | "network" | "vision" | "audio" | "";
  /** 动作语义：create|modify|build|analyze|delete|move|chat|question|lookup|research|""（副脑判断「用户要我执行什么动作」） */
  action: string;
  /** 动作对象：用户要操作的文件/路径/元素/产品名，无则空 */
  target: string;
  /** 需要澄清时副脑给出的追问（≤60字），无则空 */
  clarify_question: string;
  /** 置信度 0-100：<70 触发需求澄清弹窗（Grill-Me），不直接发主脑 */
  confidence: number;
  /** 意图 Agent 补充：一句话目标（仅网页 AI / Agent 通道返回） */
  goal?: string;
  /** 意图 Agent 补充：用户明说的功能点 */
  features?: string[];
  /** 意图 Agent 补充：用户明说的约束（离线 / 单文件 / 深色…） */
  constraints?: string[];
  /** 意图 Agent 补充：仍缺失的槽位（content / deliverable / target / features） */
  missing_slots?: string[];
  /** 真实多步骤任务草稿；普通单步请求为空或不返回。 */
  tasks?: IntentTaskDraft[];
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
  /** 实际扫描的项目根（回传真实路径，防止「以为在扫源码、实则扫安装目录」） */
  root?: string;
  /** 源码文件数（显式回传，前端可据此判断扫描是否落空） */
  sourceFiles?: number;
  /** 命中的顶层目录（如 app/src、app/src-tauri） */
  topDirs?: string[];
}

/** 单语言统计（文件数 + 行数） */
export interface LangStat {
  ext: string;
  files: number;
  lines: number;
}

/** 自检流水线确定性统计：文件数 / 行数 / 字节 / 语言分布 */
export interface AuditStats {
  root: string;
  files: number;
  lines: number;
  bytes: number;
  languages: LangStat[];
  generatedAtMs: number;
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
  /** 批次 4 · 触发权限位：manual / auto / both（缺省 both） */
  invocation: string;
}

/** 领域专家（后端 experts.rs 下发，summon_expert / @ 召唤候选） */
export interface ExpertMeta {
  slug: string;
  name: string;
  description: string;
  division: string;
  prompt: string;
}

/** 专家团成员（后端 experts.rs 下发） */
export interface ExpertTeamMember {
  expert: string;
  duty: string;
}

/** 内置专家团（后端 experts.rs 下发，summon_expert_team 召唤候选） */
export interface ExpertTeam {
  id: string;
  name: string;
  description: string;
  goal: string;
  members: ExpertTeamMember[];
  delivery: string;
}

/** 专家名册目录（list_experts 一次性下发） */
export interface ExpertCatalog {
  experts: ExpertMeta[];
  teams: ExpertTeam[];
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

// ---------- 技能大脑（V9.6）子技能仓库目录元数据（Rust 只列目录+解析 frontmatter，打分在 TS 侧） ----------

/** 子技能仓库单条目（gamedev / eng / shortdrama 下的一个技能目录） */
export interface SubSkillMeta {
  id: string;
  /** 仓库名：gamedev | eng | shortdrama */
  repo: string;
  title: string;
  description: string;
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

/** L7 自举进化会话（后端 EvolveSession，camelCase） */
export interface EvolveSession {
  id: string;
  /** cloning | mutating | compiling | testing | packaging | awaiting_approval | applying | applied | failed_rolled_back | rejected | failed */
  state: string;
  brief: string;
  sessionDir: string;
  repoDir: string;
  targetDir: string;
  patchZip?: string | null;
  result?: string | null;
  error?: string | null;
  createdAt: number;
  updatedAt: number;
  mutateRounds: number;
}

/** 沙箱内变异编译/测试/前端构建的结构化结果（CompileOutcome） */
export interface EvolveCompileOutcome {
  ok: boolean;
  stage: string;
  exitCode?: number | null;
  tail: string;
}

/** evolve://log 单行流式日志 */
export interface EvolveLogLine {
  stage: string;
  stream: string;
  line: string;
}

/** evolve://approval 最高级别通知载荷 */
export interface EvolveApprovalPayload {
  session: EvolveSession;
  message: string;
}

/** 启动器写回的进化结果（*.result.json） */
export interface EvolveResult {
  sessionId?: string;
  ok: boolean;
  message: string;
  ts?: number;
}

/** 自动进化回路（evolve_auto_run）收尾报告 */
export interface EvolveAutoReport {
  sessionId: string;
  ok: boolean;
  steps: number;
  edits: number;
  lastCheckOk: boolean;
  summary: string;
  lastError: string | null;
  patchZip: string | null;
  state: string;
}

/** 自进化预检（evolve_preflight）：点「自动进化」前先问清环境是否就绪 */
export interface EvolvePreflight {
  sourceRoot: string | null;
  gitOk: boolean;
  cargoOk: boolean;
  nodeOk: boolean;
  sessionState: string | null;
  sessionBrief: string | null;
  canAutoRun: boolean;
  blockers: string[];
}

/** 自动回路最近一次收尾报告（evolve_last_auto，落 evolve/last_auto.json） */
export interface EvolveLastAuto {
  sessionId: string;
  brief: string;
  ok: boolean;
  steps: number;
  edits: number;
  summary: string;
  lastError: string | null;
  patchZip: string | null;
  state: string;
  finishedAt: number;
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
  /** 支持的模式：Invoke / Value / Toggle / ExpandCollapse / Select */
  actions: string[];
}

export interface DesktopSnapshotDto {
  snapshotId: string;
  app: string;
  /** V9.4 目标窗口 HWND 数值：多窗口消歧时用它钉住窗口 */
  windowId: number;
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
  /** V9.4 动作后等待：实际等待毫秒（未等待=0） */
  waitedMs: number;
  /** V9.4 动作后等待：是否观察到钉住窗口界面变化 */
  uiChanged: boolean;
  /** P1-6 三级兜底：实际生效路径 uia / retry / pointer / keyboard */
  via: "uia" | "retry" | "pointer" | "keyboard" | string;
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
export type PluginRuntime = "node" | "deno" | "bun" | "exe" | "none" | "builtin";
export type PluginSignatureStatus = "builtin" | "verified" | "local" | "unsigned";

export interface PluginPermissions {
  network?: boolean;
  data?: { read?: boolean; write?: boolean };
  fs?: { read?: boolean; write?: boolean };
  spawn?: boolean;
  events?: string[];
  listen?: { host?: string; port?: number | [number, number] };
}

/** 插件清单项（契约 §3.3 + manifest.author 仅供展示，不代表签名） */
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
  /** 插件作者（来自 manifest.author，仅 UI 展示，不是信任凭据） */
  author: string;
  /** 宿主安装回执中的验签状态；旧前端数据可能缺省 */
  signatureStatus?: PluginSignatureStatus;
  /** 实际接入运行时门的能力声明 */
  permissions?: PluginPermissions;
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

/** V9.1 内置连接器表单字段 */
export interface ConnectorField {
  key: string;
  label: string;
  placeholder: string;
  secret: boolean;
  required: boolean;
}

/** V9.1 内置连接器预设（GitHub / S3 兼容对象存储） */
export interface ConnectorPreset {
  id: string;
  name: string;
  icon: string;
  summary: string;
  /** 保存凭据后生成的插件 id（主脑按它调用） */
  pluginId: string;
  fields: ConnectorField[];
  actions: string[];
  homepage: string;
}

/** V9.1 连接器接入状态 */
export interface ConnectorStatus {
  id: string;
  name: string;
  pluginId: string;
  installed: boolean;
  enabled: boolean;
  hasCredential: boolean;
  version: string;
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

/** 赛博账本面板数据（后端 `quota_inventory`） */
export interface QuotaWindowDto {
  scope: string;
  label: string;
  used: number;
  limit: number;
  remaining: number;
  resetsAt: number;
  exhausted: boolean;
}

export interface QuotaInventoryDto {
  ok: boolean;
  note?: string;
  nowTs: number;
  device: QuotaWindowDto | null;
  providers: QuotaWindowDto[];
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

/** 🧪 免费池端到端自检结果（开发期内部按钮，走本地网关 model=auto） */
export interface FreePoolSelftestResult {
  ok: boolean;
  status: number;
  latencyMs: number;
  /** 真实应答模型（空 = 未拿到） */
  model: string;
  /** 回复片段（空 = 未拿到） */
  content: string;
  /** usage.total_tokens */
  tokens: number;
  /** 失败时的网关原话（429 额度闸 / 502 上游失败 / 全池熔断等） */
  error: string;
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
