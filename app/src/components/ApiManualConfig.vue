<script setup lang="ts">
import { computed, onMounted, reactive, ref } from "vue";
import { useRouter } from "vue-router";
import { api, errMsg, type BrainConfig, type Provider } from "../api/invoke";
import { notifyLocalGatewayOffline } from "../stores/toast";
import { useLayoutStore } from "../stores/layout";
import { WELFARE_API_BASE, isFreeTierProvider } from "../utils/welfareEndpoints";

/** 平台预置：选中后自动填连接地址 + 默认模型（仍可手动改） */
interface Preset {
  id: string;
  label: string;
  baseUrl: string;
  model: string;
  /** 该平台常用模型，供下拉选择（用户也可手动输入） */
  models: string[];
  /** 本地免 Key 网关：Key 输入框禁用 */
  local?: boolean;
  /** 上游协议：openai（默认）/ anthropic（原生 Messages API） */
  apiKind?: "openai" | "anthropic";
}

const PRESETS: Preset[] = [
  {
    id: "zhipu",
    label: "智谱 GLM (需 Key)",
    baseUrl: "https://open.bigmodel.cn/api/paas/v4",
    model: "glm-4-flash",
    models: ["glm-4-flash", "glm-4-plus", "glm-4-air", "glm-4.5-flash", "glm-4.6", "glm-4.7"],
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
    id: "aliyun",
    label: "阿里云百炼 (需 Key)",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    model: "qwen-plus",
    models: ["qwen-plus", "qwen-turbo", "qwen-max"],
  },
  {
    id: "local",
    label: "本地免 Key 网关",
    baseUrl: "http://127.0.0.1:8787/v1",
    model: "auto",
    models: ["auto", "fast"],
    local: true,
  },
  {
    id: "local-claude",
    label: "本地 Claude 代理 (Anthropic 原生)",
    baseUrl: "http://127.0.0.1:8080",
    model: "claude-3-5-sonnet-20241022",
    models: ["claude-3-5-sonnet-20241022", "claude-3-5-haiku-20241022"],
    apiKind: "anthropic",
  },
];

const LOCAL_KEY = "sk-not-needed";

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
});

/** 主开关：API 手动配置模式（勾选后除网页 AI 外全部走 API，绕过本地网关） */
const manualMode = ref(false);
/** 免费额度大模型自动调用：勾选后自动挑「极客保险箱免费额度/自有 Key 的 API 大模型」，绕过本地免费网关 */
const autoFreeTier = ref(false);
const presetId = ref("zhipu");
const baseUrl = ref("");
const apiKey = ref("");
const model = ref("");
/** 上游协议：openai 兼容 / anthropic 原生（自动转换消息格式并改用 x-api-key） */
const apiKind = ref<"openai" | "anthropic">("openai");
/** 是否把模型输入切成手动敲（否则下拉选择） */
const manualModel = ref(false);
const fetchedModels = ref<string[]>([]);
const fetching = ref(false);
const fetchMsg = ref("");
const saving = ref(false);
const testing = ref(false);
const testMsg = ref("");
const msg = ref("");
const saved = ref(false);
const advancedOpen = ref(false);

const currentPreset = computed<Preset | null>(() => PRESETS.find((p) => p.id === presetId.value) ?? null);
const isLocal = computed(() => !!currentPreset.value?.local);

/** 一键领取免费额度：置位跨路由标志 + 跳回工作台 → MainLayout 打开扩展中心【Token 福利】Tab */
const router = useRouter();
const layout = useLayoutStore();
function goWelfare() {
  layout.requestOpenTokenWelfare();
  void router.push("/");
}

