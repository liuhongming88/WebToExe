<script setup lang="ts">
import { nextTick, ref, watch } from "vue";
import { useAgentStore } from "../../stores/agent";
import { useBuildStore, type BuildStage } from "../../stores/build";
import { useLogStore } from "../../stores/log";
import { useRuntimeStore } from "../../stores/runtime";
import { api, errMsg } from "../../api/invoke";
import { useToastStore } from "../../stores/toast";
import { useBootstrapStore } from "../../stores/bootstrap";
import { useDevmodeStore } from "../../stores/devmode";
import { useSkillsStore } from "../../stores/skills";
import { useAgentNameStore, DEFAULT_AGENT_NAME } from "../../stores/agentName";
import { useProjectStore } from "../../stores/project";

const agent = useAgentStore();
const build = useBuildStore();
const log = useLogStore();
const runtime = useRuntimeStore();
const toast = useToastStore();
const bootstrap = useBootstrapStore();
const devmode = useDevmodeStore();
const skills = useSkillsStore();
const agentName = useAgentNameStore();
const project = useProjectStore();
const list = ref<HTMLElement | null>(null);

/** 🐛 捕获最近报错并交给副大脑修复（仅开发者自举模式可用） */
async function captureBug() {
  await bootstrap.captureAndFix();
}

/** 强制重新注入网页桥接脚本（RPA 选择器失效/状态错乱时一键救场） */
async function reinjectBridge() {
  log.push("SYS", "🔄 正在强制刷新网页桥接…", "warn");
  try {
    const r = await api.reinjectWebBridge();
    if (r.ok) {
      log.push("SYS", "✅ 网页桥接已重新注入，监听器已重置", "ok");
      toast.push("网页桥接已刷新，可以重新发送需求了。");
    } else {
      log.push("SYS", `❌ 刷新失败：${r.error ?? "网页未挂载"}`, "err");
    }
  } catch (e) {
    log.push("SYS", `❌ 刷新异常：${String(e)}`, "err");
  }
}
/** 用户是否停在日志底部：往上翻看历史时不强制抢回底部 */
const stick = ref(true);

/** 【断线修复 · list_snapshots/rollback_snapshot】「回到第 N 轮」：快照轮次列表 + 回滚。
 * 此前 rollbackTo() 完整实现却无任何 UI 入口（半成品），这里是唯一接线点。 */
const snapOpen = ref(false);
const snapLoading = ref(false);
const snapList = ref<Array<{ round: number; tsMs: number; files: string[] }>>([]);

async function loadSnapshots() {
  if (!project.root) {
    log.push("SNAP", "请先打开项目目录，再查看可回滚的快照轮次", "warn");
    return;
  }
  snapLoading.value = true;
  try {
    snapList.value = await api.listSnapshots(project.root);
  } catch (e) {
    log.push("SNAP", `读取快照轮次失败：${errMsg(e)}`, "err");
  } finally {
    snapLoading.value = false;
  }
}

async function toggleSnapshots() {
  snapOpen.value = !snapOpen.value;
  if (snapOpen.value && !snapList.value.length) await loadSnapshots();
}

async function doRollback(round: number) {
  const ok = await agent.rollbackTo(round);
  if (ok) {
    snapOpen.value = false;
    snapList.value = [];
    toast.push(`已回到第 ${round} 轮并重新构建。`);
  }
}

/** 日志标签显示名（内部大写标签 → 界面展示名） */
const TAG_LABELS: Record<string, string> = {
  BRAIN: "Brain",
  // 总控（Orchestrator）与站点/模型路由（Router）都是平台自己在调度：
  // 对外统一显示智能体命名（用户首次安装时命名，默认 WebToExeLhm），
  // 不再把内部角色名摆给用户看（内部 tag 不变，过滤与配色照旧）
  ORCHESTRATOR: agentName.label,
  ROUTER: agentName.label,
  RAG: "RAG",
  DEBATE: "Debate",
  TEST: "Test",
  SKILL: "Skill",
  QUEUE: "Queue",
};
function tagLabel(tag: string): string {
  return TAG_LABELS[tag] ?? tag;
}

/** 日志滚动：只有用户本身停在底部时才自动跟随，避免抢走正在翻看的滚动位置 */
function onLogScroll() {
  const el = list.value;
  if (!el) return;
  stick.value = el.scrollHeight - el.scrollTop - el.clientHeight <= 8;
}
watch(
  () => log.entries.length,
  async () => {
    await nextTick();
    if (list.value && stick.value) list.value.scrollTop = list.value.scrollHeight;
  },
);

const STAGE_TEXT: Partial<Record<BuildStage, string>> = {
  validating: "校验项目目录…",
  checking_toolchain: "检查 MinGW 工具链…",
  installing_toolchain: "安装 MinGW 工具链（首次需下载，请稍候）…",
  compiling: "调用 g++ 编译…",
  collecting: "检查编译产物…",
};

