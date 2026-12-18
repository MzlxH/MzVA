# -*- coding: utf-8 -*-
"""生成占位品牌图标：brand/icon.png (512) 与 brand/icon.ico (16~256 多尺寸)
纯 Python 实现（不依赖 Pillow）。用户可直接用自己的 icon.png / icon.ico 覆盖。
"""
import math, os, struct, sys, zlib

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BRAND = os.path.join(ROOT, 'brand')
os.makedirs(BRAND, exist_ok=True)


def sd_round_rect(x, y, cx, cy, hw, hh, r):
    dx = abs(x - cx) - (hw - r)
    dy = abs(y - cy) - (hh - r)
    return math.hypot(max(dx, 0.0), max(dy, 0.0)) + min(max(dx, dy), 0.0) - r


def sd_polygon(x, y, pts):
    cx = sum(p[0] for p in pts) / len(pts)
    cy = sum(p[1] for p in pts) / len(pts)
    d = -1e9
    n = len(pts)
    for i in range(n):
        x1, y1 = pts[i]
        x2, y2 = pts[(i + 1) % n]
        ex, ey = x2 - x1, y2 - y1
        nx, ny = ey, -ex
        ln = math.hypot(nx, ny)
        nx, ny = nx / ln, ny / ln
        # 法线指向多边形外侧
        if (cx - x1) * nx + (cy - y1) * ny > 0:
            nx, ny = -nx, -ny
        d = max(d, (x - x1) * nx + (y - y1) * ny)
    return d


def lerp(a, b, t):
    return a + (b - a) * t


def mix(c1, c2, t):
    return (lerp(c1[0], c2[0], t), lerp(c1[1], c2[1], t), lerp(c1[2], c2[2], t))


def grad(t):
    stops = [(0.0, (79, 70, 229)), (0.5, (168, 85, 247)), (1.0, (255, 61, 110))]
    t = min(max(t, 0.0), 1.0)
    for i in range(len(stops) - 1):
        t0, c0 = stops[i]
        t1, c1 = stops[i + 1]
        if t <= t1:
            return mix(c0, c1, (t - t0) / (t1 - t0))
    return stops[-1][1]


def point_in_poly(x, y, pts):
    inside = False
    n = len(pts)
    j = n - 1
    for i in range(n):
        xi, yi = pts[i]
        xj, yj = pts[j]
        if (yi > y) != (yj > y):
            if x < (xj - xi) * (y - yi) / (yj - yi) + xi:
                inside = not inside
        j = i
    return inside


def poly_cov(x0, y0, px, pts, n=4):
    """像素 [x0,x0+px]x[y0,y0+px] 被多边形覆盖的比例（n×n 超采样，支持凹多边形）"""
    xs = [p[0] for p in pts]
    ys = [p[1] for p in pts]
    if x0 + px <= min(xs) or x0 >= max(xs) or y0 + px <= min(ys) or y0 >= max(ys):
        return 0.0
    step = px / n
    hit = 0
    for i in range(n):
        sy = y0 + (i + 0.5) * step
        for j in range(n):
            sx = x0 + (j + 0.5) * step
            if point_in_poly(sx, sy, pts):
                hit += 1
    return hit / (n * n)


def cov(sd, aa=1.0):
    # 1px 抗锯齿
    return min(max(0.5 - sd / aa, 0.0), 1.0)


# 几何字母 "Mz"（块面造型，纯多边形，不依赖字体）
M_PTS = [(84.0, 326.0), (84.0, 178.0), (120.0, 178.0), (170.0, 248.0), (220.0, 178.0), (256.0, 178.0),
         (256.0, 326.0), (222.0, 326.0), (222.0, 232.0), (170.0, 302.0), (118.0, 232.0), (118.0, 326.0)]
Z_PTS = [(282.0, 178.0), (402.0, 178.0), (402.0, 212.0), (346.0, 292.0), (402.0, 292.0),
         (402.0, 326.0), (282.0, 326.0), (282.0, 292.0), (338.0, 212.0), (282.0, 212.0)]
PLAY_BADGE = [(378.0, 374.0), (378.0, 410.0), (410.0, 392.0)]
BADGE_CX, BADGE_CY, BADGE_R = 392.0, 392.0, 47.0
WHITE = (255.0, 252.0, 250.0)


