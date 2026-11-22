<script setup lang="ts">
import { computed, onMounted, reactive, ref } from "vue";
import { api, errMsg, type BrainConfig, type Provider } from "../api/invoke";
import { notifyLocalGatewayOffline } from "../stores/toast";

interface Preset {
  id: string;
  label: string;
  baseUrl?: string;
  /** 选中预设后自动填入的默认模型 */
  model?: string;
  /** 该提供商的常用模型，供模型输入框下拉选择（仍可手动改） */
  models?: string[];
}

const PRESETS: Preset[] = [
  {
    id: "free-pool",
    label: "内置免费池 (免 Key)",
    baseUrl: "http://127.0.0.1:8787/v1",
    model: "auto",
    models: ["auto", "fast"],
  },
  {
    id: "dsh",
    label: "本地 DSH 网关",
    baseUrl: "http://127.0.0.1:8787/v1",
    model: "auto",
    models: ["auto", "fast"],
  },
  {
    id: "siliconflow",
    label: "硅基流动 (需 Key)",
    baseUrl: "https://api.siliconflow.cn/v1",
    model: "deepseek-ai/DeepSeek-V3",
    models: ["deepseek-ai/DeepSeek-V3", "Qwen/Qwen3-8B", "moonshotai/Kimi-K2-Instruct"],
  },
  {
    id: "deepseek",
    label: "DeepSeek 官方 (需 Key)",
    baseUrl: "https://api.deepseek.com/v1",
    model: "deepseek-chat",
    models: ["deepseek-chat", "deepseek-reasoner"],
  },
  {
    id: "zhipu",
    label: "智谱 GLM (需 Key)",
    baseUrl: "https://open.bigmodel.cn/api/paas/v4",
    model: "glm-4-flash",
    models: ["glm-4-flash", "glm-4-plus", "glm-4-air"],
  },
  {
    id: "aliyun",
    label: "阿里云百炼 (需 Key)",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    model: "qwen-plus",
    models: ["qwen-plus", "qwen-turbo", "qwen-max"],
  },
];

/** 本地 8787 网关免 Key：自动填充占位值并禁用输入框 */
const LOCAL_KEY = "sk-not-needed";

const cfg = reactive<BrainConfig>({
  enabled: false,
  engine: "rpa",
  baseUrl: "http://127.0.0.1:8787/v1",
  model: "auto",
  apiKey: LOCAL_KEY,
  crossReview: false,
  timeoutMs: 60000,
  apiFallback: {
    enabled: true,
    baseUrl: "http://127.0.0.1:8787/v1",
    model: "auto",
    apiKey: LOCAL_KEY,
    timeoutMs: 60000,
  },
  debate: {
    enabled: false,
    reviewerModel: "",
    maxRounds: 2,
  },
  providers: [],
  activeProviderId: "",
});
const preset = ref("dsh");
/** 保存成功后通知外层（设置页极简卡头据此刷新「已配置/未配置」状态） */
const emit = defineEmits<{ saved: [cfg: BrainConfig] }>();
const apiPreset = ref("free-pool");
const saving = ref(false);
const testing = ref(false);
const msg = ref("");
const saved = ref(false);
const testMsg = ref("");
const apiTesting = ref(false);
const apiTestMsg = ref("");
/** 各 Provider 已拉取到的模型名（模型下拉框数据源） */
const modelsByProvider = ref<Record<string, string[]>>({});
/** 哪些 Provider 被用户切成了「手动输入模型」模式 */
const manualModel = reactive<Record<string, boolean>>({});
const fetchMsg = ref<Record<string, string>>({});
const fetchingId = ref("");

const activeProvider = computed<Provider | null>(
  () => cfg.providers.find((p) => p.id === cfg.activeProviderId) ?? null,
);

type ProviderKind = "free" | "dsh" | "siliconflow" | "deepseek" | "custom";

/** 服务商类型：内置免费池 / 本地 DSH / 硅基流动 / DeepSeek / 自定义 */
function providerKind(p: Provider): ProviderKind {
  if (p.id === "free-pool" || p.model.trim() === "free-pool") return "free";
  if (p.id === "dsh") return "dsh";
  if (p.id === "siliconflow") return "siliconflow";
  if (p.id === "deepseek") return "deepseek";
  const base = p.baseUrl.trim().replace(/\/+$/, "");
  if (base === "https://api.siliconflow.cn/v1") return "siliconflow";
  if (base === "https://api.deepseek.com/v1") return "deepseek";
  if (base.includes("127.0.0.1:8787")) return "free";
  return "custom";
}

/** 本地网关：免 Key，输入框禁用 */
function isLocalGateway(p: Provider): boolean {
  const kind = providerKind(p);
  return kind === "free" || kind === "dsh";
}

/** 模型下拉框的显示名：底层仍传 auto / fast */
function modelLabel(m: string): string {
  if (m === "auto") return "自动切换 (日常推荐)";
  if (m === "fast") return "最快 (简单问题秒回)";
  return m;
}

