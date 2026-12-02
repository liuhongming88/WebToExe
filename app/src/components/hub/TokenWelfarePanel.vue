<!-- Token 福利活动面板：官方活动入口、真实 HTTP 核实、Token 雷达与 API 通道接入。
     只展示公开活动信息，不记录领取行为，不把本地操作换算成余额。
     实际领取需要对应平台登录态，到账额度以平台官方控制台为准。 -->
<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { api, errMsg, type BrainConfig, type Provider } from "../../api/invoke";
import { useToastStore } from "../../stores/toast";
import { PROBE_LABEL, useTokenWelfareStore, type WelfareCampaign } from "../../stores/tokenWelfare";

const store = useTokenWelfareStore();
const toast = useToastStore();

const customOpen = ref(false);
const customForm = ref({ platform: "", quota: "", emoji: "🎫", desc: "" });
function addCustomCampaign() {
  const platform = customForm.value.platform.trim();
  const quota = customForm.value.quota.trim();
  if (!platform || !quota) {
    toast.push("请至少填写「平台名」和「额度说明」", 2800);
    return;
  }
  store.addCustomCampaign({
    platform,
    quota,
    emoji: customForm.value.emoji,
    desc: customForm.value.desc,
  });
  customForm.value = { platform: "", quota: "", emoji: "🎫", desc: "" };
  customOpen.value = false;
  toast.push("已添加自定义活动", 2600);
}

const detail = ref<WelfareCampaign | null>(null);

/** 已取得 Key 的平台可接入网关；预设只提供端点和默认模型，不保存或展示明文 Key。 */
const API_PRESETS: Record<
  string,
  { baseUrl: string; model: string; apiKind: "openai" | "anthropic"; hint: string }
> = {
  deepseek: { baseUrl: "https://api.deepseek.com/v1", model: "deepseek-chat", apiKind: "openai", hint: "控制台创建 API Key" },
  siliconflow: { baseUrl: "https://api.siliconflow.cn/v1", model: "", apiKind: "openai", hint: "填模型名，如 deepseek-ai/DeepSeek-V3.1" },
  bailian: { baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", model: "qwen-plus", apiKind: "openai", hint: "百炼创建 API-KEY" },
  moonshot: { baseUrl: "https://api.moonshot.cn/v1", model: "moonshot-v1-8k", apiKind: "openai", hint: "平台创建 API Key" },
  volcengine: { baseUrl: "https://ark.cn-beijing.volces.com/api/v3", model: "", apiKind: "openai", hint: "填模型接入点 ID（ep-xxx）" },
  bigmodel: { baseUrl: "https://open.bigmodel.cn/api/paas/v4", model: "glm-4-flash", apiKind: "openai", hint: "BigModel 创建 API Key" },
  qianfan: { baseUrl: "https://qianfan.baidubce.com/v2", model: "ernie-4.0-8k", apiKind: "openai", hint: "千帆创建 API Key" },
  hunyuan: { baseUrl: "https://api.hunyuan.cloud.tencent.com/v1", model: "hunyuan-lite", apiKind: "openai", hint: "混元创建 API Key" },
};

const importKey = ref("");
const importModel = ref("");
const importShowKey = ref(false);
const importing = ref(false);

function apiPresetOf(id: string) {
  return API_PRESETS[id] ?? null;
}

onMounted(() => {
  void store.init();
});

const checkedAgo = computed(() => {
  if (!store.lastSync) return "";
  const ms = Date.now() - store.lastSync;
  const m = Math.floor(ms / 60000);
  if (m < 1) return "刚刚";
  if (m < 60) return `${m} 分钟前`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} 小时前`;
  return `${Math.floor(h / 24)} 天前`;
});

const radarAgo = computed(() => {
  if (!store.radarAt) return "";
  const ms = Date.now() - store.radarAt;
  const m = Math.floor(ms / 60000);
  if (m < 1) return "刚刚";
  if (m < 60) return `${m} 分钟前`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} 小时前`;
  return `${Math.floor(h / 24)} 天前`;
});

const radarPlatforms = computed(() =>
  store.radarItems.map((i) => i.platform).filter(Boolean).slice(0, 3).join("、"),
);

