#!/usr/bin/env python3
"""בונה את מפת העולם הכללית שמגיעה עם האפליקציה (v407, "תבטל את ההגבלה על ישראל") – להתמצאות מחוץ לישראל, עד
שמורידים משבצות:  world/sea-<V>.json – ים ואגמים (משטחים, k:'w') וגבולות מדינות (קווים, k:'b');
                  world/cities-<V>.json – ערים: [שם (בעברית כשיש), lon, lat, אוכלוסייה, זום כניסה].
וגם land.json → near: המשבצות שסביב ישראל (ירדן, לבנון, סיני – בתוך המלבן של land.json) שיש בהן יבשה – אפשר להוריד.
הקבצים קבועים, עם גרסה בשם (V) – נשמרים בטלפון פעם אחת (sw.js: WORLD); שינוי בתוכן – מעלים את V כאן, ב-sw.js וב-app.js.
המקור: Natural Earth (נחלת הכלל; github.com/nvkelso/natural-earth-vector, תיקיית geojson):
  ne_10m_ocean, ne_50m_lakes, ne_50m_admin_0_boundary_lines_land, ne_10m_populated_places

בישראל המפה הכללית היא israel.json (מדויקת, מ-OSM) – לכן מהעולם יורדים: הים במקום שבו israel.json אומר "יבשה"
(אחרת קו החוף הגס של Natural Earth היה מכסה רצועת חוף), האגמים והגבולות של ישראל, והיישובים של ישראל ויו"ש.

שימוש: python3 tools/world_build.py <תיקייה עם קובצי Natural Earth>   (דורש shapely; מהשורש של הרפו)
"""
import json
import sys

from shapely.geometry import shape, box, Point, Polygon
from shapely.prepared import prep
from shapely.ops import unary_union

ISRAEL_SEA = [box(33.0, 31.038, 35.83, 36.0), box(34.639, 28.9, 35.001, 29.554)]  # איפה שהים של israel.json קובע
ISRAEL_BOX = box(34.2, 29.4, 35.95, 33.4)  # אגמים וגבולות – מ-israel.json
ND = 3  # ספרות אחרי הנקודה (~100 מ')
V = 1
SEA_V = 2  # v410: הים מחולק לחלקים של 10° (split) – משטח אחד ענק עם היבשות כחורים הצטייר שבור בזום רחוק
SPLIT = 10
LAP = 0.02
TOL = 0.008  # פישוט קו החוף (~800 מ')
MIN_ISLAND = 1e-4  # מעלות רבועות (~1 קמ"ר) – אי קטן מזה לא מצויר
CELL = 0.1


def rnd(coords):
    out = []
    for x, y in coords:
        p = [round(x, ND), round(y, ND)]
        if not out or out[-1] != p:
            out.append(p)
    return out


def polys(g):
    if g.is_empty:
        return []
    if g.geom_type == 'Polygon':
        return [g]
    return [p for p in getattr(g, 'geoms', []) if p.geom_type == 'Polygon']


def split(g, step=SPLIT):
    """הים בחלקים קטנים (מלבנים של step מעלות): כל חלק פשוט, עם מעט חורים – מצטייר נכון בכל זום."""
    out = []
    pg = prep(g)
    for x in range(-180, 180, step):
        for y in range(-90, 90, step):
            b = box(x - LAP, y - LAP, x + step + LAP, y + step + LAP)  # חפיפה קטנה – בלי פס דק בתפר (הים אטום)
            if not pg.intersects(b):
                continue
            part = b if pg.contains(b) else g.intersection(b)
            if not part.is_empty and part.area > 1e-6:
                out.append(part)
    return out


def poly_feature(g, props):
    rings = [[rnd(p.exterior.coords)] + [r for r in (rnd(i.coords) for i in p.interiors) if len(r) > 3] for p in polys(g)]
    rings = [r for r in rings if len(r[0]) > 3]
    if not rings:
        return None
    return {'type': 'Feature', 'properties': props, 'geometry': {'type': 'MultiPolygon', 'coordinates': rings}}