/** 备用 API 当前所选预设的类型（决定显示哪些提示） */
const fallbackKind = computed<ProviderKind>(() => {
  const hit = PRESETS.find((p) => p.id === apiPreset.value);
  if (!hit) return "custom";
  if (hit.id === "free-pool") return "free";
  if (hit.id === "dsh") return "dsh";
  if (hit.id === "deepseek") return "deepseek";
  return "siliconflow";
});

/** 备用 API 是否为本地免 Key 网关 */
const fallbackLocal = computed(
  () => fallbackKind.value === "free" || fallbackKind.value === "dsh",
);

/** 把激活 Provider 的字段同步到顶层（保存/测试/辩论共用这一组） */
function syncActive() {
  const p = activeProvider.value;
  if (!p) return;
  cfg.baseUrl = p.baseUrl;
  cfg.model = p.model;
  cfg.apiKey = p.apiKey;
}

/** 生成不冲突的 Provider id */
function newProviderId(base: string): string {
  const taken = new Set(cfg.providers.map((p) => p.id));
  if (!taken.has(base)) return base;
  let n = 2;
  while (taken.has(`${base}-${n}`)) n += 1;
  return `${base}-${n}`;
}

function setActive(p: Provider) {
  cfg.activeProviderId = p.id;
  testMsg.value = "";
  syncActive();
  saved.value = false;
}

function addProvider() {
  const id = newProviderId(`provider-${cfg.providers.length + 1}`);
  cfg.providers.push({
    id,
    name: "新服务商",
    baseUrl: "",
    apiKey: "",
    model: "",
  });
  cfg.activeProviderId = id;
  syncActive();
  saved.value = false;
  msg.value = "已新增服务商，填好地址与模型后保存";
}

function removeProvider(index: number) {
  if (cfg.providers.length <= 1) return;
  const target = cfg.providers[index];
  const presetHit = PRESETS.find((pp) => (pp.baseUrl ?? "").replace(/\/+$/, "") === target.baseUrl.replace(/\/+$/, ""));
  const label = presetHit ? `预置服务商（${target.name || presetHit.label}）` : `自定义服务商（${target.name || "未命名"}）`;
  const ok = confirm(`确定删除${label}吗？\n删完点【保存配置】才会真正生效。`);
  if (!ok) return;
  const removed = cfg.providers.splice(index, 1)[0];
  if (cfg.activeProviderId === removed.id) {
    cfg.activeProviderId = cfg.providers[0].id;
    syncActive();
  }
  saved.value = false;
  msg.value = "已删除，点【保存配置】落盘生效";
}

/** 下拉候选：已拉取的模型 + 预设自带的常用模型，去重 */
function modelsOf(id: string): string[] {
  const p = cfg.providers.find((x) => x.id === id);
  const fetched = modelsByProvider.value[id] ?? [];
  const base = (p?.baseUrl ?? "").trim().replace(/\/+$/, "");
  const presetModels = PRESETS.find((x) => (x.baseUrl ?? "").replace(/\/+$/, "") === base)?.models ?? [];
  return [...new Set([...fetched, ...presetModels])];
}

/** 判断 provider 是否为预置（通过 baseUrl 匹配 PRESETS 里的预设服务商） */
function isPreset(p: Provider): boolean {
  const base = (p?.baseUrl ?? "").trim().replace(/\/+$/, "");
  if (!base) return false;
  return PRESETS.some((pp) => (pp.baseUrl ?? "").replace(/\/+$/, "") === base);
}

/** 模型下拉框选项：确保当前值一定在列表里（否则 select 会显示空白） */
function modelOptions(p: Provider): string[] {
  const list = modelsOf(p.id);
  const cur = p.model.trim();
  return cur && !list.includes(cur) ? [cur, ...list] : list;
}

/** API 兜底：按所选预设展示模型下拉候选 */
const fbModelOptions = computed(() => {
  const hit = PRESETS.find((p) => p.id === apiPreset.value);
  const list = hit?.models ?? [];
  const cur = cfg.apiFallback.model.trim();
  return cur && !list.includes(cur) ? [cur, ...list] : [...list];
});

/** 拉取模型列表：404/不支持时只提示，不阻断手动输入 */
async function fetchModels(p: Provider) {
  if (fetchingId.value) return;
  fetchingId.value = p.id;
  fetchMsg.value[p.id] = "正在请求 /models…";
  try {
    const r = await api.fetchGatewayModels(p.baseUrl, p.apiKey);
    modelsByProvider.value[p.id] = r.models;
    fetchMsg.value[p.id] = r.ok ? `✅ ${r.message}` : r.message;
    // 拉到列表后自动切回下拉选择，避免继续手动敲错
    manualModel[p.id] = false;
    if (r.models.length && (!p.model.trim() || !r.models.includes(p.model.trim()))) {
      p.model = r.models[0];
      if (p.id === cfg.activeProviderId) syncActive();
    }
  } catch (e) {
    fetchMsg.value[p.id] = errMsg(e);
  } finally {
    fetchingId.value = "";
  }
}

