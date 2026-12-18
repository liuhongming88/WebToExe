<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref } from "vue";
import { useRouter } from "vue-router";
import { api, errMsg, type BrainConfig, type GatewayQuotaUsage, type Provider } from "../api/invoke";
import { useProviderHealthStore } from "../stores/providerHealth";
import { useLayoutStore } from "../stores/layout";

/**
 * 模型网关（极简版）
 *
 * 只有两种状态，一个开关决定：
 * - 免费网关（默认）：免 Key 免费模型池 + 免费 Token 额度；
 * - API 直连：支持多个 API 通道（预置平台 + 自定义可重复添加），选中即启用。
 *
 * 自定义中转站 / 外部 Agent 直连 Key 属于进阶能力，收在「扩展中心 → Token 福利」
 * 的「我的模型源」折叠块里，不占用全局设置。
 */

interface Preset {
  id: string;
  label: string;
  baseUrl: string;
  model: string;
  models: string[];
  apiKind?: "openai" | "anthropic";
}

const PRESETS: Preset[] = [
  {
    id: "deepseek",
    label: "DeepSeek 官方",
    baseUrl: "https://api.deepseek.com/v1",
    model: "deepseek-chat",
    models: ["deepseek-chat", "deepseek-reasoner"],
  },
  {
    id: "siliconflow",
    label: "硅基流动",
    baseUrl: "https://api.siliconflow.cn/v1",
    model: "deepseek-ai/DeepSeek-V3",
    models: ["deepseek-ai/DeepSeek-V3", "Qwen/Qwen2.5-7B-Instruct", "Qwen/Qwen2.5-VL-72B-Instruct"],
  },
  {
    id: "dashscope",
    label: "阿里云百炼",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    model: "qwen-plus",
    models: ["qwen-plus", "qwen-turbo", "qwen-max", "qwen-vl-plus"],
  },
  {
    id: "moonshot",
    label: "月之暗面 Kimi",
    baseUrl: "https://api.moonshot.cn/v1",
    model: "moonshot-v1-8k",
    models: ["moonshot-v1-8k", "moonshot-v1-32k", "kimi-latest"],
  },
  {
    id: "volcengine",
    label: "火山方舟",
    baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
    model: "doubao-1-5-pro-32k-250115",
    models: ["doubao-1-5-pro-32k-250115", "doubao-1-5-lite-32k-250115"],
  },
  {
    id: "zhipu",
    label: "智谱 GLM",
    baseUrl: "https://open.bigmodel.cn/api/paas/v4",
    model: "glm-4-flash",
    models: ["glm-4-flash", "glm-4-air", "glm-4-plus", "glm-4.5-flash"],
  },
  {
    id: "qianfan",
    label: "百度千帆",
    baseUrl: "https://qianfan.baidubce.com/v2",
    model: "ernie-speed-128k",
    models: ["ernie-speed-128k", "ernie-4.0-8k"],
  },
  {
    id: "hunyuan",
    label: "腾讯混元",
    baseUrl: "https://api.hunyuan.cloud.tencent.com/v1",
    model: "hunyuan-lite",
    models: ["hunyuan-lite", "hunyuan-turbo"],
  },
  { id: "custom", label: "自定义", baseUrl: "", model: "", models: [] },
];

/** 免费网关固定入口：主脑与副脑共用，不再单独配置 */
const FREE_BASE = "http://127.0.0.1:8787/v1";
const FREE_KEY = "sk-not-needed";

/**
 * 内置 token 参考价（元 / 百万 tokens）。
 * 平台价格会调整，这里只做「选模型时心里有数」的参考，界面必须标注以官网为准。
 */
const MODEL_PRICES: Record<string, { in: number; out: number }> = {
  "deepseek-chat": { in: 2, out: 8 },
  "deepseek-reasoner": { in: 4, out: 16 },
  "glm-4-flash": { in: 0, out: 0 },
  "glm-4-air": { in: 0.5, out: 0.5 },
  "glm-4-plus": { in: 5, out: 5 },
  "glm-4.5-flash": { in: 0, out: 0 },
  "deepseek-ai/DeepSeek-V3": { in: 2, out: 8 },
  "Qwen/Qwen3-8B": { in: 0.35, out: 1.4 },
  "moonshotai/Kimi-K2-Instruct": { in: 4, out: 16 },
  "qwen-plus": { in: 0.8, out: 2 },
  "qwen-turbo": { in: 0.3, out: 0.6 },
  "qwen-max": { in: 2.4, out: 9.6 },
};

/** 价格展示：0 元直接写「免费」，其余带 ¥ */
function fmtPrice(v: number): string {
  return v === 0 ? "免费" : `¥${v}`;
}

const cfg = reactive<BrainConfig>({
  enabled: false,
  engine: "rpa",
  baseUrl: "",
  model: "",
  apiKey: "",
  crossReview: false,
  timeoutMs: 60000,
  apiFallback: { enabled: true, baseUrl: "", model: "auto", apiKey: "", timeoutMs: 60000, apiKind: "openai" },
  debate: { enabled: false, reviewerModel: "", maxRounds: 2 },
  providers: [],
  activeProviderId: "",
  manualApiMode: false,
  apiKind: "openai",
  freePoolShuffle: false,
  freePoolMode: "gateway",
  embeddingModel: "",
  disableReasoning: false,
});

/** 一个 API 通道（可多个，与预置平台并列） */
interface ApiChannel {
  id: string;
  name: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  apiKind: "openai" | "anthropic";
  /** 预置可选项（选平台自动带出） */
  models: string[];
  /** 从平台拉取到的模型列表 */
  fetched: string[];
  /** 属于哪个大厂预置（deepseek/zhipu/dashscope）；自定义通道为空 */
  preset?: string;
}

