<script setup lang="ts">
// 👦 儿童模式主页：巨大的卡通输入框 + 游戏模板卡片 + 游戏大厅。
// 硬核的执行日志 / 代码预览 / 报错全部藏在这里看不到的地方，
// 出错时只给孩子看可爱话术，绝不露出红色编译错误。
import { computed, onBeforeUnmount, onMounted, ref, watch, type CSSProperties } from "vue";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { convertFileSrc } from "@tauri-apps/api/core";
import { api, errMsg, listAllArtifacts, type Artifact } from "../../api/invoke";
import { useAgentStore } from "../../stores/agent";
import { useBuildStore } from "../../stores/build";
import {
  contrastText,
  KID_PALETTE,
  shade,
  softBg,
  useKidmodeStore,
  withAlpha,
} from "../../stores/kidmode";
import { useOrchestratorStore } from "../../stores/orchestrator";
import { useProjectStore } from "../../stores/project";
import { useToastStore } from "../../stores/toast";
import { useWebchatStore } from "../../stores/webchat";

const agent = useAgentStore();
const orchestrator = useOrchestratorStore();
const build = useBuildStore();
const kid = useKidmodeStore();
const project = useProjectStore();
const webchat = useWebchatStore();
const toast = useToastStore();

/**
 * 🎁 右上角直达【Token 福利】：本组件不直接持有扩展中心，
 * 交给 MainLayout（它统管 ExtensionHub 实例）打开并 focusTab("token")。
 */
const emit = defineEmits<{ (e: "open-welfare"): void }>();

const draft = ref("");
const sending = ref(false);
const shotBusy = ref(false);

// —— 🎨 魔法换色：主题色 → CSS 变量，注入根节点驱动整个儿童模式 UI ——
const palette = KID_PALETTE;
const themeColor = computed(() => kid.themeColor);
const kidStyle = computed<CSSProperties>(() => ({
  "--kid-primary": themeColor.value,
  "--kid-primary-light": withAlpha(themeColor.value, 0.2),
  "--kid-primary-bg": softBg(themeColor.value),
  "--kid-primary-deep": shade(themeColor.value, 0.35),
  "--kid-on-primary": contrastText(themeColor.value),
}));

// 调色盘开关 + 点击外部关闭
const paletteOpen = ref(false);
function onDocClick() {
  paletteOpen.value = false;
}

// 魔法棒挥动音效（Web Audio，无外部资源）
let magicAudioCtx: AudioContext | null = null;
function playMagicSfx() {
  try {
    const Ctor = window.AudioContext || (window as any).webkitAudioContext;
    if (!Ctor) return;
    if (!magicAudioCtx) magicAudioCtx = new Ctor();
    const ctx = magicAudioCtx;
    if (ctx.state === "suspended") void ctx.resume();
    const t0 = ctx.currentTime;
    // 挥棒"嗖~"：快速上扬后下滑
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.type = "sine";
    o.frequency.setValueAtTime(500, t0);
    o.frequency.exponentialRampToValueAtTime(1600, t0 + 0.09);
    o.frequency.exponentialRampToValueAtTime(220, t0 + 0.4);
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(0.22, t0 + 0.03);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.42);
    o.connect(g).connect(ctx.destination);
    o.start(t0);
    o.stop(t0 + 0.45);
    // 星光"叮"
    const o2 = ctx.createOscillator();
    const g2 = ctx.createGain();
    o2.type = "triangle";
    o2.frequency.setValueAtTime(1567.98, t0 + 0.12);
    g2.gain.setValueAtTime(0.0001, t0 + 0.12);
    g2.gain.exponentialRampToValueAtTime(0.12, t0 + 0.15);
    g2.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.5);
    o2.connect(g2).connect(ctx.destination);
    o2.start(t0 + 0.12);
    o2.stop(t0 + 0.55);
  } catch {
    // 无声环境忽略
  }
}

// 全屏换色魔法闪光层
const magicRef = ref<HTMLDivElement | null>(null);
function triggerFlash(color: string) {
  const el = magicRef.value;
  if (!el) return;
  el.style.background = `radial-gradient(circle at 30% 20%, ${withAlpha(color, 0.8)} 0%, ${withAlpha(color, 0.3)} 42%, transparent 74%)`;
  el.classList.remove("magic-on");
  // 强制回流后重新触发动画
  void el.offsetWidth;
  el.classList.add("magic-on");
}

/** 🎨 换色入口：更新主题 + 挥棒音效 + 全屏闪光 */
function applyColor(color: string) {
  kid.setThemeColor(color);
  playMagicSfx();
  triggerFlash(color);
}

// —— 💬 语音（Web Speech API，Tauri/WebView2 原生支持）——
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
const interimText = ref(""); // 实时识别中看到的中间结果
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
    let interim = "";
    let finalAdd = "";
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const t = e.results[i][0].transcript;
      if (e.results[i].isFinal) finalAdd += t;
      else interim += t;
    }
    if (finalAdd) {
      draft.value = (draft.value + finalAdd).trim();
      interimText.value = "";
    } else {
      interimText.value = interim;
    }
  };
  r.onerror = (e: any) => {
    console.warn("语音识别错误", e?.error);
    listening.value = false;
    interimText.value = "";
    toast.push("语音识别出了点小问题，请直接打字试试～", 3000);
  };
  r.onend = () => {
    listening.value = false;
    interimText.value = "";
  };
  return r;
}

/** 点一下开始/停止录音：直接用 Web Speech API，结果填入输入框 */
function toggleVoice() {
  playMagicSfx();
  if (!speechSupported.value) {
    toast.push("这个系统暂时不支持语音识别，请打字告诉我吧～", 3500);
    return;
  }
  if (listening.value) {
    recognition.value?.stop();
    return;
  }
  if (!recognition.value) recognition.value = createRecognition();
  if (!recognition.value) {
    toast.push("语音功能没准备好，请再试一次～");
    return;
  }
  try {
    interimText.value = "";
    recognition.value.start();
    listening.value = true;
  } catch (e) {
    // 可能是前一次还没完全 stop
    recognition.value.stop();
    setTimeout(() => {
      try {
        recognition.value?.start();
        listening.value = true;
      } catch {
        toast.push("语音启动失败，请重试～");
      }
    }, 250);
  }
}

