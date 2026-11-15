// P0-3 工具注册表（Tool Registry）：把平台已经具备的本地能力（列目录 / 读文件 / 搜索 /
// 语法检查 / 构建 / 落盘）包装成带 schema 的统一工具，供 Agent Loop 以「结构化调用」使用。
//
// P0 范围：只做注册、参数校验、统一结果结构与真实执行；不接入模型 tool_calls。
// 未接入的能力（ask_user 澄清 UI）显式标记 available=false，返回结构化不可用错误，
// 绝不静默假装成功。
import { api, errMsg } from "../api/invoke";
import { setCloneTokens } from "./designTokens";
import type { TaskLanguage } from "./taskspec";
import { useDevmodeStore } from "./devmode";

export interface ToolContext {
  /** 项目根目录（绝对路径）；list_dir / read_file / grep / syntax_check / build / apply_patch 必需 */
  root?: string;
  /** 当前任务语言（决定默认构建流水线） */
  language?: TaskLanguage;
  /** 显式构建类型（cpp17 / python / web_exe / html_apk），缺省按 language 推导 */
  buildType?: string;
  /** grep 最多读取的总字节数（默认 128KB） */
  maxBytes?: number;
  /**
   * auto_install_exe 多候选确认器（UI 层注入，弹窗让用户选一个）。
   * 返回所选 exe 绝对路径，或 null 表示用户取消。缺省时该工具返回
   * `{ status: "needs_choice", candidates }` 交由调用方自行处理。
   */
  chooseAutoInstallTarget?: (
    keyword: string,
    candidates: Array<{ path: string; name: string }>,
  ) => Promise<string | null>;
  /** 长耗时工具的进度回调（UI 层注入，推送进度气泡到主脑面板 / 左栏日志） */
  onProgress?: (message: string) => void;
}

export interface ToolArgSpec {
  type: "string" | "number" | "boolean";
  description: string;
  required?: boolean;
}

export interface ToolSpec {
  name: string;
  description: string;
  args: Record<string, ToolArgSpec>;
  /** false = 平台尚未接入（调用会返回 TOOL_UNAVAILABLE） */
  available: boolean;
}

export interface ToolCall {
  name: string;
  args?: Record<string, unknown>;
}

export type ToolErrorCode = "TOOL_NOT_FOUND" | "TOOL_UNAVAILABLE" | "BAD_ARGS" | "EXEC_FAILED";

export interface ToolResult {
  ok: boolean;
  tool: string;
  data?: unknown;
  error?: { code: ToolErrorCode; message: string };
  elapsedMs: number;
}

type Executor = (args: Record<string, unknown>, ctx: ToolContext) => Promise<unknown>;

interface RegisteredTool {
  spec: ToolSpec;
  run: Executor;
}

const SOURCE_RE = /\.(cpp|cc|cxx|c|h|hpp|hh|hxx|py|html?|css|js|json|md|txt)$/i;

function needRoot(ctx: ToolContext): string {
  if (!ctx.root) throw Object.assign(new Error("缺少项目根目录（ctx.root）"), { code: "BAD_ARGS" });
  return ctx.root;
}

/** 前端兜底超时：长耗时工具（如 UI Cloner 网页抓取）超过阈值时抛可读错误，绝不无限挂起 */
async function withTimeout<T>(p: Promise<T>, ms: number, msg: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, rej) => {
    timer = setTimeout(() => rej(Object.assign(new Error(msg), { code: "EXEC_FAILED" })), ms);
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Self-Improving 级别三/四 · 源码自举工具可用性：read_self_source / apply_self_patch /
 * rollback_self_patch 受开发者模式【允许主脑修改自身源码】动态控制
 * （静态 available 不足以表达「运行时开关」）。
 */
function isToolAvailable(spec: ToolSpec): boolean {
  if (
    spec.name === "read_self_source" ||
    spec.name === "apply_self_patch" ||
    spec.name === "rollback_self_patch"
  ) {
    return useDevmodeStore().allowBrainSelfEdit;
  }
  return spec.available;
}

function str(args: Record<string, unknown>, key: string): string {
  const v = args[key];
  if (typeof v !== "string" || !v.trim()) {
    throw Object.assign(new Error(`参数 ${key} 必须是非空字符串`), { code: "BAD_ARGS" });
  }
  return v;
}

function num(args: Record<string, unknown>, key: string, fallback: number): number {
  const v = args[key];
  if (v === undefined || v === null) return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) throw Object.assign(new Error(`参数 ${key} 必须是数字`), { code: "BAD_ARGS" });
  return n;
}

