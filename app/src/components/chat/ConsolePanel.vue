<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import { api, errMsg } from "../../api/invoke";
import { onPackageLog } from "../../api/events";
import { useAgentStore, splitRequirements } from "../../stores/agent";
import { useBuildStore, type BuildStage } from "../../stores/build";
import { useLogStore } from "../../stores/log";
import { usePreviewStore } from "../../stores/preview";
import { useProjectStore } from "../../stores/project";
import { useRuntimeStore } from "../../stores/runtime";
import { useWebchatStore } from "../../stores/webchat";

const agent = useAgentStore();
const build = useBuildStore();
const log = useLogStore();
const project = useProjectStore();
const preview = usePreviewStore();
const runtime = useRuntimeStore();
const webchat = useWebchatStore();
const list = ref<HTMLElement | null>(null);
const draft = ref("");
const sending = ref(false);
/** 「测试输入序列」折叠栏是否展开 */
const showInput = ref(false);
/** 队列模式进行中：输入框保持可用，新需求追加到队尾 */
const queueActive = computed(() => agent.queue.length > 0);
const canSend = computed(
  () =>
    Boolean(draft.value.trim()) &&
    !sending.value &&
    !agent.routing &&
    (queueActive.value || (!agent.auto && !build.busy)),
);

/** 日志标签显示名（内部大写标签 → 界面展示名） */
const TAG_LABELS: Record<string, string> = {
  BRAIN: "Brain",
  ROUTER: "Router",
  RAG: "RAG",
  DEBATE: "Debate",
  TEST: "Test",
  SKILL: "Skill",
  QUEUE: "Queue",
};
function tagLabel(tag: string): string {
  return TAG_LABELS[tag] ?? tag;
}

/** 截图转代码：选本地图片 → RPA 注入网页附件框 → 自动发送「参考图片写程序」指令 */
const shotBusy = ref(false);
async function pickAndSendImage() {
  if (shotBusy.value) return;
  shotBusy.value = true;
  try {
    const path = await api.pickImage();
    if (!path) return; // 用户取消
    // 确保右侧网页已挂载
    if (!webchat.mounted) {
      const err = await webchat.attach();
      if (err) {
        log.push("SYS", `网页尚未挂载，无法上传图片：${err}`, "err");
        return;
      }
    }
    const r = await api.sendWebImage(path, "请参考这张图片，帮我写出对应的程序。");
    log.push(
      "WEB",
      `📸 已把图片上传到网页（${r.fileName}，${(r.bytes / 1024).toFixed(0)} KB），指令已自动发送`,
      "ok",
    );
  } catch (e) {
    log.push("SYS", `截图上传失败：${errMsg(e)}`, "err");
  } finally {
    shotBusy.value = false;
  }
}

/** 平台输入框：编号多段需求自动排队；队列运行中发送则追加到队尾 */
async function dispatch() {
  if (!canSend.value) return;
  // 没有项目目录就先拦下：不把空路径交给后续写盘/编译，并直接引导用户选择
  if (!project.root) {
    log.push("SYS", "请先选择项目目录，平台才知道把代码写到哪里", "err");
    await project.pick();
    if (!project.root) return;
  }
  const items = splitRequirements(draft.value);
  if (!items.length) return;
  // 队列执行中：新需求直接追加到队尾
  if (queueActive.value) {
    agent.appendQueue(items);
    draft.value = "";
    return;
  }
  sending.value = true;
  try {
    // 多段编号需求（1. xxx；2. yyy）→ 任务队列，无人值守依次执行
    const ok = items.length > 1 ? await agent.enqueue(items) : await agent.routeAndSend(items[0]);
    if (ok) draft.value = "";
  } finally {
    sending.value = false;
  }
}

watch(
  () => log.entries.length,
  async () => {
    await nextTick();
    if (list.value) list.value.scrollTop = list.value.scrollHeight;
  },
);

