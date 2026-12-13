// 能力探测的共享类型与依赖元数据（被 capability.ts / defineStore 双方共用）。
// 只放「类型 + 纯数据」，不放逻辑——逻辑在 capability.ts。
import type { CodeLanguage } from "../skills";
import type { IntentDomain } from "./intentTypes";

/** 能力三态：available = 直接可用；pending = 等待用户决定部署还是降级；degradable = 已同意降级；blocked = 环境阻断 */
export type CapState = "available" | "pending" | "degradable" | "blocked";

export interface CapCheck {
  id: string;
  name: string;
  state: CapState;
  /** 探测结果（为什么可用 / 为什么不可用） */
  detail: string;
  /** 平台将采用的做法（可用路径 / 降级方案 / 阻断提示） */
  plan: string;
  /** 降级时是否硬性禁止引用该依赖（默认 true；可先尝试、失败再降级的设 false） */
  forbid?: boolean;
}

export interface RequirementSpec {
  goal: string;
  language: CodeLanguage;
  /** WHAT 功能域（data/tool/game/vision/network/audio/""）：主脑生成必须按域锁定，禁止跑偏成其它类型程序 */
  domain: IntentDomain;
  deliverable: string;
  gui: boolean;
  deps: string[];
  checks: CapCheck[];
  /** 编译期归因出来的补充说明（缺头文件 / 已配置但仍失败等） */
  notes: string[];
  feasibility: CapState;
  /** 副脑理解的功能点（计分/倒计时/通关动画…）：主脑生成提示词必须吃到，不只回显 */
  features?: string[];
  /** 副脑理解的约束（离线/单文件/免安装/深色…） */
  constraints?: string[];
  /** 副脑判定的产物名/操作目标（3D迷宫 / src/main.cpp…）：命名与路径据此，不只靠正则 */
  target?: string;
}

export interface BuildDepNote {
  /** 是否有新信息（新依赖 / 新备注 / 状态变化），有则下一轮 Prompt 需要更新 */
  touched: boolean;
  /** 命中的依赖里是否包含已配置环境 */
  configured: boolean;
  /** 是否触发了降级 */
  degraded: boolean;
  names: string[];
}

export interface EnvState {
  qt: boolean;
  opencv: boolean;
  ffmpeg: boolean;
  whisper: boolean;
  qtRoot: string;
  opencvRoot: string;
  ffmpegRoot: string;
}

/** 需要用户决定「部署 or 降级」的重型依赖（前端弹窗用） */
export interface DeployAsk {
  /** 依赖 id（opencv / ffmpeg / whisper） */
  id: string;
  /** 展示名（OpenCV 图像处理库 …） */
  name: string;
  /** install_missing_env 的 libName（opencv / ffmpeg / whisper.cpp） */
  libName: string;
  /** 预估大小（MB），未知省略 */
  sizeMB?: number;
}

export const DEP_META: Record<string, { name: string; kind: "env" | "heavy" }> = {
  qt: { name: "Qt6 桌面框架", kind: "env" },
  opencv: { name: "OpenCV 图像处理库", kind: "env" },
  ffmpeg: { name: "FFmpeg 音视频库", kind: "env" },
  wasapi: { name: "WASAPI 系统音频捕获（COM 接口）", kind: "heavy" },
  whisper: { name: "Whisper 语音识别模型", kind: "heavy" },
};

/** 依赖探测规则（顺序稳定，便于卡片展示） */
export const DEP_RULES: Array<{ id: string; re: RegExp }> = [
  { id: "qt", re: /(qt6?|qt\s*quick|qwidget|qapplication|qml)/i },
  { id: "opencv", re: /(opencv|cv::|图像识别|人脸识别|视觉识别|车牌识别)/i },
  {
    id: "ffmpeg",
    re: /(ffmpeg|libavcodec|libavformat|libavutil|libswscale|视频转码|音视频转码|视频抽帧|录像转码)/i,
  },
  {
    id: "wasapi",
    re: /(wasapi|mmdeviceapi|audioclient|音频捕获|音频采集|采集系统声音|系统音频|声卡|录音|麦克风|loopback)/i,
  },
  { id: "whisper", re: /(whisper|语音识别|语音转文字|语音转写|转写文字)/i },
];
