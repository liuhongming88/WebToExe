<script setup lang="ts">
import { ref, watch } from "vue";
import { api, errMsg } from "../../api/invoke";
import { useBuildStore } from "../../stores/build";
import { useLogStore } from "../../stores/log";
import { useProjectStore } from "../../stores/project";

/**
 * Qt 环境引导弹窗：构建被 MISSING_QT_ENV 中断时自动弹出。
 * 提供 [前往下载] 官方链接 + [手动输入路径] 保存到 qt_env.json，
 * 保存成功后自动重新触发一次构建。
 */
const build = useBuildStore();
const project = useProjectStore();
const log = useLogStore();

const open = ref(false);
const qtPath = ref("");
const saving = ref(false);
const saveErr = ref("");

watch(
  () => build.done,
  (d) => {
    if (d && !d.ok && d.code === "MISSING_QT_ENV") {
      open.value = true;
      saveErr.value = "";
    }
  },
);

async function goDownload() {
  try {
    await api.openUrl("https://www.qt.io/download-open-source");
  } catch (e) {
    log.push("SYS", `打开下载页失败：${errMsg(e)}`, "err");
  }
}

/** 保存路径并立即重新构建（环境已配好，这次应该能直接编译过） */
async function saveAndRebuild() {
  if (saving.value) return;
  const path = qtPath.value.trim();
  if (!path) {
    saveErr.value = "请填入 Qt 的 MinGW 工具链路径，如 C:\\Qt\\6.5.0\\mingw_64";
    return;
  }
  saving.value = true;
  saveErr.value = "";
  try {
    const env = await api.saveQtEnv(path);
    log.push("SYS", `Qt 环境已配置：${env.qtRoot}`, "ok");
    open.value = false;
    if (project.root) {
      log.push("BUILD", "环境就绪，自动重新构建…");
      await build.start(project.root);
    }
  } catch (e) {
    saveErr.value = errMsg(e);
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <div v-if="open" class="qt-mask" @click="open = false">
    <div class="qt-modal" @click.stop>
      <div class="qm-title">🧩 检测到代码使用了 Qt 框架，但当前未配置环境</div>
      <div class="qm-desc">
        Qt 是 C++ 桌面 GUI 开发的主流框架，但环境体积较大（通常 1GB+），
        需要你先在本机安装 Qt 开源版（MinGW 工具链），平台就能自动完成编译和 DLL 打包。
      </div>
      <div class="qm-actions">
        <button class="btn" @click="goDownload">🌐 前往下载 Qt 开源版</button>
      </div>
      <div class="qm-field">
        <label class="qm-label">已安装？填入 Qt 的 MinGW 工具链路径：</label>
        <input
          v-model="qtPath"
          class="qm-input"
          placeholder="C:\Qt\6.5.0\mingw_64"
          spellcheck="false"
          @keyup.enter="saveAndRebuild"
        />
        <div v-if="saveErr" class="qm-err">{{ saveErr }}</div>
      </div>
      <div class="qm-footer">
        <button class="btn" :disabled="saving" @click="open = false">取消</button>
        <button class="btn primary" :disabled="saving" @click="saveAndRebuild">
          {{ saving ? "校验中…" : "保存并重新构建" }}
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.qt-mask {
  position: fixed; inset: 0; z-index: 120; display: flex; align-items: center; justify-content: center;
  background: rgba(0, 0, 0, 0.55);
}
.qt-modal {
  width: 460px; max-width: calc(92vw / var(--ui-scale, 1)); background: var(--bg-panel); border: 1px solid var(--border-color);
  border-radius: 10px; padding: 18px 20px; display: flex; flex-direction: column; gap: 12px;
}
.qm-title { font-size: var(--fs-15); font-weight: 600; color: var(--text-main); }
.qm-desc { font-size: var(--fs-13); color: var(--text-muted); line-height: 1.8; }
.qm-actions { display: flex; }
.qm-field { display: flex; flex-direction: column; gap: 6px; }
.qm-label { font-size: 12px; color: var(--text-muted); }
.qm-input {
  font-size: var(--fs-13); color: var(--text-main); background: var(--bg-base);
  border: 1px solid var(--border-color); border-radius: 6px; padding: 8px 10px;
  font-family: Consolas, monospace; outline: none;
}
.qm-input:focus { border-color: var(--accent); }
.qm-err { font-size: 12px; color: var(--c-alert); }
.qm-footer { display: flex; justify-content: flex-end; gap: 10px; }
.btn.primary { border-color: var(--accent); color: var(--accent); }
.btn.primary:hover:not(:disabled) { background: color-mix(in srgb, var(--accent) 14%, transparent); }
</style>
