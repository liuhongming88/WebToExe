<template>
  <div class="plugin-manager">
    <div class="header">
      <h2>🧩 插件与扩展中心</h2>
      <button class="btn-install" @click="handleImport">+ 导入插件包 (.zip)</button>
    </div>

    <!-- 分类 Tab：契约四类（provider/toolchain/skill/linter） -->
    <div class="tabs">
      <div
        :class="['tab', { active: currentTab === 'provider' }]"
        @click="currentTab = 'provider'"
      >AI 模型 (Provider)</div>
      <div
        :class="['tab', { active: currentTab === 'toolchain' }]"
        @click="currentTab = 'toolchain'"
      >工具链 (Toolchain)</div>
      <div
        :class="['tab', { active: currentTab === 'skill' }]"
        @click="currentTab = 'skill'"
      >角色技能 (Skill)</div>
      <div
        :class="['tab', { active: currentTab === 'linter' }]"
        @click="currentTab = 'linter'"
      >代码检查 (Linter)</div>
    </div>

    <!-- 插件列表 -->
    <div class="plugin-grid">
      <div v-for="plugin in filteredPlugins" :key="plugin.id" class="plugin-card">
        <div class="card-left">
          <div class="icon" :data-type="plugin.type">
            {{ getIcon(plugin.type) }}
          </div>
        </div>
        <div class="card-right">
          <div class="title-row">
            <span class="name">{{ plugin.name }}</span>
            <span class="version">v{{ plugin.version }}</span>
            <span :class="['probe-badge', probeState(plugin.id)]" :title="probeReason(plugin.id)">
              {{ probeText(plugin.id) }}
            </span>
          </div>
          <div class="author">@{{ plugin.author || "unknown" }}</div>
          <div class="desc">{{ plugin.description }}</div>
        </div>
        <div class="card-actions">
          <button
            v-if="plugin.type === 'provider'"
            class="run-btn"
            :disabled="running.pluginId === plugin.id"
            @click="onRun(plugin)"
          >
            {{ running.pluginId === plugin.id ? "运行中…" : "▶ 试运行" }}
          </button>
          <button
            :class="['toggle-btn', { active: plugin.enabled }]"
            @click="onToggle(plugin)"
          >
            {{ plugin.enabled ? "已启用" : "已禁用" }}
          </button>
        </div>
      </div>
    </div>

    <div v-if="filteredPlugins.length === 0" class="empty">
      该分类下暂无插件，点击右上角导入。
    </div>

    <!-- 试运行输出面板（UI 冒烟：plugin://stream 流式增量实时渲染） -->
    <div v-if="running.active" class="run-panel">
      <div class="run-header">
        <span>▶ 试运行 <b>{{ running.pluginId }}</b> · {{ running.method }}</span>
        <button class="run-close" @click="running.active = false">✕</button>
      </div>
      <div class="run-body">
        <div v-if="running.stream" class="run-stream">{{ running.stream }}</div>
        <div v-else class="run-waiting">等待插件流式输出…</div>
        <div v-if="running.error" class="run-error">⚠ {{ running.error }}</div>
        <div v-else-if="running.done" class="run-ok">✓ 调用完成</div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted } from "vue";
import { usePluginStore, type PluginType } from "../stores/pluginStore";
import { open } from "@tauri-apps/plugin-dialog";

const pluginStore = usePluginStore();
const currentTab = ref<PluginType>("provider");

// 试运行状态（UI 冒烟）：active 控制面板显隐；stream 为流式增量聚合。
const running = ref({
  active: false,
  pluginId: "",
  method: "chatStream",
  stream: "",
  done: false,
  error: null as string | null,
});

onMounted(async () => {
  await pluginStore.fetchPlugins();
  // G13 插件冒烟自检：装完不是终点，列表里必须显示「可用 / 待修」
  void pluginStore.probeInstalled();
});

/** G13 自检徽标：未返回前显示「自检中」，不留下「未知状态」 */
const probeState = (id: string): string => pluginStore.probes[id]?.state ?? "checking";
const probeText = (id: string): string => {
  const p = pluginStore.probes[id];
  if (!p) return "自检中…";
  return p.state === "ok" ? "可用" : p.state === "needs_fix" ? "待修" : "未知";
};
const probeReason = (id: string): string => pluginStore.probes[id]?.reason ?? "正在检查插件可用性";

const filteredPlugins = computed(() => {
  // store 在测试桩 / 首帧未 hydrate 时 plugins 可能尚未初始化，兜底空数组避免渲染期抛错
  return (pluginStore.plugins ?? []).filter((p) => p.type === currentTab.value);
});

/** 试运行：调 chatStream（无则 listModels），实时渲染 plugin://stream 流式增量。 */
const onRun = async (plugin: { id: string; methods: string[] }) => {
  const method = plugin.methods.includes("chatStream") ? "chatStream" : "listModels";
  running.value = {
    active: true,
    pluginId: plugin.id,
    method,
    stream: "",
    done: false,
    error: null,
  };
  const params =
    method === "chatStream"
      ? {
          messages: [{ role: "user", content: "用一句话介绍你自己" }],
          stream: true,
        }
      : {};
  const { result, stream, error } = await pluginStore.runPlugin({
    pluginId: plugin.id,
    method,
    params,
  });
  running.value.stream = stream;
  running.value.done = !!result?.ok;
  running.value.error = error ?? result?.error?.message ?? null;
};

