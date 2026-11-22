<!-- 🚀 V9.0 极客白嫖控制台
     数据源：Pinia `useCruiseStore` → 5s 轮询 `cruise_status`。
     三大指标：今日搜寻新池 X / 自动领取 ¥Y / 健康节点 Z；
     实时事件流：冷却 / 切换 / 搜寻 / 领取 / 全灭，让「API 永远不欠费」肉眼可见。
     注意：402/429/5xx 已在 Rust 侧被巡航调度吞掉并自动切节点，这里只展示不抛错。 -->
<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { storeToRefs } from "pinia";
import { useCruiseStore } from "../../stores/cruise";
import { api, type CruiseEventDto, type WelfareCampaignDto } from "../../api/invoke";

const store = useCruiseStore();
const {
  online,
  healthy,
  degraded,
  total,
  discovered,
  discoveredTotal,
  secondsSinceScan,
  scanAllowed,
  events,
  stats,
  scanning,
  probing,
  claiming,
  lastError,
  lastHint,
} = storeToRefs(store);

/** 机制 #2：领取目标来自后端 welfare_load 的真实活动清单（不在前端硬编码 URL）。 */
const campaigns = ref<WelfareCampaignDto[]>([]);
const claimTarget = ref("");
const claimMessage = ref("");

async function loadCampaigns() {
  try {
    const r = await api.welfareLoad();
    campaigns.value = (r.campaigns ?? []).filter((c) => c.claimUrl);
    if (!claimTarget.value && campaigns.value.length) {
      claimTarget.value = campaigns.value[0].id;
    }
  } catch {
    // 福利后端未就绪时不影响巡航控制台主体
  }
}

async function autoClaim() {
  const c = campaigns.value.find((x) => x.id === claimTarget.value);
  if (!c) {
    claimMessage.value = "暂无可领取的活动";
    return;
  }
  claimMessage.value = `正在打开「${c.platform}」领取页并注入点击脚本…`;
  const r = await store.claim(c.claimUrl, c.id);
  claimMessage.value = r?.ok
    ? r.imported
      ? `领取成功，已自动合成 API 配置（${r.imported}）`
      : "已注入领取脚本，2 秒后结果回传事件流"
    : r?.hint || r?.error || "领取失败";
}

const recent = computed(() => events.value.slice(0, 14));
const cooled = computed(() => events.value.filter((e) => e.kind === "cooled").slice(0, 8));
const poolsFound = computed(() => stats.value?.pools_found ?? 0);
const poolsVerified = computed(() => stats.value?.pools_verified ?? 0);
const quotaYuan = computed(() => (stats.value?.quota_claimed_yuan ?? 0).toFixed(1));
const switchovers = computed(() => stats.value?.switchovers ?? 0);
const healthPct = computed(() => (total.value ? Math.round((healthy.value / total.value) * 100) : 0));
const todayLabel = computed(() => stats.value?.date || "今日");

