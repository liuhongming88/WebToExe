<script setup lang="ts">
// 🚀 开发者模式终端：全黑极客面板，所有输出直接来自外脑网关（不经过网页 RPA）。
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import { useRouter } from "vue-router";
import MarkdownIt from "markdown-it";
import hljs from "highlight.js/lib/core";
import cpp from "highlight.js/lib/languages/cpp";
import c from "highlight.js/lib/languages/c";
import python from "highlight.js/lib/languages/python";
import javascript from "highlight.js/lib/languages/javascript";
import typescript from "highlight.js/lib/languages/typescript";
import json from "highlight.js/lib/languages/json";
import bash from "highlight.js/lib/languages/bash";
import xml from "highlight.js/lib/languages/xml";
import css from "highlight.js/lib/languages/css";
import rust from "highlight.js/lib/languages/rust";
import { useDevmodeStore } from "../../stores/devmode";
import { useOrchestratorStore } from "../../stores/orchestrator";
import { useProjectStore } from "../../stores/project";
import { skillShortLabel, useSkillsStore } from "../../stores/skills";
import { skillVersionLabel, useSkillPicker } from "../../composables/useSkillPicker";
import { useTaskQueueStore } from "../../stores/taskQueue";
import { useAgentStore } from "../../stores/agent";
import { useToastStore } from "../../stores/toast";
import { useEmployeeStore, activeMentionToken, mentionCandidates, mentionToken } from "../../stores/employee";
import type { EmployeeMeta } from "../../stores/employee";
import { useExpertsStore } from "../../stores/experts";
import type { ExpertMeta } from "../../api/types";
import { api, errMsg } from "../../api/invoke";
import type { ProviderHealthItem } from "../../api/types";
import { useFilePreviewStore } from "../../stores/filePreview";
import { isImagePath, isTextPath } from "../../utils/fileKind";
import { voice } from "../../utils/voiceKernel";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { useLayoutStore } from "../../stores/layout";
import { useWebchatStore } from "../../stores/webchat";
import DevTimeline from "./DevTimeline.vue";
import FloatingDock from "../workbench/FloatingDock.vue";
import TerminalPanel from "../code/TerminalPanel.vue";

/**
 * 🧪 测试不限流：只跳过本机内置网关的「平台每日赠送额度」闸，便于联调；
 * 鉴权、上游渠道限流都不变，进程重启自动复原。发版时按钮随开发终端隐藏。
 */
const testUnlimited = ref(false);
onMounted(async () => {
  try {
    testUnlimited.value = await api.gatewayTestUnlimitedGet();
  } catch {
    /* 旧后端没有该命令：静默保持关闭 */
  }
});
async function toggleTestUnlimited() {
  try {
    const next = !testUnlimited.value;
    testUnlimited.value = await api.gatewayTestUnlimitedSet(next);
    dev.log(
      "warn",
      next
        ? "[TEST] 已跳过本机网关每日额度闸（仅调试用，重启自动复原）"
        : "[TEST] 已恢复本机网关每日额度闸",
    );
    toast.push(next ? "测试不限流已开启（重启自动复原）" : "测试不限流已关闭", 2600);
  } catch (e) {
    toast.push(`切换不限流失败：${errMsg(e)}`, 3000);
  }
}

/* —— 代码高亮 + Markdown 渲染（只作用于终端展示层，不改动生成/编译逻辑） —— */
for (const [name, lang] of Object.entries({ cpp, c, python, javascript, typescript, json, bash, xml, css, rust })) {
  hljs.registerLanguage(name, lang);
}

/** HTML 转义（本地版）：highlight 回调里不能用 md.utils.escapeHtml，会形成初始化循环引用 */
function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const md = new MarkdownIt({
  html: false,
  linkify: true,
  breaks: true,
  highlight(code, lang): string {
    const alias = (lang || "").toLowerCase();
    const known = alias && hljs.getLanguage(alias) ? alias : "";
    // 未指定语言的代码块绝不调用 highlightAuto：它会跑 10 种语言的完整打分（单次 10–200ms），
    // 流式场景下每一批 SSE 增量都会重跑；改成 escapeHtml + <code> 交给 CSS 上色。
    if (!known) {
      return `<pre class="code-card"><span class="code-lang">code</span><code>${escapeHtml(code)}</code></pre>`;
    }
    const body = hljs.highlight(code, { language: known, ignoreIllegals: true }).value;
    const label = known.replace(/[^a-z0-9+#._-]/gi, "").slice(0, 14) || "code";
    // 返回以 <pre 开头 → markdown-it 原样使用，代码块自带深色卡片外壳
    return `<pre class="code-card"><span class="code-lang">${label}</span><code class="hljs">${body}</code></pre>`;
  },
});

/* —— 聊天流本地路径自动链接 ——
   AI 回复 `[生成完毕：D:/xxx/a.png]` / `[已保存：D:/xxx/b.txt]` 时，把路径渲染成可点击胶囊：
   图片与文本/代码 → 打开壳内预览（Lightbox / 只读面板）；其它文件 → 调系统默认程序打开。
   只处理正文 text token，代码块（fence / code_inline）保持原样。 */
const FILE_PATH_RE =
  /(?:file:\/\/\/)?(?:[A-Za-z]:[\\/]|\\\\[^\s\\/:*?"<>|]+[\\/])[^\s<>"'`|?*]+/g;
/** 路径尾部紧跟的标点（如 `]`、`。`）不属于路径 */
const PATH_TRAIL_RE = /[.,;:!?)\]}。，；：！？、）】》]+$/;

function splitFilePathTokens(state: any, tok: any): any[] {
  const text: string = tok.content || "";
  const out: any[] = [];
  let last = 0;
  FILE_PATH_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = FILE_PATH_RE.exec(text))) {
    const start = m.index;
    // 路径必须从词边界开始，避免把 aD:/x 这类字符串误识别成路径
    if (start > 0 && /[A-Za-z0-9_]/.test(text[start - 1])) continue;
    const matched = m[0];
    const body = matched.replace(/^file:\/\/\//, "");
    const raw = body.replace(PATH_TRAIL_RE, "");
    if (raw.length < 4 || !/[\\/]/.test(raw)) continue;
    // 尾部标点（如 `]`）不吞掉，留给后续 text token，保持原文完整
    const consumed = matched.length - (body.length - raw.length);
    if (start > last) {
      const t = new state.Token("text", "", 0);
      t.content = text.slice(last, start);
      t.level = tok.level;
      out.push(t);
    }
    const link = new state.Token("wte_file", "", 0);
    link.content = raw;
    link.meta = { path: raw };
    link.level = tok.level;
    out.push(link);
    last = start + consumed;
  }
  if (!out.length) return [tok];
  if (last < text.length) {
    const t = new state.Token("text", "", 0);
    t.content = text.slice(last);
    t.level = tok.level;
    out.push(t);
  }
  return out;
}

md.core.ruler.push("wte_file_paths", (state: any) => {
  for (const block of state.tokens) {
    if (block.type !== "inline" || !block.children) continue;
    const next: any[] = [];
    for (const child of block.children) {
      if (child.type !== "text") next.push(child);
      else next.push(...splitFilePathTokens(state, child));
    }
    block.children = next;
  }
  return true;
});

md.renderer.rules.wte_file = (tokens: any, idx: number) => {
  const path = String(tokens[idx].meta?.path ?? "");
  const name = path.split(/[\\/]/).filter(Boolean).pop() || path;
  const icon = isImagePath(path) ? "🖼" : isTextPath(path) ? "📄" : "📦";
  return `<a class="file-link" href="#" data-file-path="${escapeHtml(path)}" title="点击预览：${escapeHtml(path)}"><span class="fl-ico">${icon}</span>${escapeHtml(name)}</a>`;
};

/** 流式 Markdown 渲染缓存：同一段文本不重复解析（SSE 高频增量时避免每次全量解析卡顿） */
const mdCache = new Map<string, string>();
function renderMarkdown(text: string): string {
  if (!text) return "";
  const hit = mdCache.get(text);
  if (hit !== undefined) return hit;
  let html = "";
  try {
    html = md.render(text);
  } catch {
    html = md.utils.escapeHtml(text);
  }
  if (mdCache.size > 24) mdCache.clear();
  mdCache.set(text, html);
  return html;
}



const dev = useDevmodeStore();
const project = useProjectStore();
const skills = useSkillsStore();
const agent = useAgentStore();
const toast = useToastStore();
const layout = useLayoutStore();
const router = useRouter();
/** 开发期专属入口：正式包（build）自动隐藏 */
const isDev = import.meta.env.DEV;
type PermLevel = "manual" | "auto" | "full";
const draft = ref("");
const outEl = ref<HTMLElement | null>(null);
const boxEl = ref<HTMLTextAreaElement | null>(null);
const skillOpen = ref(false);
/** 思考块默认折叠为一行「💭 思考」标签；点击展开、再点收回（省界面空间，不看就不刷大段 reasoning） */
const expandedReasons = ref<Set<number>>(new Set());
function toggleReason(id: number) {
  const next = new Set(expandedReasons.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  expandedReasons.value = next;
}
/**
 * 极简重构（V8.5）：工具岛不再悬停弹两层甲板。
 * 输入框左侧只留两颗纯净入口：① ＋ 添加（目录/文件/图片）② 🛡 权限三档；
 * 插件 / 技能 / 儿童模式 / Token 福利一律收进下方气泡坞，不再重复堆在输入框上方。
 */
const addMenuOpen = ref(false);
/** 工具与权限合一菜单：截图 / 提示词 / 圆桌辩论 / 权限三档 / 计费线路 */
const toolsMenuOpen = ref(false);
/** 底部工具栏（原气泡坞）收进「⋯」：点 ⋯ 右展开，5 秒无操作自动淡出收起，再点收进气泡 */
const dockOpen = ref(false);
let dockHideTimer: ReturnType<typeof setTimeout> | null = null;
/** 任意窗口级活动（移动/按键）都续命：只要「5 秒没动」就收起，动一下重新计 5 秒 */
function armDockAutoHide() {
  if (dockHideTimer) clearTimeout(dockHideTimer);
  dockHideTimer = setTimeout(() => {
    dockOpen.value = false;
    dockHideTimer = null;
  }, 5000);
}
function onDockIdleActivity() {
  if (dockOpen.value) armDockAutoHide();
}
function toggleDock() {
  dockOpen.value = !dockOpen.value;
  if (dockOpen.value) armDockAutoHide();
  else if (dockHideTimer) {
    clearTimeout(dockHideTimer);
    dockHideTimer = null;
  }
}
function clearDockHideTimer() {
  if (dockHideTimer) {
    clearTimeout(dockHideTimer);
    dockHideTimer = null;
  }
}
// 打开时挂全局监听：鼠标在坞、弹层（含 Teleport 到 body 的技能面板）上移动都会续命；
// 关闭时摘除，避免泄漏。
watch(dockOpen, (open) => {
  if (open) {
    window.addEventListener("mousemove", onDockIdleActivity);
    window.addEventListener("keydown", onDockIdleActivity);
    armDockAutoHide();
  } else {
    window.removeEventListener("mousemove", onDockIdleActivity);
    window.removeEventListener("keydown", onDockIdleActivity);
    clearDockHideTimer();
  }
});
const PERM: Array<{ id: PermLevel; label: string; tip: string }> = [
  { id: "auto", label: "自动允许", tip: "常规操作 AI 自审，高风险才弹黄卡" },
  { id: "manual", label: "手动允许", tip: "每个写操作都弹黄卡，逐个确认" },
  { id: "full", label: "完全允许", tip: "不审批直接跑，并放开跨项目文件访问" },
];
function setPermLevel(level: PermLevel) {
  if (dev.runPermission !== level) {
    dev.setRunPermission(level);
    toast.push(`权限已设为「${PERM.find((p) => p.id === level)?.label ?? level}」`, 2200);
  }
}
const permLabel = computed(() => PERM.find((p) => p.id === dev.runPermission)?.label ?? "自动允许");
/**
 * 🎤 语音输入：说一句 → 转文字填进需求框（L7 统一语音内核，不可用就明说，不静默失败）。
 */
const listening = ref(false);
/** 开始录音时的草稿基线：语音增量拼在其后，避免重复叠加 */
let draftBase = "";
function toggleMic() {
  if (listening.value) {
    voice.stop();
    listening.value = false;
    return;
  }
  draftBase = draft.value;
  const ok = voice.listen({
    lang: "zh-CN",
    interimResults: false, // 一句说完一次性给最终结果
    continuous: false,
    onFinal: (text) => {
      if (text) draft.value = (draftBase ? `${draftBase}\n` : "") + text;
    },
    onStateChange: (v) => (listening.value = v),
    onError: () => {
      listening.value = false;
      toast.push("没听清，再说一次？", 2200);
    },
  });
  if (!ok) toast.push("当前环境不支持语音识别", 2400);
}

/** 📷 截图：抓一张当前屏幕，把路径插进需求里（主脑可用工具读这个文件） */
async function shotToDraft() {
  try {
    const r = await api.captureScreen();
    if (!r?.path) {
      toast.push("截图没存下来，再试一次", 2600);
      return;
    }
    draft.value = `${draft.value ? `${draft.value}\n` : ""}[截图] ${r.path}`;
    toast.push("截图已插入需求", 1800);
  } catch (e) {
    toast.push(`截图失败：${errMsg(e)}`, 3000);
  }
}

/** 读剪贴板图片 Blob → data URL（供 savePastedImage 落盘） */
function fileToDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result ?? ""));
    fr.onerror = () => reject(fr.error ?? new Error("读取失败"));
    fr.readAsDataURL(file);
  });
}

/** 📋 粘贴图片/截图（Ctrl+V / Win+Shift+S 后 V）：剪贴板里的图片存成临时 PNG，
 *  挂成目标胶囊并直接显示缩略图——复用「图片文件路径 → 视觉链路」整套流程，
 *  让对话框也支持图片，不用先存盘再点 🖼️。 */
