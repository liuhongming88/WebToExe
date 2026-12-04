/**
 * L7 语音内核（S1 阶段）：统一「能听 + 能说」的单例语音中枢。
 *
 * 背景：此前 4 个组件（MainLayout / FloatingDock / KidHome / DevTerminal）各写了一份
 * Web Speech API SpeechRecognition 实例，重复声明、重复建实例、重复处理错误——
 * 且都只「能听」不「能说」。
 *
 * 本内核把「能听（SpeechRecognition）」收敛为**全局唯一实例**（互斥：后开先停），
 * 把「能说（speechSynthesis 本地 TTS）」补上，构成 S1「能听能说」基础闭环；
 * 后续 S2 再基于本内核做「随时打断（barge-in）」（`bargeIn()` 已留好挂点）。
 *
 * 设计约束：
 * - 单例：任何时刻最多一个 recognition 在听；`listen()` 会先停掉上一个。
 * - 各调用方只传 `onFinal/onInterim/onError` 回调，结果处理仍归各自业务。
 * - 绝不静默失败：`onError` 必须能触发；不支持时 `listen()` 返回 false。
 * - TTS 为增强：`speak()` 不支持时静默跳过（不阻断主流程）。
 */

/** 最小 SpeechRecognition 声明（Tauri WebView2 支持；TS lib.dom 未内置）。 */
export interface SpeechRecognitionLike {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  maxAlternatives?: number;
  start(): void;
  stop(): void;
  abort(): void;
  onresult:
    | ((e: {
        resultIndex: number;
        results: {
          length: number;
          [i: number]: { isFinal: boolean; [j: number]: { transcript: string } };
        };
      }) => void)
    | null;
  onend: (() => void) | null;
  onerror: ((e: { error: string }) => void) | null;
}

export interface VoiceListenOptions {
  /** 识别语言，默认 zh-CN */
  lang?: string;
  /** 是否连续听（一句话说完是否自动停），默认 false（单句，说完即停） */
  continuous?: boolean;
  /** 是否实时渲染中间结果，默认 true */
  interimResults?: boolean;
  /** 一句话说完的最终文本 */
  onFinal: (text: string) => void;
  /** 实时中间结果（边说边渲染） */
  onInterim?: (text: string) => void;
  /** 监听状态变化（开始听/停止听） */
  onStateChange?: (listening: boolean) => void;
  /**
   * 出错（不支持/被拒/识别失败）。
   * `code` 为原始识别错误码（not-allowed / no-speech / aborted / network …），
   * 调用方可据此决定是否静默（如连续听模式对 no-speech 自然停顿不打扰）。
   */
  onError?: (message: string, code?: string) => void;
}

