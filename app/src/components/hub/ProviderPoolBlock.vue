<!-- 🧠 统一算力调度台（系统内置免费池 + 极客保险箱私有节点）
     数据源：Tauri IPC `gateway_provider_health` → 直读网关侧 ProviderHealthPool + RateLedger。
     每个节点一行：绿 / 黄 / 红点 + 评分 + 延迟 + 成功率 + 频控水位；私有标签与齿轮只传渠道 id。
     这里绝不接收或渲染明文 Key；选路在 Rust 侧 upstream::stream_auto（私有优先、免费兜底）。
     组件挂载即起 5s 轮询，卸载即停（不常驻后台）。 -->
<script setup lang="ts">
import { onBeforeUnmount, onMounted } from "vue";
import { storeToRefs } from "pinia";
import { useProviderHealthStore, type ProviderRow } from "../../stores/providerHealth";

const emit = defineEmits<{ (e: "edit-private", channelId: string): void }>();
const store = useProviderHealthStore();
const { rows, ready, note, loading, error, lastAt, testing, testResults } = storeToRefs(store);

function editPrivate(row: ProviderRow) {
  if (row.private && row.channel_id) emit("edit-private", row.channel_id);
}

/** 头部 ⚙：图标-only 配置入口，跳全局设置「模型与 API」分页（极客保险箱），悬停有提示 */
function openConfig() {
  emit("edit-private", "");
}

/** 行内 🔌 测试连接：图标随结果变色，详情进悬停提示 */
function testIcon(id: string): string {
  if (testing.value[id]) return "⏳";
  const r = testResults.value[id];
  if (!r) return "🔌";
  return r.ok ? "✅" : "❌";
}

function testTitle(id: string): string {
  if (testing.value[id]) return "正在测试连接…";
  const r = testResults.value[id];
  if (!r) return "测试连接：实测该渠道能否连通（私有渠道用你自己的 Key）";
  const ago = Math.max(0, Math.round((Date.now() - r.at) / 1000));
  return `${r.msg} · ${ago}s 前 · 点击重测`;
}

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

/** Token 数紧凑显示：1234 → 1.2k，40000 → 40k；limit=0 表示不限。 */
function fmtTokens(n: number): string {
  if (n >= 10_000) return `${Math.round(n / 1000)}k`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}
</script>

