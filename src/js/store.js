/* KiCad BOM Map — remembers opened boards in this browser (IndexedDB).
 * Each board is stored as its gzipped source files plus a small summary, so
 * reopening it is exactly like dropping the same files again. */
(function (K) {
  'use strict';

  const DB_NAME = 'kicad-bom-map', META = 'meta', DATA = 'files', LIMIT = 24;
  let dbp = null;

  function db() {
    if (!dbp) {
      dbp = new Promise((res, rej) => {
        if (!globalThis.indexedDB) { rej(new Error('IndexedDB is not available')); return; }
        const r = indexedDB.open(DB_NAME, 1);
        r.onupgradeneeded = () => {
          r.result.createObjectStore(META, { keyPath: 'id' });
          r.result.createObjectStore(DATA);
        };
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error);
        r.onblocked = () => rej(new Error('database is blocked by another tab'));
      });
      dbp.catch(() => { dbp = null; });
    }
    return dbp;
  }

  // Run one transaction; `fn` issues requests synchronously and may return one,
  // whose result is resolved once the transaction has committed.
  function run(stores, mode, fn) {
    return db().then(d => new Promise((res, rej) => {
      const t = d.transaction(stores, mode);
      const r = fn(t);
      t.oncomplete = () => res(r && typeof r === 'object' && 'readyState' in r ? r.result : undefined);
      t.onerror = () => rej(t.error);
      t.onabort = () => rej(t.error || new Error('transaction aborted'));
    }));
  }

  const gz = str => new Response(new Blob([str]).stream().pipeThrough(new CompressionStream('gzip'))).blob();
  const gunz = blob => new Response(blob.stream().pipeThrough(new DecompressionStream('gzip'))).text();

  // true when every file of `old` is also in `cur`, unchanged
  const covers = (cur, old) => Object.entries(old.hashes || {}).every(([n, h]) => cur.hashes && cur.hashes[n] === h);

  K.store = {
    async list() {
      const all = await run([META], 'readonly', t => t.objectStore(META).getAll());
      return (all || []).sort((a, b) => b.opened - a.opened);
    },
    async get(id) {
      const blob = await run([DATA], 'readonly', t => t.objectStore(DATA).get(id));
      return blob ? JSON.parse(await gunz(blob)) : null;
    },
    async put(meta, files) {
      const blob = await gz(JSON.stringify(files));   // compress before the transaction opens
      meta.stored = blob.size;
      await run([META, DATA], 'readwrite', t => {
        t.objectStore(META).put(meta);
        t.objectStore(DATA).put(blob, meta.id);
      });
      // Drop entries this one supersedes (same board, subset of its files), then trim.
      const all = await this.list();
      const doomed = all.filter(m => m.id !== meta.id && m.name === meta.name && covers(meta, m)).map(m => m.id);
      const rest = all.filter(m => !doomed.includes(m.id));
      doomed.push(...rest.slice(LIMIT).map(m => m.id));
      if (doomed.length) await this.remove(doomed);
      return meta;
    },
    async remove(ids) {
      ids = [].concat(ids);
      await run([META, DATA], 'readwrite', t => {
        for (const id of ids) { t.objectStore(META).delete(id); t.objectStore(DATA).delete(id); }
      });
    },
    async clear() {
      await run([META, DATA], 'readwrite', t => { t.objectStore(META).clear(); t.objectStore(DATA).clear(); });
    },
  };
})(globalThis.KBM = globalThis.KBM || {});
