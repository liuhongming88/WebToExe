<script setup lang="ts">
// 首次启动智能引导蒙层：只盖住右侧代码区（中间 AI 网页必须露出，否则没法登录）。
// 三段式登录：打开软件默认停在豆包（DeepSeek 网页端已限流）→ 按钮「登录千问」→
// 按钮「登录 DeepSeek」→ 「登录完成」→ 蒙层消失并弹出欢迎提示。
//
// V8.0 全局状态管理：visible 不再由组件本地 ref 判定，改读 layout.onboardVisible
// （全局），且必须与开发者模式互斥——dev.enabled 时绝不渲染，避免引导卡片与
// DevTerminal 重叠错乱。
//
// V8.4.27 智能体命名：首次安装引导第一步加「给智能体大脑起个名字」输入框（可选，
// 留空默认 WebToExeLhm），写 agentName store，ConsolePanel / 设置页 / 关于面板 同步。
import { computed, onMounted, ref } from "vue";
import { useThemeStore } from "../../stores/theme";
import { useWebchatStore } from "../../stores/webchat";
import { useToastStore } from "../../stores/toast";
import { useLayoutStore } from "../../stores/layout";
import { useDevmodeStore } from "../../stores/devmode";
import { useAgentNameStore, DEFAULT_AGENT_NAME } from "../../stores/agentName";

const STEPS = [
  { id: "doubao", name: "豆包" },
  { id: "tongyi", name: "千问" },
  { id: "deepseek", name: "DeepSeek" },
] as const;

const layout = useLayoutStore();
const dev = useDevmodeStore();
const webchat = useWebchatStore();
const toast = useToastStore();
const theme = useThemeStore();
const agentName = useAgentNameStore();
const stepIndex = ref(0);
const busy = ref(false);

/** 智能体命名输入框（可选，留空默认） */
const nameInput = ref(agentName.displayName === DEFAULT_AGENT_NAME ? "" : agentName.displayName);

/** 全局可见性：引导未完成 且 不在开发者模式（互斥铁律） */
const visible = computed(() => layout.onboardVisible && !dev.enabled);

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
  // 全局完成：写 localStorage + 关闭遮罩（走 store，不再本地散落）
  layout.markOnboardDone();
  // 蒙层存在期间可能污染 CSS 变量：消失前强制重新挂一遍主题，确保专业模式样式干净
  theme.refresh();
  // 右侧自动加载默认网页（幂等：已挂载则直接返回）
  await webchat.attach();
  toast.push("登录完成，奇思妙想和愿望我都可以帮你实现！", 6000);
}
</script>

<template>
  <div v-if="visible" class="onboard">
    <div class="card">
      <div class="emoji">👋</div>
      <h2>欢迎使用 {{ agentName.label }}！</h2>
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
      <p class="tip">
        <template v-if="stepIndex === 0">
          请先在中间登录 <b>{{ current.name }}</b>（默认已打开）<br />
          完成后点下方按钮，继续设置千问与 DeepSeek
        </template>
        <template v-else>
          中间网页已切换到 <b>{{ current.name }}</b> 登录页<br />
          完成登录后继续下一步
        </template>
      </p>
      <button class="done" :disabled="busy" @click="next">{{ buttonText }}</button>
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
}
.emoji { font-size: 48px; margin-bottom: 8px; }
h2 { margin: 0 0 12px; font-size: 20px; color: var(--text-main); }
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
.tip { margin: 0 0 24px; font-size: 14px; line-height: 1.9; color: var(--text-muted); }
.tip b { color: var(--text-main); }
.done {
  padding: 12px 36px; border: none; border-radius: 999px; cursor: pointer;
  font-size: 15px; font-weight: 700; color: #fff;
  background: linear-gradient(135deg, #51cf66, #2fb344);
  box-shadow: 0 4px 14px rgba(47, 179, 68, 0.35);
  transition: transform 0.12s ease;
}
.done:hover { transform: scale(1.05); }
.done:disabled { opacity: 0.6; cursor: wait; transform: none; }
</style>
