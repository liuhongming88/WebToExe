<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { ACCENT_PRESETS, useThemeStore } from "../../stores/theme";
import {
  EDITOR_LINE_HEIGHT_PRESETS,
  EDITOR_TAB_SIZES,
  useEditorPrefsStore,
} from "../../stores/editorPrefs";
import { useLayoutStore } from "../../stores/layout";
import { useWebchatStore } from "../../stores/webchat";
import { useTrayQueueStore } from "../../stores/trayQueue";
import { useAgentStore } from "../../stores/agent";
import { useVoiceStore } from "../../stores/voice";
import { useToastStore } from "../../stores/toast";
import { buildSettingsConfig, parseSettingsConfig } from "../../utils/settingsConfig";
import { api } from "../../api/invoke";

const theme = useThemeStore();
const editorPrefs = useEditorPrefsStore();
const layout = useLayoutStore();
const toast = useToastStore();
const webchat = useWebchatStore();
const tray = useTrayQueueStore();
const agent = useAgentStore();
const voiceStore = useVoiceStore();
/** 最近完成任务（老后端可能没有 recent 字段，兜底空数组） */
const recentTasks = computed(() => tray.snapshot.recent || []);

/** 相对时间：刚刚 / N 分钟前 / N 小时前 / 日期 */
function timeAgo(ms: number): string {
  if (!ms) return "";
  const diff = Date.now() - ms;
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  const d = new Date(ms);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

// V9.0 剪贴板侦测范围（后端是唯一执行方，前端只回显与下发）
const CLIP_MODE_KEY = "wte.clipboardMode";
const CLIP_MODES: { value: string; label: string; hint: string }[] = [
  { value: "off", label: "关", hint: "不产生任何剪贴板提示（仍保留序列号探测）" },
  { value: "code", label: "仅代码", hint: "只识别代码与报错堆栈" },
  { value: "code_url", label: "代码+网址", hint: "代码 + http/https 链接" },
  { value: "all", label: "全部", hint: "代码 / 网址 / 长文本 / 截图 OCR（默认）" },
];
const clipMode = ref(localStorage.getItem(CLIP_MODE_KEY) || "all");
function setClipMode(mode: string) {
  clipMode.value = mode;
  localStorage.setItem(CLIP_MODE_KEY, mode);
  api.clipboardModeSet(mode).catch(() => {
    /* 后端不可用（浏览器预览）时只影响范围，不影响其它设置 */
  });
}

// V9.0 通知策略：always（默认）/ fail（仅失败通知）
const NOTIFY_POLICY_KEY = "wte.notifyPolicy";
const NOTIFY_POLICIES: { value: "always" | "fail"; label: string }[] = [
  { value: "always", label: "完成即通知" },
  { value: "fail", label: "仅失败通知" },
];
const notifyPolicyVal = ref<"always" | "fail">(
  localStorage.getItem(NOTIFY_POLICY_KEY) === "fail" ? "fail" : "always",
);
function setNotifyPolicy(v: "always" | "fail") {
  notifyPolicyVal.value = v;
  localStorage.setItem(NOTIFY_POLICY_KEY, v);
}

onMounted(() => {
  void tray.refresh();
  // 后端落盘状态是权威（WebView 数据目录重建时 localStorage 可能丢）
  api
    .clipboardModeGet()
    .then((m) => {
      if (!m) return;
      clipMode.value = m;
      localStorage.setItem(CLIP_MODE_KEY, m);
    })
    .catch(() => {
      /* 浏览器预览 / 单测环境无后端 → 用本地值 */
    });
});

/** 界面字号选项（D7：设置页必须有可调字号控件）
 *  只保留 小 / 标准 / 大 三档：140% 会把整页顶出视口，已去掉。
 *  下限抬到 105%：100% 档设置页高度吃满视口，头部按钮会被顶出屏幕（点不到、关不掉）。 */
const FONT_SCALES: { label: string; hint: string; value: number }[] = [
  { label: "小", hint: "105%", value: 1.05 },
  { label: "标准", hint: "110%", value: 1.1 },
  { label: "大", hint: "125%", value: 1.25 },
];

/** 编辑器字号三档：与默认 12.5 对齐，保证「标准」在默认状态下高亮 */
const EDITOR_FONT_PRESETS: { label: string; hint: string; value: number }[] = [
  { label: "小", hint: "11px", value: 11 },
  { label: "标准", hint: "12.5px", value: 12.5 },
  { label: "大", hint: "14px", value: 14 },
];
/** 行高倍数 → 文案 */
const LINE_HEIGHT_LABELS: Record<number, string> = { 1.2: "紧凑", 1.5: "标准", 1.8: "宽松" };

// ---------- 配置导入 / 导出（只含外观 + 编辑器偏好，不含 Key / 项目文件） ----------
const importInput = ref<HTMLInputElement | null>(null);

function exportConfig() {
  const payload = buildSettingsConfig({
    theme: { mode: theme.mode, accent: theme.accent, uiScale: theme.uiScale },
    editor: {
      fontSize: editorPrefs.fontSize,
      lineHeightRatio: editorPrefs.lineHeightRatio,
      tabSize: editorPrefs.tabSize,
      wordWrap: editorPrefs.wordWrap,
    },
    layout: {
      showCode: layout.showCode,
      showLog: layout.showLog,
      showFiles: layout.showFiles,
      showTerminal: layout.showTerminal,
      showArtifacts: layout.showArtifacts,
      terminalHeight: layout.terminalHeight,
      brainPanelHeight: layout.brainPanelHeight,
    },
  });
  const blob = new Blob([JSON.stringify(payload, null, 2)], {
    type: "application/json;charset=utf-8",
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `WebToExeLhm-设置-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  URL.revokeObjectURL(url);
  toast.push("已导出配置文件到下载目录", 3000);
}

function pickImport() {
  importInput.value?.click();
}

/** 一键恢复默认界面偏好：外观（主题色/字号）+ 编辑器 + 版式布局。
 *  只重置纯前端可视偏好，不动 API Key / 项目 / 挂机授权等安全状态。 */
function resetAllUiPrefs() {
  theme.resetAppearance();
  editorPrefs.reset();
  layout.resetLayout();
  toast.push("已恢复默认界面偏好（外观 / 编辑器 / 布局）", 3200);
}

/** 读取用户选择的 JSON；字段全部经过 parseSettingsConfig 清洗后才应用 */
async function onImportFile(e: Event) {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  // 清空 value：连续导入同一个文件也能再次触发 change
  input.value = "";
  if (!file) return;
  const result = parseSettingsConfig(await file.text());
  if (!result.ok) {
    toast.push(`❌ 导入失败：${result.error}`, 4200);
    return;
  }
  const { theme: t, editor, layout: l } = result.settings;
  theme.setMode(t.mode);
  theme.setAccent(t.accent);
  theme.setUiScale(t.uiScale);
  editorPrefs.apply(editor);
  // 布局：v2 才有；v1 旧文件 l 为 null，不动当前布局（向后兼容）。
  if (l) {
    // 兜底：代码区与日志区不能同时隐藏（否则右栏只剩空白）。
    layout.showCode = l.showCode || (!l.showCode && !l.showLog);
    layout.showLog = l.showLog;
    layout.showFiles = l.showFiles;
    layout.showTerminal = l.showTerminal;
    layout.showArtifacts = l.showArtifacts;
    layout.setTerminalHeight(l.terminalHeight);
    layout.setBrainPanelHeight(l.brainPanelHeight);
  }
  toast.push("✅ 配置已导入并生效", 3200);
}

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
    <details class="license-note" style="margin: 2px 0 16px; padding: 8px 12px; border: 1px solid rgba(148,163,184,.18); border-radius: 10px; font-size: 12px; line-height: 1.7; color: var(--t2);">
      <summary style="cursor: pointer; color: var(--t2);">开源许可声明（第三方组件归属）</summary>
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

    <!-- D7 · 界面与字号：默认折叠（普通设置统一收起，用户点开哪项看哪项） -->
    <details id="set-interface" class="panel">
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

      <!-- 网页配色：默认跟随平台主题（需求：主题文字必须跟随 UI 变换颜色）。
           网页只是插件，默认把平台深浅推给它换肤；用户可关掉让它自己白就白、深就深。 -->
      <div class="font-row theme-color-row">
        <div class="font-label">
          网页跟随平台深色
          <small>默认关闭：中间网页保持站点自己的配色；需要时再打开跟平台一起换肤</small>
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

      <!-- V9.0 侦测范围：只识别你关心的类型（后端按模式过滤，非仅前端隐藏） -->
      <div class="font-row theme-color-row">
        <div class="font-label">
          侦测范围
          <small>关 = 不产生任何提示；仅代码含报错堆栈；代码+网址再加链接；全部含截图 OCR 与长文本</small>
        </div>
        <div class="font-btns" role="group" aria-label="剪贴板侦测范围">
          <button
            v-for="m in CLIP_MODES"
            :key="m.value"
            :class="['font-btn', { active: clipMode === m.value }]"
            :title="m.hint"
            @click="setClipMode(m.value)"
          >
            <b>{{ m.label }}</b>
          </button>
        </div>
      </div>

      <!-- 恢复默认外观：只重置字号与主题色，不动剪贴板 / 挂机等行为开关 -->
      <div class="font-row theme-color-row">
        <div class="font-label">
          恢复默认外观
          <small>界面字号回到标准 110%，主题色回到默认亮蓝</small>
        </div>
        <button class="font-btn" title="恢复默认界面字号与主题色" @click="theme.resetAppearance()">
          <b>恢复默认</b>
        </button>
      </div>
      </div>
    </details>

    <!-- 代码编辑器：字号 / 行高 / Tab / 自动换行，改动实时同步到右侧 Monaco -->
    <details id="set-editor" class="panel">
      <summary class="panel-head">
        <span class="caret">▸</span>
        代码编辑器
      </summary>
      <div class="panel-body font-panel">
        <div class="font-row">
          <div class="font-label">
            编辑器字号
            <small>只影响代码编辑区，不影响界面整体缩放</small>
          </div>
          <div class="font-btns" role="group" aria-label="编辑器字号">
            <button
              v-for="opt in EDITOR_FONT_PRESETS"
              :key="opt.value"
              :class="['font-btn', { active: Math.abs(editorPrefs.fontSize - opt.value) < 0.01 }]"
              :title="`${opt.label}（${opt.hint}）`"
              @click="editorPrefs.setFontSize(opt.value)"
            >
              <b>{{ opt.label }}</b>
              <span>{{ opt.hint }}</span>
            </button>
          </div>
        </div>

        <div class="font-row theme-color-row">
          <div class="font-label">
            行高
            <small>行与行之间的距离，宽松更易读</small>
          </div>
          <div class="font-btns" role="group" aria-label="编辑器行高">
            <button
              v-for="r in EDITOR_LINE_HEIGHT_PRESETS"
              :key="r"
              :class="['font-btn', { active: editorPrefs.lineHeightRatio === r }]"
              :title="`行高 ${Math.round(r * 100)}%`"
              @click="editorPrefs.setLineHeightRatio(r)"
            >
              <b>{{ LINE_HEIGHT_LABELS[r] }}</b>
              <span>{{ Math.round(r * 100) }}%</span>
            </button>
          </div>
        </div>

        <div class="font-row theme-color-row">
          <div class="font-label">
            Tab 宽度
            <small>按 Tab 键插入的空格数</small>
          </div>
          <div class="font-btns" role="group" aria-label="Tab 宽度">
            <button
              v-for="n in EDITOR_TAB_SIZES"
              :key="n"
              :class="['font-btn', { active: editorPrefs.tabSize === n }]"
              @click="editorPrefs.setTabSize(n)"
            >
              <b>{{ n }}</b>
            </button>
          </div>
        </div>

        <div class="font-row theme-color-row">
          <div class="font-label">
            自动换行
            <small>关闭后长代码行横向滚动，不折行</small>
          </div>
          <button
            class="clip-watch-btn"
            :class="{ on: editorPrefs.wordWrap }"
            role="switch"
            :aria-checked="editorPrefs.wordWrap ? 'true' : 'false'"
            :title="editorPrefs.wordWrap ? '当前：开启（点一下关闭）' : '当前：关闭（点一下开启）'"
            @click="editorPrefs.setWordWrap(!editorPrefs.wordWrap)"
          >
            {{ editorPrefs.wordWrap ? "已开启" : "已关闭" }}
          </button>
        </div>

        <div class="font-row theme-color-row">
          <div class="font-label">
            恢复默认编辑器设置
            <small>字号 12.5px / 行高 150% / Tab 4 / 自动换行开启</small>
          </div>
          <button class="font-btn" title="恢复默认编辑器设置" @click="editorPrefs.reset()">
            <b>恢复默认</b>
          </button>
        </div>
        <p class="font-tip">以上设置立即生效并保存到本机，重启后仍保留。</p>
      </div>
    </details>

    <!-- L7 安全红线·挂机授权边界（防线一/四）：开启「托盘挂机」必须先勾选安全协议 -->
    <details id="set-idle" class="panel">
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

        <!-- V9.0 通知策略：完成即通知 / 仅失败通知 -->
        <div class="font-row theme-color-row">
          <div class="font-label">
            完成通知
            <small>「仅失败通知」时成功任务不打扰，失败仍然必弹（编译打包与非编译任务同一策略）</small>
          </div>
          <div class="font-btns" role="group" aria-label="完成通知策略">
            <button
              v-for="p in NOTIFY_POLICIES"
              :key="p.value"
              :class="['font-btn', { active: notifyPolicyVal === p.value }]"
              @click="setNotifyPolicy(p.value)"
            >
              <b>{{ p.label }}</b>
            </button>
          </div>
        </div>

        <!-- V9.0 托盘队列面板：计数 / 最近完成 / 清理（事实来源是后端 tray_queue.json） -->
        <div class="tray-queue">
          <div class="tray-queue-head">
            <b>托盘队列</b>
            <span class="tray-queue-stat">
              运行 {{ tray.snapshot.running }} · 排队 {{ tray.snapshot.queued }} · 已通知 {{ tray.snapshot.finished }}
            </span>
            <button
              class="tray-queue-clear"
              :disabled="!recentTasks.length"
              @click="tray.clear()"
            >
              清理记录
            </button>
          </div>
          <p v-if="!recentTasks.length" class="font-tip">暂无已完成任务记录。</p>
          <ul v-else class="tray-queue-list">
            <li v-for="(t, i) in recentTasks" :key="`${t.atMs}-${i}`">
              <span class="tray-queue-dot" :class="t.ok ? 'ok' : 'err'"></span>
              <span class="tray-queue-label">{{ t.label }}</span>
              <span class="tray-queue-at">{{ timeAgo(t.atMs) }}</span>
            </li>
          </ul>
        </div>
      </div>
    </details>

    <!-- V9.0 圆桌辩论开关（原仅在中栏 ⚔️ 小按钮，入口过深；此处与它状态一致） -->
    <details id="set-debate" open class="panel">
      <summary class="panel-head">
        <span class="caret">▸</span>
        圆桌辩论（多专家交叉质询）
      </summary>
      <div class="panel-body font-panel">
        <div class="font-row theme-color-row">
          <div class="font-label">
            圆桌辩论
            <small>开启后主脑代码先交审查员检阅，通过才编译；过程日志可在扩展中心「圆桌日志」逐条回放</small>
          </div>
          <button
            class="clip-watch-btn"
            :class="{ on: agent.debateUiOn }"
            role="switch"
            :aria-checked="agent.debateUiOn ? 'true' : 'false'"
            :title="agent.debateUiOn ? '当前：开启（点一下关闭）' : '当前：关闭（点一下开启）'"
            @click="agent.toggleDebate()"
          >
            {{ agent.debateUiOn ? "已开启" : "已关闭" }}
          </button>
        </div>
        <p class="font-tip">
          与中栏 ⚔️ 按钮是同一个开关（localStorage 持久化），两处状态实时一致。
        </p>
      </div>
    </details>

    <!-- V9.2 交付前源码审核开关：编译+探针+验收全过后，审查员再读一遍代码查语义缺陷 -->
    <details id="set-source-review" open class="panel">
      <summary class="panel-head">
        <span class="caret">▸</span>
        交付前源码审核（语义正确性复核）
      </summary>
      <div class="panel-body font-panel">
        <div class="font-row theme-color-row">
          <div class="font-label">
            交付前源码审核
            <small>编译、运行探针、逻辑测试、界面验收全过后，审查员再读一遍源码，检查算法对不对、有没有越界/泄漏、需求要素是否真做到；仅严重缺陷才打回（最多 1 轮），轻微问题只记录、不阻断交付</small>
          </div>
          <button
            class="clip-watch-btn"
            :class="{ on: agent.sourceReviewUiOn }"
            role="switch"
            :aria-checked="agent.sourceReviewUiOn ? 'true' : 'false'"
            :title="agent.sourceReviewUiOn ? '当前：开启（点一下关闭）' : '当前：关闭（点一下开启）'"
            @click="agent.toggleSourceReview()"
          >
            {{ agent.sourceReviewUiOn ? "已开启" : "已关闭" }}
          </button>
        </div>
        <p class="font-tip">
          与「圆桌辩论」互补：辩论在编译前查语法硬伤，本审核在验证通过后查动态测试测不出的语义缺陷。
        </p>
      </div>
    </details>

    <details id="set-voice" open class="panel">
      <summary class="panel-head">
        <span class="caret">▸</span>
        L7 语音内核（能听 + 能说）
      </summary>
      <div class="panel-body font-panel">
        <div class="font-row theme-color-row">
          <div class="font-label">
            回复语音播报
            <small>开启后闲聊回合的助手回复用本地 TTS 念出来；关闭则保持纯文字（默认开，用户拍板「回复要说话」）</small>
          </div>
          <button
            class="clip-watch-btn"
            :class="{ on: voiceStore.ttsReplyOn }"
            role="switch"
            :aria-checked="voiceStore.ttsReplyOn ? 'true' : 'false'"
            :title="voiceStore.ttsReplyOn ? '当前：开启（点一下关闭）' : '当前：关闭（点一下开启）'"
            @click="voiceStore.toggleTtsReply()"
          >
            {{ voiceStore.ttsReplyOn ? "已开启" : "已关闭" }}
          </button>
        </div>
        <p class="font-tip">
          「能听」已收敛为全局唯一语音实例（麦克风按钮跨面板互斥）；「能说」用系统本地 TTS，不依赖网络。
        </p>
      </div>
    </details>

    <!-- 配置导入 / 导出：换机迁移外观与编辑器偏好；不含 API Key / 项目文件 -->
    <details id="set-config-io" class="panel">
      <summary class="panel-head">
        <span class="caret">▸</span>
        配置导入 / 导出
      </summary>
      <div class="panel-body font-panel">
        <div class="font-row theme-color-row">
          <div class="font-label">
            备份或迁移外观与布局
            <small>包含主题模式 / 主题色 / 界面字号 / 编辑器字号与换行 / 面板显隐与高度</small>
          </div>
          <div class="font-btns" role="group" aria-label="配置导入导出">
            <button class="font-btn" title="导出为 JSON 文件" @click="exportConfig">
              <b>导出 JSON</b>
            </button>
            <button class="font-btn" title="从 JSON 文件导入" @click="pickImport">
              <b>导入配置</b>
            </button>
            <button class="font-btn" title="外观 / 编辑器 / 布局一键恢复默认" @click="resetAllUiPrefs">
              <b>恢复默认界面</b>
            </button>
          </div>
        </div>
        <input
          ref="importInput"
          class="cfg-file-input"
          type="file"
          accept="application/json,.json"
          @change="onImportFile"
        />
        <p class="font-tip">
          导入会覆盖当前外观、编辑器与面板布局设置，不会触碰 API Key、项目文件、系统环境变量或挂机授权等安全开关；格式不符会在应用前拦下。
        </p>
      </div>
    </details>
  </div>
</template>

<style scoped>
/* 配置导入用的隐藏文件选择框：只由「导入配置」按钮触发 */
.cfg-file-input { display: none; }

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
  font-size: var(--fs-13); line-height: 1.6; color: var(--text-main, #e2e8f0);
}

/* V9.0 托盘队列面板 */
.tray-queue {
  margin-top: 12px; padding: 10px 12px;
  border: 1px solid rgba(148, 163, 184, 0.18);
  border-radius: 9px;
  background: rgba(148, 163, 184, 0.04);
}
.tray-queue-head {
  display: flex; align-items: center; gap: 10px;
  font-size: var(--fs-13); color: var(--text-main, #e2e8f0);
}
.tray-queue-stat { color: var(--t2); font-size: 12px; }
.tray-queue-clear {
  margin-left: auto; padding: 3px 10px;
  border: 1px solid rgba(148, 163, 184, 0.28); border-radius: 7px;
  background: transparent; color: var(--t2); font-size: 12px; cursor: pointer;
}
.tray-queue-clear:disabled { opacity: 0.4; cursor: not-allowed; }
.tray-queue-list {
  list-style: none; margin: 8px 0 0; padding: 0;
  max-height: 180px; overflow-y: auto;
  font-size: 12px;
}
.tray-queue-list li {
  display: flex; align-items: center; gap: 8px;
  padding: 3px 0; color: var(--text-main, #e2e8f0);
}
.tray-queue-dot { width: 7px; height: 7px; border-radius: 50%; flex-shrink: 0; }
.tray-queue-dot.ok { background: #40c87c; }
.tray-queue-dot.err { background: var(--c-alert); }
.tray-queue-label { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tray-queue-at { color: var(--t2); flex-shrink: 0; }
</style>
