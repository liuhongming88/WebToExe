# WebToExe v6.0.0 全方位功能核查报告

> **核查对象**：WebToExe AI 软件工厂（Tauri 2 + Rust 后端 + Vue 3/TS 前端）
> **核查时间**：2026-11-11 05:30（GMT+8）
> **核查方法**：代码静态走查（后端模块/命令注册/前端封装）+ 编译与测试自动化验证 + 构建产物与发布链清点
> **总体结论**：✅ **功能全部落地，无空壳/占位实现，`cargo check`/`cargo test` 全绿，构建产物与签名更新链就绪**

---

## 一、核查概览

| 维度 | 结果 | 说明 |
|---|---|---|
| 后端 IPC 命令注册 | ✅ 约 100+ 命令 | `lib.rs` invoke_handler 完整注册，覆盖 20 个模块 |
| 五大核心功能链路 | ✅ 全部落地 | 多模式/全自动流水线/自愈闭环/物理防呆/签名更新 |
| 本轮新增（主脑协议） | ✅ 落地 | `brain_protocol_build` 闭环 + 前端日志接入 |
| 本轮新增（插件管理） | ✅ 落地 | 三命令 + Zip Slip 防护 + 前端 store 对接 |
| 前端对接 | ✅ 完整 | `invoke.ts` 封装 + 42 个 stores + 三模式组件 |
| 自动化验证 | ✅ 全绿 | `cargo check --lib` 零警告；`cargo test --lib` 307 通过 |
| 构建产物/发布链 | ✅ 就绪 | release exe（23MB）+ NSIS `.sig` + `latest.json` v6.0.0 |

---

## 二、后端 IPC 命令全景（落地清单）

### 2.1 模块体系（`src/` 顶层 20 个模块）

```
builder/     构建流水线（cpp17 / python / web_exe / apk / dep_fetch / yield_io / audit / apk_sign）
brain.rs     主脑协议（brain_protocol_build）+ AI 通道（chat_stream / 网关 / 模型统计）
orchestrator.rs  主脑协议契约（BRAIN_PROTOCOL_SYSTEM / 三动作 JSON）+ gpp_build 干净编译
commands/    IPC 命令层（19 个命令模块）
skills.rs    技能系统（内置技能 + Gitee 技能包安装）
updater_manifest.rs  Ed25519 签名更新清单生成/解析
publish.rs   Gitee 发布配置 + publish_release
bootstrap.rs 引导升级补丁链
web_sites.rs 多站点网页适配器（DOM 选择器）
memory.rs    环境记忆（remember_env / remember_pref / remember_fix）
```

### 2.2 命令注册（`lib.rs` invoke_handler，按域分组）

