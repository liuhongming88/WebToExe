<script setup lang="ts">
import { computed, nextTick, onMounted, onBeforeUnmount, ref, watch } from "vue";
import { useRouter } from "vue-router";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import TabBar from "../TabBar.vue";
import AgentLog from "../AgentLog.vue";
import PlanPipeline from "../plan/PlanPipeline.vue";
import TraceTimeline from "../trace/TraceTimeline.vue";
import CodePreview from "../code/CodePreview.vue";
import LivePreviewPanel from "../code/LivePreviewPanel.vue";
import ArtifactsPanel from "../code/ArtifactsPanel.vue";
import ProjectFilesPanel from "../code/ProjectFilesPanel.vue";
import TerminalPanel from "../code/TerminalPanel.vue";
import RightPanel from "../workbench/RightPanel.vue";
import QtEnvModal from "../workbench/QtEnvModal.vue";
import EnvGuideModal from "../workbench/EnvGuideModal.vue";
import AndroidEnvModal from "../workbench/AndroidEnvModal.vue";
import EnvDeployModal from "../workbench/EnvDeployModal.vue";
import ClarifyModal from "../workbench/ClarifyModal.vue";
import KidHome from "../kid/KidHome.vue";
import DevTerminal from "../dev/DevTerminal.vue";
import SkillDiscoverModal from "../skills/SkillDiscoverModal.vue";
import ExtensionHub from "../ExtensionHub.vue";
import TitleBar from "./TitleBar.vue";
import { videoApi } from "../../api/modules/video";
import NewProjectPopover from "./NewProjectPopover.vue";
import ProjectListPopover from "./ProjectListPopover.vue";
import FeatureGuide from "../common/FeatureGuide.vue";
import OnboardingOverlay from "../common/OnboardingOverlay.vue";
import ToastHost from "../common/ToastHost.vue";
import CommandPalette from "../code/CommandPalette.vue";
import RiskGuard from "../common/RiskGuard.vue";
import ClipboardImagePrompt from "../common/ClipboardImagePrompt.vue";
import SecurityGate from "../common/SecurityGate.vue";
import RedlineAlert from "../common/RedlineAlert.vue";
import BudgetCapDialog from "../common/BudgetCapDialog.vue";
import AutoScavengeBubble from "../common/AutoScavengeBubble.vue";
import UiClonerModal from "../common/UiClonerModal.vue";
import FilePreviewHost from "../common/FilePreviewHost.vue";
import { useKidmodeStore } from "../../stores/kidmode";
import { useDevmodeStore } from "../../stores/devmode";
import { useLayoutStore, watchLayoutPersist, BRAIN_MIN_H } from "../../stores/layout";
import type { HubTab } from "../dev/hubTabs";
import { useChatStore } from "../../stores/chat";
import { useSkillsStore } from "../../stores/skills";
import { api, errMsg, type ProjectMeta } from "../../api/invoke";
import { useThemeStore } from "../../stores/theme";
import { useProjectStore } from "../../stores/project";
import { voice } from "../../utils/voiceKernel";
import { useWebchatStore } from "../../stores/webchat";
import { useAssistantPhaseStore } from "../../stores/assistantPhase";
import { usePreviewStore } from "../../stores/preview";
import { useProblemsStore } from "../../stores/problems";
import { useCommandPaletteStore } from "../../stores/commandPalette";
import { useLogStore } from "../../stores/log";
import { useBuildStore } from "../../stores/build";
import { useTaskStore } from "../../stores/taskStore";
import { MCP_INTENT_RE, useOrchestratorStore } from "../../stores/orchestrator";
import { useAutoScavengeStore } from "../../stores/autoScavenge";
import { useSecurityStore } from "../../stores/security";
import { useEmployeeStore, mentionCandidates, activeMentionToken, mentionToken, type EmployeeMeta } from "../../stores/employee";
import { useRequirementStore } from "../../stores/requirement";
import { useAgentStore } from "../../stores/agent";
import { useSessionModeStore } from "../../stores/sessionMode";
import { useWorkbenchModeStore } from "../../stores/workbenchMode";
import { useVoiceStore } from "../../stores/voice";
import { routeVoiceCommand } from "../../utils/voiceRouter";
import { useVideoPluginStore } from "../../stores/videoPlugin";
import StartupSplash from "../StartupSplash.vue";
import AssistantFace from "../assistantFace/AssistantFace.vue";
import { PHASE_FACE, LISTENING_FACE, SPEAKING_FACE } from "../assistantFace/faces";

const kid = useKidmodeStore();
const dev = useDevmodeStore();
const mode = useSessionModeStore();
const workbench = useWorkbenchModeStore();
const webchat = useWebchatStore();
const theme = useThemeStore();
const layout = useLayoutStore();
const chat = useChatStore();
const requirement = useRequirementStore();
const project = useProjectStore();
const preview = usePreviewStore();
const problems = useProblemsStore();
const palette = useCommandPaletteStore();
const logs = useLogStore();
const build = useBuildStore();
const taskStore = useTaskStore();
const orchestrator = useOrchestratorStore();
const autoScavenge = useAutoScavengeStore();
const security = useSecurityStore();
const employee = useEmployeeStore();
const agent = useAgentStore();
const router = useRouter();
const videoPlugin = useVideoPluginStore();

// ===== 3D 助手情绪系统（统一状态源：stores/assistantPhase）=====
// 聊天面板左栏、语音台居中、右下角悬浮球三处共用同一 phase；聆听/播报/执行/成功/失败五态。
const assistant = useAssistantPhaseStore();

// ===== 助手交互（点击语音对话 / 右键菜单 / 圆表情随状态切换） =====
const voiceStore = useVoiceStore();
/** 助手语音对话进行中（防重入） */
const assistantBusy = ref(false);
const lastVoiceHitAt = ref(0);
/** 助手悬浮提示（聆听中/已派发/出错），短暂显示 */
const assistantHint = ref("");
let assistantHintTimer: ReturnType<typeof setTimeout> | null = null;
/** 右键菜单位置（null = 关闭） */
const assistantMenu = ref<{ x: number; y: number } | null>(null);


function showAssistantHint(msg: string, ms = 2600) {
  assistantHint.value = msg;
  if (assistantHintTimer) clearTimeout(assistantHintTimer);
  assistantHintTimer = setTimeout(() => (assistantHint.value = ""), ms);
}

/** 悬浮球表情：聆听→专注 / 播报→应答 / 其余→主状态圆表情（三模式一致） */
const fabFace = computed(() => {
  if (assistant.listening) return LISTENING_FACE.src;
  if (assistant.speaking) return SPEAKING_FACE.src;
  return (PHASE_FACE[assistant.phase] ?? PHASE_FACE.idle).src;
});

/** 点助手 = 直接语音：录音 → 识别 → 文字进对话框（brainInput），由用户确认后发送 */
function startAssistantTalk() {
  if (assistantBusy.value || voice.listening) return;
  if (voiceStore.ttsReplyOn) {
    // 播报优先打断：开始听之前先停掉未念完的回复
    voice.stop();
  }
  assistantBusy.value = true;
  showAssistantHint("🎤 聆听中…请说需求");
  const ok = voice.listen({
    lang: "zh-CN",
    interimResults: true,
    continuous: false,
    onInterim: (t) => {
      // 边说边渲染：识别到的中间结果实时填进对话框（与麦克风按钮一致）
      if (t) brainInput.value = t;
    },
    onFinal: (text) => {
      const t = (text ?? "").trim();
      assistantBusy.value = false;
      if (!t) {
        showAssistantHint("没有听到内容，请再试一次");
        return;
      }
      // L8 S3：热词短路——命中直接执行，不进主脑、不耗 token
      const route = routeVoiceCommand(t, {
        inputActive: false,
        lastHitAt: lastVoiceHitAt.value,
        now: Date.now(),
      });
      if (route.hit) {
        lastVoiceHitAt.value = Date.now();
        void executeVoiceCommand(route.hit.command);
        showAssistantHint(`⚡ 语音指令：${route.hit.label}`, 2000);
        return;
      }
      // 识别结果进对话框（不再静默直连派发）：用户能在对话框看到/改这句话再发
      brainInput.value = t;
      showAssistantHint(`已填入对话框：${t.slice(0, 18)}${t.length > 18 ? "…" : ""}`, 3200);
    },
    onStateChange: (v) => {
      if (!v) assistantBusy.value = false;
    },
    onError: (msg) => {
      assistantBusy.value = false;
      showAssistantHint(`语音输入失败：${msg}`);
    },
  });
  if (!ok) {
    assistantBusy.value = false;
    showAssistantHint("当前环境不支持语音输入（需 Chromium 内核 WebView2）");
  }
}

/** L8 S3：执行语音热词指令（不进主脑） */
async function executeVoiceCommand(cmd: string) {
  switch (cmd) {
    case "stop":
      voice.stop();
      if (voiceStore.ttsReplyOn) voice.cancelSpeak();
      break;
    case "minimize":
      try { await (window as any).__TAURI__?.window?.getCurrent?.()?.minimize?.(); } catch { /* 忽略 */ }
      break;
    case "maximize":
      try { await (window as any).__TAURI__?.window?.getCurrent?.()?.toggleMaximize?.(); } catch { /* 忽略 */ }
      break;
    case "openSettings":
      void router.push("/settings");
      break;
    case "compile":
      if (project.root) void build.start(project.root);
      else logs.push("SYS", "还没有项目目录", "warn");
      break;
  }
}

/** 右键助手：打开菜单 */
function openAssistantMenu(e: MouseEvent) {
  e.preventDefault();
  assistantMenu.value = { x: e.clientX, y: e.clientY };
}
function closeAssistantMenu() {
  assistantMenu.value = null;
}
/** 菜单项：打开设置 / 收起·展开 / 语音播报开关 / 切换形象 */
function assistantMenuAction(action: "settings" | "toggleVoice") {
  assistantMenu.value = null;
  switch (action) {
    case "settings":
      void router.push("/settings");
      break;
    case "toggleVoice":
      voiceStore.toggleTtsReply();
      showAssistantHint(voiceStore.ttsReplyOn ? "🔊 回复播报已开启" : "🔇 回复播报已关闭");
      break;
  }
}

/** 👋 启动问候语：助手挂载后播报一次（文本浮在助手旁 + TTS 念出来）。受「回复播报」开关控制，右键助手可关。 */
const ASSISTANT_GREETING =
  "你好，我是你的智能助手小W。有什么我可以帮你的吗？写代码、操作软件、生成网页，都可以交给我。";
let greeted = false;
function greetOnce() {
  if (greeted) return;
  greeted = true;
  showAssistantHint("👋 " + ASSISTANT_GREETING, 5200);
  if (voiceStore.ttsReplyOn) {
    // 略等一帧让开机视频/首启引导稳定后再开口，避免被系统首帧音频卡顿打断
    setTimeout(() => voice.speak(ASSISTANT_GREETING, { rate: 1.0, lang: "zh-CN" }), 600);
  }
}


// 扩展中心 Popover 显隐（侧边栏「扩展中心」按钮切换，v-model:visible 受控）
const showExtension = ref(false);
// V8.0 顶栏快捷入口：扩展中心组件实例 ref（TitleBar 📱 点击时定位【手机遥控】Tab）
const extHubRef = ref<InstanceType<typeof ExtensionHub> | null>(null);
/** TitleBar 📱：打开扩展中心并直达【手机遥控】Tab（等一帧，确保弹层已渲染可切 Tab） */
async function openMobileFromTitle() {
  showExtension.value = true;
  await nextTick();
  // 带上来源界面名：返回按钮提示「返回开发者模式 / 儿童模式 / 专业模式」
  const origin = workbench.label;
  extHubRef.value?.focusTab?.("mobile", origin);
}
/**
 * 👦 儿童模式右上角 🎁：打开扩展中心并直达【Token 福利】Tab。
 * 儿童模式下 rail 不渲染，扩展中心实例已提到根级（Teleport to body），所以照样能弹。
 * 等一帧确保 Modal 已挂载再切 Tab（否则 focusTab 打在上一个实例上无效）。
 */
async function openTokenFromKid() {
  showExtension.value = true;
  await nextTick();
  extHubRef.value?.focusTab?.("token", "儿童模式");
}
/** 🎓 标题栏新手引导按钮：打开全局唯一的功能引导弹窗（showGuide） */
function openGuideFromTitle() {
  showGuide.value = true;
}
/**
 * 开机启动层（中栏那一块）：
 *   视频播完 = 放行网页闸门；收掉启动层 = 强制落「开发者终端」（开机不露网页）。
 */
function onBootReady() {
  void webchat.markSplashReady();
}
function onBootFinished() {
  // 开机姿态由 sessionMode 决定（默认专业=chat；上次停在编程=build）。
  // 不再无条件强制「build + 开发者终端」——需求明确「正常启动进入专业模式」。
  // 仅当用户上次确实停在编程（build）才落开发者终端；否则保持专业（chat，网页 AI 露出）。
  if (mode.isBuild && !dev.enabled) dev.setEnabled(true);
  // 启动层已收尾（或本次不播）：此时才允许首启功能引导弹出，避免两层叠加。
  flushPendingGuide();
}
/**
 * 🎁 打开扩展中心并直达【Token 福利】Tab（来源按当前模式标注）。
 * 供 DevTerminal 的福利图标（emit open-welfare）与设置页跨路由请求（consume 标志）复用。
 */
async function openTokenFromTitle() {
  showExtension.value = true;
  await nextTick();
  const origin = workbench.label;
  extHubRef.value?.focusTab?.("token", origin);
}
/**
 * 💡 打开扩展中心并直达【提示词】Tab（prompts.chat 搜索）。
 * 入口：开发者对话栏 💡 图标（emit open-prompts）/ 专业模式输入工具栏 💡 图标（layout store）。
 */
async function openPromptsHub(origin?: string) {
  showExtension.value = true;
  await nextTick();
  const from = origin || workbench.label;
  extHubRef.value?.focusTab?.("prompts", from);
}
/**
 * 🛠 开发者终端「工具岛」统一入口：甲板上的芯片把「要开扩展中心哪一页」交回这里。
 * 组件树深处的甲板拿不到 ExtensionHub 实例，只有持实例的 MainLayout 能 focusTab；
 * 旧的两条专用 emit（open-welfare / open-prompts）已收口成这一条，来源界面名照旧自动判断。
 */
async function openHubFromDev(tab: HubTab) {
  showExtension.value = true;
  // 必须先等一帧：弹层刚置位还没挂载，此刻 focusTab 会打在上一个实例上
  await nextTick();
  const origin = workbench.label;
  extHubRef.value?.focusTab?.(tab, origin);
}
/**
 * 💡 组件已挂载时的请求：控制坞（FloatingDock）点击只是置 store 标志，
 * 而 onMounted 只在冷启动那一刻跑一次——不监听就只能"点了没反应"。
 * 真实机验收抓到过这个哑火，别再改回去。
 */
watch(
  () => layout.pendingOpenPrompts,
  (pending) => {
    if (pending && layout.consumeOpenPrompts()) void openPromptsHub();
  }
);
// 新建项目面板显隐（从按钮上方展开；window.prompt 会弹在窗口中央被原生网页盖住）
const showNewProject = ref(false);
// 项目列表面板显隐（左栏底部「项目列表」按钮；单击展开详情，双击切换）
const showProjectList = ref(false);
const newProjBtn = ref<HTMLElement | null>(null);
// 功能引导：首次启动（已登录且没看过）自动弹一次；之后从控制坞「更多」或设置页进入
const LS_GUIDE_SEEN = "webtoexe.feature_guide.seen";
const showGuide = ref(false);
// 首启引导不立刻弹：等开机启动层收起后再显示。
// 否则启动动画（z-index 3000）还在播时引导就冒出来，从全局设置切回主界面会看到
// 「启动画面 + 功能引导」两层叠加、引导被启动层截断，界面显示完全乱套。
let guidePending =
  localStorage.getItem(LS_GUIDE_SEEN) !== "1" &&
  localStorage.getItem("webtoexe.has_logged_in") === "1";
function flushPendingGuide() {
  if (!guidePending) return;
  guidePending = false;
  localStorage.setItem(LS_GUIDE_SEEN, "1");
  showGuide.value = true;
}

// 右栏不能停留在「代码预览关闭」的死状态：真到这一步就没有任何入口能把它撑开
if (!layout.showCode) layout.showCode = true;

// 冷启动固定进入专业模式（不恢复上次的开发者/儿童模式）

/**
 * 运行时窗口图标（任务栏 / 窗口左上角 / Alt+Tab）跟着模式走：
 * 👦 儿童 = 粉色、🚀 开发者 / 🛠 专业（正常）= 深蓝主图标（浅色任务栏里也清晰可见）。
 * 只调用窗口 API 换图标，绝不写 .lnk——桌面快捷方式永远是深蓝主图标。
 * immediate 保证冷启动也立刻同步（冷启动档位见 workbench.mode：没选过=专业，选过=恢复）。
 */
