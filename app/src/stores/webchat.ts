// 右侧「AI 网页」常驻区 store。
//
// 网页通过 Tauri 2 多 Webview（Window::add_child）嵌在主窗口内部，
// 由前端把右栏容器的 getBoundingClientRect（逻辑像素）传给 Rust 定位。
// 与原独立窗口方案相比，子 Webview 与 Vue 界面同属一个窗口，
// 不再有“网页永远置顶遮住弹窗”的问题；代价是原生绘制层仍盖在 HTML 之上，
// 所以弹窗打开时需显式隐藏子 Webview（挂断后页面状态保留）。
import { defineStore } from "pinia";
import { api, errMsg, type WebSiteInfo } from "../api/invoke";
import { onWebAiBrainReply, onWebAiDom } from "../api/events";
import { useLogStore } from "./log";

/** 右栏容器（由 RightPanel 挂载时注册） */
let host: HTMLElement | null = null;
let observer: ResizeObserver | null = null;
let boundsTimer: ReturnType<typeof setTimeout> | null = null;
let windowResizeHandler: (() => void) | null = null;

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 最后一次成功生效的矩形：自检轮询发现与当前布局不一致时就补发一次 */
let lastSent: Rect | null = null;
/** 尺寸补发定时器（窗口最大化/还原过渡期连发几次） */
let burstTimers: ReturnType<typeof setTimeout>[] = [];
/** 自检轮询：窗口尺寸变化的原生事件在最大化时可能丢失，兜底保证最终一致 */
let watchdog: ReturnType<typeof setInterval> | null = null;
/** 右栏正在播放展开/折叠的 CSS 宽度过渡：中途的布局矩形是中间值，下发给原生层只会抖 */
let panelAnimating = false;
/** 右栏宽度过渡时长（MainLayout 里 .right 是 220ms，这里留 20ms 余量等布局真正落位） */
const PANEL_ANIM_MS = 240;

/** 两个矩形是否一致（1px 容差，消除亚像素抖动） */
function sameRect(a: Rect, b: Rect): boolean {
  return (
    Math.abs(a.x - b.x) <= 1 &&
    Math.abs(a.y - b.y) <= 1 &&
    Math.abs(a.width - b.width) <= 1 &&
    Math.abs(a.height - b.height) <= 1
  );
}

/** 窗口整体尺寸变化（最大化/还原）时的连发要绕过缓存：WebView2 回读的是异步旧值，缓存会误判为已同步 */
let forceBurst = false;

/** 过渡期连发：右栏宽度有 220ms CSS 过渡，窗口最大化也有动画，单次 50ms 防抖不够 */
function syncBurst() {
  for (const t of burstTimers) clearTimeout(t);
  const force = forceBurst;
  forceBurst = false;
  burstTimers = [0, 160, 420, 820].map((d) =>
    setTimeout(() => {
      void useWebchatStore().updateBounds(force);
    }, d),
  );
}

/** 防抖后同步 bounds：50ms（原 120ms 太长导致窗口最大化时黑边可见一段时间） */
function scheduleBounds(delay = 50) {
  if (boundsTimer) clearTimeout(boundsTimer);
  boundsTimer = setTimeout(() => {
    boundsTimer = null;
    syncBurst();
  }, delay);
}

/** 发送节奏：fast=极速 / normal=模拟人类（默认）/ slow=慢速演示 */
export type SpeedMode = "fast" | "normal" | "slow";
const SPEED_STORAGE_KEY = "webtoexe.speed";

function loadSpeedMode(): SpeedMode {
  try {
    const v = localStorage.getItem(SPEED_STORAGE_KEY);
    if (v === "fast" || v === "normal" || v === "slow") return v;
  } catch {
    // 隐私模式等场景读不到 localStorage：用默认值
  }
  return "normal";
}

/** 浏览器预览（Trae 预览 / 普通浏览器）里没有 Tauri 原生层，中间网页无法嵌入 */
const DESKTOP = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

