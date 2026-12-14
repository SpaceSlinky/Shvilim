#!/usr/bin/env python3
"""places.json – רשימת מקומות לחיפוש בכל הארץ, בלי רשת (v396, "חיפשתי את 'מצדה' ולא מצאתי").

המפה הכללית (israel.json) יודעת רק על ערים, עיירות וכפרים, והמפות שהורדו – רק על נקודות (node) ב-OSM. מקומות
מוכרים רבים ממופים כשטח (מצדה, גנים לאומיים, שמורות, יערות) או כקו (נחלים), ולכן החיפוש לא מצא אותם.
כאן: כל מה שיש לו שם – נקודות, שטחים (way סגור / relation) ונחלים – מקובץ Geofabrik, עם מרכז ומלבן.

שימוש: python3 tools/places_build.py il.osm.pbf places.json   (גם קובץ .osm של בדיקה)
פורמט: {"built", "kinds": [...], "p": [[שם, סוג, x, y, w, h], ...]} – x/y מרכז ו-w/h רוחב/גובה ביחידות של 1e-4°
(w/h רק לשטח/קו גדול מ-0.003°).
"""
import json
import math
import sys
import time

# הסדר = עדיפות: כשאותו שם מופיע כמה פעמים באותו מקום (מצדה – גן לאומי, אתר עתיקות ואטרקציה) – נשאר הראשון
KINDS = ['national_park', 'nature_reserve', 'settlement', 'neighbourhood', 'archaeological_site', 'ruins', 'historic',
         'museum', 'attraction', 'crater', 'peak', 'ridge', 'valley', 'cliff', 'waterfall', 'spring', 'cave_entrance',
         'lake', 'beach', 'island', 'forest', 'park', 'viewpoint', 'water', 'picnic_site', 'camp_site', 'rock', 'locality']
PRI = {k: i for i, k in enumerate(KINDS)}
HISTORIC = {'castle', 'fort', 'city_gate', 'aqueduct', 'tomb', 'monastery', 'citywalls', 'bridge', 'mine', 'church',
            'mosque', 'synagogue', 'building', 'manor', 'tower', 'battlefield', 'railway_station'}
HISTORIC_WD = {'memorial', 'monument'}  # רק עם wikidata – אחרת אלפי שלטי זיכרון
OVERVIEW = {'city', 'town', 'village'}  # כבר ב-israel.json


def kind_of(t, line=False):
    g = t.get
    if line:
        return 'water' if g('waterway') in ('stream', 'river', 'wadi', 'canal') else None
    name = g('name:he') or g('name') or ''
    if g('boundary') == 'national_park' or (g('boundary') == 'protected_area' and 'גן לאומי' in name):
        return 'national_park'
    if g('leisure') == 'nature_reserve' or g('boundary') == 'protected_area':
        return 'nature_reserve'
    p = g('place')
    if p in OVERVIEW:
        return None
    if p in ('hamlet', 'isolated_dwelling', 'farm'):
        return 'settlement'
    if p in ('suburb', 'neighbourhood', 'quarter'):
        return 'neighbourhood'
    if p in ('island', 'islet'):
        return 'island'
    if p == 'locality':
        return 'locality'
    h = g('historic')
    if h in ('archaeological_site', 'tell'):
        return 'archaeological_site'
    if h == 'ruins':
        return 'ruins'
    if h in HISTORIC or (h in HISTORIC_WD and g('wikidata')):
        return 'historic'
    tu = g('tourism')
    if tu == 'museum':
        return 'museum'
    if tu in ('attraction', 'zoo', 'theme_park', 'aquarium'):
        return 'attraction'
    n = g('natural')
    if n in ('peak', 'hill', 'volcano'):
        return 'peak'
    if n == 'spring':
        return 'spring'
    if n in ('cave_entrance', 'cave'):
        return 'cave_entrance'
    if n == 'crater' or g('geological') == 'crater':
        return 'crater'
    if n in ('ridge', 'arete', 'saddle'):
        return 'ridge'
    if n in ('valley', 'gorge', 'canyon'):
        return 'valley'
    if n == 'cliff':
        return 'cliff'
    if g('waterway') == 'waterfall' or n == 'waterfall':
        return 'waterfall'
    if n == 'water' or g('water') in ('lake', 'reservoir') or g('landuse') == 'reservoir':
        return 'lake'
    if n == 'beach' or g('leisure') == 'beach_resort':
        return 'beach'
    if n in ('rock', 'stone', 'arch', 'bare_rock'):
        return 'rock'
    if g('landuse') == 'forest' or n == 'wood':
        return 'forest'
    if g('leisure') == 'park' and g('wikidata'):
        return 'park'
    if tu == 'viewpoint':
        return 'viewpoint'
    if tu == 'picnic_site':
        return 'picnic_site'
    if tu == 'camp_site':
        return 'camp_site'
    return None


