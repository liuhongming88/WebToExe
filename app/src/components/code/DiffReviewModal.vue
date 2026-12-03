<script setup lang="ts">
// 检查点 Diff 审阅：左 = 选中轮次快照，右 = 当前文件，只读并排对比。
// Monaco 懒加载，复用与 CodePreview 相同的 C++/Python 语法定义与自定义底色。
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from "vue";
import type * as Monaco from "monaco-editor/editor/editor.api";
import editorWorker from "monaco-editor/editor/editor.worker?worker";
import { api, errMsg } from "../../api/invoke";
import type { DiffHunk } from "../../api/modules/system";
import { useThemeStore } from "../../stores/theme";
import { useWebchatStore } from "../../stores/webchat";

self.MonacoEnvironment = { getWorker: () => new editorWorker() };

const props = defineProps<{
  root: string;
  path: string;
  /** 快照模式：检查点轮次 */
  round?: number;
  /** 数据源：snapshot（默认，检查点快照 vs 当前文件）| git（Git 两版本对比） */
  source?: "snapshot" | "git";
  /** git 模式：true = 暂存区 vs HEAD；false = 工作区 vs 暂存区 */
  staged?: boolean;
  /** 是否允许逐 hunk 决定并写回工作区（仅右侧是磁盘当前文件时开启） */
  reviewable?: boolean;
}>();
const emit = defineEmits<{
  (e: "close"): void;
  (e: "applied", payload: { path: string; newCode: string }): void;
}>();

/** 头部说明：快照轮次或 Git 两侧版本 */
const roundLabel = computed(() => {
  if (props.source === "git") {
    return props.staged ? "HEAD → 暂存区" : "暂存区 → 工作区";
  }
  return `第 ${props.round} 轮检查点 → 当前`;
});

const theme = useThemeStore();
const container = ref<HTMLDivElement | null>(null);
const loading = ref(true);
const errorText = ref("");
const originalText = ref("");
const modifiedText = ref("");
const hunks = ref<DiffHunk[]>([]);
/** 被切到「还原旧版」的 hunk 下标；未标记即保留新版 */
const rejected = ref<Set<number>>(new Set());
const applying = ref(false);
const applyError = ref("");
const rejectedCount = computed(() => rejected.value.size);

let monaco: typeof Monaco | null = null;
let monacoLoading: Promise<typeof Monaco> | null = null;
let diffEditor: Monaco.editor.IStandaloneDiffEditor | null = null;

function loadMonaco(): Promise<typeof Monaco> {
  if (monaco) return Promise.resolve(monaco);
  if (!monacoLoading) {
    monacoLoading = Promise.all([
      import("monaco-editor/editor/editor.api"),
      import("monaco-editor/languages/definitions/cpp/register"),
      import("monaco-editor/languages/definitions/python/register"),
    ]).then(([api]) => (monaco = api));
  }
  return monacoLoading;
}

/** 只注册了 C++/Python 高亮；其余语言按纯文本展示（Diff 仍需正确显示） */
function langOf(path: string): string {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  if (["c", "cpp", "cc", "cxx", "h", "hpp", "hh", "hxx"].includes(ext)) return "cpp";
  if (["py", "pyw"].includes(ext)) return "python";
  return "plaintext";
}

const DARK = "wte-diff-dark";
const LIGHT = "wte-diff-light";

/** 从设计令牌读底色（Monaco 主题只认具体颜色值） */
function bgFrom(token: string, fallback: string): string {
  const v = getComputedStyle(document.documentElement).getPropertyValue(token).trim();
  return /^#[0-9a-f]{6}$/i.test(v) ? v : fallback;
}

function ensureThemes(m: typeof Monaco) {
  m.editor.defineTheme(DARK, {
    base: "vs-dark",
    inherit: true,
    rules: [],
    colors: { "editor.background": bgFrom("--surface-0", "#070a12") },
  });
  m.editor.defineTheme(LIGHT, {
    base: "vs",
    inherit: true,
    rules: [],
    colors: { "editor.background": bgFrom("--surface-1", "#ffffff") },
  });
}

/** Git 模式：按暂存/工作区取出「左 = 旧版本，右 = 新版本」 */
async function readGitPair(): Promise<[string, string]> {
  if (props.staged) {
    const [head, index] = await Promise.all([
      api.gitShowFile(props.root, props.path, "head"),
      api.gitShowFile(props.root, props.path, "index"),
    ]);
    return [head.content, index.content];
  }
  const [index, cur] = await Promise.all([
    api.gitShowFile(props.root, props.path, "index"),
    api.readProjectFiles(props.root, [props.path]),
  ]);
  return [index.content, cur.files.find((f) => f.path === props.path)?.code ?? ""];
}

