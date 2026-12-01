/* KiCad BOM Map — canvas board renderer with pan / zoom / pick. */
(function (K) {
  'use strict';

  const TAU = Math.PI * 2;

  const COLORS = {
    bg: '#101317',
    board: '#123d2d',
    zone: '#1b5a40',
    trace: '#23704f',
    via: '#2f8a62',
    pad: '#c9a64e',
    silk: '#ecebe4',
    hole: '#07090b',
    edge: '#e2c15a',
    fab: '#8fb3e6',
    court: '#d68ad6',
    inner: '#5d7fbf',
    ghost: '#6f9ee0',
    hl: '#ff2e74',
    hlFill: 'rgba(255, 46, 116, 0.24)',
    hover: '#ffb020',
    hoverFill: 'rgba(255, 176, 32, 0.20)',
    pin1: '#ffffff',
  };
  K.COLORS = COLORS;

  const CAT_ORDER = ['zone', 'trace', 'via', 'pad', 'g'];

  function addRing(p, r) {
    p.moveTo(r[0], r[1]);
    for (let i = 2; i < r.length; i += 2) p.lineTo(r[i], r[i + 1]);
    p.closePath();
  }
  function addPolyline(p, pts) {
    p.moveTo(pts[0], pts[1]);
    for (let i = 2; i < pts.length; i += 2) p.lineTo(pts[i], pts[i + 1]);
  }
  function apPath(ap) {
    if (ap._path) return ap._path;
    const p = new Path2D();
    for (const s of ap.shapes) {
      if (s.t === 'c') { p.moveTo(s.x + s.r, s.y); p.arc(s.x, s.y, s.r, 0, TAU); }
      else for (const r of s.rings) addRing(p, r);
    }
    return (ap._path = p);
  }
  function addObjFill(p, o) {
    if (o.k === 'F') {
      const ap = o.ap;
      if (ap.kind === 'C' && ap.shapes.length === 1) {
        const r = ap.d / 2;
        p.moveTo(o.x + r, o.y);
        p.arc(o.x, o.y, r, 0, TAU);
      } else p.addPath(apPath(ap), { a: 1, b: 0, c: 0, d: 1, e: o.x, f: o.y });
    } else if (o.k === 'P') {
      for (const r of o.rings) addRing(p, r);
    }
  }

  function catOf(kind, o) {
    if (kind !== 'copper') return 'g';
    if (o.k === 'F') return o.fn === 'ViaPad' ? 'via' : 'pad';
    if (o.k === 'L') return 'trace';
    if (o.to['.P'] || /Pad/.test(o.fn || '')) return 'pad';
    return o.reg ? 'zone' : 'trace';
  }

  // Group a layer into polarity runs, each split into fill/stroke paths per category.
  function prepLayer(L) {
    if (L._r) return L._r;
    const runs = [];
    let run = null;
    for (const o of L.g.objects) {
      if (!run || run.pol !== o.pol) { run = { pol: o.pol, cats: {} }; runs.push(run); }
      const cat = catOf(L.kind, o);
      const c = run.cats[cat] || (run.cats[cat] = { fill: null, strokes: new Map(), texts: null });
      if (o.k === 'T') (c.texts || (c.texts = [])).push(o);
      else if (o.k === 'L') {
        let p = c.strokes.get(o.w);
        if (!p) c.strokes.set(o.w, p = new Path2D());
        addPolyline(p, o.pts);
      } else addObjFill(c.fill || (c.fill = new Path2D()), o);
    }
    return (L._r = { runs, hasClear: L.g.hasClear });
  }

  function drillPaths(B) {
    if (B._holes) return B._holes;
    const fill = new Path2D(), slots = new Map();
    for (const d of B.drills) {
      for (const h of d.holes) { fill.moveTo(h.x + h.d / 2, h.y); fill.arc(h.x, h.y, h.d / 2, 0, TAU); }
      for (const s of d.slots) {
        let p = slots.get(s.d);
        if (!p) slots.set(s.d, p = new Path2D());
        p.moveTo(s.x1, s.y1); p.lineTo(s.x2, s.y2);
      }
    }
    return (B._holes = { fill, slots });
  }

  function compPaths(c) {
    if (c._p) return c._p;
    const pads = { F: new Path2D(), B: new Path2D() };
    const pin1 = { F: new Path2D(), B: new Path2D() };
    for (const pad of c.pads) {
      if (pad.side === 'I') continue;
      addObjFill(pads[pad.side], pad.o);
      if (c.pin1.includes(pad)) addObjFill(pin1[pad.side], pad.o);
    }
    const stroke = new Path2D();
    let fill;
    if (c.outline.length) {
      for (const pl of c.outline) addPolyline(stroke, pl);
      const { loops } = K.chainLoops(c.outline, 0.01);
      if (loops.length) { fill = new Path2D(); for (const l of loops) addRing(fill, l); }
    }
    if (!fill) {
      const b = K.bbExpand(c.padBB || c.bb, c.padBB ? 0.3 : 0);
      fill = new Path2D();
      fill.rect(b[0], b[1], b[2] - b[0], b[3] - b[1]);
      if (!c.outline.length) stroke.addPath(fill);
    }
    return (c._p = { pads, pin1, stroke, fill });
  }

  // Text from a .kicad_pcb (Gerbers already contain text as strokes). Drawn with a
  // 100px font scaled down, so glyphs stay crisp at any zoom.
  const TEXT_FONT = '"Liberation Sans Narrow", "Arial Narrow", "Roboto Condensed", "DejaVu Sans Condensed", "Segoe UI", Arial, sans-serif';
  const CAP = 72;                                   // cap height of a 100px font, roughly
  function drawText(ctx, t, s) {
    if (t.h * s < 1.5) return;                      // too small to read: skip
    const k = t.h / CAP;
    ctx.save();
    ctx.translate(t.x, t.y);
    if (t.angle) ctx.rotate(t.angle * Math.PI / 180);
    ctx.scale((t.mirror ? -1 : 1) * k * (t.w / t.h || 1) * 0.9, -k);
    ctx.font = (t.bold || t.thick / t.h > 0.17 ? '700 ' : '500 ') + '100px ' + TEXT_FONT;
    ctx.textAlign = t.hj;
    ctx.textBaseline = 'alphabetic';
    const lh = CAP * 1.62, n = t.lines.length;
    const y0 = t.vj === 'top' ? CAP : t.vj === 'bottom' ? -(n - 1) * lh : CAP / 2 - (n - 1) * lh / 2;
    for (let i = 0; i < n; i++) ctx.fillText(t.lines[i], 0, y0 + i * lh);
    ctx.restore();
  }

  function pointInRing(r, x, y) {
    let inside = false;
    for (let i = 0, j = r.length - 2; i < r.length; j = i, i += 2) {
      const xi = r[i], yi = r[i + 1], xj = r[j], yj = r[j + 1];
      if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  }
  function padHit(o, x, y, tol) {
    if (!K.bbHas(o.bb, x, y, tol)) return false;
    if (o.k === 'P') return pointInRing(o.rings[0], x, y) || tol > 0;
    if (o.k === 'F') {
      const lx = x - o.x, ly = y - o.y;
      for (const s of o.ap.shapes) {
        if (s.t === 'c') { if (Math.hypot(lx - s.x, ly - s.y) <= s.r + tol) return true; }
        else if (pointInRing(s.rings[0], lx, ly)) return true;
      }
      return tol > 0 && K.bbHas(o.bb, x, y, 0);
    }
    return false;
  }

  class Viewer {
    constructor(canvas) {
      this.canvas = canvas;
      this.ctx = canvas.getContext('2d');
      this.off = document.createElement('canvas');
      this.octx = this.off.getContext('2d');
      this.board = null;
      this.side = 'F';
      this.vis = { trace: true, zone: true, via: true, pad: true, silk: true, holes: true, edge: true, fab: false, court: false, inner: false, ghost: false };
      this.sel = new Set();
      this.primary = null;
      this.hover = new Set();
      this.view = { s: 1, cx: 0, cy: 0 };
      this.insets = { l: 0, r: 0, t: 0, b: 0 };   // screen area covered by overlays
      this.W = 1; this.H = 1; this.dpr = 1;
      this.colors = Object.assign({}, COLORS);
      this.onPick = null; this.onHover = null; this.onView = null; this.onPointer = null;
      this._raf = 0; this._anim = null; this._atFit = true;
      this._ptrs = new Map(); this._drag = null; this._pinch = null; this._hoverRef = null;
      this._bind();
      const ro = new ResizeObserver(() => this.resize());
      ro.observe(canvas.parentElement);
      this.resize();
    }

    // ---- public API -------------------------------------------------------
    setBoard(B) {
      this.board = B;
      this.sel = new Set(); this.hover = new Set(); this.primary = null;
      this.resize();
      this.fit(false);
    }
    setSide(side) {
      if (side === this.side) return;
      // Mirror about the middle of the visible area so the board stays put.
      const [ax, ay] = this._availCenter();
      const [bx] = this.toBoard(ax, ay);
      this.side = side;
      const m = side === 'B' ? -1 : 1;
      this.view = { s: this.view.s, cx: bx - (ax - this.W / 2) / (m * this.view.s), cy: this.view.cy };
      this.invalidate(); this._emitView();
    }
    setInsets(ins) { Object.assign(this.insets, ins); }
    setVisible(k, on) { this.vis[k] = !!on; this.invalidate(); }
    setSelection(refs, primary) { this.sel = new Set(refs || []); this.primary = primary || null; this.invalidate(); }
    setHover(refs) { this.hover = new Set(refs || []); this.invalidate(); }
    setColors(c) { Object.assign(this.colors, c); this.invalidate(); }

    compsBB(refs) {
      const b = K.bbNew();
      for (const r of refs) { const c = this.board && this.board.comps.get(r); if (c && c.bb) K.bbUnion(b, c.bb); }
      return K.bbOk(b) ? b : null;
    }
    // Which side a set of refs is best viewed from (null if the current one is fine).
    preferredSide(refs) {
      if (!this.board) return null;
      let here = 0, there = 0;
      const other = this.side === 'F' ? 'B' : 'F';
      for (const r of refs) {
        const c = this.board.comps.get(r);
        if (!c) continue;
        if (c.side === this.side || c.th) here++; else if (c.side === other) there++;
      }
      return there > 0 && here === 0 ? other : null;
    }

    fit(animate) {
      if (!this.board) return;
      this.zoomToBB(this.board.bb, { pad: 0.06, animate, maxScale: Infinity });
      this._atFit = true;
    }
    zoomBy(f, px, py) {
      if (px == null) { px = this.W / 2; py = this.H / 2; }
      const [bx, by] = this.toBoard(px, py);
      const s = this._clampS(this.view.s * f);
      const m = this.side === 'B' ? -1 : 1;
      this._atFit = false;
      this.view = { s, cx: bx - (px - this.W / 2) / (m * s), cy: by + (py - this.H / 2) / s };
      this.invalidate(); this._emitView();
    }
    zoomToBB(bb, opt) {
      opt = opt || {};
      if (!bb) return;
      const pad = opt.pad != null ? opt.pad : 0.2;
      const bw = Math.max(bb[2] - bb[0], opt.minSize || 0.01), bh = Math.max(bb[3] - bb[1], opt.minSize || 0.01);
      const [aw, ah] = this._availSize();
      let s = Math.min(aw / (bw * (1 + 2 * pad)), ah / (bh * (1 + 2 * pad)));
      if (opt.maxScale) s = Math.min(s, opt.maxScale);
      s = this._clampS(s);
      this._atFit = false;
      this._go(this._centerOn((bb[0] + bb[2]) / 2, (bb[1] + bb[3]) / 2, s), opt.animate !== false);
    }
    // Zoom so the selection reads well: a part fills ~1/4 of the view, groups fit.
    focusRefs(refs) {
      const bb = this.compsBB(refs);
      if (!bb) return;
      const big = Math.max(bb[2] - bb[0], bb[3] - bb[1]);
      const fitS = this._fitScale();
      this.zoomToBB(bb, { pad: refs.length > 1 ? 0.15 : 1.4, minSize: 3, maxScale: Math.max(fitS * 2, Math.min(fitS * 12, 60)) });
      return big;
    }
    // Pan (and zoom out if needed) only when the selection is not already on screen.
    ensureVisible(refs) {
      const bb = this.compsBB(refs);
      if (!bb) return;
      const [x0, y0] = this.toScreen(bb[0], bb[1]), [x1, y1] = this.toScreen(bb[2], bb[3]);
      const l = Math.min(x0, x1), r = Math.max(x0, x1), t = Math.min(y0, y1), b = Math.max(y0, y1);
      const m = 24, I = this.insets;
      if (l >= I.l + m && r <= this.W - I.r - m && t >= I.t + m && b <= this.H - I.b - m) return;
      const [aw, ah] = this._availSize();
      const fits = (r - l) <= aw - 2 * m && (b - t) <= ah - 2 * m;
      if (fits) { this._atFit = false; this._go(this._centerOn((bb[0] + bb[2]) / 2, (bb[1] + bb[3]) / 2, this.view.s), true); }
      else this.zoomToBB(bb, { pad: 0.1 });
    }

    toScreen(x, y) {
      const m = this.side === 'B' ? -1 : 1, v = this.view;
      return [this.W / 2 + m * v.s * (x - v.cx), this.H / 2 - v.s * (y - v.cy)];
    }
    toBoard(px, py) {
      const m = this.side === 'B' ? -1 : 1, v = this.view;
      return [v.cx + (px - this.W / 2) / (m * v.s), v.cy - (py - this.H / 2) / v.s];
    }
    zoomPercent() { return Math.round(this.view.s / this._fitScale() * 100); }

    pick(px, py) {
      const B = this.board;
      if (!B) return null;
      const [x, y] = this.toBoard(px, py);
      const tol = 2 / this.view.s, side = this.side;
      let best = null, bestScore = Infinity;
      for (const c of B.compList) {
        const onSide = c.side === side || c.padsBySide[side].length > 0;
        if (!onSide || !K.bbHas(c.bb, x, y, tol)) continue;
        let score = Infinity;
        for (const p of c.padsBySide[side]) {
          if (padHit(p.o, x, y, tol)) { score = K.bbArea(p.o.bb) * 1e-3; break; }
        }
        if (score === Infinity && c.side === side && c.hitBB && K.bbHas(c.hitBB, x, y, tol)) score = K.bbArea(c.hitBB);
        if (score < bestScore) { bestScore = score; best = c; }
      }
      return best ? best.ref : null;
    }

    invalidate() {
      if (this._raf) return;
      this._raf = requestAnimationFrame(() => { this._raf = 0; this.render(); });
    }

    // ---- internals ---------------------------------------------------------
    _availSize() {
      const I = this.insets;
      return [Math.max(80, this.W - I.l - I.r), Math.max(80, this.H - I.t - I.b)];
    }
    _availCenter() {
      const [aw, ah] = this._availSize();
      return [Math.min(this.W, this.insets.l) + aw / 2, Math.min(this.H, this.insets.t) + ah / 2];
    }
    // View that puts board point (x, y) at the centre of the uncovered area.
    _centerOn(x, y, s) {
      const [ax, ay] = this._availCenter();
      const m = this.side === 'B' ? -1 : 1;
      return { s, cx: x - (ax - this.W / 2) / (m * s), cy: y + (ay - this.H / 2) / s };
    }
    _fitScale() {
      const b = this.board ? this.board.bb : [0, 0, 100, 100];
      const [aw, ah] = this._availSize();
      return Math.min(aw / ((b[2] - b[0]) * 1.12 || 1), ah / ((b[3] - b[1]) * 1.12 || 1));
    }
    _clampS(s) {
      const f = this._fitScale();
      return Math.max(f * 0.25, Math.min(s, Math.max(f * 400, 800)));
    }
    _emitView() { if (this.onView) this.onView(); }
    _go(target, animate) {
      if (this._anim) cancelAnimationFrame(this._anim.raf);
      if (!animate || matchMedia('(prefers-reduced-motion: reduce)').matches) {
        this._anim = null; this.view = target; this.invalidate(); this._emitView();
        return;
      }
      const from = Object.assign({}, this.view), t0 = performance.now(), dur = 280;
      const step = now => {
        const t = Math.min(1, (now - t0) / dur), e = 1 - Math.pow(1 - t, 3);
        const s = Math.exp(Math.log(from.s) + (Math.log(target.s) - Math.log(from.s)) * e);
        this.view = { s, cx: from.cx + (target.cx - from.cx) * e, cy: from.cy + (target.cy - from.cy) * e };
        this.render();
        this._emitView();
        if (t < 1) this._anim.raf = requestAnimationFrame(step); else this._anim = null;
      };
      this._anim = { raf: requestAnimationFrame(step) };
    }

    resize() {
      const host = this.canvas.parentElement;
      const W = Math.max(1, host.clientWidth), H = Math.max(1, host.clientHeight);
      const dpr = Math.min(window.devicePixelRatio || 1, 3);
      if (W === this.W && H === this.H && dpr === this.dpr) return;
      const ratioS = this.W > 1 && this.H > 1 ? this._fitScale() : 0;
      this.W = W; this.H = H; this.dpr = dpr;
      this.canvas.width = Math.round(W * dpr); this.canvas.height = Math.round(H * dpr);
      this.canvas.style.width = W + 'px'; this.canvas.style.height = H + 'px';
      this.off.width = this.canvas.width; this.off.height = this.canvas.height;
      if (this.board) {
        if (this._atFit || !ratioS) this.fit(false);
        else this.view.s = this.view.s * this._fitScale() / ratioS;  // keep relative zoom
      }
      this.render();
    }

    _T(ctx) {
      const m = this.side === 'B' ? -1 : 1, v = this.view, d = this.dpr;
      ctx.setTransform(d * m * v.s, 0, 0, -d * v.s, d * (this.W / 2 - m * v.s * v.cx), d * (this.H / 2 + v.s * v.cy));
    }

    _drawLayer(ctx, L, colorOf, vis) {
      const r = prepLayer(L);
      const s = this.view.s;
      for (const run of r.runs) {
        const clear = run.pol === 'C';
        ctx.globalCompositeOperation = clear ? 'destination-out' : 'source-over';
        for (const cat of CAT_ORDER) {
          const c = run.cats[cat];
          if (!c || (vis && vis[cat] === false)) continue;
          const col = clear ? '#000' : colorOf(cat);
          ctx.fillStyle = col; ctx.strokeStyle = col;
          if (c.fill) ctx.fill(c.fill);
          for (const [w, p] of c.strokes) {
            ctx.lineWidth = Math.max(w, 0.8 / s);
            ctx.stroke(p);
          }
          if (c.texts) for (const t of c.texts) drawText(ctx, t, s);
        }
      }
      ctx.globalCompositeOperation = 'source-over';
    }
    // Draw a layer through the offscreen canvas (needed for alpha or clear polarity).
    _drawLayerAlpha(L, colorOf, vis, alpha) {
      const r = prepLayer(L);
      if (alpha >= 1 && !r.hasClear) { this._drawLayer(this.ctx, L, colorOf, vis); return; }
      const o = this.octx;
      o.setTransform(1, 0, 0, 1, 0, 0);
      o.clearRect(0, 0, this.off.width, this.off.height);
      this._T(o);
      o.lineCap = 'round'; o.lineJoin = 'round';
      this._drawLayer(o, L, colorOf, vis);
      const ctx = this.ctx;
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalAlpha = alpha;
      ctx.drawImage(this.off, 0, 0);
      ctx.restore();
    }

    render() {
      const ctx = this.ctx, B = this.board, C = this.colors, v = this.vis;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = 'source-over';
      ctx.fillStyle = C.bg;
      ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
      if (!B) return;
      const s = this.view.s, side = this.side, other = side === 'F' ? 'B' : 'F';
      this._T(ctx);
      ctx.lineCap = 'round'; ctx.lineJoin = 'round';

      // substrate
      ctx.fillStyle = C.board;
      if (B.edgeLoops.length) {
        if (!B._edgePath) { B._edgePath = new Path2D(); for (const l of B.edgeLoops) addRing(B._edgePath, l); }
        ctx.fill(B._edgePath, 'evenodd');
      } else ctx.fillRect(B.bb[0], B.bb[1], B.bb[2] - B.bb[0], B.bb[3] - B.bb[1]);

      if (v.inner) for (const L of B.inner) this._drawLayerAlpha(L, () => C.inner, v, 0.45);
      if (v.ghost && B.copper[other]) this._drawLayerAlpha(B.copper[other], () => C.ghost, v, 0.35);
      const cu = B.copper[side];
      if (cu) this._drawLayerAlpha(cu, cat => C[cat] || C.trace, v, 1);

      const holes = drillPaths(B);
      const drawHoles = () => {
        ctx.fillStyle = C.hole; ctx.strokeStyle = C.hole;
        ctx.fill(holes.fill);
        for (const [w, p] of holes.slots) { ctx.lineWidth = w; ctx.stroke(p); }
      };
      if (v.holes) drawHoles();
      if (v.silk && B.silk[side]) this._drawLayerAlpha(B.silk[side], () => C.silk, null, 1);
      if (v.fab && B.fab[side]) this._drawLayerAlpha(B.fab[side], () => C.fab, null, 0.9);
      if (v.court && B.court[side]) this._drawLayerAlpha(B.court[side], () => C.court, null, 0.9);
      if (v.edge && B.edge) this._drawLayer(ctx, B.edge, () => C.edge, null);

      // highlights
      const drawSet = (refs, col, fillCol, lw) => {
        for (const ref of refs) {
          const c = B.comps.get(ref);
          if (!c || !c.bb) continue;
          const P = compPaths(c);
          const here = c.side === side || c.th;
          ctx.fillStyle = fillCol;
          ctx.fill(P.fill, 'evenodd');
          if (c.padsBySide[side].length) {
            // Pin 1 gets a white halo: stroke wide, then the pad fill covers the
            // inner half (and any internal edges of macro-built pad shapes).
            if (c.pin1.length && c.pads.length > 1) {
              ctx.strokeStyle = C.pin1; ctx.lineWidth = 3.5 / s;
              ctx.stroke(P.pin1[side]);
            }
            ctx.fillStyle = col;
            ctx.fill(P.pads[side]);
          }
          ctx.strokeStyle = col;
          ctx.lineWidth = lw / s;
          ctx.setLineDash(here ? [] : [5 / s, 4 / s]);
          ctx.stroke(P.stroke);
          ctx.setLineDash([]);
        }
      };
      if (this.hover.size) drawSet([...this.hover].filter(r => !this.sel.has(r)), C.hover, C.hoverFill, 1.5);
      if (this.sel.size) drawSet(this.sel, C.hl, C.hlFill, 2);
      if ((this.sel.size || this.hover.size) && v.holes) drawHoles();

      // labels (screen space)
      ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      const placed = [];
      const labelRefs = [...this.sel];
      if (this.primary) labelRefs.sort((a, b) => (b === this.primary) - (a === this.primary));
      if (labelRefs.length && labelRefs.length <= 120) this._labels(ctx, labelRefs, C.hl, placed);
      const hov = [...this.hover].filter(r => !this.sel.has(r));
      if (hov.length && hov.length <= 120) this._labels(ctx, hov, C.hover, placed);
    }

    _labels(ctx, refs, col, placed) {
      ctx.font = '600 11px ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif';
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'center';
      const hit = (a) => placed.some(b => a[0] < b[2] && a[2] > b[0] && a[1] < b[3] && a[3] > b[1]);
      for (const ref of refs) {
        const c = this.board.comps.get(ref);
        if (!c || !c.bb) continue;
        const [x0, y0] = this.toScreen(c.bb[0], c.bb[1]), [x1, y1] = this.toScreen(c.bb[2], c.bb[3]);
        const cx = (x0 + x1) / 2, top = Math.min(y0, y1), bot = Math.max(y0, y1);
        const w = ctx.measureText(ref).width + 10, h = 17;
        // above the part, else below it, else skip (avoid stacking labels)
        let y = Math.max(h / 2 + 2, top - h / 2 - 4);
        let r = [cx - w / 2, y - h / 2, cx + w / 2, y + h / 2];
        if (hit(r)) { y = bot + h / 2 + 4; r = [cx - w / 2, y - h / 2, cx + w / 2, y + h / 2]; }
        if (hit(r)) continue;
        if (cx < -w || cx > this.W + w || y > this.H + h || y < -h) continue;
        placed.push(r);
        ctx.fillStyle = col;
        ctx.beginPath();
        if (ctx.roundRect) ctx.roundRect(cx - w / 2, y - h / 2, w, h, 4); else ctx.rect(cx - w / 2, y - h / 2, w, h);
        ctx.fill();
        ctx.fillStyle = '#fff';
        ctx.fillText(ref, cx, y + 0.5);
      }
    }

    _bind() {
      const cv = this.canvas;
      const pos = e => { const r = cv.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
      cv.addEventListener('wheel', e => {
        if (!this.board) return;
        e.preventDefault();
        let dy = e.deltaY;
        if (e.deltaMode === 1) dy *= 16; else if (e.deltaMode === 2) dy *= this.H;
        const k = e.ctrlKey ? 0.01 : 0.0018;
        const [px, py] = pos(e);
        this.zoomBy(Math.exp(-dy * k), px, py);
      }, { passive: false });

      cv.addEventListener('pointerdown', e => {
        if (!this.board || (e.pointerType === 'mouse' && e.button !== 0 && e.button !== 1)) return;
        cv.setPointerCapture(e.pointerId);
        const p = pos(e);
        this._ptrs.set(e.pointerId, p);
        if (this._anim) { cancelAnimationFrame(this._anim.raf); this._anim = null; }
        if (this._ptrs.size === 1) {
          this._drag = { x: p[0], y: p[1], cx: this.view.cx, cy: this.view.cy, moved: false };
        } else if (this._ptrs.size === 2) {
          const [a, b] = [...this._ptrs.values()];
          this._pinch = { d: Math.hypot(a[0] - b[0], a[1] - b[1]) || 1, s: this.view.s };
          this._drag = null;
        }
      });
      cv.addEventListener('pointermove', e => {
        const p = pos(e);
        if (this._ptrs.has(e.pointerId)) this._ptrs.set(e.pointerId, p);
        if (this._pinch && this._ptrs.size === 2) {
          const [a, b] = [...this._ptrs.values()];
          const d = Math.hypot(a[0] - b[0], a[1] - b[1]) || 1;
          const mx = (a[0] + b[0]) / 2, my = (a[1] + b[1]) / 2;
          this.zoomBy(this._pinch.s * d / this._pinch.d / this.view.s, mx, my);
          return;
        }
        if (this._drag) {
          const dx = p[0] - this._drag.x, dy = p[1] - this._drag.y;
          if (!this._drag.moved && Math.hypot(dx, dy) > 4) { this._drag.moved = true; cv.classList.add('grabbing'); this._setHoverRef(null, e); }
          if (this._drag.moved) {
            const m = this.side === 'B' ? -1 : 1;
            this._atFit = false;
            this.view = { s: this.view.s, cx: this._drag.cx - dx / (m * this.view.s), cy: this._drag.cy + dy / this.view.s };
            this.invalidate(); this._emitView();
          }
          return;
        }
        if (this.onPointer) { const [bx, by] = this.toBoard(p[0], p[1]); this.onPointer(bx, by); }
        if (!this._hoverPending) {
          this._hoverPending = true;
          requestAnimationFrame(() => { this._hoverPending = false; this._setHoverRef(this.pick(p[0], p[1]), e); });
        }
      });
      const end = e => {
        if (!this._ptrs.has(e.pointerId)) return;
        this._ptrs.delete(e.pointerId);
        if (this._drag && !this._drag.moved && e.type === 'pointerup') {
          const p = pos(e);
          const ref = this.pick(p[0], p[1]);
          if (this.onPick) this.onPick(ref, e);
        }
        if (this._ptrs.size < 2) this._pinch = null;
        if (this._ptrs.size === 0) { this._drag = null; cv.classList.remove('grabbing'); }
        else if (this._ptrs.size === 1) {
          const q = [...this._ptrs.values()][0];
          this._drag = { x: q[0], y: q[1], cx: this.view.cx, cy: this.view.cy, moved: true };
        }
      };
      cv.addEventListener('pointerup', end);
      cv.addEventListener('pointercancel', end);
      cv.addEventListener('pointerleave', e => { if (!this._ptrs.size) this._setHoverRef(null, e); if (this.onPointer) this.onPointer(null); });
      cv.addEventListener('dblclick', e => {
        if (!this.board) return;
        const p = pos(e);
        const ref = this.pick(p[0], p[1]);
        if (ref) this.focusRefs([ref]); else this.zoomBy(2, p[0], p[1]);
      });
    }
    _setHoverRef(ref, e) {
      if (ref === this._hoverRef) { if (ref && this.onHover) this.onHover(ref, e); return; }
      this._hoverRef = ref;
      this.canvas.classList.toggle('over-part', !!ref);
      if (this.onHover) this.onHover(ref, e);
    }
  }

  K.Viewer = Viewer;
})(globalThis.KBM = globalThis.KBM || {});