def name_of(t):
    n = (t.get('name:he') or t.get('name') or '').strip()
    return n if len(n) > 1 else None


# ישראל + יו"ש, עם שוליים (הקובץ של Geofabrik כולל גם רצועה מעבר לגבול)
BOX = (34.2, 29.45, 35.95, 33.35)


def inbox(x, y):
    return BOX[0] <= x <= BOX[2] and BOX[1] <= y <= BOX[3]


def collect(path):
    import osmium

    items = []  # (name, kind, minx, miny, maxx, maxy)

    def add(t, kind, xs, ys):
        n = name_of(t)
        if not n or not kind or not xs:
            return
        b = (min(xs), min(ys), max(xs), max(ys))
        if inbox((b[0] + b[2]) / 2, (b[1] + b[3]) / 2):
            items.append((n, kind, *b))

    class H(osmium.SimpleHandler):
        def node(self, n):
            if not n.tags:
                return
            k = kind_of(n.tags)
            if k:
                add(n.tags, k, [n.location.lon], [n.location.lat])

        def way(self, w):
            # קווים בלבד (נחלים); שטחים – ב-area
            k = kind_of(w.tags, line=True)
            if not k:
                return
            try:
                xs = [nd.lon for nd in w.nodes]
                ys = [nd.lat for nd in w.nodes]
            except osmium.InvalidLocationError:
                return
            add(w.tags, k, xs, ys)

        def area(self, a):
            k = kind_of(a.tags)
            if not k:
                return
            xs, ys = [], []
            try:
                for ring in a.outer_rings():
                    for nd in ring:
                        xs.append(nd.lon)
                        ys.append(nd.lat)
            except osmium.InvalidLocationError:
                return
            add(a.tags, k, xs, ys)

    H().apply_file(path, locations=True)
    return items


def gap_m(a, b):
    """המרחק בין שני מלבנים במטרים (0 כשנוגעים/חופפים)"""
    dx = max(0, max(a[0], b[0]) - min(a[2], b[2])) * 111320 * math.cos(math.radians((a[1] + b[3]) / 2))
    dy = max(0, max(a[1], b[1]) - min(a[3], b[3])) * 110540
    return math.hypot(dx, dy)


def merge(items):
    """אותו שם קרוב – רשומה אחת: נחל שמפוצל לעשרות קטעים, שטח ונקודה של אותו מקום, גן לאומי ואתר העתיקות שבו"""
    by_name = {}
    for it in items:
        by_name.setdefault(it[0], []).append(it)
    out = []
    for n, group in by_name.items():
        group.sort(key=lambda it: PRI[it[1]])
        clusters = []  # [kind, bbox]
        for _, k, *b in group:
            hit = None
            for c in clusters:
                near = 3000 if 'water' in (k, c[0]) else 1500
                if gap_m(c[1], b) <= near:
                    hit = c
                    break
            if hit:
                hb = hit[1]
                hit[1] = [min(hb[0], b[0]), min(hb[1], b[1]), max(hb[2], b[2]), max(hb[3], b[3])]
            else:
                clusters.append([k, list(b)])
        for k, b in clusters:
            out.append((n, k, b))
    return out


def main(src, dst):
    items = collect(src)
    print(len(items), 'items', file=sys.stderr)
    rows = []
    for n, k, b in merge(items):
        x, y = round((b[0] + b[2]) / 2 * 1e4), round((b[1] + b[3]) / 2 * 1e4)
        w, h = round((b[2] - b[0]) * 1e4), round((b[3] - b[1]) * 1e4)
        rows.append([n, KINDS.index(k), x, y] + ([w, h] if max(w, h) > 30 else []))
    rows.sort(key=lambda r: (r[1], r[0], r[2], r[3]))
    from collections import Counter
    print(len(rows), 'places', dict(Counter(KINDS[r[1]] for r in rows)), file=sys.stderr)
    if len(rows) < (5000 if src.endswith('.pbf') else 1):
        sys.exit('חסרים נתונים – לא שומר')
    try:
        with open(dst, encoding='utf-8') as f:
            old = json.load(f)
            if old.get('p') == rows and old.get('kinds') == KINDS:
                print('no change', file=sys.stderr)
                return
    except (OSError, ValueError):
        pass
    with open(dst, 'w', encoding='utf-8') as f:
        json.dump({'built': time.strftime('%Y-%m-%d'), 'kinds': KINDS, 'p': rows}, f, ensure_ascii=False, separators=(',', ':'))


if __name__ == '__main__':
    main(sys.argv[1], sys.argv[2] if len(sys.argv) > 2 else 'places.json')
