<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import { RouterLink, useRoute, useRouter } from "vue-router";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import { useToolchainStore } from "../stores/toolchain";
import { useSkillsStore } from "../stores/skills";
import { useRequirementStore } from "../stores/requirement";
import { useEnvsStore } from "../stores/envs";
import { useLayoutStore } from "../stores/layout";
import { useLogStore } from "../stores/log";
import { useThemeStore, ACCENT_PRESETS } from "../stores/theme";
import { useWebchatStore } from "../stores/webchat";
import { useToastStore } from "../stores/toast";
import { useBootstrapStore } from "../stores/bootstrap";
import { useProjectStore } from "../stores/project";
import { useMemoryStore } from "../stores/memory";
import { useAgentNameStore } from "../stores/agentName";
import { useFederationStore } from "../stores/federation";
import { useEvoMetricsStore } from "../stores/evoMetrics";
import { useEvalRunnerStore } from "../stores/evalRunner";
import { EVAL_TASKS } from "../utils/evalTaskset";
import { makeDevRunTask } from "../utils/evalRunTask";
import {
  intentCaseSetHash,
  intentReportLine,
  runIntentTaskset,
  type IntentTasksetReport,
} from "../utils/intentTaskset";
import { triggerEvoNow, evoCooldownRemaining, evoUserTurnProgress } from "../stores/evoIntrospect";
import { api, errMsg, type StorageUsage, type ExtEnvInfo, type BrainConfig, type PublishConfig } from "../api/invoke";
import { onPackageLog, type PackageLog } from "../api/events";
import ToolchainCard from "../components/ToolchainCard.vue";
import EnvHealthPanel from "../components/EnvHealthPanel.vue";
import BrainCard from "../components/BrainCard.vue";
import L6KernelCard from "../components/L6KernelCard.vue";
import ApiManualConfig from "../components/ApiManualConfig.vue";
import GatewaySourcesPanel from "../components/GatewaySourcesPanel.vue";
import ModelLeaderboard from "../components/ModelLeaderboard.vue";
import FeatureGuide from "../components/common/FeatureGuide.vue";
import SystemMatrix from "../components/SystemMatrix.vue";

const toolchain = useToolchainStore();
const skills = useSkillsStore();
const requirement = useRequirementStore();
const envs = useEnvsStore();
const layout = useLayoutStore();
const log = useLogStore();
const theme = useThemeStore();
const webchat = useWebchatStore();
const toast = useToastStore();

/** 界面字号选项（D7：设置页必须有可调字号控件）
 *  只保留 小 / 标准 / 大 三档：140% 会把整页顶出视口，已去掉。
 *  下限抬到 105%：100% 档设置页高度吃满视口，头部按钮会被顶出屏幕（点不到、关不掉）。 */
const FONT_SCALES: { label: string; hint: string; value: number }[] = [
  { label: "小", hint: "105%", value: 1.05 },
  { label: "标准", hint: "110%", value: 1.1 },
  { label: "大", hint: "125%", value: 1.25 },
];
const route = useRoute();
const router = useRouter();

/**
 * Esc 返回工作台。
 * 焦点在输入框/下拉时只失焦、不退出，避免调参数时误触把页面关了。
 */
function onSettingsKeydown(e: KeyboardEvent) {
  if (e.key !== "Escape") return;
  const el = e.target as HTMLElement | null;
  const tag = (el?.tagName || "").toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || el?.isContentEditable) {
    el?.blur();
    return;
  }
  void router.push("/");
}
/** 调度台齿轮直达：展开「我的模型源」并把目标渠道 id 传给面板高亮。 */
const gatewaySourcesOpen = ref(route.query.panel === "gateway-sources");
const gatewaySourcesDetails = ref<HTMLElement | null>(null);
const gatewayFocusChannel = computed(() =>
  typeof route.query.channel === "string" ? route.query.channel : "",
);
const memory = useMemoryStore();
const agentName = useAgentNameStore();
const evoMetrics = useEvoMetricsStore();
/** 智能体名称输入缓冲（未保存前不写 store，避免打字就刷新 UI） */
const agentNameDraft = ref(agentName.label);
function saveAgentName() {
  const clean = agentNameDraft.value.trim();
  if (!clean || clean === "WebToExeLhm") {
    agentName.reset();
    agentNameDraft.value = "WebToExeLhm";
  } else {
    agentName.set(clean);
  }
  toast.push("智能体名称已保存，重启控制台即时生效");
}
const skillMsg = ref("");
const skillBusy = ref("");

// ---------- 第二战 dsh-mnemon：记忆库面板 ----------
/** 记忆操作忙（删除/清空/编辑中），防连点 */
const memBusy = ref("");
/** 记忆操作提示 */
const memMsg = ref("");
/** 正在编辑的偏好 key（空 = 未编辑） */
const editPrefKey = ref("");
/** 编辑输入值 */
const editPrefVal = ref("");

// ---------- @Evo 自省面板 ----------
const evoBusy = ref(false);
const evoMsg = ref("");
/** 白名单 key 前缀（与 evoIntrospect.ts 对齐） */
const EVO_KEY_PREFIX = ["stack.", "lang.", "ui.", "tool.", "path.", "workflow.", "style.", "project.", "evo."];
/** 从 prefs 里过滤出 @Evo 学会的偏好（白名单前缀 + 非项目前缀） */
const evoLearnedPrefs = computed(() =>
  memory.prefs
    .filter((p) => EVO_KEY_PREFIX.some((pf) => p.key.startsWith(pf)) && !p.key.startsWith("proj."))
    .sort((a, b) => b.ts - a.ts),
);
/** 手动触发 @Evo 自省 */
async function runEvoNow() {
  if (evoBusy.value) return;
  evoBusy.value = true;
  evoMsg.value = "🧠 正在观察最近对话 + 操作日志，提炼偏好…";
  try {
    const written = await triggerEvoNow();
    if (written > 0) {
      evoMsg.value = `✅ @Evo 学会了 ${written} 条新偏好`;
    } else {
      evoMsg.value = "🤔 @Evo 观察完毕，这次没提炼出稳定偏好（正常现象）";
    }
  } catch (e) {
    evoMsg.value = `❌ 自省失败：${e instanceof Error ? e.message : String(e)}`;
  } finally {
    evoBusy.value = false;
  }
}
/** 剩余冷却时间（秒），-1 表示可立即触发 */
function evoCooldownSec(): number {
  const r = evoCooldownRemaining();
  return r < 0 ? -1 : Math.ceil(r / 1000);
}
/** 用户输入进度（x / 5 轮触发一次） */
function evoTurnProgress(): string {
  const p = evoUserTurnProgress();
  return `${p.current}/${p.target}`;
}

