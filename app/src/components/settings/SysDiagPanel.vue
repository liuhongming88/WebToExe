<script setup lang="ts">
/**
 * 【系统排查 · 轻量入口】ps_list/ps_kill + reg_read 打通（用户拍板「补轻量排查入口」）。
 * - 进程列表：只读枚举（ps_list），按名终止（ps_kill，走后端安全审批网关）
 * - 注册表查看：只读（reg_read，不提供写入——Windows 自带 regedit 更专业）
 * 此前这两个后端命令已实现并注册，但前端从未做任何 UI（有功能、无入口）。
 */
import { ref } from "vue";
import { api, errMsg } from "../../api/invoke";
import { useToastStore } from "../../stores/toast";
import { useLogStore } from "../../stores/log";
import { useProjectStore } from "../../stores/project";
import { useBuildStore } from "../../stores/build";
import { useDevmodeStore } from "../../stores/devmode";
import { exportTraceJson, traceSummary } from "../../stores/trace";
import { buildDiagnosticsText } from "../../utils/diagnostics";

const toast = useToastStore();
const logStore = useLogStore();
const project = useProjectStore();
const build = useBuildStore();
const devmode = useDevmodeStore();

interface Proc {
  pid: number;
  ppid: number;
  name: string;
  threads: number;
  memory: number;
}
interface RegVal {
  name: string;
  type: number;
  value: string;
}

const loading = ref(false);
const procs = ref<Proc[]>([]);
const procMsg = ref("");
const sortKey = ref<"pid" | "memory" | "name">("memory");

async function loadProcs() {
  loading.value = true;
  procMsg.value = "";
  try {
    const r = await api.psList();
    procs.value = r.items;
    procMsg.value = r.ok ? `共 ${r.count} 个进程` : "进程枚举失败";
  } catch (e) {
    procMsg.value = errMsg(e);
  } finally {
    loading.value = false;
  }
}

function sortedProcs(): Proc[] {
  const list = [...procs.value];
  if (sortKey.value === "name") list.sort((a, b) => a.name.localeCompare(b.name));
  else if (sortKey.value === "pid") list.sort((a, b) => a.pid - b.pid);
  else list.sort((a, b) => b.memory - a.memory);
  return list;
}

async function killProc(p: Proc) {
  if (!confirm(`终止进程「${p.name}」（PID ${p.pid}）？\n\n该操作需安全审批，且可能影响系统稳定性。`)) return;
  try {
    const r = await api.psKill(p.pid, p.name);
    if (r.killed) {
      toast.push(`已终止进程 ${p.name}（PID ${p.pid}）`);
      procMsg.value = `已终止 ${p.name}`;
      await loadProcs();
    } else {
      procMsg.value = `终止失败：${p.name}`;
    }
  } catch (e) {
    procMsg.value = `终止失败：${errMsg(e)}`;
  }
}

function fmtMem(kb: number): string {
  return kb >= 1048576 ? `${(kb / 1048576).toFixed(1)} GB` : kb >= 1024 ? `${(kb / 1024).toFixed(1)} MB` : `${kb} KB`;
}

const REG_TYPE_LABEL: Record<number, string> = {
  1: "REG_SZ",
  2: "REG_EXPAND_SZ",
  3: "REG_BINARY",
  4: "REG_DWORD",
  7: "REG_MULTI_SZ",
  11: "REG_QWORD",
};
function regTypeLabel(t: number): string {
  return REG_TYPE_LABEL[t] ?? `REG_${t}`;
}

const regPath = ref("HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run");
const regValues = ref<RegVal[]>([]);
const regMsg = ref("");
const regLoading = ref(false);

async function readReg() {
  const path = regPath.value.trim();
  if (!path) {
    regMsg.value = "请输入注册表路径，如 HKCU\\Software\\...";
    return;
  }
  regLoading.value = true;
  regMsg.value = "";
  regValues.value = [];
  try {
    const r = await api.regRead(path);
    regValues.value = r.values;
    regMsg.value = r.ok ? `${r.values.length} 个值` : "读取失败";
  } catch (e) {
    regMsg.value = errMsg(e);
  } finally {
    regLoading.value = false;
  }
}

