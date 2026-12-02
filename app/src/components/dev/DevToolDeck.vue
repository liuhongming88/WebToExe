<template>
  <!-- 🛠 工具岛：鼠标悬停终端工具条时从输入框上方弹起的甲板。
       设计取舍：所有入口平铺成「一眼全见」的芯片，不做二级 ⋯ 收纳——
       坞会随中栏变窄把次要图标塞进 ⋯（用户报过「按钮都搞没了」「专家在三个点里」）。
       子面板只在点某一颗芯片时就地展开，不另开浮层，避免浮层套浮层。 -->
  <div class="deck" @mouseleave="emit('hover-out')">
    <div class="deck-hd">
      <span class="deck-title">🛠 工具岛</span>
      <span class="deck-cur" :title="project.root || '当前没有构建项目'">📦 {{ projectName }}</span>
      <button class="hd-btn" title="清空终端输出" @click.stop="emit('clear')">🧹</button>
      <button
        class="hd-btn"
        :class="{ on: pinned }"
        :title="pinned ? '已钉住：点一下改回「移开鼠标自动收起」' : '钉住：移开鼠标也不收起'"
        @click.stop="emit('toggle-pin')"
      >
        📌
      </button>
      <button class="hd-btn" title="收起工具岛" @click.stop="emit('close')">✕</button>
    </div>

    <!-- 第一行：输入 / 执行 -->
    <div class="chips">
      <button
        class="chip"
        :class="{ on: sub === 'add' }"
        title="＋ 添加本次操作目标：本地电脑弹窗选目录 / 文件 / 图片（不改当前构建项目）"
        @click.stop="toggleSub('add')"
      >
        ＋ 文件·文件夹
      </button>
      <button class="chip" title="切回网页对话（豆包网页，不抓代码、不自动编译）" @click.stop="toWeb">
        💬 网页
      </button>
      <button
        class="chip"
        :class="{ on: sub === 'phone' }"
        title="连接手机遥控：扫码配对 / 换新码 / 生成手机端 APK"
        @click.stop="toggleSub('phone')"
      >
        📱 手机
      </button>
      <button
        class="chip"
        :class="{ on: sub === 'project' }"
        title="当前构建项目 + 历史项目（点一条即可切回）"
        @click.stop="toggleSub('project')"
      >
        📦 项目
      </button>
      <button class="chip" title="技能列表：点开可搜索并手动指定（不选=自动识别）" @click.stop="emit('open-skill')">
        🎓 技能
      </button>
      <button
        class="chip"
        :class="{ on: sub === 'plugin' }"
        title="已接入插件列表（默认自动：按意图自动唤醒）"
        @click.stop="toggleSub('plugin')"
      >
        🧩 插件
      </button>
      <button
        class="chip"
        :class="{ on: sub === 'expert' }"
        title="专家库：点一位即把 @别名 插进输入框"
        @click.stop="toggleSub('expert')"
      >
        👥 专家
      </button>
      <button class="chip" title="@ 召唤：在输入框打 @ 会自动列员工，这里也能直接唤起" @click.stop="emit('open-mention')">
        @ 召唤
      </button>
      <button class="chip" title="Token 福利：每日免费额度 / 领取" @click.stop="emit('open-hub', 'token')">🎁 福利</button>
      <button class="chip" title="提示词库（prompts.chat 搜索）" @click.stop="emit('open-hub', 'prompts')">💡 提示词</button>
    </div>

    <!-- 第二行：权限三档（直接可见、可切，不再藏在 ⋯ 的下拉里） -->
    <div class="perm-row">
      <span class="perm-label">🔐 权限</span>
      <div class="seg">
        <button
          v-for="p in PERM"
          :key="p.id"
          class="seg-btn"
          :class="{ on: dev.runPermission === p.id, warn: p.id === 'full' }"
          :title="p.tip"
          @click.stop="setPerm(p.id)"
        >
          {{ p.label }}
        </button>
      </div>
    </div>

    <!-- 子面板：点哪颗芯片就在下方就地展开 -->
    <div v-if="sub === 'add'" class="sub">
      <div class="sub-hd">本次操作目标（不改变当前构建项目）</div>
      <button class="pop-item" title="选一个已有项目目录：按需求分析或操作；不切换左侧新建的构建项目" @click.stop="emit('add-target', 'dir')">
        📂 选择项目目录（按需求分析 / 操作）
      </button>
      <button class="pop-item" title="选一个文件：只针对这个文件做分析" @click.stop="emit('add-target', 'file')">
        📄 选择文件（只分析这个文件）
      </button>
      <button class="pop-item" title="选一张图片：胶囊显示缩略图，点击可全屏放大" @click.stop="emit('add-target', 'image')">
        🖼️ 选择图片（放大预览 / 作为参考）
      </button>
    </div>

    <div v-else-if="sub === 'phone'" class="sub">
      <div class="sub-hd">连接手机遥控（同一 WiFi 扫码即可，跨网走隧道）</div>
      <div class="sub-row">
        <button class="pop-item slim" :disabled="phoneBusy" @click.stop="openPairPage">
          {{ phoneBusy ? "⏳ 取码中…" : "🔗 打开配对页" }}
        </button>
        <button class="pop-item slim" :disabled="phoneBusy" @click.stop="refreshPair">🔄 换新码</button>
        <button class="pop-item slim" :disabled="apkBusy" @click.stop="makeApk">
          {{ apkBusy ? "⏳ 生成中…" : "📦 生成 APK" }}
        </button>
      </div>
      <div v-if="pairCode" class="phone-code">
        配对码 <b>{{ pairCode }}</b>
        <button class="mini" @click.stop="copyCode">复制</button>
      </div>
      <div v-if="phoneMsg" class="sub-tip">{{ phoneMsg }}</div>
      <button class="link" @click.stop="emit('open-hub', 'mobile')">更多设置（隧道 / 跨网 / 放行防火墙）→ 扩展中心 · 手机遥控</button>
    </div>

    <div v-else-if="sub === 'project'" class="sub">
      <div class="sub-hd">当前构建项目</div>
      <div class="proj-cur" :title="project.root || ''">{{ project.root || "未打开（下面可打开已有目录 / 左侧新建）" }}</div>
      <div class="sub-row">
        <button class="pop-item slim" :disabled="project.picking" @click.stop="openExisting">📂 打开已有目录</button>
        <button class="pop-item slim" @click.stop="openExisting">🗂 换个项目</button>
      </div>
      <div class="sub-hd">历史项目（最近 10 个，点一条直接切回）</div>
      <div v-if="recentLoading" class="sub-tip">读取中…</div>
      <div v-else-if="!recent.length" class="sub-tip">还没有历史项目，先打开一次目录就会记下来</div>
      <div v-else>
        <button
          v-for="r in recent"
          :key="r.path"
          class="pop-item proj-item"
          :title="`${r.path}${r.note ? ' · ' + r.note : ''}`"
          @click.stop="switchProject(r)"
        >
          <span class="proj-name">{{ baseName(r.path) }}</span>
          <span class="proj-note">{{ r.note || timeLabel(r.ts) }}</span>
        </button>
      </div>
    </div>

    <div v-else-if="sub === 'plugin'" class="sub">
      <div class="sub-hd">已接入插件（{{ plugins.plugins.length }}）· 默认自动：按意图自动唤醒</div>
      <div v-if="!plugins.plugins.length" class="sub-tip">还没有插件，去扩展中心装一个</div>
      <button
        v-for="p in plugins.plugins"
        :key="p.id"
        class="pop-item plug-item"
        :title="p.description || p.id"
        @click.stop="emit('open-hub', 'installed')"
      >
        <span class="dot" :class="{ on: p.enabled }"></span>
        <span class="plug-name">{{ p.name || p.id }}</span>
        <span class="plug-ver">{{ p.version || "" }}</span>
      </button>
      <div class="sub-row">
        <button class="link" @click.stop="emit('open-hub', 'installed')">📦 插件 · 技能 均在「技能天梯热榜 · 已安装」</button>
        <button class="link" @click.stop="emit('open-skill')">🎓 技能列表</button>
      </div>
    </div>

    <div v-else-if="sub === 'expert'" class="sub">      <div class="sub-hd">专家库（{{ experts.length }}）· 点一位即插入 @别名 到输入框</div>
      <div v-if="expertLoading" class="sub-tip">加载中…</div>
      <button
        v-for="e in experts"
        :key="e.id"
        class="pop-item exp-item"
        :title="e.persona || `${e.name} · ${e.role}`"
        @click.stop="insertExpert(e)"
      >
        <span class="exp-name">@{{ mentionToken(e) }}</span>
        <span class="exp-sub">{{ e.sub || e.role }}</span>
      </button>
      <div v-if="!expertLoading && !experts.length" class="sub-tip">专家库为空，去扩展中心 · 专家库加载</div>
      <button class="link" @click.stop="emit('open-hub', 'experts')">👥 打开扩展中心 · 专家团队（搜索 / 召唤 / 并行协作）</button>
    </div>

  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { api, errMsg } from "../../api/invoke";
