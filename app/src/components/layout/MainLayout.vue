<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { useRouter } from "vue-router";
import Header from "./Header.vue";
import RailSpeed from "./RailSpeed.vue";
import ConsolePanel from "../chat/ConsolePanel.vue";
import ChatCenter from "../chat/ChatCenter.vue";
import CodePreview from "../code/CodePreview.vue";
import ArtifactsPanel from "../code/ArtifactsPanel.vue";
import RightPanel from "../workbench/RightPanel.vue";
import QtEnvModal from "../workbench/QtEnvModal.vue";
import EnvGuideModal from "../workbench/EnvGuideModal.vue";
import AndroidEnvModal from "../workbench/AndroidEnvModal.vue";
import KidHome from "../kid/KidHome.vue";
import MacroDialog from "./MacroDialog.vue";
import SkillDiscoverModal from "../skills/SkillDiscoverModal.vue";
import OnboardingOverlay from "../common/OnboardingOverlay.vue";
import ToastHost from "../common/ToastHost.vue";
import { useKidmodeStore } from "../../stores/kidmode";
import { useLayoutStore, watchLayoutPersist } from "../../stores/layout";
import { useAgentStore } from "../../stores/agent";
import { useChatStore } from "../../stores/chat";
import { api } from "../../api/invoke";
import { useThemeStore } from "../../stores/theme";
import { useProjectStore } from "../../stores/project";
import { useWebchatStore } from "../../stores/webchat";
import { usePreviewStore } from "../../stores/preview";
import { useLogStore } from "../../stores/log";
import { useBuildStore } from "../../stores/build";

const kid = useKidmodeStore();
const webchat = useWebchatStore();
const theme = useThemeStore();
const layout = useLayoutStore();
const agent = useAgentStore();
const chat = useChatStore();
const project = useProjectStore();
const preview = usePreviewStore();
const logs = useLogStore();
const build = useBuildStore();
const router = useRouter();

/** 自定义快捷键弹窗开关 */
const macroOpen = ref(false);

/** 左栏是否折叠（点分隔线上的三点收起，展开拉手重新打开） */
const railCollapsed = ref(false);

/** 任务进行中（自动接管 / 路由 / 编译）：期间代码与日志区始终可见，便于观察过程 */
const running = computed(() => agent.auto || agent.routing || build.busy);

/**
 * 代码区是否显示：左侧工具栏关掉 → 不显示；闲聊模式 → 不显示；
 * 其余情况只在「有代码」或「任务正在跑」时显示，没有内容就自动收起，不白占高度。
 */
const showCodeRegion = computed(() => {
  if (!layout.showCode || agent.intentMode === "chat") return false;
  return Boolean(preview.code.trim()) || running.value;
});

/** 日志区同理：没有日志记录且任务空闲时自动收起 */
const showLogRegion = computed(() => {
  if (!layout.showLog || agent.intentMode === "chat") return false;
  return logs.entries.length > 0 || running.value;
});

/**
 * 消息框（气泡区）何时展开：
 * - 闲聊模式：中栏就是对话面板，气泡区永远撑满；
 * - 开发模式：上方代码/日志区还在时收起消息框，只留底部输入条（代码状态不占用对话空间）；
 *   两个板块都自动收起时才展开气泡，保证 AI 回复仍然看得见。
 */
const chatExpanded = computed(() => {
  if (agent.intentMode === "chat") return true;
  return !(showCodeRegion.value || showLogRegion.value);
});

/**
 * 新建项目：选择工作目录后进入「写代码」模式；
 * 未选择目录时对话框只做普通聊天，不写盘、不编译。
 */
async function newProject() {
  await project.pick();
}

/** 左栏视图开关：闲聊模式下中栏不显示代码/日志，点一下即切回开发模式并打开对应面板 */
function toggleView(kind: "code" | "log") {
  if (agent.intentMode === "chat") {
    void agent.setIntentMode("dev");
    if (kind === "code" && !layout.showCode) layout.toggleCode();
    if (kind === "log" && !layout.showLog) layout.toggleLog();
    return;
  }
  if (kind === "code") layout.toggleCode();
  else layout.toggleLog();
}

/** 接管开关：未托管时点击开启自动接管，托管中点一下暂停并恢复手动 */
function toggleTakeover() {
  if (agent.auto) {
    agent.pause();
    return;
  }
  void agent.arm(
    "自动接管已开启，等待网页输出代码…",
    "已开启自动接管：网页输出的代码会自动收码 → 编译 → 测试",
  );
}

