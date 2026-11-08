<script setup lang="ts">
// 停靠在对话面板底部的横向控制坞：语音 / 截屏 / 开发闲聊 / 抓取节奏 / 自动编译 / 更多。
// 它是中栏 HTML 文档流里的一行（不是悬浮窗），与面板同宽、紧贴原生网页下边框，
// 因此永远不会被 HWND 盖住；3 秒无操作自动收起成一条细杠，悬停立即展开。
// 注意：收起只改透明度、不改高度，避免原生 Webview 反复重设尺寸造成网页闪烁。
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { api } from "../../api/invoke";
import MacroDialog from "../layout/MacroDialog.vue";
import { useAgentStore } from "../../stores/agent";
import { useDiscoverStore } from "../../stores/discover";
import { useLogStore } from "../../stores/log";
import { useMacrosStore, type MacroShortcut } from "../../stores/macros";
import { skillShortLabel, useSkillsStore } from "../../stores/skills";
import { useToastStore } from "../../stores/toast";
import { useWebchatStore, type SpeedMode } from "../../stores/webchat";

const agent = useAgentStore();
const webchat = useWebchatStore();
const log = useLogStore();
const toast = useToastStore();
const discover = useDiscoverStore();
const macros = useMacrosStore();
const skills = useSkillsStore();
const desktop = "__TAURI_INTERNALS__" in window;

// —— 抓取节奏（拟人化延时）——
const SPEED_META: Record<SpeedMode, { label: string; tip: string }> = {
  fast: { label: "极速", tip: "不加延时，抓取判定最快" },
  normal: { label: "正常", tip: "模拟人类节奏，注入后停顿再判定" },
  slow: { label: "慢速演示", tip: "每步约 2 秒，适合录视频看清全过程" },
};
const SPEED_KEYS: SpeedMode[] = ["fast", "normal", "slow"];
const speedOpen = ref(false);
async function chooseSpeed(mode: SpeedMode) {
  speedOpen.value = false;
  if (webchat.speedMode === mode) return;
  await webchat.setSpeedMode(mode);
  log.push("SYS", `抓取节奏已切换：${SPEED_META[mode].label}`, "ok");
}

// —— 开发 / 闲聊 ——
function toggleMode() {
  void agent.setIntentMode(agent.intentMode === "chat" ? "dev" : "chat");
}

// —— 自动编译（托管）——
function toggleAuto() {
  if (agent.auto) {
    agent.pause();
    return;
  }
  void agent.arm(
    "自动编译已开启，等待网页输出代码…",
    "已开启自动编译：网页输出的代码会自动收码 → 编译 → 测试",
  );
}

// —— 截屏 / 选图：直接上传到网页附件区并自动发送 ——
const capturing = ref(false);
async function captureAndUpload() {
  if (capturing.value || webchat.shotBusy) return;
  capturing.value = true;
  const win = desktop ? getCurrentWindow() : null;
  try {
    if (win) {
      await win.minimize();
      await new Promise((r) => setTimeout(r, 350));
    }
    const shot = await api.captureScreen();
    if (win) {
      try {
        await win.unminimize();
        await win.setFocus();
      } catch {
        // 恢复失败不影响上传
      }
    }
    await webchat.sendImage(shot.path, "请参考这张图片，帮我写出对应的程序。");
  } catch (e) {
    toast.push(`截屏失败：${e}`);
  } finally {
    capturing.value = false;
  }
}
async function pickAndUpload() {
  moreOpen.value = false;
  if (webchat.shotBusy) return;
  try {
    const path = await api.pickImage();
    if (!path) return;
    await webchat.sendImage(path, "请参考这张图片，帮我写出对应的程序。");
  } catch (e) {
    toast.push(`选择图片失败：${e}`);
  }
}

