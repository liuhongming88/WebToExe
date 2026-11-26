<script setup lang="ts">
// 停靠在对话面板底部的横向控制坞：语音 / 截屏 / 模式切换 / 自动编译 / 更多。
// 它是中栏 HTML 文档流里的一行（不是悬浮窗），与面板同宽、紧贴原生网页下边框，
// 因此永远不会被 HWND 盖住；停靠栏常驻可见，不再自动淡出。
// 注意：任何下拉/弹窗展开时都要临时隐藏原生网页，否则会被 HWND 盖住。
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useRouter } from "vue-router";
import MarkdownIt from "markdown-it";
import { api, errMsg, type SkillMeta } from "../../api/invoke";
import MacroDialog from "../layout/MacroDialog.vue";
import ModeBubble from "./ModeBubble.vue";
import LineIcon from "../common/LineIcon.vue";
import { useSessionModeStore } from "../../stores/sessionMode";
import CraftPixelPanel from "./CraftPixelPanel.vue";
import { useAgentStore } from "../../stores/agent";
import { useDiscoverStore } from "../../stores/discover";
import { useLogStore } from "../../stores/log";
import { useMacrosStore, type MacroShortcut } from "../../stores/macros";
import { useOrchestratorStore } from "../../stores/orchestrator";
import { useSkillsStore } from "../../stores/skills";
import { useDevmodeStore } from "../../stores/devmode";
import { useSecurityStore } from "../../stores/security";
import { useToastStore } from "../../stores/toast";
import { useWebchatStore } from "../../stores/webchat";
import { useLayoutStore } from "../../stores/layout";
import { useTaskStore } from "../../stores/taskStore";
import { usePluginStore } from "../../stores/pluginStore";
import FeatureGuide from "../common/FeatureGuide.vue";
import UsagePanel from "../common/UsagePanel.vue";
import SiteManager from "../webchat/SiteManager.vue";
import { skillVersionLabel, useSkillPicker } from "../../composables/useSkillPicker";
import { DOCK_FIT_MAX, dockOverflows, measureDock, type DockBox } from "../../utils/dockFit";

const agent = useAgentStore();
const orchestrator = useOrchestratorStore();
const webchat = useWebchatStore();
const layout = useLayoutStore();
const log = useLogStore();
const mode = useSessionModeStore();
const toast = useToastStore();
const discover = useDiscoverStore();
const macros = useMacrosStore();
const skills = useSkillsStore();
const taskStore = useTaskStore();
const pluginStore = usePluginStore();
const dev = useDevmodeStore();
const security = useSecurityStore();
const router = useRouter();

/** 🌐 网页站点管理面板（常驻按钮直接打开，不再只能从「⋯」里翻） */
const siteOpen = ref(false);

const desktop = "__TAURI_INTERNALS__" in window;

// —— 控制坞自适应收缩（宽窗口全显示；窗口/中栏变窄时，把放不下的图标动态收进「⋯更多」） ——
// 收缩顺序按「重要性从低到高」：模式切换 → 提示词 → 终止 → 技能，
// 语音 / 截屏 / 自动编译 / 更多 这四颗是核心入口，永不收起。
/** 当前收缩档位：0=全显示，1=收模式，2=再收提示词，3=再收终止，4=再收技能 */
const fitLevel = ref(0);
const dockEl = ref<HTMLElement | null>(null);
let dockRO: ResizeObserver | null = null;
let fitBusy = false;
/** 量测口径已抽到 utils/dockFit：可用宽取父容器（中栏），内容宽取 dock 自身内容宽。
 *  8.4.42 的 `scrollWidth - clientWidth` 在真机上恒为 0（dock 无宽度上限、子项不收缩），
 *  导致图标永远不会收进「⋯更多」，只会被中栏裁掉。 */

/** 从最宽松档位开始试，逐级往回收，直到不再溢出（最多 4 级） */
async function refitDock() {
  const el = dockEl.value;
  if (!el || fitBusy) return;
  fitBusy = true;
  try {
    if (fitLevel.value !== 0) {
      fitLevel.value = 0;
      await nextTick();
    }
    let level = 0;
    let box: DockBox | null = measureDock(el);
    while (level < DOCK_FIT_MAX && box && dockOverflows(box.contentWidth, box.availWidth)) {
      level += 1;
      fitLevel.value = level;
      await nextTick();
      box = measureDock(el);
    }
  } finally {
    fitBusy = false;
  }
}

onMounted(() => {
  void refitDock();
  if (typeof ResizeObserver === "undefined") return;
  dockRO = new ResizeObserver(() => void refitDock());
  const el = dockEl.value;
  if (el) {
    dockRO.observe(el);
    // 父容器宽度（中栏）变化同样会改变可用宽度：栏位拖动、窗口缩放都走这里
    if (el.parentElement) dockRO.observe(el.parentElement);
  }
});
onUnmounted(() => {
  dockRO?.disconnect();
  dockRO = null;
});

/** 编程/聊天模式切换、插件唤醒芯片出现，都会改变行内宽度 → 重新量一次 */
watch(() => mode.isBuild, () => void refitDock());
watch(() => agent.wokenPlugins.length, () => void refitDock());

