<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import { api, errMsg, type StorageUsage } from "../../api/invoke";
import { useAgentNameStore } from "../../stores/agentName";
import { useEvoMetricsStore } from "../../stores/evoMetrics";
import { useFederationStore } from "../../stores/federation";
import { useMemoryStore } from "../../stores/memory";
import { useProjectStore } from "../../stores/project";
import { useToastStore } from "../../stores/toast";
import { useToolchainStore } from "../../stores/toolchain";
import { evoCooldownRemaining, evoUserTurnProgress, triggerEvoNow } from "../../stores/evoIntrospect";
import {
  intentCaseSetHash,
  intentReportLine,
  runIntentTaskset,
  type IntentTasksetReport,
} from "../../utils/intentTaskset";
import L6KernelCard from "../L6KernelCard.vue";
import PersonalityPanel from "./PersonalityPanel.vue";
import SchedulePanel from "./SchedulePanel.vue";

const memory = useMemoryStore();
const federation = useFederationStore();
const evoMetrics = useEvoMetricsStore();
const agentName = useAgentNameStore();
const project = useProjectStore();
const toast = useToastStore();
const toolchain = useToolchainStore();

// ---------- 智能体名称 ----------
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

// ---------- 联邦自进化（P1 本地采集 + P2 手动上行） ----------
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

// ---------- 占用统计（工具链 / 缓存） ----------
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

onMounted(() => {
  void memory.load();
  void federation.refresh();
  loadUsage();
});

// 安装 / 卸载完成后刷新占用，无需用户手动点刷新
watch(() => toolchain.info.state, () => void loadUsage());
</script>

<template>
  <div class="settings-panel-group">
    <details class="panel">
      <summary class="panel-head">
        <span class="caret">▸</span>
        @Evo 自进化引擎
        <span class="panel-sub">学会你的偏好 · 把问题上报到 Gitee 反馈仓库</span>
      </summary>

      <!-- ====== 上半：@Evo 学会的偏好规则 ====== -->
      <div class="mem-block evo-block">
        <div class="mem-head">
          <strong>@Evo 学会的偏好规则（{{ evoLearnedPrefs.length }}）</strong>
          <div class="evo-controls">
            <span v-if="evoCooldownSec() > 0" class="evo-cooldown">
              冷却 {{ evoCooldownSec() }}s · 轮次进度 {{ evoTurnProgress() }}/5
            </span>
            <button class="btn mini primary" :disabled="evoBusy" @click="runEvoNow">
              {{ evoBusy ? "自省中…" : "立即自省" }}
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
        <label class="fed-cfg-label">Gitee 个人令牌（Token）</label>
        <div class="fed-cfg-row">
          <input
            v-model="fedToken"
            class="fed-input"
            type="password"
            placeholder="粘贴你的 Gitee PAT（只要 contents 写权限）"
            spellcheck="false"
          />
          <button class="btn" :disabled="fedSaving" @click="saveFedConfig">
            {{ fedSaving ? "保存中…" : "保存配置" }}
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
              ? "已配置，填好 token 就能上报"
              : federation.status.enabled
                ? "已启用，还缺 token"
                : "❌ 未启用"
          }}
        </span>
        <button class="btn" :disabled="fedBusy || !federation.status.pending" @click="flushFedReports">
          立即上报
        </button>
        <button class="btn" :disabled="fedBusy || !federation.status.pending" @click="clearFedReports">
          清空本地
        </button>
        <span v-if="fedMsg" class="msg" :class="{ err: fedMsgErr }">{{ fedMsg }}</span>
      </div>
    </details>

    <details class="panel">
      <summary class="panel-head">
        <span class="caret">▸</span>
        循环内核（L6 · 任务级预算）
      </summary>
      <L6KernelCard />
    </details>

    <div class="cat-title"><span>运行与维护</span></div>

    <details class="panel">
      <summary class="panel-head">
        <span class="caret">▸</span>
        历史记录
      </summary>
      <p class="note">
        执行日志自动保存到 <code>%APPDATA%/WebToExeLhm/logs</code>，按天一个文件，重启不丢失。
      </p>
      <button class="btn" @click="openLogs">打开日志目录</button>
    </details>

    <details class="panel">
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

    <details class="panel">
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
    <details class="panel">
      <summary class="panel-head">
        <span class="caret">▸</span>
        记忆库（{{ memory.env.length + memory.prefs.length + memory.fixes.length }}）
      </summary>
      <p class="note">
        主脑长期记忆：环境经验（已部署库路径）、用户偏好（UI 风格 / 常用参数）、踩坑修复（报错 → 解决方案）。
        错误记忆可手动删除或一键清空，防止主脑记错东西。
      </p>

      <!-- 项目记忆：按项目隔离的事实，可逐条撤销 / 全部忘掉 -->
      <div class="mem-block">
        <div class="mem-head">
          <strong>项目记忆（{{ projectFactRows.length }}）</strong>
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
          <strong>意图自检（零模型）</strong>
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
          <strong>用户偏好（{{ memory.prefs.length }}）</strong>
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
          <strong>踩坑修复（{{ memory.fixes.length }}）</strong>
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
          <strong>环境经验（{{ memory.env.length }}）</strong>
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

    <PersonalityPanel />

    <SchedulePanel />

    <details class="panel">
      <summary class="panel-head">
        <span class="caret">▸</span>
        检查更新与智能体
      </summary>
      <div class="update-row">
        <button class="btn" :disabled="updateState === 'checking'" @click="checkUpdate">
          {{ updateState === "checking" ? "检查中…" : "检查更新" }}
        </button>
        <span v-if="updateState === 'none'" class="update-ok">当前已是最新版本</span>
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

    <!-- 新版本弹窗：版本号 + 更新日志 + 下载安装进度 -->
    <div v-if="pendingUpdate" class="update-mask" @click="closeUpdate">
      <div class="update-modal" @click.stop>
        <div class="um-title">发现新版本 v{{ updateVersion }}</div>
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
  </div>
</template>
