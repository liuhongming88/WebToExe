# WebToExeLhm 功能全景报告（V9.3.2）

> 核查日期：2026-12-17 · 代码：main（V9.3.2）· 用途：产品功能底账 / 对外介绍口径
> 本文替代 v6.4 版功能总结，按「用户能做什么 + 底层靠什么实现」重写，并在末尾列出**已知缺口与半截功能**。

**一句话定位**：把「一句中文需求」变成「可运行的桌面 / 手机程序」的工业级多智能体工作台。
技术栈：Tauri 2 + Rust + Vue 3 + Pinia + TypeScript；产物覆盖 Windows EXE（C++17 / Qt / WebView 套壳）、Python EXE、安卓 APK（H5 套壳）。

---

## 一、三种工作模式 + 心流

| 模式 | 面向人群 | 界面差异 |
|---|---|---|
| 🛠 专业模式（默认） | 普通用户 | 左栏控制台 + 中栏 AI 网页 + 右栏代码/产物/日志三栏；底部控制坞 |
| 🚀 开发者模式 | 懂技术的人 | 全黑终端（Markdown + 代码高亮 + 流式输出），**纯 API 直连**，完全不经过网页 RPA；可配 baseUrl / apiKey |
| 👦 儿童模式 | 孩子 | 卡通大输入框、游戏模板、游戏大厅、**学什么（选学科 → 知识点位拼进指令，游戏规则承载它）**、魔法换色 + 音效 + 语音；编译报错全部藏起，只给可爱话术 |
| 🌊 心流模式 | 小白 | 隐藏右栏代码/日志，只留「提需求 → 编译成功 · 运行」一个绿色胶囊 |

- 冷启动**固定进入专业模式**（不再恢复上次的开发者/儿童模式），技能默认自动。
- 运行时窗口图标随模式切换（儿童粉 / 专业·开发深蓝），桌面快捷方式图标不动。
- 启动即播一次开机视频（本次启动内只播一次；打开全局设置返回不再重播）。

## 二、主界面与交互

- **自绘标题栏**：品牌、拖拽区、📱 手机直连、最小化 / 最大化 / 关闭。
- **左栏**：功能导航、项目切换、扩展中心入口、运行日志、任务卡（需求理解卡）。
- **中栏**：内嵌 AI 网页（DeepSeek / 豆包 / 通义千问三站点适配，Auto 智能路由），RPA 自动填 Prompt、抓回复、抓代码。
- **右栏**：代码预览（语法高亮）、产物面板、日志抽屉、Trace 轨迹时间线；左右分隔线拖拽调宽 / 双击折叠。
- **底部控制坞**：语音输入、截屏上传、自动编译开关、技能选择（自动 / 手动锁定）、三模式切换、心流开关、主脑面板、更多菜单、指令控制台、运行产物。
- **更多菜单**：切换网页模型、发现技能、自定义指令（宏）、分任务、接口注入（插件方法注入对话）、选图上传、像素裁图（Craft）、刷新网页、今日免费额度、明暗主题、功能引导。
- **指令控制台**：一行输入自动路由——普通需求 → 主脑；`装软件 X` → 插件吞噬；语音 → 麦克风；`编译` → 本地构建；`@员工` → 指定 AI 员工。5 秒空闲自动休眠。
- **多任务 Tab**：每个任务独立工作目录，防串味；任务状态点（运行/成功/失败）。
- **全链路预览与打开（V8.2.0）**：AI 聊天流里出现的本地路径（如 `[生成完毕：D:/xxx/a.png]`）自动渲染成可点击胶囊——图片就地内联展开、点缩略图进全屏 Lightbox，文本/代码弹只读面板，exe/apk 等其它文件调系统默认程序；输入框「＋」可附图，胶囊直接显示缩略图并支持点击预览；左侧产物列表对图片产物悬停显示缩略图，并提供 👁 放大与 📂 打开所在目录。
- **其他**：首次启动功能引导、新手 3 步引导、安全门、Toast、开机动画。

## 三、核心流水线（需求 → 交付）

1. **需求理解**：意图分类（闲聊 / 普通代码 / 带 UI / 超纲）、交付形态判定（控制台 C++ / 窗口 GUI / Qt / 大屏 Web / Python / 安卓 APK），低置信度弹澄清面板；「我需要一个 XX 系统」这类交付物请求不会被误判成闲聊。
2. **技能挂载**：54 个内置技能（另含 gamedev 80 子技能）按语义加权匹配（大屏 > Qt > 网页/手机 ≈ Python > 窗口），支持自动 / 手动锁定。
3. **生成**：网页 RPA 抓码（看门狗 + 断点续写 + 大括号/HTML 完整性安检）或 API 直连；碎片代码先「缝合」再落盘。
4. **落盘**：整文件写入 + SEARCH/REPLACE 增量补丁（容忍空格缩进差异）。
5. **编译**：MinGW g++ 13.2.0（控制台 / Win32 GUI / Qt）、PyInstaller、Web→EXE 套壳、H5→APK 套壳。
6. **验证**：编译报错结构化（missing_header / link_symbol / syntax / encoding…）→ 定点修复指令 → 最多 2 轮自修；运行测试用例（stdin + 期望输出 + 超时）。
7. **交付**：产物落 `dist/`，产物面板可打开 / 运行 / 发布；构建产物名取中文需求名（meta.json）。

