<script setup lang="ts">
// 中间栏底部对话窗口：气泡区可滚动，输入框永远固定在底部。
// 输入直接走 agent.routeAndSend（和日志面板发送是同一条链路），
// AI 的完整回复由桥接层 web-ai-reply 事件回传，这里用 Markdown 渲染气泡。
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import type { Ref } from "vue";
import MarkdownIt from "markdown-it";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { api } from "../../api/invoke";
import { useAgentStore, splitRequirements, isChitchat } from "../../stores/agent";
import { useBuildStore } from "../../stores/build";
import { useChatStore } from "../../stores/chat";
import { useDiscoverStore } from "../../stores/discover";
import { useProjectStore } from "../../stores/project";
import { useSkillsStore } from "../../stores/skills";
import { useToastStore } from "../../stores/toast";
import { useWebchatStore } from "../../stores/webchat";

const agent = useAgentStore();
const build = useBuildStore();
const chat = useChatStore();

/** 清空对话：清本地气泡 + 右侧网页新建对话（唯一允许触发新建对话的入口之一） */
function clearAll() {
  chat.clear();
  void agent.ensureFreshChat();
  toast.push("已清空对话，右侧网页已新建对话。");
}

const discover = useDiscoverStore();
const project = useProjectStore();
const skills = useSkillsStore();
const toast = useToastStore();
const webchat = useWebchatStore();

/** Markdown 渲染：html:false 防 XSS（AI 回复不可信），链接统一拦截走系统浏览器 */
const md = new MarkdownIt({ html: false, linkify: true, breaks: true });
function renderMd(text: string): string {
  return md.render(text);
}

