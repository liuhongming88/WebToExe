<script setup lang="ts">
// 视频生成终端 —— 独立板块。
// 定位：本平台不内置视频运行时；这里是「依赖真相 + 出片前两道门 + 外部 CLI 渲染」的界面。
// 数据来源两种：本机手动填分镜路径，或外部客户端（文影工坊）通过 8792 /video/open 推交接单。
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import { useRouter } from "vue-router";
import { convertFileSrc } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { errMsg } from "../api/base";
import { videoApi } from "../api/modules/video";
import { videoToolsApi } from "../api/modules/videoTools";
import type { VideoToolProbe, VideoToolDone } from "../api/modules/videoTools";
import type {
  QualityGateResult,
  RenderResult,
  Scene,
  VideoDeps,
  VideoHandoff,
} from "../api/modules/video";

const router = useRouter();

const deps = ref<VideoDeps | null>(null);
const handoff = ref<VideoHandoff | null>(null);
const planPath = ref("");
const scenes = ref<Scene[]>([]);
const gate = ref<QualityGateResult | null>(null);
const rendering = ref(false);
const renderResult = ref<RenderResult | null>(null);
const status = ref("");
const statusKind = ref<"info" | "ok" | "warn" | "err">("info");

/** 输出与工作目录：默认跟着分镜文件走，用户可以改 */
const workspace = ref("");
const output = ref("");

const totalDuration = computed(() =>
  scenes.value.reduce((s, x) => s + (Number.isFinite(x.duration) ? x.duration : 0), 0),
);
const motionCount = computed(() => scenes.value.filter((s) => s.motion).length);
/** 文字类分镜（含后端约定的纯文字卡 "text"） */
const TEXT_KINDS = ["text_card", "text", "title", "hero_title", "quote", "subtitle", "lower_third"];
function isTextKind(kind: string) {
  return TEXT_KINDS.includes(kind);
}
const textCount = computed(() => scenes.value.filter((s) => isTextKind(s.kind)).length);

const depsRows = computed(() => {
  const d = deps.value;
  if (!d)
    return [] as { name: string; ok: boolean; path: string; kind: "ffmpeg" | "ffprobe" | "chrome" | null }[];
  return [
    { name: "FFmpeg", ok: !!d.ffmpeg, path: d.ffmpeg, kind: "ffmpeg" as const },
    { name: "FFprobe", ok: !!d.ffprobe, path: d.ffprobe, kind: "ffprobe" as const },
    { name: "Chrome", ok: !!d.chrome, path: d.chrome, kind: "chrome" as const },
    { name: "HyperFrames", ok: !!d.hyperframes, path: d.hyperframes, kind: null },
  ];
});

const verdictLabel = computed(() => {
  const g = gate.value;
  if (!g) return "";
  const map: Record<string, string> = {
    strong: "可直接出片",
    acceptable: "可以出片",
    revise: "建议返修",
    fail: "禁止出片",
  };
  return map[g.verdict] ?? g.verdict;
});

function say(kind: "info" | "ok" | "warn" | "err", msg: string) {
  statusKind.value = kind;
  status.value = msg;
}

const KIND_CN: Record<string, string> = {
  text: "文字卡",
  text_card: "文字卡",
  title: "标题",
  hero_title: "大标题",
  quote: "引用",
  subtitle: "字幕",
  lower_third: "人名条",
  video: "实拍",
  image: "静帧",
  chart: "图表",
  diagram: "示意",
};
function kindCn(k: string) {
  if (!k) return "未标注";
  return KIND_CN[k] ?? k;
}

function fmtSeconds(n: number) {
  if (!Number.isFinite(n) || n <= 0) return "—";
  return n >= 60 ? `${Math.floor(n / 60)}分${Math.round(n % 60)}秒` : `${n.toFixed(1)}秒`;
}

/** 从分镜路径推工程目录：scene_plan.json 就在工程目录里 */
function derivePaths(from: string) {
  const norm = from.replace(/\\/g, "/");
  const idx = norm.lastIndexOf("/");
  const dir = idx >= 0 ? norm.slice(0, idx) : "";
  if (!workspace.value) workspace.value = dir;
  if (!output.value) output.value = `${dir}/out.mp4`;
}