/** 左右栏是否是被儿童模式自动折叠的（退出时据此恢复，避免抢走用户的手动折叠） */
const kidAutoCollapsed = ref(false);

// 进入儿童模式自动折叠右侧网页，退出时恢复；immediate 保证冷启动即儿童模式也生效
watch(
  () => kid.enabled,
  (on, was) => {
    if (on) {
      // 冷启动就处于儿童模式（状态存在 localStorage）时，窗口图标也必须是魔法猫
      void api.setAppIcon(true);
      // 立即把 CSS 的右栏折叠状态置位（display:none），保证 React 渲染第一帧就看不到
      webchat.collapsed = true;
      kidAutoCollapsed.value = true;
      // 双保险：Rust 原生子 Webview 盖在 HTML 之上，单纯 CSS 隐藏没用；
      // 必须调原生命令把它 hide + 移到屏幕外（Webview 保持挂载，后台静默跑 RPA）
      void webchat.hardHideWebview();
      void webchat.applyVisibility();
      return;
    }
    if (was === undefined) return; // 冷启动就是工作模式，不动用户选择
    // 退出儿童模式：恢复折叠状态（如果是手动折叠的就保持折叠）
    if (kidAutoCollapsed.value) {
      kidAutoCollapsed.value = false;
      webchat.collapsed = false;
      // 先让 Webview show 出来 + 同步到正确 bounds
      void webchat.restoreWebview();
      void webchat.updateBounds();
    }
  },
  { immediate: true },
);

// 主题 / 儿童模式 / Webview 挂载状态 / isDark 任一变化 → 重新向 Webview 注入主题 CSS
const syncWebTheme = () => {
  void webchat.applyWebTheme(theme.isDark, kid.enabled);
  // 延迟 1.5s 再注入一次，确保页面自己的 CSS（可能晚于我们加载）也被覆盖
  // !important + 注入顺序靠后 → 我们的规则胜出
  setTimeout(() => {
    void webchat.applyWebTheme(theme.isDark, kid.enabled);
  }, 1500);
};
watch(
  () => [theme.isDark, kid.enabled, webchat.mounted] as const,
  () => syncWebTheme(),
  { immediate: true },
);

onMounted(() => {
  // 聊天气泡只订阅一次网页桥接事件
  void chat.hook();
  // 折叠状态变化自动落盘（重启后保持用户的布局习惯）
  watchLayoutPersist();
});
</script>

