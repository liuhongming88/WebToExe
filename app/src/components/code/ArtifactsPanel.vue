<script setup lang="ts">
// 中间栏「构建产物」板块：扫描当前项目 dist/ 目录下的产物，
// 支持一键运行、打开目录、APK 一键安装到手机。显隐由左侧工具栏控制。
import { onMounted, ref, watch } from "vue";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { RouterLink } from "vue-router";
import { api, errMsg, type Artifact } from "../../api/invoke";
import { onAdbInstallLog, onPublishLog } from "../../api/events";
import { useBuildStore } from "../../stores/build";
import { useLogStore } from "../../stores/log";
import { useProjectStore } from "../../stores/project";
import { useWebchatStore } from "../../stores/webchat";

const build = useBuildStore();
const log = useLogStore();
const project = useProjectStore();
const webchat = useWebchatStore();

const artifacts = ref<Artifact[]>([]);
const installing = ref("");
/** ADB 环境引导弹窗：点「一键安装」但未检测到 adb 时弹出 */
const adbGuideOpen = ref(false);

const isApk = (a: Artifact) => a.name.toLowerCase().endsWith(".apk");

/** Platform-Tools 官方下载页（含 Win/Mac/Linux 直链） */
const PLATFORM_TOOLS_PAGE = "https://developer.android.com/tools/releases/platform-tools";
/** Windows 版直链 zip（约 15MB） */
const PLATFORM_TOOLS_ZIP = "https://dl.google.com/android/repository/platform-tools-latest-windows.zip";

async function refresh() {
  if (!project.root) {
    artifacts.value = [];
    return;
  }
  try {
    artifacts.value = await api.listArtifacts(project.root);
  } catch (e) {
    log.push("SYS", `读取构建产物失败：${errMsg(e)}`, "err");
  }
}

/** 运行产物：先最小化主窗口，把屏幕让给刚启动的程序 */
async function runArtifact(a: Artifact) {
  if (!project.root) return;
  try {
    await getCurrentWindow().minimize();
    await api.runArtifact(project.root, a.path);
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
  if (!project.root || installing.value) return;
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
    const r = await api.adbInstall(project.root, a.path);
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
watch(() => project.root, () => {
  artifacts.value = [];
  void refresh();
});

onMounted(() => {
  void refresh();
});
</script>

<template>
  <div class="panel">
    <div class="artifacts">
      <div v-for="a in artifacts" :key="a.path" class="art">
        <span class="art-icon">{{ isApk(a) ? "📱" : "📦" }}</span>
        <span class="art-name" :title="a.path">{{ a.name }}</span>
        <span class="art-meta">{{ fmtSize(a.bytes) }} · {{ fmtTime(a.modifiedMs) }}</span>
        <div class="art-actions">
          <button
            v-if="isApk(a)"
            class="tool primary"
            :disabled="Boolean(installing)"
            title="通过 ADB 把这个 APK 安装到已连接的手机"
            @click="installApk(a)"
          >
            {{ installing === a.path ? "⏳ 安装中…" : "📲 一键安装到手机" }}
          </button>
          <button v-else class="tool primary" title="直接运行这个产物" @click="runArtifact(a)">
            ▶ 运行
          </button>
          <button
            v-if="isPublishable(a)"
            class="tool"
            title="把这个产物发布到 Gitee / GitHub Release"
            @click="openPublish(a)"
          >
            🚀 发布
          </button>
          <button class="tool" title="在资源管理器中打开所在目录" @click="openArtifactDir(a)">
            📂 打开目录
          </button>
        </div>
      </div>
    </div>

    <!-- ADB 环境引导弹窗：未检测到 adb 时给出下载指引，不直接报错 -->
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
.tool {
  font-size: 11px; padding: 3px 8px; border-radius: 4px; cursor: pointer;
  white-space: nowrap; flex-shrink: 0;
  border: 1px solid var(--border-color); background: var(--bg-elevated); color: var(--text-main);
}
.tool.primary { border-color: var(--accent); background: var(--accent); color: #fff; font-weight: 600; }
.tool:hover:not(:disabled) { border-color: var(--accent); color: #fff; }
.tool:disabled { opacity: 0.5; cursor: not-allowed; }
.artifacts { flex: 1; overflow: auto; padding: 8px; display: flex; flex-direction: column; gap: 6px; }
.art {
  display: flex; align-items: center; flex-wrap: wrap; gap: 4px 8px; padding: 6px 10px;
  border: 1px solid var(--border-color); border-radius: 6px; background: var(--bg-panel);
}
.art-icon { font-size: 16px; }
.art-name { flex: 1; font-weight: 600; font-size: 12.5px; color: var(--text-main); min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* 左栏只有 232px：文件大小与时间独占一行，按钮靠左换行 */
.art-meta { width: 100%; font-size: 10.5px; color: var(--text-muted); white-space: nowrap; }
/* 三个按钮固定横向一行，不换行；超出时整体横向滚动（极端窄栏才会出现） */
.art-actions { display: flex; gap: 6px; width: 100%; overflow-x: auto; }
.art-actions .tool { font-size: 10.5px; padding: 2px 7px; flex-shrink: 0; }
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
  width: 460px; max-width: 90vw;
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
