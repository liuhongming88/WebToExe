<script setup lang="ts">
import { computed, onMounted, reactive, ref } from "vue";
import { api, errMsg, type BrainConfig } from "../api/invoke";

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
});
const preset = ref("dsh");
const apiPreset = ref("zhipu");
const saving = ref(false);
const testing = ref(false);
const msg = ref("");
const saved = ref(false);
const testMsg = ref("");
const apiTesting = ref(false);
const apiTestMsg = ref("");

onMounted(async () => {
  try {
    const loaded = await api.getBrainConfig();
    // 旧版本 brain.json 可能没有 debate 字段，补默认值避免模板取空
    if (!loaded.debate) loaded.debate = { enabled: false, reviewerModel: "", maxRounds: 2 };
    Object.assign(cfg, loaded);
    const hit = PRESETS.find((p) => p.baseUrl && p.baseUrl === cfg.baseUrl);
    if (hit) preset.value = hit.id;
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

/** 导入 JSON 扩展包：填充 baseUrl/model/apiKey/timeoutMs 到主网关表单 */
async function importBrainPack() {
  msg.value = "";
  try {
    const pack = await api.pickBrainPack();
    if (!pack) return; // 用户取消
    cfg.baseUrl = pack.baseUrl;
    cfg.model = pack.model;
    cfg.apiKey = pack.apiKey || "";
    if (pack.timeoutMs) cfg.timeoutMs = pack.timeoutMs;
    preset.value = "";
    msg.value = "已导入扩展包配置，请点【保存配置】生效";
    saved.value = false;
  } catch (e) {
    msg.value = errMsg(e);
    saved.value = false;
  }
}

function applyPreset(id: string) {
  const p = PRESETS.find((x) => x.id === id);
  if (!p) return;
  if (p.baseUrl) cfg.baseUrl = p.baseUrl;
  if (p.model) cfg.model = p.model;
  if (p.id === "ollama") cfg.apiKey = "";
}

function applyApiPreset(id: string) {
  const p = PRESETS.find((x) => x.id === id);
  if (!p) return;
  if (p.baseUrl) cfg.apiFallback.baseUrl = p.baseUrl;
  if (p.model) cfg.apiFallback.model = p.model;
  if (p.id === "ollama") cfg.apiFallback.apiKey = "";
}

/** 把「API 兜底」的地址/Key/模型同步到主网关，省得两处重复填写。 */
function syncFallbackToMain() {
  if (!cfg.apiFallback.baseUrl.trim()) return;
  cfg.baseUrl = cfg.apiFallback.baseUrl;
  cfg.model = cfg.apiFallback.model;
  cfg.apiKey = cfg.apiFallback.apiKey;
  preset.value = "";
  testMsg.value = "已同步兜底配置，请点【保存配置】后再测试";
}

async function save() {
  saving.value = true;
  msg.value = "";
  saved.value = false;
  try {
    Object.assign(cfg, await api.saveBrainConfig({ ...cfg }));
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

/** 当前生效的大脑提供商名称：根据主网关地址匹配预设 */
const currentBrainLabel = computed(() => {
  const url = (cfg.baseUrl || "").trim();
  const hit = PRESETS.find((p) => p.baseUrl === url);
  if (hit) return `${hit.label}（${cfg.model}）`;
  if (!url) return "未启用";
  return `${url}（${cfg.model}）`;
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
      网页 RPA：借右侧网页 AI 做副脑，30 秒超时；超时/失败自动降级到下方 API 网关，再不行用本地正则。
      自愈（网页改版自动修选择器）始终走 API 网关。
    </p>

    <div class="row">
      <label class="label" for="brain-preset">预设模板</label>
      <select id="brain-preset" v-model="preset" class="input" @change="applyPreset(preset)">
        <option value="">自定义</option>
        <option v-for="p in PRESETS" :key="p.id" :value="p.id">{{ p.label }}</option>
      </select>
      <span class="hint">选提供商后只需粘贴 Key；模型可从输入框下拉选择</span>
    </div>

    <div class="row">
      <label class="label" for="brain-url">网关地址</label>
      <input id="brain-url" v-model.trim="cfg.baseUrl" class="input" type="text" spellcheck="false" />
    </div>
    <div class="row">
      <span class="label"></span>
      <button class="mini" :disabled="!cfg.apiFallback.baseUrl.trim()" @click="syncFallbackToMain">
        用下方兜底配置填充
      </button>
      <span class="hint">默认 127.0.0.1:3000 需要本机网关；想用智谱等云端接口请同步或在下方直接测兜底</span>
    </div>

    <div class="row">
      <label class="label" for="brain-key">API Key</label>
      <input
        id="brain-key"
        v-model.trim="cfg.apiKey"
        class="input"
        type="password"
        spellcheck="false"
        placeholder="免 Key 服务（Ollama / 本地网关）留空"
      />
    </div>

    <div class="row">
      <label class="label" for="brain-model">模型名称</label>
      <input id="brain-model" v-model.trim="cfg.model" class="input" type="text" spellcheck="false" placeholder="模型名，如 deepseek-chat" />
    </div>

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
      <span class="hint">主网关是上方「网关地址」那一组，与兜底配置无关</span>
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
</style>
