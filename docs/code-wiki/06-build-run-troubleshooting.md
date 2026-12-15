# 06 运行、构建与排障

## 1. 环境要求

| 依赖 | 版本 / 说明 |
|---|---|
| Windows | 10/11 x64 |
| Node.js | ≥ 18（前端构建 + 插件 npx） |
| Rust | stable，MSVC toolchain（Tauri 官方要求） |
| WebView2 | 安装包已内置 bootstrapper；开发机通常已预装 |
| MinGW-w64 | 平台自动检测/安装；也可用仓库内 `mingw64-13.2.0.7z` |
| Python | 可选，仅 Python 构建需要；PyInstaller 缺失会自动 pip 安装 |

## 2. 本地开发

```bash
cd app
npm install
npm run dev                        # 仅前端 Vite，http://localhost:1420
./node_modules/.bin/tauri.cmd dev  # 完整桌面应用（Windows）
```

> Tauri 1/2 差异：本项目为 **Tauri 2**，完整开发必须走 `tauri dev`，不能只起 Vite 后单独 `cargo run`（会缺少 `devUrl` 与前端资源）。

## 3. 构建与测试

```bash
cd app
npm run build                      # gen-qa-stats + vue-tsc --noEmit + vite build
npm test                           # vitest run（285 个 spec / 3175 个 it，qa-stats 口径）
cd src-tauri
cargo test --lib                   # Rust 测试（qa-stats：1399 个，含 #[ignore] 42）
cargo test --all-targets -j 1      # 提交前完整跑法：-j 1 串行编译，避免 rustc 内存峰值崩溃
cargo build --release              # 仅 Rust
```

完整安装包：

```bash
cd app
npx tauri build                    # 先跑 beforeBuildCommand，再打包 NSIS
```

产物：
- `app/src-tauri/target/release/bundle/nsis/WebToExeLhm_<version>_x64-setup.exe`
- 同目录 `.sig` 签名文件

## 4. 环境变量

| 变量 | 作用 | 默认 |
|---|---|---|
| `WTE_GATEWAY` | 设为 `off` 关闭内嵌网关 | 开启 |
| `WTE_GATEWAY_PORT` | 网关起始端口 | `8787` |
| `SILICONFLOW_API_KEY` | 硅基流动渠道密钥 | 无 |
| `TAURI_SIGNING_PRIVATE_KEY` | 正式发版签名私钥 | 无 |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | 私钥密码 | 无 |

## 5. 数据目录

```
%APPDATA%/WebToExeLhm/
├─ brain.json          模型配置
├─ providers.json      模型源
├─ secrets/            DPAPI 密钥
├─ skills/             技能
├─ plugins/            插件
├─ memory/             长期记忆
├─ logs/               brain.log
├─ gateway/            网关缓存
├─ cruise_stats.json   V9.0 巡航每日统计（跨天清零）
├─ discovered_pools.json V9.0 雷达发现池（verified 才参与调度）
└─ mobile/             手机端资源
```

项目内：

```
<project>/
├─ src/
├─ assets/
├─ dist/
├─ .wte/meta.json
├─ .wte-backup/<timestamp>/
└─ .pybuild/
```

## 6. 常见问题

### Q1：启动黑屏 / 窗口不出现

排查顺序：
1. 是否有上次异常退出的 `msedgewebview2.exe` 孤儿进程占着 user data 目录；`lib.rs::kill_orphan_webview2()` 会在启动前清理。
2. 前端 JS 是否报错导致 `app_front_ready` 未发出；后端有 1200ms / 3000ms 两级兜底。
3. 是否同时开了两个 WebToExe 实例；双实例护栏会跳过孤儿清理，避免误杀。

### Q2：启动秒退

- release 版会做自身完整性校验；签名被破坏会拒绝启动。
- 检查 `bundle` 签名是否按最终二进制原样签。
- 查看 `%APPDATA%/WebToExeLhm/logs/brain.log` 与事件日志。

### Q3：网关连不上 / 8788 连接异常