onMounted(async () => {
  try {
    const loaded = await api.getBrainConfig();
    // 旧版本 brain.json 可能没有 debate / providers 字段，补默认值避免模板取空
    if (!loaded.debate) loaded.debate = { enabled: false, reviewerModel: "", maxRounds: 2 };
    if (!Array.isArray(loaded.providers)) loaded.providers = [];
    Object.assign(cfg, loaded);
    // 后端在旧配置上会迁移出默认 Provider；这里再兜底一次，保证列表至少有一项
    if (cfg.providers.length === 0) {
      const id = newProviderId("dsh");
      cfg.providers.push({
        id,
        name: "本地 DSH 网关",
        baseUrl: "http://127.0.0.1:8787/v1",
        apiKey: LOCAL_KEY,
        model: "auto",
      });
      cfg.activeProviderId = id;
    }
    // 智能防呆：本地网关（内置免费池 / DSH）留空的模型与 Key 自动补全
    for (const p of cfg.providers) {
      const base = p.baseUrl.trim().replace(/\/+$/, "");
      const local = p.id === "free-pool" || p.id === "dsh" || base.includes("127.0.0.1:8787");
      // 旧版公共池（空地址 + free-pool 模型）保持原样，只在已经填好地址时补全
      if (!local || !base) continue;
      if (!p.model.trim() || p.model.trim() === "free-pool") p.model = "auto";
      if (!p.apiKey.trim()) p.apiKey = LOCAL_KEY;
    }
    if (!cfg.providers.some((p) => p.id === cfg.activeProviderId)) {
      cfg.activeProviderId = cfg.providers[0].id;
    }
    syncActive();
    // 下拉框回显当前预设：先按 Provider id 匹配，再按地址兜底
    const activeP = cfg.providers.find((p) => p.id === cfg.activeProviderId);
    preset.value =
      activeP && PRESETS.some((x) => x.id === activeP.id)
        ? activeP.id
        : PRESETS.find((p) => p.id !== "free-pool" && p.baseUrl && p.baseUrl === cfg.baseUrl)?.id ?? "custom";
    const fbBase = cfg.apiFallback.baseUrl.trim().replace(/\/+$/, "");
    // 8787 同时对应「内置免费池」和「本地 DSH」，默认统一显示 DSH
    const hitApi = PRESETS.find(
      (p) => p.id !== "free-pool" && Boolean(p.baseUrl && p.baseUrl.replace(/\/+$/, "") === fbBase),
    );
    apiPreset.value = hitApi ? hitApi.id : fbBase ? "dsh" : "custom";
  } catch {
    // 读取失败时保留默认值，不影响设置页
  }
});

/** 导入 JSON 扩展包：写入当前激活的 Provider 并同步顶层字段 */
async function importBrainPack() {
  msg.value = "";
  try {
    const pack = await api.pickBrainPack();
    if (!pack) return; // 用户取消
    let p = activeProvider.value;
    if (!p) {
      const id = newProviderId("pack");
      p = { id, name: "扩展包网关", baseUrl: pack.baseUrl, apiKey: pack.apiKey || "", model: pack.model };
      cfg.providers.push(p);
      cfg.activeProviderId = id;
    } else {
      p.baseUrl = pack.baseUrl;
      p.model = pack.model;
      p.apiKey = pack.apiKey || "";
    }
    if (pack.timeoutMs) cfg.timeoutMs = pack.timeoutMs;
    syncActive();
    preset.value = "custom";
    msg.value = "已导入扩展包配置，请点【保存配置】生效";
    saved.value = false;
  } catch (e) {
    msg.value = errMsg(e);
    saved.value = false;
  }
}

/** 从预设新增 Provider；已存在相同地址/相同 id 时直接切换并自动补全字段 */
function applyPreset(id: string) {
  // 「自定义」：不填任何东西，交给用户手动输入
  if (id === "custom") {
    preset.value = "custom";
    msg.value = "自定义模式：请手动填写接口地址、API Key 与模型名称";
    saved.value = false;
    return;
  }
  const p = PRESETS.find((x) => x.id === id);
  if (!p) return;
  // 按固定 id 复用，避免「内置免费池」与「本地 DSH」共用地址时互相覆盖
  const existing = cfg.providers.find((x) => x.id === p.id);
  if (existing) {
    // 本地网关：地址/模型自动填好，Key 填占位值（输入框禁用）
    if (id === "free-pool" || id === "dsh") {
      existing.baseUrl = "http://127.0.0.1:8787/v1";
      existing.model = "auto"; // 智能防呆：模型为空时默认 auto
      existing.apiKey = LOCAL_KEY;
    } else {
      if (p.baseUrl) existing.baseUrl = p.baseUrl;
      if (p.model) existing.model = p.model;
    }
    cfg.activeProviderId = existing.id;
    syncActive();
    preset.value = id;
    msg.value = presetNote(id, `已切换为「${existing.name || existing.id}」`);
    saved.value = false;
    return;
  }
  const pid = newProviderId(p.id);
  cfg.providers.push({
    id: pid,
    name: p.label,
    baseUrl: p.baseUrl ?? "",
    apiKey: id === "free-pool" || id === "dsh" ? LOCAL_KEY : "",
    model: p.model ?? "auto",
  });
  cfg.activeProviderId = pid;
  syncActive();
  preset.value = id;
  msg.value = presetNote(id, `已添加「${p.label}」`);
  saved.value = false;
}