// —— 语音：Web Speech API，识别结果累积，停止后整段塞进网页 ——
type SpeechRecognitionLike = {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  maxAlternatives: number;
  onresult: ((e: any) => void) | null;
  onerror: ((e: any) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
};
const speechSupported = ref(
  typeof window !== "undefined" &&
    ("webkitSpeechRecognition" in window || "SpeechRecognition" in window),
);
const listening = ref(false);
const voiceText = ref("");
const recognition = ref<SpeechRecognitionLike | null>(null);

function createRecognition(): SpeechRecognitionLike | null {
  const W: any = window as any;
  const Ctor = W.SpeechRecognition || W.webkitSpeechRecognition;
  if (!Ctor) return null;
  const r: SpeechRecognitionLike = new Ctor();
  r.continuous = true;
  r.interimResults = true;
  r.lang = "zh-CN";
  r.maxAlternatives = 1;
  r.onresult = (e: any) => {
    let finalAdd = "";
    let interim = "";
    for (let i = e.resultIndex; i < e.results.length; i++) {
      if (e.results[i].isFinal) finalAdd += e.results[i][0].transcript;
      else interim += e.results[i][0].transcript;
    }
    if (finalAdd) voiceText.value = (voiceText.value + finalAdd).trim();
    interimText.value = interim;
  };
  r.onerror = (e: any) => {
    if (e?.error === "no-speech" || e?.error === "aborted") {
      listening.value = false;
      return;
    }
    listening.value = false;
    toast.push("语音识别出了点问题，请直接在网页里打字");
  };
  r.onend = () => {
    listening.value = false;
  };
  return r;
}
const interimText = ref("");

async function flushVoice() {
  const text = voiceText.value.trim();
  voiceText.value = "";
  interimText.value = "";
  if (!text) return;
  // 语音是用户主动操作：走与代发相同的路由链路（开发模式自动收码编译，闲聊模式纯聊天）
  const ok = await agent.routeAndSend(text);
  if (!ok) toast.push("语音内容发送失败，请直接在网页里重试");
}

function toggleVoice() {
  if (!speechSupported.value) {
    toast.push("当前环境不支持语音识别，请直接在网页里打字");
    return;
  }
  if (listening.value) {
    recognition.value?.stop();
    listening.value = false;
    void flushVoice();
    return;
  }
  if (!recognition.value) recognition.value = createRecognition();
  if (!recognition.value) {
    toast.push("语音功能未就绪，请重试");
    return;
  }
  voiceText.value = "";
  try {
    recognition.value.start();
    listening.value = true;
  } catch {
    recognition.value.stop();
    setTimeout(() => {
      try {
        recognition.value?.start();
        listening.value = true;
      } catch {
        toast.push("语音启动失败，请重试");
      }
    }, 250);
  }
}

// —— 技能选择：决定代码风格与目标语言（H5 / Python / C++ 控制台 / Qt / GUI）——
const skillOpen = ref(false);
const skillLabel = computed(() =>
  skills.mode === "auto" ? "自动" : skillShortLabel(skills.current) || "技能",
);
async function chooseSkill(name: string) {
  skillOpen.value = false;
  if (!name) {
    skills.selectAuto();
    return;
  }
  const err = await skills.select(name);
  if (err) toast.push(`切换技能失败：${err}`);
}

// —— 更多：切换站点 / 刷新网页 / 选图 / 发现技能 / 自定义指令 ——
const moreOpen = ref(false);
/** 自定义指令弹窗（由控制坞「更多」菜单打开） */
const macroOpen = ref(false);
async function pickSite(siteId: string) {
  moreOpen.value = false;
  agent.pinSite(siteId);
  if (siteId) {
    const err = await webchat.switchSite(siteId);
    if (err) toast.push(`切换站点失败：${err}`);
  }
}
function reload() {
  moreOpen.value = false;
  void webchat.reload();
}

/** 发现技能：打开 Gitee 技能搜索弹窗（弹窗自带隐藏网页逻辑） */
function openDiscover() {
  moreOpen.value = false;
  discover.openModal();
}

/** 自定义指令：打开添加快捷指令弹窗 */
function openMacros() {
  moreOpen.value = false;
  macroOpen.value = true;
}

/** 点击快捷指令：直接把预设 Prompt 发给网页 AI */
async function runMacro(m: MacroShortcut) {
  moreOpen.value = false;
  await macros.apply(m);
}

// —— 停靠栏形态：不再有浮动位置 / 拖拽，始终贴在对话面板底部 ——

// —— 自动收起：鼠标移入或菜单展开时展开，静止 3 秒后收成一条细杠 ——
const hovered = ref(false);
const idle = ref(false);
let idleTimer: ReturnType<typeof setTimeout> | null = null;
const menuOpen = computed(
  () =>
    speedOpen.value ||
    skillOpen.value ||
    moreOpen.value ||
    listening.value ||
    macroOpen.value ||
    discover.open,
);
const dimmed = computed(() => idle.value && !hovered.value && !menuOpen.value);

function poke() {
  idle.value = false;
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    idle.value = true;
  }, 3000);
}
function onEnter() {
  hovered.value = true;
  poke();
}
function onLeave() {
  hovered.value = false;
  poke();
}

watch(menuOpen, () => poke());

// 下拉菜单和语音浮标向上弹出、会伸到网页矩形上方，而原生 Webview 永远压在同矩形 HTML 之上：
// 展开期间必须像弹窗一样临时隐藏网页，否则菜单会被 HWND 盖住（点不到也看不见）。
watch(menuOpen, (open) => {
  void webchat.setOverlay(open);
});