- 网关会自动上浮到 8788–8791；运行期请求应由 `rewrite_local_url()` 改写。
- 配置落盘应归一回 8787（`canonical_local_url()`）。
- 如果手动改过 `brain.json` / `providers.json`，确认端口在 8787–8791 内。
- `WTE_GATEWAY_PORT` 可指定起始端口。

### Q4：编译报 `PROJECT_NO_SOURCE`

- `start_build` 按磁盘源码纠正类型；`src/` 下没有任何对应语言源码就会拒绝。
- 不要只在前端切换技能，必须先真实落盘源码。
- 入口名跟随需求时，确认 `src/main.cpp` 是否存在可改名。

### Q5：产物名不对 / 出现 `snake.exe.exe`

- 物理名来自 `.wte/meta.json` 的 `product`，展示名来自 `productTitle` / `title`。
- `sanitize_file_name` 会剥离 `.exe/.dll/.apk/.bin`。
- 换需求时前端每轮都会重写 `product`；未点名会移除旧值。

### Q6：C++ 控制台中文乱码

- 平台在进程启动时自动补 `SetConsoleOutputCP(CP_UTF8)`，不依赖 `chcp 65001`。
- 控制台程序运行前会自动补齐 `System32`、`PATHEXT`、`COMSPEC`。
- 如果历史产物里残留 `chcp`，平台会兜底兼容。

### Q7：网页 AI 回复为空 / 一直不结束

- `watchtower` 命中限流短语（服务器繁忙 / 额度已达上限）会立即熔断并触发站点顺延。
- 15 秒无新字符 → 网页监工强超时，切断监听并尝试强制抓取。
- 可手动点“强制抓取”兜底；自动模式下平台也会静默调用。

### Q8：验证码

- 仅滑块类验证码支持自动求解，点选/扫码类会提示人工接管。
- 同一轮验证码 60 秒内只尝试 1 次自动拖拽，防触发风控。

### Q9：插件一键接入报“找不到网络路径”

- 根因是 npx 工作目录被 Windows 猜到了断开的网络盘。
- 已修复为显式指定 `%APPDATA%/WebToExeLhm/` 作为工作目录，并优先使用绿色版 Node 的绝对路径。

### Q10：手机扫码连不上

- 局域网：确认手机与电脑同一网段；`remote_probe` 用 UDP 探测真实出口网卡，避免虚拟网卡。
- 跨网：使用 Tailscale 虚拟 IP 或 Cloudflare Quick Tunnel。
- APK 需 CAMERA 权限；扫码按钮固定为「扫码连接WebToExeLhm」。
- 手机页面走 `http://局域网IP:端口` 时，iOS Safari / Chrome / 微信内置浏览器会**禁止** `getUserMedia`，报「枚举摄像头失败：Permission denied」。页面已内置兜底：点【📷 拍照扫码】用系统相机拍下桌面端二维码后在本地解码，或直接手动填写 host/端口/配对码；实时摄像头仅在 HTTPS 或具备 `onPermissionRequest` 权限授权的 WebView 壳里可用。
- **手机端主入口是配对码，不是页内扫码**：APK 构建时会把当前局域网 IP + 网关端口注入 `window.__WTE_DEFAULT_SERVER__`（WebView 是 `file://` 域，没有 `location.host`），装好后只需输入 8 位配对码；电脑 IP 变了重新生成 APK，或在 APK 连接页点「修改」手改服务器地址。网页版二维码请用手机**系统相机/微信**扫（URL 自带 pair，会自动连接）。

### Q11：多端协同任务只产出 Hello World

- 当前主脑桥实现只做了 ack + 兜底编译，未真正转发 prompt；属于已知功能缺口，见 [07 审计](07-v85-audit.md)。

### Q12：新增领域（Rust/Go/嵌入式）生成后编译失败

- `start_build` 只支持 `cpp17 / python / html_apk / web_exe`；
- `rust_web3` / `go_backend` / `embedded_c` 目前只有技能模板，没有构建器；属于已知缺口。

