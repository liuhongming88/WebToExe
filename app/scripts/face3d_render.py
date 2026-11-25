# -*- coding: utf-8 -*-
"""B 路线：参数化 3D 脸网格 + 真光栅化（漫反射 + 高光 + 自阴影 + 五官）。

比 A 路线（2.5D 参数化）高一档：
  - 生成可旋转的 3D 头网格（椭球颅骨 + 下颌）
  - z-buffer 深度排序 + 逐片元漫反射/高光/自阴影
  - 五官（眼/鼻/眉/嘴）作为 3D 表面特征叠加
  - 支持 yaw/pitch 转角度

零新增依赖：纯 numpy（trimesh 仅做可选 mesh 校验）。
LLM 负责把文本翻译成 FACE3D 参数（结构），代码负责把参数光栅化成像素。
"""
from __future__ import annotations
import numpy as np

OUT_W = 640          # 输出宽
OUT_H = 640          # 输出高
FOV = 0.9           # 相机焦距（像素）
EYE_Z = 6.0         # 相机到脸距离


def _clamp_rgb(v, default):
    try:
        if isinstance(v, (list, tuple)) and len(v) == 3:
            return tuple(max(0, min(255, int(round(x)))) for x in v)
    except Exception:
        pass
    return tuple(default)


def sanitize_face3d(cfg, base=None):
    """白名单校验 3D 脸参数（LLM 输出）。缺键补 base，越界夹取。"""
    base = dict(FACE3D_PRESETS["neutral"]) if base is None else dict(base)
    out = dict(base)
    for k in ("skin", "skin_shadow", "hair", "hair_hi", "lip", "cloth", "bg"):
        out[k] = _clamp_rgb(cfg.get(k), base[k])
    for k in ("yaw", "pitch", "smile"):
        try:
            out[k] = float(cfg.get(k, base[k]))
        except Exception:
            out[k] = base[k]
    out["yaw"] = max(-60, min(60, out["yaw"]))       # 度
    out["pitch"] = max(-30, min(30, out["pitch"]))
    out["smile"] = max(0.0, min(2.0, out["smile"]))
    return out


# ============ 3D 脸预设（LLM 可生成/覆盖） ============
FACE3D_PRESETS = {
    "neutral": dict(
        skin=(233, 191, 164), skin_shadow=(168, 108, 88),
        hair=(38, 28, 26), hair_hi=(120, 92, 74),
        lip=(178, 92, 98), cloth=(64, 84, 138), bg=(226, 231, 238),
        yaw=0.0, pitch=0.0, smile=0.6,
    ),
    "smile_warm": dict(
        skin=(240, 198, 172), skin_shadow=(178, 116, 92),
        hair=(92, 58, 40), hair_hi=(188, 138, 96),
        lip=(196, 104, 108), cloth=(196, 120, 132), bg=(250, 230, 200),
        yaw=0.0, pitch=0.0, smile=1.4,
    ),
    "profile": dict(
        skin=(214, 170, 142), skin_shadow=(146, 92, 72),
        hair=(52, 44, 40), hair_hi=(130, 118, 106),
        lip=(150, 96, 94), cloth=(48, 62, 72), bg=(200, 214, 226),
        yaw=35.0, pitch=-5.0, smile=0.3,
    ),
}


# ============ 3D 头网格（trimesh 球面 + 形变出脸形） ============
def build_head_mesh(subdiv=4):
    """trimesh icosphere 球面 -> 形变出脸（上下拉长 + 下颌收窄 + 前突）。
    返回 verts(N,3)/faces(M,3) + 五官锚点。坐标系：x 右、y 上、z 朝相机。"""
    import trimesh
    sphere = trimesh.creation.icosphere(subdivisions=subdiv, radius=1.0)
    verts = np.asarray(sphere.vertices, dtype=float)
    faces = np.asarray(sphere.faces, dtype=np.int32)
    # 形变：椭球（y 拉长 1.22、z 拉长 1.30）+ 收窄成瓜子脸 + 脸面前突
    verts[:, 1] *= 1.22
    verts[:, 2] *= 1.30
    verts[:, 0] *= 0.90
    # 下半收窄（下颌）+ 前突
    lower = verts[:, 1] < 0
    verts[lower, 0] *= 0.86
    verts[lower, 2] = verts[lower, 2] * 0.95 + 0.12
    chin = verts[:, 1] < -0.55
    verts[chin, 0] *= 0.78                     # 下巴收尖（瓜子脸）
    # 顶部收窄（颅顶）
    top = verts[:, 1] > 0.6
    verts[top, 0] *= 0.78
    verts = verts + np.array([0.0, 0.15, 0.0])
    anchors = {
        "eye_l": (-0.36, 0.22, 1.18), "eye_r": (0.36, 0.22, 1.18),
        "nose_t": (0.0, -0.10, 1.32), "nose_b": (0.0, -0.26, 1.20),
        "mouth": (0.0, -0.52, 1.16), "brow_l": (-0.40, 0.34, 1.12),
        "brow_r": (0.40, 0.34, 1.12),
    }
    return {"verts": verts, "faces": faces, "anchors": anchors}


