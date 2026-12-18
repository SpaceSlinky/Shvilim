/* ערכת פיתוח – זמנית, נמחקת כשמחליטים. שתי לשוניות: "זכוכית" (המשטחים) ו"מפה" (עובי קווים, שקיפות ובהירות לפי קבוצות
   שכבות – גבול הארץ, שבילים, דרכים, מסלול…; app.js מחיל אותם דרך window.DevTune).
   "זכוכית" לתפריטים: מתג (כבוי = המראה הרגיל), סליידרים לכל משתנה – ערכים נפרדים לבהיר ולכהה (עורכים את התמה
   שעל המסך), ו"העתקה" – כל ההחלטות כטקסט, להדבקה בצ'אט. הכול נשמר רק במכשיר (localStorage `devGlass`).
   נטען בראש הדף (לפני הציור) כדי שהזכוכית תופיע בלי הבהוב; הלוח עצמו נבנה כשהדף מוכן. */
(function () {
  const KEY = 'devGlass';
  // הנקודה הכתומה שפותחת את הלוח (הוסתרה ב-30.11 והוחזרה ב-1.12 – "לכיוונון הזכוכית והאפליקציה")
  const SHOW_DOT = true;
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
    ]],
    ['על תצלום (בהדרגה עם הסליידר)', [
      ['oc', 'ניגודיות של מה שמאחור', 0.05, 1, 0.01, ''],
      ['ob', 'בהירות של מה שמאחור', 0.2, 2.5, 0.02, ''],
      ['os', 'רוויה של מה שמאחור', 0, 1.5, 0.02, ''],
      ['tA', 'גוון לזכוכית – עוצמה', 0, 80, 1, '%'],
      ['tH', 'גוון לזכוכית – גוון', 0, 360, 1, '°'],
      ['tC', 'גוון לזכוכית – רוויה', 0, 0.2, 0.005, ''],
      ['tL', 'גוון לזכוכית – בהירות', 0, 1, 0.01, ''],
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
      ['da', 'חוצצים – חוזק', 0, 100, 1, '%'],
      ['ds', 'חוצצים – כהה ← → בהיר', 0, 1, 0.05, ''],
    ]],
    // v293: השקיפות של הקווים הדקים (כהים ביום, לבנים בלילה) – גם כשהזכוכית כבויה
    ['קווים דקים', [
      ['kl', 'סליידר – הקו באמצע הפס', 0, 100, 1, '%'],
      ['kt', 'סליידר – השלבים', 0, 100, 1, '%'],
      ['ks', 'קנה המידה – הקווים בקצוות', 0, 100, 1, '%'],
      ['kg', 'ידיות המשיכה', 0, 100, 1, '%'],
    ]],
  ];
  const MARKS = { light: { kl: 40, kt: 55, ks: 50, kg: 38 }, dark: { kl: 70, kt: 90, ks: 75, kg: 60 } };
  // המפה: לכל קבוצה – מכפילים (עובי/שקיפות/גודל, 1 = כמו היום) והזזת בהירות (0 = כמו היום); ערכים נפרדים לבהיר ולכהה.
  // השכבות עצמן – ב-app.js (TUNE)
  const MAP = [
    ['כללי', [
      ['mw', 'כל הקווים – עובי', 0.4, 2.5, 0.05, '×'],
      ['mbg', 'רקע המפה – בהירות', -0.2, 0.2, 0.005, ''],
      ['mlab', 'שמות – גודל', 0.7, 1.5, 0.02, '×'],
    ]],
    ['גבול הארץ', [
      ['mbw', 'עובי', 0.3, 4, 0.05, '×'],
      ['mbo', 'שקיפות', 0, 1.7, 0.05, '×'],
      ['mbL', 'בהירות', -1, 1, 0.02, ''],
    ]],
    ['ים וחוף', [
      ['mcw', 'קו החוף – עובי', 0, 4, 0.05, '×'],
      ['mcL', 'קו החוף – בהירות', -1, 1, 0.02, ''],
      ['msL', 'הים – בהירות', -0.5, 0.5, 0.01, ''],
    ]],
    ['שבילים מסומנים', [
      ['mtw', 'עובי (הקו והמסגרת יחד)', 0.4, 2.5, 0.05, '×'],
      ['mtc', 'מסגרת – עובי', 0.5, 2, 0.05, '×'],
      ['mto', 'מסגרת – שקיפות', 0, 1.2, 0.05, '×'],
    ]],
    ['שבילים ודרכי עפר', [
      ['mpw', 'שבילים לא מסומנים – עובי', 0.3, 3, 0.05, '×'],
      ['mpo', 'שבילים לא מסומנים – שקיפות', 0, 1.5, 0.05, '×'],
      ['mpL', 'שבילים לא מסומנים – בהירות', -0.6, 0.6, 0.01, ''],
      ['mkw', 'דרכי עפר – עובי', 0.3, 3, 0.05, '×'],
      ['mko', 'דרכי עפר – שקיפות', 0, 1.5, 0.05, '×'],
      ['mkL', 'דרכי עפר – בהירות', -0.6, 0.6, 0.01, ''],
    ]],
    ['כבישים ונחלים', [
      ['mrw', 'כבישים ורחובות – עובי', 0.3, 2.5, 0.05, '×'],
      ['mro', 'כבישים ורחובות – שקיפות', 0, 1.2, 0.05, '×'],
      ['mrL', 'כבישים ורחובות – בהירות', -0.6, 0.6, 0.01, ''],
      ['mww', 'נחלים – עובי', 0.3, 3, 0.05, '×'],
      ['mwL', 'נחלים – בהירות', -0.6, 0.6, 0.01, ''],
    ]],
    ['מסלול', [
      ['muw', 'עובי (הקו והמסגרת יחד)', 0.5, 2.5, 0.05, '×'],
      ['muc', 'מסגרת – עובי', 0.5, 2, 0.05, '×'],
    ]],
    ['גריד ומשבצות', [
      ['mgw', 'הגריד – עובי', 0.3, 4, 0.05, '×'],
      ['mgo', 'הגריד – שקיפות', 0, 2.5, 0.05, '×'],
      ['mew', 'מפות שמורות – קו המתאר', 0.3, 4, 0.05, '×'],
      ['meo', 'מפות שמורות – מילוי', 0, 3, 0.05, '×'],
    ]],
    ['על תצלום (בהדרגה עם הסליידר)', [
      ['meso', 'מפות שמורות – מילוי', 0, 5, 0.05, '×'],
      ['mesw', 'מפות שמורות – קו המתאר', 0.3, 4, 0.05, '×'],
      ['mesL', 'מפות שמורות – בהירות', -0.6, 0.6, 0.01, ''],
      ['mfar', 'התצלום בזום הכי רחוק – בהירות', 0.4, 1.3, 0.01, '×'],
    ]],
  ];
  // רשימת המסלולים והקטגוריות (v351): גדלים, משקלים, ריפודים ורווחים – משתני `--ls-*` (ברירות המחדל ב-style.css);
  // אותו ערך בשתי התמות, חוץ מעוצמת ההדגשה. [מפתח, תווית, מינימום, מקסימום, צעד, יחידה, ברירת מחדל, משתנה]
  const LIST = [
    ['כותרת "מסלולים"', [
      ['hs', 'גודל', 12, 24, 0.5, 'px', 16, '--ls-head-s'],
      ['hw', 'משקל', 200, 800, 50, '', 600, '--ls-head-w'],
    ]],
    ['קטגוריה', [
      ['cs', 'גודל', 12, 24, 0.5, 'px', 16, '--ls-cat-s'],
      ['cw', 'משקל', 250, 800, 50, '', 250, '--ls-cat-w'],
      ['cp', 'ריפוד למעלה ולמטה', 0, 20, 1, 'px', 6, '--ls-cat-pad'],
      ['cg', 'רווח מעל', 0, 20, 1, 'px', 0, '--ls-cat-gap'],
    ]],
    // v378: קטגוריה פתוחה או מסומנת – השם מודגש
    ['קטגוריה פתוחה', [
      ['ow', 'שם – משקל', 200, 800, 50, '', 800, '--ls-cat-ow'],
      ['oc', 'שם – כמה ירוק', 0, 100, 5, '%', 100, '--ls-cat-oc'],
    ]],
    ['מסלול', [
      ['rs', 'שם – גודל', 12, 24, 0.5, 'px', 16, '--ls-row-s'],
      ['rw', 'שם – משקל', 200, 800, 50, '', 300, '--ls-row-w'],
      ['ls', 'אורך – גודל', 10, 24, 0.5, 'px', 16, '--ls-len-s'],
      ['lw', 'אורך – משקל', 200, 800, 50, '', 300, '--ls-len-w'],
      ['rp', 'ריפוד למעלה ולמטה', 0, 20, 1, 'px', 6, '--ls-pad'],
      ['rg', 'רווח בין השם לאורך', 0, 24, 1, 'px', 2, '--ls-gap'],
    ]],
    ['שורה והדגשה', [
      ['sd', 'ריפוד מהצדדים', 0, 20, 1, 'px', 6, '--ls-side'],
      ['sr', 'הדגשה – פינות', 0, 20, 1, 'px', 8, '--ls-sel-r'],
      ['sa', 'הדגשה – עוצמה בבהיר', 0, 40, 1, '%', 19, '--ls-sel-a'],
      ['sk', 'הדגשה – עוצמה בכהה', 0, 50, 1, '%', 35, '--ls-sel-ad'],
    ]],
  ];
  const LIST_ITEMS = LIST.flatMap(([, items]) => items);
  const listDef = () => Object.fromEntries(LIST_ITEMS.map(([k, , , , , , d]) => [k, d]));
  const mapDef = () => Object.fromEntries(MAP.flatMap(([, items]) => items.map(([k, , , , , u]) => [k, u === '×' ? 1 : 0])));
  const SCOPES = [['search', 'חיפוש'], ['tools', 'כלים'], ['dock', 'דוק'], ['menus', 'תפריטים']];

  // על תצלום (v276): מה שמאחורי הזכוכית נדחס לטווח צר – ניגודיות נמוכה, ואז בהיר ביום / כהה בלילה, ופחות רוויה – כך שים
  // כהה ומדבר בהיר נראים מבעד לזכוכית בגוונים קרובים, והטקסט קריא מעל כולם. בדיוק בערכים האלה כש-`--onsat` = 1, ובאמצע –
  // באופן יחסי (על המפה – כלום)
  const SAT_LIGHT = { oc: 0.4, ob: 1.5, os: 0.65, tA: 30, tH: 85, tC: 0.06, tL: 0.95 }, SAT_DARK_G = { oc: 0.4, ob: 0.45, os: 0.65, tA: 40, tH: 230, tC: 0.05, tL: 0.32 };
  const PRESETS = {
    // מה שהמשתמש בחר (11.12): ביום כמו 7.12, ועל תצלום פחות דחוס (ניגודיות 0.7, רוויה 0.9) עם גוון שמנת עדין (15%);
    // בלילה – כחלחל בהיר יותר (L 0.6) 20%, בלר 14, מה שמאחור מובהר (1.2), בלי צל; על תצלום – מעט כהה (0.88) עם גוון כחול (11%)
    // מה שהמשתמש בחר (13.12, v386): כמו 11.12, וביום – 35% (גוון 18), מה שמאחור ברוויה 0.25 ובהירות 1, קו מתאר 1 (25%, פייד 0.8),
    // צל 10% בלי מרחק, כפתורים 4% כהים, חוצצים 40%; בלילה – גוון 250 25%, קו 0.5 (19%, פייד 0.85), כפתורים 12%, חוצצים 40%,
    // ועל תצלום – בהירות 0.76, רוויה 1, גוון לזכוכית 12% בבהירות 0.4
    // ועוד באותו יום (v389): ביום על תצלום – בלי דחיסה (ניגודיות 1, בהירות 1), רוויה 1.2, וגוון לבן 60% (tC 0, tL 1, tH 84)
    // ועוד באותו יום (v394): בלילה על תצלום – ניגודיות 0.85, בהירות 0.5, וגוון כמעט בלי (5%, tC 0.125, tL 0.5)
    'ההחלטה (13.12)': {
      light: { L: 1, C: 0, H: 18, a: 35, grad: 0, blur: 12, sat: 0.25, bri: 1, rw: 1, ra: 25, rs: 1, rf: 0.8, hi: 0, la: 0, lL: 0, lC: 0.02, lH: 244,
        lr: 49, sa: 10, sb: 22, sy: 0, ca: 4, cs: 0, cr: 0, da: 40, ds: 0, oc: 1, ob: 1, os: 1.2, tA: 60, tH: 84, tC: 0, tL: 1,
        kl: 40, kt: 55, ks: 50, kg: 38, dock: 14, lb: 80 },
      dark: { L: 0.6, C: 0.05, H: 250, a: 25, grad: 0, blur: 14, sat: 1, bri: 1.2, rw: 0.5, ra: 19, rs: 1, rf: 0.85, hi: 0, la: 0, lL: 0.7, lC: 0.1, lH: 244,
        lr: 80, sa: 0, sb: 22, sy: 0, ca: 12, cs: 1, cr: 0, da: 40, ds: 1, oc: 0.85, ob: 0.5, os: 1, tA: 5, tH: 226, tC: 0.125, tL: 0.5,
        kl: 70, kt: 90, ks: 75, kg: 60, dock: 14, lb: 80 },
    },
    'ההחלטה (11.12)': {
      light: { L: 1, C: 0, H: 0, a: 40, grad: 0, blur: 12, sat: 1, bri: 1.1, rw: 0, ra: 0, rs: 1, rf: 0, hi: 0, la: 0, lL: 0, lC: 0.02, lH: 244,
        lr: 10, sa: 0, sb: 22, sy: 6, ca: 39, cs: 1, cr: 0, da: 12, ds: 0, oc: 0.7, ob: 1.5, os: 0.9, tA: 15, tH: 82, tC: 0.06, tL: 0.8,
        kl: 40, kt: 55, ks: 50, kg: 38, dock: 14, lb: 80 },
      dark: { L: 0.6, C: 0.05, H: 224, a: 20, grad: 0, blur: 14, sat: 1, bri: 1.2, rw: 0, ra: 0, rs: 1, rf: 0, hi: 0, la: 0, lL: 0.7, lC: 0.1, lH: 244,
        lr: 80, sa: 0, sb: 22, sy: 0, ca: 5, cs: 1, cr: 0, da: 20, ds: 1, oc: 1, ob: 0.88, os: 1.1, tA: 11, tH: 226, tC: 0.175, tL: 0.5,
        kl: 70, kt: 90, ks: 75, kg: 60, dock: 14, lb: 80 },
    },
    // מה שהמשתמש בחר (7.12) – המראה של כולם: ביום – לבן 40% עם בלר 12, בלי קו, בלי הברקה, בלי אור מלמעלה ובלי צל;
    // בלילה – כחלחל (L 0.5, גוון 224) 20%, צל 45%, בלי קו ובלי אור מלמעלה; על תצלום בלילה – כמעט בלי דחיסה (oc 1, ob 1.1)
    'ההחלטה (7.12)': {
      light: { L: 1, C: 0, H: 0, a: 40, grad: 0, blur: 12, sat: 1, bri: 1.1, rw: 0, ra: 0, rs: 1, rf: 0, hi: 0, la: 0, lL: 0, lC: 0.02, lH: 244,
        lr: 10, sa: 0, sb: 22, sy: 6, ca: 39, cs: 1, cr: 0, da: 12, ds: 0, oc: 0.4, ob: 1.5, os: 0.65, tA: 30, tH: 85, tC: 0.06, tL: 0.95,
        kl: 40, kt: 55, ks: 50, kg: 38, dock: 14, lb: 80 },
      dark: { L: 0.5, C: 0.05, H: 224, a: 20, grad: 0, blur: 18, sat: 1, bri: 1, rw: 0, ra: 0, rs: 1, rf: 0, hi: 0, la: 0, lL: 0.7, lC: 0.1, lH: 244,
        lr: 80, sa: 45, sb: 22, sy: 6, ca: 5, cs: 1, cr: 0, da: 20, ds: 1, oc: 1, ob: 1.1, os: 0.98, tA: 58, tH: 229, tC: 0.035, tL: 0.17,
        kl: 70, kt: 90, ks: 75, kg: 60, dock: 14, lb: 80 },
    },
    // מה שהמשתמש בחר (1.12) – המראה של כולם: ביום כמו 29.11; בלילה – לבן 10% על מה שמאחור מובהר (1.2), בלי קו, בלי אור ובלי צל
    'ההחלטה (1.12)': {
      light: { L: 1, C: 0, H: 0, a: 68, grad: 0, blur: 18, sat: 1.75, bri: 0.96, rw: 1, ra: 55, rs: 1, rf: 0.15, hi: 70,
        la: 25.5, lL: 1, lC: 0.02, lH: 244, lr: 80, sa: 16, sb: 22, sy: 6, ca: 34, cs: 1, cr: 0, da: 8, ds: 0, ...SAT_LIGHT, ...MARKS.light },
      dark: { L: 1, C: 0.04, H: 243, a: 10, grad: 0, blur: 18, sat: 1, bri: 1.2, rw: 1, ra: 0, rs: 1, rf: 0, hi: 0,
        la: 0, lL: 0.7, lC: 0.035, lH: 244, lr: 74, sa: 0, sb: 22, sy: 6, ca: 5, cs: 1, cr: 0, da: 8, ds: 1, ...SAT_DARK_G, ...MARKS.dark },
    },
    // 29.11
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
  const FIRST = 'ההחלטה (13.12)';
  const clone = (o) => JSON.parse(JSON.stringify(o));

  function load() {
    let s = null;
    try { s = JSON.parse(localStorage.getItem(KEY)); } catch { /* ignore */ }
    const def = { on: true, scope: { search: true, tools: true, dock: true, menus: true }, preset: FIRST, ...clone(PRESETS[FIRST]) };
    def.map = { light: mapDef(), dark: mapDef() }; def.mapV = 6; def.list = listDef();
    if (!s || typeof s !== 'object') return def;
    // החוצצים: v339 – לבנים (בלילה 20%); v351 – ביום כהים (שחור 12%, "במצב בהיר מן הסתם צריכים להיות כהים") –
    // מה שנשמר לפני כן מתאפס פעם אחת
    // v378: ההחלטות של 11.12 הן ברירת המחדל – נקודת ההתחלה (לאיפוס) עוברת אליהן פעם אחת
    // v386: וההחלטות של 13.12
    if (s.glassV !== 2) { s.preset = FIRST; s.glassV = 2; }
    if (s.divV !== 2) { for (const t of s.divV === 1 ? ['light'] : ['light', 'dark']) if (s[t]) { s[t].da = def[t].da; s[t].ds = def[t].ds; } s.divV = 2; }
    // ערכים שנוספו אחרי שנשמר – מהברירה
    return { ...def, ...s, scope: { ...def.scope, ...s.scope }, light: { ...def.light, ...s.light }, dark: { ...def.dark, ...s.dark },
      // ההחלטות (1.12, 7.12 – mapV 4, 11.12 – mapV 5, ו-13.12 – mapV 6) עברו לאפליקציה (TUNE_BASE ב-app.js) – ×1 = הן; מה שנשמר לפני כן מתאפס (אחרת מוכפל פעמיים)
      list: { ...listDef(), ...s.list },
      map: s.mapV === 6 ? { light: { ...mapDef(), ...s.map?.light }, dark: { ...mapDef(), ...s.map?.dark } } : def.map, mapV: 6 };
  }
  const st = load();
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(st)); } catch { /* ignore */ } };
  // הזכוכית – לפי הממשק (כהה בלילה וגם ביום על תצלום – html.ui-dark); המפה – לפי התמה
  const themeNight = () => html.classList.contains('night') || document.body?.classList.contains('night');
  const isNight = () => html.classList.contains('ui-dark') || themeNight();
  const cur = () => st[isNight() ? 'dark' : 'light'];
  const curMap = () => st.map[themeNight() ? 'dark' : 'light'];
  // המפה (app.js) מקבלת את הערכים של התמה שעל המסך, ומחילה אותם מחדש כשמשהו משתנה
  const tuneFns = [];
  const tuneNotify = () => tuneFns.forEach((f) => { try { f(); } catch (e) { console.error(e); } });
  window.DevTune = { values: () => curMap(), onChange: (f) => tuneFns.push(f) };

  // ---------- מהערכים ל-CSS ----------
  const gray = (shade, a) => `oklch(${shade} 0 0 / ${a}%)`;
  const clampA = (x) => Math.max(0, Math.min(100, x));
  // הרשימה – רק מה ששונה מברירת המחדל (אחרת – מה שב-CSS)
  function applyList() {
    for (const [k, , , , , u, d, v] of LIST_ITEMS) {
      const x = st.list[k];
      if (x === d) html.style.removeProperty(v);
      else html.style.setProperty(v, u === '%' ? String(x / 100) : u === 'px' ? x + 'px' : String(x));
    }
  }
  applyList();
  function apply() {
    { const v = cur(), d = MARKS[isNight() ? 'dark' : 'light'];
      for (const [k, n] of [['kl', 'line'], ['kt', 'tick'], ['ks', 'scale'], ['kg', 'grip']]) html.style.setProperty('--mk-' + n, String((v[k] ?? d[k]) / 100)); }
    html.classList.toggle('glass', !!st.on);
    for (const [k] of SCOPES) html.classList.toggle('g-' + k, !!st.on && !!st.scope[k]);
    if (!st.on) return;
    const v = cur();
    const col = (a) => `oklch(${v.L} ${v.C} ${v.H} / ${clampA(a)}%)`;
    // על תצלום (`--onsat`): שכבת גוון מעל מה שמאחור (בהדרגה עם הסליידר) – כדי שהזכוכית לא תיראה אפורה; עוצמה 0 = בלי
    const sdt = isNight() ? SAT_DARK_G : SAT_LIGHT, tA = v.tA ?? sdt.tA, tH = v.tH ?? sdt.tH, tC = v.tC ?? sdt.tC, tL = v.tL ?? sdt.tL;
    const tc = `oklch(${tL} ${tC} ${tH} / calc(var(--onsat, 0) * ${tA}%))`;
    const tint = tA > 0 ? `linear-gradient(${tc}, ${tc}), ` : '';
    const light = v.la > 0
      ? `linear-gradient(to bottom, oklch(${v.lL} ${v.lC} ${v.lH} / ${v.la}%), transparent ${v.lr}%) top / 100% min(100%, var(--kb, 46px)) no-repeat, `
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
    s.setProperty('--g-bg', light + tint + body(0));
    s.setProperty('--g-tip', col(v.a));
    const sd = isNight() ? SAT_DARK_G : SAT_LIGHT, oc = v.oc ?? sd.oc, ob = v.ob ?? sd.ob, os = v.os ?? sd.os;
    const k = (x) => `calc(1 + ${(x - 1).toFixed(3)} * var(--onsat, 0))`; // 1 על המפה → x על תצלום
    s.setProperty('--g-filter', `blur(${v.blur}px) saturate(calc(${v.sat} * ${k(os)})) brightness(${v.bri}) contrast(${k(oc)}) brightness(${k(ob)})`);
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
      <div class="dv-head"><b>פיתוח</b><span class="dv-tabs dv-chips"><button data-t="glass">זכוכית</button><button data-t="map">מפה</button><button data-t="list">רשימה</button><button data-t="cam">מצלמה</button></span>
        <button class="dv-move" title="למעלה / למטה">⇅</button><button class="dv-x" title="סגירה">✕</button></div>
      <label class="dv-sw"><input type="checkbox" class="dv-on"><span>זכוכית</span><i>כבוי = המראה הרגיל</i></label>
      <div class="dv-body">
        <div class="dv-line"><span class="dv-theme"></span><button class="dv-tog-theme">החלפת תמה</button></div>
        <div class="dv-line dv-chips dv-scopes"></div>
        <div class="dv-line dv-chips dv-presets"><span>התחלה מ:</span></div>
        <div class="dv-groups"></div>
        <div class="dv-groups dv-mapgroups"></div>
        <div class="dv-groups dv-listgroups"></div>
        <div class="dv-cambox"></div>
      </div>
      <div class="dv-foot"><button class="dv-lang"></button><button class="dv-reset">איפוס התמה</button><button class="dv-copy">העתקת השינויים</button></div>`;
    let tab = 'glass';
    // שפת הממשק (v413; i18n.js): הכפתור מראה לאן עוברים; החלפה = טעינה מחדש
    { const lb = panel.querySelector('.dv-lang'); let en = false; try { en = localStorage.getItem('lang') === 'en'; } catch { /* ignore */ }
      lb.textContent = en ? 'עברית' : 'English';
      lb.onclick = () => { try { if (en) localStorage.removeItem('lang'); else localStorage.setItem('lang', 'en'); } catch { /* ignore */ } location.reload(); }; }
    try { tab = localStorage.getItem('devTab') || 'glass'; } catch { /* ignore */ }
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
    const mapRows = {}, listRows = {};
    const isList = (x) => x === 'list';
    for (const [isMap, defs, box, firstOpen] of [[false, GROUPS, '.dv-groups:not(.dv-mapgroups):not(.dv-listgroups)', 'משטח'], [true, MAP, '.dv-mapgroups', 'כללי'],
      ['list', LIST, '.dv-listgroups', 'מסלול']]) for (const [title, items] of defs) {
      const g = document.createElement('details');
      g.className = 'dv-grp'; g.open = title === firstOpen;
      g.innerHTML = `<summary>${title}</summary>`;
      for (const [k, label, min, max, step, unit, dflt] of items) {
        const r = document.createElement('div');
        r.className = 'dv-row';
        r.innerHTML = `<div class="dv-lab"><span>${label}</span><output></output></div><input type="range" min="${min}" max="${max}" step="${step}">`;
        const inp = r.querySelector('input'), out = r.querySelector('output');
        // נגיעה כפולה בשורה – חזרה לברירת המחדל (במפה: כמו היום)
        if (isList(isMap)) r.querySelector('.dv-lab').ondblclick = () => { st.list[k] = dflt; save(); applyList(); sync(); };
        else if (isMap) r.querySelector('.dv-lab').ondblclick = () => { curMap()[k] = unit === '×' ? 1 : 0; save(); tuneNotify(); sync(); };
        // זזים רק מהידית: נגיעה במקום אחר על הקו לא מקפיצה את הערך (הערך חוזר מיד), וגלילת הלוח ממשיכה כרגיל
        let guard = null;
        inp.oninput = () => {
          if (guard != null) { inp.value = guard; return; }
          (isList(isMap) ? st.list : isMap ? curMap() : cur())[k] = +inp.value; out.textContent = fmt(inp.value, step) + unit; save();
          if (isList(isMap)) { applyList(); r.classList.toggle('chg', +inp.value !== dflt); } else if (isMap) tuneNotify(); else apply();
        };
        // בזמן הגרירה – הלוח כמעט נעלם (רק השורה הזו), כדי לראות את המשטחים מאחור
        inp.addEventListener('pointerdown', (e) => {
          const b = inp.getBoundingClientRect(), f = (inp.value - min) / (max - min || 1), th = 18;
          const x = getComputedStyle(inp).direction === 'rtl' ? b.right - th / 2 - f * (b.width - th) : b.left + th / 2 + f * (b.width - th);
          if (Math.abs(e.clientX - x) > 24) { guard = inp.value; return; }
          guard = null; panel.classList.add('peek'); r.classList.add('live');
        });
        const end = () => { panel.classList.remove('peek'); r.classList.remove('live'); setTimeout(() => (guard = null)); };
        inp.addEventListener('pointerup', end); inp.addEventListener('pointercancel', end); inp.addEventListener('change', end);
        (isList(isMap) ? listRows : isMap ? mapRows : rows)[k] = { inp, out, step, unit, dflt };
        g.append(r);
      }
      $(box).append(g);
    }
    for (const b of $('.dv-tabs').children) b.onclick = () => { tab = b.dataset.t; try { localStorage.setItem('devTab', tab); } catch { /* ignore */ } sync(); };

    function sync() {
      $('.dv-on').checked = !!st.on;
      panel.classList.toggle('off', !st.on);
      $('.dv-theme').textContent = 'עורכים את: ' + (isNight() ? 'כהה' : 'בהיר');
      for (const b of $('.dv-scopes').children) b.classList.toggle('on', !!st.scope[b.dataset.k]);
      const v = cur();
      for (const k in rows) { const { inp, out, step, unit } = rows[k]; inp.value = v[k]; out.textContent = fmt(v[k], step) + unit; }
      const m = curMap();
      for (const k in mapRows) {
        const { inp, out, step, unit } = mapRows[k]; inp.value = m[k]; out.textContent = fmt(m[k], step) + unit;
        inp.closest('.dv-row').classList.toggle('chg', m[k] !== (unit === '×' ? 1 : 0)); // מה ששונה – מסומן
      }
      for (const k in listRows) {
        const { inp, out, step, unit, dflt } = listRows[k]; inp.value = st.list[k]; out.textContent = fmt(st.list[k], step) + unit;
        inp.closest('.dv-row').classList.toggle('chg', st.list[k] !== dflt);
      }
      panel.dataset.tab = tab;
      $('.dv-reset').textContent = tab === 'list' ? 'איפוס הרשימה' : 'איפוס התמה';
      for (const b of $('.dv-tabs').children) b.classList.toggle('on', b.dataset.t === tab);
      // מצלמה (v362): המתג, הטוקן להעלאה והתמונות שממתינות – נבנה ב-cam.js
      if (tab === 'cam') window.Cam?.panel($('.dv-cambox'));
    }

    $('.dv-on').onchange = (e) => { st.on = e.target.checked; save(); apply(); sync(); };
    $('.dv-tog-theme').onclick = () => document.getElementById('btn-theme')?.click();
    $('.dv-x').onclick = () => { panel.hidden = true; };
    $('.dv-move').onclick = () => panel.classList.toggle('low');
    $('.dv-reset').onclick = () => {
      const t = isNight() ? 'dark' : 'light';
      if (tab === 'map') { st.map[t] = mapDef(); save(); tuneNotify(); sync(); return; }
      if (tab === 'list') { st.list = listDef(); save(); applyList(); sync(); return; }
      st[t] = clone((PRESETS[st.preset] || PRESETS[FIRST])[t]); save(); apply(); sync();
    };
    $('.dv-copy').onclick = async () => {
      // כפתור אחד (v378): כל מה ששונה מברירת המחדל, בכל הלשוניות יחד – הזכוכית (מול ההחלטה האחרונה), המפה והרשימה
      const r3 = (x) => (typeof x === 'number' ? Math.round(x * 1000) / 1000 : x);
      const diff = (o, d) => Object.fromEntries(Object.entries(o).filter(([k, x]) => x !== d[k]).map(([k, x]) => [k, r3(x)]));
      const out = {}, P = PRESETS[FIRST];
      const glass = { light: diff(st.light, P.light), dark: diff(st.dark, P.dark) };
      if (!st.on) glass.on = false;
      const sc = diff(st.scope, { search: true, tools: true, dock: true, menus: true });
      if (Object.keys(sc).length) glass.scope = sc;
      const map = { light: diff(st.map.light, mapDef()), dark: diff(st.map.dark, mapDef()) };
      const list = diff(st.list, listDef());
      const nz = (o) => Object.values(o).some((x) => typeof x !== 'object' || Object.keys(x).length);
      if (nz(glass)) out.glass = glass;
      if (nz(map)) out.map = map;
      if (Object.keys(list).length) out.list = list;
      const text = Object.keys(out).length ? 'פיתוח – השינויים שלי (רק מה ששונה):\n' + JSON.stringify(out) : 'פיתוח – אין שינויים';
      let ok = false;
      try { await navigator.clipboard.writeText(text); ok = true; } catch { /* ננסה בדרך הישנה */ }
      if (!ok) {
        const ta = document.createElement('textarea');
        ta.value = text; ta.style.cssText = 'position:fixed;opacity:0'; document.body.append(ta); ta.select();
        try { ok = document.execCommand('copy'); } catch { /* ignore */ }
        ta.remove();
      }
      const b = $('.dv-copy'); b.textContent = ok ? 'הועתק ✓' : 'לא הצליח'; setTimeout(() => { b.textContent = 'העתקת השינויים'; }, 1600);
    };
    dot.onclick = () => { panel.hidden = !panel.hidden; if (!panel.hidden) sync(); };

    // החלפת תמה (מהכפתור באפליקציה או מכאן) – הערכים של התמה החדשה
    const mo = new MutationObserver(() => { apply(); if (!panel.hidden) sync(); });
    mo.observe(document.body, { attributes: true, attributeFilter: ['class'] });
    mo.observe(html, { attributes: true, attributeFilter: ['class'] }); // ui-dark (תצלום ביום)
    apply();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', build); else build();
})();