async function setup() {
  let originalCode = "";
  let modifiedCode = "";
  try {
    if (props.source === "git") {
      [originalCode, modifiedCode] = await readGitPair();
    } else {
      if (props.round == null) throw new Error("缺少检查点轮次");
      const [snap, cur] = await Promise.all([
        api.readSnapshotFile(props.root, props.round, props.path),
        api.readProjectFiles(props.root, [props.path]),
      ]);
      originalCode = snap.present ? snap.code : "";
      modifiedCode = cur.files.find((f) => f.path === props.path)?.code ?? "";
    }
    originalText.value = originalCode;
    modifiedText.value = modifiedCode;
    if (props.reviewable) {
      hunks.value = await api.computeDiffHunks(originalCode, modifiedCode);
    }
  } catch (e) {
    errorText.value = errMsg(e);
  } finally {
    loading.value = false;
  }
  if (errorText.value) return;

  await nextTick();
  const m = await loadMonaco();
  if (!container.value) return;
  ensureThemes(m);
  const lang = langOf(props.path);
  const original = m.editor.createModel(originalCode, lang);
  const modified = m.editor.createModel(modifiedCode, lang);
  diffEditor = m.editor.createDiffEditor(container.value, {
    readOnly: true,
    automaticLayout: true,
    renderSideBySide: true,
    fontSize: 13,
    minimap: { enabled: false },
    scrollBeyondLastLine: false,
    renderOverviewRuler: false,
    ignoreTrimWhitespace: true,
  });
  diffEditor.setModel({ original, modified });
  m.editor.setTheme(theme.isDark ? DARK : LIGHT);
}

function onKey(e: KeyboardEvent) {
  if (e.key === "Escape") emit("close");
}

function isRejected(index: number): boolean {
  return rejected.value.has(index);
}

function toggleRejected(index: number) {
  const next = new Set(rejected.value);
  if (next.has(index)) next.delete(index);
  else next.add(index);
  rejected.value = next;
}

/** 点击 hunk 标题定位到右侧对应行，便于在长 diff 中核对上下文 */
function revealHunk(h: DiffHunk) {
  const editor = diffEditor?.getModifiedEditor();
  if (!editor) return;
  const line = Math.max(1, h.newStart);
  editor.revealLineInCenter(line);
  editor.setPosition({ lineNumber: line, column: 1 });
}

async function applyDecisions() {
  if (!props.reviewable || applying.value || !rejectedCount.value) return;
  applying.value = true;
  applyError.value = "";
  try {
    const r = await api.applyDiffHunks(
      props.root,
      props.path,
      originalText.value,
      modifiedText.value,
      [...rejected.value].sort((a, b) => a - b),
    );
    emit("applied", { path: props.path, newCode: r.newCode });
  } catch (e) {
    applyError.value = errMsg(e);
  } finally {
    applying.value = false;
  }
}

onMounted(() => {
  // 全屏 Diff 审阅必须收起右栏原生网页，否则被 HWND 压住看不见
  void useWebchatStore().setOverlay(true);
  window.addEventListener("keydown", onKey);
  void setup();
});

onBeforeUnmount(() => {
  void useWebchatStore().setOverlay(false);
  window.removeEventListener("keydown", onKey);
  const model = diffEditor?.getModel();
  diffEditor?.dispose();
  model?.original.dispose();
  model?.modified.dispose();
  diffEditor = null;
});
</script>

<template>
  <Teleport to="body">
    <div class="diff-mask" @click.self="emit('close')">
      <div class="diff-card" :class="{ review: reviewable }">
        <div class="diff-head">
          <span class="diff-title">🔀 Diff 审阅</span>
          <span class="diff-path" :title="path">{{ path }}</span>
          <span class="diff-round">{{ roundLabel }}</span>
          <button class="diff-close" title="关闭（Esc）" @click="emit('close')">✕</button>
        </div>

        <div v-if="loading" class="diff-empty">
          {{ source === 'git' ? '正在读取 Git 版本…' : '正在读取快照与当前文件…' }}
        </div>
        <div v-else-if="errorText" class="diff-empty err">{{ errorText }}</div>
        <div v-show="!loading && !errorText" class="diff-content">
          <div ref="container" class="diff-body"></div>
          <aside v-if="reviewable" class="hunk-side">
            <div class="hunk-side-head">
              <span>逐块审阅</span>
              <span class="hunk-total">{{ hunks.length }} 块</span>
            </div>
            <div v-if="!hunks.length" class="hunk-empty">两个版本没有差异</div>
            <div
              v-for="h in hunks"
              :key="h.index"
              class="hunk-row"
              :class="{ rejected: isRejected(h.index) }"
              :title="`旧版第 ${h.oldStart} 行 → 新版第 ${h.newStart} 行`"
              @click="revealHunk(h)"
            >
              <span class="hunk-title">#{{ h.index + 1 }} · 行 {{ h.newStart }}</span>
              <span class="hunk-stat">+{{ h.added }} −{{ h.removed }}</span>
              <button
                class="hunk-decision"
                :title="isRejected(h.index) ? '点击改为保留新版' : '点击还原这一块到旧版'"
                @click.stop="toggleRejected(h.index)"
              >
                {{ isRejected(h.index) ? "↩ 还原旧版" : "✓ 保留新版" }}
              </button>
            </div>
            <div v-if="hunks.length" class="hunk-help">
              默认全部保留新版；把不满意的块切为「还原旧版」，再点下方按钮写回。
            </div>
          </aside>
        </div>

        <div class="diff-foot">
          <span class="diff-legend">
            <b class="del">左</b>
            {{ source === 'git' ? (staged ? 'HEAD 版本' : '暂存区版本') : '快照内容' }}
            ·
            <b class="add">右</b>
            {{ source === 'git' ? (staged ? '暂存区版本' : '工作区文件') : '当前文件' }}（只读）
          </span>
          <span v-if="applyError" class="diff-apply-error" :title="applyError">{{ applyError }}</span>
          <button
            v-if="reviewable"
            class="diff-btn apply"
            :disabled="applying || !rejectedCount || !hunks.length"
            :title="rejectedCount ? '把所选块还原为旧版，其余保持新版' : '全部保留新版，无需写回'"
            @click="applyDecisions"
          >
            {{ applying ? "写回中…" : rejectedCount ? `还原所选 ${rejectedCount} 块` : "全部保留新版" }}
          </button>
          <button class="diff-btn" @click="emit('close')">关闭</button>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.diff-mask {
  position: fixed;
  inset: 0;
  z-index: 4000;
  background: rgba(0, 0, 0, 0.55);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
}
.diff-card {
  width: min(1240px, 94vw);
  height: min(840px, 86vh);
  display: flex;
  flex-direction: column;
  background: var(--surface-1);
  border: 1px solid var(--line-strong);
  border-radius: 10px;
  overflow: hidden;
  box-shadow: 0 24px 64px rgba(0, 0, 0, 0.45);
}
.diff-head {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 12px;
  border-bottom: 1px solid var(--line);
  flex-shrink: 0;
}
.diff-title { font-size: 13px; font-weight: 600; color: var(--t1); flex-shrink: 0; }
.diff-path {
  font-family: var(--font-mono);
  font-size: 12px;
  color: var(--t2);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}
