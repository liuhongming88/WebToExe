/**
 * 扩展中心 Tab 的安全子集：供「开发终端 → 工具岛」这类深层面板向外请求开页时使用。
 *
 * 为什么单独成文件：`ExtTab` 定义在 ExtensionHub.vue 内部（组件类型不外泄），
 * 而工具岛和 DevTerminal 都要声明同一个事件签名，各写一份联合类型迟早写歪。
 * 这里只列工具岛真正会直达的页，多一个少一个都会被 TS 抓出来。
 */
export type HubTab =
  | "installed"
  | "experts"
  | "discover"
  | "mobile"
  | "models"
  | "mcp"
  | "prompts"
  | "token"
  | "cruise"
  | "roundtable"
  | "multiend"
  | "deck";
