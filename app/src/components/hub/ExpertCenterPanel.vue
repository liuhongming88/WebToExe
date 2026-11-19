<!-- 专家中心 · Expert Center（V8.0 补齐）——
     ⚠️ 2026-11-18 起已被 TeamPanel.vue 的「L2 专家召唤台」替代（同一个能力、同一批 experts.json），
     扩展中心的独立「专家中心」页签已撤，改为「团队专家」页签。本文件保留作回退参照，不再被引用。
     内置 6 位专家：需求澄清 / 编译 / 界面 / 环境 / 插件 / 安全审查。
     数据源 app/public/experts.json，经员工注册表（stores/employee）加载；
     召唤 = 把人设提示词注入派发文本，走与 @员工 完全相同的总控流水线。
     两种用法：①本面板选专家 + 写任务 → 直接派发；②控制台输入 @编译 做 XXX。 -->
<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { mentionToken, useEmployeeStore } from "../../stores/employee";
import { useToastStore } from "../../stores/toast";

const employee = useEmployeeStore();
const toast = useToastStore();

/** 当前选中的专家 id */
const selectedId = ref("");
/** 任务描述 */
const task = ref("");
const busy = ref(false);
/** 派发结果（回灌给用户看的一句话） */
const result = ref("");
/** 搜索 / 垂类过滤：接入 129 位导入专家后，卡片必须能筛 */
const query = ref("");
const category = ref("全部");

const selected = computed(() => employee.experts.find((e) => e.id === selectedId.value) ?? null);

/** 垂类：sub 形如「编程开发 · 重构 · Bug根因」，取第一段 */
function categoryOf(e: { sub?: string }): string {
  return (e.sub || "其他").split(" · ")[0] || "其他";
}

const categories = computed(() => {
  const set = new Set(employee.experts.map((e) => categoryOf(e)));
  return ["全部", ...[...set].sort((a, b) => a.localeCompare(b, "zh"))];
});

const filtered = computed(() => {
  const q = query.value.trim().toLowerCase();
  return employee.experts.filter((e) => {
    if (category.value !== "全部" && categoryOf(e) !== category.value) return false;
    if (!q) return true;
    return [e.name, e.role, e.sub, ...(e.aliases ?? [])]
      .filter(Boolean)
      .some((s) => String(s).toLowerCase().includes(q));
  });
});

onMounted(async () => {
  if (!employee.loaded) await employee.loadEmployees();
  if (!selectedId.value && employee.experts.length) selectedId.value = employee.experts[0].id;
});

