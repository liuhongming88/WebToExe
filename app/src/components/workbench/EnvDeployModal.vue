<script setup lang="ts">
// 环境自治部署弹窗：构建检测到缺失依赖/大模型（后端 missing_env_detected 事件）时自动弹出。
// 展示：库名 / 预估大小 / 下载来源；提供「授权下载并部署」「强制降级」；
// 大模型（Whisper 等）额外提供「导入本地模型文件」。
// 本组件只做 UI 渲染与事件绑定，Rust 后端逻辑（install_missing_env / pick_model_file / 事件）由后端同事实现。
import { onMounted, onUnmounted, ref, computed, watch } from "vue";
import { api, errMsg } from "../../api/invoke";
import {
  onMissingEnvDetected,
  onEnvInstallProgress,
  type MissingEnvDetected,
  type EnvInstallProgress,
} from "../../api/events";
import { useLogStore } from "../../stores/log";
import { useRequirementStore } from "../../stores/requirement";
import { useWebchatStore } from "../../stores/webchat";

const log = useLogStore();
const requirement = useRequirementStore();
const webchat = useWebchatStore();

const open = ref(false);
/** 当前待部署的缺失项（来自 missing_env_detected 事件载荷） */
const current = ref<MissingEnvDetected | null>(null);

// ---- 安装（授权下载并部署）状态 ----
const installing = ref(false);
const installDone = ref(false);
const installErr = ref("");
const progress = ref<EnvInstallProgress | null>(null);

// ---- 本地模型导入状态 ----
const importingModel = ref(false);
const localModelPath = ref("");
const localModelErr = ref("");

/** 事件取消函数（onUnmounted 时清理） */
let unlistenEnv: (() => void) | null = null;
let unlistenProg: (() => void) | null = null;

/**
 * 发送前嗅探到缺库：需求分析已挂起，先弹卡片问「一键部署」还是「强制降级」。
 * 用户选择后由 answerDeploy 唤醒 analyze，绝不默认降级。
 */
watch(
  () => requirement.deployAsk,
  (ask) => {
    if (!ask) return;
    current.value = {
      libName: ask.libName,
      sizeMB: ask.sizeMB,
      kind: ask.id === "whisper" ? "model" : "lib",
      message: `检测到您的需求需要第三方库 ${ask.name}。您是要一键部署本地环境（之后用完整真实代码编译），还是强制降级生成占位演示版？`,
    };
    open.value = true;
    installing.value = false;
    installDone.value = false;
    installErr.value = "";
    progress.value = null;
    localModelPath.value = "";
    localModelErr.value = "";
    void webchat.setOverlay(true);
    log.push("ENV", `📦 检测到需求需要 ${ask.name}，等待选择：部署环境 / 强制降级`, "warn");
  },
);

onMounted(async () => {
  unlistenEnv = await onMissingEnvDetected((p) => {
    current.value = p;
    open.value = true;
    installing.value = false;
    installDone.value = false;
    installErr.value = "";
    progress.value = null;
    localModelPath.value = "";
    localModelErr.value = "";
    void webchat.setOverlay(true);
    log.push("ENV", `检测到缺失依赖：${p.libName}${p.sizeMB ? `（约 ${p.sizeMB}MB）` : ""}`, "warn");
  });
  unlistenProg = await onEnvInstallProgress((p) => {
    progress.value = p;
    if (p.failed) {
      installErr.value = p.message || "部署失败";
      installing.value = false;
    }
  });
});

onUnmounted(() => {
  unlistenEnv?.();
  unlistenProg?.();
});

function close() {
  // 发送前的询问不能静默消失：用户关窗 = 放弃部署，按「强制降级」放行任务
  if (requirement.deployAsk) {
    log.push("ENV", "⚠️ 已关闭部署询问，本轮按强制降级继续（可在设置里重新开启部署优先）", "warn");
    requirement.answerDeploy("degrade");
  }
  open.value = false;
  current.value = null;
  void webchat.setOverlay(false);
}

/** 换算百分比：优先用后端给的值，缺省时按已下载/总量推算 */
const percent = computed(() => {
  const p = progress.value;
  if (!p) return 0;
  if (typeof p.percent === "number" && p.percent >= 0) return Math.min(100, Math.round(p.percent));
  if (p.downloadedBytes && p.totalBytes) {
    return Math.min(100, Math.round((p.downloadedBytes / p.totalBytes) * 100));
  }
  return 0;
});

const sizeLabel = computed(() => {
  const s = current.value?.sizeMB;
  if (!s) return "大小未知";
  if (s >= 1024) return `约 ${(s / 1024).toFixed(1)} GB`;
  return `约 ${s} MB`;
});

