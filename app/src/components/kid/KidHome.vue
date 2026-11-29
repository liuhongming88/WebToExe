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
import LineIcon from "../common/LineIcon.vue";
import KidMathSticks from "./KidMathSticks.vue";
import KidItem3D from "./KidItem3D.vue";
import {
  contrastText,
  KID_PALETTE,
  KID_STEPS,
  kidCompoundNotice,
  kidProgressStep,
  shade,
  softBg,
  useKidmodeStore,
  withAlpha,
} from "../../stores/kidmode";
import { useProjectStore } from "../../stores/project";
import { useToastStore } from "../../stores/toast";
import { useWebchatStore } from "../../stores/webchat";
import { voice } from "../../utils/voiceKernel";

const agent = useAgentStore();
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
// 🎁 Token 福利是大人功能：儿童界面不再放直达按钮（入口在专业 / 开发者模式的扩展中心）。
// emit 保留声明，父组件的监听不会变成落在根节点上的未知属性。
void emit;
/** 复合任务告知：常驻在输入框下面，孩子和家长都看得到为什么没开工 */
const noticeText = ref("");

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
  // 🔊 音效关着就一声不响（教室 / 夜里）
  if (!kid.sound) return;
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

// —— 💬 语音（L7 统一语音内核，Tauri/WebView2 原生支持）——
// 原为独立 SpeechRecognition 实例；现收敛为全局单例 `voice`（见 utils/voiceKernel.ts）。
const speechSupported = computed(() => voice.listenSupported);
const listening = ref(false);
const interimText = ref(""); // 实时识别中看到的中间结果
/** 开始录音时的草稿基线：语音增量拼在其后，避免 interim 累积重复 */
let draftBase = "";

/** 点一下开始/停止录音：直接用语音内核，结果填入输入框 */
function toggleVoice() {
  playMagicSfx();
  if (!speechSupported.value) {
    toast.push("这个系统暂时不支持语音识别，请打字告诉我吧～", 3500);
    return;
  }
  if (listening.value) {
    voice.stop();
    listening.value = false;
    return;
  }
  interimText.value = "";
  draftBase = draft.value.trim();
  const ok = voice.listen({
    lang: "zh-CN",
    continuous: true,
    interimResults: true,
    onInterim: (t) => (interimText.value = t),
    onFinal: (text) => {
      draft.value = (draftBase + text).trim();
      interimText.value = "";
    },
    onStateChange: (v) => (listening.value = v),
    onError: (_msg, code) => {
      console.warn("语音识别错误", code);
      listening.value = false;
      interimText.value = "";
      // 连续听模式下自然停顿（no-speech）/主动停（aborted）不打扰，其余才提示。
      if (code === "no-speech" || code === "aborted") return;
      toast.push("语音识别出了点小问题，请直接打字试试～", 3000);
    },
  });
  if (!ok) toast.push("语音功能没准备好，请再试一次～");
}

// —— 📸 多模态相机（V8.2 阶段一）：选图 → 缩略图预览 → 连同文字一起发给 AI ——
// 待发送的本地图片（选图后先预览，不立即发送；点「🚀 变出游戏」才真正进图像链路）
const pendingImage = ref<{ path: string; name: string; url: string } | null>(null);
/** 拆解模式标记：点 🧩 物品拆解 按钮后为 true，选图时用解剖 prompt */
const disasmMode = ref(false);
/** 错题讲解 · 小棒动态图解（儿童面板技能按钮，位于「物品拆解」左边） */
const sticksOpen = ref(false);
/** 内置游戏（数学王国大冒险）：产物在用户数据区自动生成，代码目录不放游戏文件 */
const builtinBusy = ref(false);
/** 内置游戏内嵌弹窗：读 HTML 文本 → iframe srcdoc（避免 file:// 跨域/CSP 限制） */
const builtinGameOpen = ref(false);
const builtinGameHtml = ref("");

async function openBuiltinGame() {
  if (builtinBusy.value) return;
  builtinBusy.value = true;
  try {
    const path = await api.kidGamePath();
    // 读文件文本内容，内嵌到儿童界面里全屏玩（不跳出系统浏览器）
    const p = await api.previewLocalFile(path);
    if (p.kind !== "text" || !p.text) {
      // 读取失败兜底：退回系统默认打开（至少能玩）
      await api.openLocalPath(path);
      return;
    }
    builtinGameHtml.value = p.text;
    builtinGameOpen.value = true;
  } catch (e) {
    toast.push("游戏还没准备好，请稍后再试～", 3000);
    console.warn("openBuiltinGame failed", errMsg(e));
  } finally {
    builtinBusy.value = false;
  }
}

async function revealGamesDir() {
  try {
    const dir = await api.kidGamesDir();
    await api.revealLocalPath(dir);
  } catch (e) {
    toast.push("暂时打不开游戏目录，请稍后再试～", 3000);
    console.warn("revealGamesDir failed", errMsg(e));
  }
}
/** 选图后预设的提问文案（孩子点相机后，AI 会这样问照片里的内容） */
const PHOTO_PROMPT = "问问 AI，这里面装了什么呀？";
/** 拆解模式专用 prompt：直连识图模型，讲清内部零件 + 出一张 SVG 图解 */
const DISASM_PROMPT =
  "帮我画这个物品的内部解剖图解：外壳半透明，内部零件每个都用中文标签+引线标注名称和作用，" +
  "马卡龙果冻风大圆角高对比配色。";

/** 🧩 拆解结果：{ text: 文字说明, svg: 图解（可空）, item: 物品类别, img: 原图预览 } */
const disasmResult = ref<{ text: string; svg: string; img: string; item: string } | null>(null);
/** 拆解进行中（按钮置灰 + 页面提示，避免孩子以为没反应反复点） */
const disasmBusy = ref(false);

/** 从模型回复里提取物品类别标签：【物品】名称 */
function pickItemName(text: string): string {
  const m = text.match(/【物品】\s*([^\s\n】]{1,8})/);
  return m ? m[1].trim() : "";
}

/** 物品是否命中内置 3D 模型库（闹钟 / 车 / 机器人），命中才渲染 3D 构建图 */
function matchItem3D(item: string): boolean {
  const n = item.replace(/\s/g, "");
  return /闹钟|钟|表/.test(n) || /车|汽车|小车|玩具车|卡车/.test(n) || /机器人|机人|机甲|机器/.test(n);
}

