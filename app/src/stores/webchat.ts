// 右侧「AI 网页」常驻区 store。
//
// 网页通过 Tauri 2 多 Webview（Window::add_child）嵌在主窗口内部，
// 由前端把右栏容器的 getBoundingClientRect（逻辑像素）传给 Rust 定位。
// 与原独立窗口方案相比，子 Webview 与 Vue 界面同属一个窗口，
// 不再有“网页永远置顶遮住弹窗”的问题；代价是原生绘制层仍盖在 HTML 之上，
// 所以弹窗打开时需显式隐藏子 Webview（挂断后页面状态保留）。
import { defineStore } from "pinia";
import { api, errMsg, isTauriReady, type WebSiteInfo } from "../api/invoke";
import { onWebAiBrainReply, onWebAiDom, onWebAiModal } from "../api/events";
import { useLogStore } from "./log";
import { useThemeStore } from "./theme";
import { useKidmodeStore } from "./kidmode";
import { useDevmodeStore } from "./devmode";

/** 网页主题模式（与桥接 __WTE_APPLY_THEME__ 的取值一致）。off = 不干预站点配色 */
export type WebThemeMode = "dark" | "light" | "kid" | "off";

/** 「网页跟随平台深色」开关（默认关：网页保持自己配色，用户可显式打开） */
const LS_WEB_THEME_FOLLOW = "webtoexe.webThemeFollow";
function readWebThemeFollow(): boolean {
  try {
    // 默认不跟随：网页只是被嵌进中栏，站点自己浅色就浅色、深色就深色。
    // 过去默认跟随会强制给站点换肤，出现「白底浅字看不清 / 一层遮罩」。
    // 只有用户显式打开（localStorage 存 "1"）才让网页跟随平台深浅色。
    const v = localStorage.getItem(LS_WEB_THEME_FOLLOW);
    if (v === null) return false;
    return v === "1";
  } catch {
    return false;
  }
}

/** 右栏容器（由 RightPanel 挂载时注册） */
let host: HTMLElement | null = null;
/** 网页弹窗探测事件的反注册（bindModalWatch 幂等，全局只挂一次） */
let modalUnlisten: (() => void) | null = null;
let observer: ResizeObserver | null = null;
let boundsTimer: ReturnType<typeof setTimeout> | null = null;
let windowResizeHandler: (() => void) | null = null;
/** 弹窗置顶守卫：宿主弹层盖住网页矩形时临时隐藏原生子 Webview（MutationObserver 驱动） */
let popupObserver: MutationObserver | null = null;
let popupEvalTimers: ReturnType<typeof setTimeout>[] = [];
let popupGuardStarted = false;
/** 主窗口当前是否最小化（Rust `window://minimized` 事件同步；最小化期间禁止任何 show） */
let windowMinimized = false;
/** 最近一次已下发的原生显隐状态（去抖，避免 resize/弹层判定反复 show/hide 闪烁） */
let lastVisible: boolean | null = null;
let windowGuardStarted = false;
/** `window://minimized` 监听的解除函数（必须持有，否则热重载会重复绑定） */
let windowGuardUnlisten: (() => void) | null = null;

/**
 * 监听主窗口最小化/恢复（Rust 在 `sync_child_webview_visibility` 里发出）。
 *
 * 恢复时不在这里抢先 show：等一帧让中栏布局落位、重发矩形后再显示，
 * 避免「先按旧位置出现、再跳一下」的割裂感；开发者模式下则保持隐藏。
 */
async function ensureWindowStateGuard() {
  if (windowGuardStarted) return;
  windowGuardStarted = true;
  try {
    const { listen } = await import("@tauri-apps/api/event");
    const unlisten = await listen<boolean>("window://minimized", (e) => {
      const st = useWebchatStore();
      if (e.payload) {
        windowMinimized = true;
        lastVisible = false; // Rust 已原生隐藏，前端无需重复调用
        return;
      }
      windowMinimized = false;
      lastVisible = null; // 恢复后强制重新下发一次显隐
      requestAnimationFrame(() => {
        void (async () => {
          await st.updateBounds(true);
          await st.applyVisibility();
        })();
      });
    });
    windowGuardUnlisten = unlisten;
  } catch {
    windowGuardStarted = false; // 失败允许下次重试
    windowGuardUnlisten = null;
  }
}

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 最后一次成功生效的矩形：自检轮询发现与当前布局不一致时就补发一次 */
let lastSent: Rect | null = null;
/**
 * 原生层**回读**到的实际矩形（Rust 回传）。
 * 用途：原生层可能和 DOM 悄悄不一致——最典型的是 WebView2 `SetParentWindow`
 * 之后坐标基准被重定基（网页整体偏到左边），此时 DOM 没变、`lastSent` 也没变，
 * 光比对 DOM 永远发现不了。自检必须拿「原生实际值」和「DOM 值」比。
 */
let lastApplied: Rect | null = null;
/** 矩形不一致日志的节流时间戳（毫秒） */
let lastDriftLog = 0;
/** 尺寸补发定时器（窗口最大化/还原过渡期连发几次） */
let burstTimers: ReturnType<typeof setTimeout>[] = [];
/** 自检轮询：窗口尺寸变化的原生事件在最大化时可能丢失，兜底保证最终一致 */
let watchdog: ReturnType<typeof setInterval> | null = null;
/** 右栏正在播放展开/折叠的 CSS 宽度过渡：中途的布局矩形是中间值，下发给原生层只会抖 */
let panelAnimating = false;
/** 右栏宽度过渡时长（MainLayout 里 .right 是 220ms，这里留 20ms 余量等布局真正落位） */
const PANEL_ANIM_MS = 240;