/** 受控模式：由父组件（设置页标题行开关）通过 v-model:mode 传入，避免开关与面板内部状态脱节 */
const props = defineProps<{ mode: "free" | "api" }>();
const emit = defineEmits<{ (e: "update:mode", v: "free" | "api"): void }>();
/** free = 免费网关；api = API 直连（支持多个自定义/预置通道） */
const mode = computed(() => props.mode);
const channels = ref<ApiChannel[]>([]);
const activeId = ref("");
/** 自动择优：true=平台自动选最快最优模型（按任务类型），false=手动单选通道 */
const autoSelect = ref(false);

const loading = ref(false);
const saving = ref(false);
// testing/fetching/testMsg 按通道 id 隔离（Record）：面板有 7 个预置 + N 个自定义通道，
// 单值标志会让点某通道的「测试/获取」时，所有通道按钮一起禁用并共享一条提示，交互状态互相污染。
const testing = ref<Record<string, boolean>>({});
const fetching = ref<Record<string, boolean>>({});
const msg = ref("");
const testMsg = ref<Record<string, string>>({});
const showKey = ref(false);

const active = computed(() => channels.value.find((c) => c.id === activeId.value) ?? null);

/** 通道的模型可选项：拉取列表 + 预置列表，当前值兜底 */
function modelOptions(ch: ApiChannel): string[] {
  const list = [...new Set([...ch.fetched, ...ch.models])];
  const cur = ch.model.trim();
  return cur && !list.includes(cur) ? [cur, ...list] : list;
}
/** 通道当前模型的 token 参考价（未知模型为 null） */
function currentPrice(ch: ApiChannel) {
  return MODEL_PRICES[ch.model.trim()] ?? null;
}
/** 参考价展示文案（避免模板里做非空断言） */
function priceText(ch: ApiChannel): string {
  const p = currentPrice(ch);
  return p
    ? `Token 参考价：输入 ${fmtPrice(p.in)} / 输出 ${fmtPrice(p.out)}（元 / 百万 tokens，以平台官网为准）`
    : "该模型暂无内置参考价，请以平台官网为准";
}

/* ---------------- 免费网关数据 ---------------- */
const router = useRouter();
const layout = useLayoutStore();
const health = useProviderHealthStore();

const freeRows = computed(() => health.rows.filter((r) => !r.private));
const freeGreen = computed(() => freeRows.value.filter((r) => r.tone === "green").length);
const freeYellow = computed(() => freeRows.value.filter((r) => r.tone === "yellow").length);
const freeRed = computed(() => freeRows.value.filter((r) => r.tone === "red").length);
const freeNames = computed(() => freeRows.value.map((r) => r.name || r.id));

/* ---------------- 设备级今日额度 ---------------- */
const quota = ref<GatewayQuotaUsage | null>(null);
let quotaTimer: ReturnType<typeof setInterval> | null = null;

async function loadQuota() {
  try {
    quota.value = await api.gatewayQuotaUsage();
  } catch {
    quota.value = { ok: false };
  }
}

/** 紧凑数字：100000 → 10万，32000 → 3.2万，9999 → 9999 */
function fmtQuota(n?: number): string {
  const v = Number(n ?? 0);
  if (v >= 10000) {
    const w = v / 10000;
    return `${w >= 10 ? Math.round(w) : w.toFixed(1)}万`;
  }
  return String(v);
}

/* ---------------- 读取 / 保存 ---------------- */
/** 新建一个通道（id 去重；预置平台可重复添加为 -2/-3） */
function makeChannel(p: Preset): ApiChannel {
  const used = new Set(channels.value.map((c) => c.id));
  let id = p.id;
  let n = 2;
  while (used.has(id)) id = `${p.id}-${n++}`;
  return {
    id,
    name: p.label,
    baseUrl: p.baseUrl,
    apiKey: "",
    model: p.model,
    apiKind: p.apiKind ?? "openai",
    models: [...(p.models ?? [])],
    fetched: [],
    preset: p.id === "custom" ? undefined : p.id,
  };
}

/** 大厂预置（固定三张，地址与模型内置，只填 Key） */
const PRESET_CARDS = PRESETS.filter((p) => p.id !== "custom");

/** 取某个大厂预置对应的通道（尚未填 Key 时为 null） */
function presetChannel(p: Preset): ApiChannel | null {
  return channels.value.find((c) => c.preset === p.id) ?? null;
}

/** 预置通道首次输入 Key 时创建；之后实时写回 */
function onPresetKey(p: Preset, value: string) {
  let ch = presetChannel(p);
  if (!ch) {
    ch = makeChannel(p);
    channels.value.push(ch);
  }
  ch.apiKey = value;
  // 当前选中项不存在（例如从免费网关遗留的 dsh）或还没选时，自动启用刚填 Key 的通道
  if (!channels.value.some((c) => c.id === activeId.value)) activeId.value = ch.id;
}

/** 预置卡内改模型（避免模板里对函数返回值直接 v-model） */
function setPresetModel(p: Preset, value: string) {
  const ch = presetChannel(p);
  if (ch) ch.model = value;
}

/** 自定义通道（不归属任何预置） */
const customChannels = computed(() => channels.value.filter((c) => !c.preset));

/** 本地网关通道：即使「API 直连」也照样占平台每日额度，必须在 UI 上说清 */
function isLocalGateway(ch: ApiChannel): boolean {
  return /127\.0\.0\.1|localhost|0\.0\.0\.0/.test(ch.baseUrl);
}

function addChannel(p: Preset) {
  const ch = makeChannel(p);
  channels.value.push(ch);
  if (!activeId.value) activeId.value = ch.id;
  msg.value = "";
}

function addCustomChannel() {
  addChannel(PRESETS.find((x) => x.id === "custom")!);
}

function removeChannelById(id: string) {
  const i = channels.value.findIndex((c) => c.id === id);
  if (i < 0) return;
  channels.value.splice(i, 1);
  if (activeId.value === id) {
    activeId.value =
      channels.value.find((c) => c.apiKey.trim())?.id ?? channels.value[0]?.id ?? "";
  }
  msg.value = "";
}

function providerOf(ch: ApiChannel): Provider {
  return {
    id: ch.id.trim() || "custom",
    name: ch.name.trim() || ch.id.trim(),
    baseUrl: ch.baseUrl.trim(),
    apiKey: ch.apiKey.trim(),
    model: ch.model.trim(),
    apiKind: ch.apiKind === "anthropic" ? "anthropic" : "openai",
  };
}

