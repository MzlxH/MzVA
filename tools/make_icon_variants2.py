# -*- coding: utf-8 -*-
"""第二轮图标候选：基于用户选中的「层叠卡片 + 深色底 + 白色 Mz + 渐变播放徽章」方向再设计 5 款。
输出到 icon-candidates/round2/ ，并合成对比图 contact-sheet.png（上排 200px 大图 / 下排 40px 小图，左到右 R1~R5）。
纯 Python 实现，不依赖 Pillow。
"""
import math, os, struct, sys, zlib

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from make_icon import sd_round_rect, point_in_poly, poly_cov, cov, mix, M_PTS, Z_PTS
from img2ico import decode_png, resize_square

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, 'icon-candidates', 'round2')
os.makedirs(OUT, exist_ok=True)

SIZE = 512
WHITE = (255.0, 252.0, 250.0)

G_INDIGO = [(0.0, (79, 70, 229)), (0.5, (168, 85, 247)), (1.0, (255, 61, 110))]
G_RIM = [(0.0, (129, 140, 248)), (0.5, (192, 132, 252)), (1.0, (244, 114, 182))]


def grad_stops(t, stops):
    t = min(max(t, 0.0), 1.0)
    for i in range(len(stops) - 1):
        t0, c0 = stops[i]
        t1, c1 = stops[i + 1]
        if t <= t1:
            return mix(c0, c1, (t - t0) / (t1 - t0))
    return stops[-1][1]


def transform(pts, s, tx, ty):
    return [(x * s + tx, y * s + ty) for x, y in pts]


def tri_pts(cx, cy, r):
    """播放三角（左对齐竖边 + 右顶点），按徽章半径 r 等比"""
    return [(cx - r * 0.32, cy - r * 0.44), (cx - r * 0.32, cy + r * 0.44), (cx + r * 0.44, cy)]


def sd_round_rect_rot(x, y, cx, cy, hw, hh, r, ang):
    dx, dy = x - cx, y - cy
    ca, sa = math.cos(ang), math.sin(ang)
    lx = dx * ca + dy * sa + cx
    ly = -dx * sa + dy * ca + cy
    return sd_round_rect(lx, ly, cx, cy, hw, hh, r)


def make(render_pixel):
    rows = []
    for py in range(SIZE):
        y0 = float(py)
        yc = py + 0.5
        row = bytearray()
        for px in range(SIZE):
            x0 = float(px)
            xc = px + 0.5
            bg_sd = sd_round_rect(xc, yc, 256.0, 256.0, 250.0, 250.0, 112.0)
            a_bg = cov(bg_sd, 0.9)
            if a_bg <= 0.0:
                row += b'\x00\x00\x00\x00'
                continue
            col = render_pixel(x0, y0, xc, yc, 1.0)
            row += bytes((int(min(max(col[0], 0), 255) + 0.5), int(min(max(col[1], 0), 255) + 0.5),
                          int(min(max(col[2], 0), 255) + 0.5), int(a_bg * 255 + 0.5)))
        rows.append(bytes(row))
    return rows


MZ5 = (transform(M_PTS, 0.78, 52.5, 45.4), transform(Z_PTS, 0.78, 52.5, 45.4))


def letters_cov(x0, y0, sc, mz, n=4):
    return max(poly_cov(x0, y0, sc, mz[0], n), poly_cov(x0, y0, sc, mz[1], n))