## 四、AI 员工与多智能体

`app/public/agent_registry.json` 注册 15 个内置 Agent（下表列核心角色）：

| 员工 | 职责 |
|---|---|
| 总控调度 Agent | 唯一入口：分类 → 派发 → 熔断/自愈仲裁 |
| 技能调度 Agent | 按需求语义加权选技能，用户锁定优先 |
| 系统守护者 Guardian | 死循环/超时熔断、危险技能包拦截、唤醒自愈 |
| 自举修复专家 Healer | 读源码 → 生成补丁 → 重编译 → 应用更新（失败回滚 .bak） |
| 记忆管理 Agent | 环境经验 / 用户偏好 / 踩坑修复三类长期记忆，500 条上限、7 天压缩 |
| 网页监工 Agent | 判定网页输出完整性，防提前截断；大屏强制 Web 版产物 |

- **@员工 路由**：`@技能调度 做个大屏` 直接派给对应流水线；插件也可作为员工被 @；未命中友好提示并降级总控。
- **专家中心（V8.0 补齐）**：7 位内置专家（需求澄清 / 编译 / 界面 / 环境 / 插件 / 安全审查 / 文档规范），人设提示词随派发注入，`@编译`、`@安全` 等简称可直接召唤；扩展中心「专家中心」Tab 提供选人 + 下任务的图形入口。
- 另有页游式「副脑」：网页 AI 失败时本地网关兜底重写。

## 五、工具系统（主脑可调用能力）

64 个结构化工具（前端 `toolRegistry`）：`list_dir / read_file / grep / write_file / apply_patch / syntax_check / build / compile / run_test / ask_user / finish / load_tool / force_extract_web / wte_fetch / auto_install_exe / scavenge_skill / prompt_search / open_app / move_file / delete_entry / check_env / install_env / analyze_ui_style / read_self_source / apply_self_patch / rollback_self_patch`。

配套机制：
- **渐进式披露**：工具分 core / on-demand 两层，`load_tool` 按需拉取完整手册（系统提示只留摘要）。
- **结构化错误**：错误分「模型可修正」与「基础设施」两类，返回字段级原因，减少无效重试。
- **计划演进**：每轮 Observe 后重述 `plan`，diff 后推流到左栏与 Trace，可回放。
- **护栏**：同错 2 次熔断、同目标连读 3 次熔断、默认 8 轮上限、只读沙箱越界拦截。

## 六、插件生态（四种形态）

1. **本地 EXE**：CLI 交互（参数模板 + 产物核验）或 GUI 交互（open_app + 截图 + 键鼠）。
2. **网页插件**：输入网址 → 生成抓取/操作该网页的插件。
3. **Skill 包**：zip（manifest.json + prompt.md），可搜索仓库、两阶段确认后吞噬。
4. **API / MCP**：填 REST 地址或 MCP 启动命令，自动生成 plugin.json + 适配器；Key 走 DPAPI 加密落盘（secrets/<id>.bin），绝不明文。

- 插件契约：`%APPDATA%/WebToExeLhm/plugins/<id>/`、plugin.json、JSON-RPC / NDJSON、进程池（LRU 3 个）、看门狗超时强杀。
- 安全：23 项 LOLBins 黑名单（cmd/powershell/regedit…）、风险插件标红 + 运行前二次确认、非官方来源提示。V9.3.1 补齐：拖入 exe/快捷方式接入（`exe_plugin_import`）也走同一黑名单——命中 cmd/powershell/regedit 等**导入即拒绝**；`open_app` 拉起任意可执行文件路径（含 exe 插件）前弹黄卡确认，`cmd` 已从 open_app 白名单移除。

## 七、内嵌统一算力网关

- 主程序内嵌 axum 网关（不再外挂 Node），与软件同生共死；默认 `127.0.0.1:8787`，被占用自动 8787→8791 递增。
- 监听 `0.0.0.0` 供局域网手机直连；本机地址自动重写，避免端口漂移后连错。
- **统一算力池**：28 款系统内置免费模型与极客保险箱私有源共用模型目录；保存私有源立即热重载，无需重启即同步到调度台。
- **私有优先、免费兜底**：`auto` / `fast` 先按用户优先级与健康度调度私有节点，私有侧遇到 429、5xx、连接失败或超时后自动接续 OVH 等内置免费节点。
- **配置与监控分离**：保险箱负责私有源和 DPAPI Key；扩展中心只接收节点身份与健康元数据，不输出 endpoint、`apiKeyRef` 或明文 Key，齿轮仅携带 `channel_id` 跳回保险箱。
- **健康治理**：熔断（成功缓存 6h / 失败指数退避封顶 1h）、健康度、每日配额（默认 100 次 / 10 万 token）、限流、完整性校验。
- 路由：`/health`、`/v1/models`、`/v1/chat/completions`、`/v1/usage`、`/v1/provider-health`、`/v1/ws`、插件市场、手机 H5 静态页。

