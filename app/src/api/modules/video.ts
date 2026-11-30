// 视频生成终端：IPC 封装（三条能力 + 交接 + 分镜读取）
import { invoke } from "@tauri-apps/api/core";

/** 出片依赖真探测结果 */
export interface VideoDeps {
  ffmpeg: string;
  ffprobe: string;
  chrome: string;
  hyperframes: string;
  ready: boolean;
  missing: string[];
}

/** 一镜（字段与后端 Scene 对齐） */
export interface Scene {
  kind: string;
  intent: string;
  motion: boolean;
  duration: number;
  say: string;
}

export interface DeliveryPromise {
  motion: boolean;
  narration: boolean;
  realFootage: boolean;
  music: boolean;
  subtitles: boolean;
}

export interface QualityGateInput {
  scenes: Scene[];
  deliveryPromise?: Partial<DeliveryPromise>;
  renderRuntime?: string;
  targetDuration?: number;
}

export interface DimScore {
  dimension: string;
  score: number;
  reason: string;
}

export interface PromiseViolation {
  promise: string;
  expected: boolean;
  actual: string;
  level: "blocked" | "warn" | string;
}

export interface QualityGateResult {
  passed: boolean;
  average: number;
  verdict: "strong" | "acceptable" | "revise" | "fail" | string;
  dimensions: DimScore[];
  promiseViolations: PromiseViolation[];
  message: string;
}

export interface ProbeInfo {
  duration: number;
  width: number;
  height: number;
  frames: number;
  codec: string;
  sizeBytes: number;
}

export interface RenderRequest {
  workspace: string;
  output: string;
  width?: number;
  height?: number;
  noBrowserGpu?: boolean;
  cli?: string;
  /** 分镜：目录里没有 index.html 时后端先按它生成合成工程（已有工程不动） */
  scenes?: Scene[];
  project?: string;
  title?: string;
}

export interface RenderResult {
  ok: boolean;
  output: string;
  probe: ProbeInfo | null;
  error: string;
  logTail: string;
  elapsedSeconds: number;
}

/** 外部客户端（文影工坊）推过来的交接单 */
export interface VideoHandoff {
  scenePlan: string;
  project: string;
  title: string;
}

export interface PlanFile {
  path: string;
  scenes: Scene[];
}

/** 用户手工指定的依赖路径（%APPDATA%\WebToExeLhm\video_deps.json） */
export interface DepsConfig {
  ffmpeg: string;
  ffprobe: string;
  chrome: string;
}

/** 分镜 → 合成工程（写 index.html），返回工程信息 */
export interface BuildRequest {
  scenes: Scene[];
  project: string;
  title: string;
  dir: string;
  width?: number;
  height?: number;
}

export interface BuildResult {
  ok: boolean;
  dir: string;
  indexHtml: string;
  totalDuration: number;
  scenes: number;
  /** 目录里原有 index.html 不是本平台生成的，已改名备份 */
  replacedExisting: boolean;
  error: string;
}

export const videoApi = {
  videoStatus: () => invoke<VideoDeps>("video_status"),
  /** 手工指定 ffmpeg / ffprobe / chrome 路径：校验存在 + 落盘 + 回最新探测 */
  videoSetDeps: (kind: "ffmpeg" | "ffprobe" | "chrome", path: string) =>
    invoke<VideoDeps>("video_set_deps", { kind, path }),
  videoDepsConfig: () => invoke<DepsConfig>("video_deps_config"),
  videoQualityGate: (input: QualityGateInput) =>
    invoke<QualityGateResult>("video_quality_gate", { input }),
  videoRender: (req: RenderRequest) => invoke<RenderResult>("video_render", { req }),
  /** 分镜 → 合成工程：没有 index.html 的目录渲染不出片，先由它生成 */
  videoBuildProject: (req: BuildRequest) =>
    invoke<BuildResult>("video_build_project", { req }),
  videoTakeHandoff: () => invoke<VideoHandoff | null>("video_take_handoff"),
  videoHandoffPending: () => invoke<boolean>("video_handoff_pending"),
  videoLoadPlan: (path: string) => invoke<PlanFile>("video_load_plan", { path }),
};
