/* KiCad BOM Map — shared helpers (no DOM; also loads under Node for tests) */
(function (K) {
  'use strict';

  const coll = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
  K.natCmp = (a, b) => coll.compare(String(a), String(b));

  // Bounding boxes are [x0, y0, x1, y1] in mm.
  K.bbNew = () => [Infinity, Infinity, -Infinity, -Infinity];
  K.bbOk = b => !!b && b[0] <= b[2] && b[1] <= b[3];
  K.bbAddPt = (b, x, y) => {
    if (x < b[0]) b[0] = x;
    if (y < b[1]) b[1] = y;
    if (x > b[2]) b[2] = x;
    if (y > b[3]) b[3] = y;
    return b;
  };
  K.bbUnion = (b, o) => {
    if (K.bbOk(o)) {
      if (o[0] < b[0]) b[0] = o[0];
      if (o[1] < b[1]) b[1] = o[1];
      if (o[2] > b[2]) b[2] = o[2];
      if (o[3] > b[3]) b[3] = o[3];
    }
    return b;
  };
  K.bbExpand = (b, d) => [b[0] - d, b[1] - d, b[2] + d, b[3] + d];
  K.bbHas = (b, x, y, t = 0) => x >= b[0] - t && x <= b[2] + t && y >= b[1] - t && y <= b[3] + t;
  K.bbArea = b => (b[2] - b[0]) * (b[3] - b[1]);

  // Minimal RFC-4180-ish CSV reader with delimiter sniffing (comma, semicolon, tab).
  K.parseCSV = function (text) {
    text = String(text).replace(/^﻿/, '');
    const nl = text.indexOf('\n');
    const first = nl < 0 ? text : text.slice(0, nl);
    let delim = ',', best = -1;
    for (const d of [',', ';', '\t']) {
      const n = first.split(d).length;
      if (n > best) { best = n; delim = d; }
    }
    const rows = [];
    let row = [], f = '', q = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (q) {
        if (c === '"') {
          if (text[i + 1] === '"') { f += '"'; i++; } else q = false;
        } else f += c;
      } else if (c === '"') q = true;
      else if (c === delim) { row.push(f); f = ''; }
      else if (c === '\n' || c === '\r') {
        if (c === '\r' && text[i + 1] === '\n') i++;
        row.push(f); f = '';
        if (row.length > 1 || row[0] !== '') rows.push(row);
        row = [];
      } else f += c;
    }
    if (f !== '' || row.length) { row.push(f); rows.push(row); }
    return rows.map(r => r.map(s => s.trim()));
  };

  // "R1,R2 R5-R7" -> ["R1","R2","R5","R6","R7"]
  K.expandRefs = function (s) {
    const out = [];
    for (let tok of String(s || '').split(/[\s,;]+/)) {
      tok = tok.trim();
      if (!tok) continue;
      const m = tok.match(/^([A-Za-z_]+)(\d+)[-–]([A-Za-z_]+)?(\d+)$/);
      if (m && (!m[3] || m[3] === m[1]) && +m[4] >= +m[2] && +m[4] - +m[2] < 1000) {
        for (let i = +m[2]; i <= +m[4]; i++) out.push(m[1] + i);
      } else out.push(tok);
    }
    return out;
  };

  // Cheap content fingerprint (FNV-1a + length); only used to spot duplicates.
  K.hashText = function (s) {
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
    return (h >>> 0).toString(16).padStart(8, '0') + s.length.toString(16);
  };

  K.fpShort = fp => String(fp || '').replace(/^.*:/, '');
  K.refPrefix = ref => (String(ref).match(/^[^\d]*/) || [''])[0];
  K.esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // Join polylines ([x0,y0,x1,y1,...]) end-to-end into closed loops.
  K.chainLoops = function (polylines, tol) {
    tol = tol || 0.01;
    const n = polylines.length;
    const used = new Uint8Array(n);
    const key = (x, y) => Math.round(x / tol) + ',' + Math.round(y / tol);
    const idx = new Map();
    const add = (k, v) => { let a = idx.get(k); if (!a) idx.set(k, a = []); a.push(v); };
    polylines.forEach((p, i) => {
      add(key(p[0], p[1]), { i, end: 0 });
      add(key(p[p.length - 2], p[p.length - 1]), { i, end: 1 });
    });
    const isClosed = p => p.length >= 6 &&
      Math.abs(p[0] - p[p.length - 2]) <= tol && Math.abs(p[1] - p[p.length - 1]) <= tol;
    const loops = [], open = [];
    for (let s = 0; s < n; s++) {
      if (used[s]) continue;
      used[s] = 1;
      const pts = Array.from(polylines[s]);
      for (let guard = 0; guard < n && !isClosed(pts); guard++) {
        const ex = pts[pts.length - 2], ey = pts[pts.length - 1];
        const cands = idx.get(key(ex, ey)) || [];
        let found = null;
        for (const c of cands) if (!used[c.i]) { found = c; break; }
        if (!found) break;
        used[found.i] = 1;
        const q = polylines[found.i];
        if (found.end === 0) for (let k = 2; k < q.length; k++) pts.push(q[k]);
        else for (let k = q.length - 4; k >= 0; k -= 2) pts.push(q[k], q[k + 1]);
      }
      (isClosed(pts) ? loops : open).push(pts);
    }
    return { loops, open };
  };
})(globalThis.KBM = globalThis.KBM || {});
