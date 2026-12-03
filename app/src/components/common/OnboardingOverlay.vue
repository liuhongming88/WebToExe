<script setup lang="ts">
// 首次启动智能引导蒙层：只盖住右侧代码区（中间 AI 网页必须露出，否则没法登录）。
// 三段式登录：打开软件默认停在豆包（语音首选）→「千问」→「DeepSeek」→「登录完成」→
// 蒙层消失并弹出欢迎提示。2026-11-21 口径更新：登录是**可选**的，多站点只为让主脑多了几条
// 可用通道（各站点强项不同）；不想登账号的人可直接「跳过，先用免费池」，靠内置免费算力 +
// 主脑照样开工，之后随时从控制坞「⋯更多」补登。
//
// V8.0 全局状态管理：visible 不再由组件本地 ref 判定，改读 layout.onboardVisible（全局）。
// V8.4.44：不再与开发者模式互斥——开机固定落开发者终端，引导卡改为浮层覆盖在终端之上，
// 否则首次安装永远看不到引导。
//
// V8.4.27 智能体命名：首次安装引导第一步加「给智能体大脑起个名字」输入框（可选，
// 留空默认 WebToExeLhm），写 agentName store，ConsolePanel / 设置页 / 关于面板 同步。
import { computed, onMounted, ref, watch } from "vue";
import { useThemeStore } from "../../stores/theme";
import { useWebchatStore } from "../../stores/webchat";
import { useToastStore } from "../../stores/toast";
import { useLayoutStore } from "../../stores/layout";
import { useAgentNameStore, DEFAULT_AGENT_NAME } from "../../stores/agentName";
import { useProfileStore } from "../../stores/profile";
import { useKidmodeStore } from "../../stores/kidmode";
import { useSkillsStore } from "../../stores/skills";
import { runProfileDetect, type DetectResult } from "../../utils/profileDetect";

/** 画像选项常量（与 profile store 对齐） */
const AGE_OPTIONS = [
  { label: "10 岁以下", value: "0-9" },
  { label: "10-17 岁", value: "10-17" },
  { label: "18-30 岁", value: "18-30" },
  { label: "31-60 岁", value: "31-60" },
  { label: "60 岁以上", value: "60+" },
] as const;
const ROLE_OPTIONS = [
  { label: "学生", value: "student" },
  { label: "开发者", value: "developer" },
  { label: "职场人士", value: "professional" },
  { label: "休闲使用", value: "casual" },
] as const;
const USAGE_OPTIONS = [
  { label: "玩 / 娱乐", value: "play" },
  { label: "学习", value: "learn" },
  { label: "做游戏", value: "game_dev" },
  { label: "做软件", value: "software_dev" },
  { label: "编程", value: "coding" },
] as const;
const PLATFORM_OPTIONS = [
  { label: "网页", value: "web" },
  { label: "桌面", value: "desktop" },
  { label: "手机", value: "mobile" },
] as const;

const STEPS = [
  { id: "doubao", name: "豆包", role: "日常对话 · 语音首选" },
  { id: "tongyi", name: "千问", role: "前端样式 · 交互原型" },
  { id: "deepseek", name: "DeepSeek", role: "复杂逻辑 · C++ 主生成" },
] as const;

const layout = useLayoutStore();
const webchat = useWebchatStore();
const toast = useToastStore();
const theme = useThemeStore();
const agentName = useAgentNameStore();
const profile = useProfileStore();
const kidmode = useKidmodeStore();
const skills = useSkillsStore();
const stepIndex = ref(0);
const busy = ref(false);

/** 智能体命名输入框（可选，留空默认） */
const nameInput = ref(agentName.displayName === DEFAULT_AGENT_NAME ? "" : agentName.displayName);

/** 画像问答输入框（可选，留空跳过；保存时写 profile store） */
const profileAge = ref(profile.profile.age ?? "");
const profileRole = ref(profile.profile.role ?? "");
const profileUsage = ref(profile.profile.usage ?? "");
const profilePlatform = ref(profile.profile.platform ?? "");

/** 画像检测结果（保存后展示） */
const detectResults = ref<DetectResult[]>([]);
const detectRunning = ref(false);

/** 全局可见性：只看「引导未完成」。
 *  旧版与开发者模式互斥（dev 里直接不显示），但 V8.4.44 起开机就落开发者终端，
 *  互斥会让首次安装永远引导不了——改为引导卡作为浮层覆盖在终端之上。 */
const visible = computed(() => layout.onboardVisible);

