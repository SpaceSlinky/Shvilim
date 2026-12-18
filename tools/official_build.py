#!/usr/bin/env python3
"""שבילים רשמיים עם דירוג קושי – מחוז לוס אנג'לס ("Countywide Trails", המחלקה לפארקים ונופש של המחוז; מאגד את השבילים
של כל מנהלי השטח במחוז: שירות היערות, פארקי המדינה, עיריות, MRCA, שירות הפארקים הלאומי ועוד).

כותב tools/data/official-la.json – קובץ קטן שנשמר ברפו (הבנייה של המשבצות לא תלויה בשרת של המחוז):
  { src, fetched, agencies: [...], t: [[שם, פארק, מספר מנהל השטח, קושי 1–3, מקור הדירוג, [הפרשי קואורדינטות ב-1e-5°]]] }
  קושי: 1 קל, 2 בינוני, 3 קשה. מקור הדירוג: 1 – מנהל השטח דיווח (RRE_TRAILS_DIFFICULTY); 0 – המחוז חישב משיפוע ממוצע
  בלבד (CALC_DIFFICULTY: עד 5% קל, 5–10% בינוני, מעל 10% קשה).
מה נכנס: קטע שאינו "מוצע"/"בוטל", שמותר בו להולכי רגל, לא סלול, בלי רכב ולא שביל אופניים עירוני.
tools/tiles_build.js (--official) מצמיד את הדירוג לדרכים של OSM שעוברות על הקו.
שימוש: python3 tools/official_build.py [קובץ יעד]
"""
import json, math, os, re, sys, time, urllib.parse, urllib.request

URL = 'https://services.arcgis.com/RmCCgQtiZLDCtblq/ArcGIS/rest/services/PNA_Plus_Map_Layers/FeatureServer/22/query'
FIELDS = 'OBJECTID,RRE_TRAIL_NAME,RRE_TRAIL_PARK_NAME,MANAGING_AGNCY,RRE_TRAIL_STATUS,RRE_TRAIL_USERS,MOTOR_VEH,RRE_TRAIL_PAVED,RRE_TRAILS_DIFFICULTY,CALC_DIFFICULTY,BIKEWAY'
DIFF = {'EASY': 1, 'MODERATE': 2, 'DIFFICULT': 3}
TOL = 4  # מטרים – פישוט הקו
SHORT = {'Los Angeles - Department of Parks and Recreation, County of': 'LA County Parks',
         'Los Angeles - Department of Beaches and Harbors, County of': 'LA County Beaches and Harbors',
         'Los Angeles - Flood Control District, County of': 'LA County Flood Control District',
         'California Department of Parks and Recreation': 'California State Parks',
         'United States National Park Service': 'National Park Service', 'United States Forest Service': 'US Forest Service',
         'Mountains Recreation and Conservation Authority': 'MRCA',
         'Puente Hills Habitat Preservation Authority (Habitat Authority)': 'Puente Hills Habitat Authority'}


def fetch():
    out, off = [], 0
    while True:
        q = urllib.parse.urlencode({'where': '1=1', 'outFields': FIELDS, 'outSR': 4326, 'geometryPrecision': 5,
                                    'resultOffset': off, 'resultRecordCount': 1000, 'orderByFields': 'OBJECTID', 'f': 'geojson'})
        with urllib.request.urlopen(URL + '?' + q, timeout=180) as r:
            fs = json.load(r)['features']
        out += fs
        if len(fs) < 1000:
            return out
        off += 1000


def simplify(pts):  # Douglas–Peucker במטרים
    if len(pts) < 3:
        return pts
    kx = 111320 * math.cos(math.radians(pts[0][1]))
    keep = [False] * len(pts)
    keep[0] = keep[-1] = True
    st = [(0, len(pts) - 1)]
    while st:
        a, b = st.pop()
        ax, ay = pts[a][0] * kx, pts[a][1] * 110540
        bx, by = pts[b][0] * kx - ax, pts[b][1] * 110540 - ay
        L = bx * bx + by * by or 1
        best, bi = 0, -1
        for i in range(a + 1, b):
            px, py = pts[i][0] * kx - ax, pts[i][1] * 110540 - ay
            t = max(0, min(1, (px * bx + py * by) / L))
            d = math.hypot(px - t * bx, py - t * by)
            if d > best:
                best, bi = d, i
        if best > TOL:
            keep[bi] = True
            st += [(a, bi), (bi, b)]
    return [p for p, k in zip(pts, keep) if k]


def main():
    dst = sys.argv[1] if len(sys.argv) > 1 else os.path.join(os.path.dirname(os.path.abspath(__file__)), 'data', 'official-la.json')
    fs = fetch()
    agencies, rows, skipped = [], [], 0
    for f in fs:
        p, g = f['properties'], f['geometry']
        users = p['RRE_TRAIL_USERS'] or ''
        if (not g or p['RRE_TRAIL_STATUS'] in ('PROPOSED', 'DECOMMISSIONED') or 'PEDESTRIAN' not in users
                or p['RRE_TRAIL_PAVED'] == 'Yes' or (p['MOTOR_VEH'] or '').strip() or p['BIKEWAY']):
            skipped += 1
            continue
        rep = DIFF.get((p['RRE_TRAILS_DIFFICULTY'] or '').strip().upper())
        d = rep or DIFF.get((p['CALC_DIFFICULTY'] or '').strip().upper())
        if not d:
            skipped += 1
            continue
        ag = (p['MANAGING_AGNCY'] or '').strip()
        if ag.upper() in ('', 'UNKNOWN'):
            ag = ''
        ag = SHORT.get(ag) or re.sub(r'^(.+), (City|Port|County) of$', r'\2 of \1', ag)
        if ag not in agencies:
            agencies.append(ag)
        for line in ([g['coordinates']] if g['type'] == 'LineString' else g['coordinates']):
            pts = simplify(line)
            if len(pts) < 2:
                continue
            flat, px, py = [], 0, 0
            for x, y in pts:
                ix, iy = round(x * 1e5), round(y * 1e5)
                flat += [ix - px, iy - py]
                px, py = ix, iy
            rows.append([(p['RRE_TRAIL_NAME'] or '').strip(), (p['RRE_TRAIL_PARK_NAME'] or '').strip(), agencies.index(ag), d, 1 if rep else 0, flat])
    out = {'src': 'Countywide Trails – Los Angeles County Department of Parks and Recreation', 'fetched': time.strftime('%Y-%m-%d'),
           'agencies': agencies, 't': rows}
    with open(dst, 'w', encoding='utf-8') as fo:
        json.dump(out, fo, ensure_ascii=False, separators=(',', ':'))
    print('segments', len(fs), 'kept lines', len(rows), 'skipped', skipped, 'agencies', len(agencies), 'KB', os.path.getsize(dst) // 1024)
    print('reported', sum(r[4] for r in rows), 'unnamed', sum(1 for r in rows if not r[0]), 'by diff', [sum(1 for r in rows if r[3] == k) for k in (1, 2, 3)])


if __name__ == '__main__':
    main()