<template>
  <div class="layout">
    <!-- 顶栏已移除：专业模式不再占用整行高度；儿童模式保留自己的极简顶栏（含退出入口） -->
    <Header v-if="kid.enabled" />
    <div class="body">
      <!-- 最左侧：构建产物列表占满上半部分，底部只留视图/接管开关与系统工具 -->
      <nav v-if="!kid.enabled" class="rail" :class="{ collapsed: railCollapsed }">
        <!-- 左上角：新建项目（未创建项目时对话框只聊天，不写代码） -->
        <button class="rail-new" :class="{ active: !!project.root }" :title="project.root ? project.root : '选择工作目录，开始生成代码'" @click="newProject">
          <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round">
            <path d="M12 5v14M5 12h14" />
          </svg>
          <span>{{ project.root ? "切换项目" : "新建项目" }}</span>
        </button>
        <!-- 构建产物列表（原中栏板块下沉到左栏）；闲聊模式隐藏，保持极简 -->
        <div v-if="agent.intentMode !== 'chat'" class="rail-list">
          <ArtifactsPanel />
        </div>

        <!-- 贴底工具组（margin-top: auto 自动推到底部）：与「新建项目」统一的字体 + 极简描边图标 -->
        <div class="rail-bottom">
          <button
            class="rail-btn"
            :class="{ active: agent.intentMode !== 'chat' && layout.showCode }"
            :title="agent.intentMode === 'chat'
              ? '闲聊模式下不显示代码区：点击即切回开发模式并打开'
              : (layout.showCode ? '关闭上方代码区，让下方对话框变大' : '显示上方代码预览')"
            @click="toggleView('code')"
          >
            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
              <path d="M9 6l-4 6 4 6M15 6l4 6-4 6" />
            </svg>
            <span class="txt">代码预览</span>
          </button>
          <button
            class="rail-btn"
            :class="{ active: agent.intentMode !== 'chat' && layout.showLog }"
            :title="agent.intentMode === 'chat'
              ? '闲聊模式下不显示执行日志：点击即切回开发模式并打开'
              : (layout.showLog ? '关闭下方执行日志，让对话框变大' : '显示下方执行日志')"
            @click="toggleView('log')"
          >
            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
              <path d="M4 6h16M4 12h11M4 18h7" />
            </svg>
            <span class="txt">执行日志</span>
          </button>
          <RailSpeed />
          <button class="rail-btn" title="进入儿童模式" @click="void kid.toggle()">
            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
              <circle cx="12" cy="12" r="8" />
              <path d="M8.5 14c.9 1.1 2.1 1.7 3.5 1.7s2.6-.6 3.5-1.7" />
              <path d="M9.5 9.5h.01M14.5 9.5h.01" />
            </svg>
            <span class="txt">儿童模式</span>
          </button>
          <button
            class="rail-btn"
            :title="theme.isDark ? '切换到浅色主题' : '切换到深色主题'"
            @click="theme.toggle()"
          >
            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
              <path d="M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5z" />
            </svg>
            <span class="txt">主题切换</span>
          </button>
          <button class="rail-btn" title="全局设置" @click="router.push('/settings')">
            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
              <path d="M4 7h8M16 7h4M4 17h4M12 17h8" />
              <circle cx="14" cy="7" r="2" />
              <circle cx="10" cy="17" r="2" />
            </svg>
            <span class="txt">全局设置</span>
          </button>
        </div>
      </nav>

      <div class="main-content" :class="{ 'kid-mode': kid.enabled }">
        <!-- 工作区：首启引导蒙层只盖这里，右侧网页必须露出供用户登录 -->
        <div class="work-zone">
          <!-- 👦 儿童模式：隐藏全部工作面板，只留大输入框主页 + 右侧 AI 网页 -->
          <template v-if="kid.enabled">
            <section class="kid-center">
              <KidHome />
            </section>
          </template>
          <template v-else>
            <!-- 中间栏：代码 / 日志 / 对话 三个板块按可见数量均分高度
                 （1 个撑满、2 个各一半、3 个各 1/3；没有内容的板块自动收起） -->
            <section class="center">
              <!-- 闲聊模式 / 无代码且空闲时自动收起代码区 -->
              <div v-if="showCodeRegion" class="region code">
                <CodePreview />
              </div>
              <div v-if="showLogRegion" class="region log">
                <ConsolePanel />
              </div>
              <div class="region chat" :class="{ expanded: chatExpanded }">
                <ChatCenter />
              </div>
              <!-- 左侧分隔线上的收起按钮：竖排三点，与右侧网页收起按钮同款 -->
              <button
                v-if="!railCollapsed && !kid.enabled"
                class="rail-hide"
                title="隐藏左侧栏"
                @click="railCollapsed = true"
              >
                <svg viewBox="0 0 4 16" width="10" height="16" aria-hidden="true" fill="currentColor">
                  <circle cx="2" cy="2" r="1.7" />
                  <circle cx="2" cy="8" r="1.7" />
                  <circle cx="2" cy="14" r="1.7" />
                </svg>
              </button>
              <button
                v-else
                class="rail-show"
                title="展开左侧栏"
                @click="railCollapsed = false"
              >
                ▶
              </button>
              <!-- 分隔线上的收起按钮：只盖在中栏一侧，原生 Webview 盖不到这里 -->
              <button
                v-if="!webchat.collapsed && !kid.enabled"
                class="web-hide"
                title="隐藏右侧网页"
                @click="void webchat.toggleCollapse()"
              >
                <svg viewBox="0 0 4 16" width="10" height="16" aria-hidden="true" fill="currentColor">
                  <circle cx="2" cy="2" r="1.7" />
                  <circle cx="2" cy="8" r="1.7" />
                  <circle cx="2" cy="14" r="1.7" />
                </svg>
              </button>
            </section>
          </template>
          <OnboardingOverlay />
        </div>

        <section class="right" :class="{ collapsed: webchat.collapsed }">
          <RightPanel v-show="!webchat.collapsed" />
        </section>
        <!-- 折叠后的展开拉手挂在 main-content 上，避免被 0 宽右栏裁掉 -->
        <button
          v-if="webchat.collapsed && !kid.enabled"
          class="rail-handle"
          title="展开右侧 AI 网页"
          @click="void webchat.toggleCollapse()"
        >
          ◀
        </button>
      </div>
    </div>
    <QtEnvModal />
    <EnvGuideModal />
    <AndroidEnvModal />
    <MacroDialog :open="macroOpen" @close="macroOpen = false" />
    <SkillDiscoverModal />
    <ToastHost />
  </div>
