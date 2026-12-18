#!/usr/bin/env python3
"""צל (עצים) לכל משבצת בקובץ אחד: tiles/<i>_<j>.s.bin.

מקור: ESA WorldCover 2021 (10 מ', CC BY 4.0) – סוג 10 = "עצים". לכל משבצת (0.1°) רשת של 600×600 (1/6000° – כ-18×16 מ'),
וכל תא = 1 אם לפחות 2 מ-4 הפיקסלים שבו (2×2 של 1/12000°) עצים. העצים כמעט לא משתנים – נבנה רק למשבצות שעוד אין
להן קובץ, ונשמר ב-release (כמו הגובה).

פורמט (gzip): כותרת – 5 מספרים int32 little-endian: [0x31444853 ('SHD1'), i, j, W, H]; אחריה – הביטים, שורה אחרי שורה
מצפון לדרום, כל שורה ממערב למזרח, 8 תאים לבית (הביט הגבוה ראשון; numpy.packbits). האפליקציה מפענחת ב-elev.js (Shade).
שימוש: python3 tools/shade_build.py <תיקיית tiles> [תיקייה לקבצי WorldCover] [רשימת משבצות]
"""
import gzip, json, os, struct, subprocess, sys

import numpy as np
import tifffile

CELL = 0.1
R = 6000  # תאים למעלה
URL = 'https://esa-worldcover.s3.eu-central-1.amazonaws.com/v200/2021/map/ESA_WorldCover_10m_2021_v200_{}_Map.tif'


def tile_name(lat0, lon0):
    return f"{'N' if lat0 >= 0 else 'S'}{abs(lat0):02d}{'E' if lon0 >= 0 else 'W'}{abs(lon0):03d}"


def main():
    out_dir = sys.argv[1]
    wc_dir = sys.argv[2] if len(sys.argv) > 2 else os.path.join(out_dir, '..', 'wc')
    os.makedirs(wc_dir, exist_ok=True)
    here = os.path.dirname(os.path.abspath(__file__))
    # ארגומנט שלישי – רשימת משבצות אחרת (אזור נוסף, tools/regions.json; אותו מבנה כמו land.json)
    cells = json.load(open(sys.argv[3] if len(sys.argv) > 3 else os.path.join(here, '..', 'land.json')))['cells']
    todo = [(i, j) for i, j in cells if not os.path.exists(os.path.join(out_dir, f'{i}_{j}.s.bin'))]
    print('shade cells to build', len(todo), 'of', len(cells))
    # לפי אריח של WorldCover (3°×3°, השם – הפינה הדרומית-מערבית)
    by_tile = {}
    for i, j in todo:
        lat0, lon0 = (j // 30) * 3, (i // 30) * 3
        by_tile.setdefault((lat0, lon0), []).append((i, j))
    for (lat0, lon0), cs in sorted(by_tile.items()):
        name = tile_name(lat0, lon0)
        f = os.path.join(wc_dir, name + '.tif')
        if not os.path.exists(f):
            subprocess.run(['curl', '-sSfL', '--retry', '5', '-o', f, URL.format(name)], check=True)
        a = tifffile.imread(f)  # 36000×36000, מצפון (lat0+3) לדרום, ממערב (lon0) למזרח
        for i, j in cs:
            c0 = round((i * CELL - lon0) * 12000)
            r0 = round((lat0 + 3 - (j + 1) * CELL) * 12000)
            blk = a[r0:r0 + 1200, c0:c0 + 1200] == 10
            n = blk.reshape(R // 10, 2, R // 10, 2).sum(axis=(1, 3))
            bits = np.packbits((n >= 2).astype(np.uint8), axis=None)
            body = struct.pack('<5i', 0x31444853, i, j, R // 10, R // 10) + bits.tobytes()
            with open(os.path.join(out_dir, f'{i}_{j}.s.bin'), 'wb') as fo:
                fo.write(gzip.compress(body, 9))
        del a
    total = sum(os.path.getsize(os.path.join(out_dir, f'{i}_{j}.s.bin')) for i, j in cells if os.path.exists(os.path.join(out_dir, f'{i}_{j}.s.bin')))
    print('shade files', len(cells), 'MB', round(total / 1e6, 2))


if __name__ == '__main__':
    main()
