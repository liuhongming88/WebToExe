<script setup lang="ts">
// 中间栏「构建产物」板块：扫描当前项目 dist/ 目录下的产物，
// 支持一键运行、打开目录、APK 一键安装到手机。显隐由左侧工具栏控制。
import { computed, onMounted, ref, watch } from "vue";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { RouterLink } from "vue-router";
import { api, errMsg, type Artifact } from "../../api/invoke";
import { onAdbInstallLog, onPublishLog } from "../../api/events";
import { useArtifactsStore } from "../../stores/artifacts";
import { useBuildStore } from "../../stores/build";
import { useLogStore } from "../../stores/log";
import { useProjectStore } from "../../stores/project";
import { useLayoutStore } from "../../stores/layout";
import { useTaskStore } from "../../stores/taskStore";
import { useWebchatStore } from "../../stores/webchat";
import { useFilePreviewStore } from "../../stores/filePreview";
import { isImagePath } from "../../utils/fileKind";
// 模式专属 Logo：产物卡片按构建模式（kid/pro/dev）显示对应图标，不再用系统默认
import kidLogo from "../../assets/mode-icons/kid.png";
import proLogo from "../../assets/mode-icons/pro.png";
import devLogo from "../../assets/mode-icons/dev.png";

/** 产物模式 Logo：kid/pro/dev → 对应图标；未知/旧产物按专业版兜底 */
function modeLogo(mode?: string): string {
  if (mode === "kid") return kidLogo;
  if (mode === "dev") return devLogo;
  return proLogo;
}

const build = useBuildStore();
const log = useLogStore();
const project = useProjectStore();
const layout = useLayoutStore();
const taskStore = useTaskStore();
const webchat = useWebchatStore();

const artifactsStore = useArtifactsStore();
/** 产物列表：单一数据源在 artifactsStore（Pinia），构建完成/主脑 done 后由 store 刷新 */
const artifacts = computed(() => artifactsStore.list);
/** 面板内折叠（只收列表，标题栏常驻） */
const collapsed = ref(false);
/** 产物范围：「当前」只看本项目（默认）/「全部」含最近编译过的项目 */
const scope = ref<"current" | "all">("current");

/** 路径比较：忽略大小写、长路径前缀与尾部斜杠 */
function normPath(p?: string): string {
  return String(p || "").replace(/^\\\\\?\\/, "").replace(/[\\/]+$/, "").toLowerCase();
}

/** 按范围过滤后的产物列表 */
const shown = computed(() => {
  if (scope.value === "all") return artifacts.value;
  const root = normPath(project.root ?? "");
  if (!root) return artifacts.value;
  return artifacts.value.filter((a) => normPath(a.root) === root);
});
const installing = ref("");
/** ADB 环境引导弹窗：点「一键安装」但未检测到 adb 时弹出 */
const adbGuideOpen = ref(false);

const isApk = (a: Artifact) => a.name.toLowerCase().endsWith(".apk");
/** 图片产物：悬停显示缩略图，点击用 Lightbox 放大 */
const isImage = (a: Artifact) => isImagePath(a.path);

const filePreview = useFilePreviewStore();
const hoverPath = ref("");
const hoverThumb = ref<{ path: string; url: string } | null>(null);
const thumbPos = ref({ x: 0, y: 0 });
const thumbCache = new Map<string, string>();

/** 图片产物悬停：懒加载 data URL，并用固定定位显示缩略图（不被左栏滚动裁切） */
async function onArtHover(a: Artifact, e: MouseEvent) {
  if (!isImage(a)) return;
  hoverPath.value = a.path;
  thumbPos.value = { x: e.clientX + 16, y: e.clientY + 12 };
  const cached = thumbCache.get(a.path);
  if (cached) {
    hoverThumb.value = { path: a.path, url: cached };
    return;
  }
  try {
    const p = await api.previewLocalFile(a.path);
    if (!p.dataUrl) return;
    thumbCache.set(a.path, p.dataUrl);
    if (hoverPath.value === a.path) hoverThumb.value = { path: a.path, url: p.dataUrl };
  } catch {
    // 缩略图失败就保持 Logo，不打扰用户
  }
}

function onArtLeave(a: Artifact) {
  if (hoverPath.value === a.path) {
    hoverPath.value = "";
    hoverThumb.value = null;
  }
}

function previewArtifact(a: Artifact) {
  void filePreview.show(a.path);
}

