# 01 · 整体架构

## 1. 产品定位

WebToExeLhm 是一个「网页 / API 大模型 → 本地可执行程序」的工业级流水线工作台：

1. 用户用自然语言描述需求；
2. 平台通过网页 RPA 或 API 通道拿到源码；
3. 源码落盘到项目 `src/`；
4. 调用本地工具链编译为 Windows `.exe` 或安卓 `.apk`；
5. 编译失败自动把报错回传模型修复；
6. 通过探针 / 测试用例验证产物；
7. 产物进入产物中心，可运行、另存、发布更新。

## 2. 分层架构

```
┌──────────────────────────── 表现层（Vue 3） ────────────────────────────┐
│ MainLayout / DevTerminal / CodePreview / RightPanel / ExtensionHub ...   │
│ 组件只消费 store，不直接发 IPC                                           │
└───────────────────────────────┬─────────────────────────────────────────┘
                                │ Pinia actions
┌───────────────────────────────▼─────────────────────────────────────────┐
│ 编排层（stores）                                                         │
│ orchestrator（总控）· agent（RPA 执行器）· devmode（API 终端）           │
│ toolLoop / toolRegistry（模型工具闭环）· requirement（意图）             │
│ build / preview / project / skills / webchat / memory ...               │
└───────────────────────────────┬─────────────────────────────────────────┘
                                │ api/invoke.ts（Tauri IPC）
┌───────────────────────────────▼─────────────────────────────────────────┐
│ 应用服务层（Rust commands/*）                                            │
│ project · build · brain · plugins · gateway · toolchain · env ...       │
└───────────────────────────────┬─────────────────────────────────────────┘
                                │ 内部调用
┌───────────────────────────────▼─────────────────────────────────────────┐
│ 领域层（Rust 模块）                                                      │
│ builder/（4 条构建流水线）· gateway/（内嵌模型网关）                    │
│ plugin_runtime · skills · memory · security · orchestrator · brain      │
└───────────────────────────────┬─────────────────────────────────────────┘
                                │ 子进程 / 文件系统 / 网络
┌───────────────────────────────▼─────────────────────────────────────────┐
│ 外部资源：g++ / windres / Python / PyInstaller / WebView2 / 本地网关     │
└─────────────────────────────────────────────────────────────────────────┘
```

## 3. 三种工作模式

| 模式 | 入口 | 生成通道 | 特点 |
|---|---|---|---|
| 儿童模式 `kid` | `KidHome.vue` | 网页 / API | 极简 UI、可爱话术、自动锁定图形技能 |
| 专业模式 `pro` | `MainLayout.vue` + 内嵌网页 | 网页 AI（RPA 桥接） | 免 Key，登录网页账号即可 |
| 开发者模式 `dev` | `DevTerminal.vue` | OpenAI 兼容网关 | 终端直连、工具闭环、可源码自举 |

模式开关由 `stores/devmode.ts`、`stores/kidmode.ts`、`stores/startMode.ts` 共同决定；模式互斥逻辑在布局层收敛。

## 4. 核心数据流

### 4.1 开发者模式（API + 工具闭环）

```
DevTerminal.send()
 → orchestrator.dispatch(text)
   ├─ isChatOnlyIntent(text)  → devmode.chatOnly()       // 纯文本只对话，不碰工具链
   ├─ isAnalyzeIntent(text)   → devmode.generate()       // 分析类，纯文本回复
   └─ 其余执行意图            → devmode.generateWithTools()
        → requirement.analyze()  （语言 / 依赖 / 能力探测）
        → project.ensureAuto()   （自动建目录）
        → api.prepareProjectSrc()
        → runModelToolLoop({ expectBuild: true })
             ├─ write_file / apply_patch → 落盘 src/
             ├─ compile → toolRegistry 前置校验 → api.startBuild()
             ├─ 编译失败 → 结构化回灌 → 模型修复
             └─ finish → 收尾
        → 会话内确有落盘？是 → build.start() 可见构建；否 → 跳过编译
        → preview.set() / usage.recordCall()
```

### 4.2 专业模式（网页 RPA）

```
agent.routeAndSend()
 → webchat.sendPrompt()（桥接脚本填 Prompt）
 → 网页 AI 输出 → web-ai-code 事件
 → ingest.apply() → api.writeCode()
 → syntaxCheck 门禁 → build.start()
 → build://done → 探针 / 测试 → 失败回传网页修复（≤5 轮）
```