### Q13：API 一直 402 / 429，任务失败

- V9.0 起底层 402/429/5xx 由巡航调度吞掉：402 冷却 30 分钟、429/5xx 冷却 5 分钟，并自动切下一个健康节点；
- V9.3.x 排障补充：
  - 自动任务不触发 → 检查「自动任务」总开关、任务启用状态及 `%APPDATA%/WebToExeLhm/` 下调度持久化文件；调度器在网关启动后常驻。
  - 办公室任务停在 blocked → 看该 TaskStep 缺什么（工具/环境/权限/上游产物），先解除阻塞，不允许盲生成。
  - exe 插件被拒 → 命中 LOLBins 黑名单（导入即拒，属安全设计）；正常 exe 需先经路径识别与契约登记。
  - 圆桌/专家无输出 → 检查专家配置与模型通道；圆桌日志已并入专家分页，旧路由会自动跳转。
- 若全灭，控制台会显示友好提示，不会把 402 原文抛给用户；
- 打开「扩展中心 → 🚀 巡航引擎」看事件流与冷却节点，点「一键复探」或「立即扫描全网池子」；
- 仍持续失败时绑定自有 Key 兜底（扩展中心 → 模型源）。

### Q14：儿童模式标题栏还是黑的 / 没有窗口按钮

- `tauri.conf.json` 已设 `decorations:false`，原生标题栏不存在；
- 全窗口唯一标题栏是 `TitleBar.vue`，跟随主题变量；儿童模式应显示白底 + 魔法主题色描边；
- 若仍为黑色，检查 `html[data-mode]` 是否为 `kid`、`--kid-primary` 是否已写入根节点；
- 最小化 / 最大化 / 关闭按钮固定在右端，儿童模式退出入口是标题栏左侧 🚀 图标。

## 7. 发布检查清单

1. 统一版本号：`app/package.json`、`app/src-tauri/Cargo.toml`、`app/src-tauri/tauri.conf.json`、`app/src-tauri/updater/latest.json`、根 `latest.json`、`updater/latest.json`。
2. 更新 README / `docs/FEATURE_SUMMARY.md` 版本与测试数字。
3. `npm run build` 通过（含 `vue-tsc --noEmit`）。
4. `npm test` 全绿。
5. `cargo test --lib` 全绿。
6. `npx tauri build` 生成 NSIS + `.sig`。
7. 清理 `bundle/` 旧版本安装包与签名。
8. 配置 `TAURI_SIGNING_PRIVATE_KEY`，验证自动更新链路。
9. 真机验证：启动、专业模式抓码、开发者工具闭环、网关、手机遥控、更新。

## 8. 测试现状（2026-12-15，qa-stats 口径）

| 套件 | 结果 |
|---|---|
| `cargo test --lib` | 1399 个 Rust 测试（其中 `#[ignore]` 42；`--all-targets` 请加 `-j 1`） |
| `vitest run` | 285 个 spec、3175 个 `it()`（磁盘当前 287 个 spec 文件） |
| 统计生成 | `npm run qa:stats` → `app/src/data/qa-stats.json`（IPC 439 / 工具 64 / 技能 54 v23 / 代码 247,619 行） |

> 测试 exe 启动即报 `0xc0000139` 的修复：tauri 导入 comctl32 v6 的 `TaskDialogIndirect`，
> 但单元测试 harness 默认没有 v6 清单。`build.rs` 已把 `resource.lib` 的搜索路径加入，
> `lib.rs` 用 `#[cfg(test)] #[link(name="resource")]` 强制链进测试 exe；正式 bin 仍由 tauri-build 自动链接。

编译警告（非阻塞）：
- `computer_use.rs:358,378` 未使用的 `mut`；
- `ui_tree.rs:118` 字段 `at` 未读取；
- `gitee_tokens.rs:29` `DEFAULT_BRANCH` 未使用；
- `commands/app.rs:799` `siteId` 非 snake_case（Tauri 参数命名所致）。
