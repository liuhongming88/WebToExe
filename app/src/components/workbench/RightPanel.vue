<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { useWebchatStore } from "../../stores/webchat";
import { useAgentStore } from "../../stores/agent";

const webchat = useWebchatStore();
const agent = useAgentStore();
const host = ref<HTMLElement | null>(null);
/** 浏览器预览没有 Tauri 原生层：隐藏「重新加载网页」这类无意义操作 */
const desktop = "__TAURI_INTERNALS__" in window;

/** 右下角三点菜单：切换网页模型 */
const menuOpen = ref(false);
const menuAnchor = ref<HTMLElement | null>(null);
const menuTick = ref(0);
const siteMenu = computed(() => {
  menuTick.value;
  const el = menuAnchor.value;
  if (!el) return { display: "none" };
  const r = el.getBoundingClientRect();
  return {
    position: "fixed" as const,
    bottom: `${window.innerHeight - r.bottom + 8}px`,
    right: `${window.innerWidth - r.right}px`,
    zIndex: 9999,
  };
});
function onMenuReposition() {
  if (menuOpen.value) menuTick.value++;
}
async function pickSite(siteId: string) {
  menuOpen.value = false;
  // 空串 = 自动路由；非空 = 手动指定站点
  agent.pinSite(siteId);
  if (siteId) {
    const err = await webchat.switchSite(siteId);
    if (err) console.warn("切换站点失败", err);
  }
}
function reload() {
  void webchat.reload();
}

onMounted(async () => {
  webchat.bindHost(host.value);
  await webchat.ensureSites();
  await webchat.attach();
  window.addEventListener("scroll", onMenuReposition, true);
  window.addEventListener("resize", onMenuReposition);
  document.addEventListener("click", onDocClick);
});
onBeforeUnmount(() => {
  void webchat.detach();
  window.removeEventListener("scroll", onMenuReposition, true);
  window.removeEventListener("resize", onMenuReposition);
  document.removeEventListener("click", onDocClick);
});
function onDocClick() {
  menuOpen.value = false;
}
</script>

