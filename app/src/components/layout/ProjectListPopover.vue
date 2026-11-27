<!-- 项目列表面板：从左栏底部「项目列表」按钮向上展开。
     点一下打开「正在使用 + 已编译过」的项目清单；单击行展开详情，双击（或点「打开」）切换项目。
     新建项目入口置顶，交回 MainLayout 打开 NewProjectPopover（原生 prompt 会被网页 HWND 盖住，不能用）。 -->
<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import { api, errMsg, type RecentProject } from "../../api/invoke";
import { useProjectStore } from "../../stores/project";

const project = useProjectStore();

const props = defineProps<{
  visible: boolean;
  /** 锚点按钮元素（把面板对齐到按钮上方，宽度不超出左栏） */
  anchorEl?: HTMLElement | null;
}>();
const emit = defineEmits<{
  (e: "update:visible", v: boolean): void;
  /** 请求打开「新建项目」面板（由 MainLayout 接住） */
  (e: "new-project"): void;
}>();

/** 行数据：当前项目排第一，最近项目去重后紧随其后 */
interface Row extends RecentProject {
  /** 是否就是当前正在使用的项目 */
  current: boolean;
}

const loading = ref(false);
const errText = ref("");
const recent = ref<RecentProject[]>([]);
/** 已展开详情的项目路径（单击展开/收起） */
const expanded = ref("");
/** 正在切换的项目路径（避免连点重复切换） */
const switching = ref("");
/** 正在删的项目路径（防连点） */
const removing = ref("");
const cardLeft = ref(0);
const cardBottom = ref(0);
const cardW = ref(300);
/** 顶边：固定在「我的产物」标题行下沿，向上撑满到按钮上沿 */
const cardTop = ref(0);
/** 面板最高能长到哪（保留给极矮视口兜底） */
const cardMaxH = ref(0);

const rows = computed<Row[]>(() => {
  const cur = project.root || "";
  const list: Row[] = [];
  if (cur) {
    const hit = recent.value.find((r) => samePath(r.path, cur));
    list.push({ ...(hit ?? { path: cur, skill: "", ts: 0, note: "" }), path: cur, current: true });
  }
  for (const r of recent.value) {
    if (!r?.path || samePath(r.path, cur)) continue;
    list.push({ ...r, current: false });
  }
  return list;
});

/** 路径比较：忽略大小写、长路径前缀与尾部斜杠 */
function samePath(a: string, b: string): boolean {
  const norm = (s: string) =>
    String(s || "").replace(/^\\\\\?\\/, "").replace(/[\\/]+$/, "").toLowerCase();
  return norm(a) === norm(b);
}

function baseName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() || path;
}

