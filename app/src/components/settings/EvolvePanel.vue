<script setup lang="ts">
// 自举进化隔离舱面板（设置页 · 极客调试）。四步安全隔离流程的人机入口：
// 开影子沙箱 → 变异编译/自测门禁 → 生成补丁包 → 人类授权 + 崩溃回滚。
import { computed, onMounted, ref } from "vue";
import { useEvolveStore } from "../../stores/evolve";
import { useToastStore } from "../../stores/toast";
import { readAutoEvolveConfig, writeAutoEvolveConfig } from "../../utils/autoEvolve";

const evolve = useEvolveStore();
const toast = useToastStore();
const brief = ref("");
/** 启动后自动巡检并进化的开关（真正触发还要求开发者自举模式已开） */
const autoOn = ref(readAutoEvolveConfig().enabled);

function toggleAutoEvolve() {
  writeAutoEvolveConfig({ enabled: autoOn.value });
  toast.push(
    autoOn.value
      ? "已开启启动自进化：平台启动后若发现可执行缺口，会自动在影子沙箱里改码（应用仍需你授权）。"
      : "已关闭启动自进化：仍可在本面板手动触发。",
    7000,
  );
}

const stateLabel = computed(() => {
  const map: Record<string, string> = {
    cloning: "克隆影子沙箱",
    mutating: "沙箱改码中",
    compiling: "编译中",
    testing: "自测中",
    packaging: "打包中",
    awaiting_approval: "等待人类授权",
    applying: "正在应用补丁",
    applied: "进化成功",
    failed_rolled_back: "进化失败·已回滚",
    rejected: "已放弃",
    failed: "进化失败",
  };
  return evolve.session ? (map[evolve.session.state] ?? evolve.session.state) : "空闲";
});

/** 可改码/可编译的活跃态：终态（待审批/已应用/失败/已放弃）不再允许重复跑门禁。 */
const ACTIVE_STATES = ["mutating", "compiling", "testing", "packaging"];
const TERMINAL_STATES = ["applied", "failed_rolled_back", "rejected", "failed"];
const canStart = computed(() => !evolve.busy && (!evolve.session || TERMINAL_STATES.includes(evolve.session.state)));
/** 全自动回路：活跃会话可续跑，终态/无会话则按目标新开；待授权/环境未就绪则先处理 */
const canAuto = computed(
  () =>
    !evolve.busy &&
    !evolve.awaitingApproval &&
    (evolve.ready == null || evolve.ready.canAutoRun),
);
const canMutate = computed(
  () => !!evolve.session && !evolve.busy && ["mutating", "compiling", "testing"].includes(evolve.session.state),
);
const canBuild = computed(() => !!evolve.session && !evolve.busy && ACTIVE_STATES.includes(evolve.session.state));
/** 放弃会话：任何未进终态（含 awaiting_approval）都允许，避免错过事件后卡死。 */
const canDiscard = computed(() => !!evolve.session && !evolve.busy && !TERMINAL_STATES.includes(evolve.session.state));

function logText() {
  return evolve.log.map((l) => `[${l.stage}/${l.stream}] ${l.line}`).join("\n");
}

async function start() {
  await evolve.start(brief.value);
  if (evolve.session && evolve.session.state !== "failed") brief.value = "";
}

/** 全自动进化：AI 在影子沙箱里自查自改自纠错，编译通过后自动跑测试并出补丁包 */
async function autoRunAll() {
  const b = brief.value.trim();
  if (!b && !evolve.session) {
    toast.push("请先填写进化目标（一句话说明要改什么）。");
    return;
  }
  if (
    !window.confirm(
      "全自动进化会让 AI 在影子沙箱里自动改码并反复跑 cargo check，可能耗时 10 分钟以上，期间请勿关闭应用。继续？",
    )
  ) {
    return;
  }
  await evolve.autoRun(b, true);
  if (evolve.session) brief.value = "";
}

