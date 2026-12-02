<template>
  <div class="mh">
    <div class="mh-head">
      <div>
        <div class="mh-title">MCP Hub 路由</div>
        <div class="mh-sub">统一编目已挂载的 MCP 服务；按工具名自动找到服务并调用，主脑不用记 serverId。</div>
      </div>
      <button class="mh-btn" type="button" :disabled="loading" @click="reload">
        {{ loading ? "扫描中…" : "刷新编目" }}
      </button>
    </div>

    <div class="mh-tester">
      <input v-model="tool" class="mh-input" placeholder="工具名，如 codegraph_query" />
      <input v-model="argsText" class="mh-input args" placeholder='参数 JSON，例如 {"query":"主脑入口"}' />
      <button class="mh-btn primary" type="button" :disabled="routing || !tool.trim()" @click="route">
        {{ routing ? "路由中…" : "路由调用" }}
      </button>
    </div>
    <div v-if="routeOut" class="mh-out">
      <div class="mh-out-head">
        <span>命中 {{ routeOut.serverName }}</span>
        <span class="mh-ms">{{ routeOut.ms }}ms</span>
      </div>
      <pre>{{ pretty(routeOut.result) }}</pre>
    </div>
    <div v-if="err" class="mh-err">{{ err }}</div>

    <!-- V9.1 OpenMotion 外部引擎：一个主按钮走完全流程（缺什么自动补什么） -->
    <div class="mh-sec">外部引擎 · OpenMotion 视频工作室</div>
    <div class="om">
      <div class="om-head">
        <div class="om-title">
          <b>OpenMotion</b>
          <span class="om-tag">外部引擎 · 不内置运行时</span>
        </div>
        <span class="om-state" :class="{ ok: omReady }">
          {{ omReady ? "已接入" : "未接入" }}
        </span>
      </div>
      <div class="om-steps">
        <div v-for="s in omSteps" :key="s.k" class="om-step" :class="{ on: s.on, bad: s.bad }">
          <i></i><b>{{ s.k }}</b><span>{{ s.v }}</span>
        </div>
      </div>
      <div class="om-hint">{{ omBusy === "install" ? "正在下载技能包与模板库（走镜像回退，约 1-3 分钟），无需账号或注册…" : om?.hint || "正在探测…" }}</div>
      <div class="om-actions">
        <button v-if="!omReady" class="mh-btn primary om-main" type="button" :disabled="!!omBusy" @click="omInstall">
          {{ omBusy === "install" ? "接入中…" : "一键接入（免注册）" }}
        </button>
        <button v-else class="mh-btn om-main" type="button" :disabled="!!omBusy" @click="loadOm">🔄 刷新状态</button>
        <button v-if="videoPlugin.enabled" class="mh-btn primary" type="button" :disabled="!!omBusy" @click="openVideo">
          打开视频工作台
        </button>
        <button class="mh-btn" type="button" :disabled="!!omBusy" @click="omLog">看日志</button>
        <button v-if="om?.mounted" class="mh-btn danger" type="button" :disabled="!!omBusy" @click="omUnmount">卸载挂载</button>
      </div>
      <details class="om-adv">
        <summary>高级：指定已有的源码目录</summary>
        <div class="om-row">
          <input
            v-model="omRoot"
            class="mh-input"
            placeholder="含 package.json 与 skills/ 的 OpenMotion 目录"
          />
          <button class="mh-btn" type="button" :disabled="!!omBusy" @click="setOmRoot">指定</button>
        </div>
      </details>
      <details class="om-adv">
        <summary>高级：自托管 4173 服务（需 Postgres + Redis，可跳过）</summary>
        <div class="om-two">
          <button class="mh-btn" type="button" :disabled="!!omBusy || !!om?.serviceUp" @click="omStart">启动自托管服务</button>
          <button class="mh-btn" type="button" :disabled="!!omBusy || !om?.running" @click="omStop">停止</button>
        </div>
        <div class="om-two">
          <button class="mh-btn" type="button" :disabled="!!omBusy || !om?.serviceUp || !!om?.mounted" @click="omMount">挂载到工具池</button>
          <button class="mh-btn" type="button" :disabled="!!omBusy || !om?.mounted" @click="omUnmount">卸载</button>
        </div>
      </details>
      <pre v-if="omLogText" class="om-log">{{ omLogText }}</pre>
    </div>

    <div class="mh-sec">已挂载服务</div>
    <div v-if="!installed.length" class="mh-empty">还没有 MCP 服务。点下方预设“一键挂载”。</div>
    <div v-for="s in installed" :key="s.id" class="mh-card">
      <div class="mh-card-head">
        <div>
          <div class="mh-name">{{ s.name }} <span class="mh-id">{{ s.id }}</span></div>
          <div class="mh-endpoint" :title="s.endpoint">{{ s.endpoint }}</div>
        </div>
        <div class="mh-card-actions">
          <span class="mh-state" :class="{ bad: !s.enabled }">{{ s.enabled ? "启用" : "停用" }}</span>
          <button class="mh-btn" type="button" :disabled="probing === s.id" @click="probe(s.id)">
            {{ probing === s.id ? "扫描中…" : "扫描工具" }}
          </button>
          <button v-if="s.custom" class="mh-btn danger" type="button" @click="removeCustom(s.id)">
            删除
          </button>
        </div>
      </div>
      <div v-if="s.tools.length" class="mh-tools">
        <span v-for="t in s.tools" :key="t.name" class="mh-tool" :title="t.description">{{ t.name }}</span>
      </div>
      <div v-else class="mh-tools empty">
        {{ s.toolCount ? `${s.toolCount} 个工具（点扫描查看）` : "尚未扫描工具" }}
      </div>
    </div>

    <!-- V9.0 自定义外部 MCP Server：命令 + 参数 + 环境变量，持久化到 mcp_custom_servers.json -->
    <div class="mh-sec">自定义外部 MCP Server</div>
    <div class="mh-custom">
      <div class="mh-custom-row">
        <input v-model="cName" class="mh-input" placeholder="名称（可空，默认取命令名）" />
        <input
          v-model="cCommand"
          class="mh-input args"
          placeholder="可执行文件，如 npx / node / C:\mcp\server.exe"
        />
      </div>
      <textarea
        v-model="cArgs"
        class="mh-ta"
        rows="2"
        placeholder="参数，每行一个，例如：&#10;-y&#10;@modelcontextprotocol/server-github"
      ></textarea>
      <textarea
        v-model="cEnv"
        class="mh-ta"
        rows="2"
        placeholder="环境变量，每行 KEY=VALUE，例如：&#10;GITHUB_PERSONAL_ACCESS_TOKEN=xxx"
      ></textarea>
      <div class="mh-custom-foot">
        <button
          class="mh-btn primary"
          type="button"
          :disabled="!!adding || !cCommand.trim()"
          @click="addCustom"
        >
          {{ adding ? "注册中…" : "注册并挂载" }}
        </button>
        <span class="mh-hint">
          注册后出现在「已挂载服务」，可扫描工具并参与路由；危险命令仍由运行时黑名单拦截。
        </span>
      </div>
    </div>

    <div class="mh-sec">内置预设 · 一键挂载</div>
    <div class="mh-presets">
      <div v-for="p in presets" :key="p.id" class="mh-preset">
        <div class="mh-preset-info">
          <b>{{ p.name }}</b>
          <span>{{ p.description }}</span>
        </div>
        <button class="mh-btn primary" type="button" :disabled="mounting === p.id" @click="mount(p.id)">
          {{ mounting === p.id ? "挂载中…" : "一键挂载" }}
        </button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { useRouter } from "vue-router";