/** 气泡里的链接点击：不在应用内跳转，交给系统默认浏览器 */
function onBubbleClick(e: MouseEvent) {
  const a = (e.target as HTMLElement).closest("a");
  if (!a) return;
  e.preventDefault();
  const href = a.getAttribute("href");
  if (href && /^https?:\/\//i.test(href)) void api.openUrl(href).catch(() => {});
}

/** 草稿放在 store 里：左侧自定义快捷键点击后可「一键填入预设指令」 */
const draft = computed({
  get: () => chat.draft,
  set: (v: string) => (chat.draft = v),
});
const box = ref<HTMLElement | null>(null);
const stick = ref(true);
const sending = ref(false);

/** 只渲染用户与 AI 气泡；status 类气泡统一由底部状态条展示 */
const visibleBubbles = computed(() => chat.bubbles.filter((b) => b.role !== "status"));
/** 最新一条气泡的文本长度：AI 流式续写时原地改 text，length 不变，靠它触发滚动 */
const lastBubbleLen = computed(() => {
  const bs = visibleBubbles.value;
  return bs.length ? bs[bs.length - 1].text.length : 0;
});

/** 队列模式进行中：输入框保持可用，新需求追加到队尾 */
const queueActive = computed(() => agent.queue.length > 0);
/** 已截屏/选好待发送的图片：可以不带文字直接发送 */
const pendingShot = ref<{ path: string; name: string; preview: string } | null>(null);
const shotPending = computed(() => Boolean(pendingShot.value));
const canSend = computed(
  () =>
    (Boolean(draft.value.trim()) || shotPending.value) &&
    !sending.value &&
    !agent.routing &&
    // 闲聊模式不占用开发流水线：编译/接管进行中也能继续聊
    (agent.intentMode === "chat" || queueActive.value || (!agent.auto && !build.busy)),
);

/** 只有停在底部时才自动跟随新气泡，避免抢走用户正在翻看的位置 */
function onScroll() {
  const el = box.value;
  if (!el) return;
  stick.value = el.scrollHeight - el.scrollTop - el.clientHeight <= 8;
}

// 新气泡出现 / AI 流式续写时，若用户停在底部就跟着滚到最新一条
watch(
  [() => chat.bubbles.length, lastBubbleLen],
  async () => {
    await nextTick();
    if (box.value && stick.value) box.value.scrollTop = box.value.scrollHeight;
  },
);

/** 发送：闲聊模式原样发给豆包；开发模式编号多段需求自动排队 */
async function dispatch() {
  if (!canSend.value) return;
  // 有截屏/选图：先把图片连同文字一起发给网页 AI，成功后清空草稿与附件
  if (pendingShot.value) {
    const shot = pendingShot.value;
    const prompt = draft.value.trim() || "请参考这张图片，帮我写出对应的程序。";
    sending.value = true;
    try {
      const ok = await webchat.sendImage(shot.path, prompt);
      if (!ok) return;
      if (agent.intentMode === "chat") chat.push("user", prompt);
      draft.value = "";
      pendingShot.value = null;
    } finally {
      sending.value = false;
    }
    return;
  }
  // 闲聊模式：整段原文直接发豆包，不拆需求、不进队列、不抓码不编译
  if (agent.intentMode === "chat") {
    // 平台代发时桥接会抑制 user-prompt 事件，用户气泡要自己补，中栏才看得到自己说的话
    chat.push("user", draft.value.trim());
    sending.value = true;
    try {
      const ok = await agent.routeAndSend(draft.value);
      if (ok) draft.value = "";
    } finally {
      sending.value = false;
    }
    return;
  }
  // 没有项目目录时也能聊：走纯聊天链路，AI 回复直接进气泡，不写盘、不编译
  const items = splitRequirements(draft.value);
  if (!items.length) return;
  // 意图拦截：开发模式下发纯闲聊只提示建议，尊重用户选择照常执行
  if (items.length === 1 && isChitchat(items[0])) {
    toast.push("检测到闲聊内容：切到【闲聊】模式体验更顺~");
  }
  if (queueActive.value) {
    agent.appendQueue(items);
    draft.value = "";
    return;
  }
  sending.value = true;
  try {
    const ok = items.length > 1 ? await agent.enqueue(items) : await agent.routeAndSend(items[0]);
    if (ok) draft.value = "";
  } finally {
    sending.value = false;
  }
}

// ---------- 对话框工具条：按使用顺序排列（素材 → 授权 → 技能/插件 → 讨论 → 模型 → 发送） ----------
type MenuName = "plus" | "perm" | "skill" | "model";
const menu = ref<MenuName | null>(null);
// 四个弹窗的触发锚点（.wrap）ref，用于把弹窗 Teleport 到 body 后用 fixed 定位
const plusWrap = ref<HTMLElement | null>(null);
const permWrap = ref<HTMLElement | null>(null);
const skillWrap = ref<HTMLElement | null>(null);
const modelWrap = ref<HTMLElement | null>(null);
const wrapMap: Record<MenuName, Ref<HTMLElement | null>> = {
  plus: plusWrap, perm: permWrap, skill: skillWrap, model: modelWrap,
};
/** 弹窗在 body 下的 fixed 定位：顶部贴齐锚点上方 8px，右对齐锚点右边 */
const popTick = ref(0); // 滚动/缩放时自增，强制 popStyle 重新读取 getBoundingClientRect
const popStyle = computed(() => {
  popTick.value; // 依赖：scroll/resize 时触发重算
  const w = wrapMap[menu.value!]?.value;
  if (!w) return { display: "none" };
  const r = w.getBoundingClientRect();
  return {
    position: "fixed" as const,
    top: `${r.top - 8}px`,
    right: `${window.innerWidth - r.right}px`,
    zIndex: 9999,
    transform: "translateY(-100%)",
  };
});
function onPopReposition() {
  if (menu.value) popTick.value++;
}
function toggleMenu(m: MenuName) {
  menu.value = menu.value === m ? null : m;
}
function onDocClick() {
  menu.value = null;
  ctx.value = null;
}

// ---------- 右键菜单：复制 / 粘贴 / 清除 ----------
const ctx = ref<{ x: number; y: number } | null>(null);
/** 右键弹出菜单：贴边时向内回弹，避免菜单被窗口边缘裁掉 */
function openCtxMenu(e: MouseEvent) {
  const w = 150;
  const h = 108;
  ctx.value = {
    x: Math.max(4, Math.min(e.clientX, window.innerWidth - w - 8)),
    y: Math.max(4, Math.min(e.clientY, window.innerHeight - h - 8)),
  };
}
/** 复制：优先复制选中的气泡文字，没有选中就复制输入框内容 */
async function ctxCopy() {
  ctx.value = null;
  const selected = window.getSelection()?.toString() ?? "";
  const text = selected.trim() ? selected : draft.value;
  if (!text.trim()) {
    toast.push("没有可复制的内容，请先选中文字或输入内容");
    return;
  }
  try {
    await navigator.clipboard.writeText(text);
    toast.push("已复制到剪贴板");
  } catch {
    toast.push("复制失败，请选中文字后按 Ctrl+C");
  }
}
/** 粘贴：读取剪贴板并追加到输入框末尾 */
async function ctxPaste() {
  ctx.value = null;
  try {
    const text = await navigator.clipboard.readText();
    if (!text) {
      toast.push("剪贴板里没有文字");
      return;
    }
    draft.value = draft.value ? draft.value + text : text;
  } catch {
    toast.push("无法读取剪贴板，请点输入框按 Ctrl+V 粘贴");
  }
}
/** 清除：清空气泡并在右侧网页新建对话（原扫把按钮的功能） */
function ctxClear() {
  ctx.value = null;
  if (!chat.bubbles.length) {
    toast.push("对话已经是空的");
    return;
  }
  clearAll();
}

const accessLabel = computed(() => (project.root ? "完全访问" : "未授权"));
/** 模型按钮：空 = 自动切换（智能路由），否则显示手动指定的站点名 */
const modelLabel = computed(() => {
  if (!agent.pinnedSite) return "自动切换";
  return webchat.sites.find((s) => s.id === agent.pinnedSite)?.name ?? agent.pinnedSite;
});
/** 输入框提示：开发模式给具体例子，闲聊模式换成轻松口吻 */
const inputPlaceholder = computed(() =>
  agent.intentMode === "chat"
    ? "随便聊聊吧，说说你的想法或问题～"
    : "描述你想做的软件，例如：用 C++ 写一个贪吃蛇游戏",
);

async function pickDir() {
  menu.value = null;
  await project.pick();
}
function shotToCode() {
  menu.value = null;
  void webchat.sendScreenshot();
}
async function chooseSkill(name: string) {
  menu.value = null;
  if (name === skills.current && !skills.isAuto) return;
  const err = await skills.select(name);
  toast.push(err ? `切换技能失败：${err}` : `已挂载技能：${skills.currentTitle}`);
}
function chooseAutoSkill() {
  menu.value = null;
  if (skills.isAuto) return;
  skills.selectAuto();
  toast.push("已切换到自动识别技能");
}
async function pickModel(siteId: string) {
  menu.value = null;
  agent.pinSite(siteId);
  if (siteId && webchat.currentSite !== siteId) {
    const err = await webchat.switchSite(siteId);
    if (err) toast.push(`切换模型失败：${err}`);
  }
}
/** ＋菜单里的「插件市场」 */
function openDiscover() {
  menu.value = null;
  discover.openModal();
}
/** ＋菜单里的「华山论剑」：多智体辩论开关 */
function toggleDebate() {
  menu.value = null;
  agent.toggleDebate();
}

// —— 相机：左键一键截屏放入输入框；右键打开目录选本地图片 ——
const DESKTOP = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
const capturing = ref(false);

async function captureToComposer() {
  if (capturing.value || webchat.shotBusy) return;
  capturing.value = true;
  const win = DESKTOP ? getCurrentWindow() : null;
  try {
    // 先最小化自己，避免截到 WebToExe 界面；截完立刻恢复
    if (win) {
      await win.minimize();
      await new Promise((r) => setTimeout(r, 350));
    }
    const shot = await api.captureScreen();
    pendingShot.value = { path: shot.path, preview: shot.preview, name: "截屏.png" };
    toast.push("截屏完成，已放入输入框，点发送即可上传");
  } catch (e) {
    toast.push(`截屏失败：${e}`);
  } finally {
    capturing.value = false;
    if (win) {
      try {
        await win.unminimize();
        await win.setFocus();
      } catch {
        // 窗口恢复失败不影响截图结果
      }
    }
  }
}

async function pickShotToComposer() {
  if (capturing.value || webchat.shotBusy) return;
  try {
    const path = await api.pickImage();
    if (!path) return;
    pendingShot.value = {
      path,
      preview: "",
      name: path.split(/[\\/]/).pop() || "图片",
    };
    toast.push("图片已放入输入框，点发送即可上传");
  } catch (e) {
    toast.push(`选择图片失败：${e}`);
  }
}

// —— 录音：Web Speech API（Tauri/WebView2 原生支持），识别结果直接写入草稿 ——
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
    for (let i = e.resultIndex; i < e.results.length; i++) {
      if (e.results[i].isFinal) finalAdd += e.results[i][0].transcript;
    }
    if (finalAdd) draft.value = (draft.value + finalAdd).trim();
  };
  r.onerror = (e: any) => {
    if (e?.error === "no-speech" || e?.error === "aborted") {
      listening.value = false;
      return;
    }
    listening.value = false;
    toast.push("语音识别出了点问题，请直接打字");
  };
  r.onend = () => {
    listening.value = false;
  };
  return r;
}

