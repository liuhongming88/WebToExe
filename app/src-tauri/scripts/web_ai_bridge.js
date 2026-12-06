// WebToExeLhm 网页桥接脚本（多站点注入）
// 职责：
// 1) 按当前域名读取 window.__WTE_ADAPTERS__ 中的站点规则，观察回复容器的文本；
// 2) 容器文本静默 3 秒判定本轮生成结束，用 innerText + 代码围栏正则提取完整代码块；
// 3) 通过 Tauri 事件 web-ai-code / web-ai-status 回传主窗口（依赖 capabilities/web-chat.json）；
// 4) 暴露 __WTE_BRIDGE__.sendPrompt / sendPromptParts / sendPromptWithFile 供 Rust eval 调用。
;(function () {
  "use strict";
  // 已注入且仍然存活时直接返回，不做任何破坏性动作。
  // 以前的顺序是先 cleanup 再 return，导致重复注入（导航兜底注入、刷新桥接）会把
  // 正在工作的 observer / 定时器全部清掉、留下一个「看着还在、其实已死」的桥接对象，
  // 表现为网页有输入框却再也收不到任何状态（千问「桥接不起」就是这种症状）。
  if (window.__WTE_BRIDGE__) return;

  /**
   * 子 frame 守卫（V8.4.3，真机 21:42 决定性证据）：
   * Tauri 的 initialization_script 会被注入到**每一个 frame**。豆包聊天页内嵌了
   * `https://www.doubao.com/drive-iframe/drive/home/`（云盘）这个同源 iframe，
   * 于是桥接在云盘 iframe 里也初始化了一份，并把 iframe 的 location / body 当成
   * "当前网页"上报：日志一直是 `href=...drive-iframe/... body="使用云盘…" dom=99`、
   * 输入框命中 0，主 frame 真正的 composer 却从没被找过 —— 这就是用户说的
   * "平台眼睛和手不对位"。子 frame 里什么都不该做，只负责把顶层页面纠正回聊天页。
   */
  try {
    if (window.top && window.top !== window.self) {
      var _topUrl = "";
      try { _topUrl = String(window.top.location.href || ""); } catch (e0) { _topUrl = ""; }
      // 顶层停在云盘/文件区 → 直接把顶层导航回聊天地址（同源才允许，跨域时静默跳过）
      if (_topUrl && /(?:\/drive-iframe\/|\/drive\/|\/file\/)/i.test(_topUrl)) {
        var _want = "";
        try {
          if (typeof window.top.__WTE_ADAPTERS__ !== "undefined") _want = "";
        } catch (e1) { _want = ""; }
        if (!_want && /doubao\.com/i.test(_topUrl)) _want = "https://www.doubao.com/chat/";
        if (_want) {
          try { window.top.location.replace(_want); } catch (e2) { /* 跨域或无权限：交给主 frame */ }
        }
      }
      return; // 子 frame 绝不初始化桥接：不找输入框、不上报状态、不干扰主 frame
    }
  } catch (eFrame) {
    return;
  }

  // 重注入保护：上一个实例已被显式置空时，先执行它留下的 cleanup（清 interval / observer）
  if (typeof window.__wte_cleanup === "function") {
    try { window.__wte_cleanup(); } catch (e) { /* noop */ }
  }
  // 注册本次桥接的 cleanup，供下一次重注入调用
  var _cleanupJobs = [];
  window.__wte_cleanup = function () {
    for (var i = 0; i < _cleanupJobs.length; i++) {
      try { _cleanupJobs[i](); } catch (e) { /* noop */ }
    }
    _cleanupJobs.length = 0;
  };
  function onCleanup(fn) { _cleanupJobs.push(fn); }
  /**
   * 注册 document 级监听并纳入 cleanup。
   * 同一文档重复注入（导航兜底 / 手动刷新桥接）时，旧监听必须先摘掉，
   * 否则会出现多个桥接同时抢 Enter、重复回传提交意图的问题。
   */
  function onDoc(type, fn, opts) {
    document.addEventListener(type, fn, opts);
    onCleanup(function () { document.removeEventListener(type, fn, opts); });
  }

  // ---------- 宿主主题：中间网页强制跟随平台深/浅色 ----------
  // 三件套（弃用 filter:invert 反色方案——图片/渐变会被染坏，观感不可控）：
  //   1) 强制 CSS 注入器（铁底，推送即刻生效）：带 !important 直接改
  //      background-color / color——深色 #1e1e24/#cccccc、浅色 #ffffff/#333333，
  //      覆盖容器/侧栏/聊天区/输入框/代码块，含 DeepSeek 专属类名
  //      （.ds-markdown/.ds-scroll-area 置透明跟随容器）。只动背景与文字色，
  //      绝不动 filter，图片永远是原色。
  //   2) 原生开关拨动：html.dark / data-theme / color-scheme + 站点自家的
  //      主题 localStorage 键（只覆写键名像主题开关的，不碰无关配置）。
  //   3) 站点主题按钮自动点击：站点当前方向与期望不符时，找它自己的
  //      「主题切换」按钮（aria-label/title/短文本含 主题/暗色/moon 等）
  //      模拟点击，让站点原生换肤——比硬改 CSS 更完美。每轮点击前重新探测，
  //      方向已对齐或判断不了就罢手，绝不会把已经正确的主题点反。
  var THEME_KEY = "__wte_theme";

  /** 滚动条公共样式：细化为平台风格（深浅两套拇指色）。 */
  function scrollbarCss(mode) {
    var dark = mode === "dark" || mode === "kid";
    var thumb = dark ? "rgba(128,128,128,0.45)" : "rgba(0,0,0,0.18)";
    var hover = dark ? "rgba(128,128,128,0.75)" : "rgba(0,0,0,0.36)";
    return (
      "::-webkit-scrollbar{width:6px !important;height:6px !important}" +
      "::-webkit-scrollbar-track{background:transparent !important}" +
      "::-webkit-scrollbar-thumb{background:" + thumb + " !important;border-radius:3px !important}" +
      "::-webkit-scrollbar-thumb:hover{background:" + hover + " !important}" +
      "html{scrollbar-width:thin !important;scrollbar-color:" + thumb + " transparent !important}"
    );
  }

  /** 强制调色板：深色 #1e1e24/#cccccc，浅色 #ffffff/#333333。 */
  function palette(mode) {
    return mode === "dark"
      ? {
          bg: "#1e1e24", fg: "#cccccc", scheme: "dark",
          inputBg: "#26262c", inputBorder: "#3a3a42",
          codeBg: "#2a2a31", codeFg: "#d4d4d4",
          panelBg: "#252526", // 登录/卡片/弹窗等次级容器底（比主底 #1e1e24 略亮，区分层次）
        }
      : {
          bg: "#ffffff", fg: "#333333", scheme: "light",
          inputBg: "#ffffff", inputBorder: "#d0d0d6",
          codeBg: "#f5f5f7", codeFg: "#333333",
          panelBg: "#ffffff",
        };
  }

  /** 强制 CSS：全程 !important，只改 background-color / color，绝不用 filter
   *  （filter:invert 会让图片/头像/图表反色报废）。选择器覆盖主流站点结构
   *  （#root/#__next/侧栏/聊天区/消息区）+ DeepSeek 专属类名。 */
  function forcedCss(mode) {
    var p = palette(mode);
    var dark = mode === "dark" || mode === "kid";
    var out =
      "html{color-scheme:" + p.scheme + " !important;background-color:" + p.bg + " !important}" +
      "body,#root,#__next,#app,main,#main,.main-container,.app,.page,header,nav,aside," +
      "[class*=\"sidebar\"],[class*=\"chat\"],[class*=\"message\"],[class*=\"conversation\"],[class*=\"markdown\"]" +
      "{background-color:" + p.bg + " !important;color:" + p.fg + " !important}" +
      "input,textarea,select{background-color:" + p.inputBg + " !important;color:" + p.fg + " !important;border-color:" + p.inputBorder + " !important}" +
      "pre,code{background-color:" + p.codeBg + " !important;color:" + p.codeFg + " !important}" +
      // DeepSeek 专属：markdown 正文与滚动区透明跟随容器（同优先级写在后者胜）
      ".ds-markdown,.ds-scroll-area{background-color:transparent !important}" +
      // 登录/认证页白底根治：豆包/千问/第三方登录容器（login/auth/account/passport/扫码/验证码/注册）
      // 深色下统一压成面板底色，绝不让登录页一块纯白割裂视觉（用户诉求：豆包/千问登录页纯白）
      ".login-container,[class*=\"login\"],[class*=\"account\"],[class*=\"auth\"],[class*=\"passport\"]," +
      "[class*=\"signin\"],[class*=\"sign-in\"],[class*=\"signup\"],[class*=\"sign-up\"]," +
      "[class*=\"captcha\"],[class*=\"verify\"],[class*=\"qrcode\"],[class*=\"scan\"]" +
      "{background-color:" + p.panelBg + " !important;color:" + p.fg + " !important}" +
      // 白色卡片/弹窗一并深色化（用户点名：页面有白色卡片也一并干掉）
      "[class*=\"card\"],[class*=\"modal\"],[class*=\"dialog\"],[class*=\"popup\"],[class*=\"dropdown\"]" +
      "{background-color:" + p.panelBg + " !important}";
    // 仅深色：登录容器里的按钮也压暗（白色「登录/扫码」主按钮在深底上仍会刺眼）。
    // 浅色模式绝不加这条，避免把站点原本的彩色主按钮刷白造成回归。
    if (dark) {
      out +=
        "[class*=\"login\"] button,[class*=\"account\"] button,[class*=\"auth\"] button," +
        "[class*=\"qrcode\"] button,[class*=\"scan\"] button,[class*=\"passport\"] button" +
        "{background-color:" + p.inputBg + " !important;color:" + p.fg + " !important}";
    }
    return out;
  }

  /** 记录站点原生主题状态：原生开关一旦拨过，切回「不干预」时必须原样还回去。
   *  旧实现只删注入样式，却把 html.dark / data-theme / inline color-scheme 留在页面上，
   *  站点只吃到「深色语义」却没有配套深色底色 → 白底浅字，文字看不见（真机）。 */
  var THEME_ORIG_KEY = "__WTE_THEME_ORIG__";
  function captureThemeOrigin() {
    var root = document.documentElement;
    if (!root || window[THEME_ORIG_KEY]) return;
    var classes = {};
    ["dark", "dark-mode", "theme-dark"].forEach(function (c) {
      classes[c] = root.classList.contains(c);
    });
    window[THEME_ORIG_KEY] = {
      classes: classes,
      dataTheme: root.getAttribute("data-theme"),
      dataBsTheme: root.getAttribute("data-bs-theme"),
      colorScheme: root.style.getPropertyValue("color-scheme"),
      colorSchemePriority: root.style.getPropertyPriority("color-scheme"),
    };
  }
  function restoreThemeOrigin() {
    var root = document.documentElement;
    if (!root) return;
    var o = window[THEME_ORIG_KEY];
    if (!o) {
      // 旧版本残留（页面早于本版本就被改过、没有快照）：只撤 inline color-scheme。
      // 站点几乎不会用 inline 写它，剩下的只可能是我们注入的——它正是「白底浅字」的直接原因。
      try { root.style.removeProperty("color-scheme"); } catch (e) { /* noop */ }
      return;
    }
    Object.keys(o.classes).forEach(function (c) {
      root.classList.toggle(c, !!o.classes[c]);
    });
    if (o.dataTheme == null) root.removeAttribute("data-theme");
    else root.setAttribute("data-theme", o.dataTheme);
    if (o.dataBsTheme == null) root.removeAttribute("data-bs-theme");
    else root.setAttribute("data-bs-theme", o.dataBsTheme);
    if (o.colorScheme) root.style.setProperty("color-scheme", o.colorScheme, o.colorSchemePriority || "");
    else root.style.removeProperty("color-scheme");
    window[THEME_ORIG_KEY] = null;
  }

  /** 原生化尝试：切站点自己的主题开关（html 类名 / data-* / color-scheme / 自家 localStorage）。 */
  function nativeApply(dark) {
    captureThemeOrigin();
    var root = document.documentElement;
    var mode = dark ? "dark" : "light";
    ["dark", "dark-mode", "theme-dark"].forEach(function (c) { root.classList.toggle(c, dark); });
    root.setAttribute("data-theme", mode);
    root.setAttribute("data-bs-theme", mode);
    root.style.colorScheme = mode;
    // 不再改站点自己的 localStorage：过去只要键名含 theme/dark，就把值覆写成 dark/light，
    // 会连 JSON 配置一起写坏（站点卡在骨架屏/白底浅字，且切回「不干预」也修不回来）。
    try { document.dispatchEvent(new CustomEvent("wte:theme", { detail: { mode: mode } })); } catch (e) { /* noop */ }
  }

  /** 采样页面底色亮度（0~1）。透明样本跳过，一个都采不到就返回 null。
   *  注意：<html> 只在没有任何其他样本时才用，避免底层的默认底色污染判断。 */
  function pageLuminance() {
    var els = [];
    if (document.body) els.push(document.body);
    ["#root", "#__next", "#app", "main", "#main"].forEach(function (sel) {
      try { var el = document.querySelector(sel); if (el) els.push(el); } catch (e) { /* noop */ }
    });
    if (!els.length && document.documentElement) els.push(document.documentElement);
    var sum = 0, n = 0;
    for (var i = 0; i < els.length; i++) {
      try {
        var m = /rgba?\(([^)]+)\)/.exec(String(getComputedStyle(els[i]).backgroundColor || ""));
        if (!m) continue;
        var p = m[1].split(",").map(function (x) { return parseFloat(x); });
        if (p.length < 3 || isNaN(p[0]) || isNaN(p[1]) || isNaN(p[2])) continue;
        if (p.length >= 4 && p[3] === 0) continue; // 完全透明
        sum += (0.2126 * p[0] + 0.7152 * p[1] + 0.0722 * p[2]) / 255;
        n++;
      } catch (e) { /* noop */ }
    }
    return n ? sum / n : null;
  }

  /** 亮度探测（只看站点自己的底色）：临时摘掉强制 <style> 再采样。
   *  getComputedStyle 同步执行、同一 JS 任务内不触发重绘，页面不会闪；
   *  摘掉才能读到站点真实底色，而不是我们刚刷上去的色。true=深/false=浅/null=判断不了。 */
  function siteLooksDark() {
    var s = document.getElementById("__wte_theme");
    if (s) s.remove();
    var lum = pageLuminance();
    if (s) (document.head || document.documentElement).appendChild(s);
    return lum === null ? null : lum < 0.5;
  }

  /** 初始探测：站点自己的开关（class / data-theme，此时我们还没写任何东西）优先，
   *  读不到才落到亮度探测。 */
  function probeSiteThemeFull() {
    var root = document.documentElement;
    if (root.classList.contains("dark") || root.classList.contains("dark-mode") || root.classList.contains("theme-dark")) return true;
    if (root.classList.contains("light") || root.classList.contains("theme-light")) return false;
    var attr = (root.getAttribute("data-theme") || root.getAttribute("data-bs-theme") || "").toLowerCase();
    if (attr === "dark" || attr === "black" || attr === "night") return true;
    if (attr === "light" || attr === "white" || attr === "day") return false;
    return siteLooksDark();
  }

  /** 找站点的主题切换按钮（DeepSeek 等把它放在右上角/设置面板里）。
   *  依据 aria-label / title / 短文本里的主题关键词；长文本跳过（多半是聊天内容）；
   *  顶栏/设置区里的命中优先。 */
  function findThemeButton() {
    var kw = /主题|暗色|深色|夜间|日间|浅色|明亮|外观|换肤|theme|dark|light|night|day|moon|sun|appearance/i;
    var els = document.querySelectorAll("button,[role=\"button\"]");
    var fallback = null;
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      if (!el.isConnected || el.disabled) continue;
      var label = (el.getAttribute("aria-label") || "") + " " + (el.getAttribute("title") || "");
      var text = (el.textContent || "").trim();
      if (!kw.test(label) && !(text.length <= 24 && kw.test(text))) continue;
      if (!fallback) fallback = el;
      // 命中且在顶栏/导航/设置容器里 → 直接用它
      var p = el.closest("header,[class*=\"header\"],[class*=\"topbar\"],[class*=\"navbar\"],[class*=\"setting\"]");
      if (p) return el;
    }
    return fallback;
  }

  /** 落一个 <style id="__wte_theme">（幂等替换，不叠层）。 */
  function setThemeStyle(css) {
    var old = document.getElementById("__wte_theme");
    if (old) old.remove();
    var s = document.createElement("style");
    s.id = "__wte_theme";
    s.setAttribute("data-wte", "theme-inject");
    s.type = "text/css";
    s.textContent = css;
    (document.head || document.documentElement).appendChild(s);
  }

  // ---------- 顽固白底根治（手段 3 主力 + 手段 1 反色滤镜兜底）----------
  // 千问等站点把白底写死在内联 style（甚至 inline !important），forcedCss 的
  // CSS 选择器 !important 压不住——选择器 important 会输给 inline important。
  // 根治：
  //   手段 3（主力）：MutationObserver 遍历大块容器，命中「白色系背景」就用
  //     el.style.setProperty('background-color', X, 'important') 以 inline important
  //     覆盖回去（同元素 style 属性后写者胜，任何站点内联都压得住），且只改
  //     背景绝不动 filter——图片/头像/图表永远是原色。浅色模式恢复原值，绝不残留。
  //   手段 1（兜底）：手段 3 覆盖后页面整体仍顽固泛白（observer 盖不到的
  //     iframe/伪元素/canvas 背景等），升级「暴力暗黑」——html 挂 invert(1)
  //     hue-rotate(180deg)，图片/视频/画布反色回来。升级时摘掉 forcedCss 与
  //     手段 3 覆盖，避免反色互叠。仅当站点真色仍 >0.85 亮度才触发。
  var _wteWf = {
    mode: null,      // 当前启用模式（'dark' / null）
    observer: null,  // 手段 3 MutationObserver
    list: null,      // [{el, old}] 被覆盖元素（只存覆盖过的，量小）
    upgraded: false, // 手段 1 已升级
    timers: [],      // 兜底升级检测定时器
  };

  /** 是否白色系背景（rgb 分量均 ≥240 且不透明）——比精确匹配 rgb(255,255,255)
   *  更耐打：千问可能用 #fff / white / rgba(255,255,255,1) 各种写法。 */
  function wfIsWhiteish(c) {
    var m = /rgba?\(([^)]+)\)/.exec(String(c || ""));
    if (!m) return false;
    var p = m[1].split(",").map(function (x) { return parseFloat(x); });
    if (p.length < 3 || isNaN(p[0]) || isNaN(p[1]) || isNaN(p[2])) return false;
    if (p.length >= 4 && p[3] < 0.5) return false; // 半透明以下忽略
    return p[0] >= 240 && p[1] >= 240 && p[2] >= 240;
  }

  /** 文字色是否很暗（深灰/黑）——深色模式下这类文字压深底后必须转浅。 */
  function wfColorDark(c) {
    var m = /rgba?\(([^)]+)\)/.exec(String(c || ""));
    if (!m) return false;
    var p = m[1].split(",").map(function (x) { return parseFloat(x); });
    if (p.length < 3 || isNaN(p[0]) || isNaN(p[1]) || isNaN(p[2])) return false;
    if (p.length >= 4 && p[3] < 0.5) return false;
    return (p[0] + p[1] + p[2]) / 3 < 110;
  }

  /** 文字色是否偏暗/中灰（伽马校正相对亮度 < 0.35）——深底上这类字（#666~#999 的
   *  次要/时间戳/提示文本）对比不足、看着发虚。wfColorDark 只抓极暗（avg<110）漏掉它们，
   *  这正是「有几个字看不清、对比较弱」的根因。alpha<0.5 视为透明忽略。
   *  阈值 0.35：抓 #666(≈0.13)/#888(≈0.25)/#999(≈0.32)，放行 #aaa+(≈0.40，已可读)。 */
  function wfTextDim(c) {
    var m = /rgba?\(([^)]+)\)/.exec(String(c || ""));
    if (!m) return false;
    var p = m[1].split(",").map(function (x) { return parseFloat(x); });
    if (p.length < 3 || isNaN(p[0]) || isNaN(p[1]) || isNaN(p[2])) return false;
    if (p.length >= 4 && p[3] < 0.5) return false;
    return wfRelLum(p[0], p[1], p[2]) < 0.35;
  }

  /** sRGB 相对亮度（WCAG 伽马校正）：0~1。 */
  function wfRelLum(r, g, b) {
    function ch(c) {
      c /= 255;
      return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    }
    return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b);
  }

  /** 深底上需要提亮的文字：极暗（wfColorDark）或中灰（wfTextDim）任一命中。 */
  function wfFgNeedsBrighten(c) {
    return wfColorDark(c) || wfTextDim(c);
  }

  /** 有效背景色（从元素向上找最近的非透明背景）：返回 [r,g,b] 或 null（全透明到根）。
   *  文字级翻转用它判断「这行字实际压在什么底色上」，避免在浅底上把字翻浅。 */
  function wfEffectiveBg(el) {
    var node = el;
    while (node && node !== document.documentElement) {
      try {
        var m = /rgba?\(([^)]+)\)/.exec(String(getComputedStyle(node).backgroundColor || ""));
        if (m) {
          var p = m[1].split(",").map(function (x) { return parseFloat(x); });
          if (p.length >= 3 && !isNaN(p[0]) && !isNaN(p[1]) && !isNaN(p[2]) &&
            (p.length < 4 || p[3] > 0.5)) return p;
        }
      } catch (e) { /* noop */ }
      node = node.parentElement;
    }
    return null;
  }

  /** 层次底色：卡片/弹窗/登录容器用 panelBg 略亮区分层次，其余用主 bg。 */
  function wfLayerBg(p, el) {
    var cls = String(el.getAttribute("class") || "") + " " + String(el.id || "");
    if (/card|modal|dialog|popup|dropdown|panel|menu|tip|tooltip|login|auth|account|passport/i.test(cls)) {
      return p.panelBg;
    }
    return p.bg;
  }

  /** 手段 3 扫描：处理「大块可见白色容器」（面积 ≥ max(160x100, 5% 视口)）。 */
  function wfScan(p) {
    var els;
    try {
      els = document.querySelectorAll("div,main,section,article,aside,form,header,nav");
    } catch (e) {
      return;
    }
    var vw = window.innerWidth || document.documentElement.clientWidth || 0;
    var vh = window.innerHeight || document.documentElement.clientHeight || 0;
    var minArea = Math.max(120 * 80, vw * vh * 0.02);
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      if (el === document.body || el === document.documentElement) continue; // 由 forcedCss 管
      var rect;
      try { rect = el.getBoundingClientRect(); } catch (e) { continue; }
      if (!rect.width || !rect.height) continue;
      if (rect.width * rect.height < minArea) continue;
      var bg = "", fgc = "", fgDark = false, bgImg = "none";
      try {
        var cs = getComputedStyle(el);
        bg = cs.backgroundColor;
        fgc = cs.color;
        bgImg = cs.backgroundImage || "none";
        fgDark = wfFgNeedsBrighten(fgc);
      } catch (e) { continue; }
      // 渐变/图片背景层（站点自己的淡出遮罩、封面图）绝不覆盖背景色：
      // 它下面再垫一层深色，半透明渐变会叠成灰雾，文字直接看不清。
      if (bgImg && bgImg !== "none") continue;
      var isWhite = wfIsWhiteish(bg);
      var isTransparent = bg === "rgba(0, 0, 0, 0)" || bg === "transparent";
      // 白底大块 → 压深；透明底大块上的深色文字 → 转浅。
      // 千问这类站点的标题色写死在容器上（不继承 body 的强制色），只改 body 是压不住的。
      if (!isWhite && !(fgDark && isTransparent)) continue;
      var want = wfLayerBg(p, el);
      var cur = "";
      try { cur = el.style.getPropertyValue("background-color"); } catch (e) { cur = ""; }
      var curFg = "";
      try { curFg = el.style.getPropertyValue("color"); } catch (e) { curFg = ""; }
      // 幂等：已覆盖且 inline 还在 → 跳过；被站点水合冲掉 → 补回
      // （千问这类 React 应用会重建节点，inline 覆盖丢失正是「深色下网页又变白」的根因）
      var needBg = isWhite && !(el.__wteWfDone && cur === want);
      var needFg = fgDark && (isWhite || isTransparent) && !(el.__wteWfFgDone && curFg === p.fg);
      if (!needBg && !needFg) continue;
      if (!_wteWf.list) _wteWf.list = [];
      // 同一元素只留一条恢复记录（背景色 + 文字色共用一个 entry）
      var entry = null;
      for (var k = 0; k < _wteWf.list.length; k++) {
        if (_wteWf.list[k].el === el) { entry = _wteWf.list[k]; break; }
      }
      if (!entry) {
        entry = { el: el, old: cur, oldFg: curFg };
        _wteWf.list.push(entry);
      }
      if (needBg) {
        try { el.style.setProperty("background-color", want, "important"); } catch (e) { /* noop */ }
        el.__wteWfDone = true;
      }
      if (needFg) {
        try { el.style.setProperty("color", p.fg, "important"); } catch (e) { /* noop */ }
        el.__wteWfFgDone = true;
      }
    }

    // 手段 3b（文字级）：站点把深色/中灰写死在 p/span/标题/链接/按钮等文字元素自己的
    // color 上，容器层压深后这些字仍是深色/中灰 → 深底深字/深底中灰字看不清。
    // 只在「有效背景已深」时把字提亮，浅底上的字（浅底深字本就清晰）绝不动——
    // 避免把浅色卡片上的字翻成浅字造成回归。
    var textEls = document.querySelectorAll(
      "p,span,a,li,td,th,h1,h2,h3,h4,h5,h6,button,label,strong,em,b",
    );
    for (var ti = 0; ti < textEls.length; ti++) {
      var te = textEls[ti];
      try {
        var tcs = getComputedStyle(te);
        if (!wfFgNeedsBrighten(tcs.color)) continue;    // 字本身不暗 → 不动
        var tbg = tcs.backgroundColor;
        if (!(tbg === "rgba(0, 0, 0, 0)" || tbg === "transparent")) continue; // 字自带底色 → 容器层管
        // 字压在站点自己的渐变/图片遮罩上：翻浅会落进灰雾，跳过
        if (tcs.backgroundImage && tcs.backgroundImage !== "none") continue;
        var eb = wfEffectiveBg(te);
        if (!eb) continue;
        if (wfRelLum(eb[0], eb[1], eb[2]) >= 0.5) continue; // 有效背景仍浅 → 不动（浅底深字可读）
        var curTextFg = "";
        try { curTextFg = te.style.getPropertyValue("color"); } catch (e) { /* noop */ }
        if (te.__wteWfTextDone && curTextFg === p.fg) continue;
        te.style.setProperty("color", p.fg, "important");
        te.__wteWfTextDone = true;
        if (!_wteWf.list) _wteWf.list = [];
        var tEntry = null;
        for (var tk = 0; tk < _wteWf.list.length; tk++) {
          if (_wteWf.list[tk].el === te) { tEntry = _wteWf.list[tk]; break; }
        }
        if (!tEntry) {
          _wteWf.list.push({ el: te, old: "", oldFg: curTextFg || undefined });
        }
      } catch (e) { /* noop */ }
    }
  }

  function wfStart(p) {
    if (_wteWf.observer) {
      try { _wteWf.observer.disconnect(); } catch (e) { /* noop */ }
      _wteWf.observer = null;
    }
    if (typeof MutationObserver === "undefined") return;
    var scheduled = false;
    _wteWf.observer = new MutationObserver(function () {
      if (scheduled) return;
      scheduled = true;
      setTimeout(function () { scheduled = false; wfScan(p); }, 200);
    });
    try {
      _wteWf.observer.observe(document.body || document.documentElement, {
        childList: true,
        subtree: true,
      });
    } catch (e) { /* noop */ }
    wfScan(p);
  }

  /** 恢复所有被覆盖元素的 inline 背景（浅色模式 / 升级手段 1 时）。 */
  function wfRestore() {
    if (_wteWf.list) {
      for (var i = 0; i < _wteWf.list.length; i++) {
        var it = _wteWf.list[i];
        try {
          if (it.old) it.el.style.setProperty("background-color", it.old, "important");
          else it.el.style.removeProperty("background-color");
          if (it.oldFg) it.el.style.setProperty("color", it.oldFg, "important");
          else it.el.style.removeProperty("color");
        } catch (e) { /* noop */ }
        it.el.__wteWfDone = false;
        it.el.__wteWfFgDone = false;
        it.el.__wteWfTextDone = false;
      }
    }
    _wteWf.list = [];
  }

  /** 旧「顽固白底 → 反色滤镜」升级已移除：
   *  反色会把已经 inline 覆盖成深色的容器再翻回浅色，且与站点水合反复打架。
   *  现在统一由 wfScan（幂等覆盖）+ 主题看门狗负责，禁止再引入 filter 方案。 */

  /** 完全拆卸：停 observer、恢复覆盖、摘反色滤镜、清定时器。幂等。 */
  function wfTeardown() {
    if (_wteWf.observer) {
      try { _wteWf.observer.disconnect(); } catch (e) { /* noop */ }
      _wteWf.observer = null;
    }
    wfRestore();
    _wteWf.upgraded = false;
    _wteWf.mode = null;
    for (var i = 0; i < _wteWf.timers.length; i++) clearTimeout(_wteWf.timers[i]);
    _wteWf.timers = [];
    var inv = document.getElementById("__wte_invert");
    if (inv) inv.remove();
  }

  var _lastApplied = null; // 上次完整应用过的模式（去重）
  var _gaveUp = false; // 本页已证实深色适配不可读 → 不再强刷（模块内状态，换页/重载自然复位）
  /** 解析 css 颜色亮度（0~1）；透明 / 无法解析 → null */
  function cssLuminance(css) {
    var m = /rgba?\(([^)]+)\)/.exec(String(css || ""));
    if (!m) return null;
    var p = m[1].split(",").map(function (x) { return parseFloat(x); });
    if (p.length < 3 || isNaN(p[0]) || isNaN(p[1]) || isNaN(p[2])) return null;
    if (p.length >= 4 && p[3] === 0) return null;
    return (0.2126 * p[0] + 0.7152 * p[1] + 0.0722 * p[2]) / 255;
  }
  /** 可读性探测：页面底色与大部分可见文字颜色过近 → 内容看不清（白底浅字/深底深字）。
   *  真机上站点常「只吃一半深色语义」：文字变浅、底色仍白，body 自检不一定能抓到，
   *  这里按可见文字抽样复核。抽样不足（如 jsdom 无布局）时保持不判负。 */
  function sampleContrastBroken() {
    var docEl = document.documentElement;
    var b = document.body;
    var bg = b ? cssLuminance(getComputedStyle(b).backgroundColor) : null;
    if (bg === null && docEl) bg = cssLuminance(getComputedStyle(docEl).backgroundColor);
    if (bg === null) return false;
    var els = document.querySelectorAll("p,span,a,button,li,h1,h2,h3,strong,em,label,td,th");
    var sampled = 0, low = 0;
    for (var i = 0; i < els.length && sampled < 200; i++) {
      var el = els[i];
      if (!el || !el.textContent || !el.textContent.trim()) continue;
      var rect = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
      if (rect && (rect.width < 2 || rect.height < 2)) continue;
      var l = cssLuminance(getComputedStyle(el).color);
      if (l === null) continue;
      sampled++;
      if (Math.abs(l - bg) < 0.18) low++;
    }
    return sampled >= 8 && low / sampled >= 0.6;
  }
  function applyHostTheme(mode) {
    // 本页已证实「深色适配不可读」→ 不再强刷，保持站点原生配色（宿主后续补推也拦掉）
    if (mode !== "off" && _gaveUp) return;
    // V8.4.45：`off` = 宿主不干预站点配色。
    // 网页只是插件，站点自己白就白、深就深；平台主题绝不能被网页牵走，
    // 反过来我们也不再硬改站点的底色/文字色（过去那套 forcedCss + 白底根治
    // 会把站点改成「白底浅字」看不见内容）。这里只做拆卸，不留任何注入。
    if (mode === "off") {
      window.__WTE_THEME_MODE__ = "off";
      // 清掉以前记下的模式：否则下次页面加载会按旧值再强刷一遍
      try { localStorage.removeItem(THEME_KEY); } catch (e) { /* noop */ }
      _lastApplied = "off";
      applyHostTheme._token = (applyHostTheme._token || 0) + 1;
      wfTeardown();
      var st = document.getElementById("__wte_theme");
      if (st) st.remove();
      var inv = document.getElementById("__wte_invert");
      if (inv) inv.remove();
      // 关键：把我们拨过的原生开关还回去，否则 html.dark/data-theme/inline color-scheme
      // 会留在页面上，站点只有深色语义没有深色底色 → 白底浅字、内容看不见。
      restoreThemeOrigin();
      // 用户显式关掉跟随后再打开，允许重新尝试（不可读时会再次自动回退）
      _gaveUp = false;
      return;
    }
    mode = mode === "dark" || mode === "kid" ? mode : "light";
    // 记住「宿主期望的模式」：页面跳转/迟到的桥接注入都能靠它自愈
    window.__WTE_THEME_MODE__ = mode;
    try { localStorage.setItem(THEME_KEY, mode); } catch (e) { /* 个别站点禁用存储 */ }
    var root = document.documentElement;
    if (!root) {
      // 初始化脚本可能在文档创建的最早期执行（此时 <html> 还不存在）：
      // 记下模式，等 DOMContentLoaded 再补一次，绝不能静默丢弃。
      if (document.readyState === "loading") {
        document.addEventListener(
          "DOMContentLoaded",
          function () { applyHostTheme(window.__WTE_THEME_MODE__ || mode); },
          { once: true },
        );
      }
      return;
    }
    // 同模式重复推送去重：MainLayout 在 1.5s/4s/8s/15s 会补推同一模式。
    // 样式还在 → 纯重复，跳过；样式被站点偷走 → 重放一次。
    if (_lastApplied === mode && document.getElementById("__wte_theme")) return;
    _lastApplied = mode;
    applyHostTheme._token = (applyHostTheme._token || 0) + 1;
    var token = applyHostTheme._token;

    if (mode === "kid") {
      // 儿童模式：站点保持原生浅色 + 粉色渐变铺底（不上强制调色板）
      wfTeardown(); // 儿童模式不干预顽固白底（浅色渐变铺底自有观感）
      setThemeStyle(
        scrollbarCss("kid") +
        "html,body{background:linear-gradient(180deg,#fff5f7 0%,#ffe4ec 100%) !important}",
      );
      nativeApply(false);
      return;
    }

    var dark = mode === "dark";
    // 0) 探测站点当前真实方向（趁强制 CSS 还没落地，读的是站点自己的状态）
    var siteDark = probeSiteThemeFull();
    // 0.5) 站点自己已经是深色（用户就在网页设置里切了深色）：信任站点原生配色，
    //      只同步滚动条与原生开关，绝不再叠加强制 CSS / inline 覆盖。
    //      否则「强制深色背景 + 站点浅色半透明渐变遮罩」会叠成灰雾，把文字压到看不清。
    if (dark && siteDark === true) {
      wfTeardown();
      setThemeStyle(scrollbarCss(mode));
      nativeApply(true);
      return;
    }
    // 1) 立刻注入强制 CSS：不等验证、不等按钮，视觉瞬间对齐（只改底色/文字色）
    setThemeStyle(scrollbarCss(mode) + forcedCss(mode));
    // 2) 拨站点原生开关（html.dark / data-theme / color-scheme / 站点主题 localStorage）
    nativeApply(dark);
    // 2.5) 顽固白底根治：深色下手段 3（inline important 覆盖白色系大块）。
    //      注意：不再做「反色滤镜」升级——它会把已覆盖成深色的元素再反成浅色，
    //      且与站点水合互相打架，表现为「深色主题下网页仍是浅灰」。缺的覆盖由看门狗补。
    if (dark) {
      wfTeardown(); // 清残留（上次可能停在手段 1 / 手段 3）
      wfStart(palette(mode)); // 手段 3 主力
      // 可读性兜底：个别站点只吃一半深色语义（文字变浅、底色仍白）→ 白底浅字看不见内容。
      // 1.2s 后实测 body 底色/字色，对比度不足就整体回退站点原生配色，并标记本页不再强刷。
      setTimeout(function () {
        if (window.__WTE_THEME_MODE__ !== mode || _gaveUp) return;
        var b = document.body;
        if (!b) return;
        var cs = getComputedStyle(b);
        var bl = cssLuminance(cs.backgroundColor);
        var fl = cssLuminance(cs.color);
        var bodyBad = bl !== null && fl !== null && Math.abs(bl - fl) < 0.3;
        if (!bodyBad && !sampleContrastBroken()) return;
        _gaveUp = true;
        wfTeardown();
        var badStyle = document.getElementById("__wte_theme");
        if (badStyle) badStyle.remove();
        restoreThemeOrigin();
        window.__WTE_THEME_MODE__ = "off";
        try { console.warn("[WTE] 站点深色适配对比度过低，已回退站点原生配色"); } catch (e) { /* noop */ }
      }, 1200);
    } else {
      wfTeardown();
    }
    // 3) 站点方向与期望不符 → 三轮找它自己的主题按钮模拟点击（原生换肤最完美）。
    //    每轮点前重新探测：确认仍不符才点；判断不了/已对齐 → 绝不点（防点反）。
    //    token 防止连续切换时旧轮的定时器误点。
    if (siteDark === null || siteDark !== dark) {
      [600, 2000, 4000].forEach(function (ms) {
        setTimeout(function () {
          if (token !== applyHostTheme._token) return;
          if (window.__WTE_THEME_MODE__ !== mode) return;
          var cur = siteLooksDark();
          if (cur === null || cur === dark) return;
          var btn = findThemeButton();
          if (btn) {
            try { btn.click(); } catch (e) { /* noop */ }
          }
        }, ms);
      });
    }
  }
  window.__WTE_APPLY_THEME__ = applyHostTheme;
  // 模式来源优先级：宿主注入的 __WTE_THEME_MODE__（随 initialization_script / 兜底注入一起下发）
  // > 本 origin 上次记住的 localStorage。只在依赖 localStorage 时，页面首载那一刻还没有值，
  // 桥接晚于前端推送落地就会永远得不到主题（平台深色、网页白底的根因）。
  try {
    var _bootTheme = window.__WTE_THEME_MODE__ || localStorage.getItem(THEME_KEY);
    if (_bootTheme) applyHostTheme(_bootTheme);
  } catch (e) { /* noop */ }
  document.addEventListener("DOMContentLoaded", function () {
    try {
      var m = window.__WTE_THEME_MODE__ || localStorage.getItem(THEME_KEY);
      if (m && (m !== window.__WTE_THEME_MODE__ || !document.getElementById("__wte_theme"))) applyHostTheme(m);
    } catch (e) { /* noop */ }
  });

  const QUIET_MS = /(^|\.)doubao\.com$/i.test(location.hostname || "") ? 5000 : 3000;
  // 代码块「稳定即完成」判定（真机 12-06 10:0x）：
  // DeepSeek 深度思考时回复容器里混着计时器/光标等噪声，replyText 每几百毫秒就变一次，
  // 3 秒静默永远不到、15 秒无增长兜底也永远不到 —— 代码块明明已经吐完，
  // 平台却一直停在「代码生成中」。这里改看**代码块自身**是否停止变化：
  //   CODE_STABLE_MS：代码块 3 秒没变（且页面已停止生成）→ 立刻按输出结束抓取；
  //   CODE_STABLE_FORCE_MS：页面仍显示"生成中"但代码块 8 秒没变 → 也强制抓一次（长文尾巴不拖住交付）。
  const CODE_STABLE_MS = 3000;
  const CODE_STABLE_FORCE_MS = 8000;
  const BASELINE_MS = 3000;   // 页面历史渲染完成后建立基线，避免把旧代码当成新输出
  const MAX_PART_CHARS = 2000; // 分段发送时每段的最大字符数（保守值：输入框字数限制通常在 2000 上下）
  const PART_WAIT_MS = 30000;  // 分段发送后等待网页开始响应/完成的上限

  // ---------- 主题看门狗：SPA 水合会冲掉注入的 <style> 与 inline 覆盖 ----------
  // 旧机制只在「模式变化」时全量重放；千问这类 React 应用 hydrate 时重建 <head>，
  // #__wte_theme 被删后再也没人补 → 平台深色、网页一白到底（刘总实测）。
  // 看门狗只补样式与覆盖，绝不重复点站点主题按钮，避免来回横跳。
  // 注意：本段刻意放在主题模块之外，主题模块被单测整段截取执行时不依赖 onCleanup。
  if (!window.__WTE_THEME_WD__) {
    window.__WTE_THEME_WD__ = setInterval(function () {
      var m = window.__WTE_THEME_MODE__;
      // off = 宿主不干预；_gaveUp = 本页深色已证实不可读并回退原生。
      // 两种情况都绝不能再灌强制 CSS，否则「不干预」和可读性兜底会被看门狗每 1.5s 重新覆盖，
      // 页面永远停在错误配色上（真机：白底浅字、像被一层白雾遮住）。
      if (!m || m === "off" || _gaveUp || !document.documentElement) return;
      if (!document.getElementById("__wte_theme")) {
        if (m === "kid") {
          setThemeStyle(
            scrollbarCss("kid") +
            "html,body{background:linear-gradient(180deg,#fff5f7 0%,#ffe4ec 100%) !important}",
          );
        } else {
          setThemeStyle(scrollbarCss(m) + forcedCss(m));
          if (m === "dark") wfScan(palette(m));
        }
      } else if (m === "dark") {
        wfScan(palette(m)); // 幂等：新节点补覆盖，丢失的 inline 覆盖补回
      }
    }, 1500);
    onCleanup(function () {
      clearInterval(window.__WTE_THEME_WD__);
      window.__WTE_THEME_WD__ = null;
    });
  }
  const TICK_MIN_MS = 150;     // tick 最小间隔，避免 MutationObserver 高频回调重复读取 innerText
  const WATCHDOG_STALL_MS = 15000; // 网页监工硬兜底：15 秒无新字符 → 强制抓取 / 熔断报错
  const MAX_EMPTY_STREAK = 3;      // 连续 3 次静默都没抓到代码块 → 熔断，不再死循环重试
  const WAIT_REPLY_MS = 45000;     // 提问后网页尚未产生新回复的等待上限：期间不计空抓、不熔断
  const PREVIEW_CHARS = 30;        // 日志里附带的抓取内容预览长度

  // ---------- 网页监工 Agent（web_ai_manager_agent）----------
  // 大屏/看板 意图词：镜像前端 src/stores/requirement.ts 的 BOARD_INTENT_RE。
  // 注入脚本不能 import 前端模块，只能内联正则，保证两侧判定一致。
  const BOARD_INTENT_RE =
    /(数据大屏|可视化大屏|监控大屏|大屏|数据可视化|可视化看板|数据看板|看板|驾驶舱|指挥中心|报表看板|dashboard|bi\s*看板|网页|h5|可视化)/i;

  // ---------- 拟人化发送节奏（已固化「正常」档，不再提供三档切换） ----------
  // 注入后随机停顿 0.8~1.5 秒再点击，点击后再停 0.5 秒；分段之间休息 2 秒。
  const SPEED = { preMin: 800, preMax: 1500, postClick: 500, gap: 2000 };
  function speedCfg() { return SPEED; }
  /** 在 [min,max] 间取随机毫秒数；极速模式下为 0 */
  function randMs(min, max) {
    if (max <= 0) return 0;
    const lo = Math.max(0, min);
    const hi = Math.max(lo, max);
    return lo + Math.floor(Math.random() * (hi - lo + 1));
  }
  /** 旧接口保留为 no-op：节奏已固化，忽略任何入参 */
  function setSpeed() { return "normal"; }

  /** 当前站点输入框可安全承载的字符数；站点未配置时退到全局保守值 */
  function inputCap() {
    return SITE && SITE.max_input_chars > 0 ? SITE.max_input_chars : MAX_PART_CHARS;
  }

  /** 每段正文的上限：给「第 i/n 段」前缀留出余量，避免正文+前缀一起超限 */
  const PART_PREFIX_RESERVE = 100;
  // 每段最少能装多少字。取 1500 是因为：主站（豆包 / DeepSeek / 千问）的输入框都能一次吃下
  // 一千五百字以上，早先按 200 切会把一条完整纠错指令切成七八段，网页 AI 收到的是碎片，
  // 分段之间还会互相打断（真机上表现为 Part 1/8…8/8 全失败）。
  const MIN_PART_CHARS = 1500;
  function partChunkSize() {
    const base = Math.max(MIN_PART_CHARS, inputCap() - PART_PREFIX_RESERVE);
    // 检测到输入框截断后会增大 splitDepth，按 1/2、1/4 缩小每段长度重试
    const depth = Math.max(0, Math.min(splitDepth, 2));
    return Math.max(MIN_PART_CHARS, Math.floor(base / (1 << depth)));
  }

  // ---------- 站点适配器 ----------

  const ADAPTERS = (window.__WTE_ADAPTERS__ && window.__WTE_ADAPTERS__.sites) || [];

  /** 按当前域名匹配站点；找不到时返回 null，交给通用启发式逻辑（不套用别的站点选择器） */
  let hostMissReported = false;
  function resolveSite() {
    const host = String(location.hostname || "").toLowerCase();
    const matched = ADAPTERS.filter(function (s) {
      return (s.hosts || []).some(function (h) {
        const v = String(h).toLowerCase();
        return host === v || host.endsWith("." + v);
      });
    })[0];
    if (matched) return matched;
    // 站点域名迁移（如千问 tongyi.aliyun.com → www.qianwen.com）时这里匹配失败。
    // 以前会静默退回 ADAPTERS[0]，等于拿别的站点选择器操作本页 → 找不到输入框 →
    // 平台误判「无响应」并自动降级切站。改为通用识别 + 明确提示，便于定位配置问题。
    if (ADAPTERS.length) {
      setTimeout(function () {
        if (hostMissReported) return;
        hostMissReported = true;
        status("adapter-miss", "当前域名 " + (host || "未知") + " 未匹配到站点适配器，已改用通用识别逻辑");
      }, 1000);
    }
    return null;
  }

  const SITE = resolveSite();

  function siteName() {
    return SITE && SITE.name ? SITE.name : "网页";
  }

  /**
   * 选择器匹配：穿透 shadow DOM（豆包等现代站点把聊天组件封装在 shadow root 里，
   * 普通 document.querySelectorAll 找不到）。递归遍历所有 shadowRoot。
   */
  function selectAllWithin(root, selector) {
    if (!root || !selector) return [];
    const results = [];
    const seen = new Set();
    const walked = new Set();
    function append(el) {
      if (!seen.has(el)) {
        seen.add(el);
        results.push(el);
      }
    }
    function collect(current) {
      if (!current || walked.has(current) || typeof current.querySelectorAll !== "function") return;
      walked.add(current);
      try {
        if (current.nodeType === 1 && typeof current.matches === "function" && current.matches(selector)) {
          append(current);
        }
        const list = current.querySelectorAll(selector);
        for (let i = 0; i < list.length; i++) append(list[i]);
      } catch (e) { /* 无效选择器分组，忽略 */ }
      // shadow root 也能挂在 div 等普通元素上，不能只查自定义标签。
      const hosts = current.querySelectorAll("*");
      for (let i = 0; i < hosts.length; i++) {
        if (hosts[i].shadowRoot) collect(hosts[i].shadowRoot);
      }
    }
    collect(root);
    return results;
  }

  function selectAll(selector) {
    return selectAllWithin(document, selector);
  }

  /**
   * 按逗号分组依次尝试选择器，返回第一组有可见结果的元素。
   * adapters.json 中越具体的规则越靠前，通配的 textarea 放最后。
   */
  function bySelector(selector, extraFilter) {
    const groups = String(selector || "")
      .split(",")
      .map(function (s) { return s.trim(); })
      .filter(Boolean);
    for (let i = 0; i < groups.length; i++) {
      const list = selectAll(groups[i]).filter(visible);
      const picked = extraFilter ? list.filter(extraFilter) : list;
      if (picked.length) return picked;
    }
    return [];
  }

  /** 回复区域选择器失效时只告警一次（站点改版换类名是常态，不算故障） */
  let selectorWarned = false;
  /** reply_selector 首次未命中的时间戳；0=还没试过或已命中过 */
  let replySelectorMissingAt = 0;
  /** reply_selector 连续未命中计数；达到 3 次才真正打印一条警告（静默轮询前 3 次） */
  let replySelectorStreak = 0;
  /** 本轮是否已报过「未检测到 AI 回复」，避免每次轮询刷屏 */
  let replyErrorReported = false;
  /** 提问后超过该时长仍没有任何新内容 → 先暴力扫全页代码，仍没有才报「无响应」 */
  const REPLY_TIMEOUT_MS = 45000;
  const BODY_TAIL_CHARS = 2000;

  /**
   * 选择器全部失效时的锚点兜底：取最后一个可见 <pre> 的最近 div 容器。
   * 代码生成场景下 <pre> 几乎必然存在，比猜站点类名可靠；而且只覆盖代码块本身，
   * 绝不会把整页历史对话（body.innerText）抓进来当「回复」。
   */
  function codeAnchorRoot() {
    const pres = selectAll("pre").filter(visible);
    if (!pres.length) return null;
    const last = pres[pres.length - 1];
    return (last.closest && last.closest("div")) || last;
  }

  /** 回复区域：适配器容器 → 代码块锚点 → 全页兜底（绝不返回空） */
  function replyRoots() {
    const roots = bySelector(SITE && SITE.reply_selector);
    if (roots.length) {
      if (replySelectorMissingAt || replySelectorStreak > 0) {
        if (selectorWarned) status("reply-selector-recovered", "已重新匹配到回复容器，恢复正常扫描");
        replySelectorMissingAt = 0;
        replySelectorStreak = 0;
        selectorWarned = false; // 重置：下一次 miss 又能重新累计 streak
      }
      return roots;
    }
    const anchor = codeAnchorRoot();
    if (anchor) {
      replySelectorMissingAt = 0;
      replySelectorStreak = 0; // 兜底锚点成功后也重置，避免下一轮继续累积
      return [anchor];
    }
    const now = Date.now();
    if (replySelectorMissingAt === 0) {
      replySelectorMissingAt = now;
      replySelectorStreak = 0;
    }
    replySelectorStreak += 1;
    // 静默轮询前 3 次（大约 1.5s），避免网页还没加载完就刷屏；
    // 第 4 次仍然找不到、且已经发出过提问，才真正打印一条警告；恢复后也只报一次
    if (replySelectorStreak >= 4 && !selectorWarned && lastPromptAt > 0) {
      selectorWarned = true;
      status(
        "reply-selector-missing",
        "[WARN] 未匹配到回复选择器 "
          + (SITE && SITE.reply_selector ? SITE.reply_selector : "(未配置)")
          + "；已切换为全页扫描（<p>/<pre>/<table>），不会中断抓取。",
      );
    }
    // 选择器失效时绝不中止本轮，也不报「未检测到 AI 回复」：
    // 直接以整页为观察源继续扫描。千问的 DOM 极度不稳定，只靠 reply_selector
    // 会导致「网页明明已生成回复、平台却抓不到并误判超时切站」。
    return [document.body || document.documentElement];
  }

  // ---------- 状态 ----------

  let baselineDone = false;
  let lastReplyText = "";     // 最近一次观察到的回复容器全文（提取代码用）
  let lastReplyLen = 0;
  let lastWatchText = "";     // 静默判定用的观察文本（body 兜底时为整页文本）
  let lastWatchLen = 0;       // 观察文本的上一长度（用于判断增长）
  let lastGrowthAt = 0;       // 文本最后一次发生变化的时间
  let lastCode = "";          // 最近一次回传/快照的代码，避免重复回传
  let lastPromptAt = 0;
  let lastGrowthReported = 0;  // 上次上报「网页正在生成」的时间（限流 1 秒一次）
  let capturedSeq = 0;        // 已成功回传代码的提问序号
  let lastTickAt = 0;
  let firstTokenSent = false; // 本轮是否已回报「网页开始输出」（只打一次，防刷屏）
  let promptSeq = 0;          // 提问序号：用户手动提问与平台代发都会自增
  let quietTimer = null;      // 3 秒防抖定时器：只在它触发时才允许提取
  let retryTimer = null;      // 「静默但没抓到代码」的 3 秒重试定时器
  let emptyStreak = 0;        // 连续「静默结束但没抓到代码」的次数（熔断用）
  let abortedSeq = 0;         // 已熔断的提问序号：该轮不再抓取，也不自动重试
  let lastReplyEmitted = "";  // 已回传的 AI 完整回复文本：内容不变不重复发（web-ai-reply）
  let lastManualCode = "";    // 上次手动「复制」捕获的代码：双击去重用
  let lastManualAt = 0;
  // 提问瞬间的页面代码基线：只有「不在这份基线里」的代码块才算本轮新生成。
  // 网页页面常常保留同一会话的历史回复（上一轮的代码块还在 DOM 里），
  // 之前的实现从页面底部往前找 pre，会把历史旧代码（例如旧的计算器）当成本轮结果编译。
  let baselinePageNorm = "";
  let baselinePreNorms = [];
  // 本轮提问所属的会话锚点：用户中途切到另一条对话时，旧轮次不得继续抓码。
  let captureConversationKey = "";
  let conversationMaterialized = false;
  let driftReportedSeq = 0;
  const captureMessageIds = new WeakMap();
  let captureMessageSeq = 0;
  let lastEarlyAt = 0;        // 「生成中提前抓取」限流
  let earlyReported = false;  // 本轮是否已打印过早抓日志
  let lastGenEndCheckAt = 0;  // 「停止生成按钮消失」结束信号检测限流（2 秒一次）
  // 代码块「稳定即完成」看门狗（真机 12-06 10:0x）：
  // 回复容器里混进计时器/光标时，文本会一直小幅变化，3 秒静默与 15 秒无增长都永远不触发。
  // 这里单独跟踪「本轮新增代码块」的指纹：指纹连续 CODE_STABLE_MS 不变即视为代码已定稿。
  let codeSig = "";           // 当前本轮代码块的指纹（块数 + 末块长度 + 末块尾部）
  let codeSigAt = 0;          // 指纹最后一次变化的时间
  let codeSigReportedAt = 0;  // 「代码块已稳定」提示的限流
  let codeSigCheckedAt = 0;   // 指纹计算限流（1 秒一次，避免每 tick 读大段代码原文）
  let copyDispatchedSeq = 0;  // 已派发 DOM 拼装兜底的提问序号：同一轮只兜一次（防连开多次编译）
  // 网页监工 Agent：当前提问是否为大屏/看板需求；等待完整输出的日志每轮只打一次
  let currentBoardReq = false;
  let monitorWaitReported = false;
  // 慢速增长看门狗：AI 写完代码后慢慢补「操作说明」时，每次只涨几个字，
  // 3 秒静默定时器会被无限重置。连续 5 秒累计新增不足 15 字，就认定代码已定稿、强制提取。
  const STALL_MS = 5000;
  const STALL_MIN_CHARS = 15;
  let growthAccum = 0;          // 当前观察窗口内累计新增字符数
  let growthAccumAt = 0;        // 观察窗口起点
  let lastMeaningfulGrowthAt = 0; // 最后一次「有效增长」（累计 ≥15 字）的时间
  let lastStallReportAt = 0;    // 「强制提取但代码未闭合」提示的限流
  // —— 流式中断检测：断点续传与已生成代码兜底 ——
  // 桥接把「结构不完整」（围栏未闭合 / HTML 标签缺闭合 / 大括号未配平）一律当作
  // 「AI 还在流式输出 → 继续等」。但流式响应真中断（网络抖动 / 后端异常 / 页面刷新）时
  // 页面会永远停在半截代码上，等到 45s 超时 forceExtract 失败 → capture-aborted，
  // 已生成的部分代码被直接丢弃。这里在「长时间无增长 + 结构仍不完整」时判定为中断，
  // 抢救已生成部分代码并 emit web-ai-partial（不编译，只作断点续传锚点）。
  // 窗口取 20s：远大于 3s 静默 + 5s 停摆，又远小于 45s 回复超时，足够区分「慢流式」与「真中断」。
  const INTERRUPT_MS = 20000;
  let partialReportedSeq = 0;   // 已抢救过的提问序号：同一轮只发一次 web-ai-partial
  let partialReportedAt = 0;
  let lastUserText = "";
  let lastUserAt = 0;
  let lastUserEmitAt = 0;      // 任意链路（回车 / 点击 / 被动兜底）最近一次回传平台的时间
  let lastSendKey = "";        // 同一次发送可能被回车 + pointerdown + click 各触发一次：400ms 内同文本只认一次
  let lastSendKeyAt = 0;
  let suppressUser = false;   // 平台自动发送期间抑制「用户手动提问」检测
  let suppressTimer = null;
  let tickTimer = null;

  // ---------- 被动兜底（F1）：不依赖回车 / 按钮识别，直接判断「用户确实发出了新消息」 ----------
  // 真机教训（12-05）：豆包发送键是纯图标按钮，没有 aria-label、没有「发送」文案。
  // 点击拦截与回车拦截（要求 e.target 与 findInput() 严格相等）可能一个都不命中，
  // 此时消息直飞网页 AI，平台 100% 失明且零日志。这里改用与站点无关的物理信号兜住：
  //   1) 主判定：主输入框由「有字」变「空」＝网页确实接收了这次发送；
  //   2) 增强：站点可识别的用户气泡数量增加（adapter 未配也能靠通用选择器命中）；
  //   3) 佐证：草稿前 10 字已出现在页面文本里 / 页面文本增长 / 正在生成。
  // 三条都不依赖按钮 DOM，识别一失手也不会整轮蒸发。
  const PASSIVE_POLL_MS = 2000;      // 轮询间隔（2 秒，用户指定）
  const PASSIVE_CONFIRM_MS = 2500;   // 草稿清空后等待「页面确有新内容」的确认窗口
  const PASSIVE_DUP_MS = 8000;       // 与正常链路（回车 / 点击）去重的窗口
  const PASSIVE_TEXT_MIN = 4;        // 与 userPrompt / userSubmitIntent 同一门槛
  const USER_BUBBLE_SEL =
    '[data-testid*="send_message"], [data-testid*="send-message"], ' +
    '[data-testid*="user_message"], [class*="send-message"], [class*="send_message"], ' +
    '[class*="user-message"], [class*="userMessage"], [data-role="user"]';
  let passivePollAt = 0;
  let passiveDraft = "";        // 上一次轮询看到的主输入框草稿
  let passivePending = "";      // 草稿被清空后、等待页面佐证的文本
  let passivePendingAt = 0;
  let passiveBaseLen = 0;       // 草稿清空那一刻的页面文本长度
  let passiveLastEmitAt = 0;    // 被动兜底上次回传时间（同文本 10s 内不重复）
  let passiveLastEmitText = "";
  let passiveBubbleCount = -1;  // 疑似用户气泡数量；-1 = 基线未建立（历史气泡不算新消息）
  // 平台最后一次注入输入框的文本：分段发送可能持续 15 秒以上（抑制窗已过期），
  // 此时「输入框清空」仍是平台自己发的，绝不能当成用户需求再派发一遍。
  let platformDraftText = "";
  let platformDraftAt = 0;
  // 本轮是否期待网页吐出代码块。平台注入的协议里带 "action": chat/analyze 时，
  // 网页给的是**文字结论**，抓不到代码块属于预期结果，绝不能按「抓码失败」熔断报错
  // （真机 12-06 00:21：「帮我看看今天有哪些待办事项」被判代码任务 → 3 连报错 → 中止）。
  let turnExpectsCode = true;
  // 平台接管：true 时网页输入框的手动发送会被拦下，先交给平台注入系统协议再统一发送。
  // 由 Rust set_web_takeover 命令在专业模式挂载后开启；默认 false，保持纯网页聊天可用。
  let takeOverUserSend = false;
  let lastSubmitIntentText = "";
  let lastSubmitIntentAt = 0;
  // 已拦截、等待平台处理中的提交：期间再次回车/点发送必须继续拦下，
  // 否则用户等不及会重复提交，平台会并行跑出两条任务（实测 8 秒内双发）。
  let submitHeld = false;
  let submitHeldAt = 0;
  let submitHoldTimer = null;
  // 「等待平台处理」硬上限：超过这个时间前端仍未解锁，说明回调链断了
  // （前端早退 / Rust eval 在导航瞬间丢帧 / 页面重载换了桥接实例）。
  // 到点强制放行，绝不让用户被一条卡死的锁永久挡在发送之外。
  const SUBMIT_HOLD_MS = 12000;

  // 分段发送队列（长文本防断层）
  let parts = [];
  let partIndex = 0;
  let partsActive = false;
  let partGrew = false;       // 当前段发送后网页是否已经开始输出
  let partSentAt = 0;
  let partCooling = false;    // 分段冷却中：等待「休息 2 秒」结束再发下一段
  let partsGen = 0;           // 分段队列代号：冷却期间开启新队列时，作废旧定时器
  let splitDepth = 0;         // 检测到输入框截断后的降级层级（0=正常，1=半长，2=再减半）

  // ---------- Tauri IPC ----------

  function invokeTauri(cmd, args) {
    const t = window.__TAURI_INTERNALS__;
    if (!t || typeof t.invoke !== "function") return Promise.reject(new Error("no tauri ipc"));
    return t.invoke(cmd, args);
  }

  function emit(event, payload) {
    invokeTauri("plugin:event|emit", { event: event, payload: payload }).catch(function () {
      // 远程 IPC 未授权或页面已关闭时静默失败，不打扰网页
    });
  }

  function status(stage, message) {
    emit("web-ai-status", { stage: stage, message: message || "", ts: Date.now(), seq: promptSeq });
  }

  /**
   * 桥接调试日志（F4：任何「跳过 / 放行」都必须留痕）。
   * 走 web-ai-status 的 bridge-debug 阶段，前端会落到运行日志；
   * 绝不静默 return —— 真机排查时「没日志」等于「没发生」，无法定位。
   */
  function bridgeLog(msg) {
    status("bridge-debug", "[WEB-BRIDGE] " + String(msg == null ? "" : msg));
  }

  // ---------- 用户手动提问检测 ----------

  function isComposer(el) {
    if (!el) return false;
    if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") return true;
    return el.isContentEditable === true;
  }

  /** 节点是否位于输入框内部（富文本编辑器里也可能出现 pre，必须排除） */
  function insideComposer(node) {
    let p = node;
    while (p && p.nodeType === 1) {
      if (isComposer(p)) return true;
      p = p.parentElement;
    }
    return false;
  }

  /** 输入框里是否已有用户尚未发送的内容（自动打回前必须检查，绝不覆盖用户输入） */
  function composerHasText() {
    const el = findInput();
    if (!el) return false;
    const v = el.tagName === "INPUT" ? String(el.value || "") : valueOf(el);
    return String(v || "").replace(/\s+/g, "").length > 0;
  }

  /**
   * 自动打回：把平台的环境约束纠错指令注入输入框并发送。
   * 若用户正在输入（输入框有未发送内容），只回报 blocked，由平台提示用户手动发送，
   * 绝不抢占 / 清空用户的输入。
   */
  function sendCorrection(text) {
    const payload = String(text == null ? "" : text);
    if (!payload.trim()) return false;
    if (composerHasText()) {
      emit("web-ai-reject", {
        status: "blocked",
        reason: "composer-busy",
        ts: Date.now(),
        seq: promptSeq,
      });
      return false;
    }
    sendPrompt(payload);
    emit("web-ai-reject", {
      status: "sent",
      ts: Date.now(),
      seq: promptSeq,
    });
    return true;
  }

  /**
   * 全页正文兜底（req：不再依赖站点 reply_selector）：
   * 合并所有可见的 <p> / <pre> / <table>，保留最近 200 个节点即可覆盖最新回复；
   * 页面没有这些标签时退回 body.innerText。结果做 400ms 缓存，避免 500ms 轮询时重复全页扫描。
   */
  let pageTextCacheAt = 0;
  let pageTextCache = "";
  function pageText() {
    const now = Date.now();
    if (now - pageTextCacheAt < 400) return pageTextCache;
    pageTextCacheAt = now;
    // 普通页面用 document.querySelectorAll（开销小）；豆包等影子 DOM 站点节点数不足时再穿透扫描
    let nodes = [];
    try {
      nodes = Array.from((document.body || document).querySelectorAll("p, pre, table"));
    } catch (e) { /* ignore */ }
    if (nodes.length < 5) nodes = selectAll("p, pre, table");
    nodes = nodes.filter(visible);
    let text = "";
    if (nodes.length) {
      const recent = nodes.slice(-200);
      const parts = [];
      for (let i = 0; i < recent.length; i++) {
        const t = plainText(recent[i]);
        if (t.trim()) parts.push(t);
      }
      if (parts.length) text = parts.join("\n");
    }
    if (!text) text = plainText(document.body || document.documentElement);
    // 全页文本里可能混入用户输入框内容（系统提示词），统一剔除
    text = stripComposerText(text);
    pageTextCache = text;
    return text;
  }

  /**
   * 跳过整份代码开头的空行与注释行（`// ...`、`/* ... *\/`）。
   * 真机 12-06 11:12：AI 在文件头写 `// filename=src/main.cpp`，旧的「开头必须是
   * #include / int main」判定把它当「中段残片」，导致完整程序被反复判残缺、连开三次编译。
   */
  function stripLeadingComments(code) {
    const lines = String(code == null ? "" : code).split(/\r?\n/);
    let i = 0;
    while (i < lines.length) {
      const t = lines[i].trim();
      if (!t) { i += 1; continue; }
      if (t.startsWith("//") || t.startsWith("#!")) { i += 1; continue; }
      if (t.startsWith("/*")) {
        while (i < lines.length && lines[i].indexOf("*/") < 0) i += 1;
        i += 1;
        continue;
      }
      break;
    }
    return lines.slice(i).join("\n");
  }

  /**
   * 回复区底部的「操作栏」文本（复制 / 重新生成 / 点赞 …）。
   * DeepSeek 的 reply_selector 里有很宽的 `div[class*='ds']`，会把答案下方的按钮条也匹配进来；
   * 旧实现取「最后一个非空容器」→ 抓到的是「复制 重新生成」，于是整轮都以为网页没产出
   * （真机 12-06 10:0x：代码已在页面上，平台一直停在「代码生成中」）。
   */
  const REPLY_CHROME_TEXT =
    /^(?:复制|下载|重新生成|重试|编辑|删除|分享|点赞|点踩|赞|踩|copy|download|regenerate|retry|edit|delete|share)(?:[\s\u00b7·|，,、/]+(?:复制|下载|重新生成|重试|编辑|删除|分享|点赞|点踩|赞|踩|copy|download|regenerate|retry|edit|delete|share))*$/i;

  /** 网页当前回复区域的全文（优先取最后一个非空回复容器；容器失效时全页扫描） */
  function replyText() {
    const roots = replyRoots();
    for (let i = roots.length - 1; i >= 0; i--) {
      const root = roots[i];
      if (!root) continue;
      // 全页兜底：用 <p>/<pre>/<table> 提取，比 body.innerText 更干净（不含输入框/菜单）
      if (root === document.body || root === document.documentElement) return pageText();
      const t = plainText(root);
      // 容器可能把输入框也包进去：剔除输入框里的文本（否则会把系统提示词当成 AI 回复）
      if (!t.trim()) continue;
      const clean = stripComposerText(t);
      if (!clean.trim()) continue;
      // 命中的是答案下方操作栏（复制/重新生成…）：不是回复正文，继续往前找真正的回复容器
      if (REPLY_CHROME_TEXT.test(clean.replace(/\s+/g, " ").trim())) continue;
      return clean;
    }
    return pageText();
  }

  /** 静默判定用的观察文本：与 replyText 同源，避免用整页文本造成「假增长」 */
  function watchText() {
    return replyText();
  }

  /** body 兜底时只保留最后一段代码：最后一个围栏块，或最后一个 #include 到最后一个 } */
  function lastCodeSection(text) {
    const blocks = fencedBlocks(text);
    for (let i = blocks.length - 1; i >= 0; i--) {
      if (looksLikeCode(blocks[i].code)) {
        return "```\n" + blocks[i].code + "\n```";
      }
    }
    const at = text.lastIndexOf("#include");
    if (at >= 0) {
      const seg = text.slice(at);
      const end = seg.lastIndexOf("}");
      return end > 0 ? seg.slice(0, end + 1) : seg;
    }
    return text.length > BODY_TAIL_CHARS ? text.slice(-BODY_TAIL_CHARS) : text;
  }

  /** 会话标识只取 origin + pathname，忽略追踪 query/hash，避免无害参数变化误判。 */
  function conversationKey() {
    try {
      const u = new URL(location.href);
      const path = u.pathname.replace(/\/+$/, "") || "/";
      return u.origin + path;
    } catch (e) {
      return String(location.href || "").split(/[?#]/)[0].replace(/\/+$/, "");
    }
  }

  /** 新建会话后站点自动补上 conversation id，属于本轮正常跳转，不算用户切会话。 */
  function isConversationMaterialization(from, to) {
    try {
      const a = new URL(from);
      const b = new URL(to);
      if (a.origin !== b.origin) return false;
      const fromPath = a.pathname.replace(/\/+$/, "") || "/";
      const toPath = b.pathname.replace(/\/+$/, "") || "/";
      const generic = fromPath === "/" || /^\/(?:chat|new|new-chat|conversation)$/i.test(fromPath);
      return generic && toPath.length > fromPath.length && /chat|conversation|session/i.test(toPath);
    } catch (e) {
      return false;
    }
  }

  function sessionDriftReason() {
    if (promptSeq <= 0 || !captureConversationKey || capturedSeq >= promptSeq || abortedSeq >= promptSeq) return "";
    const current = conversationKey();
    if (current === captureConversationKey) return "";
    if (!conversationMaterialized && isConversationMaterialization(captureConversationKey, current)) {
      captureConversationKey = current;
      conversationMaterialized = true;
      return "";
    }
    return "检测到网页会话已切换（" + captureConversationKey + " → " + current + "），已停止本轮抓取，避免把其他对话的代码送入编译";
  }

  /** 会话漂移只熔断当前轮次，不自动重试、不切站。 */
  function reportSessionDrift() {
    // 已熔断的轮次必须持续拒绝后续 forceExtract/copyAllBlocks，不能只拦第一次。
    if (promptSeq > 0 && driftReportedSeq === promptSeq && abortedSeq === promptSeq) return true;
    const reason = sessionDriftReason();
    if (!reason) return false;
    if (driftReportedSeq !== promptSeq) {
      driftReportedSeq = promptSeq;
      emit("web-ai-status", {
        stage: "session-drift",
        message: reason,
        expectedSession: captureConversationKey,
        actualSession: conversationKey(),
        ts: Date.now(),
        seq: promptSeq,
      });
    }
    abortedSeq = promptSeq;
    if (quietTimer) { clearTimeout(quietTimer); quietTimer = null; }
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    return true;
  }

  /** 给回复容器一个稳定标识，便于确认多个代码块是否来自同一条消息。 */
  function messageIdentity(node) {
    if (!node || (typeof node !== "object" && typeof node !== "function")) return "";
    if (!captureMessageIds.has(node)) {
      captureMessageSeq += 1;
      captureMessageIds.set(node, "message-" + captureMessageSeq);
    }
    return captureMessageIds.get(node);
  }

  /** 重新建立快照：后续只回传这条提问之后新出现的代码 */
  function snapshot() {
    lastReplyText = replyText();
    lastReplyLen = lastReplyText.length;
    lastWatchText = watchText();
    lastWatchLen = lastWatchText.length;
    // 记录「提问前」的页面内容与所有代码块，作为历史旧代码黑名单：
    // 之后只有不在这份基线里的代码才算本轮生成结果。
    baselinePageNorm = normCode(lastReplyText);
    baselinePreNorms = snapshotPreNorms();
    captureConversationKey = conversationKey();
    conversationMaterialized = false;
    driftReportedSeq = 0;
    earlyReported = false;
    monitorWaitReported = false;
    lastEarlyAt = 0;
    // 慢速增长看门狗从提问时刻重新计时
    growthAccum = 0;
    growthAccumAt = Date.now();
    lastMeaningfulGrowthAt = Date.now();
    lastStallReportAt = 0;
    // 代码块稳定看门狗：新一轮从零开始计时（旧轮代码指纹不能复用）
    codeSig = "";
    codeSigAt = 0;
    codeSigReportedAt = 0;
    codeSigCheckedAt = 0;
    copyDispatchedSeq = 0; // 新一轮：允许再兜一次
    lastCode = extractCode(lastReplyText);
    lastGrowthAt = Date.now();
    emptyStreak = 0; // 新一轮提问：空抓计数与熔断状态清零
    abortedSeq = 0;
    lastReplyEmitted = ""; // 新一轮提问：允许回传新的完整回复
    replyErrorReported = false; // 新一轮提问：允许再报「未检测到 AI 回复」
  }

  function userPrompt(text) {
    const t = String(text == null ? "" : text).trim();
    if (t.length < 4) return; // 过短的内容（单个数字、确认等）不视为新需求
    const now = Date.now();
    if (t === lastUserText && now - lastUserAt < 3000) return; // 回车+点击发送造成的重复
    // 用户手打的这条没有平台协议：回到「默认期待代码」的老行为，
    // 避免上一轮的 action=chat 把这一轮的抓码也关掉。
    turnExpectsCode = true;
    lastUserText = t;
    lastUserAt = now;
    lastUserEmitAt = now;   // 正常链路已回传：被动兜底 8 秒内不重复上报名同一轮
    currentBoardReq = BOARD_INTENT_RE.test(t);
    lastPromptAt = now;
    promptSeq += 1;
    // 用户提问早于基线建立时：先把当前页面已有代码当历史快照，再启用扫描
    if (!baselineDone) {
      baselineDone = true;
      status("ready", "网页桥接已就绪（用户提问触发）");
    }
    snapshot();
    emit("web-ai-user-prompt", { text: t.slice(0, 500), ts: now, seq: promptSeq });
    status("user-prompt", "检测到网页内手动提问");
  }

  /**
   * 接管模式下的「拦截提交」：不真正发给网页 AI，只把原文回传平台。
   * 平台完成需求分析 / 技能挂载后，会用 sendPrompt 把「协议 + 原话」统一发出去；
   * 因此这里不能 snapshot、不能推进 promptSeq，基线由平台那次 sendPrompt 建立。
   */
  function userSubmitIntent(text) {
    const t = String(text == null ? "" : text).trim();
    if (t.length < 4) return; // 与 userPrompt 同门槛：过短内容不当作新需求
    const now = Date.now();
    // 用户手打的内容本身不含平台协议：先回到「期待代码」，等平台注入协议时再按 action 覆盖
    turnExpectsCode = true;
    // 平台还在处理上一条：继续拦截，绝不再发第二条并行任务
    if (submitHeld && now - submitHeldAt < SUBMIT_HOLD_MS) {
      status("user-submit-waiting", "上一条需求仍在处理中，请稍候…");
      return;
    }
    // 回车 + 点击发送可能连触发两次，1.5s 内同文本只回传一次
    if (t === lastSubmitIntentText && now - lastSubmitIntentAt < 1500) return;
    submitHeld = true;
    submitHeldAt = now;
    armSubmitWatchdog();
    lastSubmitIntentText = t;
    lastSubmitIntentAt = now;
    lastUserEmitAt = now;   // 拦截成功也算「平台已知道这句需求」
    emit("web-ai-user-submit", { text: t.slice(0, 500), ts: now });
    status("user-submit-held", "已拦下网页发送，平台正在注入协议…");
  }

  /** 平台处理结束（已发送 / 明确不发送 / 失败）时释放提交锁，允许用户发下一条 */
  function releaseSubmitHold() {
    submitHeld = false;
    submitHeldAt = 0;
    if (submitHoldTimer) { clearTimeout(submitHoldTimer); submitHoldTimer = null; }
    return true;
  }

  /** 设锁即挂看门狗：到点前端仍未回调解锁，说明接管链断了，自动放行。
   *  真机「启动第一次能发、之后全部无反应」的根因就是这条锁卡死：
   *  bridge 已 preventDefault 吞掉点击，前端又因早退/导航丢帧没发解锁回调，
   *  于是在 SUBMIT_HOLD_MS 内每次点击都被静默拦下、零日志。 */
  function armSubmitWatchdog() {
    if (submitHoldTimer) clearTimeout(submitHoldTimer);
    submitHoldTimer = setTimeout(function () {
      submitHoldTimer = null;
      if (!submitHeld) return;
      submitHeld = false;
      submitHeldAt = 0;
      status("submit-hold-timeout", "上一条需求等待平台接管超时，已自动放行；请重新点发送");
    }, SUBMIT_HOLD_MS);
  }

  /** 手动发送的统一入口：接管开启则拦截，否则维持原来的「已发送后被动接管」 */
  function handleUserSend(e, text) {
    const t = String(text == null ? "" : text).trim();
    const now = Date.now();
    // 同一次发送可能被回车 / pointerdown / click 三次手势各触发一次：
    // 400ms 内同文本只认一次，避免「已拦下」与「上一条仍在处理」两条状态互相打架。
    if (t && t === lastSendKey && now - lastSendKeyAt < 400) return;
    lastSendKey = t;
    lastSendKeyAt = now;
    // 过短内容（确认、单个数字等）不是新需求：无论是否接管都必须放行，不能把用户的话吞掉
    if (!takeOverUserSend || t.length < 4) {
      if (t.length < 4) {
        bridgeLog("拦截跳过：文本过短（" + t.length + " 字，阈值 4），放行给网页 AI");
      } else {
        bridgeLog("接管未开启（终端模式 / 网页车道关闭），按被动方式回传平台");
      }
      userPrompt(t);
      return;
    }
    // 阻止网页 AI 自己的发送链路（React/Vue 根监听也会被 stopImmediatePropagation 截断）
    try {
      e.preventDefault();
      e.stopImmediatePropagation();
    } catch (_) {}
    userSubmitIntent(text);
  }

  /**
   * F3：点击是否落在「输入框右下角发送热区」。
   * 专治豆包这类纯图标发送键（无 aria-label / 无「发送」文案 / 无 data-testid）：
   * 只要手势落在输入框右下角一块 90px 量级的矩形里，就按发送处理，不再依赖按钮标签。
   * 点在可编辑区本身（输入框空白）不算，避免把「点输入框想继续打字」误判成发送。
   */
  function hitSendHotzone(e, el) {
    const r = el && el.getBoundingClientRect ? el.getBoundingClientRect() : null;
    if (!r || !r.width || !r.height) return false;
    const x = Number(e.clientX) || 0;
    const y = Number(e.clientY) || 0;
    if (!x || !y) return false;
    // 输入框右边界往左 130px、下沿上下各留少量余量：覆盖站点把发送键画在框内右下角的情况
    const left = Math.max(r.left, r.right - 130);
    const right = r.right + 52;
    const top = r.bottom - 72;
    const bottom = r.bottom + 40;
    if (x < left || x > right || y < top || y > bottom) return false;
    if (isComposer(e.target)) return false; // 点的是可编辑区本身：用户想继续输入
    return true;
  }

  onDoc("keydown", function (e) {
    if (e.key !== "Enter" || e.shiftKey || e.isComposing) return;
    if (!isComposer(e.target)) return;
    const v = String(valueOf(e.target) || "").trim();
    if (!v) return; // 空输入的回车不是需求，也不打日志（否则每次换行都刷屏）
    // F4：抑制窗不再静默（真机 12-05 的「点了没反应也没日志」就是这里）
    if (suppressUser) {
      bridgeLog("拦截跳过：15 秒平台代发抑制窗内（回车，草稿 " + v.length + " 字）；被动兜底仍可接管");
      return;
    }
    // 只认主输入框：搜索框、重命名会话等其它输入控件的回车不能触发托管
    if (e.target !== findInput()) {
      bridgeLog("拦截跳过：回车目标不是主输入框（" + (e.target.tagName || "?") + "），交由被动兜底");
      return;
    }
    handleUserSend(e, v);
  }, true);

  onDoc("click", function (e) {
    if (suppressUser) return; // 平台代发期间它自己也会点发送，不算用户手势
    const el = findInput();
    if (!el) return;
    const target = e.target && e.target.closest
      ? e.target.closest('button, [role="button"], [aria-label]')
      : null;
    if (target && isDisabled(target)) return;
    const sendBtn = findSendButton(el);
    const isSend = !!target && (
      /(发送|send)/.test(labelOf(target)) ||
      target === sendBtn || (sendBtn && sendBtn.contains(target))
    );
    const v = String(valueOf(el) || "").trim();
    if (!isSend) {
      // F3 扩面：标签没命中，但手势落在右下角热区 → 照样当发送
      if (!v) return;
      if (!hitSendHotzone(e, el)) return;
      bridgeLog("点击未命中按钮标签，按「右下角热区」判定为发送（F3 扩面）");
      handleUserSend(e, v);
      return;
    }
    if (v) handleUserSend(e, v);
  }, true);

  // F3：pointerdown / mousedown 早于 click —— 站点在 pointerdown 阶段就提交时，
  // click 根本不会到达（或被 stopPropagation 截断），只监听 click 一定漏。
  function onSendGesture(e) {
    if (suppressUser) return;
    const el = findInput();
    if (!el) return;
    const v = String(valueOf(el) || "").trim();
    if (!v) return;
    if (!hitSendHotzone(e, el)) return;
    bridgeLog("发送手势（" + e.type + "）落在输入框右下角热区，按发送处理");
    handleUserSend(e, v);
  }
  onDoc("pointerdown", onSendGesture, true);
  onDoc("mousedown", onSendGesture, true);

  /**
   * 实时草稿（F1 的关键补强）：
   * 2 秒轮询在「输入后立刻回车」时会漏掉草稿 —— 轮询还没跑到，输入框已经清空了。
   * 这里在 input 事件上即时记录最新草稿，让「有字 → 空」这个判定永远拿得到原文。
   * 只记录非空值：清空动作留给 passivePoll 与上一次非空值做对比。
   */
  onDoc("input", function (e) {
    const el = e.target;
    if (!el || !isComposer(el)) return;
    const v = String(valueOf(el) || "").replace(/\u200b/g, "").trim();
    if (v) passiveDraft = v;
  }, true);

  // ---------- F1 被动兜底：每 2 秒确认「用户是不是真的发出去了」 ----------

  /** 页面上（输入框之外）疑似「用户气泡」的节点；命中第一组同类结构即返回，避免重复计数 */
  function userBubbleNodes() {
    // 气泡必须位于输入框上方，且不是「发送/停止/复制」这类按钮文案：
    // 否则 data-testid 里带 send 字样的按钮容器会被当成新消息，误派发一轮空需求。
    const input = findInput();
    const inputTop = input ? input.getBoundingClientRect().top : Infinity;
    const BUTTON_TEXT_RE =
      /^(发送|发送中|停止|停止生成|复制|复制代码|重新生成|重试|编辑|删除|分享|点赞|点踩|send|stop|copy|retry|edit|delete|share)$/i;
    const groups = String(USER_BUBBLE_SEL).split(",");
    for (let i = 0; i < groups.length; i++) {
      const sel = groups[i].trim();
      if (!sel) continue;
      const list = selectAll(sel).filter(function (el) {
        if (!visible(el)) return false;
        if (insideComposer(el)) return false;
        const t = String(el.innerText || el.textContent || "").trim();
        if (t.length < 4 || t.length > 4000) return false;
        if (BUTTON_TEXT_RE.test(t)) return false;
        // 在输入框下方（工具栏 / 按钮行）的不算用户消息
        const r = el.getBoundingClientRect();
        if (r.top >= inputTop) return false;
        return true;
      });
      if (list.length) return list;
    }
    return [];
  }

  /** 页面上是否已经出现这段草稿（发送成功的强佐证；只比前 10 字，避开气泡截断/「展开」） */
  function draftOnPage(draft) {
    try {
      const probe = String(draft || "").slice(0, 10).replace(/\s+/g, " ").trim();
      if (probe.length < 4) return false;
      const body = document.body ? String(document.body.innerText || "") : "";
      return body.replace(/\s+/g, " ").indexOf(probe) >= 0;
    } catch (e) {
      return false;
    }
  }

  /**
   * 被动兜底接管：把「平台没被告知、但用户确实发出去了」的那一轮捞回来。
   * 与普通被动路径（userPrompt）同一入口，后续抓码/监工全部照旧。
   */
  function passiveTakeOver(text, why) {
    const t = String(text == null ? "" : text).trim();
    if (t.length < PASSIVE_TEXT_MIN) {
      bridgeLog("被动兜底跳过：文本过短（" + t.length + " 字）");
      return;
    }
    // 平台自己发的协议文本一定带系统标记：绝不能当用户需求再派发一遍
    if (isSystemPromptText(t)) {
      bridgeLog("被动兜底跳过：内容是平台系统协议（非用户输入）");
      return;
    }
    const now = Date.now();
    if (now - lastUserEmitAt < PASSIVE_DUP_MS) {
      bridgeLog(
        "被动兜底跳过：正常链路已在 " + Math.round((now - lastUserEmitAt) / 1000) + " 秒内回传本轮",
      );
      return;
    }
    if (t === passiveLastEmitText && now - passiveLastEmitAt < 10000) return;
    passiveLastEmitText = t;
    passiveLastEmitAt = now;
    lastUserEmitAt = now;
    bridgeLog("被动兜底接管（" + why + "）：" + t.slice(0, 40));
    status("passive-takeover", "被动兜底：网页已发出新消息，平台重新接管本轮需求");
    userPrompt(t);
  }

  /** 这段草稿是否就是平台注入过的文本（比前缀，兼容编辑器截断/换行差异） */
  function draftIsPlatformText(draft, platformText) {
    const norm = function (s) { return String(s || "").replace(/\s+/g, " ").trim(); };
    const a = norm(draft);
    const b = norm(platformText);
    if (!a || !b) return false;
    const n = Math.min(24, a.length, b.length);
    if (n < 4) return false;
    return a.slice(0, n) === b.slice(0, n);
  }

  function passivePoll() {
    const now = Date.now();
    if (now - passivePollAt < PASSIVE_POLL_MS) return;
    passivePollAt = now;

    // ① 增强判定：用户气泡数量增加（首轮只建基线，历史气泡绝不算新消息）
    try {
      const bubbles = userBubbleNodes();
      if (passiveBubbleCount < 0) {
        passiveBubbleCount = bubbles.length;
      } else if (bubbles.length > passiveBubbleCount) {
        passiveBubbleCount = bubbles.length;
        const last = bubbles[bubbles.length - 1];
        const t = String(last ? last.innerText || last.textContent || "" : "").trim();
        if (t.length >= PASSIVE_TEXT_MIN) {
          if (suppressUser) bridgeLog("被动兜底跳过：气泡新增但处于平台代发抑制窗内");
          else passiveTakeOver(t, "用户气泡新增");
        }
      } else {
        passiveBubbleCount = bubbles.length;
      }
    } catch (e) { /* 选择器异常不影响主判定 */ }

    // ② 主判定：主输入框「有字 → 空」= 网页接收了这次发送（与站点 DOM 无关）
    const el = findInput();
    if (!el) {
      // 输入框不可用（非聊天页 / 正在导航）：这一轮不做主判定，避免把「找不到输入框」当清空
      passiveDraft = "";
      return;
    }
    const draft = String(valueOf(el) || "").replace(/\u200b/g, "").trim();
    if (passiveDraft.length >= PASSIVE_TEXT_MIN && !draft) {
      // 平台代发（含超过 15 秒抑制窗的分段尾段）自己清空输入框：不是用户发送
      const platformEcho =
        !!platformDraftText &&
        now - platformDraftAt < 180000 &&
        draftIsPlatformText(passiveDraft, platformDraftText);
      if (suppressUser || platformEcho) {
        if (platformEcho && !suppressUser) {
          bridgeLog("输入框清空但内容与平台注入文本一致（分段尾段），不算用户发送");
        }
        passivePending = "";
        passivePendingAt = 0;
      } else {
        passivePending = passiveDraft;
        passivePendingAt = now;
        try { passiveBaseLen = watchText().length; } catch (e) { passiveBaseLen = 0; }
        bridgeLog("检测到主输入框被清空（草稿 " + passiveDraft.length + " 字），等待页面佐证…");
        let generating = false;
        try { generating = isGenerating(); } catch (e) { generating = false; }
        if (generating || draftOnPage(passiveDraft)) {
          passiveTakeOver(passiveDraft, "草稿清空且页面已出现该内容");
          passivePending = "";
          passivePendingAt = 0;
        }
      }
    }
    // 草稿又出现了：用户只是「清空重输」，取消待确认，绝不接管
    if (passivePending && draft) {
      passivePending = "";
      passivePendingAt = 0;
    }
    passiveDraft = draft;

    // ③ 待确认窗口到期：页面确有增长才算发送，否则只当用户删了草稿
    if (passivePending && now - passivePendingAt >= PASSIVE_CONFIRM_MS) {
      let grew = false;
      try { grew = watchText().length > passiveBaseLen + 2; } catch (e) { grew = false; }
      let generating = false;
      try { generating = isGenerating(); } catch (e) { generating = false; }
      if (grew || generating || draftOnPage(passivePending)) {
        passiveTakeOver(passivePending, "草稿清空 + 页面增长");
      } else {
        bridgeLog("草稿被清空但页面没有任何新内容，判定为用户删除草稿，不接管");
      }
      passivePending = "";
      passivePendingAt = 0;
    }
  }

  // ---------- 手动复制：指哪打哪的精准提取 ----------

  /** 被点击对象是否像「复制」按钮（文案 / aria / title / data-testid / class 任一命中） */
  function isCopyButton(el) {
    if (!el || !el.closest) return null;
    let hit = el.closest('button, [role="button"], a, [aria-label], [data-testid]');
    if (!hit) {
      // 自绘按钮（只有 class="copy-btn" 的 div/svg）：向上最多 3 层找小元素，
      // 要求它不含 pre/code 且文本很短，避免把「代码容器」误判成按钮。
      let small = el;
      for (let i = 0; small && i < 3; i++, small = small.parentElement) {
        const cls = typeof small.className === "string" ? small.className : "";
        if (/copy|复制/i.test(cls)
          && !(small.querySelector && small.querySelector("pre, code"))
          && String(small.innerText || "").length < 60) {
          hit = small;
          break;
        }
      }
    }
    if (!hit) return null;
    const btn = hit.closest('button, [role="button"], a') || hit;
    const name = String(
      labelOf(btn) + " " +
      (btn.getAttribute("aria-label") || "") + " " +
      (btn.getAttribute("title") || "") + " " +
      (btn.getAttribute("data-testid") || "") + " " +
      (typeof btn.className === "string" ? btn.className : "")
    );
    return /(复制|copy)/i.test(name) ? btn : null;
  }

  /**
   * 就近找代码容器（绝不全局搜 pre）：
   * 从按钮向上逐层找「包含 pre/code 且不在按钮内部」的最近祖先；
   * 找不到再试按钮的相邻兄弟（工具栏与代码块平级的布局）。
   */
  function findCodeBox(btn) {
    let node = btn;
    for (let depth = 0; node && depth < 6; depth++) {
      if (node.tagName === "PRE" || node.tagName === "CODE") return node;
      if (node.querySelector) {
        const pre = node.querySelector("pre");
        if (pre && !btn.contains(pre)) return pre;
        const code = node.querySelector("code");
        if (code && !btn.contains(code)) return code;
      }
      let sib = node.previousElementSibling || node.nextElementSibling;
      if (sib && sib !== btn) {
        if (sib.tagName === "PRE" || sib.tagName === "CODE") return sib;
        const inner = sib.querySelector && sib.querySelector("pre, code");
        if (inner) return inner;
      }
      node = node.parentElement;
    }
    return null;
  }

  /** 提取代码块文本：优先内层 code（避免行号/工具栏文字混入） */
  function codeOfBox(box) {
    const codeEl = box.querySelector ? box.querySelector("code") : null;
    const raw = String(
      (codeEl && codeEl.innerText) || box.innerText || box.textContent || ""
    );
    return raw.replace(/\u00a0/g, " ").replace(/\r\n/g, "\n").trim();
  }

  onDoc("click", function (e) {
    const btn = isCopyButton(e.target);
    if (!btn) return;
    const box = findCodeBox(btn);
    if (!box) return; // 引用 / 表格 / 链接的复制按钮：没有代码容器，直接忽略
    const code = codeOfBox(box);
    if (!code || code.length < 2) return;
    const now = Date.now();
    if (code === lastManualCode && now - lastManualAt < 1500) return; // 双击去重
    lastManualCode = code;
    lastManualAt = now;

    // 用户手动选段 = 明确目标：立刻熔断本轮自动抓取（清掉静默/重试计时器），
    // 只把这一块交给前端覆盖渲染，绝不自动编译。
    abortedSeq = promptSeq;
    if (quietTimer) { clearTimeout(quietTimer); quietTimer = null; }
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    status("manual-copy", "[RPA] 检测到用户点击了网页【复制】，已同步该代码块至右侧（等待手动编译）。");
    emit("web-ai-manual-code", {
      code: code,
      bytes: code.length,
      source: "manual-copy",
      seq: promptSeq,
      ts: now,
    });
  }, true);

  // ---------- DOM 工具 ----------

  function visible(el) {
    // 不能用 offsetParent：position:fixed 的容器 offsetParent 恒为 null，
    // DeepSeek 等站点把消息列表放在固定层里，会被误判成「选择器未找到」。
    if (!el || !el.getClientRects || !el.getClientRects().length) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  /**
   * 取元素的纯文本：innerText 保留换行（行级高亮/span 场景才不会把代码拼成一行），
   * innerText 为空（元素不可见等）时退回 textContent，两种情况都清掉 &nbsp;。
   */
  function plainText(el) {
    if (!el) return "";
    const rendered = String(el.innerText || "");
    const raw = String(el.textContent || "");
    const text = rendered.trim() ? rendered : raw;
    return text.replace(/\u00a0/g, " ");
  }

  /** 输入框里的系统提示词特征：抓取结果里出现这些标记 = 抓到了自己发的需求，必须丢弃 */
  const SYS_PROMPT_MARKER = /【重要全局规则|【当前技能约束/;

  /** 判定一段文本是否是「系统提示词/用户自己输入的需求」而不是 AI 回复 */
  function isSystemPromptText(text) {
    return SYS_PROMPT_MARKER.test(String(text || ""));
  }

  /** 收集页面所有输入框（textarea / input / contenteditable）里的文本，用于从全页抓取结果中剔除 */
  function composerTexts() {
    const out = [];
    const list = selectAll('textarea, input[type="text"], input:not([type]), [contenteditable="true"], [contenteditable="plaintext-only"], [contenteditable=""]');
    for (let i = 0; i < list.length; i++) {
      const el = list[i];
      if (!visible(el)) continue;
      const v = String(el.value != null ? el.value : (el.innerText || el.textContent || "")).trim();
      if (v.length >= 10) out.push(v);
    }
    return out;
  }

  /** 从整页文本里剔除输入框文本（全页兜底抓取时的关键防线） */
  function stripComposerText(text) {
    let t = String(text || "");
    const values = composerTexts();
    for (let i = 0; i < values.length; i++) {
      if (t.indexOf(values[i]) >= 0) t = t.split(values[i]).join("\n");
    }
    return t;
  }

  /** 归一化代码文本（去掉所有空白）：用于和历史快照做包含判断 */
  function normCode(s) {
    return String(s || "").replace(/\s+/g, "");
  }

  /** 这份代码是否在「提问前的页面基线」里出现过（= 历史旧代码，绝不能当本轮结果） */
  function isOldCodeText(code) {
    const n = normCode(code);
    if (n.length < 20) return false;
    if (baselinePageNorm && baselinePageNorm.indexOf(n) >= 0) return true;
    for (let i = 0; i < baselinePreNorms.length; i++) {
      if (baselinePreNorms[i].indexOf(n) >= 0) return true;
    }
    return false;
  }

  /** 记录当前页面所有可见代码块的归一化文本（提问瞬间调用，作为「旧代码」黑名单） */
  function snapshotPreNorms() {
    const pres = selectAll("pre").filter(visible);
    const out = [];
    for (let i = 0; i < pres.length; i++) {
      const t = normCode(plainText(pres[i].querySelector("code") || pres[i]));
      if (t.length >= 20) out.push(t);
    }
    return out;
  }

  /**
   * 收集 root 内所有「本轮新增」的代码块（历史旧代码已在提问时被拉黑）。
   * 整页扫描时必须穿透 shadow DOM（豆包等站点把聊天组件封装在 shadow root 里）。
   */
  function collectPreCandidates(root) {
    // 全页扫描与回复容器扫描共用同一套 shadow DOM 遍历，避免复制兜底漏块。
    const pres = selectAllWithin(root, "pre").filter(visible);
    const out = [];
    for (let i = 0; i < pres.length; i++) {
      const pre = pres[i];
      if (!visible(pre)) continue;
      const cleaned = plainText(pre.querySelector("code") || pre).trim();
      if (cleaned.length < 20) continue;
      // 关键：提问前就存在的代码块（历史对话里的旧项目）一律跳过
      if (isOldCodeText(cleaned)) continue;
      // 输入框里的需求文本 / 系统提示词绝不能当 AI 回复
      if (insideComposer(pre)) continue;
      if (isSystemPromptText(cleaned)) continue;
      out.push(cleaned);
    }
    return out;
  }

  /**
   * 从候选里挑「最完整」的一块，而不是简单取最后一个。
   * AI 常在代码后面再补一句 `if __name__ == "__main__": game()` 这类小片段，
   * 取最后一个 pre 会把这种尾巴当成品；这里优先选校验通过且篇幅最长的代码块。
   */
  function bestCodeOf(list) {
    let best = "";
    let bestScore = -1;
    for (let i = 0; i < list.length; i++) {
      const c = list[i];
      if (!(looksLikeCode(c) || looksLikeHtmlBlock(c)) && !/[\n;{}]/.test(c)) continue;
      // 校验通过（2 分）优先，其次按长度取最长
      const score = (validateCode(c).ok ? 2 : 0) + Math.min(c.length, 99999) / 100000;
      if (score > bestScore) { bestScore = score; best = c; }
    }
    return best;
  }

  function latestCodeIn(root) {
    return bestCodeOf(collectPreCandidates(root));
  }

  function latestCodeFromDom() {
    const roots = replyRoots();
    let list = [];
    for (let i = roots.length - 1; i >= 0; i--) {
      list = collectPreCandidates(roots[i]);
      if (list.length) break;
    }
    // 适配器容器没覆盖到代码块时，退回整页兜底（仅当确实匹配到了回复容器）
    if (!list.length && roots.length) list = collectPreCandidates(document);
    if (!list.length) return "";
    // 网页把多个文件渲染成多个 <pre>：按文件重建，别只取最长的一块
    if (list.length > 1) {
      const merged = mergeDomFiles(list);
      if (merged) return merged;
    }
    return bestCodeOf(list);
  }

  /**
   * 本轮新增代码块的「指纹」：块数 + 末块长度 + 末块尾部 64 字。
   * 只看代码块本身，不受回复容器里计时器/光标/「生成中」等噪声影响。
   * 返回 "" 表示页面上暂时没有本轮新增代码块。
   */
  function codeStabilitySig() {
    let list = [];
    try { list = collectPreCandidates(document); } catch (e) { return ""; }
    if (!list.length) return "";
    const last = list[list.length - 1] || "";
    return list.length + ":" + last.length + ":" + last.slice(-64);
  }

  function looksLikeCpp(text) {
    return /(^|\n)\s*#include\s*[<"]/.test(text) ||
      /\bint\s+main\s*(\(|$)/.test(text) ||
      /\bstd::|\busing\s+namespace\b|cout\s*<<|printf\s*\(/.test(text) ||
      /[\n]{1,}\s*(return|for|while|if)\s*\(/.test(text);
  }

  /** Python 脚本特征（含 pyinstaller 打包场景的常见写法） */
  function looksLikePython(text) {
    return /(^|\n)\s*(def\s+\w+\s*\(|import\s+\w+|from\s+\w+\s+import|class\s+\w+|print\s*\(|if\s+__name__)/.test(text) ||
      /(^|\n)\s*(if|for|while|elif|else|try|except|with)\b.*:\s*$/m.test(text);
  }

  /** Diff 补丁特征（SEARCH/REPLACE 协议，模块二） */
  function looksLikeDiff(text) {
    return /<<<<<<< SEARCH/.test(text) && />>>>>>> REPLACE/.test(text);
  }

  /** 任意受支持语言的代码（C++ / Python / HTML 网页 / Diff 补丁） */
  function looksLikeCode(text) {
    return looksLikeDiff(text) || looksLikeCpp(text) || looksLikePython(text) || looksLikeHtmlPage(text);
  }

  /** 大括号配平（忽略字符串与注释），用于判断代码块是否仍在流式输出 */
  function bracesBalanced(s) {
    let depth = 0;
    let quote = null;
    let lineComment = false;
    let blockComment = false;
    let escape = false;
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      const n = s[i + 1];
      if (lineComment) { if (c === "\n") lineComment = false; continue; }
      if (blockComment) { if (c === "*" && n === "/") { blockComment = false; i++; } continue; }
      if (quote) {
        if (escape) { escape = false; continue; }
        if (c === "\\") { escape = true; continue; }
        if (c === quote) quote = null;
        continue;
      }
      if (c === "/" && n === "/") { lineComment = true; i++; continue; }
      if (c === "/" && n === "*") { blockComment = true; i++; continue; }
      if (c === '"' || c === "'") { quote = c; continue; }
      if (c === "{") depth++;
      else if (c === "}") { depth--; if (depth < 0) return false; }
    }
    return depth === 0;
  }

  /** 代码围栏：C++ / 头文件 / Python / HTML / Diff 补丁 / 无语言 */
  const CODE_LANG = /^(cpp|c\+\+|cxx|cc|c|h|hpp|hxx|hh|inl|ipp|python|python3|py|html|htm|diff|patch|)$/;

  /** 头文件围栏标签（多文件输出时 .h / .hpp 必须单独落盘，不能塞进 main.cpp） */
  const HEADER_LANG = /^(h|hpp|hxx|hh|inl|ipp)$/;

  /** 头文件特征：只有声明、没有 main 的文件 */
  function looksLikeHeader(text) {
    const s = String(text || "");
    return /#pragma\s+once/i.test(s) || /^\s*#ifndef\s+\w+/m.test(s) ||
      /^\s*(class|struct|enum|union|typedef|using)\s+\w+/m.test(s);
  }

  /** 代码开头两行里的 `// filename=xxx` / `# filename=xxx` 标注 */
  function hasFenceFilename(code) {
    const head = String(code || "").split(/\r?\n/).slice(0, 2).join("\n");
    return /^\s*(?:\/\/|#)\s*filename\s*=/im.test(head);
  }

  /** 从围栏前的说明文字里猜文件名（"这是 utils.h：" / "**main.cpp**"） */
  function filenameHint(before) {
    const lines = String(before || "").split(/\r?\n/).map(function (s) { return s.trim(); }).filter(Boolean);
    const tail = lines.slice(-3).join(" ");
    const m = tail.match(/([A-Za-z0-9_./\\-]+\.(?:hpp|hxx|hh|h|cpp|cc|cxx|c|py|html?))(?=$|[\s`"'：:，,。）)])/i);
    if (!m) return "";
    const name = m[1].replace(/\\/g, "/").replace(/^\.\//, "");
    return name.length <= 80 ? name : "";
  }

  /** 上一次 extractCode 合并了多少个代码块（>1 表示发生了分段自动拼接） */
  let lastExtractMerged = 0;

  /** 单个围栏片段是否像网页（AI 可能从 <style>/<script> 中间把页面切成两段） */
  function looksLikeHtmlBlock(code) {
    const lower = String(code || "").toLowerCase();
    return looksLikeHtmlPage(code) ||
      /<(script|style|body|head|div|section|canvas|svg|main|header|footer|button|input)\b/.test(lower);
  }

  /**
   * 抠出被 C++ 外壳包住的 HTML。
   * AI 偶尔输出 `#include <iostream>` + `int main()` + `R"HTML(<html>...</html>)"`，
   * 直接取最内层 `<html>` ~ `</html>`，丢弃外层所有 C++ 垃圾；
   * 没有闭合时从文档开头截到末尾，交给完整性校验继续等待。
   */
  function unwrapHtmlFromCpp(code) {
    const s = String(code || "");
    const lower = s.toLowerCase();
    const docStart = lower.search(/<!doctype\s+html|<html\b|<body\b/);
    if (docStart < 0) return s;
    const close = lower.lastIndexOf("</html>");
    if (close > docStart) return s.slice(docStart, close + "</html>".length).trim();
    return s.slice(docStart).trim();
  }

  /** 抓取结果后处理：C++ 包装的 HTML 一律解包（节流日志，避免每轮刷屏） */
  let unwrapReportedAt = 0;
  /**
   * 修复「尖括号被网页渲染吞掉」的 #include。
   *
   * 真机 12-06 10:0x：DeepSeek 吐了约 300 行 C++ 文本计算器，DOM 里 `#include <iostream>`
   * 被当成 HTML 标签吃掉，只剩一行孤零零的 `#include` → 校验判「整份代码里没有任何
   * #include」→ 误判源头残缺 → 走复制兜底点网页「复制」→ 触发 WebView2 剪贴板权限弹窗
   * → 整轮卡死，平台一直显示「代码生成中」。
   *
   * 这里按代码里真实用到的符号把常见头文件补回来；判断不出来就补 <iostream>
   * （C++ 控制台程序的最小集），宁可多一行冗余 include（有 include guard，不会冲突），
   * 也不要把一份完整程序误判成残片再拖死整轮。
   */
  function repairSwallowedIncludes(code) {
    const src = String(code || "");
    if (!src) return src;
    // 只有出现「被吞的 include」（行尾就是 #include，后面什么都没有 / 只剩注释）才修
    const EATEN = /(^|\n)[ \t]*#[ \t]*include[ \t]*(?:\/\/[^\n]*)?(?=\n|$)/g;
    if (!EATEN.test(src)) return src;
    EATEN.lastIndex = 0;
    const lower = src.toLowerCase();
    const need = [];
    const add = function (sym, head) {
      if (lower.indexOf(sym) >= 0 && need.indexOf(head) < 0) need.push(head);
    };
    add("cout", "iostream"); add("cin", "iostream"); add("cerr", "iostream");
    add("std::string", "string"); add("string", "string");
    add("vector<", "vector"); add("map<", "map"); add("unordered_map", "unordered_map");
    add("set<", "set"); add("queue<", "queue"); add("stack<", "stack"); add("deque<", "deque");
    add("sqrt(", "cmath"); add("pow(", "cmath"); add("abs(", "cstdlib");
    add("setw(", "iomanip"); add("setprecision", "iomanip"); add("std::fixed", "iomanip");
    add("sort(", "algorithm"); add("ifstream", "fstream"); add("ofstream", "fstream");
    add("thread", "thread");
    if (!need.length) need.push("iostream");
    let n = 0;
    const fixed = src.replace(EATEN, function (line) {
      const head = need[n] || need[need.length - 1];
      n += 1;
      return line.replace(/#[ \t]*include[ \t]*(?:\/\/[^\n]*)?$/, "#include <" + head + ">");
    });
    status("include-repaired", "[RPA] 检测到 " + n + " 处尖括号被网页吞掉的 #include，已按用到的符号补回：" + need.slice(0, n).join(", "));
    return fixed;
  }

  function unwrapCppHtml(code) {
    const t = String(code || "");
    if (!isCppWrappingHtml(t)) return repairSwallowedIncludes(t);
    const inner = unwrapHtmlFromCpp(t);
    const now = Date.now();
    if (now - unwrapReportedAt > 2000) {
      unwrapReportedAt = now;
      status("html-unwrapped", "[RPA] 检测到 C++ 包装的 HTML，已自动解包为纯网页代码。");
    }
    return repairSwallowedIncludes(inner);
  }

  /** 当前提问之后新增的回复文本（避免把上一轮的旧代码块拼进来） */
  function freshReplyText(full) {
    const base = lastReplyText || "";
    if (base && full.length > base.length && full.indexOf(base) === 0) {
      return full.slice(base.length);
    }
    return full;
  }

  function fencedBlocks(text) {
    const out = [];
    // 必须闭合反引号才匹配：([\s\S]*?) 非贪婪 + 结尾的 ``` 强制出现
    const re = /```([^\n`]*)\n([\s\S]*?)```/g;
    let m;
    while ((m = re.exec(text)) !== null) {
      const before = text.slice(Math.max(0, m.index - 240), m.index);
      out.push({
        lang: String(m[1] || "").trim().toLowerCase(),
        code: String(m[2] || "").replace(/\u00a0/g, " ").trim(),
        hint: filenameHint(before),
      });
    }
    return out;
  }

  /** 文本里所有 ```cpp 开头的围栏，是否都有对应的闭合反引号 */
  function allFencesClosed(text) {
    let count = 0;
    const lines = String(text || "").split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const t = lines[i].trim();
      if (t.startsWith("```")) {
        count++;
      }
    }
    // 奇数个 = 有一个没闭合
    return count % 2 === 0;
  }

  /**
   * 多文件 C/C++ 重建：`utils.h` + `main.cpp` 必须按文件分开成围栏，再交给 Rust 落盘。
   * 旧逻辑把多块直接 join 成一段 → 头文件内容被塞进 main.cpp，`#include "utils.h"`
   * 直接 fatal error，还会被误判成「没输出代码块」反复重试。
   *
   * 只在有明确多文件信号时拆（文件名标注 / 围栏前标题 / h 标签 / 头文件特征），
   * 否则视为同一程序的分段，继续顺序拼接。
   */
  function rebuildMultiFiles(list) {
    const bodies = list.map(function (b) { return b.code; });
    const mainIdx = bodies.findIndex(function (c) { return /\bint\s+main\s*\(/.test(c); });
    if (mainIdx < 0) return "";
    // main 里 #include "xxx.h" 就是备用文件名的最可靠来源
    const includes = [];
    const re = /#include\s*"([^"]+)"/g;
    let m;
    while ((m = re.exec(bodies[mainIdx])) !== null) includes.push(m[1]);
    let inc = 0;
    const names = [];
    let headerCount = 0;
    for (let i = 0; i < list.length; i++) {
      const b = list[i];
      if (b.hint) { names.push(b.hint); continue; }
      if (hasFenceFilename(b.code)) { names.push(""); continue; }
      if (HEADER_LANG.test(b.lang) || (i !== mainIdx && looksLikeHeader(b.code))) {
        headerCount++;
        names.push(includes[inc++] || ("extra_" + (i + 1) + ".h"));
        continue;
      }
      names.push(i === mainIdx ? "main.cpp" : "");
    }
    if (headerCount < 1) return "";
    const parts = [];
    for (let i = 0; i < list.length; i++) {
      const b = list[i];
      const tag = b.lang || (HEADER_LANG.test(names[i] || "") ? "h" : "cpp");
      const head = names[i] && !hasFenceFilename(b.code) ? "// filename=" + names[i] + "\n" : "";
      parts.push("```" + tag + "\n" + head + b.code + "\n```");
    }
    return parts.join("\n\n");
  }

  /**
   * 自我纠错兜底：回复里完全没有围栏，但正文明显带代码特征
   * （#include / int main / def xxx，或 H5 任务的裸 HTML）→ 直接当代码强行落盘，
   * 绝不允许再报「没有输出代码块」把任务卡死。
   * ⚠️ 用户指令（阻断级 Bug）：H5 任务网页 AI 常不包 markdown 围栏、直接吐裸 HTML，
   * 只要提取到 <html>~</html>（或 <!doctype>/<body> 起始）就必须按代码返回交给后端缝合，
   * 不再傻等「标准代码块」——否则右侧已有完整 HTML 仍被判「没吐代码」反复重试。
   */
  function salvageRawCode(text) {
    const t = String(text || "");
    if (!t || !allFencesClosed(t)) return "";
    // HTML 分支：无围栏裸 HTML（H5 任务常见）→ 从第一个 HTML 特征提取到 </html> 或末尾
    if (looksLikeHtmlPage(t)) {
      const start = t.search(/<!doctype\s+html|<html\b|<body\b|<head\b/i);
      if (start >= 0) {
        // lastIndexOf 大小写不敏感：AI 可能输出 <!DOCTYPE>（大写）或 </HTML>（全大写）
        const lower = t.toLowerCase();
        const close = lower.lastIndexOf("</html>");
        const seg = close > start ? t.slice(start, close + "</html>".length) : t.slice(start);
        if (seg.trim().length >= 20) {
          status("raw-html-salvaged", "[RPA] 回复没有围栏，但检测到 HTML 特征，已按网页代码强行提取（交由后端缝合）");
          return seg.replace(/\n{3,}/g, "\n\n").trim();
        }
      }
    }
    const hasCode = /(^|\n)\s*#include\s*[<"]/.test(t) || /\bint\s+main\s*\(/.test(t) ||
      /(^|\n)\s*def\s+\w+\s*\(/.test(t);
    if (!hasCode) return "";
    const idx = t.search(/(^|\n)\s*(#include\s*[<"]|#pragma\s+once|int\s+main\s*\(|def\s+\w+\s*\(|class\s+\w+\s*[:(])/);
    if (idx < 0) return "";
    status("raw-code-salvaged", "[RPA] 回复没有围栏，但检测到代码特征，已按代码强行落盘");
    return t.slice(idx).replace(/\n{3,}/g, "\n\n").trim();
  }

  /** DOM 兜底里的多文件：同样是 utils.h + main.cpp，按头文件特征分开写 */
  function mergeDomFiles(list) {
    const mainIdx = list.findIndex(function (c) { return /\bint\s+main\s*\(/.test(c); });
    if (mainIdx < 0) return "";
    const includes = [];
    const re = /#include\s*"([^"]+)"/g;
    let m;
    while ((m = re.exec(list[mainIdx])) !== null) includes.push(m[1]);
    if (!includes.length) return "";
    let inc = 0;
    const parts = [];
    for (let i = 0; i < list.length; i++) {
      const c = list[i];
      if (i === mainIdx) { parts.push("// filename=main.cpp\n" + c); continue; }
      // 头文件特征，或 main 里正好还有未匹配的 #include "xxx.h"（按出现顺序分配）
      const asHeader = looksLikeHeader(c) || (inc < includes.length && !/\bint\s+main\s*\(/.test(c));
      if (!asHeader) continue;
      if (!looksLikeHeader(c) && list.length > includes.length + 1) continue;
      parts.push("// filename=" + (includes[inc++] || ("extra_" + (i + 1) + ".h")) + "\n" + c);
    }
    return parts.length >= 2 ? parts.join("\n\n") : "";
  }

  /**
   * 从容器 innerText 提取代码：
   * 1) Diff 补丁优先；
   * 2) HTML 页面：把当前轮次的**所有** html 片段按顺序拼接（防 AI 分段输出被丢掉）；
   * 3) 其次最后一个 ```cpp / ```python / 无语言 且看起来像代码的围栏块；
   * 4) 只有当**所有围栏都已闭合**时，才允许退回 DOM 兜底（pre > code）。
   *    如果还有围栏没闭合，说明 AI 还在流式输出，直接返回空让上层等下一轮静默。
   */
  /**
   * 网页 UI 噪音行：豆包/DeepSeek 的代码块容器里，时间戳、「已完成思考」、
   * 语言角标（cpp）、「消耗 2.66」、附件名（webtoexe-prompt-…txt）、
   * 以及我们自己塞进输入框的提示词尾巴，都会被 innerText 一起带出来。
   * 不剔干净 → 落盘成 src/main.cpp 时这些中文行直接变成语法错误
   * （error: invalid digit "9" in octal constant / extended character is not valid in an identifier）。
   */
  const CODE_NOISE_LINE = [
    /^\s*(今天|昨天|前天)\s*\d{1,2}:\d{2}\s*$/,
    /^\s*已.{0,4}思考\s*$/,
    /^\s*深度思考\s*$/,
    /^\s*消耗\s*\d+(\.\d+)?\s*$/,
    /^\s*复制\s*$/,
    // 真机 12-06 11:12：DOM 抓码把代码块表头也带进来了（"cpp / 复制 / 下载"）。
    // "cpp" 和 "复制" 原本就在噪声表里，"下载" 漏了 → 起始行落到"下载"上，
    // 校验判「C++ 开头不是代码起始行」→ 误走复制兜底 → 同一秒连开 3 次编译。
    /^\s*(下载|复制代码|下载代码|copy|download|copy code|copy as text)\s*$/i,
    /^\s*webtoexe-prompt-\d+\.txt\s*$/i,
    /^\s*txt\s*$/i,
    /^\s*(cpp|c\+\+|python|py|html|htm|js|ts|javascript|typescript|bash|sh|json|xml|css|sql|java|go|rs|rust)\s*$/i,
    /^\s*附件包含[^\n]*$/,
  ];
  /** 第一行「看起来确实是代码」的特征 */
  // 注意 `#include\s*(?:[<"]|$)`：网页把 `<iostream>` 当 HTML 标签吞掉后只剩一行 `#include`，
  // 这里必须仍认它是代码起始行，否则 stripCodeNoise 会把这行当噪声删掉，后面的修复就没原料了。
  const CODE_START_LINE = /^\s*(#include\s*(?:[<"]|$)|#define\s|#pragma\s|using\s+namespace|int\s+main\s*\(|typedef\s|static\s|const\s|class\s|struct\s|namespace\s|template\s*<|extern\s|import\s|from\s|def\s|async\s+def|public\s|private\s|<!doctype|<html|<head|<body|<script|<style|<div|@media|\/\/|\/\*|function\s|var\s|let\s|const\s+\w+\s*=|\};?$|\}|\/\/)/i;

  function isCodeNoiseLine(s) {
    const line = String(s || "");
    for (let i = 0; i < CODE_NOISE_LINE.length; i++) {
      if (CODE_NOISE_LINE[i].test(line)) return true;
    }
    return false;
  }

  /** 掐头去尾：去掉代码块上下的网页 UI 噪音，只留真正能编译的正文 */
  function stripCodeNoise(code) {
    const src = String(code == null ? "" : code);
    if (!src.trim()) return src;
    let lines = src.split(/\r?\n/);
    let start = 0;
    while (start < lines.length && (lines[start].trim() === "" || isCodeNoiseLine(lines[start]))) start++;
    if (start < lines.length && !CODE_START_LINE.test(lines[start])) {
      for (let i = start; i < lines.length; i++) {
        if (CODE_START_LINE.test(lines[i])) { start = i; break; }
      }
    }
    let end = lines.length - 1;
    while (end > start && (lines[end].trim() === "" || isCodeNoiseLine(lines[end]))) end--;
    while (end > start && /^\s*(附件|请按|请阅读|请修改|请重新输出)/.test(lines[end])) end--;
    while (end > start && (lines[end].trim() === "" || isCodeNoiseLine(lines[end]))) end--;
    if (start >= end) return src.trim();
    lines = lines.slice(start, end + 1);
    return lines.join("\n");
  }

  function extractCode(text) {
    return stripCodeNoise(extractCodeRaw(text));
  }

  function extractCodeRaw(text) {
    lastExtractMerged = 0;
    // 过滤掉提问前就已存在的历史代码块（页面会保留旧对话，绝不能当成本轮结果）；
    // 同时剔除「系统提示词」——输入框里的需求文本不能当成 AI 回复去编译。
    const blocks = fencedBlocks(text).filter(function (b) {
      return !isOldCodeText(b.code) && !isSystemPromptText(b.code);
    });
    if (blocks.length) {
      // Diff 补丁优先：增量修改时 AI 只输出 SEARCH/REPLACE，不能和全量代码混淆
      const diffs = blocks.filter(function (b) { return looksLikeDiff(b.code); });
      if (diffs.length) {
        return diffs.map(function (b) { return b.code; }).join("\n\n");
      }
      // 网页：AI 常因长度限制拆成 ```html + ```html 两段（甚至从 <style>/<script> 中间切开）
      // → 按出现顺序全部拼接，避免只取最后一块导致 CSS / JS 丢失。
      // 只有「最后一个块是网页」时才走 HTML 合并，避免把 C++ 回复里的网页示例误当成品。
      const last = blocks[blocks.length - 1];
      const lastIsHtml = /^(html|htm)$/.test(last.lang) || looksLikeHtmlBlock(last.code) ||
        isCppWrappingHtml(last.code);
      const htmlBlocks = blocks.filter(function (b) {
        return /^(html|htm)$/.test(b.lang) || looksLikeHtmlBlock(b.code) || isCppWrappingHtml(b.code);
      });
      if (lastIsHtml && htmlBlocks.length) {
        const parts = htmlBlocks.map(function (b) {
          return unwrapHtmlFromCpp(b.code);
        }).filter(function (c) {
          return c && c.trim();
        });
        if (parts.length > 1) lastExtractMerged = parts.length;
        return parts.join("\n");
      }
      const typed = blocks.filter(function (b) {
        return CODE_LANG.test(b.lang) && (looksLikeCode(b.code) || looksLikeHeader(b.code));
      });
      const any = blocks.filter(function (b) { return looksLikeCode(b.code) || looksLikeHeader(b.code); });
      const list = typed.length ? typed : any;
      if (list.length) {
        // 多文件（utils.h + main.cpp）优先按文件重建围栏，避免头文件被塞进 main.cpp
        if (list.length > 1) {
          const multi = rebuildMultiFiles(list);
          if (multi) {
            lastExtractMerged = list.length;
            return multi;
          }
        }
        // 多个代码块必须按顺序全部拼接：AI 常因输出长度上限把同一份程序拆成多段
        // （也可能按文件拆分）。只挑「最长/最完整」的一块会让右侧代码区与落盘文件
        // 只剩一段，用户看到网页明明输出了几段、平台却只抓到一段。
        if (list.length > 1) lastExtractMerged = list.length;
        return list.map(function (b) { return b.code; }).join("\n\n");
      }
    }
    // 围栏块没闭合就绝对不抓 DOM：AI 还在流式吐代码，半截 pre 绝对不能送进 Rust
    if (!allFencesClosed(text)) {
      return "";
    }
    const dom = latestCodeFromDom();
    if (dom) return dom;
    // 最后一层自我纠错：没有围栏但含 #include / int main / def → 照样按代码落盘
    return salvageRawCode(text);
  }

  // ---------- 输出监听：MutationObserver + 3 秒防抖 ----------
  //
  // 提取只允许发生在「安静定时器」触发时：
  //   MutationObserver / 低频轮询只负责发现文本变化 → 每次变化都重置 3000ms 定时器；
  //   整整 3 秒没有任何新字，才判定 AI 输出结束，此时才允许提取 innerText。

  function scheduleQuiet() {
    if (quietTimer) clearTimeout(quietTimer);
    quietTimer = setTimeout(function () {
      quietTimer = null;
      onQuiet();
    }, QUIET_MS);
  }

  function tick() {
    const now = Date.now();
    if (now - lastTickAt < TICK_MIN_MS) return;
    lastTickAt = now;
    // F1 被动兜底放在最前面：不受后面任何一个 return 影响，
    // 即使本轮进入看门狗/超时/漂移分支，也能把「用户已发出、平台未知」的需求捞回来。
    try { passivePoll(); } catch (e) { /* 兜底自身异常绝不能打断抓码主链 */ }
    if (reportSessionDrift()) return;

    // 【代码块稳定 = 输出结束】真机 12-06 10:0x：DeepSeek 开了深度思考后，回复容器里混着
    // 计时器/光标的微变化，3 秒静默与 15 秒无增长兜底全部失效（文本一直在变），
    // 但页面上的代码块其实早就吐完了 —— 平台就永远停在「代码生成中」。
    // 这里单独盯「本轮新增代码块的指纹」：连续 CODE_STABLE_MS 不变即判定写完、立刻抓取。
    if (lastPromptAt > 0 && capturedSeq < promptSeq && abortedSeq < promptSeq && !partsActive
      && now - codeSigCheckedAt >= 1000) {
      codeSigCheckedAt = now; // 指纹要读代码块原文，1 秒算一次足够（tick 本身 150ms 一次）
      const sig = codeStabilitySig();
      if (sig !== codeSig) {
        codeSig = sig;
        codeSigAt = now;
      } else if (sig && codeSigAt > 0 && now - codeSigAt >= CODE_STABLE_MS) {
        const stableFor = now - codeSigAt;
        // isGenerating 是全页扫描，代价较大：只在稳定窗口到点后才算一次
        const pageStillWriting = isGenerating();
        const fencesClosed = pageStillWriting ? allFencesClosed(replyText()) : true;
        // 页面仍显示生成中时，只有代码围栏全部闭合（不是半截）且已稳定更久才强制抓一次
        if (!pageStillWriting || (stableFor >= CODE_STABLE_FORCE_MS && fencesClosed)) {
          codeSigAt = now; // 本次已尝试：下一个稳定窗口再抓，避免每 tick 重复触发
          if (now - codeSigReportedAt >= 15000) {
            codeSigReportedAt = now;
            status(
              "code-stable",
              "[RPA] 代码块已 " + Math.round(stableFor / 1000) + " 秒无变化"
                + (pageStillWriting ? "（页面仍显示生成中，围栏已闭合）" : "")
                + "，判定网页输出结束，立即抓取…",
            );
          }
          if (quietTimer) { clearTimeout(quietTimer); quietTimer = null; }
          tryCapture(true);
          return;
        }
      }
    }

    // 【网页监工硬兜底 · V8.1.2】已经开始出字，但 15 秒没有任何新字符：
    // 先强制抓取一次；抓不到就立刻熔断并报错。绝不允许「结构未闭合」把流程无限期挂死。
    if (
      lastPromptAt > 0 &&
      lastGrowthAt > lastPromptAt &&
      capturedSeq < promptSeq &&
      abortedSeq < promptSeq &&
      now - lastGrowthAt >= WATCHDOG_STALL_MS
    ) {
      if (forceExtract("watchdog-stall")) {
        status(
          "watchdog-captured",
          "[RPA] 网页监工硬兜底：15 秒无新增，已强制抓取当前代码并回传"
        );
      } else {
        abortedSeq = promptSeq; // 先熔断，避免每轮 tick 重复触发
        if (quietTimer) { clearTimeout(quietTimer); quietTimer = null; }
        if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
        salvagePartial("watchdog-stall");
        status(
          "reply-stalled",
          "[ERROR] 网页监工硬兜底：15 秒没有任何新内容，且代码结构始终未闭合，已强制切断监听。请重试或切换站点。"
        );
      }
      return;
    }

    // 45 秒没有任何新内容的兜底：先暴力扫一次全页代码，抓到就直接回传；
    // 抓不到才报「无响应」。（只要页面有任何增长，这个计时会一直重置，绝不误判）
    if (
      lastPromptAt > 0 &&
      !replyErrorReported &&
      now - Math.max(lastGrowthAt, lastPromptAt) >= REPLY_TIMEOUT_MS
    ) {
      // 【限流复核】真机 11-19 01:00 教训：DeepSeek 额度墙横幅在长会话页尾，
      // 早先只扫 body 前 3000 字 → 漏检 → 平台把 5/5 段全部耗完才切站。
      // 超时这一刻再查一次页面：站点已经明说「别等了」就立刻换站，不要再回传纠正。
      const limitHit = siteLimitedReason();
      if (limitHit) {
        replyErrorReported = true;
        if (quietTimer) { clearTimeout(quietTimer); quietTimer = null; }
        if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
        status("engine-limited", "当前站点限流（命中「" + limitHit + "」），停止等待，立刻换站点");
        return;
      }
      replyErrorReported = true;
      if (!forceExtract("timeout")) {
        // 45s 兜底也抓不到完整代码：可能流式响应早已中断。若页面残留半截代码，
        // 抢救作断点续传锚点（partialReportedSeq 守卫保证只发一次），再报超时。
        salvagePartial("reply-timeout");
        status(
          "reply-timeout",
          "[ERROR] 45 秒内网页没有任何新内容，也未抓到完整代码；请检查网页登录状态或网络",
        );
      }
    }

    const watched = watchText();
    const grew = watched.length > lastWatchLen;
    const delta = watched.length - lastWatchLen;

    // 【防抖硬熔断】连续 5 秒累计新增 < 15 字 → 认定 AI 已写完代码、只剩零碎说明文字。
    // 此时不再无限重置 3 秒静默，而是直接强制提取一次当前完整代码块并回传；
    // 若代码围栏还没闭合（确实还在写代码），就继续等，绝不把半截代码送进编译器。
    if (
      lastPromptAt > 0 &&
      lastGrowthAt > lastPromptAt &&
      capturedSeq < promptSeq &&
      abortedSeq < promptSeq &&
      now - lastMeaningfulGrowthAt >= STALL_MS
    ) {
      lastMeaningfulGrowthAt = now; // 本窗口只尝试一次，抓到代码后 capturedSeq 会彻底拦住
      if (!tryEarlyCapture(now, true) && now - lastStallReportAt >= 10000) {
        lastStallReportAt = now;
        status(
          "stall-wait",
          "[RPA] 网页 5 秒内几乎没有新增内容，但代码块尚未闭合，继续等待…",
        );
      }
    }

    // 【流式中断检测】5s 停摆窗口已过、围栏仍不闭合且 20s 无有效增长 → 不是「慢流式」，
    // 而是流式响应真中断。抢救已生成部分代码作断点续传锚点（绝不编译半截代码）。
    // 只在「无增长」路径触发：一旦页面再次增长，lastMeaningfulGrowthAt 会被刷新，等待自然重置。
    if (
      lastPromptAt > 0 &&
      lastGrowthAt > lastPromptAt &&
      capturedSeq < promptSeq &&
      abortedSeq < promptSeq &&
      partialReportedSeq < promptSeq &&
      now - lastMeaningfulGrowthAt >= INTERRUPT_MS
    ) {
      salvagePartial("no-growth");
    }

    // 【生成结束信号】「停止生成」按钮消失 = 网页输出完毕，提前结束静默等待。
    // isGenerating 是全页扫描、开销较大，限流 2 秒一次；只在「已开始生成」后检测，
    // 避免尚未生成时按钮不存在被误判为「已结束」。
    if (
      lastPromptAt > 0 &&
      firstTokenSent &&
      capturedSeq < promptSeq &&
      abortedSeq < promptSeq &&
      !partsActive &&
      now - lastGenEndCheckAt >= 2000 &&
      now - lastGrowthAt >= 1000 &&
      !isGenerating()
    ) {
      lastGenEndCheckAt = now;
      status("gen-end", "[RPA] 检测到「停止生成」按钮消失，判定网页输出结束，提前提取…");
      tryCapture();
    }

    // 【限流熔断】回复区已经明确写出「额度已达上限 / 服务器繁忙 / 请稍后再试」时，
    // 绝不能再把它当成「正在生成」无限续命：立刻熔断并上报，由前端顺延到豆包/千问。
    if (
      lastPromptAt > 0 &&
      lastGrowthAt > lastPromptAt &&
      capturedSeq < promptSeq &&
      abortedSeq < promptSeq
    ) {
      const limitHit = detectLimitBlock(watched);
      if (limitHit) {
        abortedSeq = promptSeq;
        if (quietTimer) { clearTimeout(quietTimer); quietTimer = null; }
        if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
        status("engine-limited", "[RPA] 当前网站限流（命中「" + limitHit + "」），停止等待，转备用站点");
        return;
      }
    }

    if (watched === lastWatchText) return;

    lastWatchText = watched;
    lastWatchLen = watched.length;
    lastGrowthAt = now;
    emptyStreak = 0; // AI 还在写：之前的空抓不计入熔断
    // 累计新增统计：窗口内累计 ≥15 字才算「有效增长」，用来驱动上面的硬熔断
    if (now - growthAccumAt > STALL_MS) {
      growthAccum = 0;
      growthAccumAt = now;
    }
    if (grew) {
      growthAccum += delta;
      if (growthAccum >= STALL_MIN_CHARS) {
        growthAccum = 0;
        growthAccumAt = now;
        lastMeaningfulGrowthAt = now;
      }
    }
    if (partsActive && grew) partGrew = true;
    // 平台发出提示词后，回复文本第一次增长 = 首字到达，只打一次"生成中"提示，防刷屏
    if (grew && !firstTokenSent && lastPromptAt > 0) {
      firstTokenSent = true;
      status("first-token", "[RPA] 检测到网页正在生成，请稍后…");
    }
    // 后续每一次新内容（不管是什么元素）都通知平台「已发送，正在生成」，
    // 前端收到后立刻重置发送超时，绝不在网页明明在生成时切站。
    // 限流 1 秒一次，避免流式输出把日志刷屏。
    if (grew && lastPromptAt > 0 && now - lastGrowthReported > 1000) {
      lastGrowthReported = now;
      status("text-growth", "[RPA] 检测到网页新内容（+" + delta + " 字），保持托管并继续抓取…");
    }
    // 网页一边写代码一边写使用说明时，3 秒静默永远不会触发。
    // 只要本轮已经出现「完整且校验通过」的代码块，就立刻回传编译，不再死等静默。
    if (grew && lastPromptAt > 0) tryEarlyCapture(now, false);
    // 关键：任何一次文本变化都重置 3 秒防抖定时器
    scheduleQuiet();
  }

  /**
   * 静默到点：把本轮 AI 的完整回复文本回传给聊天模式（web-ai-reply）。
   * 与代码提取并行、互不干扰：即使这轮回复里没有代码块（纯聊天），
   * 前端也能把 AI 的正文渲染成气泡。内容不变时不重复发；文本继续增长后
   * 下一次静默会带上更新后的全文（前端按 seq 覆盖同一条气泡）。
   */
  function sendReply(full) {
    const fresh = String(freshReplyText(full) || "").trim();
    if (!fresh || fresh === lastReplyEmitted) return;
    lastReplyEmitted = fresh;
    // 防御性上限：极端长文不卡 IPC（正常回复远达不到这个量级）
    emit("web-ai-reply", { text: fresh.slice(0, 20000), ts: Date.now(), seq: promptSeq });
  }

  /** 3 秒静默到点：此时才允许提取代码 */
  function onQuiet() {
    if (!baselineDone) {
      baselineDone = true;
      snapshot();
      return;
    }
    // 静默期间文本居然又变了（极少数渲染延迟）：继续等下一轮静默
    const watched = watchText();
    if (watched !== lastWatchText) {
      lastWatchText = watched;
      lastWatchLen = watched.length;
      lastGrowthAt = Date.now();
      scheduleQuiet();
      return;
    }
    lastWatchLen = watched.length;

    // 本轮已熔断：不再提取，也不再重试
    if (abortedSeq >= promptSeq) return;

    // 分段发送：当前段输出完毕，继续发下一段
    if (partsActive) {
      pumpNextPart();
      return;
    }
    // 没有待抓取的提问，或本轮已回传过代码：静默不做任何事
    if (lastPromptAt === 0 || capturedSeq >= promptSeq) return;
    // 网页还没在这条提问之后输出过任何新字：AI 可能仍在思考，不能抓旧内容
    if (lastGrowthAt <= lastPromptAt) return;

    // 【V8.4.6 真机修正】发送后先出现的往往不是回答，而是**自己那条提问的气泡回显**：
    // 22:15:47 豆包刚把"附件包含本轮完整的报错信息与修复要求…"渲染成消息（+71 字），
    // 桥接立刻判"网页输出结束"，提取不到代码就连续 3 次报错中止，一场生成被掐死在开头。
    // 判据：短、且没有代码围栏 —— 那就是回声/开场客套，继续等真正的回答。
    const replyNow = String(watched || "");
    if (replyNow.length < 200 && !/```/.test(replyNow)) {
      return;
    }

    // 先把完整回复回传给聊天模式（纯聊天没有代码块也能看到 AI 说了什么）
    sendReply(watched);
    status("rpa-quiet", "[RPA] 网页输出结束，正在提取代码…");
    tryCapture(true);
  }

  /** 抓取内容预览：日志带上前 30 个字符，一眼就能看出是不是抓到了 AI 的解释/废话 */
  function headPreview(text) {
    const one = String(text || "").replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
    return one.length > PREVIEW_CHARS ? one.slice(0, PREVIEW_CHARS) + "…" : one;
  }

  /**
   * 生成中的提前抓取：网页还在流式输出（不断有 text-growth），但本轮代码块已经完整，
   * 此时立刻回传，避免「AI 写完代码再写一大段说明」导致静默永远不到、中栏一直空白。
   *
   * 安全约束：
   *  - 必须所有围栏都已闭合（正在写的半截代码绝不抓；AI 分段写第二段时也会被这层挡住）；
   *  - 必须校验通过，且非网页代码要达到最小规模，防止把一行示例当成品。
   *
   * force=true 由 5 秒「慢速增长」看门狗调用：跳过 1 秒限流，立即尝试一次。
   * 返回 true 表示本次已成功回传代码（调用方可用于抑制重复提示）。
   */
  function tryEarlyCapture(now, force) {
    if (!force && now - lastEarlyAt < 1000) return false;
    if (lastPromptAt === 0 || capturedSeq >= promptSeq || abortedSeq >= promptSeq) return false;
    if (partsActive) return false;
    lastEarlyAt = now;

    // 用整页文本提取：extractCode 内部会剔除提问前的历史旧代码块
    const full = replyText();
    if (!full || !full.trim()) return false;
    // 代码围栏还未闭合 = AI 仍在写代码块，继续等（绝不把半截代码送进编译器）
    if (!allFencesClosed(full)) return false;

    const code = unwrapCppHtml(extractCode(full));
    if (!code) return false;
    if (lastCode && code === lastCode) return false;
    if (looksLikeHtmlPage(code)) {
      if (code.length < 40) return false;
    } else {
      // 非网页：必须是成规模的脚本/程序，且带函数/类/入口特征
      if (code.length < 60) return false;
      if (!/(def\s|class\s|import\s|from\s|print\s*\(|int\s+main|#include|using\s+namespace|std::)/.test(code)) return false;
    }
    const check = validateCode(code);
    if (!check.ok) return false;
    // 网页监工 Agent：结构未完整（大屏缺 </script>/</body>、HTML 缺 </html>、C++ 缺 main()）
    // → 绝不提前捕获，重置 3 秒静默计时强制多等，等网页把代码写完整。
    const issue = completenessIssue(code);
    if (issue) {
      reportMonitorWait(issue);
      scheduleQuiet();
      return false;
    }
    if (!earlyReported) {
      earlyReported = true;
      status("early-capture", "[RPA] 已检测到闭合的完整代码块，立即回传编译（不再等待静默）。");
    }
    // 命中系统提示词过滤时会返回 false（已在 sendCode 内报错并丢弃）
    return sendCode(code, "early");
  }

  /** 静默结束后的提取 + 大括号配平校验；不完整就 3 秒后重试
   *  forceBrace=true（真实 3 秒静默触发）：用户指令——大括号未配平也强制提取当前代码，
   *  语法错交给下游「AI 报错自动修复」补括号，绝不在抓取阶段等括号配平（会永远卡死）。
   *  重试路径（scheduleRetry）不传 → 保持严格校验，只有真实静默才宣告输出结束。 */
  function tryCapture(forceBrace) {
    if (abortedSeq >= promptSeq) return; // 本轮已熔断，不再提取
    try {
      const full = replyText();
      // 限流优先判定：站点已经明说「额度用尽 / 请稍后再来」，再等下去只是烧时间和轮次
      const limitHit = detectLimitBlock(full);
      if (limitHit) {
        abortedSeq = promptSeq;
        if (quietTimer) { clearTimeout(quietTimer); quietTimer = null; }
        if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
        status("engine-limited", "[RPA] 当前网站限流（命中「" + limitHit + "」），停止等待，转备用站点");
        return;
      }
      // 人机验证：过不去就不可能有代码，立刻请用户接管，别继续空抓
      const captchaHit =
        detectCaptchaText(full) ||
        detectCaptchaText(document.body ? document.body.innerText : "");
      if (captchaHit) {
        if (captchaNotifiedSeq !== promptSeq) {
          captchaNotifiedSeq = promptSeq;
          status(
            "captcha-blocked",
            "[RPA] 检测到人机验证（命中「" + captchaHit + "」）：请在右侧网页手动完成验证，平台会继续等待",
          );
        }
        scheduleRetry();
        return;
      }
      if (!full.trim()) {
        // 回复区为空，但限流横幅可能挂在页面顶部：先扫全页，命中就直接转备用站点
        const bodyLimit = detectLimitBlock(document.body ? document.body.innerText : "");
        if (bodyLimit) {
          abortedSeq = promptSeq;
          if (quietTimer) { clearTimeout(quietTimer); quietTimer = null; }
          if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
          status("engine-limited", "[RPA] 当前网站限流（命中「" + bodyLimit + "」），停止等待，转备用站点");
          return;
        }
        // 刚发出去、AI 还没开始回答：空回复不是「空抓」，不能计入 3 次熔断。
        // 旧逻辑 3 个静默周期（约 6~9 秒）就报「连续 3 次未提取到代码」，把正常等待误杀。
        if (lastPromptAt && Date.now() - lastPromptAt < WAIT_REPLY_MS) {
          status("waiting-reply", "[RPA] 网页尚未产生回复，继续等待（不计数、不熔断）…");
          scheduleRetry();
          return;
        }
        reportEmpty(full, "回复区域为空");
        return;
      }

      // 只从「本轮提问之后新增的回复」里提取，避免把上一轮的旧代码块拼进来
      let code = unwrapCppHtml(extractCode(freshReplyText(full)));
      if (!code) {
        // 兜底（req 4）：容器 / 围栏都失效时，直接扫全页 <pre> 与 body 里的 ``` 代码块。
        // 已生成的代码不能因为找不到容器就白白浪费。
        code = unwrapCppHtml(scanPageCode());
        if (code) status("capture-fallback", "[RPA] 回复容器内未找到代码，已改用全页暴力扫描");
      }
      if (!code) {
        // 回复容器里没有代码：再扫一遍整页，捕捉页面级限流提示（顶部横幅 / toast）
        const bodyLimit = detectLimitBlock(document.body ? document.body.innerText : "");
        if (bodyLimit) {
          abortedSeq = promptSeq;
          if (quietTimer) { clearTimeout(quietTimer); quietTimer = null; }
          if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
          status("engine-limited", "[RPA] 当前网站限流（命中「" + bodyLimit + "」），停止等待，转备用站点");
          return;
        }
        reportEmpty(full, "未找到代码块");
        return;
      }
      // 还是提问前的旧快照：说明新回复还没写出代码，继续等
      if (lastCode && code === lastCode) {
        reportEmpty(full, "尚未检测到新代码");
        return;
      }

      const check = validateCode(code);
      if (!check.ok) {
        // AI 把 HTML 塞进 C++ 字符串：直接熔断本轮（幻觉重试没用），让用户重新发需求
        if (check.reason.includes("C++") && check.reason.includes("HTML")) {
          abortedSeq = promptSeq;
          if (quietTimer) { clearTimeout(quietTimer); quietTimer = null; }
          if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
          status(
            "cpp-wrapped-html",
            "[RPA] AI 把 HTML 网页代码塞进了 C++ 字符串（" + check.reason + "），已拒绝编译。请重新发送需求（平台会强制要求纯 HTML 输出）。",
          );
          return;
        }
        // 【用户指令·抓取不再卡截断】3 秒静默 = 网页输出已结束：无论大括号未配平 / HTML 未闭合 /
        // 结构不完整，都强制提取当前代码交给后端缝合（Draft & Refine）补全，
        // 绝不在抓取阶段死等标签闭合（会永远卡死）。语法错交由后端缝合 + 编译器/打回兜底。
        // 源头残缺（缺 #include / 首行残句）：缝合补不回来，改走复制兜底重取原文
        if (isSourceTruncatedReason(check.reason)) {
          status(
            "capture-truncated",
            "[RPA] 抓取源头残缺（" + check.reason + "）：改走「复制」兜底重取站点原文",
          );
          try {
            copyAllBlocks();
          } catch (e) {
            /* 复制兜底失败：下面 reportEmpty 会走重试/熔断 */
          }
          reportEmpty(full, "抓取残缺，已转复制兜底");
          return;
        }
        if (forceBrace) {
          status(
            "force-brace",
            "[RPA] 网页静默 3 秒但代码不完整（" + check.reason + "）：按指令强制提取，交由后端缝合补全。",
          );
          if (!sendCode(code, "force-brace")) return;
          return;
        }
        // 非强制路径：网页监工 Agent：结构未写完（截断 / 标签未闭合）→ 不熔断，强制多等一轮再抓，
        // 绝不把半截代码落盘。走 reportEmpty 的 3 次熔断器，避免无限重试。
        reportMonitorWait(check.reason);
        reportEmpty(full, "代码未完整，网页监工强制多等（" + check.reason + "）");
        return;
      }
      // 网页监工：结构完整性再校验（大屏 </script>/</body>、C++ main()）——不完整绝不落盘
      const issue = completenessIssue(code);
      if (issue) {
        // 源头残缺同样不交给缝合，先取站点原文
        if (isSourceTruncatedReason(issue)) {
          status(
            "capture-truncated",
            "[RPA] 抓取源头残缺（" + issue + "）：改走「复制」兜底重取站点原文",
          );
          try {
            copyAllBlocks();
          } catch (e) {
            /* ignore */
          }
          reportEmpty(full, "抓取残缺，已转复制兜底");
          return;
        }
        // 【用户指令·抓取不再卡截断】静默后结构仍不完整（缺 </html>/</script>/main()）：
        // 同样强制放行，交给后端缝合补全，绝不在抓取阶段死等。
        if (forceBrace) {
          status(
            "force-brace",
            "[RPA] 网页静默 3 秒但结构未完整（" + issue + "）：强制提取，交由后端缝合补全。",
          );
          if (!sendCode(code, "force-brace")) return;
          return;
        }
        reportMonitorWait(issue);
        reportEmpty(full, issue);
        return;
      }
      if (lastExtractMerged > 1) {
        status(
          "merge-fragments",
          "[RPA] 检测到分段代码块，已自动合并为完整文件。（共 " + lastExtractMerged + " 块）",
        );
      }
      if (!sendCode(code, "webview")) return; // 命中系统提示词过滤：已报错并丢弃
    } catch (e) {
      // 页面结构异常（Markdown 标签 / 编码问题）不能把监听线程打断
      status("capture-error", "提取代码异常：" + (e && e.message ? e.message : String(e)));
    }
  }

  /**
   * 没抓到代码：累加空抓次数，日志附带内容预览。
   * 连续 MAX_EMPTY_STREAK 次仍未抓到 → 熔断（发 capture-aborted），
   * 由前端切到 FAILED，彻底停止这一轮的抓取与重试，避免无限套娃。
   */
  /**
   * 站点限流 / 额度用尽识别（2026-11-18 用户真机）：
   * DeepSeek 页面明写「你好，请等会儿再来吧 / 服务器繁忙，使用额度已达上限，将于 2026年11月19日 01:00 恢复」，
   * 旧桥接仍按「未找到代码块」继续空等 45 秒并回传纠正指令——对着一个明确拒绝服务的站点死等。
   * 命中即上报 engine-limited，由前端按路由顺位切到备用站点（豆包 / 千问）。
   */
  var LIMIT_SIGNS = [
    "使用额度已达上限",
    "额度已达上限",
    "额度已用完",
    "额度已耗尽",
    "今日次数已用完",
    "对话次数已达上限",
    "免费额度已用完",
    "次数已用完",
    "服务器繁忙",
    "请等会儿再来",
    "请稍后再试",
    "请稍后重试",
    "请求过于频繁",
    "访问人数过多",
    "服务暂时不可用",
    "服务不可用",
    "rate limit",
    "quota exceeded",
    "too many requests",
    "temporarily unavailable",
  ];
  function detectLimitBlock(text) {
    var t = String(text || "").toLowerCase();
    if (!t) return "";
    for (var i = 0; i < LIMIT_SIGNS.length; i++) {
      if (t.indexOf(LIMIT_SIGNS[i].toLowerCase()) >= 0) return LIMIT_SIGNS[i];
    }
    return "";
  }

  /**
   * 人机验证（滑块 / 扫码 / 点选）识别：
   * 真机 17:45 切到千问后弹「亲，请拖动下方滑块完成验证」，旧桥接毫无察觉，
   * 继续每 20 秒强制空抓一次、日志刷屏，用户只能干等。
   * 命中即上报 captcha-blocked，由前端提示用户手动完成并暂停自动空抓。
   */
  var CAPTCHA_SIGNS = [
    "拖动下方滑块",
    "拖动滑块",
    "请拖动",
    "完成验证",
    "人机验证",
    "安全验证",
    "滑块验证",
    "点击反馈",
    "扫码验证",
    "captcha",
    "verify you are human",
  ];
  function detectCaptchaText(text) {
    var t = String(text || "").toLowerCase();
    if (!t) return "";
    for (var i = 0; i < CAPTCHA_SIGNS.length; i++) {
      if (t.indexOf(CAPTCHA_SIGNS[i].toLowerCase()) >= 0) return CAPTCHA_SIGNS[i];
    }
    return "";
  }
  /** 同一轮只提醒一次，避免静默定时器每 3 秒刷一条 */
  var captchaNotifiedSeq = -1;

  function reportEmpty(full, why) {
    // 抓到的是「平台自己发出去的那段协议气泡」——它也在消息流里，但绝不是 AI 回复。
    // 以前这种情况下会连计 3 次空轮并熔断中止（真机 12-06 06:14：预览全是
    // {"action":"create","goal":"写一个…，用户以为平台死了）。这里只等、不计数。
    const echoHead = String(platformDraftText || "").slice(0, 60);
    const fullStr = String(full || "");
    if (echoHead.length >= 24 && fullStr.indexOf(echoHead) >= 0 && fullStr.indexOf("```") < 0) {
      status("capture-echo", "[RPA] 当前只抓到平台自己的提问回显，继续等网页真正回答…");
      scheduleRetry();
      return;
    }
    // 对话/分析轮：网页给的是文字结论，没有代码块属于**预期结果**。
    // 旧逻辑在这里连报 3 次「未能提取到代码」并中止，把正常回答当故障
    // （真机 12-06 00:21：「帮我看看今天有哪些待办事项」被判代码任务 → 3 连报错 → 中止）。
    if (!turnExpectsCode) {
      const textPreview = headPreview(full) || "(空)";
      capturedSeq = promptSeq; // 本轮到此收尾，后续静默不再重复抓取
      if (quietTimer) { clearTimeout(quietTimer); quietTimer = null; }
      if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
      status(
        "text-answer",
        "[RPA] 本轮为对话/分析（协议 action≠create）：按文本结论收尾，不抓代码 · " + textPreview,
      );
      return;
    }
    emptyStreak += 1;
    const preview = headPreview(full) || "(空)";
    if (emptyStreak >= MAX_EMPTY_STREAK) {
      abortedSeq = promptSeq;
      if (quietTimer) { clearTimeout(quietTimer); quietTimer = null; }
      if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
      status(
        "capture-aborted",
        "[ERROR] 连续 " + MAX_EMPTY_STREAK + " 次未能从网页提取到代码（" + why + "），已中止。"
          + "当前抓取内容预览：“" + preview + "”",
      );
      return;
    }
    status(
      "capture-empty",
      "[RPA] " + why + "，继续等待网页输出…（" + emptyStreak + "/" + MAX_EMPTY_STREAK + "）"
        + " 当前抓取内容截断预览：“" + preview + "”",
    );
    scheduleRetry();
  }

  /** 静默结束后再等一个周期重新提取（仅用于「没抓到代码」的兜底，不会向网页发任何消息） */
  function scheduleRetry() {
    if (abortedSeq >= promptSeq) return; // 已熔断
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = setTimeout(function () {
      retryTimer = null;
      if (lastPromptAt === 0 || capturedSeq >= promptSeq) return;
      if (Date.now() - lastGrowthAt < QUIET_MS) return; // 文本还在变化，交给安静定时器
      tryCapture();
    }, QUIET_MS);
  }

  /**
   * 抓取前的物理防御：大括号必须配平，且必须真的出现过函数体。
   * 只数括号不够——流式输出可能只写到 `#include` + 变量声明就停了（0 个括号也会“配平”）。
   */
  /**
   * 检测 AI 的「C++ 包装 HTML」幻觉：
   * AI 有时会输出 #include <iostream> + R"HTML(<html>...</html>)" 这种 C++ 包装的 HTML，
   * 这对 WebToExeLhm 来说是致命错误——我们需要的是单文件 index.html，不是 C++ 程序。
   * 检测到后直接拒绝发送，不要无限重试（AI 幻觉重试没用）。
   */
  function isCppWrappingHtml(code) {
    // 必须同时满足：
    // 1) 看起来像 C++（有 #include / int main / std::）
    // 2) 包含 HTML 特征（<!DOCTYPE / <html / R"HTML( / <head>）
    if (!looksLikeCpp(code)) return false;
    const lower = String(code || "").toLowerCase();
    const hasCppShell =
      lower.includes("#include") ||
      lower.includes("int main") ||
      lower.includes("std::") ||
      lower.includes("using namespace");
    const hasHtmlContent =
      lower.includes("<!doctype html") ||
      lower.includes("<html") ||
      lower.includes("<!html>") ||
      lower.includes('r"html(') ||
      lower.includes("<head>") ||
      lower.includes("<meta charset");
    return hasCppShell && hasHtmlContent;
  }

  /** 这段代码看起来是不是一个完整网页（决定是否走 HTML 完整度体检） */
  function looksLikeHtmlPage(code) {
    const lower = String(code || "").toLowerCase();
    return lower.indexOf("<!doctype") >= 0 || lower.indexOf("<html") >= 0 || lower.indexOf("<body") >= 0;
  }

  /**
   * HTML 完整度判定：截断就返回原因，由上层「继续等待」而不是草率落盘。
   *
   * 只靠静默几秒是不可靠的 —— AI 输出中途卡顿时，静默计时会先到点，
   * 抓到的是半截页面：CSS 能渲染（看着 UI 正常），但末尾 <script> 没闭合，
   * 表现就是「按钮点了没反应」。所以必须按标签闭合情况判定。
   */
  function htmlIncompleteReason(code) {
    const lower = String(code || "").toLowerCase();
    const count = (needle) => lower.split(needle).length - 1;
    if (count("<script") > count("</script>")) return "HTML 被截断：<script> 未闭合";
    if (count("<style") > count("</style>")) return "HTML 被截断：<style> 未闭合";
    if (lower.indexOf("</html>") < 0) return "HTML 被截断：缺少 </html>";
    const t = lower.replace(/\s+$/, "");
    if (t && t.charAt(t.length - 1) !== ">") return "HTML 被截断：代码在标签中途结束";
    return "";
  }

  /**
   * 网页监工 Agent：完整性判定（接管 RPA 抓取，绝不提前截断）。
   *
   * 返回 null = 结构完整可回传；返回字符串 = 缺什么（此时绝不发给编译器，强制多等）。
   * - 大屏/看板：强制 <script> 存在且闭合 + </body> + </html>，防止「骨架页被当成成品」；
   * - 一般 HTML：必须 </html>（复用 htmlIncompleteReason，含 script/style 配平）；
   * - C++：必须出现 main() 函数（流式只写到 #include 就停的假完整不落盘）。
   */
  function completenessIssue(code) {
    const lower = String(code || "").toLowerCase();
    const isHtml = looksLikeHtmlPage(code);
    const isCpp = looksLikeCpp(code);
    if (currentBoardReq && isHtml) {
      const missing = [];
      if (lower.indexOf("<script") < 0) {
        missing.push("<script>");
      } else {
        const c = (n) => lower.split(n).length - 1;
        if (c("<script") > c("</script>")) missing.push("</script> 未闭合");
      }
      if (lower.indexOf("<body") < 0) missing.push("<body>");
      else if (lower.indexOf("</body>") < 0) missing.push("</body> 未闭合");
      if (lower.indexOf("</html>") < 0) missing.push("</html>");
      if (missing.length) return "大屏/看板代码未完整：" + missing.join("、");
    } else if (isHtml) {
      const bad = htmlIncompleteReason(code);
      if (bad) return bad;
    } else if (isCpp) {
      if (!/(\bmain\s*\(|int\s+main)/.test(code)) return "C++ 缺少 main() 函数（未写完整）";
      // 真机 11-20 00:42：豆包长代码块里抓回的 5.2 KB 代码首行是 `exp floor ceil round pi e\n";`、
      // 通篇没有 #include —— 判成「完整」直接送编译，语法预检必挂，白烧一轮编译又打回。
      // 整份程序（>800 字）必须能从顶部正常起头，否则就是抓到中段残片。
      if (String(code).length > 800) {
        // 开头的空行/注释不算「残片」：AI 常写 `// filename=src/main.cpp` 这类头部注释，
        // 旧逻辑只认 #include / int main 起始，把完整程序误判成中段残片。
        const head = stripLeadingComments(String(code).replace(/\u00a0/g, " ")).trimStart().slice(0, 120);
        if (!/^(#\s*include|#\s*pragma|#\s*define|#\s*ifndef|#\s*if|using\s+namespace|typedef|class\s|struct\s|template|extern\s|namespace\s|int\s+main|#include)/.test(head)) {
          return "C++ 开头不是代码起始行（抓到的是中段残片，缺 #include/声明头）";
        }
        if (!/(^|\n)\s*#\s*include\s*[<"]/.test(code)) {
          return "C++ 整份代码里没有任何 #include（抓取被截断或尖括号被吞）";
        }
      }
    }
    return null;
  }

  /**
   * 抓取「源头残缺」判定：缺 #include 头 / 首行是残句。
   * 这类残缺是抓取环节把代码弄坏了（截断、尖括号被 HTML 吞掉），**缝合救不回来**，
   * 强行送编译只会烧一轮编译 + 一次打回（真机 11-20 00:42 就是这样白跑两轮）。
   * 命中即改走「点网页复制按钮读站点原文」兜底重取。
   */
  function isSourceTruncatedReason(reason) {
    return /没有任何\s*#\s*include|开头不是代码起始行/.test(String(reason || ""));
  }

  /** 网页监工：打印「等待完整代码输出」日志，每轮只打一次，防止刷屏 */
  function reportMonitorWait(issue) {
    if (monitorWaitReported) return;
    monitorWaitReported = true;
    status(
      "web-monitor-wait",
      "🧐 网页监工接管：正在等待完整代码输出…（" + issue + "）",
    );
  }

  /**
   * 站点界面文字冒充产物（V8.4.7）：
   * 强制抓取是把「当前页面」整块文本抓下来，云盘页的「使用云盘 / 文件 / 搜索历史」
   * 这类菜单拼出来的"代码"结构是完整 HTML、长度也有 1–2 KB，很容易骗过闭合校验，
   * 但它没有任何可执行区块 —— 那是站点自己的界面，不是我要的产物。
   */
  function siteUiNoise(code) {
    const src = String(code || "");
    const lower = src.toLowerCase();
    if (/<script|<canvas|<button|<input|<select|<textarea|<form/.test(lower)) return "";
    const uiWords = ["使用云盘", "云盘", "新建对话", "搜索历史", "历史对话", "登录", "退出登录", "拖拽文件"];
    let hit = 0;
    for (let i = 0; i < uiWords.length; i++) {
      if (src.indexOf(uiWords[i]) >= 0) hit++;
    }
    if (hit >= 2) {
      return "抓到的是网页自身的界面文字（" + hit + " 个菜单词、零可执行区块），不是代码产物";
    }
    return "";
  }

  function validateCode(code) {
    if (!code || !code.trim()) return { ok: false, reason: "空代码" };
    // Diff 补丁：只校验 SEARCH/REPLACE 三段结构，内容交给 Rust 精确匹配
    if (looksLikeDiff(code)) {
      if (code.indexOf("=======") < 0) {
        return { ok: false, reason: "Diff 缺少 ======= 分隔符" };
      }
      return { ok: true, reason: "" };
    }
    // AI 把 HTML 塞进 C++ 字符串 → 直接拒绝
    if (isCppWrappingHtml(code)) {
      return { ok: false, reason: "AI 把 HTML 塞进了 C++ 字符串里（R\"HTML(...)\"）——请直接输出纯 HTML/CSS/JS，严禁用 C++ 包装" };
    }
    // HTML：必须闭合完整才允许落盘，否则继续等待网页写完
    if (looksLikeHtmlPage(code)) {
      const bad = htmlIncompleteReason(code);
      if (bad) return { ok: false, reason: bad };
      const noise = siteUiNoise(code);
      if (noise) return { ok: false, reason: noise };
      // 碎片下限（真机 11-19 04:39）：网页还在思考/没发出，强制抓取把页面上 1.0 KB 的
      // 残句当"完整 HTML"放进了编译链，结果先缝合后卡死、产物为零。
      // 交付级 HTML 页面不可能小成这样；1.5 KB 以下且没有任何可视结构的一律判碎片。
      const len = code.trim().length;
      if (len < 1500 && !/<(style|script|canvas|svg|table|video|img)\b/i.test(code)) {
        return {
          ok: false,
          reason: `HTML 仅 ${len} 字且无可视结构（无 style/script/canvas/表图），判为网页碎片不是产物`,
        };
      }
      return { ok: true, reason: "" };
    }
    // Python：不做大括号校验，只确认看起来像完整脚本（有 import/def/print/main）
    if (looksLikePython(code)) {
      return { ok: true, reason: "" };
    }
    if (!looksLikeCpp(code)) return { ok: false, reason: "未识别为 C++/Python/Diff" };
    if (code.indexOf("{") < 0 || code.indexOf("}") < 0) {
      return { ok: false, reason: "缺少函数体" };
    }
    // 同上（completenessIssue 的姊妹闸门）：整份 C++ 必须自带 #include 头，
    // 否则一定是抓取中段残片，宁可让上层继续等新内容 / 走复制兜底，也不送编译器。
    if (code.length > 800 && !/(^|\n)\s*#\s*include\s*[<"]/.test(code)) {
      return { ok: false, reason: "C++ 整份代码里没有任何 #include（抓取被截断或尖括号被吞）" };
    }
    // 大括号配平不再强校验：RPA 抓到半截 C++（{ 与 } 不配平）时拒绝会让平台
    // 反复「等待网页继续输出」而网页已静默 → 永久死等。改为放行落盘，由编译器
    // 报错触发 AI 修复，或由用户点「手动确认抓取完毕」兜底，绝不无限等待。
    return { ok: true, reason: "" };
  }

  /**
   * 清洗 AI 偶发混入的 HTTP 响应头 / 协议报文：
   * AI 有时会把 HTTP/1.1 状态行、Content-Type、Content-Length 等头部当代码输出，
   * 这些脏数据会写进 src/index.html 导致乱码或构建失败。
   *
   * 判定条件：开头 10 行里出现 HTTP/1.x 状态行，或 2+ 行标准 HTTP 头部 + 空行 + <tag
   * 命中则截掉头部与分隔空行，从第一个看起来像代码的行开始返回。
   */
  function stripHttpHeaders(text) {
    const t = String(text || "");
    // HTTP 头部行：Key: Value，Key 是 token 字符（无空格、无冒号）
    const HEADER_RE = /^[A-Za-z][A-Za-z0-9\-]*:\s*.+$/;
    const lines = t.split(/\r?\n/);
    let firstHttp = -1;
    let headerLines = 0;
    let hasStatusLine = false;
    for (let i = 0; i < Math.min(lines.length, 15); i++) {
      const raw = lines[i];
      const trimmed = raw.trim();
      if (!trimmed) {
        // 空行：头部段结束，检查后面是不是 HTML 标签
        if (headerLines >= 2 || hasStatusLine) {
          // 找下一个非空行，如果以 < 开头就确认是 HTTP 头污染
          for (let j = i + 1; j < lines.length; j++) {
            const t2 = lines[j].trim();
            if (!t2) continue;
            if (/^[<!?]/.test(t2) || /^[\w:]+\s*\(/.test(t2)) {
              // HTML 标签 或 C/Python 代码特征 → 命中！
              return lines.slice(j).join("\n");
            }
            break; // 非空但不像代码 → 放弃清洗
          }
        }
        break;
      }
      if (/^HTTP\/\d+\.\d+\s+\d{3}/i.test(trimmed)) {
        hasStatusLine = true;
        if (firstHttp < 0) firstHttp = i;
        continue;
      }
      if (HEADER_RE.test(trimmed)) {
        headerLines++;
        if (firstHttp < 0) firstHttp = i;
        continue;
      }
      // 不是头部也不是空行 → 结束扫描
      break;
    }
    return t;
  }

  /** 抓取元数据只描述结构，不再猜测技术栈或交付形态。 */
  function captureMetadata(code, blockCount, sourceMessage) {
    const text = String(code || "");
    let issue = "";
    try { issue = completenessIssue(text) || ""; } catch (e) { issue = ""; }
    if (!issue && looksLikeCpp(text)) {
      const open = unmatchedOpenBraces(text);
      if (open > 0) issue = "C++ 有 " + open + " 个大括号未闭合，代码可能仍在输出或已截断";
    }
    const language = looksLikeDiff(text) ? "diff"
      : looksLikeHtmlPage(text) ? "html"
      : looksLikePython(text) ? "python"
      : looksLikeCpp(text) ? "cpp"
      : "unknown";
    return {
      language: language,
      lineCount: text ? text.split(/\r?\n/).length : 0,
      blockCount: Math.max(1, Number(blockCount) || 1),
      truncated: !!issue,
      completenessIssue: issue,
      sessionKey: captureConversationKey || conversationKey(),
      sourceMessage: sourceMessage || "",
    };
  }

  /** 校验通过后回传代码并日志（内建 HTTP 头污染清洗） */
  function sendCode(rawCode, source) {
    const code = stripHttpHeaders(rawCode);
    // 最后一道防线：抓到的如果是输入框里的系统提示词，必须丢弃并报错，绝不能送去编译
    if (isSystemPromptText(code)) {
      status("capture-system-prompt", "[ERROR] 抓取到了系统提示词，已丢弃");
      return false;
    }
    if (code !== rawCode) {
      status(
        "http-heads-stripped",
        "[RPA] 检测到 HTTP 响应头污染，已自动剥离后再回传（剩余 " + code.length + " 字）",
      );
    }
    lastCode = code;
    capturedSeq = promptSeq;
    emptyStreak = 0;
    // 回传成功：重置「生成中/慢速增长」状态，保证下一轮提问从干净状态开始
    growthAccum = 0;
    growthAccumAt = Date.now();
    lastMeaningfulGrowthAt = Date.now();
    lastGrowthReported = 0;
    replyErrorReported = true; // 本轮已有结果，不再报「无响应」
    // 超大 payload 预警：Tauri 事件通道可承载数 MB，但过长代码会拖慢前端渲染
    if (code.length > 500000) {
      status("payload-large", "[WARN] 代码体积 " + Math.round(code.length / 1024) + " KB，回传与渲染可能较慢");
    }
    const candidates = collectPreCandidates(document);
    emit("web-ai-code", {
      code: code,
      bytes: code.length,
      source: source,
      afterPrompt: lastPromptAt > 0,
      seq: promptSeq,
      ts: Date.now(),
      capture: captureMetadata(code, candidates.length || 1, messageIdentity(observationRoot())),
      // 架构级重构：原始全量回复文本（含 markdown 标记与全部碎片）原样回传，
      // 前端不做任何截断校验，全部交给后端 refine_web_code 缝合。
      raw: lastReplyText,
    });
    // 网页吐完长代码后自己会停在代码块位置，底部输入框被顶出视口 —— 用户看到的就是
    // 「输入框消失了，没法接着对话」（真机 06:38 现场）。回传后把输入框拉回可视区：
    // 只滚容器、不抢焦点、不打断用户正在读的内容（输入框还有可见部分就不动）。
    try { setTimeout(ensureComposerVisible, 400); } catch (e) {}
    // 说真话：这里复核一次（early/webview 上游已校验，force-brace/forced 是"明知存疑也放行"）。
    // 过去无论校验结果如何一律打「代码校验通过」→ 真机复盘时属于说谎日志（11-19 发现）。
    let verdict = "";
    try {
      const check = validateCode(code);
      verdict = check.ok ? "校验通过" : "结构存疑：" + check.reason + "（交由后端缝合补全）";
    } catch (e) {
      verdict = "复核异常：" + (e && e.message ? e.message : String(e));
    }
    const tail = (source !== "forced" && verdict === "校验通过") ? "，开始编译。" : "。";
    const msg = source === "forced"
      ? "[RPA] 强制提取已回传（" + code.length + " 字）：" + verdict
      : "[RPA] 代码已回传（" + code.length + " 字）：" + verdict + tail;
    status("captured", msg);
    return true;
  }

  /**
   * 强制提取：直接全页扫描 <pre>/<pre><code>，从最底部往上找代码块。
   * 手动按钮走这里，是整套 RPA 的终极兜底（同样要过大括号校验）。
   */
  function scanPageCode() {
    // 全页扫描必须穿透 shadow DOM（豆包把聊天组件封装在 shadow root 里）；
    // collectPreCandidates 会剔除提问前就存在的历史代码块，只留本轮新生成的代码。
    const fromPres = bestCodeOf(collectPreCandidates(document));
    if (fromPres) return fromPres;
    // 整页文本兜底：先剔除输入框内容（系统提示词），再按围栏/关键字提取
    const body = stripComposerText(plainText(document.body || document.documentElement));
    const fenced = extractCode(body);
    if (fenced) return fenced;
    // HTML 兜底（H5 任务网页 AI 常吐裸 HTML 无围栏）：从 <!doctype>/<html>/<body>/<head 起始提取
    const htmlAt = body.search(/<!doctype\s+html|<html\b|<body\b|<head\b/i);
    if (htmlAt >= 0) {
      const seg = body.slice(htmlAt);
      const lower = seg.toLowerCase();
      const htmlEnd = lower.lastIndexOf("</html>");
      const found = (htmlEnd > 0 ? seg.slice(0, htmlEnd + "</html>".length) : seg).trim();
      if (found && !isOldCodeText(found) && !isSystemPromptText(found)) return found;
    }
    const at = body.lastIndexOf("#include");
    if (at >= 0) {
      const seg = body.slice(at);
      const end = seg.lastIndexOf("}");
      const found = end > 0 ? seg.slice(0, end + 1).trim() : "";
      // 历史旧代码 / 系统提示词同样不许兜底抓出来
      if (found && !isOldCodeText(found) && !isSystemPromptText(found)) return found;
    }
    return "";
  }

  // -------------------------------------------------------------------------
  // 复制按钮兜底：DOM 抓码失败时，点网页自己的「复制」，让平台读剪贴板拿原文
  // -------------------------------------------------------------------------

  /** 兜底范围：优先适配器回复容器；没有就用最后一个代码块的最近容器（避免翻出历史代码块） */
  function copyFallbackRoot() {
    const roots = bySelector(SITE && SITE.reply_selector);
    if (roots && roots.length) return roots[roots.length - 1];
    return codeAnchorRoot();
  }

  /** 在代码块及其上 3 层容器里找「复制」按钮（排除复制链接/分享） */
  function findCopyButton(pre) {
    const sel = "button,[role='button'],[class*='copy'],[class*='Copy'],[aria-label*='复制'],[title*='复制'],[aria-label*='copy'],[title*='copy']";
    let node = pre;
    for (let depth = 0; depth < 4 && node; depth++) {
      let list = [];
      try { list = Array.from(node.querySelectorAll(sel)); } catch (e) { list = []; }
      for (let i = 0; i < list.length; i++) {
        const el = list[i];
        const cls = el.className && el.className.baseVal !== undefined ? el.className.baseVal : (el.className || "");
        const meta = (el.getAttribute("aria-label") || "") + " " + (el.getAttribute("title") || "") + " " + cls + " " + (el.textContent || "");
        if (!/copy|复制/i.test(meta)) continue;
        if (/link|share|链接|分享/i.test(meta)) continue;
        const r = cssRectOf(el, 8, 8);
        if (r && r.w <= 100 && r.h <= 100) return el;
      }
      node = node.parentElement;
    }
    return null;
  }

  /**
   * 依次收集本轮回复里各代码块的 DOM 原文，每块回传一条 copy-block 事件，
   * 平台按顺序拼装后再进编译。
   *
   * 【真机 12-06 10:1x】旧实现会点击网页自己的「复制」按钮、让平台读系统剪贴板取"更干净"的原文。
   * 但 WebView2 会因此弹出「chat.deepseek.com 想要 查看复制到剪贴板的文本和图像」权限框，
   * 整个页面被挡住、后续抓码全停 —— 一次兜底反而把交付主线按死。
   * 现改为**纯 DOM 取码**：不点网页按钮、不碰网页剪贴板权限（平台侧自己读 DOM 文本）。
   * 尖括号被吞等 DOM 层面损坏，由 repairSwallowedIncludes 在主链路修复。
   */
  function copyAllBlocks() {
    if (reportSessionDrift()) return;
    // 【一轮只兜一次】真机 12-06 11:12：主链路判"残缺"→兜底、静默再判→兜底、代码块稳定再判→兜底，
    // 同一秒连发 3 次 copy-block，平台连开 3 次编译（第 3 次还会终止"旧构建"，把刚起的
    // g++ 一起打死，表现为退出码 5 + 零输出）。这里一旦派出过兜底就收手：
    // 后续交给平台的拼装→编译链路，不再重复取码。
    if (promptSeq > 0 && copyDispatchedSeq >= promptSeq) {
      bridgeLog("[RPA] 本轮已派发过 DOM 拼装兜底，跳过重复取码（防连开多次编译）");
      return;
    }
    const root = copyFallbackRoot();
    if (!root) {
      emit("web-ai-status", {
        stage: "copy-fallback-failed", message: "页面没有可复制的代码块",
        ts: Date.now(), seq: promptSeq,
      });
      return;
    }
    const pres = selectAllWithin(root, "pre").filter(visible);
    const blocks = [];
    for (let i = 0; i < pres.length; i++) {
      // 代码块表头（语言标签 / 复制 / 下载）会被 innerText 一起带进来：先剔噪声行，
      // 否则下游按「开头不是代码起始行」判残缺（真机 12-06 11:12）。
      const code = stripCodeNoise(codeOfBox(pres[i]) || pres[i].innerText || "");
      if (!code || (!looksLikeCode(code) && !looksLikeHeader(code))) continue;
      // 与 DOM 主扫描同口径：历史代码、输入框和系统提示词不得混入本轮复制兜底。
      if (isOldCodeText(code) || insideComposer(pres[i]) || isSystemPromptText(code)) continue;
      blocks.push(code);
    }
    if (!blocks.length) {
      emit("web-ai-status", {
        stage: "copy-fallback-failed", message: "回复里没有识别到代码块",
        ts: Date.now(), seq: promptSeq,
      });
      return;
    }
    const total = blocks.length;
    copyDispatchedSeq = promptSeq;
    // 兜底已接手本轮取码：主链路（静默/提前/稳定看门狗）收手，避免重复抓取与多轮编译。
    capturedSeq = promptSeq;
    if (quietTimer) { clearTimeout(quietTimer); quietTimer = null; }
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    // 先报「已开始」，平台据此把兜底状态置忙（桥接自己发起的兜底不能被平台当成野生事件丢掉）
    emit("web-ai-status", {
      stage: "copy-fallback-start",
      message: "开始按 DOM 拼装 " + total + " 个代码块（不触碰网页剪贴板权限）",
      ts: Date.now(), seq: promptSeq, total: total,
    });
    blocks.forEach(function (b, index) {
      setTimeout(function () {
        emit("web-ai-status", {
          stage: "copy-block",
          message: "已取 DOM 代码（" + (index + 1) + "/" + total + "）",
          ts: Date.now(),
          seq: promptSeq,
          index: index,
          total: total,
          hasBtn: false, // 明确告诉平台：没有点网页复制按钮，直接使用 code
          code: b,
          capture: captureMetadata(b, total, messageIdentity(root)),
        });
      }, index * 30);
    });
  }

  function forceExtract(reason, skipValidate) {
    try {
      if (reportSessionDrift()) return false;
      baselineDone = true;
      // 空抓先判「这轮能不能产出」：限流 / 人机验证命中就直接上报，别再空转。
      // 真机 18:00 DeepSeek 额度用尽时，消息根本发不出去，页面也没有新回复，
      // 旧逻辑只看「自上次提问后有无新内容」，于是每次都判「旧内容」而放过限流。
      const pageText = document.body ? document.body.innerText : "";
      const limitHit = detectLimitBlock(pageText);
      if (limitHit) {
        abortedSeq = promptSeq;
        if (quietTimer) { clearTimeout(quietTimer); quietTimer = null; }
        if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
        status("engine-limited", "[RPA] 当前网站限流（命中「" + limitHit + "」），停止等待，转备用站点");
        return false;
      }
      const capEarly = detectCaptchaText(pageText);
      if (capEarly) {
        if (captchaNotifiedSeq !== promptSeq) {
          captchaNotifiedSeq = promptSeq;
          status(
            "captcha-blocked",
            "[RPA] 检测到人机验证（命中「" + capEarly + "」）：请在右侧网页手动完成验证，平台会继续等待",
          );
        }
        return false;
      }
      // 时效性守卫：本轮提问之后页面必须确实有新内容，否则宁可不编译，
      // 也不能把上一轮的旧代码当成本次生成结果（那会直接运行旧产物）。
      if (lastPromptAt > 0 && lastGrowthAt <= lastPromptAt) {
        status("force-empty", "页面自上次提问后没有新内容，已拒绝把旧代码当成本轮结果");
        return false;
      }
      const code = unwrapCppHtml(scanPageCode());
      if (!code) {
        // 空抓前先看是否卡在验证：验证没过，再抓一百次也不会有代码
        const cap = detectCaptchaText(document.body ? document.body.innerText : "");
        if (cap) {
          if (captchaNotifiedSeq !== promptSeq) {
            captchaNotifiedSeq = promptSeq;
            status(
              "captcha-blocked",
              "[RPA] 检测到人机验证（命中「" + cap + "」）：请在右侧网页手动完成验证，平台会继续等待",
            );
          }
          return false;
        }
        // force-empty 与普通 capture-empty 分开上报：前端据「连续空抓」收场/切站，
        // 但普通静默重试的空抓不计入（那是正常的等生成过程）
        status("force-empty", "强制提取未找到代码块（" + (reason || "手动") + "）");
        return false;
      }
      // 与上一轮已回传代码完全相同 → 判定为旧代码，不重复编译
      if (lastCode && code === lastCode) {
        status("capture-empty", "全页扫描到的代码与上一轮相同，已忽略旧代码");
        return false;
      }
      // 手动确认抓取完毕（skipValidate=true）：用户明确表示「网页已输出完毕」，
      // 即使大括号未配平 / HTML 未闭合 / C++ 缺 main 也照常落盘，让编译器报错或用户手动处理，
      // 绝不再因校验卡死。自动路径（skipValidate 为空）仍走原有校验。
      if (!skipValidate) {
        const check = validateCode(code);
        if (!check.ok) {
          status(
            "code-incomplete",
            "[RPA] 代码可能不完整，请重试或要求 AI 简短输出（" + check.reason + "）",
          );
          return false;
        }
        const issue = completenessIssue(code);
        if (issue) {
          status(
            "code-incomplete",
            "[RPA] 代码结构未完整，继续等待网页写全（" + issue + "）",
          );
          return false;
        }
      } else {
        status(
          "manual-confirm",
          "[RPA] 已手动确认抓取完毕：跳过完整性校验，直接回传当前代码（" + code.length + " 字）",
        );
      }
      if (!sendCode(code, "forced")) return false; // 命中系统提示词过滤：已报错并丢弃
      return true;
    } catch (e) {
      status("capture-error", "强制提取异常：" + (e && e.message ? e.message : String(e)));
      return false;
    }
  }

  // ---------- 流式中断：断点续传与已生成代码兜底 ----------
  //
  // 从「未闭合围栏」里抠出 AI 已生成到一半的部分代码（断点续传的锚点）。
  // 从文本末尾往上找最后一个 ``` 行：它是未闭合的开栏行，其下方就是半截代码。
  function openFenceContent(text) {
    const lines = String(text || "").split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      const m = lines[i].match(/^\s*```([^\n`]*)\s*$/);
      if (m) {
        const lang = (m[1] || "").trim().toLowerCase();
        const code = lines
          .slice(i + 1)
          .join("\n")
          .replace(/\u00a0/g, " ")
          .trim();
        return { code: code, lang: lang };
      }
    }
    return null;
  }

  /** 未闭合的左大括号数量（忽略字符串/注释，与 bracesBalanced 同口径） */
  function unmatchedOpenBraces(s) {
    let depth = 0;
    let quote = null;
    let lineComment = false;
    let blockComment = false;
    let escape = false;
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      const n = s[i + 1];
      if (lineComment) { if (c === "\n") lineComment = false; continue; }
      if (blockComment) { if (c === "*" && n === "/") { blockComment = false; i++; } continue; }
      if (quote) {
        if (escape) { escape = false; continue; }
        if (c === "\\") { escape = true; continue; }
        if (c === quote) quote = null;
        continue;
      }
      if (c === "/" && n === "/") { lineComment = true; i++; continue; }
      if (c === "/" && n === "*") { blockComment = true; i++; continue; }
      if (c === '"' || c === "'") { quote = c; continue; }
      if (c === "{") depth++;
      else if (c === "}") depth--;
    }
    return depth > 0 ? depth : 0;
  }

  /** 把半截代码修到「可被 AI 续写」的干净状态：闭合围栏 / 补齐 HTML 标签 / 配平大括号 */
  function repairPartial(code, lang) {
    let out = String(code || "").replace(/\u00a0/g, " ").trim();
    if (!out) return "";
    let lower = out.toLowerCase();
    const count = (needle) => lower.split(needle).length - 1;
    // HTML：补齐未闭合的 <script>/<style>/<body>/<html>
    if (/^(html|htm)$/.test(lang) || looksLikeHtmlPage(out)) {
      while (count("<script") > count("</script>")) { out += "\n</script>"; lower = out.toLowerCase(); }
      while (count("<style") > count("</style>")) { out += "\n</style>"; lower = out.toLowerCase(); }
      if (lower.indexOf("</html>") < 0) {
        if (lower.indexOf("</body>") < 0) out += "\n</body>";
        out += "\n</html>";
      }
      if (lower.indexOf("<html") < 0) out = "<!DOCTYPE html>\n<html>\n" + out;
      return out.trim();
    }
    // C++ / Python：大括号配平（最多补 60 个，防 AI 写出一屏 { 的极端情况）
    const missing = unmatchedOpenBraces(out);
    if (missing > 0) out += "\n" + new Array(Math.min(missing, 60) + 1).join("}");
    return out.trim();
  }

  /**
   * 流式中断抢救：长时间无增长 + 结构仍不完整 → 判定为「真中断」而非「慢流式」，
   * 把已生成的部分代码抢救出来，emit web-ai-partial 供前端作断点续传锚点。
   * 注意：绝不在这里 sendCode 编译——半截代码不是完整程序，编译必然失败；
   * 它的价值是「保留已生成内容 + 让下一次生成从断点续写」。
   */
  function salvagePartial(reason) {
    if (partialReportedSeq >= promptSeq) return false; // 同一轮只抢救一次
    if (lastPromptAt === 0 || capturedSeq >= promptSeq || abortedSeq >= promptSeq) return false;
    const full = replyText();
    if (!full || !full.trim()) return false;
    const fresh = freshReplyText(full);
    if (!fresh.trim()) return false;

    // 结构判定：围栏未闭合 / HTML 截断 / 大括号未配平，任一命中即视为中断残留
    let partial = "";
    let lang = "";
    const openFence = openFenceContent(fresh);
    if (openFence) {
      partial = openFence.code;
      lang = openFence.lang;
    } else {
      const code = unwrapCppHtml(extractCode(fresh));
      if (!code) return false;
      const badHtml = looksLikeHtmlPage(code) ? htmlIncompleteReason(code) : "";
      const badBrace = looksLikeCpp(code) || looksLikePython(code) ? unmatchedOpenBraces(code) : 0;
      if (!badHtml && badBrace === 0) return false; // 结构其实完整，不是中断，交给正常抓码
      partial = code;
      lang = looksLikeHtmlPage(code) ? "html" : looksLikePython(code) ? "python" : "cpp";
    }
    partial = repairPartial(partial, lang);
    if (!partial || partial.length < 30) return false; // 抢救到的太少，没有续写价值

    partialReportedSeq = promptSeq;
    partialReportedAt = Date.now();
    status(
      "partial-salvaged",
      "[RPA] 检测到流式输出中断（" + (reason || "no-growth") + "），已保存已生成的部分代码（"
        + partial.length + " 字）作为断点续传锚点",
    );
    emit("web-ai-partial", {
      code: partial,
      bytes: partial.length,
      seq: promptSeq,
      lang: lang,
      reason: reason || "interrupted",
      ts: Date.now(),
    });
    return true;
  }

  // MutationObserver 只盯回复容器本身（不监听它的父/兄弟节点），
  // 避免光标闪烁、工具栏状态等无关变化不断刷新 lastGrowthAt。
  let mo = null;
  let observedRoot = null;

  function observationRoot() {
    const roots = replyRoots();
    const last = roots.length ? roots[roots.length - 1] : null;
    if (!last || last === document) return document.body || document.documentElement;
    return last;
  }

  function bindObserver() {
    const target = observationRoot();
    if (!target || target === observedRoot) return;
    if (mo) mo.disconnect();
    mo = new MutationObserver(function () { tick(); });
    mo.observe(target, { subtree: true, childList: true, characterData: true });
    observedRoot = target;
    onCleanup(function () { if (mo) { mo.disconnect(); mo = null; } });
  }

  function bootObserver() {
    if (!document.documentElement) { setTimeout(bootObserver, 200); return; }
    bindObserver();
    // 回复容器被替换（新消息/站点改版）后 1 秒内重新绑定
    var _bindTimer = setInterval(bindObserver, 1000);
    onCleanup(function () { clearInterval(_bindTimer); });
    // MutationObserver 覆盖不到的滚动加载/重排，用低频轮询兜底
    if (!tickTimer) tickTimer = setInterval(tick, 500);
    onCleanup(function () { if (tickTimer) { clearInterval(tickTimer); tickTimer = null; } });
  }

  // ---------- 发送提示词（Rust eval 调用） ----------

  function area(el) {
    const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
    return r ? r.width * r.height : 0;
  }

  function valueOf(el) {
    if (!el) return "";
    return el.tagName === "TEXTAREA" ? el.value : (el.innerText || el.textContent || "");
  }

  function describeEl(el) {
    if (!el) return "-";
    const label = el.getAttribute("aria-label") || el.getAttribute("placeholder") || el.getAttribute("title") || "";
    const cls = String(el.getAttribute("class") || "").split(/\s+/).filter(Boolean).slice(0, 2).join(".");
    const r = el.getBoundingClientRect ? el.getBoundingClientRect() : { width: 0, height: 0 };
    return el.tagName.toLowerCase() +
      (label ? "[" + String(label).slice(0, 20) + "]" : "") +
      (cls ? "." + cls : "") +
      " " + Math.round(r.width) + "x" + Math.round(r.height);
  }

  /** 输入框的 aria-label/placeholder 通常包含「发送/消息/输入」等文案，优先按文案匹配 */
  const INPUT_HINT = /(发送|消息|输入|提问|message|prompt|ask|chat|deepseek|kimi|通义|千问|有什么我能帮你|给我发送)/i;

  /** 汇总元素的描述性文案（含 data-placeholder：千问新版输入框没有 placeholder 属性） */
  function attrText(el) {
    return (el.getAttribute("aria-label") || "") + " " +
      (el.getAttribute("placeholder") || "") + " " +
      (el.getAttribute("data-placeholder") || "") + " " +
      (el.getAttribute("id") || "") + " " +
      (el.getAttribute("class") || "");
  }

  /**
   * 从候选里挑「真正的聊天输入框」：
   * 屏幕下半部分优先 → 命中「输入/提问」提示文案 → 高度更高 → 更靠下。
   * 页面里常有侧栏搜索框、隐藏的富文本容器，只取第一个会填进看不见的框
   * （表现为「日志说已发送，网页输入框却是空的」）。
   */
  function pickComposer(list) {
    const vh = window.innerHeight || document.documentElement.clientHeight || 0;
    const lower = function (el) {
      const r = el.getBoundingClientRect();
      return r.top >= vh * 0.45 ? 1 : 0; // 位于屏幕下半部分
    };
    return list.slice().sort(function (a, b) {
      const ra = a.getBoundingClientRect();
      const rb = b.getBoundingClientRect();
      const la = lower(a);
      const lb = lower(b);
      if (la !== lb) return lb - la;
      const ha = INPUT_HINT.test(attrText(a)) ? 1 : 0;
      const hb = INPUT_HINT.test(attrText(b)) ? 1 : 0;
      if (ha !== hb) return hb - ha;
      if (Math.abs(rb.height - ra.height) > 8) return rb.height - ra.height;
      return rb.top - ra.top;
    })[0] || null;
  }

  /**
   * 全量收集 textarea / 可编辑富文本；嵌套的可编辑容器只保留最内层——
   * 外层通常只是包装，往里塞文本编辑器并不会认。
   */
  function inputCandidates() {
    const raw = selectAll(
      "textarea, [contenteditable='true'], [contenteditable='plaintext-only'], [contenteditable='']",
    ).filter(function (el) {
      if (!visible(el)) return false;
      if (el.getAttribute("aria-hidden") === "true") return false;
      if (el.tagName === "TEXTAREA" && (el.disabled || el.readOnly)) return false;
      return isComposer(el);
    });
    return raw.filter(function (el) {
      return !raw.some(function (other) {
        return other !== el && el.contains(other);
      });
    });
  }

  /**
   * 当前是不是「非聊天页」（云盘 / 文件 / 设置这类页面）。
   * 真机教训（V8.4.1）：豆包内嵌页停在 /drive-iframe/drive/home/ 时，
   * 那里的云盘搜索框长得像输入框，被当成 composer 注入后需求根本发不出去，
   * 平台却以为"已发送"，接着把纠错指令一段段塞进云盘搜索框。
   * 所以这里先做页面守卫：非聊天页的输入框一律不认。
   */
  function isOffChatPage() {
    try {
      const href = String(location.href || "");
      const host = String(location.hostname || "").toLowerCase();
      if (/doubao\.com$/i.test(host) && /(?:\/drive-iframe\/|\/drive\/)/i.test(href)) return true;
      // 其它站点同理：命中明确的云盘/文件路径就不认输入框
      if (/(?:\/drive-iframe\/|\/drive\/|\/file\/)/i.test(href) && !/\/chat|\/c\/|#\/chat/i.test(href)) return true;
      return false;
    } catch (e) {
      return false;
    }
  }

  /**
   * 把输入框拉回可视区（抓码回传后调用）。
   *
   * 真机 06:38：网页输出 18KB 代码后页面停在代码块位置，底部输入框被顶出视口，
   * 用户看到的就是「中栏变成代码视图、输入框没了」，没法继续对话。
   * 这里只做两件事：沿祖先链把可滚容器滚到底，再兜底滚 window；不聚焦、不点击。
   * 输入框只要还有一部分可见就不动，避免用户正在翻历史时被强行拽走。
   */
  function ensureComposerVisible() {
    try {
      const input = findInput();
      if (!input) return;
      const r = input.getBoundingClientRect();
      const vh = window.innerHeight || document.documentElement.clientHeight || 0;
      if (!vh) return;
      // 还有可见部分（顶部留 16px 余量、底部留 16px）→ 用户看得到，不动
      if (r.top < vh - 16 && r.bottom > 16) return;
      let el = input;
      for (let i = 0; i < 6 && el; i++) {
        el = el.parentElement;
        if (!el) break;
        if (el.scrollHeight > el.clientHeight + 40) {
          el.scrollTop = el.scrollHeight;
        }
      }
      try { input.scrollIntoView({ block: "end", behavior: "smooth" }); } catch (e) {}
      try { window.scrollTo(0, (document.body && document.body.scrollHeight) || 0); } catch (e) {}
      bridgeLog("[RPA] 输入框被代码块顶出视口，已滚回可视区");
    } catch (e) {}
  }

  function findInput() {
    // 页面守卫必须在最前面：宁可报"等待输入框"，也不能把需求塞进云盘搜索框
    if (isOffChatPage()) {
      try { maybeReturnToChat(); } catch (e) {}
      return null;
    }
    // 1) 站点配置的选择器：可能同时命中搜索框/隐藏富文本，仍需按「下半屏 + 高度」挑主输入框
    const configured = selectAll(SITE && SITE.input_selector ? SITE.input_selector : "")
      .filter(visible)
      .filter(isComposer);
    if (configured.length) {
      const picked = pickComposer(configured);
      if (picked) return picked;
    }
    // 2) 通用兜底：全量收集 textarea / contenteditable，再按同一规则挑选（适配网页改版）
    return pickComposer(inputCandidates());
  }

  /**
   * 输入框探测诊断（BUG-2，2026-11-17）：
   * 现象是首屏 4 秒后 `findInput()` 永远返回 null，每 8 秒刷「等待输入框出现」，
   * 用户需求被网页当普通聊天吃掉。release 版没有 devtools，只能把 DOM 事实打进日志。
   * 采样策略：冷启动前 6 条全打，之后每分钟最多 1 条，避免日志被刷爆。
   */
  let _probeCount = 0;
  let _probeLastAt = 0;
  function probeComposer() {
    _probeCount += 1;
    const nowTs = Date.now();
    if (_probeCount > 6 && nowTs - _probeLastAt < 60000) return;
    _probeLastAt = nowTs;
    try {
      const sel = (typeof SITE !== "undefined" && SITE && SITE.input_selector) ? SITE.input_selector : "";
      const raw = sel ? selectAll(sel) : [];
      const generic = inputCandidates();
      const detail = [];
      for (let i = 0; i < raw.length && i < 8; i++) {
        const el = raw[i];
        let r = { width: 0, height: 0, top: 0, left: 0 };
        try { r = el.getBoundingClientRect(); } catch (e) {}
        let cls = "";
        try { cls = String(el.className || "").split(" ")[0].slice(0, 18); } catch (e) {}
        detail.push(
          `${el.tagName.toLowerCase()}#${String(el.id || "-").slice(0, 16)}.${cls}` +
          ` ${Math.round(r.width)}x${Math.round(r.height)}@${Math.round(r.top)},${Math.round(r.left)}` +
          ` rects=${el.getClientRects().length} off=${el.offsetWidth}x${el.offsetHeight}` +
          ` ce=${el.getAttribute("contenteditable") || "-"} vis=${visible(el) ? 1 : 0}`
        );
      }
      const ifr = [];
      try {
        const frames = document.querySelectorAll("iframe");
        for (let i = 0; i < frames.length && i < 4; i++) {
          const b = frames[i].getBoundingClientRect();
          ifr.push(`${Math.round(b.width)}x${Math.round(b.height)}`);
        }
      } catch (e) {}
      // 页面身份 + DOM 体量 + 底部中央命中元素：判断「是不是真的豆包页」「还是空白壳/错误页」
      let ident = "";
      try {
        const domN = document.querySelectorAll("*").length;
        const bodyTxt = document.body ? String(document.body.innerText || "").replace(/\s+/g, " ").trim().slice(0, 60) : "no-body";
        let hitEl = "none";
        try {
          const probeEl = document.elementFromPoint(Math.floor(innerWidth / 2), Math.floor(innerHeight * 0.85));
          if (probeEl) hitEl = `${probeEl.tagName.toLowerCase()}.${String(probeEl.className || "").split(" ")[0].slice(0, 20)}`;
        } catch (e) {}
        ident = ` href=${String(location.href).slice(0, 90)} title="${String(document.title).slice(0, 30)}" dom=${domN} body="${bodyTxt}" at85%=${hitEl}`;
      } catch (e) {}
      status(
        "composer-probe",
        `[PROBE#${_probeCount}] 选择器命中 ${raw.length} / 通用候选 ${generic.length}` +
        ` / iframe ${ifr.length}[${ifr.join(",")}] / 视口 ${innerWidth}x${innerHeight}` +
        ` ready=${document.readyState}${ident} :: ${detail.join(" | ") || "无命中原语"}`
      );
    } catch (e) {
      status("composer-probe", `[PROBE#${_probeCount}] 探测异常: ${e && e.message}`);
    }
  }

  /**
   * 页面回正（BUG-2 根治，2026-11-17）：
   * 实测内嵌页会停在 `https://www.doubao.com/drive-iframe/drive/home/`（豆包云盘页），
   * 那里天然没有 composer，于是桥接一辈子等输入框、用户的需求被网页当普通聊天吃掉。
   * 因此在「找不到输入框 + 当前 URL 不是站点约定的聊天地址」时，回正到 SITE.url。
   * 同一页面内最多纠正 2 次（sessionStorage 计数），避免和用户手动浏览打架或死循环。
   */
  function maybeReturnToChat() {
    try {
      const cur = new URL(location.href);
      let wantUrl = "";
      try {
        if (typeof SITE !== "undefined" && SITE && SITE.url) wantUrl = String(SITE.url);
      } catch (e) {}
      if (!wantUrl && /doubao\.com/i.test(cur.host)) wantUrl = "https://www.doubao.com/chat/";

      // 判定「是不是聊天页」不看 SITE.url 前缀（上一版因此静默放过所有页面）：
      // 聊天页 pathname 必须是 /chat… 或站点根 /；云盘页是 /drive-iframe/…。
      const isChatPath = /^\/chat(\/|$)/.test(cur.pathname) || cur.pathname === "/";
      const once = function (msg) {
        try {
          if (sessionStorage.getItem("__wte_return_chat_said") === "1") return;
          sessionStorage.setItem("__wte_return_chat_said", "1");
        } catch (e) {}
        status("login-loading", msg);
      };
      // 每次页面加载的首个判定必须留痕，便于事后溯源（不再有静默分支）
      once(
        `[WARN] 回正判定 path=${cur.pathname} isChat=${isChatPath ? 1 : 0}` +
        ` site=${wantUrl || "-"} host=${cur.host}`
      );
      if (isChatPath) return; // 已在聊天页，不动
      if (!wantUrl) return;
      const want = new URL(wantUrl, cur.href);
      if (cur.host !== want.host) return; // 不是本站，交给站点切换逻辑
      const KEY = "__wte_return_chat";
      let n = 0;
      try { n = parseInt(sessionStorage.getItem(KEY) || "0", 10) || 0; } catch (e) {}

      // r23：实测直改 location.href 到 /chat/ 会被站点按「上次所在区域」自动拉回云盘页，
      // 因此改成人类最自然的复位动作——点豆包侧栏的「对话」入口；点不到再退回直改地址（带时间戳破缓存）。
      const clickChatEntry = function () {
        // 真机实测：云盘页（/drive-iframe/…）里侧栏入口文字常带图标字符或前后空白，
        // 只按「文字严格等于对话」匹配会得到 0 个候选，回正就此卡死。这里放宽匹配面。
        const words = ["对话", "聊天", "新对话", "回到对话", "AI 助手", "消息", "AI 对话", "返回对话", "开始对话"];
        const norm = function (s) {
          return String(s || "").replace(/[\s\u200b-\u200f\uFEFF]+/g, "").trim();
        };
        const cands = [];
        try {
          // ① 站点自带的聊天入口标记（data-testid / class 含 chat）：最可信，排最前
          const tagged = document.querySelectorAll('[data-testid*="chat" i], a[href*="/chat" i]');
          for (let i = 0; i < tagged.length; i++) {
            const el = tagged[i];
            if (!el || el.tagName === "SCRIPT") continue;
            const t = norm(el.textContent);
            // 排除「当前会话列表里的某一条历史对话」（通常很长）
            if (t.length > 16) continue;
            cands.push({
              el: el,
              why: "tag:" + (el.getAttribute("data-testid") || el.getAttribute("href") || "").slice(0, 40),
              tag: el.tagName,
              cls: String(el.className || "").slice(0, 40),
              rank: 0
            });
          }
        } catch (e) {}
        try {
          const all = document.querySelectorAll("a,button,div,li,span,p");
          for (let i = 0; i < all.length; i++) {
            const el = all[i];
            if (!visible(el)) continue;
            const t = norm(el.textContent);
            const hint =
              (el.getAttribute("aria-label") || "") + " " +
              (el.getAttribute("title") || "") + " " +
              (el.getAttribute("href") || "");
            const matchText = t.length <= 12 && words.indexOf(t) >= 0;
            const matchHint = /chat|\/chat/i.test(hint);
            if (matchText || matchHint) {
              cands.push({
                el: el,
                why: matchText ? "text:" + t : "hint:" + hint.slice(0, 40),
                tag: el.tagName,
                cls: String(el.className || "").slice(0, 40),
                rank: matchText ? 1 : 2
              });
            }
          }
        } catch (e) {}
        if (cands.length) {
          // 可信度优先；同分时取最内层（避免点到包住整个侧栏的容器）
          cands.sort(function (a, b) {
            if (a.rank !== b.rank) return a.rank - b.rank;
            const ao = a.el.querySelectorAll("*").length;
            const bo = b.el.querySelectorAll("*").length;
            return ao - bo;
          });
          const c = cands[0];
          status("login-loading", `[WARN] 点击侧栏对话入口（候选 ${cands.length}）：${c.why} <${c.tag}> ${c.cls}`);
          try { c.el.click(); } catch (e) {}
          return true;
        }
        status("login-loading", `[DIAG] 未找到侧栏对话入口，可点候选 0 个`);
        return false;
      };

      // 一次性存储体检：只枚举键名，不改任何数据（为下一轮定位站点「恢复上次区域」的落点）
      const diagOnce = function () {
        try {
          const ls = [];
          for (let i = 0; i < localStorage.length && i < 40; i++) ls.push(localStorage.key(i));
          const ss = [];
          for (let i = 0; i < sessionStorage.length && i < 20; i++) ss.push(sessionStorage.key(i));
          status("login-loading", `[DIAG] localStorage=[${ls.join(",")}] sessionStorage=[${ss.join(",")}]`);
        } catch (e) {
          status("login-loading", `[DIAG] 存储枚举异常: ${e && e.message}`);
        }
      };
      if (n === 0) diagOnce();

      if (n >= 3) {
        once(`[WARN] 回正已达上限 3 次，停止重试（当前 ${cur.href.slice(0, 60)}）`);
        return;
      }
      try { sessionStorage.setItem(KEY, String(n + 1)); } catch (e) {}

      if (n === 0) {
        status("login-loading", `[WARN] 当前不是聊天页（${cur.href.slice(0, 70)}），第 1 次自动回正到 ${wantUrl}`);
        setTimeout(function () {
          try { location.href = wantUrl; } catch (e) {}
        }, 800);
        return;
      }
      status("login-loading", `[WARN] 直改地址被站点拉回，第 ${n + 1} 次改点侧栏对话入口`);
      const clicked = clickChatEntry();
      if (!clicked) {
        setTimeout(function () {
          try {
            const sep = wantUrl.indexOf("?") >= 0 ? "&" : "?";
            location.href = wantUrl + sep + "wte=" + Date.now();
          } catch (e) {}
        }, 800);
      }
    } catch (e) {
      status("login-loading", `[WARN] 回正逻辑异常: ${e && e.message}`);
    }
  }

  /** 选中元素的全部内容：textarea/input 用 select()，富文本用 Range（替换前清空） */
  function selectContents(el) {
    if (!el) return;
    if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
      el.select();
      return;
    }
    if (!el.isContentEditable) return;
    const sel = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(el);
    sel.removeAllRanges();
    sel.addRange(range);
  }

  /** 绕过 React 装在实例上的 value 追踪器，让它认为值确实变了（否则 onChange 不触发）。
   *  contenteditable 节点不能只设 textContent（不会触发 React 的 mutation observer），必须用 innerText。 */
  function nativeSet(el, text) {
    if (!el) return;
    if (el.tagName === "TEXTAREA") {
      try {
        const desc = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value");
        if (desc && typeof desc.set === "function") {
          desc.set.call(el, text);
        } else {
          el.value = text;
        }
      } catch (e) { el.value = text; }
    } else if (el.tagName === "INPUT") {
      try {
        const desc = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value");
        if (desc && typeof desc.set === "function") {
          desc.set.call(el, text);
        } else {
          el.value = text;
        }
      } catch (e) { el.value = text; }
    } else {
      // contenteditable：必须用 innerText（或 textContent + React mutation hack），
      // 直接赋 textContent 不会让 React 受控组件感知到变化。
      el.innerText = text;
    }
  }

  /** 派发 input / beforeinput 事件让 React 感知值变化（受控组件追踪器会据此更新 state） */
  function dispatchInputEvents(el, text) {
    if (!el) return;
    // beforeinput：某些 React 富文本编辑器（如 Draft.js/ProseMirror）优先监听这个
    try {
      el.dispatchEvent(new InputEvent("beforeinput", {
        bubbles: true, cancelable: true, inputType: "insertText", data: text || "",
      }));
    } catch (e) { /* 某些浏览器不支持 beforeinput，忽略 */ }
    // input：React 受控组件的标准事件（cancelable=true，部分框架据此判断是否可插入）
    try {
      el.dispatchEvent(new InputEvent("input", {
        bubbles: true, cancelable: true, inputType: "insertText", data: text || "",
      }));
    } catch (e) { el.dispatchEvent(new Event("input", { bubbles: true })); }
    // change：表单提交时用
    try { el.dispatchEvent(new Event("change", { bubbles: true })); } catch (e) { /* ignore */ }
  }

  /**
   * 从平台注入的协议里读「本轮要不要代码」。
   * 协议顶层固定带 "action"（create / modify / build / analyze / chat …）：
   *   chat / analyze / answer / explain / discuss = 纯文字轮，抓不到代码块是**正常结果**；
   *   其余（create/modify/build/…）= 出码轮，必须抓代码。
   * 分段注入时只有含 action 的那一段能解析出结果，解析不到就沿用上一次判定。
   */
  function parseExpectedCode(text) {
    const m = String(text || "").match(/"action"\s*:\s*"([A-Za-z_]+)"/);
    if (!m) return null;
    return !/^(chat|analyze|analysis|answer|explain|discuss)$/i.test(m[1]);
  }

  function fill(el, text) {
    if (!el) return false;
    el.focus();
    const isTextarea = el.tagName === "TEXTAREA" || el.tagName === "INPUT";
    const isEditable = !isTextarea && el.isContentEditable === true;
    console.log("[WTE] fill type=" + (isTextarea ? "textarea" : isEditable ? "contenteditable" : "unknown") +
      " tag=" + el.tagName + " textLen=" + text.length);

    // 1. 先清空选区再填值
    try {
      if (isTextarea) {
        el.select();
      } else if (isEditable) {
        const sel = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(el);
        sel.removeAllRanges();
        sel.addRange(range);
      }
    } catch (e) { /* 忽略选区错误 */ }

    // 2. 先试 execCommand（对 ProseMirror/Draft.js 这类富文本编辑器最友好）
    let inserted = false;
    try {
      inserted = document.execCommand("insertText", false, text) === true;
    } catch (e) { inserted = false; }

    // 3. execCommand 没成功或值不一致 → 用原生 Setter / innerText 硬塞
    const current = String(valueOf(el) || "").trim();
    if (!inserted || current !== text.trim()) {
      nativeSet(el, text);
    }

    // 4. 派发事件让 React 感知变化
    dispatchInputEvents(el, text);

    const finalVal = String(valueOf(el) || "").trim();
    const matched = finalVal === text.trim();
    // 记录「这段文字是平台注入的」：分段发送超过 15 秒抑制窗后，
    // 输入框被清空仍要认得出来是平台自己发的（F1 防误判）。
    if (finalVal) {
      platformDraftText = finalVal;
      platformDraftAt = Date.now();
      // 协议里写了 action 才覆盖：分段尾段没有 action 时沿用本轮已判定的结果
      const expect = parseExpectedCode(finalVal);
      if (expect !== null) turnExpectsCode = expect;
    }
    console.log("[WTE] fill done matched=" + matched + " finalLen=" + finalVal.length);
    return matched;
  }

  /**
   * 富文本编辑器状态重同步：Lexical / Slate 这类编辑器只认浏览器编辑管线，
   * 仅改 value/innerText 会让「发送按钮」一直保持禁用。重新选中内容并走 execCommand
   * 再插一遍，让编辑器内部 state 与 DOM 文本对齐（按钮才会变亮可点）。
   */
  function resyncEditor(el) {
    const text = String(valueOf(el) || "");
    if (!text) return;
    let ok = false;
    try {
      el.focus();
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(el);
      sel.removeAllRanges();
      sel.addRange(range);
      ok = document.execCommand("insertText", false, text) === true;
    } catch (e) { ok = false; }
    if (!ok) {
      nativeSet(el, text);
      dispatchInputEvents(el, text);
    }
  }

  /** 输入框被清空 = 网页接受了这条消息（DeepSeek 发送后立即清空）。
   *  注意：只有「确认文本真的写进网页」之后才能用它判发送成功，
   *  否则注入失败时输入框本来就是空的，会被误判成「已发送」（白等超时再切站）。 */
  function cleared(el) {
    const target = el && el.isConnected ? el : findInput();
    if (!target) return true;
    const raw = String(valueOf(target) || "")
      .replace(/[\u200b\uFEFF]/g, "")
      .trim();
    if (!raw) return true;
    // 富文本编辑器清空后常留 <br> / <p><br></p> / &nbsp;，不能当成「还有内容」
    const text = raw
      .replace(/<br\s*\/?>/gi, "")
      .replace(/<[^>]*>/g, "")
      .replace(/&nbsp;/gi, " ")
      .replace(/\s+/g, "")
      .trim();
    if (!text) return true;
    // 某些站点把 placeholder 当内容读出来，同样视为空
    const ph = String(
      (target.getAttribute &&
        (target.getAttribute("data-placeholder") || target.getAttribute("placeholder"))) ||
        "",
    ).trim();
    return !!ph && text === ph.replace(/\s+/g, "");
  }

  /** 归一化空白：富文本会插入多余换行/空格，比较前统一压缩 */
  function normText(s) {
    return String(s == null ? "" : s).replace(/\s+/g, " ").trim();
  }

  /** 输入框里是否真的包含要发的文字（富文本允许轻微格式差异，用前 40 字做包含判断） */
  function containsText(got, want) {
    const g = normText(got);
    const w = normText(want);
    if (!g || !w) return false;
    if (g.indexOf(w) >= 0) return true;
    const probe = w.slice(0, Math.min(40, w.length));
    return probe.length >= 6 && g.indexOf(probe) >= 0;
  }

  /**
   * 暴力注入：原生 Setter / innerText 写值 + 立即派发 InputEvent。
   * 专治 React/Vue 受控组件「直接赋值被无视」：不派发 input 事件时发送按钮会一直是灰的。
   * 用于注入校验失败后的重试（fill 已先尝试 execCommand 走编辑管线）。
   */
  function forceInject(el, text) {
    if (!el) return false;
    try { el.focus(); } catch (e) { /* 忽略 */ }
    // 富文本优先走浏览器编辑管线：execCommand 产生的是可信输入，
    // Lexical/ProseMirror 只认这条，innerText 硬写会被下一次重渲染抹掉。
    try {
      selectContents(el);
      if (document.execCommand("insertText", false, text) === true &&
        containsText(valueOf(el), text)) {
        return true;
      }
    } catch (e) { /* 忽略 */ }
    try { selectContents(el); } catch (e) { /* 忽略选区错误 */ }
    nativeSet(el, text);
    dispatchInputEvents(el, text);
    const got = String(valueOf(el) || "");
    console.log("[WTE] forceInject len=" + got.length);
    return containsText(got, text);
  }

  /**
   * 清空当前站点输入框（降级切站前调用：上一个站点注入失败时框里可能残留半截文本）。
   * 找不到输入框时静默返回 false（页面未就绪/已跳转都不算错误）。
   */
  function clearInput() {
    const el = findInput();
    if (!el) return false;
    try { el.focus(); } catch (e) { /* 忽略 */ }
    if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
      nativeSet(el, "");
      dispatchInputEvents(el, "");
    } else if (el.isContentEditable) {
      // 富文本优先走编辑管线（execCommand 产生的输入才会被 Lexical 等框架接受）
      try { selectContents(el); document.execCommand("delete", false, ""); } catch (e) { /* 忽略 */ }
      if (String(valueOf(el) || "").trim()) {
        try { el.innerText = ""; } catch (e) { /* 忽略 */ }
        dispatchInputEvents(el, "");
      }
    }
    return !String(valueOf(el) || "").trim();
  }

  /**
   * OS 级真实粘贴兜底：JS 合成输入被富文本编辑器忽略（isTrusted 校验）时，
   * 把输入框中心点（相对网页视口的 CSS 逻辑坐标）交给主窗口，
   * 由 Rust 写系统剪贴板 + 真实鼠标点击 + 真实 Ctrl+V 完成输入。
   * 编辑器收到的是可信粘贴事件，任何前端框架都拦不住。
   */
  function requestRealPaste(el, text) {
    const payload = { text: text, seq: promptSeq, ts: Date.now() };
    try {
      const r = el.getBoundingClientRect();
      // 坐标取输入框中心；量不到尺寸时不传，交给前端按右栏布局估算
      if (r.width > 0 && r.height > 0) {
        payload.x = Math.round(r.left + r.width / 2);
        payload.y = Math.round(r.top + r.height / 2);
      }
    } catch (e) { /* 取不到坐标时省略，由前端估算 */ }
    emit("web-ai-realpaste", payload);
  }

  // Chromium 不接受构造函数里的 keyCode/which，需要用 defineProperty 覆盖实例值，
  // 否则 React 侧依赖 e.keyCode === 13 的发送逻辑不会触发。
  function keyEvent(type) {
    const ev = new KeyboardEvent(type, {
      key: "Enter", code: "Enter",
      bubbles: true, cancelable: true, composed: true,
    });
    const define = function (name, value) {
      try { Object.defineProperty(ev, name, { get: function () { return value; } }); } catch (e) { /* 忽略 */ }
    };
    define("keyCode", 13);
    define("which", 13);
    define("charCode", type === "keypress" ? 13 : 0);
    return ev;
  }

  function pressEnter(el) {
    try { el.focus(); } catch (e) { /* 忽略 */ }
    const targets = [el];
    // 富文本编辑器（ProseMirror/Lexical）有时只在 activeElement 上响应回车
    const active = document.activeElement;
    if (active && active !== el) targets.push(active);
    targets.forEach(function (target) {
      target.dispatchEvent(keyEvent("keydown"));
      target.dispatchEvent(keyEvent("keypress"));
      target.dispatchEvent(keyEvent("keyup"));
    });
  }

  /** 鼠标三连（部分框架只在 pointerdown/up 上绑定发送） */
  function activate(el) {
    el.click();
    ["pointerdown", "mousedown", "pointerup", "mouseup"].forEach(function (type) {
      try {
        el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
      } catch (e) { /* 忽略 */ }
    });
  }

  const NEGATIVE_LABEL = /(附件|attach|上传|upload|搜索|search|深度|think|思考|r1|联网|voice|麦克|音频|更多|more|文件|file|工具|tool|图片|image|相机|camera|表情|emoji|设置|setting|历史|history|清空|clear|新建|new chat|停止|stop)/i;

  function labelOf(b) {
    return ((b.getAttribute("aria-label") || "") + " " +
      (b.getAttribute("title") || "") + " " + (b.getAttribute("data-testid") || "") + " " +
      (b.textContent || "")).toLowerCase();
  }

  function isDisabled(b) {
    return b.disabled === true || b.getAttribute("aria-disabled") === "true";
  }

  // ---------- 新建对话：每个生成任务开始前隔离上下文 ----------

  /** 找「新建对话」按钮：优先适配器选择器，其次按文案兜底；找不到就返回 null（继续当前对话） */
  function findNewChatButton() {
    const configured = bySelector(SITE && SITE.new_chat_selector);
    if (configured.length) {
      const enabled = configured.filter(function (b) { return !isDisabled(b); });
      return enabled[0] || configured[0];
    }
    const pool = selectAll('button, [role="button"], a, [aria-label]').filter(visible);
    for (let i = 0; i < pool.length; i++) {
      const b = pool[i];
      if (isDisabled(b)) continue;
      const text = (labelOf(b) + " " + (b.textContent || "")).trim();
      if (/新建对话|新对话|新会话|新聊天|new chat|new conversation/i.test(text)) return b;
    }
    return null;
  }

  /**
   * 新建对话：开启新生成任务时调用，隔离本次任务与历史记录。
   * 只点页面上的「新建对话」，不刷新页面、不重新登录；找不到按钮就继续当前对话。
   */
  function newChat() {
    try {
      const btn = findNewChatButton();
      if (!btn) {
        status("new-chat-skip", "未找到「新建对话」按钮，继续使用当前对话");
        return false;
      }
      activate(btn);
      // 新对话里还没有任何提问：清空上一轮的抓取基线，避免把旧回复当成本轮结果
      lastPromptAt = 0;
      baselineDone = false;
      firstTokenSent = false;
      status("new-chat", "已新建对话，本次任务与历史记录隔离");
      return true;
    } catch (e) {
      status("new-chat-error", "新建对话失败：" + (e && e.message ? e.message : String(e)));
      return false;
    }
  }

  function nearClickables(el) {
    const r = el.getBoundingClientRect();
    return selectAll(
      'button, [role="button"], [aria-label], [data-testid*="send"], [class*="send" i]'
    )
      .filter(function (b) {
        if (!visible(b)) return false;
        const q = b.getBoundingClientRect();
        if (q.width < 12 || q.height < 12) return false;
        // 发送键可能在多行输入框内部的右下角，也可能在输入框下方工具栏，
        // 因此向上放宽到输入框顶部，向下放宽到 +240px，横向覆盖输入框右侧。
        return q.top >= r.top - 40 && q.top <= r.bottom + 240 &&
          q.right >= r.left - 8 && q.left <= r.right + 240;
      });
  }

  /** 元素/内部 svg 是否为蓝色系（豆包发送键是蓝色圆点/箭头，没有可识别的 aria/class） */
  function isBlueish(el) {
    try {
      const nodes = [el].concat(Array.from(el.querySelectorAll ? el.querySelectorAll("svg, path, circle, use") : []).slice(0, 5));
      for (let i = 0; i < nodes.length; i++) {
        const cs = window.getComputedStyle(nodes[i]);
        const vals = [cs.backgroundColor, cs.color, cs.fill, cs.stroke];
        for (let k = 0; k < vals.length; k++) {
          const m = String(vals[k] || "").match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
          if (!m) continue;
          const r = Number(m[1]);
          const g = Number(m[2]);
          const b = Number(m[3]);
          if (b > 140 && b > r + 25 && g > r - 10 && g < b + 10) return true;
        }
      }
    } catch (e) { /* 跨域/样式不可读，忽略 */ }
    return false;
  }

  /**
   * 几何定位发送键（专治豆包这种 CSS Modules 哈希类名 + 无 aria-label 的站点）：
   * 在输入框附近收窄到「底部右侧」的小图标按钮，按 蓝色 + 距右下角距离 综合打分。
   * 之前的逻辑只按「最靠右」取，容易选中附件/表情/深度思考等控件。
   */
  function pickSendByGeometry(el) {
    const r = el.getBoundingClientRect();
    const anchors = selectAll('button, [role="button"], [class*="send" i], [aria-label], [data-testid]');
    // 无按钮语义的 svg 图标（豆包常见）：把 svg 的可点击祖先也纳入候选
    const svgs = selectAll("svg");
    for (let i = 0; i < svgs.length && i < 200; i++) {
      const host = svgs[i].closest ? svgs[i].closest('button, [role="button"], div, span') : null;
      if (host) anchors.push(host);
    }
    const seen = new Set();
    const cands = [];
    for (let i = 0; i < anchors.length; i++) {
      const b = anchors[i];
      if (!b || seen.has(b)) continue;
      seen.add(b);
      if (!visible(b)) continue;
      if (b === el || (el.contains && el.contains(b))) continue;
      if (NEGATIVE_LABEL.test(labelOf(b))) continue;
      const q = b.getBoundingClientRect();
      if (q.width < 14 || q.height < 14 || q.width > 72 || q.height > 72) continue;
      // 发送键一定在输入框附近：横向不超出右侧 160px，纵向不超出下方 200px
      if (q.left > r.right + 160 || q.top > r.bottom + 200) continue;
      if (q.right < r.left - 40 || q.bottom < r.top - 40) continue;
      const cx = q.left + q.width / 2;
      const cy = q.top + q.height / 2;
      // 以输入框右下角为目标点算距离
      const dx = Math.abs(cx - r.right);
      const dy = Math.abs(cy - r.bottom);
      let score = dx + dy;
      if (isDisabled(b)) score += 60;                       // 禁用态（可能只是状态未同步）
      if (isBlueish(b)) score -= 120;                       // 蓝色高亮：最强特征
      if (b.querySelector && b.querySelector("svg")) score -= 15; // 图标按钮
      if (b.tagName === "BUTTON") score -= 10;
      if (/(发送|send)/i.test(labelOf(b))) score -= 30;
      cands.push({ el: b, score: score });
    }
    cands.sort(function (a, b) { return a.score - b.score; });
    return cands.length ? cands[0].el : null;
  }

  function findSendButton(el) {
    // 多级降级选择器（严格按优先级）
    const multiSelectors = [
      'button[type="submit"]',
      'button[class*="send"]',
      'button[class*="Send"]',
      '[class*="send-button"]',
      '[class*="SendButton"]',
      '.message-input-right-button-send',
      'button[aria-label*="发送"]',
      'button[aria-label*="Send"]',
      'button[data-testid*="send"]',
      'button[data-testid*="Send"]',
    ];
    // 1. 先尝试 adapters.json 为该站点配置的选择器
    const configured = bySelector(SITE && SITE.send_selector);
    if (configured.length) {
      const near = nearClickables(el);
      const local = configured.filter(function (b) { return near.indexOf(b) >= 0; });
      const pool = local.length ? local : configured;
      // 优先找未禁用的；没有就退最后一个（即便禁用）
      const enabled = pool.filter(function (b) { return !isDisabled(b); });
      if (enabled.length) return enabled[enabled.length - 1];
      return pool[pool.length - 1];
    }

    // 1.5 几何定位（专治豆包）：蓝色圆点/箭头发送键没有可识别的 class/aria，
    //     按「输入框右下角 + 蓝色 + 小图标」打分，避免误选附件/表情/深度思考按钮。
    const geo = pickSendByGeometry(el);
    if (geo) return geo;

    // 2. 用多级降级选择器依次尝试
    for (let i = 0; i < multiSelectors.length; i++) {
      const list = selectAll(multiSelectors[i]).filter(visible);
      if (list.length) {
        const near = nearClickables(el);
        const local = list.filter(function (b) { return near.indexOf(b) >= 0; });
        const pool = local.length ? local : list;
        const enabled = pool.filter(function (b) { return !isDisabled(b); });
        if (enabled.length) return enabled[enabled.length - 1];
        return pool[pool.length - 1]; // 找不到未禁用的，把禁用的也返回（上层会判断并等待）
      }
    }

    // 3. 通用启发式：标签含"发送/send"
    const near = nearClickables(el);
    const byLabel = near.filter(function (b) { return /(发送|send)/i.test(labelOf(b)); });
    if (byLabel.length) {
      const enabled = byLabel.filter(function (b) { return !isDisabled(b); });
      if (enabled.length) return enabled[enabled.length - 1];
      return byLabel[byLabel.length - 1];
    }
    // 4. 通用启发式：icon + class 含 send
    const icons = near.filter(function (b) {
      if (NEGATIVE_LABEL.test(labelOf(b))) return false;
      const q = b.getBoundingClientRect();
      if (q.width > 140 || q.height > 140) return false;
      return b.tagName === "BUTTON" || b.getAttribute("role") === "button" ||
        !!b.querySelector("svg") ||
        /send/i.test(String(b.getAttribute("class") || "") + (b.getAttribute("data-testid") || ""));
    });
    icons.sort(function (a, b) { return a.getBoundingClientRect().right - b.getBoundingClientRect().right; });
    if (icons.length) return icons[icons.length - 1];
    // 5. 最终兜底：输入框父容器里最后一个 button / role=button
    let parent = el;
    for (let i = 0; i < 5 && parent; i++) parent = parent.parentElement;
    if (parent) {
      const lastBtn = Array.from(parent.querySelectorAll('button, [role="button"]'))
        .filter(visible).pop();
      if (lastBtn) return lastBtn;
    }
    return null;
  }

  function describeButtons(el) {
    const list = nearClickables(el).slice(0, 12);
    const text = list.map(function (b) {
      const label = b.getAttribute("aria-label") || b.getAttribute("title") || (b.textContent || "").trim().slice(0, 12) || "-";
      return b.tagName.toLowerCase() + "[" + label + "]" + (isDisabled(b) ? "(禁用)" : "");
    }).join(" ");
    return text || "(输入框附近没有可点击按钮)";
  }

  function markPlatformSend() {
    lastPromptAt = Date.now();
    firstTokenSent = false;
    lastGrowthReported = 0;
    replyErrorReported = false;
    // 平台已真正开始发送：解除「等待处理」锁（同时撤掉看门狗）
    submitHeld = false;
    submitHeldAt = 0;
    if (submitHoldTimer) { clearTimeout(submitHoldTimer); submitHoldTimer = null; }
    // 平台代发期间不把这次输入当成「用户手动提问」
    suppressUser = true;
    if (suppressTimer) clearTimeout(suppressTimer);
    suppressTimer = setTimeout(function () { suppressUser = false; }, 15000);
  }

  /**
   * 验证码检测 + 人工接管：
   * 一旦检测到滑块/点选/人机验证，立即暂停自动化操作（不再自动重试、不再切站），
   * 通过 captcha-detected 事件通知前端弹出「请手动完成验证」提示；
   * 用户手动拖完滑块后点平台的「我已完成」按钮，调用 resumeCaptcha() 恢复自动流程。
   */
  let captchaActive = false;
  let captchaSince = 0;
  const CAPTCHA_MAX_WAIT_MS = 5 * 60 * 1000; // 人工接管最长等待 5 分钟，超时自动放弃

  /** 只做「探测」：命中返回 true，不做任何状态变更 */
  function probeCaptcha() {
    // 1) 第三方验证码 iframe（极验 / 腾讯 / 阿里 / 网易易盾）
    const frames = selectAll("iframe").filter(function (f) {
      const src = (f.getAttribute("src") || "") + " " + (f.getAttribute("id") || "");
      return /captcha|verify|geetest|tcaptcha|nc_|yidun|slide/i.test(src);
    }).filter(visible);
    if (frames.length) return true;

    // 2) 已知验证码组件（只认明确特征，避免把普通 slider 控件误判成验证码）
    const known = selectAll(
      "[id*='nc_'], [class*='nc-container'], [class*='nc_iconfont'], [class*='btn_slide'], " +
      "[class*='geetest'], [class*='tcaptcha'], [class*='yidun'], [class*='slide-verify'], " +
      "[class*='captcha'], [class*='Captcha']"
    ).filter(function (el) {
      if (!visible(el)) return false;
      const r = el.getBoundingClientRect();
      return r.width >= 80 && r.height >= 40;
    });
    if (known.length) return true;

    // 3) 高层级遮罩 + 验证文案（弹窗式点选/滑块）
    const captchaKeywords = /(请完成.*验证|拖动.*滑块|安全验证|人机验证|滑动验证|验证码|完成验证|captcha|verify you are human)/i;
    const overlays = selectAll("div, section, span").filter(function (el) {
      const style = window.getComputedStyle(el);
      if (style.position !== "fixed" && style.position !== "absolute") return false;
      if (parseFloat(style.zIndex) < 100) return false;
      if (!visible(el)) return false;
      const txt = (el.innerText || el.textContent || "").trim();
      return txt.length > 0 && txt.length < 60 && captchaKeywords.test(txt);
    });
    return overlays.length > 0;
  }

  /**
   * 检测并进入人工接管。返回 true 表示当前处于「等待人工验证」状态，调用方应暂停自动操作。
   */
  function detectCaptcha() {
    if (captchaActive) {
      // 已进入人工接管：用户还没完成，或超时则自动放弃
      if (Date.now() - captchaSince > CAPTCHA_MAX_WAIT_MS) {
        captchaActive = false;
        status("captcha-timeout", "验证码等待超时（5 分钟），自动继续流程。如仍被拦截请在右侧手动验证");
        return false;
      }
      return true;
    }
    if (!probeCaptcha()) return false;
    captchaActive = true;
    captchaSince = Date.now();
    console.log("[WTE] captcha detected, pausing automation for manual takeover");
    status("captcha-detected", "检测到网页安全验证，已暂停自动操作，请在右侧窗口手动完成");
    return true;
  }

  /** 用户点「我已完成」后恢复自动流程 */
  function resumeCaptcha() {
    const was = captchaActive;
    captchaActive = false;
    captchaSince = 0;
    if (was) status("captcha-resolved", "已确认完成验证，恢复自动发送");
    return was;
  }

  // -------------------------------------------------------------------------
  // 滑块验证码半自动求解：桥接只负责「量尺寸 + 复核」，像素识别与真实拖拽在平台侧
  // -------------------------------------------------------------------------

  /** 取元素在视口中的 CSS 矩形；不可见/过小返回 null */
  function cssRectOf(el, minW, minH) {
    if (!el || !visible(el)) return null;
    const r = el.getBoundingClientRect();
    if (r.width < (minW || 16) || r.height < (minH || 16)) return null;
    return {
      x: Math.round(r.left),
      y: Math.round(r.top),
      w: Math.round(r.width),
      h: Math.round(r.height),
    };
  }

  /** 找到滑块拖拽手柄（按「确认度从高到低」依次尝试） */
  function findSliderHandle() {
    const selectors = [
      ".btn_slide",
      "#nc_1_n1z",
      "[id*='n1z']",
      "[class*='btn_slide']",
      ".geetest_slider_button",
      ".tcaptcha-slider-btn",
      "[class*='slide-btn']",
      "[class*='slider-btn']",
      "[class*='slider'] [class*='handle']",
      "[class*='slider'] [class*='btn']",
    ];
    for (let i = 0; i < selectors.length; i++) {
      const list = selectAll(selectors[i]);
      for (let j = 0; j < list.length; j++) {
        // 手柄一般是个小方块：宽高都不该超过 90px，避免把整条轨道当手柄
        const r = cssRectOf(list[j], 16, 16);
        if (r && r.w <= 90 && r.h <= 90) return { el: list[j], rect: r };
      }
    }
    return null;
  }

  /** 找到验证码背景图容器（缺口所在的那张图） */
  function findCaptchaImage(handleRect) {
    const selectors = [
      "#nc_1__bg",
      ".geetest_canvas_bg",
      ".geetest_canvas_img",
      ".tcaptcha-bg",
      "[class*='verify-img']",
      "[class*='slide-image']",
      "[class*='bg-img']",
      "[class*='captcha-img']",
      "[class*='captcha'] canvas",
      "[class*='verify'] canvas",
      "[class*='captcha'] img",
      "[class*='verify'] img",
    ];
    for (let i = 0; i < selectors.length; i++) {
      const list = selectAll(selectors[i]);
      for (let j = 0; j < list.length; j++) {
        const r = cssRectOf(list[j], 80, 30);
        if (!r) continue;
        // 背景图必须比手柄宽得多，且位于手柄上方（缺口图在上、轨道在下）
        if (r.w >= handleRect.w * 2 && r.y <= handleRect.y + 4) return r;
      }
    }
    return null;
  }

  /**
   * 探测当前验证码是否为「可自动拖拽的滑块」，并把几何信息经 web-ai-status 回传：
   *   stage = captcha-slider-geom, geom = { ok, handle, image, viewport, dpr, reason }
   * 平台据此截图识别缺口 → 调 computer_drag 真实拖拽 → 再调 checkAfterDrag 复核。
   */
  function sliderInfo() {
    const dpr = window.devicePixelRatio || 1;
    const viewport = {
      w: window.innerWidth || (document.documentElement && document.documentElement.clientWidth) || 0,
      h: window.innerHeight || (document.documentElement && document.documentElement.clientHeight) || 0,
    };
    const base = { dpr: dpr, viewport: viewport };
    const handle = findSliderHandle();
    if (!handle) {
      const info = Object.assign({ ok: false, reason: "未找到滑块手柄（可能是点选/扫码类验证）" }, base);
      emit("web-ai-status", {
        stage: "captcha-slider-geom", message: info.reason, ts: Date.now(), seq: promptSeq, geom: info,
      });
      return info;
    }
    const image = findCaptchaImage(handle.rect);
    if (!image) {
      const info = Object.assign({ ok: false, reason: "找到滑块手柄但未找到验证码图片" }, base);
      emit("web-ai-status", {
        stage: "captcha-slider-geom", message: info.reason, ts: Date.now(), seq: promptSeq, geom: info,
      });
      return info;
    }
    const info = Object.assign({
      ok: true,
      handle: handle.rect,
      image: image,
      reason: "",
    }, base);
    emit("web-ai-status", {
      stage: "captcha-slider-geom", message: "已定位滑块与验证码图片", ts: Date.now(), seq: promptSeq, geom: info,
    });
    return info;
  }

  /**
   * 拖拽完成后的复核：验证码弹窗可能有退出动画，连续 3 次（间隔 1.2s）仍命中才算失败。
   * 结果经 captcha-slider-result 回传；通过时自动 resumeCaptcha() 解除接管。
   */
  function checkAfterDrag(attempt) {
    const n = typeof attempt === "number" ? attempt : 0;
    setTimeout(function () {
      let still = false;
      try { still = probeCaptcha(); } catch (e) { still = false; }
      if (still && n < 2) {
        checkAfterDrag(n + 1);
        return;
      }
      emit("web-ai-status", {
        stage: "captcha-slider-result",
        message: still ? "自动拖拽未通过滑块验证，请手动完成" : "自动拖拽通过滑块验证，恢复自动流程",
        ts: Date.now(),
        seq: promptSeq,
        ok: !still,
      });
      if (!still) resumeCaptcha();
    }, 1200);
  }

  /**
   * 找不到输入框时的兜底：尝试点击「日常」「新建对话」等入口切回聊天界面。
   * 千问等站点打开后可能停留在「工作台」，没有输入框，需要先进入对话页。
   * 只尝试一次（避免反复点击），返回是否点击了某个入口。
   */
  let chatEntryTried = false;
  function tryEnterChatMode() {
    if (chatEntryTried) return false;
    chatEntryTried = true;
    // 1) 优先用 adapters.json 为该站点配置的入口选择器
    const configured = bySelector(SITE && SITE.chat_entry_selector);
    if (configured.length) {
      const target = configured[0];
      const label = (target.innerText || target.textContent || "").trim() || "聊天入口";
      console.log("[WTE] try enter chat mode via configured selector:", label);
      status("chat-entry", "未找到输入框，尝试点击「" + label.slice(0, 8) + "」进入对话界面…");
      try { activate(target); } catch (e) { /* ignore */ }
      return true;
    }
    // 2) 兜底：按文案匹配「日常」「新建对话」等入口（穿透 shadow DOM）
    const chatEntryKeywords = /^(日常|新建对话|新对话|新建聊天|开始对话|发起对话|聊天|对话)$/;
    const candidates = selectAll("button, a, [role='button'], div").filter(function (el) {
      if (!visible(el)) return false;
      const txt = (el.innerText || el.textContent || "").trim();
      if (!txt || txt.length > 8) return false;
      return chatEntryKeywords.test(txt);
    });
    if (!candidates.length) return false;
    candidates.sort(function (a, b) {
      const ta = (a.innerText || "").trim();
      const tb = (b.innerText || "").trim();
      const score = function (t) {
        if (t === "日常") return 3;
        if (t.indexOf("新建") >= 0) return 2;
        if (t.indexOf("对话") >= 0 || t.indexOf("聊天") >= 0) return 1;
        return 0;
      };
      return score(tb) - score(ta);
    });
    const target = candidates[0];
    const label = (target.innerText || target.textContent || "").trim();
    console.log("[WTE] try enter chat mode via", label);
    status("chat-entry", "未找到输入框，尝试点击「" + label + "」进入对话界面…");
    try { activate(target); } catch (e) { /* ignore */ }
    return true;
  }

  /**
   * 检测网页是否正在「思考/生成」：出现加载动画、打字指示器、或「思考中/生成中」文案。
   * 只要检测到，说明消息已成功送达、AI 正在干活，平台绝不能切走，只需耐心等待。
   */
  let lastThinkingReported = 0;
  function detectThinking() {
    // 1) 文案匹配：正在思考 / 思考中 / 生成中 / 正在生成 / 回答中
    // 注意：绝不能把「深度思考」「联网搜索」这类工具栏开关文案当成生成指示灯——
    // 豆包/千问的 composer 常年显示这些开关，会把发送校验永久卡住（30 秒后误判发送失败）。
    const thinkingKeywords = /(正在思考|思考中|正在输入|生成中|正在生成|回答中|正在回答|打字中|loading|thinking|generating|typing)/i;
    const NEGATIVE_THINKING = /(深度思考|思考模式|长思考|思考过程|联网搜索|智能搜索|深度|搜索|deep\s*think|web\s*search|search)/i;
    const texts = selectAll("span, div, p").filter(function (el) {
      if (!visible(el)) return false;
      // 开关/按钮/链接里的文字是界面控件，不是「正在生成」状态
      if (el.closest && el.closest("button, [role='button'], a, label, [role='switch'], [role='checkbox'], [class*='toggle' i], [class*='switch' i]")) return false;
      const txt = (el.innerText || el.textContent || "").trim();
      if (!txt || txt.length > 20) return false;
      if (NEGATIVE_THINKING.test(txt)) return false;
      return thinkingKeywords.test(txt);
    });
    if (texts.length) return true;
    // 2) 加载动画：带 spin/loading/typing 的 class，或 CSS animation 旋转
    const spinners = selectAll('[class*="spin" i], [class*="loading" i], [class*="typing" i], [class*="dot-flashing" i], [class*="pulse" i]');
    for (let i = 0; i < spinners.length; i++) {
      const el = spinners[i];
      if (!visible(el)) continue;
      const style = window.getComputedStyle(el);
      // 有动画在跑，且元素可见 → 大概率是加载指示器
      if (style.animationName && style.animationName !== "none" && style.animationPlayState === "running") {
        return true;
      }
    }
    return false;
  }

  /**
   * 检测 AI 是否仍在生成上一轮回复（存在「停止生成」按钮或文案）。
   * 发送新需求前必须等它结束，否则会打断当前任务、产生半截对话。
   */
  let lastGeneratingReported = 0;
  function isGenerating() {
    // 1) 停止生成按钮：优先 button / role=button / class 含 stop/abort（精准且高效，避免全页扫描）
    const stopBtns = selectAll("button, [role='button'], [class*='stop' i], [class*='abort' i]").filter(function (el) {
      if (!visible(el)) return false;
      const txt = (el.innerText || el.textContent || el.getAttribute("aria-label") || "").trim();
      if (txt.length > 24) return false;
      return /^(停止生成|停止|stop|stop generating|abort)$/i.test(txt);
    });
    if (stopBtns.length) return true;
    // 2) 正在生成的文案提示（只扫 span，量级小）
    const genTexts = selectAll("span").filter(function (el) {
      if (!visible(el)) return false;
      const txt = (el.innerText || el.textContent || "").trim();
      if (!txt || txt.length > 15) return false;
      return /(正在生成|生成中|回答中|正在回答)/i.test(txt);
    });
    if (genTexts.length) return true;
    return false;
  }

  // ---------- RPA 风控/非对话页检测：注入前熔断（防死循环） ----------
  /**
   * 检测网页是否已进入风控/非对话页（注入前必查，命中立即熔断）。
   * 返回原因字符串（"risk-page" | "no-input"），正常返回 ""。
   *  - 明确风控文案（验证码/访问异常/“有什么我能帮你的吗”等）→ 立即熔断；
   *  - 找不到聊天输入框：仅当页面已渲染完成（非加载中）才判，避免误杀正常导航。
   */
  function detectRiskControl() {
    try {
      const bodyText = ((document.body && document.body.innerText) || "").slice(0, 3000);
      const riskRe = /(有什么我能帮你的吗|请完成.{0,12}验证|安全验证|人机验证|访问异常|请求过于频繁|操作频繁|异常访问|安全检测|verify\s*you|captcha|滑动验证|图形验证|重新登录)/i;
      if (riskRe.test(bodyText)) return "risk-page";
      if (document.readyState === "complete" && !findInput()) return "no-input";
      return "";
    } catch (e) {
      return "";
    }
  }

  /**
   * 用户/总控叫停：物理停止本轮 RPA 抓取（不只是前端状态）。
   * 真机 11-20：日志已判「本轮已中止」，桥接仍持续 text-growth 抓取 40+ 秒。
   * 设 abortedSeq=promptSeq 后，tick / forceExtract / 重试链路全部短路。
   */
  function stopCapture() {
    try {
      abortedSeq = promptSeq;
      replyErrorReported = true;
      if (quietTimer) { clearTimeout(quietTimer); quietTimer = null; }
      if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
      if (suppressTimer) { clearTimeout(suppressTimer); suppressTimer = null; }
      status("capture-stopped", "[RPA] 已按用户要求停止本轮抓取");
    } catch (e) {
      /* 页面已卸载 / 桥接半失效：忽略即可 */
    }
  }

  /** RPA 熔断：停止本轮全部自动重试 + 大红字报错 + 通知宿主停止注入循环（防死循环） */
  function rpaAbort(reason) {
    abortedSeq = promptSeq; // 该轮不再抓取，也不再自动重试
    if (quietTimer) { clearTimeout(quietTimer); quietTimer = null; }
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    status("rpa-abort", "[RPA] 网页状态异常或被风控，请手动刷新或更换网页！(" + reason + ")");
    emit("web-ai-rpa-abort", { reason: reason, ts: Date.now(), seq: promptSeq });
  }

  // ---------- Webview 白屏监测：页面大面积空白 → 自动 reload（防白屏崩溃） ----------
  let whiteStreak = 0;
  let lastReloadAt = 0;
  const WHITE_CHECK_MS = 3000;         // 检测周期
  const WHITE_STREAK_MAX = 2;          // 连续 2 个周期（约 6s）仍空白才判白屏，避免误杀加载中
  const WHITE_RELOAD_COOLDOWN = 30000; // 30 秒内最多自动 reload 一次，防止 reload 后仍白屏的无限循环
  /** 页面是否疑似白屏：无聊天输入框 + 无实质文字 + 无可视子元素 */
  function pageLooksBlank() {
    try {
      if (!document.body) return false;
      if (document.readyState === "loading") return false; // 加载中不判
      if (findInput()) return false; // 有聊天输入框 → 绝不是白屏
      const text = (document.body.innerText || "").trim();
      if (text.length >= 30) return false; // 有实质文字内容 → 非白屏
      let visible = 0;
      for (let i = 0; i < document.body.children.length; i++) {
        const r = document.body.children[i].getBoundingClientRect();
        if (r.width > 8 && r.height > 8) { visible += 1; break; }
      }
      return visible === 0;
    } catch (e) {
      return false;
    }
  }
  function startWhiteScreenGuard() {
    setInterval(function () {
      if (pageLooksBlank()) {
        whiteStreak += 1;
        if (whiteStreak >= WHITE_STREAK_MAX) {
          whiteStreak = 0;
          if (Date.now() - lastReloadAt < WHITE_RELOAD_COOLDOWN) return; // 冷却期内不重复 reload
          lastReloadAt = Date.now();
          console.log("[WTE] white-screen detected, reloading webview");
          status("white-screen", "检测到页面白屏（无输入框且无内容），自动刷新网页…");
          emit("web-ai-whitescreen", { ts: Date.now() });
          try { window.location.reload(); } catch (e) { /* noop */ }
        }
      } else {
        whiteStreak = 0;
      }
    }, WHITE_CHECK_MS);
  }

  function deliver(payload) {
    const text = String(payload == null ? "" : payload);
    if (!text.trim()) return;
    // RPA 防死循环：注入前先检测风控/非对话页，命中明确风控文案立即熔断（绝不死循环注入重试）。
    // "no-input"（页面可能仍在加载）不在此熔断，交给 attempt 的等待逻辑继续按次数探测。
    const risk0 = detectRiskControl();
    if (risk0 === "risk-page") { rpaAbort(risk0); return; }
    // 注意：不重置 captchaActive —— 用户还没完成验证时，新发送也应继续暂停等待
    chatEntryTried = false;  // 每次发送重置「进入聊天界面」尝试状态
    markPlatformSend();
    console.log("[WTE] deliver", text.length, "chars");

    let tries = 0;
    const tried = [];
    /** 文本是否已确认真的写进网页输入框：发送成功判定（输入框清空）以此为前提 */
    let injectedVerified = false;
    /**
     * 本轮发送基线：以 deliver 开始时的回复区长度为基准，而不是每次 fill 后重设。
     * 真机 21:38 教训：首条已经发出并开始出字，确认逻辑却把「输入框被网页清空」
     * 误判成「注入失败」→ 真实粘贴又发一遍；第二次 fill 把基线重置到已增长的回复上，
     * 2 秒内只多了 15 字（<20）就误报 send-failed → 自愈刷新打断正在生成的回答。
     */
    const replyBaseline = (function () {
      try { return String(replyText() || "").length; } catch (e) { return 0; }
    })();
    /** 本轮是否已确认送达：一旦置位，所有等待/重试/失败分支立即停手，杜绝重复发送 */
    let sendSettled = false;
    /** 本轮是否已经执行过发送动作（点击/回车/真实粘贴）：用于把「发送后输入框清空」判成成功 */
    let sendAttempted = false;
    /** 回复区相对本轮基线是否已增长（≥20 字）——网页已经在回答的铁证 */
    const replyGrew = function () {
      try { return String(replyText() || "").length > replyBaseline + 20; } catch (e) { return false; }
    };

    const reportFail = function (el) {
      const detail = "已试 " + (tried.join("+") || "-") + " | " + describeEl(el) + " | " + describeButtons(el);
      console.log("[WTE] send-failed", detail);
      status("send-failed", "文本已注入，但未找到发送按钮且回车无效。请手动点击发送 | " + detail);
    };

    /** 统一的「已发送」收尾：解除人工抑制并回传状态（真实回车/点击/回车兜底都走这里） */
    const markSent = function (label) {
      if (sendSettled) return; // 幂等：首条已送达后，后续并发路径一律静默退出
      sendSettled = true;
      suppressUser = false;
      if (suppressTimer) {
        clearTimeout(suppressTimer);
        suppressTimer = null;
      }
      console.log("[WTE] sent via", label);
      status("sent", "已发送提示词");
    };

    const verify = function (el, label, attempts, onFail) {
      let n = 0;
      let thinkingWaitCount = 0;
      const tickFn = function () {
        if (sendSettled) return;
        // 回复区相对本轮基线增长 = 网页已经在回答，比「输入框清空」更可靠（千问/豆包常不清空）
        if (replyGrew()) {
          markSent("回复已增长");
          return;
        }
        // 只有「确认文本写进网页后又被清空」才算发送成功。
        // 注入失败时输入框本来就是空的，若不看这个前提就会误报「已发送」，白等 45 秒再切站。
        if (injectedVerified && cleared(el)) {
          markSent(label);
          return;
        }
        // 人工接管：检测到安全验证时暂停自动重试，等用户点「我已完成」（detectCaptcha 内部 5 分钟超时）
        if (detectCaptcha()) {
          setTimeout(tickFn, 600);
          return;
        }
        // AI 正在思考/生成：消息已送达，绝不能切走，耐心等待（上限 5 分钟）
        if (detectThinking()) {
          thinkingWaitCount += 1;
          if (Date.now() - lastThinkingReported > 5000) {
            lastThinkingReported = Date.now();
            status("thinking", "网页正在生成回复，请稍候…");
          }
          if (thinkingWaitCount < 750) { // 750 * 400ms = 5 分钟
            setTimeout(tickFn, 400);
            return;
          }
        }
        if (++n >= attempts) {
          tried.push(label);
          onFail();
          return;
        }
        setTimeout(tickFn, 400);
      };
      setTimeout(tickFn, 400);
    };

    // 最后兜底：轮流点击输入框附近最像发送键的 3 个控件（防止站点改版导致按钮识别失败）
    const forceSend = function (el) {
      if (sendSettled) return;
      const near = nearClickables(el).filter(function (b) {
        return !isDisabled(b) && !NEGATIVE_LABEL.test(labelOf(b));
      });
      near.sort(function (a, b) { return b.getBoundingClientRect().right - a.getBoundingClientRect().right; });
      const list = near.slice(0, 3);
      let i = 0;
      const step = function () {
        if (i >= list.length || cleared(el)) return;
        console.log("[WTE] force click", describeEl(list[i]));
        activate(list[i]);
        i += 1;
        setTimeout(step, 700);
      };
      step();
      verify(el, "force", 10, function () { reportFail(el); });
    };

    const attemptSubmit = function (el) {
      if (sendSettled) return;
      sendAttempted = true;
      try {
        if (el.form && el.form.requestSubmit) {
          console.log("[WTE] try form.requestSubmit");
          el.form.requestSubmit();
        }
      } catch (e) {
        console.log("[WTE] requestSubmit failed", e);
      }
      const btn = findSendButton(el);
      if (btn) activate(btn);
      status("press-enter", "发送仍未生效，已尝试表单提交 + 再次点击");
      verify(el, "submit", 8, function () { forceSend(el); });
    };

    const attemptEnter = function (el) {
      if (sendSettled) return;
      sendAttempted = true;
      console.log("[WTE] retry with Enter");
      pressEnter(el);
      status("press-enter", "发送按钮未生效，改用回车重试");
      verify(el, "enter", 6, function () { attemptSubmit(el); });
    };

    const attempt = function () {
      if (sendSettled) return;
      // 人工接管优先：有安全验证一律暂停，不注入、不发送、不切站
      if (detectCaptcha()) {
        setTimeout(attempt, 1500);
        return;
      }
      // 安全锁：如果 AI 还在生成上一轮回复，绝不注入新需求，等它结束
      if (isGenerating()) {
        if (Date.now() - lastGeneratingReported > 4000) {
          lastGeneratingReported = Date.now();
          status("generating", "网页仍在生成上一个任务，等待完毕后再发送…");
        }
        setTimeout(attempt, 1500);
        return;
      }
      const el = findInput();
      if (!el) {
        // RPA 防死循环：每次等待都先检测风控/非对话页，命中立即熔断（不再无脑重试 20 次）
        const risk = detectRiskControl();
        if (risk) { rpaAbort(risk); return; }
        if (++tries <= 20) {
          // 第 3 次仍找不到输入框：尝试点击「日常」/「新建对话」进入聊天界面（千问工作台场景）
          if (tries === 3) tryEnterChatMode();
          status("waiting-input", "等待网页输入框…");
          setTimeout(attempt, 1000);
          return;
        }
        status("input-missing", "未找到网页输入框，请确认已登录并停留在对话页");
        return;
      }

      fill(el, text);
      // 网页输入框存在 maxlength 等硬限制时会静默截断超长内容：
      // 清空后按更小粒度重新分段，绝不把半截需求发出去
      const got = String(valueOf(el) || "").trim();
      const want = text.trim();
      if (want.length > 0 && got.length > 0 && got.length < want.length * 0.95) {
        if (splitDepth < 2) {
          fill(el, "");
          splitDepth += 1;
          status("input-truncated",
            "网页输入框约限 " + got.length + " 字，已清空并按更小分段重发");
          const rest = partsActive && partIndex >= 1
            ? parts.slice(partIndex - 1).join("")
            : want;
          sendPromptParts(splitText(rest, partChunkSize()));
        } else {
          status("input-truncated",
            "网页输入框字数限制过严（约 " + got.length + " 字），已停止自动发送，请手动检查后发送");
        }
        return;
      }
      const cfg = speedCfg();
      status("inject-pre", "正在注入需求，准备发送...");

      // 填入完成后，检查发送按钮状态：
      // 如果按钮还禁用 → 重新派发事件让 React state 同步 → 等按钮变亮再点
      const waitForButton = function (retryLeft) {
        const btn = findSendButton(el);
        if (!btn) {
          console.log("[WTE] send button not found, falling back to Enter");
          pressEnter(el);
          status("press-enter", "未找到发送按钮，已改用回车");
          verify(el, "enter", 6, function () { attemptSubmit(el); });
          return;
        }
        console.log("[WTE] send btn disabled=" + isDisabled(btn) +
          " desc=" + describeEl(btn) +
          " label=" + labelOf(btn).slice(0, 20) +
          " retryLeft=" + retryLeft);
        if (!isDisabled(btn)) {
          // 按钮已变亮 → 点击发送
          activate(btn);
          // 点击后停留一小段（默认 500ms）确认发送动作完成，避免瞬间连发被网页风控
          status("click-send", "点击发送完成，等待 AI 响应...");
          setTimeout(function () {
            verify(el, "click", 6, function () { attemptEnter(el); });
          }, speedCfg().postClick);
          return;
        }
        if (retryLeft > 0) {
          // 按钮仍然禁用 → 重新同步编辑器状态（Lexical/Slate 只认浏览器编辑管线）
          resyncEditor(el);
          setTimeout(function () { waitForButton(retryLeft - 1); }, 360);
        } else {
          // 重试耗尽 → 强行点一下按钮 / 用 Enter 兜底
          console.log("[WTE] btn still disabled after retries, forcing click anyway");
          activate(btn);
          pressEnter(el);
          status("press-enter", "发送按钮仍禁用，已强制点击 + 回车");
          verify(el, "force", 8, function () { attemptSubmit(el); });
        }
      };

      /**
       * 注入确认成功后的统一收尾：置位 → 快照页面已有代码 → 发送。
       * 发送成功「唯一」判据：输入框被清空（网页自身的 sent 回调经常不触发，不能依赖）。
       * 先按几何特征点发送键，点不动再走 OS 级真实回车；两者都无效则 2 秒后明确报错。
       * JS 注入与系统级真实粘贴两条路径成功后都走这里。
       */
      const acceptFilled = function (el) {
        injectedVerified = true;
        sendAttempted = true; // 从这里开始一定会执行发送动作，供「发送后清空」判定使用
        const gotText = String(valueOf(el) || "");
        console.log("[WTE] composer", describeEl(el), "filled:true len:", gotText.length);
        status("filled", "已填入提示词（" + describeEl(el) + "）");
        // 快照页面里已有的代码块：只回传这条提示词之后新出现的代码
        lastCode = extractCode(replyText());
        lastReplyText = replyText();
        lastReplyLen = lastReplyText.length;

        const failSend = function () {
          if (sendSettled) return;
          // 假失败防线：输入框没清空，但回复区已明显增长 = 消息其实已经送达并开始回答。
          // 21:38 真机就是在这里误报，随后触发自愈刷新，把正在生成的答案打断。
          if (replyGrew()) {
            console.log("[WTE] send-failed suppressed: reply grew");
            markSent("回复已增长");
            return;
          }
          console.log("[WTE] send failed: composer not cleared");
          // 分段队列必须就地终止：某一段根本发不出去时，继续发后面每一段只会
          // 反复清空/填入同一个输入框、白烧站点风控额度，用户看到的是"8 段全失败"。
          // （V8.4.1 真机教训：6 个字的需求被切成 8 段，每段都失败）
          if (partsActive) {
            partsActive = false;
            partCooling = false;
            splitDepth = 0;
            status(
              "parts-aborted",
              "第 " + (partIndex + 1) + "/" + parts.length + " 段发送失败，已终止分段队列（网页输入框没清空，请手动点一次发送）",
            );
          } else {
            status("send-failed", "发送失败：输入框未被清空，请手动点击发送");
          }
        };
        // 每 200ms 轮询「输入框是否被清空」；点击发送满 2 秒未清空 → 改用真实回车再给 2 秒
        // 真机 11-19 04:39：豆包已开始输出（首字 12s、+143 字），输入框却没被清空，
        // 平台据此判「发送失败」→ 触发自愈 → 选择器被改坏 → 整轮报废。
        // 所以判据不能只有「清空」：回复区比**本轮 deliver 开始**时变长同样是铁证。
        // 注意：这里必须用 deliver 基线，不能每次 fill 后重置 lastReplyLen——
        // 第二次真实粘贴会把基线重置到已增长的回复上，随后正常的 +15 字增长就检测不到。
        const replyGrewAfterFill = replyGrew;
        const waitCleared = function (left, how) {
          if (sendSettled) return;
          if (cleared(el) || replyGrewAfterFill()) {
            if (!cleared(el)) {
              console.log("[WTE] composer not cleared but reply grew -> treat as sent");
            }
            markSent(how);
            return;
          }
          if (left > 0) {
            setTimeout(function () { waitCleared(left - 1, how); }, 200);
            return;
          }
          if (how === "点击发送") {
            // 点击没反应：先再看一眼回复区，已经在出字就绝不补发（补发会重复提问）
            if (replyGrew()) { markSent("回复已增长"); return; }
            // 点击没反应：把焦点交还输入框，再请求 OS 级真实回车（豆包/千问都吃这一套）
            try { el.focus(); } catch (e) { /* ignore */ }
            sendAttempted = true;
            emit("web-ai-realenter", { seq: promptSeq, ts: Date.now() });
            status("press-enter", "点击发送未生效，已改用系统级真实回车");
            waitCleared(10, "真实回车");
            return;
          }
          failSend();
        };

        const btn = findSendButton(el);
        if (btn && !isDisabled(btn)) {
          sendAttempted = true;
          activate(btn);
          status("click-send", "已点击发送按钮，等待输入框清空确认…");
          setTimeout(function () { waitCleared(10, "点击发送"); }, 200);
          return;
        }
        // 没找到按钮或按钮禁用：直接走系统级真实回车
        sendAttempted = true;
        emit("web-ai-realenter", { seq: promptSeq, ts: Date.now() });
        waitCleared(10, "真实回车");
      };

      /**
       * 系统级真实粘贴的确认轮询：Rust 完成「点击 + Ctrl+V」约需 0.3~0.5s，
       * 之后富文本编辑器异步渲染 HTML，最多等 5 秒（25 × 200ms）。
       */
      const waitRealPaste = function (target, want, left) {
        if (sendSettled) return;
        if (replyGrew()) {
          console.log("[WTE] real paste skipped: reply already growing");
          markSent("回复已增长");
          return;
        }
        const el2 = target && target.isConnected ? target : (findInput() || target);
        if (containsText(valueOf(el2), want)) {
          acceptFilled(el2);
          return;
        }
        if (left > 0) {
          setTimeout(function () { waitRealPaste(el2, want, left - 1); }, 200);
          return;
        }
        console.log("[WTE] inject-failed (real paste also failed)");
        status("inject-failed", "注入失败：网页未接收文本（" + describeEl(el2) + "）");
      };

      /**
       * 注入校验：框架重渲染时可能把刚塞进去的文本抹掉（千问的富文本编辑器尤其如此）。
       * 500ms 后复查；没文本就聚焦重塞一次；仍失败则改走 OS 级真实粘贴兜底，
       * 真实粘贴也进不去才如实报 inject-failed —— 绝不把「输入框本来就是空的」当成「已发送」。
       */
      const confirmInjected = function (retryLeft) {
        if (sendSettled) return;
        // 回复区已经出字：消息其实早送出去了，绝不能再走真实粘贴补发一遍
        if (replyGrew()) {
          console.log("[WTE] inject verify skipped: reply already growing");
          markSent("回复已增长");
          return;
        }
        const gotText = String(valueOf(el) || "");
        if (containsText(gotText, text)) {
          acceptFilled(el);
          return;
        }
        // 已经执行过发送动作，且输入框现在是空的 —— 这是网页接收发送后的正常清空，
        // 不是注入失败；再补一次真实粘贴只会把同一条需求发两遍。
        if (!gotText.trim() && sendAttempted) {
          console.log("[WTE] composer empty after send attempt -> treat as sent");
          markSent("发送后输入框已清空");
          return;
        }
        if (retryLeft > 0) {
          console.log("[WTE] inject verify empty, retry forceInject");
          status("inject-retry", "网页未接收注入文本，正在重试…");
          forceInject(el, text);
          setTimeout(function () { confirmInjected(retryLeft - 1); }, 500);
          return;
        }
        // JS 注入被富文本编辑器丢弃 → 交给平台做 OS 级真实粘贴（不受 isTrusted 校验限制）
        console.log("[WTE] inject-failed by JS, requesting system-level real paste");
        status("inject-realpaste", "网页忽略了 JS 注入，正在改用系统级真实粘贴…");
        requestRealPaste(el, text);
        waitRealPaste(el, text, 25);
      };
      setTimeout(function () { confirmInjected(1); }, 500);
    };
    attempt();
  }

  /**
   * 站点限流预检（真机 21:32 教训）：
   * DeepSeek 额度耗尽时输入框照收文字，但「发送」点了不生效——平台会白填四段、
   * 每段都回「发送失败」，要等 45 秒静默超时才切站。所以注入前先扫页面横幅，
   * 命中限流就一个字都不填，直接报 site-limited 让前端立刻换站点。
   */
  function siteLimitedReason() {
    try {
      const full = String(document.body ? document.body.innerText : "");
      if (!full) return "";
      // 真机 11-19 01:00：DeepSeek 的额度墙横幅在长会话页尾，只扫前 3000 字必漏检。
      // 先扫尾部 8K（横幅最常出现的位置），再全文兜底。短语表与 LIMIT_SIGNS 同源，
      // 避免「一处改了、另一处没改」的老毛病（tests/engineLimit.spec.ts 会校验）。
      const low = full.toLowerCase();
      const tail = low.slice(-8000);
      for (const sign of LIMIT_SIGNS) {
        const s = String(sign).toLowerCase();
        if (tail.indexOf(s) >= 0) return sign;
      }
      for (const sign of LIMIT_SIGNS) {
        const s = String(sign).toLowerCase();
        if (low.indexOf(s) >= 0) return sign;
      }
      return "";
    } catch (e) {
      return "";
    }
  }

  /** 单条发送：提问序号 +1，代码事件使用该序号 */
  function sendPrompt(text) {
    const payload = String(text == null ? "" : text);
    if (!payload.trim()) return;
    // 限流站点不接受任何注入：先探再填，别把需求喂进一个发不出去的输入框
    const limited = siteLimitedReason();
    if (limited) {
      status(
        "engine-limited",
        "当前站点限流（命中「" + limited + "」），本轮未注入，立刻换站点"
      );
      return;
    }
    splitDepth = 0; // 每条新提问都从标准分段长度开始
    // 超过站点输入上限时不直发，改为分段，避免被输入框截断后只发出半截
    if (payload.length > partChunkSize()) {
      status("long-prompt", "提示词超过站点输入上限，改为分段发送");
      sendPromptParts([payload]);
      return;
    }
    promptSeq += 1;
    // 网页监工 Agent：记录需求原文并判定是否大屏/看板（完整性强校验需要）
    lastUserText = payload;
    currentBoardReq = BOARD_INTENT_RE.test(payload);
    snapshot();
    deliver(payload);
  }

  /** 按行切分为不超过 max 字符的片段（JS 兜底，正常由 Rust 切好传入） */
  function splitText(text, max) {
    // 无论调用方给多大，都不能超过站点输入上限（并留出分段前缀）
    const want = max > 0 ? max : inputCap();
    const cap = Math.max(MIN_PART_CHARS, Math.min(want, partChunkSize()));
    const out = [];
    let cur = "";
    const flush = function () {
      if (cur) {
        out.push(cur);
        cur = "";
      }
    };
    String(text || "").split(/\r?\n/).forEach(function (line) {
      let rest = line + "\n";
      // 单行超长时按字符硬切，避免某段超过输入框上限被截断
      if (rest.length > cap) {
        flush();
        while (rest.length > cap) {
          out.push(rest.slice(0, cap));
          rest = rest.slice(cap);
        }
      }
      if (!rest) return;
      if (cur.length + rest.length > cap) flush();
      cur += rest;
    });
    flush();
    return out.length ? out : [String(text || "")];
  }

  /** 分段发送：每段发送后等待网页静默 3 秒再发下一段，最后一段结束后才回传代码 */
  function sendPromptParts(list) {
    const arr = (Array.isArray(list) ? list : []).map(function (s) {
      return String(s == null ? "" : s);
    }).filter(function (s) { return s.trim().length > 0; });
    if (!arr.length) return;
    // 站点设置了输入上限时，每段再按该上限拆一遍，防止发出去的段落超限被截断
    const size = partChunkSize();
    const finalParts = [];
    arr.forEach(function (seg) {
      splitText(seg, size).forEach(function (piece) { finalParts.push(piece); });
    });
    parts = finalParts;
    partIndex = 0;
    partsActive = true;
    partGrew = false;
    partCooling = false;
    partsGen += 1;
    promptSeq += 1;
    snapshot();
    pumpNextPart();
  }

  function pumpNextPart() {
    if (!partsActive || partCooling) return;
    // 段与段之间站点可能刚好被限流：这里再探一次，命中就终止队列，不再逐段撞墙
    if (partIndex > 0) {
      const limited = siteLimitedReason();
      if (limited) {
        partsActive = false;
        partCooling = false;
        splitDepth = 0;
        status("engine-limited", "当前站点限流（命中「" + limited + "」），分段队列已终止，换站点");
        return;
      }
    }
    if (partIndex >= parts.length) {
      partsActive = false;
      partCooling = false;
      splitDepth = 0;
      status("generation-done", "分段发送完毕，等待网页输出最终代码");
      // 最后一段的静默已经到点：再走一轮 3 秒防抖后进入正常提取
      scheduleQuiet();
      return;
    }
    const total = parts.length;
    const i = partIndex + 1;
    const gen = partsGen;
    const fire = function () {
      if (!partsActive || gen !== partsGen) return;
      partCooling = false;
      partIndex += 1;
      partGrew = false;
      partSentAt = Date.now();
      lastGrowthAt = Date.now();
      status("sending-part", "正在发送第 " + i + "/" + total + " 段…");
      deliver(
        // 只保留中性的分段编号：绝不向网页发送「等待后续片段 / 请继续输出」之类的内部指令，
        // 否则网页 AI 会把这些指令当成用户需求，自动生成同名对话，污染整个聊天历史。
        "【第 " + i + "/" + total + " 段】\n\n"
        + parts[i - 1],
      );
      // 即使这段网页没有输出，3 秒后也继续发下一段，避免整条队列卡住
      scheduleQuiet();
    };
    // 第 2 段起：上一段回复完毕后再强制休息 2 秒，避免连续刷新触发风控
    const gap = i > 1 ? speedCfg().gap : 0;
    if (gap > 0) {
      partCooling = true;
      status("part-cooldown", "休息 " + Math.round(gap / 1000) + " 秒后发送下一段...");
      setTimeout(fire, gap);
      return;
    }
    fire();
  }

  /**
   * 长文本兜底：单条消息优先，超过硬上限才分段。
   * 分段发送会让网页 AI 在 Part 1/4 就开始作答，后续几段再插进去会彻底打乱上下文；
   * 主流站点单条能吃下数千字，只有真正的超长文本（>8000 字）才值得分段。
   */
  function fallbackLongSend(text, list, segments, reason) {
    const SINGLE_HARD_LIMIT = 8000;
    if (text.length <= SINGLE_HARD_LIMIT) {
      status("upload-unavailable", reason + "，改为单条发送（" + text.length + " 字）");
      sendPrompt(text);
      return;
    }
    status("upload-unavailable", reason + "，文本过长，改为分段发送（共 " + (segments || list.length) + " 段）");
    sendPromptParts(list);
  }

  /**
   * 长文本优先走「临时文件 + 网页文件输入框」：
   * Rust 已把完整文本写入临时文件，这里用文本内容构造同名 File 注入 input[type=file]，
   * 成功则只发一句短指令让 AI 阅读附件；找不到文件入口或注入失败时，
   * 先按单条消息发送（<=8000 字），只有真正超长才退回分段。
   */
  function sendPromptWithFile(instruction, fileName, content, fallbackParts) {
    // 限流页绝不注入（附件/分段都不行），先报 site-limited 让前端换站
    const limited0 = siteLimitedReason();
    if (limited0) {
      status("engine-limited", "当前站点限流（命中「" + limited0 + "」），本轮未注入，立刻换站点");
      return;
    }
    const text = String(content == null ? "" : content);
    const list = (Array.isArray(fallbackParts) && fallbackParts.length)
      ? fallbackParts
      : splitText(text, MAX_PART_CHARS);
    const inputs = Array.from(document.querySelectorAll('input[type="file"]'));
    const target = inputs.filter(function (x) { return !x.disabled; })[0] || null;
    if (!target) {
      // 段数要按「站点单段上限细分后」的真实段数报，否则会出现
      // 「改为分段发送（共 8 段）」紧接着「Part 1/15…」的自相矛盾日志（真机实测）。
      let realTotal = 0;
      const size = partChunkSize();
      list.forEach(function (seg) { realTotal += splitText(seg, size).length; });
      fallbackLongSend(text, list, realTotal || list.length, "网页没有文件入口");
      return false;
    }
    try {
      const dt = new DataTransfer();
      dt.items.add(new File([text], String(fileName || "webtoexe-prompt.txt"), { type: "text/plain" }));
      target.files = dt.files;
      target.dispatchEvent(new Event("input", { bubbles: true }));
      target.dispatchEvent(new Event("change", { bubbles: true }));
      if (!target.files || target.files.length === 0) {
        fallbackLongSend(text, list, list.length, "文件未进入网页附件框");
        return false;
      }
      status("file-attached", "已附加长文本文件：" + String(fileName || "webtoexe-prompt.txt"));
      setTimeout(function () {
        sendPrompt(String(instruction || "请阅读附件后按要求重新输出完整的源码。"));
      }, 1200);
      return true;
    } catch (e) {
      fallbackLongSend(text, list, list.length, "附加文件失败");
      return false;
    }
  }

  /**
   * 截图转代码：把本地图片（base64）构造为 File 注入网页的 input[type=file]，
   * 附件进入网页后自动发送一句指令，让多模态 AI 参考图片写程序。
   */
  /** 找网页里可写的文件输入框（跳过 disabled 的） */
  function findFileInput() {
    const inputs = Array.from(document.querySelectorAll('input[type="file"]'));
    return inputs.filter(function (x) { return !x.disabled; })[0] || null;
  }

  /** 把 File 塞进 input 并派发 change（站点靠 change 事件读文件） */
  function feedFileInput(target, file) {
    const dt = new DataTransfer();
    dt.items.add(file);
    target.files = dt.files;
    target.dispatchEvent(new Event("input", { bubbles: true }));
    target.dispatchEvent(new Event("change", { bubbles: true }));
    return !!(target.files && target.files.length);
  }

  /**
   * 上传入口不在 DOM 里时，先点「附件/图片」按钮把它唤出来。
   * 豆包这类站点是「点 + 号才创建 input[type=file]」，直接查 input 永远查不到 ——
   * 这就是儿童模式「物品拆解」一直报「网页没有文件入口」的真因。
   */
  function clickUploadEntry() {
    const RE = /(上传|附件|图片|照片|图像|文件|upload|attach|image|photo|file)/i;
    const SKIP = /(发送|停止|send|stop|语音|麦克风|mic)/i;
    const nodes = Array.from(
      document.querySelectorAll('button, [role="button"], [class*="upload"], [class*="attach"]'),
    );
    for (let i = 0; i < nodes.length; i++) {
      const el = nodes[i];
      if (!visible(el)) continue;
      const label = [
        el.getAttribute("aria-label"),
        el.getAttribute("title"),
        String(el.innerText || "").trim().slice(0, 40),
      ]
        .filter(Boolean)
        .join(" ");
      if (!label || SKIP.test(label) || !RE.test(label)) continue;
      try {
        el.click();
      } catch (e) {
        return false;
      }
      return true;
    }
    return false;
  }

  /** 粘贴注入：连附件按钮都没有时的最后一条路，交给站点自己的 paste 上传处理 */
  function pasteFileIntoComposer(file) {
    let input = null;
    try {
      input = findInput();
    } catch (e) {
      input = null;
    }
    if (!input) return false;
    try {
      const dt = new DataTransfer();
      dt.items.add(file);
      const ev = new ClipboardEvent("paste", {
        bubbles: true,
        cancelable: true,
        clipboardData: dt,
      });
      if (input.focus) input.focus();
      input.dispatchEvent(ev);
      return true;
    } catch (e) {
      return false;
    }
  }

  function sendImagePrompt(base64, mime, fileName, prompt) {
    const name = String(fileName || "screenshot.png");
    const type = mime || "image/png";
    let file = null;
    try {
      const bin = atob(String(base64 || ""));
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      file = new File([bytes], name, { type: type });
    } catch (e) {
      status("upload-failed", "图片数据解码失败：" + (e && e.message ? e.message : e));
      return false;
    }
    const p = prompt === null || prompt === undefined ? null : String(prompt);
    function afterAttach(how) {
      status("file-attached", "已附加图片（" + how + "）：" + name);
      // prompt 为空串/whitespace → 只注图不发 prompt（等后续文字一起发）
      if (p && p.trim()) {
        setTimeout(function () {
          sendPrompt(p);
        }, 1200);
      }
    }
    // ① 页面上已有现成 input[type=file]：直接喂
    const direct = findFileInput();
    if (direct && feedFileInput(direct, file)) {
      afterAttach("文件输入框");
      return true;
    }
    // ② 点「附件/图片」按钮让它创建 input，最多轮询 1.2s（站点是异步挂载的）
    let clicked = false;
    try {
      clicked = clickUploadEntry();
    } catch (e) {
      clicked = false;
    }
    function waitAndFeed(left) {
      const t = findFileInput();
      if (t && feedFileInput(t, file)) {
        afterAttach("附件按钮");
        return true;
      }
      if (left <= 0) {
        // ③ 最后兜底：把图片塞进 composer 的 paste 事件
        if (pasteFileIntoComposer(file)) {
          afterAttach("粘贴注入");
          return true;
        }
        status(
          "upload-unavailable",
          clicked
            ? "点了附件按钮但图片仍未进入网页附件框，请在网页里手动点「+」上传一次"
            : "网页没有文件入口，图片未能附加（该站点可能不支持图片上传）",
        );
        return false;
      }
      setTimeout(function () {
        waitAndFeed(left - 1);
      }, 300);
      return null;
    }
    return waitAndFeed(4) === true;
  }

  // ---------- 启动 ----------

  // ---------- 副脑 RPA 问答（三级降级第 1 级） ----------
  let brainBusy = false;

  /** askBrain(prompt, timeoutMs)：代发副脑问题，收集纯文本新回复。
   *  结果经 web-ai-brain-reply 事件回传 { ok, text?, reason? }；前端配 30s 超时降级。 */
  function askBrain(prompt, timeoutMs) {
    if (brainBusy) {
      emit("web-ai-brain-reply", { ok: false, reason: "busy" });
      return;
    }
    const text = String(prompt == null ? "" : prompt).trim();
    if (!text) {
      emit("web-ai-brain-reply", { ok: false, reason: "empty" });
      return;
    }
    brainBusy = true;
    const deadline = Date.now() + (timeoutMs || 30000);
    const baseline = replyText();
    let candidate = "";
    let stableAt = 0;
    let timer = null;
    function finish(ok, value, reason) {
      if (!brainBusy) return;
      brainBusy = false;
      if (timer) clearInterval(timer);
      if (ok) {
        emit("web-ai-brain-reply", { ok: true, text: String(value || "").slice(0, 8000) });
      } else {
        emit("web-ai-brain-reply", { ok: false, reason: reason || "failed" });
      }
    }
    try {
      sendPrompt(text);
    } catch (e) {
      brainBusy = false;
      emit("web-ai-brain-reply", { ok: false, reason: "send:" + (e && e.message ? e.message : e) });
      return;
    }
    timer = setInterval(function () {
      if (Date.now() > deadline) {
        finish(false, null, "timeout");
        return;
      }
      const t = replyText();
      if (!t) { candidate = ""; stableAt = 0; return; }
      // 新回复：同容器追加则取增量，新容器则取整段
      let fresh = "";
      if (baseline && t.indexOf(baseline) === 0 && t.length > baseline.length + 4) {
        fresh = t.slice(baseline.length);
      } else if (t !== baseline && t.trim().length >= 4) {
        fresh = t;
      }
      if (!fresh) { candidate = ""; stableAt = 0; return; }
      if (fresh === candidate) {
        if (!stableAt) stableAt = Date.now();
        // 静默 1.5 秒视为输出结束
        if (Date.now() - stableAt >= 1500) finish(true, fresh.trim());
        return;
      }
      candidate = fresh;
      stableAt = 0;
    }, 500);
  }

  // ---------- 自愈：精简 DOM 提取（过滤脚本样式，≤5000 字符） ----------
  function extractDom() {
    const MAX = 5000;
    const KEEP = ["id", "class", "placeholder", "type", "role", "aria-label", "contenteditable"];
    const SKIP = { script: 1, style: 1, svg: 1, noscript: 1, link: 1, meta: 1 };
    const out = [];
    let size = 0;
    function walk(el, depth) {
      if (size > MAX || depth > 6 || !el || el.nodeType !== 1) return;
      const tag = el.tagName.toLowerCase();
      if (SKIP[tag]) return;
      let attrs = "";
      for (const a of KEEP) {
        const v = el.getAttribute && el.getAttribute(a);
        if (v) attrs += " " + a + '="' + String(v).slice(0, 60) + '"';
      }
      const pad = "  ".repeat(depth);
      const kids = el.children ? Array.prototype.slice.call(el.children) : [];
      if (!kids.length) {
        const txt = String(el.innerText || "").trim().slice(0, 40);
        const line = pad + "<" + tag + attrs + ">" + txt + "</" + tag + ">";
        out.push(line); size += line.length;
        return;
      }
      const open = pad + "<" + tag + attrs + ">";
      out.push(open); size += open.length;
      for (const k of kids) walk(k, depth + 1);
      const close = pad + "</" + tag + ">";
      out.push(close); size += close.length;
    }
    walk(document.body || document.documentElement, 0);
    let s = out.join("\n");
    if (s.length > MAX) s = s.slice(0, MAX) + "\n<!-- truncated -->";
    return s;
  }

  /** reportDom()：提取精简 DOM 并经 web-ai-dom 事件回传（eval 无法回传值，走事件）。 */
  function reportDom() {
    let dom = "";
    try { dom = extractDom(); } catch (e) { /* ignore */ }
    emit("web-ai-dom", { dom: dom });
  }

  window.__WTE_BRIDGE__ = {
    version: 4,
    sendPrompt: sendPrompt,
    sendPromptParts: sendPromptParts,
    sendPromptWithFile: sendPromptWithFile,
    /** 截图转代码：图片附件注入 + 自动发送指令 */
    sendImagePrompt: sendImagePrompt,
    /** 副脑 RPA 问答：代发问题并回传纯文本回复（web-ai-brain-reply 事件） */
    askBrain: askBrain,
    /** 自愈：提取精简 DOM 并回传（web-ai-dom 事件） */
    reportDom: reportDom,
    /** 手动/超时兜底：立即全页扫描代码块并回传（web-ai-code 事件） */
    forceExtract: forceExtract,
    /** 用户/总控叫停：物理停止本轮抓取与自动重试（不会影响下一轮新需求） */
    stopCapture: stopCapture,
    /**
     * 输入框接管开关（专业模式挂载后由 Rust set_web_takeover 打开）：
     * true = 网页内手动发送先拦下，交由平台注入协议后统一发送；
     * false = 保持纯网页聊天（发送后平台再被动接管）。
     */
    setTakeOver: function (flag) {
      takeOverUserSend = !!flag;
      // F2：把「真实生效值」主动上报。宿主 eval 拿不到返回值，
      // 但能用这条事件与自己的期望状态对账 —— 桥接未注入时的假成功由此暴露。
      emit("web-ai-takeover", {
        enabled: takeOverUserSend,
        expect: !!flag,
        applied: takeOverUserSend === !!flag,
        ts: Date.now(),
      });
      return takeOverUserSend;
    },
    getTakeOver: function () { return takeOverUserSend; },
    /** 平台处理结束（含 MCP/闲聊不发送、失败兜底）时释放提交锁 */
    releaseSubmitHold: releaseSubmitHold,
    /** 拟人化发送节奏：fast（极速）| normal（正常，默认）| slow（慢速演示） */
    setSpeed: setSpeed,
    getSpeed: function () { return "normal"; },
    /** 任务隔离：点击网页「新建对话」，返回是否成功 */
    newChat: newChat,
    /** 人工接管：用户完成验证码后恢复自动流程 */
    resumeCaptcha: resumeCaptcha,
    /** 降级切站前清空输入框，防止上一个站点的半截文本残留 */
    clearInput: clearInput,
    /** 探测当前是否处于验证码人工接管状态 */
    isCaptchaActive: function () { return captchaActive; },
    /** 复制按钮兜底：DOM 抓码失败时逐块点击网页「复制」并回传 copy-block 事件 */
    _capture: {
      copyAllBlocks: copyAllBlocks,
    },
    /** 单元测试/调试入口：抓取完整性闸门（缺 #include 的残片绝不送编译） */
    _verify: {
      completeness: completenessIssue,
      validate: validateCode,
      truncated: isSourceTruncatedReason,
    },
    /** 单元测试/调试入口：验证码探测与接管状态机（产品自动流程不会调用） */
    _captcha: {
      probe: probeCaptcha,
      detect: detectCaptcha,
      resume: resumeCaptcha,
      isActive: function () { return captchaActive; },
      since: function () { return captchaSince; },
      /** 半自动滑块：量取手柄/图片几何（结果经 web-ai-status 回传） */
      sliderInfo: sliderInfo,
      /** 半自动滑块：拖拽后复核（结果经 web-ai-status 回传，通过则自动恢复） */
      checkAfterDrag: checkAfterDrag,
    },
    /** 单元测试/调试入口：生成中状态识别（防止「深度思考」等开关被误判） */
    _thinking: {
      detect: detectThinking,
      generating: isGenerating,
    },
    /** 单元测试/调试入口：输入框定位与文本注入（原生 Setter + InputEvent） */
    _inject: {
      findInput: findInput,
      pick: pickComposer,
      candidates: inputCandidates,
      fill: fill,
      force: forceInject,
      contains: containsText,
      valueOf: valueOf,
      realPaste: requestRealPaste,
    },
    /** 自动打回：输入框占用检测 + 纠错指令注入发送（结果通过 web-ai-reject 事件回传） */
    hasComposerText: composerHasText,
    sendCorrection: sendCorrection,
    /** 单元测试/调试入口：RPA 风控检测与白屏判定（产品自动流程不直接调用） */
    _risk: {
      detect: detectRiskControl,
      blank: pageLooksBlank,
      abort: rpaAbort,
    },
    emit: emit,
  };

  function boot() {
    bootObserver();
    // F2：页面导航后桥接是全新实例，接管开关已回到默认 false。
    // 主动把真实状态上报一次，宿主据此立刻重新对齐（否则会一直以为上一页的设置还在）。
    emit("web-ai-takeover", {
      enabled: takeOverUserSend,
      expect: null,
      applied: null,
      boot: true,
      ts: Date.now(),
    });
    // Webview 白屏监测：页面大面积空白 → 自动 reload（防白屏崩溃）
    startWhiteScreenGuard();
    // 历史对话可能已含代码块：先建立基线，之后只回传“新出现”的代码
    setTimeout(function () {
      if (!baselineDone) {
        baselineDone = true;
        snapshot();
      }
      status("ready", siteName() + " 网页桥接已就绪");
      watchLogin();
      watchPageModal();
    }, BASELINE_MS);

    // ---------- 网页弹窗探测：任何大覆盖弹窗出现 → 通知宿主隐藏 HTML 悬浮岛 ----------
    let modalOpen = false;
    let modalCheckTimer = null;
    /** 候选元素是否算「大弹窗」：可见 + fixed/absolute + 覆盖视口 ≥15% + 不包含聊天输入框 */
    function modalCandidate(el) {
      if (!el || el.nodeType !== 1 || el === document.body || el === document.documentElement) return false;
      let cs;
      try { cs = window.getComputedStyle(el); } catch (e) { return false; }
      if (!cs || cs.display === "none" || cs.visibility === "hidden" || cs.opacity === "0") return false;
      const pos = cs.position;
      if (pos !== "fixed" && pos !== "absolute") return false;
      const zi = parseInt(cs.zIndex, 10);
      if (!isNaN(zi) && zi < 0) return false; // 负 z 的多是装饰背景层
      const r = el.getBoundingClientRect();
      if (r.width < 220 || r.height < 160) return false;
      const ix = Math.max(0, Math.min(r.right, window.innerWidth) - Math.max(r.left, 0));
      const iy = Math.max(0, Math.min(r.bottom, window.innerHeight) - Math.max(r.top, 0));
      if (ix * iy < window.innerWidth * window.innerHeight * 0.15) return false;
      // 关键排除：聊天输入框所在的「应用骨架」不算弹窗（网页主容器常是 fixed 全屏）
      const input = findInput();
      if (input && (el.contains(input) || input.contains(el))) return false;
      return true;
    }
    function detectPageModal() {
      // 策略一：常见弹窗类名 / role 特征（覆盖绝大多数框架的 Modal/Dialog/Drawer）
      let nodes = [];
      try {
        nodes = document.querySelectorAll(
          '[role="dialog"], [aria-modal="true"],' +
          'div[class*="modal"], div[class*="Modal"], div[class*="dialog"], div[class*="Dialog"],' +
          'div[class*="overlay"], div[class*="Overlay"], div[class*="mask"], div[class*="Mask"],' +
          'div[class*="popup"], div[class*="Popup"], div[class*="drawer"], div[class*="Drawer"],' +
          'div[class*="sheet"], div[class*="Sheet"]'
        );
      } catch (e) { /* ignore */ }
      for (let i = 0; i < nodes.length; i++) {
        if (modalCandidate(nodes[i])) return true;
      }
      // 策略二：类名对不上的自研弹窗（如 DeepSeek 登录框）——取视口中心栈里的
      // fixed/absolute 高 z 大覆盖层（遮罩和对话框 z 一般 ≥100，装饰层 ≤0 被过滤）
      let stacks;
      try {
        stacks = [
          [window.innerWidth / 2, window.innerHeight / 2],
          [window.innerWidth / 2, window.innerHeight / 3],
          [window.innerWidth / 2, (window.innerHeight * 2) / 3],
        ];
      } catch (e) { return false; }
      for (let p = 0; p < stacks.length; p++) {
        let els = [];
        try { els = document.elementsFromPoint(stacks[p][0], stacks[p][1]); } catch (e) { continue; }
        for (let i = 0; i < Math.min(els.length, 12); i++) {
          const el = els[i];
          if (!el || el.nodeType !== 1) continue;
          let cs;
          try { cs = window.getComputedStyle(el); } catch (e) { continue; }
          if (!cs) continue;
          const zi = parseInt(cs.zIndex, 10);
          if (isNaN(zi) || zi < 50) continue; // 中心栈策略只认高 z 层
          const r = el.getBoundingClientRect();
          if (r.width < 220 || r.height < 160) continue;
          const cov = Math.min(r.width, window.innerWidth) * Math.min(r.height, window.innerHeight);
          if (cov < window.innerWidth * window.innerHeight * 0.3) continue;
          const input2 = findInput();
          if (input2 && el.contains(input2)) continue;
          return true;
        }
      }
      return false;
    }
    function checkPageModal() {
      let open = false;
      try { open = detectPageModal(); } catch (e) { return; }
      if (open === modalOpen) return;
      modalOpen = open;
      emit("web-ai-modal", { open: open, ts: Date.now() });
      status(open ? "page-modal-open" : "page-modal-close", open ? "检测到网页弹窗，悬浮岛已临时隐藏" : "网页弹窗已关闭，悬浮岛恢复显示");
    }
    function watchPageModal() {
      checkPageModal();
      // DOM 变化防抖 300ms 后复查（弹窗插入/移除都会触发）
      let mo = null;
      try {
        mo = new MutationObserver(function () {
          if (modalCheckTimer) clearTimeout(modalCheckTimer);
          modalCheckTimer = setTimeout(checkPageModal, 300);
        });
        mo.observe(document.body || document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ["class", "style"] });
      } catch (e) { /* ignore */ }
      // 兜底轮询：MutationObserver 漏报（纯 style 内联变化等）也能在 1.5s 内跟上
      const poll = setInterval(checkPageModal, 1500);
      onCleanup(function () {
        if (mo) mo.disconnect();
        clearInterval(poll);
        if (modalCheckTimer) clearTimeout(modalCheckTimer);
      });
    }

    // ---------- 登录态检测 ----------
    let loginState = null; // null=未知 true=已登录 false=需要登录
    function watchLogin() {
      const check = function () {
        const hasInput = !!findInput();
        if (hasInput) {
          if (loginState !== true) {
            loginState = true;
            status("login-ok", "已检测到输入框，登录状态正常");
          }
          return;
        }
        // 没有输入框：必须同时看到显式的「登录」按钮，才判定为未登录；
        // 否则只是 DOM 还没渲染完 / 页面结构变异，不报「会话过期」
        const loginBtn = selectAll("button, a, [role='button']").filter(visible).filter(function (el) {
          const txt = (el.innerText || el.textContent || "").trim();
          return /^(登录|登陆|log\s*in|sign\s*in)$/i.test(txt);
        });
        if (loginBtn.length > 0) {
          if (loginState !== false) {
            loginState = false;
            status("login-required", "未检测到输入框：请先登录 " + siteName() + "（点击网页上的登录按钮）");
          }
        } else {
          // 没输入框也没登录按钮：大概率页面还在加载或 DOM 结构变了，等待而不是报错
          status("login-loading", "[WARN] 网页加载中或结构变异，等待输入框出现…");
          probeComposer();
          maybeReturnToChat();
        }
      };
      check();
      var _loginTimer = setInterval(check, 8000);
      onCleanup(function () { clearInterval(_loginTimer); });
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, { once: true });
  } else {
    boot();
  }

  status("boot", siteName() + " 网页桥接已注入");
})();
