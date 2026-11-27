// png-squeeze-01: losslessly rewrite 1280x720 RGBA screenshots as the smallest
// PNG possible, in pure Node with no packages (only node:fs, node:path, node:zlib).
//
// What it does, per image:
//   1. Decode the input PNG to RGBA with its own decoder (bit depth 8,
//      non-interlaced, colour types 0/2/3/4/6, the five PNG filters).
//   2. Try every lossless colour-type reduction that applies and keep the
//      smallest actually-encoded result:
//        - palette (colour type 3, PLTE + tRNS when needed) if <= 256 colours,
//          tried with two palette orderings (first-seen and most-frequent-first);
//        - grey (type 0) when R == G == B and fully opaque;
//        - grey+alpha (type 4) when R == G == B with any alpha;
//        - RGB (type 2) when fully opaque;
//        - RGBA (type 6) always, as the fallback.
//      No pixel value is ever changed: not even the colour of a fully
//      transparent pixel. Colour-type conversion is exact by construction.
//   3. Per-row filter choice, tried several ways per candidate (every row
//      None, every row Paeth, per-row minimum signed sum, per-row minimum
//      entropy); the smallest actually-deflated result wins, since no one
//      heuristic wins on every kind of row.
//   4. DEFLATE with node:zlib deflateSync at level 9 / memLevel 9; for the
//      winning candidate also try the filtered strategy and keep whichever
//      zlib stream is shorter.
//   5. Assemble the PNG by hand (IHDR, PLTE, tRNS, IDAT, IEND only, one zlib
//      stream in a single IDAT chunk, CRC-32 computed here). Deterministic:
//      no randomness, no timestamps, no dictionary randomisation.
//
// Usage:
//   MAKEFUN_INPUT_DIR=<dir> MAKEFUN_OUTPUT_DIR=<dir> node main.ts
// Defaults: /input and /output. Reads <input>/<id>/image.png for every
// directory id found, writes <output>/<id>/image.png.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants as zlibConstants, deflateSync, inflateSync } from 'node:zlib';

const SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

// ---------------------------------------------------------------------------
// CRC-32 (PNG's ISO 3309 polynomial), built once at startup.
// ---------------------------------------------------------------------------
const CRC_TABLE = ((): Int32Array => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(bytes: Uint8Array, start: number, end: number): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ---------------------------------------------------------------------------
// PNG decoding to RGBA.
// ---------------------------------------------------------------------------
interface DecodedImage {
  width: number;
  height: number;
  rgba: Uint8Array;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function decodePng(bytes: Uint8Array): DecodedImage {
  if (bytes.length < 8 || SIGNATURE.some((b, i) => bytes[i] !== b)) {
    throw new Error('not a PNG (bad signature)');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = -1;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idatParts: Uint8Array[] = [];
  let sawIend = false;
  while (at < bytes.length) {
    if (sawIend) throw new Error('bytes after IEND');
    if (at + 12 > bytes.length) throw new Error('truncated chunk header');
    const len = view.getUint32(at);
    if (at + 12 + len > bytes.length) throw new Error('truncated chunk');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) {
      throw new Error(`bad CRC in ${type} chunk`);
    }
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
      width = dv.getUint32(0);
      height = dv.getUint32(4);
      if (data[8] !== 8) throw new Error(`unsupported bit depth ${data[8]}`);
      colourType = data[9];
      if (!(colourType in CHANNELS)) throw new Error(`unsupported colour type ${colourType}`);
      if (data[12] !== 0) throw new Error('interlaced PNG not supported');
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idatParts.push(data);
    } else if (type === 'IEND') {
      sawIend = true;
    } else {
      throw new Error(`unsupported chunk ${type}`);
    }
  }
  if (!sawIend || idatParts.length === 0) throw new Error('missing IEND or IDAT');
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(
    idatParts.length === 1 ? Buffer.from(idatParts[0]) : Buffer.concat(idatParts.map((p) => Buffer.from(p))),
    { maxOutputLength: expected + 1 },
  );
  if (raw.length !== expected) throw new Error(`inflated to ${raw.length} bytes, expected ${expected}`);

  // Unfilter, row by row, into samples.
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) throw new Error(`row ${y} has filter type ${ft}`);
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      samples.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] =
          raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }

  // Expand samples to RGBA.
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    // Colour type 3: palette.
    if (palette === null) throw new Error('palette image without PLTE');
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3];
      lut[e * 4 + 1] = palette[e * 3 + 1];
      lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) throw new Error(`palette index ${e} out of range`);
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------------------
// Filtering: per-row minimum signed-sum choice over the five PNG filters.
// ---------------------------------------------------------------------------
function filterRowInto(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// Filter the whole sample image. `mode` is a fixed filter type (0 to 4) used
// for every row, or a per-row choice: 'minsum' keeps the filter whose bytes
// have the least signed absolute sum, 'minentropy' the one whose filtered
// bytes have the least Shannon entropy. No single rule wins everywhere:
// flat areas favour None, photo-like rows favour Paeth, so the caller tries
// several modes and keeps the smallest actually-deflated result.
type FilterMode = number | 'minsum' | 'minentropy';

function rowEntropy(row: Uint8Array): number {
  const hist = new Uint32Array(256);
  for (let i = 0; i < row.length; i++) hist[row[i]]++;
  let entropy = 0;
  for (let i = 0; i < 256; i++) {
    if (hist[i] !== 0) {
      const p = hist[i] / row.length;
      entropy -= p * Math.log2(p);
    }
  }
  return entropy * row.length;
}

function filterImage(samples: Uint8Array, width: number, height: number, bpp: number, mode: FilterMode): Uint8Array {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial: Uint8Array[] = [];
  for (let t = 0; t < 5; t++) trial.push(new Uint8Array(stride));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    let type: number;
    if (typeof mode === 'number') {
      type = mode;
      filterRowInto(type, cur, prev, bpp, trial[0]);
      raw.set(trial[0], y * (stride + 1) + 1);
    } else {
      let bestCost = Infinity;
      type = 0;
      for (let t = 0; t < 5; t++) {
        filterRowInto(t, cur, prev, bpp, trial[t]);
        const cost = mode === 'minsum' ? signedSum(trial[t]) : rowEntropy(trial[t]);
        if (cost < bestCost) {
          bestCost = cost;
          type = t;
        }
      }
      raw.set(trial[type], y * (stride + 1) + 1);
    }
    raw[y * (stride + 1)] = type;
  }
  return raw;
}

