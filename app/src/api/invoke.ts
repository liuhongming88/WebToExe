// Tauri invoke 封装：所有后端 IPC 调用统一走这里（按域拆分后聚合导出）。
import { projectApi } from "./modules/project";
import { brainApi } from "./modules/brain";
import { buildApi } from "./modules/build";
import { skillsApi } from "./modules/skills";
import { connectorApi } from "./modules/connectors";
import { webApi } from "./modules/web";
import { desktopApi } from "./modules/desktop";
import { welfareApi } from "./modules/welfare";
import { systemApi } from "./modules/system";
import { miscApi } from "./modules/misc";
import { runStateApi } from "./modules/runState";
import { evolveApi } from "./modules/evolve";

export * from "./base";
export * from "./types";
import type { Artifact } from "./types";

export const api = {
  ...projectApi,
  ...brainApi,
  ...buildApi,
  ...skillsApi,
  ...connectorApi,
  ...webApi,
  ...desktopApi,
  ...welfareApi,
  ...systemApi,
  ...miscApi,
  ...runStateApi,
  ...evolveApi,
};

/**
 * 汇总「当前项目 + 最近项目」dist/ 下的全部产物。
 * 每个游戏/软件都是独立项目目录，只扫当前项目必然只看到一个，
 * 所以产物列表（左栏 + 儿童模式游戏大厅）统一走这里，按修改时间倒序。
 */
export async function listAllArtifacts(currentRoot?: string | null): Promise<Artifact[]> {
  const roots = new Set<string>();
  if (currentRoot && currentRoot.trim()) roots.add(currentRoot);
  try {
    for (const r of await api.getRecentProjects()) roots.add(r.path);
  } catch {
    // 工作区记忆不可读时只看当前项目
  }
  const all: Artifact[] = [];
  await Promise.all(
    [...roots].map(async (root) => {
      try {
        const list = await api.listArtifacts(root);
        for (const a of list) all.push({ ...a, root });
      } catch {
        // 项目已被删除 / 不可访问：跳过，不影响其它项目
      }
    }),
  );
  return all.sort((a, b) => b.modifiedMs - a.modifiedMs);
}
