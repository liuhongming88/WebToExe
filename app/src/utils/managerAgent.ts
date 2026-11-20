// 多智能体自主编排层（L6 推进）——确定性内核（纯函数，可单测）。
//
// L5 及以下：单 Agent 工具循环（自己看环境/拆任务/解报错），已达成。
// L6：平台真正「编排」多角色 —— 判角色 → 按角色注入工具与规范 → 执行 →
//     失败按策略换角色重试 → 聚合。本模块只做**确定性编排逻辑**（不含网络/副作用），
//     供 orchestrator / agent 调用；与既有分流（MCP/research/scout）互补不冲突：
//     MCP 车道 / researchLane 已在 routeAndSend 提前短路，本模块处理「角色化」这一层。

export type AgentRole = "os" | "research" | "ui" | "code" | "chat";

export interface RoleContext {
  /** 目标语言（用于 ui/code 细分） */
  language?: string;
  /** 是否开发者模式（影响 os 角色可行性） */
  devmode?: boolean;
  /** 是否儿童模式 */
  kidmode?: boolean;
}

/** 真实桌面操作信号（最高优先级角色）：复用 agent 的 classifyExecutionMode 语义 */
const OS_RE =
  /(打开|启动|关闭|退出|最小化|最大化|切换窗口|点击|双击|按下|敲击|输入|键入|发送|粘贴|复制|截图|截屏|鼠标|拖拽|拖动|滚轮|按键|快捷键|注册表|进程|任务管理器|记事本|浏览器打开)/i;

/** 装配评估 / 研究信号：复用 isResearchAsk 语义（「能不能接、要改哪几行」） */
const RESEARCH_RE =
  /(能不能接|可不可接|要改哪几行|评估|可行性|调研|对比方案|怎么升级|如何接入|依赖(升级|怎么用|冲突)|架构分析|适配|移植|研究一下|查一下|看下.*(文档|用法|api))/i;

/** 超纲需求信号（音频/视觉/模型/OpenCV 等）：复用 HEAVY_RE 语义 */
const HEAVY_RE =
  /(wasapi|mmdeviceapi|audioclient|音频捕获|音频采集|声卡|录音|麦克风|whisper|opencv|ffmpeg|语音识别|语音转写|模型文件|ggml|onnx|safetensors)/i;

/** 界面信号：复用 UI_RE 语义 */
const UI_RE =
  /(界面|窗口|按钮|页面|布局|样式|gui|html|css|vue|react|小程序|游戏|动画|圆角|主题|配色|h5|大屏|看板|仪表盘|图表|可视化|dashboard|ui)/i;

/** 代码信号：复用 WANTS_CODE_RE 语义 */
const CODE_RE =
  /(写|实现|开发|生成|做一个|写一个|创建|编译|修复|重构|改造|程序|脚本|\.cpp|\.py|\.rs|\.html|\.c\b|入口|工具|功能|模块|接口|类|函数)/i;

/** 纯对话信号（兜底判定用：无任何执行信号） */
const CHAT_ONLY_RE =
  /(你好|谢谢|再见|什么是|解释一下|讲一下|聊聊|讨论|推荐|建议你|你觉得|怎么样|吗\?|吧$|呢$)/i;

/** 需求 → 主角色（优先级从高到低，取第一个命中；未命中任何执行信号 → chat） */
export function classifyTaskRole(text: string, _ctx: RoleContext = {}): AgentRole {
  const t = String(text ?? "").trim();
  if (!t) return "chat";
  if (OS_RE.test(t)) return "os";
  if (RESEARCH_RE.test(t)) return "research";
  if (HEAVY_RE.test(t)) return "ui"; // 超纲 → 界面/复杂（默认 ui，可被 code 覆盖）
  if (UI_RE.test(t)) return "ui";
  if (CODE_RE.test(t)) return "code";
  return "chat";
}

/**
 * 任务 → 多角色执行计划（L6 编排的核心：一个需求可能需多个角色接力）。
 * 返回有序角色序列；首元素是主角色，后续是接力角色（前序失败才启用）。
 */
export function rolesForTask(text: string, ctx: RoleContext = {}): AgentRole[] {
  const role = classifyTaskRole(text, ctx);
  switch (role) {
    case "os":
      return ["os", "code"]; // 桌面操作失败 → 退化写脚本/代码兜底
    case "research":
      return ["research", "code"]; // 研究失败 → 代码实现兜底
    case "ui":
      return ["ui", "research", "code"]; // 界面任务：先研究再写，最后兜底
    case "code":
      return ["code", "research"]; // 代码失败 → 先研究再改
    default:
      return ["chat"];
  }
}

