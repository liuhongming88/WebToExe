// 内嵌系统终端 IPC：只打开当前项目根目录下的系统默认 shell。
import { invoke } from "@tauri-apps/api/core";

export interface TerminalSession {
  sessionId: string;
  cwd: string;
  shell: string;
}

export interface TerminalOutputPayload {
  sessionId: string;
  data: string;
}

export interface TerminalExitPayload {
  sessionId: string;
  code: number | null;
}

export const terminalApi = {
  terminalOpen: (root: string, cols: number, rows: number) =>
    invoke<TerminalSession>("terminal_open", { root, cols, rows }),
  terminalWrite: (sessionId: string, data: string) =>
    invoke<void>("terminal_write", { sessionId, data }),
  terminalResize: (sessionId: string, cols: number, rows: number) =>
    invoke<void>("terminal_resize", { sessionId, cols, rows }),
  /** 返回会话是否存在；自然退出后的重复关闭返回 false */
  terminalClose: (sessionId: string) => invoke<boolean>("terminal_close", { sessionId }),
};
