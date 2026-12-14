// exePlugin 桥：拖入 exe/快捷方式 → 自动识别路径 → 接入 exe 插件。
// 核心：.lnk 由后端 COM IShellLink 解析真实目标；注册持久化 app_data_root/exe_plugins.json。
// 运行复用 open_app（安全门已有），本模块只做只读注册/管理。
import { invoke } from "@tauri-apps/api/core";

/** 单条 exe 插件（后端 commands/exe_plugin.rs） */
export interface ExePlugin {
  id: string;
  name: string;
  /** 真实可执行文件绝对路径（.lnk 已解析） */
  path: string;
  /** 来源（拖入的原始路径；.exe 时同 path） */
  source: string;
  version: string;
  publisher: string;
  addedAt: number;
}

export const exePluginApi = {
  /** 拖入路径 → 解析真实 exe → 注册（按路径去重）→ 返回插件 */
  exePluginImport: (path: string) => invoke<ExePlugin>("exe_plugin_import", { path }),
  /** 全部已接入插件（接入时间倒序） */
  exePluginList: () => invoke<ExePlugin[]>("exe_plugin_list"),
  /** 删除一条插件，返回剩余列表 */
  exePluginDelete: (id: string) => invoke<ExePlugin[]>("exe_plugin_delete", { id }),
};