/** 召唤：按人设派发任务（与 @专家 同一条路由） */
async function summon() {
  if (!selected.value) return;
  const t = task.value.trim();
  if (!t) {
    toast.push(`先说说要「${selected.value.name}」做什么`);
    return;
  }
  busy.value = true;
  result.value = "";
  try {
    result.value = await employee.dispatchExpert(selected.value.id, t);
    task.value = "";
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div class="expert-panel">
    <div class="expert-head">
      <div>
        <h3>👥 专家库</h3>
        <p class="expert-sub">
          点一位专家 → 写下任务 → 召唤。专家人设会注入主脑流水线，也可以在控制台直接输入
          <code>@编程 帮我审查代码</code>。
        </p>
      </div>
      <span class="expert-count">{{ filtered.length }} / {{ employee.experts.length }} 位</span>
    </div>

    <div v-if="employee.experts.length" class="expert-tools">
      <input
        v-model="query"
        class="expert-search"
        type="search"
        placeholder="搜索专家：名称 / 职责 / 垂类"
      />
      <select v-model="category" class="expert-select">
        <option v-for="c in categories" :key="c" :value="c">{{ c }}</option>
      </select>
    </div>

    <div v-if="!employee.experts.length" class="expert-empty">
      专家清单未加载（experts.json / experts.ext.json 缺失）。重启软件后会自动恢复。
    </div>

    <div v-else-if="!filtered.length" class="expert-empty">
      没有匹配的专家，换个关键词或垂类试试。
    </div>

    <div v-else class="expert-grid">
      <button
        v-for="e in filtered"
        :key="e.id"
        class="expert-card"
        :class="{ active: e.id === selectedId }"
        :title="e.role"
        @click="selectedId = e.id"
      >
        <span class="expert-name">{{ e.name }}</span>
        <span class="expert-role">{{ e.role }}</span>
        <span v-if="e.sub" class="expert-tags">{{ e.sub }}</span>
      </button>
    </div>

    <div v-if="selected" class="expert-console">
      <div class="expert-console-head">
        <span class="expert-console-name">@{{ mentionToken(selected) }}</span>
        <span class="expert-console-tip">Ctrl + Enter 直接召唤</span>
      </div>
      <textarea
        v-model="task"
        class="expert-textarea"
        rows="4"
        :placeholder="`告诉「${selected.name}」你要解决的问题，例如：@${mentionToken(selected)} 这段 g++ 报错怎么修？`"
        @keydown.ctrl.enter.prevent="summon"
      />
      <div class="expert-actions">
        <button class="expert-btn" :disabled="busy" @click="summon">
          {{ busy ? "专家处理中…" : "🚀 召唤专家" }}
        </button>
      </div>
      <div v-if="result" class="expert-result">{{ result }}</div>
    </div>
  </div>
</template>

<style scoped>
.expert-panel {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-height: 0;
}
.expert-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}
.expert-head h3 {
  margin: 0 0 4px;
  font-size: 14px;
  color: #f3f4f6;
}
.expert-sub {
  margin: 0;
  font-size: 12px;
  color: #9ca3af;
  line-height: 1.6;
}
.expert-sub code {
  padding: 1px 5px;
  border-radius: 4px;
  background: rgba(139, 92, 246, 0.16);
  color: #c4b5fd;
}
.expert-count {
  flex-shrink: 0;
  font-size: 11px;
  color: #a78bfa;
  border: 1px solid rgba(139, 92, 246, 0.35);
  border-radius: 999px;
  padding: 2px 8px;
}
.expert-tools {
  display: flex;
  gap: 8px;
}
.expert-search,
.expert-select {
  padding: 7px 10px;
  border-radius: 8px;
  border: 1px solid #374151;
  background: #111827;
  color: #e5e7eb;
  font-size: 12px;
  outline: none;
}
.expert-search {
  flex: 1;
  min-width: 0;
}
.expert-select {
  width: 170px;
}
.expert-search:focus,
.expert-select:focus {
  border-color: #8b5cf6;
}
.expert-empty {
  padding: 24px;
  text-align: center;
  font-size: 12px;
  color: #9ca3af;
  border: 1px dashed #374151;
  border-radius: 10px;
}
.expert-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(200px, 1fr));
  gap: 8px;
}
.expert-card {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 10px 12px;
  text-align: left;
  border: 1px solid #374151;
  border-radius: 10px;
  background: rgba(31, 41, 55, 0.45);
  cursor: pointer;
  transition: border-color 0.15s, background 0.15s;
}
.expert-card:hover {
  border-color: #8b5cf6;
}
.expert-card.active {
  border-color: #8b5cf6;
  background: rgba(139, 92, 246, 0.14);
  box-shadow: 0 0 0 1px rgba(139, 92, 246, 0.35) inset;
}
.expert-name {
  font-size: 13px;
  font-weight: 700;
  color: #f3f4f6;
}
.expert-role {
  font-size: 11px;
  color: #9ca3af;
  line-height: 1.5;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.expert-tags {
  font-size: 10px;
  color: #a78bfa;
}
.expert-console {
  border: 1px solid #374151;
  border-radius: 10px;
  padding: 10px 12px;
  background: rgba(17, 24, 39, 0.6);
}
.expert-console-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 8px;
}
.expert-console-name {
  font-size: 12px;
  font-weight: 700;
  color: #c4b5fd;
}
.expert-console-tip {
  font-size: 10px;
  color: #6b7280;
}
.expert-textarea {
  width: 100%;
  box-sizing: border-box;
  resize: vertical;
  padding: 9px 10px;
  border-radius: 8px;
  border: 1px solid #374151;
  background: #111827;
  color: #e5e7eb;
  font-size: 12px;
  line-height: 1.6;
  outline: none;
}
.expert-textarea:focus {
  border-color: #8b5cf6;
}
.expert-actions {
  display: flex;
  justify-content: flex-end;
  margin-top: 8px;
}
.expert-btn {
  padding: 7px 16px;
  border: none;
  border-radius: 8px;
  background: linear-gradient(135deg, #7c3aed, #a855f7);
  color: #fff;
  font-size: 12px;
  font-weight: 700;
  cursor: pointer;
}
.expert-btn:disabled {
  opacity: 0.55;
  cursor: default;
}
.expert-result {
  margin-top: 8px;
  padding: 8px 10px;
  border-radius: 8px;
  background: rgba(16, 185, 129, 0.12);
  border: 1px solid rgba(16, 185, 129, 0.35);
  color: #6ee7b7;
  font-size: 12px;
  line-height: 1.6;
}
</style>