async function loadPlan(path: string) {
  const p = path.trim();
  if (!p) {
    say("warn", "先填分镜文件路径");
    return;
  }
  try {
    const file = await videoApi.videoLoadPlan(p);
    scenes.value = file.scenes;
    planPath.value = file.path;
    gate.value = null;
    renderResult.value = null;
    derivePaths(file.path);
    say("ok", `已载入 ${file.scenes.length} 镜，合计 ${fmtSeconds(totalDuration.value)}`);
  } catch (e) {
    say("err", `分镜读取失败：${errMsg(e)}`);
  }
}

async function refreshDeps() {
  try {
    deps.value = await videoApi.videoStatus();
    if (!deps.value.ready) {
      say("warn", `出片依赖不全：缺 ${deps.value.missing.join(" / ")}`);
    }
  } catch (e) {
    say("err", `依赖探测失败：${errMsg(e)}`);
  }
}

/** 手工指定依赖路径：本机 ffmpeg 往往不在 PATH（便携版 / 备份目录），只按 PATH 探会误判成缺 */
async function pickDep(kind: "ffmpeg" | "ffprobe" | "chrome") {
  const titleText =
    kind === "chrome" ? "选择 chrome.exe" : kind === "ffmpeg" ? "选择 ffmpeg.exe" : "选择 ffprobe.exe";
  try {
    const picked = await open({
      title: titleText,
      multiple: false,
      directory: false,
      filters: [{ name: "可执行文件", extensions: ["exe", "cmd", "bat"] }],
    });
    if (!picked) return;
    const path = typeof picked === "string" ? picked : (picked as string[])[0];
    if (!path) return;
    deps.value = await videoApi.videoSetDeps(kind, path);
    if (deps.value.ready) say("ok", "依赖已齐全，可以出片。");
    else say("warn", `已记录路径，仍缺：${deps.value.missing.join(" / ")}`);
  } catch (e) {
    say("err", `指定路径失败：${errMsg(e)}`);
  }
}

async function evaluate() {
  if (!scenes.value.length) {
    say("warn", "没有分镜可评估");
    return;
  }
  try {
    gate.value = await videoApi.videoQualityGate({
      scenes: scenes.value,
      renderRuntime: "hyperframes",
      targetDuration: Math.round(totalDuration.value),
    });
    if (gate.value.passed) {
      say("ok", `质量门通过（${gate.value.average.toFixed(1)} / 5）：${gate.value.message}`);
    } else {
      say("err", `质量门未通过：${gate.value.message}`);
    }
  } catch (e) {
    say("err", `质量门调用失败：${errMsg(e)}`);
  }
}

async function render() {
  if (rendering.value) return;
  if (!scenes.value.length) {
    say("warn", "没有分镜，不能渲染");
    return;
  }
  if (!workspace.value.trim()) {
    say("warn", "先填 hyperframes 工程目录");
    return;
  }
  // 出片前必须过门：没评估就先评估，不允许盲渲染
  if (!gate.value) {
    await evaluate();
    if (!gate.value) return;
  }
  if (!gate.value.passed) {
    say("err", "质量门未通过，先改分镜再渲染（这是本平台不许绕过的线）");
    return;
  }
  if (deps.value && !deps.value.ready) {
    say("err", `出片依赖不全：缺 ${deps.value.missing.join(" / ")}`);
    return;
  }
  rendering.value = true;
  say("info", "正在调用外部 hyperframes CLI 渲染（可能几分钟）…");
  const started = performance.now();
  try {
    // 分镜一并送过去：工程目录里没有 index.html 时后端先按分镜生成合成工程，
    // 已有工程不动。这样「出分镜 → 点渲染」就能直接出片。
    renderResult.value = await videoApi.videoRender({
      workspace: workspace.value.trim(),
      output: output.value.trim(),
      noBrowserGpu: true,
      scenes: scenes.value.map((s) => ({
        kind: s.kind,
        intent: s.intent,
        motion: s.motion,
        duration: s.duration,
        say: s.say,
      })),
      project: handoff.value?.project ?? "",
      title: handoff.value?.title ?? planPath.value.split(/[\\/]/).pop() ?? "",
    });
    const r = renderResult.value;
    if (r.ok) {
      say(
        "ok",
        `出片成功：${r.probe?.width ?? 0}×${r.probe?.height ?? 0} · ${fmtSeconds(r.probe?.duration ?? 0)} · ${r.probe?.codec ?? ""} · 耗时 ${r.elapsedSeconds.toFixed(1)}s`,
      );
    } else {
      say("err", `渲染失败：${r.error}`);
    }
  } catch (e) {
    say("err", `渲染调用失败：${errMsg(e)}`);
  } finally {
    rendering.value = false;
    console.log(`[video] 渲染往返 ${(performance.now() - started).toFixed(0)}ms`);
  }
}

