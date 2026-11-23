// Tauri 基础能力：invoke 安全封装与错误信息提取。
import { invoke } from "@tauri-apps/api/core";
import type { AppErrorPayload } from "./types";

export function errMsg(e: unknown): string {
  const x = e as AppErrorPayload;
  if (x && x.message) return x.message;
  return String(e);
}

/** Tauri JS bridge 是否已就绪（dev 模式 HMR / 首帧加载期间可能未注入） */
export function isTauriReady(): boolean {
  try {
    // Tauri v2 在 window 上挂 __TAURI_INTERNALS__（dev 模式首帧前可能不存在）
    const w = window as unknown as Record<string, unknown>;
    return typeof w.__TAURI_INTERNALS__ !== "undefined";
  } catch {
    return false;
  }
}

/** 安全版 invoke：Tauri 未就绪时返回 null 而不是抛出 "Cannot read properties of undefined"。
 *  只有首帧/热重载期间需要它，正常流程仍然直接用强类型的 `invoke()`。 */
export async function invokeSafe<T>(cmd: string, args?: Record<string, unknown>): Promise<T | null> {
  if (!isTauriReady()) return null;
  try {
    return await invoke<T>(cmd, args ?? {});
  } catch {
    return null;
  }
}
