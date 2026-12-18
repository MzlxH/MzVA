# -*- coding: utf-8 -*-
"""生成 5 个 MzVideo 图标候选方案（512x512 PNG），输出到 icon-candidates/
纯 Python 实现，不依赖 Pillow。选定方案后把对应 PNG 交给 tools/img2ico.py 转换即可。
"""
import math, os, sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from make_icon import (sd_round_rect, point_in_poly, poly_cov, cov, mix, png_encode, M_PTS, Z_PTS)

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, 'icon-candidates')
os.makedirs(OUT, exist_ok=True)

SIZE = 512
WHITE = (255.0, 252.0, 250.0)


def grad_stops(t, stops):
    t = min(max(t, 0.0), 1.0)
    for i in range(len(stops) - 1):
        t0, c0 = stops[i]
        t1, c1 = stops[i + 1]
        if t <= t1:
            return mix(c0, c1, (t - t0) / (t1 - t0))
    return stops[-1][1]


G_INDIGO = [(0.0, (79, 70, 229)), (0.5, (168, 85, 247)), (1.0, (255, 61, 110))]
G_CYAN = [(0.0, (6, 182, 212)), (0.5, (59, 130, 246)), (1.0, (124, 58, 237))]


def transform(pts, s, tx, ty):
    return [(x * s + tx, y * s + ty) for x, y in pts]


def make(render_pixel):
    rows = []
    scale = 512.0 / SIZE
    for py in range(SIZE):
        y0 = py * scale
        yc = y0 + scale * 0.5
        row = bytearray()
        for px in range(SIZE):
            x0 = px * scale
            xc = x0 + scale * 0.5
            bg_sd = sd_round_rect(xc, yc, 256.0, 256.0, 250.0, 250.0, 112.0)
            a_bg = cov(bg_sd, scale * 0.9)
            if a_bg <= 0.0:
                row += b'\x00\x00\x00\x00'
                continue
            col = render_pixel(x0, y0, xc, yc, scale)
            row += bytes((int(min(max(col[0], 0), 255) + 0.5), int(min(max(col[1], 0), 255) + 0.5),
                          int(min(max(col[2], 0), 255) + 0.5), int(a_bg * 255 + 0.5)))
        rows.append(bytes(row))
    return rows


# ------------------------------ 方案 1：渐变底 + 白色 Mz + 播放徽章 ------------------------------
def px_1(x0, y0, xc, yc, sc):
    col = grad_stops((xc * 0.55 + yc * 0.45) / 512.0, G_INDIGO)
    col = mix(col, (255, 255, 255), max(0.0, 1.0 - math.hypot(xc - 110.0, yc - 80.0) / 430.0) * 0.18)
    letters = max(poly_cov(x0, y0, sc, M_PTS, 4), poly_cov(x0, y0, sc, Z_PTS, 4))
    badge = cov(math.hypot(xc - 392.0, yc - 392.0) - 47.0, sc * 0.9) * (1.0 - poly_cov(x0, y0, sc, [(378.0, 374.0), (378.0, 410.0), (410.0, 392.0)], 4))
    g = min(max(letters, badge), 1.0)
    return mix(col, WHITE, g)


# ------------------------------ 方案 2：深色霓虹渐变 Mz ------------------------------
def px_2(x0, y0, xc, yc, sc):
    col = grad_stops((yc - 40.0) / 430.0, [(0.0, (16, 12, 36)), (1.0, (24, 14, 46))])
    # 细渐变描边
    ring_sd = abs(sd_round_rect(xc, yc, 256.0, 256.0, 240.0, 240.0, 104.0)) - 4.5
    ring = cov(ring_sd, sc * 0.9)
    ring_col = grad_stops((xc * 0.5 + yc * 0.5) / 512.0, G_INDIGO)
    glow = max(0.0, 1.0 - abs(ring_sd) / 26.0) ** 2 * 0.35
    col = mix(col, ring_col, glow)
    col = mix(col, ring_col, ring * 0.9)
    # 渐变字母
    letters = max(poly_cov(x0, y0, sc, M_PTS, 4), poly_cov(x0, y0, sc, Z_PTS, 4))
    lcol = mix(grad_stops((xc * 0.45 + yc * 0.55) / 512.0, G_INDIGO), WHITE, 0.35)
    col = mix(col, lcol, letters)
    # 渐变播放徽章（镂空三角）
    badge = cov(math.hypot(xc - 392.0, yc - 392.0) - 47.0, sc * 0.9) * (1.0 - poly_cov(x0, y0, sc, [(378.0, 374.0), (378.0, 410.0), (410.0, 392.0)], 4))
    bcol = grad_stops((xc - 345.0) / 94.0 * 0.6 + 0.4, G_INDIGO)
    col = mix(col, bcol, badge)
    return col


