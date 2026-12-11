<script setup lang="ts">
// P0-1 右栏「项目文件」侧栏：文件树 + 检查点 Diff 审阅。
// 文件树点击 → 读源码写入 preview（复用右栏 Monaco），并保留多标签；
// 变更页按快照轮次列出改动文件，点击打开 Monaco DiffEditor，支持一键回滚。
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import { api, errMsg } from "../../api/invoke";
import type { GitCommit, GitFileEntry, GitStatus } from "../../api/modules/git";
import { useBuildStore } from "../../stores/build";
import { useLayoutStore } from "../../stores/layout";
import { useLogStore } from "../../stores/log";
import { diffSummary, usePreviewStore } from "../../stores/preview";
import { useProjectStore } from "../../stores/project";
import { useProblemsStore, type ProblemItem } from "../../stores/problems";
import { useEditorTabsStore, type EditorTab } from "../../stores/editorTabs";
import { useCommandPaletteStore } from "../../stores/commandPalette";
import DiffReviewModal from "./DiffReviewModal.vue";

interface FileNode {
  name: string;
  path: string;
  isDir: boolean;
  children: FileNode[];
}
interface SnapshotInfo {
  round: number;
  tsMs: number;
  files: string[];
}
interface ChangedFile {
  path: string;
  added: number;
  removed: number;
}

const layout = useLayoutStore();
const project = useProjectStore();
const preview = usePreviewStore();
const log = useLogStore();
const build = useBuildStore();
const problems = useProblemsStore();
const tabsStore = useEditorTabsStore();
const cp = useCommandPaletteStore();

const tab = ref<"files" | "changes" | "git" | "problems">("files");
const filter = ref("");
const loading = ref(false);
const opening = ref("");
const files = ref<string[]>([]);
const tree = ref<FileNode[]>([]);
const collapsedDirs = ref<Set<string>>(new Set());
/** 文件树右键菜单 */
const nodeMenu = ref<{ x: number; y: number; node: FileNode } | null>(null);
/** 标签右键菜单 */
const tabMenu = ref<{ x: number; y: number; path: string } | null>(null);
/** 键盘导航当前聚焦行下标 */
const focusIdx = ref(-1);
/** 文件树拖拽源路径 */
const dragSrc = ref("");
/** 标签拖拽源路径 */
const dragTab = ref("");
/** 外部变更轮询定时器 */
let watchTimer: ReturnType<typeof setInterval> | null = null;

// ---------- 变更 / Diff 审阅 ----------
const snapshots = ref<SnapshotInfo[]>([]);
const round = ref<number | null>(null);
const changed = ref<ChangedFile[]>([]);
const changesLoading = ref(false);
const rollingBack = ref(false);
/** 正在查看 Diff 的文件；null = 未打开 */
const diffPath = ref<string | null>(null);

// ---------- Git 集成 ----------
const gitState = ref<GitStatus | null>(null);
const gitBranches = ref<string[]>([]);
const gitLogs = ref<GitCommit[]>([]);
const gitMsg = ref("");
const gitBusy = ref(false);
const gitError = ref("");
/** 正在查看的 Git Diff；staged=true 对比暂存区与 HEAD */
const gitDiffTarget = ref<{ path: string; staged: boolean } | null>(null);

/** 已暂存文件（同一文件可能同时出现在两个分组里） */
const gitStaged = computed(() => (gitState.value?.files ?? []).filter((f) => f.staged));
/** 未暂存 / 未跟踪文件 */
const gitUnstaged = computed(() =>
  (gitState.value?.files ?? []).filter((f) => !f.staged && (f.untracked || f.worktree !== " ")),
);

/** 目录优先、同类型按名称排序 */
function sortNodes(nodes: FileNode[]) {
  nodes.sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1));
  for (const n of nodes) if (n.isDir) sortNodes(n.children);
}

/** 扁平相对路径 → 嵌套目录树 */
function buildTree(paths: string[]): FileNode[] {
  const root: FileNode = { name: "", path: "", isDir: true, children: [] };
  const dirMap = new Map<string, FileNode>();
  for (const p of paths) {
    const segs = p.split("/").filter(Boolean);
    let cur = root;
    let acc = "";
    segs.forEach((seg, i) => {
      acc = acc ? `${acc}/${seg}` : seg;
      if (i === segs.length - 1) {
        cur.children.push({ name: seg, path: p, isDir: false, children: [] });
        return;
      }
      let dir = dirMap.get(acc);
      if (!dir) {
        dir = { name: seg, path: acc, isDir: true, children: [] };
        dirMap.set(acc, dir);
        cur.children.push(dir);
      }
      cur = dir;
    });
  }
  sortNodes(root.children);
  return root.children;
}

/** 过滤命中：目录只要任一子节点命中就保留 */
function matches(node: FileNode, q: string): boolean {
  if (!q) return true;
  if (node.isDir) {
    return node.name.toLowerCase().includes(q) || node.children.some((c) => matches(c, q));
  }
  return node.path.toLowerCase().includes(q);
}

interface Row {
  node: FileNode;
  depth: number;
}
/** 按折叠态 + 搜索词拍平成可渲染行 */
const rows = computed<Row[]>(() => {
  const q = filter.value.trim().toLowerCase();
  const out: Row[] = [];
  const walk = (nodes: FileNode[], depth: number) => {
    for (const n of nodes) {
      if (!matches(n, q)) continue;
      out.push({ node: n, depth });
      // 搜索时强制展开，避免命中结果被折叠目录藏起来
      if (n.isDir && (q || !collapsedDirs.value.has(n.path))) walk(n.children, depth + 1);
    }
  };
  walk(tree.value, 0);
  return out;
});

async function refreshFiles() {
  if (!project.root) {
    files.value = [];
    tree.value = [];
    return;
  }
  loading.value = true;
  try {
    const list = await api.listProjectFiles(project.root);
    files.value = list.map((f) => f.path);
    tree.value = buildTree(files.value);
  } catch (e) {
    log.push("SYS", `读取项目文件失败：${errMsg(e)}`, "err");
  } finally {
    loading.value = false;
  }
}

function toggleDir(node: FileNode) {
  if (!node.isDir) return;
  const next = new Set(collapsedDirs.value);
  if (next.has(node.path)) next.delete(node.path);
  else next.add(node.path);
  collapsedDirs.value = next;
}

function activate(t: EditorTab) {
  tabsStore.activate(t.path);
  layout.showCode = true;
  preview.activePath = t.path;
}

