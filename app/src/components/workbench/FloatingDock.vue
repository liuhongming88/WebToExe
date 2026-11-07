<script setup lang="ts">
// 中栏网页底部的悬浮控制坞：语音 / 截屏 / 开发闲聊 / 抓取节奏 / 自动编译 / 更多。
// 原生子 Webview 会盖住同矩形内的 HTML，故本组件渲染在网页容器下方的预留条里，绝不与 Webview 重叠。
import { onMounted, onUnmounted, ref } from "vue";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { api } from "../../api/invoke";
import { useAgentStore } from "../../stores/agent";
import { useLogStore } from "../../stores/log";
import { useToastStore } from "../../stores/toast";
import { useWebchatStore, type SpeedMode } from "../../stores/webchat";

const agent = useAgentStore();
const webchat = useWebchatStore();
const log = useLogStore();
const toast = useToastStore();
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

// —— 更多：切换站点 / 刷新网页 / 选图 ——
const moreOpen = ref(false);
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

function onDocClick() {
  speedOpen.value = false;
  moreOpen.value = false;
}
onMounted(() => document.addEventListener("click", onDocClick));
onUnmounted(() => {
  document.removeEventListener("click", onDocClick);
  recognition.value?.stop();
});
</script>

<template>
  <div class="dock" @click.stop>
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
    <!-- 更多 -->
    <div class="dk-wrap">
      <button class="dk-btn" :class="{ open: moreOpen }" title="更多：切换模型 / 刷新网页 / 选图" @click="moreOpen = !moreOpen">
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
        <button class="dk-pop-item" @click="pickAndUpload">🖼️ 选择图片上传</button>
        <button v-if="desktop" class="dk-pop-item" @click="reload">🔄 刷新网页</button>
      </div>
    </div>

    <!-- 语音实时转写浮标 -->
    <div v-if="listening" class="voice-live">
      <span class="vl-dot"></span>
      <span class="vl-text">{{ voiceText || interimText || "正在聆听…" }}</span>
    </div>
  </div>
</template>

<style scoped>
.dock {
  position: relative;
  display: flex; align-items: center; gap: 4px;
  padding: 6px 10px; border-radius: 999px;
  background: rgba(15, 17, 23, 0.55);
  border: 1px solid rgba(255, 255, 255, 0.12);
  backdrop-filter: blur(12px);
  box-shadow: 0 8px 28px rgba(0, 0, 0, 0.45);
  transition: background 0.18s ease, border-color 0.18s ease;
}
.dock:hover { background: rgba(15, 17, 23, 0.97); border-color: rgba(255, 255, 255, 0.22); }
:global(:root[data-theme="light"]) .dock { background: rgba(240, 242, 248, 0.6); border-color: rgba(0, 0, 0, 0.1); }
:global(:root[data-theme="light"]) .dock:hover { background: rgba(240, 242, 248, 0.98); }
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