## 八、扩展中心（主要能力分区）

1. 📦 已安装：运行 / 核验 / 卸载，风险等级标识。
2. 🧑‍💼 专家中心：7 位内置专家（需求澄清 / 编译 / 界面 / 环境 / 插件 / 安全审查 / 文档规范），选人 → 写任务 → 召唤；也可在控制台 `@编译 帮我看报错`。
3. 🔍 发现新技能：按意愿搜 Gitee / GitHub 仓库，一键安装。
4. ✨ 添加本地技能：网址 → 网页插件 / 软件名 → 吞噬 / 手动封装 EXE / API·MCP 接入。
5. 📱 手机遥控：扫码配对 + 一键生成手机端 APK + 一键放行防火墙（UAC）。
6. 🧠 统一算力调度台：集中展示节点通断 / 延迟 / 成功率 / 频控水位，同页整合算力巡航、官方福利活动、端点与模型源。福利只提供官方活动信息、真实 HTTP 核实和用户 Key 接入，不以本地记录推导余额。
7. 🔥 Skill 天梯热榜：官方每日 Top 50，一键吞噬；官方源缺失时自动用仓库热榜兜底。
8. 🔍 找提示词：prompts.chat（CC0）搜索，一键注入主脑对话。
9. 🎬 OpenMotion 视频插件：默认关闭；用户显式接入后才显示工作台入口并启动本地交接服务，出片仍由外部 hyperframes CLI 执行。

> 本次新增：标题栏右侧、关闭按钮左边有「← 返回」——先逐级退回上一个 Tab；退无可退则关闭扩展中心回到来源界面（儿童模式 🎁 → 回儿童模式，任意模式 📱 → 回原模式）。

## 九、手机遥控 / 多端协同

- 桌面端生成 6 位一次性配对码（120s TTL、仅局域网、防重放），手机扫码打开 H5。
- WebSocket `/v1/ws`：握手 101 → hello 版本协商 → auth 配对 → 指令白名单（`task:start/status`、`artifact:list/get`、`screen:capture`、`file:push/pull`），任务帧限频。
- **一键生成安卓 APK**：内置 resources/mobile 三件套合成单文件 HTML → 套壳 APK → 签名 → 复制到桌面「WebToExe手机遥控.apk」，无需 Android SDK / 无需用户装 Android 环境。
- **一键放行**：netsh 开放端口并弹 UAC，解决 Windows 防火墙拦截导致手机连不上。

## 十、编译与交付能力

| 产物 | 实现 | 说明 |
|---|---|---|
| Windows 控制台 EXE | MinGW g++ `-std=c++17 -static` | 防秒退 / 防乱码技能包 |
| Windows GUI EXE | 纯 Win32 API，自动 `-mwindows`，注入应用图标 | 强制创建子控件、可关闭 |
| Qt 桌面 | Qt 工具链检测 + 编译 | 环境未就绪弹部署向导 |
| 大屏 / 网页大屏 | 单文件 HTML → **Web→EXE 套壳** | 不依赖 WebView2 SDK：MinGW 写 Win32 启动器，HTML 以 RCDATA 资源嵌入 exe，运行时释放并用 Edge 打开 |
| Python EXE | PyInstaller | 自动探测/部署运行时并安装 PyInstaller |
| 安卓 APK | 预置 WebView 壳模板替换 assets/www/index.html + v1 重签名 | 不走 Gradle，秒级出包 |

- 依赖策略：Qt / Node / MinGW 镜像（Gitee 主 + GitHub 回退）、依赖拉取与审计。
- 产物命名：读 `.wte/meta.json` 中文需求名，清理时间戳与非法字符。

## 十一、环境、工具链与发布

- **工具链管理器**：MinGW / Qt / Node / Python 检测、版本管理、镜像源、绿色运行时自动探测与修复（`get_env_health` / `ensure_runtime` / `fix_all_env`），启动 3 秒后台静默自检。
- **部署向导**：Qt 环境、Android 打包环境、通用环境部署、环境体检面板。
- **一键发布**：Gitee / GitHub Release（HTTPS API，不依赖 git），仅允许 exe/msi/apk，Token 只存本机 `publish.json`，发布进度实时推日志。
- **自举打包 / 一键更新**：设置页可打安装包并静默覆盖安装、重启应用；应用内检查更新（minisign Ed25519 签名 + latest.json）。
- **完整性**：release 启动校验自身 exe 的 minisign 签名，失败即退出。

## 十二、安全与治理

- 键鼠/屏幕控制（click / type / key / scroll）必须经 `security://approval` 前端二次确认，拿一次性 Token 才执行；只读查询（鼠标位置/分辨率）免审批。
- 插件风险评分（作者白名单 + runExe 能力）→ 标红 + 强确认；技能包危险扩展名拦截。
- 提示词铁律：禁删文件 / 禁格式化 / 禁改系统配置；网页抓取内容按不可信输入处理。
- 剪贴板监听（图片/文本自动采集）、风险守卫弹层、安全门校验。
- 隐私：联邦问题报告本地脱敏（路径/邮箱/IP/长串替换）、指纹去重、8KB 上限。

