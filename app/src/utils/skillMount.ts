// 多文件技能包挂载（以 dev-expert-pro「编程专家 Pro」为首个宿主目标）。
//
// 问题：这类包的入口 SKILL.md 只是路由表，真正知识在 references/ 的几十份文件里。
// 平台原来的 read_skill 只读入口、读不到子文件，注入进去等于只给了一张目录。
//
// 本模块的边界（刻意做窄）：
//   `@Architect` / `@Coder` / `@QA`（含中文别名）→ 挂角色资料；
//   `@专题`（harmonyos / miniprogram / java / review …）→ 挂对应 reference；
//   没有任何标签 → 返回空块，行为与接入前完全一致（零回归风险）。
//
// 真正落进 prompt 的是「执行原则节选 + 命中的资料正文节选」，不是整包 1.2MB；
// 模型拿不到、也不需要安装路径，避免它自己拼磁盘路径去读。
import { api } from "../api/invoke";

/** 首个接管的技能包 id（本地 skills/<id>/ 或外部 ext__<id>） */
export const EXPERT_SKILL = "dev-expert-pro";
export const EXPERT_SKILL_EXT = "ext__dev-expert-pro";

export type EngineerRole = "architect" | "coder" | "qa";

/** 角色 → 优先资料（都在包里真实存在；读不到就跳过，不阻断任务） */
export const ROLE_ASSETS: Record<EngineerRole, string[]> = {
  architect: ["references/karpathy-coding-guidelines.md", "references/architecture-decision.md"],
  coder: ["references/code-generation.md", "references/execution-safety.md"],
  qa: ["references/code-review.md", "references/test-generation.md"],
};

export const ROLE_LABELS: Record<EngineerRole, string> = {
  architect: "架构师",
  coder: "码农",
  qa: "质检员",
};

/** @标签 → 角色（大小写不敏感，中英文都认） */
export const ROLE_TAGS: Record<string, EngineerRole> = {
  architect: "architect",
  "架构师": "architect",
  "架构": "architect",
  coder: "coder",
  "码农": "coder",
  "编码": "coder",
  qa: "qa",
  "质检": "qa",
  "质检员": "qa",
};

/** @专题 → 包内资料路径（只登记包里确认存在的文件，未知专题一律不认） */
export const TOPIC_ASSETS: Record<string, string[]> = {
  harmonyos: ["references/harmonyos.md"],
  "鸿蒙": ["references/harmonyos.md"],
  arkui: ["references/harmonyos/arkui/index.md", "references/harmonyos/arkui/quick-rules/_index.md"],
  miniprogram: ["references/miniprogram.md"],
  "小程序": ["references/miniprogram.md"],
  "wechat-devtools": ["references/wechat-devtools/index.md"],
  java: ["references/java-development.md"],
  javascript: ["references/javascript-development.md"],
  laravel: ["references/laravel-development.md"],
  mysql: ["references/mysql-database.md"],
  review: ["references/code-review.md"],
  bug: ["references/bug-diagnosis.md"],
  debug: ["references/root-cause-debugging.md"],
  refactor: ["references/refactoring.md"],
  test: ["references/test-generation.md"],
  spec: ["references/spec-driven-development.md"],
  api: ["references/api-design.md"],
  ddd: ["references/domain-driven-design.md"],
  design: ["references/frontend-design.md"],
  safety: ["references/execution-safety.md"],
  deps: ["references/dependency-downloads.md"],
};

const DEFAULT_BUDGET = 2600;
const PRINCIPLE_MAX = 700;
const ASSET_MAX = 900;
const MAX_TOPICS = 2;

/** 取输入开头连续的 @标签（最多 max 个）：与平台 @员工 前缀共用同一段文本。 */
export function parseLeadingTags(raw: string, max = 3): string[] {
  const tags: string[] = [];
  const rest = raw.trimStart();
  const re = /^@([^\s@]{1,24})(?:\s+|$)/;
  let cur = rest;
  while (tags.length < max) {
    const m = re.exec(cur);
    if (!m) break;
    tags.push(m[1]);
    cur = cur.slice(m[0].length);
  }
  return tags;
}

