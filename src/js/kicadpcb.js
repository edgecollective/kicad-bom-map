/* KiCad BOM Map — reads a .kicad_pcb file (KiCad 5 through 10) directly.
 *
 * Produces the same layer geometry the Gerber parser does (flashes, round-capped
 * polylines, polygons, plus 'T' text objects), drill holes, and one record per
 * footprint with its reference, value, footprint, side, fields and DNP flags.
 * Coordinates are converted to the Gerber convention: millimetres, Y up.
 */
(function (K) {
  'use strict';

  const TAU = Math.PI * 2;
  const D2R = Math.PI / 180;
  const NO_ATTR = Object.freeze({});

  // ---- S-expression reader ----------------------------------------------------
  // Lists become arrays: (at 1 2 90) -> ['at', '1', '2', '90']. Quoted strings are
  // unescaped; everything stays a string and is converted where needed.
  function parseSexpr(text) {
    let i = 0;
    const n = text.length;
    const stack = [];
    let cur = null, root = null;
    while (i < n) {
      const c = text.charCodeAt(i);
      if (c === 40) {                       // (
        const node = [];
        if (cur) { cur.push(node); stack.push(cur); } else root = node;
        cur = node;
        i++;
      } else if (c === 41) {                // )
        cur = stack.pop() || cur;
        i++;
      } else if (c <= 32) {
        i++;
      } else if (c === 34) {                // "
        let s = '';
        i++;
        while (i < n) {
          const ch = text[i];
          if (ch === '\\') {
            const nx = text[i + 1];
            s += nx === 'n' ? '\n' : nx === 't' ? '\t' : nx;
            i += 2;
          } else if (ch === '"') { i++; break; }
          else { s += ch; i++; }
        }
        if (cur) cur.push(s);
      } else {
        const st = i;
        while (i < n) {
          const ch = text.charCodeAt(i);
          if (ch <= 32 || ch === 40 || ch === 41) break;
          i++;
        }
        if (cur) cur.push(text.slice(st, i));
      }
    }
    return root;
  }
  const child = (node, name) => {
    if (!node) return null;
    for (let i = 1; i < node.length; i++) { const c = node[i]; if (Array.isArray(c) && c[0] === name) return c; }
    return null;
  };
  const children = (node, name) => node ? node.filter((c, i) => i > 0 && Array.isArray(c) && c[0] === name) : [];
  const hasAtom = (node, atom) => !!node && node.some((c, i) => i > 0 && c === atom);
  const num = (node, i, d) => { const v = node ? parseFloat(node[i]) : NaN; return isFinite(v) ? v : (d === undefined ? 0 : d); };
  const val = (node, name) => { const c = child(node, name); return c ? c[1] : undefined; };
  const yes = v => v === undefined ? false : !/^(no|false|none)$/.test(v);

  // ---- geometry helpers ---------------------------------------------------------
  const ARC_TOL = 0.0025, MAX_SEG = Math.PI / 36;
  const segs = (r, sweep) => r > 1e-9 ? Math.max(1, Math.min(2000, Math.ceil(Math.abs(sweep) / Math.min(MAX_SEG, 2 * Math.acos(Math.max(-1, 1 - ARC_TOL / r)))))) : 1;
  function arcPts(out, cx, cy, r, a0, sw, skipFirst) {
    const n = segs(r, sw);
    for (let k = skipFirst ? 1 : 0; k <= n; k++) { const a = a0 + sw * k / n; out.push(cx + r * Math.cos(a), cy + r * Math.sin(a)); }
    return out;
  }
  // Arc through three points (any frame); returns flat points from p0 to p2.
  function arc3(x0, y0, xm, ym, x1, y1, out) {
    out = out || [];
    const d = 2 * (x0 * (ym - y1) + xm * (y1 - y0) + x1 * (y0 - ym));
    if (Math.abs(d) < 1e-12) { out.push(x0, y0, x1, y1); return out; }
    const s0 = x0 * x0 + y0 * y0, sm = xm * xm + ym * ym, s1 = x1 * x1 + y1 * y1;
    const cx = (s0 * (ym - y1) + sm * (y1 - y0) + s1 * (y0 - ym)) / d;
    const cy = (s0 * (x1 - xm) + sm * (x0 - x1) + s1 * (xm - x0)) / d;
    const r = Math.hypot(x0 - cx, y0 - cy);
    const a0 = Math.atan2(y0 - cy, x0 - cx), am = Math.atan2(ym - cy, xm - cx), a1 = Math.atan2(y1 - cy, x1 - cx);
    const norm = a => { while (a < 0) a += TAU; while (a >= TAU) a -= TAU; return a; };
    let sw = norm(a1 - a0);
    if (norm(am - a0) > sw) sw -= TAU;      // mid not on the CCW path -> go clockwise
    arcPts(out, cx, cy, r, a0, sw);
    out[out.length - 2] = x1; out[out.length - 1] = y1;
    return out;
  }
  function circleRing(cx, cy, r) { return arcPts([], cx, cy, r, 0, TAU).slice(0, -2); }
  function bezier(p, out) {
    out = out || [];
    const [x0, y0, x1, y1, x2, y2, x3, y3] = p;
    const n = 24;
    for (let k = 0; k <= n; k++) {
      const t = k / n, u = 1 - t;
      out.push(u * u * u * x0 + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * x3,
        u * u * u * y0 + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y3);
    }
    return out;
  }
  // Rectangle centred on the origin with per-corner rounding or chamfering (Y down).
  function rectRing(w, h, r, c, corners) {
    const x0 = -w / 2, y0 = -h / 2, x1 = w / 2, y1 = h / 2, out = [];
    const spec = [
      ['top_left', x0, y0, x0, y0 + c, x0 + c, y0, x0 + r, y0 + r, Math.PI],
      ['top_right', x1, y0, x1 - c, y0, x1, y0 + c, x1 - r, y0 + r, 1.5 * Math.PI],
      ['bottom_right', x1, y1, x1, y1 - c, x1 - c, y1, x1 - r, y1 - r, 0],
      ['bottom_left', x0, y1, x0 + c, y1, x0, y1 - c, x0 + r, y1 - r, 0.5 * Math.PI],
    ];
    for (const [name, px, py, ax, ay, bx, by, cx, cy, a0] of spec) {
      if (c > 0 && corners && corners.has(name)) out.push(ax, ay, bx, by);
      else if (r > 0) arcPts(out, cx, cy, r, a0, Math.PI / 2);
      else out.push(px, py);
    }
    return out;
  }
  // Capsule (round-capped segment) as a polygon.
  function capsule(x1, y1, x2, y2, w) {
    const a = Math.atan2(y2 - y1, x2 - x1), r = w / 2;
    const out = [];
    arcPts(out, x2, y2, r, a - Math.PI / 2, Math.PI);
    arcPts(out, x1, y1, r, a + Math.PI / 2, Math.PI);
    return out;
  }
  const { orient } = K._gerberInternals;

  // ---- text ----------------------------------------------------------------------
  function textStyle(node) {
    const eff = child(node, 'effects');
    const font = child(eff, 'font');
    const size = child(font, 'size');
    const h = size ? num(size, 1, 1) : 1, w = size ? num(size, 2, h) : h;
    const thick = child(font, 'thickness') ? num(child(font, 'thickness'), 1) : h * 0.15;
    const bold = hasAtom(font, 'bold') || yes(val(font, 'bold'));
    const just = child(eff, 'justify') || [];
    const hidden = hasAtom(eff, 'hide') || hasAtom(node, 'hide') || yes(val(node, 'hide')) || yes(val(eff, 'hide'));
    return {
      h, w, thick, bold, hidden,
      hj: just.includes('left') ? 'left' : just.includes('right') ? 'right' : 'center',
      vj: just.includes('top') ? 'top' : just.includes('bottom') ? 'bottom' : 'center',
      mirror: just.includes('mirror'),
    };
  }

  K.parseKicadPcb = function (text, opts) {
    opts = opts || {};
    const root = parseSexpr(text);
    if (!root || (root[0] !== 'kicad_pcb')) throw new Error('not a KiCad board file');
    const R = { layers: [], drills: [], footprints: [], warnings: [], title: '' };
    const slots = new Map();

    // copper stack order (F, In1..n, B)
    const cuNames = [];
    for (const l of children(root, 'layers')[0] || []) {
      if (Array.isArray(l) && /^(F|B|In\d+)\.Cu$/.test(l[1])) cuNames.push(l[1]);
    }
    const inner = cuNames.filter(n => /^In/.test(n)).sort((a, b) => parseInt(a.slice(2), 10) - parseInt(b.slice(2), 10));
    const stack = ['F.Cu', ...inner, 'B.Cu'];

    function slotOf(name) {
      if (!name) return null;
      let kind, side = null, idx = 0, m;
      if (name === 'F.Cu') { kind = 'copper'; side = 'F'; idx = 1; }
      else if (name === 'B.Cu') { kind = 'copper'; side = 'B'; }
      else if ((m = name.match(/^In(\d+)\.Cu$/))) { kind = 'copper'; side = 'I'; idx = +m[1] + 1; }
      else if ((m = name.match(/^([FB])\.(SilkS|Silkscreen)$/))) { kind = 'silk'; side = m[1]; }
      else if ((m = name.match(/^([FB])\.Fab$/))) { kind = 'fab'; side = m[1]; }
      else if ((m = name.match(/^([FB])\.(CrtYd|Courtyard)$/))) { kind = 'courtyard'; side = m[1]; }
      else if (name === 'Edge.Cuts') kind = 'edge';
      else return null;
      const key = kind + ':' + (side || '') + ':' + idx;
      let L = slots.get(key);
      if (!L) {
        L = { kind, side, idx, g: { name: name, attrs: {}, objects: [], hasClear: false, bb: null, warnings: [] } };
        slots.set(key, L);
      }
      return L;
    }
    const layerNames = node => {
      const ls = child(node, 'layers');
      const out = ls ? ls.slice(1) : [];
      const l = val(node, 'layer');
      if (l) out.push(l);
      const exp = [];
      for (const n of out) {
        if (n === '*.Cu') exp.push(...stack);
        else if (n === 'F&B.Cu') exp.push('F.Cu', 'B.Cu');
        else exp.push(n);
      }
      return exp;
    };
    const netOf = node => { const n = child(node, 'net'); return n ? String(n[n.length - 1]) : ''; };
    const width = node => {
      const st = child(node, 'stroke');
      if (st) return num(child(st, 'width'), 1);
      return num(child(node, 'width'), 1);
    };
    const filled = node => { const f = val(node, 'fill'); return f === 'solid' || f === 'yes'; };

    // project / title-block variables for ${...} substitution
    const vars = Object.assign({}, opts.vars || {});
    const tb = child(root, 'title_block');
    if (tb) {
      vars.TITLE = val(tb, 'title') || ''; vars.ISSUE_DATE = val(tb, 'date') || ''; vars.REVISION = val(tb, 'rev') || '';
      vars.COMPANY = val(tb, 'company') || '';
      for (const c of children(tb, 'comment')) vars['COMMENT' + c[1]] = c[2] || '';
      R.title = vars.TITLE;
    }
    const subst = (s, local) => String(s).replace(/\$\{([^}]+)\}/g, (m, k) => {
      const key = k.toUpperCase();
      let v = local && local[key] !== undefined ? local[key] : vars[k] !== undefined ? vars[k] : vars[key];
      if (typeof v === 'string' && /\$\{/.test(v) && v !== s) v = subst(v, local);
      return v === undefined ? m : v;
    });

    // ---- emitters --------------------------------------------------------------
    const apCache = new Map();
    function aperture(key, shapes, kind, d, fn) {
      let ap = apCache.get(key);
      if (ap) return ap;
      const bb = K.bbNew();
      for (const s of shapes) {
        if (s.t === 'c') { K.bbAddPt(bb, s.x - s.r, s.y - s.r); K.bbAddPt(bb, s.x + s.r, s.y + s.r); }
        else for (let i = 0; i < s.rings[0].length; i += 2) K.bbAddPt(bb, s.rings[0][i], s.rings[0][i + 1]);
      }
      ap = { kind, d, shapes, bb: K.bbOk(bb) ? bb : [0, 0, 0, 0], fn, fnv: [fn] };
      ap.minDim = Math.min(ap.bb[2] - ap.bb[0], ap.bb[3] - ap.bb[1]);
      apCache.set(key, ap);
      return ap;
    }
    const push = (L, o) => { o.pol = 'D'; if (!o.to) o.to = NO_ATTR; L.g.objects.push(o); };
    function emitPolyline(L, pts, w, to, closed) {
      if (pts.length < 4) return;
      if (closed) pts.push(pts[0], pts[1]);
      push(L, { k: 'L', pts, w: Math.max(0, w), to });
    }
    function emitPoly(L, ring, to, reg) {
      if (ring.length < 6) return;
      push(L, { k: 'P', rings: [orient(ring, true)], reg: !!reg, fn: reg ? 'Conductor' : undefined, to });
    }

    // A graphic item (fp_* in footprint-local coordinates via xf, gr_* via identity).
    function graphic(node, xf, to) {
      const type = node[0].replace(/^(fp|gr)_/, '');
      const L = slotOf(val(node, 'layer'));
      if (!L) return;
      const w = width(node), fill = filled(node);
      const P = (nm) => { const c = child(node, nm); return c ? xf(num(c, 1), num(c, 2)) : null; };
      switch (type) {
        case 'line': { const a = P('start'), b = P('end'); if (a && b) emitPolyline(L, [a[0], a[1], b[0], b[1]], w, to); break; }
        case 'arc': {
          const a = P('start'), m = P('mid'), b = P('end');
          if (a && m && b) emitPolyline(L, arc3(a[0], a[1], m[0], m[1], b[0], b[1]), w, to);
          else if (child(node, 'angle')) {               // KiCad 5: start = centre, end = arc start
            const c0 = child(node, 'start'), e0 = child(node, 'end');
            const cx = num(c0, 1), cy = num(c0, 2), sx = num(e0, 1), sy = num(e0, 2);
            const r = Math.hypot(sx - cx, sy - cy), a0 = Math.atan2(sy - cy, sx - cx), sw = num(child(node, 'angle'), 1) * D2R;
            const local = arcPts([], cx, cy, r, a0, sw), pts = [];
            for (let i = 0; i < local.length; i += 2) pts.push(...xf(local[i], local[i + 1]));
            emitPolyline(L, pts, w, to);
          }
          break;
        }
        case 'circle': {
          const c0 = child(node, 'center'), e0 = child(node, 'end');
          if (!c0 || !e0) break;
          const cx = num(c0, 1), cy = num(c0, 2), r = Math.hypot(num(e0, 1) - cx, num(e0, 2) - cy);
          const local = circleRing(cx, cy, fill ? r + w / 2 : r), pts = [];
          for (let i = 0; i < local.length; i += 2) pts.push(...xf(local[i], local[i + 1]));
          if (fill) emitPoly(L, pts, to); else emitPolyline(L, pts, w, to, true);
          break;
        }
        case 'rect': {
          const s0 = child(node, 'start'), e0 = child(node, 'end');
          if (!s0 || !e0) break;
          const x0 = num(s0, 1), y0 = num(s0, 2), x1 = num(e0, 1), y1 = num(e0, 2);
          const pts = [...xf(x0, y0), ...xf(x1, y0), ...xf(x1, y1), ...xf(x0, y1)];
          if (fill) emitPoly(L, pts.slice(), to);
          if (!fill || w > 0) emitPolyline(L, pts, w, to, true);
          break;
        }
        case 'poly': {
          const pts = ptsOf(child(node, 'pts'), xf);
          if (fill) emitPoly(L, pts.slice(), to);
          if (!fill || w > 0) emitPolyline(L, pts, w, to, true);
          break;
        }
        case 'curve': case 'bezier': {
          const raw = (child(node, 'pts') || []).filter(Array.isArray).map(p => xf(num(p, 1), num(p, 2)));
          if (raw.length === 4) emitPolyline(L, bezier(raw.flat()), w, to);
          break;
        }
        default: break;
      }
    }
    function ptsOf(pts, xf) {
      const out = [];
      for (const p of (pts || []).slice(1)) {
        if (!Array.isArray(p)) continue;
        if (p[0] === 'xy') out.push(...xf(num(p, 1), num(p, 2)));
        else if (p[0] === 'arc') {
          const a = child(p, 'start'), m = child(p, 'mid'), b = child(p, 'end');
          if (a && m && b) {
            const A = xf(num(a, 1), num(a, 2)), M = xf(num(m, 1), num(m, 2)), B = xf(num(b, 1), num(b, 2));
            arc3(A[0], A[1], M[0], M[1], B[0], B[1], out);
          }
        }
      }
      return out;
    }
    function emitText(node, str, x, y, angle, to, local, keepUpright) {
      const st = textStyle(node);
      if (st.hidden) return;
      const L = slotOf(val(node, 'layer'));
      if (!L) return;
      str = subst(str, local);
      if (!str.trim()) return;
      if (keepUpright) { while (angle > 90) angle -= 180; while (angle <= -90) angle += 180; }
      push(L, { k: 'T', x, y, text: str, lines: str.split('\n'), h: st.h, w: st.w, thick: st.thick, bold: st.bold, angle, mirror: st.mirror, hj: st.hj, vj: st.vj, to });
    }

    // ---- pads ---------------------------------------------------------------------
    function padShapes(pad, ang, ox, oy) {
      const shape = pad[3];
      const size = child(pad, 'size');
      const w = num(size, 1), h = num(size, 2, w);
      // pad-local (Y down) -> aperture-local (Y up), rotated by the absolute pad angle
      const r = ang * D2R, c = Math.cos(r), s = Math.sin(r);
      const T = (u, v) => { u += ox; v += oy; return [u * c + v * s, -(v * c - u * s)]; };
      const ring = flat => { const out = []; for (let i = 0; i < flat.length; i += 2) out.push(...T(flat[i], flat[i + 1])); return { t: 'p', rings: [orient(out, true)] }; };
      const circ = (u, v, rad) => { const p = T(u, v); return { t: 'c', x: p[0], y: p[1], r: rad }; };
      const shapes = [];
      const baseRect = () => {
        const rr = (val(pad, 'roundrect_rratio') !== undefined ? +val(pad, 'roundrect_rratio') : 0) * Math.min(w, h);
        const chamfer = child(pad, 'chamfer');
        const cr = (val(pad, 'chamfer_ratio') !== undefined ? +val(pad, 'chamfer_ratio') : 0) * Math.min(w, h);
        return ring(rectRing(w, h, shape === 'roundrect' ? rr : 0, cr, chamfer ? new Set(chamfer.slice(1)) : null));
      };
      switch (shape) {
        case 'circle': shapes.push(circ(0, 0, w / 2)); break;
        case 'oval': shapes.push(ring(rectRing(w, h, Math.min(w, h) / 2, 0, null))); break;
        case 'trapezoid': {
          const dl = child(pad, 'rect_delta');
          const tx = num(dl, 1) / 2, ty = num(dl, 2) / 2, hx = w / 2, hy = h / 2;
          shapes.push(ring([-hx - ty, hy + tx, -hx + ty, -hy - tx, hx - ty, -hy + tx, hx + ty, hy - tx]));
          break;
        }
        case 'custom': {
          const opt = child(pad, 'options');
          if (val(opt, 'anchor') === 'circle') shapes.push(circ(0, 0, w / 2));
          else shapes.push(ring(rectRing(w, h, 0, 0, null)));
          for (const p of (child(pad, 'primitives') || []).slice(1)) {
            if (!Array.isArray(p)) continue;
            const pw = width(p), pf = filled(p) || p[0] === 'gr_poly';
            const pt = nm => { const q = child(p, nm); return q ? [num(q, 1), num(q, 2)] : null; };
            if (p[0] === 'gr_poly') {
              const pts = []; for (const q of (child(p, 'pts') || []).slice(1)) if (Array.isArray(q) && q[0] === 'xy') pts.push(num(q, 1), num(q, 2));
              if (pts.length >= 6) shapes.push(ring(pts));
            } else if (p[0] === 'gr_line') {
              const a = pt('start'), b = pt('end');
              if (a && b && pw > 0) shapes.push(ring(capsule(a[0], a[1], b[0], b[1], pw)));
            } else if (p[0] === 'gr_circle') {
              const a = pt('center'), b = pt('end');
              if (a && b) shapes.push(circ(a[0], a[1], Math.hypot(b[0] - a[0], b[1] - a[1]) + (pf ? pw / 2 : 0)));
            } else if (p[0] === 'gr_rect') {
              const a = pt('start'), b = pt('end');
              if (a && b) shapes.push(ring([a[0], a[1], b[0], a[1], b[0], b[1], a[0], b[1]]));
            } else if (p[0] === 'gr_arc') {
              const a = pt('start'), m = pt('mid'), b = pt('end');
              if (a && m && b && pw > 0) {
                const pl = arc3(a[0], a[1], m[0], m[1], b[0], b[1]);
                for (let i = 2; i < pl.length; i += 2) shapes.push(ring(capsule(pl[i - 2], pl[i - 1], pl[i], pl[i + 1], pw)));
              }
            }
          }
          break;
        }
        default: shapes.push(baseRect()); break;       // rect, roundrect (+ chamfer)
      }
      return { shapes, w, h };
    }

    // ---- footprints -------------------------------------------------------------
    const drill = { name: 'board drills', holes: [], slots: [], bb: null };
    let warnedPadstack = false;
    for (const fp of root.slice(1)) {
      if (!Array.isArray(fp) || (fp[0] !== 'footprint' && fp[0] !== 'module')) continue;
      const at = child(fp, 'at');
      const fx = num(at, 1), fy = num(at, 2), fa = num(at, 3);
      const fr = fa * D2R, fc = Math.cos(fr), fs = Math.sin(fr);
      const xf = (lx, ly) => [fx + lx * fc + ly * fs, -(fy + ly * fc - lx * fs)];
      const side = /^B\./.test(val(fp, 'layer') || '') ? 'B' : 'F';
      const lib = typeof fp[1] === 'string' ? fp[1] : '';

      // reference, value and fields (KiCad 8+ properties, or KiCad 5-7 fp_text)
      let ref = '', value = '';
      const fields = {};
      for (const p of children(fp, 'property')) {
        const k = p[1], v = p[2];
        if (k === 'Reference') ref = v;
        else if (k === 'Value') value = v;
        else if (typeof v === 'string' && v && !/^(Footprint|Datasheet|ki_|Sheetfile|Sheetname)/i.test(k)) fields[k] = v;
      }
      for (const t of children(fp, 'fp_text')) {
        if (t[1] === 'reference' && !ref) ref = t[2];
        if (t[1] === 'value' && !value) value = t[2];
      }
      const attr = child(fp, 'attr') || [];
      const local = { REFERENCE: ref, VALUE: value, FOOTPRINT_NAME: lib.replace(/^.*:/, ''), FOOTPRINT_LIBRARY: lib.replace(/:.*$/, '') };
      const refOk = ref && !/[*?]/.test(ref) && ref !== '~';
      const cTo = refOk ? { '.C': [ref] } : NO_ATTR;

      for (const item of fp.slice(1)) {
        if (!Array.isArray(item)) continue;
        const tag = item[0];
        if (tag === 'property') {
          const a = child(item, 'at');
          if (!a || !val(item, 'layer')) continue;
          const p = xf(num(a, 1), num(a, 2));
          emitText(item, item[2] || '', p[0], p[1], num(a, 3, 0), cTo, local, true);
        } else if (tag === 'fp_text') {
          const a = child(item, 'at');
          if (!a) continue;
          const p = xf(num(a, 1), num(a, 2));
          const s = item[1] === 'reference' ? '${REFERENCE}' : item[1] === 'value' ? '${VALUE}' : item[2];
          emitText(item, item[1] === 'user' ? item[2] : s, p[0], p[1], num(a, 3, 0), cTo, local, true);
        } else if (/^fp_(line|arc|circle|rect|poly|curve)$/.test(tag)) {
          graphic(item, xf, cTo);
        } else if (tag === 'zone') {
          zone(item);
        } else if (tag === 'pad') {
          const type = item[2];
          const pa = child(item, 'at');
          const pp = xf(num(pa, 1), num(pa, 2));
          const pang = num(pa, 3, 0);
          const dr = child(item, 'drill');
          const off = child(dr, 'offset');
          const ox = off ? num(off, 1) : 0, oy = off ? num(off, 2) : 0;
          if (child(item, 'padstack') && !warnedPadstack) { warnedPadstack = true; R.warnings.push('Per-layer pad stacks are drawn with their front shape on every layer.'); }
          // copper sits at the pad position plus the (pad-rotated) drill offset
          const { shapes, w, h } = padShapes(item, pang, 0, 0);
          const pr = pang * D2R, pc = Math.cos(pr), ps = Math.sin(pr);
          const sx = pp[0] + ox * pc + oy * ps, sy = pp[1] - (oy * pc - ox * ps);
          const net = netOf(item);
          const pinfn = val(item, 'pinfunction') || '';
          const pin = typeof item[1] === 'string' ? item[1] : '';
          const to = refOk ? { '.P': [ref, pin, pinfn], '.N': [net] } : { '.N': [net] };
          const fn = type === 'smd' ? 'SMDPad,CuDef' : type === 'np_thru_hole' ? 'NonConductor' : 'ComponentPad';
          // drill hole
          let drillD = 0;
          if (dr && (type === 'thru_hole' || type === 'np_thru_hole')) {
            const plated = type === 'thru_hole';
            if (dr[1] === 'oval') {
              const dw = num(dr, 2), dh = num(dr, 3, dw);
              const r = pang * D2R, c = Math.cos(r), s = Math.sin(r);
              const L2 = Math.abs(dw - dh) / 2, ux = dw > dh ? L2 : 0, uy = dw > dh ? 0 : L2;
              const ax = ux * c + uy * s, ay = -(uy * c - ux * s);
              drill.slots.push({ x1: pp[0] - ax, y1: pp[1] - ay, x2: pp[0] + ax, y2: pp[1] + ay, d: Math.min(dw, dh), plated });
              drillD = Math.min(dw, dh);
            } else {
              drillD = num(dr, 1);
              if (drillD > 0) drill.holes.push({ x: pp[0], y: pp[1], d: drillD, plated });
            }
          }
          if (type === 'np_thru_hole' && Math.max(w, h) <= drillD + 1e-6) continue;   // bare hole, no copper
          const key = JSON.stringify([item[3], w, h, pang, val(item, 'roundrect_rratio'), val(item, 'chamfer_ratio'),
            child(item, 'chamfer'), child(item, 'rect_delta'), item[3] === 'custom' ? child(item, 'primitives') : 0, child(item, 'options')]);
          const simpleCircle = item[3] === 'circle';
          const ap = aperture(key, shapes, simpleCircle ? 'C' : 'M', simpleCircle ? w : 0, fn);
          for (const ln of layerNames(item)) {
            const L = slotOf(ln);
            if (L && L.kind === 'copper') push(L, { k: 'F', ap, x: sx, y: sy, fn, to });
          }
        }
      }
      if (refOk) {
        R.footprints.push({
          ref, value: value === '~' ? '' : value, footprint: lib, side, x: fx, y: -fy, rot: fa, fields,
          dnp: hasAtom(attr, 'dnp'), excludeBom: hasAtom(attr, 'exclude_from_bom') || hasAtom(attr, 'virtual'),
          boardOnly: hasAtom(attr, 'board_only'),
        });
      }
    }

    // ---- board-level items ----------------------------------------------------------
    const id = (x, y) => [x, -y];
    function zone(z) {
      const net = val(z, 'net_name') || netOf(z);
      const zl = val(z, 'layer');
      for (const fpg of children(z, 'filled_polygon')) {
        const L = slotOf(val(fpg, 'layer') || zl);
        if (!L) continue;
        emitPoly(L, ptsOf(child(fpg, 'pts'), id), net ? { '.N': [net] } : NO_ATTR, L.kind === 'copper');
      }
    }
    for (const it of root.slice(1)) {
      if (!Array.isArray(it)) continue;
      const tag = it[0];
      if (tag === 'segment') {
        const L = slotOf(val(it, 'layer'));
        const a = child(it, 'start'), b = child(it, 'end');
        if (L && a && b) push(L, { k: 'L', pts: [num(a, 1), -num(a, 2), num(b, 1), -num(b, 2)], w: num(child(it, 'width'), 1), fn: 'Conductor', to: { '.N': [netOf(it)] } });
      } else if (tag === 'arc') {
        const L = slotOf(val(it, 'layer'));
        const a = child(it, 'start'), m = child(it, 'mid'), b = child(it, 'end');
        if (L && a && m && b) push(L, { k: 'L', pts: arc3(num(a, 1), -num(a, 2), num(m, 1), -num(m, 2), num(b, 1), -num(b, 2)), w: num(child(it, 'width'), 1), fn: 'Conductor', to: { '.N': [netOf(it)] } });
      } else if (tag === 'via') {
        const a = child(it, 'at');
        const x = num(a, 1), y = -num(a, 2), size = num(child(it, 'size'), 1), dd = num(child(it, 'drill'), 1);
        const names = layerNames(it).filter(n => stack.includes(n));
        let i0 = stack.indexOf(names[0]), i1 = stack.indexOf(names[names.length - 1]);
        if (i0 < 0 || i1 < 0) { i0 = 0; i1 = stack.length - 1; }
        if (i0 > i1) [i0, i1] = [i1, i0];
        const ap = aperture('via:' + size, [{ t: 'c', x: 0, y: 0, r: size / 2 }], 'C', size, 'ViaPad');
        const to = { '.N': [netOf(it)] };
        for (let k = i0; k <= i1; k++) { const L = slotOf(stack[k]); if (L) push(L, { k: 'F', ap, x, y, fn: 'ViaPad', to }); }
        if (dd > 0) drill.holes.push({ x, y, d: dd, plated: true });
      } else if (tag === 'zone') {
        zone(it);
      } else if (/^gr_(line|arc|circle|rect|poly|curve)$/.test(tag)) {
        graphic(it, id, NO_ATTR);
      } else if (tag === 'gr_text') {
        const a = child(it, 'at');
        if (a) emitText(it, it[1] || '', num(a, 1), -num(a, 2), num(a, 3, 0), NO_ATTR, null, false);
      }
    }

    // ---- extents -----------------------------------------------------------------
    for (const L of slots.values()) {
      const lb = K.bbNew();
      for (const o of L.g.objects) {
        let b;
        if (o.k === 'F') b = [o.x + o.ap.bb[0], o.y + o.ap.bb[1], o.x + o.ap.bb[2], o.y + o.ap.bb[3]];
        else if (o.k === 'L') { b = K.bbNew(); for (let q = 0; q < o.pts.length; q += 2) K.bbAddPt(b, o.pts[q], o.pts[q + 1]); b = K.bbExpand(b, o.w / 2); }
        else if (o.k === 'P') { b = K.bbNew(); const r = o.rings[0]; for (let q = 0; q < r.length; q += 2) K.bbAddPt(b, r[q], r[q + 1]); }
        else { const e = Math.max(o.h, Math.max(...o.lines.map(s => s.length)) * o.w * 0.6); b = [o.x - e, o.y - e, o.x + e, o.y + e]; }
        o.bb = b;
        K.bbUnion(lb, b);
      }
      L.g.bb = K.bbOk(lb) ? lb : null;
      R.layers.push(L);
    }
    const db = K.bbNew();
    for (const h of drill.holes) { K.bbAddPt(db, h.x - h.d / 2, h.y - h.d / 2); K.bbAddPt(db, h.x + h.d / 2, h.y + h.d / 2); }
    for (const s of drill.slots) { K.bbAddPt(db, s.x1, s.y1); K.bbAddPt(db, s.x2, s.y2); }
    drill.bb = K.bbOk(db) ? db : null;
    if (drill.holes.length || drill.slots.length) R.drills.push(drill);
    return R;
  };

  K._kicadInternals = { parseSexpr, arc3, rectRing };
})(globalThis.KBM = globalThis.KBM || {});
