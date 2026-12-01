/* KiCad BOM Map — UI: loading files, BOM list, search palette, layers, export. */
(function (K) {
  'use strict';

  const $ = id => document.getElementById(id);
  const esc = K.esc;
  const S = {
    board: null, group: null, grouped: true, rowsShown: [], refRow: new Map(),
    sel: { refs: [], row: -1, primary: null }, hoverRef: null, viewer: null,
    originalHTML: '', pal: { items: [], active: 0 },
  };
  K.app = S; // handy for debugging from the console
  const DRAWN = new Set(['copper', 'silk', 'edge', 'fab', 'courtyard', 'component', 'drill']);

  const TYPE_NAMES = [
    [/^(LED|D)\d/i, 'Diode'], [/^R(N)?\d/i, 'Resistor'], [/^RV\d/i, 'Potentiometer'], [/^C\d/i, 'Capacitor'],
    [/^L\d/i, 'Inductor'], [/^FB\d/i, 'Ferrite bead'], [/^(U|IC)\d/i, 'IC'], [/^Q\d/i, 'Transistor'],
    [/^(J|P|CN|CON)\d/i, 'Connector'], [/^(SW|S|B|BTN)\d/i, 'Switch'], [/^(Y|X|XTAL)\d/i, 'Crystal'],
    [/^F\d/i, 'Fuse'], [/^H\d/i, 'Mounting hole'], [/^MH\d/i, 'Mounting hole'], [/^TP\d/i, 'Test point'],
    [/^JP\d/i, 'Jumper'], [/^BT\d/i, 'Battery'], [/^K\d/i, 'Relay'], [/^(LS|BZ)\d/i, 'Speaker'],
    [/^T\d/i, 'Transformer'], [/^M\d/i, 'Motor'], [/^(FID|FD)\d/i, 'Fiducial'], [/^A\d/i, 'Module'],
  ];
  const typeOf = ref => { for (const [re, n] of TYPE_NAMES) if (re.test(ref)) return n; return ''; };

  // ---- toasts -----------------------------------------------------------------
  function toast(msg, kind, ms) {
    const el = document.createElement('div');
    el.className = 'toast ' + (kind || '');
    el.textContent = msg;
    $('toasts').appendChild(el);
    setTimeout(() => { el.classList.add('out'); setTimeout(() => el.remove(), 300); }, ms || 4500);
  }

  // ---- reading files ------------------------------------------------------------
  async function walkEntry(entry, prefix, out) {
    if (entry.isFile) {
      const file = await new Promise((res, rej) => entry.file(res, rej));
      out.push({ name: prefix + file.name, file });
    } else if (entry.isDirectory) {
      const reader = entry.createReader();
      const all = [];
      for (;;) {
        const batch = await new Promise((res, rej) => reader.readEntries(res, rej));
        if (!batch.length) break;
        all.push(...batch);
      }
      for (const e of all) await walkEntry(e, prefix + entry.name + '/', out);
    }
  }
  async function filesFromDrop(dt) {
    const items = dt.items ? [...dt.items].filter(it => it.kind === 'file') : [];
    const entries = items.map(it => (it.webkitGetAsEntry ? it.webkitGetAsEntry() : null));
    const plain = items.map(it => it.getAsFile());
    if (entries.some(Boolean)) {
      const out = [];
      for (let i = 0; i < entries.length; i++) {
        if (entries[i]) await walkEntry(entries[i], '', out);
        else if (plain[i]) out.push({ name: plain[i].name, file: plain[i] });
      }
      return out;
    }
    return [...dt.files].map(f => ({ name: f.name, file: f }));
  }

  const SKIP_EXT = /\.(pdf|png|jpe?g|gif|svg|step|stp|wrl|kicad_(sch|prl|sym|mod|wks|dru)|xlsx?|docx?|odt|ods|mp4|mov|lck)$/i;
  // KiCad's automatic backups (project-backups/*.zip) and autosaves are older copies: skip them.
  const SKIP_PATH = /(^|\/)[^/]*-backups\/|(^|\/)(_autosave-|~)[^/]*$|(^|\/)\.(git|history)\//;
  const isText = b => { const n = Math.min(b.length, 4096); for (let i = 0; i < n; i++) if (b[i] === 0) return false; return true; };

  async function bytesToTexts(name, bytes, out, depth) {
    if (K.isZip(bytes)) {
      if (depth > 2) return;
      try {
        for (const e of await K.unzip(bytes)) {
          if (SKIP_EXT.test(e.name) || SKIP_PATH.test(e.name)) continue;
          await bytesToTexts(name + '/' + e.name, e.bytes, out, depth + 1);
        }
      } catch (err) {
        toast('Could not open ' + K.baseName(name) + ': ' + err.message, 'warn');
      }
      return;
    }
    if (bytes.length > 80e6 || !isText(bytes)) return;
    out.push({ name, text: new TextDecoder('utf-8').decode(bytes) });
  }
  async function readAll(list) {
    const out = [];
    for (const { name, file } of list) {
      if (SKIP_EXT.test(name) || SKIP_PATH.test(name) || file.size > 200e6) continue;
      await bytesToTexts(name, new Uint8Array(await file.arrayBuffer()), out, 0);
    }
    return out;
  }

  async function loadList(list) {
    if (!list.length) return;
    setBusy(true);
    try {
      ingest(await readAll(list));
    } catch (err) {
      console.error(err);
      toast('Something went wrong reading those files: ' + err.message, 'error');
    } finally {
      setBusy(false);
    }
  }
  function setBusy(on) { document.body.classList.toggle('busy', on); }

  // ---- turning files into a board ----------------------------------------------
  function ingest(texts, opts) {
    opts = opts || {};
    const files = texts.map(t => ({ name: t.name, text: t.text, cls: K.classifyFile(t.name, t.text) }));
    const hasGerber = files.some(f => f.cls.type === 'gerber');
    const pcbs = files.filter(f => f.cls.type === 'kicad_pcb');
    const aux = files.filter(f => ['pos', 'bom', 'excellon', 'kicad_pro'].includes(f.cls.type));
    // Extra data for the board on screen: CSVs, drills, or the same project's .kicad_pcb.
    const sameProject = f => S.group && (f.cls.project || '').toLowerCase() === S.board.name.toLowerCase();
    if (!hasGerber && S.group && (aux.length || pcbs.length) && pcbs.every(sameProject) && pcbs.length <= 1) {
      const add = pcbs.concat(aux);
      const keys = new Set(add.map(f => f.cls.key));
      S.group.files = S.group.files.filter(f => !keys.has(f.cls.key)).concat(add);
      openGroup(S.group, true, opts);
      toast('Added ' + add.map(f => K.baseName(f.name)).join(', '));
      return;
    }
    if (!hasGerber && !pcbs.length) {
      toast(files.length ? 'No KiCad board file or Gerbers found in what you dropped.' : 'Nothing readable in what you dropped.', 'warn');
      return;
    }
    const groups = K.groupFiles(files);
    if (!groups.length) { toast('Found Gerber files, but no copper, outline or silkscreen layers.', 'warn'); return; }
    if (groups.length === 1) openGroup(groups[0], false, opts);
    else showChooser(groups, opts);
  }

  function showChooser(groups, opts) {
    const el = $('chooser');
    el.innerHTML = '<p>Several boards found. Pick one:</p>' + groups.map((g, i) =>
      `<button data-g="${i}"><span class="ch-main"><b>${esc(g.name)}</b>${g.dir != null ? `<span class="ch-dir">${esc(g.dir || '(top folder)')}</span>` : ''}</span>` +
      `<span>${[g.hasPcb ? 'KiCad board file' : '', g.layerCount ? g.layerCount + ' copper Gerber' + (g.layerCount === 1 ? '' : 's') : '',
        g.files.some(f => f.cls.type === 'pos' || f.cls.type === 'bom') ? 'pos/BOM CSV' : ''].filter(Boolean).join(' · ')}</span></button>`).join('');
    el.hidden = false;
    el.onclick = e => {
      const b = e.target.closest('button[data-g]');
      if (b) openGroup(groups[+b.dataset.g], false, opts);
    };
    showDrop(true);
  }

  function showDrop(on) {
    $('drop').hidden = !on;
    $('app').classList.toggle('empty', !S.board);
    const back = $('dropBack');
    back.hidden = !(on && S.board);
    if (S.board) back.querySelector('span').textContent = S.board.name;
    if (!on) $('chooser').hidden = true;
    else renderRecent();
  }

  // ---- remembered boards ------------------------------------------------------------
  // Files worth keeping: everything that was used, minus layers we never draw.
  const keptFiles = g => g.files.filter(f => f.cls.type !== 'ignore' && !(f.cls.type === 'gerber' && !DRAWN.has(f.cls.kind)));

  async function remember(g, B, replaceId) {
    if (!K.store) return;
    const files = keptFiles(g).map(f => ({ name: f.name, text: f.text }));
    const hashes = {};
    for (const f of files) hashes[K.baseName(f.name)] = K.hashText(f.text);
    const id = K.hashText(Object.keys(hashes).sort().map(n => n + ':' + hashes[n]).join('|'));
    const sources = [];
    if (g.dir) sources.push(g.dir + '/');
    else for (const f of files) { const top = String(f.name).split('/')[0]; if (!sources.includes(top)) sources.push(top); }
    const meta = { id, name: B.name, opened: Date.now(), parts: B.compList.length, lines: B.rows.length, hasValues: B.hasValues, sources, hashes };
    try {
      await K.store.put(meta, files);
      if (replaceId && replaceId !== id) await K.store.remove(replaceId);
      S.savedId = id;
    } catch (err) {
      console.warn('[kicad-bom-map] could not remember this board:', err);
      if (!S.storeWarned) { S.storeWarned = true; toast('This browser would not store the board for later (' + (err.name || err.message) + ').', 'warn'); }
    }
  }

  const rtf = typeof Intl.RelativeTimeFormat === 'function' ? new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' }) : null;
  function ago(t) {
    const s = (t - Date.now()) / 1000;
    for (const [u, n] of [['year', 31536000], ['month', 2592000], ['week', 604800], ['day', 86400], ['hour', 3600], ['minute', 60]]) {
      if (Math.abs(s) >= n) return rtf ? rtf.format(Math.round(s / n), u) : new Date(t).toLocaleDateString();
    }
    return 'just now';
  }

  async function renderRecent() {
    const sec = $('recent');
    let list = [];
    try { if (K.store) list = await K.store.list(); } catch (e) { list = []; }
    sec.hidden = !list.length;
    const plural = (n, w) => n + ' ' + w + (n === 1 ? '' : 's');
    $('recentList').innerHTML = list.map(m => {
      const current = S.board && m.id === S.savedId;
      return `<div class="recent-item${current ? ' current' : ''}">` +
        `<button type="button" class="ri-open" data-id="${esc(m.id)}" title="${esc((m.sources || []).join('\n'))}">` +
        `<span class="ri-name">${esc(m.name)}${current ? '<span class="tag">open now</span>' : ''}</span>` +
        `<span class="ri-meta">${plural(m.parts, 'part')} · ${plural(m.lines, 'line')}${m.hasValues ? '' : ' · references only'} · opened ${esc(ago(m.opened))}</span>` +
        `<span class="ri-src">${esc((m.sources || []).join(', '))}</span></button>` +
        `<button type="button" class="ri-del" data-del="${esc(m.id)}" aria-label="Forget ${esc(m.name)}" title="Forget this board">` +
        `<svg viewBox="0 0 20 20" aria-hidden="true"><path d="m6 6 8 8M14 6l-8 8"/></svg></button></div>`;
    }).join('');
  }

  async function openRecent(id) {
    setBusy(true);
    try {
      const files = await K.store.get(id);
      if (!files) { toast('That board is no longer stored in this browser.', 'warn'); renderRecent(); return; }
      ingest(files);
    } catch (err) {
      console.error(err);
      toast('Could not reopen that board: ' + err.message, 'error');
    } finally {
      setBusy(false);
    }
  }

  function openGroup(g, keepView, opts) {
    opts = opts || {};
    let B;
    try {
      B = K.buildBoard(g.files, g.name);
    } catch (err) {
      console.error(err);
      toast('Could not build the board: ' + err.message, 'error');
      return;
    }
    const prevView = keepView && S.board ? Object.assign({}, S.viewer.view) : null;
    S.group = g;
    S.board = B;
    $('chooser').hidden = true;
    showDrop(false);
    if (S.updateInsets) S.updateInsets();
    document.title = B.name + ' · KiCad BOM Map';
    $('boardName').textContent = B.name;
    $('boardName').title = g.files.map(f => K.baseName(f.name)).join('\n');
    const v = S.viewer;
    v.setBoard(B);
    if (prevView) { v.view = prevView; v.invalidate(); }
    else v.setSide('F');
    syncSideButtons();
    buildLayersPanel(B);
    if (S.updateInsets) { S.updateInsets(); if (!prevView) v.fit(false); }
    renderBOM();
    S.sel = { refs: [], row: -1, primary: null };
    renderInfo();

    const hint = $('bomHint');
    if (!B.compList.length) {
      hint.innerHTML = 'No parts found. KiCad marks pads with their reference (R1, U3…) in the copper Gerbers when <b>netlist attributes</b> are on, which is the default. Turn it back on and re-plot, or drop the <code>.kicad_pcb</code> or a position file (<code>*-pos.csv</code>).';
      hint.hidden = false;
    } else if (!B.hasValues) {
      hint.innerHTML = 'Showing references only. Gerbers don\'t carry part values: drop the <code>.kicad_pcb</code>, the position file (<code>*-pos.csv</code>) or a BOM <code>.csv</code> here to add them.';
      hint.hidden = false;
    } else hint.hidden = true;

    for (const w of B.warnings) console.warn('[kicad-bom-map]', w);
    if (B.warnings.length) toast(B.warnings[0] + (B.warnings.length > 1 ? ` (+${B.warnings.length - 1} more in the console)` : ''), 'warn', 7000);
    if (opts.deepLink) applyHash();
    const replaceId = keepView ? S.savedId : null;
    S.savedId = null;
    if (opts.remember !== false) remember(g, B, replaceId);
  }

  // ---- BOM list -------------------------------------------------------------------
  // "4.7k", "100nF/50V", "4k7", "0R", "1.40M" -> number (SI prefixes); null if not a plain value
  const SI = { p: 1e-12, n: 1e-9, u: 1e-6, '\u00b5': 1e-6, '\u03bc': 1e-6, m: 1e-3, k: 1e3, K: 1e3, M: 1e6, G: 1e9, R: 1, r: 1 };
  function valueNum(v) {
    const s = String(v || '').trim().replace(/,/g, '.');
    let m = s.match(/^(\d+)([pnuµμmkKMGRr])(\d+)(?![A-Za-z0-9])/);          // 4k7, 1R0
    if (m) return parseFloat(m[1] + '.' + m[3]) * SI[m[2]];
    m = s.match(/^(\d*\.?\d+)\s*([pnuµμmkKMG])?(?:F|H|Ω|ohms?|R|V|A|W|Hz)?(?![A-Za-z0-9.])/);
    return m ? parseFloat(m[1]) * (m[2] ? SI[m[2]] : 1) : null;
  }
  function sortOrder(rows) {
    const key = S.sort.key, dir = S.sort.dir;
    const type = r => K.refPrefix(r.refs[0] || '').toUpperCase();
    const byPart = (a, b) => K.natCmp(a.refs[0] || '', b.refs[0] || '');
    const byValue = (a, b) => {
      const t = K.natCmp(type(a), type(b));
      if (t) return t;
      const x = valueNum(a.value), y = valueNum(b.value);
      if (x !== null && y !== null && Math.abs(x - y) > 1e-9 * Math.max(Math.abs(x), Math.abs(y))) return x - y;
      if ((x === null) !== (y === null)) return x === null ? 1 : -1;        // numbers before names
      if (!a.value !== !b.value) return a.value ? -1 : 1;                   // unknown values last
      return K.natCmp(a.value, b.value) || byPart(a, b);
    };
    const cmp = key === 'value' ? byValue : byPart;
    return rows.map((r, i) => i).sort((i, j) => {
      const a = rows[i], b = rows[j];
      return (!!a.notInBom - !!b.notInBom) || dir * cmp(a, b) || i - j;     // "not in BOM" stays at the bottom
    });
  }
  function syncSortHeader() {
    document.querySelectorAll('#bomCols button').forEach(b => {
      const on = b.dataset.sort === S.sort.key;
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', on);
      b.querySelector('.arrow').textContent = on ? (S.sort.dir > 0 ? '▲' : '▼') : '';
    });
  }

  function renderBOM() {
    const B = S.board;
    const rows = S.grouped ? B.rows : B.flatRows;
    S.rowsShown = rows;
    S.refRow = new Map();
    rows.forEach((r, i) => r.refs.forEach(ref => { if (!S.refRow.has(ref)) S.refRow.set(ref, i); }));
    const both = B.compList.some(c => c.side === 'B') && B.compList.some(c => c.side === 'F');
    const extra = B.extraFields.filter(k => !/^(qty|quantity|dnp)$/i.test(k)).slice(0, 3);
    S.order = sortOrder(rows);
    syncSortHeader();
    const html = S.order.map(i => {
      const r = rows[i];
      const n = r.refs.length;
      const t = n === 1 ? typeOf(r.refs[0]) : '';
      const val = r.value ? esc(r.value) : `<span class="unk">${esc(t || '—')}</span>`;
      const fp = r.footprint ? `<span class="fp" title="${esc(r.footprint)}">${esc(K.fpShort(r.footprint))}</span>` : '';
      const ex = extra.map(k => r.fields[k]).filter(Boolean).map(esc).join(' · ');
      let side = '';
      if (both && r.sides.size) side = r.sides.size === 2 ? 'Both sides' : r.sides.has('B') ? 'Back' : 'Front';
      const chips = r.refs.map(ref =>
        `<span class="chip${r.missing.includes(ref) ? ' missing' : ''}" data-ref="${esc(ref)}"${r.missing.includes(ref) ? ' title="Not found on the board"' : ''}>${esc(ref)}</span>`).join('');
      return `<div class="row${r.dnp ? ' dnp' : ''}${r.notInBom ? ' extra' : ''}" data-i="${i}" role="option" aria-selected="false">` +
        `<div class="refs">${chips}</div>` +
        `<div class="vcol"><div class="l1"><span class="val">${val}</span>${n > 1 ? `<span class="qx" title="${n} parts">×${n}</span>` : ''}` +
        `${r.dnp ? '<span class="tag dnp">DNP</span>' : ''}${r.notInBom ? '<span class="tag">not in BOM</span>' : ''}</div>` +
        `${fp || side ? `<div class="meta">${fp}${side ? `<span class="sd sd-${side[0]}">${side}</span>` : ''}</div>` : ''}` +
        `${ex ? `<div class="l2" title="${ex}">${ex}</div>` : ''}</div></div>`;
    }).join('');
    $('bom').innerHTML = html || '<div class="empty-bom">No parts to list.</div>';
    $('bomCount').textContent = `${B.compList.length} part${B.compList.length === 1 ? '' : 's'} · ${B.rows.length} line${B.rows.length === 1 ? '' : 's'}`;
    paintSelection(false);
  }

  function rowEl(i) { return i >= 0 ? $('bom').querySelector(`.row[data-i="${i}"]`) : null; }

  function paintSelection(scroll) {
    const bom = $('bom');
    bom.querySelectorAll('.row.sel').forEach(el => { el.classList.remove('sel'); el.setAttribute('aria-selected', 'false'); });
    bom.querySelectorAll('.chip.on').forEach(el => el.classList.remove('on'));
    const sel = new Set(S.sel.refs);
    const rows = new Set();
    if (S.sel.row >= 0) rows.add(S.sel.row);
    for (const r of sel) if (S.refRow.has(r)) rows.add(S.refRow.get(r));
    for (const i of rows) {
      const el = rowEl(i);
      if (!el) continue;
      el.classList.add('sel');
      el.setAttribute('aria-selected', 'true');
      el.querySelectorAll('.chip').forEach(ch => { if (sel.has(ch.dataset.ref)) ch.classList.add('on'); });
    }
    if (scroll) {
      const first = rowEl(S.sel.row >= 0 ? S.sel.row : (S.sel.refs.length ? S.refRow.get(S.sel.refs[0]) : -1));
      if (first) first.scrollIntoView({ block: 'nearest', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
    }
  }

  // move: 'none' | 'ensure' (pan into view if needed) | 'zoom' (fly to it)
  function select(refs, o) {
    o = o || {};
    if (!S.board) return;
    refs = [...new Set(refs)];
    let row = o.row;
    if (row == null) row = refs.length ? (S.refRow.has(refs[0]) ? S.refRow.get(refs[0]) : -1) : -1;
    S.sel = { refs, row, primary: o.primary !== undefined ? o.primary : (refs.length === 1 ? refs[0] : null) };
    const v = S.viewer;
    if (refs.length && o.move && o.move !== 'none') {
      const ps = v.preferredSide(refs);
      if (ps) setSide(ps);
    }
    v.setSelection(refs, S.sel.primary);
    v.setHover([]);
    paintSelection(o.from !== 'bom');
    renderInfo();
    if (refs.length) {
      if (o.move === 'zoom') v.focusRefs(refs);
      else if (o.move === 'ensure') v.ensureVisible(refs);
    }
  }

  // Deep links (#U3) are for saved standalone pages: they select that part on open.
  function applyHash() {
    const h = decodeURIComponent((location.hash || '').slice(1));
    if (h && S.board && S.board.comps.has(h)) select([h], { move: 'zoom' });
  }

  function stepRow(d) {
    if (!S.board || !S.rowsShown.length) return;
    const order = S.order || S.rowsShown.map((r, k) => k);
    let pos = order.indexOf(S.sel.row);
    pos = pos < 0 ? (d > 0 ? 0 : order.length - 1) : Math.max(0, Math.min(order.length - 1, pos + d));
    const i = order[pos];
    const r = S.rowsShown[i];
    select(r.refs, { row: i, primary: r.refs.length === 1 ? r.refs[0] : null, move: 'ensure' });
  }

  // ---- info card ----------------------------------------------------------------
  function renderInfo() {
    const el = $('info');
    const B = S.board;
    if (!B || !S.sel.refs.length) { el.hidden = true; if (S.updateInsets) S.updateInsets(); return; }
    const comps = S.sel.refs.map(r => B.comps.get(r)).filter(Boolean);
    if (S.sel.primary && B.comps.has(S.sel.primary)) {
      const c = B.comps.get(S.sel.primary);
      const nets = [...c.nets].sort(K.natCmp);
      const fields = Object.entries(c.fields).filter(([k, val]) => val && !/^(qty|quantity|dnp)$/i.test(k)).slice(0, 4);
      el.innerHTML =
        `<div class="i-head"><span class="i-ref">${esc(c.ref)}</span><span class="tag">${c.side === 'B' ? 'Back' : 'Front'}</span>${c.th ? '<span class="tag">TH</span>' : ''}${c.dnp ? '<span class="tag dnp">DNP</span>' : ''}<button class="i-x" title="Clear selection (Esc)" aria-label="Clear selection">×</button></div>` +
        `<div class="i-val">${c.value ? esc(c.value) : `<span class="unk">${esc(typeOf(c.ref) || 'Unknown value')}</span>`}</div>` +
        (c.footprint ? `<div class="i-fp">${esc(K.fpShort(c.footprint))}</div>` : '') +
        fields.map(([k, val]) => `<div class="i-f"><span>${esc(k)}</span>${esc(val)}</div>`).join('') +
        (c.pads.length ? `<div class="i-f"><span>Pads</span>${new Set(c.pads.map(p => p.pin || p.o)).size}</div>` : '') +
        (nets.length ? `<div class="i-nets">${nets.slice(0, 12).map(n => `<span>${esc(n)}</span>`).join('')}${nets.length > 12 ? `<span>+${nets.length - 12}</span>` : ''}</div>` : '');
    } else {
      const r = S.rowsShown[S.sel.row];
      const front = comps.filter(c => c.side === 'F').length, back = comps.length - front;
      el.innerHTML =
        `<div class="i-head"><span class="i-ref">${comps.length} part${comps.length === 1 ? '' : 's'}</span><button class="i-x" title="Clear selection (Esc)" aria-label="Clear selection">×</button></div>` +
        (r ? `<div class="i-val">${r.value ? esc(r.value) : '<span class="unk">—</span>'}</div>` + (r.footprint ? `<div class="i-fp">${esc(K.fpShort(r.footprint))}</div>` : '') : '') +
        `<div class="i-f"><span>Sides</span>${front ? front + ' front' : ''}${front && back ? ', ' : ''}${back ? back + ' back' : ''}</div>`;
    }
    el.hidden = false;
    if (S.updateInsets) S.updateInsets();
  }

  // ---- search palette ------------------------------------------------------------
  function search(q) {
    const B = S.board;
    q = q.trim();
    if (!B || !q) return [];
    const ql = q.toLowerCase();
    const res = [];
    // several refs at once: "R1 R2, C3"
    const toks = K.expandRefs(q);
    if (toks.length > 1) {
      const found = toks.map(t => B.compList.find(c => c.ref.toLowerCase() === t.toLowerCase())).filter(Boolean);
      if (found.length > 1) res.push({ refs: found.map(c => c.ref), primary: null, row: -1, label: found.map(c => c.ref).join(', '), sub: `${found.length} parts`, score: 2000 });
    }
    for (const c of B.compList) {
      const r = c.ref.toLowerCase();
      let score = 0;
      if (r === ql) score = 1000;
      else if (r.startsWith(ql)) score = 600 - Math.min(50, r.length - ql.length) * 5;
      if (score) {
        res.push({
          refs: [c.ref], primary: c.ref, row: S.refRow.has(c.ref) ? S.refRow.get(c.ref) : -1, label: c.ref,
          sub: [c.value || typeOf(c.ref), K.fpShort(c.footprint), c.side === 'B' ? 'back' : ''].filter(Boolean).join(' · '), score, kind: 'ref',
        });
      }
    }
    const rows = S.grouped ? S.rowsShown : B.rows;
    rows.forEach((r, i) => {
      const refs = r.refs.filter(x => B.comps.has(x));
      if (!refs.length) return;
      const v = (r.value || '').toLowerCase(), fp = (r.footprint || '').toLowerCase();
      let score = 0;
      if (v && v === ql) score = 500;
      else if (v && v.startsWith(ql)) score = 320;
      else if (v && v.includes(ql)) score = 220;
      else if (fp.includes(ql)) score = 140;
      else if (Object.values(r.fields).some(f => String(f).toLowerCase().includes(ql))) score = 90;
      if (!score) return;
      if (refs.length === 1 && res.some(x => x.kind === 'ref' && x.primary === refs[0])) return;
      res.push({
        refs, primary: refs.length === 1 ? refs[0] : null, row: S.grouped ? i : -1,
        label: r.value || K.fpShort(r.footprint) || refs[0],
        sub: `${refs.length} × ${K.fpShort(r.footprint) || '—'} · ${refs.slice(0, 6).join(', ')}${refs.length > 6 ? '…' : ''}`, score,
      });
    });
    res.sort((a, b) => b.score - a.score || K.natCmp(a.label, b.label));
    return res.slice(0, 50);
  }

  function openPalette() {
    if (!S.board) { $('pickFiles').focus(); return; }
    const p = $('palette');
    p.hidden = false;
    const inp = $('palInput');
    inp.value = '';
    renderPalette();
    inp.focus();
  }
  function closePalette() {
    $('palette').hidden = true;
    if (S.viewer) S.viewer.setHover([]);
  }
  function renderPalette() {
    const q = $('palInput').value;
    const items = S.pal.items = search(q);
    S.pal.active = 0;
    const list = $('palList');
    if (!q.trim()) {
      list.innerHTML = '<div class="pal-empty">Type a reference like <kbd>R1</kbd> or <kbd>U3</kbd>, a value like <kbd>10k</kbd>, or a footprint like <kbd>0805</kbd>.</div>';
    } else if (!items.length) {
      list.innerHTML = `<div class="pal-empty">No part matches “${esc(q.trim())}”.</div>`;
    } else {
      list.innerHTML = items.map((it, i) =>
        `<div class="pal-item${i === 0 ? ' active' : ''}" data-i="${i}" role="option"><span class="pal-label">${esc(it.label)}</span><span class="pal-sub">${esc(it.sub)}</span></div>`).join('');
    }
    previewPalette();
  }
  function setActive(i) {
    const items = S.pal.items;
    if (!items.length) return;
    S.pal.active = (i + items.length) % items.length;
    $('palList').querySelectorAll('.pal-item').forEach((el, k) => el.classList.toggle('active', k === S.pal.active));
    const el = $('palList').querySelector('.pal-item.active');
    if (el) el.scrollIntoView({ block: 'nearest' });
    previewPalette();
  }
  function previewPalette() {
    const it = S.pal.items[S.pal.active];
    S.viewer.setHover(it ? it.refs : []);
  }
  function commitPalette(i) {
    const it = S.pal.items[i == null ? S.pal.active : i];
    if (!it) return;
    closePalette();
    select(it.refs, { row: it.row, primary: it.primary, move: 'zoom' });
  }

  // ---- layers, side, zoom ----------------------------------------------------------
  function setSide(side) {
    S.viewer.setSide(side);
    syncSideButtons();
  }
  function syncSideButtons() {
    document.querySelectorAll('#sideSeg button').forEach(b => {
      const on = b.dataset.side === S.viewer.side;
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', on);
    });
  }

  function buildLayersPanel(B) {
    const C = K.COLORS;
    const cu = [B.copper.F, B.copper.B].filter(Boolean);
    const anyObj = pred => cu.some(L => L.g.objects.some(pred));
    const items = [
      ['trace', 'Traces', C.trace, cu.length, 'T'],
      ['zone', 'Copper fills', C.zone, anyObj(o => o.k === 'P' && o.reg && !o.to['.P'] && !/Pad/.test(o.fn || ''))],
      ['via', 'Vias', C.via, anyObj(o => o.fn === 'ViaPad')],
      ['pad', 'Pads', C.pad, cu.length],
      ['silk', 'Silkscreen', C.silk, B.silk.F || B.silk.B, 'S'],
      ['holes', 'Drill holes', '#000', B.drills.length],
      ['edge', 'Board outline', C.edge, B.edge],
      ['fab', 'Fab layer', C.fab, B.fab.F || B.fab.B],
      ['court', 'Courtyards', C.court, B.court.F || B.court.B],
      ['inner', 'Inner copper', C.inner, B.inner.length],
      ['ghost', 'Other side copper', C.ghost, B.copper.F && B.copper.B],
    ];
    const vis = S.viewer.vis;
    $('layerList').innerHTML = items.filter(it => it[3]).map(([k, label, col, , key]) =>
      `<label class="lyr"><input type="checkbox" data-k="${k}"${vis[k] ? ' checked' : ''}><i style="--c:${col}"></i><span>${label}</span>${key ? `<kbd>${key}</kbd>` : ''}</label>`).join('');
  }
  function toggleLayer(k) {
    const v = S.viewer;
    v.setVisible(k, !v.vis[k]);
    const cb = $('layerList').querySelector(`input[data-k="${k}"]`);
    if (cb) cb.checked = v.vis[k];
  }

  // ---- export --------------------------------------------------------------------
  async function saveHTML() {
    if (!S.group) return;
    if (document.querySelector('script[src]')) {
      toast('Saving works from the built single-file index.html (run build.py first).', 'warn', 6000);
      return;
    }
    const files = keptFiles(S.group).map(f => ({ name: K.baseName(f.name), text: f.text }));
    try {
      const payload = await K.gzipB64(JSON.stringify({ v: 1, name: S.board.name, files }));
      const re = /(<script id="kbm-data" type="application\/x-kbm">)[\s\S]*?(<\/script>)/;
      if (!re.test(S.originalHTML)) throw new Error('page template not found');
      const html = S.originalHTML.replace(re, (m, a, b) => a + payload + b);
      const blob = new Blob([html], { type: 'text/html' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = (S.board.name || 'board').replace(/[^\w.-]+/g, '-') + '-bom.html';
      document.body.appendChild(a);
      a.click();
      setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
      toast('Saved ' + a.download + ' (' + Math.round(html.length / 1024) + ' KB). It opens on its own, no other files needed.');
    } catch (err) {
      toast('Could not save: ' + err.message, 'error');
    }
  }

  async function loadEmbedded() {
    const el = $('kbm-data');
    const raw = el && el.textContent.trim();
    if (!raw) return false;
    try {
      const data = JSON.parse(await K.gunzipB64(raw));
      ingest(data.files || [], { remember: false, deepLink: true });
      return true;
    } catch (err) {
      console.error(err);
      toast('The embedded board data could not be read.', 'error');
      return false;
    }
  }

  // ---- wiring ----------------------------------------------------------------------
  function isTyping(e) {
    const t = e.target;
    return t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable);
  }

  function init() {
    S.originalHTML = '<!DOCTYPE html>\n' + document.documentElement.outerHTML;
    const v = S.viewer = new K.Viewer($('canvas'));

    // file pickers and drag-and-drop
    $('pickFiles').onclick = () => $('fileInput').click();
    $('pickFolder').onclick = () => $('dirInput').click();
    $('openBtn').onclick = () => showDrop(true);
    $('dropBack').onclick = () => showDrop(false);
    $('recentList').addEventListener('click', async e => {
      const del = e.target.closest('[data-del]');
      if (del) {
        try { await K.store.remove(del.dataset.del); } catch (err) { toast('Could not forget that board: ' + err.message, 'error'); }
        if (S.savedId === del.dataset.del) S.savedId = null;
        renderRecent();
        return;
      }
      const open = e.target.closest('.ri-open');
      if (open) openRecent(open.dataset.id);
    });
    // "Forget all" asks for a second click instead of a blocking confirm().
    const clearBtn = $('recentClear');
    let clearTimer = 0;
    clearBtn.onclick = async () => {
      if (!clearBtn.classList.contains('armed')) {
        clearBtn.classList.add('armed');
        clearBtn.textContent = 'Click again to forget all';
        clearTimer = setTimeout(() => { clearBtn.classList.remove('armed'); clearBtn.textContent = 'Forget all'; }, 3500);
        return;
      }
      clearTimeout(clearTimer);
      clearBtn.classList.remove('armed');
      clearBtn.textContent = 'Forget all';
      try { await K.store.clear(); } catch (err) { toast('Could not clear stored boards: ' + err.message, 'error'); }
      S.savedId = null;
      renderRecent();
    };

    // shortcut bar under the board (closeable; remembered per browser)
    const setKeybar = on => {
      $('keybar').hidden = !on;
      $('keybarToggle').checked = on;
      try { localStorage.setItem('kbm.keybar', on ? '1' : '0'); } catch (e) { /* storage blocked */ }
    };
    let keybarOn = true;
    try { keybarOn = localStorage.getItem('kbm.keybar') !== '0'; } catch (e) { /* storage blocked */ }
    $('keybar').hidden = !keybarOn;
    $('keybarToggle').checked = keybarOn;
    $('keybarClose').onclick = () => setKeybar(false);
    $('keybarToggle').onchange = e => setKeybar(e.target.checked);
    $('keybarMore').onclick = () => { $('help').hidden = false; };
    for (const id of ['fileInput', 'dirInput']) {
      $(id).onchange = e => {
        const list = [...e.target.files].map(f => ({ name: f.webkitRelativePath || f.name, file: f }));
        e.target.value = '';
        loadList(list);
      };
    }
    let dragDepth = 0;
    const hasFiles = e => e.dataTransfer && [...(e.dataTransfer.types || [])].includes('Files');
    window.addEventListener('dragenter', e => { if (!hasFiles(e)) return; e.preventDefault(); dragDepth++; document.body.classList.add('dragging'); });
    window.addEventListener('dragover', e => { if (!hasFiles(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; });
    window.addEventListener('dragleave', e => { if (!hasFiles(e)) return; if (--dragDepth <= 0) { dragDepth = 0; document.body.classList.remove('dragging'); } });
    window.addEventListener('drop', async e => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepth = 0;
      document.body.classList.remove('dragging');
      loadList(await filesFromDrop(e.dataTransfer));
    });

    // BOM interactions
    const bom = $('bom');
    bom.addEventListener('click', e => {
      const row = e.target.closest('.row');
      if (!row) return;
      const i = +row.dataset.i, r = S.rowsShown[i];
      const chip = e.target.closest('.chip');
      if (chip) select([chip.dataset.ref], { row: i, primary: chip.dataset.ref, from: 'bom', move: 'ensure' });
      else select(r.refs, { row: i, primary: r.refs.length === 1 ? r.refs[0] : null, from: 'bom', move: 'ensure' });
    });
    bom.addEventListener('dblclick', e => {
      const row = e.target.closest('.row');
      if (!row) return;
      const chip = e.target.closest('.chip');
      v.focusRefs(chip ? [chip.dataset.ref] : S.rowsShown[+row.dataset.i].refs);
    });
    bom.addEventListener('mouseover', e => {
      const chip = e.target.closest('.chip'), row = e.target.closest('.row');
      const refs = chip ? [chip.dataset.ref] : row ? S.rowsShown[+row.dataset.i].refs : [];
      v.setHover(refs.filter(r => !S.sel.refs.includes(r)));
    });
    bom.addEventListener('mouseleave', () => v.setHover([]));
    document.querySelectorAll('#groupSeg button').forEach(b => {
      b.onclick = () => {
        S.grouped = b.dataset.g === '1';
        document.querySelectorAll('#groupSeg button').forEach(x => { x.classList.toggle('on', x === b); x.setAttribute('aria-pressed', x === b); });
        if (S.board) {
          const keep = S.sel;
          renderBOM();
          S.sel = { refs: keep.refs, row: keep.refs.length ? (S.refRow.has(keep.refs[0]) ? S.refRow.get(keep.refs[0]) : -1) : -1, primary: keep.primary };
          paintSelection(true);
        }
      };
    });

    // sort by part or value; clicking the active column again reverses it
    S.sort = { key: 'part', dir: 1 };
    try { const v = JSON.parse(localStorage.getItem('kbm.sort') || 'null'); if (v && (v.key === 'part' || v.key === 'value')) S.sort = { key: v.key, dir: v.dir < 0 ? -1 : 1 }; } catch (e) { /* storage blocked */ }
    syncSortHeader();
    $('bomCols').addEventListener('click', e => {
      const b = e.target.closest('button[data-sort]');
      if (!b) return;
      S.sort = b.dataset.sort === S.sort.key ? { key: S.sort.key, dir: -S.sort.dir } : { key: b.dataset.sort, dir: 1 };
      try { localStorage.setItem('kbm.sort', JSON.stringify(S.sort)); } catch (err) { /* storage blocked */ }
      if (S.board) { renderBOM(); paintSelection(true); } else syncSortHeader();
    });

    // board interactions
    const tip = $('tip');
    v.onPick = (ref, e) => {
      if (!ref) { if (S.sel.refs.length) select([], { move: 'none' }); return; }
      if (e && (e.shiftKey || e.ctrlKey || e.metaKey)) {
        const set = new Set(S.sel.refs);
        if (set.has(ref)) set.delete(ref); else set.add(ref);
        const refs = [...set];
        select(refs, { from: 'board', move: 'none', primary: refs.length === 1 ? refs[0] : null, row: refs.length ? S.refRow.get(refs[refs.length - 1]) : -1 });
      } else select([ref], { from: 'board', move: 'none' });
    };
    v.onHover = (ref, e) => {
      if (ref !== S.hoverRef) {
        S.hoverRef = ref;
        if (!$('palette').hidden) return;
        v.setHover(ref && !S.sel.refs.includes(ref) ? [ref] : []);
        bom.querySelectorAll('.row.hov').forEach(el => el.classList.remove('hov'));
        if (ref && S.refRow.has(ref)) { const el = rowEl(S.refRow.get(ref)); if (el) el.classList.add('hov'); }
        if (ref) {
          const c = S.board.comps.get(ref);
          tip.innerHTML = `<b>${esc(ref)}</b>${c.value ? ' ' + esc(c.value) : typeOf(ref) ? ` <span>${esc(typeOf(ref))}</span>` : ''}${c.footprint ? `<span>${esc(K.fpShort(c.footprint))}</span>` : ''}`;
        }
        tip.hidden = !ref;
      }
      if (ref && e) {
        const host = $('view').getBoundingClientRect();
        let x = e.clientX - host.left + 14, y = e.clientY - host.top + 16;
        if (x + tip.offsetWidth > host.width - 8) x = e.clientX - host.left - tip.offsetWidth - 10;
        if (y + tip.offsetHeight > host.height - 8) y = e.clientY - host.top - tip.offsetHeight - 10;
        tip.style.transform = `translate(${x}px, ${y}px)`;
      }
    };
    const status = $('status');
    let lastXY = null;
    const paintStatus = () => {
      if (!S.board) return;
      const xy = lastXY ? `<span>X ${lastXY[0].toFixed(2)}</span><span>Y ${lastXY[1].toFixed(2)}</span><span class="u">mm</span>` : '';
      status.innerHTML = `${xy}<span class="z">${v.zoomPercent()}%</span>`;
    };
    v.onPointer = (x, y) => { lastXY = x == null ? null : [x, y]; paintStatus(); };
    v.onView = paintStatus;

    // top bar
    document.querySelectorAll('#sideSeg button').forEach(b => { b.onclick = () => setSide(b.dataset.side); });
    $('zoomIn').onclick = () => v.zoomBy(1.5);
    $('zoomOut').onclick = () => v.zoomBy(1 / 1.5);
    $('zoomFit').onclick = () => v.fit(true);
    $('searchBtn').onclick = openPalette;
    $('saveBtn').onclick = saveHTML;
    $('helpBtn').onclick = () => { $('help').hidden = false; };
    $('help').addEventListener('click', e => { if (e.target === $('help') || e.target.closest('.close')) $('help').hidden = true; });
    $('layerList').addEventListener('change', e => { const k = e.target.dataset.k; if (k) v.setVisible(k, e.target.checked); });
    // Keep fits and fly-tos clear of the right-hand panel column on wide screens.
    const updateInsets = () => {
      const used = !$('layers').classList.contains('collapsed') || !$('info').hidden;
      v.setInsets({ r: used && $('stage').clientWidth > 700 ? $('sidePanels').offsetWidth + 20 : 0 });
    };
    $('layersToggle').onclick = () => {
      const p = $('layers');
      p.classList.toggle('collapsed');
      $('layersToggle').setAttribute('aria-expanded', !p.classList.contains('collapsed'));
      updateInsets();
    };
    if (matchMedia('(max-width: 760px)').matches) {
      $('layers').classList.add('collapsed');
      $('layersToggle').setAttribute('aria-expanded', 'false');
    }
    window.addEventListener('resize', updateInsets);
    S.updateInsets = updateInsets;
    $('info').addEventListener('click', e => { if (e.target.closest('.i-x')) select([], { move: 'none' }); });

    // palette
    const inp = $('palInput');
    inp.addEventListener('input', renderPalette);
    inp.addEventListener('keydown', e => {
      if (e.key === 'ArrowDown') { e.preventDefault(); setActive(S.pal.active + 1); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); setActive(S.pal.active - 1); }
      else if (e.key === 'Enter') { e.preventDefault(); commitPalette(); }
      else if (e.key === 'Escape') { e.preventDefault(); closePalette(); }
    });
    $('palList').addEventListener('mousemove', e => {
      const it = e.target.closest('.pal-item');
      if (it && +it.dataset.i !== S.pal.active) setActive(+it.dataset.i);
    });
    $('palList').addEventListener('click', e => { const it = e.target.closest('.pal-item'); if (it) commitPalette(+it.dataset.i); });
    $('palette').addEventListener('mousedown', e => { if (e.target === $('palette')) closePalette(); });

    // sidebar splitter
    const app = $('app');
    try { const w = +localStorage.getItem('kbm.sideW'); if (w > 200) app.style.setProperty('--side-w', w + 'px'); } catch (e) { /* storage blocked */ }
    const split = $('splitter');
    split.addEventListener('pointerdown', e => {
      split.setPointerCapture(e.pointerId);
      split.classList.add('active');
      const move = ev => {
        const w = Math.max(240, Math.min(window.innerWidth * 0.6, ev.clientX));
        app.style.setProperty('--side-w', w + 'px');
      };
      const up = () => {
        split.classList.remove('active');
        split.removeEventListener('pointermove', move);
        split.removeEventListener('pointerup', up);
        try { localStorage.setItem('kbm.sideW', parseInt(getComputedStyle(app).getPropertyValue('--side-w'), 10)); } catch (e2) { /* ignore */ }
      };
      split.addEventListener('pointermove', move);
      split.addEventListener('pointerup', up);
    });

    // keyboard
    document.addEventListener('keydown', e => {
      const mod = e.ctrlKey || e.metaKey;
      if (!$('drop').hidden) {             // start screen is up: only Esc (back to the board)
        if (e.key === 'Escape' && S.board && !isTyping(e)) showDrop(false);
        return;
      }
      if (mod && !e.altKey && (e.key === 'k' || e.key === 'K' || ((e.key === 'f' || e.key === 'F') && S.board))) {
        e.preventDefault();
        openPalette();
        return;
      }
      if (isTyping(e) || mod || e.altKey) return;
      if (!$('help').hidden) { if (e.key === 'Escape' || e.key === '?') { $('help').hidden = true; e.preventDefault(); } return; }
      switch (e.key) {
        case '/': e.preventDefault(); openPalette(); break;
        case 'Escape': if (S.sel.refs.length) select([], { move: 'none' }); break;
        case '?': $('help').hidden = false; break;
        default: break;
      }
      if (!S.board) return;
      switch (e.key) {
        case 'ArrowDown': case 'j': e.preventDefault(); stepRow(1); break;
        case 'ArrowUp': case 'k': e.preventDefault(); stepRow(-1); break;
        case 'f': case 'F': case '0': v.fit(true); break;
        case '+': case '=': v.zoomBy(1.5); break;
        case '-': case '_': v.zoomBy(1 / 1.5); break;
        case 'b': case 'B': setSide(v.side === 'F' ? 'B' : 'F'); break;
        case 't': case 'T': toggleLayer('trace'); break;
        case 's': case 'S': toggleLayer('silk'); break;
        case 'z': case 'Z': if (S.sel.refs.length) v.focusRefs(S.sel.refs); break;
        default: break;
      }
    });
    window.addEventListener('hashchange', applyHash);

    loadEmbedded().then(ok => {
      if (ok) return;
      // A leftover #ref (older versions put the selection in the address) means nothing here.
      if (location.hash) { try { history.replaceState(null, '', location.pathname + location.search); } catch (e) { /* ignore */ } }
      showDrop(true);
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})(globalThis.KBM = globalThis.KBM || {});