/** 免费额度大模型判定：跟 Token 福利 tab 同口径（FREE_TIER_ENDPOINTS = 福利清单平台 + Sensenova 等已知免费额度） */
function isFreeTier(p: { baseUrl?: string; apiKey?: string; id?: string }): boolean {
  return isFreeTierProvider(p);
}
/** 勾选「自动调用免费额度大模型」：从已保存 providers 自动挑第一个免费额度大模型并激活（绕过本地免费网关） */
function onAutoFreeTier(e: Event) {
  const on = (e.target as HTMLInputElement).checked;
  autoFreeTier.value = on;
  saved.value = false;
  if (!on) {
    msg.value = "已关闭自动调用免费额度大模型";
    return;
  }
  const candidates = cfg.providers.filter(isFreeTier);
  if (candidates.length) {
    const p = candidates[0];
    presetId.value = p.id;
    baseUrl.value = p.baseUrl ?? "";
    model.value = p.model ?? "";
    apiKey.value = p.apiKey ?? "";
    manualModel.value = false;
    fetchedModels.value = [];
    if (!manualMode.value) manualMode.value = true;
    const fromWelfare = p.id && WELFARE_API_BASE[p.id];
    msg.value = `✅ 已自动调用免费额度大模型：${p.name || p.id}（${p.model || "auto"}）${fromWelfare ? "· Token 福利平台" : ""}，绕过本地免费网关`;
    return;
  }
  // providers 里没有免费额度大模型：预填硅基流动（同样有免费额度），让用户补 Key 或去「我的模型源」添加
  const sf = PRESETS.find((x) => x.id === "siliconflow");
  if (sf) {
    presetId.value = "siliconflow";
    baseUrl.value = sf.baseUrl;
    model.value = sf.model;
    apiKey.value = "";
    manualModel.value = false;
    fetchedModels.value = [];
    if (!manualMode.value) manualMode.value = true;
    msg.value = "🔄 已保存的模型源里没有免费额度大模型，已预填硅基流动（请填 Key）；或到「我的模型源」/ Token 福利添加免费额度平台";
  }
}

/** 折叠面板 toggle：同步 open 状态 */
function onAdvToggle(e: Event) {
  advancedOpen.value = (e.target as HTMLDetailsElement).open;
}

/** 模型下拉候选：已拉取 + 预置，去重；确保当前值一定在列表里 */
const modelOptions = computed<string[]>(() => {
  const list = [...new Set([...fetchedModels.value, ...(currentPreset.value?.models ?? [])])];
  const cur = model.value.trim();
  return cur && !list.includes(cur) ? [cur, ...list] : list;
});

/** 端点展示：去掉尾部斜杠与误粘贴的 /chat/completions；Anthropic 原生展示 /v1/messages */
function endpointOf(base: string): string {
  let b = String(base || "")
    .trim()
    .replace(/\/+$/, "")
    .replace(/\/chat\/completions$/, "")
    .replace(/\/v1\/messages$/, "")
    .replace(/\/messages$/, "")
    .replace(/\/+$/, "");
  if (!b) return "(空)/chat/completions";
  if (apiKind.value === "anthropic") {
    return `${b}${/\/v1$/.test(b) ? "" : "/v1"}/messages`;
  }
  return `${b}/chat/completions`;
}

/** 选平台：自动填预置地址与默认模型；本地网关 Key 填占位并禁用 */
function selectPreset(id: string) {
  const p = PRESETS.find((x) => x.id === id);
  presetId.value = id;
  saved.value = false;
  if (!p) {
    // 自定义：清空，让用户手填；同时勾上手动模式（用户意图 = "想用自定义平台"）
    baseUrl.value = "";
    model.value = "";
    apiKey.value = "";
    apiKind.value = "openai";
    manualModel.value = false;
    fetchedModels.value = [];
    if (!manualMode.value) {
      manualMode.value = true;
      msg.value = "🔄 选了自定义平台，已自动勾选手动配置模式";
    }
    return;
  }
  baseUrl.value = p.baseUrl;
  model.value = p.model;
  apiKey.value = p.local ? LOCAL_KEY : "";
  apiKind.value = p.apiKind === "anthropic" ? "anthropic" : "openai";
  manualModel.value = false;
  fetchedModels.value = [];
  // 🔧 选了新预置平台 → 自动勾（用户意图 = "想让这个平台生效"）
  if (!manualMode.value) {
    manualMode.value = true;
    msg.value = `🔄 选了「${p.label}」，已自动勾选手动配置模式`;
  }
}

/** 拉取模型列表：404/不支持只提示，不阻断手动输入 */
async function fetchModels() {
  if (!baseUrl.value.trim() || fetching.value) return;
  fetching.value = true;
  fetchMsg.value = "正在请求 /models…";
  try {
    const r = await api.fetchGatewayModels(baseUrl.value.trim(), isLocal.value ? "" : apiKey.value.trim());
    fetchedModels.value = r.models;
    fetchMsg.value = r.ok ? `✅ ${r.message}` : r.message;
    if (r.models.length) {
      manualModel.value = false;
      if (!model.value.trim() || !r.models.includes(model.value.trim())) {
        model.value = r.models[0];
      }
    }
  } catch (e) {
    fetchMsg.value = errMsg(e);
  } finally {
    fetching.value = false;
  }
}