/** 产物显示名：去掉 .exe/.apk/.dll 后缀，只留中文需求名（数字看板.exe → 数字看板）。
 *  兼容旧版产物名 `<task前8位>_数字看板.exe`：剥掉 8 位 hex 前缀，只展示需求名。 */
function displayName(a: Artifact): string {
  // 优先后端回传的中文展示名（侧车 title）：物理文件 snake.exe → 列表显示「贪吃蛇」
  if (a.displayName && a.displayName.trim()) return a.displayName.trim();
  let n = a.name.replace(/\.(exe|apk|dll)$/i, "");
  return n.replace(/^[0-9a-fA-F]{8}_/, "");
}

/** Platform-Tools 官方下载页（含 Win/Mac/Linux 直链） */
const PLATFORM_TOOLS_PAGE = "https://developer.android.com/tools/releases/platform-tools";
/** Windows 版直链 zip（约 15MB） */
const PLATFORM_TOOLS_ZIP = "https://dl.google.com/android/repository/platform-tools-latest-windows.zip";

async function refresh() {
  try {
    // 每个游戏/软件都是独立项目目录：汇总当前项目 + 最近项目的全部产物
    await artifactsStore.refresh(project.root);
  } catch (e) {
    log.push("SYS", `读取构建产物失败：${errMsg(e)}`, "err");
  }
}

/** 运行产物：先真正启动，成功后再最小化主窗口，把屏幕让给刚启动的程序 */
async function runArtifact(a: Artifact) {
  const root = a.root ?? project.root;
  if (!root) return;
  try {
    await api.runArtifact(root, a.path);
    await getCurrentWindow().minimize();
    log.push("BUILD", `▶ 已启动 ${a.name}`, "ok");
  } catch (e) {
    log.push("SYS", `启动产物失败：${errMsg(e)}`, "err");
  }
}

/** 打开 ADB 引导弹窗（弹窗前隐藏右侧原生网页，避免盖住 HTML 弹窗） */
function openAdbGuide() {
  adbGuideOpen.value = true;
  void webchat.setOverlay(true);
}
function closeAdbGuide() {
  adbGuideOpen.value = false;
  void webchat.setOverlay(false);
}

/** 用系统默认浏览器打开外链（失败只记日志，不打扰弹窗流程） */
async function openLink(url: string) {
  try {
    await api.openUrl(url);
  } catch (e) {
    log.push("ADB", `打开浏览器失败：${errMsg(e)}`, "err");
  }
}

// ---------- 一键发布（Gitee / GitHub Release） ----------
const publishOpen = ref(false);
const publishTarget = ref<Artifact | null>(null);
const pubTag = ref("v1.0.0");
const pubTitle = ref("");
const pubNotes = ref("");
const pubBusy = ref(false);
/** 发布成功后的 Release 网页链接（弹窗内提供「前往查看」） */
const pubDoneUrl = ref("");
const pubErr = ref("");
/** 未配置 Token / 仓库时拦截：弹窗内提示先去设置 */
const pubNeedConfig = ref(false);

/** exe / apk 都可以发布 */
const isPublishable = (a: Artifact) => /\.(exe|apk)$/i.test(a.name);

/** 打开发布弹窗：先查配置，没配置直接给「去设置」指引 */
async function openPublish(a: Artifact) {
  publishTarget.value = a;
  pubTag.value = "v1.0.0";
  pubTitle.value = project.root?.split(/[\\/]/).pop() || a.name.replace(/\.(exe|apk)$/i, "");
  pubNotes.value = "";
  pubDoneUrl.value = "";
  pubErr.value = "";
  pubNeedConfig.value = false;
  publishOpen.value = true;
  void webchat.setOverlay(true);
  try {
    const cfg = await api.getPublishConfig();
    if (!cfg.token.trim() || !cfg.repo.trim()) pubNeedConfig.value = true;
  } catch {
    pubNeedConfig.value = true;
  }
}

function closePublish() {
  if (pubBusy.value) return;
  publishOpen.value = false;
  void webchat.setOverlay(false);
}

