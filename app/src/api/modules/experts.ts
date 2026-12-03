// 领域专家池 IPC（list_experts 只下发领域专家与内置团；工程角色走独立 @角色命名空间）。
import { invoke } from "@tauri-apps/api/core";
import type { ExpertCatalog } from "../types";
export const expertsApi = {
  /** 专家名册目录（专家团队页展示 + 对话框 @ 召唤候选） */
  listExperts: () => invoke<ExpertCatalog>("list_experts"),
};
