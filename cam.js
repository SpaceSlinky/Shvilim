/* מצלמה לסיפור הדרך – כלי של כותב הסיפורים (v362, "אופציה לצלם תמונות בשטח בכדי להעלות לסיפור הדרך…
   המצלמה תצלם את התמונה מראש בתוך מסגרת מתאימה לאפליקציה (יש אפשרות זום באפליקציה) עם מידע מהג'יפיאס").
   - הכפתור – רק בטלפון שבו הודלק בלוח הפיתוח (localStorage `camOn`): בספר (בכל עמוד של נקודה) ובשורת האייקונים בדוק.
   - מסגרת 4:3 לרוחב – כמו הגלריה בראש עמוד בספר; מה שבמסגרת הוא מה שנשמר. טלפון לרוחב – כל הפריים, מסובב.
   - זום בצביטה: זום של המצלמה עצמה כשיש (`zoom` ב-capabilities), אחרת חיתוך.
   - מיקום מדויק (GPS רציף כל עוד המצלמה פתוחה – הטוב ביותר מ-10 השניות האחרונות) וכיוון המצלמה (מצפן).
   - נשמר בטלפון (IndexedDB `cam:<ts>` = { meta, web, full, up }) ומועלה מהלוח לענף `photos` ברפו
     (GitHub, טוקן שהמשתמש מדביק בלוח – רק בטלפון; לא בקוד). אחרי ההעלאה – רק המידע נשאר, בלי התמונות. */