/** 预设联动后的提示：新手看得懂，不暴露后端细节 */
function presetNote(id: string, prefix: string): string {
  if (id === "free-pool") return `${prefix}，本地网关免 Key，无需填写`;
  if (id === "dsh") return `${prefix}，地址与模型已填好；需先在本地启动 DSH 服务`;
  return `${prefix}，地址与模型已填好，填入 Key 即可使用`;
}

function applyApiPreset(id: string) {
  if (id === "custom") {
    apiPreset.value = "custom";
    return;
  }
  const p = PRESETS.find((x) => x.id === id);
  if (!p) return;
  if (id === "free-pool" || id === "dsh") {
    cfg.apiFallback.baseUrl = "http://127.0.0.1:8787/v1";
    cfg.apiFallback.model = "auto";
    cfg.apiFallback.apiKey = LOCAL_KEY;
  } else {
    if (p.baseUrl) cfg.apiFallback.baseUrl = p.baseUrl;
    if (p.model) cfg.apiFallback.model = p.model;
  }
}

/** 把「API 兜底」的地址/Key/模型新增为一个 Provider，省得两处重复填写。 */
function syncFallbackToMain() {
  const base = cfg.apiFallback.baseUrl.trim().replace(/\/+$/, "");
  if (!base) return;
  // 本地网关（免费池 / DSH）共享同一个 8787 地址，必须先按预设 id 区分
  const hit = PRESETS.find((x) => x.id === apiPreset.value);
  const existing = hit
    ? cfg.providers.find((x) => x.id === hit.id)
    : cfg.providers.find((x) => x.baseUrl.trim().replace(/\/+$/, "") === base);
  if (existing) {
    cfg.activeProviderId = existing.id;
    syncActive();
    testMsg.value = `已切换为「${existing.name || existing.id}」，请点【保存配置】后再测试`;
    return;
  }
  const pid = newProviderId(hit?.id ?? `fallback-${cfg.providers.length + 1}`);
  cfg.providers.push({
    id: pid,
    name: hit?.label ?? "兜底网关",
    baseUrl: cfg.apiFallback.baseUrl,
    apiKey: cfg.apiFallback.apiKey,
    model: cfg.apiFallback.model,
  });
  cfg.activeProviderId = pid;
  syncActive();
  testMsg.value = "已用备用配置新增服务商，请点【保存配置】后再测试";
  saved.value = false;
}

async function save() {
  saving.value = true;
  msg.value = "";
  saved.value = false;
  try {
    Object.assign(cfg, await api.saveBrainConfig({ ...cfg }));
    emit("saved", { ...cfg });
    msg.value = "已保存";
    saved.value = true;
  } catch (e) {
    msg.value = errMsg(e);
    saved.value = false;
  } finally {
    saving.value = false;
  }
}

/** 与后端一致的端点拼接：去掉尾部斜杠和误粘贴的 /chat/completions，仅用于展示。 */
function endpointOf(base: string): string {
  const b = String(base || "")
    .trim()
    .replace(/\/+$/, "")
    .replace(/\/chat\/completions$/, "")
    .replace(/\/+$/, "");
  return `${b || "(空，后端将回退保存值/默认值)"}/chat/completions`;
}

/** 是否是默认本地网关地址（用户没改过） */
const DEFAULT_LOCAL_BASE = "http://127.0.0.1:8787/v1";

async function testConnection() {
  testing.value = true;
  testMsg.value = "";
  try {
    const r = await api.testBrainConnection({ ...cfg });
    if (r.ok) {
      testMsg.value = `✅ 服务商连接成功，延迟 ${r.latencyMs}ms · 端点 ${endpointOf(cfg.baseUrl)}`;
      return;
    }
    // 模型名不存在（404）：直接给小白能看懂的结论，不再显示生硬的 HTTP 错误
    if (/模型名称错误/.test(r.message) || /404/.test(r.message)) {
      testMsg.value = "❌ 模型名称错误，请检查该平台是否包含此模型";
      return;
    }
    // 主网关失败：默认本地网关 + 兜底是另一个可用云端网关 → 自动静默降级
    const mainBase = cfg.baseUrl.trim().replace(/\/+$/, "");
    const fbBase = cfg.apiFallback.baseUrl.trim().replace(/\/+$/, "");
    const isDefaultLocal = mainBase === DEFAULT_LOCAL_BASE;
    const fallbackReady =
      cfg.apiFallback.enabled &&
      fbBase &&
      fbBase !== mainBase &&
      cfg.apiFallback.apiKey.trim();
    if (isDefaultLocal && fallbackReady) {
      const fbLabel =
        PRESETS.find((p) => (p.baseUrl ?? "").replace(/\/+$/, "") === fbBase)?.label ?? fbBase;
      cfg.baseUrl = cfg.apiFallback.baseUrl;
      cfg.model = cfg.apiFallback.model;
      cfg.apiKey = cfg.apiFallback.apiKey;
      syncActive();
      preset.value = apiPreset.value === "custom" ? "custom" : apiPreset.value;
      testMsg.value = `⚠️ 本地网关连不上，已改用 ${fbLabel}。请点【保存配置】后重新测试。（原错误：${r.message}）`;
      return;
    }
    // 连接层失败（连不上 / 超时）：本地网关未启动是最常见原因，给小白能直接照做的文案
    const targetBase = cfg.baseUrl.trim() || DEFAULT_LOCAL_BASE;
    const localTarget = /127\.0\.0\.1|localhost/i.test(targetBase);
    if (localTarget && /无法建立连接|请求超时|连接失败/.test(r.message)) {
      testMsg.value =
        "❌ 无法连接本地网关。请确保您已下载并启动了 WebToExeLhm-Gateway，或者在设置中更换其他 API 通道。";
      notifyLocalGatewayOffline(r.message);
      return;
    }
    testMsg.value = `❌ 服务商连接失败：${r.message}（${r.latencyMs}ms）· 端点 ${endpointOf(cfg.baseUrl)}`;
    notifyLocalGatewayOffline(r.message);
  } catch (e) {
    const m = errMsg(e);
    testMsg.value = `❌ ${m}`;
    notifyLocalGatewayOffline(m);
  } finally {
    testing.value = false;
  }
}

