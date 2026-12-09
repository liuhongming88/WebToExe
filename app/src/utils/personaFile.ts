// 人格文件化注入入口（对照 OpenClaw SOUL.md/USER.md：人格由本地纯文本文件决定）。
//
// 注入语义：**文件优先、配置兜底** —— 用户可以在
// `%APPDATA%/WebToExeLhm/personality/<roleId>.md` 写纯文本人格文件，
// 文件存在就用文件内容覆盖任何面板/注册表配置的 persona；没有文件才用 config。
//
// roleId 覆盖三类注入点：
//   - 开发者模式岗位：`req_advisor` / `coder` / `fixer` / `reviewer`（DEV_JOBS.id）
//   - 专家中心专家：专家 id（experts.json 的键）
//   - 协作室成员：成员 id（agent 或专家 id）
import { api } from "../api/invoke";

/**
 * 注入点统一入口：文件优先、配置兜底。
 * @param roleId 角色 id（决定人格文件名 `<roleId>.md`）
 * @param config 面板/注册表配置的 persona（兜底；可为空串 = 无配置）
 * @returns 最终注入的 persona（可为空串 = 不注入）。任何异常都回退 config，绝不阻断注入。
 */
export async function resolvePersona(roleId: string, config: string): Promise<string> {
  try {
    const file = await api.resolvePersonality(roleId, config || null);
    // 文件优先；IPC 返回空串（文件为空/未覆盖）→ 回退配置
    return file || config || "";
  } catch {
    // 文件缺失/损坏/IPC 异常都不阻断：人格注入是增强，回退配置 persona
    return config || "";
  }
}