// —— 📸 多模态相机（V8.2 阶段一）：选图 → 缩略图预览 → 连同文字一起发给 AI ——
// 待发送的本地图片（选图后先预览，不立即发送；点「🚀 变出游戏」才真正进图像链路）
const pendingImage = ref<{ path: string; name: string; url: string } | null>(null);
/** 拆解模式标记：点 🧩 物品拆解 按钮后为 true，选图时用解剖 prompt */
const disasmMode = ref(false);
/** 选图后预设的提问文案（孩子点相机后，AI 会这样问照片里的内容） */
const PHOTO_PROMPT = "问问 AI，这里面装了什么呀？";
/** 拆解模式专用 prompt：触发 svg_anatomy 技能生成解剖图解 */
const DISASM_PROMPT =
  "帮我画这个物品的内部解剖图解：外壳半透明，内部零件每个都用中文标签+引线标注名称和作用，" +
  "马卡龙果冻风大圆角高对比配色。";

/** 📸 点相机：调起本地文件选择器（限图片），选中后放输入框上方预览，不立即发送 */
async function pickPhoto() {
  if (shotBusy.value) return;
  playMagicSfx();
  shotBusy.value = true;
  try {
    const path = await api.pickImage();
    if (!path) {
      // 用户取消选图 → 清理拆解模式
      disasmMode.value = false;
      return;
    }
    // 缩略图走 Tauri asset 协议（csp=null 无 CSP 限制；Windows 反斜杠路径 convertFileSrc 会归一）
    const url = convertFileSrc(path);
    const name = path.split(/[\\/]/).pop() || "照片";
    pendingImage.value = { path, name, url };
    // 预设 Prompt：普通模式问"里面装了什么"，拆解模式触发 svg_anatomy 技能
    draft.value = disasmMode.value ? DISASM_PROMPT : PHOTO_PROMPT;
    toast.push(
      disasmMode.value
        ? "🔧 照片选好啦！点「🚀 变出游戏」让 AI 帮你画出内部结构图～"
        : "照片选好啦！看看预览对不对，点「🚀 变出游戏」发给 AI～",
      3200,
    );
  } catch (e) {
    toast.push("选图时出了点小问题，请再试一次～", 3000);
    console.warn("pickPhoto failed", errMsg(e));
  } finally {
    shotBusy.value = false;
  }
}

/** ✕ 移除已选照片（不发送） */
function clearPhoto() {
  pendingImage.value = null;
  if (draft.value === PHOTO_PROMPT || draft.value === DISASM_PROMPT) draft.value = "";
  disasmMode.value = false;
}

/** 把已预览的照片连同文字发给网页 AI（儿童模式下自动恢复/隐藏 Webview） */
async function sendPhoto(prompt: string): Promise<boolean> {
  const img = pendingImage.value;
  if (!img) return false;
  // 图片走的是网页 AI 的多模态附件框：网页没就绪（未登录/未挂载）时硬发只会静默失败，
  // 这里明确告知，照片留在预览区不丢，孩子/家长知道下一步该做什么。
  if (!agent.webReady) {
    toast.push("照片要发给网页 AI 才能看哦：请家长先登录网页版，或先用文字许愿～", 4200);
    return false;
  }
  let needHideAgain = false;
  try {
    // 儿童模式下 Webview 被硬隐藏到屏幕外；发送前临时拉回来注入图片
    if (!webchat.mounted || kid.enabled) {
      needHideAgain = kid.enabled && webchat.mounted;
      await webchat.restoreWebview(false);
      // 等 Webview 真的可见、DOM 能接收注入脚本
      await new Promise((r) => setTimeout(r, 350));
      if (!webchat.mounted) {
        const err = await webchat.attach();
        if (err) return false;
      }
    }
    await api.sendWebImage(img.path, prompt);
    return true;
  } catch (e) {
    toast.push("发照片时出了点小问题，请再试一次～", 3000);
    console.warn("sendWebImage failed", errMsg(e));
    return false;
  } finally {
    // 用完立刻藏好（儿童模式后台静默跑生成，孩子在游戏大厅等结果）
    if (needHideAgain) {
      void webchat.hardHideWebview();
    }
  }
}

/** 🎁 体验通道：网页未登录时，临时走副大脑 API 直接生成（每天限 3 次） */
const TRIAL_KEY = "webtoexe.kidmode.trial";
const TRIAL_LIMIT = 3;
const trialBusy = ref(false);
const trialUsed = ref(0);

function trialCountToday(): number {
  try {
    const raw = JSON.parse(localStorage.getItem(TRIAL_KEY) || "{}") as { date?: string; count?: number };
    const today = new Date().toISOString().slice(0, 10);
    return raw.date === today ? (raw.count ?? 0) : 0;
  } catch {
    return 0;
  }
}
onMounted(() => {
  trialUsed.value = trialCountToday();
  document.addEventListener("click", onDocClick);
});
onBeforeUnmount(() => {
  document.removeEventListener("click", onDocClick);
});

/** 体验按钮可见：网页桥接未就绪（未登录/未挂载）时才出现 */
const showTrial = computed(() => !agent.webReady);

async function trial() {
  if (trialBusy.value) return;
  playMagicSfx();
  if (!draft.value.trim()) {
    toast.push("先在上方告诉我你想做什么游戏哦～");
    return;
  }
  if (trialUsed.value >= TRIAL_LIMIT) {
    toast.push(`今日体验次数用完啦（每天限 ${TRIAL_LIMIT} 次）——请家长登录网页版，就能无限次玩！`, 6000);
    return;
  }
  if (!project.root) {
    const ok = await project.ensureAuto(draft.value.trim());
    if (!ok) return;
  }
  // 体验通道依赖副大脑 API 配置（设置页「副大脑 → 高级设置」里启用 API 兜底）
  const cfg = await api.getBrainConfig().catch(() => null);
  if (!cfg?.apiFallback?.enabled) {
    toast.push("家长请先在「设置 → 副大脑 → 高级设置 → API 兜底生成」里启用兜底，或登录网页版（免费无限次）", 6000);
    return;
  }
  trialBusy.value = true;
  try {
    agent.apiFallbackEnabled = true; // 配置已确认启用，直接放行
    const ok = await agent.fallbackToApi(draft.value.trim(), "🎁 官方体验通道");
    if (ok) {
      const today = new Date().toISOString().slice(0, 10);
      trialUsed.value += 1;
      localStorage.setItem(TRIAL_KEY, JSON.stringify({ date: today, count: trialUsed.value }));
      draft.value = "";
      toast.push(`🎁 本次使用了官方体验通道，每天限 ${TRIAL_LIMIT} 次（今日已用 ${trialUsed.value} 次）`);
    } else {
      toast.push("体验通道暂时不可用，请家长登录网页版");
    }
  } finally {
    trialBusy.value = false;
  }
}

