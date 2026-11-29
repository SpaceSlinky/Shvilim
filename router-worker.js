/* בניית רשת השבילים ברקע: קורא את המשבצות השמורות ישירות מ-IndexedDB (בלי להעתיק אותן מהדף),
   בונה את הגרף ומעביר אותו לדף בלי העתקה (transfer של המערכים). */
importScripts('osm.js', 'router.js');

const openDb = () => new Promise((res, rej) => {
  const r = indexedDB.open('hike', 1);
  r.onupgradeneeded = () => r.result.createObjectStore('kv');
  r.onsuccess = () => res(r.result);
  r.onerror = () => rej(r.error);
});

self.onmessage = async (e) => {
  const { ver } = e.data;
  try {
    const d = await openDb();
    const vals = await new Promise((res, rej) => {
      const t = d.transaction('kv', 'readonly'), q = t.objectStore('kv').getAll(IDBKeyRange.bound('cell:', 'cell:￿'));
      t.oncomplete = () => res(q.result);
      t.onerror = () => rej(t.error);
    });
    d.close();
    const features = [];
    for (const fc of vals) for (const f of fc.features) {
      // כמו בדף (markShared): גוני אדום שונים לאותו שביל – צבע אחד
      if (f.properties.k === 'trail') f.properties.c = OSM.canonColor(f.properties.c);
      features.push(f);
    }
    const g = Router.buildGraph({ features });
    self.postMessage({ ver, g }, Router.transferables(g));
  } catch (err) {
    self.postMessage({ ver, error: String(err?.message || err) });
  }
};
