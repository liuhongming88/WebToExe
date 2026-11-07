<script setup lang="ts">
import { computed, onMounted, reactive, ref } from "vue";
import { api, errMsg, type BrainConfig, type Provider } from "../api/invoke";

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
    label: "内置免费池 (免 Key · 推荐)",
    baseUrl: "",
    model: "free-pool",
    models: ["openai-fast", "gpt-oss-20b"],
  },
  {
    id: "zhipu",
    label: "智谱 GLM（云端）",
    baseUrl: "https://open.bigmodel.cn/api/paas/v4",
    model: "glm-5.3",
    models: ["glm-5.3", "glm-5.3-flash", "glm-5.3-flashx", "glm-5.2", "glm-4.7", "glm-4.7-flashx", "glm-4.7-flash"],
  },
  {
    id: "deepseek",
    label: "DeepSeek 官方 API",
    baseUrl: "https://api.deepseek.com",
    model: "deepseek-flash",
    models: ["deepseek-flash", "deepseek-v4-flash", "deepseek-v4-pro"],
  },
  {
    id: "qwen",
    label: "阿里云百炼（通义）",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    model: "qwen3.7-plus",
    models: ["qwen3.7-plus", "qwen3.8-max", "qwen3.8-flash", "qwen3.7-flash", "qwen3-coder-plus", "qwen3-coder-flash"],
  },
  {
    id: "doubao",
    label: "豆包 / 火山方舟",
    baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
    model: "doubao-seed-2-0-pro-260215",
    models: ["doubao-seed-2-0-pro-260215", "doubao-seed-2-0-lite-260428", "doubao-seed-2-0-code-preview-260215", "doubao-seed-1-8-251228", "doubao-seed-2-1-pro-260915"],
  },
  { id: "dsh", label: "本地 dsh 网关（默认）", baseUrl: "http://127.0.0.1:3000/v1", model: "deepseek-chat" },
  {
    id: "newapi",
    label: "new-api 聚合网关（自建 Docker）",
    baseUrl: "http://127.0.0.1:3000/v1",
    model: "deepseek-chat",
    models: [
      "deepseek-chat",
      "deepseek-ai/DeepSeek-V3",
      "Qwen/Qwen3-8B",
      "moonshotai/Kimi-K2-Instruct",
    ],
  },
  {
    id: "freellm",
    label: "Free LLM Router（freellmapi 自建）",
    baseUrl: "http://127.0.0.1:3001/v1",
    model: "deepseek-chat",
    models: ["deepseek-chat", "deepseek-ai/DeepSeek-V3", "Qwen/Qwen3-8B"],
  },
  { id: "ollama", label: "Ollama（本地免 Key）", baseUrl: "http://127.0.0.1:11434/v1", model: "qwen2.5:7b" },
  {
    id: "siliconflow",
    label: "硅基流动 SiliconFlow",
    baseUrl: "https://api.siliconflow.cn/v1",
    model: "deepseek-ai/DeepSeek-V3",
    models: ["deepseek-ai/DeepSeek-V3", "Qwen/Qwen3-8B", "moonshotai/Kimi-K2-Instruct"],
  },
  {
    id: "inscode",
    label: "Inscode 中转站",
    baseUrl: "https://inscode.net/v1",
    model: "deepseek-chat",
    models: ["deepseek-chat", "deepseek-reasoner"],
  },
];

