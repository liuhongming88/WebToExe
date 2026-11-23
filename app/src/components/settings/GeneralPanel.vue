<script setup lang="ts">
import { ref } from "vue";
import { ACCENT_PRESETS, useThemeStore } from "../../stores/theme";
import { useWebchatStore } from "../../stores/webchat";
import { api } from "../../api/invoke";

const theme = useThemeStore();
const webchat = useWebchatStore();

/** 界面字号选项（D7：设置页必须有可调字号控件）
 *  只保留 小 / 标准 / 大 三档：140% 会把整页顶出视口，已去掉。
 *  下限抬到 105%：100% 档设置页高度吃满视口，头部按钮会被顶出屏幕（点不到、关不掉）。 */
const FONT_SCALES: { label: string; hint: string; value: number }[] = [
  { label: "小", hint: "105%", value: 1.05 },
  { label: "标准", hint: "110%", value: 1.1 },
  { label: "大", hint: "125%", value: 1.25 },
];

/** 剪贴板侦测开关（V9 功能③）：默认关，只有用户显式打开才让后端启动侦测线程 */
const CLIP_WATCH_KEY = "wte.clipboardWatch";
const clipWatchOn = ref(localStorage.getItem(CLIP_WATCH_KEY) === "1");
function toggleClipWatch() {
  const next = !clipWatchOn.value;
  clipWatchOn.value = next;
  localStorage.setItem(CLIP_WATCH_KEY, next ? "1" : "0");
  api.clipboardWatchSet(next).catch(() => {
    /* 后端不可用时只影响侦测，不影响其它设置 */
  });
}

// —— L7 安全红线·挂机授权边界（防线一/四）——
// 开启「托盘挂机」必须已勾选安全协议「允许 AI 在后台执行命令/运行代码，但危险操作等待我手动确认」。
// 协议未勾选时挂机不生效（trayQueue.push 会跳过后端），确保 L7 全自主挂机只发生在人类明确授权后。
const IDLE_ENABLED_KEY = "wte.idleEnabled";
const IDLE_CONTRACT_KEY = "wte.idleContractAccepted";
/** 托盘挂机总开关（默认开，兼容现状；但需协议已勾选才真正挂机） */
const idleEnabled = ref(localStorage.getItem(IDLE_ENABLED_KEY) !== "0");
/** 挂机安全协议是否已勾选（默认未勾选：红线要求显式同意） */
const idleContract = ref(localStorage.getItem(IDLE_CONTRACT_KEY) === "1");

/** 勾选/取消安全协议 */
function toggleIdleContract() {
  const next = !idleContract.value;
  idleContract.value = next;
  localStorage.setItem(IDLE_CONTRACT_KEY, next ? "1" : "0");
}

/** 切换托盘挂机总开关：未勾选协议时阻止开启并提示 */
function toggleIdleEnabled() {
  if (idleEnabled.value) {
    // 关 → 直接关
    idleEnabled.value = false;
    localStorage.setItem(IDLE_ENABLED_KEY, "0");
    return;
  }
  // 开 → 必须已勾选安全协议
  if (!idleContract.value) {
    // 未勾选协议：不允许开启，并提示用户先勾选
    window.alert("⚠ 请先勾选「挂机安全协议」：允许 AI 在后台执行命令/运行代码，但危险操作将等待你手动确认。");
    return;
  }
  idleEnabled.value = true;
  localStorage.setItem(IDLE_ENABLED_KEY, "1");
}
</script>

