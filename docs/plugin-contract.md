# 插件契约 · Plugin Contract

> **版本**：0.1.0（契约草案，**不包含任何实现**）
> **适用范围**：WebToExeLhm「万物皆可插件」架构重构 —— 定义主程序与插件之间的一切边界。
> **性质**：本文件是唯一权威契约。任何插件目录、`plugin.json`、IPC 命令/事件、插件内部通信协议均以本文为准；与本文件冲突的实现一律视为违约。
>
> 本文只定义**标准与类型**，**不写任何实现代码**。所有接口用 TypeScript `interface` 与 Rust `struct` 语法表达，供后端（Rust/Tauri）与前端（Vue/TS）及插件作者（Node.js 等）共同遵守。

---

## 0. 术语

| 术语 | 含义 |
| --- | --- |
| **宿主 / Host** | WebToExeLhm 主程序（Rust 后端 + Vue 前端），负责安装、发现、调度插件 |
| **插件 / Plugin** | 遵循本契约、可被宿主加载的独立能力单元（Node.js 进程 / 独立可执行 / 纯配置包） |
| **插件目录** | `%APPDATA%/WebToExeLhm/plugins/[plugin_id]/`，插件唯一安装位置 |
| **入口 / entry** | `plugin.json` 声明的可执行入口文件，插件被宿主拉起的启动点 |
| **JSON-RPC** | 插件与宿主进程间基于 stdin/stdout 的请求-响应与流式通信协议 |

---

## 1. 插件目录规范

### 1.1 根目录

所有插件**唯一合法安装位置**：

```
%APPDATA%/WebToExeLhm/plugins/<plugin_id>/
```

- `plugin_id`：**稳定、小写、`[a-z0-9_\-]`**，全局唯一，不得含空格 / 中文 / 大写。
- 宿主启动时递归扫描 `plugins/` 下一级目录，读取每个 `<plugin_id>/plugin.json`；解析失败或缺失则跳过该目录（**不影响宿主启动**），并发出 `plugin://status_changed`（`status="load_failed"`）。
- 与既有体系并列：`%APPDATA%/WebToExeLhm/skills/`（技能 Prompt）、`%APPDATA%/WebToExeLhm/toolchain/`（工具链）。插件目录**独立**，不得混入 skills / toolchain。

### 1.2 目录最小结构

```
%APPDATA%/WebToExeLhm/plugins/<plugin_id>/
├── plugin.json          # 必须：契约元数据（见 §2）
├── <entry>              # 必须：入口文件，路径由 plugin.json.entry 指定
├── assets/              # 可选：静态资源（图标、模板、示例）
├── README.md            # 可选：说明文档
└── .contract.json       # 可选：安装时由宿主写入的安装回执（见 §1.4）
```

**强制规则**：

1. `plugin.json` 与 `<entry>` **缺一不可**；缺失任意一项即视为非法插件，宿主拒绝加载。
2. `entry` 必须是**相对路径**（相对插件目录根），且解析后必须落在插件目录内 —— 禁止 `../`、绝对路径、`C:\` 穿越。
3. 插件目录只读于宿主写入流程之外的运行期；插件自身可写其目录内的 `data/` 子目录（若声明了 `permissions.data.write`）。

### 1.3 与既有目录模式的对应

| 既有体系 | 目录 | 清单来源 | 元数据载体 |
| --- | --- | --- | --- |
| 技能 Skill | `skills/<id>/` | 扫描 `.md` / `manifest.json` | `manifest.json` |
| 工具链 Toolchain | `toolchain/<id>/` | 扫描目录 | 目录约定 |
| **插件 Plugin（本次）** | **`plugins/<id>/`** | **扫描 `plugin.json`** | **`plugin.json`** |

### 1.4 安装回执 `.contract.json`（宿主写入）

ZIP 插件安装成功后，宿主在插件目录根部覆盖写入安装回执，用于审计与来源判定：

```json
{
  "contractVersion": "0.1.0",
  "installedAt": 1730000000000,
  "sourceArchiveSha256": "64位十六进制摘要",
  "signatureStatus": "builtin | verified | local | unsigned",
  "source": "可选的宿主来源标识"
}
```

- `installedAt`：毫秒 Unix 时间戳；内置插件回执额外携带 `builtin: true`。
- `sourceArchiveSha256`：安装源 ZIP 的 SHA-256，仅用于完整性校验与审计，**不能证明发布者身份**。
- `signatureStatus`：`builtin`（宿主内置）、`verified`（发布公钥验签通过）、`local`（宿主本地生成流程）、`unsigned`（未签名）；缺失或未知值按 `unsigned` 处理。
- 包内自带的 `.contract.json` 不可信，宿主安装时必须覆盖信任字段；`get_plugins` 只从该回执读取状态，忽略 `plugin.json` 中伪造的同名字段。
- 插件作者与插件本身不得依赖此回执做业务判断；`manifest.author` 仅用于展示，不参与信任判定。

### 1.5 发布签名与安装来源

- **远程市场**：清单条目必须提供 `signature`，宿主用内嵌发布公钥对**整个 ZIP 字节**执行 minisign 验签；缺签名返回 `PLUGIN_SIGNATURE_REQUIRED`，验签失败返回 `PLUGIN_SIGNATURE_INVALID`，不得退化为未签名安装。
- **本地 ZIP**：依次查找旁置 `.minisig` / `.sig`。存在签名时必须验真；无签名可经用户风险确认流程安装，但回执固定写为 `unsigned`。
- **普通下载 URL**：尝试同源 `<url>.minisig`（去掉原 URL 的 query/fragment）；存在签名时必须验真，无签名按 `unsigned` 安装。
- SHA256 与 minisign 职责分离：前者回答“字节是否符合预期”，后者回答“是否由持有发布私钥的一方签名”。

---

## 2. `plugin.json` —— 插件元数据契约

### 2.1 TypeScript Interface

```ts
/** 插件类型：决定宿主如何调度与暴露该插件
 *  "api"（V8.0 Agent Reach）：直连外部 API/MCP 服务，主脑可经 callApi 触达 */
