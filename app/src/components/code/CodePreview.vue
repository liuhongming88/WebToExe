<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
// Monaco 按需引入：editor.api 自带 standalone 编辑器与全部内联样式，
// 再补 Ctrl+F 查找与 C++/Python 高亮；避免全量 monaco-editor 拖入 90+ 语言与 ts/css/html worker
import * as monaco from "monaco-editor/editor/editor.api";
import "monaco-editor/editor/contrib/find/browser/findController";
import "monaco-editor/languages/definitions/cpp/register";
import "monaco-editor/languages/definitions/python/register";
import editorWorker from "monaco-editor/editor/editor.worker?worker";
import { api, errMsg, type Artifact } from "../../api/invoke";
import { useAgentStore } from "../../stores/agent";
import { useBuildStore } from "../../stores/build";
import { useIngestStore } from "../../stores/ingest";
import { useLogStore } from "../../stores/log";
import { usePreviewStore } from "../../stores/preview";
import { useProjectStore } from "../../stores/project";
import { useSkillsStore } from "../../stores/skills";

// Monaco worker：本应用只用 C++/Python 语法高亮，一个 editorWorker 即可
self.MonacoEnvironment = { getWorker: () => new editorWorker() };

const preview = usePreviewStore();
const project = useProjectStore();
const build = useBuildStore();
const ingest = useIngestStore();
const agent = useAgentStore();
const log = useLogStore();
const skills = useSkillsStore();
const busy = ref(false);
/** 「⋯ 更多」弹窗：把低频操作收起来，避免中栏标题栏被按钮挤到换行 */
const moreOpen = ref(false);
function runMenu(fn: () => void | Promise<void>) {
  moreOpen.value = false;
  void fn();
}
function onDocClick() {
  if (moreOpen.value) moreOpen.value = false;
}

const lines = computed(() => (preview.code ? preview.code.split("\n") : []));
/** Diff 补丁新增行（trim 后比对）：命中的行做绿色高亮 */
const patchLines = computed(() => new Set((preview.patch?.addedLines ?? []).map((l) => l.trim())));

// ---------- Monaco 编辑器（中栏代码可编辑，💾 保存并构建 直接写盘编译） ----------
const editorEl = ref<HTMLDivElement | null>(null);
let editor: monaco.editor.IStandaloneCodeEditor | null = null;
let decorations: monaco.editor.IEditorDecorationsCollection | null = null;
const savingCode = ref(false);

function monacoLanguage(): string {
  if (skills.language === "python") return "python";
  if (skills.language === "html") return "html";
  return "cpp";
}

/** Diff 补丁绿色高亮：逐行比对 patch.addedLines */
function syncDecorations() {
  if (!editor || !decorations) return;
  const model = editor.getModel();
  if (!model) return;
  const patched = patchLines.value;
  if (!patched.size) {
    decorations.clear();
    return;
  }
  const ranges: monaco.editor.IModelDeltaDecoration[] = [];
  for (let i = 1; i <= model.getLineCount(); i++) {
    if (patched.has(model.getLineContent(i).trim())) {
      ranges.push({
        range: new monaco.Range(i, 1, i, 1),
        options: { isWholeLine: true, className: "monaco-patched-line" },
      });
    }
  }
  decorations.set(ranges);
}

/** 保存并构建：编辑器最新代码 → write_code 覆盖本地文件 → 立即本地编译（不走 AI） */
async function saveAndBuild() {
  if (!editor || savingCode.value || build.busy) return;
  if (!project.root) {
    log.push("SYS", "请先选择项目目录，再保存并构建", "err");
    return;
  }
  const code = editor.getValue();
  if (!code.trim()) {
    log.push("SYS", "编辑器为空，没有可保存的代码", "warn");
    return;
  }
  savingCode.value = true;
  try {
    // 人工介入时先接管：避免自动托管的状态机挡住后续编译结果日志
    if (agent.auto) agent.pause();
    const r = await api.writeCode(project.root, code, skills.language);
    preview.set(code, "手动编辑");
    log.push(
      "BUILD",
      `已保存 ${r.files.length} 个文件（${r.files.map((f) => f.path).join("、")}），开始本地编译…`,
      "ok",
    );
    await build.start(project.root);
    if (build.startError) log.push("SYS", `构建受理失败：${build.startError}`, "err");
  } catch (e) {
    log.push("SYS", `保存失败：${errMsg(e)}`, "err");
  } finally {
    savingCode.value = false;
  }
}

