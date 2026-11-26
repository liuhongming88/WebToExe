<script setup lang="ts">
// 模型战绩面板：读取 %APPDATA%/WebToExeLhm/model_stats.json，展示自动路由使用的评分依据。
import { computed, onMounted, onUnmounted, ref } from "vue";
import { api, errMsg, type ModelStat, type WebSiteInfo } from "../api/invoke";

const stats = ref<Record<string, ModelStat>>({});
const sites = ref<WebSiteInfo[]>([]);
const loading = ref(false);
const resetting = ref(false);
const msg = ref("");

/** 无样本时与后端保持一致：胜率 0.5、延迟得分 0.5 */
function winRate(s: ModelStat): number {
  const total = s.compile_success_count + s.compile_fail_count;
  return total === 0 ? 0.5 : s.compile_success_count / total;
}

function latencyScore(s: ModelStat): number {
  return s.latency_samples === 0 ? 0.5 : 1 - Math.min(Math.max(s.avg_latency_ms, 0), 5000) / 5000;
}

function rating(s: ModelStat): number {
  return winRate(s) * 0.7 + latencyScore(s) * 0.3;
}

function hasSamples(s: ModelStat): boolean {
  return s.compile_success_count + s.compile_fail_count > 0;
}

function nameOf(id: string): string {
  return sites.value.find((x) => x.id === id)?.name ?? id;
}

const rows = computed(() =>
  Object.entries(stats.value)
    .map(([id, s]) => ({
      id,
      name: nameOf(id),
      winRate: winRate(s),
      hasSamples: hasSamples(s),
      latencyMs: s.latency_samples > 0 ? s.avg_latency_ms : null,
      rating: rating(s),
      score: s.score,
      samples: s.latency_samples,
    }))
    .sort((a, b) => b.rating - a.rating || b.score - a.score),
);

const empty = computed(() => rows.value.length === 0);

function pct(v: number): string {
  return `${(v * 100).toFixed(1)}%`;
}