export const useWebchatStore = defineStore("webchat", {
  state: () => ({
    error: "",
    /** 可选站点（由后端 adapters.json 提供） */
    sites: [] as WebSiteInfo[],
    defaultSite: "",
    /** 当前选中的站点 id */
    currentSite: "",
    sitesLoaded: false,
    /** 子 Webview 是否已创建（创建后常驻，切页面只隐藏不销毁） */
    mounted: false,
    /** 工作台右栏是否挂载（离开工作台为 false） */
    onWorkbench: false,
    /** 弹窗等遮罩层是否打开（打开时隐藏子 Webview，确保弹窗完整可见） */
    overlay: false,
    /** 是否有 Toast 气泡正在显示（原生 Webview 图层永远盖住 HTML，气泡置顶期间临时隐藏网页） */
    toastOverlay: false,
    /** 右栏是否被用户手动折叠（折叠时隐藏 Webview 但不 unmount，节省后台开销） */
    collapsed: false,
    /** 拟人化发送节奏（持久化在 localStorage，切换后立即下发给网页桥接） */
    speedMode: loadSpeedMode() as SpeedMode,
    /** 截图转代码上传中（左侧工具栏按钮据此禁用防连点） */
    shotBusy: false,
  }),
  getters: {
    currentSiteInfo(state): WebSiteInfo | null {
      return state.sites.find((s) => s.id === state.currentSite) ?? null;
    },
    currentSiteName(state): string {
      return state.sites.find((s) => s.id === state.currentSite)?.name || "网页";
    },
    /** 当前站点的网页就绪等待超时（毫秒），默认 12000 */
    readyTimeoutMs(state): number {
      return state.sites.find((s) => s.id === state.currentSite)?.readyTimeoutMs ?? 12000;
    },
    /** 当前站点的发送确认等待超时（毫秒），默认 30000 */
    sendTimeoutMs(state): number {
      return state.sites.find((s) => s.id === state.currentSite)?.sendTimeoutMs ?? 30000;
    },
    /** 子 Webview 当前是否应该可见 */
    shouldShow(state): boolean {
      return state.onWorkbench && !state.overlay && !state.toastOverlay && state.mounted && !state.collapsed;
    },
  },
  actions: {
    /** 拉取站点清单（只请求一次）；失败时保留错误文案，不影响默认站点打开 */
    async ensureSites() {
      if (this.sitesLoaded) return;
      try {
        const r = await api.getWebSites();
        this.sites = r.sites;
        this.defaultSite = r.defaultSite;
        if (!this.currentSite) {
          this.currentSite = r.defaultSite || r.sites[0]?.id || "";
        }
        this.sitesLoaded = true;
      } catch (e) {
        this.error = `站点清单加载失败：${errMsg(e)}`;
      }
    },

    /** 切换发送节奏：记住选择并立即下发给网页桥接 */
    async setSpeedMode(mode: SpeedMode) {
      this.speedMode = mode;
      try {
        localStorage.setItem(SPEED_STORAGE_KEY, mode);
      } catch {
        // 写不进本地记忆不影响本次生效
      }
      await this.applySpeedMode();
    },

    /**
     * 把当前发送节奏下发给网页桥接。
     * 页面刚加载时桥接可能还没注入，脚本内部会每 250ms 重试（最多 30 秒）；
     * 同时写入站点自身的 localStorage，页面刷新后桥接启动时可直接读到。
     */
    async applySpeedMode() {
      if (!this.mounted) return;
      const mode = this.speedMode;
      const script = `
        (function() {
          var m = '${mode}';
          try { localStorage.setItem('wte:speed', m); } catch (e) {}
          var n = 0;
          var t = setInterval(function() {
            var b = window.__WTE_BRIDGE__;
            if (b && b.setSpeed) { b.setSpeed(m); clearInterval(t); }
            else if (++n > 120) { clearInterval(t); }
          }, 250);
        })();
      `;
      try {
        await api.execWebviewScript(script);
      } catch {
        // 页面尚未就绪：挂载/导航完成后还会再下发一次
      }
    },

    bindHost(el: HTMLElement | null) {
      host = el;
      this.onWorkbench = Boolean(el);
      lastSent = null;
      observer?.disconnect();
      observer = null;
      // 清理旧的 window resize 监听
      if (windowResizeHandler) {
        window.removeEventListener("resize", windowResizeHandler);
        windowResizeHandler = null;
      }
      if (watchdog) {
        clearInterval(watchdog);
        watchdog = null;
      }
      if (el) {
        // ResizeObserver：右栏自身尺寸变化（折叠/展开、分栏拖动、子组件布局变化）
        observer = new ResizeObserver(() => scheduleBounds(50));
        observer.observe(el);
        // window resize：窗口最大化/还原时，部分浏览器 ResizeObserver 在 flex 子项上触发延迟，
        // 这里额外监听整个窗口尺寸变化，保证 Webview 立即跟随（防抖 50ms）
        // window resize：最大化/还原时强制重设矩形（绕过 lastSent 缓存），否则宽度会停在旧值
        windowResizeHandler = () => {
          forceBurst = true;
          scheduleBounds(50);
        };
        window.addEventListener("resize", windowResizeHandler);
        // 自检轮询：布局矩形与「最后一次生效的矩形」不一致就补发，
        // 兜住最大化时原生事件丢失 / 高 DPI 下尺寸未落地的情况
        watchdog = setInterval(() => {
          void useWebchatStore().selfCheckBounds();
        }, 1200);
        // 挂载后立即同步一次，消除首帧黑边
        scheduleBounds(0);
      }
      if (!el && boundsTimer) {
        clearTimeout(boundsTimer);
        boundsTimer = null;
      }
    },

    /**
     * 右栏在客户区中的矩形（CSS 逻辑像素，与 Rust 侧 LogicalPosition 对应）。
     * 用 floor(left/top) + ceil(right/bottom) 取整：Math.round 会把小数部分抹掉，
     * 在高 DPI 缩放下叠加成「右侧一小条永远填不满」的缝隙。
     */
    rect(): Rect | null {
      if (!host) return null;
      const r = host.getBoundingClientRect();
      // 下限从 240×200 放宽到 80×60：布局过渡期间的瞬时尺寸也应该同步，
      // 否则 Webview 会停在旧位置留下黑边（窗口最大化瞬间右栏还没完全展开）
      if (r.width < 80 || r.height < 60) return null;
      const x = Math.floor(r.left);
      const y = Math.floor(r.top);
      return {
        x,
        y,
        width: Math.ceil(r.right) - x,
        height: Math.ceil(r.bottom) - y,
      };
    },

    /**
     * 折叠态下的兜底矩形。
     * 右栏折叠后 host 尺寸归零，rect() 会返回 null；但 Webview 仍必须挂载
     * （儿童模式下要在后台静默跑，才能接住 agent 发来的需求），
     * 所以用一个最小可用矩形先建起来，随后由 applyVisibility 隐藏。
     */
    fallbackRect() {
      if (!host) return null;
      const w = 320;
      const h = Math.max(200, window.innerHeight - 120);
      return { x: Math.max(0, window.innerWidth - w), y: 60, width: w, height: h };
    },

    /**
     * 真实输入兜底：豆包等站点有反自动化，会忽略 JS 合成点击/回车（isTrusted 校验），
     * 但 OS 级真实输入有效（已实机验证）。让 Rust 用 SendInput 在输入框位置
     * 「点击聚焦 + 回车」：坐标取右栏横向 70%、距底 60px（豆包 composer 布局实测值）。
     */
    async realEnterFallback(): Promise<boolean> {
      // Webview 隐藏时坐标落在主界面上，会把真实输入打到自家按钮上：必须先可见
      if (!this.shouldShow) return false;
      const r = this.rect();
      if (!r) return false;
      try {
        await api.injectRealEnter(r.x + Math.round(r.width * 0.7), r.y + r.height - 60);
        return true;
      } catch (e) {
        this.error = errMsg(e);
        return false;
      }
    },

    /**
     * 终极兜底：OS 级真实粘贴。
     * 千问这类 Lexical 富文本编辑器会丢弃 JS 合成输入（isTrusted 校验），
     * 改由 Rust 写系统剪贴板 + 真实点击输入框 + 真实 Ctrl+V，编辑器无法拦截。
     * box 为输入框中心相对网页视口的坐标（桥接实测）；缺失时按右栏布局估算。
     */
    async realPasteFallback(text: string, box?: { x?: number; y?: number }): Promise<boolean> {
      // Webview 隐藏时坐标落在主界面上：真实点击/粘贴会打到自家按钮，必须先可见
      if (!this.shouldShow) return false;
      const r = this.rect();
      if (!r) return false;
      const px =
        typeof box?.x === "number" ? r.x + Math.round(box.x) : r.x + Math.round(r.width * 0.7);
      const py =
        typeof box?.y === "number" ? r.y + Math.round(box.y) : r.y + r.height - 60;
      try {
        await api.injectRealPaste(px, py, text);
        return true;
      } catch (e) {
        this.error = errMsg(e);
        return false;
      }
    },

    /** 按当前状态显示/隐藏子 Webview（未创建时忽略） */
    async applyVisibility() {
      if (!this.mounted) return;
      try {
        await api.setWebChatVisible(this.shouldShow);
      } catch (e) {
        this.error = errMsg(e);
      }
    },

    /** 刷新右侧 AI 网页（网页内容空白/半截时手动重载） */
    async reload() {
      if (!this.mounted) return;
      try {
        await api.reloadWebChat();
      } catch (e) {
        this.error = errMsg(e);
      }
    },

    /**
     * 儿童模式/全屏模态强制隐藏 Webview：原生绘制层永远盖在 HTML 之上，
     * 单纯 CSS display:none 或 hide() 在某些情况无效；必须同时移到屏幕外。
     * 但 Webview 必须保持挂载（儿童模式后台静默跑 RPA 接需求）。
     */
    async hardHideWebview() {
      if (!this.mounted) return;
      try {
        // 先 hide（Tauri 原生层消失），再移到屏幕外（双保险）
        await api.setWebChatVisible(false);
        await api.setWebChatBounds(-10000, -10000, 320, 200);
        lastSent = null; // 位置已改：自检缓存失效，恢复时重新下发
      } catch (e) {
        this.error = errMsg(e);
      }
    },

    /**
     * 从折叠/儿童模式恢复 Webview 到右栏正确位置。
     * 右栏这时正在播放 220ms 宽度过渡：先等布局落位，再在隐藏状态下定位，最后显示，
     * 避免过渡期反复下发 / 显示后再 resize 造成的卡顿。
     */
    async restoreWebview() {
      if (!this.mounted) return;
      panelAnimating = true;
      await new Promise((r) => setTimeout(r, PANEL_ANIM_MS));
      panelAnimating = false;
      if (this.collapsed) return; // 期间又被折叠，保持隐藏
      lastSent = null;
      await this.updateBounds(true);
      await this.applyVisibility();
    },

    /** 挂载到右栏矩形（幂等）；失败按 0/2/5/10s 退避自动重连 */
    async attach(): Promise<string | null> {
      this.error = "";
      // 浏览器预览没有原生 Webview 层：直接说明原因，不做无意义的重连
      if (!DESKTOP) {
        this.error = "中间网页是桌面客户端专属功能；浏览器预览请直接访问 http://localhost:1420 查看界面。";
        return this.error;
      }
      const delays = [0, 2000, 5000, 10000];
      for (let i = 0; i < delays.length; i++) {
        if (i > 0) {
          if (!host) return null; // 期间离开了工作台，放弃重连
          this.error = `连接失败，${Math.round(delays[i] / 1000)}s 后自动重试（第 ${i}/${delays.length - 1} 次）…`;
          await new Promise((r) => setTimeout(r, delays[i]));
          this.error = "";
        }
        try {
          await this.ensureSites();
          const r = this.rect() ?? this.fallbackRect();
          if (!r) return this.error || null;
          await api.mountWebChat(this.currentSite || undefined, r.x, r.y, r.width, r.height);
          this.mounted = true;
          lastSent = null;
          await this.applyVisibility();
          // 页面初次加载可能触发 Webview 内部尺寸重置，稍后再同步一次
          scheduleBounds(300);
          // 桥接通常在页面 DOMContentLoaded 后注入：挂载后补发一次发送节奏
          void this.applySpeedMode();
          setTimeout(() => void this.applySpeedMode(), 1500);
          return this.error || null;
        } catch (e) {
          this.error = errMsg(e);
        }
      }
      return this.error || null;
    },

    /** 切换站点：已挂载时导航到新站点，未挂载时等右栏 attach */
    async switchSite(siteId: string): Promise<string | null> {
      await this.ensureSites();
      if (!this.sites.some((s) => s.id === siteId)) return "未找到该站点";
      this.currentSite = siteId;
      this.error = "";
      const r = this.rect() ?? this.fallbackRect();
      if (!host || !r) return null;
      try {
        await api.mountWebChat(siteId, r.x, r.y, r.width, r.height);
        this.mounted = true;
        lastSent = null;
        await this.applyVisibility();
        // 新页面加载后尺寸可能被系统重置，稍后再同步一次
        scheduleBounds(600);
        // 跨站点导航后桥接会重新注入：补发一次发送节奏
        void this.applySpeedMode();
        setTimeout(() => void this.applySpeedMode(), 1500);
        return null;
      } catch (e) {
        this.error = errMsg(e);
        return this.error;
      }
    },

    async updateBounds(force = false) {
      // 折叠态/展开过渡期原生层不可见或布局未定型：此时下发的都是中间值，
      // 每次 setWebChatBounds 都会让 Webview 重排一次，正是展开卡顿的来源。
      if (!force && (!this.shouldShow || panelAnimating)) return;
      const r = this.rect();
      if (!r || !this.mounted) return;
      // 与上次下发的矩形一致就跳过（自检轮询每 1.2s 一次，避免无谓 IPC）
      if (!force && lastSent && sameRect(lastSent, r)) return;
      lastSent = r;
      try {
        const res = await api.setWebChatBounds(r.x, r.y, r.width, r.height);
        if (!res.mounted) return;
        // Rust 侧会回读实际生效的尺寸：仍对不上说明这次没落地，清空缓存让自检继续补发
        // （不设上限：回读在 WebView2 里是异步的，需要多试几次才追上最终尺寸）
        const appliedW = res.width ?? r.width;
        const appliedH = res.height ?? r.height;
        if (Math.abs(appliedW - r.width) > 2 || Math.abs(appliedH - r.height) > 2) {
          lastSent = null;
          this.error = `网页区域同步未生效（${Math.round(appliedW)}×${Math.round(appliedH)} ≠ ${r.width}×${r.height}），正在重试…`;
          return;
        }
        if (this.error.startsWith("网页区域同步未生效")) this.error = "";
      } catch (e) {
        lastSent = null;
        this.error = errMsg(e);
      }
    },

    /** 自检：布局矩形和最后一次生效的矩形不一致就强制补发一次。
     *  原生 Webview 在窗口最大化时可能「回报成功但实际没落地」，所以这里用 force 绕过缓存。 */
    selfCheckBounds() {
      if (!this.mounted || !host || !this.shouldShow) return;
      const r = this.rect();
      if (!r) return;
      if (!lastSent || !sameRect(lastSent, r)) void this.updateBounds(true);
    },

    /** 弹窗打开/关闭：隐藏子 Webview，保证模态框能完整覆盖网页区域 */
    async setOverlay(open: boolean) {
      this.overlay = open;
      await this.applyVisibility();
    },

    /** Toast 气泡显示/消失：独立于弹窗 overlay，二者按「与」合成，气泡过期不会误放行仍开着的弹窗 */
    async setToastOverlay(open: boolean) {
      if (this.toastOverlay === open) return;
      this.toastOverlay = open;
      await this.applyVisibility();
    },

    /** 切换右栏折叠：折叠时隐藏 Webview 但保留挂载（后台静默运行） */
    async toggleCollapse() {
      const expanding = this.collapsed; // 当前是折叠态 → 本次是展开
      this.collapsed = !this.collapsed;
      if (!expanding) {
        // 折叠：原生层瞬时隐藏，之后 CSS 收拢空面板，全程没有任何原生 resize → 丝滑
        await this.applyVisibility();
        lastSent = null;
        return;
      }
      await this.restoreWebview();
    },

    /**
     * 向子 Webview 注入主题 CSS，让中间网页与本平台视觉统一。
     * 只改背景色、不改字体色——防止网页变成黑底黑字看不见。
     * 主题切换/站点切换/attach 成功后都应该调用。
     */
    async applyWebTheme(isDark: boolean, isKid: boolean) {
      if (!this.mounted) return;
      let css = "";
      if (isKid) {
        // 儿童模式：粉白背景（柔和不刺眼）
        css = `
          html, body {
            background: linear-gradient(180deg, #fff5f7 0%, #ffe4ec 100%) !important;
          }
        `;
      } else if (isDark) {
        // 深色模式：覆盖所有常见前端框架根节点 + AI 网站大容器
        // 注意：只改 background-color，完全不动 color / 字体，避免黑底黑字
        css = `
          html, body, #root, #__next, #app, .main-container, .app, .page {
            background-color: #1e1e1e !important;
          }
          /* AI 对话平台主容器 */
          [class*="chat-container"], [class*="conversation"], [class*="message-list"],
          [class*="main-content"], [class*="content-wrapper"], [class*="workspace"],
          .sidebar, [class*="sidebar"], [class*="nav-bar"], [class*="top-bar"],
          [class*="app-header"], [class*="app-main"], [class*="app-footer"] {
            background-color: #252526 !important;
          }
          /* 输入区 / 代码块容器 */
          [class*="input"], [class*="prompt"], [class*="editor"],
          [class*="textarea"], [class*="code-block"], pre {
            background-color: #2d2d30 !important;
          }
          /* 侧边栏 / 导航栏：更深一点与主内容区分开 */
          aside, nav, [class*="sidebar"] {
            background-color: #1a1a1a !important;
          }
        `;
      } else {
        // 浅色模式：网页自身可能还停在深色（跟随系统设置或站点记住了深色偏好），
        // 和平台的浅色界面严重割裂。这里强制白底 + light 配色方案：
        // color-scheme 能让遵循 prefers-color-scheme 的站点自动切回浅色主题，
        // 背景 !important 负责兜住那些写死深色底的站点。
        css = `
          html { color-scheme: light !important; }
          html, body, #root, #__next, #app, .main-container, .app, .page {
            background-color: #ffffff !important;
          }
          body { color: #1d1e20 !important; }
        `;
      }
      // 中间网页内的滚动条也统一成平台的极客风：6px、半透明、无轨道
      const thumb = isDark ? "rgba(255,255,255,0.18)" : "rgba(0,0,0,0.18)";
      css = `
        ::-webkit-scrollbar { width: 6px !important; height: 6px !important; }
        ::-webkit-scrollbar-track { background: transparent !important; }
        ::-webkit-scrollbar-thumb { background: ${thumb} !important; border-radius: 3px !important; }
        ::-webkit-scrollbar-thumb:hover { background: ${thumb.replace("0.18", "0.36")} !important; }
        html { scrollbar-width: thin !important; scrollbar-color: ${thumb} transparent !important; }
      ` + css;
      const script = `
        (function() {
          var old = document.getElementById('__wte_theme');
          if (old) old.remove();
          ${css
            ? `
          var s = document.createElement('style');
          s.id = '__wte_theme';
          s.setAttribute('data-wte', 'theme-inject');
          s.type = 'text/css';
          s.textContent = ${JSON.stringify(css)};
          (document.head || document.documentElement).appendChild(s);
          `
            : ""}
        })();
      `;
      try {
        await api.execWebviewScript(script);
      } catch {
        // 注入失败静默：网页 DOM 变了导致选择器失效是常态，不影响主流程
      }
    },

    /** 离开工作台（如进入设置页）时隐藏子 Webview，保留页面状态 */
    async detach() {
      observer?.disconnect();
      observer = null;
      if (windowResizeHandler) {
        window.removeEventListener("resize", windowResizeHandler);
        windowResizeHandler = null;
      }
      if (watchdog) {
        clearInterval(watchdog);
        watchdog = null;
      }
      for (const t of burstTimers) clearTimeout(t);
      burstTimers = [];
      lastSent = null;
      host = null;
      this.onWorkbench = false;
      if (boundsTimer) {
        clearTimeout(boundsTimer);
        boundsTimer = null;
      }
      await this.applyVisibility();
    },

    /**
     * 副脑 RPA 问答：代发问题并等待纯文本回复（桥接 web-ai-brain-reply 事件）。
     * 外层超时 = timeoutMs + 2s 兜底；桥接超时/失败/忙碌都会 reject，由调用方降级。
     */
    async brainAsk(prompt: string, timeoutMs = 30000): Promise<string> {
      if (!this.mounted) throw new Error("网页尚未挂载");
      return new Promise<string>((resolve, reject) => {
        let un: (() => void) | null = null;
        const timer = setTimeout(() => {
          un?.();
          reject(new Error("timeout"));
        }, timeoutMs + 2000);
        onWebAiBrainReply((p) => {
          clearTimeout(timer);
          un?.();
          if (p.ok && p.text) resolve(p.text);
          else reject(new Error(p.reason || "failed"));
        }).then((fn) => (un = fn));
        api.sendWebBrainPrompt(prompt, timeoutMs).catch((e) => {
          clearTimeout(timer);
          un?.();
          reject(e);
        });
      });
    },

    /** 提取网页精简 DOM（桥接 web-ai-dom 事件），供自愈使用 */
    async extractDom(timeoutMs = 10000): Promise<string> {
      if (!this.mounted) throw new Error("网页尚未挂载");
      return new Promise<string>((resolve, reject) => {
        let un: (() => void) | null = null;
        const timer = setTimeout(() => {
          un?.();
          reject(new Error("timeout"));
        }, timeoutMs);
        onWebAiDom((p) => {
          clearTimeout(timer);
          un?.();
          if (p.dom && p.dom.trim()) resolve(p.dom);
          else reject(new Error("empty-dom"));
        }).then((fn) => (un = fn));
        api.extractWebDom().catch((e) => {
          clearTimeout(timer);
          un?.();
          reject(e);
        });
      });
    },

    /**
     * 📸 截图转代码：选本地图片 → 确保网页已挂载 → RPA 注入附件框 → 自动发送指令。
     * 入口统一放在左侧工具栏，日志写入「执行日志」。
     */
    async sendScreenshot(prompt = "请参考这张图片，帮我写出对应的程序。"): Promise<void> {
      if (this.shotBusy) return;
      this.shotBusy = true;
      try {
        const path = await api.pickImage();
        if (!path) return; // 用户取消
        await this.uploadImage(path, prompt);
      } finally {
        this.shotBusy = false;
      }
    },

    /**
     * 上传指定图片到网页 AI（不弹选图框）：对话框里的截屏/选图附件走这里。
     * 返回是否成功，供调用方决定是否清空草稿与附件。
     */
    async sendImage(path: string, prompt: string): Promise<boolean> {
      if (this.shotBusy) return false;
      this.shotBusy = true;
      try {
        return await this.uploadImage(path, prompt);
      } finally {
        this.shotBusy = false;
      }
    },

    /** 内部实现：挂载检查 + RPA 注入附件 + 自动发送指令 */
    async uploadImage(path: string, prompt: string): Promise<boolean> {
      const log = useLogStore();
      try {
        if (!this.mounted) {
          const err = await this.attach();
          if (err) {
            log.push("SYS", `网页尚未挂载，无法上传图片：${err}`, "err");
            return false;
          }
        }
        const r = await api.sendWebImage(path, prompt);
        log.push(
          "WEB",
          `📸 已把图片上传到网页（${r.fileName}，${(r.bytes / 1024).toFixed(0)} KB），指令已自动发送`,
          "ok",
        );
        return true;
      } catch (e) {
        log.push("SYS", `截图上传失败：${errMsg(e)}`, "err");
        return false;
      }
    },

    /** 自愈重挂载：关闭子 Webview 后重新 attach（新注入的桥接带上修复后的选择器） */
    async remount(): Promise<string | null> {
      try {
        await api.closeWebChat();
      } catch {
        // 已关闭则忽略
      }
      this.mounted = false;
      return this.attach();
    },
  },
});
