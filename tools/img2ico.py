# -*- coding: utf-8 -*-
"""把任意正方形 PNG 图标转成 Windows 多尺寸 ICO + 512 预览 PNG（纯 Python，无第三方依赖）
用法:
    python tools/img2ico.py brand/我的图标.png
输出:
    brand/icon.ico   (16/24/32/48/64/128/256 多尺寸，256 为 PNG 压缩，其余为 BMP)
    brand/icon.png   (512x512 RGBA，用于界面 Logo)
"""
import os, struct, sys, zlib

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BRAND = os.path.join(ROOT, 'brand')


# ------------------------------ PNG 解码 ------------------------------

def decode_png(data):
    if data[:8] != b'\x89PNG\r\n\x1a\n':
        raise ValueError('不是有效的 PNG 文件')
    pos = 8
    width = height = bit_depth = color_type = interlace = None
    idat = bytearray()
    while pos < len(data):
        length, ctype = struct.unpack('>I4s', data[pos:pos + 8])
        chunk = data[pos + 8:pos + 8 + length]
        pos += 12 + length
        if ctype == b'IHDR':
            width, height, bit_depth, color_type, _comp, _filt, interlace = struct.unpack('>IIBBBBB', chunk)
        elif ctype == b'IDAT':
            idat += chunk
        elif ctype == b'IEND':
            break
    if bit_depth != 8 or color_type not in (2, 6) or interlace != 0:
        raise ValueError('仅支持 8bit、非隔行的 RGB / RGBA PNG，请先导出为普通 PNG')
    bpp = 3 if color_type == 2 else 4
    raw = zlib.decompress(bytes(idat))
    stride = width * bpp
    rows = []
    prev = bytearray(stride)
    p = 0
    for _y in range(height):
        ftype = raw[p]
        p += 1
        line = bytearray(raw[p:p + stride])
        p += stride
        if ftype == 1:
            for i in range(bpp, stride):
                line[i] = (line[i] + line[i - bpp]) & 0xFF
        elif ftype == 2:
            for i in range(stride):
                line[i] = (line[i] + prev[i]) & 0xFF
        elif ftype == 3:
            for i in range(stride):
                a = line[i - bpp] if i >= bpp else 0
                line[i] = (line[i] + ((a + prev[i]) >> 1)) & 0xFF
        elif ftype == 4:
            for i in range(stride):
                a = line[i - bpp] if i >= bpp else 0
                b = prev[i]
                c = prev[i - bpp] if i >= bpp else 0
                pa, pb, pc = abs(b - c), abs(a - c), abs(a + b - 2 * c)
                pr = a if (pa <= pb and pa <= pc) else (b if pb <= pc else c)
                line[i] = (line[i] + pr) & 0xFF
        rows.append(line)
        prev = line
    # 转 RGBA
    out = []
    for line in rows:
        if bpp == 4:
            out.append(bytearray(line))
        else:
            r = bytearray(width * 4)
            for x in range(width):
                r[x * 4:x * 4 + 3] = line[x * 3:x * 3 + 3]
                r[x * 4 + 3] = 255
            out.append(r)
    return width, height, out


# ------------------------------ 缩放（区域平均） ------------------------------

def resize_square(rows, w, h, size):
    # 先居中裁成正方形
    side = min(w, h)
    ox = (w - side) // 2
    oy = (h - side) // 2
    out = []
    scale = side / size
    for ty in range(size):
        sy0 = oy + ty * scale
        sy1 = oy + (ty + 1) * scale
        y0, y1 = int(sy0), max(int(sy0) + 1, int(sy1 + 0.9999))
        row = bytearray(size * 4)
        for tx in range(size):
            sx0 = ox + tx * scale
            sx1 = ox + (tx + 1) * scale
            x0, x1 = int(sx0), max(int(sx0) + 1, int(sx1 + 0.9999))
            r = g = b = a = wt = 0.0
            for yy in range(y0, min(y1, oy + side)):
                ly = rows[yy]
                wy = min(sy1, yy + 1) - max(sy0, yy)
                for xx in range(x0, min(x1, ox + side)):
                    wx = min(sx1, xx + 1) - max(sx0, xx)
                    wgt = wx * wy
                    i = xx * 4
                    al = ly[i + 3]
                    r += ly[i] * al * wgt
                    g += ly[i + 1] * al * wgt
                    b += ly[i + 2] * al * wgt
                    a += al * wgt
                    wt += wgt
            if wt <= 0 or a <= 0:
                continue
            row[tx * 4] = int(r / a + 0.5)
            row[tx * 4 + 1] = int(g / a + 0.5)
            row[tx * 4 + 2] = int(b / a + 0.5)
            row[tx * 4 + 3] = int(a / wt + 0.5)
        out.append(row)
    return out


# ------------------------------ 编码 ------------------------------

def png_encode(size, rows):
    raw = b''.join(b'\x00' + bytes(r) for r in rows)

    def chunk(tag, data):
        c = struct.pack('>I', len(data)) + tag + data
        return c + struct.pack('>I', zlib.crc32(tag + data) & 0xffffffff)

    ihdr = struct.pack('>IIBBBBB', size, size, 8, 6, 0, 0, 0)
    return b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', ihdr) + chunk(b'IDAT', zlib.compress(raw, 9)) + chunk(b'IEND', b'')


def bmp_encode(size, rows):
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
    n = len(entries)
    dirs = bytearray()
    blobs = bytearray()
    offset = 6 + 16 * n
    for size, blob in entries:
        w = 0 if size >= 256 else size
        dirs += struct.pack('<BBBBHHII', w, w, 0, 0, 1, 32, len(blob), offset)
        offset += len(blob)
        blobs += blob
    open(path, 'wb').write(struct.pack('<HHH', 0, 1, n) + bytes(dirs) + bytes(blobs))


def main():
    if len(sys.argv) < 2:
        print(__doc__)
        sys.exit(1)
    src = sys.argv[1]
    if not os.path.isabs(src) and not os.path.exists(src):
        src = os.path.join(ROOT, src)
    w, h, rows = decode_png(open(src, 'rb').read())
    os.makedirs(BRAND, exist_ok=True)
    sizes = [16, 24, 32, 48, 64, 128, 256]
    entries = []
    for s in sizes:
        small = resize_square(rows, w, h, s)
        entries.append((s, png_encode(s, small) if s >= 256 else bmp_encode(s, small)))
    write_ico(os.path.join(BRAND, 'icon.ico'), entries)
    big = resize_square(rows, w, h, 512)
    open(os.path.join(BRAND, 'icon.png'), 'wb').write(png_encode(512, big))
    print(f'已转换 {src} ({w}x{h}) -> brand/icon.ico + brand/icon.png (512)')


if __name__ == '__main__':
    main()
