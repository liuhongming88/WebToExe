<script setup lang="ts">
/**
 * 【进程管理 · 扩展中心→工具箱】L7 自我管理核心（用户拍板「新面板」）。
 * - ps_list：只读枚举进程（ToolHelp32 快照，按内存降序，可点列头重排）
 * - ps_kill：按 PID 终止，走后端安全审批网关（security::gate）
 * 场景：AI 调外部 MCP / 执行长任务卡死时，用户一键杀掉僵尸进程，不必重启平台。
 * 注：注册表（reg_read/reg_write）按用户拍板「预留」——UI 不提供入口，仅 API/MCP
 * 内部调度可用（见 docs/ 下对应说明），故本面板不含注册表功能。
 */
import { ref } from "vue";
import { api, errMsg } from "../../api/invoke";
import { useToastStore } from "../../stores/toast";

const toast = useToastStore();

interface Proc {
  pid: number;
  ppid: number;
  name: string;
  threads: number;
  memory: number;
}

const loading = ref(false);
const procs = ref<Proc[]>([]);
const msg = ref("");
const sortKey = ref<"memory" | "pid" | "name" | "threads">("memory");
const keyword = ref("");

async function loadProcs() {
  loading.value = true;
  msg.value = "";
  try {
    const r = await api.psList();
    procs.value = r.items;
    msg.value = r.ok ? `共 ${r.count} 个进程` : "进程枚举失败";
  } catch (e) {
    msg.value = errMsg(e);
  } finally {
    loading.value = false;
  }
}

function sortedProcs(): Proc[] {
  const kw = keyword.value.trim().toLowerCase();
  let list = procs.value;
  if (kw) list = list.filter((p) => p.name.toLowerCase().includes(kw));
  list = [...list];
  if (sortKey.value === "name") list.sort((a, b) => a.name.localeCompare(b.name));
  else if (sortKey.value === "pid") list.sort((a, b) => a.pid - b.pid);
  else if (sortKey.value === "threads") list.sort((a, b) => b.threads - a.threads);
  else list.sort((a, b) => b.memory - a.memory);
  return list;
}

/** 一键杀僵尸进程（走安全审批；确认框说明风险） */
async function killProc(p: Proc) {
  if (!confirm(`终止进程「${p.name}」（PID ${p.pid}）？\n\n该操作需安全审批，用于清理卡死的 MCP / 长任务进程。`)) return;
  try {
    const r = await api.psKill(p.pid);
    if (r.killed) {
      toast.push(`已终止进程 ${p.name}（PID ${p.pid}）`);
      msg.value = `已终止 ${p.name}`;
      await loadProcs();
    } else {
      msg.value = `终止失败：${p.name}`;
    }
  } catch (e) {
    msg.value = `终止失败：${errMsg(e)}`;
  }
}

/** 终止整类进程（按名称模糊匹配，如 node / python / MCP 名）——批量清僵尸 */
async function killByName(name: string) {
  const targets = procs.value.filter((p) => p.name.toLowerCase().includes(name.toLowerCase()));
  if (!targets.length) {
    msg.value = `没有匹配「${name}」的进程`;
    return;
  }
  if (!confirm(`终止 ${targets.length} 个「${name}」相关进程？\n\n${targets.slice(0, 8).map((p) => `  ${p.name} (PID ${p.pid})`).join("\n")}\n${targets.length > 8 ? `  …等 ${targets.length} 个` : ""}`)) return;
  let killed = 0;
  for (const p of targets.slice(0, 50)) {
    try {
      const r = await api.psKill(p.pid);
      if (r.killed) killed++;
    } catch {
      /* 单个失败继续 */
    }
  }
  toast.push(`已批量终止 ${killed}/${targets.length} 个「${name}」进程`);
  msg.value = `批量终止完成：${killed}/${targets.length}`;
  await loadProcs();
}

function fmtMem(kb: number): string {
  return kb >= 1048576 ? `${(kb / 1048576).toFixed(1)} GB` : kb >= 1024 ? `${(kb / 1024).toFixed(1)} MB` : `${kb} KB`;
}

defineExpose({ loadProcs });
</script>