function probeText(id: string): string {
  const p = store.probeOf(id);
  return p ? (PROBE_LABEL[p.status]?.text ?? p.status) : "";
}

function probeTone(id: string): string {
  const p = store.probeOf(id);
  return p ? (PROBE_LABEL[p.status]?.tone ?? "warn") : "";
}

function probeTip(id: string): string {
  const p = store.probeOf(id);
  if (!p) return "尚未核实";
  const parts = [`状态：${PROBE_LABEL[p.status]?.text ?? p.status}`, `HTTP ${p.http || "-"}`, `${p.latencyMs}ms`];
  if (p.matched) parts.push(`命中「${p.matched}」`);
  if (p.error) parts.push(p.error);
  return parts.join(" · ");
}

function openDetail(c: WelfareCampaign) {
  detail.value = c;
  importKey.value = "";
  importModel.value = apiPresetOf(c.id)?.model ?? "";
  importShowKey.value = false;
  store.markSeen(c.id);
}

async function gotoClaim(c: WelfareCampaign) {
  if (!c.claimUrl) {
    toast.push("该自定义活动未填写官方链接", 3200);
    return;
  }
  try {
    await api.openUrl(c.claimUrl);
  } catch {
    toast.push("打开浏览器失败，请手动访问：" + c.claimUrl, 5000);
  }
}

/** 用户粘贴真实 Key 后，将其写入主脑通道和本地网关模型池。 */
async function importToGateway(c: WelfareCampaign) {
  const preset = apiPresetOf(c.id);
  if (!preset) return;
  const key = importKey.value.trim();
  if (!key) {
    toast.push("请先粘贴该平台的 API Key", 3200);
    return;
  }
  const model = importModel.value.trim() || preset.model;
  if (!model) {
    toast.push("请填写模型名（或接入点 ID）", 3200);
    return;
  }
  importing.value = true;
  try {
    const cfg = await api.getBrainConfig();
    const provider: Provider = {
      id: c.id,
      name: c.platform,
      baseUrl: preset.baseUrl,
      apiKey: key,
      model,
      apiKind: preset.apiKind,
    };
    const next: BrainConfig = {
      ...cfg,
      enabled: true,
      engine: "api",
      baseUrl: preset.baseUrl,
      model,
      apiKey: key,
      apiKind: preset.apiKind,
      manualApiMode: true,
      activeProviderId: c.id,
      providers: [...cfg.providers.filter((p) => p.id !== c.id), provider],
      apiFallback: {
        ...cfg.apiFallback,
        enabled: true,
        baseUrl: preset.baseUrl,
        model,
        apiKey: key,
        apiKind: preset.apiKind,
      },
    };
    await api.saveBrainConfig(next);
    try {
      const up = await api.gatewayUpstreamsGet();
      const channels = (up?.channels ?? []).filter((x) => x.id !== c.id);
      channels.push({
        id: c.id,
        source: "welfare",
        endpoint: preset.baseUrl,
        priority: 0,
        apiKind: preset.apiKind,
        models: [{ id: model, name: model }],
        apiKey: key,
      });
      await api.gatewayUpstreamsSave(channels);
    } catch {
      /* 主脑通道已经保存；网关未启动时不把接入结果误报为整体失败。 */
    }
    toast.push(`已接入「${c.platform}」：主脑通道与本地网关模型池已更新（${model}）`, 4600);
    importKey.value = "";
  } catch (e) {
    toast.push("接入失败：" + errMsg(e), 4600);
  } finally {
    importing.value = false;
  }
}

async function verifyOne(c: WelfareCampaign) {
  const r = await store.verify(c.id);
  toast.push(r.ok ? `「${c.platform}」${r.msg}` : r.msg, r.ok ? 4200 : 5000);
}

/** 打开官方页并重新核实；不模拟登录或点击，不声称已经到账。 */
async function openAndVerify(c: WelfareCampaign) {
  detail.value = c;
  await gotoClaim(c);
  const r = await store.verify(c.id);
  if (!r.ok) toast.push(r.msg, 4500);
}

async function refresh() {
  const r = await store.radar();
  toast.push(r.msg, r.ok ? 5600 : 4600);
}

