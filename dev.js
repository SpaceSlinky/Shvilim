/* ערכת פיתוח – זמנית, נמחקת כשמחליטים.
   "זכוכית" לתפריטים: מתג (כבוי = המראה הרגיל), סליידרים לכל משתנה – ערכים נפרדים לבהיר ולכהה (עורכים את התמה
   שעל המסך), ו"העתקה" – כל ההחלטות כטקסט, להדבקה בצ'אט. הכול נשמר רק במכשיר (localStorage `devGlass`).
   נטען בראש הדף (לפני הציור) כדי שהזכוכית תופיע בלי הבהוב; הלוח עצמו נבנה כשהדף מוכן. */
(function () {
  const KEY = 'devGlass';
  // הנקודה הכתומה שפותחת את הלוח – מוסתרת עד שהמשתמש יבקש להחזיר (הזכוכית עצמה ממשיכה לעבוד בערכים שנבחרו)
  const SHOW_DOT = false;
  const html = document.documentElement;

  // ---------- המשתנים ----------
  // [מפתח, תווית, מינימום, מקסימום, צעד, יחידה]
  const GROUPS = [
    ['משטח', [
      ['L', 'בהירות הצבע', 0, 1, 0.01, ''],
      ['C', 'רוויית הצבע', 0, 0.2, 0.005, ''],
      ['H', 'גוון', 0, 360, 1, '°'],
      ['a', 'אטימות', 0, 100, 1, '%'],
      ['grad', 'גראד (למטה לעומת למעלה)', -50, 50, 1, '%'],
      ['dock', 'תוספת אטימות לדוק', -30, 50, 1, '%'],
    ]],
    ['מה שמאחור', [
      ['blur', 'בלר', 0, 40, 1, 'px'],
      ['sat', 'רוויה', 0, 3, 0.05, ''],
      ['bri', 'בהירות', 0.3, 1.6, 0.02, ''],
    ]],
    ['קו מתאר', [
      ['rw', 'עובי', 0, 3, 0.5, 'px'],
      ['ra', 'חוזק', 0, 100, 1, '%'],
      ['rs', 'כהה ← → בהיר', 0, 1, 0.05, ''],
      ['rf', 'פייד (0 מסביב · 1 רק למעלה)', 0, 1, 0.05, ''],
      ['hi', 'קו לבן עליון (הברקה)', 0, 100, 1, '%'],
    ]],
    ['אור מלמעלה', [
      ['la', 'עוצמה', 0, 40, 0.5, '%'],
      ['lL', 'בהירות', 0, 1, 0.01, ''],
      ['lC', 'רוויה', 0, 0.3, 0.005, ''],
      ['lH', 'גוון', 0, 360, 1, '°'],
      ['lr', 'אורך (מגובה המשטח)', 10, 100, 1, '%'],
      ['lb', 'גובה מרבי', 20, 300, 5, 'px'],
    ]],
    ['צל', [
      ['sa', 'עוצמה', 0, 60, 1, '%'],
      ['sb', 'טשטוש', 0, 80, 1, 'px'],
      ['sy', 'מרחק', 0, 40, 1, 'px'],
    ]],
    ['בתוך המשטח', [
      ['ca', 'כפתורים – אטימות', 0, 70, 1, '%'],
      ['cs', 'כפתורים – כהה ← → בהיר', 0, 1, 0.05, ''],
      ['cr', 'כפתורים – קו מתאר', 0, 40, 1, '%'],
      ['da', 'חוצצים – חוזק', 0, 40, 1, '%'],
      ['ds', 'חוצצים – כהה ← → בהיר', 0, 1, 0.05, ''],
    ]],
  ];
  const SCOPES = [['search', 'חיפוש'], ['tools', 'כלים'], ['dock', 'דוק'], ['menus', 'תפריטים']];

  const PRESETS = {
    // מה שהמשתמש בחר (29.11) – המראה של כולם
    'ההחלטה (29.11)': {
      light: { L: 1, C: 0, H: 0, a: 68, grad: 0, dock: 14, blur: 18, sat: 1.75, bri: 0.96, rw: 1, ra: 55, rs: 1, rf: 0.15, hi: 70,
        la: 25.5, lL: 1, lC: 0.02, lH: 244, lr: 80, lb: 80, sa: 16, sb: 22, sy: 6, ca: 34, cs: 1, cr: 0, da: 8, ds: 0 },
      dark: { L: 0.39, C: 0.04, H: 243, a: 21, grad: 0, dock: 14, blur: 18, sat: 1.55, bri: 1, rw: 1, ra: 22, rs: 1, rf: 0.6, hi: 9,
        la: 13.5, lL: 0.7, lC: 0.035, lH: 244, lr: 74, lb: 230, sa: 30, sb: 22, sy: 6, ca: 5, cs: 1, cr: 0, da: 8, ds: 1 },
    },
    'שבילים (קודם)': {
      light: { L: 1, C: 0, H: 0, a: 52, grad: 0, dock: 14, blur: 18, sat: 1.75, bri: 1, rw: 1, ra: 55, rs: 1, rf: 0, hi: 70,
        la: 0, lL: 0.7, lC: 0.1, lH: 244, lr: 80, lb: 80, sa: 16, sb: 22, sy: 6, ca: 34, cs: 1, cr: 0, da: 8, ds: 0 },
      dark: { L: 0.26, C: 0.015, H: 250, a: 48, grad: 0, dock: 14, blur: 18, sat: 1.75, bri: 1, rw: 1, ra: 12, rs: 1, rf: 0, hi: 8,
        la: 0, lL: 0.7, lC: 0.1, lH: 244, lr: 80, lb: 80, sa: 45, sb: 22, sy: 6, ca: 5, cs: 1, cr: 0, da: 8, ds: 1 },
    },
    'ezpz': {
      light: { L: 0.98, C: 0.012, H: 190, a: 44, grad: 0, dock: 0, blur: 20, sat: 1.7, bri: 1, rw: 1, ra: 7, rs: 0, rf: 1, hi: 100,
        la: 6, lL: 0.7, lC: 0.1, lH: 244, lr: 80, lb: 80, sa: 14, sb: 34, sy: 13, ca: 7, cs: 0, cr: 0, da: 7, ds: 0 },
      dark: { L: 0.5, C: 0.08, H: 175, a: 10, grad: 0, dock: 0, blur: 24, sat: 1.2, bri: 1, rw: 1, ra: 20, rs: 1, rf: 1, hi: 0,
        la: 6, lL: 0.7, lC: 0.1, lH: 244, lr: 80, lb: 80, sa: 0, sb: 34, sy: 13, ca: 50, cs: 0.42, cr: 7, da: 20, ds: 1 },
    },
  };
  const FIRST = 'ההחלטה (29.11)';
  const clone = (o) => JSON.parse(JSON.stringify(o));

  function load() {
    let s = null;
    try { s = JSON.parse(localStorage.getItem(KEY)); } catch { /* ignore */ }
    const def = { on: true, scope: { search: true, tools: true, dock: true, menus: true }, preset: FIRST, ...clone(PRESETS[FIRST]) };
    if (!s || typeof s !== 'object') return def;
    // ערכים שנוספו אחרי שנשמר – מהברירה
    return { ...def, ...s, scope: { ...def.scope, ...s.scope }, light: { ...def.light, ...s.light }, dark: { ...def.dark, ...s.dark } };
  }
  const st = load();
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(st)); } catch { /* ignore */ } };
  const isNight = () => html.classList.contains('night') || document.body?.classList.contains('night');
  const cur = () => st[isNight() ? 'dark' : 'light'];

  // ---------- מהערכים ל-CSS ----------
  const gray = (shade, a) => `oklch(${shade} 0 0 / ${a}%)`;
  const clampA = (x) => Math.max(0, Math.min(100, x));
  function apply() {
    html.classList.toggle('glass', !!st.on);
    for (const [k] of SCOPES) html.classList.toggle('g-' + k, !!st.on && !!st.scope[k]);
    if (!st.on) return;
    const v = cur();
    const col = (a) => `oklch(${v.L} ${v.C} ${v.H} / ${clampA(a)}%)`;
    const light = v.la > 0
      ? `linear-gradient(to bottom, oklch(${v.lL} ${v.lC} ${v.lH} / ${v.la}%), transparent ${v.lr}%) top / 100% min(100%, ${v.lb}px) no-repeat, `
      : '';
    const body = (add) => `linear-gradient(${col(v.a + add)}, ${col(v.a + add + v.grad)})`;
    const sh = [];
    if (v.rw > 0 && v.ra > 0) {
      sh.push(`inset 0 ${v.rw}px 0 ${gray(v.rs, v.ra)}`);
      if (v.rf < 1) sh.push(`inset 0 0 0 ${v.rw}px ${gray(v.rs, v.ra * (1 - v.rf))}`);
    }
    if (v.hi > 0) sh.push(`inset 0 ${v.rw + 1}px 0 rgb(255 255 255 / ${v.hi}%)`);
    const inset = sh.join(', ');
    const drop = v.sa > 0 ? `0 ${v.sy}px ${v.sb}px rgb(0 0 0 / ${v.sa}%)` : '';
    if (drop) sh.push(drop);
    const s = html.style;
    s.setProperty('--g-bg', light + body(0));
    s.setProperty('--g-bg-dock', light + body(v.dock));
    s.setProperty('--g-tip', col(v.a));
    s.setProperty('--g-filter', `blur(${v.blur}px) saturate(${v.sat}) brightness(${v.bri})`);
    s.setProperty('--g-shadow', sh.length ? sh.join(', ') : 'none');
    s.setProperty('--g-inset', inset || 'none');
    s.setProperty('--g-drop', drop || 'none');
    s.setProperty('--g-cell', gray(v.cs, v.ca));
    s.setProperty('--g-cell-rim', gray(v.cs > 0.5 ? 1 : 0, v.cr));
    s.setProperty('--g-div', gray(v.ds, v.da));
  }
  apply();

  // ---------- הלוח ----------
  function fmt(x, step) { const d = step < 1 ? Math.min(3, String(step).split('.')[1]?.length || 0) : 0; return (+x).toFixed(d); }

  function build() {
    const dot = document.createElement('button');
    dot.id = 'dev-dot'; dot.title = 'פיתוח'; dot.setAttribute('aria-label', 'פיתוח');
    const panel = document.createElement('div');
    panel.id = 'dev-panel'; panel.hidden = true;
    dot.hidden = !SHOW_DOT;
    document.body.append(dot, panel);

    const rows = {};
    panel.innerHTML = `
      <div class="dv-head"><b>פיתוח · זכוכית</b>
        <button class="dv-move" title="למעלה / למטה">⇅</button><button class="dv-x" title="סגירה">✕</button></div>
      <label class="dv-sw"><input type="checkbox" class="dv-on"><span>זכוכית</span><i>כבוי = המראה הרגיל</i></label>
      <div class="dv-body">
        <div class="dv-line"><span class="dv-theme"></span><button class="dv-tog-theme">החלפת תמה</button></div>
        <div class="dv-line dv-chips dv-scopes"></div>
        <div class="dv-line dv-chips dv-presets"><span>התחלה מ:</span></div>
        <div class="dv-groups"></div>
      </div>
      <div class="dv-foot"><button class="dv-reset">איפוס התמה</button><button class="dv-copy">העתקת ההחלטות</button></div>`;
    const $ = (sel) => panel.querySelector(sel);

    for (const [k, label] of SCOPES) {
      const b = document.createElement('button');
      b.textContent = label; b.dataset.k = k;
      b.onclick = () => { st.scope[k] = !st.scope[k]; save(); apply(); sync(); };
      $('.dv-scopes').append(b);
    }
    for (const name of Object.keys(PRESETS)) {
      const b = document.createElement('button');
      b.textContent = name;
      b.onclick = () => { Object.assign(st, clone(PRESETS[name])); st.preset = name; save(); apply(); sync(); };
      $('.dv-presets').append(b);
    }
    for (const [title, items] of GROUPS) {
      const g = document.createElement('details');
      g.className = 'dv-grp'; g.open = title === 'משטח';
      g.innerHTML = `<summary>${title}</summary>`;
      for (const [k, label, min, max, step, unit] of items) {
        const r = document.createElement('div');
        r.className = 'dv-row';
        r.innerHTML = `<div class="dv-lab"><span>${label}</span><output></output></div><input type="range" min="${min}" max="${max}" step="${step}">`;
        const inp = r.querySelector('input'), out = r.querySelector('output');
        inp.oninput = () => { cur()[k] = +inp.value; out.textContent = fmt(inp.value, step) + unit; save(); apply(); };
        // בזמן הגרירה – הלוח כמעט נעלם (רק השורה הזו), כדי לראות את המשטחים מאחור
        inp.addEventListener('pointerdown', () => { panel.classList.add('peek'); r.classList.add('live'); });
        const end = () => { panel.classList.remove('peek'); r.classList.remove('live'); };
        inp.addEventListener('pointerup', end); inp.addEventListener('pointercancel', end); inp.addEventListener('change', end);
        rows[k] = { inp, out, step, unit };
        g.append(r);
      }
      $('.dv-groups').append(g);
    }

    function sync() {
      $('.dv-on').checked = !!st.on;
      panel.classList.toggle('off', !st.on);
      $('.dv-theme').textContent = 'עורכים את: ' + (isNight() ? 'כהה' : 'בהיר');
      for (const b of $('.dv-scopes').children) b.classList.toggle('on', !!st.scope[b.dataset.k]);
      const v = cur();
      for (const k in rows) { const { inp, out, step, unit } = rows[k]; inp.value = v[k]; out.textContent = fmt(v[k], step) + unit; }
    }

    $('.dv-on').onchange = (e) => { st.on = e.target.checked; save(); apply(); sync(); };
    $('.dv-tog-theme').onclick = () => document.getElementById('btn-theme')?.click();
    $('.dv-x').onclick = () => { panel.hidden = true; };
    $('.dv-move').onclick = () => panel.classList.toggle('low');
    $('.dv-reset').onclick = () => {
      const t = isNight() ? 'dark' : 'light';
      st[t] = clone((PRESETS[st.preset] || PRESETS[FIRST])[t]); save(); apply(); sync();
    };
    $('.dv-copy').onclick = async () => {
      const r2 = (o) => Object.fromEntries(Object.entries(o).map(([k, x]) => [k, Math.round(x * 1000) / 1000]));
      const text = 'זכוכית – ההחלטות שלי (devGlass):\n' + JSON.stringify({ on: st.on, scope: st.scope, from: st.preset, light: r2(st.light), dark: r2(st.dark) });
      let ok = false;
      try { await navigator.clipboard.writeText(text); ok = true; } catch { /* ננסה בדרך הישנה */ }
      if (!ok) {
        const ta = document.createElement('textarea');
        ta.value = text; ta.style.cssText = 'position:fixed;opacity:0'; document.body.append(ta); ta.select();
        try { ok = document.execCommand('copy'); } catch { /* ignore */ }
        ta.remove();
      }
      const b = $('.dv-copy'); b.textContent = ok ? 'הועתק ✓' : 'לא הצליח'; setTimeout(() => { b.textContent = 'העתקת ההחלטות'; }, 1600);
    };
    dot.onclick = () => { panel.hidden = !panel.hidden; if (!panel.hidden) sync(); };

    // החלפת תמה (מהכפתור באפליקציה או מכאן) – הערכים של התמה החדשה
    new MutationObserver(() => { apply(); if (!panel.hidden) sync(); }).observe(document.body, { attributes: true, attributeFilter: ['class'] });
    apply();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', build); else build();
})();