// ---------------------------------------------------------------------------
// PNG writing: IHDR, optional PLTE/tRNS, one IDAT with a single zlib stream,
// IEND. Only the chunk types the contest reads.
// ---------------------------------------------------------------------------
function chunkBytes(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function assemblePng(
  width: number,
  height: number,
  colourType: number,
  palette: Uint8Array | null,
  trns: Uint8Array | null,
  zlibData: Uint8Array,
): Uint8Array {
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = colourType;
  const chunks: Uint8Array[] = [chunkBytes('IHDR', ihdr)];
  if (palette !== null) chunks.push(chunkBytes('PLTE', palette));
  if (trns !== null) chunks.push(chunkBytes('tRNS', trns));
  chunks.push(chunkBytes('IDAT', zlibData));
  chunks.push(chunkBytes('IEND', new Uint8Array(0)));
  let size = SIGNATURE.length;
  for (const c of chunks) size += c.length;
  const out = new Uint8Array(size);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Candidate encodings.
// ---------------------------------------------------------------------------
interface Candidate {
  colourType: number;
  samples: Uint8Array;
  palette: Uint8Array | null;
  trns: Uint8Array | null;
}

function buildCandidates(rgba: Uint8Array, width: number, height: number): Candidate[] {
  const n = width * height;
  const candidates: Candidate[] = [];

  // One pass: distinct colours (with counts), opacity, greyness.
  const colourCount = new Map<number, number>();
  const firstSeen: number[] = [];
  let opaque = true;
  let grey = true;
  for (let i = 0; i < n; i++) {
    const d = i * 4;
    const r = rgba[d];
    const g = rgba[d + 1];
    const b = rgba[d + 2];
    const a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || g !== b) grey = false;
    const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
    const prev = colourCount.get(key);
    if (prev === undefined) {
      colourCount.set(key, 1);
      firstSeen.push(key);
    } else {
      colourCount.set(key, prev + 1);
    }
  }

  // Palette (colour type 3), when the image has at most 256 colours.
  if (colourCount.size <= 256) {
    const palette = new Uint8Array(colourCount.size * 3);
    const alpha = new Uint8Array(colourCount.size);
    let hasAlpha = false;
    for (let e = 0; e < firstSeen.length; e++) {
      const key = firstSeen[e];
      palette[e * 3] = (key >>> 24) & 0xff;
      palette[e * 3 + 1] = (key >>> 16) & 0xff;
      palette[e * 3 + 2] = (key >>> 8) & 0xff;
      alpha[e] = key & 0xff;
      if (alpha[e] !== 255) hasAlpha = true;
    }
    // tRNS: keep entries up to the last non-opaque one; later entries are opaque.
    let trns: Uint8Array | null = null;
    if (hasAlpha) {
      let last = 0;
      for (let e = 0; e < alpha.length; e++) if (alpha[e] !== 255) last = e;
      trns = alpha.subarray(0, last + 1);
    }
    const indexOf = new Map<number, number>();
    for (let e = 0; e < firstSeen.length; e++) indexOf.set(firstSeen[e], e);
    const indices = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const d = i * 4;
      const key = ((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0;
      indices[i] = indexOf.get(key) as number;
    }
    candidates.push({ colourType: 3, samples: indices, palette, trns });

    // Second palette ordering: most frequent colour first. Frequency order
    // can compress better when a few colours dominate large flat areas.
    const byFreq = [...firstSeen].sort((a, b) => (colourCount.get(b) as number) - (colourCount.get(a) as number));
    if (byFreq.some((k, e) => k !== firstSeen[e])) {
      const palette2 = new Uint8Array(colourCount.size * 3);
      const alpha2 = new Uint8Array(colourCount.size);
      for (let e = 0; e < byFreq.length; e++) {
        const key = byFreq[e];
        palette2[e * 3] = (key >>> 24) & 0xff;
        palette2[e * 3 + 1] = (key >>> 16) & 0xff;
        palette2[e * 3 + 2] = (key >>> 8) & 0xff;
        alpha2[e] = key & 0xff;
      }
      let trns2: Uint8Array | null = null;
      if (hasAlpha) {
        let last = 0;
        for (let e = 0; e < alpha2.length; e++) if (alpha2[e] !== 255) last = e;
        trns2 = alpha2.subarray(0, last + 1);
      }
      const indexOf2 = new Map<number, number>();
      for (let e = 0; e < byFreq.length; e++) indexOf2.set(byFreq[e], e);
      const indices2 = new Uint8Array(n);
      for (let i = 0; i < n; i++) {
        const d = i * 4;
        const key = ((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0;
        indices2[i] = indexOf2.get(key) as number;
      }
      candidates.push({ colourType: 3, samples: indices2, palette: palette2, trns: trns2 });
    }
  }

  // Grey (type 0) / grey+alpha (type 4).
  if (grey) {
    if (opaque) {
      const samples = new Uint8Array(n);
      for (let i = 0; i < n; i++) samples[i] = rgba[i * 4];
      candidates.push({ colourType: 0, samples, palette: null, trns: null });
    } else {
      const samples = new Uint8Array(n * 2);
      for (let i = 0, s = 0, d = 0; i < n; i++, s += 4, d += 2) {
        samples[d] = rgba[s];
        samples[d + 1] = rgba[s + 3];
      }
      candidates.push({ colourType: 4, samples, palette: null, trns: null });
    }
  }

  // RGB (type 2) when fully opaque.
  if (opaque) {
    const samples = new Uint8Array(n * 3);
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 4, d += 3) {
      samples[d] = rgba[s];
      samples[d + 1] = rgba[s + 1];
      samples[d + 2] = rgba[s + 2];
    }
    candidates.push({ colourType: 2, samples, palette: null, trns: null });
  }

  // RGBA (type 6) always.
  candidates.push({ colourType: 6, samples: rgba, palette: null, trns: null });
  return candidates;
}

function encodeBest(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const candidates = buildCandidates(rgba, width, height);
  // Filter modes tried for every candidate; the winner is picked by actual
  // deflated size, never by the heuristic alone.
  const modes: FilterMode[] = [0, 4, 'minsum', 'minentropy'];
  let best: Uint8Array | null = null;
  let bestCandidate: Candidate | null = null;
  let bestRaw: Uint8Array | null = null;

  for (const cand of candidates) {
    const bpp = CHANNELS[cand.colourType];
    for (const mode of modes) {
      const raw = filterImage(cand.samples, width, height, bpp, mode);
      const zlibData = deflateSync(raw, { level: 9, memLevel: 9 });
      const png = assemblePng(width, height, cand.colourType, cand.palette, cand.trns, zlibData);
      if (best === null || png.length < best.length) {
        best = png;
        bestCandidate = cand;
        bestRaw = raw;
      }
    }
  }

  // Second zlib strategy on the winner only: the filtered strategy can win
  // on already-filtered data.
  if (bestCandidate !== null && bestRaw !== null) {
    const alt = deflateSync(bestRaw, {
      level: 9,
      memLevel: 9,
      strategy: zlibConstants.Z_FILTERED,
    });
    const png = assemblePng(
      width,
      height,
      bestCandidate.colourType,
      bestCandidate.palette,
      bestCandidate.trns,
      alt,
    );
    if (png.length < (best as Uint8Array).length) best = png;
  }
  return best as Uint8Array;
}

// ---------------------------------------------------------------------------
// Entry point.
// ---------------------------------------------------------------------------
const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(INPUT_DIR).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png'))));
  const png = encodeBest(image.rgba, image.width, image.height);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), png);
}