function recognitionCtor(): (new () => SpeechRecognitionLike) | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as {
    SpeechRecognition?: new () => SpeechRecognitionLike;
    webkitSpeechRecognition?: new () => SpeechRecognitionLike;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

class VoiceKernel {
  private recognition: SpeechRecognitionLike | null = null;
  private _listening = false;

  // barge-in 手动触发挂点（L8 S2 精简版：仅手动，不自动 VAD）
  private onBargeIn: (() => void) | null = null;

  /** 是否正在听（供 UI 显示麦克风状态） */
  get listening(): boolean {
    return this._listening;
  }

  /** 本机是否支持 SpeechRecognition（能听） */
  get listenSupported(): boolean {
    return recognitionCtor() !== null;
  }

  /** 本机是否支持 speechSynthesis（能说） */
  get ttsSupported(): boolean {
    return typeof window !== "undefined" && "speechSynthesis" in window;
  }

  /**
   * 开始听。**全局互斥**：若已有实例在听，先停掉（后开先停），确保同一时刻
   * 只有一个 recognition 在跑——这是「合并 3 个单工实例」的核心。
   * @returns 是否成功启动（false = 不支持，调用方应提示用户）
   */
  listen(opts: VoiceListenOptions): boolean {
    const Ctor = recognitionCtor();
    if (!Ctor) {
      opts.onError?.("当前环境不支持语音输入（需 Chromium 内核 WebView2）");
      return false;
    }
    // 互斥：先停上一个（停的瞬间会清掉旧的 state 监听，下面重新挂新的）
    this.stop();
    // 状态回调桥接：本实例只认一个监听方（后开先停，天然单订阅）
    this.setStateListener(opts.onStateChange ?? null);

    const rec = new Ctor();
    rec.lang = opts.lang || "zh-CN";
    rec.interimResults = opts.interimResults ?? true;
    rec.continuous = opts.continuous ?? false;
    if ("maxAlternatives" in rec) (rec as SpeechRecognitionLike & { maxAlternatives?: number }).maxAlternatives = 1;

    let finalText = "";
    rec.onresult = (e) => {
      // 旧会话即使晚到结果，也不能再改写任何调用方草稿
      if (this.recognition !== rec) return;
      let finalAdd = "";
      let interim = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        const t = r[0]?.transcript ?? "";
        if (r.isFinal) finalAdd += t;
        else interim += t;
      }
      // 同时给中间与最终：连续听模式下一条事件可能两者兼有，都保留（不互相吞）。
      if (interim) opts.onInterim?.(interim);
      if (finalAdd) {
        finalText = (finalText + finalAdd).trim();
        opts.onFinal(finalText);
      }
    };
    rec.onend = () => {
      // abort 后旧实例仍可能异步触发 onend；只有当前实例才能结束当前会话
      if (this.recognition !== rec) return;
      this.recognition = null;
      this.setListening(false);
      // 未产出任何最终文本且静默结束（如误触）——不报错，交给调用方决定
    };
    rec.onerror = (e) => {
      // 被替换实例的 aborted / error 只属于旧会话，不打扰新调用方
      if (this.recognition !== rec) return;
      const code = e.error;
      if (code === "not-allowed" || code === "audio-capture") {
        opts.onError?.("麦克风被拒绝：请在 系统设置 → 隐私 → 麦克风 允许「桌面应用访问麦克风」后重试", code);
      } else if (code === "no-speech") {
        opts.onError?.("没有听到声音，请靠近麦克风再试一次", code);
      } else {
        opts.onError?.(`语音识别出错：${code}`, code);
      }
      this.recognition = null;
      this.setListening(false);
    };

    this.recognition = rec;
    this.setListening(true);
    try {
      rec.start();
    } catch {
      opts.onError?.("语音识别启动失败，请重试");
      this.recognition = null;
      this.setListening(false);
      return false;
    }
    return true;
  }

  /** 停止听（手动停止或切上下文时调用）。 */
  stop(): void {
    if (this.recognition) {
      try {
        this.recognition.abort();
      } catch {
        /* 已结束 */
      }
      this.recognition = null;
    }
    this.setListening(false);
  }

  private setListening(v: boolean): void {
    if (this._listening === v) return;
    this._listening = v;
    // 通知当前监听方（由 listen 注入的回调经 stop 链触达；无状态变更则不打扰）
    this.onStateChangeCb?.(v);
  }

  /** 供 listen() 注入的状态回调（单一监听方）。 */
  private onStateChangeCb: ((v: boolean) => void) | null = null;
  // listen() 已在调用处保存 opts，这里通过闭包把回调挂到实例上（见 listen 内）。
  // 说明：onStateChange 由调用方在 opts 里提供，此处通过 setStateListener 桥接。
  setStateListener(cb: ((v: boolean) => void) | null): void {
    this.onStateChangeCb = cb;
  }

  /**
   * 能说：本地 TTS 播报（speechSynthesis）。
   * 不支持时静默跳过（TTS 是增强，绝不阻断主流程）。
   */
  speak(text: string, opts?: { rate?: number; pitch?: number; lang?: string }): boolean {
    if (!this.ttsSupported) return false;
    const t = String(text ?? "").trim();
    if (!t) return false;
    try {
      const u = new SpeechSynthesisUtterance(t);
      u.lang = opts?.lang || "zh-CN";
      if (opts?.rate !== undefined) u.rate = opts.rate;
      if (opts?.pitch !== undefined) u.pitch = opts.pitch;
      window.speechSynthesis.speak(u);
      return true;
    } catch {
      return false;
    }
  }

  /** 停止播报（S2 随时打断挂点）。 */
  cancelSpeak(): void {
    if (!this.ttsSupported) return;
    try {
      window.speechSynthesis.cancel();
    } catch {
      /* 忽略 */
    }
  }

  /** 注册 barge-in 回调：VAD 检测到人声时调用（通常启动 listen）。 */
  setBargeInHandler(cb: (() => void) | null): void {
    this.onBargeIn = cb;
  }

  /** 主动触发 barge-in（取消 TTS + 通知回调）。 */
  bargeIn(): void {
    this.cancelSpeak();
    const cb = this.onBargeIn;
    if (cb) {
      try { cb(); } catch { /* 忽略 */ }
    }
  }

  /** 是否正在播报（S2 随时打断判断用）。 */
  get speaking(): boolean {
    return this.ttsSupported && window.speechSynthesis.speaking;
  }

  /** 「回复自动语音播报」偏好是否开启（默认开，用户拍板「回复要说话」；持久化到 localStorage）。 */
  get ttsReply(): boolean {
    try {
      // 默认开：未显式写入视为开启；仅显式写入 "0" 才关闭（与 setTtsReply 的 "1"/"0" 对应）。
      return localStorage.getItem(LS_TTS_REPLY) !== "0";
    } catch {
      return true;
    }
  }

  setTtsReply(on: boolean): void {
    try {
      localStorage.setItem(LS_TTS_REPLY, on ? "1" : "0");
    } catch {
      /* 忽略 */
    }
  }

  /**
   * 播报助手回复：仅当用户开启「语音播报回复」且本机支持 TTS 时才念。
   * S1 基础闭环挂点——orchestrator 在闲聊回合拿到最终回复后调用。
   */
  speakReply(text: string): boolean {
    if (!this.ttsReply) return false;
    return this.speak(text);
  }
}

/** localStorage 键：助手回复自动语音播报（默认开）。 */
const LS_TTS_REPLY = "webtoexe.ttsReply";

/** 全局单例：整个应用共用同一份能听/能说能力。 */
export const voice = new VoiceKernel();