import type { RecentProject } from "../../api/invoke";
import { useProjectStore } from "../../stores/project";
import { useDevmodeStore } from "../../stores/devmode";
import { usePluginStore } from "../../stores/pluginStore";
import { useSessionModeStore } from "../../stores/sessionMode";
import { useToastStore } from "../../stores/toast";
import { useEmployeeStore, mentionToken } from "../../stores/employee";
import type { EmployeeMeta } from "../../stores/employee";
import type { HubTab } from "./hubTabs";

type PermLevel = "manual" | "auto" | "full";
type Sub = "add" | "phone" | "project" | "plugin" | "expert" | null;

const props = defineProps<{
  /** 由谁打开就默认展开哪一档子面板（坞 ⋯ 走 store 信号进来时默认 "add"） */
  initialSub?: Sub;
  pinned?: boolean;
}>();

const emit = defineEmits<{
  close: [];
  "hover-out": [];
  "toggle-pin": [];
  "add-target": [kind: "dir" | "file" | "image"];
  "insert-text": [text: string];
  "open-hub": [tab: HubTab];
  "open-skill": [];
  "open-mention": [];
  clear: [];
}>();

const project = useProjectStore();
const dev = useDevmodeStore();
const plugins = usePluginStore();
const mode = useSessionModeStore();
const toast = useToastStore();
const employee = useEmployeeStore();

