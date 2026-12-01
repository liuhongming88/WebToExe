<script setup lang="ts">
// 检查点 Diff 审阅：左 = 选中轮次快照，右 = 当前文件，只读并排对比。
// Monaco 懒加载，复用与 CodePreview 相同的 C++/Python 语法定义与自定义底色。
import { nextTick, onBeforeUnmount, onMounted, ref } from "vue";
import type * as Monaco from "monaco-editor/editor/editor.api";
import editorWorker from "monaco-editor/editor/editor.worker?worker";
import { api, errMsg } from "../../api/invoke";
import { useThemeStore } from "../../stores/theme";

self.MonacoEnvironment = { getWorker: () => new editorWorker() };

const props = defineProps<{ root: string; round: number; path: string }>();
const emit = defineEmits<{ (e: "close"): void }>();

const theme = useThemeStore();
const container = ref<HTMLDivElement | null>(null);
const loading = ref(true);
const errorText = ref("");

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

async function setup() {
  let originalCode = "";
  let modifiedCode = "";
  try {
    const [snap, cur] = await Promise.all([
      api.readSnapshotFile(props.root, props.round, props.path),
      api.readProjectFiles(props.root, [props.path]),
    ]);
    originalCode = snap.present ? snap.code : "";
    modifiedCode = cur.files.find((f) => f.path === props.path)?.code ?? "";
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
  });
  diffEditor.setModel({ original, modified });
  m.editor.setTheme(theme.isDark ? DARK : LIGHT);
}

function onKey(e: KeyboardEvent) {
  if (e.key === "Escape") emit("close");
}

onMounted(() => {
  window.addEventListener("keydown", onKey);
  void setup();
});

onBeforeUnmount(() => {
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
      <div class="diff-card">
        <div class="diff-head">
          <span class="diff-title">🔀 Diff 审阅</span>
          <span class="diff-path" :title="path">{{ path }}</span>
          <span class="diff-round">第 {{ round }} 轮检查点 → 当前</span>
          <button class="diff-close" title="关闭（Esc）" @click="emit('close')">✕</button>
        </div>

        <div v-if="loading" class="diff-empty">正在读取快照与当前文件…</div>
        <div v-else-if="errorText" class="diff-empty err">{{ errorText }}</div>
        <div v-show="!loading && !errorText" ref="container" class="diff-body"></div>

        <div class="diff-foot">
          <span class="diff-legend"><b class="del">左</b> 快照内容 · <b class="add">右</b> 当前文件（只读）</span>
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
.diff-body { flex: 1; min-height: 0; }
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
</style>