/** 按语言推导构建类型（与 build.ts 的物理绝缘规则保持一致） */
function buildTypeOf(ctx: ToolContext): string {
  if (ctx.buildType) return ctx.buildType;
  if (ctx.language === "python") return "python";
  if (ctx.language === "html") return "web_exe";
  return "cpp17";
}

/**
 * 技术栈路由撕裂修复：按项目【磁盘源码】推导构建类型（物理绝缘，磁盘是唯一真相）。
 * src 有 .html → web_exe（绝不 g++）；.py → python；.cpp → cpp17。
 * argsType 显式传入时优先（模型明确指定）；读不到源码退回按语言推导。
 */
async function resolveBuildType(
  root: string,
  ctx: ToolContext,
  argsType?: unknown,
): Promise<string> {
  if (typeof argsType === "string" && argsType) return argsType;
  try {
    const bundle = await api.readProjectSources(root);
    const files = bundle.files.map((f) => f.path);
    const hasHtml = files.some((p) => /\.html?$/i.test(p));
    const hasPy = files.some((p) => /\.py$/i.test(p));
    const hasCpp = files.some((p) => /\.(cpp|cc|cxx|c)$/i.test(p));
    if (hasPy && !hasCpp) return "python";
    if (hasCpp && !hasPy) return "cpp17";
    if (hasHtml) return "web_exe";
  } catch {
    // 读不到源码就按语言推导
  }
  return buildTypeOf(ctx);
}

const registry = new Map<string, RegisteredTool>();

function register(spec: ToolSpec, run: Executor): void {
  registry.set(spec.name, { spec, run });
}

// ---------- 内置工具 ----------

register(
  {
    name: "list_dir",
    description: "列出项目内源码文件（相对路径 + 字节数），可按前缀过滤",
    args: {
      prefix: { type: "string", description: "只返回该前缀下的文件，如 src/" },
      limit: { type: "number", description: "最多返回条数，默认 200" },
    },
    available: true,
  },
  async (args, ctx) => {
    const root = needRoot(ctx);
    const prefix = typeof args.prefix === "string" ? args.prefix.replace(/\\/g, "/") : "";
    const limit = Math.max(1, Math.min(500, num(args, "limit", 200)));
    const a = await api.analyzeProject(root);
    const files = a.files
      .filter((f) => SOURCE_RE.test(f.path))
      .filter((f) => !prefix || f.path.startsWith(prefix))
      .slice(0, limit)
      .map((f) => ({ path: f.path, bytes: f.bytes }));
    return { files, totalBytes: a.totalBytes };
  },
);

register(
  {
    name: "read_file",
    description: "读取项目内单个文件的完整源码（后端白名单校验，越界拒绝）",
    args: { path: { type: "string", description: "项目内相对路径，如 src/main.cpp", required: true } },
    available: true,
  },
  async (args, ctx) => {
    const root = needRoot(ctx);
    const path = str(args, "path");
    const bundle = await api.readProjectFiles(root, [path]);
    const file = bundle.files[0];
    if (!file) throw new Error(`文件未找到或不可读：${path}`);
    return { path: file.path, code: file.code, bytes: file.bytes, truncated: bundle.truncated };
  },
);

register(
  {
    name: "grep",
    description: "在项目源码中按正则搜索，返回命中行（受 maxBytes 预算限制）",
    args: {
      pattern: { type: "string", description: "JavaScript 正则，如 WinMain|main\\s*\\(", required: true },
      prefix: { type: "string", description: "只搜索该前缀下的文件" },
      maxResults: { type: "number", description: "最多命中行数，默认 40" },
    },
    available: true,
  },
  async (args, ctx) => {
    const root = needRoot(ctx);
    const patternText = str(args, "pattern");
    let re: RegExp;
    try {
      re = new RegExp(patternText, "i");
    } catch {
      throw Object.assign(new Error(`正则语法错误：${patternText}`), { code: "BAD_ARGS" });
    }
    const prefix = typeof args.prefix === "string" ? args.prefix.replace(/\\/g, "/") : "";
    const maxResults = Math.max(1, Math.min(200, num(args, "maxResults", 40)));
    const budget = Math.max(8 * 1024, Math.min(512 * 1024, ctx.maxBytes ?? 128 * 1024));
    const a = await api.analyzeProject(root);
    const targets = a.files
      .filter((f) => SOURCE_RE.test(f.path))
      .filter((f) => !prefix || f.path.startsWith(prefix))
      .sort((x, y) => x.bytes - y.bytes);
    const hits: Array<{ path: string; line: number; text: string }> = [];
    let used = 0;
    for (const f of targets) {
      if (used >= budget || hits.length >= maxResults) break;
      used += f.bytes;
      const bundle = await api.readProjectFiles(root, [f.path]);
      const code = bundle.files[0]?.code ?? "";
      const lines = code.split(/\r?\n/);
      for (let i = 0; i < lines.length && hits.length < maxResults; i++) {
        if (re.test(lines[i])) hits.push({ path: f.path, line: i + 1, text: lines[i].trim().slice(0, 200) });
      }
    }
    return { pattern: patternText, hits, scannedBytes: used, truncated: used >= budget };
  },
);