/** 确认发布：进度实时进左侧日志，成功后弹窗内给网页链接 */
async function confirmPublish() {
  const a = publishTarget.value;
  if (!a || pubBusy.value) return;
  pubBusy.value = true;
  pubErr.value = "";
  pubDoneUrl.value = "";
  log.push("PUBLISH", `开始发布 ${a.name} → ${pubTag.value.trim()}`);
  const unlisten = await onPublishLog((p) => log.push("PUBLISH", p.line));
  try {
    const r = await api.publishRelease(pubTag.value.trim(), pubTitle.value.trim(), pubNotes.value, a.path);
    pubDoneUrl.value = r.url;
    log.push("PUBLISH", `✅ 发布成功：${r.url}`, "ok");
  } catch (e) {
    pubErr.value = errMsg(e);
    log.push("PUBLISH", `发布失败：${pubErr.value}`, "err");
  } finally {
    unlisten();
    pubBusy.value = false;
  }
}

/** 📲 一键安装 APK：先 adb devices 检测手机，再 adb install -r（输出实时进左侧日志） */
async function installApk(a: Artifact) {
  const root = a.root ?? project.root;
  if (!root || installing.value) return;
  installing.value = a.path;
  // 订阅 adb 实时输出：进度段用 progress 原地刷新，不刷屏
  const unlisten = await onAdbInstallLog((p) => {
    log.progress("ADB", p.line, p.stream === "stderr" ? "warn" : "info");
  });
  try {
    log.push("ADB", "正在检测手机连接（adb devices）…");
    const status = await api.adbCheck();
    if (!status.available) {
      log.push("ADB", status.note, "err");
      openAdbGuide();
      return;
    }
    if (!status.devices.length) {
      log.push("ADB", status.note, "warn");
      return;
    }
    log.push("ADB", `检测到 ${status.devices.length} 台设备：${status.devices.join("、")}，开始安装 ${a.name}…`);
    const r = await api.adbInstall(root, a.path);
    log.endProgress();
    if (r.ok) log.push("ADB", `✅ ${a.name} 已安装到手机，去手机上打开吧！`, "ok");
    else log.push("ADB", `安装失败：${r.output || "adb 未返回 Success"}`, "err");
  } catch (e) {
    log.endProgress();
    log.push("ADB", `安装失败：${errMsg(e)}`, "err");
  } finally {
    unlisten();
    installing.value = "";
  }
}

/** 删除产物（垃圾桶按钮）：二次确认后从 dist/ 移除，并刷新列表 */
async function deleteArtifact(a: Artifact) {
  const root = a.root ?? project.root;
  if (!root) return;
  if (!window.confirm(`确定删除「${a.name}」吗？\n只会删除构建产物文件，源码不受影响。`)) return;
  try {
    await api.deleteArtifact(root, a.path);
    artifactsStore.list = artifactsStore.list.filter((x) => x.path !== a.path);
    log.push("SYS", `已删除产物 ${a.name}`, "ok");
  } catch (e) {
    log.push("SYS", `删除产物失败：${errMsg(e)}`, "err");
  }
}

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
  if (s === "done") void refresh();
});
// 主脑流程完成走 orchestrator://done（不发 build://done），build.stage 不动 → 靠此信号刷新。
// taskStore 在 orchestrator 成功时设 lastArtifactDoneAt，此处重新拉取 dist/（含主脑 stage 的产物）。
watch(() => taskStore.lastArtifactDoneAt, (t) => {
  if (t) void refresh();
});
watch(() => project.root, () => {
  artifactsStore.clear();
  void refresh();
});

onMounted(() => {
  void refresh();
});
</script>

