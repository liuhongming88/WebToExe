<script setup lang="ts">
// SkillRankPanel · 扩展中心第六大 Tab：【🔥 Skill 天梯热榜】
//
// 可内嵌内容面板（扩展中心 Tab 内容，非独立弹窗壳）。
// 与 SkillDiscoverModal（发现新技能）的本质区别：
//   发现 = 按用户即时需求搜索仓库（慢、频控、结果不定）；
//   天梯 = GitHub / Gitee / SkillsMP 三源技能仓库按 Star 聚合的前 50 热榜。
//
// UI：极客排行榜风格——领奖台（Top 3 金银铜）+ 排行榜列表（4+）。
//   每张卡片：排名（No.1…）、技能名、作者、GitHub Star 数、一句话描述，
//   右侧大【一键安装】按钮；已安装 → 绿色【已安装】状态。
// 数据源：search_skill_repos（GitHub+Gitee 双源）+ search_skillsmp（SkillsMP 市场），三源按 Star 聚合。
import { computed, nextTick, onMounted, ref, watch } from "vue";
import { storeToRefs } from "pinia";
import { useSkillRankStore, type RankSkill } from "../../stores/skillRank";
import { useToastStore } from "../../stores/toast";
import { useSkillsStore } from "../../stores/skills";
import { usePluginStore } from "../../stores/pluginStore";
import { api } from "../../api/invoke";

const rankStore = useSkillRankStore();
const { items, loading, error, notice, updatedAt, sourceNote, installingKey } =
  storeToRefs(rankStore);
const toast = useToastStore();
const skills = useSkillsStore();
const pluginStore = usePluginStore();

/** 🌐 译中文：是否正在翻译（按钮 loading） */
const translating = ref(false);
/** 实时翻译进度：已处理条数 / 本轮待译总数 */
const transDone = ref(0);
const transTotal = ref(0);
/** 免费池暂不可用（自动/手动翻译均未生效）时置顶提示，避免「点了没反应」 */
const transFailed = ref(false);
const rootEl = ref<HTMLElement | null>(null);
/** 单批条数：小批量让「译好一条显示一条」，也避免大 JSON 被模型截断 */
const TRANS_BATCH = 8;
/** 翻译缓存的本地持久化键：重启/刷新后中文结果不再丢，避免每次重新消耗免费池额度。
 *  v1 → v2：v1 的 key 只用「仓库」做唯一键，同一仓库下的多个技能共用一个中文名，
 *  于是整页出现 7 张一模一样的「discord-clawd」卡片（用户实测），v1 缓存作废重来。 */
const TRANS_CACHE_KEY = "wte.skillRankZh.v2";
/** 汉字的宽松判定：翻译结果必须至少含一个汉字，否则不算中文 */
const CJK_RE = /[\u4e00-\u9fa5]/;
/** 翻译缓存：key → 中文 {name,desc}；不改 store 源数据，天然可撤销/可复用 */
const transCache = ref<Record<string, { name: string; desc: string }>>(loadTransCache());

/** 读取本地翻译缓存（JSON 损坏/隐私模式一律当空，不影响榜单） */
function loadTransCache(): Record<string, { name: string; desc: string }> {
  try {
    const raw = localStorage.getItem(TRANS_CACHE_KEY);
    if (!raw) return {};
    const obj = JSON.parse(raw);
    if (!obj || typeof obj !== "object") return {};
    // 清洗：历史版本曾把「英文原文」写进缓存（changed 判定失效/旧实现），
    // 导致 hasZh() 误判为已翻译 → 自动翻译被整体跳过，界面永远英文。
    // 只保留真正含中文的结果，坏缓存下次启动自动淘汰。
    const clean: Record<string, { name: string; desc: string }> = {};
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      const name = String((v as { name?: unknown } | null)?.name ?? "").trim();
      const desc = String((v as { desc?: unknown } | null)?.desc ?? "").trim();
      if (!name || !CJK_RE.test(name + desc)) continue;
      clean[k] = { name, desc };
    }
    return clean;
  } catch {
    return {};
  }
}
function saveTransCache() {
  try {
    localStorage.setItem(TRANS_CACHE_KEY, JSON.stringify(transCache.value));
  } catch {
    // 存储已满 / 隐私模式：缓存失败不影响本次展示
  }
}

