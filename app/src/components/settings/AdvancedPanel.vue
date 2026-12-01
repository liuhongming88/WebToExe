<script setup lang="ts">
import { onMounted, ref } from "vue";
import { useRoute } from "vue-router";
import { api, errMsg } from "../../api/invoke";
import { onPackageLog, type PackageLog } from "../../api/events";
import { useBootstrapStore } from "../../stores/bootstrap";
import { useLayoutStore } from "../../stores/layout";
import { useLogStore } from "../../stores/log";
import { useRunStateStore } from "../../stores/runState";
import { useOrchestratorStore } from "../../stores/orchestrator";
import EvolvePanel from "./EvolvePanel.vue";
import SysDiagPanel from "./SysDiagPanel.vue";

const route = useRoute();
const layout = useLayoutStore();
const log = useLogStore();

// ---------- V9.0 断点续跑：未完成任务（检查点）列表 ----------
const runState = useRunStateStore();
const orchestrator = useOrchestratorStore();
const resumingId = ref("");
const resumeMsg = ref("");

onMounted(() => {
  void runState.refresh().catch(() => {
    /* 无后端（浏览器预览）时列表为空，不打扰 */
  });
});

function fmtTime(ts: number): string {
  if (!ts) return "";
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 从检查点恢复并继续派发（真实走 orchestrator.resumeTask，不新建任务）。 */
async function resumeCheckpoint(taskId: string) {
  if (resumingId.value) return;
  resumingId.value = taskId;
  resumeMsg.value = "";
  try {
    const ok = await orchestrator.resumeTask(taskId);
    resumeMsg.value = ok ? `已从检查点继续：${taskId}` : `恢复未成功：${taskId}（详见执行日志）`;
    log.push(
      "ORCHESTRATOR",
      ok ? `断点续跑已启动：${taskId}` : `断点续跑失败：${taskId}`,
      ok ? "ok" : "err",
    );
  } catch (e) {
    resumeMsg.value = `恢复失败：${errMsg(e)}`;
  } finally {
    resumingId.value = "";
    await runState.refresh().catch(() => {});
  }
}

async function removeCheckpoint(taskId: string) {
  if (!window.confirm(`删除检查点 ${taskId}？删除后无法再断点续跑。`)) return;
  try {
    await runState.remove(taskId);
    log.push("SYS", `已删除检查点：${taskId}`, "info");
  } catch (e) {
    resumeMsg.value = `删除失败：${errMsg(e)}`;
  }
}

// ---------- 开发者自举模式：开关 + 绑定源码根 ----------
const bootstrap = useBootstrapStore();
const bootMsg = ref("");
const bootMsgErr = ref(false);
const bootSaving = ref(false);

/** 切换开发者自举模式开关并落盘 */
async function toggleBootstrap(ev: Event) {
  const enabled = (ev.target as HTMLInputElement).checked;
  bootSaving.value = true;
  bootMsg.value = "";
  try {
    await bootstrap.saveConfig({ ...bootstrap.config, enabled });
    bootMsg.value = enabled ? "已开启开发者自举模式" : "已关闭开发者自举模式";
    bootMsgErr.value = false;
  } catch (e) {
    bootMsg.value = errMsg(e);
    bootMsgErr.value = true;
    // 回滚开关视觉状态
    (ev.target as HTMLInputElement).checked = bootstrap.config.enabled;
  } finally {
    bootSaving.value = false;
  }
}

/** 绑定当前源码目录（弹目录选择器） */
async function bindBootstrapSource() {
  bootSaving.value = true;
  bootMsg.value = "";
  try {
    const picked = await bootstrap.bindSourceDir();
    if (picked) {
      bootMsg.value = `已绑定源码目录：${picked}`;
      bootMsgErr.value = false;
    }
  } catch (e) {
    bootMsg.value = errMsg(e);
    bootMsgErr.value = true;
  } finally {
    bootSaving.value = false;
  }
}

// ---------- 核心开发者工具：自举打包 ----------
const pkgRunning = ref(false);
const pkgModalOpen = ref(false);
const pkgLines = ref<string[]>([]);
const pkgStatus = ref<"" | "ok" | "err">("");
const pkgStatusText = ref("");
/** 最近一次自举打包产出的安装包路径（一键覆盖更新用） */
const lastInstaller = ref("");
const updApplying = ref(false);
const updMsg = ref("");
let pkgUnlisten: (() => void) | null = null;

/**
 * 自举：用当前源码重新打出安装包。
 * 在设置页 → 弹窗实时日志；在中栏 → 打开日志 Tab 并逐行写入。
 */
async function startPackageSelf() {
  if (pkgRunning.value) return;
  const onSettings = route.path === "/settings";
  pkgRunning.value = true;
  pkgLines.value = [];
  pkgStatus.value = "";
  pkgStatusText.value = "";
  if (onSettings) {
    pkgModalOpen.value = true;
  } else {
    layout.showLog = true;
    log.push("BUILD", "开始自举打包…", "info");
  }

  pkgUnlisten?.();
  try {
    pkgUnlisten = await onPackageLog((p: PackageLog) => {
      pkgLines.value.push(`[${p.stream}] ${p.line}`);
      if (pkgLines.value.length > 800) pkgLines.value.splice(0, pkgLines.value.length - 800);
      if (!onSettings) log.push("BUILD", p.line, p.stream === "stderr" ? "err" : "info");
    });
  } catch {
    // 事件订阅失败不阻断打包，最终结果仍会显示
  }

  try {
    const r = await api.packageSelf();
    if (r.ok && r.installer) lastInstaller.value = r.installer;
    pkgStatus.value = r.ok ? "ok" : "err";
    pkgStatusText.value = r.ok
      ? `✅ 打包完成${r.installer ? `：${r.installer}` : ""}`
      : `❌ 打包失败\n${r.tail}`;
    log.push(
      "BUILD",
      `自举打包${r.ok ? "完成" : "失败"}${r.installer ? `：${r.installer}` : ""}`,
      r.ok ? "ok" : "err",
    );
  } catch (e) {
    pkgStatus.value = "err";
    pkgStatusText.value = `打包失败：${errMsg(e)}`;
    log.push("BUILD", `自举打包失败：${errMsg(e)}`, "err");
  } finally {
    pkgRunning.value = false;
    pkgUnlisten?.();
    pkgUnlisten = null;
  }
}

function closePkgModal() {
  if (!pkgRunning.value) pkgModalOpen.value = false;
}

/**
 * 一键重启并应用更新：写临时 bat → 静默覆盖安装新包 → 拉起启动；
 * 后端在启动脚本后立即 app.exit(0)，所以正常情况下调用后进程会自行退出。
 */
async function applyBootstrapUpdate() {
  if (updApplying.value) return;
  const setup = lastInstaller.value || bootstrap.lastInstaller;
  if (!setup) {
    updMsg.value = "请先完成一次自举打包";
    log.push("BUILD", "一键更新失败：请先完成一次自举打包", "err");
    return;
  }
  updApplying.value = true;
  updMsg.value = "正在重启并覆盖安装，请稍候...";
  log.push("BUILD", `准备覆盖安装：${setup}`, "info");
  try {
    await api.applyBootstrapUpdate(setup);
    // 正常路径：后端已 app.exit(0)，进程直接退出，无需进一步处理
  } catch (e) {
    updApplying.value = false;
    updMsg.value = `更新失败：${errMsg(e)}`;
    log.push("BUILD", `一键更新失败：${errMsg(e)}`, "err");
  }
}
</script>

<template>
  <div class="settings-panel-group">
    <div class="cat-title"><span>极客调试</span></div>

    <details class="panel">
      <summary class="panel-head">
        <span class="caret">▸</span>
        核心开发者工具
      </summary>
      <p class="note">
        用当前源码重新打包平台自身（执行 <code>npx tauri build</code>），产物在
        <code>src-tauri/target/release/bundle/</code>。耗时较长，期间请勿重复点击。
      </p>
      <div class="dev-actions">
        <button class="btn primary" :disabled="pkgRunning" @click="startPackageSelf">
          {{ pkgRunning ? "打包中…" : "打包当前项目 (自举)" }}
        </button>
        <button
          class="btn boot-update"
          :disabled="pkgRunning || updApplying"
          @click="applyBootstrapUpdate"
        >
          {{ updApplying ? "正在重启并覆盖安装…" : "一键重启并应用更新" }}
        </button>
      </div>
      <span v-if="updMsg" class="msg dev-msg" :class="{ err: updMsg.startsWith('更新失败') }">
        {{ updMsg }}
      </span>
    </details>

    <details class="panel">
      <summary class="panel-head">
        <span class="caret">▸</span>
        开发者自举模式
      </summary>
      <p class="note">
        开启后，左侧执行日志区会出现 <code>捕获报错并修复</code> 按钮：一键把最近报错日志
        交给副大脑分析，自动生成修复补丁、备份原文件为 <code>.bak</code> 并重新编译；编译失败自动回滚。
        需先绑定平台自身源码目录（通常指向 <code>.../WebUI编译器/app</code>）。
      </p>
      <div class="pub-form">
        <div class="pf-row">
          <label class="pf-label">自举模式</label>
          <label class="boot-switch">
            <input
              type="checkbox"
              :checked="bootstrap.config.enabled"
              :disabled="bootSaving"
              @change="toggleBootstrap"
            />
            <span>{{ bootstrap.config.enabled ? "已开启" : "已关闭" }}</span>
          </label>
        </div>
        <div class="pf-row">
          <label class="pf-label">源码目录</label>
          <div class="boot-source">
            <code class="boot-path">{{ bootstrap.config.sourceRoot || "（未绑定）" }}</code>
            <button class="btn" :disabled="bootSaving" @click="bindBootstrapSource">
              绑定当前源码目录
            </button>
          </div>
        </div>
        <div class="pf-foot">
          <span v-if="bootMsg" class="msg" :class="{ err: bootMsgErr }">{{ bootMsg }}</span>
        </div>
      </div>
    </details>

    <!-- V9.0 断点续跑：未完成任务检查点（恢复 / 删除） -->
    <details open class="panel">
      <summary class="panel-head">
        <span class="caret">▸</span>
        ♻️ 未完成任务（断点续跑）
      </summary>
      <p class="note">
        长任务按步骤自动保存全状态快照；程序崩溃 / 主动暂停后可在这里从断点继续，不必从头再来。
        删除检查点后该任务不可再恢复。
      </p>
      <p v-if="resumeMsg" class="msg" :class="{ err: resumeMsg.includes('失败') || resumeMsg.includes('未成功') }">
        {{ resumeMsg }}
      </p>
      <p v-if="!runState.summaries.length" class="note">暂无保存的检查点。</p>
      <div v-else class="ck-list">
        <div v-for="cp in runState.summaries" :key="cp.taskId" class="ck-row">
          <div class="ck-main">
            <div class="ck-title">
              <span class="ck-badge" :class="cp.isPaused ? 'paused' : 'live'">
                {{ cp.isPaused ? "已暂停" : "进行中" }}
              </span>
              {{ cp.requirement || "（无需求描述）" }}
            </div>
            <div class="ck-meta">
              {{ cp.taskId }} · {{ fmtTime(cp.updatedAt) }} · {{ cp.domainTag || "通用" }}
              · 步骤 {{ cp.steps }} · 目标 v{{ cp.goalVersions }}
              <template v-if="cp.lastChangeNote"> · {{ cp.lastChangeNote }}</template>
            </div>
          </div>
          <div class="ck-acts">
            <button class="btn primary" :disabled="!!resumingId" @click="resumeCheckpoint(cp.taskId)">
              {{ resumingId === cp.taskId ? "恢复中…" : "继续" }}
            </button>
            <button class="btn" :disabled="!!resumingId" @click="removeCheckpoint(cp.taskId)">
              删除
            </button>
          </div>
        </div>
      </div>
    </details>

    <SysDiagPanel />

    <EvolvePanel />

    <!-- 自举打包实时日志 -->
    <div v-if="pkgModalOpen" class="pkg-mask" @click="closePkgModal">
      <div class="pkg-modal" @click.stop>
        <div class="pkg-title">
          打包当前项目（自举）
          <span v-if="pkgRunning" class="pkg-spin">运行中…</span>
        </div>
        <div class="pkg-sub">正在调用 npx tauri build，日志实时刷新；完成后可关闭本窗口。</div>
        <pre class="pkg-log">{{ pkgLines.length ? pkgLines.join("\n") : "等待打包输出…" }}</pre>
        <div v-if="pkgStatusText" class="pkg-result" :class="pkgStatus">{{ pkgStatusText }}</div>
        <div class="pkg-actions">
          <button class="btn" :disabled="pkgRunning" @click="closePkgModal">
            {{ pkgRunning ? "打包中，请稍候" : "关闭" }}
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* V9.0 断点续跑检查点列表 */
.ck-list { display: flex; flex-direction: column; gap: 8px; margin-top: 10px; }
.ck-row {
  display: flex; align-items: center; justify-content: space-between; gap: 12px;
  padding: 9px 11px; border-radius: 9px;
  border: 1px solid var(--border-color, rgba(148, 163, 184, 0.2));
  background: rgba(148, 163, 184, 0.04);
}
.ck-main { flex: 1; min-width: 0; }
.ck-title {
  display: flex; align-items: center; gap: 7px;
  font-size: var(--fs-13); color: var(--text-main, #e2e8f0);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.ck-badge { flex-shrink: 0; font-size: var(--fs-12); padding: 1px 7px; border-radius: 999px; }
.ck-badge.paused { background: rgba(245, 158, 11, 0.16); color: #f59e0b; }
.ck-badge.live { background: rgba(64, 200, 124, 0.16); color: #40c87c; }
.ck-meta {
  margin-top: 3px; font-size: var(--fs-12); color: var(--text-muted, var(--t2));
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.ck-acts { display: flex; gap: 6px; flex-shrink: 0; }
</style>
