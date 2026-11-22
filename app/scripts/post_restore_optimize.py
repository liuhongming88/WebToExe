# -*- coding: utf-8 -*-
"""修复后优化两条路对比：像素增加(超分放大) vs 调色(影调/色彩/锐度)。

修复后图 = 人为模糊 -> RL 反卷积。从它出发分四条路：
  1) 原样（修复后基准）
  2) 只调色：对比度/饱和度/局部对比度/温和锐化，尺寸不变
  3) 只加像素：Lanczos 2x 放大，尺寸翻倍但不产生新细节
  4) 调色 + 加像素：先调色再放大
"""
from __future__ import annotations
import sys
import numpy as np
from PIL import Image, ImageFilter, ImageEnhance, ImageDraw, ImageFont

SRC = "C:/Users/Administrator/.workbuddy/clipboard-images/clipboard-2026-11-21T13-42-19-778Z-6721bfb4.jpg"
OUT = "d:/WebToExe 工业级多智能体工作台/docs/post_restore_optimize_compare.png"
SIGMA, RL_ITERS, SCALE = 2.2, 80, 2

# ---- 基础算子（自包含）----
def gauss_psf(size, sigma):
    ax = np.arange(-(size // 2), size // 2 + 1)
    xx, yy = np.meshgrid(ax, ax)
    k = np.exp(-(xx ** 2 + yy ** 2) / (2 * sigma ** 2))
    return k / k.sum()


def blur(img, psf):
    p = psf.shape[0] // 2
    out = np.zeros_like(img, dtype=float)
    pad = np.pad(img.astype(float), ((p, p), (p, p), (0, 0)), mode="reflect")
    for i in range(psf.shape[0]):
        for j in range(psf.shape[1]):
            out += psf[i, j] * pad[i:i + img.shape[0], j:j + img.shape[1], :]
    return np.clip(out, 0, 255).astype(np.uint8)


def conv_sep(img, k, axis):
    pad = len(k) // 2
    out = np.zeros_like(img)
    if axis == 1:
        p = np.pad(img, ((0, 0), (pad, pad)), mode="reflect")
        for i, ki in enumerate(k):
            if ki:
                out += ki * p[:, i:i + img.shape[1]]
    else:
        p = np.pad(img, ((pad, pad), (0, 0)), mode="reflect")
        for i, ki in enumerate(k):
            if ki:
                out += ki * p[i:i + img.shape[0], :]
    return out


def fast_rl(blurred_img, iters, kernel):
    f = np.clip(blurred_img.astype(float), 1, 255)
    for _ in range(iters):
        for c in range(3):
            be = conv_sep(conv_sep(f[..., c], kernel, 1), kernel, 0)
            ratio = blurred_img[..., c].astype(float) / np.maximum(be, 1e-6)
            f[..., c] *= conv_sep(conv_sep(ratio, kernel, 1), kernel, 0)
    return np.clip(f, 0, 255).astype(np.uint8)


def psnr(a, b):
    mse = np.mean((a.astype(float) - b.astype(float)) ** 2)
    return 99.0 if mse < 1e-9 else 10 * np.log10(255 ** 2 / mse)


# ---- 1. 造一张"修复后"的图 ----
orig_im = Image.open(SRC).convert("RGB")
crop = np.asarray(orig_im.crop((880, 130, 1320, 660)))   # 人脸特写 440x530
psf = gauss_psf(15, SIGMA)
blurred = blur(crop, psf)
kernel1d = psf[psf.shape[0] // 2, :]
restored = fast_rl(blurred, RL_ITERS, kernel1d)

# ---- 2. 两条优化路 ----
def color_grade(arr, contrast=1.18, color=1.12, usm_amount=0.35, usm_radius=1.2):
    """调色：全局对比度 + 饱和度 + 局部对比度(USM 提中频)。"""
    im = Image.fromarray(arr)
    im = ImageEnhance.Contrast(im).enhance(contrast)
    im = ImageEnhance.Color(im).enhance(color)
    f = np.asarray(im).astype(float)
    b = np.asarray(im.filter(ImageFilter.GaussianBlur(usm_radius))).astype(float)
    return np.clip(f + usm_amount * (f - b), 0, 255).astype(np.uint8)


def upscale(arr, scale):
    """像素增加：Lanczos 插值放大，只增像素数量、不产生真实细节。"""
    h, w = arr.shape[:2]
    return np.asarray(Image.fromarray(arr).resize((w * scale, h * scale), Image.LANCZOS))


graded = color_grade(restored)              # 只调色，尺寸不变
upscaled = upscale(restored, SCALE)         # 只加像素
grade_then_up = upscale(graded, SCALE)      # 先调色再放大

# 参考：原图同样放大，作为放大组的 PSNR 标准答案
orig_up = upscale(crop, SCALE)

results = [
    ("① 修复后基准 (RL)", restored, f"{restored.shape[1]}x{restored.shape[0]}", psnr(crop, restored)),
    ("② 只调色 (尺寸不变)", graded, f"{graded.shape[1]}x{graded.shape[0]}", psnr(crop, graded)),
    (f"③ 只加像素 (Lanczos {SCALE}x)", upscaled, f"{upscaled.shape[1]}x{upscaled.shape[0]}", psnr(orig_up, upscaled)),
    (f"④ 调色+加像素 ({SCALE}x)", grade_then_up, f"{grade_then_up.shape[1]}x{grade_then_up.shape[0]}", psnr(orig_up, grade_then_up)),
]

print(f"源图特写 {crop.shape[1]}x{crop.shape[0]}, σ={SIGMA}, RL {RL_ITERS}次")
print("PSNR（放大组以同尺寸放大原图为参考）:")
for name, _, size, p in results:
    print(f"  {name:<28} {size:<12} {p:>6.2f} dB")

# ---- 3. 拼图（统一缩略显示，标实际尺寸）----
try:
    font = ImageFont.truetype("C:/Windows/Fonts/msyh.ttc", 16)
    font_s = ImageFont.truetype("C:/Windows/Fonts/msyh.ttc", 13)
except Exception:
    font = ImageFont.load_default()
    font_s = font

TW, TH = 300, 380
label_h, gap = 44, 10
cols, rows = 4, 1
canvas = Image.new("RGB", (cols * TW + (cols + 1) * gap, TH + label_h + 2 * gap), (238, 238, 238))
d = ImageDraw.Draw(canvas)
for idx, (name, im, size, p) in enumerate(results):
    x = gap + idx * (TW + gap)
    y = gap
    d.text((x + 4, y + 3), name, fill=(18, 18, 18), font=font)
    d.text((x + 4, y + 24), f"{size}  |  {p:.2f} dB", fill=(90, 90, 90), font=font_s)
    thumb = Image.fromarray(im).resize((TW, TH), Image.LANCZOS)
    canvas.paste(thumb, (x, y + label_h))

canvas.save(OUT)
print(f"\n对比图: {OUT}  {canvas.size}")
