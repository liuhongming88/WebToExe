// 滑块验证码缺口识别（纯像素函数）的单元测试。
// 不依赖 canvas/jsdom 布局：直接构造灰度缓冲验证列能量算法。
import { describe, expect, it } from "vitest";
import { detectGapColumn } from "../src/utils/captchaSolver";

/** 构造 w×h 灰度图：平滑底纹 + 指定 x 区间的缺口（更暗） */
function buildImage(w: number, h: number, gapLeft: number, gapWidth: number, gapDark = 60): Uint8Array {
  const gray = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      // 低频横向渐变 + 少量交错纹理，模拟真实验证码背景
      let v = 120 + Math.round(20 * Math.sin(x / 37) + 8 * Math.sin(y / 7));
      if (x >= gapLeft && x < gapLeft + gapWidth) v -= gapDark;
      gray[y * w + x] = Math.max(0, Math.min(255, v));
    }
  }
  return gray;
}

describe("滑块缺口识别 detectGapColumn", () => {
  it("能定位清晰缺口的位置（误差 ≤ 6px）", () => {
    const w = 300;
    const h = 80;
    const gray = buildImage(w, h, 180, 40);
    const res = detectGapColumn(gray, w, h, 40);
    expect(res).not.toBeNull();
    expect(Math.abs(res!.offset - 180)).toBeLessThanOrEqual(6);
    expect(res!.confidence).toBeGreaterThan(1.2);
  });

  it("平滑无缺口图片不瞎猜", () => {
    const w = 300;
    const h = 80;
    const gray = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) gray[y * w + x] = 128;
    }
    expect(detectGapColumn(gray, w, h, 40)).toBeNull();
  });

  it("尺寸过小/缓冲长度不符时安全返回 null", () => {
    expect(detectGapColumn(new Uint8Array(10), 20, 10, 8)).toBeNull();
    expect(detectGapColumn(new Uint8Array(100), 20, 20, 8)).toBeNull();
  });
});
