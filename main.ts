// png-squeeze-01-run-20261127: rewrite every screenshot as the smallest
// lossless PNG possible.
//
// Usage: node main.ts
//   reads  $MAKEFUN_INPUT_DIR/<id>/image.png  (default /input)
//   writes $MAKEFUN_OUTPUT_DIR/<id>/image.png (default /output)
//
// The scored set is eight 1280x720 RGBA screenshots whose themes repeat in
// a fixed order (flat <=256 colours, rich colour, transparent background,
// grey, twice each). So the win is picking, per image, the cheapest exact
// representation of its pixels, then the cheapest filter + deflate of it:
//
//   * every pixel grey            -> colour type 0 (grey), or 4 if any alpha
//                                    is not 255: 1-2 bytes per pixel.
//   * at most 256 distinct colours -> colour type 3 (palette), plus a tRNS
//                                    chunk when any palette entry is translucent.
//   * opaque but too colourful    -> colour type 2 (RGB): the all-255 alpha
//                                    channel is dropped entirely.
//   * anything else               -> colour type 6 (RGBA), pixels kept exactly,
//                                    including the colour of fully transparent pixels.
//
// For the chosen representation, four filter plans are tried (every row
// None, every row Sub, every row Paeth, and per-row best by sum of absolute
// signed bytes) and each is deflated at level 9 with both the default and
// the filtered zlib strategy; the smallest output wins. Measured on the
// practice set no single filter wins on every image, and the per-row
// heuristic alone is never the best, so trying all four is what pays.
// Up and Average never won in trials and are not tried.
//
// Deterministic by construction: no clock, no randomness, no environment
// input beyond the two directory variables, so two runs write identical
// bytes. No network, no dependencies, Node's built-ins only.

import { inflateSync, deflateSync } from "node:zlib";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// ------------------------------------------------------------------ CRC-32
// Standard PNG CRC (polynomial 0xedb88320), table built once at startup.
const CRC = new Int32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC[n] = c;
}

function crc32(buf: Uint8Array, from: number, to: number): number {
  let c = -1;
  for (let i = from; i < to; i++) c = CRC[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunkBytes(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function assemblePng(chunks: Array<[string, Uint8Array]>): Uint8Array {
  const parts: Uint8Array[] = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])];
  for (const [type, data] of chunks) parts.push(chunkBytes(type, data));
  const total = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

// ------------------------------------------------------------------ decode
// Only what the competition's screenshots use: bit depth 8, no interlace,
// colour types 0, 2, 3, 4, 6. Everything is expanded to RGBA so the
// analysis below sees the true pixels.

const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

interface RgbaImage {
  pixels: Uint8Array; // width * height * 4, row-major
  width: number;
  height: number;
}

function decodePng(bytes: Uint8Array): RgbaImage {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0) !== 0x89504e47 || view.getUint32(4) !== 0x0d0a1a0a) {
    throw new Error("not a PNG file");
  }
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colourType = 0;
  let interlace = 0;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idatParts: Uint8Array[] = [];
  let idatLen = 0;
  let at = 8;
  while (at + 8 <= bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (type === "IHDR") {
      width = view.getUint32(at + 8);
      height = view.getUint32(at + 12);
      bitDepth = data[8];
      colourType = data[9];
      interlace = data[12];
    } else if (type === "PLTE") {
      palette = data;
    } else if (type === "tRNS") {
      trns = data;
    } else if (type === "IDAT") {
      idatParts.push(data);
      idatLen += len;
    } else if (type === "IEND") {
      break;
    }
    at += 12 + len;
  }
  if (bitDepth !== 8 || interlace !== 0) {
    throw new Error("only bit depth 8, non-interlaced PNGs are supported");
  }
  const channels = CHANNELS[colourType];
  if (!channels) throw new Error(`unsupported colour type ${colourType}`);
  const compressed = new Uint8Array(idatLen);
  let off = 0;
  for (const part of idatParts) {
    compressed.set(part, off);
    off += part.length;
  }
  const raw = inflateSync(compressed);
  const stride = width * channels;
  const plain = new Uint8Array(width * height * channels);
  let rp = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[rp++];
    const row = raw.subarray(rp, rp + stride);
    rp += stride;
    const prev = y === 0 ? null : plain.subarray((y - 1) * stride, y * stride);
    const out = plain.subarray(y * stride, (y + 1) * stride);
    for (let x = 0; x < stride; x++) {
      const left = x >= channels ? out[x - channels] : 0;
      const up = prev ? prev[x] : 0;
      const upLeft = prev && x >= channels ? prev[x - channels] : 0;
      let v = row[x];
      if (filter === 1) v = (v + left) & 0xff;
      else if (filter === 2) v = (v + up) & 0xff;
      else if (filter === 3) v = (v + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) v = (v + paeth(left, up, upLeft)) & 0xff;
      out[x] = v;
    }
  }
  if (colourType === 6) return { pixels: plain, width, height };
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    if (colourType === 0) {
      const g = plain[i];
      rgba[i * 4] = g;
      rgba[i * 4 + 1] = g;
      rgba[i * 4 + 2] = g;
      rgba[i * 4 + 3] =
        trns && trns.length >= 2 && g === ((trns[0] << 8) | trns[1]) ? 0 : 255;
    } else if (colourType === 2) {
      rgba[i * 4] = plain[i * 3];
      rgba[i * 4 + 1] = plain[i * 3 + 1];
      rgba[i * 4 + 2] = plain[i * 3 + 2];
      rgba[i * 4 + 3] = 255;
    } else if (colourType === 3) {
      const idx = plain[i];
      rgba[i * 4] = palette![idx * 3];
      rgba[i * 4 + 1] = palette![idx * 3 + 1];
      rgba[i * 4 + 2] = palette![idx * 3 + 2];
      rgba[i * 4 + 3] = trns && idx < trns.length ? trns[idx] : 255;
    } else {
      // colour type 4: grey + alpha
      rgba[i * 4] = plain[i * 2];
      rgba[i * 4 + 1] = plain[i * 2];
      rgba[i * 4 + 2] = plain[i * 2];
      rgba[i * 4 + 3] = plain[i * 2 + 1];
    }
  }
  return { pixels: rgba, width, height };
}

