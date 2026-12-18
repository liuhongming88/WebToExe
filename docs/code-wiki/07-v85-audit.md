# 07 V8.5 审计报告（历史存档）

> ⚠️ 本章是 **2026-11-19 的历史审计**，版本号、统计数字、问题清单均已过期。
> 意图智能度与差距请看 [12 L6 意图理解评估与 V9.0 差距](12-l6-intent-v9-gap.md)；具体升级路线见 [13 自然语言理解升级方案](13-natural-language-understanding.md)。

> 审计对象：当前工作区（代码基线 `8.4.26` + 未提交的 V8.5 改动）
> 审计方式：源码逐文件核对 + `git diff` + `cargo test --lib` + `vitest run`
> 审计时间：2026-11-19

## 1. 结论先行

| 维度 | 结论 |
|---|---|
| 测试 | Rust **730 passed / 24 ignored / 0 failed**；前端 **1305 passed / 0 failed** |
| 编译 | `cargo test` 成功；存在 4 类非阻塞 warning |
| 版本 | 代码/清单一致为 `8.4.26`，但 **README 与功能文档仍写 V8.2.0**，V8.5 改动未提交、未升版本 |
| 主链 | C++/Python/Web/APK 四条构建链完整；意图识别、工具循环、网关调度、福利雷达主链闭环 |
| 最大缺口 | ① 多端协同主脑桥未真正转发 prompt；② V8.5 新增 Rust/Go/嵌入式领域没有构建器；③ 编译参数 TOML 档位仍是 TODO |

**发版建议**：先处理 P0（版本/文档/新领域闭环/主脑桥），再处理 P1（权限语义、API 兜底提示词、注释一致性）。

## 2. 版本一致性

| 文件 | 实际值 | 状态 |
|---|---|---|
| `app/package.json` | `8.4.26` | ✅ |
| `app/src-tauri/Cargo.toml` | `8.4.26` | ✅ |
| `app/src-tauri/tauri.conf.json` | `8.4.26` | ✅ |
| `app/src-tauri/updater/latest.json` | `8.4.26` | ✅ |
| 根目录 `latest.json` | `8.4.26` | ✅ |
| `updater/latest.json` | `8.4.26` | ✅ |
| `README.md` | `V8.2.0` | ❌ 严重滞后 |
| `docs/FEATURE_SUMMARY.md` | `V8.2.0` | ❌ 严重滞后 |
| `docs/dashboard.html` | 638 Rust / 731 前端 / IPC 200 | ❌ 旧数据（实际 722 / 1304 / 238） |
| `docs/CODE_WIKI.md` | `8.2.0` | ❌ 旧入口 |

影响：
- 自动更新链路使用 `tauri.conf.json` 与 `latest.json`，当前版本号一致，**不会断链**；
- 但对外宣传、验收报告、用户认知与实际版本不一致，属于发版口径风险；
- V8.5 改动全部处于未提交状态，若直接打包会产出“8.4.26 安装包内含 V8.5 功能”的错位版本。

建议：确定 V8.5 版本号后，一次性同步 6 个版本文件 + README + FEATURE_SUMMARY + dashboard + 本 Wiki。

## 3. V8.5 改动清单

`git diff --stat`：29 个文件，+1653 / -632。

### 3.1 桌面自动化

- `commands/computer_use.rs`（735 行改动）：
  - 全面替换 `mouse_event` / `keybd_event` 为 Windows `SendInput`；
  - 新增 `computer_key_chord` 组合键、`computer_foreground_window` 窗口前置、`computer_clipboard_write` 剪贴板写入；
  - 所有键鼠动作统一走 `security::gate::request_approval`；
  - 组合键语义：先按修饰键 → 按目标键 → 逆序抬起修饰键。
- `security/gate.rs`：`is_guarded_kind` 增加 `foreground_window`。
- `lib.rs`：注册 3 个新命令。

### 3.2 模型层

- `brain.rs`（175 行改动）：
  - `chat()` 增加 `max_tokens.max(256)`，修复 `test_connection` 被推理模型截断为空；
  - 增加 temperature 自适应：先发 0.1，命中 temperature 相关 400 自动用 1.0 重试；
  - `load_config` / `save_config` 把手动配置的 `api_fallback` 同步到顶层 `base_url/model/api_key/engine`。

### 3.3 新领域技能与意图