<template>
  <div class="settings-panel-group">
    <details open class="license-note" style="margin: 2px 0 16px; padding: 8px 12px; border: 1px solid rgba(148,163,184,.18); border-radius: 10px; font-size: 12px; line-height: 1.7; color: #94a3b8;">
      <summary style="cursor: pointer; color: #cbd5e1;">开源许可声明（第三方组件归属）</summary>
      <p style="margin: 8px 0 6px;">本产品包含以下按开源许可证分发的第三方组件，其版权归原作者所有；本产品对这些组件不主张原创，分发时未修改其源代码：</p>
      <ul style="margin: 0 0 6px 18px; padding: 0;">
        <li>
          <strong>WTE 引擎渲染内核</strong>（<code>resources/bin/wte_hunter.exe</code>，Apache-2.0）：
          WTE 平台自主集成的极速渲染引擎，基于 Apache-2.0 授权的开源无头浏览器项目，版权归 Obscura contributors；
          随包分发时仅重命名可执行文件、未做任何代码修改。
        </li>
        <li>
          完整归属与许可声明：<code>resources/bin/WTE-ENGINE-NOTICE.txt</code>；
          许可证全文：<code>https://www.apache.org/licenses/LICENSE-2.0</code>；
          上游项目地址：<code>https://github.com/h4ckf0r0day/obscura</code>。
        </li>
      </ul>
      <p style="margin: 0;">如与随包文件内容不一致，以 <code>resources/bin/WTE-ENGINE-NOTICE.txt</code> 为准。</p>
    </details>

    <!-- D7 · 界面与字号：普通设置仅 2 项，默认展开（无需折叠），调字号 / 主题色 / 网页跟随 / 剪贴板侦测 -->
    <details open class="panel">
      <summary class="panel-head">
        <span class="caret">▸</span>
        界面与字号
      </summary>
      <div class="panel-body font-panel">
      <div class="font-row">
        <div class="font-label">
          界面字号
          <small>调大后按钮、日志、对话一起放大，重启仍生效</small>
        </div>
        <div class="font-btns" role="group" aria-label="界面字号">
          <button
            v-for="opt in FONT_SCALES"
            :key="opt.value"
            :class="['font-btn', { active: Math.abs(theme.uiScale - opt.value) < 0.01 }]"
            :title="`${opt.label}（${opt.hint}）`"
            @click="theme.setUiScale(opt.value)"
          >
            <b>{{ opt.label }}</b>
            <span>{{ opt.hint }}</span>
          </button>
        </div>
      </div>
      <p class="font-tip">当前缩放 {{ Math.round((theme.uiScale || 1) * 100) }}%，点击上方档位立即生效。</p>

      <!-- 主题色：不写死单一蓝紫，客户自己挑，立刻生效并记住（V8.4.44） -->
      <div class="font-row theme-color-row">
        <div class="font-label">
          主题色
          <small>按钮 / 选中态 / 强调线跟随换色，重启仍生效</small>
        </div>
        <div class="accent-swatches" role="group" aria-label="主题色">
          <button
            v-for="p in ACCENT_PRESETS"
            :key="p.key"
            class="accent-dot"
            :class="{ active: theme.accent === p.key }"
            :style="{ '--dot': p.accent }"
            :title="p.label"
            :aria-label="`主题色 ${p.label}`"
            @click="theme.setAccent(p.key)"
          >
            <span class="dot"></span>
            <span class="dot-label">{{ p.label }}</span>
          </button>
        </div>
      </div>
      <p class="font-tip">主题色只换强调色，不改底色/文字对比度，所以换任何一档都不会看不清。</p>

      <!-- 网页配色：默认不干预。网页只是插件，它自己白就白、深就深，也不许反过来牵动平台主题 -->
      <div class="font-row theme-color-row">
        <div class="font-label">
          网页跟随平台深色
          <small>默认关闭：中间网页用它自己的配色，我们不注入、不改它的底色和文字色</small>
        </div>
        <button
          class="clip-watch-btn"
          :class="{ on: webchat.webThemeFollow }"
          role="switch"
          :aria-checked="webchat.webThemeFollow ? 'true' : 'false'"
          :title="webchat.webThemeFollow ? '当前：跟随（点一下关掉）' : '当前：不跟随（点一下开启）'"
          @click="webchat.setWebThemeFollow(!webchat.webThemeFollow)"
        >
          {{ webchat.webThemeFollow ? "跟随" : "不跟随" }}
        </button>
      </div>
      <p class="font-tip">
        关着的时候网页完全用站点自己的主题（白就白、深就深）；开启后才会把平台深浅推给网页。
        反过来永远不成立：网页配色不会改变平台主题色。
      </p>

      <!-- 隐私：剪贴板侦测默认关（V9 功能③）。关着的时候后端只刷新序列号，不读内容 -->
      <div class="font-row theme-color-row">
        <div class="font-label">
          剪贴板侦测
          <small>复制代码/网址或截图后立即给一次提示；默认关闭，关着不读取剪贴板内容（含截图）</small>
        </div>
        <button
          class="clip-watch-btn"
          :class="{ on: clipWatchOn }"
          role="switch"
          :aria-checked="clipWatchOn ? 'true' : 'false'"
          :title="clipWatchOn ? '当前：开启（点一下关闭）' : '当前：关闭（点一下开启）'"
          @click="toggleClipWatch"
        >
          {{ clipWatchOn ? "已开启" : "已关闭" }}
        </button>
      </div>
      <p class="font-tip">
        开启后每 0.5 秒只探测一次剪贴板序列号，内容有变化才读一次；截图会落盘到本机暂存目录（最多保留 40 张）并做 OCR；读失败一律静默，不写失败日志。
      </p>
      </div>
    </details>

    <!-- L7 安全红线·挂机授权边界（防线一/四）：开启「托盘挂机」必须先勾选安全协议 -->
    <details open class="panel">
      <summary class="panel-head">
        <span class="caret">▸</span>
        挂机安全协议（L7 红线）
      </summary>
      <div class="panel-body font-panel">
        <div class="font-row theme-color-row">
          <div class="font-label">
            托盘挂机
            <small>关窗后任务在托盘继续跑；必须先勾选下方安全协议才生效</small>
          </div>
          <button
            class="clip-watch-btn"
            :class="{ on: idleEnabled }"
            role="switch"
            :aria-checked="idleEnabled ? 'true' : 'false'"
            :title="idleEnabled ? '当前：开启（点一下关闭）' : '当前：关闭（点一下开启）'"
            @click="toggleIdleEnabled"
          >
            {{ idleEnabled ? "已开启" : "已关闭" }}
          </button>
        </div>
        <p class="font-tip">挂机未勾选协议时不会真正在后台执行（安全红线兜底），须先勾选下方协议。</p>

        <label class="idle-contract" :class="{ checked: idleContract }">
          <input
            type="checkbox"
            :checked="idleContract"
            @change="toggleIdleContract"
          />
          <span class="idle-contract-text">
            允许 AI 在后台执行命令/运行代码，但危险操作将等待我手动确认。
          </span>
        </label>
        <p class="font-tip">
          勾选即同意：托盘挂机期间 AI 可后台跑构建/执行命令，但<b>删除大量文件、资金支付、公网发布、修改系统环境变量</b>等不可饶恕红线将一律被拒绝，须你亲自完成。
        </p>
      </div>
    </details>
  </div>
</template>

<style scoped>
/* L7 安全红线·挂机授权协议 checkbox */
.idle-contract {
  display: flex; align-items: flex-start; gap: 8px;
  margin: 6px 0 4px; padding: 10px 12px;
  border: 1px solid rgba(148, 163, 184, 0.25);
  border-left: 3px solid rgba(148, 163, 184, 0.4);
  border-radius: 9px;
  background: rgba(148, 163, 184, 0.06);
  cursor: pointer; user-select: none;
  transition: border-color 0.15s, background 0.15s;
}
.idle-contract.checked {
  border-color: rgba(64, 200, 124, 0.5);
  border-left-color: #40c87c;
  background: rgba(64, 200, 124, 0.08);
}
.idle-contract input { margin-top: 2px; accent-color: #40c87c; flex-shrink: 0; }
.idle-contract-text {
  font-size: 12.5px; line-height: 1.6; color: var(--text-main, #e2e8f0);
}
</style>