<template>
  <div class="panel">
    <!-- 隐藏态：只留一条恢复入口（隐藏不会把面板彻底移除，否则没地方点回来） -->
    <button v-if="!layout.showArtifacts" class="art-restore" @click="layout.showArtifacts = true">
      📦 构建产物 · 展开
    </button>
    <template v-else>
      <!-- 标题栏：折叠/展开、范围切换（当前项目 / 全部项目）、隐藏 -->
      <div class="art-head">
        <button
          class="ah-title"
          :title="collapsed ? '展开产物列表' : '折叠产物列表'"
          @click="collapsed = !collapsed"
        >
          <span class="ah-caret">{{ collapsed ? "▸" : "▾" }}</span>
          <span class="ah-ico">📦</span>
          <span class="ah-txt">构建产物</span>
          <span class="ah-count">{{ shown.length }}</span>
        </button>
        <div class="ah-tools">
          <button
            class="ah-btn"
            :class="{ on: scope === 'all' }"
            :title="scope === 'all' ? '显示全部项目（含最近编译过的）' : '只看当前项目的产物'"
            @click="scope = scope === 'all' ? 'current' : 'all'"
          >
            {{ scope === "all" ? "全部" : "当前" }}
          </button>
          <button class="ah-btn" title="隐藏产物列表" @click="layout.showArtifacts = false">✕</button>
        </div>
      </div>

      <div v-show="!collapsed" class="artifacts">
        <div v-if="!shown.length" class="empty">
          {{ scope === "all" ? "还没有构建产物" : "当前项目还没有构建产物" }}
        </div>
        <div
          v-for="a in shown"
          :key="a.path"
          class="art"
          @mouseenter="onArtHover(a, $event)"
          @mouseleave="onArtLeave(a)"
        >
        <img class="art-logo" :src="modeLogo(a.mode)" alt="" :title="`${a.mode === 'kid' ? '儿童模式' : a.mode === 'dev' ? '开发者模式' : '专业模式'}产物`" />
        <span class="art-name" :title="a.path">{{ displayName(a) }}</span>
        <span class="art-meta">{{ fmtSize(a.bytes) }} · {{ fmtTime(a.modifiedMs) }}</span>
        <div class="art-actions">
          <button
            v-if="isApk(a)"
            class="icon-btn install"
            :disabled="Boolean(installing)"
            title="一键安装到已连接的手机"
            @click="installApk(a)"
          >
            {{ installing === a.path ? "⏳" : "📲" }}
          </button>
          <button v-else-if="isImage(a)" class="icon-btn view" title="放大预览" @click="previewArtifact(a)">👁</button>
          <button v-else class="icon-btn run" title="运行" @click="runArtifact(a)">▶</button>
          <button
            v-if="isPublishable(a)"
            class="icon-btn pub"
            title="发布到 Gitee / GitHub Release"
            @click="openPublish(a)"
          >
            🚀
          </button>
          <button class="icon-btn dir" title="打开所在目录" @click="openArtifactDir(a)">📂</button>
          <button class="icon-btn del" title="删除这个产物" @click="deleteArtifact(a)">🗑</button>
        </div>
      </div>
      </div>
    </template>

    <!-- 图片产物悬停缩略图：固定定位，避免被左栏滚动容器裁切 -->
    <img
      v-if="hoverThumb"
      class="art-thumb"
      :src="hoverThumb.url"
      :style="{ left: `${thumbPos.x}px`, top: `${thumbPos.y}px` }"
      alt=""
    />

    <div v-if="adbGuideOpen" class="mask" @click.self="closeAdbGuide">
      <div class="modal">
        <h3>📲 未检测到 ADB 环境</h3>
        <p class="desc">
          未检测到 ADB 环境，请下载 Android Platform-Tools（约 15MB）并配置环境变量后重试。
        </p>
        <div class="steps">
          <p class="sec">配置步骤</p>
          <ol>
            <li>点击下方按钮下载 <b>Android Platform-Tools</b>（约 15MB）</li>
            <li>解压后，把该目录加入系统环境变量 <code>Path</code></li>
            <li><b>重启本软件</b>后再次点击「一键安装到手机」</li>
          </ol>
        </div>
        <div class="foot">
          <button class="btn ghost" @click="openLink(PLATFORM_TOOLS_ZIP)">直接下载 Windows 版</button>
          <button class="btn" @click="openLink(PLATFORM_TOOLS_PAGE)">前往官方下载页</button>
          <button class="btn ghost" @click="closeAdbGuide">我知道了</button>
        </div>
      </div>
    </div>

    <!-- 一键发布弹窗：标签 / 标题 / 更新说明 → 创建 Release 并上传附件 -->
    <div v-if="publishOpen" class="mask" @click.self="closePublish">
      <div class="modal">
        <h3>🚀 发布 {{ publishTarget?.name }}</h3>

        <!-- 未配置拦截：先去设置 -->
        <template v-if="pubNeedConfig">
          <p class="desc">请先在设置中配置发布信息（Access Token 与默认仓库）。</p>
          <div class="foot">
            <RouterLink to="/settings" class="btn link" @click="closePublish">前往设置</RouterLink>
            <button class="btn ghost" @click="closePublish">取消</button>
          </div>
        </template>

        <!-- 发布成功 -->
        <template v-else-if="pubDoneUrl">
          <p class="desc ok">✅ 发布成功！</p>
          <div class="foot">
            <button class="btn" @click="openLink(pubDoneUrl)">点击前往查看</button>
            <button class="btn ghost" @click="closePublish">关闭</button>
          </div>
        </template>

        <!-- 发布表单 -->
        <template v-else>
          <div class="pf-field">
            <label class="pf-lb">标签版本</label>
            <input v-model="pubTag" class="pf-in" placeholder="v1.0.0" spellcheck="false" :disabled="pubBusy" />
          </div>
          <div class="pf-field">
            <label class="pf-lb">标题</label>
            <input v-model="pubTitle" class="pf-in" spellcheck="false" :disabled="pubBusy" />
          </div>
          <div class="pf-field">
            <label class="pf-lb">更新说明</label>
            <textarea v-model="pubNotes" class="pf-ta" rows="4" placeholder="本次更新内容（可选）" :disabled="pubBusy"></textarea>
          </div>
          <p v-if="pubErr" class="desc err">{{ pubErr }}</p>
          <div class="foot">
            <button class="btn ghost" :disabled="pubBusy" @click="closePublish">取消</button>
            <button class="btn" :disabled="pubBusy || !pubTag.trim()" @click="confirmPublish">
              {{ pubBusy ? "⏳ 发布中…" : "确认发布" }}
            </button>
          </div>
        </template>
      </div>
    </div>
  </div>
