<script setup lang="ts">
// 👦 儿童模式主页：巨大的卡通输入框 + 游戏模板卡片 + 游戏大厅。
// 硬核的执行日志 / 代码预览 / 报错全部藏在这里看不到的地方，
// 出错时只给孩子看可爱话术，绝不露出红色编译错误。
import { computed, onMounted, ref, watch } from "vue";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { api, errMsg, listAllArtifacts, type Artifact } from "../../api/invoke";
import { useAgentStore } from "../../stores/agent";
import { useBuildStore } from "../../stores/build";
import { useKidmodeStore } from "../../stores/kidmode";
import { useOrchestratorStore } from "../../stores/orchestrator";
import { useProjectStore } from "../../stores/project";
import { useToastStore } from "../../stores/toast";
import { useWebchatStore } from "../../stores/webchat";
import ModeSwitch from "../common/ModeSwitch.vue";

const agent = useAgentStore();
const orchestrator = useOrchestratorStore();
const build = useBuildStore();
const kid = useKidmodeStore();
const project = useProjectStore();
const webchat = useWebchatStore();
const toast = useToastStore();

const draft = ref("");
const sending = ref(false);
const shotBusy = ref(false);

// —— 💬 语音（Web Speech API，Tauri/WebView2 原生支持）——
type SpeechRecognitionLike = {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  maxAlternatives: number;
  onresult: ((e: any) => void) | null;
  onerror: ((e: any) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
};
const speechSupported = ref(
  typeof window !== "undefined" &&
    ("webkitSpeechRecognition" in window || "SpeechRecognition" in window),
);
const listening = ref(false);
const interimText = ref(""); // 实时识别中看到的中间结果
const recognition = ref<SpeechRecognitionLike | null>(null);

function createRecognition(): SpeechRecognitionLike | null {
  const W: any = window as any;
  const Ctor = W.SpeechRecognition || W.webkitSpeechRecognition;
  if (!Ctor) return null;
  const r: SpeechRecognitionLike = new Ctor();
  r.continuous = true;
  r.interimResults = true;
  r.lang = "zh-CN";
  r.maxAlternatives = 1;
  r.onresult = (e: any) => {
    let interim = "";
    let finalAdd = "";
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const t = e.results[i][0].transcript;
      if (e.results[i].isFinal) finalAdd += t;
      else interim += t;
    }
    if (finalAdd) {
      draft.value = (draft.value + finalAdd).trim();
      interimText.value = "";
    } else {
      interimText.value = interim;
    }
  };
  r.onerror = (e: any) => {
    console.warn("语音识别错误", e?.error);
    listening.value = false;
    interimText.value = "";
    toast.push("语音识别出了点小问题，请直接打字试试～", 3000);
  };
  r.onend = () => {
    listening.value = false;
    interimText.value = "";
  };
  return r;
}

/** 点一下开始/停止录音：直接用 Web Speech API，结果填入输入框 */
function toggleVoice() {
  if (!speechSupported.value) {
    toast.push("这个系统暂时不支持语音识别，请打字告诉我吧～", 3500);
    return;
  }
  if (listening.value) {
    recognition.value?.stop();
    return;
  }
  if (!recognition.value) recognition.value = createRecognition();
  if (!recognition.value) {
    toast.push("语音功能没准备好，请再试一次～");
    return;
  }
  try {
    interimText.value = "";
    recognition.value.start();
    listening.value = true;
  } catch (e) {
    // 可能是前一次还没完全 stop
    recognition.value.stop();
    setTimeout(() => {
      try {
        recognition.value?.start();
        listening.value = true;
      } catch {
        toast.push("语音启动失败，请重试～");
      }
    }, 250);
  }
}

// —— 📸 选张图（复用现有 sendWebImage；儿童模式下自动恢复/隐藏 Webview）——
async function pickAndSendImage() {
  if (shotBusy.value) return;
  shotBusy.value = true;
  let needHideAgain = false;
  try {
    const path = await api.pickImage();
    if (!path) return;
    // 儿童模式下 Webview 被硬隐藏到屏幕外；选好图后临时拉回来注入图片
    if (!webchat.mounted || kid.enabled) {
      needHideAgain = kid.enabled && webchat.mounted;
      await webchat.restoreWebview();
      // 等 Webview 真的可见、DOM 能接收注入脚本
      await new Promise((r) => setTimeout(r, 350));
      if (!webchat.mounted) {
        const err = await webchat.attach();
        if (err) return;
      }
    }
    await api.sendWebImage(path, "请参考这张图片，帮我写一个对应的、好玩的小游戏程序。");
    toast.push("✅ 图片已发给 AI 叔叔，正在帮你做游戏…");
  } catch (e) {
    toast.push("发图片时出了点小问题，请再试一次～", 3000);
    console.warn("sendWebImage failed", errMsg(e));
  } finally {
    // 如果之前因为儿童模式拉回来了，用完立刻藏好
    if (needHideAgain) {
      void webchat.hardHideWebview();
    }
    shotBusy.value = false;
  }
}