# ============================== R1 精修原版：层叠卡片 + 投影 + 渐变微光 ==============================
def px_r1(x0, y0, xc, yc, sc):
    col = grad_stops((yc - 20.0) / 470.0, [(0.0, (12, 10, 26)), (1.0, (19, 14, 38))])
    amb = max(0.0, 1.0 - math.hypot(xc - 360.0, yc - 370.0) / 310.0) ** 2 * 0.30
    col = mix(col, (112, 52, 192), amb)
    # 底层渐变卡片
    back_sd = sd_round_rect(xc, yc, 272.0, 272.0, 166.0, 166.0, 54.0)
    back = cov(back_sd, sc * 0.9)
    bcol = grad_stops(((xc - 106.0) * 0.5 + (yc - 106.0) * 0.5) / 332.0, G_INDIGO)
    bcol = mix(bcol, (255, 255, 255), 0.05)
    glow = max(0.0, 1.0 - max(back_sd, 0.0) / 34.0) ** 2 * 0.32
    col = mix(col, bcol, glow)
    col = mix(col, bcol, back)
    # 前层卡片柔和投影
    sh_sd = sd_round_rect(xc, yc, 252.0, 254.0, 168.0, 168.0, 54.0)
    shadow = max(0.0, 1.0 - max(sh_sd, 0.0) / 30.0) ** 2 * 0.48
    col = mix(col, (6, 4, 14), shadow)
    # 前层深色卡片
    front_sd = sd_round_rect(xc, yc, 242.0, 242.0, 168.0, 168.0, 54.0)
    front = cov(front_sd, sc * 0.9)
    fcol = grad_stops((yc - 74.0) / 336.0, [(0.0, (34, 27, 64)), (1.0, (17, 13, 34))])
    fcol = mix(fcol, (255, 255, 255), max(0.0, 1.0 - (yc - 74.0) / 140.0) * 0.05)
    col = mix(col, fcol, front)
    edge = cov(abs(front_sd) - 1.5, sc * 0.9)
    col = mix(col, (255, 255, 255), edge * 0.24)
    # 白色 Mz（带极轻微冷色渐变）
    letters = letters_cov(x0, y0, sc, MZ5)
    lcol = mix(WHITE, (224, 218, 255), min(max((yc - 180.0) / 130.0, 0.0), 1.0) * 0.35)
    col = mix(col, lcol, letters)
    # 渐变播放徽章（三角镂空）
    badge = cov(math.hypot(xc - 356.0, yc - 338.0) - 34.0, sc * 0.9) * (1.0 - poly_cov(x0, y0, sc, tri_pts(356.0, 338.0, 34.0), 4))
    bcol2 = grad_stops((xc - 322.0) / 68.0 * 0.6 + 0.4, G_INDIGO)
    col = mix(col, bcol2, badge)
    return col


# ============================== R2 双渐变卡：前卡渐变描边 + 深紫渐变填充 ==============================
def px_r2(x0, y0, xc, yc, sc):
    col = grad_stops((yc - 20.0) / 470.0, [(0.0, (11, 10, 28)), (1.0, (17, 12, 36))])
    amb = max(0.0, 1.0 - math.hypot(xc - 350.0, yc - 360.0) / 315.0) ** 2 * 0.28
    col = mix(col, (120, 55, 200), amb)
    back_sd = sd_round_rect(xc, yc, 272.0, 272.0, 166.0, 166.0, 54.0)
    back = cov(back_sd, sc * 0.9)
    bcol = grad_stops(((xc - 106.0) * 0.5 + (yc - 106.0) * 0.5) / 332.0, G_INDIGO)
    glow = max(0.0, 1.0 - max(back_sd, 0.0) / 32.0) ** 2 * 0.30
    col = mix(col, bcol, glow)
    col = mix(col, bcol, back)
    sh_sd = sd_round_rect(xc, yc, 252.0, 254.0, 168.0, 168.0, 54.0)
    shadow = max(0.0, 1.0 - max(sh_sd, 0.0) / 30.0) ** 2 * 0.48
    col = mix(col, (5, 3, 12), shadow)
    # 前卡：深紫渐变填充
    front_sd = sd_round_rect(xc, yc, 242.0, 242.0, 168.0, 168.0, 54.0)
    front = cov(front_sd, sc * 0.9)
    dt = ((xc - 74.0) * 0.5 + (yc - 74.0) * 0.5) / 336.0
    fcol = grad_stops(dt, [(0.0, (48, 34, 100)), (0.55, (31, 23, 70)), (1.0, (21, 15, 46))])
    col = mix(col, fcol, front)
    # 渐变描边 + 内侧微光
    rim_col = grad_stops(dt, G_RIM)
    rim = cov(abs(front_sd) - 2.2, sc * 0.9)
    rim_glow = max(0.0, 1.0 - abs(front_sd) / 16.0) ** 2 * 0.30
    col = mix(col, rim_col, rim_glow * front)
    col = mix(col, rim_col, rim)
    # 白色 Mz
    letters = letters_cov(x0, y0, sc, MZ5)
    col = mix(col, WHITE, letters)
    # 渐变播放徽章
    badge = cov(math.hypot(xc - 356.0, yc - 338.0) - 34.0, sc * 0.9) * (1.0 - poly_cov(x0, y0, sc, tri_pts(356.0, 338.0, 34.0), 4))
    bcol2 = grad_stops((xc - 322.0) / 68.0 * 0.6 + 0.4, G_INDIGO)
    col = mix(col, bcol2, badge)
    return col


