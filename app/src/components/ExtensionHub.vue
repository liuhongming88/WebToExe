<!-- 扩展中心 · Extension Hub（V8.0 大 UI 重构）——
     从侧边栏「扩展中心」按钮打开的全屏大弹窗，顶部大 Tab：
       ⓪ 🛠 工具调度台（第一个页签：九宫格直达浏览器 / 编辑器 / 终端 / 站点 / 插件市场 / 智能体 / MCP / 设置…）
       ① 👥 专家/团队办公室（看板 + 名册 + 协作室 + 圆桌日志；各板块可折叠）
       ② 🔥 技能天梯热榜（同页四区，均可折叠；热榜默认展开，每页 10 个，翻页自动译中文）
          ├ 🔥 技能天梯热榜（GitHub / Gitee / SkillsMP 按星聚合）
          ├ 🔍 发现技能（按意愿搜索 Gitee/GitHub/DSH，内嵌 SkillDiscoverModal）
          ├ 📦 已安装（技能库 skills/ + 插件库 plugins/ 同页管理）
          └ ✨ 添加本地技能（网址→网页插件 / 软件名→技能 / 手动封装 EXE / API·MCP）
       ③ 🔌 连接器（GitHub / S3 兼容对象存储）
       ④ 📱 手机遥控（同 WiFi 扫码配对，内嵌 MobileRemotePanel）
       ⑤ 统一算力调度台（健康度 / 延迟 / 频控 / 巡航 / 官方福利活动 / 端点 / 模型源）
       ⑥ 💡 提示词（prompts.chat 搜索 · 一键存为技能）
     历史沿革：Popover → 居中 Modal → 本版全屏 Hub。
     V6.2.0 网关原生化：网关内嵌在主程序里（与主程序同生共死，软件开即在线），
     不再读 gateway.json、不再探测/拉起外挂网关——直接写死默认基址并调 GET /v1/models。
     V6.3 极简重构：面板按「三个极简区块（类似 iOS 设置）」组织——
       A 大模型：下拉框 + 一键获取（成功打勾），今日额度压缩为一行小字；
       B 接入新工具：单输入框（网址→网页插件 / 软件名→skill 插件），彻底废弃手动选文件；
       C 我的插件：图标 + 名字 + 运行 + 卸载，隐藏底层 ID（web-tool-…），报错友好化。 -->
<script setup lang="ts">
import { ref, computed, watch, nextTick } from "vue";
import { useRouter } from "vue-router";
import { storeToRefs } from "pinia";
import { usePluginStore } from "../stores/pluginStore";
import { useSkillsStore } from "../stores/skills";
import { useDevmodeStore } from "../stores/devmode";
import { useEvoMetricsStore } from "../stores/evoMetrics";
import { useWebchatStore } from "../stores/webchat";
import { useAutoScavengeStore } from "../stores/autoScavenge";
import { useSecurityStore } from "../stores/security";
import { useUsageStore } from "../stores/usage";
import { useUpgradeCenterStore } from "../stores/upgradeCenter";
import { useTaskProfileStore, DOMAIN_KEYWORDS } from "../stores/taskProfile";
import { useSkillRankStore, type RankSkill } from "../stores/skillRank";
import { useProjectStore } from "../stores/project";
import { useSessionModeStore } from "../stores/sessionMode";
import { useLayoutStore } from "../stores/layout";
import { useVideoPluginStore } from "../stores/videoPlugin";
import { useAgentStore } from "../stores/agent";
import { summarizeMapReduce, type SummarizeSource } from "../stores/summarizeAgent";
import { useOrchestratorStore } from "../stores/orchestrator";
import { useToastStore } from "../stores/toast";
import UsagePanel from "./common/UsagePanel.vue";
import LineIcon from "./common/LineIcon.vue";
import SkillRankPanel from "./skills/SkillRankPanel.vue";
import SkillDiscoverModal from "./skills/SkillDiscoverModal.vue";
import MobileRemotePanel from "./common/MobileRemotePanel.vue";
import TokenWelfarePanel from "./hub/TokenWelfarePanel.vue";
import EndpointCrawlerPanel from "./hub/EndpointCrawlerPanel.vue";
import GatewaySourcesPanel from "./GatewaySourcesPanel.vue";
import TeamOfficePanel from "./hub/TeamOfficePanel.vue";
import MultiEndPanel from "./hub/MultiEndPanel.vue";
import HtmlDeckPanel from "./hub/HtmlDeckPanel.vue";
import ProviderPoolBlock from "./hub/ProviderPoolBlock.vue";
import CruiseConsole from "./hub/CruiseConsole.vue";
import RoundtableLog from "./hub/RoundtableLog.vue";
import McpHubPanel from "./hub/McpHubPanel.vue";
import ConnectorPanel from "./hub/ConnectorPanel.vue";
import { api, errMsg, type Provider, type PluginInfo, type WebSiteInfo, type PromptHit, type SkillRepo } from "../api/invoke";
import { judgeGuiStartup } from "../utils/guiStartup";
import { open as openDialog } from "@tauri-apps/plugin-dialog";

// ---- V6.5 补充 · 手动封装本地 EXE（GUI/CLI 交互插件）----
// 用户明确知道软件支持命令行传参（如 xxx.exe --input file）时，可在此填写启动参数模板；
// GUI 程序选择「GUI 交互」模式：扩展中心只负责启动进程 + 核验 outputFiles；
// 界面上的点击/输入由主脑的 desktop_* 工具完成（扩展中心不能代替你点界面）。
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

/**
 * 装完自动冒烟：probe_plugin（清单/入口/运行时）+ get_system_prompt（主脑能否拿到提示词）。
 * 目的：安装结果不是「已写入磁盘」就算完，而是当场告诉用户「能不能用、不能用卡在哪」。
 * 冒烟失败不影响安装本身，只把结论拼进同一条消息。
 */