const runtimeIconMode = computed<"kid" | "pro" | "dev">(() => workbench.mode);
watch(
  runtimeIconMode,
  (mode) => {
    void api.setRuntimeIcon(mode);
  },
  { immediate: true },
);

/** 左右栏宽度：拖拽亮蓝分隔线调整；rightW = null 时沿用默认 29%。
 *  中栏最小宽度固定：窗口再缩也不能把输入框和工具按钮挤变形。 */
const CENTER_MIN_W = 640;
// 左栏默认 340px：扩展中心弹窗严格落在左栏 HTML 带内（原生 Webview 只在中栏），
// 加宽后输入框/按钮不再被挤成两截，也不必把弹窗越界到网页区域去。
const railW = ref(340);
const rightW = ref<number | null>(null);
const resizing = ref(false);

/** 拖拽左分隔线：调整左栏宽度（240~520px，下限保证扩展中心弹窗仍可用） */
function startRailDrag(e: PointerEvent) {
  e.preventDefault();
  const body = (e.currentTarget as HTMLElement).closest(".body") as HTMLElement | null;
  const left = body?.getBoundingClientRect().left ?? 0;
  resizing.value = true;
  // 移动阈值：双击时鼠标常有 1~2px 抖动，低于阈值不视为拖拽，
  // 避免 pointerdown 误把「折叠态」重置为 false，导致后续 dblclick 又走「再折叠」分支而无法展开。
  const startX = e.clientX;
  let dragging = false;
  const move = (ev: PointerEvent) => {
    if (!dragging && Math.abs(ev.clientX - startX) < 5) return;
    dragging = true;
    railCollapsed.value = false; // 真正拖拽才退出折叠态
    // 上限同时受「中栏最小宽度」约束：拖宽左栏不能把中栏挤到变形
    const rightNow = rightW.value ?? 420;
    const maxByCenter = Math.round(window.innerWidth - rightNow - CENTER_MIN_W);
    railW.value = Math.round(Math.min(520, maxByCenter, Math.max(240, ev.clientX - left)));
  };
  const up = () => {
    resizing.value = false;
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
}

/** 拖拽中/右分隔线：调整右栏宽度（最小 380px，且中栏不得低于 CENTER_MIN_W） */
function startRightDrag(e: PointerEvent) {
  e.preventDefault();
  const main = (e.currentTarget as HTMLElement).closest(".main-content") as HTMLElement | null;
  const rect = main?.getBoundingClientRect();
  if (!rect) return;
  resizing.value = true;
  const max = Math.max(
    380,
    Math.min(Math.round(rect.width * 0.62), Math.round(rect.width - CENTER_MIN_W)),
  );
  // 移动阈值：双击抖动不误重置折叠态（见 startRailDrag 注释）
  const startX = e.clientX;
  let dragging = false;
  const move = (ev: PointerEvent) => {
    if (!dragging && Math.abs(ev.clientX - startX) < 5) return;
    dragging = true;
    rightCollapsed.value = false;
    rightW.value = Math.round(Math.min(max, Math.max(380, rect.right - ev.clientX)));
  };
  const up = () => {
    resizing.value = false;
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
}

/** 左栏折叠态：双击左分隔线把宽度切到 0，再双击恢复原始宽度 */
const railCollapsed = ref(false);
const railPrevW = ref(340);
function toggleRailCollapse() {
  if (railCollapsed.value) {
    railW.value = railPrevW.value;
    railCollapsed.value = false;
  } else {
    railPrevW.value = railW.value || 340;
    railW.value = 0;
    railCollapsed.value = true;
  }
}

/** 右栏折叠态：双击右分隔线把宽度切到 0，再双击恢复原始宽度（null 表示沿用默认 38%） */
const rightCollapsed = ref(false);
const rightPrevW = ref<number | null>(null);
function toggleRightCollapse() {
  if (rightCollapsed.value) {
    rightW.value = rightPrevW.value ?? null;
    rightCollapsed.value = false;
  } else {
    rightPrevW.value = rightW.value ?? null;
    rightW.value = 0;
    rightCollapsed.value = true;
  }
}

/** 主脑指令控制台（专业模式底部单行栏）：统一收口「需求 / 装软件 / 语音 / 编译」四类意图 */
const brainInput = ref("");

// ===== 🧹 清空当前会话（输入框右侧独立图标，二次确认，替代三点菜单里的旧入口）=====
const clearArmed = ref(false);
let clearArmTimer: ReturnType<typeof setTimeout> | null = null;
function onClearConversation() {
  // 第一次点击只进入「待确认」态（3 秒内不点即自动撤销），避免误清
  if (!clearArmed.value) {
    clearArmed.value = true;
    if (clearArmTimer) clearTimeout(clearArmTimer);
    clearArmTimer = setTimeout(() => {
      clearArmed.value = false;
      clearArmTimer = null;
    }, 3000);
    return;
  }
  if (clearArmTimer) {
    clearTimeout(clearArmTimer);
    clearArmTimer = null;
  }
  clearArmed.value = false;
  // 正在跑主脑：先请求后端取消（best-effort）+ 释放互斥锁 + 停看门狗，再原地复位
  const task = taskStore.activeTask;
  if (task) {
    const running =
      task.status === "thinking" || task.status === "coding" || task.status === "compiling";
    if (running) {
      void api.orchestratorCancel(task.id).catch(() => {});
      agent.releaseMain(task.id);
      taskStore.stopWatchdog();
    }
    // 让中间网页开新对话（桥接未就绪时静默降级，不阻断）
    void agent.ensureFreshChat().catch(() => {});
    // 复位当前任务态：清空日志/代码/状态，输入框解锁
    task.logs = [];
    task.currentCode = "";
    task.status = "idle";
    task.outputPath = undefined;
    task.fileUpdatedAt = undefined;
    task.fileUpdatedPath = undefined;
  }
  // 清掉聊天气泡 + 预览区旧代码，避免残留误导新任务
  chat.clear();
  preview.set("", "");
  logs.push("SYS", "🧹 会话已清空", "ok");
}

// ===== 网页监工卡死兜底：WAITING 且长时间没抓到代码 → 自动强制抓取 =====
// 用户要求（2026-11-18）：不要那个「⚠️ 网页 AI 可能卡住，点击强制抓取」浮窗，默认自己抓。
// 冷却 20 秒：自动抓是「抢救」不是「轮询」，连抓会把网页输出抢空、反而抓不到完整代码。
// 【V8.4.5 真机修正】空闲阈值 8s → 20s：真机 22:02 豆包刚「首字延迟 3ms」开始吐字，
// 8 秒就触发强抓，抓回来的是附件说明（"附件包含本轮完整的报错信息…"），连抓三次后
// 直接判"连续 3 次未提取到代码，已中止"——把一场正常生成掐死在开头。
const FORCE_EXTRACT_IDLE_MS = 20000;
const FORCE_EXTRACT_COOLDOWN_MS = 20000;
let waitingSince = 0;
let lastAutoForce = 0;
let hintTicker: ReturnType<typeof setInterval> | null = null;

function stopHintTicker() {
  if (hintTicker) {
    clearInterval(hintTicker);
    hintTicker = null;
  }
}
function startHintTicker() {
  if (hintTicker) return;
  hintTicker = setInterval(() => {
    if (agent.phase !== "waiting") {
      stopHintTicker();
      return;
    }
    // D4：只有「本轮真的有需求在等产出」才值得抢救。
    // 真机 11-20：开自动编译但没发新需求，phase 长期停在 waiting → 这个定时器每 20 秒
    // 强抓一次、每 3 次切站，从 21:21 空转到 22:23（60 分钟、零产出）。
    // 不 stop 定时器：保留 1s tick，用户随后发需求时无需等 phase 变化就能恢复监工
    if (!agent.originalRequirement) return;
    // 本轮已拿到代码并进入编译：网页后续的补充说明不该再被当成卡死抢救
    if (agent.codeDeliveredAt && Date.now() - agent.codeDeliveredAt < 120_000) return;
    // 兜底：托管超过 5 分钟仍零产出 → 直接停本轮（显式提示用户）
    if (agent.guardNoProgress()) {
      stopHintTicker();
      return;
    }
    if (Date.now() - waitingSince <= FORCE_EXTRACT_IDLE_MS) return;
    // 网页还在吐字（最近 15 秒文本还在长）就不算卡住：强抓只会抢到半截
    if (agent.webGenerating && Date.now() - (agent.lastTextGrowthAt || 0) <= 15000) return;
    // 人机验证没过时抓一百次也不会有代码：停手，等用户在网页里过滑块
    if (agent.captchaPending) return;
    if (Date.now() - lastAutoForce <= FORCE_EXTRACT_COOLDOWN_MS) return;
    lastAutoForce = Date.now();
    void doForceExtract();
  }, 1000);
}
watch(
  () => agent.phase,
  (p) => {
    if (p === "waiting") {
      waitingSince = Date.now();
      startHintTicker();
    } else {
      stopHintTicker();
    }
  },
  { immediate: true },
);
// 只要抓到新代码（preview.code 变化）就重新计时：刚有产出不算卡住
watch(
  () => preview.code,
  () => {
    waitingSince = Date.now();
  },
);
/** 强制抓取：桥接 forceExtract（skip_validate=true），拿回当前代码直接回传编译。
 *  由上面的定时器自动触发，用户不需要再点按钮。 */
async function doForceExtract() {
  try {
    await api.execWebviewScript(
      "window.__WTE_BRIDGE__ && window.__WTE_BRIDGE__.forceExtract('auto-stuck', true);",
    );
    logs.push(
      "WEB",
      `网页 ${Math.round(FORCE_EXTRACT_IDLE_MS / 1000)} 秒无新代码：已自动强制抓取当前内容并回传编译（跳过完整性校验）`,
      "ok",
    );
  } catch (e) {
    logs.push("SYS", `自动强制抓取失败：${errMsg(e)}`, "err");
  }
}

// ===== 拖拽注入上下文（Tauri v2 原生 onDragDropEvent，拿真实本地绝对路径）=====
const desktop = "__TAURI_INTERNALS__" in window;
/** 赛博朋克遮罩状态：用户正把文件拖进窗口 → 高亮提示可释放 */
const isDragging = ref(false);
/** 拖拽悬停的文件路径列表（enter 事件拿到） */
const dragPaths = ref<string[]>([]);
/** 拖拽监听器清理函数，组件卸载时解绑 */
let dragDropUnlisten: (() => void) | null = null;

/** 拖进来的图片扩展名（走多模态视觉分析，暂不自动注入文本） */
const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "bmp", "webp", "svg", "ico"]);
/** 拖入可接入为 exe 插件的扩展名（.exe 本体 / .lnk 快捷方式 → 后端解析真实路径） */
const EXE_PLUGIN_EXTS = new Set(["exe", "lnk"]);
/** 支持自动读取并注入的文本/代码文件扩展名 */
const TEXT_EXTS = new Set([
  "html", "htm", "css", "scss", "less", "js", "jsx", "ts", "tsx", "vue", "svelte",
  "c", "cc", "cpp", "cxx", "h", "hh", "hpp", "hxx", "py", "java", "kt", "scala",
  "rs", "go", "rb", "php", "cs", "swift", "m", "mm",
  "json", "yaml", "yml", "toml", "ini", "xml", "md", "txt", "log", "csv",
  "sh", "bat", "cmd", "ps1", "sql", "env", "conf", "cfg",
]);

function classifyDroppedPath(p: string): "text" | "image" | "dir" | "exe-plugin" | "skip" {
  const lastSlash = Math.max(p.lastIndexOf("\\"), p.lastIndexOf("/"));
  const name = lastSlash >= 0 ? p.slice(lastSlash + 1) : p;
  // 以 . 结尾或无扩展名 → 判作目录（Windows 上目录也可能以 . 结尾，简单兜底）
  if (!name.includes(".") || name.endsWith(".")) return "dir";
  const dot = name.lastIndexOf(".");
  const ext = name.slice(dot + 1).toLowerCase();
  if (EXE_PLUGIN_EXTS.has(ext)) return "exe-plugin";
  if (IMAGE_EXTS.has(ext)) return "image";
  if (TEXT_EXTS.has(ext)) return "text";
  return "skip";
}

async function handleDroppedFiles(paths: string[]) {
  if (!paths.length) return;
  const contents: string[] = [];
  const messages: string[] = [];
  const dropped: string[] = []; // 成功注入的文件名
  const imagePaths: string[] = []; // 图片路径 → pendingImagePaths
  const exePlugins: string[] = []; // 成功接入的 exe 插件（提示用）

  for (const p of paths) {
    const kind = classifyDroppedPath(p);
    if (kind === "dir") {
      messages.push(`⚠️ 已跳过目录（仅支持单个代码/文本文件）：${p}`);
      continue;
    }
    if (kind === "exe-plugin") {
      // 🧩 拖入 exe/快捷方式 → 后端解析真实路径 → 接入 exe 插件（注册持久化）
      try {
        const { exePluginApi } = await import("../../api/modules/exePlugin");
        const plugin = await exePluginApi.exePluginImport(p);
        exePlugins.push(plugin.name);
        dropped.push(plugin.name);
        logs.push(
          "SYS",
          `🧩 已接入 exe 插件「${plugin.name}」→ ${plugin.path}`,
          "ok",
        );
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        messages.push(`❌ exe 插件接入失败：${msg}`);
      }
      continue;
    }
    if (kind === "image") {
      imagePaths.push(p);
      dropped.push(p.split(/[\\/]/).pop() || p);
      continue;
    }
    if (kind === "skip") {
      messages.push(`⚠️ 已跳过（不支持的文件类型）：${p}`);
      continue;
    }
    // text → 读取内容并注入
    try {
      const preview = await api.previewLocalFile(p);
      if (preview.kind === "text" && preview.text != null && preview.text.length > 0) {
        const truncated = preview.truncated ? `（已截断，共 ${preview.bytes} 字节）` : "";
        contents.push(
          `【系统自动读取本地文件：${preview.name}】\n路径：${preview.path}\n内容如下：\n\`\`\`\n${preview.text}\n\`\`\`${truncated}`,
        );
        dropped.push(preview.name);
      }
    } catch {
      messages.push(`❌ 读取失败（可能文件不存在或权限不足）：${p}`);
    }
  }

  // 日志提示（即使没成功读取也给反馈，不让用户石沉大海）
  for (const m of messages) logs.push("SYS", m, "warn");

  // 🖼️ 图片 → 存到 agent store pendingImagePaths，发送时先注图
  if (imagePaths.length > 0) {
    // 从 agent store 拿已有图片（多次拖拽累加）
    const agentStore = useAgentStore();
    agentStore.pendingImagePaths.push(...imagePaths.slice(0, 9 - agentStore.pendingImagePaths.length));
    logs.push(
      "SYS",
      `🖼️ 已附加 ${imagePaths.length} 张图片到待发送队列（共 ${agentStore.pendingImagePaths.length} 张），发送时会先注图再发文字`,
      "ok",
    );
  }

  if (contents.length === 0 && imagePaths.length === 0) return;

  // 把文本注入内容 + 图片提示 + 用户原始输入拼好，替换/追加到 brainInput
  const parts: string[] = [];
  if (imagePaths.length > 0) {
    parts.push(`【系统已附加 ${imagePaths.length} 张图片】发送时自动注入网页 AI 多模态附件框`);
  }
  if (contents.length > 0) {
    parts.push(contents.join("\n\n"));
  }
  const existing = brainInput.value.trim();
  brainInput.value = existing
    ? `${parts.join("\n\n")}\n\n【用户原始需求】\n${existing}`
    : `${parts.join("\n\n")}\n\n${imagePaths.length > 0 ? "请结合上面的图片和文件内容帮我处理。" : "请基于以上文件内容帮我处理。"}`;

  logs.push(
    "SYS",
    `✅ 已注入 ${contents.length} 个文件${imagePaths.length > 0 ? ` + ${imagePaths.length} 张图片` : ""}${
      exePlugins.length > 0 ? ` + ${exePlugins.length} 个 exe 插件` : ""
    }到输入框`,
    "ok",
  );

  // 自动聚焦输入框，让用户直接回车发送或继续补充
  await nextTick();
  consoleInput.value?.focus();
}

