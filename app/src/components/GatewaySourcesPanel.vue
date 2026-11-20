<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from "vue";
import { api, errMsg, type UpstreamChannel } from "../api/invoke";

const props = defineProps<{ focusChannel?: string }>();

/**
 * V8.1 本地 AI 算力总控台 · 我的模型源
 *
 * 把「内置免费池 + 用户私有 Key/中转站」聚合进同一个本地网关：
 * - 私有 Key 经 Rust DPAPI 加密落盘（secrets/<ref>.bin），配置文件只存引用；
 * - 保存即热重载模型池，主脑 auto 调度会自动候选 + 失败降级；
 * - 外部固定 Key 供 Cursor / Cline 等外部 Agent 直接调用本机 OpenAI 兼容端口。
 */

interface EditChannel {
  id: string;
  endpoint: string;
  priority: number;
  modelsText: string;
  /** 上游协议：openai / anthropic（本地 free-claude-code 等原生 Messages 服务） */
  apiKind: "openai" | "anthropic";
  /** 新填的明文 Key（保存后即清空，绝不留存） */
  apiKey: string;
  clearKey: boolean;
  hasKey: boolean;
}

interface Preset {
  id: string;
  label: string;
  endpoint: string;
  models: string;
  apiKind?: "openai" | "anthropic";
}

const PRESETS: Preset[] = [
  {
    id: "deepseek",
    label: "DeepSeek 官方",
    endpoint: "https://api.deepseek.com/v1/chat/completions",
    models: "deepseek-chat\ndeepseek-reasoner",
  },
  {
    id: "zhipu",
    label: "智谱 GLM AI",
    endpoint: "https://open.bigmodel.cn/api/paas/v4/chat/completions",
    models: "glm-4-flash\nglm-4.5-flash",
  },
  {
    id: "siliconflow",
    label: "硅基流动",
    endpoint: "https://api.siliconflow.cn/v1/chat/completions",
    models: "deepseek-ai/DeepSeek-V3",
  },
  {
    id: "dashscope",
    label: "阿里云百炼",
    endpoint: "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions",
    models: "qwen-plus\nqwen-turbo",
  },
  {
    id: "custom",
    label: "自定义中转站",
    endpoint: "",
    models: "",
  },
  {
    id: "local-claude",
    label: "本地 Claude 代理（Anthropic 协议）",
    endpoint: "http://127.0.0.1:8080/v1/messages",
    models: "claude-3-5-sonnet-20241022",
    apiKind: "anthropic",
  },
];

/** 私有渠道卡片显示真实品牌名（SOP：硅基流动 / DeepSeek 官方 … 必须用原名，不能替第三方贴牌） */
function channelLabel(id: string): string {
  const base = String(id || "").trim().split("-")[0];
  const p = PRESETS.find((x) => x.id === base);
  return p && p.id !== "custom" ? p.label : "";
}

const channels = ref<EditChannel[]>([]);
const baseUrl = ref("http://127.0.0.1:8787/v1");
const poolCount = ref(0);
const configPath = ref("");
const envOverride = ref("");
const extKey = ref("");
const presetId = ref("deepseek");
const loading = ref(false);
const saving = ref(false);
const rotating = ref(false);
const msg = ref("");
const okMsg = ref("");
const copiedTag = ref("");

const keyMasked = computed(() => {
  const k = extKey.value;
  if (!k) return "（尚未生成，点「复制 Key」自动创建）";
  return k.length > 16 ? `${k.slice(0, 10)}……${k.slice(-4)}` : k;
});

/** 模型列表按行/逗号/空格拆分去重（支持整段粘贴） */
function splitModels(text: string): string[] {
  return [...new Set(
    String(text || "")
      .split(/[\r\n,，;；\s]+/)
      .map((s) => s.trim())
      .filter(Boolean),
  )];
}

function toEdit(c: UpstreamChannel): EditChannel {
  return {
    id: c.id,
    endpoint: c.endpoint,
    priority: typeof c.priority === "number" ? c.priority : 0,
    modelsText: (c.models ?? []).map((m) => m.id).join("\n"),
    apiKind: c.apiKind === "anthropic" ? "anthropic" : "openai",
    apiKey: "",
    clearKey: false,
    hasKey: !!c.hasKey,
  };
}

async function load() {
  loading.value = true;
  msg.value = "";
  try {
    const r = await api.gatewayUpstreamsGet();
    channels.value = (r.channels ?? []).map(toEdit);
    baseUrl.value = r.baseUrl || baseUrl.value;
    poolCount.value = r.poolCount ?? 0;
    configPath.value = r.path || "";
    envOverride.value = r.envOverride || "";
    await loadExtKey();
  } catch (e) {
    msg.value = errMsg(e);
  } finally {
    loading.value = false;
  }
}