| 域 | 命令 |
|---|---|
| **项目** | pick_project_dir / create_auto_project / create_rae_project / validate_cpp_project / write_code / read_project_files / read_project_sources / analyze_project |
| **检查点回滚** | list_snapshots / rollback_snapshot / clear_snapshots |
| **代码历史** | save_code_history / list_code_history / get_code_history / restore_code_history |
| **最近项目** | get_recent_projects / record_project_open |
| **语法预检** | syntax_check |
| **技能系统** | get_skills / read_skill / pick_skill_package / install_skill_package / uninstall_skill / search_gitee_skills / install_skill_from_gitee |
| **工具链** | get_toolchain_status / install_toolchain / cancel_toolchain_install / uninstall_toolchain |
| **构建流水线** | start_build / prepare_project_src / cancel_build / get_build_output / run_exe_probe / run_test_cases / list_artifacts / run_artifact / delete_artifact / save_output_as / open_output_dir / apk_ready |
| **Android** | adb_check / adb_install |
| **GUI 探针** | capture_window_pixels |
| **应用/系统** | get_app_info / set_app_runtime_icon / clear_cache / get_storage_usage / append_history_log / open_log_dir / package_self / apply_bootstrap_update |
| **网页对话** | get_web_sites / mount_web_chat / set_web_chat_bounds / set_web_chat_visible / reload_web_chat / reinject_web_bridge / clear_web_input / send_web_prompt / send_web_brain_prompt / extract_web_dom / close_web_chat / exec_webview_script / inject_real_enter / inject_real_paste / save_adapter_override / pick_image / capture_screen / open_url / send_web_image / force_extract_web_code |
| **剪贴板** | read_clipboard_code |
| **AI 通道** | get_brain_config / save_brain_config / squash_errors / generate_via_api / chat_with_tools / dev_generate_code / route_prompt / route_intent / select_project_files / review_code / heal_selector / pick_brain_pack / generate_test_cases / test_brain_connection / fetch_gateway_models / get_model_stats / get_model_rank / record_model_stat / reset_model_stats |
| **网络抓取** | fetch_url_text / fetch_via_scrapling / scrapling_health / get_web_chat_url |
| **EXE 分析** | analyze_exe |
| **补丁** | apply_search_replace |
| **主脑调度** | orchestrator_step / orchestrator_start / orchestrator_cancel |
| **插件管理** | get_plugins / install_plugin_zip / toggle_plugin |
| **发布** | get_publish_config / save_publish_config / publish_release |
| **引导升级** | get_bootstrap_config / save_bootstrap_config / bootstrap_apply_patches / bootstrap_rollback / bootstrap_read_files / bootstrap_ask_ai |
| **环境** | install_missing_env / pick_model_file |
| **记忆** | memory_load / memory_remember_env / memory_remember_pref / memory_remember_fix / memory_capture_env |
| **Qt/外部环境** | get_qt_env / save_qt_env / get_ext_envs / save_ext_env |

---

## 三、五大核心功能链路逐项核查

### 3.1 多模式工作台 ✅ 落地
- **儿童模式**：`components/kid/KidHome.vue`（极简漂亮 UI，独立 store `stores/kidmode.ts`）
- **专业模式**：`components/workbench/`（网页 AI 白嫖工作台）+ `components/chat/`
- **开发者模式**：`components/dev/DevTerminal.vue`（API 极速直连终端，store `stores/devmode.ts`）
- **模式切换**：`components/common/ModeSwitch.vue`；`App.vue`/`MainLayout.vue` 按模式分发
- 单路由 SPA 设计（`/` 工作台 + `/settings` 设置），三模式在 MainLayout 内切换，合理

### 3.2 全自动流水线 ✅ 落地
- **自动建目录**：`create_auto_project` / `create_rae_project`（project.rs）
- **语法预检门禁**：`commands/syntax_check.rs` 独立命令 + `builder/cpp17.rs` 的 `stage("validating","校验项目目录")` + 参数白名单校验（非法库名/路径绝不进 `-l`）
- **本地 g++ 编译**：`builder/cpp17.rs` 干净参数（`-std=c++17 -O2 -static ... -finput-charset=UTF-8 -fexec-charset=UTF-8`，仅白名单 `-l`）
- **运行探针测试**：`run_exe_probe`（build.rs:741）+ `run_test_cases`（build.rs:146）
- **构建产物管理**：`list_artifacts` / `run_artifact` / `delete_artifact` / `save_output_as`

### 3.3 智能自愈闭环 ✅ 落地
- **检查点一键回滚**：`list_snapshots` / `rollback_snapshot`（project.rs:1049/1078）——按轮次快照，回滚恢复前一轮内容
- **编译报错自动回传 AI 重写**：`squash_errors`（压缩报错）+ `orchestrator` 主脑循环把清洗 stderr 作为新 User Prompt 回传，`apply_patch` 自动修文件后重编译
- **代码历史**：`save_code_history` / `restore_code_history` 支持多版本回溯

