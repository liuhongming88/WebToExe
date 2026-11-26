<script setup lang="ts">
import { ref, watch } from "vue";
import { api, errMsg } from "../../api/invoke";
import { useBuildStore } from "../../stores/build";
import { useLogStore } from "../../stores/log";
import { useProjectStore } from "../../stores/project";

/**
 * 扩展环境引导弹窗：构建被 MISSING_EXT_ENV 中断时自动弹出。
 * 按 error 文案识别 OpenCV / FFmpeg，提供官网链接 + 路径输入，保存后自动重新构建。
 */
const build = useBuildStore();
const project = useProjectStore();
const log = useLogStore();

const open = ref(false);
const lib = ref<"opencv" | "ffmpeg" | null>(null);
const envPath = ref("");
const saving = ref(false);
const saveErr = ref("");
const correctedTip = ref("");

const LIB_META: Record<string, { name: string; url: string; urlLabel: string; placeholder: string }> = {
  opencv: {
    name: "OpenCV",
    url: "https://opencv.org/releases/",
    urlLabel: "前往 OpenCV 官网下载（选 MinGW 版）",
    placeholder: "C:\\opencv\\build",
  },
  ffmpeg: {
    name: "FFmpeg",
    url: "https://github.com/BtbN/FFmpeg-Builds/releases",
    urlLabel: "前往 BtbN 下载 FFmpeg shared 构建",
    placeholder: "C:\\ffmpeg",
  },
};

watch(
  () => build.done,
  (d) => {
    if (!d || d.ok || d.code !== "MISSING_EXT_ENV") return;
    const text = `${d.error ?? ""}`.toLowerCase();
    if (text.includes("opencv")) {
      lib.value = "opencv";
    } else if (text.includes("ffmpeg")) {
      lib.value = "ffmpeg";
    } else {
      lib.value = null;
    }
    if (lib.value) {
      open.value = true;
      saveErr.value = "";
      correctedTip.value = "";
    }
  },
);

const meta = () => (lib.value ? LIB_META[lib.value] : null);

async function goDownload() {
  const m = meta();
  if (!m) return;
  try {
    await api.openUrl(m.url);
  } catch (e) {
    log.push("SYS", `打开下载页失败：${errMsg(e)}`, "err");
  }
}

async function saveAndRebuild() {
  if (!lib.value || saving.value) return;
  const path = envPath.value.trim();
  if (!path) {
    saveErr.value = `请填入 ${meta()?.name} 的安装路径`;
    return;
  }
  saving.value = true;
  saveErr.value = "";
  correctedTip.value = "";
  try {
    const r = await api.saveExtEnv(lib.value, path);
    if (r.corrected) {
      correctedTip.value = `已自动修正路径：实际生效目录为 ${r.root}`;
    }
    log.push("SYS", `${meta()?.name} 环境已配置：${r.root}`, "ok");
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
  <div v-if="open && meta()" class="env-mask" @click="open = false">
    <div class="env-modal" @click.stop>
      <div class="em-title">🧩 检测到代码使用了 {{ meta()?.name }}，但当前未配置环境</div>
      <div class="em-desc">
        {{ meta()?.name }} 需要下载 MinGW 预编译包并配置本地路径，平台才能自动编译。
      </div>
      <div class="em-actions">
        <button class="btn" @click="goDownload">{{ meta()?.urlLabel }}</button>
      </div>
      <div class="em-field">
        <label class="em-label">已安装？填入 {{ meta()?.name }} 的安装路径：</label>
        <input
          v-model="envPath"
          class="em-input"
          :placeholder="meta()?.placeholder"
          spellcheck="false"
          @keyup.enter="saveAndRebuild"
        />
        <div v-if="saveErr" class="em-err">{{ saveErr }}</div>
        <div v-if="correctedTip" class="em-tip">{{ correctedTip }}</div>
      </div>
      <div class="em-footer">
        <button class="btn" :disabled="saving" @click="open = false">取消</button>
        <button class="btn primary" :disabled="saving" @click="saveAndRebuild">
          {{ saving ? "校验中…" : "保存并重新构建" }}
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.env-mask {
  position: fixed; inset: 0; z-index: 120; display: flex; align-items: center; justify-content: center;
  background: rgba(0, 0, 0, 0.55);
}
.env-modal {
  width: 460px; max-width: calc(92vw / var(--ui-scale, 1)); background: var(--bg-panel); border: 1px solid var(--border-color);
  border-radius: 10px; padding: 18px 20px; display: flex; flex-direction: column; gap: 12px;
}
.em-title { font-size: var(--fs-15); font-weight: 600; color: var(--text-main); }
.em-desc { font-size: var(--fs-13); color: var(--text-muted); line-height: 1.8; }
.em-actions { display: flex; }
.em-field { display: flex; flex-direction: column; gap: 6px; }
.em-label { font-size: 12px; color: var(--text-muted); }
.em-input {
  font-size: var(--fs-13); color: var(--text-main); background: var(--bg-base);
  border: 1px solid var(--border-color); border-radius: 6px; padding: 8px 10px;
  font-family: Consolas, monospace; outline: none;
}
.em-input:focus { border-color: var(--accent); }
.em-err { font-size: 12px; color: var(--c-alert); }
.em-tip { font-size: 12px; color: var(--success); }
.em-footer { display: flex; justify-content: flex-end; gap: 10px; }
.btn.primary { border-color: var(--accent); color: var(--accent); }
.btn.primary:hover:not(:disabled) { background: color-mix(in srgb, var(--accent) 14%, transparent); }
</style>