</template>

<style scoped>
.panel { flex: 1; display: flex; flex-direction: column; width: 100%; height: 100%; min-width: 0; }
/* 标题栏：左侧折叠 + 计数，右侧范围切换（当前/全部）+ 隐藏 */
.art-head {
  display: flex; align-items: center; gap: 6px;
  padding: 6px 8px; border-bottom: 1px solid var(--border-color); flex-shrink: 0;
}
.ah-title {
  display: flex; align-items: center; gap: 5px; min-width: 0;
  padding: 2px 4px; border: none; background: transparent;
  color: var(--text-main); font-family: inherit; font-size: 12px; font-weight: 600; cursor: pointer;
}
.ah-title:hover { color: var(--accent); }
.ah-caret { font-size: 10px; color: var(--text-muted); }
.ah-count {
  padding: 0 6px; border-radius: 999px; font-size: 10px; line-height: 15px;
  color: var(--text-muted); background: var(--bg-elevated); border: 1px solid var(--border-color);
}
.ah-tools { margin-left: auto; display: flex; gap: 4px; }
.ah-btn {
  padding: 2px 7px; border-radius: 6px; cursor: pointer;
  font-size: 10.5px; line-height: 15px;
  border: 1px solid var(--border-color); background: var(--bg-elevated); color: var(--text-muted);
}
.ah-btn:hover { border-color: var(--accent); color: var(--accent); }
.ah-btn.on { border-color: var(--accent); color: #fff; background: var(--accent); }
/* 隐藏态：左栏只留一条恢复入口 */
.art-restore {
  margin: 8px; padding: 7px 10px; border-radius: 8px; cursor: pointer;
  text-align: left; font-family: inherit; font-size: 12px;
  border: 1px dashed var(--border-color); background: transparent; color: var(--text-muted);
}
.art-restore:hover { border-color: var(--accent); color: var(--accent); }
.tool {
  font-size: 11px; padding: 3px 8px; border-radius: 4px; cursor: pointer;
  white-space: nowrap; flex-shrink: 0;
  border: 1px solid var(--border-color); background: var(--bg-elevated); color: var(--text-main);
}
.tool.primary { border-color: var(--accent); background: var(--accent); color: #fff; font-weight: 600; }
.tool:hover:not(:disabled) { border-color: var(--accent); color: #fff; }
.tool:disabled { opacity: 0.5; cursor: not-allowed; }
.artifacts { flex: 1; overflow: auto; padding: 8px; display: flex; flex-direction: column; gap: 5px; }
.art {
  display: flex; align-items: center; flex-wrap: wrap; gap: 3px 6px; padding: 5px 8px;
  border: 1px solid var(--border-color); border-radius: 6px; background: var(--bg-panel);
}
.art-name { flex: 1; font-weight: 600; font-size: 12.5px; color: var(--text-main); min-width: 0; word-break: break-all; }
/* 模式专属 Logo：20px 小图，置于名称左侧 */
.art-logo {
  width: 20px; height: 20px; flex-shrink: 0; border-radius: 4px;
  object-fit: contain; image-rendering: auto;
}
/* 左栏只有 232px：文件大小与时间独占一行，按钮靠左换行 */
.art-meta { width: 100%; font-size: 10.5px; color: var(--text-muted); white-space: nowrap; }
/* 运行 / 发布 / 打开目录：缩到原来一半，只留小图标，悬停高亮 */
.art-actions { display: flex; gap: 5px; width: 100%; }
.icon-btn {
  width: 22px; height: 22px; flex-shrink: 0;
  display: inline-flex; align-items: center; justify-content: center;
  padding: 0; border-radius: 6px; cursor: pointer;
  font-size: 11px; line-height: 1;
  border: 1px solid var(--border-color); background: var(--bg-elevated); color: var(--text-main);
  transition: transform 0.12s ease, border-color 0.12s ease, background 0.12s ease, color 0.12s ease;
}
.icon-btn:hover:not(:disabled) { transform: scale(1.12); border-color: var(--accent); color: var(--accent); background: var(--bg-panel); }
.icon-btn:disabled { opacity: 0.5; cursor: not-allowed; }
.icon-btn.run { color: #4ec9b0; border-color: rgba(78, 201, 176, 0.55); }
.icon-btn.run:hover:not(:disabled) { background: #4ec9b0; border-color: #4ec9b0; color: #fff; }
.icon-btn.pub { border-color: color-mix(in srgb, var(--accent) 55%, transparent); }
.icon-btn.pub:hover:not(:disabled) { background: var(--accent); border-color: var(--accent); color: #fff; }
.icon-btn.view { color: #79c0ff; border-color: rgba(121, 192, 255, 0.55); }
.icon-btn.view:hover:not(:disabled) { background: var(--accent); border-color: var(--accent); color: #fff; }
/* 图片产物悬停缩略图：固定定位浮在列表外，不撑开左栏 */
.art-thumb {
  position: fixed; z-index: 960; pointer-events: none;
  max-width: 240px; max-height: 180px; object-fit: contain;
  padding: 3px; border-radius: 8px;
  border: 1px solid var(--border-color);
  background: #0b0f16;
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.5);
}
.icon-btn.del { border-color: rgba(255, 92, 92, 0.45); }
.icon-btn.del:hover:not(:disabled) { background: #e5484d; border-color: #e5484d; color: #fff; }
.empty {
  flex: 1; display: flex; align-items: center; justify-content: center;
  color: var(--text-muted); font-size: 13px; padding: 20px;
}
/* ADB 引导弹窗：与其它弹窗同款遮罩 */
.mask {
  position: fixed; inset: 0; z-index: 900;
  background: rgba(0, 0, 0, 0.55);
  display: flex; align-items: center; justify-content: center;
}
.modal {
  width: 460px; max-width: calc(90vw / var(--ui-scale, 1));
  background: var(--bg-panel); border: 1px solid var(--border-color);
  border-radius: 12px; padding: 20px 24px;
  box-shadow: 0 12px 40px rgba(0, 0, 0, 0.45);
}
.modal h3 { margin: 0 0 10px; font-size: 16px; }
.modal .desc { color: var(--text-muted); font-size: 12.5px; line-height: 1.7; }
.modal .sec { margin: 14px 0 6px; font-size: 13px; font-weight: 600; color: var(--text-main); }
.modal ol { margin: 0; padding-left: 20px; color: var(--text-muted); font-size: 12.5px; line-height: 1.9; }
.modal code {
  background: var(--bg-elevated); border: 1px solid var(--border-color);
  border-radius: 4px; padding: 1px 6px; font-size: 11.5px;
}
.modal .foot { display: flex; justify-content: flex-end; gap: 8px; margin-top: 18px; flex-wrap: wrap; }
.modal .btn {
  padding: 7px 14px; border-radius: 8px; cursor: pointer; font-size: 12.5px;
  border: 1px solid var(--accent); background: var(--accent); color: #fff;
}
.modal .btn:hover { background: var(--accent-hover); }
.modal .btn.ghost { background: var(--bg-elevated); border-color: var(--border-color); color: var(--text-main); }
.modal .btn.ghost:hover { border-color: var(--accent); }
.modal .btn.link { text-decoration: none; display: inline-block; }
/* 发布弹窗表单 */
.pf-field { display: flex; flex-direction: column; gap: 4px; margin-top: 10px; }
.pf-lb { font-size: 12px; color: var(--text-muted); }
.pf-in, .pf-ta {
  font-size: 12.5px; color: var(--text-main); font-family: inherit;
  background: var(--bg-elevated); border: 1px solid var(--border-color);
  border-radius: 6px; padding: 7px 10px; outline: none; resize: vertical;
}
.pf-in:focus, .pf-ta:focus { border-color: var(--accent); }
.modal .desc.ok { color: var(--success); font-size: 14px; }
.modal .desc.err { color: #ff9c9c; }
</style>