/** 条目唯一 key（与后端 TransPair.key 一致）。
 *  必须带上 name：SkillsMP 一个仓库下会挂多个技能，只用「来源:owner/repo」做键时
 *  同仓库的所有条目会共用同一条中文缓存 → 榜单显示成一排重复卡（实测 discord-clawd 7 连）。 */
function keyOf(s: RankSkill): string {
  return `${s.source}:${s.owner}/${s.repo}:${s.name.trim().toLowerCase()}`;
}
/** 展示名：有中文缓存优先，否则原文 */
function displayName(s: RankSkill): string {
  return transCache.value[keyOf(s)]?.name || s.name;
}
/** 展示描述：有中文缓存优先，否则原文 */
function displayDesc(s: RankSkill): string {
  return transCache.value[keyOf(s)]?.desc || s.desc;
}
/** 是否已有中文（必须真的含中文，防止英文坏缓存冒充已翻译） */
function hasZh(s: RankSkill): boolean {
  const zh = transCache.value[keyOf(s)];
  return !!zh && CJK_RE.test(zh.name + zh.desc);
}

/** 每页条数：热榜一次只展示 10 个，翻页看更多 */
const PER_PAGE = 10;
/** 当前页（从 1 开始） */
const page = ref(1);
/** 总页数（至少 1 页，空榜也显示「第 1 / 1 页」） */
const totalPages = computed(() => Math.max(1, Math.ceil(items.value.length / PER_PAGE)));
/** 当前页条目（全局 rank 不变，只是切片展示） */
const pageItems = computed(() =>
  items.value.slice((page.value - 1) * PER_PAGE, page.value * PER_PAGE),
);
/** 领奖台前三名（仅第 1 页展示金银铜），空时返回 [] */
const podium = computed(() => (page.value === 1 ? pageItems.value.slice(0, 3) : []));
/** 排行榜其余（第 1 页从第 4 名起；其余页整页平铺） */
const rest = computed(() =>
  page.value === 1 ? pageItems.value.slice(3) : pageItems.value,
);

/** 顶部徽标文案：来源 + 更新时间 */
const metaLine = computed(() => {
  const parts: string[] = [];
  if (sourceNote.value) parts.push(sourceNote.value);
  if (updatedAt.value) parts.push(`更新于 ${updatedAt.value.slice(0, 10)}`);
  if (!parts.length && loading.value) return "正在拉取三源热榜…";
  return parts.join(" · ");
});

/** 卡片图标：条目自带 icon，否则按来源给默认 */
function iconOf(s: RankSkill): string {
  if (s.icon) return s.icon;
  if (s.source === "builtin") return s.kind === "plugin" ? "🔌" : "🧩";
  if (s.source === "skillsmp") return "🌐";
  return s.source === "github" ? "📦" : "🧩";
}

/** 来源徽标（GT / GH / 内置） */
function srcBadge(s: RankSkill): string {
  if (s.source === "builtin") return "内置";
  if (s.source === "skillsmp") return "MP";
  return s.source === "github" ? "GH" : "GT";
}

/** 安装按钮文案 */
function btnLabel(s: RankSkill): string {
  if (s.source === "builtin") return "✓ 已内置";
  return rankStore.isInstalled(s) ? "✓ 已安装" : "一键安装";
}

/** 排名徽标文案（No.1 / No.2 …） */
function rankNo(n: number): string {
  return `No.${n}`;
}

/** 一键安装：按来源分流，成功/失败均 toast */
async function installSkill(s: RankSkill) {
  if (rankStore.isInstalled(s)) return;
  const label = `${s.name}（${s.owner}/${s.repo}）`;
  const r = await rankStore.install(s);
  if (r.ok) {
    toast.push(`🔥 天梯安装成功：${label}`);
  } else {
    toast.push(`安装失败：${r.error ?? "未知错误"}`);
  }
}

/** 🌐 手动点按钮：译完当前所有英文条目 */
async function translateAll() {
  if (translating.value) return;
  await translatePending(false);
}

/**
 * 🌐 实时翻译：小批量循环翻译未翻译条目，每批回来立即写缓存并刷新界面，
 * 做到「译好一条显示一条」；首批失败即停，避免免费池不可用时连打多枪。
 * @param auto 自动触发（翻页时）：不弹成功/已全中文等噪音提示，失败仍置顶提示
 * @param scope 翻译范围（默认整个榜单；翻页时只译当前页）
 */
