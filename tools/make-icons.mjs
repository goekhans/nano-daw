// Renders the PNG app icons (same drawing as icons/icon.svg, but full-bleed so that
// iOS and Android can apply their own corner masks). Run: node tools/make-icons.mjs
import { deflateSync } from 'node:zlib';
import { writeFileSync } from 'node:fs';

const BG = [0x12, 0x14, 0x1a];
const SHAPES = [ // x, y, w, h, radius, colour — on a 512 grid
  [104, 110, 196, 54, 16, [0xff, 0xa2, 0x4a]],
  [180, 190, 228, 54, 16, [0xb1, 0x97, 0xfc]],
  [104, 270, 132, 54, 16, [0x51, 0xd8, 0x8a]],
  [264, 270, 144, 54, 16, [0x51, 0xd8, 0x8a]],
  [212, 350, 196, 54, 16, [0x62, 0xb4, 0xff]],
  [245, 84, 10, 346, 5, [0xff, 0xff, 0xff]],
];

const inside = (px, py, [x, y, w, h, r]) => {
  if (px < x || px > x + w || py < y || py > y + h) return false;
  const cx = Math.min(Math.max(px, x + r), x + w - r);
  const cy = Math.min(Math.max(py, y + r), y + h - r);
  return (px - cx) ** 2 + (py - cy) ** 2 <= r * r;
};

function render(size) {
  const SS = 4; // samples per pixel side, for smooth edges
  const raw = Buffer.alloc((size * 3 + 1) * size);
  for (let y = 0; y < size; y++) {
    const row = y * (size * 3 + 1);
    for (let x = 0; x < size; x++) {
      const acc = [0, 0, 0];
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const px = ((x + (sx + 0.5) / SS) / size) * 512;
          const py = ((y + (sy + 0.5) / SS) / size) * 512;
          let c = BG;
          for (const s of SHAPES) if (inside(px, py, s)) c = s[5];
          acc[0] += c[0]; acc[1] += c[1]; acc[2] += c[2];
        }
      }
      for (let i = 0; i < 3; i++) raw[row + 1 + x * 3 + i] = Math.round(acc[i] / (SS * SS));
    }
  }
  return png(size, raw);
}

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc = buf => {
  let c = ~0;
  for (const b of buf) c = crcTable[(c ^ b) & 255] ^ (c >>> 8);
  return ~c >>> 0;
};
const chunk = (type, data) => {
  const body = Buffer.concat([Buffer.from(type), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc(body), body.length + 4);
  return out;
};
function png(size, raw) {
  const head = Buffer.alloc(13);
  head.writeUInt32BE(size, 0);
  head.writeUInt32BE(size, 4);
  head[8] = 8; // bit depth
  head[9] = 2; // RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', head), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0)),
  ]);
}

const dir = new URL('../icons/', import.meta.url);
for (const [name, size] of [['icon-192.png', 192], ['icon-512.png', 512], ['apple-touch-icon.png', 180]]) {
  writeFileSync(new URL(name, dir), render(size));
  console.log('wrote', name);
}
