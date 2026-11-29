// 领域专家池 IPC（list_experts 下发名册：16 领域专家 + 3 内置团）。
import { invoke } from "@tauri-apps/api/core";
import type { ExpertCatalog } from "../types";
export const expertsApi = {
  /** 专家名册目录（专家团队页展示 + 对话框 @ 召唤候选） */
  listExperts: () => invoke<ExpertCatalog>("list_experts"),
};