// —— 分任务 / 接口注入（「更多」菜单内的二级展开） ——
const taskPickOpen = ref(false);
const injectOpen = ref(false);
/** 已启用的插件清单（接口注入候选） */
const enabledPlugins = computed(() => pluginStore.plugins.filter((p) => p.enabled));
function toggleTaskPick() {
  taskPickOpen.value = !taskPickOpen.value;
  injectOpen.value = false;
}
function toggleInject() {
  injectOpen.value = !injectOpen.value;
  taskPickOpen.value = false;
  if (injectOpen.value && !pluginStore.plugins.length) void pluginStore.fetchPlugins();
}
/** 选择任务：切到该任务 Tab（分任务 = 点按钮选任务） */
function switchToTask(id: string) {
  taskStore.switchTask(id);
  moreOpen.value = false;
  taskPickOpen.value = false;
}
/** 从控制坞直接新建任务（专业模式顶栏没有 +，这里是常驻入口） */
function newTaskFromDock() {
  const name = prompt("请输入任务名称 (例如: 贪吃蛇大屏):");
  if (name) taskStore.createTask(name);
  moreOpen.value = false;
  taskPickOpen.value = false;
}
const PLUGIN_TYPE_ICON: Record<string, string> = {
  provider: "🔌",
  toolchain: "🧰",
  skill: "🎓",
  linter: "🔍",
  verify: "✅",
};
function pluginTypeIcon(t: string): string {
  return PLUGIN_TYPE_ICON[t] ?? "🧩";
}
/**
 * 接口注入：把选中插件的工具接口说明作为一条消息发进当前网页对话，
 * 让网页 AI 知道平台挂载了哪些可调用的工具接口。
 */
async function injectPlugin(p: { id: string; name: string; version: string; type: string; description: string; methods: string[] }) {
  moreOpen.value = false;
  injectOpen.value = false;
  const text = [
    "【工具接口注入】平台已挂载以下工具接口，你可以在需要时使用：",
    `- 接口名称：${p.name}（id: ${p.id}，类型: ${p.type}，版本: v${p.version}）`,
    `- 功能说明：${p.description || "（无描述）"}`,
    `- 可用方法：${p.methods.length ? p.methods.join("、") : "（无）"}`,
    "当你需要调用该工具时，请在回复中明确说明要平台调用上述接口。",
  ].join("\n");
  try {
    await api.execWebviewScript(
      `window.__WTE_BRIDGE__ && window.__WTE_BRIDGE__.sendPrompt(${JSON.stringify(text)});`,
    );
    log.push("SYS", `已把插件「${p.name}」的工具接口注入当前网页对话`, "ok");
  } catch (e) {
    log.push("SYS", `接口注入失败：${errMsg(e)}`, "err");
  }
}

// —— 软件功能引导（从「更多」菜单打开） ——
const guideOpen = ref(false);
function openGuide() {
  moreOpen.value = false;
  guideOpen.value = true;
}

// —— 今日免费额度看板（从「更多」菜单打开）：让用户对免费池消耗有感知 ——
const usageOpen = ref(false);
function openUsage() {
  moreOpen.value = false;
  usageOpen.value = true;
}

