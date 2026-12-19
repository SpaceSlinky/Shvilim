/* שבילים – ניווט אופליין במסלולי הליכה (מפה וקטורית מ-OpenStreetMap). */
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const CARMEL = [34.94, 32.60, 35.13, 32.84]; // הכרמל, כולל שוויצריה הקטנה (מערב, דרום, מזרח, צפון)
  // עיגול מאוחד של מסלול סיפור: מספרים ברצף – "3–5"; לא ברצף (למשל 1, 2 ו-7 בתחילת מעגל) – "1·2·7" (v311; פעם "1–7" –
  // נראה כאילו כולן בפנים)
  const STORY_RUN = ['==', ['+', ['-', ['get', 'hi'], ['get', 'lo']], 1], ['get', 'point_count']];
  const STORY_LIST = ['slice', ['concat', ...Array.from({ length: 20 }, (_, k) =>
    ['case', ['==', ['%', ['floor', ['/', ['get', 'mask'], 2 ** k]], 2], 1], '·' + (k + 1), ''])], 1];
  const FONT = ['Noto Sans Regular'];
  const GLYPHS = 'https://protomaps.github.io/basemaps-assets/fonts/{fontstack}/{range}.pbf';
  const RTL_PLUGIN = 'https://unpkg.com/@mapbox/mapbox-gl-rtl-text@0.3.0/dist/mapbox-gl-rtl-text.js';

  if ('serviceWorker' in navigator) {
    // עדכון אוטומטי: כשגרסה חדשה של האפליקציה מותקנת ברקע – טוענים אותה מחדש
    const hadController = !!navigator.serviceWorker.controller;
    // גרסה חדשה – נטענת מחדש רק כשהאפליקציה ברקע (או מיד, אם כבר ברקע), כדי שחזרה אליה לא תיתקע בטעינה מחדש
    let pendingReload = false;
    const tryReload = () => {
      let nav = false;
      try { nav = !!active?.nav; } catch { /* לפני ההפעלה */ }
      if (pendingReload && document.hidden && !nav) location.reload(); // לא באמצע ניווט (ה-GPS ממשיך ברקע)
    };
    navigator.serviceWorker.addEventListener('controllerchange', () => { if (hadController) { pendingReload = true; tryReload(); } });
    document.addEventListener('visibilitychange', tryReload);
    navigator.serviceWorker.register('sw.js').then((r) => r.update()).catch(console.error);
  }
  if (typeof maplibregl === 'undefined') {
    document.body.insertAdjacentHTML('beforeend', Tx('<p style="padding:20px">יש לפתוח את האפליקציה פעם אחת עם חיבור לאינטרנט.</p>'));
    return;
  }

  // ---------- אחסון מקומי (IndexedDB) – לשמירת המסלול האחרון ----------
  const db = (() => {
    let p;
    const open = () => (p ||= new Promise((res, rej) => {
      const r = indexedDB.open('hike', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('kv');
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    }));
    const tx = async (mode, fn) => {
      const d = await open();
      return new Promise((res, rej) => {
        const t = d.transaction('kv', mode);
        const req = fn(t.objectStore('kv'));
        t.oncomplete = () => res(req && req.result);
        t.onerror = () => rej(t.error);
      });
    };
    return {
      get: (k) => tx('readonly', (s) => s.get(k)),
      set: (k, v) => tx('readwrite', (s) => s.put(v, k)),
      del: (k) => tx('readwrite', (s) => s.delete(k)),
      keys: (prefix) => tx('readonly', (s) => s.getAllKeys(IDBKeyRange.bound(prefix, prefix + '\uffff'))),
      // כל המפתחות שמתחילים ב-prefix, עם הערכים (בטרנזקציה אחת)
      range: async (prefix) => {
        const d = await open();
        return new Promise((res, rej) => {
          const t = d.transaction('kv', 'readonly'), st = t.objectStore('kv'), r = IDBKeyRange.bound(prefix, prefix + '\uffff');
          const ks = st.getAllKeys(r), vs = st.getAll(r);
          t.oncomplete = () => res(ks.result.map((k, i) => [k, vs.result[i]]));
          t.onerror = () => rej(t.error);
        });
      },
    };
  })();

  let toastTimer;
  function toast(msg, ms = 3500) {
    const t = $('toast');
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (t.hidden = true), ms);
  }

  // ---------- סגנון המפה ----------
  const k = (v) => ['==', ['get', 'k'], v];
  const road = (r) => ['all', k('road'), ['==', ['get', 'r'], r]];
  // רמות הגריד המאוחד: m = כמה ריבועים בצלע; op = עצירות [זום, שקיפות] – נכנס כשהרמה שמעליו יוצאת (פייד מוצלב)
  const GRID_LEVELS = [
    { m: 6, op: [5.8, 0, 6.6, 0.4, 8.4, 0.4, 9.2, 0] }, // 0.6° – שלוש עמודות לרוחב כל ישראל
    { m: 36, op: [3.2, 0, 4, 0.4, 5.8, 0.4, 6.6, 0] }, // v410: 3.6° – 6×6 ריבועים של 0.6°
    { m: 180, op: [3.2, 0.4, 4, 0] }, // 18° – 5×5 ריבועים של 3.6°, עד הזום הכי רחוק (כל העולם)
  ];
  const zw = (a, b) => ['interpolate', ['exponential', 1.5], ['zoom'], 11, a, 16, b];
  // כמו zw, אבל הערך בכל זום מחושב לפי המאפיינים של הקו (fn מקבל את הרוחב הבסיסי)
  const zwShared = (a, b, fn) => ['interpolate', ['exponential', 1.5], ['zoom'], 11, fn(a), 16, fn(b)];
  const SN = ['coalesce', ['get', 'sn'], 1], SI = ['coalesce', ['get', 'si'], 0], SHARED_W = 0.85, SHARED_STEP = 1.35; // רוחב כל קו, והמרחק בין קווים (פס לבן ביניהם)
  // ההזזה הצידה של קו בקטע משותף – זהה לשבילים במפה ולמסלול שעליהם. tf (0–1): בקצוות של קטע משותף ההזזה
  // עולה בהדרגה (taperSplit) – אחרת יש "מדרגה" במקום שבו הקו עובר מהאמצע לצד
  const SHARED_V = ['*', ['-', SI, ['/', ['-', SN, 1], 2]], ['coalesce', ['get', 'tf'], 1]];
  const SHARED_OFFSET = zwShared(1.5, 4.5, (w) => ['*', w * SHARED_STEP, SHARED_V]);
  // שמות על המפה: קו מתאר חד ושקוף (בלי טשטוש, בלי פס/גראד מתחת). הצבעים לפי הרקע ולא רק לפי התמה:
  // על מפה בהירה – טקסט כהה וקו בהיר; על רקע כהה (לילה, או כשהתצלום כבר שולט) – טקסט בהיר וקו כהה (applyLabels)
  // סמלים: שכבה לכל "דרגת כניסה" (ראו POI_LV) – poi-icon-<i>, parking-icon-<i>
  const POI_LAYERS = [...[0, 1, 2, 3, 4, 5].map((i) => ['poi-icon-' + i, i, false]), ...[5, 6, 7].map((i) => ['parking-icon-' + i, i, true])];
  const POI_IDS = POI_LAYERS.filter((l) => !l[2]).map((l) => l[0]), PARK_IDS = POI_LAYERS.filter((l) => l[2]).map((l) => l[0]);
  const LABELS_ALL = ['water-label', 'road-label', 'trail-label', 'poi-label', 'peak', 'place-minor', 'place-major', 'ov-city', 'ovh-place', 'world-city', 'area-label'];
  const HALO_LIGHT = 'rgba(255,255,255,.7)', HALO_DARK = 'rgba(20,24,28,.7)', HALO_W = 1.4;
  const SAT_DARK = 0.7; // מכאן (תצלום 70% מתחת למפה – satParts().under) הרקע נחשב כהה
  const halo = { 'text-halo-color': '#fff', 'text-halo-width': 1.6 };
  const empty = { type: 'FeatureCollection', features: [] };

  // דהייה לפי זום: מופיע בין z0 ל-z1 (שקיפות 0 → max). המפה המפורטת מתרוקנת בשלבים בהתרחקות
  const fade = (z0, z1, max = 1) => ['interpolate', ['linear'], ['zoom'], z0, 0, z1, max];
  // v293: שמות היישובים נכנסים כל אחד בזום משלו (rz – לפי החשיבות: עיר, עיירה, כפר; גודל; ובין שווים – מפוזר), ולא כולם
  // באותו פייד ("במכה אחת") – כמו במפות הנפוצות: החשובים קודם, והשאר אחד-אחד ככל שמתקרבים ויש מקום. לכל שם פייד קצר
  // (0.35 זום) מ-rz; בהתנגשות קודם מי שנכנס קודם (symbol-sort-key), כך ששם שעוד לא נראה לא דוחק שם שכבר נראה
  // v298 ("רואים את נקודת הטריגר… קפיצה, בעיקר בזום אאוט; טריגר מוקדם יותר וההשפעה בדיליי"): הפייד מתחיל REVEAL_LEAD
  // לפני rz ונמשך REVEAL_W (פעם 0.35 בדיוק מ-rz – בצביטה מהירה זה עבר כמעט ברגע)
  const REVEAL_W = 0.6, REVEAL_LEAD = 0.15;
  const reveal = (rz) => ['interpolate', ['linear'], ['zoom'],
    ...Array.from({ length: 35 }, (_, i) => 8.4 + i * 0.2).flatMap((z) => [+z.toFixed(1), ['max', 0, ['min', 1, ['/', ['+', ['-', +z.toFixed(1), rz], REVEAL_LEAD], REVEAL_W]]]])];
  // שמות לאורך קווים (שבילים, נחלים, רחובות) – בלי rz משלהם: פייד מה-minzoom של השכבה (פעם הופיעו/נעלמו בדיוק בו)
  // כמו reveal, לערים של מפת העולם – הן נכנסות כבר מזום 2 (world.json, rz = MIN_ZOOM של Natural Earth)
  const revealW = (rz) => ['interpolate', ['linear'], ['zoom'],
    ...Array.from({ length: 21 }, (_, i) => 1.5 + i * 0.5).flatMap((z) => [z, ['max', 0, ['min', 1, ['/', ['+', ['-', z, rz], REVEAL_LEAD], REVEAL_W]]]])];
  const fadeIn = (z0) => ['interpolate', ['linear'], ['zoom'], z0, 0, z0 + REVEAL_W, 1];
  // פיזור דטרמיניסטי בין שמות שווים (לפי אורך השם – בלי פונקציית גיבוב בביטויים): 0..1
  const spread = ['/', ['%', ['length', ['get', 'n']], 6], 5];
  // סמלים (נקודות עניין, חניונים) – גם הם בהדרגה ולא "במכה אחת" (v297): לכל סמל זום כניסה (`POI_RZ`) לפי החשיבות –
  // תצפית, מעיין, מערה, אתר/חורבה 12.5; מים לשתייה, פיקניק, חניון לילה 13; חניון 13.4 – ובלי שם עוד חצי זום אחרי,
  // ופיזור לפי אורך השם; מהכניסה הסמל מופיע בפייד (`REVEAL_W`), בגודל מלא. בהתנגשות – קודם החשובים
  const POI_RZ = ['+', ['match', ['get', 't'], ['viewpoint', 'spring', 'cave_entrance', 'attraction', 'archaeological_site', 'ruins'], 12.5, 'parking', 13.4, 13],
    ['case', ['has', 'n'], ['*', 0.3, spread], 0.5]];
  // שכבה לכל דרגת כניסה (POI_LV: rz מעוגל ל-0.2, v303), והביטויים בה לפי הזום בלבד – מחושבים במדויק בכל זום (ביטוי
  // עם תוצאה לכל ישות מחושב רק בזומים השלמים). הסדר בין השכבות – הנכנסת קודם למעלה (ממוקמת ראשונה בהתנגשות).
  // v306 ("נעזוב את זה… אפשר לחזור לפייד ללא סקייל"): בגודל מלא מההתחלה ושקיפות 0→1 לאורך REVEAL_W (מ-REVEAL_LEAD לפני
  // הכניסה). פעם (v303–v305): גדילה מ-15%/5% – בטלפון רוב הסמלים נראו נכנסים בפייד בכל זאת (פייד ההתנגשויות)
  const POI_FULL = 0.62;
  const POI_LV = (i) => 12.5 + 0.2 * i;
  const poiZ0 = (i) => POI_LV(i) - REVEAL_LEAD;
  // קופסת ההתנגשות בגודל הסמל (+3). מאריחי זום 15 (קנה מידה 100 מ' ומטה) – נקודה (ריפוד שלילי של חצי סמל): סמלים לא
  // מסתירים זה את זה, ולכן גם לא נכנסים/יוצאים בפייד של ההתנגשות כשמתקרבים (v305). לא icon-allow-overlap לפי זום – ערך
  // layout כזה לא מחושב מחדש בזמן אנימציית זום (נמדד: ב-15.5 עדיין "אסור"), והריפוד מחושב לכל אריח – יציב
  const POI_PT = -9.9;
  const POI_PAD = ['step', ['zoom'], 3, 15, POI_PT];
  const RZ_MAJOR = ['match', ['get', 't'], 'city', 10.15, 'town', 10.3, ['+', 10.6, ['*', 0.8, spread]]]; // באריחים – רק מזום 10 (vt-worker): הפייד מתחיל ב-10 בדיוק, לא באמצע (פעם עיר 9.8 – בזום אאוט נחתכה ב-10 מ-57%)
  const RZ_MINOR = ['+', 12.15, ['*', 1, spread]]; // באריחים מזום 12
  // המעטפת: מופיעה 8.5–9, נעלמת 10.3–11 (בדיוק כשהשבילים המסומנים מופיעים, 10–10.7)
  // הנקודה והשם מרחוק – מלאים עד 8.6, נעלמים עד 9.2 (בדיוק כשהמעטפת והשם בתוכה מופיעים)
  const ENV_FADE = (max) => ['interpolate', ['linear'], ['zoom'], 10.4, max, 11.2, 0]; // נשארת עוד קצת (פעם 9.6–10.4)
  const FADES = { // שכבה: [מתחיל להופיע, מלא] – מיד אחרי השבילים המסומנים, כל שכבה 0.2 זום אחרי הקודמת
    // v393: אותן הדרגות, 0.8 זום מוקדם יותר (פעם 9.2–10.6) – השבילים המסומנים יחד עם הגריד של המשבצות (8.4)
    'trail-casing': [8.4, 9], trail: [8.4, 9], // השבילים המסומנים – ראשונים, כבר כשרואים כמה משבצות
    track: [8.6, 9.2], bike: [8.6, 9.2], 'path-bike': [8.6, 9.2],
    water: [8.8, 9.4], 'medium-casing': [8.8, 9.4], medium: [8.8, 9.4], 'major-casing': [8.8, 9.4], major: [8.8, 9.4],
    path: [9, 9.6],
    'minor-casing': [9.2, 9.8], minor: [9.2, 9.8],
  };
  const style = {
    version: 8,
    transition: { duration: 0, delay: 0 }, // החלפת בהיר/כהה ושינויי צבע – מיד
    glyphs: GLYPHS,
    sources: {
      osm: { type: 'geojson', data: empty, attribution: '© OpenStreetMap', tolerance: 0.3 },
      route: { type: 'geojson', data: empty },
      dim: { type: 'geojson', data: { type: 'Feature', properties: {},
        geometry: { type: 'Polygon', coordinates: [[[-180, -85], [180, -85], [180, 85], [-180, 85], [-180, -85]]] } } },
      wpts: { type: 'geojson', data: empty },
      devs: { type: 'geojson', data: empty },
      // נקודות צמודות מתאחדות לעיגול אחד ("2–3", ולא ברצף – "1·2·7"); s – נבחרת, d – כבר עברת (בניווט);
      // mask – אילו מספרים בעיגול (ביט לכל נקודה)
      park: { type: 'geojson', data: empty }, // חניה של מסלול סיפור (story.park)
      story: { type: 'geojson', data: empty, cluster: true, clusterRadius: 24, clusterMaxZoom: 17,
        clusterProperties: { lo: ['min', ['get', 'n']], hi: ['max', ['get', 'n']], sel: ['max', ['get', 's']], done: ['min', ['get', 'd']],
          mask: ['+', ['^', 2, ['-', ['get', 'n'], 1]]] } },
      acc: { type: 'geojson', data: empty },
      // רקעים אונליין (דורשים אינטרנט)
      // תצלום אוויר: דרך esrifb:// – איפה שיש רזולוציה גבוהה מציגים אותה; איפה ש-Esri מחזיר תמונת
      // "Map data not yet available" – מגדילים את החלק המתאים מהרמה הקודמת שיש בה צילום (מפוקסל, אבל אמיתי)
      sat: { type: 'raster', tileSize: 256, maxzoom: 19, attribution: 'Imagery © Esri', tiles: ['esrifb://{z}/{y}/{x}'] },
      overview: { type: 'geojson', data: empty }, // israel.json – כל הארץ, רק בזום רחוק
      // v407: מפת העולם (world/, Natural Earth – נשמרת בטלפון פעם אחת): ים, אגמים וגבולות – נטענים ישר ב-Worker של המפה
      // (בלי לעבור בדף); והערים – בלי אלה שבתוך מפה שהורדה
      world: { type: 'geojson', data: 'world/sea-2.json' },
      'world-cities': { type: 'geojson', data: empty },
      'areas-env': { type: 'geojson', data: empty }, // מעטפת האזורים שהורדו (updateEnvelope)
      'dl-grid': { type: 'geojson', data: empty }, // ריבועי ההורדה שעוד חסרים (checkArea)
      'areas-del': { type: 'geojson', data: empty }, // מפות שמורות: האזורים שהורדו, כשרואים את כל הארץ (renderAreasMap)
      'dl-prog': { type: 'geojson', data: empty }, // ההתקדמות: חלק המשבצת שיורדת שכבר "התמלא" בירוק (מלמטה)
      'dl-tap': { type: 'geojson', data: empty }, // משבצות שנבחרו להורדה / בתור – placeDlHere
      'dl-grid-c': { type: 'geojson', data: empty }, // הגריד המאוחד (2×2, 4×4, 8×8 ריבועים) – כך שבכל זום יש גריד על המפה
      scrub: { type: 'geojson', data: empty },
      walked: { type: 'geojson', data: empty },
    },
    layers: [
      { id: 'bg', type: 'background', paint: { 'background-color': '#e6e1d1' } },
      // תצלום אוויר מתחת למפה – במקום הרקע (חצי העליון של הסליידר)
      { id: 'base-sat', type: 'raster', source: 'sat', layout: { visibility: 'none' }, paint: { 'raster-fade-duration': 150, 'raster-opacity': 0 } },
      // מפה כללית של כל הארץ (israel.json, מגיעה עם האפליקציה). הים, מפרץ אילת, הכנרת וים המלח – בכל זום (במפות האזורים
      // אין ים); קו חוף, גבול ושמות יישובים (בלי כבישים). הכול בין שתי שכבות התצלום – הסליידר עובד עליהן כמו על השבילים
      { id: 'world-sea', type: 'fill', source: 'world', filter: k('w'), paint: { 'fill-color': '#aad3df', 'fill-antialias': false } },
      { id: 'ov-sea', type: 'fill', source: 'overview', filter: k('w'), paint: { 'fill-color': '#aad3df' } },
      { id: 'world-border', type: 'line', source: 'world', filter: k('b'), layout: { 'line-join': 'round' },
        paint: { 'line-color': '#7a6f80', 'line-width': ['interpolate', ['linear'], ['zoom'], 3, 0.6, 9, 1.1], 'line-opacity': 0.45 } },
      { id: 'ov-coast', type: 'line', source: 'overview', maxzoom: 10, filter: k('c'), paint: { 'line-color': '#7fa7c9', 'line-width': 1.2 } },
      // קו הגבול – רציף וברור (קו המתאר של הארץ)
      { id: 'ov-border', type: 'line', source: 'overview', maxzoom: 10, filter: k('b'), layout: { 'line-join': 'round' },
        paint: { 'line-color': '#7a6f80', 'line-width': ['interpolate', ['linear'], ['zoom'], 6, 1, 12, 1.6], 'line-opacity': 0.6 } }, // דק ומעט שקוף (פעם 1.4–2.2 מלא – "חזק מדי")
      // מעטפת המפות שהורדו (זום בינוני): כשהשבילים דוהים בהתרחקות – נשאר קו סביב האזורים השמורים (איחוד, בלי קווים
      // פנימיים), עם גוון קל ושם; בהתרחקות נוספת גם היא נעלמת (ובהתקרבות – מתחלפת בשבילים עצמם)
      // המפות שהורדו – משבצות ירוקות בכל זום (מרחוק מילוי חזק יותר), ונעלמות כשהשבילים עצמם מופיעים; בלי שמות
      { id: 'env-fill', type: 'fill', source: 'areas-env', filter: ['==', ['geometry-type'], 'Polygon'], maxzoom: 11.3,
        paint: { 'fill-color': '#2e7d4f', 'fill-antialias': false, 'fill-opacity': ['interpolate', ['linear'], ['zoom'], 7, 0.45, 9, 0.15, 10.4, 0.08, 11.2, 0] } },
      // הגריד בתוך המפות השמורות – אותו קו מקווקו ואותו פייד כמו הגריד בשאר המפה (dl-grid: 8.4–9.2), בירוק; נעלם עם המשבצות
      { id: 'env-grid', type: 'line', source: 'areas-env', filter: ['all', ['==', ['geometry-type'], 'LineString'], ['has', 'g']], minzoom: 8.2, maxzoom: 11.3,
        paint: { 'line-color': '#2e7d4f', 'line-width': 0.6, 'line-dasharray': [4, 4], 'line-opacity': ['interpolate', ['linear'], ['zoom'], 8.4, 0, 9.2, 0.6, 10.4, 0.6, 11.2, 0] } },
      { id: 'env-line', type: 'line', source: 'areas-env', filter: ['all', ['==', ['geometry-type'], 'LineString'], ['!', ['has', 'g']]], maxzoom: 11.3,
        layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': '#2e7d4f', 'line-width': 0.6, 'line-opacity': ENV_FADE(0.9) } },
      { id: 'ad-fill', type: 'fill', source: 'areas-del', filter: ['==', ['geometry-type'], 'Polygon'], paint: { 'fill-color': ['case', ['==', ['get', 'dl'], 1], '#90caf9', ['==', ['get', 'sel'], 1], '#c62828', '#2e7d4f'], 'fill-opacity': ['case', ['==', ['get', 'sel'], 1], 0.14, 0.06] } },
      { id: 'ad-line', type: 'line', source: 'areas-del', filter: ['==', ['geometry-type'], 'Polygon'], paint: { 'line-color': ['case', ['==', ['get', 'dl'], 1], '#64b5f6', ['==', ['get', 'sel'], 1], '#e53935', '#2e7d4f'], 'line-width': ['case', ['==', ['get', 'sel'], 1], 1.6, 0.6] } },
      // הגריד תמיד על המפה וידוע מראש (buildGrids – לא מתעדכן בזום ובתנועה): מרחוק – 0.6°, ומזום ~8.4 הוא מתחלף
      // בפייד בריבועי ההורדה הרגילים (רק החסרים)
      { id: 'dl-grid', type: 'line', source: 'dl-grid', minzoom: 8.2,
        paint: { 'line-color': '#6b6470', 'line-width': 0.6, 'line-dasharray': [4, 4], 'line-opacity': ['interpolate', ['linear'], ['zoom'], 8.4, 0, 9.2, 0.4] } },
      // משבצות שנבחרו להורדה – לבנות; זו שיורדת עכשיו – לבנה עם "בהורדה", שאחריה בתור – רק קו מתאר עם "ממתין"
      // (פעם: הבהוב – "נראה לא טוב")
      { id: 'dl-prog-fill', type: 'fill', source: 'dl-prog', paint: { 'fill-color': '#2e7d4f', 'fill-opacity': 0.35 } },
      { id: 'dl-tap-fill', type: 'fill', source: 'dl-tap', filter: ['==', ['geometry-type'], 'Polygon'],
        paint: { 'fill-color': '#ffffff', 'fill-opacity': 0.12 } },
      { id: 'dl-tap-line', type: 'line', source: 'dl-tap', filter: ['==', ['geometry-type'], 'Polygon'], paint: { 'line-color': '#ffffff', 'line-width': 0.6 } },
      { id: 'dl-busy-label', type: 'symbol', source: 'dl-tap', filter: ['==', ['geometry-type'], 'Point'], minzoom: 8.4,
        layout: { 'text-field': ['case', ['==', ['get', 'q'], 1], '', Tx('ממתין')], 'text-font': FONT, 'text-size': 13, 'text-allow-overlap': true },
        paint: { 'text-color': '#2b3035', 'text-halo-color': 'rgba(255,255,255,.7)', 'text-halo-width': 1 } },
      ...GRID_LEVELS.map(({ m, op }) => ({ id: 'dl-grid-' + m, type: 'line', source: 'dl-grid-c', filter: ['==', ['get', 'm'], m], maxzoom: 9.4,
        paint: { 'line-color': '#6b6470', 'line-width': 0.6, 'line-dasharray': [4, 4], 'line-opacity': ['interpolate', ['linear'], ['zoom'], ...op] } })),
      { id: 'water', type: 'line', source: 'osm', filter: k('water'),
        paint: { 'line-color': '#5aa9e6', 'line-width': zw(0.35, 1.3), 'line-opacity': 0.85 } },
      // דרכים
      { id: 'major-casing', type: 'line', source: 'osm', filter: road('major'), layout: { 'line-join': 'round' },
        paint: { 'line-color': '#b8742a', 'line-width': zw(2, 9) } },
      { id: 'medium-casing', type: 'line', source: 'osm', filter: road('medium'), layout: { 'line-join': 'round' },
        paint: { 'line-color': '#c4a03a', 'line-width': zw(1.5, 7) } },
      { id: 'minor-casing', type: 'line', source: 'osm', filter: road('minor'), minzoom: 12, layout: { 'line-join': 'round' },
        paint: { 'line-color': '#b5b5b5', 'line-width': zw(1, 5.5) } },
      { id: 'minor', type: 'line', source: 'osm', filter: road('minor'), minzoom: 12, layout: { 'line-join': 'round' },
        paint: { 'line-color': '#ffffff', 'line-width': zw(0.5, 4) } },
      { id: 'medium', type: 'line', source: 'osm', filter: road('medium'), layout: { 'line-join': 'round' },
        paint: { 'line-color': '#ffe38f', 'line-width': zw(0.8, 5.5) } },
      { id: 'major', type: 'line', source: 'osm', filter: road('major'), layout: { 'line-join': 'round' },
        paint: { 'line-color': '#f7a656', 'line-width': zw(1.2, 7) } },
      { id: 'track', type: 'line', source: 'osm', filter: road('track'), minzoom: 11,
        paint: { 'line-color': '#8b6b3e', 'line-width': zw(0.8, 2.4), 'line-dasharray': [3, 1.5] } },
      // שביל לאופניים בלבד (סינגל) – כתום, כדי שיהיה ברור שלא נכנסים אליו ברגל
      { id: 'path', type: 'line', source: 'osm', filter: ['all', road('path'), ['!=', ['get', 'b'], 1]], minzoom: 12,
        paint: { 'line-color': '#4a3d30', 'line-width': zw(0.6, 1.8), 'line-dasharray': [2, 1.5] } },
      { id: 'path-bike', type: 'line', source: 'osm', filter: ['all', road('path'), ['==', ['get', 'b'], 1]], minzoom: 10.3,
        paint: { 'line-color': '#f57c00', 'line-width': zw(0.6, 1.8), 'line-dasharray': [2, 1.5] } },
      // שבילי אופניים (מסלולי MTB)
      { id: 'bike', type: 'line', source: 'osm', filter: k('bike'), minzoom: 11, layout: { 'line-join': 'round', visibility: 'none' },
        paint: { 'line-color': '#ff6d00', 'line-width': zw(1, 3), 'line-dasharray': [2, 1.2], 'line-opacity': 0.9 } },
      // שבילים מסומנים
      // קטע משותף לכמה שבילים (sn = כמה, si = מספר הקו): קווים צמודים זה לזה, כמו הסימון על הסלעים
      { id: 'trail-casing', type: 'line', source: 'osm', filter: k('trail'), layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: { 'line-color': ['case', ['==', ['get', 'c'], '#ffffff'], '#3a3a3a', '#ffffff'],
          // לכל קו מסגרת משלו (במקום מסגרת רחבה אחת) – כך גם שביל לבן נראה, עם המסגרת הכהה שלו
          'line-opacity': 0.85, 'line-width': zwShared(2.8, 7.5, (w) => ['*', w, ['case', ['>', SN, 1], SHARED_W, 1]]),
          'line-offset': SHARED_OFFSET } },
      { id: 'trail', type: 'line', source: 'osm', filter: k('trail'), layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: { 'line-color': ['get', 'c'], 'line-width': zwShared(1.5, 4.5, (w) => ['*', w, ['case', ['>', SN, 1], SHARED_W, 1]]),
          'line-offset': SHARED_OFFSET } },
      // תוויות
      { id: 'water-label', type: 'symbol', source: 'osm', filter: ['all', k('water'), ['has', 'n']], minzoom: 13,
        layout: { 'symbol-placement': 'line', 'text-field': ['get', 'n'], 'text-font': FONT, 'text-size': 12, 'symbol-spacing': 300 },
        paint: { 'text-color': '#2a74b5', 'text-opacity': fadeIn(13), ...halo } },
      { id: 'road-label', type: 'symbol', source: 'osm', filter: ['all', k('road'), ['has', 'n']], minzoom: 14,
        layout: { 'symbol-placement': 'line', 'text-field': ['get', 'n'], 'text-font': FONT, 'text-size': 12, 'symbol-spacing': 350 },
        paint: { 'text-color': '#555', 'text-opacity': fadeIn(14), ...halo } },
      { id: 'trail-label', type: 'symbol', source: 'osm', filter: ['all', k('trail'), ['has', 'n']], minzoom: 13,
        layout: { 'symbol-placement': 'line', 'text-field': ['get', 'n'], 'text-font': FONT, 'text-size': 13,
          'symbol-spacing': 400, 'text-offset': [0, -1.1] },
        paint: { 'text-color': '#222', 'text-opacity': fadeIn(13), ...halo } },
      // סמל והשם שלו – סמל אחד (v300): פעם שתי שכבות, והשם (שמוקם קודם) "דחק" את הסמל שלו כשהסמל גדל בזום –
      // הסמל נעלם והופיע באותו מקום. השם – מזום 14 (אריח 14), אופציונלי: אין לו מקום – הסמל נשאר בלעדיו
      // שמות הסמלים – שכבה משלהם, מתחת לשכבות הסמלים, כך שממוקמים אחריהם: שם אף פעם לא דוחק סמל (v300 – שם בשכבה שמעל
      // דחק את הסמל שלו; v302 – שם באותו סמל שלא תופס מקום – שמות נכתבו זה על זה), ושמות לא חופפים זה לזה
      { id: 'poi-label', type: 'symbol', source: 'osm', filter: ['all', k('poi'), ['has', 'n'], ['!=', ['get', 't'], 'peak']], minzoom: 14,
        layout: { 'text-field': ['get', 'n'], 'text-font': FONT, 'text-size': 12, 'text-anchor': 'top', 'text-offset': [0, 1.4],
          'text-max-width': 8, 'symbol-sort-key': POI_RZ },
        paint: { 'text-color': '#333', 'text-opacity': reveal(['+', 14.15, ['*', 0.6, ['-', POI_RZ, 12.5]]]), ...halo } },
      ...POI_LAYERS.slice().sort((x, y) => y[1] - x[1]).map(([id, i, park]) => {
        const z0 = poiZ0(i);
        return { id, type: 'symbol', source: 'osm', minzoom: Math.max(12.3, z0),
          filter: ['all', k('poi'), park ? ['==', ['get', 't'], 'parking'] : ['all', ['!=', ['get', 't'], 'peak'], ['!=', ['get', 't'], 'parking']],
            ['==', ['round', ['/', ['-', POI_RZ, 12.5], 0.2]], i]],
          layout: { 'icon-image': park ? 'poi-parking' : ['concat', 'poi-', ['get', 't']],
            'icon-size': POI_FULL, 'symbol-sort-key': POI_RZ, 'icon-padding': POI_PAD },
          paint: { 'icon-opacity': ['interpolate', ['linear'], ['zoom'], z0, 0, z0 + REVEAL_W, 1] } };
      }),
      { id: 'peak', type: 'symbol', source: 'osm', filter: ['all', k('poi'), ['==', ['get', 't'], 'peak']], minzoom: 12,
        layout: { 'text-field': ['concat', '▲', ['case', ['has', 'n'], ['concat', '\n', ['get', 'n']], ''],
          ['case', ['has', 'e'], ['concat', '\n', ['to-string', ['get', 'e']]], '']],
          'text-font': FONT, 'text-size': 12, 'text-anchor': 'top', 'text-offset': [0, -0.6], 'text-max-width': 8 },
        paint: { 'text-color': '#6d4c2f', 'text-opacity': reveal(['+', 12.15, ['case', ['has', 'n'], ['*', 0.3, spread], 0.6]]), ...halo } },
      { id: 'place-minor', type: 'symbol', source: 'osm', minzoom: 12,
        filter: ['all', k('place'), ['!', ['in', ['get', 't'], ['literal', ['city', 'town', 'village']]]]],
        layout: { 'text-field': ['get', 'n'], 'text-font': FONT, 'text-max-width': 8, 'text-padding': 5, 'text-size': 13, 'symbol-sort-key': RZ_MINOR },
        paint: { 'text-color': '#444', 'text-halo-color': '#fff', 'text-halo-width': 2, 'text-opacity': reveal(RZ_MINOR) } },
      // שמות: בזום רחוק – רק ערים מרכזיות (m, ~24 לכל הארץ, להתמצאות), ולא בתוך אזור שהורד (שם – רק שם האזור);
      // מקרוב (11+) מחוץ לאזורים – כל היישובים. כל יישוב אחר – בחיפוש. הגדולים קודמים בהתנגשות (symbol-sort-key)
      { id: 'world-city', type: 'symbol', source: 'world-cities',
        layout: { 'text-field': ['get', 'n'], 'text-font': FONT, 'text-max-width': 8, 'text-padding': 5,
          'text-size': ['step', ['get', 'pop'], 12.5, 300000, 13, 1500000, 13.5], 'symbol-sort-key': ['-', 0, ['get', 'pop']] },
        paint: { 'text-color': '#222', 'text-halo-color': '#fff', 'text-halo-width': 1.6, 'text-opacity': revealW(['get', 'rz']) } },
      { id: 'ov-city', type: 'symbol', source: 'ov-cities', maxzoom: 11,
        layout: { 'text-field': ['get', 'n'], 'text-font': FONT, 'text-max-width': 8, 'text-padding': 5, 'text-size': 13.5,
          'symbol-sort-key': ['-', 0, ['coalesce', ['get', 'pop'], 0]] },
        paint: { 'text-color': '#222', 'text-halo-color': '#fff', 'text-halo-width': 1.6 } },
      // כל יישוב נכנס בזום משלו (rz, sk – updateOverviewHi); ערים מרכזיות – מלא מיד (ממשיכות את ov-city)
      { id: 'ovh-place', type: 'symbol', source: 'overview-hi', minzoom: 8.6, filter: k('p'),
        layout: { 'text-field': ['get', 'n'], 'text-font': FONT, 'text-max-width': 8, 'text-padding': 5,
          'text-size': ['case', ['has', 'm'], 13.5, ['match', ['get', 'r'], 1, 13.5, 2, 13, 12.5]], 'symbol-sort-key': ['get', 'sk'] },
        paint: { 'text-color': '#222', 'text-halo-color': '#fff', 'text-halo-width': 1.6, 'text-opacity': reveal(['get', 'rz']) } },
      { id: 'place-major', type: 'symbol', source: 'osm', minzoom: 9.6,
        filter: ['all', k('place'), ['in', ['get', 't'], ['literal', ['city', 'town', 'village']]]],
        layout: { 'text-field': ['get', 'n'], 'text-font': FONT, 'text-max-width': 8, 'text-padding': 5,
          'text-size': ['match', ['get', 't'], ['city', 'town'], 17, 15], 'symbol-sort-key': RZ_MAJOR },
        paint: { 'text-color': '#222', 'text-halo-color': '#fff', 'text-halo-width': 2, 'text-opacity': reveal(RZ_MAJOR) } },
      // תצלום אוויר מעל כל המפה (חצי התחתון של הסליידר); המסלול, הנקודות והמיקום – מעליו
      { id: 'sat-top', type: 'raster', source: 'sat', layout: { visibility: 'none' }, paint: { 'raster-fade-duration': 150, 'raster-opacity': 0 } },
      // מסלול פעיל: המפה מתחתיו דוהה, והמסלול מצויר בצבעי השבילים עם מסגרת לבנה (בלי קו מתאר כהה)
      { id: 'dim', type: 'fill', source: 'dim', layout: { visibility: 'none' }, paint: { 'fill-color': '#e6e1d1', 'fill-opacity': 0.55 } },
      // בניווט, מה שכבר הלכת (w) – קו מעט דק יותר בצבע השביל עצמו, אטום (v419, "צריך לשמור על צבע השביל בכל רגע"; ב-v418 – 75% שקיפות, והצבע נראה דהוי), בלי המסגרת (v418, "סימון המסלולים צריך להיות בצבע שלהם בפועל";
      // פעם – קו בצבע הרקע מעל החלק שעברת, והוא נראה לבן/אפור)
      { id: 'route-casing', type: 'line', source: 'route', filter: ['all', ['==', ['geometry-type'], 'LineString'], ['!', ['has', 'w']]],
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: { 'line-color': ['case', ['==', ['get', 'c'], '#ffffff'], '#3a3a3a', '#ffffff'], 'line-width': zw(4, 8.5), 'line-offset': SHARED_OFFSET } },
      { id: 'route-line', type: 'line', source: 'route', filter: ['==', '$type', 'LineString'],
        layout: { 'line-join': 'round', 'line-cap': 'round', 'line-sort-key': ['case', ['has', 'w'], 0, 1] },
        // שביל לבן – אפור בהיר עם מסגרת כהה; בהדגשה (גרירה על הגרף) – לבן מלא עם מסגרת לבנה
        paint: { 'line-color': ['case', ['==', ['get', 'c'], '#ffffff'], '#d3d6d9', ['coalesce', ['get', 'c'], '#d4148f']],
          'line-width': ['interpolate', ['exponential', 1.5], ['zoom'], 11, ['case', ['has', 'w'], 1.9, 2.4], 16, ['case', ['has', 'w'], 4, 5]], 'line-offset': SHARED_OFFSET,
          'line-dasharray': ['case', ['==', ['get', 'h'], 'free'], ['literal', [1, 1]], ['literal', [1, 0]]] } },
      // מה שכבר הלכת: קו בצבע הרקע מעל המסלול, כך שהחלק הזה נראה דהוי
      { id: 'route-walked', type: 'line', source: 'walked', layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: { 'line-color': '#ffffff', 'line-opacity': 0.65, 'line-width': zw(4, 8.5), 'line-offset': SHARED_OFFSET } },
      // טווח בגרף (v328, "רק חלק מהמסלול"): המפה מעומעמת כמו בשלב "רק המסלול" (dim ב-FOCUS_DIM), והמסלול שמחוץ לטווח
      // דוהה באותה מידה – קו בצבע העמעום מעליו; המסלול שבטווח – כמו שהוא. (פעם, v327: הילה שקופה לאורך הטווח – "לא נראה טוב")
      { id: 'scrub-out', type: 'line', source: 'scrub', filter: ['==', ['get', 'k'], 'out'], layout: { 'line-join': 'round', 'line-cap': 'butt' },
        paint: { 'line-color': '#e6e1d1', 'line-opacity': 0.82, 'line-width': zw(4.5, 9), 'line-offset': SHARED_OFFSET } },
      // נקודות המסלול
      { id: 'route-ends', type: 'circle', source: 'route', filter: ['==', '$type', 'Point'],
        paint: { 'circle-radius': 5.5, 'circle-stroke-width': 2, 'circle-stroke-color': '#fff',
          'circle-color': ['match', ['get', 'kind'], 'start', '#1a9b3c', '#c62828'] } },
      // הסטיות מהמסלול שנשמרו מניווט (v375) – קו מקווקו כתום; והמקומות שקיבלו שם – נקודה כתומה עם השם
      { id: 'devs-line', type: 'line', source: 'devs', layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': '#e65100', 'line-width': zw(2, 3.5), 'line-dasharray': [1.6, 1.4], 'line-opacity': ['case', ['==', ['get', 'cur'], 0], 0.3, 0.9] } },
      { id: 'wpts', type: 'circle', source: 'wpts',
        paint: { 'circle-radius': 6, 'circle-color': '#f39c12', 'circle-stroke-width': 2, 'circle-stroke-color': '#fff' } },
      { id: 'wpts-label', type: 'symbol', source: 'wpts', filter: ['has', 'name'],
        layout: { 'text-field': ['get', 'name'], 'text-font': FONT, 'text-size': 13, 'text-offset': [0, 1.1], 'text-anchor': 'top', 'text-optional': true, 'text-max-width': 9 },
        paint: { 'text-color': '#1d2227', 'text-halo-color': 'rgba(255,255,255,.85)', 'text-halo-width': 1.4 } },
      // מסלול סיפור: נקודות ממוספרות לאורך המסלול (הנבחרת – כתומה וגדולה); המספר – בכל זום (v310, "תמיד צריכים
      // להופיע מספרי הנקודות"; פעם: מרחוק נקודות קטנות בלי מספר, מספר מזום 13); צמודות – עיגול אחד "2–3"
      // איפה מחנים (v312) – סמל החניה הרגיל, מתחת לנקודות הסיפור
      { id: 'story-park', type: 'symbol', source: 'park',
        layout: { 'icon-image': 'poi-parking', 'icon-size': 0.62, 'icon-allow-overlap': true, 'icon-ignore-placement': true } },
      { id: 'story-pt', type: 'circle', source: 'story',
        paint: { 'circle-radius': ['case', ['has', 'point_count'], ['max', ['case', ['==', ['get', 'sel'], 1], 13, 12], ['case', STORY_RUN, 0, ['*', 5, ['get', 'point_count']]]],
            ['==', ['get', 's'], 1], 13, 10.5],
          'circle-color': ['case', ['==', ['coalesce', ['get', 'sel'], ['get', 's']], 1], '#e65100', '#1f5f3a'],
          'circle-opacity': ['case', ['==', ['coalesce', ['get', 'done'], ['get', 'd']], 1], 0.45, 1],
          'circle-stroke-width': 2, 'circle-stroke-color': '#ffffff',
          'circle-stroke-opacity': ['case', ['==', ['coalesce', ['get', 'done'], ['get', 'd']], 1], 0.45, 1] } },
      { id: 'story-num', type: 'symbol', source: 'story',
        layout: { 'text-field': ['case', ['!', ['has', 'point_count']], ['to-string', ['get', 'n']],
            STORY_RUN, ['concat', ['to-string', ['get', 'lo']], '–', ['to-string', ['get', 'hi']]], STORY_LIST],
          'text-font': FONT, 'text-size': ['case', ['has', 'point_count'], 10.5, 11.5], 'text-allow-overlap': true, 'text-ignore-placement': true },
        paint: { 'text-color': '#ffffff' } },
      // האצבע על הגרף: הקטע המסומן – רצועה מלאה בצבע השביל לכל הרוחב (בלי מסגרת לבנה; שביל לבן – לבן עם קו מתאר כהה דק),
      // ושאר המסלול דוהה בינתיים (SCRUB_FADE);
      // אצבע אחת – שברון לבן בקצה שזז עם האצבע, בכיוון ההליכה; שתי אצבעות – שני קווים לבנים ניצבים בקצוות הטווח
      { id: 'scrub-glow-casing', type: 'line', source: 'scrub', filter: ['==', ['get', 'k'], 'hl'], layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': ['case', ['==', ['get', 'c'], '#ffffff'], '#3a3a3a', ['coalesce', ['get', 'c'], '#d4148f']], 'line-width': zw(4, 8.5), 'line-offset': SHARED_OFFSET } },
      { id: 'scrub-glow', type: 'line', source: 'scrub', filter: ['==', ['get', 'k'], 'hl'], layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': ['case', ['==', ['get', 'c'], '#ffffff'], '#ffffff', ['coalesce', ['get', 'c'], '#d4148f']],
          'line-width': ['interpolate', ['exponential', 1.5], ['zoom'], 11, ['case', ['==', ['get', 'c'], '#ffffff'], 2.8, 4], 16, ['case', ['==', ['get', 'c'], '#ffffff'], 6.6, 8.5]],
          'line-offset': SHARED_OFFSET } },
      // קצוות הטווח – עיגולים כמו הידיות בגרף (v327; פעם קווים לבנים ניצבים – "scrub-tick")
      { id: 'scrub-end', type: 'circle', source: 'scrub', filter: ['==', ['get', 'k'], 'end'],
        paint: { 'circle-radius': 7, 'circle-color': '#f4f5f6', 'circle-stroke-width': 2, 'circle-stroke-color': '#1d2227' } },
      { id: 'scrub-mark', type: 'symbol', source: 'scrub', filter: ['all', ['==', ['geometry-type'], 'Point'], ['!=', ['get', 'k'], 'end']],
        layout: { 'icon-image': ['get', 'k'], 'icon-rotate': ['get', 'rot'], 'icon-rotation-alignment': 'map',
          'icon-allow-overlap': true, 'icon-ignore-placement': true } },
      { id: 'acc', type: 'fill', source: 'acc',
        paint: { 'fill-color': '#1e88e5', 'fill-opacity': 0.12, 'fill-outline-color': '#1e88e5' } },
    ],
  };
  // המפה הכללית מעבר לזום 10: איפה שאין מפה שמורה היא ממשיכה להופיע (אחרת – מסך ריק), מתוך עותק שממנו נחתכו
  // האזורים השמורים (overview-hi, `updateOverviewHi`) – שם יש מפה מפורטת, וכבישים מפושטים היו מצוירים כפולים לידה
  style.sources['overview-hi'] = { type: 'geojson', data: empty };
  style.sources['ov-cities'] = { type: 'geojson', data: empty };
  // המפות שהורדו – אריחים וקטוריים שנבנו בטלפון (vt-worker.js) ונשמרו; המפה מבקשת svt://z/x/y (למטה)
  style.sources.osm = { type: 'vector', tiles: ['svt://{z}/{x}/{y}'], minzoom: 8, maxzoom: 14, attribution: '© OpenStreetMap' };
  for (const l of style.layers) if (l.source === 'osm') l['source-layer'] = 'osm';
  for (const l of style.layers) {
    const f = FADES[l.id];
    if (!f) continue;
    l.minzoom = f[0];
    l.paint['line-opacity'] = fade(f[0], f[1], typeof l.paint['line-opacity'] === 'number' ? l.paint['line-opacity'] : 1);
  }
  // המשבצות שבחירה/הורדה/מחיקה והכיתוב שלהן – מעל הכל (מעל השבילים, השמות, התצלום והמסלול)
  { const TOP = new Set(['ad-fill', 'ad-line', 'dl-prog-fill', 'dl-tap-fill', 'dl-tap-line', 'dl-busy-label']);
    style.layers = [...style.layers.filter((l) => !TOP.has(l.id)), ...style.layers.filter((l) => TOP.has(l.id))]; }
  for (const l of style.layers) {
    if (!LABELS_ALL.includes(l.id)) continue;
    Object.assign(l.paint, { 'text-halo-width': HALO_W, 'text-halo-blur': 0, 'text-halo-color': HALO_LIGHT }); // בלילה – THEME למטה
  }
  // המשבצות שהורדו (ירוק) – מעל התצלום העליון, כך שרואים אותן גם ב"רק תצלום" (ממילא נעלמות בזום אין)
  { const ENV = new Set(['env-fill', 'env-grid', 'env-line']);
    const env = style.layers.filter((l) => ENV.has(l.id)), rest = style.layers.filter((l) => !ENV.has(l.id));
    const i = rest.findIndex((l) => l.id === 'sat-top') + 1;
    // וגם שמות היישובים – נשארים גם ב"רק תצלום"; הסדר ביניהם נשמר
    const PLACES = new Set(['place-minor', 'place-major', 'world-city', 'ov-city', 'ovh-place']);
    // והגריד של המשבצות (dl-grid, dl-grid-*) – מתחת למשבצות שהורדו
    // וגם קו המתאר של ישראל – נראה גם על התצלום (שחור), ובמפה – שחור ביום / לבן בלילה (applyLayers)
    const up = (l) => PLACES.has(l.id) || l.id.startsWith('dl-grid') || l.id === 'ov-border' || l.id === 'world-border';
    const below = rest.slice(0, i);
    style.layers = [...below.filter((l) => !up(l)), ...below.filter((l) => l.id.startsWith('dl-grid')), ...below.filter((l) => l.id === 'world-border'), ...below.filter((l) => l.id === 'ov-border'), ...env,
      ...below.filter((l) => PLACES.has(l.id)), ...rest.slice(i)]; }
  style.layers = style.layers.flatMap((l) => {
    if (l.id !== 'ov-coast' && l.id !== 'ov-border') return [l]; // רק קווי המתאר ממשיכים מקרוב
    const hi = { ...l, id: 'ovh-' + l.id.slice(3), source: 'overview-hi', minzoom: 10 };
    delete hi.maxzoom;
    return [l, hi];
  });

  // ---------- מפה ----------
  // תוסף ה-RTL נטען מה-thread הראשי (דרך המטמון האופליין) ומועבר ל-MapLibre כ-blob,
  // כדי לא להסתמך על כך שה-Web Workers של MapLibre עוברים דרך ה-Service Worker.
  fetch(RTL_PLUGIN)
    .then((r) => (r.ok ? r.blob() : Promise.reject(r.status)))
    .then((b) => maplibregl.setRTLTextPlugin(URL.createObjectURL(b), false))
    .catch((e) => console.error('RTL plugin', e));

  let saved = null;
  try { saved = JSON.parse(localStorage.getItem('view')); } catch { /* ignore */ }

  // ---------- תצלום אוויר: תמונת "אין נתונים" של Esri → הרמה הקודמת ----------
  const ESRI = 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/';
  async function esriImage(z, y, x, signal, depth = 0) {
    const res = await fetch(`${ESRI}${z}/${y}/${x}`, { signal });
    if (!res.ok) throw new Error('esri ' + res.status);
    const blob = await res.blob();
    const bmp = await createImageBitmap(blob);
    // התמונה של Esri כשאין צילום: רקע אפור אחיד (204,204,204) עם כיתוב בהיר – בודקים דגימה של פיקסלים
    const c = new OffscreenCanvas(32, 32), g = c.getContext('2d', { willReadFrequently: true });
    g.drawImage(bmp, 0, 0, 32, 32);
    const d = g.getImageData(0, 0, 32, 32).data;
    let gray = 0;
    for (let i = 0; i < d.length; i += 4) if (Math.abs(d[i] - 204) < 6 && Math.abs(d[i + 1] - 204) < 6 && Math.abs(d[i + 2] - 204) < 6) gray++;
    const missing = gray > 0.6 * 32 * 32;
    if (!missing || z <= 10 || depth >= 4) return { bmp, blob };
    // הרמה הקודמת: הרבע המתאים, מוגדל לגודל אריח
    const up = await esriImage(z - 1, y >> 1, x >> 1, signal, depth + 1);
    const out = new OffscreenCanvas(256, 256), og = out.getContext('2d');
    og.imageSmoothingEnabled = true;
    const sw = up.bmp.width / 2, sh = up.bmp.height / 2;
    og.drawImage(up.bmp, (x & 1) * sw, (y & 1) * sh, sw, sh, 0, 0, 256, 256);
    const ob = await out.convertToBlob({ type: 'image/jpeg', quality: 0.9 });
    return { bmp: await createImageBitmap(ob), blob: ob };
  }
  maplibregl.addProtocol?.('esrifb', async (params, ac) => {
    const [z, y, x] = params.url.replace('esrifb://', '').split('/').map(Number);
    const { blob } = await esriImage(z, y, x, ac?.signal);
    return { data: await blob.arrayBuffer() };
  });

  const DARK = ['#222222', '#000000', '#000', '#111111', '#111', '#1a1a1a', '#333333', '#333'];
  const THEME = [ // [שכבה, מאפיין, יום, לילה]
    ['bg', 'background-color', '#e6e1d1', '#15191e'],
    ['water', 'line-color', '#5aa9e6', '#3d7fb3'],
    ['major-casing', 'line-color', '#b8742a', '#4d3215'],
    ['major', 'line-color', '#f7a656', '#9a6430'],
    ['medium-casing', 'line-color', '#c4a03a', '#4a3e18'],
    ['medium', 'line-color', '#ffe38f', '#7d6f38'],
    ['minor-casing', 'line-color', '#b5b5b5', '#2c2f33'],
    ['minor', 'line-color', '#ffffff', '#5a5e63'],
    ['track', 'line-color', '#8b6b3e', '#a98b5e'],
    ['path', 'line-color', '#4a3d30', '#b3a596'],
    ['path-bike', 'line-color', '#f57c00', '#ffa040'],
    // בלילה: שביל שחור נשאר שחור אבל מקבל מסגרת בהירה בולטת
    ['trail-casing', 'line-color', ['case', ['==', ['get', 'c'], '#ffffff'], '#3a3a3a', '#ffffff'],
      ['case', ['==', ['get', 'c'], '#ffffff'], '#777777', ['in', ['get', 'c'], ['literal', DARK]], '#e8e8e8', '#0d0f12']],
    ['trail-casing', 'line-opacity', fade(10, 10.7, 0.85), fade(10, 10.7, 1)],
    ['env-fill', 'fill-color', '#2e7d4f', '#81c784'],
    ['dl-prog-fill', 'fill-color', '#2e7d4f', '#81c784'],
    ['dl-grid', 'line-color', '#6b6470', '#9aa3ab'],
    ...GRID_LEVELS.map(({ m }) => ['dl-grid-' + m, 'line-color', '#6b6470', '#9aa3ab']),
    ['env-line', 'line-color', '#2e7d4f', '#81c784'],
    ['env-grid', 'line-color', '#2e7d4f', '#81c784'],
    ['dl-busy-label', 'text-color', '#2b3035', '#ffffff'],
    ['dl-busy-label', 'text-halo-color', 'rgba(255,255,255,.7)', 'rgba(0,0,0,.45)'],
    ['trail', 'line-color', ['get', 'c'], ['get', 'c']],
    ...LABELS_ALL.map((id) => [id, 'text-halo-color', HALO_LIGHT, HALO_DARK]),
    ['water-label', 'text-color', '#2a74b5', '#7dbbec'],
    ['road-label', 'text-color', '#555555', '#b9b9b9'],
    ['trail-label', 'text-color', '#222222', '#eeeeee'],
    ['poi-label', 'text-color', '#333333', '#dddddd'],
    ['peak', 'text-color', '#6d4c2f', '#d9b48c'],
    ['place-minor', 'text-color', '#444444', '#cccccc'],
    ['place-major', 'text-color', '#222222', '#f2f2f2'],
    ...['ov-city', 'ovh-place', 'world-city'].map((id) => [id, 'text-color', '#222222', '#f2f2f2']),
    ['ov-sea', 'fill-color', '#aad3df', '#1c2f3e'],
    ['world-sea', 'fill-color', '#aad3df', '#1c2f3e'],
    ['ov-coast', 'line-color', '#7fa7c9', '#3d6a8f'],
    ['area-label', 'text-color', '#e06000', '#ffa040'],
    // העמעום – בצבע הרקע של המפה: המפה דוהה אל הרקע שלה (כמו שקיפות), ולא משטח לבן/שחור מעליה (ביום – "בהיר מרקע המפה")
    ['dim', 'fill-color', '#e6e1d1', '#15191e'],
    ['route-walked', 'line-color', '#ffffff', '#1b1f24'],
    ['scrub-out', 'line-color', '#e6e1d1', '#15191e'],
  ];
  for (const t of THEME.slice()) if (t[0] === 'ov-coast' || t[0] === 'ov-border') THEME.push(['ovh-' + t[0].slice(3), ...t.slice(1)]);
  // פתיחה בתמה האחרונה: הצבעים של הלילה כבר בסגנון ההתחלתי – בלי הבזק בהיר
  if (localStorage.getItem('theme') === 'dark') {
    for (const [id, prop, , nightV] of THEME) {
      const l = style.layers.find((x) => x.id === id);
      if (!l) continue;
      (l.paint ||= {})[prop] = nightV;
    }
    for (const l of style.layers) if (l.id === 'base-sat' || l.id === 'sat-top') (l.paint ||= {})['raster-brightness-max'] = 0.7;
  }
  // ---------- אריחים וקטוריים של המפות שהורדו (נבנים בטלפון פעם אחת אחרי כל הורדה – vt-worker.js) ----------
  // לכל משבצת: `vt<גרסה>:i_j` = { idx: {"z/x/y": [offset, length]}, buf }. המפה מבקשת svt://z/x/y; אריח שחוצה כמה
  // משבצות – החלקים מאוחדים (mergeTiles, ברמת ה-protobuf, בלי לפענח גאומטריה). פעם: GeoJSON שהמפה עיבדה וחתכה בעצמה
  // בכל כניסה לאזור – שניות בטלפון; עכשיו האריחים מוכנים. (הנתונים הגולמיים `cell:` נשארים – ניתוב, חיפוש, מידע.)
  const VT_KEY = Display.VT_KEY, VT_LO = Display.VT_LO, VT_OLD = Display.VT_OLD;
  const vtKnown = new Set(); // משבצות שיש להן אריחים
  const vtOld = new Set(); // משבצות שיש להן רק אריחים מהגרסה הקודמת – מוצגים עד שהחדשים נבנים (המפה לא מתרוקנת)
  const vtCells = new Map(); // רשומה → Promise<{idx, buf}> – נטען בבקשה הראשונה, ושומרים עד 40 אחרונות (הקטנות – 400)
  let vtReadyRes;
  const vtReady = new Promise((r) => (vtReadyRes = r));
  const vtLo = new Map();
  const VT_FULL_MAX = 48; // רשומות מלאות בזיכרון (~1 MB כל אחת) – גם החימום בפתיחה לא עובר אותן
  function vtLoad(k) {
    const m = k.startsWith(VT_LO) ? vtLo : vtCells, max = m === vtLo ? 400 : VT_FULL_MAX;
    if (m.has(k)) { const p = m.get(k); m.delete(k); m.set(k, p); return p; } // אחרון בשימוש – לסוף
    const p = db.get(k).catch(() => null);
    m.set(k, p);
    while (m.size > max) m.delete(m.keys().next().value);
    return p;
  }
  const vtForget = (k) => { vtCells.delete(VT_KEY + k); vtCells.delete(VT_OLD + k); vtLo.delete(VT_LO + k); };
  // איחוד אריחי pbf עם שכבה באותו שם: המפתחות והערכים של כל חלק נוספים לסוף, וה-tags של הישויות מוזזים בהתאם
  function mergeTiles(bufs) {
    if (bufs.length === 1) return bufs[0];
    let pos = 0, u8;
    const varint = () => { let v = 0, sh = 0, b; do { b = u8[pos++]; v += (b & 0x7f) * 2 ** sh; sh += 7; } while (b & 0x80); return v; };
    const skip = (w) => { if (w === 0) varint(); else if (w === 2) pos += varint(); else if (w === 5) pos += 4; else pos += 8; };
    // כתיבה למאגר שגדל, והעתקה בבלוקים (set) – פעם בית-בית למערכי JS, שלוש פעמים: ~30 מ"ש לאריח בדף (פי 5 בטלפון)
    const W = (n) => ({ b: new Uint8Array(n), p: 0 });
    const room = (w, k) => { if (w.p + k <= w.b.length) return; let n = w.b.length * 2; while (n < w.p + k) n *= 2; const nb = new Uint8Array(n); nb.set(w.b.subarray(0, w.p)); w.b = nb; };
    const wv = (w, v) => { room(w, 10); while (v > 0x7f) { w.b[w.p++] = (v & 0x7f) | 0x80; v = Math.floor(v / 128); } w.b[w.p++] = v; };
    const raw = (w, a) => { room(w, a.length); w.b.set(a, w.p); w.p += a.length; };
    const bytes = (w, field, a) => { wv(w, (field << 3) | 2); wv(w, a.length); raw(w, a); };
    const fw = W(1024), tw = W(256);
    const layers = new Map();
    for (const buf of bufs) {
      u8 = buf; pos = 0;
      while (pos < u8.length) {
        const tag = varint();
        if (tag >> 3 !== 3) { skip(tag & 7); continue; }
        const end = varint() + pos;
        const L = { name: '', keys: [], vals: [], feats: [], extent: 4096, version: 2 };
        while (pos < end) {
          const t = varint(), f = t >> 3;
          if (f === 1) { const n = varint(); L.name = new TextDecoder().decode(u8.subarray(pos, pos + n)); pos += n; }
          else if (f === 2) { const n = varint(); L.feats.push(u8.subarray(pos, pos + n)); pos += n; }
          else if (f === 3) { const n = varint(); L.keys.push(u8.subarray(pos, pos + n)); pos += n; }
          else if (f === 4) { const n = varint(); L.vals.push(u8.subarray(pos, pos + n)); pos += n; }
          else if (f === 5) L.extent = varint();
          else if (f === 15) L.version = varint();
          else skip(t & 7);
        }
        let M = layers.get(L.name);
        if (!M) layers.set(L.name, (M = { name: L.name, keys: [], vals: [], feats: [], extent: L.extent, version: L.version }));
        const ko = M.keys.length, vo = M.vals.length;
        for (const k of L.keys) M.keys.push(k);
        for (const v of L.vals) M.vals.push(v);
        for (const fb of L.feats) {
          if (!ko && !vo) { M.feats.push(fb); continue; }
          const save = [u8, pos]; u8 = fb; pos = 0; fw.p = 0;
          while (pos < u8.length) {
            const st = pos, t = varint(), f = t >> 3, w = t & 7;
            if (f === 2 && w === 2) { // tags: זוגות [מפתח, ערך]
              const e = varint() + pos;
              let n = 0; tw.p = 0;
              while (pos < e) wv(tw, varint() + (n++ % 2 ? vo : ko));
              wv(fw, t); wv(fw, tw.p); raw(fw, tw.b.subarray(0, tw.p));
            } else { skip(w); raw(fw, u8.subarray(st, pos)); }
          }
          M.feats.push(fw.b.slice(0, fw.p));
          [u8, pos] = save;
        }
      }
    }
    const enc = new TextEncoder(), out = W(bufs.reduce((a, x) => a + x.length, 64) * 1.1 | 0), l = W(1 << 16);
    for (const M of layers.values()) {
      l.p = 0;
      wv(l, 15 << 3); wv(l, M.version);
      bytes(l, 1, enc.encode(M.name));
      for (const f of M.feats) bytes(l, 2, f);
      for (const k of M.keys) bytes(l, 3, k);
      for (const v of M.vals) bytes(l, 4, v);
      wv(l, 5 << 3); wv(l, M.extent);
      bytes(out, 3, l.b.subarray(0, l.p));
    }
    return out.b.slice(0, out.p);
  }
  maplibregl.addProtocol('svt', async (params) => {
    const [z, x, y] = params.url.slice(6).split('?')[0].split('/').map(Number);
    await vtReady;
    // המלבן של האריח, עם השוליים – משבצת שרק השוליים שלה נוגעים באריח גם תורמת
    const n = 2 ** z, pad = (0.0625 / n) * 360;
    const lon = (xx) => (xx / n) * 360 - 180, lat = (yy) => (Math.atan(Math.sinh(Math.PI * (1 - (2 * yy) / n))) * 180) / Math.PI;
    const b = [lon(x) - pad, lat(y + 1) - pad, lon(x + 1) + pad, lat(y) + pad];
    const keys = [];
    for (let i = Math.floor(b[0] / 0.1); i <= Math.floor(b[2] / 0.1); i++) for (let j = Math.floor(b[1] / 0.1); j <= Math.floor(b[3] / 0.1); j++) { const c = i + '_' + j; if (vtKnown.has(c)) keys.push((z <= 9 ? VT_LO : VT_KEY) + c); else if (vtOld.has(c) && z >= 9) keys.push(VT_OLD + c); }
    const id = `${z}/${x}/${y}`, parts = [];
    for (const r of await Promise.all(keys.map(vtLoad))) {
      const e = r?.idx[id];
      if (e) parts.push(new Uint8Array(r.buf, e[0], e[1]));
    }
    // עותק: מבט לתוך המאגר של המשבצת היה מועבר ל-Worker של המפה כולו (ונתלש מכאן)
    return { data: parts.length === 1 ? parts[0].slice().buffer : parts.length ? mergeTiles(parts).buffer : new ArrayBuffer(0) };
  });
  // בנייה ב-Worker – משבצת אחת בכל פעם (תור); כשמוכנה – האריחים שלה במפה מתרעננים
  let vtWorker = null, vtSeq = 0;
  const vtJobs = new Map(); // משבצת → Promise (בנייה שכבר בתור – לא כפולה)
  let vtChain = Promise.resolve();
  function vtBuild(k) {
    if (vtJobs.has(k)) return vtJobs.get(k);
    const p = (vtChain = vtChain.then(() => new Promise((res) => {
      vtWorker ||= new Worker('vt-worker.js');
      const id = ++vtSeq;
      const done = (e) => {
        if (e.data?.id !== id) return;
        vtWorker.removeEventListener('message', done);
        if (e.data.ok) { vtKnown.add(k); vtOld.delete(k); vtForget(k); vtRefresh(); }
        else if (e.data.error) console.warn('vt', k, e.data.error);
        res(e.data);
      };
      vtWorker.addEventListener('message', done);
      vtWorker.postMessage({ key: k, id });
    }))).finally(() => vtJobs.delete(k));
    vtJobs.set(k, p);
    return p;
  }
  async function vtDrop(k) {
    vtKnown.delete(k); vtOld.delete(k); vtForget(k);
    await Promise.all([VT_KEY, VT_LO, VT_OLD].map((p) => db.del(p + k).catch(() => {})));
    vtRefresh();
  }
  // אחרי בנייה/מחיקה – האריחים שעל המסך נטענים מחדש (בלי הבהוב: הישנים נשארים עד שהחדשים מוכנים), ומה שנשמר
  // מחוץ למסך – נזרק. כמה בניות ברצף – רענון אחד
  let vtRefT = 0;
  function vtRefresh() {
    clearTimeout(vtRefT);
    vtRefT = setTimeout(() => { vtPre.gen++; if (map.getSource('osm')) map.refreshTiles('osm'); }, 150);
  }
  const map = new maplibregl.Map({
    container: 'map',
    style,
    // כל פתיחה – האזור שבו היית, במבט רחוק (homeCam, מתוקן מיד); בישראל – כל הארץ
    center: [35.0, 31.4],
    zoom: 6,
    minZoom: 1.6, // v407: כל העולם (פעם – עד שכל ישראל על המסך, ובלי גרירה החוצה)
    // v410: עולם אחד, בלי "לופ" – בלי עותקים לצדדים, והגרירה נעצרת בקצה העולם; הזום הכי רחוק = כל גובה העולם על המסך
    renderWorldCopies: false,
    maxZoom: 19,
    dragRotate: true,
    pitchWithRotate: false,
    touchPitch: false,
    attributionControl: false, // הקרדיטים – בחלון השכבות
    // שם שנדחק בהתנגשות (בעיקר בזום אאוט) – נעלם בפייד של חצי שנייה ולא ב-0.3 (v298: "הטריגר מוקדם, ההשפעה בדיליי";
    // המוקדם – text-padding 5 / icon-padding 3: נדחק קצת לפני שהשמות נוגעים)
    fadeDuration: 500,
  });
  map.touchPitch?.disable?.();
  // "מוכנות" (v299): כשהזום חוצה מספר שלם, MapLibre עובר לאריחים של הזום הבא – והפענוח שלהם (מה-Worker) רץ בדף:
  // בטלפון ~300 מ"ש שבהם המפה לא זזה, ואז קפיצה (בזום, בשמות ובסמלים – "רואים את נקודת הטריגר"). לכן כשהמפה עומדת
  // האריחים של זום אחד למעלה ואחד למטה (סביב מרכז המסך) נטענים מראש, אחד-אחד, ונכנסים למטמון של MapLibre –
  // וכשהזום חוצה, הם כבר שם. נגיעה במפה עוצרת; לא בניווט (חיסכון בסוללה – שם הזום כמעט לא משתנה).
  // (פנימי של MapLibre 5 – tileManagers, _outOfViewCache; אם ישתנה – פשוט לא עושה כלום)
  const vtPre = { gen: 0, busy: false, t: 0 };
  function vtPrefetchIds() {
    const tm = map.style?.tileManagers?.osm;
    if (!tm?._outOfViewCache || !tm._inViewTiles || !tm._source?.loadTile) return null;
    const live = tm._inViewTiles.getAllIds().map((id) => tm._inViewTiles.getTileById(id)).find((t) => t?.hasData?.());
    if (!live) return null;
    const OID = live.tileID.constructor, z = map.getZoom(), tz0 = Math.floor(z), MAXZ = tm._source.maxzoom;
    const c = map.getCenter(), el = map.getContainer(), W = el.clientWidth, H = el.clientHeight;
    const ids = [], seen = new Set();
    // זום אאוט: הזום הקודם, בשטח שרואים בחצי הדרך אליו; זום אין: הזום הבא, בשטח שרואים בו (סביב המרכז)
    for (const [tz, at] of [[tz0 - 1, tz0 - 0.5], [tz0 + 1, tz0 + 1]]) {
      if (tz < tm._source.minzoom || tz > 16) continue;
      const ws = 512 * 2 ** at, ts = ws / 2 ** tz;
      const cx = ((c.lng + 180) / 360) * ws, cy = ((1 - Math.log(Math.tan(Math.PI / 4 + (c.lat * Math.PI) / 360)) / Math.PI) / 2) * ws;
      const xs = [], ys = [];
      for (let x = Math.floor((cx - W / 2) / ts); x <= Math.floor((cx + W / 2) / ts); x++) xs.push(x);
      for (let y = Math.floor((cy - H / 2) / ts); y <= Math.floor((cy + H / 2) / ts); y++) ys.push(y);
      const near = (v, mid) => Math.abs(v + 0.5 - mid / ts);
      xs.sort((a, b) => near(a, cx) - near(b, cx)); ys.sort((a, b) => near(a, cy) - near(b, cy));
      const cand = xs.flatMap((x) => ys.map((y) => [x, y])).sort((a, b) => near(a[0], cx) + near(a[1], cy) - near(b[0], cx) - near(b[1], cy));
      for (const [x, y] of cand) {
        const dz = Math.max(0, tz - MAXZ), id = new OID(tz, 0, tz - dz, x >> dz, y >> dz);
        if (seen.has(id.key) || tm._inViewTiles.getTileById(id.key) || tm._outOfViewCache.has(id)) continue;
        seen.add(id.key); ids.push(id);
      }
    }
    return { tm, Tile: live.constructor, ids };
  }
  async function vtPrefetch() {
    if (vtPre.busy || document.hidden || active?.nav || map.getZoom() < 7.7) return;
    const r = vtPrefetchIds();
    if (!r?.ids.length) return;
    vtPre.busy = true;
    const gen = vtPre.gen;
    try {
      for (const id of r.ids) {
        if (map.isMoving() || gen !== vtPre.gen || document.hidden) break;
        if (r.tm._inViewTiles.getTileById(id.key) || r.tm._outOfViewCache.has(id)) continue;
        const t = new r.Tile(id, 512 * id.overscaleFactor());
        try { await r.tm._source.loadTile(t); } catch { continue; }
        if (gen !== vtPre.gen || !t.hasData() || r.tm._inViewTiles.getTileById(id.key) || r.tm._outOfViewCache.has(id)) { r.tm._unloadTile(t); continue; }
        t.timeAdded = performance.now();
        r.tm._state?.initializeTileState?.(t, map.painter);
        r.tm._outOfViewCache.add(id, t, t.getExpiryTimeout());
      }
    } catch (e) { console.warn('vt prefetch', e); }
    vtPre.busy = false;
  }
  map.on('idle', () => { clearTimeout(vtPre.t); vtPre.t = setTimeout(vtPrefetch, 300); });
  // חימום בפתיחה (v395, "כשאנחנו בתוך האפליקציה, הציפייה היא שהכי יזוז חלק לחלוטין… קריאה מלאה של הכל, כאילו ביצענו
  // זום אין"): בהתקרבות הראשונה אחרי פתיחה היה קרטוע – קריאת האריחים של המשבצות מהזיכרון של הטלפון (~1 MB למשבצת,
  // 0.2–0.5 שנ' כל אחת), ציור הסמלים והגופנים בשימוש הראשון. עכשיו – מיד כשהמפה עומדת אחרי הפתיחה: כל הסמלים מצוירים,
  // הרשומות נקראות לזיכרון – הקרובות למקום שבו היית בפעם האחרונה בזום קרוב (`nearView`) קודם: הקטנות (זומים 8–9) של
  // כולן, והמלאות – עד 48 משבצות ו-40 MB (מפות של כל הארץ לא נכנסות לזיכרון – השאר כמו פעם, בהתקרבות הראשונה), והאריחים
  // של זומים 8–10 סביב המקום הזה נכנסים מראש למטמון של MapLibre (פענוח, שמות וגופנים)
  map.on('moveend', () => {
    if (map.getZoom() < 9.5) return;
    try { const c = map.getCenter(); localStorage.setItem('nearView', JSON.stringify([c.lng, c.lat])); } catch { /* ignore */ }
  });
  const vtCtor = () => { // OverscaledTileID ו-Tile – מכל אריח חי של מקור כלשהו (בזום הכי רחוק אין עוד אריחים של osm)
    for (const tm of Object.values(map.style?.tileManagers || {})) {
      const t = tm?._inViewTiles?.getAllIds?.().map((id) => tm._inViewTiles.getTileById(id)).find((x) => x?.tileID);
      if (t) return { OID: t.tileID.constructor, Tile: t.constructor };
    }
    return null;
  };
  async function vtWarm() {
    if (vtWarm.done || !vtKnown.size) return;
    vtWarm.done = true;
    for (const t of [...Object.keys(POI_ICON), 'parking']) if (!map.hasImage('poi-' + t)) map.addImage('poi-' + t, poiIcon(t), { pixelRatio: 2 });
    let ref = null;
    try { ref = JSON.parse(localStorage.getItem('nearView')); } catch { /* ignore */ }
    if (!Array.isArray(ref)) { const c = map.getCenter(); ref = [c.lng, c.lat]; }
    const d = (k) => { const b = keyBox(k); return Math.hypot((b[0] + b[2]) / 2 - ref[0], (b[1] + b[3]) / 2 - ref[1]); };
    const cells = [...vtKnown].sort((a, b) => d(a) - d(b));
    if (d(cells[0]) > 0.08) { const b = keyBox(cells[0]); ref = [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2]; } // לא ליד מפה שמורה – במרכז הקרובה
    for (const c of cells) await vtLoad(VT_LO + c);
    let bytes = 0, n = 0;
    for (const c of cells) {
      if (n >= VT_FULL_MAX || bytes > 40e6) break;
      const r = await vtLoad(VT_KEY + c);
      bytes += r?.buf?.byteLength || 0; n++;
    }
    // MapLibre: האריחים של זומים 8–10 סביב המקום – כאילו התקרבנו
    const tm = map.style?.tileManagers?.osm, k = vtCtor();
    if (!tm?._outOfViewCache || !tm._source?.loadTile || !k) return;
    // רק האריחים שמסך הטלפון מראה סביב המקום בכל זום (2×2 עד 2×3), כדי שייכנסו כולם למטמון של MapLibre (~30 אריחים);
    // ו-14 – לציור הנסתר של glWarm בזום 14.5
    const ids = [], { width: W, height: H } = map.getCanvas().getBoundingClientRect();
    for (const [z, sc] of [[8, 1], [9, 1], [10, 1], [14, Math.SQRT2]]) {
      const n2 = 2 ** z, fx = ((ref[0] + 180) / 360) * n2, fy = ((1 - Math.log(Math.tan(Math.PI / 4 + (ref[1] * Math.PI) / 360)) / Math.PI) / 2) * n2;
      const dx = W / 2 / 512 / sc, dy = H / 2 / 512 / sc;
      for (let x = Math.floor(fx - dx); x <= Math.floor(fx + dx); x++) for (let y = Math.floor(fy - dy); y <= Math.floor(fy + dy); y++) ids.push(new k.OID(z, 0, z, x, y));
    }
    const gen = vtPre.gen;
    vtPre.busy = true;
    try {
      for (const id of ids.slice(0, 26)) {
        if (gen !== vtPre.gen || document.hidden || map.isMoving()) break;
        if (tm._inViewTiles.getTileById(id.key) || tm._outOfViewCache.has(id)) continue;
        const t = new k.Tile(id, 512);
        try { await tm._source.loadTile(t); } catch { continue; }
        if (gen !== vtPre.gen || !t.hasData() || tm._inViewTiles.getTileById(id.key) || tm._outOfViewCache.has(id)) { tm._unloadTile(t); continue; }
        t.timeAdded = performance.now();
        tm._state?.initializeTileState?.(t, map.painter);
        tm._outOfViewCache.add(id, t, t.getExpiryTimeout());
      }
    } catch (e) { console.warn('vt warm', e); }
    vtPre.busy = false;
    glWarm(ref);
  }
  // v396: תוכנות הציור של המפה (shaders) נבנות בכרטיס הגרפי בפעם הראשונה שכל שכבה מצוירת – בהתקרבות הראשונה.
  // כאן: ציור "נסתר" אחד בזום 14.5 ליד המקום (האריחים של זום 14 כבר בזיכרון), ומיד ציור חוזר של מה שעל המסך –
  // באותה משימה, כך שהמסך מציג רק את השני. בלי דהייה (fadeDuration 0) – אחרת השמות שעל המסך היו דוהים פנימה מחדש
  function glWarm(ref) {
    const tr = map.transform;
    if (!tr?.setZoom || !tr.setCenter || !map.painter?.cache || map.isMoving() || document.hidden) return;
    const z0 = tr.zoom, c0 = new maplibregl.LngLat(tr.center.lng, tr.center.lat), fd = map._fadeDuration;
    const n0 = Object.keys(map.painter.cache).length;
    map._fadeDuration = 0;
    try {
      tr.setZoom(14.5); tr.setCenter(new maplibregl.LngLat(ref[0], ref[1]));
      map._styleDirty = map._sourcesDirty = true;
      map.redraw();
      glWarm.tiles = map.style.tileManagers.osm?.getRenderableIds().length; // כמה אריחים צוירו (לבדיקה)
    } catch (e) { console.warn('gl warm', e); }
    try {
      tr.setZoom(z0); tr.setCenter(c0);
      map._styleDirty = map._sourcesDirty = true;
      map.redraw();
    } catch (e) { console.warn('gl warm', e); }
    map._fadeDuration = fd;
    glWarm.n = Object.keys(map.painter.cache).length - n0; // כמה תוכנות נבנו (לבדיקה)
  }
  map.on('movestart', () => clearTimeout(vtPre.t));
  // v407 ("תבטל את ההגבלה על ישראל"): המפה חופשית – כל העולם, בלי גבול לגרירה ולזום אאוט, ובלי נעילה בזום הרחוק
  // (פעם: זום אאוט נגמר כשכל ישראל על המסך – israelMinZoom, setMaxBounds, syncFarLock, וסיבוב מוגבל – clampBearing).
  // הפתיחה: האזור שבו היית בפעם הקודמת, במבט רחוק באותו קנה מידה שבו כל ישראל על המסך; בישראל – כל הארץ, כמו תמיד
  const ISRAEL = [[34.2, 29.45], [35.95, 33.35]];
  const inIsrael = (c) => c[0] > 33.7 && c[0] < 36.4 && c[1] > 29.1 && c[1] < 33.7;
  function homeCam() {
    const cam = map.cameraForBounds(ISRAEL, { padding: { top: 70, bottom: 100, left: 10, right: 10 } });
    if (!cam || !isFinite(cam.zoom)) return null;
    cam.zoom = Math.max(4, Math.min(9, cam.zoom));
    const c0 = maplibregl.LngLat.convert(cam.center), COL = 0.6; // הגריד הרחוק סימטרי: מרכז המסך = מרכז עמודה (לא פס גריד)
    const c = Array.isArray(saved?.center) && saved.center.every(isFinite) && !inIsrael(saved.center) ? saved.center : [c0.lng, c0.lat];
    cam.center = new maplibregl.LngLat((Math.floor(c[0] / COL) + 0.5) * COL, Math.max(-80, Math.min(80, c[1])));
    return cam;
  }
  { const cam = homeCam(); if (cam) map.jumpTo(cam); }
  // מפה כללית של כל הארץ – קובץ שמגיע עם האפליקציה (במטמון; מתעדכן עם כל גרסה)
  let overviewFC = null;
  fetch('israel.json').then((r) => (r.ok ? r.json() : null)).then(async (fc) => {
    if (!fc?.features) return;
    overviewFC = fc;
    searchIndex = null;
    await mapReady;
    map.getSource('overview')?.setData(fc);
    updateOverviewHi();
  }).catch(() => {});
  // v407: ערי העולם – world/cities-1.json (tools/world_build.py, Natural Earth; [שם, lon, lat, אוכלוסייה, זום כניסה]) – מקור
  // נפרד מהים והגבולות: בלי הערים שבתוך מפה שהורדה (שם יש שמות מפורטים – updateOverviewHi); וגם לחיפוש בלי רשת
  let worldCities = null;
  fetch('world/cities-1.json').then((r) => (r.ok ? r.json() : null)).then(async (d) => {
    if (!d?.p) return;
    // באנגלית (v413) – השמות מ-world/cities-en-1.json, באותו סדר
    if (Tx.en) { const e = await fetch('world/cities-en-1.json').then((r) => (r.ok ? r.json() : null)).catch(() => null); if (e?.n?.length === d.p.length) d.p.forEach((c, i) => { c[0] = e.n[i]; }); }
    worldCities = d.p.map(([n, x, y, pop, rz]) => ({ type: 'Feature', properties: { n, pop, rz }, geometry: { type: 'Point', coordinates: [x, y] } }));
    searchIndex = null;
    await mapReady;
    updateOverviewHi();
  }).catch(() => {});
  // v396: מקומות לחיפוש בכל הארץ (places.json, נבנה פעם בחודש עם המפה הכללית – tools/places_build.py): גנים לאומיים,
  // שמורות, אתרים, נחלים, יערות, שכונות ויישובים קטנים – גם מה שממופה כשטח או כקו (מצדה – לא נמצאה). נטען בחיפוש הראשון
  let placesData = null;
  function loadPlaces() {
    loadPlaces.p ||= fetch('places.json').then((r) => (r.ok ? r.json() : null)).then((d) => {
      if (!d?.p) return;
      placesData = d; searchIndex = null;
      const q = $('search-input').value.trim();
      if (q && $('search').classList.contains('searching')) runSearch(q);
    }).catch(() => { loadPlaces.p = null; });
    return loadPlaces.p;
  }
  // מעטפת האזורים שהורדו: איחוד המלבנים (רשת לפי כל קווי הקצה) – משטח (תאים), קו המתאר (רק צלעות שבצד השני שלהן
  // אין אזור) ושם לכל קבוצה מחוברת (של האזור הגדול בה, במרכזו). נגיעה – מתקרבים לקבוצה
  let envGroups = [];
  // מרכז המעטפת של קבוצת משבצות: מרכז המלבן החוסם; אם הוא מחוץ למשבצות (צורת L) – מרכז המשבצת הקרובה אליו
  function groupCenter(g) {
    const c = [(g.bbox[0] + g.bbox[2]) / 2, (g.bbox[1] + g.bbox[3]) / 2];
    if (g.areas.some(({ b }) => c[0] >= b[0] && c[0] <= b[2] && c[1] >= b[1] && c[1] <= b[3])) return c;
    let best = null, bd = Infinity;
    for (const { b } of g.areas) { const m = [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2], d = Math.hypot(m[0] - c[0], m[1] - c[1]); if (d < bd) { bd = d; best = m; } }
    return best || c;
  }
  function updateEnvelope() {
    const boxes = dlAreas().map((a) => a.b);
    const xs = [...new Set(boxes.flatMap((b) => [b[0], b[2]]))].sort((a, b) => a - b);
    const ys = [...new Set(boxes.flatMap((b) => [b[1], b[3]]))].sort((a, b) => a - b);
    const cov = (i, j) => i >= 0 && j >= 0 && i < xs.length - 1 && j < ys.length - 1
      && boxes.some((b) => b[0] <= xs[i] && b[2] >= xs[i + 1] && b[1] <= ys[j] && b[3] >= ys[j + 1]);
    const feats = [];
    for (let i = 0; i < xs.length - 1; i++) for (let j = 0; j < ys.length - 1; j++) {
      if (!cov(i, j)) continue;
      const [x0, x1, y0, y1] = [xs[i], xs[i + 1], ys[j], ys[j + 1]];
      feats.push({ type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]] } });
      const edge = (a, b) => feats.push({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: [a, b] } });
      if (!cov(i, j - 1)) edge([x0, y0], [x1, y0]);
      if (!cov(i, j + 1)) edge([x0, y1], [x1, y1]);
      if (!cov(i - 1, j)) edge([x0, y0], [x0, y1]);
      if (!cov(i + 1, j)) edge([x1, y0], [x1, y1]);
      // הגריד בין משבצות שמורות (פעם בפנים – רק משטח ירוק בלי קווים): כמו הגריד בשאר המפה, בירוק
      const inner = (a, b) => feats.push({ type: 'Feature', properties: { g: 1 }, geometry: { type: 'LineString', coordinates: [a, b] } });
      if (cov(i, j + 1)) inner([x0, y1], [x1, y1]);
      if (cov(i + 1, j)) inner([x1, y0], [x1, y1]);
    }
    envGroups = areaGroups();
    map.getSource('areas-env')?.setData({ type: 'FeatureCollection', features: feats });
  }
  // נגיעה במעטפת של מפות שמורות (v379, "המפה תבצע מירכוז על המעטפת בכל זום עד למעטפת הממורכזת. אחרי שהיא ממורכזת הזום
  // יהיה ידני"): כל עוד הזום רחוק מהזום שבו המעטפת ממלאת את המסך (בין סרגל הכלים לדוק) – מירכוז עליה; משם ומעלה – כלום
  // (מידע, רמז). מחכים רגע: נגיעה כפולה (זום אין) / הזזה מבטלות. פעם – רק מרחוק (מתחת ל-8.4), עם ריפוד של 40 מכל צד
  let envT = 0;
  function envFit(lng, lat) {
    const g = envGroups.find((x) => lng >= x.bbox[0] && lng <= x.bbox[2] && lat >= x.bbox[1] && lat <= x.bbox[3]);
    if (!g) return false;
    const bb = [[g.bbox[0], g.bbox[1]], [g.bbox[2], g.bbox[3]]], pad = routePad();
    const cam = map.cameraForBounds(bb, { padding: pad });
    if (!cam || map.getZoom() >= cam.zoom - 0.05) return false;
    clearTimeout(envT);
    envT = setTimeout(() => map.fitBounds(bb, { padding: pad, duration: 900 }), 320);
    return true;
  }
  for (const ev of ['dblclick', 'zoomstart', 'movestart']) map.on(ev, () => clearTimeout(envT));
  // עותק של המפה הכללית בלי מה שבתוך אזורים שמורים (מלבנים): קווים נחתכים בגבול, נקודות שבתוכם – בחוץ
  // v293: הזום שבו כל יישוב נכנס (rz) והסדר בהתנגשות (sk – קודם מי שנכנס קודם, ובין שווים הגדול):
  // ערים מרכזיות – תמיד; שאר הערים 8.8; עיירות 9.3–10.3 לפי הגודל; כפרים עם אוכלוסייה 10.4–11; השאר 10.9–11.8 – מפוזר
  function withReveal(f) {
    const p = f.properties, pop = p.pop || 0, lg = pop > 0 ? Math.log10(pop) : 0;
    const cl = (x, a, b) => Math.max(a, Math.min(b, x));
    let h = 0;
    for (const c of p.n || '') h = (h * 31 + c.charCodeAt(0)) >>> 0;
    const rz = p.m ? 0 : p.r === 1 ? 8.8 : p.r === 2 ? (pop ? cl(10.3 - 0.6 * (lg - 3.3), 9.3, 10.3) : 10.3)
      : pop ? cl(11 - 0.5 * (lg - 2.5), 10.4, 11) : 10.9 + 0.9 * ((h % 1000) / 1000);
    return { ...f, properties: { ...p, rz: +rz.toFixed(2), sk: Math.round(rz * 100) * 1e6 - Math.min(pop, 999999) } };
  }
  function updateOverviewHi() {
    const boxes = (() => { try { return JSON.parse(localStorage.getItem('dlAreas')) || []; } catch { return []; } })().map((a) => a.b);
    const inBoxP = (p, b) => p[0] >= b[0] && p[0] <= b[2] && p[1] >= b[1] && p[1] <= b[3];
    if (worldCities) map.getSource('world-cities')?.setData({ type: 'FeatureCollection',
      features: boxes.length ? worldCities.filter((f) => !boxes.some((b) => inBoxP(f.geometry.coordinates, b))) : worldCities });
    if (!overviewFC) return;
    // חלקי קו מחוץ למלבן (Liang–Barsky לכל קטע)
    const outside = (line, b) => {
      const out = [];
      let cur = [];
      const flush = () => { if (cur.length > 1) out.push(cur); cur = []; };
      for (let i = 1; i < line.length; i++) {
        const a = line[i - 1], c = line[i], dx = c[0] - a[0], dy = c[1] - a[1];
        let t0 = 0, t1 = 1, hit = true;
        for (const [p, q] of [[-dx, a[0] - b[0]], [dx, b[2] - a[0]], [-dy, a[1] - b[1]], [dy, b[3] - a[1]]]) {
          if (p === 0) { if (q < 0) { hit = false; break; } } else { const r = q / p; if (p < 0) t0 = Math.max(t0, r); else t1 = Math.min(t1, r); }
        }
        if (!hit || t0 >= t1) { if (!cur.length) cur.push(a); cur.push(c); continue; }
        const at = (t) => [a[0] + dx * t, a[1] + dy * t];
        if (t0 > 0) { if (!cur.length) cur.push(a); cur.push(at(t0)); }
        flush();
        if (t1 < 1) cur.push(at(t1), c);
      }
      flush();
      return out;
    };
    const feats = [];
    for (const f of overviewFC.features) {
      if (f.properties.k === 'w') continue;
      if (f.geometry.type === 'Point') { if (!boxes.some((b) => inBoxP(f.geometry.coordinates, b))) feats.push(f.properties.k === 'p' ? withReveal(f) : f); continue; }
      let lines = [f.geometry.coordinates];
      for (const b of boxes) lines = lines.flatMap((l) => outside(l, b));
      for (const l of lines) feats.push({ type: 'Feature', properties: f.properties, geometry: { type: 'LineString', coordinates: l } });
    }
    map.getSource('overview-hi')?.setData({ type: 'FeatureCollection', features: feats });
    // ערים מרכזיות (זום רחוק) – לא בתוך אזור שהורד (שם מוצג רק שם האזור)
    map.getSource('ov-cities')?.setData({ type: 'FeatureCollection',
      features: overviewFC.features.filter((f) => f.properties.m && !boxes.some((b) => inBoxP(f.geometry.coordinates, b))) });
  }
  map.addControl(new maplibregl.ScaleControl({ unit: 'metric', maxWidth: 80 }), 'bottom-left');
  // קנה המידה – בעברית ("300 מ'", "2 ק\"מ"), ממורכז בסרגל הזכוכית (MapLibre כותב "300 m" בכל תזוזה – מחליפים)
  { const el = map.getContainer().querySelector('.maplibregl-ctrl-scale');
    const heb = () => { const m = /^([\d.,]+)\s*(k?m)$/.exec(el.textContent.trim()); if (!m) return; const t = `${m[1]} ${m[2] === 'km' ? Tx('ק"מ') : Tx("מ'")}`; if (t !== el.textContent) el.textContent = t; }; // באנגלית הטקסט זהה – בלי לכתוב שוב (לולאה אינסופית של ה-observer)
    if (el) { heb(); new MutationObserver(heb).observe(el, { childList: true, characterData: true, subtree: true }); } }
  map.on('moveend', () => {
    try {
      const c = map.getCenter();
      localStorage.setItem('view', JSON.stringify({ center: [c.lng, c.lat], zoom: map.getZoom() }));
    } catch { /* ignore */ }
  });
  map.on('styleimagemissing', (e) => {
    if (map.hasImage(e.id)) return;
    if (e.id.startsWith('poi-')) map.addImage(e.id, poiIcon(e.id.slice(4)), { pixelRatio: 2 });
  });
  // סמלים מצוירים (לא אימוג'י – בכל טלפון אותו דבר; 🚰 יצא בסמסונג כתם אפור): קופסה של 24, בצבע הטבעת ('c'),
  // חורים בלבן ('w'), גוון בהיר של הצבע ('l')
  const POI_ICON = {
    spring: ['#1e88e5', [['c', 'M12 2.5C10 5.5 5.5 10.5 5.5 14.5a6.5 6.5 0 0 0 13 0C18.5 10.5 14 5.5 12 2.5z'], ['w', 'M9 14.5a3 3 0 0 0 2.2 2.9l-.4 1.5A4.5 4.5 0 0 1 7.5 14.5z']]],
    water: ['#1e88e5', [['c', 'M6 3h8v2.2H6z'], ['c', 'M8.8 5h2.4v2H8.8z'], ['c', 'M2.5 7h11a5 5 0 0 1 5 5v2h-4v-1.6a1.4 1.4 0 0 0-1.4-1.4H2.5z'],
      ['c', 'M16.5 16.2c-1 1.5-1.9 2.6-1.9 3.6a1.9 1.9 0 0 0 3.8 0c0-1-.9-2.1-1.9-3.6z']]],
    viewpoint: ['#e53935', [['c', 'M4.5 6h5v5.5H4.5zM14.5 6h5v5.5h-5zM9 9.5h6v4H9z'], ['c', 'M7 10.5a5 5 0 1 1 0 10a5 5 0 1 1 0-10zM17 10.5a5 5 0 1 1 0 10a5 5 0 1 1 0-10z'],
      ['w', 'M7 13a2.5 2.5 0 1 1 0 5a2.5 2.5 0 1 1 0-5zM17 13a2.5 2.5 0 1 1 0 5a2.5 2.5 0 1 1 0-5z']]],
    picnic_site: ['#43a047', [['c', 'M3 7h18v2.4H3z'], ['c', 'M7.4 9.4h2.4L6.6 20.5H4.2zM14.2 9.4h2.4l3.2 11.1h-2.4z'], ['c', 'M2 14.2h20v2.3H2z']]],
    camp_site: ['#43a047', [['c', 'M12 3.5L1.8 20.5h20.4z'], ['w', 'M12 11.5l-4 9h8z']]],
    ruins: ['#795548', [['c', 'M2.5 19h19v2.5h-19z'], ['c', 'M3.5 5h6v2h-6zM4.8 7h3.4v12H4.8z'], ['c', 'M10.3 19v-6.5l1.1-1 .9 1 1-1.4.9 1.2V19z'],
      ['c', 'M15.8 9h3.4v10h-3.4zM16.8 9l.6-1.2.8.9.9-1.4.1 1.7z']]],
    archaeological_site: ['#795548', [['c', 'M8.5 2.5h7v2h-1.2v2.3c2.8 1.1 4.7 4 4.7 7.2 0 3.4-2 6-4.3 7.5h-5.4C7 20 5 17.4 5 14c0-3.2 1.9-6.1 4.7-7.2V4.5H8.5z'],
      ['w', 'M7.3 12.5h9.4v1.4H7.3z']]],
    cave_entrance: ['#424242', [['l', 'M1 20.5L8.5 6.5l3.5 4.5 3-3.5 8 13z'], ['c', 'M7.5 20.5v-4a4.5 4.5 0 0 1 9 0v4z']]],
    attraction: ['#f9a825', [['c', 'M12 2.5l2.9 6.3 6.9.7-5.2 4.6 1.5 6.8L12 17.4l-6.1 3.5 1.5-6.8-5.2-4.6 6.9-.7z']]],
  };
  const tint = (hex, k) => '#' + [1, 3, 5].map((i) => Math.round(parseInt(hex.slice(i, i + 2), 16) * (1 - k) + 255 * k)
    .toString(16).padStart(2, '0')).join('');
  function poiIcon(t) {
    const S = 64, c = document.createElement('canvas');
    c.width = c.height = S;
    const g = c.getContext('2d');
    const park = t === 'parking', [col, parts] = park ? ['#3949ab', null] : POI_ICON[t] || ['#43a047', [['c', 'M12 7a5 5 0 1 1 0 10a5 5 0 1 1 0-10z']]];
    g.beginPath(); g.arc(S / 2, S / 2, 27, 0, 2 * Math.PI);
    g.fillStyle = park ? col : '#ffffff'; g.fill();
    g.lineWidth = 5; g.strokeStyle = park ? '#ffffff' : col; g.stroke();
    if (park) {
      g.fillStyle = '#fff'; g.textAlign = 'center'; g.textBaseline = 'middle';
      g.font = 'bold 36px "Noto Sans Hebrew", sans-serif'; g.fillText('P', S / 2, S / 2 + 2);
    } else {
      const k = 1.42; g.setTransform(k, 0, 0, k, S / 2 - 12 * k, S / 2 - 12 * k);
      for (const [f, d] of parts) { g.fillStyle = f === 'w' ? '#ffffff' : f === 'l' ? tint(col, 0.55) : col; g.fill(new Path2D(d)); }
    }
    return g.getImageData(0, 0, S, S);
  }
  map.on('error', (e) => console.warn(e.error || e));
  const mapReady = new Promise((r) => map.on('load', r));

  // ---------- נתוני המפה: הורדה חד-פעמית ושמירה בטלפון ----------
  // הורדה אחת בכל פעם. עדכון שקט ברקע מפנה את הדרך כשהמשתמש מבקש משהו
  let dlJob = null; // { quiet, ctl, done }
  let dlErr = ''; // ההורדה האחרונה של אזור נכשלה – הסיבה מוצגת על הכפתור
  const withTimeout = (p, ms) => Promise.race([p, new Promise((r) => setTimeout(r, ms))]);
  // quiet: עדכון ברקע בלי הודעות; area: אזור חדש – ההתקדמות על הכפתור במרכז המסך
  async function downloadArea(bbox, { quiet = false, area = false, cells = null, batch = false, pre = null } = {}) {
    if (dlJob) {
      if (quiet || !dlJob.quiet) return;
      dlJob.ctl.abort(new DOMException('הופסק', 'AbortError'));
      await dlJob.done;
    }
    if (!pre && !navigator.onLine) return quiet || area ? undefined : toast(Tx('אין חיבור לאינטרנט'));
    const ctl = new AbortController();
    const job = { quiet, ctl };
    job.done = runDownload(bbox, { quiet, area, cells, batch, pre, signal: ctl.signal }).finally(() => { if (dlJob === job) dlJob = null; });
    dlJob = job;
    return job.done;
  }
  async function runDownload(bbox, { quiet, area, cells, batch, pre, signal }) {
    const say = (m, ms) => { if (area) { dlMsg = m; if (batch) progress(m); } else if (!quiet) toast(m, ms); };
    if (area) { dlErr = ''; say(Tx('מוריד את מפות האזור…')); }
    try {
      const fresh = pre || await OSM.download(bbox, (m) => say(m, 120000), signal); // pre – כבר ירד ברקע
      // אזור בלי שבילים ודרכים – לא שגיאה, פשוט אין מה להציג
      if (!fresh.features.length && !area) throw new Error(Tx('לא נמצאו נתונים באזור'));
      // נשמר לפי משבצת – רק המשבצת שירדה נכתבת ומעובדת (לא כל המפות מחדש)
      const keys = await saveFresh(bbox, fresh);
      await mapReady;
      await cellsChanged(keys);
      say(Tx('שומר גופנים…'), 60000);
      // טעינה מוקדמת של הגופנים שהשמות דורשים – ה-Service Worker שומר אותם לאופליין (אחרי הורדה ברקע – רק כשיש רשת)
      if (navigator.onLine) await withTimeout(Promise.all(OSM.glyphRanges(fresh).map((r) =>
        fetch(GLYPHS.replace('{fontstack}', encodeURIComponent(FONT[0])).replace('{range}', r)).catch(() => null))), 30000);
      say(Tx('שומר נתוני גובה…'), 60000);
      await withTimeout(Elev.prefetch(bbox, batch ? (f) => progress('elev', f) : null).catch(() => 0), 60000);
      Platform.persistStorage();
      const trails = fresh.features.filter((f) => f.properties.k === 'trail').length;
      for (const c of cells || [bbox]) markArea(c); // הורדה בריבועים – כל ריבוע נרשם לבד
      areasChanged();
      if (area && !batch) toast(fresh.features.length ? Tx('מפות האזור נשמרו – אפשר להשתמש בהן בלי אינטרנט ✓') : Tx('אין שבילים או דרכים באזור הזה'), 3000);
      else say(Tx`המפה נשמרה בטלפון ✓ (${trails} קטעי שבילים מסומנים)`, 5000);
    } catch (e) {
      // עדכון שקט שנכשל או שפינה את הדרך – ינסה שוב מחר, לא בכל פתיחה
      if (quiet) markArea(bbox, Date.now() - REFRESH_MS + 864e5);
      if (signal.aborted) return; // פינה את הדרך להורדה שהמשתמש ביקש
      console.error(e);
      const msg = e.message || String(e);
      if (area) dlErr = msg;
      else if (!quiet) toast(Tx('ההורדה נכשלה: ') + msg + Tx('. נסו שוב.'), 6000);
    } finally {
      if (area) { dlMsg = ''; checkArea(); }
    }
  }

  let mapFC = null;
  let searchIndex = null;
  // הגרסה המוחלקת מחושבת פעם אחת ונשמרת, כדי שהפתיחה תהיה מהירה
  // העיגול מחושב בזיכרון בכל פתיחה ולא נשמר – כך הוא לא תופס נפח בטלפון.
  let smoother = null;
  db.del('mapsmooth').catch(() => {}); // ניקוי העותק השמור מגרסאות קודמות
  // העיבוד לתצוגה (צבעים משותפים, חידוד הקצוות, עיגול) – ב-display.js, משותף לדף ול-Worker שבונה את האריחים
  const { taperSplit, sharedV, taperTrails, markShared } = Display;
  // ---------- אחסון ועיבוד לפי משבצת ----------
  // כל משבצת (0.1°) נשמרת לחוד ב-IndexedDB (`cell:i_j`) ומעובדת לחוד לתצוגה (צבעים משותפים, עיגול, חידוד);
  // המפה מקבלת רק את מה שהשתנה (updateData). mapFC – כל המשבצות יחד בזיכרון, לשאר האפליקציה (חיפוש, מידע, ניתוב).
  // פעם: קובץ אחד לכל המפות – כל משבצת שירדה קראה, מיזגה, שמרה ושלחה למפה את כולן מחדש (3 שנ' למשבצת ב-25 משבצות)
  const cellData = new Map(); // key → { fc, disp: [features עם id], ends: Set }
  const cellIdx = (k) => { const [i, j] = k.split('_').map(Number); return i * 1000 + j; };
  const keyBox = (k) => { const [i, j] = k.split('_').map(Number); return cellBox(i, j); };
  const ckey = (i, j) => i + '_' + j;
  // המשבצות שהמלבן נוגע בהן (חצי-פתוח: קו על הגבול שייך לאחת)
  function cellsOf(b) {
    const out = [];
    for (let i = Math.floor(b[0] / CELL + 1e-9); i < Math.ceil(b[2] / CELL - 1e-9); i++)
      for (let j = Math.floor(b[1] / CELL + 1e-9); j < Math.ceil(b[3] / CELL - 1e-9); j++) out.push(ckey(i, j));
    return out;
  }
  const inter = (a, b) => [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])];
  // נתונים חדשים של מלבן → למשבצות. משבצת שהמלבן מכסה כולה – מוחלפת; חלקית (אזור ישן שאינו משבצת) – ממוזגת
  async function saveFresh(bbox, fresh) {
    const keys = cellsOf(bbox);
    for (const k of keys) {
      const cb = keyBox(k), part = inter(cb, bbox);
      let cfc = keys.length === 1 && covers(bbox, cb) ? fresh : { ...OSM.clipToBox(fresh, part), bbox: part };
      if (!covers(bbox, cb)) {
        const old = cellData.get(k)?.raw || (await db.get('cell:' + k).catch(() => null));
        if (old) cfc = OSM.merge(old, cfc);
      }
      cfc = { type: 'FeatureCollection', features: cfc.features, bbox: cb };
      await db.set('cell:' + k, cfc);
      cellData.set(k, { raw: cfc });
    }
    return keys;
  }
  // הכנה קלה לכל משבצת (גם כשלא מוצגת – הניתוב, החיפוש וההזזה של המסלול צריכים): צבעים משותפים, "לאופניים בלבד"
  // על שביל מסומן, וקצוות הקווים (לעיגול המסלול)
  function prepCell(k) {
    const c = cellData.get(k), fc = c.raw;
    const trailGeoms = markShared(fc);
    // דרך שעובר עליה שביל הליכה מסומן – לא "לאופניים בלבד" (ב-OSM סימנו שבילים משותפים כ-bicycle=designated)
    for (const f of fc.features) if (f.properties.b && f.properties.k === 'road' && trailGeoms.has(JSON.stringify(f.geometry.coordinates))) delete f.properties.b;
    c.ends = new Set();
    for (const f of fc.features) if (f.geometry.type === 'LineString') { const q = f.geometry.coordinates; c.ends.add(q[0][0] + ',' + q[0][1]); c.ends.add(q[q.length - 1][0] + ',' + q[q.length - 1][1]); }
    return trailGeoms;
  }
  // אחרי שינוי במשבצות: התמונה הכוללת בזיכרון, ומה שצריך להתעדכן ממנה
  function rebuildAll() {
    const feats = [];
    for (const c of cellData.values()) for (const f of c.raw.features) feats.push(f);
    const bs = [...cellData.values()].map((c) => c.raw.bbox).filter(Boolean);
    mapFC = { type: 'FeatureCollection', features: feats, ...(bs.length ? { bbox: bs.reduce((u, b) => [Math.min(u[0], b[0]), Math.min(u[1], b[1]), Math.max(u[2], b[2]), Math.max(u[3], b[3])]) } : {}) };
    mapVer++;
    buildSharedIdx(mapFC);
    pieceCache = null; // הקטעים המשותפים השתנו
    updateEnvelope(); // אחרי mapFC – שמות האזורים לפי היישובים שבהם
    updateOverviewHi(); // האזורים השמורים השתנו (הורדה / מחיקה)
    searchIndex = null;
    // עיגול המסלול – באותן נקודות צומת כמו השבילים במפה (כל המשבצות)
    const cells = [...cellData.values()];
    smoother = smoothLevel() ? Geo.smootherWith((key) => cells.some((c) => c.ends?.has(key)), smoothLevel()) : null;
    // המסלול המוצג: מתקנים קטעים שלא עוגלו, ומזיזים עם הקווים המשותפים
    if (active && !plan) { fixActiveSegs(); map.getSource('route')?.setData(routeFeatures(active.segs)); }
    graphStale();
  }
  let mapVer = 0; // עולה בכל שינוי בנתונים – רשת השבילים נבנית מחדש
  // משבצות שהשתנו (ירדו / נמחקו): הכנה קלה, האריחים הווקטוריים שלהן נבנים מחדש (או נמחקים), והמפה מתרעננת שם
  async function cellsChanged(keys) {
    for (const k of keys) if (cellData.has(k)) prepCell(k);
    rebuildAll();
    await Promise.all(keys.map((k) => (cellData.has(k) ? vtBuild(k) : vtDrop(k))));
  }
  // פתיחה: כל המשבצות מהזיכרון של הטלפון, מעובדות אחת-אחת (בלי לתקוע את הדף), ואז למפה בבת אחת
  async function loadCells() {
    // אילו משבצות כבר יש להן אריחים (רק המפתחות – האריחים עצמם נטענים כשהמפה מבקשת)
    for (const k of await db.keys(VT_KEY).catch(() => [])) vtKnown.add(k.slice(VT_KEY.length));
    for (const k of await db.keys(VT_OLD).catch(() => [])) { const c = k.slice(VT_OLD.length); if (!vtKnown.has(c)) vtOld.add(c); }
    vtReadyRes();
    let rows = await db.range('cell:').catch(() => []);
    if (!rows.length) rows = await migrateMapdata();
    for (const [k, fc] of rows) cellData.set(k.slice(5), { raw: fc });
    if (!cellData.size) return false;
    await mapReady;
    // הכנה קלה לכולן (בלי לתקוע – כמה בכל פעם); לתצוגה – רק מה שבאזור (בפתיחה על כל הארץ – כלום)
    let t0 = performance.now();
    for (const k of cellData.keys()) {
      prepCell(k);
      if (performance.now() - t0 > 40) { await new Promise((r) => setTimeout(r, 0)); t0 = performance.now(); }
    }
    rebuildAll();
    // משבצות בלי אריחים וקטוריים (שמורות מגרסה קודמת) – נבנים ברקע, הקרובות למרכז קודם
    const c0 = map.getCenter(), dist = (k) => { const b = keyBox(k); return Math.hypot((b[0] + b[2]) / 2 - c0.lng, (b[1] + b[3]) / 2 - c0.lat); };
    const missing = [...cellData.keys()].filter((k) => !vtKnown.has(k)).sort((a, b) => dist(a) - dist(b));
    if (missing.length) { toast(Tx('מכין את המפות לתצוגה מהירה…'), 3000); for (const k of missing) vtBuild(k); }
    return true;
  }
  // מעבר חד-פעמי מהשמירה הישנה (כל המפות ב-`mapdata`) לשמירה לפי משבצת
  async function migrateMapdata() {
    const old = await db.get('mapdata').catch(() => null);
    if (!old?.features?.length) return [];
    let bb = old.bbox;
    if (!bb) { const [[w, so], [e, n]] = Geo.bounds(old.features.flatMap((f) => (f.geometry.type === 'Point' ? [f.geometry.coordinates] : f.geometry.coordinates))); bb = [w, so, e, n]; }
    const keys = cellsOf(bb);
    const rows = [];
    for (const k of keys) {
      const cb = keyBox(k), part = OSM.clipToBox(old, cb);
      if (part.features.length) rows.push(['cell:' + k, { type: 'FeatureCollection', features: part.features, bbox: cb }]);
    }
    for (const [k, v] of rows) await db.set(k, v);
    await db.del('mapdata').catch(() => {});
    return rows;
  }
  // ---------- המפה השמורה מתעדכנת לבד ----------
  // אזורים שהורדו (localStorage `dlAreas`: [{b, t}]). פעם בשבועיים – עדכון שקט ברקע;
  // אזור חדש שמגיעים אליו (בזום קרוב, עם אינטרנט) – מורד לבד. בלי חיבור / חיסכון בנתונים – לא מורידים.
  const REFRESH_MS = 14 * 864e5;
  const dlAreas = () => { try { return JSON.parse(localStorage.getItem('dlAreas')) || []; } catch { return []; } };
  function markArea(b, t = Date.now()) {
    const list = dlAreas().filter((a) => a.b.join() !== b.join());
    list.push({ b, t });
    try { localStorage.setItem('dlAreas', JSON.stringify(list)); } catch { /* ignore */ }
  }
  const netOk = () => navigator.onLine && !navigator.connection?.saveData;
  // ---------- הורדה בריבועים קבועים (0.1° ≈ 9×11 ק"מ): בלי חפיפות וחתיכות קטנות; הורדה שנייה – רק מה שחסר ----------
  const CELL = 0.1;
  const cellBox = (i, j) => [i * CELL, j * CELL, (i + 1) * CELL, (j + 1) * CELL].map((v) => +v.toFixed(4));
  const covers = (b, c) => b[0] <= c[0] + 1e-6 && b[1] <= c[1] + 1e-6 && b[2] >= c[2] - 1e-6 && b[3] >= c[3] - 1e-6;
  // מלבן פחות מלבן – מה שנשאר (עד 4 מלבנים)
  function rectMinus(r, b) {
    if (b[0] >= r[2] || b[2] <= r[0] || b[1] >= r[3] || b[3] <= r[1]) return [r];
    const out = [], y0 = Math.max(r[1], b[1]), y1 = Math.min(r[3], b[3]);
    if (b[1] > r[1]) out.push([r[0], r[1], r[2], b[1]]);
    if (b[3] < r[3]) out.push([r[0], b[3], r[2], r[3]]);
    if (b[0] > r[0]) out.push([r[0], y0, b[0], y1]);
    if (b[2] < r[2]) out.push([b[2], y0, r[2], y1]);
    return out;
  }
  // אזורים שנוגעים או חופפים – אזור אחד (במעטפת וב"מפות שמורות"): שם, גבולות, ותאריך העדכון הישן ביותר
  function areaGroups() {
    const list = dlAreas(), par = list.map((_, i) => i);
    const find = (i) => (par[i] === i ? i : (par[i] = find(par[i])));
    const touch = (a, b) => a[0] <= b[2] + 1e-6 && b[0] <= a[2] + 1e-6 && a[1] <= b[3] + 1e-6 && b[1] <= a[3] + 1e-6;
    for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) if (touch(list[i].b, list[j].b)) par[find(i)] = find(j);
    const groups = new Map();
    list.forEach((a, i) => { const r = find(i); if (!groups.has(r)) groups.set(r, []); groups.get(r).push(a); });
    return [...groups.values()].map((areas) => {
      const bbox = areas.reduce((u, { b }) => [Math.min(u[0], b[0]), Math.min(u[1], b[1]), Math.max(u[2], b[2]), Math.max(u[3], b[3])], areas[0].b);
      const big = areas.map((a) => a.b).sort((a, b) => (b[2] - b[0]) * (b[3] - b[1]) - (a[2] - a[0]) * (a[3] - a[1]))[0];
      const name = areas.some((a) => a.b.join() === CARMEL.join()) ? Tx('הכרמל') : areaName(bbox);
      return { areas, bbox, big, name, t: Math.min(...areas.map((a) => a.t || Date.now())) };
    });
  }
  // האזורים השמורים השתנו – המעטפת, המפה הכללית שמחוצה להם, והריבועים שעוד חסרים
  function areasChanged() { updateEnvelope(); updateOverviewHi(); checkArea(); }
  loadCells().then((has) => {
    if (has) {
      // חימום: מיד כשהמפה עומדת (אחרי הפתיחה)
      if (map.loaded() && !map.isMoving()) vtWarm(); else map.once('idle', () => vtWarm());
      // מפה מגרסה ישנה (בלי תאריך) – נחשבת עדכנית; העדכון הבא בעוד שבועיים
      const list = localStorage.getItem('dlAreas') == null ? [{ b: CARMEL, t: 0 }] : dlAreas();
      if (list.some((a) => !a.t)) try { localStorage.setItem('dlAreas', JSON.stringify(list.map((a) => ({ ...a, t: a.t || Date.now() })))); } catch { /* ignore */ }
      // עדכון שקט של האזור הישן ביותר
      const old = dlAreas().sort((a, b) => a.t - b.t)[0];
      if (old && Date.now() - old.t > REFRESH_MS && netOk()) setTimeout(() => downloadArea(old.b, { quiet: true }), 8000);
      // תיקון "אסור להולכי רגל" (v313: access=no + foot=yes – סגור לרכב בלבד): פעם אחת מרעננים בשקט כל משבצת
      // שמורה שהקובץ שלה השתנה מאז שירדה, אחת אחרי השנייה (הורדה של המשתמש קודמת)
      if (!localStorage.getItem('fnFix') && netOk()) setTimeout(async () => {
        try {
          const list = dlAreas().filter((a) => Math.abs(a.b[2] - a.b[0] - CELL) < 1e-6);
          const ch = list.length ? await OSM.changedSince(list) : [];
          for (let i = 0; i < list.length; i++) {
            if (!ch[i]) continue;
            while (dlJob) await dlJob.done.catch(() => 0);
            if (!netOk()) return; // ננסה בפתיחה הבאה
            await downloadArea(list[i].b, { quiet: true });
          }
          localStorage.setItem('fnFix', '1');
        } catch { /* ננסה בפתיחה הבאה */ }
      }, 15000);
      // נתוני הגובה של כל האזורים השמורים – משלימים ברקע מה שחסר (מה שכבר במטמון חוזר מיד, בלי רשת)
      if (netOk()) setTimeout(() => Promise.all(dlAreas().map((ar) => Elev.prefetch(ar.b).catch(() => 0)))
        .then(() => { if (active && prof === false) loadProfile(); }), 12000);
    }
    // פעם ראשונה: אין הורדה אוטומטית ואין מסך פתיחה – המפה הכללית של כל הארץ כבר באפליקציה; מתקרבים לאזור ומורידים אותו
    checkArea();
    resumeBatch(); // הורדה שנקטעה (האפליקציה נסגרה באמצע) – ממשיכים
  });
  // ---------- מפות שמורות: רשימה ומחיקה (בחלון השכבות, תחת "עוד") ----------
  const inBox = (b) => (c) => c[0] >= b[0] && c[0] <= b[2] && c[1] >= b[1] && c[1] <= b[3];
  const touchesBox = (f, test) => (f.geometry.type === 'Point' ? test(f.geometry.coordinates) : f.geometry.coordinates.some(test));
  const PLACE_RANK = { city: 0, town: 1, village: 2, suburb: 3, hamlet: 4, neighbourhood: 5, locality: 6 };
  function areaName(b) {
    if (b.join() === CARMEL.join()) return Tx('הכרמל');
    const cx = (b[0] + b[2]) / 2, cy = (b[1] + b[3]) / 2, inside = inBox(b);
    let best = null, bestScore = Infinity;
    for (const f of mapFC?.features || []) {
      if (f.properties.k !== 'place' || !inside(f.geometry.coordinates)) continue;
      const [x, y] = f.geometry.coordinates;
      const score = (PLACE_RANK[f.properties.t] ?? 7) * 10 + Math.hypot(x - cx, y - cy) / (b[2] - b[0]);
      if (score < bestScore) { bestScore = score; best = f.properties.n; }
    }
    return best || Tx('אזור ללא שם');
  }
  const fmtSize = (n) => '\u2066' + (n > 1e6 ? (n / 1e6).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1e3)) + ' KB') + '\u2069'; // בידוד: "KB 1" → "1 KB"
  // ---------- ניהול מפות – בשיטוט עצמו, והדוק משתנה לפי מה שנבחר (פעם: מצב "מפות" נפרד מכפתור בכלים).
  // נגיעה במשבצת בלי מפה – בחירה להורדה (תכלת); לחיצה ארוכה על מפה שמורה (או "בחירה" בחלון המידע) – בחירה לניהול (אדום),
  // ואז נגיעות מוסיפות/מורידות משבצות. כשיש בחירה – הדוק במצב `areas`: מידע + ביטול · הורדה / עדכון · מחיקה
  const SEL_Z0 = 8.4, SEL_Z1 = 11.2; // זום האמצע: נגיעה במשבצת שמורה – בחירה (מחיקה/עדכון)
  const areaSel = new Set(); // מפות שמורות שנבחרו (מפתח b.join())
  const dlSel = new Set(); // משבצות בלי מפה שנבחרו להורדה (מפתח c.join())
  const DL_MAX = 20; // משבצות בכל הורדה – השרתים הציבוריים עמוסים
  let areasUpd = new Set(), updChecked = new Set(), areasChecking = false, areasBusy = ''; // עדכונים; בדיקה / הורדה שרצות
  let batchShown = false; // ההורדה שרצה מוצגת בדוק (אחרי "סגירה" – רק השורה הקטנה מעל "מסלולים")
  const inMaps = () => !!(areaSel.size || (batchShown && batchQ)); // בחירה להורדה – כפתור על המשבצת, לא בדוק
  const sizeOf = (boxes) => {
    const tests = boxes.map(inBox);
    let size = 0;
    for (const f of mapFC?.features || []) if (tests.some((t) => touchesBox(f, t))) size += JSON.stringify(f).length;
    return size;
  };
  const savedAt = (lng, lat) => {
    let best = null, ba = Infinity;
    for (const a of dlAreas()) { // כמה משבצות חופפות – הקטנה
      if (lng >= a.b[0] && lng <= a.b[2] && lat >= a.b[1] && lat <= a.b[3]) { const ar = (a.b[2] - a.b[0]) * (a.b[3] - a.b[1]); if (ar < ba) { ba = ar; best = a; } }
    }
    return best;
  };
  const bEl = (t) => Object.assign(document.createElement('b'), { textContent: t });
  function renderAreasMap() {
    const list = dlAreas(), groups = areaGroups();
    for (const k of [...areaSel]) if (!list.some((a) => a.b.join() === k)) areaSel.delete(k);
    // כשבוחרים מפות שמורות – כל המשבצות השמורות מסומנות (כדי לראות מה אפשר להוסיף), הנבחרות באדום
    const feats = !areaSel.size ? [] : list.map((a) => ({ type: 'Feature', properties: { sel: areaSel.has(a.b.join()) ? 1 : 0, upd: areasUpd.has(a.b.join()) ? 1 : 0 },
      geometry: { type: 'Polygon', coordinates: [[[a.b[0], a.b[1]], [a.b[2], a.b[1]], [a.b[2], a.b[3]], [a.b[0], a.b[3]], [a.b[0], a.b[1]]]] } }));
    map.getSource('areas-del')?.setData({ type: 'FeatureCollection', features: feats });
    const sel = list.filter((a) => areaSel.has(a.b.join()));
    const busy = !!(batchShown && batchQ), on = navigator.onLine;
    $('ab-close').querySelector('span').textContent = busy ? Tx('סגירה') : Tx('ביטול');
    $('ab-stop').hidden = !busy;
    $('ab-upd').hidden = busy || !sel.some((a) => areasUpd.has(a.b.join())) || !on || !!batchQ;
    $('ab-del').hidden = busy || !sel.length;
    const info = $('ab-info');
    if (busy) return (info.textContent = areasBusy || Tx('מוריד…'));
    if (!sel.length) return (info.textContent = '');
    const nUpd = sel.filter((a) => areasUpd.has(a.b.join())).length;
    const upd = areasChecking ? Tx(' · בודק עדכונים…') : nUpd ? (sel.length === 1 ? Tx(' · יש עדכון') : Tx` · יש עדכון ל-${nUpd}`) : '';
    if (sel.length === 1) {
      const a = sel[0];
      return info.replaceChildren(bEl(Tx('משבצת שמורה')),
        document.createTextNode(` · ${fmtSize(sizeOf([a.b]))}${a.t ? Tx(' · עודכן ') + new Date(a.t).toLocaleDateString(Tx.en ? 'en-GB' : 'he-IL') : ''}${upd}`));
    }
    info.replaceChildren(bEl(Tx`נבחרו ${sel.length} משבצות`), document.createTextNode(` · ${fmtSize(sizeOf(sel.map((a) => a.b)))}${upd}`));
  }
  // בדיקת עדכונים – רק למשבצות שנבחרו (ופעם אחת לכל משבצת): האם ב-OSM יש שבילים/דרכים חדשים מאז שהורדה
  async function checkAreaUpdates() {
    const list = dlAreas().filter((a) => a.t && areaSel.has(a.b.join()) && !updChecked.has(a.b.join()));
    if (!list.length || !navigator.onLine || areasChecking) return;
    areasChecking = true; renderAreasMap();
    try {
      const res = await OSM.changedSince(list);
      list.forEach((a, i) => { updChecked.add(a.b.join()); if (res?.[i]) areasUpd.add(a.b.join()); }); // גם כשאין תשובה – לא שוב ושוב
    } catch (e) { console.warn('בדיקת עדכונים', e); list.forEach((a) => updChecked.add(a.b.join())); }
    areasChecking = false;
    mapsChanged();
    if (res0()) checkAreaUpdates(); // נבחרו עוד בינתיים
  }
  const res0 = () => dlAreas().some((a) => a.t && areaSel.has(a.b.join()) && !updChecked.has(a.b.join())) && navigator.onLine;
  // הבחירה השתנתה: המפה, הדוק (מצב `areas` כשיש בחירה), השורה הקטנה ו"חזור"
  function mapsChanged() {
    renderAreasMap();
    placeDlHere();
    placeStop();
    if ((dockMode() === 'areas') !== ($('dock').dataset.mode === 'areas')) renderDock();
    setTimeout(syncBack);
  }
  function clearMaps() {
    clearTimeout(selTimer); clearTimeout(delArm); delArm = 0;
    areaSel.clear(); dlSel.clear(); batchShown = false;
    mapsChanged();
  }
  let areaLast = null; // המשבצת השמורה שנבחרה אחרונה – עליה כפתורי "מחיקה" / "עדכון"
  // בחירה למחיקה מתבטלת לבד: אחרי 5 שניות בלי נגיעה בה, או בזום רחוק מאוד (מתחת ל-8 – כשרואים רק מעטפות)
  const SEL_IDLE = 5000;
  let selTimer = 0;
  const armSelTimer = () => { clearTimeout(selTimer); if (areaSel.size) selTimer = setTimeout(() => { areaLast = null; clearMaps(); }, SEL_IDLE); };
  map.on('zoomend', () => { if (areaSel.size && map.getZoom() < 8) { areaLast = null; clearMaps(); } });
  // בחירה להורדה (v411): רק מהזום שבו רואים את המשבצות (מרחוק הן כמעט פיקסלים – נגיעה אקראית בחרה), ומתבטלת לבד –
  // אחרי 20 שניות בלי נגיעה בבחירה, או בזום רחוק. בתכנון – לא (שם הבחירה שומרת את הנקודה שממתינה)
  const DL_PICK_Z = 8.6, DL_IDLE = 20000;
  let dlTimer = 0;
  const dropDlSel = () => { clearTimeout(dlTimer); if (!dlSel.size || dockMode() === 'plan') return; dlSel.clear(); dlLast = null; mapsChanged(); };
  const armDlTimer = () => { clearTimeout(dlTimer); if (dlSel.size && dockMode() !== 'plan') dlTimer = setTimeout(dropDlSel, DL_IDLE); };
  map.on('zoomend', () => { if (dlSel.size && map.getZoom() < 8) dropDlSel(); });
  // רמז למחווה: "לחיצה ארוכה…" – אחרי נגיעה במשבצת שמורה ובסוף הורדה, 3 פעמים בסך הכול (localStorage hintLong).
  // מחכים רגע: נגיעה כפולה / זום / הזזה – זה לא ניסיון לבחור, אין רמז
  const HINT_LONG = Tx('לחיצה ארוכה על משבצת שמורה – מחיקה או עדכון');
  const hintLeft = () => { try { return 3 - (+localStorage.getItem('hintLong') || 0); } catch { return 0; } };
  const hintUsed = () => { try { localStorage.setItem('hintLong', 4 - hintLeft()); } catch { /* ignore */ } };
  let hintT = 0;
  function hintLong() {
    clearTimeout(hintT);
    if (hintLeft() > 0) hintT = setTimeout(() => { hintUsed(); toast(HINT_LONG, 3500); }, 450);
  }
  for (const ev of ['dblclick', 'zoomstart', 'movestart']) map.on(ev, () => clearTimeout(hintT));
  function selectSaved(a) {
    const k = a.b.join();
    clearTimeout(delArm); delArm = 0;
    dlSel.clear();
    areaSel.has(k) ? areaSel.delete(k) : areaSel.add(k);
    areaLast = areaSel.has(k) ? a.b : [...areaSel].map(keyCell).pop() || null;
    armSelTimer();
    mapsChanged();
    clearTimeout(selectSaved.t); selectSaved.t = setTimeout(checkAreaUpdates, 400);
  }
  // נגיעה במפה: כשיש בחירה של מפות שמורות – מוסיפה/מורידה משבצת שמורה; משבצת בלי מפה – בחירה להורדה (בכל זום; מרחוק –
  // גם מתקרבים אליה). בלי בחירה, נגיעה במפה שמורה – המידע הרגיל (ובו "בחירה")
  map.on('click', (e) => {
    if (plan || showingRoute() || Date.now() - longPressAt < 800) return;
    const { lng, lat } = e.lngLat;
    const a = savedAt(lng, lat);
    if (a && !batchQ?.cells.slice(batchQ.done).some((x) => x.join() === a.b.join())) {
      // בחירה לניהול (מחיקה/עדכון) – רק בלחיצה ארוכה. נגיעה רגילה לא בוחרת (פעם בזום האמצע כן – הפריעה לזום:
      // נגיעה כפולה בחרה וביטלה, ו"מחיקה" צץ מתחת לאצבע); בזום האמצע – רמז, כמה פעמים בהתחלה.
      // כשכבר יש בחירה (מלחיצה ארוכה) – נגיעה מוסיפה/מורידה משבצת שמורה (מחיקה מרובה)
      const z = map.getZoom();
      if (!areaSel.size) {
        if (envFit(lng, lat)) { e.shvSel = true; return; }
        if (z >= SEL_Z0 && z < SEL_Z1) hintLong();
        return;
      }
      e.shvSel = true;
      return selectSaved(a);
    }
    // נבחרו מפות שמורות ונגעו מחוץ להן – הבחירה מתבטלת (ולא בוחרים משבצת להורדה באותה נגיעה)
    if (areaSel.size) { e.shvSel = true; areaLast = null; return clearMaps(); }
    const busy = batchQ?.cells.slice(batchQ.done).find((x) => lng >= x[0] && lng < x[2] && lat >= x[1] && lat < x[3]);
    if (busy || stopCell) { // נגיעה במשבצת שבהורדה/ממתינה – כפתור "עצירה" באמצעה; נגיעה נוספת / במקום אחר – נעלם
      const same = busy && stopCell && busy.join() === stopCell.join();
      stopCell = busy && !same ? busy : null;
      placeStop();
      if (busy) { e.shvSel = true; return; }
    }
    const c = missCell(lng, lat);
    if (!c || !canPick(c)) return;
    const k = c.join();
    if (map.getZoom() < DL_PICK_Z && !dlSel.has(k)) return;
    e.shvSel = true;
    areaSel.clear();
    if (dlSel.has(k)) dlSel.delete(k);
    else if (dlSel.size >= DL_MAX) return toast(Tx`עד ${DL_MAX} משבצות בכל הורדה`, 2500);
    else dlSel.add(k);
    dlLast = dlSel.has(k) ? c : [...dlSel].map(keyCell).pop() || null;
    mapsChanged();
    armDlTimer();
  });
  $('ab-close').addEventListener('click', () => (batchShown && batchQ ? ((batchShown = false), mapsChanged()) : clearMaps()));
  $('ab-stop').addEventListener('click', () => stopBatch());
  // מחיקה – מיד, בלי חלון אישור: המשבצות נעלמות, והנתונים נמחקים ברקע
  $('ab-del').addEventListener('click', () => {
    const sel = dlAreas().filter((a) => areaSel.has(a.b.join()));
    if (!sel.length) return;
    clearMaps();
    deleteAreas(sel.map((a) => a.b)).catch((e) => { console.error(e); toast(Tx('המחיקה נכשלה'), 3000); });
  });
  // עדכון: מורידים מחדש את המשבצות שיש להן עדכון, אחת אחרי השנייה
  // הורדה/עדכון של כמה משבצות, אחת אחרי השנייה. התור נשמר (localStorage dlQueue): כשהאפליקציה ברקע או שהמסך כבה
  // הדפדפן עוצר את הדף, והמשבצת שנקטעה לא נחשבת ככישלון – ממשיכים ממנה כשחוזרים; נסגרה לגמרי / נגמר האינטרנט –
  // ממשיכים בפתיחה הבאה / כשהרשת חוזרת. בזמן ההורדה המסך נשאר דולק (wake lock), כדי שלא יכבה לבד באמצע.
  // משבצת שנכשלה באמת – ממשיכים לבאות, ובסוף אומרים כמה נכשלו ולמה. "סגירה" באמצע – עוצרת
  let batchQ = null, hiddenAt = 0, dlWake = null;
  async function holdScreen(on) {
    if (!on) { dlWake?.release(); dlWake = null; return; }
    if (dlWake || document.hidden) return;
    dlWake = await Platform.keepAwake();
    dlWake?.addEventListener('release', () => (dlWake = null));
  }
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) hiddenAt = Date.now();
    else if (batchQ) holdScreen(true);
    else resumeBatch();
  });
  // הורדה ממש ברקע (Background Fetch, כרום באנדרואיד): נרשמת כבר בתחילת ההורדה, כשהאפליקציה פתוחה (שנרשמה ביציאה
  // מהאפליקציה – כרום השהה אותה עד שחוזרים: "נראה כאילו מוריד ברקע", אבל לא). הדף לוקח כל משבצת מהרשומה שלה ברגע
  // שהיא מוכנה; כשיוצאים – ההורדה ממשיכה במערכת (התראה), וה-SW שומר את התשובות (sw.js) לעיבוד כשחוזרים.
  // משבצת שהשרת דחה ברקע / ההורדה ברקע תקועה (75 שנ' בלי בית אחד כשהאפליקציה פתוחה) – יורדת כרגיל, עם החלפת שרתים
  const bgFetch = () => Platform.backgroundFetch();
  async function startBg(q) {
    const bf = await bgFetch();
    if (!bf || q.cancel || q.done >= q.cells.length) return;
    // רק משבצות בלי קובץ מוכן (Overpass – דקה ויותר). משבצת עם קובץ יורדת ישר בדף, בשנייה: ההורדה ברקע של אנדרואיד
    // מתחילה לאט ומורידה אחד-אחד (גם את אריחי הגובה), והדף חיכה לה – "מפה בהורדה…" נתקע על ~30% הרבה זמן
    await OSM.tileIndex();
    const cells = q.cells.slice(q.done).filter((c) => !OSM.bgUrl(c).includes('/tiles/'));
    if (!cells.length) return;
    const data = await caches.open('shvilim-data');
    const tiles = [];
    for (const u of new Set(cells.flatMap((c) => Elev.prefetchUrls(c)))) if (!(await data.match(u))) tiles.push(u);
    const id = 'maps-' + Date.now();
    try {
      q.srv = OSM.goodSrv(); // אותו שרת גם כשמחפשים את התשובות (במטמון / ברשומות)
      q.urls = Object.fromEntries(cells.map((c) => [c.join(), OSM.bgUrl(c, q.srv)])); // הכתובת נשמרת – גם אחרי פתיחה מחדש
      await bf.fetch(id, [...Object.values(q.urls), ...tiles], {
        title: cells.length > 1 ? Tx`מוריד מפות של ${cells.length} משבצות` : Tx('מוריד את מפות האזור'),
        icons: [{ src: 'icons/icon-192.png', sizes: '192x192', type: 'image/png' }],
      });
    } catch (e) { bgLog('register', e.message); return console.warn('background fetch', e); }
    q.bg = id;
    saveQueue(q);
  }
  const bgLog = (why, x) => { try { localStorage.setItem('bgFail', JSON.stringify({ why, x, t: Date.now() })); } catch { /* ignore */ } };
  async function endBg(q, abort) {
    if (!q.bg) return;
    if (abort) (await (await bgFetch())?.get(q.bg).catch(() => null))?.abort();
    delete q.bg;
    saveQueue(q);
  }
  // התשובה למשבצת מההורדה ברקע שרצה (מחכים לה); null – לא הצליח ברקע, מורידים כרגיל
  async function fromBg(q, c) {
    // משבצת עם קובץ מוכן – יורדת ישר בדף, גם אם נרשמה ברקע בגרסה קודמת (הורדה שנתקעה אצל המשתמש משתחררת)
    const bu = q.urls?.[c.join()];
    if (q.urls && (!bu || bu.includes('/tiles/'))) return null;
    const f = await (await bgFetch())?.get(q.bg).catch(() => null);
    if (!f) { await endBg(q); return null; } // נגמרה (ה-SW שמר במטמון – takeBg)
    const rec = await f.match(q.urls?.[c.join()] || OSM.bgUrl(c, q.srv)).catch(() => null);
    if (!rec) return null;
    let last = f.downloaded, since = Date.now();
    const res = await new Promise((resolve) => {
      let iv = 0;
      const fin = (v) => { clearInterval(iv); resolve(v); };
      rec.responseReady.then(fin, () => fin(null));
      iv = setInterval(() => {
        if (q.cancel) return fin(null);
        if (f.downloaded !== last || document.hidden) { last = f.downloaded; since = Date.now(); }
        else if (Date.now() - since > 75000) { bgLog('stalled'); toast(Tx('ההורדה ברקע לא מתקדמת – ממשיכים כאן'), 3000); endBg(q, true); fin(null); }
        if (f.result) setTimeout(() => fin(null), 3000);
      }, 1000);
    });
    if (!res) return null;
    if (!res.ok) { bgLog('status', res.status); return null; }
    try { return OSM.fromJson(await res.json(), c); } catch { return null; }
  }

  async function takeBg(c) {
    if (!self.caches) return null;
    const cache = await caches.open('shvilim-bg'), u = batchQ?.urls?.[c.join()] || OSM.bgUrl(c, batchQ?.srv);
    const res = await cache.match(u);
    if (!res) return null;
    try { return OSM.fromJson(await res.json(), c); } catch { return null; } finally { cache.delete(u); }
  }
  const whenVisible = () => (!document.hidden ? Promise.resolve() : new Promise((r) => {
    const f = () => { if (!document.hidden) { document.removeEventListener('visibilitychange', f); r(); } };
    document.addEventListener('visibilitychange', f);
  }));
  const saveQueue = (q) => { try { q ? localStorage.setItem('dlQueue', JSON.stringify(q)) : localStorage.removeItem('dlQueue'); } catch { /* ignore */ } };
  async function runBatch(q) {
    if (batchQ || areasBusy) return;
    if (!q.bg && self.caches) await caches.delete('shvilim-bg').catch(() => {}); // שאריות מהורדות קודמות
    batchQ = q; saveQueue(q);
    progress('start');
    showBusy();
    if (!q.bg && navigator.onLine) await startBg(q);
    let retries = 0, ahead = null;
    while (q.done < q.cells.length && !q.cancel) {
      await whenVisible();
      const c = q.cells[q.done], n = q.cells.length;
      progress('start');
      let pre = await takeBg(c);
      // ירדה כבר במקביל לקודמת (קובץ מוכן)
      if (!pre && ahead?.c === c) pre = await ahead.p;
      ahead = null;
      if (!pre && q.bg) pre = (await fromBg(q, c)) || (await takeBg(c));
      // המשבצת הבאה (קובץ מוכן + אריחי הגובה) – יורדת כבר עכשיו, בזמן שהזו מעובדת ונשמרת
      const nx = q.cells[q.done + 1];
      if (nx && navigator.onLine) {
        ahead = { c: nx, p: OSM.fromTile(nx).catch(() => null) };
        Elev.prefetch(nx).catch(() => 0);
      }
      if (q.cancel) break;
      if (!pre && !navigator.onLine) break;
      areasBusy = (pre ? Tx('שומר') : q.kind === 'upd' ? Tx('מעדכן') : Tx('מוריד')) + (n > 1 ? Tx` ${q.done + 1} מתוך ${n}…` : '…');
      showBusy();
      holdScreen(true);
      const t0 = Date.now();
      dlErr = '';
      await downloadArea(c, { area: true, cells: [c], batch: true, pre });
      if (q.cancel) break;
      // נקטע כי הדף הוסתר (מסך כבוי / יצאו מהאפליקציה) או שהרשת נפלה – אותה משבצת שוב, כשחוזרים
      if (dlErr && (document.hidden || hiddenAt >= t0 || !navigator.onLine) && retries++ < 3) continue;
      retries = 0;
      if (dlErr) { q.fails++; q.err = dlErr; } else areasUpd.delete(c.join());
      if (!dlErr) { progress('done'); await progFull(); planCellDone(c); }
      q.done++;
      saveQueue(q);
    }
    if (q.cancel || q.done >= q.cells.length) await endBg(q, true);
    holdScreen(false);
    batchQ = null; areasBusy = '';
    const n = q.cells.length;
    showBusy();
    if (q.cancel) return void saveQueue(null);
    if (q.done < n) return toast(Tx('אין אינטרנט – ההורדה תמשיך כשהחיבור יחזור'), 4000); // התור נשאר שמור
    saveQueue(null);
    const upd = q.kind === 'upd';
    if (q.fails) toast(Tx.en ? `${upd ? 'Update' : 'Download'} failed${n > 1 ? ` for ${q.fails} of ${n} cells` : ''}: ${q.err}` : `${upd ? 'העדכון' : 'ההורדה'} נכשל${upd ? '' : 'ה'}${n > 1 ? ` ב-${q.fails} מתוך ${n} משבצות` : ''}: ${q.err}`, 6000);
    else if (!upd && !plan && hintLeft() > 0) { hintUsed(); toast(Tx('המפות נשמרו ✓ · ') + HINT_LONG, 5000); }
    else toast(upd ? Tx('המפות עודכנו ✓') : Tx('המפות נשמרו – אפשר להשתמש בהן בלי אינטרנט ✓'), 3000);
  }
  function resumeBatch() {
    let q = null;
    try { q = JSON.parse(localStorage.getItem('dlQueue')); } catch { /* ignore */ }
    if (q?.cells?.length && q.done < q.cells.length && (navigator.onLine || q.bg) && !batchQ) runBatch(q);
  }
  addEventListener('online', resumeBatch);
  navigator.serviceWorker?.addEventListener('message', (e) => { if (e.data === 'bg-done' && !document.hidden && !batchQ) resumeBatch(); });
  $('ab-upd').addEventListener('click', () => {
    const cells = dlAreas().filter((a) => areaSel.has(a.b.join()) && areasUpd.has(a.b.join())).map((a) => a.b);
    if (!cells.length || batchQ) return;
    areaSel.clear();
    runBatch({ kind: 'upd', cells, done: 0, fails: 0, err: '' });
  });
  // מה שרואים בזמן הורדה/עדכון: שורת המידע במצב מפות, והשורה בדוק (בשיטוט), והמשבצות בתור – בתכלת על המפה
  function showBusy() { if (!batchQ) { batchShown = false; cancelAnimationFrame(progRaf); progRaf = 0; } mapsChanged(); placeStop(); }
  function stopBatch() {
    if (!batchQ) return;
    batchQ.cancel = true;
    dlJob?.ctl.abort(new DOMException('הופסק', 'AbortError'));
  }
  // מוחקים את מה שבתוך האזור – חוץ ממה שנוגע באזור שמור אחר
  async function deleteAreas(bs) {
    if (dlJob?.quiet) { dlJob.ctl.abort(new DOMException('הופסק', 'AbortError')); await dlJob.done; }
    const gone = new Set(bs.map((b) => b.join()));
    const rest = dlAreas().filter((a) => !gone.has(a.b.join()));
    // המשבצות נעלמות מיד (רשימת האזורים, המעטפת והגריד); מחיקת הנתונים והגובה – אחר כך, ברקע
    try { localStorage.setItem('dlAreas', JSON.stringify(rest)); } catch { /* ignore */ }
    areasChanged(); renderAreasMap();
    await new Promise((r) => setTimeout(r, 50));
    // המשבצות שנמחקו – נמחקות; אזור ישן שאינו משבצת שלמה – רק החלק שלו נחתך מהמשבצת (ומה שנוגע באזור שמור אחר נשאר)
    const changed = new Set();
    for (const b of bs) for (const k of cellsOf(b)) {
      const cb = keyBox(k), part = inter(cb, b);
      const keepHere = rest.filter((a) => a.b[0] < cb[2] && a.b[2] > cb[0] && a.b[1] < cb[3] && a.b[3] > cb[1]);
      if (covers(b, cb) && !keepHere.some((a) => covers(a.b, cb))) { cellData.delete(k); await db.del('cell:' + k).catch(() => {}); Elev.dropCell(k); changed.add(k); continue; }
      const c = cellData.get(k);
      if (!c) continue;
      const cut = OSM.merge(c.raw, { type: 'FeatureCollection', features: [], bbox: part });
      c.raw = { type: 'FeatureCollection', features: cut.features, bbox: cb };
      await db.set('cell:' + k, c.raw);
      changed.add(k);
    }
    // גם נתוני הגובה של האזור (מה שלא משותף לאזור אחר)
    const keepUrls = new Set(rest.flatMap((a) => Elev.tileUrls(a.b)));
    const drop = [...new Set(bs.flatMap((b) => Elev.tileUrls(b)))].filter((u) => !keepUrls.has(u));
    if (self.caches) for (const k of await caches.keys()) { const c = await caches.open(k); await Promise.all(drop.map((u) => c.delete(u))); }
    await cellsChanged([...changed]);
    areasChanged();
    renderAreasMap();
  }

  // המשבצות שנבחרו להורדה – לבנות; שבתור – מהבהבות עם "בהורדה" (בלי שורה בדוק; נגיעה במשבצת שבהורדה – "לעצור?")
  let dlMsg = '', dlAll = []; // dlAll – הריבועים החסרים בחלון שסביב המסך, לציור הגריד בלבד (buildGrids); "חסרה?" – cellMissing
  const keyCell = (k) => k.split(',').map(Number);
  const box = (c) => ({ type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [[[c[0], c[1]], [c[2], c[1]], [c[2], c[3]], [c[0], c[3]], [c[0], c[1]]]] } });
  function placeDlHere() {
    { const areas = dlAreas(); for (const k of [...dlSel]) if (!cellMissing(keyCell(k), areas)) dlSel.delete(k); } // כבר הורדה
    const queued = batchQ ? batchQ.cells.slice(batchQ.done) : [];
    const sig = [...dlSel].join('|') + '#' + queued.map((c) => c.join()).join('|');
    if (sig === placeDlHere.sig) return;
    placeDlHere.sig = sig;
    map.getSource('dl-tap')?.setData({ type: 'FeatureCollection', features: [
      ...[...dlSel].map((k) => box(keyCell(k))),
      ...queued.map((c, i) => ({ ...box(c), properties: { q: i ? 2 : 1 } })),
      ...queued.map((c, i) => ({ type: 'Feature', properties: { q: i ? 2 : 1 }, geometry: { type: 'Point', coordinates: [(c[0] + c[2]) / 2, (c[1] + c[3]) / 2] } })),
    ] });
  }
  // v407: הגריד בכל העולם. הרחוק (0.6°) – קווים לכל העולם, פעם אחת. המשבצות החסרות (dl-grid, מזום ~8) – בחלון סביב מה
  // שרואים (מסך מכל צד), ומחושבות מחדש כשהמסך יוצא ממנו או כשהמפות השמורות משתנות. (פעם: לכל המלבן של setMaxBounds.)
  // "חסרה" – cellMissing: לא תלוי בחלון (נגיעה, מסלול שעובר במשבצות רחוקות, בחירה)
  const GRID_Z = 7.8;
  let gridWin = null, gridCoarse = false;
  function cellMissing(c, areas = dlAreas()) {
    if (areas.some((a) => covers(a.b, c))) return false;
    let left = [c];
    for (const a of areas) { if (a.b[0] >= c[2] || a.b[2] <= c[0] || a.b[1] >= c[3] || a.b[3] <= c[1]) continue; left = left.flatMap((r) => rectMinus(r, a.b)); }
    return left.some((r) => r[2] - r[0] > 0.003 && r[3] - r[1] > 0.003); // פס דק (~300 מ') לא נחשב
  }
  const missCell = (lng, lat) => { const c = cellBox(Math.floor(lng / CELL), Math.floor(lat / CELL)); return cellMissing(c) ? c : null; };
  function buildGrids() {
    if (!gridCoarse && map.getSource('dl-grid-c')) {
      gridCoarse = true;
      const coarse = [];
      for (const { m } of GRID_LEVELS) {
        const st = m * CELL, ny = Math.floor(84 / st);
        for (let i = -Math.round(180 / st); i <= Math.round(180 / st); i++) { const x = +(i * st).toFixed(4); coarse.push({ type: 'Feature', properties: { m }, geometry: { type: 'LineString', coordinates: [[x, -ny * st], [x, ny * st]] } }); }
        for (let j = -ny; j <= ny; j++) { const y = +(j * st).toFixed(4); coarse.push({ type: 'Feature', properties: { m }, geometry: { type: 'LineString', coordinates: [[-180, y], [180, y]] } }); }
      }
      map.getSource('dl-grid-c').setData({ type: 'FeatureCollection', features: coarse });
    }
    dlAll = [];
    gridWin = null;
    if (map.getZoom() >= GRID_Z) {
      const b = map.getBounds(), mx = Math.min(3, b.getEast() - b.getWest()), my = Math.min(3, b.getNorth() - b.getSouth());
      const w = b.getWest() - mx, e = b.getEast() + mx, so = Math.max(-84, b.getSouth() - my), n = Math.min(84, b.getNorth() + my);
      gridWin = [w, so, e, n];
      const areas = dlAreas().filter((a) => a.b[0] < e && a.b[2] > w && a.b[1] < n && a.b[3] > so);
      for (let i = Math.floor(w / CELL); i < Math.ceil(e / CELL); i++)
        for (let j = Math.floor(so / CELL); j < Math.ceil(n / CELL); j++) {
          const c = cellBox(i, j);
          if (cellMissing(c, areas)) dlAll.push(c);
        }
    }
    map.getSource('dl-grid')?.setData({ type: 'FeatureCollection', features: dlAll.map((c) => ({ type: 'Feature', properties: {},
      geometry: { type: 'LineString', coordinates: [[c[0], c[1]], [c[2], c[1]], [c[2], c[3]], [c[0], c[3]], [c[0], c[1]]] } })) });
  }
  // המסך יצא מהחלון שחושב (או התקרבנו מרחוק) – מחשבים את המשבצות החסרות סביבו
  map.on('moveend', () => {
    if (map.getZoom() < GRID_Z) return;
    const b = map.getBounds();
    if (!gridWin || b.getWest() < gridWin[0] || b.getSouth() < gridWin[1] || b.getEast() > gridWin[2] || b.getNorth() > gridWin[3]) buildGrids();
  });
  function checkArea() { buildGrids(); placeDlHere(); placeStop(); }
  // כפתור "עצירה" קטן באמצע המשבצת שבהורדה שנגעו בה (באמצע החלק שלה שעל המסך; לא רחב מהמשבצת; כמעט מחוץ למסך – נעלם)
  // כפתורים קטנים על המשבצות עצמן (במקום בדוק): "הורדה" על המשבצת שנבחרה אחרונה, "עצירת ההורדה" על משבצת שבהורדה
  // שנגעו בה – באמצע החלק של המשבצת שעל המסך; לא רחב מהמשבצת, כמעט מחוץ למסך – נעלם.
  // ההתקדמות – המשבצת עצמה מתמלאת בירוק מלמטה למעלה (dl-prog; פעם: פס קטן מתחת ל"בהורדה…")
  let stopCell = null, dlLast = null, progCell = null, progVal = 0, progShown = '';
  const DL_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v11M7 10l5 5 5-5M5 20h14"/></svg>';
  const mk = (cls, html) => { const b = Object.assign(document.createElement('button'), { className: cls }); b.innerHTML = html; document.body.appendChild(b); return b; };
  const stopBtn = mk('dl-here', Tx('עצירת ההורדה')), goBtn = mk('dl-here dl-go', '');
  stopBtn.addEventListener('click', () => { stopCell = null; placeStop(); stopBatch(); });
  // המשבצת שיורדת עכשיו – כפתור "מפה בהורדה…" באותו מקום ובאותה צורה; נגיעה בו מחליפה אותו ל"עצירת ההורדה"
  const busyBtn = mk('dl-here dl-busy', '');
  busyBtn.addEventListener('click', () => { stopCell = progCell; placeStop(); });
  // מפות שמורות שנבחרו (לחיצה ארוכה): "מחיקה" על המשבצת שנבחרה אחרונה, ומתחתיו "עדכון" כשיש
  const TRASH_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 7h14M10 7V4.5h4V7M7 7l1 13h8l1-13"/></svg>';
  const delBtn = mk('dl-here dl-go dl-del', ''), updBtn = mk('dl-here dl-go', '');
  // מחיקה בשני שלבים, באותו כפתור: נגיעה ראשונה – "למחוק? נגיעה נוספת" באדום מלא, השנייה מוחקת; 3 שנ' בלי נגיעה – חוזר
  let delArm = 0;
  delBtn.addEventListener('click', () => {
    if (delArm) { clearTimeout(delArm); delArm = 0; return $('ab-del').click(); }
    delArm = setTimeout(() => { delArm = 0; placeStop(); }, 3000);
    navigator.vibrate?.(15);
    armSelTimer();
    placeStop();
  });
  updBtn.addEventListener('click', () => { areaLast = null; $('ab-upd').click(); mapsChanged(); });
  goBtn.addEventListener('click', () => {
    const cells = [...dlSel].map(keyCell);
    if (!cells.length || !navigator.onLine) return;
    dlSel.clear(); dlLast = null;
    if (batchQ && !batchQ.cancel && batchQ.kind === 'dl') { batchQ.cells.push(...cells); saveQueue(batchQ); return showBusy(); } // מצטרפות להורדה שרצה
    if (batchQ) return toast(Tx('הורדה אחרת עוד רצה'), 2000);
    runBatch({ kind: 'dl', cells, done: 0, fails: 0, err: '' });
  });
  function cellRect(c) {
    const W = innerWidth, top = 70, bottom = ($('dock')?.getBoundingClientRect().top ?? innerHeight - 120) - 10;
    const pts = [[c[0], c[1]], [c[2], c[1]], [c[2], c[3]], [c[0], c[3]]].map((p) => map.project(p));
    const x0 = Math.max(0, Math.min(...pts.map((p) => p.x))), x1 = Math.min(W, Math.max(...pts.map((p) => p.x)));
    const y0 = Math.max(top, Math.min(...pts.map((p) => p.y))), y1 = Math.min(bottom, Math.max(...pts.map((p) => p.y)));
    return x1 - x0 < 50 || y1 - y0 < 30 ? null : { x: (x0 + x1) / 2, y: (y0 + y1) / 2, w: x1 - x0, h: y1 - y0 };
  }
  function putOn(btn, r, dy = 0) {
    if (!r) return btn.classList.remove('on');
    btn.style.left = r.x + 'px';
    btn.style.top = r.y + dy + 'px';
    btn.style.scale = 1;
    btn.style.scale = Math.min(1, (0.9 * r.w) / (btn.offsetWidth || 1));
    btn.classList.add('on');
  }
  function placeStop() {
    const live = (c) => c && batchQ?.cells.slice(batchQ.done).some((x) => x.join() === c.join());
    if (!live(stopCell)) stopCell = null;
    if (stopCell) stopBtn.textContent = batchQ.kind === 'upd' ? Tx('עצירת העדכון') : Tx('עצירת ההורדה');
    putOn(stopBtn, stopCell && cellRect(stopCell));
    // "הורדה" – על המשבצת שנבחרה אחרונה (בשיטוט בלבד)
    if (dlLast && !dlSel.has(dlLast.join())) dlLast = [...dlSel].map(keyCell).pop() || null;
    const showGo = dlLast && (dockMode() === 'lib' || dockMode() === 'plan');
    if (showGo) {
      const n = dlSel.size, off = !navigator.onLine;
      goBtn.innerHTML = off ? Tx('צריך אינטרנט') : DL_ICON + (n > 1 ? Tx`הורדה (${n})` : Tx('הורדה'));
      goBtn.disabled = off;
    }
    putOn(goBtn, showGo && cellRect(dlLast));
    if (areaLast && !areaSel.has(areaLast.join())) areaLast = [...areaSel].map(keyCell).pop() || null;
    const sel = areaSel.size, nUpd = [...areaSel].filter((k) => areasUpd.has(k)).length;
    delBtn.innerHTML = TRASH_ICON + (delArm ? Tx('למחוק? נגיעה נוספת') : sel > 1 ? Tx`מחיקה (${sel})` : Tx('מחיקה'));
    delBtn.classList.toggle('arm', !!delArm);
    updBtn.innerHTML = DL_ICON + (nUpd > 1 ? Tx`עדכון (${nUpd})` : Tx('עדכון'));
    const ar = sel && areaLast && dockMode() === 'lib' && cellRect(areaLast);
    const showUpd = !!(ar && nUpd && navigator.onLine && !batchQ);
    putOn(delBtn, ar, showUpd ? -22 : 0); // שניים – זוג ממורכז במשבצת
    putOn(updBtn, showUpd && ar, 22);
    // ההתקדמות – המשבצת שיורדת עכשיו מתמלאת בירוק מלמטה (רק כשמשהו השתנה, לא בכל תזוזה)
    progCell = batchQ ? batchQ.cells[batchQ.done] : null;
    if (progCell) busyBtn.textContent = batchQ.kind === 'upd' ? Tx('מפה בעדכון…') : Tx('מפה בהורדה…');
    putOn(busyBtn, progCell && !(stopCell && stopCell.join() === progCell.join()) && cellRect(progCell));
    const key = progCell ? progCell.join() + ':' + progVal.toFixed(3) : '';
    if (key !== progShown && map.getSource('dl-prog')) {
      progShown = key;
      const c = progCell, top = c && c[1] + (c[3] - c[1]) * Math.min(1, progVal);
      map.getSource('dl-prog').setData(c && progVal > 0 ? { type: 'Feature', properties: {},
        geometry: { type: 'Polygon', coordinates: [[[c[0], c[1]], [c[2], c[1]], [c[2], top], [c[0], top], [c[0], c[1]]]] } } : empty);
    }
  }
  map.on('move', () => (stopCell || dlLast || progCell || areaLast) && placeStop());
  // התקדמות בתוך משבצת – לפי מה שקורה באמת, ובתנועה רציפה (לא קפיצות):
  // הנתונים 0–30% (קובץ מוכן – כשנייה; Overpass – מתקרב בהדרגה), עיבוד 35%, גופנים 42%,
  // גובה 50–95% לפי האריחים שירדו (החלק הארוך), סוף – 100%. המילוי במפה רודף אחרי היעד בהחלקה (rAF).
  // (פעם: ההמתנה התקרבה ל-60% לאט, כמו ל-Overpass – הקובץ המוכן ירד מיד, וראו כמה קווים ואז קפיצה לסוף)
  let progT0 = 0, progStage = 'wait', progTarget = 0, progRaf = 0, progLast = 0;
  const PROG_AT = { 'מעבד…': 0.35, 'שומר גופנים…': 0.42, 'שומר נתוני גובה…': 0.5 };
  function progress(stage, frac) {
    if (stage === 'start') { progT0 = Date.now(); progStage = 'wait'; progTarget = 0; progVal = 0; }
    else if (stage === 'done') { progStage = 'done'; progTarget = 1; }
    else if (stage === 'elev') progTarget = Math.max(progTarget, 0.5 + 0.45 * frac);
    else if (PROG_AT[stage]) { progStage = stage; progTarget = Math.max(progTarget, PROG_AT[stage]); }
    if (!progRaf) { progLast = performance.now(); progRaf = requestAnimationFrame(progStep); }
  }
  function progStep(now) {
    const dt = Math.min(100, now - progLast); progLast = now;
    if (progStage === 'wait') progTarget = Math.max(progTarget, 0.3 * (1 - Math.exp(-(Date.now() - progT0) / 2500)));
    progVal += (progTarget - progVal) * Math.min(1, dt / (progStage === 'done' ? 120 : 350)); // רודף אחרי היעד ברכות; בסוף – מהר לראש
    if (progTarget - progVal < 0.002) progVal = progTarget;
    placeStop();
    progRaf = batchQ && (progVal < progTarget || progStage === 'wait') ? requestAnimationFrame(progStep) : 0;
  }
  // בסוף משבצת – נותנים למילוי להגיע לראש לפני שעוברים לבאה (עד 0.8 שנ')
  const progFull = () => new Promise((res) => { const t0 = Date.now(); (function w() { progVal >= 0.995 || Date.now() - t0 > 800 ? res() : setTimeout(w, 30); })(); });
  let landCells = null; // Set של "i,j" – משבצות עם יבשה בישראל וביו"ש (tools/land_cells.py), וסביבן (near – tools/world_build.py)
  fetch('land.json').then((r) => r.json()).then((j) => { landCells = new Set([...j.cells, ...(j.near || [])].map((c) => c.join(','))); }).catch(() => {});
  // v407: בישראל וביו"ש – לפי land.json (גם רצועת חוף דקה), וסביבן (ירדן, לבנון, סיני – אותו מלבן) – משבצות עם יבשה לפי
  // מפת העולם (near); בשאר העולם – כל משבצת (קו החוף של מפת העולם גס, ואיים קטנים חסרים בה). פעם – רק ישראל ויו"ש
  const LAND_BOX = [34.2, 29.4, 35.95, 33.4];
  function canPick(c) {
    if (!landCells || landCells.has(Math.round(c[0] / CELL) + ',' + Math.round(c[1] / CELL))) return true;
    const x = (c[0] + c[2]) / 2, y = (c[1] + c[3]) / 2;
    return x < LAND_BOX[0] || x > LAND_BOX[2] || y < LAND_BOX[1] || y > LAND_BOX[3];
  }
  map.on('resize', checkArea);
  addEventListener('online', placeDlHere);
  addEventListener('offline', placeDlHere);


  let longPressAt = 0; // אחרי לחיצה ארוכה (תוספת למסלול) – לא פותחים מידע על מה שמתחת
  // מקום ששמרתם (v420, "איך אפשר למחוק… מסלול צדדי שנוצר אחרי השאלה 'מה עשיתם פה?'"): נגיעה בנקודה הכתומה או בקו
  // המקווקו שלה – תפריט קטן צמוד אליה (כמו של נקודה בתכנון): שינוי השם · מחיקה (בשני שלבים – "למחוק?"). המחיקה – הנקודה
  // והקו של אותה סטייה; המסלול עצמו לא משתנה
  map.on('click', (e) => {
    if (inMaps() || plan || devReview || !active || Date.now() - longPressAt < 800) return;
    if (ptMenu || Date.now() - ptClosedAt < 600) return closePtMenu();
    const h = ptHit(e.point);
    if (h) openPtMenu(h);
  });

  // ---------- הקשה על המפה: מה רשום ב-OpenStreetMap ----------
  const HW = { path: Tx('שביל'), footway: Tx('שביל הליכה'), track: Tx('דרך עפר'), steps: Tx('מדרגות'), bridleway: Tx('שביל רכיבה'), cycleway: Tx('שביל אופניים'),
    residential: Tx('רחוב'), unclassified: Tx('דרך'), tertiary: Tx('כביש'), secondary: Tx('כביש'), primary: Tx('כביש ראשי') };
  const INFO_MIN_Z = 14;
  const OFF_D = { 1: Tx('קל'), 2: Tx('בינוני'), 3: Tx('קשה') };
  const OFF_S = { 1: Tx('עולים עד 5 מ\' בכל 100 מ\''), 2: Tx('עולים 5–10 מ\' בכל 100 מ\''), 3: Tx('עולים מעל 10 מ\' בכל 100 מ\'') };
  let infoPop = null, infoClosedAt = 0;
  // קושי משוער לשביל בלי דירוג (v411): השיפוע הממוצע (עלייה + ירידה חלקי האורך) מנתוני הגובה שלנו, בסולם של מחוז
  // לוס אנג'לס (עד 5% קל, 5–10% בינוני, מעל 10% קשה). הדרך – מהנתונים הגולמיים (באריחים היא חתוכה), ואם היא קצרה –
  // עם ההמשך שלה (אותו סוג ואותו שם, כשיש המשך אחד בלבד) עד ~1.5 ק"מ; פחות מ-200 מ' – בלי שורה
  const EST_H = new Set(['path', 'footway', 'bridleway', 'steps', 'track']);
  const EST_MIN = 200, EST_MAX = 1500;
  const estCache = new Map();
  const estOk = (p) => p && (p.k === 'trail' || (p.k === 'road' && EST_H.has(p.h) && !p.b));
  function estWay(ll) {
    if (!mapFC) return null;
    const kx = 111320 * Math.cos(ll.lat * Math.PI / 180), ky = 110540, R = 0.03;
    const cand = [];
    let best = null, bd = 15;
    for (const f of mapFC.features) {
      const g = f.geometry;
      if (!g || g.type !== 'LineString' || !estOk(f.properties)) continue;
      const cs = g.coordinates, a0 = cs[0];
      if (Math.abs(a0[0] - ll.lng) > R || Math.abs(a0[1] - ll.lat) > R) continue;
      cand.push(f);
      for (let i = 1; i < cs.length; i++) {
        const ax = (ll.lng - cs[i - 1][0]) * kx, ay = (ll.lat - cs[i - 1][1]) * ky, bx = (cs[i][0] - cs[i - 1][0]) * kx, by = (cs[i][1] - cs[i - 1][1]) * ky;
        const t = Math.max(0, Math.min(1, (ax * bx + ay * by) / (bx * bx + by * by || 1)));
        const d = Math.hypot(ax - t * bx, ay - t * by);
        if (d < bd) { bd = d; best = f; }
      }
    }
    if (!best) return null;
    const len = (cs) => { let L = 0; for (let i = 1; i < cs.length; i++) L += Math.hypot((cs[i][0] - cs[i - 1][0]) * kx, (cs[i][1] - cs[i - 1][1]) * ky); return L; };
    const key = (c) => c[0].toFixed(6) + ',' + c[1].toFixed(6);
    const bp = best.properties, same = (f) => f.properties.k === bp.k && (f.properties.n || '') === (bp.n || '') && (bp.k !== 'road' || f.properties.h === bp.h);
    let line = best.geometry.coordinates.slice(), L = len(line);
    const used = new Set([best]);
    for (const end of [1, 0]) {
      while (L < EST_MAX) {
        const k = key(end ? line[line.length - 1] : line[0]);
        const nx = cand.filter((f) => !used.has(f) && same(f) && (key(f.geometry.coordinates[0]) === k || key(f.geometry.coordinates[f.geometry.coordinates.length - 1]) === k));
        if (nx.length !== 1) break;
        used.add(nx[0]);
        let cs = nx[0].geometry.coordinates;
        if ((key(cs[0]) === k) !== !!end) cs = cs.slice().reverse();
        line = end ? line.concat(cs.slice(1)) : cs.slice(0, -1).concat(line);
        L += len(cs);
      }
    }
    return L >= EST_MIN ? line : null;
  }
  async function estDiff(ll) {
    const line = estWay(ll);
    if (!line) return 0;
    const k = line[0].join() + '|' + line[line.length - 1].join() + '|' + line.length;
    if (estCache.has(k)) return estCache.get(k);
    const pr = await Elev.profile(line).catch(() => null);
    if (!pr || !pr.total) return 0;
    const g = (pr.gain + pr.loss) / pr.total, d = g <= 0.05 ? 1 : g <= 0.1 ? 2 : 3;
    estCache.set(k, d);
    return d;
  }
  // חלון פתוח – כל נגיעה שלא בתוכו (גם בכלים, בחיפוש, בדוק) סוגרת אותו; אותה נגיעה לא פותחת חלון חדש
  addEventListener('pointerdown', (e) => {
    if (!infoPop || infoPop.getElement().contains(e.target)) return;
    infoPop.remove(); infoPop = null; infoClosedAt = Date.now();
  }, true);
  const INFO_LAYERS = ['trail', 'bike', 'path-bike', 'path', 'track', 'minor', 'medium', 'major', 'water', ...POI_IDS, 'peak'];
  map.on('click', (e) => {
    if (e.shvSel || inMaps() || plan || Date.now() - longPressAt < 800) return;
    if (storyHit(e.point)) return; // נקודה של מסלול סיפור – הכרטיס שלה ולא המידע
    if (ptMenu || Date.now() - ptClosedAt < 600 || ptHit(e.point)) return; // מקום ששמרתם – התפריט שלו
    // חלון פתוח – נגיעה (בכל מקום) רק סוגרת אותו
    if (infoPop) { infoPop.remove(); infoPop = null; return; }
    if (Date.now() - infoClosedAt < 700) return;
    // רק מקרוב – כשרואים על מה הוא מצביע (מרחוק נגיעה תופסת כמה דרכים צפופות)
    if (map.getZoom() < INFO_MIN_Z) return;
    const { x, y } = e.point;
    const feats = map.queryRenderedFeatures([[x - 10, y - 10], [x + 10, y + 10]], { layers: INFO_LAYERS.filter((l) => map.getLayer(l)) });
    if (!feats.length) return;
    // שבילים מסומנים – ריבוע בצבע השביל, הכי שמאלי בשורה (אחרי שם הדרך וסוגה) (ולא שורה "שביל מסומן ירוק")
    const trails = feats.filter((f) => f.properties.k === 'trail');
    // of – שביל רשמי באזור בלי סימון צבע (v409): הצבע במפה אינו סימון בשטח – בלי ריבוע
    const colors = [...new Set(trails.filter((f) => !f.properties.of).map((f) => f.properties.c))];
    const marked = trails.length > 0;
    const trailName = trails.map((f) => f.properties.n).find(Boolean) || '';
    const squares = colors.map((c) => `<span class="sq" style="background:${esc(c)}"></span>`).join('');
    // נקודת עניין / נחל שב-OSM מקושרים לתמונה שלהם (image / wikimedia_commons / wikidata / wikipedia) – אייקון מצלמה בסוף
    // השורה; נגיעה מציגה את התמונה בתוך האפליקציה. (פעם: חיפוש בגוגל מפות לפי השם – הרבה פעמים מצא מקום אחר, בוטל)
    const named = navigator.onLine && feats.find((f) => (f.properties.k === 'poi' || f.properties.k === 'water') && f.properties.ph);
    let cam = '';
    if (named) cam = Tx`<button class="info-photos" data-ph="${esc(named.properties.ph)}" data-n="${esc(named.properties.n || '')}" aria-label="תמונה">${CAM_SVG}</button>`;
    const seen = new Set();
    const rows = [];
    let gotSquares = false;
    for (const f of feats) {
      const p = f.properties;
      if (p.k === 'trail') continue;
      const id = p.k + p.n + p.h + p.t;
      if (seen.has(id)) continue;
      seen.add(id);
      let line = '';
      if (p.k === 'road') line = p.b ? Tx('שביל לאופניים בלבד – לא להליכה') : p.fn && !marked ? Tx('אסור להולכי רגל') : HW[p.h] || Tx('דרך');
      // (fn עם שביל מסומן עליו – מותר, כמו בניתוב: ב-OSM לפעמים access=no על דרך יער שעובר בה שביל)
      else if (p.k === 'water') line = Tx('נחל');
      else if (p.k === 'bike') line = Tx('מסלול אופניים');
      else if (p.k === 'poi') line = KIND[p.t === 'water' ? 'water_poi' : p.t] || p.t;
      const withSq = p.k === 'road' && !gotSquares && marked;
      if (withSq) gotSquares = true;
      const name = p.n || (withSq ? trailName : '');
      rows.push(`<div class="info-row">${name ? `<b>${esc(name)}</b> ` : ''}${line}${withSq ? squares : ''}${f === named ? cam : ''}</div>`);
      if (f === named) cam = '';
      if (rows.length >= 4) break;
    }
    // שביל מסומן בלי דרך מתחתיו
    if (marked && !gotSquares) rows.unshift(Tx`<div class="info-row">${trailName ? `<b>${esc(trailName)}</b> ` : ''}שביל${squares}</div>`);
    // שביל רשמי (tools/official_build.py): מי מנהל אותו והקושי – דירוג של מנהל השטח, או משוער לפי השיפוע הממוצע
    const offi = trails.map((f) => f.properties).find((p) => p.od) || trails.map((f) => f.properties).find((p) => p.of);
    if (offi) {
      rows.splice(1, 0, `<div class="info-row">${offi.oa ? Tx('בניהול <span dir="ltr">') + esc(offi.oa) + '</span>' : Tx('שביל מוכר רשמית')}</div>`);
      if (offi.od) rows.splice(2, 0, `<div class="info-row">${offi.os ? Tx('קושי: ') + OFF_D[offi.od] + Tx(' · דירוג רשמי') : Tx('קושי משוער: ') + OFF_D[offi.od] + ' · ' + OFF_S[offi.od]}</div>`);
    }
    if (cam) rows.push(`<div class="info-row">${cam}</div>`);
    if (!rows.length) return;
    const pop = new maplibregl.Popup({ closeButton: false, maxWidth: '280px' }).setLngLat(e.lngLat).setHTML(rows.join('')).addTo(map);
    const camClick = (ev) => { const b = ev.currentTarget; showPhoto(b.dataset.ph || '', b.dataset.n || '', b._extra || []); };
    pop.getElement().querySelector('.info-photos')?.addEventListener('click', camClick);
    infoPop = pop;
    // שביל בלי דירוג – קושי משוער מהשיפוע (מתווסף כשהגובה נקרא), אחרי שורת השם / הגוף המנהל
    if (!offi?.od && feats.some((f) => estOk(f.properties))) estDiff(e.lngLat).then((d) => {
      if (!d || infoPop !== pop) return;
      const all = pop.getElement().querySelectorAll('.info-row'), after = all[offi ? 1 : 0];
      after?.insertAdjacentHTML('afterend', Tx`<div class="info-row info-est">קושי משוער: ${OFF_D[d]} · ${OFF_S[d]}</div>`);
    });
    // תמונות מהסביבה (ויקישיתוף לפי מיקום, עד 300 מ'): מצטרפות לתמונות של המקום, או מצלמה חדשה בסוף השורה הראשונה
    if (navigator.onLine) nearbyPhotos(e.lngLat).then((urls) => {
      if (!urls.length || infoPop !== pop) return;
      const el = pop.getElement();
      let btn = el.querySelector('.info-photos');
      if (!btn) {
        btn = Object.assign(document.createElement('button'), { className: 'info-photos', innerHTML: CAM_SVG });
        btn.setAttribute('aria-label', Tx('תמונות מהסביבה'));
        btn.dataset.n = el.querySelector('.info-row b')?.textContent || '';
        btn.addEventListener('click', camClick);
        el.querySelector('.info-row')?.appendChild(btn);
      }
      btn._extra = urls;
    });
    pop.on('close', () => { if (infoPop === pop) infoPop = null; });
  });
  // התמונה מהתגית: קישור ישיר, קובץ בוויקישיתוף, ויקינתונים (P18) או ויקיפדיה (התמונה הראשית של הערך)
  // סרטונים בוויקישיתוף (webm/ogv): נשמרים ברשימה כ-"video:<שם הקובץ>"; בתצוגה – גרסה מוקטנת (480p) שוויקישיתוף מכין
  const MEDIA = /\.(jpe?g|png|webp|webm|ogv)$/i, VIDEO = /\.(webm|ogv)$/i;
  const mediaRef = (f) => (VIDEO.test(f) ? 'video:' + f.replace(/^(File|קובץ):/i, '') : commonsFile(f));
  const commonsFile = (f) => `https://commons.wikimedia.org/wiki/Special:FilePath/${encodeURIComponent(f.replace(/^(File|קובץ):/i, ''))}?width=900`;
  // כל התמונות של המקום (לדפדוף): קישור / קובץ / קטגוריה בוויקישיתוף; ויקינתונים – כל ה-P18, הקטגוריה (P373),
  // ואם אין – הערך בוויקיפדיה; ויקיפדיה – התמונה הראשית ואחריה התמונות שבערך (media-list, בלי ציורים/סמלים)
  const getJson = async (u) => (await fetch(u)).json();
  async function commonsCat(cat) {
    const j = await getJson(`https://commons.wikimedia.org/w/api.php?action=query&list=categorymembers&cmtype=file&cmlimit=20&format=json&origin=*&cmtitle=${encodeURIComponent('Category:' + cat.replace(/^category:/i, ''))}`);
    return (j.query?.categorymembers || []).map((m) => m.title).filter((t) => MEDIA.test(t)).map(mediaRef);
  }
  async function wikiPhotos(lang, title) {
    const t = encodeURIComponent(title);
    const out = [];
    try {
      const j = await getJson(`https://${lang}.wikipedia.org/api/rest_v1/page/summary/${t}`);
      const u = j.originalimage?.source || j.thumbnail?.source;
      if (u) out.push(u);
    } catch { /* ignore */ }
    try {
      const j = await getJson(`https://${lang}.wikipedia.org/api/rest_v1/page/media-list/${t}`);
      for (const it of j.items || []) {
        if (!['image', 'video'].includes(it.type) || it.showInGallery === false || !MEDIA.test(it.title || '')) continue;
        out.push(mediaRef(it.title));
      }
    } catch { /* ignore */ }
    return out;
  }
  async function photoUrls(ph) {
    const [kind, ...rest] = ph.split(':'), v = rest.join(':').trim();
    if (kind === 'img') {
      const m = /commons\.wikimedia\.org\/wiki\/(File:[^?#]+)/i.exec(v);
      return [m ? commonsFile(decodeURIComponent(m[1])) : v];
    }
    if (kind === 'c') return /^category:/i.test(v) ? commonsCat(v) : [commonsFile(v)];
    if (kind === 'wd') {
      const q = v.split(';')[0];
      const ent = (await getJson(`https://www.wikidata.org/wiki/Special:EntityData/${encodeURIComponent(q)}.json`)).entities?.[q];
      const val = (p) => (ent?.claims?.[p] || []).map((c) => c.mainsnak?.datavalue?.value).filter(Boolean);
      const out = [...val('P18').map(commonsFile), ...val('P10').map(mediaRef)]; // P10 – סרטון
      const wiki = ent?.sitelinks?.hewiki || ent?.sitelinks?.enwiki;
      if (wiki) out.push(...await wikiPhotos(ent.sitelinks.hewiki ? 'he' : 'en', wiki.title));
      const cat = ent?.claims?.P373?.[0]?.mainsnak?.datavalue?.value;
      if (cat && out.length < 3) out.push(...await commonsCat(cat).catch(() => []));
      return out;
    }
    if (kind === 'wp') {
      const [lang, ...t] = v.includes(':') ? v.split(':') : ['he', v];
      return wikiPhotos(lang, t.join(':'));
    }
    return [];
  }
  // תמונות עם מיקום בוויקישיתוף סביב הנקודה – מהקרובה לרחוקה (נשמר לפי ~100 מ', כדי לא לשאול שוב)
  const nearCache = new Map();
  function nearbyPhotos(ll) {
    const key = ll.lat.toFixed(3) + ',' + ll.lng.toFixed(3);
    if (!nearCache.has(key)) nearCache.set(key, getJson(`https://commons.wikimedia.org/w/api.php?action=query&list=geosearch&gsnamespace=6&gsradius=300&gslimit=20&format=json&origin=*&gscoord=${ll.lat.toFixed(5)}|${ll.lng.toFixed(5)}`)
      .then((j) => (j.query?.geosearch || []).filter((g) => MEDIA.test(g.title)).map((g) => mediaRef(g.title)))
      .catch(() => { nearCache.delete(key); return []; }));
    return nearCache.get(key);
  }
  // אותה תמונה בגדלים שונים (ויקיפדיה/שיתוף) – פעם אחת
  const photoKey = (u) => decodeURIComponent(u).replace(/^.*\//, '').replace(/^\d+px-/, '').replace(/\?.*$/, '').replace(/_/g, ' ').toLowerCase();
  // החלון: תמונה מוצגת רק אחרי שנטענה (בלי הקודמת שמתחלפת); כמה תמונות – דפדוף בהחלקה או בחצים, "2 / 5"; נגיעה סוגרת
  let photos = [], photoIdx = 0, photoName = '', photoReq = 0, resetZoom = () => {};
  const loadImg = (u) => new Promise((ok, bad) => { const i = new Image(); i.onload = () => ok(u); i.onerror = bad; i.src = u; });
  // הסרטון: הגרסה המוקטנת (480p ומטה) מתוך הגרסאות שוויקישיתוף הכין; אין – הקובץ עצמו
  async function videoSrc(name) {
    const j = await getJson(`https://commons.wikimedia.org/w/api.php?action=query&prop=videoinfo&viprop=url|derivatives&format=json&origin=*&titles=${encodeURIComponent('File:' + name)}`);
    const vi = Object.values(j.query?.pages || {})[0]?.videoinfo?.[0];
    if (!vi) throw new Error('no video');
    const d = (vi.derivatives || []).filter((x) => x.height && x.height <= 480 && /webm|mp4/.test(x.type || '')).sort((a, b) => b.height - a.height)[0];
    return { src: d?.src || vi.url, poster: commonsFile(name) };
  }
  async function showPhotoAt(i) {
    const req = ++photoReq;
    const vid = $('photo-vid'), img = $('photo-img');
    if (photos[i].startsWith('video:')) {
      let v;
      try { v = await videoSrc(photos[i].slice(6)); } catch {
        photos.splice(i, 1);
        if (!photos.length) { $('photo-dlg').close(); return toast(Tx('לא הצלחתי לטעון את הסרטון'), 2500); }
        return showPhotoAt(Math.min(i, photos.length - 1));
      }
      if (req !== photoReq) return;
      photoIdx = i;
      resetZoom();
      img.hidden = true; img.removeAttribute('src');
      Object.assign(vid, { poster: v.poster, src: v.src, hidden: false });
      $('photo-cap').textContent = '▶ ' + photoName + (photos.length > 1 ? `  ·  ${i + 1} / ${photos.length}` : '');
      $('photo-dlg').classList.toggle('many', photos.length > 1);
      if (!$('photo-dlg').open) $('photo-dlg').showModal();
      return;
    }
    vid.pause(); vid.hidden = true; vid.removeAttribute('src'); img.hidden = false;
    try { await loadImg(photos[i]); } catch {
      photos.splice(i, 1);
      if (!photos.length) { $('photo-dlg').close(); return toast(Tx('לא הצלחתי לטעון את התמונה'), 2500); }
      return showPhotoAt(Math.min(i, photos.length - 1));
    }
    if (req !== photoReq) return;
    photoIdx = i;
    resetZoom();
    $('photo-img').src = photos[i];
    $('photo-cap').textContent = photoName + (photos.length > 1 ? `  ·  ${i + 1} / ${photos.length}` : '');
    $('photo-dlg').classList.toggle('many', photos.length > 1);
    if (!$('photo-dlg').open) $('photo-dlg').showModal();
    if (photos[i + 1] && !photos[i + 1].startsWith('video:')) loadImg(photos[i + 1]).catch(() => {}); // הבאה – מראש
  }
  async function showPhoto(ph, name, extra = []) {
    toast(Tx('טוען תמונה…'), 1500);
    let list = [];
    if (ph) try { list = await photoUrls(ph); } catch { /* ignore */ }
    list = [...list, ...extra];
    const seen = new Set();
    photos = list.filter((u) => u && !seen.has(photoKey(u)) && seen.add(photoKey(u))).slice(0, 20);
    if (!photos.length) return toast(Tx('אין תמונה זמינה למקום הזה'), 2500);
    photoName = name || '';
    $('photo-img').removeAttribute('src');
    showPhotoAt(0);
  }
  const photoStep = (d) => photos.length > 1 && showPhotoAt((photoIdx + d + photos.length) % photos.length);
  // מסך מלא: שתי אצבעות – הגדלה (סביב נקודת האמצע) ותזוזה; מוגדלת – אצבע אחת מזיזה אותה; לא מוגדלת – החלקה לצדדים
  // מעבירה תמונה (RTL: גוררים ימינה = הבאה), וגם החצים בצדי המסך; נגיעה בלי תנועה – סוגרת
  { const dlg = $('photo-dlg'), img = $('photo-img');
    const pts = new Map();
    let z = { s: 1, x: 0, y: 0 }, g = null, moved = false, start = null;
    const apply = () => { img.style.transform = z.s === 1 ? '' : `translate(${z.x}px,${z.y}px) scale(${z.s})`; };
    const clampZ = () => {
      const r = img.getBoundingClientRect(), w = r.width / z.s, h = r.height / z.s; // הגודל הבסיסי
      z.x = Math.min(0, Math.max(w - w * z.s, z.x));
      z.y = Math.min(0, Math.max(h - h * z.s, z.y));
    };
    resetZoom = () => { z = { s: 1, x: 0, y: 0 }; apply(); };
    const two = () => { const [a, b] = [...pts.values()]; return { d: Math.hypot(a.x - b.x, a.y - b.y), mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2 }; };
    dlg.addEventListener('pointerdown', (e) => {
      if (e.target.closest('.ph-nav')) return;
      if (e.target.id === 'photo-vid') { start = { x: e.clientX, y: e.clientY, zx: 0, zy: 0, vid: 1 }; moved = false; return; }
      pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pts.size === 1) { moved = false; start = { x: e.clientX, y: e.clientY, zx: z.x, zy: z.y }; }
      if (pts.size === 2) {
        const t = two(), r = img.getBoundingClientRect();
        // נקודת האמצע במערכת של התמונה הלא מוגדלת – נשארת מתחת לאצבעות
        g = { d: t.d, s: z.s, ox: (t.mx - r.left) / z.s, oy: (t.my - r.top) / z.s, left: r.left - z.x, top: r.top - z.y };
        moved = true;
      }
    });
    dlg.addEventListener('pointermove', (e) => {
      if (!pts.has(e.pointerId)) return;
      pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pts.size >= 2 && g) {
        const t = two();
        z.s = Math.min(6, Math.max(1, g.s * t.d / g.d));
        z.x = t.mx - g.left - g.ox * z.s;
        z.y = t.my - g.top - g.oy * z.s;
        clampZ(); apply();
      } else if (pts.size === 1 && start) {
        const dx = e.clientX - start.x, dy = e.clientY - start.y;
        if (Math.hypot(dx, dy) > 8) moved = true;
        if (z.s > 1) { z.x = start.zx + dx; z.y = start.zy + dy; clampZ(); apply(); }
      }
    });
    const up = (e) => {
      if (!pts.has(e.pointerId)) return;
      const wasPinch = pts.size >= 2 || g;
      pts.delete(e.pointerId);
      if (pts.size === 1) { const [p] = [...pts.values()]; start = { x: p.x, y: p.y, zx: z.x, zy: z.y }; g = null; return; }
      if (pts.size) return;
      g = null;
      if (z.s < 1.05) resetZoom();
      if (!wasPinch && start && z.s === 1) {
        const dx = e.clientX - start.x, dy = e.clientY - start.y;
        if (Math.abs(dx) > 40 && Math.abs(dx) > Math.abs(dy)) photoStep(dx > 0 ? 1 : -1);
      }
      start = null;
    };
    dlg.addEventListener('pointerup', up);
    dlg.addEventListener('pointercancel', up);
    dlg.addEventListener('click', (e) => {
      const nav = e.target.closest('.ph-nav');
      if (nav) return photoStep(nav.dataset.d === 'next' ? 1 : -1);
      if (moved || z.s > 1 || e.target.id === 'photo-vid') return; // הגדלה/גרירה/הסרטון עצמו – לא סוגרים
      dlg.close();
    });
    dlg.addEventListener('close', () => { photoReq++; pts.clear(); resetZoom(); const v = $('photo-vid'); v.pause(); v.removeAttribute('src'); });
    // החלקה על הסרטון – גם היא מעבירה (בלי לגעת בכפתורי הנגן)
    $('photo-vid').addEventListener('pointerup', (e) => {
      if (!start?.vid) return;
      const dx = e.clientX - start.x, dy = e.clientY - start.y;
      start = null;
      if (Math.abs(dx) > 60 && Math.abs(dx) > 2 * Math.abs(dy)) { moved = true; photoStep(dx > 0 ? 1 : -1); }
    });
  }
  const CAM_SVG = '<svg viewBox="0 0 24 24"><path d="M4 8h3.5l1.5-2.5h6L16.5 8H20v11H4z"/><circle cx="12" cy="13" r="3.5"/></svg>';
  const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

  // ---------- מסלול פעיל (GPX או מסלול מתוכנן) ----------
  let route = null;      // לחישובי מיקום (Geo.buildRoute)
  let active = null;     // { kind:'gpx'|'plan', segs:[{coords,c,h}], waypoints, name, text?, wps?, opts? }
  let prevAlong = null;
  let locFrom = null;   // המקום הקודם (4 מ' ומעלה) – הכיוון שבו זזת, ל-Geo.locate
  let turnsC = null, turnBadge = null, turnBuzz = new Set(); // הוראות הדרך בניווט (navTurns)
  let prof = null;       // פרופיל גובה

  // קטעים משותפים במפה מוזזים הצידה (קו לכל צבע); המסלול זז בדיוק כמו הקו בצבע שלו, כדי לשבת עליו.
  // sharedIdx: הקטעים (זוגות נקודות) של שבילים מסומנים משותפים, עם הצבע והמיקום (si/sn)
  // באינדקס מרחבי (משבצות של ~100 מ') – פעם נסרקו כל הקטעים המשותפים לכל נקודה של המסלול (~70 מ"ש בכל ציור)
  let sharedIdx = [];
  const SH_CELL = 0.001;
  let sharedGrid = new Map();
  function buildSharedIdx(fc) {
    sharedIdx = [];
    sharedGrid = new Map();
    for (const f of fc.features) {
      const p = f.properties;
      if (p.k !== 'trail' || !(p.sn > 1)) continue;
      const c = f.geometry.coordinates;
      for (let i = 1; i < c.length; i++) {
        const e = { c: p.c, si: p.si, sn: p.sn, a: c[i - 1], b: c[i] };
        sharedIdx.push(e);
        const x0 = Math.floor(Math.min(e.a[0], e.b[0]) / SH_CELL), x1 = Math.floor(Math.max(e.a[0], e.b[0]) / SH_CELL);
        const y0 = Math.floor(Math.min(e.a[1], e.b[1]) / SH_CELL), y1 = Math.floor(Math.max(e.a[1], e.b[1]) / SH_CELL);
        for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) {
          const k = x * 1e6 + y;
          let l = sharedGrid.get(k);
          if (!l) sharedGrid.set(k, (l = []));
          l.push(e);
        }
      }
    }
  }
  // dir – כיוון ההליכה בקטע. line-offset נמדד ימינה מכיוון הקו: מסלול שהולך הפוך לכיוון השביל צריך את הצד ההפוך
  function sharedOffset(color, m, dir) {
    if (!sharedIdx.length || !color) return null;
    const kx = Math.cos((m[1] * Math.PI) / 180) * 111320, ky = 110540;
    let best = null, bd = 7; // מטרים
    const cx = Math.floor(m[0] / SH_CELL), cy = Math.floor(m[1] / SH_CELL); // 7 מ' < משבצת – מספיקות השכנות
    const near = [];
    for (let x = cx - 1; x <= cx + 1; x++) for (let y = cy - 1; y <= cy + 1; y++) { const l = sharedGrid.get(x * 1e6 + y); if (l) near.push(...l); }
    for (const e of near) {
      if (e.c !== color) continue;
      const ax = (e.a[0] - m[0]) * kx, ay = (e.a[1] - m[1]) * ky, bx = (e.b[0] - m[0]) * kx, by = (e.b[1] - m[1]) * ky;
      if (Math.min(ax, bx) > bd || Math.max(ax, bx) < -bd || Math.min(ay, by) > bd || Math.max(ay, by) < -bd) continue;
      const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
      const t = L2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / L2)) : 0;
      const d = Math.hypot(ax + t * dx, ay + t * dy);
      if (d < bd) { bd = d; best = e; }
    }
    if (!best) return null;
    const same = (best.b[0] - best.a[0]) * dir[0] * kx * kx + (best.b[1] - best.a[1]) * dir[1] * ky * ky >= 0;
    return { si: same ? best.si : best.sn - 1 - best.si, sn: best.sn };
  }
  // מחלק כל קטע של המסלול לפי המקום שלו בקטע משותף (או בלי)
  function splitShared(sg) {
    const col = OSM.canonColor(sg.c);
    const props = { ...(col ? { c: col } : {}), ...(sg.h ? { h: sg.h } : {}) };
    if (!sharedIdx.length || !col || sg.h === 'free') return [{ coords: sg.coords, props }];
    const out = [];
    let cur = null;
    const c = sg.coords;
    for (let i = 1; i < c.length; i++) {
      const o = sharedOffset(col, [(c[i - 1][0] + c[i][0]) / 2, (c[i - 1][1] + c[i][1]) / 2], [c[i][0] - c[i - 1][0], c[i][1] - c[i - 1][1]]);
      const key = o ? o.si + '/' + o.sn : '';
      if (cur && cur.key === key) cur.coords.push(c[i]);
      else { cur = { key, coords: [c[i - 1], c[i]], props: o ? { ...props, ...o } : props }; out.push(cur); }
    }
    return out;
  }
  // walk – בניווט, כמה מטרים כבר הלכת: מה שלפניו מסומן w (קו דק בצבע השביל). מעבר חוזר באותה דרך (dup) לא מצויר –
  // חוץ מבניווט, כשהמעבר הראשון כבר מאחוריך והחוזר עוד לפניך: אז הוא מצויר רגיל מעל הקו הדק (v418, "בהלוך הוא 'נמחק'":
  // פעם, אחרי ההלוך, כל הדרך חזרה נראתה דהויה)
  function routeFeatures(segs, wpts, walk = active?.nav && segs === active.segs ? walkedAt : -1) {
    const f = [];
    for (const x of routePieces(segs)) {
      const { coords: c, cum } = x;
      const at = (j, d) => { const L = cum[j] - cum[j - 1], t = L ? (d - cum[j - 1]) / L : 0; return [c[j - 1][0] + (c[j][0] - c[j - 1][0]) * t, c[j - 1][1] + (c[j][1] - c[j - 1][1]) * t]; };
      let line = [], lw = false;
      const flush = () => { if (line.length > 1) f.push({ type: 'Feature', geometry: { type: 'LineString', coordinates: line }, properties: lw ? { ...x.props, w: 1 } : x.props }); line = []; };
      const add = (a, b, w) => { if (line.length && lw !== w) flush(); lw = w; if (!line.length) line.push(a); line.push(b); };
      for (let j = 1; j < c.length; j++) {
        if (x.dup?.[j]) {
          if (walk < 0 || cum[j] <= walk || !(x.dupOf[j] < walk)) { flush(); continue; } // מעבר חוזר – מצויר פעם אחת
          add(cum[j - 1] >= walk ? c[j - 1] : at(j, walk), c[j], false);
          continue;
        }
        if (walk < 0 || cum[j - 1] >= walk) add(c[j - 1], c[j], false);
        else if (cum[j] <= walk) add(c[j - 1], c[j], true);
        else { const m = at(j, walk); add(c[j - 1], m, true); add(m, c[j], false); }
      }
      flush();
    }
    const all = segs.flatMap((sg) => sg.coords);
    if (all.length > 1) {
      f.push({ type: 'Feature', geometry: { type: 'Point', coordinates: all[all.length - 1] }, properties: { kind: 'end' } });
      f.push({ type: 'Feature', geometry: { type: 'Point', coordinates: all[0] }, properties: { kind: 'start' } });
    }
    return { type: 'FeatureCollection', features: f };
  }

  // מקטעים רצופים → קווים (קטעים שמתחברים מאוחדים לקו אחד לצורך חישוב מרחקים)
  function segsToLines(segs) {
    const lines = [];
    for (const sg of segs) {
      const last = lines[lines.length - 1];
      const a = sg.coords[0];
      if (last && Geo.haversine(last[last.length - 1], a) < 1) last.push(...sg.coords.slice(1));
      else lines.push([...sg.coords]);
    }
    return lines;
  }

  // מסלולים שנשמרו בזמן באג (v55–v65): כל קטע בין שתי נקודות נשמר לבד, ולכן לא עוגל – פינות חדות
  // שלא יושבות על השביל המעוגל. מחברים רצף של קטעים כאלה (אותו צבע, צמודים) ומעגלים מחדש.
  function repairSegs(segs) {
    if (!smoother) return segs;
    const out = [];
    let run = null, changed = false;
    const same = (p, q) => p[0] === q[0] && p[1] === q[1];
    const flush = () => {
      if (!run) return;
      if (run.n > 1) { out.push({ ...run.sg, coords: smoother(run.coords) }); changed = true; } else out.push(run.sg);
      run = null;
    };
    for (const sg of segs) {
      const two = sg.coords.length === 2 && sg.h !== 'free';
      if (two && run && run.sg.c === sg.c && run.sg.h === sg.h && same(run.coords[run.coords.length - 1], sg.coords[0])) {
        run.coords.push(sg.coords[1]); run.n++; continue;
      }
      flush();
      if (two) run = { sg, coords: [...sg.coords], n: 1 }; else out.push(sg);
    }
    flush();
    return changed ? out : segs;
  }
  function fixActiveSegs() {
    if (!active) return false;
    const fixed = repairSegs(active.segs);
    if (fixed === active.segs) return false;
    active.segs = fixed;
    route = Geo.buildRoute(segsToLines(fixed));
    db.set('active', active).catch(() => {});
    if (active.libId && !active.edits?.length) libPut(active).catch(() => {}); // גם בספרייה
    return true;
  }
  async function setActive(a, { fit = false, save = true } = {}) {
    await mapReady;
    active = a;
    // v316: מסלול סיפור בלי "הסיפור של" (גם עותק שנפתח לפני שהשם בספרייה התעדכן – "הסיפור של נחל כלח" נשאר בדוק)
    if (a.story && /^הסיפור של /.test(a.name || '')) a.name = a.name.replace(/^הסיפור של /, '');
    syncRotate();
    a.segs = repairSegs(a.segs);
    const lines = segsToLines(a.segs);
    route = Geo.buildRoute(lines);
    prevAlong = null;
    walkedAt = -1;
    map.getSource('route').setData(routeFeatures(a.segs));
    setWpts(a);
    setDevs(a);
    setStory(a);
    walkedAt = -1;
    applyLayers();
    renderDock();
    if (fit) fitRoute();
    // כל מסלול נשמר בספרייה (מסלולים ישנים שלא נשמרו – נשמרים עכשיו)
    if (!a.libId) { a.libId = Date.now(); a.folder ||= ''; libPut(a); }
    if (save) db.set('active', a).catch(console.error);
    map.getSource('walked')?.setData(empty);
    // ניווט שנפתח מחדש (כרום טען את הדף מהרקע, או שהאפליקציה נסגרה) – גם המצפן חוזר; פעם רק ה-GPS והמעקב,
    // והמפה נשארה בצפון למעלה (v372, "המפה עדיין לא מסתובבת")
    if (a.nav) { startGps(); setFollow(true); navCompass(); trkStart(false); }
    updateStatus();
    prof = null;
    clearScrub(); resetRange();
    loadProfile();
  }
  // prof: null – מחשב; false – נכשל (אין נתוני גובה); אחרת – הפרופיל. כשנכשל – מנסים שוב כשהאינטרנט חוזר
  function loadProfile() {
    const a = active;
    if (!a || !route) return;
    Elev.profile(route.pts, 15, route.breaks).then((p) => {
      if (active !== a) return;
      prof = p || false; updateStatus(); renderRouteInfo();
      if (cond.key === a) condRender(); // זמן ההליכה – עכשיו לפי הגובה
      if (p) { a.gain = Math.round(p.gain); a.loss = Math.round(p.loss); if (a.libId && !a.edits?.length) libUpdateStats(a.libId, p); }
      if (p) Elev.shadeOf(p.pts).then((sh) => {
        if (active !== a || prof !== p || !sh) return;
        p.shade = smoothShade(sh); p.shadeSt = shadeStats(p);
        drawRouteProfile(); // גם "גרף • צל" מופיע
        if (cond.key === a) condRender();
      }).catch(() => {});
    });
  }
  // צל לאורך המסלול (עצים – ESA WorldCover; Elev.shadeOf): לכל דגימה 1/0/255. החלקה – רוב ב-±2 דגימות (~30 מ'),
  // כך שקרחת קטנה ביער או עץ בודד בשטח פתוח לא "מפצלים" את הפס
  function smoothShade(sh) {
    const out = new Uint8Array(sh.length);
    for (let i = 0; i < sh.length; i++) {
      if (sh[i] === 255) { out[i] = 255; continue; }
      let t = 0, k = 0;
      for (let j = Math.max(0, i - 2); j <= Math.min(sh.length - 1, i + 2); j++) if (sh[j] !== 255) { k++; t += sh[j]; }
      out[i] = t * 2 > k ? 1 : 0;
    }
    return out;
  }
  // כמה מהמסלול בצל, והקטע החשוף הארוך ביותר (ומה הוא עולה)
  function shadeStats(p) {
    const sh = p.shade;
    let shaded = 0, known = 0, best = { len: 0, gain: 0, from: 0 }, run = null;
    for (let i = 1; i < sh.length; i++) {
      const d = p.dist[i] - p.dist[i - 1];
      if (sh[i] === 255) { run = null; continue; }
      known += d;
      if (sh[i]) { shaded += d; run = null; continue; }
      if (!run) run = { len: 0, gain: 0, from: p.dist[i - 1] };
      run.len += d; run.gain += Math.max(0, p.ele[i] - p.ele[i - 1]);
      if (run.len > best.len) best = { ...run };
    }
    return known ? { pct: Math.round((shaded / known) * 100), exposed: best } : null;
  }
  addEventListener('online', () => { if (active && prof === false) { Elev.lastError = ''; loadProfile(); } });

  // v344: המסלול בין הסרגל העליון (תמיד על המסך) לשורה שמעל הדוק (מיקום, סליידר, קנה מידה)
  function routePad(extra = 0) {
    const top = Math.round(document.querySelector('#controls .ktools').getBoundingClientRect().bottom) + 20 + extra;
    // הגובה הסופי של הדוק (התוכן שלו), לא הגובה שעל המסך: בפתיחת מסלול מהרשימה הדוק עוד גבוה (הרשימה הפתוחה) ומתכווץ בהנפשה –
    // לפיו המעטפת נכנסה לחלק קטן מהמסך, ושנייה אחר כך checkFar עשה התאמה שנייה (v360, "למה יש 2 התמרכזויות")
    return { top, bottom: $('dock-in').offsetHeight + 8 + 48 + 20 + extra, left: 30 + extra, right: 30 + extra };
  }
  function fitRoute(anim = {}) {
    const src = plan?.wps.length > 1 ? plan : active; // בתכנון – המסלול שמתכננים
    if (!src) return;
    const all = (src.segs || []).flatMap((sg) => sg.coords).concat((src.waypoints || []).map((w) => w.coord));
    if (all.length) map.fitBounds(Geo.bounds(all), { padding: routePad(), maxZoom: 16, ...anim });
  }

  async function showGpx(text, fit, save = true) {
    const doc = new DOMParser().parseFromString(text, 'application/xml');
    const g = Geo.parseGpx(doc);
    await setActive({ kind: 'gpx', name: g.name, text, waypoints: g.waypoints,
      segs: g.lines.map((l) => ({ coords: l, c: null })) }, { fit, save });
    return g;
  }


  async function clearRoute() {
    route = active = prof = null;
    turnsOff();
    await mapReady;
    syncRotate();
    map.getSource('route').setData(empty);
    map.getSource('wpts').setData(empty);
    setDevs(null);
    setStory(null);
    setWalked(null);
    clearScrub(); resetRange();
    applyLayers();
    renderDock();
    await db.del('active');
    await db.del('gpx');
  }

  // ---------- נתוני מסלול: אורך, עלייה/ירידה, זמן וגרף גובה ----------
  const fmtTime = (min) => { const h = Math.floor(min / 60), m = Math.round(min % 60); return h ? Tx`${h}:${String(m).padStart(2, '0')} ש'` : Tx`${m} דק'`; };
  const estTime = (lenM, gain, bike) => (bike ? (lenM / 1000) * 5 + (gain / 100) * 6 : (lenM / 1000) * 15 + (gain / 100) * 10); // גיבוי, כשאין גובה

  // ---------- הערכת זמן: לכל קטע של 15 מ' – מהירות לפי השיפוע (טובלר), × תוואי × קצב × כיול אישי ----------
  // טובלר: 6·e^(−3.5·|שיפוע+0.05|) קמ"ש – ירידה קלה הכי מהירה (~5), עלייה וגם ירידה תלולה מאטות.
  const PACES = [['normal', Tx('רגיל'), 1], ['fast', Tx('מהיר'), 1.15], ['kids', Tx('איטי'), 0.7]];
  let pace = localStorage.getItem('pace') || 'normal';
  const paceRow = () => PACES.find((x) => x[0] === pace) || PACES[0];
  const paceCal = (() => { try { return JSON.parse(localStorage.getItem('paceCal')) || {}; } catch { return {}; } })(); // {walk:{f,n}, bike:{f,n}}
  const calOf = (bike) => paceCal[bike ? 'bike' : 'walk'] || { f: 1, n: 0 };
  const TERRAIN = { walk: { road: 1.05, track: 1, path: 0.9, steps: 0.6, free: 0.6 }, bike: { road: 1.3, track: 1, path: 0.8, steps: 0.15, free: 0.5 } };
  const terrClass = (h) => (!h ? 'path' : h === 'free' ? 'free' : h === 'steps' ? 'steps' : h === 'track' ? 'track'
    : ['path', 'footway', 'bridleway', 'cycleway'].includes(h) ? 'path' : 'road');
  const terrCache = new WeakMap();
  function terrainOf(segs) { // [{to: מרחק מצטבר, cls}] לפי סוג הדרך של כל קטע
    if (!segs?.length) return null;
    if (terrCache.has(segs)) return terrCache.get(segs);
    const out = [];
    let acc = 0;
    for (const sg of segs) {
      for (let j = 1; j < sg.coords.length; j++) acc += Geo.haversine(sg.coords[j - 1], sg.coords[j]);
      out.push({ to: acc, cls: terrClass(sg.h) });
    }
    terrCache.set(segs, out);
    return out;
  }
  // השיפוע לאורך המסלול – מוחלק: הפרש הגובה על פני 60 מ' סביב כל דגימה (±GRADE_H), על הגובה שכבר מוחלק ב-Elev.profile
  // (ממוצע נע של ~105 מ'). כך אין "רעש" של כמה מטרים, ועלייה תלולה של 100 מ' ומעלה נשמרת כמעט במלואה (25% → ~23%).
  // משמש גם לצבע בגרף וגם לזמן – הם תמיד מסכימים
  const GRADE_H = 30;
  const gradeCache = new WeakMap();
  function gradesOf(p) {
    if (gradeCache.has(p)) return gradeCache.get(p);
    const n = p.ele.length, out = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const a = Math.max(0, p.dist[i] - GRADE_H), b = Math.min(p.total, p.dist[i] + GRADE_H);
      out[i] = b - a > 1 ? Math.max(-0.6, Math.min(0.6, (eleAt(p, b) - eleAt(p, a)) / (b - a))) : 0;
    }
    gradeCache.set(p, out);
    return out;
  }
  // מהירות (קמ"ש) לפי השיפוע. הליכה: טובלר, ועוד האטה בשיפוע קשה – עלייה מעל 15% (הקצב האנכי יורד מ-~530 מ' לשעה
  // ל-~360 ב-35%) וירידה מעל 15% (סלעים, ברכיים: ~440 מ' לשעה ב-35%; טובלר לבד נותן ~750). אופניים: עלייה כמו פעם;
  // ירידה – הכי מהיר ב-6%, ומשם לאט יותר ככל שתלול (בשביל – בלמים; 25% ומעלה כמעט הליכה ליד האופניים)
  function speedAt(sl, cls, bike) {
    if (bike) {
      const v = sl >= 0 ? 14 * Math.exp(-12 * sl) : sl >= -0.06 ? 14 * (1 - 8 * sl) : 20.7 - (-sl - 0.06) * 80;
      return Math.max(sl >= 0 ? 3 : 5, Math.min(25, v)) * TERRAIN.bike[cls];
    }
    let v = 6 * Math.exp(-3.5 * Math.abs(sl + 0.05));
    if (sl > 0.15) v *= Math.max(0.7, 1 - 1.5 * (sl - 0.15));
    else if (sl < -0.15) v *= Math.max(0.6, 1 - 2 * (-sl - 0.15));
    return v * TERRAIN.walk[cls];
  }
  // דקות תנועה (בלי עצירות) בין from ל-to (מרחקים בגרף). raw – בלי קצב וכיול (לכיול עצמו)
  function timeOf(p, from, to, segs, bike, raw) {
    if (!p) return null;
    const terr = terrainOf(segs), scale = terr ? terr[terr.length - 1].to / (p.total || 1) : 1, gr = gradesOf(p);
    let t = 0, ti = 0;
    for (let i = 1; i < p.dist.length; i++) {
      const a = p.dist[i - 1], b = p.dist[i];
      if (b <= from || b === a) continue;
      if (a >= to) break;
      const dx = Math.min(b, to) - Math.max(a, from);
      const sl = (gr[i - 1] + gr[i]) / 2;
      let cls = 'path';
      if (terr) { const al = a * scale; while (ti < terr.length - 1 && terr[ti].to < al) ti++; cls = terr[ti].cls; }
      t += (dx / 1000 / speedAt(sl, cls, bike)) * 60;
    }
    return raw ? t : t / (paceRow()[2] * calOf(bike).f);
  }
  // הכפתור מתחת לזמן: הקצב הנוכחי; נגיעה מחליפה רגיל → מהיר → איטי
  function paceLabel(bike) { return paceRow()[1] + (calOf(bike).n ? Tx(' · מותאם לך') : ''); }
  // הקצב בשורת האייקונים – אייקון שמתחלף (מעל הזמן): הולך / רץ / מבוגר עם ילד
  // בדוק: "קצב • רגיל" – טקסט שמתחלף בנגיעה (v289, "במקום אייקונים של אנשים"; כמו "יציאה" – טקסט), בלי הודעה קופצת
  function paceTextTo(btn, bike) {
    btn.textContent = Tx('קצב • ') + paceRow()[1];
    btn.setAttribute('aria-label', Tx('קצב: ') + paceLabel(bike));
  }
  function cyclePace() {
    pace = PACES[(PACES.indexOf(paceRow()) + 1) % PACES.length][0];
    try { localStorage.setItem('pace', pace); } catch { /* ignore */ }
    renderRouteInfo();
    if (plan) planTime();
  }

  function profileStats(p, from = 0, to = Infinity) {
    if (!p) return null;
    let gain = 0, loss = 0, ref = null;
    for (let i = 0; i < p.dist.length; i++) {
      if (p.dist[i] < from) continue;
      if (p.dist[i] > to) break;
      const v = p.ele[i];
      if (ref == null) { ref = v; continue; }
      if (v - ref >= 2) { gain += v - ref; ref = v; } else if (ref - v >= 2) { loss += ref - v; ref = v; }
    }
    return { gain, loss };
  }

  // חיפוש בינארי במערך מרחקים מצטבר: האינדקס האחרון ש-arr[i] <= d
  function idxAt(arr, d) {
    let lo = 0, hi = arr.length - 1;
    if (d <= arr[0]) return 0;
    if (d >= arr[hi]) return hi;
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (arr[m] <= d) lo = m; else hi = m; }
    return lo;
  }
  function eleAt(p, d) {
    const i = idxAt(p.dist, d), j = Math.min(i + 1, p.dist.length - 1);
    const t = j > i ? (d - p.dist[i]) / ((p.dist[j] - p.dist[i]) || 1) : 0;
    return p.ele[i] + (p.ele[j] - p.ele[i]) * Math.max(0, Math.min(1, t));
  }
  function pointAt(r, d) {
    const i = idxAt(r.cum, d), j = Math.min(i + 1, r.pts.length - 1);
    if (j === i || r.breaks.has(j)) return r.pts[i];
    const t = Math.max(0, Math.min(1, (d - r.cum[i]) / ((r.cum[j] - r.cum[i]) || 1)));
    const a = r.pts[i], b = r.pts[j];
    return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  }

  // הגרף נקי: בלי צירים. רק הקו, המיקום שלך והאצבע (המספרים עצמם בשורה שמעל)
  // בדוק: המילוי מקצה לקצה, אבל המסלול עצמו מתחיל ונגמר 14 פיקסלים מהקצוות ("ריפוד מסלול" – הגובה של ההתחלה/הסוף
  // ממשיך שטוח עד הקצה), כך שלנקודות 1 ו-7 יש קו ומספר מעליהן, ואפשר לגעת בהן; ומעל הגרף מקום לקו קצר גם בנקודה הגבוהה
  const PPAD = { l: 6, r: 6, t: 18, b: 4 }, PPAD_DOCK = { l: 14, r: 14, t: 25, b: 0 };
  // צבע לפי הקושי של השיפוע (באחוזים, בכיוון ההליכה): בעלייה – עד 7% ירוק (כמו תמיד), 10% צהוב, 14% כתום, 18% ומעלה אדום –
  // בהדרגה ביניהם (עלייה מתונה – לא "קשה"; עם סף 5% הגרף התמלא פסים קצרים). ירידה מתונה קלה מעלייה, אבל ירידה תלולה קשה
  // (ברכיים, החלקה) – אותם צבעים בספים גבוהים יותר: עד 12% ירוק, 15% צהוב, 20% כתום, 25% ומעלה אדום (`hardOf`)
  const GRADE_STOPS = [0.07, 0.10, 0.14, 0.18], DOWN_STOPS = [0.12, 0.15, 0.20, 0.25];
  function hardOf(g) {
    if (g >= 0) return g;
    const d = -g, D = DOWN_STOPS, S = GRADE_STOPS;
    if (d <= D[0]) return 0;
    for (let k = 1; k < D.length; k++) if (d <= D[k]) return S[k - 1] + (S[k] - S[k - 1]) * (d - D[k - 1]) / (D[k] - D[k - 1]);
    return S[S.length - 1];
  }
  const GRADE_COL = { day: [[46, 125, 79], [196, 156, 0], [230, 110, 10], [211, 47, 47]], night: [[129, 199, 132], [255, 213, 79], [255, 160, 64], [239, 83, 80]] };
  function gradeRgb(sl, night) {
    const cs = GRADE_COL[night ? 'night' : 'day'], S = GRADE_STOPS;
    if (sl <= S[0]) return cs[0];
    for (let k = 1; k < S.length; k++) if (sl <= S[k]) { const t = (sl - S[k - 1]) / (S[k] - S[k - 1]); return cs[k - 1].map((v, j) => Math.round(v + (cs[k][j] - v) * t)); }
    return cs[cs.length - 1];
  }
  // מעבר צבעים לאורך הגרף (משמאל לימין): עצירה בכל מקום שהצבע משתנה (בקפיצות של חצי אחוז) – לא בכל דגימה
  function gradeFill(g, p, X, W, night) {
    const gr = gradesOf(p), line = g.createLinearGradient(0, 0, W, 0), fill = g.createLinearGradient(0, 0, W, 0);
    const a = night ? 0.35 : 0.22;
    let last = null, prevX = 0;
    const stop = (x, q) => {
      const o = Math.max(0, Math.min(1, x / W)), rgb = gradeRgb(q / 200, night);
      line.addColorStop(o, `rgb(${rgb})`); fill.addColorStop(o, `rgba(${rgb},${a})`);
    };
    for (let i = 0; i < gr.length; i++) {
      const q = Math.round(Math.max(GRADE_STOPS[0], Math.min(0.18, hardOf(gr[i]))) * 200), x = X(p.dist[i]);
      if (q !== last) { if (last != null && x - prevX > 1) stop(prevX, last); stop(x, q); last = q; } // סוף הרצף הקודם, ואז הצבע החדש
      prevX = x;
    }
    stop(prevX, last);
    return { line, fill };
  }
  // marks.at – ההתקדמות (מה שעברת דהוי); marks.touch – האצבע (הקטע עד אליה בכתום, והגובה בנקודה)
  function drawProfile(canvas, p, marks = {}) {
    const dpr = devicePixelRatio || 1;
    const W = canvas.clientWidth, H = canvas.clientHeight;
    if (!W || !H) return;
    canvas.width = W * dpr; canvas.height = H * dpr;
    const g = canvas.getContext('2d');
    g.scale(dpr, dpr);
    g.clearRect(0, 0, W, H);
    const night = document.documentElement.classList.contains('ui-dark'); // הממשק כהה (לילה או תצלום)
    if (!p) {
      g.fillStyle = night ? '#999' : '#888'; g.font = '13px "Noto Sans Hebrew", sans-serif'; g.textAlign = 'center';
      g.fillText(canvas.id === 'ri-profile' && prof === null && active ? Tx('מחשב גובה…') : Tx('אין נתוני גובה') + (Elev.lastError ? ` (${Elev.lastError})` : Tx(' (נדרש אינטרנט פעם אחת)')), W / 2, H / 2);
      return;
    }
    const pad = canvas.id === 'ri-profile' ? PPAD_DOCK : PPAD; // בדוק – צמוד לצדדים ולתחתית
    const lo = p.min - 3, hi = p.max + 3;
    const clampD = (d) => Math.max(0, Math.min(d, p.total));
    // marks.view = [v0, v1] – רק הקטע של המסלול שרואים במפה (זום אופקי); בלי – כל המסלול
    const v0 = marks.view ? marks.view[0] : 0, vw = marks.view ? marks.view[1] - marks.view[0] : p.total;
    const X = (d) => pad.l + ((clampD(d) - v0) / (vw || 1)) * (W - pad.l - pad.r);
    const Y = (e) => pad.t + (1 - (e - lo) / (hi - lo || 1)) * (H - pad.t - pad.b);
    const ext = pad === PPAD_DOCK, n = p.ele.length; // ריפוד המסלול – הקו ממשיך שטוח עד הקצוות
    const xs = ext ? Math.min(0, X(0)) : X(0), xe = ext ? Math.max(W, X(p.total)) : X(p.total); // בזום – הקצוות מחוץ למסך
    const area = () => {
      g.beginPath(); g.moveTo(xs, H);
      if (ext) g.lineTo(xs, Y(p.ele[0]));
      p.dist.forEach((d, i) => g.lineTo(X(d), Y(p.ele[i])));
      if (ext) g.lineTo(xe, Y(p.ele[n - 1]));
      g.lineTo(xe, H); g.closePath();
    };
    const line = () => {
      g.beginPath();
      if (ext) g.moveTo(xs, Y(p.ele[0]));
      p.dist.forEach((d, i) => (i || ext ? g.lineTo : g.moveTo).call(g, X(d), Y(p.ele[i])));
      if (ext) g.lineTo(xe, Y(p.ele[n - 1]));
    };
    const band = (x0, x1, fn) => { g.save(); g.beginPath(); g.rect(x0, 0, x1 - x0, H); g.clip(); fn(); g.restore(); };
    const xAt = marks.at != null ? X(marks.at) : xs;
    g.lineWidth = 2;
    // מה שנשאר: ירוק, ובעליות וירידות תלולות – לפי הקושי, מירוק דרך צהוב וכתום עד אדום (`gradeFill`, `hardOf`)
    const slope = gradeFill(g, p, X, W, night);
    band(xAt, W, () => {
      area(); g.fillStyle = slope.fill; g.fill();
      line(); g.strokeStyle = slope.line; g.stroke();
    });
    // מה שעברת: דהוי
    if (marks.at != null) band(0, xAt, () => {
      area(); g.fillStyle = night ? 'rgba(255,255,255,.08)' : 'rgba(0,0,0,.06)'; g.fill();
      line(); g.strokeStyle = night ? 'rgba(255,255,255,.3)' : 'rgba(0,0,0,.25)'; g.stroke();
    });
    // הקטע המסומן (עד האצבע / בין שתי אצבעות): צבע מלא. הקו והמספר – אפור בהיר בכהה, אפור כהה בבהיר
    const hot = night ? '#d5d9dc' : '#59626a';
    const base = marks.from != null ? marks.from : marks.at != null && marks.touch != null && marks.at <= marks.touch ? marks.at : 0;
    // המילוי – מלא, בצבע הקו העליון של הגרף (ירוק, ובעליות – צבע השיפוע)
    if (marks.touch != null) band(X(base), X(marks.touch), () => { area(); g.fillStyle = slope.line; g.fill(); });
    const dot = (d, color, r = 5) => {
      g.fillStyle = color; g.strokeStyle = night ? '#1d2227' : '#fff'; g.lineWidth = 2;
      g.beginPath(); g.arc(X(d), Y(eleAt(p, clampD(d))), r, 0, 7); g.fill(); g.stroke();
    };
    // טווח (זום): מה שמחוץ לו – הריפוד בצדדים – דהוי
    if (marks.sel) {
      g.fillStyle = night ? 'rgba(38,44,50,.6)' : 'rgba(255,255,255,.6)';
      const xa = X(marks.sel[0]), xb = X(marks.sel[1]);
      if (xa > 0) g.fillRect(0, 0, xa, H);
      if (xb < W) g.fillRect(xb, 0, W - xb, H);
    }
    // מסלול סיפור: מכל נקודה – קו דק עד ראש הגרף, ומעליו (ברווח עדין) המספר שלה, מעט גדול יותר; נקודות צמודות – "2–3".
    // הגעת לנקודה – ירוק בתוך עיגול דק; הפרק הפתוח – כתום. (פעם: נקודה קטנה ומספר אפור צמוד לקו – "גס")
    if (marks.story?.length) {
      const fg = night ? '#ffffff' : '#2b3035', stem = night ? 'rgba(255,255,255,.32)' : 'rgba(43,48,53,.28)';
      const done = night ? '#81c784' : '#2e7d4f', ty = 9, top = ty + 9; // הקו – מהגרף עד מתחת למספר (תמיד לפחות 7 פיקסלים)
      // קיבוץ: מספרים שקרובים מדי זה לזה (פחות מ-18 פיקסלים) – תווית אחת
      const groups = [];
      for (const m of marks.story) {
        const x = X(m.d), last = groups[groups.length - 1];
        if (x < -6 || x > W + 6) continue; // בזום – נקודות מחוץ לקטע
        if (last && x - last.x1 < 18) { last.ms.push(m); last.x1 = x; } else groups.push({ ms: [m], x0: x, x1: x });
      }
      // התווית של האצבע (הגובה / הפרש הגובה) – איפה היא למעלה, לפי אותו חישוב כמו בציור שלה למטה
      let busy = null;
      if (marks.touch != null) {
        g.font = 'bold 12px "Noto Sans Hebrew", sans-serif';
        if (marks.from != null) {
          const cx = (X(marks.from) + X(marks.touch)) / 2;
          const w = g.measureText(Math.abs(Math.round(eleAt(p, clampD(marks.touch)) - eleAt(p, clampD(marks.from)))) + Tx(" מ'")).width;
          busy = [cx - w / 2, cx + w / 2 + 13];
        } else {
          const x = X(marks.touch), w = g.measureText(Math.round(eleAt(p, clampD(marks.touch))) + Tx(" מ'")).width;
          busy = x < 30 ? [x, x + w] : x > W - 30 ? [x - w, x] : [x - w / 2, x + w / 2];
        }
      }
      g.textAlign = 'center'; g.textBaseline = 'middle'; g.direction = 'ltr'; // "3–4" ולא "4–3"
      for (const gr of groups) {
        const allDone = gr.ms.every((m) => m.done), sel = gr.ms.some((m) => m.sel);
        const col = sel ? '#e65100' : allDone ? done : fg;
        for (const m of gr.ms) {
          const x = X(m.d), y = Y(eleAt(p, clampD(m.d)));
          g.strokeStyle = sel && m.sel ? 'rgba(230,81,0,.6)' : m.done ? done : stem; g.lineWidth = 1;
          g.beginPath(); g.moveTo(Math.round(x) + 0.5, y); g.lineTo(Math.round(x) + 0.5, Math.min(top, y - 7)); g.stroke();
        }
        const label = gr.ms.length > 1 ? `${gr.ms[0].n}–${gr.ms[gr.ms.length - 1].n}` : String(gr.ms[0].n);
        g.font = '500 12.5px "Noto Sans Hebrew", sans-serif';
        const tw = g.measureText(label).width, cx = Math.min(W - tw / 2 - 4, Math.max(tw / 2 + 4, (gr.x0 + gr.x1) / 2));
        // האצבע על הגרף – הגובה שלה כתוב באותו גובה למעלה: מספר שהוא מתקרב אליו דוהה בהדרגה (עד 20%), לא נעלם.
        // (פעם: נעלם לגמרי – "הם לא צריכים להיעלם")
        if (busy) {
          const gap = Math.max(busy[0] - (cx + tw / 2), (cx - tw / 2) - busy[1], 0), t = Math.min(1, gap / 26);
          g.globalAlpha = 0.2 + 0.8 * t * t * (3 - 2 * t);
        }
        g.fillStyle = col; g.fillText(label, cx, ty);
        if (allDone && !sel) { g.strokeStyle = done; g.lineWidth = 1; g.beginPath(); g.arc(cx, ty, Math.max(8, tw / 2 + 4), 0, 7); g.stroke(); }
        g.globalAlpha = 1;
      }
      g.textBaseline = 'alphabetic'; g.direction = 'inherit';
    }
    if (marks.at != null) dot(marks.at, '#1e88e5');
    if (marks.touch != null) {
      const ends = marks.from != null ? [marks.from, marks.touch] : [marks.touch];
      for (const d of ends) {
        const x = X(d);
        g.strokeStyle = hot; g.lineWidth = 1.5; g.setLineDash([4, 3]);
        g.beginPath(); g.moveTo(x, pad.t - 2); g.lineTo(x, H); g.stroke(); g.setLineDash([]);
        dot(d, hot, marks.sel ? 7 : 5); // טווח שנשאר – הקצוות ידיות, גדולות יותר
      }
      g.font = 'bold 12px "Noto Sans Hebrew", sans-serif'; g.fillStyle = hot;
      if (marks.from != null) {
        // שתי אצבעות: הפרש הגובה, באמצע
        const dh = Math.round(eleAt(p, clampD(marks.touch)) - eleAt(p, clampD(marks.from)));
        // המספר, ומימינו חץ מצויר בגובה הטקסט (התו ↗↘ בגופן קטן ודק)
        const cx = (X(marks.from) + X(marks.touch)) / 2, txt = Math.abs(dh) + Tx(" מ'");
        g.textAlign = 'center';
        g.fillText(txt, cx, 12);
        if (dh) {
          const w = g.measureText(txt).width, ax = cx + w / 2 + 4, s9 = 9, top = 3;
          g.save(); g.strokeStyle = hot; g.lineWidth = 1.7; g.lineCap = g.lineJoin = 'round';
          g.beginPath();
          if (dh > 0) { g.moveTo(ax, top + s9); g.lineTo(ax + s9, top); g.moveTo(ax + 2.5, top); g.lineTo(ax + s9, top); g.lineTo(ax + s9, top + s9 - 2.5); }
          else { g.moveTo(ax, top); g.lineTo(ax + s9, top + s9); g.moveTo(ax + s9, top + 2.5); g.lineTo(ax + s9, top + s9); g.lineTo(ax + 2.5, top + s9); }
          g.stroke(); g.restore();
        }
      } else {
        // הגובה בנקודה, מעל האצבע
        const x = X(marks.touch);
        g.textAlign = x < 30 ? 'left' : x > W - 30 ? 'right' : 'center';
        g.fillText(Math.round(eleAt(p, clampD(marks.touch))) + Tx(" מ'"), x, 12);
      }
    }
  }

  // נגיעה בגרף: גרירת האצבע בוחרת נקודה לאורך המסלול; שתי אצבעות – טווח (onPick(a, b)); בעזיבה – onEnd
  // claim(x) – אפשר "לתפוס" נגיעה (ידית של טווח): { move(d), end() }; onEnd(טווח, { d0, x0 – איפה האצבע הראשונה נגעה })
  function attachScrub(canvas, getProfile, onPick, onEnd, getView, claim) {
    canvas.style.touchAction = 'none';
    const fingers = new Map();
    // שתי אצבעות: כשהראשונה עוזבת – הטווח נשאר (לא הופך לאצבע אחת), ובסוף – onEnd(הטווח)
    // grabs – אצבעות שתפסו ידית (v356: שתי הידיות יחד, אצבע לכל אחת – "למשוך את שתי הנקודות בו זמנית")
    let multi = false, lastR = null, first = null;
    const grabs = new Map();
    const emit = () => {
      const v = [...fingers.values()];
      if (v.length >= 2) { multi = true; lastR = [Math.min(v[0], v[1]), Math.max(v[0], v[1])]; onPick(lastR[0], lastR[1]); }
      else if (v.length && !multi) onPick(v[0]);
    };
    const toD = (e) => {
      const p = getProfile();
      if (!p) return null;
      const r = canvas.getBoundingClientRect();
      const pd = canvas.id === 'ri-profile' ? PPAD_DOCK : PPAD;
      const f = (e.clientX - r.left - pd.l) / (r.width - pd.l - pd.r), v = getView?.();
      return v ? Math.max(0, Math.min(p.total, v[0] + f * (v[1] - v[0]))) : Math.max(0, Math.min(1, f)) * p.total;
    };
    canvas.addEventListener('pointerdown', (e) => {
      const d = toD(e);
      if (d == null) return;
      if (!fingers.size) {
        const c = claim?.(e.clientX, [...grabs.values()].map((g) => g.side));
        if (c) { grabs.set(e.pointerId, c); try { canvas.setPointerCapture(e.pointerId); } catch { /* ignore */ } return; }
        if (grabs.size) return; // אצבע שנייה שלא על הידית השנייה – לא נחשבת
        first = { d0: d, x0: e.clientX };
      }
      fingers.set(e.pointerId, d);
      try { canvas.setPointerCapture(e.pointerId); } catch { /* ignore */ }
      emit();
    });
    canvas.addEventListener('pointermove', (e) => {
      const g = grabs.get(e.pointerId);
      if (g) { const d = toD(e); if (d != null) g.move(d, e.clientX); return; }
      if (!fingers.has(e.pointerId)) return;
      const d = toD(e);
      if (d != null) { fingers.set(e.pointerId, d); emit(); }
    });
    for (const t of ['pointerup', 'pointercancel']) canvas.addEventListener(t, (e) => {
      const g = grabs.get(e.pointerId);
      if (g) { grabs.delete(e.pointerId); g.end(grabs.size > 0); return; }
      if (!fingers.delete(e.pointerId)) return;
      if (fingers.size) emit();
      else { const r = multi ? lastR : null; multi = false; lastR = null; onEnd?.(r, first); }
    });
  }

  // מה יש בין נקודה אחת לשנייה לאורך המסלול
  function legInfo(p, from, to, bike, segs) {
    const st = profileStats(p, from, to);
    const len = to - from;
    return { len, ele: eleAt(p, to), gain: st.gain, loss: st.loss, time: timeOf(p, from, to, segs, bike) ?? estTime(len, st.gain, bike) };
  }

  let scrub = null; // האצבע על הגרף של המסלול הפעיל: { b } – נקודה, { a, b } – שתי אצבעות (מרחקים בגרף)
  // על המפה: הקטע a→b של המסלול והנקודה (או שתי הנקודות)
  // שכבה מעל קטע של המסלול (from→to, מרחקים על המסלול), מחולקת כמו המסלול עצמו – כדי לזוז הצידה יחד איתו בקטעים משותפים
  // החלוקה של המסלול (כולל ההזזה בקטעים משותפים) מחושבת פעם אחת לכל מסלול ונשמרת עם מרחקים מצטברים –
  // בזמן גרירה על הגרף רק חותכים ממנה את הקטע (בלי לחפש שוב קטעים משותפים בכל תזוזה)
  let pieceCache = null;
  function routePieces(segs) {
    if (pieceCache?.segs === segs) return pieceCache.pieces;
    // קטע משותף שהמסלול נכנס אליו או יוצא ממנו – ההזזה עולה/יורדת בהדרגה (כמו השביל במפה), בלי מדרגה
    const raw = segs.flatMap((sg) => splitShared(sg));
    const near = (a, b) => a && b && Math.abs(a[0] - b[0]) < 1e-6 && Math.abs(a[1] - b[1]) < 1e-6;
    const split = [];
    raw.forEach((x, i) => {
      const v = sharedV(x.props);
      if (!v) return split.push(x);
      const prev = raw[i - 1], next = raw[i + 1];
      const t0 = !!prev && near(prev.coords[prev.coords.length - 1], x.coords[0]) && sharedV(prev.props) !== v;
      const t1 = !!next && near(next.coords[0], x.coords[x.coords.length - 1]) && sharedV(next.props) !== v;
      for (const y of taperSplit(x.coords, t0, t1)) split.push({ coords: y.coords, props: y.tf === 1 ? x.props : { ...x.props, tf: y.tf } });
    });
    const pieces = [];
    let acc = 0;
    for (const x of split) {
      const cum = [acc];
      for (let j = 1; j < x.coords.length; j++) cum.push((acc += Geo.haversine(x.coords[j - 1], x.coords[j])));
      pieces.push({ coords: x.coords, props: x.props, cum });
    }
    markRepeats(pieces);
    pieceCache = { segs, pieces };
    return pieces;
  }
  // דרך שהמסלול עובר בה פעמיים (הלוך ושוב, או לולאה שחוזרת) – מצוירת פעם אחת: קטע שכולו (התחלה, אמצע וסוף)
  // עד 5 מ' מקטע מוקדם יותר במסלול, ובאותו כיוון או הפוך – מסומן dup[j] ולא מצויר (גם לא העמעום / מה שהלכת עליו).
  // אחרת שני המעברים נראים כשני קווים צמודים (גאומטריה מעט שונה / הזזה לצד אחר)
  function markRepeats(pieces) {
    const D = 5, ALONG = 15, CELL = 10;
    const lat0 = pieces[0]?.coords[0][1] ?? 32.7, kx = 111320 * Math.cos((lat0 * Math.PI) / 180), ky = 110540;
    const grid = new Map();
    const P = (c) => [c[0] * kx, c[1] * ky];
    const distSeg = (p, s) => {
      const dx = s.b[0] - s.a[0], dy = s.b[1] - s.a[1], L2 = dx * dx + dy * dy;
      const t = L2 ? Math.max(0, Math.min(1, ((p[0] - s.a[0]) * dx + (p[1] - s.a[1]) * dy) / L2)) : 0;
      return Math.hypot(s.a[0] + t * dx - p[0], s.a[1] + t * dy - p[1]);
    };
    // המקום (לאורך המסלול) של המעבר הראשון שקרוב לנקודה, או -1
    const near = (p, dir, along) => {
      const cx = Math.floor(p[0] / CELL), cy = Math.floor(p[1] / CELL);
      let r = -1;
      for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) for (const s of grid.get(cx + i + ',' + (cy + j)) || []) {
        if (along - s.along < ALONG) continue;
        if (Math.abs(dir[0] * s.dir[0] + dir[1] * s.dir[1]) < 0.85) continue; // לא מקביל – חצייה, לא חזרה
        if (distSeg(p, s) < D && (r < 0 || s.along < r)) r = s.along;
      }
      return r;
    };
    for (const pc of pieces) {
      pc.dup = []; pc.dupOf = []; // dupOf – עד איפה צריך ללכת כדי שהמעבר הראשון יהיה מאחוריך
      for (let j = 1; j < pc.coords.length; j++) {
        const a = P(pc.coords[j - 1]), b = P(pc.coords[j]), len = Math.hypot(b[0] - a[0], b[1] - a[1]);
        if (len < 0.01) continue;
        const dir = [(b[0] - a[0]) / len, (b[1] - a[1]) / len], along = (pc.cum[j - 1] + pc.cum[j]) / 2;
        const m = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
        const na = near(a, dir, along), nm = na < 0 ? -1 : near(m, dir, along), nb = nm < 0 ? -1 : near(b, dir, along);
        if (nb >= 0) { pc.dup[j] = true; pc.dupOf[j] = Math.max(na, nm, nb) + 10; }
        const s = { a, b, dir, along };
        for (let x = Math.floor(Math.min(a[0], b[0]) / CELL); x <= Math.floor(Math.max(a[0], b[0]) / CELL); x++)
          for (let y = Math.floor(Math.min(a[1], b[1]) / CELL); y <= Math.floor(Math.max(a[1], b[1]) / CELL); y++) {
            const kk = x + ',' + y;
            if (!grid.has(kk)) grid.set(kk, []);
            grid.get(kk).push(s);
          }
      }
    }
  }
  function overlayFeatures(segs, from, to, k) {
    const out = [];
    for (const pc of routePieces(segs)) {
      const { coords: c, cum } = pc;
      if (cum[cum.length - 1] <= from || cum[0] >= to) continue;
      const at = (j, x) => { const d = cum[j] - cum[j - 1], t = d ? (x - cum[j - 1]) / d : 0; return [c[j - 1][0] + (c[j][0] - c[j - 1][0]) * t, c[j - 1][1] + (c[j][1] - c[j - 1][1]) * t]; };
      let line = [];
      const flush = () => { if (line.length > 1) out.push({ type: 'Feature', properties: { ...pc.props, k }, geometry: { type: 'LineString', coordinates: line } }); line = []; };
      for (let j = 1; j < c.length; j++) {
        if (cum[j] <= from || cum[j - 1] >= to) continue;
        if (k !== 'dot' && pc.dup?.[j]) { flush(); continue; } // מעבר חוזר – לא מצויר, גם לא מעליו
        if (!line.length) line.push(cum[j - 1] >= from ? c[j - 1] : at(j, from));
        line.push(cum[j] <= to ? c[j] : at(j, to));
      }
      flush();
    }
    return out;
  }
  // לכל היותר פעם אחת בפריים (גרירה מהירה שולחת הרבה אירועים)
  let scrubPending = null, scrubRaf = 0;
  function setScrubMap(...args) {
    scrubPending = args;
    if (!args[0]) { cancelAnimationFrame(scrubRaf); scrubRaf = 0; return drawScrubMap(); }
    if (!scrubRaf) scrubRaf = requestAnimationFrame(() => { scrubRaf = 0; drawScrubMap(); });
  }
  // בזמן הגרירה – שאר המסלול דוהה, כך שרואים רק את הקטע המסומן
  const SCRUB_FADE = 0.35;
  let routeFaded = false;
  function fadeRoute(on) {
    if (on === routeFaded) return;
    routeFaded = on;
    for (const id of ['route-casing', 'route-line']) if (map.getLayer(id)) map.setPaintProperty(id, 'line-opacity', on ? SCRUB_FADE : 1);
  }
  function drawScrubMap() {
    const [segs, r, p, a, b, both] = scrubPending || [];
    // בלי הדגשת הקטע על המפה ובלי לעמעם את שאר המסלול – רק השברון באצבע (או שני קווי הטווח). פעם: רצועה בצבע השביל
    // ושאר המסלול דוהה – "לא נראה מספיק טוב", ובהלוך-חזור מבלבל (1.12)
    fadeRoute(false);
    if (!segs || !r) return map.getSource('scrub')?.setData(empty);
    const ra = profToRoute(p, r, a), rb = profToRoute(p, r, b);
    const feats = [];
    const mark = (d, k) => { const at = pieceAt(segs, d) || routeAt(r, d); if (at) feats.push({ type: 'Feature', geometry: { type: 'Point', coordinates: at.p }, properties: { k, rot: at.brg } }); };
    if (both) {
      feats.push(...overlayFeatures(segs, -1, ra, 'out'), ...overlayFeatures(segs, rb, Infinity, 'out'));
      mark(ra, 'end'); mark(rb, 'end');
    } else mark(rb, 'scrub-chev');
    map.getSource('scrub')?.setData({ type: 'FeatureCollection', features: feats });
  }
  function clearScrub() { scrub = null; setScrubMap(null); }
  // נקודה וכיוון במרחק d – על הקו המצויר עצמו (המעוגל, ומוזז הצידה בקטע משותף כמו line-offset), כדי שהשברון
  // וקווי הטווח יישבו בדיוק על קצה הקטע המסומן ולא "ירקדו" בין הקו הגולמי לקו המצויר
  function pieceAt(segs, d) {
    const pcs = routePieces(segs);
    const pc = pcs.find((x) => x.cum[x.cum.length - 1] >= d) || pcs[pcs.length - 1];
    if (!pc || pc.coords.length < 2) return null;
    let j = 1;
    while (j < pc.coords.length - 1 && pc.cum[j] < d) j++;
    const a = pc.coords[j - 1], b = pc.coords[j], seg = pc.cum[j] - pc.cum[j - 1], t = seg ? Math.max(0, Math.min(1, (d - pc.cum[j - 1]) / seg)) : 0;
    let p = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
    // הכיוון – לא של הקטע הקצרצר שבו נמצאים (משתנה בכל נקודה בקו המעוגל – השברון "רועד" בסיבוב), אלא ממוצע
    // על חלון של ~18 פיקסלים לכל צד: מהנקודה שלפני עד הנקודה שאחרי
    const k = Math.cos((a[1] * Math.PI) / 180), mpp = (40075016 * k) / (512 * 2 ** map.getZoom());
    const w = Math.max(4, 18 * mpp), p0 = posAt(pcs, d - w), p1 = posAt(pcs, d + w);
    const brg = (Math.atan2((p1[0] - p0[0]) * k, p1[1] - p0[1]) * 180) / Math.PI;
    const v = sharedV(pc.props) * (pc.props.tf ?? 1);
    if (v) {
      const z = map.getZoom(), f = Math.max(0, Math.min(1, (1.5 ** (z - 11) - 1) / (1.5 ** 5 - 1)));
      const off = (1.5 + 3 * f) * SHARED_STEP * v; // כמו SHARED_OFFSET, בפיקסלים
      const pa = map.project(a), pb = map.project(b), dx = pb.x - pa.x, dy = pb.y - pa.y, n = Math.hypot(dx, dy) || 1;
      const pp = map.project(p), q = map.unproject([pp.x - (dy / n) * off, pp.y + (dx / n) * off]);
      p = [q.lng, q.lat];
    }
    return { p, brg };
  }
  // נקודה (בלי הזזה) במרחק d לאורך הקו המצויר
  function posAt(pcs, d) {
    const first = pcs[0], last = pcs[pcs.length - 1];
    if (d <= 0) return first.coords[0];
    const pc = pcs.find((x) => x.cum[x.cum.length - 1] >= d);
    if (!pc) return last.coords[last.coords.length - 1];
    let j = 1;
    while (j < pc.coords.length - 1 && pc.cum[j] < d) j++;
    const a = pc.coords[j - 1], b = pc.coords[j], seg = pc.cum[j] - pc.cum[j - 1], t = seg ? Math.max(0, Math.min(1, (d - pc.cum[j - 1]) / seg)) : 0;
    return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  }
  // נקודה וכיוון (מעלות מהצפון) במרחק d לאורך המסלול
  function routeAt(r, d) {
    if (!r?.pts?.length) return null;
    let i = 1;
    while (i < r.pts.length - 1 && r.cum[i] < d) i++;
    const a = r.pts[i - 1], b = r.pts[i], seg = r.cum[i] - r.cum[i - 1], t = seg ? Math.max(0, Math.min(1, (d - r.cum[i - 1]) / seg)) : 0;
    const k = Math.cos((a[1] * Math.PI) / 180);
    return { p: [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t], brg: (Math.atan2((b[0] - a[0]) * k, b[1] - a[1]) * 180) / Math.PI };
  }
  // סימני הגרירה על המסלול: שברון לבן (מצביע קדימה) וקו לבן ניצב לקצוות טווח – עם קו מתאר כהה דק, שייראו על כל צבע
  mapReady.then(() => {
    const img = (draw, w, h) => { const c = document.createElement('canvas'); c.width = w; c.height = h; const g = c.getContext('2d'); g.lineCap = g.lineJoin = 'round'; draw(g); return g.getImageData(0, 0, w, h); };
    const both = (g, path, lw) => { g.strokeStyle = 'rgba(0,0,0,.45)'; g.lineWidth = lw + 3; path(); g.stroke(); g.strokeStyle = '#fff'; g.lineWidth = lw; path(); g.stroke(); };
    if (!map.hasImage('scrub-chev')) map.addImage('scrub-chev', img((g) => both(g, () => { g.beginPath(); g.moveTo(13, 37); g.lineTo(28, 21); g.lineTo(43, 37); }, 6), 56, 56), { pixelRatio: 2 });
  });
  // הפרש גובה: חץ במקום סימן (+/− מתהפך בטקסט עברי)
  const signed = (v) => (Math.round(v) > 0 ? '↗ ' : Math.round(v) < 0 ? '↘ ' : '') + Math.abs(Math.round(v)) + Tx(" מ'");

  // מרחק בגרף -> מרחק על המסלול (כמעט זהים; מתקן הבדלים קטנים בשיטת החישוב)
  const profToRoute = (p, r, d) => (p.total ? (d * r.total) / p.total : 0);

  // ---------- המסלול בדוק ----------
  // שני מצבים: תצוגה מקדימה (לפני היציאה) וניווט (active.nav). שורת מספרים אחת:
  // בתצוגה – של כל המסלול; בניווט – מה שנשאר; בגרירה על הגרף – עד האצבע (בכתום), וחוזרת בעזיבה.
  const fmtClock = (min) => { const t = new Date(Date.now() + min * 60000); return `\u2066~${t.getHours()}:${String(t.getMinutes()).padStart(2, '0')}\u2069`; }; // בידוד LTR בתוך טקסט עברי
  const mtr = (v) => Math.round(v) + Tx(" מ'");
  // חץ עלייה/ירידה (↗ ↘) בתחילת תווית או ערך – אייקון בגובה הטקסט שלידו (התו עצמו קטן ודק בגופן)
  const ARROW = { '↗': 'M2.5 9.5L9.5 2.5M4 2.5h5.5V8', '↘': 'M2.5 2.5l7 7M9.5 4v5.5H4' };
  const arrowSvg = (ch) => `<svg class="arr" viewBox="0 0 12 12" aria-hidden="true"><path d="${ARROW[ch]}"/></svg>`;
  function setLabel(el, l) {
    const m = /^([↗↘])\s*(.*)$/.exec(l);
    if (!m) return void (el.textContent = l);
    el.innerHTML = arrowSvg(m[1]);
    el.append(' ' + m[2]);
  }
  function setStats(cells, hot) {
    cells.forEach(([l, v], i) => {
      setLabel($('st-l' + (i + 1)), l);
      setLabel($('st-v' + (i + 1)), v);
    });
    $('ri-stats').classList.toggle('hot', !!hot);
    const l4 = cells[3]?.[0] || '';
    // גלולת הקצב – כשאין זמן (טווח בגרף) רק מוסתרת ושומרת את המקום, כדי שהדוק לא יקפוץ
    $('ri-pace').hidden = false;
    $('ri-pace').style.visibility = /זמן|סיום|מגיעים|Time|Finish|Arrival/.test(l4) ? '' : 'hidden';
    paceTextTo($('ri-pace'), !!active?.opts?.bike);
  }
  function renderRouteInfo() {
    if (!active || !route || dockMode() !== 'route') return;
    const total = route.total;
    const bike = !!active.opts?.bike;
    const nav = !!active.nav;
    // התקדמות על הגרף (רק בניווט)
    const atP = nav && prevAlong != null && prof ? (prevAlong * prof.total) / (total || 1) : null;
    // לפני היציאה: יוצאים מכל נקודה על המסלול, רק כשקרובים אליו
    // הכותרת – השם בלבד; ▶ / ■ בשורת האייקונים (צבע הוא שפה: אפור – ממתין, ירוק – בניווט)
    $('ri-name').textContent = active.name || Tx('מסלול');
    $('r-note').classList.toggle('nav', nav); // בניווט – בלי שורת ההודעה (היא רק למסלול שעוד לא התחיל)
    $('r-back').setAttribute('aria-label', nav ? Tx('יציאה מהניווט') : Tx('חזרה לרשימת המסלולים'));
    $('r-edit').hidden = nav; // עריכה – בתצוגה (בניווט – אחר כך)
    // ניווט ברכב (v351, "האייקון צריך להיות מראש מזוהה עם ניווט ברכב") – בתצוגה בלבד
    $('r-drive').hidden = nav || !driveTarget();
    $('r-drive').setAttribute('aria-label', story?.park ? Tx('ניווט ברכב לחניה') : Tx('ניווט ברכב לתחילת המסלול'));
    $('r-cam').hidden = !window.Cam?.on(); // מצלמה לסיפור הדרך (v362) – רק בטלפון שבו הודלקה בלוח הפיתוח
    const wait = prof === false ? '–' : '…'; // נכשל – קו; עוד מחשב – שלוש נקודות
    const rg = scrub?.a != null ? scrub : !scrub && sel ? sel : null;
    if (rg && prof) {
      // שתי אצבעות: הטווח שביניהן (גם אחרי העזיבה – `sel`)
      const L = legInfo(prof, rg.a, rg.b, bike, active.segs);
      setStats([[Tx('טווח'), Geo.fmtDist(L.len)], [Tx('↗ עלייה'), mtr(L.gain)], [Tx('↘ ירידה'), mtr(L.loss)],
        [Tx('הפרש גובה'), signed(eleAt(prof, rg.b) - eleAt(prof, rg.a))]], true);
      setScrubMap(active.segs, route, prof, rg.a, rg.b, true);
    } else if (scrub && prof) {
      // האצבע על הגרף: מהמיקום שלך (בניווט, אם הנקודה לפניך) או מתחילת המסלול
      const from = atP != null && atP <= scrub.b ? atP : 0;
      const L = legInfo(prof, from, scrub.b, bike, active.segs);
      setStats([[from > 0 ? Tx('ממך עד כאן') : Tx('עד כאן'), Geo.fmtDist(L.len)], [Tx('↗ עלייה'), mtr(L.gain)], [Tx('↘ ירידה'), mtr(L.loss)],
        [Tx('מגיעים'), fmtClock(L.time)]], true);
      setScrubMap(active.segs, route, prof, from, scrub.b);
    } else if (nav && atP != null) {
      const rem = profileStats(prof, atP), left = total - prevAlong;
      const t = timeOf(prof, atP, prof.total, active.segs, bike);
      setStats([[Tx('נותרו'), Geo.fmtDist(left)], [Tx('↗ לעלות'), mtr(rem.gain)], [Tx('↘ לרדת'), mtr(rem.loss)], [Tx('🏁 סיום'), fmtClock(t)]]);
    } else {
      const t = prof ? timeOf(prof, 0, prof.total, active.segs, bike) : null;
      setStats([[Tx('אורך'), Geo.fmtDist(total)], [Tx('↗ עלייה'), prof ? mtr(prof.gain) : wait], [Tx('↘ ירידה'), prof ? mtr(prof.loss) : wait],
        [Tx('⏱ זמן'), t != null ? fmtTime(t) : wait]]);
    }
    profMarks = { at: atP, touch: scrub ? scrub.b : sel?.b, from: scrub ? scrub.a : sel?.a, story: storyMarks() };
    drawRouteProfile();
    renderStoryBtn();
  }
  // טווח = זום (v325, "טווח יגרום לזום אוטומטי על הטווח אבל עם ריפוד בצדדים… נגיעה בצד מבטלת… אפשר להזיז את נקודות
  // הטווח… זכוכית המגדלת אדומה ועם x"): שתי אצבעות – טווח; בעזיבה הגרף מתקרב אליו ברכות (`animView`), עם ריפוד של
  // 15% מכל צד (שם המסלול דהוי), והמפה – למעטפת הטווח (`fitRange`). הקצוות – ידיות (`claim` ב-attachScrub): גרירה
  // לתוך הריפוד – הטווח גדל, פנימה – קטן; בזמן הגרירה קנה המידה קבוע (הידית לא בורחת מהאצבע), ובעזיבה – מתכוונן מחדש.
  // נגיעה בריפוד – ביטול (כל המסלול); אצבע אחת בתוך הטווח – כמו תמיד, והזום נשאר; שתי אצבעות – טווח חדש.
  // 🔍✕ אדומה – ביטול. (פעם, v324: טווח נשאר ו-🔍+ / 🔍− לזום, ופס דק בתחתית הגרף; לפני כן, v314 – זום לפי המפה)
  let profMarks = {}, profView = null, sel = null, viewRaf = 0;
  const drawRouteProfile = () => { drawProfile($('ri-profile'), prof, { ...profMarks, view: profView, sel: sel && [sel.a, sel.b] }); syncGraphBtns(); };
  function resetRange() { const had = sel; sel = null; if (had) applyLayers(); profView = null; cancelAnimationFrame(viewRaf); viewRaf = 0; }
  const RANGE_PAD = 0.15, VIEW_MIN = 150; // מטרים בגרף לפחות (הפרופיל – דגימה כל 15 מ')
  function viewFor(a, b) {
    const T = prof.total;
    let p = (b - a) * RANGE_PAD, v0 = a - p, v1 = b + p;
    if (v1 - v0 < VIEW_MIN) { const m = (a + b) / 2; v0 = m - VIEW_MIN / 2; v1 = m + VIEW_MIN / 2; }
    if (v0 < 0) { v1 -= v0; v0 = 0; }
    if (v1 > T) { v0 -= v1 - T; v1 = T; }
    return [Math.max(0, v0), Math.min(T, v1)];
  }
  // הגרף עובר ברכות מהתצוגה הנוכחית ליעד (null – כל המסלול)
  function animView(to) {
    if (!prof) return;
    cancelAnimationFrame(viewRaf);
    const full = [0, prof.total], f = profView || full, t = to || full, t0 = performance.now(), D = 320;
    const step = (now) => {
      const k = Math.min(1, (now - t0) / D), e = 1 - (1 - k) ** 3;
      profView = k < 1 ? [f[0] + (t[0] - f[0]) * e, f[1] + (t[1] - f[1]) * e] : to;
      drawRouteProfile();
      viewRaf = k < 1 ? requestAnimationFrame(step) : 0;
    };
    viewRaf = requestAnimationFrame(step);
  }
  // המפה – ברכות למעטפת של קטע במסלול (בניווט – המעקב נעצר, וחוזר לבד אחרי 8 שנ' כמו בהזזה ביד)
  function fitRange(a, b) {
    if (!route || !prof) return;
    const ra = profToRoute(prof, route, a), rb = profToRoute(prof, route, b), pts = [];
    for (let i = 0; i < route.pts.length; i++) if (route.cum[i] >= ra && route.cum[i] <= rb) pts.push(route.pts[i]);
    for (const d of [ra, rb]) { const at = routeAt(route, d); if (at) pts.push(at.p); }
    if (pts.length < 2) return;
    if (follow) setFollow(false);
    map.fitBounds(Geo.bounds(pts), { padding: routePad(10), maxZoom: 17, duration: 1200, easing: SOFT });
  }
  function setRange(a, b) {
    sel = { a, b };
    applyLayers();
    animView(viewFor(a, b));
    fitRange(a, b);
    renderRouteInfo();
  }
  function cancelRange() {
    if (!sel) return;
    sel = null; setScrubMap(null);
    applyLayers();
    animView(null);
    renderRouteInfo();
    if (!active?.nav) fitRoute({ duration: 1200, easing: SOFT });
  }
  // מרחק בגרף → x על המסך (לפי התצוגה הנוכחית)
  function profX(d) {
    const r = $('ri-profile').getBoundingClientRect(), v0 = profView ? profView[0] : 0, vw = profView ? profView[1] - profView[0] : prof.total;
    return r.left + PPAD_DOCK.l + ((d - v0) / (vw || 1)) * (r.width - PPAD_DOCK.l - PPAD_DOCK.r);
  }
  // מספר של נקודת סיפור ליד x (נגיעה בו פותחת את הפרק – לא מבטלת את הטווח)
  function storyNear(x) {
    const ms = storyMarks();
    if (!ms || !prof) return -1;
    let best = -1, bd = 16;
    ms.forEach((m, i) => { const dx = Math.abs(profX(m.d) - x); if (dx < bd) { bd = dx; best = i; } });
    return best;
  }
  // 🔍✕ – רק כשיש טווח (זום): אדומה, ביטול. (פעם, v324–v326: גם מתג "צבע • שיפוע" / "צבע • צל" – הגרף בצבעי הצל;
  // בוטל ב-v327, "צבע הגרף מטעה… לא ברור אם אפשר להיות מדויקים": הצל – רק סיכום במילים ב"לפני היציאה")
  function syncGraphBtns() {
    const z = $('r-zoom');
    if (z) z.hidden = !sel;
  }
  attachScrub($('ri-profile'), () => prof, (a, b) => {
    scrub = b == null ? { b: a } : { a, b };
    renderRouteInfo();
  }, (r, g) => {
    clearScrub();
    if (r && prof && r[1] - r[0] > Math.min(40, prof.total / 50)) return setRange(r[0], r[1]);
    // נגיעה בריפוד (מחוץ לטווח, אצבע אחת) – ביטול; אלא אם זה מספר של נקודת סיפור
    if (!r && sel && g && (g.d0 < sel.a || g.d0 > sel.b) && storyNear(g.x0) < 0) return cancelRange();
    renderRouteInfo();
  }, () => profView, (x, taken) => {
    // ידית: נגיעה ליד קצה של הטווח (±20 פיקסלים) – גרירה שלו; אצבע שנייה – הידית השנייה (taken – מה שכבר נתפס)
    if (!sel || !prof) return null;
    const cand = ['a', 'b'].filter((k) => !taken.includes(k)).map((k) => [k, Math.abs(x - profX(sel[k]))]).sort((p, q) => p[1] - q[1]);
    if (!cand.length || cand[0][1] > (taken.length ? 32 : 20)) return null;
    const end = cand[0][0], gap = Math.min(30, prof.total / 50);
    // זום אאוט רציף (v326, "משיכה רציפה של נקודה לכיוון זום אאוט בטווח צריכה לבצע זום אאוט רציף"): כל עוד הידית
    // ברצועה שבקצה הגרף (12% מהרוחב) – התצוגה מתרחבת לאותו צד, מהר יותר ככל שהאצבע עמוק יותר; הקצה נשאר באצבע
    cancelAnimationFrame(viewRaf); viewRaf = 0;
    if (!profView) profView = [0, prof.total];
    let fx = x, raf = 0, last = 0;
    const put = (d) => {
      if (end === 'a') sel.a = Math.max(0, Math.min(d, sel.b - gap)); else sel.b = Math.min(prof.total, Math.max(d, sel.a + gap));
    };
    const tick = (now) => {
      raf = 0;
      const r = $('ri-profile').getBoundingClientRect(), l = r.left + PPAD_DOCK.l, w = r.width - PPAD_DOCK.l - PPAD_DOCK.r, zone = w * 0.12;
      const depth = Math.max(0, Math.min(1, end === 'a' ? (l + zone - fx) / zone : (fx - (l + w - zone)) / zone));
      if (depth <= 0) { last = 0; return; }
      const dt = last ? Math.min(0.05, (now - last) / 1000) : 0; last = now;
      let [v0, v1] = profView;
      const grow = (v1 - v0) * 1.2 * depth * dt; // עד פי ~3.3 בשנייה בעומק מלא
      if (end === 'a') v0 = Math.max(0, v0 - grow); else v1 = Math.min(prof.total, v1 + grow);
      profView = [v0, v1];
      put(v0 + ((fx - l) / w) * (v1 - v0));
      renderRouteInfo();
      if ((end === 'a' && v0 > 0) || (end === 'b' && v1 < prof.total)) raf = requestAnimationFrame(tick); else last = 0;
    };
    return {
      side: end,
      move(d, cx) {
        fx = cx; put(d); renderRouteInfo();
        if (!raf) raf = requestAnimationFrame(tick);
      },
      end(more) {
        cancelAnimationFrame(raf); raf = 0;
        if (more) return; // הידית השנייה עוד באצבע – מתכווננים כשגם היא עוזבת
        // v330: שתי הידיות בקצוות של כל המסלול – יוצאים ממצב טווח ("משיכת הנקודות חזרה לקצוות… יציאה ממצב טווח")
        const tol = Math.max(20, prof.total * 0.01);
        if (sel.a <= tol && sel.b >= prof.total - tol) return cancelRange();
        setRange(sel.a, sel.b);
      },
    };
  });
  $('r-zoom').addEventListener('click', cancelRange);


  // יציאה – מכותרת הדוק: בניווט – עוצרים את הניווט; אחרת – חוזרים לרשימה, כמו שהייתה
  async function exitRoute() {
    dock.libOpen = true;
    await clearRoute();
  }
  // ⤳ – חזרה לרשימת המסלולים (אותו אייקון שממנו נכנסים)
  $('r-back').addEventListener('click', () => {
    if (!active) return;
    // "יציאה": חזרה לרשימה; בניווט – עצירה ויציאה ("עצור זה יציאה"), עם שאלה – שומרים מעצירה בטעות
    if (active.nav) return ask(Tx('לעצור את הניווט?'), Tx('עצור'), async () => { stopNav(); await reviewDevs(); exitRoute(); });
    exitRoute();
  });

  // יוצאים לדרך – לבד, בלי ▶ (v291): כשהמסלול פתוח בודקים איפה אתה – בפתיחה, בכל חזרה לאפליקציה, ובזמן שהמסלול
  // על המסך כל דקה–שתיים. ליד המסלול – הניווט מתחיל; רחוק – רק התצוגה (אפשר לקרוא את הסיפור בבית), והודעה קטנה
  // מתחת לשם שנעלמת. כל בדיקה – מיקום אחד ולא GPS רציף: קודם מיקום זול (רשת, עד דקה ישן) שמספיק כדי לדעת
  // שאתה רחוק; רק כשאולי קרוב – מיקום מדויק. ההתקדמות מתחילה מאיפה שנמצאים. (פעם: ▶ שבדק בנגיעה)
  const NEAR_ROUTE = 200; // מטרים
  let autoT = 0, autoRun = 0;
  const posOf = (g) => ({ p: [g.coords.longitude, g.coords.latitude], accuracy: g.coords.accuracy });
  const getPos = (high) => Platform.currentPosition({ enableHighAccuracy: high, maximumAge: 10000, timeout: high ? 20000 : 8000 }).then(posOf);
  // הודעה מתחת לשם המסלול: מעומעמת, נעלמת לבד; המקום שלה שמור מראש (בתצוגה) – הדוק לא קופץ
  // כשאין הודעה – באותה שורה מצב המסלול היום (מזג אוויר, אפיק, שקיעה – condLine)
  function routeNote(m) {
    clearTimeout(routeNote.t);
    routeNote.m = m || '';
    noteDraw();
    if (m) routeNote.t = setTimeout(() => { routeNote.m = ''; noteDraw(); }, 5000);
  }
  function noteDraw() {
    const el = $('r-note'), c = !routeNote.m && cond.line;
    el.classList.toggle('cond', !!c);
    el.classList.toggle('w1', c?.lvl === 1); el.classList.toggle('w2', c?.lvl === 2);
    if (c) el.innerHTML = c.html; else el.textContent = routeNote.m;
    el.classList.toggle('on', !!(routeNote.m || c));
  }
  let mapsAsking = false; // שאלת המפות פתוחה (askRouteMaps) – בדיקת המיקום מחכה לה
  function autoStop() { clearTimeout(autoT); autoT = 0; autoRun++; }
  async function autoCheck(note = false) {
    clearTimeout(autoT); autoT = 0;
    if (!showingRoute() || active.nav || document.hidden || !Platform.hasGeo() || mapsAsking) return;
    const run = ++autoRun, again = (ms) => { if (run === autoRun) autoT = setTimeout(() => autoCheck(false), ms); };
    const near = (pos) => { const r = Geo.locate(route, pos.p, null); return { r, ok: !!r && r.off <= Math.max(NEAR_ROUTE, pos.accuracy || 0) }; };
    try {
      let pos = watchId != null && lastPos ? lastPos : null; // ה-GPS כבר דלוק ("מיקום") – משתמשים בו
      if (!pos) {
        const rough = await getPos(false).catch(() => null);
        if (run !== autoRun) return;
        const rr = rough && Geo.locate(route, rough.p, null);
        if (rr && rr.off - rough.accuracy > 2000) { if (note) routeNote(Tx`${Geo.fmtDist(rr.off)} ממך · הניווט יתחיל לבד ליד המסלול`); return again(120000); }
        pos = await getPos(true);
      }
      if (run !== autoRun || !showingRoute() || active.nav) return;
      const { r, ok } = near(pos);
      if (ok) return beginNav(pos);
      if (note && r) routeNote(Tx`${Geo.fmtDist(r.off)} ממך · הניווט יתחיל לבד ליד המסלול`);
      again(r && r.off < 2000 ? 60000 : 120000);
    } catch (e) {
      if (run !== autoRun) return;
      if (e?.code === 1) { if (note) routeNote(Tx('אין הרשאת מיקום · הניווט לא יתחיל לבד')); return; } // בלי הרשאה – לא שואלים שוב ושוב
      if (note) routeNote(Tx('המיקום לא נמצא · ננסה שוב'));
      again(60000);
    }
  }
  document.addEventListener('visibilitychange', () => { if (document.hidden) autoStop(); else if (showingRoute() && !active.nav) autoCheck(true); });

  // ---- מצב המסלול היום: האם כדאי לצאת (v318) ----
  // מזג אוויר מ-Open-Meteo (חינמי, בלי מפתח; הבקשה – עם מרכז המסלול, לא המיקום שלך): גשם בימים האחרונים ובתחזית,
  // חום, שקיעה. ומהמסלול עצמו: כמה ממנו עובר באפיק נחל (נחלים מהמפות שהורדו – עד 20 מ' מהקו, רצף של 50 מ' ומעלה;
  // קצר מזה – חציית נחל). הכללים – כלל אצבע (מודל ברשת של כמה ק"מ, לא מדידה במקום). אחרי השקיעה – הבדיקה למחר.
  // שורה אחת מתחת לשם (במקום שמור להודעות): ✓ / שימו לב / לא מומלץ; נגיעה – הפירוט
  const cond = { key: null, line: null, wx: null, bed: null };
  const WX_TTL = 3600e3, WX_MAX_AGE = 12 * 3600e3;
  const wxKey = (c) => 'wx2:' + c.map((v) => (Math.round(v * 20) / 20).toFixed(2)).join('_');
  function wxLoad(c) { try { const j = JSON.parse(localStorage.getItem(wxKey(c))); return j?.d ? j : null; } catch { return null; } }
  async function wxFetch(c) {
    const old = wxLoad(c);
    if (old && Date.now() - old.t < WX_TTL) return old;
    if (!navigator.onLine) return old;
    try {
      const u = `https://api.open-meteo.com/v1/forecast?latitude=${c[1].toFixed(3)}&longitude=${c[0].toFixed(3)}`
        + '&hourly=precipitation,precipitation_probability&daily=sunrise,sunset,temperature_2m_max,temperature_2m_min,precipitation_sum,wind_speed_10m_max,weather_code'
        + '&past_days=7&forecast_days=3&timezone=auto'; // שעון המקום של המסלול (v413; פעם תמיד שעון ישראל – בלוס אנג'לס הימים נחתכו לא נכון)
      const r = await fetch(u);
      if (!r.ok) throw new Error(r.status);
      const d = await r.json();
      if (!d.hourly?.time || !d.daily?.time) throw new Error('bad');
      const j = { t: Date.now(), d };
      try {
        // רק ה-10 האחרונים
        Object.keys(localStorage).filter((k) => k.startsWith('wx:')).forEach((k) => localStorage.removeItem(k)); // לפני v320
        const ks = Object.keys(localStorage).filter((k) => k.startsWith('wx2:'));
        if (ks.length > 10) ks.map((k) => [k, JSON.parse(localStorage.getItem(k))?.t || 0]).sort((a, b) => a[1] - b[1]).slice(0, ks.length - 10).forEach(([k]) => localStorage.removeItem(k));
        localStorage.setItem(wxKey(c), JSON.stringify(j));
      } catch {}
      return j;
    } catch { return old; }
  }
  // גשם שנמדד (v345): תחנות השירות המטאורולוגי – rain.json שנבנה כל 3 שעות ב-Actions (rain.yml, tools/ims_rain.py; הטוקן –
  // סוד ב-GitHub, לא באפליקציה) ונשמר בענף ims-data. "כמה גשם ירד" – מהתחנה הקרובה (עד 15 ק"מ, מדידה מ-6 השעות
  // האחרונות, 80% מהמדידות של השבוע תקינות) במקום המודל של Open-Meteo; התחזית – Open-Meteo. בלי תחנה – כמו פעם
  const IMS_URL = 'https://raw.githubusercontent.com/SpaceSlinky/Shvilim/ims-data/rain.json';
  const IMS_KM = 15, IMS_FRESH = 6 * 3600e3;
  function imsLoad() { try { const j = JSON.parse(localStorage.getItem('imsRain')); return j?.st ? j : null; } catch { return null; } }
  async function imsFetch() {
    const old = imsLoad();
    if (old && Date.now() - (old.got || 0) < WX_TTL) return old;
    if (!navigator.onLine) return old;
    try {
      const r = await fetch(IMS_URL, { cache: 'no-cache' });
      if (!r.ok) throw new Error(r.status);
      const j = await r.json();
      if (!Array.isArray(j.st)) throw new Error('bad');
      j.got = Date.now();
      try { localStorage.setItem('imsRain', JSON.stringify(j)); } catch {}
      return j;
    } catch { return old; }
  }
  // התחנה הקרובה למרכז המסלול שאפשר לסמוך עליה
  function imsNear(j, c) {
    if (!j) return null;
    let best = null, bd = Infinity;
    for (const s of j.st) {
      if (Date.now() - s.e > IMS_FRESH || s.c < 0.8) continue;
      const d = Geo.haversine(c, [s.x, s.y]);
      if (d < bd) { bd = d; best = s; }
    }
    return best && bd <= IMS_KM * 1000 ? { ...best, d: bd } : null;
  }
  // כמה מהמסלול באפיק: דגימה כל 10 מ', המרחק לקטע הנחל הקרוב (אינדקס רשת), רצפים
  function bedOf(rt) {
    if (!mapFC || !rt || rt.pts.length < 2) return null;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const [x, y] of rt.pts) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    const P = 0.002, G = 0.001, ky = 111320, kx = 111320 * Math.cos(((y0 + y1) / 2) * Math.PI / 180);
    const grid = new Map(); let n = 0;
    const add = (a, b) => {
      const gx0 = Math.floor(Math.min(a[0], b[0]) / G), gx1 = Math.floor(Math.max(a[0], b[0]) / G);
      const gy0 = Math.floor(Math.min(a[1], b[1]) / G), gy1 = Math.floor(Math.max(a[1], b[1]) / G);
      for (let gx = gx0; gx <= gx1; gx++) for (let gy = gy0; gy <= gy1; gy++) { const k = gx * 1e6 + gy; (grid.get(k) || grid.set(k, []).get(k)).push(a, b); }
      n++;
    };
    // האם יש נתונים מתחת למסלול בכלל (משבצות שהורדו) – אחרת לא יודעים
    let covered = false;
    for (const f of mapFC.features) {
      const g = f.geometry; if (!g) continue;
      const lines = g.type === 'LineString' ? [g.coordinates] : g.type === 'MultiLineString' ? g.coordinates : null;
      if (!lines) continue;
      for (const l of lines) for (let i = 1; i < l.length; i++) {
        const a = l[i - 1], b = l[i];
        if (Math.max(a[0], b[0]) < x0 - P || Math.min(a[0], b[0]) > x1 + P || Math.max(a[1], b[1]) < y0 - P || Math.min(a[1], b[1]) > y1 + P) continue;
        covered = true;
        if (f.properties?.k === 'water') add(a, b);
      }
    }
    if (!covered) return null;
    const D = 20, near = (p) => {
      const gx = Math.floor(p[0] / G), gy = Math.floor(p[1] / G);
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
        const L = grid.get((gx + dx) * 1e6 + gy + dy); if (!L) continue;
        for (let i = 0; i < L.length; i += 2) {
          const ax = (L[i][0] - p[0]) * kx, ay = (L[i][1] - p[1]) * ky, bx = (L[i + 1][0] - p[0]) * kx, by = (L[i + 1][1] - p[1]) * ky;
          const vx = bx - ax, vy = by - ay, l2 = vx * vx + vy * vy;
          const t = l2 ? Math.max(0, Math.min(1, -(ax * vx + ay * vy) / l2)) : 0;
          if ((ax + t * vx) ** 2 + (ay + t * vy) ** 2 <= D * D) return true;
        }
      }
      return false;
    };
    let bed = 0, cross = 0, runA = null, last = 0;
    const end = (d) => { if (runA == null) return; if (d - runA >= 50) bed += d - runA; else cross++; runA = null; };
    if (n) {
      for (let i = 1; i < rt.pts.length; i++) {
        const a = rt.pts[i - 1], b = rt.pts[i], len = rt.cum[i] - rt.cum[i - 1];
        for (let s = 0; s < len; s += 10) {
          const t = s / len, p = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t], d = rt.cum[i - 1] + s;
          if (near(p)) { if (runA == null) runA = d; last = d; } else if (runA != null && d - last > 30) end(last + 10);
        }
      }
      end(last + 10);
    }
    return { bed: Math.round(bed), cross };
  }
  // מה שהמודל אומר, לשעה/יום שבודקים
  function wxNow(j) {
    const d = j.d, off = (d.utc_offset_seconds || 0) * 1000, H = d.hourly, D = d.daily;
    const t0 = Date.parse(H.time[0] + 'Z') - off, now = Date.now();
    const idx = Math.floor((now - t0) / 3600e3);
    const di = D.time.findIndex((x) => x === new Date(now + off).toISOString().slice(0, 10));
    if (idx < 72 || di < 0) return null;
    const ms = (s) => Date.parse(s + 'Z') - off;
    const sum = (a, b) => { let v = 0; for (let i = Math.max(0, a); i < Math.min(b, H.precipitation.length); i++) v += H.precipitation[i] || 0; return v; };
    const pmax = (a, b) => { let v = 0; for (let i = Math.max(0, a); i < Math.min(b, H.precipitation_probability.length); i++) v = Math.max(v, H.precipitation_probability[i] || 0); return v; };
    const tom = now > ms(D.sunset[di]) && di + 1 < D.time.length; // אחרי השקיעה – בודקים למחר
    const day = tom ? di + 1 : di;
    // החלון של היום שבודקים: עכשיו (או מחר בבוקר) עד השקיעה
    const from = tom ? Math.floor((ms(D.sunrise[day]) - t0) / 3600e3) : idx;
    const to = Math.ceil((ms(D.sunset[day]) - t0) / 3600e3);
    return {
      tom, past3: sum(idx - 72, idx), past7: sum(0, idx), // עד עכשיו (מה שכבר ירד, לפי המודל)
      night: tom ? sum(idx, from) : 0,                      // מה שעוד יירד עד הבוקר
      rain: sum(from, to), prob: pmax(from, to),
      tmax: D.temperature_2m_max[day], tmin: D.temperature_2m_min?.[day], wind: D.wind_speed_10m_max?.[day], code: D.weather_code?.[day],
      sunrise: ms(D.sunrise[day]), sunset: ms(D.sunset[day]),
      tom2: day + 1 < D.time.length ? { rain: D.precipitation_sum[day + 1], tmax: D.temperature_2m_max[day + 1], tmin: D.temperature_2m_min?.[day + 1],
        wind: D.wind_speed_10m_max?.[day + 1], code: D.weather_code?.[day + 1] } : null,
    };
  }
  const hm = (ms) => { const t = new Date(ms); return `⁦${t.getHours()}:${String(t.getMinutes()).padStart(2, '0')}⁩`; };
  const mm = (v) => (v < 1 ? Tx('פחות מ-1') : Math.round(v)) + Tx(' מ"מ');
  const kmBed = (m) => (m >= 1000 ? +(m / 1000).toFixed(1) + Tx(' ק"מ') : Math.round(m / 10) * 10 + Tx(" מ'"));
  // כמות גשם במילים (המספר – רק בשורת הנתונים, בסוגריים)
  const rainWord = (v) => (v < 2 ? Tx('טפטוף') : v < 5 ? Tx('גשם קל') : v < 15 ? Tx('גשם') : Tx('גשם חזק'));
  // הכללים (v319, "רצף מילים בלי פעולות או המלצות ברורות… וכפילות מידע"; נבדק מול קורא בלי ידע מוקדם):
  // לכל אחד – רמה (2 לא לצאת, 1 הכנה, 0 טיפ), מה לעשות (מודגש), למה (קצר), ותגית לשורה בדוק.
  // בלי מילים של מטיילים ("אפיק" → "בתוך ערוץ הנחל"); "לא לצאת" – בלי עצות הכנה לידו (אחרת יוצאים "עם נעליים מתאימות")
  function condItems(w, bed, dur, sh) {
    const out = [], B = bed?.bed || 0, wet = w.past3 + w.night, when = w.tom ? Tx('מחר') : Tx('עד הערב');
    // כמה ירד – פעם אחת, בתוך הסיבה (v320: בלי שורה נפרדת שחוזרת על זה)
    // (v361: הכמות עצמה – בכרטיס "גשם בימים האחרונים" שבראש העמוד; כאן רק הפעולה והסיבה)
    const rw = (w.prob < 50 ? Tx('ייתכן ') : Tx('צפוי ')) + rainWord(w.rain);
    const it = (lvl, act, why, tag, ic) => out.push({ lvl, act, why, tag, ic });
    if (B >= 300 && w.prob >= 50 && (w.rain >= 20 || (w.rain >= 10 && wet >= 20))) { // גשם חזק, או על קרקע רוויה
      it(2, Tx('לא במסלול הזה'), Tx`${rw} ${when}, וחלק מהמסלול עובר בתוך ערוץ הנחל. שיטפון יכול להגיע פתאום, גם בלי גשם במקום.`, Tx('גשם וסכנת שיטפון'), 'rain');
      it(0, Tx('אפשר במקום זה:'), Tx('מסלול שלא יורד לנחל, או יום אחר'), '');
    } else if (w.rain >= 2) it(1, Tx('מעיל גשם'), `${rw} ${when}`, rainWord(w.rain), 'rain');
    if (B >= 200 && (wet >= 15 || w.past7 >= 40))
      it(1, Tx('נעליים לבוץ ומים'), Tx('חלק מהמסלול בתוך ערוץ הנחל, ואחרי הגשם יהיו בו מים ושלוליות עמוקות'), Tx('בוץ ומים בנחל'), 'water');
    // v380 ("אם ירדו 90 מ"מ בשבוע האחרון יש הרבה בוץ ושלוליות. גם אם רק 4 מ"מ ב-3 הימים האחרונים"): גם לפי השבוע – כמו בערוץ הנחל
    else if (wet >= 20 || w.past7 >= 40) it(1, Tx('נעליים לבוץ'), Tx('אחרי הגשם של הימים האחרונים יהיו בוץ ושלוליות בשבילים'), Tx('בוץ'), 'water');
    const L = Math.max(2, Math.ceil(dur / 60)), T = Math.round(w.tmax), hr = new Date().getHours();
    // צל (v320): במסלול חשוף (פחות מ-30% בצל עצים) – החום מורגש יותר, ושמים לב כבר מ-28°
    const exp = sh && sh.pct < 30, open = exp ? Tx(' רוב הדרך בשמש.') : '';
    if (w.tmax >= 36) it(2, Tx('לא ללכת בשעות החום'), Tx`צפויים עד ${T}°.${open} אם בכל זאת – להתחיל ללכת עם הזריחה (${hm(w.sunrise)}), לסיים עד 10:00, ולקחת לפחות ${L + 1} ליטר מים לאדם.`, Tx`חם מאוד, עד ${T}°`, 'sun');
    else if (w.tmax >= 30 || (exp && w.tmax >= 28)) {
      // שתי פעולות – שני פריטים (המוקדם – רק כשעוד אפשר: מחר, או לפני 10:00); אחר כך – לאט ובצל
      it(1, Tx('מים וכובע'), Tx`לפחות ${L} ליטר לאדם. צפויים עד ${T}°${open ? Tx(', ורוב הדרך בשמש') : ''}.` + (w.tom || hr < 10 ? '' : Tx(' ללכת לאט ולנוח בצל – עכשיו החלק החם של היום.')), Tx`חם, עד ${T}°`, 'sun');
      if (w.tom || hr < 10) it(0, Tx('להתחיל מוקדם בבוקר'), Tx('כדי לסיים לפני החום של הצהריים'), '', 'clock');
    }
    // חושך: מסיימים אחרי השקיעה. הזמן – מתחילת ההליכה, לא מהיציאה מהבית
    if (dur) {
      const latest = w.sunset - dur * 60e3;
      if (!w.tom && Date.now() > latest)
        it(1, Tx('פנס לכל אחד'), Tx`אם מתחילים ללכת עכשיו, תסיימו בערך ב-${hm(Date.now() + dur * 60e3)}, אחרי השקיעה (${hm(w.sunset)}). או לבחור מסלול קצר יותר.`, Tx('תסיימו אחרי השקיעה'), 'moon');
      else if (latest - Date.now() < 2 * 3600e3 && !w.tom) // מגבלת שעה – הכנה, לא "טוב בלי תנאים"
        it(1, Tx`להתחיל ללכת עד ${hm(latest)}`, Tx`כדי לסיים לפני השקיעה (${hm(w.sunset)}). לצאת מהבית לפי זמן הנסיעה.`, Tx`להתחיל ללכת עד ${hm(latest)}`, 'clock');
      else if (w.tom)
        it(0, Tx`להתחיל ללכת עד ${hm(latest)}`, Tx`כדי לסיים לפני השקיעה (${hm(w.sunset)}). לצאת מהבית לפי זמן הנסיעה.`, '', 'clock');
    }
    out.sort((x, y) => y.lvl - x.lvl);
    return out[0]?.lvl === 2 ? out.filter((x) => x.lvl !== 1) : out;
  }
  function condDur() {
    if (!active || !route) return 0;
    const bike = !!active.opts?.bike;
    return (prof ? timeOf(prof, 0, prof.total, active.segs, bike) : null) ?? estTime(route.total, active.gain || 0, bike);
  }
  const WARN_SVG = '<svg class="cw" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4L2.8 19.5h18.4z"/><path d="M12 10v4.5M12 17.2v.1"/></svg>';
  const STOP_SVG = '<svg class="cw" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M6 18L18 6"/></svg>';
  // אייקונים של מזג האוויר והמסלול (v320, "אייקונים פשוטים בקו עדין וצבע אחד פשוט, סיאן-תכלת לגשם, שמש צהובה, רוח אפורה"):
  // קו דק, וצבע אחד לכל סוג (`.ic-*` ב-style.css)
  const WX_IC = {
    sun: '<circle cx="12" cy="12" r="3.8"/><path d="M12 2.8v2.4M12 18.8v2.4M2.8 12h2.4M18.8 12h2.4M5.5 5.5l1.7 1.7M16.8 16.8l1.7 1.7M5.5 18.5l1.7-1.7M16.8 7.2l1.7-1.7"/>',
    cloud: '<path d="M7 17.5h10a3.5 3.5 0 0 0 .4-7 5 5 0 0 0-9.6-1.2A3.8 3.8 0 0 0 7 17.5z"/>',
    rain: '<path d="M7 13.5h10a3.2 3.2 0 0 0 .3-6.4 4.6 4.6 0 0 0-8.9-1.1A3.5 3.5 0 0 0 7 13.5z"/><path d="M9 16.5l-1 3M13 16.5l-1 3M17 16.5l-1 3"/>',
    wind: '<path d="M3 9h11a2.5 2.5 0 1 0-2.5-2.5M3 13h15a2.5 2.5 0 1 1-2.5 2.5M3 17h8"/>',
    water: '<path d="M3 10c2-1.5 4-1.5 6 0s4 1.5 6 0 4-1.5 6 0M3 15c2-1.5 4-1.5 6 0s4 1.5 6 0 4-1.5 6 0"/>',
    moon: '<path d="M19 14.5A7.5 7.5 0 0 1 9.5 5a7.5 7.5 0 1 0 9.5 9.5z"/>',
    clock: '<circle cx="12" cy="12" r="8"/><path d="M12 7.5V12l3 2"/>',
    tree: '<path d="M12 21v-5.5"/><path d="M12 3.5c-3.3 0-5.5 2.6-5.5 5.6 0 3.3 2.6 6.4 5.5 6.4s5.5-3.1 5.5-6.4c0-3-2.2-5.6-5.5-5.6z"/>',
    path: '<path d="M7 22c0-4 9-3.5 9-7.5S8 10.5 8 7s6-3.5 8-5" stroke-dasharray="3 1.8"/>',
    walk: '<circle cx="13" cy="4.5" r="1.6"/><path d="M10.5 21l2-6 2.5 2.5v3.5M8 12.5l1.5-4 3.5-1 2.5 3.5 2.5 1M12.5 15l-1-5.5"/>',
  };
  const wxIc = (k) => `<svg class="wi ic-${k}" viewBox="0 0 24 24" aria-hidden="true">${WX_IC[k]}</svg>`;
  // השמיים ביום: גשם / מעונן / שמש (weather_code של Open-Meteo: 3 ומעלה – מעונן)
  const skyOf = (d) => (d.rain >= 0.5 ? 'rain' : d.code >= 3 ? 'cloud' : 'sun');
  // טמפרטורה כמנעד – "14–20°", תמיד משמאל לימין (המספר הנמוך משמאל)
  const tRange = (d) => (d.tmin != null ? `⁦${Math.round(d.tmin)}–${Math.round(d.tmax)}°⁩` : Tx`עד ${Math.round(d.tmax)}°`);
  const WINDY = 30; // קמ"ש – "רוח חזקה" בשורה
  function condRender() {
    cond.line = null;
    const w = cond.wx && Date.now() - cond.wx.t < WX_MAX_AGE ? wxNow(cond.wx) : null;
    cond.w = w;
    // מה שכבר ירד – מהתחנה, כשיש (המודל של Open-Meteo מפספס גשם מקומי)
    if (w && cond.ims) { w.past3 = cond.ims.p3; w.past7 = cond.ims.p7; w.ims = cond.ims; }
    if (w) {
      const items = condItems(w, cond.bed, condDur(), prof?.shadeSt), lvl = items.reduce((m, x) => Math.max(m, x.lvl), 0), day = w.tom ? Tx('מחר') : Tx('היום');
      cond.items = items; cond.lvl = lvl;
      cond.title = [Tx`טוב לצאת ${day}`, Tx('אפשר לצאת, עם הכנה'), Tx`לא מומלץ לצאת ${day}`][lvl];
      // השורה בדוק: ההכרעה, ואחריה הסיבות – כל אחת עם האייקון שלה
      const seg = (ic, t) => `<span class="cs">${wxIc(ic)}${esc(t)}</span>`;
      const tags = items.filter((x) => x.lvl === lvl && x.tag);
      let head, segs;
      if (lvl === 2) { head = Tx`לא לצאת${w.tom ? '' : Tx(' היום')}`; segs = [seg(tags[0].ic, tags[0].tag)]; }
      else if (lvl === 1) { head = Tx('אפשר לצאת'); segs = tags.slice(0, 2).map((x) => seg(x.ic, x.tag)); if (tags.length > 2) segs.push(Tx('<span class="cs">ועוד</span>')); }
      else {
        head = Tx`טוב לצאת${w.tom ? '' : Tx(' היום')}`;
        segs = [`<span class="cs">${wxIc(skyOf(w))}${tRange(w)}${w.rain >= 0.5 ? ' ' + esc(rainWord(w.rain)) : ''}</span>`];
      }
      // אחרי השקיעה – הבדיקה למחר, ו"מחר" בתחילת השורה (שלא יקראו אותה כהיום)
      cond.line = { lvl, html: (w.tom && lvl ? Tx('מחר: ') : '') + [esc('✓ '), WARN_SVG, STOP_SVG][lvl] + esc(head) + ' · ' + segs.join(', ') };
    }
    noteDraw();
    if (sheetOpen() && pageI === PREP) refreshPrep();
  }
  async function condCheck() {
    const a = active, rt = route;
    if (!a || !rt) return;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const [x, y] of rt.pts) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    const c = [(x0 + x1) / 2, (y0 + y1) / 2];
    if (cond.key !== a) { cond.key = a; cond.wx = wxLoad(c); cond.bed = bedOf(rt); cond.c = c; cond.ims = imsNear(imsLoad(), c); }
    condRender();
    const [j, ij] = await Promise.all([wxFetch(c), imsFetch()]);
    if (active !== a) return;
    cond.wx = j; cond.ims = imsNear(ij, c); condRender();
  }
  // ---- "לפני היציאה" – עמוד בספר לכל מסלול (v320; במקום החלון של v318): ההכרעה, היום ומחר, מה להכין ולמה,
  // המסלול (צל, ערוץ הנחל, זמן), הגעה, ומקור. נגיעה בשורה בדוק – הספר בעמוד הזה; ✦ – הסיפור; ספר פתוח – מתחלף
  const PREP = -1;
  const hasPrep = () => !!(active && route && (cond.w || story?.park));
  function prepHtml() {
    const w = cond.w, P = [];
    const sym = w ? [`<svg class="wi ic-ok" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M8 12.3l2.7 2.7L16 9.5"/></svg>`, WARN_SVG, STOP_SVG][cond.lvl] : '';
    P.push(Tx`<header><div class="pp-kick">לפני היציאה</div><h3 class="pp-v w${w ? cond.lvl : 0}">${w ? sym + esc(cond.title) : esc(active.name || '')}</h3></header>`);
    if (w) {
      const rain = (v) => (v < 0.5 ? Tx('יום יבש') : rainWord(v));
      const card = (name, d, sun) => `<div class="pp-day"><div class="pp-dn">${name}</div><div class="pp-t">${wxIc(skyOf(d))}${tRange(d)}</div>`
        + `<div>${esc(rain(d.rain))}</div>${d.wind >= WINDY ? Tx`<div>${wxIc('wind')}רוח חזקה</div>` : ''}${sun ? `<div>${esc(sun)}</div>` : ''}</div>`;
      P.push('<div class="pp-days">' + card(w.tom ? Tx('מחר') : Tx('היום'), w, Tx`${w.tom ? Tx`זריחה ${hm(w.sunrise)} · ` : ''}שקיעה ${hm(w.sunset)}`)
        + (w.tom2 ? card(w.tom ? Tx('מחרתיים') : Tx('מחר'), w.tom2) : '') + pastCard(w) + '</div>');
      const items = cond.items.some((x) => x.lvl) ? cond.items : [{ lvl: 0, act: Tx('מזג אוויר נוח להליכה'), why: Tx('מספיק מים ונעליים נוחות') }, ...cond.items];
      P.push(`<section class="pp-sec"><h4>${cond.lvl === 2 ? Tx('מה לעשות') : Tx('מה להכין')}</h4><ul class="pp-items">`
        + items.map((x) => `<li class="w${x.lvl}"><b>${esc(x.act)}</b> ${x.act.endsWith(':') ? '' : '– '}${esc(x.why)}</li>`).join('') + '</ul></section>');
    }
    // המסלול: סוג הדרך, צל, ערוץ הנחל, זמן ההליכה
    const R = [], st = prof?.shadeSt, bed = cond.bed;
    const mix = mixWords(active.segs);
    if (mix) R.push(`${wxIc('path')}<span>${mix}</span>`);
    if (st) {
      // במילים, בלי אחוז ("בערך 87%" – מספר מדויק עם "בערך" סותר)
      const pw = st.pct >= 70 ? Tx('רוב הדרך בצל עצים') : st.pct >= 40 ? Tx('כחצי מהדרך בצל עצים') : st.pct >= 10 ? Tx('רוב הדרך בשמש, עם קטעי צל') : Tx('כל הדרך בשמש');
      R.push(`${wxIc('tree')}<span>${pw}</span>`);
      const ex = st.exposed;
      if (st.pct >= 10 && ex.len >= 300) R.push(Tx`${wxIc('sun')}הקטע הארוך ביותר בשמש: ${Geo.fmtDist(ex.len)}${ex.gain >= 30 ? Tx`, בעלייה של ${Math.round(ex.gain)} מ'` : ''}`);
    }
    if (bed?.bed >= 50) R.push(Tx`${wxIc('water')}${kmBed(bed.bed)} בתוך ערוץ הנחל`);
    const dur = condDur();
    if (dur) R.push(Tx`${wxIc('walk')}${durWords(dur)} הליכה`);
    if (R.length) P.push(Tx`<section class="pp-sec"><h4>המסלול</h4><ul class="pp-route">${R.map((x) => `<li>${x}</li>`).join('')}</ul></section>`);
    P.push(arriveHtml());
    const src = [];
    if (w) { const age = Math.round((Date.now() - cond.wx.t) / 60000); src.push(Tx`התחזית: Open-Meteo, עודכנה ${age < 2 ? Tx('עכשיו') : age < 60 ? Tx`לפני ${age} דק'` : Tx('ב-') + hm(cond.wx.t)}`); }
    if (st) src.push(Tx('הצל לאורך המסלול: מפת עצים של סוכנות החלל האירופית (ESA)'));
    // הגשם שנמדד – עם ההסתייגות שהשירות המטאורולוגי דורש, באותה פסקה (שלא תיקרא כהסתייגות על כל העמוד), ובאותו ביטוי
    // של התקופה כמו ב"מה להכין" (נבדק מול קורא בלי ידע מוקדם)
    if (w?.ims) src.push(Tx`הגשם בימים האחרונים: נמדד בתחנה של השירות המטאורולוגי, כ-${Math.max(1, Math.round(w.ims.d / 1000))} ק"מ מהמסלול. השירות המטאורולוגי אינו אחראי למידע ואינו צד לפרסומו.`);
    if (src.length) P.push(`<p class="pp-src">${src.map(esc).join('<br>')}</p>`); // מקור לכל שורה (v345; פעם שורה אחת עם · – עמוס)
    return `<article class="ss-ch ss-prep" data-i="${PREP}">${P.join('')}</article>`;
  }
  // סוג הדרך באחוזים (v374, "שבילים צרים ורגליים בעיקרם… אם רוב המסלול הוא דרך עפר או אספלט אז אין הרגשת 'טבע'"):
  // לפי סוג הדרך ב-OSM (h) ולא לפי מי מורשה בה – סינגל בשביל צר = בטבע, סינגל על דרך עפר = דרך עפר; בלי שביל – בטבע
  const NATURE_H = new Set(['path', 'footway', 'bridleway', 'steps', 'cycleway']);
  const mixKind = (h) => (!h || NATURE_H.has(h) ? 0 : h === 'track' ? 1 : 2);
  function roadMix(segs) {
    const L = [0, 0, 0];
    for (const s of segs || []) { let d = 0; for (let i = 1; i < s.coords.length; i++) d += Geo.haversine(s.coords[i - 1], s.coords[i]); L[mixKind(s.h)] += d; }
    const tot = L[0] + L[1] + L[2];
    if (tot < 50) return null;
    // אחוזים שלמים שמסתכמים ב-100 (השארית הגדולה מקבלת)
    const raw = L.map((x) => (100 * x) / tot), pct = raw.map(Math.floor);
    raw.map((x, i) => [x - pct[i], i]).sort((a, b) => b[0] - a[0]).slice(0, 100 - pct.reduce((a, b) => a + b, 0)).forEach(([, i]) => pct[i]++);
    return pct;
  }
  const MIX_NAMES = [Tx('בטבע'), Tx('דרך עפר רחבה'), Tx('כביש')]; // הניסוח של המשתמש
  function mixWords(segs) {
    const p = roadMix(segs);
    return p && p.map((v, i) => (v ? `${MIX_NAMES[i]} ⁦${v}%⁩` : '')).filter(Boolean).join(' · ');
  }
  // הגשם שכבר ירד – באזור התחזית, לכל רוחב השורה (v361, "המידע של כמה גשם ירד בימים האחרונים… מופיע רק כמידע צדדי
  // ב'מה להכין'. אני רוצה שהמידע יהיה באזור התחזית למעלה"); המספרים – רק כאן (ב"מה להכין" – במילים)
  function pastCard(w) {
    // שורה אחת – השבוע כולל את שלושת הימים ("מתוכם"), אחרת נקרא כשתי תקופות נפרדות
    const n = (x) => (x < 1 ? Tx('פחות מ-1') : Math.round(x));
    let body;
    if (w.past7 < 0.5) body = Tx('שבוע יבש');
    else if (w.past3 < 0.5) body = Tx`<b>${mm(w.past7)}</b> בשבוע האחרון, בשלושת הימים האחרונים – יבש`;
    else if (w.past7 - w.past3 < 0.5) body = Tx`<b>${mm(w.past3)}</b> בשלושת הימים האחרונים, ולפניהם שבוע יבש`;
    else body = Tx`<b>${mm(w.past7)}</b> בשבוע האחרון, מתוכם ${n(w.past3)} בשלושת הימים האחרונים`;
    return Tx`<div class="pp-day pp-past"><div class="pp-dn">${wxIc('rain')}גשם בימים האחרונים</div><div>${body}</div></div>`;
  }
  // משך במילים: "כשעה וחצי", "כ-3 שעות ורבע", "כ-40 דקות"
  function durWords(min) {
    if (Tx.en) {
      if (min < 50) return `about ${Math.max(5, Math.round(min / 5) * 5)} min`;
      const q = Math.round(min / 15), h = Math.floor(q / 4), r = q % 4;
      return `about ${h}${['', '¼', '½', '¾'][r]} ${h === 1 && !r ? 'hour' : 'hours'}`;
    }
    if (min < 50) return `כ-${Math.max(5, Math.round(min / 5) * 5)} דקות`;
    const q = Math.round(min / 15), h = Math.floor(q / 4), r = q % 4;
    const hw = h === 1 ? 'שעה' : h === 2 ? 'שעתיים' : `${h} שעות`;
    return (h <= 2 ? 'כ' : 'כ-') + hw + ['', ' ורבע', ' וחצי', ' ושלושה רבעים'][r];
  }
  function refreshPrep() {
    const pg = sPages.querySelector('.ss-page:not(.out) .ss-prep');
    if (pg) pg.outerHTML = prepHtml();
  }
  // נגיעה בשורה: הספר נפתח בעמוד "לפני היציאה"; פתוח בעמוד אחר – מתחלף אליו; פתוח בו – נסגר
  $('r-note').addEventListener('click', () => {
    if (!cond.line || routeNote.m) return;
    if (!sheetOpen()) return openSheet(PREP);
    if (pageI === PREP) closeSheet(); else showPage(PREP, -1);
  });
  // התחזית מתעדכנת: בחזרה לאפליקציה, וכל עוד המסלול פתוח – בדיקה כל 10 דק' (רשת – רק כשהתשובה בת שעה; בינתיים
  // מתעדכנים "לצאת עד" והמעבר למחר אחרי השקיעה)
  document.addEventListener('visibilitychange', () => { if (!document.hidden && showingRoute() && !active.nav) condCheck(); });
  setInterval(() => { if (!document.hidden && showingRoute() && !active.nav) condCheck(); }, 10 * 60e3);
  function beginNav(pos) {
    autoStop(); routeNote('');
    active.nav = true; prevAlong = null; locFrom = null; paceLog = null;
    trkStart(true);
    syncRotate();
    db.set('active', active);
    startGps();
    if (pos && !lastPos) onPosition({ coords: { longitude: pos.p[0], latitude: pos.p[1], accuracy: pos.accuracy } });
    // הסליידר – כמו שהוא בתוך המסלול (ברירת המחדל: הדגשה מלאה; שינוי נשמר – v376). פעם: תמיד הדגשה מלאה בתחילת הניווט
    navigator.vibrate?.(30);
    // מתחת לספר: המפה קופצת אליך בלי הנפשה, והמעקב מתחיל כשהספר נסגר (בזמן הקריאה – המפה עומדת)
    if (sheetOpen()) { sheetFollow = true; if (lastPos) map.jumpTo({ center: lastPos.p, zoom: Math.max(map.getZoom(), 16) }); }
    else { setFollow(true); if (lastPos) map.easeTo({ center: lastPos.p, zoom: Math.max(map.getZoom(), 16) }); }
    navCompass();
    satBackArm(); // נכנסים לניווט כשהסליידר על "לוויין" – חוזר אחרי 10 שנ'
    setDockOpen(false);
    turnBuzz.clear();
    ensureGraph().then(() => active?.nav && navTurnTick()); // הצמתים – מרשת השבילים (נבנית ברקע)
    updateStatus();
  }
  // ---------- כיול אישי: זמן התנועה בפועל (בלי עצירות) מול ההערכה, על הקטע שהלכת ----------
  let paceLog = null; // { from, along, moving(ms), t, a } – t/a: הרגע והמקום במסלול שממנו נמדד הקטע הנוכחי
  // זמן תנועה לכיול = רק זמן שבו התקדמת לאורך המסלול (v297, "אם לא מתקדמים במסלול – נמצאים בהפסקה"). פעם: לפי המהירות
  // בין שתי נקודות GPS – אבל בעמידה הנקודה "קופצת" כמה מטרים כל שנייה (0.3–3 מ'/שנ'), וההפסקה נספרה כהליכה, כך
  // שהכיול יצא איטי מהאמת. עכשיו: כל 15 מ' התקדמות במסלול שהגיעו תוך דקה – הזמן נספר; דקה בלי 15 מ' התקדמות
  // (הפסקה, סטייה לתצפית, הליכה הלוך-חזור במקום) – הזמן הזה לא נספר; מהיר מרכב (3 / 12 מ'/שנ') – לא נספר
  const PACE_STEP = 15, PACE_WIN = 60000;
  function logPace(along) {
    const now = Date.now();
    if (!paceLog) { paceLog = { from: along, along, moving: 0, t: now, a: along }; return; }
    const L = paceLog;
    L.along = Math.max(L.along, along);
    const da = L.along - L.a, dt = now - L.t;
    if (dt > PACE_WIN) { L.t = now; L.a = L.along; return; } // הפסקה (או שה-GPS שתק) – לא נספר
    if (da < PACE_STEP) return;
    if (da / (dt / 1000) <= (active.opts?.bike ? 12 : 3)) L.moving += dt;
    L.t = now; L.a = L.along;
  }
  function finishPace() {
    const L = paceLog;
    paceLog = null;
    // עד המקום שבו נמדד הזמן לאחרונה (L.a) – לא הקטע האחרון שעוד לא נספר
    if (!L || !prof || L.moving < 10 * 60000 || L.a - L.from < 800) return; // מעט מדי בשביל למדוד
    const bike = !!active?.opts?.bike, k = prof.total / (route.total || 1);
    const est = timeOf(prof, L.from * k, L.a * k, active.segs, bike, true);
    const f = Math.max(0.4, Math.min(2, est / (paceRow()[2] * (L.moving / 60000))));
    const c = calOf(bike);
    paceCal[bike ? 'bike' : 'walk'] = { f: c.n ? c.f * 0.6 + f * 0.4 : f, n: c.n + 1 };
    try { localStorage.setItem('paceCal', JSON.stringify(paceCal)); } catch { /* ignore */ }
    toast(Tx('ההערכה הותאמה לקצב שלך'), 2500);
  }
  // ---------- הדרך שהלכת בפועל, והסטיות מהמסלול (v375) ----------
  // "יציאה מהמסלול צריכה להיות משמעותית… בסיום המסלול לסמן רק את הסטיות מהמסלול ולשאול מה היו הנקודות האלו כדי לתת
  // שמות (היום עצרנו להפסקת קפה באזור גבוה ויפה לתצפית)". בניווט – כל נקודת GPS מדויקת (עד 30 מ'), כל 8 מ'; נקודה =
  // [lon, lat, מתי הגעת, עד מתי נשארת שם]. נשמר ב-IndexedDB `navtrk` (ניווט שנפתח מחדש – ממשיך), רק בטלפון.
  let trk = null, devReview = false; // devReview – בזמן השאלות המפה לא חוזרת לבד למסלול (checkFar)
  const TRK_ACC = 30, TRK_STEP = 8, DEV_OFF = 40, DEV_EDGE = 15, DEV_MIN = 150, STOP_R = 25, STOP_MIN = 4 * 60000;
  const trkId = () => active?.libId ?? active?.id;
  async function trkStart(fresh) {
    const id = trkId();
    if (!fresh) { const t = await db.get('navtrk').catch(() => null); if (t?.id === id) { trk = t; return; } }
    trk = { id, pts: [] }; db.set('navtrk', trk).catch(() => {});
  }
  function trkAdd(p, acc) {
    if (!trk || !(acc <= TRK_ACC)) return;
    const now = Date.now(), last = trk.pts[trk.pts.length - 1];
    if (last && Geo.haversine(last, p) < TRK_STEP) last[3] = now; // עדיין באותו מקום
    else trk.pts.push([+p[0].toFixed(6), +p[1].toFixed(6), now, now]);
    if (now - (trkAdd.saved || 0) > 20000) { trkAdd.saved = now; db.set('navtrk', trk).catch(() => {}); }
  }
  // המרחק (מ') מנקודה לקו המסלול – בהיטל מקומי
  function lineDist(p, line) {
    const kx = 111320 * Math.cos((p[1] * Math.PI) / 180), ky = 110540;
    let m = Infinity;
    for (let i = 1; i < line.length; i++) {
      const u = line[i - 1], v = line[i];
      const ax = (p[0] - u[0]) * kx, ay = (p[1] - u[1]) * ky, cx = (v[0] - u[0]) * kx, cy = (v[1] - u[1]) * ky;
      const t = Math.max(0, Math.min(1, (ax * cx + ay * cy) / (cx * cx + cy * cy || 1)));
      const d = Math.hypot(ax - t * cx, ay - t * cy); if (d < m) m = d;
    }
    return m;
  }
  // סטייה = רצף של 150 מ' הליכה ויותר, רחוק מהקו יותר מ-40 מ' (מורחב עד 15 מ' מהקו – שהקו יתחבר למסלול).
  // הנקודה לשם – העצירה הארוכה ביותר בסטייה (4 דק' ומעלה בתוך 25 מ'), ואם לא עצרתם – המקום הרחוק ביותר מהמסלול
  function navDevs(a = active, pts = trk?.pts) {
    if (!a || !pts || pts.length < 4) return [];
    const line = a.segs.flatMap((sg) => sg.coords), d = pts.map((p) => lineDist(p, line)), out = [];
    for (let i = 0; i < pts.length; i++) {
      if (d[i] <= DEV_OFF) continue;
      let s = i, e = i;
      while (e + 1 < pts.length && d[e + 1] > DEV_OFF) e++;
      i = e;
      while (s > 0 && d[s - 1] > DEV_EDGE) s--;
      while (e + 1 < pts.length && d[e + 1] > DEV_EDGE) e++;
      const a0 = Math.max(0, s - 1), b0 = Math.min(pts.length - 1, e + 1), seg = pts.slice(a0, b0 + 1);
      let len = 0; for (let k = 1; k < seg.length; k++) len += Geo.haversine(seg[k - 1], seg[k]);
      if (len < DEV_MIN) continue;
      // עצירות: מנקודה k – כל הנקודות שאחריה עד 25 מ' ממנה; משך = מההגעה לראשונה עד היציאה מהאחרונה
      let stop = null;
      for (let k = s; k <= e; k++) {
        let j = k; while (j + 1 <= e && Geo.haversine(pts[k], pts[j + 1]) < STOP_R) j++;
        const dur = pts[j][3] - pts[k][2];
        if (dur >= STOP_MIN && (!stop || dur > stop.dur)) stop = { dur, p: pts[k + ((j - k) >> 1)] };
      }
      let far = s; for (let k = s; k <= e; k++) if (d[k] > d[far]) far = k;
      out.push({ coords: seg.map((p) => [p[0], p[1]]), len, stopMin: stop ? Math.round(stop.dur / 60000) : 0, pin: (stop ? stop.p : pts[far]).slice(0, 2) });
    }
    return out;
  }
  $('dv-name').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); if ($('dv-name').value.trim()) $('dv-dlg').close('ok'); } });
  $('dv-name').addEventListener('input', () => { $('dv-ok').disabled = !$('dv-name').value.trim(); });
  // הנקודה הקרובה על קו המסלול (בהיטל מקומי) ומרחקה
  function lineNear(p, line) {
    const kx = 111320 * Math.cos((p[1] * Math.PI) / 180), ky = 110540;
    let m = Infinity, q = null;
    for (let i = 1; i < line.length; i++) {
      const u = line[i - 1], v = line[i];
      const ax = (p[0] - u[0]) * kx, ay = (p[1] - u[1]) * ky, cx = (v[0] - u[0]) * kx, cy = (v[1] - u[1]) * ky;
      const t = Math.max(0, Math.min(1, (ax * cx + ay * cy) / (cx * cx + cy * cy || 1)));
      const d = Math.hypot(ax - t * cx, ay - t * cy); if (d < m) { m = d; q = [u[0] + t * (v[0] - u[0]), u[1] + t * (v[1] - u[1])]; }
    }
    return { d: m, q };
  }
  // קצוות הקו של סטייה – מחוברים למסלול (עד 80 מ'): בלי מעקב רציף (מסך כבוי) הנקודה האחרונה לפני החזרה יכולה להיות רחוקה ממנו,
  // והקו "נתלה" באוויר
  function devLine(c, a) {
    if (!a?.segs || c.length < 2) return c;
    const line = a.segs.flatMap((sg) => sg.coords), s = lineNear(c[0], line), e = lineNear(c[c.length - 1], line);
    return [...(s.d > 1 && s.d < 80 ? [s.q] : []), ...c, ...(e.d > 1 && e.d < 80 ? [e.q] : [])];
  }
  function setDevs(a) {
    map.getSource('devs')?.setData(!a?.devs?.length ? empty : { type: 'FeatureCollection',
      features: a.devs.map((c, i) => ({ type: 'Feature', geometry: { type: 'LineString', coordinates: devLine(c, a) }, properties: { i } })) });
  }
  function setWpts(a) {
    map.getSource('wpts')?.setData({ type: 'FeatureCollection',
      features: (a?.waypoints || []).map((w, i) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: w.coord }, properties: w.name ? { name: w.name, i } : { i } })) });
  }
  async function saveDevs(a) {
    await libEdit((lib) => { const r = lib.find((q) => q.id === a.libId); if (r) { r.devs = a.devs; r.waypoints = a.waypoints; } });
    db.set('active', a).catch(() => {});
  }
  // איזו סטייה שייכת לנקודה (הנקודה – אחת מנקודות הקו שלה)
  function devOfWpt(a, w) {
    let best = -1, bd = 30;
    (a.devs || []).forEach((c, i) => { const d = lineNear(w.coord, c).d; if (d < bd) { bd = d; best = i; } });
    return best;
  }
  // מה מתחת לנגיעה: נקודה (עדיפה) או קו של סטייה – { wi, di }
  function ptHit(pt) {
    const a = active;
    if (!a || !map.getLayer('wpts')) return null;
    const box = (r) => [[pt.x - r, pt.y - r], [pt.x + r, pt.y + r]];
    const w = map.queryRenderedFeatures(box(20), { layers: ['wpts'] })[0];
    if (w && a.waypoints?.[w.properties.i]) return { wi: w.properties.i, di: devOfWpt(a, a.waypoints[w.properties.i]) };
    const l = map.queryRenderedFeatures(box(14), { layers: ['devs-line'] })[0];
    if (!l || !a.devs?.[l.properties.i]) return null;
    const di = l.properties.i, wi = (a.waypoints || []).findIndex((x) => devOfWpt(a, x) === di);
    return { wi, di };
  }
  let ptMenu = null, ptClosedAt = 0;
  function closePtMenu() { if (ptMenu) { clearTimeout(ptMenu.t); ptMenu.m.remove(); ptMenu = null; ptClosedAt = Date.now(); syncBack(); } }
  document.addEventListener('pointerdown', (e) => { if (ptMenu && !ptMenu.m.getElement().contains(e.target)) closePtMenu(); }, true);
  map.on('movestart', (e) => { if (e.originalEvent) closePtMenu(); });
  const ICON_PEN = '<svg viewBox="0 0 24 24"><path d="M4 20l1-4.5L15.5 5a2 2 0 0 1 3 3L8 18.5zM13.5 7l3 3"/></svg>';
  function openPtMenu({ wi, di }) {
    const a = active, w = a.waypoints?.[wi];
    const at = w ? w.coord : (() => { const c = a.devs[di]; return c[c.length >> 1]; })();
    const box = el('div', 'wp-menu'), grp = el('div', 'wp-grp');
    box.appendChild(grp);
    for (const ev of ['click', 'dblclick', 'mousedown', 'touchstart', 'pointerdown', 'wheel']) box.addEventListener(ev, (e) => e.stopPropagation(), { passive: true });
    const btn = (label, icon, cls) => {
      const b = el('button', cls || ''); b.type = 'button';
      b.appendChild(el('span', 'wl', label)); b.insertAdjacentHTML('beforeend', icon);
      grp.appendChild(b); return b;
    };
    if (w) btn(Tx('שינוי השם'), ICON_PEN).addEventListener('click', () => { closePtMenu(); renamePt(a, wi); });
    const del = btn(Tx('מחיקת המקום'), ICON_DEL, 'danger');
    del.addEventListener('click', () => {
      if (!del.classList.contains('arm')) { // שלב ראשון – "למחוק?"; 3 שנ' בלי נגיעה – חוזר
        del.classList.add('arm'); del.querySelector('.wl').textContent = Tx('למחוק?');
        clearTimeout(ptMenu.t); ptMenu.t = setTimeout(() => { del.classList.remove('arm'); del.querySelector('.wl').textContent = Tx('מחיקת המקום'); }, 3000);
        return;
      }
      closePtMenu(); deletePt(a, wi, di);
    });
    const pt = map.project(at), up = pt.y > 2 * 40 + 70;
    const m = new maplibregl.Marker({ element: box, anchor: up ? 'bottom' : 'top', offset: [0, up ? -16 : 16] }).setLngLat(at).addTo(map);
    ptMenu = { m };
    syncBack();
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (ptMenu?.m !== m) return;
      const { left: L, right: R } = box.getBoundingClientRect(), W = innerWidth;
      grp.style.translate = (L < 8 ? 8 - L : R > W - 8 ? W - 8 - R : 0) + 'px 0';
    }));
  }
  async function renamePt(a, wi) {
    const dlg = $('dv-dlg'), skip = $('dv-skip');
    $('dv-count').textContent = ''; $('dv-text').textContent = '';
    $('dv-name').value = a.waypoints[wi].name || ''; $('dv-ok').disabled = !$('dv-name').value.trim();
    skip.textContent = Tx('ביטול'); $('dv-title').textContent = Tx('שינוי השם');
    dlg.returnValue = '';
    dlg.showModal();
    const v = await new Promise((res) => dlg.addEventListener('close', () => res(dlg.returnValue), { once: true }));
    skip.textContent = Tx('דילוג'); $('dv-title').textContent = Tx('מה היה כאן?');
    const name = $('dv-name').value.trim();
    if (v !== 'ok' || !name || a !== active) return;
    a.waypoints[wi] = { ...a.waypoints[wi], name };
    setWpts(a); await saveDevs(a);
  }
  async function deletePt(a, wi, di) {
    if (a !== active) return;
    const name = a.waypoints?.[wi]?.name;
    if (wi >= 0) a.waypoints = a.waypoints.filter((_, k) => k !== wi);
    if (di >= 0) a.devs = a.devs.filter((_, k) => k !== di);
    setWpts(a); setDevs(a); await saveDevs(a);
    toast(name ? Tx`המקום "${name}" נמחק · המסלול נשאר` : Tx('המקום נמחק · המסלול נשאר'));
  }
  // בסיום ניווט: הסטיות על המפה, ולכל אחת – "מה היה כאן?" (שם, או דילוג); נשמר עם המסלול (קווים + נקודות עם שם)
  async function reviewDevs() {
    const devs = navDevs();
    trk = null; db.del('navtrk').catch(() => {});
    if (!devs.length || !active) return;
    const a = active, kept = [];
    const dlg = $('dv-dlg'), named = [];
    devReview = true;
    for (let i = 0; i < devs.length; i++) {
      const x = devs[i];
      const b = x.coords.reduce((q, p) => [Math.min(q[0], p[0]), Math.min(q[1], p[1]), Math.max(q[2], p[0]), Math.max(q[3], p[1])], [180, 90, -180, -90]);
      map.getSource('wpts').setData({ type: 'FeatureCollection', features: [...(a.waypoints || []).map((w) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: w.coord }, properties: w.name ? { name: w.name } : {} })),
        { type: 'Feature', geometry: { type: 'Point', coordinates: x.pin }, properties: {} }] });
      map.fitBounds([[b[0], b[1]], [b[2], b[3]]], { padding: { top: 90, bottom: 320, left: 50, right: 50 }, maxZoom: 16.5, duration: 700 });
      // רק הסטייה הנוכחית בולטת (האחרות – דהויות), כך שברור על מה שואלים
      map.getSource('devs')?.setData({ type: 'FeatureCollection', features: [...(a.devs || []).map((c) => ({ c, cur: 0 })), ...devs.map((d2, k) => ({ c: d2.coords, cur: k === i ? 1 : 0 }))]
        .map((f) => ({ type: 'Feature', geometry: { type: 'LineString', coordinates: f.c }, properties: { cur: f.cur } })) });
      $('dv-count').textContent = devs.length > 1 ? Tx`מקום ${i + 1} מתוך ${devs.length}` : '';
      $('dv-text').textContent = Tx`הלכתם ${Geo.fmtDist(x.len)} מחוץ למסלול` + (x.stopMin ? Tx` ועצרתם כאן ${x.stopMin} דקות` : '');
      $('dv-name').value = ''; $('dv-ok').disabled = true;
      dlg.returnValue = '';
      dlg.showModal();
      const v = await new Promise((res) => dlg.addEventListener('close', () => res(dlg.returnValue), { once: true }));
      const name = $('dv-name').value.trim();
      if (v === 'ok' && name) { named.push({ name, coord: x.pin.map((q) => +q.toFixed(6)), t: Date.now() }); kept.push(x.coords); }
    }
    devReview = false;
    // דילוג – לא נשמר כלום מהסטייה הזו; שמירה – הקו שלה והנקודה עם השם
    a.devs = [...(a.devs || []), ...kept];
    setDevs(a);
    a.waypoints = [...(a.waypoints || []), ...named];
    setWpts(a);
    await saveDevs(a);
    if (!named.length) return;
    toast(named.length > 1 ? Tx`${named.length} מקומות נשמרו במסלול "${a.name}"` : Tx`המקום נשמר במסלול "${a.name}"`);
  }
  function stopNav() {
    if (!active) return;
    finishPace();
    active.nav = false; prevAlong = null;
    syncRotate();
    db.set('active', active);
    setFollow(false);
    if (compassMode) { compassMode = false; map.rotateTo(0, { duration: 400 }); updateCompassIcon(); }
    setWalked(null);
    turnsOff();
    stopGps(); // ה-GPS פועל רק בניווט (או אחרי לחיצה על "מיקום")
    renderRouteInfo();
  }

  // מה שכבר הלכת – קו דק בצבע השביל (w ב-routeFeatures; פעם קו בצבע הרקע מעל החלק שעברת – מקור walked, ריק היום)
  let walkedAt = -1;
  function setWalked(along) {
    if (along == null) {
      if (walkedAt < 0) return;
      walkedAt = -1;
      if (active) map.getSource('route')?.setData(routeFeatures(active.segs));
      return;
    }
    if (Math.abs(along - walkedAt) < 5) return;
    walkedAt = along;
    if (active) map.getSource('route')?.setData(routeFeatures(active.segs));
  }

  // הקטעים שבין שני מרחקים לאורך רשימת קטעים (לפיצול רגל בעריכה)
  function cutSegs(segs, from, to) {
    const out = [];
    let acc = 0;
    for (const sg of segs) {
      const c = sg.coords;
      let piece = null;
      for (let j = 1; j < c.length; j++) {
        const d = Geo.haversine(c[j - 1], c[j]), a0 = acc, a1 = acc + d;
        acc = a1;
        if (a1 <= from || a0 >= to) continue;
        const at = (x) => { const t = d ? (x - a0) / d : 0; return [c[j - 1][0] + (c[j][0] - c[j - 1][0]) * t, c[j - 1][1] + (c[j][1] - c[j - 1][1]) * t]; };
        if (!piece) piece = [a0 >= from ? c[j - 1] : at(from)];
        piece.push(a1 <= to ? c[j] : at(to));
      }
      if (piece?.length > 1) out.push({ ...sg, coords: piece });
    }
    return out;
  }
  // הנקודה הקרובה ביותר על רשימת קטעים: מרחק, הנקודה עצמה, והמרחק לאורך הקטעים עד אליה
  function nearestOnSegs(segs, p, minAlong = -1) {
    let best = { d: Infinity, pt: null, along: 0 }, acc = 0;
    const kx = Math.cos((p[1] * Math.PI) / 180);
    for (const sg of segs) {
      const c = sg.coords;
      for (let j = 1; j < c.length; j++) {
        const A = c[j - 1], B = c[j], dx = (B[0] - A[0]) * kx, dy = B[1] - A[1];
        const L2 = dx * dx + dy * dy;
        let t = L2 ? (((p[0] - A[0]) * kx) * dx + (p[1] - A[1]) * dy) / L2 : 0;
        t = Math.max(0, Math.min(1, t));
        const q = [A[0] + (B[0] - A[0]) * t, A[1] + (B[1] - A[1]) * t], d = Geo.haversine(p, q), seg = Geo.haversine(A, B);
        if (d < best.d && acc + seg * t >= minAlong) best = { d, pt: q, along: acc + seg * t };
        acc += seg;
      }
    }
    return best;
  }
  // לחיצה ארוכה (בלי לזוז) על המפה, כשמסלול מוצג
  {
    let lpTimer = 0, lpStart = null;
    const cancel = () => { clearTimeout(lpTimer); lpStart = null; };
    const mapBox = map.getContainer();
    mapBox.addEventListener('touchstart', (e) => {
      cancel();
      if (e.touches.length !== 1 || plan) return;
      lpStart = [e.touches[0].clientX, e.touches[0].clientY];
      lpTimer = setTimeout(() => {
        const r = mapBox.getBoundingClientRect(), ll = map.unproject([lpStart[0] - r.left, lpStart[1] - r.top]);
        lpStart = null;
        if (showingRoute()) return; // במסלול – בלי לחיצה ארוכה (העריכה – בכפתור "עריכה")
        longPress(ll);
      }, 550);
    }, { passive: true });
    mapBox.addEventListener('touchmove', (e) => {
      if (lpStart && (e.touches.length > 1 || Math.hypot(e.touches[0].clientX - lpStart[0], e.touches[0].clientY - lpStart[1]) > 10)) cancel();
    }, { passive: true });
    for (const t of ['touchend', 'touchcancel']) mapBox.addEventListener(t, cancel, { passive: true });
    map.on('contextmenu', (e) => { if (!matchMedia('(pointer: coarse)').matches && !showingRoute()) longPress(e.lngLat); });
    // בשיטוט: לחיצה ארוכה על מפה שמורה – בחירה לניהול (עדכון, מחיקה)
    function longPress(ll) {
      const a = savedAt(ll.lng, ll.lat);
      if (!a || areaSel.has(a.b.join())) return;
      longPressAt = Date.now();
      navigator.vibrate?.(25);
      selectSaved(a);
    }
  }

  // ---------- תכנון מסלול ----------
  // תכנון ועריכה – אותו מצב. המסלול = נקודות (wps) ורגליים ביניהן: רגל מחושבת (null – הדרך הקצרה לאורך השבילים)
  // או קבועה (fixed[i] – קטעים שמורים: ממסלול קיים, או חלק של רגל שפוצלה). auto[i] – נקודה פנימית בלי סמן
  // (עוגן של מסלול ישן, נקודת יציאה של "הלוך וחזור", סגירת מעגל). hist – מצבים קודמים ל"חזור".
  // סוג הנקודה (המשך / בדרך / הלוך וחזור) נקבע מהמבנה, ומשתנה בנגיעה בה (openWpMenu)
  let plan = null;       // { wps, fixed, auto, opts:{snap,bike}, name, folder, libId, orig, hist, markers }
  const legCache = new Map();
  // ---------- רשת השבילים: נבנית ברקע (Worker), גרף אחד להליכה ולאופניים ----------
  // הדף לא נתקע בזמן הבנייה; עד שהיא מוכנה – נגיעות במפה מחכות (pendTaps), והרגליים מוצגות כקו ישר
  let graph = null, graphVer = -1, graphJob = null, graphWorker = null;
  const pendTaps = [];
  let planPend = null; // נקודה שנגעו בה בתכנון במשבצת שעוד לא הורדה – תסומן כשתרד
  function buildGraphAsync(ver) {
    if (!graphWorker && typeof Worker !== 'undefined') {
      try { graphWorker = new Worker('router-worker.js'); } catch { graphWorker = false; }
    }
    if (!graphWorker) return Promise.resolve(mapFC ? Router.buildGraph(mapFC) : null);
    return new Promise((res) => {
      const done = (e) => {
        if (e.data?.ver !== ver) return;
        graphWorker.removeEventListener('message', done);
        // נכשל ב-Worker – בונים כאן (תוקע, אבל עובד)
        res(e.data.g || (mapFC ? Router.buildGraph(mapFC) : null));
      };
      graphWorker.addEventListener('message', done);
      graphWorker.postMessage({ ver });
    });
  }
  function ensureGraph() {
    if (!mapFC) return Promise.resolve(null);
    if (graph && graphVer === mapVer) return Promise.resolve(graph);
    if (graphJob?.ver === mapVer) return graphJob.p;
    const ver = mapVer;
    const p = buildGraphAsync(ver).then((g) => {
      if (ver !== mapVer) return ensureGraph(); // הנתונים השתנו בינתיים
      graph = g; graphVer = ver; graphJob = null; legCache.clear();
      onGraphReady();
      return g;
    });
    graphJob = { ver, p };
    return p;
  }
  // מוכנה עכשיו? (אחרת – מתחילים לבנות ברקע ומחזירים null)
  function getGraph() {
    if (graph && graphVer === mapVer) return graph;
    ensureGraph();
    return null;
  }
  function graphStale() {
    if (graphVer !== mapVer) { graph = null; legCache.clear(); }
    // בונים מראש כשהדף פנוי – כך שכניסה לתכנון מוכנה מיד
    clearTimeout(graphStale.t);
    graphStale.t = setTimeout(() => (window.requestIdleCallback || setTimeout)(() => ensureGraph()), 3000);
  }
  function onGraphReady() {
    if (active?.nav) navTurnTick();
    if (!plan) return;
    while (pendTaps.length) addPoint(snapWp(pendTaps.shift()));
    renderPlan();
  }

  function computeLeg(a, b, opts) {
    const k = a.join() + '|' + b.join() + '|' + opts.snap + opts.bike;
    if (legCache.has(k)) return legCache.get(k);
    let leg = null;
    if (opts.snap) {
      const g = getGraph();
      if (!g) return { segs: [{ coords: [a, b], c: null, h: 'free' }], free: true }; // עוד לא מוכנה – זמני, לא נשמר
      const s = Router.snap(g, a, 150, opts.bike), t = Router.snap(g, b, 150, opts.bike);
      const r = s && t ? Router.route(g, s, t, opts.bike) : null;
      if (r) {
        leg = { segs: r.segs };
        // קטעי "השלמה" ישרים מהנקודה שסומנה אל השביל (אם רחוקה ממנו)
        if (s.d > 3) leg.segs.unshift({ coords: [a, s.p], c: null, h: 'free' });
        if (t.d > 3) leg.segs.push({ coords: [t.p, b], c: null, h: 'free' });
      }
    }
    if (!leg) leg = { segs: [{ coords: [a, b], c: null, h: 'free' }], free: opts.snap };
    legCache.set(k, leg);
    return leg;
  }

  const legSegs = (i, P = plan) => P.fixed[i] || computeLeg(P.wps[i], P.wps[i + 1], P.opts).segs;
  function planSegs() {
    const segs = [];
    let free = false;
    plan.lc = [];
    for (let i = 1; i < plan.wps.length; i++) {
      const fx = plan.fixed[i - 1], leg = fx ? { segs: fx } : computeLeg(plan.wps[i - 1], plan.wps[i], plan.opts);
      free ||= leg.free;
      segs.push(...leg.segs.map((sg) => ({ ...sg, coords: sg.coords })));
      plan.lc.push(leg.segs.length); // כמה קטעים בכל רגל – נשמר, כדי לערוך שוב בלי לחשב מחדש מה שלא השתנה
    }
    Router.pickColors(segs); // קטע משותף לכמה שבילים – בצבע השביל שהולכים בו
    // צבע לקטעי שביל לא מסומן / דרך
    for (const sg of segs) if (!sg.c && sg.h !== 'free') sg.c = ['path', 'footway', 'track', 'steps', 'bridleway', 'cycleway'].includes(sg.h) ? '#7a6a58' : '#9e9e9e';
    return { segs, free };
  }

  let profTimer = 0;
  function renderPlan() {
    closeWpMenu();
    const { segs, free } = planSegs();
    // מעגלים רק מה שעוד לא עוגל (רגליים קבועות ממסלול שמור כבר מעוגלות – sm)
    const display = segs.map((sg) => (sg.h === 'free' || sg.sm || !smoother ? sg : { ...sg, coords: smoother(sg.coords), sm: 1 }));
    map.getSource('route').setData(plan.wps.length > 1 ? routeFeatures(display) : empty);
    plan.segs = display;
    // סמנים
    plan.markers.forEach((m) => m.remove());
    const closed = isClosed(), vis = plan.wps.map((_, i) => i).filter((i) => !plan.auto[i]);
    plan.markers = vis.map((i, n) => {
      const p = plan.wps[i];
      const el = document.createElement('div');
      el.className = 'wp' + (i === 0 ? ' first' + (closed ? ' loop' : '') : n === vis.length - 1 && vis.length > 1 ? ' last' : '');
      el.textContent = n + 1;
      const m = new maplibregl.Marker({ element: el, draggable: true }).setLngLat(p).addTo(map);
      m.on('dragend', () => {
        const ll = m.getLngLat();
        pushHist();
        plan.wps[i] = snapWp([+ll.lng.toFixed(6), +ll.lat.toFixed(6)]);
        if (i > 0) plan.fixed[i - 1] = null;
        if (i < plan.fixed.length) plan.fixed[i] = null;
        if (i === 0 && closed) { const L = plan.wps.length - 1; plan.wps[L] = [...plan.wps[0]]; plan.fixed[L - 1] = null; } // מעגל – גם הסוף זז
        plan.lastDrag = Date.now(); renderPlan();
      });
      // נגיעה בנקודה – האפשרויות שלה (סוג, מעגל, היפוך, מחיקה); גרירה – הזזה
      el.addEventListener('click', (ev) => {
        ev.stopPropagation();
        if (Date.now() - (plan.lastDrag || 0) < 400) return;
        openWpMenu(i);
      });
      return m;
    });
    const len = segs.reduce((s2, sg) => s2 + sg.coords.reduce((acc, p, j) => (j ? acc + Geo.haversine(sg.coords[j - 1], p) : 0), 0), 0);
    $('pl-len').textContent = plan.wps.length > 1 ? Geo.fmtDist(len) : '–';
    $('pl-hint').textContent = plan.wps.length === 0 ? Tx('הקישו על המפה כדי לסמן נקודת התחלה')
      : plan.wps.length === 1 ? Tx('הקישו על נקודה נוספת – המסלול יימשך לאורך השבילים')
      : free && plan.opts.snap ? Tx('חלק מהקטעים לא נמצאו על שבילים – מוצגים כקו מקווקו')
      : ''; // בלי משפט הסבר מעל הנתונים (פעם: "נגיעה בנקודה – סוג, מעגל או מחיקה · גרירה – הזזה")
    $('pl-hint').hidden = !$('pl-hint').textContent;
    $('pl-done').disabled = plan.wps.length < 2;
    clearTimeout(profTimer);
    plan.prof = null; plan.scrubAt = null; setScrubMap(null);
    $('pl-up').textContent = $('pl-down').textContent = $('pl-time').textContent = '–';
    if (plan.wps.length > 1) {
      profTimer = setTimeout(async () => {
        const mine = plan;
        const r = Geo.buildRoute(segsToLines(segs));
        const p = await Elev.profile(r.pts, 15, r.breaks);
        if (plan !== mine) return;
        plan.prof = p; plan.route = r; plan.rawSegs = segs;
        $('pl-up').textContent = p ? Math.round(p.gain) + Tx(" מ'") : '?';
        $('pl-down').textContent = p ? Math.round(p.loss) + Tx(" מ'") : '?';
        planTime();
        drawProfile($('pl-profile'), p);
      }, 350);
    } else drawProfile($('pl-profile'), null);
  }

  // הנתונים בתכנון בזמן גרירה על הגרף; null – חוזרים למה שהיה
  function planStats(cells) {
    const box = $('pl-len').closest('.stats'), divs = [...box.children];
    if (cells) {
      if (!box.saved) box.saved = divs.map((d) => [d.querySelector('.lbl').innerHTML, d.querySelector('.v').innerHTML]);
      cells.forEach(([l, v], i) => { setLabel(divs[i].querySelector('.lbl'), l); setLabel(divs[i].querySelector('.v'), v); });
    } else if (box.saved) {
      box.saved.forEach(([l, v], i) => { divs[i].querySelector('.lbl').innerHTML = l; divs[i].querySelector('.v').innerHTML = v; });
      box.saved = null;
    }
    box.classList.toggle('hot', !!cells);
    // גלולת הקצב – רק מוסתרת כשאין זמן (שומרת את המקום – הדוק לא קופץ)
    $('pl-pace').style.visibility = cells && !/זמן|Time/.test(cells[3][0]) ? 'hidden' : '';
  }
  function planTime() {
    $('pl-pace').textContent = paceLabel(plan.opts.bike);
    if (plan.prof) $('pl-time').textContent = fmtTime(timeOf(plan.prof, 0, plan.prof.total, plan.rawSegs, plan.opts.bike));
    else if (plan.prof === null && plan.wps.length > 1 && $('pl-time').textContent === '…') $('pl-time').textContent = '?';
  }
  $('pl-pace').addEventListener('click', cyclePace);
  $('ri-pace').addEventListener('click', cyclePace);
  attachScrub($('pl-profile'), () => plan?.prof, (a, b) => {
    const range = b != null, from = range ? a : 0, to = range ? b : a;
    plan.scrubAt = to;
    setScrubMap(plan.segs, plan.route, plan.prof, from, to, range);
    const L = legInfo(plan.prof, from, to, plan.opts.bike, plan.rawSegs);
    // כמו בתצוגת מסלול: ארבעת הנתונים עצמם מתחלפים (בצבע "חם") עד שעוזבים
    planStats(range
      ? [[Tx('טווח'), Geo.fmtDist(L.len)], [Tx('↗ עלייה'), mtr(L.gain)], [Tx('↘ ירידה'), mtr(L.loss)], [Tx('הפרש גובה'), signed(eleAt(plan.prof, to) - eleAt(plan.prof, from))]]
      : [[Tx('עד כאן'), Geo.fmtDist(L.len)], [Tx('↗ עלייה'), mtr(L.gain)], [Tx('↘ ירידה'), mtr(L.loss)], [Tx('⏱ זמן'), fmtTime(L.time)]]);
    drawProfile($('pl-profile'), plan.prof, { touch: to, from: range ? from : null });
  }, () => {
    // בעזיבה – חוזרים להנחיה ולגרף הרגיל
    if (!plan) return;
    plan.scrubAt = null; setScrubMap(null);
    planStats(null);
    drawProfile($('pl-profile'), plan.prof);
  });

  function startPlan(from) {
    // גם בלי אף מפה שמורה (v401): נגיעה במשבצת – הורדה מתוך התכנון (planMissing)
    closeSearch();
    setFollow(false);
    const wps = from?.wps ? from.wps.map((p) => [...p]) : [];
    plan = { wps, fixed: from?.fixed || wps.slice(1).map(() => null), auto: from?.auto || wps.map(() => false),
      opts: { snap: true, bike: false, ...(from?.opts || {}) }, name: from?.name || '', folder: from?.folder, libId: from?.libId,
      orig: from?.orig || null, hist: [], markers: [] };
    $('pl-name').value = plan.name;
    planToggles();
    $('pl-pace').textContent = paceLabel(plan.opts.bike);
    clearScrub();
    document.body.classList.add('planning');
    // עד אז – התוכן כבר בגודל הסופי (הנחיה ונתונים ריקים), כדי שהגובה לא ישתנה אחר כך
    $('pl-hint').textContent = plan.wps.length > 1 ? '' : Tx('הקישו על המפה כדי לסמן נקודת התחלה');
    $('pl-hint').hidden = !$('pl-hint').textContent;
    for (const id of ['pl-len', 'pl-up', 'pl-down', 'pl-time']) $(id).textContent = '–';
    drawProfile($('pl-profile'), null);
    renderDock();
    if (!plan.wps.length) map.getSource('route').setData(empty);
    // בניית הרשת תוקעת את הדף – אחרי שהדוק סיים לגדול (אחרת הוא "קופץ")
    // מסלול קיים (כל הרגליים שמורות) – מוצג מיד; רשת השבילים (תוקעת את הדף) – רק אחרי שהדוק סיים לגדול
    const ready = plan.fixed.every(Boolean);
    if (ready || !plan.opts.snap || !plan.wps.length) { renderPlan(); if (ready && from?.fit) fitRoute(); }
    if (plan.opts.snap && !ready) {
      const mine = plan;
      if (!getGraph()) toast(Tx('מכין את רשת השבילים…'), 1500);
      ensureGraph().then(() => { if (plan === mine) { renderPlan(); if (from?.fit) fitRoute(); } });
    }
    applyLayers();
  }

  // מסלול קיים → נקודות ורגליים לעריכה. מה שלא נוגעים בו נשאר בדיוק כמו שהיה (רגליים קבועות)
  function editFrom(r) {
    const base = { name: r.name, folder: r.folder, libId: r.libId, opts: r.opts, orig: r, fit: true };
    const segs = (r.segs || []).map((sg) => ({ ...sg, sm: 1 })); // השמורים כבר מעוגלים
    const n = r.lc?.reduce((x, y) => x + y, 0);
    if (r.wps?.length > 1 && r.lc && n === segs.length) { // נשמר בגרסה הזו – הרגליים כמו שהיו
      let o = 0;
      const fixed = r.lc.map((c) => { const s = segs.slice(o, o + c); o += c; return s.length ? s : null; });
      return { ...base, wps: r.wps, fixed, auto: r.auto || r.wps.map(() => false) };
    }
    if (r.kind === 'plan' && r.wps?.length > 1 && !r.adds?.length) {
      // מתוכנן לפני שנשמרו הרגליים: מפצלים את הקו השמור בנקודות (לפי הסדר) – מוצג מיד, בלי לחשב מחדש
      const al = [0];
      for (let i = 1; i < r.wps.length; i++) al.push(i === r.wps.length - 1 ? Infinity : nearestOnSegs(segs, r.wps[i], al[i - 1]).along);
      const fixed = r.wps.slice(1).map((_, i) => { const f = cutSegs(segs, al[i], al[i + 1]); return f.length ? f : null; });
      if (fixed.every(Boolean)) return { ...base, wps: r.wps, fixed };
      return { ...base, wps: r.wps }; // לא הסתדר – מחשבים שוב את הדרך
    }
    // מסלול בלי נקודות (קובץ / ישן): התחלה וסוף, ועוגנים בלי סמן כל ~700 מ' – כך שינוי משנה רק את הקטע שליד
    const lines = segsToLines(segs), total = lines.reduce((s2, l) => s2 + l.reduce((x, p, j) => (j ? x + Geo.haversine(l[j - 1], p) : 0), 0), 0);
    const parts = Math.max(1, Math.min(30, Math.round(total / 700)));
    const at = (d) => { const c = cutSegs(segs, 0, Math.max(0.01, d)); const last = c[c.length - 1]; return last ? last.coords[last.coords.length - 1] : segs[0].coords[0]; };
    const wps = [segs[0].coords[0]], fixed = [], auto = [false];
    for (let i = 1; i <= parts; i++) {
      wps.push(i === parts ? lines[lines.length - 1][lines[lines.length - 1].length - 1] : at((total * i) / parts));
      const f = cutSegs(segs, (total * (i - 1)) / parts, i === parts ? Infinity : (total * i) / parts);
      fixed.push(f.length ? f : null);
      auto.push(i < parts);
    }
    return { ...base, wps: wps.map((p) => [...p]), fixed, auto };
  }
  $('r-edit').addEventListener('click', () => { if (active && !active.nav) startPlan(editFrom(active)); });
  // ניווט ברכב: באנדרואיד – geo: (בחירת אפליקציה), אחרת – גוגל מפות בלשונית חדשה
  // ---------- מצלמה לסיפור הדרך (cam.js, v362) ----------
  // מעמוד של נקודה – לנקודה הזו; מהדוק – לנקודה הקרובה למקום שבו מצלמים (עד 400 מ'), אחרת למסלול
  function openCam(i = null) {
    if (!window.Cam || !active) return;
    const pts = story ? story.pts.map((p) => ({ n: p.n, name: p.name, coord: p.coord })) : [];
    const rid = active.libId ?? active.id;
    Cam.open({ id: rid, name: active.name || Tx('מסלול'), slug: storyFileOf.get(rid) || 'route-' + rid,
      pt: i != null && i >= 0 ? pts[i] : null, pts,
      locate: (ll) => { const r = route && Geo.locate(route, ll, prevAlong); return r ? Math.round(r.along) : null; } });
  }
  window.Cam?.setOnState(() => setTimeout(syncBack));
  $('r-cam').addEventListener('click', () => openCam());
  addEventListener('camchange', () => { renderRouteInfo(); if (sheetOpen() && pageI != null && pageI >= 0) showPage(pageI); });
  $('r-drive').addEventListener('click', () => {
    const pk = driveTarget(); if (!pk) return;
    const url = driveUrl(pk);
    if (isAndroid()) location.href = url; else window.open(url, '_blank', 'noopener');
  });
  function endPlan() {
    pendTaps.length = 0;
    planPend = null; dlSel.clear(); dlLast = null; mapsChanged();
    plan?.markers.forEach((m) => m.remove());
    setScrubMap(null);
    plan = null;
    document.body.classList.remove('planning');
    renderDock();
    if (active) map.getSource('route').setData(routeFeatures(active.segs));
    else map.getSource('route').setData(empty);
    applyLayers();
  }

  // ---------- עריכה: פעולות על הנקודות (כל פעולה נשמרת ב-hist – "חזור" מבטל אותה) ----------
  const snap = () => ({ wps: plan.wps.map((p) => [...p]), fixed: plan.fixed.slice(), auto: plan.auto.slice() });
  const restore = (s) => { plan.wps = s.wps.map((p) => [...p]); plan.fixed = s.fixed.slice(); plan.auto = s.auto.slice(); };
  function pushHist() { plan.hist.push(snap()); }
  const samePt = (p, q) => Math.abs(p[0] - q[0]) < 1e-7 && Math.abs(p[1] - q[1]) < 1e-7;
  // פעולות על "מבנה" (wps/fixed/auto) – בלי לגעת ב-plan, כך שאפשר לחשב כל אפשרות לפני שבוחרים (והמחיר שלה)
  const cloneS = (S) => ({ wps: S.wps.map((p) => [...p]), fixed: S.fixed.slice(), auto: S.auto.slice() });
  const closedS = (S) => S.wps.length > 2 && S.auto[S.wps.length - 1] && samePt(S.wps[0], S.wps[S.wps.length - 1]);
  const isClosed = () => !!plan && closedS(plan);
  const legOf = (S, k) => S.fixed[k] || computeLeg(S.wps[k], S.wps[k + 1], plan.opts).segs;
  const segsLen = (segs) => segs.reduce((t, sg) => t + sg.coords.reduce((acc, p, j) => (j ? acc + Geo.haversine(sg.coords[j - 1], p) : 0), 0), 0);
  const lenS = (S) => S.fixed.reduce((t, _, k) => t + segsLen(legOf(S, k)), 0);
  // "הלוך וחזור": הנקודה בין שני עוגנים זהים בלי סמן (D, T, D)
  const isSpur = (S, i) => i > 1 && i < S.wps.length - 1 && S.auto[i - 1] && S.auto[i + 1] && samePt(S.wps[i - 1], S.wps[i + 1]);
  const typeOf = (S, i) => (isSpur(S, i) ? 'spur' : i === S.wps.length - 1 ? 'end' : 'via');
  function withoutWp(S0, i) {
    const S = cloneS(S0), L = S.wps.length - 1;
    if (isSpur(S, i)) { // עם העוגנים שלה; הרגל שהתפצלה ליציאה – מתאחדת בחזרה
      const a = S.fixed[i - 2], b = S.fixed[i + 1];
      S.wps.splice(i - 1, 3); S.auto.splice(i - 1, 3); S.fixed.splice(i - 2, 4, a && b ? [...a, ...b] : null);
    } else if (L === 0) { S.wps = []; S.fixed = []; S.auto = []; }
    else if (i === 0) { S.wps.shift(); S.auto.shift(); S.fixed.shift(); }
    else if (i === L) { S.wps.pop(); S.auto.pop(); S.fixed.pop(); }
    else { S.wps.splice(i, 1); S.auto.splice(i, 1); S.fixed.splice(i - 1, 2, null); }
    // נשארו רק נקודות בלי סמן, או התחלה וה"סוף" של המעגל באותו מקום – אין מה לערוך מהן
    if (S.wps.length === 2 && S.auto[1] && samePt(S.wps[0], S.wps[1])) { S.wps.pop(); S.auto.pop(); S.fixed.pop(); }
    if (S.wps.length && S.auto.every(Boolean)) { S.wps = []; S.fixed = []; S.auto = []; }
    return S;
  }
  function nearestLeg(S, T) {
    let near = { d: Infinity };
    for (let k = 0; k < S.fixed.length; k++) { const n = nearestOnSegs(legOf(S, k), T); if (n.d < near.d) near = { ...n, k }; }
    return near;
  }
  // המשך (מהסוף) / בדרך (נכנסת לרגל הקרובה) / הלוך וחזור (מהנקודה הקרובה במסלול ובחזרה; הרגל מתפצלת במקום, בלי שינוי)
  function withPoint(S0, T, mode, near) {
    const S = cloneS(S0);
    if (S.wps.length < 2 || mode === 'end') { if (S.wps.length) S.fixed.push(null); S.wps.push([...T]); S.auto.push(false); return S; }
    const k = near.k;
    if (mode === 'via') { S.wps.splice(k + 1, 0, [...T]); S.fixed.splice(k, 1, null, null); S.auto.splice(k + 1, 0, false); }
    else {
      const leg = legOf(S, k), A = cutSegs(leg, 0, near.along), B = cutSegs(leg, near.along, Infinity), D = near.pt;
      S.wps.splice(k + 1, 0, [...D], [...T], [...D]);
      S.fixed.splice(k, 1, A.length ? A : null, null, null, B.length ? B : null);
      S.auto.splice(k + 1, 0, true, false, true);
    }
    return S;
  }
  function loopS(S0) {
    const S = cloneS(S0);
    if (closedS(S)) { S.wps.pop(); S.fixed.pop(); S.auto.pop(); }
    else { S.wps.push([...S.wps[0]]); S.fixed.push(null); S.auto.push(true); }
    return S;
  }
  // היפוך כיוון: אותה דרך מהסוף להתחלה (הרגליים הקבועות – הפוכות, בלי לחשב מחדש)
  function reversedS(S0) {
    const c = closedS(S0);
    const S = { wps: S0.wps.map((p) => [...p]).reverse(), auto: S0.auto.slice().reverse(),
      fixed: S0.fixed.slice().reverse().map((f) => f && f.slice().reverse().map((sg) => ({ ...sg, coords: sg.coords.slice().reverse() }))) };
    if (c) { S.auto[0] = false; S.auto[S.wps.length - 1] = true; }
    return S;
  }
  function setS(S) { pushHist(); Object.assign(plan, cloneS(S)); renderPlan(); }
  function undoPlan() { if (!plan?.hist.length) return; closeWpMenu(); restore(plan.hist.pop()); renderPlan(); }
  // נקודה חדשה: מיד עם החיבור הסביר – המשך מהסוף, אלא אם היא ליד אמצע המסלול (או שהוא מעגל) – אז בדרך.
  // לא מתאים? נגיעה בנקודה ובוחרים סוג אחר
  function addPoint(T) {
    const S = snap();
    if (S.wps.length < 2) return setS(withPoint(S, T, 'end'));
    const near = nearestLeg(S, T), dEnd = Geo.haversine(T, S.wps[S.wps.length - 1]);
    setS(withPoint(S, T, !closedS(S) && dEnd <= 2 * near.d + 40 ? 'end' : 'via', near));
  }

  // ---------- נגיעה בנקודה: אפשרויות עליה, וליד כל אחת – כמה היא מוסיפה/חוסכת ----------
  let wpMenu = null; // { m: Marker, i }
  let wpClosedAt = 0;
  function closeWpMenu() { if (wpMenu) { wpMenu.m.remove(); wpMenu = null; wpClosedAt = Date.now(); syncBack(); } }
  // נגיעה בכל מקום אחר (מפה, דוק, כלים) – רק סוגרת; נגיעה בנקודה אחרת – פותחת את שלה
  document.addEventListener('pointerdown', (e) => {
    if (wpMenu && !wpMenu.m.getElement().contains(e.target) && !e.target.closest?.('.wp')) closeWpMenu();
  }, true);
  // "+1.2 ק"מ" – הסימן צמוד למספר (בתוך בידוד LTR), היחידה אחריו כרגיל
  const fmtDelta = (d) => {
    if (Math.abs(d) < 10) return Tx('ללא שינוי');
    const [, num, unit] = Geo.fmtDist(Math.abs(d)).match(/^(\S+)\s(.*)$/);
    return '\u2066' + (d > 0 ? '+' : '−') + num + '\u2069 ' + unit;
  };
  const ICON_REV = '<svg viewBox="0 0 24 24"><path d="M7 4v14M4 15l3 3 3-3M17 20V6M14 9l3-3 3 3"/></svg>';
  const ICON_DEL = '<svg viewBox="0 0 24 24"><path d="M5 7h14M10 7V4.5h4V7M7 7l1 13h8l1-13M10.5 11v5.5M13.5 11v5.5"/></svg>';
  function openWpMenu(i) {
    const same = wpMenu?.i === i;
    closeWpMenu();
    if (same) return; // נגיעה שוב באותה נקודה – סוגרת
    const S = snap(), nVis = S.auto.filter((x) => !x).length, items = [];
    if (i === 0) {
      if (nVis > 1) items.push({ label: Tx('מעגל'), on: closedS(S), make: () => loopS(S) });
      if (S.wps.length > 1) items.push({ html: ICON_REV, label: Tx('היפוך'), make: () => reversedS(S), plain: true });
    } else {
      const base = withoutWp(S, i), T = S.wps[i], cur = typeOf(S, i);
      if (base.wps.length > 1) {
        const near = nearestLeg(base, T);
        const avail = { end: !closedS(base), via: true, spur: cur === 'spur' || near.d > 20 };
        for (const [m, label] of [['end', Tx('המשך')], ['via', Tx('בדרך')], ['spur', Tx('הלוך וחזור')]]) {
          if (avail[m]) items.push({ label, on: m === cur, make: m === cur ? null : () => withPoint(base, T, m, near) });
        }
      }
    }
    items.push({ html: ICON_DEL, label: Tx('מחיקה'), danger: true, plain: true, make: () => withoutWp(S, i) });
    const box = el('div', 'wp-menu'), grp = el('div', 'wp-grp');
    box.appendChild(grp);
    for (const ev of ['click', 'dblclick', 'mousedown', 'touchstart', 'pointerdown', 'wheel']) box.addEventListener(ev, (e) => e.stopPropagation(), { passive: true });
    for (const it of items) {
      const b = el('button', (it.on ? 'on' : '') + (it.danger ? ' danger' : ''));
      b.type = 'button';
      b.appendChild(el('span', 'wl', it.label));
      if (it.html) b.insertAdjacentHTML('beforeend', it.html); // האייקון בצד של המחיר – השמות מיושרים בקו אחד
      if (!it.plain) b.appendChild(el('span', 'wd', it.on || !it.make ? ' ' : '…'));
      b.addEventListener('click', () => { if (it.make) setS(it.make()); else closeWpMenu(); });
      it.btn = b;
      grp.appendChild(b);
    }
    const pt = map.project(S.wps[i]), up = pt.y > items.length * 40 + 70; // מעל הנקודה; אין מקום – מתחתיה
    const m = new maplibregl.Marker({ element: box, anchor: up ? 'bottom' : 'top', offset: [0, up ? -20 : 20] }).setLngLat(S.wps[i]).addTo(map);
    wpMenu = { m, i };
    syncBack();
    // לא יוצא מהמסך לצדדים
    const clamp = () => {
      if (wpMenu?.m !== m) return;
      const { left: L, right: R } = box.getBoundingClientRect(), W = innerWidth; // המעטפת – בלי הנפשת ההגדלה שעל הקבוצה
      grp.style.translate = (L < 8 ? 8 - L : R > W - 8 ? W - 8 - R : 0) + 'px 0';
    };
    requestAnimationFrame(() => requestAnimationFrame(clamp)); // אחרי שהסמן קיבל את מקומו
    // המחיר של כל אפשרות – חישוב הדרך לוקח רגע, אז אחרי שהתפריט כבר על המסך (נשמר במטמון – הבחירה עצמה מיידית)
    const mine = wpMenu, L0 = lenS(S);
    const todo = items.filter((it) => !it.plain && it.make);
    const next = () => {
      if (wpMenu !== mine || !todo.length) return;
      const it = todo.shift();
      it.btn.querySelector('.wd').textContent = fmtDelta(lenS(it.make()) - L0);
      clamp(); // המספר הרחיב את הכפתור
      setTimeout(next, 0);
    };
    setTimeout(next, 30);
  }
  const PLAN_MIN_Z = 9.8, PLAN_TAP_Z = 10; // מ-9.8 כל סוגי השבילים והדרכים כבר מלאים (FADES, v393; פעם 10.6); הנגיעה מרחוק מקרבת רק עד שרואים אותם (v392; פעם 12.5 – משבצת אחת)
  map.on('movestart', (e) => { if (e.originalEvent) closeWpMenu(); });
  map.on('click', (e) => {
    if (!plan) return;
    if (wpMenu || Date.now() - wpClosedAt < 600) return closeWpMenu(); // נגיעה במפה כשהאפשרויות פתוחות – רק סוגרת
    const p = [+e.lngLat.lng.toFixed(6), +e.lngLat.lat.toFixed(6)];
    // מסלול – רק על מפה שהורדה (v391, "וכמובן רק במקומות שיש מפות שירדו"); ביטול – רק כשאין עדיין נקודות (אחרת ימחק את העבודה)
    if (!savedAt(p[0], p[1])) return planMissing(p);
    // מרחוק – קודם מתקרבים לזום שבו רואים את כל סוגי השבילים, ורק אז מסמנים (v391, "בנגיעה הראשונה, קודם יתבצע זום אין")
    if (map.getZoom() < PLAN_MIN_Z) { map.easeTo({ around: e.lngLat, zoom: PLAN_TAP_Z, duration: 1600, easing: SOFT }); return; }
    // רשת השבילים עוד נבנית – הנגיעה מחכה לה (ואז נצמדת לשביל כרגיל)
    if (plan.opts.snap && !getGraph()) { pendTaps.push(p); toast(Tx('מכין את רשת השבילים…'), 1500); return; }
    addPoint(snapWp(p));
  });
  // נגיעה בתכנון במשבצת שעוד לא הורדה (v400, "תייצר מצב שאפשר להוריד את המפה בהודעה"; פעם: "להורדה: ביטול ונגיעה
  // במשבצת"): המשבצת נבחרת להורדה כמו בשיטוט – לבנה, ועליה "הורדה" – בלי לצאת מהתכנון; כשהיא יורדת, הנקודה שנגעו בה
  // מסומנת לבד (planPend; אחרי שרשת השבילים נבנית מחדש – pendTaps)
  function planMissing(p) {
    const inC = (c) => p[0] >= c[0] && p[0] < c[2] && p[1] >= c[1] && p[1] < c[3];
    if (batchQ?.cells.slice(batchQ.done).some(inC)) { planPend = p; return toast(Tx('המשבצת יורדת עכשיו · הנקודה תסומן בסוף ההורדה'), 3000); }
    const c = missCell(p[0], p[1]);
    if (!c || !canPick(c)) return toast(Tx('אפשר לסמן רק ביבשה'), 3000);
    const k = c.join();
    if (dlSel.has(k)) { dlSel.delete(k); if (planPend && planPend[0] >= c[0] && planPend[0] < c[2] && planPend[1] >= c[1] && planPend[1] < c[3]) planPend = null; }
    else if (dlSel.size >= DL_MAX) return toast(Tx`עד ${DL_MAX} משבצות בכל הורדה`, 2500);
    else { dlSel.add(k); planPend = p; toast(Tx('הנקודה תסומן אחרי הורדת המשבצת'), 3000); }
    if (planPend && !dlSel.size) planPend = null;
    dlLast = dlSel.has(k) ? c : [...dlSel].map(keyCell).pop() || null;
    mapsChanged();
  }
  // משבצת ירדה – אם בתכנון נגעו בה, הנקודה מסומנת עכשיו
  function planCellDone(c) {
    const p = planPend;
    if (!plan || !p || !(p[0] >= c[0] && p[0] < c[2] && p[1] >= c[1] && p[1] < c[3])) return;
    planPend = null;
    if (plan.opts.snap && !getGraph()) pendTaps.push(p); else addPoint(snapWp(p));
  }
  // ביטול: אם השתנה משהו – שואלים; חוזרים למסלול (אם נכנסו ממנו) או לרשימה
  async function cancelPlan() {
    if (plan?.hist.length && !(await confirmDlg(Tx('לצאת בלי לשמור?'), Tx('השינויים במסלול לא יישמרו.'), { ok: Tx('יציאה') }))) return;
    endPlan();
  }
  $('pl-cancel').addEventListener('click', cancelPlan);
  // הליכה / אופניים – כפתור אחד שמתחלף (מראה את המצב הנוכחי); הצמדה לשבילים – דלוק/כבוי
  const MODE_ICON = {
    walk: '<circle cx="13" cy="4.5" r="1.8"/><path d="M12.5 8l-2 6 3 3 1 4.5M10.5 14l-2 7M11.5 9.5L8 11.5v3M12.5 8.5l2.5 3 3 1"/>',
    bike: '<circle cx="5.5" cy="16" r="3.5"/><circle cx="18.5" cy="16" r="3.5"/><path d="M5.5 16l3.5-7h7l2.5 7M9 9l3.5 7h-7M15 9l-1.5-3H11"/>',
  };
  function planToggles() {
    const m = plan.opts.bike ? 'bike' : 'walk';
    $('pl-mode').querySelector('svg').innerHTML = MODE_ICON[m];
    $('pl-mode').querySelector('span').textContent = m === 'bike' ? Tx('אופניים') : Tx('הליכה');
    $('pl-snap').classList.toggle('off', !plan.opts.snap);
    $('pl-snap').setAttribute('aria-pressed', plan.opts.snap);
  }
  $('pl-snap').addEventListener('click', () => { plan.opts.snap = !plan.opts.snap; planToggles(); renderPlan(); });
  $('pl-mode').addEventListener('click', () => {
    plan.opts.bike = !plan.opts.bike;
    planToggles();
    $('pl-pace').textContent = paceLabel(plan.opts.bike);
    // נקודות שנצמדו לשביל אופניים בלבד – לא מתאימות להליכה: מצמידים מחדש לרשת של המצב החדש
    toast(Tx('מעדכן…'), 800);
    setTimeout(() => { plan.wps = plan.wps.map(snapWp); renderPlan(); }, 30);
  });
  // נקודה שמסמנים (גם מרחוק, בזום רחוק) נצמדת לשביל/דרך הקרובים: רדיוס ~30 פיקסלים על המסך (25–400 מ'), עם העדפה לשביל מסומן
  function snapWp(p) {
    if (!plan?.opts.snap) return p;
    const g = getGraph();
    if (!g) return p;
    const mpp = (40075016.686 * Math.cos((p[1] * Math.PI) / 180)) / (512 * 2 ** map.getZoom());
    const s = Router.snap(g, p, Math.max(25, Math.min(400, 30 * mpp)), plan.opts.bike);
    return s ? [+s.p[0].toFixed(6), +s.p[1].toFixed(6)] : p;
  }
  // דיאלוג שמירה – משמש גם לסיום תכנון וגם לשמירת מסלול GPX בספרייה
  let saveMode = null; // 'plan' | 'active'
  async function openSaveDlg(mode, { name = '', folder = '', coords = [] } = {}) {
    saveMode = mode;
    const lib = await libLoad();
    $('folders').replaceChildren(...catOrder(await catLoad(), lib)
      .filter(Boolean).map((f) => Object.assign(document.createElement('option'), { value: f })));
    $('plan-name').value = name;
    $('plan-folder').value = folder || '';
    $('plan-dlg-title').textContent = mode === 'plan' ? Tx('שמירת המסלול') : Tx('שמירה בספרייה');
    $('plan-dlg').showModal();
  }
  // שם המסלול – בדוק, נוגעים ועורכים (בלי כפתור "עריכת שם")
  $('pl-name').addEventListener('input', (e) => { if (plan) plan.name = e.target.value; });
  $('pl-name').addEventListener('keydown', (e) => { if (e.key === 'Enter') e.target.blur(); });
  // מסלול קיים – נשמר במקומו (השם כבר בדוק); חדש – חלון עם שם וקטגוריה
  $('pl-done').addEventListener('click', async () => {
    if (!plan.libId || !plan.name.trim()) return openSaveDlg('plan', { name: plan.name, folder: plan.folder, coords: plan.wps });
    if (!plan.hist.length) return endPlan(); // בלי שינויים – חוזרים כמו שהיה
    const name = plan.name.trim();
    const v = await choiceDlg(Tx('לשמור את השינויים?'), `"${name}"`, [
      { v: 'cancel', label: Tx('המשך עריכה') }, { v: 'new', label: Tx('כמסלול חדש') }, { v: 'ok', label: Tx('שמירה'), cls: 'primary' }]);
    if (v === 'ok') return savePlan(name, plan.folder || '');
    if (v === 'new') { plan.asNew = true; openSaveDlg('plan', { name: `${name} (2)`, folder: plan.folder }); }
  });
  async function savePlan(name, folder) {
    const a = { kind: 'plan', name, folder, wps: plan.wps, auto: plan.auto, lc: plan.lc, opts: plan.opts, segs: plan.segs,
      waypoints: plan.orig?.waypoints || [], devs: plan.orig?.devs, libId: (!plan.asNew && plan.libId) || Date.now() };
    endPlan();
    await libPut(a);
    introSliderPrep();
    await setActive(a, { fit: true });
    introSliderGo();
    toast(Tx`"${name}" נשמר${folder ? Tx` ב"${folder}"` : ''} · ${Geo.fmtDist(route.total)}`, 4000);
  }
  $('plan-dlg').addEventListener('close', async () => {
    if ($('plan-dlg').returnValue !== 'ok') { if (plan) plan.asNew = false; return; }
    const name = $('plan-name').value.trim() || Tx('מסלול מתוכנן');
    const folder = $('plan-folder').value.trim();
    if (saveMode === 'plan' && plan) await savePlan(name, folder);
  });

  // ---------- ספריית מסלולים (לפי אזורים) ----------
  const libLoad = async () => { const lib = (await db.get('library').catch(() => null)) || []; for (const r of lib) if (!r.folder || r.folder === 'כללי') r.folder = ''; return lib; };
  async function libPut(a) {
    const lib = await libLoad();
    const entry = { id: a.libId, kind: a.kind, name: a.name, folder: a.folder || '', segs: a.segs, wps: a.wps, opts: a.opts, lc: a.lc, auto: a.auto,
      waypoints: a.waypoints, devs: a.devs,
      len: segsToLines(a.segs).reduce((s2, l) => s2 + l.reduce((acc, p, j) => (j ? acc + Geo.haversine(l[j - 1], p) : 0), 0), 0),
      gain: a.gain, loss: a.loss, updated: Date.now() };
    if (a.story) entry.story = a.story; // מסלול סיפור – הנקודות נשמרות איתו (בלי לדרוס כשאין)
    const i = lib.findIndex((r) => r.id === entry.id);
    if (i >= 0) lib[i] = { ...lib[i], ...entry, gain: entry.gain ?? lib[i].gain, loss: entry.loss ?? lib[i].loss };
    else lib.push({ ...entry, created: Date.now() });
    await db.set('library', lib);
  }
  async function libUpdateStats(id, p) {
    const lib = await libLoad();
    const r = lib.find((x) => x.id === id);
    if (r && p) { r.gain = Math.round(p.gain); r.loss = Math.round(p.loss); await db.set('library', lib); }
  }

  // ---------- מסלולים: טבלה לפי קטגוריות ----------
  // שורה = מסלול: שם · אורך · ˄עלייה ˅ירידה. קטגוריה = כותרת; נגיעה בה פותחת/סוגרת, ותמיד מתחילות סגורות.
  // מסלול בלי קטגוריה – בחוץ, בלי כותרת. גרירה בידית (⋮⋮): מסלול לקטגוריה אחרת, או קטגוריה למקום אחר.
  // נגיעה במסלול בוחרת (נגיעה נוספת פותחת); נגיעה בידית של קטגוריה בוחרת אותה. הכלים למטה פועלים על הנבחר.
  const lsel = { kind: null, id: null, folder: null, editing: false };
  const libOpen = new Set(); // קטגוריות פתוחות – מתאפס בכל כניסה לרשימה
  const byName = (a, b) => a.localeCompare(b, 'he');
  // סדר המסלולים: מה שסודר בגרירה, ואחריו לפי א"ב
  const byOrder = (a, b) => (a.order ?? 1e9) - (b.order ?? 1e9) || byName(a.name, b.name);
  const catLoad = async () => (await db.get('folders').catch(() => null)) || [];
  // סדר הקטגוריות: מה שנשמר (גרירה), ואחריו קטגוריות שעוד לא נשמרו – לפי א"ב
  function catOrder(saved, lib) {
    const out = saved.filter((f) => typeof f === 'string' && f);
    for (const f of [...new Set(lib.map((r) => r.folder).filter(Boolean))].sort(byName)) if (!out.includes(f)) out.push(f);
    return out;
  }
  const clearSel = () => Object.assign(lsel, { kind: null, id: null, folder: null, editing: false });
  function libSelect(id) {
    if (lsel.kind === 'route' && lsel.id === id) return openFromLib(id); // נגיעה שנייה – פותחת
    Object.assign(lsel, { kind: 'route', id, folder: null, editing: false });
    renderLibrary();
  }
  async function openFromLib(id) {
    const r = (await libLoad()).find((x) => x.id === id);
    if (!r) return;
    clearSel();
    introSliderPrep();
    // חסרות מפות – קודם השאלה, ורק אחריה בדיקת המיקום (v402: בטלפון חדש כרום שואל על הרשאת המיקום באותו רגע,
    // והחלון שלו הסתיר את השאלה שלנו)
    const ask = routeMissingCells(r.segs).length > 0;
    if (ask) mapsAsking = true;
    await setActive({ ...r, libId: r.id, nav: false }, { fit: true });
    introSliderGo();
    if (ask) askRouteMaps(r).finally(() => { mapsAsking = false; if (showingRoute() && !active.nav) autoCheck(true); });
  }
  // מסלול שעובר במשבצות שעוד לא הורדו – שואלים אם להוריד אותן (v399, "בעת הלחיצה על המסלול, האפליקציה תשאל אם
  // להוריד את המפות הרלוונטיות"); בכל פתיחה מהרשימה כל עוד חסרות (v402, "כשמשתמש נכנס במכשיר ללא מפות ולוחץ על
  // מסלול קיים מהרשימה, צריכה לקפוץ הודעה ברורה"; פעם – "לא עכשיו" השתיק עד הפתיחה הבאה של האפליקציה).
  // בלי רשת – התור נשמר וממשיך כשהחיבור חוזר (runBatch)
  function routeMissingCells(segs) {
    const areas = dlAreas(), out = new Map();
    const add = (p) => {
      const c = cellBox(Math.floor(p[0] / CELL), Math.floor(p[1] / CELL)), k = c.join();
      if (!out.has(k) && cellMissing(c, areas) && canPick(c)) out.set(k, c);
    };
    for (const sg of segs || []) {
      const cs = sg.coords || [];
      cs.forEach((p, i) => {
        add(p);
        const q = cs[i + 1]; // קטע ארוך (קו ישר) – גם המשבצות שבדרך
        const n = q ? Math.floor(Math.hypot(q[0] - p[0], q[1] - p[1]) / 0.02) : 0;
        for (let s = 1; s <= n; s++) add([p[0] + ((q[0] - p[0]) * s) / (n + 1), p[1] + ((q[1] - p[1]) * s) / (n + 1)]);
      });
    }
    if (batchQ) for (const c of batchQ.cells.slice(batchQ.done)) out.delete(c.join()); // כבר בתור
    return [...out.values()].slice(0, DL_MAX);
  }
  async function askRouteMaps(r) {
    const cells = routeMissingCells(r.segs);
    if (!cells.length) return;
    const n = cells.length;
    const v = await choiceDlg(Tx('להוריד מפות למסלול?'),
      (n > 1 ? Tx`המסלול עובר ב-${n} משבצות מפה שעוד לא הורדו. איתן` : Tx('המסלול עובר במשבצת מפה אחת שעוד לא הורדה. איתה'))
      + Tx(' רואים את השבילים סביב המסלול ומקבלים הוראות בצמתים – גם בלי קליטה.'),
      [{ v: 'cancel', label: Tx('לא עכשיו') }, { v: 'ok', label: Tx('הורדה'), cls: 'primary' }]);
    if (v !== 'ok') return;
    const left = routeMissingCells(r.segs);
    if (!left.length) return;
    if (batchQ && !batchQ.cancel && batchQ.kind === 'dl') { batchQ.cells.push(...left); saveQueue(batchQ); return showBusy(); } // מצטרפות להורדה שרצה
    if (batchQ) return toast(Tx('הורדה אחרת עוד רצה – אפשר להוריד אחריה'), 3000);
    runBatch({ kind: 'dl', cells: left, done: 0, fails: 0, err: '' });
  }
  // עריכה: הטקסט עצמו נהיה שדה, עם קו דק מתחתיו
  function editField(value, onSave) {
    const inp = Object.assign(document.createElement('input'), { className: 'edit-in', value, maxLength: 50 });
    let done = false;
    const commit = () => { if (done) return; done = true; lsel.editing = false; const v = inp.value.trim(); v && v !== value ? onSave(v) : renderLibrary(); };
    inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); commit(); } if (e.key === 'Escape') { done = true; lsel.editing = false; renderLibrary(); } });
    inp.addEventListener('blur', commit);
    inp.addEventListener('click', (e) => e.stopPropagation());
    inp.addEventListener('pointerdown', (e) => e.stopPropagation());
    setTimeout(() => { inp.focus(); inp.setSelectionRange(inp.value.length, inp.value.length); inp.scrollIntoView({ block: 'nearest' }); });
    return inp;
  }
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const gripEl = () => { const g = el('span', 'dh'); g.innerHTML = '<svg viewBox="0 0 10 16"><circle cx="2.5" cy="3" r="1.4"/><circle cx="7.5" cy="3" r="1.4"/><circle cx="2.5" cy="8" r="1.4"/><circle cx="7.5" cy="8" r="1.4"/><circle cx="2.5" cy="13" r="1.4"/><circle cx="7.5" cy="13" r="1.4"/></svg>';
    g.addEventListener('click', (e) => e.stopPropagation()); // הידית מטופלת בגרירה; הלחיצה שאחריה לא תפתח/תסגור
    return g; };
  function rowEl(r) {
    const sel = lsel.kind === 'route' && lsel.id === r.id;
    const row = el('div', 'lib-row' + (sel ? ' sel' : ''));
    row.dataset.id = r.id;
    const g = gripEl();
    // שורה אחת: מימין שם המסלול, משמאל האורך בק"מ
    const name = sel && lsel.editing ? editField(r.name, (v) => renameRoute(r.id, v)) : el('div', 'c-name', r.name);
    row.append(g, name, el('span', 'c-len', (r.len / 1000).toFixed(1) + Tx(' ק"מ')));
    if (r.story?.points?.length && !(sel && lsel.editing)) { const b = el('span', 'c-story'); b.innerHTML = STORY_SVG; b.title = Tx('מסלול סיפור'); name.append(b); }
    row.addEventListener('click', () => { if (dragJustEnded) return; if (!(sel && lsel.editing)) libSelect(r.id); });
    row.addEventListener('dblclick', () => { if (!lsel.editing) openFromLib(r.id); }); // נגיעה כפולה – פותחת
    g.addEventListener('pointerdown', (e) => startDrag(e, row, 'route', r.id, true));
    // לחיצה ארוכה בכל מקום בשורה – גם מתחילה גרירה
    row.addEventListener('pointerdown', (e) => { if (!e.target.closest('.dh, input')) startDrag(e, row, 'route', r.id, false); });
    return row;
  }
  async function renderLibrary() {
    const lib = await libLoad();
    const cats = catOrder(await catLoad(), lib);
    if (lsel.kind === 'route' && !lib.some((r) => r.id === lsel.id)) clearSel();
    if (lsel.kind === 'folder' && !cats.includes(lsel.folder)) clearSel();
    const box = $('lib-list');
    const scroll = box.scrollTop;
    box.replaceChildren();
    if (!lib.length && !cats.length) {
      box.innerHTML = Tx('<p class="muted center">עדיין אין מסלולים שמורים. מסלול שתתכננו יישמר כאן.</p>');
    } else {
      // בלי קטגוריה – בחוץ, בלי כותרת (בזמן גרירה יש כאן מקום להוציא מקטגוריה)
      const loose = el('div', 'lib-loose');
      for (const r of lib.filter((x) => !x.folder).sort(byOrder)) loose.appendChild(rowEl(r));
      box.appendChild(loose);
      for (const c of cats) {
        const items = lib.filter((x) => x.folder === c).sort(byOrder);
        const fsel = lsel.kind === 'folder' && lsel.folder === c;
        const sec = el('section', 'cat' + (libOpen.has(c) ? ' open' : '') + (fsel ? ' sel' : ''));
        sec.dataset.cat = c;
        const head = el('div', 'cat-head');
        const g = gripEl();
        head.append(g, fsel && lsel.editing ? editField(c, (v) => renameCat(c, v)) : el('span', 'cat-name', Tx(c)), el('span', 'cat-count'));
        // נגיעה בכותרת: בוחרת את הקטגוריה (כמו מסלול) ופותחת/סוגרת אותה ברכות
        head.addEventListener('click', () => {
          if (dragJustEnded || (fsel && lsel.editing)) return;
          // נגיעה ראשונה – מסמנת ופותחת; נגיעה בקטגוריה המסומנת – מבטלת וסוגרת
          if (!(lsel.kind === 'folder' && lsel.folder === c)) {
            // בחירה בלי לצייר מחדש – כך הפתיחה מונפשת, כמו הסגירה
            // רק קטגוריה אחת פתוחה בכל רגע (v354): האחרות נסגרות באותה תנועה
            const others = [...box.querySelectorAll('.cat.open')].filter((x) => x !== sec);
            libOpen.clear(); libOpen.add(c);
            Object.assign(lsel, { kind: 'folder', id: null, folder: c, editing: false });
            box.querySelectorAll('.sel').forEach((x) => x.classList.remove('sel'));
            sec.classList.add('sel'); catOpen(sec, true, others);
            return renderLibTools(lib, cats);
          }
          // נגיעה נוספת בקטגוריה המסומנת – מבטלת את הסימון (הצבע והרקע יחד) וסוגרת אותה
          libOpen.delete(c);
          clearSel();
          sec.classList.remove('sel'); catOpen(sec, false);
          renderLibTools(lib, cats);
        });
        g.addEventListener('pointerdown', (e) => startDrag(e, sec, 'cat', c, true));
        head.addEventListener('pointerdown', (e) => { if (!e.target.closest('.dh, input')) startDrag(e, sec, 'cat', c, false); });
        const body = el('div', 'cat-body');
        const inner = el('div');
        for (const r of items) inner.appendChild(rowEl(r));
        if (!items.length) inner.appendChild(el('p', 'cat-empty', Tx('ריקה – גררו לכאן מסלולים')));
        body.appendChild(inner);
        sec.append(head, body);
        box.appendChild(sec);
      }
    }
    box.scrollTop = scroll;
    renderLibTools(lib, cats);
    fitLibList();
  }
  // פתיחה/סגירה של קטגוריה: גובה מפורש מהגובה הנוכחי ליעד (גם מאמצע תנועה), ובסוף – auto.
  // (פעם grid-template-rows 0fr→1fr: בכרום המקום נפתח מהר מהשורות – רווח ריק באמצע, והקטגוריה הבאה "ברחה" למטה)
  // close – קטגוריות שנסגרות באותה תנועה (רק אחת פתוחה בכל רגע)
  function catOpen(sec, on, close = []) {
    const moves = [[sec, on], ...close.map((x) => [x, false])].map(([x, o]) => {
      const body = x.querySelector('.cat-body');
      return { x, o, body, from: body.getBoundingClientRect().height };
    });
    const list = $('lib-list'), cap = parseFloat(list.style.maxHeight) || Infinity;
    const L0 = list.offsetHeight, C0 = list.scrollHeight; // לפני שהמחלקה משתנה – אחרת נמדד כבר הגובה הסופי
    let delta = 0;
    for (const m of moves) {
      m.x.classList.toggle('open', m.o);
      m.to = m.o ? m.body.firstChild.scrollHeight : 0;
      delta += m.to - m.from;
    }
    // הרשימה מוגבלת לשני שליש מהמסך: כשהפתיחה עוברת את הגבול, הדוק היה נעצר באמצע התנועה (במלוא המהירות – "מסתיימת בהאצה").
    // לכן גם הגבול עצמו זז באותה עקומה – מגובה הרשימה עכשיו עד הגובה הסופי שלה – והדוק מאט עד הסוף; מה שמעבר לו נגלל בפנים
    const Lf = Math.min(cap, C0 + delta);
    const capped = L0 !== Lf && (C0 + delta > cap || C0 > cap);
    for (const m of moves) { m.body.style.transition = 'none'; m.body.style.height = m.from + 'px'; }
    if (capped) { list.style.transition = 'none'; list.style.maxHeight = L0 + 'px'; }
    list.getBoundingClientRect();
    for (const m of moves) { m.body.style.transition = ''; m.body.style.height = m.to + 'px'; }
    if (capped) { list.style.transition = 'max-height .44s cubic-bezier(.45,0,.2,1)'; list.style.maxHeight = Lf + 'px'; }
    for (const { x, o, body } of moves) {
      clearTimeout(body._t);
      const done = () => {
        if (capped && x === sec) { list.style.transition = ''; list.style.maxHeight = cap + 'px'; }
        if (x.classList.contains('open') === o) body.style.height = '';
      };
      body.ontransitionend = (e) => { if (e.target === body && e.propertyName === 'height') done(); };
      body._t = setTimeout(done, 700); // אם transitionend לא הגיע (אותו גובה, רקע)
    }
  }
  // הרשימה גדלה עד שכל החלון (כותרת, רשימה, כלים, קרדיטים) מגיע לשני שליש מהמסך; מעבר לזה – נגללת בפנים
  function fitLibList() {
    const list = $('lib-list'), sec = list.closest('section');
    if (!sec || sec.hidden) return;
    const mh = (e) => { if (!e) return 0; const s = getComputedStyle(e); return e.offsetHeight + parseFloat(s.marginTop) + parseFloat(s.marginBottom); };
    const ls = getComputedStyle(list), gap = innerHeight - dockEl.getBoundingClientRect().bottom;
    const other = mh($('lib-head')) + mh($('lib-tools')) + mh(sec.querySelector('.credits')) + parseFloat(ls.marginTop) + parseFloat(ls.marginBottom);
    list.style.maxHeight = Math.max(120, (innerHeight * 2) / 3 - gap - other) + 'px';
  }
  addEventListener('resize', fitLibList);

  // ---------- גרירה: מסלולים בין מקומות וקטגוריות, קטגוריות בסדר אחר ----------
  // מהידית ⋮⋮ – מיד עם התזוזה; מכל מקום אחר בשורה – בלחיצה ארוכה (כדי שגלילה רגילה תמשיך לעבוד)
  let dragJustEnded = false; // הלחיצה שמגיעה אחרי גרירה לא בוחרת ולא פותחת
  let dragActive = false;
  $('lib-list').addEventListener('touchmove', (e) => { if (dragActive) e.preventDefault(); }, { passive: false });
  function startDrag(e, src, kind, key, fromHandle) {
    if (e.button > 0 || lsel.editing) return;
    if (fromHandle) { e.preventDefault(); e.stopPropagation(); }
    const box = $('lib-list');
    const target = e.currentTarget;
    const id = e.pointerId, sx = e.clientX, sy = e.clientY;
    let ghost = null, active = false, drop = null, raf = 0, lastY = sy, timer = 0;
    const clearMarks = () => box.querySelectorAll('.drop, .drop-before, .drop-after').forEach((x) => x.classList.remove('drop', 'drop-before', 'drop-after'));
    const autoScroll = () => {
      const r = box.getBoundingClientRect();
      if (lastY < r.top + 40) box.scrollTop -= 9; else if (lastY > r.bottom - 40) box.scrollTop += 9;
      raf = requestAnimationFrame(autoScroll);
    };
    const begin = () => {
      active = dragActive = true;
      try { target.setPointerCapture(id); } catch { /* ignore */ }
      navigator.vibrate?.(15);
      const r = src.getBoundingClientRect();
      ghost = src.cloneNode(true);
      ghost.classList.add('ghost', 'lift');
      Object.assign(ghost.style, { left: r.left + 'px', width: r.width + 'px', top: r.top + 'px' });
      ghost.dataset.dy = sy - r.top;
      document.body.appendChild(ghost);
      src.classList.add('dragging');
      box.classList.add(kind === 'route' ? 'drag-route' : 'drag-cat');
      raf = requestAnimationFrame(autoScroll);
    };
    if (!fromHandle) timer = setTimeout(begin, 380); // לחיצה ארוכה
    const move = (ev) => {
      if (ev.pointerId !== id) return;
      if (!active) {
        if (Math.hypot(ev.clientX - sx, ev.clientY - sy) < 7) return;
        if (!fromHandle) { clearTimeout(timer); return finish(true); } // זזו לפני הלחיצה הארוכה – זו גלילה
        begin();
      }
      lastY = ev.clientY;
      ghost.style.top = ev.clientY - ghost.dataset.dy + 'px';
      // השורה שנגררת נשארת ברשימה כמקום ריק, וזזה אחרי האצבע; השאר "מפנות לה מקום" (תנועה רכה)
      const under = document.elementFromPoint(ev.clientX, ev.clientY);
      const y = ev.clientY;
      const isBefore = (a, b) => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
      const mid = (x) => { const r = x.getBoundingClientRect(); return r.top + r.height / 2; };
      if (kind === 'route') {
        box.querySelectorAll('.drop').forEach((x) => x.classList.remove('drop'));
        dropCat = null;
        const row = under?.closest('.lib-row');
        const cat = under?.closest('.cat');
        if (row && row !== src && box.contains(row)) {
          if (isBefore(src, row) && y > mid(row)) flip(() => row.after(src));
          else if (isBefore(row, src) && y < mid(row)) flip(() => row.before(src));
          else if (row.parentNode !== src.parentNode) flip(() => (y > mid(row) ? row.after(src) : row.before(src)));
        } else if (cat && !cat.classList.contains('open')) {
          cat.classList.add('drop'); dropCat = cat.dataset.cat; // קטגוריה סגורה – נכנסים לסופה
        } else if (cat) {
          const list = cat.querySelector('.cat-body > div');
          if (under.closest('.cat-head')) { if (list.firstChild !== src) flip(() => list.prepend(src)); }
          else if (src.parentNode !== list) flip(() => list.insertBefore(src, list.querySelector('.cat-empty')));
        } else if (under?.closest('.lib-loose') || under === box) {
          const loose = box.querySelector('.lib-loose');
          if (src.parentNode !== loose) flip(() => loose.appendChild(src));
        }
      } else {
        const sec = under?.closest('.cat');
        if (sec && sec !== src && box.contains(sec)) {
          if (isBefore(src, sec) && y > mid(sec)) flip(() => sec.after(src));
          else if (isBefore(sec, src) && y < mid(sec)) flip(() => sec.before(src));
        }
      }
    };
    // FLIP: מודדים, מזיזים ב-DOM, ומחזירים כל שורה ממקומה הקודם למקומה החדש בתנועה
    let dropCat = null;
    const flip = (mutate) => {
      const els = [...box.querySelectorAll(kind === 'route' ? '.lib-row, .cat, .cat-empty, .lib-loose' : '.cat')].filter((x) => x !== src);
      const was = new Map(els.map((x) => [x, x.getBoundingClientRect().top]));
      mutate();
      for (const x of els) {
        const dy = was.get(x) - x.getBoundingClientRect().top;
        if (Math.abs(dy) < 0.5) continue;
        x.style.transition = 'none';
        x.style.transform = `translateY(${dy}px)`;
        x.getBoundingClientRect();
        x.style.transition = 'transform .2s cubic-bezier(.2,.8,.3,1)';
        x.style.transform = '';
      }
    };
    const finish = (cancelled) => {
      clearTimeout(timer);
      removeEventListener('pointermove', move); removeEventListener('pointerup', up); removeEventListener('pointercancel', cancel);
      cancelAnimationFrame(raf);
      dragActive = false;
      ghost?.remove(); src.classList.remove('dragging'); box.classList.remove('drag-route', 'drag-cat'); clearMarks();
      if (active) { dragJustEnded = true; setTimeout(() => (dragJustEnded = false), 350); }
      return !cancelled && active;
    };
    const cancel = () => { const was = active; finish(true); if (was) renderLibrary(); };
    const up = async (ev) => {
      if (ev.pointerId !== id) return;
      const wasActive = active;
      finish(false);
      if (!wasActive) {
        // נגיעה בידית בלי גרירה: מסלול – בחירה; קטגוריה – בחירה / ביטול בחירה (נגיעה בשורה מטופלת ב-click)
        if (!fromHandle) return;
        if (kind === 'route') return libSelect(key);
        if (lsel.kind === 'folder' && lsel.folder === key) clearSel(); else Object.assign(lsel, { kind: 'folder', id: null, folder: key, editing: false });
        return renderLibrary();
      }
      // המקום שבו נשאר המקום הריק = המקום החדש
      if (kind === 'route') {
        let drop;
        if (dropCat != null) drop = { folder: dropCat };
        else {
          const sib = (dir) => { let x = src[dir]; while (x && !x.classList?.contains('lib-row')) x = x[dir]; return x; };
          const prev = sib('previousElementSibling'), next = sib('nextElementSibling');
          drop = { folder: src.closest('.cat')?.dataset.cat || '', row: prev || next, after: !!prev };
        }
        await dropRoute(key, drop);
      } else {
        const cats = [...box.querySelectorAll('.cat')].map((x) => x.dataset.cat);
        await db.set('folders', cats);
      }
      renderLibrary();
    };
    // על החלון: האירועים מגיעים לכאן גם מהאלמנט שתפס את האצבע
    addEventListener('pointermove', move); addEventListener('pointerup', up); addEventListener('pointercancel', cancel);
  }
  // מסלול שנגרר: לקטגוריה (או החוצה), ובמקום שבו שוחרר – הסדר בקטגוריה נשמר
  async function dropRoute(id, drop) {
    const lib = await libLoad();
    const r = lib.find((x) => x.id === id);
    if (!r) return;
    const moved = (r.folder || '') !== drop.folder;
    r.folder = drop.folder;
    const ids = lib.filter((x) => x.folder === drop.folder && x.id !== id).sort(byOrder).map((x) => x.id);
    let at = ids.length;
    if (drop.row) { const k = ids.indexOf(+drop.row.dataset.id); if (k >= 0) at = k + (drop.after ? 1 : 0); }
    ids.splice(at, 0, id);
    ids.forEach((x, n) => { lib.find((y) => y.id === x).order = n; });
    await db.set('library', lib);
    if (active?.libId === id) { active.folder = drop.folder; db.set('active', active); }
    if (drop.folder) { libOpen.clear(); libOpen.add(drop.folder); }
    if (moved) toast(drop.folder ? Tx`הועבר ל"${drop.folder}"` : Tx('הוצא מהקטגוריה'), 1800);
  }

  // ---------- הכלים: פועלים על מה שנבחר ----------
  const ICON = {
    open: '<path d="M8 5l11 7-11 7z"/>',
    edit: '<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M14 6l4 4"/>',
    route: '<circle cx="6" cy="19" r="2"/><circle cx="18" cy="5" r="2"/><path d="M8 19h8a3.5 3.5 0 0 0 0-7H8a3.5 3.5 0 0 1 0-7h8"/>',
    del: '<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v6M14 11v6"/>',
    add: '<path d="M12 5v14M5 12h14"/>',
    cat: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path d="M12 10v6M9 13h6"/>',
  };
  // התיקייה של מה שנבחר – אליה ייכנס מסלול חדש
  const ctxFolder = (lib) => (lsel.kind === 'folder' ? lsel.folder : lsel.kind === 'route' ? lib.find((x) => x.id === lsel.id)?.folder || '' : '');
  // כמו בשירותים ב-ezpz: מופיעים רק הכפתורים שרלוונטיים למה שנבחר (לא כבויים)
  //  כלום:    + מסלול · + קטגוריה
  //  מסלול:   עריכה · מחיקה | + מסלול (באותה קטגוריה)
  //  קטגוריה: עריכה · מחיקה | + מסלול (בתוכה) · + קטגוריה
  function renderLibTools(lib, cats) {
    const tools = $('lib-tools');
    tools.replaceChildren();
    const r = lsel.kind === 'route' ? lib.find((x) => x.id === lsel.id) : null;
    const c = lsel.kind === 'folder' ? lsel.folder : null;
    const grp = () => tools.appendChild(el('div', 'tgrp'));
    const btn = (g, ico, label, fn, cls = '') => {
      const b = el('button', cls);
      // בלי אייקון – כפתור טקסט (v384, "במקום אייקונים: 'מסלול חדש', 'הוספת קטגוריה'")
      b.innerHTML = ico ? `<svg viewBox="0 0 24 24">${ICON[ico]}</svg><span></span>` : '<span></span>';
      if (!ico) { b.classList.add('txt'); g.classList.add('txtg'); }
      b.querySelector('span').textContent = label;
      b.addEventListener('click', fn);
      g.appendChild(b);
      return b;
    };
    const delBtn = (g) => btn(g, 'del', Tx('מחיקה'), async () => {
      if (r) {
        if (!(await confirmDlg(Tx`למחוק את "${r.name}"?`, Tx('המסלול יימחק מהטלפון, ואי אפשר יהיה לשחזר אותו.')))) return;
        await db.set('library', (await libLoad()).filter((x) => x.id !== r.id));
        storyGc().catch(() => {});
        toast(Tx`"${r.name}" נמחק`);
      }
      if (c) {
        const n = lib.filter((x) => x.folder === c).length;
        if (!(await confirmDlg(Tx`למחוק את הקטגוריה "${c}"?`, n ? Tx`רק הקטגוריה נמחקת. ${n === 1 ? Tx('המסלול שבה לא יימחק – הוא יעבור') : Tx`${n} המסלולים שבה לא יימחקו – הם יעברו`} לרשימה, מחוץ לקטגוריות.` : Tx('הקטגוריה ריקה.')))) return;
        await deleteCat(c);
      }
      clearSel(); renderLibrary();
    }, 'danger');
    const cf = ctxFolder(lib);
    const addRoute = (g) => { btn(g, null, Tx('מסלול חדש'), () => { clearSel(); startPlan(cf ? { folder: cf } : undefined); }).title = cf ? Tx`מסלול חדש ב"${cf}"` : Tx('מסלול חדש'); };
    const addCatBtn = (g) => btn(g, null, Tx('הוספת קטגוריה'), () => addCat(cats));
    if (r) {
      const g1 = grp();
      // בלי "פתח" (נגיעה שנייה / כפולה פותחת) ובלי "מסלול": "עריכה" פותחת את המסלול לעריכה – הדרך והשם (בדוק);
      // מסלול שלא תוכנן כאן (בלי נקודות) – רק השם, במקום
      btn(g1, 'edit', Tx('עריכה'), () => {
        if (r.segs?.length) { clearSel(); startPlan(editFrom({ ...r, libId: r.id })); } else { lsel.editing = true; renderLibrary(); }
      });
      delBtn(g1);
      addRoute(grp());
    } else if (c) {
      const g1 = grp();
      btn(g1, 'edit', Tx('עריכה'), () => { lsel.editing = true; libOpen.clear(); libOpen.add(c); renderLibrary(); });
      delBtn(g1);
      const g2 = grp(); addRoute(g2); addCatBtn(g2);
    } else {
      const g = grp(); addRoute(g); addCatBtn(g);
    }
  }

  // חלון אישור: כותרת, מה יקרה, ביטול / מחיקה
  // חלון שאלה עם כפתורים (ערך הכפתור שנבחר; סגירה בלי בחירה – '')
  function choiceDlg(title, text, btns) {
    const d = $('confirm-dlg');
    $('cf-title').textContent = title;
    $('cf-text').textContent = text;
    d.querySelector('.cf-btns').replaceChildren(...btns.map((b) => Object.assign(document.createElement('button'),
      { value: b.v, textContent: b.label, className: b.cls || '', formNoValidate: true })));
    d.returnValue = '';
    d.showModal();
    return new Promise((res) => d.addEventListener('close', () => res(d.returnValue === 'cancel' ? '' : d.returnValue), { once: true }));
  }
  const confirmDlg = (title, text, { ok = Tx('מחיקה'), cancel = Tx('ביטול'), danger = true } = {}) =>
    choiceDlg(title, text, [{ v: 'cancel', label: cancel }, { v: 'ok', label: ok, cls: danger ? 'danger-btn' : 'primary' }]).then((v) => v === 'ok');
  async function libEdit(fn) {
    const lib = await libLoad();
    fn(lib);
    await db.set('library', lib);
    renderLibrary();
  }
  const renameRoute = (id, name) => libEdit((lib) => { const r = lib.find((x) => x.id === id); if (r) r.name = name; if (active?.libId === id) { active.name = name; db.set('active', active); } });
  // שינוי שם של קטגוריה: גם המסלולים שבה עוברים (שם קיים – הקטגוריות מתאחדות)
  async function renameCat(from, to) {
    const cats = catOrder(await catLoad(), await libLoad());
    const i = cats.indexOf(from);
    if (cats.includes(to)) cats.splice(i, 1); else cats[i] = to;
    await db.set('folders', cats);
    if (libOpen.delete(from)) libOpen.add(to);
    lsel.folder = to;
    if (active?.folder === from) { active.folder = to; db.set('active', active); }
    await libEdit((lib) => { for (const r of lib) if (r.folder === from) r.folder = to; });
  }
  // מחיקת קטגוריה: המסלולים שבה יוצאים החוצה (לא נמחקים)
  async function deleteCat(c) {
    await db.set('folders', (await catLoad()).filter((x) => x !== c));
    const lib = await libLoad();
    for (const r of lib) if (r.folder === c) r.folder = '';
    await db.set('library', lib);
    if (active?.folder === c) { active.folder = ''; db.set('active', active); }
    toast(Tx`הקטגוריה "${c}" נמחקה`, 2000);
  }
  async function addCat(cats) {
    let name = Tx('קטגוריה חדשה'), n = 2;
    while (cats.includes(name)) name = Tx`קטגוריה חדשה ${n++}`;
    await db.set('folders', [...cats, name]);
    Object.assign(lsel, { kind: 'folder', id: null, folder: name, editing: true });
    libOpen.clear(); libOpen.add(name);
    await renderLibrary();
    $('lib-list').lastElementChild?.scrollIntoView({ block: 'nearest' });
  }
  // נגיעה ברקע הרשימה – מבטלת את הבחירה
  $('lib-list').addEventListener('click', (e) => {
    if ((e.target === $('lib-list') || e.target.classList.contains('lib-loose') ) && lsel.kind && !lsel.editing) { clearSel(); renderLibrary(); }
  });

  // ---------- GPS ----------
  let watchId = null;
  let follow = false;
  let lastPos = null;
  let marker = null;
  let wakeLock = null;

  function onPosition(pos) {
    const { longitude, latitude, accuracy, heading, speed } = pos.coords;
    const p = [longitude, latitude];
    const first = !lastPos;
    lastPos = { p, accuracy };
    if (!marker) {
      const el = document.createElement('div');
      el.className = 'me';
      el.innerHTML = '<div class="me-heading"></div><div class="me-dot"></div><div class="me-arrow"></div>';
      marker = new maplibregl.Marker({ element: el, rotationAlignment: 'map' }).setLngLat(p).addTo(map);
    }
    marker.setLngLat(p);
    const el = marker.getElement();
    const moving = Number.isFinite(heading) && (speed ?? 0) > 0.4;
    gpsHeading = moving ? heading : null;
    updateMarkerHeading();
    el.classList.toggle('poor', accuracy > 50);
    // עיגול הדיוק – רק כשהשתנה בצורה שרואים (כל עדכון מצייר את המפה מחדש)
    const pa = onPosition.acc;
    if (!pa || Geo.haversine(pa.p, p) > Math.max(2, accuracy / 5) || Math.abs(pa.a - accuracy) > accuracy * 0.2) {
      onPosition.acc = { p, a: accuracy };
      map.getSource('acc')?.setData({ type: 'Feature', geometry: Geo.circle(p, accuracy), properties: {} });
    }
    if (active?.nav) trkAdd(p, accuracy);
    if (follow && first) softTo(p, 15.5);
    else if (follow) startCamera();
    updateStatus();
  }

  function onGeoError(err) {
    if (err.code === 1) { toast(Tx('אין הרשאת מיקום. אפשרו אותה בהגדרות הדפדפן.')); stopGps(); }
    else if (err.code === 3) toast(Tx('ממתין לאות GPS…'));
    else toast(Tx('שגיאת GPS'));
  }

  // התקרבות למיקום – רכה (v414, "הזום למיקום הנוכחי צריך להיות רך. כרגע זו קפיצה מיידית"): מתחילה ונגמרת לאט (`SOFT`),
  // וארוכה יותר ככל שהזום רחוק יותר – 0.8 שנ' כשכבר קרובים, עד 2.6 שנ' מכל הארץ (פעם 0.6 שנ' תמיד – מזום 7 ל-15.5 נראה כקפיצה)
  function softTo(p, z) {
    const to = Math.max(map.getZoom(), z), dz = to - map.getZoom();
    map.easeTo({ center: p, zoom: to, duration: Math.min(2600, 800 + dz * 220), easing: SOFT });
  }

  function startGps() {
    if (!Platform.hasGeo()) return toast(Tx('המכשיר אינו תומך ב-GPS'));
    if (watchId != null) return;
    watchId = Platform.watchPosition(onPosition, onGeoError,
      { enableHighAccuracy: true, maximumAge: 0, timeout: 30000 }); // maximumAge 0 – רק מיקום טרי (פעם 2000: נקודה בת עד 2 שנ', v372)
    $('btn-locate').classList.add('gps-on');
    requestWake();
  }

  function stopGps() {
    if (watchId != null) Platform.clearWatch(watchId);
    watchId = null;
    lastPos = null;
    marker?.remove();
    marker = null;
    map.getSource('acc')?.setData(empty);
    onPosition.acc = null;
    setFollow(false);
    $('btn-locate').classList.remove('gps-on');
    releaseWake();
    updateStatus();
  }

  let followedOnce = false; // אחרי שעקבו פעם אחת – כפתור המרכוז נשאר בחוץ כשהמפה זזה מהמיקום
  function setFollow(on) {
    follow = on;
    if (on) followedOnce = true;
    if (on) { camChase = true; startCamera(); } // נכנסים למעקב – ממרכזים פעם אחת עד הסוף
    $('btn-locate').classList.toggle('active', on);
  }

  // נגיעה: כבוי → מדליקים וממרכזים; דלוק והמפה זזה ממך → ממרכזים; דלוק ועליך → מכבים (בלי לחיצה ארוכה חבויה)
  $('btn-locate').addEventListener('click', () => {
    if (watchId != null && follow && !active?.nav) { stopGps(); return toast(Tx('GPS כבוי'), 1500); }
    startGps();
    setFollow(true);
    if (lastPos) softTo(lastPos.p, 15);
    else toast(Tx('מחפש מיקום…'), 2000);
  });
  map.on('dragstart', () => follow && setFollow(false));

  async function requestWake() {
    if (wakeLock || watchId == null) return; // תמיד דולק כש-GPS פועל
    wakeLock = await Platform.keepAwake();
    wakeLock?.addEventListener('release', () => (wakeLock = null));
  }
  function releaseWake() { wakeLock?.release(); wakeLock = null; }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') requestWake();
    else if (!active?.nav && watchId != null) stopGps(); // לא בניווט – לא צורכים סוללה ברקע
  });

  // ---------- מסלול סיפור: נקודות לאורך המסלול, כל אחת עם סיפור, תמונות ונתונים ----------
  // הניווט נשאר העיקר: בדוק המסלול – כפתור אחד "סיפור הדרך" (בניווט: השם של הנקודה הבאה ועוד כמה מטרים; כשמגיעים –
  // מודגש ופועם עד שנוגעים). נגיעה – הדוק "מתארך" לגיליון הסיפור (`#story-sheet`) כמעט עד ראש המסך, עם המרווחים והפינות
  // של הדוק. דפדוף כמו בספר: עמוד לכל נקודה – גלריית תמונות למעלה והטקסט מתחת (נגלל בתוך העמוד); החלקה לצד באזור
  // הטקסט מעבירה עמוד (בעברית – ימינה = הבא, באנגלית – שמאלה). משיכה למטה מהידית / "חזור" – חזרה לניווט.
  // (פעם: גלילה אחת רציפה עם תמונה נעולה שהפרק הבא דוחף – "לא עובד טוב"; לפני כן ~85% ומפה ברצועה למעלה)
  const STORY_SVG = '<svg viewBox="0 0 24 24"><path d="M12 3.5l1.9 5.6 5.6 1.9-5.6 1.9L12 18.5l-1.9-5.6-5.6-1.9 5.6-1.9z"/></svg>';
  const PARK_NAV_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2.5l7 18-7-4-7 4z" transform="rotate(45 12 12)"/></svg>';
  let story = null; // { pts: [{ name, coord, at, n, … }], sel, seen }
  // סיפור בשתי שפות (v415, "עברית ואנגלית" – הסיפורים בלוס אנג'לס): לכל טקסט – גרסה באנגלית בשדה `en` שלצידו (בנקודה:
  // name/teaser/story/geology/nature/history/legend/practical; בסיפור: land/nature; בחניה: name/note; במין: n/t/u);
  // באנגלית היא מחליפה את העברית, ובלי `en` – העברית כמו שהיא. `sp` (המקור) נשאר – ממנו המפתחות של התמונות השמורות
  const enL = (o) => (Tx.en && o?.en ? { ...o, ...o.en } : o);
  function setStory(a) {
    const sp = a?.story?.points;
    if (sheetOpen()) closeSheet(true);
    if (!sp?.length || !route) { story = null; drawStory(); renderStoryBtn(); return; }
    // המקום של כל נקודה על המסלול – לפי הנקודה הקרובה בקו (גם אחרי עריכה של המסלול). במעגל או בהלוך-חזור הקו עובר
    // באותו מקום פעמיים: מבין המקומות הקרובים (עד 15 מ' מהקרוב ביותר) – הראשון שאחרי הנקודה הקודמת בסיפור, כך
    // שהסדר של הסיפור נשמר (נקודה בתחילת מעגל לא נספרת בסופו)
    let prevAt = 0;
    const pts = sp.map((p) => {
      const ds = route.pts.map((q) => Geo.haversine(p.coord, q)), b = Math.min(...ds);
      let j = ds.findIndex((d, k) => d <= b + 15 && route.cum[k] >= prevAt);
      if (j < 0) j = ds.findIndex((d) => d <= b + 15);
      prevAt = route.cum[j];
      return { ...enL(p), species: (p.species || []).map(enL), at: route.cum[j] };
    }).sort((x, y) => x.at - y.at);
    pts.forEach((p, i) => (p.n = i + 1));
    const st = enL(a.story);
    story = { pts, sel: -1, seen: new Set(), sp, v: a.story.v, park: a.story.park?.coord ? enL(a.story.park) : null, land: st.land || '',
      nature: st.nature || '', species: (a.story.species || []).map(enL) };
    if (navigator.onLine) setTimeout(() => prepSpecies(a.story).catch(() => {}), 0);
    if (navigator.onLine) prepStory(sp, a.story.v);
    drawStory(); renderStoryBtn();
  }
  const storyDone = (i) => !!(story && (story.seen.has(i) || (active?.nav && prevAlong != null && story.pts[i].at < prevAlong - 40)));
  function drawStory() {
    // P על המפה – רק כשהחניה לא בתחילת המסלול (אחרת מתחת לנקודה 1; בעמוד הראשון כתוב איפה)
    const pk = story?.park, far = pk && route?.pts?.length && Geo.haversine(pk.coord, route.pts[0]) > 80;
    map.getSource('park')?.setData(!far ? empty : { type: 'Feature', geometry: { type: 'Point', coordinates: story.park.coord }, properties: {} });
    map.getSource('story')?.setData(!story ? empty : { type: 'FeatureCollection', features: story.pts.map((p, i) => ({ type: 'Feature',
      geometry: { type: 'Point', coordinates: p.coord }, properties: { n: p.n, s: i === story.sel ? 1 : 0, d: storyDone(i) ? 1 : 0 } })) });
  }
  // על הגרף: מיקום כל נקודה (ביחידות של הפרופיל)
  const storyMarks = () => (story && prof && route?.total ? story.pts.map((p, i) => ({ d: (p.at * prof.total) / route.total, n: p.n, sel: i === story.sel, done: storyDone(i) })) : null);
  // הנקודה הבאה בניווט – הראשונה שעוד לפניך (או שאתה בה)
  function storyNext() {
    if (!story || !active?.nav || prevAlong == null) return null;
    const i = story.pts.findIndex((p) => p.at >= prevAlong - 40);
    return i < 0 ? null : { i, d: Math.max(0, story.pts[i].at - prevAlong) };
  }
  // ✦ בשורת האייקונים (רק במסלול סיפור; הספר פתוח – ירוק; בנקודה – ירוק ופועם); בניווט – הנקודה הבאה בקצה השורה, במקום הקצב
  function renderStoryBtn() {
    // השברונים בראש הספר – לאן יש עוד עמוד (v347, "שברון מעל הדף שמצביע לכיוון שבו יש המשך")
    if (pageI != null) { $('ss-prev').hidden = pageI <= pgMin(); $('ss-nxt').hidden = pageI >= pgMax(); }
    const b = $('st-chip'), nb = $('st-next');
    b.hidden = !story;
    const nx = story && active?.nav && storyNext();
    const here = !!(nx && nx.d <= 40);
    b.classList.toggle('here', here);
    b.classList.toggle('on', !!story && sheetOpen() && pageI !== PREP);
    nb.hidden = !nx;
    nb.classList.toggle('here', here);
    if (nx) $('st-name').textContent = `✦ ${story.pts[nx.i].name} · ${here ? Tx('כאן') : Geo.fmtDist(nx.d)}`;
    if (nx) $('ri-pace').hidden = true;
  }
  // בניווט: הגעת לנקודה (עד 40 מ') – רטט קצר, והכפתור מודגש (לא נפתח שום דבר מעל הניווט)
  function storyArrive(pos) {
    if (!story || !active?.nav) return;
    const i = story.pts.findIndex((p, k) => !story.seen.has(k) && Geo.haversine(p.coord, pos) < 40);
    if (i < 0) return;
    story.seen.add(i);
    try { navigator.vibrate?.(60); } catch { /* ignore */ }
    drawStory();
  }
  // ✦ – הספר (נגיעה שוב / "חזור" – נסגר); הנקודה הבאה (בניווט) – הספר בפרק שלה. הספר לא מתחיל ניווט – זה ▶
  $('st-chip').addEventListener('click', () => {
    if (!story) return;
    if (sheetOpen()) return pageI === PREP ? showPage(storyPage(), 1) : closeSheet();
    openSheet(sheetPage());
  });
  $('st-next').addEventListener('click', () => { const nx = storyNext(); if (nx) openSheet(nx.i); });
  // השברונים לא תופסים נגיעות (כדי שהחלקה שמתחילה עליהם תדפדף) – נגיעה ברצועה שבצד, סביב השברון, היא נגיעה בו
  function arrowAt(x, y) {
    for (const [id, d] of [['ss-nxt', 1], ['ss-prev', -1]]) {
      const el = $(id);
      if (el.hidden) continue;
      const r = el.getBoundingClientRect(), cy = r.top + r.height / 2, left = r.left < innerWidth / 2;
      if (Math.abs(y - cy) <= 40 && (left ? x <= r.left + 30 : x >= r.right - 30)) return d;
    }
    return 0;
  }

  // התמונות של נקודה: מהתגית שלה, ואם מעטות – מהסביבה (ויקישיתוף, רק עם רשת)
  // המועמדות: התגית של הנקודה, ואם מעט – מהסביבה בוויקישיתוף
  async function storyPhotos(p) {
    // רשימה שנבחרה בעין (v315 – "תמונות של המקום עצמו": בלי אנשים, תמונות פרטיות וחרקים) – רק היא, בלי תמונות מהסביבה
    if (Array.isArray(p.pics)) return p.pics.map((t) => 'https://commons.wikimedia.org/wiki/Special:FilePath/' + encodeURIComponent(t.replace(/ /g, '_')));
    let list = [];
    if (p.ph) try { list = await photoUrls(p.ph); } catch { /* ignore */ }
    if (list.length < 3) try { list = [...list, ...(await nearbyPhotos({ lng: p.coord[0], lat: p.coord[1] }))]; } catch { /* ignore */ }
    const seen = new Set();
    return list.filter((u) => u && !u.startsWith('video:') && !seen.has(photoKey(u)) && seen.add(photoKey(u))).slice(0, 14);
  }
  // ---------- תמונות הסיפור: יורדות מראש ונשמרות בטלפון (אופליין) ----------
  // כל הסיפור בבת אחת, כשיש רשת – בפתיחת המסלול, וגם ברקע לכל מסלול סיפור ברשימה. IndexedDB: sph:<מפתח> =
  // { pts: { <נקודה>: { hs, blobs } } }. כפולות – לפי התוכן ולא לפי שם הקובץ (אותה תמונה מועלית לוויקישיתוף בכמה שמות):
  // sha1 זהה, או טביעה חזותית (dHash) קרובה – גם לתמונות של נקודות קודמות בסיפור
  const PH_W = 1024, PH_MAX = 6, PH_NEAR = 10;
  const strHash = (t) => { let h = 2166136261; for (let k = 0; k < t.length; k++) h = Math.imul(h ^ t.charCodeAt(k), 16777619); return (h >>> 0).toString(36); };
  const storyKey = (sp, v) => `sph:${v || 1}:${strHash(sp.map((p) => p.name + p.coord.join()).join('|'))}`;
  const ptKey = (p) => p.name + '|' + p.coord.join();
  const normT = (t) => t.replace(/^(File|קובץ):/i, '').replace(/_/g, ' ').toLowerCase();
  // קובץ בוויקישיתוף מתוך הכתובת (Special:FilePath או upload…/commons/…); אחרת – הכתובת עצמה
  function commonsTitle(u) {
    let m = /commons\.wikimedia\.org\/wiki\/Special:FilePath\/([^?#]+)/i.exec(u);
    if (!m) m = /upload\.wikimedia\.org\/wikipedia\/commons\/(?:thumb\/)?[0-9a-f]\/[0-9a-f]{2}\/([^/?#]+)/i.exec(u);
    return m ? decodeURIComponent(m[1]).replace(/_/g, ' ') : null;
  }
  async function dHash(blob) {
    const bm = await createImageBitmap(blob, { resizeWidth: 9, resizeHeight: 8, resizeQuality: 'high' });
    const c = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(9, 8) : Object.assign(document.createElement('canvas'), { width: 9, height: 8 });
    const x = c.getContext('2d', { willReadFrequently: true });
    x.drawImage(bm, 0, 0); bm.close?.();
    const d = x.getImageData(0, 0, 9, 8).data, L = (i) => d[i] * 0.3 + d[i + 1] * 0.59 + d[i + 2] * 0.11;
    let h = '';
    for (let y = 0; y < 8; y++) for (let k = 0; k < 8; k++) h += L((y * 9 + k) * 4) > L((y * 9 + k + 1) * 4) ? '1' : '0';
    return h;
  }
  const ham = (a, b) => { let n = 0; for (let k = 0; k < a.length; k++) n += a[k] !== b[k]; return n; };
  async function fetchPics(p, prevHs, prevSh) {
    const cand = await storyPhotos(p);
    const titles = [...new Set(cand.map(commonsTitle).filter(Boolean))];
    const info = new Map();
    if (titles.length) {
      const j = await getJson('https://commons.wikimedia.org/w/api.php?action=query&prop=imageinfo&iiprop=url|sha1&format=json&origin=*'
        + `&iiurlwidth=${PH_W}&titles=` + encodeURIComponent(titles.map((t) => 'File:' + t).join('|')));
      for (const pg of Object.values(j.query?.pages || {})) if (pg.imageinfo?.[0]) info.set(normT(pg.title), pg.imageinfo[0]);
    }
    const items = cand.map((u) => { const t = commonsTitle(u), ii = t && info.get(normT(t)); return t ? ii && { u: ii.thumburl || ii.url, sha: ii.sha1 } : { u }; }).filter(Boolean);
    const out = { hs: [], sh: [], blobs: [] };
    let got = 0;
    for (const it of items) {
      if (out.blobs.length >= PH_MAX) break;
      if (it.sha && (prevSh.has(it.sha) || out.sh.includes(it.sha))) continue; // כבר יש – בלי להוריד שוב
      try {
        const r = await fetch(it.u);
        if (!r.ok) continue;
        const blob = await r.blob();
        got++;
        if (!/^image\//.test(blob.type)) continue;
        const h = await dHash(blob);
        if (prevHs.some((x) => ham(x, h) <= PH_NEAR) || out.hs.some((x) => ham(x, h) <= PH_NEAR)) continue;
        if (it.sha) out.sh.push(it.sha);
        out.hs.push(h); out.blobs.push(blob);
      } catch { /* תמונה שלא ירדה – מדלגים */ }
    }
    if (!got && items.some((it) => !it.sha || !prevSh.has(it.sha))) throw new Error('no photos'); // שום הורדה לא הצליחה – לא נשמר ריק, ננסה שוב
    return out;
  }
  // לכל סיפור: הבטחה לכל נקודה (רשימת כתובות blob:), לפי הסדר – הכפולות נבדקות מול הנקודות שלפניה
  const picsState = new Map();
  function prepStory(sp, v) {
    const key = storyKey(sp, v);
    let st = picsState.get(key);
    if (st && !(st.missing && st.done && navigator.onLine)) return st;
    const res = new Map(sp.map((p) => { let ok; const pr = new Promise((r) => (ok = r)); return [ptKey(p), { pr, ok }]; }));
    st = { key, pr: new Map([...res].map(([k, x]) => [k, x.pr])), missing: false, done: false };
    picsState.set(key, st);
    (async () => {
      const rec = (await db.get(key).catch(() => null)) || { pts: {} };
      const hs = [], sh = new Set();
      for (const p of sp) {
        const k = ptKey(p);
        let e = rec.pts[k];
        if (!e && navigator.onLine) {
          e = await fetchPics(p, hs, sh).catch(() => null);
          if (e) { rec.pts[k] = e; await db.set(key, rec).catch(() => {}); }
        }
        if (!e) st.missing = true; else { hs.push(...e.hs); (e.sh || []).forEach((x) => sh.add(x)); }
        res.get(k).ok(e ? e.blobs.map((b) => URL.createObjectURL(b)) : []);
      }
      st.done = true;
    })();
    return st;
  }
  const storyPics = (p) => prepStory(story.sp, story.v).pr.get(ptKey(p)) || Promise.resolve([]);
  // תמונות של סיפורים שכבר לא ברשימה – נמחקות
  async function storyGc() {
    const keep = new Set((await libLoad()).filter((r) => r.story?.points?.length).map((r) => storyKey(r.story.points, r.story.v)));
    if (active?.story?.points?.length) keep.add(storyKey(active.story.points, active.story.v));
    for (const k of await db.keys('sph:')) if (!keep.has(k)) db.del(k).catch(() => {});
    const keepSp = new Set([...(await libLoad()), active].flatMap((r) => spUrls(r?.story)).map(spKey));
    for (const k of await db.keys('spi:')) if (!keepSp.has(k)) db.del(k).catch(() => {});
    // תמונות המצלמה (cam:) של מסלולים שנמחקו – גם הן (v374, "אין צורך להחזיק את ההיסטוריה/תמונות/מידע של המסלולים שנמחקו")
    const libRaw = await db.get('library').catch(() => undefined); if (libRaw === undefined) return; // לא נקרא – לא מוחקים תמונות
    const ids = new Set((libRaw || []).map((r) => r.id)); if (active) { ids.add(active.id); if (active.libId != null) ids.add(active.libId); }
    window.Cam?.gc(ids).catch(() => {});
  }
  // תמונות המינים (טבע, v317) – קטנות (~240), נשמרות בטלפון: spi:<hash של הכתובת>
  const spKey = (u) => 'spi:' + strHash(u);
  const spUrls = (st) => [...(st?.species || []), ...(st?.points || []).flatMap((p) => p.species || [])].map((x) => x.img).filter(Boolean);
  const spMem = new Map();
  function spImg(u) {
    if (!spMem.has(u)) spMem.set(u, (async () => {
      let b = await db.get(spKey(u)).catch(() => null);
      if (!b && navigator.onLine) {
        const r = await fetch(u).catch(() => null);
        if (r?.ok) { b = await r.blob(); if (/^image\//.test(b.type)) db.set(spKey(u), b).catch(() => {}); else b = null; }
      }
      if (!b) { spMem.delete(u); return null; }
      return URL.createObjectURL(b);
    })());
    return spMem.get(u);
  }
  async function prepSpecies(st) { for (const u of spUrls(st)) await spImg(u); }
  // ברקע, כשיש רשת: כל מסלולי הסיפור שברשימה (כך שהתמונות כבר בטלפון לפני שיוצאים)
  async function prefetchStories() {
    if (!navigator.onLine || navigator.connection?.saveData) return;
    for (const r of await libLoad()) if (r.story?.points?.length) { prepStory(r.story.points, r.story.v); prepSpecies(r.story).catch(() => {}); }
  }
  // עלייה/ירידה וגובה – מהפרופיל של המסלול (כשיש)
  const profD = (at) => (prof && route?.total ? (at * prof.total) / route.total : null);
  function storyEle(p) { const d = profD(p.at); return d == null ? null : Math.round(eleAt(prof, d)); }

  // ---------- הגיליון: עמוד לכל נקודה, דפדוף בהחלקה ----------
  const sheet = $('story-sheet'), sPages = sheet.querySelector('.ss-pages'), sNote = sheet.querySelector('.ss-note');
  const sheetOpen = () => !sheet.hidden;
  let sheetFollow = false; // בניווט: המעקב אחרי המיקום מושהה בזמן הקריאה, וחוזר בסגירה
  let pageI = null; // העמוד הפתוח: PREP (-1) – "לפני היציאה", 0… – נקודות הסיפור
  const pgMin = () => (hasPrep() ? PREP : 0), pgMax = () => (story ? story.pts.length - 1 : PREP);
  const rtl = () => getComputedStyle(document.documentElement).direction === 'rtl';
  const sec = (title, inner) => `<section><h4>${title}</h4>${inner}</section>`;
  // פרק עם שכבות: הפסקה הראשונה תמיד גלויה, השאר מאחורי "להרחבה", ובסוף הטקסט המורחב "לצמצום" (v315).
  // מה שנפתח נשאר פתוח גם בעמודים הבאים (מי שפתח גיאולוגיה בנקודה 1 רוצה אותה גם ב-2)
  const ssOpen = new Set();
  const CHEV = (up) => `<svg viewBox="0 0 12 12" aria-hidden="true"><path d="${up ? 'M2.5 7.5 6 4l3.5 3.5' : 'M2.5 4.5 6 8l3.5-3.5'}"/></svg>`;
  // v317: "הרחב"/"צמצם" (פעם "להרחבה"/"לצמצום"); `more` – תוכן נוסף בחלק המורחב (רשימת המינים בטבע)
  function xsec(k, title, text, more = '') {
    const ps = String(text || '').split(/\n\s*\n/).map((x) => x.trim()).filter(Boolean);
    if (!ps.length && !more) return '';
    const P = (x) => `<p>${esc(x)}</p>`;
    if (ps.length <= 1 && !more) return sec(title, P(ps[0]));
    const on = ssOpen.has(k);
    return `<section class="ss-x${on ? ' open' : ''}" data-k="${k}"><h4>${title}</h4>${ps.length ? P(ps[0]) : ''}<div class="ss-more"><div>${ps.slice(1).map(P).join('')}${more}`
      + Tx`<button class="ss-tg ss-less">צמצם ${CHEV(true)}</button></div></div><button class="ss-tg ss-exp">הרחב ${CHEV(false)}</button></section>`;
  }
  // טבע (v317): מינים שאפשר לפגוש במסלול – תמונה קטנה, שם, משפט (כולל העונה), וקישור; התמונות נשמרות בטלפון (spImg)
  function speciesHtml(list) {
    if (!list?.length) return '';
    return '<ul class="ss-sp">' + list.map((x) => `<li><a href="${esc(x.u)}" target="_blank" rel="noopener"><img data-sp="${esc(x.img)}" alt="">`
      + `<span><b>${esc(x.n)}</b>${x.t ? `<span class="ss-sp-t">${esc(x.t)}</span>` : ''}${x.by ? `<small>${esc(x.by)}</small>` : ''}</span></a></li>`).join('') + '</ul>'
      + (list.some((x) => /inaturalist/.test(x.img || '')) ? Tx('<p class="ss-sp-src">העונות והתמונות – לפי תצפיות מאומתות ב-iNaturalist</p>') : '');
  }
  // איפה מחנים (v312, "בסיפור הדרך צריך להבין איפה מחנים את הרכב בכדי להתחיל") – בעמוד הראשון: שם החניה, איך מגיעים,
  // כמה הולכים ממנה להתחלה (כשרחוק), וכפתור ניווט אליה (גוגל מפות – פותח את אפליקציית הניווט)
  // באנדרואיד – geo: (הטלפון שואל באיזו אפליקציה: גוגל מפות, Waze…); אחרת – גוגל מפות באתר
  function driveUrl(pk) {
    const [lon, lat] = pk.coord;
    return isAndroid() ? `geo:${lat},${lon}?q=${lat},${lon}(${encodeURIComponent((pk.name || '').replace(/[()]/g, ''))})`
      : `https://www.google.com/maps/dir/?api=1&destination=${lat},${lon}`;
  }
  // לאן נוסעים: החניה של הסיפור, ובלי חניה – תחילת המסלול
  function isAndroid() { return /Android/i.test(navigator.userAgent); }
  function driveTarget() { return story?.park || (route?.pts?.length ? { coord: route.pts[0], name: '' } : null); }
  function parkHtml(pk) {
    const d = route?.pts?.length ? Geo.haversine(pk.coord, route.pts[0]) : 0;
    const walk = d > 120 ? Tx`<p class="ss-pk-walk">${Geo.fmtDist(d)} הליכה מהחניה לתחילת המסלול</p>` : '';
    const url = driveUrl(pk), android = isAndroid();
    return Tx`<section class="ss-park"><h4>הגעה</h4>${pk.name ? `<p><b>${esc(pk.name)}</b>${pk.note ? ' · ' + esc(pk.note) : ''}</p>` : ''}${walk}
      <a class="ss-go" href="${url}"${android ? '' : ' target="_blank" rel="noopener"'}>${PARK_NAV_SVG}${pk.name ? Tx('ניווט לחניה') : Tx('ניווט לתחילת המסלול')}</a></section>`;
  }
  // "הגעה" בעמוד "לפני היציאה": החניה של הסיפור, ובמסלול אחר – ניווט לתחילת המסלול
  function arriveHtml() {
    const go = story ? Tx`<button class="pp-story">${STORY_SVG}סיפור המסלול</button>` : '';
    if (story?.park) return parkHtml(story.park) + go;
    return (route?.pts?.length ? parkHtml({ coord: route.pts[0], name: '' }) : '') + go;
  }
  function chapterHtml(p, i) {
    const ele = storyEle(p);
    const meta = [Tx`${p.n} מתוך ${story.pts.length}`, p.at < 50 ? Tx('נקודת ההתחלה') : Geo.fmtDist(p.at) + Tx(' מההתחלה'), ele != null ? Tx`גובה ${ele} מ'` : ''].filter(Boolean).join(' · ');
    return `<article class="ss-ch" data-i="${i}"><div class="ss-hero" hidden><div class="ss-gal"></div><div class="ss-dots"></div></div>
      <header><div class="ss-tt"><span class="ss-n">${p.n}</span><h3>${esc(p.name)}</h3></div>${
        window.Cam?.on() ? Tx`<button type="button" class="ss-cam" aria-label="צילום לנקודה הזו">${Cam.CAM_SVG}</button>` : ''}</header>
      <div class="ss-meta">${meta}</div>
      ${i === 0 && story.park && !hasPrep() ? parkHtml(story.park) : ''}<div class="ss-body">${p.teaser ? `<p class="ss-teaser">${esc(p.teaser)}</p>` : ''}${p.story ? `<p>${esc(p.story)}</p>` : ''}${
        p.facts?.length ? sec(Tx('מעניין לדעת'), '<ul>' + p.facts.map((f) => `<li>${esc(f)}</li>`).join('') + '</ul>') : ''}${
        xsec('geology', Tx('גיאולוגיה'), [i === 0 && story.land, p.geology].filter(Boolean).join('\n\n'))}${
        xsec('nature', Tx('טבע'), [i === 0 && story.nature, p.nature].filter(Boolean).join('\n\n'), speciesHtml([...(i === 0 ? story.species : []), ...(p.species || [])]))}${
        p.history ? xsec('history', Tx('היסטוריה'), p.history) : ''}${p.legend ? xsec('legend', Tx('אגדות ומסורות'), p.legend) : ''}${
        p.practical ? sec(Tx('מעשי'), `<p>${esc(p.practical)}</p>`) : ''}${
        p.src?.length ? Tx`<section class="ss-src"><h4>מקורות</h4>${p.src.map((x) => `<a href="${esc(x.u)}" target="_blank" rel="noopener">${esc(x.t)}</a>`).join('')}</section>` : ''}</div>
      </article>`;
  }
  // הגלריה בראש העמוד: החלקה לצדדים, נקודות קטנות למטה; נגיעה – חלון התמונות
  function loadHero(ch) {
    const i = +ch.dataset.i, p = story?.pts[i];
    if (!p) return;
    storyPics(p).then((list) => {
      if (!list.length || !ch.isConnected) return;
      const hero = ch.querySelector('.ss-hero'), gal = hero.querySelector('.ss-gal'), dots = hero.querySelector('.ss-dots');
      const first = new Image();
      first.onload = () => { if (ch.isConnected) hero.hidden = false; };
      gal.replaceChildren(...list.map((u, k) => {
        const img = k ? Object.assign(new Image(), { loading: 'lazy' }) : first;
        img.src = u; img.alt = '';
        img.onclick = () => showPhoto(null, p.name, [...list.slice(k), ...list.slice(0, k)]);
        return img;
      }));
      dots.replaceChildren(...(list.length > 1 ? list.map((_, k) => Object.assign(document.createElement('i'), { className: k ? '' : 'on' })) : []));
      gal.addEventListener('scroll', () => {
        const k = Math.round(Math.abs(gal.scrollLeft) / (gal.clientWidth || 1)); // RTL: scrollLeft שלילי
        dots.querySelectorAll('i').forEach((d, j) => d.classList.toggle('on', j === k));
      }, { passive: true });
    });
  }
  function setSel(i) {
    if (i === PREP) i = -1;
    if (!story || story.sel === i) return;
    story.sel = i; drawStory(); renderRouteInfo();
  }
  function makePage(i) {
    const pg = document.createElement('div');
    pg.className = 'ss-page';
    if (i === PREP) { pg.innerHTML = prepHtml(); return pg; }
    pg.innerHTML = chapterHtml(story.pts[i], i);
    loadHero(pg.firstElementChild);
    pg.querySelectorAll('img[data-sp]').forEach((im) => spImg(im.dataset.sp).then((u) => { if (u) im.src = u; else im.remove(); }));
    return pg;
  }
  // מעבר לעמוד i; dir: 1 – הבא, -1 – הקודם, 0 – בלי הנפשה. בעברית העמוד הבא נכנס משמאל והנוכחי יוצא ימינה (כמו האצבע)
  function showPage(i, dir = 0) {
    if (i < pgMin() || i > pgMax()) return;
    const old = sPages.querySelector('.ss-page:not(.out)');
    const nu = makePage(i);
    sPages.appendChild(nu);
    pageI = i; setSel(i); renderStoryBtn();
    if (!dir || !old) { old?.remove(); return; }
    const sgn = (rtl() ? 1 : -1) * dir; // לאן זז התוכן: 1 – ימינה
    nu.style.transform = `translateX(${-sgn * 100}%)`;
    old.classList.add('out');
    requestAnimationFrame(() => requestAnimationFrame(() => {
      for (const x of [nu, old]) x.style.transition = 'transform .3s cubic-bezier(.22,1,.36,1)';
      nu.style.transform = 'translateX(0)';
      old.style.transform = `translateX(${sgn * 100}%)`;
    }));
    setTimeout(() => old.remove(), 340);
  }
  // החלקה לצד – דפדוף, מכל מקום בעמוד (v347, "כולל מעל לינקים"): העמוד זז עם האצבע והעמוד השכן נכנס מהצד;
  // גלילה למעלה/למטה – הדפדפן (touch-action: pan-y). נגיעה (פחות מ-10 פיקסלים) – הקישור/הכפתור עובד; מ-10 לרוחב –
  // החלקה, והלחיצה שאחריה מבוטלת. בגלריה: כל עוד יש תמונה לאותו כיוון – מחליפים תמונה (ב-JS, צמוד לאצבע);
  // בתמונה האחרונה/הראשונה – העמוד מתחלף.
  { let g = null, gx = null, noClick = 0;
    const ease = 'transform .28s cubic-bezier(.22,1,.36,1)';
    const galRange = (gal) => { const m = Math.max(0, gal.scrollWidth - gal.clientWidth); return rtl() ? [-m, 0] : [0, m]; };
    sPages.addEventListener('pointerdown', (e) => {
      const pg = e.target.closest('.ss-page');
      if (pg && !pg.classList.contains('out') && !sPages.querySelector('.ss-page.out')) g = { x: e.clientX, y: e.clientY, t: e.timeStamp, pg, h: false, id: e.pointerId, to: null, nb: null, gal: e.target.closest('.ss-gal') };
    });
    sPages.addEventListener('pointermove', (e) => {
      if (gx && e.pointerId === gx.id) {
        const [lo, hi] = galRange(gx.gal);
        gx.gal.scrollLeft = Math.min(hi, Math.max(lo, gx.s0 - (e.clientX - gx.x)));
        return;
      }
      if (!g || e.pointerId !== g.id) return;
      const dx = e.clientX - g.x, dy = e.clientY - g.y;
      if (!g.h) {
        if (Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy) * 1.3) {
          g.h = true; try { sPages.setPointerCapture(e.pointerId); } catch { /* ignore */ }
          if (g.gal) {
            const [lo, hi] = galRange(g.gal), s0 = g.gal.scrollLeft, want = s0 - dx;
            if ((want > s0 && s0 < hi - 2) || (want < s0 && s0 > lo + 2)) {
              gx = { gal: g.gal, s0, x: g.x, id: g.id, t: g.t };
              g.gal.style.scrollSnapType = 'none';
              g = null; return;
            }
          }
        } else { if (Math.abs(dy) > 10) g = null; return; }
      }
      const W = sPages.clientWidth, next = rtl() ? dx > 0 : dx < 0, to = pageI + (next ? 1 : -1);
      const can = to >= pgMin() && to <= pgMax();
      if (g.to !== to) { g.nb?.remove(); g.nb = null; g.to = to; if (can) { g.nb = makePage(to); g.nb.style.transition = 'none'; sPages.appendChild(g.nb); } }
      g.pg.style.transition = 'none';
      g.pg.style.transform = `translateX(${can ? dx : dx * 0.25}px)`;
      if (g.nb) g.nb.style.transform = `translateX(${dx - Math.sign(dx) * W}px)`;
    });
    const end = (e) => {
      if (gx && e.pointerId === gx.id) {
        // הגלריה: לתמונה הקרובה, או לבאה/לקודמת במשיכה מהירה
        const { gal, s0 } = gx, W = gal.clientWidth || 1, v = (e.clientX - gx.x) / Math.max(1, e.timeStamp - gx.t);
        gx = null; noClick = e.timeStamp;
        let k = Math.abs(gal.scrollLeft) / W, k0 = Math.round(Math.abs(s0) / W);
        k = Math.abs(v) > 0.4 ? k0 + Math.sign(Math.abs(gal.scrollLeft) - Math.abs(s0)) : Math.round(k);
        const [lo, hi] = galRange(gal);
        const left = Math.min(hi, Math.max(lo, (rtl() ? -1 : 1) * k * W));
        gal.scrollTo({ left, behavior: 'smooth' });
        setTimeout(() => { gal.style.scrollSnapType = ''; }, 400);
        return;
      }
      if (!g || e.pointerId !== g.id) return;
      const st = g; g = null;
      if (!st.h) return;
      noClick = e.timeStamp;
      const W = sPages.clientWidth, dx = e.clientX - st.x, v = dx / Math.max(1, e.timeStamp - st.t);
      const ok = e.type === 'pointerup' && st.nb && (Math.abs(dx) > 70 || Math.abs(v) > 0.5);
      st.pg.style.transition = ease;
      if (st.nb) st.nb.style.transition = ease;
      if (ok) {
        // העמוד הבא נכנס, הנוכחי יוצא לצד
        st.pg.classList.add('out');
        st.pg.style.transform = `translateX(${Math.sign(dx) * W}px)`;
        st.nb.style.transform = 'translateX(0)';
        pageI = st.to; setSel(st.to); renderStoryBtn();
        setTimeout(() => st.pg.remove(), 300);
      } else {
        st.pg.style.transform = 'translateX(0)';
        if (st.nb) { st.nb.style.transform = `translateX(${-Math.sign(dx) * W}px)`; setTimeout(() => st.nb.remove(), 300); }
      }
    };
    sPages.addEventListener('pointerup', end); sPages.addEventListener('pointercancel', end);
    // לחיצה שאחרי החלקה – לא נחשבת (לא פותחת קישור, תמונה או כפתור)
    sPages.addEventListener('click', (e) => {
      if (noClick && e.timeStamp - noClick < 500) { e.preventDefault(); e.stopPropagation(); noClick = 0; return; }
      noClick = 0;
      const d = arrowAt(e.clientX, e.clientY);
      if (d && pageI != null) { e.preventDefault(); e.stopPropagation(); showPage(pageI + d, d); }
    }, true);
    sPages.addEventListener('dragstart', (e) => e.preventDefault());
    sPages.addEventListener('click', (e) => {
      if (e.target.closest('button.pp-story')) return showPage(0, 1);
      if (e.target.closest('button.ss-cam')) return openCam(+e.target.closest('.ss-ch').dataset.i);
      const tg = e.target.closest('button.ss-tg');
      if (!tg) return;
      const x = tg.closest('.ss-x'), pg = tg.closest('.ss-page'), open = tg.classList.contains('ss-exp');
      x.classList.toggle('open', open);
      if (open) ssOpen.add(x.dataset.k); else ssOpen.delete(x.dataset.k);
      // סגירה מהסוף: אם ראש הפרק כבר מעל המסך – גוללים אליו, כדי לא "ללכת לאיבוד" כשהטקסט מתקפל
      if (!open && pg) {
        const top = x.getBoundingClientRect().top - pg.getBoundingClientRect().top;
        if (top < 0) pg.scrollTo({ top: pg.scrollTop + top - 8, behavior: 'smooth' });
      }
    });
  }
  // הספר והדוק – נדנדה אחת: כשהספר מתארך הדוק מתקצר (הנתונים והגרף מתקפלים – נשארים השם והאייקונים), והפוך.
  // מצב אחד, p (0 = הספר פתוח, 1 = סגור), מניע את שניהם באותו פריים: גובה החלק שמתקפל בדוק (`#r-info`) וה"חלון"
  // (clip-path) של הספר, שהקצה התחתון שלו צמוד תמיד לראש הדוק (8 פיקסלים מעליו). הגבהים הסופיים ידועים מראש:
  // הספר כבר בגודל הסופי (מעל הדוק המקופל), ורק נחשף. בפתיחה/סגירה – p רץ ב-rAF ב"התחלה מהירה, סיום רך מאוד";
  // במשיכה – p לפי האצבע (מהידית של הספר: האצבע מחזיקה את ראש הספר; מהדוק: את ראש הדוק).
  // (פעם: הספר נפתח מעל הדוק המלא והדוק לא זז; ולפני כן כיסה אותו)
  const SHEET_EASE = 'cubic-bezier(.16, 1, .3, 1)';
  const bezier = (x1, y1, x2, y2) => {
    const cx = 3 * x1, bx = 3 * (x2 - x1) - cx, ax = 1 - cx - bx, cy = 3 * y1, by = 3 * (y2 - y1) - cy, ay = 1 - cy - by;
    const X = (t) => ((ax * t + bx) * t + cx) * t, Y = (t) => ((ay * t + by) * t + cy) * t;
    return (x) => {
      if (x <= 0) return 0; if (x >= 1) return 1;
      let lo = 0, hi = 1, t = x;
      for (let i = 0; i < 24; i++) { const v = X(t); if (Math.abs(v - x) < 1e-5) break; if (v < x) lo = t; else hi = t; t = (lo + hi) / 2; }
      return Y(t);
    };
  };
  const sheetEase = bezier(.16, 1, .3, 1);
  const rInfo = $('r-info'), sGrip = sheet.querySelector('.ss-grip');
  const bk = { p: 1, sT: 0, sB: 0, Hc: 0, rad: 0, raf: 0 };
  // מודדים כשהספר עוד סגור (p = 1, הדוק מלא) או פתוח (p = 0) – מה שמתקפל = כל הגובה של #r-info
  function bookMeasure() {
    bk.Hc = rInfo.scrollHeight;
    const H1 = dockEl.offsetHeight - rInfo.offsetHeight; // הדוק המקופל
    sheet.style.bottom = `calc(var(--dock-gap) + ${H1 + 8}px)`;
    const sr = sheet.getBoundingClientRect();
    sheet.style.borderRadius = ''; bk.sT = sr.top; bk.sB = sr.bottom; bk.rad = parseFloat(getComputedStyle(sheet).borderTopLeftRadius) || 0;
  }
  function bookApply(p) {
    bk.p = p;
    const { sT, sB, Hc, rad } = bk;
    rInfo.style.height = p * Hc + 'px';
    rInfo.style.opacity = Math.min(1, p * 1.6);
    // משטח שעולה מעל הדוק (v291): הספר כולו – עם הידית והתוכן – זז למעלה עם הקצה העליון שלו, והחלק שעדיין "מתחת"
    // נחתך 8 פיקסלים מעל ראש הדוק. (פעם: התוכן עמד במקומו והחלון נפתח מעליו כמו מסכה – הידית נראתה רק בסוף,
    // והתוכן דהה פנימה; "צריך להרגיש כמו משטח שעולה למעלה בזמן שהדוק יורד")
    const sh = p * Math.max(0, sB - Hc - sT);
    sheet.style.transform = sh ? `translateY(${sh}px)` : '';
    // הפינות – גלולה שהרדיוס שלה קטן עם הגובה שנראה (v388, "שינוי רדיוס הגלולה ולא חיתוך של הרדיוס"): פעם רק החלון
    // נחתך, והפינות העליונות (ברדיוס המלא) נקטעו בקו ישר כשנראה רק פס דק מהספר
    const vis = Math.max(0, sB - sT - sh - p * Hc), r = Math.min(rad, vis / 2);
    sheet.style.borderRadius = r < rad ? r + 'px' : '';
    sheet.style.clipPath = `inset(0px 0px ${sh + p * Hc}px 0px round ${r}px)`;
  }
  // מניע את p אל היעד – רציף מהמקום שבו הוא (גם באמצע משיכה או הנפשה הפוכה)
  function bookAnim(to, done) {
    cancelAnimationFrame(bk.raf);
    const from = bk.p, dist = Math.abs(to - from);
    if (dist < 1e-3) { bookApply(to); return done?.(); }
    const dur = (to < from ? 520 : 480) * Math.max(0.45, dist);
    let t0 = null, skip = 2;
    const step = (now) => {
      // השעון מתחיל אחרי שני פריימים – אחרי בניית העמוד והציור הראשון שלו (אחרת עבודה כבדה בהתחלה "אוכלת" את
      // תחילת התנועה והיא קופצת)
      if (skip-- > 0) { bk.raf = requestAnimationFrame(step); return; }
      if (t0 == null) t0 = now;
      const k = sheetEase(Math.min(1, (now - t0) / dur));
      bookApply(from + (to - from) * k);
      if (k < 1) bk.raf = requestAnimationFrame(step); else { bk.raf = 0; done?.(); }
    };
    bk.raf = requestAnimationFrame(step);
  }
  // הכנת הספר בעמוד i, סגור (p = 1) ומוכן להיפתח – בהנפשה (openSheet) או עם האצבע (משיכה למעלה מהדוק)
  function prepSheet(i = 0) {
    sPages.replaceChildren();
    if (story) story.sel = -1;
    showPage(i);
    const wasOpen = sheetOpen() && bk.p < 1;
    sheetClosing = false;
    sheet.classList.remove('closing', 'dragging');
    Object.assign(sheet.style, { transition: 'none', top: '', left: '', right: '', transform: '' });
    sheet.hidden = false;
    document.body.classList.add('story-open');
    map.stop(); clearTimeout(farTimer); // המפה נעצרת מתחת לספר
    renderStoryBtn();
    if (!wasOpen) { bk.p = 1; bookMeasure(); bookApply(1); }
  }
  // הספר נפתח (בסוף הנפשה או משיכה): בניווט – המעקב מושהה בזמן הקריאה
  function sheetOpened() {
    if (active?.nav && follow) { sheetFollow = true; setFollow(false); }
    setTimeout(syncBack);
  }
  function openSheet(i = 0) {
    if (i === PREP ? !hasPrep() : !story) return;
    prepSheet(i);
    bookAnim(0);
    sheetOpened();
  }
  // העמוד שהספר נפתח בו (v347, "'לפני היציאה' צריך להיות הראשון"): בניווט – הנקודה הבאה; אחרת – העמוד שבו עצרת
  // (`story.lastPg`, באותה פתיחה של המסלול), ובפעם הראשונה – "לפני היציאה"
  const lastOk = (l, min) => l != null && l >= min && l <= pgMax();
  const sheetPage = () => {
    const nx = storyNext(); if (nx) return nx.i;
    if (lastOk(story.lastPg, pgMin())) return story.lastPg;
    return hasPrep() ? PREP : Math.max(0, story.sel);
  };
  // ✦ מתוך "לפני היציאה" – לסיפור עצמו: הנקודה הבאה בניווט, העמוד האחרון שנקרא, או הראשון
  const storyPage = () => { const nx = storyNext(); if (nx) return nx.i; return lastOk(story.lastPg, 0) ? story.lastPg : 0; };
  let sheetClosing = false;
  function bookReset() {
    cancelAnimationFrame(bk.raf); bk.raf = 0; bk.p = 1;
    rInfo.style.height = ''; rInfo.style.opacity = '';
    sheet.style.clipPath = ''; sheet.style.bottom = ''; sheet.style.transform = ''; sheet.style.borderRadius = '';
  }
  function closeSheet(now = false) {
    if (!sheetOpen() || (sheetClosing && !now)) return;
    const done = () => {
      sheetClosing = false;
      if (story && pageI != null) story.lastPg = pageI;
      sheet.hidden = true; sPages.replaceChildren(); pageI = null; sNote.hidden = true;
      bookReset();
      document.body.classList.remove('story-open');
      if (story) { story.sel = -1; drawStory(); renderRouteInfo(); }
      if (sheetFollow) { sheetFollow = false; if (active?.nav) setFollow(true); }
      startCamera(); checkFar();
      setTimeout(syncBack);
    };
    if (now) return done();
    sheet.classList.remove('dragging');
    $('st-chip').classList.remove('on');
    sheetClosing = true;
    bookAnim(1, done);
  }
  // משיכה: מהידית של הספר (למטה – הספר מתקצר והדוק מתארך) או מהדוק (למעלה – הדוק מתארך והספר מתקצר)
  const bookDrag = {
    s: null,
    // opening – פתיחה במשיכה למעלה מהדוק (כשהגרף כבר פתוח): האצבע מחזיקה את ראש הספר שעולה מהדוק – בדיוק ההפך מסגירה מהידית
    start(e, fromDock, opening = false) { cancelAnimationFrame(bk.raf); this.s = { y0: e.clientY, p0: bk.p, fromDock, opening, moved: opening, lastY: e.clientY, lastT: e.timeStamp, v: 0 }; },
    move(e) {
      const s = this.s; if (!s) return;
      const dy = e.clientY - s.y0;
      if (!s.moved && Math.abs(dy) < 6) return;
      s.moved = true;
      const dt = e.timeStamp - s.lastT;
      if (dt > 0) s.v = 0.7 * s.v + 0.3 * ((e.clientY - s.lastY) / dt);
      s.lastY = e.clientY; s.lastT = e.timeStamp;
      const span = s.fromDock ? -Math.max(1, bk.Hc) : Math.max(1, bk.sB - bk.Hc - bk.sT);
      bookApply(Math.max(0, Math.min(1, s.p0 + dy / span)));
    },
    end(e) {
      const s = this.s; this.s = null;
      if (!s) return;
      if (!s.moved) return closeSheet(); // נגיעה – סגירה (חזרה לניווט / לנתונים)
      const v = s.fromDock ? -s.v : s.v; // חיובי = לכיוון הסגירה
      const lim = s.opening ? 0.75 : s.fromDock ? 0.5 : 0.25; // בפתיחה – רבע מהדרך מספיק, כמו בסגירה
      if (e.type === 'pointercancel' ? s.opening : v > 0.5 || (Math.abs(v) <= 0.5 && bk.p > lim)) closeSheet();
      else { bookAnim(0); if (s.opening) sheetOpened(); }
    },
  };
  // סיבוב/שינוי גודל כשהספר פתוח – מודדים מחדש (הדוק מקופל, p = 0)
  addEventListener('resize', () => { if (sheetOpen() && !sheetClosing && !bk.raf && !bookDrag.s) { bookMeasure(); bookApply(0); } });
  sGrip.addEventListener('pointerdown', (e) => { try { sGrip.setPointerCapture(e.pointerId); } catch { /* ignore */ } bookDrag.start(e, false); });
  sGrip.addEventListener('pointermove', (e) => bookDrag.move(e));
  sGrip.addEventListener('pointerup', (e) => bookDrag.end(e)); sGrip.addEventListener('pointercancel', (e) => bookDrag.end(e));

  // נגיעה בנקודה במפה (גם בעיגול מאוחד) – הסיפור שלה, כבר בנגיעה הראשונה (v310, "רק מגע שני פותח"): לפי האצבע עצמה
  // (pointerdown/up על המפה – לא יותר מ-10 פיקסלים ו-600 מ"ש, אצבע אחת) ולא לפי ה-click של MapLibre; אזור הנגיעה – 22
  // פיקסלים לכל צד (בגודל אצבע), והנקודה הקרובה לאצבע
  const STORY_HIT = 22;
  const storyAt = (pt) => {
    if (!story || plan || !map.getLayer('story-pt')) return null;
    const fs = map.queryRenderedFeatures([[pt.x - STORY_HIT, pt.y - STORY_HIT], [pt.x + STORY_HIT, pt.y + STORY_HIT]], { layers: ['story-pt'] });
    let best = null, bd = Infinity;
    for (const f of fs) { const q = map.project(f.geometry.coordinates), d = Math.hypot(q.x - pt.x, q.y - pt.y); if (d < bd) { bd = d; best = f; } }
    return best;
  };
  const storyHit = (pt) => !!storyAt(pt);
  { const el = map.getCanvasContainer();
    let t0 = null, down = 0;
    el.addEventListener('pointerdown', (e) => { down++; t0 = down === 1 ? { x: e.clientX, y: e.clientY, t: e.timeStamp } : null; });
    const up = (e) => {
      down = Math.max(0, down - 1);
      const s0 = t0; t0 = null;
      if (e.type !== 'pointerup' || !s0 || Math.hypot(e.clientX - s0.x, e.clientY - s0.y) > 10 || e.timeStamp - s0.t > 600) return;
      const r = el.getBoundingClientRect();
      const f = storyAt({ x: s0.x - r.left, y: s0.y - r.top });
      if (!f || sheetOpen()) return;
      openSheet((f.properties.point_count ? f.properties.lo : f.properties.n) - 1);
    };
    el.addEventListener('pointerup', up); el.addEventListener('pointercancel', up);
  }
  // נגיעה קצרה במספר שעל הגרף – הסיפור של הנקודה
  { const cv = $('ri-profile');
    let t0 = null;
    cv.addEventListener('pointerdown', (e) => { t0 = { x: e.clientX, y: e.clientY, t: e.timeStamp }; });
    cv.addEventListener('pointerup', (e) => {
      const s0 = t0; t0 = null;
      if (!s0 || Math.hypot(e.clientX - s0.x, e.clientY - s0.y) > 8 || e.timeStamp - s0.t > 400) return;
      const best = storyNear(e.clientX);
      if (best >= 0) { setTimeout(() => openSheet(best), 50); }
    });
  }
  const storyFileOf = new Map(); // id של מסלול סיפור → שם הקובץ (carmel-kelah)
  const STORY_FILES = ['carmel-shokefv', 'sharon-hofhasharon', 'carmel-yagur', 'carmel-etzba', 'carmel-ofer', 'la-sandstone', 'la-solstice', 'la-escondido', 'la-switzer'];
  // מסלול בלי סיפור (v343, "תבנה את המסלולים שאוכל לראות אותם באפליקציה" – לפני שבונים סיפור): קובץ בלי `story`, עם `v`;
  // כשהסיפור נכתב – אותו id עם `story.v` גבוה יותר מחליף אותו
  // סיפורים שירדו (v338: "רכס הכורכר לשער פולג" – חצי מהדרך לצד כביש החוף): יוצאים מהרשימה, אם לא שינו אותם (גרסה 1, בלי נקודות עריכה)
  // v382: הר שוקף – "כמו חרבת רקית רק פחות מוצלח… בדרך חזור עוברים בדרך עפר לרכבים. לא טבע"
  // v385: "תמחק את כל המסלולים שלא עוברים לפחות 80% בשביל טבע צר" – 16 מסלולים (לפי `roadMix`: נשארו רק 80%+ "בטבע")
  const STORY_RETIRED = [1000013, 1000019, 1000017, 1000007, 1000001, 1000002, 1000003, 1000004, 1000005, 1000006, 1000009, 1000010, 1000011, 1000012, 1000014, 1000016, 1000018, 1000020, 1000021, 1000022];
  // הקטגוריות שהתרוקנו מזה – נמחקות, פעם אחת ורק אם ריקות (localStorage `retire385`)
  const RETIRED_CATS = ['רמות מנשה', 'יער בן שמן', 'השפלה'];
  // מסלולי סיפור בכרמל (stories/*.json) – כל אחד נכנס לרשימת המסלולים פעם אחת, בקטגוריה "הכרמל" (מחיקה – לא חוזר;
  // localStorage `story:<id>`, ולכלח – `storyDemo1` הישן); גרסה חדשה של סיפור (`story.v`) מחליפה את הישנה במסלול השמור
  // (אותו id) – בלי לגעת בקטגוריה ובסדר. כלח, שנכנס פעם בלי קטגוריה, עובר פעם אחת ל"הכרמל" (`storyCat`)
  setTimeout(() => { storyGc().catch(() => {}); prefetchStories().catch(() => {}); }, 6000);
  addEventListener('online', () => setTimeout(() => prefetchStories().catch(() => {}), 3000));
  const storiesReady = (async () => {
    const files = await Promise.all(STORY_FILES.map((f) => fetch(`stories/${f}.json`).then((r) => r.json()).catch(() => null)));
    const lib = await libLoad();
    let changed = false;
    files.forEach((j, k) => j && storyFileOf.set(j.id, STORY_FILES[k])); // לשמות התיקיות של תמונות המצלמה
    for (const j of files) {
      if (!j) continue;
      const seenKey = j.id === 1000001 ? 'storyDemo1' : 'story:' + j.id;
      const old = lib.find((r) => r.id === j.id);
      if (old) {
        if (j.id === 1000001 && !old.folder && !localStorage.getItem('storyCat')) { old.folder = j.folder; changed = true; }
        if ((old.story?.v || old.v || 1) < (j.story?.v || j.v || 1)) {
          // גם הדרך עצמה (v336, "לא שינית את היציאה לדרך בהר שוקף לחניון?" – פעם רק הסיפור התחלף, והקו והאורך נשארו הישנים);
          // נקודות העריכה הישנות (`wps`/`auto`/`lc`) כבר לא מתאימות לקו החדש – נמחקות, והעריכה תפצל אותו מחדש
          const len = j.segs.reduce((s2, sg) => s2 + sg.coords.reduce((acc, p, k) => (k ? acc + Geo.haversine(sg.coords[k - 1], p) : 0), 0), 0);
          Object.assign(old, { story: j.story, v: j.v, segs: j.segs, opts: j.opts, len, name: old.name.startsWith('דמה:') ? j.name : old.name, updated: Date.now() });
          delete old.wps; delete old.auto; delete old.lc;
          changed = true;
        }
        // v316, "אין צורך לכתוב 'הסיפור של' לפני מסלול עם מידע" – ה-✦ כבר אומר את זה; רק לשם המקורי (שם ששונה – נשאר)
        if (old.name === 'הסיפור של ' + j.name) { old.name = j.name; changed = true; }
        // המסלול הפתוח (עותק נפרד, `active`) – גם הוא (פעם נשאר "הסיפור של נחל כלח" בדוק)
        if (active && (active.libId === old.id || active.id === old.id) && (active.name !== old.name || (active.story?.v || 1) < (old.story?.v || 1))) {
          const geo = (active.story?.v || 1) < (old.story?.v || 1) && !active.nav; // בניווט – הקו לא מתחלף מתחת לרגליים
          active.name = old.name; active.story = old.story;
          if (geo) {
            Object.assign(active, { segs: old.segs, opts: old.opts, len: old.len });
            delete active.wps; delete active.auto; delete active.lc;
            setActive(active).then(() => fitRoute({ duration: 0 })).catch(() => {});
          } else {
            db.set('active', active);
            if (dockMode() === 'route') renderRouteInfo();
          }
        }
      } else if (!localStorage.getItem(seenKey)) {
        const len = j.segs.reduce((s2, sg) => s2 + sg.coords.reduce((acc, p, k) => (k ? acc + Geo.haversine(sg.coords[k - 1], p) : 0), 0), 0);
        lib.push({ ...j, len, created: Date.now(), updated: Date.now() });
        changed = true;
      }
    }
    for (let k = lib.length - 1; k >= 0; k--) {
      const r = lib[k];
      if (STORY_RETIRED.includes(r.id) && (r.story || r.v) && !r.wps && !(active && (active.libId === r.id || active.id === r.id))) { lib.splice(k, 1); changed = true; }
    }
    if (changed) await db.set('library', lib);
    if (!localStorage.getItem('retire385')) {
      const cats = await catLoad(), keepC = cats.filter((c) => !RETIRED_CATS.includes(c) || lib.some((r) => r.folder === c));
      if (keepC.length !== cats.length) { await db.set('folders', keepC); changed = true; }
      localStorage.setItem('retire385', '1');
    }
    for (const j of files) if (j) localStorage.setItem(j.id === 1000001 ? 'storyDemo1' : 'story:' + j.id, '1');
    localStorage.setItem('storyCat', '1');
    if (changed && dockMode() === 'lib') renderLibrary();
  })().catch(() => { /* ננסה בפתיחה הבאה */ });

  // ---------- הוראות דרך בניווט (v363) ----------
  // "פנה שמאלה בשביל השחור" – רק בנקודות החלטה (Turns.compute): החלפת סימון, צומת שבו הכיוון לא מובן מאליו (גם של
  // דרכי עפר לא מסומנות), חזרה באותה דרך. בדוק – במקום שם המסלול: רחוק – "ממשיכים בשביל הירוק עוד 1.2 ק"מ", קרוב –
  // חץ + סימון + "שמאלה לשביל השחור · בעוד 120 מ'"; על המפה – תג בנקודה הבאה בלבד; רטט 50 מ' לפני ובנקודה עצמה.
  // הניסוחים – נבדקו מול קורא בלי ידע מוקדם ("עוד" מול "בעוד" – הבדל מבני: "ממשיכים … עוד X" / "… · בעוד X")
  const TURN_NEAR = { walk: 150, bike: 300 }, TURN_HERE = 15;
  const MARK_NAME = { '#e0262b': 'האדום', '#1f5bd8': 'הכחול', '#16a03a': 'הירוק', '#222222': 'השחור', '#f57c00': 'הכתום',
    '#8e24aa': 'הסגול', '#e8b800': 'הצהוב', '#8d5524': 'החום', '#ffffff': 'הלבן', '#808080': 'האפור' };
  function navTurns() {
    if (!active || !route) return null;
    const g = getGraph(); // לא מוכנה – מתחילה להיבנות, ובינתיים רק החלפות הסימון
    if (turnsC && turnsC.segs === active.segs && turnsC.route === route && turnsC.g === g) return turnsC.r;
    turnsC = { segs: active.segs, route, g, r: Turns.compute(active.segs, route, g, active.story?.recolor, namedTrail) };
    return turnsC.r;
  }
  // סימון השביל כמו על הסלע – שלושה פסים מאונכים, לבן–צבע–לבן (v364, "כל סימון הצבעים מסומנים בשטח כפסים מאונכים"), או אייקון של סוג הדרך
  function kindIcon(t) {
    if (t.k === 'mark' && NAMED_TRAILS[t.n]) {
      const [a, m, z] = NAMED_TRAILS[t.n];
      return `<svg class="tk tm" viewBox="0 0 15 17" aria-hidden="true"><rect x=".6" y=".6" width="13.8" height="15.8" rx="1.6" class="tm-w"/><rect x=".6" y=".6" width="4.6" height="15.8" fill="${a}"/><rect x="5.2" y=".6" width="4.6" height="15.8" fill="${m}"/><rect x="9.8" y=".6" width="4.6" height="15.8" fill="${z}"/></svg>`;
    }
    if (t.k === 'mark' && t.c === OFF_C) t = { k: 'path' }; // שביל רשמי בלי סימון צבע בשטח – אייקון של שביל
    if (t.k === 'mark') return `<svg class="tk tm" viewBox="0 0 15 17" aria-hidden="true"><rect x=".6" y=".6" width="13.8" height="15.8" rx="1.6" class="tm-w"/><rect x="5" y=".6" width="5" height="15.8" fill="${t.c}"/></svg>`;
    const d = { track: '<path d="M5 21L14 3" stroke-dasharray="3.4 2.4"/><path d="M11 21L20 3" stroke-dasharray="0.1 2.4"/>',
      path: '<path d="M7 21L17 3" stroke-dasharray="3 2.6"/>',
      road: '<path d="M6 21L10 3M18 21L14 3"/><path d="M12 20v-2.5M12 13.3v-2.6M12 6.5V4"/>',
      street: '<path d="M6 21L10 3M18 21L14 3"/>',
      free: '<path d="M5 20c3-1 4-5 7-7.5S16 7 19 4" stroke-dasharray="0.1 3"/>' }[t.k] || '';
    return `<svg class="tk" viewBox="0 0 24 24" aria-hidden="true">${d}</svg>`;
  }
  // חץ פשוט (בלי "רגל"), מסובב לפי הזווית הכללית של הפנייה: 0 / 45 / 90 (חד – 135, חזרה – 180) (v365)
  const ROT = { straight: 0, slight: 45, turn: 90, sharp: 135, u: 180 };
  const turnArrow = (x) => {
    const dir = Turns.dirOf(x), r = dir === 'u' || dir === 'straight' ? ROT[dir] : Math.sign(x.turn) * ROT[dir];
    return `<svg class="ta" viewBox="0 0 24 24" style="transform:rotate(${r}deg)" aria-hidden="true"><path d="M12 21V3.5M5.5 10L12 3.5 18.5 10"/></svg>`;
  };
  const MARK_EN = { '#e0262b': 'red', '#1f5bd8': 'blue', '#16a03a': 'green', '#222222': 'black', '#f57c00': 'orange',
    '#8e24aa': 'purple', '#e8b800': 'yellow', '#8d5524': 'brown', '#ffffff': 'white', '#808080': 'gray' };
  const OFF_C = '#8d5524'; // שביל רשמי (v409) – החום אינו סימון בשטח: בלי צבע בהוראות
  const markName = (c) => (c === OFF_C ? (Tx.en ? 'the trail' : 'שביל') : Tx.en ? `the ${MARK_EN[c] || 'marked'} trail` : 'שביל ' + (MARK_NAME[c] || 'המסומן'));
  // שבילים ארציים עם סימון משלהם (v373, "המקטע הקצר הכתום, הוא בעצם שביל ישראל"): במפה – צבע אחד (שביל ישראל כתום,
  // שביל גולני צהוב), ובשטח – שלושה פסים; בהוראות – השם והפסים כמו על הסלע
  const NAMED_TRAILS = { 'שביל ישראל': ['#ffffff', '#1f5bd8', '#f57c00'], 'שביל גולני': ['#16a03a', '#e8b800', '#16a03a'] };
  // השם של השביל המסומן בצבע c שעובר ליד הנקודות (עד ~15 מ' מרובן), מהמפות שהורדו
  function namedTrail(c, pts) {
    if (!mapFC) return null;
    const kx = 94000, ky = 111000; // מטרים למעלה (בערך, בישראל)
    const near = (cs, p) => {
      for (let i = 1; i < cs.length; i++) {
        const a = cs[i - 1], b = cs[i], ax = (p[0] - a[0]) * kx, ay = (p[1] - a[1]) * ky, bx = (b[0] - a[0]) * kx, by = (b[1] - a[1]) * ky;
        const t = Math.max(0, Math.min(1, (ax * bx + ay * by) / (bx * bx + by * by || 1)));
        if (Math.hypot(ax - t * bx, ay - t * by) < 15) return true;
      }
      return false;
    };
    const hit = {}; // השביל מפוצל בהרבה דרכים ב-OSM – סופרים נקודות בכל הדרכים שלו יחד
    for (const f of mapFC.features) {
      const pr = f.properties;
      if (pr.k !== 'trail' || !(NAMED_TRAILS[pr.n] || (pr.of && pr.n)) || OSM.canonColor(pr.c) !== c) continue; // גם שביל רשמי עם שם (חום – לא סימון בשטח; v413)
      const ls = f.geometry.type === 'LineString' ? [f.geometry.coordinates] : f.geometry.type === 'MultiLineString' ? f.geometry.coordinates : [];
      const h = hit[pr.n] ||= new Set();
      pts.forEach((p, i) => { if (!h.has(i) && ls.some((cs) => near(cs, p))) h.add(i); });
      if (h.size >= 2) return pr.n;
    }
    return null;
  }
  // "לשביל השחור" / "בשביל השחור"
  function kindWord(t, pre) {
    if (Tx.en) { // pre: 'ב' – on, 'ל' – onto
      const on = pre === 'ל' ? 'onto ' : 'on ';
      if (t.k === 'mark') return on + (t.n ? Tx(t.n) : markName(t.c));
      return on + { track: 'the dirt road', path: pre === 'ל' ? 'an unmarked trail' : 'the trail', road: 'the road', street: 'the street' }[t.k];
    }
    if (t.k === 'mark') return pre + (t.n ? (/^[A-Za-z]/.test(t.n) ? '-' : '') + t.n : markName(t.c));
    return pre + { track: 'דרך העפר', path: pre === 'ל' ? 'שביל לא מסומן' : 'שביל', road: 'כביש', street: 'רחוב' }[t.k];
  }
  const sameKind = (a, b) => a.k === b.k && (a.k !== 'mark' || (a.c === b.c && a.n === b.n));
  function turnText(x) {
    if (Tx.en) {
      if (x.u) return 'Go back the way you came';
      const dir = Turns.dirOf(x), side = x.turn > 0 ? 'right' : 'left';
      const w = dir === 'straight' ? 'straight' : dir === 'slight' ? 'slight ' + side : dir === 'sharp' ? 'sharp ' + side : side;
      const W = w[0].toUpperCase() + w.slice(1);
      if (x.to.k === 'free') return W + ', then off-trail';
      if (sameKind(x.from, x.to)) return 'At the junction – ' + w + ' ' + kindWord(x.to, 'ב');
      return dir === 'straight' ? 'Straight, switching ' + kindWord(x.to, 'ל').replace(/^onto/, 'to') : W + ' ' + kindWord(x.to, 'ל');
    }
    if (x.u) return 'חוזרים באותה דרך';
    const dir = Turns.dirOf(x), side = x.turn > 0 ? 'ימינה' : 'שמאלה';
    const w = dir === 'straight' ? 'ישר' : dir === 'slight' ? 'קצת ' + side : dir === 'sharp' ? 'חד ' + side : side;
    if (x.to.k === 'free') return w + ', הליכה בלי שביל';
    if (sameKind(x.from, x.to)) return 'בצומת – ' + w + ' ' + kindWord(x.to, 'ב');
    return (dir === 'straight' ? 'ישר, עוברים ' : w + ' ') + kindWord(x.to, 'ל');
  }
  // השורה בדוק (בניווט, במקום השם): null – אין מה להראות (עוד לא ידוע איפה אתה במסלול)
  function turnLine() {
    if (!active?.nav || prevAlong == null) return null;
    const T = navTurns();
    if (!T) return null;
    const bike = !!active.opts?.bike;
    const i = T.list.findIndex((x) => x.at > prevAlong - TURN_HERE);
    const x = i >= 0 ? T.list[i] : null, d = x ? Math.max(0, x.at - prevAlong) : 0;
    if (x && d <= TURN_NEAR[bike ? 'bike' : 'walk'])
      return { i, x, d, html: turnArrow(x) + kindIcon(x.u ? x.from : x.to) + `<span class="tt">${turnText(x)} · ${d <= TURN_HERE ? Tx('כאן') : (Tx.en ? 'in ' : 'בעוד ') + Geo.fmtDist(Math.round(d / 10) * 10)}</span>` };
    const cur = T.kindAt(prevAlong + 1);
    const inW = cur.k === 'free' ? (Tx.en ? 'off-trail' : 'בלי שביל') : kindWord(cur, 'ב');
    if (x) return { i, x, d, html: kindIcon(cur) + (Tx.en ? `<span class="tt">Continue ${inW} for ${turnDist(d)}</span>` : `<span class="tt">ממשיכים ${inW} עוד ${turnDist(d)}</span>`) };
    const left = Math.max(0, route.total - prevAlong);
    return { i: -1, x: null, d: left, html: kindIcon(cur) + (Tx.en ? `<span class="tt">Stay ${inW} to the end · ${turnDist(left)}</span>` : `<span class="tt">עד הסוף ${inW} · ${turnDist(left)}</span>`) };
  }
  // מרחק עגול: עד ק"מ – ב-50 מ', מעבר – ספרה אחת אחרי הנקודה ("1.9 ק"מ")
  const turnDist = (d) => (d < 950 ? `${Math.round(d / 50) * 50 || 50} ${Tx.en ? 'm' : "מ'"}` : `${(Math.round(d / 100) / 10).toFixed(1)} ${Tx.en ? 'km' : 'ק"מ'}`);
  // בכל עדכון מיקום בניווט: השורה, התג על המפה והרטט
  function navTurnTick() {
    const L = active?.nav ? turnLine() : null;
    const el = $('ri-turn');
    if (el) {
      el.hidden = !L; $('ri-name').hidden = !!L;
      if (L && el.dataset.h !== L.html) { el.innerHTML = L.html; el.dataset.h = L.html; }
    }
    // התג על המפה – בנקודת ההחלטה הבאה בלבד (גם כשהיא רחוקה – רואים איפה מתחלפים)
    const x = L?.x;
    if (!x) { turnBadge?.remove(); turnBadge = null; return; }
    const html = turnArrow(x) + kindIcon(x.u ? x.from : x.to);
    if (!turnBadge) {
      const b = document.createElement('div');
      b.className = 'turn-badge';
      turnBadge = new maplibregl.Marker({ element: b, anchor: 'bottom', offset: [0, -4] }).setLngLat(x.p).addTo(map);
    }
    const b = turnBadge.getElement();
    if (b.dataset.h !== html) { b.innerHTML = html; b.dataset.h = html; }
    turnBadge.setLngLat(x.p);
    // רטט: 50 מ' לפני (שתי פעימות) ובנקודה עצמה (ארוכה) – פעם אחת לכל אחת
    if (document.hidden) return;
    for (const [k, lim, pat] of [['n', 50, [70, 80, 70]], ['h', 12, [220]]]) {
      const key = L.i + k + Math.round(x.at);
      if (L.d <= lim && !turnBuzz.has(key)) {
        turnBuzz.add(key);
        if (k === 'n' && L.d <= 12) continue; // הגעת ישר לנקודה – רק הרטט שלה
        try { navigator.vibrate?.(pat); } catch { /* ignore */ }
      }
    }
  }
  function turnsOff() {
    turnBadge?.remove(); turnBadge = null; turnBuzz.clear();
    const el = $('ri-turn');
    if (el) { el.hidden = true; $('ri-name').hidden = false; }
  }

  // ---------- מיקום ביחס למסלול ----------
  function updateStatus() {
    if (!route || route.pts.length < 2) return;
    // ההתקדמות נמדדת רק בניווט – מתחילה מהמקום שבו יצאת לדרך
    if (lastPos && active?.nav) {
      const r = Geo.locate(route, lastPos.p, prevAlong, locFrom);
      if (!locFrom || prevAlong == null || Geo.haversine(locFrom, lastPos.p) >= 4) locFrom = lastPos.p;
      prevAlong = r.along;
      setWalked(r.along);
      logPace(r.along);
      storyArrive(lastPos.p);
    }
    renderRouteInfo();
    navTurnTick();
  }

  // ---------- כפתורים ותפריט ----------
  // "כל המסלול": דלוק (כחול, כמו המיקום) כשהמפה מציגה את כל המסלול אחרי נגיעה בו; גרירה/זום ביד – כבה

  // ---------- סיבוב ומצפן ----------
  let compassMode = false;
  let devHeading = null;   // כיוון הטלפון (מצפן), מעלות מהצפון
  let gpsHeading = null;   // כיוון התנועה לפי GPS
  let lastRotate = 0;

  function updateMarkerHeading() {
    if (!marker) return;
    // החץ מראה לאן הטלפון מכוון (מצפן), ואם אין – את כיוון ההליכה
    const h = devHeading != null ? devHeading : gpsHeading;
    marker.getElement().classList.toggle('has-heading', h != null);
    // רק כשהכיוון השתנה באמת (פחות ציור)
    if (h != null && !(Math.abs(angDiff(h, updateMarkerHeading.last ?? 999)) < 2)) { updateMarkerHeading.last = h; marker.setRotation(h); }
  }
  function updateCompassIcon() {
    for (const n of document.querySelectorAll('.needle')) n.style.transform = `rotate(${-map.getBearing()}deg)`;
    $('btn-compass').classList.toggle('active', compassMode);
    $('btn-compass').classList.toggle('rotated', Math.abs(map.getBearing()) > 0.5);
    compassBtn();
  }
  // כפתור המצפן: בניווט – תמיד (v371, "נגעתי בו והוא נעלם לחלוטין": כבוי וצפון למעלה – הוסתר, ולא היה איך להדליק שוב);
  // בשאר הזמן – רק כשהמפה מסובבת או במצב מצפן
  function compassBtn() {
    $('btn-compass').classList.toggle('show', compassMode || Math.abs(map.getBearing()) > 0.5 || !!active?.nav);
  }
  map.on('rotate', updateCompassIcon);

  function onOrientation(e) {
    let h = null;
    if (e.webkitCompassHeading != null) h = e.webkitCompassHeading;
    else if (e.absolute && e.alpha != null) h = 360 - e.alpha;
    if (h == null) return;
    h = (h + (screen.orientation?.angle || 0) + 360) % 360;
    // סינון רעשי חיישן (low-pass) עם התחשבות במעבר 359→0 – לפי הזמן ולא לפי מספר האירועים: פעם 12% מהפער בכל אירוע,
    // ובטלפון שהחיישן שולח בו מעט אירועים בשנייה החץ פיגר שנייה ויותר (v372, "למה החץ מגיב לאט?"); עכשיו ~0.15 שנ'
    const now = performance.now();
    if (devHeading == null) devHeading = h;
    else { const k = 1 - Math.exp(-Math.min(500, now - (onOrientation.t || now)) / 150); devHeading = (devHeading + angDiff(h, devHeading) * k + 360) % 360; }
    onOrientation.t = now;
    if (now - lastRotate > 50) { lastRotate = now; updateMarkerHeading(); }
    if (compassMode) startCamera();
  }
  const angDiff = (a, b) => ((a - b + 540) % 360) - 180;

  // לולאת מצלמה: מזיזה את המפה בהדרגה בכל פריים (במקום קפיצות) – לסיבוב ולמעקב אחרי המיקום
  let camRaf = 0;
  let touching = false;
  const mapEl = map.getContainer();
  mapEl.addEventListener('touchstart', () => (touching = true), { passive: true });
  mapEl.addEventListener('touchend', (e) => { if (!e.touches.length) touching = false; }, { passive: true });
  // נגיעה שנקטעה (touchcancel – למשל התראה או מחווה של המערכת) – בלי זה touching נשאר true, והמפה הפסיקה להסתובב ולעקוב
  mapEl.addEventListener('touchcancel', (e) => { if (!e.touches.length) touching = false; }, { passive: true });
  // זום רחוק (עולם אחד, v410): המפה מתיישרת לצפון כשהתנועה נגמרת – רק כשאין אצבע על המסך, ואחרי רגע של שקט (v412).
  // פעם – מיד ב-moveend: הוא נורה גם כשמרימים אצבע אחת מתוך שתיים, והיישור (שעוצר את המחוות של MapLibre) רץ עם אצבע
  // על המסך – המחוות התבלבלו (אצבע אחת עשתה זום) ובטלפון המפה הפסיקה להגיב
  const FAR_FLAT = 2.6;
  let flatT = 0;
  const flatSoon = () => {
    clearTimeout(flatT);
    flatT = setTimeout(() => {
      if (touching || map.isMoving() || map.getZoom() >= FAR_FLAT || Math.abs(map.getBearing()) <= 0.5 || (compassMode && active?.nav)) return;
      map.easeTo({ bearing: 0, duration: 400 });
    }, 250);
  };
  map.on('moveend', flatSoon);
  mapEl.addEventListener('touchstart', () => clearTimeout(flatT), { passive: true });
  for (const t of ['touchend', 'touchcancel']) mapEl.addEventListener(t, (e) => { if (!e.touches.length) flatSoon(); }, { passive: true });
  // סוללה: כל תזוזה של המצלמה מציירת את כל המפה מחדש. לכן – רק כשיש סיבה, ולא יותר מ-30 פעמים בשנייה:
  // סיבוב רק כשהכיוון סטה יותר מ-2° (רעידות המצפן לא מסובבות), ואז עד שמתיישר; מעקב – רק כשהנקודה התרחקה
  // מהמרכז יותר מ-24 פיקסלים (בהליכה – פעם בחצי דקה בערך), ואז החלקה למרכז. כשאין מה להזיז – הלולאה נעצרת
  // (וחוזרת באירוע הבא של המצפן/GPS). פעם: ציור מחדש בכל רעידה של 0.15° ובכל פריים אחרי כל נקודת GPS – כמעט רציף
  const CAM_FRAME = 33, ROT_START = 2, ROT_STOP = 0.3, FOLLOW_START = 24;
  let camLast = 0, camRot = false, camChase = false;
  function startCamera() {
    if (camRaf) return;
    const wait = CAM_FRAME - (performance.now() - camLast);
    camRaf = wait > 4 ? setTimeout(() => { camRaf = requestAnimationFrame(cameraStep); }, wait) : requestAnimationFrame(cameraStep);
  }
  function cameraStep() {
    camRaf = 0;
    // הספר פתוח – המפה עומדת (בלי סיבוב ובלי מעקב); בסגירה הלולאה חוזרת (closeSheet → startCamera)
    if (sheetOpen() && !sheetClosing) return;
    if (touching || map.isEasing?.()) { if (compassMode || follow) { camLast = performance.now(); startCamera(); } return; }
    const opts = {};
    let moving = false;
    if (compassMode && devHeading != null) {
      const d = angDiff(devHeading, map.getBearing());
      if (Math.abs(d) > ROT_START) camRot = true;
      if (camRot && Math.abs(d) < ROT_STOP) camRot = false;
      if (camRot) { opts.bearing = map.getBearing() + d * 0.2; moving = true; }
    }
    if (follow && lastPos) {
      const c = map.getCenter(), q = map.project(lastPos.p), m = map.project(c);
      const off = Math.hypot(q.x - m.x, q.y - m.y);
      if (off > FOLLOW_START) camChase = true;
      if (camChase && off < 0.5) camChase = false;
      if (camChase) { const dx = lastPos.p[0] - c.lng, dy = lastPos.p[1] - c.lat; opts.center = [c.lng + dx * 0.2, c.lat + dy * 0.2]; moving = true; }
    }
    if (moving) { map.jumpTo(opts); camLast = performance.now(); startCamera(); }
  }
  // ---------- מסלול מוצג (תצוגה וניווט): המעטפת = כל המסלול ----------
  // בתוך המעטפת (מתקרבים, זזים לאורך המסלול) – אין חזרה. יוצאים ממנה (המרכז מחוץ למסלול,
  // או מתרחקים בזום מעבר לכל המסלול) – אחרי רגע בלי נגיעה המפה חוזרת ברכות לכל המסלול.
  let farTimer = 0;
  const showingRoute = () => active && !plan && dockMode() === 'route';
  function outOfEnvelope() {
    const [[w, so], [e, n]] = Geo.bounds(active.segs.flatMap((sg) => sg.coords));
    const px = Math.max((e - w) * 0.15, 0.0015), py = Math.max((n - so) * 0.15, 0.0013); // ריפוד (~150 מ' לפחות)
    const c = map.getCenter(), v = map.getBounds();
    const outside = c.lng < w - px || c.lng > e + px || c.lat < so - py || c.lat > n + py;
    const zoomedOut = (e - w) < (v.getEast() - v.getWest()) * 0.4 && (n - so) < (v.getNorth() - v.getSouth()) * 0.4;
    return outside || zoomedOut;
  }
  // בניווט: הזזת את המפה – אחרי 8 שניות בלי נגיעה היא חוזרת למיקום שלך (ולא לכל המסלול).
  // בזמן הוספת נקודה למסלול (לפני האישור) – אין חזרה בכלל, כדי שאפשר יהיה להסתכל מסביב.
  const RETURN_MS = 8000;
  // תנועה אוטומטית של המפה: מתחילה רך ונגמרת רך (ease-in-out קובי)
  const SOFT = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
  function checkFar() {
    clearTimeout(farTimer);
    if (!showingRoute() || follow || sheetOpen() || devReview) return; // במעקב – המפה ממילא עליך; הספר פתוח – המפה עומדת
    const nav = active.nav && watchId != null;
    farTimer = setTimeout(() => {
      if (!showingRoute() || follow || sheetOpen() || devReview) return;
      if (touching || map.isMoving?.()) return checkFar();
      if (nav) {
        // חזרה למיקום שמתחילה רך ונגמרת רך (ולא קפיצה מהירה בהתחלה); אחרי זה – מעקב רגיל
        if (lastPos) map.easeTo({ center: lastPos.p, duration: 1800, easing: SOFT });
        setFollow(true);
      }
      else if (outOfEnvelope()) fitRoute({ duration: 1600, easing: SOFT });
    }, nav ? RETURN_MS : 1000);
  }
  map.on('moveend', checkFar);
  mapEl.addEventListener('touchend', checkFar, { passive: true });

  let orientationOn = false;
  async function enableOrientation() {
    if (orientationOn) return true;
    // ב-iOS חובה לבקש הרשאה; באנדרואיד מנסים, ואם אין נתונים – מודיעים אחרי 2.5 שניות
    if (typeof DeviceOrientationEvent !== 'undefined' && DeviceOrientationEvent.requestPermission) {
      try { await DeviceOrientationEvent.requestPermission(); } catch { /* ignore */ }
    }
    const ev = 'ondeviceorientationabsolute' in window ? 'deviceorientationabsolute' : 'deviceorientation';
    window.addEventListener(ev, onOrientation);
    orientationOn = true;
    return true;
  }

  $('btn-compass').addEventListener('click', async () => {
    if (compassMode) {
      compassMode = false;
      map.rotateTo(0, { duration: 400 });
      toast(Tx('צפון למעלה'), 1500);
    } else if (Math.abs(map.getBearing()) > 0.5) {
      map.rotateTo(0, { duration: 400 });
    } else {
      if (!(await enableOrientation())) return toast(Tx('אין גישה למצפן של הטלפון'));
      compassMode = true;
      toast(Tx('המפה מסתובבת לפי כיוון הטלפון · הקשה נוספת: צפון למעלה'), 3500);
      setTimeout(() => devHeading == null && compassMode && toast(Tx('לא מתקבל מצפן מהטלפון')), 2500);
      startCamera();
    }
    updateCompassIcon();
    if (active?.nav) syncRotate();
  });
  // בניווט – המפה מסתובבת לפי הטלפון מההתחלה
  function navCompass() {
    enableOrientation().then((on) => { if (on && !compassMode && active?.nav) { compassMode = true; updateCompassIcon(); syncRotate(); startCamera(); } });
  }
  // סיבוב ידני בשתי אצבעות מבטל את מצב המצפן (אפשרי רק כשהמצפן כבוי – ראו syncRotate)
  map.on('rotatestart', (e) => { if (e.originalEvent && compassMode) { compassMode = false; updateCompassIcon(); } });
  // v407 ("תבטל את הגבלת הסיבוב במפה, כרגע אי אפשר לסובב"): סיבוב בשתי אצבעות – בכל מצב (שיטוט, תצוגת מסלול, תכנון,
  // ניווט); כשהמפה מסובבת – כפתור המצפן מופיע, ונגיעה בו מחזירה צפון למעלה. (פעם: רק בניווט, ובזום הרחוק – בכלל לא.)
  // מצב המצפן (המפה מסתובבת לפי הטלפון) – רק בניווט; ביציאה ממנו נכבה והמפה חוזרת לצפון.
  // כשהמצפן דולק – צביטה רק מגדילה/מקטינה: סיבוב קטן בטעות בזמן הליכה כיבה פעם את המצפן בשקט (v372)
  function syncRotate() {
    map.dragRotate.enable(); map.keyboard.enableRotation();
    if (compassMode && active?.nav) map.touchZoomRotate.disableRotation(); else map.touchZoomRotate.enableRotation();
    if (compassMode && !active?.nav) {
      compassMode = false; updateCompassIcon();
      if (Math.abs(map.getBearing()) > 0.01) map.rotateTo(0, { duration: 400 });
    }
    compassBtn();
  }
  syncRotate();

  // ---------- שכבות ----------
  const GROUPS = {
    trails: ['trail-casing', 'trail', 'trail-label'],
    paths: ['path'],
    tracks: ['track'],
    roads: ['major-casing', 'major', 'medium-casing', 'medium', 'minor-casing', 'minor', 'road-label'],
    water: ['water', 'water-label'],
    poi: [...POI_IDS, 'poi-label', 'peak'],
    bike: ['bike', 'path-bike'],
    places: ['place-minor', 'place-major', 'ov-city', 'ovh-place', 'world-city'],
    parking: PARK_IDS,
    route: ['route-casing', 'route-line', 'route-walked', 'route-ends', 'devs-line', 'wpts', 'wpts-label', 'story-park', 'story-pt', 'story-num'],
  };
  const LABELS = new Set(['trail-label', 'road-label', 'water-label', 'poi-label', 'place-minor', 'place-major', 'ov-city', 'ovh-place', 'world-city']);
  const layerPrefs = Object.assign(
 { sat: 0, labels: true, smooth: true, dimDay: 0.55, dimNight: 0.5, ...Object.fromEntries(Object.keys(GROUPS).map((g) => [g, true])) },
    (() => { try { return JSON.parse(localStorage.getItem('layers')) || {}; } catch { return {}; } })());
  layerPrefs.route = true; // המסלול תמיד מוצג (אין לו יותר תיבה בשכבות)
  // שני מתגים בסרגל הכלים שמבודדים (לא מסתירים): דרכי עפר (דרכי עפר, שבילים ואופניים) ושבילים מסומנים. שניהם כבויים –
  // מפה מלאה; אחד דלוק – רק הוא; שניהם – שניהם (ובכל מקרה שמות היישובים, המפה הכללית והמסלול נשארים)
  const ISO = { isoDirt: ['paths', 'tracks', 'bike'], isoMarked: ['trails'], isoBike: ['bike'] }; // אופניים: מסלולי אופניים ושבילים לאופניים בלבד
  delete layerPrefs.lyTrails; delete layerPrefs.lyRest; // המתגים הקודמים (הסתרה)
  for (const k of Object.keys(ISO)) layerPrefs[k] = layerPrefs[k] === true;
  const syncSets = () => {
    const any = layerPrefs.isoDirt || layerPrefs.isoMarked || layerPrefs.isoBike;
    for (const g of ['trails', 'paths', 'tracks', 'bike', 'roads', 'water', 'poi', 'parking']) layerPrefs[g] = !any;
    for (const [k, gs] of Object.entries(ISO)) if (layerPrefs[k]) for (const g of gs) layerPrefs[g] = true;
    layerPrefs.places = true;
  };
  syncSets();
  layerPrefs.labels = true;
  // תצלום אוויר: שקיפות 0–1 (סליידר). פעם היה "סוג מפה" (מפה/תצלום/טופו) ו"הסתרת שכבות" – בוטלו
  if ('base' in layerPrefs) { layerPrefs.sat = layerPrefs.base === 'sat' ? 1 : 0; delete layerPrefs.base; }
  delete layerPrefs.overlay;
  // הסליידר – לפי המטרה. בשיטוט שלושה שלבים: מפה · מפה על תצלום · רק תצלום. כשיש מסלול (תצוגה, ניווט, תכנון/עריכה)
  // נוסף שלב רביעי למעלה: המסלול על מפה מעומעמת מאוד (כהה בלילה, בהירה ביום) – כדי שהמסלול יבלוט.
  // המצב נשמר במשמעות ולא במיקום: layers.sat – התצלום (0 מפה · ½ מתחת למפה · 1 רק תצלום), layers.focus – העמעום
  // (רק כשיש מסלול). כשעוברים בין שיטוט למסלול – אותו שלב, והידית זזה מעט למקומו (פעם: ארבעה שלבים גם בשיטוט –
  // "להכהות את כל המפה בלי מסלול לא משיג כלום")
  layerPrefs.sat = 0; layerPrefs.focus = 0; // כל פתיחה – "מפה" (הערכים נשמרים רק בתוך אותה פתיחה)
  // בתוך מסלול (תצוגה/ניווט) – הסליידר לחוד, ונשמר גם בין פתיחות (v376, "בתוך מסלול מוכן, הסליידר צריך להיות בבידוד
  // על המסלול, אם משנים את המצב שלו, גם אם מכבים את האפליקציה וחוזרים אליה, הוא יישאר במצב שהיה"): ברירת המחדל –
  // השלב הראשון (המסלול על מפה מעומעמת); localStorage `routeSlider`. בשיטוט ובתכנון – כמו פעם (מתחיל ב"מפה" בכל פתיחה)
  let routeSl = { sat: 0, focus: 1 }, freeSl = { sat: 0, focus: 0 }, slInRoute = false;
  try { const v = JSON.parse(localStorage.getItem('routeSlider')); if (v && typeof v.sat === 'number') routeSl = { sat: v.sat, focus: v.focus || 0 }; } catch { /* ignore */ }
  // פתיחת מסלול (מהרשימה, או אחרי שמירה בעריכה) – תמיד מבידוד על המסלול; חזרה לאפליקציה עם מסלול פתוח – המצב האחרון
  // (v376, "מסלול מתחיל כשהסליידר בבידוד על המסלול. ואחכ, אם מזיזים אותו… האפליקציה 'זוכרת' את המצב האחרון")
  // ההתקרבות למסלול (v421, "הזום אין לא צריך להיות על 'רק מסלול' אלא על המצב שבו נמצאים באותו רגע בסליידר, רק כשממש
  // מתקרבים למסלול הנבחר, הסליידר יעבור ל'רק מסלול'"): בזמן ההתקרבות – השלב שהיה בשיטוט (מפה / מפה + לוויין / לוויין),
  // וכשהמפה כמעט ביעד (חצי זום ממנו, והמרכז קרוב) – הסליידר גולש ברכות ל"רק המסלול" (0.7 שנ', התווית על הידית מראה לאן).
  // נגיעה בסליידר בדרך – נשאר מה שבחרו. (פעם, v376–v420: "רק המסלול" מיד, כבר בתחילת ההתקרבות)
  function introSliderPrep() { routeSl = { sat: layerPrefs.sat, focus: layerPrefs.focus }; }
  function introSliderGo() {
    const mine = active;
    if (!mine) return;
    const all = (mine.segs || []).flatMap((sg) => sg.coords);
    const cam = all.length ? map.cameraForBounds(Geo.bounds(all), { padding: routePad(), maxZoom: 16 }) : null;
    let done = false;
    const go = () => {
      if (done) return;
      done = true; map.off('move', near); map.off('moveend', go); clearTimeout(t);
      if (active !== mine || !inRoute() || satDown) return;
      glideSlider(0, () => active === mine && inRoute());
    };
    const near = () => {
      if (!cam) return go();
      const c = map.project(cam.center), cv = map.getCanvas();
      if (Math.abs(map.getZoom() - cam.zoom) < 0.5 && Math.hypot(c.x - cv.clientWidth / 2, c.y - cv.clientHeight / 2) < cv.clientWidth * 0.25) go();
    };
    map.on('move', near); map.on('moveend', go);
    const t = setTimeout(go, 2500); // בלי תנועה (המסלול כבר על המסך)
  }
  function syncRouteSlider() {
    const r = !!active && !plan;
    if (r === slInRoute) return;
    if (r) { freeSl = { sat: layerPrefs.sat, focus: layerPrefs.focus }; Object.assign(layerPrefs, routeSl); }
    else { routeSl = { sat: layerPrefs.sat, focus: layerPrefs.focus }; Object.assign(layerPrefs, freeSl); }
    slInRoute = r;
    mapReady.then(applyLayers);
  }
  const FOCUS_DIM = 0.82; // השלב העליון כשיש מסלול: המפה כמעט מוסתרת
  // ערך אחד לסליידר בכל האפליקציה, נשמר (layers.sat) – בשיטוט ובתוך מסלול הידית באותו מקום, רק המשמעות משתנה
  // (פעם: בתוך מסלול ערך נפרד שהתחיל תמיד מ-0 – בוטל)
  const ROUTE_DIM = 0.35; // מסלול מוצג: המפה סביבו מעומעמת מעט (פעם – הסליידר שלט בזה: "מסלול ממוקד" 0.85 – בוטל)
  const inRoute = () => !!active && !plan;
  const fourStage = () => !!plan || !!active; // יש מסלול על המפה – ארבעה שלבים
  const clamp01 = (x) => Math.max(0, Math.min(1, x));
  // מיקום הידית (0–1) לפי המצב: בשיטוט – התצלום עצמו; עם מסלול – העמעום ב-0–⅓, והתצלום ב-⅓–1
  const sliderVal = () => (fourStage() ? (layerPrefs.sat > 0 ? 1 / 3 + (layerPrefs.sat * 2) / 3 : (1 - layerPrefs.focus) / 3) : layerPrefs.sat);
  function setSlider(p) {
    if (!fourStage()) { layerPrefs.sat = p; layerPrefs.focus = 0; return; }
    if (p >= 1 / 3) { layerPrefs.sat = clamp01((p - 1 / 3) * 1.5); layerPrefs.focus = 0; } else { layerPrefs.sat = 0; layerPrefs.focus = clamp01(1 - p * 3); }
  }
  const sliderStops = () => (fourStage() ? [0, 1 / 3, 2 / 3, 1] : [0, 0.5, 1]);
  const satParts = () => ({ under: clamp01(layerPrefs.sat * 2), over: clamp01(layerPrefs.sat * 2 - 1), focus: fourStage() ? layerPrefs.focus : 0 });
  // כמה תצלום רואים באמת (v404, "מה קורה כשאין אינטרנט ומזיזים את הסליידר ללוויין"): בלי רשת התצלום לא נטען (לא נשמר
  // בטלפון) ושכבת התצלום שקופה – לכן צבעי השמות, הזכוכית, הגבול, העמעום והמשבצות נשארים "על מפה"; חוזרת הרשת – הכול מתעדכן
  const satSeen = () => (navigator.onLine ? satParts().under : 0);
  addEventListener('online', () => mapReady.then(applyLayers));
  addEventListener('offline', () => mapReady.then(applyLayers));
  // הסתרת הרקע – ערך אחד ליום וללילה (פעם היו שניים: ממשיכים מהערך של המצב הנוכחי)
  if (layerPrefs.dim == null) layerPrefs.dim = (localStorage.getItem('theme') === 'dark' ? layerPrefs.dimNight : layerPrefs.dimDay) ?? 0.55;

  // צבעי השמות לפי הרקע: כהה בלילה או כשהסליידר כבר על התצלום (גם ביום) – טקסט בהיר וקו כהה, כמו במפות לוויין
  const LABEL_ROW = (id, prop) => LABELS_ALL.includes(id) && (prop === 'text-color' || prop === 'text-halo-color');
  let labelsDark = null;
  function applyLabels() {
    const night = document.body.classList.contains('night'), dark = night || satSeen() >= SAT_DARK;
    // הממשק לפי התמה בלבד (`html.ui-dark` = לילה; v275 החליף ביום על תצלום למראה הכהה – "לא טוב": הזכוכית הכהה כמעט
    // שקופה, ומעל מדבר בהיר הטקסט הבהיר נעלם). על תצלום – מה שמאחורי הזכוכית "נדחס" (ניגודיות נמוכה, ואז בהיר ביום /
    // כהה בלילה – משתני `--g-filter` ב-dev.js), ברציפות עם הסליידר: `--onsat` = כמה תצלום מתחת למפה (0–1)
    document.documentElement.style.setProperty('--onsat', satSeen().toFixed(3));
    if (document.documentElement.classList.contains('ui-dark') !== night) {
      document.documentElement.classList.toggle('ui-dark', night);
      if (dockMode() === 'route') renderRouteInfo();
      if (plan?.prof) drawProfile($('pl-profile'), plan.prof);
    }
    if (dark === labelsDark) return;
    labelsDark = dark;
    for (const [id, prop, day, nightV] of THEME) if (LABEL_ROW(id, prop) && map.getLayer(id)) map.setPaintProperty(id, prop, dark ? nightV : day);
  }
  const ROUTE_LAYERS = ['route-casing', 'route-line', 'route-walked', 'scrub-out', 'route-ends', 'devs-line', 'wpts', 'wpts-label',
    'story-park', 'story-pt', 'story-num', 'scrub-glow-casing', 'scrub-glow', 'scrub-end', 'scrub-mark'];
  function applyLayers() {
    const vis = (on) => (on ? 'visible' : 'none');
    // סליידר אחד, שלושה מצבים. בשיטוט: 0 – מפה; 0.5 – תצלום מלא מתחת למפה; 1 – רק תצלום (מעל המפה).
    // בתוך מסלול: 0 – מסלול ממוקד (המפה כמעט מוסתרת); 0.5 – מפה מלאה; 1 – המסלול על תצלום (מעל המפה)
    const { under, over } = satParts(); // אותה משמעות בשיטוט, במסלול ובתכנון
    map.setLayoutProperty('base-sat', 'visibility', vis(under > 0));
    map.setPaintProperty('base-sat', 'raster-opacity', under);
    map.setLayoutProperty('sat-top', 'visibility', vis(over > 0));
    // קו המתאר של ישראל: על תצלום – שחור; על המפה – שחור ביום, לבן בלילה
    const borderCol = satSeen() >= 0.5 || !document.body.classList.contains('night') ? '#000000' : '#ffffff';
    for (const id of ['ov-border', 'ovh-border', 'world-border']) if (map.getLayer(id)) map.setPaintProperty(id, 'line-color', borderCol);
    map.setPaintProperty('sat-top', 'raster-opacity', over);
    // "לוויין" בתוך מסלול – רק התצלום, גם בלי המסלול והנקודות שלו (v406, "עדיין רואים את המסלול כשנמצאים במסלול נבחר");
    // מהחצי השני של הדרך ל"לוויין". בתכנון – המסלול נשאר (עורכים אותו)
    const bare = inRoute() && over >= 0.5;
    document.body.classList.toggle('sat-bare', bare);
    applyLabels();
    tuneSat();
    for (const [g, ids] of Object.entries(GROUPS))
      for (const id of ids) if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', vis(layerPrefs[g] && (!LABELS.has(id) || layerPrefs.labels)));
    if (bare) for (const id of ROUTE_LAYERS) if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', 'none'); // אחרי GROUPS.route
    map.setLayoutProperty('dim', 'visibility', vis(dimValue() > 0)); // גם בשיטוט – השלב העליון של הסליידר
    map.setPaintProperty('dim', 'fill-opacity', dimValue());
    showSat();
    satBackArm();
    try { localStorage.setItem('layers', JSON.stringify(layerPrefs)); } catch { /* ignore */ }
    if (slInRoute) { routeSl = { sat: layerPrefs.sat, focus: layerPrefs.focus }; try { localStorage.setItem('routeSlider', JSON.stringify(routeSl)); } catch { /* ignore */ } }
  }
  if (typeof layerPrefs.smooth === 'number') layerPrefs.smooth = layerPrefs.smooth > 0; // מעבר מהגרסה עם רמות
  function smoothLevel() { return layerPrefs.smooth ? 2 : 0; }
  mapReady.then(applyLayers);

  // ---------- מצב לילה ----------
  function applyTheme(night) {
    document.body.classList.toggle('night', night); document.documentElement.classList.toggle('night', night);
    // הפס העליון של אנדרואיד – כהה בשתי התמות, כמו פס הניווט למטה (theme_color במניפסט; פעם ירוק ביום)
    document.querySelector('meta[name=theme-color]').content = '#15191e';
    for (const [id, prop, day, nightV] of THEME) if (map.getLayer(id) && !LABEL_ROW(id, prop)) map.setPaintProperty(id, prop, night ? nightV : day);
    for (const id of ['base-sat', 'sat-top']) map.setPaintProperty(id, 'raster-brightness-max', night ? 0.7 : 1);
    applyLabels();
    tuneApply(); // ערכי הפיתוח של התמה החדשה
  }
  // ---------- כיוונון המפה: ההחלטות (TUNE_BASE) ומעליהן ערכת הפיתוח (dev.js, לשונית "מפה") ----------
  // לכל קבוצת שכבות: מכפיל לעובי/שקיפות/גודל (x) והזזת בהירות לצבע (L), לפי התמה שעל המסך. הערך "האמיתי" (מהסגנון,
  // מ-THEME או מ-applyLayers) נשמר בצד, והכיוונון מוחל עליו – גם כשהאפליקציה משנה אותו (setPaintProperty עטוף)
  const T_GRID = ['dl-grid', ...GRID_LEVELS.map(({ m }) => 'dl-grid-' + m), 'env-grid'];
  const T_ROUTE = ['route-casing', 'route-line', 'route-walked', 'scrub-glow-casing', 'scrub-glow'];
  const T_ROADS = ['major', 'medium', 'minor', 'major-casing', 'medium-casing', 'minor-casing'];
  const T_BORDER = ['ov-border', 'ovh-border', 'world-border'], T_COAST = ['ov-coast', 'ovh-coast'];
  const TUNE = [ // [מפתח, שכבות (null – כל שכבות הקווים), מאפיין, סוג]
    ['mw', null, 'line-width', 'x'], ['mw', null, 'line-offset', 'x'],
    ['mbg', ['bg'], 'background-color', 'L'], ['mbg', ['dim'], 'fill-color', 'L'],
    ['mlab', LABELS_ALL, 'text-size', 'x'],
    ['mbw', T_BORDER, 'line-width', 'x'], ['mbo', T_BORDER, 'line-opacity', 'x'], ['mbL', T_BORDER, 'line-color', 'L'],
    ['mcw', T_COAST, 'line-width', 'x'], ['mcL', T_COAST, 'line-color', 'L'], ['msL', ['ov-sea', 'world-sea'], 'fill-color', 'L'],
    ['mtw', ['trail', 'trail-casing'], 'line-width', 'x'], ['mtw', ['trail', 'trail-casing'], 'line-offset', 'x'],
    ['mtc', ['trail-casing'], 'line-width', 'x'], ['mto', ['trail-casing'], 'line-opacity', 'x'],
    ['mpw', ['path', 'path-bike', 'bike'], 'line-width', 'x'], ['mpo', ['path', 'path-bike', 'bike'], 'line-opacity', 'x'], ['mpL', ['path'], 'line-color', 'L'],
    ['mkw', ['track'], 'line-width', 'x'], ['mko', ['track'], 'line-opacity', 'x'], ['mkL', ['track'], 'line-color', 'L'],
    ['mrw', T_ROADS, 'line-width', 'x'], ['mro', T_ROADS, 'line-opacity', 'x'], ['mrL', T_ROADS, 'line-color', 'L'],
    ['mww', ['water'], 'line-width', 'x'], ['mwL', ['water'], 'line-color', 'L'],
    ['muw', T_ROUTE, 'line-width', 'x'], ['muw', T_ROUTE, 'line-offset', 'x'], ['muc', ['route-casing', 'scrub-glow-casing'], 'line-width', 'x'],
    ['mgw', T_GRID, 'line-width', 'x'], ['mgo', T_GRID, 'line-opacity', 'x'],
    ['mew', ['env-line'], 'line-width', 'x'], ['meo', ['env-fill'], 'fill-opacity', 'x'],
    // v381 ("במצב בהיר על תצלום לווין לא רואים את משבצות המפות שירדו… שליטה בהדרגה עם הסליידר"): המפות השמורות על
    // תצלום – ההשפעה גדלה עם הסליידר (satParts().under: 0 על המפה, 1 תצלום מלא מתחת/רק תצלום; `TUNE_SAT`)
    ['meso', ['env-fill'], 'fill-opacity', 'x'], ['mesw', ['env-line'], 'line-width', 'x'],
    ['mesL', ['env-fill'], 'fill-color', 'L'], ['mesL', ['env-line', 'env-grid'], 'line-color', 'L'],
    // בהירות התצלום בזום הכי רחוק (כל הארץ) – חוזרת לרגילה עד זום 9 (`FAR_Z`)
    ['mfar', ['base-sat', 'sat-top'], 'raster-brightness-max', 'f'],
  ];
  const TUNE_SAT = new Set(['meso', 'mesw', 'mesL']), FAR_Z = [7, 9];
  // ההחלטות (1.12, מלשונית "מפה"): הבסיס לכל תמה – ×1 / 0 בערכת הפיתוח = מה שכאן. בלילה: כל הקווים דקים יותר, גבול הארץ
  // דק, שקוף ובהיר, קו החוף דק, שבילים מסומנים דקים עם מסגרת דקה ושקופה יותר, מסגרת המסלול דקה, ומפות שמורות עדינות
  const TUNE_BASE = {
    // v307 ("השבילים בתמה הכהה הם הנכונים… הכל קופץ בעובי"): העוביים כמו בלילה – רק הצבעים והשקיפויות לפי התמה
    // 11.12 (ביום): שבילים לא מסומנים בהירים יותר (+0.2), הגריד ×1.2 ושקיפות ×2.1, קו המפות השמורות ×2 (0.7 → 1.4), המילוי ×0.6 (0.35 → 0.21)
    // 12.12 (v381, ביום על תצלום – "לא רואים את משבצות המפות שירדו"): המשבצות בירוק בהיר, מילוי ×2.5 וקו ×1.5 – בהדרגה
    // עם הסליידר (TUNE_SAT); והתצלום בזום הכי רחוק מעט כהה (×0.9, חוזר לרגיל עד זום 9)
    // 13.12 (v394, ביום): קו המפות השמורות ×1.6 (1.4 → 2.24), המילוי ×1.35 (0.21 → 0.2835); על תצלום – מילוי 2.5 → 1.625,
    // קו 1.5 → 1.65, בהירות +0.34 (במקום 0.25); והתצלום בזום הכי רחוק ×0.81 (במקום 0.9)
    light: { mw: 0.5, mbw: 0.7, mcw: 0.55, mtw: 0.7, mtc: 0.85, muc: 0.8, mew: 2.24, meo: 0.2835, mpL: 0.2, mgw: 1.2, mgo: 2.1,
      meso: 1.625, mesw: 1.65, mesL: 0.34, mfar: 0.81 },
    // 7.12: בלילה הגריד ×2, קו המפות השמורות ×3.5 (0.7 → 2.45), המילוי ×1.5 (0.35 → 0.525)
    // 13.12 (v394, בלילה): קו המפות השמורות ×0.8 (→ 1.96), המילוי ×0.8 (→ 0.42); על תצלום – מילוי ×0.8 וקו ×1.8 (בהדרגה
    // עם הסליידר); והתצלום בזום הכי רחוק ×0.9 – כמו ביום
    dark: { mw: 0.5, mbw: 0.7, mbo: 0.7, mbL: 1, mcw: 0.55, mtw: 0.7, mtc: 0.85, mto: 0.75, muc: 0.8, mew: 1.96, meo: 0.42, mgw: 2,
      meso: 0.8, mesw: 1.8, mfar: 0.9 },
  };
  const T_KIND = Object.fromEntries(TUNE.map(([k, , , kind]) => [k, kind]));
  // הבסיס של התמה שעל המסך, ועליו ערכת הפיתוח (מכפילים – כפל, בהירות – חיבור)
  function tuneVals() {
    const b = TUNE_BASE[document.body.classList.contains('night') ? 'dark' : 'light'];
    const t = window.DevTune?.values?.() || {};
    const out = {};
    for (const k of new Set([...Object.keys(b), ...Object.keys(t)])) {
      if (!T_KIND[k]) continue;
      out[k] = T_KIND[k] !== 'L' ? (b[k] ?? 1) * (t[k] ?? 1) : (b[k] ?? 0) + (t[k] ?? 0);
    }
    return out;
  }
  const T_DEF = { 'line-width': 1, 'line-opacity': 1, 'fill-opacity': 1, 'text-size': 16, 'raster-brightness-max': 1 };
  const isZoomIn = (x) => Array.isArray(x) && x[0] === 'zoom';
  // מכפיל ערך/ביטוי: בביטוי זום – כל אחת מהתוצאות (ביטוי זום חייב להישאר בראש); שקיפות – לא מעבר ל-1
  function scaleExpr(e, k, max) {
    const f = (v) => (typeof v === 'number' ? (max ? Math.min(max, v * k) : v * k) : max ? ['min', max, ['*', v, k]] : ['*', v, k]);
    if (Array.isArray(e) && /^interpolate/.test(e[0]) && isZoomIn(e[2])) return [...e.slice(0, 3), ...e.slice(3).map((v, i) => (i % 2 ? f(v) : v))];
    if (Array.isArray(e) && e[0] === 'step' && isZoomIn(e[1])) return [e[0], e[1], f(e[2]), ...e.slice(3).map((v, i) => (i % 2 ? f(v) : v))];
    if (e && typeof e === 'object' && !Array.isArray(e) && e.stops) return { ...e, stops: e.stops.map(([z, v]) => [z, f(v)]) };
    return f(e);
  }
  // הזזת בהירות לצבע פשוט (#hex / rgb[a]); ביטויים (צבע השביל עצמו) – בלי שינוי
  function shiftColor(c, d) {
    if (typeof c !== 'string' || !d) return c;
    let r, g, b, a = 1, m;
    if ((m = /^#([0-9a-f]{3,8})$/i.exec(c))) {
      let h = m[1];
      if (h.length <= 4) h = [...h].map((x) => x + x).join('');
      [r, g, b] = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
      if (h.length === 8) a = parseInt(h.slice(6, 8), 16) / 255;
    } else if ((m = /^rgba?\(([^)]+)\)$/i.exec(c))) [r, g, b, a = 1] = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
    else return c;
    r /= 255; g /= 255; b /= 255;
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
    let h = 0, sat = 0, l = (mx + mn) / 2;
    if (mx !== mn) {
      const dd = mx - mn;
      sat = l > 0.5 ? dd / (2 - mx - mn) : dd / (mx + mn);
      h = mx === r ? (g - b) / dd + (g < b ? 6 : 0) : mx === g ? (b - r) / dd + 2 : (r - g) / dd + 4;
      h *= 60;
    }
    l = Math.max(0, Math.min(1, l + d));
    return `hsla(${h.toFixed(1)}, ${(sat * 100).toFixed(1)}%, ${(l * 100).toFixed(1)}%, ${a})`;
  }
  const tuneBase = new Map(); // `${id}|${prop}` → הערך בלי הכיוונון
  let tuneKeys = null, tuned = false;
  const tuneTargets = () => {
    const lines = (map.getStyle()?.layers || []).filter((l) => l.type === 'line').map((l) => l.id);
    const out = new Set();
    for (const [, ids, prop] of TUNE) for (const id of ids || lines) if (map.getLayer(id)) out.add(id + '|' + prop);
    return out;
  };
  function tunedValue(id, prop, base) {
    const t = tuneVals();
    let k = 1, d = 0, far = 1;
    const u = satSeen();
    for (const [key, ids, p, kind] of TUNE) {
      if (p !== prop || (ids ? !ids.includes(id) : map.getLayer(id)?.type !== 'line')) continue;
      let v = t[key];
      if (v == null) continue;
      if (TUNE_SAT.has(key)) v = kind === 'L' ? v * u : 1 + (v - 1) * u; // בהדרגה עם הסליידר
      if (kind === 'x') k *= v; else if (kind === 'f') far *= v; else d += v;
    }
    let v = base;
    if (k !== 1 && (v != null || T_DEF[prop] != null)) v = scaleExpr(v ?? T_DEF[prop], k, /opacity/.test(prop) ? 1 : 0);
    if (d) v = shiftColor(v, d);
    if (far !== 1 && typeof (v ?? T_DEF[prop]) === 'number') { const b0 = v ?? T_DEF[prop]; v = ['interpolate', ['linear'], ['zoom'], FAR_Z[0], b0 * far, FAR_Z[1], b0]; }
    return v;
  }
  const rawPaint = map.setPaintProperty.bind(map), rawLayout = map.setLayoutProperty.bind(map);
  const setTuned = (id, prop, v) => { if (v === undefined) return; (prop === 'text-size' ? rawLayout : rawPaint)(id, prop, v); };
  map.setPaintProperty = function (id, prop, val, opt) {
    const key = id + '|' + prop;
    if (!tuneKeys?.has(key)) return rawPaint(id, prop, val, opt);
    tuneBase.set(key, val);
    return rawPaint(id, prop, tunedValue(id, prop, val), opt);
  };
  function tuneApply() {
    const t = tuneVals();
    if (!map.getStyle()) return;
    const identity = Object.values(t).every((v) => v === 0 || v === 1);
    if (identity && !tuned) return; // מעולם לא כוונן – בלי לגעת במפה
    tuned = true;
    tuneKeys = tuneTargets();
    for (const key of tuneKeys) {
      const [id, prop] = key.split('|');
      if (!tuneBase.has(key)) tuneBase.set(key, prop === 'text-size' ? map.getLayoutProperty(id, prop) : map.getPaintProperty(id, prop));
      try { setTuned(id, prop, tunedValue(id, prop, tuneBase.get(key))); } catch (e) { console.warn('tune', key, e.message); }
    }
  }
  // הסליידר זז – רק השכבות שהכיוונון שלהן תלוי בו (TUNE_SAT)
  let tuneU = -1;
  function tuneSat() {
    const u = satSeen();
    if (u === tuneU || !tuneKeys) return;
    tuneU = u;
    const ids = new Set(TUNE.filter(([key]) => TUNE_SAT.has(key)).flatMap(([, l, p]) => l.map((id) => id + '|' + p)));
    for (const key of ids) if (tuneKeys.has(key)) {
      const [id, prop] = key.split('|');
      try { setTuned(id, prop, tunedValue(id, prop, tuneBase.get(key))); } catch (e) { console.warn('tune', key, e.message); }
    }
  }
  let tuneRaf = 0;
  window.DevTune?.onChange(() => { cancelAnimationFrame(tuneRaf); tuneRaf = requestAnimationFrame(tuneApply); });

  // בהיר / כהה: כפתור אחד שמחליף מיד (בלי מצב אוטומטי). נשמר ב-localStorage `theme`
  let isNight = localStorage.getItem('theme') === 'dark';
  const showTheme = () => ($('btn-theme').dataset.mode = isNight ? 'dark' : 'light');
  document.body.classList.toggle('night', isNight);
  showTheme();
  mapReady.then(() => applyTheme(isNight));
  for (const [id, k] of [['btn-iso-dirt', 'isoDirt'], ['btn-iso-marked', 'isoMarked'], ['btn-iso-bike', 'isoBike']]) {
    const b = $(id);
    const show = () => { b.classList.toggle('pressed', layerPrefs[k]); b.setAttribute('aria-pressed', layerPrefs[k]); };
    show();
    b.addEventListener('click', () => { infoPop?.remove(); layerPrefs[k] = !layerPrefs[k]; syncSets(); show(); applyLayers(); layoutTools(); isoToast(); });
  }
  // v344: הודעה קצרה בכל נגיעה בבידוד – מה נשאר על המפה (לא ברור מהאייקון לבד שהכפתור מבודד)
  function isoToast() {
    const { isoDirt: d, isoMarked: m, isoBike: k } = layerPrefs;
    toast(!d && !m && !k ? Tx('כל המפה') : d && m ? Tx('רק שבילים ודרכי עפר') : d ? Tx('רק דרכי עפר ושבילים לא מסומנים')
      : m && k ? Tx('רק שבילים מסומנים ושבילי אופניים') : m ? Tx('רק שבילים מסומנים') : Tx('רק שבילי אופניים'), 2500);
  }
  $('btn-theme').addEventListener('click', () => {
    isNight = !isNight;
    try { localStorage.setItem('theme', isNight ? 'dark' : 'light'); } catch { /* ignore */ }
    showTheme();
    applyTheme(isNight);
    applyLayers(); renderRouteInfo();
  });

  // אזורים מוכרים (לחיפוש ולהצעת תיקייה)
  const PRESETS = [{ name: Tx('שוויצריה הקטנה'), bbox: [35.0, 32.735, 35.05, 32.765] }];

  // תוצאת חיפוש (v344, "לאפשר לחפש… ולחיצה על חפש לשאול אם לצאת מהמסלול"): השאלה רק בבחירת תוצאה, לא בנגיעה בזכוכית המגדלת.
  // בתצוגת מסלול – יוצאים ממנו (נשאר ברשימה) ועפים למקום; אחרת המפה הייתה חוזרת לבד למסלול (`checkFar`).
  // בניווט – "לעצור את הניווט?"; בתכנון ובשיטוט – רק עפים
  // v396: המקום שנבחר בחיפוש – נקודה אדומה עם השם (גם מהאינטרנט, וגם מקום שאין לו שם על המפה); נעלמת בנגיעה בה,
  // בחיפוש הבא או בכניסה למסלול / לתכנון
  let foundPin = null;
  function clearFound() { foundPin?.remove(); foundPin = null; }
  function showFound(bbox, name) {
    clearFound();
    if (!name) return;
    const el = document.createElement('div');
    el.className = 'found';
    el.innerHTML = '<i></i><span><em></em><b>✕</b></span>';
    el.querySelector('em').textContent = name;
    el.addEventListener('click', (e) => { e.stopPropagation(); clearFound(); });
    foundPin = new maplibregl.Marker({ element: el, anchor: 'top', offset: [0, -8] })
      .setLngLat([(bbox[0] + bbox[2]) / 2, (bbox[1] + bbox[3]) / 2]).addTo(map);
  }
  function goPlace(bbox, name) {
    closeSearch();
    const go = () => { flyToBbox(bbox); showFound(bbox, name); };
    if (dockMode() !== 'route' || !active) return go();
    const leave = async () => { dock.libOpen = false; await clearRoute(); go(); };
    if (active.nav) return ask(Tx('לעצור את הניווט?'), Tx('עצור'), async () => { stopNav(); await reviewDevs(); leave(); });
    leave();
  }
  function flyToBbox(b) {
    setFollow(false);
    if (b[0] === b[2] && b[1] === b[3]) map.flyTo({ center: [b[0], b[1]], zoom: 15.5 });
    else map.fitBounds([[b[0], b[1]], [b[2], b[3]]], { padding: 50, maxZoom: 16 });
  }

  // ---------- חיפוש ----------
  const KIND = { trail: Tx('שביל'), road: Tx('דרך'), water: Tx('נחל'), place: Tx('יישוב'), area: Tx('האזור שלי'), preset: Tx('אזור'),
    peak: Tx('פסגה'), spring: Tx('מעיין'), viewpoint: Tx('תצפית'), ruins: Tx('חורבה'), archaeological_site: Tx('אתר עתיקות'),
    cave_entrance: Tx('מערה'), parking: Tx('חניה'), picnic_site: Tx('חניון'), camp_site: Tx('חניון לילה'), attraction: Tx('אתר תיירות'), water_poi: Tx('ברזייה'),
    national_park: Tx('גן לאומי'), nature_reserve: Tx('שמורת טבע'), settlement: Tx('יישוב'), neighbourhood: Tx('שכונה'), historic: Tx('אתר היסטורי'),
    museum: Tx('מוזיאון'), crater: Tx('מכתש'), ridge: Tx('רכס'), valley: Tx('עמק'), cliff: Tx('מצוק'), waterfall: Tx('מפל'), lake: Tx('אגם / מאגר'),
    beach: Tx('חוף'), island: Tx('אי'), forest: Tx('יער'), park: Tx('פארק'), rock: Tx('סלע'), locality: '' }; // locality – שם של מקום בלי סוג: בלי תווית
  // v398: חיפוש סלחני ("כל חיפוש שקרוב לשם, או שם שמורכב מכמה מילים אבל בסדר אחר, עדיין יימצא"): מקף/מקף עברי/נקודה –
  // רווח; גרשיים – נמחקים (צה"ל = צהל); כתיב מלא/חסר ואותיות סופיות לא משנות; כל מילה בחיפוש נבדקת לחוד (בכל סדר), גם
  // צמודה ("בןשמן"), גם בלי ה/ב/ל/ו בתחילתה ("החרמון"), וגם עם שגיאת כתיב (אות אחת; במילה של 6+ – שתיים)
  const norm = (s) => s.toLowerCase().replace(/[־\-–—_/.,;:()]/g, ' ').replace(/[֑-ׇ]/g, '').replace(/["'״׳`]/g, '')
    .replace(/וו/g, 'ו').replace(/יי/g, 'י').replace(/\s+/g, ' ').trim();
  const FINAL = { ך: 'כ', ם: 'מ', ן: 'נ', ף: 'פ', ץ: 'צ' };
  const loose = (s) => s.replace(/[וי]/g, '').replace(/[ךםןףץ]/g, (c) => FINAL[c]); // שוויצריה = שווצריה = שויצריה
  function buildIndex() {
    const idx = new Map();
    // כל יישובי הארץ מהמפה הכללית – חיפוש בלי רשת גם מחוץ לאזורים שהורדו
    for (const f of overviewFC?.features || []) {
      if (f.properties.k !== 'p') continue;
      const [x, y] = f.geometry.coordinates;
      idx.set('place|' + f.properties.n, { name: f.properties.n, kind: 'place', bbox: [x, y, x, y], key: norm(f.properties.n) });
    }
    // v407: ערי העולם (world.json) – חיפוש בלי רשת; המלבן – האזור שסביב העיר (לא זום עד הרחוב)
    for (const f of worldCities || []) {
      const [x, y] = f.geometry.coordinates, n = f.properties.n;
      if (!idx.has('place|' + n)) idx.set('place|' + n, { name: n, kind: 'place', bbox: [x - 0.3, y - 0.25, x + 0.3, y + 0.25], key: norm(n) });
    }
    // places.json – כל הארץ; אותו שם ואותו סוג מהמפות שהורדו (למטה) מאחד את המלבן
    for (const [n, ki, x, y, w = 0, h = 0] of placesData?.p || []) {
      const kind = placesData.kinds[ki], cx = x / 1e4, cy = y / 1e4, hw = w / 2e4, hh = h / 2e4;
      const key = kind + '|' + n + '|' + Math.round(cx * 10) + '_' + Math.round(cy * 10);
      if (!idx.has(key)) idx.set(key, { name: n, kind, bbox: [cx - hw, cy - hh, cx + hw, cy + hh], key: norm(n) });
    }
    for (const f of mapFC?.features || []) {
      const n = f.properties.n;
      if (!n) continue;
      const PT = { suburb: 'neighbourhood', neighbourhood: 'neighbourhood', hamlet: 'settlement', locality: 'locality' };
      const kind = f.properties.k === 'poi' ? (f.properties.t === 'water' ? 'water_poi' : f.properties.t)
        : f.properties.k === 'place' ? PT[f.properties.t] || 'place' : f.properties.k;
      const key = kind + '|' + n;
      const coords = f.geometry.type === 'Point' ? [f.geometry.coordinates] : f.geometry.coordinates;
      const b = Geo.bounds(coords).flat();
      const cur = idx.get(key);
      if (cur) cur.bbox = [Math.min(cur.bbox[0], b[0]), Math.min(cur.bbox[1], b[1]), Math.max(cur.bbox[2], b[2]), Math.max(cur.bbox[3], b[3])];
      else idx.set(key, { name: n, kind, bbox: b, key: norm(n) });
    }
    return [...idx.values()];
  }

  // מילים שמתארות סוג מקום – כדי שחיפוש כמו "חניון שוויצריה הקטנה" או "מעיין כלח" יעבוד
  const KIND_WORDS = {
    trail: ['שביל', 'מסלול', 'סימון'], road: ['דרך', 'כביש', 'רחוב', 'דרך עפר'], water: ['נחל', 'ואדי', 'וואדי', 'אפיק'],
    place: ['יישוב', 'ישוב', 'כפר', 'שכונה', 'מקום', 'עיר'], peak: ['הר', 'פסגה', 'גבעה', 'רכס'],
    spring: ['מעיין', 'מעין', 'עין', 'נביעה'], viewpoint: ['תצפית', 'נוף', 'מצפור'],
    ruins: ['חורבה', 'חרבה', 'חירבת', 'חרבת', 'עתיקות'], archaeological_site: ['עתיקות', 'אתר', 'ארכאולוגי'],
    cave_entrance: ['מערה', 'מערת'], picnic_site: ['חניון', 'יום', 'פיקניק'], parking: ['חניה', 'חנייה', 'חניון', 'חנית', 'פרקינג'],
    camp_site: ['חניון', 'לילה', 'קמפינג', 'לינה'], attraction: ['אתר', 'אטרקציה'],
    water_poi: ['ברזייה', 'ברזיה', 'מים', 'שתייה'], area: ['אזור'], preset: ['אזור'],
    national_park: ['גן', 'לאומי', 'גנים'], nature_reserve: ['שמורה', 'שמורת', 'טבע'], settlement: ['יישוב', 'ישוב', 'חווה', 'חוות'],
    neighbourhood: ['שכונה', 'שכונת'], historic: ['אתר', 'היסטורי', 'מבצר', 'מצודה', 'קבר'], museum: ['מוזיאון'],
    crater: ['מכתש'], ridge: ['רכס'], valley: ['עמק', 'ערוץ', 'קניון'], cliff: ['מצוק'], waterfall: ['מפל'],
    lake: ['אגם', 'מאגר', 'ים'], beach: ['חוף'], island: ['אי'], forest: ['יער'], park: ['פארק', 'גן'], rock: ['סלע'],
  };
  const kindWordsNorm = Object.fromEntries(Object.entries(KIND_WORDS).map(([k, ws]) => [k, ws.map((w) => loose(norm(w)))]));
  // מרחק עריכה (עם הגבלה – מפסיק כשכבר גדול מ-max)
  function lev(a, b, max) {
    if (Math.abs(a.length - b.length) > max) return max + 1;
    let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
    for (let i = 1; i <= a.length; i++) {
      const cur = [i];
      let lo = i;
      for (let j = 1; j <= b.length; j++) {
        cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
        if (cur[j] < lo) lo = cur[j];
      }
      if (lo > max) return max + 1;
      prev = cur;
    }
    return prev[b.length];
  }
  const PREFIX = /^[הבל]/; // "החרמון", "בכנרת", "לכנרת" (ו – כבר נמחקה ב-loose)
  // כמה טוב מילה אחת מהחיפוש מתאימה לשם: 4 מילה שלמה, 3 חלק משם, 2 בלי אות השימוש, 1 שגיאת כתיב, 0 – לא
  function tokenHit(x, t, lt) {
    if (x.lwords.some((w) => w === lt || (w.length > 3 && PREFIX.test(w) && w.slice(1) === lt))) return 4; // "כנרת" = "ימת הכנרת"
    if (x.key.includes(t) || (lt.length > 1 && x.lkey.includes(lt)) || x.ljoin.some((j) => j.startsWith(lt))) return 3; // "בןשמן"
    if (lt.length > 3 && PREFIX.test(t)) { const l2 = loose(t.slice(1)); if (l2.length >= 3 && x.lwords.some((w) => w.startsWith(l2))) return 2; }
    if (lt.length >= 3) {
      const max = lt.length >= 6 ? 2 : 1;
      for (const w of x.lwords) {
        if (lev(lt, w, max) <= max) return 1;
        if (w.length > lt.length && lt.length >= 4 && lev(lt, w.slice(0, lt.length), 1) <= 1) return 1; // תחילת מילה עם שגיאה
      }
    }
    return 0;
  }
  function prepEntry(x) {
    x.lkey = loose(x.key);
    x.lwords = x.lkey.split(' ').filter(Boolean);
    x.lflat = x.lkey.replace(/ /g, '');
    x.ljoin = x.lwords.slice(1).map((w, i) => x.lwords[i] + w); // שתי מילים צמודות – בלי לחצות אמצע של מילה
    return x;
  }

  const BIG = new Set(['area', 'preset', 'place', 'national_park', 'nature_reserve', 'lake', 'crater', 'forest', 'settlement']);
  function localSearch(q) {
    const nq = norm(q);
    if (!nq) return [];
    if (!searchIndex) searchIndex = buildIndex().map(prepEntry);
    const extra = PRESETS.map((p) => prepEntry({ ...p, kind: 'preset', key: norm(p.name) }));
    const tokens = nq.split(' ').filter(Boolean), ltoks = tokens.map(loose);
    const lq = loose(nq);
    const rank = { area: 0, preset: 0, place: 1, national_park: 1, nature_reserve: 1, settlement: 1, archaeological_site: 2, historic: 2,
      crater: 2, forest: 2, neighbourhood: 2, peak: 2, spring: 2, viewpoint: 2, picnic_site: 2, camp_site: 2, trail: 3 };
    const full = [], part = [];
    for (const x of [...extra, ...searchIndex]) {
      const kw = kindWordsNorm[x.kind] || [];
      let hitSum = 0, nameHits = 0, miss = 0;
      for (let i = 0; i < tokens.length; i++) {
        const h = tokenHit(x, tokens[i], ltoks[i]);
        if (h) { nameHits++; hitSum += h; } else if (!(ltoks[i].length > 0 && kw.some((w) => w.startsWith(ltoks[i])))) miss++;
      }
      if (!nameHits && miss) continue;
      // רק מילת סוג (למשל "מעיין") – מציגים את כל המקומות מהסוג הזה
      // השם בדיוק > אותו שם בכתיב אחר > צמוד בלי רווחים; מקומות חשובים קודם, רחובות ושבילים אחרונים
      const score = hitSum * 3 + (x.key === nq ? 12 : x.lkey === lq ? 6 : x.lflat === lq.replace(/ /g, '') ? 4 : 0) + (x.lkey.startsWith(ltoks[0]) ? 3 : 0)
        + (nameHits < tokens.length ? 2 : 0) + (BIG.has(x.kind) ? 4 : x.kind === 'road' || x.kind === 'trail' ? -12 : 0); // רחוב "תל אביב" – אחרי העיר
      if (!miss) full.push({ x, score });
      else if (tokens.length >= 2 && miss === 1 && nameHits >= 1) part.push({ x, score }); // כמעט כל המילים – רק אם אין התאמה מלאה
    }
    const sort = (a, b) => (b.score - a.score) || ((rank[a.x.kind] ?? 4) - (rank[b.x.kind] ?? 4)) || a.x.name.length - b.x.name.length;
    return (full.length ? full : part).sort(sort).slice(0, 40).map((r) => r.x);
  }

  function showResults(items, note) {
    const ul = $('search-results');
    ul.replaceChildren();
    for (const it of items) {
      const li = document.createElement('li');
      li.innerHTML = '<span class="r-name"></span><span class="r-kind"></span>';
      li.querySelector('.r-name').textContent = it.name;
      li.querySelector('.r-kind').textContent = it.kind in KIND ? KIND[it.kind] : Tx(it.kind || '');
      li.addEventListener('click', () => goPlace(it.bbox, it.name));
      ul.appendChild(li);
    }
    if (note) { const li = document.createElement('li'); li.className = 'note'; li.textContent = note; ul.appendChild(li); }
  }

  async function onlineSearch(q) {
    if (!navigator.onLine) return showResults(localSearch(q), Tx('אין אינטרנט – מוצגות תוצאות מהמפה השמורה בלבד'));
    showResults(localSearch(q), Tx('מחפש גם באינטרנט…'));
    try {
      const u = 'https://nominatim.openstreetmap.org/search?format=jsonv2&accept-language=he&limit=8&q=' + encodeURIComponent(q);
      const res = await (await fetch(u)).json();
      const web = res.map((r) => {
        const [s, n, w, e] = r.boundingbox.map(Number);
        return { name: r.name || r.display_name.split(',')[0], kind: Tx('אינטרנט · ') + r.display_name.split(',').slice(1, 3).join(','), bbox: [w, s, e, n] };
      });
      const local = localSearch(q);
      showResults([...local, ...web], local.length + web.length ? '' : Tx('לא נמצאו תוצאות'));
    } catch {
      showResults(localSearch(q), Tx('החיפוש באינטרנט נכשל'));
    }
  }

  // חיפוש מקום: פס קבוע למעלה (רק כשלא בתוך מסלול או בתכנון). ✕ מנקה
  function syncSearch() { $('search-close').hidden = !$('search-input').value; }
  function closeSearch() { $('search-input').value = ''; showResults([]); syncSearch(); $('search-input').blur(); searching(false); }
  // v344: הזכוכית המגדלת בסרגל – פותחת את שורת החיפוש (הכלים נעלמים); ✕ / "חזור" / שדה ריק שעזבו – חזרה לכלים
  function searching(on) {
    $('controls').classList.toggle('searching', on); $('search').classList.toggle('searching', on); setTimeout(syncBack);
    if (on) { clearFound(); loadPlaces(); }
  }
  $('btn-find').addEventListener('pointerdown', (e) => e.preventDefault()); // בלי לעזוב את השדה לפני הנגיעה (אחרת נסגר ונפתח שוב)
  $('btn-find').addEventListener('click', () => {
    if ($('search').classList.contains('searching')) { closeSearch(); return; }
    searching(true); $('search-input').focus();
  });
  $('search-input').addEventListener('blur', () => setTimeout(() => { if (!$('search-input').value && !$('search-results').children.length) searching(false); }, 150));
  $('search-input').addEventListener('focus', () => { $('toast').hidden = true; });
  $('search-close').addEventListener('click', closeSearch);
  function runSearch(q) {
    const r = localSearch(q);
    showResults(r, q.trim() ? (r.length ? Tx('לא מצאתם? הקישו "חפש" במקלדת לחיפוש באינטרנט') : Tx('אין תוצאות במפה השמורה – הקישו "חפש" לחיפוש באינטרנט')) : '');
  }
  $('search-input').addEventListener('input', (e) => { syncSearch(); runSearch(e.target.value); });
  $('search-form').addEventListener('submit', (e) => { e.preventDefault(); if ($('search-input').value.trim()) onlineSearch($('search-input').value.trim()); });

  // ---------- הסתרת הרקע מתחת למסלול: צבע מלא (לבן ביום, שחור בלילה). בלי סליידר (הוחלף בתצלום האוויר):
  // הערך השמור, ופוחת ככל שמעלים את התצלום – כדי שהתצלום לא ייראה דהוי ----------
  // עמעום (שכבה dim): רק כשיש מסלול. השלב העליון – FOCUS_DIM; "מסלול + מפה" – בלי עמעום (במסלול מוצג – עמעום קבוע
  // ועדין, ROUTE_DIM); והוא פוחת עם התצלום שעולה – כדי שהתצלום לא ייראה דהוי
  function dimValue() {
    if (sel && inRoute()) return FOCUS_DIM; // טווח בגרף – רק החלק הזה של המסלול בולט
    if (!fourStage()) return 0;
    const { focus } = satParts(), under = satSeen(), base = (inRoute() ? ROUTE_DIM : 0) * (1 - under);
    return base + (FOCUS_DIM - base) * focus;
  }
  // ---------- הסליידר שליד הכלים ----------
  function showSat() {
    const sv = $('sat-v'), four = fourStage(), glide = showSat.four != null && showSat.four !== four;
    showSat.four = four;
    // מעבר בין שיטוט למסלול: אותו שלב, והידית מחליקה למקומו בסליידר של המצב החדש
    if (glide) { sv.classList.add('glide'); clearTimeout(showSat.t); showSat.t = setTimeout(() => sv.classList.remove('glide'), 400); }
    sv.classList.toggle('four', fourStage());
    sv.style.setProperty('--f', sliderVal());
    $('sat-v').setAttribute('aria-valuenow', Math.round(sliderVal() * 100));
    $('sat-v').setAttribute('aria-label', Tx('תצלום אוויר'));
  }
  // תווית על הידית (v403, "הודעות כמו בידוד שכבות מעל הסליידר… מפה / מפה + לוויין / לוויין"): שם השלב הקרוב,
  // מהנגיעה בידית ועד שנייה אחרי העזיבה; מתחלפת כשעוברים שלב (יחד עם הרטט)
  const SAT_TIP3 = [Tx('מפה'), Tx('מפה + לוויין'), Tx('לוויין')];
  const SAT_TIP4 = [Tx('רק המסלול'), ...SAT_TIP3]; // עם מסלול – שלב נוסף בהתחלה; המסלול נשאר בכל השלבים
  function satTip(on) {
    const sv = $('sat-v'), stops = sliderStops(), v = sliderVal();
    let k = 0;
    stops.forEach((s, i) => { if (Math.abs(s - v) < Math.abs(stops[k] - v)) k = i; });
    // בלי רשת – בשלבים של הלוויין: "· אין אינטרנט", והתווית נשארת 3 שנ' (v404; במקום ההודעה שקפצה למעלה. נבדק מול
    // קורא בלי ידע מוקדם: "צריך אינטרנט" נקרא כמשהו שצריך לעשות; ידית על "לוויין" ומפה רגילה מתחת – נראה כמו תקלה)
    const off = k >= (fourStage() ? 2 : 1) && !navigator.onLine, t = (fourStage() ? SAT_TIP4 : SAT_TIP3)[k] + (off ? Tx(' · אין אינטרנט') : ''), el = sv.querySelector('.vs-tip');
    if (el.textContent !== t) el.textContent = t;
    clearTimeout(satTip.t);
    if (on) sv.classList.add('tip'); else satTip.t = setTimeout(() => sv.classList.remove('tip'), off ? 3000 : 1000);
  }
  // "לוויין" בתוך מסלול – לרגע (v405, "מצב 'רק לוויין'… בניווט… צריך לעבוד, אבל אחרי זמן מסוים לחזור חזרה למפה+לוויין";
  // v406 – 10 שנ', וגם בתצוגה, כי ב"לוויין" המסלול עצמו מוסתר): מסתכלים על השטח, ואחרי 10 שנ' בלי נגיעה בסליידר הוא
  // חוזר לבד ל"מפה + לוויין" – המסלול והשבילים חוזרים. המעבר רך (0.7 שנ'), והתווית על הידית מראה לאן חזר. בשיטוט – נשאר
  const SAT_BACK = 10000;
  let satDown = false;
  function satBackArm() {
    if (!inRoute() || satParts().over <= 0 || satDown) { clearTimeout(satBackArm.t); satBackArm.t = null; return; }
    if (satBackArm.t) return;
    satBackArm.t = setTimeout(() => {
      satBackArm.t = null;
      if (!inRoute() || satDown || satParts().over <= 0) return;
      glideSlider(2 / 3, inRoute);
    }, SAT_BACK);
  }
  // הסליידר גולש לבד לשלב (0.7 שנ', רך בהתחלה ובסוף), עם התווית על הידית; נגיעה בידית עוצרת
  function glideSlider(to, ok) {
    const from = sliderVal(), t0 = performance.now();
    if (from === to) return;
    satTip(true);
    const step = (now) => {
      if (satDown || !ok()) return satTip(false);
      const k = Math.min(1, (now - t0) / 700), e = k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2;
      setSlider(from + (to - from) * e);
      applyLayers();
      if (k < 1) requestAnimationFrame(step); else satTip(false);
    };
    requestAnimationFrame(step);
  }
  (() => {
    const tr = document.querySelector('#sat-v .vs-track');
    let down = false;
    const at = (e) => {
      const r = tr.getBoundingClientRect();
      // אופקי (v291): 0 בקצה הימני, 1 בשמאלי
      let f = Math.round(Math.max(0, Math.min(1, (r.right - e.clientX) / r.width)) * 100) / 100;
      // סנאפ עדין לשלבים שבאמצע ולקצוות; רטט קצר כשנתפס בשלב
      const mid = sliderStops().slice(1, -1).find((s) => Math.abs(f - s) < 0.05);
      if (mid != null) f = mid; else if (f < 0.03) f = 0; else if (f > 0.97) f = 1;
      const was = sliderVal();
      if (mid != null && was !== mid) navigator.vibrate?.(8);
      if (f === was) return;
      setSlider(f);
      applyLayers();
    };
    // רק מהידית (פעם: נגיעה בכל מקום על הקו הזיזה – נגיעות בטעות): נגיעה רחוקה מהידית לא עושה כלום
    tr.addEventListener('pointerdown', (e) => {
      const r = tr.getBoundingClientRect(), x = r.right - sliderVal() * r.width;
      if (Math.abs(e.clientX - x) > 22) return;
      down = satDown = true; tr.setPointerCapture(e.pointerId); satTip(true); satBackArm();
    });
    tr.addEventListener('pointermove', (e) => { if (down) { at(e); satTip(true); } });
    const up = () => { if (down) satTip(false); down = satDown = false; satBackArm(); };
    tr.addEventListener('pointerup', up);
    tr.addEventListener('pointercancel', up);
  })();

  // ---------- הדוק התחתון: בית / רשימת מסלולים / מסלול / תכנון ----------
  const dock = { open: false, libOpen: false }; // open – פרטי המסלול פתוחים; libOpen – רשימת המסלולים פתוחה
  const dockEl = $('dock');
  function dockMode() {
    if (plan) return 'plan';
    if (active && route?.pts.length > 1) return 'route';
    return batchShown && batchQ ? 'areas' : 'lib'; // בחירה של מפות שמורות – כפתורים על המשבצת, לא בדוק
  }
  let lastMode = null;
  function renderDock() {
    const m = dockMode();
    if (m !== 'lib') clearFound();
    const modeChanged = !!lastMode && lastMode !== m;
    // מסלול פתוח בתצוגה – בודקים אם אתה לידו (הניווט מתחיל לבד); יוצאים ממנו – הבדיקות נעצרות
    if (m === 'route' && !active.nav) { if (renderDock.ar !== active) { renderDock.ar = active; cond.line = null; cond.key = null; routeNote(''); autoCheck(true); condCheck(); } }
    else if (renderDock.ar) { renderDock.ar = null; autoStop(); }
    if (modeChanged) { dockEl.classList.add('morph'); clearTimeout(renderDock.t); renderDock.t = setTimeout(() => dockEl.classList.remove('morph'), 400); }
    lastMode = m;
    for (const sec of $('dock-in').querySelectorAll(':scope > section')) sec.hidden = sec.dataset.mode !== m;
    dockEl.dataset.mode = m;
    // חיפוש – רק כשלא בתוך מסלול או בתכנון: בכניסה למסלול השורה מתכנסת לתוך ה-☰ (משמאל לימין), וביציאה נפתחת ממנו
    // חיפוש – רק כשלא בתוך מסלול או בתכנון: בכניסה למסלול השורה מתכנסת לתוך ה-☰ (משמאל לימין), וביציאה נפתחת ממנו
    layoutTools();
    if (modeChanged) closeSearch(); // (פעם: בכל renderDock מחוץ לרשימה – אין חיפוש במסלול; היום יש)
    syncRouteSlider();
    if (!fourStage()) layerPrefs.focus = 0; // "מסלול על מפה מעומעמת" → בשיטוט: "מפה"
    showSat();
    dockEl.classList.toggle('open', dock.open);
    if (m === 'route') renderRouteInfo();
    const ls = document.querySelector('#dock section[data-mode="lib"]');
    ls.classList.toggle('open', dock.libOpen);
    $('lib-head').setAttribute('aria-expanded', dock.libOpen);
    if (m === 'lib') renderLibrary();
    if (typeof syncBack === 'function') setTimeout(syncBack);
  }
  // פתיחה וסגירה של פרטי המסלול: הגובה עובר בהנפשה מהמקום שבו הוא עומד (גם באמצע גרירה) אל היעד
  const more = document.querySelector('#dock .r-more');
  const EASE = 'height .28s cubic-bezier(.22,1,.36,1)';
  function setDockOpen(on) {
    const from = more.offsetHeight;
    dock.open = on;
    if (!on) { clearScrub(); resetRange(); }
    renderDock(); // התוכן מצויר גם כשהוא סגור, כדי שאפשר יהיה למדוד אותו
    const to = on ? more.scrollHeight : 0;
    more.style.transition = 'none';
    more.style.height = from + 'px';
    void more.offsetHeight;
    more.style.transition = EASE;
    more.style.height = to + 'px';
    // בסוף: פתוח = גובה חופשי (כדי שתוכן שנוסף, כמו בחירת תיקייה, ייכנס); סגור = 0 מה-CSS
    const done = () => { more.removeEventListener('transitionend', done); if (dock.open === on) { more.style.transition = ''; more.style.height = on ? 'auto' : ''; } };
    more.addEventListener('transitionend', done);
    setTimeout(done, 400);
  }
  // ראשי = המסלולים: פתוח/סגור במקום. בפתיחה – הקטגוריות תמיד סגורות
  function setLibOpen(on) {
    if (on && !dock.libOpen) libOpen.clear();
    dock.libOpen = on;
    if (!on) clearSel();
    renderDock();
  }
  $('lib-head').addEventListener('click', () => { if (!libDragged) setLibOpen(!dock.libOpen); });
  // גרירה על הידית או על שורת "מסלולים": הרשימה נפתחת ונסגרת צמוד לאצבע;
  // בעזיבה – פתוח או סגור לפי המקום, ותנועה מהירה ממשיכה לכיוון שלה
  let libDragged = false;
  const libBody = $('lib-body');
  const EASE_L = 'grid-template-rows .3s cubic-bezier(.22,1,.36,1)';
  const libFull = () => libBody.firstElementChild.scrollHeight; // הרשימה כבר מוגבלת (fitLibList)
  for (const el of document.querySelectorAll('#dock .lib-pull')) {
    let y0 = null, h0 = 0, full = 0, track = [];
    el.addEventListener('pointerdown', (e) => {
      y0 = e.clientY; libDragged = false; track = [[e.clientY, e.timeStamp]];
      h0 = libBody.offsetHeight;
      if (!dock.libOpen) { libOpen.clear(); renderLibrary(); } // התוכן מוכן למדידה
      try { el.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    });
    el.addEventListener('pointermove', (e) => {
      if (y0 == null) return;
      const dy = e.clientY - y0;
      if (!libDragged && Math.abs(dy) < 6) return;
      if (!libDragged) full = libFull();
      libDragged = true;
      track.push([e.clientY, e.timeStamp]); if (track.length > 6) track.shift();
      libBody.style.transition = 'none';
      libBody.style.gridTemplateRows = Math.max(0, Math.min(full, h0 - dy)) + 'px';
    });
    const end = () => {
      if (y0 == null) return;
      y0 = null;
      if (!libDragged) return; // הקשה – מטופלת ב-click
      const [ya, ta] = track[0], [yb, tb] = track[track.length - 1];
      const v = (yb - ya) / Math.max(1, tb - ta);
      const open = Math.abs(v) > 0.3 ? v < 0 : libBody.offsetHeight > full / 2;
      // מסיימים בהנפשה מהמקום שבו האצבע עזבה, ואז חוזרים לשליטת ה-CSS
      libBody.style.transition = EASE_L;
      libBody.style.gridTemplateRows = (open ? full : 0) + 'px';
      setTimeout(() => { libBody.style.transition = ''; libBody.style.gridTemplateRows = ''; dock.libOpen = open; if (!open) clearSel(); renderDock(); }, 300);
      setTimeout(() => (libDragged = false), 350);
    };
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
  }

  // גרירה: הפרטים נפתחים ונסגרים צמוד לאצבע. בעזיבה – לפתוח או לסגור לפי המקום,
  // ותנועה מהירה (הַטָּלָה) ממשיכה לכיוון שלה. הקשה בלי תזוזה מחליפה מצב.
  // לאן חוזרים מכל מצב (בניווט ובתכנון עם נקודות – שואלים קודם)
  // "חזור" = שלב אחד אחורה: מבטלים את הדבר האחרון שנפתח, לא קופצים רמה שלמה
  function dockBack() {
    const m = dockMode();
    if (m === 'route') {
      if (sel) return cancelRange(); // הטווח (והזום) בגרף
      if (dock.open) return setDockOpen(false); // הגרף
      if (active?.nav) return ask(Tx('לעצור את הניווט?'), Tx('עצור'), stopNav); // שומרים מעצירה בטעות
      return exitRoute(); // לרשימה, כמו שהייתה
    }
    if (m === 'areas') return batchShown && batchQ ? ((batchShown = false), mapsChanged()) : clearMaps();
    if (m === 'plan') return wpMenu ? closeWpMenu() : plan?.hist.length ? undoPlan() : cancelPlan(); // הפעולה האחרונה; בלי שינויים – יציאה
    if (m === 'lib') {
      if (lsel.editing) { lsel.editing = false; return renderLibrary(); }
      if (lsel.kind) { clearSel(); return renderLibrary(); }
      if (libOpen.size) { // הקטגוריה שנפתחה אחרונה
        const c = [...libOpen].pop();
        libOpen.delete(c);
        for (const sec of document.querySelectorAll('#lib-list .cat')) if (sec.dataset.cat === c) catOpen(sec, false);
        return;
      }
      if (dock.libOpen) return setLibOpen(false);
    }
  }

  // ---------- כפתור "חזור" של הטלפון ----------
  // כשיש לאן לחזור, יש בהיסטוריה רשומה אחת שלנו; "חזור" מוריד אותה (popstate), ואנחנו עושים צעד אחד אחורה.
  // כשאין לאן לחזור – הרשומה יורדת, ו"חזור" הבא יוצא מהאפליקציה כרגיל.
  const openDialog = () => [...document.querySelectorAll('dialog[open]')].pop(); // העליון (אישור מעל השכבות)
  function canGoBack() {
    return !!(window.Cam?.isOpen() || openDialog() || ptMenu || sheetOpen() || !$('dock-ask').hidden || $('search-input').value || $('search').classList.contains('searching') || dlSel.size || areaSel.size || dockMode() !== 'lib' || dock.libOpen);
  }
  let backArmed = false, backIgnore = false;
  function syncBack() {
    const want = canGoBack();
    if (want && !backArmed) { history.pushState({ shvilim: 1 }, ''); backArmed = true; }
    else if (!want && backArmed) { backArmed = false; backIgnore = true; history.back(); }
  }
  addEventListener('popstate', () => {
    if (backIgnore) { backIgnore = false; return; }
    backArmed = false;
    const d = openDialog();
    if (window.Cam?.isOpen()) Cam.close();
    else if (d) d.close();
    else if (ptMenu) closePtMenu();
    else if (sheetOpen()) closeSheet();
    else if (!$('dock-ask').hidden) $('dock-ask').hidden = true;
    else if ($('search-input').value || $('search').classList.contains('searching')) closeSearch();
    else if ((dlSel.size || areaSel.size) && dockMode() === 'lib') { clearMaps(); dlLast = null; }
    else if (dlSel.size && dockMode() === 'plan') { clearMaps(); dlLast = null; planPend = null; }
    else dockBack();
    setTimeout(syncBack, 50); // אם עדיין יש לאן לחזור – שוב רשומה
  });
  // מעקב אחרי שינויים שמשפיעים על "יש לאן לחזור"
  for (const d of document.querySelectorAll('dialog')) { d.addEventListener('close', () => setTimeout(syncBack)); new MutationObserver(() => setTimeout(syncBack)).observe(d, { attributes: true, attributeFilter: ['open'] }); }
  new MutationObserver(() => setTimeout(syncBack)).observe($('dock-ask'), { attributes: true, attributeFilter: ['hidden'] });
  $('search-input').addEventListener('input', () => setTimeout(syncBack));

  // שאלה קצרה בראש הדוק: כן / המשך
  function ask(text, yes, fn) {
    const a = $('dock-ask');
    a.querySelector('span').textContent = text;
    a.querySelector('.yes').textContent = yes;
    a.querySelector('.yes').onclick = () => { a.hidden = true; fn(); };
    a.querySelector('.no').onclick = () => (a.hidden = true);
    a.hidden = false;
  }
  function attachDockDrag(el) {
    let y0 = null, h0 = 0, full = 0, moved = false, track = [];
    let book = false; // הספר פתוח – הגרירה בדוק מניעה את הנדנדה (הדוק מתארך, הספר מתקצר)
    el.addEventListener('pointerdown', (e) => {
      if (e.target.closest('input, button:not(.grip):not(.r-title), .r-title.story')) return;
      book = sheetOpen() && !sheetClosing;
      try { el.setPointerCapture(e.pointerId); } catch { /* ignore */ }
      if (book) return bookDrag.start(e, true);
      y0 = e.clientY; moved = false; track = [[e.clientY, e.timeStamp]];
      h0 = more.offsetHeight;
      full = more.scrollHeight;
    });
    el.addEventListener('pointermove', (e) => {
      if (book) return bookDrag.move(e);
      if (y0 == null) return;
      const dy = e.clientY - y0;
      if (!moved && Math.abs(dy) < 6) return;
      // במסלול סיפור, כשהגרף כבר פתוח: משיכה נוספת למעלה פותחת את הספר עם האצבע, והגרף והנתונים מתקפלים (ההפך מסגירת הספר)
      if (!moved && dy < 0 && story && dock.open && !sheetOpen() && dockMode() === 'route') {
        book = true; y0 = null;
        prepSheet(sheetPage());
        return bookDrag.start(e, false, true);
      }
      moved = true;
      track.push([e.clientY, e.timeStamp]);
      if (track.length > 6) track.shift();
      more.style.transition = 'none';
      more.style.height = Math.max(0, Math.min(full, h0 - dy)) + 'px';
    });
    const end = (e) => {
      if (book) { book = false; return bookDrag.end(e); }
      if (y0 == null) return;
      const dy = e.clientY - y0;
      y0 = null;
      if (!moved) return setDockOpen(!dock.open);
      const [ya, ta] = track[0], [yb, tb] = track[track.length - 1];
      const v = (yb - ya) / Math.max(1, tb - ta); // פיקסלים למילישנייה; שלילי = למעלה
      setDockOpen(Math.abs(v) > 0.3 ? v < 0 : more.offsetHeight > full / 2);
    };
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
  }
  attachDockDrag($('r-grip'));
  attachDockDrag($('ri-stats'));
  attachDockDrag(document.querySelector('#dock .r-title-row'));

  // גובה הדוק נקבע לפי התוכן ועובר ברכות (בזמן גרירת פרטי המסלול – צמוד, בלי השהיה).
  // גם משתנה CSS, כדי שקנה המידה וזכויות היוצרים יישבו מעליו
  const dockIn = $('dock-in');
  // המשתנים נקבעים רק על האלמנטים שצמודים לדוק – לא על html: משתנה על html מחשב מחדש את הסגנון של כל הדף,
  // ובהנפשה (פתיחת קטגוריה, גרירה) זה קרה בכל פריים – כ-20 מ"ש לפריים בטלפון, והתנועה קרטעה
  const dockVars = {};
  let barGeo = null; // syncBar: מה שנמדד בפעם האחרונה – הכלים, מיקום, הסליידר וגובה הדוק
  const setDockVar = (k, v) => {
    if (dockVars[k] === v) return;
    dockVars[k] = v;
    for (const e of document.querySelectorAll('.maplibregl-ctrl-bottom-left, .maplibregl-ctrl-bottom-right, #fabs, #story-sheet, #sat-v')) e.style.setProperty(k, v);
  };
  new ResizeObserver(() => {
    const h = dockIn.offsetHeight;
    dockEl.style.height = h + 'px';
    setDockVar('--dock-h', h + 'px');
  }).observe(dockIn);
  // מיקום/מצפן צמודים לדוק – לפי הגובה בפועל בכל פריים (גם בזמן הנפשה וגרירה), בלי השהיה
  // בזמן הנפשה – בלי לקרוא מיקומים מהדף (קריאה מכריחה חישוב פריסה נוסף בכל פריים – ~9 מ"ש בטלפון):
  // מיקום והסליידר רק זזים אנכית עם הדוק, אז syncBar מחשב מהמיקומים שנמדדו לאחרונה + ההפרש בגובה
  new ResizeObserver((es) => {
    const e = es[es.length - 1], h = e.borderBoxSize?.[0]?.blockSize ?? dockEl.offsetHeight;
    setDockVar('--dock-now', h + 'px');
    try { syncBar(h); } catch { /* לפני ההפעלה */ }
  }).observe(dockEl);
  renderDock();

  // ---------- כלים: עיגול ☰ בקצה הימני של שורת החיפוש (וכשאין חיפוש – באותו מקום) ----------
  // נגיעה פותחת: הכלים צומחים ממנו כעיגולים במרחקים שווים (--i = המקום בעמודה, לעיכוב ולמרחק).
  // נשאר פתוח עד נגיעה נוספת – לא נסגר לבד, גם לא ב"חזור"
  const knife = $('controls');
  let knifeOpen = false;
  // העיגולים לא זזים מה-☰: כל אחד גדל במקומו (אחד אחרי השני), ונעלם באותה צורה. כשסגור נשארים רק "נעוצים":
  // מצפן (המפה מסובבת / במצב מצפן) ומיקום (GPS פועל והמפה זזה ממך) – ועולים למקום הפנוי הראשון
  function pinned(b) {
    if (b.id === 'btn-iso-dirt') return layerPrefs.isoDirt; // בידוד דלוק – נשאר על המסך, שיהיה ברור שהמפה מסוננת
    if (b.id === 'btn-iso-marked') return layerPrefs.isoMarked;
    if (b.id === 'btn-iso-bike') return layerPrefs.isoBike;
    return false;
  }
  function layoutTools() {
    const STAGGER = 30; // מ"ש בין כפתור לכפתור (בתוך הפונקציה – היא נקראת גם לפני שהקוד כאן רץ)
    const col = document.querySelector('#controls .kcol');
    const ctl = col.closest('#controls');
    const open = ctl.classList.contains('open');
    const all = [...col.children].filter((b) => !b.hidden);
    for (const b of col.children) if (b.hidden && b.classList.contains('on')) {
      b.style.setProperty('--d', '0ms');
      b.classList.remove('on');
      (layoutTools.shown || new Set()).delete(b);
    }
    const show = open ? all : all.filter(pinned);
    const now = new Set(show);
    let n = 0, k = 0;
    for (const b of all) {
      const on = now.has(b), was = (layoutTools.shown || new Set()).has(b);
      if (on) b.style.setProperty('--slot', show.indexOf(b));
      // עיכוב: מי שמופיע – לפי הסדר מלמעלה; מי שנעלם – מלמטה למעלה
      b.style.setProperty('--d', on && !was ? (n++) * STAGGER + 'ms' : !on && was ? (all.length - all.indexOf(b)) * 25 + 'ms' : '0ms');
      b.classList.toggle('on', on);
      k++;
    }
    layoutTools.shown = now; // (מאפיין ולא let – נקרא גם מ-renderDock לפני שהשורה הזו רצה)
    col.style.height = Math.max(0, show.length * 50 - 10) + 'px'; // --kt (40) + רווח 10
    // בהיר/כהה – מתחת לכפתורים, גדל אחריהם (הסליידר עבר לשורה שליד הדוק – v291)
    const th = $('btn-theme');
    th.style.setProperty('--d', open ? all.length * STAGGER + 'ms' : '0ms');
    th.classList.toggle('on', open);
    // מיקום – תמיד; מצפן – רק כשהמפה מסובבת או במצב מצפן; כשהדוק תופס את רוב המסך – נעלמים
    try { compassBtn(); } catch { /* לפני ההפעלה */ }
    syncBar();
  }
  // השורה שליד הדוק (מיקום/מצפן, הסליידר): נעלמת רק כשהיא מגיעה לכלים – לעמודה הפתוחה או ל-☰/שורת החיפוש
  // (v291: "כל עוד אין התנגשות"; פעם: גם כשהדוק תפס יותר מ-55% מהמסך וכשרשימת המסלולים פתוחה). נקרא גם בכל שינוי גובה של הדוק
  function syncBar(dockH) {
    let g = barGeo;
    if (dockH == null || !g) {
      // v344: הכלים – שורה אחת למעלה (במקום שורת החיפוש)
      const kr = document.querySelector('#controls .ktools').getBoundingClientRect(), mr = kr;
      const kBottom = kr.bottom;
      const r = (el) => { const b = el.getBoundingClientRect(); return { top: b.top, left: b.left, right: b.right }; };
      g = barGeo = { kr, mr, kBottom, fr: r($('fabs')), sr: r($('sat-v')), h: dockEl.offsetHeight };
      dockH = g.h;
    }
    const dy = g.h - dockH; // הדוק גדל – הם עולים
    const { kr, mr, kBottom } = g;
    const hits = (r, x0, x1, y1) => r.right > x0 - 8 && r.left < x1 + 8 && r.top + dy < y1 + 8;
    $('fabs').classList.toggle('away', hits(g.fr, Math.min(kr.left, mr.left), Math.max(kr.right, mr.right), kBottom) || g.fr.top + dy < mr.bottom + 8);
    // הסליידר – רק כשמגיע לשורת החיפוש / ל-☰ (באותו גובה)
    $('sat-v').classList.toggle('away', g.sr.top + dy < mr.bottom + 8 || hits(g.sr, kr.left, kr.right, kBottom));
  }
  addEventListener('resize', () => { barGeo = null; });
  function setKnife(on) {
    knifeOpen = on;
    const col = knife.querySelector('.kcol');
    col.classList.add('snap');
    knife.classList.toggle('open', knifeOpen);
    layoutTools();
    clearTimeout(setKnife.t); setKnife.t = setTimeout(() => col.classList.remove('snap'), 600);
    $('btn-menu').setAttribute('aria-expanded', knifeOpen);
  }
  $('btn-menu').addEventListener('click', () => setKnife(!knifeOpen));
  // האפליקציה נפתחת עם סרגל הכלים פתוח (הכפתורים מצטיירים אחרי שהמפה עלתה)
  mapReady.then(() => setTimeout(() => setKnife(true), 250));
  $('search-input').addEventListener('focus', () => setKnife(false)); // תוצאות החיפוש נפתחות מתחת – בלי עיגולים מעליהן
  // מצב ה-GPS, המעקב והסיבוב משתנים בכמה מקומות – בדיקה זולה מעדכנת את העיגולים ה"נעוצים"
  map.on('rotate', layoutTools);
  setInterval(layoutTools, 1000);

  // ---------- הפעלה ----------
  // שחזור המסלול הפעיל (וגם מסלול GPX מגרסה קודמת)
  // אחרי עדכון מסלולי הסיפור (קבצים מקומיים – מהיר), כדי שמסלול פתוח יקבל את הגרסה החדשה
  Promise.race([storiesReady, new Promise((res) => setTimeout(res, 1500))]).then(() => Promise.all([db.get('active').catch(() => null), db.get('gpx').catch(() => null), libLoad().catch(() => [])])).then(([a, t, lib]) => {
    // מסלול סיפור שהדרך שלו עודכנה בספרייה (גרסה חדשה של הסיפור) – נפתח בדרך החדשה (לא בניווט)
    const L = a?.story && lib.find((r) => r.id === (a.libId ?? a.id));
    if (L && !a.nav && (a.story.v || 1) < (L.story?.v || 1)) {
      Object.assign(a, { story: L.story, segs: L.segs, opts: L.opts, len: L.len, name: L.name });
      delete a.wps; delete a.auto; delete a.lc;
      db.set('active', a);
    }
    // v329: נפתחים עם מסלול טעון – מיד זום ומרכוז על המעטפת שלו (בלי תנועה; בניווט – המעקב אחרי המיקום)
    if (a) setActive(a, { save: false }).then(() => { if (!a.nav && active === a) requestAnimationFrame(() => requestAnimationFrame(() => fitRoute({ duration: 0 }))); });
    else if (t) showGpx(t, false);
  }).catch(console.error);
  Platform.persistStorage();

  // ---------- לחיצה נראית (v355, "צריך שכפתורים 'יילחצו' שלוחצים עליהם") ----------
  // אייקון בשורת הדוק – הקו מתעבה ונצבע בצבע ההדגשה לרגע; כפתור רגיל – גם הכפתור מקבל גוון.
  // לפחות 140 מ"ש גם בנגיעה מהירה, ואז דועך (משתנה --tapA, @property ב-style.css)
  {
    const TAP_SEL = 'button, a.ss-go';
    const NO_COL = '.danger, .primary, .armed, .rexit, .rzoom, .ss-go, .wp-grp .on, .seg .on, .pressed, .active, .gps-on, :disabled';
    const TAP_MIN = 140, TAP_OUT = 320;
    document.addEventListener('pointerdown', (e) => {
      if (e.button > 0) return;
      const b = e.target.closest?.(TAP_SEL);
      if (!b || b.disabled) return;
      clearTimeout(b._tapT);
      b.classList.remove('tap-out');
      b.classList.toggle('tap-c', !b.matches(NO_COL));
      b.classList.add('tap');
      const t0 = performance.now();
      const up = () => {
        removeEventListener('pointerup', up, true); removeEventListener('pointercancel', up, true);
        b._tapT = setTimeout(() => {
          b.classList.replace('tap', 'tap-out');
          b._tapT = setTimeout(() => b.classList.remove('tap-out', 'tap-c'), TAP_OUT);
        }, Math.max(0, TAP_MIN - (performance.now() - t0)));
      };
      addEventListener('pointerup', up, true); addEventListener('pointercancel', up, true);
    }, true);
  }
})();
