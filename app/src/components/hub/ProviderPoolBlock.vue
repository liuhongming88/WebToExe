<!-- 🧠 免费模型池（V8.0 步骤 4 · 算力健康度看板）
     数据源：Tauri IPC `gateway_provider_health` → 直读网关侧 ProviderHealthPool + RateLedger。
     每个免费渠道一行：绿 / 黄 / 红点 + 评分 + 延迟 + 成功率 + 频控水位。
     纯展示，不参与选路（选路在 Rust 侧 upstream::stream_auto 按 score 降序）。
     组件挂载即起 5s 轮询，卸载即停（不常驻后台）。 -->
<script setup lang="ts">
import { onBeforeUnmount, onMounted } from "vue";
import { storeToRefs } from "pinia";
import { useProviderHealthStore } from "../../stores/providerHealth";

const store = useProviderHealthStore();
const { rows, ready, note, loading, error, lastAt } = storeToRefs(store);

onMounted(() => store.startPolling());
onBeforeUnmount(() => store.stopPolling());

function fmtScore(score: number | null): string {
  if (score === null || !isFinite(score)) return "—";
  return score.toFixed(0);
}

function fmtTime(ts: number): string {
  if (!ts) return "—";
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function pct(used: number, limit: number): number {
  if (!limit) return 0;
  return Math.min(100, Math.round((used / limit) * 100));
}
</script>

<template>
  <div class="pool">
    <div class="pool-head">
      <div class="pool-title">
        <span class="pool-ico">🧠</span>
        <b>免费模型池 · 算力健康度</b>
        <span class="pool-sub">Rust 原生调度：成功率 100% 优先 → 延迟低者优先；5xx/429 自动降级 5 分钟</span>
      </div>
      <div class="pool-actions">
        <span v-if="ready" class="pool-live">● 实时</span>
        <span v-else class="pool-off">● 网关未就绪</span>
        <button class="pool-btn" :disabled="loading" @click="store.refresh()">
          {{ loading ? "刷新中…" : "刷新" }}
        </button>
      </div>
    </div>

    <div v-if="error" class="pool-err">读取健康度失败：{{ error }}</div>
    <div v-else-if="!rows.length" class="pool-empty">
      {{ ready ? "免费池暂无渠道数据（尚未发起过请求）" : note || "网关尚未启动，健康度池为空" }}
      <span class="pool-empty-tip">启动后发起任意一次对话，这里就会显示各渠道的通断与延迟。</span>
    </div>

    <div v-else class="pool-table">
      <div class="pool-row pool-row-head">
        <span class="c-dot"></span>
        <span class="c-name">渠道</span>
        <span class="c-src">来源</span>
        <span class="c-num">评分</span>
        <span class="c-num">延迟</span>
        <span class="c-num">成功率</span>
        <span class="c-rate">频控水位</span>
        <span class="c-state">状态</span>
      </div>
      <div v-for="r in rows" :key="r.id" class="pool-row" :class="`tone-${r.tone}`">
        <span class="c-dot" :class="`dot-${r.tone}`" :title="r.state"></span>
        <span class="c-name" :title="r.id">{{ r.name || r.id }}</span>
        <span class="c-src">{{ r.source || "free" }}</span>
        <span class="c-num">{{ fmtScore(r.score) }}</span>
        <span class="c-num">{{ r.total ? (r.latency_ms >= 1000 ? (r.latency_ms / 1000).toFixed(1) + "s" : r.latency_ms + "ms") : "—" }}</span>
        <span class="c-num">{{ r.total ? (r.success_rate * 100).toFixed(0) + "%" : "—" }}</span>
        <span class="c-rate">
          <span class="rate-bar" :title="`${r.rateUsed}/${r.rateLimit} · ${r.rateResetIn}s 后重置`">
            <i :style="{ width: pct(r.rateUsed, r.rateLimit) + '%' }"></i>
          </span>
          <em>{{ r.rateUsed }}/{{ r.rateLimit || "—" }}</em>
        </span>
        <span class="c-state" :title="r.last_error || ''">{{ r.label }}</span>
      </div>
    </div>

    <div class="pool-foot">
      更新于 {{ fmtTime(lastAt) }} · 每 5 秒自动刷新 · 降级渠道会在冷却结束后自动半开探测
    </div>
  </div>
</template>

<style scoped>
.pool {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px 14px;
  border-radius: 10px;
  border: 1px solid #2b3a4f;
  background: linear-gradient(180deg, #161d2b 0%, #131a26 100%);
}
.pool-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}
.pool-title {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
}
.pool-ico {
  font-size: 15px;
}
.pool-title b {
  font-size: 13.5px;
  color: #e6f1ff;
}
.pool-sub {
  font-size: 11.5px;
  color: #7d8ea6;
}
.pool-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}
.pool-live {
  font-size: 11px;
  color: #35d07f;
}
.pool-off {
  font-size: 11px;
  color: #f0a33c;
}
.pool-btn {
  font-size: 11.5px;
  padding: 4px 10px;
  border-radius: 6px;
  border: 1px solid #33455c;
  background: #1c2534;
  color: #cfdcec;
  cursor: pointer;
}
.pool-btn:hover:not(:disabled) {
  border-color: #23d5d5;
  color: #23d5d5;
}
.pool-btn:disabled {
  opacity: 0.6;
  cursor: default;
}
.pool-err {
  font-size: 12px;
  color: #ff8f8f;
  padding: 8px 0;
}
.pool-empty {
  font-size: 12.5px;
  color: #8aa0c0;
  padding: 14px 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.pool-empty-tip {
  font-size: 11.5px;
  color: #62748c;
}
.pool-table {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.pool-row {
  display: grid;
  grid-template-columns: 16px minmax(120px, 1.6fr) 62px 54px 62px 62px 108px minmax(140px, 2fr);
  align-items: center;
  gap: 8px;
  padding: 7px 8px;
  border-radius: 7px;
  font-size: 12px;
  color: #cfdcec;
}
.pool-row:not(.pool-row-head):hover {
  background: rgba(35, 213, 213, 0.06);
}
.pool-row-head {
  font-size: 11px;
  color: #7d8ea6;
  border-bottom: 1px solid #26333f;
  border-radius: 0;
  padding-bottom: 6px;
}
.c-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  display: inline-block;
}
.dot-green {
  background: #35d07f;
  box-shadow: 0 0 6px rgba(53, 208, 127, 0.8);
}
.dot-yellow {
  background: #f0a33c;
  box-shadow: 0 0 6px rgba(240, 163, 60, 0.8);
}
.dot-red {
  background: #ef5350;
  box-shadow: 0 0 6px rgba(239, 83, 80, 0.8);
}
.dot-gray {
  background: #5b6b80;
}
.c-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 600;
}
.c-src {
  font-size: 11px;
  color: #7d8ea6;
}
.c-num {
  text-align: right;
  font-variant-numeric: tabular-nums;
}
.c-rate {
  display: flex;
  align-items: center;
  gap: 6px;
}
.rate-bar {
  flex: 1;
  height: 5px;
  border-radius: 3px;
  background: #22303f;
  overflow: hidden;
}
.rate-bar i {
  display: block;
  height: 100%;
  background: #23d5d5;
  transition: width 0.3s ease;
}
.tone-red .rate-bar i {
  background: #ef5350;
}
.tone-yellow .rate-bar i {
  background: #f0a33c;
}
.c-rate em {
  font-style: normal;
  font-size: 11px;
  color: #7d8ea6;
  font-variant-numeric: tabular-nums;
  min-width: 44px;
  text-align: right;
}
.c-state {
  font-size: 11.5px;
  color: #9fb3c8;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.tone-red .c-state {
  color: #ff9d9a;
}
.tone-yellow .c-state {
  color: #f5c07a;
}
.pool-foot {
  font-size: 11px;
  color: #62748c;
  padding-top: 2px;
}
</style>