/** 🎁 体验通道：网页未登录时，临时走副大脑 API 直接生成（每天限 3 次） */
const TRIAL_KEY = "webtoexe.kidmode.trial";
const TRIAL_LIMIT = 3;
const trialBusy = ref(false);
const trialUsed = ref(0);

function trialCountToday(): number {
  try {
    const raw = JSON.parse(localStorage.getItem(TRIAL_KEY) || "{}") as { date?: string; count?: number };
    const today = new Date().toISOString().slice(0, 10);
    return raw.date === today ? (raw.count ?? 0) : 0;
  } catch {
    return 0;
  }
}
onMounted(() => {
  trialUsed.value = trialCountToday();
});

/** 体验按钮可见：网页桥接未就绪（未登录/未挂载）时才出现 */
const showTrial = computed(() => !agent.webReady);

async function trial() {
  if (trialBusy.value) return;
  if (!draft.value.trim()) {
    toast.push("先在上方告诉我你想做什么游戏哦～");
    return;
  }
  if (trialUsed.value >= TRIAL_LIMIT) {
    toast.push(`今日体验次数用完啦（每天限 ${TRIAL_LIMIT} 次）——请家长登录网页版，就能无限次玩！`, 6000);
    return;
  }
  if (!project.root) {
    const ok = await project.ensureAuto(draft.value.trim());
    if (!ok) return;
  }
  // 体验通道依赖副大脑 API 配置（设置页「副大脑 → 高级设置」里启用 API 兜底）
  const cfg = await api.getBrainConfig().catch(() => null);
  if (!cfg?.apiFallback?.enabled) {
    toast.push("家长请先在「设置 → 副大脑 → 高级设置 → API 兜底生成」里启用兜底，或登录网页版（免费无限次）", 6000);
    return;
  }
  trialBusy.value = true;
  try {
    agent.apiFallbackEnabled = true; // 配置已确认启用，直接放行
    const ok = await agent.fallbackToApi(draft.value.trim(), "🎁 官方体验通道");
    if (ok) {
      const today = new Date().toISOString().slice(0, 10);
      trialUsed.value += 1;
      localStorage.setItem(TRIAL_KEY, JSON.stringify({ date: today, count: trialUsed.value }));
      draft.value = "";
      toast.push(`🎁 本次使用了官方体验通道，每天限 ${TRIAL_LIMIT} 次（今日已用 ${trialUsed.value} 次）`);
    } else {
      toast.push("体验通道暂时不可用，请家长登录网页版");
    }
  } finally {
    trialBusy.value = false;
  }
}

/** 游戏模板卡片：点击自动填进输入框，再点🚀就能变出来 */
const TEMPLATES = [
  {
    icon: "🔢",
    title: "猜数字",
    prompt:
      "做一个可爱的猜数字小游戏：电脑随机想一个 1~100 的数字，我点数字键盘来猜，" +
      "电脑提示「大了」或「小了」，猜对了弹出彩纸祝贺弹窗并显示猜了几次。要马卡龙果冻风、大按钮、大字体。",
  },
  {
    icon: "🐹",
    title: "打地鼠",
    prompt:
      "做一个打地鼠小游戏：3×3 共 9 个洞，地鼠随机从洞里弹出来，" +
      "鼠标点击打中得 1 分并播放清脆音效，30 秒倒计时结束后显示总分和重新开始按钮。草地和地洞用 CSS 绘制，不要图片素材。",
  },
  {
    icon: "🐍",
    title: "贪吃蛇",
    prompt:
      "做一个贪吃蛇小游戏：屏幕上的方向按钮控制小蛇移动，吃到食物身体变长、加 10 分，" +
      "撞墙或撞到自己就结束并显示得分，可以点重新开始。蛇和食物用圆角色块绘制，马卡龙配色。",
  },
  {
    icon: "➕",
    title: "算数大挑战",
    prompt:
      "做一个算数大挑战游戏：随机出 10 道 100 以内的加减法题，" +
      "我点数字按钮写答案，答对加 10 分并播放欢呼音效，最后显示总分和一句夸奖我的话。界面要彩色果冻风、大字体。",
  },
];