/** 时间戳 → 短日期（记忆行展示） */
function fmtTs(ts: number): string {
  if (!ts) return "";
  try {
    const d = new Date(ts * 1000);
    return `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  } catch {
    return "";
  }
}

/** 删除一条偏好 */
async function onRemovePref(key: string) {
  if (memBusy.value) return;
  memBusy.value = `pref:${key}`;
  const err = await memory.removePref(key);
  memBusy.value = "";
  memMsg.value = err ? `删除失败：${err}` : `✅ 已删除偏好 ${key}`;
}

/** 删除一条踩坑 */
async function onRemoveFix(error: string) {
  if (memBusy.value) return;
  memBusy.value = `fix:${error}`;
  const err = await memory.removeFix(error);
  memBusy.value = "";
  memMsg.value = err ? `删除失败：${err}` : "✅ 已删除踩坑记录";
}

/** 删除一条环境经验 */
async function onRemoveEnv(lib: string) {
  if (memBusy.value) return;
  memBusy.value = `env:${lib}`;
  const err = await memory.removeEnv(lib);
  memBusy.value = "";
  memMsg.value = err ? `删除失败：${err}` : `✅ 已删除环境经验 ${lib}`;
}

/** 开始编辑偏好 */
function startEditPref(key: string, value: string) {
  editPrefKey.value = key;
  editPrefVal.value = value;
  memMsg.value = "";
}

/** 保存偏好编辑 */
async function saveEditPref() {
  if (!editPrefKey.value) return;
  const err = await memory.updatePref(editPrefKey.value, editPrefVal.value);
  editPrefKey.value = "";
  memMsg.value = err ? `保存失败：${err}` : "✅ 已更新偏好";
}

/** 一键清空（单库 / 全部） */
async function onClearMem(kind: "env" | "prefs" | "fixes" | "all") {
  if (memBusy.value) return;
  const label = kind === "all" ? "全部记忆" : kind === "prefs" ? "偏好库" : kind === "fixes" ? "踩坑库" : "环境库";
  if (!confirm(`确定清空${label}？此操作不可撤销。`)) return;
  memBusy.value = `clear:${kind}`;
  const err = await memory.clearAll(kind);
  memBusy.value = "";
  memMsg.value = err ? `清空失败：${err}` : `✅ 已清空${label}`;
}
/** 软件功能引导弹窗（头部按钮打开） */
const guideOpen = ref(false);
/** 数据大屏（System Matrix）弹窗：由顶部赛博朋克流光按钮唤起 */
const showMatrix = ref(false);

// ---------- 极客保险箱：所有人可见，6 连击解锁，状态永久记忆 ----------
// v3：保险箱范围调整（锁定时下方全部高级设置隐藏，解锁后一次性展开），旧版解锁状态不再沿用
const VAULT_KEY = "webtoexe.vault.unlocked.v2";
/** 连击间隔超过 3 秒即清零，防止瞎点误触 */
const VAULT_TIMEOUT_MS = 3000;
/** 第 1~5 次双击的提示；第 6 次是解锁成功 */
const VAULT_HINTS = [
  "距离解锁还有 5 次...",
  "你确定你是开发者吗？还有 4 次...",
  "小心点，里面是核武器按钮！还有 3 次...",
  "别停，马上就到了！还有 2 次...",
  "最后一下，见证奇迹！还有 1 次...",
];

/** 设置页顶层分组（2026-11-22 二轮改造）：默认全局只露「普通设置 / 极客高级设置」两个按钮。
 * 极客锁挂在高级组上——锁定态点进去只有一把锁；6 连击解锁后隐藏子分页
 * （白嫖平台 / 模型与 API / 生成与编译 / 环境与工具 / 打包与发布 / 运行与维护 / 极客调试）才展开。 */
type SettingsTabId = "general" | "freeapi" | "models" | "build" | "env" | "ship" | "maintain" | "advanced";
type SettingsGroupId = "normal" | "geek";
const settingsGroups: { id: SettingsGroupId; label: string; icon: string; tip: string }[] = [
  { id: "normal", label: "普通设置", icon: "⚙️", tip: "界面字号 / 新手引导 / 开源许可" },
  { id: "geek", label: "极客高级设置", icon: "🔒", tip: "极客保险箱 · 6 连击解锁后展开白嫖平台 / 模型与 API 等高级分页" },
];
const settingsTabs: { id: SettingsTabId; label: string; icon: string; tip: string }[] = [
  { id: "general", label: "通用", icon: "⚙️", tip: "界面字号 / 新手引导" },
  { id: "freeapi", label: "白嫖平台", icon: "🎁", tip: "免费额度 API 平台手动配置（智谱 / 硅基流动 / 百炼 / DeepSeek）" },
  { id: "models", label: "模型与 API", icon: "🧠", tip: "免费模型池 / 我的模型源 / 私有 Key / 副脑 / 模型战绩" },
  { id: "build", label: "生成与编译", icon: "🛠", tip: "技术栈 / 依赖策略 / ccache / 交付评测 / 技能库" },
  { id: "env", label: "环境与工具", icon: "🧪", tip: "第三方环境 / 采集引擎 / 环境体检 / 工具链" },
  { id: "ship", label: "打包与发布", icon: "🚀", tip: "应用图标 / 启动屏 / 发布配置" },
  { id: "maintain", label: "运行与维护", icon: "♻️", tip: "循环内核 / 记忆库 / 缓存 / 安装目录 / 检查更新" },
  { id: "advanced", label: "极客调试", icon: "🧰", tip: "核心开发者工具 / 开发者自举模式" },
];
/** 极客组子分页（解锁后才渲染）：通用归普通设置组，不在这里出现 */
const geekTabs = computed(() => settingsTabs.filter((t) => t.id !== "general"));
const settingsGroup = ref<SettingsGroupId>("normal");
const activeTab = ref<SettingsTabId>("general");
/** 切换顶层分组：普通组只有通用一栏；极客组解锁后默认落在白嫖平台 */
function switchGroup(g: SettingsGroupId) {
  settingsGroup.value = g;
  if (g === "normal") {
    activeTab.value = "general";
  } else if (vaultUnlocked.value && activeTab.value === "general") {
    activeTab.value = "freeapi";
  }
}
const settingsEl = ref<HTMLElement | null>(null);// 切换 Tab 后回到顶部，避免长页面残留滚动位置
watch(activeTab, () => {
  const el = settingsEl.value;
  // jsdom 等环境没有 Element.scrollTo，防御性守卫（真实浏览器不受影响）
  if (el && typeof el.scrollTo === "function") el.scrollTo({ top: 0 });
});

const vaultUnlocked = ref(localStorage.getItem(VAULT_KEY) === "1");
const unlockCount = ref(0);
const vaultShake = ref(false);
let vaultTimer: number | null = null;

/** 剪贴板侦测开关（V9 功能③）：默认关，只有用户显式打开才让后端启动侦测线程 */
const CLIP_WATCH_KEY = "wte.clipboardWatch";
const clipWatchOn = ref(localStorage.getItem(CLIP_WATCH_KEY) === "1");
function toggleClipWatch() {
  const next = !clipWatchOn.value;
  clipWatchOn.value = next;
  localStorage.setItem(CLIP_WATCH_KEY, next ? "1" : "0");
  api.clipboardWatchSet(next).catch(() => {
    /* 后端不可用时只影响侦测，不影响其它设置 */
  });
}

function clearVaultTimer() {
  if (vaultTimer !== null) {
    clearTimeout(vaultTimer);
    vaultTimer = null;
  }
}

/** 双击一次：计数 + 抖动 + Toast；第 6 次解锁并永久落盘 */
function bumpVault() {
  // 抖动反馈：先复位再触发，保证连续双击每次都有动画
  vaultShake.value = false;
  requestAnimationFrame(() => {
    vaultShake.value = true;
    window.setTimeout(() => (vaultShake.value = false), 260);
  });

  unlockCount.value += 1;
  if (unlockCount.value >= 6) {
    clearVaultTimer();
    vaultUnlocked.value = true;
    localStorage.setItem(VAULT_KEY, "1");
    // 解锁瞬间若正停在极客组锁面板，直接展开第一个隐藏子分页（白嫖平台）
    if (settingsGroup.value === "geek" && activeTab.value === "general") activeTab.value = "freeapi";
    toast.push("🔓 极客保险箱已解锁！", 5000);
    return;
  }

  toast.push(VAULT_HINTS[unlockCount.value - 1], 2600);
  clearVaultTimer();
  vaultTimer = window.setTimeout(() => {
    unlockCount.value = 0;
    vaultTimer = null;
    toast.push("解锁超时，请重新开始。", 3000);
  }, VAULT_TIMEOUT_MS);
}

onUnmounted(() => {
  window.removeEventListener("keydown", onSettingsKeydown);
  clearVaultTimer();
});

/**
 * 一键上锁：把极客保险箱立刻收回锁定态。
 * 解锁不再是「一次解锁永久开放」——看完高级设置点一下上锁就归还，避免误改。
 */
function lockVault() {
  if (!vaultUnlocked.value) return;
  clearVaultTimer();
  unlockCount.value = 0;
  vaultUnlocked.value = false;
  localStorage.setItem(VAULT_KEY, "0");
  // 上锁后留在极客组展示锁面板，明文 Key / 发布参数分页立刻收起，不留残影
  settingsGroup.value = "geek";
  activeTab.value = "advanced";
  toast.push("🔒 极客保险箱已上锁", 3000);
}

// ---------- 外部 MCP 预设（远程托管）：只登记配置，不代管账号、不拉起进程 ----------
/** Uizze 托管 MCP 的标准客户端配置（http 传输，官方文档口径） */
const UIZZE_MCP_ENDPOINT = "https://uizze.com/mcp";
const UIZZE_MCP_CONFIG = JSON.stringify(
  { mcpServers: { uizze: { type: "http", url: UIZZE_MCP_ENDPOINT } } },
  null,
  2,
);

/** 复制 MCP 配置：复制失败时把配置露出来让用户手抄，不假装成功 */
async function copyUizzeMcp() {
  try {
    await navigator.clipboard.writeText(UIZZE_MCP_CONFIG);
    toast.push("已复制 Uizze MCP 配置（粘贴到支持 http 传输的客户端即可）", 4000);
  } catch {
    toast.push(`复制失败，请手动填写：${UIZZE_MCP_ENDPOINT}`, 6000);
  }
}

/** 打开 Uizze 授权页（新窗口；浏览器打不开就提示手动访问） */
function openUizzeMcp() {
  const w = window.open(UIZZE_MCP_ENDPOINT, "_blank");
  if (!w) toast.push(`浏览器拦截了新窗口，请手动访问 ${UIZZE_MCP_ENDPOINT}`, 5000);
}

// ---------- 开发者自举模式：开关 + 绑定源码根 ----------
const bootstrap = useBootstrapStore();
const bootMsg = ref("");
const bootMsgErr = ref(false);
const bootSaving = ref(false);

/** 切换开发者自举模式开关并落盘 */
async function toggleBootstrap(ev: Event) {
  const enabled = (ev.target as HTMLInputElement).checked;
  bootSaving.value = true;
  bootMsg.value = "";
  try {
    await bootstrap.saveConfig({ ...bootstrap.config, enabled });
    bootMsg.value = enabled ? "已开启开发者自举模式" : "已关闭开发者自举模式";
    bootMsgErr.value = false;
  } catch (e) {
    bootMsg.value = errMsg(e);
    bootMsgErr.value = true;
    // 回滚开关视觉状态
    (ev.target as HTMLInputElement).checked = bootstrap.config.enabled;
  } finally {
    bootSaving.value = false;
  }
}

/** 绑定当前源码目录（弹目录选择器） */
async function bindBootstrapSource() {
  bootSaving.value = true;
  bootMsg.value = "";
  try {
    const picked = await bootstrap.bindSourceDir();
    if (picked) {
      bootMsg.value = `已绑定源码目录：${picked}`;
      bootMsgErr.value = false;
    }
  } catch (e) {
    bootMsg.value = errMsg(e);
    bootMsgErr.value = true;
  } finally {
    bootSaving.value = false;
  }
}

// ---------- 核心开发者工具：自举打包 ----------
const pkgRunning = ref(false);
const pkgModalOpen = ref(false);
const pkgLines = ref<string[]>([]);
const pkgStatus = ref<"" | "ok" | "err">("");
const pkgStatusText = ref("");
/** 最近一次自举打包产出的安装包路径（一键覆盖更新用） */
const lastInstaller = ref("");
const updApplying = ref(false);
const updMsg = ref("");
let pkgUnlisten: (() => void) | null = null;

/**
 * 自举：用当前源码重新打出安装包。
 * 在设置页 → 弹窗实时日志；在中栏 → 打开日志 Tab 并逐行写入。
 */
async function startPackageSelf() {
  if (pkgRunning.value) return;
  const onSettings = route.path === "/settings";
  pkgRunning.value = true;
  pkgLines.value = [];
  pkgStatus.value = "";
  pkgStatusText.value = "";
  if (onSettings) {
    pkgModalOpen.value = true;
  } else {
    layout.showLog = true;
    log.push("BUILD", "开始自举打包…", "info");
  }

  pkgUnlisten?.();
  try {
    pkgUnlisten = await onPackageLog((p: PackageLog) => {
      pkgLines.value.push(`[${p.stream}] ${p.line}`);
      if (pkgLines.value.length > 800) pkgLines.value.splice(0, pkgLines.value.length - 800);
      if (!onSettings) log.push("BUILD", p.line, p.stream === "stderr" ? "err" : "info");
    });
  } catch {
    // 事件订阅失败不阻断打包，最终结果仍会显示
  }

  try {
    const r = await api.packageSelf();
    if (r.ok && r.installer) lastInstaller.value = r.installer;
    pkgStatus.value = r.ok ? "ok" : "err";
    pkgStatusText.value = r.ok
      ? `✅ 打包完成${r.installer ? `：${r.installer}` : ""}`
      : `❌ 打包失败\n${r.tail}`;
    log.push(
      "BUILD",
      `自举打包${r.ok ? "完成" : "失败"}${r.installer ? `：${r.installer}` : ""}`,
      r.ok ? "ok" : "err",
    );
  } catch (e) {
    pkgStatus.value = "err";
    pkgStatusText.value = `打包失败：${errMsg(e)}`;
    log.push("BUILD", `自举打包失败：${errMsg(e)}`, "err");
  } finally {
    pkgRunning.value = false;
    pkgUnlisten?.();
    pkgUnlisten = null;
  }
}

function closePkgModal() {
  if (!pkgRunning.value) pkgModalOpen.value = false;
}

/**
 * 一键重启并应用更新：写临时 bat → 静默覆盖安装新包 → 拉起启动；
 * 后端在启动脚本后立即 app.exit(0)，所以正常情况下调用后进程会自行退出。
 */
async function applyBootstrapUpdate() {
  if (updApplying.value) return;
  const setup = lastInstaller.value || bootstrap.lastInstaller;
  if (!setup) {
    updMsg.value = "请先完成一次自举打包";
    log.push("BUILD", "一键更新失败：请先完成一次自举打包", "err");
    return;
  }
  updApplying.value = true;
  updMsg.value = "正在重启并覆盖安装，请稍候...";
  log.push("BUILD", `准备覆盖安装：${setup}`, "info");
  try {
    await api.applyBootstrapUpdate(setup);
    // 正常路径：后端已 app.exit(0)，进程直接退出，无需进一步处理
  } catch (e) {
    updApplying.value = false;
    updMsg.value = `更新失败：${errMsg(e)}`;
    log.push("BUILD", `一键更新失败：${errMsg(e)}`, "err");
  }
}

/**
 * 「自动识别技术栈」开关：开 = auto（发送前按需求自动切技能），
 * 关 = manual（保留当前技能，完全手动选择，极客用）。
 */
function toggleAutoRoute(ev: Event) {
  const on = (ev.target as HTMLInputElement).checked;
  if (on) skills.selectAuto();
  else skills.selectManual();
}

/** 「强制降级」总开关：关（默认）= 缺库先引导部署环境；开 = 允许 Prompt 注入占位降级约束 */
function toggleForceDegrade(ev: Event) {
  requirement.setForceDegrade((ev.target as HTMLInputElement).checked);
}

// ---------- ccache 编译缓存（默认关，agent 确定性策略自动分派）----------
/** C++ 编译缓存开关：默认关（全量编译可回滚）。开启后大项目多次构建由 agent 确定性策略自动走 ccache 命中加速。 */
const ccache = ref<{ enabled: boolean; lastSelftest: string | null; lastSelftestAt: string | null }>({
  enabled: false,
  lastSelftest: null,
  lastSelftestAt: null,
});
async function loadCcachePref() {
  ccache.value = await api.ccacheGetPref().catch(() => ccache.value);
}
/** 切开关：只写 enabled，保留 lastSelftest/lastSelftestAt（策略函数据此决定命中/降级/再自检） */
async function toggleCcache(ev: Event) {
  const on = (ev.target as HTMLInputElement).checked;
  const next = { ...ccache.value, enabled: on };
  try {
    await api.ccacheSetPref(next);
    ccache.value = next;
  } catch (e) {
    log.push("SYS", `保存 ccache 开关失败：${String(e)}`, "err");
  }
}

// ---------- 交付评测（A/B 考卷，真实调开发者模式生成链路）----------
// `evalRunner` 自 V8.3 起只有单测在调、生产无入口；这里补上唯一的产品入口。
// 只评「生成侧」：不跑编译/运行，编译类维度记 skipped（不伪造证据）。
const evalRunner = useEvalRunnerStore();
const evalMsg = ref("");
const evalLines = ref<string[]>([]);
const evalRunning = ref(false);

async function runEval(mode: "sample" | "full") {
  if (evalRunning.value) return;
  const tasks = mode === "sample" ? EVAL_TASKS.slice(0, 1) : EVAL_TASKS;
  const calls = tasks.length * 2;
  const okConfirm = window.confirm(
    `即将串行调用「开发者模式生成」${calls} 次（${tasks.length} 条任务 × baseline/evolved 两个变体）。\n\n` +
      `· 会消耗模型额度，耗时约 ${mode === "sample" ? "1–2" : "5–10"} 分钟；\n` +
      `· 本轮只评生成侧，不跑编译与运行（编译类维度记 skipped）；\n` +
      `· 结果只告警、不自动回滚任何开关。\n\n继续？`,
  );
  if (!okConfirm) return;
  evalRunning.value = true;
  evalLines.value = [];
  evalMsg.value = "运行中…";
  try {
    const r = await evalRunner.runSuite({
      tasks,
      runTask: makeDevRunTask(),
      onProgress: (line) => {
        evalLines.value = [...evalLines.value.slice(-30), line];
      },
    });
    const cmp = r.compare;
    evalMsg.value = r.ran
      ? `已跑 ${r.ran} 条（跳过 ${r.skipped}）。` +
        (cmp
          ? `baseline ${cmp.baseline ?? "无可评证据"} / evolved ${cmp.evolved ?? "无可评证据"}` +
            `（${cmp.verdict}${cmp.delta === null ? "" : `，Δ${cmp.delta}`}）`
          : "两侧样本未齐，暂不可比（需要 baseline 与 evolved 各跑过同一任务）。")
      : "本轮没有跑出记录（模型不可用或无代码产出）。";
  } catch (e) {
    evalMsg.value = `评测失败：${e instanceof Error ? e.message : String(e)}`;
  } finally {
    evalRunning.value = false;
  }
}

async function uninstallSkill(name: string) {
  if (skillBusy.value) return;  skillBusy.value = name;
  skillMsg.value = "";
  const err = await skills.uninstall(name);
  skillMsg.value = err ? `卸载失败：${err}` : `已卸载技能：${name}`;
  skillBusy.value = "";
}
// ---------- 副大脑：极简模式 + 高级设置折叠 ----------
/** 副脑配置（默认免费模式网页修复 + 本地 8787 内置免费池兜底，免 Key） */
const brain = ref<BrainConfig>({
  enabled: false,
  engine: "rpa",
  baseUrl: "http://127.0.0.1:8787/v1",
  model: "auto",
  apiKey: "sk-not-needed",
  crossReview: false,
  timeoutMs: 60000,
  apiFallback: {
    enabled: true,
    baseUrl: "http://127.0.0.1:8787/v1",
    model: "auto",
    apiKey: "sk-not-needed",
    timeoutMs: 60000,
  },
  debate: { enabled: false, reviewerModel: "", maxRounds: 2 },
  providers: [],
  activeProviderId: "",
});
const brainLoading = ref(true);
/** 本地 8787 网关状态：null=检测中，true=已连接，false=未检测到 */
const gatewayOnline = ref<boolean | null>(null);

/** 探测本地网关：只要网关有 HTTP 响应就算已连接，仅连接层失败才判为未启动 */
async function probeLocalGateway() {
  try {
    const r = await api.testBrainConnection({
      ...brain.value,
      enabled: true,
      engine: "api",
      providers: [],
      activeProviderId: "",
      baseUrl: "http://127.0.0.1:8787/v1",
      model: "auto",
      apiKey: "sk-not-needed",
      timeoutMs: 2500,
    });
    gatewayOnline.value =
      r.ok ||
      !/无法建立连接|本地网关未启动|请求超时|timed out|connection refused|10061|拒绝连接/i.test(r.message);
  } catch {
    gatewayOnline.value = false;
  }
}

/** 🕷️ Scrapling 外部抓取引擎状态：null=检测中，true=http_ready（就绪），false=未启动（不影响内置 RPA） */
const scraplingReady = ref<boolean | null>(null);
/** Scrapling 是否装好隐形浏览器（stealth_ready），仅就绪时辅助展示 */
const scraplingStealth = ref<boolean | null>(null);

/** 探测本地 Scrapling 兜底引擎：/health 可达且 http_ready → 绿灯；连接失败 → 灰灯 */
async function probeScrapling() {
  try {
    const h = await api.scraplingHealth();
    if (!h.reachable) {
      scraplingReady.value = false;
      scraplingStealth.value = null;
    } else {
      scraplingReady.value = !!h.http_ready;
      scraplingStealth.value = h.stealth_ready ?? null;
    }
  } catch {
    scraplingReady.value = false;
    scraplingStealth.value = null;
  }
}

// ---------- 🌐 采集引擎矩阵（10 个开源项目 + 内置引擎） ----------
type WebEngine = Awaited<ReturnType<typeof api.webCapabilities>>["engines"][number];
const webEngines = ref<WebEngine[]>([]);
const webEnginesLoading = ref(false);
const webTestUrl = ref("");
const webTestEngine = ref("auto");
const webTestBusy = ref(false);
const webTestResult = ref<{ ok: boolean; engine: string; title: string | null; content: string; notes: string[] } | null>(null);

async function probeWebCapabilities(force = false) {
  webEnginesLoading.value = true;
  try {
    const caps = await api.webCapabilities(force);
    webEngines.value = caps.engines ?? [];
  } catch {
    webEngines.value = [];
  } finally {
    webEnginesLoading.value = false;
  }
}

async function testWebAcquire() {
  const url = webTestUrl.value.trim();
  if (!/^https?:\/\//i.test(url)) {
    toast.push("请先填入 http/https 网址");
    return;
  }
  webTestBusy.value = true;
  webTestResult.value = null;
  try {
    const r = await api.webAcquire({
      url,
      engine: webTestEngine.value,
      mode: "markdown",
      timeoutSecs: 30,
    });
    webTestResult.value = {
      ok: r.ok,
      engine: r.engineName,
      title: r.title,
      content: r.content.slice(0, 1200),
      notes: r.notes,
    };
    if (!r.ok) toast.push(r.notes[0] || "采集未返回内容");
  } catch (e) {
    toast.push(errMsg(e));
  } finally {
    webTestBusy.value = false;
  }
}

/** 高级设置里保存成功后同步顶部状态 */
function onBrainSaved(cfg: BrainConfig) {
  brain.value = cfg;
  void probeLocalGateway();
}

// ---------- 第三方环境引导中心 ----------
const qtEnv = ref<{ qtRoot: string } | null>(null);
const envWizardOpen = ref(false);
const envWizardLib = ref<"qt" | "opencv" | "ffmpeg" | null>(null);
const envWizardPath = ref("");
const envWizardSaving = ref(false);
const envWizardErr = ref("");
const envWizardTip = ref("");

const QT_META = {
  id: "qt",
  name: "Qt6（GUI 桌面框架）",
  hint: "填 Qt 的 MinGW 工具链目录（含 bin/windeployqt.exe）",
  url: "https://www.qt.io/download-open-source",
  urlLabel: "前往 Qt 官网下载开源版",
  placeholder: "C:\\Qt\\6.5.0\\mingw_64",
};

function currentWizardMeta() {
  if (envWizardLib.value === "qt") return QT_META;
  const found = envs.list.find((x) => x.id === envWizardLib.value);
  return found
    ? {
        id: found.id,
        name: found.name,
        hint: found.hint,
        url: found.url,
        urlLabel: found.urlLabel,
        placeholder: found.id === "opencv" ? "C:\\opencv\\build" : "C:\\ffmpeg",
      }
    : null;
}

function openEnvWizard(lib: "qt" | "opencv" | "ffmpeg") {
  envWizardLib.value = lib;
  envWizardPath.value =
    lib === "qt" ? (qtEnv.value?.qtRoot ?? "") : (envs.list.find((x) => x.id === lib)?.root ?? "");
  envWizardErr.value = "";
  envWizardTip.value = "";
  envWizardOpen.value = true;
}

async function saveEnvWizard() {
  const m = currentWizardMeta();
  if (!m || envWizardSaving.value) return;
  const path = envWizardPath.value.trim();
  if (!path) {
    envWizardErr.value = `请填入 ${m.name} 的安装路径`;
    return;
  }
  envWizardSaving.value = true;
  envWizardErr.value = "";
  envWizardTip.value = "";
  try {
    if (m.id === "qt") {
      const r = await api.saveQtEnv(path);
      qtEnv.value = r;
      envWizardTip.value = `已配置：${r.qtRoot}`;
    } else {
      const r = await api.saveExtEnv(m.id, path);
      if (r.corrected) {
        envWizardTip.value = `已自动修正路径：实际生效目录为 ${r.root}`;
      } else {
        envWizardTip.value = `已配置：${r.root}`;
      }
      await envs.refresh();
    }
    setTimeout(() => (envWizardOpen.value = false), 600);
  } catch (e) {
    envWizardErr.value = errMsg(e);
  } finally {
    envWizardSaving.value = false;
  }
}

async function openEnvUrl(url: string) {
  try {
    await api.openUrl(url);
  } catch {
    // 打开失败静默
  }
}

const appInfo = ref<{ version: string; platform: string } | null>(null);

// ---------- 一键发布（Gitee / GitHub Release） ----------
const publishCfg = ref<PublishConfig>({ platform: "gitee", token: "", repo: "WebToExe/WebToExe" });
const publishSaving = ref(false);
const publishMsg = ref("");
const publishMsgErr = ref(false);

/** 保存发布配置：落盘 %APPDATA%/WebToExeLhm/publish.json（Token 只存本机） */
async function savePublishCfg() {
  if (publishSaving.value) return;
  publishSaving.value = true;
  publishMsg.value = "";
  publishMsgErr.value = false;
  try {
    publishCfg.value = await api.savePublishConfig(publishCfg.value);
    publishMsg.value = "已保存发布配置";
  } catch (e) {
    publishMsg.value = errMsg(e);
    publishMsgErr.value = true;
  } finally {
    publishSaving.value = false;
  }
}

// ---------- 联邦自进化（P1 本地采集 + P2 手动上行） ----------
const federation = useFederationStore();
const fedMsg = ref("");
const fedMsgErr = ref(false);
const fedBusy = ref(false);
/** Token 输入框双向绑定（password 类型，不回显） */
const fedToken = ref("");
const fedSaving = ref(false);

/** 保存反馈仓库配置（前端 SettingsView 面板用） */
async function saveFedConfig() {
  fedSaving.value = true;
  fedMsg.value = "";
  fedMsgErr.value = false;
  try {
    await api.saveReportConfig({
      enabled: true,
      owner: "liuhongming88",
      repo: "WebToExeLhm-reports",
      token: fedToken.value,
      endpoint: "https://gitee.com",
    });
    // 刷新 federation status（让 UI 即时显示"✅ 已配置"）
    await federation.refresh();
    fedMsg.value = fedToken.value
      ? "✅ 配置已保存，Gitee PAT 已加密写入 report_config.json。现在可以点「立即上报」发问题报告了。"
      : "⚠️ 已保存但 token 为空——立即上报时会返回 REPORT_DISABLED，等你填 token 后再试。";
  } catch (e) {
    fedMsg.value = `保存失败：${e instanceof Error ? e.message : String(e)}`;
    fedMsgErr.value = true;
  } finally {
    fedSaving.value = false;
  }
}

/** 清空本地待发送报告 */
async function clearFedReports() {
  fedBusy.value = true;
  fedMsg.value = "";
  try {
    const n = await federation.clear();
    fedMsg.value = `已清空 ${n} 条本地报告`;
    fedMsgErr.value = false;
  } catch (e) {
    fedMsg.value = errMsg(e);
    fedMsgErr.value = true;
  } finally {
    fedBusy.value = false;
  }
}

/** 立即上报（未配置通道时后端会明确拒绝，绝不静默外发） */
async function flushFedReports() {
  fedBusy.value = true;
  fedMsg.value = "";
  try {
    const r = await federation.flush();
    fedMsg.value = `已上报 ${r.sent} 条，失败 ${r.failed} 条，剩余 ${r.remaining} 条`;
    fedMsgErr.value = r.failed > 0;
  } catch (e) {
    fedMsg.value = errMsg(e);
    fedMsgErr.value = true;
  } finally {
    fedBusy.value = false;
  }
}

// ---------- 应用内自动更新 ----------
/** idle=未检查 checking=检查中 none=已是最新 error=失败（详情见 updateErr） */
const updateState = ref<"idle" | "checking" | "none" | "error">("idle");
const updateErr = ref("");
/** 检查到新版本时的更新句柄（null 表示没有待安装更新） */
const pendingUpdate = ref<Update | null>(null);
const updateVersion = ref("");
const updateNotes = ref("");
const installing = ref(false);
const installPct = ref(0);

async function checkUpdate() {
  if (updateState.value === "checking" || installing.value) return;
  updateState.value = "checking";
  updateErr.value = "";
  try {
    const u = await check();
    if (u) {
      pendingUpdate.value = u;
      updateVersion.value = u.version;
      updateNotes.value = u.body ?? "";
      updateState.value = "idle";
    } else {
      updateState.value = "none";
    }
  } catch (e) {
    updateErr.value = errMsg(e);
    updateState.value = "error";
  }
}

/** 下载并安装：进度条实时反馈，完成后自动重启进入新版本 */
async function installUpdate() {
  const u = pendingUpdate.value;
  if (!u || installing.value) return;
  installing.value = true;
  installPct.value = 0;
  try {
    let total = 0;
    let done = 0;
    await u.downloadAndInstall((ev) => {
      if (ev.event === "Started") {
        total = ev.data.contentLength ?? 0;
      } else if (ev.event === "Progress") {
        done += ev.data.chunkLength;
        installPct.value = total > 0 ? Math.min(99, Math.round((done / total) * 100)) : 0;
      } else if (ev.event === "Finished") {
        installPct.value = 100;
      }
    });
    await relaunch();
  } catch (e) {
    updateErr.value = errMsg(e);
    updateState.value = "error";
    installing.value = false;
    pendingUpdate.value = null;
  }
}

function closeUpdate() {
  if (installing.value) return;
  pendingUpdate.value = null;
}
const cacheMsg = ref("");
const clearing = ref(false);
const usage = ref<StorageUsage | null>(null);

async function loadUsage() {
  try {
    usage.value = await api.getStorageUsage();
  } catch {
    usage.value = null;
  }
}

function sizeText(bytes?: number): string {
  if (!bytes) return "0 MB";
  return bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${(bytes / 1024).toFixed(0)} KB`;
}

// ---------- 资产流水线：应用图标（任意图片 → 多尺寸 ICO → 构建时注入 exe） ----------
const project = useProjectStore();
const iconBusy = ref(false);
const iconMsg = ref("");
const iconMsgErr = ref(false);
const iconResult = ref<{ icoPath: string; bytes: number; sizes: number[] } | null>(null);
const splashBusy = ref(false);
const splashMsg = ref("");
const splashMsgErr = ref(false);
const splashResult = ref<{ pngPath: string; bytes: number } | null>(null);

// ---------- 意图自检（零模型考卷）+ 项目记忆撤销 ----------
const intentReport = ref<IntentTasksetReport | null>(null);
const intentMsg = ref("");
/** 考卷指纹：语料一改这里就会变，避免拿新旧考卷的分数互相比较 */
const intentHash = computed(() => intentCaseSetHash());

function runIntentCheck() {
  try {
    const report = runIntentTaskset();
    intentReport.value = report;
    intentMsg.value = intentReportLine(report);
  } catch (e) {
    intentMsg.value = `运行失败：${e instanceof Error ? e.message : String(e)}`;
  }
}

/** 当前项目的已治理事实（过期 / 冲突项不会出现在这里） */
const projectFacts = computed<Record<string, string>>(() =>
  project.root ? memory.projectFacts(project.root) : {},
);
const PROJECT_FACT_LABEL: Record<string, string> = {
  stack: "技术栈",
  ui: "交付形态",
  entry: "入口文件",
  artifact: "上次产物",
  last: "上次完成",
  clarify: "上次澄清需求",
  note: "项目约定",
};
const projectFactRows = computed(() =>
  Object.entries(projectFacts.value).map(([key, value]) => ({
    key,
    value,
    label: PROJECT_FACT_LABEL[key] ?? key,
  })),
);

/** 撤销单个项目事实（如「忘掉这个项目的交付形态」） */
async function onForgetProjectFact(field: string) {
  if (memBusy.value || !project.root) return;
  memBusy.value = `fact:${field}`;
  const err = await memory.forgetProjectFacts(project.root, [field]);
  memBusy.value = "";
  memMsg.value = err ? `撤销失败：${err}` : `✅ 已撤销项目事实：${PROJECT_FACT_LABEL[field] ?? field}`;
}

/** 忘掉当前项目的全部事实 */
async function onForgetProjectAll() {
  if (memBusy.value || !project.root) return;
  memBusy.value = "fact:all";
  const err = await memory.forgetProjectFacts(project.root);
  memBusy.value = "";
  memMsg.value = err ? `撤销失败：${err}` : "✅ 已忘掉本项目全部记忆";
}

/** 选一张 PNG → 后端转多尺寸 ICO 写入 <root>/assets/app.ico，下次构建自动注入 exe */
async function pickAppIcon() {
  if (iconBusy.value) return;
  if (!project.root) {
    iconMsg.value = "请先打开一个项目目录（回主界面点「＋ 新建项目」）";
    iconMsgErr.value = true;
    return;
  }
  iconBusy.value = true;
  iconMsg.value = "";
  iconMsgErr.value = false;
  try {
    const r = await api.pickAppIcon(project.root);
    if (!r) {
      // 用户取消选图：静默返回，不提示
    } else if (r.ok) {
      iconResult.value = { icoPath: r.icoPath ?? "", bytes: r.bytes, sizes: r.sizes };
      iconMsg.value = "✅ 已生成多尺寸图标，下次构建自动注入 exe";
      iconMsgErr.value = false;
    } else {
      iconMsg.value = r.error ?? "图标处理失败";
      iconMsgErr.value = true;
    }
  } catch (e) {
    iconMsg.value = errMsg(e);
    iconMsgErr.value = true;
  } finally {
    iconBusy.value = false;
  }
}

/** 选一张 PNG → 校验后写入 <root>/assets/splash.png，下次 H5→exe 构建内嵌为启动屏 */
async function pickAppSplash() {
  if (splashBusy.value) return;
  if (!project.root) {
    splashMsg.value = "请先打开一个项目目录（回主界面点「＋ 新建项目」）";
    splashMsgErr.value = true;
    return;
  }
  splashBusy.value = true;
  splashMsg.value = "";
  splashMsgErr.value = false;
  try {
    const r = await api.pickAppSplash(project.root);
    if (!r) {
      // 用户取消选图：静默返回
    } else if (r.ok) {
      splashResult.value = { pngPath: r.pngPath ?? "", bytes: r.bytes };
      splashMsg.value = "✅ 已设置启动屏，下次构建 Web 应用自动内嵌";
      splashMsgErr.value = false;
    } else {
      splashMsg.value = r.error ?? "启动屏处理失败";
      splashMsgErr.value = true;
    }
  } catch (e) {
    splashMsg.value = errMsg(e);
    splashMsgErr.value = true;
  } finally {
    splashBusy.value = false;
  }
}

// 事件监听已由 App.vue 在应用启动时注册一次，这里只刷新状态，避免重复绑定
onMounted(() => {
  // Esc 返回工作台：原来设置页只能靠右上角「返回工作台」按钮或重启应用退出，
  // 键盘用户/自动化脚本都出不去（2026-11-18 真机走查记录）。
  window.addEventListener("keydown", onSettingsKeydown);
  toolchain.refresh();
  loadUsage();
  void skills.ensure();
  void envs.refresh();
  void memory.load();
  api.getQtEnv().then((r) => (qtEnv.value = r)).catch(() => {});
  api.getAppInfo().then((i) => (appInfo.value = i)).catch(() => {});
  api
    .getBrainConfig()
    .then((c) => (brain.value = c))
    .catch(() => {})
    .finally(() => (brainLoading.value = false));
  void probeLocalGateway();
  void probeScrapling();
  void probeWebCapabilities();
  api.getPublishConfig().then((c) => (publishCfg.value = c)).catch(() => {});
  void loadCcachePref();
  void federation.refresh();
  if (route.query.panel === "gateway-sources") {
    // 来自调度台 ⚙ 配置按钮的显式编辑意图：本次直接进入保险箱「模型与 API」分页，
    // 不强迫用户重复 6 连击；不写入永久解锁记忆，下次正常进入设置页仍沿用原锁定状态。
    vaultUnlocked.value = true;
    settingsGroup.value = "geek";
    activeTab.value = "models";
    gatewaySourcesOpen.value = true;
    void nextTick(() => {
      const el = gatewaySourcesDetails.value;
      if (el && typeof el.scrollIntoView === "function") {
        el.scrollIntoView({ block: "start", behavior: "smooth" });
      }
    });
  }
});

// 安装 / 卸载完成后刷新占用，无需用户手动点刷新
watch(() => toolchain.info.state, () => void loadUsage());

function openLogs() {
  api.openLogDir().catch(() => {});
}

async function clearCache() {
  clearing.value = true;
  cacheMsg.value = "";
  try {
    const r = await api.clearCache();
    const mb = (r.freedBytes / 1048576).toFixed(1);
    cacheMsg.value = `已清理，释放 ${mb} MB`;
    await toolchain.refresh();
    await loadUsage();
  } catch (e) {
    cacheMsg.value = errMsg(e);
  } finally {
    clearing.value = false;
  }
}
</script>

<template>
  <div ref="settingsEl" class="settings">
    <!-- 设置页头部：与扩展中心 ext-head 统一（扁平一行：图标 + 标题 + 副标题 + 右侧按钮） -->
    <div class="settings-head">
      <div class="sh-title">
        <span class="sh-ico">⚙️</span>
        <h2>全局设置</h2>
        <span class="sh-sub">配置只保存在本机，不写注册表、不改系统环境变量</span>
      </div>
      <div class="sh-actions">
        <span v-if="appInfo" class="sh-ver">v{{ appInfo.version }}</span>
        <button class="sh-btn" title="关于 WebToExeLhm · 打开 SystemMatrix 数据大屏" @click="showMatrix = true">
          <span>🖥</span> 数据大屏
        </button>
        <button class="sh-btn" title="功能引导" @click="guideOpen = true">
          <span>🎓</span> 功能引导
        </button>
        <RouterLink to="/" class="sh-home" title="返回工作台" aria-label="返回工作台">
          <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2"
               stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M3 10.5 12 3l9 7.5" />
            <path d="M5.5 9.5V21h13V9.5" />
          </svg>
          <span>返回</span>
        </RouterLink>
      </div>
    </div>

    <!-- 顶层分组：默认全局只露「普通设置 / 极客高级设置」两个按钮，极客锁挂在高级组上 -->
    <nav class="settings-groups" aria-label="设置分组">
      <button
        v-for="g in settingsGroups"
        :key="g.id"
        :title="g.tip"
        class="settings-group-btn"
        :class="{ active: settingsGroup === g.id }"
        @click="switchGroup(g.id)"
      >
        <span class="sg-ico">{{ g.id === "geek" ? (vaultUnlocked ? "🔓" : "🔒") : g.icon }}</span>
        <span class="sg-label">{{ g.label }}</span>
      </button>
    </nav>

    <!-- 极客组子分页：解锁后才展开（白嫖平台 / 模型与 API / … / 极客调试），与扩展中心 ext-tabs 统一 -->
    <nav
      v-if="settingsGroup === 'geek' && vaultUnlocked"
      class="settings-tabs"
      :class="{ 'tabs-icon-only': theme.uiScale > 1.101 }"
      aria-label="极客高级分类"
    >
      <button
        v-for="t in geekTabs"
        :key="t.id"
        :title="t.tip"
        class="settings-tab"
        :class="{ active: activeTab === t.id }"
        @click="activeTab = t.id"
      >
        <span class="settings-tab-ico">{{ t.icon }}</span>
        <span class="settings-tab-label">{{ t.label }}</span>
      </button>
    </nav>

    <details v-show="activeTab === 'general'" class="license-note" style="margin: 2px 0 16px; padding: 8px 12px; border: 1px solid rgba(148,163,184,.18); border-radius: 10px; font-size: 12px; line-height: 1.7; color: #94a3b8;">
      <summary style="cursor: pointer; color: #cbd5e1;">开源许可声明（第三方组件归属）</summary>
      <p style="margin: 8px 0 6px;">本产品包含以下按开源许可证分发的第三方组件，其版权归原作者所有；本产品对这些组件不主张原创，分发时未修改其源代码：</p>
      <ul style="margin: 0 0 6px 18px; padding: 0;">
        <li>
          <strong>WTE 引擎渲染内核</strong>（<code>resources/bin/wte_hunter.exe</code>，Apache-2.0）：
          WTE 平台自主集成的极速渲染引擎，基于 Apache-2.0 授权的开源无头浏览器项目，版权归 Obscura contributors；
          随包分发时仅重命名可执行文件、未做任何代码修改。
        </li>
        <li>
          完整归属与许可声明：<code>resources/bin/WTE-ENGINE-NOTICE.txt</code>；
          许可证全文：<code>https://www.apache.org/licenses/LICENSE-2.0</code>；
          上游项目地址：<code>https://github.com/h4ckf0r0day/obscura</code>。
        </li>
      </ul>
      <p style="margin: 0;">如与随包文件内容不一致，以 <code>resources/bin/WTE-ENGINE-NOTICE.txt</code> 为准。</p>
    </details>

    <!-- D7 · 界面字号：年纪大 / 字小看不清的用户可直接调大，立即生效并记住 -->
    <div class="cat-title" v-show="activeTab === 'general'"><span>界面与字号</span></div>
    <div class="panel font-panel" v-show="activeTab === 'general'">
      <div class="font-row">
        <div class="font-label">
          界面字号
          <small>调大后按钮、日志、对话一起放大，重启仍生效</small>
        </div>
        <div class="font-btns" role="group" aria-label="界面字号">
          <button
            v-for="opt in FONT_SCALES"
            :key="opt.value"
            :class="['font-btn', { active: Math.abs(theme.uiScale - opt.value) < 0.01 }]"
            :title="`${opt.label}（${opt.hint}）`"
            @click="theme.setUiScale(opt.value)"
          >
            <b>{{ opt.label }}</b>
            <span>{{ opt.hint }}</span>
          </button>
        </div>
      </div>
      <p class="font-tip">当前缩放 {{ Math.round((theme.uiScale || 1) * 100) }}%，点击上方档位立即生效。</p>

      <!-- 主题色：不写死单一蓝紫，客户自己挑，立刻生效并记住（V8.4.44） -->
      <div class="font-row theme-color-row">
        <div class="font-label">
          主题色
          <small>按钮 / 选中态 / 强调线跟随换色，重启仍生效</small>
        </div>
        <div class="accent-swatches" role="group" aria-label="主题色">
          <button
            v-for="p in ACCENT_PRESETS"
            :key="p.key"
            class="accent-dot"
            :class="{ active: theme.accent === p.key }"
            :style="{ '--dot': p.accent }"
            :title="p.label"
            :aria-label="`主题色 ${p.label}`"
            @click="theme.setAccent(p.key)"
          >
            <span class="dot"></span>
            <span class="dot-label">{{ p.label }}</span>
          </button>
        </div>
      </div>
      <p class="font-tip">主题色只换强调色，不改底色/文字对比度，所以换任何一档都不会看不清。</p>

      <!-- 网页配色：默认不干预。网页只是插件，它自己白就白、深就深，也不许反过来牵动平台主题 -->
      <div class="font-row theme-color-row">
        <div class="font-label">
          网页跟随平台深色
          <small>默认关闭：中间网页用它自己的配色，我们不注入、不改它的底色和文字色</small>
        </div>
        <button
          class="clip-watch-btn"
          :class="{ on: webchat.webThemeFollow }"
          role="switch"
          :aria-checked="webchat.webThemeFollow ? 'true' : 'false'"
          :title="webchat.webThemeFollow ? '当前：跟随（点一下关掉）' : '当前：不跟随（点一下开启）'"
          @click="webchat.setWebThemeFollow(!webchat.webThemeFollow)"
        >
          {{ webchat.webThemeFollow ? "跟随" : "不跟随" }}
        </button>
      </div>
      <p class="font-tip">
        关着的时候网页完全用站点自己的主题（白就白、深就深）；开启后才会把平台深浅推给网页。
        反过来永远不成立：网页配色不会改变平台主题色。
      </p>

      <!-- 隐私：剪贴板侦测默认关（V9 功能③）。关着的时候后端只刷新序列号，不读内容 -->
      <div class="font-row theme-color-row">
        <div class="font-label">
          剪贴板侦测
          <small>复制代码/网址或截图后立即给一次提示；默认关闭，关着不读取剪贴板内容（含截图）</small>
        </div>
        <button
          class="clip-watch-btn"
          :class="{ on: clipWatchOn }"
          role="switch"
          :aria-checked="clipWatchOn ? 'true' : 'false'"
          :title="clipWatchOn ? '当前：开启（点一下关闭）' : '当前：关闭（点一下开启）'"
          @click="toggleClipWatch"
        >
          {{ clipWatchOn ? "已开启" : "已关闭" }}
        </button>
      </div>
      <p class="font-tip">
        开启后每 0.5 秒只探测一次剪贴板序列号，内容有变化才读一次；截图会落盘到本机暂存目录（最多保留 40 张）并做 OCR；读失败一律静默，不写失败日志。
      </p>
    </div>

    <div class="cat-title" v-show="activeTab === 'general'"><span>新手引导</span></div>

    <details class="panel guide-section" v-show="activeTab === 'general'" open>
      <summary class="panel-head">
        <span class="caret">▸</span>
        <strong class="panel-title">🚀 新手引导：3 步做出第一个程序</strong>
        <span class="guide-tip">点击标题展开 / 收起</span>
      </summary>
      <div class="guide-steps">
        <div class="step">
          <span class="no">1</span>
          <div class="txt">
            <b>新建项目</b>
            <p>点左侧栏的「新建项目」，在向上弹出的面板里起个名字、选一种起点（C++ / Python / 网页 / 空白），平台自动建好标准目录骨架。</p>
          </div>
        </div>
        <div class="step">
          <span class="no">2</span>
          <div class="txt">
            <b>登录中间网页 AI</b>
            <p>中间会打开一个 AI 网页（DeepSeek / 豆包等），用你的账号登录就行。之后直接在网页里和 AI 对话。</p>
          </div>
        </div>
        <div class="step">
          <span class="no">3</span>
          <div class="txt">
            <b>说一句话，自动生成</b>
            <p>直接在中间网页里对 AI 说你要什么，比如「用 C++ 写个贪吃蛇」。平台会自动把代码抓到右侧预览，开启「自动编译」后全自动编译、报错、修复，直到出 exe。</p>
          </div>
        </div>
        <div class="step highlight">
          <span class="no">✨</span>
          <div class="txt">
            <b>推荐：开启「AI 报错自动修复」（零配置）</b>
            <p>在下方「AI 报错自动修复」区块勾选【启用自动修复】，修复方式选【免费模式】，保存即可。代码出错时会自动用网页 AI 帮忙修正，不花一分钱，也不用填任何 Key。</p>
          </div>
        </div>
        <p class="guide-foot">
          💡 最小路径：新建项目 → 登录网页 → 说需求 → 等 exe。全程不需要懂编程。
        </p>
      </div>
    </details>

    <!-- 极客保险箱：锁挂在「极客高级设置」组上，锁着时点进去只有一把锁；6 连击解锁后隐藏子分页「咧」地展开 -->
    <div class="cat-title" v-show="settingsGroup === 'geek'"><span>极客保险箱</span></div>
    <div
      v-if="!vaultUnlocked" v-show="settingsGroup === 'geek'"
      class="vault-lock"
      :class="{ 'vault-shake': vaultShake }"
      title="如果你知道怎么操作，连续双击这里 6 次解锁"
      @dblclick="bumpVault"
    >
      <div class="vl-lock-icon">🔒</div>
      <div class="vl-title">极客高级设置已锁定</div>
      <div class="vl-sub">白嫖平台 / 模型与 API / 核心开发者工具等进阶分页都在这里。<br />知道怎么操作的话，连续双击这里 6 次解锁。</div>
      <div v-if="unlockCount > 0" class="vl-count">已连击 {{ unlockCount }} / 6</div>
    </div>

    <!-- 解锁态：极客组「咧」地展开（含一键上锁条） -->
    <div v-if="vaultUnlocked" class="vault-reveal">
      <div class="vault-open-bar" v-show="settingsGroup === 'geek'">
        <span class="vault-badge ok">🔓 已解锁 · 全部高级设置已展开</span>
        <button class="vault-lock-btn" @click="lockVault">
          <span class="vlb-ico">🔒</span> 一键上锁
        </button>
      </div>

    <!-- 白嫖平台分页：API 平台模型手动配置（可折叠；勾选手动模式后大脑/副脑直连 API，绕过本地网关） -->
    <details class="panel" v-show="activeTab === 'freeapi'">
      <summary class="panel-head">
        <span class="caret">▸</span>
        API 平台模型手动配置
      </summary>
      <p class="note">
        选择平台（智谱 GLM / 硅基流动 / DeepSeek / 阿里云百炼）→ 连接地址与 Key 可手动修改 → 模型下拉自选。
        勾选 <strong>API 手动配置模式</strong> 后，除网页 AI 外大脑（生成）与副脑（报错修复）全部
        <strong>直连所选 API 平台</strong>，绕过本地 8787 免 Key 网关，生成与编译质量更有保证；
        取消勾选即恢复本地网关。
      </p>
      <ApiManualConfig />
    </details>

    <!-- 极客保险箱第二栏：本地 AI 算力总控台（多源聚合 + 自动降级 + 外部 Agent 直连） -->
    <details
      v-show="activeTab === 'models'"
      id="gateway-sources"
      ref="gatewaySourcesDetails"
      class="panel"
      :open="gatewaySourcesOpen"
    >
      <summary class="panel-head">
        <span class="caret">▸</span>
        我的模型源 · 本地 AI 算力总控台
      </summary>
      <p class="note">
        不用买付费中转站：把 <strong>自己的 API Key / 中转站</strong> 填进来，与内置免费池聚合成一个池子。
        主脑按「<strong>自动切换（auto）</strong>」调用时<strong>默认只用内置免费池</strong>，遇到断网 / 超时 / 429 / 5xx 自动换下一个免费节点；
        只有你在「今日免费额度」面板里勾选授权后，免费池用尽时才会使用私有付费渠道（充值额度不会静默扣费）。
        私有 Key 经 Windows DPAPI 加密存储，配置文件只留引用、绝不明文落盘。
        设置页同时提供 <strong>外部固定 Key</strong>，填进 Cursor / Cline 等任意 OpenAI 兼容工具即可直连本机网关。
      </p>
      <GatewaySourcesPanel :focus-channel="gatewayFocusChannel" />
    </details>

    <!-- 极客保险箱补栏：外部设计资源库（MCP 预设）——远程托管，平台不拉起进程、不代管账号 -->
    <details class="panel" v-show="activeTab === 'models'">
      <summary class="panel-head">
        <span class="caret">▸</span>
        外部设计资源库 · MCP 预设
      </summary>
      <p class="note">
        这里登记的是<strong>远程托管</strong>的 MCP 服务，平台不负责拉起进程，也不替你保管账号与授权。
        免费技能 <strong>uizze-ui</strong> 已内置：H5 / 大屏 / 网页任务会<strong>自动挂载</strong>它的审阅铁律，不接 MCP 也能用；
        只有需要「真实界面参考图 / 授权字体图标 / 交互资源」时，再考虑付费接入。
      </p>
      <div class="mcp-preset-list">
        <div class="mcp-preset-item">
          <div class="mp-head">
            <strong>Uizze 设计资源库（MCP）</strong>
            <span class="mp-tag">远程 · 需付费账号</span>
          </div>
          <div class="mp-sub">
            端点 <code>https://uizze.com/mcp</code>｜提供 find_ui_references / find_ui_materials（每次 1–3 条真实界面参考、字体、图标）
          </div>
          <div class="mp-actions">
            <button class="mp-btn" @click="copyUizzeMcp">复制 MCP 配置</button>
            <button class="mp-btn" @click="openUizzeMcp">打开 uizze.com 授权</button>
          </div>
        </div>
        <div class="mcp-preset-item">
          <div class="mp-head">
            <strong>本地 Claude 代理（Anthropic 协议）</strong>
            <span class="mp-tag">本地 · 已内置预设</span>
          </div>
          <div class="mp-sub">
            端点 <code>http://127.0.0.1:8080/v1/messages</code>｜在「API 平台模型手动配置」里选同名预设即可直连，不走本地网关。
          </div>
        </div>
      </div>
    </details>

    <details class="panel" v-show="activeTab === 'build'">
      <summary class="panel-head">
        <span class="caret">▸</span>
        技术栈自动识别
      </summary>
      <p class="note">
        开启后，平台会在发送需求前先读懂你的大白话，自动挑选最合适的引擎：
        出现「好看 / 漂亮 / 炫酷 / 3D / 大屏 / 动画 / 小游戏 / 网页 / App / 渐变 / 霓虹」→ 自动切到 H5 套壳引擎；
        出现「C++ / cpp / 原生 / 控制台 / 黑框 / 算法 / 底层 / Win32」→ 自动切到 C++ 编译器；
        两类词同时出现时（例如「用 C++ 写个 3D 射击游戏」）按视觉优先降维成 H5，保证界面好看、编译能过。
        极客如需完全手动指定技能，关掉本开关即可。
      </p>
      <label class="boot-switch">
        <input type="checkbox" :checked="skills.isAuto" @change="toggleAutoRoute" />
        <span>{{ skills.isAuto ? "已开启（按需求自动匹配技术栈）" : "已关闭（只用手动选择的技能）" }}</span>
      </label>
    </details>

    <details class="panel" v-show="activeTab === 'build'">
      <summary class="panel-head">
        <span class="caret">▸</span>
        依赖环境策略
      </summary>
      <p class="note">
        默认策略：需求命中 OpenCV / FFmpeg / Whisper 等重型依赖且本地 <code>toolchains/</code> 未部署时，
        平台会<strong>暂停发送</strong>并弹出部署卡片，由你选择「一键部署（用真实完整代码编译）」或「强制降级（生成占位演示版）」。
        只有你拒绝部署、或手动打开下面的开关时，提示词里才会出现降级约束。
      </p>
      <label class="boot-switch">
        <input type="checkbox" :checked="requirement.forceDegrade" @change="toggleForceDegrade" />
        <span>强制降级（不推荐：跳过部署询问，直接生成占位演示版）</span>
      </label>
    </details>

    <details class="panel" v-show="activeTab === 'build'">
      <summary class="panel-head">
        <span class="caret">▸</span>
        C++ 编译缓存（ccache）
      </summary>
      <p class="note">
        大项目<strong>多次构建</strong>时，ccache 可把「改 1 行 → 重编全部」降成「只重编改动文件」，构建提速明显。
        平台<strong>内置</strong> ccache 能力：开关打开后由 <em>agent 按确定性策略自动分派</em>——
        项目大（编译单元多）走 ccache，小项目仍走全量编译；非 ASCII 目录会在构建日志里提醒改用英文目录。<strong>你无需写任何提示词。</strong>
        默认关闭（保持全量编译，行为零变化、可随时回滚）；首次构建会写缓存，加速发生在第二次及以后。
      </p>
      <label class="boot-switch">
        <input type="checkbox" :checked="ccache.enabled" @change="toggleCcache" />
        <span>{{ ccache.enabled ? "已开启（agent 自动分派 ccache）" : "已关闭（全量编译）" }}</span>
      </label>
      <p v-if="ccache.lastSelftest" class="note" style="margin-top:8px">
        自检状态：
        <template v-if="ccache.lastSelftest === 'hit'">命中缓存 ✅</template>
        <template v-else-if="ccache.lastSelftest === 'miss'">未命中（建议英文目录项目）⚠️</template>
        <template v-else>未自检</template>
        <template v-if="ccache.lastSelftestAt">（{{ ccache.lastSelftestAt }}）</template>
      </p>
    </details>

    <details class="panel" v-show="activeTab === 'build'">
      <summary class="panel-head">
        <span class="caret">▸</span>
        交付评测（A/B 考卷）
      </summary>
      <div class="mem-block">
        <div class="mem-head">
          <strong>🧪 固定考卷 {{ EVAL_TASKS.length }} 条</strong>
          <button class="btn mini" :disabled="evalRunning" @click="runEval('sample')">
            {{ evalRunning ? "运行中…" : "跑 1 条抽样" }}
          </button>
          <button class="btn mini primary" :disabled="evalRunning" @click="runEval('full')">跑全卷</button>
        </div>
        <p class="note">
          同一条任务跑两遍：baseline（不带 persona/阶段）与 evolved（带「软件顶级架构大师」persona），
          用确定性 scorer 打分，再按同一考卷指纹做 A/B 比对（<strong>只告警、不自动回滚</strong>）。
          本轮只评生成侧，<strong>不跑编译与运行</strong>，编译类维度记为 skipped（不伪造通过）。
        </p>
        <p v-if="evalMsg" class="note intent-summary">{{ evalMsg }}</p>
        <p class="note">
          当前考卷已覆盖：baseline {{ evalRunner.covered.baseline }} / evolved
          {{ evalRunner.covered.evolved }} 条 · 指纹 {{ evalRunner.hash }}
        </p>
        <ul v-if="evalLines.length" class="intent-misses">
          <li v-for="(l, i) in evalLines" :key="i">{{ l }}</li>
        </ul>
      </div>
    </details>

    <details class="panel" v-show="activeTab === 'build'">
      <summary class="panel-head">
        <span class="caret">▸</span>
        技能库
      </summary>
      <p class="note">
        技能约束会拼接到系统 Prompt 最前方。可在中栏控制坞「更多 → 🧩 发现技能」搜索并安装技能包，
        也可直接导入 zip（manifest.json + prompt.md）。
      </p>
      <div class="skill-list">
        <div v-for="s in skills.list" :key="s.name" class="skill-row">
          <span class="sr-icon">{{ s.packaged ? "📦" : "📄" }}</span>
          <span class="sr-main">
            <span class="sr-name">
              {{ s.title }}
              <span class="sr-tag" :class="{ py: s.language === 'python' }">
                {{ s.language === "python" ? "Python" : "C++" }}
              </span>
              <span v-if="s.version" class="sr-ver">v{{ s.version }}</span>
              <span v-if="s.name === skills.current" class="sr-current">当前挂载</span>
            </span>
            <span v-if="s.description" class="sr-desc">{{ s.description }}</span>
          </span>
          <button
            v-if="!['cpp_console', 'cpp_gui', 'cpp_qt', 'python', 'mobile_web'].includes(s.name)"
            class="btn danger"
            :disabled="skillBusy === s.name"
            :title="`卸载技能 ${s.name}（删除 ${s.packaged ? 'skills/' + s.name + '/' : 'skills/' + s.name + '.md'}）`"
            @click="uninstallSkill(s.name)"
          >
            {{ skillBusy === s.name ? "卸载中…" : "卸载" }}
          </button>
          <span v-else class="sr-builtin" title="内置技能不可卸载">内置</span>
        </div>
      </div>
      <span v-if="skillMsg" class="msg">{{ skillMsg }}</span>
    </details>

    <div class="cat-title" v-show="activeTab === 'env'"><span>环境与工具</span></div>

    <details class="panel" v-show="activeTab === 'env'">
      <summary class="panel-head">
        <span class="caret">▸</span>
        🧩 第三方环境引导
      </summary>
      <p class="note">
        编译到 Qt / OpenCV / FFmpeg 代码时会自动检测环境；也可提前在这里配置。
        所有路径保存到 <code>%APPDATA%/WebToExeLhm/envs.json</code>（Qt 单独存 qt_env.json）。
      </p>
      <div class="env-list">
        <div class="env-row">
          <span class="er-icon">🖼️</span>
          <span class="er-main">
            <span class="er-name">Qt6（GUI 桌面框架）</span>
            <span class="er-desc">填 Qt 的 MinGW 工具链目录（含 bin/windeployqt.exe）</span>
          </span>
          <span class="er-status" :class="{ ok: !!qtEnv }">{{ qtEnv ? "✅ 已配置" : "未配置" }}</span>
          <button class="btn" @click="openEnvWizard('qt')">{{ qtEnv ? "重新配置" : "配置" }}</button>
        </div>
        <div v-for="e in envs.list" :key="e.id" class="env-row">
          <span class="er-icon">{{ e.id === "opencv" ? "👁️" : "🎬" }}</span>
          <span class="er-main">
            <span class="er-name">{{ e.name }}</span>
            <span class="er-desc">{{ e.hint }}</span>
            <span v-if="e.root" class="er-path">{{ e.root }}</span>
          </span>
          <span class="er-status" :class="{ ok: e.configured }">{{ e.configured ? "✅ 已配置" : "未配置" }}</span>
          <button class="btn" @click="openEnvWizard(e.id as 'opencv' | 'ffmpeg')">
            {{ e.configured ? "重新配置" : "配置" }}
          </button>
        </div>
        <!-- 🕷️ Scrapling 外部抓取引擎状态灯：内置 RPA 失效时的终极兜底通道 -->
        <div class="env-row scrapling-row">
          <span class="er-icon">🕷️</span>
          <span class="er-main">
            <span class="er-name">Scrapling 外部抓取引擎</span>
            <span class="er-desc">
              本地 127.0.0.1:8888 微服务：内置 RPA 失效（改版/Cloudflare）时暴力抓取当前页，可选独立组件
            </span>
          </span>
          <span class="er-status" :class="{ ok: scraplingReady === true }">
            {{
              scraplingReady === null
                ? "⚪ 检测中…"
                : scraplingReady === true
                  ? "🟢 Scrapling 外部抓取引擎已就绪"
                  : "⚪ Scrapling 未启动（不影响内置 RPA）"
            }}
          </span>
          <button class="btn" @click="probeScrapling">重新探测</button>
        </div>
      </div>
    </details>

    <div class="cat-title" v-show="activeTab === 'env'"><span>联网采集</span></div>

    <details class="panel" v-show="activeTab === 'env'">
      <summary class="panel-head">
        <span class="caret">▸</span>
        🌐 采集引擎矩阵（10 个开源项目）
      </summary>
      <div class="panel-body">
        <p class="hint">
          平台统一走 <code>web_acquire</code>：自动在已安装/已启动的引擎里选最合适的一个。
          灰灯引擎不影响使用，按提示安装后点「重新探测」即可启用。
        </p>
        <div class="engine-grid">
          <div
            v-for="e in webEngines"
            :key="e.id"
            class="engine-chip"
            :class="{ ok: e.available }"
            :title="e.installHint"
          >
            <span class="engine-dot"></span>
            <span class="engine-name">{{ e.name }}</span>
            <span class="engine-state">{{ e.available ? "可用" : "未安装" }}</span>
            <span class="engine-line">{{ e.oneLine }}</span>
          </div>
        </div>
        <p v-if="webEnginesLoading" class="hint">正在探测本机采集引擎…</p>
        <div class="pf-row web-test-row">
          <input
            v-model="webTestUrl"
            class="pf-input"
            placeholder="https://example.com/article 或 .pdf 文档"
            spellcheck="false"
            @keyup.enter="testWebAcquire"
          />
          <select v-model="webTestEngine" class="pf-select web-engine-select">
            <option value="auto">自动选择</option>
            <option v-for="e in webEngines" :key="e.id" :value="e.id">{{ e.name }}</option>
          </select>
          <button class="btn" :disabled="webTestBusy" @click="testWebAcquire">
            {{ webTestBusy ? "采集中…" : "测试采集" }}
          </button>
          <button class="btn" @click="probeWebCapabilities(true)">重新探测</button>
        </div>
        <pre v-if="webTestResult" class="web-test-result">{{ webTestResult.ok ? `引擎：${webTestResult.engine}\n标题：${webTestResult.title || "-"}\n\n${webTestResult.content}` : `采集失败：${webTestResult.notes.join("；")}` }}</pre>
      </div>
    </details>

    <div class="cat-title" v-show="activeTab === 'ship'"><span>打包与发布</span></div>

    <details class="panel" v-show="activeTab === 'ship'">
      <summary class="panel-head">
        <span class="caret">▸</span>
        🖼️ 资产（应用图标）
      </summary>
      <p class="note">
        选一张 PNG，自动生成 16/24/32/48/64/256 六种尺寸的 <code>app.ico</code> 写入项目
        <code>assets/</code>，下次构建经 <code>windres</code> 自动注入 exe，成为窗口 / 任务栏图标。
        非正方形图片会按比例缩放并居中，不会拉伸变形。
      </p>
      <div class="icon-row">
        <button class="btn" :disabled="iconBusy || !project.root" @click="pickAppIcon">
          {{ iconBusy ? "处理中…" : "🖼️ 选择 PNG 生成图标" }}
        </button>
        <span v-if="iconMsg" class="msg" :class="{ err: iconMsgErr }">{{ iconMsg }}</span>
      </div>
      <div v-if="iconResult" class="icon-result">
        <span class="ir-label">已写入：</span>
        <code class="ir-path">{{ iconResult.icoPath }}</code>
        <span class="ir-meta">{{ iconResult.sizes.join(" / ") }} px · {{ (iconResult.bytes / 1024).toFixed(1) }} KB</span>
      </div>
      <p v-if="!project.root" class="note icon-empty">当前未打开项目，请先回主界面选择或新建一个项目目录。</p>
    </details>

    <details class="panel" v-show="activeTab === 'ship'">
      <summary class="panel-head">
        <span class="caret">▸</span>
        🖼️ 启动屏（Web 应用）
      </summary>
      <p class="note">
        选一张 PNG 作为 Web 桌面应用的启动屏：写入项目 <code>assets/splash.png</code>，下次
        H5→exe 构建以资源内嵌，启动器先显示约 1.2 秒再拉起浏览器，避免双击后的空白等待。
        仅对「Web 桌面应用」流水线生效；C++ 桌面程序不显示启动屏。
      </p>
      <div class="icon-row">
        <button class="btn" :disabled="splashBusy || !project.root" @click="pickAppSplash">
          {{ splashBusy ? "处理中…" : "🖼️ 选择 PNG 设为启动屏" }}
        </button>
        <span v-if="splashMsg" class="msg" :class="{ err: splashMsgErr }">{{ splashMsg }}</span>
      </div>
      <div v-if="splashResult" class="icon-result">
        <span class="ir-label">已写入：</span>
        <code class="ir-path">{{ splashResult.pngPath }}</code>
        <span class="ir-meta">{{ (splashResult.bytes / 1024).toFixed(1) }} KB</span>
      </div>
    </details>

    <details class="panel" v-show="activeTab === 'ship'">
      <summary class="panel-head">
        <span class="caret">▸</span>
        🚀 发布配置
      </summary>
      <p class="note">
        「构建产物」里的 exe / apk 可一键发布到 Gitee / GitHub Release。
        Token 只保存在本机 <code>%APPDATA%/WebToExeLhm/publish.json</code>，不会上传任何地方。
      </p>
      <div class="pub-form">
        <div class="pf-row">
          <label class="pf-label">平台</label>
          <select v-model="publishCfg.platform" class="pf-select">
            <option value="gitee">Gitee</option>
            <option value="github">GitHub</option>
          </select>
        </div>
        <div class="pf-row">
          <label class="pf-label">Access Token</label>
          <input
            v-model="publishCfg.token"
            type="password"
            class="pf-input"
            placeholder="私人访问令牌（Gitee 私人令牌 / GitHub PAT）"
            spellcheck="false"
            autocomplete="off"
          />
        </div>
        <div class="pf-row">
          <label class="pf-label">默认仓库</label>
          <input
            v-model="publishCfg.repo"
            class="pf-input"
            placeholder="owner/name，例如 WebToExeLhm/min-gw"
            spellcheck="false"
            @keyup.enter="savePublishCfg"
          />
        </div>
        <div class="pf-foot">
          <button class="btn" :disabled="publishSaving" @click="savePublishCfg">
            {{ publishSaving ? "保存中…" : "保存发布配置" }}
          </button>
          <span v-if="publishMsg" class="msg" :class="{ err: publishMsgErr }">{{ publishMsg }}</span>
        </div>
      </div>
    </details>

    <details class="panel" v-show="activeTab === 'maintain'">
      <summary class="panel-head">
        <span class="caret">▸</span>
        🧬 @Evo 自进化引擎
        <span class="panel-sub">学会你的偏好 · 把问题上报到 Gitee 反馈仓库</span>
      </summary>

      <!-- ====== 上半：@Evo 学会的偏好规则 ====== -->
      <div class="mem-block evo-block">
        <div class="mem-head">
          <strong>🧠 @Evo 学会的偏好规则（{{ evoLearnedPrefs.length }}）</strong>
          <div class="evo-controls">
            <span v-if="evoCooldownSec() > 0" class="evo-cooldown">
              冷却 {{ evoCooldownSec() }}s · 轮次进度 {{ evoTurnProgress() }}/5
            </span>
            <button class="btn mini primary" :disabled="evoBusy" @click="runEvoNow">
              {{ evoBusy ? "🧠 自省中…" : "🔄 立即自省" }}
            </button>
          </div>
        </div>
        <p class="evo-note">
          @Evo 是平台的自进化引擎：每 5 轮对话或构建成功后，<b>静默调用免费模型池</b>
          分析近期对话与操作日志，提炼出你<b>稳定的偏好</b>（如「偏好 C++ 技术栈」「赛博朋克 UI」）。
          主脑写代码时会自动把这些偏好注入系统提示词，不再需要你每次重复。
          <span class="evo-meta">
            已应用自进化修复 <b>{{ evoMetrics.stats.applied }}</b> 次，
            成功率 <b>{{ evoMetrics.repairSuccessRate }}%</b>，
            沉淀踩坑 <b>{{ evoMetrics.stats.fixWrites }}</b> 条。
          </span>
        </p>
        <div v-if="evoLearnedPrefs.length" class="mem-list">
          <div v-for="p in evoLearnedPrefs" :key="p.key" class="mem-row evo-row">
            <span class="mem-key evo-key">{{ p.key }}</span>
            <span class="mem-val evo-val">{{ p.value }}</span>
            <span class="mem-ts">{{ fmtTs(p.ts) }}</span>
            <button class="btn mini" :disabled="!!memBusy" @click="startEditPref(p.key, p.value)">✎</button>
            <button
              class="btn mini danger"
              :disabled="!!memBusy"
              @click="onRemovePref(p.key)"
            >{{ memBusy === `pref:${p.key}` ? "…" : "删" }}</button>
          </div>
        </div>
        <p v-else class="mem-empty">
          @Evo 还没提炼出偏好。聊 5 轮以上 / 完成一次构建，AI 会自动开始学习你的习惯。
        </p>
        <p v-if="evoMsg" class="evo-msg">{{ evoMsg }}</p>
      </div>

      <!-- ====== 下半：Gitee 反馈仓库上报 ====== -->
      <hr class="evo-divider" />
      <p class="note">
        编译 / 抓取 / 插件失败时会自动采集一条<b>已脱敏</b>的问题报告（路径、邮箱、IP、长串全部替换），
        只保存在本机 <code>%APPDATA%/WebToExeLhm/reports_pending.json</code>。
        上传通道已预置你的 Gitee 反馈仓库 <code>liuhongming88/WebToExeLhm-reports</code>，
        填好 <b>Personal Access Token</b>（只要 contents 写权限）就能一键上报。
      </p>

      <!-- 反馈仓库配置 -->
      <div class="fed-cfg">
        <label class="fed-cfg-label">🔐 Gitee 个人令牌（Token）</label>
        <div class="fed-cfg-row">
          <input
            v-model="fedToken"
            class="fed-input"
            type="password"
            placeholder="粘贴你的 Gitee PAT（只要 contents 写权限）"
            spellcheck="false"
          />
          <button class="btn" :disabled="fedSaving" @click="saveFedConfig">
            {{ fedSaving ? "保存中…" : "💾 保存配置" }}
          </button>
        </div>
        <p class="fed-tip">
          目标仓库：<code>liuhongming88/WebToExeLhm-reports</code> @ gitee.com ·
          令牌权限只需勾选 <b>projects:contents (write)</b>，可随时吊销轮换。
          报告已自动脱敏（路径/邮箱/IP/长 token 全部替换），绝不上传真实机器信息。
        </p>
      </div>

      <div class="icon-row">
        <span class="msg">
          待发送：<b>{{ federation.status.pending }}</b> 条 · 通道：{{
            federation.status.configured
              ? "✅ 已配置，填好 token 就能上报"
              : federation.status.enabled
                ? "📝 已启用，还缺 token"
                : "❌ 未启用"
          }}
        </span>
        <button class="btn" :disabled="fedBusy || !federation.status.pending" @click="flushFedReports">
          📤 立即上报
        </button>
        <button class="btn" :disabled="fedBusy || !federation.status.pending" @click="clearFedReports">
          🗑️ 清空本地
        </button>
        <span v-if="fedMsg" class="msg" :class="{ err: fedMsgErr }">{{ fedMsg }}</span>
      </div>
    </details>

    <details class="panel" v-show="activeTab === 'env'">
      <summary class="panel-head">
        <span class="caret">▸</span>
        环境体检
      </summary>
      <EnvHealthPanel />
    </details>

    <details class="panel" v-show="activeTab === 'env'">
      <summary class="panel-head">
        <span class="caret">▸</span>
        工具链
      </summary>
      <ToolchainCard />
      <p class="note size">
        toolchains/ 占用：{{ sizeText(usage?.toolchainBytes) }}
        <span class="help" title="这是用于编译 C++ 的 MinGW 本地环境，请勿随意卸载，否则下次编译需重新下载。">[?]</span>
      </p>
    </details>

    <details class="panel" v-show="activeTab === 'maintain'">
      <summary class="panel-head">
        <span class="caret">▸</span>
        循环内核（L6 · 任务级预算）
      </summary>
      <L6KernelCard />
    </details>



    <details class="panel" v-show="activeTab === 'models'">
      <summary class="panel-head">
        <span class="caret">▸</span>
        AI 报错自动修复（智能副驾）
      </summary>
      <div class="brain-card">
        <div class="bc-head">
          <span class="bc-title">AI 报错自动修复</span>
          <div class="bc-badges">
            <span class="gw-state" :class="{ on: gatewayOnline === true }">
              {{
                gatewayOnline === null
                  ? "⚪ 检测本地网关中…"
                  : gatewayOnline
                    ? "✅ 本地网关已连接"
                    : "⚪ 未检测到本地网关"
              }}
            </span>
            <span class="bc-state" :class="{ on: brain.enabled }">
              {{ brainLoading ? "读取中…" : brain.enabled ? "已开启" : "未开启" }}
            </span>
          </div>
        </div>
        <p class="bc-main">代码出错时自动帮你修好，不用自己看懂报错。</p>
        <p class="bc-sub">
          {{
            brainLoading
              ? "正在读取配置…"
              : brain.engine === "api"
                ? `极速模式：使用 API 修复（${brain.model || "默认模型"}）`
                : "免费模式：网页 AI 修复，失败时自动用本地 8787 网关兜底（免 Key）"
          }}
        </p>

        <!-- 大模型平台 API 配置：解锁极客保险箱后直接可见（预置智谱 GLM/硅基流动/阿里云百炼/DeepSeek，填 Key 即可；也支持自定义地址+Key+模型） -->
        <p class="bc-tip">
          大模型平台 API 配置：预置 <b>智谱 GLM / 硅基流动 / 阿里云百炼 / DeepSeek</b> 填 Key 即可，
          也可<b>自定义</b>地址 + Key + 模型。
        </p>
        <div class="bc-adv-body">
          <BrainCard @saved="onBrainSaved" />
        </div>
      </div>
    </details>

    <details class="panel" v-show="activeTab === 'models'">
      <summary class="panel-head">
        <span class="caret">▸</span>
        模型战绩
      </summary>
      <ModelLeaderboard />
    </details>

    <div class="cat-title" v-show="activeTab === 'maintain'"><span>运行与维护</span></div>

    <details class="panel" v-show="activeTab === 'maintain'">
      <summary class="panel-head">
        <span class="caret">▸</span>
        历史记录
      </summary>
      <p class="note">
        执行日志自动保存到 <code>%APPDATA%/WebToExeLhm/logs</code>，按天一个文件，重启不丢失。
      </p>
      <button class="btn" @click="openLogs">打开日志目录</button>
    </details>

    <details class="panel" v-show="activeTab === 'maintain'">
      <summary class="panel-head">
        <span class="caret">▸</span>
        本地缓存
      </summary>
      <p class="note">
        下载的工具链压缩包与解压中转文件存放在 <code>%APPDATA%/WebToExeLhm/cache</code>，
        已安装工具链不受影响。
      </p>
      <p class="note size">cache/ 占用：{{ sizeText(usage?.cacheBytes) }}</p>
      <button class="btn" :disabled="clearing" @click="clearCache">
        {{ clearing ? "清理中…" : "一键清理缓存" }}
      </button>
      <span v-if="cacheMsg" class="msg">{{ cacheMsg }}</span>
    </details>

    <details class="panel" v-show="activeTab === 'maintain'">
      <summary class="panel-head">
        <span class="caret">▸</span>
        安装目录
      </summary>
      <p class="dir">
        %APPDATA%/WebToExeLhm/<br />
        ├─ toolchains/（已安装工具链 + installed.json）<br />
        └─ cache/（下载 / 解压临时目录）
      </p>
      <p class="note">不写系统目录、不写 PATH、不改注册表。</p>
    </details>

    <!-- 第二战 dsh-mnemon：记忆库面板（查看偏好/踩坑/环境，删除/编辑/一键清空） -->
    <details class="panel" v-show="activeTab === 'maintain'">
      <summary class="panel-head">
        <span class="caret">▸</span>
        🧠 记忆库（{{ memory.env.length + memory.prefs.length + memory.fixes.length }}）
      </summary>
      <p class="note">
        主脑长期记忆：环境经验（已部署库路径）、用户偏好（UI 风格 / 常用参数）、踩坑修复（报错 → 解决方案）。
        错误记忆可手动删除或一键清空，防止主脑记错东西。
      </p>

      <!-- 项目记忆：按项目隔离的事实，可逐条撤销 / 全部忘掉 -->
      <div class="mem-block">
        <div class="mem-head">
          <strong>📌 项目记忆（{{ projectFactRows.length }}）</strong>
          <button
            class="btn mini danger"
            :disabled="!!memBusy || !project.root || !projectFactRows.length"
            @click="onForgetProjectAll"
          >{{ memBusy === "fact:all" ? "撤销中…" : "忘掉本项目" }}</button>
        </div>
        <p v-if="!project.root" class="mem-empty">当前未打开项目，项目记忆按项目目录隔离。</p>
        <p v-else-if="!projectFactRows.length" class="mem-empty">本项目还没有沉淀事实。</p>
        <div v-else class="mem-list">
          <div v-for="f in projectFactRows" :key="f.key" class="mem-row">
            <span class="mem-key">{{ f.label }}</span>
            <span class="mem-val">{{ f.value }}</span>
            <button
              class="btn mini"
              :disabled="!!memBusy"
              @click="onForgetProjectFact(f.key)"
            >{{ memBusy === `fact:${f.key}` ? "…" : "撤销" }}</button>
          </div>
        </div>
      </div>

      <!-- 意图自检：冻结语料，零模型，验证「平台有没有先听懂」 -->
      <div class="mem-block">
        <div class="mem-head">
          <strong>🎯 意图自检（零模型）</strong>
          <button class="btn mini primary" @click="runIntentCheck">
            {{ intentReport ? "重跑" : "跑一遍" }}
          </button>
        </div>
        <p class="note">
          用冻结语料检查平台是否先听懂：语言 / 交付形态 / 交付物 / 是否该澄清 / 契约验收项覆盖率。
          不调模型、不联网。
        </p>
        <p v-if="intentMsg" class="note intent-summary">{{ intentMsg }}</p>
        <p class="note">考卷指纹：{{ intentHash }}</p>
        <ul v-if="intentReport && intentReport.misses.length" class="intent-misses">
          <li v-for="m in intentReport.misses" :key="m.id">
            <b>{{ m.id }}</b>：{{ m.misses.join("；") }}
          </li>
        </ul>
      </div>

      <!-- 用户偏好 -->
      <div class="mem-block">
        <div class="mem-head">
          <strong>👤 用户偏好（{{ memory.prefs.length }}）</strong>
          <button class="btn mini" :disabled="!!memBusy" @click="onClearMem('prefs')">清空</button>
        </div>
        <div v-if="memory.prefs.length" class="mem-list">
          <div v-for="p in memory.prefs" :key="p.key" class="mem-row">
            <template v-if="editPrefKey === p.key">
              <input
                v-model="editPrefVal"
                class="mem-edit"
                spellcheck="false"
                @keyup.enter="saveEditPref"
              />
              <button class="btn mini primary" :disabled="!!memBusy" @click="saveEditPref">✓</button>
              <button class="btn mini" @click="editPrefKey = ''">✕</button>
            </template>
            <template v-else>
              <span class="mem-key">{{ p.key }}</span>
              <span class="mem-val">{{ p.value }}</span>
              <span class="mem-ts">{{ fmtTs(p.ts) }}</span>
              <button class="btn mini" :disabled="!!memBusy" @click="startEditPref(p.key, p.value)">✎ 编辑</button>
              <button
                class="btn mini danger"
                :disabled="!!memBusy"
                @click="onRemovePref(p.key)"
              >{{ memBusy === `pref:${p.key}` ? "…" : "删" }}</button>
            </template>
          </div>
        </div>
        <p v-else class="mem-empty">暂无偏好记忆。</p>
      </div>

      <!-- 踩坑修复 -->
      <div class="mem-block">
        <div class="mem-head">
          <strong>🐛 踩坑修复（{{ memory.fixes.length }}）</strong>
          <button class="btn mini" :disabled="!!memBusy" @click="onClearMem('fixes')">清空</button>
        </div>
        <div v-if="memory.fixes.length" class="mem-list">
          <div v-for="f in memory.fixes" :key="f.error" class="mem-row">
            <span class="mem-key err">{{ f.error }}</span>
            <span class="mem-val fix">{{ f.fix }}</span>
            <span class="mem-ts">{{ fmtTs(f.ts) }}</span>
            <button
              class="btn mini danger"
              :disabled="!!memBusy"
              @click="onRemoveFix(f.error)"
            >{{ memBusy === `fix:${f.error}` ? "…" : "删" }}</button>
          </div>
        </div>
        <p v-else class="mem-empty">暂无踩坑记忆。</p>
      </div>

      <!-- 环境经验 -->
      <div class="mem-block">
        <div class="mem-head">
          <strong>📂 环境经验（{{ memory.env.length }}）</strong>
          <button class="btn mini" :disabled="!!memBusy" @click="onClearMem('env')">清空</button>
        </div>
        <div v-if="memory.env.length" class="mem-list">
          <div v-for="e in memory.env" :key="e.lib" class="mem-row">
            <span class="mem-key">{{ e.lib }}</span>
            <span class="mem-val path">{{ e.path }}</span>
            <span class="mem-ts">{{ fmtTs(e.ts) }}</span>
            <button
              class="btn mini danger"
              :disabled="!!memBusy"
              @click="onRemoveEnv(e.lib)"
            >{{ memBusy === `env:${e.lib}` ? "…" : "删" }}</button>
          </div>
        </div>
        <p v-else class="mem-empty">暂无环境经验。</p>
      </div>

      <div class="mem-foot">
        <button class="btn danger" :disabled="!!memBusy" @click="onClearMem('all')">
          {{ memBusy === "clear:all" ? "清空中…" : "⚠ 一键清空全部记忆" }}
        </button>
        <span v-if="memMsg" class="msg">{{ memMsg }}</span>
      </div>
    </details>

    <details class="panel" v-show="activeTab === 'maintain'">
      <summary class="panel-head">
        <span class="caret">▸</span>
        🔄 检查更新与智能体
      </summary>
      <div class="update-row">
        <button class="btn" :disabled="updateState === 'checking'" @click="checkUpdate">
          {{ updateState === "checking" ? "🔄 检查中…" : "🔄 检查更新" }}
        </button>
        <span v-if="updateState === 'none'" class="update-ok">✅ 当前已是最新版本</span>
        <span v-if="updateState === 'error'" class="update-err" :title="updateErr">
          检查失败：{{ updateErr }}
        </span>
      </div>
      <div class="agent-name-row">
        <label class="an-label">智能体名称</label>
        <input
          v-model="agentNameDraft"
          class="an-input"
          maxlength="20"
          placeholder="WebToExeLhm"
          spellcheck="false"
          @keyup.enter="saveAgentName"
        />
        <button class="btn" @click="saveAgentName">保存</button>
        <button class="btn ghost" @click="agentNameDraft = 'WebToExeLhm'; agentName.reset(); toast.push('已恢复默认名称')">
          恢复默认
        </button>
      </div>
      <p class="note">智能体名称用于控制台 ORCHESTRATOR / ROUTER 标签显示，首次安装时可在引导页命名，留空默认 WebToExeLhm。</p>
    </details>

    <div class="cat-title" v-show="activeTab === 'advanced'"><span>极客调试</span></div>

    <details class="panel" v-if="vaultUnlocked" v-show="activeTab === 'advanced'">
      <summary class="panel-head">
        <span class="caret">▸</span>
        🧰 核心开发者工具
      </summary>
      <p class="note">
        用当前源码重新打包平台自身（执行 <code>npx tauri build</code>），产物在
        <code>src-tauri/target/release/bundle/</code>。耗时较长，期间请勿重复点击。
      </p>
      <div class="dev-actions">
        <button class="btn primary" :disabled="pkgRunning" @click="startPackageSelf">
          {{ pkgRunning ? "📦 打包中…" : "📦 打包当前项目 (自举)" }}
        </button>
        <button
          class="btn boot-update"
          :disabled="pkgRunning || updApplying"
          @click="applyBootstrapUpdate"
        >
          {{ updApplying ? "🚀 正在重启并覆盖安装…" : "🚀 一键重启并应用更新" }}
        </button>
      </div>
      <span v-if="updMsg" class="msg dev-msg" :class="{ err: updMsg.startsWith('更新失败') }">
        {{ updMsg }}
      </span>
    </details>

    <details class="panel" v-if="vaultUnlocked" v-show="activeTab === 'advanced'">
      <summary class="panel-head">
        <span class="caret">▸</span>
        🐛 开发者自举模式
      </summary>
      <p class="note">
        开启后，左侧执行日志区会出现 <code>🐛 捕获报错并修复</code> 按钮：一键把最近报错日志
        交给副大脑分析，自动生成修复补丁、备份原文件为 <code>.bak</code> 并重新编译；编译失败自动回滚。
        需先绑定平台自身源码目录（通常指向 <code>.../WebUI编译器/app</code>）。
      </p>
      <div class="pub-form">
        <div class="pf-row">
          <label class="pf-label">自举模式</label>
          <label class="boot-switch">
            <input
              type="checkbox"
              :checked="bootstrap.config.enabled"
              :disabled="bootSaving"
              @change="toggleBootstrap"
            />
            <span>{{ bootstrap.config.enabled ? "已开启" : "已关闭" }}</span>
          </label>
        </div>
        <div class="pf-row">
          <label class="pf-label">源码目录</label>
          <div class="boot-source">
            <code class="boot-path">{{ bootstrap.config.sourceRoot || "（未绑定）" }}</code>
            <button class="btn" :disabled="bootSaving" @click="bindBootstrapSource">
              📂 绑定当前源码目录
            </button>
          </div>
        </div>
        <div class="pf-foot">
          <span v-if="bootMsg" class="msg" :class="{ err: bootMsgErr }">{{ bootMsg }}</span>
        </div>
      </div>
    </details>
    </div><!-- /vault-reveal -->

    <!-- 软件功能引导：头部「功能引导」按钮打开 -->
    <FeatureGuide v-model:open="guideOpen" />

    <!-- SystemMatrix 数据大屏：顶部「关于 WebToExeLhm」按钮唤起，v-model:visible 控制显隐 -->
    <SystemMatrix v-model:visible="showMatrix" :version="appInfo?.version" />

    <!-- 自举打包实时日志 -->
    <div v-if="pkgModalOpen" class="pkg-mask" @click="closePkgModal">
      <div class="pkg-modal" @click.stop>
        <div class="pkg-title">
          📦 打包当前项目（自举）
          <span v-if="pkgRunning" class="pkg-spin">运行中…</span>
        </div>
        <div class="pkg-sub">正在调用 npx tauri build，日志实时刷新；完成后可关闭本窗口。</div>
        <pre class="pkg-log">{{ pkgLines.length ? pkgLines.join("\n") : "等待打包输出…" }}</pre>
        <div v-if="pkgStatusText" class="pkg-result" :class="pkgStatus">{{ pkgStatusText }}</div>
        <div class="pkg-actions">
          <button class="btn" :disabled="pkgRunning" @click="closePkgModal">
            {{ pkgRunning ? "打包中，请稍候" : "关闭" }}
          </button>
        </div>
      </div>
    </div>

    <!-- 新版本弹窗：版本号 + 更新日志 + 下载安装进度 -->
    <div v-if="pendingUpdate" class="update-mask" @click="closeUpdate">
      <div class="update-modal" @click.stop>
        <div class="um-title">🎉 发现新版本 v{{ updateVersion }}</div>
        <div v-if="updateNotes" class="um-notes">{{ updateNotes }}</div>
        <div v-else class="um-notes muted">（无更新日志）</div>
        <div v-if="installing" class="um-progress">
          <div class="um-bar"><i :style="{ width: installPct + '%' }"></i></div>
          <span class="um-pct">{{ installPct }}%（下载并安装中，完成后将自动重启…）</span>
        </div>
        <div class="um-actions">
          <button class="btn" :disabled="installing" @click="closeUpdate">稍后再说</button>
          <button class="btn primary" :disabled="installing" @click="installUpdate">
            {{ installing ? "安装中…" : "⬇ 下载并安装" }}
          </button>
        </div>
      </div>
    </div>
    <!-- 第三方环境配置向导 -->
    <div v-if="envWizardOpen && currentWizardMeta()" class="env-mask" @click="envWizardOpen = false">
      <div class="env-modal" @click.stop>
        <div class="em-title">🧩 配置 {{ currentWizardMeta()?.name }}</div>
        <div class="em-desc">{{ currentWizardMeta()?.hint }}</div>
        <div class="em-actions">
          <button class="btn" @click="openEnvUrl(currentWizardMeta()?.url || '')">
            {{ currentWizardMeta()?.urlLabel }}
          </button>
        </div>
        <div class="em-field">
          <label class="em-label">安装路径：</label>
          <input
            v-model="envWizardPath"
            class="em-input"
            :placeholder="currentWizardMeta()?.placeholder"
            spellcheck="false"
            @keyup.enter="saveEnvWizard"
          />
          <div v-if="envWizardErr" class="em-err">{{ envWizardErr }}</div>
          <div v-if="envWizardTip" class="em-tip">{{ envWizardTip }}</div>
        </div>
        <div class="em-footer">
          <button class="btn" :disabled="envWizardSaving" @click="envWizardOpen = false">取消</button>
          <button class="btn primary" :disabled="envWizardSaving" @click="saveEnvWizard">
            {{ envWizardSaving ? "校验中…" : "保存并校验" }}
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* 与扩展中心 .ext-modal 完全同款：1320px 宽、#1e1e1e 底、14px 圆角、#374151 边框、外投影。
   字号放大用的是 html zoom，逻辑视口会缩成 100vw / ui-scale，所以宽高必须同比例收敛，否则右侧被裁。 */
.settings {
  width: min(1320px, calc(100vw / var(--ui-scale, 1) - 32px));
  max-width: none;
  height: calc(100vh / var(--ui-scale, 1) - 52px);
  /* 兜底：任何档位下都不允许超过视口（低缩放档曾把头部按钮顶出屏幕，导致「关不掉」） */
  max-height: calc(calc(100vh / var(--ui-scale, 1)) - 56px);
  margin: 8px auto;
  padding: 14px 18px 24px;
  background: #1e1e1e;
  border: 1px solid #374151;
  border-radius: 14px;
  box-shadow: 0 20px 64px rgba(0, 0, 0, 0.6);
  color: #e5e7eb;
  overflow: auto;
}

/* ===== 设置页头部（与扩展中心 .ext-head 统一：扁平一行，图标 + 标题 + 副标题 + 右侧按钮） ===== */
/* 吸顶：内容再长也滚不走进出口，保证「返回工作台 / 数据大屏 / 功能引导」永远点得到 */
.settings-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 0 0 10px;
  flex-shrink: 0;
  position: sticky;
  top: -14px;
  z-index: 3;
  background: #1e1e1e;
}
.sh-title {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
}
.sh-ico { font-size: 16px; }
.sh-title h2 {
  margin: 0;
  font-size: 15px;
  font-weight: 700;
  color: #f3f4f6;
  white-space: nowrap;
  flex-shrink: 0;
}
.sh-sub {
  font-size: 11px;
  color: #9ca3af;
  min-width: 0;
  flex: 1 1 auto;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sh-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}