function latencyText(ms: number | null): string {
  if (ms === null) return "—";
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${Math.round(ms)}ms`;
}

function barWidth(v: number): string {
  return `${Math.max(0, Math.min(100, v * 100))}%`;
}

async function load() {
  loading.value = true;
  msg.value = "";
  try {
    const [s, w] = await Promise.all([api.getModelStats(), api.getWebSites()]);
    stats.value = s.models ?? {};
    sites.value = w.sites ?? [];
  } catch (e) {
    msg.value = errMsg(e);
  } finally {
    loading.value = false;
  }
}

async function reset() {
  if (!window.confirm("确定清空全部模型战绩？自动路由将重新从 DeepSeek → Kimi 冷启动评估。")) return;
  resetting.value = true;
  msg.value = "";
  try {
    await api.resetModelStats();
    await load();
    msg.value = "已清空战绩数据";
  } catch (e) {
    msg.value = errMsg(e);
  } finally {
    resetting.value = false;
  }
}

/** 「⋯ 更多」弹窗：清空战绩属于低频破坏性操作，收进菜单避免误点 */
const moreOpen = ref(false);
function runMenu(fn: () => void | Promise<void>) {
  moreOpen.value = false;
  void fn();
}
function onDocClick() {
  if (moreOpen.value) moreOpen.value = false;
}

onMounted(() => {
  document.addEventListener("click", onDocClick);
  void load();
});

onUnmounted(() => document.removeEventListener("click", onDocClick));
</script>

<template>
  <div class="card">
    <div class="head">
      <span class="name">模型战绩（自动路由依据）</span>
      <div class="actions">
        <button class="btn" :disabled="loading" @click="load">{{ loading ? "刷新中…" : "🔄 刷新" }}</button>
        <span class="more-wrap">
          <button
            class="btn more"
            :class="{ open: moreOpen }"
            :aria-expanded="moreOpen"
            aria-haspopup="menu"
            title="更多操作"
            @click.stop="moreOpen = !moreOpen"
          >
            ⋯
          </button>
          <div v-if="moreOpen" class="menu" role="menu" @click.stop>
            <button
              class="menu-item danger"
              role="menuitem"
              :disabled="resetting || empty"
              title="清空全部模型战绩，自动路由将重新冷启动评估"
              @click="runMenu(reset)"
            >
              {{ resetting ? "🗑 清空中…" : "🗑 清空战绩数据" }}
            </button>
          </div>
        </span>
      </div>
    </div>

    <p class="note">
      综合得分 = 编译成功率 × 0.7 + 首字延迟得分 × 0.3；无样本时按中性值 50 分参与冷启动排序。
      数据保存在 <code>%APPDATA%/WebToExeLhm/model_stats.json</code>。
    </p>

    <div v-if="empty" class="empty">暂无战绩数据：完成一轮「生成 → 编译 → 探针」后会自动记录。</div>
    <div v-else class="table">
      <div class="row header">
        <span class="col name">模型</span>
        <span class="col wide">编译成功率</span>
        <span class="col">平均首字延迟</span>
        <span class="col">综合得分</span>
        <span class="col">累计分</span>
      </div>
      <div v-for="r in rows" :key="r.id" class="row">
        <span class="col name">
          {{ r.name }}
          <small v-if="r.samples">（{{ r.samples }} 次）</small>
        </span>
        <span class="col wide">
          <span class="bar"><i :style="{ width: barWidth(r.winRate) }" /></span>
          <span class="num">{{ r.hasSamples ? pct(r.winRate) : "暂无" }}</span>
        </span>
        <span class="col">{{ latencyText(r.latencyMs) }}</span>
        <span class="col score">{{ (r.rating * 100).toFixed(1) }}</span>
        <span class="col" :class="{ neg: r.score < 0 }">{{ r.score >= 0 ? "+" : "" }}{{ r.score }}</span>
      </div>
    </div>

    <p v-if="msg" class="msg">{{ msg }}</p>
  </div>
</template>

<style scoped>
.card { background: var(--bg-panel); border: 1px solid var(--border-color); border-radius: 10px; padding: 16px; }
.head { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 8px; }
.name { font-size: 14px; font-weight: 600; }
.actions { display: flex; align-items: center; gap: 8px; flex-shrink: 0; }
/* 「⋯」更多操作：低频/破坏性操作收进弹窗 */
.more-wrap { position: relative; display: inline-flex; flex-shrink: 0; }
.btn.more { font-size: 15px; line-height: 1; padding: 4px 11px; letter-spacing: 1px; }
.btn.more.open { border-color: var(--accent); color: #fff; }
.menu {
  position: absolute; top: calc(100% + 5px); right: 0; z-index: 30;
  min-width: 168px; display: flex; flex-direction: column; gap: 1px; padding: 4px;
  background: var(--bg-elevated); border: 1px solid var(--border-color); border-radius: 6px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
}
.menu-item {
  text-align: left; white-space: nowrap; font-size: var(--fs-13); padding: 8px 10px;
  border: none; border-radius: 4px; background: transparent; color: var(--text-main); cursor: pointer;
}
.menu-item.danger { color: #ff9aa5; }
.menu-item:hover:not(:disabled) { background: var(--bg-panel); color: #fff; }
.menu-item:disabled { opacity: 0.5; cursor: not-allowed; }
.btn {
  padding: 7px 14px; border-radius: 5px; font-size: 13px; cursor: pointer;
  border: 1px solid var(--border-color); background: var(--bg-panel); color: var(--text-main);
}
.btn:hover:not(:disabled) { border-color: var(--accent); color: #fff; }
.btn.danger { border-color: #7a2430; color: #ff9aa5; }
.btn.danger:hover:not(:disabled) { background: #7a2430; color: #fff; }
.btn:disabled { opacity: 0.5; cursor: not-allowed; }
.note { font-size: 12px; color: var(--text-muted); line-height: 1.6; margin: 0 0 12px; }
.note code { color: var(--accent); }
.empty { font-size: 12px; color: var(--text-muted); padding: 14px 0; }
.table { display: flex; flex-direction: column; }
.row {
  display: flex; align-items: center; gap: 10px; padding: 8px 4px;
  border-bottom: 1px solid var(--border-color); font-size: 12px;
}
.row.header { color: var(--text-muted); font-size: var(--fs-12); padding-top: 0; }
.row:last-child { border-bottom: none; }
.col { flex: 0 0 96px; min-width: 0; }
.col.name { flex: 1 1 auto; font-weight: 600; }
.col.name small { font-weight: 400; color: var(--text-muted); }
.col.wide { flex: 0 0 170px; display: flex; align-items: center; gap: 8px; }
.bar { flex: 1; height: 6px; border-radius: 3px; background: var(--bg-elevated); overflow: hidden; }
.bar i { display: block; height: 100%; background: var(--accent); border-radius: 3px; }
.num { flex: 0 0 48px; text-align: right; color: var(--text-muted); font-family: Consolas, monospace; }
.col.score { font-family: Consolas, monospace; color: var(--success); }
.col.neg { color: #ff7b72; }
.msg { font-size: 12px; color: var(--success); margin: 10px 0 0; }
</style>
