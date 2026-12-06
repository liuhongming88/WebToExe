// P0 死循环熔断：思考流重复检测纯函数单测。
// 真机 2026-12-05：免费模型在一条思考链里把同一段话重复 5–7 遍、思考 366s 不推进。
// 这里覆盖「命中 / 不误伤 / 窗口淘汰 / 复位」四类边界。
import { describe, expect, it } from "vitest";
import {
  createLoopGuardState,
  pushToLoopGuard,
  resetLoopGuard,
} from "../src/utils/streamLoopGuard";

// 29 个中文字符，稳定超过默认 minUnit(24)
const UNIT = "这句话足够长并且会被片段计数器记录下来用于检测重复的内容片段";

function feed(chunks: string[]) {
  const state = createLoopGuardState();
  let hit = { looped: false } as ReturnType<typeof pushToLoopGuard>;
  for (const c of chunks) hit = pushToLoopGuard(state, c);
  return { state, hit };
}

describe("streamLoopGuard 思考打转检测", () => {
  it("同一段内容在不同前缀下重复 3 次 → 命中", () => {
    const { hit } = feed([
      `让我先想一想。${UNIT}。`,
      `换个角度。${UNIT}。`,
      `再想想。${UNIT}。`,
    ]);
    expect(hit.looped).toBe(true);
    expect(hit.kind).toBe("unit");
    expect(hit.count).toBeGreaterThanOrEqual(3);
    expect(hit.repeated).toContain("片段计数器");
  });

  it("完全相同的长增量连续 3 次 → 命中（chunk 兜底）", () => {
    const long = "这是一段明显超过四十个字符的完全相同的增量文本，用于触发兜底判定逻辑并确保长度确实足够长。";
    const { hit } = feed([long, long, long]);
    expect(hit.looped).toBe(true);
    expect(hit.kind).toBe("chunk");
  });

  it("无标点的整段复读也能兜住（长尾探测）", () => {
    const state = createLoopGuardState();
    // UNIT 29 字 < 40，不会触发 chunk 兜底；靠 tail 内后缀重复计数命中
    expect(pushToLoopGuard(state, UNIT).looped).toBe(false);
    expect(pushToLoopGuard(state, UNIT).looped).toBe(false);
    const hit = pushToLoopGuard(state, UNIT);
    expect(hit.looped).toBe(true);
    expect(hit.kind).toBe("unit");
  });

  it("正常推进的不同推理不误判", () => {
    const { hit } = feed([
      "先确认项目根目录下有没有现有源码。",
      "再决定是新建项目还是在现有文件上做最小改动。",
      "然后检查编译工具链是否就绪。",
      "最后跑一次构建并验证产物能不能启动。",
      "如果失败，根据结构化错误定点修复。",
    ]);
    expect(hit.looped).toBe(false);
  });

  it("短句重复（低于最小片段长度）不误判", () => {
    const { hit } = feed(Array.from({ length: 10 }, () => "好的。"));
    expect(hit.looped).toBe(false);
  });

  it("只重复 2 次（未达阈值）不误判", () => {
    const { hit } = feed([`第一次。${UNIT}。`, `第二次。${UNIT}。`]);
    expect(hit.looped).toBe(false);
  });

  it("窗口外的历史片段被淘汰，不参与计数", () => {
    const state = createLoopGuardState();
    // 先出现一次目标片段
    expect(pushToLoopGuard(state, `开场。${UNIT}。`).looped).toBe(false);
    // 再塞 40 个互不相同、足够长的片段，把目标片段挤出窗口
    for (let i = 0; i < 40; i += 1) {
      pushToLoopGuard(state, `第 ${i} 个互不相同的推理句子用于挤出窗口并保持足够长度。`);
    }
    // 目标片段再出现一次：窗口内只剩它自己，不该命中
    expect(pushToLoopGuard(state, `收尾。${UNIT}。`).looped).toBe(false);
  });

  it("reset 后重新开始计数", () => {
    const state = createLoopGuardState();
    pushToLoopGuard(state, `一。${UNIT}。`);
    pushToLoopGuard(state, `二。${UNIT}。`);
    resetLoopGuard(state);
    expect(pushToLoopGuard(state, `三。${UNIT}。`).looped).toBe(false);
    expect(state.units.length).toBe(1);
  });
});