const sub = ref<Sub>(props.initialSub ?? null);
// 从坞 ⋯ 进来时组件是刚挂载的：initialSub 只在挂载时读一次即可；
// 但同一实例被复用（钉住后再从坞发信号）时也要跟着换页，所以再 watch 一遍。
watch(
  () => props.initialSub,
  (v) => {
    if (v) sub.value = v;
  },
);

function toggleSub(next: Exclude<Sub, null>) {
  sub.value = sub.value === next ? null : next;
  if (sub.value === "project") void loadRecent();
  if (sub.value === "plugin") void loadPlugins();
  if (sub.value === "expert") void loadExperts();
}

/* ---------------- 项目 ---------------- */

const baseName = (p: string) => p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || p;
const projectName = computed(() => (project.root ? baseName(project.root) : "未选项目"));
const timeLabel = (ts: number) => {
  if (!ts) return "";
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

const recent = ref<RecentProject[]>([]);
const recentLoading = ref(false);
async function loadRecent() {
  recentLoading.value = true;
  try {
    const list = await api.getRecentProjects();
    recent.value = Array.isArray(list) ? list : [];
  } catch (e) {
    recent.value = [];
    toast.push(`读历史项目失败：${errMsg(e)}`, 3000);
  } finally {
    recentLoading.value = false;
  }
}

async function openExisting() {
  try {
    await project.pick();
    if (project.root) {
      toast.push(`已打开：${baseName(project.root)}`, 2400);
      void loadRecent();
    }
  } catch (e) {
    toast.push(`打开目录失败：${errMsg(e)}`, 3000);
  }
}

async function switchProject(r: RecentProject) {
  const res = await project.open(r.path);
  if (res === "ok") {
    toast.push(`已切回：${baseName(r.path)}`, 2400);
    void loadRecent();
  } else if (res === "invalid") {
    toast.push(`目录不可用（可能已删除）：${r.path}`, 3500);
  } else {
    toast.push(`该目录无法作为构建项目：${r.path}`, 3500);
  }
}

/* ---------------- 权限三档 ---------------- */

const PERM: Array<{ id: PermLevel; label: string; tip: string }> = [
  { id: "auto", label: "🛡 自动允许", tip: "AI 自审常规操作，只有高风险指令才弹黄卡等你点" },
  { id: "manual", label: "🖐 手动允许", tip: "每个写操作都弹黄卡，由你逐个点允许 / 拒绝" },
  { id: "full", label: "⚠️ 完全允许", tip: "不经审批直接在本机运行（最激进，删系统目录仍被底层硬拦）" },
];
function setPerm(level: PermLevel) {
  if (dev.runPermission === level) return;
  dev.setRunPermission(level);
  toast.push(`权限已设为「${PERM.find((p) => p.id === level)?.label ?? level}」`, 2200);
}

/* ---------------- 网页对话 ---------------- */

function toWeb() {
  mode.setMode("chat");
  dev.setEnabled(false);
  emit("close");
  toast.push("已切到网页对话：网页只聊天，不抓代码、不自动编译", 2800);
}

/* ---------------- 手机遥控三件事 ---------------- */

const phoneBusy = ref(false);
const apkBusy = ref(false);
const pairCode = ref("");
const pairUrl = ref("");
const phoneMsg = ref("");

async function fetchPair(fresh: boolean) {
  phoneBusy.value = true;
  phoneMsg.value = "";
  try {
    const qs = `?_=${Date.now()}${fresh ? "&fresh=1" : ""}`;
    const r = await api.proxyGatewayGet(`/v1/multimodal/pair${qs}`, { accept: "application/json" });
    if (r.status < 200 || r.status >= 300) throw new Error(`网关 ${r.status}`);
    const j = JSON.parse(r.body || "{}") as { token?: string; url?: string };
    pairCode.value = j.token || "";
    pairUrl.value = j.url || "";
    if (!pairCode.value) phoneMsg.value = "网关没返回配对码，确认桌面端网关在跑（默认 8787）";
  } catch (e) {
    phoneMsg.value = `取配对码失败：${errMsg(e)}`;
  } finally {
    phoneBusy.value = false;
  }
}

/** 🔗 打开配对页：没码先取一次，再交给系统浏览器（页面自带二维码） */
async function openPairPage() {
  if (!pairUrl.value && !pairCode.value) await fetchPair(false);
  const url = pairUrl.value || "http://127.0.0.1:8787/v1/multimodal";
  try {
    await api.openUrl(url);
    phoneMsg.value = "已用系统浏览器打开配对页：手机扫码即可连上";
  } catch (e) {
    phoneMsg.value = `打开配对页失败：${errMsg(e)}`;
  }
}

/** 🔄 换新码：服务端先作废旧码（fresh=1），界面必须能看出换过 */
async function refreshPair() {
  await fetchPair(true);
  if (pairCode.value) phoneMsg.value = "已换新码：旧码立即失效，请用新码/新页面配对";
}

async function makeApk() {
  if (apkBusy.value) return;
  apkBusy.value = true;
  phoneMsg.value = "";
  try {
    const r = await api.buildMobileApk();
    phoneMsg.value = r.ok ? `✅ ${r.note}` : `生成失败：${r.note}`;
  } catch (e) {
    phoneMsg.value = `生成失败：${errMsg(e)}`;
  } finally {
    apkBusy.value = false;
  }
}

function copyCode() {
  if (!pairCode.value) return;
  void navigator.clipboard.writeText(pairCode.value).then(
    () => toast.push("配对码已复制"),
    () => toast.push("复制失败，请手动记录"),
  );
}

/* ---------------- 插件 / 专家 ---------------- */

async function loadPlugins() {
  try {
    await plugins.fetchPlugins();
  } catch (e) {
    toast.push(`读插件列表失败：${errMsg(e)}`, 3000);
  }
}

const expertLoading = ref(false);
const experts = computed<EmployeeMeta[]>(() => employee.experts ?? []);
async function loadExperts() {
  if (employee.loaded) return;
  expertLoading.value = true;
  try {
    await employee.loadEmployees();
  } catch {
    /* 注册表读不到：列表空着，指路去扩展中心 */
  } finally {
    expertLoading.value = false;
  }
}

function insertExpert(e: EmployeeMeta) {
  emit("insert-text", `@${mentionToken(e)} `);
}

onMounted(() => {
  // 打开甲板时顺手把近况备好：项目历史 / 插件 / 专家都是本地或一次性缓存，代价很小，
  // 但用户点到那两颗芯片时必须有内容，不能空着等一次请求。
  void loadRecent();
  void loadPlugins();
});
</script>

<style scoped>
/* 甲板本体：从输入框正上方弹起，宽高都封顶，内容多了内部滚动，不把输入框顶走。
   背景走半透明 + 背景模糊：底下的代码/日志仍能透出来，用户知道「甲板是浮在上面的一层」，
   而不是把整块内容挡死（甲板一开就看不见后面的字，等于丢上下文）。 */
.deck {
  position: absolute;
  left: 0;
  right: 0;
  bottom: calc(100% + 8px);
  z-index: 120;
  max-height: min(56vh, 430px);
  overflow-y: auto;
  overscroll-behavior: contain;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 10px 12px;
  border: 1px solid rgba(120, 150, 200, 0.22);
  border-radius: 14px;
  background: linear-gradient(180deg, rgba(24, 32, 44, 0.74) 0%, rgba(17, 22, 30, 0.68) 100%);
  backdrop-filter: blur(16px) saturate(140%);
  -webkit-backdrop-filter: blur(16px) saturate(140%);
  box-shadow: 0 18px 44px rgba(0, 0, 0, 0.55), 0 0 0 1px color-mix(in srgb, var(--accent) 12%, transparent), 0 0 26px color-mix(in srgb, var(--accent) 10%, transparent);
  color: var(--t1);
  font-family: "Cascadia Mono", Consolas, monospace;
  animation: deck-in 0.16s ease-out;
}
@keyframes deck-in {
  from { opacity: 0; transform: translateY(6px); }
  to { opacity: 1; transform: none; }
}
.deck-hd {
  display: flex;
  align-items: center;
  gap: 8px;
}
.deck-title {
  font-size: 12px;
  font-weight: 700;
  color: var(--t1);
  letter-spacing: 0.4px;
}
.deck-cur {
  flex: 1;
  min-width: 0;
  font-size: var(--fs-12);
  color: var(--t2);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.hd-btn {
  flex-shrink: 0;
  width: 26px;
  height: 22px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 1px solid transparent;
  border-radius: 6px;
  background: transparent;
  color: var(--t2);
  font-size: 12px;
  cursor: pointer;
}
.hd-btn:hover { background: #222a39; color: var(--t1); }
.hd-btn.on { background: color-mix(in srgb, var(--accent) 18%, transparent); border-color: color-mix(in srgb, var(--accent) 55%, transparent); color: var(--t2); }

/* 芯片按网格排：每格等宽（minmax 104px），窗口宽了自动多列，
   不会出现「第一行 7 颗、第二行 4 颗、右边空一大块」的锯齿观感 */
.chips {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(104px, 1fr));
  gap: 6px;
}
.chip {
  height: 28px;
  padding: 0 8px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  border: 1px solid rgba(255, 255, 255, 0.12);
  border-radius: 9px;
  background: rgba(255, 255, 255, 0.04);
  color: #cfd6e4;
  font-family: inherit;
  font-size: 12px;
  white-space: nowrap;
  cursor: pointer;
  transition: background 0.15s, border-color 0.15s, color 0.15s;
}
.chip:hover {
  background: rgba(91, 157, 255, 0.16);
  border-color: rgba(91, 157, 255, 0.55);
  color: var(--t1);
}
.chip.on {
  background: rgba(91, 157, 255, 0.22);
  border-color: rgba(91, 157, 255, 0.8);
  color: #fff;
}
.chip.ghost { color: #8c9ab0; }

.perm-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding-top: 2px;
  border-top: 1px dashed #222b3a;
}
.perm-label { flex-shrink: 0; font-size: var(--fs-12); color: var(--t2); }
.seg {
  display: inline-flex;
  gap: 4px;
  padding: 3px;
  border-radius: 10px;
  background: rgba(15, 20, 28, 0.52);
  border: 1px solid rgba(120, 150, 200, 0.18);
}
.seg-btn {
  height: 24px;
  padding: 0 9px;
  border: 1px solid transparent;
  border-radius: 7px;
  background: transparent;
  color: #8c9ab0;
  font-family: inherit;
  font-size: var(--fs-12);
  white-space: nowrap;
  cursor: pointer;
}
.seg-btn:hover { color: var(--t1); background: rgba(91, 157, 255, 0.12); }
.seg-btn.on { background: rgba(91, 157, 255, 0.22); border-color: rgba(91, 157, 255, 0.7); color: #fff; }
.seg-btn.warn.on { background: rgba(255, 120, 120, 0.2); border-color: rgba(255, 120, 120, 0.65); color: #ffd7d7; }

/* 子面板固定高度：不同芯片的面板内容长短差很多（手机 3 颗按钮 vs 项目 10 条历史），
   若高度跟着内容走，甲板会忽高忽低、芯片在光标下方跳动，光标瞬间落到甲板外触发
   mouseleave 把甲板自己关掉（真机实测就是点「手机」后甲板整体消失）。固定高度 + 内部滚动。 */
.sub {
  flex: 0 0 auto;
  display: flex;
  flex-direction: column;
  gap: 3px;
  height: 196px;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
  scrollbar-color: #30363d rgba(15, 20, 28, 0.5);
  padding: 8px;
  border: 1px solid rgba(120, 150, 200, 0.18);
  border-radius: 10px;
  background: rgba(15, 20, 28, 0.52);
}
.sub::-webkit-scrollbar { width: 8px; }
.sub::-webkit-scrollbar-track { background: rgba(15, 20, 28, 0.5); }
.sub::-webkit-scrollbar-thumb { background: #30363d; border-radius: 4px; }
.sub-hd { font-size: var(--fs-12); color: var(--t2); padding: 2px 4px 4px; }
.sub-tip { font-size: var(--fs-12); color: #8ab4f8; line-height: 1.6; padding: 4px; }
.sub-row { display: flex; flex-wrap: wrap; gap: 6px; padding-top: 4px; }

.pop-item {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  padding: 7px 9px;
  border: 1px solid transparent;
  border-radius: 8px;
  background: transparent;
  color: var(--t1);
  font-family: inherit;
  font-size: 12px;
  text-align: left;
  cursor: pointer;
}
.pop-item:hover:not(:disabled) { background: #1a2231; border-color: #2b3547; }
.pop-item:disabled { opacity: 0.55; cursor: default; }
.pop-item.slim { width: auto; padding: 6px 10px; border-color: #2b3547; background: #151b26; }

.proj-cur {
  font-size: var(--fs-12);
  color: var(--t2);
  padding: 2px 4px 6px;
  word-break: break-all;
}
.proj-item { justify-content: space-between; gap: 10px; }
.proj-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.proj-note { flex-shrink: 0; font-size: var(--fs-12); color: var(--t2); }

.plug-item, .exp-item { justify-content: flex-start; }
.plug-name, .exp-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.plug-ver, .exp-sub { flex-shrink: 0; font-size: var(--fs-12); color: var(--t2); }
.dot { width: 6px; height: 6px; border-radius: 50%; background: #4a5568; flex-shrink: 0; }
.dot.on { background: #34c77b; box-shadow: 0 0 6px rgba(52, 199, 123, 0.7); }

.phone-code { font-size: 12px; color: #cfd6e4; padding: 2px 4px; }
.phone-code b { color: #ffd98a; letter-spacing: 1px; }
.mini {
  margin-left: 6px;
  padding: 1px 6px;
  border: 1px solid #2b3547;
  border-radius: 5px;
  background: #151b26;
  color: var(--t2);
  font-family: inherit;
  font-size: var(--fs-12);
  cursor: pointer;
}
.mini:hover { border-color: var(--accent); }

.link {
  align-self: flex-start;
  padding: 3px 4px;
  border: none;
  background: transparent;
  color: var(--t2);
  font-family: inherit;
  font-size: var(--fs-12);
  text-align: left;
  cursor: pointer;
}
.link:hover { color: var(--t2); text-decoration: underline; }
</style>