def _rotate(verts, yaw_deg, pitch_deg):
    """yaw 绕 Y 轴、pitch 绕 X 轴。"""
    a = np.radians(yaw_deg); b = np.radians(pitch_deg)
    cy, sy = np.cos(a), np.sin(a)
    cx, sx = np.cos(b), np.sin(b)
    Ry = np.array([[cy, 0, sy], [0, 1, 0], [-sy, 0, cy]])
    Rx = np.array([[1, 0, 0], [0, cx, -sx], [0, sx, cx]])
    return verts @ (Rx @ Ry).T


def rasterize_face(cfg, mesh=None):
    """参数化 3D 脸 -> 像素（漫反射 + 高光 + 自阴影 + 五官表面特征）。
    返回 (H, W, 3) uint8。cfg 经 sanitize_face3d 校验。"""
    c = cfg if "skin" in cfg else sanitize_face3d(cfg)
    skin = np.asarray(c["skin"], float)
    shad = np.asarray(c["skin_shadow"], float)
    hair = np.asarray(c["hair"], float)
    hair_hi = np.asarray(c["hair_hi"], float)
    lip = np.asarray(c["lip"], float)
    bg = np.asarray(c["bg"], float)
    yaw, pitch, smile = c["yaw"], c["pitch"], c["smile"]
    mesh = mesh or build_head_mesh()
    verts = mesh["verts"].copy()
    faces = mesh["faces"]
    anchors = mesh["anchors"]

    # 1) 旋转
    verts = _rotate(verts, yaw, pitch)
    # 2) 法线（按面外法向）
    v0 = verts[faces[:, 0]]; v1 = verts[faces[:, 1]]; v2 = verts[faces[:, 2]]
    fn = np.cross(v1 - v0, v2 - v0)
    fn += 1e-9
    fn = fn / np.linalg.norm(fn, axis=1, keepdims=True)

    # 3) 投影（透视）—— 放大头占满画面
    scale = 680.0
    cy0, cx0 = OUT_H * 0.52, OUT_W * 0.5
    z_clip = verts[..., 2] + EYE_Z
    z_clip = np.where(z_clip < 0.2, 0.2, z_clip)
    proj = np.column_stack([
        cx0 + (verts[..., 0] * scale) / z_clip,
        cy0 - (verts[..., 1] * scale) / z_clip,
        z_clip,
    ])
    depth = np.full((OUT_H, OUT_W), 1e9, dtype=np.float32)
    color = np.zeros((OUT_H, OUT_W, 3), dtype=np.float32)

    # 4) 逐面光栅化（z-buffer + 漫反射 + 高光）
    light_dir = np.array([0.35, 0.45, 0.82])
    light_dir /= np.linalg.norm(light_dir)
    eye_dir = np.array([0.0, 0.0, 1.0])
    for f in range(len(faces)):
        p0, p1, p2 = proj[faces[f, 0]], proj[faces[f, 1]], proj[faces[f, 2]]
        d0, d1, d2 = p0[2], p1[2], p2[2]
        x0 = int(max(0, min(OUT_W - 1, min(p0[0], p1[0], p2[0]))))
        x1 = int(min(OUT_W - 1, max(p0[0], p1[0], p2[0])))
        y0 = int(max(0, min(OUT_H - 1, min(p0[1], p1[1], p2[1]))))
        y1 = int(min(OUT_H - 1, max(p0[1], p1[1], p2[1])))
        if x1 <= x0 or y1 <= y0:
            continue
        nrm = fn[f]
        diffuse = max(0.0, np.dot(nrm, light_dir))
        base = shad * (1 - diffuse) + skin * diffuse
        spec = max(0.0, np.dot(nrm, eye_dir)) ** 48 * 0.45
        col = np.clip(base + np.array([255, 250, 240]) * spec, 0, 255)
        for yy in range(y0, y1 + 1):
            for xx in range(x0, x1 + 1):
                # 重心坐标
                px, py = float(xx), float(yy)
                A = (p1[1] - p2[1]) * (p0[0] - p2[0]) - (p1[0] - p2[0]) * (p0[1] - p2[1])
                if abs(A) < 1e-6:
                    continue
                s = ((p1[1] - p2[1]) * (px - p2[0]) - (p1[0] - p2[0]) * (py - p2[1])) / A
                t = ((p2[1] - p0[1]) * (px - p2[0]) - (p2[0] - p0[0]) * (py - p2[1])) / A
                u = 1 - s - t
                if s < -0.01 or t < -0.01 or u < -0.01:
                    continue
                d = u * d0 + s * d1 + t * d2
                if d < depth[yy, xx]:
                    depth[yy, xx] = d
                    color[yy, xx] = col

    # 4.5) 皮肤微纹理（对接近肤色的像素加确定性噪声，去塑料感）
    rng_skin = np.random.default_rng(42)
    noise = rng_skin.normal(0, 3.5, (OUT_H, OUT_W, 1))
    tmp_skin = color.copy()
    tmp_skin[depth >= 1e8] = bg
    skin_l1 = np.abs(tmp_skin - skin).sum(axis=2) + np.abs(tmp_skin - shad).sum(axis=2)
    skin_mask = (skin_l1 < 130) & (depth < 1e8)
    color = np.clip(color + noise * skin_mask[..., None], 0, 255)

    # 5) 五官表面特征（投影到 3D 锚点，再画 2D 细节）
    img = color
    img[depth >= 1e8] = bg   # 背景区填底色
    ax0, ay0 = OUT_W * 0.5, OUT_H * 0.46
    def proj_pt(p):
        # 锚点已是"脸面坐标"（z 贴近脸面 1.2 左右），只需加 EYE_Z 一次到相机距离
        v = np.array([p[0], p[1], p[2]])
        vr = _rotate(v.reshape(1, 3), yaw, pitch)[0]
        zp = max(0.5, vr[2] + EYE_Z)   # 相机距离，防除零
        return int(OUT_W * 0.5 + (vr[0] * scale) / zp), int(OUT_H * 0.46 - (vr[1] * scale) / zp)
    def disk(cx, cy, r, coln, alpha=1.0):
        coln = np.asarray(coln, dtype=float)
        cx, cy, r = int(cx), int(cy), int(r) if r >= 1 else 1
        x = np.clip(np.arange(cx - r, cx + r + 1), 0, OUT_W - 1)
        y = np.clip(np.arange(cy - r, cy + r + 1), 0, OUT_H - 1)
        for yy in y:
            for xx in x:
                if (xx - cx) ** 2 + (yy - cy) ** 2 <= r * r and depth[yy, xx] < 1e8:
                    img[yy, xx] = img[yy, xx] * (1 - alpha) + coln * alpha

    def disk_ellipse(cx, cy, rx, ry, coln, alpha=1.0):
        """横向椭圆盘（嘴用，rx>ry 显横）。"""
        coln = np.asarray(coln, dtype=float)
        cx, cy, rx, ry = int(cx), int(cy), max(1, int(rx)), max(1, int(ry))
        x = np.clip(np.arange(cx - rx, cx + rx + 1), 0, OUT_W - 1)
        y = np.clip(np.arange(cy - ry, cy + ry + 1), 0, OUT_H - 1)
        for yy in y:
            for xx in x:
                if ((xx - cx) / rx) ** 2 + ((yy - cy) / ry) ** 2 <= 1.0 and depth[yy, xx] < 1e8:
                    img[yy, xx] = img[yy, xx] * (1 - alpha) + coln * alpha
    # 头发：逐面按 3D 坐标着色（头顶 y>0.45 或外侧 |x|>0.78），不压脸正面
    for f in range(len(faces)):
        p0, p1, p2 = proj[faces[f, 0]], proj[faces[f, 1]], proj[faces[f, 2]]
        d0, d1, d2 = p0[2], p1[2], p2[2]
        x0 = int(max(0, min(OUT_W - 1, min(p0[0], p1[0], p2[0]))))
        x1 = int(min(OUT_W - 1, max(p0[0], p1[0], p2[0])))
        y0 = int(max(0, min(OUT_H - 1, min(p0[1], p1[1], p2[1]))))
        y1 = int(min(OUT_H - 1, max(p0[1], p1[1], p2[1])))
        if x1 <= x0 or y1 <= y0:
            continue
        # 该面 3D 中心（旋转后原始坐标）
        fc = (verts[faces[f, 0]] + verts[faces[f, 1]] + verts[faces[f, 2]]) / 3
        is_hair = (fc[1] > 0.45) or (abs(fc[0]) > 0.80 and fc[1] > -0.1)
        if not is_hair:
            continue
        nrm = fn[f]
        diffuse = max(0.0, np.dot(nrm, light_dir))
        col = hair * (0.4 + 0.6 * diffuse)
        for yy in range(y0, y1 + 1):
            for xx in range(x0, x1 + 1):
                A = (p1[1] - p2[1]) * (p0[0] - p2[0]) - (p1[0] - p2[0]) * (p0[1] - p2[1])
                if abs(A) < 1e-6:
                    continue
                s = ((p1[1] - p2[1]) * (xx - p2[0]) - (p1[0] - p2[0]) * (yy - p2[1])) / A
                t = ((p2[1] - p0[1]) * (xx - p2[0]) - (p2[0] - p0[0]) * (yy - p2[1])) / A
                u = 1 - s - t
                if s < -0.01 or t < -0.01 or u < -0.01:
                    continue
                d = u * d0 + s * d1 + t * d2
                if d < depth[yy, xx]:   # 头发正常 z-buffer（不再偏前，避免盖五官）
                    depth[yy, xx] = d
                    color[yy, xx] = col
        # 头顶高光
        if fc[1] > 0.7 and abs(fc[0]) < 0.5:
            for yy in range(y0, y1 + 1):
                for xx in range(x0, x1 + 1):
                    if depth[yy, xx] < 1e8:
                        color[yy, xx] = color[yy, xx] * 0.6 + hair_hi * 0.4
    # 五官表面特征（画在头发之后）
    img = color
    img[depth >= 1e8] = bg   # 背景区填底色
    # 眉（细弧形：7 个细点，外高内低，避免糊成黑条）
    brow_c = np.clip(hair * 0.6 + skin * 0.4, 0, 255)   # 眉色（发色+肤色混合，别太黑）
    for side in (0, 1):
        bx, by = proj_pt(anchors["brow_l"] if side == 0 else anchors["brow_r"])
        dirx = -1 if side == 0 else 1
        for i in range(7):
            t = i / 6.0
            arch = int((1 - abs(t - 0.5) * 2) ** 2 * 8)   # 中间高外低
            disk(bx + dirx * int(t * 18), by - arch - 4, 3, brow_c, 0.42)
    # 眼（眼窝 + 双眼皮 + 眼白 + 虹膜渐变 + 上下睑）
    for side in (0, 1):
        cxp, cyp = proj_pt(anchors["eye_l"] if side == 0 else anchors["eye_r"])
        disk_ellipse(cxp, cyp + 1, 22, 15, shad, 0.16)                  # 眼窝
        disk_ellipse(cxp, cyp, 17, 10, (247, 244, 239), 0.95)          # 眼白
        iris = np.array([72, 50, 36], float)
        disk(cxp, cyp, 11, iris, 0.9)
        disk(cxp, cyp, 7, iris * 1.25, 0.65)
        disk(cxp, cyp, 3.5, (20, 18, 22), 0.95)                       # 瞳孔
        disk(cxp - 4, cyp - 4, 3, (255, 255, 255), 0.85)             # 主高光
        disk_ellipse(cxp, cyp - 8, 18, 4, shad, 0.32)                # 上睑阴影
        disk_ellipse(cxp, cyp + 12, 16, 4, shad, 0.14)               # 下睑淡影
    # 鼻（鼻翼阴影 + 鼻头 + 鼻梁高光 + 鼻孔）
    nx, ny = proj_pt(anchors["nose_b"])
    for side in (-1, 1):
        disk_ellipse(nx + side * 12, ny + 2, 5, 8, shad, 0.26)        # 鼻翼
    disk(nx, ny, 8, shad, 0.18)                                        # 鼻头
    disk(nx, ny - 2, 5, (255, 246, 236), 0.30)                         # 鼻头顶光
    ntx, nty = proj_pt(anchors["nose_t"])
    for i in range(7):                                                 # 鼻梁高光
        t = i / 6.0
        disk(ntx + int((nx - ntx) * t), nty + int((ny - nty) * t), 3, (255, 248, 240), 0.26 * (1 - t * 0.5))
    for side in (-1, 1):                                               # 鼻孔
        disk_ellipse(nx + side * 6, ny + 5, 3, 2.5, shad * 0.55, 0.5)
    # 嘴（横向椭圆：rx 大 ry 小，微笑时上缘弧度更明显）
    mx, my = proj_pt(anchors["mouth"])
    rx_m = 16 + smile * 5
    ry_m = 7 + smile * 1.5
    disk_ellipse(mx, my, rx_m, ry_m, lip, 0.80)
    # 下唇（略浅，更饱满）
    disk_ellipse(mx, my + 3, rx_m * 0.85, ry_m * 0.7, lip * 1.06, 0.45)
    # 唇缝（横向细线，微笑时上挑）
    disk_ellipse(mx, my - 1, rx_m * 0.9, 2, (110, 56, 60), 0.35)
    # 嘴角微上扬（微笑）
    for sx in (-1, 1):
        disk_ellipse(mx + sx * rx_m * 0.9, my - smile * 4, 4, 3, (110, 56, 60), 0.4)

    return np.clip(img, 0, 255).astype(np.uint8)