// —— 🐑 免费池 ⇄ 💰 API 单切换（从开发者终端 ⋯ 菜单移到坞里，逻辑与 DevTerminal 同源）——
async function toggleRoute() {
  if (dev.busy) {
    toast.push("任务执行中，跑完再切", 2200);
    return;
  }
  const toApi = dev.onFreePool;
  if (toApi) {
    const go = await security.request({
      title: "切换到 API 通道？",
      subtitle: "当前为免费网关薅羊毛模式。切换后将走你自己的 API Key 计费。",
      items: ["确认后若还没配置 API，会自动跳到 设置 → 模型与API 填 Key。"],
      level: "warn",
      confirmText: "确认：切换 API",
      cancelText: "取消",
      requireCheck: false,
    });
    if (!go) {
      toast.push("已取消，保持免费网关薅羊毛模式 🐑", 2200);
      return;
    }
    const r = await dev.activatePrivateProvider();
    if (r.ok) {
      toast.push(`已开启 API 通道「${r.name}」：请求走你的 API 💰`, 3000);
    } else {
      toast.push(r.error || "API 通道未配置：已跳到 设置 → 模型与API，填好 Key 后再点 💰 启用", 4600);
      void router.push("/settings?tab=models");
    }
  } else {
    const go = await security.request({
      title: "切回免费网关薅羊毛？",
      subtitle: "当前为 API 通道。切回后请求走内置免费池，不再消耗你的 Key。",
      items: [],
      level: "warn",
      confirmText: "确认：切回免费",
      cancelText: "取消",
      requireCheck: false,
    });
    if (!go) {
      toast.push("已取消，保持 API 通道 💰", 2200);
      return;
    }
    const ok = await dev.setRoute(true);
    toast.push(ok ? "已切回本地网关薅羊毛模式（免 Key）🐑" : "切换失败，请查看终端日志", 2600);
  }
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

/** D3 · 🛑 终止任务：切断延时 / 编译 / RPA 抓取，并强杀底层编译器与桥接子进程。
 *  协作式 cancel 停不下阻塞中的 g++（Command::output 要等编译结束才读到取消标志），
 *  所以这里必须再调一次 abort_task：按本进程的子进程链强杀 g++/cc1plus/node/python，
 *  dist/ 里用户正在看的产物 exe 不在白名单，不会被误杀。 */
async function stopRun() {
  agent.pause(); // 停定时器 + 断 RPA 抓取 + 协作式取消构建
  try {
    const r = await api.abortTask();
    const killed = r?.killed ?? [];
    if (killed.length) {
      log.push("SYS", `🛑 任务已被用户终止，并强杀 ${killed.length} 个底层进程：${killed.join("、")}`, "warn");
      toast.push(`任务已被用户终止，并结束 ${killed.length} 个底层进程`, 4000);
    } else {
      log.push("SYS", "🛑 任务已被用户终止：抓取/编译/重试队列已停，无残留子进程", "warn");
      toast.push("任务已被用户终止：抓取、编译与重试队列已停止", 4000);
    }
  } catch (e) {
    log.push("SYS", `🛑 已停止托管，但底层进程清理失败：${errMsg(e)}`, "err");
    toast.push("已停止托管（底层进程未能确认清理，见执行日志）", 5000);
  }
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
  // 语音是用户主动操作：统一交给总控拆解后派发（自动收码编译）
  const ok = await orchestrator.dispatch(text);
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
// 技能下拉的搜索与版本标签走共用口径（与指令控制台同一套筛选规则）
const { keyword: skillKeyword, filtered: skillFiltered } = useSkillPicker(
  computed(() => skills.list),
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

// —— 技能说明：右键技能项弹出「这个技能做什么 + 怎么用」——
const skillMd = new MarkdownIt({ html: false, linkify: true, breaks: true });
const infoSkill = ref<SkillMeta | null>(null);
const infoOpen = ref(false);
const infoRaw = computed(() =>
  infoSkill.value ? (skills.contents[infoSkill.value.name] ?? "") : "",
);
const infoHtml = computed(() => {
  if (!infoRaw.value) return "";
  try {
    return skillMd.render(infoRaw.value);
  } catch {
    return "";
  }
});
async function openSkillInfo(s: SkillMeta) {
  skillOpen.value = false;
  infoSkill.value = s;
  infoOpen.value = true;
  await skills.preload(s.name);
}
function useInfoSkill() {
  if (infoSkill.value) void chooseSkill(infoSkill.value.name);
  infoOpen.value = false;
}

// —— 更多：刷新网页 / 选图 / 发现技能 / 自定义指令 ——
// 站点切换、添加、删除已整体搬进 SiteManager（坞上 🌐 常驻按钮直接打开），
// 「⋯」里只留一条指路项，不再把一整段站点列表塞进三点菜单。
const moreOpen = ref(false);
/** 自定义指令弹窗（由控制坞「更多」菜单打开） */
const macroOpen = ref(false);
/** Craft 像素裁图面板（由控制坞「更多」菜单打开） */
const craftOpen = ref(false);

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
/** 打开 Craft 像素裁图面板 */
function openCraft() {
  moreOpen.value = false;
  craftOpen.value = true;
}

/** 点击快捷指令：直接把预设 Prompt 发给网页 AI */
async function runMacro(m: MacroShortcut) {
  moreOpen.value = false;
  await macros.apply(m);
}

// —— 停靠栏形态：不再有浮动位置 / 拖拽，始终贴在对话面板底部 ——

// 停靠栏常驻可见：早期版本「静止 3 秒整体淡出成一条细杠」，导致用户找不到技能入口，
// 现改为始终展开（不改变高度，不影响网页区域尺寸）。
const menuOpen = computed(
  () =>
    skillOpen.value ||
    moreOpen.value ||
    siteOpen.value ||
    listening.value ||
    macroOpen.value ||
    infoOpen.value ||
    guideOpen.value ||
    discover.open,
);

// 下拉菜单和语音浮标向上弹出、会伸到网页矩形上方，而原生 Webview 永远压在同矩形 HTML 之上：
// 展开期间必须像弹窗一样临时隐藏网页，否则菜单会被 HWND 盖住（点不到也看不见）。
watch(menuOpen, (open) => {
  void webchat.setOverlay(open);
});

function onDocClick() {
  skillOpen.value = false;
  moreOpen.value = false;
  siteOpen.value = false;
}
/** Esc 关闭技能说明 / 技能选择弹层 */
function onKeydown(e: KeyboardEvent) {
  if (e.key !== "Escape") return;
  if (skillOpen.value) skillOpen.value = false;
  if (infoOpen.value) infoOpen.value = false;
}
onMounted(() => {
  document.addEventListener("click", onDocClick);
  document.addEventListener("keydown", onKeydown);
  void skills.ensure();
});
onUnmounted(() => {
  document.removeEventListener("click", onDocClick);
  document.removeEventListener("keydown", onKeydown);
  recognition.value?.stop();
  // 组件卸载（如切到儿童/开发者模式）时，若菜单/语音浮标还开着，
  // 必须解除网页遮罩，否则切回专业模式后原生网页会一直处于隐藏状态。
  void webchat.setOverlay(false);
});
</script>

<template>
  <!-- 停靠栏：中栏底部的一行 HTML（与面板同宽），原生网页在其上方，互不遮挡。
       无悬停自动变淡半透明（网页更开阔），悬停 / 菜单或语音展开时恢复全透明 -->
  <div class="dock-root" :class="{ 'menu-open': menuOpen }" title="输入工具栏" @click.stop>
    <div ref="dockEl" class="dock">
    <!-- 编程会话（含开发者终端 dev.enabled）共用同一排按钮：
         dev.setEnabled(true) 已把 sessionMode 同步回 build，这里用 mode.isBuild 一把罩住；
         🎤📷 在终端输入框那一行已有，靠内部 v-if="!dev.enabled" 自动收起，不重复占位。 -->
    <template v-if="mode.isBuild">
    <!-- V6.3 插件唤醒呼吸灯：主脑按需加载某插件全文后点亮，直观显示"当前已唤醒的插件" -->
    <div
      v-if="agent.wokenPlugins.length"
      class="wake-chip"
      title="主脑已按需加载以下插件的完整手册（点击 ✕ 清除）"
    >
      <span class="wake-dot"></span>
      <span class="wake-label">
        <template v-for="(p, i) in agent.wokenPlugins.slice(0, 3)" :key="p.id">
          <template v-if="i > 0"> · </template>{{ p.name }}
        </template>
      </span>
      <button class="wake-clear" title="清除唤醒指示" @click.stop="agent.clearWokenPlugins()"><LineIcon name="close" :size="12" /></button>
    </div>
    <!-- 语音 / 截屏：只在「没有 composer」的网页对话态出现。
         开发者终端自带 🎤📷（就在输入框里），坞里再放一份就是同一行两个话筒两个相机，
         用户反馈「下面气泡重复、还占宽度」——收一份走。 -->
    <template v-if="!dev.enabled">
    <button
      class="dk-btn"
      :class="{ listening }"
      :title="listening ? '停止录音并发送' : '语音输入：说话后点一下停止，文字自动塞进网页'"
      @click="toggleVoice"
    >
      <LineIcon name="mic" />
    </button>
    <!-- 截屏 -->
    <button class="dk-btn" :disabled="capturing || webchat.shotBusy" title="截屏并上传到网页" @click="captureAndUpload">
      <LineIcon name="camera" />
    </button>
    </template>
    <span class="dk-sep"></span>
    <!-- 自动编译：只在编程模式出现（聊天不编译） -->
    <button
      v-if="mode.isBuild"
      class="dk-btn auto"
      :class="{ on: agent.auto }"
      :title="agent.auto ? '自动编译已开启（点击暂停接管）' : '开启自动编译：抓到代码自动编译运行'"
      @click="toggleAuto"
    >
      <LineIcon name="chip" />
      <span class="dk-dot" :class="{ on: agent.auto }"></span>
    </button>
    <!-- 🛑 终止任务（常显，红色）：物理停掉抓取与编译，避免"逻辑中止、物理还在跑" -->
    <button
      v-if="fitLevel < 3"
      class="dk-btn stop"
      title="🛑 终止任务：立刻结束抓取/编译/重试队列，并强杀底层 g++ / node 子进程"
      @click="stopRun"
    >
      <LineIcon name="stop" :size="20" :stroke="2.4" />
    </button>
    <span class="dk-sep"></span>
    <!-- 技能选择：决定代码风格与落盘语言（仅编程模式）——常驻，不再被窄宽收进「更多」 -->
    <div v-if="mode.isBuild" class="dk-wrap">
      <button
        class="dk-btn skill"
        :class="{ open: skillOpen }"
        :title="`技能：${skills.currentTitle}（点击切换）`"
        @click.stop="skillOpen = !skillOpen"
      >
        <LineIcon name="sparkle" />
      </button>
      <!-- 技能选择改成「居中弹层」：原来贴在坞按钮旁向下弹，宽度被中栏裁掉、
           只剩半截文字。现在盖一层蒙版、卡片在屏幕正中，列表内部滚动。 -->
      <Teleport to="body">
        <div v-if="skillOpen" class="skill-mask" @click.self="skillOpen = false">
          <div class="skill-card skill-picker" @click.stop>
            <div class="sc-head">
              <div class="sc-title">技能 / 目标语言</div>
              <span class="sp-hint">左键选 · 右键说明</span>
              <button class="sc-close" title="关闭（Esc）" @click="skillOpen = false"><LineIcon name="close" /></button>
            </div>
            <div class="dk-skill-search">
              <input
                v-model="skillKeyword"
                type="text"
                placeholder="搜索技能 / 语言 / 专题…"
                spellcheck="false"
                @keydown.esc.prevent="skillKeyword = ''"
              />
              <button v-if="skillKeyword" class="dk-skill-clear" title="清空搜索" @click="skillKeyword = ''"><LineIcon name="close" :size="12" /></button>
            </div>
            <div class="sp-list">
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
                v-for="s in skillFiltered"
                :key="s.name"
                class="dk-pop-item skill-item"
                :class="{ active: skills.mode !== 'auto' && skills.current === s.name }"
                :title="`${s.title}（左键选用，右键查看功能与用法）`"
                @click="chooseSkill(s.name)"
                @contextmenu.prevent.stop="openSkillInfo(s)"
              >
                <span class="dk-skill-name">{{ skills.mode !== "auto" && skills.current === s.name ? "✓ " : "" }}{{ s.title }}</span>
                <span v-if="skillVersionLabel(s)" class="dk-pop-meta">{{ skillVersionLabel(s) }}</span>
              </button>
              <div v-if="!skillFiltered.length" class="dk-pop-empty">没有匹配的技能，换个词试试</div>
            </div>
          </div>
        </div>
      </Teleport>
    </div>
    <span class="dk-sep"></span>
    <!-- 🧩 插件：直达扩展中心【已安装】（安装 / 启用 / 卸载插件）——常驻 -->
    <button
      v-if="mode.isBuild"
      class="dk-btn plugin"
      title="插件：打开扩展中心【已安装】，安装 / 启用 / 卸载插件"
      aria-label="插件"
      @click.stop="layout.requestOpenHubTab('installed')"
    >
      <LineIcon name="puzzle" />
    </button>
    <!-- 🎁 Token 福利：每日免费额度 / 领取——常驻在最下面一排 -->
    <button
      v-if="mode.isBuild"
      class="dk-btn welfare"
      title="Token 福利：每日免费额度 / 领取"
      aria-label="Token 福利"
      @click.stop="layout.requestOpenTokenWelfare()"
    >
      <LineIcon name="gift" />
    </button>
    <span class="dk-sep"></span>
    <!-- 💡 提示词 / ⚔️ 圆桌 / 🐑 薅羊毛：从开发者终端 ⋯ 菜单上移到坞里常驻，
         属于「这次用哪个模型 / 烧谁的钱 / 要不要辩论」，都在这排直接点。 -->
    <button
      v-if="mode.isBuild"
      class="dk-btn prompt"
      title="提示词库：打开扩展中心【提示词】"
      aria-label="提示词库"
      @click.stop="layout.requestOpenHubTab('prompts')"
    >
      <LineIcon name="lightbulb" />
    </button>
    <button
      v-if="mode.isBuild"
      class="dk-btn debate"
      :class="{ on: agent.debateUiOn }"
      :title="agent.debateUiOn ? '圆桌辩论：已开启（点击关闭）' : '圆桌辩论：已关闭（点击开启）'"
      aria-label="圆桌辩论"
      @click.stop="agent.toggleDebate()"
    >
      <LineIcon name="swords" />
    </button>
    <button
      v-if="mode.isBuild"
      class="dk-btn route"
      :class="{ on: !dev.onFreePool }"
      :title="dev.onFreePool ? '计费线路：🐑 免费薅羊毛（点击切 API）' : '计费线路：💰 API 通道（点击切免费）'"
      aria-label="计费线路切换"
      @click.stop="toggleRoute()"
    >
      <LineIcon name="coins" />
    </button>
    <span class="dk-sep"></span>
    <!-- 🌐 网页 AI 站点：常驻、不参与收缩。添加 / 删除 / 恢复站点都在这里，
         用户不想用豆包时可以随时换成别的网页 AI，不用去「⋯」里翻。 -->
    <div class="dk-wrap">
      <button
        class="dk-btn site"
        :class="{ open: siteOpen }"
        title="🌐 网页 AI 站点：切换 / 添加 / 删除（不想用豆包就换别的）"
        aria-label="网页 AI 站点管理"
        @click.stop="siteOpen = !siteOpen; moreOpen = false"
      >
        <LineIcon name="globe" />
      </button>
      <SiteManager v-if="siteOpen" @close="siteOpen = false" />
    </div>
    <!-- 会话用途（💻=去编程 / 💬=回聊天）：挪到「⋯更多」左边，与其它工具同一簇；
         聊天模式下坞里只剩它一颗，所以放在 isBuild 块之外，两种模式都可见。 -->
    <ModeBubble class="dock-mode" />
    <!-- 🎓 新手引导：常驻气泡，点一下直接弹出引导弹窗（不再埋进「更多」里多点一次） -->
    <button class="dk-btn guide" title="新手引导：5 分钟上手全流程" aria-label="新手引导" @click.stop="openGuide">
      <LineIcon name="graduation" />
    </button>
    <!-- 更多 -->
    <div class="dk-wrap">
      <button class="dk-btn" :class="{ open: moreOpen }" title="更多：切换模型 / 技能 / 主题 / 选图 / 刷新网页" @click="moreOpen = !moreOpen">
        <LineIcon name="more" />
      </button>
      <div v-if="moreOpen" class="dk-pop wide right">
        <!-- 去重原则：气泡 / 对话框里已经常驻的按钮（模式 / 技能 / 插件 / 福利 / 提示词 / 站点 /
             终止 / 额度）这里一律不再重复，只留真正独有的动作。 -->
        <div class="dk-pop-head">快捷指令</div>
        <button class="dk-pop-item" @click="openMacros"><LineIcon name="command" :size="16" />自定义指令</button>
        <button
          v-for="m in macros.items"
          :key="m.id"
          class="dk-pop-item macro"
          :title="m.prompt"
          @click="runMacro(m)"
        >
          <LineIcon name="zap" :size="16" /><span>{{ m.label }}</span>
        </button>
        <div class="dk-pop-sep"></div>
        <div class="dk-pop-head">任务与接口</div>
        <button class="dk-pop-item" @click="toggleTaskPick"><LineIcon name="split" :size="16" />分任务（选择任务）</button>
        <template v-if="taskPickOpen">
          <button
            v-for="t in taskStore.taskList"
            :key="t.id"
            class="dk-pop-item sub"
            :class="{ active: t.id === taskStore.activeTaskId }"
            @click="switchToTask(t.id)"
          >
            <span class="dot" :class="t.status"></span>{{ t.name }}
          </button>
          <div v-if="!taskStore.taskList.length" class="dk-pop-empty">还没有任务，新建一个吧</div>
          <button class="dk-pop-item sub" @click="newTaskFromDock"><LineIcon name="plus" :size="16" />新建任务</button>
        </template>
        <button class="dk-pop-item" @click="toggleInject"><LineIcon name="plug" :size="16" />接口注入（工具接口）</button>
        <template v-if="injectOpen">
          <div v-if="!enabledPlugins.length" class="dk-pop-empty">
            没有已启用的插件，请先到「扩展中心」安装或启用
          </div>
          <button
            v-for="p in enabledPlugins"
            :key="p.id"
            class="dk-pop-item sub"
            :title="p.description || p.id"
            @click="injectPlugin(p)"
          >
            {{ pluginTypeIcon(p.type) }} {{ p.name }}
            <span class="dk-pop-meta">v{{ p.version }} · {{ p.methods.length }} 方法</span>
          </button>
        </template>
        <div class="dk-pop-sep"></div>
        <button class="dk-pop-item" @click="pickAndUpload"><LineIcon name="image" :size="16" />图生代码</button>
        <button class="dk-pop-item" @click="openCraft"><LineIcon name="crop" :size="16" />像素裁图</button>
        <button v-if="desktop" class="dk-pop-item" @click="reload"><LineIcon name="refresh" :size="16" />刷新网页</button>
      </div>
    </div>

    <!-- 语音实时转写浮标 -->
    <div v-if="listening" class="voice-live">
      <span class="vl-dot"></span>
      <span class="vl-text">{{ voiceText || interimText || "正在聆听…" }}</span>
    </div>
    </template>
    <!-- 聊天模式：坞里只剩这颗模式切换（编程项全部隐藏） -->
    <ModeBubble v-if="!mode.isBuild" class="dock-mode" />
    </div>
  </div>

  <!-- 添加快捷指令弹窗（Teleport 到 body，自带隐藏原生网页逻辑） -->
  <MacroDialog :open="macroOpen" @close="macroOpen = false" />
  <CraftPixelPanel v-if="craftOpen" @close="craftOpen = false" />
  <!-- 软件功能引导：从气泡 🎓 直接打开 -->
  <FeatureGuide v-model:open="guideOpen" />
  <!-- 今日免费额度看板：进度条 + 剩余 token + 绑定自己的 Key 入口 -->
  <UsagePanel v-model:open="usageOpen" />

  <!-- 技能说明弹窗：右键技能项打开，展示该技能的功能定位与使用方法（技能 md 原文渲染） -->
  <Teleport to="body">
    <div v-if="infoOpen && infoSkill" class="skill-mask" @click="infoOpen = false">
      <div class="skill-card" @click.stop>
        <div class="sc-head">
          <div class="sc-title">{{ infoSkill.title }}</div>
          <button class="sc-close" title="关闭（Esc）" @click="infoOpen = false"><LineIcon name="close" /></button>
        </div>
        <div class="sc-meta">
          <span class="sc-badge">{{ infoSkill.language === "html" ? "H5 / Web" : infoSkill.language === "python" ? "Python" : "C++" }}</span>
          <span v-if="infoSkill.packaged">技能包 v{{ infoSkill.version || "—" }}</span>
          <span v-else>内置技能 · {{ (infoSkill.bytes / 1024).toFixed(1) }} KB</span>
          <span class="sc-name">{{ infoSkill.name }}</span>
        </div>
        <div v-if="infoHtml" class="sc-body md" v-html="infoHtml"></div>
        <pre v-else class="sc-body raw">{{ infoRaw || "正在读取技能说明…" }}</pre>
        <div class="sc-foot">
          <span class="sc-tip">左键选用 · 右键随时查看说明</span>
          <button class="sc-use" @click="useInfoSkill">使用这个技能</button>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
/* 停靠栏：中栏文档流里的一行，与面板同宽，常驻可见。
   无鼠标悬停时自动变淡半透明（让中间网页显得更开阔），悬停或菜单/语音展开时恢复全透明。
   半透明仍可点击（opacity 不影响事件），功能入口不丢失。 */
.dock-root {
  flex-shrink: 0;
  display: flex; align-items: center;
  /* safe center：极端窄到仍放不下时，溢出只往右侧走，不会把左边的🎙/📷顶出栏外 */
  justify-content: safe center;
  width: 100%; height: 48px;
  background: var(--bg-base);
  border-top: 1px solid var(--border-color);
  pointer-events: auto;
  opacity: 0.38;
  transition: opacity 0.28s ease;
}
.dock-root:hover,
.dock-root.menu-open { opacity: 1; }
.dock {
  position: relative;
  display: flex; align-items: center; gap: 4px; row-gap: 6px;
  /* 窄栏时换行，而不是把常驻按钮收进「⋯」或硬裁掉（用户明确要求这些按钮常驻可见） */
  flex-wrap: wrap;
  padding: 0 6px;
  /* 宽度上限跟着中栏走：JS 量测收缩之前，绝不先把图标甩出栏外被硬裁 */
  max-width: 100%;
  border-radius: 999px;
  background: transparent;
  pointer-events: auto;
  user-select: none;
  touch-action: none;
}
.dock * { user-select: none; }
/* V6.3 插件唤醒芯片：主脑按需加载插件后点亮，「进行中」语义走发光蓝 */
.wake-chip {
  display: flex; align-items: center; gap: 6px;
  height: 28px; padding: 0 8px 0 10px; margin-right: 2px;
  border-radius: 999px; flex-shrink: 0;
  background: color-mix(in srgb, var(--accent) 12%, transparent);
  border: 1px solid var(--line-strong);
  color: var(--t1);
  font-size: 12px; line-height: 1;
  white-space: nowrap; max-width: 340px; overflow: hidden;
}
.wake-dot {
  width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0;
  background: var(--c-glow);
  animation: wte-breathe 1.6s ease-in-out infinite;
}
.wake-label { overflow: hidden; text-overflow: ellipsis; }
.wake-clear {
  border: none; background: transparent; color: inherit;
  cursor: pointer; font-size: 12px; opacity: 0.75; padding: 2px;
  display: flex; align-items: center;
}
.wake-clear:hover { opacity: 1; }
.dk-btn {
  position: relative;
  width: 36px; height: 36px; flex-shrink: 0;
  display: flex; align-items: center; justify-content: center; gap: 4px;
  /* 默认透明边框（占位不塌陷）。图标静息为中性灰，悬停 = 中性填充 + 常规描边；
     发光只留给主按钮与「进行中」的节点，所以这里不再是虚线呼吸圈 */
  border: 1px solid transparent; border-radius: 999px; cursor: pointer;
  background: transparent; color: var(--t2);
  transition: background var(--dur), color var(--dur), border-color var(--dur), box-shadow var(--dur);
}
.dk-btn:hover:not(:disabled) { background: var(--ink-1); border-color: var(--line-strong); color: var(--t1); }
.dk-btn:disabled { opacity: 0.4; cursor: not-allowed; }
.dk-btn.open {
  background: color-mix(in srgb, var(--accent) 14%, transparent);
  border-color: var(--line-strong); color: var(--accent);
}
@keyframes wte-breathe {
  0%, 100% { box-shadow: 0 0 2px 0 color-mix(in srgb, var(--accent) 35%, transparent); }
  50% { box-shadow: 0 0 9px 1px color-mix(in srgb, var(--accent) 80%, transparent); }
}
.dk-label { font-size: 12px; font-weight: 600; }
/* 技能按钮：图标 + 「技能」字样，点开选择目标语言 */
.dk-btn.skill { width: auto; max-width: 96px; padding: 0 10px; gap: 5px; }
.dk-btn.listening {
  color: var(--c-alert); background: color-mix(in srgb, var(--c-alert) 18%, transparent);
  animation: dk-pulse 1.1s ease-in-out infinite;
}
@keyframes dk-pulse { 50% { background: color-mix(in srgb, var(--c-alert) 34%, transparent); } }
.dk-btn.auto.on { color: var(--accent); }
/* 终止任务：警报红，常驻可见（不再只在托管中显示），点一下就停抓取+强杀子进程 */
.dk-btn.stop {
  color: var(--c-alert);
  background: color-mix(in srgb, var(--c-alert) 16%, transparent);
  border: 1px solid color-mix(in srgb, var(--c-alert) 45%, transparent);
}
.dk-btn.stop:hover { background: color-mix(in srgb, var(--c-alert) 30%, transparent); color: var(--c-alert); }
.dk-dot { position: absolute; top: 6px; right: 6px; width: 6px; height: 6px; border-radius: 50%; background: var(--t3); }
.dk-dot.on { background: var(--c-glow); box-shadow: 0 0 6px color-mix(in srgb, var(--accent) 60%, transparent); }
.dk-sep { width: 1px; height: 22px; margin: 0 2px; background: var(--line); flex-shrink: 0; }
.dk-wrap { position: relative; }
.dk-pop {
  position: absolute; bottom: calc(100% + 10px); left: 50%; transform: translateX(-50%);
  z-index: 80; min-width: 160px; display: flex; flex-direction: column; gap: 1px;
  padding: 4px; background: var(--surface-2);
  border: 1px solid var(--line-strong); border-radius: var(--r-sm);
  box-shadow: var(--shadow-panel);
}
.dk-pop.wide { min-width: 220px; max-height: 320px; overflow-y: auto; }
/* 自适应收缩区：把放不下的图标搬进「更多」后的容器 */
.dk-fit { display: flex; flex-direction: column; gap: 1px; }
.dk-fit-mode { display: flex; align-items: center; gap: 8px; padding: 4px 8px 6px; }
.dk-fit-note { font-size: 12px; color: var(--t3); white-space: nowrap; }
/* 「更多」菜单在坞最右：改成右对齐贴按钮右缘，向左展开，
   避免以按钮居中弹出时右半边越过中栏右分隔线、被右侧代码面板压住/裁掉 */
.dk-pop.right { left: auto; right: 0; transform: none; }
.dk-pop-head { padding: 5px 10px 7px; font-size: 12px; color: var(--t3); }
/* 技能搜索：粘在弹窗顶部，列表再长也不用滚回去找输入框 */
.dk-skill-search {
  position: sticky; top: 0; z-index: 2;
  display: flex; align-items: center; gap: 4px;
  padding: 2px 6px 6px; background: var(--surface-2);
}
.dk-skill-search input {
  flex: 1; min-width: 0; padding: 6px 8px; font-size: 12px;
  border-radius: var(--r-sm); border: 1px solid var(--line);
  background: var(--surface-0); color: var(--t1); outline: none;
}
.dk-skill-search input:focus { border-color: var(--accent); }
.dk-skill-clear {
  flex-shrink: 0; width: 22px; height: 22px; border: none; border-radius: var(--r-sm);
  background: transparent; color: var(--t3); font-size: 12px; cursor: pointer;
}
.dk-skill-clear:hover { background: var(--ink-1); color: var(--t1); }
/* 技能行：标题占满剩余宽度并省略，版本号贴右（版本只在技能包里才有） */
.dk-pop-item.skill-item { display: flex; align-items: center; gap: 8px; width: 100%; }
.dk-skill-name { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
/* 菜单项 = 线性图标 + 文字，一行对齐 */
.dk-pop-item {
  display: flex; align-items: center; gap: 8px;
  text-align: left; white-space: nowrap; font-size: 13px; padding: 8px 10px;
  border: none; border-radius: var(--r-sm); background: transparent; color: var(--t2); cursor: pointer;
}
.dk-pop-item:hover { background: var(--ink-1); color: var(--t1); }
.dk-pop-item.active { background: color-mix(in srgb, var(--accent) 14%, transparent); color: var(--accent); }
/* 站点列表 / 一键添加网页的样式已随功能搬到 SiteManager.vue（那份自带样式，不在这里留空壳） */
.dk-pop-sep { height: 1px; margin: 3px 2px; background: var(--line); }
/* 二级展开项（分任务 / 接口注入的子列表）与空态、元信息 */
.dk-pop-item.sub { padding-left: 22px; font-size: 12px; }
.dk-pop-empty { padding: 7px 10px 9px; font-size: 12px; color: var(--t3); line-height: 1.5; }
.dk-pop-meta { margin-left: auto; font-size: 12px; color: var(--t3); }
.dk-pop-item.sub .dot {
  width: 7px; height: 7px; border-radius: 50%; flex-shrink: 0;
  background: var(--t3); display: inline-block;
}
.dk-pop-item.sub .dot.thinking { background: var(--c-gold); }
.dk-pop-item.sub .dot.coding { background: var(--c-gold); }
.dk-pop-item.sub .dot.compiling { background: var(--c-glow); }
.dk-pop-item.sub .dot.success { background: var(--c-glow); }
.dk-pop-item.sub .dot.error { background: var(--c-alert); }
.voice-live {
  position: absolute; bottom: calc(100% + 12px); left: 50%; transform: translateX(-50%);
  display: flex; align-items: center; gap: 8px; max-width: 320px;
  padding: 8px 14px; border-radius: var(--r-lg);
  background: var(--surface-2); border: 1px solid color-mix(in srgb, var(--c-alert) 45%, transparent);
  color: var(--t1); font-size: 13px; box-shadow: var(--shadow-panel);
}
.vl-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--c-alert); flex-shrink: 0; animation: dk-pulse 1.1s infinite; }
.vl-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* —— 技能选择弹层（居中，不再贴着坞按钮被裁）——
   注意必须用 .skill-card.skill-picker 双重类：.skill-card 在后面定义，单类会把它
   的 720px 宽度重新盖回来（上一版就是这样"改了没变"）。 */
.skill-card.skill-picker {
  width: min(480px, calc(84vw / var(--ui-scale, 1)));
  max-height: calc(76vh / var(--ui-scale, 1));
}
.sp-hint { font-size: 12px; color: var(--t3); white-space: nowrap; }
.sp-list {
  flex: 1; min-height: 0; overflow-y: auto;
  display: flex; flex-direction: column; gap: 1px;
  padding: 4px 8px 10px;
}

/* —— 技能说明弹窗（右键技能项打开）—— */
.skill-mask {
  position: fixed; inset: 0; z-index: 3000;
  display: flex; align-items: center; justify-content: center;
  background: rgba(0, 0, 0, 0.45);
}
.skill-card {
  width: min(720px, calc(84vw / var(--ui-scale, 1))); max-height: calc(78vh / var(--ui-scale, 1));
  display: flex; flex-direction: column; overflow: hidden;
  background: var(--surface-1); border: 1px solid var(--line-strong);
  border-radius: var(--r-lg); box-shadow: var(--shadow-panel);
}
.sc-head { display: flex; align-items: center; gap: 10px; padding: 14px 16px 8px; }
.sc-title { flex: 1; font-size: 14px; font-weight: 600; color: var(--t1); }
.sc-close {
  display: flex; align-items: center; justify-content: center;
  width: 26px; height: 26px; flex-shrink: 0; font-size: 12px;
  border: 1px solid var(--line); border-radius: var(--r-sm);
  background: transparent; color: var(--t3); cursor: pointer;
}
.sc-close:hover { color: var(--t1); border-color: var(--accent); }
.sc-meta {
  display: flex; align-items: center; gap: 12px;
  padding: 0 16px 10px; font-size: 12px; color: var(--t3);
  border-bottom: 1px solid var(--line);
}
.sc-badge { color: var(--accent); font-weight: 600; }
.sc-name { margin-left: auto; opacity: 0.7; font-family: var(--font-mono); }
.sc-body {
  flex: 1; overflow: auto; padding: 14px 18px;
  font-size: 13px; line-height: 1.75; color: var(--t1);
}
.sc-body.raw {
  margin: 0; white-space: pre-wrap; word-break: break-word;
  font-family: var(--font-mono); font-size: 13px; color: var(--t2);
}
.sc-foot {
  display: flex; align-items: center; gap: 12px;
  padding: 10px 16px; border-top: 1px solid var(--line); background: var(--surface-1);
}
.sc-tip { flex: 1; font-size: 12px; color: var(--t3); }
.sc-use {
  padding: 6px 14px; font-size: 12px; cursor: pointer;
  border: 1px solid var(--accent); border-radius: var(--r-sm);
  background: transparent; color: var(--accent);
}
.sc-use:hover { background: var(--accent); color: #fff; }
/* v-html 渲染的 Markdown 没有 scoped 属性，必须用 :deep 才能命中 */
.md :deep(h1), .md :deep(h2), .md :deep(h3) { margin: 12px 0 6px; font-size: 13px; color: var(--text-main); }
.md :deep(h1) { font-size: 15px; }
.md :deep(p) { margin: 6px 0; }
.md :deep(ul), .md :deep(ol) { margin: 6px 0 6px 20px; padding: 0; }
.md :deep(li) { margin: 3px 0; }
.md :deep(code) {
  padding: 1px 4px; border-radius: var(--r-sm); background: var(--surface-2);
  font-family: var(--font-mono); font-size: 12px;
}
.md :deep(pre) {
  padding: 10px 12px; border-radius: 8px; overflow: auto;
  background: var(--bg-base); border: 1px solid var(--border-color);
}
.md :deep(pre code) { background: transparent; padding: 0; }
.md :deep(table) { border-collapse: collapse; font-size: 12px; }
.md :deep(th), .md :deep(td) { border: 1px solid var(--border-color); padding: 4px 8px; }
.md :deep(blockquote) { margin: 8px 0; padding: 2px 10px; border-left: 3px solid var(--accent); color: var(--text-muted); }
.md :deep(a) { color: var(--accent); }
.md :deep(hr) { border: none; border-top: 1px solid var(--border-color); margin: 10px 0; }
</style>