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
          </div>
          <div class="author">@{{ plugin.author || "unknown" }}</div>
          <div class="desc">{{ plugin.description }}</div>
        </div>
        <div class="card-actions">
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
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted } from "vue";
import { usePluginStore, type PluginType } from "../stores/pluginStore";
import { open } from "@tauri-apps/plugin-dialog";

const pluginStore = usePluginStore();
const currentTab = ref<PluginType>("provider");

onMounted(() => {
  pluginStore.fetchPlugins();
});

const filteredPlugins = computed(() => {
  return pluginStore.plugins.filter((p) => p.type === currentTab.value);
});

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
.btn-install { background: #007acc; color: white; border: none; padding: 8px 16px; border-radius: 6px; cursor: pointer; }
.tabs { display: flex; gap: 10px; border-bottom: 1px solid #333; padding-bottom: 10px; margin-bottom: 20px; }
.tab { cursor: pointer; padding: 6px 12px; border-radius: 4px; }
.tab:hover { background: #2a2a35; }
.tab.active { background: #333342; color: #fff; font-weight: bold; }

.plugin-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(300px, 1fr)); gap: 16px; }
.plugin-card {
  background: #1e1e24; border: 1px solid #333; border-radius: 8px; padding: 16px;
  display: flex; gap: 12px; position: relative; transition: 0.2s;
}
.plugin-card:hover { border-color: #007acc; }
.icon { font-size: 24px; background: #2a2a35; padding: 10px; border-radius: 8px; }
.card-right { flex: 1; }
.title-row { display: flex; gap: 8px; align-items: baseline; }
.name { font-weight: bold; color: #fff; }
.version { font-size: 12px; color: #888; }
.author { font-size: 12px; color: #4ec9b0; margin-bottom: 6px; }
.desc { font-size: 13px; color: #aaa; line-height: 1.4; }

.card-actions { position: absolute; bottom: 16px; right: 16px; }
.toggle-btn { background: #333; color: #aaa; border: none; padding: 4px 10px; border-radius: 12px; font-size: 12px; cursor: pointer; }
.toggle-btn.active { background: rgba(46, 204, 113, 0.2); color: #2ecc71; }
.empty { text-align: center; color: #666; margin-top: 40px; }
</style>
