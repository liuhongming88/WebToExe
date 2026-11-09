# WebToExe v5.0.0 软件功能总结

> 版本：**5.0.0** · 平台：Windows x64（NSIS 安装包）
> 定位：**一句话 → 本地签名可更新的 EXE，全程无人值守**
> 基线日期：2026-11-09 · 本总结为 M3 开发前的 v5.0.0 功能基线

---

## 一、产品定位与架构

**WebToExe 是一个 AI 软件工厂**：用户在中间网页里用一句话描述需求，平台自动抓取代码、本地编译成可运行的 Windows EXE。底层为 **Tauri 2 + Rust + Vue3**，编译工具链为 **MinGW 13.2**（g++，C++17）。

三端协同闭环（融合执行总方案）：

```
生成端(D:\DSH 网关)   执行端(WebToExe)          分发端(publish+updater)
┌──────────────┐  ┌───────────────────────┐  ┌──────────────────┐
│ 分阶段模型路由 │→│ 检查点→落盘→语法门禁→构建 │→│ probe→审计→最新清单 │
│ 实测驱动选型   │  │ →输出治理→失败惩罚→重试   │  │ →Release 发布     │
└──────────────┘  └───────────────────────┘  └──────────────────┘
```

---

## 二、核心功能（按模块）

### 1. 生成端：分阶段模型路由（M1-C）
- **`pickModelForStage(stage, capability, count)`**：按任务阶段分流选择模型
  - `architect`（拆解）→ 强推理模型，质量权重 55%
  - `module`（写码）→ 高质码模型
  - `race`（赛马）→ 首字延迟权重 70%
  - `repair`（修复）→ 跳过惩罚模型
- **实测权重来源**：`model-scores.json`（model-probe 五题实测：计算/翻译/JSON/推理/指令），如 Qwen3-30B `ok:33/fail:0/ttft:4267ms`
- **失败惩罚回流**：连续 2 次同模型编译失败 → `penalizeForFailureForExternal` 记入惩罚表 + cooldown，下轮自动换模型

### 2. 执行端：编译大脑

#### 检查点快照（M1-D）
- 落盘前自动快照到 `.wte-snapshots/round-N/`（复用 bootstrap .bak 机制）
- 命令：`list_snapshots` / `rollback_snapshot` / `clear_snapshots`
- UI 支持「回到第 N 轮」回滚，失败历史自动清除，保留 5 轮自动清理

#### 多文件编译（核心）
- **递归源文件收集**：`collect_sources` 递归扫描 `src/` 下所有 `.cpp`（深度上限 16、文件上限 512，跳过隐藏目录含 `.wte-snapshots`）
- **头文件目录收集**：`collect_include_dirs` 自动聚合多个 `-I`
- **多文件落盘**：`extract_cpp` 支持无围栏 `// filename=` 切分多文件
- **完整错误透传**：g++ 失败时把完整 stderr（400 行尾部、12000 字上限）写入 `BuildDone.error`，不再笼统返回"编译失败"
- **防注入包裹**：`wrap_compiler_output`（Rust）+ `wrapCompilerOutput`（TS 双端）

#### 语法预检门禁（M2-A）
- `syntax_check(root)`：`g++ -fsyntax-only -finput-charset=UTF-8` 逐文件快检（10s 超时 / 8 并发，<1s）
- 确定语法错误直接打回 AI 重写，**跳过全量构建**，节省一轮编译
- 工具链异常一律放行，绝不卡流水线

#### 输出治理（M1-A）
- `govern.ts`：`wrapCompilerOutput` 防注入包裹 / `governError` 6000 字保尾截断+落盘路径 / `shrinkForHistory` 隔轮 800 字收缩（Codex 二次收缩思想）
- 终端日志带 SNAP 标签，审查员 prompt 注入 Rust 版 wrap

