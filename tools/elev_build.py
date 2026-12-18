#!/usr/bin/env python3
"""גובה לכל משבצת בקובץ אחד: tiles/<i>_<j>.e.bin.

במקום ~25 אריחי Terrarium (‏AWS, z13) לכל משבצת בהורדה – קובץ אחד דחוס (~115 KB במקום ~0.7 MB בכרמל),
באותה רזולוציה (פיקסלים של z13) ובדיוק של 10 ס"מ. הגובה לא משתנה – נבנה רק למשבצות שעוד אין להן קובץ.

פורמט (gzip): כותרת – 5 מספרים int32 little-endian: [0x31454c45 ('ELE1'), x0, y0, w, h] (פיקסל עולמי ב-z13 של
הפינה השמאלית-עליונה, רוחב, גובה); אחריה – לכל פיקסל (שורה אחרי שורה) ההפרש מהניבוי "מישור"
(שמאל + למעלה − שמאל-למעלה; בשורה/עמודה הראשונה – השכן היחיד), בדצימטרים, ב-zigzag + varint.
האפליקציה מפענחת ב-elev.js (decodeCell).
שימוש: python3 tools/elev_build.py <תיקיית tiles>
"""
import gzip, io, json, math, os, struct, sys, urllib.request
from concurrent.futures import ThreadPoolExecutor

import numpy as np
from PIL import Image

Z = 13
N = 1 << Z
CELL = 0.1
MARGIN = 2  # פיקסלים מעבר לקצה המשבצת – דגימה בילינארית ליד הקצה
URL = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png'


def wx(lon):
    return (lon + 180) / 360 * N * 256


def wy(lat):
    r = lat * math.pi / 180
    return (1 - math.asinh(math.tan(r)) / math.pi) / 2 * N * 256


_tiles = {}


def tile(x, y):
    if (x, y) in _tiles:
        return _tiles[(x, y)]
    for attempt in range(5):
        try:
            with urllib.request.urlopen(URL.format(z=Z, x=x, y=y), timeout=60) as r:
                a = np.asarray(Image.open(io.BytesIO(r.read())).convert('RGB')).astype(np.float64)
            break
        except Exception:
            if attempt == 4:
                raise
    _tiles[(x, y)] = a[:, :, 0] * 256 + a[:, :, 1] + a[:, :, 2] / 256 - 32768
    return _tiles[(x, y)]


def encode(grid):
    v = np.round(grid * 10).astype(np.int64)  # דצימטרים
    p = np.zeros_like(v)
    p[1:, 1:] = v[1:, :-1] + v[:-1, 1:] - v[:-1, :-1]
    p[0, 1:] = v[0, :-1]
    p[1:, 0] = v[:-1, 0]
    r = (v - p).ravel()
    z = np.where(r >= 0, 2 * r, -2 * r - 1)
    out = bytearray()
    for val in z.tolist():
        while val >= 128:
            out.append((val & 127) | 128)
            val >>= 7
        out.append(val)
    return bytes(out)


def build(i, j, out_dir):
    w, s, e, n = i * CELL, j * CELL, (i + 1) * CELL, (j + 1) * CELL
    x0, x1 = math.floor(wx(w)) - MARGIN, math.floor(wx(e)) + MARGIN
    y0, y1 = math.floor(wy(n)) - MARGIN, math.floor(wy(s)) + MARGIN
    W, H = x1 - x0 + 1, y1 - y0 + 1
    grid = np.zeros((H, W))
    for tx in range(x0 // 256, x1 // 256 + 1):
        for ty in range(y0 // 256, y1 // 256 + 1):
            t = tile(tx, ty)
            ax0, ax1 = max(x0, tx * 256), min(x1, tx * 256 + 255)
            ay0, ay1 = max(y0, ty * 256), min(y1, ty * 256 + 255)
            grid[ay0 - y0:ay1 - y0 + 1, ax0 - x0:ax1 - x0 + 1] = t[ay0 - ty * 256:ay1 - ty * 256 + 1, ax0 - tx * 256:ax1 - tx * 256 + 1]
    body = struct.pack('<5i', 0x31454C45, x0, y0, W, H) + encode(grid)
    with open(os.path.join(out_dir, f'{i}_{j}.e.bin'), 'wb') as f:
        f.write(gzip.compress(body, 9))


def main():
    out_dir = sys.argv[1]
    os.makedirs(out_dir, exist_ok=True)
    here = os.path.dirname(os.path.abspath(__file__))
    # ארגומנט שני – רשימת משבצות אחרת (אזור נוסף, tools/regions.json; אותו מבנה כמו land.json)
    cells = json.load(open(sys.argv[2] if len(sys.argv) > 2 else os.path.join(here, '..', 'land.json')))['cells']
    todo = [(i, j) for i, j in cells if not os.path.exists(os.path.join(out_dir, f'{i}_{j}.e.bin'))]
    print('elevation cells to build', len(todo), 'of', len(cells))
    # הורדת האריחים במקביל, ואז בנייה
    need = set()
    for i, j in todo:
        w, s, e, n = i * CELL, j * CELL, (i + 1) * CELL, (j + 1) * CELL
        for tx in range((math.floor(wx(w)) - MARGIN) // 256, (math.floor(wx(e)) + MARGIN) // 256 + 1):
            for ty in range((math.floor(wy(n)) - MARGIN) // 256, (math.floor(wy(s)) + MARGIN) // 256 + 1):
                need.add((tx, ty))
    with ThreadPoolExecutor(16) as ex:
        list(ex.map(lambda t: tile(*t), sorted(need)))
    for i, j in todo:
        build(i, j, out_dir)
    total = sum(os.path.getsize(os.path.join(out_dir, f'{i}_{j}.e.bin')) for i, j in cells if os.path.exists(os.path.join(out_dir, f'{i}_{j}.e.bin')))
    print('elevation files', len(cells), 'MB', round(total / 1e6, 1))


if __name__ == '__main__':
    main()