</template>

<style scoped>
.layout { display: flex; flex-direction: column; height: 100vh; overflow: hidden; }
.body { flex: 1; display: flex; min-height: 0; }

/* ========== 最左：构建产物列表 + 底部开关 ========== */
/* 固定宽度：上半部分给产物列表，底部工具组贴底 */
/* 底色与中栏/右侧保持一致，去掉左右两块的色差 */
.rail {
  width: 232px; flex-shrink: 0;
  display: flex; flex-direction: column;
  padding: 8px; background: var(--bg-base);
  border-right: 1px solid var(--border-color);
  overflow: hidden;
  transition: width 0.22s ease, padding 0.22s ease;
}
/* 折叠后宽度归零，内容全部裁掉（展开时再滑回原宽） */
.rail.collapsed { width: 0; padding: 0; border-right: none; }
/* 产物列表占满上半区，超出滚动 */
.rail-list { flex: 1; min-height: 0; display: flex; overflow: hidden; }
/* 左上角新建项目：图标 + 文字，选目录后进入写代码模式 */
.rail-new {
  flex-shrink: 0; width: 100%; box-sizing: border-box;
  display: flex; align-items: center; gap: 8px;
  margin-bottom: 8px; padding: 9px 10px;
  border: 1px dashed var(--border-color); border-radius: 8px;
  background: transparent; color: var(--text-main);
  font-size: 14px; font-weight: 600; text-align: left;
  cursor: pointer; transition: background 0.15s, border-color 0.15s, color 0.15s;
}
.rail-new svg { flex-shrink: 0; }
.rail-new span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rail-new:hover { background: var(--bg-elevated); border-color: var(--accent); color: var(--accent); }
.rail-new.active { border-style: solid; }
.rail-btn {
  width: 100%; box-sizing: border-box;
  display: flex; align-items: center; gap: 8px;
  padding: 9px 10px; border: none; border-radius: 8px;
  background: transparent; color: var(--text-main);
  font-size: 14px; font-weight: 600; text-align: left; white-space: nowrap;
  cursor: pointer; transition: background 0.15s, color 0.15s;
}
.rail-btn svg { flex-shrink: 0; }
.rail-btn .txt { overflow: hidden; text-overflow: ellipsis; }
.rail-btn:hover { background: var(--bg-elevated); color: var(--text-main); }
.rail-btn.active { background: var(--bg-elevated); color: var(--accent); font-weight: 650; }
.rail-btn:disabled { opacity: 0.5; cursor: not-allowed; }
/* 分隔线：素材 / 视图开关 / 能力 / 底部工具组 */
.rail-sep { height: 1px; margin: 6px 2px; background: var(--border-color); }

/* 第三段贴底：前两段靠上，工具组自动推到底部 */
.rail-bottom {
  margin-top: auto; padding-top: 8px;
  display: flex; flex-direction: column; gap: 2px;
  border-top: 1px solid var(--border-color);
}

