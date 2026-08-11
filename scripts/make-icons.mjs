/**
 * Generates the PWA icons as real PNGs, with no image library.
 *
 * There is no raster toolchain on this machine (no ImageMagick, no ffmpeg, no
 * canvas bindings), and a PWA will not install to a home screen without proper
 * PNG icons — so we encode them by hand. PNG is simple enough: signature,
 * IHDR, zlib-deflated RGBA scanlines, IEND.
 *
 *   node scripts/make-icons.mjs
 */

import { deflateSync, crc32 } from 'node:zlib';
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'icons');

const BG = [0x1b, 0x5f, 0xa8];   // same blue as the idle button
const FG = [0xff, 0xff, 0xff];

// --- shape helpers (all coordinates normalised 0..1) ------------------------

const roundedRect = (x, y, w, h, r) => (px, py) => {
  if (px < x || px > x + w || py < y || py > y + h) return false;
  const cx = Math.min(Math.max(px, x + r), x + w - r);
  const cy = Math.min(Math.max(py, y + r), y + h - r);
  return (px - cx) ** 2 + (py - cy) ** 2 <= r * r;
};

/** Ring segment; `fromY` clips it to the lower half so it reads as a mic cradle. */
const arc = (cx, cy, radius, thickness, fromY) => (px, py) => {
  if (py < fromY) return false;
  const d = Math.hypot(px - cx, py - cy);
  return d >= radius - thickness / 2 && d <= radius + thickness / 2;
};

function micShape() {
  const parts = [
    roundedRect(0.42, 0.22, 0.16, 0.30, 0.08), // capsule body
    arc(0.5, 0.44, 0.17, 0.038, 0.44),          // cradle
    roundedRect(0.487, 0.60, 0.026, 0.11, 0.013), // stem
    roundedRect(0.40, 0.705, 0.20, 0.032, 0.016), // base
  ];
  return (px, py) => parts.some((inside) => inside(px, py));
}

// --- PNG encoding -----------------------------------------------------------

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const typeAndData = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typeAndData) >>> 0);
  return Buffer.concat([length, typeAndData, crc]);
}

function encodePng(size, pixelAt) {
  // Each scanline is prefixed with a filter-type byte (0 = None).
  const raw = Buffer.alloc(size * (size * 4 + 1));
  let p = 0;
  for (let y = 0; y < size; y++) {
    raw[p++] = 0;
    for (let x = 0; x < size; x++) {
      const [r, g, b, a] = pixelAt(x, y);
      raw[p++] = r; raw[p++] = g; raw[p++] = b; raw[p++] = a;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;   // bit depth
  ihdr[9] = 6;   // colour type: RGBA
  ihdr[10] = 0;  // deflate
  ihdr[11] = 0;  // adaptive filtering
  ihdr[12] = 0;  // no interlace

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Supersampled 3x3 so the curves are not jagged at small sizes. */
function renderIcon(size) {
  const inMic = micShape();
  const S = 3;

  return encodePng(size, (x, y) => {
    let hits = 0;
    for (let sy = 0; sy < S; sy++) {
      for (let sx = 0; sx < S; sx++) {
        const px = (x + (sx + 0.5) / S) / size;
        const py = (y + (sy + 0.5) / S) / size;
        if (inMic(px, py)) hits++;
      }
    }
    const t = hits / (S * S);
    return [
      Math.round(BG[0] + (FG[0] - BG[0]) * t),
      Math.round(BG[1] + (FG[1] - BG[1]) * t),
      Math.round(BG[2] + (FG[2] - BG[2]) * t),
      255,
    ];
  });
}

mkdirSync(OUT_DIR, { recursive: true });
for (const [name, size] of [['icon-192.png', 192], ['icon-512.png', 512], ['apple-touch-icon.png', 180]]) {
  const png = renderIcon(size);
  writeFileSync(join(OUT_DIR, name), png);
  console.log(`  ${name.padEnd(22)} ${size}x${size}  ${(png.length / 1024).toFixed(1)} KB`);
}