/** 组装当前配置为 BrainConfig 快照（测试 / 保存共用） */
function snapshot(): BrainConfig {
  return {
    ...cfg,
    enabled: manualMode.value ? true : cfg.enabled,
    engine: manualMode.value ? "api" : "rpa",
    baseUrl: baseUrl.value.trim(),
    model: model.value.trim(),
    apiKey: isLocal.value ? LOCAL_KEY : apiKey.value.trim(),
    apiKind: apiKind.value,
    manualApiMode: manualMode.value,
  };
}

/** 测试连接：直接用当前填的地址/Key/模型，不依赖已保存的 providers */
async function test() {
  testing.value = true;
  testMsg.value = "";
  try {
    const snap = snapshot();
    const r = await api.testBrainConnection({
      ...snap,
      enabled: true,
      providers: [],
      activeProviderId: "",
    });
    if (r.ok) {
      testMsg.value = `✅ 连接成功，延迟 ${r.latencyMs}ms · 端点 ${endpointOf(baseUrl.value)}`;
      return;
    }
    if (/模型名称错误|404/.test(r.message)) {
      testMsg.value = "❌ 模型名称错误，请检查该平台是否包含此模型";
      return;
    }
    const target = baseUrl.value.trim() || "";
    const localTarget = /127\.0\.0\.1|localhost/i.test(target);
    if (localTarget && /无法建立连接|请求超时|连接失败/.test(r.message)) {
      testMsg.value =
        "❌ 无法连接本地网关。请确保已下载并启动了 WebToExeLhm-Gateway，或在平台里换用其他 API 通道。";
      notifyLocalGatewayOffline(r.message);
      return;
    }
    testMsg.value = `❌ 连接失败：${r.message}（${r.latencyMs}ms）· 端点 ${endpointOf(baseUrl.value)}`;
    notifyLocalGatewayOffline(r.message);
  } catch (e) {
    testMsg.value = `❌ ${errMsg(e)}`;
    notifyLocalGatewayOffline(errMsg(e));
  } finally {
    testing.value = false;
  }
}

/** 保存：勾选手动模式 → 写所选平台为激活 Provider + engine=api；取消 → 恢复本地网关流程 */
async function save() {
  if (!baseUrl.value.trim() && presetId.value !== "custom") {
    msg.value = "请先选择平台（地址会自动填好）";
    saved.value = false;
    return;
  }
  if (!model.value.trim()) {
    msg.value = "模型不能为空";
    saved.value = false;
    return;
  }
  // 🔧 防呆：切了新平台/自定义但没勾选手动模式 → 自动勾上（用户意图 = "想让这个平台生效"）
  const isDifferentFromActive = presetId.value !== cfg.activeProviderId || baseUrl.value.trim() !== cfg.baseUrl.trim();
  if (isDifferentFromActive && !manualMode.value) {
    manualMode.value = true;
    msg.value = "🔄 检测到你切换了平台，已自动勾选手动配置模式";
  }
  saving.value = true;
  msg.value = "";
  saved.value = false;
  try {
    const label = currentPreset.value?.label ?? "自定义平台";
    const provider: Provider = {
      id: presetId.value,
      name: label,
      baseUrl: baseUrl.value.trim(),
      apiKey: isLocal.value ? LOCAL_KEY : apiKey.value.trim(),
      model: model.value.trim(),
      apiKind: apiKind.value,
    };
    // 用所选平台作为激活 Provider：手动模式下写进列表并激活，取消时保留列表但回退本地网关
    const providers = [...cfg.providers.filter((p) => p.id !== presetId.value), provider];
    const activeId = manualMode.value ? presetId.value : "dsh";
    const next: BrainConfig = {
      ...cfg,
      enabled: manualMode.value ? true : cfg.enabled,
      engine: manualMode.value ? "api" : "rpa",
      baseUrl: provider.baseUrl,
      model: provider.model,
      apiKey: provider.apiKey,
      apiKind: provider.apiKind,
      manualApiMode: manualMode.value,
      activeProviderId: activeId,
      providers: manualMode.value ? providers : providers,
      // 后端在 apiFallback.enabled 时会把兜底值同步到顶层：手动模式下必须与所选平台一致，
      // 否则保存后仍会被上一个平台的旧兜底配置覆盖（表现为“换了平台却没生效”）。
      apiFallback: manualMode.value
        ? {
            ...cfg.apiFallback,
            enabled: true,
            baseUrl: provider.baseUrl,
            model: provider.model,
            apiKey: provider.apiKey,
            apiKind: provider.apiKind,
          }
        : cfg.apiFallback,
    };
    const savedCfg = await api.saveBrainConfig(next);
    Object.assign(cfg, savedCfg);
    saved.value = true;
    msg.value = manualMode.value
      ? "已开启 API 手动配置模式：大脑/副脑将直连所选平台，本地网关已绕过"
      : "已恢复本地网关：勾选手动模式即可切回 API 直连";
  } catch (e) {
    msg.value = errMsg(e);
    saved.value = false;
  } finally {
    saving.value = false;
  }
}