/** 注册 Tauri v2 原生拖拽事件（桌面端才有） */
async function registerDragDrop() {
  if (!desktop) return;
  try {
    const unlisten = await getCurrentWebview().onDragDropEvent((event) => {
      const e = event.payload;
      if (e.type === "enter") {
        isDragging.value = true;
        dragPaths.value = e.paths;
      } else if (e.type === "over") {
        // 光标移动，不做额外处理
      } else if (e.type === "drop") {
        isDragging.value = false;
        const paths = e.paths;
        dragPaths.value = [];
        void handleDroppedFiles(paths);
      } else if (e.type === "leave") {
        isDragging.value = false;
        dragPaths.value = [];
      }
    });
    dragDropUnlisten = unlisten;
  } catch (e) {
    console.warn("[drag-drop] 注册失败:", e);
  }
}

// ===== 拖拽注入上下文 END =====

/** 🎨 UI Cloner 弹窗显隐 */
const showCloner = ref(false);

/** 复刻成功 → 把指令填入主脑输入框并立即发送（带风格写码） */
function onClonerGenerated(prompt: string) {
  showCloner.value = false;
  brainInput.value = prompt;
  void handleBrainSend();
}
/** 🤖 装软件模式（万物皆可插件）：点一下进入，回车即把输入当作软件名去搜索+封装 */
const scavengeMode = ref(false);
/** 输入框右侧的路由提示：让用户知道这行字会去哪 */
const consoleHint = computed(() => {
  if (scavengeMode.value) return "装软件 · 回车执行";
  if (dev.enabled) return "开发者 · API 直连";
  if (webchat.mounted) return "RPA · 直发网页 AI";
  return "本机主脑 · API";
});
function toggleScavenge() {
  scavengeMode.value = !scavengeMode.value;
}
/** 路由徽标图标：方形小图标，一眼看出这行指令会去哪（鼠标悬停显示完整说明） */
const routeIcon = computed(() => {
  if (scavengeMode.value) return "🤖";
  if (dev.enabled) return "🔌";
  if (webchat.mounted) return "🌐";
  return "🧠";
});
/** 路由徽标的悬停引导：说清「这行字会怎么走」，而不只是一个标签 */
const routeTip = computed(() => {
  if (scavengeMode.value) {
    return "装软件模式 · 万物皆可插件：输入内容会当作软件名，回车即搜索本机 EXE 并装进插件库（Esc 或再点 🤖 退出）";
  }
  if (dev.enabled) {
    return "开发者模式：指令走 API 直连，不经过网页桥接";
  }
  if (webchat.mounted) {
    return "网页已挂载：指令经 RPA 桥接自动填进上方网页 AI 的输入框并回车发送，网页那边直接干活";
  }
  return "网页未挂载：指令回退到本机主脑流水线执行";
});
/** 吞噬意图：自然语言「把 X 装进来 / 安装 X / 吞噬 X」 */
const SCAVENGE_RE = /^(?:把|将).{1,30}(?:装进来|安装|导入|吞噬|封装)|^(?:安装|吞噬|装)\s*\S/;
/** 语音指令：纯文字「语音输入」等同点麦克风 */
const VOICE_RE = /^语音(?:输入)?[。！!]?$/;
/** 编译指令：纯文字「编译 / 构建 / 打包」直接本地编译（不走 AI） */
const BUILD_RE = /^(?:编译|构建|打包)(?:代码|程序|项目)?[。！!]?$/;
/**
 * 代码图谱 MCP 意图：这类需求必须由**本机主脑**（有 install_mcp / mcp_run 动作）执行，
 * 不能丢给网页 AI —— 网页 AI 没有本地权限，会回答「我无法访问你的项目文件」（实测）。
 * 正则与 agent.ts / devmode.ts 共用 orchestrator 的同一份，避免同一条指令在不同入口
 * 判分不一致（此前这里是本文件私有副本，口径已漂移）。
 */

/** 控制台展开时的高度：两面板都收起时只按控制台是否展开决定（折叠=0，整块让给网页） */
/**
 * 编程模式（网页已收起）时中栏只剩思考面板：
 * 用户若原本把面板折叠了，这里按「只显示思考轨迹」展开，且不改动用户的布局设置；
 * 聊天/其它模式一律沿用用户自己的 brainPanelMode。
 */
const brainModeEff = computed(() =>
  mode.isBuild && layout.brainPanelMode === 0 ? 1 : layout.brainPanelMode,
);
const brainZoneStyle = computed(() => {
  // 编程模式下高度交给 .brain-fill 撑满中栏，内联高度置空
  if (mode.isBuild) return {};
  const h =
    brainModeEff.value === 0 ? (layout.consoleOpen ? 60 : 0) : layout.brainPanelHeight;
  return { height: `${h}px` };
});

async function handleBrainSend() {
  await sendBrainCommand();
  // 发送完把焦点交回输入框（可连续下指令），并重置 5 秒休眠计时
  if (layout.consoleOpen) {
    await nextTick();
    consoleInput.value?.focus();
    armConsoleIdle();
  }
}

