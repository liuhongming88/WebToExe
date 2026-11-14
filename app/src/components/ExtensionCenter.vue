<!-- 扩展中心：插件与免费大模型网关入口。
     Popover 版：从侧边栏「扩展中心」按钮向上展开的气泡卡片（父级须为 relative）。
     V6.2.0 网关原生化：网关内嵌在主程序里（与主程序同生共死，软件开即在线），
     不再读 gateway.json、不再探测/拉起外挂网关——直接写死默认基址并调 GET /v1/models。
     V6.3 极简重构：面板按「三个极简区块（类似 iOS 设置）」组织——
       A 大模型：下拉框 + 一键获取（成功打勾），今日额度压缩为一行小字；
       B 接入新工具：单输入框（网址→网页插件 / 软件名→skill 插件），彻底废弃手动选文件；
       C 我的插件：图标 + 名字 + 运行 + 卸载，隐藏底层 ID（web-tool-…），报错友好化。 -->
<script setup lang="ts">
import { ref, computed, watch } from "vue";
import { storeToRefs } from "pinia";
import { usePluginStore } from "../stores/pluginStore";
import { useDevmodeStore } from "../stores/devmode";
import { useWebchatStore } from "../stores/webchat";
import { useAutoScavengeStore } from "../stores/autoScavenge";
import { useSecurityStore } from "../stores/security";
import { useUsageStore } from "../stores/usage";
import { useProjectStore } from "../stores/project";
import { summarizeMapReduce, type SummarizeSource } from "../stores/summarizeAgent";
import UsagePanel from "./common/UsagePanel.vue";
import { api, errMsg, type Provider, type PluginInfo, type WebSiteInfo } from "../api/invoke";
import { open as openDialog } from "@tauri-apps/plugin-dialog";

// ---- V6.5 补充 · 手动封装本地 EXE（GUI/CLI 交互插件）----
// 用户明确知道软件支持命令行传参（如 xxx.exe --input file）时，可在此填写启动参数模板；
// GUI 程序选择「GUI 交互」模式，主脑经 open_app + 截图 + 键鼠模拟操作，调用后 checkOutput 核验产物。
const manualExeOpen = ref(false);
const manualExeBusy = ref(false);
const manualExePath = ref("");
const manualExeName = ref("");
const manualExeDesc = ref("");
const manualExeInteraction = ref<"cli" | "gui">("cli");
const manualExeArgsTemplate = ref("");
const manualExeOutput = ref("");
const manualExeMsg = ref<{ ok: boolean; text: string } | null>(null);

/** 选择本地 exe 文件 */
async function pickExeFile() {
  const sel = await openDialog({
    multiple: false,
    title: "选择要封装的可执行文件",
    filters: [{ name: "可执行文件", extensions: ["exe"] }],
  });
  if (sel && typeof sel === "string") {
    manualExePath.value = sel;
    if (!manualExeName.value) {
      manualExeName.value = sel.split(/[\\/]/).pop()?.replace(/\.exe$/i, "") ?? "";
    }
  }
}

/** 提交手动封装：调 api.exeToPlugin（传交互类型/参数模板/输出文件） */
async function submitManualExe() {
  if (!manualExePath.value) {
    manualExeMsg.value = { ok: false, text: "请先选择要封装的 .exe 文件" };
    return;
  }
  manualExeBusy.value = true;
  manualExeMsg.value = null;
  try {
    const outputs = manualExeOutput.value
      .split(/[,;\n]/)
      .map((s) => s.trim())
      .filter(Boolean);
    const info = await api.exeToPlugin({
      exePath: manualExePath.value,
      name: manualExeName.value || undefined,
      description: manualExeDesc.value || undefined,
      interactionType: manualExeInteraction.value,
      exeArgsTemplate: manualExeArgsTemplate.value || undefined,
      outputFiles: outputs.length ? outputs : undefined,
    });
    manualExeMsg.value = {
      ok: true,
      text:
        info.interactionType === "gui"
          ? `✓ 「${info.name}」已封装为 GUI 交互插件（主脑可用 open_app + 截图 + 键鼠操作它）`
          : `✓ 「${info.name}」已封装为命令行工具`,
    };
    manualExePath.value = "";
    manualExeArgsTemplate.value = "";
    manualExeOutput.value = "";
    void pluginStore.fetchPlugins();
  } catch (e) {
    manualExeMsg.value = { ok: false, text: `封装失败：${errMsg(e)}` };
  } finally {
    manualExeBusy.value = false;
  }
}

// V6.5-3 长文本归纳入口：收集项目源码 → Map-Reduce → 架构说明书
const docBusy = ref(false);
const docResult = ref("");
const SRC_RE = /\.(cpp|cc|cxx|c|h|hpp|hh|py|html?|js|ts|json|md|txt)$/i;

async function analyzeProjectDocs() {
  const proj = useProjectStore();
  const root = proj.root;
  if (!root) {
    docResult.value = "请先选择一个项目目录（顶部切换项目）。";
    return;
  }
  docBusy.value = true;
  docResult.value = "正在收集项目源码…";
  try {
    const a = await api.analyzeProject(root);
    const srcs: SummarizeSource[] = [];
    let total = 0;
    for (const f of a.files.filter((x) => SRC_RE.test(x.path)).slice(0, 15)) {
      if (total > 200_000) break;
      total += f.bytes;
      const b = await api.readProjectFiles(root, [f.path]);
      const code = b.files[0]?.code ?? "";
      if (code.trim()) srcs.push({ name: f.path, text: code });
    }
    if (!srcs.length) {
      docResult.value = "项目内没有可分析的源码文件。";
      return;
    }
    docResult.value = `已收集 ${srcs.length} 份源码，开始 Map-Reduce 归纳…`;
    const r = await summarizeMapReduce(srcs, "生成项目架构说明书", {
      onProgress: (d, t, n) => {
        docResult.value = `Map 阶段 ${d}/${t}：${n}`;
      },
    });
    docResult.value = r.ok
      ? `${r.final}\n\n— 共 ${r.successChunks}/${r.totalChunks} 块，模型 ${r.model || "-"}`
      : `分析失败：${r.error ?? "未知"}`;
  } catch (e) {
    docResult.value = `分析失败：${errMsg(e)}`;
  } finally {
    docBusy.value = false;
  }
}

// v-model:visible 受控协议：由侧边栏按钮切换显隐
const props = defineProps<{ visible: boolean }>();
const emit = defineEmits<{ (e: "update:visible", v: boolean): void }>();

