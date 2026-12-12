/**
 * 依赖一键部署状态（requirement 子模块，P2-10 第三步）：
 * 跨会话记忆 + 部署弹窗决策回调。纯模块状态，零 store 依赖，可独立单测。
 */
export const LS_DEPLOYED = "webtoexe.dep.deployed";
export const LS_FORCE_DEGRADE = "webtoexe.dep.forceDegrade";

/** 依赖 id → install_missing_env 入参（与 Rust header_for_lib 的 libName 对齐） */
export const DEPLOY_META: Record<string, { libName: string; sizeMB?: number }> = {
  opencv: { libName: "opencv", sizeMB: 95 },
  ffmpeg: { libName: "ffmpeg", sizeMB: 80 },
  whisper: { libName: "whisper.cpp" },
};

/** 部署弹窗的决策回调：analyze 会挂起等待用户点「部署」或「强制降级」 */
let deployResolver: ((choice: "deploy" | "degrade") => void) | null = null;

/** 挂起部署决策回调（定义在子模块内，避免消费方直接改写模块级绑定） */
export function setDeployResolver(fn: ((choice: "deploy" | "degrade") => void) | null): void {
  deployResolver = fn;
}

/** 取出并清空部署决策回调（一次性消费，避免悬挂引用） */
export function takeDeployResolver(): ((choice: "deploy" | "degrade") => void) | null {
  const fn = deployResolver;
  deployResolver = null;
  return fn;
}

/** 读取已一键部署成功的依赖 id（跨会话记忆，避免重复询问） */
export function readDeployed(): string[] {
  try {
    const raw = JSON.parse(localStorage.getItem(LS_DEPLOYED) ?? "[]");
    return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}