### 4.3 构建事件流

```
前端 build.start()
 → Rust start_build（类型硬断言：磁盘源码是唯一真相）
 → spawn 构建任务
 → build://progress（阶段）
 → build://log（100ms 或 20 行批量合并）
 → build://done（ok / code / error / auditDir）
 → 前端按 buildId 精准投递到对应 Tab
```

## 5. 目录结构（核心部分）

```
WebToExe 工业级多智能体工作台/
├── app/                             前端 + Tauri 工程
│   ├── src/
│   │   ├── App.vue                  根组件（初始化 store、主题、事件）
│   │   ├── main.ts / router.ts      应用入口 / 两条路由
│   │   ├── api/
│   │   │   ├── invoke.ts            IPC 命令封装（200 个注册命令）
│   │   │   └── events.ts            事件通道封装
│   │   ├── stores/                  Pinia 状态层（约 50 个 store）
│   │   ├── components/              组件（layout / dev / code / kid / workbench ...）
│   │   │   ├── common/FilePreviewHost.vue  全屏 Lightbox / 只读预览面板（v8.2）
│   │   │   ├── SystemMatrix.vue     数据大屏（设置页入口，v-model:visible）
│   │   │   └── GatewaySourcesPanel.vue     极客保险箱 · 我的模型源（v8.1）
│   │   └── views/SettingsView.vue   全局设置页（版本号读运行时 IPC）
│   ├── src-tauri/
│   │   ├── src/
│   │   │   ├── lib.rs               模块声明 + 命令注册（200 条）+ 启动链路
│   │   │   ├── commands/            IPC 命令层（project / build / brain / plugins /
│   │   │   │                        gateway / toolchain / env / fs / os_tools /
│   │   │   │                        computer_use / orchestrator ...）
│   │   │   ├── builder/             构建流水线
│   │   │   ├── gateway/             内嵌 OpenAI 兼容网关（统一算力池）
│   │   │   ├── security/            路径沙箱 + 键鼠审批
│   │   │   ├── toolchain/           工具链安装 / 清单
│   │   │   ├── brain.rs             模型通道 / 意图 / 报错清洗
│   │   │   ├── orchestrator.rs      主脑动作协议 / 编译
│   │   │   ├── plugin_runtime.rs    插件 JSON-RPC 运行时
│   │   │   ├── skills.rs            技能库
│   │   │   ├── memory.rs            三本长期记忆库
│   │   │   └── ...
│   │   ├── resources/               adapters.json / toolchain-manifest.json
│   │   ├── plugins/                 内置插件契约示例
│   │   ├── capabilities/            Tauri 权限
│   │   ├── tauri.conf.json          窗口 / 打包 / updater 配置
│   │   └── Cargo.toml
│   ├── tests/                       vitest（66 个 spec，731 项）
│   └── scripts/                     构建 / 宣传 / E2E 脚本
├── docs/                            设计文档、报告、本 Wiki
├── scripts/                         仓库级脚本
├── updater/latest.json              更新清单
└── .github/workflows/               CI / Release
```

## 6. 架构原则

1. **唯一入口**：所有需求先进 `orchestrator.dispatch()`，由总控分类、派发、仲裁。
2. **磁盘是唯一真相**：构建类型按 `src/` 实际源码判定，技能状态只作提示。
3. **重操作分级**：`compile` 必须先有 `write_file / apply_patch` 成功落盘。
4. **结构化错误**：前端只按错误码分支，不匹配文案；错误码见 [03 后端设计](03-backend.md#7-错误体系)。
5. **安全默认关闭**：源码自举、键鼠控制、危险开关默认关闭，必须显式授权。
6. **失败可降级**：RPA → API → 本地正则；主通道 → 备用通道；私有节点 → 内置免费池；APK → Web exe。
7. **双 UI 同源（v8.1/v8.2）**：极客保险箱与统一算力调度台数据打通但职责分离——保险箱管配置与 DPAPI Key，调度台只读节点身份与健康元数据，绝不输出明文 Key。
8. **操作对象与项目边界（v8.2）**：开发者模式「+」选择的目录 / 文件仅作本次请求的操作对象，不改 `project.root`、不建骨架；新建项目只走「新建项目」入口。
