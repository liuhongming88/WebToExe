<!-- 🎁 Token 福利卡牌面板（V8.0 用户增长 · 正式版）
     扩展中心【Token 福利】Tab 的内嵌面板：
       · 顶部横幅：已连续领取 X 天 + 距离下一级卡牌还差 Y 天 + 进度条 + 当前卡牌等级
       · 卡牌网格：未领取灰色带锁 → 点「一键领取」翻转点亮；
                   已领取卡面随连续天数进化（白 → 蓝 → 金 → 闪，CSS 流光）
       · 数据源：后端 commands/welfare.rs，落盘 %APPDATA%/WebToExeLhm/welfare/state.json
       · 抓取并核实：Rust 并发 HTTP 探测 8 家平台活动页 → 角标显示 在线/已结束/待确认/不可达
       · 点卡牌：详情（额度/说明/截止/核实结果/代领三步指引/打开官方页）
       · Demo：演示连续天数 + 一键点亮全部，方便一眼看全四级卡面
     不触碰编译/构建/主脑工具链。 -->
<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { api, errMsg, type BrainConfig, type Provider, type QuotaInventoryDto } from "../../api/invoke";
import { useToastStore } from "../../stores/toast";
import {
  useTokenWelfareStore,
  LEVEL_THRESHOLDS,
  PROBE_LABEL,
  type WelfareCampaign,
} from "../../stores/tokenWelfare";

const store = useTokenWelfareStore();
const toast = useToastStore();

/** 🧮 赛博账本：个人福利金（额度水位/节点健康已收口到算力调度页，不再重复拉两份） */
const inv = ref<QuotaInventoryDto | null>(null);
const invLoading = ref(false);
const invErr = ref("");

async function loadInventory() {
  invLoading.value = true;
  invErr.value = "";
  try {
    const r = await api.quotaInventory();
    if (r.ok) {
      inv.value = r;
    } else {
      inv.value = null;
      invErr.value = r.note || "额度内核尚未就绪（网关未启动）";
    }
  } catch (e) {
    inv.value = null;
    invErr.value = errMsg(e);
  } finally {
    invLoading.value = false;
  }
}

/** 📍 打卡：滚动到下方卡牌领取区；卡牌未加载则先拉一次 */
const cardsEl = ref<HTMLElement | null>(null);
function punchIn() {
  cardsEl.value?.scrollIntoView({ behavior: "smooth", block: "start" });
  if (!store.allCampaigns.length) void store.init();
  toast.push("🎯 已定位到福利卡牌领取区", 2400);
}

/** 🎫 自定义添加领取额度卡片（仅本地，不污染官方福利库） */
const customOpen = ref(false);
const customForm = ref({ platform: "", quota: "", emoji: "🎫", desc: "" });
function addCustomCard() {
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
  toast.push("✅ 已添加自定义额度卡", 2600);
}

/** 详情弹窗当前卡牌 */
const detail = ref<WelfareCampaign | null>(null);

/** 演示连续天数预设（覆盖 0/白/蓝/金/闪 各级） */
const demoOptions = [0, 3, 8, 18, 33];

/** 🔌 福利平台 → API 通道预设（OpenAI 兼容端点；领到 Key 后一键接入网关，衔接多通道配置） */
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

/** 启动即从后端 JSON 库加载（首次运行后端返回内置清单） */
onMounted(() => {
  void store.init();
  void loadInventory();
});

/** 距上次抓取/核实多久 */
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

/** 📡 距上次雷达扫描多久 */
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

/** 📡 雷达提取到的平台名摘要（卡牌页顶栏提示「雷达识别到 N 家」） */
const radarPlatforms = computed(() =>
  store.radarItems.map((i) => i.platform).filter(Boolean).slice(0, 3).join("、")
);

/** 某张卡已领取后的等级短名（未领取返回空） */
function cardLevelShort(id: string): string {
  if (!store.isClaimed(id)) return "";
  return LEVEL_THRESHOLDS[store.cardLevel(id)].short;
}

/** 核实角标文案（没核实过返回空） */
function probeText(id: string): string {
  const p = store.probeOf(id);
  return p ? (PROBE_LABEL[p.status]?.text ?? p.status) : "";
}

/** 核实角标色调 */
function probeTone(id: string): string {
  const p = store.probeOf(id);
  return p ? (PROBE_LABEL[p.status]?.tone ?? "warn") : "";
}

/** 核实角标 tooltip */
function probeTip(id: string): string {
  const p = store.probeOf(id);
  if (!p) return "尚未核实";
  const parts = [`状态：${PROBE_LABEL[p.status]?.text ?? p.status}`, `HTTP ${p.http || "-"}`, `${p.latencyMs}ms`];
  if (p.matched) parts.push(`命中「${p.matched}」`);
  if (p.error) parts.push(p.error);
  return parts.join(" · ");
}

/** 领取一张卡（点亮 + 推进连续天数 + 闪光爆点反馈），随后弹详情引导去官方页领取 */
const flashingId = ref<string | null>(null);
async function claim(c: WelfareCampaign) {
  // 光效：先让按钮有个微反馈（CSS :active 不够，手动加 class 更可控）
  const r = await store.claim(c.id);
  if (r.already) {
    toast.push(`「${c.platform}」今天已经点亮过啦～`, 2600);
  } else {
    // 领取成功 → 触发闪光爆点（0.8s 后自动清除）
    flashingId.value = c.id;
    setTimeout(() => {
      flashingId.value = null;
    }, 820);
    toast.push(`✅ 已点亮「${c.platform}」卡牌！连续 ${store.effectiveStreak} 天`, 3200);
  }
  detail.value = c;
}

/** 打开详情 */
function openDetail(c: WelfareCampaign) {
  detail.value = c;
  // 🔌 接入网关表单：每次打开详情重置 Key，模型带出平台默认
  importKey.value = "";
  importModel.value = apiPresetOf(c.id)?.model ?? "";
  importShowKey.value = false;
  // ✨ 点开即视为「已看到」，清掉新发现角标
  store.markSeen(c.id);
}

/** 跳转官方领取页（Tauri 系统浏览器） */
async function gotoClaim(c: WelfareCampaign) {
  try {
    await api.openUrl(c.claimUrl);
  } catch {
    toast.push("打开浏览器失败，请手动访问：" + c.claimUrl, 5000);
  }
}

/** 🔌 领到 Key 后一键接入网关：把该平台作为 API 通道写入 providers（衔接多通道配置） */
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
    // 链路互通：同一把 Key 同步进「算力总控台 · 我的模型源」，
    // 让领到的福利额度直接进入网关模型池（参与免费池优先 / 429 自动切换）。
    // 网关未启动或测试环境下静默跳过：脑通道已生效，不影响主流程。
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
      /* 忽略：脑通道已保存成功即可 */
    }
    toast.push(`⚡ 已接入「${c.platform}」：脑通道 + 算力总控台模型池均已生效（${model}）`, 4600);
    importKey.value = "";
  } catch (e) {
    toast.push("接入失败：" + errMsg(e), 4600);
  } finally {
    importing.value = false;
  }
}

/** 单条重新核实（真实 HTTP 探测活动是否仍在线） */
async function verifyOne(c: WelfareCampaign) {
  const r = await store.verify(c.id);
  toast.push(r.ok ? `「${c.platform}」${r.msg}` : r.msg, r.ok ? 4200 : 5000);
}