register(
  {
    name: "syntax_check",
    description: "对项目 C++ 源文件执行 g++ -fsyntax-only 快检，返回每文件错误行",
    args: {},
    available: true,
  },
  async (_args, ctx) => {
    const root = needRoot(ctx);
    return api.syntaxCheck(root);
  },
);

register(
  {
    name: "build",
    description: "触发本地构建（cpp17 / python / web_exe / html_apk），返回 buildId",
    args: {
      type: { type: "string", description: "构建类型，缺省按当前语言推导" },
      outputDir: { type: "string", description: "产物目录（可选）" },
    },
    available: true,
  },
  async (args, ctx) => {
    const root = needRoot(ctx);
    const type = await resolveBuildType(root, ctx, args.type);
    const outputDir = typeof args.outputDir === "string" && args.outputDir ? args.outputDir : undefined;
    return api.startBuild(root, type, outputDir);
  },
);

/** 按语言推导入口文件（与 write_code 的落盘规则一致） */
function entryRelPath(ctx: ToolContext): string {
  if (ctx.language === "python") return "src/main.py";
  if (ctx.language === "html") return "src/index.html";
  return "src/main.cpp";
}

register(
  {
    name: "apply_patch",
    description:
      "修改项目源码：提交 SEARCH/REPLACE 补丁块（Rust 端精确/归一化/忽略空白三级匹配，全有或全无）；无法用补丁表达时才传完整 code 走整份重写兜底",
    args: {
      patch: { type: "string", description: "一个或多个 SEARCH/REPLACE 补丁块（与 code 二选一）" },
      path: { type: "string", description: "目标文件相对路径；缺省按语言推导入口文件" },
      code: { type: "string", description: "完整源码（仅当补丁不可行时使用）" },
    },
    available: true,
  },
  async (args, ctx) => {
    const root = needRoot(ctx);
    const patchText = typeof args.patch === "string" ? args.patch : "";
    if (patchText.trim()) {
      const relPath =
        typeof args.path === "string" && args.path.trim() ? args.path.trim() : entryRelPath(ctx);
      const r = await api.applySearchReplace(root, relPath, patchText);
      if (!r.ok) {
        const f = r.failures[0];
        // 结构化抛回：Agent 循环会当作一次工具失败并打回 AI 重写补丁
        throw Object.assign(
          new Error(
            `补丁未应用（${f?.code ?? "NOT_FOUND"}）：${f?.message ?? "未命中"}`,
          ),
          { code: "EXEC_FAILED", failureCode: f?.code, failures: r.failures, path: relPath },
        );
      }
      return {
        entryPath: relPath,
        mode: "patch",
        applied: r.applied,
        ok: true,
        newCode: r.newCode,
      };
    }
    const code = typeof args.code === "string" ? args.code : "";
    if (code.trim().length < 20) throw Object.assign(new Error("code 太短，疑似片段"), { code: "BAD_ARGS" });
    const r = await api.writeCode(root, code, ctx.language);
    return { entryPath: r.entryPath, mode: "full", files: r.files, fixes: r.fixes ?? [] };
  },
);