/** 放弃本次进化（清理影子沙箱）；用于卡在 mutating / 错过审批事件的会话。 */
async function discard() {
  if (!window.confirm("放弃本次进化？影子沙箱会被清理，沙箱内尚未打包的改动将丢失。")) return;
  await evolve.reject();
}

onMounted(async () => {
  await evolve.prepare();
});
</script>

<template>
  <details class="panel">
    <summary class="panel-head">
      <span class="caret">▸</span>
      自举进化隔离舱（L7）
    </summary>
    <p class="note">
      把「主脑改自己代码」收敛为不可绕过的安全链路：只能改影子沙箱副本 → 沙箱内
      <code>cargo check/test</code> 全绿 → 生成 <code>patch.zip</code> → 人类授权重启 →
      崩溃自动回滚 <code>.bak</code>。绝不动运行中的主程序。<br />
      点「🤖 全自动进化」：AI 在沙箱里自己定位 → 读码 → 打补丁 → 跑 check，编译不过就读报错继续改；
      通过后自动跑测试并出补丁包，<b>仍必须人类授权才会应用</b>。
    </p>

    <div class="pub-form">
      <div class="pf-row">
        <label class="pf-label">运行环境</label>
        <div class="evolve-state">
          <span
            class="chip"
            :class="{
              ok: evolve.ready?.canAutoRun,
              warn: !!evolve.ready && !evolve.ready.canAutoRun,
            }"
          >
            {{
              evolve.ready
                ? evolve.ready.canAutoRun
                  ? "就绪"
                  : "未就绪"
                : "预检中…"
            }}
          </span>
          <code v-if="evolve.ready?.sourceRoot" class="evolve-id">{{ evolve.ready.sourceRoot }}</code>
          <button class="btn" :disabled="evolve.busy" @click="evolve.refreshPreflight()">
            重新预检
          </button>
        </div>
      </div>
      <div v-if="evolve.ready?.blockers?.length" class="pf-row">
        <label class="pf-label">阻塞项</label>
        <ul class="evolve-blockers">
          <li v-for="b in evolve.ready.blockers" :key="b">• {{ b }}</li>
        </ul>
      </div>
      <div class="pf-row">
        <label class="pf-label">启动自进化</label>
        <label class="evolve-toggle">
          <input v-model="autoOn" type="checkbox" @change="toggleAutoEvolve" />
          <span>
            {{
              autoOn
                ? "已开启：启动后自动巡检，发现缺口即在影子沙箱里进化（应用仍需授权）"
                : "已关闭：仅手动触发"
            }}
          </span>
        </label>
      </div>
      <div v-if="evolve.lastAuto" class="pf-row">
        <label class="pf-label">上次自动回路</label>
        <span class="msg" :class="{ err: !evolve.lastAuto.ok }">
          {{ evolve.lastAuto.ok ? "通过" : "未通过" }} ·
          {{ evolve.lastAuto.summary || evolve.lastAuto.lastError || "无摘要" }}
        </span>
      </div>
      <div class="pf-row">
        <label class="pf-label">进化目标</label>
        <div class="evolve-brief">
          <input
            v-model="brief"
            class="evolve-input"
            type="text"
            placeholder="例：为支持新视觉模型，升级 brain.rs 的视觉路由"
          />
          <button class="btn" :disabled="!canAuto" @click="autoRunAll">
            {{ evolve.runningStage === "auto" ? "自动进化中…" : "🤖 全自动进化" }}
          </button>
          <button class="btn primary" :disabled="!canStart" @click="start">
            {{ evolve.busy && evolve.runningStage === "cloning" ? "克隆中…" : "开始进化" }}
          </button>
        </div>
      </div>
      <div class="pf-row">
        <label class="pf-label">会话状态</label>
        <div class="evolve-state">
          <span class="chip" :class="{ ok: evolve.awaitingApproval, warn: evolve.session?.state === 'failed' }">
            {{ stateLabel }}
          </span>
          <code v-if="evolve.session" class="evolve-id">{{ evolve.session.id }}</code>
        </div>
      </div>
      <div v-if="evolve.session?.patchZip" class="pf-row">
        <label class="pf-label">补丁包</label>
        <code class="evolve-path">{{ evolve.session.patchZip }}</code>
      </div>
      <div v-if="evolve.result" class="pf-row">
        <label class="pf-label">上次结果</label>
        <span class="msg" :class="{ err: !evolve.result.ok }">{{ evolve.result.message }}</span>
      </div>

      <div class="dev-actions">
        <button class="btn" :disabled="!canMutate" @click="evolve.compileCheck()">
          {{ evolve.runningStage === "cargo check" ? "check 中…" : "① cargo check" }}
        </button>
        <button class="btn" :disabled="!canMutate" @click="evolve.compileTest()">
          {{ evolve.runningStage === "cargo test" ? "test 中…" : "② cargo test" }}
        </button>
        <button class="btn" :disabled="!canMutate" @click="evolve.frontendBuild()">
          {{ evolve.runningStage === "前端构建" ? "构建中…" : "③ 前端构建" }}
        </button>
        <button class="btn primary" :disabled="!canBuild" @click="evolve.buildPatch()">
          {{ evolve.runningStage === "build-patch" ? "打包中…" : "④ 生成补丁包" }}
        </button>
      </div>

      <!-- 应用 / 放弃：重启后若会话停在待授权，refreshStatus 会恢复这里的入口 -->
      <div v-if="evolve.awaitingApproval || canDiscard" class="dev-actions">
        <button
          v-if="evolve.awaitingApproval"
          class="btn primary"
          :disabled="evolve.busy"
          @click="evolve.approve()"
        >
          立即重启并应用补丁
        </button>
        <button v-if="canDiscard" class="btn" :disabled="evolve.busy" @click="discard()">
          ✋ 放弃本次进化
        </button>
      </div>

      <div v-if="evolve.log.length" class="evolve-log">
        <div class="evolve-log-head">编译/自测日志（沙箱内）</div>
        <pre class="evolve-log-body">{{ logText() }}</pre>
      </div>
    </div>
  </details>