const STAGE_TEXT: Partial<Record<BuildStage, string>> = {
  validating: "校验项目目录…",
  checking_toolchain: "检查 MinGW 工具链…",
  installing_toolchain: "安装 MinGW 工具链（首次需下载，请稍候）…",
  compiling: "调用 g++ 编译…",
  collecting: "检查编译产物…",
};

type PhaseKey =
  | "idle"
  | "routing"
  | "generating"
  | "extracting"
  | "compiling"
  | "testing"
  | "repairing"
  | "done"
  | "failed"
  | "paused";

/** 阶段指示灯：按最即时的动作判定，避免多个状态同时命中时显示落后的一层 */
const phase = computed<{ key: PhaseKey; label: string }>(() => {
  if (agent.routing) return { key: "routing", label: "路由中" };
  if (agent.extracting) return { key: "extracting", label: "提取中" };
  if (agent.squashing || agent.phase === "cooldown") return { key: "repairing", label: "修复中" };
  if (build.busy || agent.phase === "compiling") return { key: "compiling", label: "编译中" };
  if (agent.phase === "testing") return { key: "testing", label: "测试中" };
  if (agent.phase === "waiting") return { key: "generating", label: "生成中" };
  if (agent.phase === "success") return { key: "done", label: "完成" };
  if (agent.phase === "failed") return { key: "failed", label: "已停止" };
  if (agent.phase === "paused") return { key: "paused", label: "已接管" };
  if (build.stage === "done") return { key: "done", label: "构建成功" };
  if (build.stage === "failed") return { key: "failed", label: "构建失败" };
  if (build.stage === "canceled") return { key: "paused", label: "已取消" };
  return { key: "idle", label: "待命" };
});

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
      if (d.outputPath) void runtime.probe(d.outputPath, 3000, undefined, d.gui === true);
    } else {
      log.push("BUILD", `❌ 构建失败${d.error ? "：" + d.error : ""}`, "err");
    }
  },
);

/** 有代码才允许手动构建：中栏抓到了代码，或本地 src/ 已有源文件 */
const hasCode = computed(() => preview.code.trim().length > 0 || project.entryFiles.length > 0);
/** 构建按钮置灰原因提示（disabled 按钮不触发 hover，提示挂在外层 span 上） */
const buildTip = computed(() => {
  if (!project.root) return "请先选择项目目录";
  if (!hasCode.value) return "请先获取代码或导入本地源码";
  return "";
});

async function startBuild() {
  if (!project.root) {
    log.push("SYS", "请先选择项目目录，再开始构建", "err");
    await project.pick();
    if (!project.root) return;
  }
  if (build.busy || agent.auto) return;
  const state = await project.validate();
  if (state === "unusable") {
    log.push("SYS", `项目目录不可用：${project.errors[0] ?? "请重新选择目录"}`, "err");
    return;
  }
  // 防呆：中栏没有抓到代码，本地 src/ 也没有任何源文件时，绝不进入构建
  if (!preview.code.trim() && project.entryFiles.length === 0) {
    log.push("BUILD", "❌ 构建取消：本地无源码，且未从网页捕获到代码。", "err");
    return;
  }
  log.push("BUILD", "开始构建…");
  await build.start(project.root);
  if (build.startError) log.push("SYS", `构建未能启动：${build.startError}`, "err");
}

/** 诊断环境：向当前网页发 Hello World，测试 RPA → 编译 → 探针全链路 */
async function runDiagnostic() {
  if (!agent.auto) {
    log.push("SYS", "请先开启自动托管模式（顶栏「自动托管」开关）", "err");
    return;
  }
  if (!project.root) {
    log.push("SYS", "请先选择项目目录，再运行诊断", "err");
    await project.pick();
    if (!project.root) return;
  }
  log.push("SYS", "🔍 开始环境诊断：发送 Hello World 到当前网页…", "ok");
  log.push("SYS", "  预期：网页输出代码 → RPA 静默抓取 → g++ 编译 → 探针运行 → 全绿 ✅", "info");
  log.push("SYS", "  失败时：日志会标出断在哪一环，便于定位", "info");
  try {
    const ok = await api.sendWebPrompt(
      "请写一句 C++ 的 Hello World，放在 ```cpp 代码块中。代码必须包含完整的 int main() 和闭合的大括号。只输出代码块，不要其他解释。",
    );
    if (ok) {
      log.push("SYS", "✅ 诊断需求已发送，等待网页输出与自动抓取…", "ok");
    } else {
      log.push("SYS", "❌ 发送诊断需求失败，请检查网页是否已挂载", "err");
    }
  } catch (e) {
    log.push("SYS", `❌ 诊断发送异常：${e}`, "err");
  }
}
/** 当前站点是否语音首选（豆包）：在发送框旁展示专属标签与语音提示 */
const voiceSite = computed(() => webchat.currentSiteInfo?.voicePreferred === true);