/**
 * 代领：打开官方页 + 同时核实活动状态 + 弹出分步指引。
 * 不做模拟点击（各平台必需登录态，视觉代领必然失败），把「点哪、填什么」讲清楚。
 */
async function assistClaim(c: WelfareCampaign) {
  detail.value = c;
  toast.push(`已打开「${c.platform}」领取页，按指引走 3 步即可`, 3600);
  await gotoClaim(c);
  const r = await store.verify(c.id);
  if (!r.ok) toast.push(r.msg, 4500);
}

/** 📡 Token 雷达扫描（隐藏彩蛋）：抓白名单厂商官方页 → 本地免费池 LLM 提取 JSON → 渲染卡牌 */
async function refresh() {
  const r = await store.radar();
  toast.push(r.msg, r.ok ? 5600 : 4600);
}

/** 🔍 核实 8 家平台活动（原有并发 HTTP 探测，保留为次级动作） */
async function verifyAll() {
  const r = await store.sync();
  toast.push(r.msg, r.ok ? 5200 : 4200);
}

/** Demo：设置演示连续天数 */
function setDemo(n: number) {
  store.setDemoStreak(n);
}

/** Demo：一键点亮全部卡牌（配合演示天数即可预览四级进化） */
function demoLightAll() {
  for (const c of store.campaigns) {
    if (!store.isClaimed(c.id)) store.claim(c.id);
  }
  toast.push("已点亮全部卡牌，试试切换「演示连续天数」看四级进化 ✨", 4000);
}
</script>