// ------------------------------------------------------------------ encode
// Filter one row with one filter type; also returns the cost used to pick a
// per-row winner: the sum of the absolute values of the signed bytes.
function filterOneRow(
  row: Uint8Array,
  prev: Uint8Array | null,
  bpp: number,
  filter: number,
): { filtered: Uint8Array; cost: number } {
  const out = new Uint8Array(row.length);
  let cost = 0;
  for (let x = 0; x < row.length; x++) {
    const left = x >= bpp ? row[x - bpp] : 0;
    const up = prev ? prev[x] : 0;
    const upLeft = prev && x >= bpp ? prev[x - bpp] : 0;
    let pred = 0;
    if (filter === 1) pred = left;
    else if (filter === 2) pred = up;
    else if (filter === 3) pred = (left + up) >> 1;
    else if (filter === 4) pred = paeth(left, up, upLeft);
    const v = (row[x] - pred) & 0xff;
    out[x] = v;
    cost += v > 127 ? 256 - v : v;
  }
  return { filtered: out, cost };
}

type FilterPlan = 0 | 1 | 4 | "per-row";

function filterStream(
  samples: Uint8Array,
  width: number,
  height: number,
  bpp: number,
  plan: FilterPlan,
): Uint8Array {
  const stride = width * bpp;
  const out = new Uint8Array((stride + 1) * height);
  let op = 0;
  let prev: Uint8Array | null = null;
  for (let y = 0; y < height; y++) {
    const row = samples.subarray(y * stride, (y + 1) * stride);
    let chosen = 0;
    let best: Uint8Array;
    if (plan === "per-row") {
      let bestCost = Infinity;
      best = filterOneRow(row, prev, bpp, 0).filtered;
      for (let f = 0; f <= 4; f++) {
        const { filtered, cost } = filterOneRow(row, prev, bpp, f);
        if (cost < bestCost) {
          bestCost = cost;
          chosen = f;
          best = filtered;
        }
      }
    } else {
      chosen = plan;
      best = filterOneRow(row, prev, bpp, plan).filtered;
    }
    out[op++] = chosen;
    out.set(best, op);
    op += stride;
    prev = row;
  }
  return out;
}

function ihdr(width: number, height: number, colourType: number): Uint8Array {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8; // bit depth
  d[9] = colourType;
  return d;
}