/** 问题面板点击：打开对应文件并定位到报错行列 */
async function gotoProblem(p: ProblemItem) {
  if (!project.root || !p.file) return;
  const ok = await preview.jumpTo(project.root, p.file, p.line, p.column || 1);
  if (!ok) log.push("SYS", `无法定位问题文件：${p.file}`, "warn");
}

/** 问题图标：fatal/error ⛔，warning ⚠，note ℹ */
function problemIcon(s: string): string {
  if (s === "warning") return "⚠";
  if (s === "note") return "ℹ";
  return "⛔";
}

/** 点击文件：已开标签直接切换，否则读源码后新开标签 */
async function openFile(path: string) {
  if (!project.root || opening.value) return;
  const exist = tabsStore.tabs.find((t) => t.path === path);
  if (exist) {
    activate(exist);
    return;
  }
  opening.value = path;
  try {
    const bundle = await api.readProjectFiles(project.root, [path]);
    const f = bundle.files.find((x) => x.path === path) ?? bundle.files[0];
    if (!f) {
      log.push("SYS", `文件读取失败：${path}`, "warn");
      return;
    }
    tabsStore.open(path, f.code, f.bytes);
    cp.recordRecent(project.root, path);
    layout.showCode = true;
    preview.setActive(f.code, path, `文件 · ${path.split("/").pop() ?? path}`);
  } catch (e) {
    log.push("SYS", `文件读取失败：${errMsg(e)}`, "err");
  } finally {
    opening.value = "";
  }
}

function closeTab(path: string) {
  if (tabsStore.isDirty(path)) {
    const ok = window.confirm(`「${path}」有未保存的修改，确定关闭？`);
    if (!ok) return;
  }
  const next = tabsStore.close(path);
  preview.activePath = next;
  if (next) layout.showCode = true;
}

/** 重新读取当前标签内容（文件被主脑改过后手动刷新） */
async function reloadActive() {
  const t = tabsStore.activeTab;
  if (!t || !project.root) return;
  try {
    const bundle = await api.readProjectFiles(project.root, [t.path]);
    const f = bundle.files.find((x) => x.path === t.path);
    if (!f) return;
    tabsStore.reload(t.path, f.code, f.bytes);
  } catch (e) {
    log.push("SYS", `刷新文件失败：${errMsg(e)}`, "err");
  }
}

function joinPath(base: string, name: string): string {
  const b = base.replace(/\/+$/, "");
  const n = name.replace(/^\/+/, "");
  return b ? `${b}/${n}` : n;
}

/** 新建文件：先写空文件再打开；父目录由 write_text_file 自动创建 */
async function newFile(dirPath: string) {
  if (!project.root) return;
  const name = window.prompt("新建文件名（含扩展名，如 main.cpp）", "");
  if (!name) return;
  const rel = joinPath(dirPath, name);
  try {
    await api.writeTextFile(project.root, rel, "", false);
    await refreshFiles();
    await openFile(rel);
    log.push("SYS", `已新建文件 ${rel}`, "ok");
  } catch (e) {
    log.push("SYS", `新建文件失败：${errMsg(e)}`, "err");
  }
}

/** 新建目录（可多级） */
async function newDir(dirPath: string) {
  if (!project.root) return;
  const name = window.prompt("新建文件夹名（可用 / 表示多级）", "");
  if (!name) return;
  const rel = joinPath(dirPath, name);
  try {
    await api.createProjectDir(project.root, rel);
    await refreshFiles();
    log.push("SYS", `已新建目录 ${rel}`, "ok");
  } catch (e) {
    log.push("SYS", `新建目录失败：${errMsg(e)}`, "err");
  }
}

/** 重命名 / 移动（输入完整新路径，可直接改目录） */
async function renamePath(node: FileNode) {
  if (!project.root) return;
  const to = window.prompt("重命名为（项目内相对路径）", node.path);
  if (!to || to === node.path) return;
  try {
    await api.renameProjectPath(project.root, node.path, to);
    tabsStore.remap(node.path, to, node.isDir);
    await refreshFiles();
    log.push("SYS", `已重命名 ${node.path} → ${to}`, "ok");
  } catch (e) {
    log.push("SYS", `重命名失败：${errMsg(e)}`, "err");
  }
}

/** 删除文件或目录（递归） */
async function removePath(node: FileNode) {
  if (!project.root) return;
  const ok = window.confirm(`确定删除${node.isDir ? "目录" : "文件"}「${node.path}」吗？此操作不可撤销。`);
  if (!ok) return;
  try {
    await api.deleteProjectPath(project.root, node.path);
    tabsStore.closeUnder(node.path, node.isDir);
    preview.activePath = tabsStore.active;
    await refreshFiles();
    log.push("SYS", `已删除 ${node.path}`, "ok");
  } catch (e) {
    log.push("SYS", `删除失败：${errMsg(e)}`, "err");
  }
}

// ---------- 右键菜单 / 拖拽 / 键盘导航 ----------
/** 命令面板「新建文件」事件 */
function onExternalNewFile() {
  void newFile("");
}

function parentOf(p: string): string {
  const i = p.lastIndexOf("/");
  return i < 0 ? "" : p.slice(0, i);
}
function openNodeMenu(e: MouseEvent, node: FileNode) {
  e.preventDefault();
  e.stopPropagation();
  tabMenu.value = null;
  nodeMenu.value = { x: e.clientX, y: e.clientY, node };
}
function openTabMenu(e: MouseEvent, path: string) {
  e.preventDefault();
  e.stopPropagation();
  nodeMenu.value = null;
  tabMenu.value = { x: e.clientX, y: e.clientY, path };
}
function closeMenus() {
  nodeMenu.value = null;
  tabMenu.value = null;
}
async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // 剪贴板不可用时不阻断，仅提示
  }
  log.push("SYS", `已复制路径：${text}`, "ok");
}

// ---------- 文件树拖拽移动 ----------
function onDragStart(e: DragEvent, node: FileNode) {
  dragSrc.value = node.path;
  if (e.dataTransfer) {
    e.dataTransfer.setData("text/plain", node.path);
    e.dataTransfer.effectAllowed = "move";
  }
}
async function onDrop(e: DragEvent, node: FileNode) {
  e.preventDefault();
  const src = dragSrc.value || e.dataTransfer?.getData("text/plain") || "";
  dragSrc.value = "";
  if (!src || !project.root) return;
  // 目录 → 移入该目录；文件 → 移入其父目录
  const targetDir = node.isDir ? node.path : parentOf(node.path);
  if (!targetDir) return;
  const base = src.split("/").pop() ?? "";
  if (!base) return;
  const dest = joinPath(targetDir, base);
  if (dest === src || dest.startsWith(`${src}/`)) return;
  const isDir = !files.value.includes(src);
  try {
    await api.renameProjectPath(project.root, src, dest);
    tabsStore.remap(src, dest, isDir);
    await refreshFiles();
    log.push("SYS", `已移动 ${src} → ${dest}`, "ok");
  } catch (err) {
    log.push("SYS", `移动失败：${errMsg(err)}`, "err");
  }
}