/** 清掉脚本/外链/事件属性，防注入 */
function sanitizeSvg(svg: string): string {
  return svg
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<foreignObject[\s\S]*?<\/foreignObject>/gi, "")
    .replace(/\son\w+\s*=\s*("[^"]*"|'[^']*')/gi, "");
}

/** 从模型回复里抽出第一段 SVG（并清掉脚本/外链，防注入）。
 *  模型常被截断导致没有 </svg>：此时取到最后一个完整 '>' 截掉半截标签，补 </svg> 自闭合，
 *  保证"半张图"也能渲染成画面，而不是把源码当文字甩给孩子。 */
function pickSvg(text: string): string {
  const complete = text.match(/<svg[\s\S]*?<\/svg>/i);
  if (complete) return sanitizeSvg(complete[0]);
  const partial = text.match(/<svg\b[\s\S]*$/i);
  if (!partial) return "";
  const cut = partial[0].lastIndexOf(">");
  if (cut < 0) return "";
  return sanitizeSvg(partial[0].slice(0, cut + 1) + "</svg>");
}

/** 正文去掉 SVG 源码（含被截断的半截 SVG），只留给孩子看的说明文字 */
function stripSvg(text: string): string {
  return text
    .replace(/<svg[\s\S]*?<\/svg>/gi, "")
    .replace(/<svg\b[\s\S]*$/gi, "")
    .trim();
}