const isModel = computed(() => current.value?.kind === "model");

/** 🚀 授权下载并部署：触发 install_missing_env，进度经 env://install-progress 回传 */
async function authorizeInstall() {
  const c = current.value;
  if (!c || installing.value || installDone.value) return;
  installing.value = true;
  installErr.value = "";
  progress.value = null;
  log.push("ENV", `🚀 已授权下载并部署：${c.libName}`, "info");
  try {
    const r = await api.installMissingEnv(c.libName);
    if (r.canceled) {
      log.push("ENV", `${c.libName} 部署已取消`, "warn");
    } else if (r.ok) {
      installDone.value = true;
      progress.value = { libName: c.libName, percent: 100, stage: "完成" };
      log.push("ENV", `✅ ${c.libName} 部署完成`, "ok");
      // 发送前的询问：唤醒挂起的 analyze，按「真实完整环境」重建能力清单，绝不降级
      if (requirement.deployAsk) {
        log.push("ENV", "✅ 环境已就绪，继续用完整真实代码编译（不降级）", "ok");
        requirement.answerDeploy("deploy");
      }
    } else {
      installErr.value = r.error || "部署失败";
      log.push("ENV", `${c.libName} 部署失败：${installErr.value}`, "err");
    }
  } catch (e) {
    installErr.value = errMsg(e);
    log.push("ENV", `${c.libName} 部署失败：${installErr.value}`, "err");
  } finally {
    installing.value = false;
  }
}

/** ⚠️ 强制降级：用户拒绝部署，本轮（或重试轮）才注入降级约束 */
function forceDegrade() {
  const c = current.value;
  log.push("ENV", `⚠️ 已强制降级：跳过 ${c?.libName ?? "该依赖"}，继续构建（可能影响功能）`, "warn");
  if (requirement.deployAsk) {
    // 发送前询问：放行 analyze，并标记本轮降级
    requirement.answerDeploy("degrade");
  } else {
    // 编译报错后的兜底询问：让下一轮 Prompt 带上「拒绝部署 + 演示模式」的降级约束
    requirement.markDegraded();
  }
  close();
}

/** 📁 导入本地模型文件：调起后端文件选择器（Whisper 等大模型） */
async function importLocalModel() {
  const c = current.value;
  if (!c || importingModel.value) return;
  importingModel.value = true;
  localModelErr.value = "";
  try {
    const r = await api.pickModelFile(c.libName);
    if (!r) return; // 用户取消
    if (r.ok && r.path) {
      localModelPath.value = r.path;
      log.push("ENV", `📁 已选择本地模型：${r.name || r.path}（${(r.bytes / 1048576).toFixed(1)} MB）`, "ok");
    } else {
      localModelErr.value = r.error || "模型文件处理失败";
      log.push("ENV", `本地模型导入失败：${localModelErr.value}`, "err");
    }
  } catch (e) {
    localModelErr.value = errMsg(e);
    log.push("ENV", `本地模型导入失败：${localModelErr.value}`, "err");
  } finally {
    importingModel.value = false;
  }
}
</script>