/* 自定义指令下拉：从工具条右侧展开，不撑宽左栏 */
.rail-menu-wrap { position: relative; }
.rail-pop {
  position: absolute; left: calc(100% + 6px); top: 0; z-index: 70;
  min-width: 180px; max-width: 300px; display: flex; flex-direction: column; gap: 1px;
  padding: 4px; background: var(--bg-elevated);
  border: 1px solid var(--border-color); border-radius: 6px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
}
.rail-pop-item {
  text-align: left; white-space: nowrap; font-size: 12.5px; padding: 8px 10px;
  border: none; border-radius: 4px; background: transparent;
  color: var(--text-main); cursor: pointer; font-family: inherit;
}
.rail-pop-item:hover { background: var(--bg-panel); color: #fff; }
.rail-pop-empty { padding: 10px 12px; font-size: 12px; color: var(--text-muted); }
.rail-pop-sep { height: 1px; margin: 3px 2px; background: var(--border-color); }

.main-content { flex: 1; display: flex; min-height: 0; position: relative; }
/* 工作区容器：引导蒙层的定位锚点 */
.work-zone { flex: 1; display: flex; min-width: 0; position: relative; }

/* ========== 中栏：三个板块一列 + 底部对话窗口 ========== */
.center {
  /* 对话工具条不折行所需最小宽度：约 400px（左栏 232 之外的净空间） */
  flex: 1; display: flex; flex-direction: column; min-width: 420px;
  border-right: 1px solid var(--border-color); background: var(--bg-base);
  overflow: hidden; position: relative;
}
/* 分隔线上的收起按钮：竖排三点，紧贴分隔线，不抢视觉 */
.web-hide {
  position: absolute; top: 50%; right: 0; z-index: 30;
  transform: translateY(-50%);
  width: 18px; height: 34px; padding: 0;
  display: grid; place-items: center;
  border: none; border-radius: 4px 0 0 4px; cursor: pointer;
  background: transparent; color: var(--text-muted);
  opacity: 0.5; transition: opacity 0.15s, color 0.15s, background 0.15s;
}
.web-hide:hover { opacity: 1; color: var(--text-main); background: var(--bg-panel); }
/* 左侧分隔线上的收起按钮：与右侧网页同款竖排三点，镜像到左边缘 */
.rail-hide {
  position: absolute; top: 50%; left: 0; z-index: 30;
  transform: translateY(-50%);
  width: 18px; height: 34px; padding: 0;
  display: grid; place-items: center;
  border: none; border-radius: 0 4px 4px 0; cursor: pointer;
  background: transparent; color: var(--text-muted);
  opacity: 0.5; transition: opacity 0.15s, color 0.15s, background 0.15s;
}
.rail-hide:hover { opacity: 1; color: var(--text-main); background: var(--bg-panel); }
/* 左栏折叠后贴在左边界的展开拉手 */
.rail-show {
  position: absolute; top: 50%; left: 0; z-index: 30;
  transform: translateY(-50%);
  width: 18px; height: 34px; padding: 0;
  display: grid; place-items: center;
  border: none; border-radius: 0 4px 4px 0; cursor: pointer;
  background: var(--bg-elevated); color: var(--text-muted);
  font-size: 10px;
}
.rail-show:hover { color: var(--accent); background: var(--bg-panel); }
/* 三个板块：可见几个就均分几份 → 1 个撑满、2 个各一半、3 个各 1/3 */
.region { flex: 1 1 0; min-width: 0; min-height: 0; display: flex; overflow: hidden; position: relative; }
/* 代码预览置顶：确保其浮层（历史菜单等）不被下方日志/对话面板遮挡 */
.region.code { z-index: 3; }
.region.log { z-index: 2; }
/* 对话区不裁 overflow、不建层叠上下文：让模型/技能等向上展开的弹窗能浮出面板，
   且弹窗自带 z-index:60 可覆盖日志面板。消息流自身有 overflow-y:auto，不会溢出。 */
.region.chat { overflow: visible; z-index: auto; }
/* 对话没内容时只保留底部输入条，不参与高度均分 */
.region.chat:not(.expanded) { flex: 0 0 auto; }
.region.chat:not(.expanded) :deep(.stream) { display: none; }
/* 只剩极细的 border 分隔，没有标题栏、没有灰色背景 */
.region.artifacts { border-top: 1px solid var(--border-color); }
.region.log { border-bottom: 1px solid var(--border-color); }

/* 儿童模式：主页占满中左全部空间 */
.kid-center {
  flex: 1; display: flex; flex-direction: column; min-width: 0;
  border-right: 1px solid var(--border-color);
}

/* ========== 右栏（AI 网页） ========== */
.right {
  width: 40%; min-width: 480px; flex-shrink: 0;
  display: flex; flex-direction: column;
  transition: width 0.22s ease, min-width 0.22s ease;
  overflow: hidden; position: relative;
}
.right.collapsed { width: 0; min-width: 0; flex: 0 0 0; border-right: none; }
/* 小窗口下网页栏先让位，保证中栏对话 ≥420px 不折行 */
@media (max-width: 1100px) {
  .right { min-width: 0; flex-shrink: 1; }
}
/* 儿童模式：右栏整体从布局中移除（组件仍挂载，Webview 后台静默运行） */
.main-content.kid-mode .right { display: none; }
.main-content.kid-mode .kid-center { border-right: none; }

/* 右栏折叠后的展开拉手 */
.rail-handle {
  position: absolute; right: 0; top: 50%;
  width: 24px; height: 72px; transform: translateY(-50%);
  display: flex; align-items: center; justify-content: center;
  background: var(--bg-elevated);
  border: 1px solid var(--border-color);
  border-right: none; border-radius: 6px 0 0 6px;
  color: var(--text-muted); cursor: pointer;
  font-size: 12px;
  z-index: 10;
}
.rail-handle:hover { background: var(--bg-panel); color: var(--accent); }
</style>