async function loadExtKey() {
  try {
    const r = await api.gatewayExternalKeyGet();
    extKey.value = r.key;
    if (r.baseUrl) baseUrl.value = r.baseUrl;
  } catch (e) {
    // 网关未启动时不让整块面板报错，仅提示
    msg.value = errMsg(e);
  }
}

function addPreset() {
  const p = PRESETS.find((x) => x.id === presetId.value);
  if (!p) return;
  const used = new Set(channels.value.map((c) => c.id));
  let id = p.id;
  let n = 2;
  while (used.has(id)) id = `${p.id}-${n++}`;
  channels.value.push({
    id,
    endpoint: p.endpoint,
    priority: channels.value.length,
    modelsText: p.models,
    apiKind: p.apiKind ?? "openai",
    apiKey: "",
    clearKey: false,
    hasKey: false,
  });
  okMsg.value = "";
  msg.value = "";
}

function removeChannel(i: number) {
  channels.value.splice(i, 1);
  okMsg.value = "";
}

async function save() {
  saving.value = true;
  msg.value = "";
  okMsg.value = "";
  try {
    const payload: UpstreamChannel[] = channels.value.map((c) => {
      const models = splitModels(c.modelsText).map((id) => ({ id, name: id }));
      const out: UpstreamChannel = {
        id: c.id.trim(),
        source: "custom",
        endpoint: c.endpoint.trim(),
        priority: Number(c.priority) || 0,
        apiKind: c.apiKind === "anthropic" ? "anthropic" : "openai",
        models,
      };
      if (c.apiKey.trim()) out.apiKey = c.apiKey.trim();
      if (c.clearKey) out.clearKey = true;
      return out;
    });
    const r = await api.gatewayUpstreamsSave(payload);
    poolCount.value = r.poolCount;
    configPath.value = r.path;
    envOverride.value = r.envOverride || "";
    // 明文 Key 保存后立即从内存清掉
    channels.value.forEach((c) => {
      if (c.apiKey) c.hasKey = true;
      c.apiKey = "";
      c.clearKey = false;
    });
    okMsg.value = `已生效：${r.count} 个私有源，模型池共 ${r.poolCount} 款（无需重启网关）`;
  } catch (e) {
    msg.value = errMsg(e);
  } finally {
    saving.value = false;
  }
}

async function rotateKey() {
  rotating.value = true;
  msg.value = "";
  okMsg.value = "";
  try {
    const r = await api.gatewayExternalKeyRotate();
    extKey.value = r.key;
    if (r.baseUrl) baseUrl.value = r.baseUrl;
    okMsg.value = "外部 Key 已轮换，旧 Key 立即失效（外部工具需更新）";
  } catch (e) {
    msg.value = errMsg(e);
  } finally {
    rotating.value = false;
  }
}

async function copyText(text: string, tag: string) {
  try {
    await navigator.clipboard.writeText(text);
    copiedTag.value = tag;
    setTimeout(() => {
      if (copiedTag.value === tag) copiedTag.value = "";
    }, 1800);
  } catch {
    msg.value = "复制失败，请手动选中文本复制";
  }
}

onMounted(async () => {
  await load();
  if (!props.focusChannel) return;
  await nextTick();
  const el = document.getElementById(`gateway-source-${props.focusChannel}`);
  if (el && typeof el.scrollIntoView === "function") {
    el.scrollIntoView({ block: "center", behavior: "smooth" });
  }
});
</script>

