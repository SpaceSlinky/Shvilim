// בונה מסלול סיפור: stories_src/<key>.json → stories/<key>.json. הדרך – ה-Router האמיתי על השבילים, דרך נקודות השלד.
// בדיקות: עקיפות, צמוד לכביש ראשי, סינגלים לאופניים, מטרים ברחובות, מרחק כל נקודת סיפור מהקו.
// שימוש (מתוך שורש הרפו): node tools/story/story_make.js stories_src/<key>.json stories/<key>.json [--tiles <dir>]
//   <dir> – תיקייה עם tiles/<i>_<j>.json (מ-tiles.tgz שב-release "tiles"; tools/story/get_tiles.sh). ברירת מחדל: $TILES או ../tiles-cache
// בלי points במקור – קובץ עם הקו בלבד (לבדיקה בעיניים באפליקציה לפני שכותבים סיפור).
const fs = require('fs'), path = require('path');
const R = path.resolve(__dirname, '../..') + '/';
global.self = global;
require(R + 'geo.js'); require(R + 'osm.js'); const Router = require(R + 'router.js');
const args = process.argv.slice(2), ti = args.indexOf('--tiles');
const TILES = ti >= 0 ? args.splice(ti, 2)[1] : process.env.TILES || path.resolve(R, '../tiles-cache');
const [srcPath, out] = args;
const src = JSON.parse(fs.readFileSync(srcPath));
const id = src.id;
if (!id) { console.error('src.id missing (number, e.g. 1000020)'); process.exit(1); }
const feats = [];
// המשבצות סביב השלד (משבצת אחת לכל צד)
const xs = src.skeleton.map((s) => s.coord[0]), ys = src.skeleton.map((s) => s.coord[1]);
const I0 = Math.floor(Math.min(...xs) * 10) - 1, I1 = Math.floor(Math.max(...xs) * 10) + 1, J0 = Math.floor(Math.min(...ys) * 10) - 1, J1 = Math.floor(Math.max(...ys) * 10) + 1;
const TD = path.join(TILES, 'tiles');
// גם משבצות מחוץ לישראל: מספר שלילי, ורק הקובץ הדחוס <i>_<j>.d.json (v413)
const seen = new Set();
for (const f of fs.readdirSync(TD).sort()) {
  const m = /^(-?\d+)_(-?\d+)(\.d)?\.json$/.exec(f);
  if (!m || +m[1] < I0 || +m[1] > I1 || +m[2] < J0 || +m[2] > J1 || seen.has(m[1] + '_' + m[2])) continue;
  seen.add(m[1] + '_' + m[2]);
  let fc = JSON.parse(fs.readFileSync(path.join(TD, f)));
  if (m[3]) fc = OSM.decodeCompact(fc);
  for (const x of fc.features) { if (x.properties.k === 'trail') x.properties.c = OSM.canonColor(x.properties.c); feats.push(x); }
}
const g = Router.buildGraph({ features: feats });
const P = src.skeleton.map((s) => s.coord);
const snaps = P.map((p, i) => { const s = Router.snap(g, p, 200, false); if (!s) { console.error('no snap', i, src.skeleton[i].label); process.exit(1); } return s; });
const segs = []; let total = 0;
for (let i = 0; i < P.length - 1; i++) {
  // "straight": true בנקודת שלד – קו ישר עד הנקודה הבאה (רווח קצר בנתוני OSM בין שני שבילים; v413)
  if (src.skeleton[i].straight) { const L = Geo.haversine(P[i], P[i + 1]); total += L; console.error(`leg ${i} straight: ${Math.round(L)} m`); segs.push({ coords: [P[i], P[i + 1]], c: null, h: 'path' }); continue; }
  const r = Router.route(g, snaps[i], snaps[i + 1], false);
  if (!r) { console.error('no route', i, src.skeleton[i].label, '→', src.skeleton[i + 1].label); process.exit(1); }
  total += r.len;
  const crow = Geo.haversine(P[i], P[i + 1]);
  console.error(`leg ${i} ${src.skeleton[i].label} → ${src.skeleton[i + 1].label}: ${Math.round(r.len)} m (straight ${Math.round(crow)})${r.len > crow * 2.2 && r.len > 400 ? '  ⚠ detour' : ''}`);
  segs.push(...r.segs.map((s) => ({ coords: s.coords.map(([x, y]) => [+x.toFixed(6), +y.toFixed(6)]), c: s.c ?? null, h: s.h })));
}
// צבע ב-OSM שלא תואם את הסימון בשטח – מתוקן במסלול בלבד (src.recolor = { "#16a03a": "#222222" }; v372, נחל גמזו:
// "דרך היער הראשית" רשומה ב-OSM כירוקה, ובשטח מסומנת בשחור לכל אורכה). את OSM עצמו – רק באישור המשתמש
if (src.recolor) for (const s of segs) {
  if (s.c && src.recolor[s.c]) s.c = src.recolor[s.c];
  if (s.cs) { s.cs = [...new Set(s.cs.map((c) => src.recolor[c] || c))]; if (s.cs.length < 2) delete s.cs; }
}
console.error('total', Math.round(total), 'm');
{ const big = feats.filter((f) => f.properties.k === 'road' && /^(motorway|trunk|primary|secondary)/.test(f.properties.h || '') && f.geometry.type === 'LineString');
  const kx = 94000, ky = 111000; let near = 0, all = 0; console.error('big roads', big.length, JSON.stringify(big.find(f=>f.properties.h==='motorway')?.geometry.coordinates.slice(0,2)), JSON.stringify(segs[0].coords[0]));
  const pts = []; for (const s of segs) for (let k = 1; k < s.coords.length; k++) { const a = s.coords[k - 1], c = s.coords[k], L = Geo.haversine(a, c), n = Math.max(1, Math.round(L / 20)); for (let q = 0; q < n; q++) pts.push([a[0] + (c[0] - a[0]) * q / n, a[1] + (c[1] - a[1]) * q / n, L / n]); }
  for (const p of pts) { all += p[2]; let m = 1e9;
    for (const f of big) { const cs = f.geometry.coordinates; const bb = f._bb || (f._bb = cs.reduce((b, q) => [Math.min(b[0], q[0]), Math.min(b[1], q[1]), Math.max(b[2], q[0]), Math.max(b[3], q[1])], [1e9, 1e9, -1e9, -1e9])); if (p[0] < bb[0] - 0.001 || p[0] > bb[2] + 0.001 || p[1] < bb[1] - 0.001 || p[1] > bb[3] + 0.001) continue;
      for (let i = 1; i < cs.length; i++) { const a = cs[i - 1], c = cs[i]; const ax = (p[0] - a[0]) * kx, ay = (p[1] - a[1]) * ky, cx = (c[0] - a[0]) * kx, cy = (c[1] - a[1]) * ky; const t = Math.max(0, Math.min(1, (ax * cx + ay * cy) / (cx * cx + cy * cy || 1))); m = Math.min(m, Math.hypot(ax - t * cx, ay - t * cy) - (/^(motorway|trunk)/.test(f.properties.h) ? 90 : 0)); } }
    if (m < 80) near += p[2]; }
  console.error(`near a main road (80 m; highway 170 m): ${Math.round(near)} m (${Math.round(100 * near / all)}%)${near / all > 0.1 ? '  ⚠ along a main road' : ''}`); }
{ const bk = feats.filter((f) => f.properties.k === 'bike' && f.geometry.type === 'LineString'); const kx = 94000, ky = 111000; let on = 0, all = 0;
  for (const s of segs) for (let k = 1; k < s.coords.length; k++) { if (/^(track|unclassified|service|residential|tertiary)/.test(s.h || '')) continue; const a = s.coords[k - 1], c = s.coords[k], L = Geo.haversine(a, c), n = Math.max(1, Math.round(L / 10));
    for (let q = 0; q < n; q++) { const p = [a[0] + (c[0] - a[0]) * (q + .5) / n, a[1] + (c[1] - a[1]) * (q + .5) / n]; all += L / n; let m = 1e9;
      for (const f of bk) { const cs = f.geometry.coordinates; const bb = f._bb || (f._bb = cs.reduce((b, q) => [Math.min(b[0], q[0]), Math.min(b[1], q[1]), Math.max(b[2], q[0]), Math.max(b[3], q[1])], [1e9, 1e9, -1e9, -1e9])); if (p[0] < bb[0] - 0.0002 || p[0] > bb[2] + 0.0002 || p[1] < bb[1] - 0.0002 || p[1] > bb[3] + 0.0002) continue;
        for (let i = 1; i < cs.length && m > 4; i++) { const u = cs[i - 1], v = cs[i]; const ax = (p[0] - u[0]) * kx, ay = (p[1] - u[1]) * ky, cx = (v[0] - u[0]) * kx, cy = (v[1] - u[1]) * ky; const t = Math.max(0, Math.min(1, (ax * cx + ay * cy) / (cx * cx + cy * cy || 1))); m = Math.min(m, Math.hypot(ax - t * cx, ay - t * cy)); } }
      if (m < 4) on += L / n; } }
  console.error(`on MTB singles (not on dirt roads): ${Math.round(on)} m (${Math.round(100 * on / all)}%)`); } // מידע בלבד (v374: סינגל בשביל צר משותף למטיילים – בסדר)
{ const by = {}; for (const s of segs) { let L = 0; for (let k = 1; k < s.coords.length; k++) L += Geo.haversine(s.coords[k - 1], s.coords[k]); const key = s.c ? 'marked' : (s.h || '?'); by[key] = (by[key] || 0) + L; }
  const road = ['primary','secondary','tertiary','trunk','residential','unclassified','service','living_street','primary_link','secondary_link','tertiary_link'];
  const rd = Object.entries(by).filter(([k]) => road.includes(k)).reduce((a, [, v]) => a + v, 0);
  console.error('by type', Object.entries(by).map(([k, v]) => k + ':' + Math.round(v)).join(' '), `| on roads/streets ${Math.round(rd)} m (${Math.round(100 * rd / total)}%)${rd / total > 0.15 ? '  ⚠ too much road' : ''}`); }