const cfg = reactive<BrainConfig>({
  enabled: false,
  engine: "rpa",
  baseUrl: "http://127.0.0.1:3000/v1",
  model: "deepseek-chat",
  apiKey: "",
  crossReview: false,
  timeoutMs: 5000,
  apiFallback: {
    enabled: false,
    baseUrl: "https://open.bigmodel.cn/api/paas/v4",
    model: "glm-5.3",
    apiKey: "",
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
const preset = ref("");
/** 保存成功后通知外层（设置页极简卡头据此刷新「已配置/未配置」状态） */
const emit = defineEmits<{ saved: [cfg: BrainConfig] }>();
const apiPreset = ref("zhipu");
const saving = ref(false);
const testing = ref(false);
const msg = ref("");
const saved = ref(false);
const testMsg = ref("");
const apiTesting = ref(false);
const apiTestMsg = ref("");
/** 各 Provider 已拉取到的模型名（datalist 数据源） */
const modelsByProvider = ref<Record<string, string[]>>({});
const fetchMsg = ref<Record<string, string>>({});
const fetchingId = ref("");

const activeProvider = computed<Provider | null>(
  () => cfg.providers.find((p) => p.id === cfg.activeProviderId) ?? null,
);
/** 激活项是否为内置免费池：隐藏地址/Key 输入，显示免配置提示 */
const isFreePoolActive = computed(
  () =>
    activeProvider.value?.id === "free-pool" ||
    activeProvider.value?.model?.trim() === "free-pool",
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
    name: "新 Provider",
    baseUrl: "http://127.0.0.1:3000/v1",
    apiKey: "",
    model: "deepseek-chat",
  });
  cfg.activeProviderId = id;
  syncActive();
  saved.value = false;
  msg.value = "已新增 Provider，填好地址与模型后保存";
}

function removeProvider(index: number) {
  if (cfg.providers.length <= 1) return;
  const removed = cfg.providers.splice(index, 1)[0];
  if (cfg.activeProviderId === removed.id) {
    cfg.activeProviderId = cfg.providers[0].id;
    syncActive();
  }
  saved.value = false;
}

/** 下拉候选：已拉取的模型 + 预设自带的常用模型，去重 */
function modelsOf(id: string): string[] {
  const p = cfg.providers.find((x) => x.id === id);
  const fetched = modelsByProvider.value[id] ?? [];
  const base = (p?.baseUrl ?? "").trim().replace(/\/+$/, "");
  const presetModels = PRESETS.find((x) => (x.baseUrl ?? "").replace(/\/+$/, "") === base)?.models ?? [];
  return [...new Set([...fetched, ...presetModels])];
}

/** 拉取模型列表：404/不支持时只提示，不阻断手动输入 */
async function fetchModels(p: Provider) {
  if (fetchingId.value) return;
  fetchingId.value = p.id;
  fetchMsg.value[p.id] = "正在请求 /models…";
  try {
    const r = await api.fetchGatewayModels(p.baseUrl, p.apiKey);
    modelsByProvider.value[p.id] = r.models;
    fetchMsg.value[p.id] = r.ok ? `✅ ${r.message}` : r.message;
    if (r.models.length && !p.model.trim()) {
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
      cfg.providers.push({
        id: "default",
        name: "默认网关",
        baseUrl: cfg.baseUrl,
        apiKey: cfg.apiKey,
        model: cfg.model,
      });
      cfg.activeProviderId = "default";
    }
    if (!cfg.providers.some((p) => p.id === cfg.activeProviderId)) {
      cfg.activeProviderId = cfg.providers[0].id;
    }
    syncActive();
    const hitApi = PRESETS.find((p) => p.baseUrl && p.baseUrl === cfg.apiFallback.baseUrl);
    apiPreset.value = hitApi ? hitApi.id : "";
    // 兼容旧配置：曾有版本把两个模型名用斜杠拼在一起（如 glm-4.7-flash/GLM-4.6V-Flash）
    if (hitApi?.id === "zhipu" && cfg.apiFallback.model.includes("/GLM-")) {
      cfg.apiFallback.model = cfg.apiFallback.model.split("/")[0];
    }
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
    preset.value = "";
    msg.value = "已导入扩展包配置，请点【保存配置】生效";
    saved.value = false;
  } catch (e) {
    msg.value = errMsg(e);
    saved.value = false;
  }
}

/** 从预设新增一个 Provider；已存在相同地址时直接切换为激活项 */
function applyPreset(id: string) {
  const p = PRESETS.find((x) => x.id === id);
  if (!p) return;
  // 内置免费池：id 必须恒为 "free-pool"，Rust 据此走免 Key 降级链路
  if (id === "free-pool") {
    const existing = cfg.providers.find((x) => x.id === "free-pool");
    if (existing) {
      cfg.activeProviderId = existing.id;
    } else {
      cfg.providers.push({
        id: "free-pool",
        name: "内置免费池 (免 Key)",
        baseUrl: "",
        apiKey: "",
        model: "free-pool",
      });
      cfg.activeProviderId = "free-pool";
    }
    syncActive();
    preset.value = "";
    msg.value = "已启用内置免费池（Pollinations → OVH 自动降级，免 Key）";
    saved.value = false;
    return;
  }
  const base = (p.baseUrl ?? "").replace(/\/+$/, "");
  const existing = base ? cfg.providers.find((x) => x.baseUrl.trim().replace(/\/+$/, "") === base) : undefined;
  if (existing) {
    cfg.activeProviderId = existing.id;
    syncActive();
    preset.value = "";
    msg.value = `已切换为「${existing.name || existing.id}」`;
    saved.value = false;
    return;
  }
  const pid = newProviderId(p.id);
  cfg.providers.push({
    id: pid,
    name: p.label,
    baseUrl: p.baseUrl ?? "",
    apiKey: "",
    model: p.model ?? "",
  });
  cfg.activeProviderId = pid;
  syncActive();
  preset.value = "";
  msg.value = `已添加「${p.label}」，填写 Key 后保存即可`;
  saved.value = false;
}

function applyApiPreset(id: string) {
  const p = PRESETS.find((x) => x.id === id);
  if (!p) return;
  if (p.baseUrl) cfg.apiFallback.baseUrl = p.baseUrl;
  if (p.model) cfg.apiFallback.model = p.model;
  if (p.id === "ollama") cfg.apiFallback.apiKey = "";
}

/** 把「API 兜底」的地址/Key/模型新增为一个 Provider，省得两处重复填写。 */
function syncFallbackToMain() {
  if (!cfg.apiFallback.baseUrl.trim()) return;
  const base = cfg.apiFallback.baseUrl.trim().replace(/\/+$/, "");
  const existing = cfg.providers.find((x) => x.baseUrl.trim().replace(/\/+$/, "") === base);
  const hit = PRESETS.find((x) => (x.baseUrl ?? "").replace(/\/+$/, "") === base);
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
  testMsg.value = "已用兜底配置新增 Provider，请点【保存配置】后再测试";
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
const DEFAULT_LOCAL_BASE = "http://127.0.0.1:3000/v1";

/** 当前生效的大脑提供商名称：优先读激活 Provider，其次按地址匹配预设 */
const currentBrainLabel = computed(() => {
  const p = activeProvider.value;
  const url = (p?.baseUrl || cfg.baseUrl || "").trim();
  const model = p?.model || cfg.model;
  if (!url) return "未启用";
  const hit = PRESETS.find((x) => x.baseUrl === url);
  return `${hit?.label || p?.name || url}（${model}）`;
});

async function testConnection() {
  testing.value = true;
  testMsg.value = "";
  try {
    const r = await api.testBrainConnection({ ...cfg });
    if (r.ok) {
      testMsg.value = `✅ 主网关连接成功，延迟 ${r.latencyMs}ms · 端点 ${endpointOf(cfg.baseUrl)}`;
      return;
    }
    // 主网关失败：如果是默认本地网关 + 兜底已配置有效 → 自动静默降级
    const isDefaultLocal = cfg.baseUrl.trim().replace(/\/+$/, "") === DEFAULT_LOCAL_BASE;
    const fallbackReady =
      cfg.apiFallback.enabled &&
      cfg.apiFallback.baseUrl.trim() &&
      cfg.apiFallback.apiKey.trim();
    if (isDefaultLocal && fallbackReady) {
      const fbUrl = cfg.apiFallback.baseUrl.trim();
      const fbLabel =
        PRESETS.find((p) => p.baseUrl === fbUrl)?.label ?? fbUrl;
      cfg.baseUrl = fbUrl;
      cfg.model = cfg.apiFallback.model;
      cfg.apiKey = cfg.apiFallback.apiKey;
      syncActive();
      preset.value = "";
      testMsg.value = `⚠️ 本地网关失败，已自动降级为 ${fbLabel}。请点【保存配置】后重新测试。（原错误：${r.message}）`;
      return;
    }
    testMsg.value = `❌ 主网关失败：${r.message}（${r.latencyMs}ms）· 端点 ${endpointOf(cfg.baseUrl)}`;
  } catch (e) {
    testMsg.value = `❌ ${errMsg(e)}`;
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
      baseUrl: cfg.apiFallback.baseUrl,
      model: cfg.apiFallback.model,
      apiKey: cfg.apiFallback.apiKey,
      timeoutMs: cfg.apiFallback.timeoutMs,
    });
    apiTestMsg.value = r.ok
      ? `✅ 兜底接口可用，延迟 ${r.latencyMs}ms · 端点 ${endpointOf(cfg.apiFallback.baseUrl)}`
      : `❌ 兜底接口失败：${r.message}（${r.latencyMs}ms）· 端点 ${endpointOf(cfg.apiFallback.baseUrl)}`;
  } catch (e) {
    apiTestMsg.value = `❌ ${errMsg(e)}`;
  } finally {
    apiTesting.value = false;
  }
}
</script>

