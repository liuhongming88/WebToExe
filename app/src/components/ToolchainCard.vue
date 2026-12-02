<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { api, errMsg } from "../api/invoke";
import { useToolchainStore } from "../stores/toolchain";

const store = useToolchainStore();
const uninstallMsg = ref("");
/** 复制下载链接的反馈 */
const copyMsg = ref("");
/** toolchains 目录实际占用（字节）：卸载提示弹窗要展示释放空间 */
const toolchainBytes = ref(0);

/** 复制下载源 URL 到剪贴板（供手动直连下载） */
async function copyUrl(url: string) {
  try {
    await navigator.clipboard.writeText(url);
    copyMsg.value = "已复制下载链接";
  } catch {
    copyMsg.value = "复制失败，请长按手动复制";
  }
  setTimeout(() => (copyMsg.value = ""), 2000);
}

/** 系统已装 MinGW 时 version 形如 "system (g++.exe ...)" */
const isSystem = computed(() => (store.info.version ?? "").startsWith("system"));
const versionLabel = computed(() => {
  const v = store.info.version;
  if (!v) return "MinGW-w64 C++17";
  return isSystem.value ? `系统 MinGW（${v.replace(/^system\s*\(?\s*/, "").replace(/\)$/, "")}）` : `MinGW-w64 C++17 v${v}`;
});

function sizeText(bytes: number): string {
  if (!bytes) return "未知大小";
  return bytes >= 1048576
    ? `${(bytes / 1048576).toFixed(1)} MB`
    : `${(bytes / 1024).toFixed(0)} KB`;
}

onMounted(async () => {
  try {
    const u = await api.getStorageUsage();
    toolchainBytes.value = u.toolchainBytes ?? 0;
  } catch {
    // 拿不到占用就不展示数字，不影响卸载流程
  }
  // 拉取下载源列表（展示下载链接）
  void store.loadDownloads();
});

/** 卸载：容量感知的二次确认，明确告诉用户释放多少空间 + 下次要重新下载 */
async function uninstall() {
  const freed = sizeText(toolchainBytes.value);
  const ok = window.confirm(
    `确认卸载 MinGW-w64 工具链？\n\n` +
      `· 卸载后将释放约 ${freed} 空间\n` +
      `· 下次编译 C++ 代码时需要重新下载安装（约 45MB）\n` +
      `\n确定要卸载吗？`,
  );
  if (!ok) return;
  const ok2 = window.confirm(
    `⚠️ 再次确认：卸载后将无法本地编译 C++ 代码，直到重新安装工具链。\n\n真的要卸载吗？`,
  );
  if (!ok2) return;
  uninstallMsg.value = "";
  try {
    await store.uninstall();
  } catch (e) {
    uninstallMsg.value = errMsg(e);
  }
}

const stageText: Record<string, string> = {
  downloading: "下载中",
  verifying: "校验 SHA-256",
  extracting: "解压中",
  validating: "校验文件",
  moving: "挂载中",
};
</script>

