// 主脑自主吞噬（V6.3 Auto-Scavenge）统一数据源。
//
// 同一个「一句话搜索+封装」流程有三个触发入口，全部汇聚到这里，避免逻辑漂移：
//   1. 扩展中心输入框（ExtensionCenter.vue）—— 用户手动输入「把 Trae 装进来」；
//   2. Rust 主脑移交（brain.rs AutoInstallExe → plugin://auto-install 事件）；
//   3. 网页 RPA 文本标记拦截（web-ai-reply 回复流里的 {"action":"auto_install_exe",...}，
//      用「Prompt 协议约定 + 前端正则拦截」实现伪工具调用，绕开网页 AI 不吃 Function Calling 的限制）。
//
// 安全红线三件套在 Rust 侧双保险（EXE_BLACKLIST 黑名单 + 目录白名单 + --help 探测），
// 前端只负责：搜索 → 唯一候选直接封装 / 多候选弹窗确认 / 零命中报错。
import { defineStore } from "pinia";
import { api, errMsg } from "../api/invoke";
import type { DshPluginLite } from "../api/invoke";
import { usePluginStore } from "./pluginStore";
import { useToastStore } from "./toast";

/** 网页 RPA 回复流里的吞噬标记：`{"action":"auto_install_exe","keyword":"软件名"}` */
export const AUTO_INSTALL_ACTION = "auto_install_exe";

/** Node.js 缺失统一提示文案（DSH 一键接入 / MCP 插件拉起前置校验共用）。 */
export const NODE_MISSING_TIP = "检测到您未安装 Node.js 环境，请先前往全局设置进行自动安装";

/** 错误文本是否指向「npx/Node 环境不可用」类故障（含 Windows「找不到网络路径」）。 */
export function isNodeEnvError(message: string): boolean {
  return /网络路径|BAD_NETPATH|ENOENT|spawn|npx|node\.exe|CreateProcess|EPERM/i.test(message || "");
}

/**
 * 环境自愈：Toast 友好提示 + 后台静默安装托管 Node（installMissingEnv 同一链路）。
 * 安装完成/失败再补一条 Toast，失败时引导去全局设置手动安装。
 */
export function autoHealNodeEnv(reason: string = NODE_MISSING_TIP): void {
  const toast = useToastStore();
  toast.push(reason, 8000);
  void api
    .ensureRuntime("node")
    .then((r) => {
      if (r.state === "ready") {
        toast.push("Node.js 环境已自动安装完成，请重新点击【一键接入】", 8000);
      } else {
        toast.push(`Node.js 自动安装未完成：${r.error || "请前往全局设置手动安装"}`, 8000);
      }
    })
    .catch(() => toast.push("Node.js 自动安装失败，请前往全局设置手动安装", 8000));
}

/**
 * DSH 市场包名 → 平台内置 MCP 预设 id（「优先走内置预设」的唯一映射表）。
 * 内置预设是编译期硬编码、已实测可握手的命令；命中就不要再赌社区包的包形态。
 */
export function suggestMcpPreset(packageName: string): string {
  const n = (packageName || "").toLowerCase();
  if (n.includes("codegraph")) return "codegraph";
  if (n.includes("graphify")) return "graphify";
  if (n.includes("context7")) return "context7";
  if (n.includes("server-fetch") || n.endsWith("-fetch")) return "fetch";
  return "";
}

/**
 * DSH 一键接入前置校验：npx 可用返回 true；不可用则 Toast + 自动装 Node 并返回 false。
 * 绝不把用户送进「黄卡确认后才发现没有 Node」的死路。
 */
export async function ensureNpxReady(): Promise<boolean> {
  let available = false;
  try {
    available = (await api.npxProbe()).available;
  } catch {
    available = false;
  }
  if (!available) autoHealNodeEnv();
  return available;
}


/**
 * 从网页主脑完整回复文本里提取吞噬标记。
 * 返回 { found, keyword, stripped }：found=命中；keyword=软件名；stripped=剔除标记后的剩余文本。
 * 容错：允许 JSON 键值之间出现任意空白，关键字带引号（AI 可能输出中文引号或转义）。
 */