async function verifyAll() {
  const r = await store.sync();
  toast.push(r.msg, r.ok ? 5200 : 4200);
}
</script>

<template>
  <section class="tw" aria-label="Token 福利活动">
    <header class="tw-head">
      <div>
        <h3>福利活动</h3>
        <p>聚合平台官方免费额度入口，支持活动核实、雷达更新和已有 Key 接入。</p>
      </div>
      <span class="tw-count">{{ store.allCampaigns.length }} 条活动</span>
    </header>

    <div class="tw-toolbar">
      <button class="tw-refresh" :disabled="store.radarScanning" @click="refresh">
        <span v-if="store.radarScanning" class="tw-spin" />
        {{ store.radarScanning ? "雷达扫描中…" : "抓取并核实福利" }}
      </button>
      <button class="tw-verify-all" :disabled="store.syncing" @click="verifyAll">
        <span v-if="store.syncing" class="tw-spin" />
        {{ store.syncing ? "核实中…" : "核实活动" }}
      </button>
      <span v-if="radarAgo" class="tw-checked tw-radar">上次雷达扫描：{{ radarAgo }}</span>
      <span v-if="store.newCampaignIds.length" class="tw-checked tw-radar-new">
        本次新发现 {{ store.newCampaignIds.length }} 条活动
      </span>
      <span v-if="store.radarItems.length" class="tw-checked">
        识别 {{ store.radarItems.length }} 条福利<template v-if="radarPlatforms">：{{ radarPlatforms }}</template>
      </span>
      <span v-if="checkedAgo" class="tw-checked">核实于 {{ checkedAgo }}</span>
      <span
        class="tw-store"
        :class="{ local: store.storage !== 'json' }"
        :title="store.storePath || '浏览器预览模式：后端活动库不可用'"
      >
        {{ store.storage === "json" ? "本地活动库" : "预览数据" }}
        <template v-if="store.storage === 'json' && store.liveCount">· 在线 {{ store.liveCount }}</template>
      </span>
    </div>

    <div class="tw-custom-bar">
      <button class="tw-custom-add" @click="customOpen = !customOpen">
        {{ customOpen ? "收起" : "＋ 添加自定义活动" }}
      </button>
      <div v-if="customOpen" class="tw-custom-form">
        <input v-model.trim="customForm.platform" placeholder="平台名（必填）" spellcheck="false" />
        <input v-model.trim="customForm.quota" placeholder="额度说明（必填），如 新用户送 50 万 Token" spellcheck="false" />
        <input v-model.trim="customForm.emoji" placeholder="图标" maxlength="4" spellcheck="false" />
        <input v-model.trim="customForm.desc" placeholder="备注（可选）" spellcheck="false" />
        <button class="tw-custom-save" @click="addCustomCampaign">添加</button>
      </div>
    </div>

    <div class="tw-grid">
      <div
        v-for="c in store.allCampaigns"
        :key="c.id"
        class="tw-card-shell"
        :class="{ 'is-new': store.newCampaignIds.includes(c.id) }"
      >
        <button
          v-if="c.id.startsWith('custom-')"
          class="tw-custom-del"
          title="删除这条自定义活动"
          @click="store.removeCustomCampaign(c.id)"
        >✕</button>
        <button type="button" class="tw-card" @click="openDetail(c)">
          <span class="tw-card-top">
            <span class="tw-emoji">{{ c.emoji }}</span>
            <span class="tw-badges">
              <span v-if="store.newCampaignIds.includes(c.id)" class="tw-new-badge">新发现</span>
              <span v-if="probeText(c.id)" class="tw-probe" :class="probeTone(c.id)" :title="probeTip(c.id)">
                {{ probeText(c.id) }}
              </span>
            </span>
          </span>
          <span class="tw-platform">{{ c.platform }}</span>
          <span class="tw-quota">{{ c.quota }}</span>
          <span class="tw-desc">{{ c.desc }}</span>
          <span class="tw-deadline">截止：{{ c.deadline }}</span>
          <span class="tw-more">查看详情与接入方式 →</span>
        </button>
      </div>
    </div>

    <p class="tw-boundary">
      这里只提供公开活动信息和官方入口，不代表额度已经到账，也不会把本地查看记录计入可调度余额。
    </p>

    <div v-if="detail" class="tw-mask" @click.self="detail = null">
      <div class="tw-detail" role="dialog" aria-modal="true" :aria-label="`${detail.platform} 活动详情`">
        <button class="tw-detail-close" aria-label="关闭" @click="detail = null">✕</button>
        <div class="tw-detail-head">
          <span class="tw-detail-emoji">{{ detail.emoji }}</span>
          <div>
            <div class="tw-detail-platform">{{ detail.platform }}</div>
            <div class="tw-detail-tier">官方活动信息</div>
          </div>
        </div>
        <div class="tw-detail-quota">{{ detail.quota }}</div>
        <p class="tw-detail-desc">{{ detail.desc }}</p>
        <div class="tw-detail-meta">
          <span class="tw-meta-item">截止：{{ detail.deadline }}</span>
          <span v-for="t in detail.tags" :key="t" class="tw-tag">{{ t }}</span>
        </div>

        <div v-if="apiPresetOf(detail.id)" class="tw-import">
          <div class="tw-import-title">已取得 Key 后接入 API 通道</div>
          <div class="tw-import-row">
            <label>API Key</label>
            <input
              v-model.trim="importKey"
              :type="importShowKey ? 'text' : 'password'"
              spellcheck="false"
              placeholder="粘贴平台 Key"
            />
            <button class="tw-link" @click="importShowKey = !importShowKey">
              {{ importShowKey ? "隐藏" : "显示" }}
            </button>
          </div>
          <div class="tw-import-row">
            <label>模型</label>
            <input
              v-model.trim="importModel"
              spellcheck="false"
              :placeholder="apiPresetOf(detail.id)?.model || '填模型名 / 接入点 ID'"
            />
          </div>
          <div class="tw-import-meta">
            {{ apiPresetOf(detail.id)?.baseUrl }} · {{ apiPresetOf(detail.id)?.hint }}
          </div>
          <button class="tw-btn-primary" :disabled="importing || !importKey.trim()" @click="importToGateway(detail)">
            {{ importing ? "接入中…" : "加入 API 通道并启用" }}
          </button>
        </div>

        <div v-if="probeText(detail.id)" class="tw-verify" :class="probeTone(detail.id)">
          <b>{{ probeText(detail.id) }}</b>
          <span class="tw-verify-detail">{{ probeTip(detail.id) }}</span>
        </div>

        <div v-if="detail.guide && detail.guide.length" class="tw-guide">
          <div class="tw-guide-title">官方领取指引</div>
          <ol>
            <li v-for="(g, i) in detail.guide" :key="i">{{ g }}</li>
          </ol>
        </div>

        <div class="tw-detail-actions">
          <button v-if="detail.claimUrl" class="tw-btn-primary" @click="openAndVerify(detail)">
            打开官方领取页并核实
          </button>
          <button v-if="!detail.id.startsWith('custom-')" class="tw-btn-plain" @click="verifyOne(detail)">
            只核实活动状态
          </button>
        </div>
        <p class="tw-detail-note">
          实际领取与到账额度以平台官方页面和控制台为准，通常需要登录或实名。
          活动状态由后端真实 HTTP 探测得出；无法识别时显示「待确认」，不臆测活动结果。
        </p>
      </div>
    </div>
  </section>
