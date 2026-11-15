<!-- 🎁 Token 福利卡牌面板（V8.0 用户增长 · Demo）
     扩展中心【Token 福利】Tab 的内嵌面板：
       · 顶部横幅：已连续领取 X 天 + 距离下一级卡牌还差 Y 天 + 进度条 + 当前卡牌等级
       · 卡牌网格：未领取灰色带锁 → 点「一键领取」翻转点亮；
                   已领取卡面随连续天数进化（白 → 蓝 → 金 → 闪，CSS 流光）
       · 点卡牌：弹出详情（额度 / 说明 / 截止 / 前往官方领取页）
       · Demo：演示连续天数 + 一键点亮全部，方便一眼看全四级卡面
     纯前端 Demo（localStorage 持久化），不影响 V8.0 编译/构建主线。 -->
<script setup lang="ts">
import { computed, ref } from "vue";
import { api } from "../../api/invoke";
import { useToastStore } from "../../stores/toast";
import {
  useTokenWelfareStore,
  LEVEL_THRESHOLDS,
  type WelfareCampaign,
} from "../../stores/tokenWelfare";

const store = useTokenWelfareStore();
const toast = useToastStore();

/** 详情弹窗当前卡牌 */
const detail = ref<WelfareCampaign | null>(null);

/** 演示连续天数预设（覆盖 0/白/蓝/金/闪 各级） */
const demoOptions = [0, 3, 8, 18, 33];