async function translatePending(auto: boolean, scope: RankSkill[] = items.value) {
  if (translating.value) return;
  const pending = scope.filter((s) => !hasZh(s));
  if (!pending.length) {
    if (!auto) toast.push("🌐 榜单已全部是中文");
    return;
  }
  translating.value = true;
  transFailed.value = false;
  transDone.value = 0;
  transTotal.value = pending.length;
  let got = 0;
  try {
    for (let i = 0; i < pending.length; i += TRANS_BATCH) {
      const batch = pending.slice(i, i + TRANS_BATCH);
      try {
        const res = await api.skillTranslate(
          batch.map((s) => ({ key: keyOf(s), name: s.name, desc: s.desc })),
        );
        // 后端失败会原样回退英文：只有「内容真的变了」才算翻译成功。
        const byKey = new Map(batch.map((s) => [keyOf(s), s]));
        let batchGot = 0;
        for (const r of res) {
          const src = r?.key ? byKey.get(r.key) : undefined;
          if (!src || !r.name) continue;
          const changed = r.name !== src.name || (r.desc ?? "") !== src.desc;
          const hasCjk = CJK_RE.test(r.name + (r.desc ?? ""));
          if (transCache.value[r.key] === undefined && changed && hasCjk) {
            transCache.value[r.key] = { name: r.name, desc: r.desc ?? "" };
            batchGot++;
          }
        }
        transDone.value += batch.length;
        if (batchGot > 0) {
          got += batchGot;
          // 每批都落盘 + 立即触发响应式刷新：后面的批次继续时，前面已译好的先显示
          saveTransCache();
        } else {
          // 免费池不可用/额度不足：后面的批次大概率同样失败，停止但保留已译结果
          break;
        }
      } catch {
        // 单批异常不破坏榜单；已译部分保留
        break;
      }
    }
    if (got > 0) {
      const left = pending.length - got;
      if (!auto) {
        toast.push(
          left > 0
            ? `🌐 已实时译中文 ${got} 条，剩余 ${left} 条免费池暂未译（可点【译中文】重试）`
            : `🌐 已实时译中文 ${got} 条（已缓存，下次打开直接生效）`,
        );
      }
    } else {
      // 不能假装译好了：把真实原因直接挂在榜单顶部
      transFailed.value = true;
      if (!auto) toast.push("🌐 翻译未生效：免费池额度不足或模型不可用，已保持英文", 4500);
    }
  } finally {
    translating.value = false;
  }
}

/** 翻页自动翻译的待译目标：连续翻页时保留最新一页，译完上一页后补译 */
let autoTransTarget: RankSkill[] | null = null;

/** 请求自动翻译某个范围（翻页触发）：翻译中则排队，结束后补译最新页 */
function requestAutoTranslate(scope: RankSkill[]) {
  autoTransTarget = scope;
  if (!translating.value) void drainAutoTranslate();
}

async function drainAutoTranslate() {
  if (translating.value) return;
  const scope = autoTransTarget;
  if (!scope) return;
  autoTransTarget = null;
  await translatePending(true, scope);
  if (autoTransTarget) void drainAutoTranslate();
}

/** 翻页：切换页码 → 回到面板顶部 → 自动译当前页（免 Key 免费池） */
async function goPage(p: number) {
  const next = Math.min(Math.max(1, p), totalPages.value);
  if (next === page.value) return;
  page.value = next;
  await nextTick();
  rootEl.value?.scrollIntoView?.({ block: "start", behavior: "smooth" });
  requestAutoTranslate(pageItems.value);
}

/**
 * 打开时预取插件/技能库（已安装标记需要最新列表）+ 首次拉取榜单。
 * 翻译只在用户点【实时翻译】时发起：免费池额度宝贵，不在后台自动消耗。
 */
async function load() {
  await Promise.all([pluginStore.fetchPlugins().catch(() => null), skills.ensure().catch(() => null)]);
  await rankStore.load();
  // 重拉榜单回到第 1 页（旧页码可能已超出新榜单页数）
  page.value = 1;
  // 默认展开的第 1 页也自动译中文（已缓存条目不会重复消耗额度）
  await nextTick();
  requestAutoTranslate(pageItems.value);
}

/** 页码越界兜底：榜单变短（如内置兜底 15 条）时把页码收回最后一页 */
watch(totalPages, (max) => {
  if (page.value > max) page.value = max;
});

onMounted(async () => {
  await load();
});
</script>