import { api, errMsg, type McpToolInfo, type OpenMotionStatus } from "../../api/invoke";
import { isVideoPluginEnabled, useVideoPluginStore } from "../../stores/videoPlugin";

interface HubServer {
  id: string;
  name: string;
  description: string;
  endpoint: string;
  installed: boolean;
  enabled: boolean;
  tools: McpToolInfo[];
  toolCount: number;
  error?: string | null;
  custom?: boolean;
}

const servers = ref<HubServer[]>([]);
// V9.0 自定义外部 MCP 表单
const cName = ref("");
const cCommand = ref("");
const cArgs = ref("");
const cEnv = ref("");
const adding = ref(false);
const loading = ref(false);
const probing = ref("");
const mounting = ref("");
const tool = ref("");
const argsText = ref("{}");
const routing = ref(false);
const routeOut = ref<{ serverName: string; ms: number; result: Record<string, unknown> } | null>(null);
const err = ref("");

// V9.1 OpenMotion 外部引擎
const om = ref<OpenMotionStatus | null>(null);
const omRoot = ref("");
const omBusy = ref("");
const omLogText = ref("");
const router = useRouter();
const videoPlugin = useVideoPluginStore();

/** 四步状态机：源码就位 → 技能包注册 → 渲染依赖 → 自托管服务（可选，不计入组网成败） */
const omSteps = computed(() => {
  const s = om.value;
  // 「渲染」不能只看 npm ci：实测 node_modules 齐全但 ffmpeg/Chrome 不在时一帧都出不来
  const deps = s?.renderDeps;
  const ready = !!deps?.ready;
  const missing = (deps
    ? [
        !deps.ffmpeg ? "FFmpeg" : "",
        !deps.ffprobe ? "FFprobe" : "",
        !deps.chrome ? "Chrome" : "",
      ].filter(Boolean)
    : []
  ).join(" / ");
  return [
    { k: "源码", v: s?.valid ? "已识别" : "缺失", on: !!s?.valid, bad: !s?.valid },
    { k: "技能包", v: s?.kitRegistered ? "9 个技能已进库" : "待注册", on: !!s?.kitRegistered, bad: !!s?.valid && !s?.kitRegistered },
    {
      k: "渲染",
      v: ready
        ? "可出片"
        : !s?.depsInstalled
          ? "待 npm ci"
          : missing
            ? `缺 ${missing}`
            : "依赖待探测",
      on: ready,
      bad: !!s?.kitRegistered && !ready,
    },
    { k: "自托管", v: s?.serviceUp ? ":4173 在线" : "未启用（可选）", on: !!s?.serviceUp, bad: false },
  ];
});

