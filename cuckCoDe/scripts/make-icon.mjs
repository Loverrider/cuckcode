// Generates build/icon.png (512x512): Apple-style rounded square in system blue with a white </> glyph.
// Pure Node (zlib + hand-written PNG encoder), anti-aliased via signed distance fields.
import zlib from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';

const S = 512;
const px = Buffer.alloc(S * S * 4);

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const mix = (a, b, t) => a + (b - a) * t;

// signed distance to a rounded rectangle centred at (cx, cy)
function sdRoundRect(x, y, cx, cy, hw, hh, r) {
  const qx = Math.abs(x - cx) - hw + r;
  const qy = Math.abs(y - cy) - hh + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}
// distance to segment (capsule stroke)
function sdSegment(x, y, ax, ay, bx, by, w) {
  const pax = x - ax, pay = y - ay, bax = bx - ax, bay = by - ay;
  const h = clamp((pax * bax + pay * bay) / (bax * bax + bay * bay), 0, 1);
  return Math.hypot(pax - bax * h, pay - bay * h) - w;
}

const top = [10, 132, 255]; // #0A84FF
const bottom = [0, 96, 223]; // #0060DF
const stroke = 30;
const segs = [
  // <
  [196, 170, 116, 256], [116, 256, 196, 342],
  // >
  [316, 170, 396, 256], [396, 256, 316, 342],
  // /
  [286, 150, 226, 362],
];

for (let y = 0; y < S; y++) {
  for (let x = 0; x < S; x++) {
    const cx = x + 0.5, cy = y + 0.5;
    const dBg = sdRoundRect(cx, cy, S / 2, S / 2, 232, 232, 104);
    const aBg = clamp(0.5 - dBg, 0, 1);
    const t = y / S;
    let r = mix(top[0], bottom[0], t), g = mix(top[1], bottom[1], t), b = mix(top[2], bottom[2], t);
    let dGlyph = Infinity;
    for (const [ax, ay, bx, by] of segs) dGlyph = Math.min(dGlyph, sdSegment(cx, cy, ax, ay, bx, by, stroke / 2));
    const aGlyph = clamp(0.5 - dGlyph, 0, 1);
    r = mix(r, 255, aGlyph); g = mix(g, 255, aGlyph); b = mix(b, 255, aGlyph);
    const i = (y * S + x) * 4;
    px[i] = Math.round(r); px[i + 1] = Math.round(g); px[i + 2] = Math.round(b); px[i + 3] = Math.round(aBg * 255);
  }
}

const crcTable = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const byte of buf) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type, data) => {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
};
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(S, 0); ihdr.writeUInt32BE(S, 4);
ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
const raw = Buffer.alloc((S * 4 + 1) * S);
for (let y = 0; y < S; y++) {
  raw[y * (S * 4 + 1)] = 0;
  px.copy(raw, y * (S * 4 + 1) + 1, y * S * 4, (y + 1) * S * 4);
}
const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk('IHDR', ihdr),
  chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
  chunk('IEND', Buffer.alloc(0)),
]);
const out = path.resolve('build', 'icon.png');
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, png);
console.log(`icon -> ${out} (${png.length} bytes)`);
