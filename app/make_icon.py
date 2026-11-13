# -*- coding: utf-8 -*-
"""生成 WebToExeLhm 应用图标 icon.ico（Tauri 编译必需）。"""
from PIL import Image, ImageDraw, ImageFont

SIZE = 256
img = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))
d = ImageDraw.Draw(img)

# 圆角方形底色（深蓝渐变感 -> 用两层）
def rounded(draw, box, radius, fill):
    draw.rounded_rectangle(box, radius=radius, fill=fill)

rounded(d, (8, 8, SIZE-8, SIZE-8), 52, (24, 36, 90, 255))
# 顶部高光
rounded(d, (8, 8, SIZE-8, 120), 52, (58, 82, 168, 255))

# 左侧 </> 风格：白色代码括号
# <
d.line([(70, 96), (44, 128), (70, 160)], fill=(255, 255, 255, 255), width=16, joint="curve")
# >
d.line([(186, 96), (212, 128), (186, 160)], fill=(255, 255, 255, 255), width=16, joint="curve")
# /
d.line([(136, 84), (120, 172)], fill=(255, 255, 255, 255), width=16)

# 底部 .exe 文件角标
exe_box = (150, 168, 232, 232)
d.rounded_rectangle(exe_box, radius=14, fill=(255, 255, 255, 255))
d.rounded_rectangle((158, 176, 224, 224), radius=10, fill=(24, 36, 90, 255))

# exe 文本（用默认字体放大可能不够，先画简单方块模拟；确保无乱码）
d.text((176, 188), "exe", fill=(255, 255, 255, 255), font=None)

# 保存多尺寸 ico
img.save(r"C:\证照之星\WebToExeLhm-2026-11-01\app\src-tauri\icons\icon.ico",
         format="ICO", sizes=[(16,16),(32,32),(48,48),(64,64),(128,128),(256,256)])
print("icon.ico 生成完成")