async function pullHandoff() {
  try {
    const h = await videoApi.videoTakeHandoff();
    if (!h) return;
    handoff.value = h;
    say("info", `收到外部交接：${h.project || "未命名"} · ${h.title || ""}`);
    await loadPlan(h.scenePlan);
  } catch (e) {
    say("err", `取交接单失败：${errMsg(e)}`);
  }
}

/** 播放地址：本地绝对路径要转成 Tauri 资源 URL，否则 <video> 打不开 */
const videoSrc = computed(() => {
  const out = renderResult.value?.output;
  return out && renderResult.value?.ok ? convertFileSrc(out) : "";
});

// ---- 视频外部工具（C 档）：pyVideoTrans / rea-video 按钮级调用 ----
// 与内置技能（video_translate / video_reverse_engineer）互补：技能引导 agent 跑 CLI，
// 这里给人类按钮直接触发 —— 后台 spawn（§2.6 四要素）+ 进度事件 + 可取消。
const toolProbe = ref<VideoToolProbe | null>(null);
const toolRunning = ref(false);
const toolJob = ref("");
const toolLog = ref("");
const toolResult = ref<VideoToolDone | null>(null);
const toolVideoPath = ref("");
const toolOutDir = ref("");
const toolRepoPath = ref("");
const toolTargetLang = ref("en");
let unlistenToolProgress: (() => void) | null = null;
let unlistenToolDone: (() => void) | null = null;

const toolProbeRows = computed(() => toolProbe.value?.deps ?? []);

async function refreshToolsProbe() {
  try {
    toolProbe.value = await videoToolsApi.videoToolsProbe();
  } catch (e) {
    say("err", `视频工具探测失败：${errMsg(e)}`);
  }
}

async function runVideoTool(tool: "rea-video" | "pyvideotrans") {
  if (toolRunning.value) return;
  const video = toolVideoPath.value.trim();
  if (!video) {
    say("warn", "先填视频路径");
    return;
  }
  let argv: string[];
  let cwd: string | undefined;
  let outDir: string | undefined;
  if (tool === "rea-video") {
    outDir = toolOutDir.value.trim() || video.replace(/[\\/][^\\/]+$/, "") + "/out-ref";
    argv = ["rea-video", "decompose", video, "-o", outDir];
  } else {
    cwd = toolRepoPath.value.trim() || undefined;
    if (!cwd) {
      say("warn", "先填 pyVideoTrans 仓库路径（含 cli.py）");
      return;
    }
    const name = video.replace(/\\/g, "/").split("/").pop()?.replace(/\.[^.]+$/, "") || "vtv";
    argv = [
      "uv", "run", "cli.py",
      "--task", "vtv",
      "--name", `${name}_vtv`,
      "--source_language_code", "auto",
      "--target_language_code", toolTargetLang.value.trim() || "en",
    ];
  }
  toolLog.value = "";
  toolResult.value = null;
  toolRunning.value = true;
  try {
    const acc = await videoToolsApi.videoToolsRun({ tool, argv, cwd, outputDir: outDir, timeoutSec: 1800 });
    toolJob.value = acc.jobId;
    say("info", tool === "rea-video" ? "rea-video 逆向拆解已启动（后台）…" : "pyVideoTrans 翻译配音已启动（后台）…");
  } catch (e) {
    toolRunning.value = false;
    say("err", `启动失败：${errMsg(e)}`);
  }
}