register(
  {
    name: "write_file",
    description:
      "完整重写项目入口源码（整份落盘，旧文件自动备份）。用于「整体重写整个文件」；" +
      "只改局部请优先用 apply_patch 提交 SEARCH/REPLACE 补丁（成本更低且保留用户手工改动）。" +
      "写完必须用 compile 触发本地构建验证。",
    args: {
      code: { type: "string", description: "完整源码内容", required: true },
      path: { type: "string", description: "目标文件相对路径；缺省按当前语言推导入口文件" },
      language: { type: "string", description: "覆盖语言推导（cpp / python / html）" },
    },
    available: true,
  },
  async (args, ctx) => {
    const root = needRoot(ctx);
    const code = str(args, "code");
    const lang =
      typeof args.language === "string" && args.language
        ? (args.language as "cpp" | "python" | "html")
        : ctx.language;
    const r = await api.writeCode(root, code, lang);
    return {
      entryPath: r.entryPath,
      mode: "write_file",
      files: r.files,
      fixes: r.fixes ?? [],
      backup: r.backup,
    };
  },
);

// ---------------------------------------------------------------------------
// Self-Improving 级别三 · 源码自举（允许主脑修改 WebToExeLhm 自身源码）
// ---------------------------------------------------------------------------
// 仅在开发者模式【允许主脑修改自身源码】开启时可用（toolSchemasForModel/executeTool
// 按 isToolAvailable 动态过滤）。源码自举 = 高危：apply_self_patch 只支持精确补丁
// 模式（SEARCH/REPLACE），拒绝整文件覆盖——防止主脑失控把自身源码写坏。
// 复用 app::source_root 定位源码根；read/apply 走既有后端命令（白名单校验）。

/** 定位平台自身源码根（源码自举专用）；已安装发行版无源码 → 抛结构化错误 */
async function selfSourceRoot(): Promise<string> {
  const root = await api.getSelfSourceRoot();
  if (!root) {
    throw Object.assign(
      new Error("未定位到 WebToExeLhm 源码根（当前是已安装发行版，无源码可自举）"),
      { code: "EXEC_FAILED" },
    );
  }
  return root;
}

register(
  {
    name: "read_self_source",
    description:
      "读取 WebToExeLhm 平台自身源码（源码自举专用，需开发者模式开启【允许主脑修改自身源码】）",
    args: {
      path: { type: "string", description: "源码根内相对路径，如 app/src-tauri/src/memory.rs", required: true },
    },
    available: true,
  },
  async (args) => {
    const root = await selfSourceRoot();
    const path = str(args, "path");
    const bundle = await api.readProjectFiles(root, [path]);
    const file = bundle.files[0];
    if (!file) throw new Error(`源码文件未找到或不可读：${path}`);
    return { path: file.path, code: file.code, bytes: file.bytes, truncated: bundle.truncated };
  },
);

register(
  {
    name: "apply_self_patch",
    description:
      "修改 WebToExeLhm 平台自身源码（源码自举专用，需开发者模式开启【允许主脑修改自身源码】）。" +
      "仅支持 SEARCH/REPLACE 精确补丁，拒绝整文件覆盖。前端改动热重载，Rust 改动需重启生效。",
    args: {
      patch: { type: "string", description: "一个或多个 SEARCH/REPLACE 补丁块（必填，无整写）", required: true },
      path: { type: "string", description: "源码根内相对路径，如 app/src-tauri/src/memory.rs", required: true },
    },
    available: true,
  },
  async (args) => {
    const root = await selfSourceRoot();
    const patchText = str(args, "patch");
    const relPath = str(args, "path");
    // 源码自举只允许补丁，拒绝整文件 code 覆盖（防写坏自身源码）
    if (typeof args.code === "string" && args.code.trim()) {
      throw Object.assign(
        new Error("源码自举禁止整文件覆盖（code）——请用 SEARCH/REPLACE 精确补丁"),
        { code: "BAD_ARGS" },
      );
    }
    // 源码自举走自举沙箱：写入前快照原始内容，改坏可用 rollback_self_patch 一键还原。
    const r = await api.applySearchReplace(root, relPath, patchText, true);
    if (!r.ok) {
      const f = r.failures[0];
      throw Object.assign(
        new Error(`补丁未应用（${f?.code ?? "NOT_FOUND"}）：${f?.message ?? "未命中"}`),
        { code: "EXEC_FAILED", failureCode: f?.code, failures: r.failures, path: relPath },
      );
    }
    return {
      entryPath: relPath,
      mode: "patch",
      applied: r.applied,
      ok: true,
      newCode: r.newCode,
      // 源码自举标注：前端改动热重载 / Rust 改动需重启
      selfUpdateHint: /\.(rs)$/i.test(relPath) ? "Rust 改动需重启 tauri 生效" : "前端改动热重载",
    };
  },
);

