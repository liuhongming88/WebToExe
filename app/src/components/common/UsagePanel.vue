<!-- 今日免费额度看板：让用户对「免费池消耗」有感知，防止被后台脚本偷偷刷光。
     数据优先来自网关 GET /v1/usage（服务端权威）；网关未提供时用本机估算兜底并明确标注。 -->
<script setup lang="ts">
import { computed, onBeforeUnmount, watch } from "vue";
import { useRouter } from "vue-router";
import { useUsageStore } from "../../stores/usage";
import { useWebchatStore } from "../../stores/webchat";

const props = defineProps<{ open: boolean }>();
const emit = defineEmits<{ (e: "update:open", v: boolean): void }>();

const usage = useUsageStore();
const webchat = useWebchatStore();
const router = useRouter();

const reqPct = computed(() => usage.requestPct);
const tokPct = computed(() => usage.tokenPct);
const fmt = (n: number) => n.toLocaleString("zh-CN");

function close() {
  emit("update:open", false);
}

/** 绑定自己的 Key：跳设置页（那里能配本地/自建网关，不再吃平台免费额度） */
function bindOwnKey() {
  close();
  void router.push("/settings");
}

function level(pct: number): "ok" | "warn" | "over" {
  return pct >= 100 ? "over" : pct >= 80 ? "warn" : "ok";
}

/** 付费渠道授权：默认关，只有用户主动勾选后才允许 auto 使用充值额度 */
function onTogglePaid(v: boolean) {
  void usage.setAllowPaidChannels(v);
}

watch(
  () => props.open,
  (open) => {
    // 原生 Webview 是 HWND，会盖住居中弹窗，打开期间临时隐藏
    void webchat.setOverlay(open);
    if (open) void usage.sync();
  },
);

onBeforeUnmount(() => {
  if (props.open) void webchat.setOverlay(false);
});
</script>