<template>
  <!-- 根节点类名不能叫 .right：父组件 MainLayout 的 scoped 样式会同样命中子组件根节点，
       把 width:36% + min-width:420px 套进来，导致右栏内部只有 420 宽、右侧留白 -->
  <div class="web-pane">
    <!-- 网页直接吸附右侧铺满，不再保留站点标题栏/关闭按钮 -->
    <div id="webview-container" ref="host" class="web-host">
      <div v-if="!webchat.mounted || webchat.error" class="tip">
        <p v-if="webchat.error" class="err">{{ webchat.error }}</p>
        <p v-else class="muted">{{ webchat.currentSiteName }} 网页正在加载…</p>
        <button v-if="desktop" class="btn" @click="webchat.attach()">重新加载网页</button>
      </div>
    </div>
    <!-- 悬浮刷新：网页内容异常（空白/半截）时一键重载 -->
    <button v-if="desktop && webchat.mounted" class="reload-fab" title="刷新网页" @click="reload">
      <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <path d="M21 12a9 9 0 1 1-3-6.7" />
        <path d="M21 3v5h-5" />
      </svg>
    </button>
    <!-- 验证码人工接管浮层：桥接检测到滑块/点选验证后暂停自动操作，等用户手动完成 -->
    <div v-if="agent.captchaPending" class="captcha-gate">
      <div class="cg-title">⚠️ 检测到安全验证</div>
      <div class="cg-body">
        平台已暂停自动操作。<br />
        请在右侧网页手动拖动滑块 / 点选验证，完成后点下面的按钮继续。
      </div>
      <div class="cg-actions">
        <button class="cg-btn primary" @click="agent.confirmCaptcha()">✅ 我已完成验证</button>
        <button class="cg-btn" @click="reload">🔄 刷新网页</button>
      </div>
    </div>
    <!-- 右下角三点菜单：45° 旋转，点击切换网页模型/站点 -->
    <button
      v-if="desktop && webchat.mounted"
      ref="menuAnchor"
      class="site-fab"
      :class="{ open: menuOpen }"
      title="切换模型 · 当前：{{ webchat.currentSiteName }}{{ agent.pinnedSite ? '' : '（自动路由）' }}｜若当前站点需登录，可切换其他站点"
      @click.stop="menuOpen = !menuOpen"
    >
      <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor">
        <circle cx="5" cy="12" r="2" />
        <circle cx="12" cy="12" r="2" />
        <circle cx="19" cy="12" r="2" />
      </svg>
    </button>
    <Teleport to="body">
      <div v-if="menuOpen" class="site-pop" :style="siteMenu" @click.stop>
        <div class="site-pop-head">切换网页模型</div>
        <button
          class="site-item"
          :class="{ active: !agent.pinnedSite }"
          @click="pickSite('')"
        >
          <span class="si-name">Auto（智能路由）</span>
          <span class="si-meta">自动选择最快的站点</span>
        </button>
        <button
          v-for="s in webchat.sites"
          :key="s.id"
          class="site-item"
          :class="{ active: webchat.currentSite === s.id }"
          @click="pickSite(s.id)"
        >
          <span class="si-name">{{ s.name }}</span>
          <span class="si-meta">{{ (s.strengths ?? []).join(" · ") || s.description }}</span>
        </button>
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.web-pane { display: flex; flex-direction: column; width: 100%; height: 100%; min-width: 0; background: var(--bg-base); position: relative; }
.web-host {
  flex: 1; display: flex; align-items: center; justify-content: center;
  min-height: 0; overflow: hidden;
}
.tip { padding: 24px; max-width: 320px; text-align: center; }
.tip p { font-size: 12px; line-height: 1.7; }
.tip .muted { color: var(--text-muted); }
.tip .err { color: var(--error); }
.btn {
  margin-top: 8px; padding: 8px 16px; border-radius: 5px; font-size: 13px; cursor: pointer;
  border: 1px solid var(--border-color); background: var(--bg-panel); color: var(--text-main);
}
.btn:hover { border-color: var(--accent); color: #fff; }
/* 悬浮刷新按钮：贴右上角，半透明，hover 时高亮 */
.reload-fab {
  position: absolute; top: 10px; right: 10px; z-index: 5;
  width: 30px; height: 30px; border-radius: 8px;
  display: flex; align-items: center; justify-content: center;
  border: 1px solid var(--border-color);
  background: rgba(20, 22, 30, 0.85); color: var(--text-muted);
  cursor: pointer; backdrop-filter: blur(6px);
  transition: all 0.15s;
}
.reload-fab:hover { color: #fff; border-color: var(--accent); background: rgba(40, 44, 58, 0.95); }
/* 验证码人工接管浮层：居中悬浮在网页上方，不遮挡整页操作 */
.captcha-gate {
  position: absolute; top: 16px; left: 50%; transform: translateX(-50%); z-index: 20;
  width: min(360px, 86%); padding: 14px 16px;
  display: flex; flex-direction: column; gap: 10px;
  border: 1px solid rgba(245, 158, 11, 0.55); border-radius: 10px;
  background: rgba(28, 22, 12, 0.94); color: var(--text-main);
  box-shadow: 0 12px 30px rgba(0, 0, 0, 0.55);
  backdrop-filter: blur(8px);
}
.cg-title { font-size: 13px; font-weight: 600; color: #fbbf24; }
.cg-body { font-size: 12px; line-height: 1.7; color: var(--text-muted); }
.cg-actions { display: flex; gap: 8px; }
.cg-btn {
  flex: 1; padding: 7px 10px; border-radius: 6px; font-size: 12px; cursor: pointer;
  border: 1px solid var(--border-color); background: var(--bg-panel); color: var(--text-main);
  transition: all 0.15s;
}
.cg-btn:hover { border-color: var(--accent); color: #fff; }
.cg-btn.primary {
  border-color: rgba(34, 197, 94, 0.6); background: rgba(34, 197, 94, 0.16); color: #86efac;
}
.cg-btn.primary:hover { background: rgba(34, 197, 94, 0.28); color: #fff; }
/* 右下角三点菜单按钮：45° 旋转，半透明，hover 高亮 */
.site-fab {
  position: absolute; bottom: 12px; right: 12px; z-index: 5;
  width: 34px; height: 34px; border-radius: 10px;
  display: flex; align-items: center; justify-content: center;
  border: 1px solid var(--border-color);
  background: rgba(20, 22, 30, 0.85); color: var(--text-muted);
  cursor: pointer; backdrop-filter: blur(6px);
  transform: rotate(45deg);
  transition: all 0.15s;
}
.site-fab:hover, .site-fab.open { color: #fff; border-color: var(--accent); background: rgba(40, 44, 58, 0.95); }
</style>

<style>
/* 站点切换弹窗：Teleport 到 body，用全局样式避免 scoped 限制 */
.site-pop {
  min-width: 220px; max-width: 300px; display: flex; flex-direction: column; gap: 1px;
  padding: 4px; background: var(--bg-elevated);
  border: 1px solid var(--border-color); border-radius: 10px;
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.5);
}
.site-pop-head {
  padding: 8px 10px 6px; font-size: 12px; color: var(--text-muted);
  border-bottom: 1px solid var(--border-color); margin-bottom: 2px;
}
.site-item {
  display: flex; flex-direction: column; align-items: flex-start; gap: 2px;
  padding: 8px 10px; border: none; background: transparent; color: var(--text-main);
  border-radius: 6px; cursor: pointer; text-align: left;
  transition: background 0.12s;
}
.site-item:hover { background: var(--bg-hover); }
.site-item.active { background: rgba(99, 102, 241, 0.15); }
.site-item.active .si-name { color: var(--accent); }
.si-name { font-size: 13px; font-weight: 500; }
.si-meta { font-size: 11px; color: var(--text-muted); }
</style>