### 3.4 物理级防呆 ✅ 落地
- **中文乱码根治**：`builder/cpp17.rs:737-748` 按编码自动注入 `-finput-charset=UTF-8` + `-fexec-charset=UTF-8/GBK`；`project.rs:1640` 配套 `chcp 65001` 控制台切 UTF-8 闭环
- **防秒退黑框**：`build.rs:874` 秒退瞒报判定（程序 <0.5s 结束、退出码 0、无 stdout = 异常秒退判失败）；`cpp17.rs:193` 明确不再自动创建占位 `main()`（避免空目录编译出"秒退假程序"报成功）
- **参数白名单**：`cpp17.rs:698` 非法库名（含路径/许可证文件名）绝不进 `-l`，防 `-lbz2` 类污染

### 3.5 密码学签名自动更新 ✅ 落地
- **Ed25519 签名**：`updater_manifest.rs` 读取 `.sig`（`read_signature`），生成 `latest.json` 的 `platforms.windows-x86_64.signature`
- **发布链**：`publish.rs`（get/save_publish_config + publish_release）+ `bootstrap.rs`（引导升级补丁链）
- **运行时更新**：`tauri_plugin_updater` 已挂载（lib.rs:51）
- **产物**：`latest.json` v6.0.0 含完整 signature + gitee 下载 URL；NSIS `.sig` 文件已生成

---

## 四、本轮新增功能核查

### 4.1 主脑协议（主脑自驱动闭环）✅ 落地
- **契约**：`orchestrator.rs` 的 `BRAIN_PROTOCOL_SYSTEM`——只允许输出 `write_file` / `apply_patch` / `finish` 三动作 JSON，禁 ```json Markdown/解释/多对象
- **解析**：`brain.rs:1637` 清洗中文引号/尾部逗号后解析最外层 JSON；失败抛 `AI_PROTOCOL_ERROR`（绝不崩溃）；流中断自动重试 ≤2 次
- **闭环**：`brain_protocol_build`（brain.rs:1588）复用 `chat_stream` 逐轮调用 → `write_file` 写盘 → `gpp_build` 干净编译 → 失败则 `apply_patch` 修补重编
- **后台驱动**：`commands/orchestrator.rs` `orchestrator_start` spawn 后台任务，每步 `emit_log` 发 `orchestrator://log`，结束发 `orchestrator://done`
- **前端接入**：`stores/taskStore.ts:110` `action === 'log'` 分支原样展示 `[主脑动作] 写入 src/main.cpp -> [编译] 成功`
- **实测**：真实 `{"action":"write_file","path":"src/main.cpp","content":"#include <iostream>..."}` → 落盘 → 内置工具链编译出 `out/main.exe`（2.5MB）→ 运行输出「主脑协议成功」

### 4.2 插件管理 IPC ✅ 落地（安全红线达成）
- **命令**：`commands/plugins.rs` 三命令 `get_plugins` / `install_plugin_zip` / `toggle_plugin`（337/343/349 行）
- **`get_plugins`**：扫描 `%APPDATA%/WebToExe/plugins/`，读 `plugin.json` 解析 `id/name/version/type/enabled`，跳过隐藏/坏目录，按 id 排序
- **`install_plugin_zip`（安全核心）**：
  - **Zip Slip 防护**：`Component::ParentDir|RootDir|Prefix(_)` 一律拒绝 → `PLUGIN_UNSAFE`
  - **符号链接防护**：`unix_mode() & 0o170000 == 0o120000` 拒绝
  - **staging 中转**：`.staging-{uuid}` 解压校验通过才移入 `base/<id>/`，任一环节失败自动清理
  - **缺 plugin.json** → 清理报错；同名覆盖 = 升级
- **`toggle_plugin`**：读为 `serde_json::Value` 改 `enabled` 写回，保留全部原字段
- **前端对接**：`api/invoke.ts:620-625` 封装 `getPlugins/installPluginZip/togglePlugin`；`stores/pluginStore.ts` 分类 providers/toolchains/skills/linters
- **权威契约**：`docs/plugin-contract.md`

---

## 五、前端对接核查