def main(src):
    load = lambda n: json.load(open(f'{src}/{n}.geojson', encoding='utf-8'))['features']
    isr = json.load(open('israel.json', encoding='utf-8'))['features']
    feats = []

    # ים: Natural Earth (מפושט, בלי איים זעירים), פחות מה ש-israel.json מצייר כיבשה בתוך התחום שלו
    isr_w = unary_union([shape(f['geometry']).buffer(0) for f in isr if f['properties'].get('k') == 'w' and not f['properties'].get('pd')])
    isr_land = unary_union(ISRAEL_SEA).difference(isr_w)
    raw = unary_union([shape(f['geometry']).buffer(0) for f in load('ne_10m_ocean')])
    simple = [Polygon(g.exterior, [i for i in g.interiors if Polygon(i).area > MIN_ISLAND]).simplify(TOL, preserve_topology=True) for g in polys(raw)]
    ocean = unary_union(simple).buffer(0).difference(isr_land)
    feats += [poly_feature(part, {'k': 'w'}) for part in split(ocean)]

    for f in load('ne_50m_lakes'):
        g = shape(f['geometry']).buffer(0)
        if g.centroid.within(ISRAEL_BOX) or g.area < 0.01:
            continue
        feats.append(poly_feature(g, {'k': 'w'}))

    # גבולות: בלי אלה של ישראל (קו המתאר ה"מעשי" – ב-israel.json)
    for f in load('ne_50m_admin_0_boundary_lines_land'):
        g = shape(f['geometry'])
        if g.length and g.intersection(ISRAEL_BOX).length / g.length >= 0.6:  # רובו בתוך התחום של ישראל
            continue
        for line in getattr(g, 'geoms', [g]):
            c = rnd(line.coords)
            if len(c) > 1:
                feats.append({'type': 'Feature', 'properties': {'k': 'b'}, 'geometry': {'type': 'LineString', 'coordinates': c}})
    feats = [f for f in feats if f]

    # ערים: השם בעברית כשיש; הזום שבו השם נכנס – MIN_ZOOM של Natural Earth
    cities = []
    names_en = []
    for f in load('ne_10m_populated_places'):
        p = f['properties']
        if p.get('ADM0_A3') in ('ISR', 'PSX', 'PSE') or p.get('ISO_A2') in ('IL', 'PS'):
            continue
        name = (p.get('NAME_HE') or p.get('NAME') or '').strip()
        if not name:
            continue
        names_en.append((p.get('NAME_EN') or p.get('NAME') or name).strip())  # לממשק באנגלית (v413) – באותו סדר
        x, y = f['geometry']['coordinates'][:2]
        cities.append([name, round(x, ND), round(y, ND), int(p.get('POP_MAX') or 0), round(float(p.get('MIN_ZOOM') or 8), 1)])
    if len(cities) < 5000 or len(feats) < 300:
        sys.exit(f'חסרים נתונים ({len(cities)} ערים, {len(feats)} ישויות) – לא נשמר')

    dump = lambda path, obj: json.dump(obj, open(path, 'w', encoding='utf-8'), ensure_ascii=False, separators=(',', ':'))
    dump(f'world/sea-{SEA_V}.json', {'type': 'FeatureCollection', 'src': 'Natural Earth (public domain)', 'features': feats})
    dump(f'world/cities-{V}.json', {'src': 'Natural Earth (public domain)', 'p': cities})
    dump(f'world/cities-en-{V}.json', {'src': 'Natural Earth (public domain)', 'n': names_en})

    # המשבצות שסביב ישראל שיש בהן יבשה (25 נקודות דגימה, אחת מחוץ לים) – near ב-land.json
    land = json.load(open('land.json', encoding='utf-8'))
    have = {tuple(c) for c in land['cells']}
    sea = prep(ocean)
    w, s, e, n = ISRAEL_BOX.bounds
    near = []
    for i in range(round(w / CELL), round(e / CELL)):
        for j in range(round(s / CELL), round(n / CELL)):
            if (i, j) in have:
                continue
            if any(not sea.contains(Point((i + (a + 0.5) / 5) * CELL, (j + (b + 0.5) / 5) * CELL)) for a in range(5) for b in range(5)):
                near.append([i, j])
    land['near'] = near
    dump('land.json', land)
    print(f'world/sea-{V}.json: {len(feats)} ישויות · world/cities-{V}.json: {len(cities)} ערים · land.json: near {len(near)}')


if __name__ == '__main__':
    main(sys.argv[1])