async function onPaste(e: ClipboardEvent) {
  const items = e.clipboardData?.items;
  if (!items) return;
  for (const it of items) {
    if (!it.type.startsWith("image/")) continue;
    const file = it.getAsFile();
    if (!file) continue;
    e.preventDefault();
    let dataUrl = "";
    try {
      dataUrl = await fileToDataUrl(file);
    } catch {
      toast.push("读取粘贴图片失败", 2600);
      return;
    }
    try {
      const r = await api.savePastedImage(dataUrl);
      if (!r?.path) throw new Error("后端未返回路径");
      addAnalysisTarget(r.path, "file");
      // 直接用剪贴板原图做缩略图，省一次后端预览读取
      thumbs.value[r.path] = dataUrl;
      toast.push("已粘贴图片，回车发送", 1800);
    } catch (err) {
      toast.push(`粘贴图片失败：${errMsg(err)}`, 3000);
    }
    return;
  }
}
// 技能下拉的搜索与版本标签走共用口径（与控制坞同一套筛选规则）
const { keyword: skillKeyword, filtered: skillFiltered } = useSkillPicker(
  computed(() => skills.list),
);

// ---------- 开发者模式中间标题颜色切换：绿色 / 白色 / 默认 ----------
export type AccentScheme = "green" | "white" | "default";
// v2：代码配色默认值从「蓝紫」改为「护眼绿」——用户要的是「代码绿 / 聊天白 / 说明蓝」的
// 语义分色，代码块开箱就该是绿的；圆点仍可切纯白或蓝紫，各自的键名与旧版不冲突。
const ACCENT_KEY = "__wte_dev_code_accent_v2";
function readAccent(): AccentScheme {
  try {
    const v = localStorage.getItem(ACCENT_KEY);
    if (v === "green" || v === "white" || v === "default") return v;
  } catch {}
  return "green";
}
const accentScheme = ref<AccentScheme>(readAccent());
function setAccent(s: AccentScheme) {
  accentScheme.value = s;
  try { localStorage.setItem(ACCENT_KEY, s); } catch {}
  toast.push(
    s === "green" ? "流式输出：绿色" : s === "white" ? "流式输出：白色" : "流式输出：蓝色",
    1400,
  );
}
/** 三个圆点：绿色 / 白色 / 蓝色（直接驱动中间流式输出文字颜色） */
const ACCENT_DOTS: Array<{ key: AccentScheme; color: string; glow: string }> = [
  { key: "green",   color: "#7ee787", glow: "rgba(126, 231, 135, 0.55)" },
  { key: "white",   color: "#f0f6ff", glow: "rgba(240, 246, 255, 0.4)" },
  { key: "default", color: "#79c0ff", glow: "rgba(121, 192, 255, 0.55)" },
];
/** Scrapling 外部引擎手动接管：按钮 Loading 状态 */
const scraplingBusy = ref(false);

/* —— 主脑 ask_user 澄清面板（开发者模式工具循环内提问） —— */
const askDraft = ref("");
/** 面板打开时清空自由输入；自动聚焦输入框 */
watch(
  () => dev.askUserPending,
  (v) => {
    if (v) askDraft.value = "";
  },
);
function pickAskOption(opt: string) {
  dev.resolveAskUser(opt);
}
function submitAsk() {
  const t = askDraft.value.trim();
  if (!t) return;
  dev.resolveAskUser(t);
}
function skipAsk() {
  dev.resolveAskUser(null);
}
function onAskKeydown(e: KeyboardEvent) {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    submitAsk();
  }
}

/** 🕷️ 手动外部引擎抓取：显式强制调用 Scrapling 接管（force=true 绕过模式/开发者隔离） */
async function manualScraplingTakeover() {
  if (scraplingBusy.value) return;
  scraplingBusy.value = true;
  try {
    const ok = await agent.scraplingTakeover(true);
    if (ok) {
      toast.push("🕷️ Scrapling 外部引擎已接管抓取，代码进入编译流水线", 4000);
    } else {
      toast.push("🕷️ Scrapling 引擎未接管（离线或未抓到代码），已保留内置 RPA", 4000);
    }
  } finally {
    scraplingBusy.value = false;
  }
}

/* —— ＋ 本次操作目标（Pill）——
   选目录 = 按用户要求对整个项目分析/操作；选文件 = 只分析该文件。
   这里只声明“本次请求作用于谁”，绝不写 project.root、绝不初始化项目骨架；
   构建目标始终由左侧「新建项目」决定，两件事彻底分开。 */
type AnalysisTarget = { path: string; kind: "dir" | "file"; name: string };
const analysisTargets = ref<AnalysisTarget[]>([]);

function baseName(p: string): string {
  return p.split(/[\\/]/).filter(Boolean).pop() || p;
}

/* —— 全链路预览：胶囊点击放大 / 图片缩略图 —— */
const filePreview = useFilePreviewStore();
const thumbs = ref<Record<string, string>>({});

async function loadThumb(path: string) {
  if (thumbs.value[path]) return;
  try {
    const p = await api.previewLocalFile(path);
    if (p.dataUrl) thumbs.value[path] = p.dataUrl;
  } catch {
    // 缩略图失败不影响胶囊本身；点开预览时会给出明确错误
  }
}

/** 胶囊点击：图片/文本 → 壳内预览；其它文件 → 系统默认程序打开 */
function openTarget(t: AnalysisTarget) {
  if (isImagePath(t.path) || isTextPath(t.path)) {
    void filePreview.show(t.path);
    return;
  }
  void api.openLocalPath(t.path).catch((e) => toast.push(`打开失败：${errMsg(e)}`, 4000));
}

/** 去重后挂成胶囊；路径只做展示与上下文拼装 */
function addAnalysisTarget(path: string | null | undefined, kind: "dir" | "file") {
  if (!path) return;
  const clean = path.replace(/^\\\\\?\\/, "");
  // 选目录 = 换项目：先重置会话（历史/计划/队列/旧结论），再挂胶囊；同一目录重选也重置
  if (kind === "dir") dev.resetProjectForTarget(clean);
  if (analysisTargets.value.some((t) => t.path === clean)) return;
  analysisTargets.value.push({ path: clean, kind, name: baseName(clean) });
  if (isImagePath(clean)) void loadThumb(clean);
}

/** 选择目录：作为本次请求的作用对象（项目级分析/操作），不动当前构建项目 */
async function pickAnalysisDir() {
  const picked = await openDialog({ directory: true, multiple: false, title: "选择要分析/操作的项目目录" });
  if (typeof picked === "string") addAnalysisTarget(picked, "dir");
}

/** 打开文件：作为本次请求的作用对象（只分析这一个文件） */
async function pickAnalysisFile() {
  const picked = await openDialog({ directory: false, multiple: false, title: "选择要分析的文件" });
  if (typeof picked === "string") addAnalysisTarget(picked, "file");
}

/** 选择图片：胶囊上直接显示缩略图，点击放大预览 */
async function pickAnalysisImage() {
  const picked = await openDialog({
    directory: false,
    multiple: false,
    title: "选择图片（可放大预览）",
    filters: [{ name: "图片", extensions: ["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg"] }],
  });
  if (typeof picked === "string") addAnalysisTarget(picked, "file");
}

function removeAnalysisTarget(path: string) {
  analysisTargets.value = analysisTargets.value.filter((t) => t.path !== path);
}

/** 把目标路径拼成“本次请求作用于谁”，随用户需求一起交给主脑 */
function analysisContext(): string {
  if (!analysisTargets.value.length) return "";
  const body = analysisTargets.value
    .map((t) => `- ${t.kind === "dir" ? "项目目录" : "文件"}：${t.path}`)
    .join("\n");
  return `\n\n【本次操作目标】\n${body}\n（本次请求只针对上述目标；不要改动左侧「新建项目」里的当前构建项目）`;
}

/** 胶囊旁的「立即生成分析」：自动填分析 Prompt 并直接发送 */
async function analyzeNow() {
  if (!analysisTargets.value.length) return;
  const first = analysisTargets.value[0];
  draft.value = `请分析这个${first.kind === "dir" ? "项目" : "文件"}：${first.path}`;
  await send();
}

const canSend = computed(() => draft.value.trim().length > 0 || analysisTargets.value.length > 0);
/** 任务队列：排队 / 停止 / 续跑 */
const queue = useTaskQueueStore();
/** ✕ 关掉「继续上次任务」气泡：按任务 id 记住，换一个新中断任务会重新出现 */
const resumeDismissedFor = ref<number | null>(null);
const canResume = computed(() => {
  const t = queue.resumable;
  return !dev.busy && !!t && resumeDismissedFor.value !== t.id;
});

/**
 * 等待计时：dev.busy 或发送前置一开始就走表，每秒 +1；收工归零。
 * 超过 30 秒按当前真实阶段补充说明；未收到模型内容时给出停止/换模型建议，
 * 不再把模型等待误报成工具链仍在运行。
 */
const busySec = ref(0);
let busyTicker: ReturnType<typeof setInterval> | null = null;
/**
 * 发送瞬间立即亮出阶段提示：总控 brainOnly 意图解析、检查点与任务准备期间
 * dev.busy 尚未置位，由 sending 覆盖这段前置；busy 接棒后自动交棒。
 */
const sending = ref(false);
/** 等待文案必须反映真实阶段，不能让所有前置/首字等待都长期停在「深度思考」。 */
const busyText = computed(() => {
  if (dev.streamSeenText) return "正在极速生成中";
  if (dev.reasonSeen) return "模型正在思考，思路会持续显示";
  if (sending.value && !dev.busy) return "正在理解需求并启动任务";
  return "任务已启动，等待模型返回内容";
});
const slowText = computed(() => {
  if (sending.value && !dev.busy) return "准备时间较长，可在右侧执行日志查看当前步骤";
  if (dev.streamSeenText) return "内容仍在生成，可随时停止";
  if (dev.reasonSeen) return "仍在接收思考内容；等待正文时可停止重试";
  return "仍未收到模型内容，可停止后切换模型重试";
});
/**
 * 疑似卡死兜底（真机 P0-2 提示侧）：超过 120 秒仍没有任何正文增量，
 * 说明模型可能陷在思考链路里空转（熔断会兜底，但用户需要更早、更显眼的出口）。
 * 单独抽 computed 是为了让模板能同时改样式并亮出「立即停止」按钮。
 */
const stuckHard = computed(
  () => (dev.busy || sending.value) && busySec.value >= 120 && !dev.streamSeenText,
);
/** 疑似卡死时的一键停止：复用正常停止链路（取消排队 + abortTask + 复位状态） */
function stopStuck() {
  if (dev.busy) {
    dev.cancelCurrent("等待超时，用户手动停止");
    return;
  }
  // 前置阶段（sending）尚未进入 busy：直接撤掉提示并取消排队任务
  queue.requestCancel("等待超时，用户手动停止");
  sending.value = false;
}
watch(
  () => dev.busy,
  (busy) => {
    if (busy) sending.value = false;
  },
);
function stopBusyTicker() {
  if (busyTicker !== null) {
    clearInterval(busyTicker);
    busyTicker = null;
  }
}
watch(
  () => dev.busy || sending.value,
  (busy) => {
    stopBusyTicker();
    if (!busy) {
      busySec.value = 0;
      return;
    }
    busySec.value = 0;
    busyTicker = setInterval(() => {
      busySec.value += 1;
    }, 1000);
  },
  { immediate: true },
);
onUnmounted(stopBusyTicker);

/**
 * 尾部渲染：终端只渲染最近 TAIL_LIMIT 行；早期行折叠成一行"前 N 行已折叠"提示。
 * 20 000 字符流式 + 260 行上限下，一次全量 v-for + markdown 解析是主要卡顿源；
 * 压到 120 行后单次 patch 成本降 2 倍以上，且用户滚动查看历史时不会漏关键输出
 * （dev 模式终端历史上 >120 行的场景极罕见，日志早已走 LogDrawer 单独持久化）。
 */
const TAIL_LIMIT = 120;
const tailLimit = TAIL_LIMIT;
/**
 * 中间输出区只展示「聊天流」：用户输入（req）、AI 正文/代码（stream）、思考轨迹（reason）。
 * 系统状态（[CHAT]/[SYS]/[BUILD]/[OS]…）与 ok/warn/err 技术提示一律走右侧【执行日志】，
 * 中间区绝不显示纯文本状态行。
 */
const CENTER_KINDS = new Set<string>(["req", "stream", "reason"]);
/** 历史脏数据兜底：旧会话可能把 [CHAT]/[SYS] 等状态写进可见行，渲染时按前缀丢弃 */
const SYSTEM_LINE_PREFIX =
  /^\[(CHAT|SYS|WARN|ERR|ERROR|TOOL|BUILD|TEAM|API|OS|KNOWLEDGE|QUEUE|ROUTER|FS|PLAN|ASK|RESUME|DONE|MCP|SKILL)\]/i;

/**
 * 底层工具参数异常（JSON Schema 没对上）直接展示太硬核。
 * 渲染层把它改写成人话；原始报错仍完整保留在右侧【执行日志】里可查。
 */
function humanizeToolError(text: string): string {
  const friendly = "⚠️ 主脑构建参数时手滑了，正在进行自我修正…";
  return text
    .replace(
      /上一步失败原因[:：]\s*调用\s*[A-Za-z_][\w.]*\s*时漏传了?\s*[A-Za-z_][\w]*\s*参数\s*[（(]?\s*空参数\s*[）)]?[。.]?/g,
      friendly,
    )
    .replace(
      /调用\s*[A-Za-z_][\w.]*\s*时漏传了?\s*[A-Za-z_][\w]*\s*参数\s*[（(]?\s*空参数\s*[）)]?[。.]?/g,
      friendly,
    )
    .replace(/漏传了?\s*[A-Za-z_][\w]*\s*参数\s*[（(]?\s*空参数\s*[）)]?/g, friendly);
}