- `skills.rs`：新增 `rust_web3` / `go_backend` / `embedded_c` 三个技能模板；`BUILTIN_SKILL_VERSION 11 → 12`。
- `requirement.ts`（413 行改动）：
  - L4 新增运维部署 / 数据分析 / 游戏服务端 / 区块链 / Go 后端 / 嵌入式；
  - 新增对应正则与技能映射；
  - 意图理解回归修复：C++ 正则去掉末尾 `\b`、写作类需求（自我介绍/周报）不再判 CREATE、`review` 判 ANALYZE、UI 增量（给首页加搜索框）判 MODIFY、带本地路径的改动判 MODIFY；
  - `PyQt5/PySide6` 这类「字母→数字」库名末尾 `\b` 不成立，`PY_GUI_INTENT_RE` 改为允许数字后缀（实测已从 `python` 修正为 `python_gui`）；
  - `intent-matrix.spec.ts` 新增 116 条意图回归用例（分类 39 + 通道 5 + L1~L5 路由 21 + 产物路由 4 + 原有基线），当前全绿。

### 3.4 多端协同

- `gateway/ws.rs`（146 行改动）：
  - 新增 `OrchestratorBridge` trait 与安装/清除入口；
  - `task:start` 优先级改为：主脑桥 → 真实 g++ → demo；
  - `artifact:get` 从真实扫描结果返回 size/path/kind；
  - 截图回退到主程序自身作为 `wte_shot`。
- `lib.rs`：新增 `RealOrchestratorBridge`，启动 1.5s 后安装。

### 3.5 产物命名与构建

- `builder/mod.rs`：`sanitize_file_name` 剥离 `.exe/.dll/.apk/.bin`，防重复后缀。
- `builder/python.rs`：改用 `product_name()`，Python 产物不再叫 `proj_xxx.exe`。
- `commands/build.rs`：`set_project_product` 在本轮无中文名时清除旧 `productTitle`。
- `builder/cpp17.rs`：icon 测试改为只钉整数 ID，不钉路径分隔符。

### 3.6 前端

- `agent.ts` / `trace.ts`：补齐 intent / 编译中 / 编译完成/失败轨迹事件；
- `devmode.ts`：入口改名、产物名跟随需求；
- `project.ts` / `requirement.ts` / `skillAgent.ts`：命名与意图同步；
- `RightPanel.vue` / `SystemMatrix.vue` / `ApiManualConfig.vue`：UI 修复；
- 测试：`requirement.spec.ts` 新增 93 行，`console-panel.spec.ts` / `projectHint.spec.ts` 同步。

### 3.7 混合意图与 OS 操作闭环

- `requirement.ts`：`analyzeIntent` 收口 hybrid —— 代码 + OS 操作的需求不再被静默当成纯 web，而是返回 `mode: "hybrid"` 并保留基础路由选出的代码技能；
- `agent.ts`：检测到混合任务时弹「切到开发者模式」确认；`routeSkill` 在非开发者模式下明确阻断并说明原因；
- `devmode.ts`：新增 `operate()` OS 通道（纯桌面任务不建项目、不写码、不编译），`generateWithTools` 对 hybrid 追加桌面能力提示，且「只做桌面操作、未写源码」也按成功收尾；
- `toolRegistry.ts`：新增 `desktop_pointer`（只读坐标/分辨率）与 `desktop_input`（click/type/key/hotkey/scroll/drag/focus/clipboard），底层对接 Rust `computer_use` 的 SendInput 全链路；两者走 on-demand 披露并接入安全审批；
- `toolLoop.ts`：新增 `initialDisclosed`，桌面闭环开局即展开眼手工具，并按已展开集合过滤摘要，避免提示词自相矛盾。

## 4. Bug / 风险清单

### P0（发版前必须处理）

| # | 问题 | 证据 | 影响 |
|---|---|---|---|
| P0-1 | 版本口径不一致，V8.5 未提交未升版 | `README.md:9` 写 V8.2.0；6 个版本文件写 8.4.26 | 发版产物与宣传错位 |
| P0-2 | 多端协同主脑桥未真正转发 prompt | `lib.rs:858-885` 只发 ack + `FallbackDispatcher`；`ws.rs:605` 编译固定 Hello World | 手机端任务无法执行用户真实需求 |
| P0-3 | V8.5 新增 Rust/Go/嵌入式领域无构建器 | `requirement.ts:1043-1093` 映射到 `rust_web3/go_backend/embedded_c`；`commands/build.rs:509-514` 仅支持 4 种类型；`skills.rs` 仅模板 | 用户命中这些领域后必然编译失败 |

### P1（应尽快处理）