#### 审计落盘（M1-B）
- 新增 `builder/audit.rs`：Tee 双流旁路（4MiB 上限）
- 每轮构建在 `%APPDATA%\WebToExe\builds\<build_id>\` 落盘四件套：`meta.json` / `output.log` / `stderr.log` / `cmdline.txt`
- `BuildDone` 携带 `terminalReason` / `auditDir` / `code`（camelCase），成功/失败/取消三路径全覆盖，保留 50 个自动清理

### 3. 分发端：更新闭环（M2-B）
- **`updater_manifest.rs`**：
  - `build_latest_json`：读产物旁 `.sig`，生成 Tauri updater 标准清单
  - `detect_default_branch`：GET /repos/{o}/{r} 免鉴权探测仓库默认分支（main/master）
  - `put_gitee_contents_manifest`：Gitee contents API 写入 `updater/latest.json`，raw 地址永远指向最新版
- **`publish.rs`**：Release 发布后自动生成 + 上传 latest.json（作为附件归档 + contents API 写入仓库）
- **签名**：minisign 无密码私钥（keyID `03E3A3C1AE139FE5`），`createUpdaterArtifacts:true`
- **端点**：`https://gitee.com/WebToExe/WebToExe/raw/main|master/updater/latest.json`（双端点，自动探测兜底）
- 密码学验签：Ed25519 + BLAKE2b-512，keyID 匹配 + payload 签名 VALID

### 4. 三模式差异化（M2-C）

| 模式 | 特色 | 关键实现 |
|---|---|---|
| 👦 **儿童/创意** | 高颜值 UI 优先 | 内置技能 `CPP_GUI_MD` 视觉质量下限层（微软雅黑 CreateFont+WM_SETFONT、配色 RGB(248,250,252)/RGB(88,101,242)、背景刷一次创建防 GDI 漏、边距 20px/间距 12px、居中、友好文案） |
| 🎯 **专业** | UI 与编译均衡 | `modeRules()` 均衡层注入所有 prompt（debate/回传/救场/review 四处 ENV_RULES） |
| 💻 **开发者** | 代码优先 | `devmode.ts` CONSTRAINT 代码优先铁律（朴素控件/预算花算法/注释只写坑点/C++17 现代写法） |

- **内置技能版本化**：`<!-- wte-builtin:v2 -->` 标记，升级时旧文件备份 `.user-bak-<ts>.md`（解决老用户拿不到新规范）
- **stage 参数透传**：`chat_stream` / `generate_dev_code` 加 stage 白名单（architect/module/race/repair），请求体 `body.stage` 透传网关

---

## 三、修复循环（融合核心，8 步）

```
路由选模型 → 检查点快照(落盘前) → 落盘 → 语法门禁(落盘后) → 构建
   → 输出治理回传 → 失败惩罚回流换模型 → 重试/回滚(≤4轮) → probe冒烟+审计
```

- 检查点在**落盘前**（保"上一轮可编译状态"），语法门禁在**落盘后**（保"这轮别浪费全量构建"），先后不可换
- 失败惩罚一次失败事件喂两个闭环：通道切换 + 模型降权
- AI 修复失败重试 2 次后自动终止，终端命令输出治理

---

## 四、v5.0.0 交付物

| 产物 | 路径 | 大小 |
|---|---|---|
| **安装包** | `app/src-tauri/target/x86_64-pc-windows-msvc/release/bundle/nsis/WebToExe_5.0.0_x64-setup.exe` | 8,087,001 B |
| **签名** | 同目录 `WebToExe_5.0.0_x64-setup.exe.sig` | 436 B |
| **更新清单** | `updater/latest.json`（repo 根）+ `app/src-tauri/updater/latest.json` | 1,145 B |

**验证结论**：cargo test --lib 177 全过 · vue-tsc 零错 · vitest 148 全过 · 多文件 e2e 过（exe 输出 5/20）· stage 路由网关实测命中 · 端点 HTTP 200 可达 · 签名 VALID

---

## 五、已剪裁/降级项（维持不做的低价值项）

| 项 | 理由 |
|---|---|
| Lovable auth/支付/云数据库 | 与本地离线 EXE 定位冲突 |
| Bolt WebContainer / Cursor 编辑器 | Tauri 本地真二进制已是更强形态 |
| 运行沙箱加强（Job Object/防火墙） | 无实际挂死案例前不动，降级为观察项（probe 超时 3 次再立项） |
| yield 输出提前预判 | 半截 stderr 预判准确率存疑，复杂度高收益低 |
| 拖截图提取 design tokens | 低频高成本，降为远期 |

---

## 六、M3 待开发（第三周体验抬升）

- [ ] **M3-1** yield 构建会话：`build_yield_enabled` 回退开关 + `get_build_output(offset)` 增量
- [ ] **M3-2** 资产流水线 UI：任意图片转 ICO / 启动屏 / 版本信息（windres 通道）
- [ ] **M3-3** 三套 design tokens 预设：极简 / 仪表盘 / 儿童，与三模式联动

> 本总结为 v5.0.0 基线，M3 开发将基于 v5.1.0 版本继续。
