/* שפת הממשק (v413, "תתרגם את האפליקציה לאנגלית כך שבפיתוח אוכל להחליף"): הטקסטים בקוד נשארים בעברית, עטופים ב-Tx –
   Tx('טקסט') / Tx`טקסט ${x}` – ובאנגלית מוחלפים מהמילון (lang/en.js; המפתח – הטקסט העברי, ובתבנית – עם {0}, {1} במקום
   הערכים). בלי תרגום – נשאר העברי (ונרשם ב-Tx.miss לבדיקה). השפה – localStorage `lang` ('en' / אחרת עברית), נקבעת
   בטעינה; החלפה = טעינה מחדש (מתג בלוח הפיתוח). ה-HTML הקבוע (index.html) מתורגם פעם אחת בטעינה – Tx.dom. */
(function (root) {
  let en = false;
  try { en = root.localStorage?.getItem('lang') === 'en'; } catch (e) { /* worker / node */ }
  const D = (en && root.I18N_EN) || null;
  const miss = new Set();
  const join = (s, v) => { let o = s[0]; for (let i = 1; i < s.length; i++) o += v[i - 1] + s[i]; return o; };
  function Tx(s, ...v) {
    if (typeof s === 'string') {
      if (!D) return s;
      const t = D[s];
      if (t == null) { miss.add(s); return s; }
      return t;
    }
    if (!D) return join(s, v);
    let key = s[0];
    for (let i = 1; i < s.length; i++) key += '{' + (i - 1) + '}' + s[i];
    const t = D[key];
    if (t == null) { miss.add(key); return join(s, v); }
    return t.replace(/\{(\d+)\}/g, (m, i) => v[+i]);
  }
  Tx.en = !!D;
  Tx.miss = miss;
  // HTML קבוע: טקסטים, title, aria-label, placeholder
  Tx.dom = (el) => {
    if (!D || !el) return;
    const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let n = w.nextNode(); n; n = w.nextNode()) {
      const t = n.nodeValue.trim();
      if (t && /[א-ת]/.test(t)) n.nodeValue = n.nodeValue.replace(t, Tx(t));
    }
    for (const x of el.querySelectorAll('[title],[aria-label],[placeholder]'))
      for (const a of ['title', 'aria-label', 'placeholder']) { const t = x.getAttribute(a); if (t && /[א-ת]/.test(t)) x.setAttribute(a, Tx(t)); }
  };
  root.Tx = Tx;
  if (D && root.document) {
    document.documentElement.lang = 'en';
    document.documentElement.dir = 'ltr';
    document.documentElement.classList.add('ltr');
    if (document.body) Tx.dom(document.body);
    document.title = 'Shvilim';
  }
})(typeof self !== 'undefined' ? self : globalThis);