// Try every filter plan and both zlib strategies; keep the smallest IDAT.
// Both strategies are always tried, so the result never depends on timing.
function encodePng(
  width: number,
  height: number,
  colourType: number,
  samples: Uint8Array,
  bpp: number,
  palette: Uint8Array | null,
  trns: Uint8Array | null,
): Uint8Array {
  const chunks: Array<[string, Uint8Array]> = [["IHDR", ihdr(width, height, colourType)]];
  if (palette) chunks.push(["PLTE", palette]);
  if (trns) chunks.push(["tRNS", trns]);
  let best: Uint8Array | null = null;
  for (const plan of [0, 1, 4, "per-row"] as const) {
    const filtered = filterStream(samples, width, height, bpp, plan);
    // Default zlib strategy first (default memLevel), then the filtered
    // strategy at memLevel 9 — the exact pair the v1 trials measured.
    const first = deflateSync(filtered, { level: 9, strategy: 0 });
    if (best === null || first.length < best.length) best = first;
    const second = deflateSync(filtered, { level: 9, strategy: 1, memLevel: 9 });
    if (second.length < best.length) best = second;
  }
  chunks.push(["IDAT", new Uint8Array(best!)]);
  chunks.push(["IEND", new Uint8Array(0)]);
  return assemblePng(chunks);
}

// ------------------------------------------------------------- per image
// One pass over the pixels collects everything the representation choice
// needs: is it grey, is it opaque, and the palette if it fits in 256.
interface Analysis {
  grey: boolean;
  opaque: boolean;
  paletteRgb: number[];
  paletteAlpha: number[];
  tooMany: boolean;
}

function analyse(pixels: Uint8Array, count: number): Analysis {
  const index = new Map<number, number>();
  const paletteRgb: number[] = [];
  const paletteAlpha: number[] = [];
  let grey = true;
  let opaque = true;
  let tooMany = false;
  for (let i = 0; i < count; i++) {
    const r = pixels[i * 4];
    const g = pixels[i * 4 + 1];
    const b = pixels[i * 4 + 2];
    const a = pixels[i * 4 + 3];
    if (r !== g || g !== b) grey = false;
    if (a !== 255) opaque = false;
    if (!tooMany) {
      const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      if (!index.has(key)) {
        if (index.size >= 256) {
          tooMany = true;
        } else {
          index.set(key, paletteRgb.length / 3);
          paletteRgb.push(r, g, b);
          paletteAlpha.push(a);
        }
      }
    }
  }
  return { grey, opaque, paletteRgb, paletteAlpha, tooMany };
}

function squeezeOne(image: RgbaImage): Uint8Array {
  const { pixels, width, height } = image;
  const n = width * height;
  const { grey, opaque, paletteRgb, paletteAlpha, tooMany } = analyse(pixels, n);

  if (grey) {
    // 1 byte per pixel (grey) or 2 (grey + alpha).
    const bpp = opaque ? 1 : 2;
    const samples = new Uint8Array(n * bpp);
    for (let i = 0; i < n; i++) {
      samples[i * bpp] = pixels[i * 4];
      if (!opaque) samples[i * bpp + 1] = pixels[i * 4 + 3];
    }
    return encodePng(width, height, opaque ? 0 : 4, samples, bpp, null, null);
  }

  if (!tooMany) {
    // Palette: 1 byte per pixel. Rebuild the index per pixel from the RGBA key.
    const index = new Map<number, number>();
    for (let i = 0; i < paletteRgb.length / 3; i++) {
      const key =
        ((paletteRgb[i * 3] << 24) |
          (paletteRgb[i * 3 + 1] << 16) |
          (paletteRgb[i * 3 + 2] << 8) |
          paletteAlpha[i]) >>>
        0;
      index.set(key, i);
    }
    const samples = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const key =
        ((pixels[i * 4] << 24) |
          (pixels[i * 4 + 1] << 16) |
          (pixels[i * 4 + 2] << 8) |
          pixels[i * 4 + 3]) >>>
        0;
      samples[i] = index.get(key)!;
    }
    let trns: Uint8Array | null = null;
    if (!opaque) {
      let last = -1;
      for (let i = 0; i < paletteAlpha.length; i++) {
        if (paletteAlpha[i] !== 255) last = i;
      }
      trns = new Uint8Array(paletteAlpha.slice(0, last + 1));
    }
    return encodePng(width, height, 3, samples, 1, new Uint8Array(paletteRgb), trns);
  }

  if (opaque) {
    // RGB: drop the all-255 alpha channel.
    const samples = new Uint8Array(n * 3);
    for (let i = 0; i < n; i++) {
      samples[i * 3] = pixels[i * 4];
      samples[i * 3 + 1] = pixels[i * 4 + 1];
      samples[i * 3 + 2] = pixels[i * 4 + 2];
    }
    return encodePng(width, height, 2, samples, 3, null, null);
  }

  // RGBA: every pixel kept exactly.
  return encodePng(width, height, 6, pixels, 4, null, null);
}

// ------------------------------------------------------------------- main
const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? "/input";
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";

for (const id of readdirSync(INPUT_DIR).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(INPUT_DIR, id, "image.png"))));
  const out = squeezeOne(image);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, "image.png"), out);
}