const omReady = computed(() => isVideoPluginEnabled(om.value));

function openVideo() {
  void router.push("/video");
}

async function loadOm() {
  try {
    om.value = await api.openmotionStatus();
    videoPlugin.apply(om.value);
    if (om.value?.root) omRoot.value = om.value.root;
  } catch (e) {
    err.value = errMsg(e);
  }
}

async function runOm(action: "setRoot" | "start" | "stop" | "mount" | "unmount") {
  omBusy.value = action === "setRoot" ? "root" : action === "mount" ? "mount" : action === "start" ? "start" : action;
  err.value = "";
  try {
    if (action === "setRoot") om.value = await api.openmotionSetRoot(omRoot.value.trim());
    if (action === "start") om.value = await api.openmotionStart();
    if (action === "stop") om.value = await api.openmotionStop();
    if (action === "mount") {
      om.value = await api.openmotionMount();
      await reload();
    }
    if (action === "unmount") {
      om.value = await api.openmotionUnmount();
      await reload();
    }
    videoPlugin.apply(om.value);
  } catch (e) {
    err.value = errMsg(e);
  } finally {
    omBusy.value = "";
  }
}

const setOmRoot = () => runOm("setRoot");
const omStart = () => runOm("start");
const omStop = () => runOm("stop");
const omMount = () => runOm("mount");
const omUnmount = () => runOm("unmount");

/** 一键接入：源码/依赖/构建/启动/挂载全部由后端自动补齐，用户只点这一下。 */
async function omInstall() {
  omBusy.value = "install";
  err.value = "";
  try {
    om.value = await api.openmotionInstall();
    videoPlugin.apply(om.value);
    await reload();
  } catch (e) {
    err.value = errMsg(e);
    await loadOm();
  } finally {
    omBusy.value = "";
  }
}

async function omLog() {
  try {
    const t = await api.openmotionLogTail(120);
    omLogText.value = t || "（暂无日志）";
  } catch (e) {
    err.value = errMsg(e);
  }
}

const installed = computed(() => servers.value.filter((s) => s.installed));
const presets = computed(() => servers.value.filter((s) => !s.installed));

async function reload() {
  loading.value = true;
  err.value = "";
  try {
    const list = await api.mcpHubServers();
    servers.value = Array.isArray(list) ? list : [];
  } catch (e) {
    err.value = errMsg(e);
  } finally {
    loading.value = false;
  }
}

async function probe(serverId: string) {
  probing.value = serverId;
  err.value = "";
  try {
    const tools = await api.mcpHubTools(serverId);
    const s = servers.value.find((x) => x.id === serverId);
    if (s) {
      s.tools = tools || [];
      s.toolCount = s.tools.length;
    }
  } catch (e) {
    err.value = errMsg(e);
  } finally {
    probing.value = "";
  }
}

async function mount(presetId: string) {
  mounting.value = presetId;
  err.value = "";
  try {
    await api.mcpHubMount(presetId);
    await reload();
  } catch (e) {
    err.value = errMsg(e);
  } finally {
    mounting.value = "";
  }
}