| 层 | 证据 | 结论 |
|---|---|---|
| API 封装 | `api/invoke.ts`（1068 行）+ `api/events.ts`（273 行）+ `api/govern.ts` | ✅ 完整 |
| 状态管理 | 42 个 stores（agent/agentloop/build/chat/devmode/kidmode/orchestrator/pluginStore/taskStore 等） | ✅ 覆盖各域 |
| 三模式组件 | `kid/KidHome`、`dev/DevTerminal`、`workbench/`、`chat/`、`common/ModeSwitch` | ✅ |
| 插件面板 | `components/PluginManager.vue` | ✅ |
| 主脑日志 | `taskStore.ts` orchestrator://log 双分支（JSON 动作 + 详情行） | ✅ |

---

## 六、构建产物与发布链

| 产物 | 路径/值 | 状态 |
|---|---|---|
| Release 主程序 | `app/src-tauri/target/release/web-to-exe.exe`（23MB，2026-11-11 01:26 构建） | ✅ |
| NSIS 安装包签名 | `target/release/bundle/nsis/WebToExe_6.0.0_x64-setup.exe.sig` | ✅ |
| 更新清单 | `latest.json`：`version 6.0.0`，`pub_date 2026-11-11T12:00:00Z`，Ed25519 signature + gitee URL | ✅ |
| 工具链 | 内置 `mingw64-13.2.0`（`Manifest::builtin()`），可安装/卸载 | ✅ |

---

## 七、自动化验证

```
$ cargo check --lib
    Checking web-to-exe v6.0.0
    Finished `dev` profile [unoptimized + debuginfo] target(s) in 6.17s   # 零警告零错误

$ cargo test --lib
    running 311 tests
    test result: ok. 307 passed; 0 failed; 4 ignored; 0 measured   # 全绿
```

关键测试通过项：
- `orchestrator::tests::brain_build_real_case_compiles_exe` —— 主脑真实案例端到端编译出 exe
- `commands::plugins::*`（8 项）—— 含 Zip Slip 拒绝 `../` 恶意 zip、缺 plugin.json 清理、toggle 保留字段、id 白名单
- `commands::project::*`（snapshot 回滚、多文件写盘并编译、multi_file_reply_writes_all_files_and_compiles）
- `updater_manifest::tests::latest_json_is_valid_updater_manifest` —— v6.0.0 更新清单有效
- `skills::tests::*`（Gitee 嵌套前缀、路径穿越拒绝、role 字段向后兼容）
- `security::tests::*`（include_dirs 覆盖头文件子目录、collect_sources 递归/跳过 build 目录）

---

## 八、发现的问题与风险

| 严重度 | 问题 | 说明 | 建议 |
|---|---|---|---|
| 🟡 观察 | 语法预检无独立 `-fsyntax-only` 试编译 | 落地形式为 validating 阶段 + 参数白名单 + `syntax_check` 独立命令；预检语义由命令层承担 | 如需更硬门禁可在 `start_build` 前加一次 `-fsyntax-only` 干跑 |
| 🟡 观察 | 单路由 SPA | 三模式在 MainLayout 内切换而非独立路由，`views/` 仅 SettingsView | 符合预期，无需改动 |
| 🔵 提示 | 本轮未跑 `npx tauri build` 打包全链路 | `cargo test`/`check` 已全绿，release exe 为先前构建 | 发布前跑一次 `npm run build + tauri build` 复核 |

> 未发现阻断级/安全级缺陷。Zip Slip、符号链接、路径穿越、参数注入白名单均已在代码层封堵。

---

## 九、结论

**WebToExe v6.0.0 功能全部落地，无空壳实现。** 后端约 100+ 个 IPC 命令完整注册；五大核心功能链路（多模式工作台、全自动流水线、智能自愈闭环、物理级防呆、Ed25519 签名自动更新）均有实质实现与证据；本轮新增的主脑协议自驱动闭环与插件管理 IPC（含 Zip Slip 安全红线）均已落地并接通前端。`cargo check --lib` 零警告零错误，`cargo test --lib` 307 通过/0 失败。构建产物（release exe + NSIS .sig）与 `latest.json` v6.0.0 签名更新链就绪。**项目处于可发布状态。**