// ---------- 一键诊断包：日志 + trace + 环境 + 最近项目 + Provider ----------
const diagBusy = ref(false);
const diagMsg = ref("");

function traceSummaryText(): string {
  const s = traceSummary();
  if (s.total === 0) return "（无 Trace 会话）";
  const fail = s.failed ? `失败 ${s.failed}` : "全链通过";
  return [
    `Trace 会话 ${s.id} · 时长 ${s.durationMs}ms · ${s.total} 步 · ${fail}`,
    `置信均分 ${s.avgConfidence} · 低置信 ${s.lowConfidence} 步`,
    s.firstFailure ? `首个失败: [${s.firstFailure.phase}] ${s.firstFailure.label}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

async function exportDiag() {
  if (diagBusy.value) return;
  diagBusy.value = true;
  diagMsg.value = "";
  try {
    const [appInfo, env] = await Promise.all([
      api.getAppInfo(),
      api.envScan().catch(() => []),
    ]);
    const recentProjects = await api.getRecentProjects().catch(() => []);
    const text = buildDiagnosticsText({
      app: appInfo,
      env,
      logs: logStore.entries,
      traceJson: exportTraceJson(),
      traceSummaryText: traceSummaryText(),
      projectRoot: project.root,
      recentProjects,
      provider: {
        id: devmode.gatewayAuto ? "auto" : "custom",
        model: devmode.gateway.model,
        baseUrl: devmode.gateway.baseUrl,
      },
      buildStage: build.stage,
      generatedAt: Date.now(),
    });
    const { path } = await api.writeDiagnostics(text);
    diagMsg.value = `已生成：${path}`;
    await api.revealLocalPath(path);
    toast.push("诊断包已生成并定位到文件");
  } catch (e) {
    diagMsg.value = `生成失败：${errMsg(e)}`;
  } finally {
    diagBusy.value = false;
  }
}
</script>

<template>
  <details class="sysdiag panel">
    <summary class="sysdiag-sum">
      <b>🛠 系统排查（进程 / 注册表 · 只读为主）</b>
      <small>进程可按名终止（走安全审批）；注册表只读查看，不提供写入</small>
    </summary>

    <!-- 一键诊断包 -->
    <div class="sysdiag-sec">
      <div class="sysdiag-head">
        <b>一键诊断包（日志 + Trace + 环境 + 最近项目）</b>
        <button class="sysdiag-btn" :disabled="diagBusy" @click="exportDiag">
          {{ diagBusy ? "生成中…" : "生成诊断包" }}
        </button>
        <span class="sysdiag-msg">{{ diagMsg }}</span>
      </div>
      <p class="sysdiag-note">
        把当前系统状态打包成一个文本文件（版本 / 环境探测 / 最近系统日志 / Trace 时间线 / 最近项目 / Provider 配置），
        并自动在资源管理器中定位——发给开发者即可复现定位，不用来回截屏。
      </p>
    </div>

    <!-- 进程列表 -->
    <div class="sysdiag-sec">
      <div class="sysdiag-head">
        <b>进程列表</b>
        <button class="sysdiag-btn" :disabled="loading" @click="loadProcs">
          {{ loading ? "枚举中…" : "刷新进程" }}
        </button>
        <span class="sysdiag-msg">{{ procMsg }}</span>
      </div>
      <div v-if="procs.length" class="sysdiag-table-wrap">
        <table class="sysdiag-table">
          <thead>
            <tr>
              <th class="sortable" @click="sortKey = 'name'">名称</th>
              <th class="sortable num" @click="sortKey = 'pid'">PID</th>
              <th class="num">线程</th>
              <th class="sortable num" @click="sortKey = 'memory'">内存</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="p in sortedProcs().slice(0, 100)" :key="p.pid">
              <td class="pname">{{ p.name }}</td>
              <td class="num">{{ p.pid }}</td>
              <td class="num">{{ p.threads }}</td>
              <td class="num">{{ fmtMem(p.memory) }}</td>
              <td class="num">
                <button class="sysdiag-kill" @click="killProc(p)">终止</button>
              </td>
            </tr>
          </tbody>
        </table>
        <p v-if="procs.length > 100" class="sysdiag-note">仅显示前 100 条（共 {{ procs.length }} 条）</p>
      </div>
      <p v-else class="sysdiag-note">点击「刷新进程」枚举当前系统进程（按内存降序，只读）</p>
    </div>

    <!-- 注册表只读查看 -->
    <div class="sysdiag-sec">
      <div class="sysdiag-head">
        <b>注册表只读查看</b>
        <span class="sysdiag-msg">{{ regMsg }}</span>
      </div>
      <div class="sysdiag-reg-input">
        <input v-model="regPath" class="sysdiag-input" placeholder="HKCU\Software\...\Value" spellcheck="false" />
        <button class="sysdiag-btn" :disabled="regLoading" @click="readReg">
          {{ regLoading ? "读取中…" : "读取" }}
        </button>
      </div>
      <div v-if="regValues.length" class="sysdiag-table-wrap">
        <table class="sysdiag-table">
          <thead>
            <tr>
              <th>名称</th>
              <th>类型</th>
              <th>值</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(v, i) in regValues" :key="i">
              <td class="pname">{{ v.name || "(默认)" }}</td>
              <td class="num">{{ regTypeLabel(v.type) }}</td>
              <td class="pname">{{ v.value }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <p v-else class="sysdiag-note">输入注册表路径读取键值（只读，不写回）</p>
    </div>
  </details>
</template>

<style scoped>
.sysdiag { margin-bottom: 10px; }
.sysdiag-sum { cursor: pointer; user-select: none; }
.sysdiag-sum b { font-size: var(--fs-13); }
.sysdiag-sum small { margin-left: 8px; color: var(--text-muted); }
.sysdiag-sec { margin: 10px 0 0 14px; }
.sysdiag-head {
  display: flex; align-items: center; gap: 8px; margin-bottom: 6px;
}
.sysdiag-head b { font-size: var(--fs-12); }
.sysdiag-msg { color: var(--text-muted); font-size: var(--fs-12); }
.sysdiag-btn {
  padding: 2px 10px; border-radius: 4px; border: 1px solid var(--border-color);
  background: transparent; color: var(--accent); cursor: pointer; font-size: var(--fs-12);
}
.sysdiag-btn:disabled { opacity: 0.5; cursor: not-allowed; }
.sysdiag-table-wrap { max-height: 260px; overflow-y: auto; border: 1px solid var(--border-color); border-radius: 4px; }
.sysdiag-table { width: 100%; border-collapse: collapse; font-size: var(--fs-12); }
.sysdiag-table th {
  position: sticky; top: 0; background: var(--bg-panel, var(--bg-main));
  text-align: left; padding: 4px 8px; border-bottom: 1px solid var(--border-color);
  color: var(--text-muted); font-weight: 600;
}
.sysdiag-table th.sortable { cursor: pointer; }
.sysdiag-table th.sortable:hover { color: var(--accent); }
.sysdiag-table th.num, .sysdiag-table td.num { text-align: right; }
.sysdiag-table td { padding: 3px 8px; border-bottom: 1px solid var(--border-color); }
.sysdiag-table .pname {
  font-family: "Cascadia Code", Consolas, monospace; max-width: 320px;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.sysdiag-kill {
  padding: 1px 8px; border-radius: 3px; border: 1px solid var(--border-color);
  background: transparent; color: #d16969; cursor: pointer; font-size: var(--fs-12);
}
.sysdiag-kill:hover { background: #d16969; color: #fff; }
.sysdiag-note { color: var(--text-muted); font-size: var(--fs-12); margin: 4px 0; }
.sysdiag-reg-input { display: flex; gap: 8px; margin-bottom: 6px; }
.sysdiag-input {
  flex: 1; padding: 4px 8px; border: 1px solid var(--border-color); border-radius: 4px;
  background: transparent; color: var(--text-main); font-family: "Cascadia Code", Consolas, monospace;
  font-size: var(--fs-12);
}
</style>