async function cancelVideoTool() {
  if (!toolJob.value) return;
  try {
    await videoToolsApi.videoToolsCancel(toolJob.value);
    say("info", "已请求取消…");
  } catch (e) {
    say("err", `取消失败：${errMsg(e)}`);
  }
}

// 分镜一变，旧门作废（避免用 A 的门放行 B 的片子）
watch(scenes, () => {
  gate.value = null;
  renderResult.value = null;
});

onMounted(async () => {
  await Promise.all([refreshDeps(), pullHandoff(), refreshToolsProbe()]);
  unlistenToolProgress = await videoToolsApi.onProgress((p) => {
    if (p.jobId !== toolJob.value) return;
    toolLog.value = (toolLog.value + p.text).slice(-8000);
  });
  unlistenToolDone = await videoToolsApi.onDone((d) => {
    if (d.jobId !== toolJob.value) return;
    toolRunning.value = false;
    toolResult.value = d;
    if (d.cancelled) say("warn", "视频工具任务已取消");
    else if (d.timedOut) say("err", "视频工具任务超时");
    else if (d.ok) say("ok", `视频工具完成（exit 0）${d.outputs.length ? " · 产物：" + d.outputs.join("、") : ""}`);
    else say("err", `视频工具失败（exit ${d.exitCode ?? "?"}）`);
  });
});

onUnmounted(() => {
  unlistenToolProgress?.();
  unlistenToolDone?.();
});
</script>