async function sendBrainCommand() {
  const text = brainInput.value.trim();
  if (!text) return;
  // 用户一下指令就把主脑面板顶起来：专业模式默认折叠，否则回车后界面「毫无反应」
  layout.autoRevealBrainPanel();

  // 前端防线①：高危指令强提醒（删盘 / 改注册表 / 脚本宿主 / 提示词注入 …）。
  // 命中不等于拒绝——用户必须勾选确认才继续；取消则保留原文，方便修改。
  const hits = security.scanPrompt(text);
  if (hits.length) {
    const ok = await security.request({
      title: `检测到 ${hits.length} 类高危指令`,
      subtitle: "这条指令涉及系统级操作，主脑可能会在你的电脑上执行删除、改配置或运行脚本等动作。",
      items: hits.map((h) => `${h.label}：${h.sample}`),
      level: "danger",
      confirmText: "我已知晓风险，仍要发送",
    });
    if (!ok) {
      logs.push("SYS", "已拦截高危指令（未发送）。建议改成更具体的正常需求，或先备份项目目录。", "warn");
      return;
    }
    logs.push("SYS", `用户已确认高危指令：${hits.map((h) => h.label).join(" / ")}`, "warn");
  }

  // ① 万物皆可插件：🤖 模式开启，或自然语言命中「把 … 装进来」
  if (scavengeMode.value || SCAVENGE_RE.test(text)) {
    scavengeMode.value = false;
    brainInput.value = "";
    logs.push("SYS", `🤖 万物皆可插件 · 开始封装：${text}`, "info");
    void autoScavenge.runFlow(text, "ext");
    return;
  }
  // ② 平台指令：语音输入 / 编译代码——平台自己执行，不发给 AI
  if (VOICE_RE.test(text)) {
    brainInput.value = "";
    toggleMic();
    return;
  }
  if (BUILD_RE.test(text)) {
    brainInput.value = "";
    if (project.root) {
      logs.push("SYS", "收到编译指令：本地编译当前项目", "info");
      void build.start(project.root);
    } else {
      logs.push("SYS", "还没有项目目录：先点左侧「新建项目」，或直接在上面网页里提需求", "warn");
    }
    return;
  }

  // ②.4 本地 HTML 直读打包（拖拽 html 进输入框 → 「编译它」）：跳过 AI 代码生成，
  // 直接把该文件交给后端套壳打包。原先这种输入会被当成普通长文本发给网页 AI，
  // 结果是 15 段分段发送 + 长文本转附件，永远出不来 EXE（真机实测）。
  {
    const htmlPath = text.match(/[A-Za-z]:\\[^\r\n"'`]*?\.html?/i)?.[0];
    const wantsBuild = /编译|打包|套壳|做成\s*exe|生成\s*exe|编成\s*exe/i.test(text);
    if (htmlPath && wantsBuild) {
      brainInput.value = "";
      logs.push("SYS", `[BUILD] 直读快速通道：${htmlPath}（跳过 AI 代码生成，直接套壳打包）`, "ok");
      void dev.buildExisting(htmlPath);
      return;
    }
  }
  // ②.5 代码图谱 MCP 意图**必须先于 @员工 路由**：`@主脑 …` 会被员工体系当成
  // 员工指令桥进网页 AI，而网页 AI 没有本地权限（实测回答「我无法访问你的项目文件」）。
  // 命中图谱需求 → 直接交给本机主脑（它才有 install_mcp / mcp_run 动作，由平台自己装）。
  if (MCP_INTENT_RE.test(text)) {
    if (!project.root) {
      // 重启后 workspace.json 里的上次项目没被接回来时，别再让用户手点：
      // 先恢复上次项目，恢复不到就自动建一个临时项目目录，保证图谱链路能继续。
      await project.restore();
      if (!project.root) await project.ensureAuto(text);
    }
    if (!project.root) {
      brainInput.value = "";
      logs.push("SYS", "代码图谱分析需要项目目录：请先点左侧【+ 新建项目】选定目录", "warn");
      return;
    }
    brainInput.value = "";
    // 真机 11-19 05:13：这里原本直接甩给工具循环主脑（远端 API），网关一超时就彻底静默，
    // 用户看到的是"什么都没发生"。图谱需求有确定性通道：本地 MCP 预设自己装、自己跑。
    logs.push(
      "SYS",
      "🧩 命中「代码图谱」需求：由平台本地 MCP 自行接入并分析（不走网页、不烧远端 API）",
      "info",
    );
    const mcpDone = await orchestrator.runMcpIntent(text);
    if (!mcpDone) {
      logs.push("SYS", "本地 MCP 通道未完成，回退工具循环主脑兜底（可能更慢）", "warn");
      if (!taskStore.activeTaskId) taskStore.createTask(text.slice(0, 12) || "MCP 分析");
      await taskStore.startOrchestrator(text, project.root);
    }
    return;
  }

  // @员工 路由（第三战役 P1/P2）：以 @ 开头的指令交给员工体系——解析员工、
  // 按类型路由（Expert/Agent/Plugin）、结果以员工身份回灌对话流；@not_found 友好提示
  // 并回退总控调度（不静默吞掉）。命中则本函数直接返回，不再走常规派发。
  if (text.startsWith("@")) {
    const handled = await employee.runEmployeeCommand(text);
    if (handled) {
      brainInput.value = "";
      return;
    }
  }

  // ②.5 代码图谱 MCP 意图（已在 @员工 之前拦截，见上方块）。
  brainInput.value = "";
  // ③ 其余一律当需求：专业模式（网页已挂载）→ RPA 桥接把这句话填进上方网页 AI 并发送，
  //    绝不自己调 API 主脑，让用户感觉「无论在下面哪个框打字，上面都在干活」。
  if (webchat.mounted && !dev.enabled) {
    void orchestrator.dispatch(text);
    return;
  }
  // ④ 网页未挂载（浏览器预览等）：退回本机主脑 API 流水线
  if (!taskStore.activeTaskId) {
    taskStore.createTask(text.slice(0, 12) || "新任务");
  }
  let rootPath = project.root;
  if (!rootPath) {
    try {
      const proj = await api.createAutoProject(
        text.slice(0, 12) || "主脑任务",
        "D:/WebUI编译器/demo",
      );
      rootPath = proj.root;
    } catch (e) {
      logs.push("SYS", `自动创建项目失败：${errMsg(e)}`, "err");
      return;
    }
  }
  await taskStore.startOrchestrator(text, rootPath);
}

// ============ @员工 路由菜单（P1：@ 解析器 + 员工注册表） ============
/** @ 菜单是否打开（正在输入 @ 且命中候选） */
const mentionOpen = ref(false);
/** 当前高亮候选索引（↑↓ 导航） */
const mentionIndex = ref(0);
/**
 * @ 候选列表（纯函数 mentionCandidates 按前缀过滤）。
 * 限制放到 40：接入 129 位专家后，16 条首屏只够看到总控/部门，
 * 打 @ 时专家根本挤不进来；菜单自身可滚动，多给候选不影响布局。
 */
const mentionList = computed(() => mentionCandidates(brainInput.value, employee.all, 40));
/** 输入变化 → 开关菜单（activeMentionToken 为 null 时候选为空自动关闭） */
watch(
  mentionList,
  (list) => {
    if (list.length && activeMentionToken(brainInput.value) !== null) {
      mentionOpen.value = true;
      mentionIndex.value = Math.min(mentionIndex.value, list.length - 1);
    } else {
      mentionOpen.value = false;
      mentionIndex.value = 0;
    }
  },
  { immediate: true },
);
/** 键盘导航：菜单打开时 ↑↓ 选人 / Tab·Enter 选中 / Esc 关闭；菜单关闭时 Enter 发送 */
function onConsoleKeydown(e: KeyboardEvent) {
  if (mentionOpen.value && mentionList.value.length) {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      mentionIndex.value = (mentionIndex.value + 1) % mentionList.value.length;
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      mentionIndex.value = (mentionIndex.value - 1 + mentionList.value.length) % mentionList.value.length;
      return;
    }
    if (e.key === "Tab") {
      e.preventDefault();
      insertMention(mentionList.value[mentionIndex.value]);
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      insertMention(mentionList.value[mentionIndex.value]);
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      mentionOpen.value = false;
      return;
    }
  }
  // 菜单关闭 → 回车发送（中文输入法组词期间不发送）
  if (e.key === "Enter") {
    if (e.isComposing) return;
    e.preventDefault();
    void handleBrainSend();
  }
}
/** 选中候选：把 @<token> 替换为 @<中文别名>（保留剩余指令），并把光标移到末尾 */
function insertMention(emp: EmployeeMeta) {
  const t = brainInput.value;
  const at = t.lastIndexOf("@");
  const prefix = at >= 0 ? t.slice(0, at) : t;
  const alias = mentionToken(emp);
  brainInput.value = `${prefix}@${alias} `;
  mentionOpen.value = false;
  mentionIndex.value = 0;
  void nextTick(() => {
    consoleInput.value?.focus();
    const len = brainInput.value.length;
    consoleInput.value?.setSelectionRange(len, len);
  });
}

/** @ 菜单层级徽章：让用户一眼分清总控 / 部门 / 专家 / 工人 / 插件 */
function mentionLayerOf(emp: EmployeeMeta): { text: string; cls: string } {
  const map: Record<string, { text: string; cls: string }> = {
    L0: { text: "总控", cls: "l0" },
    L1: { text: "部门", cls: "l1" },
    L2: { text: "专家", cls: "l2" },
    L3: { text: "工人", cls: "l3" },
    L4: { text: "插件", cls: "l4" },
  };
  return map[emp.layer ?? "L1"] ?? { text: "员工", cls: "l1" };
}

// ============ 悬浮控制台气泡：5 秒空闲自动休眠 + 失焦 1 秒收起 ============
const consoleInput = ref<HTMLInputElement | null>(null);
const consoleBox = ref<HTMLElement | null>(null);
/** 5 秒无操作自动收回（有文字时绝不自动收回，直到发送或手动清空） */
const CONSOLE_IDLE_MS = 5000;
/** 失焦后宽限期：1 秒内点回来就不收 */
const CONSOLE_BLUR_MS = 1000;
let consoleIdleTimer: number | null = null;
let consoleBlurTimer: number | null = null;

/** 有未发送文字 → 锁死，任何自动收回都不允许 */
function consoleLocked(): boolean {
  return brainInput.value.trim().length > 0;
}
function clearConsoleTimers() {
  if (consoleIdleTimer !== null) {
    window.clearTimeout(consoleIdleTimer);
    consoleIdleTimer = null;
  }
  if (consoleBlurTimer !== null) {
    window.clearTimeout(consoleBlurTimer);
    consoleBlurTimer = null;
  }
}
/** 重新开始「5 秒空闲」倒计时：键盘输入、点击气泡内任意处都会续命 */
function armConsoleIdle() {
  clearConsoleTimers();
  if (!layout.consoleOpen) return;
  consoleIdleTimer = window.setTimeout(() => {
    consoleIdleTimer = null;
    if (!consoleLocked()) layout.setConsoleOpen(false);
  }, CONSOLE_IDLE_MS);
}
/** 气泡内的任何键盘 / 指针活动都算「用户还在用」 */
function touchConsole() {
  armConsoleIdle();
  if (consoleBlurTimer !== null) {
    window.clearTimeout(consoleBlurTimer);
    consoleBlurTimer = null;
  }
}
function onConsoleFocus() {
  clearConsoleTimers();
  armConsoleIdle();
}
/** 失焦：1 秒内没点回来（也没重新聚焦）才收起；框里有字则始终保留 */
function onConsoleBlur() {
  // 失焦即关 @ 菜单（点候选时用 mousedown 先行选中，不会误关）
  mentionOpen.value = false;
  if (consoleBlurTimer !== null) window.clearTimeout(consoleBlurTimer);
  consoleBlurTimer = window.setTimeout(() => {
    consoleBlurTimer = null;
    if (!layout.consoleOpen || consoleLocked()) return;
    // 焦点仍在气泡内（比如点了 🤖 / 🎤 / 发送键）不算离开
    const active = document.activeElement as HTMLElement | null;
    if (active && consoleBox.value?.contains(active)) return;
    layout.setConsoleOpen(false);
  }, CONSOLE_BLUR_MS);
}

// 展开 → 自动聚焦并开始倒计时；收起 → 清计时器
watch(
  () => layout.consoleOpen,
  async (open) => {
    clearConsoleTimers();
    if (!open) return;
    await nextTick();
    consoleInput.value?.focus();
    armConsoleIdle();
  },
);
onBeforeUnmount(() => clearConsoleTimers());

// ================= 麦克风语音输入（L7 统一语音内核） =================
// 收敛自 4 处重复实例（MainLayout/FloatingDock/KidHome/DevTerminal）为全局单例 `voice`；
// 「能听（SpeechRecognition）+ 能说（speechSynthesis 本地 TTS）」基础闭环，见 utils/voiceKernel.ts。
// 行为与旧版一致：interimResults=true 实现"边说边渲染"；continuous=false 说完自动停。

const listening = ref(false);
const micError = ref("");
/** 开始录音时的输入基线：语音增量拼在其后，避免 interim 累积重复 */
let micBase = "";

function stopMic() {
  voice.stop();
  listening.value = false;
}

/** 点击麦克风：未在听 → 开始；正在听 → 停止 */
function toggleMic() {
  if (listening.value) {
    stopMic();
    return;
  }
  micError.value = "";
  micBase = brainInput.value.trimEnd();
  const ok = voice.listen({
    lang: "zh-CN",
    interimResults: true,
    continuous: false,
    onInterim: (t) => {
      brainInput.value = t ? (micBase ? `${micBase} ${t}` : t) : micBase;
    },
    onFinal: (text) => {
      brainInput.value = text ? (micBase ? `${micBase} ${text}` : text) : micBase;
    },
    onStateChange: (v) => (listening.value = v),
    onError: (msg) => {
      micError.value = msg;
      listening.value = false;
      setTimeout(() => (micError.value = ""), 4000);
    },
  });
  if (!ok) {
    micError.value = "当前环境不支持语音输入（需 Chromium 内核 WebView2）";
    setTimeout(() => (micError.value = ""), 3000);
  }
}

/** 左栏快捷钮：自动编译开/关（与控制坞 🤖 同一套 agent.arm/pause） */
function toggleAutoCompile() {
  if (agent.auto) {
    agent.pause();
  } else {
    void agent.arm("自动编译已开启，等待网页输出代码…", "已开启自动编译：网页输出的代码将自动收码 → 编译 → 测试 → 报错回传");
  }
}

onBeforeUnmount(() => {
  stopMic();
  if (assistantHintTimer) clearTimeout(assistantHintTimer);
  assistantHintTimer = null;
  assistantMenu.value = null;
});

/** 「项目列表」面板里点「新建项目」：先收列表，再开新建面板 */
function openNewProjectPanel() {
  showProjectList.value = false;
  showNewProject.value = true;
}
/** 开发者终端「＋ → 新建项目」请求（DevTerminal 用 CustomEvent 交给持面板的 MainLayout） */
function onNewProjectRequest() {
  openNewProjectPanel();
}

/**
 * 新建项目（RAE 规范）：由「新建项目」按钮上方展开的面板提交，
 * 创建成功立即切换项目上下文、刷新代码预览与产物面板。
 */
async function onProjectCreated(meta: ProjectMeta) {
  try {
    // 切换当前项目上下文（清理 \\?\ 长路径前缀）
    project.root = meta.root.replace(/^\\\\\?\\/, "");
    project.autoCreated = false;
    project.autoCreatedFor = "";
    await project.validate();
    void project.recordOpen();
    // 刷新左侧代码预览：写入初始占位源码（blank 模板为空则不覆盖）
    if (meta.initialCode) preview.set(meta.initialCode, "新建项目");
    // 按「起点模板」同步技能：新建「网页应用」项目必须切到大屏/H5 技能，
    // 否则残留的 cpp_console 会把后续需求当成 C++ 落盘成 main.cpp（稳定复现 bug）。
    void useSkillsStore().syncForTemplate(meta.template);
    // 产物面板 watch project.root 自动刷新，无需手动触发
    logs.push(
      "SYS",
      `RAE 项目已创建：${meta.title || meta.name}（目录 ${meta.dir || meta.root}，模板 ${meta.template}，版本 ${meta.version}）`,
      "ok",
    );
  } catch (e) {
    logs.push("SYS", `创建项目失败：${errMsg(e)}`, "err");
  }
}

/** 双击拖条：恢复默认高度（窗口高 30%，与 70/30 布局一致） */
function resetBrainHeight() {
  layout.setBrainPanelHeight(Math.max(240, Math.round(window.innerHeight * 0.3)));
}

/**
 * 主脑面板高度拖拽：按住面板上边缘上下拖动。
 * 向上拖 = 变高（面板往上长，压缩上方网页区域），向下拖 = 变矮。
 */
const brainResizing = ref(false);
function startBrainResize(e: PointerEvent) {
  e.preventDefault();
  const zone = (e.currentTarget as HTMLElement).parentElement;
  if (!zone) return;
  const startY = e.clientY;
  const startH = zone.getBoundingClientRect().height;
  // 上限：窗口高度的 62%（再高就把中间的 AI 网页挤没了）
  const max = Math.max(BRAIN_MIN_H + 40, Math.round(window.innerHeight * 0.62));
  brainResizing.value = true;
  document.body.style.cursor = "row-resize";
  document.body.style.userSelect = "none";
  const move = (ev: PointerEvent) => {
    const h = Math.min(max, Math.max(BRAIN_MIN_H, startH - (ev.clientY - startY)));
    layout.setBrainPanelHeight(h);
  };
  const up = () => {
    brainResizing.value = false;
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
}

/** 左栏视图开关：代码预览 */
function toggleView(kind: "code" | "log") {
  if (kind === "code") {
    // 网页预览视图时，点「代码预览」先切回代码编辑器，而不是把整个右栏收起来
    if (layout.showCode && layout.codeView === "preview") {
      layout.codeView = "code";
    } else {
      layout.toggleCode();
    }
  } else {
    layout.toggleCode(); // 日志已合并到中栏，log 开关也指向代码预览
  }
  // 面板打开后右栏必须真的有宽度：若被折叠或拖成 0 宽，顺手恢复，否则点了也看不见
  if (layout.showCode) {
    if (rightCollapsed.value) {
      rightCollapsed.value = false;
      rightW.value = rightPrevW.value ?? null;
    }
    if (rightW.value === 0) rightW.value = rightPrevW.value ?? null;
  }
}

/** 代码预览关掉时，右栏不再占 38% 空白，直接折叠把宽度还给中栏。 */
const rightEmpty = computed(() => !layout.showCode);
/** 左右栏是否是被儿童模式自动折叠的（退出时据此恢复，避免抢走用户的手动折叠） */
const kidAutoCollapsed = ref(false);

/**
 * 🧠 主脑回复卡片定位：终端态贴到对话框正上方、与中栏同宽（半透明浮着），
 * 不再从右下角飘出去盖住右栏代码区；聊天态维持原右下浮层（网页是原生窗口，只能浮在 DOM 之上）。
 */
const replyCardVars = computed(() => {
  if (!dev.enabled) return undefined;
  const rail = railCollapsed.value ? 0 : railW.value;
  const right = rightCollapsed.value || rightEmpty.value ? 0 : (rightW.value ?? 420);
  return {
    "--arc-left": `${rail + 12}px`,
    "--arc-right": `${Math.max(0, right) + 12}px`,
  } as Record<string, string>;
});

// 进入儿童模式自动隐藏中间网页，退出时恢复；immediate 保证冷启动即儿童模式也生效
watch(
  () => kid.enabled,
  (on, was) => {
    if (on) {
      // 互斥：儿童模式与开发者模式不能同时开启
      if (dev.enabled) dev.setEnabled(false);
      // 立即把 CSS 的右栏折叠状态置位（display:none），保证 React 渲染第一帧就看不到
      webchat.collapsed = true;
      kidAutoCollapsed.value = true;
      // 双保险：Rust 原生子 Webview 盖在 HTML 之上，单纯 CSS 隐藏没用；
      // 必须调原生命令把它 hide + 移到屏幕外（Webview 保持挂载，后台静默跑 RPA）
      void webchat.hardHideWebview();
      void webchat.applyVisibility();
      return;
    }
    if (was === undefined) return; // 冷启动就是工作模式，不动用户选择
    // 退出儿童模式：恢复折叠状态（如果是手动折叠的就保持折叠）
    if (kidAutoCollapsed.value) {
      kidAutoCollapsed.value = false;
      webchat.collapsed = false;
      // 开发者模式接管中：中间网页保持隐藏，由 dev 的 watch 负责
      if (!dev.enabled) {
        // 先让 Webview show 出来 + 同步到正确 bounds
        void webchat.restoreWebview(false);
        void webchat.updateBounds();
      }
    }
  },
  { immediate: true },
);

/**
 * 🚀 开发者模式：物理隔离网页 RPA。
 * 原生子 Webview 盖在 HTML 之上，CSS 隐藏无效，必须调原生命令 hide + 移出屏幕；
 * 退出开发者模式且不在儿童模式时再恢复。
 */
watch(
  () => dev.enabled,
  (on, was) => {
    if (on) {
      void webchat.hardHideWebview();
      return;
    }
    if (was === undefined) return; // 冷启动就是专业模式：不动用户选择
    if (!kid.enabled) {
      if (webchat.mounted) {
        // 模式切换走 v-show（center-web 直接 display:block，没有宽度过渡）：
        // 必须传 animate=false 跳过 240ms 死等，否则中栏会先空一截 app 背景色、
        // 再「啪」地弹出 WebView——这正是「切回专业模式不丝滑」的根源
        // （restoreWebview 内部：隐藏状态下先定位到右栏矩形，最后才 show，一步到位）。
        void webchat.restoreWebview(false);
        void webchat.updateBounds();
      } else {
        // 启动即开发者模式：RightPanel 的 1.5s 预挂载被 attach() 的 dev 分支直接放弃，
        // 而 RightPanel 是 v-show 常驻不会重新 mount——切回专业模式时中栏会一直空白。
        // 这里补挂：attach 走「先建/定位、后按 gateVisible 亮出」的既有流程。
        void webchat.attach();
      }
    }
  },
  { immediate: true },
);

/**
 * 🧩 会话用途：聊天 / 编程双模式（与儿童、开发者模式正交）。
 * 编程模式：收起网页——原生子 Webview 盖在 HTML 之上，只靠 DOM 隐藏挡不住，
 * 必须调原生命令 hide 并移出屏幕；中栏只留「思考面板」，右栏是代码预览。
 * 聊天模式：网页放回来；剪贴板 → 编译询问这条链路由 sessionMode 关掉。
 */
watch(
  () => mode.isBuild,
  (on, was) => {
    if (on) {
      void webchat.hardHideWebview();
      return;
    }
    if (was === undefined) return; // 冷启动：按当前模式定状态，不额外恢复
    if (kid.enabled || dev.enabled) return; // 这两个模式的 watch 接管显示
    if (webchat.mounted) {
      void webchat.restoreWebview(false);
      void webchat.updateBounds();
    } else {
      void webchat.attach();
    }
  },
  { immediate: true },
);

/**
 * 🔗 一套编程：开发者终端是唯一的「编程」。
 * 退出终端（模式切到专业 / 儿童）时把会话直接落回聊天——网页放回来，
 * 不再回落到旧的专业编程面板（思考轨迹 + 指令控制台 + 独立工具栏）那条重复路径。
 */
watch(
  () => dev.enabled,
  (on) => {
    if (!on && mode.isBuild) mode.setMode("chat");
  },
);

// 主题 / 儿童模式 / 开发者模式 / Webview 挂载状态 任一变化 → 重新向 Webview 推送主题
const syncWebTheme = () => {
  // 模式由 store 的 hostThemeMode 计算（开发者模式 CSS 硬兜底深色、儿童模式强制浅色），
  // 保证推给网页的永远是「平台实际渲染出来的主题」，否则平台深色、网页白底。
  void webchat.applyWebTheme();
  // 网页自己的 CSS/框架常晚于我们加载；页面跳转后新 origin 的 localStorage 可能还没有值。
  // 多补几次（读取的是实时状态，不会推送过期值），桥接落地后自行记住并自愈。
  for (const delay of [1500, 4000, 8000, 15000]) {
    setTimeout(() => void webchat.applyWebTheme(), delay);
  }
};
watch(
  () => [theme.isDark, kid.enabled, dev.enabled, webchat.mounted] as const,
  () => syncWebTheme(),
  { immediate: true },
);

// 网页输入框接管：专业模式 + 网页已挂载时开启；开发者模式 / 未挂载自动关闭。
// 开启后用户在网页 AI 输入框直接发送，会先被拦下并交给平台注入协议，再统一发出。
watch(
  () => [dev.enabled, webchat.mounted] as const,
  () => {
    void agent.syncWebTakeover();
  },
  { immediate: true },
);

/* ===== 开机视频：满屏 + 按对话框高度整体上移 =====
   开发者模式的中栏底部是输入框（含 👦 / 💰我的API / 🎤 / 📷 / ↑ 那排）+ 悬浮坞。
   视频始终铺满中栏，对话框与工具坞浮在视频之上（z-index 更高）；
   这里实测「中栏底边 → 输入框顶边」的高度传给 StartupSplash，用于把画面整体上移，
   让画面中心落在对话框以上的可视区中心，而不是被底部对话框压住。 */
const centerEl = ref<HTMLElement | null>(null);
const splashBottom = ref(0);
let splashRO: ResizeObserver | null = null;

function measureSplashBottom() {
  const center = centerEl.value;
  // 以「中栏底部工具条」为准量留白。按当前可见模式选基准元素：
  //   开发者模式 → .composer（终端输入框）
  //   专业模式   → .brain-console（主脑指令控制台气泡）
  // 旧实现只找 .composer，专业模式（无 .composer）量不到 → splashBottom=0 →
  // 开机视频铺满中栏、把底部主脑控制台盖住（用户反馈「视频把工具栏遮住」的根因）。
  // 优先量实际可见的那个：先找 .composer，没有再找 .brain-console（专业模式）；
  // 都不在（儿童模式无底部工具条）则按 0 铺满。
  const wrap =
    center?.querySelector<HTMLElement>(".composer") ??
    center?.querySelector<HTMLElement>(".composer-wrap") ??
    center?.querySelector<HTMLElement>(".brain-console") ??
    null;
  if (!center || !wrap) {
    splashBottom.value = 0;
    return;
  }
  const cRect = center.getBoundingClientRect();
  const wRect = wrap.getBoundingClientRect();
  // 主脑控制台是悬浮气泡（贴底），其「顶边到栏顶」距离即留白基准；
  // 若气泡隐藏（brain-hidden）则 wRect.height≈0 或顶边在中栏顶部 → 留白按 0 处理
  const inset = Math.round(cRect.bottom - wRect.top);
  // 防御：量出负数或超过中栏六成高（布局还没稳定）时按铺满处理，宁可不留白也不把画面压没
  splashBottom.value = inset > 0 && inset < cRect.height * 0.6 ? inset : 0;
}

/** 输入框高度会随内容变（多行会自动长高），所以订阅尺寸变化而不是只量一次 */
function watchComposerBand() {
  if (typeof ResizeObserver === "undefined") return;
  const center = centerEl.value;
  if (!center) return;
  splashRO?.disconnect();
  splashRO = new ResizeObserver(() => measureSplashBottom());
  splashRO.observe(center);
  // 中栏底部工具条 + 外层（提示气泡增减会改 wrap 高度）都订阅：任何一处变化都重新量贴边位置
  // 含专业模式的 .brain-console（主脑控制台气泡，高度/显隐变化都跟上）
  const composer = center.querySelector<HTMLElement>(".composer");
  const wrap = center.querySelector<HTMLElement>(".composer-wrap");
  const console = center.querySelector<HTMLElement>(".brain-console");
  if (composer) splashRO.observe(composer);
  if (wrap) splashRO.observe(wrap);
  if (console) splashRO.observe(console);
}

/**
 * 视频交接单轮询：外部客户端（文影工坊「剧本分镜」页）点「生成视频」后
 * 会 POST /video/open 落一份交接单；这里只探「有没有」，不消费——
 * 真正的读取留给视频板块页面，避免两边抢同一份单子。
 */
let handoffTimer: ReturnType<typeof setInterval> | null = null;
function startVideoHandoffWatch() {
  if (handoffTimer) return;
  handoffTimer = setInterval(async () => {
    try {
      const pending = await videoApi.videoHandoffPending();
      if (pending && router.currentRoute.value.path !== "/video") {
        void router.push("/video");
      }
    } catch {
      // 首帧期间 Tauri 可能未就绪、接口也可能还没起来：轮询失败不打扰用户
    }
  }, 4000);
}
function stopVideoHandoffWatch() {
  if (handoffTimer) {
    clearInterval(handoffTimer);
    handoffTimer = null;
  }
}

// 默认不轮询、不监听视频交接；显式接入 OpenMotion 后才启动，状态失效时立即停掉。
watch(
  () => videoPlugin.enabled,
  (enabled) => {
    if (enabled) startVideoHandoffWatch();
    else stopVideoHandoffWatch();
  },
);

onMounted(() => {
  // 聊天气泡只订阅一次网页桥接事件
  void chat.hook();
  // 从设置页返回时 store 可能已启用；这里先恢复，再刷新一次真实接入状态。
  if (videoPlugin.enabled) startVideoHandoffWatch();
  void videoPlugin.refresh();
  // 3D 助手情绪状态轮询（语音收音/播报状态镜像）
  assistant.startPolling();
  // 👋 启动问候语：文本浮在助手旁 + TTS 播报（受「回复播报」开关控制，右键助手可关）
  greetOnce();
  // 开发者终端「＋ → 新建项目」跨组件请求：DevTerminal 只 dispatch，这里统一开面板
  window.addEventListener("wte:new-project", onNewProjectRequest);
  // 重启后接回上次项目（workspace.json 落盘 → 启动读回，记忆不再断链）
  void project.restore();
  // 折叠状态变化自动落盘（重启后保持用户的布局习惯）
  watchLayoutPersist();
  // 员工注册表：@ 菜单候选与路由（agent_registry.json + 已装插件，幂等）
  void employee.loadEmployees();
  // 🥢 文件拖拽：Tauri v2 原生 onDragDropEvent（只有桌面端才注册）
  registerDragDrop();
  // 开机视频让位：先把工具条那一段量出来，再订阅尺寸变化（窗口拉伸 / 输入框长高都跟上）
  void nextTick(() => {
    measureSplashBottom();
    watchComposerBand();
  });
  // 🎁 设置页「一键领取免费额度」跨路由请求：跳回工作台后直接打开 Token 福利 Tab
  if (layout.consumeOpenTokenWelfare()) {
    void openTokenFromTitle();
  }
  // 💡 专业模式输入工具栏 / 其他面板的「提示词」请求：直达扩展中心【提示词】Tab
  if (layout.consumeOpenPrompts()) {
    void openPromptsHub();
  }
  // 🖥 托盘右键「算力巡航 / 圆桌日志」：main.ts 已把路由拉回工作台并置位
  {
    const tab = layout.consumeOpenHubTab();
    if (tab) void openHubFromDev(tab as HubTab);
  }
});

// 💡 提示词直达：FloatingDock 的 💡 按钮在页面存活期间点击，只在挂载时消费一次是收不到的，
// 这里对标志做 watch，置位即消费并立刻打开扩展中心【提示词】Tab。
// 语音聆听期间升起语音台覆盖层：临时隐藏原生 Webview，保证 HTML 覆盖层完整可见
watch(
  () => assistant.listening,
  (v) => { void webchat.setOverlay(v); }
);

watch(
  () => layout.pendingOpenPrompts,
  (v) => {
    if (v && layout.consumeOpenPrompts()) void openPromptsHub();
  },
);

// 🎁 Token 福利直达：底部气泡的 🎁 与设置页跨路由请求都只置 store 标志，
// 页面存活期间必须 watch 消费，否则「点了没反应」。
watch(
  () => layout.pendingOpenTokenWelfare,
  (v) => {
    if (v && layout.consumeOpenTokenWelfare()) void openTokenFromTitle();
  },
);

// 🖥 托盘右键直达：页面存活期间再点托盘菜单，同样置位即消费（不能只靠 onMounted 一次）。
watch(
  () => layout.pendingHubTab,
  (v) => {
    if (!v) return;
    const tab = layout.consumeOpenHubTab();
    if (tab) void openHubFromDev(tab as HubTab);
  },
);

// 模式切换会换掉中栏底部那一块（开发者模式是 composer、专业模式是主脑输入条、儿童模式没有）：
// 换完重新量一次并重订尺寸订阅，别拿着旧高度当留白
watch(
  () => [dev.enabled, kid.enabled, mode.mode] as const,
  () => {
    void nextTick(() => {
      measureSplashBottom();
      watchComposerBand();
    });
  },
);

// 拖拽监听器在组件卸载时解绑（避免内存泄漏 & 重复注册）
onBeforeUnmount(() => {
  assistant.stopPolling();
  window.removeEventListener("wte:new-project", onNewProjectRequest);
  splashRO?.disconnect();
  splashRO = null;
  if (dragDropUnlisten) {
    try { dragDropUnlisten(); } catch { /* 忽略清理异常 */ }
    dragDropUnlisten = null;
  }
  // 清理🗑️ 清空会话待确认计时器 + ⚠️ 卡死兜底轮询
  if (clearArmTimer) {
    clearTimeout(clearArmTimer);
    clearArmTimer = null;
  }
  stopHintTicker();
  stopVideoHandoffWatch();
});
</script>

<template>
  <div class="layout">
    <!-- 🥢 赛博朋克拖拽遮罩：文件拖进窗口时全屏高亮，释放自动注入上下文 -->
    <Transition name="cyber-fade">
      <div v-if="isDragging" class="drag-overlay" aria-hidden="true">
        <div class="drag-overlay-inner">
          <div class="drag-ring"></div>
          <div class="drag-icon">📂</div>
          <div class="drag-title">释放以注入上下文</div>
          <div class="drag-sub">已检测到 {{ dragPaths.length }} 个文件，平台将自动读取并拼接到需求里</div>
          <div v-if="dragPaths.length" class="drag-paths">
            <div v-for="p in dragPaths.slice(0, 4)" :key="p" class="drag-path">{{ p }}</div>
            <div v-if="dragPaths.length > 4" class="drag-path drag-more">… 还有 {{ dragPaths.length - 4 }} 个文件</div>
          </div>
        </div>
      </div>
    </Transition>
    <!-- 网页抓取已改为自动兜底：20 秒无新代码即自动强制抓取，不再弹「点击强制抓取」浮窗 -->
    <!-- V8.0 唯一一条顶栏：decorations:false 自绘标题栏（品牌 + 📱 手机直连 + - □ ×），
         📱 就在最小化按钮左边，点击直达扩展中心【手机遥控】Tab -->
    <TitleBar @open-mobile="openMobileFromTitle" @open-guide="openGuideFromTitle" />
    <!-- 儿童模式不再额外占一条顶栏：退出入口已收进 TitleBar 的 🚀 图标，
         全窗口只保留一条 36px 自绘标题栏，内容区最大化。 -->
    <!-- V6.0 多任务 Tab 栏：专业/开发者模式常驻；新建任务 + 仅开发者模式在栏右端显示 -->
    <TabBar v-if="!kid.enabled" />
    <div class="body" :class="{ resizing }">
      <!-- 最左侧：构建产物列表占满上半部分，底部只留视图/接管开关与系统工具 -->
      <nav v-if="!kid.enabled" class="rail" :class="{ collapsed: railCollapsed }" :style="{ width: railW + 'px' }">
        <!-- 左上角品牌区：主标 WebToExeLhm + 灰色副标 AI 软件工厂 -->
        <div class="rail-brand" title="WebToExeLhm AI 软件工厂">
          <span class="rail-brand-main">WebToExeLhm</span>
          <span class="rail-brand-sub">AI 软件工厂</span>
          <span class="rail-build" title="构建引擎"><i></i>BUILD</span>
        </div>
        <!-- 构建产物列表（原中栏板块下沉到左栏） -->
        <div class="rail-list" :class="{ 'has-files': layout.showFiles }">
          <ArtifactsPanel />
          <ProjectFilesPanel v-if="layout.showFiles" />
        </div>

        <!-- 贴底工具组（margin-top: auto 自动推到底部）：
             项目列表（当前 + 已编译项目，点开可切换/新建）放在最上面一个 -->
        <div class="rail-bottom">
          <!-- P0-1 项目文件：右栏文件树 + 检查点 Diff 审阅侧栏（打开时自动展开代码区）；右键：切换/新建项目 -->
          <button
            ref="newProjBtn"
            class="rail-btn"
            :class="{ active: layout.showFiles }"
            :title="layout.showFiles ? '收起项目文件侧栏（右键：切换/新建项目）' : '显示项目文件树 / Diff 审阅（右键：切换/新建项目）'"
            @click="layout.toggleFiles()"
            @contextmenu.prevent="showProjectList = !showProjectList; showNewProject = false"
          >
            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
              <path d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2z" />
              <path d="M3 11h18" />
            </svg>
            <span class="txt">项目文件</span>
            <span
              v-if="problems.items.length"
              class="rail-badge"
              :class="{ err: problems.errorCount > 0 }"
              :title="`${problems.errorCount} 个错误 · ${problems.warningCount} 个警告`"
            >{{ problems.items.length }}</span>
          </button>
          <button
            class="rail-btn"
            :class="{ active: layout.showCode }"
            :title="layout.showCode ? '收起右侧代码预览，把宽度让给中间工作区' : '展开右侧代码预览'"
            @click="toggleView('code')"
          >
            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
              <path d="M9 6l-4 6 4 6M15 6l4 6-4 6" />
            </svg>
            <span class="txt">代码预览</span>
          </button>
          <!-- 网页实时预览：直接跑项目里的 HTML（改完即看，不用编译 exe）；与代码编辑器共用右栏 -->
          <button
            class="rail-btn"
            :class="{ active: layout.showCode && layout.codeView === 'preview' }"
            :title="layout.codeView === 'preview' && layout.showCode
              ? '切回代码编辑器'
              : '网页实时预览：本地 HTML/CSS/JS 改动后自动刷新，不用先编译 exe'"
            @click="layout.showCode = true; layout.toggleCodeView()"
          >
            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
              <circle cx="12" cy="12" r="9" />
              <path d="M3 12h18M12 3a15 15 0 010 18M12 3a15 15 0 000 18" />
            </svg>
            <span class="txt">网页预览</span>
          </button>
          <button
            class="rail-btn"
            :class="{ active: layout.showTerminal }"
            :title="layout.showTerminal ? '关闭项目系统终端（Ctrl+`）' : '在项目根目录打开系统终端（Ctrl+`）'"
            @click="layout.toggleTerminal()"
          >
            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
              <path d="m4 17 6-5-6-5M12 19h8" />
            </svg>
            <span class="txt">系统终端</span>
          </button>
          <!-- 主题切换已移入中栏控制坞「更多」菜单，左下角不再占位 -->
          <!-- 扩展中心：按钮 + 从按钮上方展开的 Popover，包进 relative 锚点。
               注：ExtensionHub 实例本身已提到根级（儿童模式也要能直达 Token 福利 Tab，
               而 rail 在儿童模式下 v-if 不渲染） -->
          <div class="ext-anchor">
            <button
              class="rail-btn"
              :class="{ active: showExtension }"
              title="扩展中心：插件与免费大模型网关"
              @click="showExtension = !showExtension"
            >
              <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
                <path d="M12 3l8 4.5v9L12 21l-8-4.5v-9L12 3zM12 12l8-4.5M12 12v9M12 12L4 7.5" />
              </svg>
              <span class="txt">扩展中心</span>
            </button>
          </div>
          <button class="rail-btn bottom" title="全局设置" @click="router.push('/settings')">
            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
              <path d="M4 7h8M16 7h4M4 17h4M12 17h8" />
              <circle cx="14" cy="7" r="2" />
              <circle cx="10" cy="17" r="2" />
            </svg>
            <span class="txt">全局设置</span>
          </button>
        </div>
      </nav>

      <!-- 三栏竖向分界线：亮蓝极细线，悬停发光并切换为左右拖拽光标，拖动即调宽；双击折叠/展开左栏 -->
      <div class="split split-l"
        v-if="!kid.enabled"
        :class="{ collapsed: railCollapsed }"
        :style="{ left: railW + 'px' }"
        :title="railCollapsed ? '双击展开左栏' : '左右拖拽调宽 · 双击折叠左栏'"
        @pointerdown="startRailDrag"
        @dblclick="toggleRailCollapse"
      ></div>

      <div class="main-content" :class="{ 'kid-mode': kid.enabled }">
        <!-- 工作区：中栏原生 AI 网页铺满 + 底部悬浮控制坞 -->
        <div class="work-zone">
          <!-- 中栏：儿童模式显示极简主页；否则原生 AI 网页铺满 + 底部悬浮控制坞。
               RightPanel 用 v-show 常驻挂载（儿童模式下后台静默跑 RPA，不能卸载 Webview） -->
          <section class="center" ref="centerEl">
            <!-- 开机视频：只铺满中栏（不是整个软件窗口）。绝对定位 + 中栏 position:relative，
                 左右两栏照常可见可点；播完淡出，中栏直接露开发者终端。
                 bottom-inset 把底部「输入框 + 悬浮坞」那一整段留出来，视频不抵满中栏。 -->
            <StartupSplash :bottom-inset="splashBottom" @ready="onBootReady" @finished="onBootFinished" />
            <!-- 🎙️ 语音台：正在聆听时中栏居中悬浮圆表情助手 + 波形 + 停止（聆听期间由 watch 隐藏原生 Webview） -->
            <Transition name="vs-pop">
              <div v-if="assistant.listening && !kid.enabled" class="voice-stage">
                <AssistantFace :phase="assistant.phase" :listening="assistant.listening" :height="220" :show-badge="false" />
                <p class="vs-title">{{ assistant.emotion.label }}…</p>
                <div class="vs-wave" aria-hidden="true">
                  <span v-for="n in 18" :key="n" :style="{ animationDelay: `${(n % 6) * 0.08}s` }" />
                </div>
                <button class="vs-stop" @click="stopMic">■ 停止</button>
              </div>
            </Transition>
            <section v-if="kid.enabled" class="kid-center">
              <KidHome @open-welfare="openTokenFromKid" />
            </section>
            <!-- 🚀 开发者模式：隐藏中间网页，换成纯 API 终端（不碰任何网页桥接）。
                 编程只有这一套：终端流里包含需求 / 思考 / 动作 / 结果，右栏仍是代码预览 + 日志。 -->
            <section v-else-if="dev.enabled" class="dev-center">
              <DevTerminal @open-hub="openHubFromDev" />
            </section>
            <div v-show="!kid.enabled && !dev.enabled && mode.isChat" class="center-web">
              <RightPanel />
            </div>
            <!-- V6.0 主脑面板：任务日志流 + 需求输入栏（多任务骨架，专业模式常驻） -->
            <div
              v-show="!kid.enabled && !dev.enabled"
              class="brain-zone"
              :class="{
                'brain-resizing': brainResizing,
                'brain-collapsed': brainModeEff === 0,
                'only-trace': brainModeEff === 1,
                'only-log': brainModeEff === 2,
                'brain-hidden': brainModeEff === 0 && !layout.consoleOpen,
                'brain-fill': mode.isBuild,
              }"
              :style="brainZoneStyle"
            >
              <!-- 上边缘拖动条：按住上下拉伸面板高度（向上变大，向下变小）；双击恢复默认 -->
              <div
                class="brain-resize"
                title="按住上下拖动，调整面板高度（双击恢复默认）"
                @pointerdown="startBrainResize"
                @dblclick="resetBrainHeight"
              >
                <span class="brain-grip"></span>
              </div>
              <!-- 🗺 计划流水线：Plan JSON → 横向进度条（步骤1完成→步骤2进行中→步骤3等待） -->
              <PlanPipeline />
              <div class="brain-body">
                <!-- 左栏 3D 助手卡片：与右栏对话日志共用 assistantPhase 状态源，底部四个快捷钮 -->
                <div class="brain-assistant" v-show="brainModeEff !== 0">
                  <!-- 🤖 助手头像 = 功能入口：单击直接语音对话 / 右键弹出设置·播报菜单。
                       右下角重复浮球已删除，助手功能统一收进对话框里的这个头像。 -->
                  <AssistantFace
                    :phase="assistant.phase"
                    :listening="assistant.listening"
                    :speaking="assistant.speaking"
                    :height="132"
                    :show-badge="true"
                    @click="startAssistantTalk"
                    @contextmenu="openAssistantMenu"
                  />
                  <div class="quick-row">
                    <button class="quick-btn" title="语音输入" @click="toggleMic">🎤<span>语音</span></button>
                    <button class="quick-btn" :title="agent.auto ? '停止自动编译' : '开启自动编译'" @click="toggleAutoCompile">⚙️<span>编译</span></button>
                    <button class="quick-btn" title="技能 / 提示词库" @click="openPromptsHub('聊天面板')">🧩<span>技能</span></button>
                    <button class="quick-btn" title="全局设置" @click="router.push('/settings')">🛠️<span>设置</span></button>
                  </div>
                </div>
                <!-- 🧠 AI 思考轨迹：由中栏控制坞「展开」按钮控制显隐（4 态循环：思考→任务→同时→都隐藏） -->
                <TraceTimeline v-show="brainModeEff === 1 || brainModeEff === 3" />
                <AgentLog v-show="brainModeEff === 2 || brainModeEff === 3" />
              </div>
              <!-- 🖥️ 主脑指令控制台：折叠态完全隐藏（底部让给网页），点控制坞圆形终端图标才以气泡形式弹开 -->
              <Transition name="bc-pop">
                <div
                  v-if="layout.consoleOpen || mode.isBuild"
                  ref="consoleBox"
                  class="brain-console"
                  :class="{ scavenge: scavengeMode }"
                  @pointerdown="touchConsole"
                  @keydown="touchConsole"
                >
                <span class="bc-prompt" aria-hidden="true">❯</span>
                <button
                  class="bc-btn"
                  :class="{ on: scavengeMode }"
                  title="万物皆可插件：点一下进入装软件模式，输入软件名回车即搜索本机并封装为插件（也可直接打「把 Trae 装进来」）"
                  @click="toggleScavenge"
                >
                  🤖
                </button>
                <button
                  class="bc-btn mic"
                  :class="{ active: listening }"
                  :title="
                    micError
                      ? micError
                      : listening
                        ? '正在收音…点击停止'
                        : '语音输入（点击说话，或输入「语音输入」回车）'
                  "
                  @click="toggleMic"
                >
                  🎤
                </button>
                <!-- 🖼️ 待发送图片预览条：拖拽注入后立刻可见，发送时先注图 -->
                <div v-if="agent.pendingImagePaths.length > 0" class="bc-image-strip">
                  <div
                    v-for="(p, i) in agent.pendingImagePaths"
                    :key="p + i"
                    class="bc-image-chip"
                  >
                    <img :src="'file:///' + p.replace(/\\/g, '/')" alt="" @error="($event.target as HTMLImageElement).style.display='none'" />
                    <span class="bc-image-name">{{ p.split(/[\\/]/).pop() }}</span>
                    <button
                      class="bc-image-del"
                      title="移除这张图片"
                      @click="agent.pendingImagePaths.splice(i, 1)"
                    >✕</button>
                  </div>
                  <span class="bc-image-hint">发送时自动附加到网页 AI（最多 9 张）</span>
                </div>
                <input
                  ref="consoleInput"
                  v-model="brainInput"
                  class="bc-input"
                  :placeholder="scavengeMode ? '输入软件名' : '请输入指令'"
                  :title="
                    scavengeMode
                      ? '输入软件名（如 Trae / ffmpeg），回车即搜索本机并封装为插件 · Esc 退出装软件模式'
                      : '输入控制指令，如：把 Trae 装进来 / 语音输入 / 编译代码 · Enter 发送'
                  "
                  @keydown="onConsoleKeydown"
                  @keydown.esc="scavengeMode = false"
                  @focus="onConsoleFocus"
                  @blur="onConsoleBlur"
                />
                <!-- 🧹 清空当前会话：独立小图标 + 二次确认（第一次点击进入待确认态，3 秒内再点才执行） -->
                <button
                  class="bc-btn broom"
                  :class="{ armed: clearArmed }"
                  :title="clearArmed ? '再点一次确认清空当前会话' : '清空当前会话（需二次确认）'"
                  aria-label="清空当前会话"
                  @click="onClearConversation"
                >
                  {{ clearArmed ? "确认?" : "🧹" }}
                </button>
                <!-- 🎨 复刻优秀 UI：传截图 / 贴网址 → 提取设计令牌 → 一键带风格写码 -->
                <button
                  class="bc-btn clone"
                  title="复刻优秀 UI：上传截图或贴网址，提取主色调/圆角/字体，让主脑按这个风格写代码"
                  @click="showCloner = true"
                >
                  🎨
                </button>
                <!-- 路由徽标：方形图标显示这行指令的去向，悬停给出引导说明 -->
                <span class="bc-route" :title="routeTip" :aria-label="consoleHint">{{ routeIcon }}</span>
                <button class="bc-send" title="发送（Enter）" aria-label="发送" @click="handleBrainSend">
                  <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M4 11.6 20.4 4.2 13.7 20l-2.3-6.1L4 11.6z" />
                  </svg>
                </button>
                <!-- 🧠 意图拆解思考气泡：主脑在拆解意图时悬浮显示，
                     让用户知道主脑在思考而不是「死机」（14.56s 延迟体验修复） -->
                <Transition name="bc-think">
                  <div v-if="requirement.intentThinking" class="bc-think" role="status" aria-live="polite">
                    <span class="bc-think-dot"></span>
                    <span class="bc-think-dot"></span>
                    <span class="bc-think-dot"></span>
                    <span class="bc-think-label">主脑思考中…</span>
                  </div>
                </Transition>
                <!-- @员工 候选菜单（P1）：绝对定位在控制台气泡上方，↑↓导航 / Tab·Enter·点击选中 -->
                <Transition name="bc-mention">
                  <div v-if="mentionOpen && mentionList.length" class="bc-mention" role="listbox">
                    <div
                      v-for="(emp, i) in mentionList"
                      :key="emp.id"
                      class="bc-mention-item"
                      :class="{ active: i === mentionIndex }"
                      role="option"
                      :aria-selected="i === mentionIndex"
                      @mousedown.prevent="insertMention(emp)"
                      @mousemove="mentionIndex = i"
                    >
                      <span class="bc-mention-layer" :class="mentionLayerOf(emp).cls">{{ mentionLayerOf(emp).text }}</span>
                      <span class="bc-mention-name">@{{ mentionToken(emp) }}</span>
                      <span class="bc-mention-sub">{{ emp.sub || emp.kind }}</span>
                      <span class="bc-mention-role">{{ emp.role }}</span>
                    </div>
                    <div class="bc-mention-foot">↑↓ 选择 · Tab/Enter 插入 · Esc 关闭 · 共 {{ mentionList.length }} 位</div>
                  </div>
                </Transition>
                </div>
              </Transition>
            </div>

            <!-- P0 内嵌系统终端：真实 OS shell，与上方 AI 开发者终端分离。
                 开发者模式下由 DevTerminal 挪到对话框上方渲染；这里只服务专业/聊天模式（底部）。 -->
            <TerminalPanel v-if="layout.showTerminal && !kid.enabled && !dev.enabled" />

            <!-- 编程 = 开发者终端：专业工具栏并进终端底部，平时收成半透明气泡，悬停渐显全量
                 （话筒 / 截图 / 自动编译 / 停止 / 技能 / 更多 + 模式切换），不再单开一条专业坞 -->
            <!-- 编程 = 开发者终端：坞已收进对话框「⋯」按钮（DevTerminal 内），整条坞从这层移除，
                 对话框直接贴到中栏底边；组件在 DevTerminal 内保持挂载，监听不丢 -->
            <!-- 首启引导卡：挂在中栏（软件中间），层级低于开机视频，且不拦截网页点击 -->
            <OnboardingOverlay />
          </section>
        </div>

        <!-- 右栏：代码预览（上，自适应高度）+ 执行日志抽屉（下，可折叠） -->
        <section
          class="right"
          :class="{ collapsed: rightCollapsed || rightEmpty }"
          :style="
            rightEmpty
              ? { width: '0px', minWidth: '0px' }
              : rightW === null
                ? undefined
                : { width: rightW + 'px', minWidth: '0px' }
          "
        >
          <!-- 中/右分隔线：贴在右栏左边缘，宽度随右栏自适应（含 min-width 场景）；双击折叠/展开右栏 -->
          <div
            v-if="!kid.enabled"
            class="split split-r"
            :class="{ collapsed: rightCollapsed }"
            :title="rightCollapsed ? '双击展开右栏' : '左右拖拽调宽 · 双击折叠右栏'"
            @pointerdown="startRightDrag"
            @dblclick="toggleRightCollapse"
          ></div>
          <div v-show="layout.showCode" class="right-code">
            <CodePreview v-show="layout.codeView === 'code'" />
            <LivePreviewPanel v-show="layout.codeView === 'preview'" />
          </div>
        </section>
      </div>
    </div>
    <QtEnvModal />
    <EnvGuideModal />
    <AndroidEnvModal />
    <EnvDeployModal />
    <ClarifyModal />
    <SkillDiscoverModal />
    <!-- 项目列表面板：从左栏「项目列表」按钮上方展开（当前项目 + 最近/已编译项目） -->
    <ProjectListPopover
      :visible="showProjectList"
      :anchor-el="newProjBtn"
      @update:visible="showProjectList = $event"
      @new-project="openNewProjectPanel"
    />
    <!-- 新建项目面板：从左侧栏按钮上方展开（替代被网页遮挡的 window.prompt） -->
    <NewProjectPopover
      :visible="showNewProject"
      :anchor-el="newProjBtn"
      @update:visible="showNewProject = $event"
      @created="onProjectCreated"
    />
    <!-- 软件功能引导：首启自动弹一次，之后可从控制坞「更多」/设置页再次打开 -->
    <FeatureGuide v-model:open="showGuide" />
    <!-- 全局风险确认弹窗：高危指令 / 未签名插件执行前强警告（前端防线） -->
    <RiskGuard />
    <!-- V8.0 键鼠动作审批弹窗：主脑调 click/type_text/press_key 时 Rust 挂起，
         用户点【允许】回传一次性 Token 才真正执行（安全底线，绝不裸放动作机） -->
    <SecurityGate />
    <!-- L7 安全红线·红色冻结弹窗：连续拦截 3 次时 Rust emit security://redline，
         弹出全屏红色警告并强行中止当前任务（防线四·人工终极接管） -->
    <RedlineAlert />
    <!-- L7 防线二·任务级 Budget Cap（挂起 + 人类确认，HITL）：任务 Token 达上限时
         Rust emit security://budget-cap，弹出琥珀色弹窗「是否继续？」，人类拍板后才放行/终止 -->
    <BudgetCapDialog />
    <ToastHost />
    <CommandPalette />
    <!-- 🖼 全链路预览：聊天流路径 / 输入胶囊 / 产物列表共用图片 Lightbox 与文本只读面板 -->
    <FilePreviewHost />
    <!-- 🧩 扩展中心（Teleport to body 的居中大 Modal）：提到根级，专业/儿童模式共用一个实例。
         儿童模式右上角 🎁 点击 → showExtension=true + focusTab("token") 直达【Token 福利】 -->
    <ExtensionHub ref="extHubRef" v-model:visible="showExtension" />
    <!-- 万物皆可插件全局气泡（V6.3）：网页 RPA 标记 / Rust 主脑移交 / 扩展中心触发后的确认与候选 -->
    <AutoScavengeBubble />
    <!-- D6：平台主脑直接回复（闲聊/问答）上屏卡片。网页侧不承载这类回复，
         旧逻辑只写日志 → 用户视角「我发了，没反应」。 -->
    <div
      v-if="chat.replyCard"
      class="ai-reply-card"
      :class="{ 'arc-dev': dev.enabled }"
      :style="replyCardVars"
      role="status"
      aria-live="polite"
    >
      <div class="arc-head">
        <span>🤖 平台主脑</span>
        <button class="arc-close" title="关闭" @click="chat.dismissReply()">×</button>
      </div>
      <div class="arc-body">{{ chat.replyCard.text }}</div>
    </div>
    <!-- 📷 截图请缨：剪贴板图片/截图 OCR 后浮出，用户点一下即可让主脑识图 -->
    <ClipboardImagePrompt />
    <!-- 🎨 UI Cloner：复刻优秀 UI 弹窗（传图/贴网址 → 设计令牌 → 一键带风格写码） -->
    <UiClonerModal v-if="showCloner" @close="showCloner = false" @generated="onClonerGenerated" />
    <!-- 3D 助手右键菜单（点开设置 / 收起展开 / 语音播报开关 / 切换形象） -->
    <template v-if="assistantMenu">
      <div class="assistant-menu-backdrop" @click="closeAssistantMenu" @contextmenu.prevent="closeAssistantMenu" />
      <div class="assistant-menu" :style="{ left: assistantMenu.x + 'px', top: assistantMenu.y + 'px' }">
        <div class="assistant-menu-title">🤖 3D 助手</div>
        <button class="assistant-menu-item" @click="assistantMenuAction('settings')">⚙️ 打开设置</button>
        <button class="assistant-menu-item" @click="assistantMenuAction('toggleVoice')">
          {{ voiceStore.ttsReplyOn ? "🔇 关闭回复播报" : "🔊 开启回复播报" }}
        </button>
      </div>
    </template>
    <!-- 🤖 助手悬浮球：右下角常驻语音入口（专业/开发者模式；儿童模式用小 W 头像）。
         原悬浮球曾被删除收进对话框头像，按用户要求恢复为右下角常驻入口。 -->
    <button
      v-if="!kid.enabled"
      class="assistant-fab"
      :class="{ listening: assistant.listening }"
      :title="assistant.listening ? '停止录音' : '点我说话（语音输入需求）'"
      :aria-label="assistant.listening ? '停止录音' : '语音输入'"
      @click="startAssistantTalk"
      @contextmenu.prevent="openAssistantMenu"
    >
      <img class="fab-face" :src="fabFace" alt="助手" :class="{ listening: assistant.listening }" />
      <span v-if="assistantHint" class="fab-hint" role="status">{{ assistantHint }}</span>
    </button>
  </div>
</template>

<style scoped>
/* 无边框窗口（decorations:false）没有系统描边与阴影，用 1px 内描边收边，
   否则深色界面会和桌面糊在一起、看不出窗口边界 */
.layout { position: relative; display: flex; flex-direction: column; height: calc(100vh / var(--ui-scale, 1)); overflow: hidden; box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.06); }
/* 最外层三栏 Flex 容器允许正常收缩；中栏实际下限由 .center 的 640px 约束，
   避免长代码行按 min-content 撑宽布局、挤爆右栏。 */