register(
  {
    name: "rollback_self_patch",
    description:
      "自举沙箱：把平台自身源码文件还原到最近一次自改前的快照（apply_self_patch 已自动快照）。" +
      "改坏自身源码时一键撤销；还原后该文件的历史快照被清空。仅源码自举域可用。",
    args: {
      path: { type: "string", description: "源码根内相对路径，如 app/src-tauri/src/memory.rs", required: true },
    },
    available: true,
  },
  async (args) => {
    const root = await selfSourceRoot();
    const relPath = str(args, "path");
    const r = await api.rollbackSelfPatch(root, relPath);
    return {
      ok: r.ok,
      path: r.path,
      restoredBytes: r.restoredBytes,
      selfUpdateHint: /\.(rs)$/i.test(relPath) ? "Rust 改动需重启 tauri 生效" : "前端改动热重载",
    };
  },
);

register(
  {
    name: "compile",
    description:
      "触发本地构建（cpp17 / python / web_exe / html_apk），返回 buildId。" +
      "编译失败会返回结构化错误（含编译器输出），需修复（apply_patch / write_file）后再调用；" +
      "成功后再调用 finish 收尾。",
    args: {
      type: { type: "string", description: "构建类型，缺省按当前语言推导" },
      outputDir: { type: "string", description: "产物目录（可选）" },
    },
    available: true,
  },
  async (args, ctx) => {
    const root = needRoot(ctx);
    const type = await resolveBuildType(root, ctx, args.type);
    const outputDir = typeof args.outputDir === "string" && args.outputDir ? args.outputDir : undefined;
    return api.startBuild(root, type, outputDir);
  },
);

register(
  {
    name: "ask_user",
    description: "向用户澄清需求（P0 尚未接入澄清 UI，调用会返回 TOOL_UNAVAILABLE）",
    args: { question: { type: "string", description: "要问用户的问题", required: true } },
    available: false,
  },
  async () => {
    throw Object.assign(new Error("ask_user 尚未接入澄清 UI（P0 仅注册）"), {
      code: "TOOL_UNAVAILABLE",
    });
  },
);

register(
  {
    name: "finish",
    description: "结束当前 Agent Loop，并给出总结",
    args: { summary: { type: "string", description: "本轮完成情况" } },
    available: true,
  },
  async (args) => ({ summary: typeof args.summary === "string" ? args.summary : "完成" }),
);

register(
  {
    name: "auto_install_exe",
    description:
      "万物皆可插件（Auto-Scavenge）：按关键字搜索本机已安装的可执行程序（常用目录 + PATH 兜底），" +
      "唯一命中则直接封装为 skill 插件并刷新插件列表；多个命中返回候选（调用方注入确认器弹窗让用户选）；" +
      "零命中报错。封装成功后主脑下一轮即可通过 load_tool 加载该插件的完整手册。",
    args: {
      keyword: { type: "string", description: "搜索关键字，如 Trae / node / ffmpeg", required: true },
    },
    available: true,
  },
  async (args, ctx) => {
    const keyword = str(args, "keyword");
    ctx.onProgress?.(`万物皆可插件：正在搜索本机的「${keyword}」…`);
    const r = await api.autoInstallExe(keyword);
    if (r.status === "installed") {
      ctx.onProgress?.(`万物皆可插件：已将「${r.info.name}」封装为插件并刷新扩展中心`);
      return { status: "installed", info: r.info };
    }
    // 多候选：UI 层注入的确认器弹窗让用户选一个；无注入则返回候选交调用方处理。
    ctx.onProgress?.(`万物皆可插件：发现 ${r.candidates.length} 个候选，请用户确认`);
    if (ctx.chooseAutoInstallTarget) {
      const chosen = await ctx.chooseAutoInstallTarget(r.keyword, r.candidates);
      if (!chosen) {
        ctx.onProgress?.("万物皆可插件：用户取消选择，未封装任何程序");
        throw Object.assign(new Error("用户取消选择，未封装任何程序"), { code: "EXEC_FAILED" });
      }
      const info = await api.confirmAutoInstall(chosen);
      ctx.onProgress?.(`万物皆可插件：已将「${info.name}」封装为插件并刷新扩展中心`);
      return { status: "installed", info };
    }
    return { status: "needs_choice", keyword: r.keyword, candidates: r.candidates };
  },
);