# ------------------------------ 方案 3：白色播放三角 + Mz 镂空 ------------------------------
TRI_PTS = [(146.0, 92.0), (146.0, 420.0), (424.0, 256.0)]
MZ3 = (transform(M_PTS, 0.52, 125.6, 125.0), transform(Z_PTS, 0.52, 125.6, 125.0))


def px_3(x0, y0, xc, yc, sc):
    col = grad_stops((xc * 0.5 + yc * 0.5) / 512.0, G_CYAN)
    col = mix(col, (255, 255, 255), max(0.0, 1.0 - math.hypot(xc - 110.0, yc - 70.0) / 420.0) * 0.16)
    tri = poly_cov(x0, y0, sc, TRI_PTS, 4)
    letters = max(poly_cov(x0, y0, sc, MZ3[0], 4), poly_cov(x0, y0, sc, MZ3[1], 4))
    g = tri * (1.0 - letters)
    return mix(col, WHITE, g)


# ------------------------------ 方案 4：摄像机 + Mz 镂空 ------------------------------
LENS_PTS = [(356.0, 218.0), (440.0, 176.0), (440.0, 340.0), (356.0, 298.0)]
MZ4 = (transform(M_PTS, 0.62, 65.3, 101.8), transform(Z_PTS, 0.62, 65.3, 101.8))


def px_4(x0, y0, xc, yc, sc):
    col = grad_stops((xc * 0.55 + yc * 0.45) / 512.0, G_INDIGO)
    col = mix(col, (255, 255, 255), max(0.0, 1.0 - math.hypot(xc - 110.0, yc - 80.0) / 430.0) * 0.18)
    body = cov(sd_round_rect(xc, yc, 216.0, 258.0, 128.0, 96.0, 40.0), sc * 0.9)
    lens = poly_cov(x0, y0, sc, LENS_PTS, 4)
    letters = max(poly_cov(x0, y0, sc, MZ4[0], 4), poly_cov(x0, y0, sc, MZ4[1], 4))
    g = max(body * (1.0 - letters), lens)
    return mix(col, WHITE, min(g, 1.0))


# ------------------------------ 方案 5：层叠卡片 + Mz ------------------------------
MZ5 = (transform(M_PTS, 0.78, 52.5, 45.4), transform(Z_PTS, 0.78, 52.5, 45.4))


def px_5(x0, y0, xc, yc, sc):
    col = grad_stops((yc - 30.0) / 450.0, [(0.0, (13, 11, 26)), (1.0, (20, 15, 38))])
    # 底层渐变卡片
    back = cov(sd_round_rect(xc, yc, 272.0, 272.0, 166.0, 166.0, 54.0), sc * 0.9)
    bcol = grad_stops(((xc - 106.0) * 0.5 + (yc - 106.0) * 0.5) / 332.0, G_INDIGO)
    col = mix(col, bcol, back)
    # 前层深色卡片
    front_sd = sd_round_rect(xc, yc, 242.0, 242.0, 168.0, 168.0, 54.0)
    front = cov(front_sd, sc * 0.9)
    fcol = grad_stops((yc - 74.0) / 336.0, [(0.0, (30, 24, 58)), (1.0, (18, 14, 36))])
    col = mix(col, fcol, front)
    # 前层卡片描边
    edge = cov(abs(front_sd) - 1.5, sc * 0.9)
    col = mix(col, (255, 255, 255), edge * 0.22)
    # 白色 Mz
    letters = max(poly_cov(x0, y0, sc, MZ5[0], 4), poly_cov(x0, y0, sc, MZ5[1], 4))
    col = mix(col, WHITE, letters)
    # 渐变播放徽章
    badge = cov(math.hypot(xc - 356.0, yc - 338.0) - 34.0, sc * 0.9) * (1.0 - poly_cov(x0, y0, sc, [(345.0, 323.0), (345.0, 353.0), (371.0, 338.0)], 4))
    bcol2 = grad_stops((xc - 322.0) / 68.0 * 0.6 + 0.4, G_INDIGO)
    col = mix(col, bcol2, badge)
    return col


VARIANTS = [
    ('1-gradient-badge.png', '方案1 渐变底+白色Mz+播放徽章（当前在用）', px_1),
    ('2-neon-dark.png', '方案2 深色霓虹渐变Mz+渐变描边', px_2),
    ('3-play-cutout.png', '方案3 青蓝紫底+白色播放三角+Mz镂空', px_3),
    ('4-camera.png', '方案4 渐变底+白色摄像机+Mz镂空', px_4),
    ('5-stacked-cards.png', '方案5 深色底+层叠渐变卡片+白色Mz', px_5),
]


def main():
    only = sys.argv[1:]
    for fname, desc, fn in VARIANTS:
        if only and fname not in only and fname.split('-')[0] not in only:
            continue
        rows = make(fn)
        path = os.path.join(OUT, fname)
        open(path, 'wb').write(png_encode(SIZE, rows))
        print('generated', path, '-', desc)


if __name__ == '__main__':
    main()
