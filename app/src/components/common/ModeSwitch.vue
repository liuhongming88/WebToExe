<script setup lang="ts">
import { computed } from "vue";
import LineIcon from "./LineIcon.vue";
import { useKidmodeStore } from "../../stores/kidmode";
import { useDevmodeStore } from "../../stores/devmode";
import { useSessionModeStore } from "../../stores/sessionMode";
import { useWorkbenchModeStore } from "../../stores/workbenchMode";

const kid = useKidmodeStore();
const dev = useDevmodeStore();
const session = useSessionModeStore();
const workbench = useWorkbenchModeStore();

withDefaults(
  defineProps<{ tone?: "auto" | "dark" | "light"; variant?: "tri" | "single" }>(),
  { tone: "auto", variant: "tri" },
);

/**
 * 三档模式切换（2026-11-28 恢复专业模式入口）：
 *   👦 儿童 = 极简游戏大厅；🛠 专业 = 默认工作台（网页 AI + 主脑指令台）；🚀 开发者 = API 终端。
 * 之前只剩儿童一档、关掉强制落开发者终端，专业模式整张工作台没有任何入口能到达——本次修复。
 */
const current = computed<"kid" | "pro" | "dev">(() => workbench.mode);

const TIPS: Record<"kid" | "pro" | "dev", string> = {
  kid: "儿童模式：一键变简，生成直走内置免费池，失败自动兜底网页 AI",
  pro: "专业模式：上方网页 AI 干活 + 下方主脑指令台（默认工作台）",
  dev: "开发者模式：API 直连终端，工具闭环落盘编译",
};

/** 切档：三态互斥。进专业 = 退儿童 + 退终端 + 恢复网页会话形态（70/30 工作台） */
async function select(target: "kid" | "pro" | "dev") {
  if (target === current.value) return;
  if (target === "kid") {
    if (dev.enabled) dev.setEnabled(false);
    await kid.set(true);
    return;
  }
  if (kid.enabled) await kid.set(false);
  if (target === "dev") {
    dev.setEnabled(true);
    return;
  }
  // 专业模式：开发者终端退出后 WebView 由 devmode.setEnabled(false) / MainLayout watcher 恢复；
  // 会话用途切回「聊天」让上方网页 AI 重新露出（专业工作台的既定形态）。
  dev.setEnabled(false);
  if (!session.isChat) session.setMode("chat");
}
</script>

<template>
  <!-- 单图标版（标题栏）：三颗线性轮廓图标并排，配色跟随所在工具栏——
       与旁边的手机 / 网页 AI 图标同一套观感，不再用彩色 emoji -->
  <div
    v-if="variant === 'single'"
    class="one-group"
    :class="tone"
    role="tablist"
    aria-label="模式切换"
  >
    <button
      class="one"
      :class="[tone, { on: current === 'kid' }]"
      role="tab"
      :aria-selected="current === 'kid'"
      :aria-label="TIPS.kid"
      :title="TIPS.kid"
      @click.stop="select('kid')"
    >
      <LineIcon name="kid" :size="15" />
    </button>
    <button
      class="one"
      :class="[tone, { on: current === 'pro' }]"
      role="tab"
      :aria-selected="current === 'pro'"
      :aria-label="TIPS.pro"
      :title="TIPS.pro"
      @click.stop="select('pro')"
    >
      <LineIcon name="wrench" :size="15" />
    </button>
    <button
      class="one"
      :class="[tone, { on: current === 'dev' }]"
      role="tab"
      :aria-selected="current === 'dev'"
      :aria-label="TIPS.dev"
      :title="TIPS.dev"
      @click.stop="select('dev')"
    >
      <LineIcon name="rocket" :size="15" />
    </button>
  </div>

  <!-- 分段版（儿童页内 / 坞内）：三档齐全，亮起表示当前所在档位 -->
  <div v-else class="seg" :class="tone" role="tablist" aria-label="模式切换">
    <button
      class="seg-item"
      :class="{ on: current === 'kid' }"
      role="tab"
      :aria-selected="current === 'kid'"
      aria-label="儿童"
      :title="TIPS.kid"
      @click.stop="select('kid')"
    >
      <span aria-hidden="true">👦</span>
      <span class="sr">儿童</span>
    </button>
    <button
      class="seg-item"
      :class="{ on: current === 'pro' }"
      role="tab"
      :aria-selected="current === 'pro'"
      aria-label="专业"
      :title="TIPS.pro"
      @click.stop="select('pro')"
    >
      <span aria-hidden="true">🛠</span>
      <span class="sr">专业</span>
    </button>
    <button
      class="seg-item"
      :class="{ on: current === 'dev' }"
      role="tab"
      :aria-selected="current === 'dev'"
      aria-label="开发者"
      :title="TIPS.dev"
      @click.stop="select('dev')"
    >
      <span aria-hidden="true">🚀</span>
      <span class="sr">开发者</span>
    </button>
  </div>
