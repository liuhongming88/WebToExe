# 10 · Windows 效率工具接入（windows_toolbox）

> 10 个高频 Windows 工具的能力盘点与平台接入决策。
> 原则：**有稳定 CLI / API 的才自动化；纯 GUI 的只做路由与人工引导；平台已有同类能力的直接跳过。**

## 1. 接入决策矩阵

| # | 工具 | 平台决策 | 接入方式 | 理由 |
|---|---|---|---|---|
| 1 | **Everything** | ✅ 接入 | `everything_search` → `es.exe` | 全盘文件名毫秒级搜索，`grep`/`list_dir` 无法替代 |
| 2 | **PixPin** | ⏭️ 跳过自动化 | GUI，人工使用 | 截图/桌面眼手已覆盖自动化；长截图/贴图/OCR 属人工场景 |
| 3 | **LocalSend** | ⏭️ 不进工具链 | GUI，人工使用 | 接收端必须人工确认，自动代发会绕过用户同意 |
| 4 | **Geek Uninstaller** | ⛔ 只建议不执行 | GUI，人工使用 | 删注册表/残留有破坏性，平台不自动卸载 |
| 5 | **PotPlayer** | ⏭️ 跳过 | `open_app` 打开即可 | 媒体播放属人工场景 |
| 6 | **Upscayl** | ✅ 接入 | `upscale_image` → `realesrgan-ncnn-vulkan` | 本地 AI 超分，图片不出本机，无平台替代 |
| 7 | **Obsidian** | ✅ 复用文件能力 | 把 vault 设为项目根 → `read_file` / `write_text` / `grep` | 笔记库本质是 Markdown 文件夹，无需新工具 |
| 8 | **Tailscale** | ✅ 接入只读状态 | `tailscale_status` | 补充 cloudflared：内网 IP 直连，不做端口映射 |
| 9 | **Deskflow** | ⛔ 只建议不执行 | GUI，人工使用 | 跨机键鼠接管超出平台安全边界 |
| 10 | **VS Code** | ⏭️ 重复能力 | 不接入 | 平台本身就是「自然语言 → 代码 → 编译 → 交付」 |

汇总：**4 个直接接入**（1 个复用文件能力），**5 个只做技能路由/人工引导**，**1 个明确重复跳过**。

## 2. 新增的命令与工具

| 文件 | 内容 |
|---|---|
| `app/src-tauri/src/commands/external_tools.rs` | `external_tools_probe` / `everything_search` / `upscale_image` / `tailscale_status` |
| `app/src-tauri/src/lib.rs` | 注册 4 个 IPC（共 238） |
| `app/src/api/invoke.ts` | `externalToolsProbe` / `everythingSearch` / `upscaleImage` / `tailscaleStatus` |
| `app/src/stores/toolRegistry.ts` | 4 个 on-demand 工具（共 40 个） |
| `app/src/stores/devmode.ts` | 效率工具意图路由：找文件/放大/组网不写码、不编译，直接调工具 |
| `app/src-tauri/src/skills.rs` | 内置技能 `windows_toolbox.md`，版本 14 |

安全设计：

- 全部硬超时：搜索 15s / 放大 300s / Tailscale 10s；
- 搜索最多 2000 条，避免把整块磁盘倒进上下文；
- 只查已知安装目录与 PATH，不扫注册表、不猜路径；
- 工具缺失返回安装提示（结构化错误码），不 panic、不反复重试；
- 卸载/注册表/跨机控制一律**只建议、不执行**。

## 3. 使用示例

```text
找一下 D 盘里所有 2023 年的报价单 PDF        → everything_search("*.pdf 2023")
把这张老照片放大 4 倍                        → upscale_image("D:\\photos\\old.jpg")
看看 Tailscale 通了没，家里 NAS 的 IP 是多少   → tailscale_status()
把 D:\vaults\notes 设为项目根，帮我整理今天的笔记 → read_file / write_text / grep
```

## 4. 未接入项的处理方式

内置技能 `windows_toolbox` 会把这些诉求路由到 `open_app` 或直接给人工操作建议：

- PixPin：长截图 / 贴图 / 本地 OCR；
- LocalSend：局域网传大文件（接收端确认）；
- Geek：深度卸载（必须先备份、人工确认）；
- PotPlayer：播放器；
- Deskflow：多机键鼠共享；
- VS Code：重复能力，建议直接用本平台。

## 5. 测试

| 层 | 用例 |
|---|---|
| Rust | 路径拆分；空 query 拒绝；放大倍数钳制 |
| 前端 | 4 个工具注册 / on-demand / 风险级别 / 参数必填 / 缺参 BAD_ARGS |

实测：Rust `cargo test --lib` **722 passed / 24 ignored**；前端 **1304 passed / 112 files**。