export function scanAutoInstallMarker(text: string): {
  found: boolean;
  keyword: string;
  stripped: string;
} {
  if (!text) return { found: false, keyword: "", stripped: text || "" };
  const re = /\{\s*"action"\s*:\s*"auto_install_exe"\s*,\s*"keyword"\s*:\s*"([^"]+)"\s*\}/;
  const m = text.match(re);
  if (!m) return { found: false, keyword: "", stripped: text };
  return { found: true, keyword: m[1].trim(), stripped: text.replace(re, "").trim() };
}

/** 从自然语言里提取搜索关键字：「把X装进来/安装X/搜索X」，否则整句当作关键字 */
export function extractAutoKeyword(text: string): string {
  const t = (text || "").trim();
  const m = t.match(/(?:把|将)\s*([^\s，。！？,\.!\?]+?)\s*(?:装进来|安装|加入|导入|吞噬|封装)/i);
  if (m?.[1]) return m[1].trim();
  const m2 = t.match(/(?:安装|搜索|找|定位|装)\s*([^\s，。！？,\.!\?]+)/i);
  if (m2?.[1]) return m2[1].trim();
  return t;
}

/**
 * 从用户「意愿」自然语言里提取仓库搜索关键词（V8.0 技能发现懒加载列表用）。
 * 与 extractAutoKeyword 的「把X装进来/安装X」窄句式不同，本函数面向更宽泛的
 * 意愿表达：「我要/我想要/给我/帮我/需要/来一个 X 技能」等，提取核心名词；
 * 提取不到时整句兜底（交由后端搜索，宁宽勿漏）。
 */
export function extractWishKeyword(text: string): string {
  const t = (text || "").trim();
  if (!t) return "";
  // 意愿句式：意图词 + [量词] + 核心词 + [类型后缀]
  const m = t.match(
    /(?:我想要|我要|我想|给我|帮我|需要一个|需要|来一个|来个|来款|做个|做?一个|写个|写一个|生成一个|生成个|生成一款)\s*(?:一?个|一款|一份|个|款)?\s*([^\s，。！？,\.!\?]+?)\s*(?:技能|插件|工具|软件|应用|程序|仓库|小游戏|游戏|项目)?\s*$/i,
  );
  if (m?.[1]) return m[1].trim();
  // 祈使句含「找/搜/装/下载」：取动作后的第一个实义词（跳过紧跟量词）
  const m2 = t.match(
    /(?:找|搜|搜索|搜一下|找一下|安装|装|下载|导入)\s*(?:一?个|一款|一份|个|款)?\s*([^\s，。！？,\.!\?]+)/i,
  );
  if (m2?.[1]) return m2[1].trim();
  return t;
}

/** 气泡/弹窗的阶段：idle=无 / confirm=等用户允许 / picking=候选确认 / done=结果（成功或失败） */
export type AutoStage =
  | "idle"
  | "confirm"
  | "picking"
  | "done"
  | "github_confirm"
  | "dsh_confirm"
  /** Tool 权限审批黄卡（开发者模式 runPermission gate） */
  | "tool_confirm";

/** GitHub 技能候选（scavenge_skill 返回的 repo 结构，供黄卡展示）。 */
export interface GithubCandidate {
  fullName: string;
  htmlUrl: string;
  stars: number;
  description: string;
  defaultBranch: string;
  readmeExcerpt: string;
  reason: string;
}

// ---------- DSH Market 插件市场（纯函数，供黄卡与技能发现弹窗复用/单测） ----------

/** DSH 风险分级：ok=绿（install-verified）/ warn=黄（未验证或无标签）/ danger=红（risk-* 非 low） */
export type DshRiskLevel = "ok" | "warn" | "danger";

/**
 * DSH npm 源一键接入命令：`npx -y <name>@<version>`。
 * 版本缺失回退 latest（后端 api_to_plugin 的 mcp 形态自由命令，运行时另有黑名单拦截）。
 */
export function buildDshNpxCommand(p: { name: string; latestVersion?: string }): string {
  const name = (p.name || "").trim();
  const ver = (p.latestVersion || "").trim();
  return `npx -y ${name}@${ver || "latest"}`;
}

/**
 * DSH 风险分级：`risk-*`（非 risk-low）→ danger；`install-unverified` 或无标签 → warn；
 * 含 `install-verified`（且无风险标签）→ ok。
 */