<template>
  <div class="tw">
    <!-- ===== 顶部横幅：连续天数 + 下一级 + 进度 ===== -->
    <div class="tw-hero" :class="`lv${store.level}`">
      <div class="tw-hero-glow" aria-hidden="true" />
      <div class="tw-hero-left">
        <div class="tw-streak-num">
          <b>{{ store.effectiveStreak }}</b><span>天</span>
        </div>
        <div class="tw-streak-cap">连续领取</div>
      </div>
      <div class="tw-hero-mid">
        <div class="tw-status">
          已连续领取 <b>{{ store.effectiveStreak }}</b> 天，
          <template v-if="store.nextLevel.next">
            距离 <b class="tw-next-label">{{ store.nextLevel.label }}</b> 还差
            <b>{{ store.nextLevel.days }}</b> 天
          </template>
          <template v-else>已达成最高级「传说闪卡」🏆</template>
        </div>
        <div class="tw-bar">
          <i :style="{ width: store.progressPct + '%' }" />
        </div>
        <div class="tw-sub">
          已收集 <b>{{ store.claimedCount }}/{{ store.totalCount }}</b> 张 ·
          当前卡牌 <b>{{ store.levelLabel }}</b> ·
          {{ store.claimedToday ? "今日已领取 ✅" : "今日还未领取，点任意卡牌一键领取" }}
        </div>
      </div>
      <div class="tw-level-badge" :class="`lv${store.level}`">
        <span class="tw-level-name">{{ store.levelShort }}</span>
      </div>
      <button class="tw-punch" title="跳到下方福利卡领取区" @click="punchIn">📍 打卡</button>
    </div>

    <!-- ===== 赛博账本：个人福利金（免费池额度/节点健康统一在【算力调度】页） ===== -->
    <div class="tw-ledger">
      <div class="tw-ledger-head">
        <div class="tw-ledger-title">🧮 赛博账本 · 个人福利金</div>
        <div class="tw-ledger-right">
          <button class="tw-ledger-refresh" :disabled="invLoading" @click="loadInventory">
            <span v-if="invLoading" class="tw-spin" />
            <span v-else>↻</span>
            刷新
          </button>
        </div>
      </div>

      <div v-if="invErr" class="tw-ledger-note">{{ invErr }}</div>

      <div v-else-if="inv" class="tw-wl">
        <div class="tw-ledger-note">
          免费池今日额度 / 节点健康水位 → 见【算力调度】页
        </div>

        <!-- ③ 个人福利金：扁条横排、宽度铺满、不做卡片（高度压到最小） -->
        <section class="tw-wl-card">
          <span class="tw-wl-name">个人福利金</span>
          <span class="tw-wl-cap">金额型 · 不折算 Token</span>
          <span class="tw-welfare-money">
            <template v-if="inv.welfare.quotas?.length">
              {{ inv.welfare.quotas.join(" · ") }}
            </template>
            <template v-else>14 元（未领取）</template>
          </span>
          <span class="tw-welfare-sub">
            连续 {{ inv.welfare.streak }} 天 · 已领 {{ inv.welfare.claimedCount }} 次
            <template v-if="inv.welfare.note"> · {{ inv.welfare.note }}</template>
          </span>
        </section>
      </div>
    </div>

    <!-- ===== 工具条：雷达扫描 + 核实 + 数据源 + 演示控制 ===== -->
    <div class="tw-toolbar">
      <button class="tw-refresh" :disabled="store.radarScanning" @click="refresh">
        <span v-if="store.radarScanning" class="tw-spin" />
        <span v-else>📡</span>
        {{ store.radarScanning ? "雷达扫描中…" : "抓取并核实福利" }}
      </button>
      <button class="tw-verify-all" :disabled="store.syncing" @click="verifyAll">
        <span v-if="store.syncing" class="tw-spin" />
        <span v-else>🔍</span>
        {{ store.syncing ? "核实中…" : "核实活动" }}
      </button>
      <span v-if="radarAgo" class="tw-checked tw-radar">📡 上次扫描于 {{ radarAgo }}</span>
      <!-- ✨ 本次扫描新入库的卡牌数（点开新卡后自动消失） -->
      <span v-if="store.newCardIds.length" class="tw-checked tw-radar-new">
        ✨ 本次新发现 {{ store.newCardIds.length }} 张卡牌
      </span>
      <span v-if="store.radarItems.length" class="tw-checked tw-radar-hit">
        识别 {{ store.radarItems.length }} 条福利<template v-if="radarPlatforms">：{{ radarPlatforms }}</template>
      </span>
      <span v-if="checkedAgo" class="tw-checked">核实于 {{ checkedAgo }}</span>
      <span
        class="tw-store"
        :class="{ local: store.storage !== 'json' }"
        :title="store.storePath || '浏览器预览模式：仅写 localStorage'"
      >
        {{ store.storage === "json" ? "💾 本地 JSON 库" : "🧪 预览模式" }}
        <template v-if="store.storage === 'json' && store.liveCount">
          · 在线 {{ store.liveCount }}
        </template>
      </span>
      <div class="tw-demo">
        <span class="tw-demo-label">🎚️ 演示连续天数</span>
        <button
          v-for="d in demoOptions"
          :key="d"
          class="tw-demo-btn"
          :class="{ on: store.demoStreak === d }"
          @click="setDemo(d)"
        >
          {{ d }}
        </button>
        <button class="tw-demo-btn" :class="{ on: store.demoStreak === -1 }" @click="setDemo(-1)">
          真实
        </button>
        <button class="tw-demo-light" @click="demoLightAll">✨ 一键点亮全部</button>
      </div>
    </div>

    <!-- ===== 自定义领取额度（本地卡，不污染官方福利库） ===== -->
    <div class="tw-custom-bar">
      <button class="tw-custom-add" @click="customOpen = !customOpen">
        {{ customOpen ? "收起" : "＋ 自定义领取额度" }}
      </button>
      <div v-if="customOpen" class="tw-custom-form">
        <input v-model.trim="customForm.platform" placeholder="平台名（必填）" spellcheck="false" />
        <input v-model.trim="customForm.quota" placeholder="额度说明（必填），如 新用户送 50 万 Token" spellcheck="false" />
        <input v-model.trim="customForm.emoji" placeholder="图标，如 🎫" maxlength="4" spellcheck="false" />
        <input v-model.trim="customForm.desc" placeholder="备注（可选）" spellcheck="false" />
        <button class="tw-custom-save" @click="addCustomCard">添加</button>
      </div>
    </div>

    <!-- ===== 卡牌网格 ===== -->
    <div ref="cardsEl" class="tw-grid" id="tw-card-deck">
      <div
        v-for="c in store.allCampaigns"
        :key="c.id"
        class="tw-card-wrap"
        :class="{
          'is-claimed': store.isClaimed(c.id),
          'is-new': store.newCardIds.includes(c.id),
          'is-flashing': flashingId === c.id,
        }"
        @click="openDetail(c)"
      >
        <button
          v-if="c.id.startsWith('custom-')"
          class="tw-custom-del"
          title="删除这张自定义卡"
          @click.stop="store.removeCustomCampaign(c.id)"
        >✕</button>
        <div class="tw-card-inner">
          <!-- 正面：未领取（灰色带锁） -->
          <div class="tw-face tw-front">
            <div class="tw-lock">🔒</div>
            <!-- ✨ 新发现角标：本次雷达凭空抓出来的新卡 -->
            <span v-if="store.newCardIds.includes(c.id)" class="tw-new-badge">✨ 新发现</span>
            <!-- 核实角标：抓取后显示活动在线 / 已结束 / 待确认 / 不可达 -->
            <span
              v-if="probeText(c.id)"
              class="tw-probe"
              :class="probeTone(c.id)"
              :title="probeTip(c.id)"
            >
              {{ probeText(c.id) }}
            </span>
            <div class="tw-front-emoji">{{ c.emoji }}</div>
            <div class="tw-front-platform">{{ c.platform }}</div>
            <div class="tw-front-quota">{{ c.quota }}</div>
            <button class="tw-claim-btn" @click.stop="claim(c)">一键领取</button>
          </div>
          <!-- 背面：已领取（点亮 + 等级样式 + 扫光光效，白/蓝/金/闪逐级增强） -->
          <div class="tw-face tw-back" :class="`lv${store.cardLevel(c.id)}`">
            <span class="tw-shine" aria-hidden="true" />
            <span v-if="store.cardLevel(c.id) === 3" class="tw-shine tw-shine-2" aria-hidden="true" />
            <div class="tw-back-top">
              <span class="tw-back-emoji">{{ c.emoji }}</span>
              <span class="tw-back-tier">{{ cardLevelShort(c.id) }}</span>
            </div>
            <div class="tw-back-platform">{{ c.platform }}</div>
            <div class="tw-back-quota">{{ c.quota }}</div>
            <div class="tw-back-foot">已领取 · 点击查看</div>
          </div>
        </div>
      </div>
    </div>

    <!-- ===== 详情弹窗 ===== -->
    <div v-if="detail" class="tw-mask" @click.self="detail = null">
      <div class="tw-detail" :class="`lv${store.cardLevel(detail.id)}`">
        <button class="tw-detail-close" @click="detail = null">✕</button>
        <div class="tw-detail-head">
          <span class="tw-detail-emoji">{{ detail.emoji }}</span>
          <div>
            <div class="tw-detail-platform">{{ detail.platform }}</div>
            <div class="tw-detail-tier">
              {{ store.isClaimed(detail.id) ? cardLevelShort(detail.id) + " · 已点亮" : "未领取 · 灰色待点亮" }}
            </div>
          </div>
        </div>
        <div class="tw-detail-quota">{{ detail.quota }}</div>
        <p class="tw-detail-desc">{{ detail.desc }}</p>
        <div class="tw-detail-meta">
          <span class="tw-meta-item">⏳ 截止：{{ detail.deadline }}</span>
          <span v-for="t in detail.tags" :key="t" class="tw-tag">{{ t }}</span>
        </div>

        <!-- 🔌 接入网关：领到 Key 后一键写入 API 通道（OpenAI 兼容平台） -->
        <div v-if="apiPresetOf(detail.id)" class="tw-import">
          <div class="tw-import-title">🔌 领到 Key 后接入网关（直连该平台）</div>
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
            {{ importing ? "接入中…" : "⚡ 加入 API 通道并启用" }}
          </button>
        </div>

        <!-- 核实结果：抓取或单条核实后显示（真实 HTTP 探测） -->
        <div v-if="probeText(detail.id)" class="tw-verify" :class="probeTone(detail.id)">
          <b>{{ probeText(detail.id) }}</b>
          <span class="tw-verify-detail">{{ probeTip(detail.id) }}</span>
        </div>

        <!-- 代领指引：打开官方页后照着走（各平台要登录，模拟点击不可靠） -->
        <div v-if="detail.guide && detail.guide.length" class="tw-guide">
          <div class="tw-guide-title">🤖 代领指引 · 打开页面后照走</div>
          <ol>
            <li v-for="(g, i) in detail.guide" :key="i">{{ g }}</li>
          </ol>
        </div>

        <div class="tw-detail-actions">
          <button v-if="!store.isClaimed(detail.id)" class="tw-btn-primary" @click="claim(detail)">
            一键领取并点亮
          </button>
          <button class="tw-btn-go" @click="assistClaim(detail)">🤖 打开领取页 + 核实活动状态</button>
          <button class="tw-btn-plain" @click="verifyOne(detail)">🔍 只核实（不打开浏览器）</button>
        </div>
        <p class="tw-detail-note">
          「一键领取」= 点亮本软件内卡牌并推进连续天数；真实领取以各平台官方页为准（需登录/实名）。
          核实由后端并发 HTTP 探测活动页，判定「在线 / 已结束 / 待确认 / 不可达」，抓不到不臆断。
        </p>
      </div>
    </div>
  </div>
</template>

<style scoped>
.tw {
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 4px 2px 18px;
  color: var(--t1);
}