.body { flex: 1; display: flex; min-height: 0; min-width: 0; position: relative; }
/* 拖拽分隔线期间禁止误选中文本，并统一光标 */
.body.resizing { user-select: none; cursor: col-resize; }

/* ========== 三栏竖向分界线：亮蓝极细线 + 左右拖拽调宽 ========== */
.split {
  position: absolute; top: 0; bottom: 0; width: 7px; z-index: 50;
  cursor: col-resize; touch-action: none;
}
.split-l { transform: translateX(-50%); transition: left 0.2s ease; }
/* 左栏折叠态：左分隔线贴窗口最左缘（去掉 -50% 居中，避免伸出屏幕一半） */
.split-l.collapsed { transform: none; }
/* 中/右分隔线贴在右栏左缘：线画在左边缘 0px 处，命中区向右栏内侧展开 7px */
.split-r { left: 0; transform: none; }
.split::before {
  content: "";
  position: absolute; left: 50%; top: 0; bottom: 0; width: 1px;
  transform: translateX(-50%);
  background: var(--line);
  opacity: 1;
  transition: background 0.12s ease, width 0.12s ease;
}
.split:hover::before {
  width: 2px;
  background: var(--accent);
}
/* 右分隔线的线固定在右栏左缘（覆盖上面居中定位） */
.split.split-r::before { left: 0; transform: none; }
.split.split-r:hover::before { width: 2px; }
/* 右栏折叠后宽度归零：命中区必须贴在窗口右缘内侧，否则 7px 命中带会被挤出屏幕，
   鼠标寻边找不到分隔线就无法展开。这里与左栏折叠态保持同一套「贴边仍可双击展开」逻辑。 */