/** 内嵌网关默认基址（V6.2.0 写死，不读 gateway.json；网关与主程序同生共死） */
const GATEWAY_BASE = "http://127.0.0.1:8787/v1";
/**
 * 免 Key token 占位（V6.3 安全加固已废除真实 sk-free）：
 * 网关启动自签发动态 token，客户端经 Rust IPC 时由后端对本地网关自动替换
 * （brain.effective_gateway_key），此值仅作占位、不再被网关信任。
 */
const GATEWAY_KEY = "sk-free";

/**
 * 把内嵌网关写进大模型配置（brain.json 的 providers），让模型下拉框能读到模型。
 * baseUrl 写死为默认值（不读 gateway.json）；apiKey 由后端对本地网关自动注入动态 token。
 */
async function applyGatewayToBrainConfig() {
  const cfg = await api.getBrainConfig();
  const id = "dsh-free";
  const existing = cfg.providers.find((p) => p.id === id);
  const provider: Provider = {
    id,
    name: "DSH 免费大模型网关",
    baseUrl: GATEWAY_BASE,
    apiKey: GATEWAY_KEY,
    model: existing?.model || "auto",
  };
  if (existing) {
    Object.assign(existing, provider);
  } else {
    cfg.providers.push(provider);
  }
  cfg.activeProviderId = id;
  await api.saveBrainConfig(cfg);
}

const pluginStore = usePluginStore();
// 前端防线②：插件风险判定（作者白名单 + runExe 能力），非官方/未签名插件标红并在运行前强制确认
const security = useSecurityStore();
/** 插件风险等级（模板里直接调用，纯函数无副作用） */
function riskOf(p: PluginInfo) {
  return security.pluginRisk(p);
}
// 今日免费额度：极简一行小字，点开看完整看板
const usage = useUsageStore();
const usageOpen = ref(false);
// 子 Webview 遮罩：原生绘制层永远盖在 HTML 之上，弹窗打开时必须隐藏网页，否则会被盖死
const webchat = useWebchatStore();
// 开发者网关配置：连接后 baseUrl/apiKey 写在这里，模型下拉据此拉取 30 款免费模型
const dev = useDevmodeStore();

// ================= 区块 A · 大模型 =================
const gatewayModels = ref<string[]>([]);
const selectedModel = ref("");
const modelLoading = ref(false);
const modelMsg = ref("");

/** 官方免费大模型 Provider 插件包 Gitee 直链（v1.1.0 release 附件，已验证 HTTP 200 + 契约合规） */
const giteeProviderUrl =
  "https://gitee.com/WebToExe/dsh-ai-swe-full/releases/download/v1.1.0/provider.zip";
const isInstalling = ref(false);
const installMsg = ref<{ ok: boolean; text: string } | null>(null);

// ================= 区块 B · 接入新工具 =================
// 单输入框承担两类接入：网址 → 网页插件（抓取该网页 DOM 生成）；软件名 → 主脑自主吞噬
// （search_local_exe 白名单搜索 → 唯一直接封装 skill 插件 / 多候选弹窗确认 / 零命中报错）。
const toolKeyword = ref("");
const toolBusy = ref(false);
const toolMsg = ref<{ ok: boolean; text: string } | null>(null);

// ================= 区块 C · 我的插件 =================
const runningPluginId = ref("");
const listMsg = ref<{ ok: boolean; text: string } | null>(null);
/** 正在卸载的插件 id（防连点 + 按钮 loading） */
const uninstallingId = ref("");

// 主脑自主吞噬（V6.3 Auto-Scavenge）：统一数据源在 autoScavenge 全局 store。
// 扩展中心这里只负责「输入 + 提交」，搜索/封装/候选弹窗/结果展示全由全局气泡接管，
// 保证扩展中心、Rust 主脑移交、网页 RPA 标记三条入口走同一套流程。
const autoStore = useAutoScavengeStore();
const {
  loading: autoLoading,
  stage: autoStage,
  result: autoResult,
  source: autoSource,
  candidates: autoCandidates,
} = storeToRefs(autoStore);

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// ---- 接入模式 + 生成进度（让「生成技能」在面板内可见，不再只靠顶部全局气泡） ----
/** 输入预判：网址/内置站点名 → 网页插件；其余 → 技能（SKILL）插件 */
const toolKind = computed<"web" | "skill" | null>(() => {
  const kw = toolKeyword.value.trim();
  if (!kw) return null;
  return matchSite(kw) || looksLikeUrl(kw) ? "web" : "skill";
});
/** 最近一次提交的接入类型（进度区标题按它切换） */
const lastFlowKind = ref<"web" | "skill" | null>(null);
/** 是否展开进度区（提交后展开，可手动收起） */
const flowVisible = ref(false);
/** 任一接入链路正在执行 */
const flowBusy = computed(() => toolBusy.value || autoLoading.value);
/** 三步流水线：搜索/抓取 → 生成 → 装进插件库 */
const flowSteps = computed(() => {
  const web = lastFlowKind.value === "web";
  const labels = web
    ? ["打开网页", "抓取页面", "生成网页插件"]
    : ["搜索本机软件", "生成技能插件", "装进插件库"];
  const busy = flowBusy.value;
  const finished = !busy && (web ? !!toolMsg.value : !!autoResult.value);
  const picking = !web && autoStage.value === "picking" && autoSource.value === "ext";
  const ok = web ? toolMsg.value?.ok === true : autoResult.value?.ok === true;
  return labels.map((label, i) => ({
    label,
    state: busy
      ? i < 2
        ? "doing"
        : "wait"
      : picking
        ? i < 2
          ? "done"
          : "doing"
        : finished
          ? ok
            ? "done"
            : i < 2
              ? "done"
              : "fail"
          : "wait",
  }));
});
/** 进度区的一行人话状态 */
const flowStateText = computed(() => {
  if (flowBusy.value) {
    return lastFlowKind.value === "web"
      ? "正在打开网页并抓取页面…"
      : "正在搜索本机软件并生成技能插件…";
  }
  if (lastFlowKind.value === "skill") {
    if (autoStage.value === "picking") return "发现多个候选，请在顶部弹窗选择要封装的程序";
    if (autoSource.value !== "ext") return "";
    return autoResult.value?.ok
      ? `${autoResult.value.text} · 可在下方「我的插件」里运行`
      : (autoResult.value?.text ?? "");
  }
  return toolMsg.value?.text ?? "";
});