/** 构建阶段进度写进日志（手动/自动都记，agent 只记抓取与结果，阶段行不重复） */
watch(
  () => build.stage,
  (stage, prev) => {
    if (stage === prev) return;
    const text = STAGE_TEXT[stage];
    if (text) log.push("BUILD", text);
    if (stage === "canceled") log.push("BUILD", "⛔ 构建已取消", "warn");
  },
);

/** 手动构建时把编译器的关键报错同步到日志；自动托管由 agent 统一提取，避免重复 */
watch(
  () => build.logs.length,
  () => {
    if (agent.auto) return;
    const last = build.logs[build.logs.length - 1];
    if (last && last.stream === "stderr" && /error:|fatal error/i.test(last.line)) {
      log.push("BUILD", last.line.trim(), "err");
    }
  },
);

watch(
  () => build.done,
  (d) => {
    if (!d || agent.auto) return;
    if (d.ok) {
      log.push("BUILD", `✅ 构建成功：${d.outputPath ?? ""}`, "ok");
      // 开发者模式：ConsolePanel 只是 v-show 隐藏，探针若照常触发，会白扔 3 秒
      // 且深度 GUI 分支还要抓像素；改为用户主动点产物才跑，日志里显式说明。
      if (devmode.enabled) {
        if (d.outputPath) {
          log.push(
            "BUILD",
            "🛠 开发者模式：已跳过自动运行探针（3s 等待）；需要验证产物请到「产物」面板点运行按钮",
            "info",
          );
        }
      } else if (d.outputPath) {
        // H5 套壳 exe 是启动器：唤起浏览器后自身立刻退出，不能算「异常秒退」
        void runtime.probe(d.outputPath, 3000, undefined, d.gui === true, skills.language === "html");
      }
    } else {
      log.push("BUILD", `❌ 构建失败${d.error ? "：" + d.error : ""}`, "err");
    }
  },
);

</script>

<template>
  <div class="panel">
    <!-- 顶部标题栏：独占一行，刷新按钮不再绝对定位压住日志文字 -->
    <div class="panel-head">
      <span class="head-title">执行日志</span>
      <div class="head-actions">
        <button
          v-if="bootstrap.ready"
          class="reinject-btn bug-btn"
          :disabled="bootstrap.running"
          @click="captureBug"
          title="捕获最近报错日志，交给副大脑生成修复补丁并自动备份、重新编译（失败回滚）"
        >
          {{ bootstrap.running ? "⏳ 修复中…" : "🐛 捕获报错并修复" }}
        </button>
        <button class="reinject-btn" @click="reinjectBridge" title="强制重新注入网页桥接脚本（RPA 失效时一键救场）">
          🔄 刷新桥接
        </button>
        <button
          class="reinject-btn snap-toggle"
          :disabled="snapLoading"
          @click="toggleSnapshots"
          title="列出 write_code 落盘前的自动快照轮次，可一键回滚到任意一轮（编译失败自救）"
        >
          🕘 {{ snapOpen ? "收起轮次" : "回到第 N 轮" }}
        </button>
      </div>
    </div>
    <!-- 【断线修复】快照轮次下拉：每轮一个「回滚」，调 agent.rollbackTo(round) -->
    <div v-if="snapOpen" class="snap-drop">
      <div v-if="snapLoading" class="snap-empty">读取快照轮次中…</div>
      <div v-else-if="!snapList.length" class="snap-empty">
        还没有可回滚的快照轮次（write_code 写入前会自动快照；编译失败后这里会出现「回到第 N 轮」）
      </div>
      <div v-else class="snap-rows">
        <div v-for="s in [...snapList].reverse()" :key="s.round" class="snap-row">
          <span class="snap-info">第 {{ s.round }} 轮 · {{ s.files.length }} 个文件</span>
          <button class="snap-btn" :disabled="agent.phase === 'compiling'" @click="doRollback(s.round)">
            回滚
          </button>
        </div>
      </div>
    </div>
    <div ref="list" class="log" @scroll.passive="onLogScroll">
      <div v-if="!log.entries.length" class="empty">
        <p>这里是平台的透明执行日志：网页提问、抓取代码、本地编译、运行测试、报错回传都会记录在这里。</p>
        <p><b>怎么开始：</b>直接在中间网页向 AI 提问，平台会自动抓取代码并编译；也可点网页下方悬浮坞的 🎙️ 语音输入。</p>
      </div>
      <div v-for="e in log.entries" :key="e.id" class="row" :class="e.level">
        <span class="t">{{ e.time }}</span>
        <span class="tag" :class="e.tag.toLowerCase()">[{{ tagLabel(e.tag) }}]</span>
        <span v-if="e.detail" class="txt">
          <details class="fold">
            <summary>{{ e.text }}</summary>
            <pre>{{ e.detail }}</pre>
          </details>
        </span>
        <span v-else class="txt">{{ e.text }}</span>
        <span v-if="e.pluginId" class="plugin-badge" :title="`由插件 ${e.pluginId} 调度`">🧩 {{ e.pluginId }}</span>
      </div>
    </div>

  </div>