<template>
  <div class="card">
    <div class="head">
      <span class="name">{{ versionLabel }}</span>
      <span class="state" :class="store.info.state">{{ store.info.state }}</span>
    </div>

    <div v-if="store.info.state === 'missing'" class="hint">
      首次编译需要下载 MinGW-w64 工具链（约 45MB），下载后自动挂载，仅需一次。
    </div>

    <div
      v-if="(store.info.state === 'missing' || store.info.state === 'error') && store.downloads?.urls?.length"
      class="links"
    >
      <div class="links-title">下载源（可复制直连，或点下方一键安装）：</div>
      <div v-for="(u, i) in store.downloads.urls" :key="i" class="link-row">
        <span class="link-label">{{ u.label }}</span>
        <span class="link-url" :title="u.url">{{ u.url }}</span>
        <button class="btn copy" @click="copyUrl(u.url)">复制</button>
      </div>
      <span v-if="copyMsg" class="hint ok">{{ copyMsg }}</span>
    </div>
    <div v-if="store.info.state === 'ready'" class="hint">
      {{ isSystem ? '使用系统已装：' : '已安装：' }}{{ store.info.installPath }}
    </div>
    <div v-if="store.info.state === 'error'" class="hint err">
      {{ store.info.error }}
    </div>

    <div v-if="store.installing" class="install">
      <div class="stage">
        {{ store.info.stage ? stageText[store.info.stage] ?? store.info.stage : "准备中" }}
        <span v-if="store.info.message"> - {{ store.info.message }}</span>
      </div>
      <div class="bar">
        <div class="fill" :style="{ width: (store.info.percent ?? 0) + '%' }" />
      </div>
      <button class="btn danger" @click="store.cancel()">取消安装</button>
    </div>

    <template v-else-if="store.info.state === 'ready'">
      <div v-if="!isSystem" class="ready-actions">
        <button class="btn uninstall" :disabled="store.uninstalling" @click="uninstall">
          {{ store.uninstalling ? "卸载中…" : "卸载工具链" }}
        </button>
        <span v-if="toolchainBytes > 0" class="hint danger-hint">
          卸载后将释放约 {{ sizeText(toolchainBytes) }}，下次编译需重新下载
        </span>
      </div>
      <div v-else class="ready-actions">
        <span class="hint">已识别到你系统里装的 MinGW，直接复用，无需下载。</span>
      </div>
      <span v-if="uninstallMsg" class="hint err">{{ uninstallMsg }}</span>
    </template>

    <button
      v-else-if="store.info.state === 'missing' || store.info.state === 'error'"
      class="btn primary"
      @click="store.install()"
    >
      下载并安装
    </button>
  </div>
</template>

<style scoped>
.card { background: var(--bg-panel); border: 1px solid var(--border-color); border-radius: 10px; padding: 16px; }
.head { display: flex; align-items: center; justify-content: space-between; }
.name { font-size: 14px; font-weight: 600; }
.state { font-size: var(--fs-12); padding: 3px 9px; border-radius: 20px; text-transform: uppercase; }
.state.ready { background: #14301f; color: #67d19a; }
.state.missing { background: #332a12; color: #e8b34b; }
.state.error { background: #331515; color: #f06a6a; }
.state.installing { background: #15233a; color: var(--accent); }
.hint { margin-top: 10px; font-size: 12px; color: var(--t2); }
.hint.err { color: #f06a6a; }
.hint.ok { color: #67d19a; }
.danger-hint { color: #f06a6a; }
.links { margin-top: 12px; display: flex; flex-direction: column; gap: 6px; }
.links-title { font-size: 12px; color: var(--t2); }
.link-row { display: flex; align-items: center; gap: 8px; }
.link-label { font-size: 12px; color: #b9c2d8; flex-shrink: 0; min-width: 118px; }
.link-url { font-size: 11px; color: #5b8dd9; word-break: break-all; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; }
.btn.copy { padding: 4px 10px; font-size: 12px; flex-shrink: 0; }
.install { margin-top: 12px; }
.stage { font-size: 12px; color: #b9c2d8; margin-bottom: 6px; }
.bar { height: 8px; background: var(--bg-base); border-radius: 4px; overflow: hidden; margin-bottom: 10px; }
.fill { height: 100%; background: #2f6fed; transition: width 0.2s; }
.btn { padding: 8px 16px; border-radius: 7px; border: 1px solid var(--border-color); background: var(--bg-elevated); color: var(--text-main); cursor: pointer; font-size: 13px; }
.btn.primary { background: #2f6fed; border-color: #2f6fed; }
.btn.danger { background: #7a2430; border-color: #7a2430; font-size: 13px; }
.btn.uninstall {
  background: #4a1a22; border-color: #922834; color: #ff9aa2; font-size: 13px; padding: 7px 16px;
}
.btn.uninstall:hover:not(:disabled) { background: #7a2430; border-color: #c43343; color: #ffd1d6; }
.ready-actions { margin-top: 12px; display: flex; flex-direction: column; gap: 6px; }
</style>