// ---------- 标签拖拽 / 关闭集合 ----------
function onTabDragStart(e: DragEvent, path: string) {
  dragTab.value = path;
  if (e.dataTransfer) e.dataTransfer.setData("text/plain", path);
}
function onTabDrop(e: DragEvent, path: string) {
  e.preventDefault();
  const src = dragTab.value;
  dragTab.value = "";
  if (src && src !== path) tabsStore.reorder(src, path);
}
function onTabAux(e: MouseEvent, path: string) {
  if (e.button === 1) {
    e.preventDefault();
    closeTab(path);
  }
}
function closeOtherTabs(path: string) {
  const others = tabsStore.tabs.filter((t) => t.path !== path);
  if (others.some((t) => t.dirty) && !window.confirm("其他标签有未保存修改，确定全部关闭？")) return;
  tabsStore.closeOthers(path);
  preview.activePath = tabsStore.active;
}
function closeAllTabs() {
  if (tabsStore.tabs.some((t) => t.dirty) && !window.confirm("有未保存修改，确定关闭全部标签？")) return;
  tabsStore.closeAll();
  preview.activePath = "";
}

// ---------- 文件树键盘导航 ----------
function onTreeKey(e: KeyboardEvent) {
  const list = rows.value;
  if (!list.length) return;
  if (e.key === "ArrowDown") {
    e.preventDefault();
    focusIdx.value = Math.min(list.length - 1, focusIdx.value + 1);
  } else if (e.key === "ArrowUp") {
    e.preventDefault();
    focusIdx.value = Math.max(0, focusIdx.value - 1);
  } else if (e.key === "Enter") {
    e.preventDefault();
    const r = list[focusIdx.value];
    if (!r) return;
    if (r.node.isDir) toggleDir(r.node);
    else void openFile(r.node.path);
  } else if (e.key === "F2") {
    e.preventDefault();
    const r = list[focusIdx.value];
    if (r) void renamePath(r.node);
  } else if (e.key === "Delete") {
    e.preventDefault();
    const r = list[focusIdx.value];
    if (r) void removePath(r.node);
  }
}

// ---------- 状态持久化（按项目 root） ----------
const tabsKey = (root: string) => `wte.editorTabs:${root}`;
const dirsKey = (root: string) => `wte.collapsedDirs:${root}`;

function saveTabs() {
  const root = project.root;
  if (!root) return;
  try {
    localStorage.setItem(
      tabsKey(root),
      JSON.stringify({ tabs: tabsStore.tabs.map((t) => t.path), active: tabsStore.active }),
    );
  } catch {
    // 持久化失败不影响功能
  }
}
function saveCollapsed() {
  const root = project.root;
  if (!root) return;
  try {
    localStorage.setItem(dirsKey(root), JSON.stringify([...collapsedDirs.value]));
  } catch {
    // ignore
  }
}
function restoreCollapsed() {
  const root = project.root;
  if (!root) return;
  try {
    const raw = localStorage.getItem(dirsKey(root));
    if (raw) collapsedDirs.value = new Set(JSON.parse(raw) as string[]);
  } catch {
    // ignore
  }
}
async function restoreTabs() {
  const root = project.root;
  if (!root) return;
  let saved: { tabs: string[]; active: string } | null = null;
  try {
    const raw = localStorage.getItem(tabsKey(root));
    if (raw) saved = JSON.parse(raw) as { tabs: string[]; active: string };
  } catch {
    saved = null;
  }
  if (!saved || !Array.isArray(saved.tabs) || !saved.tabs.length) return;
  try {
    const bundle = await api.readProjectFiles(root, saved.tabs);
    const byPath = new Map(bundle.files.map((f) => [f.path, f]));
    const entries: Array<{ path: string; code: string; bytes: number }> = [];
    for (const p of saved.tabs) {
      const f = byPath.get(p);
      if (f) entries.push({ path: f.path, code: f.code, bytes: f.bytes });
    }
    if (!entries.length) return;
    tabsStore.restore(entries, saved.active);
    layout.showCode = true;
    preview.activePath = tabsStore.active;
  } catch (e) {
    log.push("SYS", `恢复标签失败：${errMsg(e)}`, "warn");
  }
}
// 标签或折叠态变化 → 落 localStorage
watch(
  () => `${tabsStore.tabs.map((t) => t.path).join("|")}\u0000${tabsStore.active}`,
  () => saveTabs(),
);
watch(collapsedDirs, () => saveCollapsed());

