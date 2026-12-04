export type VoiceCommand =
  | "stop" | "minimize" | "maximize"
  | "openSettings" | "compile";

export interface VoiceRouteContext {
  inputActive: boolean;
  lastHitAt: number;
  now: number;
}

export interface VoiceRouteHit { command: VoiceCommand; label: string; }

export interface VoiceRouteResult {
  hit: VoiceRouteHit | null;
  blocked: boolean;
  reason?: "input-active" | "frequency-gate" | "no-anchor";
}

const EXACT: Record<string, VoiceCommand> = {
  "停止": "stop", "停": "stop",
  "最小化": "minimize", "最大化": "maximize", "还原": "maximize",
  "打开设置": "openSettings", "设置": "openSettings",
  "编译": "compile",
};

const LABELS: Record<VoiceCommand, string> = {
  stop: "停止", minimize: "最小化", maximize: "最大化",
  openSettings: "打开设置", compile: "编译",
};

const MIN_GAP_MS = 800;

function normalize(s: string): string {
  return s.trim().replace(/\s+/g, "").toLowerCase();
}

export function routeVoiceCommand(raw: string, ctx: VoiceRouteContext): VoiceRouteResult {
  const text = normalize(raw);
  if (!text) return { hit: null, blocked: false };

  if (ctx.inputActive) return { hit: null, blocked: true, reason: "input-active" };
  if (ctx.now - ctx.lastHitAt < MIN_GAP_MS) return { hit: null, blocked: true, reason: "frequency-gate" };

  let cmd = EXACT[text];
  if (!cmd) {
    for (const key of Object.keys(EXACT)) {
      if (text.startsWith(key)) { cmd = EXACT[key]; break; }
    }
  }
  if (!cmd) return { hit: null, blocked: false, reason: "no-anchor" };

  const maxLen = Math.max(...Object.keys(EXACT).map((k) => k.length));
  if (text.length > maxLen + 6) return { hit: null, blocked: true, reason: "no-anchor" };

  return { hit: { command: cmd, label: LABELS[cmd] }, blocked: false };
}

export function isHit(r: VoiceRouteResult): r is VoiceRouteResult & { hit: VoiceRouteHit } {
  return r.hit !== null;
}
