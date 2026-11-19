# 08 互联网采集能力：10 个开源项目分析与平台接入

> 目标：把「指向任何网站 → 拿到干净结构化数据」收敛成平台的一条命令 `web_acquire`，
> 由 Rust 侧按当前机器实际可用的引擎自动路由，而不是让用户自己拼 10 套环境。

## 1. 结论

这 10 个项目不是同一层的东西，直接全部内置会带来体积、许可证和维护灾难：

| 层 | 项目 | 平台策略 |
|---|---|---|
| 单页抓取 | Firecrawl、Crawl4AI、Scrapling、curl-impersonate、WTE | **统一路由，按需调用** |
| 结构抽取 | AutoScraper、MarkItDown | **直接调用**（MarkItDown 处理文档，AutoScraper 处理示例列表） |
| 工程化爬虫 | Scrapy、Crawlee | **生成独立项目**，不做单次内联 |
| 浏览器 Agent | browser-use | **生成自动化脚本 / 接开发者工具链**，不做单次内联 |
| 安卓数据源 | scrcpy | **配合 ADB 命令**，不是网页采集器 |

平台已新增 `web_acquire` 统一路由层：自动在「已安装/已启动」的引擎里选最合适的一个；缺环境的引擎会返回明确的安装提示，绝不让用户因缺依赖直接失败。

## 2. 逐项目分析

### 2.1 Firecrawl

- 能力：整站爬取、JS 渲染、结构化抽取、Markdown 输出，托管 API + 自托管。
- 适合：需要「全站 → 干净数据」且不想自己维护浏览器的场景。
- 接入：`FIRECRAWL_API_KEY` 存在时走托管 API；否则返回配置提示。
- 许可证：**AGPL-3.0**。直接分发自托管代码有传染风险；平台只做 API 调用与独立进程接入，不静态链接。
- 风险：按量计费、数据出境、目标站点 ToS。

### 2.2 Crawl4AI

- 能力：Playwright 异步渲染、正文清洗、LLM 友好 Markdown、批量并发。
- 适合：批量文章/列表页、需要 Markdown 语料的任务。
- 接入：Python 包 `crawl4ai`；平台用内联脚本 `AsyncWebCrawler` 单页调用。
- 许可证：Apache-2.0。
- 风险：首次需 `playwright install chromium`，体积较大；并发过高会被目标站限流。

### 2.3 browser-use

- 能力：LLM 驱动的真人式浏览器 Agent，可点击、滚动、登录、填表。
- 适合：登录后数据、复杂交互、没有公开 API 的站点。
- 接入：不内联。推荐作为「生成独立自动化脚本」或开发者模式工具链的一环。
- 许可证：MIT。
- 风险：需要 LLM Key 与 Playwright；Agent 行为不确定，必须有人工兜底与操作审计。

### 2.4 Crawlee

- 能力：Node/TS 爬虫框架，代理轮转、重试、指纹伪装、队列。
- 适合：需要长期运行、代理池、任务队列的工程化爬虫。
- 接入：不内联。`npx crawlee create` 生成独立项目；平台可把产物作为子项目编译/运行。
- 许可证：Apache-2.0。
- 风险：Node 运行时与依赖体积；代理成本。

### 2.5 Scrapy

- 能力：工业级爬虫框架，百万级页面、管道、去重、重试。
- 适合：大规模、结构化、可维护的爬虫工程。
- 接入：不内联。`scrapy startproject` 生成项目；单页抓取用 `wte`/`crawl4ai` 更快。
- 许可证：BSD-3-Clause。
- 风险：Twisted 异步模型学习成本；分布式需要额外组件。

### 2.6 Microsoft MarkItDown

- 能力：PDF、Office、图片、网页统一转干净 Markdown。
- 适合：知识库、文档问答、把本地资料喂给模型。
- 接入：**直接调用**。URL 先下载到临时文件，再 `MarkItDown().convert(path)`。
- 许可证：MIT。
- 风险：图片 OCR 依赖额外模型；复杂 PDF 表格可能失真。

### 2.7 Scrapling

- 能力：隐形浏览器、自适应选择器、抗 Cloudflare、页面改版自适应。
- 适合：反爬强、DOM 经常变化的站点。
- 接入：平台已有本地 8888 微服务桥接，`web_acquire` 自动探测 `/health`。
- 许可证：BSD-3-Clause。
- 风险：隐形浏览器资源占用高；绕过反爬需遵守目标站 ToS 与当地法律。

### 2.8 scrcpy

- 能力：USB/WiFi 远程控制安卓真机，抓只有 App 没有网页的数据源。
- 适合：安卓 App 数据、真机自动化。
- 接入：**不当作网页采集器**。平台已有 `adb_*` 命令；检测到 scrcpy 时给出真机操作建议。
- 许可证：Apache-2.0。
- 风险：需要开启 USB 调试；涉及个人数据与隐私合规。

### 2.9 AutoScraper

- 能力：给 1–3 个示例值，自动学习列表规则，无需写选择器。
- 适合：重复结构列表页、快速原型、选择器易变的站点。
- 接入：**直接调用**。工具参数 `examples` 传 JSON 数组字符串。
- 许可证：MIT。
- 风险：示例质量决定效果；复杂嵌套结构仍需人工校验。

### 2.10 curl-impersonate

- 能力：模拟 Chrome 的 TLS/JA3 指纹与 HTTP/2 行为，绕过基础指纹识别。
- 适合：轻量请求、反爬探测、替代重型浏览器。
- 接入：**本地二进制**。检测 `resources/bin/` 或 PATH 下的 `curl-impersonate.exe`。
- 许可证：MIT。
- 风险：只解决 TLS 指纹，不执行 JS；目标站升级指纹后需更新版本。