/** 零付费通道时的兜底通道：本地免费网关（免 Key · 免费池）。
 *  让「自动择优」在没有填任何 Key 的情况下也能落地，不会因为“没有候选”被拒。 */
function freeFallbackChannel(): ApiChannel {
  return {
    id: "dsh",
    name: "本地免费网关",
    baseUrl: FREE_BASE,
    apiKey: FREE_KEY,
    model: "auto",
    apiKind: "openai",
    models: [],
    fetched: [],
  };
}

async function persist(apiMode: boolean) {
  saving.value = true;
  msg.value = "";
  try {
    const act = active.value;
    const auto = apiMode && autoSelect.value;
    const usable = channels.value.filter(
      (c) => c.apiKey.trim() && c.baseUrl.trim() && c.model.trim(),
    );
    if (apiMode && !auto && !act) {
      msg.value = "请先添加并选择一个 API 通道";
      emit("update:mode", "free");
      return;
    }
    // 自动择优不强制先填 Key：一条已填 Key 的付费通道都没有时，自动落到本地免费网关
    // （免 Key · 免费池）。之前这里直接报错并把模式打回免费，用户看到的就是
    // 「选了自动择优 → 保存没反应 → 退出再进来又是手动选择」。
    const pool = usable.length ? usable : [freeFallbackChannel()];
    const pick = auto ? pool[0] : act!;
    const next: BrainConfig = apiMode
      ? {
          ...cfg,
          enabled: true,
          engine: "api",
          manualApiMode: true,
          activeProviderId: auto ? "auto" : pick.id,
          baseUrl: auto ? "" : pick.baseUrl.trim(),
          model: auto ? "auto" : pick.model.trim(),
          apiKey: auto ? "" : pick.apiKey.trim(),
          apiKind: pick.apiKind,
          providers: (auto ? pool : channels.value.filter((c) => c.apiKey.trim())).map(providerOf),
          apiFallback: {
            ...cfg.apiFallback,
            enabled: true,
            baseUrl: pick.baseUrl.trim(),
            model: pick.model.trim(),
            apiKey: pick.apiKey.trim(),
            apiKind: pick.apiKind,
          },
        }
      : {
          ...cfg,
          enabled: cfg.enabled,
          engine: "rpa",
          baseUrl: FREE_BASE,
          model: "auto",
          apiKey: FREE_KEY,
          apiKind: "openai",
          manualApiMode: false,
          activeProviderId: "dsh",
          providers: cfg.providers,
          apiFallback: {
            enabled: true,
            baseUrl: FREE_BASE,
            model: "auto",
            apiKey: FREE_KEY,
            timeoutMs: 60000,
            apiKind: "openai",
          },
        };
    const saved = await api.saveBrainConfig(next);
    Object.assign(cfg, saved);
    emit("update:mode", saved.manualApiMode ? "api" : "free");
    msg.value = apiMode
      ? auto
        ? usable.length
          ? `✅ 已开启自动择优：${next.providers.length} 个通道进入候选池，平台按任务自动选最快最优`
          : "✅ 已开启自动择优：还没有已填 Key 的付费通道，当前自动走本地免费网关（免 Key · 免费池）"
        : `✅ 已保存 ${next.providers.length} 个 API 通道，当前启用「${pick.name || pick.id}」`
      : "✅ 已切回免费网关，立即生效";
    void loadQuota();
  } catch (e) {
    msg.value = `保存失败：${errMsg(e)}`;
    emit("update:mode", apiMode ? "free" : "api");
  } finally {
    saving.value = false;
  }
}

/** 免费池「随机池」开关：只落盘该标记，不触发模式切换 / 不覆盖其他字段 */
async function saveShuffleOnly() {
  saving.value = true;
  try {
    const saved = await api.saveBrainConfig({ ...cfg, freePoolShuffle: cfg.freePoolShuffle });
    Object.assign(cfg, saved);
  } catch (e) {
    msg.value = `随机池开关保存失败：${errMsg(e)}`;
  } finally {
    saving.value = false;
  }
}

/** 免费算力来源：只落盘 freePoolMode，不触发模式切换 / 不覆盖其他字段。
 *  gateway（默认，2026-12-18 起）= 无 Key 时走本地 8787 网关，预算/熔断/记账生效；
 *  direct = 无 Key 时 brain 直连境外匿名池（老行为，池子已基本不可用，保留作回退）。 */
async function saveFreePoolMode() {
  saving.value = true;
  try {
    const mode = cfg.freePoolMode === "direct" ? "direct" : "gateway";
    const saved = await api.saveBrainConfig({ ...cfg, freePoolMode: mode });
    Object.assign(cfg, saved);
    msg.value =
      mode === "gateway"
        ? "✅ 免费算力改由本地网关调度：预算、熔断、记账全部生效，不再直连境外匿名池"
        : "✅ 已恢复直连内置免费池（老行为）";
  } catch (e) {
    msg.value = `免费算力来源保存失败：${errMsg(e)}`;
  } finally {
    saving.value = false;
  }
}

/** 语义召回嵌入模型：只落盘 embeddingModel，不触发模式切换 / 不覆盖其他字段 */
async function saveEmbedding() {
  saving.value = true;
  try {
    const saved = await api.saveBrainConfig({
      ...cfg,
      embeddingModel: (cfg.embeddingModel ?? "").trim(),
    });
    Object.assign(cfg, saved);
    msg.value = cfg.embeddingModel?.trim()
      ? "✅ 嵌入模型已保存，记忆召回启用向量检索"
      : "✅ 已关闭向量召回（退回关键词 + 语义重排）";
  } catch (e) {
    msg.value = `嵌入配置保存失败：${errMsg(e)}`;
  } finally {
    saving.value = false;
  }
}