const centerLines = computed(() => {
  const rows = dev.lines
    .filter(
      (l) => CENTER_KINDS.has(l.kind) && !SYSTEM_LINE_PREFIX.test((l.text ?? "").trimStart()),
    )
    .map((l) =>
      l.kind === "stream" || l.kind === "reason"
        ? { ...l, text: humanizeToolError(l.text ?? "") }
        : l,
    );
  // 连续两条流式正文完全相同 → 只留第一条。通道重试/降级偶尔会整段重发，
  // store 侧已在写兜底正文前 flush 去重，这里再兜一层渲染保险。
  const out: typeof rows = [];
  for (const row of rows) {
    const prev = out[out.length - 1];
    const cur = (row.text ?? "").trim();
    if (
      row.kind === "stream" &&
      prev &&
      prev.kind === "stream" &&
      cur.length > 0 &&
      cur === (prev.text ?? "").trim()
    ) {
      continue;
    }
    out.push(row);
  }
  return out;
});
const hiddenCount = computed(() => Math.max(0, centerLines.value.length - TAIL_LIMIT));
const tailLines = computed(() =>
  hiddenCount.value > 0 ? centerLines.value.slice(hiddenCount.value) : centerLines.value,
);
/** 当前活跃流式行的稳定 id：模板据此切换 plain/markdown 渲染，避免逐 token 全量重解析 */
const activeStreamId = computed(() => {
  const idx = dev.streamIndex;
  if (idx < 0 || idx >= dev.lines.length) return -1;
  const l = dev.lines[idx];
  return l && l.kind === "stream" ? l.id : -1;
});

/** 顶栏项目名：只显示目录名（完整路径放 Tooltip），避免超长路径把标题挤扁 */
const projectPathLabel = computed(() => {
  const root = project.root;
  if (!root) return "项目目录：发送后自动创建";
  return root.split(/[\\/]/).filter(Boolean).pop() || root;
});

/** 当前模型 / 通道名：像 IDE 一样常驻在输入栏右侧，点击去设置里切换。
 *  自动择优必须显式标注，否则会显示代表通道的具体模型，和手动模式看起来一模一样。 */
const modelLabel = computed(() =>
  dev.gatewayAuto ? "🪄 自动择优" : dev.gateway.model || "自动通道",
);
function openModelSettings() {
  void router?.push("/settings?tab=models");
}

/** 空会话引导：点一条就把需求填进输入框（不直接发送，用户还能改） */
const SUGGESTIONS: Array<{ icon: string; title: string; desc: string }> = [
  { icon: "🧱", title: "做一个桌面小工具", desc: "帮我做一个 Windows 桌面小工具，一键编译成 exe" },
  { icon: "🔍", title: "分析当前项目", desc: "请分析当前项目结构，说明关键实现和可改进点" },
  { icon: "🎨", title: "按截图复刻 UI", desc: "照着这张参考图复刻界面，先提取主色调和圆角" },
  { icon: "🗂", title: "批量处理文件", desc: "帮我批量处理指定目录里的文件：先列出并统计，再按我说的重命名/归类/去重，先预览再执行" },
];
function useSuggestion(s: { desc: string }) {
  draft.value = s.desc;
  void nextTick(() => boxEl.value?.focus());
}

/** 技能胶囊：只显示极简短名，完整标题放到 Tooltip，避免按钮文字被截断 */
const skillLabel = computed(() => {
  if (skills.mode === "auto") return "自动识别";
  const short = skillShortLabel(skills.current);
  return short === "控制台" ? "C++ 控制台" : short;
});
const skillTip = computed(() =>
  skills.mode === "auto" ? "技能：自动识别（按需求 / 代码判断）" : `技能：${skills.currentTitle}`,
);

function clearTerminal() {
  dev.clear();
}

/** 工具菜单里的外部抓取：菜单内显示进行状态，结束后统一收尾 */
async function runScrapling() {
  try {
    await manualScraplingTakeover();
  } finally {
    toolsMenuOpen.value = false;
  }
}

/** 点技能胶囊时：先刷新一次技能列表（让内置升级 / 外部安装立即生效），再展开下拉 */
async function toggleSkillOpen() {
  // 已经打开就直接关（避免多余 IPC）
  if (skillOpen.value) { skillOpen.value = false; return; }
  skillOpen.value = true;
  await skills.refresh();
}

async function chooseSkill(name: string) {
  skillOpen.value = false;
  if (!name) {
    skills.selectAuto();
    return;
  }
  const err = await skills.select(name);
  if (err) dev.log("err", `切换技能失败：${err}`);
}

/**
 * 是否贴在底部（距离底部 ≤ 24px 视为贴底）。
 * 用户手动上滚看历史时不能强行拉回，否则一边看一边被新内容拽走。
 */
const stick = ref(true);
function onOutScroll() {
  const el = outEl.value;
  if (!el) return;
  stick.value = el.scrollHeight - el.scrollTop - el.clientHeight <= 48;
}

/** 末尾行文本长度：流式追加时行数不变、只有 text 变长，必须单独监听它才跟得住 */
const tailLen = computed(() => {
  const arr = centerLines.value;
  if (!arr.length) return 0;
  const last = arr[arr.length - 1].text?.length ?? 0;
  // 流式行不一定是最后一行（工具日志会插到它后面），所以把活跃流式行的长度也算进来，
  // 否则代码往上滚的时候终端不跟手。
  const idx = dev.streamIndex;
  const cur = idx >= 0 && idx < dev.lines.length ? (dev.lines[idx].text?.length ?? 0) : 0;
  return last + cur;
});

/**
 * 贴底滚动（rAF 节流）。
 * 只在「行数变化 / 末行变长」时触发，不做逐 token 回流——scrollHeight 是 reflow 热点，
 * 每 100ms 加一次 rAF 就够，能实时看到最新一行而不卡（2026-11-18 实测：旧逻辑只在
 * 行数变化时滚，流式最后一段长长的文本写完才跳到底，用户以为"卡住了"）。
 */
let scrollRaf = 0;
async function scrollToEnd() {
  if (!stick.value) return;
  if (scrollRaf) return;
  scrollRaf = requestAnimationFrame(async () => {
    scrollRaf = 0;
    await nextTick();
    const el = outEl.value;
    if (el) el.scrollTop = el.scrollHeight;
  });
}
watch([() => centerLines.value.length, tailLen], scrollToEnd);

async function send() {
  const text = draft.value.trim();
  if (!canSend.value) return;
  // dispatch 要先完成意图解析与任务准备才置 busy；sending 先展示真实前置阶段，
  // busy 置位后自动交棒，不再把整段等待统称为「深度思考」。
  sending.value = true;
  const hasTargets = analysisTargets.value.length > 0;
  // 🎨 视觉链路自动接线：附加了图片 + 说「照着做/复刻/仿制」→ 主动提取 UI 设计令牌，
  // 不再依赖用户手点 analyze_ui_style；提取成功即写入 designTokens（生成时强制注入）。
  let autoVisual = "";
  const firstImg = analysisTargets.value.find((t) => isImagePath(t.path));
  if (firstImg && /(照着|复刻|仿制|参考|模仿|一样|按图|照这个|还原)/i.test(text)) {
    try {
      dev.log("sys", "🎨 命中「按图复刻」：自动提取参考图设计令牌…");
      const { setCloneTokens } = await import("../../stores/designTokens");
      const r = await api.analyzeUiStyle(firstImg.path, null);
      if (r.ok && r.tokens) {
        setCloneTokens(r.tokens, r.source);
        autoVisual = `\n\n【参考图视觉特征（自动提取 · 必须严格复刻）】\n${r.tokens.tokensBlock || r.tokens.summary}`;
        dev.log("ok", `🎨 已提取设计令牌：${r.tokens.summary}`);
      } else {
        dev.log("warn", `⚠️ 参考图风格提取未成功：${r.message || "未知原因"}`);
      }
    } catch (e) {
      dev.log("warn", `⚠️ 参考图风格提取异常：${errMsg(e)}（继续按原需求执行）`);
    }
  }
  // 只挂胶囊、没写需求时，用默认分析指令兜底；有需求则把路径作为上下文附在末尾
  const finalText = hasTargets
    ? `${text || "请分析我附加的项目目录/文件，说明整体结构、关键实现与可改进点。"}${analysisContext()}${autoVisual}`
    : text;
  draft.value = "";
  analysisTargets.value = [];
  // 发新需求就重新贴底：以前若上翻过内容，stick=false 会一直不跟随，
  // 流式正文只能往下堆、看不到新行（用户报「代码向下出不是向上」）。
  stick.value = true;
  // 与主界面走同一条入口（以前这里直接 dispatch，导致开发者模式下 @员工 完全失效：
  // 实测 `@值班` 被当成闲聊交给总控，员工岗位一个都没动 —— 真机 r39 抓到的 bug）：
  //   ① @员工 指令 → 员工体系（解析 → 岗位动作/流水线 → 回执）；
  //   ② 其余 → 总控分类派发。
  // @员工 与 dispatch 都可能在置 dev.busy 之前 reject（IPC 失败 / 意图解析抛错）：
  // 没有 try/finally 兜底时 688 行永不可达，sending 永久为 true，「深度思考」提示卡死、
  // busyTicker 无限走字。finally 里统一收占位（busy 已接棒时不重复清，避免提前收掉）。
  try {
    if (finalText.startsWith("@")) {
      const employee = useEmployeeStore();
      const handled = await employee.runEmployeeCommand(finalText);
      if (handled) {
        if (employee.lastResult) dev.log("ok", employee.lastResult);
        return;
      }
    }
    // 开发者模式的发送同样先过总控（分类 → 派发 API 流水线）
    await useOrchestratorStore().dispatch(finalText);
  } catch (e) {
    dev.log("err", `⚠️ 派发失败：${errMsg(e)}`);
  } finally {
    if (!dev.busy) sending.value = false;
  }
}

/** 忙时点圆形按钮 = 停止当前任务（并取消排队中的任务） */
function onPrimaryAction() {
  if (dev.busy) {
    dev.cancelCurrent();
    return;
  }
  void send();
}

function onKeydown(e: KeyboardEvent) {
  // 中文输入法组词期间（isComposing=true）的回车/Tab 是「确认候选词」，绝不能触发
  // 发送或插入候选，否则半截拼音会被当成需求派发且草稿被清空（与 MainLayout 主输入框口径一致）。
  if (e.isComposing) return;
  // @ 候选面板打开时：↑↓ 选择、Enter/Tab 插入、Esc 取消（不能顺手把需求发出去）
  if (mentionOpen.value && mentionList.value.length) {
    const total = mentionList.value.length;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      mentionIdx.value = (mentionIdx.value + 1) % total;
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      mentionIdx.value = (mentionIdx.value - 1 + total) % total;
      return;
    }
    if (e.key === "Enter" || e.key === "Tab") {
      e.preventDefault();
      const m = mentionList.value[mentionIdx.value];
      if (m) chooseMention(m);
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      closeMention();
      return;
    }
  }
  // Enter 发送，Shift+Enter 换行（终端习惯）
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    void send();
  }
}

/** 聊天流里的路径胶囊：图片内联展开，文本走只读面板，其它文件交给系统默认程序 */
async function onOutClick(e: MouseEvent) {
  const target = e.target as HTMLElement | null;
  // 代码卡片右上角的复制：直接拷当前卡片里的 code 文本
  const copyBtn = target?.closest?.(".code-copy") as HTMLElement | null;
  if (copyBtn) {
    e.preventDefault();
    e.stopPropagation();
    const code = copyBtn.closest("pre.code-card")?.querySelector("code")?.textContent ?? "";
    if (!code) {
      toast.push("这段代码还没生成完，稍后再复制", 2200);
      return;
    }
    let copied = false;
    try {
      await navigator.clipboard.writeText(code);
      copied = true;
    } catch {
      // WebView2 权限/非安全上下文时 clipboard API 会失败：用 execCommand 兜底，
      // 再失败就明确提示，绝不静默——否则用户只会看到「按钮没反应」。
      try {
        const ta = document.createElement("textarea");
        ta.value = code;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        copied = document.execCommand("copy");
        document.body.removeChild(ta);
      } catch {
        copied = false;
      }
    }
    if (!copied) {
      toast.push("复制失败：当前环境不允许访问剪贴板", 2800);
      return;
    }
    copyBtn.classList.add("copied");
    toast.push("✅ 已复制代码", 1600);
    setTimeout(() => copyBtn.classList.remove("copied"), 1200);
    return;
  }
  const el = target?.closest?.("[data-file-path]") as HTMLElement | null;
  if (!el) return;
  e.preventDefault();
  e.stopPropagation();
  const path = el.getAttribute("data-file-path") || "";
  if (!path) return;
  if (isImagePath(path)) {
    await toggleInlineImage(el, path);
    return;
  }
  if (isTextPath(path)) {
    void filePreview.show(path);
    return;
  }
  try {
    await api.openLocalPath(path);
  } catch (err) {
    toast.push(`打开失败：${errMsg(err)}`, 4000);
  }
}

/** 图片路径点击：在聊天流里就地展开缩略图；再次点击收起。
 *  点缩略图 → 打开全屏 Lightbox（走全局 FilePreviewHost）。 */
async function toggleInlineImage(link: HTMLElement, path: string) {
  const holder = link.parentElement;
  if (!holder) return;
  const existing = holder.querySelector(":scope > .inline-file-preview");
  if (existing) {
    existing.remove();
    return;
  }
  try {
    const p = await api.previewLocalFile(path);
    if (!p.dataUrl) {
      void filePreview.show(path);
      return;
    }
    const wrap = document.createElement("span");
    wrap.className = "inline-file-preview";
    const img = document.createElement("img");
    img.src = p.dataUrl;
    img.alt = p.name;
    img.title = "点击全屏查看";
    img.addEventListener("click", (ev) => {
      ev.stopPropagation();
      void filePreview.show(path);
    });
    wrap.appendChild(img);
    holder.appendChild(wrap);
  } catch (err) {
    toast.push(`预览失败：${errMsg(err)}`, 4000);
  }
}

/* —— @ 召唤候选：输入框里敲 @ 就地列出员工（用户报「@ 自动弹出列表，不然就自动」）—— */
const emp = useEmployeeStore();
const expertsStore = useExpertsStore();

/** 领域专家 → @ 候选（映射成 EmployeeMeta-like：aliases=[slug] 让 @legal 可匹配，kind=expert） */
function expertToMention(e: ExpertMeta): EmployeeMeta {
  return {
    id: `expert:${e.slug}`,
    name: e.name,
    kind: "expert",
    role: e.division,
    sub: e.description,
    layer: "L2",
    aliases: [e.slug],
  };
}

/**
 * 领域专家候选（按任务适配排序）：
 * - 有前缀：slug/中文名前缀命中 > 包含命中；
 * - 无前缀：按草稿关键词命中 description 打分，最相关专家排前（任务适配）。
 */