function onDocClick() {
  speedOpen.value = false;
  skillOpen.value = false;
  moreOpen.value = false;
}
onMounted(() => {
  document.addEventListener("click", onDocClick);
  void skills.ensure();
  poke();
});
onUnmounted(() => {
  document.removeEventListener("click", onDocClick);
  if (idleTimer) clearTimeout(idleTimer);
  recognition.value?.stop();
});
</script>

<template>
  <!-- 停靠栏：中栏底部的一行 HTML（与面板同宽），原生网页在其上方，互不遮挡。
       悬停判定放在整条 48px 底边上，鼠标随便落在这一行任何位置都会展开。 -->
  <div
    class="dock-root"
    title="对话面板底部工具栏（悬停展开）"
    @click.stop
    @pointerenter="onEnter"
    @pointerleave="onLeave"
  >
      <div class="dock" :class="{ dimmed }">
    <!-- 语音 -->
    <button
      class="dk-btn"
      :class="{ listening }"
      :title="listening ? '停止录音并发送' : '语音输入：说话后点一下停止，文字自动塞进网页'"
      @click="toggleVoice"
    >
      <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
        <rect x="9" y="3" width="6" height="11" rx="3" />
        <path d="M5 11a7 7 0 0 0 14 0M12 18v3" />
      </svg>
    </button>
    <!-- 截屏 -->
    <button class="dk-btn" :disabled="capturing || webchat.shotBusy" title="截屏并上传到网页" @click="captureAndUpload">
      <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
        <path d="M4 8h3l2-3h6l2 3h3v11H4z" />
        <circle cx="12" cy="13" r="3.5" />
      </svg>
    </button>
    <span class="dk-sep"></span>
    <!-- 开发 / 闲聊 -->
    <button
      class="dk-btn mode"
      :class="{ chat: agent.intentMode === 'chat' }"
      :title="agent.intentMode === 'chat' ? '当前：闲聊模式（点击切回开发）' : '当前：开发模式（点击切到闲聊）'"
      @click="toggleMode"
    >
      <svg v-if="agent.intentMode !== 'chat'" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
        <path d="M14.5 4l5.5 5.5-9 9L5.5 13zM4 20l3-1-2-2z" />
        <path d="M13 6l5 5" />
      </svg>
      <svg v-else viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
        <path d="M4 5h16v10h-8l-5 4v-4H4z" />
      </svg>
      <span class="dk-label">{{ agent.intentMode === "chat" ? "闲聊" : "开发" }}</span>
    </button>
    <!-- 抓取节奏 -->
    <div class="dk-wrap">
      <button class="dk-btn" :class="{ open: speedOpen }" :title="`抓取节奏：${SPEED_META[webchat.speedMode].label}`" @click="speedOpen = !speedOpen">
        <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
          <path d="M13 3L5 13h6l-1 8 8-10h-6z" />
        </svg>
      </button>
      <div v-if="speedOpen" class="dk-pop">
        <div class="dk-pop-head">抓取节奏</div>
        <button
          v-for="k in SPEED_KEYS"
          :key="k"
          class="dk-pop-item"
          :class="{ active: webchat.speedMode === k }"
          :title="SPEED_META[k].tip"
          @click="chooseSpeed(k)"
        >
          {{ webchat.speedMode === k ? "✓ " : "" }}{{ SPEED_META[k].label }}
        </button>
      </div>
    </div>
    <!-- 自动编译 -->
    <button
      class="dk-btn auto"
      :class="{ on: agent.auto }"
      :title="agent.auto ? '自动编译已开启（点击暂停接管）' : '开启自动编译：抓到代码自动编译运行'"
      @click="toggleAuto"
    >
      <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
        <rect x="5" y="8" width="14" height="11" rx="2" />
        <path d="M12 8V4M9 4h6M9 13h.01M15 13h.01M9 16h6" />
      </svg>
      <span class="dk-dot" :class="{ on: agent.auto }"></span>
    </button>
    <span class="dk-sep"></span>
    <!-- 技能选择：紧贴「更多」左侧，决定代码风格与落盘语言 -->
    <div class="dk-wrap">
      <button
        class="dk-btn skill"
        :class="{ open: skillOpen }"
        :title="`技能：${skills.currentTitle}（点击切换）`"
        @click.stop="skillOpen = !skillOpen"
      >
        <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
          <path d="M12 3.5l1.7 4.1L18 9.3l-4.3 1.7L12 15l-1.7-4L6 9.3l4.3-1.7z" />
          <path d="M18 15.5l.8 1.9 1.9.8-1.9.8-.8 1.9-.8-1.9-1.9-.8 1.9-.8z" />
        </svg>
        <span class="dk-label">{{ skillLabel }}</span>
      </button>
      <div v-if="skillOpen" class="dk-pop wide">
        <div class="dk-pop-head">技能 / 目标语言</div>
        <button
          class="dk-pop-item"
          :class="{ active: skills.mode === 'auto' }"
          title="按需求与抓到的代码自动判断 C++ / Python / H5"
          @click="chooseSkill('')"
        >
          🤖 自动识别（按需求判断）
        </button>
        <div class="dk-pop-sep"></div>
        <button
          v-for="s in skills.list"
          :key="s.name"
          class="dk-pop-item"
          :class="{ active: skills.mode !== 'auto' && skills.current === s.name }"
          :title="s.title"
          @click="chooseSkill(s.name)"
        >
          {{ skills.mode !== "auto" && skills.current === s.name ? "✓ " : "" }}{{ s.title }}
        </button>
      </div>
    </div>
    <!-- 更多 -->
    <div class="dk-wrap">
      <button class="dk-btn" :class="{ open: moreOpen }" title="更多：切换模型 / 技能 / 自定义指令 / 刷新网页 / 选图" @click="moreOpen = !moreOpen">
        <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor">
          <circle cx="5" cy="12" r="2" /><circle cx="12" cy="12" r="2" /><circle cx="19" cy="12" r="2" />
        </svg>
      </button>
      <div v-if="moreOpen" class="dk-pop wide">
        <div class="dk-pop-head">切换网页模型 · 当前 {{ webchat.currentSiteName }}</div>
        <button class="dk-pop-item" :class="{ active: !agent.pinnedSite }" @click="pickSite('')">Auto（智能路由）</button>
        <button
          v-for="s in webchat.sites"
          :key="s.id"
          class="dk-pop-item"
          :class="{ active: webchat.currentSite === s.id }"
          @click="pickSite(s.id)"
        >
          {{ s.name }}
        </button>
        <div class="dk-pop-sep"></div>
        <div class="dk-pop-head">技能与快捷指令</div>
        <button class="dk-pop-item" @click="openDiscover">🧩 发现技能</button>
        <button class="dk-pop-item" @click="openMacros">⌨ 自定义指令</button>
        <button
          v-for="m in macros.items"
          :key="m.id"
          class="dk-pop-item macro"
          :title="m.prompt"
          @click="runMacro(m)"
        >
          ⚡ {{ m.label }}
        </button>
        <div class="dk-pop-sep"></div>
        <button class="dk-pop-item" @click="pickAndUpload">🖼️ 选择图片上传</button>
        <button v-if="desktop" class="dk-pop-item" @click="reload">🔄 刷新网页</button>
      </div>
    </div>

    <!-- 语音实时转写浮标 -->
    <div v-if="listening" class="voice-live">
      <span class="vl-dot"></span>
      <span class="vl-text">{{ voiceText || interimText || "正在聆听…" }}</span>
    </div>

    <!-- 收起态提示：一条居中的细杠（始终占位，切换只用透明度，不改布局高度） -->
    <span class="dock-grip" :class="{ show: dimmed }" aria-hidden="true">
      <i></i><i></i><i></i>
    </span>
      </div>
    </div>

  <!-- 添加快捷指令弹窗（Teleport 到 body，自带隐藏原生网页逻辑） -->
  <MacroDialog :open="macroOpen" @close="macroOpen = false" />