def render(size):
    """在 512 设计坐标系中按像素区域采样，直接输出 size x size 的 RGBA bytes"""
    scale = 512.0 / size
    ss = 4 if size >= 128 else 6
    rows = []
    for py in range(size):
        row = bytearray()
        y0 = py * scale
        yc = y0 + scale * 0.5
        for px in range(size):
            x0 = px * scale
            xc = x0 + scale * 0.5
            bg_sd = sd_round_rect(xc, yc, 256.0, 256.0, 250.0, 250.0, 112.0)
            a_bg = cov(bg_sd, scale * 0.9)
            if a_bg <= 0.0:
                row += b'\x00\x00\x00\x00'
                continue
            t = (xc * 0.55 + yc * 0.45) / 512.0
            col = grad(t)
            hl = max(0.0, 1.0 - math.hypot(xc - 110.0, yc - 80.0) / 430.0) * 0.18
            col = mix(col, (255, 255, 255), hl)
            vig = max(0.0, (math.hypot(xc - 256.0, yc - 256.0) - 175.0) / 330.0) * 0.2
            col = mix(col, (24, 8, 40), min(vig, 0.35))

            c_letters = max(poly_cov(x0, y0, scale, M_PTS, ss), poly_cov(x0, y0, scale, Z_PTS, ss))

            # 右下角播放徽章：白色圆底 + 镂空播放三角（透出渐变背景）
            sd_badge = math.hypot(xc - BADGE_CX, yc - BADGE_CY) - BADGE_R
            c_badge = cov(sd_badge, scale * 0.9) * (1.0 - poly_cov(x0, y0, scale, PLAY_BADGE, ss))

            g = min(max(c_letters, c_badge), 1.0)
            col = mix(col, WHITE, g)
            row += bytes((int(col[0] + 0.5), int(col[1] + 0.5), int(col[2] + 0.5), int(a_bg * 255 + 0.5)))
        rows.append(bytes(row))
    return rows


def png_encode(size, rows):
    raw = b''.join(b'\x00' + r for r in rows)

    def chunk(tag, data):
        c = struct.pack('>I', len(data)) + tag + data
        return c + struct.pack('>I', zlib.crc32(tag + data) & 0xffffffff)

    ihdr = struct.pack('>IIBBBBB', size, size, 8, 6, 0, 0, 0)
    return b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', ihdr) + chunk(b'IDAT', zlib.compress(raw, 9)) + chunk(b'IEND', b'')


def bmp_encode(size, rows):
    # ICO 内嵌 DIB：BITMAPINFOHEADER + BGRA 自底向上 + AND 掩码
    hdr = struct.pack('<IiiHHIIiiII', 40, size, size * 2, 1, 32, 0, size * size * 4, 0, 0, 0, 0)
    pix = bytearray()
    mask_row = ((size + 31) // 32) * 4
    mask = bytearray()
    for y in range(size - 1, -1, -1):
        r = rows[y]
        for x in range(size):
            R, G, B, A = r[x * 4], r[x * 4 + 1], r[x * 4 + 2], r[x * 4 + 3]
            pix += bytes((B, G, R, A))
        m = bytearray(mask_row)
        for x in range(size):
            if r[x * 4 + 3] < 128:
                m[x // 8] |= 1 << (7 - (x % 8))
        mask += m
    return hdr + bytes(pix) + bytes(mask)


def write_ico(path, entries):
    # entries: list of (size, is_png, blob)
    n = len(entries)
    out = bytearray(struct.pack('<HHH', 0, 1, n))
    offset = 6 + 16 * n
    dirs = bytearray()
    blobs = bytearray()
    for size, is_png, blob in entries:
        w = 0 if size >= 256 else size
        h = 0 if size >= 256 else size
        dirs += struct.pack('<BBBBHHII', w, h, 0, 0, 1, 32, len(blob), offset)
        offset += len(blob)
        blobs += blob
    open(path, 'wb').write(bytes(out + dirs + blobs))


def main():
    sizes = [16, 24, 32, 48, 64, 128, 256]
    cache = {}
    for s in sizes:
        cache[s] = render(s)
    # 512 UI 大图
    rows512 = render(512)
    open(os.path.join(BRAND, 'icon.png'), 'wb').write(png_encode(512, rows512))
    entries = []
    for s in sizes:
        if s >= 256:
            entries.append((s, True, png_encode(s, cache[s])))
        else:
            entries.append((s, False, bmp_encode(s, cache[s])))
    write_ico(os.path.join(BRAND, 'icon.ico'), entries)
    print('generated', os.path.join(BRAND, 'icon.png'), os.path.join(BRAND, 'icon.ico'))


if __name__ == '__main__':
    main()