/** 自举打包进行中 */
const packaging = ref(false);

/** 「⋯ 更多」弹窗：低频操作收起来，340px 窄栏里标题与按钮才能保持单行 */
const moreOpen = ref(false);
function runMenu(fn: () => void | Promise<void>) {
  moreOpen.value = false;
  void fn();
}
function onDocClick() {
  if (moreOpen.value) moreOpen.value = false;
}

/** 只保留有价值的打包输出行，避免左侧日志刷屏 */
function pickPackageLine(line: string): boolean {
  return /^(Compiling|Finished|Bundling|Running|Installing|Built|error|warning|\s*-->|Info)/i.test(line);
}

async function packageSelf() {
  if (packaging.value) return;
  if (build.busy) {
    log.push("SYS", "构建进行中，请等本轮结束后再打包", "warn");
    return;
  }
  packaging.value = true;
  log.push("SYS", "📦 开始自举打包：npx tauri build（首次较慢，请勿关闭窗口）", "ok");
  try {
    const r = await api.packageSelf();
    if (r.ok) {
      log.push("BUILD", `✅ 打包完成：${r.installer ?? r.root}`, "ok");
      log.push("SYS", "安装包可直接分发；本次改动需重装后生效", "info");
    } else {
      const tail = r.tail
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
        .slice(-4)
        .join(" | ");
      log.push("BUILD", `❌ 打包失败：${tail || "未知原因"}`, "err");
    }
  } catch (e) {
    log.push("SYS", `📦 打包异常：${errMsg(e)}`, "err");
  } finally {
    packaging.value = false;
  }
}

let unlistenPackage: (() => void) | null = null;
onMounted(async () => {
  document.addEventListener("click", onDocClick);
  unlistenPackage = await onPackageLog((p) => {
    if (!packaging.value) return;
    const line = p.line.trim();
    if (!line || !pickPackageLine(line)) return;
    log.push("BUILD", line.slice(0, 180));
  });
});
onUnmounted(() => {
  document.removeEventListener("click", onDocClick);
  unlistenPackage?.();
  unlistenPackage = null;
});
</script>