/** 当前产物列表（游戏大厅数据源）：按修改时间倒序，最新的在最前 */
const artifacts = ref<Artifact[]>([]);

async function refreshArtifacts() {
  try {
    // 每个游戏都是独立项目：汇总「当前项目 + 最近项目」的全部产物，游戏大厅才显示完整
    artifacts.value = await listAllArtifacts(project.root);
  } catch {
    artifacts.value = [];
  }
}

onMounted(refreshArtifacts);
watch(() => project.root, refreshArtifacts);
// 构建成功：刷新游戏大厅，让刚出炉的游戏立刻出现
watch(
  () => build.done,
  (d) => {
    if (d?.ok) void refreshArtifacts();
  },
);

/** 忙碌中：路由 / 生成 / 编译 / 测试任意阶段都算 */
const busy = computed(
  () =>
    sending.value ||
    agent.routing ||
    agent.extracting ||
    build.busy ||
    agent.phase === "waiting" ||
    agent.phase === "compiling" ||
    agent.phase === "testing",
);
/** 修复中：AI 写错字了正在重写（冷却回传阶段） */
const repairing = computed(
  () => agent.squashing || agent.phase === "cooldown",
);

/** 抬头这句话随状态切换：没做完 → 引导许愿；做完了 → 引导去游戏大厅 */
const askText = computed(() =>
  agent.phase === "success" || build.stage === "done"
    ? "游戏做好啦！快去下面的游戏大厅点开玩吧！"
    : "今天你有什么奇思妙想和愿望需要我帮你实现呀？",
);

const canSend = computed(() => Boolean(draft.value.trim()) && !busy.value && !repairing.value);

/** 🚀 变出游戏：套用现有主循环（路由 → 网页生成 → RPA 抓取 → 编译 → 探针） */
async function dispatch() {
  if (!canSend.value) return;
  // 游戏要有个家：没有目录时平台自动建一个，不再弹系统对话框
  if (!project.root) {
    const ok = await project.ensureAuto(draft.value.trim());
    if (!ok) {
      toast.push("项目目录创建失败，请家长点左侧「切换项目」手动选一下哦~");
      return;
    }
  }
  sending.value = true;
  try {
    const ok = await orchestrator.dispatch(draft.value.trim());
    if (ok) draft.value = "";
  } finally {
    sending.value = false;
  }
}



/** ▶ 开始玩：先真正启动 dist/ 下的 exe，成功后再最小化主窗口把屏幕让给游戏 */
const launching = ref("");
async function play(a: Artifact) {
  const root = a.root ?? project.root;
  if (!root || launching.value) return;
  launching.value = a.path;
  try {
    await api.runArtifact(root, a.path);
    try {
      await getCurrentWindow().minimize();
    } catch {
      // 极少数环境不允许最小化：不影响游戏启动
    }
  } catch (e) {
    // 启动失败要给孩子看得见的反馈，而不是「点了没反应」
    toast.push("哎呀，这个游戏没打开，请再点一下试试～", 3000);
    console.warn("启动游戏失败", errMsg(e));
  } finally {
    launching.value = "";
  }
}

