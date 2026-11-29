/* ניתוב על גבי נתוני המפה השמורים (אופליין): בניית גרף מהשבילים והדרכים, הצמדת נקודה לשביל וחיפוש A*.
   הגרף "מכווץ": צמתים רק בהסתעפויות (וכשמשתנה סוג הדרך), וכל קשת היא שרשרת של נקודות הקו – פי ~6 פחות צמתים.
   גרף אחד להליכה ולאופניים (מקדם לכל מצב), ומספר "אי" לכל צומת בכל מצב – בין איים אין דרך, והתשובה מיידית.
   כל הגרף במערכים מספריים (typed arrays) – אפשר לבנות אותו ב-Worker ולהעביר בלי העתקה (transfer). */
(function (root) {
  const KX = (lat) => Math.cos((lat * Math.PI) / 180) * 111320;
  const KY = 110540;

  // מקדם "עלות" לכל סוג דרך (1 = שביל רגיל). Infinity = אסור.
  const FACTOR = {
    path: 1, footway: 1, bridleway: 1.05, steps: 1.3, track: 1.05, pedestrian: 1.1, living_street: 1.2,
    residential: 1.3, unclassified: 1.4, tertiary: 2, tertiary_link: 2, secondary: 3, secondary_link: 3,
    primary: 6, primary_link: 6, trunk: Infinity, trunk_link: Infinity, motorway: Infinity, motorway_link: Infinity,
    cycleway: 1,
  };
  const TRAIL_FACTOR = 0.75; // העדפה לשבילים מסומנים
  const CELL = 0.001;        // אינדקס מרחבי להצמדה
  const cellKey = (cx, cy) => cx * 1e6 + cy;

  // טבלת גיבוב לזוג מספרים שלמים → אינדקס (מהיר בהרבה מ-Map בבנייה של מאות אלפי נקודות)
  function pairHash(expect) {
    let size = 1 << Math.ceil(Math.log2(Math.max(1024, expect * 2))), mask = size - 1, n = 0;
    let K1 = new Int32Array(size), K2 = new Int32Array(size), V = new Int32Array(size).fill(-1);
    const slot = (a, b) => {
      let i = (Math.imul(a, 0x9e3779b1) ^ Math.imul(b, 0x85ebca77)) & mask;
      while (V[i] !== -1 && (K1[i] !== a || K2[i] !== b)) i = (i + 1) & mask;
      return i;
    };
    const grow = () => {
      const o1 = K1, o2 = K2, ov = V;
      size *= 2; mask = size - 1;
      K1 = new Int32Array(size); K2 = new Int32Array(size); V = new Int32Array(size).fill(-1);
      for (let j = 0; j < ov.length; j++) if (ov[j] !== -1) { const i = slot(o1[j], o2[j]); K1[i] = o1[j]; K2[i] = o2[j]; V[i] = ov[j]; }
    };
    return {
      get(a, b) { return V[slot(a, b)]; },
      // מחזיר את הקיים, או מכניס את v ומחזיר -1
      put(a, b, v) {
        let i = slot(a, b);
        if (V[i] !== -1) return V[i];
        if (++n > size * 0.6) { grow(); i = slot(a, b); }
        K1[i] = a; K2[i] = b; V[i] = v;
        return -1;
      },
    };
  }

  /** fc – GeoJSON של המפה. מחזיר גרף (אובייקט עם מערכים מספריים + טבלת תכונות קטנה). */
  function buildGraph(fc) {
    // ---- 1. צמתים עדינים (כל נקודה של כל קו) וקטעים ----
    let est = 0;
    for (const f of fc.features) if (f.geometry.type === 'LineString') est += f.geometry.coordinates.length;
    const ids = pairHash(est);
    const fxA = new Float64Array(est), fyA = new Float64Array(est);
    let nF = 0;
    const node = (p) => {
      const i = ids.put(Math.round(p[0] * 1e6), Math.round(p[1] * 1e6), nF);
      if (i >= 0) return i;
      fxA[nF] = p[0]; fyA[nF] = p[1];
      return nF++;
    };
    // קטע: קצוות, מקדם הליכה/אופניים, התכונות שאיתן נוצר (SBase), ו-SF – התכונות הסופיות אם לא השתנו (-1: השתנו).
    // צבע/צבעים – רק לקטעים שעובר בהם שביל מסומן (Map)
    const SA = new Int32Array(est), SB = new Int32Array(est), SW = new Float64Array(est), SBk = new Float64Array(est);
    const SBase = new Int32Array(est), SF = new Int32Array(est), SC = new Map(), SCS = new Map();
    const skey = pairHash(est);
    let nS = 0, featAttr = -1;
    const addSeg = (a, b, fw, fb) => {
      if (a === b) return -1;
      const ex = skey.put(Math.min(a, b), Math.max(a, b), nS);
      if (ex >= 0) {
        if (fw < SW[ex] || fb < SBk[ex]) { SW[ex] = Math.min(SW[ex], fw); SBk[ex] = Math.min(SBk[ex], fb); SF[ex] = -1; }
        return ex;
      }
      SA[nS] = a; SB[nS] = b; SW[nS] = fw; SBk[nS] = fb; SBase[nS] = featAttr; SF[nS] = featAttr;
      return nS++;
    };
    const roads = [], trails = [];
    for (const f of fc.features) {
      if (f.geometry.type !== 'LineString') continue;
      const k = f.properties.k;
      if (k === 'road') roads.push(f); else if (k === 'trail') trails.push(f);
    }
    const attrs = [], akey = new Map();
    const attrId = (fw, fb, c, cs, h) => {
      const k = fw + '|' + fb + '|' + c + '|' + (cs ? cs.join(',') : '') + '|' + h;
      let a = akey.get(k);
      if (a === undefined) { a = attrs.length; akey.set(k, a); attrs.push({ fw, fb, c: c || null, cs, h: h || null }); }
      return a;
    };
    for (const f of roads) {
      const p = f.properties;
      let fw = FACTOR[p.h] ?? 1.3, fb = fw;
      if (p.fn) fw = fb = Infinity;                                // foot=no
      if (p.b || p.h === 'cycleway') { fw = Infinity; fb = 1; }    // לאופניים בלבד
      if (p.h === 'steps') fb = Infinity;
      if (fw === Infinity && fb === Infinity) continue;
      featAttr = attrId(fw, fb, null, null, p.h);
      const c = f.geometry.coordinates;
      let a = node(c[0]);
      for (let i = 1; i < c.length; i++) { const b = node(c[i]); addSeg(a, b, fw, fb); a = b; }
    }
    // שבילים מסומנים: מעדכנים את הקטעים הקיימים (צבע + העדפה), ומוסיפים קטעים שאין להם דרך מתחת.
    // דרך שאסורה במצב מסוים ועובר עליה שביל מסומן – מותרת בו (כמו שביל)
    const pathAttr = attrId(TRAIL_FACTOR, TRAIL_FACTOR, null, null, 'path');
    for (const f of trails) {
      const p = f.properties, c = f.geometry.coordinates;
      let a = node(c[0]);
      for (let i = 1; i < c.length; i++) {
        const b = node(c[i]);
        if (a === b) continue;
        let e = skey.get(Math.min(a, b), Math.max(a, b));
        if (e < 0) { featAttr = pathAttr; e = addSeg(a, b, TRAIL_FACTOR, TRAIL_FACTOR); }
        a = b;
        SF[e] = -1;
        if (!SC.get(e)) SC.set(e, p.c);
        // קטע של כמה שבילים מסומנים (למשל ירוק וכחול על אותה דרך) – שומרים את כל הצבעים
        const cs = SCS.get(e);
        if (!cs) SCS.set(e, [p.c]); else if (!cs.includes(p.c)) cs.push(p.c);
        SW[e] = Number.isFinite(SW[e]) ? Math.min(SW[e], TRAIL_FACTOR) : TRAIL_FACTOR;
        SBk[e] = Number.isFinite(SBk[e]) ? Math.min(SBk[e], TRAIL_FACTOR) : TRAIL_FACTOR;
      }
    }
    const fx = fxA.slice(0, nF), fy = fyA.slice(0, nF);
    // ---- 2. תכונות (טבלה קטנה) ----
    const sAttr = new Int32Array(nS);
    for (let i = 0; i < nS; i++) {
      if (SF[i] >= 0) { sAttr[i] = SF[i]; continue; }
      const cs = SCS.get(i);
      sAttr[i] = attrId(SW[i], SBk[i], SC.get(i) || null, cs?.length > 1 ? cs : null, attrs[SBase[i]].h);
    }
    const sa = SA.slice(0, nS), sb = SB.slice(0, nS);
    const sLen = new Float64Array(nS);
    for (let i = 0; i < nS; i++) sLen[i] = Math.hypot((fx[sb[i]] - fx[sa[i]]) * KX(fy[sa[i]]), (fy[sb[i]] - fy[sa[i]]) * KY);
    // ---- 3. שכנות עדינה (CSR) ----
    const fdeg = new Int32Array(nF + 1);
    for (let i = 0; i < nS; i++) { fdeg[sa[i] + 1]++; fdeg[sb[i] + 1]++; }
    for (let i = 0; i < nF; i++) fdeg[i + 1] += fdeg[i];
    const fadj = new Int32Array(2 * nS), fill = fdeg.slice(0, nF);
    for (let i = 0; i < nS; i++) { fadj[fill[sa[i]]++] = i; fadj[fill[sb[i]]++] = i; }
    // ---- 4. צמתים בגרף המכווץ: כל נקודה שאינה "באמצע קו" (שני קטעים עם אותן תכונות) ----
    const fineToCn = new Int32Array(nF).fill(-1), cnFine = [];
    const isCn = (v) => {
      const d = fdeg[v + 1] - fdeg[v];
      return d !== 2 || sAttr[fadj[fdeg[v]]] !== sAttr[fadj[fdeg[v] + 1]];
    };
    for (let v = 0; v < nF; v++) if (fdeg[v + 1] > fdeg[v] && isCn(v)) { fineToCn[v] = cnFine.length; cnFine.push(v); }
    // ---- 5. קשתות = שרשראות ----
    const sCe = new Int32Array(nS).fill(-1), sPos = new Float64Array(nS), sDir = new Int8Array(nS);
    const ceA = [], ceB = [], ceLen = [], ceAttr = [], chStart = [], chNodes = [], chCum = [];
    const walk = (u, s0) => {
      const ce = ceA.length;
      chStart.push(chNodes.length);
      chNodes.push(u); chCum.push(0);
      let prev = u, s = s0, acc = 0;
      for (;;) {
        const v = sa[s] === prev ? sb[s] : sa[s];
        sCe[s] = ce; sPos[s] = acc; sDir[s] = sa[s] === prev ? 1 : 0;
        acc += sLen[s];
        chNodes.push(v); chCum.push(acc);
        if (fineToCn[v] >= 0) { ceA.push(fineToCn[u]); ceB.push(fineToCn[v]); ceLen.push(acc); ceAttr.push(sAttr[s0]); return; }
        const s1 = fadj[fdeg[v]] === s ? fadj[fdeg[v] + 1] : fadj[fdeg[v]];
        prev = v; s = s1;
      }
    };
    for (const u of cnFine.slice()) for (let j = fdeg[u]; j < fdeg[u + 1]; j++) if (sCe[fadj[j]] < 0) walk(u, fadj[j]);
    // מעגלים סגורים בלי הסתעפות – נקודה אחת בהם נהיית צומת
    for (let s = 0; s < nS; s++) if (sCe[s] < 0) { const u = sa[s]; fineToCn[u] = cnFine.length; cnFine.push(u); walk(u, s); }
    chStart.push(chNodes.length);
    const nC = cnFine.length, nE = ceA.length;
    const g = {
      fx, fy, sa, sb, sLen, sCe, sPos, sDir, sAttr,
      cnFine: Int32Array.from(cnFine), ceA: Int32Array.from(ceA), ceB: Int32Array.from(ceB), ceLen: Float64Array.from(ceLen),
      ceAttr: Int32Array.from(ceAttr), chStart: Int32Array.from(chStart), chNodes: Int32Array.from(chNodes), chCum: Float64Array.from(chCum),
      attrs,
    };
    // ---- 6. שכנות מכווצת (CSR) ----
    const adjStart = new Int32Array(nC + 1);
    for (let e = 0; e < nE; e++) { adjStart[g.ceA[e] + 1]++; adjStart[g.ceB[e] + 1]++; }
    for (let i = 0; i < nC; i++) adjStart[i + 1] += adjStart[i];
    const adj = new Int32Array(2 * nE), af = adjStart.slice(0, nC);
    for (let e = 0; e < nE; e++) { adj[af[g.ceA[e]]++] = e; adj[af[g.ceB[e]]++] = e; }
    g.adjStart = adjStart; g.adj = adj;
    // ---- 7. איים (רכיבי קשירות) לכל מצב ----
    for (const [m, key] of [['w', 'fw'], ['b', 'fb']]) {
      const comp = new Int32Array(nC).fill(-1), sizes = [];
      const stack = new Int32Array(nC);
      for (let r = 0; r < nC; r++) {
        if (comp[r] >= 0) continue;
        const id = sizes.length;
        let sp = 0, n = 0;
        stack[sp++] = r; comp[r] = id;
        while (sp) {
          const u = stack[--sp]; n++;
          for (let j = adjStart[u]; j < adjStart[u + 1]; j++) {
            const e = adj[j];
            if (!Number.isFinite(attrs[g.ceAttr[e]][key])) continue;
            const v = g.ceA[e] === u ? g.ceB[e] : g.ceA[e];
            if (comp[v] < 0) { comp[v] = id; stack[sp++] = v; }
          }
        }
        sizes.push(n);
      }
      g['comp' + m] = comp;
      g['main' + m] = sizes.indexOf(Math.max(0, ...sizes));
    }
    // ---- 8. אינדקס מרחבי לקטעים (CSR לפי משבצת, ממוין לפי מפתח המשבצת) ----
    const cellH = pairHash(nS / 4), cellX = [], cellY = [], cnt = [];
    const span = (i, fn) => {
      const x0 = Math.floor(Math.min(fx[sa[i]], fx[sb[i]]) / CELL), x1 = Math.floor(Math.max(fx[sa[i]], fx[sb[i]]) / CELL);
      const y0 = Math.floor(Math.min(fy[sa[i]], fy[sb[i]]) / CELL), y1 = Math.floor(Math.max(fy[sa[i]], fy[sb[i]]) / CELL);
      for (let cx = x0; cx <= x1; cx++) for (let cy = y0; cy <= y1; cy++) fn(cx, cy);
    };
    for (let i = 0; i < nS; i++) span(i, (cx, cy) => {
      let c = cellH.put(cx, cy, cellX.length);
      if (c < 0) { c = cellX.length; cellX.push(cx); cellY.push(cy); cnt.push(0); }
      cnt[c]++;
    });
    const nCell = cellX.length, order = new Int32Array(nCell);
    for (let i = 0; i < nCell; i++) order[i] = i;
    order.sort((a, b) => cellKey(cellX[a], cellY[a]) - cellKey(cellX[b], cellY[b]));
    const keys = new Float64Array(nCell), gStart = new Int32Array(nCell + 1), pos = new Int32Array(nCell);
    let tot = 0;
    for (let r = 0; r < nCell; r++) { const c = order[r]; keys[r] = cellKey(cellX[c], cellY[c]); gStart[r] = tot; pos[c] = tot; tot += cnt[c]; }
    gStart[nCell] = tot;
    const gSegs = new Int32Array(tot);
    for (let i = 0; i < nS; i++) span(i, (cx, cy) => { gSegs[pos[cellH.get(cx, cy)]++] = i; });
    g.gKeys = keys; g.gStart = gStart; g.gSegs = gSegs;
    return g;
  }

  /** המערכים של הגרף – להעברה מ-Worker בלי העתקה */
  const transferables = (g) => Object.values(g).filter((v) => ArrayBuffer.isView(v)).map((v) => v.buffer);

  const modeKey = (bike) => (bike ? 'fb' : 'fw');
  const allowed = (g, s, bike) => Number.isFinite(g.attrs[g.sAttr[s]][modeKey(bike)]);
  function cellSegs(g, k) {
    const K = g.gKeys;
    let lo = 0, hi = K.length - 1;
    while (lo <= hi) {
      const m = (lo + hi) >> 1;
      if (K[m] === k) return [g.gStart[m], g.gStart[m + 1]];
      if (K[m] < k) lo = m + 1; else hi = m - 1;
    }
    return null;
  }
  // האי של הקטע (במצב הנתון)
  const compOfSeg = (g, s, bike) => (bike ? g.compb : g.compw)[g.ceA[g.sCe[s]]];

  /**
   * הצמדה לקטע הקרוב ביותר (עד maxDist מטרים). מחזיר { e (קטע), t, p:[lon,lat], d } או null.
   * מעדיף שביל מסומן כששני קטעים כמעט באותו מרחק, ואת הרשת הראשית על פני "אי" קטן מנותק (עד 30 מ' יותר רחוק)
   */
  function snap(g, p, maxDist = 150, bike = false) {
    const { fx, fy, sa, sb } = g;
    const kx = KX(p[1]);
    const r = Math.ceil(maxDist / 111000 / CELL) + 1;
    const cx0 = Math.floor(p[0] / CELL), cy0 = Math.floor(p[1] / CELL);
    const main = bike ? g.mainb : g.mainw;
    let best = null, bestMain = null;
    const seen = new Set();
    for (let cx = cx0 - r; cx <= cx0 + r; cx++) {
      for (let cy = cy0 - r; cy <= cy0 + r; cy++) {
        const rg = cellSegs(g, cellKey(cx, cy));
        if (!rg) continue;
        for (let j = rg[0]; j < rg[1]; j++) {
          const i = g.gSegs[j];
          if (seen.has(i)) continue;
          seen.add(i);
          if (!allowed(g, i, bike)) continue;
          const ax = (fx[sa[i]] - p[0]) * kx, ay = (fy[sa[i]] - p[1]) * KY;
          const bx = (fx[sb[i]] - p[0]) * kx, by = (fy[sb[i]] - p[1]) * KY;
          const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
          const t = L2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / L2)) : 0;
          const d = Math.hypot(ax + t * dx, ay + t * dy);
          if (d > maxDist) continue;
          const score = d - (g.attrs[g.sAttr[i]].c ? 3 : 0);
          const cand = { e: i, t, d, score };
          if (!best || score < best.score) best = cand;
          if (compOfSeg(g, i, bike) === main && (!bestMain || score < bestMain.score)) bestMain = cand;
        }
      }
    }
    if (bestMain && best !== bestMain && bestMain.d <= best.d + 30) best = bestMain;
    if (!best) return null;
    const i = best.e;
    best.p = [fx[sa[i]] + (fx[sb[i]] - fx[sa[i]]) * best.t, fy[sa[i]] + (fy[sb[i]] - fy[sa[i]]) * best.t];
    return best;
  }

  // ערימה בינארית מינימלית
  class Heap {
    constructor() { this.k = []; this.v = []; }
    get size() { return this.k.length; }
    push(key, val) {
      const k = this.k, v = this.v;
      let i = k.length;
      k.push(key); v.push(val);
      while (i > 0) {
        const pa = (i - 1) >> 1;
        if (k[pa] <= key) break;
        k[i] = k[pa]; v[i] = v[pa]; i = pa;
      }
      k[i] = key; v[i] = val;
    }
    pop() {
      const k = this.k, v = this.v;
      const top = v[0];
      const lk = k.pop(), lv = v.pop();
      if (k.length) {
        let i = 0;
        const n = k.length;
        for (;;) {
          let c = 2 * i + 1;
          if (c >= n) break;
          if (c + 1 < n && k[c + 1] < k[c]) c++;
          if (k[c] >= lk) break;
          k[i] = k[c]; v[i] = v[c]; i = c;
        }
        k[i] = lk; v[i] = lv;
      }
      return top;
    }
  }

  // נקודות הקשת בין שני מרחקים לאורכה (o1 → o2, בכל כיוון)
  function chainPart(g, e, o1, o2, pFrom, pTo) {
    const st = g.chStart[e], en = g.chStart[e + 1];
    const out = [pFrom];
    if (o1 <= o2) { for (let j = st; j < en; j++) { const c = g.chCum[j]; if (c > o1 + 1e-9 && c < o2 - 1e-9) out.push([g.fx[g.chNodes[j]], g.fy[g.chNodes[j]]]); } }
    else { for (let j = en - 1; j >= st; j--) { const c = g.chCum[j]; if (c < o1 - 1e-9 && c > o2 + 1e-9) out.push([g.fx[g.chNodes[j]], g.fy[g.chNodes[j]]]); } }
    out.push(pTo);
    return out;
  }
  const cnPt = (g, n) => [g.fx[g.cnFine[n]], g.fy[g.cnFine[n]]];

  /**
   * מסלול בין שתי נקודות מוצמדות. מחזיר { segs:[{coords, c, h, cs?}], len } או null.
   * נקודות על שני "איים" שונים – null מיד, בלי לסרוק את כל הרשת.
   */
  function route(g, s, t, bike = false) {
    const key = modeKey(bike);
    if (compOfSeg(g, s.e, bike) !== compOfSeg(g, t.e, bike)) return null;
    const nC = g.cnFine.length, S = nC, T = nC + 1;
    const es = g.sCe[s.e], et = g.sCe[t.e];
    const offOf = (sn) => g.sPos[sn.e] + (g.sDir[sn.e] ? sn.t : 1 - sn.t) * g.sLen[sn.e];
    const os = offOf(s), ot = offOf(t);
    const fS = g.attrs[g.ceAttr[es]][key], fT = g.attrs[g.ceAttr[et]][key];
    const gs = new Float64Array(nC + 2).fill(Infinity);
    // איך הגענו לכל צומת: הצומת הקודם, הקשת, ומאיזה מרחק לאיזה מרחק לאורכה
    const prevE = new Int32Array(nC + 2).fill(-1), prevN = new Int32Array(nC + 2).fill(-1);
    const prevO1 = new Float64Array(nC + 2), prevO2 = new Float64Array(nC + 2);
    const done = new Uint8Array(nC + 2);
    const kx = KX(t.p[1]);
    const px = (i) => (i === S ? s.p[0] : i === T ? t.p[0] : g.fx[g.cnFine[i]]);
    const py = (i) => (i === S ? s.p[1] : i === T ? t.p[1] : g.fy[g.cnFine[i]]);
    const h = (i) => Math.hypot((px(i) - t.p[0]) * kx, (py(i) - t.p[1]) * KY) * TRAIL_FACTOR;
    const open = new Heap();
    const relax = (u, v, e, o1, o2, f) => {
      const ng = gs[u] + Math.abs(o2 - o1) * f;
      if (ng < gs[v]) { gs[v] = ng; prevE[v] = e; prevN[v] = u; prevO1[v] = o1; prevO2[v] = o2; open.push(ng + h(v), v); }
    };
    gs[S] = 0;
    // מהנקודה לשני קצות הקשת שלה; ואם שתיהן על אותה קשת – גם ישירות
    relax(S, g.ceA[es], es, os, 0, fS);
    relax(S, g.ceB[es], es, os, g.ceLen[es], fS);
    if (es === et) relax(S, T, es, os, ot, fS);
    while (open.size) {
      const u = open.pop();
      if (done[u]) continue;
      if (u === T) break;
      done[u] = 1;
      if (u === S) continue;
      // אל T – דרך הקשת שלה
      if (u === g.ceA[et]) relax(u, T, et, 0, ot, fT);
      if (u === g.ceB[et]) relax(u, T, et, g.ceLen[et], ot, fT);
      for (let j = g.adjStart[u]; j < g.adjStart[u + 1]; j++) {
        const e = g.adj[j], f = g.attrs[g.ceAttr[e]][key];
        if (!Number.isFinite(f)) continue;
        if (g.ceA[e] === u) relax(u, g.ceB[e], e, 0, g.ceLen[e], f);
        else relax(u, g.ceA[e], e, g.ceLen[e], 0, f);
      }
    }
    if (prevN[T] < 0) return null;
    const steps = [];
    for (let v = T; v !== S; v = prevN[v]) {
      const u = prevN[v];
      steps.push({ e: prevE[v], o1: prevO1[v], o2: prevO2[v], pu: u === S ? s.p : cnPt(g, u), pv: v === T ? t.p : cnPt(g, v) });
    }
    steps.reverse();
    const segs = [];
    let len = 0;
    for (const st of steps) {
      const a = g.attrs[g.ceAttr[st.e]];
      const coords = chainPart(g, st.e, st.o1, st.o2, st.pu, st.pv);
      for (let j = 1; j < coords.length; j++) len += Math.hypot((coords[j][0] - coords[j - 1][0]) * KX(coords[j][1]), (coords[j][1] - coords[j - 1][1]) * KY);
      const c = a.c || null, hw = a.h || null, cs = a.cs?.length > 1 ? a.cs : null;
      const last = segs[segs.length - 1];
      if (last && last.c === c && (c || last.h === hw) && String(last.cs || '') === String(cs || '')) last.coords.push(...coords.slice(1));
      else segs.push(cs ? { coords, c, h: hw, cs } : { coords, c, h: hw });
    }
    return { segs, len };
  }

  /**
   * קטע שמסומן בכמה צבעים (cs): מקבל את הצבע של השביל שהולכים בו – כמו הקטע שלפניו,
   * ואם אין – הצבע שממשיך הכי רחוק קדימה, ובתיקו – הצבע שרואים על המפה (השביל שמצויר אחרון, למעלה).
   * משנה את segs במקום ומחזיר אותם.
   */
  function pickColors(segs) {
    const L = (sg) => sg.coords.reduce((a, p, j) => (j ? a + Math.hypot((p[0] - sg.coords[j - 1][0]) * KX(p[1]), (p[1] - sg.coords[j - 1][1]) * KY) : 0), 0);
    const has = (sg, c) => (sg.cs ? sg.cs.includes(c) : sg.c === c);
    let prev = null;
    for (let i = 0; i < segs.length; i++) {
      const sg = segs[i];
      if (sg.cs?.length > 1) {
        if (prev && sg.cs.includes(prev)) sg.c = prev;
        else {
          let best = sg.c, run = -1;
          for (const c of sg.cs) {
            let r = 0;
            for (let j = i; j < segs.length && has(segs[j], c); j++) r += L(segs[j]);
            if (r >= run) { run = r; best = c; } // תיקו – האחרון: הוא זה שמצויר למעלה במפה, כלומר מה שרואים
          }
          sg.c = best;
        }
      }
      if (sg.c && sg.h !== 'free') prev = sg.c;
    }
    return segs;
  }

  const Router = { buildGraph, transferables, snap, route, pickColors };
  if (typeof module !== 'undefined' && module.exports) module.exports = Router;
  root.Router = Router;
})(typeof self !== 'undefined' ? self : globalThis);