/** 关闭模型思考链开关：只落盘 disableReasoning，不触发模式切换 / 不覆盖其他字段 */
async function saveReasoningToggle() {
  saving.value = true;
  try {
    const saved = await api.saveBrainConfig({
      ...cfg,
      disableReasoning: cfg.disableReasoning ?? false,
    });
    Object.assign(cfg, saved);
    msg.value = cfg.disableReasoning
      ? "✅ 已关闭模型思考链：推理模型将只输出正文（网关不支持时自动忽略，另有 240s 兜底）"
      : "✅ 已恢复模型思考链";
  } catch (e) {
    msg.value = `思考链开关保存失败：${errMsg(e)}`;
  } finally {
    saving.value = false;
  }
}

/** 【断线修复 · pick_brain_pack】从副脑扩展包导入：选本地 .json → 返回
 *  {baseUrl, model, apiKey, timeoutMs?}，填入 BrainConfig 顶层字段并保存。
 * 此前该命令后端+API 封装齐全却无任何 UI 消费方（死端），这里是唯一接线点。 */
async function importBrainPack() {
  if (saving.value) return;
  const pack = await api.pickBrainPack();
  if (!pack) {
    msg.value = "已取消：未选择扩展包";
    return;
  }
  if (!pack.baseUrl?.trim() || !pack.model?.trim()) {
    msg.value = `扩展包无效：${errMsg(new Error("缺 baseUrl/model"))}`;
    return;
  }
  saving.value = true;
  try {
    const next: BrainConfig = {
      ...cfg,
      baseUrl: pack.baseUrl.trim(),
      model: pack.model.trim(),
      apiKey: (pack.apiKey ?? "").trim(),
      ...(pack.timeoutMs ? { timeoutMs: pack.timeoutMs } : {}),
    };
    const saved = await api.saveBrainConfig(next);
    Object.assign(cfg, saved);
    msg.value = `✅ 已从扩展包导入：${saved.model}（${saved.baseUrl}）`;
  } catch (e) {
    msg.value = `导入失败：${errMsg(e)}`;
  } finally {
    saving.value = false;
  }
}

async function toggleMode() {
  if (saving.value) return;
  if (mode.value === "free") {
    emit("update:mode", "api");
    // 切到 API 就立即生效：优先选已填 Key 的通道，避免"切了开关但没保存"的假象
    const usable = channels.value.find(
      (c) => c.apiKey.trim() && c.baseUrl.trim() && c.model.trim(),
    );
    if (usable) {
      activeId.value = usable.id;
      await persist(true);
    } else {
      // 免费网关遗留的 activeId（如 dsh）在 API 列表里不存在，必须清掉，否则保存会说“没选通道”
      if (!channels.value.some((c) => c.id === activeId.value)) {
        activeId.value = channels.value[0]?.id ?? "";
      }
      msg.value = "切到 API 直连：填好 Key 后点「保存设置」即可生效";
    }
    return;
  }
  emit("update:mode", "free");
  await persist(false);
}

async function fetchModels(ch: ApiChannel) {
  const cid = ch.id;
  if (!ch.baseUrl.trim() || fetching.value[cid]) return;
  fetching.value[cid] = true;
  testMsg.value[cid] = "正在获取模型列表…";
  try {
    const r = await api.fetchGatewayModels(ch.baseUrl.trim(), ch.apiKey.trim());
    ch.fetched = r.models;
    testMsg.value[cid] = r.ok ? `✅ ${r.message}` : r.message;
    if (r.models.length && !r.models.includes(ch.model.trim())) ch.model = r.models[0];
  } catch (e) {
    testMsg.value[cid] = `获取失败：${errMsg(e)}`;
  } finally {
    fetching.value[cid] = false;
  }
}

async function testConnection(ch: ApiChannel) {
  const cid = ch.id;
  testing.value[cid] = true;
  testMsg.value[cid] = "";
  try {
    const r = await api.testBrainConnection({
      ...cfg,
      enabled: true,
      engine: "api",
      baseUrl: ch.baseUrl.trim(),
      model: ch.model.trim(),
      apiKey: ch.apiKey.trim(),
      apiKind: ch.apiKind,
      manualApiMode: true,
      providers: [],
      activeProviderId: "",
    });
    testMsg.value[cid] = r.ok
      ? `✅ 链路正常，延迟 ${r.latencyMs}ms`
      : `❌ 不通：${r.message}（${r.latencyMs}ms）`;
  } catch (e) {
    testMsg.value[cid] = `❌ ${errMsg(e)}`;
  } finally {
    testing.value[cid] = false;
  }
}

async function saveApi() {
  // 自动择优：不要求单选，直接落盘候选池（persist 内部校验至少一条已填 Key 的通道）
  if (autoSelect.value) {
    await persist(true);
    return;
  }
  const act = active.value;
  if (!act) {
    msg.value = channels.value.length
      ? "请先选择一个 API 通道"
      : "请先填写一个大厂 Key，或添加自定义 API";
    return;
  }
  if (!act.baseUrl.trim()) {
    msg.value = "请填写该通道的连接地址";
    return;
  }
  if (!act.model.trim()) {
    msg.value = "请填写该通道的模型";
    return;
  }
  if (!act.apiKey.trim()) {
    msg.value = "请填写该通道的 API Key";
    return;
  }
  await persist(true);
}

function goWelfare() {
  layout.requestOpenTokenWelfare();
  void router.push("/");
}

