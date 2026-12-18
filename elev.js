/* נתוני גובה (DEM) מאריחי Terrarium הפתוחים של AWS: הורדה מוקדמת לאזור, דגימה ופרופיל גובה למסלול. */
if (typeof Tx === 'undefined') (typeof self !== 'undefined' ? self : globalThis).Tx = (s, ...v) => (typeof s === 'string' ? s : s.reduce((a, q, i) => a + q + (i < v.length ? v[i] : ''), '')); // בלי i18n.js (Worker, כלים)
(function (root) {
  const Z = 13; // ~15 מ' לפיקסל בקו הרוחב של ישראל
  const URL_T = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png';
  const tiles = new Map(); // "x/y" -> Promise<Float32Array|null>

  const n = 1 << Z;
  const worldX = (lon) => ((lon + 180) / 360) * n * 256;
  const worldY = (lat) => {
    const r = (lat * Math.PI) / 180;
    return ((1 - Math.asinh(Math.tan(r)) / Math.PI) / 2) * n * 256;
  };

  // ---------- גובה לפי משבצת (קובץ אחד דחוס לכל משבצת – tiles/<i>_<j>.e.bin, נבנה ב-tools/elev_build.py) ----------
  // נשמר ב-IndexedDB (`elev:i_j`, דחוס כמו שירד) ומפוענח רק כשצריך. אריח z13 מורכב מהמשבצות השמורות;
  // רק מה שלא מכוסה (מחוץ למשבצות שהורדו) – מאריחי Terrarium של AWS כמו פעם
  const CELL = 0.1;
  const idb = (mode, fn) => new Promise((res, rej) => {
    const r = indexedDB.open('hike', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => {
      const t = r.result.transaction('kv', mode), q = fn(t.objectStore('kv'));
      t.oncomplete = () => { r.result.close(); res(q && q.result); };
      t.onerror = () => { r.result.close(); rej(t.error); };
    };
    r.onerror = () => rej(r.error);
  });
  const grids = new Map(); // "i_j" -> Promise<{x0,y0,w,h,v:Float32Array}|null>
  async function decodeCell(buf) {
    const raw = new Uint8Array(await new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
    const hd = new DataView(raw.buffer, 0, 20);
    if (hd.getInt32(0, true) !== 0x31454c45) return null;
    const x0 = hd.getInt32(4, true), y0 = hd.getInt32(8, true), w = hd.getInt32(12, true), h = hd.getInt32(16, true);
    const v = new Float32Array(w * h), q = new Int32Array(w * h);
    let pos = 20;
    for (let i = 0; i < w * h; i++) {
      let z = 0, sh = 0, b;
      do { b = raw[pos++]; z |= (b & 127) << sh; sh += 7; } while (b & 128);
      const r = z & 1 ? -((z + 1) >> 1) : z >> 1;
      const X = i % w, Y = (i - X) / w;
      const p = Y === 0 ? (X === 0 ? 0 : q[i - 1]) : X === 0 ? q[i - w] : q[i - 1] + q[i - w] - q[i - w - 1];
      q[i] = p + r;
      v[i] = q[i] / 10;
    }
    return { x0, y0, w, h, v };
  }
  function cellGrid(k) {
    if (!grids.has(k)) grids.set(k, idb('readonly', (st) => st.get('elev:' + k)).then((buf) => (buf ? decodeCell(buf) : null)).catch(() => null));
    return grids.get(k);
  }
  const cellKey = (i, j) => i + '_' + j;
  // יש קובץ גובה למשבצת? (לפי האינדקס של המשבצות המוכנות: [מתי, גודל, hash, 1 = יש גובה])
  async function hasCellFile(k) {
    const idx = await root.OSM?.tileIndex?.().catch(() => null);
    return !!idx?.[k]?.[3];
  }
  // מוריד ושומר את קובץ הגובה של משבצת (אם עוד לא שמור). מחזיר true כשיש גובה מקומי למשבצת
  async function prefetchCell(k) {
    if (await idb('readonly', (st) => st.count('elev:' + k)).catch(() => 0)) return true;
    if (!(await hasCellFile(k))) return false;
    try {
      const res = await fetch(new URL(`tiles/${k}.e.bin?v=1`, root.location?.href).href);
      if (!res.ok) return false;
      const buf = await res.arrayBuffer();
      await idb('readwrite', (st) => st.put(buf, 'elev:' + k));
      grids.delete(k);
      tiles.clear(); // אריחים שהורכבו קודם בלי המשבצת הזו – יורכבו מחדש
      return true;
    } catch (e) { Elev.lastError = navigator.onLine ? Tx('אין חיבור לשרת') : Tx('אין אינטרנט'); return false; }
  }
  async function dropCell(k) {
    grids.delete(k); tiles.clear(); shades.delete(k);
    await idb('readwrite', (st) => { st.delete('elev:' + k); st.delete('shade:' + k); }).catch(() => {});
  }

  // ---------- צל (עצים) לפי משבצת – tiles/<i>_<j>.s.bin, נבנה ב-tools/shade_build.py מ-ESA WorldCover ----------
  // רשת ביטים 600×600 (1/6000°), שורה אחרי שורה מצפון לדרום; 1 = עצים. נשמר ב-IndexedDB (`shade:i_j`, דחוס)
  const shades = new Map(); // "i_j" -> Promise<{w,h,bits:Uint8Array}|null>
  async function decodeShade(buf) {
    const raw = new Uint8Array(await new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
    const hd = new DataView(raw.buffer, 0, 20);
    if (hd.getInt32(0, true) !== 0x31444853) return null;
    return { w: hd.getInt32(12, true), h: hd.getInt32(16, true), bits: raw.subarray(20) };
  }
  function shadeGrid(k) {
    if (!shades.has(k)) shades.set(k, idb('readonly', (st) => st.get('shade:' + k)).then((buf) => (buf ? decodeShade(buf) : null)).catch(() => null));
    return shades.get(k);
  }
  async function prefetchShade(k) {
    if (await idb('readonly', (st) => st.count('shade:' + k)).catch(() => 0)) return true;
    const idx = await root.OSM?.tileIndex?.().catch(() => null);
    if (!idx?.[k]?.[4]) return false;
    try {
      const res = await fetch(new URL(`tiles/${k}.s.bin?v=1`, root.location?.href).href);
      if (!res.ok) return false;
      const buf = await res.arrayBuffer();
      await idb('readwrite', (st) => st.put(buf, 'shade:' + k));
      shades.delete(k);
      return true;
    } catch (e) { return false; }
  }
  // לכל נקודה: 1 – בצל (לפחות 3 מ-9 התאים סביבה, ~50 מ', עצים: שביל ביער עובר ברווח שבין העצים), 0 – חשוף,
  // 255 – לא ידוע (אין קובץ צל למשבצת). null – כמעט כל המסלול בלי נתונים
  async function shadeOf(pts) {
    if (!pts?.length) return null;
    const keys = [...new Set(pts.map((p) => cellKey(Math.floor(p[0] / CELL), Math.floor(p[1] / CELL))))];
    const gs = new Map();
    await Promise.all(keys.map(async (k) => { const g = await shadeGrid(k); if (g) gs.set(k, g); }));
    const R = 6000;
    const bit = (X, Y) => { // X, Y – תאים עולמיים (מערב→מזרח, דרום→צפון)
      const i = Math.floor(X / 600), j = Math.floor(Y / 600), g = gs.get(i + '_' + j);
      if (!g) return -1;
      const c = X - i * 600, r = 599 - (Y - j * 600), n = r * g.w + c;
      return (g.bits[n >> 3] >> (7 - (n & 7))) & 1;
    };
    const out = new Uint8Array(pts.length);
    let known = 0;
    for (let q = 0; q < pts.length; q++) {
      const X = Math.floor(pts[q][0] * R), Y = Math.floor(pts[q][1] * R);
      let t = 0, k = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const b = bit(X + dx, Y + dy); if (b >= 0) { k++; t += b; } }
      if (k < 5) { out[q] = 255; continue; }
      known++;
      out[q] = t * 9 >= 3 * k ? 1 : 0;
    }
    return known >= pts.length * 0.7 ? out : null;
  }
  // אריח z13 מהמשבצות השמורות: { v, full } – full כשכל הפיקסלים מכוסים
  async function tileFromCells(x, y) {
    const lon = (px) => (px / (n * 256)) * 360 - 180;
    const lat = (py) => (Math.atan(Math.sinh(Math.PI * (1 - (2 * py) / (n * 256)))) * 180) / Math.PI;
    const w = lon(x * 256), e = lon(x * 256 + 256), nn = lat(y * 256), s = lat(y * 256 + 256);
    const keys = [];
    for (let i = Math.floor(w / CELL); i <= Math.floor(e / CELL); i++) for (let j = Math.floor(s / CELL); j <= Math.floor(nn / CELL); j++) keys.push(cellKey(i, j));
    const gs = (await Promise.all(keys.map(cellGrid))).filter(Boolean);
    if (!gs.length) return null;
    const v = new Float32Array(65536).fill(NaN);
    let filled = 0;
    for (const g of gs) {
      for (let py = 0; py < 256; py++) {
        const gy = y * 256 + py - g.y0;
        if (gy < 0 || gy >= g.h) continue;
        for (let px = 0; px < 256; px++) {
          const gx = x * 256 + px - g.x0;
          if (gx < 0 || gx >= g.w) continue;
          const o = py * 256 + px;
          if (Number.isNaN(v[o])) filled++;
          v[o] = g.v[gy * g.w + gx];
        }
      }
    }
    return { v, full: filled === 65536 };
  }

  function loadTile(x, y) {
    const k = x + '/' + y;
    if (!tiles.has(k)) {
      tiles.set(k, (async () => {
        const local = await tileFromCells(x, y).catch(() => null);
        if (local?.full) return local.v;
        try {
          const res = await fetch(URL_T.replace('{z}', Z).replace('{x}', x).replace('{y}', y));
          if (!res.ok) { if (local) return local.v; Elev.lastError = Tx('השרת החזיר ') + res.status; return null; }
          const bmp = await createImageBitmap(await res.blob());
          const c = document.createElement('canvas');
          c.width = c.height = 256;
          const g = c.getContext('2d', { willReadFrequently: true });
          g.drawImage(bmp, 0, 0);
          const d = g.getImageData(0, 0, 256, 256).data;
          const out = new Float32Array(256 * 256);
          for (let i = 0; i < out.length; i++) out[i] = d[i * 4] * 256 + d[i * 4 + 1] + d[i * 4 + 2] / 256 - 32768;
          return out;
        } catch (e) {
          if (local) return local.v; // בלי רשת – מה שיש מהמשבצות (בשולי האזור – חלקי)
          Elev.lastError = navigator.onLine ? Tx('אין חיבור לשרת הגובה') : Tx('אין אינטרנט'); console.warn('elev tile', x, y, e); return null;
        }
      })().then((t) => { if (!t) tiles.delete(k); return t; })); // כישלון (למשל בלי אינטרנט) – לא נזכר; ינסו שוב בפעם הבאה
    }
    return tiles.get(k);
  }

  // כתובות האריחים שמכסים אזור (למחיקה מהמטמון)
  function tileUrls([w, s, e, nn]) {
    const out = [];
    for (let x = Math.floor(worldX(w) / 256); x <= Math.floor(worldX(e) / 256); x++)
      for (let y = Math.floor(worldY(nn) / 256); y <= Math.floor(worldY(s) / 256); y++)
        out.push(URL_T.replace('{z}', Z).replace('{x}', x).replace('{y}', y));
    return out;
  }

  // האריחים ש-prefetch מוריד (כולל אריח שוליים מכל צד) – להורדה ברקע
  function prefetchUrls([w, s, e, nn]) {
    const out = [];
    for (let x = Math.floor(worldX(w) / 256) - 1; x <= Math.floor(worldX(e) / 256) + 1; x++)
      for (let y = Math.floor(worldY(nn) / 256) - 1; y <= Math.floor(worldY(s) / 256) + 1; y++)
        out.push(URL_T.replace('{z}', Z).replace('{x}', x).replace('{y}', y));
    return out;
  }
  async function prefetch(bbox, onStep) { // onStep(חלק שהסתיים, 0–1) – להתקדמות בהורדה
    const [w, s, e, nn] = bbox;
    // משבצת שלמה עם קובץ גובה – בקשה אחת במקום ~25 אריחים
    if (Math.abs(e - w - CELL) < 1e-6 && Math.abs(nn - s - CELL) < 1e-6) {
      const k = cellKey(Math.round(w / CELL), Math.round(s / CELL));
      await prefetchShade(k);
      if (await prefetchCell(k)) { onStep?.(1); return 1; }
    }
    const x0 = Math.floor(worldX(w) / 256), x1 = Math.floor(worldX(e) / 256);
    const y0 = Math.floor(worldY(nn) / 256), y1 = Math.floor(worldY(s) / 256);
    const jobs = [];
    // אריח אחד נוסף מכל צד – דגימה ליד הקצה משתמשת גם בשכן
    for (let x = x0 - 1; x <= x1 + 1; x++) for (let y = y0 - 1; y <= y1 + 1; y++) jobs.push(loadTile(x, y));
    let n = 0;
    const res = await Promise.all(onStep ? jobs.map((j) => j.finally(() => onStep(++n / jobs.length))) : jobs);
    return res.filter(Boolean).length;
  }

  // דגימה בילינארית (אחרי שהאריחים נטענו)
  function sampleSync(lon, lat, loaded) {
    const wx = worldX(lon) - 0.5, wy = worldY(lat) - 0.5;
    const px = Math.floor(wx), py = Math.floor(wy);
    const fx = wx - px, fy = wy - py;
    const get = (X, Y) => {
      const t = loaded.get(Math.floor(X / 256) + '/' + Math.floor(Y / 256));
      return t ? t[(Y & 255) * 256 + (X & 255)] : NaN;
    };
    const a = get(px, py), b = get(px + 1, py), c = get(px, py + 1), d = get(px + 1, py + 1);
    return a * (1 - fx) * (1 - fy) + b * fx * (1 - fy) + c * (1 - fx) * fy + d * fx * fy;
  }

  /**
   * פרופיל גובה לאורך קו: דגימה כל step מטרים. breaks – אינדקסים שבהם מתחיל קטע חדש (בלי מרחק).
   * מחזיר { dist[], ele[], gain, loss, min, max, total } או null אם אין נתוני גובה.
   */
  async function profile(coords, step = 15, breaks = null) {
    if (!coords || coords.length < 2) return null;
    const pts = [coords[0]], dist = [0];
    let total = 0;
    for (let i = 1; i < coords.length; i++) {
      const a = coords[i - 1], b = coords[i];
      // תחילת קטע חדש (קפיצה בין קטעים של GPX): בלי מרחק, כמו ב-Geo.buildRoute
      if (breaks && breaks.has(i)) { pts.push(b); dist.push(total); continue; }
      const kx = Math.cos((a[1] * Math.PI) / 180) * 111320;
      const L = Math.hypot((b[0] - a[0]) * kx, (b[1] - a[1]) * 110540);
      const nSteps = Math.max(1, Math.ceil(L / step));
      for (let j = 1; j <= nSteps; j++) {
        const t = j / nSteps;
        pts.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
        dist.push(total + L * t);
      }
      total += L;
    }
    const need = new Set(pts.map((p) => Math.floor(worldX(p[0]) / 256) + '/' + Math.floor(worldY(p[1]) / 256)));
    // גם אריחים שכנים לדגימה בקצוות
    for (const k of [...need]) {
      const [x, y] = k.split('/').map(Number);
      need.add(x + 1 + '/' + y); need.add(x + '/' + (y + 1)); need.add(x + 1 + '/' + (y + 1));
    }
    const loaded = new Map();
    await Promise.all([...need].map(async (k) => {
      const [x, y] = k.split('/').map(Number);
      const t = await loadTile(x, y);
      if (t) loaded.set(k, t);
    }));
    let ele = pts.map((p) => sampleSync(p[0], p[1], loaded));
    // חורים (אריח שלא נטען): משלימים מהשכנים; רק אם רוב המסלול בלי גובה – אין פרופיל
    const ok = ele.filter(Number.isFinite).length;
    if (ok < ele.length * 0.7) return null;
    if (ok < ele.length) {
      let last = null;
      for (let i = 0; i < ele.length; i++) {
        if (Number.isFinite(ele[i])) { last = i; continue; }
        let j = i; while (j < ele.length && !Number.isFinite(ele[j])) j++;
        for (let k = i; k < j; k++) ele[k] = last == null ? ele[j] : j >= ele.length ? ele[last] : ele[last] + ((ele[j] - ele[last]) * (k - last)) / (j - last);
        i = j - 1;
      }
    }
    // החלקה (ממוצע נע) להפחתת רעש
    const W = 3;
    ele = ele.map((_, i) => {
      let s = 0, c = 0;
      for (let j = Math.max(0, i - W); j <= Math.min(ele.length - 1, i + W); j++) { s += ele[j]; c++; }
      return s / c;
    });
    // עלייה/ירידה מצטברת עם סף (היסטרזיס) כדי לא לספור רעש
    const TH = 2;
    let gain = 0, loss = 0, ref = ele[0];
    for (const v of ele) {
      if (v - ref >= TH) { gain += v - ref; ref = v; }
      else if (ref - v >= TH) { loss += ref - v; ref = v; }
    }
    return { dist, ele, pts, gain, loss, min: Math.min(...ele), max: Math.max(...ele), total };
  }

  const Elev = { prefetch, prefetchUrls, profile, shadeOf, tileUrls, dropCell, Z, lastError: '' };
  root.Elev = Elev;
})(typeof self !== 'undefined' ? self : globalThis);