export type PluginType = "provider" | "toolchain" | "skill" | "linter" | "verify" | "api";

/** 权限声明：严格白名单，未声明即默认拒绝；未知字段使清单解析失败 */
export interface PluginPermissions {
  /** 允许访问网络（HTTP/WebSocket 出站） */
  network?: boolean;
  /** 允许读写插件目录内 data/ 子目录 */
  data?: { read?: boolean; write?: boolean };
  /** 允许读写任意路径（高危，默认拒绝，需用户确认） */
  fs?: { read?: boolean; write?: boolean };
  /** 允许拉起子进程（高危，默认拒绝） */
  spawn?: boolean;
  /** 允许向宿主发出事件（默认允许 status/log） */
  events?: string[];
  /** 监听声明：仅允许回环地址、非 0 且 >=1024 的端口或正序闭区间 */
  listen?: { host?: string; port?: number | [number, number] };
}

/** 插件元数据 —— plugin.json 的唯一权威结构 */
export interface PluginManifest {
  /** 稳定唯一 id：小写 [a-z0-9_-]，等于插件目录名 */
  id: string;
  /** 展示名称（≤ 64 字符） */
  name: string;
  /** 语义化版本：遵循 semver（x.y.z，可带预发布） */
  version: string;
  /** 插件类型，决定宿主挂载点 */
  type: PluginType;
  /** 入口文件：相对插件目录根，必须存在 */
  entry: string;
  /** 入口运行时：node | deno | bun | exe | none（纯配置包用 none）| builtin（宿主内置，由宿主分支执行） */
  runtime: "node" | "deno" | "bun" | "exe" | "none" | "builtin";
  /** 权限声明（白名单式，缺省=最小权限） */
  permissions?: PluginPermissions;
  /** 可选：插件作者 */
  author?: string;
  /** 可选：描述 */
  description?: string;
  /** 可选：宿主版本下限（semver），低于则拒载 */
  hostMinVersion?: string;
  /** 可选：声明支持的 JSON-RPC 方法（用于宿主预检） */
  methods?: string[];
  /** 可选：图标（相对 assets/） */
  icon?: string;
  /** 可选：交互类型（V6.5 GUI 插件）。"cli"（默认）：命令行/stdout 交互；"gui"：图形界面，
   *  无 stdout，主脑需用 open_app + 截图 + 键鼠模拟操作，经 get_system_prompt 告知调用方式 */
  interactionType?: "cli" | "gui";
  /** 可选：GUI/EXE 插件启动参数模板（如 `--input {input} --output {output}`），
   *  主脑调用 runExe 时用 params.vars 替换 {占位符}（参数注入） */
  exeArgsTemplate?: string;
  /** 可选：GUI 插件产物联动检查清单（预期输出文件路径，相对插件目录或绝对路径），
   *  调用完 GUI 后主脑用 checkOutput / list_dir 核验是否生成（产物联动） */
  outputFiles?: string[];
}
```

### 2.2 Rust Struct（serde 镜像）

```rust
/// 插件类型
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum PluginType {
    Provider,   // 模型/能力提供方
    Toolchain,  // 工具链提供方
    Skill,      // 技能（Prompt/角色）
    Linter,     // 代码检查/格式化
    Verify,     // 构建后验证（由宿主构建成功钩子调用，见 §2.5）
    Api,        // 直连外部 API/MCP 服务（V8.0 Agent Reach，见 §2.6）
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FilePermissions {
    #[serde(default)]
    pub read: bool,
    #[serde(default)]
    pub write: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(untagged)]
pub enum ListenPort {
    Single(u16),
    Range(u16, u16),
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ListenSpec {
    pub host: Option<String>,
    pub port: Option<ListenPort>,
}

/// 权限声明（严格白名单，未知字段拒绝解析）
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PluginPermissions {
    #[serde(default)]
    pub network: bool,
    #[serde(default)]
    pub data: FilePermissions,
    #[serde(default)]
    pub fs: FilePermissions,
    #[serde(default)]
    pub spawn: bool,
    #[serde(default)]
    pub events: Vec<String>,
    #[serde(default)]
    pub listen: Option<ListenSpec>,
}

/// 入口运行时
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum PluginRuntime {
    Node,
    Deno,
    Bun,
    Exe,
    None,    // 纯配置包（如 skill 类只读能力）
    Builtin, // 宿主内置分支执行，不拉起子进程
}

/// plugin.json 的权威结构
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginManifest {
    pub id: String,
    pub name: String,
    pub version: String,
    #[serde(rename = "type")]
    pub plugin_type: PluginType,
    pub entry: String,
    pub runtime: PluginRuntime,
    #[serde(default)]
    pub permissions: PluginPermissions,
    #[serde(default)]
    pub author: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub host_min_version: String,
    #[serde(default)]
    pub methods: Vec<String>,
    #[serde(default)]
    pub icon: String,
}
```

### 2.3 校验规则（宿主加载时强校验）

| 字段 | 规则 | 违规处理 |
| --- | --- | --- |
| `id` | 必须 == 目录名；`^[a-z0-9_\-]+$` | `PLUGIN_MANIFEST_INVALID`，拒载 |
| `name` | 非空，≤64 字符 | 同上 |
| `version` | 合法 semver | 同上 |
| `type` | 必须 ∈ 六类型（provider/toolchain/skill/linter/verify/api） | 同上 |
| `entry` | 非空、相对路径、解析后落在插件目录内、文件存在 | 同上 |
| `runtime` | `node/deno/bun/exe/none/builtin` | 同上 |
| `methods` | 调用前必须包含目标方法；未声明即拒绝，不拉进程 | `PLUGIN_PERMISSION_DENIED` |
| `permissions` | 严格白名单；`listen.host` 仅允许 `127.0.0.1` / `localhost` / `::1`，端口 >=1024，范围必须正序 | 非法声明→`PLUGIN_PERMISSION_DENIED`，拒装/拒调 |
| 重复 id | 目录重名 | 宿主保留先装，后者 `install_plugin_zip` 返回 `PLUGIN_ID_CONFLICT` |

### 2.4 `plugin.json` 参考样例（**仅示意，非实现**）

```json
{
  "id": "my-ai-provider",
  "name": "My AI Provider",
  "version": "1.2.0",
  "type": "provider",
  "entry": "index.mjs",
  "runtime": "node",
  "permissions": {
    "network": true,
    "data": { "read": true, "write": true },
    "events": ["plugin://status_changed", "provider://done"]
  },
  "author": "community",
  "description": "A free-model AI provider plugin",
  "hostMinVersion": "5.1.0",
  "methods": ["chatStream", "listModels"],
  "icon": "assets/icon.png"
}
```

**`type="api"`（Agent Reach，V8.0）参考样例**：

```json
{
  "id": "local-api-1719000000000",
  "name": "天气服务",
  "version": "1.0.0",
  "type": "api",
  "entry": "index.mjs",
  "runtime": "node",
  "description": "API 插件：https://api.xxx.com/v1",
  "hostMinVersion": "8.0.0",
  "methods": ["get_system_prompt", "callApi"],
  "apiKind": "rest",
  "endpoint": "https://api.xxx.com/v1",
  "credentialRef": "secrets/local-api-1719000000000.bin",
  "credentialKind": "dpapi"
}
```

> **密钥保密**：`credentialRef` 指向宿主 DPAPI 加密保险箱内的密文文件（`%APPDATA%/WebToExeLhm/secrets/<id>.bin`），
> `credentialKind: "dpapi"` 声明加密方式。**plugin.json 与任何日志绝不出现明文 Key**；
> Key 仅在插件进程 spawn 时解密注入环境变量 `WTE_PLUGIN_SECRET`（进程内存态），适配器从该变量读取。

### 2.5 `verify` 类型插件的挂载语义（构建后验证钩子）

`type="verify"` 的插件由宿主**构建成功后的验证阶段钩子**调度（前端 `agent.ts` 的 `runVerifyHooks`，经 `call_plugin_method` 调用）。宿主**不写死任何验证逻辑**，具体判定完全由插件实现。

**调用协议**：

| 项 | 约定 |
| --- | --- |
| 方法名 | `verify`（插件须在 `methods` 中声明） |
| 参数 | `{ artifactPath: string, buildType: string }` —— 产物绝对路径 + 构建流水线类型（cpp17/python/web_exe/html_apk） |
|  | **`artifactPath` 形态**：宿主保证为**绝对路径**且**已存在**；是**文件还是目录由 `buildType` 决定**（web_exe → 安装包 `.exe` 文件；html_apk → `.apk` 文件；cpp17/python → 构建输出目录；插件应据此选择打开/遍历方式，不得假设）。 |
| 成功 | `CallPluginResult.ok === true` 且 `result.ok !== false` |
| 失败 | `ok === false`，或 `result.ok === false`；错误文案取 `error.message` / `result.error` / `result.message` |

**调度语义**：

- 构建成功（`build://done` 且 `ok=true`）后、进入运行探针/免探针分支**之前**，宿主先执行全部**已启用**的 verify 插件（串行，按插件中心顺序）。
- 无启用的 verify 插件 → 钩子直通，不改变原流程。
- 全部通过 → 继续原流程（APK 免探针 / 桌面探针测试 → 成功结束）。
- 任一失败 → 宿主把该插件返回的错误文本**喂回下一轮 AI 修复 Prompt**（复用既有编译失败修复链路，`compileFailCount` 计数并触发工具循环/专家救场/熔断）。
- **重试上限 `maxVerifyRetries = 2`**：连续 verify 失败喂回修复后，累计失败轮次 ≥ 2 次时宿主**直接终止**构建（`stop("failed", "产物验证多次未通过…")`），不再喂回修复烧 token；仅当验证**全部通过**时清零。
- **调用超时**：单插件 `2s`（`VERIFY_PLUGIN_TIMEOUT_MS`）+ 全部 verify 插件整体 `8s`（`VERIFY_TOTAL_BUDGET_MS`），对齐 toolchain RPC 超时语义；整体预算耗尽时即便插件仍在运行也直接短路判定失败。
- **插件异常语义**：插件抛异常 / 调用超时 / 返回非对象，按「**验证未通过**」处理并**喂回修复**，但错误文案标注「**插件异常**」，与「产物不合格」区分，避免把插件自身故障误判为产物问题而带偏修复方向。

> 典型用途：产物冒烟（拉起可执行检查窗口存活）、静态断言（产物体积/依赖注入/签名校验）、逻辑探针。插件不得修改产物，仅读取与判定。

### 2.6 `api` 类型插件的挂载语义（Agent Reach，V8.0）

`type="api"` 是**最后一种插件形态**：让主脑不仅能操作电脑，还能**直连外部 API / MCP 服务**（刘总「Agent Reach」概念）。平台自动生成 `plugin.json` + `index.mjs` 适配器，无需用户手写任何代码。

**调用协议**（JSON-RPC 2.0 over stdio，NDJSON 单行帧，同 §4）：

| 项 | 约定 |
| --- | --- |
| 方法名 | `get_system_prompt`（主脑感知本服务） + `callApi`（真正触达） |
| `apiKind: "rest"` | `callApi({ method?, path?, body?, headers? })` → 用 Node 22 全局 `fetch` 请求 `endpoint`；响应 `{ ok, status, ms, json, text }`；Key 注入 `Authorization: Bearer <KEY>` |
| `apiKind: "mcp"` | `callApi({ command? })` → `child_process.spawn` 启动 MCP 服务命令；`DANGEROUS` 危险命令黑名单（rm/del/format/shutdown/cmd/powershell/… 40+ 项）**运行时拦截**；`5s` 超时强杀；响应 `{ stdout, stderr, code }` |
| 密钥 | `credentialRef` 指向 DPAPI 保险箱；`spawn` 时解密注入 `WTE_PLUGIN_SECRET`（进程内存态），**不落盘、不进日志、适配器绝不打印** |

**安全要点**：
- `rest` 的 `endpoint` 必须 `http(s)://` + 主机名含 `.`（后端 `validate_api_endpoint` 强校验）。
- `mcp` 的启动命令自由输入，但危险命令由适配器 `DANGEROUS` 黑名单拦截（与 EXE 插件同一套）。
- API Key 经 Windows DPAPI（`CryptProtectData`，绑定本机 + 本用户）加密落盘到 `secrets/<id>.bin`；`plugin.json` 只写 `credentialRef` + `credentialKind: "dpapi"` 引用，**绝不明文**。
- 非 Windows 退化：明文前加 `plain:` 前缀（仅开发机可测，正式发布仅 Windows 用 DPAPI）。

**调用方式**：主脑与其它 node 插件同一通道 —— 前端 `call_plugin_method({ pluginId, method: "callApi", params })`；插件进程由宿主 spawn，带 `WTE_PLUGIN_SECRET` 环境变量。

### 2.7 宿主权限执行点与真实沙箱边界

宿主在拉起进程前解析严格白名单并校验 `listen`；目标方法必须出现在 `methods` 中。以下能力门返回 `PLUGIN_PERMISSION_DENIED`：

- `runExe` / `runExeAsync` / `pollExe` / `killExe` / `openTool`、MCP 与连接器的 `callApi`，以及 `runtime="exe"`：必须声明 `permissions.spawn`。
- 非 MCP 的 API `callApi`：必须声明 `permissions.network`；连接器还需要 `spawn`，因为其适配器会调用本机工具。
- 子进程环境先清空，再恢复系统运行必需项和宿主显式注入项；网关 token、API secret、Git 凭据等只在对应权限满足后注入，避免继承宿主秘密。

运行时原生限制：

| runtime | 已接入的限制 | 明确边界 |
| --- | --- | --- |
| Node | 通过实际 `node --help` 探测 `--permission` / `--experimental-permission`；默认只读入口，`data.read` 开放插件目录，`data.write` 仅开放 `data/`，`fs` 可开放任意路径，`spawn` 映射 `--allow-child-process` | Node 权限模型**不限制网络**；由 EXE 拉起的孙进程不继承 Node 文件权限 |
| Deno | 映射 `--allow-read` / `--allow-write` / `--allow-net` / `--allow-run` | 以 Deno 自身权限模型为准 |
| Bun / EXE | 宿主 RPC 方法门、环境清理与进程看门狗 | **没有同等的文件/网络 OS 沙箱**；不得宣称权限声明已形成完整隔离 |

`listen` 当前是清单合法性校验，不是独立的用户授权通道，也不会自动重写网关绑定地址；非回环地址、0/特权端口和倒置范围直接拒绝。不能把该校验描述为对所有运行时监听行为的完整拦截。

---

## 3. Rust ↔ 前端 IPC 接口契约

前端（Vue/TS）经 Tauri `invoke` 调用后端命令；后端经 Tauri `event` 向前端推送。命名遵守既有 `05-IPC与事件契约.md`：命令 snake_case、参数前端 camelCase、事件 `域://动作`、错误 `AppError { code, message, detail? }`。

### 3.1 命令一览

| 命令 | 说明 | 是否分页/流式 |
| --- | --- | --- |
| `get_plugins` | 枚举已安装插件清单 | 否 |
| `install_plugin_zip` | 安装/更新插件（zip 包） | 进度走事件 |
| `uninstall_plugin` | 卸载插件 | 否 |
| `call_plugin_method` | 通用方法调用（JSON-RPC 请求） | 是（流式经 `plugin://stream`） |
| `get_plugin_detail` | 读取单插件元数据与状态 | 否 |

> 用户点名要求的三条命令为 **`get_plugins` / `install_plugin_zip` / `call_plugin_method`**；`uninstall_plugin`、`get_plugin_detail` 为配套完整性补充（同属本契约范围）。

### 3.2 命令签名（Rust `#[tauri::command]` 形态）

> 以下用 Rust `struct` 表达参数与返回类型，**非实际函数体**（本契约不含实现）。

```rust
// ============ 返回类型 ============

/// 插件运行状态（枚举）
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum PluginStatus {
    Installed,      // 已安装，未运行
    Running,        // 进程已拉起
    Ready,          // 已完成握手，可接收请求
    Idle,           // 空闲
    Busy,           // 正在处理请求
    LoadFailed,     // 加载失败（manifest 或预检失败）
    Crashed,        // 运行中异常退出
    Disabled,       // 用户禁用
}

/// 插件清单项
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginInfo {
    pub id: String,
    pub name: String,
    pub version: String,
    pub plugin_type: PluginType,     // 复用 §2.2 的枚举
    pub runtime: PluginRuntime,
    pub status: PluginStatus,
    pub enabled: bool,
    pub methods: Vec<String>,
    pub permissions: PluginPermissions,
    pub installed_at: u64,           // 毫秒时间戳
    pub description: String,
    pub author: String,              // 仅展示，不是信任凭据
    #[serde(skip_deserializing)]
    pub signature_status: String,    // 只由宿主安装回执填充
}

/// call_plugin_method 的调用参数（Rust 侧形参）
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CallPluginParams {
    pub plugin_id: String,
    pub method: String,
    pub params: serde_json::Value,   // 透传给插件，宿主不解释
    /// 可选：JSON-RPC id（缺省由宿主生成）
    #[serde(default)]
    pub id: Option<u64>,
    /// 可选：流式回调事件名（缺省用 plugin://stream）
    #[serde(default)]
    pub stream_event: Option<String>,
}

/// call_plugin_method 的同步返回（非流式方法）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CallPluginResult {
    pub plugin_id: String,
    pub id: u64,                     // 回填请求 id
    pub ok: bool,
    pub result: Option<serde_json::Value>,
    pub error: Option<PluginRpcError>,
}

// ============ 命令签名（仅签名，无函数体）============

/// get_plugins：枚举全部插件
pub async fn get_plugins() -> Result<Vec<PluginInfo>, AppError>;

/// install_plugin_zip：安装/更新插件
/// params: 源 zip 绝对路径 + 是否允许覆盖（幂等）
pub async fn install_plugin_zip(
    archive_path: String,
    allow_overwrite: bool,
) -> Result<PluginInfo, AppError>;

/// uninstall_plugin：卸载（默认保留 data/，可 purge）
pub async fn uninstall_plugin(
    plugin_id: String,
    purge_data: bool,
) -> Result<(), AppError>;

/// call_plugin_method：通用调用（支持流式与非流式）
pub async fn call_plugin_method(
    params: CallPluginParams,
) -> Result<CallPluginResult, AppError>;

/// get_plugin_detail：单插件详情（含状态、方法、权限）
pub async fn get_plugin_detail(
    plugin_id: String,
) -> Result<PluginDetail, AppError>;
```

### 3.3 前端 TypeScript 镜像

```ts
export type PluginStatus =
  | "installed" | "running" | "ready" | "idle"
  | "busy" | "load_failed" | "crashed" | "disabled";

export type PluginSignatureStatus = "builtin" | "verified" | "local" | "unsigned";

export interface PluginInfo {
  id: string;
  name: string;
  version: string;
  type: PluginType;          // 复用 §2.1
  runtime: PluginRuntime;    // 复用 §2.1
  status: PluginStatus;
  enabled: boolean;
  methods: string[];
  installedAt: number;       // 毫秒时间戳
  description: string;
  author: string;            // 仅展示，不能证明官方身份
  signatureStatus?: PluginSignatureStatus; // 来自宿主回执；旧数据可能缺省
  permissions?: PluginPermissions;
}

export interface CallPluginParams {
  pluginId: string;
  method: string;
  params: Record<string, unknown>;
  id?: number;
  streamEvent?: string;
}

export interface PluginRpcError {
  code: string;              // 稳定错误码
  message: string;
  detail?: string;
}

export interface CallPluginResult {
  pluginId: string;
  id: number;
  ok: boolean;
  result?: unknown;
  error?: PluginRpcError;
}

// ============ invoke 封装（仅签名，非实现）============
export async function getPlugins(): Promise<PluginInfo[]>;
export async function installPluginZip(
  archivePath: string,
  allowOverwrite: boolean,
): Promise<PluginInfo>;
export async function callPluginMethod(
  params: CallPluginParams,
): Promise<CallPluginResult>;
```

### 3.4 事件契约

#### `plugin://status_changed`（用户点名要求）

后端 → 前端，单向推送，插件任意状态迁移必发一次。

```ts
export interface PluginStatusEvent {
  pluginId: string;
  /** 新状态 */
  status: PluginStatus;
  /** 可选：附带载荷（如 ready 时的握手版本、load_failed 时的错误） */
  detail?: string;
  /** 毫秒时间戳 */
  ts: number;
  /** 可选：序列号，同状态多次更新时递增，前端可据此去重 */
  seq?: number;
}
```

Rust 镜像：

```rust
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginStatusEvent {
    pub plugin_id: String,
    pub status: PluginStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    pub ts: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub seq: Option<u64>,
}
```

#### `plugin://stream`（配套，流式数据通道）

后端 → 前端，用于 `call_plugin_method` 的流式结果（复用既有 `域://` 命名）：

```ts
export interface PluginStreamEvent {
  pluginId: string;
  /** 对应请求的 JSON-RPC id */
  id: number;
  /** 流式增量片段 */
  delta?: string;
  /** 终态标记：true 表示本流结束 */
  done?: boolean;
  /** done=true 时的最终结果（可空） */
  result?: unknown;
  /** 流错误（终态） */
  error?: PluginRpcError;
  ts: number;
}
```

#### 事件时序约束

```text
安装:
  plugin://status_changed { status: "installed", ts }
  plugin://status_changed { status: "ready", detail: "handshake ok", ts }   // 若自动拉起

调用（流式）:
  plugin://status_changed { status: "busy", ts }
  plugin://stream { id, delta, ts } × N
  plugin://stream { id, done: true, result, ts }          // 必达终态
  plugin://status_changed { status: "idle", ts }

失败/异常:
  plugin://status_changed { status: "crashed", detail: "...", ts }          // 进程异常
  plugin://status_changed { status: "load_failed", detail: "...", ts }      // 加载失败
```

### 3.5 错误码

错误遵循既有 `AppError { code, message, detail? }` 模型，新增插件域错误码（前缀 `PLUGIN_*`）：

```text
PLUGIN_MANIFEST_INVALID    plugin.json 缺失/字段非法/路径穿越（契约分类）
PLUGIN_INVALID             ZIP、URL 或清单内容非法
PLUGIN_JSON                plugin.json JSON 解析失败（含未知权限字段）
PLUGIN_UNSAFE              ZIP 路径穿越或符号链接等不安全条目
PLUGIN_IO                  插件包、清单或回执读写失败
PLUGIN_ID_CONFLICT         plugin_id 与目录名不符或重复
PLUGIN_NOT_FOUND           指定 plugin_id 未安装
PLUGIN_DISABLED            插件被禁用，拒绝调用
PLUGIN_ENTRY_MISSING       入口文件缺失
PLUGIN_PROCESS_SPAWN       进程拉起失败（runtime 不可用等）
PLUGIN_RPC_TIMEOUT         JSON-RPC 调用超时（增量间隔 / 总时长 / 看门狗硬超时）
PLUGIN_RPC_PARSE           JSON-RPC 消息格式非法
PLUGIN_RPC_METHOD_NOT_FOUND 插件已声明但未实现该方法
PLUGIN_RPC_INTERNAL        插件内部错误（透传 error.code 时）
PLUGIN_RESOURCE_EXCEEDED   资源越界（子进程内存 > 200MB / CPU 失控），宿主 kill 防熔断
PLUGIN_BUSY                插件正在处理中，拒绝并发
PLUGIN_UNSUPPORTED_RUNTIME  runtime 不在支持列表或不支持所需权限模型
PLUGIN_PERMISSION_DENIED   方法未声明、listen 非法或超出 permissions 白名单
PLUGIN_SIGNATURE_REQUIRED  远程市场条目缺少 minisign 签名，拒绝安装
PLUGIN_SIGNATURE_INVALID   插件 ZIP 的 minisign 验签失败，拒绝安装
```

> **错误码语义边界（务必区分，勿合并）**
> - `PLUGIN_RPC_TIMEOUT` = **响应超时**：插件未在时限内响应（增量间隔 >30s / 总时长超限 / 看门狗 30s 硬超时），宿主 kill。
> - `PLUGIN_RESOURCE_EXCEEDED` = **资源越界**：插件行为消耗失控（子进程内存 >200MB、CPU 持续占满），宿主 kill 防熔断。
> 二者是两类故障——"没理你"（超时） vs "理你了但把机器吃爆"（资源）。排查、前端分支、监控统计**按码区分**，不得混为一种"超时"。
> **超时/资源 kill 后绝不再发 `done` 终态事件**：`plugin://stream` 上不出现 `done:true` 终态帧，仅 `plugin://status_changed` 状态置 `crashed`。

前端按 `code` 分支（**不要匹配 message**），符合既有规范。

---

## 4. 插件内部通信协议（JSON-RPC over stdio）

宿主拉起插件入口进程（Node/Deno/Bun/exe）后，通过其 **stdin/stdout** 建立 JSON-RPC 通道。**stderr 仅作日志**（宿主收集到 `plugin://status_changed` 或内部日志），不参与协议。

> **builtin 运行时（v6.0）**：`runtime="builtin"` 的插件由**宿主内置分支**执行，不拉起子进程。
> 内置 Provider 通过宿主能力（如嵌入式网页 AI 抓取）提供服务。典型：`provider-web-rpa`
> （网页 RPA 白嫖通道）。其 `plugin.json` 与入口仍须存在（契约 §2.2 校验不豁免），
> 入口仅作协议兜底（被外部直接 spawn 时可握手）；真正调用由宿主识别 `runtime="builtin"`
> 后走宿主实现。插件中心可见、可启停，`enabled=false` 时宿主拒绝调用（`PLUGIN_DISABLED`）。

### 4.1 传输与帧格式

- 每个 JSON-RPC 消息 = **单行** `\n` 结尾的 UTF-8 JSON（NDJSON 帧）。**禁止多行 JSON**。
- 宿主 → 插件：**stdin**；插件 → 宿主：**stdout**。
- 消息为 JSON-RPC 2.0 对象：`{ "jsonrpc": "2.0", "id": ..., "method": ..., "params": {...} }`。

### 4.2 握手（插件启动后第一步）

插件启动后必须**先回复握手**，否则宿主视为 `LoadFailed`：

```jsonc
// 宿主 → 插件（stdin）
{ "jsonrpc": "2.0", "id": 1, "method": "handshake", "params": {
    "contractVersion": "0.1.0",
    "hostVersion": "5.1.0",
    "pluginId": "my-ai-provider",
    "capabilities": { "stream": true, "batch": false, "cancel": true }
} }

// 插件 → 宿主（stdout），成功
{ "jsonrpc": "2.0", "id": 1, "result": {
    "contractVersion": "0.1.0",
    "runtime": "node",
    "methods": ["chatStream", "listModels"]
} }
```

握手失败（`error` 或 5s 无响应）→ `plugin://status_changed { status: "load_failed" }`。

### 4.3 用户点名的方法：`chatStream`（流式）

**请求（宿主 → 插件，stdin）**：

```jsonc
{
  "jsonrpc": "2.0",
  "id": 42,
  "method": "chatStream",
  "params": {
    "messages": [
      { "role": "user", "content": "写一个 C++ 贪吃蛇" }
    ],
    "system": "可选：系统提示",
    "model": "可选：模型标识",
    "options": { "temperature": 0.7, "maxTokens": 4096 },
    "stream": true,
    "onDelta": "plugin://stream"   // 宿主告知插件增量走哪个事件（可选）
  }
}
```

**流式响应（插件 → 宿主，stdout，逐帧）**：

```jsonc
// 增量帧
{ "jsonrpc": "2.0", "id": 42, "method": "chatStream", "params": { "delta": "写一个" } }
{ "jsonrpc": "2.0", "id": 42, "method": "chatStream", "params": { "delta": "C++ 贪吃蛇" } }

// 终态帧（必须包含 done:true，且是最后一个）
{ "jsonrpc": "2.0", "id": 42, "method": "chatStream", "params": {
    "done": true,
    "result": { "fullText": "写一个C++贪吃蛇", "usage": { "promptTokens": 20, "completionTokens": 300 } },
    "finishReason": "stop"
} }
```

**错误帧（终态，替代 done）**：

```jsonc
{ "jsonrpc": "2.0", "id": 42, "error": {
    "code": -32000, "message": "上游超时", "data": { "retryable": true }
} }
```

> 宿主把上述增量 `delta` 转发为前端 `plugin://stream { id, delta }`；终态 `done/error` 转发为 `plugin://stream { id, done: true, result|error }`。

### 4.4 非流式方法（同步）

无 `params.stream` 或方法不支持流式时，插件直接回 `result`：

```jsonc
// 请求
{ "jsonrpc": "2.0", "id": 7, "method": "listModels", "params": {} }

// 响应（单帧）
{ "jsonrpc": "2.0", "id": 7, "result": { "models": ["gpt-4o", "qwen-max"] } }
```

### 4.5 JSON-RPC 通用结构（TypeScript）

```ts
/** 宿主 → 插件 请求 */
export interface PluginRpcRequest {
  jsonrpc: "2.0";
  id: number;
  method: string;                     // handshake | chatStream | listModels | ...
  params?: Record<string, unknown>;
}

/** 插件 → 宿主 增量帧（流式，非终态） */
export interface PluginRpcStreamFrame {
  jsonrpc: "2.0";
  id: number;
  method: string;                     // 同请求 method
  params: { delta?: string; done?: boolean; result?: unknown; finishReason?: string };
}

/** 插件 → 宿主 终态成功帧 */
export interface PluginRpcResult {
  jsonrpc: "2.0";
  id: number;
  result: unknown;
}

/** 插件 → 宿主 错误帧 */
export interface PluginRpcError {
  jsonrpc: "2.0";
  id: number;
  error: {
    code: number;                     // JSON-RPC 标准码，负值
    message: string;
    data?: Record<string, unknown>;
  };
}
```

Rust 镜像：

```rust
/// 宿主 → 插件 请求
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginRpcRequest {
    pub jsonrpc: String,   // 恒为 "2.0"
    pub id: u64,
    pub method: String,
    #[serde(default)]
    pub params: serde_json::Value,
}

/// 插件 → 宿主 增量帧 / 终态帧（流式）
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginRpcStreamFrame {
    pub jsonrpc: String,
    pub id: u64,
    pub method: String,
    #[serde(default)]
    pub params: serde_json::Value,  // { delta?, done?, result?, finishReason? }
}

/// 插件 → 宿主 终态成功 / 错误帧
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginRpcResponse {
    pub jsonrpc: String,
    pub id: u64,
    #[serde(default)]
    pub result: Option<serde_json::Value>,
    #[serde(default)]
    pub error: Option<PluginRpcErrorBody>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PluginRpcErrorBody {
    pub code: i32,
    pub message: String,
    #[serde(default)]
    pub data: Option<serde_json::Value>,
}
```

### 4.6 批处理 / 取消 / 超时语义

| 场景 | 契约 |
| --- | --- |
| **批处理** | 本契约**不支持**批处理（`capabilities.batch=false`）。每个 `id` 一条独立请求，宿主**串行**派发到同一插件（避免并发竞态）。 |
| **并发** | 同一插件同一时刻只处理一个请求；宿主收到第二个请求时先回 `PLUGIN_BUSY`。 |
| **取消** | 宿主发 `{ id, method: "cancel", params: { requestId: 42 } }`；插件应在下一增量帧前终止并回 `done:true`（`finishReason:"cancelled"`）。 |
| **超时** | 增量间隔 > 30s 或总时长 > 上限 → 宿主回 `PLUGIN_RPC_TIMEOUT` 并 kill（视为 `Crashed`）。看门狗 **30s 硬超时**同码。 |
| **资源熔断** | 看门狗采样子进程内存 > **200MB**（或 CPU 持续失控）→ `PLUGIN_RESOURCE_EXCEEDED`，kill（视为 `Crashed`）。 |
| **kill 后无终态** | 超时/资源 kill 后宿主**绝不再发** `done:true` 终态帧；仅 `plugin://status_changed` → `crashed`。 |
| **进程崩溃** | 插件进程非零退出 / stdout 关闭未回终态 → `plugin://status_changed { status: "crashed" }`；宿主**不**自动重启。 |
| **未知方法** | 插件回 `{ code: -32601, message: "method not found" }` → 宿主转 `PLUGIN_RPC_METHOD_NOT_FOUND`。 |
| **stderr 日志** | 插件可向 stderr 写任意日志；宿主只收集，不解析，不进协议。 |

### 4.7 状态机（插件生命周期）

```text
        install_plugin_zip
              │
              ▼
        ┌─ installed ──┐        (用户禁用)
        │              │            │
        │ 拉起进程      │            ▼
        ▼              │         disabled
   handshake(5s)       │            │
        │              │            │ 启用
   ┌────┴────┐         │            ▼
   │ 成功    │ 失败    │
   ▼         ▼         │
  ready ── load_failed │
   │                   │
   ├─ 收到请求 → busy → idle
   │
   └─ 进程异常退出 → crashed
```

- `load_failed` / `crashed` 可被用户「重载」（宿主重新拉起）或「禁用」。
- 状态迁移**每次必发** `plugin://status_changed`。

---

## 5. 契约一致性自检表

| 项 | 契约要求 | 是否满足 |
| --- | --- | --- |
| 插件根目录 | `%APPDATA%/WebToExeLhm/plugins/<id>/` | 定义 |
| 必备文件 | `plugin.json` + `entry` | 定义（§1.2） |
| 类型枚举 | `provider/toolchain/skill/linter/verify` | 定义（§2） |
| 命令 | `get_plugins` / `install_plugin_zip` / `call_plugin_method` | 定义（§3） |
| 事件 | `plugin://status_changed` | 定义（§3.4） |
| 通信 | JSON-RPC 2.0 over stdio，`chatStream` 流式 | 定义（§4） |
| 错误模型 | `AppError { code, message, detail? }`，`PLUGIN_*` 前缀 | 定义（§3.5） |
| 命名 | 命令 snake_case、事件 `域://动作`、时间戳 `ts` 毫秒 | 与既有 05-wiki 一致 |
| 兼容性 | 新参数 `Option<T>`；事件只增不改 | 与既有 05-wiki §6 一致 |
| GUI 插件 | `interactionType: "cli"|"gui"`（缺省 cli）+ `exeArgsTemplate` + `outputFiles`；GUI 无 stdout，runExe 返回 `{ launched, pid }`，主脑经 open_app + 截图 + 键鼠操作 + checkOutput 核验产物 | 定义（§2） |
| 实现代码 | **本文不含任何实现** | 遵守 |

---

## 6. 与既有体系的衔接（非契约，仅说明）

- `plugin://` 前缀与既有 `build://`、`toolchain://`、`env://`、`adb://`、`publish://`、`package://` 同属 `域://动作` 命名约定。
- 插件型 `skill`（`type="skill"`）在逻辑上把「技能 Prompt」升级为「可执行技能」；纯配置技能仍可走既有 `skills/<id>/manifest.json` 路径（无需 plugin.json），两者并存。
- 插件型 `toolchain` 提供编译/环境能力，宿主在编译前探测插件可用性（`get_toolchain_status` 之外的新通道）。
- 本契约版本 `0.1.0`；后续变更走版本号 + 变更日志，**破坏性变更**必须升级 hostMinVersion 并同步更新 `05-IPC与事件契约.md`。