| # | 问题 | 证据 | 影响 |
|---|---|---|---|
| P1-1 | 编译参数 TOML 档位仍是 TODO | `orchestrator.rs:1469-1489` 明确“本轮 TODO”“不实现” | 编译参数无法按项目配置，只能硬编码 |
| P1-2 | `full` 权限仍会被后端审批门拦 | `toolRegistry.ts:1631` full 直接放行；`computer_use.rs:539-545` 仍 `request_approval` | “完全访问”语义与实际行为不一致，桌面自动化仍需人工点确认 |
| P1-3 | API 兜底提示词写死纯控制台 C++ | `brain.rs:1491-1505` 禁止 Qt/GUI，只输出 C++ | Qt/H5/Python 需求走 API 兜底时质量严重下降 |
| P1-4 | `computer_foreground_window` 审批类型写成 `click_at` | `computer_use.rs:603` | 审计/统计把窗口前置误记为点击 |
| P1-5 | `set_project_product` 注释与实现不一致 | `commands/build.rs:786` 称“缺省不动”；`815-817` 实际移除 `productTitle` | 后续维护者会被注释误导 |
| P1-6 | ~~UIA 失败无自动回退~~ ✅ 已修复（2026-12-18） | `ui_tree.rs::exec_with_fallback`：UIA 直执行 → 重定位重试 → 坐标点击/置前台键盘 → `UIA_FALLBACK_EXHAUSTED` 明确报错；`ActResult.via` 回执实际路径 | 眼手链路控件树变化时不再需人工干预 |

### P2（技术债 / 体验）

| # | 问题 | 证据 | 影响 |
|---|---|---|---|
| P2-1 | 超大文件 | `brain.rs` 378KB、`agent.ts` 311KB、`project.rs` 233KB、`plugins.rs` 210KB、`skills.rs` 182KB、`orchestrator.rs` 134KB | 可维护性差、合并冲突高 |
| P2-2 | 生产模块大量 `unwrap/expect` | `plugins.rs` 141、`project.rs` 105、`plugin_runtime.rs` 68、`orchestrator.rs` 65 | Mutex 中毒 / 解析失败时可能 panic |
| P2-3 | 编译 warning | `computer_use.rs:358,378` 未使用 mut；`ui_tree.rs:118` 字段未读；`gitee_tokens.rs:29` 常量未用；`app.rs:799` 非 snake_case | 噪声掩盖真实告警 |
| P2-4 | 仓库根目录大文件 | `mingw64-13.2.0.7z` 86MB、`WebToExeLhm_8.2.0_x64-setup.exe` 30MB、多个 build log | 仓库体积大、易误提交 |
| P2-5 | 旧文档数据过期 | `docs/dashboard.html` 638/731/200 | 对外展示不可信 |
| P2-6 | demo 分支仍保留 | `ws.rs:271-314` `spawn_demo_task` | 无桥无 g++ 时会给手机推假结果 |
| P2-7 | `agent.ts` 串行保护会静默拒绝新需求 | `agent.ts:2627-2630` 忙时直接返回 false | 用户连续下发需求时体验不佳（已有队列机制但仅 devmode 使用） |

## 5. 功能闭环矩阵

| 功能 | 状态 | 证据 |
|---|---|---|
| 三模式切换（儿童/专业/开发者） | ✅ 已闭环 | `App.vue:56-99`、`MainLayout.vue:1236-1245` |
| 统一意图识别（L1–L7） | ✅ 已闭环 | `requirement.ts:907-1126` + `requirement.spec.ts` |
| C++17 构建 | ✅ 已闭环 | `builder/cpp17.rs` + `start_build` |
| Python 构建 | ✅ 已闭环 | `builder/python.rs` + PyInstaller 自装 |
| H5 → Windows EXE | ✅ 已闭环 | `builder/web_exe.rs` + `windres` |
| H5 → Android APK | ✅ 已闭环 | `builder/apk.rs` + `apk_sign.rs` + `build_mobile_apk` |
| 产物命名（phys/display 解耦） | ✅ 已闭环 | `builder/mod.rs:22-161`、`set_project_product` |
| 编译失败自愈 | ✅ 已闭环 | `agent.onBuildFailure`、`squashErrors`、`rescueWithTools` |
| 开发者工具循环 | ✅ 已闭环 | `toolLoop.ts` + `toolRegistry.ts` 32 工具 |
| 内嵌网关多源调度 | ✅ 已闭环 | `gateway/catalog.rs` 28 款 + `upstream.rs` 私有优先 |
| 私有 Key DPAPI | ✅ 已闭环 | `gateway/mod.rs`、`commands/plugins.rs::secret_*` |
| 外部固定 Key | ✅ 已闭环 | `gateway/mod.rs:63-118` |
| 网关健康/熔断/频控/配额 | ✅ 已闭环 | `health.rs` / `circuit.rs` / `ratelimit.rs` / `quota.rs` |
| 福利雷达三级兜底 | ✅ 已闭环 | `commands/welfare.rs` Tier1/2/3 |
| 插件安装与运行时 | ✅ 已闭环 | `commands/plugins.rs` + `plugin_runtime.rs` |
| DSH Market 发现 | ✅ 已闭环（只读元数据） | `commands/dsh_market.rs` |
| MCP 预设（CodeGraph/Graphify） | ✅ 已闭环 | `commands/mcp_presets.rs` + `orchestrator.runMcpIntent` |
| 自动更新 / 签名 | ✅ 已闭环（版本号待同步） | `tauri.conf.json` + `updater/latest.json` |
| 联邦自愈 | ✅ 已闭环 | `reports.rs` + 启动下拉验签 |
| SendInput 键鼠 | ✅ 已闭环（编译/单测） | `computer_use.rs` + `security/gate.rs` |
| UIA 眼手 | ✅ 已闭环（三级兜底 + 真机探针待跑） | `desktop_snapshot/find/click_ref/type_ref` + `exec_with_fallback` 三级兜底（重试→坐标/键盘→明确报错） |
| 开发者权限三档 | ⚠️ 部分闭环 | 前端 gate 三档；后端审批门始终拦截（P1-2） |
| 多端协同 WS / 产物回查 | ⚠️ 部分闭环 | 协议、配对、artifact 已真实；prompt 执行未真实（P0-2） |
| 手机遥控 / 跨网 | ⚠️ 部分闭环 | `remote_probe` / `tunnel` / APK 链存在，需真机验证 |
| 网页抓码 / 强制抓取 / 复制兜底 | ⚠️ 部分闭环 | 依赖网页 DOM，已有 15s 超时 + force + copy fallback |
| V8.5 新领域（Rust/Go/嵌入式） | ❌ 未闭环 | 仅技能模板，无构建器（P0-3） |
| 编译参数 TOML 档位 | ❌ 缺失 | `orchestrator.rs:1469-1489` TODO |
| 数据分析 / 游戏服务端 / 运维部署 | ✅ 已闭环 | 复用 python / cpp 构建器 |