<template>
  <div class="pool">
    <div class="pool-head">
      <div class="pool-title">
        <span class="pool-ico">🧠</span>
        <b>统一算力调度台</b>
        <span class="pool-sub">免费优先 · 429 / 超时自动切换免费节点 · 授权后才使用私有付费渠道 · 只展示节点与健康度，绝不显示 Key</span>
      </div>
      <div class="pool-actions">
        <span v-if="ready" class="pool-live">● 实时</span>
        <span v-else class="pool-off">● 网关未就绪</span>
        <button
          class="pool-config-btn"
          title="配置私有 Key / 地址（极客保险箱）→ 全局设置 · 模型与 API"
          aria-label="配置私有 Key / 地址"
          @click="openConfig"
        >⚙</button>
        <button class="pool-btn" :disabled="loading" @click="store.refresh()">
          {{ loading ? "刷新中…" : "刷新" }}
        </button>
      </div>
    </div>

    <div v-if="error" class="pool-err">读取健康度失败：{{ error }}</div>
    <div v-else-if="!rows.length" class="pool-empty">
      {{ ready ? "统一算力池暂无节点数据" : note || "网关尚未启动，健康度池为空" }}
      <span class="pool-empty-tip">启动后这里会显示系统内置与私有节点的通断、延迟和健康度。</span>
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
        <span class="c-budget">日额度</span>
        <span class="c-state">状态</span>
        <span class="c-edit">操作</span>
      </div>
      <div
        v-for="r in rows"
        :key="r.id"
        class="pool-row"
        :class="[`tone-${r.tone}`, { 'is-private': r.private }]"
      >
        <span class="c-dot" :class="`dot-${r.tone}`" :title="r.state"></span>
        <span class="c-name" :title="r.id">
          <span class="name-text">{{ r.name || r.id }}</span>
          <span v-if="r.private" class="private-tag">私有</span>
          <!-- 工具调用能力：网关后台探活结论。false = 带 tools 的请求会被跳过（agents 专用池的排雷标记） -->
          <span
            v-if="r.toolSupport === false"
            class="tool-tag bad"
            :title="r.toolAgeLabel + ' · 主脑调插件/读文件时不会选它'"
          >不支持工具</span>
          <span
            v-else-if="r.toolSupport === true"
            class="tool-tag ok"
            :title="r.toolAgeLabel"
          >工具✓</span>
        </span>
        <span class="c-src">{{ r.private ? "用户私有" : "系统内置" }}</span>
        <span class="c-num">{{ fmtScore(r.score) }}</span>
        <span class="c-num">{{ r.total ? (r.latency_ms >= 1000 ? (r.latency_ms / 1000).toFixed(1) + "s" : r.latency_ms + "ms") : "—" }}</span>
        <span class="c-num">{{ r.total ? (r.success_rate * 100).toFixed(0) + "%" : "—" }}</span>
        <span class="c-rate">
          <span class="rate-bar" :title="`${r.rateUsed}/${r.rateLimit} · ${r.rateResetIn}s 后重置`">
            <i :style="{ width: pct(r.rateUsed, r.rateLimit) + '%' }"></i>
          </span>
          <em>{{ r.rateUsed }}/{{ r.rateLimit || "—" }}</em>
        </span>
        <span class="c-budget">
          <span
            v-if="r.budgetLimit > 0"
            class="rate-bar budget-bar"
            :title="`今日该渠道共用额度 ${r.budgetUsed}/${r.budgetLimit} Token`"
          >
            <i :style="{ width: pct(r.budgetUsed, r.budgetLimit) + '%' }"></i>
          </span>
          <em>{{ r.budgetLimit > 0 ? fmtTokens(r.budgetUsed) + "/" + fmtTokens(r.budgetLimit) : "不限" }}</em>
        </span>
        <span class="c-state" :title="r.last_error || ''">{{ r.label }}</span>
        <span class="c-edit">
          <button
            class="node-test"
            :class="{ 'test-ok': testResults[r.id]?.ok === true, 'test-fail': testResults[r.id]?.ok === false }"
            :disabled="!!testing[r.id]"
            :title="testTitle(r.id)"
            :aria-label="`测试 ${r.name || r.id} 连接`"
            @click="store.probe(r.id)"
          >{{ testIcon(r.id) }}</button>
          <button
            v-if="r.private"
            class="node-edit"
            title="跳回极客保险箱修改此私有节点"
            aria-label="编辑私有节点"
            @click="editPrivate(r)"
          >⚙</button>
        </span>
      </div>
    </div>

    <div class="pool-foot">
      更新于 {{ fmtTime(lastAt) }} · 每 5 秒自动刷新 · 免费池优先，免费用尽且已授权才使用私有节点 · 🔌 实测连接 · ⚙ 跳回保险箱配置，不合并两套 UI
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
  font-size: var(--fs-13);
  color: #e6f1ff;
}
.pool-sub {
  font-size: var(--fs-12);
  color: var(--t2);
}
.pool-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}
.pool-live {
  font-size: var(--fs-12);
  color: #35d07f;
}
.pool-off {
  font-size: var(--fs-12);
  color: #f0a33c;
}
.pool-btn {
  font-size: var(--fs-12);
  padding: 4px 10px;
  border-radius: 6px;
  border: 1px solid #33455c;
  background: #1c2534;
  color: var(--t1);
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
  font-size: var(--fs-13);
  color: #8aa0c0;
  padding: 14px 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.pool-empty-tip {
  font-size: var(--fs-12);
  color: #62748c;
}
.pool-table {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.pool-row {
  display: grid;
  grid-template-columns: 16px minmax(130px, 1.5fr) 62px 50px 58px 58px 100px 100px minmax(120px, 1.8fr) 62px;
  align-items: center;
  gap: 8px;
  padding: 7px 8px;
  border-radius: 7px;
  font-size: 12px;
  color: var(--t1);
}
.pool-row:not(.pool-row-head):hover {
  background: rgba(35, 213, 213, 0.06);
}
.pool-row.is-private {
  background: rgba(178, 102, 255, 0.055);
  box-shadow: inset 2px 0 0 rgba(199, 125, 255, 0.7);
}
.pool-row-head {
  font-size: var(--fs-12);
  color: var(--t2);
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
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  white-space: nowrap;
  font-weight: 600;
}
.name-text {
  overflow: hidden;
  text-overflow: ellipsis;
}
.private-tag {
  flex-shrink: 0;
  padding: 1px 5px;
  border: 1px solid #c77dff;
  border-radius: 4px;
  color: #efd4ff;
  background: rgba(157, 78, 221, 0.24);
  box-shadow: 0 0 8px rgba(199, 125, 255, 0.65), inset 0 0 5px rgba(199, 125, 255, 0.2);
  font-size: var(--fs-12);
  line-height: 15px;
  text-shadow: 0 0 6px #c77dff;
}
/* 工具调用能力标签：红=哑巴（带 tools 的请求会被网关跳过），绿=已验证支持 */
.tool-tag {
  flex-shrink: 0;
  padding: 1px 5px;
  border-radius: 4px;
  font-size: var(--fs-12);
  line-height: 15px;
  border: 1px solid transparent;
}
.tool-tag.bad {
  color: #ffb4b4;
  border-color: rgba(255, 92, 92, 0.55);
  background: rgba(229, 72, 77, 0.18);
}
.tool-tag.ok {
  color: #9be8c5;
  border-color: rgba(78, 201, 176, 0.45);
  background: rgba(78, 201, 176, 0.12);
}
.c-src {
  font-size: var(--fs-12);
  color: var(--t2);
}
.c-num {
  text-align: right;
  font-variant-numeric: tabular-nums;
}
.c-rate,
.c-budget {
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
.c-rate em,
.c-budget em {
  font-style: normal;
  font-size: var(--fs-12);
  color: var(--t2);
  font-variant-numeric: tabular-nums;
  min-width: 44px;
  text-align: right;
}
/* 厂商级日额度：与频控条区分配色（预算吃紧时前端已转黄/红） */
.budget-bar i {
  background: #7b8cff;
}
.tone-yellow .budget-bar i {
  background: #f0a33c;
}
.tone-red .budget-bar i {
  background: #ef5350;
}
.c-state {
  font-size: var(--fs-12);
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
.c-edit {
  display: flex;
  justify-content: center;
  gap: 4px;
}
/* 头部图标-only 配置入口：与行内齿轮同语义，悬停提示说明去向 */
.pool-config-btn {
  width: 27px;
  height: 25px;
  padding: 0;
  border: 1px solid #33455c;
  border-radius: 6px;
  color: var(--t1);
  background: #1c2534;
  cursor: pointer;
  font-size: 13px;
  line-height: 1;
}
.pool-config-btn:hover {
  border-color: #23d5d5;
  color: #23d5d5;
  box-shadow: 0 0 8px rgba(35, 213, 213, 0.3);
}
/* 行内测试连接：🔌 待测 / ⏳ 忙 / ✅ 通 / ❌ 断，详情全在 title 悬停 */
.node-test {
  width: 27px;
  height: 25px;
  padding: 0;
  border: 1px solid #33455c;
  border-radius: 6px;
  color: var(--t1);
  background: #1c2534;
  cursor: pointer;
  font-size: 12px;
  line-height: 1;
}
.node-test:hover:not(:disabled) {
  border-color: #23d5d5;
  box-shadow: 0 0 8px rgba(35, 213, 213, 0.3);
}
.node-test:disabled {
  opacity: 0.7;
  cursor: wait;
}
.node-test.test-ok {
  border-color: rgba(53, 208, 127, 0.6);
  background: rgba(53, 208, 127, 0.12);
}
.node-test.test-fail {
  border-color: rgba(239, 83, 80, 0.6);
  background: rgba(239, 83, 80, 0.12);
}
.node-edit {
  width: 27px;
  height: 25px;
  padding: 0;
  border: 1px solid #5c4672;
  border-radius: 6px;
  color: #d9b5ff;
  background: #1c1828;
  cursor: pointer;
}
.node-edit:hover {
  border-color: #c77dff;
  color: #fff;
  box-shadow: 0 0 8px rgba(199, 125, 255, 0.35);
}
.pool-foot {
  font-size: var(--fs-12);
  color: #62748c;
  padding-top: 2px;
}
</style>
