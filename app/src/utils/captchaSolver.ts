// 滑块验证码半自动求解的像素分析工具。
//
// 分工：
//   - 网页桥接（web_ai_bridge.js）只量「手柄/验证码图片」的视口 CSS 矩形；
//   - 平台侧截取右侧网页物理像素图，裁出验证码图片，靠列能量找到缺口；
//   - 由 Rust `computer_drag` 用拟人轨迹真实拖拽（仍走安全审批）。
//
// 识别失败一律返回 null，由调用方回落到现有人工接管提示——绝不猜坐标硬拖。

/** 桥接 `_captcha.sliderInfo()` 回传的滑块几何（视口 CSS 坐标） */
export interface SliderGeom {
  ok: boolean;
  /** 不可自动求解时的原因（点选/扫码类验证等） */
  reason?: string;
  /** 拖拽手柄矩形 */
  handle?: { x: number; y: number; w: number; h: number };
  /** 验证码背景图矩形（缺口所在） */
  image?: { x: number; y: number; w: number; h: number };
  /** 网页视口 CSS 尺寸 */
  viewport?: { w: number; h: number };
  dpr?: number;
}

function clampInt(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(v)));
}

/** 取 [x0, x1] 列在整幅图上的平均灰度 */
function columnMean(gray: Uint8Array | Uint8ClampedArray, w: number, h: number, x0: number, x1: number): number {
  const a = Math.max(0, Math.min(w - 1, x0));
  const b = Math.max(a, Math.min(w - 1, x1));
  let sum = 0;
  let n = 0;
  for (let x = a; x <= b; x++) {
    for (let y = 0; y < h; y++) {
      sum += gray[y * w + x];
      n++;
    }
  }
  return n ? sum / n : 0;
}

/**
 * 灰度列能量缺口定位（纯函数，便于单测）。
 *
 * 滑块验证码的缺口是图片上的一块「错位/变暗」区域，左右两条竖直边会形成明显的
 * 列梯度峰值；再叠加「缺口内部与两侧的亮度差」提高区分度。按缺口宽度把左右两条
 * 边成对打分，取最高分列作为缺口左边缘。
 *
 * @param gray       灰度图（行优先，长度 = width*height）
 * @param width      图片宽（物理像素）
 * @param height     图片高
 * @param pieceWidth 拼图块宽度（物理像素，通常与手柄同宽）
 * @returns 缺口左边缘像素 x 与置信度；不可信时返回 null
 */
export function detectGapColumn(
  gray: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
  pieceWidth: number,
): { offset: number; confidence: number } | null {
  const w = Math.floor(width);
  const h = Math.floor(height);
  if (w < 40 || h < 20 || gray.length < w * h) return null;
  const piece = Math.max(12, Math.min(Math.round(pieceWidth) || Math.round(w * 0.2), Math.floor(w * 0.42)));

  // 每列的竖直梯度能量
  const energy = new Float64Array(w);
  for (let x = 1; x < w - 1; x++) {
    let sum = 0;
    for (let y = 0; y < h; y++) {
      const i = y * w + x;
      sum += Math.abs(gray[i + 1] - gray[i - 1]);
    }
    energy[x] = sum / h;
  }
  // 3 列平滑，抑制 JPEG/缩放噪点
  const smooth = new Float64Array(w);
  for (let x = 1; x < w - 1; x++) smooth[x] = (energy[x - 1] + energy[x] + energy[x + 1]) / 3;

  // 缺口不会贴着最左边（那里是拼图块初始位置）
  const minX = Math.max(4, Math.round(w * 0.1));
  const maxX = w - piece - 3;
  if (maxX <= minX) return null;

  let best = -1;
  let bestX = -1;
  let sum = 0;
  let cnt = 0;
  for (let x = minX; x <= maxX; x++) {
    const edge = smooth[x] + smooth[x + piece];
    const inner = columnMean(gray, w, h, x + 3, x + piece - 3);
    const ring =
      (columnMean(gray, w, h, x - 8, x - 2) + columnMean(gray, w, h, x + piece + 2, x + piece + 8)) / 2;
    const score = edge + Math.abs(inner - ring) * 0.6;
    sum += score;
    cnt++;
    if (score > best) {
      best = score;
      bestX = x;
    }
  }
  if (bestX < 0 || cnt === 0) return null;
  const confidence = best / Math.max(sum / cnt, 0.001);
  // 置信度太低 = 图里没有清晰的缺口特征，宁可不拖
  if (confidence < 1.25 || best < 4) return null;
  return { offset: Math.min(bestX, w - piece), confidence };
}

/** 灰度化（BT.601 加权） */
export function toGray(img: ImageData): Uint8Array {
  const { data } = img;
  const out = new Uint8Array(img.width * img.height);
  for (let i = 0, p = 0; i < out.length; i++, p += 4) {
    out[i] = (data[p] * 0.299 + data[p + 1] * 0.587 + data[p + 2] * 0.114) | 0;
  }
  return out;
}

/** 裁出子矩形（越界自动收敛到图内） */
export function cropImageData(src: ImageData, x: number, y: number, w: number, h: number): ImageData {
  const sx = clampInt(x, 0, src.width - 1);
  const sy = clampInt(y, 0, src.height - 1);
  const cw = clampInt(w, 1, src.width - sx);
  const ch = clampInt(h, 1, src.height - sy);
  const out = new ImageData(cw, ch);
  for (let row = 0; row < ch; row++) {
    const start = ((sy + row) * src.width + sx) * 4;
    out.data.set(src.data.subarray(start, start + cw * 4), row * cw * 4);
  }
  return out;
}

/** PNG data URI → ImageData（浏览器 canvas 解码） */
export async function loadImageData(dataUri: string): Promise<ImageData> {
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error("网页截图解码失败"));
    el.src = dataUri;
  });
  const canvas = document.createElement("canvas");
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("浏览器画布不可用，无法识别缺口");
  ctx.drawImage(img, 0, 0);
  return ctx.getImageData(0, 0, canvas.width, canvas.height);
}

/**
 * 从整幅网页截图里裁出验证码图片并定位缺口。
 *
 * @param shot       网页截图（物理像素）
 * @param shotWidth  截图物理宽
 * @param shotHeight 截图物理高
 * @param geom       桥接回传的视口 CSS 几何
 * @returns 需要向右拖动的 CSS 像素距离与置信度；识别不可信返回 null
 */
export function solveSliderGap(
  shot: ImageData,
  shotWidth: number,
  shotHeight: number,
  geom: SliderGeom,
): { offsetCss: number; confidence: number } | null {
  const { image, handle, viewport } = geom;
  if (!image || !handle || !viewport || viewport.w <= 0 || viewport.h <= 0) return null;
  const scaleX = shotWidth / viewport.w;
  const scaleY = shotHeight / viewport.h;
  if (!(scaleX > 0) || !(scaleY > 0)) return null;

  const crop = cropImageData(shot, image.x * scaleX, image.y * scaleY, image.w * scaleX, image.h * scaleY);
  const gap = detectGapColumn(toGray(crop), crop.width, crop.height, handle.w * scaleX);
  if (!gap) return null;
  return { offsetCss: gap.offset / scaleX, confidence: gap.confidence };
}
