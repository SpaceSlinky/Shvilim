/* בניית אריחים וקטוריים (MVT) למשבצת – ברקע, פעם אחת אחרי כל הורדה (ובמעבר מגרסה ישנה – לכל המשבצות השמורות).
   קורא את המשבצת מ-IndexedDB (`cell:i_j`), מעבד לתצוגה (display.js – אותו קוד כמו פעם בדף), חותך לאריחים בזומים 9–14
   (geojson-vt; מעל 14 המפה מגדילה) ושומר (`vt<גרסה>:i_j` = { v, idx: {"z/x/y": [offset, length]}, buf }).
   המפה מבקשת אריח (svt://z/x/y ב-app.js) ומקבלת אותו מוכן – בלי לעבד ובלי לחתוך בכל זום (פעם: GeoJSON שהמפה
   חתכה בעצמה בכל כניסה לאזור – שניות בטלפון). */
importScripts('geo.js', 'osm.js', 'display.js', 'lib/geojson-vt.js');

const MINZ = 8, LOZ = 9, MAXZ = 14, EXTENT = 4096, BUFFER = 128;
// רק מה שהשכבות והמידע בנגיעה קוראים
const KEEP = ['k', 'c', 'n', 'h', 'r', 't', 'b', 'fn', 'ph', 'e', 'si', 'sn', 'tf', 'of', 'od', 'os', 'oa'];
// מאיזה זום כל ישות נחוצה (לפי minzoom/FADES של השכבות ב-app.js) – פחות בזומים הרחוקים
// (v393: הכול נכנס 0.8 זום מוקדם יותר – השבילים המסומנים מ-8.4, דרכי עפר 8.6, כבישים ונחלים 8.8, שבילים לא מסומנים 9, רחובות 9.2)
function minZoom(p) {
  if (p.k === 'road' && p.r !== 'major' && p.r !== 'medium' && p.r !== 'track') return 9; // רחובות ושבילים לא מסומנים – מ-9
  if (p.k === 'place') return ['city', 'town', 'village'].includes(p.t) ? 10 : 12;
  if (p.k === 'poi') return 12;
  return MINZ;
}

// ---------- קידוד MVT (protobuf) ----------
class W {
  constructor(n = 1024) { this.b = new Uint8Array(n); this.p = 0; }
  need(n) { if (this.p + n > this.b.length) { const nb = new Uint8Array(Math.max(this.b.length * 2, this.p + n)); nb.set(this.b); this.b = nb; } }
  varint(v) { this.need(10); while (v > 0x7f) { this.b[this.p++] = (v & 0x7f) | 0x80; v = Math.floor(v / 128); } this.b[this.p++] = v; }
  tag(field, wire) { this.varint((field << 3) | wire); }
  bytes(field, u8) { this.tag(field, 2); this.varint(u8.length); this.need(u8.length); this.b.set(u8, this.p); this.p += u8.length; }
  double(field, v) { this.tag(field, 1); this.need(8); new DataView(this.b.buffer, this.b.byteOffset + this.p, 8).setFloat64(0, v, true); this.p += 8; }
  packed(field, arr) { const w = new W(arr.length * 2 + 8); for (const v of arr) w.varint(v); this.bytes(field, w.done()); }
  done() { return this.b.subarray(0, this.p); }
}
const zz = (n) => (n << 1) ^ (n >> 31);
const enc = new TextEncoder();
function encodeTile(features) {
  const keys = new Map(), vals = new Map(), keyList = [], valList = [];
  const L = new W(4096);
  L.tag(15, 0); L.varint(2);
  L.bytes(1, enc.encode('osm'));
  for (const f of features) {
    const tags = [];
    for (const [k, v] of Object.entries(f.tags)) {
      if (v == null) continue;
      let ki = keys.get(k);
      if (ki === undefined) { ki = keyList.length; keys.set(k, ki); keyList.push(k); }
      const vk = typeof v + ':' + v;
      let vi = vals.get(vk);
      if (vi === undefined) { vi = valList.length; vals.set(vk, vi); valList.push(v); }
      tags.push(ki, vi);
    }
    const geom = [];
    let cx = 0, cy = 0;
    if (f.type === 1) {
      geom.push((1 & 7) | (f.geometry.length << 3));
      for (const [x, y] of f.geometry) { geom.push(zz(x - cx), zz(y - cy)); cx = x; cy = y; }
    } else {
      for (const line of f.geometry) {
        if (line.length < 2) continue;
        geom.push(1 | (1 << 3), zz(line[0][0] - cx), zz(line[0][1] - cy)); cx = line[0][0]; cy = line[0][1];
        geom.push(2 | ((line.length - 1) << 3));
        for (let i = 1; i < line.length; i++) { geom.push(zz(line[i][0] - cx), zz(line[i][1] - cy)); cx = line[i][0]; cy = line[i][1]; }
      }
    }
    if (geom.length < 3) continue;
    const F = new W(64 + geom.length * 3);
    F.packed(2, tags);
    F.tag(3, 0); F.varint(f.type === 1 ? 1 : 2);
    F.packed(4, geom);
    L.bytes(2, F.done());
  }
  for (const k of keyList) L.bytes(3, enc.encode(k));
  for (const v of valList) {
    const V = new W(32);
    if (typeof v === 'string') V.bytes(1, enc.encode(v));
    else if (typeof v === 'boolean') { V.tag(7, 0); V.varint(v ? 1 : 0); }
    else if (Number.isInteger(v)) { V.tag(6, 0); V.varint(zz(v)); }
    else V.double(3, v);
    L.bytes(4, V.done());
  }
  L.tag(5, 0); L.varint(EXTENT);
  const T = new W(L.p + 16);
  T.bytes(3, L.done());
  return T.done().slice();
}

