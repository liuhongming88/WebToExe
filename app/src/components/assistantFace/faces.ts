// 助手圆形表情 · 统一映射（单一事实来源）
//
// 专业 / 开发者 / 儿童三模式共用同一套「圆表情」：
//   idle     → neutral  （待机，平静）
//   thinking → thinking （思考中，手托下巴）——用户指定「思考就切换成思考表情」
//   working  → happy    （执行中，笑脸）——用户指定「工作就是快乐」
//   error    → angry    （异常，红眼）
//   success  → excited  （完成，撒花）
// 子态：listening → running（聆听中·专注带速度线）、speaking → thinking（应答播报）。
// 儿童模式专属：failed → sad（没做到，哭脸）。
//
// 本模块替换原 assistant3d 的 three.js 程序化小人（双形态/骨骼/GLTF 已整体移除），
// 改为静态圆表情图，三模式渲染一致、零 3D 开销。
import happy from "../../assets/assistant/happy.png";
import neutral from "../../assets/assistant/neutral.png";
import thinking from "../../assets/assistant/thinking.png";
import running from "../../assets/assistant/running.png";
import excited from "../../assets/assistant/excited.png";
import angry from "../../assets/assistant/angry.png";
import sad from "../../assets/assistant/sad.png";

/** 五态相位（与 taskStore.status 对齐，外加 success） */
export type AssistantPhase = "idle" | "thinking" | "working" | "error" | "success";

/** 一种表情：图片 + 文案 + 状态色 */
export interface FaceSpec {
  src: string;
  label: string;
  tint: string;
}

/** 主状态 → 圆表情 */
export const PHASE_FACE: Record<AssistantPhase, FaceSpec> = {
  idle: { src: neutral, label: "待机", tint: "#6fd3ff" },
  thinking: { src: thinking, label: "思考中", tint: "#7ea8ff" },
  working: { src: happy, label: "执行中", tint: "#ffab4a" },
  error: { src: angry, label: "异常", tint: "#ff6b6b" },
  success: { src: excited, label: "完成", tint: "#4ade80" },
};

/** 聆听中：专注（带速度线）表情 */
export const LISTENING_FACE: FaceSpec = { src: running, label: "聆听中", tint: "#7ea8ff" };
/** 应答播报：思考表情 */
export const SPEAKING_FACE: FaceSpec = { src: thinking, label: "应答播报", tint: "#7ea8ff" };
/** 儿童模式「没做到」：哭脸 */
export const KID_FAILED_FACE: FaceSpec = { src: sad, label: "没做到", tint: "#ff6b6b" };