## 十三、记忆、自愈与自进化

- **记忆**：环境经验 / 用户偏好 / 错误修复三类；编译失败按错误码 3 分、符号 2 分、文件 1 分加权召回历史修复。
- **自愈**：网页适配器选择器自愈（adapters_override.json）、WebView2 数据目录失败自动轮换、孤儿 WebView2 进程清理、网关上游失败转移。
- **自进化**：Healer 自举补丁（备份 + 重编译 + 失败回滚）、EvoMetrics 量化修复成功率、联邦报告 P1 采集 / P2 上行 / P3 下行全链路（默认不发，配置齐全才上行）；**全自动进化回路**（感知→动作→观察：受限动作 list/read/edit/check/finish + 种子预筛 + BM25 语义索引补充 + 冷编译预热 + 步数/轮数双封顶；`wte-evolve-cli` 无 UI 入口；`--preflight` 环境自检）；**启动自动进化**（开发者自举模式 + 环境就绪 + 24h 限频 + 真实缺口信号才触发；幽灵会话自愈；只改影子沙箱，应用仍须人类授权）；**通用构建链识别**（自动探测 cargo/dotnet/go/npm/tsc/cmake/make/py，结构化错误回灌，连续 3 次失败停手）；**三档沙箱**（只读 / 工作区 / 全权，任何档位禁写系统目录与活仓库）。**沙箱基线编译须补全 gitignore 构建产物**（`app/dist`、externalBin launcher、`resources/*.sig` 与 `bin/*.dll/exe`），否则 `cargo check` 必失败；发行版需先绑定源码目录且活仓库已有构建产物。

## 十四、设置页（全局设置）

新手引导、AI 平台与模型（API 直连 / 本地网关切换）、大脑与副脑配置、环境体检、工具链、插件管理、模型榜、构建产物、发布配置、检查更新与一键应用更新、自举修复、偏好与主题、**我的模型源（多源聚合 + 私有 Key DPAPI 加密 + 外部 Agent 直连 Key）**、关于 / SystemMatrix 数据大屏。

## 十五、质量底账

> 以下为 **<!-- QA:generatedAt -->2026-12-20 10:18<!-- /QA -->** 快照（`app/src/data/qa-stats.json`，由 `npm run qa:stats` 生成并回填本页数字；早期版本的 731 / 638 数字仅作历史对照，不再代表当前代码）。

- Rust：`cargo test --all-targets -j 1` **<!-- QA:rustTests#num -->1,445<!-- /QA --> 条 / 0 failed**（<!-- QA:rustRan#num -->1,402<!-- /QA --> passed + <!-- QA:rustIgnored -->43<!-- /QA --> 项按设计 ignored 的真实外部链路测试）——含发布产物自签 / updater 验签、私有优先与 429 / 超时免费兜底、多源聚合热重载、插件运行时进程池、窗口几何记忆与小屏自动最大化、诊断包落盘、用户级主动执行调度器（cron 5 字段 / weekly / tool 直调 / 历史落盘纯函数 / 离线补跑判定 / HKCU 启动项读写往返 / 重放补发防重复副作用）、拖入 exe/快捷方式接入（COM IShellLink 解析 .lnk 真实路径）。
- 前端：vitest **<!-- QA:frontendTests#num -->3,274<!-- /QA --> passed / <!-- QA:specFiles -->294<!-- /QA --> specs**；`vue-tsc --noEmit` 零错误。新增覆盖含 L1 秒回/路由拦截层（常用聊天秒回不连大模型，降首字延迟/省 API/防幻觉；实测驱动补齐同类型语句/短语变体触发面——寒暄语气词尾/全角标点/复合任务动词/系统口语/咨询变体）、只读探针白名单（probe_command 拒绝垫片/管道，仅 .exe）、报告数字出处审计（无出处数字列页脚，且不把 port/exitCode 误判为出处）、工具输出截断保留尾部 + 关键诊断提取、read_file 按行分段（startLine/endLine）、契约测试卫生门禁（只锁行为，基线棘轮）。
- IPC：注册 **<!-- QA:ipcCommands -->446<!-- /QA -->** 条；工具注册表 **<!-- QA:toolCount -->65<!-- /QA -->** 个（Git 只读三件套 + stage/unstage/commit、web_search、batch_tool、probe_command、video_tool_run、exe_plugin_list 等）。
- 规模：前端 **<!-- QA:frontendLines#k -->123.4k<!-- /QA --> 行**（<!-- QA:stores -->134<!-- /QA --> store / <!-- QA:components -->98<!-- /QA --> 组件 / <!-- QA:apiModules -->29<!-- /QA --> api 模块）＋ Rust **<!-- QA:rustLines#k -->129.3k<!-- /QA --> 行**（<!-- QA:rustFiles -->179<!-- /QA --> 个 `.rs`）；内置技能 <!-- QA:builtinSkills -->54<!-- /QA -->（+ gamedev <!-- QA:gamedevSkills -->80<!-- /QA -->）、Agent <!-- QA:agents -->15<!-- /QA --> / 专家 <!-- QA:experts -->16<!-- /QA --> / 团队 <!-- QA:expertTeams -->3<!-- /QA -->。
- 测试包：9.3.2 NSIS 安装包 **29.45 MiB**（30,879,750 B，opt=2+LTO；本机提交内存不足时以 `codegen-units=4` 构建），SHA256 `43ABB5FD8CD82D5D4FCBC7905665897773EC89DC37F31AC37C509D28D2B4CD6C`；安装包 updater 签名已验（等价 `release_artifacts_verify_if_present` ②步硬判定 PASS），主程序自签按 fail-open 设计（Tauri bundling 重写 exe 属平台结构）。本地出包只走 `app/scripts/build-release.ps1`。

