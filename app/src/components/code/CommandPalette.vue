<script setup lang="ts">
// P0-3 命令面板 / 快速打开 / 全局搜索（单一面板，三模式）：
//   Ctrl+P        → 按路径快速打开文件
//   Ctrl+Shift+P  → 命令面板（面板开关 / 构建 / 设置等）
//   Ctrl+Shift+F  → 全项目源码搜索，命中行点击跳转
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useRouter } from "vue-router";
import { api, errMsg } from "../../api/invoke";
import type { GrepHit } from "../../api/types";
import { fuzzyScore, useCommandPaletteStore } from "../../stores/commandPalette";
import { useBuildStore } from "../../stores/build";
import { useLayoutStore } from "../../stores/layout";
import { useLogStore } from "../../stores/log";
import { usePreviewStore } from "../../stores/preview";
import { useProblemsStore } from "../../stores/problems";
import { useProjectStore } from "../../stores/project";
import { useThemeStore } from "../../stores/theme";

interface PaletteCommand {
  id: string;
  title: string;
  run: () => void | Promise<void>;
}

const palette = useCommandPaletteStore();
const project = useProjectStore();
const preview = usePreviewStore();
const log = useLogStore();
const problems = useProblemsStore();
const layout = useLayoutStore();
const build = useBuildStore();
const theme = useThemeStore();
const router = useRouter();

const input = ref<HTMLInputElement | null>(null);
const query = ref("");
const active = ref(0);

const files = ref<string[]>([]);
const filesRoot = ref("");
const loadingFiles = ref(false);

const hits = ref<GrepHit[]>([]);
const searching = ref(false);
const searchTruncated = ref(false);
let searchTimer: ReturnType<typeof setTimeout> | null = null;
let searchSeq = 0;

const commands: PaletteCommand[] = [
  { id: "files-panel", title: "项目文件：显示 / 收起文件树", run: () => layout.toggleFiles() },
  { id: "problems", title: "问题：打开诊断面板", run: () => { layout.showFiles = true; } },
  { id: "clear-problems", title: "问题：清空诊断列表", run: () => problems.clear() },
  { id: "toggle-code", title: "视图：显示 / 隐藏代码预览", run: () => layout.toggleCode() },
  { id: "toggle-log", title: "视图：显示 / 隐藏执行日志", run: () => layout.toggleLog() },
  {
    id: "rebuild",
    title: "构建：重新编译当前项目",
    run: () => {
      if (!project.root) {
        log.push("SYS", "请先选择项目目录，再重新构建", "warn");
        return;
      }
      return build.start(project.root);
    },
  },
  { id: "theme", title: "外观：切换深色 / 浅色主题", run: () => theme.toggle() },
  { id: "settings", title: "设置：打开全局设置", run: () => router.push("/settings") },
  { id: "video", title: "视频：打开视频生成终端", run: () => router.push("/video") },
];

const modeLabel = computed(() =>
  palette.mode === "files" ? "快速打开" : palette.mode === "commands" ? "命令面板" : "全局搜索",
);
const placeholder = computed(() =>
  palette.mode === "files"
    ? "输入文件名或路径…"
    : palette.mode === "commands"
      ? "输入命令名称…"
      : "输入关键词，全项目搜索源码…",
);

const fileMatches = computed(() => {
  const q = query.value.trim();
  if (!q) return files.value.slice(0, 60);
  return files.value
    .map((p) => ({ p, s: fuzzyScore(p, q) }))
    .filter((x) => x.s >= 0)
    .sort((a, b) => b.s - a.s)
    .slice(0, 60)
    .map((x) => x.p);
});

const commandMatches = computed(() => {
  const q = query.value.trim();
  if (!q) return commands;
  return commands
    .map((c) => ({ c, s: fuzzyScore(c.title, q) }))
    .filter((x) => x.s >= 0)
    .sort((a, b) => b.s - a.s)
    .map((x) => x.c);
});

const resultCount = computed(() =>
  palette.mode === "files"
    ? fileMatches.value.length
    : palette.mode === "commands"
      ? commandMatches.value.length
      : hits.value.length,
);
watch(resultCount, (n) => {
  if (active.value >= n) active.value = 0;
});

async function loadFiles(force = false) {
  if (!project.root) {
    files.value = [];
    filesRoot.value = "";
    return;
  }
  if (!force && filesRoot.value === project.root && files.value.length) return;
  loadingFiles.value = true;
  try {
    const list = await api.listProjectFiles(project.root);
    files.value = list.map((f) => f.path);
    filesRoot.value = project.root;
  } catch (e) {
    files.value = [];
    log.push("SYS", `读取项目文件失败：${errMsg(e)}`, "err");
  } finally {
    loadingFiles.value = false;
  }
}