// 展开时刷新插件列表 + 读回网关配置并自动拉取模型列表 + 站点清单（供网址判断）。
// 注：扩展中心 Popover 严格落在左栏宽度内（见 .ext-popover width:100%），从不越界到中栏
// 的原生 Webview，二者无几何重叠，因此打开弹窗**不需要** setOverlay 隐藏网页——之前
// 的 setOverlay(true) 会在点「扩展中心」按钮时把整个网页面板藏掉，用户感知为 bug。
watch(
  () => props.visible,
  (v) => {
    if (v) {
      pluginStore.fetchPlugins();
      void dev.loadGateway();
      void loadGatewayModels();
      void webchat.ensureSites();
      void usage.sync();
    }
  },
);

/** 拉取网关模型列表（GET {baseUrl}/v1/models → 30 多款免费模型），成功默认选第一款 */
async function loadGatewayModels() {
  const base = GATEWAY_BASE;
  const key = GATEWAY_KEY;
  modelLoading.value = true;
  modelMsg.value = "正在请求 /v1/models…";
  try {
    const r = await api.fetchGatewayModels(base, key);
    gatewayModels.value = r.models;
    modelMsg.value = r.ok ? `✅ ${r.message}` : r.message;
    if (r.models.length) {
      const cur = selectedModel.value;
      if (!cur || !r.models.includes(cur)) {
        selectedModel.value = r.models[0];
        await persistModel(r.models[0]);
      }
    }
  } catch (e) {
    modelMsg.value = errMsg(e);
  } finally {
    modelLoading.value = false;
  }
}

/** 把选中的模型持久化到 brain 配置的 dsh-free 激活 Provider（发送时后端读取该 ID） */
async function persistModel(model: string) {
  try {
    const cfg = await api.getBrainConfig();
    const p = cfg.providers.find((x) => x.id === "dsh-free");
    if (p) {
      p.model = model;
      cfg.activeProviderId = "dsh-free";
      await api.saveBrainConfig(cfg);
    }
    dev.gateway.model = model;
  } catch (e) {
    modelMsg.value = `保存模型失败：${errMsg(e)}`;
  }
}

/** 模型下拉变更：更新选中项并立即持久化（发送带此模型 ID） */
function onModelChange(e: Event) {
  const m = (e.target as HTMLSelectElement).value;
  selectedModel.value = m;
  void persistModel(m);
  modelMsg.value = `已选模型：${m}`;
}

/** 一键免费获取内置大模型：从 Gitee 直链下载安装 provider-dsh-free，成功后刷新列表 */
const installFreeFromGitee = async () => {
  isInstalling.value = true;
  installMsg.value = null;
  try {
    // 无感前置：静默确保 Node 运行时（模型 Provider / 网关 / 网页插件以 node 运行）。
    // 系统已有 node 直接返回；没有则平台自动下载绿色包，全程不用用户点按钮。
    installMsg.value = { ok: false, text: "正在确保 Node.js 运行时…" };
    try {
      const nodeSt = await api.ensureRuntime("node");
      if (nodeSt.state !== "ready") {
        installMsg.value = {
          ok: false,
          text: `Node.js 运行时不可用（${nodeSt.state}${nodeSt.error ? "：" + nodeSt.error : ""}），请检查网络后重试`,
        };
        return;
      }
    } catch (e) {
      installMsg.value = { ok: false, text: `Node.js 运行时确保失败：${errMsg(e)}` };
      return;
    }
    installMsg.value = null;
    const err = await pluginStore.installPluginFromUrl(giteeProviderUrl);
    if (err) {
      installMsg.value = { ok: false, text: `安装失败：${err}` };
    } else {
      await applyGatewayToBrainConfig();
      installMsg.value = { ok: true, text: "✓ 免 Key 大模型网关已接入" };
      void loadGatewayModels();
    }
    void pluginStore.fetchPlugins();
  } finally {
    isInstalling.value = false;
  }
};

// ================= 区块 B · 主输入框：网址 or 软件名 =================