<template>
  <div class="gs-wrap">
    <div class="gs-summary">
      <div class="gs-sum-item">
        <span class="gs-label">聚合模型</span>
        <b class="gs-val">{{ poolCount }}</b>
        <span class="gs-unit">款</span>
      </div>
      <div class="gs-sum-item grow">
        <span class="gs-label">本机 OpenAI 兼容地址</span>
        <code class="gs-code">{{ baseUrl }}</code>
      </div>
      <button class="gs-btn ghost" :disabled="loading" @click="load">
        {{ loading ? "刷新中…" : "刷新" }}
      </button>
    </div>

    <div class="gs-ext">
      <div class="gs-ext-head">🔌 外部 Agent 直连（Cursor / Cline / 任意 OpenAI SDK）</div>
      <p class="gs-ext-desc">
        把下面的地址与 Key 填进外部工具即可复用本机网关：内置免费池 + 你配置的私有源，
        断网 / 限流 / 5xx 自动切换下一个模型。模型名填 <code>auto</code> 即可。
      </p>
      <div class="gs-kv">
        <span class="gs-k">Base URL</span>
        <code class="gs-code">{{ baseUrl }}</code>
        <button class="gs-btn mini" @click="copyText(baseUrl, 'url')">
          {{ copiedTag === "url" ? "已复制" : "复制" }}
        </button>
      </div>
      <div class="gs-kv">
        <span class="gs-k">API Key</span>
        <code class="gs-code">{{ keyMasked }}</code>
        <button class="gs-btn mini" @click="copyText(extKey, 'key')">
          {{ copiedTag === "key" ? "已复制" : "复制 Key" }}
        </button>
        <button class="gs-btn mini danger" :disabled="rotating" @click="rotateKey">
          {{ rotating ? "轮换中…" : "轮换" }}
        </button>
      </div>
    </div>

    <div class="gs-channels">
      <div v-if="!channels.length && !loading" class="gs-empty">
        还没有私有模型源 —— 全部走内置免费池。可在下方一键添加自己的 Key 或中转站。
      </div>

      <div
        v-for="(c, i) in channels"
        :id="`gateway-source-${c.id}`"
        :key="i"
        class="gs-card"
        :class="{ 'gs-card-focused': c.id === props.focusChannel }"
      >
        <div class="gs-card-head">
          <span v-if="channelLabel(c.id)" class="gs-name" :title="`标识：${c.id}`">{{ channelLabel(c.id) }}</span>
          <input v-model="c.id" class="gs-input id" placeholder="标识（字母/数字/-/_）" spellcheck="false" />
          <span class="gs-badge" :class="{ has: c.hasKey }">
            {{ c.hasKey ? "Key 已加密保存" : "免 Key / 未配置" }}
          </span>
          <button class="gs-btn mini danger" @click="removeChannel(i)">删除</button>
        </div>
        <div class="gs-row">
          <span class="gs-k">地址</span>
          <input
            v-model="c.endpoint"
            class="gs-input grow"
            :placeholder="c.apiKind === 'anthropic' ? 'http://127.0.0.1:8080/v1/messages' : 'https://api.example.com/v1/chat/completions'"
            spellcheck="false"
          />
          <span class="gs-k">协议</span>
          <select v-model="c.apiKind" class="gs-input" title="Anthropic 原生会自动转换消息格式并改用 x-api-key">
            <option value="openai">OpenAI 兼容</option>
            <option value="anthropic">Anthropic 原生</option>
          </select>
          <span class="gs-k">优先级</span>
          <input v-model.number="c.priority" type="number" min="0" max="99" class="gs-input tiny" />
        </div>
        <div class="gs-row">
          <span class="gs-k">API Key</span>
          <input
            v-model="c.apiKey"
            class="gs-input grow"
            type="password"
            autocomplete="new-password"
            :placeholder="c.hasKey ? '已保存（留空 = 不修改）' : 'sk-…（留空 = 免 Key 渠道）'"
          />
          <label v-if="c.hasKey" class="gs-clear">
            <input v-model="c.clearKey" type="checkbox" /> 清除已存 Key
          </label>
        </div>
        <div class="gs-row top">
          <span class="gs-k">模型</span>
          <textarea
            v-model="c.modelsText"
            class="gs-input grow models"
            rows="2"
            placeholder="每行一个模型 id，例如 deepseek-chat"
            spellcheck="false"
          />
        </div>
      </div>
    </div>

    <div class="gs-actions">
      <select v-model="presetId" class="gs-input">
        <option v-for="p in PRESETS" :key="p.id" :value="p.id">{{ p.label }}</option>
      </select>
      <button class="gs-btn ghost" @click="addPreset">+ 添加模型源</button>
      <button class="gs-btn primary" :disabled="saving" @click="save">
        {{ saving ? "保存中…" : "保存配置（即时生效）" }}
      </button>
      <span v-if="okMsg" class="gs-ok">{{ okMsg }}</span>
      <span v-if="msg" class="gs-err">{{ msg }}</span>
    </div>

    <p v-if="envOverride" class="gs-warn">
      ⚠ 检测到环境变量 WTE_GATEWAY_UPSTREAMS 覆盖配置路径（{{ envOverride }}），此处保存仅在取消该环境变量后生效。
    </p>
    <p v-if="configPath" class="gs-path">配置文件：{{ configPath }}</p>
  </div>
</template>

