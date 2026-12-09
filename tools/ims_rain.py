#!/usr/bin/env python3
"""גשם שנמדד בתחנות של השירות המטאורולוגי (IMS, ממשק envista) – לכל תחנה פעילה עם מד גשם: כמה ירד ב-3 הימים
ובשבוע האחרונים. רץ ב-GitHub Actions (rain.yml) כל 3 שעות; הטוקן – רק מהסוד IMS_TOKEN, אף פעם לא בקוד/בלוג.

פלט (JSON קטן, האפליקציה קוראת אותו): { t: מתי נבנה (ms), st: [ { i, n, x, y, p3, p7, e, c } ] }
  i מספר התחנה, n שם, x/y מיקום, p3/p7 – מ"מ ב-72/168 השעות שלפני e, e – המדידה התקינה האחרונה (ms),
  c – כמה מהמדידות של השבוע תקינות (0–1; תחנה עם חורים – האפליקציה לא סומכת עליה).
כישלון – יוצא בשגיאה ולא כותב (הקובץ הקודם נשאר).
שימוש: IMS_TOKEN=… python3 tools/ims_rain.py out.json
"""
import json, os, sys, time, urllib.request, urllib.error
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

BASE = 'https://api.ims.gov.il/v1/envista'
TZ = ZoneInfo('Asia/Jerusalem')
TOKEN = os.environ.get('IMS_TOKEN', '').strip()


def get(path, tries=3):
    req = urllib.request.Request(BASE + path, headers={'Authorization': 'ApiToken ' + TOKEN, 'Accept': 'application/json',
                                                       'User-Agent': 'shvilim-rain'})
    for k in range(tries):
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                body = r.read()
                try:
                    return json.loads(body) if body.strip() else None
                except ValueError:
                    return None  # תחנה בלי נתונים בטווח – לא מנסים שוב
        except urllib.error.HTTPError as e:
            if e.code in (204, 404):
                return None
            if e.code in (401, 403):
                raise SystemExit(f'IMS: אין הרשאה ({e.code}) – הטוקן?')
            err = e
        except Exception as e:  # רשת, JSON
            err = e
        time.sleep(5 * (k + 1))
    raise RuntimeError(f'{path}: {err}')


def rain_channel(st):
    for m in st.get('monitors') or []:
        if str(m.get('name', '')).strip().lower() == 'rain' and m.get('active', True):
            return m.get('channelId')
    return None


def main(out):
    if not TOKEN:
        raise SystemExit('אין IMS_TOKEN')
    stations = get('/stations') or []
    print(f'תחנות: {len(stations)}', '| שדות:', sorted(stations[0].keys()) if stations else '-')
    now = datetime.now(TZ)
    frm, to = (now - timedelta(days=8)).strftime('%Y/%m/%d'), (now + timedelta(days=1)).strftime('%Y/%m/%d')
    res, shown = [], False
    for st in stations:
        loc, ch = st.get('location') or {}, rain_channel(st)
        lat, lon = loc.get('latitude'), loc.get('longitude')
        if not st.get('active', True) or ch is None or lat is None or lon is None:
            continue
        try:
            d = get(f"/stations/{st['stationId']}/data/{ch}?from={frm}&to={to}")
        except Exception as e:
            print('דילוג', st.get('stationId'), e)
            continue
        rows = (d or {}).get('data') or []
        if rows and not shown:
            print('דוגמה:', json.dumps(rows[-1], ensure_ascii=False)[:300]); shown = True
        pts = []
        for r in rows:
            try:
                t = datetime.fromisoformat(r['datetime'])
                if t.tzinfo is None:
                    t = t.replace(tzinfo=TZ)
            except Exception:
                continue
            for c in r.get('channels') or []:
                if str(c.get('name', '')).lower() == 'rain' and c.get('valid', True) and c.get('status', 1) == 1 and c.get('value') is not None:
                    v = float(c['value'])
                    if 0 <= v < 200:  # 10 דקות; מעבר לזה – תקלה
                        pts.append((t, v))
        if not pts:
            continue
        e = max(t for t, _ in pts)
        p3 = sum(v for t, v in pts if e - timedelta(hours=72) < t <= e)
        p7 = sum(v for t, v in pts if e - timedelta(hours=168) < t <= e)
        n7 = len({t for t, _ in pts if e - timedelta(hours=168) < t <= e})
        res.append({'i': st['stationId'], 'n': st.get('name', ''), 'x': round(float(lon), 4), 'y': round(float(lat), 4),
                    'p3': round(p3, 1), 'p7': round(p7, 1), 'e': int(e.timestamp() * 1000), 'c': round(min(1, n7 / (168 * 6)), 2)})
        time.sleep(0.2)
    fresh = [s for s in res if now.timestamp() * 1000 - s['e'] < 6 * 3600e3]
    print(f'תחנות גשם: {len(res)}, עדכניות (6 שעות): {len(fresh)}')
    if len(fresh) < 5:
        raise SystemExit('מעט מדי תחנות עדכניות – לא כותבים')
    res.sort(key=lambda s: s['i'])
    with open(out, 'w') as f:
        json.dump({'t': int(time.time() * 1000), 'st': res}, f, ensure_ascii=False, separators=(',', ':'))
    print('נכתב', out, os.path.getsize(out), 'בתים')


if __name__ == '__main__':
    main(sys.argv[1] if len(sys.argv) > 1 else 'rain.json')
