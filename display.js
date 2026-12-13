/* העיבוד של המפות לתצוגה – משותף לדף (app.js) ול-Worker שבונה את האריחים הווקטוריים (vt-worker.js):
   צבעים משותפים (si/sn), "לאופניים בלבד" על שביל מסומן, עיגול Chaikin וחידוד הקצוות של קטעים משותפים (tf). */
(function (root) {
  const Geo = root.Geo || require('./geo.js'), OSM = root.OSM || require('./osm.js');
  // שבילים מסומנים שעוברים על אותה דרך (אותה גאומטריה): לכל צבע מספר קו (si) ומספר הקווים (sn)
  // מחזיר את הגאומטריות שעליהן עובר שביל מסומן (כדי לעגל גם את הדרך שמתחת – אחרת היא מבצבצת לצדו)
  // חלוקת קו כך שההזזה הצידה עולה בהדרגה בהתחלה (t0) ו/או יורדת בסוף (t1): 4 חלקים לאורך ~20 מ' בכל קצה,
  // tf = 0, ¼, ½, ¾ – בקצה עצמו ההזזה 0, כמו הקו שממשיך ממנו
  const TAPER_M = 20, TAPER_N = 4;
  function taperSplit(coords, t0, t1) {
    if (!t0 && !t1) return [{ coords, tf: 1 }];
    const cum = [0];
    for (let i = 1; i < coords.length; i++) cum.push(cum[i - 1] + Geo.haversine(coords[i - 1], coords[i]));
    const L = cum[cum.length - 1];
    if (L < 1) return [{ coords, tf: 1 }];
    const tl = Math.min(TAPER_M, L / ((t0 ? 1 : 0) + (t1 ? 1 : 0)) * 0.8);
    const at = (d) => {
      let j = 1;
      while (j < cum.length - 1 && cum[j] < d) j++;
      const seg = cum[j] - cum[j - 1], t = seg ? (d - cum[j - 1]) / seg : 0;
      return [coords[j - 1][0] + (coords[j][0] - coords[j - 1][0]) * t, coords[j - 1][1] + (coords[j][1] - coords[j - 1][1]) * t];
    };
    const cut = (a, b) => {
      const line = [at(a)];
      for (let j = 0; j < coords.length; j++) if (cum[j] > a && cum[j] < b) line.push(coords[j]);
      line.push(at(b));
      return line;
    };
    const parts = [];
    const step = tl / TAPER_N;
    if (t0) for (let j = 0; j < TAPER_N; j++) parts.push([j * step, (j + 1) * step, j / TAPER_N]);
    parts.push([t0 ? tl : 0, t1 ? L - tl : L, 1]);
    if (t1) for (let j = TAPER_N - 1; j >= 0; j--) parts.push([L - (j + 1) * step, L - j * step, j / TAPER_N]);
    return parts.filter(([a, b]) => b - a > 0.01).map(([a, b, tf]) => ({ coords: cut(a, b), tf }));
  }
  const sharedV = (p) => (p.sn > 1 ? p.si - (p.sn - 1) / 2 : 0);
  // שבילים מסומנים במפה: קטע משותף שממשיך לקו בהזזה אחרת (שביל רגיל, או קטע משותף שההזזה שלו לצד השני) – מחודד בקצה
  function taperTrails(fc) {
    const ends = new Map(); // נקודת קצה + צבע → [{v, start}]
    const key = (p, c) => p[0].toFixed(7) + ',' + p[1].toFixed(7) + c;
    for (const f of fc.features) {
      if (f.properties.k !== 'trail' || f.geometry.type !== 'LineString') continue;
      const c = f.geometry.coordinates, v = sharedV(f.properties);
      for (const [p, start] of [[c[0], true], [c[c.length - 1], false]]) {
        const kk = key(p, f.properties.c);
        if (!ends.has(kk)) ends.set(kk, []);
        ends.get(kk).push({ f, v, start });
      }
    }
    const out = [];
    for (const f of fc.features) {
      const v = f.properties.k === 'trail' && f.geometry.type === 'LineString' ? sharedV(f.properties) : 0;
      if (!v) { out.push(f); continue; }
      const c = f.geometry.coordinates;
      // ממשיך בלי מדרגה: שכן באותו צבע שההזזה שלו – בכיוון של הקו הזה – זהה
      const smooth = (p, atStart) => (ends.get(key(p, f.properties.c)) || []).some((n) => n.f !== f && (n.start === atStart ? -n.v : n.v) === v);
      const t0 = !smooth(c[0], true), t1 = !smooth(c[c.length - 1], false);
      for (const x of taperSplit(c, t0, t1)) out.push({ type: 'Feature', properties: x.tf === 1 ? f.properties : { ...f.properties, tf: x.tf }, geometry: { type: 'LineString', coordinates: x.coords } });
    }
    return { ...fc, features: out };
  }
  function markShared(fc) {
    const groups = new Map();
    for (const f of fc.features) {
      if (f.properties.k !== 'trail') continue;
      delete f.properties.si; delete f.properties.sn;
      f.properties.c = OSM.canonColor(f.properties.c); // גוני אדום שונים לאותו שביל – צבע אחד (לא שני קווים)
      const key = JSON.stringify(f.geometry.coordinates);
      let g = groups.get(key);
      if (!g) groups.set(key, (g = []));
      g.push(f);
    }
    for (const g of groups.values()) {
      const colors = [...new Set(g.map((f) => f.properties.c))].sort();
      if (colors.length < 2) continue;
      for (const f of g) { f.properties.sn = Math.min(colors.length, 3); f.properties.si = Math.min(colors.indexOf(f.properties.c), 2); }
    }
    return groups;
  }

  // משבצת → GeoJSON לתצוגה (מעגלים רק שבילים, דרכי עפר ונחלים, ודרך שעובר עליה שביל מסומן – אחרת היא מבצבצת לצדו)
  function displayFC(fc, smooth = 2) {
    const trailGeoms = markShared(fc);
    for (const f of fc.features) if (f.properties.b && f.properties.k === 'road' && trailGeoms.has(JSON.stringify(f.geometry.coordinates))) delete f.properties.b;
    return taperTrails(smooth ? Geo.smoothFC(fc, smooth, (f) => f.properties.k !== 'road' || f.properties.r === 'path' || f.properties.r === 'track'
      || trailGeoms.has(JSON.stringify(f.geometry.coordinates))) : fc);
  }

  // גרסת האריחים הווקטוריים (vt-worker.js): שינוי בעיבוד או בקידוד – מעלים, והאפליקציה בונה את כולם מחדש
  const VT_V = 2; // v393: גם זום 8, והרחובות מ-9 (המפות נכנסות מוקדם יותר); האריחים 8–9 ברשומה קטנה נפרדת (VT_LO)
  const Display = { taperSplit, sharedV, taperTrails, markShared, displayFC, VT_V, VT_KEY: 'vt' + VT_V + ':', VT_LO: 'vtl' + VT_V + ':', VT_OLD: 'vt' + (VT_V - 1) + ':' };
  if (typeof module !== 'undefined' && module.exports) module.exports = Display;
  root.Display = Display;
})(typeof self !== 'undefined' ? self : globalThis);