.diff-round { margin-left: auto; font-size: 11.5px; color: var(--t2); flex-shrink: 0; }
.diff-close {
  background: transparent;
  border: none;
  color: var(--t2);
  cursor: pointer;
  font-size: 13px;
  padding: 3px 6px;
  border-radius: 6px;
  flex-shrink: 0;
}
.diff-close:hover { color: var(--t1); background: var(--ink-1); }
.diff-card.review { width: min(1420px, 96vw); }
.diff-content {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: row;
}
.diff-body { flex: 1; min-width: 0; min-height: 0; }
.hunk-side {
  width: 252px;
  flex-shrink: 0;
  overflow: auto;
  padding: 8px;
  border-left: 1px solid var(--line);
  background: var(--surface-0);
}
.hunk-side-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 2px 4px 8px;
  color: var(--t1);
  font-size: 12px;
  font-weight: 600;
}
.hunk-total { color: var(--t2); font-size: 11px; font-weight: 400; }
.hunk-empty { padding: 20px 6px; text-align: center; color: var(--t2); font-size: 12px; }
.hunk-row {
  display: grid;
  grid-template-columns: 1fr auto;
  gap: 4px 6px;
  align-items: center;
  padding: 7px;
  margin-bottom: 5px;
  border: 1px solid var(--line);
  border-radius: 6px;
  cursor: pointer;
}
.hunk-row:hover { border-color: var(--accent); }
.hunk-row.rejected { border-color: var(--c-alert); background: var(--ink-1); }
.hunk-title { color: var(--t1); font-family: var(--font-mono); font-size: 11px; }
.hunk-stat { color: var(--t2); font-family: var(--font-mono); font-size: 10.5px; }
.hunk-decision {
  grid-column: 1 / -1;
  border: none;
  border-radius: 4px;
  padding: 4px 6px;
  background: var(--surface-2);
  color: var(--c-ok, #3fb950);
  font-family: inherit;
  font-size: 11px;
  cursor: pointer;
}
.hunk-row.rejected .hunk-decision { color: var(--c-alert); }
.hunk-help { padding: 6px 4px; color: var(--t2); font-size: 11px; line-height: 1.6; }
.diff-empty {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--t2);
  font-size: 13px;
  padding: 24px;
  text-align: center;
}
.diff-empty.err { color: var(--c-alert); }
.diff-foot {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 12px;
  border-top: 1px solid var(--line);
  flex-shrink: 0;
}
.diff-legend { font-size: 11.5px; color: var(--t2); }
.diff-legend .del { color: var(--c-alert); }
.diff-legend .add { color: var(--c-ok, #3fb950); }
.diff-btn {
  margin-left: auto;
  background: transparent;
  border: 1px solid var(--line-strong);
  border-radius: 6px;
  color: var(--t1);
  font-family: inherit;
  font-size: 12px;
  padding: 4px 12px;
  cursor: pointer;
}
.diff-btn:hover { border-color: var(--accent); }
.diff-btn:disabled { opacity: 0.5; cursor: not-allowed; }
.diff-btn.apply { margin-left: auto; }
.diff-btn.apply + .diff-btn { margin-left: 0; }
.diff-apply-error {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--c-alert);
  font-size: 11.5px;
}
</style>