function toggleVoice() {
  if (!speechSupported.value) {
    toast.push("当前环境不支持语音识别，请直接打字");
    return;
  }
  if (listening.value) {
    recognition.value?.stop();
    return;
  }
  if (!recognition.value) recognition.value = createRecognition();
  if (!recognition.value) {
    toast.push("语音功能未就绪，请重试");
    return;
  }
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

onMounted(() => {
  document.addEventListener("click", onDocClick);
  window.addEventListener("scroll", onPopReposition, true);
  window.addEventListener("resize", onPopReposition);
  void chat.hook();
  void webchat.ensureSites();
  void skills.ensure();
});
onUnmounted(() => {
  document.removeEventListener("click", onDocClick);
  window.removeEventListener("scroll", onPopReposition, true);
  window.removeEventListener("resize", onPopReposition);
  recognition.value?.stop();
});
</script>

<template>
  <div class="chat-dock" @contextmenu.prevent="openCtxMenu">
    <div ref="box" class="stream" @scroll.passive="onScroll">
      <div v-for="b in visibleBubbles" :key="b.id" class="row" :class="b.role">
        <!-- AI 气泡按 Markdown 渲染（v-html 内容由 markdown-it 转义，html:false 不执行原始标签） -->
        <div
          v-if="b.role === 'ai'"
          class="bubble md"
          @click="onBubbleClick"
          v-html="renderMd(b.text)"
        ></div>
        <div v-else class="bubble">{{ b.text }}</div>
      </div>
    </div>

    <!-- 底部状态条：chat.status（网页实时事件）优先，否则显示 agent 状态机文案 -->
    <div class="status-bar" :class="{ busy: agent.phase !== 'idle' }">
      <span class="dot"></span>
      <span class="txt">{{ chat.status || agent.status }}</span>
    </div>

    <div class="composer">
      <div class="box">
        <!-- 待发送图片：截屏/选图后贴在这里，发送时随消息上传到网页 AI -->
        <div v-if="pendingShot" class="shot-pending">
          <img v-if="pendingShot.preview" class="shot-thumb" :src="pendingShot.preview" alt="待发送图片" />
          <svg v-else viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
            <path d="M3 8h4l2-2h6l2 2h4v11H3z" />
            <circle cx="12" cy="13" r="3.2" />
          </svg>
          <span class="shot-name">{{ pendingShot.name }}</span>
          <span class="shot-tip">发送时上传到网页</span>
          <button class="shot-remove" title="移除图片" @click="pendingShot = null">✕</button>
        </div>
        <textarea
          v-model="draft"
          class="input"
          rows="1"
          spellcheck="false"
          :placeholder="inputPlaceholder"
          :disabled="!queueActive && (agent.auto || build.busy || agent.routing)"
          @keydown.enter.exact.prevent="dispatch"
        ></textarea>
        <div class="toolbar">
          <!-- 按操作顺序：① 素材 ② 授权 ③ 截图/录音 ④ 技能 ⑤ 模型 ⑥ 发送 ⑦ 开发/闲聊 -->
          <div class="tb-left">
            <div class="wrap" ref="plusWrap">
              <button
                class="chip"
                :class="{ open: menu === 'plus' }"
                title="添加：项目目录、图片转代码、插件市场、华山论剑"
                @click.stop="toggleMenu('plus')"
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
                  <path d="M12 5v14M5 12h14" />
                </svg>
              </button>
              <Teleport to="body">
                <div v-if="menu === 'plus'" class="pop" :style="popStyle" @click.stop>
                <button class="pop-item" @click="pickDir">打开项目目录</button>
                <button class="pop-item" @click="shotToCode">图片转代码</button>
                <div class="pop-sep"></div>
                <button class="pop-item" @click="openDiscover">插件市场</button>
                <button
                  class="pop-item"
                  :class="{ active: agent.debateUiOn }"
                  :title="agent.debateUiOn ? '华山论剑已开启：代码先经审查员检阅' : '开启华山论剑：编译前先审查代码'"
                  @click="toggleDebate"
                >
                  {{ agent.debateUiOn ? "✓ " : "" }}华山论剑
                </button>
              </div>
              </Teleport>
            </div>

            <div class="wrap" ref="permWrap">
              <button
                class="chip perm"
                :class="{ warn: !project.root, open: menu === 'perm' }"
                :title="project.root || '未选择项目目录：AI 无法写入代码与编译'"
                @click.stop="toggleMenu('perm')"
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M12 3l7 3v6c0 4.4-3 7.6-7 9-4-1.4-7-4.6-7-9V6l7-3z" />
                </svg>
              </button>
              <Teleport to="body">
              <div v-if="menu === 'perm'" class="pop" :style="popStyle" @click.stop>
                <div class="pop-head">项目目录访问权限</div>
                <div class="pop-path">
                  {{ project.root || "未选择目录，AI 无法写入代码与编译" }}
                </div>
                <button class="pop-item" @click="pickDir">
                  {{ project.root ? "更换项目目录" : "选择项目目录" }}
                </button>
              </div>
              </Teleport>
            </div>

            <button
              class="chip"
              :disabled="webchat.shotBusy || capturing"
              title="左键：一键截屏并放入输入框；右键：打开目录选择本地图片"
              @click="void captureToComposer()"
              @contextmenu.prevent="void pickShotToComposer()"
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                <path d="M3 8h4l2-2h6l2 2h4v11H3z" />
                <circle cx="12" cy="13" r="3.2" />
              </svg>
            </button>
            <button
              class="chip"
              :class="{ rec: listening }"
              :title="speechSupported ? '语音输入：说需求，自动写进输入框' : '当前环境不支持语音识别'"
              @click="toggleVoice"
            >
              <svg v-if="!listening" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round">
                <path d="M12 4a3 3 0 0 0-3 3v4a3 3 0 0 0 6 0V7a3 3 0 0 0-3-3z" />
                <path d="M6 11a6 6 0 0 0 12 0M12 17v3" />
              </svg>
              <svg v-else viewBox="0 0 24 24" fill="currentColor" stroke="none">
                <rect x="8" y="8" width="8" height="8" rx="1.5" />
              </svg>
            </button>

            <div class="wrap" ref="skillWrap">
              <button
                class="chip"
                :class="{ open: menu === 'skill' }"
                :title="skills.isAuto ? `当前技能：自动识别` : `当前技能：${skills.currentTitle}`"
                @click.stop="toggleMenu('skill')"
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M11 3l1.7 4.3L17 9l-4.3 1.7L11 15l-1.7-4.3L5 9l4.3-1.7L11 3z" />
                  <path d="M18 14l.9 2.2 2.1.8-2.1.8-.9 2.2-.9-2.2-2.1-.8 2.1-.8.9-2.2z" />
                </svg>
              </button>
              <Teleport to="body">
              <div v-if="menu === 'skill'" class="pop" :style="popStyle" @click.stop>
                <button
                  class="pop-item"
                  :class="{ active: skills.isAuto }"
                  @click="chooseAutoSkill"
                >
                  {{ skills.isAuto ? "✓ " : "" }}自动识别
                </button>
                <div class="pop-sep"></div>
                <div v-if="!skills.list.length" class="pop-empty">暂无技能</div>
                <button
                  v-for="s in skills.list"
                  :key="s.name"
                  class="pop-item"
                  :class="{ active: !skills.isAuto && s.name === skills.current }"
                  :title="s.description || s.name"
                  @click="chooseSkill(s.name)"
                >
                  {{ !skills.isAuto && s.name === skills.current ? "✓ " : "" }}{{ s.title }}
                </button>
                <div class="pop-sep"></div>
                <button class="pop-item" @click="menu = null; discover.openModal()">
                  发现更多技能
                </button>
              </div>
              </Teleport>
            </div>

          </div>

          <div class="tb-right">
            <div class="wrap" ref="modelWrap">
              <button
                class="chip model"
                :class="{ open: menu === 'model' }"
                :title="agent.pinnedSite ? `手动指定模型：${modelLabel}` : '自动切换：按需求智能路由到最合适的模型'"
                @click.stop="toggleMenu('model')"
              >
                <span class="model-name">{{ agent.pinnedSite ? modelLabel : "Auto" }}</span>
                <svg class="caret" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round">
                  <path d="M6 9l6 6 6-6" />
                </svg>
              </button>
              <Teleport to="body">
              <div v-if="menu === 'model'" class="pop model-pop" :style="popStyle" @click.stop>
                <div class="pop-head">
                  <span>网页模型</span>
                  <span class="pop-status" :class="{ live: webchat.mounted }">
                    ● {{ webchat.currentSiteName }}{{ webchat.mounted ? "已连接" : "未连接" }}
                  </span>
                </div>
                <button
                  class="pop-item model-item"
                  :class="{ active: !agent.pinnedSite }"
                  @click="pickModel('')"
                >
                  <span class="mi-name">{{ !agent.pinnedSite ? "✓ " : "" }}Auto（智能路由）</span>
                  <span class="mi-meta">按需求自动选择最合适的网页 AI</span>
                </button>
                <div class="pop-sep"></div>
                <button
                  v-for="s in webchat.sites"
                  :key="s.id"
                  class="pop-item model-item"
                  :class="{ active: agent.pinnedSite === s.id }"
                  @click="pickModel(s.id)"
                >
                  <span class="mi-main">
                    <span
                      class="site-dot"
                      :class="{ live: s.id === webchat.currentSite && webchat.mounted }"
                    ></span>
                    <span class="mi-name">{{ agent.pinnedSite === s.id ? "✓ " : "" }}{{ s.name }}</span>
                    <span v-if="s.voicePreferred" class="site-badge">语音首选</span>
                    <span class="site-state">
                      {{ s.id === webchat.currentSite ? (webchat.mounted ? "已连接" : "未打开") : "可切换" }}
                    </span>
                  </span>
                  <span class="mi-meta">{{ (s.strengths ?? []).join(" · ") || s.description }}</span>
                </button>
              </div>
              </Teleport>
            </div>
            <button
              class="send"
              :disabled="!canSend"
              :title="project.root ? '' : '请先选择项目目录'"
              @click="dispatch"
            >
              {{ agent.routing ? "路由中…" : sending ? "发送中…" : queueActive ? "📥 排队" : "发送" }}
            </button>
            <!-- 开发/闲聊：竖排一列，总高与发送按钮对齐 -->
            <div class="mode-col">
              <button
                :class="{ on: agent.intentMode === 'dev' }"
                title="开发模式：自动收码 → 编译 → exe"
                @click="void agent.setIntentMode('dev')"
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                  <circle cx="12" cy="12" r="4" />
                  <path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M18.4 5.6l-2.1 2.1M7.7 16.3l-2.1 2.1" />
                </svg>
              </button>
              <button
                :class="{ on: agent.intentMode === 'chat' }"
                title="闲聊模式：只跟豆包聊天，不抓码、不编译"
                @click="void agent.setIntentMode('chat')"
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M4 5h16v10h-8l-5 4v-4H4z" />
                </svg>
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
    <!-- 右键菜单：复制 / 粘贴 / 清除（Teleport 到 body，fixed 定位，不被面板裁切） -->
    <Teleport to="body">
      <div
        v-if="ctx"
        class="ctx-menu"
        :style="{ left: `${ctx.x}px`, top: `${ctx.y}px` }"
        @click.stop
        @contextmenu.prevent
      >
        <button class="ctx-item" @click="void ctxCopy()">复制</button>
        <button class="ctx-item" @click="void ctxPaste()">粘贴</button>
        <div class="ctx-sep"></div>
        <button class="ctx-item danger" @click="ctxClear()">清除</button>
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.chat-dock {
  flex: 1; display: flex; flex-direction: column; min-height: 0; min-width: 0;
  background: var(--bg-base); position: relative;
}
/* 底部状态条：单行细条，文案过长省略号收尾 */
.status-bar {
  flex-shrink: 0; display: flex; align-items: center; gap: 6px;
  padding: 3px 12px; font-size: 11px; color: var(--text-muted);
  border-top: 1px solid var(--border-color);
}
.status-bar .dot { width: 6px; height: 6px; border-radius: 50%; background: #4ec9b0; flex-shrink: 0; }
.status-bar.busy .dot { background: #e8b34b; animation: wte-blink 1s ease-in-out infinite; }
@keyframes wte-blink { 50% { opacity: 0.3; } }
.status-bar .txt { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
/* 右键菜单：原位弹出，轻阴影，与下拉弹窗同一套视觉 */
.ctx-menu {
  position: fixed; z-index: 10000; min-width: 132px;
  display: flex; flex-direction: column; gap: 1px; padding: 4px;
  background: var(--bg-elevated); border: 1px solid var(--border-color);
  border-radius: 8px; box-shadow: 0 10px 28px rgba(0, 0, 0, 0.45);
}
.ctx-item {
  text-align: left; white-space: nowrap; font-size: 12.5px; padding: 7px 10px;
  border: none; border-radius: 5px; background: transparent;
  color: var(--text-main); cursor: pointer; font-family: inherit;
}
.ctx-item:hover { background: var(--bg-panel); }
.ctx-item.danger:hover { background: rgba(255, 123, 114, 0.14); color: #ff7b72; }
.ctx-sep { height: 1px; margin: 3px 2px; background: var(--border-color); }
.stream { flex: 1; min-height: 0; overflow-y: auto; padding: 13px 14px 6px; display: flex; flex-direction: column; gap: 9px; }

.row { display: flex; }
.row.user { justify-content: flex-end; }
.row.ai { justify-content: flex-start; }
.bubble {
  max-width: 78%; padding: 8px 12px; border-radius: 12px;
  font-size: 13px; line-height: 1.55; white-space: pre-wrap; word-break: break-word;
  background: var(--bg-panel); color: var(--text-main); border: 1px solid var(--border-color);
}
.row.user .bubble { background: var(--accent); color: #fff; border-color: transparent; }

/* AI 气泡的 Markdown 排版：标题/列表/代码块/引用/表格全部跟随主题变量 */
.bubble.md { max-width: 88%; white-space: normal; }
.bubble.md :deep(> *:first-child) { margin-top: 0; }
.bubble.md :deep(> *:last-child) { margin-bottom: 0; }
.bubble.md :deep(p) { margin: 6px 0; }
.bubble.md :deep(h1),
.bubble.md :deep(h2),
.bubble.md :deep(h3),
.bubble.md :deep(h4) { margin: 12px 0 6px; font-size: 14px; line-height: 1.4; }
.bubble.md :deep(ul),
.bubble.md :deep(ol) { margin: 6px 0; padding-left: 20px; }
.bubble.md :deep(li) { margin: 2px 0; }
.bubble.md :deep(code) {
  font-family: Consolas, "Courier New", monospace; font-size: 12px;
  background: var(--bg-base); border: 1px solid var(--border-color);
  border-radius: 4px; padding: 1px 5px;
}
.bubble.md :deep(pre) {
  margin: 8px 0; padding: 10px 12px; overflow-x: auto;
  background: var(--bg-base); border: 1px solid var(--border-color); border-radius: 8px;
}
.bubble.md :deep(pre code) {
  background: transparent; border: none; padding: 0;
  font-size: 12px; line-height: 1.55; white-space: pre;
}
.bubble.md :deep(blockquote) {
  margin: 6px 0; padding: 4px 10px; color: var(--text-muted);
  border-left: 3px solid var(--border-color);
}
.bubble.md :deep(a) { color: var(--accent); text-decoration: none; cursor: pointer; }
.bubble.md :deep(a:hover) { text-decoration: underline; }
.bubble.md :deep(table) { border-collapse: collapse; margin: 8px 0; font-size: 12px; }
.bubble.md :deep(th),
.bubble.md :deep(td) { border: 1px solid var(--border-color); padding: 4px 10px; }
.bubble.md :deep(th) { background: var(--bg-base); }
.bubble.md :deep(hr) { border: none; border-top: 1px solid var(--border-color); margin: 10px 0; }

/* 对话输入框：横向内边距与消息流一致（14px），使输入框与气泡同宽；顶部收紧让输入框吸附消息流 */
.composer { flex-shrink: 0; padding: 6px 14px 12px; background: var(--bg-base); }
/* 开发/闲聊：竖排一列，总高与加大的发送按钮对齐 */
.mode-col {
  display: flex; flex-direction: column; gap: 2px; flex-shrink: 0;
  height: 40px; width: 40px;
}
.mode-col button {
  flex: 1; min-height: 0; padding: 0; border-radius: 6px;
  display: flex; align-items: center; justify-content: center;
  border: 1px solid var(--border-color); background: var(--bg-panel);
  color: var(--text-muted); cursor: pointer;
  transition: background 0.15s, color 0.15s, border-color 0.15s;
}
.mode-col button svg { width: 15px; height: 15px; }
.mode-col button.on {
  background: rgba(110, 168, 254, 0.14); border-color: var(--accent);
  color: var(--accent); font-weight: 650;
}
.mode-col button:hover:not(.on) { color: var(--text-main); }
.box {
  display: flex; flex-direction: column; gap: 8px;
  padding: 12px 14px 10px; border-radius: 16px; box-sizing: border-box;
  border: 1px solid var(--border-color); background: var(--bg-panel);
  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.18);
  transition: border-color 0.15s;
}
.box:focus-within { border-color: var(--accent); }
/* 待发送图片：缩略图 + 文件名 + 移除按钮，贴在输入框上方 */
.shot-pending {
  display: flex; align-items: center; gap: 8px;
  padding: 5px 8px; border-radius: 8px;
  border: 1px solid var(--border-color); background: var(--bg-base);
  color: var(--text-main);
}
.shot-thumb {
  width: 44px; height: 30px; object-fit: cover;
  border-radius: 5px; border: 1px solid var(--border-color); flex-shrink: 0;
}
.shot-pending svg { color: var(--accent); flex-shrink: 0; }
.shot-name { font-size: 12px; max-width: 220px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.shot-tip { font-size: 11px; color: var(--text-muted); white-space: nowrap; }
.shot-remove {
  margin-left: auto; width: 20px; height: 20px; padding: 0;
  border: none; border-radius: 5px; background: transparent;
  color: var(--text-muted); font-size: 12px; cursor: pointer; flex-shrink: 0;
}
.shot-remove:hover { background: var(--bg-elevated); color: var(--text-main); }
.input {
  width: 100%; box-sizing: border-box; resize: none; overflow-y: auto;
  min-height: 41px; max-height: 59px;
  background: transparent; color: var(--text-main); border: none; outline: none;
  font-size: 13px; line-height: 1.5; font-family: inherit;
}
.input::placeholder { color: var(--text-muted); }
.input:disabled { opacity: 0.55; }
/* 工具条：左 = 素材/授权/内容/能力，右 = 模型 + 发送，按操作顺序从左到右 */
.toolbar {
  display: flex; align-items: center; justify-content: space-between;
  flex-wrap: wrap; gap: 6px 8px;
}
.tb-left, .tb-right { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.tb-right { margin-left: auto; }
.wrap { position: relative; }
.chip {
  height: 26px; padding: 0 7px; border-radius: 8px; cursor: pointer;
  display: inline-flex; align-items: center; justify-content: center; gap: 3px;
  flex-shrink: 0;
  border: 1px solid transparent; background: transparent;
  color: var(--text-main); font-size: 12px; white-space: nowrap; font-family: inherit;
  transition: background 0.15s, color 0.15s, border-color 0.15s;
}
/* 工具图标：深色主题用白色描边，浅色主题继承 --text-main 自动变黑 */
.chip svg { width: 16px; height: 16px; display: block; }
.chip .caret { width: 14px; height: 14px; opacity: 0.85; }
/* 模型按钮：自动路由显示 Auto，手动指定时显示具体模型名 */
.chip .model-name { font-size: 12px; font-weight: 600; max-width: 110px; overflow: hidden; text-overflow: ellipsis; }
.chip:hover:not(:disabled) { background: var(--bg-elevated); color: var(--text-main); }
.chip:disabled { opacity: 0.45; cursor: not-allowed; }
.chip.open { background: var(--bg-elevated); color: var(--accent); }
.chip.perm.warn { color: #e8b34b; }
.chip.on { color: var(--accent); background: rgba(110, 168, 254, 0.14); }
.chip.rec { color: #ff7b72; background: rgba(255, 123, 114, 0.12); }
.chip.model { border-color: var(--border-color); color: var(--text-main); }

/* 弹出菜单向上展开（输入框在最底部），右侧模型菜单右对齐 */
.pop {
  /* 定位由 inline style（position:fixed + Teleport 到 body）控制，确保永远在顶层、不被任何容器裁切 */
  min-width: 180px; max-width: 300px; display: flex; flex-direction: column; gap: 1px;
  padding: 4px; background: var(--bg-elevated);
  border: 1px solid var(--border-color); border-radius: 8px;
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.45);
}
.pop-item {
  text-align: left; white-space: nowrap; font-size: 12.5px; padding: 8px 10px;
  border: none; border-radius: 5px; background: transparent;
  color: var(--text-main); cursor: pointer; font-family: inherit;
}
.pop-item:hover { background: var(--bg-panel); }
.pop-item.active { color: var(--accent); }
.pop-head { padding: 5px 10px 6px; font-size: 11px; color: var(--text-muted); display: flex; align-items: center; justify-content: space-between; gap: 10px; }
/* 模型下拉：加宽并显示各网页 AI 的连接状态 */
.model-pop { min-width: 288px; max-width: 360px; max-height: 380px; overflow-y: auto; }
.pop-status { font-size: 10px; white-space: nowrap; color: #e8b34b; flex-shrink: 0; }
.pop-status.live { color: #3ddc97; }
.model-item { display: flex; flex-direction: column; gap: 2px; white-space: normal; padding: 8px 10px; }
.mi-main { display: flex; align-items: center; gap: 6px; min-width: 0; }
.mi-name { font-size: 12.5px; font-weight: 600; color: var(--text-main); white-space: nowrap; }
.site-dot { width: 7px; height: 7px; border-radius: 50%; background: #5b6a82; flex-shrink: 0; }
.site-dot.live { background: #3ddc97; box-shadow: 0 0 0 2px rgba(61, 221, 151, 0.18); }
.site-badge {
  font-size: 9px; padding: 1px 6px; border-radius: 10px;
  background: rgba(255, 107, 157, 0.16); color: #ff8fb5; flex-shrink: 0;
}
.site-state { margin-left: auto; font-size: 10px; color: var(--text-muted); flex-shrink: 0; }
.mi-meta {
  font-size: 10.5px; color: var(--text-muted); line-height: 1.4;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.pop-path {
  padding: 0 10px 8px; font-size: 10.5px; color: var(--text-muted);
  word-break: break-all; max-width: 280px;
}
.pop-sep { height: 1px; margin: 3px 2px; background: var(--border-color); }
.pop-empty { padding: 8px 10px; font-size: 12px; color: var(--text-muted); }

.send {
  height: 40px; min-width: 80px; padding: 0 20px; flex-shrink: 0;
  border: none; border-radius: 10px; background: var(--accent); color: #fff;
  font-size: 14px; font-weight: 600; cursor: pointer; white-space: nowrap;
}
.send:disabled { opacity: 0.45; cursor: not-allowed; }
</style>
