// 启动模式解析：把「首次安装运行默认专业模式」这条产品约定从 App.vue 的隐式
// fall-through 提成显式、可单测的纯函数——将来谁手滑改坏，回归测试当场拦住。
//
// 三模式：pro=专业（默认）/ kid=儿童 / dev=开发者。
// 记忆只用于「恢复上次的选择」：读不到记忆（首次安装、清了 WebView2 数据）时绝不进 kid/dev。

/** pro=专业 / kid=儿童 / dev=开发者 */
export type StartMode = "pro" | "kid" | "dev";

/** 启动模式记忆的 localStorage key */
export const LS_START_MODE = "webtoexe.startMode";

/** 首次安装 / 无记忆 / 记忆为 pro → 专业模式 */
export const DEFAULT_START_MODE: StartMode = "pro";

/**
 * 按持久化记忆解析本次启动该进哪个模式。
 * @param read 记忆读取器（解耦 localStorage，便于单测注入）
 * @param fallback 读不到时回退的模式，默认专业模式
 */
export function resolveStartMode(
  read: (key: string) => string | null = (k) => {
    try {
      return localStorage.getItem(k);
    } catch {
      return null;
    }
  },
  fallback: StartMode = DEFAULT_START_MODE,
): StartMode {
  let saved: string | null;
  try {
    saved = read(LS_START_MODE);
  } catch {
    // 存储不可用（被禁用 / 隐私模式 / 注入的读取器抛错）：回退默认专业模式，绝不抛到启动链
    saved = null;
  }
  if (saved === "kid" || saved === "dev") return saved;
  return fallback;
}

/** 当前两模式开关 → 应写入记忆的启动模式（dev 优先：两者同开时按开发者界面记忆） */
export function encodeStartMode(kid: boolean, dev: boolean): StartMode {
  return dev ? "dev" : kid ? "kid" : "pro";
}