/* כל מה שתלוי בפלטפורמה – במקום אחד: מיקום, מסך דולק, הורדה ברקע, אחסון קבוע.
   היום – ממשקי הדפדפן. כשהאפליקציה תיעטף כאפליקציית אנדרואיד (Capacitor) – מחליפים כאן את המימוש
   (מעקב מיקום ברקע עם שירות קדמי, קצב GPS, אחסון בלי מחיקה) והשאר לא משתנה. */
(function (root) {
  const nav = root.navigator || {};
  const Platform = {
    native: false, // באפליקציה עטופה – true (ואז אפשר מעקב ברקע)

    // ---- מיקום ----
    hasGeo: () => 'geolocation' in nav,
    /** onPos({coords}), onErr({code}) – כמו watchPosition. מחזיר מזהה לעצירה */
    watchPosition: (onPos, onErr, opts) => nav.geolocation.watchPosition(onPos, onErr, opts),
    clearWatch: (id) => nav.geolocation.clearWatch(id),
    /** מיקום אחד (בלי מעקב) – Promise של {coords}; נכשל עם {code} */
    currentPosition: (opts) => new Promise((res, rej) => nav.geolocation.getCurrentPosition(res, rej, opts)),

    // ---- מסך דולק ----
    /** מחזיר נעילה עם release() ו-addEventListener('release'), או null כשאין */
    async keepAwake() {
      if (!('wakeLock' in nav)) return null;
      try { return await nav.wakeLock.request('screen'); } catch { return null; }
    },

    // ---- אחסון: לבקש שהדפדפן לא ימחק את המפות השמורות כשחסר מקום ----
    persistStorage() { try { nav.storage?.persist?.(); } catch { /* ignore */ } },

    // ---- הורדה ברקע (Background Fetch של כרום): הרישום של ה-Service Worker, אם נתמך ----
    async backgroundFetch() {
      const reg = await nav.serviceWorker?.getRegistration?.().catch(() => null);
      return reg?.backgroundFetch || null;
    },
  };
  root.Platform = Platform;
})(typeof self !== 'undefined' ? self : globalThis);