export function dshRiskLevel(p: { labels?: string[] }): DshRiskLevel {
  const labels = p.labels || [];
  if (labels.some((l) => /^risk-/i.test(l) && !/^risk-low$/i.test(l))) return "danger";
  if (labels.some((l) => /^install-unverified$/i.test(l))) return "warn";
  if (labels.length === 0) return "warn";
  return "ok";
}

export const useAutoScavengeStore = defineStore("autoScavenge", {
  state: () => ({
    /** 扩展中心输入框绑定值（v-model） */
    keyword: "",
    /** 当前流程阶段（驱动全局气泡 + 扩展中心内联提示） */
    stage: "idle" as AutoStage,
    /** confirm 阶段：等待用户确认的关键字 */
    pendingKeyword: "",
    /** picking 阶段：候选列表 */
    candidates: [] as Array<{ path: string; name: string }>,
    /** picking 阶段：正在确认的候选路径（防连点） */
    picking: "",
    /** 触发来源：ext=扩展中心 / brain=Rust 主脑 / rpa=网页 RPA 标记 */
    source: "ext" as "ext" | "brain" | "rpa",
    /** 执行中（搜索/封装） */
    loading: false,
    /** done 阶段结果 */
    result: null as { ok: boolean; text: string } | null,
    /** github_confirm 阶段：候选仓库（黄卡展示） */
    pendingGithubRepo: null as GithubCandidate | null,
    /** github_confirm 阶段：待恢复的受阻任务 */
    pendingTask: "",
    /** github_confirm 阶段：Promise 解析器（用户点允许/拒绝后 resolve） */
    githubResolver: null as ((ok: boolean) => void) | null,
    /** dsh_confirm 阶段：待确认的 DSH 插件（黄卡展示：插件 + npx 命令 + 受阻任务） */
    pendingDsh: null as { plugin: DshPluginLite; command: string; task: string } | null,
    /** dsh_confirm 阶段：Promise 解析器（用户点允许/拒绝后 resolve） */
    dshResolver: null as ((ok: boolean) => void) | null,
    /** tool_confirm 阶段：待确认的危险 tool（开发者模式 runPermission gate） */
    pendingTool: null as {
      toolName: string;
      args: Record<string, unknown>;
      risk: "medium" | "high";
    } | null,
    /** tool_confirm 阶段：Promise 解析器（用户点允许/拒绝后 resolve） */
    toolResolver: null as ((ok: boolean) => void) | null,
  }),
  actions: {
    /**
     * 网页 RPA 回复流拦截入口：检测吞噬标记。
     * 命中 → 隐藏标记文本（返回 stripped 供聊天层渲染）+ 进入 confirm 阶段（全局气泡）。
     * 返回 { found, keyword, stripped }，调用方用 stripped 作为「隐藏后」的展示文本。
     */
    scanWebReply(text: string): { found: boolean; keyword: string; stripped: string } {
      const r = scanAutoInstallMarker(text);
      if (r.found && r.keyword) {
        this.pendingKeyword = r.keyword;
        this.source = "rpa";
        this.stage = "confirm";
      }
      return r;
    },

    /** 用户点「允许」：进入执行，跑完整搜索+封装编排 */
    async allowConfirm() {
      const kw = this.pendingKeyword;
      const src = this.source;
      this.stage = "idle";
      this.pendingKeyword = "";
      if (kw) await this.runFlow(kw, src);
    },

    /** 用户点「拒绝」：丢弃，什么都不做 */
    rejectConfirm() {
      this.stage = "idle";
      this.pendingKeyword = "";
    },

    /**
     * 自动吞噬编排：搜索 → 唯一直接封装 / 多候选弹窗 / 零命中报错。
     * @param rawKeyword 原始关键字（自然语言或直接软件名）
     * @param src 触发来源（默认 ext）
     */
    async runFlow(rawKeyword: string, src: "ext" | "brain" | "rpa" = "ext"): Promise<void> {
      const keyword = extractAutoKeyword(rawKeyword);
      if (!keyword) {
        this.stage = "done";
        this.result = { ok: false, text: "请输入要搜索/封装的软件名（如 Trae / ffmpeg）" };
        return;
      }
      this.source = src;
      this.loading = true;
      this.stage = "done";
      this.result = null;
      try {
        const r = await api.autoInstallExe(keyword);
        if (r.status === "installed") {
          this.stage = "done";
          this.result = {
            ok: true,
            text: `✓ 「${r.info.name}」已装进插件库（${r.info.type}）`,
          };
          void usePluginStore().fetchPlugins();
        } else {
          // 多候选：进入候选确认（全局气泡弹候选列表）
          this.candidates = r.candidates;
          this.pendingKeyword = r.keyword;
          this.picking = "";
          this.stage = "picking";
        }
      } catch (e) {
        this.stage = "done";
        this.result = { ok: false, text: `封装失败：${errMsg(e)}` };
      } finally {
        this.loading = false;
      }
    },

    /** 候选弹窗确认：点选某路径 → confirm_auto_install（Rust 复验黑名单）恢复封装 */
    async confirmChoice(path: string): Promise<void> {
      this.picking = path;
      try {
        const info = await api.confirmAutoInstall(path);
        this.stage = "done";
        this.result = {
          ok: true,
          text: `✓ 「${info.name}」已装进插件库（${info.type}）`,
        };
        void usePluginStore().fetchPlugins();
      } catch (e) {
        this.stage = "done";
        this.result = { ok: false, text: `确认封装失败：${errMsg(e)}` };
      } finally {
        this.picking = "";
      }
    },

    /** 候选弹窗取消 */
    cancelPicking() {
      this.stage = "done";
      this.result = { ok: false, text: "已取消封装" };
      this.candidates = [];
    },

    /** 关闭结果气泡 */
    dismiss() {
      this.stage = "idle";
      this.result = null;
      this.candidates = [];
      this.pendingKeyword = "";
    },

    // ---------- V8.0 GitHub 技能自主补全（Promise 化黄卡，供 toolLoop 恢复执行） ----------

    /**
     * 请求用户确认安装 GitHub 技能（黄卡【允许/拒绝】）。
     * 返回 Promise<boolean>：true=已安装并热重载（调用方可继续循环），false=用户拒绝/失败。
     * 由 toolLoop 在 scavenge_skill 返回 awaiting 时调用，await 用户决策。
     * @param keyword 能力缺口关键字（透传给 confirm_scavenge_skill，安装时用）
     */
    requestGithubInstall(keyword: string, repo: GithubCandidate, task: string): Promise<boolean> {
      // 清掉上一次未决的 resolver（防泄漏）
      if (this.githubResolver) {
        this.githubResolver(false);
        this.githubResolver = null;
      }
      this.pendingKeyword = keyword;
      this.pendingGithubRepo = repo;
      this.pendingTask = task;
      this.source = "brain";
      this.stage = "github_confirm";
      return new Promise<boolean>((resolve) => {
        this.githubResolver = resolve;
      });
    },

    /** 用户点【允许并安装】：确认安装 → 成功 resolve(true)，失败 resolve(false)。 */
    async allowGithubInstall(): Promise<void> {
      const repo = this.pendingGithubRepo;
      const task = this.pendingTask;
      const kw = this.pendingKeyword;
      const resolver = this.githubResolver;
      if (!repo || !resolver) return;
      this.loading = true;
      try {
        const info = await api.confirmScavengeSkill(repo.htmlUrl, kw);
        this.stage = "done";
        this.result = { ok: true, text: `✓ 「${info.name}」已安装并热重载，主脑恢复执行：${task || "原任务"}` };
        void usePluginStore().fetchPlugins();
        this.githubResolver = null;
        resolver(true);
        // 安装完成 → 唤醒主脑恢复中断任务（toolLoop 已通过 requestGithubInstall await，此处仅广播日志）
        emitResumeSignal(task);
      } catch (e) {
        this.stage = "done";
        this.result = { ok: false, text: `安装失败：${errMsg(e)}` };
        this.githubResolver = null;
        resolver(false);
      } finally {
        this.loading = false;
        this.pendingGithubRepo = null;
        this.pendingTask = "";
      }
    },

    /** 用户点【拒绝】：resolve(false)，不安装。 */
    rejectGithubInstall(): void {
      const resolver = this.githubResolver;
      this.githubResolver = null;
      this.stage = "idle";
      this.pendingGithubRepo = null;
      this.pendingTask = "";
      if (resolver) resolver(false);
    },

    // ---------- DSH Market 插件一键接入（Promise 化黄卡；只出候选，绝不自动安装） ----------

    /**
     * 请求用户确认接入 DSH 插件（黄卡【允许并接入/拒绝】）。
     * 返回 Promise<boolean>：true=已生成 MCP 插件并刷新插件库，false=用户拒绝/失败。
     * 调用方（技能发现弹窗 / 主脑 ctx.confirmDshInstall）await 用户决策。
     *
     * **接黄卡之前先查包形态**：DSH 市场里混着 DSH 宿主插件（只有 dsh.bundle、没有 bin/main），
     * 它们不是 MCP server，`npx` 必报 `could not determine executable to run`。
     * 这类直接弹红卡拒绝并说明原因，绝不把用户送进「确认后才失败」的死路。
     * @param plugin 精简条目（黄卡展示）
     * @param command 将执行的启动命令（npm 源 = npx -y name@ver；仅展示，安装在 allow 内执行）
     * @param task 受阻任务上下文（主脑路径传任务摘要；手动 UI 传空串）
     */
    requestDshInstall(plugin: DshPluginLite, command: string, task: string): Promise<boolean> {
      // 清掉上一次未决的 resolver（防泄漏）
      if (this.dshResolver) {
        this.dshResolver(false);
        this.dshResolver = null;
      }
      this.pendingDsh = { plugin, command, task };
      this.source = task ? "brain" : "ext";
      this.stage = "dsh_confirm";
      return new Promise<boolean>((resolve) => {
        this.dshResolver = resolve;
      });
    },

    /**
     * 包形态预检（黄卡之前调）：`npm view` 读真实 package.json，判定能不能被 npx 拉起。
     * 返回 true=可接入（继续走黄卡）；false=已红卡拒绝（DSH 宿主插件 / 无 bin·main / 探测失败）。
     * 探测本身失败（npm 源不可达）也算 false 并给出人话，绝不「确认后才发现拉不起来」。
     */
    async ensureDshInstallable(plugin: DshPluginLite): Promise<boolean> {
      const probeFn = (api as unknown as { npmProbePackage?: typeof api.npmProbePackage })
        .npmProbePackage;
      if (typeof probeFn !== "function") return true; // 旧环境/单测 mock 无此 API：不阻断
      const probe = await probeFn
        .call(api, plugin.name, plugin.latestVersion || null)
        .catch(() => null);
      if (!probe) {
        this.blockDshInstall(plugin, "probe_failed");
        return false;
      }
      if (!probe.ok) {
        this.blockDshInstall(plugin, "probe_failed");
        return false;
      }
      if ((probe.dshBundle || !probe.runnable) && !probe.hasBin && !probe.hasMain) {
        this.blockDshInstall(plugin, probe.dshBundle ? "host" : "noentry");
        return false;
      }
      return true;
    },

    /**
     * 红卡拒绝：包形态不合格（DSH 宿主插件 / 无可执行入口）。
     * 只写结果、不拉起任何进程，必要时提示改走内置 MCP 预设。
     */
    blockDshInstall(plugin: DshPluginLite, kind: "host" | "noentry" | "probe_failed"): void {
      const preset = suggestMcpPreset(plugin.name);
      const head =
        kind === "host"
          ? `「${plugin.name}」是 DSH 宿主插件（package.json 只有 dsh.bundle，Cordis patch），不是 MCP server`
          : kind === "noentry"
            ? `「${plugin.name}」的 package.json 没有 bin / main 可执行入口`
            : `「${plugin.name}」的包形态未能确认（npm 源不可达或版本不存在）`;
      const tail = preset
        ? `已为你保留内置预设路线：前往【扩展中心 → MCP 推荐】一键接入「${preset}」（内置命令已实测可握手）。`
        : "请改用其它 MCP server，或到该插件仓库按其宿主环境说明手动安装。";
      this.stage = "done";
      this.result = { ok: false, text: `${head}，无法用 npx 拉起，已拒绝接入。${tail}` };
      this.pendingDsh = null;
      this.dshResolver = null;
    },

    /** 用户点【允许并接入】：apiToPlugin 生成 MCP 插件 → 成功 resolve(true)，失败 resolve(false)。 */
    async allowDshInstall(): Promise<void> {
      const pend = this.pendingDsh;
      const resolver = this.dshResolver;
      if (!pend || !resolver) return;
      this.loading = true;
      try {
        // 前置校验：没有 npx 直接友好拦截并自动装 Node，绝不进入「黄卡确认后拉起失败」死路。
        if (!(await ensureNpxReady())) {
          this.stage = "done";
          this.result = { ok: false, text: `${NODE_MISSING_TIP}（已自动开始安装，完成后请重试）` };
          this.dshResolver = null;
          resolver(false);
          return;
        }
        const info = await api.apiToPlugin({
          endpoint: pend.command,
          apiKind: "mcp",
          name: pend.plugin.title || pend.plugin.name,
          description: `[DSH Market] ${pend.plugin.description || pend.plugin.name} · 作者 ${pend.plugin.author || "未知"}`,
          // L7 防线三 · 高危权限拦截：透传候选风险标签，后端标红拒绝高危接入
          riskLabels: pend.plugin.labels,
        });
        this.stage = "done";
        this.result = {
          ok: true,
          text: `✓ 「${info.name}」已生成 MCP 插件。若启动握手失败（load_failed）说明它不是 MCP server，可在「已安装」卸载。`,
        };
        void usePluginStore().fetchPlugins();
        this.dshResolver = null;
        resolver(true);
        // 主脑路径：安装完成 → 唤醒主脑恢复中断任务
        if (pend.task) emitResumeSignal(pend.task);
      } catch (e) {
        const raw = errMsg(e);
        this.stage = "done";
        // Windows「找不到网络路径」/ ENOENT / spawn 失败统一收敛为友好提示 + 自动环境自愈，
        // 绝不再把底层系统错误原文透给用户。
        if (isNodeEnvError(raw)) {
          this.result = {
            ok: false,
            text: "Node.js 环境异常（无法拉起 npx）。已为您自动开始修复，请稍后重试；也可前往全局设置手动安装 Node.js。",
          };
          autoHealNodeEnv();
        } else {
          this.result = { ok: false, text: `DSH 插件接入失败：${raw}` };
        }
        this.dshResolver = null;
        resolver(false);
      } finally {
        this.loading = false;
        this.pendingDsh = null;
      }
    },

    /** 用户点【拒绝】：resolve(false)，不安装。 */
    rejectDshInstall(): void {
      const resolver = this.dshResolver;
      this.dshResolver = null;
      this.stage = "idle";
      this.pendingDsh = null;
      if (resolver) resolver(false);
    },

    // ---------- Tool 权限审批黄卡（开发者模式 runPermission gate） ----------

    /**
     * Tool 执行前权限黄卡入口：返回 Promise，用户点允许/拒绝后 resolve(true/false)。
     * 内部把 stage 切到 tool_confirm 让 AutoScavengeBubble 渲染黄卡气泡。
     */
    requestToolConfirm(
      toolName: string,
      args: Record<string, unknown>,
      risk: "medium" | "high",
    ): Promise<boolean> {
      return new Promise<boolean>((resolve) => {
        // 如果已经有其它黄卡在等，先把旧的拒绝掉（安全兜底，绝不阻塞）
        if (this.toolResolver) {
          try { this.toolResolver(false); } catch { /* ignore */ }
        }
        this.pendingTool = { toolName, args, risk };
        this.toolResolver = resolve;
        this.stage = "tool_confirm";
      });
    },
    /** 用户点「允许」执行危险 tool */
    allowToolConfirm(): void {
      const resolver = this.toolResolver;
      this.toolResolver = null;
      this.stage = "idle";
      this.pendingTool = null;
      if (resolver) resolver(true);
    },
    /** 用户点「拒绝」执行危险 tool */
    rejectToolConfirm(): void {
      const resolver = this.toolResolver;
      this.toolResolver = null;
      this.stage = "idle";
      this.pendingTool = null;
      if (resolver) resolver(false);
    },
  },
});

// ---------- V8.0 恢复执行信号（模块级单例回调，主脑循环注册） ----------

let resumeHandler: ((task: string) => void) | null = null;

/** 主脑循环注册恢复处理器：安装完成后被调用，带着受阻任务上下文重新进入循环。 */
export function registerResumeHandler(fn: (task: string) => void): void {
  resumeHandler = fn;
}

/** 安装完成 → 通知主脑恢复中断任务（内部使用）。 */
function emitResumeSignal(task: string): void {
  try {
    resumeHandler?.(task);
  } catch {
    /* 恢复回调异常不影响安装结果展示 */
  }
}