async function testApiFallback() {
  apiTesting.value = true;
  apiTestMsg.value = "";
  try {
    const r = await api.testBrainConnection({
      ...cfg,
      enabled: true,
      // 清空 Provider 列表，避免后端把「使用中」的服务商覆盖到备用测试参数上
      providers: [],
      activeProviderId: "",
      baseUrl: cfg.apiFallback.baseUrl,
      model: cfg.apiFallback.model,
      apiKey: cfg.apiFallback.apiKey,
      timeoutMs: cfg.apiFallback.timeoutMs,
    });
    if (r.ok) {
      apiTestMsg.value = `✅ 兜底接口可用，延迟 ${r.latencyMs}ms · 端点 ${endpointOf(cfg.apiFallback.baseUrl)}`;
    } else if (/模型名称错误|404/.test(r.message)) {
      apiTestMsg.value = "❌ 模型名称错误，请检查该平台是否包含此模型";
    } else {
      apiTestMsg.value = `❌ 兜底接口失败：${r.message}（${r.latencyMs}ms）· 端点 ${endpointOf(cfg.apiFallback.baseUrl)}`;
      notifyLocalGatewayOffline(r.message);
    }
  } catch (e) {
    const m = errMsg(e);
    apiTestMsg.value = `❌ ${m}`;
    notifyLocalGatewayOffline(m);
  } finally {
    apiTesting.value = false;
  }
}
</script>

