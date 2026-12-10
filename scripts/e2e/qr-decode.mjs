// Minimal QR code reader for the e2e runner (Node 22, no dependencies).
//
// Reads what an authenticator app scans: the PNG data URL the TOTP setup
// returns (`qrCodeDataUrl`) → module grid → text. Built for clean, unrotated,
// computer-generated symbols (one module = a square of pixels, quiet zone
// around it); it does no Reed-Solomon error correction and therefore refuses a
// symbol whose format information does not match exactly. Numeric,
// alphanumeric and byte segments (what encoders use for otpauth:// URIs),
// versions 1–20.
import { inflateSync } from 'node:zlib';

// ── PNG (8-bit grey / grey+alpha / RGB / RGBA / palette, non-interlaced) ──────
/** Decodes a PNG into a dark/light pixel test. */
export function decodePng(buf) {
  const sig = '89504e470d0a1a0a';
  if (buf.subarray(0, 8).toString('hex') !== sig) throw new Error('not a PNG');
  let off = 8, width = 0, height = 0, depth = 0, colorType = 0, interlace = 0, palette = null;
  const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.subarray(off + 4, off + 8).toString('latin1');
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0); height = data.readUInt32BE(4);
      depth = data[8]; colorType = data[9]; interlace = data[12];
    } else if (type === 'PLTE') palette = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  if (depth !== 8 || interlace !== 0) throw new Error(`unsupported PNG (depth ${depth}, interlace ${interlace})`);
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  if (!channels) throw new Error(`unsupported PNG colour type ${colorType}`);
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const px = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? px[y * stride + x - channels] : 0;
      const b = y > 0 ? px[(y - 1) * stride + x] : 0;
      const c = x >= channels && y > 0 ? px[(y - 1) * stride + x - channels] : 0;
      let v = line[x];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      px[y * stride + x] = v & 0xff;
    }
  }
  const luma = (x, y) => {
    const i = y * stride + x * channels;
    if (colorType === 3) { const p = px[i] * 3; return (palette[p] + palette[p + 1] + palette[p + 2]) / 3; }
    const alpha = colorType === 4 ? px[i + 1] : colorType === 6 ? px[i + 3] : 255;
    const v = channels >= 3 ? (px[i] + px[i + 1] + px[i + 2]) / 3 : px[i];
    return 255 - (alpha * (255 - v)) / 255; // transparent → light
  };
  return { width, height, dark: (x, y) => luma(x, y) < 128 };
}

// ── Module grid ───────────────────────────────────────────────────────────────
/** Samples the module grid: the top-left finder gives the origin and module size. */
export function sampleGrid(img) {
  let x0 = -1, y0 = -1;
  find: for (let y = 0; y < img.height; y++) for (let x = 0; x < img.width; x++) if (img.dark(x, y)) { x0 = x; y0 = y; break find; }
  if (x0 < 0) throw new Error('no dark module');
  let w = 0; while (x0 + w < img.width && img.dark(x0 + w, y0)) w++;
  const ms = w / 7; // the finder pattern is 7 modules wide
  let x1 = img.width - 1; while (x1 > x0 && !img.dark(x1, y0)) x1--; // right edge of the top-right finder
  const size = Math.round((x1 - x0 + 1) / ms);
  if ((size - 17) % 4 !== 0) throw new Error(`unexpected symbol size ${size}`);
  const grid = [];
  for (let r = 0; r < size; r++) {
    const row = [];
    for (let c = 0; c < size; c++) row.push(img.dark(Math.floor(x0 + (c + 0.5) * ms), Math.floor(y0 + (r + 0.5) * ms)) ? 1 : 0);
    grid.push(row);
  }
  return grid;
}

