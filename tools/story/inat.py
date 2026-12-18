#!/usr/bin/env python3
"""מינים מ-iNaturalist למסלול (רק תצפיות מאומתות – research grade).
  inat.py counts <lat> <lng> [radius_km=2] [Plantae|Animalia|...]   -> המינים הנפוצים סביב המסלול
  inat.py species <out.json> <lat> <lng> "<Scientific name>" ...    -> לכל מין: שם עברי, ויקיפדיה, היסטוגרמה חודשית (15 ק"מ), תמונות ברישיון CC
"""
import json, sys, time, urllib.parse, subprocess

def get(u):
    for k in range(5):
        p = subprocess.run(['curl', '-s', '-m', '40', u], capture_output=True)
        try: return json.loads(p.stdout)
        except Exception: time.sleep(3)
    raise SystemExit('fail ' + u)

API = 'https://api.inaturalist.org/v1/'
CC = {'cc-by', 'cc-by-nc', 'cc-by-sa', 'cc-by-nc-sa', 'cc0', 'cc-by-nd', 'cc-by-nc-nd'}
a = sys.argv[1:]
if a and a[0] == 'counts':
    lat, lng = a[1], a[2]; r = a[3] if len(a) > 3 else '2'
    q = f'{API}observations/species_counts?lat={lat}&lng={lng}&radius={r}&quality_grade=research&locale=he&per_page=200'
    if len(a) > 5: q = q.replace('locale=he', 'locale=' + a[5])
    if len(a) > 4: q += '&iconic_taxa=' + a[4]
    for x in get(q)['results']:
        t = x['taxon']; print(x['count'], t['name'], t.get('preferred_common_name') or '', t.get('iconic_taxon_name') or '', sep='\t')
elif a and a[0] == 'species':
    out, lat, lng, names = a[1], a[2], a[3], a[4:]; res = {}
    for nm in names:
        t = get(API + 'taxa?locale=he&per_page=5&q=' + urllib.parse.quote(nm))['results']
        t = ([x for x in t if x['name'] == nm] or t)[0]
        h = get(f'{API}observations/histogram?taxon_id={t["id"]}&lat={lat}&lng={lng}&radius=15&interval=month_of_year&quality_grade=research')['results']['month_of_year']
        full = get(f'{API}taxa/{t["id"]}?locale=he')['results'][0]
        ph = [{'url': x['photo']['url'].replace('/square.', '/small.'), 'lic': x['photo'].get('license_code'), 'by': x['photo'].get('attribution')}
              for x in full.get('taxon_photos', [])[:8] if (x['photo'].get('license_code') or '') in CC]
        en = get(f'{API}taxa/{t["id"]}?locale=en')['results'][0]  # לסיפורים בשתי שפות (לוס אנג'לס)
        res[nm] = {'id': t['id'], 'he': full.get('preferred_common_name'), 'en': en.get('preferred_common_name'), 'wiki': full.get('wikipedia_url'),
                   'wiki_en': en.get('wikipedia_url'), 'hist': h, 'photos': ph}
        print(nm, res[nm]['he'], [h[str(m)] for m in range(1, 13)], len(ph), 'CC photos', file=sys.stderr); time.sleep(1)
    json.dump(res, open(out, 'w'), ensure_ascii=False, indent=1)
else:
    print(__doc__)