<template>
  <div class="panel">
    <div class="head">
      <div class="title">
        <span>执行日志</span>
        <span class="status" :class="phase.key">
          <i class="dot" />
          {{ phase.label }}
        </span>
      </div>
      <div class="actions">
        <span class="btn-tip" :title="buildTip">
          <button
            class="btn primary"
            :disabled="!project.root || build.busy || agent.auto || !hasCode"
            @click="startBuild"
          >
            {{ build.busy ? "构建中…" : "开始构建" }}
          </button>
        </span>
        <button v-if="build.busy" class="btn danger" @click="build.cancel()">取消</button>
        <span class="more-wrap">
          <button
            class="btn more"
            :class="{ open: moreOpen }"
            :aria-expanded="moreOpen"
            aria-haspopup="menu"
            title="更多操作：打包当前项目 / 清空日志"
            @click.stop="moreOpen = !moreOpen"
          >
            ⋯
          </button>
          <div v-if="moreOpen" class="menu" role="menu" @click.stop>
            <button
              class="menu-item"
              role="menuitem"
              :disabled="packaging || build.busy"
              :title="packaging ? '打包进行中…' : '调用 npx tauri build，把平台自身打成新的安装包'"
              @click="runMenu(packageSelf)"
            >
              {{ packaging ? "📦 正在打包…" : "📦 打包当前项目" }}
            </button>
            <button class="menu-item" role="menuitem" title="清空日志" @click="runMenu(() => log.clear())">
              🧹 清空日志
            </button>
          </div>
        </span>
      </div>
    </div>

    <div class="probe">
      <button class="probe-head" type="button" @click="showInput = !showInput">
        <span class="caret" :class="{ open: showInput }">▸</span>
        <span>调试工具</span>
        <span class="probe-badge" :class="{ custom: runtime.probeInput.trim() }">
          {{ runtime.probeInput.trim() ? "已自定义输入" : "默认自动回车" }}
        </span>
      </button>
      <div v-if="showInput" class="probe-body">
        <div class="probe-desc">以下为极客调试功能，默认折叠隐藏。小白用户无需展开。</div>
        <button class="btn tool" :disabled="!agent.auto" title="发送 Hello World 到当前网页，测试 RPA 抓取 + 编译 + 探针全链路" @click="runDiagnostic">🔍 诊断环境（全链路自检）</button>
        <textarea
          v-model="runtime.probeInput"
          class="probe-input"
          rows="2"
          spellcheck="false"
          placeholder="留空 = 检测到提示后自动回车；也可填入多行，例如 1\n2\n3"
        />
        <div class="probe-foot">
          <span>探针遇到「请输入 / 按 1 / press any key」时，会把这些内容写入程序 stdin。</span>
          <button class="btn" type="button" @click="runtime.probeInput = ''">恢复自动回车</button>
        </div>
      </div>
    </div>

    <div ref="list" class="log">
      <div v-if="!log.entries.length" class="empty">
        <p>这里是平台的透明执行日志：网页提问、抓取代码、本地编译、运行测试、报错回传都会记录在这里。</p>
        <p><b>怎么开始：</b>在下方向上输入需求（平台会自动路由到最合适的模型），也可以直接在右侧网页提问；或点上方「开始构建」手动编译当前项目。</p>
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
      </div>
    </div>

    <div v-if="voiceSite" class="voice-tip">
      🎙️ 已连接豆包：可直接在右侧网页使用语音输入需求，平台会自动接管编译。
    </div>

    <div class="composer">
      <span v-if="voiceSite" class="voice-tag" title="当前站点支持语音输入">🎙️ 语音首选</span>
      <button
        class="btn shot"
        :disabled="shotBusy"
        title="截图转代码：选择本地图片（Win+Shift+S 截图后可直接保存再选），自动上传到右侧网页并让 AI 参考图片写程序"
        @click="pickAndSendImage"
      >
        {{ shotBusy ? "⏳" : "📸" }}
      </button>
      <textarea
        v-model="draft"
        class="draft"
        rows="1"
        spellcheck="false"
        placeholder="例如：用 C++ 控制台写个贪吃蛇游戏；也支持多任务排队：1. 写个计算器；2. 写个闹钟"
        :disabled="!queueActive && (agent.auto || build.busy || agent.routing)"
        @keydown.enter.exact.prevent="dispatch"
      />
      <button
        class="btn primary send"
        :disabled="!canSend"
        :title="project.root ? '' : '请先选择项目目录'"
        @click="dispatch"
      >
        {{ agent.routing ? "路由中…" : sending ? "发送中…" : queueActive ? "📥 排队" : "发送" }}
      </button>
    </div>
  </div>
</template>

