<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
// Monaco 按需 + 懒加载：type-only 引入不进 bundle，真正的 monaco 代码在编辑器
// 首次挂载时才动态加载——把 3MB+ 的编辑器代码从首屏 chunk 里拆出去（vite 分包警告）。
// editor.api 自带 standalone 编辑器与全部内联样式，再补 Ctrl+F 查找与 C++/Python 高亮。
import type * as Monaco from "monaco-editor/editor/editor.api";
import editorWorker from "monaco-editor/editor/editor.worker?worker";
import { api, errMsg, type HistoryMeta } from "../../api/invoke";
import { useAgentStore } from "../../stores/agent";
import { useBuildStore } from "../../stores/build";
import { useLogStore } from "../../stores/log";
import { usePreviewStore } from "../../stores/preview";
import { useProjectStore } from "../../stores/project";
import { useSkillsStore } from "../../stores/skills";
import { useThemeStore } from "../../stores/theme";

// Monaco worker：本应用只用 C++/Python 语法高亮，一个 editorWorker 即可
self.MonacoEnvironment = { getWorker: () => new editorWorker() };

/** monaco 运行时对象：loadMonaco() 完成后才有值；之前的一切调用都要判空 */
let monaco: typeof Monaco | null = null;
let monacoLoading: Promise<typeof Monaco> | null = null;
/** 懒加载 monaco（幂等）：editor.api + Ctrl+F 查找 + C++/Python 语法高亮 */
function loadMonaco(): Promise<typeof Monaco> {
  if (monaco) return Promise.resolve(monaco);
  if (!monacoLoading) {
    monacoLoading = Promise.all([
      import("monaco-editor/editor/editor.api"),
      import("monaco-editor/editor/contrib/find/browser/findController"),
      import("monaco-editor/languages/definitions/cpp/register"),
      import("monaco-editor/languages/definitions/python/register"),
    ]).then(([api]) => (monaco = api));
  }
  return monacoLoading;
}

const preview = usePreviewStore();
const project = useProjectStore();
const build = useBuildStore();
const agent = useAgentStore();
const log = useLogStore();
const skills = useSkillsStore();
const theme = useThemeStore();
/** Monaco 主题跟随平台深浅色：深色用 vs-dark，浅色用 vs（白底），否则中栏永远是一块黑色 */
const monacoTheme = () => (theme.isDark ? "vs-dark" : "vs");

/** Diff 补丁新增行（trim 后比对）：命中的行做绿色高亮 */
const patchLines = computed(() => new Set((preview.patch?.addedLines ?? []).map((l) => l.trim())));

// ---------- Monaco 编辑器（中栏代码可编辑，💾 保存并构建 直接写盘编译） ----------
const editorEl = ref<HTMLDivElement | null>(null);
let editor: Monaco.editor.IStandaloneCodeEditor | null = null;
let decorations: Monaco.editor.IEditorDecorationsCollection | null = null;
const savingCode = ref(false);
/** monaco 动态加载中：代码区先显示加载提示，避免短暂空白 */
const editorLoading = ref(true);

function monacoLanguage(): string {
  if (skills.language === "python") return "python";
  if (skills.language === "html") return "html";
  return "cpp";
}

