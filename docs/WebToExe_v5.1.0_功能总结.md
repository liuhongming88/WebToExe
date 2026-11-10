# WebToExe v5.1.0 软件功能总结

> 版本：**5.1.0** · 平台：Windows x64（NSIS 安装包） · 基线日期：2026-11-10
> 定位：**一句话需求 → 自动抓码 → 落盘 → 编译 → 可运行 EXE，全程无人值守**
> 数据来源：源码扫描、命令/事件契约审计、`vue-tsc`、`vitest`、`cargo test --lib` 实测

---

## 一、产品定位与总体架构

WebToExe 是一个**本地 AI 软件工厂**：用户在中间网页里用一句话描述需求，平台自动抓取代码、写出源码、语法门禁、编译、冒烟验证，产出可运行的 Windows EXE（也支持 Python / H5 / Qt / APK 技能）。

```
生成端（127.0.0.1:8787 免 Key 网关）      执行端（WebToExe 本机 Rust）        分发端（publish + updater）
┌────────────────────────┐   ┌────────────────────────────────┐   ┌────────────────────────┐
│ 分阶段模型路由 / 失败惩罚 │ → │ 检查点 → 落盘 → 语法门禁 → 构建   │ → │ probe → 审计 → latest.json │
│ 实测权重选型            │   │ → 输出治理 → 自愈重试 → 产物      │   │ → Release 发布             │
└────────────────────────┘   └────────────────────────────────┘   └────────────────────────┘
```

技术栈：**Tauri 2 + Rust + Vue 3 (`<script setup>`) + Pinia + TypeScript**；编译链为 **MinGW 13.2 / g++ C++17**，另有 Python、H5、Qt、Android(APK) 技能通道。

---

## 二、v5.1.0 本轮变更（相对 5.0.0）

| # | 变更 | 说明 |
|---|---|---|
| 1 | **顶栏净化** | 专业模式不再渲染顶栏，仅儿童模式保留极简顶栏；三态按钮从顶栏移除 |
| 2 | **三态切换归位** | 👦 \| 🛠 \| 🚀 分段控制器下沉到底部输入坞，并落在「技能」按钮**右侧**、与「更多」相邻——它是切换按钮，不是工作按钮 |
| 3 | **闲聊语义彻底删除** | 移除 `IntentMode` / `isChitchat` / `chat` 任务类型；所有需求默认进开发流水线，只有明确「分析/解释」类请求才允许纯文本回复且**不建目录、不编译** |
| 4 | **右栏折叠可寻边** | 折叠后分隔线命中区贴窗口右缘内侧（10px），悬停发光、双击展开，与左侧导航栏行为完全一致 |
| 5 | **遮罩状态防卡死** | 菜单展开时临时隐藏原生 Webview；组件卸载强制 `setOverlay(false)`，避免切模式后网页长期隐藏 |
| 6 | **模式互斥时序** | 儿童 ↔ 开发者 ↔ 专业互斥切换时，Webview 隐藏/恢复的 watcher 顺序正确，不再出现网页闪现 |

---

## 三、功能模块清单（15 项，全部落地）