// סוג הדרך (v374, כמו "לפני היציאה" באפליקציה): בטבע (שביל צר / סינגל בשביל / בלי שביל) · דרך עפר רחבה · כביש
{ const NAT = new Set(['path', 'footway', 'bridleway', 'steps', 'cycleway']), L = [0, 0, 0];
  for (const s of segs) { let d = 0; for (let k = 1; k < s.coords.length; k++) d += Geo.haversine(s.coords[k - 1], s.coords[k]); L[!s.h || NAT.has(s.h) ? 0 : s.h === 'track' ? 1 : 2] += d; }
  const t = L[0] + L[1] + L[2] || 1, P = L.map((x) => Math.round(100 * x / t));
  console.error(`mix: nature ${P[0]}% · wide dirt road ${P[1]}% · road ${P[2]}%${P[0] < 50 ? '  ⚠ mostly dirt road/road – not a nature walk' : ''}`); }
const line = segs.flatMap((s) => s.coords);
const near = (p) => { let b = 1e9; for (let i = 1; i < line.length; i++) { const a = line[i - 1], c = line[i];
  const kx = 94000, ky = 111000, ax = (p[0] - a[0]) * kx, ay = (p[1] - a[1]) * ky, cx = (c[0] - a[0]) * kx, cy = (c[1] - a[1]) * ky;
  const t = Math.max(0, Math.min(1, (ax * cx + ay * cy) / (cx * cx + cy * cy || 1))); b = Math.min(b, Math.hypot(ax - t * cx, ay - t * cy)); } return b; };
for (const p of src.points || []) console.error(`point ${p.name}: ${Math.round(near(p.coord))} m from route`);
// נקודה – כל השדות (חוץ ממה שמתחיל ב-_): name, coord, teaser, story, history, geology, legend, nature, species, practical, src, pics, en
// (`en` – אותם טקסטים באנגלית; גם `en` של המסלול { land, nature } ושל park/species – v415)
const clean = (o) => Object.fromEntries(Object.entries(o).filter(([k, v]) => !k.startsWith('_') && v != null && v !== '' && !(Array.isArray(v) && !v.length && k !== 'pics')));  // pics: [] נשאר – בלי תמונות מהסביבה
const pts = (src.points || []).map(clean);
const base = { id, name: src.name, folder: src.folder || '', opts: { bike: false }, segs };
if (out && !src.points) fs.writeFileSync(out, JSON.stringify({ ...base, v: src.v || 1 }));
else if (out) fs.writeFileSync(out, JSON.stringify({ ...base, story: clean({ v: src.story_v || 1, points: pts, park: src.park, recolor: src.recolor, land: src.land, nature: src.nature, species: src.species, en: src.en }) }));
if (out) console.error('wrote', out, Math.round(fs.statSync(out).size / 1024), 'KB');
