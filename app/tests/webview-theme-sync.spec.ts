// @vitest-environment jsdom
// 桥接「宿主主题同步」模块测试：从 web_ai_bridge.js 原文里截取主题段，
// 在 jsdom 里真实执行，验证「强制 CSS 调色板注入（绝不反色）+ 原生开关拨动
// + 站点主题按钮自动点击」三件套。
//
// 为什么不 mock 而是跑原文：桥接是 Rust include_str! 直接内嵌的脚本，
// 测试必须贴着交付物跑，才能发现「手改了源码忘了语法/变量名」这类事故。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/** 从桥接脚本里截出主题模块（从段首注释到下一段 const QUIET_MS 之前）。 */
function themeModuleSource(): string {
  const file = resolve(__dirname, "../src-tauri/scripts/web_ai_bridge.js");
  const src = readFileSync(file, "utf8");
  const start = src.indexOf("// ---------- 宿主主题");
  const end = src.indexOf("const QUIET_MS");
  expect(start, "找不到主题段起点").toBeGreaterThan(-1);
  expect(end, "找不到主题段终点").toBeGreaterThan(start);
  return src.slice(start, end);
}

/** 在当前 jsdom 全局里执行一份全新的主题模块（全新闭包，互不串味）。 */
function loadThemeModule() {
  // 清掉上一份实例的状态，保证每次都是全新桥接
  delete (window as unknown as Record<string, unknown>).__WTE_BRIDGE__;
  delete (window as unknown as Record<string, unknown>).__WTE_APPLY_THEME__;
  delete (window as unknown as Record<string, unknown>).__WTE_THEME_MODE__;
  localStorage.clear();
  document.getElementById("__wte_theme")?.remove();
  // eslint-disable-next-line no-new-func
  new Function(themeModuleSource())();
  const apply = (window as unknown as {
    __WTE_APPLY_THEME__: (mode: string) => void;
  }).__WTE_APPLY_THEME__;
  expect(apply, "桥接必须暴露 __WTE_APPLY_THEME__").toBeTypeOf("function");
  return apply;
}

/** 当前注入的 <style id="__wte_theme"> 文本。 */
function styleText(): string {
  return document.getElementById("__wte_theme")?.textContent ?? "";
}

/** 模拟「站点当前自己的底色」（jsdom 里 computed style 只认内联样式）。 */
function siteRenders(mode: "dark" | "light") {
  document.body.style.backgroundColor = mode === "dark" ? "rgb(24,26,28)" : "rgb(250,250,250)";
}

/** 种一个「站点自己的主题切换按钮」，点击时按当前底色翻转（模拟真实开关）。 */
function plantThemeButton(): { button: HTMLButtonElement; clicks: () => number } {
  let n = 0;
  const button = document.createElement("button");
  button.setAttribute("aria-label", "切换主题");
  button.addEventListener("click", () => {
    n += 1;
    const cur = document.body.style.backgroundColor;
    siteRenders(cur.includes("250") ? "dark" : "light"); // 浅色点一下变深色，反之亦然
  });
  document.body.appendChild(button);
  return { button, clicks: () => n };
}