/** 注册自定义外部 MCP Server（args 每行一个；env 每行 KEY=VALUE）。 */
async function addCustom() {
  adding.value = true;
  err.value = "";
  try {
    const args = cArgs.value
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
    const env: Record<string, string> = {};
    for (const line of cEnv.value.split("\n")) {
      const s = line.trim();
      if (!s) continue;
      const i = s.indexOf("=");
      if (i <= 0) throw new Error(`环境变量行应为 KEY=VALUE：${s}`);
      env[s.slice(0, i).trim()] = s.slice(i + 1).trim();
    }
    await api.mcpHubCustomAdd({
      name: cName.value.trim(),
      command: cCommand.value.trim(),
      args,
      env,
    });
    cName.value = "";
    cCommand.value = "";
    cArgs.value = "";
    cEnv.value = "";
    await reload();
  } catch (e) {
    err.value = errMsg(e);
  } finally {
    adding.value = false;
  }
}

async function removeCustom(serverId: string) {
  if (!window.confirm(`删除自定义 MCP 服务 ${serverId}？插件目录会一并删除。`)) return;
  err.value = "";
  try {
    await api.mcpHubCustomRemove(serverId);
    await reload();
  } catch (e) {
    err.value = errMsg(e);
  }
}

async function route() {
  routing.value = true;
  err.value = "";
  routeOut.value = null;
  try {
    let args: Record<string, unknown> = {};
    try {
      args = argsText.value.trim() ? JSON.parse(argsText.value) : {};
    } catch {
      throw new Error("参数不是合法 JSON");
    }
    const res = await api.mcpHubRoute({ tool: tool.value.trim(), arguments: args });
    routeOut.value = { serverName: res.serverName, ms: res.ms, result: res.result };
  } catch (e) {
    err.value = errMsg(e);
  } finally {
    routing.value = false;
  }
}

function pretty(v: Record<string, unknown>) {
  try {
    return JSON.stringify(v, null, 2);
  } catch {
    return String(v);
  }
}

onMounted(() => {
  void reload();
  void loadOm();
});
</script>