<template>
  <div class="proc">
    <div class="proc-head">
      <div class="proc-title">
        <b>🛠 进程管理</b>
        <span class="proc-sub">L7 自我管理 · AI 调 MCP / 长任务卡死时，一键清理僵尸进程</span>
      </div>
      <div class="proc-acts">
        <button class="proc-btn" :disabled="loading" @click="loadProcs">
          {{ loading ? "枚举中…" : "刷新进程" }}
        </button>
      </div>
    </div>

    <div class="proc-bar">
      <input
        v-model="keyword"
        class="proc-search"
        placeholder="按进程名过滤…（如 node / python / MCP）"
        spellcheck="false"
      />
      <button class="proc-btn danger" :disabled="loading || !keyword.trim()" @click="killByName(keyword)">
        批量终止「{{ keyword.trim() || "…" }}」
      </button>
      <span class="proc-msg">{{ msg }}</span>
    </div>

    <div v-if="procs.length" class="proc-table-wrap">
      <table class="proc-table">
        <thead>
          <tr>
            <th class="sortable" @click="sortKey = 'name'">名称</th>
            <th class="sortable num" @click="sortKey = 'pid'">PID</th>
            <th class="sortable num" @click="sortKey = 'threads'">线程</th>
            <th class="sortable num" @click="sortKey = 'memory'">内存</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="p in sortedProcs().slice(0, 150)" :key="p.pid">
            <td class="pname">{{ p.name }}</td>
            <td class="num">{{ p.pid }}</td>
            <td class="num">{{ p.threads }}</td>
            <td class="num">{{ fmtMem(p.memory) }}</td>
            <td class="num">
              <button class="proc-kill" @click="killProc(p)">终止</button>
            </td>
          </tr>
        </tbody>
      </table>
      <p class="proc-note">显示前 150 条（共 {{ procs.length }} 条，按{{ sortKey === "name" ? "名称" : sortKey === "pid" ? "PID" : sortKey === "threads" ? "线程" : "内存" }}排序）；「终止」需安全审批</p>
    </div>
    <p v-else class="proc-note">点击「刷新进程」枚举当前系统进程（只读）；确认卡死的 MCP / 长任务进程后点「终止」清理</p>
  </div>
</template>

<style scoped>
.proc { padding: 4px 2px; }
.proc-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 8px; }
.proc-title b { font-size: var(--fs-14); }
.proc-sub { margin-left: 8px; color: var(--text-muted); font-size: var(--fs-12); }
.proc-acts { display: flex; gap: 6px; }
.proc-bar { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; flex-wrap: wrap; }
.proc-search {
  flex: 1; min-width: 180px; padding: 4px 10px; border: 1px solid var(--border-color);
  border-radius: 4px; background: transparent; color: var(--text-main); font-size: var(--fs-12);
}
.proc-btn {
  padding: 4px 12px; border-radius: 4px; border: 1px solid var(--border-color);
  background: transparent; color: var(--accent); cursor: pointer; font-size: var(--fs-12); white-space: nowrap;
}
.proc-btn.danger { color: #d16969; }
.proc-btn.danger:hover:not(:disabled) { background: #d16969; color: #fff; }
.proc-btn:disabled { opacity: 0.5; cursor: not-allowed; }
.proc-msg { color: var(--text-muted); font-size: var(--fs-12); }
.proc-table-wrap { max-height: 46vh; overflow-y: auto; border: 1px solid var(--border-color); border-radius: 4px; }
.proc-table { width: 100%; border-collapse: collapse; font-size: var(--fs-12); }
.proc-table th {
  position: sticky; top: 0; background: var(--bg-panel, var(--bg-main));
  text-align: left; padding: 5px 8px; border-bottom: 1px solid var(--border-color);
  color: var(--text-muted); font-weight: 600; z-index: 1;
}
.proc-table th.sortable { cursor: pointer; }
.proc-table th.sortable:hover { color: var(--accent); }
.proc-table th.num, .proc-table td.num { text-align: right; }
.proc-table td { padding: 3px 8px; border-bottom: 1px solid var(--border-color); }
.proc-table .pname {
  font-family: "Cascadia Code", Consolas, monospace; max-width: 340px;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.proc-kill {
  padding: 1px 8px; border-radius: 3px; border: 1px solid var(--border-color);
  background: transparent; color: #d16969; cursor: pointer; font-size: var(--fs-12);
}
.proc-kill:hover { background: #d16969; color: #fff; }
.proc-note { color: var(--text-muted); font-size: var(--fs-12); margin: 6px 0 0; }
</style>
