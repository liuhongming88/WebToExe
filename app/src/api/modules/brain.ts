// brain 域 IPC（由 invoke.ts 聚合为统一的 api 对象）。
import { invoke } from "@tauri-apps/api/core";
import type { BrainConfig, BrainConnection, FreePoolSelftestResult, GatewayExternalKeyPayload, GatewayModels, GatewayQuotaUsage, LocalFilePreview, ModelRankEntry, ModelStat, ModelStats, ProviderHealthPayload, ProviderProbeResult, QuotaInventoryDto, RefineResult, ReviewResult, UpstreamChannel, UpstreamsPayload } from "../types";

/** V9.0 全自动圆桌会议：单条角色发言 */
export interface RoundSpeechResult {
  /** "pm"/"architect"/"coder"/"qa"/"healer" */
  role: string;
  /** "PM 产品经理" 等 */
  title: string;
  /** 观点正文 */
  viewpoint: string;
  /** 通过 / 需重写 / 存疑 */
  verdict: string;
  /** 该角色失败原因（None=成功） */
  note?: string;
  /** 该角色消耗 token */
  tokens: number;
  ts: number;
  /** 第几轮发言：1 = 陈述，2 = 质疑/答辩/仲裁（老数据无此字段按 1 处理） */
  round?: number;
}

/** V9.0 全自动圆桌会议：会议最终报告（usedBrain=false 即会议未开成） */
export interface RoundtableResult {
  /** 通过 / 需重写 / 降级重试 */
  verdict: string;
  /** 共识修改方案（回传主脑重写的核心） */
  agreedFix: string;
  /** 风险与验收要点 */
  risks: string;
  /** 角色间分歧（无则空串） */
  divergence: string;
  /** 各角色发言（按发言顺序） */
  speeches: RoundSpeechResult[];
  /** false = 会议未开成（网关不可用等），前端降级 */
  usedBrain: boolean;
  /** 会议级失败原因 */
  note?: string;
  /** 全会议 token 总量 */
  tokens: number;
}
export const brainApi = {
/**
   * 算力健康度（V8.0 步骤 4）：直读网关侧 ProviderHealthPool + RateLedger 内存态。
   * 与 HTTP `GET /v1/provider-health` 同源同结构，走 IPC 免端口探测/CORS。
   */
  gatewayProviderHealth: () => invoke<ProviderHealthPayload>("gateway_provider_health"),
/** 设备级今日免费额度（请求次数 / Token 估算，UTC 跨天重置） */
  gatewayQuotaUsage: () => invoke<GatewayQuotaUsage>("gateway_quota_usage"),
/** 真实额度账本：设备级窗口与免费池节点水位。 */
  quotaInventory: () => invoke<QuotaInventoryDto>("quota_inventory"),
  gatewayProbeProvider: (id: string) => invoke<ProviderProbeResult>("gateway_probe_provider", { id }),
  /** 🧪 免费池端到端自检（开发期按钮：model=auto 走完整免费池链路，返回真实模型/耗时/原话） */
  freePoolSelftest: () => invoke<FreePoolSelftestResult>("free_pool_selftest"),
  /** 测试用：读取「不限流」开关（只跳过本机网关每日额度闸，鉴权与上游调度不变） */
  gatewayTestUnlimitedGet: () => invoke<boolean>("gateway_test_unlimited_get"),
  /** 测试用：切换「不限流」开关（进程重启自动复原；发版入口随开发终端隐藏） */
  gatewayTestUnlimitedSet: (enabled: boolean) =>
    invoke<boolean>("gateway_test_unlimited_set", { enabled }),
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
/** 读取本地文件做预览：图片 → data URL，文本/代码 → 只读内容 */
  previewLocalFile: (path: string) => invoke<LocalFilePreview>("preview_local_file", { path }),
/** 副脑扩展包：选择本地 JSON 并解析关键字段 */
  pickBrainPack: () =>
    invoke<{ baseUrl: string; model: string; apiKey: string; timeoutMs?: number } | null>(
      "pick_brain_pack",
    ),
  getBrainConfig: () => invoke<BrainConfig>("get_brain_config"),
  saveBrainConfig: async (config: BrainConfig) => {
    const saved = await invoke<BrainConfig>("save_brain_config", { config });
    // 设置页改完通道/模型后，开发者终端的模型芯片与请求必须立刻跟着变。
    // 之前只有重开开发者模式才会重读配置，用户看到的就是「换不了模型，手动/自动都一样」。
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("wte:brain-config-updated", { detail: saved }));
    }
    return saved;
  },
/** 测试副大脑连通性：不抛错，用 ok=false + message 表示失败 */
  testBrainConnection: (config: BrainConfig) =>
    invoke<BrainConnection>("test_brain_connection", { config }),
/** 拉取网关模型列表（GET {baseUrl}/models）；404 时返回 ok=false 的温和提示 */
  fetchGatewayModels: (baseUrl: string, apiKey: string) =>
    invoke<GatewayModels>("fetch_gateway_models", { baseUrl, apiKey }),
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
/** 多智体辩论：请审查员审查「代码 + 报错」；后端保证不抛错 */
  reviewCode: (code: string, error: string) =>
    invoke<ReviewResult>("review_code", { code, error }),
/** V9.0 全自动圆桌会议：编译失败时召集 @PM/@Architect/@Coder/@QA/@Healer 多角色自由讨论；
   * 后端保证不抛错，usedBrain=false 即会议未开成（前端降级为普通重试）。
   * project/round 用于落盘归属（后端是 debate.jsonl 唯一写入方，前端不再重复落盘）。 */
  roundtableConvene: (
    code: string,
    error: string,
    requirement?: string,
    project?: string,
    round?: number,
  ) =>
    invoke<RoundtableResult>("roundtable_convene", {
      code,
      error,
      requirement: requirement ?? null,
      project: project ?? null,
      round: round ?? null,
    }),
/** L7 支付页首次生成圆桌：Architect → Coder → QA → Healer（落盘前资金链路评审）；
   *  后端保证不抛错，usedBrain=false 即会议未开成（前端按原流程继续写入）。 */
  roundtableFirstGeneration: (requirement: string, code: string, project?: string) =>
    invoke<RoundtableResult>("roundtable_first_generation", {
      code,
      requirement,
      project: project ?? null,
    }),
/** 任意议题圆桌：召集 5 角色讨论开放问题（方案选型 / 设计取舍）；
   *  与 roundtableConvene 共用两轮流程，但组卷只含「议题 + 背景材料」，不绑编译链路。 */
  roundtableTopic: (question: string, context?: string, project?: string, round?: number) =>
    invoke<RoundtableResult>("roundtable_topic", {
      question,
      context: context ?? null,
      project: project ?? null,
      round: round ?? null,
    }),
/** Draft & Refine：网页碎片代码缝合（补全缺失的 </html>/括号），已完整时直通 */
  refineCode: (raw: string) =>
    invoke<RefineResult>("refine_code", { rawCode: raw }),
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
};