const getIcon = (type: PluginType) => {
  switch (type) {
    case "provider":
      return "🧠";
    case "toolchain":
      return "🛠️";
    case "skill":
      return "🎭";
    case "linter":
      return "🛡️";
    default:
      return "📦";
  }
};

const handleImport = async () => {
  const selected = await open({
    multiple: false,
    filters: [{ name: "Plugin Zip", extensions: ["zip"] }],
  });
  if (selected && typeof selected === "string") {
    const err = await pluginStore.installPlugin(selected);
    if (err) alert(`安装失败: ${err}`);
  }
};

const onToggle = async (plugin: { id: string; enabled: boolean }) => {
  const err = await pluginStore.togglePlugin(plugin.id, !plugin.enabled);
  if (err) alert(`切换状态失败: ${err}`);
};
</script>

<style scoped>
.plugin-manager { padding: 20px; color: #d4d4d4; }
.header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 20px; }
.btn-install { background: var(--accent); color: white; border: none; padding: 8px 16px; border-radius: 6px; cursor: pointer; }
.tabs { display: flex; gap: 10px; border-bottom: 1px solid #333; padding-bottom: 10px; margin-bottom: 20px; }
.tab { cursor: pointer; padding: 6px 12px; border-radius: 4px; }
.tab:hover { background: #2a2a35; }
.tab.active { background: #333342; color: #fff; font-weight: bold; }

.plugin-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(300px, 1fr)); gap: 16px; }
.plugin-card {
  background: var(--surface-1); border: 1px solid #333; border-radius: 8px; padding: 16px;
  display: flex; gap: 12px; position: relative; transition: 0.2s;
}
.plugin-card:hover { border-color: var(--accent); }
.icon { font-size: 24px; background: #2a2a35; padding: 10px; border-radius: 8px; }
.card-right { flex: 1; }
.title-row { display: flex; gap: 8px; align-items: baseline; }
.name { font-weight: bold; color: #fff; }
.version { font-size: 12px; color: #888; }
.probe-badge { font-size: var(--fs-12); padding: 1px 8px; border-radius: 10px; border: 1px solid transparent; }
.probe-badge.ok { color: #2ecc71; background: rgba(46, 204, 113, 0.14); border-color: rgba(46, 204, 113, 0.4); }
.probe-badge.needs_fix { color: #e2b93b; background: rgba(226, 185, 59, 0.14); border-color: rgba(226, 185, 59, 0.4); }
.probe-badge.unknown, .probe-badge.checking { color: #888; background: rgba(136, 136, 136, 0.12); border-color: #444; }
.author { font-size: 12px; color: #4ec9b0; margin-bottom: 6px; }
.desc { font-size: 13px; color: #aaa; line-height: 1.4; }

.card-actions { position: absolute; bottom: 16px; right: 16px; display: flex; gap: 8px; align-items: center; }
.toggle-btn { background: #333; color: #aaa; border: none; padding: 4px 10px; border-radius: 12px; font-size: 12px; cursor: pointer; }
.toggle-btn.active { background: rgba(46, 204, 113, 0.2); color: #2ecc71; }
.run-btn { background: rgba(0, 122, 204, 0.18); color: var(--accent); border: 1px solid rgba(0, 122, 204, 0.5); padding: 4px 10px; border-radius: 12px; font-size: 12px; cursor: pointer; }
.run-btn:hover:not(:disabled) { background: rgba(0, 122, 204, 0.32); }
.run-btn:disabled { opacity: 0.5; cursor: not-allowed; }
.empty { text-align: center; color: #666; margin-top: 40px; }

/* 试运行输出面板 */
.run-panel {
  margin-top: 20px; background: #14141a; border: 1px solid #2a2a35; border-radius: 8px; overflow: hidden;
}
.run-header {
  display: flex; justify-content: space-between; align-items: center;
  padding: 8px 14px; background: #1a1a22; border-bottom: 1px solid #2a2a35;
  font-size: 13px; color: #aaa;
}
.run-header b { color: var(--accent); }
.run-close { background: none; border: none; color: #888; font-size: 14px; cursor: pointer; }
.run-close:hover { color: #fff; }
.run-body { padding: 14px; min-height: 60px; max-height: 240px; overflow-y: auto; }
.run-stream { font-family: Consolas, monospace; font-size: 13px; color: #d4d4d4; white-space: pre-wrap; line-height: 1.5; }
.run-waiting { color: #666; font-size: 13px; }
.run-ok { margin-top: 8px; color: #2ecc71; font-size: 12px; }
.run-error { margin-top: 8px; color: var(--c-alert); font-size: 12px; }
</style>
