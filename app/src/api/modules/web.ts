// web 域 IPC（由 invoke.ts 聚合为统一的 api 对象）。
import { invoke } from "@tauri-apps/api/core";
import type { CaptureWebPixels, FetchUrlResult, ScraplingFetchResult, ScraplingHealth, WebSitesPayload, WebViewGeometry, WteFetchResult } from "../types";
export const webApi = {
/** 站点清单（「切换模型」弹窗使用） */
  getWebSites: () => invoke<WebSitesPayload>("get_web_sites"),
/** 一键添加网页：输入网址即注册为自定义站点并落盘（同域名复用，不重复添加） */
  addWebSite: (url: string) =>
    invoke<{ ok: boolean; existed: boolean; siteId: string; name: string; url: string }>(
      "add_web_site",
      { url },
    ),
/** 删除自定义站点（内置站点豆包/DeepSeek 等不能删，返回 WEB_SITE_BUILTIN 错误码） */
  deleteWebSite: (siteId: string) =>
    invoke<{ ok: boolean; name: string; remaining: number }>("delete_web_site", { siteId }),
/** Craft 像素裁图：抓右侧已挂载网页的物理分辨率像素图（base64 data URI，供精确框选裁切） */
  captureWebPixels: () => invoke<CaptureWebPixels>("capture_web_pixels"),
/** 右侧网页的屏幕原点与物理尺寸（滑块验证码自动拖拽的坐标换算） */
  webViewGeometry: () => invoke<WebViewGeometry>("web_view_geometry"),
/** 用系统默认浏览器打开外链（仅 http/https） */
  openUrl: (url: string) => invoke<void>("open_url", { url }),
/** 向前端子 Webview 注入任意 JS（主题 CSS 注入、bridge 方法调用等） */
  execWebviewScript: (script: string) =>
    invoke<{ ok: boolean; mounted: boolean; error?: string }>("exec_webview_script", { script }),
/** 开发者模式：抓取远程仓库页面文本（http/https，Rust 端 reqwest 去标签后返回可读文本） */
  fetchUrlText: (url: string) => invoke<FetchUrlResult>("fetch_url_text", { url }),
/** 🕷 WTE 引擎 内置无头浏览器（on-demand 工具 wte_fetch 的后端）：
   *  Rust 端用 std::process::Command 调 resources/bin/wte_hunter.exe（10s 强制超时、超时 kill）；
   *  二进制缺失时自动降级内置 HTTP 抓取，并在 degradedReason 里写明。 */
  wteFetch: (args: {
    url: string;
    waitForSelector?: string;
    extractJs?: string;
    output?: "markdown" | "text" | "html";
    timeoutSecs?: number;
  }) =>
    invoke<WteFetchResult>("wte_fetch", {
      url: args.url,
      waitForSelector: args.waitForSelector ?? null,
      extractJs: args.extractJs ?? null,
      output: args.output ?? null,
      timeoutSecs: args.timeoutSecs ?? null,
    }),
/** V8.0 Skill 天梯热榜：拉取官方维护的 skill-rank.json 原始文本（no_proxy 直连，不剥 HTML，供 JSON.parse） */
  fetchRawText: (url: string) => invoke<FetchUrlResult>("fetch_raw_text", { url }),
/** Scrapling 兜底引擎：抓取当前页面并返回代码块/文本（mode 默认 markdown；自动兜底传 code） */
  fetchViaScrapling: (url: string, mode: string) =>
    invoke<ScraplingFetchResult>("fetch_via_scrapling", { url, mode }),
/** Scrapling 兜底引擎：ping /health（设置页连通性指示灯 / 启动预检） */
  scraplingHealth: () => invoke<ScraplingHealth>("scrapling_health"),
/** 统一采集能力矩阵：10 个开源采集项目 + 内置引擎的可用状态与安装提示。 */
  webCapabilities: (force?: boolean) =>
    invoke<{
      engines: Array<{
        id: string;
        name: string;
        kind: string;
        available: boolean;
        oneLine: string;
        bestFor: string[];
        installHint: string;
        license: string;
        repo: string;
      }>;
      recommended: string;
      python: string | null;
    }>("web_capabilities", { force }),
/** 统一采集入口：auto 自动选择已可用引擎，返回 markdown/text/html/code/json。 */
  webAcquire: (args: {
    url: string;
    engine?: string;
    mode?: "markdown" | "text" | "html" | "code" | "browser" | "stealth";
    examples?: string[];
    timeoutSecs?: number;
  }) =>
    invoke<{
      ok: boolean;
      engine: string;
      engineName: string;
      url: string;
      contentType: string;
      content: string;
      title: string | null;
      truncated: boolean;
      elapsedMs: number;
      degradedReason: string | null;
      notes: string[];
    }>("web_acquire", {
      url: args.url,
      engine: args.engine,
      mode: args.mode,
      examples: args.examples,
      timeoutSecs: args.timeoutSecs,
    }),
};