async function runSearch(text: string) {
  const root = project.root;
  const q = text.trim();
  if (!root || !q) {
    hits.value = [];
    searchTruncated.value = false;
    return;
  }
  const seq = ++searchSeq;
  searching.value = true;
  try {
    const r = await api.grepProject(root, q, 200);
    if (seq !== searchSeq) return; // 丢弃过期结果
    hits.value = r.hits;
    searchTruncated.value = r.truncated;
  } catch (e) {
    if (seq === searchSeq) {
      hits.value = [];
      log.push("SYS", `全局搜索失败：${errMsg(e)}`, "err");
    }
  } finally {
    if (seq === searchSeq) searching.value = false;
  }
}

/** 执行当前高亮项（Enter / 点击） */
async function execute(index = active.value) {
  if (palette.mode === "commands") {
    const c = commandMatches.value[index];
    if (!c) return;
    palette.hide();
    await c.run();
    return;
  }
  if (palette.mode === "files") {
    const p = fileMatches.value[index];
    if (!p || !project.root) return;
    palette.hide();
    const ok = await preview.openFile(project.root, p);
    if (ok) layout.showCode = true;
    else log.push("SYS", `无法打开文件：${p}`, "warn");
    return;
  }
  const hit = hits.value[index];
  if (!hit || !project.root) return;
  palette.hide();
  const ok = await preview.jumpTo(project.root, hit.path, hit.line, 1);
  if (ok) layout.showCode = true;
  else log.push("SYS", `无法定位：${hit.path}:${hit.line}`, "warn");
}

function move(delta: number) {
  const n = resultCount.value;
  if (!n) return;
  active.value = (active.value + delta + n) % n;
  void nextTick(() => {
    document.querySelector<HTMLElement>(".cp-item.active")?.scrollIntoView({ block: "nearest" });
  });
}

function onInputKey(e: KeyboardEvent) {
  if (e.key === "ArrowDown") {
    e.preventDefault();
    move(1);
  } else if (e.key === "ArrowUp") {
    e.preventDefault();
    move(-1);
  } else if (e.key === "Enter") {
    e.preventDefault();
    void execute();
  } else if (e.key === "Escape") {
    e.preventDefault();
    palette.hide();
  }
}

/** 全局快捷键：捕获阶段拦截，避免被 Monaco / 浏览器默认行为吃掉 */
function onGlobalKey(e: KeyboardEvent) {
  const mod = e.ctrlKey || e.metaKey;
  if (!mod) {
    if (e.key === "Escape" && palette.open) {
      e.preventDefault();
      palette.hide();
    }
    return;
  }
  const k = e.key.toLowerCase();
  if (k === "p" && !e.shiftKey) {
    e.preventDefault();
    palette.show("files");
  } else if (k === "p" && e.shiftKey) {
    e.preventDefault();
    palette.show("commands");
  } else if (k === "f" && e.shiftKey) {
    e.preventDefault();
    palette.show("search");
  }
}

watch(
  () => palette.open,
  (open) => {
    if (!open) return;
    query.value = "";
    active.value = 0;
    hits.value = [];
    searchTruncated.value = false;
    if (palette.mode === "files") void loadFiles(true);
    void nextTick(() => input.value?.focus());
  },
);

watch(
  () => palette.mode,
  (m) => {
    if (!palette.open) return;
    query.value = "";
    active.value = 0;
    hits.value = [];
    searchTruncated.value = false;
    if (m === "files") void loadFiles(true);
    void nextTick(() => input.value?.focus());
  },
);

watch(query, (q) => {
  active.value = 0;
  if (palette.mode !== "search") return;
  if (searchTimer) clearTimeout(searchTimer);
  searchTimer = setTimeout(() => void runSearch(q), 220);
});

onMounted(() => window.addEventListener("keydown", onGlobalKey, true));
onBeforeUnmount(() => {
  window.removeEventListener("keydown", onGlobalKey, true);
  if (searchTimer) clearTimeout(searchTimer);
});
</script>