const current = computed(() => STEPS[stepIndex.value]);
const isLast = computed(() => stepIndex.value === STEPS.length - 1);
/** 最后一步显示「登录完成」，其余显示「我已登录 <当前>，下一步」——
 *  与上方 tip「请先在中间登录 <当前>」严格对齐，消除「登 DeepSeek 还是登豆包」的认知错乱 */
const buttonText = computed(() =>
  isLast.value ? "✅ 登录完成" : `我已登录 ${current.value.name}，下一步`,
);

/** 保存智能体命名（点「登录完成」时触发，留空则不写，保持默认） */
function saveAgentName() {
  const clean = nameInput.value.trim();
  if (clean) {
    agentName.set(clean);
    toast.push(`智能体大脑已命名为「${clean}」`, 4000);
  }
}

/** 按画像应用默认推荐（可改，不强制；用户后续可在设置页调整） */
async function applyProfileDefaults() {
  const mode = profile.mode;
  // 儿童画像 → 自动开儿童模式 + 锁 kid_game_ui 技能
  if (mode === "kid" && !kidmode.enabled) {
    await kidmode.set(true);
    toast.push("已为你开启儿童极简模式（马卡龙配色 H5 游戏）", 5000);
  }
  // 开发者画像 → 推荐技能（不自动切换，只在设置页显示推荐）
  if (mode === "professional") {
    const recSkills = profile.skills;
    if (recSkills.length > 0) {
      toast.push(`推荐技能：${recSkills.join("、")}（可在技能中心查看）`, 5000);
    }
  }
  // 学生画像 → 推荐入门技能
  if (mode === "guide") {
    const recSkills = profile.skills;
    if (recSkills.length > 0) {
      toast.push(`推荐入门技能：${recSkills.join("、")}（可在技能中心查看）`, 5000);
    }
  }
}

/** 保存用户画像 + 触发针对性环境检测 + 应用默认推荐 */
async function saveProfile() {
  detectRunning.value = true;
  profile.update({
    age: profileAge.value || null,
    role: profileRole.value || null,
    usage: profileUsage.value || null,
    platform: profilePlatform.value || null,
  });
  profile.markDone();
  await profile.save();
  // 按画像执行针对性检测（3-5 项，10 秒内完成）
  try {
    detectResults.value = await runProfileDetect(profile.profile);
  } catch {
    detectResults.value = [];
  }
  // 按画像应用默认推荐（可改，不强制）
  try {
    await applyProfileDefaults();
  } catch {
    /* 默认推荐失败不阻塞主流程 */
  }
  detectRunning.value = false;
  if (profile.isDone && detectResults.value.length > 0) {
    const okCount = detectResults.value.filter((r) => r.state === "ok").length;
    const warnCount = detectResults.value.filter((r) => r.state === "warn").length;
    const failCount = detectResults.value.filter((r) => r.state === "fail").length;
    if (failCount > 0) {
      toast.push(`环境检测：${failCount} 项需处理，请查看下方建议`, 6000);
    } else if (warnCount > 0) {
      toast.push(`环境检测：${warnCount} 项需关注，建议处理`, 6000);
    } else {
      toast.push(`环境检测：${okCount} 项全部就绪 ✓`, 4000);
    }
  }
}

/** 推荐模式 → 人类可读标签 */
function modeLabel(m: "kid" | "professional" | "guide"): string {
  return m === "kid" ? "儿童极简模式" : m === "professional" ? "专业开发模式" : "引导入门模式";
}

// 引导浮层打开时隐藏右侧原生网页：原生 Webview 永远盖在 HTML 之上，
// 不收起会被它截断/压住（z-index 无效），用户看到的就是「引导被切成两半」。
watch(visible, (v) => void webchat.setOverlay(v), { immediate: true });

onMounted(async () => {
  if (!visible.value) return;
  // 打开软件默认登录豆包（默认站点）
  await webchat.ensureSites();
  if (webchat.currentSite && webchat.currentSite !== STEPS[0].id) {
    await webchat.switchSite(STEPS[0].id);
  }
});

async function next() {
  if (busy.value) return;
  if (!isLast.value) {
    const target = STEPS[stepIndex.value + 1];
    busy.value = true;
    const err = await webchat.switchSite(target.id);
    busy.value = false;
    if (err) {
      toast.push(`切换到${target.name}失败：${err}`);
      return;
    }
    stepIndex.value += 1;
    return;
  }
  // 保存智能体命名（留空则不写，保持默认）
  saveAgentName();
  // 保存用户画像（留空则跳过该字段；完成后触发针对性检测 + 默认推荐）
  await saveProfile();
  // 全局完成：写 localStorage + 关闭遮罩（走 store，不再本地散落）
  layout.markOnboardDone();
  // 蒙层存在期间可能污染 CSS 变量：消失前强制重新挂一遍主题，确保专业模式样式干净
  theme.refresh();
  // 右侧自动加载默认网页（幂等：已挂载则直接返回）
  await webchat.attach();
  toast.push("登录完成，奇思妙想和愿望我都可以帮你实现！", 6000);
}