describe("web_ai_bridge 宿主主题同步", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllTimers();
    document.body.innerHTML = "";
    document.body.style.backgroundColor = "";
    document.documentElement.className = "";
    document.documentElement.removeAttribute("data-theme");
    // nativeApply 会写 data-bs-theme 与 colorScheme，上一用例残留会让
    // probeSiteThemeFull 误判「站点已是深色」——必须一并清掉
    document.documentElement.removeAttribute("data-bs-theme");
    document.documentElement.style.cssText = "";
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("深色 → 强制 CSS 注入深色调色板（#1e1e24/#cccccc），全程无 filter", () => {
    const apply = loadThemeModule();
    apply("dark");
    expect(styleText()).toContain("background-color:#1e1e24 !important");
    expect(styleText()).toContain("color:#cccccc !important");
    expect(styleText()).toContain("color-scheme:dark !important");
    expect(styleText()).not.toContain("filter"); // 绝不反色，图片永远原色
    expect(document.documentElement.style.getPropertyValue("filter")).toBe("");
  });

  it("浅色 → 强制 CSS 注入白色调色板（#ffffff/#333333）", () => {
    const apply = loadThemeModule();
    apply("light");
    expect(styleText()).toContain("background-color:#ffffff !important");
    expect(styleText()).toContain("color:#333333 !important");
    expect(styleText()).toContain("color-scheme:light !important");
    expect(styleText()).not.toContain("filter");
  });

  it("强制 CSS 覆盖缝合怪重灾区：侧栏/聊天区/输入框/DeepSeek 专属类名", () => {
    const apply = loadThemeModule();
    apply("dark");
    expect(styleText()).toContain("[class*=\"sidebar\"]");
    expect(styleText()).toContain("[class*=\"chat\"]");
    expect(styleText()).toContain("input,textarea,select{background-color:#26262c");
    expect(styleText()).toContain("pre,code{background-color:#2a2a31");
    expect(styleText()).toContain(".ds-markdown,.ds-scroll-area{background-color:transparent !important}");
  });

  it("文字级翻转：深底上站点写死的深色文字转浅（防深底深字看不清）", () => {
    const apply = loadThemeModule();
    const wrap = document.createElement("div");
    wrap.style.backgroundColor = "rgb(30,30,36)"; // 深底
    const p = document.createElement("p");
    p.style.backgroundColor = "transparent";
    p.style.color = "rgb(51,51,51)"; // 站点写死的深色字（不继承容器）
    p.textContent = "深底深字";
    wrap.appendChild(p);
    document.body.appendChild(wrap);
    apply("dark");
    // 深底上的深色字被翻成浅色（可读），而非深底深字
    expect(p.style.getPropertyValue("color")).toBe("rgb(204, 204, 204)");
  });

  it("浅底上的深色字不翻浅（避免把浅底上的字翻成浅字造成回归）", () => {
    const apply = loadThemeModule();
    const wrap = document.createElement("div");
    wrap.style.backgroundColor = "rgb(200,220,240)"; // 浅蓝但非纯白 → 站点自身浅底，不强制
    const p = document.createElement("p");
    p.style.backgroundColor = "transparent";
    p.style.color = "rgb(51,51,51)";
    p.textContent = "浅底深字";
    wrap.appendChild(p);
    document.body.appendChild(wrap);
    apply("dark");
    // 浅底深字本就清晰，绝不动它（仍是原深色）
    expect(p.style.getPropertyValue("color")).toBe("rgb(51, 51, 51)");
  });

  it("中灰字提亮：深底上站点写死的中灰文字（#888/#999 次要文本）转浅（防对比较弱）", () => {
    const apply = loadThemeModule();
    const wrap = document.createElement("div");
    wrap.style.backgroundColor = "rgb(30,30,36)"; // 深底
    const span = document.createElement("span");
    span.style.backgroundColor = "transparent";
    span.style.color = "rgb(136,136,136)"; // #888 中灰（avg=136，wfColorDark 抓不到）
    span.textContent = "时间戳 · 次要文本";
    wrap.appendChild(span);
    document.body.appendChild(wrap);
    apply("dark");
    // 中灰字在深底上对比弱 → 提亮成浅色（可读）
    expect(span.style.getPropertyValue("color")).toBe("rgb(204, 204, 204)");
  });

  it("中灰字守卫：浅底上的中灰字不误提亮（避免浅底中灰字被翻浅失去对比）", () => {
    const apply = loadThemeModule();
    const wrap = document.createElement("div");
    wrap.style.backgroundColor = "rgb(240,240,244)"; // 浅底
    const span = document.createElement("span");
    span.style.backgroundColor = "transparent";
    span.style.color = "rgb(153,153,153)"; // #999 中灰
    span.textContent = "浅底次要文本";
    wrap.appendChild(span);
    document.body.appendChild(wrap);
    apply("dark");
    // 浅底中灰字仍原色（有效背景不深，不误提亮）
    expect(span.style.getPropertyValue("color")).toBe("rgb(153, 153, 153)");
  });

  it("站点方向不符 + 有主题按钮 → 自动点击让站点原生换肤，点对后不再点", () => {
    const apply = loadThemeModule();
    const { clicks } = plantThemeButton();
    siteRenders("light"); // 站点自己是浅色
    apply("dark");        // 平台要深色
    vi.advanceTimersByTime(700);
    expect(clicks()).toBe(1); // 第一轮点了一下，站点翻成深色
    vi.advanceTimersByTime(5000); // 后续轮次探测到已对齐，绝不再点
    expect(clicks()).toBe(1);
  });

  it("站点已对齐 → 不碰它的按钮（防止把正确的主题点反）", () => {
    const apply = loadThemeModule();
    const { clicks } = plantThemeButton();
    siteRenders("dark"); // 站点已是深色
    apply("dark");       // 平台也要深色
    vi.advanceTimersByTime(5000);
    expect(clicks()).toBe(0);
  });

  it("站点自己已是深色 → 不再叠加强制 CSS，只保留滚动条（防灰雾压住文字）", () => {
    const apply = loadThemeModule();
    siteRenders("dark"); // 用户在站点设置里已切深色
    apply("dark");
    // 不再把整站背景强制改成 #1e1e24：站点自己的深色配色与半透明遮罩保持原样
    expect(styleText()).not.toContain("background-color:#1e1e24 !important");
    expect(styleText()).toContain("::-webkit-scrollbar");
  });

  it("渐变/图片遮罩容器不覆盖背景色（避免半透明渐变叠成灰雾）", () => {
    const src = themeModuleSource();
    expect(src).toContain('bgImg !== "none"');
    // 有背景图/渐变时必须跳过覆盖（保持原样），只锁判定→跳过，不锁格式化后的整行
    expect(src).toMatch(/bgImg[\s\S]{0,60}continue/);
  });

  it("探测不出方向（底色全透明）→ 宁可不点，也不冒险点反", () => {
    const apply = loadThemeModule();
    const { clicks } = plantThemeButton();
    // 不设任何底色：pageLuminance 采不到样本
    apply("dark");
    vi.advanceTimersByTime(5000);
    expect(clicks()).toBe(0);
  });

  it("连续快速切换 → 旧轮的点击定时器全部作废，只按新方向行动", () => {
    const apply = loadThemeModule();
    const { clicks } = plantThemeButton();
    siteRenders("dark"); // 站点深色
    apply("dark");       // 马上切走
    apply("light");      // 平台最终要浅色
    vi.advanceTimersByTime(700);
    expect(clicks()).toBe(1); // light 方向点了一下 → 站点翻成浅色
    expect(styleText()).toContain("background-color:#ffffff !important");
    vi.advanceTimersByTime(5000);
    expect(clicks()).toBe(1);
    expect(styleText()).not.toContain("#1e1e24");
  });

  it("按钮文本是长聊天内容（含 dark 字样）→ 不误点", () => {
    const apply = loadThemeModule();
    const decoy = document.createElement("button");
    decoy.textContent = "Please rewrite this in dark theme, the current design looks bad overall";
    document.body.appendChild(decoy);
    siteRenders("light");
    apply("dark");
    vi.advanceTimersByTime(5000);
    expect(decoy.textContent.length).toBeGreaterThan(24);
  });

  it("儿童模式：粉色渐变铺底，不上强制调色板", () => {
    const apply = loadThemeModule();
    apply("kid");
    expect(styleText()).toContain("linear-gradient(180deg,#fff5f7");
    expect(styleText()).not.toContain("#1e1e24");
    expect(styleText()).not.toContain("filter");
    expect(document.documentElement.classList.contains("dark")).toBe(false);
  });

  it("原生开关确实被拨过：html.dark / data-theme / color-scheme", () => {
    const apply = loadThemeModule();
    apply("dark");
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
    expect(document.documentElement.getAttribute("data-bs-theme")).toBe("dark");
    expect(document.documentElement.style.colorScheme).toBe("dark");
  });

  it("原生开关只拨 DOM，不改站点自己的 localStorage（防止写坏 JSON 配置）", () => {
    const apply = loadThemeModule();
    // loadThemeModule 会清空 localStorage，所以键要在它之后种进去
    localStorage.setItem("darkMode", "false");
    localStorage.setItem("theme", "light");
    localStorage.setItem("sidebarCollapsed", "true");
    localStorage.setItem("historyEnabled", "false");
    apply("dark");
    // 站点配置必须原样保留：旧实现按 /theme/ 匹配键名就覆写，
    // 连 JSON 配置也会被写成 "dark"，站点卡骨架屏/白底浅字且切回不干预也修不回来
    expect(localStorage.getItem("darkMode")).toBe("false");
    expect(localStorage.getItem("theme")).toBe("light");
    expect(localStorage.getItem("sidebarCollapsed")).toBe("true");
    expect(localStorage.getItem("historyEnabled")).toBe("false");
    // 平台模式也写入自家键，页面跳转后可自愈
    expect(localStorage.getItem("__wte_theme")).toBe("dark");
  });

  it("同模式重复推送（MainLayout 1.5s/4s/8s 补推）→ 不重放", () => {
    const apply = loadThemeModule();
    apply("dark");
    const token = (apply as unknown as { _token?: number })._token;
    apply("dark");
    apply("dark");
    expect((apply as unknown as { _token?: number })._token).toBe(token);
    // 样式仍在、状态未被破坏
    expect(styleText()).toContain("background-color:#1e1e24 !important");
    expect(document.documentElement.classList.contains("dark")).toBe(true);
  });

  it("页面自愈：模式写入 __WTE_THEME_MODE__，供初始化脚本与兜底注入读取", () => {
    const apply = loadThemeModule();
    apply("dark");
    expect((window as unknown as { __WTE_THEME_MODE__?: string }).__WTE_THEME_MODE__).toBe("dark");
  });

  // V8.4.45：网页只是插件，默认不干预它的配色（也不许它反过来动平台主题）
  describe("off 模式（默认：宿主不干预站点）", () => {
    it("不下发任何强制样式，也不拨站点原生开关", () => {
      const apply = loadThemeModule();
      const { clicks } = plantThemeButton();
      siteRenders("light");
      apply("off");
      expect(document.getElementById("__wte_theme")).toBeNull();
      expect(document.documentElement.classList.contains("dark")).toBe(false);
      expect(document.documentElement.getAttribute("data-theme")).toBeNull();
      expect(document.documentElement.style.colorScheme).not.toBe("dark");
      vi.advanceTimersByTime(6000); // 主题看门狗期间也不许点站点按钮
      expect(clicks()).toBe(0);
    });

    it("先被强改过、再切 off → 注入的样式被摘掉，旧模式记忆也清掉", () => {
      const apply = loadThemeModule();
      apply("dark");
      expect(document.getElementById("__wte_theme")).not.toBeNull();
      expect(localStorage.getItem("__wte_theme")).toBe("dark");
      apply("off");
      expect(document.getElementById("__wte_theme")).toBeNull();
      // 不清掉的话，下次页面加载会按旧值再强刷一遍
      expect(localStorage.getItem("__wte_theme")).toBeNull();
      expect((window as unknown as { __WTE_THEME_MODE__?: string }).__WTE_THEME_MODE__).toBe("off");
      // 原生开关必须原样还回去：只删样式却留下 html.dark/data-theme/inline color-scheme，
      // 站点只有深色语义、没有深色底色 → 白底浅字，内容看不见（真机）
      expect(document.documentElement.classList.contains("dark")).toBe(false);
      expect(document.documentElement.getAttribute("data-theme")).toBeNull();
      expect(document.documentElement.style.colorScheme).not.toBe("dark");
    });
  });
});