/* ===================== 顶部横幅 ===================== */
.tw-hero {
  position: relative;
  display: flex;
  align-items: center;
  gap: 20px;
  padding: 18px 22px;
  border-radius: 16px;
  overflow: hidden;
  border: 1px solid rgba(120, 140, 180, 0.28);
  background: linear-gradient(135deg, #1a2030 0%, #141a26 100%);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.05);
}
.tw-hero.lv1 { border-color: rgba(90, 160, 255, 0.5); }
.tw-hero.lv2 { border-color: rgba(240, 190, 90, 0.6); }
.tw-hero.lv3 { border-color: rgba(190, 120, 255, 0.65); }
.tw-hero-glow {
  position: absolute;
  inset: -40% -10% auto auto;
  width: 260px;
  height: 260px;
  border-radius: 50%;
  filter: blur(60px);
  opacity: 0.35;
  background: radial-gradient(circle, #5aa0ff, transparent 70%);
  pointer-events: none;
}
.tw-hero.lv2 .tw-hero-glow { background: radial-gradient(circle, #f0be5a, transparent 70%); }
.tw-hero.lv3 .tw-hero-glow { background: radial-gradient(circle, #be78ff, transparent 70%); }
.tw-hero-left {
  flex-shrink: 0;
  text-align: center;
  min-width: 74px;
}
.tw-streak-num {
  font-size: 40px;
  line-height: 1;
  font-weight: 800;
  background: linear-gradient(135deg, #ffd479, #ff8a5b);
  -webkit-background-clip: text;
  background-clip: text;
  -webkit-text-fill-color: transparent;
  color: transparent;
}
.tw-streak-num span {
  font-size: 14px;
  font-weight: 600;
  margin-left: 2px;
  -webkit-text-fill-color: #c7cede;
  color: #c7cede;
}
.tw-streak-cap { font-size: var(--fs-12); color: var(--t2); margin-top: 4px; letter-spacing: 1px; }
.tw-hero-mid { flex: 1; min-width: 0; }
.tw-status { font-size: 14px; line-height: 1.5; color: #d7deec; }
.tw-status b { color: #fff; }
.tw-next-label { color: #ffcf6b; }
.tw-bar {
  margin: 9px 0 7px;
  height: 8px;
  border-radius: 999px;
  background: rgba(0, 0, 0, 0.35);
  overflow: hidden;
}
.tw-bar i {
  display: block;
  height: 100%;
  border-radius: 999px;
  background: linear-gradient(90deg, #5aa0ff, #9b6bff);
  transition: width 0.6s cubic-bezier(0.22, 1, 0.36, 1);
}
.tw-hero.lv2 .tw-bar i { background: linear-gradient(90deg, #ffb648, #ff7a45); }
.tw-hero.lv3 .tw-bar i { background: linear-gradient(90deg, #be78ff, #ff6bd6); }
.tw-sub { font-size: 12px; color: #9aa6bb; }
.tw-sub b { color: var(--t1); }
.tw-level-badge {
  flex-shrink: 0;
  width: 66px;
  height: 66px;
  border-radius: 50%;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 15px;
  font-weight: 800;
  color: #cfe3ff;
  background: linear-gradient(135deg, #1a3050, #0e1a2e);
  border: 1px solid rgba(120, 160, 220, 0.45);
  box-shadow: 0 6px 18px rgba(0, 0, 0, 0.5);
}
.tw-level-badge.lv1 { background: linear-gradient(135deg, #1a4080, #0d2050); color: #cfe3ff; border-color: rgba(90, 160, 255, 0.65); box-shadow: 0 0 20px rgba(90, 160, 255, 0.35), 0 6px 18px rgba(0,0,0,0.5); }
.tw-level-badge.lv2 { background: linear-gradient(135deg, #5a4010, #2a1e08); color: #ffe4a3; border-color: rgba(240, 190, 90, 0.7); box-shadow: 0 0 22px rgba(240, 190, 90, 0.35), 0 6px 18px rgba(0,0,0,0.5); }
.tw-level-badge.lv3 {
  background: conic-gradient(from 0deg, #ff6bd6, #be78ff, #6bd6ff, #ff6bd6);
  color: #14061f;
  border: 1px solid rgba(190, 120, 255, 0.8);
  animation: tw-badge-spin 4s linear infinite;
}
@keyframes tw-badge-spin { to { filter: hue-rotate(360deg); } }
/* 白卡右侧的「打卡」入口：跳转到下方卡牌领取区 */
.tw-punch {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 8px 14px;
  border: 1px solid rgba(90, 160, 255, 0.45);
  border-radius: 999px;
  background: linear-gradient(135deg, rgba(90, 160, 255, 0.18), rgba(122, 107, 255, 0.18));
  color: #bfd6ff;
  font-size: 13px;
  font-weight: 700;
  cursor: pointer;
  transition: transform 0.15s, background 0.15s, border-color 0.15s;
}
.tw-punch:hover { transform: translateY(-1px); border-color: #5aa0ff; background: rgba(90, 160, 255, 0.28); }

/* ===================== 赛博账本（额度内核 v2） ===================== */
.tw-ledger {
  border: 1px solid rgba(120, 140, 180, 0.3);
  border-radius: 16px;
  background: linear-gradient(135deg, #161d29 0%, #101620 100%);
  padding: 14px 16px 16px;
}
.tw-ledger-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 12px;
}
.tw-ledger-title {
  font-size: 14px;
  font-weight: 800;
  letter-spacing: 0.5px;
  color: #e9f0fb;
}
.tw-ledger-right { display: inline-flex; align-items: center; gap: 10px; }
.tw-countdown {
  font-size: 12px;
  color: #9aa6bb;
  white-space: nowrap;
}
.tw-countdown b { color: #ffcf6b; font-variant-numeric: tabular-nums; }
.tw-ledger-refresh {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 11px;
  border: 1px solid rgba(90, 160, 255, 0.35);
  border-radius: 999px;
  background: rgba(90, 160, 255, 0.1);
  color: #9fc4ff;
  font-size: 12px;
  cursor: pointer;
}
.tw-ledger-refresh:hover:not(:disabled) { background: rgba(90, 160, 255, 0.2); }
.tw-ledger-refresh:disabled { opacity: 0.6; cursor: wait; }
.tw-ledger-note {
  padding: 8px 12px;
  border-radius: 10px;
  border: 1px dashed rgba(150, 170, 200, 0.35);
  background: rgba(255, 255, 255, 0.03);
  color: var(--t2);
  font-size: 12px;
}
/* 账本内单条信息纵向铺满：原 auto-fit 分栏会把单卡片压成 210px 一列、右侧大片留白 */
.tw-wl {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
/* 个人福利金扁条：不要卡片外观，一行横排铺满，高度压到最小 */
.tw-wl-card {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 3px 12px;
  padding: 6px 2px;
  border: 0;
  border-top: 1px dashed rgba(120, 150, 190, 0.22);
  border-radius: 0;
  background: none;
  transition: filter 0.25s, opacity 0.25s;
}
/* 撞线优雅置灰：整条去饱和、降透明度，不弹红字 */
.tw-wl-card.is-exhausted {
  filter: grayscale(0.85) brightness(0.8);
  opacity: 0.72;
  border-color: rgba(140, 150, 165, 0.2);
}
.tw-wl-name { font-size: 13px; font-weight: 800; color: #dde6f4; }
.tw-wl-cap { font-size: var(--fs-12); color: #7d89a0; white-space: nowrap; }
.tw-wl-nums {
  display: flex;
  justify-content: space-between;
  margin-top: 8px;
  font-size: 12px;
  color: #9aa6bb;
}
.tw-wl-nums b { color: var(--t1); font-variant-numeric: tabular-nums; }
.tw-wl-bar {
  margin-top: 7px;
  height: 7px;
  border-radius: 999px;
  background: rgba(0, 0, 0, 0.4);
  overflow: hidden;
}
.tw-wl-bar i {
  display: block;
  height: 100%;
  border-radius: 999px;
  background: linear-gradient(90deg, #38d9a9, #5aa0ff);
  transition: width 0.5s cubic-bezier(0.22, 1, 0.36, 1);
}
.tw-wl-card.is-exhausted .tw-wl-bar i { background: linear-gradient(90deg, var(--t3), #8a93a5); }
.tw-wl-foot { margin-top: 7px; font-size: var(--fs-12); color: #7d89a0; }
.tw-node-list { display: flex; flex-direction: column; gap: 10px; margin-top: 9px; }
.tw-node { padding: 8px 9px; border-radius: 9px; background: rgba(0, 0, 0, 0.18); }
.tw-node.is-exhausted { filter: grayscale(0.8) brightness(0.82); opacity: 0.72; }
.tw-node-top {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
}
.tw-node-name { font-size: 12px; font-weight: 700; color: #c3ccdb; }
.tw-node-nums { font-size: var(--fs-12); color: #9aa6bb; font-variant-numeric: tabular-nums; }
.tw-node-foot { margin-top: 5px; font-size: var(--fs-12); color: #7d89a0; }
/* 金额/福利额度：与名称同排展示，窄屏才折行，不再挤成窄竖条 */
.tw-welfare-money {
  font-size: 12px;
  font-weight: 700;
  background: linear-gradient(135deg, #ffd479, #ff8a5b);
  -webkit-background-clip: text;
  background-clip: text;
  -webkit-text-fill-color: transparent;
  color: transparent;
}
.tw-welfare-sub { margin-left: auto; font-size: var(--fs-12); color: #7d89a0; white-space: nowrap; }

/* ===================== 工具条 ===================== */
.tw-toolbar {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  font-size: 12px;
}
.tw-refresh {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 7px 14px;
  border: 1px solid rgba(90, 160, 255, 0.4);
  border-radius: 999px;
  background: rgba(90, 160, 255, 0.12);
  color: #9fc4ff;
  font-size: var(--fs-13);
  cursor: pointer;
  transition: background 0.15s, border-color 0.15s;
}
.tw-refresh:hover:not(:disabled) { background: rgba(90, 160, 255, 0.22); border-color: #5aa0ff; }
.tw-refresh:disabled { opacity: 0.6; cursor: wait; }
/* 次级「核实活动」按钮：绿系描边，与主雷达按钮区分 */
.tw-verify-all {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 7px 12px;
  border: 1px solid rgba(120, 220, 170, 0.35);
  border-radius: 999px;
  background: rgba(120, 220, 170, 0.08);
  color: #8fe0b4;
  font-size: var(--fs-13);
  cursor: pointer;
  transition: background 0.15s, border-color 0.15s;
}
.tw-verify-all:hover:not(:disabled) { background: rgba(120, 220, 170, 0.18); border-color: #57d9a0; }
.tw-verify-all:disabled { opacity: 0.6; cursor: wait; }
/* 雷达提示：上次扫描 + 识别到的福利条数 */
.tw-radar { color: #9fc4ff; }
.tw-radar-hit { color: #ffd479; font-weight: 600; }
/* ✨ 新发现计数：霓虹绿呼吸，呼应新卡角标 */
.tw-radar-new {
  color: #00ffaa;
  font-weight: 700;
  text-shadow: 0 0 10px rgba(0, 255, 170, 0.55);
  animation: tw-newpulse 1.6s ease-in-out infinite;
}
@keyframes tw-newpulse {
  0%, 100% { opacity: 1; }
  50%      { opacity: 0.55; }
}
.tw-spin {
  width: 12px; height: 12px; border-radius: 50%;
  border: 2px solid rgba(159, 196, 255, 0.3); border-top-color: #9fc4ff;
  animation: tw-rot 0.8s linear infinite;
}
@keyframes tw-rot { to { transform: rotate(360deg); } }
.tw-checked { color: #7d89a0; }
/* 数据源标识：💾 本地 JSON 库 / 🧪 预览模式 */
.tw-store {
  padding: 2px 9px;
  border-radius: 999px;
  border: 1px solid rgba(120, 220, 170, 0.35);
  background: rgba(120, 220, 170, 0.1);
  color: #8fe0b4;
  font-size: var(--fs-12);
  cursor: help;
}
.tw-store.local {
  border-color: rgba(200, 180, 110, 0.35);
  background: rgba(200, 180, 110, 0.1);
  color: #d8c684;
}
.tw-demo {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 10px;
  border: 1px dashed rgba(150, 160, 185, 0.4);
  border-radius: 10px;
  background: rgba(255, 255, 255, 0.02);
}
.tw-demo-label { color: var(--t2); }
.tw-demo-btn {
  min-width: 26px;
  padding: 2px 7px;
  border: 1px solid rgba(150, 160, 185, 0.3);
  border-radius: 6px;
  background: transparent;
  color: #aebbd0;
  font-size: var(--fs-12);
  cursor: pointer;
}
.tw-demo-btn.on { background: rgba(90, 160, 255, 0.25); border-color: #5aa0ff; color: #fff; }
.tw-demo-light {
  margin-left: 4px;
  padding: 4px 10px;
  border: 1px solid rgba(255, 190, 90, 0.45);
  border-radius: 8px;
  background: rgba(255, 190, 90, 0.12);
  color: #ffcf6b;
  font-size: var(--fs-12);
  cursor: pointer;
}
.tw-demo-light:hover { background: rgba(255, 190, 90, 0.22); }

/* ===================== 卡牌网格 ===================== */
/* 自适应最小宽度：每格不窄于 150px，格子够宽才不会把平台名/额度挤成竖排堆叠；
   8 张内置卡与自定义卡共用同一网格，宽度完全一致（不再出现「右边 2 个小」的观感）。 */
.tw-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
  gap: 10px;
}

/* 🎫 自定义领取额度：入口 + 内联表单 */
.tw-custom-bar {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}
.tw-custom-add {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 7px 14px;
  border: 1px dashed rgba(255, 190, 90, 0.45);
  border-radius: 999px;
  background: rgba(255, 190, 90, 0.08);
  color: #ffcf6b;
  font-size: var(--fs-13);
  font-weight: 700;
  cursor: pointer;
}
.tw-custom-add:hover { background: rgba(255, 190, 90, 0.16); border-color: #ffbe5a; }
.tw-custom-form {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  width: 100%;
  padding: 10px 12px;
  border: 1px solid rgba(150, 170, 200, 0.25);
  border-radius: 12px;
  background: rgba(255, 255, 255, 0.03);
}
.tw-custom-form input {
  min-width: 150px;
  flex: 1;
  padding: 7px 11px;
  border: 1px solid rgba(150, 170, 200, 0.3);
  border-radius: 8px;
  background: rgba(0, 0, 0, 0.25);
  color: var(--t1);
  font-size: 12px;
  outline: none;
}
.tw-custom-form input:focus { border-color: #5aa0ff; }
.tw-custom-save {
  padding: 7px 16px;
  border: none;
  border-radius: 8px;
  background: linear-gradient(135deg, #38d9a9, #5aa0ff);
  color: #052e22;
  font-size: var(--fs-13);
  font-weight: 700;
  cursor: pointer;
}
.tw-custom-save:hover { filter: brightness(1.1); }
/* 自定义卡右上角的删除按钮 */
.tw-custom-del {
  position: absolute;
  top: 6px;
  right: 6px;
  z-index: 4;
  width: 20px;
  height: 20px;
  border: 1px solid rgba(255, 120, 120, 0.5);
  border-radius: 50%;
  background: rgba(255, 80, 80, 0.2);
  color: #ff9a9a;
  font-size: var(--fs-12);
  line-height: 1;
  cursor: pointer;
}
.tw-custom-del:hover { background: rgba(255, 80, 80, 0.45); color: #fff; }
.tw-card-wrap {
  position: relative;
  perspective: 900px;
  aspect-ratio: 3 / 4;
  cursor: pointer;
  /* 立体悬浮：hover 时整卡抬起 + 阴影加深（激活爆点动画期间由 animation 接管 transform） */
  transition: transform 0.18s ease;
}
.tw-card-wrap:hover { transform: translateY(-5px) scale(1.02); }
.tw-card-wrap:hover .tw-face {
  box-shadow:
    0 18px 38px rgba(0, 0, 0, 0.6),
    0 7px 16px rgba(0, 0, 0, 0.45),
    inset 0 1px 0 rgba(255, 255, 255, 0.1);
}
.tw-card-inner {
  position: relative;
  width: 100%;
  height: 100%;
  transform-style: preserve-3d;
  transition: transform 0.65s cubic-bezier(0.22, 1, 0.36, 1);
}
.tw-card-wrap.is-claimed .tw-card-inner { transform: rotateY(180deg); }

/* ===== ✨ 新发现：卡牌翻转入库 + 霓虹描边（开盲盒快感） ===== */
.tw-card-wrap.is-new { animation: tw-new-in 0.9s cubic-bezier(0.22, 1, 0.36, 1) both; }
@keyframes tw-new-in {
  0%   { transform: rotateY(-96deg) scale(0.82); opacity: 0; filter: brightness(2.2); }
  55%  { opacity: 1; }
  100% { transform: rotateY(0deg) scale(1); opacity: 1; filter: brightness(1); }
}
.tw-card-wrap.is-new .tw-face {
  box-shadow:
    0 0 0 2px rgba(0, 255, 170, 0.6),
    0 0 26px rgba(0, 255, 170, 0.35),
    inset 0 0 18px rgba(0, 255, 170, 0.12);
}

/* ===================== 🎆 领取成功光效 ===================== */
/* 1. 卡片整体：短暂放大 + 微抖 + 亮度脉冲 */
.tw-card-wrap.is-flashing {
  animation: tw-claim-burst 0.82s cubic-bezier(0.22, 1, 0.36, 1);
}
@keyframes tw-claim-burst {
  0%   { transform: scale(1); }
  12%  { transform: scale(1.12) rotate(1.2deg); filter: brightness(1.5) saturate(1.6); }
  24%  { transform: scale(0.97) rotate(-0.8deg); }
  36%  { transform: scale(1.06) rotate(0.4deg); }
  55%  { transform: scale(1); filter: brightness(1.25) saturate(1.3); }
  100% { transform: scale(1); filter: brightness(1) saturate(1); }
}
/* 2. 卡面爆炸式发光：金色光环 + 青蓝光环从中心向外扩散 */
.tw-card-wrap.is-flashing .tw-face {
  animation: tw-claim-ring 0.82s ease-out;
}
@keyframes tw-claim-ring {
  0%   { box-shadow: 0 0 0 0 rgba(255, 220, 120, 0.9), 0 0 0 0 rgba(90, 160, 255, 0.7); }
  30%  { box-shadow: 0 0 0 14px rgba(255, 220, 120, 0.55), 0 0 0 28px rgba(90, 160, 255, 0.35); }
  60%  { box-shadow: 0 0 0 28px rgba(255, 220, 120, 0.12), 0 0 0 52px rgba(90, 160, 255, 0.05); }
  100% { box-shadow: 0 0 0 0 rgba(255, 220, 120, 0), 0 0 0 0 rgba(90, 160, 255, 0); }
}
/* 3. 卡片背面：翻牌瞬间叠加额外金色光晕 */
.tw-card-wrap.is-flashing.is-claimed .tw-back {
  animation: tw-back-glow 0.6s ease-out;
}
@keyframes tw-back-glow {
  0%   { box-shadow: 0 0 0 0 rgba(255, 220, 120, 0.8), 0 0 24px rgba(255, 220, 120, 0.5); }
  50%  { box-shadow: 0 0 0 20px rgba(255, 220, 120, 0.3), 0 0 44px rgba(255, 220, 120, 0.75); }
  100% { box-shadow: 0 0 0 0 rgba(255, 220, 120, 0), 0 8px 24px rgba(0, 0, 0, 0.5); }
}
/* 4. 领取按钮微反馈：点击瞬间缩放 */
.tw-claim-btn:active { transform: scale(0.92) !important; }

/* 「✨ 新发现」角标：霓虹渐变 + 流光扫过 */
.tw-new-badge {
  position: absolute;
  top: 8px;
  left: 8px;
  z-index: 3;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: var(--fs-12);
  font-weight: 700;
  letter-spacing: 0.5px;
  color: #052e22;
  background: linear-gradient(100deg, #00ffaa 0%, #9dffe0 45%, #00ffaa 100%);
  background-size: 200% 100%;
  box-shadow: 0 0 12px rgba(0, 255, 170, 0.6);
  animation: tw-badge-shine 2.2s linear infinite;
}
@keyframes tw-badge-shine {
  0%   { background-position: 0% 50%; }
  100% { background-position: 200% 50%; }
}
.tw-face {
  position: absolute;
  inset: 0;
  border-radius: 14px;
  backface-visibility: hidden;
  -webkit-backface-visibility: hidden;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 14px 12px;
  text-align: center;
  overflow: hidden;
}

/* --- 正面：未领取（灰色 + 立体阴影） --- */
.tw-front {
  border: 1px dashed rgba(140, 150, 170, 0.45);
  background: linear-gradient(160deg, #1b2028 0%, #14181f 100%);
  filter: grayscale(0.55);
  box-shadow:
    0 12px 26px rgba(0, 0, 0, 0.5),
    0 4px 10px rgba(0, 0, 0, 0.38),
    inset 0 1px 0 rgba(255, 255, 255, 0.05);
}
.tw-lock { position: absolute; top: 8px; right: 10px; font-size: 13px; opacity: 0.66; }
/* 核实角标：左上角，颜色随状态变 */
.tw-probe {
  position: absolute;
  top: 8px;
  left: 8px;
  padding: 2px 7px;
  border-radius: 999px;
  font-size: var(--fs-12);
  font-weight: 700;
  line-height: 1.5;
  cursor: help;
}
.tw-probe.ok { background: rgba(88, 214, 141, 0.18); color: #6ee7a8; border: 1px solid rgba(88, 214, 141, 0.45); }
.tw-probe.dead { background: rgba(255, 107, 107, 0.16); color: #ff8f8f; border: 1px solid rgba(255, 107, 107, 0.4); }
.tw-probe.warn { background: rgba(255, 196, 92, 0.16); color: #ffcf6b; border: 1px solid rgba(255, 196, 92, 0.4); }
.tw-probe.bad { background: rgba(150, 160, 180, 0.16); color: #a8b3c6; border: 1px solid rgba(150, 160, 180, 0.35); }
.tw-front-emoji { font-size: 34px; opacity: 0.55; filter: grayscale(1); }
.tw-front-platform {
  margin-top: 8px;
  font-size: 13px;
  font-weight: 700;
  color: #c3ccdb;
  word-break: break-all;
  /* 单行截断：格子再窄也不把平台名挤成竖排堆叠 */
  display: -webkit-box;
  -webkit-line-clamp: 1;
  -webkit-box-orient: vertical;
  overflow: hidden;
  max-width: 100%;
}
/* 额度说明最多两行，超出省略，避免撑破 3:4 卡面 */
.tw-front-quota {
  margin-top: 4px;
  font-size: var(--fs-12);
  color: var(--t2);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  max-width: 100%;
}
.tw-claim-btn {
  margin-top: 14px;
  padding: 6px 16px;
  border: none;
  border-radius: 999px;
  background: linear-gradient(135deg, #5aa0ff, #7a6bff);
  color: #fff;
  font-size: var(--fs-13);
  font-weight: 700;
  cursor: pointer;
  box-shadow: 0 4px 12px rgba(90, 160, 255, 0.35);
  transition: transform 0.12s;
}
.tw-claim-btn:hover { transform: scale(1.06); }

/* --- 背面：已领取（点亮，随等级换肤 · 赛博朋克暗色主题 + 立体阴影） --- */
.tw-back {
  transform: rotateY(180deg);
  border: 1px solid rgba(120, 160, 220, 0.5);
  background: linear-gradient(160deg, #1b2a44 0%, #0e1628 100%);
  color: #dbe7fb;
  box-shadow:
    0 12px 26px rgba(0, 0, 0, 0.55),
    0 4px 10px rgba(0, 0, 0, 0.4),
    inset 0 1px 0 rgba(255, 255, 255, 0.08);
}
.tw-back.lv0 {
  border-color: rgba(120, 160, 220, 0.5);
  /* 白卡也有 subtle 光晕（比蓝卡弱一档，不喧宾夺主）+ 立体投影 */
  box-shadow:
    0 0 14px rgba(140, 180, 230, 0.28),
    0 12px 26px rgba(0, 0, 0, 0.55),
    0 4px 10px rgba(0, 0, 0, 0.4),
    inset 0 1px 0 rgba(255, 255, 255, 0.08);
}
.tw-back.lv1 {
  border-color: rgba(90, 160, 255, 0.7);
  background: linear-gradient(160deg, #172544 0%, #0d1a33 100%);
  box-shadow:
    0 0 24px rgba(90, 160, 255, 0.45),
    0 12px 26px rgba(0, 0, 0, 0.55),
    0 4px 10px rgba(0, 0, 0, 0.4),
    inset 0 1px 0 rgba(255, 255, 255, 0.08);
}
.tw-back.lv2 {
  border-color: rgba(240, 190, 90, 0.75);
  background: linear-gradient(160deg, #2a2010 0%, #1a150a 100%);
  box-shadow:
    0 0 28px rgba(240, 190, 90, 0.45),
    0 12px 26px rgba(0, 0, 0, 0.55),
    0 4px 10px rgba(0, 0, 0, 0.4),
    inset 0 1px 0 rgba(255, 255, 255, 0.08);
}
.tw-back.lv3 {
  border-color: rgba(190, 120, 255, 0.8);
  background: linear-gradient(160deg, #281638 0%, #1a0e28 100%);
  box-shadow:
    0 0 36px rgba(190, 120, 255, 0.55),
    0 12px 26px rgba(0, 0, 0, 0.55),
    0 4px 10px rgba(0, 0, 0, 0.4),
    inset 0 1px 0 rgba(255, 255, 255, 0.08);
  /* 闪卡呼吸辉光：光晕周期涨落，卡牌像在「呼吸」 */
  animation: tw-card-breathe 3.2s ease-in-out infinite;
}
@keyframes tw-card-breathe {
  0%, 100% {
    box-shadow:
      0 0 30px rgba(190, 120, 255, 0.45),
      0 12px 26px rgba(0, 0, 0, 0.55),
      0 4px 10px rgba(0, 0, 0, 0.4),
      inset 0 1px 0 rgba(255, 255, 255, 0.08);
  }
  50% {
    box-shadow:
      0 0 46px rgba(190, 120, 255, 0.7),
      0 12px 26px rgba(0, 0, 0, 0.55),
      0 4px 10px rgba(0, 0, 0, 0.4),
      inset 0 1px 0 rgba(255, 255, 255, 0.08);
  }
}
/* 🌈 七彩流光：水平彩虹光带左右往返扫描（白卡最弱、闪卡最强 + 双光交错），逐级增强。 */
.tw-shine {
  position: absolute;
  inset: -50%;
  background: linear-gradient(
    90deg,
    transparent 30%,
    rgba(255, 90, 90, 0.5) 38%,
    rgba(255, 180, 60, 0.5) 44%,
    rgba(255, 240, 100, 0.5) 50%,
    rgba(90, 220, 130, 0.5) 56%,
    rgba(80, 170, 255, 0.5) 62%,
    rgba(170, 100, 255, 0.5) 68%,
    transparent 76%
  );
  transform: translateX(-120%);
  animation: tw-shine-sweep 2.6s ease-in-out infinite;
  pointer-events: none;
  /* 白卡基准：最弱的扫光 */
  opacity: 0.22;
}
/* 蓝卡：扫光略强 */
.tw-back.lv1 .tw-shine { opacity: 0.42; animation-duration: 2.4s; }
/* 金卡：扫光明显 */
.tw-back.lv2 .tw-shine { opacity: 0.6; animation-duration: 2.2s; }
/* 闪卡：最强扫光 + 双光交错（第二道相位错开，七彩更密） */
.tw-back.lv3 .tw-shine { opacity: 0.95; animation-duration: 1.9s; }
.tw-shine-2 {
  opacity: 0.5;
  animation-delay: 0.9s;
  animation-direction: reverse;
  background: linear-gradient(
    90deg,
    transparent 32%,
    rgba(170, 100, 255, 0.45) 40%,
    rgba(80, 170, 255, 0.45) 46%,
    rgba(90, 220, 130, 0.45) 52%,
    rgba(255, 240, 100, 0.45) 58%,
    rgba(255, 180, 60, 0.45) 64%,
    rgba(255, 90, 90, 0.45) 70%,
    transparent 78%
  );
}
/* 左右往返扫描：左 → 右 → 左，一个周期扫两遍 */
@keyframes tw-shine-sweep {
  0% { transform: translateX(-120%); }
  50% { transform: translateX(120%); }
  100% { transform: translateX(-120%); }
}
/* 激活（领取成功）瞬间：七彩扫光提速拉满，配合爆点动画一起炸 */
.tw-card-wrap.is-flashing .tw-shine { opacity: 1; animation-duration: 0.9s; }
.tw-back-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  width: 100%;
  padding: 0 2px;
}
.tw-back-emoji { font-size: 30px; }
.tw-back-tier {
  font-size: var(--fs-12);
  font-weight: 800;
  padding: 2px 8px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.12);
  color: #dbe7fb;
}
.tw-back.lv1 .tw-back-tier { background: rgba(90, 160, 255, 0.3); color: #cfe3ff; }
.tw-back.lv2 .tw-back-tier { background: rgba(240, 190, 90, 0.25); color: #ffe4a3; }
.tw-back.lv3 .tw-back-tier { background: linear-gradient(135deg, #be78ff, #ff6bd6); color: #fff; }
.tw-back-platform {
  margin-top: 10px;
  font-size: 13px;
  font-weight: 800;
  color: #fff;
  word-break: break-all;
}
.tw-back-quota { margin-top: 4px; font-size: var(--fs-12); color: #aebbd0; }
.tw-back-foot { margin-top: 12px; font-size: var(--fs-12); color: #7d89a0; }
/* hover 提亮 + 微饱和：不动 box-shadow（避免覆盖闪卡呼吸动画），只增强面感 */
.tw-card-wrap:hover .tw-back { filter: brightness(1.07) saturate(1.12); }
.tw-card-wrap:hover .tw-shine { animation-duration: 1.3s; }

/* ===================== 详情弹窗 ===================== */
.tw-mask {
  position: fixed;
  inset: 0;
  z-index: 2200;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(6, 8, 12, 0.62);
  backdrop-filter: blur(3px);
}
.tw-detail {
  position: relative;
  width: min(460px, calc(92vw / var(--ui-scale, 1)));
  max-height: calc(86vh / var(--ui-scale, 1));
  overflow-y: auto;
  padding: 22px 24px 18px;
  border-radius: 18px;
  background: linear-gradient(160deg, #1c2330 0%, #151a24 100%);
  border: 1px solid rgba(120, 140, 180, 0.35);
  box-shadow: 0 24px 60px rgba(0, 0, 0, 0.6);
  color: var(--t1);
}
.tw-detail.lv1 { border-color: rgba(90, 160, 255, 0.6); }
.tw-detail.lv2 { border-color: rgba(240, 190, 90, 0.65); }
.tw-detail.lv3 { border-color: rgba(190, 120, 255, 0.7); }
.tw-detail-close {
  position: absolute;
  top: 12px;
  right: 14px;
  width: 26px;
  height: 26px;
  border: none;
  border-radius: 50%;
  background: rgba(255, 255, 255, 0.08);
  color: #aebbd0;
  cursor: pointer;
  font-size: 13px;
}
.tw-detail-close:hover { background: rgba(255, 255, 255, 0.16); color: #fff; }
.tw-detail-head { display: flex; align-items: center; gap: 14px; }
.tw-detail-emoji { font-size: 44px; }
.tw-detail-platform { font-size: 19px; font-weight: 800; color: #fff; }
.tw-detail-tier { margin-top: 3px; font-size: 12px; color: #9aa6bb; }
.tw-detail-quota {
  margin-top: 16px;
  font-size: 17px;
  font-weight: 800;
  color: #ffcf6b;
}
.tw-detail-desc { margin: 10px 0 12px; font-size: 13px; line-height: 1.75; color: #c3ccdb; }
.tw-detail-meta { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.tw-import {
  margin-top: 14px; padding: 12px; border: 1px dashed rgba(56, 189, 248, 0.45);
  border-radius: 10px; background: rgba(14, 165, 233, 0.08);
  display: flex; flex-direction: column; gap: 8px;
}
.tw-import-title { font-size: var(--fs-13); font-weight: 600; color: #7dd3fc; }
.tw-import-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.tw-import-row label { width: 52px; font-size: 12px; color: var(--t2); flex: none; }
.tw-import-row input {
  flex: 1; min-width: 140px; padding: 7px 10px; border-radius: 6px;
  border: 1px solid rgba(255, 255, 255, 0.12);
  background: rgba(0, 0, 0, 0.25); color: var(--t1); font-size: var(--fs-13);
}
.tw-import-row input:focus { outline: none; border-color: #38bdf8; }
.tw-import-meta { font-size: var(--fs-12); color: var(--t3); word-break: break-all; }
.tw-link { background: none; border: none; color: #7dd3fc; cursor: pointer; font-size: 12px; padding: 0; }
.tw-meta-item { font-size: 12px; color: #9aa6bb; }
.tw-tag {
  font-size: var(--fs-12);
  padding: 2px 9px;
  border-radius: 999px;
  background: rgba(90, 160, 255, 0.14);
  color: #9fc4ff;
  border: 1px solid rgba(90, 160, 255, 0.3);
}
.tw-detail-actions { margin-top: 18px; display: flex; flex-direction: column; gap: 10px; }
/* 核实结果条 */
.tw-verify {
  margin-top: 12px;
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 8px;
  padding: 9px 12px;
  border-radius: 10px;
  font-size: 12px;
  border: 1px solid rgba(150, 170, 200, 0.3);
  background: rgba(255, 255, 255, 0.04);
}
.tw-verify.ok { border-color: rgba(88, 214, 141, 0.45); background: rgba(88, 214, 141, 0.1); }
.tw-verify.dead { border-color: rgba(255, 107, 107, 0.45); background: rgba(255, 107, 107, 0.1); }
.tw-verify.warn { border-color: rgba(255, 196, 92, 0.45); background: rgba(255, 196, 92, 0.1); }
.tw-verify.ok b { color: #6ee7a8; }
.tw-verify.dead b { color: #ff8f8f; }
.tw-verify.warn b { color: #ffcf6b; }
.tw-verify-detail { color: #9aa6bb; font-size: var(--fs-12); }
/* 代领指引 */
.tw-guide {
  margin-top: 14px;
  padding: 12px 14px 10px;
  border-radius: 12px;
  border: 1px dashed rgba(150, 170, 200, 0.35);
  background: rgba(90, 160, 255, 0.06);
}
.tw-guide-title { font-size: var(--fs-13); font-weight: 700; color: #9fc4ff; }
.tw-guide ol { margin: 8px 0 0; padding-left: 20px; }
.tw-guide li { font-size: var(--fs-13); line-height: 1.8; color: #c3ccdb; }
.tw-guide li::marker { color: #5aa0ff; font-weight: 700; }
.tw-btn-primary,
.tw-btn-go,
.tw-btn-plain {
  padding: 11px 16px;
  border: none;
  border-radius: 10px;
  font-size: 14px;
  font-weight: 700;
  cursor: pointer;
  transition: transform 0.12s, background 0.15s;
}
.tw-btn-primary {
  background: linear-gradient(135deg, #5aa0ff, #7a6bff);
  color: #fff;
  box-shadow: 0 6px 16px rgba(90, 160, 255, 0.35);
}
.tw-btn-go {
  background: rgba(255, 255, 255, 0.08);
  color: #dbe3f0;
  border: 1px solid rgba(150, 170, 200, 0.35);
}
.tw-btn-plain {
  padding: 8px 14px;
  font-size: var(--fs-13);
  font-weight: 600;
  background: transparent;
  color: var(--t2);
  border: 1px dashed rgba(150, 170, 200, 0.3);
}
.tw-btn-primary:hover,
.tw-btn-go:hover,
.tw-btn-plain:hover { transform: translateY(-1px); }
.tw-btn-go:hover { background: rgba(255, 255, 255, 0.14); }
.tw-btn-plain:hover { color: #c3ccdb; border-color: rgba(150, 170, 200, 0.55); }
.tw-detail-note { margin: 14px 0 0; font-size: var(--fs-12); line-height: 1.6; color: #77839a; }

/* ===================== 窄屏自适应 ===================== */
@media (max-width: 640px) {
  .tw-hero { flex-wrap: wrap; gap: 14px; }
  .tw-grid { grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); }
}
</style>
