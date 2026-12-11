/* הוראות דרך בניווט (v363): נקודות ההחלטה לאורך המסלול.
   – החלפת סימון (שביל מסומן אחר, יציאה מסימון לדרך לא מסומנת / חזרה אליו) – תמיד;
   – צומת ברשת השבילים (גם של דרכי עפר ושבילים לא מסומנים) – כשהכיוון לא מובן מאליו: פונים, או שיש הסתעפות
     קרובה לכיוון שבו ממשיכים. בצומת שבו ממשיכים באותו סימון – בלי הוראה (הסימון על הסלעים מוביל);
   – חזרה באותה דרך (הלוך-חזור).
   הצמתים – מהגרף של Router (הרשת שבטלפון); בלי מפה שמורה – רק החלפות הסימון מתוך המסלול עצמו. */
(function (root) {
  const R = 6371008.8, rad = (d) => (d * Math.PI) / 180;
  const hav = (a, b) => {
    const dl = rad(b[1] - a[1]), dn = rad(b[0] - a[0]);
    const h = Math.sin(dl / 2) ** 2 + Math.cos(rad(a[1])) * Math.cos(rad(b[1])) * Math.sin(dn / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  };
  // כיוון (מעלות מהצפון, עם כיוון השעון) – מספיק מדויק למרחקים של עשרות מטרים
  const brg = (a, b) => (Math.atan2((b[0] - a[0]) * Math.cos(rad(a[1])), b[1] - a[1]) * 180) / Math.PI;
  const ang = (a, b) => ((a - b + 540) % 360) - 180; // a ביחס ל-b: חיובי = ימינה

  // צבעי המילוי של קטעים לא מסומנים בתכנון (planSegs) – לא סימון
  const UNMARKED = new Set(['#7a6a58', '#9e9e9e']);
  const PATHS = new Set(['path', 'footway', 'bridleway', 'steps', 'cycleway']);
  const STREETS = new Set(['residential', 'living_street', 'pedestrian', 'service']);
  function kindOf(sg) {
    if (!sg) return { k: 'path' };
    if (sg.h === 'free') return { k: 'free' };
    if (sg.c && !UNMARKED.has(sg.c)) return { k: 'mark', c: sg.c };
    if (sg.h === 'track') return { k: 'track' };
    if (!sg.h || PATHS.has(sg.h)) return { k: 'path' };
    return { k: STREETS.has(sg.h) ? 'street' : 'road' };
  }
  // לזיהוי החלפה: צבע הסימון, "בלי שביל", או "לא מסומן" (שביל/דרך עפר/כביש – אותו דבר; שם רק צמתים מכריעים)
  const keyOf = (t) => (t.k === 'mark' ? 'm' + t.c : t.k === 'free' ? 'free' : 'u');

  // ---- המסלול לפי המרחק לאורכו (אותו מרחק כמו Geo.buildRoute / Geo.locate) ----
  function geomOf(route) {
    const { pts, cum } = route;
    const at = (d) => {
      d = Math.max(0, Math.min(route.total, d));
      let lo = 1, hi = pts.length - 1;
      while (lo < hi) { const m = (lo + hi) >> 1; if (cum[m] < d) lo = m + 1; else hi = m; }
      const i = Math.max(1, lo), L = cum[i] - cum[i - 1], t = L > 0 ? (d - cum[i - 1]) / L : 0;
      return [pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * t, pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * t];
    };
    return { at, total: route.total };
  }

  // הקטעים של המסלול ומה המרחק שבו כל אחד מתחיל ונגמר (כמו segsToLines: קטע צמוד לקודם – ממשיך את הספירה)
  function segTable(segs) {
    const out = [];
    let d = 0, last = null;
    for (const sg of segs) {
      const c = sg.coords;
      if (!c?.length) continue;
      const a = d;
      const from = last && hav(last, c[0]) < 1 ? last : c[0];
      let prev = from;
      for (let j = 1; j < c.length; j++) { d += hav(prev, c[j]); prev = c[j]; }
      last = c[c.length - 1];
      out.push({ a, b: d, t: kindOf(sg) });
    }
    return out;
  }
  const kindAt = (tab, d) => {
    for (const r of tab) if (d < r.b) return r.t;
    return tab.length ? tab[tab.length - 1].t : { k: 'path' };
  };

  // סוג הדרך במרחק d – הסימון לפי הרצפים (קטע מסומן קצרצר בתוך דרך אחרת לא נחשב), ובלי סימון – סוג הדרך עצמה
  function kindFn(tab, runs) {
    return (d) => {
      const run = runs.find((r) => d < r.b) || runs[runs.length - 1];
      if (!run) return { k: 'path' };
      if (run.key[0] === 'm') return run.t;
      const raw = kindAt(tab, d);
      return keyOf(raw) === run.key ? raw : run.t.k === 'mark' ? { k: 'path' } : run.t;
    };
  }
  // רצפים לפי הסימון; רצף קצר (פחות מ-30 מ' – חור בנתונים, קטע מחבר) נבלע בשכנים
  function markRuns(tab) {
    const runs = [];
    for (const r of tab) {
      const key = keyOf(r.t), last = runs[runs.length - 1];
      if (last && last.key === key) { last.b = r.b; continue; }
      runs.push({ key, a: r.a, b: r.b, t: r.t });
    }
    for (;;) {
      let si = -1;
      // עד 50 מ' בין שני רצפים של אותו סימון (קטע משותף שנצבע בצבע השני – "עוברים לכתום" ומיד "עוברים לכחול")
      const short = (i) => { const L = runs[i].b - runs[i].a; return L < 30 || (L < 50 && runs[i - 1] && runs[i + 1] && runs[i - 1].key === runs[i + 1].key); };
      for (let i = 0; i < runs.length; i++) if (runs.length > 1 && short(i) && (si < 0 || runs[i].b - runs[i].a < runs[si].b - runs[si].a)) si = i;
      if (si < 0) break;
      const p = runs[si - 1], n = runs[si + 1];
      if (p && n && p.key === n.key) { p.b = n.b; runs.splice(si, 2); }
      else if (n) { n.a = runs[si].a; runs.splice(si, 1); }
      else { p.b = runs[si].b; runs.splice(si, 1); }
    }
    return runs;
  }

  // ---- צמתים מהגרף ----
  const CELL = 0.001, cellKey = (cx, cy) => cx * 1e6 + cy;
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
  const f2cOf = (g) => {
    if (!g._f2c) { const f = new Int32Array(g.fx.length).fill(-1); for (let i = 0; i < g.cnFine.length; i++) f[g.cnFine[i]] = i; g._f2c = f; }
    return g._f2c;
  };
  const cnP = (g, n) => [g.fx[g.cnFine[n]], g.fy[g.cnFine[n]]];
  // הנקודה כ-dist מטרים מהצומת n לאורך הקשת e (השרשרת המלאה של הקו)
  function alongEdge(g, e, n, dist) {
    const st = g.chStart[e], en = g.chStart[e + 1], L = g.ceLen[e], fromA = g.ceA[e] === n;
    const want = fromA ? Math.min(dist, L) : Math.max(0, L - dist);
    for (let j = st + 1; j < en; j++) {
      const c0 = g.chCum[j - 1], c1 = g.chCum[j];
      if ((fromA && c1 >= want) || (!fromA && c1 >= want && c0 <= want)) {
        const t = c1 > c0 ? (want - c0) / (c1 - c0) : 0, a = g.chNodes[j - 1], b = g.chNodes[j];
        return [g.fx[a] + (g.fx[b] - g.fx[a]) * t, g.fy[a] + (g.fy[b] - g.fy[a]) * t];
      }
    }
    const v = g.chNodes[fromA ? en - 1 : st];
    return [g.fx[v], g.fy[v]];
  }
  // מעברים של המסלול ליד צמתים (3 הסתעפויות ומעלה): [{ at, nodes:Set }]
  function junctionPasses(g, G) {
    const f2c = f2cOf(g), hits = new Map(); // צומת → [{at, d}]
    const NEAR = 7, STEP = 4;
    for (let d = 0; d <= G.total; d += STEP) {
      const p = G.at(d), kx = Math.cos(rad(p[1])) * 111320;
      const cx0 = Math.floor(p[0] / CELL), cy0 = Math.floor(p[1] / CELL);
      for (let cx = cx0 - 1; cx <= cx0 + 1; cx++) for (let cy = cy0 - 1; cy <= cy0 + 1; cy++) {
        const rg = cellSegs(g, cellKey(cx, cy));
        if (!rg) continue;
        for (let j = rg[0]; j < rg[1]; j++) {
          const s = g.gSegs[j];
          for (const v of [g.sa[s], g.sb[s]]) {
            const n = f2c[v];
            if (n < 0 || g.adjStart[n + 1] - g.adjStart[n] < 3) continue;
            const dd = Math.hypot((g.fx[v] - p[0]) * kx, (g.fy[v] - p[1]) * 110540);
            if (dd > NEAR) continue;
            let l = hits.get(n);
            if (!l) hits.set(n, (l = []));
            const last = l[l.length - 1];
            if (last && last.at === d) { last.d = Math.min(last.d, dd); continue; }
            l.push({ at: d, d: dd });
          }
        }
      }
    }
    // לכל צומת – כל מעבר לחוד (מסלול שחוזר לאותו צומת), במקום הקרוב ביותר
    const passes = [];
    for (const [n, l] of hits) {
      let cur = null;
      for (const h of l) {
        if (cur && h.at - cur.last <= 3 * STEP) { cur.last = h.at; if (h.d < cur.d) { cur.d = h.d; cur.at = h.at; } continue; }
        cur = { n, at: h.at, d: h.d, last: h.at };
        passes.push(cur);
      }
    }
    passes.sort((a, b) => a.at - b.at);
    // צמתים צמודים (צומת "כפול" – שני צמתים במרחק מטרים) – צומת אחד
    const out = [];
    for (const p of passes) {
      const last = out[out.length - 1];
      if (last && p.at - last.at <= 15) { last.nodes.add(p.n); if (p.d < last.d) { last.d = p.d; } continue; }
      out.push({ at: p.at, d: p.d, nodes: new Set([p.n]) });
    }
    return out;
  }
  // ההסתעפויות בצומת: הכיוון של כל אחת (כ-20 מ' לאורכה), בלי הקשתות הקצרות שבתוך צומת כפול
  function branchesAt(g, J, C, rc) {
    const out = []; out.cols = []; // cols[i] – צבעי הסימון של כל הסתעפות
    for (const n of J.nodes) for (let j = g.adjStart[n]; j < g.adjStart[n + 1]; j++) {
      const e = g.adj[j], m = g.ceA[e] === n ? g.ceB[e] : g.ceA[e];
      if (J.nodes.has(m) && g.ceLen[e] < 25) continue;
      const q = alongEdge(g, e, n, 20);
      if (hav(C, q) < 4) continue;
      const b = brg(C, q);
      const at = g.attrs?.[g.ceAttr[e]], cs = (at ? (at.cs || (at.c ? [at.c] : [])) : []).map((c) => rc?.[c] || c); // rc – צבע מתוקן במסלול (story.recolor)
      const k = out.findIndex((x) => Math.abs(ang(x, b)) < 12);
      if (k >= 0) { for (const c of cs) if (!out.cols[k].includes(c)) out.cols[k].push(c); continue; } // אותה הסתעפות פעמיים (קו כפול)
      out.push(b); out.cols.push([...cs]);
    }
    return out;
  }

  /**
   * segs – הקטעים של המסלול; route – Geo.buildRoute שלהם; g – הגרף (או null); rc – { צבע ב-OSM: הצבע בשטח } (story.recolor); nameOf – שם של שביל עם סימון משלו.
   * מחזיר { list: [{ at, p, turn, u, to, from }], tab } – turn: מעלות, חיובי = ימינה; u – חוזרים באותה דרך.
   */
  function compute(segs, route, g, rc, nameOf) {
    if (!route || route.pts.length < 2 || route.total < 50) { const tb = segTable(segs || []); return { list: [], kindAt: kindFn(tb, markRuns(tb)) }; }
    const G = geomOf(route), tab = segTable(segs), total = G.total;
    const turnAt = (d, back = 25, fwd = 25) => {
      const C = G.at(d), a = G.at(d - back), b = G.at(d + fwd);
      return { C, inB: brg(a, C), outB: brg(C, b), turn: ang(brg(C, b), brg(a, C)) };
    };
    const list = [];
    // 1. החלפות סימון
    const runs = markRuns(tab), kAt = kindFn(tab, runs);
    // שביל עם שם וסימון משלו (שביל ישראל – כתום במפה, לבן-כחול-כתום בשטח): nameOf(צבע, נקודות לאורך הרצף) → שם או null
    if (nameOf) for (const r of runs) if (r.t.k === 'mark') {
      const n = nameOf(r.t.c, [0.25, 0.5, 0.75].map((f) => G.at(r.a + (r.b - r.a) * f)));
      if (n) r.t = { ...r.t, n };
    }
    for (let i = 1; i < runs.length; i++) {
      const at = runs[i].a;
      if (at < 15 || at > total - 15) continue;
      const t = turnAt(at);
      list.push({ at, p: t.C, turn: t.turn, to: runs[i].t, from: runs[i - 1].t, why: 'mark' });
    }
    // 2. צמתים שבהם הכיוון לא מובן מאליו
    if (g?.gKeys) {
      for (const J of junctionPasses(g, G)) {
        const at = J.at;
        if (at < 20 || at > total - 20) continue;
        const t = turnAt(at), br = branchesAt(g, J, t.C, rc);
        if (br.length < 3) continue;
        // ההסתעפות שממנה הגענו ושאליה ממשיכים – צריכות להתאים למסלול (אחרת הצומת לא על המסלול)
        const back = (t.inB + 180) % 360;
        const iIn = br.reduce((bi, b, i) => (Math.abs(ang(b, back)) < Math.abs(ang(br[bi], back)) ? i : bi), 0);
        if (Math.abs(ang(br[iIn], back)) > 40) continue;
        let iOut = -1;
        br.forEach((b, i) => { if (i !== iIn && (iOut < 0 || Math.abs(ang(b, t.outB)) < Math.abs(ang(br[iOut], t.outB)))) iOut = i; });
        if (iOut < 0 || Math.abs(ang(br[iOut], t.outB)) > 40) continue;
        const others = br.filter((_, i) => i !== iIn && i !== iOut).map((b) => ang(b, t.inB));
        if (!others.length) continue;
        const from = kAt(at - 10), to = kAt(at + 10);
        // ממשיכים באותו סימון – הסימון מוביל; אבל לא כששני שבילים באותו צבע נפגשים, ועוד הסתעפות מסומנת כמוהו
        // (v372, נחל גמזו: שתי דרכים שחורות בצומת – בלי הוראה לא ידעת לאיזו מהן לפנות)
        const twin = from.k === 'mark' && br.cols.some((cs, i) => i !== iIn && i !== iOut && cs.includes(from.c));
        if (from.k === 'mark' && to.k === 'mark' && from.c === to.c && !twin) continue;
        const turn = ang(br[iOut], t.inB);
        // ישר בערך, ואין הסתעפות שאפשר להתבלבל איתה – לא צריך הוראה
        if (Math.abs(turn) < 40 && !others.some((o) => Math.abs(o) < 60)) continue;
        list.push({ at, p: t.C, turn, to, from, why: 'junction' });
      }
    }
    // 3. חזרה באותה דרך (הלוך-חזור)
    for (let d = 20; d <= total - 20; d += 5) {
      const a = G.at(d - 15), b = G.at(d + 15), C = G.at(d);
      if (hav(a, b) > 8 || hav(a, C) < 8) continue;
      if (Math.abs(ang(brg(C, b), brg(a, C))) < 150) continue;
      const last = list[list.length - 1];
      if (last?.u && d - last.at < 30) continue;
      list.push({ at: d, p: C, turn: 180, u: 1, to: kAt(d + 10), from: kAt(d - 10), why: 'u' });
    }
    // מיון ואיחוד: נקודות במרחק עד 20 מ' – אחת (החזרה גוברת; הצומת נותן את הכיוון, ההחלפה – לאן)
    list.sort((a, b) => a.at - b.at);
    const out = [];
    for (const x of list) {
      const last = out[out.length - 1];
      if (last && x.at - last.at <= 20) {
        if (x.u && !last.u) { out[out.length - 1] = x; continue; }
        if (last.u) continue;
        if (x.why === 'junction') { last.at = x.at; last.p = x.p; last.turn = x.turn; }
        if (x.why === 'mark') { last.to = x.to; last.from = x.from; }
        last.why = last.why === x.why ? last.why : 'both';
        continue;
      }
      out.push({ ...x });
    }
    return { list: out, kindAt: kAt };
  }

  // סוג הכיוון לפי הזווית
  function dirOf(x) {
    if (x.u) return 'u';
    const a = Math.abs(x.turn);
    return a < 25 ? 'straight' : a < 60 ? 'slight' : a < 140 ? 'turn' : 'sharp';
  }

  const Turns = { compute, dirOf, kindOf, segTable, markRuns };
  if (typeof module !== 'undefined' && module.exports) module.exports = Turns;
  root.Turns = Turns;
})(typeof self !== 'undefined' ? self : globalThis);