<template>
  <Teleport to="body">
    <div v-if="palette.open" class="cp-mask" @click.self="palette.hide()">
      <div class="cp-card">
        <div class="cp-head">
          <span class="cp-mode">{{ modeLabel }}</span>
          <input
            ref="input"
            v-model="query"
            class="cp-input"
            :placeholder="placeholder"
            spellcheck="false"
            @keydown="onInputKey"
          />
        </div>

        <div class="cp-list">
          <!-- 快速打开 -->
          <template v-if="palette.mode === 'files'">
            <div v-if="!project.root" class="cp-empty">还没有项目目录，先在中间输入需求生成项目</div>
            <div v-else-if="loadingFiles" class="cp-empty">正在读取文件…</div>
            <div v-else-if="!fileMatches.length" class="cp-empty">没有匹配的文件</div>
            <div
              v-for="(p, i) in fileMatches"
              :key="p"
              class="cp-item"
              :class="{ active: i === active }"
              @click="execute(i)"
              @mouseenter="active = i"
            >
              <span class="cp-icon">📄</span>
              <span class="cp-title">{{ p }}</span>
            </div>
          </template>

          <!-- 命令面板 -->
          <template v-else-if="palette.mode === 'commands'">
            <div v-if="!commandMatches.length" class="cp-empty">没有匹配的命令</div>
            <div
              v-for="(c, i) in commandMatches"
              :key="c.id"
              class="cp-item"
              :class="{ active: i === active }"
              @click="execute(i)"
              @mouseenter="active = i"
            >
              <span class="cp-icon">⌘</span>
              <span class="cp-title">{{ c.title }}</span>
            </div>
          </template>

          <!-- 全局搜索 -->
          <template v-else>
            <div v-if="!project.root" class="cp-empty">还没有项目目录，先在中间输入需求生成项目</div>
            <div v-else-if="!query.trim()" class="cp-empty">输入关键词，全项目搜索源码</div>
            <div v-else-if="searching" class="cp-empty">搜索中…</div>
            <div v-else-if="!hits.length" class="cp-empty">没有匹配内容</div>
            <div
              v-for="(h, i) in hits"
              :key="`${h.path}:${h.line}:${i}`"
              class="cp-item search"
              :class="{ active: i === active }"
              @click="execute(i)"
              @mouseenter="active = i"
            >
              <span class="cp-icon">🔎</span>
              <span class="cp-hit">
                <span class="cp-hit-path">{{ h.path }}<b> : {{ h.line }}</b></span>
                <span class="cp-hit-text">{{ h.text }}</span>
              </span>
            </div>
            <div v-if="searchTruncated" class="cp-more">结果过多，仅显示前 200 条</div>
          </template>
        </div>

        <div class="cp-foot">
          <span>↑↓ 选择 · Enter 打开 · Esc 关闭</span>
          <span class="cp-keys"><b>Ctrl+P</b> 文件 · <b>Ctrl+Shift+P</b> 命令 · <b>Ctrl+Shift+F</b> 搜索</span>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.cp-mask {
  position: fixed;
  inset: 0;
  z-index: 4100;
  background: rgba(0, 0, 0, 0.5);
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding-top: 12vh;
}
.cp-card {
  width: min(760px, 94vw);
  max-height: 70vh;
  display: flex;
  flex-direction: column;
  background: var(--surface-1);
  border: 1px solid var(--line-strong);
  border-radius: 10px;
  overflow: hidden;
  box-shadow: 0 24px 64px rgba(0, 0, 0, 0.45);
}
.cp-head {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 14px;
  border-bottom: 1px solid var(--line);
  flex-shrink: 0;
}
.cp-mode {
  flex-shrink: 0;
  font-size: 10.5px;
  padding: 2px 7px;
  border-radius: 6px;
  color: var(--accent);
  border: 1px solid var(--line-strong);
  background: var(--surface-0);
}
.cp-input {
  flex: 1;
  min-width: 0;
  background: transparent;
  border: none;
  outline: none;
  color: var(--t1);
  font-family: inherit;
  font-size: 15px;
}
.cp-list {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 4px 0;
}
.cp-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 14px;
  cursor: pointer;
  color: var(--t1);
}
.cp-item.active { background: var(--surface-2); }
.cp-icon { flex-shrink: 0; width: 16px; text-align: center; font-size: 12px; }
.cp-title {
  font-family: var(--font-mono);
  font-size: 12.5px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cp-item.search { align-items: flex-start; }
.cp-hit { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.cp-hit-path {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--t2);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cp-hit-path b { color: var(--accent); font-weight: 600; }
.cp-hit-text {
  font-family: var(--font-mono);
  font-size: 12px;
  color: var(--t1);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cp-empty {
  padding: 24px 14px;
  text-align: center;
  color: var(--t2);
  font-size: 12.5px;
}
.cp-more { padding: 6px 14px; color: var(--t2); font-size: 11px; }
.cp-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 7px 14px;
  border-top: 1px solid var(--line);
  color: var(--t2);
  font-size: 10.5px;
  flex-shrink: 0;
}
.cp-keys b { color: var(--t1); font-weight: 600; }
</style>
