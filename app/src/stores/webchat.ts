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

function scheduleBounds(delay = 120) {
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
      return state.onWorkbench && !state.overlay && state.mounted;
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
      if (el) {
        // 窗口缩放、分栏拖动都会改变右栏尺寸；同步子 Webview 的矩形
        observer = new ResizeObserver(() => scheduleBounds());
        observer.observe(el);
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
      if (r.width < 240 || r.height < 200) return null;
      return {
        x: Math.round(r.left),
        y: Math.round(r.top),
        width: Math.round(r.width),
        height: Math.round(r.height),
      };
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
          const r = this.rect();
          if (!r) return this.error || null;
          await api.mountWebChat(this.currentSite || undefined, r.x, r.y, r.width, r.height);
          this.mounted = true;
          await this.applyVisibility();
          // 页面初次加载时子 Webview 可能被系统重置尺寸，稍后再同步一次
          scheduleBounds(400);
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
      const r = this.rect();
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

    /** 离开工作台（如进入设置页）时隐藏子 Webview，保留页面状态 */
    async detach() {
      observer?.disconnect();
      observer = null;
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