.sh-ver {
  font-size: 11px;
  color: #9ca3af;
  padding: 2px 8px;
  border: 1px solid #374151;
  border-radius: 6px;
}
.sh-btn,
.sh-home {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 28px;
  padding: 0 10px;
  border-radius: 6px;
  border: 1px solid #374151;
  background: transparent;
  color: #9ca3af;
  font-size: 12px;
  cursor: pointer;
  transition: all 0.15s;
  text-decoration: none;
  white-space: nowrap;
}
.sh-btn:hover,
.sh-home:hover {
  color: #e5e7eb;
  border-color: #4b5563;
  background: rgba(255, 255, 255, 0.05);
}

/* ===== 设置页顶部 Tab 导航（与扩展中心 .ext-tabs 统一：图标+文字、紫色渐变激活态） ===== */
.settings-tabs {
  display: flex;
  gap: 6px;
  margin-bottom: 18px;
  padding: 0 0 10px;
  border-bottom: 1px solid rgba(55, 65, 81, 0.6);
  overflow-x: auto;
  overscroll-behavior-x: contain;
  scrollbar-width: thin;
}
.settings-tab {
  flex-shrink: 0;
  min-width: 0;
  max-width: none;
  overflow: hidden;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 7px 10px;
  border: 1px solid transparent;
  border-radius: 8px;
  background: transparent;
  color: #9ca3af;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  transition: all 0.15s;
  white-space: nowrap;
}
.settings-tab-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.settings-tab:hover {
  color: #e5e7eb;
  background: rgba(255, 255, 255, 0.05);
}
.settings-tab.active {
  color: #fff;
  background: linear-gradient(90deg, rgba(139, 92, 246, 0.28), rgba(217, 70, 239, 0.2));
  border-color: rgba(139, 92, 246, 0.55);
}
.settings-tab-ico {
  font-size: 14px;
  line-height: 1;
}
/* 用户放大字号（主题用 CSS zoom 整体缩放）时：Tab 只留图标，标签不显示，避免中文被 zoom 撑爆 */
.settings-tabs.tabs-icon-only .settings-tab {
  padding: 7px 9px;
}
.settings-tabs.tabs-icon-only .settings-tab-label {
  display: none;
}