/** 手动兜底：直接读系统剪贴板 → 提取代码 → 写盘并构建 */
async function fromClipboard() {
  if (busy.value || build.busy) return;
  if (!project.root) {
    log.push("SYS", "请先选择项目目录，再读取剪贴板代码", "err");
    return;
  }
  busy.value = true;
  try {
    const r = await api.readClipboardCode();
    log.push("WEB", `已从剪贴板读取代码（${(r.bytes / 1024).toFixed(1)} KB），写入并开始构建…`, "ok");
    // 人工介入时先接管：避免自动托管的状态机挡住后续编译结果日志
    if (agent.auto) agent.pause();
    const msg = await ingest.apply(r.code, "剪贴板");
    const written = msg.startsWith("已写入") || msg.startsWith("已应用补丁");
    log.push(written ? "BUILD" : "SYS", msg, written ? "ok" : "err");
  } catch (e) {
    log.push("SYS", `读取剪贴板失败：${errMsg(e)}`, "err");
  } finally {
    busy.value = false;
  }
}

/** 一键回滚：恢复到最近一次写入前的历史版本（写入时代理已自动备份） */
async function rollback() {
  if (busy.value || build.busy) return;
  if (!project.root) {
    log.push("SYS", "请先选择项目目录，再回滚历史版本", "err");
    return;
  }
  busy.value = true;
  try {
    const list = await api.listCodeHistory(project.root);
    if (!list.length) {
      log.push("SYS", "没有可回滚的历史版本：每次写入代码前平台会自动备份，写入一次后即可回滚", "warn");
      return;
    }
    const latest = list[0];
    const r = await api.restoreCodeHistory(project.root, latest.id);
    log.push("SYS", `↩ 已回滚到「${latest.label}」（${r.files.length} 个文件写回 src/）`, "ok");
    // 回滚后刷新中栏预览与顶栏项目状态
    const bundle = await api.readProjectSources(project.root);
    const main = bundle.files.find((f) => /(^|\/)main\.(cpp|cc|cxx)$/.test(f.path)) ?? bundle.files[0];
    if (main) preview.set(main.code, `回滚 · ${latest.label}`);
    await project.validate();
  } catch (e) {
    log.push("SYS", `回滚失败：${errMsg(e)}`, "err");
  } finally {
    busy.value = false;
  }
}

/** 手动兜底：让桥接立即全页扫描 pre/code，取最底部代码块回传 */
async function scanWeb() {
  if (busy.value) return;
  busy.value = true;
  try {
    await api.forceExtractWebCode();
    log.push("WEB", "已请求强制扫描当前网页，等待桥接回传代码…");
  } catch (e) {
    log.push("SYS", `强制扫描失败：${errMsg(e)}`, "err");
  } finally {
    busy.value = false;
  }
}

// ---------- 构建产物 ----------
const tab = ref<"code" | "artifacts">("code");
const artifacts = ref<Artifact[]>([]);
const loadingArtifacts = ref(false);

async function refreshArtifacts() {
  if (!project.root) {
    artifacts.value = [];
    return;
  }
  loadingArtifacts.value = true;
  try {
    artifacts.value = await api.listArtifacts(project.root);
  } catch (e) {
    log.push("SYS", `读取构建产物失败：${errMsg(e)}`, "err");
  } finally {
    loadingArtifacts.value = false;
  }
}

function switchTab(next: "code" | "artifacts") {
  tab.value = next;
  if (next === "artifacts") void refreshArtifacts();
}

async function runArtifact(a: Artifact) {
  if (!project.root) return;
  try {
    await api.runArtifact(project.root, a.path);
    log.push("BUILD", `▶ 已启动 ${a.name}`, "ok");
  } catch (e) {
    log.push("SYS", `启动产物失败：${errMsg(e)}`, "err");
  }
}

/** 📲 一键安装 APK：先 adb devices 检测手机，再 adb install -r，全程进左侧日志 */
const installing = ref("");
async function installApk(a: Artifact) {
  if (!project.root || installing.value) return;
  installing.value = a.path;
  try {
    log.push("BUILD", `📲 正在检测手机连接（adb devices）…`);
    const status = await api.adbCheck();
    if (!status.available) {
      log.push("SYS", status.note, "err");
      return;
    }
    if (!status.devices.length) {
      log.push("SYS", status.note, "warn");
      return;
    }
    log.push("BUILD", `检测到 ${status.devices.length} 台设备：${status.devices.join("、")}，开始安装 ${a.name}…`);
    const r = await api.adbInstall(project.root, a.path);
    if (r.output) log.push("BUILD", `adb install 输出：${r.output}`);
    if (r.ok) log.push("BUILD", `✅ ${a.name} 已安装到手机，去手机上打开吧！`, "ok");
    else log.push("SYS", `安装失败：${r.output || "adb 未返回 Success"}`, "err");
  } catch (e) {
    log.push("SYS", `安装失败：${errMsg(e)}`, "err");
  } finally {
    installing.value = "";
  }
}