<template>
  <div class="card">
    <div class="head">
      <div class="head-left">
        <span class="name">AI 报错自动修复 (智能副驾)</span>
        <span v-if="cfg.enabled" class="brain-now">修复方式: {{ cfg.engine === "api" ? "极速模式" : "免费模式" }}</span>
      </div>
      <span class="state" :class="{ on: cfg.enabled }">{{ cfg.enabled ? "已启用" : "未启用" }}</span>
    </div>

    <div class="row">
      <label class="label" for="brain-enabled">启用自动修复</label>
      <input id="brain-enabled" v-model="cfg.enabled" class="switch" type="checkbox" />
    </div>

    <div class="row">
      <label class="label">修复方式</label>
      <label class="engine-opt">
        <input v-model="cfg.engine" type="radio" value="rpa" />
        免费模式 (通过网页 AI 修复)
      </label>
      <label class="engine-opt">
        <input v-model="cfg.engine" type="radio" value="api" />
        极速模式 (使用 API 修复)
      </label>
    </div>
    <p v-if="cfg.engine === 'rpa'" class="note engine-note">
      免费模式：出错时自动让网页 AI 帮忙修复，不需要填写任何配置。
    </p>
    <p v-else class="note engine-note">
      极速模式：直接调用下方 API 修复，速度更快，无需等待网页加载。
    </p>

    <div v-if="cfg.engine === 'api'" class="api-config">
      <p class="note api-tip">
        推荐选择「硅基流动 (需 Key)」并填入 Key，可秒级修复代码，无需等待网页加载。
      </p>

      <div class="divider"><span>API 服务商配置（可配置多个）</span></div>

      <div class="row">
        <button class="mini" @click="importBrainPack">📦 导入 JSON 扩展包</button>
      </div>

      <div class="prov-list">
        <div
          v-for="(p, i) in cfg.providers"
          :key="p.id"
          class="prov-item"
          :class="{
            active: cfg.activeProviderId === p.id,
            preset: isPreset(p),
            custom: !isPreset(p),
          }"
        >
          <div class="prov-head">
            <input
              class="switch"
              type="radio"
              :checked="cfg.activeProviderId === p.id"
              title="设为当前使用的服务商"
              @change="setActive(p)"
            />
            <input
              v-model.trim="p.name"
              class="input prov-name"
              placeholder="名称"
              spellcheck="false"
              @input="saved = false"
            />
            <span v-if="isPreset(p)" class="prov-type tag-preset">预置</span>
            <span v-else class="prov-type tag-custom">自定义</span>
            <span class="prov-tag">{{ cfg.activeProviderId === p.id ? "使用中" : "备用" }}</span>
            <button
              class="mini danger"
              :disabled="cfg.providers.length <= 1"
              title="删除该服务商（删完需保存）"
              @click="removeProvider(i)"
            >
              删除
            </button>
          </div>
          <div class="prov-body">
            <input
              v-model.trim="p.baseUrl"
              class="input"
              type="text"
              spellcheck="false"
              placeholder="https://api.example.com/v1"
              @input="syncActive"
            />
            <div v-if="providerKind(p) === 'siliconflow'" class="key-line">
              <input
                v-model.trim="p.apiKey"
                class="input"
                type="password"
                spellcheck="false"
                placeholder="粘贴硅基流动的 API Key"
                @input="syncActive"
              />
            </div>
            <input
              v-else
              v-model.trim="p.apiKey"
              class="input"
              type="password"
              spellcheck="false"
              :disabled="isLocalGateway(p)"
              :placeholder="isLocalGateway(p) ? '本地网关免 Key，无需填写' : 'API Key'"
              @input="syncActive"
            />
            <div class="prov-model">
              <select
                v-if="modelOptions(p).length > 0 && !manualModel[p.id]"
                v-model="p.model"
                class="input"
                title="直接选择模型，避免手动输入出错"
                @change="syncActive"
              >
                <option v-for="m in modelOptions(p)" :key="m" :value="m">{{ modelLabel(m) }}</option>
              </select>
              <input
                v-else
                v-model.trim="p.model"
                class="input"
                type="text"
                spellcheck="false"
                placeholder="模型名，可手动填写或点右侧获取列表"
                @input="syncActive"
              />
              <button
                v-if="modelOptions(p).length > 0 && !isLocalGateway(p)"
                class="mini toggle"
                :title="manualModel[p.id] ? '切回下拉选择' : '手动输入模型名'"
                @click="manualModel[p.id] = !manualModel[p.id]"
              >
                {{ manualModel[p.id] ? "📋 下拉选择" : "✍️ 手动输入" }}
              </button>
              <button
                v-if="!isLocalGateway(p)"
                class="mini fetch"
                :disabled="fetchingId === p.id || !p.baseUrl.trim()"
                @click="fetchModels(p)"
              >
                {{ fetchingId === p.id ? "获取中…" : "🔄 获取模型列表" }}
              </button>
            </div>
            <p v-if="providerKind(p) === 'free'" class="prov-tip">
              本地网关免 Key，无需填写；模型选「自动切换」即可。
            </p>
            <p v-else-if="providerKind(p) === 'dsh'" class="prov-tip">
              需先在本地安装 DSH 并加载 ai-swe-full 插件才可使用。
            </p>
            <p v-else-if="providerKind(p) === 'siliconflow'" class="prov-tip">
              填入 Key 即可享受极速满血版代码修复。
            </p>
            <p v-if="fetchMsg[p.id]" class="prov-msg" :class="{ ok: fetchMsg[p.id].startsWith('✅') }">
              {{ fetchMsg[p.id] }}
            </p>
          </div>
        </div>
      </div>

      <div class="row">
        <button class="mini" @click="addProvider">＋ 新增服务商</button>
        <select v-model="preset" class="input prov-preset" @change="applyPreset(preset)">
          <option value="custom">自定义</option>
          <option v-for="p in PRESETS" :key="p.id" :value="p.id">{{ p.label }}</option>
        </select>
        <button class="mini" :disabled="!cfg.apiFallback.baseUrl.trim()" @click="syncFallbackToMain">
          用备用配置新增
        </button>
      </div>
      <p class="hint prov-hint">点左侧圆点选择当前使用的服务商。</p>

      <div class="row">
        <label class="label" for="brain-cross">交叉审查</label>
        <input id="brain-cross" v-model="cfg.crossReview" class="switch" type="checkbox" />
        <span class="hint">生成后先发给备选模型审查，再本地编译（仅首轮生效）</span>
      </div>

      <div class="row">
        <label class="label" for="brain-debate">多智体辩论</label>
        <input id="brain-debate" v-model="cfg.debate.enabled" class="switch" type="checkbox" />
        <span class="hint">编译失败先请审查员给出修改建议，再连同报错回传主脑</span>
      </div>

      <div v-if="cfg.debate.enabled" class="row">
        <label class="label" for="brain-reviewer">审查员模型</label>
        <input
          id="brain-reviewer"
          v-model.trim="cfg.debate.reviewerModel"
          class="input"
          type="text"
          spellcheck="false"
          placeholder="留空 = 用上方模型；可填 kimi / qwen 等网关支持的模型"
        />
        <input
          v-model.number="cfg.debate.maxRounds"
          class="input num"
          type="number"
          min="1"
          max="3"
          title="最多辩论轮数"
        />
        <span class="hint">轮</span>
      </div>

      <div class="divider"><span>备用 API（可选）</span></div>

      <div class="row">
        <label class="label" for="fb-enabled">启用备用</label>
        <input id="fb-enabled" v-model="cfg.apiFallback.enabled" class="switch" type="checkbox" />
        <button
          class="btn"
          :disabled="apiTesting || !cfg.apiFallback.baseUrl"
          @click="testApiFallback"
        >
          {{ apiTesting ? "测试中…" : "测试备用接口" }}
        </button>
        <span class="hint">网页方式修复失败时，自动改用这里配置的 API</span>
      </div>

      <div class="row">
        <label class="label" for="fb-preset">预设模板</label>
        <select id="fb-preset" v-model="apiPreset" class="input" @change="applyApiPreset(apiPreset)">
          <option value="custom">自定义</option>
          <option v-for="p in PRESETS" :key="p.id" :value="p.id">{{ p.label }}</option>
        </select>
        <span class="hint">选预设后地址与模型自动填好</span>
      </div>

      <div class="row">
        <label class="label" for="fb-url">接口地址</label>
        <input id="fb-url" v-model.trim="cfg.apiFallback.baseUrl" class="input" type="text" spellcheck="false" />
      </div>

      <div class="row">
        <label class="label" for="fb-key">API Key</label>
        <div v-if="fallbackKind === 'siliconflow'" class="key-line">
          <input
            id="fb-key"
            v-model.trim="cfg.apiFallback.apiKey"
            class="input"
            type="password"
            spellcheck="false"
            placeholder="粘贴硅基流动的 API Key"
          />
        </div>
        <input
          v-else
          id="fb-key"
          v-model.trim="cfg.apiFallback.apiKey"
          class="input"
          type="password"
          spellcheck="false"
          :disabled="fallbackLocal"
          :placeholder="fallbackLocal ? '本地网关免 Key，无需填写' : 'API Key'"
        />
      </div>

      <div class="row">
        <label class="label" for="fb-model">模型名称</label>
        <select
          v-if="fbModelOptions.length"
          id="fb-model"
          v-model.trim="cfg.apiFallback.model"
          class="input"
        >
          <option v-for="m in fbModelOptions" :key="m" :value="m">{{ modelLabel(m) }}</option>
        </select>
        <input v-else id="fb-model" v-model.trim="cfg.apiFallback.model" class="input" type="text" spellcheck="false" placeholder="模型名" />
      </div>

      <div class="row">
        <label class="label" for="fb-timeout">超时 (ms)</label>
        <input id="fb-timeout" v-model.number="cfg.apiFallback.timeoutMs" class="input" type="number" min="5000" max="180000" step="1000" />
        <span class="hint">代码生成较慢，建议 60000</span>
      </div>

      <p v-if="fallbackKind === 'free'" class="free-pool-hint">
        本地网关免 Key，无需填写；模型选「自动切换」即可。
      </p>
      <p v-else-if="fallbackKind === 'dsh'" class="free-pool-hint">
        需先在本地安装 DSH 并加载 ai-swe-full 插件才可使用。
      </p>
      <p v-else-if="fallbackKind === 'siliconflow'" class="prov-tip">
        填入 Key 即可享受极速满血版代码修复。
      </p>

      <p v-if="apiTestMsg" class="test" :class="{ ok: apiTestMsg.startsWith('✅') }">{{ apiTestMsg }}</p>
    </div>

    <div class="foot">
      <button class="btn primary" :disabled="saving" @click="save">
        {{ saving ? "保存中…" : "保存配置" }}
      </button>
      <button
        v-if="cfg.engine === 'api'"
        class="btn"
        :disabled="testing"
        @click="testConnection"
      >
        {{ testing ? "测试中…" : "测试服务商接口" }}
      </button>
      <span v-if="cfg.engine === 'api'" class="hint">测试的是上方「使用中」的服务商</span>
      <span v-if="msg" class="msg" :class="{ err: !saved }">{{ msg }}</span>
    </div>
    <p v-if="testMsg" class="test" :class="{ ok: testMsg.startsWith('✅') }">{{ testMsg }}</p>
  </div>