function expertPoolCandidates(prefix: string): EmployeeMeta[] {
  const experts = expertsStore.experts;
  if (!experts.length) return [];
  const q = prefix.trim().toLowerCase();
  const draftText = draft.value.toLowerCase();
  const scored: Array<{ m: EmployeeMeta; score: number }> = [];
  for (const e of experts) {
    const slug = e.slug.toLowerCase();
    const name = e.name.toLowerCase();
    const desc = e.description.toLowerCase();
    let score = 0;
    if (q) {
      if (slug.startsWith(q) || name.startsWith(q)) score = 100;
      else if (slug.includes(q) || name.includes(q)) score = 50;
      else if (desc.includes(q)) score = 10;
      else continue; // 有前缀但不命中，跳过
    } else {
      for (const raw of e.description.split(/[，。、；：\s（）()/]/)) {
        const k = raw.trim().toLowerCase();
        if (k.length >= 2 && draftText.includes(k)) score += 1;
      }
    }
    scored.push({ m: expertToMention(e), score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, 8).map((x) => x.m);
}

const mentionOpen = ref(false);
const mentionList = ref<EmployeeMeta[]>([]);
const mentionIdx = ref(0);
/** @ 字符在 draft 里的下标：插入时用它替换用户已敲的半截 token */
const mentionStart = ref(-1);

function refreshMention() {
  const el = boxEl.value;
  const caret = el?.selectionStart ?? draft.value.length;
  const before = draft.value.slice(0, caret);
  const token = activeMentionToken(before);
  if (token === null) {
    closeMention();
    return;
  }
  mentionStart.value = before.lastIndexOf("@");
  // 名册没加载过就懒加载一次，回来再算候选（首屏不为一个 @ 去拉注册表）
  if (!emp.loaded) {
    void emp.loadEmployees().then(() => {
      if (mentionOpen.value) refreshMention();
    });
  }
  const list = mentionCandidates(before, emp.all, 8);
  // 追加领域专家候选（懒加载 + 按任务适配排序）：岗位员工在前、领域专家在后
  if (!expertsStore.loaded) {
    void expertsStore.load().then(() => {
      if (mentionOpen.value) refreshMention();
    });
  }
  const expertList = expertPoolCandidates(token);
  mentionList.value = [...list, ...expertList];
  mentionIdx.value = 0;
  mentionOpen.value = mentionList.value.length > 0;
}

function closeMention() {
  mentionOpen.value = false;
  mentionList.value = [];
  mentionIdx.value = 0;
}

/** 选中一位：把「@ + 已敲的前缀」整段替换成规范 token + 空格，光标落在后面 */
function chooseMention(m: EmployeeMeta) {
  const el = boxEl.value;
  const caret = el?.selectionStart ?? draft.value.length;
  const at = mentionStart.value >= 0 ? mentionStart.value : draft.value.lastIndexOf("@");
  if (at < 0) {
    closeMention();
    return;
  }
  const token = `@${mentionToken(m)} `;
  draft.value = draft.value.slice(0, at) + token + draft.value.slice(caret);
  closeMention();
  void nextTick(() => {
    const pos = at + token.length;
    el?.focus();
    el?.setSelectionRange(pos, pos);
  });
}

/* —— 输入框左侧两颗入口的动作（＋ 添加 / 🛡 权限）—— */
async function onAdd(kind: "new" | "dir" | "file" | "image") {
  addMenuOpen.value = false;
  // 新建项目：交回 MainLayout（它持有 NewProjectPopover 与项目切换逻辑）
  if (kind === "new") {
    window.dispatchEvent(new CustomEvent("wte:new-project"));
    return;
  }
  if (kind === "dir") await pickAnalysisDir();
  else if (kind === "file") await pickAnalysisFile();
  else await pickAnalysisImage();
}
function onDocClick() {
  skillOpen.value = false;
  addMenuOpen.value = false;
  toolsMenuOpen.value = false;
  dockOpen.value = false;
  if (dockHideTimer) {
    clearTimeout(dockHideTimer);
    dockHideTimer = null;
  }
  closeMention();
}

/** 全局 Esc：提问面板打开时跳过本轮 ask_user，否则关闭所有菜单 */
function onDocKeydown(e: KeyboardEvent) {
  if (e.key === "Escape" && dev.askUserPending) {
    skipAsk();
    return;
  }
  if (e.key === "Escape") {
    if (mentionOpen.value) closeMention();
    else if (addMenuOpen.value) addMenuOpen.value = false;
    else if (toolsMenuOpen.value) toolsMenuOpen.value = false;
  }
}

/**
 * 四色通道状态圆球（「开发」栏最右）。
 * 语义（用户 2026-11-26 拍板）：免费池不通=黄，兜底网页 AI 不通=蓝，API 不通=红，全通=绿。
 * 实时：挂载即查一次，之后每 8 秒刷新；网关探活失败 = 免费池不通。
 */
type ChannelHealth = "green" | "yellow" | "blue" | "red";
const channelHealth = ref<ChannelHealth>("green");
const channelTip = ref("通道状态：全部在线");
let channelTimer: ReturnType<typeof setInterval> | null = null;

async function refreshChannelHealth() {
  let freeOk = false;
  let hasPrivate = false;
  let apiOk = true; // 没配私有源不算「不通」，不误报红
  try {
    const h = await api.gatewayProviderHealth();
    const ps = h?.providers ?? [];
    const healthy = (p: ProviderHealthItem) =>
      p.state !== "degraded" && !p.budget_exhausted && p.score !== null;
    freeOk = ps.some((p) => !p.private && healthy(p));
    hasPrivate = ps.some((p) => p.private);
    if (hasPrivate) apiOk = ps.some((p) => p.private && healthy(p));
  } catch {
    freeOk = false;
  }
  const agent = useAgentStore();
  const webDown =
    agent.captchaPending ||
    /(网页不可用|网页状态异常|网页被风控|网页 45 秒无响应|站点均限流)/.test(agent.status || "");

  // 用户 2026-12-04：状态球原先一律按「免费池不通 / 全部在线」口径展示，容易让用户以为正走免费池。
  // 改成「当前激活通道」优先：正在用自己的 API 时，圆球反映 API 通道健康，免费池只作后备提示。
  const onOwnApi = !dev.onFreePool;
  if (onOwnApi) {
    channelHealth.value = apiOk ? "green" : "red";
    channelTip.value = apiOk
      ? freeOk
        ? "你的 API 在线 · 本地免费池后备正常"
        : "你的 API 在线 · 本地免费池未启动（仅后备，不影响当前通道）"
      : "API 通道不通（请检查 Base URL / Key / 模型名）";
    return;
  }
  if (!apiOk) {
    channelHealth.value = "red";
    channelTip.value = "API 通道不通";
  } else if (!freeOk) {
    channelHealth.value = "yellow";
    channelTip.value = "本地免费池不通（当前线路是免费池，请检查本地网关）";
  } else if (webDown) {
    channelHealth.value = "blue";
    channelTip.value = "兜底网页 AI 不通";
  } else {
    channelHealth.value = "green";
    channelTip.value = "全部通道在线";
  }
}

onMounted(() => {
  void skills.ensure();
  // 原生 WebView2 永远盖在 HTML 之上：进入终端时再硬隐藏一次中间网页，
  // 避免从专业模式切过来 / 冷启动恢复时，DeepSeek 网页压住底部模型芯片与输入框
  // （表现为「当前模型提示只有半截」）。modeHidden 让后续 bounds 自检也不再把它拉回来。
  try {
    const wc = useWebchatStore();
    wc.modeHidden = true;
    void wc.hardHideWebview();
    void wc.applyVisibility();
  } catch {
    /* webchat store 未就绪：MainLayout 的 dev.enabled watcher 兜底 */
  }
  // 芯片必须反映真实激活通道：设置页保存时本组件已被 v-if 卸载，
  // wte:brain-config-updated 事件收不到；不在这里重读一次，回到工作台就会一直显示旧模型
  //（用户看到的「换不了模型，手动/自动都一样」）。
  void dev.loadGateway();
  void refreshChannelHealth();
  channelTimer = setInterval(() => void refreshChannelHealth(), 8000);
  document.addEventListener("click", onDocClick);
  document.addEventListener("keydown", onDocKeydown);
  // 设置页保存模型/通道后立即刷新芯片与请求通道（否则要重开开发者模式才生效）
  window.addEventListener("wte:brain-config-updated", onBrainConfigUpdated);
});
onUnmounted(() => {
  if (channelTimer) clearInterval(channelTimer);
  document.removeEventListener("click", onDocClick);
  document.removeEventListener("keydown", onDocKeydown);
  window.removeEventListener("wte:brain-config-updated", onBrainConfigUpdated);
  voice.stop(); // 离开开发者终端时停止收音（统一内核，避免残留监听）
});

function onBrainConfigUpdated() {
  void dev.loadGateway();
}
</script>

<template>
  <div class="dev" :data-accent="accentScheme">
    <div class="dev-head">
      <span v-if="false" class="traffic" aria-label="流式输出配色切换" title="点击切换中间流式输出的文字颜色">
        <button
          v-for="d in ACCENT_DOTS"
          :key="d.key"
          class="tl-btn"
          :class="{ active: accentScheme === d.key }"
          :style="{ '--dot-color': d.color, '--dot-glow': d.glow }"
          :aria-label="`流式输出颜色：${d.key === 'green' ? '绿色' : d.key === 'white' ? '白色' : '蓝色'}`"
          @click="setAccent(d.key)"
        >
          <i class="tl" />
        </button>
      </span>
      <span class="title"><span class="title-prompt" aria-hidden="true">❯</span>WebToExeLhm Agent</span>
      <span class="api-badge">API</span>
      <span class="path" :title="project.root || '尚未创建项目目录'">
        {{ projectPathLabel }}
      </span>
      <!-- 会话状态：空闲 / 生成中（IDE 式常驻状态位） -->
      <span class="head-state" :class="{ live: dev.busy }">
        <i class="state-dot" aria-hidden="true" />{{ dev.busy ? "生成中" : "就绪" }}
      </span>
      <!-- 四色通道状态圆球：免费池黄 / 网页AI蓝 / API红 / 全通绿，实时刷新 -->
      <span
        class="chan-dot"
        :class="channelHealth"
        :title="channelTip"
        :aria-label="channelTip"
        role="status"
      ></span>
    </div>

    <!-- P1-1 熔断自愈出口：budget / no_progress 熔断后先停在这里让用户选续跑方式，
         不再默默回退重跑（那只会把同一份上下文再烧一遍）。 -->
    <div v-if="dev.circuitBreaker" class="breaker-bar" role="alert">
      <span class="bz-ico">🧯</span>
      <div class="bz-main">
        <div class="bz-title">{{ dev.circuitBreaker.title }}</div>
        <div class="bz-detail" :title="dev.circuitBreaker.cause || dev.circuitBreaker.detail">
          {{ dev.circuitBreaker.detail }}
          <span v-if="dev.circuitBreaker.cause" class="bz-cause">· {{ dev.circuitBreaker.cause.slice(0, 80) }}</span>
        </div>
      </div>
      <div class="bz-acts">
        <button class="bz-btn" title="只先完成最小可运行闭环，做完再逐步加功能" @click.stop="dev.retryNarrowed()">
          缩小范围重试
        </button>
        <button class="bz-btn" title="免费池 ⇄ 你的 API 互换一条推理通道后再跑" @click.stop="dev.retryWithAnotherChannel()">
          换模型/通道
        </button>
        <button class="bz-btn" title="保留已落盘成果，从最近检查点继续" @click.stop="dev.retryFromCheckpoint()">
          检查点续跑
        </button>
        <button class="bz-x" title="关闭出口条（自己改输入）" @click.stop="dev.dismissCircuitBreaker()">×</button>
      </div>
    </div>

    <!-- 输出区：流式内容按 Markdown 渲染（代码块走 highlight.js 高亮），状态行保持终端小字。
         v-for 用稳定 lineId（避免 MAX_LINES splice 后整列表 patch）；正在写入的 stream 行走
         纯文本渲染（无 markdown / 无 hljs），流结束后下一次渲染自动切回 markdown 版本。 -->
    <div ref="outEl" class="dev-out" @click="onOutClick" @scroll.passive="onOutScroll">
      <!-- 空会话引导：像 IDE 一样给出可以立刻开始的方向，点击只填入输入框 -->
      <div v-if="!centerLines.length && !dev.busy && !sending" class="dev-empty" @click.stop>
        <div class="empty-avatar" aria-hidden="true">W</div>
        <h2>今天想构建点什么？</h2>
        <p>描述需求，我会拆解任务、写代码、编译并验收。</p>
        <div class="empty-grid">
          <button v-for="s in SUGGESTIONS" :key="s.title" class="empty-card" @click="useSuggestion(s)">
            <span class="ec-ico" aria-hidden="true">{{ s.icon }}</span>
            <span class="ec-title">{{ s.title }}</span>
            <span class="ec-desc">{{ s.desc }}</span>
          </button>
        </div>
      </div>
      <!-- 时间脊柱：节点 / 当前节点发光 / 旧正文折叠 / 思考折叠条，全部画在 DevTimeline 里。
           滚动容器、点击代理、自动滚底仍在这个 .dev-out 上。 -->
      <DevTimeline
        class="dev-flow"
        :lines="tailLines"
        :hidden-count="hiddenCount"
        :tail-limit="tailLimit"
        :busy="dev.busy"
        :expanded-reasons="expandedReasons"
        @toggle-reason="toggleReason"
      >

      <!-- 主脑 ask_user 澄清面板：工具循环内提问时出现，选项 + 自由输入 + 跳过 -->
      <div v-if="dev.askUserPending" class="ask-panel" @click.stop>
        <div class="ask-head">
          <span class="ask-badge">主脑提问</span>
          <button class="ask-skip" title="跳过本轮提问（Esc）" @click="skipAsk">跳过</button>
        </div>
        <p class="ask-q">{{ dev.askUserQuestion }}</p>
        <div v-if="dev.askUserOptions.length" class="ask-options">
          <button
            v-for="(opt, i) in dev.askUserOptions"
            :key="i"
            class="ask-opt"
            @click="pickAskOption(opt)"
          >
            {{ opt }}
          </button>
        </div>
        <div class="ask-free">
          <input
            v-model="askDraft"
            class="ask-input"
            type="text"
            placeholder="或直接输入你的回答…"
            @keydown="onAskKeydown"
          />
          <button class="ask-submit" :disabled="!askDraft.trim()" @click="submitAsk">提交</button>
        </div>
      </div>
      </DevTimeline>
    </div>

    <!-- 项目系统终端（默认隐藏，左栏「系统终端」或 Ctrl+` 打开）：
         挪到对话框上方——真实 OS shell 与 AI 对话面板分离，但不再把对话框顶离底边 -->
    <TerminalPanel v-if="layout.showTerminal" />

    <!-- 底部指令框：深色圆角 Composer（＋ / 项目 / 技能 / 全部允许 / ⋯ → 三模式切换 → 圆形发送） -->
    <div class="composer-wrap">
      <!-- 续跑气泡：悬浮在输入框上方，不占布局高度；左侧 ↻ 继续/重做，右侧 ✕ 关掉气泡内关闭
           （任务本身不删，换新中断任务会重新出现） -->
      <div v-if="canResume" class="queue-hint" role="group" aria-label="继续上次任务">
        <button class="resume-btn" title="从中断处继续上一个任务" @click.stop="dev.resumeLast()">
          <span class="resume-ico" aria-hidden="true">↻</span>
          <span class="resume-txt">继续上次任务</span>
        </button>
        <button
          class="queue-hint-x"
          title="关闭提示（任务不会被删除，之后仍可继续）"
          aria-label="关闭继续上次任务提示"
          @click.stop="resumeDismissedFor = queue.resumable?.id ?? null"
        >
          ✕
        </button>
      </div>
      <!-- 阶段提示：需求准备 / 等待首段 / 思考链 / 正文分别如实展示；
           超过 30 秒给出可执行的停止与换模型建议，不再笼统声称工具链仍在运行。 -->
      <div
        v-if="dev.busy || sending"
        class="gen-hint"
        :class="{ thinking: !dev.streamSeenText, stuck: stuckHard }"
      >
        <span class="wand">{{ dev.streamSeenText ? "🪄" : "🧠" }}</span>
        <span>{{ busyText }}</span>
        <span class="elapsed" :title="`已等待 ${busySec} 秒`">{{ busySec }}s</span>
        <span v-if="queue.pending.length" class="queue-count">· 已排队 {{ queue.pending.length }}</span>
        <span v-if="stuckHard" class="slow-note">· 超过 2 分钟仍无正文，疑似卡死，建议立即停止后换模型</span>
        <span v-else-if="busySec >= 30" class="slow-note">· {{ slowText }}</span>
        <button v-if="stuckHard" class="stuck-stop" title="立即停止本轮生成" @click.stop="stopStuck">
          ⏹ 立即停止
        </button>
        <span class="dots"><i>.</i><i>.</i><i>.</i></span>
      </div>
      <div class="composer" :class="{ busy: dev.busy }" @click.stop>
        <!-- 本次操作目标胶囊：＋ 里选的项目目录/文件挂在这里；只声明作用对象，不改变当前构建项目 -->
        <div v-if="analysisTargets.length" class="ctx-bar">
          <div v-for="t in analysisTargets" :key="t.path" class="ctx-pill" :title="t.path">
            <!-- 缩略图/图标 + 文件名都可点：图片放大、文本只读面板 -->
            <button class="ctx-main" :title="`点击预览：${t.path}`" @click.stop="openTarget(t)">
              <img v-if="thumbs[t.path]" class="ctx-thumb" :src="thumbs[t.path]" alt="" />
              <span v-else class="ctx-ico">{{ t.kind === "dir" ? "📂" : "📄" }}</span>
              <span class="ctx-name">{{ t.name }}</span>
            </button>
            <button class="ctx-run" title="按这个目标立即生成分析并发送" @click.stop="analyzeNow">
              🔍 立即生成分析
            </button>
            <button class="ctx-x" title="移除这个操作目标" @click.stop="removeAnalysisTarget(t.path)">✕</button>
          </div>
        </div>
        <textarea
          ref="boxEl"
          v-model="draft"
          class="box"
          rows="2"
          :placeholder="dev.busy ? '当前任务执行中，输入后回车可加入队列…' : '输入需求直接回车发送…（打 @ 召唤员工）'"
          @keydown="onKeydown"
          @input="refreshMention"
          @click="refreshMention"
          @keyup="refreshMention"
          @paste="onPaste"
        />
        <!-- @ 召唤候选：紧跟输入框弹出，↑↓ 选择、Enter/Tab 插入、Esc 取消 -->
        <div v-if="mentionOpen && mentionList.length" class="pop mention-pop" @click.stop>
          <div class="pop-head">@ 召唤员工（↑↓ 选择 · Enter 插入 · Esc 取消）</div>
          <button
            v-for="(m, i) in mentionList"
            :key="m.id"
            class="pop-item"
            :class="{ active: i === mentionIdx }"
            :title="`@${mentionToken(m)} · ${m.role || m.sub || ''}`"
            @click.stop="chooseMention(m)"
          >
            <span class="mention-name">@{{ mentionToken(m) }}</span>
            <span class="mention-sub">{{ m.sub || m.role || "" }}</span>
          </button>
        </div>
        <!-- 极简工具条（V8.5）：不再有悬停工具岛。
             左起：＋ 添加（目录/文件/图片）→ 🛡 权限三档 → 🐑/💰 计费 → 💡 提示词；
             右侧：📷 截图 → 🎤 语音 → 发送/停止。其余低频入口全在下方气泡坞。 -->
        <div class="bar">
          <div class="bar-left">
            <!-- ⋯ 多按钮：底部工具栏（原气泡坞）收进这里，点开向右展开，5 秒无操作自动收起 -->
            <button
              class="icon more"
              :class="{ open: dockOpen }"
              title="工具栏：展开/收起底部工具（自动收起）"
              aria-label="工具栏"
              @click.stop="toggleDock(); addMenuOpen = false; toolsMenuOpen = false"
            >
              <svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor" aria-hidden="true">
                <circle cx="5" cy="5" r="1.7" />
                <circle cx="12" cy="5" r="1.7" />
                <circle cx="19" cy="5" r="1.7" />
                <circle cx="5" cy="12" r="1.7" />
                <circle cx="12" cy="12" r="1.7" />
                <circle cx="19" cy="12" r="1.7" />
                <circle cx="5" cy="19" r="1.7" />
                <circle cx="12" cy="19" r="1.7" />
                <circle cx="19" cy="19" r="1.7" />
              </svg>
            </button>
            <div class="mini-wrap">
              <button
                class="icon plus"
                :class="{ open: addMenuOpen }"
                title="添加：新建项目 / 打开目录 / 打开文件 / 选择图片"
                aria-label="添加"
                @click.stop="addMenuOpen = !addMenuOpen; toolsMenuOpen = false; dockOpen = false"
              >
                ＋
              </button>
              <div v-if="addMenuOpen" class="mini-pop">
                <div class="mini-head">添加本次操作目标</div>
                <button class="mini-item" @click.stop="onAdd('new')">➕ 新建项目</button>
                <button class="mini-item" @click.stop="onAdd('dir')">📂 打开目录</button>
                <button class="mini-item" @click.stop="onAdd('file')">📄 打开文件</button>
                <button class="mini-item" @click.stop="onAdd('image')">🖼️ 选择图片</button>
              </div>
            </div>
            <!-- 低频终端工具、权限三档与调试入口统一收进「🛡」，主工具条只留高频动作 -->
            <div class="mini-wrap">
              <button
                class="icon tools"
                :class="{ open: toolsMenuOpen }"
                title="权限与工具"
                aria-label="权限与工具"
                @click.stop="toolsMenuOpen = !toolsMenuOpen; addMenuOpen = false"
              >
                <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z" />
                </svg>
              </button>
              <div v-if="toolsMenuOpen" class="mini-pop tools-pop" @click.stop>
                <div class="mini-head">终端工具</div>
                <button class="mini-item" @click.stop="clearTerminal(); toolsMenuOpen = false">
                  🧹 清空终端输出
                </button>
                <button
                  class="mini-item"
                  @click.stop="layout.requestOpenHubTab('multiend'); toolsMenuOpen = false"
                >
                  📡 多端协同
                </button>
                <button class="mini-item" :disabled="scraplingBusy" @click.stop="runScrapling">
                  🕷️ 外部引擎抓取{{ scraplingBusy ? "（进行中…）" : "" }}
                </button>
                <button
                  v-if="isDev"
                  class="mini-item"
                  @click.stop="toggleTestUnlimited(); toolsMenuOpen = false"
                >
                  🧪 测试不限流：{{ testUnlimited ? "已开启" : "已关闭" }}
                </button>
                <div class="mini-head">权限（当前：{{ permLabel }}）</div>
                <button
                  v-for="p in PERM"
                  :key="p.id"
                  class="mini-item perm-item"
                  :class="{ on: dev.runPermission === p.id, warn: p.id === 'full' }"
                  @click.stop="setPermLevel(p.id); toolsMenuOpen = false"
                >
                  <span class="perm-name">{{ p.label }}</span>
                  <span class="perm-tip">{{ p.tip }}</span>
                </button>
              </div>
            </div>
            <!-- 当前权限常驻显示（IDE 式状态芯片），点一下就是修改权限 -->
            <button
              class="perm-chip"
              :class="{ warn: dev.runPermission === 'full' }"
              :title="`当前权限：${permLabel} · 点击修改`"
              @click.stop="toolsMenuOpen = !toolsMenuOpen; addMenuOpen = false"
            >{{ permLabel }}</button>
          </div>

          <div class="bar-right">
            <!-- 当前模型 / 通道：常驻显示，点击去设置切换 -->
            <button
              class="model-chip"
              :title="`当前模型：${modelLabel} · 点击切换`"
              @click.stop="openModelSettings"
            >
              <span class="mc-dot" aria-hidden="true" />
              <span class="mc-name">{{ modelLabel }}</span>
            </button>
            <!-- 忙时：有内容可「排队」，圆形按钮变「停止」 -->
            <button
              v-if="dev.busy"
              class="queue-btn"
              :disabled="!canSend"
              title="当前任务结束后执行（Enter）"
              @click.stop="send"
            >
              排队
            </button>
            <button
              class="icon shot"
              title="截图：抓一张当前屏幕，路径自动填进输入框"
              aria-label="截图到输入框"
              @click.stop="shotToDraft"
            >
              📷
            </button>
            <button
              class="icon mic"
              :class="{ active: listening }"
              :title="listening ? '正在收音…点击停止' : '语音输入（说一句，转成文字填进输入框）'"
              aria-label="语音输入"
              @click.stop="toggleMic"
            >
              🎤
            </button>
            <button
              class="send"
              :class="{ stop: dev.busy }"
              :disabled="!dev.busy && !canSend"
              :title="dev.busy ? '停止当前任务' : '发送（Enter）'"
              @click.stop="onPrimaryAction"
            >
              <svg v-if="!dev.busy" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M12 19V5M5 12l7-7 7 7" />
              </svg>
              <svg v-else viewBox="0 0 24 24" width="14" height="14" fill="currentColor">
                <rect x="6" y="6" width="12" height="12" rx="2" />
              </svg>
            </button>
          </div>
        </div>

        <!-- ＋ 菜单已并入工具岛（＋ 文件·文件夹 → 目录 / 文件 / 图片），这里不再重复一份 -->
        <div v-if="skillOpen" class="pop skill-pop" @click.stop>
          <div class="pop-head">技能 / 目标语言</div>
          <div class="skill-search">
            <input
              v-model="skillKeyword"
              type="text"
              placeholder="搜索技能 / 语言 / 专题…"
              spellcheck="false"
              @keydown.esc.prevent="skillKeyword = ''"
            />
            <button v-if="skillKeyword" class="skill-clear" title="清空搜索" @click="skillKeyword = ''">✕</button>
          </div>
          <button class="pop-item" :class="{ active: skills.mode === 'auto' }" @click="chooseSkill('')">
            自动识别（按需求 / 代码判断）
          </button>
          <button
            v-for="s in skillFiltered"
            :key="s.name"
            class="pop-item skill-item"
            :class="{ active: skills.mode === 'manual' && skills.current === s.name }"
            @click="chooseSkill(s.name)"
          >
            <span class="skill-name">{{ s.title || s.name }}</span>
            <span v-if="skillVersionLabel(s)" class="skill-ver">{{ skillVersionLabel(s) }}</span>
          </button>
          <div v-if="!skillFiltered.length" class="skill-empty">没有匹配的技能，换个词试试</div>
        </div>
        <!-- 底部工具栏：原气泡坞收进「⋯」，点开从 ⋯ 向右展开成一枚气泡，
             5 秒无操作自动淡出收起（全局 mousemove 续命），再点 ⋯ 或点窗口其它处收进气泡 -->
        <div v-if="dockOpen" class="dock-pop" @click.stop>
          <FloatingDock />
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* 终端外壳：极深灰底 + 一圈细发光内边框，长时间盯屏更护眼 */
.dev {
  position: relative;
  /* min-height:0 + overflow:hidden 必须留着：flex 子项默认 min-height:auto，
     流式正文一长就会把 .dev 撑得比中栏还高，底部输入框被顶出可视区（用户报「出代码对话框就没了」） */
  flex: 1; min-height: 0; min-width: 0; display: flex; flex-direction: column;
  overflow: hidden; container-type: inline-size;
  /* 外壳配色走令牌：深空底 + 一圈常规描边（发光只留给脊柱上的当前节点） */
  background: var(--surface-0); color: var(--t1);
  font-family: var(--font-mono);
  /* 对话正文使用系统 UI 字体（中文更好读），代码 / 状态位仍走等宽 */
  --chat-sans: -apple-system, "Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", "PingFang SC", system-ui, sans-serif;
  box-shadow: inset 0 0 0 1px var(--line);
}
.dev-head {
  position: relative;
  display: flex; align-items: center; gap: 12px;
  padding: 14px 20px; border-bottom: 1px solid var(--line); background: var(--surface-1);
}
/* P1-1 熔断自愈出口条：极客金警示 + 三个可选续跑动作 */
.breaker-bar {
  display: flex; align-items: flex-start; gap: 8px;
  padding: 8px 12px; flex-shrink: 0;
  background: color-mix(in srgb, var(--c-gold) 10%, transparent);
  border-bottom: 1px solid color-mix(in srgb, var(--c-gold) 35%, transparent);
  color: var(--c-gold); font-size: 12px; line-height: 1.5;
}
.bz-ico { flex-shrink: 0; font-size: 14px; }
.bz-main { flex: 1; min-width: 0; }
.bz-title { font-weight: 700; }
.bz-detail { opacity: 0.85; word-break: break-word; }
.bz-cause { opacity: 0.6; }
.bz-acts { display: flex; align-items: center; gap: 6px; flex-shrink: 0; flex-wrap: wrap; justify-content: flex-end; }
.bz-btn {
  all: unset; cursor: pointer; padding: 3px 9px; border-radius: 6px;
  font-size: 11.5px; font-weight: 600; white-space: nowrap;
  color: #1a1a1a; background: var(--c-gold);
}
.bz-btn:hover { filter: brightness(1.08); }
.bz-btn:active { transform: translateY(1px); }
.bz-x {
  all: unset; cursor: pointer; width: 20px; height: 20px; line-height: 1;
  display: inline-flex; align-items: center; justify-content: center;
  border-radius: var(--r-sm); opacity: 0.7; font-size: 15px;
}
.bz-x:hover { opacity: 1; background: rgba(255, 255, 255, 0.12); }
/* macOS 风格三色小圆点 */
.traffic { display: inline-flex; align-items: center; gap: 6px; flex-shrink: 0; }
.tl-btn {
  all: unset;
  width: 14px; height: 14px; cursor: pointer;
  border-radius: 50%;
  display: inline-flex; align-items: center; justify-content: center;
  padding: 0; margin: 0; line-height: 1;
  transition: transform 0.15s ease, filter 0.15s ease;
}
.tl-btn:hover { transform: scale(1.18); filter: brightness(1.15); }
.tl-btn:active { transform: scale(0.9); }
.tl-btn.active { transform: scale(1.32); filter: brightness(1.3); }
.tl {
  width: 10px; height: 10px; border-radius: 50%;
  background: var(--dot-color);
  box-shadow: 0 0 6px var(--dot-glow), inset 0 1px 1px rgba(255,255,255,0.2);
  display: block;
}
.title { display: inline-flex; align-items: center; gap: 8px; color: var(--t1); font-size: 13px; font-weight: 650; white-space: nowrap; }
.title-prompt { color: var(--accent); font-size: 17px; line-height: 1; }
.api-badge {
  flex-shrink: 0; padding: 2px 6px; border: 1px solid color-mix(in srgb, var(--accent) 32%, transparent);
  border-radius: var(--r-sm); color: var(--accent); font-size: 10px; line-height: 1.2; letter-spacing: 0.08em;
}
.path {
  flex: 1; min-width: 0; font-size: 12px; color: var(--t3);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
/* 会话状态：就绪 / 生成中 */
.head-state {
  flex-shrink: 0; display: inline-flex; align-items: center; gap: 5px;
  font-family: var(--chat-sans); font-size: 11.5px; color: var(--t3);
}
.head-state .state-dot {
  width: 5px; height: 5px; border-radius: 50%; background: var(--c-ok);
}
.head-state.live { color: var(--accent); }
.head-state.live .state-dot {
  background: var(--accent); animation: head-pulse 1.2s ease-in-out infinite;
}
@keyframes head-pulse {
  0%, 100% { opacity: 0.35; }
  50% { opacity: 1; }
}
/* 四色通道状态圆球：纯圆点 + 微光，hover 放大可看 tip */
.chan-dot {
  flex-shrink: 0; width: 10px; height: 10px; border-radius: 50%;
  background: #7ee787; box-shadow: 0 0 6px rgba(126, 231, 135, 0.55);
  transition: background var(--dur) ease, box-shadow var(--dur) ease, transform var(--dur) ease;
  cursor: default;
}
.chan-dot:hover { transform: scale(1.25); }
.chan-dot.yellow { background: var(--c-gold); box-shadow: 0 0 6px color-mix(in srgb, var(--c-gold) 55%, transparent); }
.chan-dot.blue { background: var(--accent); box-shadow: 0 0 6px rgba(121, 192, 255, 0.55); }
.chan-dot.red { background: var(--c-alert); box-shadow: 0 0 6px color-mix(in srgb, var(--c-alert) 55%, transparent); }
.dev-out {
  flex: 1; min-height: 0; padding: 24px clamp(18px, 4%, 36px); overflow: auto;
  /* 从顶部向下流式输出，到底自动上滚（标准流式观感）；不满一屏时顶部无空白 */
  display: flex; flex-direction: column;
  font-size: 13px; line-height: 1.6; word-break: break-all; max-width: 100%;
  background: var(--surface-0);
  /* 滚动条跟底色一致：看起来像隐藏，只有 hover 时才浮出一点 */
  scrollbar-width: thin;
  scrollbar-color: transparent transparent;
}
.dev-out::-webkit-scrollbar { width: 10px; height: 10px; }
.dev-out::-webkit-scrollbar-track { background: transparent; }
.dev-flow {
  flex: 0 0 auto;
  width: 100%; max-width: 960px; margin: 0 auto;
  min-height: 0;
}
.dev-out::-webkit-scrollbar-thumb {
  background: transparent; border-radius: 6px; border: 2px solid transparent;
}
.dev-out:hover::-webkit-scrollbar-thumb {
  background: color-mix(in srgb, var(--t3) 28%, transparent);
}
.dev-out::-webkit-scrollbar-thumb:hover { background: var(--t3); }
/* —— 空会话引导：IDE 式起始页，点一条只填写不发送 —— */
.dev-empty {
  flex: 0 0 auto; width: 100%; max-width: 720px; margin: 6vh auto 0;
  text-align: center; font-family: var(--chat-sans); word-break: normal;
}
.empty-avatar {
  width: 46px; height: 46px; margin: 0 auto 14px;
  display: grid; place-items: center;
  border: 1px solid var(--line-strong); border-radius: 12px;
  background: var(--surface-2); color: var(--accent);
  font-family: var(--font-mono); font-size: 19px; font-weight: 700;
}
.dev-empty h2 { margin: 0 0 6px; font-size: 20px; font-weight: 650; color: var(--t1); }
.dev-empty p { margin: 0 0 22px; font-size: 13px; color: var(--t3); }
.empty-grid {
  display: grid; grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px; text-align: left;
}
.empty-card {
  display: flex; flex-direction: column; gap: 3px;
  padding: 13px 14px; border: 1px solid var(--line); border-radius: 10px;
  background: var(--surface-1); color: var(--t1);
  font-family: var(--chat-sans); text-align: left; cursor: pointer;
  transition: border-color var(--dur) ease, background var(--dur) ease, transform var(--dur) ease;
}
.empty-card:hover {
  border-color: color-mix(in srgb, var(--accent) 45%, transparent);
  background: var(--surface-2);
  transform: translateY(-1px);
}
.ec-ico { font-size: 16px; }
.ec-title { font-size: 13.5px; font-weight: 600; }
.ec-desc { font-size: 11.5px; line-height: 1.5; color: var(--t3); white-space: normal; }
/* —— 流式 Markdown：聊天正文白色，说明性小字另走 .ln.sys 蓝色，代码块独立深色卡片 —— */
.md { color: var(--t1); font-size: 12.5px; line-height: 1.62; }
/* 活跃流式行：纯文本 pre-wrap，避开每批 SSE 都触发 markdown+hljs 全量解析 */
/* 三个圆点直接驱动中间流式输出的文字颜色：绿色 / 白色 / 蓝色 */
.dev[data-accent="green"] {
  --stream-ink: #7ee787;
  --stream-ink-border: rgba(126, 231, 135, 0.35);
  --stream-ink-bg: rgba(126, 231, 135, 0.12);
}
.dev[data-accent="white"] {
  --stream-ink: #f0f6ff;
  --stream-ink-border: rgba(240, 246, 255, 0.32);
  --stream-ink-bg: rgba(240, 246, 255, 0.1);
}
.dev[data-accent="default"] {
  --stream-ink: var(--accent);
  --stream-ink-border: rgba(121, 192, 255, 0.35);
  --stream-ink-bg: rgba(121, 192, 255, 0.12);
}
/* 流式行 / 路径胶囊 / 思考折叠条的样式已随 DevTimeline.vue、ThinkingBubble.vue 迁出 */
.md :deep(p) { margin: 6px 0; }
.md :deep(h1), .md :deep(h2), .md :deep(h3), .md :deep(h4) {
  margin: 12px 0 6px; font-size: 13px; color: var(--t1); font-weight: 700;
}
.md :deep(ul), .md :deep(ol) { margin: 6px 0; padding-left: 20px; }
.md :deep(li) { margin: 2px 0; }
.md :deep(a) { color: #58a6ff; text-decoration: none; }
/* 聊天流里的本地路径胶囊：点一下就能预览 / 用系统程序打开 */
.md :deep(.file-link) {
  display: inline-flex; align-items: baseline; gap: 3px;
  padding: 0 6px; margin: 0 2px; border-radius: 6px;
  border: 1px solid color-mix(in srgb, var(--accent) 35%, transparent);
  background: color-mix(in srgb, var(--accent) 12%, transparent);
  color: var(--accent); text-decoration: none; word-break: break-all;
  cursor: pointer;
}
.md :deep(.file-link:hover) {
  background: color-mix(in srgb, var(--accent) 26%, transparent);
  border-color: var(--accent); color: #fff;
}
.md :deep(.file-link .fl-ico) { font-size: 11px; }
/* 图片路径点击后就地展开的缩略图；再点缩略图进全屏 Lightbox */
.md :deep(.inline-file-preview) { display: block; margin: 8px 0; }
.md :deep(.inline-file-preview img) {
  display: block; max-width: 100%; max-height: 360px;
  border-radius: 8px; border: 1px solid #263043;
  cursor: zoom-in; object-fit: contain;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.35);
}
.md :deep(code:not(.hljs)) {
  padding: 1px 5px; border-radius: 5px;
  background: #161b22; color: var(--accent);
  font-family: "Cascadia Mono", Consolas, monospace; font-size: 12px;
  word-break: break-all; max-width: 100%;
}
/* 代码块卡片：深色背景 + 细边框 + 圆角，右上角标注语言 */
.md :deep(pre.code-card) {
  position: relative; margin: 10px 0; padding: 26px 12px 12px;
  border: 1px solid #263043; border-radius: 10px;
  background: #0b1017;
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.03), 0 8px 24px rgba(0, 0, 0, 0.35);
  /* 铁律：长代码强制在容器内折行，绝不横向撑爆中栏（配合父级 min-width:0） */
  overflow-x: auto; white-space: pre-wrap !important;
  word-break: break-all !important; max-width: 100%;
  color: var(--t1); font-family: "Cascadia Mono", Consolas, monospace;
}
.md :deep(pre.code-card .code-lang) {
  position: absolute; top: 7px; right: 12px;
  font-size: 10.5px; letter-spacing: 0.06em; text-transform: uppercase;
  color: #6e7d91; font-family: "Cascadia Mono", Consolas, monospace;
}
.md :deep(pre.code-card code.hljs) {
  background: transparent; padding: 0; font-size: 12.5px; line-height: 1.6;
  white-space: pre-wrap !important; word-break: break-all !important; max-width: 100%;
}
/* 高亮库没认出的语言：代码整体按 accent 的绿走，不留在聊天正文的白色里 */
.dev[data-accent="green"] .md :deep(pre.code-card code:not(.hljs)) { color: #c7ffd8; }
.dev[data-accent="white"] .md :deep(pre.code-card code:not(.hljs)) { color: var(--t1); }
.dev[data-accent="default"] .md :deep(pre.code-card code:not(.hljs)) { color: #a5d6ff; }
/* highlight.js 令牌配色：默认（蓝紫基调）+ 护眼绿覆盖 */
.md :deep(.hljs-keyword), .md :deep(.hljs-built_in), .md :deep(.hljs-selector-tag) { color: var(--accent); }
.md :deep(.hljs-type), .md :deep(.hljs-class .hljs-title), .md :deep(.hljs-title.class_) { color: var(--accent); }
.md :deep(.hljs-string), .md :deep(.hljs-regexp) { color: #7ee787; }
.md :deep(.hljs-comment), .md :deep(.hljs-quote) { color: #8b949e; font-style: italic; }
.md :deep(.hljs-number), .md :deep(.hljs-literal) { color: #ffa657; }
.md :deep(.hljs-title), .md :deep(.hljs-function .hljs-title), .md :deep(.hljs-title.function_) { color: #d2a8ff; }
.md :deep(.hljs-attr), .md :deep(.hljs-attribute), .md :deep(.hljs-property) { color: var(--accent); }
.md :deep(.hljs-variable), .md :deep(.hljs-params) { color: #ffa198; }
.md :deep(.hljs-meta), .md :deep(.hljs-meta .hljs-keyword) { color: #8b949e; }
/* 三色收敛：代码统一绿色，关闭语法高亮多色（平台蓝 / 正文白 / 代码绿） */
.md :deep(pre.code-card code.hljs),
.md :deep(pre.code-card code.hljs *),
.md :deep(pre.code-card code:not(.hljs)) {
  color: #7ee787 !important;
}

/* 🟢 护眼绿：代码块 hljs 令牌全换成绿色系 */
.dev[data-accent="green"] .md :deep(.hljs-keyword),
.dev[data-accent="green"] .md :deep(.hljs-built_in),
.dev[data-accent="green"] .md :deep(.hljs-selector-tag) { color: #9affb4; }
.dev[data-accent="green"] .md :deep(.hljs-type),
.dev[data-accent="green"] .md :deep(.hljs-class .hljs-title),
.dev[data-accent="green"] .md :deep(.hljs-title.class_) { color: #7ee787; }
.dev[data-accent="green"] .md :deep(.hljs-string),
.dev[data-accent="green"] .md :deep(.hljs-regexp) { color: #b6ffcc; }
.dev[data-accent="green"] .md :deep(.hljs-comment),
.dev[data-accent="green"] .md :deep(.hljs-quote) { color: #6e8a76; font-style: italic; }
.dev[data-accent="green"] .md :deep(.hljs-number),
.dev[data-accent="green"] .md :deep(.hljs-literal) { color: #5fd98a; }
.dev[data-accent="green"] .md :deep(.hljs-title),
.dev[data-accent="green"] .md :deep(.hljs-function .hljs-title),
.dev[data-accent="green"] .md :deep(.hljs-title.function_) { color: #c7ffd8; }
.dev[data-accent="green"] .md :deep(.hljs-attr),
.dev[data-accent="green"] .md :deep(.hljs-attribute),
.dev[data-accent="green"] .md :deep(.hljs-property) { color: #9affb4; }
.dev[data-accent="green"] .md :deep(.hljs-variable),
.dev[data-accent="green"] .md :deep(.hljs-params) { color: #8fe8a8; }
.dev[data-accent="green"] .md :deep(.hljs-meta),
.dev[data-accent="green"] .md :deep(.hljs-meta .hljs-keyword) { color: #5a7b65; }

/* ⚪ 纯白：低饱和白/灰单色系（长时间读长代码不刺眼） */
.dev[data-accent="white"] .md :deep(.hljs-keyword),
.dev[data-accent="white"] .md :deep(.hljs-built_in),
.dev[data-accent="white"] .md :deep(.hljs-selector-tag) { color: #ffffff; }
.dev[data-accent="white"] .md :deep(.hljs-type),
.dev[data-accent="white"] .md :deep(.hljs-class .hljs-title),
.dev[data-accent="white"] .md :deep(.hljs-title.class_) { color: var(--t1); }
.dev[data-accent="white"] .md :deep(.hljs-string),
.dev[data-accent="white"] .md :deep(.hljs-regexp) { color: #c9d6e4; }
.dev[data-accent="white"] .md :deep(.hljs-comment),
.dev[data-accent="white"] .md :deep(.hljs-quote) { color: #6a737d; font-style: italic; }
.dev[data-accent="white"] .md :deep(.hljs-number),
.dev[data-accent="white"] .md :deep(.hljs-literal) { color: var(--t1); }
.dev[data-accent="white"] .md :deep(.hljs-title),
.dev[data-accent="white"] .md :deep(.hljs-function .hljs-title),
.dev[data-accent="white"] .md :deep(.hljs-title.function_) { color: #f0f6fc; }
.dev[data-accent="white"] .md :deep(.hljs-attr),
.dev[data-accent="white"] .md :deep(.hljs-attribute),
.dev[data-accent="white"] .md :deep(.hljs-property) { color: #d7e1ea; }
.dev[data-accent="white"] .md :deep(.hljs-variable),
.dev[data-accent="white"] .md :deep(.hljs-params) { color: #cfd8e3; }
.dev[data-accent="white"] .md :deep(.hljs-meta),
.dev[data-accent="white"] .md :deep(.hljs-meta .hljs-keyword) { color: #8b949e; }

/* 🔵 默认（蓝紫基调）：显式声明，否则从「白色」切回时会被上一条规则压住 */
.dev[data-accent="default"] .md :deep(.hljs-keyword),
.dev[data-accent="default"] .md :deep(.hljs-built_in),
.dev[data-accent="default"] .md :deep(.hljs-selector-tag) { color: var(--accent); }
.dev[data-accent="default"] .md :deep(.hljs-type),
.dev[data-accent="default"] .md :deep(.hljs-class .hljs-title),
.dev[data-accent="default"] .md :deep(.hljs-title.class_) { color: var(--accent); }
.dev[data-accent="default"] .md :deep(.hljs-string),
.dev[data-accent="default"] .md :deep(.hljs-regexp) { color: #7ee787; }
.dev[data-accent="default"] .md :deep(.hljs-comment),
.dev[data-accent="default"] .md :deep(.hljs-quote) { color: #8b949e; font-style: italic; }
.dev[data-accent="default"] .md :deep(.hljs-number),
.dev[data-accent="default"] .md :deep(.hljs-literal) { color: #ffa657; }
.dev[data-accent="default"] .md :deep(.hljs-title),
.dev[data-accent="default"] .md :deep(.hljs-function .hljs-title),
.dev[data-accent="default"] .md :deep(.hljs-title.function_) { color: #d2a8ff; }
.dev[data-accent="default"] .md :deep(.hljs-attr),
.dev[data-accent="default"] .md :deep(.hljs-attribute),
.dev[data-accent="default"] .md :deep(.hljs-property) { color: var(--accent); }
.dev[data-accent="default"] .md :deep(.hljs-variable),
.dev[data-accent="default"] .md :deep(.hljs-params) { color: #ffa198; }
.dev[data-accent="default"] .md :deep(.hljs-meta),
.dev[data-accent="default"] .md :deep(.hljs-meta .hljs-keyword) { color: #8b949e; }

/* —— 底部 Composer：输出为主，输入工具保持单一清晰层级 —— */
/* 权限 / 模型状态芯片：低对比常驻，点击才进入修改 */
.perm-chip,
.model-chip {
  flex-shrink: 0; display: inline-flex; align-items: center; gap: 5px;
  padding: 4px 9px; border: 1px solid var(--line); border-radius: 999px;
  background: transparent; color: var(--t2);
  font-family: var(--chat-sans); font-size: 11.5px; line-height: 1.3;
  cursor: pointer; white-space: nowrap;
  transition: border-color var(--dur), color var(--dur), background var(--dur);
}
.perm-chip:hover,
.model-chip:hover { border-color: var(--line-strong); color: var(--t1); background: var(--ink-1); }
.perm-chip.warn {
  color: var(--c-gold);
  border-color: color-mix(in srgb, var(--c-gold) 40%, transparent);
}
.model-chip { max-width: 160px; }
.mc-dot {
  flex-shrink: 0; width: 5px; height: 5px; border-radius: 50%;
  background: var(--accent);
}
.mc-name {
  min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  font-family: var(--font-mono); font-size: 11px;
}
.composer-wrap {
  flex-shrink: 0; padding: 0 20px 20px;
  /* 左右各缩 10px：底部色带（surface-0 底）不再顶到中栏两缘，用户要求「2 头分别缩小 10px」 */
  margin: 0 10px;
  background: var(--surface-0);
  /* 开机视频层是 z-index:3000；对话框必须浮在视频之上，否则会被整块盖住 */
  position: relative; z-index: 3001;
  /* 强制居中：无论中栏多宽，输入框都稳定停在中栏底部正中 */
  display: flex; flex-direction: column; align-items: center;
  /* min-width:0 必须留着：flex 子项默认 min-width:auto，工具条的最小内容宽度
     会把 wrap（连同输入框）撑得比中栏还宽，右侧越过中栏边界压到右栏。
     max-width:100% 再兜一层，保证对话框永远收在中栏内。 */
  width: calc(100% - 20px); max-width: calc(100% - 20px); min-width: 0; box-sizing: border-box;
}
/* 生成中提示：只在 Enter 发送后的忙碌状态出现，位于输入框上方 */
.gen-hint {
  display: flex; align-items: center; gap: 6px;
  margin: 0 4px 8px;
  font-size: 11.5px; color: #8ab4f8;
  font-family: "Cascadia Mono", Consolas, monospace;
  animation: hint-in 0.2s ease-out;
}
.gen-hint .wand { display: inline-block; animation: wand 1.1s ease-in-out infinite; }
.gen-hint .dots i { font-style: normal; animation: blink 1.2s infinite; }
.gen-hint .dots i:nth-child(2) { animation-delay: 0.2s; }
.gen-hint .dots i:nth-child(3) { animation-delay: 0.4s; }
/* 深度思考档：换个冷色 + 呼吸的脑子，和「已经在冒字」的暖色 🪄 一眼区分 */
.gen-hint.thinking { color: var(--accent); }
.gen-hint.thinking .wand { animation: breathe 2.4s ease-in-out infinite; }
/* 疑似卡死：优先于 thinking 的冷色，改成告警色并给出一键停止 */
.gen-hint.stuck { color: var(--c-gold, #f0b429); }
.gen-hint.stuck .wand { animation: breathe 1.2s ease-in-out infinite; }
.stuck-stop {
  margin-left: 2px;
  padding: 2px 8px;
  font-size: 11px;
  font-family: inherit;
  border-radius: 6px;
  cursor: pointer;
  color: #fff;
  background: var(--c-red, #d93025);
  border: 1px solid transparent;
}
.stuck-stop:hover { filter: brightness(1.1); }
/* 秒表：等多久一眼可核对，数字不跳动（等宽字体 + 固定最小宽度） */
.gen-hint .elapsed {
  min-width: 30px;
  padding: 0 5px;
  border-radius: 6px;
  font-variant-numeric: tabular-nums;
  color: #cbd5e1;
  background: rgba(148, 163, 184, 0.14);
}
/* 超过 30 秒的补充说明：不是卡死，工具链在跑 */
.gen-hint .slow-note { color: #f0b429; }
@keyframes breathe {
  0%, 100% { transform: scale(1); opacity: 0.9; }
  50% { transform: scale(1.12); opacity: 1; }
}
@keyframes wand {
  0%, 100% { transform: rotate(-9deg); }
  50% { transform: rotate(9deg) scale(1.08); }
}
@keyframes blink {
  0%, 20% { opacity: 0.25; }
  50% { opacity: 1; }
  100% { opacity: 0.25; }
}
@keyframes hint-in {
  from { opacity: 0; transform: translateY(4px); }
  to { opacity: 1; transform: none; }
}
.composer {
  position: relative;
  display: flex; flex-direction: column;
  /* 与输出正文共享阅读宽度，宽栏不无限拉长，窄栏始终收在中栏内 */
  width: 100%; max-width: min(960px, 100%); min-width: 0; box-sizing: border-box;
  padding: 16px 18px 12px;
  border: 1px solid var(--line-strong); border-radius: 12px;
  background: var(--surface-1);
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.22);
  transition: border-color 0.15s, box-shadow 0.15s;
}
.composer:focus-within {
  border-color: var(--accent);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent) 14%, transparent), 0 12px 32px rgba(0, 0, 0, 0.24);
}
.composer.busy { border-color: #2b3a52; }
/* —— 分析上下文胶囊：输入框上方一行，可移除 / 可一键分析 —— */
.ctx-bar {
  display: flex; flex-wrap: wrap; gap: 6px;
  padding: 8px 4px 0;
}
.ctx-pill {
  display: inline-flex; align-items: center; gap: 5px; max-width: 100%;
  padding: 3px 6px 3px 8px; border-radius: 999px;
  border: 1px solid color-mix(in srgb, var(--accent) 38%, transparent);
  background: color-mix(in srgb, var(--accent) 10%, transparent);
  font-size: 11.5px; color: #cfe0ff;
}
.ctx-ico { font-size: 12px; line-height: 1; }
/* 胶囊主体（缩略图 + 文件名）：可点击预览，保持胶囊外观不被 button 默认样式破坏 */
.ctx-main {
  display: inline-flex; align-items: center; gap: 5px; max-width: 100%;
  padding: 0; margin: 0; border: none; background: transparent;
  color: inherit; font: inherit; cursor: pointer;
}
.ctx-main:hover .ctx-name { color: #fff; text-decoration: underline; }
.ctx-thumb {
  width: 16px; height: 16px; flex-shrink: 0;
  border-radius: 4px; object-fit: cover;
  border: 1px solid color-mix(in srgb, var(--accent) 45%, transparent);
}
.ctx-name { max-width: 220px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ctx-run {
  border: none; background: transparent; color: #7fb2ff;
  font-size: 10.5px; font-family: inherit; cursor: pointer; padding: 0 2px; white-space: nowrap;
}
.ctx-run:hover { color: #fff; }
.ctx-x {
  border: none; background: transparent; color: #7d8ea6;
  font-size: 10px; cursor: pointer; padding: 0 2px;
}
.ctx-x:hover { color: #ff9a9a; }
.box {
  width: 100%; min-height: 64px; resize: none;
  padding: 4px 4px 12px; border: none; background: transparent;
  color: var(--t1); font-family: var(--chat-sans); font-size: 14px; line-height: 1.7; outline: none;
}
.box::placeholder { color: #6b7a90; }
.box:disabled { opacity: 0.6; }
.bar { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; row-gap: 8px; }
/* 工具岛触发区：鼠标移进来就弹甲板；甲板是它的绝对定位子节点，
   鼠标从工具条斜着移进甲板仍算「没离开」，不会闪断。 */
/* ＋ / 🛡 的二级菜单：向上弹出，干净两列，不再铺一整块工具岛 */
.mini-wrap { position: relative; flex-shrink: 0; }
.mini-pop {
  position: absolute; bottom: calc(100% + 10px); left: 0; z-index: 130;
  min-width: 208px; display: flex; flex-direction: column; gap: 2px; padding: 6px;
  background: #171d28; border: 1px solid #2b3547; border-radius: 12px;
  box-shadow: 0 16px 38px rgba(0, 0, 0, 0.6);
}
/* 工具与权限合并菜单：容纳计费长文案，允许换行 */
.mini-pop.tools-pop { min-width: 272px; max-width: 330px; }
.tools-pop .mini-item { white-space: normal; line-height: 1.5; }
.icon.tools { font-size: 17px; font-weight: 700; letter-spacing: 1px; }
/* 免费薅羊毛时「⋯」泛绿，切到 API 后恢复常态：不增加图标也能一眼看出计费线路 */
.icon.tools.free { color: #7fe3aa; border-color: rgba(52, 199, 123, 0.35); }
.icon.shot { font-size: 15px; }
.mini-head { padding: 4px 8px 6px; font-size: 11px; color: #6e7d91; }
.mini-item {
  display: flex; align-items: center; gap: 8px; width: 100%; text-align: left;
  padding: 7px 9px; border: 1px solid transparent; border-radius: 8px;
  background: transparent; color: var(--t1); font-family: inherit; font-size: 12px; cursor: pointer;
}
.mini-item:hover { background: #222a39; color: #fff; }
.mini-item:disabled { opacity: 0.48; cursor: wait; }
.mini-item.on { background: color-mix(in srgb, var(--accent) 16%, transparent); color: var(--t2); }
.mini-item.warn.on { background: rgba(255, 120, 120, 0.16); color: #ffd7d7; }
.perm-item { flex-direction: column; align-items: flex-start; gap: 2px; }
.perm-name { font-weight: 600; }
.perm-tip { font-size: 10.5px; color: #7d8ea6; line-height: 1.5; white-space: normal; }
.icon.shield.full {
  color: #ffd7d7;
  border-color: rgba(255, 120, 120, 0.55);
  background: rgba(255, 120, 120, 0.14);
}
/* @ 召唤候选：紧贴输入框上方，最多 8 条，多了内部滚动 */
.pop.mention-pop { min-width: 260px; max-height: 262px; overflow-y: auto; z-index: 130; }
.pop.mention-pop .pop-item { display: flex; align-items: center; gap: 8px; width: 100%; }
.mention-name { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--t2); }
.mention-sub { flex-shrink: 0; font-size: 10.5px; color: #6e7d91; }
.bar-left { flex: 1; min-width: 0; display: flex; align-items: center; gap: 10px; flex-wrap: nowrap; }
/* 🎤 正在收音：蓝环点亮，一眼看出话筒开着 */
.icon.mic.active {
  background: rgba(91, 157, 255, 0.22);
  border-color: rgba(91, 157, 255, 0.7);
  color: #fff;
}
.dev-seg { margin-right: 2px; }
.bar-right { flex-shrink: 0; display: flex; align-items: center; gap: 12px; min-width: 0; margin-left: auto; flex-wrap: wrap; row-gap: 6px; justify-content: flex-end; }
.icon {
  flex-shrink: 0; width: 32px; height: 32px;
  display: inline-flex; align-items: center; justify-content: center;
  border: 1px solid var(--line); border-radius: 999px; cursor: pointer;
  background: transparent; color: var(--t2);
  font-family: inherit; font-size: 16px; line-height: 1;
  transition: color 0.15s, border-color 0.15s, background 0.15s, transform 0.15s;
}
.icon:hover, .icon.open {
  border-color: var(--accent);
  background: color-mix(in srgb, var(--accent) 10%, transparent);
  color: var(--t1);
}
.icon:active { transform: scale(0.94); }
.icon.plus { font-size: 15px; font-weight: 700; }
/* ⋯ 多按钮（九宫格）：复用 .icon 圆角底座，只把描边点集收进 15px 方块 */
.icon.more svg { display: block; }
.icon.more svg circle { fill: currentColor; }
/* 胶囊：只保留技能下拉，文字超长用省略号，完整名称走 Tooltip */
.pill {
  display: inline-flex; align-items: center; gap: 6px;
  height: 30px; padding: 0 12px;
  border: 1px solid transparent; border-radius: 999px; cursor: pointer;
  background: #1d2330; color: #aebbd0;
  font-family: inherit; font-size: 12px; white-space: nowrap;
  max-width: 130px; overflow: hidden; text-overflow: ellipsis;
}
.pill:hover { border-color: #3a465c; color: var(--t1); }
.pill svg { flex-shrink: 0; opacity: 0.85; }
.pill-text { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* ⋯ 展开的底部工具栏：从 ⋯ 按钮向右展开成一枚悬浮气泡（胶囊 + 毛玻璃），
   只占内容宽不横贯通栏，浮在输入框上方——避免当成一块「色块」盖住内容 */
.dock-pop {
  position: absolute; bottom: calc(100% + 10px); left: 16px;
  z-index: 95;
  display: flex; justify-content: flex-start;
  width: fit-content; max-width: calc(100% - 32px);
  padding: 5px;
  border: 1px solid var(--line);
  border-radius: 999px;
  background: color-mix(in srgb, var(--surface-1) 88%, transparent);
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.45);
  backdrop-filter: blur(10px);
  animation: dock-pop-in 0.16s ease-out;
}
@keyframes dock-pop-in {
  from { opacity: 0; transform: translateY(6px); }
  to { opacity: 1; transform: none; }
}
/* 植入的 FloatingDock：压成胶囊气泡，宽度跟内容走，不再横贯通栏、不再自带底色 */
.dock-pop :deep(.dock-root.dock-root) {
  width: auto; max-width: 100%;
  height: 38px;
  padding: 0 4px;
  border: none; border-radius: 999px;
  background: transparent;
  opacity: 1;
}
.dock-pop :deep(.dock-root.dock-root:hover),
.dock-pop :deep(.dock-root.dock-root.menu-open) { opacity: 1; }
/* 圆形发送 */
.send {
  flex-shrink: 0; width: 36px; height: 36px;
  display: inline-flex; align-items: center; justify-content: center;
  border: none; border-radius: 50%; cursor: pointer;
  background: var(--accent); color: var(--surface-0);
  transition: filter 0.15s, transform 0.15s;
}
.send:hover:not(:disabled) { filter: brightness(1.12); transform: translateY(-1px); }
.send:disabled { opacity: 0.4; cursor: not-allowed; }
/* 菜单：向上弹出 */
.pop {
  position: absolute; bottom: calc(100% + 8px); left: 0; z-index: 90;
  min-width: 200px; display: flex; flex-direction: column; gap: 1px; padding: 4px;
  background: #171d28; border: 1px solid #2b3547; border-radius: 10px;
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.55);
}
.pop.skill-pop { left: 40px; min-width: 240px; max-height: 300px; overflow-y: auto; }
/* 技能搜索：粘在弹窗顶部；技能行左侧标题省略、右侧版本号 */
.pop.skill-pop .skill-search {
  position: sticky; top: 0; z-index: 2;
  display: flex; align-items: center; gap: 4px;
  padding: 0 8px 6px; background: #161b24;
}
.pop.skill-pop .skill-search input {
  flex: 1; min-width: 0; padding: 6px 8px; font-size: 12px;
  border-radius: 5px; border: 1px solid #263043;
  background: #0f141c; color: var(--t1); outline: none; font-family: inherit;
}
.pop.skill-pop .skill-search input:focus { border-color: var(--accent); }
.pop.skill-pop .skill-clear {
  flex-shrink: 0; width: 22px; height: 22px; border: none; border-radius: 4px;
  background: transparent; color: #6e7d91; font-size: 12px; cursor: pointer;
}
.pop.skill-pop .skill-clear:hover { background: #222a39; color: var(--t1); }
.pop.skill-pop .pop-item.skill-item { display: flex; align-items: center; gap: 8px; width: 100%; }
.pop.skill-pop .skill-name { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.pop.skill-pop .skill-ver { flex-shrink: 0; font-size: 10.5px; color: #6e7d91; }
.pop.skill-pop .skill-empty { padding: 7px 10px 9px; font-size: 11.5px; color: #6e7d91; }
/* 权限三档已搬进工具岛甲板（seg 分段按钮），这里不再留旧下拉样式 */
.pop-head { padding: 6px 10px 8px; font-size: 11px; color: #6e7d91; }
.pop-item {
  text-align: left; white-space: nowrap; font-size: 12.5px; padding: 8px 10px;
  border: none; border-radius: 6px; background: transparent; color: var(--t1); cursor: pointer;
  font-family: inherit;
}
.pop-item:hover { background: #222a39; color: #fff; }
.pop-item.active { background: color-mix(in srgb, var(--accent) 14%, transparent); color: #8ab4f8; }
.pop-item.danger { color: #d98c8c; }
.pop-item.danger:hover { background: rgba(255, 90, 90, 0.1); color: #ff9d9d; }
.pop-item.danger.danger-on {
  background: rgba(255, 90, 90, 0.14); color: #ff9d9d; font-weight: 600;
}

/* —— 主脑 ask_user 澄清面板：终端内联卡片，深色主题 —— */
.ask-panel {
  margin-top: 14px;
  padding: 14px 16px;
  border-radius: 12px;
  border: 1px solid color-mix(in srgb, var(--accent) 35%, transparent);
  background: linear-gradient(180deg, color-mix(in srgb, var(--accent) 8%, transparent), rgba(13, 17, 23, 0.9));
  box-shadow: 0 0 24px color-mix(in srgb, var(--accent) 12%, transparent);
  animation: ask-in 0.18s ease-out;
}
@keyframes ask-in {
  from { opacity: 0; transform: translateY(6px); }
  to { opacity: 1; transform: none; }
}
.ask-head {
  display: flex; align-items: center; justify-content: space-between;
  margin-bottom: 8px;
}
.ask-badge {
  font-size: 11px; font-weight: 700; letter-spacing: 0.04em;
  padding: 2px 8px; border-radius: 6px;
  background: color-mix(in srgb, var(--accent) 18%, transparent); color: #8ab4f8;
  border: 1px solid color-mix(in srgb, var(--accent) 30%, transparent);
}
.ask-skip {
  font-size: 11.5px; padding: 2px 10px; border-radius: 6px; cursor: pointer;
  border: 1px solid #2b3547; background: transparent; color: #8b98ab;
  font-family: inherit;
}
.ask-skip:hover { color: var(--t1); border-color: var(--accent); }
.ask-q {
  margin: 4px 0 12px;
  font-size: 13px; line-height: 1.65; color: var(--t1);
  font-family: "Cascadia Mono", Consolas, monospace;
  word-break: break-word;
}
.ask-options {
  display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 12px;
}
.ask-opt {
  padding: 7px 14px; border-radius: 8px; cursor: pointer;
  border: 1px solid #2b3547; background: #1d2330; color: var(--t1);
  font-family: inherit; font-size: 12.5px; line-height: 1.4;
  transition: border-color 0.12s, background 0.12s, transform 0.12s;
}
.ask-opt:hover {
  border-color: var(--accent); background: #222a39; transform: translateY(-1px); color: #fff;
}
.ask-free {
  display: flex; gap: 8px;
}
.ask-input {
  flex: 1; min-width: 0; padding: 8px 12px;
  border-radius: 8px; border: 1px solid #2b3547; background: #0b1017;
  color: var(--t1); font-family: inherit; font-size: 12.5px; line-height: 1.5;
}
.ask-input::placeholder { color: #6b7a90; }
.ask-input:focus { outline: none; border-color: var(--accent); }
.ask-submit {
  flex-shrink: 0; padding: 0 16px; border-radius: 8px; cursor: pointer;
  border: 1px solid var(--accent); background: var(--accent); color: #fff;
  font-family: inherit; font-size: 12.5px; font-weight: 600;
}
.ask-submit:disabled { opacity: 0.4; cursor: not-allowed; }
.ask-submit:not(:disabled):hover { background: #5d7bff; }

/* —— 任务队列：排队 / 停止 / 续跑 —— */
.queue-count { color: #8ab4f8; }
.queue-btn {
  flex-shrink: 0; padding: 0 12px; height: 30px; border-radius: 8px; cursor: pointer;
  border: 1px solid #3a4658; background: #222a39; color: var(--t1);
  font-family: inherit; font-size: 12.5px;
}
.queue-btn:disabled { opacity: 0.35; cursor: not-allowed; }
.queue-btn:not(:disabled):hover { border-color: var(--accent); color: #fff; }
.send.stop { background: #e5484d; border-color: #e5484d; }
.send.stop:hover { background: #f2555a; }
/* 续跑气泡：绝对定位悬浮在输入框上方，不占布局（不再把对话框往下顶）。
   气泡内左 ↻ 继续/重做，右 ✕ 关闭，整个提示是一枚完整的胶囊。 */
.queue-hint {
  position: absolute; top: 0; left: 50%; z-index: 4;
  transform: translate(-50%, calc(-100% - 8px));
  display: inline-flex; align-items: center; gap: 2px;
  padding: 3px 3px 3px 5px;
  border: 1px solid color-mix(in srgb, var(--accent) 38%, transparent);
  border-radius: 999px;
  background: rgba(20, 26, 36, 0.94);
  box-shadow: 0 10px 26px rgba(0, 0, 0, 0.5), inset 0 1px 0 rgba(255, 255, 255, 0.04);
  backdrop-filter: blur(10px);
  white-space: nowrap;
  animation: resume-in 0.18s ease-out;
}
@keyframes resume-in {
  from { opacity: 0; transform: translate(-50%, calc(-100% - 2px)); }
  to { opacity: 1; transform: translate(-50%, calc(-100% - 8px)); }
}
.resume-btn {
  display: inline-flex; align-items: center; gap: 6px;
  padding: 3px 7px 3px 3px; border: none; border-radius: 999px;
  background: transparent; cursor: pointer;
  color: var(--t2); font-family: inherit; font-size: 12px;
}
.resume-ico {
  display: inline-flex; align-items: center; justify-content: center;
  width: 17px; height: 17px; border-radius: 50%;
  font-size: 11px; line-height: 1;
  color: #cfe4ff;
  background: color-mix(in srgb, var(--accent) 26%, transparent);
}
.resume-btn:hover { background: color-mix(in srgb, var(--accent) 18%, transparent); color: #fff; }
.resume-btn:hover .resume-ico { background: color-mix(in srgb, var(--accent) 45%, transparent); color: #fff; }
/* 气泡内的关闭：与继续按钮同属一枚胶囊，不再是外面单飞的圆钮 */
.queue-hint-x {
  display: inline-flex; align-items: center; justify-content: center;
  width: 18px; height: 18px; padding: 0; margin-left: 1px;
  border: none; border-radius: 50%;
  background: transparent; color: #7d8ea8;
  font-size: 10px; line-height: 1; cursor: pointer;
}
.queue-hint-x:hover { background: rgba(229, 72, 77, 0.22); color: #ffd7d7; }

/* 按中栏实际宽度适配，避免右侧面板展开时工具挤压输出区 */
@container (max-width: 560px) {
  .dev-head { padding: 12px 14px; gap: 8px; }
  .dev-out { padding: 16px; }
  .composer-wrap { padding: 0 12px 12px; }
  .composer { padding: 14px 14px 10px; }
  .bar, .bar-left, .bar-right { gap: 6px; }
  .queue-btn { padding: 0 8px; }
  /* 窄栏优先保留输入与主操作：模型 / 权限文字芯片让位 */
  .model-chip, .perm-chip { display: none; }
  .empty-grid { grid-template-columns: 1fr; }
  .dev-empty { margin-top: 3vh; }
}
@container (max-width: 420px) {
  .api-badge, .path, .head-state { display: none; }
  .box { min-height: 56px; }
}
@media (prefers-reduced-motion: reduce) {
  .gen-hint, .gen-hint .wand, .gen-hint .dots i, .queue-hint, .ask-panel { animation: none; }
}
</style>