# ============================== R3 三卡队列：三层卡片错位叠放 ==============================
MZ3 = (transform(M_PTS, 0.72, 67.04, 60.56), transform(Z_PTS, 0.72, 67.04, 60.56))


def px_r3(x0, y0, xc, yc, sc):
    col = grad_stops((yc - 20.0) / 470.0, [(0.0, (11, 9, 24)), (1.0, (18, 13, 36))])
    amb = max(0.0, 1.0 - math.hypot(xc - 380.0, yc - 385.0) / 320.0) ** 2 * 0.28
    col = mix(col, (112, 52, 192), amb)
    # 第 3 层（最远，稍暗）
    c1_sd = sd_round_rect(xc, yc, 296.0, 296.0, 144.0, 144.0, 48.0)
    c1 = cov(c1_sd, sc * 0.9)
    col1 = grad_stops(((xc - 152.0) * 0.5 + (yc - 152.0) * 0.5) / 288.0, [(0.0, (120, 72, 232)), (1.0, (255, 84, 132))])
    col1 = mix(col1, (14, 10, 28), 0.34)
    col = mix(col, col1, c1)
    # 第 2 层
    c2_sd = sd_round_rect(xc, yc, 270.0, 270.0, 154.0, 154.0, 51.0)
    c2 = cov(c2_sd, sc * 0.9)
    col2 = grad_stops(((xc - 116.0) * 0.5 + (yc - 116.0) * 0.5) / 308.0, G_INDIGO)
    col2 = mix(col2, (14, 10, 28), 0.16)
    sh2 = max(0.0, 1.0 - max(sd_round_rect(xc, yc, 277.0, 279.0, 154.0, 154.0, 51.0), 0.0) / 22.0) ** 2 * 0.40
    col = mix(col, (5, 3, 12), sh2)
    col = mix(col, col2, c2)
    # 前层深色卡片
    shf = max(0.0, 1.0 - max(sd_round_rect(xc, yc, 250.0, 252.0, 164.0, 164.0, 54.0), 0.0) / 24.0) ** 2 * 0.46
    col = mix(col, (5, 3, 12), shf)
    f_sd = sd_round_rect(xc, yc, 242.0, 242.0, 164.0, 164.0, 54.0)
    f = cov(f_sd, sc * 0.9)
    fcol = grad_stops((yc - 78.0) / 328.0, [(0.0, (32, 26, 62)), (1.0, (16, 12, 32))])
    col = mix(col, fcol, f)
    edge = cov(abs(f_sd) - 1.5, sc * 0.9)
    col = mix(col, (255, 255, 255), edge * 0.22)
    # 白色 Mz
    letters = letters_cov(x0, y0, sc, MZ3)
    col = mix(col, WHITE, letters)
    # 渐变播放徽章
    badge = cov(math.hypot(xc - 350.0, yc - 340.0) - 30.0, sc * 0.9) * (1.0 - poly_cov(x0, y0, sc, tri_pts(350.0, 340.0, 30.0), 4))
    bcol2 = grad_stops((xc - 320.0) / 60.0 * 0.6 + 0.4, G_INDIGO)
    col = mix(col, bcol2, badge)
    return col


# ============================== R4 倾斜叠卡：后卡旋转 10° ==============================
ANG4 = math.radians(9.0)
MZ4 = (transform(M_PTS, 0.76, 55.32, 48.48), transform(Z_PTS, 0.76, 55.32, 48.48))