<template>
  <div class="video-view">
    <header class="vtop">
      <div class="vtitle">
        <h1>视频生成终端</h1>
        <span class="badge acc">V9.3.1</span>
        <span class="badge">外部 CLI 渲染</span>
        <span class="badge gold">真人实拍质感</span>
      </div>
      <div class="vactions">
        <button class="btn" title="重新探测 ffmpeg / ffprobe / Chrome / hyperframes" @click="refreshDeps">
          重探依赖
        </button>
        <button class="btn" :disabled="!scenes.length" @click="evaluate">评估质量门</button>
        <button class="btn primary" :disabled="rendering" @click="render">
          {{ rendering ? "渲染中…" : "渲染出片" }}
        </button>
        <button class="btn ghost" @click="router.push('/')">返回工作台</button>
      </div>
    </header>

    <div class="vbody">
      <!-- 左：分镜表 -->
      <section class="pane left">
        <div class="pane-head">
          <h2>分镜表</h2>
          <span class="muted">
            {{ scenes.length }} 镜 · 运动 {{ motionCount }} · 文字卡 {{ textCount }}
          </span>
        </div>

        <div class="plan-input">
          <input v-model="planPath" placeholder="分镜文件路径，如 D:\作品\scene_plan.json" />
          <button class="btn sm" @click="loadPlan(planPath)">载入</button>
        </div>
        <p v-if="handoff" class="handoff-tip">
          来源：{{ handoff.project || "外部工程" }}{{ handoff.title ? " · " + handoff.title : "" }}
        </p>

        <div v-if="!scenes.length" class="empty">
          还没有分镜。两种来法：<br />
          ① 在文影工坊「剧本分镜」页点「生成视频」自动推过来；<br />
          ② 上面直接填 scene_plan.json 的路径。
        </div>

        <ul v-else class="shot-list">
          <li v-for="(s, i) in scenes" :key="i" class="shot">
            <div class="shot-idx">{{ String(i + 1).padStart(2, "0") }}</div>
            <div class="shot-main">
              <div class="shot-line">
                <span class="kind" :class="{ text: isTextKind(s.kind) }">
                  {{ kindCn(s.kind) }}
                </span>
                <span class="dur">{{ fmtSeconds(s.duration) }}</span>
                <span v-if="s.motion" class="mtn">运动</span>
                <span v-else class="stl">静态</span>
              </div>
              <div class="shot-intent">{{ s.intent || "（没写镜头意图）" }}</div>
              <div class="shot-say">{{ s.say || "（无旁白/字幕）" }}</div>
            </div>
          </li>
        </ul>
        <div v-if="scenes.length" class="pane-foot">合计 {{ fmtSeconds(totalDuration) }}</div>
      </section>

      <!-- 中：预览 + 时间线 + 输出 -->
      <section class="pane mid">
        <div class="pane-head"><h2>预览</h2><span class="muted">{{ planPath || "无分镜文件" }}</span></div>

        <div class="preview">
          <video v-if="videoSrc" :src="videoSrc" controls class="preview-video" />
          <div v-else class="preview-empty">
            <p>还没有成片</p>
            <p class="muted">渲染走外部 hyperframes CLI；本平台不内置视频运行时。</p>
          </div>
        </div>

        <div class="timeline" v-if="scenes.length">
          <div
            v-for="(s, i) in scenes"
            :key="i"
            class="seg"
            :class="{ moving: s.motion, text: isTextKind(s.kind) }"
            :style="{ flexGrow: Math.max(s.duration || 0.5, 0.5) }"
            :title="`镜 ${i + 1} · ${kindCn(s.kind)} · ${fmtSeconds(s.duration)}`"
          />
        </div>

        <div class="out-grid">
          <label>
            <span>工程目录</span>
            <input v-model="workspace" placeholder="含 index.html 的 hyperframes 工程" />
          </label>
          <label>
            <span>输出文件</span>
            <input v-model="output" placeholder="out.mp4 的绝对路径" />
          </label>
        </div>

        <pre v-if="renderResult && !renderResult.ok" class="log">{{ renderResult.logTail || renderResult.error }}</pre>
      </section>

      <!-- 右：质量门 + 依赖 -->
      <section class="pane right">
        <div class="card">
          <div class="pane-head"><h2>出片质量门</h2></div>
          <div v-if="!gate" class="card-empty">还没评估。点左上「评估质量门」，或用上一份评估结果。</div>
          <template v-else>
            <div class="score-row">
              <span class="score">{{ gate.average.toFixed(1) }}</span>
              <span class="score-max">/ 5</span>
              <span class="verdict" :class="gate.verdict">{{ verdictLabel }}</span>
            </div>
            <ul class="dims">
              <li v-for="d in gate.dimensions" :key="d.dimension" :title="d.reason">
                <span class="dim-name">{{ d.dimension }}</span>
                <span class="bar"><i :style="{ width: (d.score / 5) * 100 + '%' }" :class="{ hot: d.score >= 4 }" /></span>
                <span class="dim-score">{{ d.score.toFixed(1) }}</span>
              </li>
            </ul>
            <ul v-if="gate.promiseViolations.length" class="violations">
              <li v-for="(v, i) in gate.promiseViolations" :key="i" :class="v.level">
                {{ v.promise }}：承诺 {{ v.expected ? "有" : "无" }} · 实际 {{ v.actual }}（{{ v.level === "blocked" ? "拦死" : "需说明降级" }}）
              </li>
            </ul>
            <p class="gate-msg">{{ gate.message }}</p>
          </template>
        </div>

        <div class="card">
          <div class="pane-head"><h2>渲染依赖</h2></div>
          <ul class="deps">
            <li v-for="d in depsRows" :key="d.name">
              <span class="dot" :class="{ ok: d.ok }" />
              <span class="dep-name">{{ d.name }}</span>
              <span class="dep-path" :title="d.path">{{ d.ok ? "就绪" : "缺失" }}</span>
              <button
                v-if="d.kind"
                class="dep-pick"
                :title="`指定 ${d.name} 的可执行文件路径（本机不在 PATH 时用）`"
                @click="pickDep(d.kind)"
              >
                指定
              </button>
            </li>
          </ul>
          <p v-if="deps" class="dep-note">
            {{ deps.ready ? "四项齐全，可以出片。" : "缺项：" + deps.missing.join(" / ") }}
          </p>
        </div>

        <div class="card">
          <div class="pane-head">
            <h2>视频外部工具</h2>
            <button class="btn sm" title="探测 Python / FFmpeg / rea-video" @click="refreshToolsProbe">重探</button>
          </div>
          <ul class="deps">
            <li v-for="d in toolProbeRows" :key="d.name">
              <span class="dot" :class="{ ok: d.found }" />
              <span class="dep-name">{{ d.name }}</span>
              <span class="dep-path" :title="d.version || d.path">{{ d.found ? (d.version || "就绪") : "缺失" }}</span>
            </li>
          </ul>
          <p class="dep-note">
            {{ toolProbe?.readyReaVideo ? "rea-video 可立即拆解。" : toolProbe?.readyPyvideotrans ? "缺 rea-video（pip install rea-video）。" : "缺 Python 或 FFmpeg。" }}
          </p>
          <div class="tool-fields">
            <label><span>视频路径</span><input v-model="toolVideoPath" placeholder="D:\素材\demo.mp4" /></label>
            <label><span>输出目录（rea-video）</span><input v-model="toolOutDir" placeholder="默认视频同目录/out-ref" /></label>
            <label><span>pyVideoTrans 仓库</span><input v-model="toolRepoPath" placeholder="pyvideotrans 目录（含 cli.py）" /></label>
            <label><span>目标语言</span><input v-model="toolTargetLang" placeholder="en" /></label>
          </div>
          <div class="tool-row">
            <button
              class="btn sm"
              :disabled="toolRunning || !toolProbe?.readyReaVideo"
              title="rea-video decompose 逐镜头逆向"
              @click="runVideoTool('rea-video')"
            >
              rea-video 逆向拆解
            </button>
            <button
              class="btn sm"
              :disabled="toolRunning || !toolProbe?.readyPyvideotrans"
              title="uv run cli.py --task vtv 翻译配音"
              @click="runVideoTool('pyvideotrans')"
            >
              pyVideoTrans 翻译
            </button>
          </div>
          <div v-if="toolRunning" class="tool-row">
            <button class="btn sm" @click="cancelVideoTool">取消</button>
            <span class="muted">运行中…（进度见下）</span>
          </div>
          <pre v-if="toolLog" class="log tool-log">{{ toolLog }}</pre>
          <pre v-if="toolResult && !toolResult.ok" class="log tool-log err">
{{ toolResult.stderrTail || toolResult.stdoutTail }}
          </pre>
        </div>
      </section>
    </div>

    <footer class="vfoot" :class="statusKind">
      <span class="dot2" />
      <span>{{ status || "就绪" }}</span>
    </footer>
  </div>