<style scoped>
.panel { display: flex; flex-direction: column; height: 100%; min-width: 0; }
.head {
  flex-shrink: 0; display: flex; align-items: center; justify-content: space-between;
  flex-wrap: wrap; gap: 8px; row-gap: 6px;
  padding: 8px 12px; border-bottom: 1px solid var(--border-color); background: var(--bg-panel);
}
/* 标题和状态必须单行：面板变窄时允许整组换行，绝不能被逐字挤成竖排 */
.title { display: flex; align-items: center; gap: 8px; font-size: 12px; color: var(--text-muted); flex: 0 0 auto; white-space: nowrap; }
.status {
  display: inline-flex; align-items: center; gap: 6px;
  font-size: 11px; padding: 2px 8px; border-radius: 10px;
  background: var(--bg-elevated); color: var(--text-muted); white-space: nowrap;
}
.status .dot { width: 6px; height: 6px; border-radius: 50%; background: currentColor; flex-shrink: 0; }
.status.generating,
.status.routing,
.status.extracting,
.status.compiling,
.status.testing,
.status.repairing { color: #6ea8fe; }
.status.generating .dot,
.status.routing .dot,
.status.extracting .dot,
.status.compiling .dot,
.status.testing .dot,
.status.repairing .dot { animation: pulse 1.3s ease-in-out infinite; }
.status.routing { color: #b180d7; }
.status.extracting { color: #4ec9b0; }
.status.compiling { color: #c586c0; }
.status.testing { color: #e8b34b; }
.status.repairing { color: #e8b34b; }
.status.done { color: var(--success); }
.status.failed { color: #ff7b72; }
.status.paused { color: #e8b34b; }
@keyframes pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.35; }
}
.actions { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; margin-left: auto; }
/* disabled 按钮不触发 hover 事件，用外层 span 承载「请先选择项目目录」提示 */
.btn-tip { display: inline-flex; flex-shrink: 0; }
.btn {
  padding: 6px 12px; border-radius: 5px; font-size: 12.5px; cursor: pointer;
  white-space: nowrap; flex-shrink: 0;
  border: 1px solid var(--border-color); background: var(--bg-panel); color: var(--text-main);
}
.btn:hover:not(:disabled) { border-color: var(--accent); color: #fff; }
.btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; font-weight: 600; }
.btn.primary:hover:not(:disabled) { background: var(--accent-hover); border-color: var(--accent-hover); }
.btn.danger { background: #7a2430; border-color: #7a2430; color: #fff; }
.btn:disabled { opacity: 0.5; cursor: not-allowed; }
/* 「⋯」更多操作：低频按钮收进弹窗，窄面板里标题与主按钮保持单行 */
.more-wrap { position: relative; display: inline-flex; flex-shrink: 0; }
.btn.more { font-size: 15px; line-height: 1; padding: 4px 11px; letter-spacing: 1px; }
.btn.more.open { border-color: var(--accent); color: #fff; }
.menu {
  position: absolute; top: calc(100% + 5px); right: 0; z-index: 30;
  min-width: 168px; display: flex; flex-direction: column; gap: 1px; padding: 4px;
  background: var(--bg-elevated); border: 1px solid var(--border-color); border-radius: 6px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
}
.menu-item {
  text-align: left; white-space: nowrap; font-size: 12px; padding: 7px 10px;
  border: none; border-radius: 4px; background: transparent; color: var(--text-main); cursor: pointer;
}
.menu-item:hover:not(:disabled) { background: var(--bg-panel); color: #fff; }
.menu-item:disabled { opacity: 0.5; cursor: not-allowed; }

.probe { flex-shrink: 0; border-bottom: 1px solid var(--border-color); background: var(--bg-panel); }
.probe-head {
  display: flex; align-items: center; gap: 6px; width: 100%; padding: 5px 12px;
  border: none; background: transparent; color: var(--text-muted); font-size: 11px;
  cursor: pointer; text-align: left;
}
.probe-head:hover { color: var(--text-main); }
.caret { display: inline-block; transition: transform 0.15s ease; }
.caret.open { transform: rotate(90deg); }
.probe-badge {
  margin-left: auto; font-size: 10px; padding: 1px 7px; border-radius: 9px;
  background: var(--bg-elevated); color: var(--text-muted);
}
.probe-badge.custom { background: #14301f; color: #67d19a; }
.probe-body { padding: 0 12px 8px; }
.probe-input {
  width: 100%; box-sizing: border-box; resize: vertical; min-height: 44px; max-height: 120px;
  padding: 6px 9px; border-radius: 5px; font-size: 12px; line-height: 1.5;
  border: 1px solid var(--border-color); background: var(--bg-base); color: var(--text-main);
  font-family: Consolas, monospace;
}
.probe-input:focus { outline: none; border-color: var(--accent); }
.probe-foot {
  display: flex; align-items: center; justify-content: space-between; gap: 10px;
  margin-top: 6px; font-size: 11px; color: var(--text-muted);
}
.probe-foot .btn { padding: 3px 9px; font-size: 11px; }
.log {
  flex: 1; overflow-y: auto; padding: 10px 12px;
  font-family: "Cascadia Code", Consolas, monospace; font-size: 12px; line-height: 1.6;
}
.voice-tip {
  flex-shrink: 0;
  padding: 6px 12px;
  font-size: 11px;
  color: #ffd479;
  background: rgba(255, 193, 79, 0.10);
  border-top: 1px solid rgba(255, 193, 79, 0.22);
}
.voice-tag {
  flex-shrink: 0;
  align-self: center;
  font-size: 10px;
  padding: 1px 7px;
  border-radius: 8px;
  white-space: nowrap;
  color: #ffd479;
  background: rgba(255, 193, 79, 0.16);
  border: 1px solid rgba(255, 193, 79, 0.35);
}
.composer {
  flex-shrink: 0; display: flex; align-items: flex-end; gap: 8px;
  padding: 8px 12px; border-top: 1px solid var(--border-color); background: var(--bg-panel);
}
/* 📸 截图转代码按钮：与发送按钮同高，图标单行不换行 */
.btn.shot {
  flex-shrink: 0; height: 36px; width: 40px; padding: 0; font-size: 16px; line-height: 1;
  white-space: nowrap;
}
.draft {
  flex: 1; min-width: 0; min-height: 36px; max-height: 96px; resize: none; overflow-y: auto;
  padding: 8px 12px; border-radius: 6px; font-size: 14px; line-height: 1.5;
  border: 1px solid var(--border-color); background: var(--bg-base); color: var(--text-main);
  font-family: inherit;
}
.draft::placeholder { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.draft:focus { outline: none; border-color: var(--accent); }
.draft:disabled { opacity: 0.55; }
.send { flex-shrink: 0; height: 36px; }
.empty { color: var(--text-muted); font-family: inherit; font-size: 12.5px; line-height: 1.85; }
.empty p { margin: 0 0 10px; }
.empty b { color: var(--text-main); }
.row { display: flex; gap: 6px; align-items: flex-start; padding: 1px 0; }
.t { flex-shrink: 0; color: var(--text-muted); user-select: none; }
.tag { flex-shrink: 0; font-weight: 600; }
.tag.user { color: #6ea8fe; }
.tag.agent { color: #4ec9b0; }
.tag.web { color: #dcdcaa; }
.tag.build { color: #c586c0; }
.tag.sys { color: #ce9178; }
.tag.brain { color: #b180d7; }
.tag.router { color: #56b6c2; }
.tag.rag { color: #7cc7ff; }
.tag.debate { color: #c792ea; }
.tag.test { color: #4fc1ff; }
.tag.queue { color: #ffa657; }
.txt { flex: 1; min-width: 0; color: var(--text-main); white-space: pre-wrap; word-break: break-word; }
/* 辩论折叠面板：▼ 标题行可点击展开完整代码/审查意见 */
.fold summary { cursor: pointer; list-style: none; }
.fold summary::-webkit-details-marker { display: none; }
.fold summary:hover { color: #c792ea; }
.fold pre {
  margin: 5px 0 3px; padding: 8px 10px; max-height: 240px; overflow: auto;
  background: var(--bg-base); border: 1px solid var(--border-color); border-radius: 5px;
  font-size: 11.5px; line-height: 1.55; white-space: pre-wrap; word-break: break-all;
  color: var(--text-main);
}
.row.ok .txt { color: var(--success); }
.row.warn .txt { color: #e8b34b; }
.row.err .txt { color: #ff7b72; }
</style>