</template>

<style scoped>
/* 停靠栏：中栏文档流里的一行，与面板同宽。
   高度固定不变 —— 收起/展开只切换透明度，绝不改变布局，
   否则每次悬停都会触发原生 Webview 重设尺寸，反而造成网页闪烁。 */
.dock-root {
  flex-shrink: 0;
  display: flex; align-items: center; justify-content: center;
  width: 100%; height: 48px;
  background: var(--bg-base);
  border-top: 1px solid var(--border-color);
  pointer-events: auto;
}
.dock {
  position: relative;
  display: flex; align-items: center; gap: 4px;
  padding: 0 6px;
  border-radius: 999px;
  background: transparent;
  pointer-events: auto;
  user-select: none;
  touch-action: none;
}
.dock * { user-select: none; }
/* 悬停或菜单展开时展开；静止 3 秒后收起，只留一条居中细杠（高度不变，不推挤网页） */
.dock .dk-btn, .dock .dk-sep, .dock .dk-wrap { transition: opacity 0.18s ease; }
.dock.dimmed .dk-btn,
.dock.dimmed .dk-sep,
.dock.dimmed .dk-wrap { opacity: 0; pointer-events: none; }
/* 收起态：留一条居中的细杠作为「这里可以展开」的提示，鼠标进入整条底边即展开 */
/* 细杠必须常驻 DOM 且不改变按钮占位，展开/收起只做透明度切换 */
.dock-grip {
  position: absolute; left: 50%; top: 50%; transform: translate(-50%, -50%);
  display: flex; align-items: center; justify-content: center; gap: 5px;
  width: 64px; height: 22px; border-radius: 999px;
  background: var(--bg-elevated); border: 1px solid var(--border-color);
  opacity: 0; pointer-events: none;
  transition: opacity 0.18s ease;
}
.dock-grip.show { opacity: 1; }
.dock-grip i {
  width: 4px; height: 4px; border-radius: 50%;
  background: var(--text-muted);
}
.dk-btn {
  position: relative;
  width: 36px; height: 36px; flex-shrink: 0;
  display: flex; align-items: center; justify-content: center; gap: 4px;
  border: none; border-radius: 999px; cursor: pointer;
  background: transparent; color: #e8eaf2;
  transition: background 0.15s, color 0.15s;
}
:global(:root[data-theme="light"]) .dk-btn { color: #2a2f3a; }
.dk-btn:hover:not(:disabled) { background: rgba(255, 255, 255, 0.14); }
.dk-btn:disabled { opacity: 0.4; cursor: not-allowed; }
.dk-btn.open { background: rgba(255, 255, 255, 0.18); color: #fff; }
.dk-btn.mode { width: auto; padding: 0 12px; }
.dk-label { font-size: 12px; font-weight: 600; }
/* 技能按钮：图标 + 极简短名，超长省略并保留 Tooltip 完整标题 */
.dk-btn.skill { width: auto; max-width: 118px; padding: 0 10px; gap: 5px; }
.dk-btn.skill .dk-label {
  max-width: 72px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.dk-btn.mode.chat { color: #7cc7ff; }
.dk-btn.listening { color: #ff6b6b; background: rgba(255, 107, 107, 0.18); animation: dk-pulse 1.1s ease-in-out infinite; }
@keyframes dk-pulse { 50% { background: rgba(255, 107, 107, 0.34); } }
.dk-btn.auto.on { color: #3ddc97; }
.dk-dot { position: absolute; top: 6px; right: 6px; width: 6px; height: 6px; border-radius: 50%; background: #6b7280; }
.dk-dot.on { background: #3ddc97; box-shadow: 0 0 6px #3ddc97; }
.dk-sep { width: 1px; height: 22px; margin: 0 2px; background: rgba(255, 255, 255, 0.16); flex-shrink: 0; }
.dk-wrap { position: relative; }
.dk-pop {
  position: absolute; bottom: calc(100% + 10px); left: 50%; transform: translateX(-50%);
  z-index: 80; min-width: 160px; display: flex; flex-direction: column; gap: 1px;
  padding: 4px; background: var(--bg-elevated);
  border: 1px solid var(--border-color); border-radius: 8px;
  box-shadow: 0 10px 30px rgba(0, 0, 0, 0.5);
}
.dk-pop.wide { min-width: 220px; max-height: 320px; overflow-y: auto; }
.dk-pop-head { padding: 5px 10px 7px; font-size: 11px; color: var(--text-muted); }
.dk-pop-item {
  text-align: left; white-space: nowrap; font-size: 12.5px; padding: 8px 10px;
  border: none; border-radius: 5px; background: transparent; color: var(--text-main); cursor: pointer;
}
.dk-pop-item:hover { background: var(--bg-panel); }
.dk-pop-item.active { background: rgba(110, 168, 254, 0.14); color: var(--accent); }
.dk-pop-sep { height: 1px; margin: 3px 2px; background: var(--border-color); }
.voice-live {
  position: absolute; bottom: calc(100% + 12px); left: 50%; transform: translateX(-50%);
  display: flex; align-items: center; gap: 8px; max-width: 320px;
  padding: 8px 14px; border-radius: 10px;
  background: rgba(15, 17, 23, 0.95); border: 1px solid rgba(255, 107, 107, 0.4);
  color: #e8eaf2; font-size: 12.5px; box-shadow: 0 8px 24px rgba(0, 0, 0, 0.5);
}
.vl-dot { width: 8px; height: 8px; border-radius: 50%; background: #ff6b6b; flex-shrink: 0; animation: dk-pulse 1.1s infinite; }
.vl-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
</style>