</template>

<style scoped>
.card {
  background: var(--bg-panel); border: 1px solid var(--border-color); border-radius: 10px; padding: 16px;
}
.head { display: flex; align-items: flex-start; justify-content: space-between; margin-bottom: 12px; gap: 10px; }
.head-left { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.name { font-size: 14px; font-weight: 600; }
.brain-now { font-size: 11px; color: #8fa0c0; }
.state { font-size: 11px; padding: 3px 9px; border-radius: 20px; background: #332a12; color: #e8b34b; flex-shrink: 0; }
.state.on { background: #14301f; color: #67d19a; }
.row { display: flex; align-items: center; gap: 10px; margin-bottom: 10px; }
.label { width: 78px; flex-shrink: 0; font-size: 12px; color: var(--text-muted); }
.input {
  flex: 1; min-width: 0; padding: 7px 10px; border-radius: 6px; font-size: 12px;
  border: 1px solid var(--border-color); background: var(--bg-base); color: var(--text-main);
  font-family: Consolas, monospace;
}
select.input { font-family: inherit; }
.input.num { flex: 0 0 64px; font-family: inherit; }
.input:focus { outline: none; border-color: var(--accent); }
.switch { width: 16px; height: 16px; accent-color: var(--accent); cursor: pointer; }
.hint { font-size: 11px; color: var(--text-muted); }
.engine-opt { display: flex; align-items: center; gap: 4px; font-size: 12px; color: var(--text-main); cursor: pointer; }
.engine-opt input { accent-color: var(--accent); cursor: pointer; }
.engine-note { margin: -4px 0 10px 88px; }
.note { font-size: 12px; color: var(--text-muted); line-height: 1.7; margin: 4px 0 12px; }
.api-tip { margin: 0 0 10px; color: #8a8a93; }
.divider { display: flex; align-items: center; gap: 10px; margin: 14px 0 10px; font-size: 12px; color: var(--text-muted); }
.divider::before, .divider::after { content: ""; flex: 1; height: 1px; background: var(--border-color); }
/* 设置页宽度有限：API 兜底参数较多，单独允许换行，避免按钮挤压 */
.foot { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.mini { padding: 4px 10px; font-size: 12px; border-radius: 6px; border: 1px solid var(--border-color); background: transparent; color: var(--text-muted); cursor: pointer; }
.mini:disabled { opacity: 0.5; cursor: not-allowed; }
.btn {
  padding: 9px 16px; border-radius: 6px; font-size: 13px; cursor: pointer;
  border: 1px solid var(--border-color); background: var(--bg-panel); color: var(--text-main);
}
.btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
.btn:disabled { opacity: 0.5; cursor: not-allowed; }
.msg { font-size: 12px; color: var(--success); }
.msg.err { color: var(--error); }
.test { font-size: 12px; margin: 10px 0 0; color: var(--error); }
.test.ok { color: var(--success); }
/* Provider 列表：多网关可切换，激活项高亮 */
.prov-list { display: flex; flex-direction: column; gap: 8px; margin-bottom: 10px; }
.prov-item {
  border: 1px solid var(--border-color); border-radius: 8px; padding: 8px 10px;
  background: var(--bg-base); transition: border-color 0.15s ease;
}
.prov-item.active { border-color: var(--accent); box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--accent) 22%, transparent); }
.prov-head { display: flex; align-items: center; gap: 8px; margin-bottom: 6px; }
.prov-name { flex: 0 1 220px; font-family: inherit; }
.prov-tag {
  font-size: 10px; padding: 2px 8px; border-radius: 20px;
  background: var(--bg-panel); color: var(--text-muted); flex-shrink: 0;
}
.prov-item.active .prov-tag { background: color-mix(in srgb, var(--accent) 15%, transparent); color: var(--accent); }
/* 预置 vs 自定义区分 */
.prov-item.preset { background: var(--bg-panel, #232323); opacity: 0.9; }
.prov-item.custom { background: linear-gradient(180deg, color-mix(in srgb, var(--accent) 6%, transparent), transparent); border-color: color-mix(in srgb, var(--accent) 30%, transparent); }
.prov-type { font-size: 10px; padding: 1px 7px; border-radius: 10px; flex-shrink: 0; }
.tag-preset { background: rgba(128, 128, 128, 0.18); color: #9a9a9a; border: 1px solid rgba(128, 128, 128, 0.25); }
.tag-custom { background: color-mix(in srgb, var(--accent) 12%, transparent); color: var(--accent); border: 1px solid color-mix(in srgb, var(--accent) 30%, transparent); }
/* 删除按钮红色 */
.mini.danger { color: #ff8a8a; border-color: rgba(255, 100, 100, 0.35); background: rgba(255, 80, 80, 0.08); }
.mini.danger:hover:not(:disabled) { background: rgba(255, 80, 80, 0.18); color: #ff6b6b; border-color: rgba(255, 100, 100, 0.55); }
.mini.danger:disabled { opacity: 0.35; cursor: not-allowed; }
.prov-body { display: flex; flex-direction: column; gap: 6px; }
.free-pool-hint {
  font-size: 11.5px; color: var(--accent); line-height: 1.6;
  padding: 6px 10px; border-radius: 6px;
  background: color-mix(in srgb, var(--accent) 8%, transparent);
  border: 1px solid color-mix(in srgb, var(--accent) 20%, transparent);
}
.key-line { display: flex; align-items: center; gap: 8px; flex: 1; min-width: 0; }
.key-line .input { flex: 1; min-width: 0; }
.apply-link { flex-shrink: 0; font-size: 11.5px; color: var(--accent); text-decoration: none; white-space: nowrap; }
.apply-link:hover { text-decoration: underline; }
.prov-tip { margin: 0; font-size: 11.5px; color: var(--text-muted); line-height: 1.6; }
.prov-model { display: flex; align-items: center; gap: 8px; }
.fetch { white-space: nowrap; flex-shrink: 0; }
.prov-msg { margin: 0; font-size: 11px; color: var(--text-muted); line-height: 1.5; }
.prov-msg.ok { color: var(--success); }
.prov-preset { flex: 0 1 220px; font-family: inherit; }
.prov-hint { margin: 0 0 12px; }
</style>
