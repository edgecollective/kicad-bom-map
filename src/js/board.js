/* KiCad BOM Map — turns a pile of fabrication files into a board model:
 * layers to draw, drill holes, components (from Gerber X2 pad attributes,
 * X3 component files, position files and BOM CSVs) and grouped BOM rows.
 */
(function (K) {
  'use strict';

  const KICAD_RE = /(?:^|[-_.\s])(f|b|in(\d+))[._](cu|silks|silkscreen|mask|paste|fab|crtyd|courtyard|adhes|adhesive)(?=$|[-_.\s])/i;
  const KIND_MAP = {
    cu: 'copper', silks: 'silk', silkscreen: 'silk', mask: 'mask', paste: 'paste', fab: 'fab',
    crtyd: 'courtyard', courtyard: 'courtyard', adhes: 'glue', adhesive: 'glue',
  };
  const PARSED = new Set(['copper', 'silk', 'edge', 'fab', 'courtyard', 'component', 'drill']);
  const EXT = {
    gtl: ['copper', 'F'], gbl: ['copper', 'B'], gts: ['mask', 'F'], gbs: ['mask', 'B'],
    gto: ['silk', 'F'], gbo: ['silk', 'B'], gtp: ['paste', 'F'], gbp: ['paste', 'B'],
    gta: ['glue', 'F'], gba: ['glue', 'B'], gko: ['edge'], gml: ['edge'], gm: ['edge'], gm1: ['edge'],
  };

  const baseName = name => String(name).replace(/\\/g, '/').split('/').pop();
  K.baseName = baseName;

  function stemOf(name) {
    return baseName(name).replace(/\.[^.]*$/, '')
      .replace(/[-_](f|b|in\d+)[._][a-z]+$/i, '')
      .replace(/[-_](edge[._]cuts|top[-_]pos|bottom[-_]pos|all[-_]pos|both[-_]pos|pos|npth|pth|job|drl|drill|bom|cpl|user[._]\w+|margin|eco\d|comments|drawings)$/i, '')
      .toLowerCase();
  }

  function classifyGerber(lname, ff) {
    const p = ff ? ff.split(',') : [];
    const sideOf = s => /^top$/i.test(s || '') ? 'F' : /^bot/i.test(s || '') ? 'B' : null;
    let kind = null, side = null, idx = 0;
    switch (p[0]) {
      case 'Copper':
        kind = 'copper';
        idx = parseInt((p[1] || '').replace(/\D/g, ''), 10) || 0;
        side = p[2] === 'Top' ? 'F' : p[2] === 'Bot' ? 'B' : 'I';
        break;
      case 'Soldermask': kind = 'mask'; side = sideOf(p[1]); break;
      case 'Legend': kind = 'silk'; side = sideOf(p[1]); break;
      case 'Paste': kind = 'paste'; side = sideOf(p[1]); break;
      case 'Glue': kind = 'glue'; side = sideOf(p[1]); break;
      case 'Profile': kind = 'edge'; break;
      case 'AssemblyDrawing': kind = 'fab'; side = sideOf(p[1]); break;
      case 'Component': kind = 'component'; side = sideOf(p[2]); break;
      case 'Plated': case 'NonPlated': kind = 'drill'; break;
      default: break;
    }
    if (!kind) {
      const m = lname.match(KICAD_RE);
      if (m) {
        kind = KIND_MAP[m[3].toLowerCase()];
        const s = m[1].toLowerCase();
        side = s === 'f' ? 'F' : s === 'b' ? 'B' : 'I';
        idx = m[2] ? +m[2] + 1 : 0;
      } else if (/edge[._]cuts/.test(lname)) kind = 'edge';
      else if (/[-_](top|bottom)[-_]pos\.gbr$/.test(lname)) { kind = 'component'; side = /bottom/.test(lname) ? 'B' : 'F'; }
      else {
        const ext = lname.split('.').pop();
        if (EXT[ext]) { kind = EXT[ext][0]; side = EXT[ext][1] || null; }
        else if (/^g\d+$|^gl\d+$|^g\d+l$/.test(ext)) { kind = 'copper'; side = 'I'; idx = parseInt(ext.replace(/\D/g, ''), 10) + 1; }
        else kind = 'other';
      }
    }
    if (kind === 'copper' && side === 'F') idx = 1;
    if ((kind === 'silk' || kind === 'fab' || kind === 'courtyard' || kind === 'component') && !side) side = 'F';
    return { kind, side, idx };
  }

  // ---- tables (position files and BOMs) ------------------------------------
  function mapColumns(header) {
    const h = header.map(s => String(s).toLowerCase().replace(/[\s_\-().#]+/g, ' ').trim());
    const find = re => h.findIndex(s => re.test(s));
    return {
      ref: find(/^(ref|refs|reference|references|refdes|ref des|designator|designators|part reference|part references|reference designators?|component)$/),
      x: find(/^(posx|pos x|mid x|center x|centre x|x|cx|x mm|x position|location x)$/),
      y: find(/^(posy|pos y|mid y|center y|centre y|y|cy|y mm|y position|location y)$/),
      rot: find(/^(rot|rotation|angle|orientation)$/),
      side: find(/^(side|layer|tb|placement side)$/),
      value: find(/^(val|value|values|comment|designation)$/),
      fp: find(/^(package|footprint|footprints|pkg|pattern|case|case package)$/),
      qty: find(/^(qty|quantity|count|qnty)$/),
      dnp: find(/^(dnp|do not populate|do not place|dnf|exclude from bom)$/),
    };
  }
  const asciiPos = t => /^#\s*Ref\s+Val\s+Package\s+PosX\s+PosY/mi.test(t);

  function classifyTable(text) {
    if (asciiPos(text)) return { type: 'pos', fmt: 'ascii' };
    const rows = K.parseCSV(text.split(/\r?\n/).slice(0, 2).join('\n'));
    if (!rows.length || rows[0].length < 2) return null;
    const c = mapColumns(rows[0]);
    if (c.ref >= 0 && c.x >= 0 && c.y >= 0) return { type: 'pos', fmt: 'csv' };
    if (c.ref >= 0 && (c.value >= 0 || c.qty >= 0 || c.fp >= 0)) return { type: 'bom' };
    return null;
  }

  K.classifyFile = function (name, text) {
    const lname = baseName(name).toLowerCase();
    const ext = lname.includes('.') ? lname.split('.').pop() : '';
    if (ext === 'kicad_pcb') {
      if (/^(_autosave-|~)/.test(lname) || !/^\s*\(kicad_pcb/.test(text.slice(0, 200))) return { type: 'ignore' };
      return { type: 'kicad_pcb', project: baseName(name).replace(/\.kicad_pcb$/i, ''), key: 'pcb' };
    }
    if (ext === 'kicad_pro') return /^(_autosave-|~)/.test(lname) ? { type: 'ignore' } : { type: 'kicad_pro', key: 'pro' };
    if (/^(pdf|png|jpe?g|gif|svg|zip|gbrjob|kicad_\w+|pro|sch|rpt|md|json|html?|step|stp|wrl|xlsx?|ods|docx?|lck|bak)$/.test(ext)) {
      return { type: 'ignore' };
    }
    const head = text.slice(0, 16384);
    if (/%FS[LTD]?[AI]?X\d\d?Y\d\d?\*%/.test(head) || /%MO(MM|IN)\*%/.test(head)) {
      const ff = K.gerberFileFunction(head);
      const c = classifyGerber(lname, ff);
      return {
        type: 'gerber', kind: c.kind, side: c.side, idx: c.idx, ff,
        project: K.gerberProjectId(head),
        key: c.kind === 'drill' ? 'drill:' + lname : c.kind + ':' + (c.side || '') + (c.side === 'I' ? c.idx : ''),
      };
    }
    if (/^\s*M48/.test(head) ||
        (/^(drl|xln|exc|drd|tap|nc|cnc|txt)$/.test(ext) && /^T\d+(?:[FSB][\d.]+)*C[\d.]+/m.test(head))) {
      return { type: 'excellon', kind: 'drill', key: 'drill:' + lname };
    }
    if (/^(csv|pos|tsv|txt|)$/.test(ext)) {
      const t = classifyTable(head);
      if (t) { t.key = t.type + ':' + lname; return t; }
    }
    return { type: 'ignore' };
  };

  /* Split classified files into boards.
   * Gerbers group by TF.ProjectId (or file stem), .kicad_pcb files by name. If a
   * project shows up as a single set of Gerbers and/or one .kicad_pcb, it is one
   * board. If it shows up in several folders (fab snapshots of older revisions,
   * backup copies…), each folder becomes its own choice. Drill files, CSVs and
   * .kicad_pro files join the board(s) in the nearest folder at or below them. */
  K.groupFiles = function (files) {
    const dirOf = n => { const p = String(n).replace(/\\/g, '/'); const i = p.lastIndexOf('/'); return i < 0 ? '' : p.slice(0, i); };
    const depth = d => d ? d.split('/').length : 0;
    const under = (a, d) => a === '' || d === a || d.startsWith(a + '/');   // d is at or below a
    const drawable = f => f.cls.type === 'kicad_pcb' || ['copper', 'edge', 'silk'].includes(f.cls.kind);
    const byProj = new Map();
    for (const f of files) {
      if (f.cls.type !== 'gerber' && f.cls.type !== 'kicad_pcb') continue;
      const pid = (f.cls.project || stemOf(f.name)).toLowerCase();
      if (!byProj.has(pid)) byProj.set(pid, []);
      byProj.get(pid).push(f);
    }
    const mk = (pid, list, dir) => ({
      id: pid + '|' + (dir == null ? '*' : dir), dir,
      name: (list.find(f => f.cls.type === 'kicad_pcb') || list[0]).cls.project || stemOf(list[0].name),
      files: list.slice(), dirs: new Set(list.map(f => dirOf(f.name))),
      prefixes: new Set([pid, ...list.map(f => stemOf(f.name))]),
    });
    let groups = [];
    for (const [pid, list] of byProj) {
      const dirs = new Map();
      for (const f of list) { const d = dirOf(f.name); if (!dirs.has(d)) dirs.set(d, []); dirs.get(d).push(f); }
      const sets = [...dirs].filter(([, l]) => l.some(drawable));
      if (!sets.length) continue;
      const gerberSets = sets.filter(([, l]) => l.some(f => f.cls.type === 'gerber')).length;
      const pcbs = list.filter(f => f.cls.type === 'kicad_pcb').length;
      if (sets.length === 1 || (gerberSets <= 1 && pcbs <= 1)) groups.push(mk(pid, list, null));
      else for (const [d, l] of sets) groups.push(mk(pid, l, d));
    }
    for (const f of files) {
      if (!['pos', 'bom', 'excellon', 'kicad_pro'].includes(f.cls.type)) continue;
      const st = baseName(f.name).toLowerCase(), ad = dirOf(f.name);
      let cands = [];
      for (const g of groups) {
        let best = Infinity;
        for (const d of g.dirs) if (under(ad, d)) best = Math.min(best, depth(d) - depth(ad));
        if (best < Infinity) cands.push([g, best]);
      }
      const named = cands.filter(([g]) => [...g.prefixes].some(pr => pr && st.startsWith(pr)));
      if (named.length) cands = named;
      if (!cands.length) { if (groups.length === 1) groups[0].files.push(f); continue; }
      const m = Math.min(...cands.map(c => c[1]));
      for (const [g, b] of cands) if (b === m) g.files.push(f);
    }
    // De-duplicate layers within a board, then boards that are byte-identical copies.
    const seenBoards = new Map();
    groups = groups.filter(g => {
      const seen = new Set();
      g.files = g.files.filter(f => {
        const k = f.cls.key || f.name;
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      });
      g.layerCount = g.files.filter(f => f.cls.type === 'gerber' && f.cls.kind === 'copper').length;
      g.hasPcb = g.files.some(f => f.cls.type === 'kicad_pcb');
      const sig = g.files.filter(f => f.cls.type === 'gerber' || f.cls.type === 'kicad_pcb')
        .map(f => f.cls.key + ':' + K.hashText(f.text)).sort().join('|');
      if (seenBoards.has(sig)) return false;
      seenBoards.set(sig, g);
      return true;
    });
    // board files first (top-most folder first), then Gerber sets, newest-looking folder first
    return groups.sort((a, b) => (b.hasPcb - a.hasPcb) || K.natCmp(a.name, b.name) ||
      (a.hasPcb ? depth(a.dir || '') - depth(b.dir || '') : 0) || K.natCmp(b.dir || '', a.dir || ''));
  };

  function sideNorm(s) {
    s = String(s || '').trim();
    if (!s) return null;
    return /^(b|bot|bottom|back|bottom ?layer|bottomlayer)$/i.test(s) ? 'B' : 'F';
  }
  function numUnit(s) {
    const m = String(s || '').trim().match(/^([-+]?[\d.]+(?:e[-+]?\d+)?)\s*(mm|mil|mils|in|inch|")?$/i);
    if (!m) return { v: NaN, unit: null };
    const u = (m[2] || '').toLowerCase();
    return { v: parseFloat(m[1]), unit: u === 'mm' ? 1 : (u === 'mil' || u === 'mils') ? 0.0254 : u ? 25.4 : null };
  }
  const cleanVal = v => { v = String(v == null ? '' : v).trim(); return v === '~' ? '' : v; };

  function parsePos(f) {
    const entries = [];
    let units = null;
    if (f.cls.fmt === 'ascii') {
      const um = f.text.match(/Unit\s*=\s*(mm|inch|inches|in)\b/i);
      if (um) units = /^mm/i.test(um[1]) ? 1 : 25.4;
      for (const line of f.text.split(/\r?\n/)) {
        if (!line.trim() || /^\s*#/.test(line)) continue;
        const p = line.trim().split(/\s+/);
        if (p.length < 7) continue;
        const x = parseFloat(p[p.length - 4]), y = parseFloat(p[p.length - 3]);
        if (!isFinite(x) || !isFinite(y)) continue;
        entries.push({
          ref: p[0], value: cleanVal(p[1]), pkg: p.slice(2, p.length - 4).join(' '),
          x, y, rot: parseFloat(p[p.length - 2]), side: sideNorm(p[p.length - 1]),
        });
      }
    } else {
      const rows = K.parseCSV(f.text);
      const c = mapColumns(rows[0] || []);
      for (const r of rows.slice(1)) {
        const ref = (r[c.ref] || '').trim();
        if (!ref) continue;
        const x = numUnit(r[c.x]), y = numUnit(r[c.y]);
        if (!isFinite(x.v) || !isFinite(y.v)) continue;
        if (x.unit) units = x.unit;
        entries.push({
          ref, x: x.v, y: y.v,
          value: c.value >= 0 ? cleanVal(r[c.value]) : '',
          pkg: c.fp >= 0 ? cleanVal(r[c.fp]) : '',
          rot: c.rot >= 0 ? parseFloat(r[c.rot]) : null,
          side: c.side >= 0 ? sideNorm(r[c.side]) : null,
        });
      }
    }
    return { entries, units };
  }

  function parseBom(f) {
    const rows = K.parseCSV(f.text);
    const header = rows[0] || [];
    const c = mapColumns(header);
    const used = new Set([c.ref, c.value, c.fp, c.qty, c.dnp]);
    const extraIdx = header.map((h, i) => i).filter(i => !used.has(i) && header[i]);
    const out = [];
    for (const r of rows.slice(1)) {
      const refs = K.expandRefs(r[c.ref] || '');
      if (!refs.length) continue;
      const fields = {};
      for (const i of extraIdx) if (r[i] && r[i] !== '~') fields[header[i]] = r[i];
      const dnpRaw = c.dnp >= 0 ? (r[c.dnp] || '').trim() : '';
      out.push({
        refs,
        value: c.value >= 0 ? cleanVal(r[c.value]) : '',
        footprint: c.fp >= 0 ? cleanVal(r[c.fp]) : '',
        dnp: !!dnpRaw && !/^(no|n|0|false|fitted|-)$/i.test(dnpRaw),
        fields,
      });
    }
    return { rows: out, extra: extraIdx.map(i => header[i]) };
  }

  const median = a => {
    const s = a.slice().sort((p, q) => p - q);
    const m = s.length >> 1;
    return s.length ? (s.length & 1 ? s[m] : (s[m - 1] + s[m]) / 2) : 0;
  };

  // Find the unit scale / mirroring / offset that best maps position-file
  // centroids onto the pad clusters found in the copper layers.
  function alignPos(entries, units, comps) {
    const pairs = [];
    for (const e of entries) {
      const c = comps.get(e.ref);
      if (c && K.bbOk(c.padBB)) pairs.push([e, (c.padBB[0] + c.padBB[2]) / 2, (c.padBB[1] + c.padBB[3]) / 2]);
    }
    let best = { s: units || 1, nb: false, fy: 1, dx: 0, dy: 0, res: Infinity, n: pairs.length };
    if (!pairs.length) return best;
    for (const s of units ? [units] : [1, 25.4]) {
      for (const nb of [false, true]) {
        for (const fy of [1, -1]) {
          const dxs = [], dys = [];
          for (const [e, cx, cy] of pairs) {
            dxs.push(cx - (nb && e.side === 'B' ? -e.x : e.x) * s);
            dys.push(cy - e.y * s * fy);
          }
          const dx = median(dxs), dy = median(dys);
          const res = median(dxs.map((v, i) => Math.hypot(v - dx, dys[i] - dy)));
          if (res < best.res - 1e-9) best = { s, nb, fy, dx, dy, res, n: pairs.length };
        }
      }
    }
    // Prefer the untouched coordinates when they fit (almost) as well.
    const s0 = units || 1;
    const res0 = median(pairs.map(([e, cx, cy]) => Math.hypot(cx - e.x * s0, cy - e.y * s0)));
    if (res0 <= best.res + 0.05) best = { s: s0, nb: false, fy: 1, dx: 0, dy: 0, res: res0, n: pairs.length };
    if (Math.abs(best.dx) < 1e-6) best.dx = 0;
    if (Math.abs(best.dy) < 1e-6) best.dy = 0;
    return best;
  }

  function gerberDrill(g) {
    const plated = !/^NonPlated/.test((g.attrs['.FileFunction'] || [''])[0]);
    const R = { name: g.name, holes: [], slots: [], bb: g.bb };
    for (const o of g.objects) {
      if (o.k === 'F') R.holes.push({ x: o.x, y: o.y, d: o.ap.d || o.ap.minDim, plated });
      else if (o.k === 'L') {
        for (let i = 2; i < o.pts.length; i += 2) {
          R.slots.push({ x1: o.pts[i - 2], y1: o.pts[i - 1], x2: o.pts[i], y2: o.pts[i + 1], d: o.w, plated });
        }
      }
    }
    return R;
  }

  function polylinesOf(objs) {
    const out = [];
    for (const o of objs) {
      if (o.k === 'L') out.push(o.pts);
      else if (o.k === 'P') { const r = Array.from(o.rings[0]); r.push(r[0], r[1]); out.push(r); }
    }
    return out;
  }

  K.buildBoard = function (files, name) {
    const B = {
      name: name || 'board', files, layers: [],
      copper: { F: null, B: null }, inner: [], silk: {}, fab: {}, court: {}, compLayer: {},
      edge: null, drills: [], comps: new Map(), compList: [], rows: [], flatRows: [],
      extraFields: [], warnings: [], notes: [], bb: null, edgeLoops: [], hasValues: false,
      sources: { pos: [], bom: [], component: [] },
    };
    const posFiles = [], bomFiles = [];
    const place = L => {
      B.layers.push(L);
      switch (L.kind) {
        case 'copper': if (L.side === 'I') B.inner.push(L); else if (!B.copper[L.side]) B.copper[L.side] = L; break;
        case 'silk': B.silk[L.side] = B.silk[L.side] || L; break;
        case 'fab': B.fab[L.side] = B.fab[L.side] || L; break;
        case 'courtyard': B.court[L.side] = B.court[L.side] || L; break;
        case 'component': B.compLayer[L.side] = B.compLayer[L.side] || L; B.sources.component.push(baseName(L.file)); break;
        case 'edge': B.edge = B.edge || L; break;
        case 'drill': B.drills.push(gerberDrill(L.g)); break;
        default: break;
      }
    };
    let pcbFile = null, proFile = null;
    for (const f of files) {
      const c = f.cls;
      try {
        if (c.type === 'gerber' && PARSED.has(c.kind)) {
          const g = K.parseGerber(f.text, f.name);
          for (const w of g.warnings) B.warnings.push(baseName(f.name) + ': ' + w);
          place({ kind: c.kind, side: c.side, idx: c.idx, file: f.name, g });
        } else if (c.type === 'kicad_pcb') pcbFile = pcbFile || f;
        else if (c.type === 'kicad_pro') proFile = proFile || f;
        else if (c.type === 'excellon') B.drills.push(K.parseExcellon(f.text, f.name));
        else if (c.type === 'pos') posFiles.push(f);
        else if (c.type === 'bom') bomFiles.push(f);
      } catch (err) {
        B.warnings.push(baseName(f.name) + ': could not be read (' + err.message + ')');
      }
    }
    // A .kicad_pcb supplies parts, and draws whatever the Gerbers did not.
    let pcb = null;
    if (pcbFile) {
      let vars = {};
      try { vars = (proFile && JSON.parse(proFile.text).text_variables) || {}; } catch (e) { /* not JSON */ }
      try {
        pcb = K.parseKicadPcb(pcbFile.text, { vars });
        B.sources.pcb = [baseName(pcbFile.name)];
        for (const w of pcb.warnings) B.warnings.push(baseName(pcbFile.name) + ': ' + w);
        const drawn = new Set(B.layers.map(L => L.kind));
        for (const L of pcb.layers) if (!drawn.has(L.kind)) { L.file = pcbFile.name; place(L); }
        if (!B.drills.length) B.drills.push(...pcb.drills);
      } catch (err) {
        B.warnings.push(baseName(pcbFile.name) + ': could not be read (' + err.message + ')');
      }
    }
    B.inner.sort((a, b) => a.idx - b.idx);

    // ---- extents and outline ----------------------------------------------
    const bb = K.bbNew();
    if (B.edge && B.edge.g.bb) K.bbUnion(bb, B.edge.g.bb);
    else {
      for (const L of [B.copper.F, B.copper.B, ...B.inner]) if (L && L.g.bb) K.bbUnion(bb, L.g.bb);
      for (const d of B.drills) K.bbUnion(bb, d.bb);
      if (!K.bbOk(bb)) for (const L of B.layers) K.bbUnion(bb, L.g.bb);
    }
    B.bb = K.bbOk(bb) ? bb : [0, 0, 100, 100];
    if (B.edge) {
      const ch = K.chainLoops(polylinesOf(B.edge.g.objects), 0.01);
      B.edgeLoops = ch.loops;
    }

    // ---- components ---------------------------------------------------------
    const comps = B.comps;
    const comp = ref => {
      let c = comps.get(ref);
      if (!c) {
        c = {
          ref, side: null, sideHint: null, votes: { F: 0, B: 0 }, value: '', footprint: '', fields: {},
          dnp: false, pads: [], padsBySide: { F: [], B: [], I: [] }, x: null, y: null, rot: null,
          mount: '', x3Outline: [], courtOutline: { F: [], B: [] }, nets: new Set(), inBom: false,
        };
        comps.set(ref, c);
      }
      return c;
    };
    const validRef = r => !!r && !/[*?]/.test(r) && r !== '~';

    for (const L of [B.copper.F, B.copper.B, ...B.inner]) {
      if (!L) continue;
      for (const o of L.g.objects) {
        const P = o.to['.P'];
        const C = o.to['.C'];
        const ref = P ? P[0] : (C && o.k !== 'L' ? C[0] : null);
        if (!validRef(ref) || o.pol !== 'D' || o.k === 'L') continue;
        const c = comp(ref);
        const net = (o.to['.N'] || [])[0] || '';
        const pad = { o, side: L.side, pin: P ? (P[1] || '') : '', pinName: P ? (P[2] || '') : '', net };
        c.pads.push(pad);
        c.padsBySide[L.side].push(pad);
        if (net && !/^(N\/C|unconnected-)/i.test(net)) c.nets.add(net);
      }
    }
    for (const side of ['F', 'B']) {
      const X = B.compLayer[side];
      if (X) {
        for (const o of X.g.objects) {
          const C = o.to['.C'];
          if (!C || !validRef(C[0])) continue;
          const c = comp(C[0]);
          if (o.fn === 'ComponentMain' && o.k === 'F') {
            c.x = o.x; c.y = o.y;
            c.side = side;
            const g = k => (o.to[k] ? o.to[k].join(',') : '');
            if (g('.CRot')) c.rot = parseFloat(g('.CRot'));
            if (g('.CVal')) c.value = cleanVal(g('.CVal'));
            if (g('.CFtp')) c.footprint = g('.CFtp');
            if (g('.CMnt')) c.mount = g('.CMnt');
            if (g('.CMfr')) c.fields.Manufacturer = g('.CMfr');
            if (g('.CMPN')) c.fields.MPN = g('.CMPN');
            if (g('.CLbD')) c.fields.Description = g('.CLbD');
          } else if (o.k === 'L' && /^ComponentOutline/.test(o.fn || '')) {
            c.x3Outline.push(o.pts);
          }
        }
      }
      const CY = B.court[side];
      if (CY) {
        for (const o of CY.g.objects) {
          const C = o.to['.C'];
          if (!C || !validRef(C[0])) continue;
          const c = comp(C[0]);
          c.courtOutline[side].push(...polylinesOf([o]));
          c.votes[side] += 2;
        }
      }
      for (const L of [B.silk[side], B.fab[side]]) {
        if (!L) continue;
        for (const o of L.g.objects) {
          const C = o.to['.C'];
          if (C && comps.has(C[0])) comps.get(C[0]).votes[side]++;
        }
      }
    }

    // pad bounding boxes (outer copper only; inner pads mirror the outer ones)
    for (const c of comps.values()) {
      const b = K.bbNew();
      for (const p of c.pads) if (p.side !== 'I') K.bbUnion(b, p.o.bb);
      if (!K.bbOk(b)) for (const p of c.pads) K.bbUnion(b, p.o.bb);
      c.padBB = K.bbOk(b) ? b : null;
    }

    // footprints from the .kicad_pcb
    if (pcb) {
      const t = alignPos(pcb.footprints, 1, comps);
      for (const e of pcb.footprints) {
        if (!validRef(e.ref) || (e.boardOnly && !comps.has(e.ref))) continue;
        const c = comp(e.ref);
        c.x = e.x * t.s + t.dx; c.y = e.y * t.s * t.fy + t.dy;
        c.rot = e.rot;
        c.side = e.side;
        if (e.value) c.value = e.value;
        if (e.footprint) c.footprint = e.footprint;
        c.dnp = e.dnp;
        c.excludeBom = e.excludeBom;
        Object.assign(c.fields, e.fields);
      }
    }

    // position files
    for (const f of posFiles) {
      const { entries, units } = parsePos(f);
      if (!entries.length) continue;
      const t = alignPos(entries, units, comps);
      B.sources.pos.push(baseName(f.name));
      if (t.n >= 3 && t.res > 3) B.warnings.push(baseName(f.name) + ': part positions do not line up well with the gerber pads (median error ' + t.res.toFixed(1) + ' mm).');
      for (const e of entries) {
        if (!validRef(e.ref)) continue;
        const c = comp(e.ref);
        const ex = (t.nb && e.side === 'B' ? -e.x : e.x) * t.s + t.dx;
        const ey = e.y * t.s * t.fy + t.dy;
        if (c.x == null) { c.x = ex; c.y = ey; }
        if (c.rot == null && isFinite(e.rot)) c.rot = e.rot;
        if (!c.value && e.value) c.value = e.value;
        if (!c.footprint && e.pkg) c.footprint = e.pkg;
        if (!c.side && e.side) c.side = e.side;
      }
    }

    // BOM CSVs
    const bomRows = [];
    for (const f of bomFiles) {
      const bom = parseBom(f);
      if (!bom.rows.length) continue;
      B.sources.bom.push(baseName(f.name));
      for (const h of bom.extra) if (!B.extraFields.includes(h)) B.extraFields.push(h);
      for (const r of bom.rows) {
        bomRows.push(r);
        for (const ref of r.refs) {
          const c = comps.get(ref);
          if (!c) continue;
          c.inBom = true;
          if (r.value) c.value = r.value;
          if (r.footprint) c.footprint = r.footprint;
          if (r.dnp) c.dnp = true;
          Object.assign(c.fields, r.fields);
        }
      }
    }
    for (const c of comps.values()) {
      for (const k of Object.keys(c.fields)) if (!B.extraFields.includes(k)) B.extraFields.push(k);
    }

    // ---- resolve side, outline and extents per component ----------------------
    for (const c of comps.values()) {
      if (!c.side) {
        if (c.votes.F || c.votes.B) c.side = c.votes.B > c.votes.F ? 'B' : 'F';
        else if (c.padsBySide.B.length && !c.padsBySide.F.length) c.side = 'B';
        else c.side = 'F';
      }
      c.th = c.padsBySide.F.length > 0 && c.padsBySide.B.length > 0;
      let outline = c.x3Outline.length ? c.x3Outline : c.courtOutline[c.side];
      if (!outline.length) outline = c.courtOutline.F.length ? c.courtOutline.F : c.courtOutline.B;
      c.outline = outline;
      const ob = K.bbNew();
      for (const pl of outline) for (let i = 0; i < pl.length; i += 2) K.bbAddPt(ob, pl[i], pl[i + 1]);
      c.outlineBB = K.bbOk(ob) ? ob : null;
      const b = K.bbNew();
      K.bbUnion(b, c.padBB);
      K.bbUnion(b, c.outlineBB);
      if (!K.bbOk(b) && c.x != null) { K.bbAddPt(b, c.x - 0.75, c.y - 0.75); K.bbAddPt(b, c.x + 0.75, c.y + 0.75); }
      c.bb = K.bbOk(b) ? b : null;
      c.hitBB = c.outlineBB || (c.padBB ? K.bbExpand(c.padBB, 0.25) : c.bb);
      c.pin1 = c.pads.filter(p => /^(1|A1|a1)$/.test(p.pin));
      if (c.value) B.hasValues = true;
      delete c.x3Outline; delete c.courtOutline; delete c.votes;
    }
    B.compList = [...comps.values()].filter(c => c.bb).sort((a, b) => K.natCmp(a.ref, b.ref));
    const onBoard = new Set(B.compList.map(c => c.ref));

    // ---- BOM rows -------------------------------------------------------------
    const mkRow = (refs, value, footprint, fields, dnp, fromCsv) => {
      refs = refs.slice().sort(K.natCmp);
      const sides = new Set(refs.filter(r => comps.has(r)).map(r => comps.get(r).side));
      return { refs, value, footprint, fields: fields || {}, dnp: !!dnp, fromCsv, sides, missing: refs.filter(r => !onBoard.has(r)) };
    };
    const rows = [];
    const covered = new Set();
    for (const r of bomRows) {
      rows.push(mkRow(r.refs, r.value, r.footprint, r.fields, r.dnp, true));
      r.refs.forEach(x => covered.add(x));
    }
    const auto = new Map();
    for (const c of B.compList) {
      if (covered.has(c.ref)) continue;
      // value + footprint; without a value, same-type parts with the same footprint
      const key = c.value ? c.value + '\u0000' + c.footprint + '\u0000' + c.dnp + '\u0000' + !!c.excludeBom
        : c.footprint ? '\u0002' + K.refPrefix(c.ref) + '\u0000' + c.footprint
          : '\u0001' + c.ref;
      let g = auto.get(key);
      if (!g) auto.set(key, g = { refs: [], c });
      g.refs.push(c.ref);
    }
    const autoRows = [...auto.values()].map(g => {
      const r = mkRow(g.refs, g.c.value, g.c.footprint, g.c.fields, g.c.dnp, false);
      if (g.refs.every(x => comps.get(x).excludeBom)) r.notInBom = true;
      return r;
    });
    autoRows.sort((a, b) => (!!a.notInBom - !!b.notInBom) || K.natCmp(a.refs[0], b.refs[0]));
    if (!rows.length) rows.push(...autoRows);
    else rows.push(...autoRows.map(r => Object.assign(r, { notInBom: true })));
    B.rows = rows;
    B.flatRows = B.compList.map(c => mkRow([c.ref], c.value, c.footprint, c.fields, c.dnp, c.inBom));
    for (const r of B.flatRows) {
      const c = comps.get(r.refs[0]);
      if ((bomRows.length && !c.inBom) || c.excludeBom) r.notInBom = true;
    }

    B.layerSummary = B.layers.map(L => ({ kind: L.kind, side: L.side, file: baseName(L.file) }));
    return B;
  };

  K._boardInternals = { classifyGerber, stemOf, mapColumns, parsePos, parseBom, alignPos };
})(globalThis.KBM = globalThis.KBM || {});