onMounted(async () => {
  try {
    const loaded = await api.getBrainConfig();
    if (!loaded.debate) loaded.debate = { enabled: false, reviewerModel: "", maxRounds: 2 };
    if (!Array.isArray(loaded.providers)) loaded.providers = [];
    Object.assign(cfg, loaded);
    manualMode.value = !!loaded.manualApiMode;
    // 用激活 Provider 或顶层字段回填当前平台
    const active = loaded.providers.find((p) => p.id === loaded.activeProviderId) ?? null;
    // 激活的 provider 是免费额度大模型（非本地 + 有 Key）→ 自动回填「自动调用」勾选
    autoFreeTier.value = active ? isFreeTier(active) : false;
    const p = active ?? {
      id: loaded.activeProviderId,
      name: "",
      baseUrl: loaded.baseUrl ?? "",
      apiKey: loaded.apiKey ?? "",
      model: loaded.model ?? "",
      apiKind: loaded.apiKind ?? "openai",
    };
    baseUrl.value = p.baseUrl ?? "";
    apiKey.value = p.apiKey ?? "";
    model.value = p.model ?? "";
    apiKind.value = (p.apiKind ?? loaded.apiKind) === "anthropic" ? "anthropic" : "openai";
    // 按地址匹配预置；否则按激活 Provider id 匹配；再否则自定义
    const base = baseUrl.value.trim().replace(/\/+$/, "");
    const hit =
      PRESETS.find((x) => x.baseUrl.replace(/\/+$/, "") === base && x.id !== "local") ??
      PRESETS.find((x) => x.id === p.id) ??
      PRESETS.find((x) => x.id === "local" && base.includes("127.0.0.1:8787"));
    presetId.value = hit ? hit.id : "custom";
    if (hit && !manualModel.value) {
      // 预置命中的本地网关自动补占位 Key
      if (hit.local && (!apiKey.value.trim() || apiKey.value === LOCAL_KEY)) apiKey.value = LOCAL_KEY;
    }
  } catch {
    // 读取失败保留默认值
  }
});
</script>