/* 顶层分组按钮：默认全局只露「普通设置 / 极客高级设置」两个，比子分页 Tab 更醒目 */
.settings-groups {
  display: flex;
  gap: 8px;
  margin-bottom: 10px;
}
.settings-group-btn {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 9px 18px;
  border: 1px solid rgba(55, 65, 81, 0.7);
  border-radius: 10px;
  background: rgba(255, 255, 255, 0.03);
  color: #9ca3af;
  font-size: 13px;
  font-weight: 700;
  cursor: pointer;
  transition: all 0.15s;
  white-space: nowrap;
}
.settings-group-btn:hover {
  color: #e5e7eb;
  border-color: rgba(139, 92, 246, 0.45);
  background: rgba(255, 255, 255, 0.06);
}
.settings-group-btn.active {
  color: #fff;
  background: linear-gradient(90deg, rgba(139, 92, 246, 0.32), rgba(217, 70, 239, 0.22));
  border-color: rgba(139, 92, 246, 0.6);
  box-shadow: 0 0 12px rgba(139, 92, 246, 0.25);
}
.sg-ico {
  font-size: 15px;
  line-height: 1;
}
.sg-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* ===== 第二战 dsh-mnemon：记忆库面板 ===== */
.mem-block { margin-top: 12px; padding-top: 10px; border-top: 1px dashed var(--border-color, #333); }
.mem-block:first-of-type { border-top: none; padding-top: 0; }
.mem-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.mem-head strong { font-size: 13px; color: var(--text-main, #e8e8e8); }
.mem-list { display: flex; flex-direction: column; gap: 5px; margin-top: 8px; max-height: 260px; overflow-y: auto; }
.mem-row {
  display: flex; align-items: center; gap: 8px; padding: 6px 8px;
  border: 1px solid var(--border-color, #333); border-radius: 6px;
  background: var(--bg-base, #1a1a22); font-size: 12px;
}
.mem-key { flex-shrink: 0; max-width: 40%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: #4fc1ff; font-family: Consolas, monospace; }
.mem-key.err { color: #e74c3c; }
.mem-val { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: #d4d4d4; }
.mem-val.fix { color: #2ecc71; }
.mem-val.path { color: #d4d4d4; font-family: Consolas, monospace; font-size: 11px; }
.mem-ts { flex-shrink: 0; font-size: 10px; color: #777; }
.mem-edit { flex: 1; min-width: 0; padding: 4px 8px; border: 1px solid #007acc; border-radius: 4px; background: #14141a; color: #fff; font-size: 12px; outline: none; }
.mem-empty { margin: 8px 0 0; font-size: 11.5px; color: #666; }
.mem-foot { display: flex; align-items: center; gap: 12px; margin-top: 14px; }
.intent-summary { color: #4fc1ff; font-family: Consolas, monospace; word-break: break-all; }
.intent-misses { margin: 8px 0 0; padding-left: 18px; font-size: 11.5px; line-height: 1.7; color: #ff9d7a; }
.btn.mini { padding: 3px 8px; font-size: 11px; }
.btn.mini.primary { background: #007acc; border-color: #007acc; color: #fff; }
.btn.mini.danger:hover:not(:disabled) { border-color: #e74c3c; color: #e74c3c; }
.btn.danger { border-color: #e74c3c; color: #e74c3c; }
.btn.danger:hover:not(:disabled) { background: rgba(231, 76, 60, 0.14); color: #ff6b5e; }

/* ===== @Evo · AI 学会的偏好规则 ===== */
.evo-block {
  margin-top: 12px; padding: 12px 14px;
  border: 1px solid rgba(79, 193, 255, 0.25);
  border-radius: 8px;
  background: linear-gradient(135deg, rgba(79, 193, 255, 0.06) 0%, rgba(155, 89, 182, 0.04) 100%);
}
.evo-controls { display: flex; align-items: center; gap: 10px; }
.evo-cooldown {
  font-size: 10.5px; color: #888; font-family: Consolas, monospace;
  padding: 2px 6px; background: rgba(255,255,255,0.04); border-radius: 4px;
}
.evo-note {
  font-size: 11.5px; color: #9aa0a6; line-height: 1.6;
  margin: 6px 0 2px; padding: 6px 10px;
  background: rgba(79, 193, 255, 0.06); border-radius: 6px; border-left: 2px solid #4fc1ff;
}
.evo-note b { color: #4fc1ff; }
.evo-meta {
  display: inline-block; margin-top: 4px; padding: 2px 8px;
  font-size: 10px; color: #666;
  background: rgba(255,255,255,0.04); border-radius: 4px;
}
.evo-meta b { color: #d4d4d4; font-weight: 600; }
.evo-row { border-color: rgba(79, 193, 255, 0.25); background: rgba(79, 193, 255, 0.05); }
.evo-key { color: #4fc1ff; font-weight: 600; }
.evo-val { color: #a8d8ea; }
.evo-msg { margin: 6px 0 0; font-size: 11px; color: #4fc1ff; }

/* ===== 分类标题：分组之间的细标题 + 渐隐分隔线 ===== */
.cat-title {
  display: flex; align-items: center; gap: 10px;
  margin: 22px 0 10px;
  font-size: 11.5px; font-weight: 700; letter-spacing: 1px;
  color: var(--text-muted);
}
.cat-title::after {
  content: ""; flex: 1; height: 1px;
  background: linear-gradient(90deg, color-mix(in srgb, var(--accent) 45%, transparent), transparent);
}
.cat-title:first-of-type { margin-top: 4px; }

/* ===== 界面字号（D7） ===== */
.font-panel { display: flex; flex-direction: column; gap: 8px; }
.font-row { display: flex; align-items: center; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
.font-label { font-size: 13px; font-weight: 600; color: var(--text-main); }
.font-label small { display: block; margin-top: 3px; font-size: 11.5px; font-weight: 400; color: var(--text-muted); }
.font-btns { display: flex; gap: 6px; }
.font-btn {
  display: flex; flex-direction: column; align-items: center; gap: 1px;
  min-width: 58px; padding: 6px 10px; border-radius: 8px; cursor: pointer;
  border: 1px solid var(--border-color); background: var(--bg-elevated); color: var(--text-main);
  transition: border-color 0.16s ease, background 0.16s ease;
}
.font-btn b { font-size: 13px; }
.font-btn span { font-size: 10.5px; color: var(--text-muted); }
.font-btn:hover { border-color: color-mix(in srgb, var(--accent) 55%, transparent); }
.font-btn.active { border-color: var(--accent); background: color-mix(in srgb, var(--accent) 16%, transparent); color: #7fb0ff; }
.font-tip { margin: 0; font-size: 11.5px; color: var(--text-muted); }

/* ===== 主题色（客户自选强调色） ===== */
.theme-color-row { margin-top: 14px; padding-top: 14px; border-top: 1px dashed var(--border-color); }
/* 剪贴板侦测开关：默认灰（关），点开变蓝（开），比 checkbox 更容易看清 */
.clip-watch-btn {
  flex-shrink: 0; min-width: 84px; height: 30px; padding: 0 12px;
  border-radius: 999px; border: 1px solid var(--border-color);
  background: transparent; color: var(--text-muted);
  font-size: 12px; cursor: pointer;
}
.clip-watch-btn.on {
  border-color: var(--accent);
  background: color-mix(in srgb, var(--accent) 18%, transparent);
  color: var(--accent);
}
.accent-swatches { display: flex; gap: 6px; flex-wrap: wrap; }
.accent-dot {
  display: flex; align-items: center; gap: 6px;
  padding: 5px 9px 5px 6px; border-radius: 999px; cursor: pointer;
  border: 1px solid var(--border-color); background: var(--bg-elevated); color: var(--text-muted);
  transition: border-color 0.16s ease, color 0.16s ease, background 0.16s ease;
}
.accent-dot .dot {
  width: 14px; height: 14px; border-radius: 50%;
  background: var(--dot); box-shadow: 0 0 0 1px rgba(255, 255, 255, 0.12) inset;
}
.accent-dot .dot-label { font-size: 11.5px; }
.accent-dot:hover { color: var(--text-main); border-color: var(--dot); }
.accent-dot.active {
  border-color: var(--dot); color: var(--text-main);
  background: color-mix(in srgb, var(--dot) 18%, transparent);
}
.accent-dot.active .dot { box-shadow: 0 0 0 2px color-mix(in srgb, var(--dot) 55%, transparent); }

/* ===== 折叠面板：卡片化，悬停亮蓝描边，展开加投影 ===== */
.panel {
  margin-bottom: 10px; padding: 12px 14px;
  border: 1px solid var(--border-color); border-radius: 12px;
  background: var(--bg-panel);
  transition: border-color 0.18s ease, box-shadow 0.18s ease;
}
.panel:hover { border-color: color-mix(in srgb, var(--accent) 40%, transparent); }
.panel[open] { border-color: color-mix(in srgb, var(--accent) 50%, transparent); box-shadow: 0 8px 24px rgba(0, 0, 0, 0.22); }
/* 保险箱内部嵌套的卡片用更深的底色，形成层次 */
.panel .panel { background: var(--bg-base); }
.panel summary.panel-head {
  display: flex; align-items: center; gap: 8px; width: 100%;
  list-style: none; cursor: pointer; user-select: none; text-align: left;
  padding: 2px 0; margin: 0; background: transparent; border: none;
  font-size: 13px; font-weight: 600; color: var(--text-main);
  transition: color 0.15s;
}
.panel summary.panel-head::-webkit-details-marker { display: none; }
.panel summary.panel-head::marker { content: ""; }
.panel summary.panel-head:hover { color: var(--accent); }
.panel-sub {
  margin-left: auto; font-size: 11px; font-weight: 400;
  color: var(--text-sub); opacity: 0.75;
}
/* 自进化引擎内部 @Evo 与联邦上报之间的分隔线 */
.evo-divider {
  border: none; border-top: 1px dashed rgba(79, 193, 255, 0.25);
  margin: 16px 0 12px;
}
.panel .panel-title {
  font-size: 13px; font-weight: 600; color: var(--text-main);
  transition: color 0.15s;
}
.panel summary.panel-head .caret {
  color: var(--text-muted); font-size: 11px; flex-shrink: 0;
  transition: transform 0.15s;
}
.panel[open] summary.panel-head .caret { transform: rotate(90deg); }
.panel .panel-body { margin-top: 10px; }
.panel .guide-tip { margin-left: auto; font-size: 11px; color: var(--text-muted); flex-shrink: 0; }
.panel .note, .panel .speed-list { margin-top: 2px; }
/* 展开淡入：details 原生折叠，用轻量动画补齐观感 */
.panel[open] .panel-body,
.panel[open] .guide-steps {
  animation: panelIn 0.18s ease;
}
@keyframes panelIn {
  from { opacity: 0; transform: translateY(-4px); }
  to { opacity: 1; transform: translateY(0); }
}
h2 { font-size: 13px; color: var(--text-muted); margin: 0 0 10px; font-weight: 600; }
.guide-tip { margin-left: auto; font-size: 11px; color: var(--text-muted); flex-shrink: 0; }
.guide-steps {
  display: flex; flex-direction: column; gap: 8px;
  background: var(--bg-base); border: 1px solid var(--border-color); border-left: 3px solid var(--accent);
  border-radius: 10px; padding: 12px 14px;
}
.step { display: flex; align-items: flex-start; gap: 10px; }
.step .no {
  flex-shrink: 0; width: 20px; height: 20px; line-height: 20px; text-align: center;
  border-radius: 50%; font-size: 11.5px; font-weight: 600;
  color: var(--accent); border: 1px solid var(--accent);
}
.step .txt b { font-size: 12.5px; color: var(--text-main); }
.step .txt p { margin: 2px 0 0; font-size: 12px; line-height: 1.6; color: var(--text-muted); }
.dir {
  background: var(--bg-base); border: 1px solid var(--border-color); border-radius: 6px;
  padding: 12px 14px; font-family: Consolas, monospace; font-size: 12px;
  color: var(--text-main); line-height: 1.8; margin: 0;
}
.note { font-size: 12px; color: var(--text-muted); margin: 0 0 10px; }
/* 检查更新：按钮行 + 状态提示 */
.update-row { display: flex; align-items: center; gap: 10px; margin: 10px 0 4px; }
.update-ok { font-size: 12px; color: var(--success); }
.update-err { font-size: 12px; color: #ff9c9c; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 480px; }
/* 采集引擎矩阵 */
.engine-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(240px, 1fr));
  gap: 8px;
  margin: 10px 0;
}
.engine-chip {
  display: grid;
  grid-template-columns: 8px 1fr auto;
  gap: 2px 8px;
  align-items: center;
  padding: 8px 10px;
  border: 1px solid var(--border-color);
  border-radius: 8px;
  background: var(--bg-base);
  opacity: 0.62;
}
.engine-chip.ok { opacity: 1; border-color: color-mix(in srgb, var(--success) 45%, var(--border-color)); }
.engine-dot {
  width: 7px; height: 7px; border-radius: 50%;
  background: var(--text-muted);
}
.engine-chip.ok .engine-dot { background: var(--success); box-shadow: 0 0 6px var(--success); }
.engine-name { font-size: 12.5px; font-weight: 600; color: var(--text-main); }
.engine-state { font-size: 11px; color: var(--text-muted); }
.engine-chip.ok .engine-state { color: var(--success); }
.engine-line {
  grid-column: 2 / 4; font-size: 11.5px; line-height: 1.5; color: var(--text-muted);
}
.web-test-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.web-engine-select { max-width: 180px; }
.web-test-result {
  margin-top: 10px; max-height: 260px; overflow: auto;
  background: var(--bg-base); border: 1px solid var(--border-color); border-radius: 8px;
  padding: 10px 12px; font-family: Consolas, monospace; font-size: 11.5px;
  line-height: 1.6; color: var(--text-main); white-space: pre-wrap; word-break: break-word;
}
/* 新版本弹窗 */
.update-mask {
  position: fixed; inset: 0; z-index: 100; display: flex; align-items: center; justify-content: center;
  background: rgba(0, 0, 0, 0.55);
}
.update-modal {
  width: 420px; max-width: calc(90vw / var(--ui-scale, 1)); background: var(--bg-panel); border: 1px solid var(--border-color);
  border-radius: 10px; padding: 18px 20px; display: flex; flex-direction: column; gap: 12px;
}
.um-title { font-size: 15px; font-weight: 600; color: var(--text-main); }
.um-notes {
  font-size: 12.5px; color: var(--text-main); line-height: 1.7; white-space: pre-wrap;
  max-height: 220px; overflow: auto; background: var(--bg-base);
  border: 1px solid var(--border-color); border-radius: 6px; padding: 10px 12px;
}
.um-notes.muted { color: var(--text-muted); }
.um-progress { display: flex; flex-direction: column; gap: 6px; }
.um-bar { height: 6px; border-radius: 3px; background: var(--bg-base); overflow: hidden; }
.um-bar i { display: block; height: 100%; background: var(--accent); transition: width 0.2s; }
.um-pct { font-size: 11.5px; color: var(--text-muted); }
.um-actions { display: flex; justify-content: flex-end; gap: 10px; }
.btn.primary { border-color: var(--accent); color: var(--accent); }
.btn.primary:hover:not(:disabled) { background: color-mix(in srgb, var(--accent) 14%, transparent); }
.note.size { margin: 6px 0 10px; font-family: Consolas, monospace; color: var(--text-main); }
.help {
  display: inline-block; margin-left: 6px; padding: 0 6px; border-radius: 50%;
  font-family: inherit; font-size: 10px; line-height: 16px; cursor: help;
  color: var(--text-muted); border: 1px solid var(--border-color); background: var(--bg-panel);
  vertical-align: middle;
}
.help:hover { color: var(--accent); border-color: var(--accent); }
.note code { color: var(--accent); }
.btn {
  padding: 8px 16px; border-radius: 5px; font-size: 13px; cursor: pointer;
  border: 1px solid var(--border-color); background: var(--bg-panel); color: var(--text-main);
}
.btn:hover:not(:disabled) { border-color: var(--accent); color: #fff; }
.btn:disabled { opacity: 0.5; cursor: not-allowed; }
/* 核心开发者工具：打包 + 一键更新并排；更新按钮高亮发光 */
.dev-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
.btn.boot-update {
  border-color: var(--accent); color: #eaf1ff; font-weight: 650;
  background: linear-gradient(135deg, color-mix(in srgb, var(--accent) 28%, transparent), color-mix(in srgb, var(--accent) 12%, transparent));
  box-shadow: 0 0 12px color-mix(in srgb, var(--accent) 35%, transparent);
}
.btn.boot-update:hover:not(:disabled) {
  border-color: #86b0ff; color: #fff;
  background: linear-gradient(135deg, color-mix(in srgb, var(--accent) 45%, transparent), color-mix(in srgb, var(--accent) 22%, transparent));
  box-shadow: 0 0 16px color-mix(in srgb, var(--accent) 55%, transparent);
}
.dev-msg { display: block; margin: 8px 0 0; }
.msg { margin-left: 10px; font-size: 12px; color: var(--success); }
.msg.err { color: #ff9c9c; }
/* 发布配置表单 */
.pub-form {
  display: flex; flex-direction: column; gap: 10px;
  background: var(--bg-base); border: 1px solid var(--border-color);
  border-left: 3px solid var(--accent); border-radius: 8px; padding: 14px 16px;
}
.pf-row { display: flex; align-items: center; gap: 10px; }
.pf-label { flex-shrink: 0; width: 96px; font-size: 12.5px; color: var(--text-muted); }
.pf-input, .pf-select {
  flex: 1; min-width: 0; font-size: 12.5px; color: var(--text-main);
  background: var(--bg-base); border: 1px solid var(--border-color);
  border-radius: 6px; padding: 8px 10px; outline: none;
}
.pf-input:focus, .pf-select:focus { border-color: var(--accent); }
.pf-select { flex: 0 0 160px; cursor: pointer; }
.pf-foot { display: flex; align-items: center; gap: 8px; margin-top: 2px; }
.boot-switch { display: inline-flex; align-items: center; gap: 8px; font-size: 12.5px; color: var(--text-main); cursor: pointer; }
.boot-switch input { width: 16px; height: 16px; cursor: pointer; accent-color: var(--accent); }
.boot-source { flex: 1; min-width: 0; display: flex; align-items: center; gap: 10px; }
.boot-path {
  flex: 1; min-width: 0; font-size: 12px; color: var(--text-main);
  background: var(--bg-base); border: 1px solid var(--border-color); border-radius: 6px;
  padding: 8px 10px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
/* 副大脑：默认只显示一张极简卡片，输入项收进「高级设置」折叠区 */
.brain-card {
  background: var(--bg-base); border: 1px solid var(--border-color);
  border-left: 3px solid var(--accent); border-radius: 8px; padding: 14px 16px;
}
.bc-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.bc-badges { display: flex; align-items: center; gap: 8px; flex-shrink: 0; }
.bc-title { font-size: 14px; font-weight: 600; color: var(--text-main); }
/* 本地 8787 网关状态灯：未连接置灰，连接后变绿 */
.gw-state {
  font-size: 11px; padding: 2px 9px; border-radius: 10px; white-space: nowrap;
  background: var(--bg-elevated); color: var(--text-muted);
}
.gw-state.on { background: rgba(34, 197, 94, 0.16); color: #86efac; }
.bc-state {
  flex-shrink: 0; font-size: 11px; padding: 2px 9px; border-radius: 10px;
  background: var(--bg-elevated); color: var(--text-muted);
}
.bc-state.on { background: rgba(34, 197, 94, 0.16); color: #86efac; }
.bc-main { margin: 8px 0 4px; font-size: 12.5px; line-height: 1.7; color: var(--text-main); }
.bc-sub { margin: 0; font-size: 11.5px; color: var(--text-muted); }
/* 大模型平台 API 配置提示行（预置平台 + 自定义说明） */
.bc-tip {
  margin: 10px 0 0; font-size: 11.5px; line-height: 1.7; color: var(--text-muted);
  border-top: 1px dashed var(--border-color); padding-top: 10px;
}
.bc-tip b { color: var(--accent); }
/* BrainCard 直接可见后：去掉它自身的卡片外壳，避免双重边框 */
.bc-adv-body { margin-top: 10px; }
.bc-adv-body :deep(.card) {
  background: transparent; border: 0; border-radius: 0; padding: 0;
}
/* 极客保险箱：未解锁时只有一把锁 + 双击抖动反馈 */
.vault-lock {
  margin-bottom: 10px; padding: 18px 16px 16px;
  border: 1px dashed color-mix(in srgb, var(--accent) 45%, transparent); border-radius: 12px;
  background:
    radial-gradient(90% 120% at 50% 0%, color-mix(in srgb, var(--accent) 12%, transparent) 0%, transparent 70%),
    var(--bg-base);
  user-select: none; text-align: center; cursor: pointer;
  transition: border-color 0.2s ease, box-shadow 0.2s ease;
}
.vault-lock:hover {
  border-color: var(--accent); border-style: solid;
  box-shadow: 0 0 16px color-mix(in srgb, var(--accent) 25%, transparent);
}
.vl-lock-icon {
  font-size: 26px; line-height: 1; margin-bottom: 8px;
  filter: drop-shadow(0 0 10px color-mix(in srgb, var(--accent) 50%, transparent));
}
.vl-title { font-size: 13.5px; font-weight: 700; color: var(--text-main); }
.vl-sub { margin-top: 6px; font-size: 11.5px; line-height: 1.7; color: var(--text-muted); }
.vl-count { margin-top: 8px; font-size: 11px; color: var(--accent); font-family: Consolas, monospace; }

/* 外部 MCP 预设条目：与保险箱内其它面板同调性，左对齐、信息密度高 */
.mcp-preset-list { display: flex; flex-direction: column; gap: 10px; }
.mcp-preset-item {
  padding: 12px 13px; border: 1px solid var(--border-base, rgba(255, 255, 255, 0.08));
  border-radius: 10px; background: var(--bg-base);
}
.mp-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.mp-head strong { font-size: 13px; color: var(--text-main); }
.mp-tag {
  font-size: 10.5px; padding: 1px 7px; border-radius: 999px;
  color: var(--accent); border: 1px solid color-mix(in srgb, var(--accent) 40%, transparent);
}
.mp-sub { margin-top: 6px; font-size: 11.5px; line-height: 1.7; color: var(--text-muted); }
.mp-sub code { font-family: Consolas, monospace; color: var(--text-main); }
.mp-actions { display: flex; gap: 8px; margin-top: 9px; flex-wrap: wrap; }
.mp-btn {
  padding: 5px 11px; font-size: 11.5px; border-radius: 7px; cursor: pointer;
  color: var(--text-main); background: transparent;
  border: 1px solid var(--border-base, rgba(255, 255, 255, 0.14));
  transition: border-color 0.16s ease, color 0.16s ease;
}
.mp-btn:hover { border-color: var(--accent); color: var(--accent); }
.vault-shake { animation: vault-shake 0.26s ease; }
@keyframes vault-shake {
  0%, 100% { transform: translateX(0); }
  30% { transform: translateX(2px); }
  60% { transform: translateX(-2px); }
  80% { transform: translateX(2px); }
}
/* 解锁态：高级设置区整体「咧」地展开 + 顶部解锁条 */
.vault-reveal { animation: vault-reveal-in 0.4s ease; }
@keyframes vault-reveal-in {
  from { opacity: 0; transform: translateY(-14px); }
  to { opacity: 1; transform: none; }
}
.vault-open-bar {
  display: flex; align-items: center; justify-content: space-between; gap: 10px;
  margin-bottom: 10px; padding: 8px 12px;
  border: 1px dashed rgba(52, 199, 123, 0.5); border-radius: 12px;
  background: rgba(52, 199, 123, 0.08);
}
.vault-badge {
  font-size: 11.5px; color: var(--text-muted);
}
.vault-badge.ok { color: var(--success); font-weight: 600; }
.vault-lock-btn {
  flex-shrink: 0; display: inline-flex; align-items: center; gap: 6px;
  padding: 6px 14px; font-size: 12px; font-weight: 600; cursor: pointer;
  color: var(--accent); background: color-mix(in srgb, var(--accent) 10%, transparent);
  /* 默认透明边框，悬停才亮起极细蓝虚线框 */
  border: 1px solid transparent; border-radius: 999px;
  transition: border-color 0.18s, background 0.18s, box-shadow 0.18s;
}
.vault-lock-btn:hover {
  border: 1px dashed var(--accent);
  background: color-mix(in srgb, var(--accent) 18%, transparent);
  box-shadow: 0 0 10px color-mix(in srgb, var(--accent) 35%, transparent);
}
.vlb-ico { font-size: 12px; }
/* 技能库列表：图标 + 标题/描述 + 卸载按钮 */
.skill-list { display: flex; flex-direction: column; gap: 6px; margin-bottom: 8px; }
.skill-row {
  display: flex; align-items: center; gap: 10px; padding: 8px 12px;
  background: var(--bg-base); border: 1px solid var(--border-color); border-radius: 6px;
}
.sr-icon { flex-shrink: 0; }
.sr-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.sr-name { font-size: 12.5px; color: var(--text-main); display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.sr-tag {
  font-size: 10px; padding: 0 6px; border-radius: 8px;
  background: color-mix(in srgb, var(--accent) 16%, transparent); color: var(--accent);
}
.sr-tag.py { background: rgba(34, 197, 94, 0.16); color: #86efac; }
.sr-ver { font-size: 10.5px; color: var(--text-muted); font-family: Consolas, monospace; }
.sr-current { font-size: 10px; padding: 0 6px; border-radius: 8px; background: color-mix(in srgb, var(--accent) 20%, transparent); color: var(--accent); }
.sr-desc { font-size: 11.5px; color: var(--text-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sr-builtin { font-size: 11px; color: var(--text-muted); flex-shrink: 0; }
.btn.danger { padding: 5px 12px; font-size: 12px; }
.btn.danger:hover:not(:disabled) { border-color: #e05d5d; color: #ff9c9c; }
.credit { margin: 6px 0 0; font-size: 12px; color: var(--text-muted); }
.agent-name-row { display: flex; align-items: center; gap: 8px; margin-top: 12px; padding: 10px 12px; background: var(--bg-base); border: 1px solid var(--border-color); border-radius: 6px; }
.an-label { font-size: 12px; color: var(--text-muted); white-space: nowrap; }
.an-input { flex: 1; min-width: 0; padding: 6px 10px; background: var(--bg-hover, rgba(255,255,255,0.04)); border: 1px solid var(--border-color); border-radius: 4px; color: var(--text-main); font-size: 13px; outline: none; transition: border-color 0.15s; }
.an-input:focus { border-color: var(--accent); }
.btn.ghost { padding: 5px 10px; font-size: 12px; background: transparent; border: 1px solid var(--border-color); color: var(--text-muted); cursor: pointer; border-radius: 4px; }
.btn.ghost:hover:not(:disabled) { border-color: var(--accent); color: var(--text-main); }
/* 第三方环境引导中心 */
.env-list { display: flex; flex-direction: column; gap: 8px; margin-top: 8px; }
.env-row {
  display: flex; align-items: center; gap: 12px; padding: 10px 14px;
  background: var(--bg-base); border: 1px solid var(--border-color); border-radius: 6px;
}
.er-icon { flex-shrink: 0; }
.er-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.er-name { font-size: 13px; color: var(--text-main); }
.er-desc { font-size: 11.5px; color: var(--text-muted); }
.er-path { font-size: 11px; color: var(--accent); font-family: Consolas, monospace; }
.er-status { font-size: 12px; color: var(--text-muted); flex-shrink: 0; }
.er-status.ok { color: var(--success); }
/* 配置向导弹窗 */
.env-mask {
  position: fixed; inset: 0; z-index: 100; display: flex; align-items: center; justify-content: center;
  background: rgba(0, 0, 0, 0.55);
}
.env-modal {
  width: 460px; max-width: calc(92vw / var(--ui-scale, 1)); background: var(--bg-panel); border: 1px solid var(--border-color);
  border-radius: 10px; padding: 18px 20px; display: flex; flex-direction: column; gap: 12px;
}
.em-title { font-size: 14.5px; font-weight: 600; color: var(--text-main); }
.em-desc { font-size: 12.5px; color: var(--text-muted); line-height: 1.8; }
.em-actions { display: flex; }
.em-field { display: flex; flex-direction: column; gap: 6px; }
.em-label { font-size: 12px; color: var(--text-muted); }
.em-input {
  font-size: 12.5px; color: var(--text-main); background: var(--bg-base);
  border: 1px solid var(--border-color); border-radius: 6px; padding: 8px 10px;
  font-family: Consolas, monospace; outline: none;
}
.em-input:focus { border-color: var(--accent); }
.em-err { font-size: 12px; color: #ff9c9c; }
.em-tip { font-size: 12px; color: var(--success); }
.em-footer { display: flex; justify-content: flex-end; gap: 10px; }
/* 资产流水线：选图标按钮 + 结果展示 */
.icon-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.icon-result {
  margin-top: 10px; display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
  background: var(--bg-base); border: 1px solid var(--border-color); border-radius: 6px; padding: 10px 12px;
}
.ir-label { font-size: 12px; color: var(--text-muted); }
.ir-path { font-size: 11.5px; color: var(--accent); font-family: Consolas, monospace; word-break: break-all; }
.ir-meta { font-size: 11.5px; color: var(--text-muted); }
.icon-empty { margin-top: 6px; }
/* 自举打包弹窗 */
.pkg-mask {
  position: fixed; inset: 0; z-index: 120; display: flex; align-items: center; justify-content: center;
  background: rgba(0, 0, 0, 0.55);
}
.pkg-modal {
  width: min(760px, calc(92vw / var(--ui-scale, 1))); max-height: calc(80vh / var(--ui-scale, 1)); display: flex; flex-direction: column; gap: 10px;
  background: var(--bg-panel); border: 1px solid var(--border-color); border-radius: 10px;
  padding: 16px 18px; box-shadow: 0 18px 48px rgba(0, 0, 0, 0.55);
}
.pkg-title { display: flex; align-items: center; gap: 8px; font-size: 14px; font-weight: 700; color: var(--text-main); }
.pkg-spin { font-size: 11px; font-weight: 500; color: var(--accent); animation: pkg-blink 1.2s infinite; }
@keyframes pkg-blink { 0%, 100% { opacity: 1; } 50% { opacity: 0.35; } }
.pkg-sub { font-size: 12px; color: var(--text-muted); line-height: 1.6; }
.pkg-log {
  flex: 1; min-height: 220px; max-height: calc(46vh / var(--ui-scale, 1)); overflow: auto; margin: 0;
  background: #0d1117; border: 1px solid var(--border-color); border-radius: 6px;
  padding: 10px 12px; font-family: Consolas, "Cascadia Mono", monospace;
  font-size: 11.5px; line-height: 1.55; color: #c9d1d9; white-space: pre-wrap; word-break: break-all;
}
.pkg-result { font-size: 12px; line-height: 1.6; color: var(--text-muted); white-space: pre-wrap; }
.pkg-result.ok { color: var(--success); }
.pkg-result.err { color: var(--error); }
.pkg-actions { display: flex; justify-content: flex-end; gap: 8px; }
</style>