onMounted(async () => {
  loading.value = true;
  health.startPolling();
  void loadQuota();
  quotaTimer = setInterval(loadQuota, 5000);
  try {
    const loaded = await api.getBrainConfig();
    Object.assign(cfg, loaded);
    autoSelect.value = loaded.activeProviderId === "auto";
    cfg.freePoolShuffle = loaded.freePoolShuffle ?? false;
    cfg.freePoolMode = loaded.freePoolMode === "direct" ? "direct" : "gateway";
    emit("update:mode", loaded.manualApiMode ? "api" : "free");
    const norm = (u: string) => u.trim().replace(/\/+$/, "").toLowerCase();
    const seenPreset = new Set<string>();
    const list = (loaded.providers ?? []).map((p): ApiChannel => {
      // 地址与大厂预置完全一致 → 归入预置卡，不再重复出现在自定义区
      let hit: Preset | undefined = PRESET_CARDS.find(
        (x) => norm(x.baseUrl) === norm(p.baseUrl),
      );
      if (hit && seenPreset.has(hit.id)) hit = undefined;
      if (hit) seenPreset.add(hit.id);
      return {
        id: p.id,
        name: p.name,
        baseUrl: p.baseUrl,
        apiKey: p.apiKey ?? "",
        model: p.model,
        apiKind: p.apiKind === "anthropic" ? "anthropic" : "openai",
        models: hit ? [...hit.models] : [],
        fetched: [],
        preset: hit?.id,
      };
    });
    channels.value = list;
    activeId.value = loaded.activeProviderId || list[0]?.id || "";
  } catch {
    channels.value = [];
    activeId.value = "";
  } finally {
    loading.value = false;
  }
});

onBeforeUnmount(() => {
  health.stopPolling();
  if (quotaTimer) {
    clearInterval(quotaTimer);
    quotaTimer = null;
  }
});

/** 供父组件（设置页标题行）驱动开关与跳转，避免在标题行重复实现通道逻辑 */
defineExpose({ toggleMode, goWelfare });
</script>

