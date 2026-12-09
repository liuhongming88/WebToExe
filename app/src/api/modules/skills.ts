// skills 域 IPC（由 invoke.ts 聚合为统一的 api 对象）。
import { invoke } from "@tauri-apps/api/core";
import type { CallPluginParams, CallPluginResult, ComboStep, DshMarketPage, DshPluginDetail, DshPluginLite, FetchUrlResult, GiteeSkillRepo, McpToolInfo, OpenMotionStatus, PluginInfo, PluginProbeInfo, PromptGetResult, PromptSearchResult, RouteResult, SkillAsset, SkillMeta, SkillRepoPage, SubSkillMeta } from "../types";
export const skillsApi = {
/** 技能列表（%APPDATA%/WebToExeLhm/skills/*.md） */
  getSkills: () => invoke<SkillMeta[]>("get_skills"),
/** 读取技能 md 全文（拼到系统 Prompt 最前方；ext__ 前缀读外部只读技能） */
  readSkill: (name: string) => invoke<string>("read_skill", { name }),
/** 技能包内资料清单（references/scripts 等；多文件技能包按需加载） */
  listSkillAssets: (name: string) => invoke<SkillAsset[]>("list_skill_assets", { name }),
/** 读取技能包内单个资料文件（相对路径，后端只读校验防路径穿越） */
  readSkillAsset: (name: string, rel: string) =>
    invoke<string>("read_skill_asset", { name, rel }),
/** 弹出文件对话框选择技能包 zip；用户取消返回 null */
  pickSkillPackage: () => invoke<string | null>("pick_skill_package"),
/** 安装技能包：解压 zip 到 skills/<id>/（防路径穿越，同名覆盖升级） */
  installSkillPackage: (zipPath: string) =>
    invoke<SkillMeta>("install_skill_package", { zipPath }),
/** 卸载技能：删除技能包目录或散装 md（内置技能不可卸载） */
  uninstallSkill: (name: string) => invoke<void>("uninstall_skill", { name }),
/** 一键把提示词存成技能：写入 skills/prompt-<slug>/（manifest+prompt.md，同名覆盖更新） */
  savePromptSkill: (args: { idHint: string; title: string; content: string; description?: string }) =>
    invoke<SkillMeta>("save_prompt_skill", {
      idHint: args.idHint,
      title: args.title,
      content: args.content,
      description: args.description ?? "",
    }),
/** 用户关联的本地技能根目录列表（如桌面 SKILL 专家库；只读合并进技能库） */
  listSkillRoots: () => invoke<string[]>("list_skill_roots"),
/** 关联一个本地技能根目录（其下 <dir>/SKILL.md 技能包实时进技能库，绝不写回源目录） */
  addSkillRoot: (path: string) => invoke<string[]>("add_skill_root", { path }),
/** 取消关联（只删关联记录，不动源目录文件） */
  removeSkillRoot: (path: string) => invoke<string[]>("remove_skill_root", { path }),
/** Gitee 技能搜索：query 为空时后端默认搜 skill */
  searchGiteeSkills: (query: string) =>
    invoke<GiteeSkillRepo[]>("search_gitee_skills", { query }),
/** V8.0 技能仓库双源懒加载搜索：Gitee + GitHub 合并分页（page 从 1 开始） */
  searchSkillRepos: (query: string, page: number, perPage = 20) =>
    invoke<SkillRepoPage>("search_skill_repos", { query, page, perPage }),
/** 搜索源设置：Gitee 匿名搜索已要求 access_token，未配置时自动只走 GitHub/SkillsMP */
  getSearchSources: () => invoke<{ giteeToken: string }>("get_search_sources"),
  setGiteeSearchToken: (token: string) => invoke<void>("set_gitee_search_token", { token }),
/** SkillsMP 社区市场搜索（天梯第三源）：GET skillsmp.com/api/v1/skills/search，按 star 降序 */
  searchSkillsMp: (query: string, page = 1, perPage = 20) =>
    invoke<SkillRepoPage>("search_skillsmp", { query, page, perPage }),
/** GitHub 高星 MCP 搜索（只读发现，不执行仓库代码；按 Star 降序） */
  searchMcpRepos: (query: string, page = 1, perPage = 20) =>
    invoke<SkillRepoPage>("search_mcp_repos", { query, page, perPage }),
/** 从 Gitee 仓库一键安装技能包（下载 master/main.zip 后复用本地安装流程） */
  installSkillFromGitee: (owner: string, repo: string) =>
    invoke<SkillMeta>("install_skill_from_gitee", { owner, repo }),
// ---------- DSH Market（format 1 索引）技能发现（只读元数据，不执行安装） ----------
  /** DSH 插件市场分页列表（source: top-rank 精选 / index 全量；force 跳过缓存强拉） */
  dshMarketList: (opts?: { source?: string; page?: number; pageSize?: number; category?: string; force?: boolean }) =>
    invoke<DshMarketPage>("dsh_market_list", {
      source: opts?.source ?? null,
      page: opts?.page ?? null,
      pageSize: opts?.pageSize ?? null,
      category: opts?.category ?? null,
      force: opts?.force ?? null,
    }),
/** DSH 插件市场关键词搜索（后端 limit 上限 50） */
  dshMarketSearch: (query: string, opts?: { source?: string; category?: string; limit?: number }) =>
    invoke<DshPluginLite[]>("dsh_market_search", {
      query,
      source: opts?.source ?? null,
      category: opts?.category ?? null,
      limit: opts?.limit ?? null,
    }),
/** V9.6 技能大脑：子技能仓库目录元数据（gamedev/eng/shortdrama），供三仓库自动搜索 */
  skillBrainCatalog: (repos?: string[]) =>
    invoke<SubSkillMeta[]>("skill_brain_catalog", { repos: repos ?? null }),
/** DSH 单插件详情（含全部版本；source 缺省先 top-rank 后全量 index 兜底） */
  dshMarketDetail: (name: string, source?: string) =>
    invoke<DshPluginDetail>("dsh_market_detail", { name, source: source ?? null }),
// ---------- 插件系统（docs/plugin-contract.md §3.1） ----------
  /** 枚举已安装插件清单 */
  getPlugins: () => invoke<PluginInfo[]>("get_plugins"),
/** G13 插件冒烟自检：所有已装插件 → ok / needs_fix / unknown */
  probePlugins: () => invoke<PluginProbeInfo[]>("probe_all_plugins"),
/** G13 单个插件自检 */
  probePlugin: (id: string) => invoke<PluginProbeInfo>("probe_plugin", { id }),
/** 安装/更新插件（zip 包）；allowOverwrite 允许同名覆盖升级 */
  installPluginZip: (archivePath: string, allowOverwrite = true) =>
    invoke<PluginInfo>("install_plugin_zip", { archivePath, allowOverwrite }),
/** 从 URL 下载并安装/更新插件（http/https，复用 install_zip_to 防 Zip Slip）；fileName 可选（仅取扩展名） */
  installPluginFromUrl: (url: string, fileName?: string) =>
    invoke<PluginInfo>("install_plugin_from_url", { url, fileName: fileName ?? null }),
/** 切换插件启用/禁用（契约状态机） */
  togglePlugin: (id: string, enable: boolean) =>
    invoke<void>("toggle_plugin", { id, enable }),
/** 调用插件方法（JSON-RPC over stdio；流式增量经 plugin://stream 回调，契约 §3.1） */
  callPluginMethod: (params: CallPluginParams) =>
    invoke<CallPluginResult>("call_plugin_method", { params }),
/** 卸载插件；purgeData=true 整目录删除，false 保留插件内 data/（契约 §3.1） */
  uninstallPlugin: (pluginId: string, purgeData = false) =>
    invoke<void>("uninstall_plugin", { pluginId, purgeData }),
/** 读取单插件详情（元数据 + 运行状态，契约 §3.1） */
  getPluginDetail: (pluginId: string) =>
    invoke<PluginInfo>("get_plugin_detail", { pluginId }),
/**
   * 一键网页转插件：前端 extractDom 抓到的 DOM → 后端生成符合契约的插件
   * （plugin.json + index.mjs + dom.html + .contract.json → zip → install_zip_to 安装），
   * 返回安装后的插件清单项（契约 §3.3）。
   */
  webToPlugin: (dom: string, name?: string) =>
    invoke<PluginInfo>("web_to_plugin", { dom, name: name ?? null }),
/**
   * 一键本地 EXE 转插件：复制 exe 到 plugins/<id>/bin/ + 生成符合契约的插件
   * （type=skill|toolchain，get_system_prompt 让主脑感知 + runExe 调用 exe），返回 PluginInfo。
   */
  exeToPlugin: (opts: {
    exePath: string;
    name?: string;
    description?: string;
    exeArgs?: string;
    toolType?: "skill" | "toolchain";
    /** V6.5 GUI 插件：交互类型（cli/gui），GUI 程序未指定时自动升级 gui */
    interactionType?: "cli" | "gui";
    /** V6.5 GUI 插件：启动参数模板（如 `--input {input} --output {output}`） */
    exeArgsTemplate?: string;
    /** V6.5 GUI 插件：产物联动检查清单 */
    outputFiles?: string[];
  }) =>
    invoke<PluginInfo>("exe_to_plugin", {
      exePath: opts.exePath,
      name: opts.name ?? null,
      description: opts.description ?? null,
      exeArgs: opts.exeArgs ?? null,
      toolType: opts.toolType ?? null,
      interactionType: opts.interactionType ?? null,
      exeArgsTemplate: opts.exeArgsTemplate ?? null,
      outputFiles: opts.outputFiles ?? null,
    }),
/**
   * V8.0 Agent Reach · 一键 API/MCP 转插件：填 API 地址（rest）或 MCP 启动命令（mcp），
   * 平台自动生成 plugin.json（type=api + apiKind + endpoint + credentialRef）+ index.mjs 适配器。
   * apiKey 非空时后端 DPAPI 加密落盘到 secrets/<id>.bin，plugin.json 只留引用，绝不明文。
   * 返回安装后的 PluginInfo（type="api"）。
   */
  apiToPlugin: (opts: {
    endpoint: string;
    apiKind?: "rest" | "mcp";
    name?: string;
    description?: string;
    apiKey?: string;
    /** L7 防线三：DSH 市场候选风险标签（risk-*），后端标红拒绝高危接入 */
    riskLabels?: string[];
  }) =>
    invoke<PluginInfo>("api_to_plugin", {
      endpoint: opts.endpoint,
      apiKind: opts.apiKind ?? "rest",
      name: opts.name ?? null,
      description: opts.description ?? null,
      apiKey: opts.apiKey ?? null,
      riskLabels: opts.riskLabels ?? null,
    }),
// ---- V8.2 核心 MCP 推荐（内置预设：codegraph / Graphify）----
  /** 内置预设清单（编译期硬编码，离线可用） */
  mcpPresets: () =>
    invoke<
      {
        id: string;
        name: string;
        summary: string;
        command: string;
        requires: string[];
        homepage: string;
        sample: string;
      }[]
    >("mcp_presets"),
/** 前置依赖探测（node / npx / uv 是否可用） */
  mcpPresetPrecheck: (presetId: string) =>
    invoke<{ id: string; ok: boolean; missing: string[]; detail: string; command: string }>(
      "mcp_preset_precheck",
      { presetId },
    ),
/** 【一键接入】：生成平台原生 MCP 插件（幂等，入 plugins 目录） */
  mcpPresetInstall: (presetId: string) =>
    invoke<{
      ok: boolean;
      pluginId: string;
      name: string;
      command: string;
      visible: boolean;
      precheck: { ok: boolean; missing: string[]; detail: string };
    }>("mcp_preset_install", { presetId }),
/** 跑一次预设命令（【立刻分析本项目】/ 主脑 mcp_run 共用） */
  mcpPresetRun: (opts: { presetId: string; args?: string; cwd?: string; timeoutMs?: number }) =>
    invoke<{
      ok: boolean;
      code: number | null;
      ms: number;
      cwd: string;
      command: string;
      stdout: string;
      stderr: string;
    }>("mcp_preset_run", {
      presetId: opts.presetId,
      args: opts.args ?? "",
      cwd: opts.cwd ?? null,
      timeoutMs: opts.timeoutMs ?? null,
    }),
/**
   * 【立刻分析本项目】：建索引 → 统计 → 检索入口，一次拿回真实输出。
   * 与 mcpPresetRun 的区别是它做的是产品动作（会自动补索引、空结果给英文提示）。
   */
  mcpPresetAnalyze: (opts: { presetId: string; query?: string; cwd?: string; timeoutMs?: number }) =>
    invoke<{
      ok: boolean;
      preset: string;
      name: string;
      cwd: string;
      log: string;
      output: string;
      steps: Array<Record<string, unknown>>;
    }>("mcp_preset_analyze", {
      presetId: opts.presetId,
      query: opts.query ?? null,
      cwd: opts.cwd ?? null,
      timeoutMs: opts.timeoutMs ?? null,
    }),
/** V9.0 MCP Hub：统一编目（已安装服务 + 内置未安装预设） */
  mcpHubServers: () =>
    invoke<
      Array<{
        id: string;
        name: string;
        description: string;
        endpoint: string;
        installed: boolean;
        enabled: boolean;
        tools: McpToolInfo[];
        toolCount: number;
        error?: string | null;
        /** 用户注册的外部自定义 MCP（可删除） */
        custom?: boolean;
      }>
    >("mcp_hub_servers"),
/** V9.0 MCP Hub：扫描某个服务的 tools/list */
  mcpHubTools: (serverId: string) => invoke<McpToolInfo[]>("mcp_hub_tools", { serverId }),
/** V9.0 MCP Hub：按工具名自动路由到对应 MCP 服务并 tools/call */
  mcpHubRoute: (opts: { tool: string; arguments?: Record<string, unknown>; serverId?: string }) =>
    invoke<{
      serverId: string;
      serverName: string;
      tool: string;
      result: Record<string, unknown>;
      ms: number;
    }>("mcp_hub_route", {
      tool: opts.tool,
      arguments: opts.arguments ?? null,
      serverId: opts.serverId ?? null,
    }),
/** V9.0 MCP Hub：一键挂载内置预设并预取工具 */
  mcpHubMount: (presetId: string) => invoke<Record<string, unknown>>("mcp_hub_mount", { presetId }),
/** V9.0 MCP Hub：注册自定义外部 MCP Server（命令 + 参数 + 环境变量） */
  mcpHubCustomAdd: (opts: {
    name: string;
    command: string;
    args?: string[];
    env?: Record<string, string>;
    description?: string;
  }) =>
    invoke<{ id: string; name: string; command: string; args: string[]; env: Record<string, string> }>(
      "mcp_hub_custom_add",
      {
        name: opts.name,
        command: opts.command,
        args: opts.args ?? [],
        env: opts.env ?? {},
        description: opts.description ?? "",
      },
    ),
/** V9.0 MCP Hub：删除自定义外部 MCP Server（含插件目录与记录） */
  mcpHubCustomRemove: (serverId: string) =>
    invoke<void>("mcp_hub_custom_remove", { serverId }),
/** V9.1 OpenMotion 外部引擎：状态探测（不启动进程） */
  openmotionStatus: () => invoke<OpenMotionStatus>("openmotion_status"),
/** V9.1 OpenMotion：一键接入（缺源码自动 clone → npm ci → 构建 → 启动 → 挂载） */
  openmotionInstall: () => invoke<OpenMotionStatus>("openmotion_install"),
/** V9.1 OpenMotion：指定源码目录 */
  openmotionSetRoot: (root: string) => invoke<OpenMotionStatus>("openmotion_set_root", { root }),
/** V9.1 OpenMotion：后台启动本地服务 */
  openmotionStart: () => invoke<OpenMotionStatus>("openmotion_start"),
/** V9.1 OpenMotion：停止本地服务 */
  openmotionStop: () => invoke<OpenMotionStatus>("openmotion_stop"),
/** V9.1 OpenMotion：挂载为 MCP 工具源 */
  openmotionMount: () => invoke<OpenMotionStatus>("openmotion_mount"),
/** V9.1 OpenMotion：卸载工具源 */
  openmotionUnmount: () => invoke<OpenMotionStatus>("openmotion_unmount"),
/** V9.1 OpenMotion：引擎日志尾部 */
  openmotionLogTail: (lines?: number) => invoke<string>("openmotion_log_tail", { lines }),
/**
   * V8.0 能力缺口自主补全：GitHub 搜索（Star 排序）→ 顶部仓库 README → 免费 LLM 评估。
   * 评估通过返回 status=awaiting（前端黄卡【允许/拒绝】），评估不通过报错。
   */
  scavengeSkill: (keyword: string) =>
    invoke<
      | {
          status: "awaiting";
          keyword: string;
          repo: {
            fullName: string;
            htmlUrl: string;
            stars: number;
            description: string;
            defaultBranch: string;
            readmeExcerpt: string;
            reason: string;
          };
        }
    >("scavenge_skill", { keyword }),
/** V8.0 用户点【允许并安装】后：下载 + 安全扫描 + 契约 + 热重载，返回 PluginInfo */
  confirmScavengeSkill: (repoUrl: string, keyword: string) =>
    invoke<PluginInfo>("confirm_scavenge_skill", { repoUrl, keyword }),
/**
   * Self-Improving 级别二 · 技能自组装：把主脑最近一次复杂任务中成功执行的
   * 工具调用序列（JSON-RPC 式调用）打包成一个可复用的 .js 技能插件。
   * 返回组装后的 PluginInfo（type=skill，主脑经 getSystemPrompt 感知）。
   */
  assembleComboSkill: (opts: {
    name: string;
    description?: string;
    requirement?: string;
    steps: ComboStep[];
  }) =>
    invoke<PluginInfo>("assemble_combo_skill", {
      name: opts.name,
      description: opts.description ?? "",
      requirement: opts.requirement ?? "",
      steps: opts.steps,
    }),
  /** fresh=true：新任务首条需求，先让网页开新对话（隔离上一轮上下文）。修复/重发传 false。 */
  sendWebPrompt: (text: string, fresh = false) =>
    invoke<{ ok: boolean; mode?: "direct" | "file"; chars?: number; parts?: number; file?: string }>(
      "send_web_prompt",
      { text, fresh },
    ),
/** 副脑 RPA 代发：结果经 web-ai-brain-reply 事件回传 */
  sendWebBrainPrompt: (prompt: string, timeoutMs?: number) =>
    invoke<{ ok: boolean }>("send_web_brain_prompt", { prompt, timeoutMs }),
/** Skill 天梯热榜 · 随包内置榜单：读 resources/skill-rank.json（编译期内嵌，离线可用、零网络等待） */
  readBuiltinSkillRank: () => invoke<FetchUrlResult>("read_builtin_skill_rank"),
/** V8.0 生态王牌：prompts.chat 提示词库搜索（MCP 远程 HTTP 端点，无需 key、零体积增量）。
   *  纯 HTTP 无状态 JSON-RPC tools/call；limit 默认 10 上限 50；type/category/tag/cursor 可选。 */
  promptSearch: (args: {
    query: string;
    limit?: number;
    promptType?: string;
    category?: string;
    tag?: string;
    cursor?: string;
  }) =>
    invoke<PromptSearchResult>("prompt_search", {
      query: args.query,
      limit: args.limit ?? 10,
      promptType: args.promptType ?? null,
      category: args.category ?? null,
      tag: args.tag ?? null,
      cursor: args.cursor ?? null,
    }),
/** 拉取单条提示词全文（MCP get_prompt）：搜索只回预览，存技能必须拿全文。
   *  slug 优先、id 兜底；失败 ok=false，前端降级用 contentPreview。 */
  promptGet: (args: { slug: string; id?: string }) =>
    invoke<PromptGetResult>("prompt_get", { slug: args.slug, id: args.id ?? null }),
/** 需求路由：后端保证不抛错，副大脑不可用时按本地关键词兜底 */
  routePrompt: (requirement: string) =>
    invoke<RouteResult>("route_prompt", { requirement }),
// ---------- L7 工具生态 · Skill 天梯一键译中文 ----------
  /** 批量把榜单条目（key/name/desc）交给免 Key 免费池译成简体中文；
   *  后端任何失败都原样回退英文，绝不阻塞/破坏榜单展示。 */
  skillTranslate: (items: { key: string; name: string; desc: string }[]) =>
    invoke<{ key: string; name: string; desc: string }[]>("skill_translate", { items }),
};