<template>
  <div v-if="open && current" class="env-mask" @click.self="close">
    <div class="env-modal">
      <!-- 标题 + 关闭 -->
      <div class="em-head">
        <div class="em-title">🧩 环境自治部署</div>
        <button class="em-x" :disabled="installing" @click="close" aria-label="关闭">×</button>
      </div>

      <!-- 缺失项信息 -->
      <div class="em-lib">
        <div class="em-lib-name">{{ current.libName }}</div>
        <div class="em-lib-meta">
          <span class="chip">{{ sizeLabel }}</span>
          <span v-if="current.source" class="chip chip-src" :title="current.source">
            {{ current.source }}
          </span>
        </div>
        <a
          v-if="current.sourceUrl"
          class="em-link"
          :href="current.sourceUrl"
          target="_blank"
          rel="noreferrer"
        >↗ 打开下载来源</a>
        <div v-if="current.message" class="em-desc">{{ current.message }}</div>
      </div>

      <!-- 安装进度 -->
      <div v-if="installing || progress" class="em-progress">
        <div class="ep-label">
          <span>{{ progress?.stage || "下载中…" }}</span>
          <span v-if="!installErr" class="ep-pct">{{ percent }}%</span>
        </div>
        <div class="ep-track"><div class="ep-fill" :style="{ width: percent + '%' }"></div></div>
        <div v-if="progress?.message" class="ep-msg">{{ progress.message }}</div>
      </div>

      <!-- 成功 / 失败提示 -->
      <div v-if="installDone" class="em-done">✅ {{ current.libName }} 已部署完成，可重新构建。</div>
      <div v-if="installErr" class="em-err">❌ {{ installErr }}</div>

      <!-- 本地模型导入（仅大模型） -->
      <div v-if="isModel" class="em-model">
        <div class="em-model-row">
          <button class="btn" :disabled="installing || importingModel" @click="importLocalModel">
            {{ importingModel ? "选择中…" : "📁 导入本地模型文件" }}
          </button>
          <span v-if="localModelPath" class="em-model-path" :title="localModelPath">
            {{ localModelPath }}
          </span>
        </div>
        <div v-if="localModelErr" class="em-err">{{ localModelErr }}</div>
      </div>

      <!-- 底部按钮 -->
      <div class="em-footer">
        <button class="btn" :disabled="installing" @click="forceDegrade">⚠️ 强制降级</button>
        <button
          v-if="!installDone"
          class="btn primary"
          :disabled="installing || importingModel"
          @click="authorizeInstall"
        >
          {{ installing ? "部署中…" : "🚀 授权下载并部署" }}
        </button>
        <button v-else class="btn primary" @click="close">完成</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.env-mask {
  position: fixed; inset: 0; z-index: 920;
  background: rgba(0, 0, 0, 0.55);
  display: flex; align-items: center; justify-content: center;
}
.env-modal {
  width: 480px; max-width: calc(92vw / var(--ui-scale, 1)); max-height: calc(86vh / var(--ui-scale, 1)); overflow-y: auto;
  background: var(--bg-panel); border: 1px solid var(--border-color);
  border-radius: 12px; padding: 18px 22px;
  box-shadow: 0 12px 40px rgba(0, 0, 0, 0.45);
  display: flex; flex-direction: column; gap: 14px;
}
.em-head { display: flex; align-items: center; justify-content: space-between; }
.em-title { font-size: 15px; font-weight: 600; color: var(--text-main); }
.em-x {
  border: none; background: transparent; cursor: pointer;
  font-size: 20px; line-height: 1; color: var(--text-muted); padding: 0 4px;
}
.em-x:hover:not(:disabled) { color: var(--text-main); }
.em-x:disabled { opacity: 0.4; cursor: not-allowed; }

.em-lib { display: flex; flex-direction: column; gap: 8px; }
.em-lib-name { font-size: 17px; font-weight: 700; color: var(--accent); font-family: Consolas, monospace; }
.em-lib-meta { display: flex; gap: 8px; flex-wrap: wrap; }
.chip {
  font-size: var(--fs-12); color: var(--text-muted);
  background: var(--bg-elevated); border: 1px solid var(--border-color);
  border-radius: 20px; padding: 2px 10px;
}
.chip-src { max-width: 240px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.em-link { font-size: 12px; color: var(--accent); text-decoration: none; align-self: flex-start; }
.em-link:hover { text-decoration: underline; }
.em-desc { font-size: var(--fs-13); color: var(--text-muted); line-height: 1.7; }

.em-progress { display: flex; flex-direction: column; gap: 6px; }
.ep-label { display: flex; justify-content: space-between; font-size: 12px; color: var(--text-muted); }
.ep-pct { color: var(--accent); font-weight: 600; }
.ep-track {
  height: 8px; border-radius: 6px; overflow: hidden;
  background: var(--bg-base); border: 1px solid var(--border-color);
}
.ep-fill {
  height: 100%; border-radius: 6px;
  background: linear-gradient(90deg, var(--accent), var(--accent-hover));
  transition: width 0.25s ease;
}
.ep-msg { font-size: var(--fs-12); color: var(--text-muted); }

.em-done { font-size: var(--fs-13); color: var(--success); }
.em-err { font-size: var(--fs-13); color: var(--c-alert); }

.em-model { display: flex; flex-direction: column; gap: 6px; }
.em-model-row { display: flex; align-items: center; gap: 10px; }
.em-model-path {
  font-size: var(--fs-12); color: var(--text-muted); font-family: Consolas, monospace;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 260px;
}

.em-footer { display: flex; justify-content: space-between; gap: 10px; margin-top: 4px; }
.btn {
  padding: 7px 16px; border-radius: 8px; cursor: pointer;
  border: 1px solid var(--border-color); background: transparent;
  color: var(--text-main); font-size: var(--fs-13);
}
.btn:hover:not(:disabled) { border-color: var(--accent); }
.btn:disabled { opacity: 0.45; cursor: not-allowed; }
.btn.primary { border-color: var(--accent); background: var(--accent); color: #fff; }
.btn.primary:hover:not(:disabled) { background: var(--accent-hover); }
</style>