/** Diff 补丁绿色高亮：逐行比对 patch.addedLines */
function syncDecorations() {
  if (!editor || !decorations || !monaco) return;
  const model = editor.getModel();
  if (!model) return;
  const patched = patchLines.value;
  if (!patched.size) {
    decorations.clear();
    return;
  }
  const ranges: Monaco.editor.IModelDeltaDecoration[] = [];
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

// ---------- 磁盘历史版本：一键回滚到写入前的自动备份 ----------
const historyOpen = ref(false);
const historyLoading = ref(false);
const historyList = ref<HistoryMeta[]>([]);
const restoringId = ref("");

function fmtTs(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

async function toggleHistory() {
  if (historyOpen.value) {
    historyOpen.value = false;
    return;
  }
  if (!project.root) {
    log.push("SYS", "请先选择项目目录，再查看历史版本", "warn");
    return;
  }
  historyOpen.value = true;
  historyLoading.value = true;
  try {
    historyList.value = await api.listCodeHistory(project.root);
  } catch (e) {
    historyList.value = [];
    log.push("SYS", `读取历史版本失败：${errMsg(e)}`, "err");
  } finally {
    historyLoading.value = false;
  }
}

/** 回滚：写回 src/（删除快照外文件）→ 编辑器同步 → 自动重新构建 */
async function restoreHistory(h: HistoryMeta) {
  if (!project.root || restoringId.value) return;
  restoringId.value = h.id;
  historyOpen.value = false;
  try {
    const r = await api.restoreCodeHistory(project.root, h.id);
    const bundle = await api.readProjectSources(project.root);
    const file =
      bundle.files.find((f) => f.path === r.entryPath) ??
      bundle.files.find((f) => /\.(cpp|py|html)$/i.test(f.path)) ??
      bundle.files[0];
    if (file) preview.set(file.code, `回滚 · ${h.label}`);
    log.push(
      "SYS",
      `已回滚到「${h.label}」（${fmtTs(h.ts)}），写回 ${r.files.length} 个文件，开始重新构建…`,
      "ok",
    );
    await build.start(project.root);
    if (build.startError) log.push("SYS", `构建受理失败：${build.startError}`, "err");
  } catch (e) {
    log.push("SYS", `回滚失败：${errMsg(e)}`, "err");
  } finally {
    restoringId.value = "";
  }
}

function onDocPointer(e: MouseEvent) {
  if (!historyOpen.value) return;
  if (!(e.target as HTMLElement | null)?.closest(".hist-wrap")) historyOpen.value = false;
}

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
  if (!monaco) return; // monaco 尚未懒加载完成时，语言会随 create 的初始值生效
  const model = editor?.getModel();
  if (model) monaco.editor.setModelLanguage(model, monacoLanguage());
});
// 深浅色切换 → 立刻换掉 Monaco 主题（不必重建编辑器，保留光标与滚动位置）
watch(() => theme.isDark, () => {
  monaco?.editor.setTheme(monacoTheme());
});

onMounted(() => {
  document.addEventListener("mousedown", onDocPointer);
  void (async () => {
    if (!editorEl.value) return;
    const m = await loadMonaco();
    // await 期间组件可能已被卸载（比如切到聊天模式）：此时放弃创建
    if (!editorEl.value) return;
    editor = m.editor.create(editorEl.value, {
      value: preview.code,
      language: monacoLanguage(),
      theme: monacoTheme(),
      automaticLayout: true,
      fontSize: 12.5,
      fontFamily: "Consolas, monospace",
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      tabSize: 4,
      wordWrap: "on",
      padding: { top: 8 },
    });
    decorations = editor.createDecorationsCollection();
    syncDecorations();
    editorLoading.value = false;
  })();
});
onUnmounted(() => {
  document.removeEventListener("mousedown", onDocPointer);
  if (setValueTimer !== null) clearTimeout(setValueTimer);
  editor?.dispose();
  editor = null;
});
</script>