<template>
  <div ref="rootEl" class="rank">
    <!-- 静默提示：用内置数据时置顶一行极小黄字，说明不是软件坏了 -->
    <p v-if="notice" class="rank-notice">{{ notice }}</p>

    <!-- 实时翻译进度：译好一批显示一批，避免「点了没反应」 -->
    <p v-if="translating" class="rank-trans-progress">
      <span class="rank-spinner dark" />
      🌐 正在实时翻译 {{ transDone }}/{{ transTotal }} 条，译好一条显示一条…
    </p>
    <p v-else-if="transFailed" class="rank-trans-failed">
      🌐 实时翻译暂不可用（免费池额度不足或模型不可用），已保持英文；可点【译中文】重试
    </p>

    <!-- 头部：标题 + 元信息 + 重试 -->
    <div class="rank-head">
      <div class="rank-title-row">
        <span class="rank-flame">🔥</span>
        <h3 class="rank-title">Skill 天梯热榜</h3>
        <span class="rank-badge">GitHub · Gitee · SkillsMP 按星聚合</span>
      </div>
      <div class="rank-meta">
        <span v-if="metaLine" class="rank-meta-text">{{ metaLine }}</span>
        <button
          class="rank-translate"
          :disabled="translating || !items.length"
          :title="`把榜单技能名/描述批量译成简体中文（免 Key 免费池，失败保持英文）`"
          @click="translateAll"
        >
          <span v-if="translating" class="rank-spinner dark" />
          <span v-else>🌐</span>
          {{ translating ? `翻译中 ${transDone}/${transTotal}` : "译中文" }}
        </button>
        <button
          class="rank-refresh"
          :disabled="loading"
          :title="`重新拉取榜单（${sourceNote || '三源'}）`"
          @click="load"
        >
          <span v-if="loading" class="rank-spinner" />
          <span v-else>🔄</span>
          {{ loading ? "拉取中…" : "刷新" }}
        </button>
      </div>
      <!-- 仅当连内置榜单都拿不到（理论不会发生）才红字 -->
      <p v-if="error" class="rank-err">
        {{ error }}
        <button class="rank-retry" :disabled="loading" @click="load">重试</button>
      </p>
    </div>

    <!-- 加载骨架 -->
    <div v-if="loading && !items.length" class="rank-loading">
      <div class="rank-skel" />
      <div class="rank-skel" />
      <div class="rank-skel" />
    </div>

    <template v-else-if="items.length">
      <!-- 领奖台：Top 3（金银铜） -->
      <div class="podium">
        <div
          v-for="(s, i) in podium"
          :key="`${s.source}:${s.owner}/${s.repo}`"
          class="podium-col"
          :class="`podium-${i + 1}`"
        >
          <div class="podium-medal">{{ i === 0 ? "🥇" : i === 1 ? "🥈" : "🥉" }}</div>
          <div class="podium-card">
            <div class="podium-rank">{{ rankNo(s.rank) }}</div>
            <span class="podium-icon">{{ iconOf(s) }}</span>
            <div class="podium-name" :title="displayName(s)">{{ displayName(s) }}</div>
            <div class="podium-author">{{ s.author }}</div>
            <div v-if="s.stars > 0" class="podium-stars">⭐ {{ s.stars }}</div>
            <div v-else class="podium-stars">{{ srcBadge(s) }}</div>
            <p class="podium-desc" :title="displayDesc(s)">{{ displayDesc(s) }}</p>
            <button
              class="rank-btn"
              :class="{ installed: rankStore.isInstalled(s) }"
              :disabled="rankStore.isInstalled(s) || !!installingKey"
              @click="installSkill(s)"
            >
              <span v-if="installingKey === `${s.source}:${s.owner}/${s.repo}`" class="rank-spinner light" />
              {{ btnLabel(s) }}
            </button>
          </div>
          <div class="podium-base" />
        </div>
      </div>

      <!-- 排行榜：4 名起 -->
      <div class="rank-list">
        <div
          v-for="s in rest"
          :key="`${s.source}:${s.owner}/${s.repo}`"
          class="rank-row"
        >
          <div class="rank-no" :title="rankNo(s.rank)">{{ rankNo(s.rank) }}</div>
          <span class="rank-ico">{{ iconOf(s) }}</span>
          <div class="rank-main">
            <div class="rank-row-top">
              <span class="rank-name" :title="displayName(s)">{{ displayName(s) }}</span>
              <span class="rank-src" :class="s.source">{{ srcBadge(s) }}</span>
              <span v-if="s.stars > 0" class="rank-stars">⭐ {{ s.stars }}</span>
            </div>
            <div class="rank-row-sub">
              <span class="rank-author">{{ s.author }}</span>
              <span class="rank-repo">{{ s.owner }}/{{ s.repo }}</span>
            </div>
            <p class="rank-desc" :title="displayDesc(s)">{{ displayDesc(s) || "（无描述）" }}</p>
          </div>
          <button
            class="rank-btn"
            :class="{ installed: rankStore.isInstalled(s) }"
            :disabled="rankStore.isInstalled(s) || !!installingKey"
            @click="installSkill(s)"
          >
            <span v-if="installingKey === `${s.source}:${s.owner}/${s.repo}`" class="rank-spinner light" />
            {{ btnLabel(s) }}
          </button>
        </div>
      </div>

      <!-- 分页：一次 10 个，上一页 / 当前页 / 下一页；翻页自动激活中文翻译 -->
      <div class="rank-pager">
        <button class="rank-page-btn" :disabled="page <= 1" @click="goPage(page - 1)">
          ← 上一页
        </button>
        <span class="rank-page-now">第 {{ page }} / {{ totalPages }} 页</span>
        <button class="rank-page-btn" :disabled="page >= totalPages" @click="goPage(page + 1)">
          下一页 →
        </button>
      </div>

      <p class="rank-foot">
        数据源：{{ sourceNote }} · 三源（GitHub / Gitee / SkillsMP）按 Star 降序聚合前 50，每页 10 个；
        翻页自动译中文；点击【一键安装】按来源安装：Gitee → 技能库（skills/），GitHub / SkillsMP → 插件库（plugins/，安全扫描 + 热重载）
      </p>
    </template>

    <!-- 空态 -->
    <div v-else class="rank-empty">
      <p class="rank-empty-ico">📭</p>
      <p>暂无热榜数据{{ error ? "" : "，点击上方【刷新】重拉三源热榜" }}</p>
      <p v-if="error" class="rank-empty-err">{{ error }}</p>
    </div>
  </div>