## 6. 测试与验证记录

```text
cargo test --lib
running 739 tests
test result: ok. 715 passed; 0 failed; 24 ignored; 0 measured; 0 filtered out
finished in 6.45s

vitest run
Test Files  112 passed (112)
Tests       1304 passed (1304)
Duration    5.36s
```

说明：
- Rust 的 24 个 ignored 多为需要真实工具链 / 网络 / GUI 的用例；
- 前端 1304 个用例覆盖意图、工具循环、构建状态机、验证码、复制兜底、注入等（其中 `intent-matrix.spec.ts` 120 条为意图理解回归矩阵）；
- 测试全绿不代表 P0 功能缺口不存在——“测试覆盖的是已实现路径，未实现路径没有用例”。

## 7. 建议修复顺序

### 第一批（P0，发版阻断）

1. 确定 V8.5 版本号，统一 6 个版本文件 + README + FEATURE_SUMMARY + dashboard + Wiki。
2. 二选一处理新领域：
   - 方案 A（推荐）：补 Rust / Go / 嵌入式构建器（`cargo build` / `go build` / `arm-none-eabi-gcc`），接入 `start_build`；
   - 方案 B（临时）：在 `analyzeIntent` 中把这三个领域标记为“暂不支持本地构建”，引导用户改用已有技术栈，避免假失败。
3. 主脑桥要么真正接入本地 orchestrator（把 prompt 传给 `OrchestratorState` / `brain_protocol_build`），要么在 UI 明确标注“跨端任务当前为演示编译”，不允许静默产出 Hello World。

### 第二批（P1）

4. 统一 `runPermission=full` 语义：后端审批门支持“已授权 full”白名单，或前端在 full 下自动 `security_resolve`。
5. 把 API 兜底的 `CODE_SYSTEM` 改成按技能/语言动态生成，支持 Qt/H5/Python。
6. 修正 `foreground_window` 审批 kind 与 `set_project_product` 注释。
7. UIA 失败增加“快照重试 → 键鼠回退 → 明确报错”三级兜底。

### 第三批（P2）

8. 拆分 `agent.ts` / `project.rs` / `plugins.rs`，按子域拆模块。
9. 清理生产路径 `unwrap/expect`，统一 `?` + `AppError`。
10. 清除 warning，补 `#[allow(dead_code)]` 或删除未用代码。
11. 清理仓库根目录大文件与旧日志，补充 `.gitignore`。
12. 更新 `docs/dashboard.html` 与所有旧报告中的测试数字。

## 8. 审计边界

- 未执行 `npx tauri build`（耗时且需签名环境），因此未验证最终安装包；
- 未做真机手机遥控 / APK 安装 / UIA 实际点击验证；
- 未逐条审查 1174 处 `unwrap/expect`（大量位于 `#[cfg(test)]`），仅按文件密度排序提示风险；
- 未审计第三方依赖漏洞（建议后续跑 `cargo audit` / `npm audit`）。