| 模块 | 实现位置（实测） | 状态 |
|---|---|---|
| 输出治理 + 防注入 | [govern.ts](file:///d:/WebUI编译器/app/src/stores/govern.ts) `wrapCompilerOutput` / `governError` / `shrinkForHistory` | ✅ |
| 审计落盘 | [audit.rs](file:///d:/WebUI编译器/app/src-tauri/src/builder/audit.rs) 四件套 + Tee 双流（4MiB） | ✅ |
| 分阶段模型路由 | 网关 `model-pool.js` / `pipeline.js`（独立仓库，实测在线） | ✅ |
| 检查点快照 | [project.rs](file:///d:/WebUI编译器/app/src-tauri/src/commands/project.rs) `list/rollback/clear_snapshots` | ✅ |
| 语法预检门禁 | [syntax_check.rs](file:///d:/WebUI编译器/app/src-tauri/src/commands/syntax_check.rs) + [ingest.ts](file:///d:/WebUI编译器/app/src/stores/ingest.ts) 打回 AI | ✅ |
| 更新闭环 | [updater_manifest.rs](file:///d:/WebUI编译器/app/src-tauri/src/updater_manifest.rs) `build_latest_json` + 默认分支探测 | ✅ |
| yield 构建会话 | [yield_io.rs](file:///d:/WebUI编译器/app/src-tauri/src/builder/yield_io.rs) 增量轮询 600ms | ✅ |
| 资产流水线 | [icon.rs](file:///d:/WebUI编译器/app/src-tauri/src/commands/icon.rs) PNG → 多尺寸 ICO → windres | ✅ |
| 三套 design tokens | [designTokens.ts](file:///d:/WebUI编译器/app/src/designTokens.ts) 极简 / 仪表盘 / 儿童 | ✅ |
| 环境索引注入 | [dep_fetch.rs](file:///d:/WebUI编译器/app/src-tauri/src/builder/dep_fetch.rs) 自动注入 `-I` / `-L` / `-l` | ✅ |
| 强制降级开关 | [devmode.ts](file:///d:/WebUI编译器/app/src/stores/devmode.ts) `forceDegrade` + ModeSwitch 勾选 | ✅ |
| 视觉质量铁律 | [project.rs](file:///d:/WebUI编译器/app/src-tauri/src/commands/project.rs) `gui_ui_quality_gaps`（图标/背景/圆角/字体缺一打回） | ✅ |
| 布局修复 | [MainLayout.vue](file:///d:/WebUI编译器/app/src/components/layout/MainLayout.vue) `min-width:0` 链 + 双击折叠/寻边 | ✅ |
| 依赖自寻址 | [dep_fetch.rs](file:///d:/WebUI编译器/app/src-tauri/src/builder/dep_fetch.rs) 白名单下载 + 解压定位 + 防 Zip Slip | ✅ |
| 签名/更新密钥归一 | 无密码密钥（keyID `03E3A3C1AE139FE5`）+ `.sig` 验签 | ✅ |

---

## 四、开发流水线（8 步）

```
路由选模型 → 检查点快照（落盘前） → 落盘 → 语法门禁（落盘后）
   → 构建 → 输出治理回传 → 失败惩罚换模型 → 重试/回滚（≤4 轮） → probe 冒烟 + 审计
```

- 检查点在**落盘前**（保住上一轮可编译状态），语法门禁在**落盘后**（不浪费全量构建），先后不可交换。
- 失败事件一次喂两个闭环：通道切换 + 模型降权。
- 网络超时不触发自愈改码，避免把网络问题误写成代码问题。

---

## 五、三模式矩阵

| 模式 | 入口 | 界面 | 技能 | Webview |
|---|---|---|---|---|
| 👦 儿童 | 输入坞 / KidHome | 极简浅色主页 + 独立顶栏 | 锁定儿童游戏技能 | 物理隐藏（保持挂载） |
| 🛠 专业 | 输入坞（默认） | 左产物 / 中网页+输入坞 / 右代码+日志 | 可手动选或自动识别 | 原生子 Webview 铺满中栏 |
| 🚀 开发者 | 输入坞 / DevTerminal | 纯 API 终端（无网页桥接） | 沿用当前技能 | 物理隐藏 |

三模式互斥；冷启动固定专业模式；运行时窗口图标随模式切换（儿童=粉色，专业/开发者=深蓝）。

---

## 六、质量门禁（实测）

| 门禁 | 结果 |
|---|---|
| `npx vue-tsc --noEmit` | **0 错误** |
| `npx vitest run` | **229 passed / 19 文件全过** |
| `cargo test --lib` | **238 passed / 0 failed / 4 ignored** |
| 命令契约审计 | 前端 115 个 `invoke` 命令 **全部在 Rust 注册**；117 个注册命令中仅 `analyze_exe`、`save_adapter_override` 为 Rust 内部使用 |
| 事件契约审计 | 16 个前端监听事件全部有发送方（5 个来自 Rust、11 个来自注入桥接脚本 `web_ai_bridge.js`），无孤儿监听 |
| TODO / FIXME | 前端与 Rust 均为 **0** |
| 遗留语义 | `isChitchat` / `chatMode` / 「闲聊」等 **0 命中** |

---

## 七、代码规模（实测，2026-11-10）

| 层 | 文件数 | 行数 |
|---|---|---|
| Rust 后端（`app/src-tauri/src`） | 44 | 24,758 |
| Vue 组件（`app/src`） | 27 | 8,883 |
| TypeScript（`app/src`） | 34 | 11,017 |
| **生产代码合计** | **105** | **44,658** |
| 前端测试（19 个文件） | 19 | 2,324 |
| Pinia stores | 27 | — |
| Tauri 命令 | 117 | — |

---

## 八、交付物

| 产物 | 路径 |
|---|---|
| 安装包 | `app/src-tauri/target/release/bundle/nsis/WebToExe_5.1.0_x64-setup.exe` |
| 签名 | 同目录 `WebToExe_5.1.0_x64-setup.exe.sig` |
| 更新清单 | 仓库根 `latest.json`、`updater/latest.json`、`app/src-tauri/updater/latest.json`、bundle 目录 `latest.json` |

---

## 九、已知短板（发布侧，不影响本机功能）

1. **Gitee Release 仍为空**：安装包从未上传到 `releases/download/v5.1.0/`，更新器检查更新时会 404。需在应用内「发布」或提供 Gitee token 后触发 `publish_release`。
2. **发布需人工确认**：`publish.json` 的 token 为空时不会自动上传，属预期行为。
3. **内置技能版本 v10**：版本化升级机制正常，老用户升级会生成 `.user-bak-<ts>.md` 备份。

---

## 十、验收结论

- **功能侧：完成。** 15 个功能模块全部落地，命令/事件契约双向核对无缺口。
- **质量侧：通过。** 三套门禁全绿，类型零错、单测零失败。
- **交互侧：通过。** 三态切换位于技能右侧；右栏折叠后可寻边双击展开，与左栏一致。
- **交付侧：本机可用，云端发布待执行。**
