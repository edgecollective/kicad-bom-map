/* KiCad BOM Map — Gerber RS-274X / X2 parser.
 *
 * Produces flat geometry in millimetres (Y up, as in the file):
 *   { k:'F', ap, x, y }            flash of aperture `ap` at (x, y)
 *   { k:'L', pts:[x0,y0,...], w }  round-capped polyline (draws and arcs)
 *   { k:'P', rings:[Float64Array] } filled polygon (regions); ring 0 is CCW,
 *                                   any further rings are CW holes
 * Every object also carries: pol ('D' dark | 'C' clear), fn (AperFunction),
 * to (object attributes such as {'.P':['R1','2','~'], '.N':['GND']}) and bb.
 */
(function (K) {
  'use strict';

  const TAU = Math.PI * 2;
  const ARC_TOL = 0.0025;            // max chord error when flattening arcs (mm)
  const MAX_SEG = Math.PI / 36;      // never longer than 5 degrees

  function segCount(r, sweep) {
    if (!(r > 1e-9)) return 1;
    const t = Math.min(MAX_SEG, 2 * Math.acos(Math.max(-1, 1 - ARC_TOL / r)));
    return Math.max(1, Math.min(2000, Math.ceil(Math.abs(sweep) / t)));
  }

  // Append arc points after the start point; the exact end point is pushed last.
  function pushArc(out, cx, cy, r, a0, sw, x1, y1) {
    const n = segCount(r, sw);
    for (let k = 1; k < n; k++) {
      const a = a0 + sw * k / n;
      out.push(cx + r * Math.cos(a), cy + r * Math.sin(a));
    }
    out.push(x1, y1);
  }

  function arcRing(out, cx, cy, r, a0, sw) {
    const n = segCount(r, sw);
    for (let k = 0; k <= n; k++) {
      const a = a0 + sw * k / n;
      out.push(cx + r * Math.cos(a), cy + r * Math.sin(a));
    }
    return out;
  }

  function solveArc(x0, y0, x1, y1, i, j, cw, multi) {
    if (multi) {
      const cx = x0 + i, cy = y0 + j;
      const r = Math.hypot(x0 - cx, y0 - cy);
      const a0 = Math.atan2(y0 - cy, x0 - cx), a1 = Math.atan2(y1 - cy, x1 - cx);
      let sw = a1 - a0;
      if (Math.abs(x0 - x1) < 1e-9 && Math.abs(y0 - y1) < 1e-9) sw = cw ? -TAU : TAU;
      else if (cw) { while (sw >= 0) sw -= TAU; while (sw < -TAU) sw += TAU; }
      else { while (sw <= 0) sw += TAU; while (sw > TAU) sw -= TAU; }
      return { cx, cy, r, a0, sw };
    }
    // Single-quadrant mode: I/J are unsigned; pick the centre that gives <= 90 degrees.
    let best = null;
    for (const si of [1, -1]) for (const sj of [1, -1]) {
      const cx = x0 + si * Math.abs(i), cy = y0 + sj * Math.abs(j);
      const r0 = Math.hypot(x0 - cx, y0 - cy), r1 = Math.hypot(x1 - cx, y1 - cy);
      const a0 = Math.atan2(y0 - cy, x0 - cx), a1 = Math.atan2(y1 - cy, x1 - cx);
      let sw = a1 - a0;
      if (cw) { while (sw > 0) sw -= TAU; while (sw < -TAU) sw += TAU; }
      else { while (sw < 0) sw += TAU; while (sw > TAU) sw -= TAU; }
      if (Math.abs(sw) > Math.PI / 2 + 1e-6) continue;
      const err = Math.abs(r0 - r1);
      if (!best || err < best.err) best = { cx, cy, r: r0, a0, sw, err };
    }
    return best || { cx: x0, cy: y0, r: 0, a0: 0, sw: 0 };
  }

  function ringArea(p) {
    let a = 0;
    const n = p.length;
    for (let i = 0, j = n - 2; i < n; j = i, i += 2) a += p[j] * p[i + 1] - p[i] * p[j + 1];
    return a / 2;
  }

  // Return a Float64Array with the requested orientation (CCW = positive area).
  function orient(p, ccw) {
    const n = p.length;
    if ((ringArea(p) >= 0) === ccw) return Float64Array.from(p);
    const q = new Float64Array(n);
    for (let i = 0; i < n; i += 2) { q[n - 2 - i] = p[i]; q[n - 1 - i] = p[i + 1]; }
    return q;
  }

  function ringBB(r, b) {
    b = b || K.bbNew();
    for (let i = 0; i < r.length; i += 2) K.bbAddPt(b, r[i], r[i + 1]);
    return b;
  }

  function rotPts(p, deg) {
    if (!deg) return p;
    const a = deg * Math.PI / 180, c = Math.cos(a), s = Math.sin(a);
    for (let i = 0; i < p.length; i += 2) {
      const x = p[i], y = p[i + 1];
      p[i] = x * c - y * s;
      p[i + 1] = x * s + y * c;
    }
    return p;
  }

  function circleRing(cx, cy, r) { return arcRing([], cx, cy, r, 0, TAU).slice(0, -2); }
  function rectRing(x0, y0, x1, y1) { return [x0, y0, x1, y0, x1, y1, x0, y1]; }
  function obroundRing(w, h) {
    if (Math.abs(w - h) < 1e-9) return circleRing(0, 0, w / 2);
    const p = [];
    if (w > h) {
      const r = h / 2, d = (w - h) / 2;
      arcRing(p, d, 0, r, -Math.PI / 2, Math.PI);
      arcRing(p, -d, 0, r, Math.PI / 2, Math.PI);
    } else {
      const r = w / 2, d = (h - w) / 2;
      arcRing(p, 0, d, r, 0, Math.PI);
      arcRing(p, 0, -d, r, Math.PI, Math.PI);
    }
    return p;
  }
  function regPolyRing(cx, cy, d, n, rot) {
    const p = [];
    n = Math.max(3, Math.round(n) || 3);
    const a0 = (rot || 0) * Math.PI / 180;
    for (let k = 0; k < n; k++) {
      const a = a0 + TAU * k / n;
      p.push(cx + d / 2 * Math.cos(a), cy + d / 2 * Math.sin(a));
    }
    return p;
  }

  // Convex hull (monotone chain) of a flat point list; returns CCW flat list.
  function hull(flat) {
    const pts = [];
    for (let i = 0; i < flat.length; i += 2) pts.push([flat[i], flat[i + 1]]);
    pts.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    if (pts.length < 3) return flat;
    const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
    const lo = [], up = [];
    for (const p of pts) {
      while (lo.length >= 2 && cross(lo[lo.length - 2], lo[lo.length - 1], p) <= 0) lo.pop();
      lo.push(p);
    }
    for (let i = pts.length - 1; i >= 0; i--) {
      const p = pts[i];
      while (up.length >= 2 && cross(up[up.length - 2], up[up.length - 1], p) <= 0) up.pop();
      up.push(p);
    }
    up.pop(); lo.pop();
    const out = [];
    for (const p of lo.concat(up)) out.push(p[0], p[1]);
    return out;
  }

  // ---- aperture macro expressions -----------------------------------------
  function evalExpr(src, vars) {
    const s = String(src).replace(/\s+/g, '');
    let i = 0;
    const num = /^(\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/;
    function factor() {
      const c = s[i];
      if (c === '+') { i++; return factor(); }
      if (c === '-') { i++; return -factor(); }
      if (c === '(') { i++; const v = expr(); if (s[i] === ')') i++; return v; }
      if (c === '$') {
        i++;
        const m = /^\d+/.exec(s.slice(i));
        if (!m) return 0;
        i += m[0].length;
        return vars[+m[0]] || 0;
      }
      const m = num.exec(s.slice(i));
      if (!m) { i = s.length; return 0; }
      i += m[0].length;
      return parseFloat(m[0]);
    }
    function term() {
      let v = factor();
      while (s[i] === 'x' || s[i] === 'X' || s[i] === '/') {
        const op = s[i++];
        const f = factor();
        v = op === '/' ? v / f : v * f;
      }
      return v;
    }
    function expr() {
      let v = term();
      while (s[i] === '+' || s[i] === '-') {
        const op = s[i++];
        const t = term();
        v = op === '+' ? v + t : v - t;
      }
      return v;
    }
    return expr();
  }

  // Evaluate an aperture macro into shapes (in file units, before unit scaling).
  function evalMacro(blocks, params) {
    const vars = {};
    params.forEach((v, n) => { vars[n + 1] = v; });
    const shapes = [];
    const poly = (ring, on) => shapes.push({ t: 'p', rings: [orient(ring, on)] });
    for (const raw of blocks) {
      const blk = raw.trim();
      if (!blk || /^0(\s|$)/.test(blk)) continue;
      if (blk[0] === '$') {
        const m = blk.match(/^\$(\d+)\s*=\s*(.+)$/);
        if (m) vars[+m[1]] = evalExpr(m[2], vars);
        continue;
      }
      const parts = blk.split(',');
      const code = parseInt(parts[0], 10);
      const a = parts.slice(1).map(e => evalExpr(e, vars));
      switch (code) {
        case 1: { // circle: exposure, diameter, cx, cy[, rot]
          const p = rotPts([a[2] || 0, a[3] || 0], a[4] || 0);
          if (a[0]) shapes.push({ t: 'c', x: p[0], y: p[1], r: Math.abs(a[1]) / 2 });
          else poly(circleRing(p[0], p[1], Math.abs(a[1]) / 2), false);
          break;
        }
        case 2: case 20: { // vector line: exp, width, x1, y1, x2, y2, rot
          const [exp, w, x1, y1, x2, y2, rot] = a;
          const len = Math.hypot(x2 - x1, y2 - y1);
          if (!(len > 0) || !(w > 0)) break;
          const nx = -(y2 - y1) / len * w / 2, ny = (x2 - x1) / len * w / 2;
          poly(rotPts([x1 - nx, y1 - ny, x2 - nx, y2 - ny, x2 + nx, y2 + ny, x1 + nx, y1 + ny], rot || 0), !!exp);
          break;
        }
        case 21: { // centre line: exp, w, h, cx, cy, rot
          const [exp, w, h, cx, cy, rot] = a;
          poly(rotPts(rectRing(cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2), rot || 0), !!exp);
          break;
        }
        case 22: { // lower-left line (deprecated): exp, w, h, x, y, rot
          const [exp, w, h, x, y, rot] = a;
          poly(rotPts(rectRing(x, y, x + w, y + h), rot || 0), !!exp);
          break;
        }
        case 4: { // outline: exp, n, x0, y0, ... xn, yn, rot
          const n = Math.round(a[1]);
          const pts = a.slice(2, 2 + 2 * (n + 1));
          const rot = a[2 + 2 * (n + 1)] || 0;
          if (pts.length >= 6) {
            if (pts[0] === pts[pts.length - 2] && pts[1] === pts[pts.length - 1]) pts.length -= 2;
            poly(rotPts(pts, rot), !!a[0]);
          }
          break;
        }
        case 5: { // polygon: exp, n, cx, cy, d, rot
          const [exp, n, cx, cy, d, rot] = a;
          poly(rotPts(regPolyRing(cx, cy, d, n, 0), rot || 0), !!exp);
          break;
        }
        case 7: { // thermal: cx, cy, outer, inner, gap, rot
          const [cx, cy, od, id, gap, rot] = a;
          const ro = od / 2, ri = id / 2, g = gap / 2;
          if (!(ro > g)) break;
          const ao = Math.asin(Math.min(1, g / ro));
          for (let q = 0; q < 4; q++) {
            const base = q * Math.PI / 2;
            const p = arcRing([], cx, cy, ro, base + ao, Math.PI / 2 - 2 * ao);
            if (ri > g) {
              const ai = Math.asin(g / ri);
              arcRing(p, cx, cy, ri, base + Math.PI / 2 - ai, -(Math.PI / 2 - 2 * ai));
            } else {
              const c = rotPts([g * Math.SQRT2, 0], (base + Math.PI / 4) * 180 / Math.PI);
              p.push(cx + c[0], cy + c[1]);
            }
            poly(rotPts(p, rot || 0), true);
          }
          break;
        }
        case 6: { // moire (deprecated): draw the outer ring only
          const [cx, cy, od] = a;
          poly(circleRing(cx, cy, od / 2), true);
          break;
        }
        default: break;
      }
    }
    return shapes;
  }

  function scaleShapes(shapes, s) {
    if (s === 1) return shapes;
    for (const sh of shapes) {
      if (sh.t === 'c') { sh.x *= s; sh.y *= s; sh.r *= s; }
      else for (const r of sh.rings) for (let i = 0; i < r.length; i++) r[i] *= s;
    }
    return shapes;
  }

  function shapesBB(shapes) {
    const b = K.bbNew();
    for (const sh of shapes) {
      if (sh.t === 'c') { K.bbAddPt(b, sh.x - sh.r, sh.y - sh.r); K.bbAddPt(b, sh.x + sh.r, sh.y + sh.r); }
      else ringBB(sh.rings[0], b);
    }
    return K.bbOk(b) ? b : [0, 0, 0, 0];
  }

  function makeAperture(tpl, params, scale, macros, attrs) {
    let shapes = [], kind = tpl, d = 0;
    const hole = h => { if (h > 0) shapes.push({ t: 'p', rings: [orient(circleRing(0, 0, h * scale / 2), false)] }); };
    switch (tpl) {
      case 'C':
        d = (params[0] || 0) * scale;
        shapes.push({ t: 'c', x: 0, y: 0, r: d / 2 });
        hole(params[1]);
        break;
      case 'R': {
        const w = (params[0] || 0) * scale, h = (params[1] || 0) * scale;
        shapes.push({ t: 'p', rings: [orient(rectRing(-w / 2, -h / 2, w / 2, h / 2), true)] });
        hole(params[2]);
        break;
      }
      case 'O': {
        const w = (params[0] || 0) * scale, h = (params[1] || 0) * scale;
        shapes.push({ t: 'p', rings: [orient(obroundRing(w, h), true)] });
        hole(params[2]);
        break;
      }
      case 'P': {
        const dd = (params[0] || 0) * scale;
        shapes.push({ t: 'p', rings: [orient(regPolyRing(0, 0, dd, params[1], params[2]), true)] });
        hole(params[3]);
        break;
      }
      default: {
        const m = macros[tpl];
        kind = 'M';
        if (m) shapes = scaleShapes(evalMacro(m, params), scale);
      }
    }
    const bb = shapesBB(shapes);
    const fnv = attrs['.AperFunction'];
    return {
      kind, d, shapes, bb,
      minDim: Math.max(0, Math.min(bb[2] - bb[0], bb[3] - bb[1])),
      fn: fnv ? fnv[0] : undefined, fnv,
    };
  }

  const unesc = s => s.replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));

  K.parseGerber = function (text, name) {
    const L = { name: name || '', attrs: {}, objects: [], hasClear: false, bb: null, warnings: [], units: null };
    const warn = msg => { if (L.warnings.length < 20 && !L.warnings.includes(msg)) L.warnings.push(msg); };
    let fmt = { zero: 'L', inc: false, xi: 3, xd: 6, yi: 3, yd: 6 };
    let scale = 1, moSeen = false;
    const aps = Object.create(null), macros = Object.create(null);
    let ap = null, x = 0, y = 0, interp = 1, multi = true, pol = 'D', region = false;
    let contour = null, lastL = null, lastD = 1, sr = null, done = false;
    let ta = {}, to = {};

    const emit = o => { L.objects.push(o); if (pol === 'C') L.hasClear = true; };

    function coord(str, int, dec) {
      if (!moSeen) { scale = int <= 2 ? 25.4 : 1; moSeen = true; }
      let v;
      if (str.indexOf('.') >= 0) v = parseFloat(str);
      else {
        let s = str, sign = 1;
        if (s[0] === '-') { sign = -1; s = s.slice(1); } else if (s[0] === '+') s = s.slice(1);
        if (fmt.zero === 'T') while (s.length < int + dec) s += '0';
        v = sign * parseInt(s, 10) / Math.pow(10, dec);
      }
      return v * scale;
    }

    function flushContour() {
      if (contour && contour.length >= 6) {
        const fnv = ta['.AperFunction'];
        emit({ k: 'P', rings: [orient(contour, true)], pol, reg: true, fn: fnv ? fnv[0] : undefined, to });
      }
      contour = null;
    }

    function flash(fx, fy) {
      lastL = null;
      if (!ap) { warn('Flash with no aperture selected'); return; }
      emit({ k: 'F', ap, x: fx, y: fy, pol, fn: ap.fn, to });
    }

    function draw(nx, ny, i, j) {
      if (region) {
        if (!contour) contour = [x, y];
        if (interp === 1) contour.push(nx, ny);
        else {
          const a = solveArc(x, y, nx, ny, i, j, interp === 2, multi);
          pushArc(contour, a.cx, a.cy, a.r, a.a0, a.sw, nx, ny);
        }
        return;
      }
      if (!ap) { warn('Draw with no aperture selected'); return; }
      const round = ap.kind === 'C' || interp !== 1;
      if (round) {
        if (interp === 1 && nx === x && ny === y) { flash(x, y); return; }
        const w = ap.kind === 'C' ? ap.d : ap.minDim;
        let pts;
        if (lastL && lastL.ap === ap && lastL.to === to && lastL.pol === pol &&
            lastL.pts[lastL.pts.length - 2] === x && lastL.pts[lastL.pts.length - 1] === y) {
          pts = lastL.pts;
        } else {
          pts = [x, y];
          lastL = { k: 'L', pts, w, pol, ap, fn: ap.fn, to };
          emit(lastL);
        }
        if (interp === 1) pts.push(nx, ny);
        else {
          const a = solveArc(x, y, nx, ny, i, j, interp === 2, multi);
          pushArc(pts, a.cx, a.cy, a.r, a.a0, a.sw, nx, ny);
        }
      } else {
        // Linear draw with a non-circular aperture: sweep its bounding box.
        lastL = null;
        const b = ap.bb, pts = [];
        for (const [px, py] of [[x, y], [nx, ny]]) {
          pts.push(px + b[0], py + b[1], px + b[2], py + b[1], px + b[2], py + b[3], px + b[0], py + b[3]);
        }
        emit({ k: 'P', rings: [orient(hull(pts), true)], pol, reg: false, fn: ap.fn, to });
      }
    }

    function attrCmd(body) {
      const t = body.slice(0, 2);
      if (t === 'TD') {
        const key = body.slice(2);
        if (!key) { ta = {}; to = {}; }
        else if (key in to) { to = Object.assign({}, to); delete to[key]; }
        else if (key in ta) { ta = Object.assign({}, ta); delete ta[key]; }
        return;
      }
      const parts = body.slice(2).split(',');
      const key = parts[0];
      const vals = parts.slice(1).map(unesc);
      if (t === 'TF') L.attrs[key] = vals;
      else if (t === 'TA') ta = Object.assign({}, ta, { [key]: vals });
      else if (t === 'TO') { to = Object.assign({}, to, { [key]: vals }); lastL = null; }
    }

    function defineAp(b) {
      const m = b.match(/^ADD(\d+)([^,]+)(?:,(.*))?$/);
      if (!m) { warn('Bad aperture definition: ' + b); return; }
      const params = m[3] ? m[3].split(/X/).map(v => parseFloat(v)) : [];
      if (!moSeen) { scale = fmt.xi <= 2 ? 25.4 : 1; moSeen = true; }
      const tpl = m[2].trim();
      const std = tpl.length === 1 && 'CROP'.includes(tpl);
      if (!std && !macros[tpl]) warn('Unknown aperture template ' + tpl);
      aps[+m[1]] = makeAperture(tpl, params, scale, macros, ta);
    }

    function offsetObj(o, dx, dy) {
      if (o.k === 'F') return Object.assign({}, o, { x: o.x + dx, y: o.y + dy });
      if (o.k === 'L') return Object.assign({}, o, { pts: o.pts.map((v, i) => v + (i & 1 ? dy : dx)) });
      return Object.assign({}, o, { rings: o.rings.map(r => r.map((v, i) => v + (i & 1 ? dy : dx))) });
    }
    function closeSR() {
      if (!sr) return;
      const objs = L.objects.slice(sr.start);
      for (let ix = 0; ix < sr.nx; ix++) {
        for (let iy = 0; iy < sr.ny; iy++) {
          if (!ix && !iy) continue;
          for (const o of objs) L.objects.push(offsetObj(o, ix * sr.dx, iy * sr.dy));
        }
      }
      sr = null;
    }

    function extended(body) {
      const blocks = body.replace(/[\r\n]+/g, '').split('*').filter(s => s.trim().length);
      if (!blocks.length) return;
      if (blocks[0].startsWith('AM')) { macros[blocks[0].slice(2).trim()] = blocks.slice(1); return; }
      for (const b0 of blocks) {
        const code = b0.slice(0, 2);
        switch (code) {
          case 'FS': {
            const m = b0.match(/^FS([LTD])?([AI])?X(\d)(\d)Y(\d)(\d)/);
            if (m) fmt = { zero: m[1] === 'T' ? 'T' : 'L', inc: m[2] === 'I', xi: +m[3], xd: +m[4], yi: +m[5], yd: +m[6] };
            break;
          }
          case 'MO': scale = /IN/.test(b0) ? 25.4 : 1; moSeen = true; L.units = scale === 1 ? 'mm' : 'in'; break;
          case 'AD': defineAp(b0); break;
          case 'LP': pol = b0[2] === 'C' ? 'C' : 'D'; lastL = null; break;
          case 'SR': {
            closeSR();
            const m = b0.match(/^SRX(\d+)Y(\d+)I([-+\d.]+)J([-+\d.]+)/);
            if (m && (+m[1] > 1 || +m[2] > 1)) {
              sr = { nx: +m[1], ny: +m[2], dx: parseFloat(m[3]) * scale, dy: parseFloat(m[4]) * scale, start: L.objects.length };
            }
            break;
          }
          case 'TF': case 'TA': case 'TO': case 'TD': attrCmd(b0); break;
          case 'LR': case 'LM': case 'LS':
            if (!/^(LR0*(\.0*)?|LMN|LS1(\.0*)?)$/.test(b0)) warn('Aperture transformations (' + code + ') are not supported');
            break;
          case 'AB': warn('Block apertures (AB) are not supported'); break;
          case 'IP': if (/NEG/.test(b0)) warn('Negative image polarity is not supported'); break;
          default: break;
        }
      }
    }

    const WORD = /([A-Z])([+-]?[\d.]+)/g;
    function word(w) {
      if (w.startsWith('G04') || /^G4[^\d]/.test(w)) {
        const m = w.match(/#@!\s*(T[FAOD][\s\S]*)$/);
        if (m) attrCmd(m[1].trim());
        return;
      }
      w = w.replace(/\s+/g, '');
      if (!w) return;
      let nx = null, ny = null, ni = 0, nj = 0, d = null, coordSeen = false, m;
      WORD.lastIndex = 0;
      while ((m = WORD.exec(w))) {
        const v = m[2];
        switch (m[1]) {
          case 'G': {
            const g = parseInt(v, 10);
            if (g === 1 || g === 2 || g === 3) interp = g;
            else if (g === 36) { region = true; contour = null; lastL = null; }
            else if (g === 37) { flushContour(); region = false; }
            else if (g === 74) multi = false;
            else if (g === 75) multi = true;
            else if (g === 70) { scale = 25.4; moSeen = true; }
            else if (g === 71) { scale = 1; moSeen = true; }
            break;
          }
          case 'X': nx = coord(v, fmt.xi, fmt.xd); coordSeen = true; break;
          case 'Y': ny = coord(v, fmt.yi, fmt.yd); coordSeen = true; break;
          case 'I': ni = coord(v, fmt.xi, fmt.xd); break;
          case 'J': nj = coord(v, fmt.yi, fmt.yd); break;
          case 'D': d = parseInt(v, 10); break;
          case 'M': if (+v === 2 || +v === 0) done = true; break;
          default: break;
        }
      }
      if (d !== null && d >= 10) {
        ap = aps[d] || null;
        lastL = null;
        if (!ap) warn('Undefined aperture D' + d);
        return;
      }
      if (d === null && coordSeen) d = lastD;
      if (d === null) return;
      lastD = d;
      const tx = nx === null ? x : (fmt.inc ? x + nx : nx);
      const ty = ny === null ? y : (fmt.inc ? y + ny : ny);
      if (d === 1) draw(tx, ty, ni, nj);
      else if (d === 2) { if (region) flushContour(); }
      else if (d === 3) { if (!region) flash(tx, ty); }
      x = tx; y = ty;
    }

    // ---- tokenizer ---------------------------------------------------------
    const n = text.length;
    let i = 0;
    while (i < n && !done) {
      const c = text.charCodeAt(i);
      if (c === 37 /* % */) {
        const j = text.indexOf('%', i + 1);
        if (j < 0) break;
        extended(text.slice(i + 1, j));
        i = j + 1;
      } else if (c <= 32) {
        i++;
      } else {
        const j = text.indexOf('*', i);
        if (j < 0) break;
        word(text.slice(i, j).trim());
        i = j + 1;
      }
    }
    if (region) flushContour();
    closeSR();

    // ---- bounding boxes ----------------------------------------------------
    const lb = K.bbNew();
    for (const o of L.objects) {
      let b;
      if (o.k === 'F') b = [o.x + o.ap.bb[0], o.y + o.ap.bb[1], o.x + o.ap.bb[2], o.y + o.ap.bb[3]];
      else if (o.k === 'L') {
        b = K.bbNew();
        for (let q = 0; q < o.pts.length; q += 2) K.bbAddPt(b, o.pts[q], o.pts[q + 1]);
        b = K.bbExpand(b, o.w / 2);
      } else b = ringBB(o.rings[0]);
      o.bb = b;
      K.bbUnion(lb, b);
    }
    L.bb = K.bbOk(lb) ? lb : null;
    if (!L.units) L.units = scale === 1 ? 'mm' : 'in';
    return L;
  };

  K.gerberFileFunction = function (text) {
    const m = text.match(/%TF\.FileFunction,([^*]*)\*%/) || text.match(/G04 #@! TF\.FileFunction,([^*]*)\*/);
    return m ? m[1] : '';
  };
  K.gerberProjectId = function (text) {
    const m = text.match(/%TF\.ProjectId,([^,*]*)/) || text.match(/G04 #@! TF\.ProjectId,([^,*]*)/);
    return m ? unesc(m[1]) : '';
  };

  // exported for tests
  K._gerberInternals = { evalExpr, evalMacro, solveArc, ringArea, orient, hull };
})(globalThis.KBM = globalThis.KBM || {});
