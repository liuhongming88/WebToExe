<script setup lang="ts">
// 🚀 开发者模式终端：全黑极客面板，所有输出直接来自外脑网关（不经过网页 RPA）。
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from "vue";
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
import { api, errMsg } from "../../api/invoke";
import { useFilePreviewStore } from "../../stores/filePreview";
import { isImagePath, isTextPath } from "../../utils/fileKind";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { useLayoutStore } from "../../stores/layout";
import { useSecurityStore } from "../../stores/security";
import { useRouter } from "vue-router";
import type { HubTab } from "./hubTabs";

/**
 * 🛠 工具岛 → 扩展中心任意 Tab（🎁 福利 / 💡 提示词 / 📱 手机 / 👥 专家 / 📦 已安装…）。
 * 组件树深处的甲板拿不到 ExtensionHub 实例，只能把「开哪一页」交回持实例的 MainLayout，
 * 由它 showExtension + 等一帧 + focusTab（旧的两个 emit 已收口成这一个）。
 */
const emit = defineEmits<{ "open-hub": [tab: HubTab] }>();

/**
 * 🐑 / 💰 单切换按钮：默认 🐑 免费网关薅羊毛，点一下弹确认框再切。
 * 确认切 API：没配 → 自动跳 设置 → 模型与API 填 Key；配了 → 自动启用。
 * 取消 → 保持当前模式（不切换）。
 */
async function toggleRoute() {
  if (dev.busy) {
    toast.push("任务执行中，跑完再切", 2200);
    return;
  }
  const toApi = dev.onFreePool; // 当前免费 → 要切 API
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
    await enableApiRoute();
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

/** 确认后启用 API 通道：已配置直接启用；未配置自动跳设置页填 Key */
async function enableApiRoute() {
  // 与 429 自救同源：从「模型与API」的私有 Provider 里挑一个带 Key 的激活，
  // 不用 devmode 那套 localStorage 自定义网关（两套配置必须收敛成同一份）。
  const r = await dev.activatePrivateProvider();
  if (r.ok) {
    toast.push(`已开启 API 通道「${r.name}」：请求走你的 API 💰`, 3000);
    return;
  }
  toast.push(r.error || "API 通道未配置：已跳到 设置 → 模型与API，填好 Key 后再点 💰 启用", 4600);
  void router.push("/settings?tab=models");
}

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

/** 流式行的纯文本分块：代码围栏 → 代码卡片；围栏外的本地路径 → 可点击胶囊 */
type StreamChunk =
  | { kind: "text"; v: string }
  | { kind: "path"; v: string }
  | { kind: "code"; v: string; lang: string };

function linkifyChunk(text: string, out: StreamChunk[]): void {
  let last = 0;
  FILE_PATH_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = FILE_PATH_RE.exec(text))) {
    const start = m.index;
    if (start > 0 && /[A-Za-z0-9_]/.test(text[start - 1])) continue;
    const body = m[0].replace(/^file:\/\/\//, "");
    const rawPath = body.replace(PATH_TRAIL_RE, "");
    if (rawPath.length < 4 || !/[\\/]/.test(rawPath)) continue;
    if (start > last) out.push({ kind: "text", v: text.slice(last, start) });
    out.push({ kind: "path", v: rawPath });
    last = start + rawPath.length;
  }
  if (last < text.length) out.push({ kind: "text", v: text.slice(last) });
}

const streamChunkCache = new Map<string, StreamChunk[]>();

/** 终端流式行按纯文本渲染（黑客帝国绿字），但保留「代码块卡片 + 路径可点」两种能力 */
function streamChunks(text: string): StreamChunk[] {
  if (!text) return [];
  const hit = streamChunkCache.get(text);
  if (hit) return hit;
  const out: StreamChunk[] = [];
  let i = 0;
  while (i < text.length) {
    const start = text.indexOf("```", i);
    if (start < 0) {
      linkifyChunk(text.slice(i), out);
      break;
    }
    if (start > i) linkifyChunk(text.slice(i, start), out);
    const nl = text.indexOf("\n", start + 3);
    const lang = (nl < 0 ? "" : text.slice(start + 3, nl)).trim().slice(0, 14);
    const end = text.indexOf("```", start + 3);
    if (end < 0) {
      // 代码块还没闭合：剩下的都当代码显示（正在往外冒的代码不能吞掉）
      const body = text.slice(nl < 0 ? start + 3 : nl + 1);
      if (body.trim()) out.push({ kind: "code", v: body, lang });
      // 只有围栏头、正文还没到（模型这轮改走工具调用了）：什么都不渲染，别留个 "cpp" 残影
      break;
    }
    const body = text.slice(nl < 0 ? start + 3 : nl + 1, end);
    if (body.trim()) out.push({ kind: "code", v: body, lang });
    i = end + 3;
  }
  if (streamChunkCache.size > 24) streamChunkCache.clear();
  streamChunkCache.set(text, out);
  return out;
}