register(
  {
    name: "scavenge_skill",
    description:
      "V8.0 能力缺口自主补全：按关键字搜索 GitHub 开源工具（Star 排序），免费 LLM 评估 README，" +
      "确认 CLI 可调用后请示用户【允许并安装】；安装 + 热重载后返回，主脑继续原任务。" +
      "用于「主脑缺某能力」时自动搬救兵。",
    args: {
      keyword: { type: "string", description: "能力缺口关键字，如 video to gif cli", required: true },
      task: { type: "string", description: "当前受阻任务描述（安装后恢复上下文）" },
    },
    available: true,
  },
  async (args, ctx) => {
    const keyword = str(args, "keyword");
    const task = typeof args.task === "string" && args.task.trim() ? args.task.trim() : "";
    ctx.onProgress?.(`能力缺口补全：搜索 GitHub「${keyword}」…`);
    const r = await api.scavengeSkill(keyword);
    // 评估通过 → 交 UI 层黄卡【允许/拒绝】；安装后经 resumeAfterInstall 恢复任务。
    ctx.onProgress?.(`能力缺口补全：找到「${r.repo.fullName}」(${r.repo.stars}⭐)，等待用户确认`);
    return { status: "awaiting", keyword: r.keyword, repo: r.repo, task };
  },
);

register(
  {
    name: "prompt_search",
    description:
      "V8.0 生态王牌：从 prompts.chat 提示词库按关键字搜索现成 AI 提示词（社区 CC0 公共领域，可商用）。" +
      "用于「找一份别人写好的 X 提示词」——返回标题/简介/作者/分类/标签/内容预览，附资源链接。" +
      "取完整模板请用 get_prompt 按 id 获取（支持 ${变量} 替换）。纯 HTTP 无状态，零体积增量。",
    args: {
      query: { type: "string", description: "搜索关键字，如 code review / landing page", required: true },
      limit: { type: "number", description: "最多返回条数，默认 10，上限 50" },
      type: { type: "string", description: "过滤类型：TEXT / STRUCTURED / IMAGE / VIDEO / AUDIO" },
      category: { type: "string", description: "过滤分类 slug，如 coding / marketing" },
      tag: { type: "string", description: "过滤标签 slug，如 chatgpt / writing" },
      cursor: { type: "string", description: "可选：分页游标（传上次结果 nextCursor 取下一页）" },
    },
    available: true,
  },
  async (args) => {
    const query = str(args, "query");
    const limit = Math.max(1, Math.min(50, num(args, "limit", 10)));
    const optional = (k: string): string | undefined =>
      typeof args[k] === "string" && (args[k] as string).trim()
        ? (args[k] as string).trim()
        : undefined;
    const r = await api.promptSearch({
      query,
      limit,
      promptType: optional("type"),
      category: optional("category"),
      tag: optional("tag"),
      cursor: optional("cursor"),
    });
    if (!r.ok) {
      throw Object.assign(new Error(r.error ?? "prompts.chat 搜索失败"), { code: "EXEC_FAILED" });
    }
    return {
      query: r.query,
      count: r.count,
      elapsedMs: r.elapsedMs,
      nextCursor: r.nextCursor ?? null,
      prompts: r.prompts.map((p) => ({
        id: p.id,
        title: p.title,
        type: p.type,
        author: p.author,
        category: p.category ?? null,
        tags: p.tags,
        description: p.description ?? "",
        contentPreview: p.contentPreview ?? "",
        link: p.link ?? null,
      })),
    };
  },
);

register(
  {
    name: "open_app",
    description:
      "OS 级：打开外部应用（浏览器 / 编辑器 / 系统应用白名单，或项目/用户目录内的可执行文件）。" +
      "用于「打开浏览器搜一下天气」「用记事本打开配置」等场景；沙箱内直接 spawn，无 shell 展开。",
    args: {
      target: { type: "string", description: "应用名（chrome/msedge/notepad/explorer 等）或可执行文件绝对路径", required: true },
      args: { type: "string", description: "可选启动参数，空格分隔，如 `https://example.com`" },
    },
    available: true,
  },
  async (args, ctx) => {
    const target = str(args, "target");
    const argsText = typeof args.args === "string" && args.args.trim() ? args.args.trim() : "";
    const extra = argsText ? argsText.split(/\s+/).filter(Boolean) : undefined;
    return api.osOpenApp(target, extra, ctx.root);
  },
);

