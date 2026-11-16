"""二维码可扫性验证（第二半：独立解码回读）。

前半由 verify-qr.mjs 用产品内置的 qrcode.min.js 出图；这里用**完全独立的实现**
（OpenCV 的 QRCodeDetector）把图解码回字符串，逐条断言与目标 URL 完全一致。
解码一致 = 任何标准相机/扫码 App 都能读出同样的内容。
"""

import json
import sys
from pathlib import Path

import cv2
import numpy as np
from PIL import Image


def decode(path: Path) -> str:
    # 统一转灰度并放大，模拟手机相机的中等分辨率取景
    img = Image.open(path).convert("L")
    scale = max(1, int(600 / max(img.size)))
    if scale > 1:
        img = img.resize((img.size[0] * scale, img.size[1] * scale), Image.NEAREST)
    arr = np.array(img)
    detector = cv2.QRCodeDetector()
    data, points, _ = detector.detectAndDecode(arr)
    return data or ""


def main() -> int:
    out_dir = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(".qr-verify")
    manifest = json.loads((out_dir / "manifest.json").read_text(encoding="utf-8"))
    failures = 0
    for item in manifest:
        got = decode(Path(item["file"]))
        ok = got == item["expected"]
        print(f"[{'PASS' if ok else 'FAIL'}] {item['name']}: {got or '(未识别到二维码)'}")
        if not ok:
            print(f"        期望: {item['expected']}")
            failures += 1
    print(f"\n结果：{len(manifest) - failures}/{len(manifest)} 张二维码可用标准解码器读出且内容一致")
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