<template>
  <div class="card">
    <div class="head">
      <div class="head-left">
        <span class="name">副大脑 / 自动路由</span>
        <span v-if="cfg.enabled" class="brain-now">当前大脑: {{ currentBrainLabel }}</span>
      </div>
      <span class="state" :class="{ on: cfg.enabled }">{{ cfg.enabled ? "已启用" : "未启用" }}</span>
    </div>

    <div class="row">
      <label class="label" for="brain-enabled">启用副大脑</label>
      <input id="brain-enabled" v-model="cfg.enabled" class="switch" type="checkbox" />
    </div>

    <div class="row">
      <label class="label">副脑引擎</label>
      <label class="engine-opt">
        <input v-model="cfg.engine" type="radio" value="rpa" />
        网页 RPA（豆包·默认）
      </label>
      <label class="engine-opt">
        <input v-model="cfg.engine" type="radio" value="api" />
        API 网关
      </label>
      <button class="mini" @click="importBrainPack">📦 导入 JSON 扩展包</button>
    </div>
    <p class="note engine-note">
      网页 RPA：借中间网页 AI 做副脑，30 秒超时；超时/失败自动降级到下方 API 网关，再不行用本地正则。
      自愈（网页改版自动修选择器）始终走 API 网关。
    </p>

    <div class="divider"><span>Provider 网关（可配置多个）</span></div>

    <div class="prov-list">
      <div
        v-for="(p, i) in cfg.providers"
        :key="p.id"
        class="prov-item"
        :class="{ active: cfg.activeProviderId === p.id }"
      >
        <div class="prov-head">
          <input
            class="switch"
            type="radio"
            :checked="cfg.activeProviderId === p.id"
            title="设为当前激活网关"
            @change="setActive(p)"
          />
          <input
            v-model.trim="p.name"
            class="input prov-name"
            placeholder="名称"
            spellcheck="false"
            @input="saved = false"
          />
          <span class="prov-tag">{{ cfg.activeProviderId === p.id ? "激活中" : "备用" }}</span>
          <button
            class="mini"
            :disabled="cfg.providers.length <= 1"
            title="删除该 Provider"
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
            :disabled="p.id === 'free-pool'"
            placeholder="https://api.example.com/v1"
            @input="syncActive"
          />
          <input
            v-model.trim="p.apiKey"
            class="input"
            type="password"
            spellcheck="false"
            :disabled="p.id === 'free-pool'"
            placeholder="API Key（本地免 Key 服务留空）"
            @input="syncActive"
          />
          <div v-if="p.id === 'free-pool'" class="free-pool-hint">
            已启用 Pollinations + OVH 免费算力，无需配置 Key。首选 openai-fast，失败自动降级 gpt-oss-20b。
          </div>
          <div class="prov-model">
            <input
              v-model.trim="p.model"
              class="input"
              type="text"
              spellcheck="false"
              :disabled="p.id === 'free-pool'"
              :list="`models-${p.id}`"
              placeholder="模型名，可手动填写"
              @input="syncActive"
            />
            <datalist :id="`models-${p.id}`">
              <option v-for="m in modelsOf(p.id)" :key="m" :value="m" />
            </datalist>
            <button
              class="mini fetch"
              :disabled="fetchingId === p.id || (!p.baseUrl.trim() && p.id !== 'free-pool')"
              @click="fetchModels(p)"
            >
              {{ fetchingId === p.id ? "获取中…" : "🔄 获取模型列表" }}
            </button>
          </div>
          <p v-if="fetchMsg[p.id]" class="prov-msg" :class="{ ok: fetchMsg[p.id].startsWith('✅') }">
            {{ fetchMsg[p.id] }}
          </p>
        </div>
      </div>
    </div>

    <div class="row">
      <button class="mini" @click="addProvider">＋ 新增 Provider</button>
      <select v-model="preset" class="input prov-preset" @change="applyPreset(preset)">
        <option value="">从预设添加…</option>
        <option v-for="p in PRESETS" :key="p.id" :value="p.id">{{ p.label }}</option>
      </select>
      <button class="mini" :disabled="!cfg.apiFallback.baseUrl.trim()" @click="syncFallbackToMain">
        用兜底配置新增
      </button>
    </div>
    <p class="hint prov-hint">
      勾选圆点切换当前激活 Provider；报错清洗、路由改写与辩论审查都走激活项。
    </p>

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
        :list="`models-${cfg.activeProviderId}`"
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

    <p class="note">
      用于报错清洗、Prompt 改写与连通性测试。超时 {{ cfg.timeoutMs }}ms；网关不可用时自动回退本地正则清洗。
      路由选择由本机 model_stats.json 的战绩自动计算，不再由用户手动选择。
    </p>

    <div class="divider"><span>API 兜底生成</span></div>

    <div class="row">
      <label class="label" for="fb-enabled">启用兜底</label>
      <input id="fb-enabled" v-model="cfg.apiFallback.enabled" class="switch" type="checkbox" />
      <button class="btn" :disabled="apiTesting || !cfg.apiFallback.baseUrl" @click="testApiFallback">
        {{ apiTesting ? "测试中…" : "测试兜底接口" }}
      </button>
      <span class="hint">3 个网页站点全部失败时，改用此 API 直接生成代码</span>
    </div>

    <div class="row">
      <label class="label" for="fb-preset">预设模板</label>
      <select id="fb-preset" v-model="apiPreset" class="input" @change="applyApiPreset(apiPreset)">
        <option value="">自定义</option>
        <option v-for="p in PRESETS" :key="p.id" :value="p.id">{{ p.label }}</option>
      </select>
      <span class="hint">选提供商后只需粘贴 Key</span>
    </div>

    <div class="row">
      <label class="label" for="fb-url">接口地址</label>
      <input id="fb-url" v-model.trim="cfg.apiFallback.baseUrl" class="input" type="text" spellcheck="false" />
    </div>

    <div class="row">
      <label class="label" for="fb-key">API Key</label>
      <input
        id="fb-key"
        v-model.trim="cfg.apiFallback.apiKey"
        class="input"
        type="password"
        spellcheck="false"
        placeholder="免 Key 服务留空"
      />
    </div>

    <div class="row">
      <label class="label" for="fb-model">模型名称</label>
      <input id="fb-model" v-model.trim="cfg.apiFallback.model" class="input" type="text" spellcheck="false" placeholder="模型名，如 deepseek-chat" />
    </div>

    <div class="row">
      <label class="label" for="fb-timeout">超时 (ms)</label>
      <input id="fb-timeout" v-model.number="cfg.apiFallback.timeoutMs" class="input" type="number" min="5000" max="180000" step="1000" />
      <span class="hint">代码生成较慢，建议 60000</span>
    </div>

    <p v-if="apiTestMsg" class="test" :class="{ ok: apiTestMsg.startsWith('✅') }">{{ apiTestMsg }}</p>

    <div class="foot">
      <button class="btn primary" :disabled="saving" @click="save">
        {{ saving ? "保存中…" : "保存配置" }}
      </button>
      <button class="btn" :disabled="testing" @click="testConnection">
        {{ testing ? "测试中…" : "测试主网关" }}
      </button>
      <span class="hint">主网关是上方激活的 Provider，与兜底配置无关</span>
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
.prov-item.active { border-color: var(--accent); box-shadow: inset 0 0 0 1px rgba(110, 168, 254, 0.22); }
.prov-head { display: flex; align-items: center; gap: 8px; margin-bottom: 6px; }
.prov-name { flex: 0 1 220px; font-family: inherit; }
.prov-tag {
  font-size: 10px; padding: 2px 8px; border-radius: 20px;
  background: var(--bg-panel); color: var(--text-muted); flex-shrink: 0;
}
.prov-item.active .prov-tag { background: rgba(110, 168, 254, 0.15); color: var(--accent); }
.prov-body { display: flex; flex-direction: column; gap: 6px; }
.free-pool-hint {
  font-size: 11.5px; color: var(--accent); line-height: 1.6;
  padding: 6px 10px; border-radius: 6px;
  background: rgba(110, 168, 254, 0.08);
  border: 1px solid rgba(110, 168, 254, 0.2);
}
.prov-model { display: flex; align-items: center; gap: 8px; }
.fetch { white-space: nowrap; flex-shrink: 0; }
.prov-msg { margin: 0; font-size: 11px; color: var(--text-muted); line-height: 1.5; }
.prov-msg.ok { color: var(--success); }
.prov-preset { flex: 0 1 220px; font-family: inherit; }
.prov-hint { margin: 0 0 12px; }
</style>