def px_r4(x0, y0, xc, yc, sc):
    col = grad_stops((yc - 20.0) / 470.0, [(0.0, (12, 10, 26)), (1.0, (19, 14, 38))])
    amb = max(0.0, 1.0 - math.hypot(xc - 360.0, yc - 370.0) / 310.0) ** 2 * 0.28
    col = mix(col, (112, 52, 192), amb)
    # 后卡：中心 (274,274) 旋转 10°
    b_sd = sd_round_rect_rot(xc, yc, 274.0, 274.0, 162.0, 162.0, 52.0, ANG4)
    b = cov(b_sd, sc * 0.9)
    bcol = grad_stops(((xc - 88.0) * 0.5 + (yc - 88.0) * 0.5) / 372.0, G_INDIGO)
    glow = max(0.0, 1.0 - max(b_sd, 0.0) / 32.0) ** 2 * 0.30
    col = mix(col, bcol, glow)
    col = mix(col, bcol, b)
    # 前卡不旋转 at (240,240)
    sh_sd = sd_round_rect(xc, yc, 250.0, 252.0, 164.0, 164.0, 54.0)
    shadow = max(0.0, 1.0 - max(sh_sd, 0.0) / 28.0) ** 2 * 0.46
    col = mix(col, (6, 4, 14), shadow)
    f_sd = sd_round_rect(xc, yc, 240.0, 240.0, 164.0, 164.0, 54.0)
    f = cov(f_sd, sc * 0.9)
    fcol = grad_stops((yc - 76.0) / 328.0, [(0.0, (34, 27, 64)), (1.0, (17, 13, 34))])
    fcol = mix(fcol, (255, 255, 255), max(0.0, 1.0 - (yc - 76.0) / 140.0) * 0.05)
    col = mix(col, fcol, f)
    edge = cov(abs(f_sd) - 1.5, sc * 0.9)
    col = mix(col, (255, 255, 255), edge * 0.24)
    letters = letters_cov(x0, y0, sc, MZ4)
    lcol = mix(WHITE, (224, 218, 255), min(max((yc - 180.0) / 130.0, 0.0), 1.0) * 0.30)
    col = mix(col, lcol, letters)
    badge = cov(math.hypot(xc - 352.0, yc - 336.0) - 32.0, sc * 0.9) * (1.0 - poly_cov(x0, y0, sc, tri_pts(352.0, 336.0, 32.0), 4))
    bcol2 = grad_stops((xc - 320.0) / 64.0 * 0.6 + 0.4, G_INDIGO)
    col = mix(col, bcol2, badge)
    return col


# ============================== R5 霓虹描边：极暗前卡 + 4px 渐变描边 + 白底渐变播放 ==============================
def px_r5(x0, y0, xc, yc, sc):
    col = grad_stops((yc - 20.0) / 470.0, [(0.0, (10, 9, 22)), (1.0, (15, 11, 32))])
    amb = max(0.0, 1.0 - math.hypot(xc - 360.0, yc - 370.0) / 330.0) ** 2 * 0.36
    col = mix(col, (124, 56, 205), amb)
    back_sd = sd_round_rect(xc, yc, 272.0, 272.0, 166.0, 166.0, 54.0)
    back = cov(back_sd, sc * 0.9)
    bcol = grad_stops(((xc - 106.0) * 0.5 + (yc - 106.0) * 0.5) / 332.0, G_INDIGO)
    glow = max(0.0, 1.0 - max(back_sd, 0.0) / 38.0) ** 2 * 0.40
    col = mix(col, bcol, glow)
    col = mix(col, bcol, back)
    sh_sd = sd_round_rect(xc, yc, 252.0, 254.0, 168.0, 168.0, 54.0)
    shadow = max(0.0, 1.0 - max(sh_sd, 0.0) / 30.0) ** 2 * 0.50
    col = mix(col, (4, 3, 10), shadow)
    front_sd = sd_round_rect(xc, yc, 242.0, 242.0, 168.0, 168.0, 54.0)
    front = cov(front_sd, sc * 0.9)
    fcol = grad_stops((yc - 74.0) / 336.0, [(0.0, (18, 14, 36)), (1.0, (9, 7, 20))])
    col = mix(col, fcol, front)
    # 4px 渐变描边 + 外发光 + 内发光
    dt = ((xc - 74.0) * 0.5 + (yc - 74.0) * 0.5) / 336.0
    rim_col = grad_stops(dt, G_INDIGO)
    rim = cov(abs(front_sd) - 2.4, sc * 0.9)
    rim_out = max(0.0, 1.0 - abs(front_sd) / 16.0) ** 2 * 0.32 * (1.0 - front)
    rim_in = max(0.0, 1.0 - abs(front_sd) / 12.0) ** 2 * 0.16 * front
    col = mix(col, rim_col, rim_out)
    col = mix(col, rim_col, rim_in)
    col = mix(col, rim_col, rim)
    # 白色 Mz
    letters = letters_cov(x0, y0, sc, MZ5)
    col = mix(col, WHITE, letters)
    # 白底徽章 + 渐变播放三角
    d_b = math.hypot(xc - 356.0, yc - 338.0)
    badge = cov(d_b - 34.0, sc * 0.9)
    tri = poly_cov(x0, y0, sc, tri_pts(356.0, 338.0, 34.0), 4)
    bglow = max(0.0, 1.0 - max(d_b - 34.0, 0.0) / 16.0) ** 2 * 0.35
    col = mix(col, (244, 114, 182), bglow * (1.0 - badge))
    col = mix(col, WHITE, badge * (1.0 - tri))
    tcol = grad_stops((xc - 345.0) / 34.0 * 0.6 + 0.4, G_INDIGO)
    col = mix(col, tcol, badge * tri)
    return col