</template>

<style scoped>
.video-view {
  display: flex;
  flex-direction: column;
  height: 100vh;
  background: var(--c-space);
  color: var(--t1);
  font-family: var(--font-sans);
  font-size: var(--fs-15);
}

.vtop {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 14px 20px;
  border-bottom: 1px solid var(--line);
  background: var(--surface-1);
}
.vtitle {
  display: flex;
  align-items: center;
  gap: 10px;
}
.vtitle h1 {
  font-size: var(--fs-20);
  font-weight: 600;
  margin: 0;
}
.badge {
  font-size: var(--fs-12);
  color: var(--t2);
  border: 1px solid var(--line);
  border-radius: var(--r-sm);
  padding: 2px 8px;
}
.badge.acc {
  color: var(--c-glow);
  border-color: var(--line-strong);
}
.badge.gold {
  color: var(--c-gold);
}
.vactions {
  display: flex;
  gap: 8px;
}
.btn {
  font: inherit;
  font-size: var(--fs-13);
  color: var(--t1);
  background: var(--surface-2);
  border: 1px solid var(--line);
  border-radius: var(--r-sm);
  padding: 7px 14px;
  cursor: pointer;
  transition: border-color var(--dur), background var(--dur);
}
.btn:hover:not(:disabled) {
  border-color: var(--line-strong);
}
.btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.btn.sm {
  padding: 5px 10px;
}
.btn.primary {
  background: color-mix(in srgb, var(--c-glow) 18%, var(--surface-2));
  border-color: var(--line-strong);
  color: var(--t1);
}
.btn.ghost {
  background: transparent;
}