.split.split-r.collapsed { left: auto; right: 0; width: 10px; }
.split.split-r.collapsed::before { left: auto; right: 4px; transform: none; }
.split.split-r.collapsed:hover::before { width: 2px; }

/* ========== 最左：构建产物列表 + 底部开关 ========== */
/* 深空指挥舱：左栏是「底层」，不与中栏争视线——无亮蓝竖线、无虚线呼吸框，
   只用常规分隔线；发光只留给「进行中的节点」和主按钮。令牌见 styles/tokens.css */
.rail {
  width: 300px; flex-shrink: 0; min-width: 240px;
  display: flex; flex-direction: column;
  padding: 6px; background: var(--surface-0);
  border-right: 1px solid var(--line);
  overflow: hidden;
  transition: width 0.2s ease;
}
/* 左栏折叠态：min-width 让位 + 清掉 padding/border，宽度真正为 0（否则 padding 8px+border 仍残留 ~17px） */
.rail.collapsed { min-width: 0; padding: 0; border-right: none; }
/* 产物列表占满上半区，超出滚动 */
.rail-list { flex: 1; min-height: 0; display: flex; flex-direction: column; overflow: hidden; }
/* 项目文件面板展开时：产物面板收缩到内容（至多 45% 高），文件面板顶满剩余，
   顶部紧贴产物面板下边——避免「各占一半、文件面板只剩半截」的观感 */