async function pluginSmoke(info: PluginInfo): Promise<{ ok: boolean; text: string }> {
  const parts: string[] = [];
  let ok = true;
  try {
    const probe = await api.probePlugin(info.id);
    const passed = probe.checks.filter((c) => c.ok).length;
    if (probe.state === "ok") {
      parts.push(`自检 ✓ ${passed}/${probe.checks.length}`);
    } else {
      ok = false;
      const failed = probe.checks.filter((c) => !c.ok);
      parts.push(
        `自检 ${probe.state === "unknown" ? "找不到插件" : "待修"}` +
          (failed.length ? `：${failed.map((c) => `${c.name}（${c.detail}）`).join("；")}` : `：${probe.reason}`),
      );
    }
  } catch (e) {
    ok = false;
    parts.push(`自检调用失败：${errMsg(e)}`);
  }
  if (info.methods?.includes("get_system_prompt")) {
    try {
      const r = await api.callPluginMethod({
        pluginId: info.id,
        method: "get_system_prompt",
        params: {},
        id: Date.now(),
        streamEvent: undefined,
      });
      const prompt = r.ok ? String((r.result as { prompt?: string } | undefined)?.prompt ?? "") : "";
      if (r.ok && prompt.trim()) parts.push(`主脑提示词 ✓ ${prompt.length} 字`);
      else {
        ok = false;
        parts.push(`主脑提示词 ✗ ${r.error?.message || "为空"}`);
      }
    } catch (e) {
      ok = false;
      parts.push(`主脑提示词 ✗ ${errMsg(e)}`);
    }
  } else {
    parts.push("主脑提示词 —（插件未声明，跳过）");
  }
  return { ok, text: parts.join(" · ") };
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
    const installText =
      info.interactionType === "gui"
        ? `✓ 「${info.name}」已封装为 GUI 交互插件（主脑可用 open_app + 桌面眼手操作它）`
        : `✓ 「${info.name}」已封装为命令行工具`;
    // V8.6：装完自动冒烟，不让用户自己点运行才知道能不能用
    const smoke = await pluginSmoke(info);
    manualExeMsg.value = {
      ok: smoke.ok,
      text: `${installText}；自动冒烟：${smoke.text}`,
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

// ---- V8.0 Agent Reach · API/MCP 插件（最后一种插件形态）----
// 允许用户直接填 API 地址（rest）或 MCP 启动命令（mcp），平台自动生成
// plugin.json（type=api + apiKind + endpoint + credentialRef）+ index.mjs 适配器；
// API Key 经后端 DPAPI 加密落盘（secrets/<id>.bin），plugin.json 与前端日志绝不明文。
const apiFormOpen = ref(false);
const apiBusy = ref(false);
const apiEndpoint = ref("");
const apiKind = ref<"rest" | "mcp">("rest");
const apiName = ref("");
const apiDesc = ref("");
const apiKey = ref("");
const apiMsg = ref<{ ok: boolean; text: string } | null>(null);

/** 提交 API/MCP 接入：调 api.apiToPlugin（Key 后端 DPAPI 加密，前端不回显） */
async function submitApiPlugin() {
  if (!apiEndpoint.value.trim()) {
    apiMsg.value = { ok: false, text: "请先填写 API 地址或 MCP 启动命令" };
    return;
  }
  if (apiKind.value === "rest" && !/^https?:\/\//i.test(apiEndpoint.value.trim())) {
    apiMsg.value = { ok: false, text: "REST API 地址需以 http:// 或 https:// 开头" };
    return;
  }
  // MCP 自定义 Server 高危知情确认（统一黄卡）：用户填的是任意 spawn 启动命令，
  // 平台会在调用时拉起该进程执行。安全执行层已有危险命令黑名单（DANGEROUS）拦截，
  // 但注册时必须让用户知情「这将授权平台执行外部命令」——对齐 runExePlugin 的
  // security.request 黄卡范式（用户红线：高危操作一律置顶确认，遮挡即 bug）。
  if (apiKind.value === "mcp") {
    const go = await security.request({
      title: "即将接入自定义 MCP 服务",
      subtitle: "该服务由你填写的启动命令拉起（平台在调用时 spawn 执行）。平台已有危险命令黑名单拦截 rm/format/shutdown 等高危可执行文件，但请确认该命令来源可信。",
      items: [
        `启动命令：${apiEndpoint.value.trim()}`,
        "接入后主脑可经 callApi 直连该服务并执行其工具",
      ],
      level: "warn",
      confirmText: "我确认命令来源可信，接入",
    });
    if (!go) {
      apiMsg.value = { ok: false, text: "已取消接入自定义 MCP 服务（风险未确认）" };
      return;
    }
  }
  apiBusy.value = true;
  apiMsg.value = null;
  try {
    const info = await api.apiToPlugin({
      endpoint: apiEndpoint.value.trim(),
      apiKind: apiKind.value,
      name: apiName.value || undefined,
      description: apiDesc.value || undefined,
      apiKey: apiKey.value || undefined,
    });
    const installText =
      apiKind.value === "mcp"
        ? `✓ 「${info.name}」已接入为 MCP 服务插件（主脑可经 callApi 直连，Key 已入保险箱）`
        : `✓ 「${info.name}」已接入为 API 插件（主脑可经 callApi 直连，Key 已入保险箱）`;
    const smoke = await pluginSmoke(info);
    apiMsg.value = { ok: smoke.ok, text: `${installText}；自动冒烟：${smoke.text}` };
    apiEndpoint.value = "";
    apiName.value = "";
    apiDesc.value = "";
    apiKey.value = "";
    void pluginStore.fetchPlugins();
  } catch (e) {
    apiMsg.value = { ok: false, text: `接入失败：${errMsg(e)}` };
  } finally {
    apiBusy.value = false;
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
  const isLocal = (u?: string) => /(127\.0\.0\.1|localhost|0\.0\.0\.0):8787/i.test(u || "");
  // 复用已存在的本机网关条目（后端全新安装播种的 dsh，或历史 dsh-free），
  // 不再新增第二条同址重复——否则「自定义 API」里会同时出现「本地 DSH 网关」和「DSH 免费大模型网关」。
  const existing =
    cfg.providers.find((p) => isLocal(p.baseUrl)) ||
    cfg.providers.find((p) =>
      ["dsh", "dsh-free", "provider-dsh-free", "free-pool", "provider-local-dsh"].includes(p.id),
    );
  const id = existing?.id || "dsh";
  const name = existing?.name || "本地 DSH 网关";
  const provider: Provider = {
    id,
    name,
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
const skills = useSkillsStore();
// 前端防线②：只依据宿主验签回执 + runExe 能力提示；manifest.author 永不作为官方凭据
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
// Self-Improving 级别四 · 自进化评估：跟踪修复成功率（量化进化收益）
const evo = useEvoMetricsStore();
// 能力升级中心：按常用任务画像巡检已装能力 + 域内推荐（绝不随机泛搜）
const upgrade = useUpgradeCenterStore();
const profile = useTaskProfileStore();
const rank = useSkillRankStore();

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

// ================= 能力升级中心（按常用任务，不随机泛搜） =================
/** 正在搜索补位技能的真实缺口实体 */
const gapBusy = ref("");

/** 只从官方精选榜单里挑「与常用任务域匹配 + 尚未安装」的项，最多 4 条 */
const recommendedSkills = computed<RankSkill[]>(() => {
  const domains = profile.topDomains(3).map((d) => d.domain);
  if (!domains.length) return [];
  const seen = new Set<string>();
  const out: RankSkill[] = [];
  for (const d of domains) {
    const kws = DOMAIN_KEYWORDS[d] ?? [];
    for (const s of rank.items) {
      if (rank.isInstalled(s)) continue;
      const hay = `${s.name} ${s.desc} ${s.repo}`.toLowerCase();
      if (!kws.some((k) => hay.includes(k.toLowerCase()))) continue;
      const key = `${s.source}:${s.owner}/${s.repo}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(s);
      if (out.length >= 4) return out;
    }
  }
  return out;
});

/** 真实缺口（最多 3 条）：只有跑任务时真的撞到过才出现 */
const gapList = computed(() => profile.activeGaps.slice(0, 3));

/** 手动检查更新（全量已装项；不再受 24h 节流） */
async function manualCheck() {
  const before = upgrade.count;
  await upgrade.manualCheck();
  if (upgrade.error) {
    toast.push(`检查更新失败：${upgrade.error}`, 5000);
  } else if (!before && !upgrade.count) {
    toast.push("已检查：暂无可用升级", 4000);
  }
}

/** 安装推荐项（复用天梯/发现技能同一套安装链路） */
async function installRecommended(s: RankSkill) {
  const r = await rank.install(s);
  toast.push(
    r.ok ? `✓ 「${s.name}」已安装，主脑可直接使用` : `安装失败：${r.error || "未知错误"}`,
    5000,
  );
}

/** 针对真实缺口搜索开源补位技能（用户主动点【去找】才发请求） */
async function findGapFor(entity: string) {
  if (gapBusy.value) return;
  gapBusy.value = entity;
  try {
    const r = await api.scavengeSkill(entity);
    if (r.status === "awaiting") {
      void autoStore.requestGithubInstall(entity, r.repo, "");
    } else {
      toast.push(`没有找到适合「${entity}」的开源技能`, 5000);
    }
  } catch (e) {
    toast.push(`搜索失败：${errMsg(e)}`, 5000);
  } finally {
    gapBusy.value = "";
  }
}

// ================= Self-Improving 级别二 · 组合技能（自组装） =================
// 把主脑最近一次「编译失败→工具改码→编译成功」闭环的成功调用步骤打包成 .js 技能。
// 数据源：agentStore.lastComboSteps（rescueWithTools 成功处缓存）；落点：api.assembleComboSkill。
const agentStore = useAgentStore();
/** 已安装 Tab 子标签：plugins（插件/技能）| combo（组合技能） */
const instSub = ref<"plugins" | "combo">("plugins");
const comboName = ref("");
const comboDesc = ref("");
const comboBusy = ref(false);
const comboMsg = ref<{ ok: boolean; text: string } | null>(null);

/** 可组装的步骤：只取成功执行的真实动作类调用（剔除读类/查询类噪音） */
const comboSteps = computed(() =>
  agentStore.lastComboSteps
    .filter(
      (s) =>
        s &&
        s.call &&
        s.result &&
        s.result.ok &&
        /^(apply_patch|write_file|read_file|compile|run|build|check_env|grep)$/.test(s.call.name),
    )
    .map((s) => ({ name: s.call.name, args: (s.call.args ?? {}) as Record<string, unknown> })),
);

/** 一键组装：把成功步骤序列打包成可复用技能插件，成功后刷新插件列表 */
async function assembleCombo() {  if (!comboSteps.value.length) {
    comboMsg.value = {
      ok: false,
      text: "暂无成功工具步骤可组装——请先让主脑跑通一次「编译失败→工具改码→编译成功」闭环",
    };
    return;
  }
  if (!comboName.value.trim()) {
    comboMsg.value = { ok: false, text: "请给组合技能起个名字" };
    return;
  }
  comboBusy.value = true;
  comboMsg.value = null;
  try {
    const info = await api.assembleComboSkill({
      name: comboName.value.trim(),
      description: comboDesc.value.trim(),
      requirement: agentStore.originalRequirement || "",
      steps: comboSteps.value,
    });
    comboMsg.value = {
      ok: true,
      text: `✓ 组合技能「${info.name}」已组装（${comboSteps.value.length} 步），主脑可从技能列表感知`,
    };
    comboName.value = "";
    comboDesc.value = "";
    void pluginStore.fetchPlugins();
  } catch (e) {
    comboMsg.value = { ok: false, text: `组装失败：${errMsg(e)}` };
  } finally {
    comboBusy.value = false;
  }
}

/** Self-Improving 级别四 · 演进①：切换「成功后自动组装」开关（写 devmode 持久化） */
function toggleAutoCombo(ev: Event) {
  dev.setAutoComboSkill((ev.target as HTMLInputElement).checked);
}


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
// V8.0 升级为居中大 Modal（覆盖中栏原生 Webview 区域）→ 打开时必须 setOverlay(true)
// 隐藏网页，否则原生层永远盖在 HTML 之上，用户感知为「弹窗被网页盖死」。
watch(
  () => props.visible,
  (v) => {
    if (v) {
      void webchat.setOverlay(true);
      void pluginStore.fetchPlugins();
      void dev.loadGateway();
      void loadGatewayModels();
      void webchat.ensureSites();
      void usage.sync();
      // 预取技能库（天梯已安装标记 + 我的插件 Tab 依赖）
      void import("../stores/skills").then((m) => m.useSkillsStore().ensure());
      // 常用任务画像 → 能力升级 / 域内推荐（自动巡检仍受 24h 节流 + 有画像才跑）
      void rank.load();
      void upgrade.autoCheck();
    } else {
      void webchat.setOverlay(false);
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
    const smoke = await pluginSmoke(info);
    toolMsg.value = { ok: smoke.ok, text: `✓ 「${info.name}」已接入 · 网页插件；自动冒烟：${smoke.text}` };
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
    case "api":
      // V8.0 Agent Reach：直连外部 API/MCP 服务
      return "🔌";
    case "skill":
    default:
      return p.methods.includes("runExe") ? "📦" : "🧩";
  }
}

/** GUI 启动后等 3 秒再判窗口；找不到窗口再补等 2 秒（Electron 首窗常 3~8 秒） */
const GUI_READY_WAIT_MS = 3000;
const GUI_READY_RETRY_MS = 2000;

/** 进程活着 ≠ 软件起来了：等窗口出现 + 采样像素，明确区分「已渲染 / 空白 / 没出窗」 */
async function judgeGuiAfterLaunch(pid: number) {
  if (!pid) return judgeGuiStartup(0, null, 0);
  await new Promise((r) => setTimeout(r, GUI_READY_WAIT_MS));
  let waited = GUI_READY_WAIT_MS;
  let px = await api.captureWindowPixels(pid).catch(() => null);
  if (px && !px.found) {
    await new Promise((r) => setTimeout(r, GUI_READY_RETRY_MS));
    waited += GUI_READY_RETRY_MS;
    px = await api.captureWindowPixels(pid).catch(() => null);
  }
  return judgeGuiStartup(pid, px, waited);
}

/** 运行 exe 插件（验证 runExe 通道）：调 call_plugin_method 拉起插件进程跑 exe */
async function runExePlugin(p: PluginInfo) {
  const verdict = security.pluginRisk(p);
  if (verdict.level !== "ok") {
    const go = await security.request({
      title: `即将运行${p.signatureStatus === "local" ? "本地生成/导入" : "未签名"}插件「${p.name}」`,
      subtitle: "该插件可拉起本机进程；宿主按权限声明拦截可管控能力，但 Bun/EXE 及 EXE 子进程没有完整文件与网络隔离。",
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
      // V6.5 GUI 插件：runExe 返回 { launched: true, pid }（进程常驻，无 stdout）
      // V8.6：不再只凭「进程存活」报成功——等窗口出现并采样像素，白屏/黑屏/没出窗都明确告警。
      if (res.launched) {
        const pid = Number(res.pid ?? 0);
        const verdict = await judgeGuiAfterLaunch(pid);
        listMsg.value = {
          ok: verdict.ok,
          text: `🖥️ 「${p.name}」${verdict.note}。${
            verdict.ok
              ? "请切换到它的窗口用键鼠操作，完成后再点「核验输出」"
              : "可稍等再点「运行」重试；若一直空白，请确认该程序能在桌面独立启动"
          }`,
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

// ===== 已安装 · 技能库（Gitee 安装落点 skills/）与插件库（plugins/）同页展示，消除落点分裂 =====
/** 正在卸载的技能名（防连点） */
const uninstallingSkill = ref("");

/** 卸载技能包（只动 skills/，与插件卸载分开，避免「装了却找不到」） */
async function uninstallSkillMeta(name: string, title: string) {
  if (uninstallingSkill.value) return;
  const go = await security.request({
    title: `卸载技能「${title || name}」？`,
    subtitle: "将从技能库移除该技能包，主脑与 @技能 将无法再使用它。",
    items: [`技能：${title || name}（${name}）`, "此操作不可撤销（内置技能会被后端拒绝）"],
    level: "danger",
    confirmText: "确认卸载",
  });
  if (!go) return;
  uninstallingSkill.value = name;
  listMsg.value = null;
  try {
    const err = await skills.uninstall(name);
    listMsg.value = err
      ? { ok: false, text: `卸载失败：${err}` }
      : { ok: true, text: `✓ 「${title || name}」已卸载` };
  } finally {
    uninstallingSkill.value = "";
  }
}

/** 挂载技能（切到手动模式，用户选择绝对优先） */
async function mountSkill(name: string) {
  const err = await skills.select(name);
  listMsg.value = err
    ? { ok: false, text: `挂载失败：${err}` }
    : { ok: true, text: `✓ 已挂载技能：${skills.currentTitle}` };
}

/** 我的模型源：默认收起，避免主界面杂乱；调度台齿轮/私有节点编辑直接展开定位。 */
const sourcesOpen = ref(false);
const sourcesEl = ref<HTMLElement | null>(null);
const gatewayFocusChannel = ref("");

function onSourcesToggle(e: Event) {
  sourcesOpen.value = (e.target as HTMLDetailsElement).open;
}

/** 调度台齿轮 / 私有节点编辑：切到统一算力页并展开「我的模型源」。 */
async function editPrivateNode(channelId: string) {
  gatewayFocusChannel.value = channelId;
  sourcesOpen.value = true;
  switchTab("models");
  await nextTick();
  sourcesEl.value?.scrollIntoView?.({ block: "start", behavior: "smooth" });
}

const welfareEl = ref<HTMLElement | null>(null);
function scrollToWelfare() {
  welfareEl.value?.scrollIntoView?.({ block: "start", behavior: "smooth" });
}
/** 巡航中的活动入口只滚动到同页活动区，不再制造第二个资源页。 */
async function focusWelfare() {
  switchTab("models");
  await nextTick();
  scrollToWelfare();
}

// ================= V8.0 · Tab 化大弹窗 =================
// 扩展中心从 Popover 三区块升级为居中大 Modal + 顶部大 Tab 导航。
// Tab 列表（2026-11-22 去重合并）：
// - 「专家库 + 团队专家」合并为一个【专家团队】：TeamPanel 本就是超集（组织架构 + 搜索 + 召唤 + 协作室），
//   旧 ExpertCenterPanel 已删除；外部旧 id "team" 由 normalizeTab 别名直达，不破坏既有入口。
// - 「发现技能 + 天梯热榜」合并为一个【技能天梯热榜】：热榜置顶 + 发现技能 + 已安装 + 添加本地同页折叠；
//   旧 id "rank" / "installed" / "addlocal" 别名直达，不破坏既有入口。
// - 【算力调度】统一承载节点健康、会话模型、巡航、官方福利活动、端点与模型源；
//   旧 id "cruise" / "token" 均由别名直达，不破坏托盘、设置页等历史入口。
type ExtTab = "tools" | "installed" | "experts" | "team" | "office" | "discover" | "addlocal" | "mobile" | "models" | "rank" | "prompts" | "token" | "cruise" | "mcp" | "connectors" | "roundtable" | "multiend" | "deck";
/** 合并前的旧 Tab id → 合并后的落点（外部直达 / 历史返回栈兼容） */
const TAB_ALIAS: Partial<Record<ExtTab, ExtTab>> = {
  team: "office",
  experts: "office",
  roundtable: "office",
  rank: "discover",
  installed: "discover",
  addlocal: "discover",
  cruise: "models",
  token: "models",
};
function normalizeTab(id: ExtTab): ExtTab {
  return TAB_ALIAS[id] ?? id;
}
const activeTab = ref<ExtTab>("discover");
/**
 * 返回按钮（关闭按钮左边）的历史栈：
 * - 随手切 Tab（已安装 → 手机遥控 → …）时压栈，返回逐级退回到上一个 Tab；
 * - 栈空时返回 = 关闭扩展中心，回到打开它的那个界面
 *   （儿童模式 🎁 进来 → 回儿童模式；开发者页 📱 进来 → 回开发者模式）。
 */
const tabHistory = ref<ExtTab[]>([]);
/** 外部入口进来时的来源界面名（"儿童模式" / "开发者模式"…），仅用于返回按钮的悬停提示 */
const openedFrom = ref("");
const backTip = computed(() => `返回${openedFrom.value || "上一页"}`);
/** 栈空时返回按钮视觉上弱化（仍可点：等同关闭弹层回上一界面） */
const canBack = computed(() => tabHistory.value.length > 0);

/** 返回上一事件：先退 Tab，退无可退则关闭弹层回到来源界面 */
function goBack() {
  const prev = tabHistory.value.pop();
  if (prev) {
    activeTab.value = prev;
    return;
  }
  closeModal();
}
const tabs: Array<{ id: ExtTab; label: string; icon: string; tip: string; group: string }> = [
  // ⓪ 工具调度台：扩展中心的第一个页签（工具九宫格，点卡片直达 / 执行对应能力）
  // 单独归入「总览」组：只把新页签置顶，其余分组与页签顺序保持原样。
  { id: "tools", label: "工具调度台", icon: "grid", group: "总览", tip: "一站式打开平台工具：浏览器 / 编辑器 / 代码变更 / 文档 / 终端 / 部署 / 我的站点 / 侧边对话 / 插件市场 / 智能体 / MCP / Figma / 设置" },

  // ① 组织与协作：专家办公室（含圆桌日志折叠区）+ 多端协同
  { id: "office", label: "专家/团队办公室", icon: "users", group: "协作", tip: "虚拟办公室看板 + 专家名册 / 召唤 / 协作室 / 责任派活 + 圆桌日志，全部板块可折叠" },
  { id: "multiend", label: "多端协同", icon: "git-merge", group: "协作", tip: "平台=总控，把本机同类型 AI 编译软件（WorkBuddy/Trae/豆包/千问/DeepSeek/OpenCode…）接成多端：发现→侧重派活/人工勾选→自定义添加→一键启动→并行干活→合并→统一编译，多端协同时自动最小化其他端窗口" },

  // ② 能力扩展：MCP → 连接器 → 技能天梯热榜（热榜/发现/已安装/添加本地四区折叠）
  { id: "mcp", label: "MCP 推荐", icon: "link", group: "能力", tip: "内置 codegraph / Graphify MCP" },
  { id: "connectors", label: "连接器", icon: "plug", group: "能力", tip: "GitHub / 对象存储（S3 兼容）：凭据入 DPAPI 保险箱，主脑经 callApi 调用" },
  { id: "discover", label: "技能天梯热榜", icon: "zap", group: "能力", tip: "天梯热榜（默认展开，每页 10 个，翻页自动译中文）+ 发现技能 + 已安装 + 添加本地（均可折叠）" },

  // ③ 算力与设备：统一算力页 → 手机遥控
  { id: "models", label: "算力调度", icon: "cpu", group: "资源", tip: "节点健康 / 额度水位 / 会话模型 / 巡航 / 官方福利活动 / 端点与模型源" },
  { id: "mobile", label: "手机遥控", icon: "phone", group: "资源", tip: "同一 WiFi 扫码直连；两端都登录 Tailscale 可 4G/5G 跨网；支持一键生成直连 APK" },

  // ④ 提示词放最右；HTML 演示紧邻其左
  { id: "deck", label: "HTML 演示", icon: "presentation", group: "工具", tip: "输入主题 → 生成整套单文件 HTML：幻灯片 / 实时数据看板 / 指令调度台，可交互、可全屏、可保存/下载" },
  { id: "prompts", label: "提示词", icon: "sparkle", group: "工具", tip: "prompts.chat 搜索 · 一键存为技能" },
];

/** 左侧分组导航：按 tabs 原顺序归组（协作 / 能力 / 资源 / 工具），组内顺序 = 页签顺序，一个都不丢 */
const tabGroups = computed(() => {
  const out: Array<{ name: string; tabs: typeof tabs }> = [];
  for (const t of tabs) {
    let g = out.find((x) => x.name === t.group);
    if (!g) out.push((g = { name: t.group, tabs: [] }));
    g.tabs.push(t);
  }
  return out;
});
/**
 * 扩展中心内各折叠区状态：
 * - 技能天梯热榜 Tab：热榜默认展开，发现技能 / 已安装 / 添加本地默认收起；
 * - 算力调度 Tab：巡航引擎默认收起；
 * - 专家办公室 Tab：圆桌日志默认收起。
 * 折叠头统一用「图标 + 主标题 + 徽标」保持高辨识度。
 */
const folds = ref({
  rank: true,
  discover: false,
  installed: false,
  addlocal: false,
  cruise: false,
  roundtable: false,
});
type FoldKey = keyof typeof folds.value;
function toggleFold(k: FoldKey) {
  folds.value[k] = !folds.value[k];
  if (k === "installed" && folds.value.installed) {
    void pluginStore.fetchPlugins();
    void skills.ensure();
  }
}

/** 旧 id 直达：installed / addlocal / rank 已并入「技能天梯热榜」，先展开对应折叠区 */
function revealLegacyFold(id: ExtTab) {
  if (id === "installed") {
    folds.value.installed = true;
    void pluginStore.fetchPlugins();
    void skills.ensure();
  } else if (id === "addlocal") {
    folds.value.addlocal = true;
  } else if (id === "rank") {
    folds.value.rank = true;
  } else if (id === "roundtable") {
    folds.value.roundtable = true;
  } else if (id === "cruise") {
    // 旧 id "cruise" 并入「算力调度」页签的巡航区块：直达须展开该折叠区，
    // 否则落到 models 页签后请求的内容仍藏起（对应托盘「算力巡航」直达）。
    folds.value.cruise = true;
  }
}

function switchTab(id: ExtTab) {
  revealLegacyFold(id);
  const target = normalizeTab(id);
  if (target === activeTab.value) return;
  tabHistory.value.push(activeTab.value);
  activeTab.value = target;
}

// ================= 工具调度台（扩展中心第一个页签） =================
// 把散在各处的平台工具收成一张九宫格：能就地切页签的切页签，能执行动作的直接执行
// （进开发者终端 / 展开执行日志 / 打开项目目录 / 系统浏览器），平台未内置的走外链兜底，
// 保证每张卡片点下去都有确定行为，而不是一个死图标。
type ToolCard = { id: string; label: string; icon: string; tip: string };
const toolCards = computed<ToolCard[]>(() => [
  { id: "browser", label: "浏览器", icon: "globe", tip: "用系统浏览器打开当前网页 AI 站点（豆包 / DeepSeek 等）" },
  { id: "editor", label: "编辑器", icon: "command", tip: "在资源管理器打开当前构建项目目录（改代码后回来重新编译）" },
  { id: "changes", label: "代码变更", icon: "history", tip: "展开执行日志：每轮写盘前的自动快照可一键回滚" },
  { id: "docs", label: "文档", icon: "book", tip: "HTML 演示：生成可交互的单文件文档 / 看板 / 幻灯片" },
  { id: "terminal", label: "终端", icon: "chip", tip: "进入开发者终端：需求直发 API，代码落盘后本地编译" },
  { id: "deploy", label: "部署", icon: "rocket", tip: "发布到公网：打开花生壳 Drop（注册 / 认领后上传 HTML / zip，生成可分享链接）" },
  { id: "sites", label: "我的站点", icon: "cloud", tip: "网页 AI 站点管理：Auto 路由 / 自定义站点 / 一键添加" },
  { id: "sidechat", label: "侧边对话", icon: "chat", tip: "切回网页对话（内置浏览器，与 AI 网页聊天）" },
  { id: "plugins", label: "插件市场", icon: "puzzle", tip: "技能天梯热榜 + 发现技能 + 已安装插件" },
  { id: "agents", label: "智能体", icon: "users", tip: "专家 / 团队办公室：名册、召唤、协作室" },
  { id: "mcp", label: "MCP", icon: "link", tip: "MCP 推荐：内置 codegraph / Graphify" },
  { id: "figma", label: "Figma", icon: "palette", tip: "在系统浏览器打开 Figma（外部设计工具，非本平台内置）" },
  ...(videoPlugin.enabled
    ? [{ id: "video", label: "视频生成", icon: "play", tip: "可选插件：分镜质量门 + 外部 hyperframes CLI 出片" }]
    : []),
]);

const router = useRouter();
const mode = useSessionModeStore();
const layout = useLayoutStore();
const videoPlugin = useVideoPluginStore();

/** 进入开发者终端：与 MainLayout「编程模式即终端」的既有约定保持一致 */
function enterDevTerminal(msg: string) {
  dev.setEnabled(true);
  mode.setMode("build");
  closeModal();
  toast.push(msg);
}

/** 卡片的统一执行入口：外部模板只传 id，行为分支集中在这里 */
async function runToolCard(id: string) {
  switch (id) {
    case "browser": {
      const site = webchat.sites.find((s) => s.id === webchat.currentSite) ?? webchat.sites[0];
      try {
        await api.openUrl(site?.url || "https://www.bing.com");
      } catch (e) {
        toast.push(`打开浏览器失败：${errMsg(e)}`);
      }
      closeModal();
      return;
    }
    case "editor": {
      const proj = useProjectStore();
      if (!proj.root) {
        toast.push("还没有构建项目：先在左侧新建或打开项目目录");
        return;
      }
      try {
        await api.revealLocalPath(proj.root);
      } catch (e) {
        toast.push(`打开目录失败：${errMsg(e)}`);
      }
      return;
    }
    case "changes":
      layout.showLog = true;
      closeModal();
      toast.push("已展开执行日志：快照轮次可一键回滚本轮代码变更");
      return;
    case "terminal":
      enterDevTerminal("已进入开发者终端：需求直发 API，代码落盘后本地编译");
      return;
    case "docs":
      switchTab("deck");
      return;
    case "deploy":
      // 静态发布走花生壳 Drop：注册 / 认领后拖 HTML / zip 即生成公网链接，平台不代管账号。
      try {
        await api.openUrl("https://drop.ficp.fun/drop/");
      } catch (e) {
        toast.push(`打开发布页失败：${errMsg(e)}`);
      }
      closeModal();
      toast.push("已打开 Drop 发布页：注册 / 认领后上传 HTML 或 zip 即可生成公网链接");
      return;
    case "sites":
      // 站点管理在控制坞里，跨组件用一次性标志转达；站点属于网页对话，顺带切回聊天模式
      layout.requestOpenSiteManager();
      dev.setEnabled(false);
      mode.setMode("chat");
      closeModal();
      return;
    case "sidechat":
      dev.setEnabled(false);
      mode.setMode("chat");
      closeModal();
      toast.push("已切回网页对话（内置浏览器）");
      return;
    case "plugins":
      switchTab("discover");
      return;
    case "agents":
      switchTab("office");
      return;
    case "mcp":
      switchTab("mcp");
      return;
    case "figma":
      try {
        await api.openUrl("https://www.figma.com/files");
      } catch (e) {
        toast.push(`打开 Figma 失败：${errMsg(e)}`);
      }
      closeModal();
      return;
    case "video":
      // 视频生成终端（V9.2 独立板块）：与左侧 rail「视频生成」按钮同款，跳 /video 路由，
      // 复用 VideoView → videoApi.videoRender → invoke video_render(hyperframes CLI) 整条链路。
      closeModal();
      void router.push("/video");
      return;
    case "settings":
      closeModal();
      void router.push("/settings");
      return;
  }
}

/**
 * 🧪 免费池自检（内部开发用）：真实打一次 model=auto 的 chat 请求，
 * 走完额度闸 → 渠道选择 → 熔断/频控 → 上游重试，并如实显示模型/耗时/错误原话。
 * 只在开发构建渲染；`tauri build` 产出的正式包 import.meta.env.DEV=false，按钮不会出现。
 */
const DEV_ONLY = import.meta.env.DEV;
const poolTesting = ref(false);
const poolTestOk = ref(false);
const poolTestMsg = ref("");

async function runPoolTest() {
  if (poolTesting.value) return;
  poolTesting.value = true;
  poolTestOk.value = false;
  poolTestMsg.value = "正在用 model=auto 发起真实请求…";
  try {
    const r = await api.freePoolSelftest();
    poolTestOk.value = r.ok;
    poolTestMsg.value = r.ok
      ? `✅ ${r.model || "auto"} · ${r.latencyMs}ms · ${r.tokens} tokens · 回复「${r.content.slice(0, 40)}」`
      : `❌ HTTP ${r.status} · ${r.latencyMs}ms · ${r.error || "无错误详情"}`;
  } catch (e) {
    poolTestOk.value = false;
    poolTestMsg.value = `❌ ${errMsg(e)}`;
  } finally {
    poolTesting.value = false;
  }
}

/**
 * 发现 Tab 顶部「精选开源」：本次落地的三套开源能力，以及它们在平台上的真实落点。
 * 每张卡片的动作都指向已存在的能力（MCP 推荐 / 已安装技能库 / 上游仓库），不虚标未接线的东西。
 */
const openSourcePicks: Array<{
  id: string;
  icon: string;
  name: string;
  tag: string;
  desc: string;
  action: string;
  tab?: ExtTab;
  url?: string;
}> = [
  {
    id: "graphify",
    icon: "🕸",
    name: "graphify",
    tag: "内置 MCP 预设",
    desc: "代码图谱 MCP：本地 AST 建图（--code-only 不需要大模型 Key），支持中文直接提问定位函数与调用链。平台早已硬编码为内置预设，一键即可拉起。",
    action: "去 MCP 推荐启用",
    tab: "mcp",
  },
  {
    id: "knowledge-work-plugins",
    icon: "📚",
    name: "knowledge-work-plugins",
    tag: "已提取规范",
    desc: "Anthropic 开源的 11 套知识工作插件集。已提取其中的 Markdown 写作约定，做成本仓库的中文技能包「中文 Markdown 规范」，并挂到专家中心「文档规范专家」。",
    action: "打开上游仓库",
    url: "https://github.com/anthropics/knowledge-work-plugins",
  },
  {
    id: "knowledge-work-md",
    icon: "📝",
    name: "knowledge-work-md",
    tag: "随包内置",
    desc: "中文 Markdown 规范技能包：标题层级、列表表格、代码块标注、中英混排空距、交付自检清单。已作为内置技能随包写入技能库（首次启动自动生成），并上架专家/团队办公室「文档规范专家」。",
    action: "去专家办公室召唤",
    tab: "office",
  },
];

/** 顶部 Tab 容器：窄屏横向滚动时，切换后把激活页签滚入可视区，避免「切了却看不见」 */
const tabsEl = ref<HTMLElement | null>(null);
watch(activeTab, async (id) => {
  await nextTick();
  tabsEl.value
    ?.querySelector<HTMLElement>(`.ext-tab[data-tab="${id}"]`)
    ?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
});

/**
 * V8.0 顶栏快捷入口：外部（TitleBar 📱 / 儿童模式 🎁）定位到指定 Tab。
 * 用于「点击顶栏手机图标 → 打开扩展中心并直达【手机遥控】」。
 * origin：来源界面名，返回按钮据此提示「返回开发者模式 / 返回儿童模式」。
 * 外部直达视为一次全新的进入，清空 Tab 历史，返回即关闭弹层回到来源界面。
 */
function focusTab(id: ExtTab, origin = "") {
  tabHistory.value = [];
  openedFrom.value = origin;
  // 旧 id 直达：先展开对应折叠区（与内部 switchTab 口径一致，含 roundtable / cruise / installed），
  // 再落到合并后的 Tab。外部直达是唯一入口，不能漏折叠区，否则请求的内容看不见。
  revealLegacyFold(id);
  activeTab.value = normalizeTab(id);
  if (id === "token") void nextTick(scrollToWelfare);
}
defineExpose({ focusTab });

// 弹层关闭时清空返回栈与来源：下次从侧边栏打开是全新一次，返回即回到底层界面
watch(
  () => props.visible,
  (v) => {
    if (!v) {
      tabHistory.value = [];
      openedFrom.value = "";
    }
  },
);

// ===== V8.0 生态王牌 · 找提示词（prompts.chat 提示词库，方案一 MCP 远程 HTTP） =====
const orchestrator = useOrchestratorStore();
const toast = useToastStore();
const promptQuery = ref("");
const promptResults = ref<PromptHit[]>([]);
const promptSearching = ref(false);
const promptError = ref("");
const promptSearched = ref(false);

async function searchPrompts() {
  const q = promptQuery.value.trim();
  if (!q) {
    promptError.value = "请输入关键词";
    return;
  }
  promptSearching.value = true;
  promptError.value = "";
  try {
    const r = await api.promptSearch({ query: q, limit: 12 });
    if (!r.ok) {
      promptError.value = r.error ?? "搜索失败，请检查网络";
      promptResults.value = [];
    } else {
      promptResults.value = r.prompts;
      promptSearched.value = true;
    }
  } catch (e) {
    promptError.value = errMsg(e);
  } finally {
    promptSearching.value = false;
  }
}

/** 把选中的提示词（标题 + 内容预览/简介）作为指令注入主脑对话 */
async function usePrompt(p: PromptHit) {
  const body = (p.contentPreview || p.description || "").trim();
  const text = body ? `${p.title}：${body}` : p.title;
  if (!text.trim()) {
    toast.push("该提示词没有可用内容");
    return;
  }
  const ok = await orchestrator.dispatch(text);
  toast.push(ok ? `已把「${p.title}」注入主脑对话` : "注入失败，请查看主脑状态");
}

/** 💾 一键把提示词存成技能：先拉全文（搜索只回预览），失败降级预览，再写本地技能包 */
const promptSavingId = ref("");
async function savePromptAsSkill(p: PromptHit) {
  if (promptSavingId.value) return;
  promptSavingId.value = p.id;
  try {
    // ① 全文优先：MCP get_prompt 拿完整提示词；拿不到才降级 contentPreview（并如实告知）
    let content = "";
    let degraded = false;
    try {
      const full = await api.promptGet({ slug: p.slug, id: p.id });
      if (full.ok && full.content.trim()) content = full.content.trim();
    } catch {
      // 网络失败走降级
    }
    if (!content) {
      content = (p.contentPreview || p.description || "").trim();
      degraded = true;
    }
    if (!content) {
      toast.push("该提示词没有可用内容，无法存为技能");
      return;
    }
    // ② 写技能包（skills/prompt-<slug>/），与 zip 安装同契约：技能库 / @技能 / 主脑全链路可用
    const meta = await api.savePromptSkill({
      idHint: p.slug || p.id,
      title: p.title,
      content,
      description: p.description || `来自 prompts.chat（@${p.author}）`,
    });
    const { useSkillsStore } = await import("../stores/skills");
    await useSkillsStore().ensure();
    toast.push(
      degraded
        ? `已存为技能「${meta.title}」（全文拉取失败，暂存预览内容，可稍后重试覆盖）`
        : `已存为技能「${meta.title}」，技能库 / @技能 可用`,
      degraded ? 5200 : 3600,
    );
  } catch (e) {
    toast.push(`存技能失败：${errMsg(e)}`, 4600);
  } finally {
    promptSavingId.value = "";
  }
}

/** 📥 关联本地专家技能目录（如桌面 SKILL）：只读合并进技能库，多文件专家包实时可用 */
const expertRootBusy = ref(false);
async function importExpertRoots() {
  if (expertRootBusy.value) return;
  const sel = await openDialog({
    directory: true,
    multiple: false,
    title: "选择专家技能根目录（其下每个文件夹是一个 SKILL.md 技能包）",
  });
  if (!sel || typeof sel !== "string") return;
  expertRootBusy.value = true;
  try {
    await api.addSkillRoot(sel);
    const { useSkillsStore } = await import("../stores/skills");
    const skills = useSkillsStore();
    await skills.ensure();
    const extCount = skills.list.filter((s) => s.name.startsWith("ext__")).length;
    toast.push(`已关联目录，技能库现有 ${extCount} 个外部技能包（含多文件专家资料，只读不写回）`, 4600);
  } catch (e) {
    toast.push(`关联失败：${errMsg(e)}`, 4600);
  } finally {
    expertRootBusy.value = false;
  }
}

// ===== V8.2 核心 MCP 推荐（内置预设硬编码：codegraph / Graphify）=====
// 口径：配置由来**平台内置**（编译期常量，离线可用），用户点【一键接入】由平台
// 自己生成原生 MCP 插件（apiKind=mcp），不再让用户去外部手敲 npx；
// 接入后【立刻分析本项目】直接跑预设 CLI，真实 stdout 回显（不编造结果）。
type McpPresetLite = {
  id: string;
  name: string;
  summary: string;
  command: string;
  requires: string[];
  homepage: string;
  sample: string;
};
const mcpList = ref<McpPresetLite[]>([]);
const mcpLoading = ref(false);
const mcpBusy = ref<string>("");
const mcpMsg = ref<{ ok: boolean; text: string } | null>(null);
const mcpOut = ref<Record<string, string>>({});
const mcpReady = ref<Record<string, boolean>>({});
/** 依赖探测进行中（与 mcpReady 互斥展示，避免「前置缺失」误导成真的缺） */
const mcpDepChecking = ref<Record<string, boolean>>({});
const mcpDeps = ref<Record<string, string>>({});
const mcpQuery = ref<string>("");
/** GitHub 高星 MCP 发现（只读：只搜仓库，不执行仓库里的任何命令） */
const mcpGhQuery = ref("");
const mcpGhLoading = ref(false);
const mcpGhList = ref<SkillRepo[]>([]);
const mcpGhPage = ref(1);
const mcpGhHasMore = ref(false);
const mcpGhMsg = ref<{ ok: boolean; text: string } | null>(null);

/**
 * 读内置 MCP 预设：**两段式**。
 *
 * 预设列表是编译期常量（毫秒级），但每条 `mcpPresetPrecheck` 都要 spawn
 * `npx --version` / `uv --version`，Windows 上单条 1–8 秒；原来把探测串在
 * `await` 链里并且 loading 一直为 true，等于整页等全部探测完才渲染卡片 ——
 * 用户看到的就是 8–10 秒空白「正在读取内置预设…」（2026-11-18 真机实测）。
 *
 * 现在：列表一到就立刻渲染卡片（loading 立刻结束），依赖探测丢到后台并行
 * 逐条回填，徽标先显示「检测中…」，探测完成再变「依赖就绪 / 前置缺失」。
 */
async function loadMcpPresets() {
  mcpLoading.value = true;
  mcpMsg.value = null;
  try {
    const list = await api.mcpPresets();
    mcpList.value = list;
    mcpLoading.value = false; // 卡片先可见，别等探测
    void probeMcpDeps(list); // 后台探测，不阻塞首屏
  } catch (e) {
    mcpMsg.value = { ok: false, text: `读取内置 MCP 预设失败：${errMsg(e)}` };
  } finally {
    mcpLoading.value = false;
  }
}

/** 后台逐条探测前置依赖（node/npx/uv），不阻塞卡片渲染 */
async function probeMcpDeps(list: McpPresetLite[]) {
  for (const p of list) mcpDepChecking.value[p.id] = true;
  await Promise.all(
    list.map(async (p) => {
      try {
        const r = await api.mcpPresetPrecheck(p.id);
        mcpReady.value[p.id] = r.ok;
        mcpDeps.value[p.id] = r.detail;
      } catch (e) {
        mcpReady.value[p.id] = false;
        mcpDeps.value[p.id] = errMsg(e);
      } finally {
        mcpDepChecking.value[p.id] = false;
      }
    }),
  );
}

/** 星数展示：1.2k / 890 */
function fmtStars(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

/**
 * GitHub 高星 MCP 搜索（只读发现）。
 * 不自动执行仓库命令：MCP 是常驻进程，任意仓库自动接入 = 任意代码执行；
 * 发现结果只提供「打开仓库」，接入仍走受控预设或 DSH 市场。
 */
async function searchMcpGithub(reset = true) {
  if (mcpGhLoading.value) return;
  mcpGhLoading.value = true;
  mcpGhMsg.value = null;
  const page = reset ? 1 : mcpGhPage.value + 1;
  try {
    const r = await api.searchMcpRepos(mcpGhQuery.value.trim(), page, 20);
    mcpGhList.value = reset ? r.items : [...mcpGhList.value, ...r.items];
    mcpGhPage.value = r.page;
    mcpGhHasMore.value = r.hasMore;
    if (!mcpGhList.value.length) {
      mcpGhMsg.value = {
        ok: false,
        text: "没有搜到 MCP 仓库。换个关键词（postgres / browser / filesystem）试试；GitHub 未认证限流 60 次/小时。",
      };
    }
  } catch (e) {
    mcpGhMsg.value = { ok: false, text: `GitHub 搜索失败：${errMsg(e)}` };
  } finally {
    mcpGhLoading.value = false;
  }
}

/** 【一键接入】：平台自己生成原生 MCP 插件（幂等） */
async function installMcpPreset(p: McpPresetLite) {
  if (mcpBusy.value) return;
  mcpBusy.value = `install:${p.id}`;
  mcpMsg.value = null;
  try {
    const r = await api.mcpPresetInstall(p.id);
    mcpReady.value[p.id] = true;
    mcpMsg.value = {
      ok: true,
      text: `✅ 「${p.name}」已接入为平台原生 MCP 插件（${r.pluginId}${r.visible ? "，主脑已可见" : ""}）。可直接点【立刻分析本项目】，或对主脑说：@主脑 用 ${p.id} 分析本项目结构`,
    };
    toast.push(`${p.name} 已接入`);
    await pluginStore.fetchPlugins();
  } catch (e) {
    mcpMsg.value = { ok: false, text: `接入失败：${errMsg(e)}` };
    toast.push(`接入 ${p.name} 失败`);
  } finally {
    mcpBusy.value = "";
  }
}

/** 输出面板 DOM 引用：用于跑完后自动滚到底（否则 status/context 结果被 260px 框裁在视线外） */
const mcpOutEls = new Map<string, HTMLElement>();
function bindMcpOutEl(id: string, el: any) {
  if (el) mcpOutEls.set(id, el as HTMLElement);
  else mcpOutEls.delete(id);
}

/** 【立刻分析本项目】：一次跑「建索引 → 统计 → 检索入口」，真实输出回显 */
async function analyzeWithMcp(p: McpPresetLite) {
  if (mcpBusy.value) return;
  const proj = useProjectStore();
  const root = proj.root;
  if (!root) {
    mcpMsg.value = { ok: false, text: "请先选择一个项目目录（顶部切换项目）。" };
    return;
  }
  mcpBusy.value = `run:${p.id}`;
  mcpOut.value[p.id] = [
    `正在启动 ${p.name} 图谱引擎…`,
    "首次分析会依次执行：init → index（建索引）→ status（统计）→ context（检索入口），",
    "首次建索引通常 10–40 秒（大仓库更久），面板会在跑完后自动滚到最新输出。",
  ].join("\n");
  try {
    const task = mcpQuery.value.trim();
    const r = await api.mcpPresetAnalyze({
      presetId: p.id,
      query: task || undefined,
      cwd: root,
      timeoutMs: 150000,
    });
    const body = (r.output || "").trim() || "(输出为空)";
    mcpOut.value[p.id] = `${(r.log || "").trim()}\n\n${body}`;
    mcpMsg.value = {
      ok: !!r.ok,
      text: r.ok
        ? `✅ ${p.name} 分析完成（cwd ${r.cwd}）`
        : `⚠️ ${p.name} 返回异常，详见下方输出`,
    };
    toast.push(r.ok ? `${p.name} 分析完成` : `${p.name} 分析失败，详见面板`);
  } catch (e) {
    mcpOut.value[p.id] = `运行失败：${errMsg(e)}`;
    mcpMsg.value = { ok: false, text: `分析失败：${errMsg(e)}` };
  } finally {
    mcpBusy.value = "";
    // 面板是 max-height 260px 的滚动框：不主动滚到底，用户只能看到开头的
    // init/index 日志，status/context 的真实结果被裁在视线外 —— 看起来像「卡住」
    // （2026-11-18 真机实测「停在 ✓ Indexing project」就是这个原因）。
    await nextTick();
    const el = mcpOutEls.get(p.id);
    if (el) el.scrollTop = el.scrollHeight;
  }
}

// 记忆化：首次进入该分类才加载（离线常量，一次性即可）
watch(
  () => activeTab.value,
  (t) => {
    if (t === "mcp" && !mcpList.value.length && !mcpLoading.value) void loadMcpPresets();
  },
  { immediate: true },
);

</script>

<template>
  <!-- V8.0 升级：居中大 Modal（Teleport to body），顶部大 Tab 导航。
       旧版 Popover 严格落在左栏 340px 内；改为全屏 Modal 后覆盖中栏原生 Webview，
       因此打开时 setOverlay(true) 隐藏网页（见 watch(visible)）。 -->
  <Teleport to="body">
    <div v-if="visible" class="ext-mask" @click.self="closeModal" @keydown.esc="closeModal" tabindex="-1">
      <div class="ext-modal" role="dialog" aria-modal="true" aria-label="扩展中心">
        <!-- ============ 头部 ============ -->
        <div class="ext-head">
          <div class="ext-head-title">
            <span class="ext-head-ico"><LineIcon name="puzzle" :size="20" /></span>
            <h2>扩展中心</h2>
            <span class="ext-head-sub">工具调度台 · 专家/团队办公室（含圆桌日志） · 技能天梯热榜（热榜/发现/已安装/添加本地） · 连接器 · 手机遥控 · 算力调度（含巡航引擎） · Token 福利</span>
          </div>
          <!-- 返回（关闭左边）：先逐级退回上一个 Tab；退无可退则关弹层回到来源界面 -->
          <button
            class="ext-back"
            :class="{ 'ext-back-weak': !canBack }"
            :title="backTip"
            @click="goBack"
          ><LineIcon name="arrow-left" :size="16" /></button>
          <button class="ext-close" title="关闭" @click="closeModal"><LineIcon name="close" :size="16" /></button>
        </div>

        <!-- ============ 顶部大 Tab 导航 ============ -->
        <!-- ============ 左侧分组导航（协作 / 能力 / 资源 / 工具） ============ -->
        <div ref="tabsEl" class="ext-tabs">
          <template v-for="g in tabGroups" :key="g.name">
            <div class="ext-group">{{ g.name }}</div>
            <button
              v-for="t in g.tabs"
              :key="t.id"
              :data-tab="t.id"
              class="ext-tab"
              :class="{ active: activeTab === t.id }"
              :title="t.tip"
              @click="switchTab(t.id)"
            >
              <span class="ext-tab-ico"><LineIcon :name="t.icon" :size="18" /></span>
              <span class="ext-tab-label">{{ t.label }}</span>
            </button>
          </template>
        </div>

        <!-- ============ Tab 内容 ============ -->
        <div class="ext-body" :class="{ 'ext-body-stack': activeTab === 'discover' }">
          <!-- ---- Tab · 工具调度台（第一个页签：工具九宫格，点卡片直达 / 执行） ---- -->
          <div v-show="activeTab === 'tools'" class="ext-section tc-root">
            <div class="tc-head">
              <h3 class="tc-title">工具调度台</h3>
              <p class="tc-sub">使用工具，扩展更多能力</p>
            </div>
            <div class="tc-grid">
              <button
                v-for="t in toolCards"
                :key="t.id"
                class="tc-card"
                :title="t.tip"
                @click="runToolCard(t.id)"
              >
                <span class="tc-ico"><LineIcon :name="t.icon" :size="22" /></span>
                <span class="tc-label">{{ t.label }}</span>
              </button>
            </div>
            <div class="tc-divider" />
            <button
              class="tc-card tc-card-wide"
              title="打开全局设置（模型 / 编译 / 环境 / 打包发布）"
              @click="runToolCard('settings')"
            >
              <span class="tc-ico"><LineIcon name="settings" :size="22" /></span>
              <span class="tc-label">设置</span>
            </button>
          </div>

          <!-- ---- Tab · 大模型 ---- -->
          <div v-show="activeTab === 'models'" class="ext-section ext-section-models">
            <!-- 算力健康度看板（IPC 直读网关 ProviderHealthPool + RateLedger） -->
            <ProviderPoolBlock @edit-private="editPrivateNode" />
            <div class="ext-section-title">当前会话模型</div>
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
                <LineIcon v-if="!modelLoading" name="refresh" :size="14" /><template v-else>…</template>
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
              {{ (usage.tokens / 1000).toFixed(1) }}k/{{ Math.round(usage.limitTokens / 1000) }}k
              <template v-if="usage.exhausted">· 已用完（08:00 自动续上）</template>
              <template v-else>· 剩 {{ Math.round(usage.remainingTokens / 1000) }}k</template>
              · 详情
            </div>
            <!-- 🧪 免费池自检（仅开发构建渲染：import.meta.env.DEV，`tauri build` 正式包自动隐藏） -->
            <div v-if="DEV_ONLY" class="ext-pool-test">
              <button class="ext-pool-test-btn" :disabled="poolTesting" @click="runPoolTest">
                {{ poolTesting ? "测试中…" : "免费池测试" }}
              </button>
              <span v-if="poolTestMsg" class="ext-pool-test-msg" :class="{ ok: poolTestOk }">
                {{ poolTestMsg }}
              </span>
            </div>
            <!-- 🚀 巡航引擎（原独立 Tab，现并入算力调度）：默认收起，点标题展开 -->
            <section class="ext-fold ext-fold-inline" :class="{ open: folds.cruise }">
              <button
                class="ext-fold-head"
                :aria-expanded="folds.cruise"
                @click="toggleFold('cruise')"
              >
                <span class="ext-fold-ico"><LineIcon name="rocket" :size="16" /></span>
                <span class="ext-fold-title">算力巡航</span>
                <span class="ext-fold-badge">自动发现节点 · 429 冷却切换 · 每日运行统计</span>
                <span class="ext-fold-spacer" />
                <span class="ext-fold-caret">{{ folds.cruise ? "▾" : "▸" }}</span>
              </button>
              <div v-show="folds.cruise" class="ext-fold-body ext-fold-body-flush">
                <CruiseConsole @open-welfare="focusWelfare" />
              </div>
            </section>

            <!-- 官方活动、端点和模型源与节点调度同页；旧 token 深链会滚动到这里。 -->
            <section ref="welfareEl" class="ext-welfare-block">
              <TokenWelfarePanel />
              <EndpointCrawlerPanel />
              <details
                ref="sourcesEl"
                class="ext-sources"
                :open="sourcesOpen"
                @toggle="onSourcesToggle"
              >
                <summary class="ext-sources-head">
                  <span>我的模型源 · 外部 Agent 直连</span>
                  <span class="ext-sources-tag">高级 · 默认收起</span>
                </summary>
                <p class="ext-sources-note">
                  这里管的是<strong>本地网关模型池</strong>（upstreams.json）：用户粘贴的有效 Key 可加入模型池，
                  并给 Cursor / Cline 等外部 Agent 提供直连地址与 Key。
                  主脑对话自己的 API 直连通道请在「设置 → 模型网关」维护（providers.json），两处数据互不重复。
                </p>
                <GatewaySourcesPanel :focus-channel="gatewayFocusChannel" />
              </details>
            </section>
          </div>

          <!-- ---- Tab · 核心 MCP 推荐（V8.2：内置预设硬编码，离线可用）---- -->
          <div v-show="activeTab === 'mcp'" class="ext-section">
            <McpHubPanel />
            <div class="ext-section-title">核心 MCP 推荐（平台内置配置 · 点一下即接入）</div>
            <div class="ext-mcp-hint">
              这些 MCP 启动命令由平台内置维护（编译期常量、离线可用，上游主页归属已保留）。
              点【一键接入】= 平台自己生成原生 MCP 插件（主脑可 get_system_prompt / 调度），
              再点【立刻分析本项目】直接跑一次图谱分析，输出为真实 stdout，不做演示性编造。
            </div>
            <div v-if="mcpLoading" class="ext-model-empty">正在读取内置预设…</div>
            <div v-else class="ext-mcp-list">
              <div v-for="p in mcpList" :key="p.id" class="ext-mcp-card">
                <div class="ext-mcp-head">
                  <span class="ext-mcp-name">{{ p.name }}</span>
                  <span class="ext-mcp-id">preset: {{ p.id }}</span>
                  <span
                    class="ext-mcp-dep"
                    :class="{ bad: !mcpDepChecking[p.id] && !mcpReady[p.id] }"
                    :title="mcpDeps[p.id] || ''"
                  >{{
                    mcpDepChecking[p.id] ? "检测中…" : mcpReady[p.id] ? "依赖就绪" : "前置缺失"
                  }}</span>
                </div>
                <div class="ext-mcp-desc">{{ p.summary }}</div>
                <div class="ext-mcp-cmd"><code>{{ p.command }}</code></div>
                <div class="ext-mcp-actions">
                  <button class="ext-get-btn" :disabled="!!mcpBusy" @click="installMcpPreset(p)">
                    {{ mcpBusy === "install:" + p.id ? "接入中…" : "一键接入" }}
                  </button>
                  <button
                    class="ext-refresh-btn"
                    :disabled="!!mcpBusy"
                    :title="`跑一次 ${p.id} 分析当前项目`"
                    @click="analyzeWithMcp(p)"
                  >
                    {{ mcpBusy === "run:" + p.id ? "分析中…" : "立刻分析本项目" }}
                  </button>
                  <button
                    class="ext-mcp-link"
                    title="在浏览器打开上游仓库（保留开源归属）"
                    @click="api.openUrl(p.homepage)"
                  >
                    上游主页
                  </button>
                </div>
                <div v-if="!mcpReady[p.id]" class="ext-msg err">前置依赖：{{ mcpDeps[p.id] }}</div>
                <input
                  v-model="mcpQuery"
                  class="ext-mcp-query"
                  :placeholder="`分析什么？（留空用示例：${p.sample}）`"
                />
                <div v-if="p.id === 'codegraph'" class="ext-mcp-tip">
                  注：codegraph 检索层只认英文标识符；输入中文会自动映射成英文（日志会注明映射关系）。
                  首次分析会自动把索引根上提到项目根（如 app/src → app）并建索引，
                  输出统计与入口符号，均为真实 stdout。
                </div>
                <div v-else-if="p.id === 'graphify'" class="ext-mcp-tip">
                  注：本机没有 uv 时，平台会自动用 Python 的 pip 安装 graphifyy[mcp,chinese]（首次需联网数分钟，走镜像加速）；
                  建图走本地 AST（--code-only），不需要大模型 Key。Graphify 自带中文分词，可直接用中文提问；
                  首次分析会先建知识图谱再查询。
                </div>
                <pre v-if="mcpOut[p.id]" :ref="(el: any) => bindMcpOutEl(p.id, el)" class="ext-mcp-out">{{ mcpOut[p.id] }}</pre>
              </div>
            </div>
            <div v-if="mcpMsg" :class="['ext-msg', mcpMsg.ok ? 'ok' : 'err']">{{ mcpMsg.text }}</div>

            <!-- ---- GitHub 高星 MCP 发现（只读搜索，不执行仓库命令）---- -->
            <div class="ext-section-title" style="margin-top: 18px">
              GitHub 高星 MCP（实时搜索 · 按 Star 排序）
            </div>
            <div class="ext-mcp-gh-bar">
              <input
                v-model="mcpGhQuery"
                placeholder="搜 MCP：postgres / browser / filesystem…（留空搜 mcp server）"
                :disabled="mcpGhLoading"
                @keyup.enter="searchMcpGithub(true)"
              />
              <button
                class="ext-refresh-btn"
                :disabled="mcpGhLoading"
                @click="searchMcpGithub(true)"
              >
                {{ mcpGhLoading ? "搜索中…" : "搜索 GitHub" }}
              </button>
            </div>
            <div class="ext-mcp-hint">
              只做高星发现：已排除 awesome-* 清单。MCP 需要常驻进程，平台不会自动执行任意仓库命令；
              需要接入请打开仓库看 README 的启动方式，或用上面的受控预设 / DSH 市场安装。
            </div>
            <div v-if="mcpGhMsg" :class="['ext-msg', mcpGhMsg.ok ? 'ok' : 'err']">
              {{ mcpGhMsg.text }}
            </div>
            <div v-if="mcpGhList.length" class="ext-mcp-gh-list">
              <div v-for="r in mcpGhList" :key="r.name" class="ext-mcp-card">
                <div class="ext-mcp-head">
                  <span class="ext-mcp-name">{{ r.name }}</span>
                  <span class="ext-mcp-gh-stars">★ {{ fmtStars(r.stars) }}</span>
                </div>
                <div class="ext-mcp-desc">{{ r.description || "（仓库无描述）" }}</div>
                <div class="ext-mcp-actions">
                  <button class="ext-get-btn" @click="api.openUrl(r.htmlUrl)">打开仓库</button>
                  <span class="ext-mcp-id">更新 {{ r.updatedAt.slice(0, 10) }}</span>
                </div>
              </div>
            </div>
            <button
              v-if="mcpGhHasMore"
              class="ext-refresh-btn"
              style="margin-top: 10px"
              :disabled="mcpGhLoading"
              @click="searchMcpGithub(false)"
            >
              {{ mcpGhLoading ? "加载中…" : "加载更多" }}
            </button>
          </div>

          <!-- ---- Tab · 连接器（V9.1：GitHub / S3 兼容对象存储）---- -->
          <div v-show="activeTab === 'connectors'" class="ext-section">
            <div class="ext-section-title">连接器 · GitHub / 对象存储</div>
            <ConnectorPanel />
          </div>

          <!-- ---- 折叠区 · ✨ 添加本地技能（并入「技能天梯热榜」Tab，默认收起） ---- -->
          <div v-show="activeTab === 'discover'" class="ext-section ext-fold" :style="{ order: 3 }">
            <button
              class="ext-fold-head"
              :aria-expanded="folds.addlocal"
              @click="toggleFold('addlocal')"
            >
              <span class="ext-fold-ico">✨</span>
              <span class="ext-fold-title">添加本地技能</span>
              <span class="ext-fold-badge">网址 → 插件 / 软件 → 技能 / 封装 EXE / API · MCP</span>
              <span class="ext-fold-spacer" />
              <span class="ext-fold-caret">{{ folds.addlocal ? "▾" : "▸" }}</span>
            </button>
            <div v-show="folds.addlocal" class="ext-fold-body">
            <!-- ---- Tab · 接入新工具 ---- -->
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
              <span class="ext-mode-chip" :class="{ on: toolKind === 'web' }">网页插件</span>
              <span class="ext-mode-chip" :class="{ on: toolKind === 'skill' }">生成技能 · SKILL</span>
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
            <div class="ext-tool-hint">支持 git、ffmpeg 等命令行软件，或任意 AI 网页。</div>
            <!-- V6.5-3 长文本归纳：一键生成项目架构说明书（Map-Reduce） -->
            <div class="ext-tool-row" style="margin-top: 8px">
              <button
                class="ext-tool-btn"
                :disabled="docBusy"
                title="收集当前项目全部源码，Map-Reduce 归纳生成架构说明书"
                @click="analyzeProjectDocs"
              >
                <span v-if="docBusy" class="ext-spinner" />
                <span v-else><LineIcon name="book" :size="16" /></span>
                <span>{{ docBusy ? "分析中…" : "一键生成项目架构说明书" }}</span>
              </button>
            </div>
            <div
              v-if="docResult"
              class="ext-flow"
              style="max-height: 220px; overflow: auto; margin-top: 8px"
            >
              <pre style="white-space: pre-wrap; font-size: var(--fs-12); margin: 0">{{ docResult }}</pre>
            </div>
            <!-- 接入进度：三步流水线，技能生成走到哪一步在面板内直接可见 -->
            <div v-if="flowVisible" class="ext-flow">
              <div class="ext-flow-head">
                <span class="ext-flow-title">{{ lastFlowKind === "web" ? "生成网页插件" : "生成技能" }}</span>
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
                    <span v-else><LineIcon name="folder" :size="16" /></span>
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
                    GUI 交互（无 stdout：扩展中心负责启动 + 核产物，界面操作交给主脑 desktop_*）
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
                    <span v-else><LineIcon name="box" :size="16" /></span>
                    <span>{{ manualExeBusy ? "封装中…" : "封装为插件" }}</span>
                  </button>
                </div>
                <div v-if="manualExeMsg" :class="['ext-msg', manualExeMsg.ok ? 'ok' : 'err']">
                  {{ manualExeMsg.text }}
                </div>
              </div>
            </div>

            <!-- V8.0 Agent Reach · API/MCP 插件（最后一种插件形态）：直连外部服务，Key 入 DPAPI 保险箱 -->
            <div class="ext-gui-wrap" style="margin-top: 10px">
              <button class="ext-gui-toggle" @click="apiFormOpen = !apiFormOpen">
                <span>{{ apiFormOpen ? "▾" : "▸" }}</span>
                Agent Reach：接入 API / MCP 服务插件
              </button>
              <div v-if="apiFormOpen" class="ext-gui-panel">
                <div class="ext-gui-row">
                  <label class="ext-gui-radio" :class="{ on: apiKind === 'rest' }">
                    <input v-model="apiKind" type="radio" value="rest" :disabled="apiBusy" />
                    REST API（http/https）
                  </label>
                  <label class="ext-gui-radio" :class="{ on: apiKind === 'mcp' }">
                    <input v-model="apiKind" type="radio" value="mcp" :disabled="apiBusy" />
                    MCP 服务（启动命令）
                  </label>
                </div>
                <div class="ext-gui-row">
                  <input
                    v-model="apiEndpoint"
                    class="ext-tool-input"
                    :placeholder="apiKind === 'rest' ? 'API 地址，如 https://api.xxx.com/v1' : 'MCP 启动命令，如 npx -y @modelcontextprotocol/server-filesystem ./data'"
                    :disabled="apiBusy"
                    title="REST：http(s):// 开头；MCP：任意可启动 MCP 服务器的命令"
                  />
                </div>
                <div class="ext-gui-row">
                  <input v-model="apiName" class="ext-tool-input" placeholder="显示名（可选）" :disabled="apiBusy" />
                  <input v-model="apiDesc" class="ext-tool-input" placeholder="用途描述（可选）" :disabled="apiBusy" />
                </div>
                <div class="ext-gui-row">
                  <input
                    v-model="apiKey"
                    class="ext-tool-input"
                    type="password"
                    placeholder="API Key（可选，DPAPI 加密入极客保险箱，绝不明文落盘）"
                    :disabled="apiBusy"
                    title="Key 只在生成时传给后端 DPAPI 加密落盘 secrets/<id>.bin；前端日志与 plugin.json 都不出现明文"
                  />
                </div>
                <div class="ext-gui-actions">
                  <button class="ext-tool-btn" :disabled="apiBusy" @click="submitApiPlugin">
                    <span v-if="apiBusy" class="ext-spinner" />
                    <span v-else><LineIcon name="plug" :size="16" /></span>
                    <span>{{ apiBusy ? "接入中…" : "接入为插件" }}</span>
                  </button>
                </div>
                <div class="ext-gui-tip">
                  API Key 由 Windows DPAPI 加密保管（绑定本机 + 本用户），仅当主脑调用该插件时在
                  <b>进程内存</b> 注入 <code>WTE_PLUGIN_SECRET</code>，绝不写入 plugin.json / 前端日志。
                </div>
                <div v-if="apiMsg" :class="['ext-msg', apiMsg.ok ? 'ok' : 'err']">
                  {{ apiMsg.text }}
                </div>
              </div>
            </div>
            </div>
          </div>

          <!-- ---- 折叠区 · 📦 已安装（并入「技能天梯热榜」Tab，默认收起） ---- -->
          <div v-show="activeTab === 'discover'" class="ext-section ext-fold" :style="{ order: 2 }">
            <button
              class="ext-fold-head"
              :aria-expanded="folds.installed"
              @click="toggleFold('installed')"
            >
              <span class="ext-fold-ico"><LineIcon name="box" :size="16" /></span>
              <span class="ext-fold-title">已安装</span>
              <span class="ext-fold-badge">
                {{ pluginStore.plugins.length }} 个插件 · {{ skills.list.length }} 个技能
              </span>
              <span class="ext-fold-spacer" />
              <span class="ext-fold-caret">{{ folds.installed ? "▾" : "▸" }}</span>
            </button>
            <div v-show="folds.installed" class="ext-fold-body">
            <!-- 能力升级中心：依据「用户真实常用任务」巡检已装能力 + 域内推荐，绝不随机泛搜 -->
            <div class="cap-panel">
              <div class="cap-head">
                <div>
                  <div class="cap-title">基于你的常用任务</div>
                  <div class="cap-sub">
                    {{
                      upgrade.scopeLabel
                        ? `最近常做：${upgrade.scopeLabel} · 只在已安装且相关的能力里检查更新`
                        : "还没有足够的任务画像：多完成几个任务后，这里会自动给出升级与推荐"
                    }}
                  </div>
                </div>
                <button class="cap-refresh" :disabled="upgrade.checking" @click="manualCheck">
                  {{ upgrade.checking ? "检查中…" : "检查更新" }}
                </button>
              </div>

              <!-- 已装能力升级（P1） -->
              <div v-if="upgrade.visible.length" class="cap-block">
                <div class="cap-block-title">可用升级（{{ upgrade.visible.length }}）</div>
                <div
                  v-for="c in upgrade.visible"
                  :key="`${c.kind}:${c.id}`"
                  class="cap-row"
                >
                  <span class="cap-badge">{{ c.kind === "skill" ? "技能" : "插件" }}</span>
                  <div class="cap-main">
                    <div class="cap-name">{{ c.name }}</div>
                    <div class="cap-desc">{{ c.reason }} · {{ c.repo }}</div>
                  </div>
                  <button
                    class="cap-btn primary"
                    :disabled="upgrade.upgradingKey === `${c.kind}:${c.id}`"
                    @click="upgrade.upgrade(c)"
                  >
                    {{ upgrade.upgradingKey === `${c.kind}:${c.id}` ? "升级中…" : "升级" }}
                  </button>
                  <button class="cap-btn" @click="upgrade.ignore(c)">忽略</button>
                </div>
              </div>

              <!-- 常用任务域内的推荐安装（P2） -->
              <div v-if="recommendedSkills.length" class="cap-block">
                <div class="cap-block-title">适合你常用任务的能力</div>
                <div
                  v-for="s in recommendedSkills"
                  :key="`${s.source}:${s.owner}/${s.repo}`"
                  class="cap-row"
                >
                  <span class="cap-badge rank">{{ s.source === "github" ? "GitHub" : "Gitee" }}</span>
                  <div class="cap-main">
                    <div class="cap-name">{{ s.name }}</div>
                    <div class="cap-desc">{{ s.desc || `${s.owner}/${s.repo}` }}</div>
                  </div>
                  <button
                    class="cap-btn primary"
                    :disabled="!!rank.installingKey"
                    @click="installRecommended(s)"
                  >
                    安装
                  </button>
                </div>
              </div>

              <!-- 真实撞到过的能力缺口（P2）：点【去找】才搜索，不做后台泛搜 -->
              <div v-if="gapList.length" class="cap-block">
                <div class="cap-block-title">你最近遇到的能力缺口</div>
                <div v-for="g in gapList" :key="g.entity" class="cap-row">
                  <span class="cap-badge gap">缺口</span>
                  <div class="cap-main">
                    <div class="cap-name">{{ g.entity }}</div>
                    <div class="cap-desc">出现 {{ g.count }} 次 · {{ g.kind || "能力缺失" }}</div>
                  </div>
                  <button
                    class="cap-btn primary"
                    :disabled="gapBusy === g.entity"
                    @click="findGapFor(g.entity)"
                  >
                    {{ gapBusy === g.entity ? "搜索中…" : "去找" }}
                  </button>
                  <button class="cap-btn" @click="profile.dismissGap(g.entity)">不再提示</button>
                </div>
              </div>

              <div
                v-if="!upgrade.checking && !upgrade.visible.length && !recommendedSkills.length && !gapList.length"
                class="cap-empty"
              >
                {{
                  upgrade.scopeLabel
                    ? "当前已装能力都是最新的，暂无可升级项。"
                    : "暂无推荐：先完成几个真实任务，平台会按你的常用任务给出能力升级。"
                }}
              </div>
            </div>

            <!-- Self-Improving 级别二：已安装 Tab 内部子标签（插件/技能 | 组合技能） -->
            <div class="inst-subtabs">
              <button
                class="inst-subtab"
                :class="{ active: instSub === 'plugins' }"
                @click="instSub = 'plugins'"
              >
                插件/技能（{{ pluginStore.plugins.length }}）
              </button>
              <button
                class="inst-subtab"
                :class="{ active: instSub === 'combo' }"
                @click="instSub = 'combo'"
              >
                组合技能（{{ comboSteps.length }} 步可组装）
              </button>
            </div>
            <div v-show="instSub === 'plugins'" class="ext-list">
              <!-- 技能库（Gitee 技能包落点 skills/）：与插件分开管理，避免装完在「已安装」看不到 -->
              <div class="ext-subgroup-title">技能库 · {{ skills.list.length }} 个（skills/）</div>
              <div v-for="s in skills.list" :key="s.name" class="ext-card-item">
                <span class="ext-ico"><LineIcon name="puzzle" :size="16" /></span>
                <div class="ext-card-main">
                  <div class="ext-card-name-row">
                    <span class="ext-card-name" :title="s.title || s.name">{{ s.title || s.name }}</span>
                    <span class="ext-card-type" :title="s.language">{{ s.language }}</span>
                    <span v-if="skills.current === s.name" class="ext-api-badge">当前挂载</span>
                  </div>
                  <div v-if="s.description" class="ext-card-desc">{{ s.description }}</div>
                </div>
                <button
                  v-if="skills.current !== s.name"
                  class="ext-run-btn"
                  :title="'挂载 ' + (s.title || s.name)"
                  @click="mountSkill(s.name)"
                >
                  挂载
                </button>
                <button
                  class="ext-uninstall-btn"
                  :disabled="uninstallingSkill === s.name"
                  :title="'卸载 ' + (s.title || s.name)"
                  @click="uninstallSkillMeta(s.name, s.title)"
                >
                  <span v-if="uninstallingSkill === s.name" class="ext-spinner" />
                  {{ uninstallingSkill === s.name ? "" : "卸载" }}
                </button>
              </div>
              <div class="ext-subgroup-title">插件 · {{ pluginStore.plugins.length }} 个（plugins/）</div>
              <div v-for="p in pluginStore.plugins" :key="p.id" class="ext-card-item">
                <span class="ext-ico">{{ iconOf(p) }}</span>
                <div class="ext-card-main">
                  <div class="ext-card-name-row">
                    <span class="ext-card-name" :title="p.name">{{ p.name }}</span>
                    <span class="ext-card-type" :title="p.type">{{ p.type }}</span>
                    <span
                      v-if="p.type === 'api'"
                      class="ext-api-badge"
                      title="API/MCP 插件：主脑可直连外部服务（callApi），Key 存于 DPAPI 保险箱"
                    >
                      [API]
                    </span>
                    <span
                      v-if="p.interactionType === 'gui'"
                      class="ext-gui-badge"
                      title="GUI 交互插件：无 stdout；扩展中心只负责启动与核验 outputFiles，界面点击/输入由主脑 desktop_* 完成"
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
                暂无插件 · 展开「添加本地技能」输入网址或软件名接入
              </div>
            </div>
            <!-- Self-Improving 级别二 · 组合技能：把主脑最近一次成功步骤打包成 .js 技能 -->
            <div v-show="instSub === 'combo'" class="combo-panel">
              <div class="combo-head">
                <div class="combo-title">技能自组装（Self-Improving 级别二）</div>
                <div class="combo-sub">
                  主脑最近一次「编译失败→工具改码→编译成功」闭环的成功调用步骤，可一键打包成可复用技能。
                </div>
                <!-- Self-Improving 级别四 · 演进①：自动触发开关（默认开，持久化） -->
                <label class="combo-auto">
                  <input type="checkbox" :checked="dev.autoComboSkill" @change="toggleAutoCombo" />
                  <span>成功后自动组装（关闭则只保留下方手动一键）</span>
                </label>
                <!-- Self-Improving 级别四 · 演进④：自进化评估（量化进化收益） -->
                <div class="combo-eval">
                  自进化评估：修复成功率 <b>{{ evo.repairSuccessRate }}%</b>
                  <span class="combo-eval-sub">
                    （{{ evo.stats.wins }}/{{ evo.repairTotal }} 胜 · FixMemory 沉淀 {{ evo.stats.fixWrites }} 条）
                  </span>
                </div>
              </div>
              <div class="combo-steps">
                <div v-if="!comboSteps.length" class="ext-empty">
                  暂无成功工具步骤——请先让主脑跑通一次「编译失败→工具改码→编译成功」闭环，这里会自动记录可组装的步骤。
                </div>
                <div v-for="(st, i) in comboSteps" :key="i" class="combo-step">
                  <span class="combo-step-idx">{{ i + 1 }}</span>
                  <code class="combo-step-name">{{ st.name }}</code>
                  <span class="combo-step-args">{{ JSON.stringify(st.args).slice(0, 90) }}</span>
                </div>
              </div>
              <div class="combo-form">
                <input
                  v-model="comboName"
                  class="combo-input"
                  placeholder="技能名（如：Qt 编译报错修复 SOP）"
                  maxlength="40"
                />
                <input
                  v-model="comboDesc"
                  class="combo-input"
                  placeholder="用途描述（可选）"
                  maxlength="120"
                />
                <button class="combo-btn" :disabled="comboBusy" @click="assembleCombo">
                  {{ comboBusy ? "组装中…" : "⚙ 一键组装为技能" }}
                </button>
              </div>
              <div v-if="comboMsg" :class="['ext-msg', comboMsg.ok ? 'ok' : 'err']">
                {{ comboMsg.text }}
              </div>
            </div>
            <div v-if="listMsg" :class="['ext-msg', listMsg.ok ? 'ok' : 'err']">
              {{ listMsg.text }}
            </div>
            </div>
          </div>

          <!-- ---- Tab · 👥 专家/团队办公室（原「专家团队 + 办公室」合并：看板 + 名册 + 协作室 + 责任派活一页互联互通） ---- -->
          <div v-show="activeTab === 'office'" class="ext-section">
            <div class="expert-root-bar">
              <button
                class="expert-root-btn"
                :disabled="expertRootBusy"
                title="把本地文件夹（如桌面 SKILL 专家库）关联为只读技能根目录：其下每个 SKILL.md 技能包实时进技能库，多文件资料按需加载，绝不写回源目录"
                @click="importExpertRoots"
              >
                <span v-if="expertRootBusy" class="ext-spinner" />
                <span v-else><LineIcon name="download" :size="16" /></span>
                {{ expertRootBusy ? "关联中…" : "关联本地专家技能目录" }}
              </button>
              <span class="expert-root-tip">
                桌面 SKILL 里的详细专家（多文件技能包）关联后即进技能库，@技能 可匹配、主脑可注入；平台内专家人设照旧可召唤。
              </span>
            </div>
            <TeamOfficePanel />

            <!-- 圆桌日志（原独立 Tab，现并入专家页；默认收起，标题常显） -->
            <section class="ext-fold ext-fold-inline" :class="{ open: folds.roundtable }">
              <button
                class="ext-fold-head"
                :aria-expanded="folds.roundtable"
                @click="toggleFold('roundtable')"
              >
                <span class="ext-fold-ico"><LineIcon name="mic" :size="16" /></span>
                <span class="ext-fold-title">圆桌日志 · 多 Agent 辩论回放</span>
                <span class="ext-fold-badge">发言 / 结论 / 分歧 · 关进程不丢</span>
                <span class="ext-fold-spacer" />
                <span class="ext-fold-caret">{{ folds.roundtable ? "▾" : "▸" }}</span>
              </button>
              <div v-show="folds.roundtable" class="ext-fold-body">
                <RoundtableLog embedded />
              </div>
            </section>
          </div>

          <!-- ---- Tab · 🤝 多端协同（平台=总控，本机 AI 工具接成多端） ---- -->
          <div v-show="activeTab === 'multiend'" class="ext-section">
            <MultiEndPanel />
          </div>

          <!-- ---- Tab · ◈ HTML 演示（网页幻灯片，AI 生成 + 内置浏览器放映） ---- -->
          <div v-show="activeTab === 'deck'" class="ext-section">
            <HtmlDeckPanel />
          </div>

          <!-- ---- Tab · 🔥 技能天梯热榜（热榜 + 发现技能 + 已安装 + 添加本地，四区可折叠） ---- -->
          <div v-show="activeTab === 'discover'" class="ext-section ext-section-embed" :style="{ order: 1 }">
            <!-- 折叠区① · 热榜：默认展开，每页 10 个，翻页自动译中文 -->
            <section class="ext-fold ext-fold-flat" :class="{ open: folds.rank }">
              <button
                class="ext-fold-head"
                :aria-expanded="folds.rank"
                @click="toggleFold('rank')"
              >
                <span class="ext-fold-ico"><LineIcon name="zap" :size="16" /></span>
                <span class="ext-fold-title">技能天梯热榜</span>
                <span class="ext-fold-badge">GitHub · Gitee · SkillsMP 按星聚合 · 每页 10</span>
                <span class="ext-fold-spacer" />
                <span class="ext-fold-caret">{{ folds.rank ? "▾" : "▸" }}</span>
              </button>
              <div v-show="folds.rank" class="ext-fold-body ext-fold-body-flush">
                <div class="discover-rank-wrap">
                  <SkillRankPanel />
                </div>
              </div>
            </section>

            <!-- 折叠区② · 发现技能：默认收起，标题保持高辨识度 -->
            <section class="ext-fold ext-fold-flat" :class="{ open: folds.discover }">
              <button
                class="ext-fold-head"
                :aria-expanded="folds.discover"
                @click="toggleFold('discover')"
              >
                <span class="ext-fold-ico"><LineIcon name="search" :size="16" /></span>
                <span class="ext-fold-title">发现技能</span>
                <span class="ext-fold-badge">AI 按意愿搜索 · Gitee / GitHub / DSH 市场</span>
                <span class="ext-fold-spacer" />
                <span class="ext-fold-caret">{{ folds.discover ? "▾" : "▸" }}</span>
              </button>
              <div v-show="folds.discover" class="ext-fold-body ext-fold-body-flush">
                <!-- 精选开源：已落地到平台的三套开源能力（点动作直达对应 Tab / 上游仓库） -->
                <div class="kw-lane">
                  <div class="kw-lane-head">精选开源 · 已接入本平台的能力</div>
                  <ul class="kw-lane-list">
                    <li v-for="s in openSourcePicks" :key="s.id" class="kw-pick">
                      <span class="kw-pick-ico">{{ s.icon }}</span>
                      <div class="kw-pick-main">
                        <h4>
                          {{ s.name }}
                          <span class="kw-pick-tag">{{ s.tag }}</span>
                        </h4>
                        <p>{{ s.desc }}</p>
                      </div>
                      <button
                        v-if="s.tab"
                        class="kw-pick-btn"
                        @click="s.tab && switchTab(s.tab)"
                      >
                        {{ s.action }}
                      </button>
                      <button
                        v-else-if="s.url"
                        class="kw-pick-btn kw-pick-btn-ghost"
                        @click="api.openUrl(s.url)"
                      >
                        {{ s.action }}
                      </button>
                    </li>
                  </ul>
                </div>
                <SkillDiscoverModal embedded />
              </div>
            </section>
          </div>

          <!-- ---- Tab · 📱 手机遥控（简化卡片：真实二维码 + 配对码，扫码/输码远程指挥电脑） ---- -->
          <div v-show="activeTab === 'mobile'" class="ext-section ext-section-embed mm-center">
            <MobileRemotePanel embedded />
          </div>

          <!-- ---- Tab · 🔍 找提示词（prompts.chat 生态王牌） ---- -->
          <div v-show="activeTab === 'prompts'" class="ext-section ext-section-prompts">
            <div class="prompt-search-bar">
              <input
                v-model="promptQuery"
                class="prompt-search-input"
                placeholder="输入关键词，如 code review / landing page"
                @keydown.enter="searchPrompts"
              />
              <button class="prompt-search-btn" :disabled="promptSearching" @click="searchPrompts">
                <LineIcon v-if="!promptSearching" name="search" :size="14" />{{ promptSearching ? "搜索中…" : "搜索" }}
              </button>
            </div>
            <p class="prompt-hint">来自 prompts.chat 提示词库（社区 CC0 可商用）：点卡片一键注入主脑对话；点「存为技能」把全文存进技能库，@技能 可匹配、主脑可注入</p>
            <div v-if="promptError" class="prompt-error">⚠️ {{ promptError }}</div>
            <div v-if="promptSearched && !promptResults.length && !promptSearching" class="prompt-empty">
              没有找到匹配的提示词，换个关键词试试。
            </div>
            <ul class="prompt-list">
              <li v-for="p in promptResults" :key="p.id" class="prompt-item" @click="usePrompt(p)">
                <div class="prompt-item-title">{{ p.title }}</div>
                <div class="prompt-item-meta">
                  @{{ p.author }} · {{ p.type }}<template v-if="p.category"> · {{ p.category }}</template>
                </div>
                <div v-if="p.description" class="prompt-item-desc">{{ p.description }}</div>
                <div v-if="p.tags && p.tags.length" class="prompt-item-tags">
                  <span v-for="t in p.tags" :key="t" class="prompt-tag">{{ t }}</span>
                </div>
                <button
                  class="prompt-save-btn"
                  :disabled="promptSavingId === p.id"
                  title="拉取提示词全文并存为本地技能包（skills/prompt-…），技能库 / @技能 / 主脑全链路可用"
                  @click.stop="savePromptAsSkill(p)"
                >
                  <span v-if="promptSavingId === p.id" class="ext-spinner" />
                  <span v-else><LineIcon name="save" :size="16" /></span>
                  {{ promptSavingId === p.id ? "存技能中…" : "存为技能" }}
                </button>
              </li>
            </ul>
          </div>
        </div>

        <!-- 今日免费额度完整看板（点区块 A 里的额度行打开） -->
        <UsagePanel v-model:open="usageOpen" />
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
/* ===== V8.0 居中大 Modal（Teleport to body）：覆盖中栏，打开时 setOverlay(true) 隐藏网页 ===== */
.ext-mask {
  position: fixed;
  /* 从自绘标题栏（TitleBar 36px）下方开始：遮罩不再盖住 📱 与 - □ ×，
     窗口控制任何时候都可用；同时不再需要「预留 52px 安全区」那套 Overlay 时代的避让 */
  inset: 36px 0 0 0;
  z-index: 9999;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  background: rgba(0, 0, 0, 0.55);
  
}
.ext-modal {
  /* 全屏大弹窗：宽度吃满 1320px（窄屏自适应），高度扣除标题栏(36)与上下呼吸位(32) */
  width: min(1320px, calc(calc(100vw / var(--ui-scale, 1)) - 32px));
  max-width: none;
  height: calc(calc(100vh / var(--ui-scale, 1)) - 68px);
  max-height: calc(calc(100vh / var(--ui-scale, 1)) - 68px);
  /* 网格：头部横跨两列，左列分组导航，右列内容 */
  display: grid;
  grid-template-columns: 216px minmax(0, 1fr);
  grid-template-rows: auto minmax(0, 1fr);
  background: var(--surface-1);
  border: 1px solid var(--line-strong);
  border-radius: var(--r-lg);
  box-shadow: var(--shadow-panel);
  color: var(--t1);
  overflow: hidden;
}
/* ===== 头部 ===== */
.ext-head {
  grid-column: 1 / -1;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 18px;
  border-bottom: 1px solid var(--line);
}
.ext-head-title {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.ext-head-ico { display: inline-flex; flex-shrink: 0; color: var(--accent); }
.ext-head-title h2 { margin: 0; font-size: var(--fs-17); font-weight: 700; color: var(--t1); }
.ext-head-sub {
  font-size: var(--fs-12);
  color: var(--t3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ext-close {
  flex-shrink: 0;
  display: inline-flex; align-items: center; justify-content: center;
  width: 28px; height: 28px;
  border-radius: var(--r-sm);
  border: 1px solid var(--line-strong);
  background: transparent;
  color: var(--t2);
  cursor: pointer;
  transition: color var(--dur), border-color var(--dur);
}
/* 返回按钮：贴在关闭按钮左边，同一套尺寸与 hover 风格 */
.ext-back {
  flex-shrink: 0;
  display: inline-flex; align-items: center; justify-content: center;
  width: 28px; height: 28px;
  margin-left: auto;
  border-radius: var(--r-sm);
  border: 1px solid var(--line-strong);
  background: transparent;
  color: var(--t2);
  cursor: pointer;
  transition: opacity var(--dur), color var(--dur), border-color var(--dur);
}
/* 没有可退回的 Tab 时弱化（仍可点：等同关闭弹层、回到来源界面） */
.ext-back-weak {
  opacity: 0.5;
}
.ext-close:hover,
.ext-back:hover { color: var(--t1); border-color: var(--accent); }
.ext-back-weak:hover {
  opacity: 1;
}
/* ===== 顶部大 Tab 导航 ===== */
/* ===== 左侧分组导航 ===== */
.ext-tabs {
  grid-column: 1;
  grid-row: 2;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 12px 10px;
  border-right: 1px solid var(--line);
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
}
.ext-group {
  margin: 12px 0 4px;
  padding: 0 12px;
  font-size: var(--fs-12);
  color: var(--t3);
}
.ext-group:first-child { margin-top: 0; }
.ext-tab {
  position: relative;
  flex-shrink: 0;
  width: 100%;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 9px 12px;
  border: 1px solid transparent;
  border-radius: var(--r-sm);
  background: transparent;
  color: var(--t2);
  font-size: var(--fs-13);
  font-weight: 600;
  cursor: pointer;
  transition: background var(--dur), color var(--dur);
  white-space: nowrap;
  text-align: left;
}
.ext-tab-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ext-tab:hover { color: var(--t1); background: var(--ink-1); }
.ext-tab.active { color: var(--t1); background: var(--ink-1); box-shadow: inset 2px 0 0 var(--c-glow); }
.ext-tab-ico { display: inline-flex; flex-shrink: 0; color: var(--t3); }
.ext-tab.active .ext-tab-ico { color: var(--accent); }
/* ===== Tab 内容区：可滚动 ===== */
.ext-body {
  grid-column: 2;
  grid-row: 2;
  min-width: 0;
  min-height: 0;
  overflow-y: auto;
  padding-bottom: 10px;
}
/* ===== 区块（iOS 设置式分组；Tab 内独立，不再有区块间分隔） ===== */
.ext-section {
  padding: 14px 16px 8px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
/* 天梯热榜面板：占满 Tab 内容区，无额外内边距（自身已有布局） */
.ext-section-embed {
  /* 内嵌面板（技能发现 / 手机遥控）：撑满 Tab 剩余高度，滚动交给面板自身 */
  height: 100%;
  min-height: 0;
  overflow: auto;
  padding: 0;
}
/* ===== 技能天梯热榜 Tab · 四区折叠（热榜默认展开，其余收起） ===== */
/* 四区同页堆叠：用 flex + order 把锁定的区块顺序排好（热榜 → 已安装 → 添加本地） */
.ext-body-stack {
  display: flex;
  flex-direction: column;
}
.ext-body-stack .ext-section-embed {
  /* 纵向堆叠时按内容撑高、不许被压缩：否则展开变高后会被压扁，溢出内容盖住下面两块 */
  flex: 0 0 auto;
  height: auto;
  overflow: visible;
}
.ext-fold {
  flex: 0 0 auto;
  margin: 10px 14px;
  border: 1px solid var(--line);
  border-radius: 12px;
  background: rgba(17, 24, 39, 0.35);
  overflow: hidden;
}
/* 添加本地 / 已安装原本是 .ext-section：去掉内边距，交给折叠头与折叠体 */
.ext-fold.ext-section {
  padding: 0;
  gap: 0;
}
/* 算力调度页内联折叠：不再叠加外层 section 的左右留白 */
.ext-fold-inline {
  margin: 8px 0 0;
}
.ext-fold-head {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 10px 14px;
  border: 0;
  border-bottom: 1px solid transparent;
  background: linear-gradient(90deg, color-mix(in srgb, var(--accent) 16%, transparent), color-mix(in srgb, var(--accent) 8%, transparent));
  color: var(--t1);
  text-align: left;
  cursor: pointer;
  transition: background 0.15s;
}
.ext-fold-head:hover {
  background: linear-gradient(90deg, color-mix(in srgb, var(--accent) 26%, transparent), color-mix(in srgb, var(--accent) 14%, transparent));
}
.ext-fold.open > .ext-fold-head {
  border-bottom-color: var(--line);
}
.ext-fold-ico {
  font-size: 16px;
  line-height: 1;
}
.ext-fold-title {
  font-size: var(--fs-13);
  font-weight: 800;
  letter-spacing: 0.4px;
}
.ext-fold-badge {
  font-size: var(--fs-12);
  font-weight: 600;
  padding: 1px 8px;
  border-radius: 999px;
  color: var(--accent);
  background: color-mix(in srgb, var(--accent) 15%, transparent);
  border: 1px solid color-mix(in srgb, var(--accent) 35%, transparent);
}
.ext-fold-spacer {
  flex: 1;
}
.ext-fold-caret {
  /* 折叠箭头由 12px 放大一倍到 24px；line-height 归一，避免把标题行撑高 */
  font-size: 24px;
  line-height: 1;
  color: var(--t2);
}
.ext-fold-body {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px 16px;
}
/* 热榜 / 发现技能：面板自身已有内边距与布局，折叠体不再加 padding */
.ext-fold-body-flush {
  padding: 0;
  gap: 0;
}
/* 已安装内部分组标题（技能库 / 插件库） */
.ext-subgroup-title {
  margin: 6px 0 2px;
  font-size: var(--fs-12);
  font-weight: 700;
  letter-spacing: 0.4px;
  color: var(--t2);
}

/* 手机遥控：卡片水平居中（纵向靠顶），避免贴左边 */
.mm-center {
  display: flex;
  flex-direction: column;
  align-items: center;
}
/* ===== 发现 Tab · 天梯热榜置顶区（原独立 Tab 内嵌，保留原内边距） ===== */
.discover-rank-wrap {
  flex: 0 0 auto;
  padding: 8px 16px 0;
}
/* ===== 发现 Tab · 精选开源三卡（不占满高度，滚动交给下方内嵌面板） ===== */
.kw-lane {
  flex: 0 0 auto;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 16px 6px;
}
.kw-lane-head {
  font-size: 12px;
  color: var(--t2);
}
.kw-lane-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px;
}
.kw-pick {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  background: var(--surface-1);
  border: 1px solid var(--line-strong);
  border-radius: 10px;
}
.kw-pick-ico {
  font-size: 16px;
  line-height: 1;
}
.kw-pick-main h4 {
  margin: 0 0 4px;
  font-size: 13px;
  font-weight: 600;
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.kw-pick-tag {
  font-size: var(--fs-12);
  font-weight: 400;
  padding: 1px 6px;
  border-radius: 999px;
  background: rgba(59, 130, 246, 0.16);
  color: var(--accent);
}
.kw-pick-main p {
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--t2);
}
.kw-pick-btn {
  margin-top: auto;
  align-self: flex-start;
  padding: 5px 10px;
  font-size: 12px;
  border-radius: 8px;
  border: 1px solid var(--accent);
  background: rgba(59, 130, 246, 0.16);
  color: var(--accent);
  cursor: pointer;
}
.kw-pick-btn:hover {
  background: rgba(59, 130, 246, 0.28);
}
.kw-pick-btn-ghost {
  border-color: var(--t3);
  background: var(--surface-1);
  color: var(--t2);
}
.kw-pick-btn-ghost:hover {
  background: var(--surface-1);
}
@media (max-width: 1100px) {
  .kw-lane-list {
    grid-template-columns: 1fr;
  }
}
/* ===== V8.0 生态王牌 · 找提示词（prompts.chat）面板 ===== */
.ext-section-prompts {
  padding: 10px 16px 14px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
/* 福利活动、端点与模型源统一收在算力页。 */
.ext-welfare-block {
  margin-top: 14px;
  padding-top: 12px;
  border-top: 1px solid var(--line);
}
/* 我的模型源：进阶配置，默认收起 */
.ext-sources {
  margin-bottom: 14px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--surface-1);
  padding: 0 12px 12px;
}
.ext-sources-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 11px 2px;
  cursor: pointer;
  list-style: none;
  font-size: 13px;
  font-weight: 600;
  color: var(--t1);
}
.ext-sources-head::-webkit-details-marker { display: none; }
.ext-sources-head::before {
  content: "▸";
  color: var(--t2);
  margin-right: 6px;
  transition: transform 0.15s;
}
.ext-sources[open] .ext-sources-head::before { transform: rotate(90deg); }
.ext-sources-head > span:first-child { flex: 1; }
.ext-sources-tag {
  flex-shrink: 0;
  font-size: var(--fs-12);
  font-weight: 400;
  color: var(--t2);
  border: 1px solid var(--line);
  border-radius: 999px;
  padding: 1px 8px;
}
.ext-sources-note {
  margin: 0 0 10px;
  font-size: var(--fs-12);
  line-height: 1.7;
  color: var(--t2);
}
.ext-sources-note strong { color: var(--t1); }
.prompt-search-bar {
  display: flex;
  gap: 8px;
}
.prompt-search-input {
  flex: 1;
  min-width: 0;
  padding: 8px 12px;
  border: 1px solid color-mix(in srgb, var(--accent) 30%, transparent);
  border-radius: 8px;
  background: rgba(0, 0, 0, 0.22);
  color: var(--text-main, var(--t1));
  font-size: 13px;
  outline: none;
}
.prompt-search-input:focus {
  border-color: var(--accent);
  box-shadow: none;
}
.prompt-search-btn {
  flex-shrink: 0;
  padding: 8px 14px;
  border: 1px solid color-mix(in srgb, var(--accent) 50%, transparent);
  border-radius: 8px;
  background: color-mix(in srgb, var(--accent) 16%, transparent);
  color: var(--accent);
  font-size: 13px;
  cursor: pointer;
  transition: background 0.18s, border-color 0.18s;
}
.prompt-search-btn:hover:not(:disabled) {
  background: color-mix(in srgb, var(--accent) 32%, transparent);
  border-color: var(--accent);
}
.prompt-search-btn:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}
.prompt-hint {
  font-size: var(--fs-12);
  color: var(--text-muted, var(--t2));
  margin: 0;
}
.prompt-error {
  font-size: var(--fs-13);
  color: var(--c-alert);
}
.prompt-empty {
  font-size: var(--fs-13);
  color: var(--text-muted, var(--t2));
  padding: 12px 0;
  text-align: center;
}
.prompt-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: 320px;
  overflow-y: auto;
}
.prompt-item {
  position: relative;
  padding: 8px 10px 34px;
  border: 1px solid rgba(255, 255, 255, 0.08);
  border-radius: 8px;
  background: rgba(255, 255, 255, 0.03);
  cursor: pointer;
  transition: background 0.15s, border-color 0.15s;
}
.prompt-item:hover {
  background: color-mix(in srgb, var(--accent) 10%, transparent);
  border-color: color-mix(in srgb, var(--accent) 35%, transparent);
}
/* 💾 存为技能：卡片右下角常驻按钮（点卡片本体仍是注入主脑，两条路互不干扰） */
.prompt-save-btn {
  position: absolute;
  right: 8px;
  bottom: 6px;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 10px;
  border: 1px solid color-mix(in srgb, var(--accent) 45%, transparent);
  border-radius: 999px;
  background: color-mix(in srgb, var(--accent) 12%, transparent);
  color: var(--accent);
  font-size: var(--fs-12);
  font-weight: 700;
  cursor: pointer;
  transition: background 0.15s, border-color 0.15s;
}
.prompt-save-btn:hover:not(:disabled) {
  background: color-mix(in srgb, var(--accent) 24%, transparent);
  border-color: var(--accent);
}
.prompt-save-btn:disabled { opacity: 0.6; cursor: wait; }
/* 📥 关联本地专家技能目录：专家团队页顶部工具条 */
.expert-root-bar {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  margin-bottom: 10px;
}
.expert-root-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 7px 14px;
  border: 1px solid color-mix(in srgb, var(--accent) 45%, transparent);
  border-radius: 999px;
  background: color-mix(in srgb, var(--accent) 12%, transparent);
  color: var(--accent);
  font-size: var(--fs-13);
  font-weight: 700;
  cursor: pointer;
  transition: background 0.15s, border-color 0.15s;
}
.expert-root-btn:hover:not(:disabled) {
  background: color-mix(in srgb, var(--accent) 24%, transparent);
  border-color: var(--accent);
}
.expert-root-btn:disabled { opacity: 0.6; cursor: wait; }
.expert-root-tip { font-size: var(--fs-12); color: var(--t2); line-height: 1.5; flex: 1; min-width: 200px; }
.prompt-item-title {
  font-size: 13px;
  font-weight: 700;
  color: var(--text-main, var(--t1));
}
.prompt-item-meta {
  font-size: var(--fs-12);
  color: var(--text-muted, var(--t2));
  margin-top: 2px;
}
.prompt-item-desc {
  font-size: 12px;
  color: var(--text-main, var(--t1));
  margin-top: 4px;
  line-height: 1.5;
}
.prompt-item-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  margin-top: 4px;
}
.prompt-tag {
  font-size: var(--fs-12);
  padding: 1px 7px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--accent) 12%, transparent);
  color: var(--accent);
}
.ext-section-title {
  font-size: var(--fs-12);
  font-weight: 700;
  letter-spacing: 0.5px;
  color: var(--t2);
  text-transform: uppercase;
}
/* ===== Self-Improving 级别二 · 已安装 Tab 子标签 + 组合技能面板 ===== */
.inst-subtabs {
  display: flex;
  gap: 6px;
  margin-bottom: 12px;
}
.inst-subtab {
  padding: 5px 14px;
  border-radius: 999px;
  border: 1px solid rgba(255, 255, 255, 0.12);
  background: rgba(255, 255, 255, 0.04);
  color: var(--t2);
  font-size: 12px;
  cursor: pointer;
  transition: all 0.15s;
}
.inst-subtab:hover {
  background: rgba(255, 255, 255, 0.08);
}
.inst-subtab.active {
  background: var(--c-gold);
  color: var(--surface-1);
  border-color: transparent;
  font-weight: 600;
}
.combo-panel {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.combo-head {
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.combo-title {
  font-size: 13px;
  font-weight: 700;
  color: var(--t1);
}
.combo-sub {
  font-size: var(--fs-12);
  color: var(--t2);
  line-height: 1.5;
}
.combo-auto {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 4px;
  font-size: var(--fs-12);
  color: var(--t2);
  cursor: pointer;
  user-select: none;
}
.combo-auto input {
  accent-color: var(--accent);
  cursor: pointer;
}
.combo-eval {
  margin-top: 4px;
  font-size: var(--fs-12);
  color: var(--t2);
}
.combo-eval b {
  color: var(--c-ok);
}
.combo-eval-sub {
  color: var(--t2);
}
.combo-steps {
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-height: 210px;
  overflow-y: auto;
  padding: 8px;
  border-radius: 8px;
  background: rgba(0, 0, 0, 0.22);
}
.combo-step {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: var(--fs-12);
  padding: 3px 4px;
  border-radius: 5px;
}
.combo-step:nth-child(odd) {
  background: rgba(255, 255, 255, 0.03);
}
.combo-step-idx {
  min-width: 18px;
  height: 18px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 50%;
  background: rgba(245, 185, 66, 0.16);
  color: var(--c-gold);
  font-size: var(--fs-12);
  font-weight: 700;
}
.combo-step-name {
  font-family: ui-monospace, Consolas, monospace;
  color: var(--accent);
  font-size: var(--fs-12);
}
.combo-step-args {
  color: var(--t3);
  font-size: var(--fs-12);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.combo-form {
  display: flex;
  gap: 6px;
}
.combo-input {
  flex: 1;
  min-width: 0;
  padding: 7px 10px;
  border-radius: 7px;
  border: 1px solid rgba(255, 255, 255, 0.12);
  background: rgba(255, 255, 255, 0.05);
  color: var(--t1);
  font-size: 12px;
}
.combo-input::placeholder {
  color: var(--t3);
}
.combo-btn {
  padding: 7px 14px;
  border-radius: 7px;
  border: none;
  background: var(--c-gold);
  color: var(--surface-1);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
}
.combo-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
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
  border: 1px solid var(--line-strong);
  background: var(--surface-1);
  color: var(--t1);
  font-size: 12px;
  outline: none;
}
.ext-model-select:focus {
  border-color: var(--accent);
}
.ext-model-empty {
  flex: 1;
  font-size: var(--fs-12);
  color: var(--t3);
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
  background: var(--accent);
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
  border: 1px solid var(--line-strong);
  border-radius: 8px;
  background: transparent;
  color: var(--t2);
  font-size: 12px;
  cursor: pointer;
}
.ext-refresh-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
/* 今日额度：极简一行小字 */
.ext-usage-line {
  font-size: var(--fs-12);
  color: var(--t3);
  cursor: pointer;
  padding: 1px 2px;
  font-variant-numeric: tabular-nums;
}
.ext-usage-line:hover {
  color: var(--t2);
}
.ext-usage-line.warn {
  color: var(--c-gold);
}
.ext-usage-line.over {
  color: var(--c-alert);
}
/* 🧪 免费池自检（仅开发构建渲染；正式包不出现） */
.ext-pool-test {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 6px;
}
.ext-pool-test-btn {
  padding: 4px 10px;
  border-radius: 8px;
  border: 1px dashed color-mix(in srgb, var(--accent) 60%, transparent);
  background: color-mix(in srgb, var(--accent) 8%, transparent);
  color: var(--accent);
  font-size: var(--fs-12);
  cursor: pointer;
}
.ext-pool-test-btn:hover:not(:disabled) {
  background: color-mix(in srgb, var(--accent) 18%, transparent);
}
.ext-pool-test-btn:disabled {
  opacity: 0.6;
  cursor: default;
}
.ext-pool-test-msg {
  font-size: var(--fs-12);
  color: var(--c-alert);
  line-height: 1.4;
}
.ext-pool-test-msg.ok {
  color: var(--c-ok);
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
  border: 1px solid var(--line-strong);
  background: var(--surface-1);
  color: var(--t1);
  font-size: var(--fs-12);
  outline: none;
}
.ext-tool-input::placeholder {
  color: var(--t3);
  font-size: var(--fs-12);
}
.ext-tool-input:focus {
  border-color: var(--accent);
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
  background: var(--accent);
  color: #fff;
  font-size: var(--fs-12);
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
  font-size: var(--fs-12);
  font-weight: 600;
  padding: 2px 7px;
  border-radius: 999px;
  color: var(--t3);
  background: rgba(107, 114, 128, 0.1);
  border: 1px solid rgba(107, 114, 128, 0.28);
  transition: all 0.15s;
}
.ext-mode-chip.on {
  color: var(--accent);
  background: color-mix(in srgb, var(--accent) 20%, transparent);
  border-color: color-mix(in srgb, var(--accent) 60%, transparent);
}
.ext-mode-tip {
  font-size: var(--fs-12);
  color: var(--t3);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ext-tool-hint {
  font-size: var(--fs-12);
  color: var(--t3);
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
  background: color-mix(in srgb, var(--accent) 7%, transparent);
  border: 1px solid color-mix(in srgb, var(--accent) 28%, transparent);
}
.ext-flow-head {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.ext-flow-title {
  flex-shrink: 0;
  font-size: var(--fs-12);
  font-weight: 700;
  color: var(--accent);
}
.ext-flow-state {
  flex: 1;
  min-width: 0;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: var(--fs-12);
  color: var(--t2);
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
  color: var(--t3);
  font-size: 14px;
  cursor: pointer;
}
.ext-flow-close:hover {
  color: var(--t1);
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
  font-size: var(--fs-12);
  color: var(--t3);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ext-flow-step.doing {
  color: var(--accent);
  animation: ext-flow-pulse 1.2s ease-in-out infinite;
}
.ext-flow-step.done {
  color: var(--c-ok);
}
.ext-flow-step.fail {
  color: var(--c-alert);
}
.ext-flow-dot {
  font-size: var(--fs-12);
  flex-shrink: 0;
}
@keyframes ext-flow-pulse {
  50% {
    opacity: 0.45;
  }
}
.ext-flow-more {
  font-size: var(--fs-12);
  color: var(--c-gold);
  line-height: 1.4;
}
.ext-spinner.dark {
  border-color: rgba(196, 181, 253, 0.3);
  border-top-color: var(--accent);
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
  background: var(--surface-1);
  border: 1px solid var(--line-strong);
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
  font-size: var(--fs-13);
  font-weight: 600;
  color: var(--t1);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* 类型小标签（LINTER / SKILL / TOOLCHAIN / PROVIDER）：小号贴名字旁边 */
.ext-card-type {
  flex-shrink: 0;
  font-size: var(--fs-12);
  font-weight: 600;
  letter-spacing: 0.4px;
  text-transform: uppercase;
  color: var(--t2);
  padding: 1px 5px;
  border-radius: 999px;
  background: rgba(107, 114, 128, 0.16);
  border: 1px solid rgba(107, 114, 128, 0.3);
}
.ext-risk {
  flex-shrink: 0;
  padding: 1px 5px;
  border-radius: 999px;
  font-size: var(--fs-12);
  cursor: help;
}
.ext-risk.danger {
  color: var(--c-alert);
  border: 1px solid rgba(255, 77, 79, 0.45);
  background: rgba(255, 77, 79, 0.14);
}
.ext-risk.warn {
  color: var(--c-gold);
  border: 1px solid rgba(255, 179, 64, 0.42);
  background: rgba(255, 179, 64, 0.12);
}
.ext-card-desc {
  font-size: var(--fs-12);
  color: var(--t3);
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
  color: var(--accent);
  font-size: var(--fs-12);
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
  color: var(--t2);
  font-size: var(--fs-12);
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
  color: var(--c-alert);
}
.ext-uninstall-btn:disabled {
  opacity: 0.6;
  cursor: wait;
}
/* ===== 通用 ===== */
.ext-msg {
  font-size: var(--fs-12);
}
/* ---- V8.2 核心 MCP 推荐 ---- */
.ext-mcp-hint {
  font-size: var(--fs-12);
  line-height: 1.7;
  color: var(--t2);
  margin: 6px 0 10px;
}
.ext-mcp-list {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.ext-mcp-card {
  border: 1px solid var(--border-color);
  border-radius: 12px;
  padding: 12px 14px;
  background: var(--bg-elevated);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.ext-mcp-head {
  display: flex;
  align-items: center;
  gap: 10px;
}
.ext-mcp-name {
  font-size: var(--fs-13);
  font-weight: 600;
  color: var(--text-main);
}
.ext-mcp-id {
  font-size: var(--fs-12);
  color: var(--t3);
  font-family: ui-monospace, monospace;
}
.ext-mcp-dep {
  margin-left: auto;
  font-size: var(--fs-12);
  color: var(--c-ok);
  border: 1px solid rgba(74, 222, 128, 0.35);
  border-radius: 999px;
  padding: 1px 8px;
}
.ext-mcp-dep.bad {
  color: var(--c-alert);
  border-color: rgba(248, 113, 113, 0.4);
}
.ext-mcp-desc {
  font-size: 12px;
  line-height: 1.65;
  color: var(--t2);
}
.ext-mcp-cmd code {
  font-size: var(--fs-12);
  color: var(--accent);
  word-break: break-all;
}
.ext-mcp-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}
.ext-mcp-link {
  background: none;
  border: none;
  color: var(--t2);
  font-size: var(--fs-12);
  cursor: pointer;
  text-decoration: underline;
}
.ext-mcp-query {
  font-size: 12px;
  padding: 6px 10px;
  border-radius: 8px;
  border: 1px solid var(--border-color);
  background: var(--bg-base);
  color: var(--text-main);
}
.ext-mcp-gh-bar {
  display: flex;
  gap: 8px;
  margin: 8px 0;
}
.ext-mcp-gh-bar input {
  flex: 1;
  min-width: 0;
  font-size: 12px;
  padding: 7px 10px;
  border-radius: 8px;
  border: 1px solid var(--border-color);
  background: var(--bg-base);
  color: var(--text-main);
  outline: none;
}
.ext-mcp-gh-bar input:focus {
  border-color: var(--accent-color, var(--accent));
}
.ext-mcp-gh-list {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(320px, 1fr));
  gap: 10px;
}
.ext-mcp-gh-stars {
  font-size: var(--fs-12);
  color: var(--c-gold);
  margin-left: auto;
}
.ext-mcp-out {
  /* 260px 时只能看到 init/index 的日志头，status/context 结果全被裁在视线外；
     配合 analyzeWithMcp 的自动滚到底，放大到 380px 让整段输出可读。 */
  max-height: 380px;
  overflow: auto;
  font-size: var(--fs-12);
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
  background: var(--bg-base);
  border: 1px solid var(--border-color);
  border-radius: 8px;
  padding: 8px 10px;
  color: var(--t2);
}
.ext-mcp-tip {
  font-size: var(--fs-12);
  line-height: 1.6;
  color: var(--t2);
  margin: 4px 0 2px;
}
.ext-msg.ok {
  color: var(--c-ok);
}
.ext-msg.err {
  color: var(--c-alert);
}
.ext-empty {
  font-size: var(--fs-12);
  color: var(--t3);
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
  color: var(--t2);
  background: transparent;
  border: none;
  cursor: pointer;
  text-align: left;
}
.ext-gui-toggle:hover {
  color: var(--t1);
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
  font-size: var(--fs-12);
  color: var(--t2);
  border-radius: 8px;
  border: 1px solid rgba(107, 114, 128, 0.3);
  cursor: pointer;
}
.ext-gui-radio.on {
  color: var(--t1);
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
  font-size: var(--fs-12);
  font-weight: 700;
  letter-spacing: 0.4px;
  color: var(--accent);
  padding: 1px 5px;
  border-radius: 999px;
  background: rgba(79, 140, 255, 0.14);
  border: 1px solid rgba(79, 140, 255, 0.45);
}
/* V8.0 Agent Reach · API/MCP 插件徽标（插件卡片名字旁，青色系区分本地 EXE/网页） */
.ext-api-badge {
  flex-shrink: 0;
  font-size: var(--fs-12);
  font-weight: 700;
  letter-spacing: 0.4px;
  color: var(--accent);
  padding: 1px 5px;
  border-radius: 999px;
  background: rgba(16, 185, 129, 0.14);
  border: 1px solid rgba(16, 185, 129, 0.45);
}
/* API/MCP 表单安全提示条 */
.ext-gui-tip {
  margin-top: 8px;
  font-size: var(--fs-12);
  line-height: 1.5;
  color: var(--t2);
  padding: 7px 9px;
  border-radius: 8px;
  background: rgba(16, 185, 129, 0.07);
  border: 1px solid rgba(16, 185, 129, 0.25);
}
.ext-gui-tip code {
  color: var(--accent);
  background: rgba(16, 185, 129, 0.12);
  padding: 0 3px;
  border-radius: 4px;
}
/* ===== Tab · 发现新技能（入口卡片） ===== */
.ext-discover-hero {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 14px;
  border-radius: 12px;
  background: rgba(99, 102, 241, 0.08);
  border: 1px solid rgba(99, 102, 241, 0.3);
}
.ext-discover-ico {
  flex-shrink: 0;
  font-size: 26px;
}
.ext-discover-main {
  flex: 1;
  min-width: 0;
}
.ext-discover-main h4 {
  margin: 0 0 4px;
  font-size: 13px;
  font-weight: 700;
  color: var(--t1);
}
.ext-discover-main p {
  margin: 0;
  font-size: var(--fs-12);
  line-height: 1.5;
  color: var(--t2);
}
.ext-discover-btn {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 9px 14px;
  border: none;
  border-radius: 8px;
  background: var(--accent);
  color: #fff;
  font-size: 12px;
  font-weight: 650;
  cursor: pointer;
  white-space: nowrap;
  transition: filter 0.15s, transform 0.1s;
}
.ext-discover-btn:hover:not(:disabled) {
  filter: brightness(1.1);
  transform: translateY(-1px);
}
.ext-discover-tip {
  font-size: var(--fs-12);
  line-height: 1.6;
  color: var(--t3);
  padding: 0 2px;
}
@media (max-width: 560px) {
  .ext-discover-hero {
    flex-direction: column;
    align-items: flex-start;
  }
}

/* ===== 能力升级中心（常用任务 → 升级 / 推荐） ===== */
.cap-panel {
  border: 1px solid rgba(56, 189, 248, 0.28);
  background: linear-gradient(180deg, rgba(14, 165, 233, 0.1), rgba(14, 165, 233, 0.03));
  border-radius: 12px;
  padding: 12px 14px;
  margin-bottom: 12px;
}
.cap-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 8px;
}
.cap-title {
  font-size: 13px;
  font-weight: 700;
  color: var(--accent);
}
.cap-sub {
  margin-top: 3px;
  font-size: var(--fs-12);
  line-height: 1.5;
  color: var(--t2);
}
.cap-refresh {
  flex: 0 0 auto;
  border: 1px solid rgba(56, 189, 248, 0.45);
  background: rgba(56, 189, 248, 0.14);
  color: var(--accent);
  border-radius: 8px;
  padding: 5px 10px;
  font-size: var(--fs-12);
  cursor: pointer;
}
.cap-refresh:disabled {
  opacity: 0.6;
  cursor: default;
}
.cap-block {
  margin-top: 8px;
  border-top: 1px dashed rgba(148, 163, 184, 0.22);
  padding-top: 8px;
}
.cap-block-title {
  font-size: var(--fs-12);
  font-weight: 600;
  color: var(--t2);
  margin-bottom: 6px;
}
.cap-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 8px;
  border-radius: 8px;
  background: rgba(15, 23, 42, 0.42);
  margin-bottom: 6px;
}
.cap-main {
  flex: 1 1 auto;
  min-width: 0;
}
.cap-name {
  font-size: var(--fs-13);
  color: var(--t1);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cap-desc {
  margin-top: 2px;
  font-size: var(--fs-12);
  color: var(--t2);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cap-badge {
  flex: 0 0 auto;
  font-size: var(--fs-12);
  padding: 2px 6px;
  border-radius: 999px;
  background: rgba(56, 189, 248, 0.16);
  color: var(--accent);
}
.cap-badge.rank {
  background: rgba(250, 204, 21, 0.14);
  color: var(--c-gold);
}
.cap-badge.gap {
  background: rgba(248, 113, 113, 0.14);
  color: var(--c-alert);
}
.cap-btn {
  flex: 0 0 auto;
  border: 1px solid rgba(148, 163, 184, 0.35);
  background: rgba(30, 41, 59, 0.7);
  color: var(--t2);
  border-radius: 7px;
  padding: 4px 9px;
  font-size: var(--fs-12);
  cursor: pointer;
}
.cap-btn.primary {
  border-color: rgba(34, 197, 94, 0.5);
  background: rgba(34, 197, 94, 0.16);
  color: var(--c-ok);
}
.cap-btn:disabled {
  opacity: 0.55;
  cursor: default;
}
.cap-empty {
  font-size: var(--fs-12);
  color: var(--t2);
  line-height: 1.6;
  padding: 2px 0;
}

/* ===== 工具调度台（第一个页签）：九宫格入口 ===== */
.tc-root { display: flex; flex-direction: column; gap: 14px; }
.tc-head { text-align: center; padding: 6px 0 2px; }
.tc-title { margin: 0; font-size: 22px; font-weight: 700; color: var(--t1); letter-spacing: 0.5px; }
.tc-sub { margin: 6px 0 0; font-size: var(--fs-12); color: var(--t2); }
.tc-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; }
.tc-card {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  min-height: 92px;
  padding: 14px 10px;
  border: 1px solid var(--line);
  border-radius: 12px;
  background: var(--ink-1);
  color: var(--t1);
  font-family: inherit;
  font-size: var(--fs-12);
  cursor: pointer;
  transition: transform 0.14s, border-color 0.14s, background 0.14s;
}
.tc-card:hover {
  transform: translateY(-2px);
  border-color: color-mix(in srgb, var(--accent) 55%, transparent);
  background: color-mix(in srgb, var(--accent) 10%, var(--ink-1));
}
.tc-ico { display: inline-flex; color: var(--accent); }
.tc-label { font-size: 13px; font-weight: 600; }
.tc-divider { height: 1px; margin: 4px 0; background: var(--line); }
.tc-card-wide { width: 100%; }
@media (max-width: 560px) {
  .tc-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
</style>

/* ===== 窄屏：左侧导航回到顶部横排（分组标题隐藏） ===== */
@media (max-width: 860px) {
  .ext-modal { grid-template-columns: 1fr; grid-template-rows: auto auto minmax(0, 1fr); }
  .ext-tabs {
    grid-row: 2; flex-direction: row; flex-wrap: wrap; overflow-x: auto; overflow-y: hidden;
    border-right: none; border-bottom: 1px solid var(--line);
  }
  .ext-group { display: none; }
  .ext-tab { width: auto; }
  .ext-body { grid-column: 1; grid-row: 3; }
}