.vbody {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: 400px minmax(0, 1fr) 360px;
  gap: 12px;
  padding: 12px;
}
.pane {
  display: flex;
  flex-direction: column;
  min-height: 0;
  background: var(--surface-1);
  border: 1px solid var(--line);
  border-radius: var(--r-lg);
  padding: 12px;
  overflow: hidden;
}
.pane-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 8px;
}
.pane-head h2 {
  margin: 0;
  font-size: var(--fs-15);
  font-weight: 600;
}
.muted {
  color: var(--t3);
  font-size: var(--fs-12);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.plan-input {
  display: flex;
  gap: 6px;
  margin-bottom: 8px;
}
.plan-input input,
.out-grid input {
  flex: 1;
  min-width: 0;
  font: inherit;
  font-size: var(--fs-13);
  color: var(--t1);
  background: var(--surface-2);
  border: 1px solid var(--line);
  border-radius: var(--r-sm);
  padding: 7px 10px;
}
.handoff-tip {
  margin: 0 0 8px;
  font-size: var(--fs-12);
  color: var(--c-gold);
}
.empty,
.card-empty {
  color: var(--t3);
  font-size: var(--fs-13);
  line-height: 1.8;
  padding: 12px 4px;
}

.shot-list {
  list-style: none;
  margin: 0;
  padding: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.shot {
  display: flex;
  gap: 10px;
  padding: 9px 10px;
  background: var(--surface-2);
  border: 1px solid var(--line);
  border-radius: var(--r-sm);
}
.shot-idx {
  font-family: var(--font-mono);
  font-size: var(--fs-12);
  color: var(--c-glow);
  min-width: 20px;
}
.shot-main {
  flex: 1;
  min-width: 0;
}
.shot-line {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: var(--fs-13);
}
.kind {
  color: var(--t1);
}
.kind.text {
  color: var(--c-alert);
}
.dur {
  color: var(--t3);
  font-family: var(--font-mono);
  font-size: var(--fs-12);
}
.mtn {
  color: var(--c-glow);
  font-size: var(--fs-12);
}
.stl {
  color: var(--t3);
  font-size: var(--fs-12);
}
.shot-intent {
  font-size: var(--fs-12);
  color: var(--t2);
  margin-top: 3px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.shot-say {
  font-size: var(--fs-12);
  color: var(--t3);
  margin-top: 2px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.pane-foot {
  margin-top: 8px;
  font-size: var(--fs-12);
  color: var(--t3);
}

.preview {
  aspect-ratio: 16 / 9;
  background: var(--c-space);
  border: 1px solid var(--line);
  border-radius: var(--r-sm);
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
}
.preview-video {
  width: 100%;
  height: 100%;
  object-fit: contain;
}
.preview-empty {
  text-align: center;
  color: var(--t2);
}
.preview-empty p {
  margin: 4px 0;
}

.timeline {
  display: flex;
  gap: 2px;
  margin-top: 10px;
  height: 26px;
}
.seg {
  border-radius: 3px;
  background: color-mix(in srgb, var(--c-glow) 45%, transparent);
}
.seg.moving {
  background: var(--c-glow);
}
.seg.text {
  background: color-mix(in srgb, var(--c-alert) 55%, transparent);
}

.out-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
  margin-top: 10px;
}
.out-grid label {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: var(--fs-12);
  color: var(--t2);
}
.log {
  margin: 10px 0 0;
  padding: 8px 10px;
  max-height: 160px;
  overflow: auto;
  font-family: var(--font-mono);
  font-size: var(--fs-12);
  color: var(--c-alert);
  background: var(--surface-2);
  border-radius: var(--r-sm);
  white-space: pre-wrap;
}
.tool-fields {
  display: grid;
  gap: 6px;
  margin-top: 10px;
}
.tool-fields label {
  display: flex;
  flex-direction: column;
  gap: 3px;
  font-size: var(--fs-12);
  color: var(--t2);
}
.tool-fields input {
  font: inherit;
  font-size: var(--fs-13);
  color: var(--t1);
  background: var(--surface-1);
  border: 1px solid var(--line);
  border-radius: var(--r-sm);
  padding: 5px 8px;
}
.tool-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 10px;
  flex-wrap: wrap;
}
.tool-log.err {
  color: var(--c-alert);
  border-left: 2px solid var(--c-alert);
}

.card {
  background: var(--surface-2);
  border: 1px solid var(--line);
  border-radius: var(--r-lg);
  padding: 10px 12px;
  margin-bottom: 10px;
}
.card:last-child {
  margin-bottom: 0;
}
.score-row {
  display: flex;
  align-items: baseline;
  gap: 6px;
  margin-bottom: 8px;
}
.score {
  font-size: var(--fs-26);
  font-weight: 700;
  color: var(--c-glow);
}
.score-max {
  color: var(--t3);
  font-size: var(--fs-12);
}
.verdict {
  margin-left: auto;
  font-size: var(--fs-12);
  padding: 2px 8px;
  border-radius: var(--r-sm);
  border: 1px solid var(--line);
  color: var(--t2);
}
.verdict.fail {
  color: var(--c-alert);
  border-color: color-mix(in srgb, var(--c-alert) 50%, transparent);
}
.verdict.strong,
.verdict.acceptable {
  color: var(--c-glow);
}
.dims {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.dims li {
  display: grid;
  grid-template-columns: 1fr 90px 30px;
  align-items: center;
  gap: 8px;
  font-size: var(--fs-12);
}
.dim-name {
  color: var(--t2);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.bar {
  height: 6px;
  background: var(--ink-1);
  border-radius: 3px;
  overflow: hidden;
}
.bar i {
  display: block;
  height: 100%;
  background: var(--c-glow);
}
.bar i.hot {
  background: var(--c-alert);
}
.dim-score {
  font-family: var(--font-mono);
  color: var(--t3);
  text-align: right;
}
.violations {
  list-style: none;
  margin: 10px 0 0;
  padding: 8px 10px;
  background: var(--ink-1);
  border-radius: var(--r-sm);
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: var(--fs-12);
  color: var(--c-alert);
}
.violations li.warn {
  color: var(--c-gold);
}
.gate-msg {
  margin: 10px 0 0;
  font-size: var(--fs-12);
  color: var(--t2);
  line-height: 1.6;
}

.deps {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 7px;
}
.deps li {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: var(--fs-13);
}
.dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--c-alert);
}
.dot.ok {
  background: var(--c-glow);
  box-shadow: 0 0 8px var(--c-glow);
}
.dep-name {
  min-width: 88px;
  color: var(--t1);
}
.dep-path {
  color: var(--t3);
  font-size: var(--fs-12);
}
.dep-note {
  margin: 10px 0 0;
  font-size: var(--fs-12);
  color: var(--t3);
}
/* 缺失时的手工指路按钮：只有 ffmpeg / ffprobe / chrome 三项有（hyperframes 走 openmotion 接入） */
.dep-pick {
  margin-left: auto;
  padding: 1px 8px;
  font-size: var(--fs-12);
  color: var(--t2);
  background: transparent;
  border: 1px solid var(--line-2, rgba(255, 255, 255, 0.16));
  border-radius: 6px;
  cursor: pointer;
  font-family: inherit;
}
.dep-pick:hover {
  color: var(--t1);
  border-color: var(--c-accent, #4f8cff);
}

.vfoot {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 20px;
  border-top: 1px solid var(--line);
  background: var(--surface-1);
  font-size: var(--fs-12);
  color: var(--t2);
}
.dot2 {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--c-glow);
}
.vfoot.warn {
  color: var(--c-gold);
}
.vfoot.warn .dot2 {
  background: var(--c-gold);
}
.vfoot.err {
  color: var(--c-alert);
}
.vfoot.err .dot2 {
  background: var(--c-alert);
}
.vfoot.ok {
  color: var(--t1);
}

@media (max-width: 1280px) {
  .vbody {
    grid-template-columns: 320px minmax(0, 1fr) 300px;
  }
}
</style>
