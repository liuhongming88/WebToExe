# DSH 插件市场接入「技能发现」体系 · 实施计划

## Context

用户希望把 DSH Market（dsh/DeepSeek Harness 生态的社区插件市场）的 format 1 索引接入平台技能发现体系：用户在扩展中心即可浏览 1,200+/10,595+ 社区插件，选中后一键生成 MCP 配置接入，不增加安装包体积。

**已核实的真实规范**（非猜测）：
- 官方索引：`https://cdn.dsh.so/market/top-rank.json`（精选 1,200 条，858KB，实测 926 npm 源/274 git 源）+ `https://cdn.dsh.so/market/index.json`（全量 10,595 条）。免 Key、CORS 开放、`Cache-Control: max-age=300`、**必须直接 200（redirect 即失败）**、CC BY 4.0（署名 dsh.so）。
- 条目结构：`format:1`、`metadata.categories[]/labels[]`、`plugins[]{name, title/description(本地化{en,zh}), author, repository.url, metadata{category,keywords[],labels[](risk-low/install-verified/install-unverified), sortKeys{stars,downloads,...}}, versions[]{version, publishTimestamp, source:{type:"npm"}|{type:"git",url,commit}, engines.dsh}}`。

**用户三项决策**：
1. 接入深度 = 目录展示 + 一键 MCP 接入（npm 源生成 `npx -y <name>@<version>` 走现有 MCP 插件链路；非 MCP server 握手失败友好降级）。
2. UI = 在【发现新技能】面板内加数据源切换器（开源仓库 ↔ DSH 插件市场），**绝不给 ExtensionHub 加新 Tab**。
3. 主脑 = 加 `dsh_market_search` 工具，tier on-demand 不占基础 System Prompt；主脑只出候选 + 黄卡确认，**绝不自动安装**；手动 UI 保留。

## 一、后端：新建 `app/src-tauri/src/commands/dsh_market.rs`

独立模块（plugins.rs 已 3700+ 行，遵循 mod.rs 平级模块惯例；plugins.rs 只被调用不改）。

**数据结构**（camelCase，对齐 `GithubRepoCandidate` 风格）：
- `DshPluginLite`：name/title/description/author/category/keywords(截5)/labels/sourceType/latestVersion/latestPublishTs/repositoryUrl/stars/downloads/rank —— 精简条目 ~300B，杜绝 7MB 透传
- `DshMarketPage`：{format, title, categories, total, page, pageSize, plugins, cachedAt, cacheHit, stale}
- `DshPluginDetail`：lite + versions[]

**核心函数**（注入 `cache_dir: &Path` 便于单测，对齐 `api_to_plugin_in` 模式）：
- `load_index_in()`：内存 `tokio::sync::Mutex` 缓存（300s）→ 磁盘 `%APPDATA%/WebToExeLhm/cache/dsh/{top-rank|index}.json`（用 `toolchain::manager::app_data_root()`，`.tmp`+rename 原子写）；网络失败回退过期磁盘文件标 `stale:true`；两源全挂报 `DSH_FETCH`
- `parse_dsh_index()`：`format != 1` 拒收（`DSH_FORMAT`）；逐条 Value 容错解析，缺字段跳过；本地化取 zh 优先回退 en
- `dsh_lite_from_value()` 纯函数（单测目标）、`filter_dsh()` 不分大小写包含匹配

**三个 Tauri 命令**：
- `dsh_market_list(source?, page?, pageSize?, category?, force?) -> DshMarketPage`（默认 top-rank、分页 30）
- `dsh_market_search(query, source?, category?, limit?) -> Vec<DshPluginLite>`（limit≤50）
- `dsh_market_detail(name, source?) -> DshPluginDetail`

**HTTP 细节**：`reqwest` 客户端 `.no_proxy()`（对齐 plugins.rs L2062 境外直连）+ `.redirect(Policy::none())`（DSH 规范要求，重定向直接报 `DSH_REDIRECT`），超时 15s。零新依赖。

**注册**：`commands/mod.rs` 加 `pub mod dsh_market;`；`lib.rs` generate_handler 加 3 条命令。

## 二、前端：invoke.ts + SkillDiscoverModal.vue

**`app/src/api/invoke.ts`**：类型 `DshPluginLite/DshMarketPage/DshPluginDetail` + 封装 `dshMarketList/dshMarketSearch/dshMarketDetail`（风格同 `searchSkillRepos`）。