<template>
  <div class="api-manual">
    <!-- 主开关 -->
    <div class="am-row master">
      <label class="am-label">API 手动配置模式</label>
      <input v-model="manualMode" class="switch" type="checkbox" @change="saved = false" />
      <span class="am-hint" :class="{ on: manualMode }">
        {{ manualMode ? "已开启：除网页 AI 外全部走 API，本地网关已绕过" : "已关闭：走本地免 Key 网关 / 网页 AI" }}
      </span>
    </div>
    <p v-if="manualMode" class="am-note warn">
      开启后大脑（生成）与副脑（报错修复）将<b>直连所选 API 平台</b>，不再经过本地 8787 网关，
      生成与编译质量更有保证；取消勾选即恢复本地网关。
    </p>

    <!-- 免费额度大模型自动调用：绕过本地免费网关，自动调极客保险箱免费额度/自有 Key 大模型 -->
    <div class="am-row">
      <label class="am-label">自动调用免费额度大模型</label>
      <input v-model="autoFreeTier" class="switch" type="checkbox" @change="onAutoFreeTier" />
      <span class="am-hint" :class="{ on: autoFreeTier }">
        {{ autoFreeTier ? "已开启：自动走免费额度大模型（绕过本地免费网关）" : "已关闭：走本地免费网关 / 手动选平台" }}
      </span>
    </div>
    <p v-if="autoFreeTier" class="am-note warn">
      勾选后自动从<b>极客保险箱免费额度 / 自有 Key 的 API 大模型</b>（如 Sensenova、硅基流动）挑一个调用，
      不再经过本地 8787 免费池网关——生成与修复质量更高，且不消耗付费额度。
    </p>

    <!-- 🎁 一键领取免费额度：跳转扩展中心 Token 福利页（每日领取集卡进化） -->
    <div class="am-welfare">
      <button class="welfare-btn" title="打开扩展中心 Token 福利 Tab，每日领取免费 Token、集卡进化" @click="goWelfare">
        🎁 一键领取免费额度 → Token 福利页
      </button>
      <span class="am-hint">每日领取集卡进化（白/蓝/金/闪），与 Token 福利 tab 同口径</span>
    </div>

    <!-- 折叠：平台与模型配置 -->
    <details class="am-adv" :open="advancedOpen" @toggle="onAdvToggle">
      <summary class="am-summary">
        <span class="caret">▸</span>
        平台与模型配置
        <span v-if="saved" class="am-saved">已保存</span>
      </summary>
      <div class="am-body">
        <!-- 平台选择 -->
        <div class="am-row">
          <label class="am-label">平台</label>
          <select v-model="presetId" class="input am-select" @change="selectPreset(presetId)">
            <option v-for="p in PRESETS" :key="p.id" :value="p.id">{{ p.label }}</option>
            <option value="custom">自定义</option>
          </select>
          <span class="am-hint">选平台后地址与默认模型自动填好</span>
        </div>

        <!-- 连接地址 -->
        <div class="am-row">
          <label class="am-label">连接地址</label>
          <input
            v-model.trim="baseUrl"
            class="input"
            type="text"
            spellcheck="false"
            :placeholder="apiKind === 'anthropic' ? 'http://127.0.0.1:8080（自动补 /v1/messages）' : 'https://api.example.com/v1（可手动修改）'"
          />
        </div>

        <!-- 上游协议：Anthropic 原生 / OpenAI 兼容 -->
        <div class="am-row">
          <label class="am-label">上游协议</label>
          <select v-model="apiKind" class="input am-select" @change="saved = false">
            <option value="openai">OpenAI 兼容（/chat/completions）</option>
            <option value="anthropic">Anthropic 原生（/v1/messages · x-api-key）</option>
          </select>
          <span class="am-hint">
            {{ apiKind === "anthropic" ? "自动转换 messages 格式；Key 以 x-api-key 发送" : "标准 Bearer 鉴权" }}
          </span>
        </div>

        <!-- API Key -->
        <div class="am-row">
          <label class="am-label">API Key</label>
          <input
            v-model.trim="apiKey"
            class="input"
            type="password"
            spellcheck="false"
            :disabled="isLocal"
            :placeholder="isLocal ? '本地网关免 Key，无需填写' : '粘贴平台 API Key（可手动修改）'"
          />
        </div>

        <!-- 模型列表 -->
        <div class="am-row">
          <label class="am-label">模型</label>
          <select
            v-if="modelOptions.length > 0 && !manualModel"
            v-model="model"
            class="input am-select"
            title="选平台后这里是对应模型的弹窗列表，用户自选；不选则用预置默认"
          >
            <option v-for="m in modelOptions" :key="m" :value="m">{{ m }}</option>
          </select>
          <input
            v-else
            v-model.trim="model"
            class="input"
            type="text"
            spellcheck="false"
            placeholder="模型名，可点右侧获取列表或手动填写"
          />
          <button
            class="mini"
            :disabled="fetching || !baseUrl.trim() || apiKind === 'anthropic'"
            :title="apiKind === 'anthropic' ? 'Anthropic 原生协议请手动填写模型名' : '拉取 /models 列表'"
            @click="fetchModels"
          >
            {{ fetching ? "获取中…" : "🔄 获取模型列表" }}
          </button>
          <button
            v-if="modelOptions.length > 0"
            class="mini"
            :title="manualModel ? '切回下拉选择' : '手动输入模型名'"
            @click="manualModel = !manualModel"
          >
            {{ manualModel ? "📋 下拉选择" : "✍️ 手动输入" }}
          </button>
        </div>
        <p v-if="fetchMsg" class="am-msg" :class="{ ok: fetchMsg.startsWith('✅') }">{{ fetchMsg }}</p>
        <p v-if="isLocal" class="am-tip">本地网关免 Key；模型选「自动切换 (auto)」即可，无需填 Key。</p>

        <!-- 操作 -->
        <div class="am-foot">
          <button class="btn primary" :disabled="saving" @click="save">
            {{ saving ? "保存中…" : "保存配置" }}
          </button>
          <button class="btn" :disabled="testing" @click="test">
            {{ testing ? "测试中…" : "测试连接" }}
          </button>
          <span v-if="msg" class="am-msg" :class="{ ok: saved }">{{ msg }}</span>
        </div>
        <p v-if="testMsg" class="am-test" :class="{ ok: testMsg.startsWith('✅') }">{{ testMsg }}</p>
      </div>
    </details>
  </div>