/** 游戏模板卡片：点击自动填进输入框，再点🚀就能变出来 */
const TEMPLATES = [
  {
    icon: "🔢",
    title: "猜数字",
    prompt:
      "做一个可爱的猜数字小游戏：电脑随机想一个 1~100 的数字，我点数字键盘来猜，" +
      "电脑提示「大了」或「小了」，猜对了弹出彩纸祝贺弹窗并显示猜了几次。要马卡龙果冻风、大按钮、大字体。",
  },
  {
    icon: "🐍",
    title: "贪吃蛇",
    prompt:
      "做一个贪吃蛇小游戏：屏幕上的方向按钮控制小蛇移动，吃到食物身体变长、加 10 分，" +
      "撞墙或撞到自己就结束并显示得分，可以点重新开始。蛇和食物用圆角色块绘制，马卡龙配色。",
  },
  {
    icon: "➕",
    title: "算数大挑战",
    prompt:
      "做一个算数大挑战游戏：随机出 10 道 100 以内的加减法题，" +
      "我点数字按钮写答案，答对加 10 分并播放欢呼音效，最后显示总分和一句夸奖我的话。界面要彩色果冻风、大字体。",
  },
  {
    icon: "🐹",
    title: "打地鼠",
    prompt:
      "做一个打地鼠小游戏：3×3 共 9 个洞，地鼠随机从洞里弹出来，" +
      "鼠标点击打中得 1 分并播放清脆音效，30 秒倒计时结束后显示总分和重新开始按钮。草地和地洞用 CSS 绘制，不要图片素材。",
  },
];

// —— 🧩 自定义模板：孩子/家长自建，localStorage 持久化，渲染在预设卡后面 ——
interface KidTemplate {
  id: string;
  icon: string;
  title: string;
  prompt: string;
}
const LS_CUSTOM_TPL = "webtoexe.kidmode.customTemplates";
const customTemplates = ref<KidTemplate[]>([]);
/** 添加模板弹窗开关 */
const addTplOpen = ref(false);
/** 弹窗草稿 */
const tplDraft = ref<{ title: string; prompt: string }>({ title: "", prompt: "" });