const isApk = (a: Artifact) => a.name.toLowerCase().endsWith(".apk");

async function openArtifactDir(a: Artifact) {
  const sep = Math.max(a.path.lastIndexOf("\\"), a.path.lastIndexOf("/"));
  const dir = sep > 0 ? a.path.slice(0, sep) : project.root;
  if (!dir) return;
  try {
    await api.openOutputDir(dir);
  } catch (e) {
    log.push("SYS", `打开目录失败：${errMsg(e)}`, "err");
  }
}

function fmtSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${bytes} B`;
}

function fmtTime(ms: number): string {
  if (!ms) return "";
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 构建完成 / 切换项目后自动刷新产物列表 */
watch(() => build.stage, (s) => {
  if (s === "done" && tab.value === "artifacts") void refreshArtifacts();
});
watch(() => project.root, () => {
  artifacts.value = [];
  if (tab.value === "artifacts") void refreshArtifacts();
});

// 网页回传 / 历史版本切换 / 回滚 → 同步进编辑器（内容相同则不动，保留用户光标）
// 300ms 防抖：RPA 高频抓取/流式更新场景下避免每帧 setValue 触发 Monaco 全量重排版
let setValueTimer: ReturnType<typeof setTimeout> | null = null;
watch(() => preview.code, (code) => {
  if (setValueTimer !== null) clearTimeout(setValueTimer);
  setValueTimer = setTimeout(() => {
    setValueTimer = null;
    if (!editor || editor.getValue() === code) return;
    editor.setValue(code);
    syncDecorations();
  }, 300);
});
// 技能切换 → 切换 C++/Python 语法高亮
watch(() => skills.language, () => {
  const model = editor?.getModel();
  if (model) monaco.editor.setModelLanguage(model, monacoLanguage());
});

onMounted(() => {
  if (editorEl.value) {
    editor = monaco.editor.create(editorEl.value, {
      value: preview.code,
      language: monacoLanguage(),
      theme: "vs-dark",
      automaticLayout: true,
      fontSize: 12.5,
      fontFamily: "Consolas, monospace",
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      tabSize: 4,
      padding: { top: 8 },
    });
    decorations = editor.createDecorationsCollection();
    syncDecorations();
  }
  if (tab.value === "artifacts") void refreshArtifacts();
  document.addEventListener("click", onDocClick);
});
onUnmounted(() => {
  document.removeEventListener("click", onDocClick);
  if (setValueTimer !== null) clearTimeout(setValueTimer);
  editor?.dispose();
  editor = null;
});
</script>

<template>
  <div class="panel">
    <div class="panel-head">
      <span class="tabs">
        <button class="tab" :class="{ active: tab === 'code' }" @click="switchTab('code')">
          代码预览
        </button>
        <button class="tab" :class="{ active: tab === 'artifacts' }" @click="switchTab('artifacts')">
          构建产物{{ artifacts.length ? ` (${artifacts.length})` : "" }}
        </button>
      </span>
      <span v-if="tab === 'code'" class="head-right">
        <select
          v-if="preview.versions.length > 1"
          class="ver"
          :value="preview.viewing"
          @change="preview.view(Number(($event.target as HTMLSelectElement).value))"
        >
          <option :value="-1">最新（{{ preview.versions[preview.versions.length - 1]?.label }}）</option>
          <option v-for="(v, i) in preview.versions.slice(0, -1)" :key="v.ts" :value="i">
            {{ v.label }}
          </option>
        </select>
        <button
          class="tool debate"
          :class="{ on: agent.debateUiOn }"
          :title="agent.debateUiOn
            ? '辩论模式开启中：主脑代码先交审查员检阅，打回重写后才编译（点击关闭）'
            : '开启辩论模式：主脑与审查员圆桌互搏，代码先审后编，过程在左侧日志展开'"
          @click="agent.toggleDebate()"
        >
          ⚔️ 辩论{{ agent.debateUiOn ? "中" : "" }}
        </button>
        <button
          class="tool primary"
          :disabled="savingCode || build.busy"
          :title="project.root
            ? '把编辑器中的最新代码覆盖写入本地文件，并立即触发一次本地编译（不走 AI）'
            : '请先选择项目目录'"
          @click="saveAndBuild"
        >
          {{ savingCode ? "💾 保存中…" : "💾 保存并构建" }}
        </button>
        <button
          class="tool"
          :disabled="busy || build.busy"
          :title="project.root ? '读取剪贴板代码并立即编译' : '请先选择项目目录'"
          @click="fromClipboard"
        >
          📋 剪贴板读取
        </button>
        <span class="more-wrap">
          <button
            class="tool more"
            :class="{ open: moreOpen }"
            :aria-expanded="moreOpen"
            aria-haspopup="menu"
            title="更多操作：回滚上一版 / 扫描网页代码"
            @click.stop="moreOpen = !moreOpen"
          >
            ⋯
          </button>
          <div v-if="moreOpen" class="menu" role="menu" @click.stop>
            <button
              class="menu-item"
              role="menuitem"
              :disabled="busy || build.busy"
              title="一键回滚到上一次写入前的历史版本（平台每次写入前会自动备份）"
              @click="runMenu(rollback)"
            >
              ↩ 回滚上一版
            </button>
            <button
              class="menu-item"
              role="menuitem"
              :disabled="busy"
              title="立即扫描右侧网页底部的代码块并回传"
              @click="runMenu(scanWeb)"
            >
              🔍 扫描网页代码
            </button>
          </div>
        </span>
        <span v-if="preview.patch" class="badge-patch" title="本次 Diff 补丁已应用，绿色行是修改后的内容">
          ✓ 已应用补丁 {{ preview.patch.applied }} 处
        </span>
        <span class="hint">{{ preview.code ? `${lines.length} 行` : "等待代码" }}</span>
      </span>
      <span v-else class="head-right">
        <button class="tool" :disabled="loadingArtifacts" @click="refreshArtifacts">
          {{ loadingArtifacts ? "刷新中…" : "🔄 刷新" }}
        </button>
        <span class="hint">{{ project.root ? "dist/ 下的产物" : "请先选择项目目录" }}</span>
      </span>
    </div>

    <div v-if="agent.reviewing" class="review-toast">
      ⚔️ 审查员正在阅读代码…
    </div>

    <div v-show="tab === 'code'" class="editor-wrap">
      <div ref="editorEl" class="editor"></div>
      <div v-if="!preview.code" class="empty editor-empty">
        平台从网页抓到代码后，最新代码会实时显示在这里；可直接编辑后点「💾 保存并构建」。
      </div>
    </div>

    <div v-if="tab === 'artifacts'" class="artifacts">
      <div v-if="!artifacts.length" class="empty">
        还没有构建产物。编译成功后，生成的 exe 会集中显示在这里。
      </div>
      <div v-for="a in artifacts" :key="a.path" class="art">
        <span class="art-icon">{{ isApk(a) ? "📱" : "📦" }}</span>
        <span class="art-name" :title="a.path">{{ a.name }}</span>
        <span class="art-meta">{{ fmtSize(a.bytes) }} · {{ fmtTime(a.modifiedMs) }}</span>
        <button
          v-if="isApk(a)"
          class="tool primary"
          :disabled="Boolean(installing)"
          title="通过 ADB 把这个 APK 安装到已连接的手机"
          @click="installApk(a)"
        >
          {{ installing === a.path ? "⏳ 安装中…" : "📲 一键安装到手机" }}
        </button>
        <button v-else class="tool primary" title="直接运行这个产物" @click="runArtifact(a)">▶ 运行</button>
        <button class="tool" title="在资源管理器中打开所在目录" @click="openArtifactDir(a)">
          📂 打开目录
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.panel { display: flex; flex-direction: column; height: 100%; min-width: 0; position: relative; }
/* 辩论模式：⚔️ 开关与「审查员阅读中」小窗 */
.tool.debate.on {
  border-color: #c792ea; background: rgba(199, 146, 234, 0.22); color: #e9d5ff; font-weight: 600;
}
.review-toast {
  position: absolute; top: 46px; left: 50%; transform: translateX(-50%); z-index: 25;
  padding: 8px 16px; border-radius: 8px; font-size: 12.5px; font-weight: 600;
  color: #e9d5ff; background: rgba(46, 26, 71, 0.95);
  border: 1px solid rgba(199, 146, 234, 0.55);
  box-shadow: 0 8px 28px rgba(0, 0, 0, 0.5);
  animation: reviewPulse 1.2s ease-in-out infinite;
  pointer-events: none; white-space: nowrap;
}
@keyframes reviewPulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.6; } }
.panel-head {
  min-height: 36px; flex-shrink: 0; display: flex; align-items: center; justify-content: space-between;
  flex-wrap: wrap; gap: 4px 8px; padding: 4px 14px;
  font-size: 12px; color: var(--text-muted);
  border-bottom: 1px solid var(--border-color); background: var(--bg-panel);
}
.head-right { display: flex; align-items: center; justify-content: flex-end; flex-wrap: wrap; gap: 6px 8px; min-width: 0; }
.tabs { display: flex; align-items: center; gap: 2px; flex-shrink: 0; }
.tab {
  font-size: 12px; padding: 4px 10px; cursor: pointer; color: var(--text-muted);
  white-space: nowrap; flex-shrink: 0;
  border: none; background: transparent; border-bottom: 2px solid transparent;
}
.tab:hover { color: var(--text-main); }
.tab.active { color: var(--text-main); border-bottom-color: var(--accent); font-weight: 600; }
.artifacts { flex: 1; overflow: auto; padding: 8px; display: flex; flex-direction: column; gap: 6px; }
.art {
  display: flex; align-items: center; gap: 10px; padding: 8px 10px;
  border: 1px solid var(--border-color); border-radius: 6px; background: var(--bg-panel);
}
.art-icon { font-size: 16px; }
.art-name { font-weight: 600; font-size: 12.5px; color: var(--text-main); min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.art-meta { font-size: 11px; color: var(--text-muted); margin-left: auto; white-space: nowrap; }
.tool {
  font-size: 11px; padding: 3px 8px; border-radius: 4px; cursor: pointer;
  white-space: nowrap; flex-shrink: 0;
  border: 1px solid var(--border-color); background: var(--bg-elevated); color: var(--text-main);
}
.tool.primary { border-color: var(--accent); background: var(--accent); color: #fff; font-weight: 600; }
.tool:hover:not(:disabled) { border-color: var(--accent); color: #fff; }
.tool:disabled { opacity: 0.5; cursor: not-allowed; }
/* 「⋯」更多操作：低频按钮收进弹窗，标题栏不再被挤成两行 */
.more-wrap { position: relative; display: inline-flex; flex-shrink: 0; }
.tool.more { font-size: 14px; line-height: 1; padding: 2px 9px; letter-spacing: 1px; }
.tool.more.open { border-color: var(--accent); color: #fff; }
.menu {
  position: absolute; top: calc(100% + 5px); right: 0; z-index: 30;
  min-width: 158px; display: flex; flex-direction: column; gap: 1px; padding: 4px;
  background: var(--bg-elevated); border: 1px solid var(--border-color); border-radius: 6px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
}
.menu-item {
  text-align: left; white-space: nowrap; font-size: 12px; padding: 7px 10px;
  border: none; border-radius: 4px; background: transparent; color: var(--text-main); cursor: pointer;
}
.menu-item:hover:not(:disabled) { background: var(--bg-panel); color: #fff; }
.menu-item:disabled { opacity: 0.5; cursor: not-allowed; }
.ver {
  font-size: 11px; color: var(--text-main); background: var(--bg-elevated);
  border: 1px solid var(--border-color); border-radius: 4px; padding: 1px 6px;
  max-width: 140px; white-space: nowrap; flex-shrink: 0;
}
.hint { font-size: 11px; opacity: 0.7; white-space: nowrap; flex-shrink: 0; }
.empty {
  flex: 1; display: flex; align-items: center; justify-content: center;
  color: var(--text-muted); font-size: 13px; padding: 20px;
}
/* Monaco 编辑器容器：v-show 常驻 DOM，切 tab 不销毁实例 */
.editor-wrap { position: relative; flex: 1; min-height: 0; background: #1e1e1e; }
.editor { position: absolute; inset: 0; }
.editor-empty {
  position: absolute; inset: 0; z-index: 5; background: #1e1e1e;
  text-align: center; line-height: 1.8;
}
/* Diff 补丁新增行：绿色高亮（Monaco 装饰，命中 patch.addedLines 的行） */
:deep(.monaco-patched-line) {
  background: rgba(34, 197, 94, 0.14);
  box-shadow: inset 2px 0 0 rgba(34, 197, 94, 0.85);
}
.badge-patch {
  font-size: 11px; padding: 1px 7px; border-radius: 10px;
  color: #86efac; background: rgba(34, 197, 94, 0.16);
  border: 1px solid rgba(34, 197, 94, 0.45); white-space: nowrap;
}
</style>