<template>
  <div class="mg">
    <!-- 免费网关 -->
    <template v-if="mode === 'free'">
      <div class="mg-free">
        <div class="mg-card">
          <div class="mg-card-head">
            <div class="mg-head-left">
              <span class="mg-card-title">免费模型池</span>
              <label
                class="mg-shuffle"
                :class="{ on: cfg.freePoolShuffle }"
                title="调试开关：开启后 28 个免费模型随机打散均匀使用，避免健康度集中的少数模型被 429"
              >
                <input v-model="cfg.freePoolShuffle" type="checkbox" @change="saveShuffleOnly()" />
                <b>调试·随机池</b>
              </label>
            </div>
            <button class="mg-link" :disabled="health.loading" @click="health.refresh()">
              {{ health.loading ? "刷新中…" : "刷新" }}
            </button>
          </div>
          <div class="mg-fp-mode">
            <label for="mg-fp-mode">免费算力来源</label>
            <select
              id="mg-fp-mode"
              v-model="cfg.freePoolMode"
              :disabled="saving"
              title="没有填写 Key 时，免费算力从哪里来"
              @change="saveFreePoolMode()"
            >
              <option value="gateway">本地网关调度（默认，预算/熔断/记账生效）</option>
              <option value="direct">直连内置免费池（老行为，境外池已基本不可用）</option>
            </select>
            <em v-if="cfg.freePoolMode === 'gateway'" class="ok">已禁用境外匿名直连</em>
            <em v-else class="warn">境外匿名池实测多已限流/付费墙，建议留在此项</em>
          </div>
          <div class="mg-stat">
            <b>{{ freeRows.length }}</b>
            <span>个免费通道</span>
            <em class="ok">{{ freeGreen }} 可用</em>
            <em v-if="freeYellow" class="warn">{{ freeYellow }} 波动</em>
            <em v-if="freeRed" class="bad">{{ freeRed }} 不可用</em>
          </div>
          <div v-if="freeNames.length" class="mg-chips">
            <span v-for="n in freeNames" :key="n" class="mg-chip">{{ n }}</span>
          </div>
          <p v-else class="mg-tip">
            {{ health.error ? `读取失败：${health.error}` : "网关启动后这里会显示免费通道状态" }}
          </p>
          <div class="mg-quota">
            <template v-if="quota?.ok">
              <span>今日额度</span>
              <b>请求 {{ quota.requests ?? 0 }}/{{ quota.requestLimit ?? 0 }}</b>
              <span>·</span>
              <b>Token {{ fmtQuota(quota.tokens) }}/{{ fmtQuota(quota.tokenLimit) }}</b>
            </template>
            <span v-else>今日额度：网关未启动</span>
          </div>
        </div>

      </div>
      <p class="mg-foot">
        今日额度按 UTC 零点（北京时间 08:00）自动重置；也可以切到「API 直连」用自己填的 Key，不占平台额度。
      </p>
    </template>

    <!-- API 直连：自动择优/手动单选 + 大厂预置（只填 Key）+ 自定义 API（可增删/测试） -->
    <template v-else>
      <div class="mg-api">
        <div class="mg-import">
          <button class="mg-link" :disabled="saving" @click="importBrainPack()">
            📦 从扩展包导入
          </button>
          <small>选择副脑扩展包 JSON，自动填入连接地址 / 模型 / Key（原手动编辑被覆盖）</small>
        </div>
        <!-- 选择方式：自动择优（按任务选最快最优模型）/ 手动单选 -->
        <div class="mg-select-mode">
          <label class="mg-mode" :class="{ on: autoSelect }">
            <input v-model="autoSelect" type="radio" name="mg-select-mode" :value="true" />
            <b>🪄 自动择优</b>
            <span>平台按任务自动选最快最优模型（文本 / 图片多模态）</span>
          </label>
          <label class="mg-mode" :class="{ on: !autoSelect }">
            <input v-model="autoSelect" type="radio" name="mg-select-mode" :value="false" />
            <b>✋ 手动选择</b>
            <span>自己挑一个通道作为默认模型</span>
          </label>
        </div>

        <details class="mg-sec">
          <summary class="mg-sec-summary">
            <span class="mg-sec-caret">▸</span>
            大厂模型预置
            <small>地址与模型已内置，粘贴 Key 就能用</small>
          </summary>
          <div class="mg-sec-body">

        <div
          v-for="p in PRESET_CARDS"
          :key="p.id"
          class="mg-channel"
          :class="{ on: presetChannel(p) && presetChannel(p)!.id === activeId }"
        >
          <div class="mg-channel-head">
            <label class="mg-radio">
              <input
                v-model="activeId"
                type="radio"
                :value="presetChannel(p)?.id ?? ''"
                :disabled="autoSelect || !presetChannel(p) || !presetChannel(p)!.apiKey.trim()"
              />
              <b>{{ p.label }}</b>
            </label>
            <span class="mg-tag">{{ presetChannel(p)?.apiKey.trim() ? "已填 Key" : "待填 Key" }}</span>
          </div>

          <template v-if="presetChannel(p)">
            <div class="mg-field">
              <label>连接地址</label>
              <input :value="presetChannel(p)!.baseUrl" readonly />
            </div>
            <div class="mg-field">
              <label>API Key</label>
              <div class="mg-key">
                <input
                  :value="presetChannel(p)!.apiKey"
                  :type="showKey ? 'text' : 'password'"
                  spellcheck="false"
                  placeholder="粘贴平台 Key 即可启用"
                  @input="onPresetKey(p, ($event.target as HTMLInputElement).value)"
                />
                <button class="mg-link" @click="showKey = !showKey">{{ showKey ? "隐藏" : "显示" }}</button>
              </div>
            </div>
            <div class="mg-field">
              <label>模型</label>
              <div class="mg-model">
                <input
                  :value="presetChannel(p)!.model"
                  :list="`mg-models-${p.id}`"
                  spellcheck="false"
                  placeholder="选择或手动输入模型名"
                  @input="setPresetModel(p, ($event.target as HTMLInputElement).value)"
                />
                <datalist :id="`mg-models-${p.id}`">
                  <option v-for="m in modelOptions(presetChannel(p)!)" :key="m" :value="m" />
                </datalist>
                <button
                  class="mg-link"
                  :disabled="fetching[p.id] || !presetChannel(p)!.apiKey.trim()"
                  @click="fetchModels(presetChannel(p)!)"
                >
                  {{ fetching[p.id] ? "获取中…" : "获取列表" }}
                </button>
              </div>
              <p class="mg-price" :class="{ muted: !currentPrice(presetChannel(p)!) }">
                {{ priceText(presetChannel(p)!) }}
              </p>
            </div>
            <div class="mg-channel-actions">
              <button class="mg-btn" :disabled="testing[p.id]" @click="testConnection(presetChannel(p)!)">
                {{ testing[p.id] ? "测试中…" : "测试链路" }}
              </button>
            </div>
          </template>

          <div v-else class="mg-field">
            <label>API Key</label>
            <div class="mg-key">
              <input
                :type="showKey ? 'text' : 'password'"
                spellcheck="false"
                placeholder="粘贴平台 Key 即可启用"
                @input="onPresetKey(p, ($event.target as HTMLInputElement).value)"
              />
              <button class="mg-link" @click="showKey = !showKey">{{ showKey ? "隐藏" : "显示" }}</button>
            </div>
            <p class="mg-tip">{{ p.baseUrl }} · 默认模型 {{ p.model }}</p>
          </div>
        </div>
          </div>
        </details>

        <details class="mg-sec">
          <summary class="mg-sec-summary">
            <span class="mg-sec-caret">▸</span>
            自定义 API
            <small>可添加多个，兼容 OpenAI 或 Anthropic 协议</small>
          </summary>
          <div class="mg-sec-body">

        <div
          v-for="c in customChannels"
          :key="c.id"
          class="mg-channel"
          :class="{ on: c.id === activeId }"
        >
          <div class="mg-channel-head">
            <label class="mg-radio">
              <input v-model="activeId" type="radio" :value="c.id" :disabled="autoSelect" />
              <b>{{ c.name || c.id }}</b>
            </label>
            <button class="mg-link danger" @click="removeChannelById(c.id)">删除</button>
          </div>

          <div class="mg-field">
            <label>名称</label>
            <input v-model.trim="c.name" spellcheck="false" placeholder="通道名称" />
          </div>
          <div class="mg-field">
            <label>连接地址</label>
            <input v-model.trim="c.baseUrl" spellcheck="false" placeholder="https://api.example.com/v1" />
          </div>
          <div class="mg-field">
            <label>API Key</label>
            <div class="mg-key">
              <input v-model.trim="c.apiKey" :type="showKey ? 'text' : 'password'" spellcheck="false" placeholder="粘贴平台 Key" />
              <button class="mg-link" @click="showKey = !showKey">{{ showKey ? "隐藏" : "显示" }}</button>
            </div>
          </div>
          <div class="mg-field">
            <label>模型</label>
            <div class="mg-model">
              <input v-model.trim="c.model" :list="`mg-models-${c.id}`" spellcheck="false" placeholder="选择或手动输入模型名" />
              <datalist :id="`mg-models-${c.id}`">
                <option v-for="m in modelOptions(c)" :key="m" :value="m" />
              </datalist>
              <button class="mg-link" :disabled="fetching[c.id] || !c.baseUrl.trim()" @click="fetchModels(c)">
                {{ fetching[c.id] ? "获取中…" : "获取列表" }}
              </button>
            </div>
            <p class="mg-price" :class="{ muted: !currentPrice(c) }">{{ priceText(c) }}</p>
            <p v-if="isLocalGateway(c)" class="mg-local-warn">
              ⚠ 本地网关地址：选中后仍走平台免费池，同样受每日额度限制
            </p>
          </div>

          <div class="mg-protocol">
            <label><input v-model="c.apiKind" type="radio" value="openai" /> OpenAI 兼容</label>
            <label><input v-model="c.apiKind" type="radio" value="anthropic" /> Anthropic 原生</label>
          </div>

          <div class="mg-channel-actions">
            <button class="mg-btn" :disabled="testing[c.id]" @click="testConnection(c)">
              {{ testing[c.id] ? "测试中…" : "测试链路" }}
            </button>
          </div>
        </div>

          <div class="mg-add">
            <button class="mg-btn ghost" @click="addCustomChannel">+ 添加自定义 API</button>
          </div>
          </div>
        </details>

        <div class="mg-actions">
          <button class="mg-btn primary" :disabled="saving" @click="saveApi">
            {{ saving ? "保存中…" : "保存设置" }}
          </button>
        </div>

        <p v-if="active && testMsg[active.id]" class="mg-msg" :class="{ ok: testMsg[active.id].startsWith('✅') }">{{ testMsg[active.id] }}</p>
        <p v-if="msg" class="mg-msg" :class="{ ok: msg.startsWith('✅') }">{{ msg }}</p>
      </div>
      <p class="mg-foot">
        保存后立即生效；大厂预置只填 Key，自定义通道可填任意兼容地址。关掉开关回到本地网关。
      </p>
    </template>

    <!-- 模型思考链 · 推理模型「只思考不出正文」开关：与语义召回同级，跨模式生效 -->
    <div class="mg-embed">
      <div class="mg-card">
        <div class="mg-card-head">
          <span class="mg-card-title">模型思考链</span>
          <label
            class="mg-shuffle"
            :class="{ on: cfg.disableReasoning }"
            title="推理模型（商汤 sensenova-6.8 等）只回思考、正文迟迟不来时勾选。后端对 OpenAI 通道带 reasoning_effort:none 尝试禁用；网关不支持则忽略（另有 240s 纯思考兜底，绝不无限等正文）"
          >
            <input v-model="cfg.disableReasoning" type="checkbox" @change="saveReasoningToggle()" />
            <b>关闭模型思考</b>
          </label>
        </div>
        <p class="mg-tip">
          勾选后请求体带 <code>reasoning_effort:none</code>，让推理模型不再先长篇思考、正文迟迟不来
          （真机曾 540s 只有「模型正在思考」）。网关不支持该字段时会自动忽略，不会报错——仍有
          240s 纯思考无正文兜底，绝不无限等待。只影响生成与工具循环请求，不改变已保存的其他设置。
        </p>
      </div>
    </div>

    <!-- 语义召回 · 向量嵌入：复用当前 API 通道的地址与 Key，只填嵌入模型名 -->
    <div class="mg-embed">
      <div class="mg-card">
        <div class="mg-card-head">
          <span class="mg-card-title">语义召回 · 向量嵌入</span>
        </div>
        <p class="mg-tip">
          记忆门禁「换说法」召回靠它：复用当前 API 通道的地址与 Key，只需填一个 OpenAI 兼容的嵌入模型名（如
          <code>text-embedding-3-small</code> / <code>bge-m3</code>）。留空 = 关闭向量召回，退回关键词 + 语义重排。
        </p>
        <div class="mg-field">
          <label>嵌入模型名</label>
          <input v-model.trim="cfg.embeddingModel" spellcheck="false" placeholder="留空关闭向量召回" />
        </div>
        <div class="mg-actions">
          <button class="mg-btn primary" :disabled="saving" @click="saveEmbedding">保存嵌入配置</button>
        </div>
      </div>
    </div>

    <p v-if="loading" class="mg-tip">正在读取当前配置…</p>
  </div>