<template>
  <div class="panel">
    <!-- 无标题栏：工具浮在代码右上角，不占布局高度，代码直接铺满整个区域 -->
    <div class="float-tools">
      <div class="hist-wrap">
        <button
          class="tool"
          :disabled="!project.root || !!restoringId"
          :title="project.root
            ? '历史版本：每次写入代码前自动备份，可一键回滚'
            : '请先选择项目目录'"
          @click="toggleHistory"
        >
          {{ restoringId ? "回滚中…" : "🕘 历史" }}
        </button>
        <div v-if="historyOpen" class="hist-menu">
          <div class="hist-head">历史版本（新 → 旧）</div>
          <div v-if="historyLoading" class="hist-empty">读取中…</div>
          <div v-else-if="!historyList.length" class="hist-empty">
            还没有快照：每次写入代码前会自动备份
          </div>
          <button
            v-for="h in historyList.slice(0, 20)"
            :key="h.id"
            class="hist-item"
            :disabled="!!restoringId"
            :title="`回滚到「${h.label}」：覆盖当前 src/ 并重新构建`"
            @click="restoreHistory(h)"
          >
            <span class="hist-label">{{ h.label }}</span>
            <span class="hist-meta">
              {{ fmtTs(h.ts) }} · {{ h.fileCount }} 个文件 · {{ (h.totalBytes / 1024).toFixed(1) }} KB
            </span>
          </button>
        </div>
      </div>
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
        class="tool primary"
        :disabled="savingCode || build.busy"
        :title="project.root
          ? '把编辑器中的最新代码覆盖写入本地文件，并立即触发一次本地编译（不走 AI）'
          : '请先选择项目目录'"
        @click="saveAndBuild"
      >
        {{ savingCode ? "保存中…" : "💾 保存并构建" }}
      </button>
    </div>

    <div v-if="agent.reviewing" class="review-toast">
      ⚔️ 审查员正在阅读代码…
    </div>

    <div class="editor-wrap">
      <div ref="editorEl" class="editor"></div>
      <div v-if="editorLoading && preview.code" class="empty editor-empty">
        编辑器加载中…
      </div>
      <div v-if="!preview.code" class="editor-empty empty-state">
        <div class="empty-art" aria-hidden="true">
          <svg viewBox="0 0 64 64" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round">
            <rect x="7" y="12" width="50" height="40" rx="9" />
            <path d="M24 27l-7 5 7 5M40 27l7 5-7 5M34 24l-4 16" />
          </svg>
        </div>
        <div class="empty-title">{{ project.root ? "等待代码生成" : "还没有项目目录" }}</div>
        <p class="empty-desc">
          {{
            project.root
              ? "在对话里描述需求，平台抓到代码后会实时显示在这里，可直接编辑再保存构建。"
              : "点左栏「＋ 新建项目」选择目录，或在对话栏点「＋」打开项目；AI 生成的代码会实时出现在这里。"
          }}
        </p>
      </div>
    </div>

  </div>
</template>