function loadCustomTemplates() {
  try {
    const raw = localStorage.getItem(LS_CUSTOM_TPL);
    if (!raw) {
      customTemplates.value = [];
      return;
    }
    const arr = JSON.parse(raw);
    customTemplates.value = Array.isArray(arr)
      ? arr.filter(
          (t: any): t is KidTemplate =>
            t && typeof t.title === "string" && typeof t.prompt === "string",
        )
      : [];
  } catch {
    customTemplates.value = [];
  }
}
function persistCustomTemplates() {
  try {
    localStorage.setItem(LS_CUSTOM_TPL, JSON.stringify(customTemplates.value));
  } catch {
    // 存储失败不影响本次使用
  }
}
/** 保存自定义模板：入列 + 持久化 + 自动填进输入框 */
function addCustomTemplate() {
  const title = tplDraft.value.title.trim();
  const prompt = tplDraft.value.prompt.trim();
  if (!title || !prompt) return;
  playMagicSfx();
  customTemplates.value.push({
    id: `ct-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    icon: "⭐",
    title,
    prompt,
  });
  persistCustomTemplates();
  addTplOpen.value = false;
  tplDraft.value = { title: "", prompt: "" };
  draft.value = prompt;
  toast.push(`✅ 已保存模板「${title}」，点卡片就能用～`, 3000);
}
function removeCustomTemplate(id: string) {
  playMagicSfx();
  customTemplates.value = customTemplates.value.filter((t) => t.id !== id);
  persistCustomTemplates();
}
/** 点自定义模板：一键填进输入框（与预设卡一致） */
function useCustomTemplate(t: KidTemplate) {
  playMagicSfx();
  draft.value = t.prompt;
}
// 启动时读回已保存的自定义模板
loadCustomTemplates();

/** 当前产物列表（游戏大厅数据源）：按修改时间倒序，最新的在最前 */
const artifacts = ref<Artifact[]>([]);

async function refreshArtifacts() {
  try {
    // 每个游戏都是独立项目：汇总「当前项目 + 最近项目」的全部产物，游戏大厅才显示完整
    artifacts.value = await listAllArtifacts(project.root);
  } catch {
    artifacts.value = [];
  }
}

onMounted(refreshArtifacts);
watch(() => project.root, refreshArtifacts);
// 构建成功：刷新游戏大厅，让刚出炉的游戏立刻出现
watch(
  () => build.done,
  (d) => {
    if (d?.ok) void refreshArtifacts();
  },
);

/** 忙碌中：路由 / 生成 / 编译 / 测试任意阶段都算 */
const busy = computed(
  () =>
    sending.value ||
    agent.routing ||
    agent.extracting ||
    build.busy ||
    agent.phase === "waiting" ||
    agent.phase === "compiling" ||
    agent.phase === "testing",
);
/** 修复中：AI 写错字了正在重写（冷却回传阶段） */
const repairing = computed(
  () => agent.squashing || agent.phase === "cooldown",
);

/** 抬头这句话随状态切换：没做完 → 引导许愿；做完了 → 引导去游戏大厅 */
const askText = computed(() =>
  agent.phase === "success" || build.stage === "done"
    ? "游戏做好啦！快去下面的游戏大厅点开玩吧！"
    : "今天你有什么奇思妙想和愿望需要我帮你实现呀？",
);

const canSend = computed(() => Boolean(draft.value.trim()) && !busy.value && !repairing.value);

/** 🚀 变出游戏：套用现有主循环（路由 → 网页生成 → RPA 抓取 → 编译 → 探针）。
 *  已选照片时走「图片 + 文字」多模态链路（sendWebImage 注入网页附件框并自动发送）；
 *  纯文字则走 orchestrator 常规派发。 */
async function dispatch() {
  if (!canSend.value) return;
  playMagicSfx();
  // 游戏要有个家：没有目录时平台自动建一个，不再弹系统对话框
  if (!project.root) {
    const ok = await project.ensureAuto(draft.value.trim());
    if (!ok) {
      toast.push("项目目录创建失败，请家长点左侧「切换项目」手动选一下哦~");
      return;
    }
  }
  sending.value = true;
  try {
    // 🖼️ 有照片：图片 + 文字一起发（孩子问「这里面装了什么呀？」等）
    if (pendingImage.value) {
      const ok = await sendPhoto(draft.value.trim());
      if (ok) {
        toast.push(
          disasmMode.value
            ? "✅ 照片已发给 AI，正在帮你画内部结构图～"
            : "✅ 照片已发给 AI，正在帮你看看里面有什么～",
          3200,
        );
        pendingImage.value = null;
        disasmMode.value = false;
        draft.value = "";
      }
      return;
    }
    // 🎁 儿童模式不去网页里绕：点生成直接走内置免费池网关（免 Key），
    // 出 HTML 小游戏 → 落盘 → 编译 → 可直接玩；网关不通才退回原网页 RPA 链路。
    const ok = await agent.fallbackToApi(draft.value.trim(), "儿童模式：内置免费池直出", {
      force: true,
      language: "html",
    });
    if (ok) {
      draft.value = "";
      return;
    }
    const ok2 = await orchestrator.dispatch(draft.value.trim());
    if (ok2) draft.value = "";
  } finally {
    sending.value = false;
  }
}



/** ▶ 开始玩：先真正启动 dist/ 下的 exe，成功后再最小化主窗口把屏幕让给游戏 */
const launching = ref("");
async function play(a: Artifact) {
  const root = a.root ?? project.root;
  if (!root || launching.value) return;
  playMagicSfx();
  launching.value = a.path;
  try {
    await api.runArtifact(root, a.path);
    try {
      await getCurrentWindow().minimize();
    } catch {
      // 极少数环境不允许最小化：不影响游戏启动
    }
  } catch (e) {
    // 启动失败要给孩子看得见的反馈，而不是「点了没反应」
    toast.push("哎呀，这个游戏没打开，请再点一下试试～", 3000);
    console.warn("启动游戏失败", errMsg(e));
  } finally {
    launching.value = "";
  }
}

/** 📂 打开：在系统文件管理器中定位并选中产物（「打开」按钮） */
async function reveal(a: Artifact) {
  const root = a.root ?? project.root;
  if (!root) return;
  playMagicSfx();
  try {
    await api.revealArtifact(root, a.path);
  } catch (e) {
    // 定位失败也给孩子看得见的反馈（多数情况是产物被挪走/已删）
    toast.push("没找到这个游戏的位置，请家长看看～", 3000);
    console.warn("打开产物位置失败", errMsg(e));
  }
}

/** 🗑 删除：删掉 dist/ 下的产物并刷新列表（「删除」按钮） */
const deleting = ref("");
async function remove(a: Artifact) {
  const root = a.root ?? project.root;
  if (!root || deleting.value) return;
  playMagicSfx();
  deleting.value = a.path;
  try {
    await api.deleteArtifact(root, a.path);
    toast.push("已删除这个游戏～", 2500);
    void refreshArtifacts();
  } catch (e) {
    toast.push("删除没成功，请再试一次～", 3000);
    console.warn("删除产物失败", errMsg(e));
  } finally {
    deleting.value = "";
  }
}

function fmtSize(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.round(bytes / 1024)} KB`;
}
</script>

<template>
  <div class="kid-home" :style="kidStyle">
    <!-- 🎨 魔法换色：全屏闪光层（挥棒瞬间罩一层新色渐变后淡出） -->
    <div ref="magicRef" class="magic-flash" aria-hidden="true"></div>

    <div class="hero">
      <!-- 🛠 右上角：🎁 Token 福利直达 + 魔法换色调色盘
           （切回专业工作台入口已移至顶栏「👦 儿童」胶囊） -->
      <div class="top-actions">
        <!-- 🎁 一键直达扩展中心【Token 福利】Tab：聚合全网免费额度，每日领取集卡 -->
        <button
          class="welfare-btn"
          title="🎁 Token 福利：聚合全网免费大模型额度，每日领取集卡（白→蓝→金→闪）"
          aria-label="Token 福利"
          @click.stop="playMagicSfx(); emit('open-welfare')"
        >
          🎁
        </button>
        <div class="palette-wrap">
          <button
            class="palette-toggle"
            :class="{ open: paletteOpen }"
            title="🎨 魔法换色"
            aria-label="魔法换色"
            @click.stop="playMagicSfx(); paletteOpen = !paletteOpen"
          >
            🎨
          </button>
          <div v-if="paletteOpen" class="palette-panel" @click.stop>
            <button
              v-for="p in palette"
              :key="p.color"
              class="swatch"
              :title="p.hint ? `${p.name} · ${p.hint}` : p.name"
              :style="{ background: p.color, color: contrastText(p.color) }"
              @click="applyColor(p.color)"
            >
              <span class="swatch-dot" :style="{ background: p.color }"></span>
              <span class="swatch-name">{{ p.name }}</span>
            </button>
            <!-- 家长专属：任意颜色 -->
            <label class="swatch custom" title="选任意颜色">
              <input
                type="color"
                :value="themeColor"
                @input="applyColor(($event.target as HTMLInputElement).value)"
              />
              <span class="swatch-dot rainbow"></span>
              <span class="swatch-name">任意色</span>
            </label>
          </div>
        </div>
      </div>

      <h1 class="hello">你好呀！👋</h1>
      <p class="ask" :class="{ done: agent.phase === 'success' || build.stage === 'done' }">{{ askText }}</p>

      <!-- 🖼️ 相机选图预览：可爱缩略图 + 文件名 + ✕ 移除（点「🚀 变出游戏」才真正发给 AI） -->
      <div v-if="pendingImage" class="photo-preview">
        <img :src="pendingImage.url" class="photo-thumb" alt="已选照片预览" />
        <div class="photo-meta">
          <span class="photo-name">📷 {{ pendingImage.name }}</span>
          <span class="photo-hint">AI 会看看这张照片里有什么，点「🚀 变出游戏」发出去</span>
        </div>
        <button class="photo-remove" title="移除这张照片" @click="clearPhoto">✕</button>
      </div>

      <textarea
        v-model="draft"
        class="big-input"
        rows="3"
        spellcheck="false"
        placeholder="把想法说给我听，比如：我想要一个打地鼠游戏！"
        :disabled="busy || repairing"
        @keydown.enter.exact.prevent="dispatch"
      />

      <div class="big-actions">
        <button
          class="big-btn voice"
          :class="{ recording: listening }"
          :title="speechSupported ? (listening ? '点我停止录音' : '点我开始说话') : '当前环境不支持语音识别，请打字'"
          @click="toggleVoice"
        >
          <span v-if="listening">🔴 录音中…</span>
          <span v-else-if="speechSupported">💬 语音说话</span>
          <span v-else>💬 语音（暂不支持）</span>
        </button>
        <button
          class="big-btn photo"
          :class="{ picked: !!pendingImage }"
          :disabled="shotBusy"
          title="从相册/文件里选一张照片，让 AI 看看里面有什么（选图后先预览再发送）"
          @click="pickPhoto"
        >
          {{ shotBusy ? "⏳ 打开相册…" : pendingImage ? "📸 已选照片" : "📸 选张照片" }}
        </button>
        <!-- 🧩 物品拆解：选图 → 触发 svg_anatomy 技能 → 生成 SVG 解剖图解 -->
        <button
          class="big-btn disasm"
          :class="{ active: disasmMode, picked: !!pendingImage && disasmMode }"
          :disabled="shotBusy || !!pendingImage"
          title="选一张物品照片，让 AI 画出它的内部结构（拆解模式）"
          @click="disasmMode = true; pickPhoto()"
        >
          {{ shotBusy ? "⏳ 打开相册…" : "🧩 物品拆解" }}
        </button>
        <button class="big-btn go" :disabled="!canSend" title="让 AI 把想法变成游戏" @click="dispatch">
          {{ busy ? (sending ? "⏳ 正在准备…" : "⏳ 制作中…") : "🚀 变出游戏" }}
        </button>
        <button
          v-if="showTrial"
          class="big-btn trial"
          :disabled="trialBusy"
          :title="`网页未登录时的体验通道，每天限 ${TRIAL_LIMIT} 次（今日已用 ${trialUsed} 次）`"
          @click="trial"
        >
          {{ trialBusy ? "⏳ 生成中…" : "🎁 体验点我" }}
        </button>
      </div>
      <p v-if="showTrial" class="trial-hint">
        🎁 网页还没登录？点「体验点我」直接用官方通道生成（每天限 {{ TRIAL_LIMIT }} 次，今日已用 {{ trialUsed }} 次）。登录网页版即可免费无限次！
      </p>

      <p v-if="interimText" class="interim-hint">
        🎙️ 听到你说：<em>{{ interimText }}</em>（说完点一下按钮就会自动停下）
      </p>

      <p v-if="speechSupported && !listening && !draft.trim()" class="trial-hint" style="margin-top:10px">
        💡 小提示：可以点"语音说话"，直接对着麦克风说出你的想法哦～
      </p>
    </div>

    <div class="templates">
      <p class="sec-title">不知道做什么？点一个试试！</p>
      <div class="cards">
        <button
          v-for="t in TEMPLATES"
          :key="t.title"
          class="tpl-card"
          :disabled="busy || repairing"
          @click="playMagicSfx(); draft = t.prompt"
        >
          <span class="t-icon">{{ t.icon }}</span>
          <span class="t-title">{{ t.title }}</span>
        </button>
        <!-- ➕ 我的模板：新建自定义模板入口（与打地鼠同一行） -->
        <button
          class="tpl-card tpl-add"
          :disabled="busy || repairing"
          title="保存一个常用游戏模板，下次一键调用"
          @click="playMagicSfx(); addTplOpen = true"
        >
          <span class="t-icon">➕</span>
          <span class="t-title">我的模板</span>
        </button>
        <!-- 🧩 自定义模板：孩子/家长自建，渲染在预设卡后面，支持删除 -->
        <button
          v-for="t in customTemplates"
          :key="t.id"
          class="tpl-card custom"
          :disabled="busy || repairing"
          :title="t.prompt"
          @click="useCustomTemplate(t)"
        >
          <span class="t-icon">{{ t.icon }}</span>
          <span class="t-title">{{ t.title }}</span>
          <span
            class="tpl-del"
            title="删除这个模板"
            aria-label="删除模板"
            @click.stop="playMagicSfx(); removeCustomTemplate(t.id)"
          >
            ×
          </span>
        </button>
      </div>
    </div>

    <!-- 🧩 添加自定义模板弹窗 -->
    <div v-if="addTplOpen" class="tpl-modal" @click.self="addTplOpen = false">
      <div class="tpl-modal-card" role="dialog" aria-modal="true" aria-label="添加我的模板">
        <h3 class="tpl-modal-title">🧩 保存我的模板</h3>
        <label class="tpl-field">
          <span class="tpl-label">模板名字</span>
          <input
            v-model="tplDraft.title"
            class="tpl-input"
            type="text"
            maxlength="20"
            placeholder="比如：恐龙快跑"
            @keydown.enter.prevent="addCustomTemplate"
          />
        </label>
        <label class="tpl-field">
          <span class="tpl-label">想做什么？（提示词）</span>
          <textarea
            v-model="tplDraft.prompt"
            class="tpl-input tpl-textarea"
            rows="4"
            placeholder="把你想做的小游戏用一句话写清楚，存下来以后点卡片就能一键填进去～"
          />
        </label>
        <div class="tpl-modal-actions">
          <button class="tpl-btn ghost" @click="playMagicSfx(); addTplOpen = false">取消</button>
          <button
            class="tpl-btn primary"
            :disabled="!tplDraft.title.trim() || !tplDraft.prompt.trim()"
            @click="addCustomTemplate"
          >
            ✅ 保存并使用
          </button>
        </div>
      </div>
    </div>

    <div v-if="artifacts.length" class="hall">
      <p class="sec-title">🎮 游戏大厅</p>
      <div class="games">
        <div v-for="a in artifacts" :key="a.path" class="game-card">
          <span class="g-icon">🎮</span>
          <span class="g-name" :title="a.path">{{ a.name.replace(/\.exe$/i, "") }}</span>
          <span class="g-size">{{ fmtSize(a.bytes) }}</span>
          <!-- 三按钮：全部纯图标——开始玩(▶)/ 打开文件夹(📂) / 删除(🗑)；点卡片本体不再误触播放 -->
          <div class="g-actions">
            <button
              class="g-btn play"
              title="开始玩"
              aria-label="开始玩"
              :disabled="Boolean(launching)"
              @click.stop="play(a)"
            >
              {{ launching === a.path ? "⏳" : "▶" }}
            </button>
            <button
              class="g-btn open"
              title="打开所在文件夹"
              aria-label="打开所在文件夹"
              :disabled="Boolean(launching)"
              @click.stop="reveal(a)"
            >
              📂
            </button>
            <button
              class="g-btn del"
              title="删除这个游戏"
              aria-label="删除这个游戏"
              :disabled="Boolean(deleting) || launching === a.path"
              @click.stop="remove(a)"
            >
              {{ deleting === a.path ? "⏳" : "🗑" }}
            </button>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* 儿童模式专属配色：主题色驱动（魔法换色），超大圆角，和大人模式的暗色工具风彻底区分 */
.kid-home {
  position: relative;
  height: 100%; overflow-y: auto;
  padding: 28px 32px 40px;
  /* 背景渐变中段随主题色平滑变化（@property 注册变量 → 渐变插值） */
  background: linear-gradient(160deg, #fff7e6 0%, var(--kid-primary-bg) 55%, #eef6ff 100%);
  color: #3a3040;
  transition: background 0.3s ease, color 0.3s ease;
}
/* 占满窗口宽度：孩子模式下内容不再挤在中间一条窄柱里 */
.hero { position: relative; width: 100%; margin: 0 auto; text-align: center; }
.hello { margin: 0; font-size: 34px; font-weight: 800; color: var(--kid-primary-deep); transition: color 0.3s ease; }
.ask { margin: 8px 0 16px; font-size: 19px; font-weight: 600; color: #5a4a6a; }
.ask.done { color: #2fb344; }

.big-input {
  width: 100%; box-sizing: border-box; resize: none;
  padding: 16px 20px; border-radius: 22px;
  border: 3px solid var(--kid-primary-light); background: #ffffff;
  font-size: 17px; line-height: 1.6; color: #3a3a4a;
  box-shadow: 0 4px 18px var(--kid-primary-light);
  transition: border-color 0.3s ease, box-shadow 0.3s ease;
}
.big-input:focus { outline: none; border-color: var(--kid-primary); box-shadow: 0 4px 22px var(--kid-primary-light); }
.big-input:disabled { opacity: 0.6; }
.big-input::placeholder { color: #b9a8c9; }

/* 按钮均分整行宽度，和输入框对齐撑满窗口 */
.big-actions { display: flex; gap: 14px; margin-top: 18px; flex-wrap: wrap; }
.big-btn {
  flex: 1 1 0; min-width: 140px;
  display: inline-flex; align-items: center; justify-content: center;
  padding: 14px 26px; border-radius: 999px; border: none; cursor: pointer;
  font-size: 17px; font-weight: 700; color: #fff;
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.12);
  transition: transform 0.12s ease;
}
.big-btn:hover:not(:disabled) { transform: scale(1.06); }
.big-btn:disabled { opacity: 0.55; cursor: not-allowed; }
.big-btn.voice { background: linear-gradient(135deg, #4dabff, #3b8beb); }
.big-btn.voice.recording {
  background: linear-gradient(135deg, #ff6b6b, #e03131);
  animation: pulse-rec 1.2s ease-in-out infinite;
}
@keyframes pulse-rec {
  0%, 100% { box-shadow: 0 4px 12px rgba(224, 49, 49, 0.45); transform: scale(1); }
  50%      { box-shadow: 0 4px 22px rgba(224, 49, 49, 0.85); transform: scale(1.04); }
}
.big-btn.photo { background: linear-gradient(135deg, #ffa94d, #ff8c42); font-size: 19px; }
.big-btn.photo.picked { background: linear-gradient(135deg, #ffd43b, #ffa94d); }
/* 🧩 物品拆解按钮：青蓝紫渐变，与拍照/主 CTA 区分 */
.big-btn.disasm {
  background: linear-gradient(135deg, #51cf66, #37b24d);
  font-size: 17px;
}
.big-btn.disasm.active {
  background: linear-gradient(135deg, #94d82d, #5c940d);
  box-shadow: 0 4px 16px rgba(82, 196, 26, 0.5);
  animation: pulse-disasm 1.6s ease-in-out infinite;
}
.big-btn.disasm.picked { background: linear-gradient(135deg, #ffd43b, #ffa94d); }
@keyframes pulse-disasm {
  0%, 100% { box-shadow: 0 4px 16px rgba(82, 196, 26, 0.5); }
  50%      { box-shadow: 0 4px 24px rgba(82, 196, 26, 0.85); }
}
/* 主 CTA 用主题色 + 自动对比文字（视觉防呆） */
.big-btn.go {
  background: var(--kid-primary); color: var(--kid-on-primary);
  border: 2px solid rgba(0, 0, 0, 0.08);
  font-size: 19px; padding: 14px 34px;
  transition: background 0.3s ease, color 0.3s ease;
}

/* —— 🖼️ 相机选图预览：圆角缩略图 + 文件名 + ✕ 移除，位于输入框上方 —— */
.photo-preview {
  display: flex; align-items: center; gap: 12px;
  margin: 0 0 12px; padding: 10px 14px;
  border-radius: 18px; background: #fff;
  border: 3px dashed var(--kid-primary-light);
  box-shadow: 0 3px 14px var(--kid-primary-light);
  animation: photo-in 0.28s ease;
}
@keyframes photo-in {
  from { opacity: 0; transform: translateY(-6px) scale(0.97); }
  to   { opacity: 1; transform: translateY(0) scale(1); }
}
.photo-thumb {
  width: 64px; height: 64px; border-radius: 14px;
  object-fit: cover; border: 2px solid var(--kid-primary-light);
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.1);
}
.photo-meta { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.photo-name {
  font-size: 14px; font-weight: 700; color: #3a3a4a;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.photo-hint { font-size: 12.5px; color: #8a7a9a; }
.photo-remove {
  flex: 0 0 auto; width: 34px; height: 34px; border-radius: 50%;
  border: none; cursor: pointer; background: #ffe3e3; color: #e03131;
  font-size: 16px; font-weight: 700; line-height: 1;
  transition: transform 0.12s ease, background 0.15s ease;
}
.photo-remove:hover { transform: scale(1.12); background: #ffc9c9; }
.big-btn.trial { background: linear-gradient(135deg, #b197fc, #845ef7); }
.trial-hint {
  margin: 12px auto 0; max-width: 520px;
  font-size: 13px; color: #7048a8; line-height: 1.7;
}

.interim-hint {
  margin: 12px auto 0; max-width: 520px;
  padding: 10px 16px; border-radius: 14px;
  background: linear-gradient(135deg, #d0ebff, #a5d8ff);
  border: 2px solid #74c0fc;
  font-size: 14px; color: #1864ab; line-height: 1.6;
  text-align: center;
}
.interim-hint em {
  font-style: normal; font-weight: 700;
  color: #0c3c78; text-decoration: underline;
}

.sec-title { font-size: 16px; font-weight: 700; color: #8a6d9d; margin: 0 0 10px; }
.templates { width: 100%; margin: 18px auto 0; }
.cards {
  display: grid; grid-template-columns: repeat(5, 1fr); gap: 10px;
}
/* 预置模板一行 5 个、布满内容区宽度（正常大小，不缩、不居中限宽）；
   「➕ 我的模板」（新建预置）紧跟在预置之后、始终在自定义模板前面，
   自定义模板自然换行到下一行起。 */
.tpl-card {
  display: flex; flex-direction: column; align-items: center; gap: 4px;
  padding: 12px 8px; border-radius: 16px; cursor: pointer;
  border: 3px solid var(--kid-primary-light); background: #ffffff;
  box-shadow: 0 3px 10px var(--kid-primary-light);
  transition: transform 0.12s ease, border-color 0.3s ease, box-shadow 0.3s ease;
}
.tpl-card:hover:not(:disabled) { transform: translateY(-3px); border-color: var(--kid-primary); }
.tpl-card:disabled { opacity: 0.55; cursor: not-allowed; }
.t-icon { font-size: 26px; line-height: 1.2; }
.t-title { font-size: 13.5px; font-weight: 700; color: #5a4a6a; }

/* —— 🧩 自定义模板卡片 —— */
.tpl-card.custom { position: relative; }
/* 删除按钮：默认淡出，悬停卡片时浮现，右上角小圆点 */
.tpl-del {
  position: absolute; top: 6px; right: 6px;
  width: 22px; height: 22px; border-radius: 50%;
  display: flex; align-items: center; justify-content: center;
  font-size: 15px; font-weight: 800; line-height: 1;
  color: #fff; background: #ff8787; cursor: pointer;
  opacity: 0; transition: opacity 0.15s ease, transform 0.15s ease;
  user-select: none;
}
.tpl-card.custom:hover .tpl-del { opacity: 1; }
.tpl-del:hover { transform: scale(1.15); background: #e8590c; }
.tpl-del:active { transform: scale(0.95); }

/* ➕ 我的模板：虚线入口，弱化但醒目 */
.tpl-card.tpl-add {
  border: 3px dashed var(--kid-primary);
  background: var(--kid-primary-bg);
  box-shadow: none;
}
.tpl-card.tpl-add:hover:not(:disabled) {
  border-color: var(--kid-primary-deep);
  background: #ffffff;
}
.tpl-card.tpl-add .t-title { color: var(--kid-primary-deep); }

/* —— 🧩 添加自定义模板弹窗 —— */
.tpl-modal {
  position: fixed; inset: 0; z-index: 200;
  display: flex; align-items: center; justify-content: center;
  background: rgba(58, 48, 64, 0.45);
  padding: 20px;
  animation: modal-fade 0.18s ease-out;
}
@keyframes modal-fade { from { opacity: 0; } to { opacity: 1; } }
.tpl-modal-card {
  width: min(460px, 100%);
  padding: 22px 24px 20px; border-radius: 24px;
  background: #ffffff; border: 3px solid var(--kid-primary-light);
  box-shadow: 0 18px 50px rgba(0, 0, 0, 0.22);
  animation: modal-pop 0.2s ease-out;
  box-sizing: border-box;
}
@keyframes modal-pop {
  from { opacity: 0; transform: translateY(10px) scale(0.96); }
  to { opacity: 1; transform: none; }
}
.tpl-modal-title { margin: 0 0 16px; font-size: 20px; font-weight: 800; color: var(--kid-primary-deep); }
.tpl-field { display: block; margin-bottom: 14px; }
.tpl-label {
  display: block; margin-bottom: 6px;
  font-size: 13px; font-weight: 700; color: #5a4a6a;
}
.tpl-input {
  width: 100%; box-sizing: border-box;
  padding: 11px 14px; border-radius: 14px;
  border: 2px solid var(--kid-primary-light); background: #fffdf7;
  font-size: 15px; color: #3a3a4a;
  transition: border-color 0.2s ease, box-shadow 0.2s ease;
}
.tpl-input:focus { outline: none; border-color: var(--kid-primary); box-shadow: 0 0 0 3px var(--kid-primary-light); }
.tpl-textarea { resize: none; line-height: 1.5; }
.tpl-modal-actions { display: flex; gap: 12px; justify-content: flex-end; margin-top: 6px; }
.tpl-btn {
  padding: 11px 22px; border-radius: 999px; cursor: pointer;
  font-size: 15px; font-weight: 800; border: 2px solid transparent;
  transition: transform 0.12s ease, opacity 0.2s ease;
}
.tpl-btn:hover:not(:disabled) { transform: scale(1.05); }
.tpl-btn:disabled { opacity: 0.5; cursor: not-allowed; }
.tpl-btn.ghost { background: #f1edf7; color: #5a4a6a; border-color: #e2d8ec; }
.tpl-btn.primary {
  background: var(--kid-primary); color: var(--kid-on-primary);
  border-color: rgba(0, 0, 0, 0.08);
}

.hall { width: 100%; margin: 20px auto 0; }
/* —— 产物卡片：缩小到约四分之一大小（紧凑小卡），卡片/按钮同步变小防「爆」 —— */
.games { display: grid; grid-template-columns: repeat(auto-fill, minmax(110px, 1fr)); gap: 10px; }
.game-card {
  display: flex; flex-direction: column; align-items: center; gap: 4px;
  padding: 8px 6px; border-radius: 12px; cursor: pointer;
  background: #ffffff; border: 2px solid var(--kid-primary-light);
  box-shadow: 0 2px 8px var(--kid-primary-light);
  transition: transform 0.12s ease, border-color 0.3s ease, box-shadow 0.3s ease;
}
.game-card:hover { transform: translateY(-2px); border-color: var(--kid-primary); }
.g-icon { font-size: 18px; }
/* 名字完整显示：不截断、不省略，长名字自动换行 */
.g-name {
  font-size: 11px; font-weight: 700; color: #3a4a6a;
  max-width: 100%; text-align: center; line-height: 1.35; word-break: break-all;
}
.g-size { font-size: 9px; color: #9aa8bd; }
/* —— 三按钮：开始玩（主 CTA）+ 打开文件夹 + 删除 —— */
.g-actions { display: flex; align-items: center; gap: 4px; margin-top: 4px; }
.g-btn {
  display: inline-flex; align-items: center; justify-content: center;
  border: 1.5px solid rgba(0, 0, 0, 0.08); cursor: pointer; line-height: 1;
  border-radius: 999px; font-weight: 800;
  transition: transform 0.12s ease, background 0.3s ease, color 0.3s ease, opacity 0.2s ease;
}
.g-btn:disabled { opacity: 0.6; cursor: not-allowed; }
.g-btn:not(:disabled):hover { transform: scale(1.08); }
/* 开始玩：主按钮（纯图标，主题色圆钮区分），其余两个是浅底图标钮 */
.g-btn.play {
  width: 24px; height: 24px; font-size: 12px;
  color: var(--kid-on-primary); background: var(--kid-primary);
  box-shadow: 0 2px 6px var(--kid-primary-light);
}
/* 打开 / 删除：小圆钮，次要图标 */
.g-btn.open, .g-btn.del {
  width: 24px; height: 24px; font-size: 12px; background: #f3eef7;
}
.g-btn.open { color: #4dabf5; }
.g-btn.open:not(:disabled):hover { background: #e2f1ff; }
.g-btn.del { color: #e8590c; }
.g-btn.del:not(:disabled):hover { background: #ffe8dd; }

/* —— 右上角操作区：魔法换色（切回专业入口在顶栏「👦 儿童」胶囊） —— */
.top-actions { position: absolute; right: 0; top: 0; z-index: 5; display: flex; align-items: flex-start; gap: 10px; }

.palette-wrap { position: relative; }

/* 🎁 Token 福利直达按钮：金橙渐变，与主题色按钮区分开（一眼能找到、不抢调色盘风头） */
.welfare-btn {
  width: 46px; height: 46px; border-radius: 50%;
  border: 2px solid rgba(0, 0, 0, 0.08);
  background: linear-gradient(135deg, #FFE08A 0%, #FFB26B 100%);
  color: #7A4B00; font-size: 22px; line-height: 1; cursor: pointer;
  box-shadow: 0 4px 14px rgba(255, 178, 107, 0.45);
  transition: transform 0.15s ease, box-shadow 0.2s ease;
}
.welfare-btn:hover { transform: scale(1.12) rotate(-8deg); box-shadow: 0 6px 20px rgba(255, 178, 107, 0.6); }
.welfare-btn:active { transform: scale(0.96); }
.palette-toggle {
  width: 46px; height: 46px; border-radius: 50%; border: 2px solid rgba(0, 0, 0, 0.08);
  background: var(--kid-primary); color: var(--kid-on-primary);
  font-size: 22px; cursor: pointer; line-height: 1;
  box-shadow: 0 4px 14px var(--kid-primary-light);
  transition: transform 0.15s ease, background 0.3s ease, color 0.3s ease;
}
.palette-toggle:hover { transform: scale(1.12) rotate(8deg); }
.palette-toggle.open { transform: scale(1.08); }

.palette-panel {
  position: absolute; right: 0; top: 54px;
  display: flex; flex-wrap: wrap; gap: 10px;
  padding: 14px; border-radius: 18px;
  background: #ffffff; border: 2px solid var(--kid-primary-light);
  box-shadow: 0 10px 30px rgba(0, 0, 0, 0.16);
  max-width: 360px;
  max-height: 288px; overflow-y: auto;
  animation: palette-pop 0.18s ease-out;
}
@keyframes palette-pop {
  from { opacity: 0; transform: translateY(-6px) scale(0.96); }
  to { opacity: 1; transform: none; }
}
.swatch {
  display: flex; flex-direction: column; align-items: center; gap: 6px;
  width: 56px; padding: 8px 4px 6px; border-radius: 14px; cursor: pointer;
  border: none; background: transparent; position: relative;
  transition: transform 0.12s ease;
}
.swatch:hover { transform: translateY(-3px) scale(1.06); }
.swatch-dot {
  width: 30px; height: 30px; border-radius: 50%;
  border: 2px solid rgba(0, 0, 0, 0.12);
  box-shadow: inset 0 0 0 2px rgba(255, 255, 255, 0.4);
}
.swatch-dot.rainbow {
  background: conic-gradient(#ff6b6b, #ffd43b, #69db7c, #4dabf7, #b197fc, #ff6b6b);
}
.swatch-name { font-size: 11px; font-weight: 700; color: #5a4a6a; }
.swatch.custom { width: 56px; }
.swatch.custom input[type="color"] {
  position: absolute; inset: 0; opacity: 0; cursor: pointer; width: 100%; height: 100%;
}

/* —— 🎨 魔法换色：全屏闪光层（挥棒瞬间罩一层新色渐变后淡出） —— */
.magic-flash {
  position: fixed; inset: 0; z-index: 9999; pointer-events: none;
  opacity: 0; transform: scale(0.92);
}
.magic-flash.magic-on { animation: magic-burst 0.6s ease-out; }
@keyframes magic-burst {
  0% { opacity: 0.9; transform: scale(0.92); }
  100% { opacity: 0; transform: scale(1.18); }
}

@media (max-width: 720px) {
  .cards { grid-template-columns: repeat(2, 1fr); }
  .palette-panel { max-width: 260px; right: -6px; }
}
</style>

<style>
/* 🎨 魔法换色：注册 CSS 变量为 <color>，让渐变/边框/阴影随主题平滑插值。
   必须放在非 scoped 块（@property 是全局注册，无选择器可作用域化）。 */
@property --kid-primary { syntax: "<color>"; inherits: true; initial-value: #FFB6C1; }
@property --kid-primary-light { syntax: "<color>"; inherits: true; initial-value: #FFB6C133; }
@property --kid-primary-bg { syntax: "<color>"; inherits: true; initial-value: #FFDEE3; }
@property --kid-primary-deep { syntax: "<color>"; inherits: true; initial-value: #A6767D; }
@property --kid-on-primary { syntax: "<color>"; inherits: true; initial-value: #3A3040; }
</style>