/** 角色 → 工具白名单（供工具过滤；空数组 = 不限制） */
export function toolsForRole(role: AgentRole): string[] {
  switch (role) {
    case "os":
      return [
        "open_app", "wait_for_window", "desktop_snapshot", "desktop_find",
        "desktop_look", "desktop_pointer", "desktop_act", "desktop_input",
        "external_tools_probe", "everything_search",
      ];
    case "research":
      return [
        "read_file", "list_dir", "grep", "search_files", "list_dir_tree",
        "external_tools_probe", "dsh_market_search", "everything_search",
      ];
    case "ui":
      return [
        "read_file", "list_dir", "grep", "search_files",
        "write_file", "apply_patch", "syntax_check", "compile", "finish",
        "search_prompt_template", "dsh_market_search",
      ];
    case "code":
      return [
        "read_file", "list_dir", "grep", "search_files", "syntax_check",
        "write_file", "apply_patch", "compile", "finish",
        "dsh_market_search", "scavenge_skill",
      ];
    default:
      return []; // chat：不限制（实际由聊天模式系统提示约束）
  }
}

/** 角色 → 系统提示注入块（按角色给工作规范，L6 编排的角色化注入） */
export function systemInjectionForRole(role: AgentRole): string {
  switch (role) {
    case "os":
      return [
        "【角色 · 桌面操作】你是本机的「操作手」角色：",
        "严格按 Observe → Act → Verify 闭环操作真实窗口/键鼠；先快照拿 ref、再按 ref 或坐标操作、最后复查界面变化。",
        "任何写操作前先取得用户安全确认（平台自动弹黄框）；STALE_REF 必须重新快照。",
      ].join("\n");
    case "research":
      return [
        "【角色 · 研究员】你是本机的「研究员」角色：",
        "先取证再下结论——读真实文件/文档/仓库，用证据说话；输出区分「已验证」与「推测」，不给无出处结论。",
        "结论要可执行：说明可行性、改动点、风险与替代方案，不把调研结果甩回给用户。",
      ].join("\n");
    case "ui":
      return [
        "【角色 · 界面工程师】你是本机的「界面工程师」角色：",
        "先定交互与布局，再落单文件 HTML；完全离线、不引 CDN/图表库；信息真实不编造。",
        "复杂界面先研究（读现有/查模板）再动手，产出可预览的 index.html。",
      ].join("\n");
    case "code":
      return [
        "【角色 · 编码工程师】你是本机的「编码工程师」角色：",
        "先复述需求与验收标准，再最小实现；能复用就不新写；写后必须 compile 验证，成功才 finish。",
        "失败先读结构化错误定位根因，不原样重试。",
      ].join("\n");
    default:
      return "【角色 · 对话】你是本机的「对话伙伴」：直接给结论，不写文件、不调编译工具。";
  }
}

/** 失败 → 换角色重试策略（L6 编排：同一角色自愈失败后换角色重试，而非原样重发） */
export function nextRoleOnFailure(failedRole: AgentRole): AgentRole {
  switch (failedRole) {
    case "os":
      return "code"; // 桌面操作卡死 → 退化写脚本/代码
    case "research":
      return "code"; // 研究失败 → 代码实现兜底
    case "ui":
      return "code"; // 界面失败 → 代码兜底
    case "code":
      return "research"; // 代码失败 → 先研究定位再改
    default:
      return "chat";
  }
}

/** 多角色执行计划里，给定已失败角色，返回下一个应尝试的角色（沿计划推进） */
export function nextRoleInPlan(
  plan: AgentRole[],
  failedIndex: number,
): AgentRole | null {
  if (failedIndex + 1 < plan.length) return plan[failedIndex + 1];
  return null; // 计划耗尽 → 交给上层诚实失败
}

/** 聚合多角色结果（编排收尾：任一角色成功即整体成功） */
export interface RoleOutcome {
  role: AgentRole;
  ok: boolean;
  note: string;
}

export function buildOrchestrationResult(outcomes: RoleOutcome[]): {
  ok: boolean;
  role: AgentRole | null;
  notes: string[];
} {
  const okRole = outcomes.find((o) => o.ok);
  return {
    ok: !!okRole,
    role: okRole?.role ?? null,
    notes: outcomes.map((o) => `${o.role}:${o.ok ? "✓" : "✗"}${o.note ? `(${o.note})` : ""}`),
  };
}

/**
 * 需求 → 角色化 System 注入块（供 buildProtocol / devmode 主生成复用）。
 * 未命中任何执行信号（chat）或空需求返回空串，不注入（保持原协议不变）。
 */
export function roleSystemBlock(requirement: string, ctx: RoleContext = {}): string {
  const role = classifyTaskRole(requirement, ctx);
  if (role === "chat") return "";
  const plan = rolesForTask(requirement, ctx);
  const planNote = plan.length > 1 ? `；计划角色链：${plan.join(" → ")}` : "";
  return `【角色化编排 · ${role}】${systemInjectionForRole(role)}\n- 失败自动换角色重试${planNote}。`;
}