register(
  {
    name: "move_file",
    description:
      "OS 级：跨盘符/同盘移动或重命名文件。铁律：全路径拦截——只允许在项目根 / 用户目录 / 临时目录内，" +
      "禁止触碰 C 盘系统目录与项目骨架（.wte / src / build / dist / target）。移动前须先用 list_dir 核对源与目标。",
    args: {
      src: { type: "string", description: "源文件绝对路径（在允许范围内）", required: true },
      dst: { type: "string", description: "目标路径（含新文件名，在允许范围内）", required: true },
    },
    available: true,
  },
  async (args, ctx) => {
    const src = str(args, "src");
    const dst = str(args, "dst");
    return api.osMoveFile(src, dst, ctx.root);
  },
);

register(
  {
    name: "delete_entry",
    description:
      "OS 级：删除文件或目录。安全铁律（双重强制）：① 必须先 list_dir 确认目标存在；" +
      "② 必须传 confirm: true 才真正执行，否则只返回 preview（将删条目数）供核对；" +
      "删除目录需 recursive: true。禁止删除系统目录与项目骨架。",
    args: {
      path: { type: "string", description: "目标绝对路径（在允许范围内）", required: true },
      confirm: { type: "boolean", description: "确认删除（false 只返回预览不删除）", required: true },
      recursive: { type: "boolean", description: "删除目录时置 true（单文件忽略）" },
    },
    available: true,
  },
  async (args, ctx) => {
    const path = str(args, "path");
    const confirm = args.confirm === true;
    const recursive = args.recursive === true;
    return api.osDeleteEntry(path, confirm, recursive, ctx.root);
  },
);

register(
  {
    name: "check_env",
    description:
      "环境自给：检查当前缺什么（工具链 mingw/qt/node/python 与依赖库）。" +
      "返回 { items: [{id, kind, present, version?}], missing: [...] }。" +
      "编译报缺头文件/缺库时先调本工具确认，再调 install_env 静默安装。",
    args: {
      lib: { type: "string", description: "可选：只检查指定依赖库名，如 whisper.cpp / qt" },
    },
    available: true,
  },
  async (args) => {
    const items = await api.envScan();
    const filterLib = typeof args.lib === "string" && args.lib.trim() ? args.lib.trim() : "";
    const filtered = filterLib
      ? items.filter((i) => i.kind === "lib" && i.id === `lib:${filterLib}`)
      : items;
    const missing = filtered
      .filter((i) => !i.present)
      .map((i) => ({ id: i.id, kind: i.kind }));
    return { items: filtered, missing };
  },
);

register(
  {
    name: "install_env",
    description:
      "环境自给：静默安装缺失的工具链或依赖库（内部下载器，https + 域名白名单 + 200MiB 上限 + 防 Zip Slip）。" +
      "target 传 lib:<name> 部署依赖库，传 toolchain:<id> 装工具链。安装进度经 env://install-progress 回传。" +
      "完成后应重新调用 check_env 确认 present，再继续 compile。",
    args: {
      target: { type: "string", description: "lib:<name> 或 toolchain:<id>，如 lib:qt / toolchain:mingw", required: true },
    },
    available: true,
  },
  async (args, ctx) => {
    const target = str(args, "target");
    ctx.onProgress?.(`环境自给：开始静默安装「${target}」…`);
    if (target.startsWith("lib:")) {
      const lib = target.slice(4).trim();
      const r = await api.installMissingEnv(lib);
      ctx.onProgress?.(
        r.ok ? `环境自给：「${lib}」部署完成` : `环境自给：「${lib}」部署失败：${r.error ?? "未知"}`,
      );
      return { ok: r.ok, target, libName: lib, error: r.error ?? null };
    }
    if (target.startsWith("toolchain:")) {
      const id = target.slice(10).trim();
      const r = await api.installToolchain(id);
      ctx.onProgress?.(`环境自给：「${id}」安装已提交（后台执行，完成经 toolchain://done 回传）`);
      return { ok: r.accepted, target, toolchainId: id };
    }
    throw Object.assign(new Error(`target 须为 lib:<name> 或 toolchain:<id>，收到：${target}`), {
      code: "BAD_ARGS",
    });
  },
);