/** 距上次刷新福利源多久（模拟聚合任务） */
const checkedAgo = computed(() => {
  if (!store.lastChecked) return "";
  const ms = Date.now() - store.lastChecked;
  const m = Math.floor(ms / 60000);
  if (m < 1) return "刚刚";
  if (m < 60) return `${m} 分钟前`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} 小时前`;
  return `${Math.floor(h / 24)} 天前`;
});

/** 某张卡已领取后的等级短名（未领取返回空） */
function cardLevelShort(id: string): string {
  if (!store.isClaimed(id)) return "";
  return LEVEL_THRESHOLDS[store.cardLevel(id)].short;
}

/** 领取一张卡（点亮 + 推进连续天数），随后弹详情引导去官方页领取 */
function claim(c: WelfareCampaign) {
  const r = store.claim(c.id);
  if (r.already) {
    toast.push(`「${c.platform}」今天已经点亮过啦～`, 2600);
  } else {
    toast.push(`✅ 已点亮「${c.platform}」卡牌！连续 ${store.effectiveStreak} 天`, 3200);
  }
  detail.value = c;
}

/** 打开详情 */
function openDetail(c: WelfareCampaign) {
  detail.value = c;
}

/** 跳转官方领取页（Tauri 系统浏览器） */
async function gotoClaim(c: WelfareCampaign) {
  try {
    await api.openUrl(c.claimUrl);
  } catch {
    toast.push("打开浏览器失败，请手动访问：" + c.claimUrl, 5000);
  }
}

/** 刷新福利源（模拟聚合任务） */
async function refresh() {
  await store.refresh();
  toast.push("福利源已刷新（演示数据）", 2200);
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
    </div>

    <!-- ===== 工具条：刷新 + 演示控制 ===== -->
    <div class="tw-toolbar">
      <button class="tw-refresh" :disabled="store.refreshing" @click="refresh">
        <span v-if="store.refreshing" class="tw-spin" />
        <span v-else>🔄</span>
        刷新福利源
      </button>
      <span v-if="checkedAgo" class="tw-checked">更新于 {{ checkedAgo }}</span>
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

    <!-- ===== 卡牌网格 ===== -->
    <div class="tw-grid">
      <div
        v-for="c in store.campaigns"
        :key="c.id"
        class="tw-card-wrap"
        :class="{ 'is-claimed': store.isClaimed(c.id) }"
        @click="openDetail(c)"
      >
        <div class="tw-card-inner">
          <!-- 正面：未领取（灰色带锁） -->
          <div class="tw-face tw-front">
            <div class="tw-lock">🔒</div>
            <div class="tw-front-emoji">{{ c.emoji }}</div>
            <div class="tw-front-platform">{{ c.platform }}</div>
            <div class="tw-front-quota">{{ c.quota }}</div>
            <button class="tw-claim-btn" @click.stop="claim(c)">一键领取</button>
          </div>
          <!-- 背面：已领取（点亮 + 等级样式） -->
          <div class="tw-face tw-back" :class="`lv${store.cardLevel(c.id)}`">
            <span v-if="store.cardLevel(c.id) === 3" class="tw-shine" aria-hidden="true" />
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
        <div class="tw-detail-actions">
          <button v-if="!store.isClaimed(detail.id)" class="tw-btn-primary" @click="claim(detail)">
            一键领取并点亮
          </button>
          <button class="tw-btn-go" @click="gotoClaim(detail)">🚀 前往官方领取页</button>
        </div>
        <p class="tw-detail-note">
          提示：本页为福利聚合导航，领取动作以各平台官方活动页为准。
          （自动核实 / OSWorker 代领为后续增强项）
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
  color: #e5e7eb;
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
.tw-streak-cap { font-size: 11px; color: #8b96ab; margin-top: 4px; letter-spacing: 1px; }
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
.tw-sub b { color: #e5e7eb; }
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
  color: #0b0e14;
  background: linear-gradient(135deg, #e9eef7, #c3c9d6);
  box-shadow: 0 6px 18px rgba(0, 0, 0, 0.35);
}
.tw-level-badge.lv1 { background: linear-gradient(135deg, #8ec5ff, #4d8dff); color: #06121f; }
.tw-level-badge.lv2 { background: linear-gradient(135deg, #ffe08a, #f0a30a); color: #2a1a00; }
.tw-level-badge.lv3 {
  background: conic-gradient(from 0deg, #ff6bd6, #be78ff, #6bd6ff, #ff6bd6);
  color: #14061f;
  animation: tw-badge-spin 4s linear infinite;
}
@keyframes tw-badge-spin { to { filter: hue-rotate(360deg); } }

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
  font-size: 12.5px;
  cursor: pointer;
  transition: background 0.15s, border-color 0.15s;
}
.tw-refresh:hover:not(:disabled) { background: rgba(90, 160, 255, 0.22); border-color: #5aa0ff; }
.tw-refresh:disabled { opacity: 0.6; cursor: wait; }
.tw-spin {
  width: 12px; height: 12px; border-radius: 50%;
  border: 2px solid rgba(159, 196, 255, 0.3); border-top-color: #9fc4ff;
  animation: tw-rot 0.8s linear infinite;
}
@keyframes tw-rot { to { transform: rotate(360deg); } }
.tw-checked { color: #7d89a0; }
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
.tw-demo-label { color: #8b96ab; }
.tw-demo-btn {
  min-width: 26px;
  padding: 2px 7px;
  border: 1px solid rgba(150, 160, 185, 0.3);
  border-radius: 6px;
  background: transparent;
  color: #aebbd0;
  font-size: 11.5px;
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
  font-size: 11.5px;
  cursor: pointer;
}
.tw-demo-light:hover { background: rgba(255, 190, 90, 0.22); }

/* ===================== 卡牌网格 ===================== */
.tw-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(180px, 1fr));
  gap: 14px;
}
.tw-card-wrap {
  perspective: 900px;
  aspect-ratio: 3 / 4;
  cursor: pointer;
}
.tw-card-inner {
  position: relative;
  width: 100%;
  height: 100%;
  transform-style: preserve-3d;
  transition: transform 0.65s cubic-bezier(0.22, 1, 0.36, 1);
}
.tw-card-wrap.is-claimed .tw-card-inner { transform: rotateY(180deg); }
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

/* --- 正面：未领取（灰色） --- */
.tw-front {
  border: 1px dashed rgba(140, 150, 170, 0.45);
  background: linear-gradient(160deg, #1b2028 0%, #14181f 100%);
  filter: grayscale(0.55);
}
.tw-lock { position: absolute; top: 8px; right: 10px; font-size: 13px; opacity: 0.66; }
.tw-front-emoji { font-size: 34px; opacity: 0.55; filter: grayscale(1); }
.tw-front-platform {
  margin-top: 8px;
  font-size: 13px;
  font-weight: 700;
  color: #c3ccdb;
  word-break: break-all;
}
.tw-front-quota { margin-top: 4px; font-size: 11.5px; color: #8b96ab; }
.tw-claim-btn {
  margin-top: 14px;
  padding: 6px 16px;
  border: none;
  border-radius: 999px;
  background: linear-gradient(135deg, #5aa0ff, #7a6bff);
  color: #fff;
  font-size: 12.5px;
  font-weight: 700;
  cursor: pointer;
  box-shadow: 0 4px 12px rgba(90, 160, 255, 0.35);
  transition: transform 0.12s;
}
.tw-claim-btn:hover { transform: scale(1.06); }

/* --- 背面：已领取（点亮，随等级换肤） --- */
.tw-back {
  transform: rotateY(180deg);
  border: 1px solid rgba(200, 210, 230, 0.6);
  background: linear-gradient(160deg, #f3f6fb 0%, #dfe6f2 100%);
  color: #1a2230;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.3);
}
.tw-back.lv0 { border-color: rgba(210, 218, 232, 0.9); }
.tw-back.lv1 {
  border-color: #4d8dff;
  background: linear-gradient(160deg, #dbeafe 0%, #b9d4ff 100%);
  box-shadow: 0 0 22px rgba(77, 141, 255, 0.55), 0 8px 24px rgba(0, 0, 0, 0.3);
}
.tw-back.lv2 {
  border-color: #f0b429;
  background: linear-gradient(160deg, #fff4d6 0%, #ffe1a1 100%);
  box-shadow: 0 0 26px rgba(240, 180, 41, 0.6), 0 8px 24px rgba(0, 0, 0, 0.3);
}
.tw-back.lv3 {
  border-color: #c98bff;
  background: linear-gradient(160deg, #f3e6ff 0%, #e2c9ff 100%);
  box-shadow: 0 0 30px rgba(190, 120, 255, 0.7), 0 8px 24px rgba(0, 0, 0, 0.3);
}
/* 闪卡流光：斜向高光扫过 */
.tw-shine {
  position: absolute;
  inset: -50%;
  background: linear-gradient(
    115deg,
    transparent 38%,
    rgba(255, 255, 255, 0.85) 48%,
    rgba(255, 255, 255, 0.2) 54%,
    transparent 62%
  );
  transform: translateX(-120%);
  animation: tw-shine-sweep 2.6s ease-in-out infinite;
  pointer-events: none;
}
@keyframes tw-shine-sweep {
  0% { transform: translateX(-120%); }
  55%, 100% { transform: translateX(120%); }
}
.tw-back-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  width: 100%;
  padding: 0 2px;
}
.tw-back-emoji { font-size: 30px; }
.tw-back-tier {
  font-size: 10.5px;
  font-weight: 800;
  padding: 2px 8px;
  border-radius: 999px;
  background: rgba(0, 0, 0, 0.12);
  color: #3a4760;
}
.tw-back.lv1 .tw-back-tier { background: rgba(77, 141, 255, 0.9); color: #fff; }
.tw-back.lv2 .tw-back-tier { background: rgba(240, 160, 10, 0.95); color: #2a1a00; }
.tw-back.lv3 .tw-back-tier { background: linear-gradient(135deg, #be78ff, #ff6bd6); color: #fff; }
.tw-back-platform {
  margin-top: 10px;
  font-size: 13px;
  font-weight: 800;
  word-break: break-all;
}
.tw-back-quota { margin-top: 4px; font-size: 11.5px; color: #48566e; }
.tw-back-foot { margin-top: 12px; font-size: 11px; color: #5d6a80; }
.tw-card-wrap:hover .tw-back { filter: brightness(1.04); }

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
  width: min(460px, 92vw);
  max-height: 86vh;
  overflow-y: auto;
  padding: 22px 24px 18px;
  border-radius: 18px;
  background: linear-gradient(160deg, #1c2330 0%, #151a24 100%);
  border: 1px solid rgba(120, 140, 180, 0.35);
  box-shadow: 0 24px 60px rgba(0, 0, 0, 0.6);
  color: #e5e7eb;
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
.tw-meta-item { font-size: 12px; color: #9aa6bb; }
.tw-tag {
  font-size: 11px;
  padding: 2px 9px;
  border-radius: 999px;
  background: rgba(90, 160, 255, 0.14);
  color: #9fc4ff;
  border: 1px solid rgba(90, 160, 255, 0.3);
}
.tw-detail-actions { margin-top: 18px; display: flex; flex-direction: column; gap: 10px; }
.tw-btn-primary,
.tw-btn-go {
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
.tw-btn-primary:hover,
.tw-btn-go:hover { transform: translateY(-1px); }
.tw-btn-go:hover { background: rgba(255, 255, 255, 0.14); }
.tw-detail-note { margin: 14px 0 0; font-size: 11.5px; line-height: 1.6; color: #77839a; }

/* ===================== 窄屏自适应 ===================== */
@media (max-width: 640px) {
  .tw-hero { flex-wrap: wrap; gap: 14px; }
  .tw-grid { grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); }
}
</style>