<template>
  <Teleport to="body">
    <div v-if="open" class="up-mask" @click.self="close">
      <div class="up-card" role="dialog" aria-modal="true" aria-label="今日免费额度">
        <div class="up-head">
          <div class="up-title">
            <span class="up-ico" aria-hidden="true">📊</span>
            今日免费额度
          </div>
          <button class="up-x" title="关闭" @click="close">✕</button>
        </div>

        <div class="up-meta">
          <span class="up-src" :class="usage.source">{{ usage.sourceLabel }}</span>
          <span class="up-reset">跨天自动归零（网关与本机各自按日切）</span>
        </div>

        <div v-if="usage.exhausted" class="up-alert">
          ⛔ 今日免费额度已用完。网关会以 429 拒绝请求——请在设置里绑定自己的 Key，或改用网页 RPA 模式（零额度消耗）。
        </div>
        <div v-else-if="usage.warning" class="up-alert soft">
          ⚠️ 今日额度已用掉 {{ Math.max(reqPct, tokPct) }}%，请注意剩余量。
        </div>

        <div class="up-metric">
          <div class="up-metric-head">
            <span>请求次数</span>
            <span class="up-num" :class="level(reqPct)">
              {{ fmt(usage.requests) }} <i>/ {{ fmt(usage.limitRequests) }}</i>
            </span>
          </div>
          <div class="up-bar">
            <span class="up-fill" :class="level(reqPct)" :style="{ width: reqPct + '%' }"></span>
          </div>
        </div>

        <div class="up-metric">
          <div class="up-metric-head">
            <span>Token 用量</span>
            <span class="up-num" :class="level(tokPct)">
              {{ fmt(usage.tokens) }} <i>/ {{ fmt(usage.limitTokens) }}</i>
            </span>
          </div>
          <div class="up-bar">
            <span class="up-fill" :class="level(tokPct)" :style="{ width: tokPct + '%' }"></span>
          </div>
          <div class="up-sub">剩余约 {{ fmt(usage.remainingTokens) }} token</div>
        </div>

        <div class="up-route">
          <label class="up-route-row">
            <input
              type="checkbox"
              :checked="usage.allowPaidChannels"
              @change="onTogglePaid(($event.target as HTMLInputElement).checked)"
            />
            <span>允许在免费池用尽后使用我的付费渠道</span>
          </label>
          <div class="up-sub">
            默认关闭：平台只在免费池内自动调度；开启后才会在你配置的私有 Key / 中转站上消耗充值额度。
          </div>
        </div>

        <div class="up-tip">
          · 只统计走「本地免费网关」的调用；网页 RPA 用的是你自己登录的账号，不占平台额度。<br />
          · 单设备每日上限 {{ fmt(usage.limitRequests) }} 次 / {{ fmt(usage.limitTokens) }} token，超限由网关直接拦截。
          <span v-if="usage.note">（{{ usage.note }}）</span>
        </div>

        <div class="up-foot">
          <button class="up-btn ghost" :disabled="usage.syncing" @click="usage.sync()">
            {{ usage.syncing ? "同步中…" : "从网关刷新" }}
          </button>
          <button class="up-btn go" @click="bindOwnKey">绑定自己的 Key</button>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.up-mask {
  position: fixed; inset: 0; z-index: 3100;
  display: flex; align-items: center; justify-content: center;
  padding: 24px; background: rgba(4, 6, 10, 0.55);
  backdrop-filter: blur(3px);
  animation: upFade 0.16s ease;
}
@keyframes upFade { from { opacity: 0; } to { opacity: 1; } }
.up-card {
  width: min(460px, calc(94vw / var(--ui-scale, 1)));
  padding: 16px 18px 14px;
  border-radius: 14px;
  border: 1px solid var(--border-color);
  border-left: 3px solid var(--accent);
  background: #14161c;
  box-shadow: 0 24px 60px rgba(0, 0, 0, 0.58);
  animation: upPop 0.2s cubic-bezier(0.22, 1, 0.36, 1);
}
@keyframes upPop { from { transform: scale(0.95) translateY(6px); opacity: 0; } to { transform: none; opacity: 1; } }
:global(:root[data-theme="light"] .up-card) { background: #fff; box-shadow: 0 20px 50px rgba(16, 24, 40, 0.22); }

.up-head { display: flex; align-items: center; justify-content: space-between; }
.up-title { display: flex; align-items: center; gap: 8px; font-size: 15px; font-weight: 700; color: var(--text-main); }
.up-ico { font-size: 18px; }
.up-x {
  width: 26px; height: 26px; border-radius: 8px; cursor: pointer;
  border: 1px solid transparent; background: transparent; color: var(--text-muted);
  transition: border-color 0.15s, color 0.15s;
}
.up-x:hover { border-color: var(--accent); color: var(--text-main); }

.up-meta { display: flex; align-items: center; gap: 8px; margin-top: 8px; font-size: var(--fs-12); color: var(--text-muted); }
.up-src {
  padding: 2px 8px; border-radius: 999px;
  border: 1px solid var(--border-color);
}
.up-src.server { color: #3ddc97; border-color: rgba(61, 220, 151, 0.45); background: rgba(61, 220, 151, 0.1); }
.up-src.offline { color: #ffb340; border-color: rgba(255, 179, 64, 0.45); background: rgba(255, 179, 64, 0.1); }

.up-alert {
  margin-top: 12px; padding: 9px 11px; border-radius: 9px;
  font-size: 12px; line-height: 1.6; color: #ff8b8d;
  border: 1px solid rgba(255, 77, 79, 0.4); background: rgba(255, 77, 79, 0.12);
}
.up-alert.soft { color: #ffb340; border-color: rgba(255, 179, 64, 0.4); background: rgba(255, 179, 64, 0.1); }

.up-metric { margin-top: 14px; }
.up-metric-head {
  display: flex; align-items: baseline; justify-content: space-between;
  font-size: var(--fs-13); color: var(--text-main);
}
.up-num { font-weight: 700; font-variant-numeric: tabular-nums; }
.up-num i { font-style: normal; font-weight: 500; font-size: var(--fs-12); color: var(--text-muted); }
.up-num.ok { color: var(--accent); }
.up-num.warn { color: #ffb340; }
.up-num.over { color: #ff5b5d; }
.up-bar {
  position: relative; height: 8px; margin-top: 6px; border-radius: 999px;
  background: rgba(255, 255, 255, 0.09); overflow: hidden;
}
:global(:root[data-theme="light"] .up-bar) { background: rgba(16, 24, 40, 0.08); }
.up-fill {
  display: block; height: 100%; border-radius: 999px;
  transition: width 0.35s cubic-bezier(0.22, 1, 0.36, 1), background 0.2s;
}
.up-fill.ok { background: linear-gradient(90deg, var(--accent), #78b3ff); }
.up-fill.warn { background: linear-gradient(90deg, #ffb340, #ffd08a); }
.up-fill.over { background: linear-gradient(90deg, #ff4d4f, #ff8b8d); }
.up-sub { margin-top: 5px; font-size: var(--fs-12); color: var(--text-muted); }

.up-route {
  margin-top: 14px; padding: 9px 11px; border-radius: 9px;
  border: 1px solid var(--border-color); background: rgba(255, 255, 255, 0.03);
}
:global(:root[data-theme="light"] .up-route) { background: rgba(16, 24, 40, 0.03); }
.up-route-row {
  display: flex; align-items: center; gap: 8px;
  font-size: var(--fs-13); color: var(--text-main); cursor: pointer;
}
.up-route-row input { accent-color: var(--accent); cursor: pointer; }

.up-tip {
  margin-top: 14px; padding-top: 10px;
  border-top: 1px dashed var(--border-color);
  font-size: var(--fs-12); line-height: 1.7; color: var(--text-muted);
}

.up-foot { display: flex; justify-content: flex-end; gap: 8px; margin-top: 12px; }
.up-btn {
  padding: 7px 15px; border-radius: 8px; font-size: var(--fs-13); font-weight: 600; cursor: pointer;
  border: 1px solid var(--border-color); background: transparent; color: var(--text-main);
  transition: background 0.15s, border-color 0.15s, box-shadow 0.2s;
}
.up-btn.ghost:hover:not(:disabled) { border-color: var(--accent); background: color-mix(in srgb, var(--accent) 10%, transparent); }
.up-btn.ghost:disabled { opacity: 0.5; cursor: default; }
.up-btn.go {
  border-color: color-mix(in srgb, var(--accent) 55%, transparent);
  background: color-mix(in srgb, var(--accent) 18%, transparent); color: var(--accent);
}
.up-btn.go:hover { background: color-mix(in srgb, var(--accent) 30%, transparent); box-shadow: 0 0 12px color-mix(in srgb, var(--accent) 35%, transparent); }
</style>