/** 判断输入是否像网址（http(s):// 前缀，或域名形态 xxx.yyy[.zzz][/path]） */
function looksLikeUrl(s: string): boolean {
  const t = (s || "").trim();
  if (!t) return false;
  if (/^https?:\/\//i.test(t)) return true;
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+(\/\S*)?$/i.test(t);
}

/** 输入是否命中内置站点（按 name / url / hosts 匹配），命中则返回该站点用于切换 */
function matchSite(raw: string): WebSiteInfo | null {
  const t = (raw || "").trim().toLowerCase();
  if (!t) return null;
  for (const s of webchat.sites) {
    const name = (s.name || "").toLowerCase();
    const url = (s.url || "").toLowerCase().replace(/^https?:\/\//, "");
    const hosts = (s.hosts || []).map((h) => h.toLowerCase());
    if (name && t.includes(name)) return s;
    if (url && t.includes(url)) return s;
    if (hosts.some((h) => t.includes(h))) return s;
  }
  return null;
}

/** 主入口：判断网址 / 软件名，分别走网页插件 or 主脑自主吞噬 */
async function submitTool() {
  const kw = toolKeyword.value.trim();
  if (!kw) {
    toolMsg.value = { ok: false, text: "请输入网址（如 WorkBuddy）或软件名（如 git、ffmpeg）" };
    return;
  }
  const site = matchSite(kw);
  const isWeb = !!site || looksLikeUrl(kw);
  // 每次提交都把进度区展开并按类型切标题，用户能直接看到「生成技能」走到哪一步
  lastFlowKind.value = isWeb ? "web" : "skill";
  flowVisible.value = true;
  toolMsg.value = null;
  if (isWeb) {
    await runWebToPlugin(kw, site);
  } else {
    // 软件名 → 全局自动吞噬编排（search_local_exe + 唯一封装/多候选弹窗/零命中报错）
    toolKeyword.value = "";
    await autoStore.runFlow(kw, "ext");
  }
}

/**
 * 网址 → 网页插件（V6.3 后台化）：不再切换/占用主界面可见网页区（web-chat），
 * 而是用后端拉起的**不可见**子 Webview（wte-rpa-probe）加载目标 URL + 抓精简 DOM，
 * 抓完即关闭；只在本面板输出进度。内置站点直接取其 url，裸网址补 https://。
 */
async function runWebToPlugin(raw: string, site: WebSiteInfo | null) {
  toolBusy.value = true;
  toolMsg.value = null;
  try {
    const url = site ? site.url : normalizeUrl(raw);
    // 1) 后台不可见 Webview 加载目标网页（与用户当前浏览的中间网页区完全隔离）
    toolMsg.value = { ok: true, text: `⏳ 后台加载「${site?.name || url}」…` };
    await api.spawnRpaProbe(url);
    // 等页面加载 + 桥接注入（extractDom 走 RPA 事件，需要桥接就绪）
    await sleep(3000);
    // 2) 后台抓取精简 DOM（web-ai-dom 事件回传，不依赖 web-chat 挂载）
    toolMsg.value = { ok: true, text: "⏳ 正在后台提取网页结构（RPA）…" };
    const dom = await webchat.rpaProbeExtractDom(12000);
    // 3) 无论成败都关闭后台探测实例，避免残留
    await api.closeRpaProbe();
    if (!dom || !dom.trim()) {
      toolMsg.value = { ok: false, text: "未抓到有效 DOM，请让网页加载完成再重试" };
      return;
    }
    const info = await api.webToPlugin(dom, site?.name || undefined);
    toolMsg.value = { ok: true, text: `✓ 「${info.name}」已接入 · 网页插件` };
    toolKeyword.value = "";
    void pluginStore.fetchPlugins();
  } catch (e) {
    // 出错也要确保后台探测实例关闭（不残留占用）
    await api.closeRpaProbe().catch(() => null);
    toolMsg.value = { ok: false, text: `接入失败：${errMsg(e)}` };
  } finally {
    toolBusy.value = false;
  }
}

/** 把用户输入的裸网址规范化为完整 URL（内置站点已带协议，裸域名补 https://） */
function normalizeUrl(raw: string): string {
  const t = (raw || "").trim();
  if (/^https?:\/\//i.test(t)) return t;
  return `https://${t}`;
}

// ================= 区块 C · 插件卡片 =================

/** 图标：按插件类型映射（无 icon 字段，用类型 emoji 作图标） */
function iconOf(p: PluginInfo): string {
  switch (p.type) {
    case "provider":
      return "🤖";
    case "toolchain":
      return "🔧";
    case "linter":
      return "🧪";
    case "verify":
      return "✅";
    case "skill":
    default:
      return p.methods.includes("runExe") ? "📦" : "🧩";
  }
}

/** 运行 exe 插件（验证 runExe 通道）：调 call_plugin_method 拉起插件进程跑 exe */
async function runExePlugin(p: PluginInfo) {
  const verdict = security.pluginRisk(p);
  if (verdict.level !== "ok") {
    const go = await security.request({
      title: `即将运行${verdict.level === "danger" ? "非官方" : "未签名"}插件「${p.name}」`,
      subtitle: "该插件会在你的电脑上拉起可执行文件，拥有与你本人同等的文件与网络权限。",
      items: verdict.reasons,
      level: verdict.level === "danger" ? "danger" : "warn",
      confirmText: "我确认来源可信，继续运行",
    });
    if (!go) {
      listMsg.value = { ok: false, text: `已取消运行「${p.name}」（风险未确认）` };
      return;
    }
  }
  runningPluginId.value = p.id;
  listMsg.value = null;
  try {
    const r = await api.callPluginMethod({
      pluginId: p.id,
      method: "runExe",
      params: { args: [] },
      id: Date.now(),
      streamEvent: undefined,
    });
    if (r.ok) {
      const res = (r.result ?? {}) as {
        stdout?: string;
        stderr?: string;
        code?: number;
        launched?: boolean;
        pid?: number;
      };
      // V6.5 GUI 插件：runExe 返回 { launched: true, pid }（进程常驻，无 stdout）→ 直接报启动成功
      if (res.launched) {
        listMsg.value = {
          ok: true,
          text: `🖥️ 「${p.name}」已启动（GUI，pid=${res.pid ?? "?"}）——请切换到它的窗口用键鼠操作，完成后再点「核验输出」`,
        };
        return;
      }
      const code = res.code ?? -1;
      if (code === 0) {
        const out = (res.stdout ?? "").slice(0, 120) || "(无输出)";
        listMsg.value = { ok: true, text: `「${p.name}」运行完成 · ${out}` };
      } else if (code < 0 || code > 255) {
        // Windows 进程异常退出（负数或超大无符号码，如 2147483651）→ 友好化，隐藏底层码
        listMsg.value = { ok: false, text: "❌ 插件启动失败：该软件不支持后台运行" };
      } else {
        listMsg.value = { ok: false, text: `「${p.name}」运行结束：exit=${code}` };
      }
    } else {
      listMsg.value = { ok: false, text: `❌ 插件启动失败：${r.error?.message ?? "未知错误"}` };
    }
  } catch (e) {
    listMsg.value = { ok: false, text: `调用失败：${errMsg(e)}` };
  } finally {
    runningPluginId.value = "";
  }
}

/** GUI 插件：核验预期输出文件（产物联动）——调 checkOutput 检查 outputFiles 是否生成 */
async function checkGuiOutput(p: PluginInfo) {
  runningPluginId.value = p.id;
  listMsg.value = null;
  try {
    const r = await api.callPluginMethod({
      pluginId: p.id,
      method: "checkOutput",
      params: { paths: p.outputFiles ?? [] },
      id: Date.now(),
      streamEvent: undefined,
    });
    if (r.ok) {
      const res = (r.result ?? {}) as {
        results?: Array<{ path: string; exists: boolean }>;
        allExist?: boolean;
      };
      if (res.allExist) {
        listMsg.value = { ok: true, text: `✓ 「${p.name}」全部预期输出文件已生成（${res.results?.length ?? 0} 个）` };
      } else {
        const missing = (res.results ?? []).filter((x) => !x.exists).map((x) => x.path);
        listMsg.value = {
          ok: false,
          text: `⚠️ 有 ${missing.length} 个预期输出文件未生成：${missing.join("、")}`,
        };
      }
    } else {
      listMsg.value = { ok: false, text: `❌ 核验失败：${r.error?.message ?? "未知错误"}` };
    }
  } catch (e) {
    listMsg.value = { ok: false, text: `核验失败：${errMsg(e)}` };
  } finally {
    runningPluginId.value = "";
  }
}

/** 卸载插件：右侧红【卸载】按钮，确认后整目录删除（purgeData=true）+ 刷新运行时列表 */
async function uninstallPlugin(p: PluginInfo) {
  if (uninstallingId.value === p.id) return;
  const go = await security.request({
    title: `卸载插件「${p.name}」？`,
    subtitle: "将从插件库移除该插件及其程序文件，主脑将无法再调用它。",
    items: [`插件：${p.name}（${p.type}）`, "此操作不可撤销"],
    level: "danger",
    confirmText: "确认卸载",
  });
  if (!go) {
    listMsg.value = { ok: false, text: `已取消卸载「${p.name}」` };
    return;
  }
  uninstallingId.value = p.id;
  listMsg.value = null;
  try {
    const err = await pluginStore.uninstallPlugin(p.id, true);
    listMsg.value = err
      ? { ok: false, text: `卸载失败：${err}` }
      : { ok: true, text: `✓ 「${p.name}」已卸载` };
  } finally {
    uninstallingId.value = "";
  }
}

function closeModal() {
  emit("update:visible", false);
}
</script>

<template>
  <!-- Popover 必须严格落在左栏 HTML 带内：原生 Webview 画在中栏且永远盖住同矩形 HTML，
       弹窗一旦越界到中栏就会被网页挡住。宽度 = 左栏宽度（由 MainLayout 的 railW 控制）。 -->
  <div v-if="visible" class="ext-popover">
    <!-- 透明遮罩：盖住整页，点任意处关闭（位于卡片下方） -->
    <div class="ext-backdrop" @click="closeModal"></div>

    <div class="ext-card">
      <!-- ============ 区块 A · 大模型 ============ -->
      <div class="ext-section">
        <div class="ext-section-title">大模型</div>
        <div class="ext-model-row">
          <select
            v-if="gatewayModels.length"
            class="ext-model-select"
            :value="selectedModel"
            :disabled="modelLoading"
            title="免费模型下拉：选中即发送"
            @change="onModelChange"
          >
            <option v-for="m in gatewayModels" :key="m" :value="m">{{ m }}</option>
          </select>
          <div v-else class="ext-model-empty">未拉取模型</div>
          <button
            class="ext-get-btn"
            :disabled="isInstalling || modelLoading"
            title="一键下载安装官方免 Key Provider，接入内嵌网关"
            @click="installFreeFromGitee"
          >
            <span v-if="isInstalling" class="ext-spinner" />
            <span v-else>⚡</span>
            {{ isInstalling ? "获取中…" : "一键获取" }}
          </button>
          <button
            class="ext-refresh-btn"
            :disabled="modelLoading"
            title="重新拉取模型列表"
            @click="loadGatewayModels"
          >
            {{ modelLoading ? "…" : "🔄" }}
          </button>
        </div>
        <div v-if="installMsg" :class="['ext-msg', installMsg.ok ? 'ok' : 'err']">
          {{ installMsg.text }}
        </div>
        <div v-else-if="modelMsg" :class="['ext-msg', modelMsg.startsWith('✅') ? 'ok' : 'err']">
          {{ modelMsg }}
        </div>
        <!-- 今日免费额度：极简一行小字，点开完整看板 -->
        <div
          class="ext-usage-line"
          :class="{ warn: usage.warning, over: usage.exhausted }"
          :title="`${usage.sourceLabel} · 点击查看今日免费额度明细`"
          @click="usageOpen = true"
        >
          今日额度 {{ usage.requests }}/{{ usage.limitRequests }} 次 ·
          {{ (usage.tokens / 1000).toFixed(1) }}k/{{ Math.round(usage.limitTokens / 1000) }}k · 详情
        </div>
      </div>

      <!-- ============ 区块 B · 接入新工具 ============ -->
      <div class="ext-section">
        <div class="ext-section-title">接入新工具</div>
        <div class="ext-tool-row">
          <input
            v-model="toolKeyword"
            class="ext-tool-input"
            placeholder="输入网址（如 WorkBuddy）或软件名（如 git、ffmpeg）…"
            title="输入网址（如 WorkBuddy）或软件名（如 git、ffmpeg）"
            :disabled="toolBusy || autoLoading"
            @keyup.enter="submitTool"
          />
          <button class="ext-tool-btn" :disabled="toolBusy || autoLoading" @click="submitTool">
            <span v-if="toolBusy || autoLoading" class="ext-spinner" />
            <span v-else>✨</span>
            <span>{{ toolBusy ? "接入中…" : autoLoading ? "生成中…" : "搜索并接入" }}</span>
          </button>
        </div>
        <!-- 模式标记：把「输入软件名 = 生成技能」明示出来，随输入实时高亮 -->
        <div class="ext-mode-row">
          <span class="ext-mode-chip" :class="{ on: toolKind === 'web' }">🧩 网页插件</span>
          <span class="ext-mode-chip" :class="{ on: toolKind === 'skill' }">🧠 生成技能 · SKILL</span>
          <span class="ext-mode-tip">
            {{
              toolKind === "web"
                ? "抓页面 → 网页插件"
                : toolKind === "skill"
                  ? "封装本机软件 → 技能"
                  : "输入后自动判断"
            }}
          </span>
        </div>
        <div class="ext-tool-hint">💡 支持 git、ffmpeg 等命令行软件，或任意 AI 网页。</div>
        <!-- V6.5-3 长文本归纳：一键生成项目架构说明书（Map-Reduce） -->
        <div class="ext-tool-row" style="margin-top: 8px">
          <button
            class="ext-tool-btn"
            :disabled="docBusy"
            title="收集当前项目全部源码，Map-Reduce 归纳生成架构说明书"
            @click="analyzeProjectDocs"
          >
            <span v-if="docBusy" class="ext-spinner" />
            <span v-else>📖</span>
            <span>{{ docBusy ? "分析中…" : "一键生成项目架构说明书" }}</span>
          </button>
        </div>
        <div
          v-if="docResult"
          class="ext-flow"
          style="max-height: 220px; overflow: auto; margin-top: 8px"
        >
          <pre style="white-space: pre-wrap; font-size: 11px; margin: 0">{{ docResult }}</pre>
        </div>
        <!-- 接入进度：三步流水线，技能生成走到哪一步在面板内直接可见 -->
        <div v-if="flowVisible" class="ext-flow">
          <div class="ext-flow-head">
            <span class="ext-flow-title">{{ lastFlowKind === "web" ? "🧩 生成网页插件" : "🧠 生成技能" }}</span>
            <span class="ext-flow-state">
              <span v-if="flowBusy" class="ext-spinner dark" />
              {{ flowStateText || (flowBusy ? "处理中…" : "等待提交") }}
            </span>
            <button class="ext-flow-close" title="收起进度" @click="flowVisible = false">×</button>
          </div>
          <div class="ext-flow-steps">
            <span
              v-for="s in flowSteps"
              :key="s.label"
              class="ext-flow-step"
              :class="s.state"
            >
              <span class="ext-flow-dot">{{
                s.state === "done" ? "✓" : s.state === "fail" ? "✕" : s.state === "doing" ? "●" : "○"
              }}</span>{{ s.label }}
            </span>
          </div>
          <div v-if="autoStage === 'picking' && autoSource === 'ext'" class="ext-flow-more">
            命中 {{ autoCandidates.length }} 个程序，请在页面顶部的候选弹窗中选择要封装的那个。
          </div>
        </div>
        <div v-if="toolMsg && lastFlowKind === 'web'" :class="['ext-msg', toolMsg.ok ? 'ok' : 'err']">
          {{ toolMsg.text }}
        </div>

        <!-- V6.5 补充 · 手动封装本地 EXE（GUI/CLI 交互插件）：选文件 + 交互类型 + 参数模板 + 产物清单 -->
        <div class="ext-gui-wrap">
          <button class="ext-gui-toggle" @click="manualExeOpen = !manualExeOpen">
            <span>{{ manualExeOpen ? "▾" : "▸" }}</span>
            高级：手动封装本地 EXE（GUI / 命令行）
          </button>
          <div v-if="manualExeOpen" class="ext-gui-panel">
            <div class="ext-gui-row">
              <input
                v-model="manualExePath"
                class="ext-tool-input"
                placeholder="选择 .exe 路径…"
                :disabled="manualExeBusy"
              />
              <button class="ext-tool-btn" :disabled="manualExeBusy" @click="pickExeFile">
                <span v-if="manualExeBusy" class="ext-spinner" />
                <span v-else>📂</span>
                <span>选择</span>
              </button>
            </div>
            <div class="ext-gui-row">
              <input v-model="manualExeName" class="ext-tool-input" placeholder="显示名（默认=文件名）" :disabled="manualExeBusy" />
              <input v-model="manualExeDesc" class="ext-tool-input" placeholder="用途描述（可选）" :disabled="manualExeBusy" />
            </div>
            <div class="ext-gui-row">
              <label class="ext-gui-radio" :class="{ on: manualExeInteraction === 'cli' }">
                <input v-model="manualExeInteraction" type="radio" value="cli" :disabled="manualExeBusy" />
                命令行（CLI，可拿 stdout）
              </label>
              <label class="ext-gui-radio" :class="{ on: manualExeInteraction === 'gui' }">
                <input v-model="manualExeInteraction" type="radio" value="gui" :disabled="manualExeBusy" />
                GUI 交互（无 stdout，open_app + 截图 + 键鼠）
              </label>
            </div>
            <template v-if="manualExeInteraction === 'gui'">
              <div class="ext-gui-row">
                <input
                  v-model="manualExeArgsTemplate"
                  class="ext-tool-input"
                  placeholder="启动参数模板，如 --input {input} --output {output}"
                  :disabled="manualExeBusy"
                  title="主脑调用时用 vars 替换 {占位符}"
                />
              </div>
              <div class="ext-gui-row">
                <input
                  v-model="manualExeOutput"
                  class="ext-tool-input"
                  placeholder="预期输出文件（逗号分隔），如 out/result.json, out/log.txt"
                  :disabled="manualExeBusy"
                  title="调用完 GUI 后 checkOutput / list_dir 核验这些文件"
                />
              </div>
            </template>
            <div class="ext-gui-actions">
              <button class="ext-tool-btn" :disabled="manualExeBusy" @click="submitManualExe">
                <span v-if="manualExeBusy" class="ext-spinner" />
                <span v-else>📦</span>
                <span>{{ manualExeBusy ? "封装中…" : "封装为插件" }}</span>
              </button>
            </div>
            <div v-if="manualExeMsg" :class="['ext-msg', manualExeMsg.ok ? 'ok' : 'err']">
              {{ manualExeMsg.text }}
            </div>
          </div>
        </div>
      </div>

      <!-- ============ 区块 C · 我的插件 ============ -->
      <div class="ext-section">
        <div class="ext-section-title">我的插件（{{ pluginStore.plugins.length }}）</div>
        <div class="ext-list">
          <div v-for="p in pluginStore.plugins" :key="p.id" class="ext-card-item">
            <span class="ext-ico">{{ iconOf(p) }}</span>
            <div class="ext-card-main">
              <div class="ext-card-name-row">
                <span class="ext-card-name" :title="p.name">{{ p.name }}</span>
                <span class="ext-card-type" :title="p.type">{{ p.type }}</span>
                <span
                  v-if="p.interactionType === 'gui'"
                  class="ext-gui-badge"
                  title="GUI 交互插件：无 stdout，主脑用 open_app + 截图 + 键鼠操作"
                >
                  GUI
                </span>
                <span
                  v-if="riskOf(p).level !== 'ok'"
                  class="ext-risk"
                  :class="riskOf(p).level"
                  :title="riskOf(p).reasons.join('\n')"
                >
                  ⚠️
                </span>
              </div>
              <div v-if="p.description" class="ext-card-desc">{{ p.description }}</div>
            </div>
            <button
              v-if="p.methods.includes('runExe')"
              class="ext-run-btn"
              :disabled="runningPluginId === p.id"
              :title="'运行 ' + p.name"
              @click="runExePlugin(p)"
            >
              {{ runningPluginId === p.id ? "运行中…" : "▶ 运行" }}
            </button>
            <button
              v-if="p.interactionType === 'gui' && p.methods.includes('checkOutput')"
              class="ext-run-btn"
              :disabled="runningPluginId === p.id"
              :title="'核验 ' + p.name + ' 的预期输出文件'"
              @click="checkGuiOutput(p)"
            >
              {{ runningPluginId === p.id ? "核验中…" : "◎ 核验输出" }}
            </button>
            <button
              class="ext-uninstall-btn"
              :disabled="uninstallingId === p.id"
              :title="'卸载 ' + p.name"
              @click="uninstallPlugin(p)"
            >
              <span v-if="uninstallingId === p.id" class="ext-spinner" />
              {{ uninstallingId === p.id ? "" : "卸载" }}
            </button>
          </div>
          <div v-if="!pluginStore.plugins.length" class="ext-empty">
            暂无插件 · 在上方输入网址或软件名接入
          </div>
        </div>
        <div v-if="listMsg" :class="['ext-msg', listMsg.ok ? 'ok' : 'err']">
          {{ listMsg.text }}
        </div>
      </div>

      <!-- 今日免费额度完整看板（点区块 A 里的额度行打开） -->
      <UsagePanel v-model:open="usageOpen" />
    </div>
  </div>
</template>

<style scoped>
/* ===== Popover：宽度严格等于左栏，不越界到中栏原生 Webview 区域 ===== */
.ext-popover {
  position: absolute;
  left: 0;
  bottom: 100%;
  margin-bottom: 8px;
  width: 100%;
  /* 最高层级：任何弹窗必须盖在网页之上（原生 Webview 由 setOverlay 隐藏兜底） */
  z-index: 9999;
}
/* 透明遮罩：盖住整页，点任意处关闭（在卡片下方） */
.ext-backdrop {
  position: fixed;
  inset: 0;
  z-index: -10;
}
.ext-card {
  position: relative;
  background: #1e1e1e;
  border: 1px solid #374151;
  border-radius: 12px;
  /* 弹窗在左栏内向上展开，留足顶部余量，避免被 .rail 的 overflow:hidden 裁掉 */
  max-height: min(66vh, calc(100vh - 96px));
  overflow: auto;
  box-shadow: 0 16px 48px rgba(0, 0, 0, 0.55);
  color: #e5e7eb;
  padding: 4px 0 8px;
}
/* ===== 区块（iOS 设置式分组） ===== */
.ext-section {
  padding: 12px 14px 4px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.ext-section + .ext-section {
  border-top: 1px solid rgba(55, 65, 81, 0.6);
  margin-top: 8px;
}
.ext-section-title {
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.5px;
  color: #9ca3af;
  text-transform: uppercase;
}
/* ===== 区块 A · 大模型 ===== */
.ext-model-row {
  display: flex;
  align-items: center;
  gap: 6px;
}
.ext-model-select {
  flex: 1;
  min-width: 0;
  padding: 7px 10px;
  border-radius: 8px;
  border: 1px solid #374151;
  background: #262626;
  color: #f3f4f6;
  font-size: 12px;
  outline: none;
}
.ext-model-select:focus {
  border-color: #6366f1;
}
.ext-model-empty {
  flex: 1;
  font-size: 11.5px;
  color: #6b7280;
  padding: 4px 2px;
}
.ext-get-btn {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 7px 12px;
  border: none;
  border-radius: 8px;
  background: linear-gradient(90deg, #6366f1, #8b5cf6);
  color: #fff;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  transition: filter 0.15s, transform 0.1s;
}
.ext-get-btn:hover:not(:disabled) {
  filter: brightness(1.1);
  transform: translateY(-1px);
}
.ext-get-btn:disabled {
  opacity: 0.6;
  cursor: wait;
}
.ext-refresh-btn {
  flex-shrink: 0;
  padding: 6px 8px;
  border: 1px solid #374151;
  border-radius: 8px;
  background: transparent;
  color: #9ca3af;
  font-size: 12px;
  cursor: pointer;
}
.ext-refresh-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
/* 今日额度：极简一行小字 */
.ext-usage-line {
  font-size: 10.5px;
  color: #6b7280;
  cursor: pointer;
  padding: 1px 2px;
  font-variant-numeric: tabular-nums;
}
.ext-usage-line:hover {
  color: #9ca3af;
}
.ext-usage-line.warn {
  color: #ffb340;
}
.ext-usage-line.over {
  color: #ff6b6d;
}
/* ===== 区块 B · 接入新工具 ===== */
.ext-tool-row {
  display: flex;
  align-items: center;
  gap: 8px;
}
.ext-tool-input {
  flex: 1 1 auto;
  min-width: 0;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid #374151;
  background: #262626;
  color: #f3f4f6;
  font-size: 11.5px;
  outline: none;
}
.ext-tool-input::placeholder {
  color: #6b7280;
  font-size: 11px;
}
.ext-tool-input:focus {
  border-color: #8b5cf6;
}
.ext-tool-btn {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  padding: 8px 11px;
  border: none;
  border-radius: 8px;
  background: linear-gradient(90deg, #8b5cf6, #d946ef);
  color: #fff;
  font-size: 11.5px;
  font-weight: 600;
  white-space: nowrap;
  cursor: pointer;
  transition: filter 0.15s, transform 0.1s;
}
.ext-tool-btn:hover:not(:disabled) {
  filter: brightness(1.1);
  transform: translateY(-1px);
}
.ext-tool-btn:disabled {
  opacity: 0.6;
  cursor: wait;
}
/* 模式标记：网页插件 / 生成技能，让技能入口有明确可见的落点 */
.ext-mode-row {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: nowrap;
}
.ext-mode-chip {
  flex-shrink: 0;
  font-size: 10px;
  font-weight: 600;
  padding: 2px 7px;
  border-radius: 999px;
  color: #6b7280;
  background: rgba(107, 114, 128, 0.1);
  border: 1px solid rgba(107, 114, 128, 0.28);
  transition: all 0.15s;
}
.ext-mode-chip.on {
  color: #e9d5ff;
  background: rgba(139, 92, 246, 0.2);
  border-color: rgba(139, 92, 246, 0.6);
}
.ext-mode-tip {
  font-size: 10px;
  color: #6b7280;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ext-tool-hint {
  font-size: 10.5px;
  color: #6b7280;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
/* 接入进度：三步流水线（搜索/抓取 → 生成 → 装进插件库） */
.ext-flow {
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding: 9px 10px;
  border-radius: 8px;
  background: rgba(139, 92, 246, 0.07);
  border: 1px solid rgba(139, 92, 246, 0.28);
}
.ext-flow-head {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.ext-flow-title {
  flex-shrink: 0;
  font-size: 11px;
  font-weight: 700;
  color: #ddd6fe;
}
.ext-flow-state {
  flex: 1;
  min-width: 0;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 10.5px;
  color: #a1a1aa;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ext-flow-close {
  flex-shrink: 0;
  width: 16px;
  height: 16px;
  line-height: 14px;
  padding: 0;
  border: none;
  border-radius: 4px;
  background: transparent;
  color: #6b7280;
  font-size: 14px;
  cursor: pointer;
}
.ext-flow-close:hover {
  color: #f3f4f6;
  background: rgba(255, 255, 255, 0.08);
}
.ext-flow-steps {
  display: flex;
  align-items: center;
  gap: 4px;
}
.ext-flow-step {
  flex: 1;
  min-width: 0;
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-size: 10px;
  color: #6b7280;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ext-flow-step.doing {
  color: #c4b5fd;
  animation: ext-flow-pulse 1.2s ease-in-out infinite;
}
.ext-flow-step.done {
  color: #4ade80;
}
.ext-flow-step.fail {
  color: #f87171;
}
.ext-flow-dot {
  font-size: 10px;
  flex-shrink: 0;
}
@keyframes ext-flow-pulse {
  50% {
    opacity: 0.45;
  }
}
.ext-flow-more {
  font-size: 10.5px;
  color: #ffb340;
  line-height: 1.4;
}
.ext-spinner.dark {
  border-color: rgba(196, 181, 253, 0.3);
  border-top-color: #c4b5fd;
}
/* ===== 区块 C · 我的插件 ===== */
.ext-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.ext-card-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 10px;
  border-radius: 8px;
  background: #262626;
  border: 1px solid #374151;
}
.ext-ico {
  flex-shrink: 0;
  font-size: 16px;
  width: 28px;
  height: 28px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 7px;
  background: rgba(99, 102, 241, 0.14);
  border: 1px solid rgba(99, 102, 241, 0.28);
}
.ext-card-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.ext-card-name-row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.ext-card-name {
  font-size: 12.5px;
  font-weight: 600;
  color: #f3f4f6;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* 类型小标签（LINTER / SKILL / TOOLCHAIN / PROVIDER）：小号贴名字旁边 */
.ext-card-type {
  flex-shrink: 0;
  font-size: 9px;
  font-weight: 600;
  letter-spacing: 0.4px;
  text-transform: uppercase;
  color: #9ca3af;
  padding: 1px 5px;
  border-radius: 999px;
  background: rgba(107, 114, 128, 0.16);
  border: 1px solid rgba(107, 114, 128, 0.3);
}
.ext-risk {
  flex-shrink: 0;
  padding: 1px 5px;
  border-radius: 999px;
  font-size: 9px;
  cursor: help;
}
.ext-risk.danger {
  color: #ff6b6d;
  border: 1px solid rgba(255, 77, 79, 0.45);
  background: rgba(255, 77, 79, 0.14);
}
.ext-risk.warn {
  color: #ffb340;
  border: 1px solid rgba(255, 179, 64, 0.42);
  background: rgba(255, 179, 64, 0.12);
}
.ext-card-desc {
  font-size: 10.5px;
  color: #6b7280;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* 运行按钮 */
.ext-run-btn {
  flex-shrink: 0;
  padding: 4px 9px;
  border: 1px solid rgba(96, 165, 250, 0.35);
  border-radius: 6px;
  background: rgba(59, 130, 246, 0.12);
  color: #93c5fd;
  font-size: 10.5px;
  font-weight: 600;
  cursor: pointer;
  transition: filter 0.15s;
}
.ext-run-btn:hover:not(:disabled) {
  filter: brightness(1.15);
}
.ext-run-btn:disabled {
  opacity: 0.6;
  cursor: wait;
}
/* 卸载按钮：红色 Hover 效果 */
.ext-uninstall-btn {
  flex-shrink: 0;
  min-width: 40px;
  padding: 4px 9px;
  border: 1px solid rgba(107, 114, 128, 0.35);
  border-radius: 6px;
  background: transparent;
  color: #9ca3af;
  font-size: 10.5px;
  font-weight: 600;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  transition: border-color 0.15s, background 0.15s, color 0.15s;
}
.ext-uninstall-btn:hover:not(:disabled) {
  border-color: rgba(255, 77, 79, 0.55);
  background: rgba(255, 77, 79, 0.14);
  color: #ff6b6d;
}
.ext-uninstall-btn:disabled {
  opacity: 0.6;
  cursor: wait;
}
/* ===== 通用 ===== */
.ext-msg {
  font-size: 11.5px;
}
.ext-msg.ok {
  color: #4ade80;
}
.ext-msg.err {
  color: #f87171;
}
.ext-empty {
  font-size: 11.5px;
  color: #6b7280;
  text-align: center;
  padding: 8px 0 2px;
}
.ext-spinner {
  width: 12px;
  height: 12px;
  border: 2px solid rgba(255, 255, 255, 0.5);
  border-top-color: #fff;
  border-radius: 50%;
  animation: ext-spin 0.8s linear infinite;
  flex-shrink: 0;
}
@keyframes ext-spin {
  to {
    transform: rotate(360deg);
  }
}

/* ===== V6.5 补充 · 手动封装本地 EXE（GUI/CLI 交互插件）===== */
.ext-gui-wrap {
  margin-top: 10px;
  border-top: 1px dashed rgba(107, 114, 128, 0.25);
  padding-top: 8px;
}
.ext-gui-toggle {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 8px;
  font-size: 12px;
  color: #9ca3af;
  background: transparent;
  border: none;
  cursor: pointer;
  text-align: left;
}
.ext-gui-toggle:hover {
  color: #e5e7eb;
}
.ext-gui-panel {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: 6px;
  padding: 10px;
  border-radius: 10px;
  background: rgba(107, 114, 128, 0.08);
}
.ext-gui-row {
  display: flex;
  gap: 6px;
  align-items: center;
}
.ext-gui-radio {
  flex: 1;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 8px;
  font-size: 11.5px;
  color: #9ca3af;
  border-radius: 8px;
  border: 1px solid rgba(107, 114, 128, 0.3);
  cursor: pointer;
}
.ext-gui-radio.on {
  color: #e5e7eb;
  border-color: rgba(79, 140, 255, 0.6);
  background: rgba(79, 140, 255, 0.12);
}
.ext-gui-actions {
  display: flex;
  justify-content: flex-end;
}
/* GUI 交互徽标（插件卡片名字旁） */
.ext-gui-badge {
  flex-shrink: 0;
  font-size: 9px;
  font-weight: 700;
  letter-spacing: 0.4px;
  color: #7cc7ff;
  padding: 1px 5px;
  border-radius: 999px;
  background: rgba(79, 140, 255, 0.14);
  border: 1px solid rgba(79, 140, 255, 0.45);
}
</style>
