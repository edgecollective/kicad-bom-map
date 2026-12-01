/* KiCad BOM Map — Excellon drill file parser.
 * Returns { holes:[{x,y,d,plated}], slots:[{x1,y1,x2,y2,d,plated}], bb } in mm.
 */
(function (K) {
  'use strict';

  K.parseExcellon = function (text, name) {
    const R = { name: name || '', holes: [], slots: [], bb: null, warnings: [] };
    let scale = 25.4;                  // inch until told otherwise
    let zeros = null;                  // 'LZ' = leading zeros kept, 'TZ' = trailing kept
    let fInt = 2, fDec = 4, fmtExplicit = false;
    let filePlated = null;             // from TF.FileFunction
    let nextPlated = null;             // from the TA comment preceding a tool
    const tools = Object.create(null);
    let tool = null, x = 0, y = 0;
    let rout = false, down = false, incremental = false;

    const plated = () => (tool && tool.plated != null) ? tool.plated : (filePlated != null ? filePlated : true);
    function num(s, isInt) {
      if (s == null || s === '') return null;
      if (s.indexOf('.') >= 0) return parseFloat(s) * scale;
      let str = s, sign = 1;
      if (str[0] === '-') { sign = -1; str = str.slice(1); } else if (str[0] === '+') str = str.slice(1);
      let v;
      if (zeros === 'LZ') { while (str.length < fInt + fDec) str += '0'; v = parseInt(str, 10) / Math.pow(10, fDec); }
      else v = parseInt(str, 10) / Math.pow(10, fDec);
      return sign * v * scale;
    }
    function xy(line) {
      const mx = line.match(/X([-+]?[\d.]+)/), my = line.match(/Y([-+]?[\d.]+)/);
      let nx = mx ? num(mx[1]) : null, ny = my ? num(my[1]) : null;
      if (incremental) { nx = nx == null ? x : x + nx; ny = ny == null ? y : y + ny; }
      else { if (nx == null) nx = x; if (ny == null) ny = y; }
      return [nx, ny, !!(mx || my)];
    }
    function setUnits(metric) {
      scale = metric ? 1 : 25.4;
      if (!fmtExplicit) { fInt = metric ? 3 : 2; fDec = metric ? 3 : 4; }
    }

    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line) continue;
      if (line[0] === ';') {
        let m;
        if ((m = line.match(/FORMAT=\{(\d+):(\d+)/))) { fInt = +m[1]; fDec = +m[2]; fmtExplicit = true; }
        if ((m = line.match(/TF\.FileFunction,(\w+)/))) filePlated = m[1] === 'NonPlated' ? false : m[1] === 'Plated' ? true : null;
        if ((m = line.match(/TA\.AperFunction,(\w+)/))) nextPlated = m[1] !== 'NonPlated';
        continue;
      }
      let m;
      if ((m = line.match(/^(METRIC|INCH)\b(?:,(LZ|TZ))?(?:,(0*)\.(0*))?/))) {
        setUnits(m[1] === 'METRIC');
        if (m[2]) zeros = m[2];
        if (m[3] != null && m[4] != null && (m[3].length || m[4].length)) { fInt = m[3].length; fDec = m[4].length; fmtExplicit = true; }
        continue;
      }
      if (line === 'M71') { setUnits(true); continue; }
      if (line === 'M72') { setUnits(false); continue; }
      if (line === 'G90') { incremental = false; continue; }
      if (line === 'G91') { incremental = true; continue; }
      if (line === 'M48' || line === '%' || line === 'M95' || /^FMAT/.test(line) || /^(ICI|VER|DETECT|ATC)/.test(line)) continue;
      if ((m = line.match(/^T(\d+)(.*)$/)) && !/[XY]/.test(m[2])) {
        const id = +m[1];
        const c = m[2].match(/C([\d.]+)/);
        if (c) {
          tools[id] = { d: parseFloat(c[1]) * scale, plated: nextPlated };
          nextPlated = null;
        } else tool = tools[id] || (id === 0 ? null : (tools[id] = { d: 0.5, plated: null }));
        continue;
      }
      if (line === 'M30' || line === 'M00') break;
      if (line === 'G05' || line === 'G81') { rout = false; down = false; continue; }
      if (line === 'M15') { down = true; continue; }
      if (line === 'M16' || line === 'M17') { down = false; continue; }

      if ((m = line.match(/^(.*)G85(.*)$/))) {   // slot: X..Y..G85X..Y..
        const [x1, y1] = xy(m[1]);
        x = x1; y = y1;
        const [x2, y2] = xy(m[2]);
        if (tool) R.slots.push({ x1, y1, x2, y2, d: tool.d, plated: plated() });
        x = x2; y = y2;
        continue;
      }
      if (/^G00/.test(line)) { rout = true; down = false; const p = xy(line.slice(3)); x = p[0]; y = p[1]; continue; }
      if (/^G0[123]/.test(line) && rout) {
        const p = xy(line.slice(3));
        if (down && tool) R.slots.push({ x1: x, y1: y, x2: p[0], y2: p[1], d: tool.d, plated: plated() });
        x = p[0]; y = p[1];
        continue;
      }
      if (/^[XY]/.test(line)) {
        const p = xy(line);
        if (rout && down) {
          if (tool) R.slots.push({ x1: x, y1: y, x2: p[0], y2: p[1], d: tool.d, plated: plated() });
        } else if (tool) R.holes.push({ x: p[0], y: p[1], d: tool.d, plated: plated() });
        x = p[0]; y = p[1];
        continue;
      }
    }
    const b = K.bbNew();
    for (const h of R.holes) { K.bbAddPt(b, h.x - h.d / 2, h.y - h.d / 2); K.bbAddPt(b, h.x + h.d / 2, h.y + h.d / 2); }
    for (const s of R.slots) {
      K.bbAddPt(b, Math.min(s.x1, s.x2) - s.d / 2, Math.min(s.y1, s.y2) - s.d / 2);
      K.bbAddPt(b, Math.max(s.x1, s.x2) + s.d / 2, Math.max(s.y1, s.y2) + s.d / 2);
    }
    R.bb = K.bbOk(b) ? b : null;
    return R;
  };
})(globalThis.KBM = globalThis.KBM || {});