/**
 * 界面 DPI 缩放比（100% = 1）。
 *
 * 🔑 子 Webview 是**物理像素**的原生层，而 `getBoundingClientRect` 给的是 CSS 逻辑像素。
 * 中间隔着「CSS zoom + 系统 DPI 换算」两层，只要有一层没对齐，矩形就会大一圈或小一圈，
 * 表现就是网页右侧/底部被裁、或者反过来压住左右两栏。所以这里不再让 Rust 猜：
 * 前端自己乘出**物理像素**下发，Rust 只做 `PhysicalPosition/PhysicalSize` 的直给。
 */
function dpr(): number {
  const v = typeof window !== "undefined" ? window.devicePixelRatio : 1;
  return Number.isFinite(v) && v > 1e-6 ? v : 1;
}

/**
 * CSS 像素 → 物理像素的**真实**倍率（1 = 不缩放）。
 *
 * 不能用 `devicePixelRatio` 硬算：进程 DPI 未感知时 Windows 会把坐标虚拟化，
 * dpr 报 1、实际屏却是 175%，两者差一倍以上。唯一可信的来源是原生窗口自己报的
 * `innerSize()`（物理）除以 `window.innerWidth`（CSS），这个比值同时把
 * 系统 DPI 虚拟化和 CSS zoom 都算进去，乘出来的矩形必然落在窗口的真实像素空间里。
 * 读不到时退回 devicePixelRatio。
 */
let nativeScale = 0;

function cssToPhysical(): number {
  if (nativeScale > 0) return nativeScale;
  return dpr();
}

/** 从原生窗口刷新倍率（挂载 / 窗口尺寸变化时调用；失败保留旧值） */
async function refreshNativeScale(): Promise<void> {
  try {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    const w = getCurrentWindow();
    const size = await w.innerSize();
    const cw = window.innerWidth;
    const ch = window.innerHeight;
    if (cw > 0 && ch > 0 && size.width > 0 && size.height > 0) {
      // 宽高各自算一遍取平均，容忍取整误差
      nativeScale = ((size.width / cw) + (size.height / ch)) / 2;
    }
  } catch {
    // 浏览器预览 / 桥接未就绪：保留旧值
  }
}

/** CSS 矩形（未缩放）→ 窗口客户区物理像素矩形；超出窗口的部分一律裁掉 */
function toPhysical(r: Rect): Rect {
  const s = cssToPhysical();
  const cw = Math.round(window.innerWidth * s);
  const ch = Math.round(window.innerHeight * s);
  const x = Math.round(r.x * s);
  const y = Math.round(r.y * s);
  const maxW = Math.max(1, cw - x);
  const maxH = Math.max(1, ch - y);
  return {
    x,
    y,
    width: Math.min(Math.round(r.width * s), maxW),
    height: Math.min(Math.round(r.height * s), maxH),
  };
}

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

/** 发送节奏已固化「正常」档：注入后随机停顿 0.8~1.5 秒再点击，分段休息 2 秒（不再提供三档） */
const FIXED_SPEED = "normal";

/**
 * 弹层候选选择器：类名/角色命中关键字的元素才参与判定，
 * 再经「可见 + 定位 + 最小尺寸 + 与网页矩形相交」四重过滤压误报。
 * 类名对齐现有弹层根类：rg-mask / fg-mask / up-mask / np-mask / mask / ext-popover / dk-pop / scav-bubble…
 * 关键字尽量收敛（避免误伤常驻 UI）：modal / dialog / overlay / mask / pop / drawer / sheet /
 * bubble / menu / dropdown / toast / gate / confirm / notice / alert。
 */
const POPUP_SEL =
  ["modal", "dialog", "overlay", "mask", "pop", "drawer", "sheet", "bubble", "menu", "dropdown", "toast", "gate", "confirm", "notice", "alert"]
    .map((k) => `[class*="${k}"],[class*="${k[0].toUpperCase() + k.slice(1)}"]`)
    .join(",") + ',[role="dialog"],[role="alertdialog"],[role="menu"],[role="listbox"]';

/** 判定当前是否有宿主弹层盖在网页矩形上（命中任一即需临时隐藏原生层） */
function evaluatePopups() {
  const st = useWebchatStore();
  let found = false;
  const r = st.rect();
  if (r) {
    const l = r.x;
    const t = r.y;
    const rt = r.x + r.width;
    const bm = r.y + r.height;
    const hits = (el: Element): boolean => {
      if (!(el instanceof HTMLElement)) return false;
      if (host && host.contains(el)) return false; // 网页占位层本来就设计在原生层下面，跳过
      const cs = getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden") return false;
      if (cs.pointerEvents === "none") return false; // 纯容器/穿透层不算弹层
      if (cs.position !== "fixed" && cs.position !== "absolute") return false;
      const b = el.getBoundingClientRect();
      // 小于 100x50 的多为 tooltip / 小徽标：为它们闪藏网页不值得
      if (b.width < 100 || b.height < 50) return false;
      if (b.right <= l || b.left >= rt || b.bottom <= t || b.top >= bm) return false; // 不与网页相交
      return true;
    };
    // 第一轮：类名/角色命中的标准弹层
    for (const el of document.querySelectorAll(POPUP_SEL)) {
      if (hits(el)) {
        found = true;
        break;
      }
    }
    // 第二轮几何兜底：关键字都没命中时，扫一遍固定定位元素，
    // 覆盖 ≥70% 视口的「全屏遮罩」类也按弹层处理（防新弹窗类名不在关键字表里漏网）。
    if (!found) {
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      for (const el of document.querySelectorAll('[style*="fixed"], [class*="overlay"], [class*="modal"], [class*="dialog"]')) {
        if (!hits(el)) continue;
        const b = el.getBoundingClientRect();
        if (b.width >= vw * 0.7 && b.height >= vh * 0.7) {
          found = true;
          break;
        }
      }
    }
  }
  if (st.popupOpen !== found) {
    st.popupOpen = found;
    void st.applyVisibility();
  }
}