</template>

<style scoped>
.api-manual { display: flex; flex-direction: column; gap: 4px; }
.am-row { display: flex; align-items: center; gap: 10px; margin-bottom: 10px; }
.am-row.master { margin-bottom: 2px; }
.am-label { width: 128px; flex-shrink: 0; font-size: 12px; color: var(--text-muted); }
.am-hint { font-size: 11.5px; color: var(--text-muted); }
.am-hint.on { color: var(--accent); font-weight: 600; }
.am-note { margin: 2px 0 8px; font-size: 11.5px; line-height: 1.7; }
.am-note.warn {
  color: #e8b34b; padding: 7px 10px; border-radius: 6px;
  background: rgba(232, 179, 75, 0.08); border: 1px solid rgba(232, 179, 75, 0.25);
}
.am-adv { border: 1px solid var(--border-color); border-radius: 8px; padding: 6px 10px; background: var(--bg-base); }
.am-summary { cursor: pointer; font-size: 12.5px; font-weight: 600; color: var(--text-main); list-style: none; }
.am-summary::-webkit-details-marker { display: none; }
.am-summary .caret { display: inline-block; transition: transform 0.15s; color: var(--text-muted); }
.am-adv[open] .am-summary .caret { transform: rotate(90deg); }
.am-saved { font-size: 10.5px; color: var(--success); margin-left: 8px; }
.am-body { margin-top: 10px; }
.input {
  flex: 1; min-width: 0; padding: 7px 10px; border-radius: 6px; font-size: 12px;
  border: 1px solid var(--border-color); background: var(--bg-panel); color: var(--text-main);
  font-family: Consolas, monospace;
}
.am-select { font-family: inherit; max-width: 260px; }
.input:focus { outline: none; border-color: var(--accent); }
.switch { width: 16px; height: 16px; accent-color: var(--accent); cursor: pointer; }
.mini {
  padding: 4px 10px; font-size: 12px; border-radius: 6px; flex-shrink: 0;
  border: 1px solid var(--border-color); background: transparent; color: var(--text-muted); cursor: pointer;
}
.mini:disabled { opacity: 0.5; cursor: not-allowed; }
.apply-link { flex-shrink: 0; font-size: 11.5px; color: var(--accent); text-decoration: none; white-space: nowrap; }
.apply-link:hover { text-decoration: underline; }
.am-msg { font-size: 11.5px; color: var(--text-muted); line-height: 1.6; margin: 6px 0 0; }
.am-msg.ok { color: var(--success); }
.am-tip { font-size: 11.5px; color: var(--accent); line-height: 1.6; margin: 4px 0 0; }
/* 🎁 一键领取免费额度：与免费额度区同排，跳转 Token 福利页 */
.am-welfare {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  margin: 0 0 10px;
}
.welfare-btn {
  padding: 7px 14px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  color: #ffd479;
  border: 1px solid rgba(255, 200, 100, 0.5);
  background: linear-gradient(135deg, rgba(255, 190, 90, 0.18), rgba(255, 130, 90, 0.12));
  transition: background 0.15s, box-shadow 0.15s, transform 0.12s;
}
.welfare-btn:hover {
  background: linear-gradient(135deg, rgba(255, 190, 90, 0.32), rgba(255, 130, 90, 0.22));
  box-shadow: 0 0 14px rgba(255, 190, 90, 0.35);
}
.welfare-btn:active { transform: scale(0.96); }
.am-foot { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin-top: 10px; }
.am-test { font-size: 12px; margin: 8px 0 0; color: var(--error); }
.am-test.ok { color: var(--success); }
.btn {
  padding: 9px 16px; border-radius: 6px; font-size: 13px; cursor: pointer;
  border: 1px solid var(--border-color); background: var(--bg-panel); color: var(--text-main);
}
.btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
.btn:disabled { opacity: 0.5; cursor: not-allowed; }
</style>
