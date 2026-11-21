// read_skill 工具的安全闸：只允许读取「已安装技能」目录内的文本资料。
//
// 威胁模型：模型可能被内容注入诱导去读任意路径（C:\Users\...\id_rsa、
// ../../../../ 越权、绝对路径、UNC、软链逃逸）。这里做两道闸：
//   1) 技能名白名单：必须在 skills store 的已安装列表里（ext__ 前缀也认）；
//   2) 相对路径字符白名单 + 拒绝 .. / 绝对路径 / 盘符 / UNC / 控制字符。
// Rust 侧 read_skill_asset 另有 canonicalize 后的根目录包含校验（软链也逃不出去），
// 这里是第一道，目的是给出可读错误、不发无谓 IPC。

const REL_RE = /^[A-Za-z0-9._\-/\u4e00-\u9fa5]{1,512}$/;

export interface SkillReadRequest {
  name: string;
  /** 包内相对路径；空 = 读技能入口 SKILL.md */
  path?: string;
}

export type SkillReadViolation =
  | "SKILL_NAME_EMPTY"
  | "SKILL_NAME_INVALID"
  | "SKILL_NOT_INSTALLED"
  | "SKILL_PATH_INVALID";

export type SkillReadVerdict =
  | { ok: true; name: string; path: string }
  | { ok: false; code: SkillReadViolation; message: string };

/** 已安装名单归一化：外部目录在平台侧带 ext__ 前缀，两种写法都认。 */
function normalizeId(name: string): string {
  return (name || "").replace(/^ext__/i, "").trim().toLowerCase();
}

export function checkSkillRead(
  req: SkillReadRequest,
  installed: string[],
): SkillReadVerdict {
  const rawName = (req.name ?? "").trim();
  if (!rawName) return { ok: false, code: "SKILL_NAME_EMPTY", message: "skill 参数必填（已安装技能名）" };
  if (rawName.length > 64 || /[\\/:*?"<>|\0]/.test(rawName) || rawName.includes("..")) {
    return { ok: false, code: "SKILL_NAME_INVALID", message: `非法技能名：${rawName}` };
  }
  const known = (installed ?? []).some((n) => normalizeId(n) === normalizeId(rawName));
  if (!known) {
    return {
      ok: false,
      code: "SKILL_NOT_INSTALLED",
      message: `技能「${rawName}」未安装，拒绝读取。可用技能见技能列表（安装目录 skills/）。`,
    };
  }
  // 命中真实 id 写法（local 名或 ext__ 名），下游按它读盘
  const real = (installed ?? []).find((n) => normalizeId(n) === normalizeId(rawName))!;

  const rel = (req.path ?? "").trim().replace(/\\/g, "/");
  if (!rel) return { ok: true, name: real, path: "" };
  const invalid =
    rel.length > 512 ||
    rel.startsWith("/") ||
    rel.startsWith("~") ||
    rel.startsWith("\\\\") ||
    /^[a-zA-Z]:/.test(rel) ||
    rel.includes("..") ||
    !REL_RE.test(rel);
  if (invalid) {
    return {
      ok: false,
      code: "SKILL_PATH_INVALID",
      message: `非法资料路径：${rel}（只接受包内相对路径，如 references/workflow.md）`,
    };
  }
  return { ok: true, name: real, path: rel };
}
