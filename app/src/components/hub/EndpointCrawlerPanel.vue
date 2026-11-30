<!-- 🧲 免 Token API 端点爬取入口
     数据源：巡航引擎（Rust `cruise` 模块）——GitHub/Gitee free-api 仓库扫描 →
     README 解析出 BaseURL/Key → `/v1/models` 探活 → 落盘 discovered_pools.json → 自动并入模型池。
     本组件只做「入口 + 明细展示」：扫描 / 强制扫描 / 逐条复探，
     不重复实现爬虫；Key 只显示「有/无」，明文永远不进前端。 -->
<script setup lang="ts">
import { computed, onMounted } from "vue";
import { storeToRefs } from "pinia";
import { useCruiseStore } from "../../stores/cruise";

const store = useCruiseStore();
const { endpoints, scanning, probing, secondsSinceScan, lastError } = storeToRefs(store);

const rows = computed(() => endpoints.value ?? []);
const verifiedCount = computed(() => rows.value.filter((e) => e.verified).length);

const ageLabel = computed(() => {
  const s = secondsSinceScan.value;
  if (!s) return "尚未爬取";
  if (s < 60) return `${s}s 前爬取`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m} 分钟前爬取` : `${(m / 60).toFixed(1)} 小时前爬取`;
});

async function scan(force: boolean): Promise<void> {
  await store.scanNow(force);
}

onMounted(() => {
  // 只拉一次快照：不在本面板常驻轮询（算力调度页的 CruiseConsole 才需要 5s 实时流）
  void store.refresh();
  void store.loadEndpoints();
});
</script>

<template>
  <div class="epc">
    <div class="epc-head">
      <div class="epc-title">
        <span class="epc-ico">🧲</span>
        <b>免 Token API 端点爬取</b>
        <span class="epc-sub">仓库扫描 → README 解析 → 探活 → 自动入池</span>
      </div>
      <div class="epc-acts">
        <span class="epc-age">{{ ageLabel }}</span>
        <button class="epc-btn primary" :disabled="scanning" @click="scan(false)">
          {{ scanning ? "爬取中…" : "立即爬取" }}
        </button>
        <button class="epc-btn" :disabled="scanning" title="绕过 5 分钟节流" @click="scan(true)">
          强制爬取
        </button>
      </div>
    </div>

    <p class="epc-note">
      自动检索 GitHub / Gitee 上的 free-api、llm-proxy 仓库，从 README 里提取
      <strong>免登录 / 免 Token</strong> 的 OpenAI 兼容端点并探活；探活通过的端点会
      <strong>自动加入免费池</strong>参与轮询。带 Key 的端点，Key 只存系统保险箱密文，界面永不显示。
    </p>

    <div v-if="lastError" class="epc-err">{{ lastError }}</div>

    <ul v-if="rows.length" class="epc-list">
      <li v-for="e in rows" :key="e.id" class="epc-row">
        <span class="epc-dot" :class="e.verified ? 'on' : 'off'" :title="e.verified ? '探活通过，已入池' : e.source === 'freekey-registry' ? '免费层候选：领 Key 入保险箱后才入池' : '探活未过，仅记录'" />
        <div class="epc-body">
          <div class="epc-name">
            {{ e.name || e.id }}
            <span class="epc-badge" :class="e.verified ? 'ok' : 'wait'">{{ e.verified ? "已入池" : e.source === "freekey-registry" ? "需领Key" : "待探活" }}</span>
            <span class="epc-badge" :class="e.hasKey ? 'key' : 'free'">{{ e.hasKey ? "带 Key · 保险箱" : "免 Key" }}</span>
          </div>
          <div class="epc-url" :title="e.endpoint">{{ e.endpoint }}</div>
          <div class="epc-repo">{{ e.repo || "来源未知" }}</div>
        </div>
        <button class="epc-btn mini" :disabled="probing" title="重新探活该端点" @click="store.probeNode(e.id)">
          复探
        </button>
      </li>
    </ul>
    <div v-else class="epc-empty">
      还没有爬取到端点 — 点「立即爬取」开始。首次扫描需要联网访问 GitHub / Gitee（约 5 分钟节流一次）。
    </div>

    <p class="epc-foot">
      共 {{ rows.length }} 个发现端点 · {{ verifiedCount }} 个已探活入池 · 入池后由算力调度统一轮询（402/429 自动冷却切换）。
    </p>
  </div>
</template>

<style scoped>
.epc {
  margin-top: 14px; padding: 12px 14px;
  border-radius: 10px; border: 1px solid var(--border-color);
  background: var(--bg-base);
}
.epc-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
.epc-title { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; }
.epc-ico { font-size: 17px; }
.epc-title b { font-size: 14px; color: var(--text-main); }
.epc-sub { font-size: var(--fs-12); opacity: 0.6; }
.epc-acts { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.epc-age { font-size: var(--fs-12); opacity: 0.6; }
.epc-btn {
  font: inherit; font-size: var(--fs-12); cursor: pointer;
  padding: 4px 10px; border-radius: 6px;
  color: var(--text-main); background: transparent;
  border: 1px solid var(--border-color);
}
.epc-btn:hover:not(:disabled) { border-color: var(--accent); color: var(--accent); }
.epc-btn:disabled { opacity: 0.45; cursor: not-allowed; }
.epc-btn.primary {
  color: #fff; border-color: transparent;
  background: linear-gradient(135deg, #0ea5e9, var(--accent));
}
.epc-btn.mini { padding: 2px 8px; font-size: var(--fs-12); }
.epc-note { margin: 8px 0 10px; font-size: var(--fs-12); line-height: 1.6; opacity: 0.72; }
.epc-err {
  margin: 0 0 10px; padding: 6px 10px; border-radius: 6px; font-size: var(--fs-12);
  color: var(--c-alert); background: rgba(239, 68, 68, 0.12); border: 1px solid rgba(239, 68, 68, 0.3);
}
.epc-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; max-height: 320px; overflow: auto; }
.epc-row {
  display: flex; align-items: center; gap: 9px; padding: 7px 9px;
  border-radius: 7px; border: 1px solid var(--border-color);
  background: color-mix(in srgb, var(--bg-base) 88%, var(--accent) 12%);
}
.epc-dot { width: 7px; height: 7px; border-radius: 50%; flex-shrink: 0; }
.epc-dot.on { background: #22c55e; box-shadow: 0 0 6px #22c55e; }
.epc-dot.off { background: #f59e0b; }
.epc-body { flex: 1; min-width: 0; }
.epc-name { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 12px; font-weight: 600; color: var(--text-main); }
.epc-badge { padding: 0 5px; border-radius: 999px; font-size: 9.5px; font-weight: 700; line-height: 1.6; }
.epc-badge.ok { color: #16a34a; background: rgba(34, 197, 94, 0.14); }
.epc-badge.wait { color: #b45309; background: rgba(245, 158, 11, 0.16); }
.epc-badge.free { color: #0284c7; background: rgba(14, 165, 233, 0.13); }
.epc-badge.key { color: #7c3aed; background: rgba(124, 58, 237, 0.13); }
.epc-url {
  margin-top: 2px; font-family: ui-monospace, Consolas, monospace; font-size: var(--fs-12);
  opacity: 0.8; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.epc-repo { margin-top: 1px; font-size: var(--fs-12); opacity: 0.5; }
.epc-empty { padding: 16px 4px; text-align: center; font-size: var(--fs-12); opacity: 0.55; }
.epc-foot { margin: 8px 0 0; font-size: var(--fs-12); opacity: 0.5; }
</style>