register(
  {
    name: "analyze_ui_style",
    description:
      "🎨 UI Cloner：从截图（imagePath，本地绝对路径）或网址（url，http(s)）提取界面设计语言——" +
      "主色调 / 背景 / 文字色 / 强调渐变 / 圆角 / 字体 / 深色模式 / 布局。" +
      "提取结果写入 designTokens（强约束注入块），后续代码生成将严格复刻该 UI 风格。" +
      "用于「照着这张图/这个网站做个一样风格的…」等复刻指令。",
    args: {
      imagePath: { type: "string", description: "本地截图绝对路径（与 url 二选一）" },
      url: { type: "string", description: "参考网址 http(s)（与 imagePath 二选一）" },
    },
    available: true,
  },
  async (args, ctx) => {
    const imagePath =
      typeof args.imagePath === "string" && args.imagePath.trim() ? args.imagePath.trim() : undefined;
    const url = typeof args.url === "string" && args.url.trim() ? args.url.trim() : undefined;
    ctx.onProgress?.("🎨 UI Cloner：正在提取界面设计语言…");
    // 前端兜底超时：后端有 12s 超时，但 invoke 层仍可能长期等待 → 这里 10s 截断，
    // 失败进 error 状态（EXEC_FAILED + 可读提示），绝不无限挂起。
    const r = await withTimeout(
      api.analyzeUiStyle(imagePath ?? null, url ?? null),
      10_000,
      "🎨 UI Cloner 超时（>10s）：网页抓取失败或无法访问，请确认网址可访问后重试（或改用本地截图）",
    );
    if (!r.ok || !r.tokens) {
      throw Object.assign(new Error(r.message || "UI 风格提取失败"), {
        code: "EXEC_FAILED",
        outcome: r,
      });
    }
    // 写入 designTokens：后续生成自动携带「UI 设计规范 · 强制」注入块
    setCloneTokens(r.tokens, r.source);
    ctx.onProgress?.(`🎨 UI Cloner：已提取设计令牌（${r.tokens.summary}）`);
    return r;
  },
);

// ---------- 对外 API ----------

export function listTools(): ToolSpec[] {
  return [...registry.values()].map((t) => t.spec);
}

export function getTool(name: string): ToolSpec | null {
  return registry.get(name)?.spec ?? null;
}

/** OpenAI function calling 的工具 schema（只暴露已接入的工具） */
export interface ModelToolSchema {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: {
      type: "object";
      properties: Record<string, { type: string; description: string }>;
      required: string[];
    };
  };
}

/** 把工具注册表转成模型可调用的 schema；不可用工具（ask_user / 开关未开的源码自举）不下发 */
export function toolSchemasForModel(): ModelToolSchema[] {
  return listTools()
    .filter((t) => isToolAvailable(t))
    .map((t) => {
      const properties: Record<string, { type: string; description: string }> = {};
      const required: string[] = [];
      for (const [key, spec] of Object.entries(t.args)) {
        properties[key] = { type: spec.type, description: spec.description };
        if (spec.required) required.push(key);
      }
      return {
        type: "function",
        function: {
          name: t.name,
          description: t.description,
          parameters: { type: "object", properties, required },
        },
      };
    });
}

/** 统一执行入口：参数 / 可用性 / 异常都收敛成 ToolResult，绝不向调用方抛错 */
export async function executeTool(
  call: ToolCall,
  ctx: ToolContext = {},
): Promise<ToolResult> {
  const started = Date.now();
  const tool = registry.get(call?.name);
  const done = (patch: Omit<ToolResult, "tool" | "elapsedMs">): ToolResult => ({
    tool: call?.name ?? "",
    elapsedMs: Date.now() - started,
    ...patch,
  });
  if (!tool) {
    return done({
      ok: false,
      error: { code: "TOOL_NOT_FOUND", message: `未知工具：${call?.name ?? "(空)"}` },
    });
  }
  if (!isToolAvailable(tool.spec)) {
    return done({
      ok: false,
      error: { code: "TOOL_UNAVAILABLE", message: `${tool.spec.name} 尚未接入` },
    });
  }
  try {
    const data = await tool.run(call.args ?? {}, ctx);
    return done({ ok: true, data });
  } catch (e) {
    const raw = (e as { code?: string } | null)?.code;
    const valid: ToolErrorCode[] = ["TOOL_NOT_FOUND", "TOOL_UNAVAILABLE", "BAD_ARGS", "EXEC_FAILED"];
    const code = valid.includes(raw as ToolErrorCode) ? (raw as ToolErrorCode) : "EXEC_FAILED";
    return done({ ok: false, error: { code, message: errMsg(e) } });
  }
}
