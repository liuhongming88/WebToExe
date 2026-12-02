import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { voice, type SpeechRecognitionLike } from "../src/utils/voiceKernel";

class FakeRecognition {
  static instances: FakeRecognition[] = [];
  lang = "";
  interimResults = true;
  continuous = false;
  maxAlternatives = 1;
  aborted = false;
  onresult: SpeechRecognitionLike["onresult"] = null;
  onend: SpeechRecognitionLike["onend"] = null;
  onerror: SpeechRecognitionLike["onerror"] = null;

  constructor() {
    FakeRecognition.instances.push(this);
  }
  start(): void {}
  stop(): void {
    this.onend?.();
  }
  abort(): void {
    this.aborted = true;
  }
}

describe("统一语音内核 · 会话竞态", () => {
  beforeEach(() => {
    FakeRecognition.instances = [];
    vi.stubGlobal("window", { SpeechRecognition: FakeRecognition });
    voice.stop();
  });

  afterEach(() => {
    for (const rec of FakeRecognition.instances) {
      rec.onresult = null;
      rec.onend = null;
      rec.onerror = null;
    }
    voice.stop();
    vi.unstubAllGlobals();
  });

  it("旧实例的结束事件不会中断新会话", () => {
    const secondStates: boolean[] = [];
    expect(voice.listen({ onFinal: vi.fn() })).toBe(true);
    const first = FakeRecognition.instances[0];
    expect(voice.listen({ onFinal: vi.fn(), onStateChange: (v) => secondStates.push(v) })).toBe(true);
    const second = FakeRecognition.instances[1];
    expect(first.aborted).toBe(true);
    expect(voice.listening).toBe(true);

    first.onend?.();

    expect(voice.listening).toBe(true);
    expect(secondStates).toEqual([true]);
    second.onend?.();
    expect(voice.listening).toBe(false);
  });

  it("旧实例的错误事件不会误报或中断新会话", () => {
    const firstError = vi.fn();
    const secondStates: boolean[] = [];
    voice.listen({ onFinal: vi.fn(), onError: firstError });
    const first = FakeRecognition.instances[0];
    voice.listen({ onFinal: vi.fn(), onStateChange: (v) => secondStates.push(v) });

    first.onerror?.({ error: "aborted" });

    expect(firstError).not.toHaveBeenCalled();
    expect(voice.listening).toBe(true);
    expect(secondStates).toEqual([true]);
  });

  it("旧实例迟到的识别结果不会写回调用方", () => {
    const firstFinal = vi.fn();
    voice.listen({ onFinal: firstFinal });
    const first = FakeRecognition.instances[0];
    voice.listen({ onFinal: vi.fn() });

    first.onresult?.({
      resultIndex: 0,
      results: { length: 1, 0: { isFinal: true, 0: { transcript: "旧会话结果" } } },
    });

    expect(firstFinal).not.toHaveBeenCalled();
  });
});
