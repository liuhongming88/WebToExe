#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
gen-splash-video.py —— 重新生成启动屏动画 splash-cyber.mp4（WebToExeLhm 字样）。

输出：1280x720 / 30fps / 3.0s / H.264 + AAC 音轨（WebView2 可直接 <video> 播放）。
用法：python scripts/gen-splash-video.py [输出mp4路径]
默认覆盖 public/splash-cyber.mp4。

零硬依赖：Pillow（画帧）+ numpy（合成音频）+ imageio-ffmpeg（自带完整 ffmpeg 编码）。
赛博/黑客风：深蓝黑底 + 微网格 + 扫描线 + 品牌文字渐显/流光。
"""
import math
import os
import subprocess
import sys
import tempfile

# ---- 可配置 ----
W, H, FPS, DUR = 1280, 720, 30, 3.0
TOTAL = int(W * 0 + FPS * DUR)          # 帧数 = 90
FONT_MAIN = r"C:\Windows\Fonts\msyhbd.ttc"   # 微软雅黑粗体（英数 + 中文）
FONT_SUB = r"C:\Windows\Fonts\msyh.ttc"      # 微软雅黑常规

BRAND = "WebToExeLhm"
TAGLINE = "AI 软件工厂 · 一句话生成并编译本地软件"

BG_TOP = (8, 12, 26)        # 深蓝黑
BG_BOT = (14, 22, 44)
GRID = (40, 60, 100)        # 网格线
ACCENT_CYAN = (0, 220, 255)
ACCENT_PURPLE = (150, 90, 255)
ACCENT_WHITE = (235, 245, 255)


def lerp(a, b, t):
    return tuple(int(a[i] + (b[i] - a[i]) * t) for i in range(len(a)))


def clamp01(x):
    return max(0.0, min(1.0, x))


def ease_out(t):
    return 1 - (1 - t) ** 3


def main():
    out = sys.argv[1] if len(sys.argv) > 1 else None
    if out is None:
        out = os.path.join(os.path.dirname(__file__), "..", "public", "splash-cyber.mp4")
    out = os.path.abspath(out)

    from PIL import Image, ImageDraw, ImageFont
    import numpy as np

    font_main = ImageFont.truetype(FONT_MAIN, 108)
    font_sub = ImageFont.truetype(FONT_SUB, 34)
    font_small = ImageFont.truetype(FONT_SUB, 24)

    tmpdir = tempfile.mkdtemp(prefix="wte_splash_")
    frames_dir = os.path.join(tmpdir, "frames")
    os.makedirs(frames_dir, exist_ok=True)

    print(f"[gen-splash] 生成 {TOTAL} 帧 @ {FPS}fps ({W}x{H}) ...")

    for f in range(TOTAL):
        t = f / FPS  # 0..3.0
        img = Image.new("RGB", (W, H), BG_TOP)
        d = ImageDraw.Draw(img)

        # 1) 垂直渐变背景
        for y in range(0, H, 4):
            c = lerp(BG_TOP, BG_BOT, y / H)
            d.rectangle([0, y, W, y + 4], fill=c)

        # 2) 微网格（透视感：下半密集）
        for gx in range(0, W + 1, 64):
            d.line([(gx, 0), (gx, H)], fill=(*GRID,), width=1)
        for gy in range(0, H + 1, 48):
            alpha = int(28 + 60 * (gy / H))
            d.line([(0, gy), (W, gy)], fill=(GRID[0], GRID[1], GRID[2]), width=1)

        # 3) 中心光晕（品牌背后）
        cx, cy = W // 2, int(H * 0.42)
        glow_r = 300
        for r in range(glow_r, 0, -6):
            alpha = int(10 * (1 - r / glow_r))
            d.ellipse([cx - r, cy - r, cx + r, cy + r],
                      outline=(*ACCENT_CYAN,), width=1) if False else None
        # 简单径向光斑
        glow = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        gd = ImageDraw.Draw(glow)
        for r in range(glow_r, 0, -8):
            a = int(16 * (1 - r / glow_r) ** 2)
            gd.ellipse([cx - r, cy - r, cx + r, cy + r], fill=(20, 120, 200, a))
        img = Image.alpha_composite(img.convert("RGBA"), glow).convert("RGB")
        d = ImageDraw.Draw(img)

        # 4) 扫描线：一条亮线从上往下扫（0.15s 一圈）
        scan_y = int((t * 2.2 % 1.0) * H)
        for k in range(0, 26, 2):
            a = int(120 * (1 - k / 26))
            d.line([(0, scan_y + k), (W, scan_y + k)], fill=(ACCENT_CYAN[0], ACCENT_CYAN[1], ACCENT_CYAN[2]), width=1)

        # 5) 品牌文字：前 0.5s 渐显，之后稳定；1.1s 处流光扫过
        appear = clamp01(t / 0.5)
        a_brand = int(255 * ease_out(appear))

        def draw_glow_text(dr, xy, text, font, fill, glow_fill, glow_off=3):
            # 发光：多层偏移绘制
            for off in (glow_off, glow_off - 1):
                dr.text((xy[0] - off, xy[1]), text, font=font, fill=glow_fill)
                dr.text((xy[0] + off, xy[1]), text, font=font, fill=glow_fill)
                dr.text((xy[0], xy[1] - off), text, font=font, fill=glow_fill)
                dr.text((xy[0], xy[1] + off), text, font=font, fill=glow_fill)
            dr.text(xy, text, font=font, fill=fill)

        bb = d.textbbox((0, 0), BRAND, font=font_main)
        tw, th = bb[2] - bb[0], bb[3] - bb[1]
        bx = cx - tw // 2
        by = cy - th // 2

        # 主品牌色：从青渐变到紫（水平渐变用叠加层实现）
        grad = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        gdraw = ImageDraw.Draw(grad)
        gdraw.text((bx, by), BRAND, font=font_main, fill=(*ACCENT_CYAN, a_brand))
        # 紫光晕
        gdraw.text((bx - 3, by), BRAND, font=font_main, fill=(*ACCENT_PURPLE, int(a_brand * 0.5)))

        # 流光：1.1~1.5s 一道高光从左到右穿过文字
        if 1.1 <= t <= 1.6:
            px = int((t - 1.1) / 0.5 * (W + 400)) - 200
            shimmer = Image.new("RGBA", (W, H), (0, 0, 0, 0))
            sdraw = ImageDraw.Draw(shimmer)
            # 高光带（文字区域）
            sdraw.rectangle([px, by - 20, px + 70, by + th + 20], fill=(255, 255, 255, 90))
            grad = Image.alpha_composite(grad, shimmer)

        img = Image.alpha_composite(img.convert("RGBA"), grad).convert("RGB")
        d = ImageDraw.Draw(img)

        # 副标题
        bb2 = d.textbbox((0, 0), TAGLINE, font=font_sub)
        tw2 = bb2[2] - bb2[0]
        d.text((cx - tw2 // 2, by + th + 26), TAGLINE, font=font_sub,
               fill=(*ACCENT_WHITE,)) if False else d.text(
            (cx - tw2 // 2, by + th + 26), TAGLINE, font=font_sub, fill=ACCENT_WHITE)

        # 底部版本
        bb3 = d.textbbox((0, 0), "v7.0.0", font=font_small)
        d.text((cx - (bb3[2] - bb3[0]) // 2, H - 60), "v7.0.0", font=font_small,
               fill=(110, 130, 170))

        img.save(os.path.join(frames_dir, f"frame_{f:03d}.png"))

    # ---- 合成音频：3s 柔和启动音 ----
    print("[gen-splash] 合成音轨 ...")
    sr = 44100
    n = int(sr * DUR)
    tt = np.arange(n) / sr
    # 主频：C5(523.25) -> G5(783.99) 线性扫频 + 轻微第二谐波
    f0 = 523.25 + (783.99 - 523.25) * (tt / DUR)
    wave = np.sin(2 * np.pi * np.cumsum(f0) / sr)
    wave += 0.35 * np.sin(2 * np.pi * np.cumsum(f0 * 2) / sr)
    # 淡入 80ms / 淡出 300ms
    env = np.ones(n)
    fade_in = int(0.08 * sr)
    fade_out = int(0.3 * sr)
    env[:fade_in] = np.linspace(0, 1, fade_in)
    env[-fade_out:] = np.linspace(1, 0, fade_out)
    wave = wave * env * 0.28  # -18dBFS 级
    audio = np.stack([wave, wave], axis=1)  # 立体声
    audio16 = (audio * 32767).astype(np.int16)
    wav_path = os.path.join(tmpdir, "audio.wav")
    import wave as wave_mod
    with wave_mod.open(wav_path, "wb") as wf:
        wf.setnchannels(2)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        wf.writeframes(audio16.tobytes())

    # ---- 编码 mp4（H.264 + AAC）----
    print(f"[gen-splash] 编码 -> {out}")
    import imageio_ffmpeg
    ff = imageio_ffmpeg.get_ffmpeg_exe()
    cmd = [
        ff, "-y",
        "-framerate", str(FPS),
        "-i", os.path.join(frames_dir, "frame_%03d.png"),
        "-i", wav_path,
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "medium", "-crf", "20",
        "-c:a", "aac", "-b:a", "160k",
        "-shortest", "-movflags", "+faststart",
        out,
    ]
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode != 0:
        print("[gen-splash] ffmpeg 失败:")
        print(r.stderr[-3000:])
        sys.exit(1)

    size = os.path.getsize(out)
    print(f"[gen-splash] 完成: {out} ({size} 字节)")
    # 清理临时帧
    import shutil
    shutil.rmtree(tmpdir, ignore_errors=True)


if __name__ == "__main__":
    main()