function fmtClock(ts: number): string {
  if (!ts) return "--:--:--";
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
function rel(ts: number): string {
  const s = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (s < 60) return `${s}s 前`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m 前`;
  return `${Math.floor(m / 60)}h 前`;
}
function scanAgeLabel(secs: number): string {
  if (!secs) return "尚未扫描";
  if (secs < 60) return `${secs}s 前`;
  const m = Math.floor(secs / 60);
  if (m < 60) return `${m} 分钟前`;
  return `${(m / 60).toFixed(1)} 小时前`;
}
interface ToneMeta {
  tone: string;
  label: string;
  icon: string;
}
function kindMeta(kind: string): ToneMeta {
  switch (kind) {
    case "cooled":
      return { tone: "red", label: "节点冷却", icon: "❄" };
    case "exhausted":
      return { tone: "red", label: "池全灭", icon: "⚠" };
    case "switched":
      return { tone: "amber", label: "自动切换", icon: "↻" };
    case "found":
      return { tone: "cyan", label: "发现新池", icon: "◎" };
    case "verified":
      return { tone: "green", label: "探活通过", icon: "✓" };
    case "claimed":
      return { tone: "green", label: "领取成功", icon: "¥" };
    case "probed":
      return { tone: "cyan", label: "复探恢复", icon: "↺" };
    default:
      return { tone: "dim", label: kind, icon: "·" };
  }
}
function eventTitle(e: CruiseEventDto): string {
  const m = kindMeta(e.kind);
  return e.node ? `${m.label} · ${e.node}` : m.label;
}

onMounted(() => {
  store.startPolling();
  void loadCampaigns();
});
onBeforeUnmount(() => store.stopPolling());
</script>

<template>
  <div class="cruise">
    <div class="cruise-head">
      <div class="cruise-title">
        <span class="cruise-ico">🚀</span>
        <b>极客白嫖控制台</b>
        <span class="cruise-sub">全网雷达自动找池 · 402/429 自动冷却切换 · 免费算力永不欠费</span>
        <span class="cruise-today">{{ todayLabel }}</span>
      </div>
      <div class="cruise-actions">
        <span class="cruise-pill" :class="online ? 'on' : 'off'">
          <i class="dot" />{{ online ? "引擎在线" : "引擎离线" }}
        </span>
        <span class="cruise-scan-age">上次扫描：{{ scanAgeLabel(secondsSinceScan) }}</span>
        <button class="cruise-btn primary" :disabled="scanning || !scanAllowed" @click="store.scanNow(false)">
          {{ scanning ? "扫描中…" : "立即扫描全网池子" }}
        </button>
        <button class="cruise-btn" :disabled="scanning" @click="store.scanNow(true)" title="绕过 5 分钟节流">
          强制扫描
        </button>
      </div>
    </div>

    <div v-if="lastError" class="cruise-err">{{ lastError }}</div>

    <div class="cruise-stats">
      <div class="stat-card found">
        <div class="stat-num">{{ poolsFound }}</div>
        <div class="stat-label">今日搜寻新池</div>
        <div class="stat-sub">探活通过 {{ poolsVerified }} · 入池 {{ discovered }}/{{ discoveredTotal }}</div>
      </div>
      <div class="stat-card claimed">
        <div class="stat-num">¥{{ quotaYuan }}</div>
        <div class="stat-label">自动领取额度</div>
        <div class="stat-sub">成功 {{ stats?.claims_succeeded ?? 0 }} / 尝试 {{ stats?.claims_attempted ?? 0 }}</div>
      </div>
      <div class="stat-card healthy">
        <div class="stat-num">{{ healthy }}<small>/ {{ total }}</small></div>
        <div class="stat-label">健康节点</div>
        <div class="stat-sub">冷却中 {{ degraded }} · 今日自动切换 {{ switchovers }} 次</div>
        <div class="stat-bar"><i :style="{ width: `${healthPct}%` }"></i></div>
      </div>
    </div>

    <!-- 机制 #2：自动领取福利。复用网页 AI Webview 静默点击，不新开浏览器；
         领取页若露出 BaseURL/Key，后端探活通过后自动合成 API 配置。 -->
    <div class="cruise-claim">
      <div class="claim-label">
        🤖 自动领取福利
        <span>由主脑在网页 AI 窗口静默点击「领取」，领完自动合成 API 配置</span>
      </div>
      <select v-model="claimTarget" class="claim-select" :disabled="claiming || !campaigns.length">
        <option v-if="!campaigns.length" value="">暂无可领取活动</option>
        <option v-for="c in campaigns" :key="c.id" :value="c.id">
          {{ c.emoji }} {{ c.platform }} · {{ c.quota }}
        </option>
      </select>
      <button class="cruise-btn primary" :disabled="claiming || !claimTarget" @click="autoClaim">
        {{ claiming ? "领取中…" : "一键自动领取" }}
      </button>
      <span v-if="claimMessage || lastHint" class="claim-msg">{{ claimMessage || lastHint }}</span>
    </div>

    <div class="cruise-grid">
      <section class="cruise-feed">
        <header>
          <h3>实时事件流</h3>
          <span class="feed-sub">最近 14 条 · 5s 刷新</span>
        </header>
        <ul v-if="recent.length" class="feed-list">
          <li v-for="e in recent" :key="`${e.ts}-${e.kind}-${e.node}`" class="feed-item" :data-tone="kindMeta(e.kind).tone">
            <span class="feed-ico">{{ kindMeta(e.kind).icon }}</span>
            <div class="feed-body">
              <div class="feed-title">{{ eventTitle(e) }}</div>
              <div class="feed-detail">{{ e.detail }}</div>
            </div>
            <span class="feed-time" :title="fmtClock(e.ts)">{{ rel(e.ts) }}</span>
          </li>
        </ul>
        <div v-else class="feed-empty">暂无事件 — 引擎启动后，冷却 / 切换 / 寻池 / 领取都会记录在这里。</div>
      </section>

      <section class="cruise-cooled">
        <header>
          <h3>冷却节点</h3>
          <button class="cruise-btn mini" :disabled="probing || !cooled.length" @click="store.probeAll()">
            {{ probing ? "复探中…" : "一键复探" }}
          </button>
        </header>
        <ul v-if="cooled.length" class="cooled-list">
          <li v-for="e in cooled" :key="`c-${e.ts}-${e.node}`" class="cooled-row">
            <span class="cooled-ico">❄</span>
            <div class="cooled-body">
              <div class="cooled-node">{{ e.node || "未知节点" }}</div>
              <div class="cooled-detail">{{ e.detail }}</div>
            </div>
            <button class="cruise-btn mini" :disabled="probing" @click="store.probeNode(e.node)">探活</button>
          </li>
        </ul>
        <div v-else class="cooled-empty">当前没有冷却节点，免费池全部健康。</div>
      </section>
    </div>

    <p class="cruise-foot">
      安全说明：402（欠费）/ 429（限流）/ 5xx 错误不会抛到前端，巡航调度会自动冷却坏节点并切到下一个健康节点。
      发现的 Key 经系统保险箱加密存储（<code>disc-*</code>），控制台绝不显示明文。
    </p>
  </div>
</template>

<style scoped>
.cruise {
  padding: 14px 18px 20px;
  color: #d7e3f4;
  font-family: "JetBrains Mono", "Fira Code", ui-monospace, Consolas, monospace;
}
.cruise-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 14px;
}
.cruise-title {
  display: flex;
  align-items: baseline;
  gap: 8px;
  flex-wrap: wrap;
}
.cruise-ico { font-size: 20px; }
.cruise-title b { font-size: 17px; color: #eaf2ff; }
.cruise-sub { font-size: 11.5px; color: #7e93b5; }
.cruise-today {
  padding: 2px 7px; border-radius: 4px; font-size: 10px; font-weight: 600;
  color: #7dd3fc; background: rgba(56, 189, 248, 0.1);
  border: 1px solid rgba(56, 189, 248, 0.25);
  font-variant-numeric: tabular-nums;
}
.cruise-actions { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.cruise-pill {
  display: inline-flex; align-items: center; gap: 6px;
  font-size: 11px; padding: 3px 9px; border-radius: 999px;
  border: 1px solid #2a3a55; background: #0f1a2c;
}
.cruise-pill .dot { width: 7px; height: 7px; border-radius: 50%; display: inline-block; }
.cruise-pill.on .dot { background: #3ddc84; box-shadow: 0 0 6px #3ddc84; }
.cruise-pill.off .dot { background: #ff5c7a; }
.cruise-pill.on { color: #7ef0b0; border-color: #1f6b44; }
.cruise-pill.off { color: #ff8fa3; border-color: #6b2740; }
.cruise-scan-age { font-size: 11px; color: #6f86a8; }
.cruise-btn {
  font-family: inherit; font-size: 12px; cursor: pointer;
  padding: 6px 12px; border-radius: 6px;
  border: 1px solid #2c3e5e; background: #15233d; color: #cfe0f7;
  transition: all .15s ease;
}
.cruise-btn:hover:not(:disabled) { border-color: #3a6fb0; background: #1b2e52; }
.cruise-btn:disabled { opacity: .45; cursor: not-allowed; }
.cruise-btn.primary { background: #1c3a6e; border-color: #2f63b5; color: #dbeafe; }
.cruise-btn.primary:hover:not(:disabled) { background: #234a8c; box-shadow: 0 0 10px #2f63b555; }
.cruise-btn.mini { padding: 3px 9px; font-size: 11px; }

.cruise-err {
  margin: 0 0 12px; padding: 8px 12px; border-radius: 6px;
  background: #3a1522; border: 1px solid #6b2740; color: #ffb3c1; font-size: 12px;
}

.cruise-claim {
  display: flex; align-items: center; gap: 10px; flex-wrap: wrap;
  margin: 0 0 14px; padding: 10px 14px; border-radius: 8px;
  border: 1px solid #243352; background: #0d1728;
}
.claim-label { display: flex; flex-direction: column; gap: 2px; font-size: 12px; color: #cfe0f7; }
.claim-label span { font-size: 10.5px; color: #6f86a8; }
.claim-select {
  font-family: inherit; font-size: 11.5px; padding: 5px 8px; border-radius: 6px;
  border: 1px solid #2c3e5e; background: #101b30; color: #cfe0f7; max-width: 300px;
}
.claim-msg { font-size: 10.5px; color: #7dd3fc; }

.cruise-stats {
  display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px;
  margin-bottom: 14px;
}
.stat-card {
  border: 1px solid #243352; border-radius: 10px; padding: 14px 16px;
  background: linear-gradient(160deg, #0f1a2e, #0b1322);
  position: relative; overflow: hidden;
}
.stat-card::before {
  content: ""; position: absolute; left: 0; top: 0; bottom: 0; width: 3px;
}
.stat-card.found::before { background: #38bdf8; box-shadow: 0 0 8px #38bdf8; }
.stat-card.claimed::before { background: #3ddc84; box-shadow: 0 0 8px #3ddc84; }
.stat-card.healthy::before { background: #fbbf24; box-shadow: 0 0 8px #fbbf24; }
.stat-num { font-size: 30px; font-weight: 700; line-height: 1.1; }
.stat-card.found .stat-num { color: #7dd3fc; }
.stat-card.claimed .stat-num { color: #86efac; }
.stat-card.healthy .stat-num { color: #fcd34d; }
.stat-num small { font-size: 15px; color: #6f86a8; font-weight: 500; }
.stat-label { font-size: 12px; color: #9fb3d1; margin-top: 4px; }
.stat-sub { font-size: 10.5px; color: #5f7597; margin-top: 4px; }
.stat-bar {
  margin-top: 8px; height: 4px; border-radius: 99px; overflow: hidden;
  background: #16233a;
}
.stat-bar i {
  display: block; height: 100%; border-radius: inherit;
  background: linear-gradient(90deg, #fbbf24, #3ddc84);
  transition: width 0.4s ease;
}

.cruise-grid {
  display: grid; grid-template-columns: 1.6fr 1fr; gap: 12px;
}
.cruise-feed, .cruise-cooled {
  border: 1px solid #243352; border-radius: 10px;
  background: #0c1424; padding: 12px 14px; min-height: 220px;
}
.cruise-feed header, .cruise-cooled header {
  display: flex; align-items: center; justify-content: space-between;
  margin-bottom: 10px;
}
.cruise-feed h3, .cruise-cooled h3 {
  margin: 0; font-size: 13px; color: #cfe0f7; font-weight: 600;
}
.feed-sub { font-size: 10.5px; color: #5f7597; }
.feed-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; }
.feed-item {
  display: flex; align-items: flex-start; gap: 8px;
  padding: 7px 9px; border-radius: 6px; background: #101b30; border: 1px solid #1c2942;
}
.feed-ico { width: 18px; text-align: center; font-size: 13px; }
.feed-body { flex: 1; min-width: 0; }
.feed-title { font-size: 11.5px; color: #cfe0f7; }
.feed-detail { font-size: 10.5px; color: #7e93b5; margin-top: 2px; word-break: break-all; }
.feed-time { font-size: 10px; color: #5f7597; white-space: nowrap; }
.feed-item[data-tone="red"] { border-left: 2px solid #ff5c7a; }
.feed-item[data-tone="red"] .feed-ico { color: #ff8fa3; }
.feed-item[data-tone="amber"] { border-left: 2px solid #fbbf24; }
.feed-item[data-tone="amber"] .feed-ico { color: #fcd34d; }
.feed-item[data-tone="green"] { border-left: 2px solid #3ddc84; }
.feed-item[data-tone="green"] .feed-ico { color: #86efac; }
.feed-item[data-tone="cyan"] { border-left: 2px solid #38bdf8; }
.feed-item[data-tone="cyan"] .feed-ico { color: #7dd3fc; }
.feed-item[data-tone="dim"] { border-left: 2px solid #3a4a6b; }
.feed-empty, .cooled-empty { font-size: 11.5px; color: #5f7597; padding: 18px 4px; text-align: center; }

.cooled-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; }
.cooled-row {
  display: flex; align-items: center; gap: 8px;
  padding: 8px 9px; border-radius: 6px; background: #1a1024;
  border: 1px solid #3a1f3a; border-left: 2px solid #ff5c7a;
}
.cooled-ico { color: #ff8fa3; font-size: 13px; }
.cooled-body { flex: 1; min-width: 0; }
.cooled-node { font-size: 11.5px; color: #ffd0da; }
.cooled-detail { font-size: 10px; color: #a87890; margin-top: 2px; word-break: break-all; }

.cruise-foot {
  margin: 14px 0 0; font-size: 10.5px; color: #4f6585; line-height: 1.6;
}
.cruise-foot code { background: #101b30; padding: 1px 5px; border-radius: 3px; color: #8aa0c2; }

@media (max-width: 720px) {
  .cruise-stats { grid-template-columns: 1fr; }
  .cruise-grid { grid-template-columns: 1fr; }
}
</style>