<style scoped>
.mh { color: var(--text-main); }
.mh-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; }
.mh-title { font-size: 15px; font-weight: 700; }
.mh-sub { margin-top: 3px; font-size: var(--fs-12); color: var(--text-muted); line-height: 1.5; }
.mh-btn {
  height: 30px; padding: 0 11px; border-radius: 8px; cursor: pointer;
  border: 1px solid var(--border-color); background: var(--bg-elevated); color: var(--text-main);
  font-size: 12px; white-space: nowrap;
}
.mh-btn:hover { border-color: var(--accent); }
.mh-btn:disabled { opacity: 0.55; cursor: default; }
.mh-btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
.mh-tester { display: flex; gap: 8px; margin-top: 12px; flex-wrap: wrap; }
.mh-input {
  height: 30px; padding: 0 10px; border-radius: 8px; outline: none;
  border: 1px solid var(--border-color); background: var(--bg-panel); color: var(--text-main);
  font-size: 12px; min-width: 190px;
}
.mh-input.args { flex: 1; min-width: 260px; }
.mh-input:focus { border-color: var(--accent); }
.mh-out { margin-top: 8px; border: 1px solid var(--border-color); border-radius: 12px; overflow: hidden; }
.mh-out-head {
  display: flex; justify-content: space-between; padding: 6px 9px; font-size: var(--fs-12);
  background: var(--bg-elevated); color: var(--text-muted);
}
.mh-ms { font-variant-numeric: tabular-nums; }
.mh-out pre {
  margin: 0; padding: 9px; max-height: 200px; overflow: auto;
  font-size: var(--fs-12); line-height: 1.5; white-space: pre-wrap; word-break: break-word;
}
.mh-err { margin-top: 8px; font-size: var(--fs-12); color: #e5484d; white-space: pre-wrap; }
.mh-sec { margin-top: 16px; font-size: 12px; font-weight: 700; color: var(--text-main); }
.mh-empty { margin-top: 7px; font-size: var(--fs-12); color: var(--text-muted); }
.mh-card {
  margin-top: 8px; padding: 9px 10px; border-radius: 12px;
  border: 1px solid var(--border-color); background: var(--bg-panel);
}
.mh-card-head { display: flex; justify-content: space-between; gap: 10px; align-items: flex-start; }
.mh-name { font-size: var(--fs-13); font-weight: 700; display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; }
.mh-id { margin-left: 0; font-size: var(--fs-12); color: var(--text-muted); font-weight: 400; }
.mh-endpoint { margin-top: 2px; font-size: var(--fs-12); color: var(--text-muted); max-width: 620px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.mh-card-actions { display: flex; gap: 7px; align-items: center; }
.mh-state { font-size: var(--fs-12); color: #16a34a; }
.mh-state.bad { color: #d97706; }
.mh-tools { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 8px; }
.mh-tools.empty { font-size: var(--fs-12); color: var(--text-muted); }
.mh-tool {
  padding: 2px 6px; border-radius: 5px; font-size: var(--fs-12);
  background: var(--bg-elevated); border: 1px solid var(--border-color);
}
.mh-btn.danger { border-color: rgba(229, 72, 77, 0.5); color: #e5484d; }
.mh-custom {
  margin-top: 8px; padding: 10px; border-radius: 12px;
  border: 1px solid var(--border-color); background: var(--bg-panel);
  display: flex; flex-direction: column; gap: 8px;
}
.mh-custom-row { display: flex; gap: 8px; flex-wrap: wrap; }
.mh-ta {
  width: 100%; padding: 7px 9px; border-radius: 8px; outline: none; resize: vertical;
  border: 1px solid var(--border-color); background: var(--bg-panel); color: var(--text-main);
  font-size: var(--fs-12); font-family: inherit; line-height: 1.5;
}
.mh-ta:focus { border-color: var(--accent); }
.mh-custom-foot { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.mh-hint { font-size: var(--fs-12); color: var(--text-muted); }
.mh-presets { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; margin-top: 8px; }
.mh-preset {
  display: flex; justify-content: space-between; gap: 8px; align-items: center;
  padding: 9px 10px; border-radius: 12px; border: 1px solid var(--border-color); background: var(--bg-panel);
}
.mh-preset-info { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.mh-preset-info b { font-size: 12px; }
.mh-preset-info span { font-size: var(--fs-12); color: var(--text-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

/* V9.1 OpenMotion 外部引擎（与既有卡片同一套圆角/描边/字号） */
.om {
  margin-top: 8px; padding: 12px; border-radius: 12px;
  border: 1px solid var(--border-color); background: var(--bg-panel);
  display: flex; flex-direction: column; gap: 10px;
}
.om-head { display: flex; justify-content: space-between; gap: 10px; align-items: center; }
.om-title { display: flex; align-items: baseline; gap: 8px; min-width: 0; }
.om-title b { font-size: var(--fs-13); }
.om-tag { font-size: var(--fs-12); color: var(--text-muted); }
.om-state {
  flex: 0 0 auto; font-size: var(--fs-12); padding: 3px 9px; border-radius: 8px;
  border: 1px solid var(--border-color); color: var(--text-muted); white-space: nowrap;
}
.om-state.ok { color: #16a34a; border-color: rgba(22, 163, 74, 0.45); background: rgba(22, 163, 74, 0.08); }
.om-state.warn { color: #d97706; border-color: rgba(217, 119, 6, 0.45); background: rgba(217, 119, 6, 0.08); }
.om-steps { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 8px; }
.om-step {
  display: flex; align-items: center; gap: 6px; height: 32px; padding: 0 10px; border-radius: 8px;
  border: 1px solid var(--border-color); background: transparent;
  font-size: var(--fs-12); color: var(--text-muted); min-width: 0;
}
.om-step i { width: 6px; height: 6px; border-radius: 50%; background: var(--text-muted); flex: 0 0 auto; }
.om-step b { color: var(--text-main); font-weight: 600; flex: 0 0 auto; }
.om-step span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.om-step.on { border-color: rgba(22, 163, 74, 0.4); background: rgba(22, 163, 74, 0.06); }
.om-step.on i { background: #16a34a; box-shadow: 0 0 6px rgba(22, 163, 74, 0.6); }
.om-step.bad { border-color: rgba(217, 119, 6, 0.4); background: rgba(217, 119, 6, 0.06); }
.om-step.bad i { background: #d97706; }
.om-hint { font-size: var(--fs-12); color: var(--text-muted); line-height: 1.55; min-height: 18px; }
.om-actions { display: flex; gap: 8px; flex-wrap: wrap; }
.om-actions .mh-btn { min-width: 88px; }
.om-actions .om-main { flex: 1 1 160px; }
.om-adv { font-size: var(--fs-12); color: var(--text-muted); }
.om-adv summary { cursor: pointer; padding: 2px 0; }
.om-row { display: flex; gap: 8px; margin-top: 8px; }
.om-row .mh-input { flex: 1; min-width: 0; height: 30px; }
/* 高级区按钮统一两列等宽，避免宽窄参差 */
.om-two { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; margin-top: 8px; }
.om-two .mh-btn { min-width: 0; width: 100%; }
.om-log {
  margin: 0; padding: 8px; max-height: 180px; overflow: auto; border-radius: 8px;
  border: 1px solid var(--border-color); background: var(--bg-elevated);
  font-size: var(--fs-12); line-height: 1.45; white-space: pre-wrap; word-break: break-all;
}</style>