.rail-list.has-files > .panel { flex: 0 1 auto; height: auto; min-height: 0; max-height: 45%; }
.rail-list.has-files > .files-panel { flex: 1 1 0; min-height: 160px; }
/* 底部工具组最上面的「项目列表」：与其他开关同一套中性样式，不再常亮蓝色 */
.rail-btn.new { margin-bottom: 6px; }
.rail-btn {
  position: relative;
  width: 100%; box-sizing: border-box;
  display: flex; align-items: center; gap: 8px;
  padding: 7px 9px; border: 1px solid transparent; border-radius: var(--r-sm);
  background: transparent; color: var(--t2);
  font-family: var(--font-mono); font-size: 12px; font-weight: 400;
  text-align: left; white-space: nowrap;
  cursor: pointer; transition: background var(--dur) ease, color var(--dur) ease;
}
.rail-btn svg { flex-shrink: 0; color: var(--accent); opacity: 0.9; }
.rail-btn.active svg { opacity: 1; }
.rail-btn .txt { overflow: hidden; text-overflow: ellipsis; }
.rail-btn:hover { background: var(--ink-1); color: var(--t1); }
/* 选中态：中性填充 + 左侧 2px 暖橙游标，不用发光 */
.rail-btn.active { background: var(--ink-1); color: var(--t1); font-weight: 600; }
.rail-btn.active::before {
  content: ""; position: absolute; left: 0; top: 7px; bottom: 7px; width: 2px;
  border-radius: 0; background: var(--accent); box-shadow: none;
}
.rail-btn:disabled { opacity: 0.5; cursor: not-allowed; }
/* 「项目文件」按钮上的问题计数徽标：有错误时红底，提醒用户去问题面板定位 */
.rail-badge {
  margin-left: auto; padding: 0 6px; border-radius: 8px;
  font-family: var(--font-mono); font-size: 10px; line-height: 15px;
  color: var(--t2); background: var(--ink-1); border: 1px solid var(--line);
}
.rail-badge.err { color: #fff; background: var(--c-alert); border-color: var(--c-alert); }
/* 扩展中心 Popover 锚点：按钮的 relative 父级，气泡从按钮上方展开 */
.ext-anchor { position: relative; width: 100%; }
/* 分隔线：素材 / 视图开关 / 能力 / 底部工具组 */
.rail-sep { height: 1px; margin: 6px 2px; background: var(--line); }

/* 第三段贴底：前两段靠上，工具组自动推到底部（去掉顶部横线，避免「功能分区」割裂感） */
.rail-bottom {
  margin-top: auto; padding-top: 8px;
  display: flex; flex-direction: column; gap: 2px;
}
/* 左栏顶部：品牌区（主标 + 副标）。等宽字体 + 字距承担「终端铭牌」气质 */
.rail-brand {
  display: flex; align-items: baseline; justify-content: center; gap: 6px; flex-shrink: 0;
  padding: 4px 4px 9px; user-select: none; text-align: center;
}
.rail-brand-main {
  font-family: var(--font-mono);
  font-size: 13px; font-weight: 600; letter-spacing: 0.02em;
  line-height: 1.2; color: var(--t1); white-space: nowrap;
  transition: color var(--dur) ease;
}
.rail-brand-sub {
  font-family: var(--font-mono);
  font-size: 11px; font-weight: 400; letter-spacing: 0.08em;
  color: var(--t3); white-space: nowrap;
  transition: color var(--dur) ease;
}
.rail-brand:hover .rail-brand-main { color: var(--accent); }
.rail-brand:hover .rail-brand-sub { color: var(--t2); }
/* 构建标识：与标题栏同一套方块灯，让左栏铭牌自带「工厂」身份 */
.rail-build {
  display: inline-flex; align-items: center; gap: 4px;
  padding: 0 4px;
  border: 1px solid var(--line); border-radius: 2px;
  font-family: var(--font-mono); font-size: 9px; letter-spacing: 0.06em;
  line-height: 14px; color: var(--t3); user-select: none;
}
.rail-build i { width: 4px; height: 4px; background: var(--t3); flex: 0 0 auto; }
/* 全局设置：贴底 44px 高，与中栏控制坞、右侧日志折叠条同高同底色，
   底边与另两条底栏横向平齐；去掉上方分隔横线（用户要求左下角不再有割裂的横线）。
   宽度补齐左右各 6px 的内边距（calc(100% + 12px)），避免左侧短一截。 */
.rail-btn.bottom {
  width: calc(100% + 12px); height: 44px; box-sizing: border-box;
  margin: 0 -6px -6px; padding: 0 15px;
  border: none;
  border-radius: 0;
}
.rail-btn.bottom:hover { background: var(--surface-1); }
.rail-btn.bottom.active { background: var(--surface-1); }
.rail-btn.bottom.active::before { top: 10px; bottom: 10px; }

/* 自定义指令下拉：从工具条右侧展开，不撑宽左栏 */
.rail-menu-wrap { position: relative; }
.rail-pop {
  position: absolute; left: calc(100% + 6px); top: 0; z-index: 70;
  min-width: 180px; max-width: 300px; display: flex; flex-direction: column; gap: 1px;
  padding: 4px; background: var(--surface-2);
  border: 1px solid var(--line-strong); border-radius: var(--r-lg);
  box-shadow: var(--shadow-panel);
  font-family: var(--font-mono);
}
.rail-pop-item {
  text-align: left; white-space: nowrap; font-size: 12px; padding: 7px 9px;
  border: none; border-radius: var(--r-sm); background: transparent;
  color: var(--t1); cursor: pointer; font-family: inherit;
}
.rail-pop-item:hover { background: var(--ink-1); color: var(--t1); }
.rail-pop-empty { padding: 10px 12px; font-size: 12px; color: var(--t2); }
.rail-pop-sep { height: 1px; margin: 3px 2px; background: var(--line); }

.main-content { flex: 1; display: flex; min-height: 0; min-width: 0; position: relative; }
/* 工作区容器：引导蒙层的定位锚点 */
.work-zone { flex: 1; display: flex; min-width: 640px; min-height: 0; position: relative; }

/* ========== 中栏：原生 AI 网页铺满 + 底部悬浮控制坞 ========== */
.center {
  flex: 1; display: flex; flex-direction: column;
  /* 与 CENTER_MIN_W 一致：CSS 也保底 640px，窗口缩小时由右栏优先收缩，
     不再只靠拖拽脚本约束，避免终端工具按钮因中栏过窄折成两行。 */
  min-width: 640px;
  min-height: 0;
  border-right: 1px solid var(--line);
  /* 蓝图网格：只在画布底层铺极淡十字线，网页/终端自身内容不受影响 */
  background:
    linear-gradient(var(--grid) 1px, transparent 1px) 0 0 / 24px 24px,
    linear-gradient(90deg, var(--grid) 1px, transparent 1px) 0 0 / 24px 24px,
    var(--bg-base);
  overflow: hidden; position: relative;
}
/* 网页容器：撑满中栏除分隔按钮外的全部空间（控制坞在 RightPanel 内部预留条里）。
   已恢复原样式（overflow 不做修改）：WebView2 原生层自行处理内容滚动，
   避免因容器 overflow 改动影响网页 AI 交互（输入/发送）。 */
.center-web { flex: 1; min-height: 0; min-width: 0; display: flex; }
/* V6.0 主脑面板：任务日志流 + 需求输入栏，中栏底部固定条（不悬浮覆盖网页——
   原生 Webview 是 HWND，z-index 管不住会盖住气泡；改 flex 布局让网页占上、面板占下）。 */
.brain-zone {
  flex-shrink: 0; display: flex; flex-direction: column;
  /* 高度由 layout.brainPanelHeight 内联控制（上边缘拖动条可上下拉伸）；
     最小 56px = 只剩需求输入栏（思考轨迹/任务日志都收起时的默认态） */
  min-height: 56px; max-height: 62%;
  /* 顶部 6px 留给拖动条命中区，不遮住思考轨迹的标题行 */
  padding-top: 6px;
  margin: 0 10px 10px;
  border: 1px solid var(--line);
  border-radius: var(--r-lg);
  background:
    linear-gradient(var(--grid) 1px, transparent 1px) 0 0 / 20px 20px,
    linear-gradient(90deg, var(--grid) 1px, transparent 1px) 0 0 / 20px 20px,
    var(--surface-1);
  overflow: hidden;
  position: relative;
  box-shadow: var(--shadow-panel);
  /* 控制台气泡弹出 / 收起时高度平滑过渡（拖动时由 .brain-resizing 关掉） */
  transition: box-shadow 0.15s ease, border-color 0.15s ease, height 0.24s cubic-bezier(0.22, 1, 0.36, 1);
}
:global(:root[data-theme="light"] .brain-zone) { background: var(--surface-1); }
/* 上边缘拖动条：做成刻度尺，悬停/拖动时刻度变强调色（蓝图编译器的细节语言） */
.brain-resize {
  position: absolute; top: 0; left: 0; right: 0; height: 9px;
  z-index: 5; cursor: row-resize; touch-action: none;
  display: flex; align-items: center; justify-content: center;
}
.brain-grip {
  width: 64px; height: 5px; border-radius: 0;
  background: repeating-linear-gradient(90deg, var(--line-strong) 0 1px, transparent 1px 6px);
  transition: width 0.12s ease;
}
.brain-resize:hover .brain-grip,
.brain-zone.brain-resizing .brain-grip {
  width: 96px;
  background: repeating-linear-gradient(90deg, var(--accent) 0 1px, transparent 1px 6px);
}
.brain-zone.brain-resizing { border-color: var(--accent); box-shadow: none; transition: none; }
/* 两个面板都收起时只剩需求输入栏：高度自动压在 60px，拖动条隐藏（没内容可拉高） */
.brain-zone.brain-collapsed .brain-resize { display: none; }
/* 只剩控制台气泡：去掉顶部拖动条留白，气泡在条内垂直居中；
   同时把面板底色/描边/投影去掉，让气泡真正「浮」在网页边上而不是坐在一条横条里 */
.brain-zone.brain-collapsed {
  justify-content: center; padding-top: 0;
  background: transparent; border-color: transparent;
  box-shadow: none; backdrop-filter: none; overflow: visible;
}
/* 折叠态（控制台也收起）：整块隐藏，底部空间全部还给网页，连边框都不留 */
.brain-zone.brain-hidden { display: none; }
/* 编程模式：网页收起后，思考面板撑满整个中栏（内联高度让位） */
.brain-zone.brain-fill { flex: 1 1 auto; height: auto !important; max-height: none; }
/* 编程 = 开发者终端：原专业模式那条独立坞取消，工具栏并进终端底部，
   压成一枚悬浮气泡；常驻淡显（.38）保证模式气泡始终找得到，鼠标悬停 / 聚焦时渐显全量 */
/* 只展开思考轨迹 / 只展开任务日志时，让当前面板吃满整个面板高度（否则会留一大片空白） */
.brain-zone.only-trace :deep(.trace) {
  flex: 1; max-height: none; border-bottom: none; min-height: 0;
}
.brain-zone.only-log :deep(.agent-log) { min-height: 0; }
/* 只展开思考轨迹时，顶部留出拖动条命中区，避免标题被挡住 */
.brain-zone.only-trace :deep(.trace-head) { padding-top: 4px; }
.brain-zone .agent-log { min-height: 0; }
/* ===== 🖥️ 主脑指令控制台（专业模式底部单行终端栏） =====
   与上方网页聊天框彻底区分：更深底色 + 等宽字体 + ❯ 提示符；
   整条为「与输入框同高、两端全圆」的胶囊，不再是一条通栏色带 */
.brain-console {
  flex-shrink: 0;
  position: relative; /* @员工 候选菜单以本气泡为定位基准 */
  display: flex; align-items: center; gap: 4px;
  /* 终端输入条：硬描边矩形，不做胶囊 */
  width: min(100% - 20px, 760px);
  height: 40px; box-sizing: border-box;
  margin: 8px auto;
  padding: 0 6px 0 10px;
  border: 1px solid var(--line);
  border-radius: var(--r-lg);
  background: var(--surface-0);
  font-family: var(--font-mono);
  box-shadow: none;
  transform-origin: bottom center;
  transition: border-color 0.12s ease, background 0.12s ease;
}
/* 气泡开合动画：0.8 → 1.0 放大 + 透明度 0 → 1（收起反向，且不吃鼠标事件） */
.bc-pop-enter-active,
.bc-pop-leave-active {
  transition: transform 0.26s cubic-bezier(0.22, 1, 0.36, 1), opacity 0.22s ease;
}
.bc-pop-enter-from,
.bc-pop-leave-to {
  transform: scale(0.8) translateY(10px);
  opacity: 0;
  pointer-events: none;
}
/* 聚焦：描边点亮为强调色，明确「指令将在这里输入」 */
.brain-console:focus-within {
  border-color: var(--accent);
  box-shadow: none;
}
:global(:root[data-theme="light"] .brain-console) { background: #ffffff; border-color: var(--line-strong); }
/* 装软件模式：整条输入框点亮，提示当前输入会被当作软件名处理 */
.brain-console.scavenge { border-color: var(--c-ok); }
.brain-console.scavenge:focus-within { box-shadow: none; }
.bc-prompt {
  flex-shrink: 0; padding: 0 2px 0 0;
  color: var(--accent); font-size: 13px; font-weight: 700;
  user-select: none;
}
/* 功能图标统一方形（小圆角方块），与右侧发送键形成区分 */
.bc-btn {
  flex-shrink: 0; width: 26px; height: 26px;
  display: inline-flex; align-items: center; justify-content: center;
  border: 1px solid transparent; border-radius: var(--r-sm);
  background: transparent; font-size: 12px; line-height: 1;
  cursor: pointer;
  transition: border-color 0.12s, background 0.12s;
}
.bc-btn:hover { border: 1px solid var(--line-strong); background: var(--ink-1); }
.bc-btn.on {
  border: 1px solid var(--c-ok);
  background: rgba(63, 185, 80, 0.12);
  box-shadow: none;
}
/* 麦克风：录音时变红 + 呼吸脉动（一眼看出在收音） */
.bc-btn.mic.active {
  border: 1px solid var(--c-alert);
  background: rgba(239, 68, 68, 0.18);
  animation: wte-mic-breathe 1.2s ease-in-out infinite;
}
/* 🎨 复刻 UI：中性态，与其它功能键保持同一套样式 */
.bc-btn.clone {
  border: 1px solid transparent;
  background: transparent;
}
.bc-btn.clone:hover {
  border: 1px solid var(--line-strong);
  background: var(--ink-1);
}
/* 🧹 清空会话：默认中性灰，待确认态变红提示「再点一次」 */
.bc-btn.broom { color: var(--text-muted); font-size: 13px; }
.bc-btn.broom.armed {
  border: 1px solid var(--c-alert);
  background: rgba(239, 68, 68, 0.18);
  color: var(--c-alert);
  font-size: var(--fs-12);
  font-weight: 700;
}
@keyframes wte-mic-breathe {
  0%, 100% { box-shadow: 0 0 0 0 rgba(239, 68, 68, 0.5); }
  50% { box-shadow: 0 0 0 6px rgba(239, 68, 68, 0); }
}
/* 🖼️ 待发送图片预览条（拖拽注入后显示在主脑输入框上方） */
.bc-image-strip {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  margin-bottom: 4px;
  background: var(--surface-2);
  border: 1px solid var(--line);
  border-radius: var(--r-lg);
  flex-wrap: wrap;
}
.bc-image-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 2px 7px 2px 2px;
  background: var(--ink-1);
  border-radius: var(--r-sm);
  border: 1px solid var(--line);
  font-size: var(--fs-12);
  color: var(--t2);
}
.bc-image-chip img {
  width: 26px;
  height: 26px;
  object-fit: cover;
  border-radius: var(--r-sm);
  background: var(--surface-2);
}
.bc-image-name {
  max-width: 100px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.bc-image-del {
  background: transparent;
  border: none;
  color: var(--t2);
  cursor: pointer;
  font-size: 12px;
  padding: 0 2px;
  border-radius: 3px;
}
.bc-image-del:hover { background: rgba(239, 68, 68, 0.2); color: var(--c-alert); }
.bc-image-hint {
  font-size: var(--fs-12);
  color: var(--t3);
  margin-left: auto;
}

.bc-input {
  flex: 1; min-width: 0; height: 100%;
  padding: 0 4px;
  border: none; background: transparent;
  color: var(--text-main);
  font-family: inherit; font-size: 13px;
  outline: none; caret-color: var(--accent);
}
.bc-input::placeholder { color: var(--text-muted); opacity: 0.75; }
/* 路由徽标：方形小图标显示这行字的去向（🌐 网页 RPA / 🤖 装软件 / 🔌 开发者 API / 🧠 本机），悬停出引导说明 */
.bc-route {
  flex-shrink: 0; width: 22px; height: 22px;
  display: inline-flex; align-items: center; justify-content: center;
  border: 1px solid var(--line); border-radius: var(--r-sm);
  background: transparent;
  font-size: var(--fs-12); line-height: 1; opacity: 0.8;
  cursor: help; user-select: none;
  transition: border-color 0.12s, background 0.12s, opacity 0.12s;
}
.bc-route:hover { opacity: 1; border-color: var(--accent); background: var(--ink-1); }
/* 发送：方形主操作键，强调色实底 + 深色字形 */
.bc-send {
  flex-shrink: 0; width: 28px; height: 28px;
  display: inline-flex; align-items: center; justify-content: center;
  padding: 0; border: 1px solid var(--accent); border-radius: var(--r-sm);
  background: var(--accent); color: #14100a;
  cursor: pointer;
  transition: background 0.12s, border-color 0.12s;
}
.bc-send:hover {
  background: var(--accent-hover);
  border-color: var(--accent-hover);
}
.bc-send:active { transform: translateY(1px); }
/* 🧠 意图拆解思考气泡：浮在控制台正上方，3 点跳动动画，提示主脑在思考（防「死机」错觉） */
.bc-think {
  position: absolute; left: 10px; bottom: calc(100% + 8px);
  display: inline-flex; align-items: center; gap: 4px;
  padding: 5px 10px; border-radius: var(--r-lg);
  border: 1px solid var(--line-strong);
  background: var(--surface-2);
  box-shadow: var(--shadow-panel);
  color: var(--t2); font-size: var(--fs-12); line-height: 1;
  pointer-events: none; z-index: 28; white-space: nowrap;
}
:global(:root[data-theme="light"] .bc-think) { background: #ffffff; border-color: var(--line-strong); color: var(--t2); }
.bc-think-dot {
  width: 4px; height: 4px; border-radius: 50%;
  background: var(--accent);
  animation: bc-think-bounce 1.1s infinite ease-in-out;
}
.bc-think-dot:nth-child(2) { animation-delay: 0.18s; }
.bc-think-dot:nth-child(3) { animation-delay: 0.36s; }
.bc-think-label { margin-left: 3px; }
@keyframes bc-think-bounce {
  0%, 60%, 100% { transform: translateY(0); opacity: 0.5; }
  30% { transform: translateY(-4px); opacity: 1; }
}
.bc-think-enter-active, .bc-think-leave-active { transition: opacity 0.18s, transform 0.18s; }
.bc-think-enter-from, .bc-think-leave-to { opacity: 0; transform: translateY(4px); }
/* @员工 候选菜单（P1）：浮在控制台气泡正上方，宽度与气泡对齐 */
.bc-mention {
  position: absolute; left: 0; right: 0; bottom: calc(100% + 8px);
  max-height: 240px; overflow-y: auto;
  display: flex; flex-direction: column;
  border: 1px solid var(--line-strong); border-radius: var(--r-lg);
  background: var(--surface-2); box-shadow: var(--shadow-panel);
  z-index: 30;
  font-family: var(--font-mono);
}
:global(:root[data-theme="light"] .bc-mention) { background: #ffffff; border-color: var(--line-strong); }
.bc-mention-item {
  display: flex; align-items: baseline; gap: 8px;
  padding: 7px 10px; cursor: pointer; user-select: none;
  font-family: var(--font-mono);
}
.bc-mention-item + .bc-mention-item { border-top: 1px solid var(--line); }
.bc-mention-item.active { background: var(--ink-2); }
.bc-mention-layer {
  flex-shrink: 0; font-size: var(--fs-12); line-height: 1.6;
  padding: 0 5px; border-radius: 4px; border: 1px solid transparent;
  white-space: nowrap;
}
.bc-mention-layer.l0 { color: #ffd479; border-color: rgba(255, 212, 121, 0.45); background: rgba(255, 212, 121, 0.1); }
.bc-mention-layer.l1 { color: #8fd0ff; border-color: rgba(143, 208, 255, 0.4); background: rgba(143, 208, 255, 0.08); }
.bc-mention-layer.l2 { color: var(--accent); border-color: rgba(196, 181, 253, 0.45); background: rgba(196, 181, 253, 0.1); }
.bc-mention-layer.l3 { color: #a7f3d0; border-color: rgba(167, 243, 208, 0.4); background: rgba(167, 243, 208, 0.08); }
.bc-mention-layer.l4 { color: var(--t2); border-color: rgba(156, 163, 175, 0.35); background: rgba(156, 163, 175, 0.08); }
.bc-mention-foot {
  position: sticky; bottom: 0;
  padding: 5px 10px; font-size: 11px; color: var(--t3);
  background: var(--surface-2); border-top: 1px solid var(--line);
}
.bc-mention-name { color: var(--accent); font-size: 12px; font-weight: 700; white-space: nowrap; }
.bc-mention-sub { font-size: 11px; color: var(--t2); flex-shrink: 0; }
.bc-mention-role { font-size: var(--fs-12); color: var(--text-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.bc-mention-enter-active, .bc-mention-leave-active { transition: opacity 0.12s ease, transform 0.12s ease; }
.bc-mention-enter-from, .bc-mention-leave-to { opacity: 0; transform: translateY(4px); }
/* 🚀 开发者模式 API 终端：占满中栏 */
.dev-center { flex: 1; min-height: 0; display: flex; flex-direction: column; min-width: 0; }
/* 右栏代码区：自适应占满除日志抽屉外的高度 */
.right-code { flex: 1; min-height: 0; display: flex; overflow: hidden; position: relative; z-index: 3; }

/* 儿童模式：主页占满中左全部空间 */
.kid-center {
  flex: 1; display: flex; flex-direction: column; min-width: 0; min-height: 0;
  border-right: 1px solid var(--border-color);
}

/* ========== 右栏（代码预览 + 执行日志抽屉） ========== */
.right {
  /* 常规窗口上限 420px；空间不足时右栏优先收缩，中栏保持至少 640px。
     用「父容器百分比 + 420 上限」而不是 vw：CSS zoom 下 vw 按未缩放视口算，
     会多占 10% 把中栏挤扁；百分比基于 .main-content 实际布局宽度，缩放无关。
     上限 420 保证最小化/还原时宽度稳定（原 29% 会随窗口漂移）。 */
  width: 50%; max-width: 420px; min-width: 260px; flex-shrink: 1;
  display: flex; flex-direction: column;
  transition: width 0.2s ease, min-width 0.2s ease;
  overflow: hidden; position: relative;
  /* 右侧至少留 3mm 边：代码预览/日志不贴死窗口右缘，否则视觉上成了无边框栏 */
  padding-right: 3mm;
}
/* 右栏折叠态：宽 0 时放开 overflow 让右分隔线（absolute left:0）仍贴在 main-content 右缘，
   供双击展开；内容（代码预览/日志抽屉）隐藏，只保留分隔线自身 */
.right.collapsed { overflow: visible; padding-right: 0; }
.right.collapsed > :not(.split) { display: none; }
/* 拖拽调宽时关掉宽度过渡，避免跟手延迟 */
.body.resizing .right { transition: none; }
.body.resizing .rail, .body.resizing .split-l { transition: none; }
/* 儿童模式：右栏整体从布局中移除（组件仍挂载，Webview 后台静默运行） */
.main-content.kid-mode .right { display: none; }
.main-content.kid-mode .kid-center { border-right: none; }

/* ===== 🥢 文件拖拽遮罩（终端投递台）===== */
.drag-overlay {
  position: fixed;
  inset: 0;
  z-index: 9999;
  background: rgba(8, 9, 10, 0.86);
  pointer-events: none;
  display: flex;
  align-items: center;
  justify-content: center;
}
.drag-overlay-inner {
  text-align: center;
  padding: 36px 56px;
  border: 1px dashed var(--accent);
  border-radius: var(--r-lg);
  background: var(--surface-1);
  position: relative;
}
.drag-overlay-inner::before,
.drag-overlay-inner::after {
  content: "";
  position: absolute;
  width: 14px;
  height: 14px;
  border-color: var(--accent);
  border-style: solid;
}
.drag-overlay-inner::before {
  top: -1px; left: -1px;
  border-width: 1px 0 0 1px;
}
.drag-overlay-inner::after {
  bottom: -1px; right: -1px;
  border-width: 0 1px 1px 0;
}
.drag-ring { display: none; }
.drag-icon {
  font-size: 28px;
  margin-bottom: 10px;
  filter: none;
  animation: none;
}
.drag-title {
  font-family: var(--font-mono);
  font-size: var(--fs-15);
  font-weight: 600;
  color: var(--accent);
  letter-spacing: 0.04em;
  margin-bottom: 6px;
}
.drag-sub {
  font-size: var(--fs-12);
  color: var(--t2);
  margin-bottom: 14px;
}
.drag-paths {
  max-height: 120px;
  overflow: hidden;
  text-align: left;
  background: var(--surface-0);
  border-radius: var(--r-sm);
  padding: 7px 10px;
  border: 1px solid var(--line);
}
.drag-path {
  font-size: 11px;
  color: var(--t2);
  font-family: var(--font-mono);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  line-height: 1.8;
}
.drag-path.drag-more {
  color: var(--t3);
  text-align: center;
}
/* 过渡动画：遮罩淡入淡出 */
.cyber-fade-enter-active,
.cyber-fade-leave-active {
  transition: opacity 150ms ease;
}
.cyber-fade-enter-from,
.cyber-fade-leave-to {
  opacity: 0;
}
/* D6 · 主脑回复卡片：右下角浮层，长回复可滚动，用户可手动关闭 */
.ai-reply-card {
  position: fixed;
  right: 24px;
  bottom: 96px;
  z-index: 2600;
  width: min(440px, calc(calc(100vw / var(--ui-scale, 1)) - 48px));
  max-height: calc(46vh / var(--ui-scale, 1));
  display: flex;
  flex-direction: column;
  border-radius: var(--r-lg);
  border: 1px solid var(--line-strong);
  background: var(--surface-2);
  box-shadow: var(--shadow-panel);
  overflow: hidden;
}
/* 终端态：贴到对话框正上方，跟中栏同宽（不抢终端内容，也不越界盖右栏） */
.ai-reply-card.arc-dev {
  left: var(--arc-left, 352px);
  right: var(--arc-right, 440px);
  width: auto;
  bottom: 168px;
  background: var(--surface-1);
  border-color: var(--line-strong);
  box-shadow: var(--shadow-panel);
}
.arc-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 10px 8px 12px;
  font-family: var(--font-mono);
  font-size: var(--fs-12);
  font-weight: 600;
  color: var(--t2);
  border-bottom: 1px solid var(--line);
}
.arc-close {
  border: none;
  background: transparent;
  color: var(--t3);
  font-size: 14px;
  line-height: 1;
  cursor: pointer;
  padding: 0 4px;
  border-radius: var(--r-sm);
}
.arc-close:hover { color: var(--t1); background: var(--ink-1); }
.arc-body {
  padding: 12px 14px;
  font-size: 12px;
  line-height: 1.7;
  color: var(--t1);
  white-space: pre-wrap;
  overflow: auto;
  user-select: text;
}

/* ===== 3D 助手右键菜单（原右下角悬浮球已删除，功能收进对话框助手头像）===== */
.assistant-menu-backdrop {
  position: fixed;
  inset: 0;
  z-index: 950;
}
.assistant-menu {
  position: fixed;
  z-index: 951;
  min-width: 168px;
  padding: 4px;
  border: 1px solid var(--line-strong);
  border-radius: var(--r-lg);
  background: var(--surface-2);
  box-shadow: var(--shadow-panel);
  font-family: var(--font-mono);
}

/* ===== 右下角常驻助手悬浮球（专业/开发者模式语音入口）===== */
.assistant-fab {
  position: fixed;
  right: 20px;
  bottom: 20px;
  /* 必须高于 .composer-wrap 的 z-index:3001（它为了浮在开机视频 3000 之上）：
     右栏折叠后中栏延伸到窗口右缘，composer-wrap 通栏不透明底座会盖住悬浮球上半截
     （真机「助手被黑块截断、不在顶层」根因）。3002 = 悬浮球压在输入框底座之上。 */
  z-index: 3002;
  width: 56px;
  height: 56px;
  border-radius: 50%;
  border: none;
  padding: 0;
  background: transparent;
  box-shadow: var(--shadow-panel);
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  transition: transform 0.15s ease;
}
.assistant-fab:hover { transform: scale(1.06); }
.assistant-fab .fab-face {
  width: 100%;
  height: 100%;
  object-fit: cover;
  border-radius: 50%;
  display: block;
}
.assistant-fab .fab-face.listening { filter: drop-shadow(0 0 6px rgba(126, 168, 255, 0.65)); }
.assistant-fab.listening { animation: fab-pulse 1.2s ease-in-out infinite; }
@keyframes fab-pulse {
  0%, 100% { box-shadow: 0 0 0 0 rgba(224, 49, 49, 0.4); }
  50% { box-shadow: 0 0 0 8px rgba(224, 49, 49, 0); }
}
.fab-hint {
  position: absolute;
  right: 60px;
  bottom: 4px;
  white-space: nowrap;
  font-size: 12px;
  color: var(--t1);
  background: var(--surface-2);
  border: 1px solid var(--line-strong);
  border-radius: var(--r-sm);
  padding: 3px 8px;
  box-shadow: var(--shadow-panel);
  pointer-events: none;
}
.assistant-menu-title {
  padding: 4px 8px 6px;
  color: var(--t3);
  font-size: 11px;
  font-weight: 600;
  border-bottom: 1px solid var(--line);
  margin-bottom: 4px;
}
.assistant-menu-item {
  display: block;
  width: 100%;
  padding: 7px 8px;
  border: none;
  border-radius: var(--r-sm);
  background: transparent;
  color: var(--t1);
  font-size: 12px;
  text-align: left;
  cursor: pointer;
}
.assistant-menu-item:hover {
  background: var(--ink-1);
}

/* ===== 主脑面板左栏 3D 助手卡片 ===== */
.brain-body { display: flex; gap: 10px; flex: 1; min-height: 0; }
.brain-assistant {
  width: 176px; flex-shrink: 0; display: flex; flex-direction: column;
  align-items: center; gap: 8px; padding: 6px 8px;
  border-right: 1px solid var(--border-color, var(--surface-2));
}
.quick-row { display: grid; grid-template-columns: repeat(2, 1fr); gap: 6px; width: 100%; }
.quick-btn {
  display: flex; flex-direction: column; align-items: center; gap: 3px;
  padding: 6px 4px; border: 1px solid var(--line); border-radius: var(--r-sm);
  background: transparent;
  color: var(--t2); font-family: var(--font-mono); font-size: 11px; cursor: pointer;
  transition: background var(--dur), border-color var(--dur), color var(--dur);
}
.quick-btn span { font-size: 10px; }
.quick-btn:hover { border-color: var(--line-strong); background: var(--ink-1); color: var(--t1); }

/* ===== 语音台居中覆盖层 ===== */
.voice-stage {
  position: absolute; inset: 0; z-index: 30; display: flex; flex-direction: column;
  align-items: center; justify-content: center; gap: 10px;
  background: var(--surface-0);
}
.vs-title { margin: 0; font-family: var(--font-mono); font-size: 15px; font-weight: 600; color: var(--t1); letter-spacing: 0.04em; }
.vs-wave { display: flex; align-items: center; gap: 4px; height: 36px; }
.vs-wave span {
  width: 2px; height: 12px; border-radius: 0;
  background: var(--accent);
  animation: vs-bounce 1.1s ease-in-out infinite;
}
@keyframes vs-bounce { 0%, 100% { height: 10px; } 50% { height: 30px; } }
.vs-stop {
  margin-top: 4px; padding: 8px 22px; border: 1px solid var(--c-alert); border-radius: var(--r-sm);
  background: transparent; color: var(--c-alert);
  font-family: var(--font-mono); font-size: 12px; cursor: pointer;
}
.vs-stop:hover { background: rgba(255, 107, 107, 0.12); }
.vs-pop-enter-active, .vs-pop-leave-active { transition: opacity 0.25s ease; }
.vs-pop-enter-from, .vs-pop-leave-to { opacity: 0; }
</style>