</template>

<style scoped>
.panel { display: flex; flex-direction: column; height: 100%; min-width: 0; }
/* 标题栏：左标题右按钮，按钮静态占位，日志区从第二行开始，不再重叠 */
.panel-head {
  flex-shrink: 0; display: flex; align-items: center; justify-content: space-between;
  gap: 8px; padding: 4px 10px;
  border-bottom: 1px solid var(--border-color);
}
.head-title { font-size: var(--fs-12); font-weight: 600; color: var(--text-muted); }
/* 【断线修复】回到第 N 轮：快照轮次下拉 */
.snap-toggle { white-space: nowrap; }
.snap-drop {
  flex-shrink: 0; max-height: 40%; overflow-y: auto;
  margin: 0 10px; padding: 8px 10px;
  border: 1px solid var(--border-color); border-top: none;
  background: var(--bg-panel, var(--bg-main));
  font-size: 12px;
}
.snap-empty { color: var(--text-muted); padding: 4px 2px; }
.snap-rows { display: flex; flex-direction: column; gap: 4px; }
.snap-row {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  padding: 4px 8px; border-radius: 4px; background: var(--bg-hover, rgba(128,128,128,0.08));
}
.snap-info { color: var(--text-main); }
.snap-btn {
  flex-shrink: 0; padding: 2px 10px; border-radius: 4px;
  border: 1px solid var(--border-color); background: transparent;
  color: var(--accent); cursor: pointer; font-size: 12px;
}
.snap-btn:disabled { opacity: 0.5; cursor: not-allowed; }
.snap-btn:hover:not(:disabled) { background: var(--accent); color: #fff; }
.log {
  flex: 1; overflow-y: auto; padding: 10px 12px;
  font-family: "Cascadia Code", Consolas, monospace; font-size: 12px; line-height: 1.6;
}
.empty { color: var(--text-muted); font-family: inherit; font-size: var(--fs-13); line-height: 1.85; }
.empty p { margin: 0 0 10px; }
.empty b { color: var(--text-main); }
.row { display: flex; gap: 6px; align-items: flex-start; padding: 1px 0; }
.t { flex-shrink: 0; color: var(--text-muted); user-select: none; }
.tag { flex-shrink: 0; font-weight: 600; }
.tag.user { color: var(--accent); }
.tag.agent { color: #4ec9b0; }
.tag.web { color: #dcdcaa; }
.tag.build { color: #c586c0; }
.tag.sys { color: #ce9178; }
.tag.brain { color: #b180d7; }
/* 总控与站点路由都显示成同一个品牌名，配色也保持一致，避免"同名两色"的疑惑 */
.tag.orchestrator { color: #56b6c2; }
.tag.router { color: #56b6c2; }
.tag.rag { color: var(--accent); }
.tag.debate { color: #c792ea; }
.tag.test { color: var(--accent); }
.tag.queue { color: #ffa657; }
.txt { flex: 1; min-width: 0; color: var(--text-main); white-space: pre-wrap; word-break: break-word; }
/* 主脑 action 携带 pluginId 时的调度徽章：与 tag 同高，靠右独立着色 */
.plugin-badge {
  flex-shrink: 0; align-self: center; font-size: var(--fs-12); font-weight: 600;
  padding: 0 7px; border-radius: 10px; line-height: 18px; white-space: nowrap;
  color: var(--accent); background: rgba(86, 182, 194, 0.14); border: 1px solid rgba(86, 182, 194, 0.35);
}
/* 辩论折叠面板：▼ 标题行可点击展开完整代码/审查意见 */
.fold summary { cursor: pointer; list-style: none; }
.fold summary::-webkit-details-marker { display: none; }
.fold summary:hover { color: #c792ea; }
.fold pre {
  margin: 5px 0 3px; padding: 8px 10px; max-height: 240px; overflow: auto;
  background: var(--bg-base); border: 1px solid var(--border-color); border-radius: 5px;
  font-size: var(--fs-12); line-height: 1.55; white-space: pre-wrap; word-break: break-all;
  color: var(--text-main);
}
.row.ok .txt { color: var(--success); }
.row.warn .txt { color: #e8b34b; }
.row.err .txt { color: #ff7b72; }
.reinject-btn {
  flex-shrink: 0;
  font-size: var(--fs-12); padding: 3px 8px; border-radius: 6px; cursor: pointer;
  background: rgba(255,255,255,0.06); color: var(--text-muted);
  border: 1px solid var(--border-color); white-space: nowrap;
  transition: all 0.15s;
}
.reinject-btn:hover {
  color: var(--accent); border-color: var(--accent);
  background: rgba(110,168,254,0.1);
}
.head-actions { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
.bug-btn { color: #e8b34b; border-color: rgba(232,179,75,0.4); }
.bug-btn:hover:not(:disabled) {
  color: #ffcc66; border-color: #e8b34b; background: rgba(232,179,75,0.12);
}
.bug-btn:disabled { opacity: 0.6; cursor: progress; }
</style>