</template>

<style scoped>
.evolve-brief {
  flex: 1;
  display: flex;
  gap: 8px;
}
.evolve-input {
  flex: 1;
  background: var(--bg-base);
  border: 1px solid var(--border-color);
  border-radius: 6px;
  padding: 7px 10px;
  color: var(--text-main);
  font-size: 12px;
}
.evolve-state {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.evolve-id {
  font-size: var(--fs-12);
  color: var(--text-muted);
  font-family: Consolas, monospace;
  word-break: break-all;
}
.evolve-blockers {
  flex: 1;
  margin: 0;
  padding: 0;
  list-style: none;
  font-size: var(--fs-12);
  line-height: 1.7;
  color: var(--error);
}
.evolve-toggle {
  flex: 1;
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: var(--fs-12);
  color: var(--text-muted);
  cursor: pointer;
}
.evolve-toggle input {
  accent-color: var(--accent);
}
.evolve-path {
  font-size: var(--fs-12);
  color: var(--accent);
  font-family: Consolas, monospace;
  word-break: break-all;
}
.chip {
  padding: 2px 9px;
  border-radius: 999px;
  font-size: var(--fs-12);
  background: var(--bg-elevated);
  border: 1px solid var(--border-color);
  color: var(--text-muted);
}
.chip.ok {
  color: #fff;
  background: var(--accent);
  border-color: transparent;
}
.chip.warn {
  color: #fff;
  background: var(--error);
  border-color: transparent;
}
.evolve-log {
  margin-top: 4px;
}
.evolve-log-head {
  font-size: var(--fs-12);
  color: var(--text-muted);
  margin-bottom: 6px;
}
.evolve-log-body {
  margin: 0;
  max-height: 260px;
  overflow: auto;
  background: #0d1117;
  border: 1px solid var(--border-color);
  border-radius: 6px;
  padding: 10px 12px;
  font-family: Consolas, monospace;
  font-size: var(--fs-12);
  line-height: 1.55;
  color: var(--t1);
  white-space: pre-wrap;
  word-break: break-all;
}
</style>
