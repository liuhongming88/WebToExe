// 能力关注点裁决（Capability Concern Adjudication）——平台自研，功能级借鉴，无外部印记。
//
// 目的：把「多个来源（内建工具 / 插件工具 / MCP 工具 / 技能）可能对同一个关注点提供重叠实现」
// 这件事，用「关注点唯一 owner」规则在代码层拦下来，而不是靠自觉不打架。
//
// 三条铁律（代码强制）：
// 1. 同名工具只保留一个：优先级 builtin > plugin > mcp > extra；
// 2. 一个关注点只允许一个 owner 工具：第二个声明同一关注点的工具视为冲突，只记录、不接管；
// 3. 未在 TOOL_CONCERN 登记的工具也可用，但会被标 unknown，不占关注点 owner 位。

/** 工具 → 关注点元信息（关注点 + 中文名 + 是否写操作）。 */
export interface ConcernMeta {
  concern: string;
  label: string;
  write?: boolean;
}

/**
 * 平台内建工具的关注点登记表。
 * 每个工具声明「它服务于哪个关注点」；关注点唯一 owner 的裁决在 `adjudicateCatalog`。
 * 新增工具必须先在这里认领关注点，否则被视为未归类（unknown，不占 owner 位）。
 */
export const TOOL_CONCERN: Record<string, ConcernMeta> = {
  open_project: { concern: "project", label: "打开项目" },
  list_dir: { concern: "explore", label: "浏览目录" },
  read_file: { concern: "read", label: "读取文件" },
  grep: { concern: "locate", label: "搜索内容" },
  syntax_check: { concern: "diagnose", label: "语法检查" },
  build: { concern: "build", label: "构建", write: true },
  apply_patch: { concern: "write", label: "批量修改", write: true },
  shell_exec: { concern: "exec", label: "执行命令", write: true },
  git_status: { concern: "vcs", label: "Git 状态" },
  git_diff: { concern: "vcs", label: "Git 差异" },
  git_log: { concern: "vcs", label: "Git 日志" },
  git_stage: { concern: "vcs-write", label: "Git 暂存", write: true },
  git_unstage: { concern: "vcs-write", label: "Git 取消暂存", write: true },
  git_commit: { concern: "vcs-write", label: "Git 提交", write: true },
  test_run: { concern: "test", label: "运行测试", write: true },
  batch_tool: { concern: "fanout", label: "批量子任务" },
  write_text: { concern: "write", label: "写文本", write: true },
  write_file: { concern: "write", label: "写文件", write: true },
  compile: { concern: "build", label: "编译", write: true },
  ask_user: { concern: "plan", label: "中途提问" },
  finish: { concern: "plan", label: "收尾" },
  web_acquire: { concern: "web", label: "抓取网页" },
  web_search: { concern: "web", label: "联网搜索" },
  everything_search: { concern: "locate", label: "全盘搜索" },
  invoke_plugin: { concern: "plugin", label: "调用插件", write: true },
  open_app: { concern: "desktop", label: "打开应用" },
  desktop_snapshot: { concern: "desktop", label: "桌面快照" },
  desktop_act: { concern: "desktop", label: "桌面动作", write: true },
  move_file: { concern: "write", label: "移动文件", write: true },
  delete_entry: { concern: "write", label: "删除条目", write: true },
  check_env: { concern: "toolchain", label: "检查环境" },
  install_env: { concern: "toolchain", label: "安装环境", write: true },
};

/** 关注点 → 唯一 owner 工具（认领位）。新增关注点必须先在此认领。 */
export const CONCERN_OWNERS: Record<string, string> = {
  project: "open_project",
  explore: "list_dir",
  read: "read_file",
  locate: "grep",
  diagnose: "syntax_check",
  build: "build",
  write: "apply_patch",
  exec: "shell_exec",
  vcs: "git_status",
  "vcs-write": "git_commit",
  test: "test_run",
  fanout: "batch_tool",
  web: "web_search",
  plan: "ask_user",
  plugin: "invoke_plugin",
  desktop: "desktop_snapshot",
  toolchain: "check_env",
};

/** 关注点中文标题（描述Catalog / 冲突提示用）。 */
export const CONCERN_TITLES: Record<string, string> = {
  project: "项目根",
  explore: "目录浏览",
  read: "文件读取",
  locate: "代码定位",
  diagnose: "语法诊断",
  build: "构建",
  write: "文件改写",
  exec: "命令执行",
  vcs: "版本只读",
  "vcs-write": "版本提交",
  test: "测试执行",
  fanout: "并行拆分",
  web: "联网只读",
  plan: "任务决策",
  plugin: "插件调用",
  desktop: "桌面自动化",
  toolchain: "工具链检测安装",
};

