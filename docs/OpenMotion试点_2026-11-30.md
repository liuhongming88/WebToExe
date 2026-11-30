# OpenMotion 外部引擎 · 最小试点报告（2026-11-30）

## 结论先说

**③ 试点跑通了：这台机器真的能出 MP4。** 但开箱出来是坏的——平台原来那颗「渲染 · CLI 就绪」
是假绿灯（只看 `node_modules` 在不在），实际一渲染就失败。试点期间已把它改成真探测（ffmpeg / ffprobe / Chrome 三件套），
并给出缺失项提示。改动未发版、未推远端。

## 实测证据（全部本机跑出，非推断）

| 环节 | 结果 |
| --- | --- |
| 源码 | `C:\Users\Administrator\openmotion`，commit `ff8f564`，`skills/` 下 9 个官方包齐（openmotion、director、production、recreate、template-to-video、video-to-template、design、media、game） |
| 依赖 | `node_modules` 已在（`npm ci` 跑过），`hyperframes` CLI v0.9.7 可用 |
| `hyperframes check` | 通过：0 error / 0 warning，5/5 文字过 WCAG AA |
| `hyperframes render` | **成功**：`out.mp4` 1920×1080 / H.264 / yuv420p / 30fps / 300 帧 / 10.0s / 28.5 KB，渲染 20.2s |
| 产物核验 | `ffprobe` 读出上表参数；`ffmpeg -ss 5` 抽帧目视确认是 demo 的标题卡（不是黑帧/空帧） |

产物位置（试点的临时工程，未进仓库）：`C:\Users\Administrator\openmotion-pilot\demo\out.mp4`、`frame_at_5s.png`

## 踩到的三个真坑（都会原样打在用户脸上）

1. **`npm ci` 完成 ≠ 能出片。** 面板「渲染」只看 `depsInstalled`，全绿之后 render 仍报
   `FFmpeg ... was not found` → `Encoding failed`（ffmpeg 不在 PATH）。
2. **`hyperframes doctor` 才是真话。** 它点名三件套：FFmpeg、FFprobe、Chrome(headless shell)。
   本机原状态是 ffmpeg/ffprobe/Chrome 全缺（PATH 上没有，常见安装路径也没有）。
3. **GPU 捕获在这台机器上截不出帧。** 默认 `browser-gpu=auto` 时 capture 阶段跑完
   `captureFrameMs≈7s` 但 `captured-frames` 目录 0 张，encode 报 `No such file or directory`；
   加 `--no-browser-gpu`（降级 SwiftShader 软截屏）后 300 帧全出。
   另外 `ffmpeg` 若只有 Trae 自带的裁剪版（`--disable-everything`，只有 file 协议），流式管道编码会失败
   （`Error opening input file -.`）；换成完整 essentials 构建（含 pipe 协议）才通过。

## 本机现成可用的依赖（不用再下载）

- `ffmpeg.exe`（gyan essentials 7.1，含 libx264 + pipe）：`E:\2026年文件备份\2026-9月\2026-9-3\我的网文创作神器\ffmpeg.exe`
- `ffprobe.exe`：`C:\Users\Administrator\AppData\Local\Programs\Trae CN\resources\app\bin\ffprobe.exe`
- Chrome：Playwright 缓存 `C:\Users\Administrator\AppData\Local\ms-playwright\chromium-1248\chrome-win64\chrome.exe`
  （headless shell 版本也在同目录族里，实测用完整 chromium 更稳）

三者都**不在系统 PATH 上**，所以按当前状态打开平台面板，会如实显示「缺 FFmpeg / FFprobe / Chrome」。
要不要把它们固定进 PATH（或让平台按上面的路径自动探测）由你定，我没有擅自改系统环境变量。

## 本次改了什么（代码）

- `commands/openmotion.rs`：新增 `RenderDeps` 探测（`which_bin` 支持 `FFMPEG_PATH`/`FFPROBE_PATH`，
  `find_chrome` 走 `HYPERFRAMES_BROWSER_PATH` → 常规安装位置 → Playwright 缓存），
  塞进 `OpenMotionStatus.renderDeps`；`hint` 改为「缺哪个就点名哪个」，三件套齐了才说「本地渲染依赖齐备」。
  新增 3 个单测（env 覆盖优先 / 找不到返回 None / 三件套齐全才 ready）。
- `McpHubPanel.vue` + `types.ts`：面板「渲染」一栏改看 `renderDeps.ready`，缺什么直接写在格子里（如「缺 FFmpeg / Chrome」）。

验证：`cargo test --lib openmotion::` 3/3 通过；`cargo check --lib` 通过；`npx vue-tsc --noEmit` 0；`vitest` 相关 17 项通过。

## 还没做的（实事求是）

- **面板还没真注册技能包**：`%APPDATA%\WebToExeLhm\openmotion.json` 仍是空的，说明「一键接入」这个按钮没被点过。
  源码与 `node_modules` 都在，点一次只会走「注册技能根」，不会重新下载。按你的规矩我没替你启动应用。
- **MCP `:4173` 没试**：需要 Postgres + Redis，本机没有，按设计属可选项，跳过。
- **平台内没有「点一下出片」的按钮**：现在出片路径是技能/CLI（agent 调 `hyperframes render`），
  平台侧只是把 9 个技能挂进技能库。要做成一键出片，是另一档工作量。
- **GPU 捕获那个坑没有代码兜底**：只记录了「用 `--no-browser-gpu` 可绕开」，没在平台里强制加这个参数
  （加了会让有 GPU 的机器变慢，得先量收益）。