## 3. 平台架构

```
Agent / 前端
   │  web_acquire(url, engine, mode, examples)
   ▼
commands/web_acquire.rs
   ├─ validate_url（仅 http/https）
   ├─ web_capabilities() 探测：
   │    ├─ builtin_http（永远可用）
   │    ├─ wte（resources/bin/wte_hunter.exe）
   │    ├─ scrapling（127.0.0.1:8888 /health）
   │    ├─ python 模块：crawl4ai / markitdown / autoscraper / scrapy / browser_use
   │    ├─ 二进制：curl-impersonate / scrcpy
   │    └─ API：FIRECRAWL_API_KEY
   ├─ pick_engine() 纯函数路由
   └─ 执行器（全部硬超时 + 结构化返回）
        ├─ builtin_http → fetch_url_text
        ├─ wte → wte_engine::wte_fetch
        ├─ scrapling → scrapling_bridge::fetch_via_scrapling
        ├─ markitdown → 临时文件 + Python
        ├─ crawl4ai → AsyncWebCrawler 内联脚本
        ├─ autoscraper → 示例 + Python
        ├─ curl_impersonate → 本地二进制
        └─ firecrawl → 托管 API
```

## 4. 自动路由规则

| 条件 | 选择 |
|---|---|
| URL 以 `.pdf/.docx/.pptx/.xlsx/.csv/.md/.txt` 结尾且 MarkItDown 可用 | `markitdown` |
| `mode=browser/stealth/anti-bot` 且 Scrapling 可用 | `scrapling` |
| 同上但 Scrapling 不可用且 WTE 可用 | `wte` |
| `mode=code` 且 WTE 可用 | `wte` |
| `mode=markdown` 且 WTE 可用 | `wte` |
| 其它 / 全部不可用 | `builtin_http` |
| 显式指定 `engine` | 尊重指定；不可用时返回安装提示 |

## 5. Agent 使用方式

工具名：`web_acquire`（on-demand，先 `load_tool` 展开）。

```json
{"url":"https://example.com/article","mode":"markdown"}
{"url":"https://example.com/list","engine":"autoscraper","examples":"[\"商品标题\",\"¥99\"]"}
{"url":"https://example.com/report.pdf","mode":"markdown"}
{"url":"https://example.com","mode":"browser"}
```

返回：

```json
{
  "ok": true,
  "engine": "wte",
  "engineName": "WTE Browser（内置渲染引擎）",
  "contentType": "markdown",
  "content": "...",
  "truncated": false,
  "elapsedMs": 1832,
  "degradedReason": null,
  "notes": []
}
```

## 6. 安装与启用

| 引擎 | 启用方式 |
|---|---|
| builtin_http / wte | 无需安装（wte 二进制缺失时自动降级） |
| Scrapling | 启动本地 8888 微服务 |
| Crawl4AI | `pip install crawl4ai && playwright install chromium` |
| MarkItDown | `pip install markitdown[all]` |
| AutoScraper | `pip install autoscraper` |
| Scrapy | `pip install scrapy`（工程化使用） |
| Crawlee | `npx crawlee create`（工程化使用） |
| browser-use | `pip install browser-use && playwright install chromium` + LLM Key |
| curl-impersonate | 下载二进制放入 `resources/bin/` |
| scrcpy | 下载 scrcpy 放入 `resources/bin/` + 开启 adb |
| Firecrawl | 配置 `FIRECRAWL_API_KEY` 或自托管 |

## 7. 安全、法律与合规

1. **只允许 http/https**：`validate_url` 拒绝 `file://`、`data:`、本地路径，避免 SSRF 读取本机文件。
2. **硬超时**：所有网络请求与子进程都有 3–120 秒上限，超时自动 kill。
3. **内容上限**：单次返回最多 256KB，防止 Prompt 爆炸。
4. **不内置 Key**：Firecrawl、LLM 等密钥只从环境变量读取，不写入日志。
5. **合规红线**：使用者必须遵守目标站 `robots.txt`、服务条款、速率限制与当地法律；平台只提供工具，不替用户判断授权。
6. **许可证**：Firecrawl 为 AGPL-3.0，平台只做 API/独立进程接入；其余多为 MIT/Apache-2.0/BSD-3-Clause，详见 `web_capabilities` 返回值。

## 8. 当前边界

- `scrapy` / `crawlee` / `browser_use` / `scrcpy` 不做单次内联，返回的是「如何工程化使用」的提示，不是抓取结果；
- AutoScraper 必须提供示例，无法凭空推断列表结构；
- curl-impersonate 只处理 TLS 指纹，不执行 JS；
- MarkItDown 的图片 OCR 依赖额外模型，复杂 PDF 表格可能失真；
- Firecrawl 自托管未内置，需要用户自行部署或配置 API Key。

## 9. 后续增强

1. 在设置页增加「采集引擎矩阵」可视化面板，展示 `web_capabilities` 的实时绿灯与一键安装。
2. 为 Scrapy/Crawlee 增加「生成独立爬虫项目」技能模板，产物直接进入现有构建/运行链路。
3. 为 browser-use 增加「生成自动化脚本 + 人工确认」模式，接入开发者模式工具循环。
4. 增加统一的 robots.txt / 速率限制预检，默认拒绝明显违规的全站高频抓取。
5. 增加采集结果缓存与去重（URL + 内容哈希），减少重复请求与 Token 消耗。