## 十六、已知缺口 / 半截功能（如实记录）

> **状态口径已迁移**：本表保留历史明细，但「这项到底做没做」请以 [`ROADMAP.md`](ROADMAP.md) 为准
> （verified / wired / partial / design / parked 五态 + 证据定位）。本表新增条目前先在 ROADMAP 登记状态。

| # | 项 | 现状 | 影响 |
|---|---|---|---|
| 1 | 专家（Expert）中心 | **已实现**：内置 6 位专家（需求/编译/界面/环境/插件/安全），扩展中心「专家中心」Tab 可选人下任务，`@编译` 等指令同源路由 | — |
| 2 | 联邦报告回传 | **已接入**：P1 采集（本地 pending，按指纹去重）已挂到构建失败/开发者连续修复失败落点；P2 上行需 `report_config.json` 配置仓库与 token，默认关闭；P3 下行保留 | 收集仓库需创建并配置后才能真正上行 |
| 3 | 手机配对端到端 | 后端 WS 全链路测试通过；真机扫码在部分网络下仍失败（防火墙/网段） | 已加一键放行 + APK 生成，仍需真机复验 |
| 4 | 一键生成 APK | 产线与签名链路已实现 | 本轮尚未在真机安装验证 |
| 5 | 配对码强度 | 6 位（≈24 bit）+ 一次性 + 120s + 仅局域网 | 仅限局域网使用，公网须加长 |
| 6 | 历史安装包残留 | 已清理旧包（7.0.1 备份），`bundle/nsis/` 仅保留 8.0.0 安装包 + 签名 | — |
| 7 | 天梯官方源 | 官方 `skill-rank.json` 源不稳定 | 已有仓库热榜兜底，标红问题已修 |
| 8 | 网关端口 | 8787 被占用会自增到 8791 | 已自动重写本机地址；外部脚本硬编码 8787 会受影响 |
| 9 | 全链路预览与打开 | **已实现**：聊天流路径胶囊（图片内联展开 + Lightbox / 文本只读面板 / 其它系统默认程序）、输入胶囊缩略图、产物悬停缩略图与 📂 定位 | 图片 >12MB、二进制文件按引导改用系统程序打开 |
| 10 | 自进化全自动链路 | **已实现**：受限动作 + 种子预筛 + 冷编译预热 + 沙箱构建产物补全（dist/launcher/.sig/bin），`wte-evolve-cli` 无 UI 入口；**端到端 `edit→check→finish` 闭环已实证跑通**（2026-12-08：`wte-evolve-cli --brief "给 app/src-tauri/src/evolve/mod.rs 顶部加一行注释" --steps 16 --auto-finish` → ok=true，模型 read→check 通过→finish 允许）。**2026-12-10 补齐“平台跑起来后自动进化”**：① `evolve_preflight` 预检（源码根 / git / cargo / node / 待处理会话）+ CLI `--preflight`；② 幽灵会话自愈（沙箱被清理后自动作废旧会话，不再卡住新进化）；③ 启动自动进化（`utils/autoEvolve.ts`：开发者自举模式 + 环境就绪 + 24h 内未跑 + 有真实缺口信号才触发；信号 = 未完成续跑 / 上次失败重试 / Eval 回归；只改影子沙箱，应用仍需人类授权）；④ 模型调用 3 次重试（免费池 / 网关 429 抖动不再让整轮白跑）。**启动自动触发已在安装态实测跑通**（2026-12-10：`D:\WebToExeLhm` 装好后直接启动 GUI，约 20s 自动续跑未完成会话 → `last_auto.json` 落成 `ok=true`）；同期修掉沙箱资源复制路径错（曾把 `resources/*.sig` 拷进 `repo/app/app/` 致基线 check 必败）与半套 `dist` 误判 | ① 只能改「已提交基线」（沙箱 = git clone HEAD，未提交/未跟踪文件不入沙箱）；② 收敛依赖模型强度与额度（`sensenova-6.8-flash-lite` 每日免费 200k token 会耗尽）；③ 修复 `run_check::is_wte` 判错（WebToExe 误走通用构建链致 check 永败，`fa68d75`）；④ free 池 `auto`/`fast` 别名路由不稳定（推理模型吞 token 出「max_tokens 用在思考」警告），需钉死具体模型 ID（如 `nvidia/nemotron-3.5-lightning:free`）；⑤ 发行版需先绑定源码目录；⑥ 启动自动进化默认不在普通用户机触发（须显式开启开发者自举模式），且单日最多一轮，避免烧额度 |
| 11 | 交互插话语义（steer vs 排队） | **当前为「排队 + 人工确认」**（确定性交付锁优先）：`agent.ts` 追加需求到队尾、`taskQueue` 中断后排队不自动执行、`orchestrator` 中断→人工确认不自动重放 | 借鉴 Codex `followUpQueueMode=steer`（插话插进当前回合改方向）作**决策锚点**：若改 steer 需重构确定性交付锁/需求账本/任务图；当前**只记功能、不接外部**，未改代码 |
| 12 | 编码内核四项优点融合（对照 Codebuff 中文版） | **①通用构建链识别 + 结构化错误回灌 + 连续失败停手：已融合**（`build_chain.rs` + `run_generic_build_check` + 连续 3 次停手）；**②单一 owner 能力裁决：已融合**（`capabilityConcern.ts`，同名按优先级去重 + 关注点单 owner 只记录不接管）；**③写后实时快照撤销：已覆盖**（`rollback_snapshot` 轮次内容还原 / `rollback_self_patch` 自改快照一键还原 / `bootstrap_rollback`，Codebuff diff.mjs 的行级预览/部分应用未补）；**④三档沙箱：已融合**（只读 / 工作区 / 全权，全权 = 工作区 + 系统只读） | 全部自研、无外部印记；①④ Rust 侧与③均为「安全边界不破」语义；②为异源工具（插件/MCP）同名防覆盖的机制，内建工具名唯一故不丢合法工具 |
| 13 | LSP 跨文件符号导航 + 语言覆盖 | **已补齐**：`documentSymbol`（文件内大纲）+ `workspaceSymbols`（跨文件按符号名检索）+ Go（gopls）/Cpp（clangd）语言（覆盖 4→6 种），对齐 Codebuff lsp.mjs 能力缺口；`codebase-issue-solver` 技能「符号检索」优先 LSP 原生 | 与 Codebuff 的差距已闭合；LSP Server 未装时降级 `grep` + BM25 语义索引 |
| 14 | 编码内核三项能力对比（对照 Codebuff 中文版，2026-12-08 实证） | **①代码库依赖图：我们更强**（真 import/调用关系图 via codegraph MCP 预设；Codebuff `code-index.mjs` 只是 BM25 词索引，无依赖图）；**②LSP 符号导航：已对齐**（`996bc4c` 补 documentSymbol/workspaceSymbols + Go/Cpp，覆盖 4→6 种，此前 Codebuff 领先的差距已闭合）；**③能力注册表单一 owner：等价**（`capabilityConcern.ts` 语义与 Codebuff `capabilities.mjs` 一致；我们工具 58 vs 其 ~20，异源更多故裁决更有价值） | 全部自研、无外部印记；依赖图我们原本就有（MCP codegraph/graphify 已接）；LSP 语言覆盖仍差 JSON（可选补） |
| 15 | 本地 8787 免费池网关自限流（2026-12-08 发现） | **是**：`/health` 显示 `limits.tokensPerDay=200000` + 今日 `usage.tokens=15,044,719`（超 75 倍）；brain.log 曾触发 `429 free_quota_exhausted（200000）`——网关确实自限流过一次 | ① 当前 `settings.unlimited:true`（未在限流，实测 HTTP 200）；② 烧爆 token 的是**推理模型** `nemotron-3.5-lightning`（40 请求 / 12.7M token，约 31.7 万/请求，reasoning_content 计费）；③ 该网关为独立 `WebToExe-Gateway.exe`（不在本仓源码），`unlimited` 状态平台侧改不了；④ 非推理模型（`openai-fast`，reasoningLen=0）可省一个量级，但偶尔多动作 |
| 16 | 人格文件化（对照 OpenClaw SOUL.md/USER.md） | **已实现**：人格由本地纯文本文件决定（`%APPDATA%/WebToExeLhm/personality/<roleId>.md`），改写文件即改人格；注入语义**文件优先、配置兜底**（`personality.rs` `resolve_persona` + 前端 `resolvePersona` 统一入口，覆盖开发者模式岗位 req_advisor/coder/fixer/reviewer、专家、协作成员三类注入点）；IPC `personality_list/load/save/delete/resolve` + 设置页「维护」人格文件管理面板（列表/编辑/新建/删除） | ① 与 OpenClaw 的差距已闭合（纯文本可改写 + 文件优先）；② 文件缺失/损坏回退配置人格，绝不阻断注入；③ 人格文件为平台数据目录，用户可自行拷入拷出 |
| 17 | 用户级主动执行（对照 OpenClaw cron/hooks/webhook） | **已实现**：定时任务 + webhook 本地触发 + 主动推送闭环（`agent_schedule.rs` + `stores/schedule.ts`）。**定时**：简化 cron（`every:30s`/`every:5m`/`every:1h`/`daily:HH:MM` **本地时区**），后台调度循环到点 emit `agent-schedule:fire` → 前端调总控派发执行；**webhook**：127.0.0.1:8797（被占顺延 8798~8801；8787~8791 归网关、8792~8796 归视频接口/OpenMotion）`POST /hook/:taskId`（仅回环非外部暴露）同款触发；**主动推送**：结果经 `schedule_note` 回写状态 + 日志/toast 回推。**系统级守护**：`HKCU\...\Run` 登记 `WebToExeLhmAutostart`（不开服务/不写计划任务、可一键撤销）；**补跑**：`agent_schedule_heartbeat.json` 记录最后在线时间，重启后离线 ≥30s 则对窗口内命中规则的任务补跑一次并累加 `missedCount`，事件带 `missed/gapSecs` 如实标注。**可靠性闭环**：触发先入 `agent_schedule_pending.json` 再 emit（前端 ready 握手 + `pending_take` 兜底 + `runId` 去重）、前端 `fireQueue` 串行消费（总控忙退避重试不丢任务）、落盘失败不派发、`write_atomic` 原子写 + 损坏留档、保存只覆盖配置字段、命名互斥量单实例闸门；**无人值守边界**：定时工具只放行只读工具（中/高危 fail-closed），tool 入参必须是合法 JSON 对象。IPC `schedule_state/save_task/delete_task/set_global/set_enabled/trigger/note/history/pending_take/frontend_ready/autostart_get/autostart_set` + 设置页「维护」主动执行面板（授权门/自启开关/任务管理/触发日志） | ① **显式授权门**：全局开关默认 false，开启须经 `security.request` 确认（计划任务/服务持久化是安全红线，非提示词自觉）；② `daily` 按本地时区（`GetLocalTime` 算本地 UTC 偏移，项目刻意不引 chrono）；③ 任务只执行用户配置指令，建议只读/分析类；④ 总控忙时 `dispatch` 拒绝（不打断执行中的任务）；⑤ 自启只登记**当前用户** Run 键（无管理员、无服务），开启须过 `security.request`、撤销免确认；补跑只补一次并诚实计数（`missedCount`），不伪装准点；⑥ prompt 任务「已派发」写 `dispatched` 而非 `ok`（dispatch=true 只代表总控接管）；⑦ 历史只保留最新 50 条、超长离线窗口不因扫描上限漏判 |
| 18 | 外部 IM 消息渠道（对照 OpenClaw 单网关 20+ 渠道 WhatsApp/Telegram/Discord/Slack…） | **只记差距、不改代码**：我们是「多渠道 = 模型上游」（ovh/kilo/自定义）+ WebChat + 手机遥控 + 远程任务下发（`remote://task`），入口是「当前应用」；OpenClaw 的入口是「你现在正在用的聊天软件」，单网关同时接 20+ IM 协议 | ① 自研 20+ IM 协议不现实（每渠道 token/认证/长连接 + 持续维护）；② 用户红线「不要外接」→ 不能套 OpenClaw 适配器；③ 差距记档，**不接外部、不改代码**。若未来要补齐方向：复用现有手机遥控/WebChat 下发链（`remote://task` / `main.ts` 多端协同）做「统一远程入口抽象」，预留 IM 适配位 |
| 19 | 与 anthropics/skills（Claude 官方 Agent Skills 样例集，206k★，Apache 2.0）对照 | **无实质能力缺口，仅设计参考**：①**搜索/网页**：对方仓库**无** web-search/web-fetch 技能（属 Claude 内置工具，不在 skill 文件里），我们已有 `web_search`（DDG/Bing 纯函数）+ `web_acquire`（12 引擎路由）+ `wte_fetch`（JS 渲染/反爬）+ `force_extract_web`，链路闭环且更完整；②**技能系统**：我们 39 内置技能 + `SkillMeta`（含 role/workflow/success_metrics/invocation 扩展字段）+ **两级渐进式披露**（`get_skills` 元数据 → `read_skill` 全文 → `list_skill_assets`/`read_skill_asset` 包内资料按需）+ `skillRoute.json` 15 条意图路由（strong=3/weak=1/negative=-3），结构已对齐甚至超出；③**文档处理**：对方 `pdf`/`docx`/`pptx`/`xlsx` 用纯库生成（**不依赖宿主 Office**），我们已有读取（`book_extract` pdf/epub/docx + **xlsx/pptx/pdf 纯库原生**（`office_kit` zip+XML + `pdf_kit` lopdf）+ `markitdown` 远程 URL 全格式→MD）与生成（**生成侧已自研纯库**：`office_kit` docx/xlsx/pptx 零新增依赖 OOXML 直写 + IPC `office_write_docx/xlsx/pptx` + 三技能改「纯库优先」（`6f4e5db`/`e0ff5f4`），摆脱 WPS COM；`pdf_merge` pypdf + `pdf_math_translate` pdf2zh 保持） | **只记差距、不改代码**（用户红线「不要外接」，不套对方技能代码）。真实可改进点（是**改善现实现**而非补能力缺口）：①文档生成：**已用纯库 `office_kit` 摆脱 WPS COM**（`6f4e5db` 生成器 + `e0ff5f4` 技能纯库优先；仅复杂排版/图表/公式回退 WPS COM，需装 WPS）；②pptx/xlsx：**已用纯库 `office_kit::read_pptx/read_xlsx` 原生解析**（zip+XML，支持 sharedStrings/稀疏单元格/段内 run 拼接，`office_read_*` IPC，`book_extract` 已接入）——本地文档读取摆脱 pip `markitdown`（`markitdown` 仅保留给远程 URL 抓取）；③pdf：**已用纯 Rust `pdf_kit`（lopdf，关默认特性避免 chrono/rayon）原生抽取**（按页解压内容流 + ToUnicode，`pdf_read_text` IPC，`book_extract` 优先原生、`pdftotext` 仅作可选兜底）——三项外部运行时依赖（WPS COM / pip markitdown 本地读取 / poppler）**已全部摆脱**；扫描版 PDF 仍需 OCR（数据边界，非依赖问题） |
| 20 | 平面视觉出稿（海报 / 宣传单 / 易拉宝 / 主视觉 / 名片…，2026-12-09 真机） | **已实现**：①**意图修正**——「设计一张海报」此前落 `chat(55)` 被 `classifyUserIntent` 判 CHAT，只回一段设计描述、右栏「本次为对话/咨询，不产出代码」；现 `intentClassifier` 新增视觉设计分支（设计/排版动词 或 做一张/出一版+量词 + 海报类对象 → `create(88)`），`isPureChatTurn`/`classifyUserIntent` 均放行；②**路由**——`analyzeIntent` 海报/宣传单/易拉宝/主视觉/名片/菜单/证书/请柬/展架 → 内置技能 `poster_design`（40 内置技能，`language=html`），纯 logo/标志走 `logo_design` 不走海报；③**交付**——开发者模式 `posterOnly`：网关直出**单文件 A4 印刷级 HTML**（`@page size:A4`、内联矢量、留白占位、禁编造电话/地址），落盘 `poster.html` → 左侧「网页预览」立即可见；可选 `poster_export_pdf`（本机 Edge/Chrome 无头 `--print-to-pdf`，浏览器缺失时降级打印提示），不套 exe、不编译；④技能正文 `POSTER_DESIGN_MD`（A4 硬规范 + 留白规则 + 失败条件） | ① 网页 AI（专业/儿童）通道仍走 web_exe 套壳出 exe（可打开可打印）；② PDF 导出依赖本机 Chromium 内核（Edge/Chrome），无浏览器时只出 HTML + Ctrl+P 提示；③ 依赖**网关模型**能力（模型不遵守 A4 规范时由 `sanitizePosterHtml` 兜底补 `@page`） |
| 21 | 技能大脑（agent 大脑自动搜三仓库技能，2026-12-09） | **已实现**：内置路由拿不准（`!intent.skill` 或 `intent.layer` 是 L5）时，自动在**三个仓库**搜用户需求相关技能：repo1 内置技能库（40，已被 routeSkill 处理）、repo2 内置子技能仓库（gamedev 80 + eng 11 + shortdrama **预留未打包**（本机随包，`skill_brain_catalog` 列目录）、repo3 社区插件市场（`dsh_market_search`，联网）。**打分统一放 TS 侧**（`utils/skillBrain.ts` 纯函数：CJK 二元组 + 拉丁词分词、`scoreSkill` 用**重叠系数 + noisy-OR**（title0.7/desc0.6，name 命中加成 +10）、`pickWinner` 阈值 40），Rust 只列目录+解析 frontmatter（`skill_brain.rs`；`parse_skill_frontmatter_meta` 已修 **YAML `>`/`|` 块标量**，gamedev 大量 `description: >` 不再被解析成 `>`）。**自动执行策略**：repo2 命中 → `skills.preload(id)` 进 `contents[id]` + `brainKnowledgeIds`，作为知识补充注入 prompt（`skillBlock()`/dev system，**不改 `skills.current`**，不破坏构建流水线）；repo3 命中 → 只 surface 候选（log + toast + 精确插件名），**绝不自动安装**（用户红线：安装必须经 toolRegistry 黄卡确认器）。触发只加在「拿不准」处，不给正常路由加延迟；`generateWithTools` 用 fast=true 只扫本机 repo1+repo2（零网络），repo3 带 2s 超时兜底 | ① repo3 是**发现+提示**，安装仍需黄卡确认（红线）；② 市场搜索靠 `marketKeyword` 抽短关键词（英文词优先，否则剥虚词取最长片段），长中文需求不一定 substring 命中插件元数据；③ 打分是启发式，低于阈值不自动接管（保守）；④ 真实语料（2026-12-09 校正）：Godot 需求→godot-2d-movement(60)、Unity 需求→unity-physics(56)/animation(48)、代码审查→eng code-review(60)；同域技能（physics vs animation、security vs review）有并列/近似，关键词匹配的固有精度边界，非缺陷 |
