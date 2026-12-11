<script setup lang="ts">
// SoftwareOperatePanel —— 技能库「一键列出本机已装软件 + 勾选」面板（V9.2）
//
// 用户勾选哪些软件，桌面链 agent 就能操作哪些（软件仓 agent 通用操作勾选的软件）。
// 枚举用 software_list（注册表 Uninstall 键只读遍历），勾选状态 localStorage 持久化。
// 面板三区：① 顶部操作条（枚举/过滤/全选/清空 + 状态）② 已选摘要 ③ 列表（勾选 + 搜索过滤）。
import { computed, onMounted, ref } from "vue";
import { useSoftwareOperateStore } from "../../stores/softwareOperate";
import { useToastStore } from "../../stores/toast";

const store = useSoftwareOperateStore();
const toast = useToastStore();
const filter = ref("");
const listOpen = ref(false);

/** 过滤后的列表（按 displayName 子串，不区分大小写） */
const filtered = computed(() => {
  const f = filter.value.trim().toLowerCase();
  if (!f) return store.installed;
  return store.installed.filter((s) => s.displayName.toLowerCase().includes(f));
});

/** 已勾选数量 */
const selectedCount = computed(() => store.selected.size);

/** 枚举（首次自动，可手动刷新） */
async function refresh(): Promise<void> {
  await store.list(filter.value.trim() || undefined);
  toast.push(`已列出 ${store.installed.length} 个已安装软件`, 3000);
}

/** 切换勾选 */
function onToggle(s: { displayName: string; uninstallKey: string }): void {
  const key = s.uninstallKey || s.displayName;
  if (store.selected.has(key)) {
    store.deselect(key);
    toast.push(`已取消操作「${s.displayName}」`, 2000);
  } else {
    store.select(key);
    toast.push(`已允许操作「${s.displayName}」`, 2000);
  }
}

onMounted(() => {
  if (!store.loadedOnce) void store.list();
});
</script>

<template>
  <div class="software-operate">
    <!-- 顶部操作条 -->
    <div class="so-bar">
      <div class="so-title">已安装软件（勾选后 agent 可操作）</div>
      <div class="so-actions">
        <input v-model="filter" class="so-filter" placeholder="过滤软件名…" @keyup.enter="refresh" />
        <button class="so-btn" :disabled="store.loading" @click="refresh">
          {{ store.loading ? "枚举中…" : "🔍 一键列出" }}
        </button>
        <button class="so-btn" @click="store.selectAll">全选</button>
        <button class="so-btn" @click="store.clearAll">清空</button>
      </div>
    </div>

    <!-- 已选摘要 -->
    <div class="so-summary">
      <span class="so-count">已勾选 <b>{{ selectedCount }}</b> 个</span>
      <span v-if="store.hasSelection" class="so-names">
        允许操作：{{ store.selectedNames.slice(0, 8).join("、") }}{{ store.selectedNames.length > 8 ? ` 等 ${store.selectedNames.length} 个` : "" }}
      </span>
      <span v-else class="so-names">未勾选 → 桌面链按通用规则操作（不限定软件）</span>
    </div>

    <!-- 错误 -->
    <div v-if="store.error" class="so-error">{{ store.error }}</div>

    <!-- 列表 -->
    <div v-if="listOpen || store.installed.length <= 12" class="so-list">
      <div v-for="s in filtered" :key="s.uninstallKey || s.displayName" class="so-item">
        <label class="so-row">
          <input
            type="checkbox"
            :checked="store.selected.has(s.uninstallKey || s.displayName)"
            @change="onToggle(s)"
          />
          <span class="so-name">{{ s.displayName || "(未命名)" }}</span>
          <span v-if="s.displayVersion" class="so-ver">{{ s.displayVersion }}</span>
          <span v-if="s.publisher" class="so-pub">{{ s.publisher }}</span>
        </label>
      </div>
      <div v-if="filtered.length === 0 && !store.loading" class="so-empty">
        无匹配软件（{{ store.installed.length }} 个已列出）
      </div>
    </div>
    <button v-else class="so-more" @click="listOpen = true">
      展开全部 {{ store.installed.length }} 个（当前显示前 12 个）
    </button>
  </div>
</template>

<style scoped>
.software-operate {
  padding: 12px;
  border: 1px solid var(--border, #e2e5ea);
  border-radius: 10px;
  background: var(--bg-panel, #fff);
}
.so-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-bottom: 8px;
}
.so-title {
  font-weight: 600;
  font-size: 14px;
  margin-right: auto;
}
.so-actions {
  display: flex;
  gap: 6px;
  align-items: center;
}
.so-filter {
  padding: 5px 8px;
  border: 1px solid var(--border, #d9dde3);
  border-radius: 6px;
  font-size: 13px;
  width: 160px;
}
.so-btn {
  padding: 5px 10px;
  border: 1px solid var(--border, #d9dde3);
  border-radius: 6px;
  background: var(--bg, #f7f8fa);
  cursor: pointer;
  font-size: 13px;
}
.so-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.so-summary {
  font-size: 13px;
  color: var(--fg-2, #666);
  margin-bottom: 8px;
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
}
.so-count b {
  color: #16a34a;
}
.so-names {
  opacity: 0.85;
}
.so-error {
  color: #dc2626;
  font-size: 13px;
  margin-bottom: 8px;
}
.so-list {
  max-height: 320px;
  overflow-y: auto;
  border: 1px solid var(--border, #e2e5ea);
  border-radius: 6px;
}
.so-item {
  border-bottom: 1px solid var(--border, #eef0f3);
}
.so-item:last-child {
  border-bottom: none;
}
.so-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  cursor: pointer;
}
.so-row:hover {
  background: var(--bg-hover, #f3f5f8);
}
.so-name {
  font-size: 13px;
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.so-ver {
  font-size: 12px;
  color: var(--fg-2, #888);
  background: var(--bg, #f0f2f5);
  padding: 1px 6px;
  border-radius: 4px;
}
.so-pub {
  font-size: 12px;
  color: var(--fg-3, #aaa);
}
.so-empty {
  padding: 16px;
  text-align: center;
  color: var(--fg-2, #888);
  font-size: 13px;
}
.so-more {
  margin-top: 8px;
  padding: 6px 12px;
  border: 1px solid var(--border, #d9dde3);
  border-radius: 6px;
  background: var(--bg, #f7f8fa);
  cursor: pointer;
  font-size: 13px;
}
</style>