/** 来源优先级：builtin 最高，覆盖 plugin/mcp/extra。 */
export const SOURCE_PRIORITY: Record<string, number> = {
  builtin: 300,
  plugin: 200,
  mcp: 100,
  extra: 50,
};

export interface ToolEntry {
  name: string;
  source: string;
  priority: number;
}

export interface AdjudicationConflict {
  kind: "duplicate" | "concern";
  name: string;
  concern?: string;
  kept: string;
  dropped: string;
  note: string;
}

export interface Adjudication {
  /** 保留的工具名（去重 + 冲突裁决后）。 */
  kept: Set<string>;
  conflicts: AdjudicationConflict[];
  /** 关注点 → owner 工具名。 */
  owners: Record<string, string>;
}

/** 给工具条目打上来源优先级标签。 */
export function tagTool(entry: { name: string; source: string }): ToolEntry {
  return {
    name: entry.name,
    source: entry.source,
    priority: SOURCE_PRIORITY[entry.source] ?? 0,
  };
}

/**
 * 合并 + 裁决工具目录：
 * 1. 同名工具按优先级去重（builtin > plugin > mcp > extra），冲突记录不接管；
 * 2. 一个关注点只保留一个 owner（认领位 CONCERN_OWNERS），其余同关注点工具记为冲突。
 *
 * @param entries 各来源工具条目（内置 = builtin；插件/MCP 运行时注入）。
 * @returns 保留工具集合 + 冲突清单 + 关注点 owner 表。
 */
export function adjudicateCatalog(entries: ToolEntry[]): Adjudication {
  const byName = new Map<string, ToolEntry>();
  const conflicts: AdjudicationConflict[] = [];
  for (const entry of entries) {
    const kept = byName.get(entry.name);
    if (!kept) {
      byName.set(entry.name, entry);
      continue;
    }
    if (entry.priority > kept.priority) {
      conflicts.push({
        kind: "duplicate",
        name: entry.name,
        kept: entry.source,
        dropped: kept.source,
        note: `同名工具「${entry.name}」由 ${entry.source} 覆盖 ${kept.source}`,
      });
      byName.set(entry.name, entry);
    } else {
      conflicts.push({
        kind: "duplicate",
        name: entry.name,
        kept: kept.source,
        dropped: entry.source,
        note: `同名工具「${entry.name}」保留 ${kept.source}，丢弃 ${entry.source}`,
      });
    }
  }

  const owners: Record<string, string> = {};
  for (const entry of byName.values()) {
    const meta = TOOL_CONCERN[entry.name];
    if (!meta?.concern) continue;
    const want = CONCERN_OWNERS[meta.concern];
    if (!want) continue;
    if (entry.name === want) {
      owners[meta.concern] = entry.name;
    } else if (owners[meta.concern]) {
      conflicts.push({
        kind: "concern",
        name: entry.name,
        concern: meta.concern,
        kept: owners[meta.concern],
        dropped: entry.name,
        note: `关注点「${CONCERN_TITLES[meta.concern] || meta.concern}」已由 ${owners[meta.concern]} 负责，${entry.name} 视为重叠实现`,
      });
    } else {
      // owner 工具缺席时，由同关注点第一个工具顶上，但不改登记表
      owners[meta.concern] = entry.name;
    }
  }

  return { kept: new Set(byName.keys()), conflicts, owners };
}

/** 能力地图：给界面/日志用的一张纯文本表。 */
export function describeCatalog(catalog: {
  kept?: Set<string>;
  owners?: Record<string, string>;
  conflicts?: AdjudicationConflict[];
}): string {
  const lines = [`工具总数：${catalog.kept?.size ?? 0}`];
  for (const [concern, tool] of Object.entries(catalog.owners ?? {})) {
    lines.push(`- ${CONCERN_TITLES[concern] || concern}：${tool}`);
  }
  const conflicts = catalog.conflicts ?? [];
  if (conflicts.length) {
    lines.push(`冲突 ${conflicts.length} 项：`);
    for (const c of conflicts) lines.push(`  * ${c.note}`);
  }
  return lines.join("\n");
}

/** 审计：找出没有关注点登记、或名字为空的工具。 */
export function auditCatalog(entries: ToolEntry[]): Array<{ kind: string; name?: string; note: string }> {
  const issues: Array<{ kind: string; name?: string; note: string }> = [];
  for (const entry of entries) {
    if (!entry.name) issues.push({ kind: "nameless", note: "存在没有名字的工具定义" });
    else if (!TOOL_CONCERN[entry.name]) {
      issues.push({ kind: "unknown", name: entry.name, note: `${entry.name} 未登记关注点（不占 owner 位）` });
    }
  }
  return issues;
}