**`app/src/components/skills/SkillDiscoverModal.vue`**（只增不改现有逻辑）：
- 新 state：`source = ref<"repo"|"dsh">("repo")` + dsh 独立命名 state（与 repo 侧零耦合）
- 切换器：market Tab 顶部 segmented（复用现有 `.tabs/.tab.active` 样式）；现有 wish/search/direct/reco/list 段用 `v-if="source==='repo'"` 包裹，结构内部不动
- DSH 分支：搜索框、分类下拉（首拉取 categories）、卡片复用现有 `.row` 系列样式；来源徽标 `.src.npm`(绿)/`.src.git`(紫)；风险标签：`install-unverified`/无标签 = 黄底 warn，`risk-*` = 红底；懒加载复用 `bindSentinel`
- `installDshPlugin(p)`：git 源 → 开仓库页 + toast 引导 scavenge；npm 源 → 黄卡 `requestDshInstall` → 允许后 `apiToPlugin({endpoint:"npx -y "+name+"@"+version, apiKind:"mcp", ...})`，成功 toast 预告知「load_failed 说明非 MCP server，可到已安装 Tab 卸载」

## 三、黄卡链路 + 主脑工具

**`app/src/stores/autoScavenge.ts`**（仿 github_confirm 段 L211-272）：`AutoStage` 加 `"dsh_confirm"`；`pendingDsh` state + `requestDshInstall/allowDshInstall/rejectDshInstall`（清旧 resolver 防泄漏；allow 内拼 npx 命令 → apiToPlugin → resolver + fetchPlugins + emitResumeSignal）。

**AutoScavengeBubble.vue**：加 `dsh_confirm` 分支：插件名/作者/版本/npx 命令/风险标签 + 黄卡警示「将执行社区 npm 包 npx -y …，install-unverified 条目未经官方验证」+【允许并接入】【拒绝】。

**`app/src/stores/toolRegistry.ts`**：
- `ON_DEMAND_TOOLS`（L274）加 `"dsh_market_search"`
- 工具定义（放 `scavenge_skill` L849 后）：args `{query(必), category?, limit?, installName?}`；返回候选 + `note:"仅展示候选，绝不自动安装"`；`installName` 命中时走 ctx 回调模式（对齐 `auto_install_exe` L835 `ctx.chooseAutoInstallTarget` 先例）：`ctx.confirmDshInstall?.(plugin, command, task)` await 黄卡 → installed/declined
- **toolLoop.ts 不用改**（其 awaiting 分支是 scavenge_skill 专属；dsh 在工具体内 await，恢复语义天然成立）
- agent.ts 构造 ctx 时注入 `confirmDshInstall`

## 四、测试

- Rust（dsh_market.rs `mod tests`）：format!=1 拒收 / 缺字段跳过 / zh-en 回退 / 磁盘缓存命中与 stale 回退（tempdir）/ `npx -y xxx@1.0.0` 过 `validate_api_endpoint`。命令：`cargo test dsh_market`、`cargo check`
- 前端 `app/tests/dsh-market.spec.ts`：`buildDshNpxCommand` 拼装；风险标签分级纯函数；**黄卡红线**——无 installName 时确认器从不被调用、declined 时 apiToPlugin 不被调用；切换器状态隔离。命令：`npm test -- dsh-market`

## 五、分批交付（每批独立验证）

| 批 | 交付物 | 验证 |
|---|---|---|
| 1 | dsh_market.rs + mod.rs + lib.rs 注册 | `cargo test dsh_market` |
| 2 | invoke.ts 封装 + SkillDiscoverModal 切换器（repo 分支零回归） | `npm run build` + 手测双源切换 |
| 3 | autoScavenge 扩展 + Bubble 分支 + installDshPlugin | `npm test -- auto-scavenge` |
| 4 | toolRegistry 工具 + ctx 注入 + dsh-market.spec.ts | `npm test` 全量回归 |

**关键文件**：新建 `commands/dsh_market.rs`；改 `SkillDiscoverModal.vue`、`autoScavenge.ts`、`toolRegistry.ts`、`agent.ts`、`invoke.ts`、`AutoScavengeBubble.vue`、`commands/mod.rs`、`lib.rs`
