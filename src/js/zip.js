/* KiCad BOM Map — tiny ZIP reader and gzip/base64 helpers built on the
 * browser's native (De)CompressionStream. No dependencies. */
(function (K) {
  'use strict';

  async function inflateRaw(data) {
    const ds = new DecompressionStream('deflate-raw');
    const stream = new Blob([data]).stream().pipeThrough(ds);
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  K.isZip = b => b.length > 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 3 && b[3] === 4;

  // Returns [{ name, bytes }] for every stored or deflated file entry.
  K.unzip = async function (u8) {
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    let eocd = -1;
    for (let i = u8.length - 22; i >= Math.max(0, u8.length - 65557); i--) {
      if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('not a zip archive');
    let count = dv.getUint16(eocd + 10, true);
    let cd = dv.getUint32(eocd + 16, true);
    if (cd === 0xffffffff || count === 0xffff) {           // ZIP64
      const loc = eocd - 20;
      if (loc >= 0 && dv.getUint32(loc, true) === 0x07064b50) {
        const z = Number(dv.getBigUint64(loc + 8, true));
        count = Number(dv.getBigUint64(z + 32, true));
        cd = Number(dv.getBigUint64(z + 48, true));
      }
    }
    const utf8 = new TextDecoder('utf-8');
    const out = [];
    let p = cd;
    for (let n = 0; n < count && p + 46 <= u8.length; n++) {
      if (dv.getUint32(p, true) !== 0x02014b50) break;
      const flags = dv.getUint16(p + 8, true);
      const method = dv.getUint16(p + 10, true);
      let csize = dv.getUint32(p + 20, true);
      const nlen = dv.getUint16(p + 28, true), xlen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true);
      let lho = dv.getUint32(p + 42, true);
      const name = utf8.decode(u8.subarray(p + 46, p + 46 + nlen));
      if (csize === 0xffffffff || lho === 0xffffffff) {
        let e = p + 46 + nlen;
        const end = e + xlen;
        while (e + 4 <= end) {
          const id = dv.getUint16(e, true), sz = dv.getUint16(e + 2, true);
          if (id === 1) {
            let q = e + 4;
            if (dv.getUint32(p + 24, true) === 0xffffffff) q += 8;
            if (csize === 0xffffffff) { csize = Number(dv.getBigUint64(q, true)); q += 8; }
            if (lho === 0xffffffff) lho = Number(dv.getBigUint64(q, true));
          }
          e += 4 + sz;
        }
      }
      p += 46 + nlen + xlen + clen;
      if (name.endsWith('/') || (flags & 1)) continue;          // directory or encrypted
      if (/(^|\/)(__MACOSX\/|\._)/.test(name)) continue;
      const start = lho + 30 + dv.getUint16(lho + 26, true) + dv.getUint16(lho + 28, true);
      const data = u8.subarray(start, start + csize);
      if (method === 0) out.push({ name, bytes: data });
      else if (method === 8) out.push({ name, bytes: await inflateRaw(data) });
    }
    return out;
  };

  function toB64(u8) {
    let s = '';
    for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
    return btoa(s);
  }
  function fromB64(b64) {
    const s = atob(b64.replace(/\s+/g, ''));
    const u8 = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) u8[i] = s.charCodeAt(i);
    return u8;
  }
  K.gzipB64 = async function (str) {
    const stream = new Blob([str]).stream().pipeThrough(new CompressionStream('gzip'));
    return toB64(new Uint8Array(await new Response(stream).arrayBuffer()));
  };
  K.gunzipB64 = async function (b64) {
    const stream = new Blob([fromB64(b64)]).stream().pipeThrough(new DecompressionStream('gzip'));
    return new Response(stream).text();
  };
})(globalThis.KBM = globalThis.KBM || {});