// ── Symbol structure (ISO/IEC 18004) ──────────────────────────────────────────
// Per version 1–20: error-correction blocks and EC codewords for L, M, Q, H.
const EC_BLOCKS = [
  [1, 1, 1, 1], [1, 1, 1, 1], [1, 1, 2, 2], [1, 2, 2, 4], [1, 2, 4, 4], [2, 4, 4, 4], [2, 4, 6, 5], [2, 4, 6, 6],
  [2, 5, 8, 8], [4, 5, 8, 8], [4, 5, 8, 11], [4, 8, 10, 11], [4, 9, 12, 16], [4, 9, 16, 16], [6, 10, 12, 18],
  [6, 10, 17, 16], [6, 11, 16, 19], [6, 13, 18, 21], [7, 14, 21, 25], [8, 16, 20, 25],
];
const EC_CODEWORDS = [
  [7, 10, 13, 17], [10, 16, 22, 28], [15, 26, 36, 44], [20, 36, 52, 64], [26, 48, 72, 88], [36, 64, 96, 112],
  [40, 72, 108, 130], [48, 88, 132, 156], [60, 110, 160, 192], [72, 130, 192, 224], [80, 150, 224, 264],
  [96, 176, 260, 308], [104, 198, 288, 352], [120, 216, 320, 384], [132, 240, 360, 432], [144, 280, 408, 480],
  [168, 308, 448, 532], [180, 338, 504, 588], [196, 364, 546, 650], [224, 416, 600, 700],
];
const EC_LEVEL_BY_BITS = { 1: 0, 0: 1, 3: 2, 2: 3 }; // format bits → index L, M, Q, H
const ALNUM = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:';

function alignmentCoords(version) {
  if (version === 1) return [];
  const size = version * 4 + 17;
  const count = Math.floor(version / 7) + 2;
  const step = Math.ceil((size - 13) / (2 * count - 2)) * 2;
  const pos = [size - 7];
  for (let i = 1; i < count - 1; i++) pos.push(pos[i - 1] - step);
  pos.push(6);
  return pos.reverse();
}

function reservedMap(version) {
  const size = version * 4 + 17;
  const res = Array.from({ length: size }, () => new Array(size).fill(false));
  const mark = (r0, c0, h, w) => { for (let r = r0; r < r0 + h; r++) for (let c = c0; c < c0 + w; c++) if (r >= 0 && c >= 0 && r < size && c < size) res[r][c] = true; };
  mark(0, 0, 9, 9); mark(0, size - 8, 9, 8); mark(size - 8, 0, 8, 9); // finders + separators + format
  mark(6, 0, 1, size); mark(0, 6, size, 1); // timing
  const ac = alignmentCoords(version);
  for (const r of ac) for (const c of ac) {
    if ((r === 6 && c === 6) || (r === 6 && c === size - 7) || (r === size - 7 && c === 6)) continue;
    mark(r - 2, c - 2, 5, 5);
  }
  if (version >= 7) { mark(0, size - 11, 6, 3); mark(size - 11, 0, 3, 6); }
  return res;
}

function formatCodeword(data) {
  let d = data << 10;
  for (let i = 14; i >= 10; i--) if (d & (1 << i)) d ^= 0x537 << (i - 10);
  return ((data << 10) | d) ^ 0x5412;
}

const MASKS = [
  (i, j) => (i + j) % 2 === 0,
  (i) => i % 2 === 0,
  (_i, j) => j % 3 === 0,
  (i, j) => (i + j) % 3 === 0,
  (i, j) => (Math.floor(i / 2) + Math.floor(j / 3)) % 2 === 0,
  (i, j) => ((i * j) % 2) + ((i * j) % 3) === 0,
  (i, j) => (((i * j) % 2) + ((i * j) % 3)) % 2 === 0,
  (i, j) => (((i * j) % 3) + ((i + j) % 2)) % 2 === 0,
];

