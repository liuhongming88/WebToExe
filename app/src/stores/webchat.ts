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

/** 右栏容器（由 RightPanel 挂载时注册） */
let host: HTMLElement | null = null;
let observer: ResizeObserver | null = null;
let boundsTimer: ReturnType<typeof setTimeout> | null = null;
let windowResizeHandler: (() => void) | null = null;

/** 防抖后同步 bounds：50ms（原 120ms 太长导致窗口最大化时黑边可见一段时间） */
function scheduleBounds(delay = 50) {
  if (boundsTimer) clearTimeout(boundsTimer);
  boundsTimer = setTimeout(() => {
    boundsTimer = null;
    void useWebchatStore().updateBounds();
  }, delay);
}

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
    /** 右栏是否被用户手动折叠（折叠时隐藏 Webview 但不 unmount，节省后台开销） */
    collapsed: false,
  }),
  getters: {
    currentSiteInfo(state): WebSiteInfo | null {
      return state.sites.find((s) => s.id === state.currentSite) ?? null;
    },
    currentSiteName(state): string {
      return state.sites.find((s) => s.id === state.currentSite)?.name || "网页";
    },
    /** 子 Webview 当前是否应该可见 */
    shouldShow(state): boolean {
      return state.onWorkbench && !state.overlay && state.mounted && !state.collapsed;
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

    bindHost(el: HTMLElement | null) {
      host = el;
      this.onWorkbench = Boolean(el);
      observer?.disconnect();
      observer = null;
      // 清理旧的 window resize 监听
      if (windowResizeHandler) {
        window.removeEventListener("resize", windowResizeHandler);
        windowResizeHandler = null;
      }
      if (el) {
        // ResizeObserver：右栏自身尺寸变化（折叠/展开、分栏拖动、子组件布局变化）
        observer = new ResizeObserver(() => scheduleBounds(50));
        observer.observe(el);
        // window resize：窗口最大化/还原时，部分浏览器 ResizeObserver 在 flex 子项上触发延迟，
        // 这里额外监听整个窗口尺寸变化，保证 Webview 立即跟随（防抖 50ms）
        windowResizeHandler = () => scheduleBounds(50);
        window.addEventListener("resize", windowResizeHandler);
        // 挂载后立即同步一次，消除首帧黑边
        scheduleBounds(0);
      }
      if (!el && boundsTimer) {
        clearTimeout(boundsTimer);
        boundsTimer = null;
      }
    },

    /** 右栏在客户区中的矩形（CSS 逻辑像素，与 Rust 侧 LogicalPosition 对应） */
    rect() {
      if (!host) return null;
      const r = host.getBoundingClientRect();
      // 下限从 240×200 放宽到 80×60：布局过渡期间的瞬时尺寸也应该同步，
      // 否则 Webview 会停在旧位置留下黑边（窗口最大化瞬间右栏还没完全展开）
      if (r.width < 80 || r.height < 60) return null;
      return {
        x: Math.round(r.left),
        y: Math.round(r.top),
        width: Math.round(r.width),
        height: Math.round(r.height),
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

    /** 按当前状态显示/隐藏子 Webview（未创建时忽略） */
    async applyVisibility() {
      if (!this.mounted) return;
      try {
        await api.setWebChatVisible(this.shouldShow);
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
      } catch (e) {
        this.error = errMsg(e);
      }
    },

    /**
     * 从儿童模式/模态恢复 Webview 到右栏正确位置。
     */
    async restoreWebview() {
      if (!this.mounted) return;
      // 先 show（让 Tauri 原生层可见），再同步到正确 bounds
      await api.setWebChatVisible(true);
      scheduleBounds(0); // 立即一次 + ResizeObserver 会触发后续同步
    },

    /** 挂载到右栏矩形（幂等）；失败按 0/2/5/10s 退避自动重连 */
    async attach(): Promise<string | null> {
      this.error = "";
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
          await this.applyVisibility();
          // 页面初次加载可能触发 Webview 内部尺寸重置，稍后再同步一次
          scheduleBounds(300);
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
        await this.applyVisibility();
        // 新页面加载后尺寸可能被系统重置，稍后再同步一次
        scheduleBounds(600);
        return null;
      } catch (e) {
        this.error = errMsg(e);
        return this.error;
      }
    },

    async updateBounds() {
      const r = this.rect();
      if (!r || !this.mounted) return;
      try {
        await api.setWebChatBounds(r.x, r.y, r.width, r.height);
      } catch (e) {
        this.error = errMsg(e);
      }
    },

    /** 弹窗打开/关闭：隐藏子 Webview，保证模态框能完整覆盖网页区域 */
    async setOverlay(open: boolean) {
      this.overlay = open;
      await this.applyVisibility();
    },

    /** 切换右栏折叠：折叠时隐藏 Webview 但保留挂载（后台静默运行） */
    async toggleCollapse() {
      this.collapsed = !this.collapsed;
      await this.applyVisibility();
      // 折叠/展开后尺寸变化，防抖 50ms 后同步 bounds
      scheduleBounds(50);
    },

    /**
     * 向子 Webview 注入主题 CSS，让右侧网页与本平台视觉统一。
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
        // 浅色模式：清除注入样式（恢复网页原主题）
        css = "";
      }
      // 构造注入脚本：先清理旧的 __wte_theme style 标签再注入新的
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