</template>

<style scoped>
.mg { display: flex; flex-direction: column; gap: 12px; }

.mg-free { display: grid; grid-template-columns: 1fr; gap: 12px; }
.mg-card {
  display: flex; flex-direction: column; gap: 10px;
  padding: 13px 14px; border: 1px solid var(--border-color); border-radius: 10px;
  background: var(--bg-panel);
}
.mg-card-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.mg-head-left { display: flex; align-items: center; gap: 10px; min-width: 0; }
.mg-card-title { font-size: 13px; font-weight: 700; color: var(--text-main); }
.mg-shuffle {
  display: inline-flex; align-items: center; gap: 6px;
  padding: 3px 10px; border: 1px solid var(--border-color); border-radius: 999px;
  font-size: var(--fs-12); color: var(--text-muted); cursor: pointer;
  transition: color 0.15s, border-color 0.15s, background 0.15s;
  user-select: none;
}
.mg-shuffle input { display: none; }
.mg-shuffle b { font-weight: 600; white-space: nowrap; }
.mg-shuffle.on { color: #2563eb; border-color: #2563eb; background: rgba(37, 99, 235, 0.1); }
/* 免费算力来源：一行下拉，跟统计条同字号，不抢视觉 */
.mg-fp-mode {
  display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
  font-size: var(--fs-12); color: var(--text-muted);
}
.mg-fp-mode select {
  font-size: var(--fs-12); color: var(--text-main);
  background: transparent; border: 1px solid var(--border-color);
  border-radius: 6px; padding: 2px 6px; cursor: pointer;
}
.mg-fp-mode select:disabled { opacity: 0.6; cursor: default; }
.mg-fp-mode em { font-style: normal; }
.mg-fp-mode em.ok { color: var(--success); }
.mg-level { font-size: var(--fs-12); color: var(--accent); border: 1px solid var(--accent); border-radius: 999px; padding: 1px 8px; }
.mg-stat { display: flex; align-items: baseline; gap: 6px; flex-wrap: wrap; }
.mg-stat b { font-size: 22px; color: var(--accent); }
.mg-stat span { font-size: 12px; color: var(--text-muted); }
.mg-stat em { font-style: normal; font-size: var(--fs-12); }
.mg-stat em.ok { color: var(--success); }
.mg-stat em.warn { color: #e8b34b; }
.mg-stat em.bad { color: #ff7b7b; }
.mg-quota {
  display: flex; align-items: center; gap: 10px; flex-wrap: wrap;
  padding-top: 8px; border-top: 1px dashed var(--border-color);
  font-size: var(--fs-12); color: var(--text-muted);
}
.mg-quota b { color: var(--text-main); font-variant-numeric: tabular-nums; font-weight: 600; }
.mg-chips { display: flex; flex-wrap: wrap; gap: 6px; }
.mg-chip {
  font-size: var(--fs-12); color: var(--text-muted); border: 1px solid var(--border-color);
  border-radius: 999px; padding: 2px 8px; white-space: nowrap;
}
.mg-progress { height: 6px; border-radius: 4px; background: var(--bg-base); overflow: hidden; }
.mg-progress i { display: block; height: 100%; background: var(--accent); transition: width 0.3s; }
.mg-btn {
  padding: 7px 12px; border-radius: 7px; font-size: 12px; cursor: pointer;
  border: 1px solid var(--border-color); background: var(--bg-base); color: var(--text-main);
}
.mg-btn:hover:not(:disabled) { border-color: var(--accent); color: var(--accent); }
.mg-btn.primary { background: var(--accent); border-color: var(--accent); color: #06121a; font-weight: 700; }
.mg-btn:disabled { opacity: 0.55; cursor: not-allowed; }
.mg-link {
  border: none; background: transparent; color: var(--accent); font-size: var(--fs-12);
  cursor: pointer; padding: 2px 4px; white-space: nowrap;
}
.mg-link:disabled { opacity: 0.45; cursor: default; }

.mg-api {
  display: flex; flex-direction: column; gap: 10px;
  padding: 14px; border: 1px solid var(--border-color); border-radius: 10px;
  background: var(--bg-panel);
}
.mg-select-mode { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
@media (max-width: 720px) { .mg-select-mode { grid-template-columns: 1fr; } }
.mg-mode {
  display: flex; flex-direction: column; gap: 3px;
  padding: 10px 12px; border: 1px solid var(--border-color); border-radius: 10px;
  background: var(--bg-base); cursor: pointer;
  transition: border-color 0.15s, box-shadow 0.15s;
}
.mg-mode input { accent-color: var(--accent); }
.mg-mode b { font-size: 13px; color: var(--text-main); }
.mg-mode span { font-size: var(--fs-12); color: var(--text-muted); }
.mg-mode.on { border-color: var(--accent); box-shadow: 0 0 10px rgba(35, 213, 213, 0.12); }
.mg-sec { border: 1px solid var(--border-color); border-radius: 10px; overflow: hidden; }
.mg-sec-summary {
  display: flex; align-items: baseline; gap: 8px;
  padding: 10px 12px; cursor: pointer; list-style: none; user-select: none;
  font-size: var(--fs-13); font-weight: 700; color: var(--text-main);
  background: rgba(255, 255, 255, 0.02);
}
.mg-sec-summary::-webkit-details-marker { display: none; }
.mg-sec-summary small { font-weight: 400; font-size: var(--fs-12); color: var(--text-muted); }
.mg-sec-caret { color: var(--text-muted); font-size: var(--fs-12); transition: transform 0.15s; }
.mg-sec[open] .mg-sec-caret { transform: rotate(90deg); }
.mg-sec-body { padding: 0 10px 10px; display: flex; flex-direction: column; gap: 10px; }
.mg-channel {
  border: 1px solid var(--border-color); border-radius: 10px;
  padding: 12px; display: flex; flex-direction: column; gap: 10px;
  background: var(--bg-base);
}
.mg-channel.on { border-color: var(--accent); box-shadow: 0 0 10px rgba(35, 213, 213, 0.15); }
.mg-channel-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.mg-radio { display: flex; align-items: center; gap: 8px; cursor: pointer; }
.mg-radio b { font-size: 13px; color: var(--text-main); }
.mg-add { display: flex; gap: 10px; align-items: center; }
.mg-select {
  padding: 7px 10px; border-radius: 6px; font-size: 12px; max-width: 220px;
  border: 1px solid var(--border-color); background: var(--bg-base); color: var(--text-main);
}
.mg-channel-actions { display: flex; gap: 10px; padding-left: 82px; }
.mg-link.danger { color: #e29a9a; }
.mg-link.danger:hover { color: var(--c-alert); }
.mg-field { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.mg-field > label { width: 72px; flex-shrink: 0; font-size: 12px; color: var(--text-muted); }
.mg-field input:not([type="radio"]), .mg-field select {
  flex: 1; min-width: 0; padding: 7px 10px; border-radius: 6px; font-size: 12px;
  border: 1px solid var(--border-color); background: var(--bg-base); color: var(--text-main);
  font-family: Consolas, monospace;
}
.mg-field select { max-width: 280px; font-family: inherit; }
.mg-field input:focus, .mg-field select:focus { outline: none; border-color: var(--accent); }
.mg-key, .mg-model { display: flex; align-items: center; gap: 6px; flex: 1; min-width: 0; }
.mg-key input, .mg-model input {
  flex: 1; min-width: 0; padding: 7px 10px; border-radius: 6px; font-size: 12px;
  border: 1px solid var(--border-color); background: var(--bg-base); color: var(--text-main);
  font-family: Consolas, monospace;
}
.mg-hint { font-size: var(--fs-12); color: var(--text-muted); white-space: nowrap; }
.mg-price {
  margin: 0; font-size: var(--fs-12); color: var(--text-main);
  flex-basis: 100%; padding-left: 82px; line-height: 1.6;
}
.mg-price span { color: var(--text-muted); }
.mg-price.muted { color: var(--text-muted); }
.mg-protocol { display: flex; gap: 16px; padding-left: 82px; }
.mg-protocol label { display: flex; align-items: center; gap: 5px; font-size: var(--fs-12); color: var(--text-muted); cursor: pointer; }
.mg-actions { display: flex; gap: 10px; padding-left: 82px; }
.mg-msg { margin: 0; font-size: var(--fs-12); color: #ff7b7b; line-height: 1.6; padding-left: 82px; }
.mg-msg.ok { color: var(--success); }
.mg-foot { margin: 0; font-size: var(--fs-12); color: var(--text-muted); line-height: 1.6; }
.mg-tip { margin: 0; font-size: 12px; color: var(--text-muted); }
.mg-sec-title {
  display: flex; align-items: baseline; gap: 8px;
  font-size: var(--fs-13); font-weight: 700; color: var(--text);
  padding: 2px 0 2px;
}
.mg-sec-title small { font-weight: 400; font-size: var(--fs-12); color: var(--text-muted); }
.mg-tag {
  font-size: var(--fs-12); padding: 1px 7px; border-radius: 8px;
  color: var(--text-muted); background: rgba(255, 255, 255, 0.05);
  border: 1px solid var(--border);
}
.mg-local-warn {
  flex-basis: 100%; margin: 4px 0 0; padding-left: 82px;
  font-size: var(--fs-12); color: #e6a23c; line-height: 1.6;
}
</style>
