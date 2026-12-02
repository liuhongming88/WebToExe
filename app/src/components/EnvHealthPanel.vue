<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from "vue";
import { useToolchainStore, ENV_ITEMS, type EnvHealthItem } from "../stores/toolchain";
import {
  onToolchainDone,
  onToolchainProgress,
  type ToolchainDone,
  type ToolchainProgress,
} from "../api/events";

const store = useToolchainStore();
const msg = ref("");

/** 各运行时实时进度（stage / percent / message），键为 id */
const progress = ref<Record<string, { stage?: string; percent?: number; message?: string }>>({});

const un = progress.value;
let offProgress: (() => void) | null = null;
let offDone: (() => void) | null = null;

function handleProgress(p: ToolchainProgress) {
  if (!(p.id in ENV_ITEMS)) return;
  un[p.id] = { stage: p.stage, percent: p.percent, message: p.message };
}
function handleDone(p: ToolchainDone) {
  if (!(p.id in ENV_ITEMS)) return;
  un[p.id] = {};
  void store.refreshEnv();
}

onMounted(async () => {
  // 事件订阅在无 Tauri 运行时（测试/浏览器）可能抛错，降级为静态展示
  try {
    offProgress = await onToolchainProgress(handleProgress);
    offDone = await onToolchainDone(handleDone);
  } catch {
    offProgress = null;
    offDone = null;
  }
  try {
    await store.refreshEnv();
  } catch {
    // 拿不到状态就保留空清单，不影响面板渲染
  }
});
onUnmounted(() => {
  offProgress?.();
  offDone?.();
});

/** 有缺失/错误项时展示「一键修复」 */
const hasMissing = computed(() =>
  store.envHealth.some((i) => i.state === "missing" || i.state === "error"),
);
const readyCount = computed(() => store.envHealth.filter((i) => i.state === "ready").length);
const total = computed(() => store.envHealth.length || 4);

function meta(id: string) {
  return ENV_ITEMS[id] ?? { icon: "📦", hint: "", needs: "" };
}
function itemLabel(item: EnvHealthItem) {
  if (item.state !== "ready") return item.displayName;
  const v = item.version ?? "";
  if (v.startsWith("system")) {
    return `${item.displayName}（系统已装）`;
  }
  return `${item.displayName} v${v}`;
}
function itemPath(item: EnvHealthItem) {
  if (item.state === "ready") return item.installPath ?? "";
  return "";
}

async function fixAll() {
  msg.value = "";
  try {
    await store.fixAllEnv();
    const stillMissing = store.envHealth.filter(
      (i) => i.state === "missing" || i.state === "error",
    );
    if (stillMissing.length === 0) {
      msg.value = "✓ 全部运行时已就绪";
    } else {
      msg.value = `修复未完全成功：${stillMissing
        .map((i) => i.displayName)
        .join("、")} 仍缺失，请检查网络后重试`;
    }
  } catch (e) {
    msg.value = `修复失败：${e}`;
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
  <div class="env-panel">
    <div class="env-title">环境体检</div>
    <div class="env-sub">
      平台已就绪 {{ readyCount }} / {{ total }} 项。缺什么点「一键修复」，平台会静默下载绿色运行时到
      <code>%APPDATA%/WebToExeLhm/runtimes</code>，不改系统环境变量、不写注册表。
    </div>

    <div class="env-list">
      <div
        v-for="item in store.envHealth"
        :key="item.id"
        class="env-row"
        :class="item.state"
      >
        <span class="env-icon">{{ meta(item.id).icon }}</span>
        <div class="env-info">
          <div class="env-name">{{ itemLabel(item) }}</div>
          <div class="env-hint">
            <template v-if="item.state === 'ready' && itemPath(item)">
              {{ itemPath(item) }}
            </template>
            <template v-else-if="progress[item.id]?.stage">
              {{ stageText[progress[item.id]!.stage!] ?? progress[item.id]!.stage }}
              <span v-if="progress[item.id]?.message"> - {{ progress[item.id]!.message }}</span>
            </template>
            <template v-else-if="item.state === 'missing'">
              缺失 · {{ meta(item.id).needs }} 时自动部署（约 30-45MB）
            </template>
            <template v-else-if="item.state === 'error'">
              {{ item.error || "异常" }}
            </template>
            <template v-else>
              {{ meta(item.id).hint }}
            </template>
          </div>
          <div v-if="progress[item.id]?.percent != null" class="env-bar">
            <div
              class="env-fill"
              :style="{ width: Math.min(progress[item.id]!.percent!, 100) + '%' }"
            />
          </div>
        </div>
        <span class="env-state" :class="item.state">{{ item.state }}</span>
      </div>
    </div>

    <div v-if="msg" class="env-msg">{{ msg }}</div>

    <button
      v-if="hasMissing"
      class="env-fix"
      :disabled="store.fixing"
      @click="fixAll"
    >
      {{ store.fixing ? "正在静默修复…" : "一键修复全部缺失运行时" }}
    </button>
  </div>
</template>

<style scoped>
.env-panel { background: var(--bg-panel); border: 1px solid var(--border-color); border-radius: 10px; padding: 16px; }
.env-title { font-size: 14px; font-weight: 600; margin-bottom: 6px; }
.env-sub { font-size: 12px; color: var(--t2); margin-bottom: 14px; line-height: 1.6; }
.env-sub code { background: var(--bg-base); padding: 1px 5px; border-radius: 4px; font-size: var(--fs-12); }
.env-list { display: flex; flex-direction: column; gap: 10px; }
.env-row { display: flex; align-items: flex-start; gap: 10px; padding: 10px 12px; border-radius: 8px; background: var(--bg-base); border: 1px solid var(--border-color); }
.env-icon { font-size: 16px; line-height: 22px; }
.env-info { flex: 1; min-width: 0; }
.env-name { font-size: 13px; font-weight: 600; color: var(--text-main); }
.env-hint { font-size: var(--fs-12); color: var(--t2); margin-top: 3px; word-break: break-all; }
.env-state { font-size: var(--fs-12); padding: 2px 8px; border-radius: 20px; text-transform: uppercase; flex-shrink: 0; margin-top: 3px; }
.env-state.ready { background: #14301f; color: #67d19a; }
.env-state.missing { background: #332a12; color: #e8b34b; }
.env-state.error { background: #331515; color: #f06a6a; }
.env-bar { height: 6px; background: var(--bg-panel); border-radius: 3px; overflow: hidden; margin-top: 6px; }
.env-fill { height: 100%; background: #2f6fed; transition: width 0.2s; }
.env-msg { font-size: 12px; margin-top: 12px; color: #67d19a; }
.env-fix { margin-top: 14px; width: 100%; padding: 12px; border-radius: 8px; border: none; background: #2f6fed; color: #fff; font-size: 14px; font-weight: 600; cursor: pointer; }
.env-fix:disabled { background: #274b8f; cursor: wait; }
.env-fix:hover:not(:disabled) { background: #3f7ef8; }
</style>
