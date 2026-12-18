// Tauri invoke 封装：所有后端 IPC 调用统一走这里（按域拆分后聚合导出）。
import { projectApi } from "./modules/project";
import { brainApi } from "./modules/brain";
import { buildApi } from "./modules/build";
import { skillsApi } from "./modules/skills";
import { expertsApi } from "./modules/experts";
import { connectorApi } from "./modules/connectors";
import { webApi } from "./modules/web";
import { desktopApi } from "./modules/desktop";
import { welfareApi } from "./modules/welfare";
import { systemApi } from "./modules/system";
import { miscApi } from "./modules/misc";
import { runStateApi } from "./modules/runState";
import { evolveApi } from "./modules/evolve";
import { multiendApi } from "./modules/multiend";
import { gitApi } from "./modules/git";
import { terminalApi } from "./modules/terminal";
import { lspApi } from "./modules/lsp";
import { personalityApi } from "./modules/personality";
import { scheduleApi } from "./modules/schedule";
import { buildInfoApi } from "./modules/buildinfo";
import { officeApi } from "./modules/office";
import { videoToolsApi } from "./modules/videoTools";

export * from "./base";
export * from "./types";
export type { MultiEndInfo } from "./modules/multiend";
import type { Artifact } from "./types";

export const api = {
  ...projectApi,
  ...brainApi,
  ...buildApi,
  ...skillsApi,
  ...expertsApi,
  ...connectorApi,
  ...webApi,
  ...desktopApi,
  ...welfareApi,
  ...systemApi,
  ...miscApi,
  ...runStateApi,
  ...evolveApi,
  ...multiendApi,
  ...gitApi,
  ...terminalApi,
  ...lspApi,
  ...personalityApi,
  ...scheduleApi,
  ...buildInfoApi,
  ...officeApi,
  ...videoToolsApi,
};

/**
 * 汇总「当前项目 + 最近项目」dist/ 下的全部产物。
 * 每个游戏/软件都是独立项目目录，只扫当前项目必然只看到一个，
 * 所以产物列表（左栏 + 儿童模式游戏大厅）统一走这里，按修改时间倒序。
 */
export async function listAllArtifacts(currentRoot?: string | null): Promise<Artifact[]> {
  const roots = new Set<string>();
  if (currentRoot && currentRoot.trim()) roots.add(currentRoot);
  /** 平台自己的项目区：只有这里的目录才算「项目」 */
  const PROJECTS_HOME = "webtoexelhm_projects";
  try {
    for (const r of await api.getRecentProjects()) {
      const p = (r.path ?? "").trim();
      if (!p) continue;
      // 最近项目里混进过源码仓库（E:\WebToExe 工业级多智能体工作台\app），
      // 它的 dist/ 是前端构建产物（logo.png 之类），扫进来会让游戏大厅多出
      // 一张 png 卡片、点「打开」看到的是 vue 构建目录 —— 用户侧就是「什么都没得」。
      const inProjects = p.toLowerCase().replace(/\\/g, "/").includes(PROJECTS_HOME);
      const isCurrent = currentRoot ? p === currentRoot.trim() : false;
      if (inProjects || isCurrent) roots.add(p);
    }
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
