// 视频外部工具 CLI 封装（C 档）：探测依赖 + 后台 spawn（§2.6 四要素）+ 取消。
// 与 skills 的技能引导互补：这里是「按钮级直接调用」，agent 可经 toolRegistry 调 video_tool_run。
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

export interface VideoToolDep {
  name: string;
  found: boolean;
  path: string;
  version: string;
}

export interface VideoToolProbe {
  deps: VideoToolDep[];
  readyPyvideotrans: boolean;
  readyReaVideo: boolean;
}

export interface VideoToolRunRequest {
  /** "pyvideotrans" | "rea-video"（白名单 + 进度标签） */
  tool: string;
  /** 完整 argv：argv[0]=程序，argv[1..]=参数 */
  argv: string[];
  cwd?: string;
  outputDir?: string;
  timeoutSec?: number;
}

export interface VideoToolRunAccepted {
  jobId: string;
  started: boolean;
}

export interface VideoToolProgress {
  jobId: string;
  stream: string;
  text: string;
}

export interface VideoToolDone {
  jobId: string;
  ok: boolean;
  cancelled: boolean;
  timedOut: boolean;
  exitCode: number | null;
  stdoutTail: string;
  stderrTail: string;
  outputs: string[];
}

export const videoToolsApi = {
  videoToolsProbe: () => invoke<VideoToolProbe>("video_tools_probe"),
  videoToolsRun: (req: VideoToolRunRequest) =>
    invoke<VideoToolRunAccepted>("video_tools_run", { req }),
  videoToolsCancel: (jobId: string) => invoke<boolean>("video_tools_cancel", { jobId }),
  onProgress: (cb: (p: VideoToolProgress) => void): Promise<UnlistenFn> =>
    listen<VideoToolProgress>("video-tools://progress", (e) => cb(e.payload)),
  onDone: (cb: (d: VideoToolDone) => void): Promise<UnlistenFn> =>
    listen<VideoToolDone>("video-tools://done", (e) => cb(e.payload)),
};