<style scoped>
.panel { display: flex; flex-direction: column; width: 100%; height: 100%; min-width: 0; position: relative; }
/* 「审查员阅读中」小窗（辩论模式的唯一残留提示） */
.review-toast {
  position: absolute; top: 10px; left: 50%; transform: translateX(-50%); z-index: 25;
  padding: 8px 16px; border-radius: 8px; font-size: 12.5px; font-weight: 600;
  color: #e9d5ff; background: rgba(46, 26, 71, 0.95);
  border: 1px solid rgba(199, 146, 234, 0.55);
  box-shadow: 0 8px 28px rgba(0, 0, 0, 0.5);
  animation: reviewPulse 1.2s ease-in-out infinite;
  pointer-events: none; white-space: nowrap;
}
@keyframes reviewPulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.6; } }
/* 浮层工具栏：右上角悬浮，不占高度、无灰色背景 */
.float-tools {
  position: absolute; top: 8px; right: 10px; z-index: 20;
  display: flex; align-items: center; gap: 8px;
}
.tool {
  font-size: 11px; padding: 3px 8px; border-radius: 4px; cursor: pointer;
  white-space: nowrap; flex-shrink: 0;
  border: 1px solid var(--border-color); background: var(--bg-elevated); color: var(--text-main);
}
.tool.primary {
  border: 1px solid rgba(110, 152, 255, 0.65);
  background: rgba(77, 107, 254, 0.14);
  color: #9db8ff; font-weight: 600;
  border-radius: 999px; padding: 3px 11px;
}
.tool:hover:not(:disabled) { border-color: var(--accent); color: #fff; }
.tool.primary:hover:not(:disabled) {
  border-color: #7aa2ff; background: rgba(77, 107, 254, 0.26); color: #c7d7ff;
}
/* 浅色主题：同样的蓝描边胶囊，字色压深保证可读 */
:global(:root[data-theme="light"]) .tool.primary {
  border-color: rgba(77, 107, 254, 0.5);
  background: rgba(77, 107, 254, 0.09);
  color: #3f5fd0;
}
:global(:root[data-theme="light"]) .tool.primary:hover:not(:disabled) {
  border-color: #4d6bfe; background: rgba(77, 107, 254, 0.16); color: #2b46b8;
}
.tool:disabled { opacity: 0.5; cursor: not-allowed; }
/* 历史版本下拉：与发送节奏菜单同款浮层 */
.hist-wrap { position: relative; flex-shrink: 0; }
.hist-menu {
  position: absolute; top: calc(100% + 6px); right: 0; z-index: 40;
  width: 268px; max-height: 320px; overflow-y: auto;
  display: flex; flex-direction: column; gap: 1px; padding: 4px;
  background: var(--bg-elevated); border: 1px solid var(--border-color);
  border-radius: 6px; box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
}
.hist-head { padding: 5px 9px 7px; font-size: 11px; color: var(--text-muted); }
.hist-empty { padding: 10px 9px; font-size: 12px; color: var(--text-muted); line-height: 1.6; }
.hist-item {
  display: flex; flex-direction: column; gap: 2px; text-align: left;
  padding: 7px 9px; border: none; border-radius: 4px; cursor: pointer;
  background: transparent; color: var(--text-main);
}
.hist-item:hover:not(:disabled) { background: var(--bg-panel); }
.hist-item:disabled { opacity: 0.5; cursor: not-allowed; }
.hist-label { font-size: 12.5px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.hist-meta { font-size: 10.5px; color: var(--text-muted); white-space: nowrap; }
.ver {
  font-size: 11px; color: var(--text-main); background: var(--bg-elevated);
  border: 1px solid var(--border-color); border-radius: 4px; padding: 1px 6px;
  max-width: 140px; white-space: nowrap; flex-shrink: 0;
}
.empty {
  flex: 1; display: flex; align-items: center; justify-content: center;
  color: var(--text-muted); font-size: 13px; padding: 20px;
}
/* Monaco 编辑器容器：v-show 常驻 DOM，切 tab 不销毁实例；底色跟随主题，避免浅色模式下露出一块黑边 */
.editor-wrap { position: relative; flex: 1; min-height: 0; background: var(--editor-bg); }
.editor { position: absolute; inset: 0; }
.editor-empty {
  position: absolute; inset: 0; z-index: 5; background: var(--editor-bg);
  text-align: center; line-height: 1.8;
}
/* 空状态：插画 + 标题 + 引导文案，区分「未选目录」和「等待生成」 */
.empty-state {
  display: flex; flex-direction: column; align-items: center; justify-content: center;
  gap: 10px; padding: 24px 28px; line-height: 1.5;
}
.empty-art {
  width: 64px; height: 64px; border-radius: 18px;
  display: flex; align-items: center; justify-content: center;
  color: var(--accent);
  background: linear-gradient(135deg, rgba(110, 168, 254, 0.16), rgba(167, 139, 250, 0.12));
  border: 1px solid var(--border-color);
}
.empty-art svg { width: 34px; height: 34px; }
.empty-title { font-size: 14px; font-weight: 700; color: var(--text-main); }
.empty-desc { margin: 0; max-width: 330px; font-size: 12px; line-height: 1.7; color: var(--text-muted); }
/* Diff 补丁新增行：绿色高亮（Monaco 装饰，命中 patch.addedLines 的行） */
:deep(.monaco-patched-line) {
  background: rgba(34, 197, 94, 0.14);
  box-shadow: inset 2px 0 0 rgba(34, 197, 94, 0.85);
}
</style>