// ---------- 外部变更轮询 ----------
function sameList(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
async function tickWatch() {
  const root = project.root;
  if (!root) return;
  try {
    const list = await api.listProjectFiles(root);
    const paths = list.map((f) => f.path);
    if (!sameList(paths, files.value)) {
      files.value = paths;
      tree.value = buildTree(paths);
    }
    const byPath = new Map(list.map((f) => [f.path, f.bytes]));
    for (const t of tabsStore.tabs) {
      const b = byPath.get(t.path);
      if (b == null) continue;
      const base = tabsStore.diskBytes[t.path];
      if (typeof base === "number" && b !== base) tabsStore.setStale(t.path, true);
    }
  } catch {
    // 轮询失败静默，不打扰用户
  }
}

// ---------- 快照 Diff ----------
async function loadSnapshots() {
  if (!project.root) {
    snapshots.value = [];
    round.value = null;
    changed.value = [];
    return;
  }
  changesLoading.value = true;
  try {
    const list = await api.listSnapshots(project.root);
    snapshots.value = list;
    if (!list.length) {
      round.value = null;
      changed.value = [];
      return;
    }
    if (round.value == null || !list.some((s) => s.round === round.value)) {
      round.value = list[list.length - 1].round;
    }
    await loadChanges();
  } catch (e) {
    log.push("SYS", `读取检查点失败：${errMsg(e)}`, "err");
  } finally {
    changesLoading.value = false;
  }
}

/** 逐文件对比「快照 vs 当前」，只保留有变化的文件并算 +/- 行数 */
async function loadChanges() {
  const root = project.root;
  const r = round.value;
  if (!root || r == null) {
    changed.value = [];
    return;
  }
  const snap = snapshots.value.find((s) => s.round === r);
  if (!snap) {
    changed.value = [];
    return;
  }
  try {
    const cur = await api.readProjectFiles(root, snap.files);
    const curMap = new Map(cur.files.map((f) => [f.path, f.code]));
    const out: ChangedFile[] = [];
    await Promise.all(
      snap.files.map(async (path) => {
        try {
          const s = await api.readSnapshotFile(root, r, path);
          const before = s.present ? s.code : "";
          const after = curMap.get(path) ?? "";
          if (before === after) return;
          const d = diffSummary(before, after);
          out.push({ path, added: d.added, removed: d.removed });
        } catch {
          // 单个文件读失败不影响其余文件
        }
      }),
    );
    out.sort((a, b) => a.path.localeCompare(b.path));
    changed.value = out;
  } catch (e) {
    log.push("SYS", `对比检查点失败：${errMsg(e)}`, "err");
    changed.value = [];
  }
}

function fmtTs(ms: number): string {
  if (!ms) return "";
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

async function rollbackRound() {
  const root = project.root;
  const r = round.value;
  if (!root || r == null || rollingBack.value) return;
  const ok = window.confirm(
    `确定回滚到第 ${r} 轮检查点吗？\n当前文件会被快照内容覆盖，该轮及更新轮的快照会一并删除。`,
  );
  if (!ok) return;
  rollingBack.value = true;
  try {
    const restored = await api.rollbackSnapshot(root, r);
    log.push("SYS", `已回滚到第 ${r} 轮检查点，还原 ${restored.length} 个文件`, "ok");
    await refreshFiles();
    await loadSnapshots();
  } catch (e) {
    log.push("SYS", `回滚失败：${errMsg(e)}`, "err");
  } finally {
    rollingBack.value = false;
  }
}

// ---------- Git 操作 ----------
async function loadGit() {
  const root = project.root;
  if (!root) {
    gitState.value = null;
    gitBranches.value = [];
    gitLogs.value = [];
    gitError.value = "";
    return;
  }
  gitBusy.value = true;
  gitError.value = "";
  try {
    const st = await api.gitStatus(root);
    gitState.value = st;
    if (st.isRepo) {
      const [br, logs] = await Promise.all([api.gitBranches(root), api.gitLog(root, 20)]);
      gitBranches.value = br.branches;
      gitLogs.value = logs;
    } else {
      gitBranches.value = [];
      gitLogs.value = [];
    }
  } catch (e) {
    gitError.value = errMsg(e);
    gitState.value = null;
    gitBranches.value = [];
    gitLogs.value = [];
  } finally {
    gitBusy.value = false;
  }
}

/** 状态徽标：未跟踪显示 ??，否则取有内容的一列 */
function gitBadge(f: GitFileEntry): string {
  if (f.untracked) return "??";
  return f.index.trim() || f.worktree.trim() || "M";
}

async function gitInitRepo() {
  if (!project.root || gitBusy.value) return;
  gitBusy.value = true;
  try {
    await api.gitInit(project.root);
    log.push("SYS", "已初始化 Git 仓库", "ok");
  } catch (e) {
    log.push("SYS", `初始化 Git 失败：${errMsg(e)}`, "err");
  } finally {
    gitBusy.value = false;
  }
  await loadGit();
}

async function gitStagePath(path: string) {
  if (!project.root || gitBusy.value) return;
  gitBusy.value = true;
  try {
    await api.gitStage(project.root, [path]);
  } catch (e) {
    log.push("SYS", `暂存失败：${errMsg(e)}`, "err");
  } finally {
    gitBusy.value = false;
  }
  await loadGit();
}

async function gitUnstagePath(path: string) {
  if (!project.root || gitBusy.value) return;
  gitBusy.value = true;
  try {
    await api.gitUnstage(project.root, [path]);
  } catch (e) {
    log.push("SYS", `取消暂存失败：${errMsg(e)}`, "err");
  } finally {
    gitBusy.value = false;
  }
  await loadGit();
}

async function gitStageAll() {
  if (!project.root || gitBusy.value) return;
  gitBusy.value = true;
  try {
    await api.gitStage(project.root);
  } catch (e) {
    log.push("SYS", `暂存失败：${errMsg(e)}`, "err");
  } finally {
    gitBusy.value = false;
  }
  await loadGit();
}

async function gitUnstageAll() {
  if (!project.root || gitBusy.value) return;
  gitBusy.value = true;
  try {
    await api.gitUnstage(project.root);
  } catch (e) {
    log.push("SYS", `取消暂存失败：${errMsg(e)}`, "err");
  } finally {
    gitBusy.value = false;
  }
  await loadGit();
}

async function gitCommitStaged() {
  if (!project.root || gitBusy.value) return;
  if (!gitState.value?.stagedCount) {
    log.push("SYS", "请先暂存要提交的文件", "warn");
    return;
  }
  const msg = gitMsg.value.trim();
  if (!msg) {
    log.push("SYS", "请先填写提交信息", "warn");
    return;
  }
  gitBusy.value = true;
  try {
    const hash = await api.gitCommit(project.root, msg);
    gitMsg.value = "";
    log.push("SYS", `已提交 ${hash}`, "ok");
  } catch (e) {
    log.push("SYS", `提交失败：${errMsg(e)}`, "err");
  } finally {
    gitBusy.value = false;
  }
  await loadGit();
}

/** 逐 hunk 写回后同步编辑器、预览与两侧列表，避免仍显示审阅前内容 */
async function onDiffApplied(p: { path: string; newCode: string }) {
  if (tabsStore.tabs.some((t) => t.path === p.path)) {
    tabsStore.reload(p.path, p.newCode, new TextEncoder().encode(p.newCode).length);
  }
  preview.setActive(p.newCode, p.path, `文件 · ${p.path.split("/").pop() ?? p.path}`);
  diffPath.value = null;
  gitDiffTarget.value = null;
  log.push("SYS", `已按逐块决定写回 ${p.path}`, "ok");
  await refreshFiles();
  if (tab.value === "changes") await loadSnapshots();
  if (tab.value === "git") await loadGit();
}

watch(tab, (v) => {
  if (v === "changes") void loadSnapshots();
  if (v === "git") void loadGit();
});
watch(round, () => {
  if (tab.value === "changes") void loadChanges();
});
// 切换项目：清空标签并重读文件树/检查点
watch(
  () => project.root,
  () => {
    closeMenus();
    tabsStore.reset();
    collapsedDirs.value = new Set();
    round.value = null;
    diffPath.value = null;
    gitDiffTarget.value = null;
    gitMsg.value = "";
    gitState.value = null;
    gitError.value = "";
    problems.clear();
    if (project.root) {
      restoreCollapsed();
      void restoreTabs();
    }
    void refreshFiles();
    if (tab.value === "changes") void loadSnapshots();
    if (tab.value === "git") void loadGit();
  },
);
// 构建完成：源码可能已变，文件树与改动列表静默刷新
watch(
  () => build.stage,
  (s) => {
    if (s !== "done") return;
    void refreshFiles();
    if (tab.value === "changes") void loadSnapshots();
    if (tab.value === "git") void loadGit();
  },
);
// 新诊断到达：自动切到「问题」页，避免报错藏在页签后面
watch(
  () => problems.updatedAt,
  () => {
    if (problems.errorCount > 0) tab.value = "problems";
  },
);

onMounted(() => {
  if (problems.errorCount > 0) tab.value = "problems";
  if (project.root) {
    restoreCollapsed();
    void restoreTabs();
  }
  void refreshFiles();
  watchTimer = setInterval(() => void tickWatch(), 4000);
  window.addEventListener("wte:new-file", onExternalNewFile);
});
onUnmounted(() => {
  closeMenus();
  window.removeEventListener("wte:new-file", onExternalNewFile);
  if (watchTimer !== null) clearInterval(watchTimer);
  watchTimer = null;
});
</script>

<template>
  <aside class="files-panel">
    <div class="fp-head">
      <button
        class="fp-tab"
        :class="{ active: tab === 'files' }"
        title="项目文件树"
        @click="tab = 'files'"
      >
        📁 文件
      </button>
      <button
        class="fp-tab"
        :class="{ active: tab === 'changes' }"
        title="按检查点查看改动并回滚"
        @click="tab = 'changes'"
      >
        🔀 变更
      </button>
      <button
        class="fp-tab"
        :class="{ active: tab === 'git' }"
        title="Git 状态 / 暂存 / 提交 / 日志"
        @click="tab = 'git'"
      >
        ⎇ Git
        <span
          v-if="gitState?.isRepo && gitState.files.length"
          class="fp-badge"
        >{{ gitState.files.length }}</span>
      </button>
      <button
        class="fp-tab"
        :class="{ active: tab === 'problems' }"
        title="编译诊断：点击定位到报错文件行"
        @click="tab = 'problems'"
      >
        ⛔ 问题
        <span
          v-if="problems.items.length"
          class="fp-badge"
          :class="{ err: problems.errorCount > 0 }"
        >{{ problems.items.length }}</span>
      </button>
      <button class="fp-close" title="收起项目文件侧栏" @click="layout.showFiles = false">✕</button>
    </div>

    <!-- 文件树 -->
    <template v-if="tab === 'files'">
      <div class="fp-tools">
        <input
          v-model="filter"
          class="fp-search"
          placeholder="搜索文件…"
          spellcheck="false"
        />
        <button class="fp-icon" title="新建文件（项目根）" :disabled="loading || !project.root" @click="newFile('')">📄＋</button>
        <button class="fp-icon" title="新建文件夹（项目根）" :disabled="loading || !project.root" @click="newDir('')">📁＋</button>
        <button class="fp-icon" title="刷新文件树" :disabled="loading" @click="refreshFiles">⟳</button>
      </div>

      <!-- 已打开的标签（多标签保留） -->
      <div v-if="tabsStore.tabs.length" class="fp-tabs">
        <div
          v-for="t in tabsStore.tabs"
          :key="t.path"
          class="fp-tabitem"
          :class="{ active: t.path === tabsStore.active }"
          :title="t.path"
          draggable="true"
          @click="activate(t)"
          @auxclick="onTabAux($event, t.path)"
          @contextmenu="openTabMenu($event, t.path)"
          @dragstart="onTabDragStart($event, t.path)"
          @dragover.prevent
          @drop="onTabDrop($event, t.path)"
        >
          <span class="fpt-name">{{ t.path.split("/").pop() }}</span>
          <span v-if="t.dirty" class="fpt-dirty" title="未保存">●</span>
          <span v-if="t.stale" class="fpt-stale" title="磁盘文件已被外部修改，点 ⟳ 重新读取">⚠</span>
          <button class="fpt-x" title="关闭标签" @click.stop="closeTab(t.path)">✕</button>
        </div>
        <button class="fp-icon reload" title="重新读取当前文件" @click="reloadActive">⟳</button>
      </div>

      <div class="fp-tree">
        <div v-if="!project.root" class="fp-empty">还没有项目目录，先在中间输入需求生成项目</div>
        <div v-else-if="loading && !rows.length" class="fp-empty">正在读取文件…</div>
        <div v-else-if="!rows.length" class="fp-empty">没有可显示的文件</div>
        <div
          v-for="(row, ri) in rows"
          :key="row.node.path"
          class="fp-row"
          :class="{ dir: row.node.isDir, active: row.node.path === tabsStore.active, focused: ri === focusIdx }"
          :style="{ paddingLeft: `${row.depth * 12 + 8}px` }"
          :title="row.node.path"
          tabindex="0"
          draggable="true"
          @click="focusIdx = ri; row.node.isDir ? toggleDir(row.node) : openFile(row.node.path)"
          @keydown="onTreeKey"
          @contextmenu="openNodeMenu($event, row.node)"
          @dragstart="onDragStart($event, row.node)"
          @dragover.prevent
          @drop="onDrop($event, row.node)"
        >
          <span v-if="row.node.isDir" class="fp-caret">
            {{ collapsedDirs.has(row.node.path) && !filter.trim() ? "▸" : "▾" }}
          </span>
          <span v-else class="fp-dot">·</span>
          <span class="fp-name">{{ row.node.name }}</span>
          <span v-if="opening === row.node.path" class="fp-open">…</span>
          <span class="fp-ops">
            <template v-if="row.node.isDir">
              <button class="fp-op" title="在此新建文件" @click.stop="newFile(row.node.path)">📄＋</button>
              <button class="fp-op" title="在此新建文件夹" @click.stop="newDir(row.node.path)">📁＋</button>
            </template>
            <button class="fp-op" title="重命名 / 移动" @click.stop="renamePath(row.node)">✎</button>
            <button class="fp-op danger" title="删除" @click.stop="removePath(row.node)">🗑</button>
          </span>
        </div>
      </div>
    </template>

    <!-- 变更 / Diff 审阅 -->
    <template v-else-if="tab === 'changes'">
      <div class="fp-tools">
        <select
          v-if="snapshots.length"
          class="fp-select"
          :value="round ?? ''"
          title="选择检查点轮次"
          @change="round = Number(($event.target as HTMLSelectElement).value)"
        >
          <option v-for="s in snapshots" :key="s.round" :value="s.round">
            第 {{ s.round }} 轮 · {{ fmtTs(s.tsMs) }}
          </option>
        </select>
        <button class="fp-icon" title="刷新检查点" :disabled="changesLoading" @click="loadSnapshots">⟳</button>
      </div>

      <div class="fp-changes-head">
        <span class="fp-count">{{ changed.length }} 个文件有改动</span>
        <button
          class="fp-rollback"
          :disabled="rollingBack || round == null"
          title="把当前文件还原为选中轮次的快照"
          @click="rollbackRound"
        >
          {{ rollingBack ? "回滚中…" : "↩ 回滚到此轮" }}
        </button>
      </div>

      <div class="fp-tree">
        <div v-if="!snapshots.length" class="fp-empty">
          暂无检查点。每次 AI 重写文件前会自动快照，编译通过后会清理。
        </div>
        <div v-else-if="changesLoading" class="fp-empty">正在对比…</div>
        <div v-else-if="!changed.length" class="fp-empty">该轮快照与当前文件一致，没有改动</div>
        <div
          v-for="c in changed"
          :key="c.path"
          class="fp-row change"
          :title="c.path"
          @click="diffPath = c.path"
        >
          <span class="fp-name">{{ c.path }}</span>
          <span class="fp-stat">
            <span class="add">+{{ c.added }}</span>
            <span class="del">-{{ c.removed }}</span>
          </span>
        </div>
      </div>
    </template>

    <!-- Git：状态 / 暂存 / 提交 / 分支 / 日志 -->
    <template v-else-if="tab === 'git'">
      <div class="fp-tools">
        <span
          v-if="gitState?.isRepo"
          class="fp-git-branch"
          :title="gitBranches.length ? `本地分支：${gitBranches.join('、')}` : '当前分支'"
        >⎇ {{ gitState.branch || "（无分支）" }}</span>
        <span v-else class="fp-count">Git 仓库</span>
        <button class="fp-icon" title="刷新 Git 状态" :disabled="gitBusy" @click="loadGit">⟳</button>
      </div>

      <div v-if="!project.root" class="fp-empty">还没有项目目录</div>
      <div v-else-if="gitError" class="fp-empty err">{{ gitError }}</div>
      <div v-else-if="!gitState" class="fp-empty">正在读取 Git 状态…</div>
      <div v-else-if="!gitState.isRepo" class="fp-git-init">
        <div class="fp-empty">当前项目还没有 Git 仓库，初始化后即可暂存、提交与查看历史。</div>
        <button class="fp-rollback" :disabled="gitBusy" @click="gitInitRepo">
          {{ gitBusy ? "初始化中…" : "初始化 Git 仓库" }}
        </button>
      </div>
      <template v-else>
        <div class="fp-git-commit">
          <input
            v-model="gitMsg"
            class="fp-search"
            placeholder="提交信息…"
            spellcheck="false"
            @keydown.enter="gitCommitStaged"
          />
          <button
            class="fp-rollback"
            :disabled="gitBusy || !gitState.stagedCount"
            :title="gitState.stagedCount ? '提交已暂存的文件' : '请先暂存要提交的文件'"
            @click="gitCommitStaged"
          >
            提交{{ gitState.stagedCount ? ` (${gitState.stagedCount})` : "" }}
          </button>
        </div>

        <div class="fp-git-head">
          <span class="fp-count">
            已暂存 {{ gitStaged.length }} · 未暂存 {{ gitUnstaged.length }}
          </span>
          <button class="fp-icon" title="全部暂存" :disabled="gitBusy || !gitUnstaged.length" @click="gitStageAll">＋全部</button>
          <button class="fp-icon" title="全部取消暂存" :disabled="gitBusy || !gitStaged.length" @click="gitUnstageAll">－全部</button>
        </div>

        <div class="fp-tree">
          <div v-if="!gitState.files.length" class="fp-empty">
            工作区干净，没有待提交的改动
          </div>
          <div
            v-for="f in gitState.files"
            :key="f.path"
            class="fp-row git"
            :title="f.path"
          >
            <span class="fp-git-st" :class="{ staged: f.staged, untracked: f.untracked }">
              {{ gitBadge(f) }}
            </span>
            <span class="fp-name" @click="gitDiffTarget = { path: f.path, staged: f.staged && !f.untracked }">
              {{ f.path }}
            </span>
            <span class="fp-ops always">
              <button
                v-if="!f.staged || (!f.untracked && f.worktree !== ' ')"
                class="fp-op"
                title="暂存此文件"
                :disabled="gitBusy"
                @click.stop="gitStagePath(f.path)"
              >＋</button>
              <button
                v-if="f.staged"
                class="fp-op"
                title="取消暂存"
                :disabled="gitBusy"
                @click.stop="gitUnstagePath(f.path)"
              >－</button>
            </span>
          </div>

          <div v-if="gitLogs.length" class="fp-git-log">
            <div class="fp-git-log-head">最近提交</div>
            <div v-for="c in gitLogs" :key="c.hash" class="fp-git-commit-row" :title="c.hash">
              <span class="fp-git-hash">{{ c.shortHash }}</span>
              <span class="fp-git-subj">{{ c.subject }}</span>
              <span class="fp-git-time">{{ fmtTs(c.timeMs) }}</span>
            </div>
          </div>
        </div>
      </template>
    </template>

    <!-- 诊断 / 问题：编译失败后解析出的报错，点击定位 -->
    <template v-else>
      <div class="fp-tools">
        <span class="fp-count">
          {{ problems.errorCount }} 错误 · {{ problems.warningCount }} 警告
        </span>
        <button
          class="fp-icon"
          title="清空问题列表"
          :disabled="!problems.items.length"
          @click="problems.clear()"
        >🧹</button>
      </div>
      <div class="fp-tree">
        <div v-if="!problems.items.length" class="fp-empty">
          暂无问题。编译失败时会自动解析报错并定位到具体文件行。
        </div>
        <div
          v-for="(p, i) in problems.items"
          :key="`${p.file}:${p.line}:${p.column}:${i}`"
          class="fp-problem"
          :class="{
            clickable: !!p.file,
            err: p.severity === 'error' || p.severity === 'fatal',
            warn: p.severity === 'warning',
          }"
          :title="p.message"
          @click="gotoProblem(p)"
        >
          <span class="fpp-icon">{{ problemIcon(p.severity) }}</span>
          <span class="fpp-body">
            <span class="fpp-msg">{{ p.message }}</span>
            <span class="fpp-loc">
              {{ p.file ? `${p.file}:${p.line}` : "构建输出" }}{{ p.code ? ` · ${p.code}` : "" }}
            </span>
          </span>
        </div>
      </div>
    </template>

    <!-- 右键菜单（文件树 / 标签）：点击遮罩关闭 -->
    <div v-if="nodeMenu || tabMenu" class="fp-menu-mask" @click="closeMenus" @contextmenu.prevent="closeMenus"></div>
    <div
      v-if="nodeMenu"
      class="fp-menu"
      :style="{ left: `${nodeMenu.x}px`, top: `${nodeMenu.y}px` }"
    >
      <button class="fp-menu-item" @click="newFile(nodeMenu.node.isDir ? nodeMenu.node.path : parentOf(nodeMenu.node.path)); closeMenus()">📄 新建文件</button>
      <button class="fp-menu-item" @click="newDir(nodeMenu.node.isDir ? nodeMenu.node.path : parentOf(nodeMenu.node.path)); closeMenus()">📁 新建文件夹</button>
      <button class="fp-menu-item" @click="renamePath(nodeMenu.node); closeMenus()">✎ 重命名 / 移动</button>
      <button class="fp-menu-item" @click="copyText(nodeMenu.node.path); closeMenus()">⧉ 复制路径</button>
      <button class="fp-menu-item danger" @click="removePath(nodeMenu.node); closeMenus()">🗑 删除</button>
    </div>
    <div
      v-if="tabMenu"
      class="fp-menu"
      :style="{ left: `${tabMenu.x}px`, top: `${tabMenu.y}px` }"
    >
      <button class="fp-menu-item" @click="closeTab(tabMenu.path); closeMenus()">✕ 关闭</button>
      <button class="fp-menu-item" @click="closeOtherTabs(tabMenu.path); closeMenus()">关闭其他</button>
      <button class="fp-menu-item" @click="closeAllTabs(); closeMenus()">关闭全部</button>
      <button class="fp-menu-item" @click="copyText(tabMenu.path); closeMenus()">⧉ 复制路径</button>
    </div>

    <DiffReviewModal
      v-if="diffPath && round != null && project.root"
      :root="project.root"
      :round="round"
      :path="diffPath"
      reviewable
      @close="diffPath = null"
      @applied="onDiffApplied"
    />

    <DiffReviewModal
      v-if="gitDiffTarget && project.root"
      :root="project.root"
      :path="gitDiffTarget.path"
      source="git"
      :staged="gitDiffTarget.staged"
      :reviewable="!gitDiffTarget.staged"
      @close="gitDiffTarget = null"
      @applied="onDiffApplied"
    />
  </aside>
</template>

<style scoped>
.files-panel {
  flex: 1 1 0;
  min-height: 160px;
  width: 100%;
  display: flex;
  flex-direction: column;
  border-top: 1px solid var(--line);
  background: var(--surface-0);
  overflow: hidden;
}
.fp-head {
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 6px 6px 6px 8px;
  border-bottom: 1px solid var(--line);
  flex-shrink: 0;
}
.fp-tab {
  background: transparent;
  border: none;
  color: var(--t2);
  font-family: inherit;
  font-size: 12px;
  padding: 4px 8px;
  border-radius: 6px;
  cursor: pointer;
}
.fp-tab:hover { color: var(--t1); background: var(--ink-1); }
.fp-tab.active { color: var(--t1); background: var(--ink-1); font-weight: 600; }
.fp-close {
  margin-left: auto;
  background: transparent;
  border: none;
  color: var(--t3, var(--t2));
  cursor: pointer;
  font-size: 12px;
  padding: 3px 6px;
  border-radius: 6px;
}
.fp-close:hover { color: var(--t1); background: var(--ink-1); }
.fp-tools {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 6px 8px;
  border-bottom: 1px solid var(--line);
  flex-shrink: 0;
}
.fp-search {
  flex: 1;
  min-width: 0;
  background: var(--surface-1);
  border: 1px solid var(--line-strong);
  border-radius: 6px;
  color: var(--t1);
  font-family: inherit;
  font-size: 12px;
  padding: 4px 8px;
  outline: none;
}
.fp-search:focus { border-color: var(--accent); }
.fp-select {
  flex: 1;
  min-width: 0;
  background: var(--surface-1);
  border: 1px solid var(--line-strong);
  border-radius: 6px;
  color: var(--t1);
  font-family: inherit;
  font-size: 12px;
  padding: 4px 6px;
  outline: none;
}
.fp-icon {
  background: transparent;
  border: 1px solid transparent;
  color: var(--t2);
  cursor: pointer;
  border-radius: 6px;
  font-size: 13px;
  padding: 3px 6px;
  flex-shrink: 0;
}
.fp-icon:hover:not(:disabled) { color: var(--t1); background: var(--ink-1); }
.fp-icon:disabled { opacity: 0.5; cursor: not-allowed; }
.fp-tabs {
  display: flex;
  align-items: center;
  gap: 2px;
  overflow-x: auto;
  padding: 4px 6px;
  border-bottom: 1px solid var(--line);
  flex-shrink: 0;
}
.fp-tabitem {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
  max-width: 140px;
  padding: 3px 4px 3px 8px;
  border-radius: 6px;
  color: var(--t2);
  font-size: 12px;
  cursor: pointer;
  border: 1px solid transparent;
}
.fp-tabitem:hover { background: var(--ink-1); color: var(--t1); }
.fp-tabitem.active {
  background: var(--surface-1);
  border-color: var(--line-strong);
  color: var(--t1);
}
.fpt-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.fpt-x {
  background: transparent;
  border: none;
  color: var(--t2);
  cursor: pointer;
  font-size: 10px;
  padding: 0 2px;
  line-height: 1;
}
.fpt-x:hover { color: var(--c-alert); }
.fpt-dirty { color: var(--c-alert); font-size: 10px; line-height: 1; }
.fpt-stale { color: var(--c-warn, #d29922); font-size: 10px; line-height: 1; }
.fp-icon.reload { margin-left: auto; }
.fp-tree {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 4px 0 12px;
}
.fp-empty {
  padding: 16px 12px;
  color: var(--t2);
  font-size: 12px;
  line-height: 1.7;
  text-align: center;
}
.fp-row {
  display: flex;
  align-items: center;
  gap: 4px;
  min-height: 24px;
  padding-right: 8px;
  color: var(--t2);
  font-size: 12.5px;
  cursor: pointer;
  white-space: nowrap;
  /* 虚拟化等价物（成本≈0）：浏览器只渲染视口附近的行，上万文件不卡（#4 性能模式） */
  content-visibility: auto;
  contain-intrinsic-size: 24px;
}
.fp-row:hover { background: var(--ink-1); color: var(--t1); }
.fp-row.active { background: var(--surface-2); color: var(--t1); }
.fp-row.dir { color: var(--t1); }
.fp-caret { width: 12px; flex-shrink: 0; color: var(--t2); font-size: 10px; }
.fp-dot { width: 12px; flex-shrink: 0; text-align: center; color: var(--t3, var(--t2)); }
.fp-name {
  overflow: hidden;
  text-overflow: ellipsis;
  font-family: var(--font-mono);
}
.fp-row.change .fp-name { font-size: 12px; }
.fp-stat { margin-left: auto; display: inline-flex; gap: 6px; font-size: 11px; flex-shrink: 0; }
.fp-stat .add { color: var(--c-ok, #3fb950); }
.fp-stat .del { color: var(--c-alert); }
.fp-open { color: var(--accent); font-size: 11px; }
.fp-ops {
  margin-left: auto;
  display: inline-flex;
  gap: 2px;
  flex-shrink: 0;
  opacity: 0;
  transition: opacity .12s;
}
.fp-row:hover .fp-ops { opacity: 1; }
.fp-op {
  background: transparent;
  border: none;
  color: var(--t2);
  cursor: pointer;
  font-size: 11px;
  padding: 1px 3px;
  border-radius: 4px;
  line-height: 1;
}
.fp-op:hover { color: var(--t1); background: var(--ink-1); }
.fp-op.danger:hover { color: var(--c-alert); }
.fp-row.focused { outline: 1px solid var(--accent); outline-offset: -1px; }
/* 右键菜单 */
.fp-menu-mask { position: fixed; inset: 0; z-index: 900; }
.fp-menu {
  position: fixed;
  z-index: 901;
  min-width: 148px;
  padding: 4px;
  border-radius: 8px;
  border: 1px solid var(--line-strong);
  background: var(--surface-1);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.28);
}
.fp-menu-item {
  display: block;
  width: 100%;
  text-align: left;
  background: transparent;
  border: none;
  color: var(--t1);
  font-family: inherit;
  font-size: 12px;
  padding: 6px 10px;
  border-radius: 6px;
  cursor: pointer;
  white-space: nowrap;
}
.fp-menu-item:hover { background: var(--ink-1); }
.fp-menu-item.danger:hover { color: var(--c-alert); }
.fp-changes-head {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 8px;
  border-bottom: 1px solid var(--line);
  flex-shrink: 0;
}
.fp-count { color: var(--t2); font-size: 12px; }
.fp-rollback {
  margin-left: auto;
  background: transparent;
  border: 1px solid var(--line-strong);
  border-radius: 6px;
  color: var(--t1);
  font-family: inherit;
  font-size: 11.5px;
  padding: 3px 8px;
  cursor: pointer;
}
.fp-rollback:hover:not(:disabled) { border-color: var(--c-alert); color: var(--c-alert); }
.fp-rollback:disabled { opacity: 0.5; cursor: not-allowed; }
/* 问题页签计数徽标 */
.fp-badge {
  display: inline-block;
  margin-left: 4px;
  padding: 0 5px;
  border-radius: 8px;
  font-size: 10px;
  line-height: 14px;
  color: var(--t2);
  background: var(--ink-1);
  border: 1px solid var(--line);
}
.fp-badge.err { color: #fff; background: var(--c-alert); border-color: var(--c-alert); }
.fp-tools .fp-count { margin-right: auto; }
/* 诊断条目 */
.fp-problem {
  display: flex;
  gap: 6px;
  padding: 6px 8px;
  border-left: 2px solid transparent;
  cursor: default;
}
.fp-problem.clickable { cursor: pointer; }
.fp-problem.clickable:hover { background: var(--ink-1); }
.fp-problem.err { border-left-color: var(--c-alert); }
.fp-problem.warn { border-left-color: #d29922; }
.fpp-icon { flex-shrink: 0; font-size: 11px; line-height: 16px; }
.fpp-body { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.fpp-msg {
  color: var(--t1);
  font-size: 12px;
  line-height: 1.45;
  word-break: break-word;
}
.fpp-loc {
  color: var(--t2);
  font-family: var(--font-mono);
  font-size: 10.5px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* Git 页签 */
.fp-empty.err { color: var(--c-alert); }
.fp-git-branch {
  margin-right: auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--t1);
  font-family: var(--font-mono);
  font-size: 12px;
}
.fp-git-init {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  padding: 16px 12px;
}
.fp-git-init .fp-empty { padding: 0; }
.fp-git-commit {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 8px;
  border-bottom: 1px solid var(--line);
  flex-shrink: 0;
}
.fp-git-head {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 4px 8px;
  border-bottom: 1px solid var(--line);
  flex-shrink: 0;
}
.fp-git-head .fp-count { margin-right: auto; }
.fp-row.git { cursor: default; }
.fp-git-st {
  flex-shrink: 0;
  width: 20px;
  text-align: center;
  font-family: var(--font-mono);
  font-size: 10.5px;
  color: var(--c-warn, #d29922);
}
.fp-git-st.staged { color: var(--c-ok, #3fb950); }
.fp-git-st.untracked { color: var(--accent); }
.fp-row.git .fp-name { cursor: pointer; }
.fp-row.git .fp-name:hover { color: var(--accent); }
.fp-ops.always { opacity: 1; }
.fp-git-log {
  margin: 8px 8px 0;
  padding-top: 6px;
  border-top: 1px solid var(--line);
}
.fp-git-log-head { color: var(--t2); font-size: 11px; margin-bottom: 4px; }
.fp-git-commit-row {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 3px 0;
  font-size: 11.5px;
  color: var(--t2);
}
.fp-git-hash { flex-shrink: 0; color: var(--accent); font-family: var(--font-mono); }
.fp-git-subj {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--t1);
}
.fp-git-time { margin-left: auto; flex-shrink: 0; font-size: 10.5px; }
</style>