VARIANTS = [
    ('r1-refined.png', 'R1 精修原版：层叠渐变卡 + 投影 + 白色 Mz + 镂空播放徽章', px_r1),
    ('r2-dual-gradient.png', 'R2 双渐变卡：前卡深紫渐变填充 + 渐变描边', px_r2),
    ('r3-triple-stack.png', 'R3 三卡队列：三层卡片错位叠放，纵深更强', px_r3),
    ('r4-tilted.png', 'R4 倾斜叠卡：后卡旋转 9°，更有动感', px_r4),
    ('r5-neon-rim.png', 'R5 霓虹描边：极暗前卡 + 渐变描边发光 + 白底渐变播放', px_r5),
]


def png_encode_rgb(w, h, rows):
    raw = b''.join(b'\x00' + bytes(r) for r in rows)

    def chunk(tag, data):
        c = struct.pack('>I', len(data)) + tag + data
        return c + struct.pack('>I', zlib.crc32(tag + data) & 0xffffffff)

    ihdr = struct.pack('>IIBBBBB', w, h, 8, 2, 0, 0, 0)
    return b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', ihdr) + chunk(b'IDAT', zlib.compress(raw, 9)) + chunk(b'IEND', b'')


def compose_sheet(paths, out_path, big=200, small=40, gap=18, pad=26):
    tiles = []
    for p in paths:
        w, h, rows = decode_png(open(p, 'rb').read())
        tiles.append((resize_square(rows, w, h, big), resize_square(rows, w, h, small)))
    n = len(tiles)
    W = pad * 2 + n * big + (n - 1) * gap
    H = pad + big + 14 + small + pad
    canvas = [bytearray(bytes((22, 20, 38)) * W) for _ in range(H)]

    def blend(ox, oy, tile):
        for y, r in enumerate(tile):
            crow = canvas[oy + y]
            for x in range(len(r) // 4):
                a = r[x * 4 + 3]
                if a == 0:
                    continue
                i = (ox + x) * 3
                if a == 255:
                    crow[i:i + 3] = r[x * 4:x * 4 + 3]
                else:
                    af = a / 255.0
                    for k in range(3):
                        crow[i + k] = int(r[x * 4 + k] * af + crow[i + k] * (1 - af) + 0.5)

    for idx, (tbig, tsmall) in enumerate(tiles):
        ox = pad + idx * (big + gap)
        oy = pad
        # 1px 细边框，方便看清深色图标边界
        bc = (60, 56, 96)
        for x in range(ox - 1, ox + big + 1):
            for yy in (oy - 1, oy + big):
                i = x * 3
                canvas[yy][i:i + 3] = bytes(bc)
        for y in range(oy - 1, oy + big + 1):
            for xx in (ox - 1, ox + big):
                i = xx * 3
                canvas[y][i:i + 3] = bytes(bc)
        blend(ox, oy, tbig)
        sx = ox + (big - small) // 2
        sy = oy + big + 14
        blend(sx, sy, tsmall)
    open(out_path, 'wb').write(png_encode_rgb(W, H, canvas))
    print('contact sheet ->', out_path, f'({W}x{H})')


def main():
    only = sys.argv[1:]
    paths = []
    for fname, desc, fn in VARIANTS:
        path = os.path.join(OUT, fname)
        paths.append(path)
        if only and fname not in only and fname.split('-')[0] not in only:
            continue
        rows = make(fn)
        # 写 RGBA PNG（保留圆角透明）
        from make_icon import png_encode
        open(path, 'wb').write(png_encode(SIZE, rows))
        print('generated', path, '-', desc)
    if not only:
        compose_sheet(paths, os.path.join(OUT, 'contact-sheet.png'))


if __name__ == '__main__':
    main()