/** 弹层出现/消失带 CSS 过渡：防抖后再判，并补一次延迟判定兜底动画中间态 */
function schedulePopupEval() {
  for (const t of popupEvalTimers) clearTimeout(t);
  popupEvalTimers = [90, 400].map((d) => setTimeout(evaluatePopups, d));
}

/** 浏览器预览（Trae 预览 / 普通浏览器）里没有 Tauri 原生层，中间网页无法嵌入 */
const DESKTOP = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

/** 被用户删除（隐藏）的内置站点 id，本地持久化；内置适配器在安装目录不可写，故用隐藏代替真删 */
const HIDDEN_SITES_KEY = "__wte_hidden_sites";

/**
 * 已下线的内置站点：后端 adapters.json 已移除，但老安装包 / 老配置里可能还残留，
 * 前端这里再兜一刀，保证站点列表、切换弹窗、自动路由都看不到也选不到。
 * tongyi（通义千问）：页面结构频繁变、注入常失败，按产品要求下线。
 */
export const RETIRED_SITE_IDS: readonly string[] = ["tongyi"];

/** 站点是否已被产品下线（不应出现在任何列表里） */
export function isRetiredSite(id: string): boolean {
  return RETIRED_SITE_IDS.includes(String(id ?? "").trim().toLowerCase());
}
function readHiddenSites(): string[] {
  try {
    const raw = localStorage.getItem(HIDDEN_SITES_KEY);
    const arr = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr) ? arr.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/** 用户指定的默认网页 AI（持久化；未指定时用后端 adapters.json 的 defaultSite） */
const DEFAULT_SITE_KEY = "__wte_default_web_site";
function readDefaultSite(): string {
  try {
    return (localStorage.getItem(DEFAULT_SITE_KEY) ?? "").trim();
  } catch {
    return "";
  }
}

export const useWebchatStore = defineStore("webchat", {
  state: () => ({
    error: "",
    /** 可选站点（由后端 adapters.json 提供） */
    sites: [] as WebSiteInfo[],
    defaultSite: readDefaultSite(),
    /** 当前选中的站点 id */
    currentSite: "",
    /** 已删除（隐藏）的站点 id 列表，持久化在 localStorage，可一键恢复 */
    hiddenSites: readHiddenSites(),
    sitesLoaded: false,
    /** 子 Webview 是否已创建（创建后常驻，切页面只隐藏不销毁） */
    mounted: false,
    /** 工作台右栏是否挂载（离开工作台为 false） */
    onWorkbench: false,
    /** 启动屏闸门：开机动画未播完前网页子窗口一律隐藏，播完 markSplashReady() 放行 */
    splashReady: false,
    /** 弹窗置顶守卫：宿主弹层正盖在网页矩形上（此刻原生子 Webview 必须让位） */
    popupOpen: false,
    /** 弹窗等遮罩层是否打开（打开时隐藏子 Webview，确保弹窗完整可见） */
    overlay: false,
    /** 是否有 Toast 气泡正在显示（原生 Webview 图层永远盖住 HTML，气泡置顶期间临时隐藏网页） */
    toastOverlay: false,
    /**
     * 网页自身弹窗是否打开（登录框 / 对话框 / 全屏遮罩等，由桥接探测回传）。
     * 打开时中栏的悬浮岛控制坞自动隐藏（避免和网页弹窗叠在一起），关闭后自动恢复。
     */
    pageModalOpen: false,
    /** 右栏是否被用户手动折叠（折叠时隐藏 Webview 但不 unmount，节省后台开销） */
    collapsed: false,
    /**
     * 模式级强制隐藏（开发者模式）：优先于所有布局矩形同步逻辑。
     * 与 collapsed 分开，避免开发者模式退出后把用户手动折叠的右栏强行展开。
     */
    modeHidden: false,
    /** 发送节奏（已固化「正常」，仅用于挂载后向网页桥接下发一次） */
    /** 截图转代码上传中（左侧工具栏按钮据此禁用防连点） */
    shotBusy: false,
    /**
     * 网页是否跟随平台深/浅色（默认 false）。
     * false 时我们给网页下发 `off`：不注入任何配色、不点站点主题按钮，
     * 站点自己白就白、深就深 —— 也绝不会反过来牵动平台主题。
     */
    webThemeFollow: readWebThemeFollow(),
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
    /** 挂载瞬间的初始可见性判定（不含 mounted：attach 调用时还没置位） */
    gateVisible(state): boolean {
      return (
        state.splashReady &&
        state.onWorkbench &&
        !state.overlay &&
        !state.toastOverlay &&
        !state.popupOpen &&
        !state.collapsed &&
        !state.modeHidden
      );
    },
    /** 子 Webview 当前是否应该可见 */
    shouldShow(): boolean {
      // getter 之间用 this 互访（state 参数拿不到其他 getter）
      return this.gateVisible && this.mounted;
    },
  },
  actions: {
    /** 启动屏播放完毕：放行网页子窗口（挂载且条件满足时立即亮出，此前一直保持隐藏） */
    async markSplashReady() {
      if (this.splashReady) return;
      this.splashReady = true;
      // 启动阶段挂载失败（bridge 未就绪 / add_child 瞬时失败）时，放行瞬间自动补救一次：
      // 否则中栏会一直停在「内部错误，请查看日志」，必须手点「重新加载网页」才恢复。
      // Rust 的 mount_web_chat 对已存在 Webview 走幂等分支，重复挂载安全；
      // attach 成功后会自行 applyVisibility() 亮出网页。
      if (!this.mounted || this.error) {
        void this.attach();
      }
      await this.applyVisibility();
    },

    /**
     * 弹窗置顶守卫（桌面端一次性挂载）：监听宿主 DOM，
     * 任何盖到网页矩形上的弹层（mask/pop/dialog/bubble…）都会临时隐藏原生子 Webview，
     * 关闭后自动恢复。原生绘制层永远盖在 HTML 之上，这是让弹窗「始终在顶层」的唯一途径。
     */
    startPopupGuard() {
      if (!DESKTOP || popupGuardStarted || typeof MutationObserver === "undefined") return;
      popupGuardStarted = true;
      popupObserver = new MutationObserver(schedulePopupEval);
      popupObserver.observe(document.body, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ["class", "style"],
      });
      // 网页矩形随布局变化（折叠/拖动/最大化）也会改变相交关系，一并重判
      window.addEventListener("resize", schedulePopupEval);
      schedulePopupEval();
    },

    /** 拉取站点清单（只请求一次）；失败时保留错误文案，不影响默认站点打开 */
    async ensureSites() {
      if (this.sitesLoaded) return;
      try {
        const r = await api.getWebSites();
        const hidden = this.hiddenSites;
        // 三重过滤：已下线站点（如千问）> 用户隐藏 > 其余照常
        this.sites = r.sites.filter((s) => !isRetiredSite(s.id) && !hidden.includes(s.id));
        // 用户在「🌐 网页 AI 站点」里点过「设为默认」→ 以本地设置为准（后端内置值只作兜底）
        const savedDefault = readDefaultSite();
        const visibleIds = new Set(this.sites.map((s) => s.id));
        // 后端默认站也可能是已下线站点（老配置）→ 落回第一个可用站点
        const backendDefault = isRetiredSite(r.defaultSite) ? "" : r.defaultSite;
        this.defaultSite =
          savedDefault && visibleIds.has(savedDefault)
            ? savedDefault
            : backendDefault || this.sites[0]?.id || "";
        const visible = (id: string) => this.sites.some((s) => s.id === id);
        // 当前站点被删除（隐藏）时，自动落到默认站或第一个还存在的站点
        if (!this.currentSite || !visible(this.currentSite)) {
          this.currentSite =
            (this.defaultSite && visible(this.defaultSite) ? this.defaultSite : "") ||
            this.sites[0]?.id ||
            "";
        }
        this.sitesLoaded = true;
      } catch (e) {
        this.error = `站点清单加载失败：${errMsg(e)}`;
      }
    },

    /**
     * 一键添加网页：输入网址 → 后端注册为自定义站点并落盘 → 刷新清单 → 立即挂到中栏。
     * 返回错误文案（成功为 null）。同域名重复添加会直接复用既有站点。
     */
    async addSite(rawUrl: string): Promise<string | null> {
      const url = rawUrl.trim();
      if (!url) return "请输入网页网址";
      try {
        const r = await api.addWebSite(url);
        this.sitesLoaded = false;
        this.error = "";
        await this.ensureSites();
        if (this.error) return this.error;
        return await this.switchSite(r.siteId);
      } catch (e) {
        const detail = (e as { detail?: string } | null)?.detail?.trim();
        return detail ? `${errMsg(e)}：${detail}` : errMsg(e);
      }
    },

    /** 设为默认网页 AI：持久化到本地，之后未手动指定站点时都用它（auto 路由也随之优先）。 */
    setDefaultSite(siteId: string) {
      this.defaultSite = siteId;
      try {
        if (siteId) localStorage.setItem(DEFAULT_SITE_KEY, siteId);
        else localStorage.removeItem(DEFAULT_SITE_KEY);
      } catch {
        /* 隐私模式：仅在本次会话内生效 */
      }
    },

    /** 删除自定义站点（内置站点如豆包/DeepSeek 后端会拒绝）。返回错误文案，成功为 null。 */
    async deleteSite(siteId: string): Promise<string | null> {
      try {
        await api.deleteWebSite(siteId);
        await this.refreshSites();
        return null;
      } catch (e) {
        const detail = (e as { detail?: string } | null)?.detail?.trim();
        const msg = detail ? `${errMsg(e)}：${detail}` : errMsg(e);
        if (msg.includes("WEB_SITE_BUILTIN")) return "内置站点不能删除";
        if (msg.includes("WEB_SITE_NOT_FOUND")) return "站点不存在";
        return msg;
      }
    },

    /**
     * 删除站点：自定义站点走后端真删除；内置站点（deepseek/doubao/tongyi）
     * 适配器在安装目录不可写，改为本地隐藏——立刻从模型列表消失，可一键恢复。
     */
    async hideSite(siteId: string): Promise<string | null> {
      const isCustom = !!this.sites.find((s) => s.id === siteId)?.isCustom;
      if (isCustom) return await this.deleteSite(siteId);
      if (!this.hiddenSites.includes(siteId)) {
        this.hiddenSites = [...this.hiddenSites, siteId];
        this.persistHiddenSites();
      }
      await this.refreshSites();
      return null;
    },

    /** 恢复所有被隐藏的内置站点 */
    async restoreHiddenSites(): Promise<void> {
      this.hiddenSites = [];
      this.persistHiddenSites();
      await this.refreshSites();
    },

    persistHiddenSites(): void {
      try {
        localStorage.setItem(HIDDEN_SITES_KEY, JSON.stringify(this.hiddenSites));
      } catch {
        /* localStorage 不可用时忽略 */
      }
    },

    /** 刷新站点清单（重新拉取后端） */
    async refreshSites(): Promise<void> {
      this.sitesLoaded = false;
      this.error = "";
      await this.ensureSites();
    },

    /**
     * 固化下发「正常」发送节奏给网页桥接。
     * 页面刚加载时桥接可能还没注入，脚本内部会每 250ms 重试（最多 30 秒）；
     * 同时覆写站点自身 localStorage 里可能残留的 fast/slow 旧值。
     */
    async applySpeedMode() {
      if (!this.mounted) return;
      const mode = FIXED_SPEED;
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
      lastApplied = null;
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
          // 窗口尺寸变化时倍率可能变（跨屏/DPI 切换）：先刷新再排期下发
          void refreshNativeScale().then(() => scheduleBounds(50));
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
      // 🔑 直接取**视觉矩形**，不要按 zoom 折算。
      // 全局 UI 缩放走 CSS zoom，`getBoundingClientRect` 返回的已经是放大后的视觉值，
      // 而原生子 Webview 是画在 HTML 之上的物理层：它必须**盖在栏位肉眼可见的位置**上，
      // 所以口径就是视觉矩形。（曾经为了「消除 10% 溢出」把它除以 zoom，结果每边缩 10%，
      // 网页缩在栏中间、右侧留黑——那是把 DPI 虚拟化的锅算到了 zoom 头上。）
      const x = Math.floor(r.left);
      const y = Math.floor(r.top);
      const w = Math.ceil(r.right) - x;
      const h = Math.ceil(r.bottom) - y;
      return { x, y, width: w, height: h };
    },

    /** 右栏在窗口客户区的**物理像素**矩形（下发给原生层的唯一口径） */
    physicalRect(): Rect | null {
      const r = this.rect();
      return r ? toPhysical(r) : null;
    },

    /** 几何诊断：一次性把「CSS 视口 / dpr / 原生客户区 / DOM 矩形」全落盘。
     *  矩形偏位只可能是这几项之一对不上，落盘后一眼能定位，不必再靠猜。 */
    async logGeometry(sent: Rect): Promise<void> {
      let native = "";
      try {
        const { getCurrentWindow } = await import("@tauri-apps/api/window");
        const w = getCurrentWindow();
        const size = await w.innerSize();
        native = `${size.width}×${size.height}@${await w.scaleFactor()}`;
      } catch {
        native = "n/a";
      }
      let dom = "";
      try {
        const r = host?.getBoundingClientRect();
        if (r) dom = `(${Math.round(r.left)},${Math.round(r.top)}) ${Math.round(r.width)}×${Math.round(r.height)}`;
      } catch {
        dom = "n/a";
      }
      useLogStore().push(
        "WEB",
        `[网页挂载] 目标(物理) (${sent.x},${sent.y}) ${sent.width}×${sent.height} · dpr=${dpr()} · ` +
          `CSS视口 ${window.innerWidth}×${window.innerHeight} · 原生客户区 ${native} · DOM原始 ${dom}`,
        "info",
      );
    },

    /**
     * 折叠态下的兜底矩形。
     * 右栏折叠后 host 尺寸归零，rect() 会返回 null；但 Webview 仍必须挂载
     * （儿童模式下要在后台静默跑，才能接住 agent 发来的需求），
     * 所以用一个最小可用矩形先建起来，随后由 applyVisibility 隐藏。
     *
     * ## 必须守住「窗口还未完成首帧布局」这一关
     * 启动屏阶段窗口是 `visible: false` 创建、前端首帧还没排完，`window.innerWidth`
     * 可能仍是 0；此时 `max(0, 0 - 320)` 会算出 **x=0**，子 Webview 直接落在窗口
     * 左上角——用户看到的就是「打开软件，网页跑到左侧工具栏上了」。
     * 所以窗口尺寸不合理时一律返回 null，让调用方等布局就绪，绝不猜坐标。
     */
    fallbackRect() {
      if (!host) return null;
      // 尺寸不可信（启动屏 / 首帧布局未完成 / 窗口被最小化）→ 不猜位置
      if (window.innerWidth < 640 || window.innerHeight < 480) return null;
      const w = 320;
      const h = Math.max(200, window.innerHeight - 120);
      // y 让过标题栏（TitleBar 36px），保证兜底位置也不会压住顶栏
      return { x: Math.max(0, window.innerWidth - w), y: 48, width: w, height: h };
    },

    /**
     * 挂载前等待一个「可靠的右栏矩形」（**物理像素**，原生层直给口径）。
     * 布局未就绪时（rect 与 fallbackRect 都返回 null）按 120ms 轮询，最多等 timeoutMs；
     * 等不到就放弃本次挂载，交给外层退避重试——宁可不挂，也不要把网页丢到左上角。
     */
    async waitMountRect(timeoutMs = 4000): Promise<Rect | null> {
      // 先把「CSS→物理」倍率从原生窗口取准（DPI 虚拟化 + CSS zoom 都在里面）
      await refreshNativeScale();
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const r = this.rect() ?? this.fallbackRect();
        if (r) return toPhysical(r);
        if (Date.now() >= deadline) return null;
        await new Promise((res) => setTimeout(res, 120));
      }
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
        // 开发者模式（DevTerminal 纯 API 终端）与「主窗口已最小化」都是硬互斥：
        // 原生 WebView2 永远盖在 HTML 之上，只靠 DOM v-show 挡不住，必须强制不可见。
        const visible = !windowMinimized && !useDevmodeStore().enabled && this.shouldShow;
        if (visible === lastVisible) return; // 去抖：重复 show/hide 会造成闪烁
        // 成功后才写缓存（前端 F6）：若 setWebChatVisible 抛错，lastVisible 保持旧值，
        // 下次同值调用仍会重试；原实现在 await 前写缓存，失败后缓存错位、网页可见性永久卡死。
        await api.setWebChatVisible(visible);
        lastVisible = visible;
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
      // 先立模式级隐藏标记（即使此刻还没挂载，也要让后续 attach/同步逻辑保持隐藏）
      this.modeHidden = true;
      lastVisible = false; // 去抖缓存同步为「已隐藏」，避免随后 applyVisibility 再 show 一次
      if (!this.mounted) return;
      try {
        // 先 hide（Tauri 原生层消失），再移到屏幕外（双保险）。
        // 保留当前宽高、只做平移（-10000,-10000），不再缩小成 320×200：
        // 否则恢复时 HWND 要从 320×200 放大回真实尺寸，WebView2 重定位会闪白。
        await api.setWebChatVisible(false);
        const r = this.physicalRect();
        if (r) {
          await api.setWebChatBounds(-10000, -10000, r.width, r.height, true);
        } else {
          await api.setWebChatBounds(-10000, -10000, 320, 200, true);
        }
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
    /**
     * 从折叠 / 儿童模式 / 开发者模式恢复 Webview 到右栏正确位置。
     * @param animate 是否等待右栏宽度过渡（手动折叠展开有 220ms CSS 过渡才需要）。
     *   模式切换走 v-show（容器直接 display:block，无宽度过渡），传 false 可跳过 240ms
     *   死等——否则中栏会先空一截 app 背景色、再「啪」地弹出 WebView，造成切到专业模式闪一下。
     */
    async restoreWebview(animate = true) {
      // 解除模式级隐藏（开发者模式退出 / 儿童模式退出）
      this.modeHidden = false;
      lastVisible = null; // 强制重新下发一次「显示」，否则去抖缓存会吞掉这次恢复
      if (!this.mounted) return;
      if (animate) {
        // 右栏正在播放 220ms 宽度过渡：先等布局落位，再在隐藏状态下定位，最后显示，
        // 避免过渡期反复下发 / 显示后再 resize 造成的卡顿。
        panelAnimating = true;
        await new Promise((r) => setTimeout(r, PANEL_ANIM_MS));
        panelAnimating = false;
      }
      if (this.collapsed) return; // 期间又被折叠，保持隐藏
      lastSent = null;
      await this.updateBounds(true);
      await this.applyVisibility();
    },

    /** 挂载到中栏矩形（幂等）；失败按 0/2/5/10s 退避自动重连。
     *  force=true：副脑兜底专用——开发者模式也允许后台挂载，但保持隐藏，不打断纯 API 终端。 */
    async attach(force = false): Promise<string | null> {
      // 主窗口最小化/恢复联动（幂等注册；开发者模式下也要注册，切回专业模式才能恢复显示）
      void ensureWindowStateGuard();
      const devOn = useDevmodeStore().enabled;
      // 开发者模式纯 API 终端：常规路径不挂载中间网页桥（不创建子 Webview，规避本机 WebView2
      // 环境异常导致的 0x8007139F 反复失败，也让「纯 API 终端」用户不被无谓重连打扰）。
      if (devOn && !force) return null;
      if (devOn) {
        // 副脑兜底：只借网页 AI 做一次真实判断，绝不让它在中栏露脸
        this.modeHidden = true;
        lastVisible = false;
      }
      this.error = "";
      // 浏览器预览没有原生 Webview 层：直接说明原因，不做无意义的重连
      if (!DESKTOP) {
        this.error = "中间网页是桌面客户端专属功能；浏览器预览请直接访问 http://localhost:1420 查看界面。";
        return this.error;
      }
      // 应用刚启动 / dev HMR 首帧期间 Tauri JS bridge 可能尚未注入：
      // 此时直接 invoke 会抛错并显示「内部错误，请查看日志」，是中栏网页「加载失败」的主因。
      // 先等桥接就绪（最多 3s），再进入挂载重试流程。
      if (!isTauriReady()) {
        for (let n = 0; n < 30 && !isTauriReady(); n++) {
          await new Promise((r) => setTimeout(r, 100));
        }
        if (!isTauriReady()) {
          useLogStore().push("WEB", "Tauri 桥接 3s 内未就绪，网页挂载将按退避策略继续重试", "warn");
        }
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
          const r = await this.waitMountRect();
          if (!r) return this.error || null;
          // 主题随挂载一起下发：网页自己加载完的第一时间就拿到正确模式，不依赖 push 时序
          await api.mountWebChat(
            this.currentSite || undefined,
            r.x,
            r.y,
            r.width,
            r.height,
            this.themeModeForMount(),
            this.gateVisible,
            true,
          );
          this.mounted = true;
          lastSent = null;
          lastApplied = null;
          // 落盘诊断：把挂载时用的矩形记下来，出「偏位」问题时可直接比对
          // 同时记下 DPI / CSS 视口 / 原生客户区：矩形错位 90% 是这三者没对齐
          void this.logGeometry(r);
          await this.applyVisibility();
          // 页面初次加载可能触发 Webview 内部尺寸重置；挂载后连发几轮矩形把它钉住。
          for (const delay of [300, 900, 1800]) {
            setTimeout(() => void this.updateBounds(true), delay);
          }
          // 桥接通常在页面 DOMContentLoaded 后注入：挂载后补发一次发送节奏（固化正常档）/ 主题
          void this.applySpeedMode();
          void this.applyWebTheme();
          setTimeout(() => void this.applySpeedMode(), 1500);
          return this.error || null;
        } catch (e) {
          // AppError::internal() 的 message 只有「内部错误，请查看日志」，
          // 真正的 tauri 报错在 detail 里（tauri_err 放在 with_detail）。
          // 这里把 detail 拼出来，避免红字提示没有任何可排查信息，并落盘到日志——
          // 否则用户按提示「请查看日志」时什么也查不到。
          const detail = (e as { detail?: string } | null)?.detail?.trim();
          const code = (e as { code?: string } | null)?.code?.trim();
          this.error = detail ? `${errMsg(e)}：${detail}` : errMsg(e);
          useLogStore().push(
            "WEB",
            `[网页挂载失败] 第 ${i + 1}/${delays.length} 次 mount_web_chat：${this.error}`,
            "warn",
            [code && `code=${code}`, detail && `detail=${detail}`, `raw=${String(e)}`]
              .filter(Boolean)
              .join(" | "),
          );
          console.warn("[webchat] mount_web_chat 失败", e);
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
      const r = await this.waitMountRect();
      if (!host || !r) return null;
      try {
        await api.mountWebChat(
          siteId,
          r.x,
          r.y,
          r.width,
          r.height,
          this.themeModeForMount(),
          this.gateVisible,
          true,
        );
        this.mounted = true;
        lastSent = null;
        await this.applyVisibility();
        // 新页面加载后尺寸可能被系统重置，稍后再同步一次
        scheduleBounds(600);
        // 跨站点导航后桥接会重新注入：补发一次发送节奏（固化正常档）/ 主题
        void this.applySpeedMode();
        void this.applyWebTheme();
        setTimeout(() => void this.applySpeedMode(), 1500);
        return null;
      } catch (e) {
        this.error = errMsg(e);
        return this.error;
      }
    },

    async updateBounds(force = false) {
      // 开发者/儿童模式强制隐藏期间，任何矩形同步（含自检轮询的 force 调用）都必须早退，
      // 否则会把已经移出屏幕的 Webview 重新拉回右栏
      if (this.modeHidden) return;
      // 折叠态/展开过渡期原生层不可见或布局未定型：此时下发的都是中间值，
      // 每次 setWebChatBounds 都会让 Webview 重排一次，正是展开卡顿的来源。
      if (!force && (!this.shouldShow || panelAnimating)) return;
      const r = this.physicalRect();
      if (!r || !this.mounted) return;
      // 与上次下发的矩形一致就跳过（自检轮询每 1.2s 一次，避免无谓 IPC）
      if (!force && lastSent && sameRect(lastSent, r)) return;
      lastSent = r;
      try {
        const res = await api.setWebChatBounds(r.x, r.y, r.width, r.height, true);
        if (!res.mounted) return;
        // Rust 侧回读**位置 + 尺寸**：任一维对不上都说明原生层没落到 DOM 的位置上
        // （SetParentWindow 重定基 / 高 DPI 尺寸未生效），清空缓存让自检继续补发
        // （不设上限：WebView2 的回写在原生侧是异步的，需要多试几次才追上最终值）
        const applied: Rect = {
          x: res.x ?? r.x,
          y: res.y ?? r.y,
          width: res.width ?? r.width,
          height: res.height ?? r.height,
        };
        lastApplied = applied;
        if (!sameRect(applied, r)) {
          lastSent = null;
          this.error =
            `网页区域同步未生效（原生 (${Math.round(applied.x)},${Math.round(applied.y)}) ` +
            `${Math.round(applied.width)}×${Math.round(applied.height)} ≠ 布局 ` +
            `(${r.x},${r.y}) ${r.width}×${r.height}），正在重试…`;
          // 落盘诊断：原生层与 DOM 不一致是「网页偏到左边」这类问题的唯一线索。
          // 3s 节流，避免自检轮询把日志刷爆。
          const nowMs = Date.now();
          if (nowMs - lastDriftLog > 3000) {
            lastDriftLog = nowMs;
            useLogStore().push(
              "WEB",
              `[网页矩形] 原生 (${Math.round(applied.x)},${Math.round(applied.y)}) ` +
                `${Math.round(applied.width)}×${Math.round(applied.height)} ≠ 布局 ` +
                `(${r.x},${r.y}) ${r.width}×${r.height}，已要求重发`,
              "warn",
            );
          }
          return;
        }
        if (this.error.startsWith("网页区域同步未生效")) this.error = "";
      } catch (e) {
        lastSent = null;
        this.error = errMsg(e);
      }
    },

    /** 自检：布局矩形和最后一次生效的矩形不一致就强制补发一次。
     *  原生 Webview 在窗口最大化时可能「回报成功但实际没落地」，所以这里用 force 绕过缓存。
     *  另外必须比对 **lastApplied（原生回读值）**：原生层被重定基时会悄悄偏位，
     *  DOM 没变化，只比 lastSent 永远修不回来。 */
    selfCheckBounds() {
      if (!this.mounted || !host || !this.shouldShow) return;
      const r = this.physicalRect();
      if (!r) return;
      if (!lastSent || !sameRect(lastSent, r) || !lastApplied || !sameRect(lastApplied, r)) {
        void this.updateBounds(true);
      }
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

    /**
     * 网页自身弹窗开/关（桥接 web-ai-modal 事件回传）：
     * 只切换 pageModalOpen，中栏悬浮岛据此 v-show 自动隐藏/恢复，不碰网页可见性。
     */
    setPageModal(open: boolean) {
      if (this.pageModalOpen === open) return;
      this.pageModalOpen = open;
    },

    /** 订阅网页弹窗探测事件（幂等，RightPanel 挂载时调用） */
    async bindModalWatch() {
      if (modalUnlisten) return;
      modalUnlisten = await onWebAiModal((p) => this.setPageModal(!!p.open));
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
     * 宿主「实际渲染」的主题模式。
     * 开发者模式由 CSS 硬兜底成深色（theme.mode 可能仍是 light）、儿童模式强制浅色，
     * 都不能只看 theme.isDark，否则平台深色、网页白底。
     * 注意：只有在用户显式打开「网页跟随平台深色」时这个值才会被推给网页；
     * 默认 `off`——网页是插件，它自己白就白、深就深，平台配色不被它牵走。
     */
    hostThemeMode(): WebThemeMode {
      const kid = useKidmodeStore();
      const theme = useThemeStore();
      const dev = useDevmodeStore();
      if (kid.enabled) return "kid";
      return theme.isDark || dev.enabled ? "dark" : "light";
    },

    /** 挂载 / 切站时真正下发给网页的模式：跟随开关关着就发 off（不干预站点） */
    themeModeForMount(): WebThemeMode {
      return this.webThemeFollow ? this.hostThemeMode() : "off";
    },

    /** 开关「网页跟随平台深色」：默认关，关掉立刻把站点恢复成它自己的配色 */
    async setWebThemeFollow(on: boolean) {
      this.webThemeFollow = on;
      try {
        localStorage.setItem(LS_WEB_THEME_FOLLOW, on ? "1" : "0");
      } catch {
        /* 本地存储不可用：本次仍生效 */
      }
      await this.applyWebTheme();
      void import("./memory").then((m) =>
        m.useMemoryStore().rememberPref("ui.webThemeFollow", on ? "网页跟随平台" : "网页用自己配色"),
      );
    },

    /**
     * 把主题推给中间网页（真正的 CSS/自愈逻辑在 web_ai_bridge.js）：
     * 桥接已落地就立即应用，否则在页面内轮询等待（30s），覆盖最晚一轮兜底注入。
     * 主题切换 / 站点切换 / attach 成功后都应该调用。
     * 跟随开关关闭时下发 `off`：桥接只做拆卸，绝不改站点配色。
     */
    async applyWebTheme(modeOverride?: WebThemeMode) {
      if (!this.mounted) return;
      const mode = this.webThemeFollow ? (modeOverride ?? this.hostThemeMode()) : "off";
      // 桥接可能还没落地（千问等站点的兜底注入要 2.5s 以上），这里轮询等它出现再推；
      // 轮询窗口必须覆盖最晚一轮注入（12.5s），30s 留足余量。
      const script = `
        (function() {
          window.__WTE_THEME_MODE__ = ${JSON.stringify(mode)};
          var tries = 0;
          // 多个注入可能并发排队，统一读取 __WTE_THEME_MODE__，避免旧轮询用过期模式覆盖新主题
          function push() {
            if (typeof window.__WTE_APPLY_THEME__ === 'function') {
              window.__WTE_APPLY_THEME__(window.__WTE_THEME_MODE__);
              return true;
            }
            return false;
          }
          if (push()) return;
          var t = setInterval(function() {
            if (push() || ++tries > 120) clearInterval(t);
          }, 250);
        })();
      `;
      try {
        await api.execWebviewScript(script);
      } catch {
        // 注入失败静默：页面尚未就绪是常态，桥接落地后会自动补上主题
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
      if (windowGuardUnlisten) {
        windowGuardUnlisten();
        windowGuardUnlisten = null;
        windowGuardStarted = false;
      }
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
        // settled 防泄漏：超时/结算若先于监听注册（listen().then）完成，等 then 回来立即反注册。
        let settled = false;
        let timer: ReturnType<typeof setTimeout>;
        const finish = (fn: () => void) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          un?.();
          un = null;
          fn();
        };
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          un?.();
          un = null;
          reject(new Error("timeout"));
        }, timeoutMs + 2000);
        onWebAiBrainReply((p) => {
          finish(() => {
            if (p.ok && p.text) resolve(p.text);
            else reject(new Error(p.reason || "failed"));
          });
        }).then((fn) => {
          // 已结算（超时/失败先到）：注册完成即反注册，绝不残留监听
          if (settled) fn();
          else un = fn;
        });
        api.sendWebBrainPrompt(prompt, timeoutMs).catch((e) => {
          finish(() => reject(e));
        });
      });
    },

    /** 提取网页精简 DOM（桥接 web-ai-dom 事件），供自愈使用 */
    async extractDom(timeoutMs = 10000): Promise<string> {
      if (!this.mounted) throw new Error("网页尚未挂载");
      return new Promise<string>((resolve, reject) => {
        let un: (() => void) | null = null;
        let settled = false;
        let timer: ReturnType<typeof setTimeout>;
        const finish = (fn: () => void) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          un?.();
          un = null;
          fn();
        };
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          un?.();
          un = null;
          reject(new Error("timeout"));
        }, timeoutMs);
        onWebAiDom((p) => {
          finish(() => {
            if (p.dom && p.dom.trim()) resolve(p.dom);
            else reject(new Error("empty-dom"));
          });
        }).then((fn) => {
          if (settled) fn();
          else un = fn;
        });
        api.extractWebDom().catch((e) => {
          finish(() => reject(e));
        });
      });
    },

    /**
     * 后台 RPA 探测提取精简 DOM：不要求 web-chat 挂载，专用于网页插件接入的
     * 不可见 Webview（wte-rpa-probe）。与 extractDom 唯一区别是不检查 this.mounted，
     * 事件源是后端 spawn_rpa_probe 拉起的后台探测实例（web-ai-dom 同事件复用）。
     */
    async rpaProbeExtractDom(timeoutMs = 10000): Promise<string> {
      return new Promise<string>((resolve, reject) => {
        let un: (() => void) | null = null;
        let settled = false;
        let timer: ReturnType<typeof setTimeout>;
        const finish = (fn: () => void) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          un?.();
          un = null;
          fn();
        };
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          un?.();
          un = null;
          reject(new Error("timeout"));
        }, timeoutMs);
        onWebAiDom((p) => {
          finish(() => {
            if (p.dom && p.dom.trim()) resolve(p.dom);
            else reject(new Error("empty-dom"));
          });
        }).then((fn) => {
          if (settled) fn();
          else un = fn;
        });
        api.extractRpaDom().catch((e) => {
          finish(() => reject(e));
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

    /** 自愈重挂载：关闭子 Webview 后重新 attach（新注入的桥接带上修复后的选择器）。
     *  注意：web.close() 是异步销毁，旧 WebView2 环境释放 user data（EBWebView）锁需要时间，
     *  立即用同一 data_directory 重建会 0x8007139F —— 这正是「网页经常加载不起」的元凶
     *  （自愈 remount 的 close→立即 rebuild 竞态）。因此 close 后先等旧环境释放再 attach；
     *  Rust 侧 mount_web_chat 另带 data_directory 轮换兜底。 */
    async remount(): Promise<string | null> {
      const log = useLogStore();
      try {
        await api.closeWebChat();
      } catch {
        // 已关闭则忽略
      }
      this.mounted = false;
      // 等待旧 WebView2 环境销毁、EBWebView user data 锁释放（0.5~1.5s 典型），
      // 避开「同 user data 立即重建 → 0x8007139F」竞态
      log.push("WEB", "[自愈] 已关闭旧网页环境，等待其释放 user data 后重建…", "info");
      await new Promise((r) => setTimeout(r, 1200));
      return this.attach();
    },
  },
});