</template>

<style scoped>
/* ===== 单图标版（标题栏 / 终端工具栏）：三颗并排 ===== */
.one-group {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}
.one {
  display: inline-flex; align-items: center; justify-content: center;
  flex-shrink: 0;
  width: 32px; height: 32px; padding: 0;
  border: none; border-radius: 9px;
  background: rgba(0, 0, 0, 0.22);
  color: inherit;
  font-size: 16px; line-height: 1; cursor: pointer;
  user-select: none;
  transition: opacity 0.3s ease, transform 0.24s ease, background 0.4s ease;
}
.one:hover { transform: scale(1.08); }
.one:active { transform: scale(0.94); }
.one.dark { background: rgba(255, 255, 255, 0.07); }
.one.light { background: #eef0f4; box-shadow: inset 0 0 0 1px #d9dde4; }
:global(:root[data-theme="light"] .one.auto) {
  background: #eef0f4; box-shadow: inset 0 0 0 1px #d9dde4;
}
/* 当前档位点亮描边，一眼看出在哪一档 */
.one.on { box-shadow: inset 0 0 0 1px rgba(91, 157, 255, 0.65); }

/* ===== 分段版（儿童页内 / 坞内）===== */
.seg {
  position: relative;
  display: inline-flex; align-items: stretch; flex-shrink: 0;
  padding: 2px; border-radius: 9px;
  background: rgba(0, 0, 0, 0.22);
  user-select: none;
}
.seg-item {
  position: relative; z-index: 1;
  width: 30px; height: 26px; padding: 0;
  display: flex; align-items: center; justify-content: center;
  border: none; border-radius: 7px; background: transparent;
  color: #9aa0ab; font-size: 13px; line-height: 1;
  cursor: pointer; opacity: 0.75;
  transition: opacity 0.3s ease, color 0.3s ease, transform 0.24s ease, background 0.3s ease;
}
.seg-item:hover { opacity: 0.95; }
.seg-item:active { transform: scale(0.94); }
.seg-item.on { opacity: 1; background: rgba(255, 255, 255, 0.16); }
.seg.dark { background: rgba(255, 255, 255, 0.07); }
.seg.dark .seg-item { color: var(--t1); }
.seg.light { background: #eef0f4; box-shadow: inset 0 0 0 1px #d9dde4; }
.seg.light .seg-item { color: #6b7078; }
.seg.light .seg-item.on { background: #ffffff; box-shadow: 0 1px 4px rgba(24, 32, 48, 0.14); }
:global(:root[data-theme="light"] .seg.auto) { background: #eef0f4; box-shadow: inset 0 0 0 1px #d9dde4; }
:global(:root[data-theme="light"] .seg.auto .seg-item) { color: #6b7078; }
:global(:root[data-theme="light"] .seg.auto .seg-item.on) {
  background: #ffffff; box-shadow: 0 1px 4px rgba(24, 32, 48, 0.14);
}

.sr {
  position: absolute; width: 1px; height: 1px; overflow: hidden;
  clip: rect(0 0 0 0); white-space: nowrap;
}
</style>