const lon2x = (lon, z) => Math.floor(((lon + 180) / 360) * 2 ** z);
const lat2y = (lat, z) => { const r = (lat * Math.PI) / 180; return Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * 2 ** z); };

function buildCell(fc) {
  const disp = Display.displayFC(fc, 2);
  const feats = disp.features.map((f) => {
    const p = {};
    for (const k of KEEP) if (f.properties[k] !== undefined) p[k] = f.properties[k];
    p.mz = minZoom(p);
    return { type: 'Feature', properties: p, geometry: f.geometry };
  });
  const index = geojsonvt({ type: 'FeatureCollection', features: feats }, { maxZoom: MAXZ, indexMaxZoom: MAXZ, indexMaxPoints: 0, extent: EXTENT, buffer: BUFFER, tolerance: 2.4 });
  const b = fc.bbox, out = [], lo = [];
  for (let z = MINZ; z <= MAXZ; z++) {
    // גם אריחים שרק השוליים שלהם נוגעים במשבצת – אחרת קצוות קווים נחתכים בתפר
    const pad = (BUFFER / EXTENT) * (360 / 2 ** z);
    const x0 = lon2x(b[0] - pad, z), x1 = lon2x(b[2] + pad, z), y0 = lat2y(b[3] + pad, z), y1 = lat2y(b[1] - pad, z);
    for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) {
      const t = index.getTile(z, x, y);
      if (!t) continue;
      const fs = t.features.filter((f) => f.tags.mz <= z).map((f) => { const { mz, ...tags } = f.tags; return { type: f.type, geometry: f.geometry, tags }; });
      if (fs.length) (z <= LOZ ? lo : out).push([`${z}/${x}/${y}`, encodeTile(fs)]);
    }
  }
  return { rec: pack(out), lo: pack(lo) };
}
// אריזה: כל האריחים במאגר אחד, ואינדקס למיקום של כל אחד. הזומים הרחוקים (8–9) – ברשומה נפרדת וקטנה: אריח כזה
// נוגע בעשרות משבצות, ואין צורך לקרוא בשבילו את כל האריחים של כל אחת
function pack(out) {
  const idx = {};
  let off = 0;
  for (const [k, u8] of out) { idx[k] = [off, u8.length]; off += u8.length; }
  const buf = new Uint8Array(off);
  off = 0;
  for (const [, u8] of out) { buf.set(u8, off); off += u8.length; }
  return { v: Display.VT_V, idx, buf: buf.buffer };
}

const openDb = () => new Promise((res, rej) => {
  const r = indexedDB.open('hike', 1);
  r.onupgradeneeded = () => r.result.createObjectStore('kv');
  r.onsuccess = () => res(r.result);
  r.onerror = () => rej(r.error);
});
const tx = (d, mode, fn) => new Promise((res, rej) => {
  const t = d.transaction('kv', mode), q = fn(t.objectStore('kv'));
  t.oncomplete = () => res(q && q.result);
  t.onerror = () => rej(t.error);
});

let dbp = null;
self.onmessage = async (e) => {
  const { key, id } = e.data;
  try {
    const d = await (dbp ||= openDb());
    const fc = await tx(d, 'readonly', (s) => s.get('cell:' + key));
    if (!fc) { self.postMessage({ id, key, ok: false, gone: true }); return; }
    const t0 = performance.now();
    const { rec, lo } = buildCell(fc);
    await tx(d, 'readwrite', (s) => { s.put(lo, Display.VT_LO + key); s.delete(Display.VT_OLD + key); return s.put(rec, Display.VT_KEY + key); });
    self.postMessage({ id, key, ok: true, tiles: Object.keys(rec.idx).length + Object.keys(lo.idx).length, bytes: rec.buf.byteLength + lo.buf.byteLength, ms: Math.round(performance.now() - t0) });
  } catch (err) {
    self.postMessage({ id, key, ok: false, error: String(err?.message || err) });
  }
};