/** 跳过网页登录：不切站点、不要求账号，直接带着免费池 + 主脑开工。
 *  画像/命名照存（推荐与环境检测仍有用），只是不做三站点登录这一步。 */
async function skipLogin() {
  if (busy.value) return;
  busy.value = true;
  try {
    saveAgentName();
    await saveProfile();
    layout.markOnboardDone();
    theme.refresh();
    await webchat.attach();
    toast.push("已跳过网页登录：先用免费算力池开工，随时可在控制坞「⋯更多」里登录", 6000);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div v-if="visible" class="onboard">
    <div class="card">
      <div class="emoji">👋</div>
      <h2>欢迎使用 {{ agentName.label }}！</h2>
      <div class="release-badge">V9.2 · 内嵌终端 · 逐块 Diff · 离线构建 · 插件安全</div>
      <!-- 智能体命名输入框（可选，留空默认） -->
      <div class="name-row">
        <label class="name-label">给智能体大脑起个名字（可选）</label>
        <input
          v-model="nameInput"
          class="name-input"
          type="text"
          placeholder="默认 WebToExeLhm"
          maxlength="20"
        />
      </div>
      <!-- 用户画像问答（可选，留空跳过；保存时写 profile store → 针对性检测 + 默认推荐） -->
      <div class="profile-section">
        <div class="profile-title">📋 告诉我你更多，我推荐更准</div>
        <div class="profile-grid">
          <div class="profile-item">
            <label class="profile-label">你多大？</label>
            <select v-model="profileAge" class="profile-select">
              <option value="">跳过</option>
              <option v-for="o in AGE_OPTIONS" :key="o.value" :value="o.value">{{ o.label }}</option>
            </select>
          </div>
          <div class="profile-item">
            <label class="profile-label">你的身份？</label>
            <select v-model="profileRole" class="profile-select">
              <option value="">跳过</option>
              <option v-for="o in ROLE_OPTIONS" :key="o.value" :value="o.value">{{ o.label }}</option>
            </select>
          </div>
          <div class="profile-item">
            <label class="profile-label">主要拿来干什么？</label>
            <select v-model="profileUsage" class="profile-select">
              <option value="">跳过</option>
              <option v-for="o in USAGE_OPTIONS" :key="o.value" :value="o.value">{{ o.label }}</option>
            </select>
          </div>
          <div class="profile-item">
            <label class="profile-label">主要在哪用？</label>
            <select v-model="profilePlatform" class="profile-select">
              <option value="">跳过</option>
              <option v-for="o in PLATFORM_OPTIONS" :key="o.value" :value="o.value">{{ o.label }}</option>
            </select>
          </div>
        </div>
      </div>
      <!-- 画像检测结果（检测完成后展示） -->
      <div v-if="detectResults.length > 0" class="detect-section">
        <div class="detect-title">🔍 环境检测结果</div>
        <div class="detect-list">
          <div v-for="r in detectResults" :key="r.id" class="detect-row" :class="r.state">
            <span class="detect-icon">
              {{ r.state === "ok" ? "✅" : r.state === "warn" ? "⚠️" : r.state === "fail" ? "❌" : "⏭️" }}
            </span>
            <div class="detect-main">
              <div class="detect-label">{{ r.label }}</div>
              <div v-if="r.detail" class="detect-detail">{{ r.detail }}</div>
              <div v-if="r.advice" class="detect-advice">{{ r.advice }}</div>
            </div>
          </div>
        </div>
      </div>
      <p class="tip">
        <template v-if="stepIndex === 0">
          中间已打开 <b>{{ current.name }}</b>（{{ current.role }}）<br />
          登录是<b>可选</b>的：现在不登也能用免费算力池 + 主脑开工<br />
          想全用上，继续登千问与 DeepSeek（三站点可随时在控制坞「⋯更多」切换）
        </template>
        <template v-else>
          中间已切换到 <b>{{ current.name }}</b>（{{ current.role }}）<br />
          登完点下一步；不想登就点「跳过，先用免费池」
        </template>
      </p>
      <div class="btn-row">
        <button class="done" :disabled="busy" @click="next">{{ buttonText }}</button>
        <button class="skip" :disabled="busy" @click="skipLogin">跳过，先用免费池</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* 挂在「中栏」里：水平居中于软件中间，垂直落在开机视频下方；
   z-index 低于开机视频（10），且整层不拦截鼠标（只有卡片本身可点），
   用户能一边看引导一边操作中间的登录页。 */
.onboard {
  position: absolute; inset: 0; z-index: 5;
  pointer-events: none;
  display: flex; align-items: flex-end; justify-content: center;
  padding: 0 24px 96px;
}
.card {
  pointer-events: auto;
  text-align: center; padding: 28px 40px;
  background: var(--bg-panel); border: 1px solid var(--border-color);
  border-radius: 20px; box-shadow: 0 16px 48px rgba(0, 0, 0, 0.5);
  /* 引导内容较长：限高 + 内部滚动，防止窗口较矮时顶部 emoji/标题跑出屏幕 */
  max-height: calc(100vh - 112px);
  overflow-y: auto;
}
.emoji { font-size: 48px; margin-bottom: 8px; }
h2 { margin: 0 0 12px; font-size: 20px; color: var(--text-main); }
.release-badge {
  display: inline-flex; margin-bottom: 12px; padding: 3px 9px;
  border: 1px solid var(--border-color); border-radius: 999px;
  color: var(--text-muted); font-size: var(--fs-12); line-height: 1.5;
}
/* 智能体命名输入框 */
.name-row { margin: 0 0 16px; display: flex; flex-direction: column; gap: 6px; }
.name-label { font-size: 13px; color: var(--text-muted); }
.name-input {
  padding: 10px 14px; border-radius: 10px; border: 1px solid var(--border-color);
  background: var(--bg-panel); color: var(--text-main); font-size: 14px;
  outline: none; transition: border-color 0.15s ease;
}
.name-input:focus { border-color: #51cf66; }
.name-input::placeholder { color: var(--text-muted); opacity: 0.6; }
/* 用户画像问答 */
.profile-section { margin: 16px 0 0; text-align: left; }
.profile-title { font-size: 13px; font-weight: 700; color: var(--text-main); margin-bottom: 10px; }
.profile-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px 16px; }
.profile-item { display: flex; flex-direction: column; gap: 4px; }
.profile-label { font-size: var(--fs-12); color: var(--text-muted); }
.profile-select {
  padding: 8px 10px; border-radius: 8px; border: 1px solid var(--border-color);
  background: var(--bg-panel); color: var(--text-main); font-size: 13px;
  outline: none; cursor: pointer; transition: border-color 0.15s;
}
.profile-select:focus { border-color: #51cf66; }
/* 画像检测结果 */
.detect-section { margin: 16px 0 0; text-align: left; }
.detect-title { font-size: 13px; font-weight: 700; color: var(--text-main); margin-bottom: 10px; }
.detect-list { display: flex; flex-direction: column; gap: 8px; }
.detect-row {
  display: flex; align-items: flex-start; gap: 8px; padding: 8px 12px;
  background: var(--bg-base); border: 1px solid var(--border-color); border-radius: 8px;
}
.detect-row.warn { border-color: rgba(255, 193, 7, 0.35); }
.detect-row.fail { border-color: rgba(248, 81, 73, 0.35); }
.detect-icon { flex-shrink: 0; font-size: 16px; line-height: 1.4; }
.detect-main { flex: 1; min-width: 0; }
.detect-label { font-size: 13px; color: var(--text-main); font-weight: 600; }
.detect-detail { font-size: var(--fs-12); color: var(--text-muted); margin-top: 2px; }
.detect-advice { font-size: var(--fs-12); color: #fbbf24; margin-top: 4px; }
.tip { margin: 0 0 20px; font-size: 14px; line-height: 1.9; color: var(--text-muted); }
.tip b { color: var(--text-main); }
.btn-row { display: flex; align-items: center; justify-content: center; gap: 12px; flex-wrap: wrap; }
.done {
  padding: 12px 36px; border: none; border-radius: 999px; cursor: pointer;
  font-size: 15px; font-weight: 700; color: #fff;
  background: linear-gradient(135deg, #51cf66, #2fb344);
  box-shadow: 0 4px 14px rgba(47, 179, 68, 0.35);
  transition: transform 0.12s ease;
}
.done:hover { transform: scale(1.05); }
.done:disabled { opacity: 0.6; cursor: wait; transform: none; }
/* 跳过登录：给不想登账号的人留条直线通路（免费池 + 主脑照样能开工） */
.skip {
  padding: 11px 20px; border-radius: 999px; cursor: pointer;
  font-size: 13px; font-weight: 600;
  color: var(--text-muted); background: transparent;
  border: 1px dashed var(--border-color);
  transition: color 0.15s, border-color 0.15s;
}
.skip:hover { color: var(--text-main); border-color: var(--accent); }
.skip:disabled { opacity: 0.6; cursor: wait; }
</style>