(function () {
  'use strict';
  const REPO = 'SpaceSlinky/Shvilim', BRANCH = 'photos';
  const WEB_W = 1600, Q_FULL = 0.92, Q_WEB = 0.85, DZ_MAX = 4;

  // ---------- אחסון (אותו IndexedDB של האפליקציה) ----------
  let dbp;
  const open = () => (dbp ||= new Promise((res, rej) => {
    const r = indexedDB.open('hike', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  }));
  const tx = async (mode, fn) => {
    const d = await open();
    return new Promise((res, rej) => {
      const t = d.transaction('kv', mode), q = fn(t.objectStore('kv'));
      t.oncomplete = () => res(q && q.result);
      t.onerror = () => rej(t.error);
    });
  };
  const put = (k, v) => tx('readwrite', (s) => s.put(v, k));
  const get = (k) => tx('readonly', (s) => s.get(k));
  const del = (k) => tx('readwrite', (s) => s.delete(k));
  async function all() {
    const d = await open();
    return new Promise((res, rej) => {
      const t = d.transaction('kv', 'readonly'), st = t.objectStore('kv'), r = IDBKeyRange.bound('cam:', 'cam:￿');
      const ks = st.getAllKeys(r), vs = st.getAll(r);
      t.oncomplete = () => res(ks.result.map((k, i) => [k, vs.result[i]]));
      t.onerror = () => rej(t.error);
    });
  }
  const ls = (k, v) => { try { if (v === undefined) return localStorage.getItem(k); if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch { /* ignore */ } return null; };
  const on = () => ls('camOn') === '1';

  // ---------- עזר ----------
  const el = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; };
  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const hav = (a, b) => {
    const R = 6371000, r = Math.PI / 180, dLa = (b[1] - a[1]) * r, dLo = (b[0] - a[0]) * r;
    const h = Math.sin(dLa / 2) ** 2 + Math.cos(a[1] * r) * Math.cos(b[1] * r) * Math.sin(dLo / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  };
  const photosWord = (n) => (n === 1 ? 'תמונה אחת' : `${n} תמונות`);
  const zoomTxt = (z) => '×' + (Math.abs(z - Math.round(z)) < 0.05 ? Math.round(z) : z.toFixed(1));
  const toBlob = (cv, q) => new Promise((res) => cv.toBlob(res, 'image/jpeg', q));
  function scaled(src, sw, sh, maxW) {
    const k = Math.min(1, maxW / Math.max(sw, sh)), cv = document.createElement('canvas');
    cv.width = Math.round(sw * k); cv.height = Math.round(sh * k);
    const g = cv.getContext('2d'); g.imageSmoothingQuality = 'high'; g.drawImage(src, 0, 0, cv.width, cv.height);
    return cv;
  }
  const CAM_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 8.5A1.5 1.5 0 0 1 5.5 7h2.3l1.4-2h5.6l1.4 2h2.3A1.5 1.5 0 0 1 20 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 17.5z"/><circle cx="12" cy="13" r="3.5"/></svg>';
  const TRASH_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 7h14M10 7V5h4v2M7 7l1 12h8l1-12M10.5 10.5v6M13.5 10.5v6"/></svg>';

  // ---------- המסך ----------
  let ui = null, st = null, onState = () => {};
  // st: { tgt, stream, track, hw, z, fixes[], denied, head, tilt, side, busy, last }
  function build() {
    ui = el('div', 'cam');
    ui.id = 'cam'; ui.hidden = true;
    ui.innerHTML = `
      <div class="cam-top"><span class="cam-tgt"></span><button type="button" class="cam-x" aria-label="סגירת המצלמה">✕</button></div>
      <div class="cam-stage"><div class="cam-frame"><video class="cam-v" playsinline muted autoplay></video><div class="cam-flash"></div></div>
        <p class="cam-err" hidden>המצלמה לא נפתחה כאן – לצלם באפליקציית המצלמה</p></div>
      <div class="cam-info"><span class="cam-loc"></span><span class="cam-z" dir="ltr"></span></div>
      <div class="cam-msg"></div>
      <div class="cam-bar"><img class="cam-th" alt="" hidden><button type="button" class="cam-shot" aria-label="צילום"></button>
        <button type="button" class="cam-alt">אפליקציית המצלמה</button></div>
      <input type="file" accept="image/*" capture="environment" class="cam-file" hidden>`;
    document.body.append(ui);
    const q = (s) => ui.querySelector(s);
    q('.cam-x').onclick = () => close();
    q('.cam-shot').onclick = () => shoot();
    q('.cam-alt').onclick = () => q('.cam-file').click();
    q('.cam-file').onchange = (e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) fromFile(f); };
    // צביטה – זום
    const fr = q('.cam-frame'), pts = new Map();
    let p0 = null;
    const dist = () => { const [a, b] = [...pts.values()]; return Math.hypot(a.x - b.x, a.y - b.y); };
    fr.addEventListener('pointerdown', (e) => { pts.set(e.pointerId, { x: e.clientX, y: e.clientY }); if (pts.size === 2) p0 = { d: dist(), z: st.z }; });
    fr.addEventListener('pointermove', (e) => {
      if (!pts.has(e.pointerId)) return;
      pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pts.size === 2 && p0) setZoom(p0.z * dist() / (p0.d || 1));
    });
    const up = (e) => { pts.delete(e.pointerId); if (pts.size < 2) p0 = null; };
    fr.addEventListener('pointerup', up); fr.addEventListener('pointercancel', up);
    q('.cam-z').onclick = () => setZoom(1);
  }

  function zr() { // טווח הזום
    if (st.hw) return [st.hw.min, st.hw.max];
    return [1, DZ_MAX];
  }
  let zPend = null;
  function setZoom(z) {
    const [lo, hi] = zr();
    st.z = Math.min(hi, Math.max(lo, z));
    ui.querySelector('.cam-z').textContent = zoomTxt(st.z);
    if (st.hw) {
      if (zPend) return;
      zPend = requestAnimationFrame(() => { zPend = null; st.track?.applyConstraints({ advanced: [{ zoom: st.z }] }).catch(() => {}); });
    } else ui.querySelector('.cam-v').style.transform = `scale(${st.z})`;
  }

  async function startStream() {
    const v = ui.querySelector('.cam-v');
    ui.querySelector('.cam-err').hidden = true;
    try {
      const s = await navigator.mediaDevices.getUserMedia({ audio: false,
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 4032 }, height: { ideal: 3024 } } });
      if (!st) { s.getTracks().forEach((t) => t.stop()); return; }
      st.stream = s; st.track = s.getVideoTracks()[0];
      const caps = st.track.getCapabilities?.() || {};
      st.hw = caps.zoom && caps.zoom.max > caps.zoom.min ? { min: caps.zoom.min, max: caps.zoom.max } : null;
      v.srcObject = s;
      await v.play().catch(() => {});
      setZoom(st.hw ? Math.max(st.hw.min, Math.min(st.z, st.hw.max)) : st.z);
      ui.classList.remove('nocam');
    } catch {
      ui.classList.add('nocam');
      ui.querySelector('.cam-err').hidden = false;
    }
  }
  function stopStream() {
    st?.stream?.getTracks().forEach((t) => t.stop());
    if (st) { st.stream = null; st.track = null; }
    if (ui) ui.querySelector('.cam-v').srcObject = null;
  }

  // ---------- מיקום וכיוון ----------
  function onPos(p) {
    if (!st) return;
    const c = p.coords;
    st.fixes.push({ t: Math.min(Date.now(), p.timestamp || Date.now()), lon: c.longitude, lat: c.latitude, acc: c.accuracy, alt: c.altitude, altAcc: c.altitudeAccuracy });
    if (st.fixes.length > 60) st.fixes.shift();
    st.denied = false;
    paintInfo();
  }
  function onPosErr(e) { if (st && e?.code === 1) { st.denied = true; paintInfo(); } }
  function bestFix() {
    const now = Date.now(), f = st.fixes, recent = f.filter((x) => now - x.t < 10000);
    const pick = (recent.length ? recent : f.slice(-1)).reduce((a, b) => (!a || b.acc < a.acc ? b : a), null);
    return pick ? { ...pick, age: Math.round((now - pick.t) / 1000) } : null;
  }
  // כיוון המצלמה האחורית (הוקטור −z של הטלפון) מ-alpha/beta/gamma מוחלטים: מעלות מהצפון, וזווית מעל האופק
  function onOri(e) {
    if (e.alpha == null || (e.type === 'deviceorientation' && !e.absolute)) return;
    const r = Math.PI / 180, a = e.alpha * r, b = e.beta * r, g = e.gamma * r;
    const cx = -Math.cos(a) * Math.sin(g) - Math.sin(a) * Math.sin(b) * Math.cos(g);
    const cy = -Math.sin(a) * Math.sin(g) + Math.cos(a) * Math.sin(b) * Math.cos(g);
    const cz = -Math.cos(b) * Math.cos(g);
    st.head = ((Math.atan2(cx, cy) / r) + 360) % 360;
    st.tilt = Math.asin(Math.max(-1, Math.min(1, cz))) / r;
  }
  // טלפון לרוחב (המסך נעול לאורך): לפי כוח הכובד. x חיובי – הצד הימני למעלה
  function onMotion(e) {
    const g = e.accelerationIncludingGravity;
    if (!g || g.x == null) return;
    const ax = Math.abs(g.x), ay = Math.abs(g.y);
    const side = ax > ay * 1.6 && ax > 5 ? (g.x > 0 ? 1 : -1) : ay > ax * 1.6 ? 0 : st.side; // באמצע – נשאר כמו שהיה
    if (side !== st.side) { st.side = side; ui.classList.toggle('side', !!side); }
  }

  // ---------- לאן התמונה הולכת ----------
  function target() {
    const t = st.tgt;
    if (t.pt) return { pt: t.pt, near: false };
    const f = bestFix();
    if (f && t.pts?.length) {
      let best = null;
      for (const p of t.pts) { const d = hav([f.lon, f.lat], p.coord); if (!best || d < best.d) best = { p, d }; }
      if (best && best.d < 400) return { pt: best.p, near: true };
    }
    return { pt: null };
  }
  function paintInfo() {
    if (!ui || !st) return;
    const tg = target(), f = bestFix();
    ui.querySelector('.cam-tgt').textContent = tg.pt ? `${tg.near ? 'לנקודה הקרובה: ' : 'לנקודה '}${tg.pt.n} · ${tg.pt.name}` : `למסלול ${st.tgt.name}`;
    ui.querySelector('.cam-loc').textContent = st.denied && !f ? 'בלי מיקום – אין הרשאה' : f ? `מיקום ±${Math.max(1, Math.round(f.acc))} מ'` : 'מחפש מיקום…';
    ui.querySelector('.cam-loc').classList.toggle('good', !!f && f.acc <= 10);
  }

  // ---------- צילום ----------
  async function shoot() {
    const v = ui.querySelector('.cam-v');
    if (!st || st.busy || !v.videoWidth) return;
    st.busy = true;
    const fl = ui.querySelector('.cam-flash'); fl.classList.remove('go'); void fl.offsetWidth; fl.classList.add('go');
    try { navigator.vibrate?.(15); } catch { /* ignore */ }
    try {
      // מה שבמסגרת: object-fit: cover על מסגרת ביחס A (רוחב/גובה על המסך), ועוד זום חיתוך
      const fr = ui.querySelector('.cam-frame').getBoundingClientRect(), A = fr.width / fr.height;
      const vw = v.videoWidth, vh = v.videoHeight;
      let cw = vw, ch = vh;
      if (vw / vh > A) cw = vh * A; else ch = vw / A;
      const dz = st.hw ? 1 : st.z;
      cw /= dz; ch /= dz;
      const sx = (vw - cw) / 2, sy = (vh - ch) / 2;
      const rot = st.side; // 1 – לסובב נגד כיוון השעון, −1 – עם
      const cv = document.createElement('canvas');
      cv.width = Math.round(rot ? ch : cw); cv.height = Math.round(rot ? cw : ch);
      const g = cv.getContext('2d');
      if (rot) { g.translate(cv.width / 2, cv.height / 2); g.rotate(-rot * Math.PI / 2); g.drawImage(v, sx, sy, cw, ch, -cw / 2, -ch / 2, cw, ch); }
      else g.drawImage(v, sx, sy, cw, ch, 0, 0, cw, ch);
      const full = await toBlob(cv, Q_FULL), web = await toBlob(scaled(cv, cv.width, cv.height, WEB_W), Q_WEB);
      await save({ full, web, w: cv.width, h: cv.height, src: 'frame', zoom: Math.round(st.z * 100) / 100 });
    } catch (e) {
      msg('לא נשמרה: ' + (e?.message || e));
    } finally { if (st) st.busy = false; }
  }
  // מאפליקציית המצלמה: הקובץ המקורי כמו שהוא, ועותק קטן לתצוגה
  async function fromFile(f) {
    if (!st) return;
    st.busy = true;
    try {
      let bmp;
      try { bmp = await createImageBitmap(f, { imageOrientation: 'from-image' }); } catch { bmp = await createImageBitmap(f); }
      const web = await toBlob(scaled(bmp, bmp.width, bmp.height, WEB_W), Q_WEB);
      await save({ full: f, web, w: bmp.width, h: bmp.height, src: 'native', zoom: null });
      bmp.close?.();
    } catch (e) {
      msg('לא נשמרה: ' + (e?.message || e));
    } finally { if (st) st.busy = false; if (st && !st.stream && !document.hidden) startStream(); }
  }
  async function save(x) {
    const ts = Date.now(), f = bestFix(), tg = target(), t = st.tgt;
    const meta = {
      ts, time: new Date(ts).toISOString(), route: { id: t.id, name: t.name, slug: t.slug },
      pt: tg.pt ? { n: tg.pt.n, name: tg.pt.name, coord: tg.pt.coord, near: !!tg.near } : null,
      loc: f ? { lon: +f.lon.toFixed(7), lat: +f.lat.toFixed(7), acc: Math.round(f.acc * 10) / 10, alt: f.alt != null ? Math.round(f.alt * 10) / 10 : null,
        altAcc: f.altAcc != null ? Math.round(f.altAcc) : null, age: f.age } : null,
      heading: st.head != null ? Math.round(st.head) : null, tilt: st.tilt != null ? Math.round(st.tilt) : null,
      along: f && t.locate ? t.locate([f.lon, f.lat]) : null,
      w: x.w, h: x.h, zoom: x.zoom, src: x.src, side: st.side || 0,
    };
    await put('cam:' + ts, { meta, web: x.web, full: x.full, up: 0 });
    const th = ui.querySelector('.cam-th');
    if (st.last) URL.revokeObjectURL(st.last);
    st.last = URL.createObjectURL(x.web); th.src = st.last; th.hidden = false;
    if (!meta.loc) return msg('נשמרה ✓ · בלי מיקום');
    const n = (await all()).filter(([, r]) => r.meta.route.id === t.id && (meta.pt ? r.meta.pt?.n === meta.pt.n : true)).length;
    msg(`נשמרה ✓ · ${photosWord(n)} ${meta.pt ? 'לנקודה הזו' : 'במסלול'}`);
  }
  let msgT;
  function msg(s) {
    const m = ui.querySelector('.cam-msg');
    m.textContent = s; m.classList.add('show');
    clearTimeout(msgT); msgT = setTimeout(() => m.classList.remove('show'), 2600);
  }

  // ---------- פתיחה / סגירה ----------
  function onVis() {
    if (!st) return;
    if (document.hidden) stopStream(); else if (!st.stream && !st.busy) startStream();
  }
  // tgt: { id, name, slug, pt: {n,name,coord}|null, pts: [...], locate(lonlat) → מטרים מההתחלה }
  function openCam(tgt) {
    if (!ui) build();
    if (st) return;
    st = { tgt, z: 1, fixes: [], denied: false, head: null, tilt: null, side: 0, busy: false, last: null };
    ui.hidden = false; ui.classList.remove('side', 'nocam');
    ui.querySelector('.cam-th').hidden = true;
    ui.querySelector('.cam-msg').classList.remove('show');
    ui.querySelector('.cam-v').style.transform = '';
    paintInfo(); setZoom(1);
    startStream();
    // מיקום מיד (גם מה-GPS של הניווט, עד 15 שנ'), ואז רציף ומדויק
    navigator.geolocation?.getCurrentPosition((x) => st && onPos(x), (e) => st && onPosErr(e), { enableHighAccuracy: true, maximumAge: 15000, timeout: 20000 });
    st.watch = navigator.geolocation?.watchPosition(onPos, onPosErr, { enableHighAccuracy: true, maximumAge: 0, timeout: 30000 });
    addEventListener('deviceorientationabsolute', onOri);
    if (!('ondeviceorientationabsolute' in window)) addEventListener('deviceorientation', onOri);
    addEventListener('devicemotion', onMotion);
    document.addEventListener('visibilitychange', onVis);
    st.tick = setInterval(paintInfo, 2000);
    onState();
  }
  function close() {
    if (!st) return;
    stopStream();
    if (st.watch != null) navigator.geolocation.clearWatch(st.watch);
    removeEventListener('deviceorientationabsolute', onOri); removeEventListener('deviceorientation', onOri);
    removeEventListener('devicemotion', onMotion);
    document.removeEventListener('visibilitychange', onVis);
    clearInterval(st.tick);
    if (st.last) URL.revokeObjectURL(st.last);
    st = null; ui.hidden = true;
    onState();
  }

  // ---------- העלאה ל-GitHub ----------
  const b64 = (blob) => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(',')[1]); r.onerror = () => rej(r.error); r.readAsDataURL(blob); });
  const stamp = (ts) => new Date(ts).toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  class UpErr extends Error {}
  async function putFile(token, path, content, message) {
    let r;
    try {
      r = await fetch(`https://api.github.com/repos/${REPO}/contents/${path.split('/').map(encodeURIComponent).join('/')}`, {
        method: 'PUT', headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json' },
        body: JSON.stringify({ message, content, branch: BRANCH }) });
    } catch { throw new UpErr('אין רשת'); }
    if (r.ok) return;
    if (r.status === 422) { const j = await r.json().catch(() => ({})); if (/sha/i.test(j.message || '')) return; } // כבר קיים – הועלה בפעם קודמת
    if (r.status === 401) throw new UpErr('הטוקן לא תקין');
    if (r.status === 403 || r.status === 404) throw new UpErr('לטוקן אין הרשאת כתיבה לרפו');
    throw new UpErr('שגיאה ' + r.status);
  }
  async function upload(onStep) {
    const token = ls('camToken');
    if (!token) throw new UpErr('אין טוקן');
    if (!navigator.onLine) throw new UpErr('אין רשת');
    const list = (await all()).filter(([, r]) => !r.up).sort((a, b) => a[1].meta.ts - b[1].meta.ts);
    let k = 0;
    for (const [key, r] of list) {
      onStep?.(++k, list.length);
      const m = r.meta, base = `photos/${m.route.slug}/${stamp(m.ts)}${m.pt ? '-p' + m.pt.n : ''}`;
      const ext = r.full?.type === 'image/png' ? 'png' : 'jpg';
      await putFile(token, `${base}.${ext}`, await b64(r.full || r.web), `photo: ${m.route.slug}${m.pt ? ' p' + m.pt.n : ''}`);
      await putFile(token, `${base}.json`, btoa(unescape(encodeURIComponent(JSON.stringify({ ...m, file: base.split('/').pop() + '.' + ext }, null, 1)))), `photo meta: ${m.route.slug}`);
      await put(key, { meta: m, up: 1 }); // אחרי ההעלאה – רק המידע (בלי התמונות)
    }
    return list.length;
  }

  // ---------- הלשונית בלוח הפיתוח ----------
  let upBusy = false, upMsg = '';
  async function panel(box) {
    const tok = ls('camToken');
    const rows = await all().catch(() => []);
    const pend = rows.filter(([, r]) => !r.up).sort((a, b) => b[1].meta.ts - a[1].meta.ts), done = rows.length - pend.length;
    const size = pend.reduce((s, [, r]) => s + (r.full?.size || 0) + (r.web?.size || 0), 0);
    const mb = (size / 1048576).toFixed(1);
    box.innerHTML = `
      <label class="dv-camsw"><input type="checkbox" class="dv-camon"${on() ? ' checked' : ''}><span>כפתור מצלמה</span><i>בספר ובשורת האייקונים – רק בטלפון הזה</i></label>
      <div class="dv-cgrp"><b>טוקן GitHub להעלאה</b>
        ${tok ? `<div class="dv-line"><span>שמור: <bdi dir="ltr">••••${esc(tok.slice(-4))}</bdi></span><button class="dv-tokdel">מחיקת הטוקן</button></div>`
          : `<div class="dv-line"><input type="password" class="dv-tok" placeholder="מדביקים כאן את הטוקן" autocomplete="off" dir="ltr"><button class="dv-toksave">שמירה</button></div>`}
        <div class="dv-note">הטוקן שמור בטלפון הזה בלבד</div></div>
      <div class="dv-cgrp"><div class="dv-line"><span class="dv-pend">${pend.length ? `${photosWord(pend.length)} ממתינות להעלאה · <bdi dir="ltr">${mb} MB</bdi>` : 'אין תמונות להעלאה'}</span>
        ${pend.length ? `<button class="dv-up"${upBusy || !tok ? ' disabled' : ''}>העלאה</button>` : ''}</div>
        <div class="dv-upmsg">${esc(upMsg)}</div>
        ${done ? `<div class="dv-note">הועלו בסך הכול: ${done}</div>` : ''}
        <div class="dv-camlist"></div></div>`;
    const q = (s) => box.querySelector(s);
    q('.dv-camon').onchange = (e) => { ls('camOn', e.target.checked ? '1' : null); dispatchEvent(new Event('camchange')); };
    if (q('.dv-toksave')) q('.dv-toksave').onclick = () => { const v = q('.dv-tok').value.trim(); if (v) { ls('camToken', v); panel(box); } };
    if (q('.dv-tokdel')) q('.dv-tokdel').onclick = () => { ls('camToken', null); panel(box); };
    if (q('.dv-up')) q('.dv-up').onclick = async () => {
      upBusy = true; q('.dv-up').disabled = true;
      try {
        const n = await upload((k, t) => { upMsg = `מעלה ${k} מתוך ${t}…`; const m = q('.dv-upmsg'); if (m) m.textContent = upMsg; });
        upMsg = `הועלו ${photosWord(n)} ✓`;
      } catch (e) { upMsg = 'ההעלאה נכשלה: ' + (e instanceof UpErr ? e.message : e?.message || e); }
      upBusy = false;
      if (box.isConnected) panel(box);
    };
    const lst = q('.dv-camlist'), urls = [];
    for (const [key, r] of pend.slice(0, 60)) {
      const m = r.meta, row = el('div', 'dv-cam');
      const u = r.web ? URL.createObjectURL(r.web) : ''; if (u) urls.push(u);
      const what = [m.pt ? `${m.pt.n} · ${m.pt.name}` : m.route.name, m.loc ? `±${Math.round(m.loc.acc)} מ'` : 'בלי מיקום'].join(' · ');
      row.innerHTML = `<img alt="" src="${u}"><span>${esc(what)}</span><button class="dv-camdel" aria-label="מחיקת התמונה">${TRASH_SVG}</button>`;
      const b = row.querySelector('.dv-camdel');
      let armT = null;
      b.onclick = async () => {
        // בשני שלבים, כמו מחיקת משבצת: נגיעה ראשונה – "למחוק?", השנייה מוחקת; 3 שנ' בלי נגיעה – חוזר
        if (!b.classList.contains('arm')) { b.classList.add('arm'); b.textContent = 'למחוק?'; armT = setTimeout(() => { b.classList.remove('arm'); b.innerHTML = TRASH_SVG; }, 3000); return; }
        clearTimeout(armT); await del(key); panel(box);
      };
      lst.append(row);
    }
    box._urls?.forEach((x) => URL.revokeObjectURL(x)); box._urls = urls;
  }

  window.Cam = {
    on, open: openCam, close, isOpen: () => !!st, panel, upload, CAM_SVG,
    count: async (routeId, n) => (await all()).filter(([, r]) => r.meta.route.id === routeId && (n == null || r.meta.pt?.n === n)).length,
    // מחיקת התמונות (והמידע) של מסלולים שכבר לא שמורים
    gc: async (keep) => { for (const [k, r] of await all()) if (!keep.has(r.meta?.route?.id)) await del(k); },
    setOnState(fn) { onState = fn || (() => {}); },
  };
})();
