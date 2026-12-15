import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const ASSETS_DIR = path.resolve(import.meta.dirname, '../assets');
mkdirSync(ASSETS_DIR, { recursive: true });

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function renderIconPng(size) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  const cx = size / 2;
  const cy = size / 2;
  const cornerR = size * 0.24;
  const outerR = size * 0.27;
  const innerR = size * 0.16;

  for (let y = 0; y < size; y++) {
    const rowStart = y * (size * 4 + 1);
    raw[rowStart] = 0; // filter none
    for (let x = 0; x < size; x++) {
      const idx = rowStart + 1 + x * 4;
      // Rounded square SDF
      const dx = Math.max(Math.abs(x + 0.5 - cx) - (size / 2 - cornerR), 0);
      const dy = Math.max(Math.abs(y + 0.5 - cy) - (size / 2 - cornerR), 0);
      const distCorner = Math.hypot(dx, dy);
      if (distCorner > cornerR + 0.5) {
        raw[idx] = 0;
        raw[idx + 1] = 0;
        raw[idx + 2] = 0;
        raw[idx + 3] = 0;
        continue;
      }

      const alphaEdge = Math.max(0, Math.min(1, cornerR + 0.5 - distCorner));
      const rDist = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
      const isRing = rDist <= outerR && rDist >= innerR;

      // Deep sleek zinc-900 rounded square with crisp white "O" ring
      if (isRing) {
        raw[idx] = 250;
        raw[idx + 1] = 250;
        raw[idx + 2] = 250;
      } else {
        // Subtle gradient from #18181b to #27272a
        const t = y / size;
        raw[idx] = Math.round(24 + t * 14);
        raw[idx + 1] = Math.round(24 + t * 14);
        raw[idx + 2] = Math.round(28 + t * 18);
      }
      raw[idx + 3] = Math.round(alphaEdge * 255);
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// Wrap a PNG inside a valid Windows ICO container (Vista+ PNG-in-ICO spec)
function makeIcoFromPng(pngBuf, size) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2); // ICO
  header.writeUInt16LE(1, 4); // 1 image

  const entry = Buffer.alloc(16);
  entry[0] = size >= 256 ? 0 : size;
  entry[1] = size >= 256 ? 0 : size;
  entry[2] = 0;
  entry[3] = 0;
  entry.writeUInt16LE(1, 4);
  entry.writeUInt16LE(32, 6);
  entry.writeUInt32LE(pngBuf.length, 8);
  entry.writeUInt32LE(22, 12);

  return Buffer.concat([header, entry, pngBuf]);
}

const png256 = renderIconPng(256);
const png32 = renderIconPng(32);
writeFileSync(path.join(ASSETS_DIR, 'icon.png'), png256);
writeFileSync(path.join(ASSETS_DIR, 'tray.png'), png32);
writeFileSync(path.join(ASSETS_DIR, 'icon.ico'), makeIcoFromPng(png256, 256));
console.log('Generated icon.png, tray.png, and icon.ico in', ASSETS_DIR);