</template>

<style scoped>
.rank {
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-height: 260px;
}
/* ===== 头部 ===== */
.rank-head {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.rank-title-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.rank-flame {
  font-size: 16px;
  animation: rank-glow 1.6s ease-in-out infinite;
}
@keyframes rank-glow {
  50% {
    filter: brightness(1.4);
  }
}
.rank-title {
  margin: 0;
  font-size: 15px;
  font-weight: 700;
  color: var(--text-main);
}
.rank-badge {
  font-size: var(--fs-12);
  font-weight: 650;
  padding: 2px 8px;
  border-radius: 999px;
  color: #ffb340;
  background: rgba(255, 179, 64, 0.12);
  border: 1px solid rgba(255, 179, 64, 0.4);
}
.rank-meta {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: var(--fs-12);
  color: var(--text-muted);
}
.rank-meta-text {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.rank-refresh {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 10px;
  font-size: var(--fs-12);
  font-weight: 600;
  color: var(--text-main);
  background: var(--bg-elevated);
  border: 1px solid var(--border-color);
  border-radius: 6px;
  cursor: pointer;
}
.rank-refresh:hover:not(:disabled) {
  border-color: var(--accent);
  color: var(--accent);
}
.rank-refresh:disabled {
  opacity: 0.55;
  cursor: wait;
}
/* 🌐 译中文：琥珀描边强调（区别于刷新），翻译中是等待态 */
.rank-translate {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 10px;
  font-size: var(--fs-12);
  font-weight: 650;
  color: #ffb340;
  background: rgba(255, 179, 64, 0.1);
  border: 1px solid rgba(255, 179, 64, 0.45);
  border-radius: 6px;
  cursor: pointer;
  transition: background 0.15s, border-color 0.15s;
}
.rank-translate:hover:not(:disabled) {
  background: rgba(255, 179, 64, 0.18);
  border-color: #ffb340;
}
.rank-translate:disabled {
  opacity: 0.6;
  cursor: wait;
}
.rank-err {
  margin: 0;
  font-size: var(--fs-12);
  color: var(--error);
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
/* 静默提示：用内置数据时置顶一行极小黄字（不打扰、不吓人） */
.rank-notice {
  margin: 0;
  font-size: var(--fs-12);
  line-height: 1.4;
  color: #d9a441;
  opacity: 0.9;
  user-select: none;
}
/* 实时翻译进度 / 不可用提示：贴在榜单顶部，点了按钮一定有反馈 */
.rank-trans-progress,
.rank-trans-failed {
  display: flex; align-items: center; gap: 6px;
  margin: 0; padding: 5px 9px; border-radius: 8px;
  font-size: var(--fs-12); line-height: 1.5; user-select: none;
}
.rank-trans-progress {
  color: var(--t2);
  background: color-mix(in srgb, var(--accent) 12%, transparent);
  border: 1px solid color-mix(in srgb, var(--accent) 28%, transparent);
}
.rank-trans-failed {
  color: #d9a441;
  background: rgba(217, 164, 65, 0.08);
  border: 1px solid rgba(217, 164, 65, 0.25);
}
.rank-retry {
  padding: 2px 8px;
  font-size: var(--fs-12);
  color: var(--accent);
  border: 1px solid var(--accent);
  border-radius: 4px;
  background: transparent;
  cursor: pointer;
}
.rank-retry:disabled {
  opacity: 0.5;
}
/* ===== 加载骨架 ===== */
.rank-loading {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.rank-skel {
  height: 64px;
  border-radius: 10px;
  background: linear-gradient(90deg, var(--bg-elevated) 25%, var(--bg-base) 50%, var(--bg-elevated) 75%);
  background-size: 200% 100%;
  animation: rank-shimmer 1.4s linear infinite;
}
@keyframes rank-shimmer {
  to {
    background-position: -200% 0;
  }
}
/* ===== 领奖台 ===== */
.podium {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 10px;
  align-items: end;
}
.podium-col {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
}
.podium-medal {
  font-size: 26px;
  line-height: 1;
}
.podium-card {
  width: 100%;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  padding: 12px 10px;
  border-radius: 12px;
  background: var(--bg-elevated);
  border: 1px solid var(--border-color);
  text-align: center;
}
/* 金银铜强调边框 */
.podium-1 .podium-card {
  border-color: rgba(255, 196, 0, 0.6);
  box-shadow: 0 0 18px rgba(255, 196, 0, 0.14);
}
.podium-2 .podium-card {
  border-color: rgba(192, 198, 210, 0.55);
}
.podium-3 .podium-card {
  border-color: rgba(205, 127, 50, 0.55);
}
.podium-1 .podium-base {
  height: 26px;
  background: linear-gradient(180deg, rgba(255, 196, 0, 0.5), rgba(255, 196, 0, 0.14));
}
.podium-2 .podium-base {
  height: 18px;
  background: linear-gradient(180deg, rgba(192, 198, 210, 0.42), rgba(192, 198, 210, 0.1));
}
.podium-3 .podium-base {
  height: 12px;
  background: linear-gradient(180deg, rgba(205, 127, 50, 0.42), rgba(205, 127, 50, 0.1));
}
.podium-base {
  width: 100%;
  border-radius: 0 0 8px 8px;
}
.podium-rank {
  font-size: var(--fs-12);
  font-weight: 800;
  letter-spacing: 0.4px;
  color: var(--text-muted);
}
.podium-icon {
  font-size: 22px;
  line-height: 1;
}
.podium-name {
  font-size: var(--fs-13);
  font-weight: 700;
  color: var(--text-main);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 100%;
}
.podium-author {
  font-size: var(--fs-12);
  color: var(--text-muted);
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.podium-stars {
  font-size: var(--fs-12);
  color: #e8b34b;
}
.podium-desc {
  margin: 0;
  font-size: var(--fs-12);
  line-height: 1.45;
  color: var(--text-muted);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  min-height: 2.9em;
}
/* ===== 排行榜列表 ===== */
.rank-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.rank-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 12px;
  border: 1px solid var(--border-color);
  border-radius: 10px;
  background: var(--bg-base);
  transition: border-color 0.15s, transform 0.1s;
}
.rank-row:hover {
  border-color: var(--accent);
  transform: translateX(2px);
}
.rank-no {
  flex-shrink: 0;
  width: 42px;
  text-align: center;
  font-size: 12px;
  font-weight: 800;
  font-variant-numeric: tabular-nums;
  color: var(--text-main);
  font-family: Consolas, monospace;
}
.rank-ico {
  flex-shrink: 0;
  font-size: 18px;
  width: 34px;
  height: 34px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 8px;
  background: rgba(99, 102, 241, 0.12);
  border: 1px solid rgba(99, 102, 241, 0.25);
}
.rank-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.rank-row-top {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.rank-name {
  font-size: var(--fs-13);
  font-weight: 650;
  color: var(--text-main);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.rank-src {
  flex-shrink: 0;
  font-size: var(--fs-12);
  font-weight: 700;
  padding: 1px 5px;
  border-radius: 4px;
  font-family: Consolas, monospace;
}
.rank-src.github {
  background: rgba(110, 84, 148, 0.18);
  color: var(--accent);
}
.rank-src.gitee {
  background: rgba(200, 80, 60, 0.16);
  color: #e07a5f;
}
.rank-src.builtin {
  background: rgba(90, 190, 120, 0.16);
  color: #5abe78;
  font-family: inherit;
}
.rank-stars {
  margin-left: auto;
  flex-shrink: 0;
  font-size: var(--fs-12);
  color: #e8b34b;
}
.rank-row-sub {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.rank-author {
  font-size: var(--fs-12);
  color: var(--text-muted);
}
.rank-repo {
  font-size: var(--fs-12);
  color: var(--text-muted);
  opacity: 0.8;
  font-family: Consolas, monospace;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.rank-desc {
  margin: 0;
  font-size: var(--fs-12);
  line-height: 1.4;
  color: var(--text-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* ===== 一键安装 / 已安装 ===== */
.rank-btn {
  flex-shrink: 0;
  min-width: 92px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 8px 14px;
  border: none;
  border-radius: 8px;
  background: linear-gradient(90deg, #4f8cff, #7a5cff);
  color: #fff;
  font-size: 12px;
  font-weight: 700;
  cursor: pointer;
  transition: filter 0.15s, transform 0.1s;
  white-space: nowrap;
}
.rank-btn:hover:not(:disabled) {
  filter: brightness(1.12);
  transform: translateY(-1px);
}
.rank-btn:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}
/* 已安装：绿色状态 */
.rank-btn.installed {
  background: rgba(52, 211, 153, 0.14);
  color: #34d399;
  border: 1px solid rgba(52, 211, 153, 0.5);
}
.rank-btn.installed:disabled {
  opacity: 1;
  cursor: default;
}
/* ===== 底部说明 / 空态 ===== */
.rank-foot {
  margin: 4px 0 0;
  font-size: var(--fs-12);
  line-height: 1.6;
  color: var(--text-muted);
}
/* ===== 分页：上一页 / 当前页 / 下一页（翻页自动译中文） ===== */
.rank-pager {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 12px;
  margin-top: 4px;
  padding: 8px 0 2px;
}
.rank-page-btn {
  padding: 5px 14px;
  border-radius: 8px;
  border: 1px solid #374151;
  background: #242424;
  color: var(--t2);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  transition: all 0.15s;
}
.rank-page-btn:hover:not(:disabled) {
  border-color: var(--accent);
  color: var(--t1);
  background: rgba(139, 92, 246, 0.14);
}
.rank-page-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}
.rank-page-now {
  font-size: 12px;
  font-weight: 700;
  color: var(--accent);
  min-width: 96px;
  text-align: center;
}
.rank-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 40px 0;
  color: var(--text-muted);
  font-size: 12px;
  text-align: center;
}
.rank-empty-ico {
  margin: 0;
  font-size: 34px;
}
.rank-empty-err {
  margin: 0;
  font-size: var(--fs-12);
  color: var(--error);
  max-width: 420px;
}
.rank-spinner {
  width: 12px;
  height: 12px;
  border: 2px solid rgba(255, 255, 255, 0.4);
  border-top-color: #fff;
  border-radius: 50%;
  animation: rank-spin 0.8s linear infinite;
  flex-shrink: 0;
}
.rank-spinner.light {
  border-color: rgba(255, 255, 255, 0.35);
  border-top-color: #fff;
}
/* 深色 spinner（放在浅色按钮/琥珀按钮上）：环用半透明墨色 */
.rank-spinner.dark {
  border-color: rgba(255, 179, 64, 0.35);
  border-top-color: #ffb340;
}
@keyframes rank-spin {
  to {
    transform: rotate(360deg);
  }
}
@media (max-width: 560px) {
  .podium {
    grid-template-columns: 1fr;
  }
}
</style>
