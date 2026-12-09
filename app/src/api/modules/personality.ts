// personality 桥：人格文件化（对照 OpenClaw SOUL.md/USER.md 的本地纯文本人格）。
// 人格文件落地 `%APPDATA%/WebToExeLhm/personality/<role_id>.md`，改写文件即改人格。
// 注入语义统一在 Rust 侧 `personality_resolve`：文件优先、配置兜底。
import { invoke } from "@tauri-apps/api/core";

/** 人格文件列表项（Rust `personality_list`） */
export interface PersonalityFileMeta {
  roleId: string;
  name: string;
  chars: number;
}

export const personalityApi = {
  /** 列出全部人格文件 */
  listPersonality: () => invoke<PersonalityFileMeta[]>("personality_list"),
  /** 读取单个人格文件全文（无文件返回 null） */
  loadPersonality: (roleId: string) => invoke<string | null>("personality_load", { roleId }),
  /** 写/覆盖人格文件（纯文本；空串 = 清空文件） */
  savePersonality: (roleId: string, content: string) =>
    invoke<void>("personality_save", { roleId, content }),
  /** 删除人格文件（幂等） */
  deletePersonality: (roleId: string) => invoke<void>("personality_delete", { roleId }),
  /** 注入点统一入口：文件优先、配置兜底（有文件用文件，无文件用 config） */
  resolvePersonality: (roleId: string, config: string | null) =>
    invoke<string>("personality_resolve", { roleId, config }),
};
