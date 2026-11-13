# WebToExeLhm 软件功能总结

> 归档：2026-11-13 · 对应代码：main `963eb1d`（含 v6.4 开发线）· 线上稳定版：v6.3.0
> 本文是 WebToExeLhm 全部核心功能的**权威总览**，七大板块覆盖从网页到可执行程序的完整链路。

**一句话定位**：网页大模型 → 本地可执行程序 的工业级自动流水线工作台。你不写代码，在右侧内嵌 AI 网页里描述需求，平台自动抓码、落盘、编译、验证、交付。技术栈：Tauri 2 + Rust + Vue 3 + Pinia + TS。

当前线上 **v6.3.0**；main 已到 `963eb1d`（含 v6.4 开发线）。

---

### ① 核心流水线：网页 → 可执行程序
- **三端编译目标**：Windows EXE（C++/g++ 控制台·GUI·Qt）、Python（PyInstaller）、安卓 APK（H5 套壳）
- **网页 RPA 桥接**：自动填 Prompt、抓取网页返回代码（5s 看门狗 + 断点续传 + 大括号配平防卡死）
- **Draft & Refine 缝合**：抓到的碎片代码先本地模型「缝合」补全标签/配平括号再落盘，不硬拦
- **落盘方式**：整文件写入 + SEARCH/REPLACE 增量补丁（容忍空格/缩进差异）
- **探针/测试验证**：`verifyHooks` 纯函数化（单插件 2s/整体 8s 超时、2 次重试熔断）
- **产物管理**：`dist/` 持久化 + 产物面板刷新（orchestrator://done 统一信号）

### ② 多智体意图大脑（v6.4 主线，本次刚落地）
- **主脑协议执行器**：8 种动作（write_file / apply_patch / finish / compile / list_dir / read_file / search_code / run_test / ask_user），系统提示「整段回复必须就是 JSON 本身」+ 11+ 条铁律
- **感知四眼**：主脑能 `list_dir`/`read_file`/`search_code`/`run_test` 自己看清项目（只读沙箱 + 越界拦截 + `run_test` 白名单 + 30s 强杀），结果【观察结果】回灌下一轮
- **结构化记忆召回**：编译失败时 `recall_fix` 加权匹配历史修复经验（错误码 3 分/符号 2 分/文件 1 分）注入【历史修复经验】
- **中途提问状态机**：主脑推理中途 `ask_user` 挂起等用户选择（oneshot + select!），答案【用户回答】回灌；协议铁律 12「何时才问」防为问而问
- **护栏**：Guardian 同错 2 次熔断、ReadGuard 同目标连读 3 次熔断、DEFAULT_MAX_TURNS=8

### ③ 万物皆可插件生态
- **插件契约 v0.1**：唯一权威契约（`%APPDATA%/WebToExeLhm/plugins/[id]/`、plugin.json、JSON-RPC）
- **插件管家 Agent**：专职数字员工 `PluginAgent` + 独立协议，与 C++ 主脑**隔离**
- **主脑自主吞噬**：主脑输出 `auto_install_exe` → 白名单目录搜索 → 唯一候选自动封装/多候选弹窗/无候选 NOT_FOUND → `confirm_auto_install` 恢复
- **黑名单**：EXE_BLACKLIST（cmd/powershell/regedit/taskkill 等 23 项 LOLBins）双保险拦截
- **按需加载**：主脑输出 `load_tool` → 拉起插件进程取 `get_system_prompt` 全文注入
- **扩展中心 / 插件管理器**：安装、卸载、状态变更事件、呼吸灯

### ④ 免 Key 免费模型网关（极客福利）
- 本地 `127.0.0.1:8787/v1` OpenAI 兼容网关，默认免 Key
- **免 Key 免费池**：Pollinations → OVH 公共池自动降级（4s 超时静默切换）
- **免 Key 白嫖方案**：provider-dsh-free 一键接入
- **多供应商网关**：providers.json 数据源 + active_provider 覆盖
- 内置免费池 ≥28 款模型目录；`chat_stream` 连接超时+读空闲超时（非总超时，防长生成被掐断）

### ⑤ 工具链与环境
- **工具链管理器**：MinGW/Qt/Node/Python 检测、镜像源（Gitee 主 + GitHub 回退）、版本管理
- **环境部署**：Qt/Android/Env 部署向导 + 环境体检（EnvDeployModal/EnvGuideModal/AndroidEnvModal）
- **项目目录体检**：选错目录/空目录当场拦截，可注入全量源码分析任意项目

### ⑥ 体验与安全
- **启动屏**：开机视频（静音持久化 + 羽化）+ 两段式展开（3s 视频播完挂载网页，1.8s 定格后精确展开，无空窗）
- **儿童模式**：独立子窗口（猜数字 demo exe，~805KB）
- **多 Tab 隔离**：per-task 工作目录防串味 + TabBar
- **安全红线**：提示词禁删/禁格式化/禁改系统配置；`runExe` 沙箱超时强杀进程树；Prompt 注入 + 来源未知插件标红
- **仪表盘**：SystemMatrix / BrainCard / ModelLeaderboard / Trace 面板
- 主题（明暗）+ 中文目录映射（物理目录纯英文，中文标题存 meta.json）

### ⑦ 发版形态
- 安装包：NSIS 安装器 + minisign Ed25519 签名（nopass 私钥），应用内自动更新（`latest.json` 四处签名同步）
- 发布通道：Gitee Releases（attachment 上传/替换 + 换包四步流程），免签名 SEA 网关安装包内嵌（~89MB）
- v6.3.0 最终包：10,157,827 B，SHA256 `cc05ce10…`

---

**已提交未发版**：`c9ad249`（感知四眼 + 记忆召回 + 提问状态机，+1314 行）与后续 `08f8948`/`622b288`/`963eb1d`（并行会话产物：报告类修复设计、启动屏改占位、项目体检）都在 main 上，属 v6.4 开发线。