function fmtSize(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.round(bytes / 1024)} KB`;
}
</script>

<template>
  <div class="kid-home">
    <div class="hero">
      <h1 class="hello">你好呀！👋</h1>
      <p class="ask" :class="{ done: agent.phase === 'success' || build.stage === 'done' }">{{ askText }}</p>

      <textarea
        v-model="draft"
        class="big-input"
        rows="3"
        spellcheck="false"
        placeholder="把想法说给我听，比如：我想要一个打地鼠游戏！"
        :disabled="busy || repairing"
        @keydown.enter.exact.prevent="dispatch"
      />

      <div class="big-actions">
        <button
          class="big-btn voice"
          :class="{ recording: listening }"
          :title="speechSupported ? (listening ? '点我停止录音' : '点我开始说话') : '当前环境不支持语音识别，请打字'"
          @click="toggleVoice"
        >
          <span v-if="listening">🔴 录音中…</span>
          <span v-else-if="speechSupported">💬 语音说话</span>
          <span v-else>💬 语音（暂不支持）</span>
        </button>
        <button class="big-btn photo" :disabled="shotBusy" title="选一张本地图片让 AI 参考" @click="pickAndSendImage">
          {{ shotBusy ? "⏳ 发送中" : "📸 选张图" }}
        </button>
        <button class="big-btn go" :disabled="!canSend" title="让 AI 把想法变成游戏" @click="dispatch">
          {{ busy ? (sending ? "⏳ 正在准备…" : "⏳ 制作中…") : "🚀 变出游戏" }}
        </button>
        <button
          v-if="showTrial"
          class="big-btn trial"
          :disabled="trialBusy"
          :title="`网页未登录时的体验通道，每天限 ${TRIAL_LIMIT} 次（今日已用 ${trialUsed} 次）`"
          @click="trial"
        >
          {{ trialBusy ? "⏳ 生成中…" : "🎁 体验点我" }}
        </button>
        <!-- 三态模式切换：👦 儿童 / 🛠 专业 / 🚀 开发者 -->
        <div class="kid-seg-wrap">
          <ModeSwitch tone="light" />
        </div>
      </div>

      <p v-if="showTrial" class="trial-hint">
        🎁 网页还没登录？点「体验点我」直接用官方通道生成（每天限 {{ TRIAL_LIMIT }} 次，今日已用 {{ trialUsed }} 次）。登录网页版即可免费无限次！
      </p>

      <p v-if="interimText" class="interim-hint">
        🎙️ 听到你说：<em>{{ interimText }}</em>（说完点一下按钮就会自动停下）
      </p>

      <p v-if="speechSupported && !listening && !draft.trim()" class="trial-hint" style="margin-top:10px">
        💡 小提示：可以点"语音说话"，直接对着麦克风说出你的想法哦～
      </p>
    </div>

    <div class="templates">
      <p class="sec-title">不知道做什么？点一个试试！</p>
      <div class="cards">
        <button
          v-for="t in TEMPLATES"
          :key="t.title"
          class="tpl-card"
          :disabled="busy || repairing"
          @click="draft = t.prompt"
        >
          <span class="t-icon">{{ t.icon }}</span>
          <span class="t-title">{{ t.title }}</span>
        </button>
      </div>
    </div>

    <div v-if="artifacts.length" class="hall">
      <p class="sec-title">🎮 游戏大厅</p>
      <div class="games">
        <div v-for="a in artifacts" :key="a.path" class="game-card" title="点一下就能玩" @click="play(a)">
          <span class="g-icon">🎮</span>
          <span class="g-name" :title="a.path">{{ a.name.replace(/\.exe$/i, "") }}</span>
          <span class="g-size">{{ fmtSize(a.bytes) }}</span>
          <button class="play-btn" :disabled="Boolean(launching)" @click.stop="play(a)">
            {{ launching === a.path ? "⏳ 启动中" : "▶ 开始玩" }}
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* 儿童模式专属配色：明亮渐变 + 超大圆角，和大人模式的暗色工具风彻底区分 */
.kid-home {
  height: 100%; overflow-y: auto;
  padding: 28px 32px 40px;
  background: linear-gradient(160deg, #fff7e6 0%, #ffeef5 45%, #e8f4ff 100%);
  color: #3a3040;
}
/* 占满窗口宽度：孩子模式下内容不再挤在中间一条窄柱里 */
.hero { width: 100%; margin: 0 auto; text-align: center; }
.hello { margin: 0; font-size: 34px; font-weight: 800; color: #ff6b9d; }
.ask { margin: 8px 0 16px; font-size: 19px; font-weight: 600; color: #5a4a6a; }
.ask.done { color: #2fb344; }

.big-input {
  width: 100%; box-sizing: border-box; resize: none;
  padding: 16px 20px; border-radius: 22px;
  border: 3px solid #ffd1e3; background: #ffffff;
  font-size: 17px; line-height: 1.6; color: #3a3a4a;
  box-shadow: 0 4px 18px rgba(255, 107, 157, 0.14);
}
.big-input:focus { outline: none; border-color: #ff8fb5; box-shadow: 0 4px 22px rgba(255, 107, 157, 0.28); }
.big-input:disabled { opacity: 0.6; }
.big-input::placeholder { color: #b9a8c9; }

/* 按钮均分整行宽度，和输入框对齐撑满窗口 */
.big-actions { display: flex; gap: 14px; margin-top: 18px; flex-wrap: wrap; }
/* 模式切换：作为工具栏里的小胶囊，不抢孩子的主要操作按钮 */
.kid-seg-wrap { flex: 0 0 auto; display: flex; align-items: center; justify-content: center; }
.big-btn {
  flex: 1 1 0; min-width: 140px;
  display: inline-flex; align-items: center; justify-content: center;
  padding: 14px 26px; border-radius: 999px; border: none; cursor: pointer;
  font-size: 17px; font-weight: 700; color: #fff;
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.12);
  transition: transform 0.12s ease;
}
.big-btn:hover:not(:disabled) { transform: scale(1.06); }
.big-btn:disabled { opacity: 0.55; cursor: not-allowed; }
.big-btn.voice { background: linear-gradient(135deg, #4dabff, #3b8beb); }
.big-btn.voice.recording {
  background: linear-gradient(135deg, #ff6b6b, #e03131);
  animation: pulse-rec 1.2s ease-in-out infinite;
}
@keyframes pulse-rec {
  0%, 100% { box-shadow: 0 4px 12px rgba(224, 49, 49, 0.45); transform: scale(1); }
  50%      { box-shadow: 0 4px 22px rgba(224, 49, 49, 0.85); transform: scale(1.04); }
}
.big-btn.photo { background: linear-gradient(135deg, #ffa94d, #ff8c42); }
.big-btn.go { background: linear-gradient(135deg, #51cf66, #2fb344); font-size: 19px; padding: 14px 34px; }
.big-btn.trial { background: linear-gradient(135deg, #b197fc, #845ef7); }
.trial-hint {
  margin: 12px auto 0; max-width: 520px;
  font-size: 13px; color: #7048a8; line-height: 1.7;
}

.interim-hint {
  margin: 12px auto 0; max-width: 520px;
  padding: 10px 16px; border-radius: 14px;
  background: linear-gradient(135deg, #d0ebff, #a5d8ff);
  border: 2px solid #74c0fc;
  font-size: 14px; color: #1864ab; line-height: 1.6;
  text-align: center;
}
.interim-hint em {
  font-style: normal; font-weight: 700;
  color: #0c3c78; text-decoration: underline;
}

.sec-title { font-size: 16px; font-weight: 700; color: #8a6d9d; margin: 0 0 10px; }
.templates { width: 100%; margin: 18px auto 0; }
.cards { display: grid; grid-template-columns: repeat(4, 1fr); gap: 12px; }
.tpl-card {
  display: flex; flex-direction: column; align-items: center; gap: 8px;
  padding: 18px 10px; border-radius: 20px; cursor: pointer;
  border: 3px solid #ffe3ef; background: #ffffff;
  box-shadow: 0 3px 10px rgba(255, 107, 157, 0.10);
  transition: transform 0.12s ease, border-color 0.12s ease;
}
.tpl-card:hover:not(:disabled) { transform: translateY(-3px); border-color: #ff8fb5; }
.tpl-card:disabled { opacity: 0.55; cursor: not-allowed; }
.t-icon { font-size: 34px; }
.t-title { font-size: 15px; font-weight: 700; color: #5a4a6a; }

.hall { width: 100%; margin: 20px auto 0; }
.games { display: grid; grid-template-columns: repeat(auto-fill, minmax(160px, 1fr)); gap: 14px; }
.game-card {
  display: flex; flex-direction: column; align-items: center; gap: 6px;
  padding: 14px 10px 12px; border-radius: 18px; cursor: pointer;
  background: #ffffff; border: 3px solid #d8ebff;
  box-shadow: 0 4px 14px rgba(77, 171, 255, 0.12);
  transition: transform 0.12s ease, border-color 0.12s ease;
}
.game-card:hover { transform: translateY(-3px); border-color: #74c0fc; }
.g-icon { font-size: 26px; }
/* 名字完整显示：不截断、不省略，长名字自动换行 */
.g-name {
  font-size: 14px; font-weight: 700; color: #3a4a6a;
  max-width: 100%; text-align: center; line-height: 1.35; word-break: break-all;
}
.g-size { font-size: 11px; color: #9aa8bd; }
.play-btn {
  margin-top: 6px; padding: 10px 22px; border-radius: 999px; border: none; cursor: pointer;
  font-size: 15px; font-weight: 800; color: #fff;
  background: linear-gradient(135deg, #51cf66, #2fb344);
  box-shadow: 0 3px 10px rgba(47, 179, 68, 0.3);
  transition: transform 0.12s ease;
}
.play-btn:hover:not(:disabled) { transform: scale(1.08); }
.play-btn:disabled { opacity: 0.6; cursor: not-allowed; }

@media (max-width: 720px) {
  .cards { grid-template-columns: repeat(2, 1fr); }
}
</style>