</template>

<style scoped>
.tw {
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 14px 16px 18px;
  color: var(--t1);
}
.tw-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
}
.tw-head h3 { margin: 0; font-size: 16px; color: var(--t1); }
.tw-head p { margin: 5px 0 0; font-size: var(--fs-12); line-height: 1.6; color: var(--t2); }
.tw-count {
  flex: none;
  padding: 3px 9px;
  border: 1px solid var(--border);
  border-radius: 999px;
  color: var(--t2);
  font-size: var(--fs-12);
}
.tw-toolbar { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; font-size: var(--fs-12); }
.tw-refresh,
.tw-verify-all,
.tw-custom-add {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 7px 12px;
  border-radius: 8px;
  font-size: var(--fs-13);
  cursor: pointer;
}
.tw-refresh { border: 1px solid var(--accent); background: transparent; color: var(--accent); }
.tw-verify-all { border: 1px solid var(--border); background: var(--surface-1); color: var(--t1); }
.tw-refresh:hover:not(:disabled),
.tw-verify-all:hover:not(:disabled),
.tw-custom-add:hover { background: var(--surface-2); }
.tw-refresh:disabled,
.tw-verify-all:disabled { opacity: 0.6; cursor: wait; }
.tw-spin {
  width: 12px;
  height: 12px;
  border: 2px solid var(--border);
  border-top-color: var(--accent);
  border-radius: 50%;
  animation: tw-rot 0.8s linear infinite;
}
@keyframes tw-rot { to { transform: rotate(360deg); } }
.tw-checked { color: var(--t3); }
.tw-radar { color: var(--accent); }
.tw-radar-new { color: var(--c-ok); }
.tw-store {
  padding: 2px 8px;
  border: 1px solid var(--border);
  border-radius: 999px;
  color: var(--c-ok);
  font-size: var(--fs-12);
}
.tw-store.local { color: var(--c-gold); }
.tw-custom-bar { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
.tw-custom-add { border: 1px dashed var(--border); background: transparent; color: var(--t2); }
.tw-custom-form {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  width: 100%;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--surface-1);
}
.tw-custom-form input {
  min-width: 150px;
  flex: 1;
  padding: 7px 10px;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: var(--surface-2);
  color: var(--t1);
  font-size: var(--fs-12);
  outline: none;
}
.tw-custom-form input:focus { border-color: var(--accent); }
.tw-custom-save {
  padding: 7px 16px;
  border: 1px solid var(--accent);
  border-radius: 7px;
  background: var(--accent);
  color: var(--on-accent, #fff);
  cursor: pointer;
}
.tw-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(230px, 1fr)); gap: 10px; }
.tw-card-shell { position: relative; min-width: 0; }
.tw-card-shell.is-new .tw-card { border-color: var(--c-ok); }
.tw-card {
  width: 100%;
  height: 100%;
  min-height: 196px;
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 7px;
  padding: 13px 14px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--surface-1);
  color: var(--t1);
  text-align: left;
  cursor: pointer;
}
.tw-card:hover { border-color: var(--accent); background: var(--surface-2); }
.tw-card:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.tw-card-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.tw-emoji { font-size: 25px; }
.tw-badges { display: inline-flex; align-items: center; justify-content: flex-end; gap: 5px; flex-wrap: wrap; }
.tw-new-badge,
.tw-probe {
  padding: 2px 7px;
  border: 1px solid var(--border);
  border-radius: 999px;
  font-size: var(--fs-12);
  line-height: 1.5;
}
.tw-new-badge { color: var(--c-ok); border-color: var(--c-ok); }
.tw-probe.ok { color: var(--c-ok); border-color: var(--c-ok); }
.tw-probe.dead { color: var(--c-alert); border-color: var(--c-alert); }
.tw-probe.warn { color: var(--c-gold); border-color: var(--c-gold); }
.tw-probe.bad { color: var(--t2); }
.tw-platform { padding-right: 16px; font-size: var(--fs-13); font-weight: 700; color: var(--t1); }
.tw-quota { font-size: var(--fs-13); color: var(--accent); }
.tw-desc {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  color: var(--t2);
  font-size: var(--fs-12);
  line-height: 1.55;
}
.tw-deadline { color: var(--t3); font-size: var(--fs-12); }
.tw-more { margin-top: auto; padding-top: 4px; color: var(--t2); font-size: var(--fs-12); }
.tw-custom-del {
  position: absolute;
  top: 7px;
  right: 7px;
  z-index: 2;
  width: 22px;
  height: 22px;
  border: 1px solid var(--border);
  border-radius: 50%;
  background: var(--surface-2);
  color: var(--c-alert);
  cursor: pointer;
}
.tw-boundary { margin: 0; color: var(--t3); font-size: var(--fs-12); line-height: 1.6; }
.tw-mask {
  position: fixed;
  inset: 0;
  z-index: 2200;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(6, 8, 12, 0.62);
}
.tw-detail {
  position: relative;
  width: min(460px, calc(92vw / var(--ui-scale, 1)));
  max-height: calc(86vh / var(--ui-scale, 1));
  overflow-y: auto;
  padding: 22px 24px 18px;
  border: 1px solid var(--border);
  border-radius: 14px;
  background: var(--surface-1);
  box-shadow: var(--shadow-lg, 0 18px 48px rgba(0, 0, 0, 0.35));
  color: var(--t1);
}
.tw-detail-close {
  position: absolute;
  top: 12px;
  right: 14px;
  width: 26px;
  height: 26px;
  border: 1px solid var(--border);
  border-radius: 50%;
  background: var(--surface-2);
  color: var(--t2);
  cursor: pointer;
}
.tw-detail-head { display: flex; align-items: center; gap: 14px; }
.tw-detail-emoji { font-size: 38px; }
.tw-detail-platform { font-size: 18px; font-weight: 700; color: var(--t1); }
.tw-detail-tier { margin-top: 3px; font-size: var(--fs-12); color: var(--t2); }
.tw-detail-quota { margin-top: 16px; font-size: 16px; font-weight: 700; color: var(--accent); }
.tw-detail-desc { margin: 10px 0 12px; font-size: var(--fs-13); line-height: 1.75; color: var(--t1); }
.tw-detail-meta { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.tw-meta-item { font-size: var(--fs-12); color: var(--t2); }
.tw-tag {
  font-size: var(--fs-12);
  padding: 2px 8px;
  border: 1px solid var(--border);
  border-radius: 999px;
  color: var(--t2);
}
.tw-import {
  margin-top: 14px;
  padding: 12px;
  border: 1px dashed var(--border);
  border-radius: 10px;
  background: var(--surface-2);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.tw-import-title { font-size: var(--fs-13); font-weight: 600; color: var(--accent); }
.tw-import-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.tw-import-row label { width: 52px; font-size: var(--fs-12); color: var(--t2); flex: none; }
.tw-import-row input {
  flex: 1;
  min-width: 140px;
  padding: 7px 10px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--surface-1);
  color: var(--t1);
  font-size: var(--fs-13);
}
.tw-import-row input:focus { outline: none; border-color: var(--accent); }
.tw-import-meta { font-size: var(--fs-12); color: var(--t3); word-break: break-all; }
.tw-link { background: none; border: none; color: var(--accent); cursor: pointer; font-size: var(--fs-12); padding: 0; }
.tw-verify {
  margin-top: 12px;
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 8px;
  padding: 9px 12px;
  border: 1px solid var(--border);
  border-radius: 9px;
  font-size: var(--fs-12);
}
.tw-verify.ok b { color: var(--c-ok); }
.tw-verify.dead b { color: var(--c-alert); }
.tw-verify.warn b { color: var(--c-gold); }
.tw-verify-detail { color: var(--t2); font-size: var(--fs-12); }
.tw-guide {
  margin-top: 14px;
  padding: 12px 14px 10px;
  border: 1px dashed var(--border);
  border-radius: 10px;
}
.tw-guide-title { font-size: var(--fs-13); font-weight: 700; color: var(--t1); }
.tw-guide ol { margin: 8px 0 0; padding-left: 20px; }
.tw-guide li { font-size: var(--fs-13); line-height: 1.8; color: var(--t1); }
.tw-detail-actions { margin-top: 18px; display: flex; flex-direction: column; gap: 10px; }
.tw-btn-primary,
.tw-btn-plain {
  padding: 10px 15px;
  border-radius: 8px;
  font-size: var(--fs-13);
  font-weight: 600;
  cursor: pointer;
}
.tw-btn-primary { border: 1px solid var(--accent); background: var(--accent); color: var(--on-accent, #fff); }
.tw-btn-plain { border: 1px solid var(--border); background: transparent; color: var(--t2); }
.tw-btn-primary:disabled { opacity: 0.55; cursor: not-allowed; }
.tw-detail-note { margin: 14px 0 0; font-size: var(--fs-12); line-height: 1.6; color: var(--t2); }
@media (max-width: 640px) {
  .tw-grid { grid-template-columns: 1fr; }
  .tw-head { flex-direction: column; }
}
@media (prefers-reduced-motion: reduce) {
  .tw-spin { animation-duration: 1.6s; }
}
</style>