function fmtTime(ms: number): string {
  if (!ms) return "";
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 读当前界面缩放（CSS zoom 会同时写 --ui-scale）。
 *  实测（Edge 内核）：window.innerHeight 不随 zoom 变化（物理视口），
 *  而 getBoundingClientRect 的 width/height 随 zoom 放大（视觉值）。
 *  两者都是「视觉/物理」坐标系，先把差值算好，再整体除 scale 转回布局 px，
 *  否则 fixed 定位会被 zoom 二次放大，面板飘高、贴不住按钮。 */
function uiScale(): number {
  const v = parseFloat(
    getComputedStyle(document.documentElement).getPropertyValue("--ui-scale"),
  );
  return Number.isFinite(v) && v > 0 ? v : 1;
}

/** 把面板对齐到锚点按钮上方（与 NewProjectPopover 同一套定位口径） */
function place() {
  const el = props.anchorEl;
  if (!el) return;
  const s = uiScale();
  const r = el.getBoundingClientRect();
  // 宽度与左沿严格跟随按钮（不再钳到 220~340，避免面板比按钮宽、右偏）
  const W = Math.max(120, Math.round(r.width / s));
  cardW.value = W;
  cardLeft.value = Math.round(r.left / s);
  // 底边贴按钮上沿：视口物理高 - 按钮上沿(视觉) + 10 间隙，整体除 scale 转布局
  cardBottom.value = Math.max(8, Math.round((window.innerHeight - r.top + 10) / s));
  // 向上展开的上边界：左栏顶部「我的产物」标题行的下沿；找不到就退回视口 12% 处
  const artHead = document.querySelector<HTMLElement>(".art-head");
  const top = artHead
    ? Math.round(artHead.getBoundingClientRect().bottom / s)
    : Math.round(window.innerHeight * 0.12 / s);
  cardTop.value = Math.max(8, top);
  cardMaxH.value = Math.max(120, Math.round(r.top / s - 10 - top));
}

async function load() {
  loading.value = true;
  errText.value = "";
  try {
    recent.value = (await api.getRecentProjects()) || [];
  } catch (e) {
    errText.value = `读取项目列表失败：${errMsg(e)}`;
    recent.value = [];
  } finally {
    loading.value = false;
  }
}

function close() {
  emit("update:visible", false);
}

function onKey(e: KeyboardEvent) {
  if (e.key === "Escape" && props.visible) close();
}

/** 单击：展开/收起该行详情（不切换，避免误触把当前项目切走） */
function toggleRow(r: Row) {
  if (switching.value) return;
  expanded.value = expanded.value === r.path ? "" : r.path;
}

/** 双击/「打开」：切换到这个项目并关闭面板 */
async function openRow(r: Row) {
  if (switching.value) return;
  if (r.current) {
    close();
    return;
  }
  switching.value = r.path;
  errText.value = "";
  try {
    const res = await project.switchTo(r.path);
    if (res.ok) {
      close();
      return;
    }
    errText.value = `无法打开：${r.path}（目录不存在或不可访问）`;
  } catch (e) {
    errText.value = `切换项目失败：${errMsg(e)}`;
  } finally {
    switching.value = "";
  }
}

/** 删除一条项目记录：只清列表记忆，不碰磁盘目录。
 *  当前正在使用的项目不允许删——它是 project.root，删了记录列表仍会被 root 顶出来，
 *  等于删不掉还留个占位行；先切到别的项目再删。 */
async function removeRow(r: Row) {
  if (removing.value || switching.value) return;
  if (r.current) {
    errText.value = "这是当前正在使用的项目，不能删除；请先切换到其他项目再删。";
    return;
  }
  const ok = confirm(
    `从项目列表移除「${baseName(r.path)}」？\n\n${r.path}\n\n只删列表记录，磁盘上的目录和代码不受影响。`,
  );
  if (!ok) return;
  removing.value = r.path;
  errText.value = "";
  try {
    await api.forgetRecentProject(r.path);
    // 真删：直接从本地列表剔除，不留空占位行
    recent.value = recent.value.filter((x) => !samePath(x.path, r.path));
    if (samePath(expanded.value, r.path)) expanded.value = "";
  } catch (e) {
    errText.value = `删除失败：${errMsg(e)}`;
  } finally {
    removing.value = "";
  }
}

function startCreate() {
  emit("new-project");
}

watch(
  () => props.visible,
  async (v) => {
    if (!v) {
      expanded.value = "";
      window.removeEventListener("resize", place);
      window.removeEventListener("keydown", onKey);
      return;
    }
    place();
    window.addEventListener("resize", place);
    window.addEventListener("keydown", onKey);
    await nextTick();
    place();
    void load();
  },
  { immediate: true },
);
onBeforeUnmount(() => {
  window.removeEventListener("resize", place);
  window.removeEventListener("keydown", onKey);
});
</script>

<template>
  <Teleport to="body">
    <div v-if="visible" class="pl-mask" @click.self="close">
      <div
        class="pl-card"
        :style="{
          left: cardLeft + 'px',
          top: cardTop + 'px',
          bottom: cardBottom + 'px',
          width: cardW + 'px',
          maxHeight: cardMaxH ? cardMaxH + 'px' : undefined,
        }"
        @click.stop
      >
        <div class="pl-head">
          <div class="pl-title"><span class="pl-dot"></span>项目列表</div>
          <button class="pl-close" title="关闭（Esc）" @click="close">✕</button>
        </div>
        <p class="pl-sub">单击展开详情，双击直接切换并打开</p>

        <!-- 新建项目入口：置顶第一项（与「＋ 添加本次操作目标」里的入口同源） -->
        <button class="pl-new" :disabled="!!switching" @click="startCreate">➕ 新建项目</button>

        <div class="pl-list">
          <div v-if="loading" class="pl-empty">正在读取项目…</div>
          <div v-else-if="!rows.length" class="pl-empty">还没有项目，点上面「新建项目」开始吧</div>
          <template v-else>
            <div
              v-for="r in rows"
              :key="r.path"
              class="pl-item"
              :class="{ current: r.current, open: expanded === r.path }"
              :title="r.path"
              @click="toggleRow(r)"
              @dblclick="openRow(r)"
            >
              <div class="pl-row">
                <span class="pl-name">{{ baseName(r.path) }}</span>
                <span v-if="r.current" class="pl-badge cur">当前</span>
                <span v-else-if="r.note" class="pl-badge done" :title="r.note">已编译</span>
                <span class="pl-caret">{{ expanded === r.path ? "▾" : "▸" }}</span>
              </div>
              <div v-if="expanded === r.path" class="pl-detail">
                <div class="pl-path">{{ r.path }}</div>
                <div class="pl-meta">
                  <span v-if="r.skill">技能：{{ r.skill }}</span>
                  <span v-if="r.ts">{{ fmtTime(r.ts) }}</span>
                </div>
                <div v-if="r.note" class="pl-note">{{ r.note }}</div>
                <div class="pl-actions">
                  <button
                    class="pl-del"
                    :disabled="!!switching || !!removing || r.current"
                    :title="r.current ? '当前项目不可删除，请先切换到其他项目' : '从列表移除（不删磁盘文件）'"
                    @click.stop="removeRow(r)"
                  >
                    {{ removing === r.path ? "删除中…" : "删除" }}
                  </button>
                  <button
                    class="pl-open"
                    :disabled="!!switching || !!removing"
                    @click.stop="openRow(r)"
                  >
                    {{ r.current ? "已是当前项目" : switching === r.path ? "切换中…" : "打开此项目" }}
                  </button>
                </div>
              </div>
            </div>
          </template>
        </div>

        <div v-if="errText" class="pl-err">{{ errText }}</div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.pl-mask {
  position: fixed;
  inset: 0;
  z-index: 2300;
  background: transparent;
}
.pl-card {
  position: fixed;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 13px;
  background: var(--bg-panel);
  border: 1px solid color-mix(in srgb, var(--accent) 45%, transparent);
  border-radius: 12px;
  box-shadow: 0 18px 48px rgba(0, 0, 0, 0.55), 0 0 0 1px color-mix(in srgb, var(--accent) 12%, transparent) inset;
  color: var(--text-main);
  animation: pl-in 0.16s ease;
}
@keyframes pl-in {
  from { opacity: 0; transform: translateY(6px); }
  to { opacity: 1; transform: translateY(0); }
}
.pl-head { display: flex; align-items: center; gap: 8px; flex-shrink: 0; }
.pl-title {
  display: flex; align-items: center; gap: 7px;
  font-size: 14px; font-weight: 700; color: var(--text-main);
}
.pl-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--accent); box-shadow: 0 0 8px var(--accent); }
.pl-close {
  margin-left: auto; width: 24px; height: 24px; flex-shrink: 0;
  border: 1px solid var(--border-color); border-radius: 6px;
  background: transparent; color: var(--text-muted); cursor: pointer; font-size: var(--fs-12);
}
.pl-close:hover { color: var(--text-main); border-color: var(--accent); }
.pl-sub { margin: -2px 0 0; font-size: var(--fs-12); line-height: 1.55; color: var(--text-muted); flex-shrink: 0; }
.pl-new {
  width: 100%; padding: 8px 10px; border-radius: 8px; cursor: pointer; flex-shrink: 0;
  border: 1px solid var(--accent); background: var(--accent); color: #fff;
  font-family: inherit; font-size: var(--fs-13); font-weight: 600; text-align: left;
}
.pl-new:disabled { opacity: 0.55; cursor: not-allowed; }
.pl-list { display: flex; flex-direction: column; gap: 4px; flex: 1; min-height: 0; overflow-y: auto; overflow-x: hidden; }
.pl-empty { padding: 14px 8px; font-size: 12px; color: var(--text-muted); text-align: center; }
.pl-item {
  padding: 7px 8px; border: 1px solid var(--border-color); border-radius: 8px;
  background: var(--bg-base); cursor: pointer; transition: border-color 0.15s, background 0.15s;
}
.pl-item:hover { border-color: var(--accent); }
.pl-item.current { border-color: color-mix(in srgb, var(--accent) 55%, transparent); }
.pl-item.open { background: color-mix(in srgb, var(--accent) 8%, transparent); }
.pl-row { display: flex; align-items: center; gap: 6px; min-width: 0; }
.pl-name {
  flex: 1; min-width: 0; font-size: var(--fs-13); font-weight: 600; color: var(--text-main);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.pl-badge {
  flex-shrink: 0; padding: 0 6px; border-radius: 999px;
  font-size: var(--fs-12); line-height: 16px;
}
.pl-badge.cur { color: #fff; background: var(--accent); }
.pl-badge.done { color: #9ad0b4; background: rgba(78, 201, 176, 0.15); }
.pl-caret { flex-shrink: 0; font-size: var(--fs-12); color: var(--text-muted); }
.pl-detail { margin-top: 6px; display: flex; flex-direction: column; gap: 5px; }
.pl-path { font-size: var(--fs-12); color: var(--text-muted); word-break: break-all; }
.pl-meta { display: flex; gap: 10px; font-size: var(--fs-12); color: var(--text-muted); flex-wrap: wrap; }
.pl-note { font-size: var(--fs-12); color: var(--text-main); opacity: 0.85; word-break: break-all; }
.pl-actions { display: flex; justify-content: flex-end; align-items: center; gap: 6px; }
.pl-del {
  padding: 5px 10px; border-radius: 7px; cursor: pointer;
  border: 1px solid color-mix(in srgb, var(--c-alert) 60%, transparent);
  background: transparent; color: var(--c-alert);
  font-family: inherit; font-size: var(--fs-12);
}
.pl-del:hover:not(:disabled) { background: var(--c-alert); color: #fff; }
.pl-del:disabled { opacity: 0.4; cursor: default; }
.pl-open {
  padding: 5px 10px; border-radius: 7px; cursor: pointer;
  border: 1px solid var(--accent); background: transparent; color: var(--accent);
  font-family: inherit; font-size: var(--fs-12);
}
.pl-open:hover:not(:disabled) { background: var(--accent); color: #fff; }
.pl-open:disabled { opacity: 0.55; cursor: default; }
.pl-err { font-size: var(--fs-12); line-height: 1.5; color: var(--c-alert); }
</style>