<style scoped>
.gs-wrap { display: flex; flex-direction: column; gap: 14px; }
.gs-summary { display: flex; align-items: center; gap: 16px; flex-wrap: wrap; }
.gs-sum-item { display: flex; align-items: baseline; gap: 6px; }
.gs-sum-item.grow { flex: 1; min-width: 260px; }
.gs-label { color: #8aa0c0; font-size: 13px; }
.gs-val { color: #23d5d5; font-size: 22px; font-weight: 800; }
.gs-unit { color: #8aa0c0; font-size: 12px; }
.gs-code {
  display: inline-block; max-width: 100%; overflow: hidden; text-overflow: ellipsis;
  background: #0a0f1e; border: 1px solid #1e2c44; border-radius: 6px;
  padding: 4px 8px; font-family: Consolas, monospace; font-size: 12px; color: #9fd7d7;
}
.gs-ext {
  border: 1px solid #1e3a4a; border-radius: 10px; padding: 12px 14px;
  background: linear-gradient(135deg, rgba(35, 213, 213, 0.06), rgba(35, 213, 213, 0.01));
}
.gs-ext-head { color: #23d5d5; font-weight: 700; font-size: 13px; margin-bottom: 6px; }
.gs-ext-desc { margin: 0 0 10px; color: #8aa0c0; font-size: 12px; line-height: 1.6; }
.gs-kv { display: flex; align-items: center; gap: 8px; margin-top: 6px; flex-wrap: wrap; }
.gs-channels { display: flex; flex-direction: column; gap: 10px; }
.gs-empty { color: #6b7f9c; font-size: 13px; padding: 10px 0; }
.gs-card { border: 1px solid #1e2c44; border-radius: 10px; padding: 12px; background: #0e1626; display: flex; flex-direction: column; gap: 8px; }
.gs-card-focused { border-color: #c77dff; box-shadow: 0 0 14px rgba(199, 125, 255, 0.3); }
.gs-card-head { display: flex; align-items: center; gap: 8px; }
.gs-row { display: flex; align-items: center; gap: 8px; }
.gs-row.top { align-items: flex-start; }
.gs-k { color: #8aa0c0; font-size: 12px; min-width: 64px; }
.gs-input {
  background: #0a0f1e; border: 1px solid #22314c; border-radius: 6px;
  color: #e6f1ff; font-size: 12px; padding: 6px 8px; outline: none;
}
.gs-input:focus { border-color: #23d5d5; }
.gs-input.grow { flex: 1; min-width: 160px; }
.gs-input.id { width: 180px; font-weight: 600; }
.gs-name { font-size: 12px; font-weight: 600; color: #9fd8ff; background: rgba(80,160,255,.14); border: 1px solid rgba(80,160,255,.35); border-radius: 999px; padding: 2px 9px; white-space: nowrap; }
.gs-input.tiny { width: 64px; }
.gs-input.models { resize: vertical; font-family: Consolas, monospace; }
.gs-badge {
  font-size: 11px; color: #8aa0c0; border: 1px solid #2a3a56;
  border-radius: 999px; padding: 2px 8px; white-space: nowrap;
}
.gs-badge.has { color: #23d5d5; border-color: #23d5d5; }
.gs-clear { display: flex; align-items: center; gap: 4px; color: #c98b8b; font-size: 12px; white-space: nowrap; }
.gs-actions { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.gs-btn {
  border: 1px solid #2a3a56; background: #131d31; color: #cfe3ff;
  border-radius: 7px; padding: 7px 12px; font-size: 12px; cursor: pointer;
}
.gs-btn:hover { border-color: #23d5d5; color: #23d5d5; }
.gs-btn:disabled { opacity: 0.5; cursor: not-allowed; }
.gs-btn.mini { padding: 4px 8px; font-size: 11px; }
.gs-btn.primary { background: #23d5d5; border-color: #23d5d5; color: #06121a; font-weight: 700; }
.gs-btn.primary:hover { background: #3ee6e6; color: #06121a; }
.gs-btn.ghost { background: transparent; }
.gs-btn.danger { border-color: #4a2a34; color: #e29a9a; background: transparent; }
.gs-btn.danger:hover { border-color: #ff6b6b; color: #ff6b6b; }
.gs-ok { color: #4ade80; font-size: 12px; }
.gs-err { color: #ff7b7b; font-size: 12px; }
.gs-warn { color: #f0b34a; font-size: 12px; margin: 0; line-height: 1.6; }
.gs-path { color: #5a6f8f; font-size: 11px; margin: 0; word-break: break-all; }
</style>