/** 胶囊里的文件名（路径可能很长，终端里只显示尾部） */
function chunkFileName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() || path;
}

const dev = useDevmodeStore();
const project = useProjectStore();
const skills = useSkillsStore();
const agent = useAgentStore();
const toast = useToastStore();
const layout = useLayoutStore();
const security = useSecurityStore();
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
const permMenuOpen = ref(false);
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
  permMenuOpen.value = false;
}
const permLabel = computed(() => PERM.find((p) => p.id === dev.runPermission)?.label ?? "自动允许");
/**
 * 🎤 语音输入：说一句 → 转文字填进需求框（Web Speech API，不可用就明说，不静默失败）。
 */
const listening = ref(false);
let rec: { stop: () => void } | null = null;
function toggleMic() {
  const Ctor =
    (window as unknown as { SpeechRecognition?: new () => unknown; webkitSpeechRecognition?: new () => unknown })
      .SpeechRecognition ??
    (window as unknown as { webkitSpeechRecognition?: new () => unknown }).webkitSpeechRecognition;
  if (!Ctor) {
    toast.push("当前环境不支持语音识别", 2400);
    return;
  }
  if (listening.value) {
    try {
      rec?.stop();
    } catch {
      /* 已结束 */
    }
    listening.value = false;
    return;
  }
  const r = new Ctor() as {
    lang: string;
    interimResults: boolean;
    continuous: boolean;
    onresult: ((e: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
    onend: (() => void) | null;
    onerror: (() => void) | null;
    start: () => void;
    stop: () => void;
  };
  r.lang = "zh-CN";
  r.interimResults = false;
  r.continuous = false;
  r.onresult = (e) => {
    const text = Array.from({ length: e.results.length }, (_, i) => e.results[i][0]?.transcript ?? "")
      .join("")
      .trim();
    if (text) draft.value = (draft.value ? `${draft.value}\n` : "") + text;
  };
  r.onend = () => {
    listening.value = false;
  };
  r.onerror = () => {
    listening.value = false;
    toast.push("没听清，再说一次？", 2200);
  };
  try {
    r.start();
    rec = r;
    listening.value = true;
  } catch {
    listening.value = false;
  }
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
/** 头部 ⋯ 三点气泡：收纳外部抓取等终端操作（外脑网关已并入极客保险箱，不再放这里） */
const headMenuOpen = ref(false);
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
 * 等待计时：dev.busy 一开跑就起表，每秒 +1；收工归零。
 * 用户口径「把等待时间优化一下」——原来只有一句「正在极速生成中」，等 40 秒也不知道是卡死还是在跑，
 * 现在至少给一个可核对的时间刻度；超过 30 秒再补一句「工具链还在跑，别关窗口」。
 */
const busySec = ref(0);
let busyTicker: ReturnType<typeof setInterval> | null = null;
function stopBusyTicker() {
  if (busyTicker !== null) {
    clearInterval(busyTicker);
    busyTicker = null;
  }
}
watch(
  () => dev.busy,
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
/** 中间输出区只保留：人机对话（req）、流式生成（stream）、最终结果（ok）。
 *  sys / warn / err 这类「调用了什么、为什么失败」的技术提示已同步到右侧日志，
 *  不再占用中间区刷屏。 */
const CENTER_KINDS = new Set<string>(["req", "stream", "reason", "ok"]);
const centerLines = computed(() => dev.lines.filter((l) => CENTER_KINDS.has(l.kind)));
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

/** 头部 ⋯ 气泡里的外部抓取：先关菜单再触发（抓取进度走 toast + 按钮 spinner） */
function headScrapling() {
  headMenuOpen.value = false;
  void manualScraplingTakeover();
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
  const el = (e.target as HTMLElement | null)?.closest?.("[data-file-path]") as HTMLElement | null;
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
  mentionList.value = list;
  mentionIdx.value = 0;
  mentionOpen.value = list.length > 0;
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
  headMenuOpen.value = false;
  addMenuOpen.value = false;
  permMenuOpen.value = false;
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
    else if (permMenuOpen.value) permMenuOpen.value = false;
  }
}

onMounted(() => {
  void skills.ensure();
  document.addEventListener("click", onDocClick);
  document.addEventListener("keydown", onDocKeydown);
});
onUnmounted(() => {
  document.removeEventListener("click", onDocClick);
  document.removeEventListener("keydown", onDocKeydown);
});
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
      <span class="title">开发者模式 · API 终端</span>
      <span class="path" :title="project.root || '尚未创建项目目录'">
        {{ projectPathLabel }}
      </span>
      <!-- 头部 ⋯ 三点气泡：外脑网关已并入极客保险箱，这里只收终端操作（外部抓取） -->
      <button
        class="dots-btn"
        :class="{ open: headMenuOpen, busy: scraplingBusy }"
        :disabled="scraplingBusy"
        title="更多操作"
        aria-label="更多操作"
        @click.stop="headMenuOpen = !headMenuOpen"
      >
        <span v-if="scraplingBusy" class="spinner" />
        <svg v-else viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true">
          <circle cx="5" cy="12" r="1.9" /><circle cx="12" cy="12" r="1.9" /><circle cx="19" cy="12" r="1.9" />
        </svg>
      </button>
      <div v-if="headMenuOpen" class="pop head-pop" @click.stop>
        <button class="pop-item" :disabled="scraplingBusy" @click="headScrapling">
          🕷️ 外部引擎抓取{{ scraplingBusy ? "（抓取中…）" : "" }}
        </button>
      </div>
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
      <div class="dev-flow">
      <div v-if="hiddenCount > 0" class="ln sys">…（前 {{ hiddenCount }} 行已折叠，仅显示末尾 {{ tailLimit }} 行）</div>
      <template v-for="l in tailLines" :key="l.id">
        <!-- 流式行统一走纯文本绿字（黑客帝国观感），块内再区分代码卡片 / 路径胶囊 -->
        <div v-if="l.kind === 'stream'" class="stream-plain">
          <template v-for="(c, ci) in streamChunks(l.text)" :key="ci">
            <!-- 代码块不再套 <pre> 卡片：终端要的是一整条连着的绿字，卡片会截断换行 → 横向滚动条 -->
            <span v-if="c.kind === 'code'" class="stream-code">{{ c.v }}</span>
            <a
              v-else-if="c.kind === 'path'"
              class="file-link"
              href="#"
              :data-file-path="c.v"
              :title="`点击预览：${c.v}`"
            ><span class="fl-ico">{{ isImagePath(c.v) ? "🖼" : isTextPath(c.v) ? "📄" : "📦" }}</span>{{ chunkFileName(c.v) }}</a>
            <span v-else>{{ c.v }}</span>
          </template>
        </div>
        <!-- 思考链（reasoning_content）：灰字独立块，边生成边下滚，不混正文/代码 -->
        <div v-else-if="l.kind === 'reason'" class="reason-block" :class="{ open: expandedReasons.has(l.id) }">
          <button type="button" class="reason-tag" :title="expandedReasons.has(l.id) ? '点击收起思考' : '点击展开思考'" @click="toggleReason(l.id)">
            💭 思考<span class="reason-caret">{{ expandedReasons.has(l.id) ? "▾" : "▸" }}</span>
          </button>
          <pre v-if="expandedReasons.has(l.id)" class="reason-text">{{ l.text }}</pre>
        </div>
        <div v-else class="ln" :class="l.kind">{{ l.text }}</div>
      </template>
      <span v-if="dev.busy" class="cursor">▍</span>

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
      </div>
    </div>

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
      <!-- 生成中提示：首 token 到达前说「深度思考」，已经在往外冒正文/代码才说「极速生成」，
           再挂一个秒表 + 长等待说明，别让人对着一个假进度干等 -->
      <div v-if="dev.busy" class="gen-hint" :class="{ thinking: !dev.streamSeenText }">
        <span class="wand">{{ dev.streamSeenText ? "🪄" : "🧠" }}</span>
        <span>{{ dev.streamSeenText ? "正在极速生成中" : "WebToExeLhm 正在深度思考，请稍后" }}</span>
        <span class="elapsed" :title="`已等待 ${busySec} 秒`">{{ busySec }}s</span>
        <span v-if="queue.pending.length" class="queue-count">· 已排队 {{ queue.pending.length }}</span>
        <span v-if="busySec >= 30" class="slow-note">· 工具链还在跑，别关窗口</span>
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
            <div class="mini-wrap">
              <button
                class="icon plus"
                :class="{ open: addMenuOpen }"
                title="添加：新建项目 / 打开目录 / 打开文件 / 选择图片"
                aria-label="添加"
                @click.stop="addMenuOpen = !addMenuOpen; permMenuOpen = false"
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
            <div class="mini-wrap">
              <button
                class="icon shield"
                :class="{ open: permMenuOpen, full: dev.runPermission === 'full' }"
                :title="`权限：${permLabel}（点开切换三档）`"
                aria-label="权限"
                @click.stop="permMenuOpen = !permMenuOpen; addMenuOpen = false"
              >
                🛡
              </button>
              <div v-if="permMenuOpen" class="mini-pop perm-pop">
                <div class="mini-head">权限（当前：{{ permLabel }}）</div>
                <button
                  v-for="p in PERM"
                  :key="p.id"
                  class="mini-item perm-item"
                  :class="{ on: dev.runPermission === p.id, warn: p.id === 'full' }"
                  @click.stop="setPermLevel(p.id)"
                >
                  <span class="perm-name">{{ p.label }}</span>
                  <span class="perm-tip">{{ p.tip }}</span>
                </button>
              </div>
            </div>
            <!-- 🐑 / 💰 单切换按钮：默认 🐑 免费薅羊毛，点一下弹确认框再切（确认切 API 未配置会跳设置页） -->
            <div class="route-switch" role="group" aria-label="计费线路">
              <button
                class="pill route-chip"
                :class="dev.onFreePool ? 'free' : 'api'"
                :title="
                  dev.onFreePool
                    ? '当前：本地网关薅羊毛 🐑（免 Key）· 点击切 API 通道'
                    : '当前：API 通道 💰（走你的 Key）· 点击切回免费薅羊毛'
                "
                :aria-pressed="dev.onFreePool"
                @click.stop="toggleRoute"
              >
                {{ dev.onFreePool ? "🐑" : "💰" }}
              </button>
            </div>
            <!-- 🧪 测试不限流：只跳过本机网关的每日额度闸，便于联调；进程重启自动复原。
                 开发期（import.meta.env.DEV）可见，正式包自动隐藏。 -->
            <button
              v-if="isDev"
              class="pill test-chip"
              :class="{ on: testUnlimited }"
              :title="
                testUnlimited
                  ? '测试不限流：已开启（跳过本机网关每日额度闸 · 重启自动复原）· 点击关闭'
                  : '测试不限流：已关闭 · 点击跳过本机网关每日额度闸（仅调试用）'
              "
              :aria-pressed="testUnlimited"
              @click.stop="toggleTestUnlimited"
            >
              🧪
            </button>
            <button
              class="pill debate-chip"
              :class="{ on: agent.debateUiOn }"
              :title="
                agent.debateUiOn
                  ? '圆桌辩论：已开启（多专家交叉质询后再落方案）· 点击关闭'
                  : '圆桌辩论：已关闭 · 点击开启（多专家交叉质询后再落方案）'
              "
              :aria-label="agent.debateUiOn ? '关闭圆桌辩论' : '开启圆桌辩论'"
              @click.stop="agent.toggleDebate()"
            >
              ⚔️
            </button>
            <button
              class="icon prompt"
              title="💡 提示词库：打开扩展中心【提示词】Tab，搜索 prompts.chat 一键取用"
              aria-label="提示词库"
              @click.stop="emit('open-hub', 'prompts')"
            >
              💡
            </button>
          </div>

          <div class="bar-right">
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
              title="截图：抓一张当前屏幕，把图片路径插进需求里"
              aria-label="截图"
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
  overflow: hidden;
  background: #0d1117; color: #c9d1d9;
  font-family: "Cascadia Mono", Consolas, monospace;
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--accent) 12%, transparent), inset 0 0 40px color-mix(in srgb, var(--accent) 5%, transparent);
}
.dev-head {
  position: relative;
  display: flex; align-items: center; gap: 10px;
  padding: 10px 14px; border-bottom: 1px solid #1f2633; background: #11161f;
}
/* 顶栏底部一条极细的发光分隔线（青色渐变，两端淡出） */
.dev-head::after {
  content: ""; position: absolute; left: 0; right: 0; bottom: -1px; height: 1px;
  background: linear-gradient(90deg, transparent, color-mix(in srgb, var(--accent) 55%, transparent), transparent);
  pointer-events: none;
}
/* P1-1 熔断自愈出口条：黄色警示 + 三个可选续跑动作 */
.breaker-bar {
  display: flex; align-items: flex-start; gap: 8px;
  padding: 8px 12px; flex-shrink: 0;
  background: rgba(250, 204, 21, 0.1);
  border-bottom: 1px solid rgba(250, 204, 21, 0.35);
  color: #fbbf24; font-size: 12px; line-height: 1.5;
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
  color: #1a1a1a; background: #fbbf24;
}
.bz-btn:hover { filter: brightness(1.08); }
.bz-btn:active { transform: translateY(1px); }
.bz-x {
  all: unset; cursor: pointer; width: 20px; height: 20px; line-height: 1;
  display: inline-flex; align-items: center; justify-content: center;
  border-radius: 5px; opacity: 0.7; font-size: 15px;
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
.title { font-size: 13px; font-weight: 700; white-space: nowrap; }
.path {
  flex: 1; min-width: 0; max-width: 260px; font-size: 11px; color: #6e7d91;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
/* 头部 ⋯ 三点气泡按钮：替代原「外脑网关 / 外部抓取」两个文字按钮 */
.dots-btn {
  flex-shrink: 0; width: 30px; height: 26px;
  display: inline-flex; align-items: center; justify-content: center;
  border: 1px solid #263043; border-radius: 8px; cursor: pointer;
  background: #131a26; color: #8ab4f8;
}
/* 悬停点亮：和输入区 .icon 按钮同一套（青色描边 + 背景提亮 + 外发光），
   原来只把边框/文字换 accent 色，背景还是深色，图标看起来依旧暗淡 */
.dots-btn:hover, .dots-btn.open {
  border-color: rgba(122, 176, 255, 0.62);
  background: linear-gradient(180deg, rgba(122, 176, 255, 0.26), rgba(122, 176, 255, 0.10));
  color: #ffffff;
  box-shadow: 0 0 12px rgba(110, 170, 255, 0.40);
}
.dots-btn.busy { cursor: wait; }
.dots-btn .spinner {
  width: 12px; height: 12px; border-radius: 50%;
  border: 2px solid rgba(138, 180, 248, 0.3); border-top-color: #8ab4f8;
  animation: dots-spin 0.8s linear infinite;
}
@keyframes dots-spin { to { transform: rotate(360deg); } }

.dev-out {
  flex: 1; min-height: 0; padding: 12px 14px; overflow: auto;
  /* 内容贴底生长：内容不满一屏时从底部往上排，新行永远从底部冒出、旧行被顶上去
     （用户要的是「向上滚」的黑客帝国观感，不是从顶部一行行往下堆） */
  display: flex; flex-direction: column;
  font-size: 12.5px; line-height: 1.6; word-break: break-all; max-width: 100%;
  background: #0d1117;
  /* 滚动条常显（不悬浮、不自动隐藏）：内容超出一屏时用户一眼能看到还有多少 */
  scrollbar-gutter: stable;
  scrollbar-width: thin;
  scrollbar-color: #30363d #0d1117;
}
.dev-out::-webkit-scrollbar { width: 10px; height: 10px; }
.dev-out::-webkit-scrollbar-track { background: #0d1117; }
/* 贴底锚点：margin-top:auto 只把整体推到可视区底部；内容超一屏时 auto 归零，
   .dev-out 仍可正常滚到最顶端（不用 justify-content:flex-end——那个在 overflow 容器里会吃掉顶部内容） */
.dev-flow {
  margin-top: auto;
  flex: 0 0 auto;
  width: 100%;
  min-height: 0;
}
.dev-out::-webkit-scrollbar-thumb {
  background: #30363d; border-radius: 6px; border: 2px solid #0d1117;
}
.dev-out::-webkit-scrollbar-thumb:hover { background: #484f58; }
.ln {
  display: block; white-space: pre-wrap; word-break: break-all; max-width: 100%;
  font-family: "Cascadia Mono", Consolas, monospace;
}
/* 三色收敛：平台 = 蓝 / 用户与正文 = 白 / 代码 = 绿 */
.ln.sys { color: #79a9e6; font-size: 11.5px; }
.ln.req { color: #e6edf3; font-weight: 700; }
.ln.stream { color: #e6edf3; }
.ln.ok { color: #79a9e6; }
.ln.warn { color: #79a9e6; }
.ln.err { color: #79a9e6; }
.cursor { color: #e6edf3; }

/* —— 流式 Markdown：聊天正文白色，说明性小字另走 .ln.sys 蓝色，代码块独立深色卡片 —— */
.md { color: #e6edf3; font-size: 12.5px; line-height: 1.62; }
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
  --stream-ink: #79c0ff;
  --stream-ink-border: rgba(121, 192, 255, 0.35);
  --stream-ink-bg: rgba(121, 192, 255, 0.12);
}
.stream-plain {
  /* 正文固定白色，代码固定绿色（不再随顶部圆点切换） */
  color: #e6edf3; font-size: 12.5px; line-height: 1.62;
  white-space: pre-wrap; word-break: break-all;
  font-family: "Cascadia Mono", Consolas, monospace;
  padding: 4px 0;
}
/* 流式行里的代码正文：固定绿色 */
.stream-plain :deep(.stream-code) { color: #7ee787; }
/* 流式行里的路径胶囊：保持可点，蓝色链接 */
.stream-plain :deep(.file-link) {
  display: inline-flex; align-items: baseline; gap: 3px;
  padding: 0 6px; margin: 0 2px; border-radius: 6px;
  border: 1px solid rgba(121, 169, 230, 0.35);
  background: rgba(121, 169, 230, 0.12);
  color: #79a9e6; text-decoration: none; word-break: break-all;
}
/* 思考块：默认折叠成一行「💭 思考」标签，点开才显示 reasoning 正文（省界面空间，不看就不刷大段） */
.reason-block {
  margin: 6px 0 8px;
  padding: 4px 10px;
  border-left: 2px solid rgba(139, 148, 158, 0.55);
  background: rgba(139, 148, 158, 0.08);
  border-radius: 0 6px 6px 0;
}
.reason-block.open { padding: 6px 10px 7px; }
.reason-tag {
  display: inline-flex; align-items: center; gap: 5px;
  margin: 0; padding: 0; border: 0; background: none;
  font-size: 10.5px; letter-spacing: .3px;
  color: #8b949e; cursor: pointer; user-select: none;
  font-family: inherit; line-height: 1.5;
}
.reason-tag:hover { color: #c9d1d9; }
.reason-caret { font-size: 9px; opacity: .8; }
.reason-block.open .reason-tag { margin-bottom: 4px; }
.reason-text {
  margin: 0; padding: 0;
  font-size: 11.5px; line-height: 1.6;
  color: #9aa4ae; opacity: .92;
  white-space: pre-wrap; word-break: break-word;
  font-family: "Cascadia Mono", Consolas, monospace;
}
.md :deep(p) { margin: 6px 0; }
.md :deep(h1), .md :deep(h2), .md :deep(h3), .md :deep(h4) {
  margin: 12px 0 6px; font-size: 13px; color: #c9d1d9; font-weight: 700;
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
  color: #79c0ff; text-decoration: none; word-break: break-all;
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
  background: #161b22; color: #79c0ff;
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
  color: #c9d1d9; font-family: "Cascadia Mono", Consolas, monospace;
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
.dev[data-accent="white"] .md :deep(pre.code-card code:not(.hljs)) { color: #e6edf3; }
.dev[data-accent="default"] .md :deep(pre.code-card code:not(.hljs)) { color: #a5d6ff; }
/* highlight.js 令牌配色：默认（蓝紫基调）+ 护眼绿覆盖 */
.md :deep(.hljs-keyword), .md :deep(.hljs-built_in), .md :deep(.hljs-selector-tag) { color: #79c0ff; }
.md :deep(.hljs-type), .md :deep(.hljs-class .hljs-title), .md :deep(.hljs-title.class_) { color: #79c0ff; }
.md :deep(.hljs-string), .md :deep(.hljs-regexp) { color: #7ee787; }
.md :deep(.hljs-comment), .md :deep(.hljs-quote) { color: #8b949e; font-style: italic; }
.md :deep(.hljs-number), .md :deep(.hljs-literal) { color: #ffa657; }
.md :deep(.hljs-title), .md :deep(.hljs-function .hljs-title), .md :deep(.hljs-title.function_) { color: #d2a8ff; }
.md :deep(.hljs-attr), .md :deep(.hljs-attribute), .md :deep(.hljs-property) { color: #79c0ff; }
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
.dev[data-accent="white"] .md :deep(.hljs-title.class_) { color: #e6edf3; }
.dev[data-accent="white"] .md :deep(.hljs-string),
.dev[data-accent="white"] .md :deep(.hljs-regexp) { color: #c9d6e4; }
.dev[data-accent="white"] .md :deep(.hljs-comment),
.dev[data-accent="white"] .md :deep(.hljs-quote) { color: #6a737d; font-style: italic; }
.dev[data-accent="white"] .md :deep(.hljs-number),
.dev[data-accent="white"] .md :deep(.hljs-literal) { color: #e6edf3; }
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
.dev[data-accent="default"] .md :deep(.hljs-selector-tag) { color: #79c0ff; }
.dev[data-accent="default"] .md :deep(.hljs-type),
.dev[data-accent="default"] .md :deep(.hljs-class .hljs-title),
.dev[data-accent="default"] .md :deep(.hljs-title.class_) { color: #79c0ff; }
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
.dev[data-accent="default"] .md :deep(.hljs-property) { color: #79c0ff; }
.dev[data-accent="default"] .md :deep(.hljs-variable),
.dev[data-accent="default"] .md :deep(.hljs-params) { color: #ffa198; }
.dev[data-accent="default"] .md :deep(.hljs-meta),
.dev[data-accent="default"] .md :deep(.hljs-meta .hljs-keyword) { color: #8b949e; }

/* 头部标题（固定，三个圆点不改这里） */
.title { color: #e6edf3; }

/* —— 底部 Composer：深色圆角指令框（对齐截图布局） —— */
.composer-wrap {
  flex-shrink: 0; padding: 0 12px 12px;
  background: #0d1117;
  /* 开机视频层是 z-index:3000；对话框必须浮在视频之上，否则会被整块盖住 */
  position: relative; z-index: 3001;
  /* 强制居中：无论中栏多宽，输入框都稳定停在中栏底部正中 */
  display: flex; flex-direction: column; align-items: center;
  /* min-width:0 必须留着：flex 子项默认 min-width:auto，工具条的最小内容宽度
     会把 wrap（连同输入框）撑得比中栏还宽，右侧越过中栏边界压到右栏。
     max-width:100% 再兜一层，保证对话框永远收在中栏内。 */
  width: 100%; max-width: 100%; min-width: 0; box-sizing: border-box;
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
.gen-hint.thinking { color: #a78bfa; }
.gen-hint.thinking .wand { animation: breathe 2.4s ease-in-out infinite; }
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
  /* 中栏再宽也不无限拉长：封顶 900px 并水平居中；100% 保证永不越出中栏 */
  width: 100%; max-width: min(900px, 100%); min-width: 0; box-sizing: border-box;
  padding: 12px 14px 10px;
  border: 1px solid #263043; border-radius: 16px;
  /* 暗色渐变 + 顶部微高光：输入区与工具栏融为一个整体 */
  background: linear-gradient(180deg, #161c27 0%, #11151d 100%);
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.04),
    0 10px 30px rgba(0, 0, 0, 0.45),
    0 0 22px color-mix(in srgb, var(--accent) 7%, transparent);
  transition: border-color 0.15s, box-shadow 0.15s;
}
.composer:focus-within {
  border-color: var(--accent);
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.06),
    0 10px 30px rgba(0, 0, 0, 0.5),
    0 0 28px color-mix(in srgb, var(--accent) 24%, transparent);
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
  width: 100%; min-height: 54px; resize: none;
  padding: 2px 4px 8px; border: none; background: transparent;
  color: #c9d1d9; font-family: inherit; font-size: 13.5px; line-height: 1.6; outline: none;
}
.box::placeholder { color: #6b7a90; }
.box:disabled { opacity: 0.6; }
.bar { display: flex; align-items: center; gap: 8px; }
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
.mini-pop.perm-pop { min-width: 252px; }
.mini-head { padding: 4px 8px 6px; font-size: 11px; color: #6e7d91; }
.mini-item {
  display: flex; align-items: center; gap: 8px; width: 100%; text-align: left;
  padding: 7px 9px; border: 1px solid transparent; border-radius: 8px;
  background: transparent; color: #c9d1d9; font-family: inherit; font-size: 12px; cursor: pointer;
}
.mini-item:hover { background: #222a39; color: #fff; }
.mini-item.on { background: color-mix(in srgb, var(--accent) 16%, transparent); color: #9ec5ff; }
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
.mention-name { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: #9ec5ff; }
.mention-sub { flex-shrink: 0; font-size: 10.5px; color: #6e7d91; }
.bar-left { flex: 1; min-width: 0; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
/* 🎤 正在收音：蓝环点亮，一眼看出话筒开着 */
.icon.mic.active {
  background: rgba(91, 157, 255, 0.22);
  border-color: rgba(91, 157, 255, 0.7);
  color: #fff;
}
.dev-seg { margin-right: 2px; }
.bar-right { flex-shrink: 0; display: flex; align-items: center; gap: 10px; }
.icon {
  flex-shrink: 0; width: 30px; height: 30px;
  display: inline-flex; align-items: center; justify-content: center;
  border: 1px solid transparent; border-radius: 999px; cursor: pointer;
  background: #1d2330; color: #cfd8e6;
  font-family: inherit; font-size: 16px; line-height: 1;
}
/* 统一悬停点亮：青色描边 + 背景提亮 + 外发光，和底部气泡坞一致（原来只从 #1d2330 微变深，几乎看不见） */
.icon:hover, .icon.open {
  border-color: rgba(122, 176, 255, 0.62);
  background: linear-gradient(180deg, rgba(122, 176, 255, 0.26), rgba(122, 176, 255, 0.10));
  color: #ffffff;
  box-shadow: 0 0 12px rgba(110, 170, 255, 0.40);
}
.icon:active { transform: scale(0.94); }
.icon.plus { font-size: 15px; font-weight: 700; }
/* 💡 提示词库：淡青光效，与 🎁 金色区分开（同类直达入口，不同语义） */
.icon.prompt { font-size: 14px; color: #8fd8ff; }
.icon.prompt:hover {
  border-color: rgba(120, 200, 255, 0.55);
  background: rgba(110, 190, 255, 0.14);
  box-shadow: 0 0 12px rgba(110, 190, 255, 0.32);
}
/* 🎁 福利领取：金色光效，悬停泛金光（区别于普通工具图标） */
.icon.welfare { font-size: 14px; color: #ffcf6b; }
.icon.welfare:hover {
  border-color: rgba(255, 200, 100, 0.55);
  background: rgba(255, 190, 90, 0.14);
  box-shadow: 0 0 12px rgba(255, 190, 90, 0.35);
}
/* 胶囊：只保留技能下拉，文字超长用省略号，完整名称走 Tooltip */
.pill {
  display: inline-flex; align-items: center; gap: 6px;
  height: 30px; padding: 0 12px;
  border: 1px solid transparent; border-radius: 999px; cursor: pointer;
  background: #1d2330; color: #aebbd0;
  font-family: inherit; font-size: 12px; white-space: nowrap;
  max-width: 130px; overflow: hidden; text-overflow: ellipsis;
}
.pill:hover { border-color: #3a465c; color: #e6edf3; }
/* 🐑 / 💰 双图标直选线路：绿色=本地网关薅羊毛（免 Key），金色=API 通道。
   两个图标常驻，选中的高亮，未选中的降饱和——点哪个就是哪个模式。 */
.route-switch {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  flex-shrink: 0;
}
.pill.route-chip {
  max-width: none;
  width: 30px;
  flex-shrink: 0;
  padding: 0;
  gap: 0;
  white-space: nowrap;
  justify-content: center;
  font-size: 14px;
  opacity: 0.45;
  filter: saturate(0.5);
  transition: opacity 0.15s ease, border-color 0.15s ease;
}
.pill.route-chip.active {
  opacity: 1;
  filter: none;
}
.pill.route-chip.free {
  background: rgba(52, 199, 123, 0.14);
  border-color: rgba(52, 199, 123, 0.5);
  color: #7fe3aa;
}
.pill.route-chip.free:hover { border-color: rgba(52, 199, 123, 0.8); color: #a8f0c6; }
.pill.route-chip.api {
  background: rgba(255, 196, 61, 0.12);
  border-color: rgba(255, 196, 61, 0.5);
  color: #ffd98a;
}
.pill.route-chip.api:hover { border-color: rgba(255, 196, 61, 0.8); color: #ffe7b3; }
/* 🧪 测试不限流（调试专用）：关闭时低存在感，开启时青色常亮 */
.pill.test-chip {
  max-width: none;
  width: 30px;
  flex-shrink: 0;
  padding: 0;
  gap: 0;
  justify-content: center;
  font-size: 14px;
  opacity: 0.45;
  filter: saturate(0.5);
  transition: opacity 0.15s ease, border-color 0.15s ease;
}
.pill.test-chip.on {
  opacity: 1;
  filter: none;
  background: rgba(56, 214, 214, 0.14);
  border-color: rgba(56, 214, 214, 0.65);
  color: #9af0f0;
}
/* ⚔️ 圆桌辩论：关闭时压低存在感，开启时红灯常亮 */
.pill.debate-chip {
  max-width: none;
  width: 30px;
  flex-shrink: 0;
  padding: 0;
  gap: 0;
  justify-content: center;
  font-size: 14px;
  opacity: 0.55;
  filter: grayscale(1);
}
.pill.debate-chip:hover { opacity: 0.85; filter: none; }
.pill.debate-chip.on {
  opacity: 1;
  filter: none;
  background: rgba(255, 123, 123, 0.14);
  border-color: rgba(255, 123, 123, 0.55);
  color: #ffb3b3;
}
.pill svg { flex-shrink: 0; opacity: 0.85; }
.pill-text { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* 圆形发送 */
.send {
  flex-shrink: 0; width: 34px; height: 34px;
  display: inline-flex; align-items: center; justify-content: center;
  border: none; border-radius: 50%; cursor: pointer;
  background: #e6edf7; color: #0b0e14;
  transition: background 0.15s, transform 0.15s;
}
.send:hover:not(:disabled) { background: #fff; transform: translateY(-1px); }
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
  background: #0f141c; color: #c9d1d9; outline: none; font-family: inherit;
}
.pop.skill-pop .skill-search input:focus { border-color: var(--accent); }
.pop.skill-pop .skill-clear {
  flex-shrink: 0; width: 22px; height: 22px; border: none; border-radius: 4px;
  background: transparent; color: #6e7d91; font-size: 12px; cursor: pointer;
}
.pop.skill-pop .skill-clear:hover { background: #222a39; color: #c9d1d9; }
.pop.skill-pop .pop-item.skill-item { display: flex; align-items: center; gap: 8px; width: 100%; }
.pop.skill-pop .skill-name { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.pop.skill-pop .skill-ver { flex-shrink: 0; font-size: 10.5px; color: #6e7d91; }
.pop.skill-pop .skill-empty { padding: 7px 10px 9px; font-size: 11.5px; color: #6e7d91; }
/* 权限三档已搬进工具岛甲板（seg 分段按钮），这里不再留旧下拉样式 */
/* 头部 ⋯ 气泡：从 dev-head 向下弹出，右对齐（覆盖 .pop 默认的向上/左对齐） */
.pop.head-pop { top: calc(100% + 6px); bottom: auto; left: auto; right: 12px; min-width: 180px; z-index: 95; }
.pop-head { padding: 6px 10px 8px; font-size: 11px; color: #6e7d91; }
.pop-item {
  text-align: left; white-space: nowrap; font-size: 12.5px; padding: 8px 10px;
  border: none; border-radius: 6px; background: transparent; color: #c9d1d9; cursor: pointer;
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
.ask-skip:hover { color: #c9d1d9; border-color: var(--accent); }
.ask-q {
  margin: 4px 0 12px;
  font-size: 13px; line-height: 1.65; color: #e6edf3;
  font-family: "Cascadia Mono", Consolas, monospace;
  word-break: break-word;
}
.ask-options {
  display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 12px;
}
.ask-opt {
  padding: 7px 14px; border-radius: 8px; cursor: pointer;
  border: 1px solid #2b3547; background: #1d2330; color: #c9d1d9;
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
  color: #e6edf3; font-family: inherit; font-size: 12.5px; line-height: 1.5;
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
  border: 1px solid #3a4658; background: #222a39; color: #c9d1d9;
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
  color: #9ec5ff; font-family: inherit; font-size: 12px;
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
</style>