/** 从标签里判定角色与专题：角色取第一个命中的，专题取所有命中的（最多 2 个）。
 *  未知标签不认——平台有员工命名空间，乱认会把 @张三 当成专题。 */
export function planMount(raw: string): { role: EngineerRole | null; topics: string[] } {
  const tags = parseLeadingTags(raw);
  let role: EngineerRole | null = null;
  const topics: string[] = [];
  for (const tag of tags) {
    const lower = tag.toLowerCase();
    if (!role && ROLE_TAGS[lower]) {
      role = ROLE_TAGS[lower];
      continue;
    }
    if (TOPIC_ASSETS[lower] && topics.length < MAX_TOPICS) {
      topics.push(lower);
    }
  }
  return { role, topics };
}

/** 按字符数截断并标明节选，避免把 35KB 的 execution-safety 整段塞进 prompt。 */
export function clipText(text: string, max: number): string {
  const s = (text ?? "").replace(/\r\n/g, "\n").trim();
  if (s.length <= max) return s;
  return `${s.slice(0, max).trimEnd()}…（后文已省略）`;
}

/** 抽 SKILL.md 的「执行原则」小节：命中 `## …原则…` 到下一个 `## ` 之间。 */
export function extractPrincipleSection(md: string, max = PRINCIPLE_MAX): string {
  const lines = (md ?? "").replace(/\r\n/g, "\n").split("\n");
  const start = lines.findIndex((l) => /^##\s/.test(l) && /原则|规则|Rule|Principle/i.test(l));
  if (start < 0) return "";
  const body: string[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    if (/^##\s/.test(lines[i])) break;
    body.push(lines[i]);
  }
  const text = body.join("\n").trim();
  if (!text) return "";
  return clipText(text, max);
}

/** 一份待注入资料。`kind` 决定裁剪优先级（专题 > 角色），缺省按角色处理。 */
export type MountAsset = { path: string; bytes: number; body: string; kind?: "role" | "topic" };

/** 路径是否属于专题资料（未显式标注 kind 时按它判断，避免把鸿蒙专题当通用规范砍掉）。 */
export function isTopicPath(path: string): boolean {
  if (Object.values(ROLE_ASSETS).some((paths) => paths.includes(path))) return false;
  return Object.values(TOPIC_ASSETS).some((paths) => paths.includes(path));
}

/** 组装注入块（纯函数，单测直接喂正文）。
 *  预算裁剪铁律：**专题优先**——角色资料（通用编码规范）超预算先整份牺牲；
 *  专题资料（鸿蒙 / ArkUI 等）是本次任务的事实来源，绝不整份丢弃，只等比缩短正文。
 *  顺序：砍角色资料 → 砍原则 → 缩专题正文 → 最后才丢原则。 */
export function composeMountBlock(input: {
  role: EngineerRole | null;
  topics: string[];
  principle: string;
  assets: MountAsset[];
  budget?: number;
}): { block: string; log: string[] } {
  const budget = input.budget ?? DEFAULT_BUDGET;
  if (!input.role && input.topics.length === 0) return { block: "", log: [] };

  const head = "【专业资料挂载 · 编程专家 Pro】";
  const judge = [
    input.role ? `角色=${ROLE_LABELS[input.role]}` : "",
    input.topics.length ? `专题=${input.topics.join("、")}` : "",
  ]
    .filter(Boolean)
    .join("；");

  const log: string[] = [`检测到 ${judge}，开始挂载资料`];
  const principle0 = input.principle;
  let principle = input.principle;
  let assets: MountAsset[] = input.assets.map((a) => ({
    ...a,
    kind: a.kind ?? (isTopicPath(a.path) ? "topic" : "role"),
  }));
  const dropped: string[] = [];

  const render = (): string => {
    const parts = [head, `判定：${judge}`];
    if (principle) parts.push(`执行原则（SKILL.md 节选）：\n${principle}`);
    for (const a of assets) {
      const tag = a.kind === "topic" ? "专题资料" : "角色资料";
      parts.push(`${tag} ${a.path}（原文 ${a.bytes}B，节选）：\n${a.body}`);
    }
    parts.push(
      "【资料使用铁律】以上资料是本次任务的事实来源：API 名、组件名、版本号必须来自资料原文；" +
        "资料没覆盖的部分明确写「未在资料中确认」，禁止凭记忆编造。",
    );
    return parts.join("\n\n");
  };

  // 第 1 刀：角色资料从末尾整份砍（通用规范可牺牲）
  while (render().length > budget) {
    const idx = [...assets].map((a, i) => ({ a, i })).filter((x) => x.a.kind !== "topic").pop()?.i;
    if (idx === undefined) break;
    dropped.push(assets[idx].path);
    assets.splice(idx, 1);
  }
  // 第 2 刀：原则折半，仍超就整份丢
  if (render().length > budget && principle) {
    principle = clipText(principle, Math.floor(PRINCIPLE_MAX / 2));
  }
  if (render().length > budget && principle) {
    dropped.push("执行原则节选");
    principle = "";
  }
  // 第 3 刀：只缩专题正文（专题不整份丢），每次把最长的那份砍半，直到进预算
  let guard = 0;
  while (render().length > budget && guard < 12) {
    guard += 1;
    let longest = -1;
    for (let i = 0; i < assets.length; i++) {
      if (assets[i].kind !== "topic") continue;
      if (assets[i].body.length < 200) continue;
      if (longest < 0 || assets[i].body.length > assets[longest].body.length) longest = i;
    }
    if (longest < 0) break;
    assets[longest] = {
      ...assets[longest],
      body: clipText(assets[longest].body, Math.floor(assets[longest].body.length / 2)),
    };
  }

  if (dropped.length) log.push(`预算 ${budget} 字，已牺牲：${dropped.join("、")}`);
  if (principle0 && !principle) log.push("执行原则因预算不足整份省略（专题资料优先保留）");
  for (const a of assets) log.push(`已挂载 ${a.path}（${a.bytes}B → 注入 ${a.body.length} 字）`);
  return { block: render(), log };
}

/** 读盘的唯一出口：标签没命中直接返回空块，零行为变化。 */
export async function loadSkillMount(
  raw: string,
  opts?: { budget?: number },
): Promise<{ block: string; log: string[] }> {
  const plan = planMount(raw);
  if (!plan.role && plan.topics.length === 0) return { block: "", log: [] };

  // 本地包优先（安装即生效），外部只读目录兜底
  for (const skill of [EXPERT_SKILL, EXPERT_SKILL_EXT]) {
    let entry = "";
    try {
      entry = await api.readSkill(skill);
    } catch {
      continue;
    }
    const principle = extractPrincipleSection(entry);
    // 读盘顺序固定为「专题优先」：哪怕角色资料读了一堆，预算裁剪也先牺牲角色、专题必留。
    // （历史上这里用 wanted.slice(0,3) 硬截断，@Architect+@harmonyos 恰好把专题挤掉。）
    const wanted: { path: string; kind: "role" | "topic" }[] = [];
    for (const topic of plan.topics) {
      for (const path of TOPIC_ASSETS[topic]) wanted.push({ path, kind: "topic" });
    }
    if (plan.role) {
      for (const path of ROLE_ASSETS[plan.role].slice(0, 2)) wanted.push({ path, kind: "role" });
    }

    const assets: MountAsset[] = [];
    for (const { path, kind } of wanted.slice(0, 6)) {
      try {
        const body = await api.readSkillAsset(skill, path);
        assets.push({ path, bytes: body.length, body: clipText(body, ASSET_MAX), kind });
      } catch {
        // 单份资料读不到就跳过：挂载是增强，不是硬依赖
      }
    }
    const out = composeMountBlock({ ...plan, principle, assets, budget: opts?.budget });
    out.log.unshift(`技能包 ${skill} 已就位（入口 ${entry.length} 字）`);
    return out;
  }
  return { block: "", log: [`技能包 ${EXPERT_SKILL} 未安装，@专题 已忽略（不阻断任务）`] };
}
