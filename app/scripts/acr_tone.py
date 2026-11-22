# -*- coding: utf-8 -*-
"""离线类 Camera Raw 调色引擎（零新增依赖，numpy + PIL）。

复刻 Adobe Camera Raw 核心处理链（顺序参考 ACR 官方 pipeline）：
  1) 白平衡：温度（冷蓝↔暖橙）+ 色调（绿↔洋红）
  2) 色调曲线：曝光(EV,2的幂) → 对比度(S曲线) → 高光/阴影(分区) → 白色/黑色(端点)
  3) HSL：自然饱和度(护肤色,低饱和多提) + 全局饱和度
  4) 清晰度：中频局部对比（大半径 USM）
  5) 锐化：小半径 USM
全部在 [0,255] float 域运算，最后 clip。参数与 ACR 滑块语义一致，可离线批量复现。
"""
from __future__ import annotations
import numpy as np
from PIL import Image, ImageFilter

# 预设：值为 ACR 风格参数。范围见 apply_acr 注释。
PRESETS = {
    "original":   dict(exposure=0.0, contrast=0.0, highlights=0, shadows=0, whites=0, blacks=0,
                       temp=0, tint=0, vibrance=0, saturation=0, clarity=0, sharpen=0),
    "portrait":   dict(exposure=0.15, contrast=12, highlights=-18, shadows=16, whites=8, blacks=-6,
                       temp=6, tint=2, vibrance=22, saturation=4, clarity=12, sharpen=30),
    "warm":       dict(exposure=0.10, contrast=14, highlights=-12, shadows=12, whites=10, blacks=-8,
                       temp=28, tint=4, vibrance=18, saturation=8, clarity=8, sharpen=25),
    "cool":       dict(exposure=0.05, contrast=16, highlights=-20, shadows=14, whites=6, blacks=-10,
                       temp=-26, tint=-2, vibrance=14, saturation=4, clarity=14, sharpen=30),
    "bw":         dict(exposure=0.0, contrast=22, highlights=-24, shadows=18, whites=12, blacks=-12,
                       temp=0, tint=0, vibrance=0, saturation=-100, clarity=20, sharpen=35),
}


def _s_curve(x, strength):
    """对比度 S 曲线：以中灰 0.5 为轴，strength>0 增对比。x in [0,1]."""
    if abs(strength) < 1e-6:
        return x
    s = strength / 100.0
    # 平滑 S：t*(3-2t) 混合，双向可用
    shaped = x * x * (3 - 2 * x)
    return np.clip(x + s * (shaped - x), 0, 1)


def _tone_curve(lum, p):
    """局部色调映射：曝光 → 对比 → 高光/阴影 → 白/黑。lum in [0,1]."""
    x = lum * (2.0 ** float(p.get("exposure", 0)))     # 曝光：EV 乘法
    x = _s_curve(np.clip(x, 0, 1), float(p.get("contrast", 0)))

    # 高光/阴影：用亮度权重只作用于对应区间，避免整体移动
    hl = float(p.get("highlights", 0)) / 100.0
    sh = float(p.get("shadows", 0)) / 100.0
    if hl or sh:
        w_hi = np.clip((x - 0.5) / 0.5, 0, 1) ** 1.5   # 亮部权重
        w_lo = np.clip((0.5 - x) / 0.5, 0, 1) ** 1.5   # 暗部权重
        x = x + hl * w_hi * (1.0 - x) + sh * w_lo * x  # 高光压(负)/阴影提(正)
    x = np.clip(x, 0, 1)

    # 白色/黑色端点：压缩/拉伸两端
    wh = float(p.get("whites", 0)) / 100.0
    bk = float(p.get("blacks", 0)) / 100.0
    if wh:
        x = np.clip(x - wh * (x - 0.5) * np.clip((x - 0.5) / 0.5, 0, 1), 0, 1)
    if bk:
        x = np.clip(x + bk * (0.5 - x) * np.clip((0.5 - x) / 0.5, 0, 1), 0, 1)
    return np.clip(x, 0, 1)