/** Decodes a module grid (1 = dark) into its text (byte mode, UTF-8). */
export function decodeGrid(grid) {
  const size = grid.length;
  const version = (size - 17) / 4;
  if (!Number.isInteger(version) || version < 1 || version > 20) throw new Error(`unsupported version (size ${size})`);
  // Format information, vertical copy beside the top-left finder (column 8)
  let fmt = 0;
  for (let i = 0; i < 15; i++) {
    const r = i < 6 ? i : i < 8 ? i + 1 : size - 15 + i;
    fmt |= grid[r][8] << i;
  }
  const data5 = [...Array(32).keys()].find((d) => formatCodeword(d) === fmt);
  if (data5 === undefined) throw new Error('format information unreadable');
  const level = EC_LEVEL_BY_BITS[data5 >> 3];
  const mask = MASKS[data5 & 7];
  // Data bits in placement order (upwards/downwards column pairs from the bottom right)
  const res = reservedMap(version);
  const bits = [];
  let up = true;
  for (let col = size - 1; col > 0; col -= 2) {
    if (col === 6) col--;
    for (let k = 0; k < size; k++) {
      const row = up ? size - 1 - k : k;
      for (let c = 0; c < 2; c++) {
        const cc = col - c;
        if (res[row][cc]) continue;
        bits.push(grid[row][cc] ^ (mask(row, cc) ? 1 : 0));
      }
    }
    up = !up;
  }
  const total = Math.floor(bits.length / 8); // remainder bits are not codewords
  const codewords = [];
  for (let i = 0; i < total; i++) { let b = 0; for (let k = 0; k < 8; k++) b = (b << 1) | bits[i * 8 + k]; codewords.push(b); }
  // De-interleave the data codewords
  const blocks = EC_BLOCKS[version - 1][level];
  const ecTotal = EC_CODEWORDS[version - 1][level];
  const dataTotal = total - ecTotal;
  const g2 = dataTotal % blocks, g1 = blocks - g2, per = Math.floor(dataTotal / blocks);
  const lens = [...Array(g1).fill(per), ...Array(g2).fill(per + 1)];
  const parts = lens.map(() => []);
  let p = 0;
  for (let i = 0; i < per + 1; i++) for (let b = 0; b < blocks; b++) if (i < lens[b]) parts[b].push(codewords[p++]);
  const data = parts.flat();
  // Segments: numeric (0001), alphanumeric (0010), byte (0100); terminator 0000 ends
  let pos = 0;
  const read = (n) => { let v = 0; for (let k = 0; k < n; k++) { const byte = data[(pos >> 3)] ?? 0; v = (v << 1) | ((byte >> (7 - (pos & 7))) & 1); pos++; } return v; };
  const small = version <= 9;
  const out = [];
  while (pos + 4 <= data.length * 8) {
    const modeBits = read(4);
    if (modeBits === 0) break;
    if (modeBits === 4) {
      const count = read(small ? 8 : 16);
      for (let i = 0; i < count; i++) out.push(read(8));
    } else if (modeBits === 2) {
      let count = read(small ? 9 : 11);
      for (; count >= 2; count -= 2) { const v = read(11); out.push(ALNUM.charCodeAt(Math.floor(v / 45)), ALNUM.charCodeAt(v % 45)); }
      if (count === 1) out.push(ALNUM.charCodeAt(read(6)));
    } else if (modeBits === 1) {
      let count = read(small ? 10 : 12);
      for (; count >= 3; count -= 3) out.push(...Buffer.from(String(read(10)).padStart(3, '0')));
      if (count === 2) out.push(...Buffer.from(String(read(7)).padStart(2, '0')));
      else if (count === 1) out.push(...Buffer.from(String(read(4))));
    } else throw new Error(`unsupported segment mode ${modeBits}`);
  }
  return Buffer.from(out).toString('utf8');
}

/** Reads the text of a QR code PNG given as `data:image/png;base64,…`. */
export function decodeQrDataUrl(dataUrl) {
  const m = /^data:image\/png;base64,(.+)$/.exec(dataUrl ?? '');
  if (!m) throw new Error('not a PNG data URL');
  return decodeGrid(sampleGrid(decodePng(Buffer.from(m[1], 'base64'))));
}