/** 🧩 识图主流程：本地照片 → 直连识图模型（API 通道，不进网页 AI） */
async function startVision(
  img: { path: string; url: string; name: string },
  prompt: string,
) {
  if (disasmBusy.value) return;
  disasmBusy.value = true;
  toast.push("🔧 马上开始拆解，请稍后…", 3600);
  disasmResult.value = { text: "正在拆开看看…", svg: "", img: img.url, item: "" };
  try {
    const raw = await api.kidDisassemble(img.path, prompt);
    const svg = pickSvg(raw);
    const item = pickItemName(raw);
    // 去掉正文里的 SVG 源码与物品类别标签，只留给孩子看的说明文字
    const text = raw
      .replace(/<svg[\s\S]*?<\/svg>/gi, "")
      .replace(/【物品】\s*[^\s\n】]{1,8}/, "")
      .trim();
    disasmResult.value = {
      text: text || "拆好啦！看看下面的图解～",
      svg,
      img: img.url,
      item,
    };
    toast.push(svg ? "✅ 拆开啦！看看里面的零件～" : "✅ 拆开啦！下面的说明看清楚哦～", 3200);
  } catch (e) {
    const msg = errMsg(e);
    disasmResult.value = null;
    toast.push(`😕 这次没拆开：${msg}`, 6000);
    console.warn("kidDisassemble failed", msg);
  } finally {
    disasmBusy.value = false;
  }
}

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
    // 🧩 拆解模式：选完立刻开拆（不等「变出游戏」，也不进网页）
    if (disasmMode.value) {
      draft.value = "";
      disasmMode.value = false;
      shotBusy.value = false;
      await startVision({ path, url, name }, DISASM_PROMPT);
      return;
    }
    // 普通模式：预设 Prompt 问「里面装了什么」，等孩子点发送
    draft.value = PHOTO_PROMPT;
    toast.push("照片选好啦！看看预览对不对，点「🚀 变出游戏」发给 AI～", 3200);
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
  // 输入框里的点子每 4 秒换一句
  ideaTimer = window.setInterval(() => (ideaIdx.value += 1), 4000);
});
onBeforeUnmount(() => {
  document.removeEventListener("click", onDocClick);
  window.clearInterval(ideaTimer);
  clearTimers();
  voice.stop(); // 离开儿童面板时停止收音（统一内核，避免残留监听）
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
  // 体验通道：儿童模式最终兜底 = 网页 AI（免费网页版，无需 API 配置）。
  // 不再被「设置页 API 兜底开关」挡死：网页 AI 是免费无限次的兜底通道。
  trialBusy.value = true;
  try {
    const ok = await agent.finalFallback(draft.value.trim(), "🎁 官方体验通道");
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
  // —— 🎮 游戏类型卡片：对应技能正文「游戏类型模板库」，点一下直接填类型 prompt ——
  {
    icon: "🦘",
    title: "跳跳乐",
    prompt:
      "做一个跳跳乐闯关小游戏：用左右按钮和跳跃按钮控制小角色，跳过坑洞、收集星星金币，" +
      "踩到敌人或掉坑就重来，跑到终点旗帜就过关。要马卡龙果冻风、大按钮、能触屏点。",
  },
  {
    icon: "🃏",
    title: "记忆翻牌",
    prompt:
      "做一个记忆翻牌配对游戏：4×4 张背面朝上的牌，点开两张，一样的水果动物就消除加分，" +
      "不一样就翻回去，全部配对成功就赢。马卡龙果冻风、大按钮。",
  },
  {
    icon: "🧩",
    title: "消消乐",
    prompt:
      "做一个三消消消乐小游戏：网格棋盘里点两个相邻图案交换，三个一排就消除加分，" +
      "上方掉下新图案补位，连消连击分数更高。马卡龙果冻风、大按钮。",
  },
  {
    icon: "🎈",
    title: "接物收集",
    prompt:
      "做一个接物收集小游戏：屏幕顶部掉下水果和星星，我移动小篮子接住，接对加分、接错不扣命，" +
      "分数越高掉得越快。马卡龙果冻风、大按钮。",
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

// —— 🗑 删除确认：孩子手滑一下，不能让做好的游戏 / 存的模板说没就没 ——
const confirmDel = ref<{ kind: "game"; artifact: Artifact } | { kind: "tpl"; id: string } | null>(
  null,
);
function askRemoveGame(a: Artifact) {
  playMagicSfx();
  confirmDel.value = { kind: "game", artifact: a };
}
function askRemoveTemplate(id: string) {
  playMagicSfx();
  confirmDel.value = { kind: "tpl", id };
}
async function confirmDelete() {
  const c = confirmDel.value;
  if (!c || deleting.value) return;
  try {
    if (c.kind === "game") await remove(c.artifact);
    else removeCustomTemplate(c.id);
  } finally {
    confirmDel.value = null;
  }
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
 *  纯文字则走主循环：API 通道优先 → 三模式最终兜底（儿童=网页 AI）接管。 */
async function dispatch() {
  if (!canSend.value) return;
  // 复合任务闸门：一句话里好几件事 / 要分析、写报告、改项目 → 儿童模式只告知，不执行
  const notice = kidCompoundNotice(draft.value);
  if (notice) {
    failed.value = false;
    noticeText.value = notice;
    toast.push("这是复合任务，儿童模式做不了哦～", 5000);
    return;
  }
  noticeText.value = "";
  playMagicSfx();
  // 游戏要有个家：没有目录时平台自动建一个，不再弹系统对话框
  if (!project.root) {
    const ok = await project.ensureAuto(draft.value.trim());
    if (!ok) {
      toast.push("项目目录创建失败，请家长点左侧「切换项目」手动选一下哦~");
      return;
    }
  }
  const text = draft.value.trim();
  lastTry.value = text;
  failed.value = false;
  sending.value = true;
  try {
    // 🖼️ 有照片：直接用识图 API 看（不再注入网页 AI —— 网页那边在跑代码任务，会串台）
    if (pendingImage.value) {
      const img = pendingImage.value;
      pendingImage.value = null;
      draft.value = "";
      await startVision(img, text || PHOTO_PROMPT);
      return;
    }
    // 👦 儿童模式主通道走 API：主通道轮询环（自有 API 优先）→ 全部不通才落内置免费池。
    const ok = await agent.fallbackToApi(text, "儿童模式：API 通道直出游戏", {
      force: true,
      language: "html",
    });
    if (ok) {
      draft.value = "";
      return;
    }
    // 🌐 三模式最终兜底（2026-11-28 刘总口径：儿童/专业必须网页 AI 兜底，不许"没结果"）：
    // API 全通道失败 → 转总控最终兜底 → 网页 AI 出码 → RPA 抓取 → 本地编译，全程进度条可见。
    // 网页也没登录/不可用时才如实告知失败，绝不静默吞掉。
    toast.push("API 通道没做出来，正在请网页 AI 帮忙变出来…", 4200);
    const webOk = await agent.finalFallback(text, "儿童模式：网页 AI 最终兜底", {
      force: true,
      language: "html",
    });
    if (webOk) {
      draft.value = "";
      return;
    }
    // 两条通道都没做成：明确告诉孩子/家长，并给「再试一次」
    failed.value = true;
    toast.push(
      "这次没做出来：API 和网页 AI 都试过了。点「再试一次」，或让家长登录网页版 / 到设置里换一条能写代码的模型～",
      6000,
    );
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

/** 🗑 删除：删掉 dist/ 下的产物并刷新列表（先过删除确认，见 confirmDel） */
const deleting = ref("");
async function remove(a: Artifact) {
  const root = a.root ?? project.root;
  if (!root || deleting.value) return;
  playMagicSfx();
  deleting.value = a.path;
  try {
    await api.deleteArtifact(root, a.path);
    toast.push("和它说再见啦～", 2500);
    void refreshArtifacts();
  } catch (e) {
    toast.push("没删掉，再试一次吧～", 3000);
    console.warn("删除产物失败", errMsg(e));
  } finally {
    deleting.value = "";
  }
}

// —— 🕐 制作进度：四步条只跟真实阶段走，不编百分比 ——
const stepNow = computed(() =>
  kidProgressStep({ phase: agent.phase, routing: agent.routing, extracting: agent.extracting, stage: build.stage }),
);
/** 正在制作（从点下按钮到做好之间） */
const making = computed(() => sending.value || (stepNow.value > 0 && stepNow.value < 4));
const showProgress = computed(() => making.value || celebrate.value);
/** 做好后的庆祝：彩纸 + 自动滚到游戏大厅 + 新游戏挂「NEW」 */
const celebrate = ref(false);
const confetti = ref(false);
const hallRef = ref<HTMLElement | null>(null);
const newGamePath = ref("");
let celebrateTimer: number | undefined;
let confettiTimer: number | undefined;
function clearTimers() {
  window.clearTimeout(celebrateTimer);
  window.clearTimeout(confettiTimer);
}
async function onMade() {
  celebrate.value = true;
  confetti.value = true;
  clearTimers();
  confettiTimer = window.setTimeout(() => (confetti.value = false), 2400);
  celebrateTimer = window.setTimeout(() => {
    celebrate.value = false;
    newGamePath.value = "";
  }, 12_000);
  // 先把大厅刷新到最新，再给排第一的新游戏挂「NEW」
  await refreshArtifacts();
  newGamePath.value = artifacts.value[0]?.path ?? "";
  hallRef.value?.scrollIntoView({ behavior: "smooth", block: "start" });
}
watch(stepNow, (now, prev) => {
  if (now === 4 && prev < 4) {
    failed.value = false;
    onMade();
  }
});

// —— 😕 没做出来：一句话 + 一个「再试一次」，不露报错 ——
const failed = ref(false);
const lastTry = ref("");
function retry() {
  if (!lastTry.value.trim() || busy.value || repairing.value) return;
  draft.value = lastTry.value;
  void dispatch();
}

// —— 💡 输入框里轮播的点子（代替原来两段大人看的说明）——
const IDEAS = [
  "我想要一个打地鼠游戏！",
  "做一个小猫接星星的游戏！",
  "帮我做一个会动的电子宠物！",
  "说句话也行哦，点下面的麦克风～",
];
const ideaIdx = ref(0);
let ideaTimer: number | undefined;
const placeholderText = computed(() => IDEAS[ideaIdx.value % IDEAS.length]);

</script>

<template>
  <div class="kid-home" :style="kidStyle">
    <!-- 🎨 魔法换色：全屏闪光层（挥棒瞬间罩一层新色渐变后淡出） -->
    <div ref="magicRef" class="magic-flash" aria-hidden="true"></div>

    <!-- 🧩 拆解结果：左边原图，右边图解 + 说明（走识图 API，页面内出结果，不进网页） -->
    <div v-if="disasmResult" class="disasm-mask" @click.self="disasmResult = null">
      <div class="disasm-card" role="dialog" aria-label="物品拆解结果">
        <div class="disasm-head">
          <span class="disasm-title">{{ disasmBusy ? "⏳ 正在拆开看看…" : "🧩 拆开啦！" }}</span>
          <button class="disasm-close" title="关掉" @click="disasmResult = null">
            <LineIcon name="close" :size="16" />
          </button>
        </div>
        <div class="disasm-body">
          <div class="disasm-photo">
            <img :src="disasmResult.img" alt="你选的物品" />
          </div>
          <div class="disasm-info">
            <div v-if="disasmBusy" class="disasm-loading">马上开始拆解，请稍后…</div>
            <KidItem3D
              v-else-if="disasmResult.item && matchItem3D(disasmResult.item)"
              :item-name="disasmResult.item"
              class="disasm-3d"
            />
            <div v-else-if="disasmResult.svg" class="disasm-svg" v-html="disasmResult.svg"></div>
            <p v-if="disasmResult.text" class="disasm-text">{{ disasmResult.text }}</p>
          </div>
        </div>
      </div>
    </div>

    <div class="hero">
      <!-- 右上角：🔊 音效开关 + 🎨 魔法换色。🎁 Token 福利是大人功能，已移出儿童界面 -->
      <div class="top-actions">
        <button
          class="sound-toggle"
          :title="kid.sound ? '点我把音效关掉' : '点我把音效打开'"
          :aria-label="kid.sound ? '关闭音效' : '打开音效'"
          :aria-pressed="kid.sound"
          @click.stop="kid.setSound(!kid.sound)"
        >
          <LineIcon :name="kid.sound ? 'volume' : 'volume-off'" :size="20" />
        </button>
        <div class="palette-wrap">
          <button
            class="palette-toggle"
            :class="{ open: paletteOpen }"
            title="魔法换色"
            aria-label="魔法换色"
            @click.stop="playMagicSfx(); paletteOpen = !paletteOpen"
          >
            <LineIcon name="palette" :size="20" />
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
      <p class="ask" :class="{ done: celebrate || agent.phase === 'success' || build.stage === 'done' }">{{ askText }}</p>

      <!-- 复合任务告知：为什么没开工，一句话说清楚 -->
      <div v-if="noticeText" class="kid-notice" role="status">
        <span class="kid-notice-ico" aria-hidden="true">🧩</span>
        <span>{{ noticeText }}</span>
      </div>

      <!-- 🕐 制作进度：想点子 → 画界面 → 做游戏 → 检查（只跟真实阶段走） -->
      <div v-if="showProgress" class="kid-progress" :class="{ done: stepNow === 4 }" role="status" aria-live="polite">
        <span class="kid-mascot" aria-hidden="true">{{ stepNow === 4 ? "🎉" : "🐣" }}</span>
        <ol class="kid-steps">
          <li
            v-for="(s, i) in KID_STEPS"
            :key="s"
            class="kid-step"
            :class="{ on: i < stepNow, now: i === stepNow && stepNow < 4 }"
          >
            <i></i>{{ s }}
          </li>
        </ol>
        <span class="kid-eta">{{ stepNow === 4 ? "做好啦！" : "大约 1 分钟，等一等哦～" }}</span>
      </div>
      <div v-if="making && stepNow < 4" class="kid-status">{{ agent.status || "正在努力想…" }}</div>

      <!-- 🖼️ 相机选图预览：可爱缩略图 + 文件名 + ✕ 移除（点「🚀 变出游戏」才真正发给 AI） -->
      <div v-if="pendingImage" class="photo-preview">
        <img :src="pendingImage.url" class="photo-thumb" alt="已选照片预览" />
        <div class="photo-meta">
          <span class="photo-name"><LineIcon name="camera" :size="16" /> {{ pendingImage.name }}</span>
          <span class="photo-hint">AI 会看看这张照片里有什么，点「🚀 变出游戏」发出去</span>
        </div>
        <button class="photo-remove" title="移除这张照片" @click="clearPhoto"><LineIcon name="close" :size="14" /></button>
      </div>

      <textarea
        v-model="draft"
        class="big-input"
        rows="3"
        spellcheck="false"
        :placeholder="placeholderText"
        :disabled="busy || repairing"
        @keydown.enter.exact.prevent="dispatch"
      />

      <!-- 🚀 主按钮独占一行，最大最亮；其余是三个白色果冻小按钮 -->
      <div class="big-actions">
        <button class="big-btn go" :disabled="!canSend" title="让 AI 把想法变成游戏" @click="dispatch">
          {{ busy ? (sending ? "⏳ 正在准备…" : "⏳ 制作中…") : "🚀 变出游戏" }}
        </button>
      </div>
      <div class="small-actions">
        <button
          class="big-btn jelly voice"
          :class="{ recording: listening }"
          :title="speechSupported ? (listening ? '点我停止录音' : '点我开始说话') : '当前环境不支持语音识别，请打字'"
          @click="toggleVoice"
        >
          <span v-if="listening">🔴 录音中</span>
          <span v-else>💬 语音说话</span>
        </button>
        <button
          class="big-btn jelly photo"
          :class="{ picked: !!pendingImage }"
          :disabled="shotBusy"
          title="从相册/文件里选一张照片，让 AI 看看里面有什么（选图后先预览再发送）"
          @click="pickPhoto"
        >
          <LineIcon v-if="!shotBusy" name="camera" :size="18" />{{ shotBusy ? "⏳ 打开相册" : pendingImage ? "已选照片" : "选张照片" }}
        </button>
        <!-- 🧮 错题讲解：小棒动态图解（进位加法 / 退位减法），放在「物品拆解」左边 -->
        <button
          class="big-btn jelly math"
          :class="{ active: sticksOpen }"
          title="答错了别急：看彩色小棒动起来，学会进位和退位"
          @click="playMagicSfx(); sticksOpen = true"
        >
          🧮 错题讲解
        </button>
        <!-- 🧩 物品拆解：选图 → 触发 svg_anatomy 技能 → 生成 SVG 解剖图解 -->
        <button
          class="big-btn jelly disasm"
          :class="{ active: disasmMode, picked: !!pendingImage && disasmMode }"
          :disabled="shotBusy"
          title="选一张物品照片，让 AI 画出它的内部结构（拆解模式）"
          @click="clearPhoto(); disasmMode = true; pickPhoto()"
        >
          {{ shotBusy ? "⏳ 打开相册" : "🧩 物品拆解" }}
        </button>
        <button
          v-if="showTrial"
          class="big-btn jelly trial"
          :disabled="trialBusy"
          :title="`网页还没登录时的体验通道，每天限 ${TRIAL_LIMIT} 次（今日已用 ${trialUsed} 次）`"
          @click="trial"
        >
          {{ trialBusy ? "⏳ 生成中" : "🎁 体验点我" }}
        </button>
      </div>

      <!-- 😕 没做出来：一句话 + 再试一次，不露报错 -->
      <div v-if="failed && !busy" class="fail-row" role="status">
        <span>😕 这次没做出来～</span>
        <button class="kid-retry" @click="retry"><LineIcon name="refresh" :size="16" /> 再试一次</button>
      </div>

      <p v-if="interimText" class="interim-hint">
        🎙️ 听到你说：<em>{{ interimText }}</em>（说完点一下按钮就会自动停下）
      </p>
    </div>

    <!-- 🎊 做好了：彩纸（纯 CSS，一小会儿就散） -->
    <div v-if="confetti" class="kid-confetti" aria-hidden="true">
      <i v-for="n in 14" :key="n" :style="{ left: `${(n * 97) % 100}%`, animationDelay: `${(n % 7) * 0.12}s` }"></i>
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
          <span class="t-icon"><LineIcon name="plus" :size="18" /></span>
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
            role="button"
            tabindex="0"
            title="删除这个模板"
            aria-label="删除这个模板"
            @click.stop="askRemoveTemplate(t.id)"
            @keydown.enter.stop.prevent="askRemoveTemplate(t.id)"
            @keydown.space.stop.prevent="askRemoveTemplate(t.id)"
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

    <!-- 🗑 删除确认：游戏和自定义模板共用 -->
    <div v-if="confirmDel" class="tpl-modal" @click.self="confirmDel = null">
      <div class="tpl-modal-card confirm" role="dialog" aria-modal="true" aria-label="确认删除">
        <h3 class="tpl-modal-title">{{ confirmDel.kind === "game" ? "🗑 真的要和这个游戏说再见吗？" : "🗑 真的要删掉这个模板吗？" }}</h3>
        <p class="confirm-sub">说再见之后就找不回来啦。</p>
        <div class="tpl-modal-actions">
          <button class="tpl-btn ghost" @click="confirmDel = null">再想想</button>
          <button class="tpl-btn danger" :disabled="Boolean(deleting)" @click="confirmDelete">
            {{ deleting ? "⏳ 等一等" : "说再见" }}
          </button>
        </div>
      </div>
    </div>

    <div ref="hallRef" class="hall">
      <p class="sec-title">🎮 游戏大厅</p>
      <div class="games">
        <!-- 🏰 内置游戏：文件在安装后由平台自动释放到用户数据区，不放代码目录 -->
        <div class="game-card builtin">
          <span class="g-icon">🏰</span>
          <span class="g-name">数学王国大冒险</span>
          <span class="g-sub">口算闯关 · 平台内置</span>
          <div class="g-actions">
            <button
              class="g-btn play"
              title="开始玩"
              aria-label="开始玩数学王国大冒险"
              :disabled="builtinBusy"
              @click.stop="openBuiltinGame"
            >
              <LineIcon v-if="!builtinBusy" name="play" :size="18" /><template v-else>⏳</template>
            </button>
            <button
              class="g-btn open"
              title="打开游戏文件所在的产物目录"
              aria-label="打开内置游戏产物目录"
              @click.stop="revealGamesDir"
            >
              <LineIcon name="folder" :size="18" />
            </button>
          </div>
        </div>
        <div v-for="a in artifacts" :key="a.path" class="game-card" :class="{ fresh: a.path === newGamePath }">
          <span v-if="a.path === newGamePath" class="g-new" aria-label="刚做好的">NEW</span>
          <span class="g-icon">🎮</span>
          <span class="g-name" :title="a.name">{{ a.name.replace(/\.exe$/i, "") }}</span>
          <!-- 两个按钮：开始玩(▶，占卡片主体) / 打开文件夹(📂)；删除在右上角，离「开始玩」远一点 -->
          <div class="g-actions">
            <button
              class="g-btn play"
              title="开始玩"
              aria-label="开始玩"
              :disabled="Boolean(launching)"
              @click.stop="play(a)"
            >
              <LineIcon v-if="launching !== a.path" name="play" :size="18" /><template v-else>⏳</template>
            </button>
            <button
              class="g-btn open"
              title="打开所在文件夹"
              aria-label="打开所在文件夹"
              :disabled="Boolean(launching)"
              @click.stop="reveal(a)"
            >
              <LineIcon name="folder" :size="18" />
            </button>
          </div>
          <button
            class="g-btn del"
            title="删除这个游戏"
            aria-label="删除这个游戏"
            :disabled="Boolean(deleting) || launching === a.path"
            @click.stop="askRemoveGame(a)"
          >
            <LineIcon v-if="deleting !== a.path" name="trash" :size="16" /><template v-else>⏳</template>
          </button>
        </div>
      </div>
    </div>
    <!-- 🧮 错题讲解 · 小棒动态图解（进位 / 退位） -->
    <KidMathSticks :visible="sticksOpen" @close="sticksOpen = false" />

    <!-- 🏰 内置游戏内嵌弹窗：数学王国大冒险全屏玩（不跳出系统浏览器） -->
    <div v-if="builtinGameOpen" class="builtin-game-mask" role="dialog" aria-label="数学王国大冒险">
      <div class="builtin-game-frame">
        <div class="builtin-game-bar">
          <span class="builtin-game-title">🏰 数学王国大冒险 · 小学算术闯关</span>
          <button class="builtin-game-close" title="退出游戏" aria-label="退出游戏" @click="builtinGameOpen = false">
            ✕ 退出
          </button>
        </div>
        <iframe
          class="builtin-game-frame-iframe"
          :srcdoc="builtinGameHtml"
          sandbox="allow-scripts allow-same-origin"
          title="数学王国大冒险"
        />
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
.ask { margin: 8px 0 16px; font-size: var(--fs-20); font-weight: 600; color: #5a4a6a; }
.ask.done { color: #2fb344; }

.big-input {
  width: 100%; box-sizing: border-box; resize: none;
  padding: 16px 20px; border-radius: var(--r-lg);
  border: 3px solid var(--kid-primary-light); background: #ffffff;
  font-size: 17px; line-height: 1.6; color: #3a3a4a;
  box-shadow: 0 4px 18px var(--kid-primary-light);
  transition: border-color 0.3s ease, box-shadow 0.3s ease;
}
.big-input:focus { outline: none; border-color: var(--kid-primary); box-shadow: 0 4px 22px var(--kid-primary-light); }
.big-input:disabled { opacity: 0.6; }
.big-input::placeholder { color: #b9a8c9; }

/* —— 按钮层级：🚀 主按钮独占一行、最大最亮；其余是白色果冻小按钮（主题色描边，换色整页同步）—— */
.big-actions { display: flex; margin-top: 18px; }
.small-actions { display: flex; gap: 12px; margin-top: 12px; flex-wrap: wrap; }
.big-btn {
  flex: 1 1 0; min-width: 120px;
  display: inline-flex; align-items: center; justify-content: center;
  padding: 14px 26px; border-radius: 999px; border: none; cursor: pointer;
  font-size: 17px; font-weight: 700; color: #fff;
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.12);
  transition: transform 0.12s ease;
}
.big-btn:hover:not(:disabled) { transform: scale(1.06); }
.big-btn:disabled { opacity: 0.55; cursor: not-allowed; }
/* 果冻小按钮：白底 + 主题色描边，按下会 Q 弹一下；录音中 / 拆解中用主题色实心表示「正在进行」 */
.big-btn.jelly {
  min-width: 132px; padding: 10px 20px; font-size: var(--fs-15);
  color: var(--kid-primary-deep);
  background: #ffffff;
  border: 2.5px solid var(--kid-primary);
  box-shadow: 0 3px 0 var(--kid-primary-light);
  transition: transform 0.12s ease, background 0.25s ease, color 0.25s ease, box-shadow 0.25s ease;
}
.big-btn.jelly:hover:not(:disabled) { transform: translateY(-2px) scale(1.03); }
.big-btn.jelly:active:not(:disabled) { transform: scale(0.95); }
.big-btn.jelly.picked,
.big-btn.jelly.active {
  background: var(--kid-primary); color: var(--kid-on-primary);
  box-shadow: 0 3px 0 var(--kid-primary-light);
}
.big-btn.jelly.active { animation: pulse-disasm 1.6s ease-in-out infinite; }
/* 录音中：红色是通用语义（在录了），不跟主题色走 */
.big-btn.jelly.voice.recording {
  background: #ff6b6b; border-color: #e03131; color: #fff;
  animation: pulse-rec 1.2s ease-in-out infinite;
}
@keyframes pulse-rec {
  0%, 100% { box-shadow: 0 4px 12px rgba(224, 49, 49, 0.45); transform: scale(1); }
  50%      { box-shadow: 0 4px 22px rgba(224, 49, 49, 0.85); transform: scale(1.04); }
}
@keyframes pulse-disasm {
  0%, 100% { box-shadow: 0 4px 16px var(--kid-primary-light); }
  50%      { box-shadow: 0 4px 24px var(--kid-primary); }
}
/* 主 CTA 用主题色 + 自动对比文字；能点的时候轻轻呼吸，告诉孩子「点这里」 */
.big-btn.go {
  width: 100%; flex: none;
  background: var(--kid-primary); color: var(--kid-on-primary);
  border: 2px solid rgba(0, 0, 0, 0.08);
  font-size: 24px; padding: 16px 34px; letter-spacing: 2px;
  transition: background 0.3s ease, color 0.3s ease;
}
.big-btn.go:not(:disabled) { animation: breathe 2.6s ease-in-out infinite; }
.big-btn.go:disabled { animation: none; }
@keyframes breathe {
  0%, 100% { box-shadow: 0 4px 14px var(--kid-primary-light); }
  50%      { box-shadow: 0 6px 26px var(--kid-primary); }
}

/* —— 🖼️ 相机选图预览：圆角缩略图 + 文件名 + ✕ 移除，位于输入框上方 —— */
.photo-preview {
  display: flex; align-items: center; gap: 12px;
  margin: 0 0 12px; padding: 10px 14px;
  border-radius: var(--r-lg); background: #fff;
  border: 3px dashed var(--kid-primary-light);
  box-shadow: 0 3px 14px var(--kid-primary-light);
  animation: photo-in 0.28s ease;
}
@keyframes photo-in {
  from { opacity: 0; transform: translateY(-6px) scale(0.97); }
  to   { opacity: 1; transform: translateY(0) scale(1); }
}
.photo-thumb {
  width: 64px; height: 64px; border-radius: var(--r-lg);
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

/* —— 🧩 复合任务告知 —— */
.kid-notice {
  display: flex; align-items: flex-start; gap: 10px;
  max-width: 720px; margin: 0 auto 12px; padding: 10px 16px;
  border-radius: 16px; text-align: left;
  font-size: var(--fs-15); line-height: 1.6; color: #6a4a10;
  background: #fff6d6; border: 2px solid #ffd66b;
}
.kid-notice-ico { font-size: 20px; line-height: 1.3; }

/* —— 🕐 制作进度：吉祥物 + 四步条 + 一句等多久 —— */
.kid-progress {
  display: flex; align-items: center; justify-content: center; gap: 14px;
  flex-wrap: wrap; margin: 0 auto 8px; padding: 10px 16px;
  border-radius: var(--r-lg); background: rgba(255, 255, 255, 0.72);
  border: 2px solid var(--kid-primary-light);
}
.kid-mascot { font-size: 30px; line-height: 1; }
@keyframes hop {
  0%, 100% { transform: translateY(0) rotate(-6deg); }
  50%      { transform: translateY(-7px) rotate(8deg); }
}
.kid-steps { display: flex; align-items: center; gap: 4px; margin: 0; padding: 0; list-style: none; }
.kid-step {
  display: inline-flex; align-items: center; gap: 6px;
  padding: 5px 11px; border-radius: 999px;
  font-size: var(--fs-13); font-weight: 700; color: #9a8fa8;
  background: #f3eef7; transition: background 0.3s ease, color 0.3s ease, transform 0.3s ease;
}
.kid-step i {
  width: 10px; height: 10px; border-radius: 50%;
  background: #d9d0e3; transition: background 0.3s ease;
}
.kid-step.on { color: var(--kid-on-primary); background: var(--kid-primary); }
.kid-step.on i { background: var(--kid-on-primary); }
.kid-step.now { transform: scale(1.08); color: var(--kid-primary-deep); background: var(--kid-primary-bg); }
.kid-step.now i { background: var(--kid-primary); animation: blink 0.9s ease-in-out infinite; }
.kid-progress:not(.done) .kid-mascot { display: inline-block; animation: hop 0.7s ease-in-out infinite; }
@keyframes blink { 0%, 100% { opacity: 1; } 50% { opacity: 0.3; } }
.kid-eta { font-size: var(--fs-13); font-weight: 700; color: var(--kid-primary-deep); }
.kid-status {
  max-width: 640px; margin: 0 auto 10px;
  font-size: var(--fs-13); color: #8a7a9a; text-align: center;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}

/* —— 😕 没做出来 —— */
.fail-row {
  display: flex; align-items: center; justify-content: center; gap: 14px;
  margin-top: 12px; font-size: 17px; font-weight: 700; color: #c0392b;
}
.kid-retry {
  padding: 9px 20px; border-radius: 999px; cursor: pointer;
  font-size: var(--fs-15); font-weight: 800;
  color: #fff; background: #ff8787; border: 2px solid rgba(0, 0, 0, 0.08);
  box-shadow: 0 3px 10px rgba(255, 135, 135, 0.5);
  transition: transform 0.12s ease;
}
.kid-retry:hover { transform: scale(1.06); }

/* —— 🎊 彩纸：纯 CSS，一小会儿就散 —— */
.kid-confetti {
  position: fixed; inset: 0; z-index: 9998; pointer-events: none; overflow: hidden;
}
.kid-confetti i {
  position: absolute; top: -16px; width: 10px; height: 16px; border-radius: var(--r-sm);
  background: var(--kid-primary);
  animation: confetti-fall 2.2s ease-in forwards;
}
.kid-confetti i:nth-child(3n) { background: #ffd43b; }
.kid-confetti i:nth-child(3n + 1) { background: #69db7c; }
.kid-confetti i:nth-child(4n) { background: #4dabf7; }
@keyframes confetti-fall {
  0%   { transform: translateY(0) rotate(0deg); opacity: 1; }
  100% { transform: translateY(105vh) rotate(540deg); opacity: 0.2; }
}

.interim-hint {
  margin: 12px auto 0; max-width: 520px;
  padding: 10px 16px; border-radius: var(--r-lg);
  background: linear-gradient(135deg, #d0ebff, #a5d8ff);
  border: 2px solid #74c0fc;
  font-size: 14px; color: #1864ab; line-height: 1.6;
  text-align: center;
}
.interim-hint em {
  font-style: normal; font-weight: 700;
  color: #0c3c78; text-decoration: underline;
}

.sec-title { font-size: var(--fs-17); font-weight: 700; color: #8a6d9d; margin: 0 0 10px; }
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
.t-title { font-size: var(--fs-13); font-weight: 700; color: #5a4a6a; }

/* —— 🧩 自定义模板卡片 —— */
.tpl-card.custom { position: relative; }
/* 删除小叉：常显（触屏找不到悬停），28px 点得中，键盘也能操作 */
.tpl-del {
  position: absolute; top: -8px; right: -8px;
  width: 28px; height: 28px; border-radius: 50%;
  display: flex; align-items: center; justify-content: center;
  font-size: 18px; font-weight: 800; line-height: 1;
  color: #fff; background: #ff8787; cursor: pointer;
  border: 2px solid #ffffff;
  box-shadow: 0 2px 6px rgba(0, 0, 0, 0.18);
  transition: transform 0.15s ease, background 0.15s ease;
  user-select: none;
}
.tpl-del:hover, .tpl-del:focus-visible { transform: scale(1.15); background: #e8590c; outline: none; }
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
  padding: 22px 24px 20px; border-radius: var(--r-lg);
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
  padding: 11px 14px; border-radius: var(--r-lg);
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
/* 「说再见」：红色实心，和「再想想」一眼分得开 */
.tpl-btn.danger { background: #ff6b6b; color: #fff; border-color: rgba(0, 0, 0, 0.08); }
.confirm-sub { margin: -6px 0 14px; font-size: var(--fs-15); color: #5a4a6a; }

.hall { width: 100%; margin: 20px auto 0; scroll-margin-top: 12px; }
/* —— 游戏卡片：孩子的尺寸（卡更宽、名字更大、按钮 ≥40px，一点就中）—— */
.games { display: grid; grid-template-columns: repeat(auto-fill, minmax(180px, 1fr)); gap: 14px; }
.game-card {
  position: relative;
  display: flex; flex-direction: column; align-items: center; gap: 8px;
  padding: 16px 12px 14px; border-radius: var(--r-lg);
  background: #ffffff; border: 3px solid var(--kid-primary-light);
  box-shadow: 0 3px 10px var(--kid-primary-light);
  transition: transform 0.12s ease, border-color 0.3s ease, box-shadow 0.3s ease;
}
.game-card:hover { transform: translateY(-3px); border-color: var(--kid-primary); }
.game-card.fresh { border-color: var(--kid-primary); box-shadow: 0 6px 20px var(--kid-primary-light); }
/* 内置游戏卡：虚线边 + 暖色底，和「孩子自己做出来的游戏」区分 */
.game-card.builtin {
  border-style: dashed;
  background: linear-gradient(180deg, #fff9db, #ffffff);
}
.g-sub { font-size: 12px; font-weight: 700; color: #a07850; }
/* 刚做好的角标 */
.g-new {
  position: absolute; top: -12px; left: 50%; transform: translateX(-50%) rotate(-6deg);
  padding: 3px 12px; border-radius: 999px;
  font-size: 12px; font-weight: 900; letter-spacing: 1px;
  color: #fff; background: #ff6b6b; border: 2px solid #fff;
  box-shadow: 0 2px 8px rgba(255, 107, 107, 0.6);
  animation: wiggle 1.4s ease-in-out infinite;
}
@keyframes wiggle { 0%, 100% { transform: translateX(-50%) rotate(-6deg); } 50% { transform: translateX(-50%) rotate(6deg); } }
.g-icon { font-size: 34px; line-height: 1.1; }
/* 名字完整显示：不截断、不省略，长名字自动换行 */
.g-name {
  font-size: 15px; font-weight: 800; color: #3a4a6a;
  max-width: 100%; text-align: center; line-height: 1.35; word-break: break-all;
}
/* —— 开始玩（主按钮，占卡片主体）+ 打开文件夹；删除在右上角小一点、离手远一点 —— */
.g-actions { display: flex; align-items: center; gap: 10px; margin-top: 2px; width: 100%; }
.g-btn {
  display: inline-flex; align-items: center; justify-content: center;
  border: 1.5px solid rgba(0, 0, 0, 0.08); cursor: pointer; line-height: 1;
  border-radius: 999px; font-weight: 800;
  transition: transform 0.12s ease, background 0.3s ease, color 0.3s ease, opacity 0.2s ease;
}
.g-btn:disabled { opacity: 0.6; cursor: not-allowed; }
.g-btn:not(:disabled):hover { transform: scale(1.08); }
.g-btn.play {
  flex: 1 1 auto; height: 44px; font-size: 20px;
  color: var(--kid-on-primary); background: var(--kid-primary);
  box-shadow: 0 3px 8px var(--kid-primary-light);
}
.g-btn.open { width: 44px; height: 44px; font-size: 18px; background: #f3eef7; color: #4dabf5; }
.g-btn.open:not(:disabled):hover { background: #e2f1ff; }
.g-btn.del {
  position: absolute; top: 8px; right: 8px;
  width: 34px; height: 34px; font-size: 15px; background: #f3eef7; color: #e8590c;
}
.g-btn.del:not(:disabled):hover { background: #ffe8dd; }

/* —— 右上角操作区：🔊 音效 + 🎨 魔法换色（切回专业入口在顶栏「👦 儿童」胶囊，长按 3 秒） —— */
.top-actions { position: absolute; right: 0; top: 0; z-index: 5; display: flex; align-items: flex-start; gap: 10px; }

.palette-wrap { position: relative; }

/* 🔊 音效开关：白底果冻圆钮，和调色盘按钮同尺寸 */
.sound-toggle {
  width: 46px; height: 46px; border-radius: 50%;
  border: 2.5px solid var(--kid-primary);
  background: #ffffff; font-size: 21px; line-height: 1; cursor: pointer;
  box-shadow: 0 3px 0 var(--kid-primary-light);
  transition: transform 0.15s ease, border-color 0.3s ease, box-shadow 0.3s ease;
}
.sound-toggle:hover { transform: scale(1.1); }
.sound-toggle:active { transform: scale(0.94); }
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
  padding: 14px; border-radius: var(--r-lg);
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
  width: 56px; padding: 8px 4px 6px; border-radius: var(--r-lg); cursor: pointer;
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
.swatch-name { font-size: 12px; font-weight: 700; color: #5a4a6a; }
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

@media (max-width: 1100px) {
  .cards { grid-template-columns: repeat(3, 1fr); }
}
@media (max-width: 720px) {
  .cards { grid-template-columns: repeat(2, 1fr); }
  .palette-panel { max-width: 260px; right: -6px; }
  .games { grid-template-columns: repeat(auto-fill, minmax(140px, 1fr)); }
}

/* —— 第5批：功能控件的 emoji 换成线性图标后，按钮内是 svg，用弹性居中对齐 —— */
.sound-toggle, .palette-toggle, .photo-remove, .g-btn, .t-icon { display: inline-flex; align-items: center; justify-content: center; }
.photo-name, .kid-retry { display: inline-flex; align-items: center; gap: 6px; }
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

<style scoped>
/* 🧩 拆解结果层：全屏柔光遮罩 + 大圆角卡片（左原图 / 右图解） */
.disasm-mask {
  position: fixed;
  inset: 0;
  z-index: 60;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background: rgba(30, 26, 34, 0.55);
  backdrop-filter: blur(6px);
}

.disasm-card {
  /* 宽度随图片比例自适应：不再写死 1080，由照片自然宽高 + 说明区撑开，封顶 94vw */
  width: auto;
  max-width: min(1080px, 94vw);
  max-height: 88vh;
  display: flex;
  flex-direction: column;
  background: #fffdfa;
  border-radius: var(--r-lg);
  box-shadow: 0 24px 70px rgba(0, 0, 0, 0.28);
  overflow: hidden;
}

.disasm-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 14px 20px;
  background: var(--kid-primary-bg, #ffdee3);
}

.disasm-title {
  font-size: 19px;
  font-weight: 800;
  color: var(--kid-primary-deep, #a6767d);
}

.disasm-close {
  width: 34px;
  height: 34px;
  display: grid;
  place-items: center;
  border: none;
  border-radius: 50%;
  background: #fff;
  color: #6b5f66;
  cursor: pointer;
}

.disasm-body {
  /* 弹性布局：照片列按图片自然比例占宽，说明区吃掉剩余空间 */
  display: flex;
  align-items: flex-start;
  gap: 18px;
  padding: 18px 20px 22px;
  overflow: auto;
}

.disasm-photo {
  flex: 0 0 auto;
  min-width: 160px;
  display: flex;
}

.disasm-photo img {
  /* 高度封顶、宽度随比例自动 → 竖图窄、横图宽，卡片整体跟着图片比例走 */
  height: min(60vh, 520px);
  width: auto;
  max-width: 44vw;
  border-radius: var(--r-lg);
  background: #f4f1ee;
  object-fit: contain;
}

.disasm-info {
  flex: 1 1 320px;
  min-width: 280px;
}

.disasm-loading {
  padding: 40px 8px;
  font-size: 17px;
  color: #6b5f66;
}

.disasm-3d {
  width: 100%;
  height: 320px;
}

.disasm-svg {
  width: 100%;
  overflow: auto;
}

.disasm-svg :deep(svg) {
  width: 100%;
  height: auto;
  max-height: 58vh;
}

.disasm-text {
  margin-top: 12px;
  font-size: 16px;
  line-height: 1.9;
  color: #3a3040;
  white-space: pre-wrap;
}

/* ===== 内置游戏内嵌弹窗（全屏覆盖儿童界面）===== */
.builtin-game-mask {
  position: fixed;
  inset: 0;
  z-index: 5000;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(30, 20, 40, 0.72);
  backdrop-filter: blur(3px);
}
.builtin-game-frame {
  display: flex;
  flex-direction: column;
  width: min(94vw, 1180px);
  height: min(92vh, 760px);
  border-radius: 16px;
  overflow: hidden;
  background: #fffdf5;
  box-shadow: 0 18px 60px rgba(0, 0, 0, 0.45);
}
.builtin-game-bar {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 14px;
  background: linear-gradient(90deg, #ffd43b, #ffb84d);
  color: #3b2b1a;
}
.builtin-game-title {
  font-size: 16px;
  font-weight: 700;
}
.builtin-game-close {
  margin-left: auto;
  padding: 5px 14px;
  border: none;
  border-radius: 999px;
  background: rgba(59, 43, 26, 0.12);
  color: #3b2b1a;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
}
.builtin-game-close:hover {
  background: rgba(59, 43, 26, 0.22);
}
.builtin-game-frame-iframe {
  flex: 1;
  width: 100%;
  border: none;
  background: #87ceeb;
}
</style>