def apply_acr(img, params=None, preset=None):
    """对 PIL Image 应用调色，返回 (PIL Image, 实际用参数 dict)。"""
    p = dict(PRESETS.get(preset, PRESETS["original"])) if preset else dict(PRESETS["original"])
    if params:
        p.update({k: v for k, v in params.items() if k in p})
    arr = np.asarray(img.convert("RGB")).astype(np.float32) / 255.0

    # 1) 白平衡：温度(蓝↔橙) + 色调(绿↔洋红)
    temp = float(p.get("temp", 0)) / 100.0
    tint = float(p.get("tint", 0)) / 100.0
    if temp:
        arr[..., 0] = np.clip(arr[..., 0] + temp * 0.12, 0, 1)  # 暖加红
        arr[..., 2] = np.clip(arr[..., 2] - temp * 0.12, 0, 1)  # 暖减蓝
    if tint:
        arr[..., 1] = np.clip(arr[..., 1] + tint * 0.08, 0, 1)  # 洋红减绿
        arr[..., 0] = np.clip(arr[..., 0] + tint * 0.04, 0, 1)
        arr[..., 2] = np.clip(arr[..., 2] + tint * 0.04, 0, 1)

    # 2) 色调曲线：按感知亮度加权，对每通道做同一曲线（保持色相）
    lum = arr @ np.array([0.299, 0.587, 0.114], dtype=np.float32)
    mapped = _tone_curve(lum, p)
    ratio = np.where(lum > 1e-4, mapped / np.maximum(lum, 1e-4), 1.0)
    ratio = np.clip(ratio, 0, 4)
    arr = np.clip(arr * ratio[..., None], 0, 1)

    # 3) HSL：自然饱和度（低饱和多提、护肤色）+ 全局饱和度
    vib = float(p.get("vibrance", 0)) / 100.0
    sat = float(p.get("saturation", 0)) / 100.0
    if vib or sat:
        mx = arr.max(axis=2); mn = arr.min(axis=2)
        s = np.where(mx > 1e-4, (mx - mn) / np.maximum(mx, 1e-4), 0)
        # 自然饱和：权重 (1-s)，低饱和区域多提；肤色(红高、绿中)略保护
        skin = np.clip((arr[..., 0] - arr[..., 2]) * 2, 0, 1) * np.clip(arr[..., 0] - 0.3, 0, 1)
        w = np.clip(1.0 - s - 0.35 * skin, 0.1, 1.0)
        if vib:
            arr = arr + (arr - mx[..., None]) * (vib * w[..., None])
        if sat:
            arr = mx[..., None] + (arr - mx[..., None]) * (1.0 + sat)
        arr = np.clip(arr, 0, 1)

    out8 = Image.fromarray((arr * 255).astype(np.uint8), "RGB")

    # 4) 清晰度：大半径 USM 提中频（只加局部对比，不动整体色）
    clarity = float(p.get("clarity", 0)) / 100.0
    if abs(clarity) > 1e-6:
        f = np.asarray(out8).astype(np.float32)
        b = np.asarray(out8.filter(ImageFilter.GaussianBlur(8))).astype(np.float32)
        f = f + clarity * 0.9 * (f - b)
        out8 = Image.fromarray(np.clip(f, 0, 255).astype(np.uint8), "RGB")

    # 5) 锐化：小半径 USM
    sharp = float(p.get("sharpen", 0)) / 100.0
    if abs(sharp) > 1e-6:
        f = np.asarray(out8).astype(np.float32)
        b = np.asarray(out8.filter(ImageFilter.GaussianBlur(1.2))).astype(np.float32)
        f = f + sharp * 0.5 * (f - b)
        out8 = Image.fromarray(np.clip(f, 0, 255).astype(np.uint8), "RGB")

    return out8, p


if __name__ == "__main__":
    import sys
    src = sys.argv[1] if len(sys.argv) > 1 else "C:/Users/Administrator/.workbuddy/clipboard-images/clipboard-2026-11-21T13-42-19-778Z-6721bfb4.jpg"
    out = sys.argv[2] if len(sys.argv) > 2 else "d:/WebToExe 工业级多智能体工作台/docs/acr_presets.png"
    im = Image.open(src).convert("RGB")
    # 拼五种预设横向对比
    names = ["original", "portrait", "warm", "cool", "bw"]
    W = 320
    thumbs = []
    for n in names:
        o, _ = apply_acr(im, preset=n)
        thumbs.append((n, o.resize((W, round(im.height * W / im.width)), Image.LANCZOS)))
    H = thumbs[0][1].height
    canvas = Image.new("RGB", (len(thumbs) * W, H + 26), (240, 240, 240))
    from PIL import ImageDraw, ImageFont
    d = ImageDraw.Draw(canvas)
    try:
        font = ImageFont.truetype("C:/Windows/Fonts/msyh.ttc", 15)
    except Exception:
        font = ImageFont.load_default()
    for i, (n, t) in enumerate(thumbs):
        d.text((i * W + 6, 4), n, fill=(20, 20, 20), font=font)
        canvas.paste(t, (i * W, 26))
    canvas.save(out)
    print("ACR 预设对比:", out, canvas.size)
