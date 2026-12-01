// Parser checks for Gerber/Excellon features KiCad itself rarely emits.
// Run: node tests/parser.test.js
const fs = require('fs');
const src = require('path').join(__dirname, '..', 'src', 'js') + '/';
for (const f of ['util.js','gerber.js','excellon.js']) eval(fs.readFileSync(src + f, 'utf8'));
const K = globalThis.KBM; let fails = 0;
const ok = (c, m) => { if (!c) { fails++; console.log('FAIL', m); } else console.log('ok  ', m); };
const near = (a, b, t = 1e-3) => Math.abs(a - b) < t;
// inch units, trailing-zero omission, G74 single-quadrant arc, LPC, SR
let g = K.parseGerber(`G04 test*
%FSTAX24Y24*%
%MOIN*%
%ADD10C,0.010*%
%ADD11R,0.1X0.05*%
%ADD12C,0.1X0.05*%
%AMTHERM*7,0,0,0.1,0.06,0.02,45*%
%AMPOLY*5,1,6,0,0,0.1,0*21,1,0.2,0.1,0.5,0.5,30*%
%ADD13THERM*%
%ADD14POLY*%
D10*
G74*
X01Y0D02*
G03X0Y01I01J0D01*
%LPC*%
D11*
X05Y05D03*
%LPD*%
%SRX3Y2I0.5J0.25*%
D12*
X1Y1D03*
%SR*%
D13*
X2Y2D03*
D14*
X3Y3D03*
M02*`, 't');
ok(g.units === 'in', 'inch units detected');
const arc = g.objects[0];
ok(arc.k === 'L' && near(arc.pts[0], 25.4) && near(arc.pts[arc.pts.length - 1], 25.4) && near(arc.pts[arc.pts.length-2], 0), 'G74 quarter arc (1,0)->(0,1) inch, trailing zeros');
const mid = arc.pts.length / 2 | 0; const mx = arc.pts[mid & ~1], my = arc.pts[(mid & ~1) + 1];
ok(near(Math.hypot(mx, my), 25.4, 0.01), 'arc points lie on r=1in circle centred at origin');
ok(g.hasClear && g.objects[1].pol === 'C', 'clear polarity object');
ok(g.objects.filter(o => o.ap && o.ap.kind === 'C' && near(o.ap.d, 2.54)).length === 6, 'step & repeat 3x2 = 6 flashes');
const sr = g.objects.filter(o => o.k === 'F' && o.ap.kind === 'C').map(o => [o.x, o.y].map(v => +(v / 25.4).toFixed(3)).join(',')).sort();
ok(sr.includes('11,10.25') && sr.includes('10,10'), 'SR offsets ' + sr.join(' '));
ok(g.objects.some(o => o.ap && o.ap.kind === 'C' && o.ap.shapes.length === 2), 'circle aperture with hole');
const th = g.objects.find(o => o.ap && o.ap.kind === 'M' && o.ap.shapes.length === 4);
ok(!!th, 'thermal macro -> 4 sectors');
const pm = g.objects.find(o => o.ap && o.ap.kind === 'M' && o.ap.shapes.length === 2);
ok(!!pm && pm.ap.shapes[0].rings[0].length === 12, 'polygon primitive (6 verts) + centre line');
// expression evaluator
const E = K._gerberInternals.evalExpr;
ok(E('$1+$1', {1: 0.25}) === 0.5 && E('2x(3-1)/4', {}) === 1 && E('-$2x-2', {2: 3}) === 6, 'macro arithmetic');
// region with multi-quadrant arc + orientation normalised CCW
g = K.parseGerber(`%FSLAX46Y46*%%MOMM*%%ADD10C,0.1*%D10*G36*X0Y0D02*G01X10000000Y0D01*X10000000Y10000000D01*G75*G02X0Y0I-5000000J-5000000D01*G37*M02*`, 'r');
ok(g.objects.length === 1 && g.objects[0].k === 'P' && K._gerberInternals.ringArea(g.objects[0].rings[0]) > 0, 'region with arc, normalised CCW');
// excellon: inch, LZ, no decimals, slot via G85 and routed slot
const d = K.parseExcellon(`M48
INCH,LZ
T1C0.0400
T2C0.0315
%
T1
X010000Y020000
T2
X01Y01G85X02Y01
G00X03Y03
M15
G01X04Y03
M16
M30`);
ok(d.holes.length === 1 && near(d.holes[0].x, 25.4) && near(d.holes[0].y, 50.8) && near(d.holes[0].d, 1.016), 'excellon inch LZ hole');
ok(d.slots.length === 2 && near(d.slots[1].x2, 4 * 25.4), 'excellon G85 + routed slots');
console.log(fails ? fails + ' FAILED' : 'all passed');
process.exit(fails ? 1 : 0);
