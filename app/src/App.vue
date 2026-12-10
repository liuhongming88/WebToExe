<script setup lang="ts">
import { onMounted, watch } from "vue";
import { RouterView } from "vue-router";
import { listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import { useAgentStore } from "./stores/agent";
import { useBuildStore } from "./stores/build";
import { useDevmodeStore } from "./stores/devmode";
import { useKidmodeStore, withAlpha } from "./stores/kidmode";
import { useSkillsStore } from "./stores/skills";
import { useLogStore } from "./stores/log";
import { useThemeStore } from "./stores/theme";
import { useToolchainStore } from "./stores/toolchain";
import { useBootstrapStore } from "./stores/bootstrap";
import { useGuardianStore } from "./stores/guardian";
import { useMemoryStore } from "./stores/memory";
import { useWebchatStore } from "./stores/webchat";
import { useCrashCopilotStore } from "./stores/crashCopilot";
import { useEvolveStore } from "./stores/evolve";
import EvolveApprovalModal from "./components/evolve/EvolveApprovalModal.vue";
import { useUpgradeCenterStore } from "./stores/upgradeCenter";
import { useUsageStore } from "./stores/usage";
import { useOrchestratorStore } from "./stores/orchestrator";
import { useWorkbenchModeStore } from "./stores/workbenchMode";
import { useScheduleStore } from "./stores/schedule";
import { maybeAutoEval } from "./utils/evalPolicy";
import { maybeAutoEvolve } from "./utils/autoEvolve";

const agent = useAgentStore();
const build = useBuildStore();
const kid = useKidmodeStore();
const dev = useDevmodeStore();
const workbench = useWorkbenchModeStore();
const log = useLogStore();
const theme = useThemeStore();
const toolchain = useToolchainStore();
const bootstrap = useBootstrapStore();
const guardian = useGuardianStore();
const memory = useMemoryStore();
const webchat = useWebchatStore();
const crashCopilot = useCrashCopilotStore();
const evolve = useEvolveStore();
const upgradeCenter = useUpgradeCenterStore();
const orchestrator = useOrchestratorStore();

/**
 * V8.4.44 启动画面形态（用户定的唯一形态）：
 *   开机 → 中栏那一块播开机视频（3s 视频 + 2s 定格）→ 进入工作台。
 * 启动层挂在 MainLayout 的 .center 里（绝对定位只铺满中栏），左右两栏照常显示；
 * 根组件这里不再挂，避免满屏盖住整个软件窗口。
 */

/**
 * 启动姿态（2026-12-06 定调，与 stores/sessionMode.ts 保持一致——改这里先同步那边）：
 *   1) 首次安装 / 从未选过 → 专业模式（chat，网页 AI 露出），这是主车道；
 *   2) 之后记住用户选的**用途**（chat/build，sessionMode 写 localStorage），下次启动按它恢复；
 *      恢复 build 时 MainLayout.onBootFinished 会 `build ⇒ 强开 dev`。
 *
 * 注意：持久化的是 sessionMode 的**用途**（聊天 vs 编程），不是儿童/开发者这个「档位」
 * （kid.enabled / dev.enabled 不写盘）。别再写「永远固定专业模式 / 不恢复上次模式」——
 * 那是 2026-12-05 F6 的旧口径，已被本条覆盖。
 */

// setup 阶段即应用主题，避免首帧闪白；具体模式来自 localStorage
theme.init();

// 平台主题切换 → 同步中栏网页（web_chat 原生 Webview）：
// 之前 theme.setMode() 只改了 <html data-theme> 和原生标题栏，从不调 webchat.applyWebTheme()，
// 导致用户切深/浅色时「网页主题始终和平台不同步」。这里在常驻根组件监听 theme.mode，
// 覆盖所有切换入口（控制坞「更多」菜单、设置页、儿童/开发者模式强制切换——它们都走 setMode）。
// applyWebTheme 内部：网页未挂载（mounted=false）自动跳过；桥接未落地时脚本轮询 30s 补上。
watch(
  () => theme.mode,
  () => {
    void webchat.applyWebTheme();
  },
);

// 儿童模式强制浅色：粉色渐变界面配深色顶栏/侧栏会严重割裂。
// 退出时按「用户真源」(theme.userMode) 恢复 —— 不再存内存快照，
// 避免多次进出模式 / 两个模式叠用时把平台恢复成错误的浅深色。
watch(
  () => kid.enabled,
  (on) => {
    if (on) theme.setMode("light", false);
    else theme.restoreUser();
  },
  { immediate: true },
);

// 开发者模式强制深色：API 终端是全黑面板，浅色侧栏 / 顶栏会严重割裂。退出同上。
watch(
  () => dev.enabled,
  (on) => {
    if (on) theme.setMode("dark", false);
    else theme.restoreUser();
  },
  { immediate: true },
);

/** 当前模式写到 <html data-mode>：CSS 据此做「开发强制深色」的硬兜底 */
watch(
  [() => kid.enabled, () => dev.enabled, () => kid.themeColor],
  ([k, d, c]) => {
    const root = document.documentElement;
    root.dataset.mode = workbench.mode;
    // 儿童模式主题色同步到根变量：标题栏描边 / 其它全局儿童样式都能即时换色。
    if (k) {
      root.style.setProperty("--kid-primary", c);
      root.style.setProperty("--kid-primary-light", withAlpha(c, 0.18));
    } else {
      root.style.removeProperty("--kid-primary");
      root.style.removeProperty("--kid-primary-light");
    }
  },
  { immediate: true },
);

/** 首帧上屏后回执后端，让主窗口显示出来（窗口在 tauri.conf 里是 visible:false）。
 *
 * 双 rAF：第一帧提交渲染树，第二帧确保首屏像素已合成 —— 此时 show 出来就是成品画面。
 * 400ms 定时兜底：窗口隐藏时 Chromium 可能节流 rAF，定时器保证一定能回执；
 * 后端另有 1200ms / 3s 两级兜底，所以这里即使失败也不影响窗口最终出现。
 */
function revealWindowWhenPainted() {
  let sent = false;
  const fire = () => {
    if (sent) return;
    sent = true;
    void invoke("app_front_ready").catch((e) => {
      console.error("[WebToExeLhm] 通知主窗口显示失败", e);
    });
  };
  requestAnimationFrame(() => requestAnimationFrame(fire));
  setTimeout(fire, 400);
}

onMounted(async () => {
  // 首帧回执：窗口在 tauri.conf 里是 visible:false，后端原本在 PageLoadEvent::Finished
  // 就 show —— 那时 JS 还没跑、Vue 还没挂载，露出的是 backgroundColor(#0f1117 近黑)，
  // 即用户看到的「启动黑屏」。改为这里（DOM 已插入、首帧即将上屏）回执，
  // 后端收到才显示，窗口第一次出现就是有内容的画面。
  revealWindowWhenPainted();
  // 权限审批级别同步给 Rust 安全网关：完全访问 = 常规动作不再逐条弹确认框
  // （删除 / 结束进程 / 写注册表仍确认；系统目录由底层路径红线硬拦截）
  void dev.syncRunPermission().catch(() => {
    /* 老版本后端无该命令时忽略 */
  });
  // 免费/付费路由：Rust 默认只用免费池，启动时恢复用户上次的显式授权选择
  void useUsageStore().syncPaidRouting();
  // F6 定调（2026-12-05 用户拍板）：开机**永远**落专业模式（网页 AI 车道）。
  // 旧逻辑「上次停在编程 → 开机直接落开发者终端」是真机 23:22 故障的起点：
  // 只要上次进过终端，之后每次开机都是终端，网页输入框永久不接管（网页白嫖成摆设）。
  // 现在入口一致性交给用户操作：只有本次会话里手动点终端才进终端，冷启动一律专业模式。
  // V8.0 启动姿态：技能始终从「自动识别」开始（不恢复上次手动锁定的技能）
  const skills = useSkillsStore();
  if (!skills.isAuto) skills.selectAuto();
  // 弹窗置顶守卫：宿主弹层盖到网页矩形上时临时隐藏原生子 Webview（弹窗永远可见）
  webchat.startPopupGuard();
  // 死锁兜底：若启动时网页窗口容器未挂载（例如直接落在非工作台路由），启动动画组件不会渲染，
  // 7s 后强制放行网页子窗口，避免 splashReady 永远为 false。
  // 正常流程是「3s 视频 + 2s 定格 = 5s」放行，组件自身 6s 兜底，这里再晚 1s 只作最后保险。
  setTimeout(() => {
    if (!webchat.splashReady) void webchat.markSplashReady();
  }, 7000);
  // 事件监听全局注册一次（各 store 内部有幂等守卫）
  try {
    await Promise.all([
      build.bind(),
      toolchain.bind(),
      agent.bind(),
      crashCopilot.bind(),
      evolve.bind(),
      useScheduleStore().initListeners(),
    ]);
  } catch (e) {
    console.error("[WebToExeLhm] 事件监听注册失败", e);
  }
  try {
    await toolchain.refresh();
  } catch (e) {
    console.error("[WebToExeLhm] 工具链状态刷新失败", e);
  }
  // 开发者自举配置（开关 + 绑定源码根）：供日志区 🐛 按钮与设置页共用
  await bootstrap.loadConfig();
  // L7 启动自动进化：开发者自举模式已开 + 环境就绪 + 有真实缺口信号时，延迟 20s
  // 在影子沙箱里自动跑一轮（绝不触碰活源码，应用前仍由人类授权）。
  // 延迟是为了让用户的首个操作先走，不与启动抢资源。
  setTimeout(() => {
    void maybeAutoEvolve({
      push: (category, message, level) =>
        log.push(
          category as Parameters<typeof log.push>[0],
          message,
          (level as Parameters<typeof log.push>[2]) ?? "info",
        ),
    });
  }, 20_000);
  // 全局守护 Agent：加载角色注册表并启动看门狗（编译/API 超时熔断 + 报错重复熔断）
  void guardian.init();
  // 第三个守护 Agent：唤醒长期记忆（环境经验 / 用户偏好 / 踩坑修复）
  void memory.load();
  // L7 P3：检测上次未完成的长任务，提示可用「继续上次任务」断点续跑（不自动烧 Token）
  void orchestrator.detectUnfinished();
  // L7 缺口 #4：考卷/版本变更后自动补跑一次样卷（同一 hash 只跑一次；非开发者模式直接跳过）
  void maybeAutoEval({
    push: (category, message, level) =>
      log.push(
        category as Parameters<typeof log.push>[0],
        message,
        (level as Parameters<typeof log.push>[2]) ?? "info",
      ),
  });
  // 能力升级巡检：启动后延迟 20s 静默跑一次。
  // 只有「存在常用任务画像 + 距上次检查 >24h」才真正发请求；无画像绝不乱搜。
  setTimeout(() => {
    void upgradeCenter.autoCheck();
  }, 20_000);
  // 托盘提示：关闭窗口被拦截最小化到托盘时弹一条系统级 Toast 提示
  try {
    await listen<string>("tray-toast", (e) => {
      log.push("SYS", e.payload, "info");
    });
  } catch {
    // tray-toast 事件不存在时静默忽略（说明 lib.rs 没 emit）
  }

  // 界面字号急救键：Ctrl+Shift+0 一键回到标准 110%。
  // 万一某档位把布局顶出视口（头部按钮点不到、页面关不掉），键盘还能把界面拉回来。
  window.addEventListener("keydown", (e) => {
    if (e.ctrlKey && e.shiftKey && e.code === "Digit0") {
      e.preventDefault();
      theme.setUiScale(1.1);
      log.push("SYS", "[界面字号] 已重置为标准 110%（Ctrl+Shift+0）", "info");
    }
  });
});
</script>

<template>
  <RouterView />
  <EvolveApprovalModal />
</template>

<style>
:root {
  color-scheme: dark;
  /* 深色主题「深空指挥舱」：底色 / 文字 / 描边一律指向 styles/tokens.css 的设计令牌，
     老组件引用这些旧变量即可自动换上新底色，不必逐个改 */
  --bg-base: var(--surface-0);
  --bg-panel: var(--surface-1);
  --bg-header: var(--surface-1);
  --bg-elevated: var(--surface-2);
  /* 代码编辑器底色：并入设计令牌的「深空底」，与左栏 / 终端同一块底
     （CodePreview 给 Monaco 注册 wte-dark 主题，读同一个变量；两处必须一致） */
  --editor-bg: var(--surface-0);
  --text-main: var(--t1);
  --text-muted: var(--t2);
  --border-color: var(--line);
  /* Compiler 主题：单一暖橙强调色，只用于选中 / 焦点 / 主操作 */
  --accent: #22d3ee;
  --accent-hover: #06b6d4;
  --success: var(--c-ok);
  --error: var(--c-alert);
  /* 滚动条：深色下用半透明白，悬停提亮 */
  --scrollbar-thumb: rgba(255, 255, 255, 0.14);
  --scrollbar-thumb-hover: rgba(255, 255, 255, 0.32);
}
/* 浅色主题：由 Header 的主题按钮切换并持久化（data-theme="light"） */
:root[data-theme="light"] {
  color-scheme: light;
  --bg-base: #f5f6f8;
  --bg-panel: #ffffff;
  --bg-header: #ffffff;
  --bg-elevated: #eceef2;
  /* 代码编辑器底色：浅色模式下与 Monaco 的 vs 主题一致 */
  --editor-bg: #ffffff;
  --text-main: #1d1e20;
  --text-muted: #6b7078;
  --border-color: #d6d9de;
  --accent: #0e7490;
  --accent-hover: #0b5f75;
  --success: #1a7f37;
  --error: #c62828;
  --scrollbar-thumb: rgba(0, 0, 0, 0.16);
  --scrollbar-thumb-hover: rgba(0, 0, 0, 0.32);
}
/* 儿童模式硬兜底：即使 scoped 标题栏选择器因打包时序没命中，根变量也必须是白底浅色，
   绝不能再落回深色 #212327（用户看到的就是“黑色标题栏”）。 */
html[data-mode="kid"] {
  color-scheme: light;
  --bg-base: #fff7fa;
  --bg-panel: #ffffff;
  --bg-header: #ffffff;
  --bg-elevated: #ffeff5;
  --editor-bg: #ffffff;
  --text-main: #2b2730;
  --text-muted: #7a6b72;
  --border-color: #f3d9e2;
  --accent: #ff7aa8;
  --accent-hover: #f25f93;
  --success: #2e7d32;
  --error: #c62828;
  --scrollbar-thumb: rgba(255, 122, 168, 0.28);
  --scrollbar-thumb-hover: rgba(255, 122, 168, 0.5);
}

html, body, #app { height: 100%; }
body {
  margin: 0;
  padding: 0;
  background: var(--bg-base);
  color: var(--text-main);
  /* 系统字体栈，单一真源在 styles/tokens.css；不为字体增加任何打包体积 */
  font-family: var(--font-sans);
  font-size: 13px;
  overflow: hidden;
}
* { box-sizing: border-box; }
/* 全局防挤压：按钮 / 下拉 / 链接 / 状态徽标在窄栏中永不逐字竖排，也不被 flex 压缩 */
button, select, a, .chip, .badge, .status, .tag, .tab { white-space: nowrap; }
button, select, .chip, .badge, .status, .tag, .tab { flex-shrink: 0; }
/* ===== 极客风滚动条：6px、半透明、无轨道，悬停才提亮 ===== */
::-webkit-scrollbar { width: 6px; height: 6px; }
::-webkit-scrollbar-track { background: transparent; }
::-webkit-scrollbar-thumb { background: var(--scrollbar-thumb); border-radius: 3px; }
::-webkit-scrollbar-thumb:hover { background: var(--scrollbar-thumb-hover); }
::-webkit-scrollbar-corner { background: transparent; }
/* Firefox / WebView2 新版标准属性 */
* { scrollbar-width: thin; scrollbar-color: var(--scrollbar-thumb) transparent; }

/* ===== 弹窗 / 页面统一动画：0.2s 淡入 + 轻微上浮缩放，避免生硬闪现 ===== */
@keyframes wte-fade-in {
  from { opacity: 0; }
  to { opacity: 1; }
}
@keyframes wte-pop-in {
  from { opacity: 0; transform: translateY(8px) scale(0.96); }
  to { opacity: 1; transform: translateY(0) scale(1); }
}
.mask, .qt-mask, .env-mask, .onboard, .settings { animation: wte-fade-in 0.2s ease both; }
.modal, .qt-modal, .env-modal, .onboard > .card { animation: wte-pop-in 0.2s cubic-bezier(0.22, 1, 0.36, 1) both; }
@media (prefers-reduced-motion: reduce) {
  .mask, .qt-mask, .env-mask, .modal, .qt-modal, .env-modal, .onboard, .onboard > .card, .settings {
    animation: none;
  }
}
/* 开发者模式硬兜底：只要 data-mode="dev"，即使主题 store 因时序仍是 light，
   也立刻套用深色变量——不依赖 watcher 的下一帧，切模式瞬间就是深色 */
html[data-mode="dev"][data-theme="light"] {
  color-scheme: dark;
  --bg-base: var(--surface-0);
  --bg-panel: var(--surface-1);
  --bg-header: var(--surface-1);
  --bg-elevated: var(--surface-2);
  --editor-bg: var(--surface-0);
  --text-main: var(--t1);
  --text-muted: var(--t2);
  --border-color: var(--line);
  --accent: #22d3ee;
  --accent-hover: #06b6d4;
  --success: var(--c-ok);
  --error: var(--c-alert);
  --scrollbar-thumb: rgba(255, 255, 255, 0.14);
  --scrollbar-thumb-hover: rgba(255, 255, 255, 0.32);
}

/* ===== 主题切换过渡：仅在切换瞬间由 theme store 给 <html> 挂 .theme-anim，颜色 0.28s 渐变 ===== */
html.theme-anim,
html.theme-anim *,
html.theme-anim *::before,
html.theme-anim *::after {
  transition:
    background-color 0.28s ease,
    border-color 0.28s ease,
    color 0.28s ease,
    fill 0.28s ease,
    stroke 0.28s ease,
    box-shadow 0.28s ease !important;
}
@media (prefers-reduced-motion: reduce) {
  html.theme-anim *,
  html.theme-anim *::before,
  html.theme-anim *::after {
    transition: none !important;
  }
}
</style>
