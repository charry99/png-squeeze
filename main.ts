// png-squeeze entry: re-encodes each stored RGBA screenshot as the smallest lossless PNG it can.
//
// For every instance it screens the exact forms the image can take (palette with several entry
// orders, grey, grey+alpha, RGB, RGBA, and a tRNS-keyed form when one transparent value covers
// every non-opaque pixel) against the PNG filter choices (each fixed filter, the minimum-sum and
// fewest-pairs heuristics, and brute force: each row's five filter trials compressed after the
// 32 KiB written before it), weighing each with a quick zlib pass. The winning filtered data is
// then deflated three ways — zlib level 9 under two strategies and an optimal-parse deflate of
// its own (hash-chain match finding, a shortest-path parse under Huffman costs, package-merge
// code lengths) — and the smallest stream wins. Work is budgeted by input size, never by the
// clock: the expensive passes (brute-force filtering, optimal parsing) run only under fixed
// size caps, so a run finishes in seconds and two runs write the same bytes.

import { deflateSync, inflateSync, constants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------- CRC-32 (PNG's)
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function adler32(bytes) {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------------------------------------------------------------- PNG reading
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/** Decodes an 8-bit non-interlaced PNG of colour type 0/2/3/4/6 to RGBA. Throws on anything else. */
function readPng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let width = 0, height = 0, colourType = -1;
  let palette = null, trns = null;
  const idat = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      width = view.getUint32(at - len - 4);
      height = view.getUint32(at - len);
      colourType = data[9];
      if (data[8] !== 8 || data[12] !== 0) throw new Error('unsupported PNG');
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else if (ft === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    } else throw new Error('bad filter type');
  }
  const n = width * height;
  if (colourType === 6) return { width, height, rgba: samples }; // samples already are RGBA
  const rgba = new Uint8Array(n * 4);
  if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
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
  } else if (colourType === 3) {
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3]; lut[e * 4 + 1] = palette[e * 3 + 1]; lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i] * 4;
      rgba[d] = lut[e]; rgba[d + 1] = lut[e + 1]; rgba[d + 2] = lut[e + 2]; rgba[d + 3] = lut[e + 3];
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- PNG writing
function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  v.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function writePng(width, height, colourType, plte, trns, idat) {
  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = colourType;
  const parts = [Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10), chunk('IHDR', ihdr)];
  if (plte !== null) parts.push(chunk('PLTE', plte));
  if (trns !== null) parts.push(chunk('tRNS', trns));
  parts.push(chunk('IDAT', idat), chunk('IEND', new Uint8Array(0)));
  let size = 0;
  for (const p of parts) size += p.length;
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

// ---------------------------------------------------------------- image analysis
function wordsOf(rgba) {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}

/** opaque / grey flags and, when the image holds at most 256 colours, each colour with its count and first sighting. */
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const e = counts.get(c);
      if (e === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, { count: 1, first: i });
      } else e.count++;
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.entries()].map(([word, e]) => {
      const b = new Uint8Array(Uint32Array.of(word).buffer);
      return { rgba: [b[0], b[1], b[2], b[3]], word, count: e.count, first: e.first };
    });
  }
  return { opaque, grey, colours };
}

/** The one fully transparent value a tRNS key can stand for, or null. */
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}

/** Palette entries in a trial order: non-opaque first (by alpha, so tRNS stays short), then the order asked for. */
function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    if (order === 'first') return x.first - y.first;
    return y.count - x.count || x.word - y.word;
  });
}

function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

/** Every exact form worth screening for this image. */
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance']) forms.push(paletteForm(rgba, colours, order));
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = CHANNELS[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns });
  return forms;
}

// ---------------------------------------------------------------- filtering
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
  }
  return n;
}

const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 1;

/**
 * The filtered raw data for `samples` under `choice`: a filter type 0..4 for every row, 'minsum'
 * (least signed sum), 'pairs' (fewest distinct byte pairs) or 'brute' (each row's five trials
 * deflated after the 32 KiB written before it; the smallest kept). Lower type wins a tie.
 * `rows` caps how many rows are produced (screening ranks forms on a prefix of the image).
 * `into` reuses a caller-owned buffer of the right size instead of allocating a fresh one.
 */
function filtered(samples, width, height, bpp, choice, rows = height, into = null) {
  const stride = width * bpp;
  const raw = into !== null && into.length === rows * (stride + 1) ? into : new Uint8Array(rows * (stride + 1));
  const trial = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < rows; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else cost = deflateSync(trial[t], before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      if (cost < best) { best = cost; type = t; }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------------------------------------------------------------- optimal-parse deflate
// A zopfli-style deflate: hash-chain LZ77 match finding, then a shortest-path parse whose symbol
// costs come from Huffman code lengths, refined over a few iterations (counts -> package-merge
// lengths -> re-parse). The parse is emitted as dynamic-Huffman blocks, optionally split; a static
// block is tried too. Fixed work per input: no clock, fully deterministic.

const LENGTH_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LENGTH_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CLEN_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// length -> symbol (257..285) and dist -> symbol (0..29) lookup tables.
const LEN_SYM = new Int32Array(259);
const DIST_SYM = new Int32Array(32769);
for (let s = 0; s < 29; s++) {
  const hi = s === 28 ? 258 : LENGTH_BASE[s + 1] - 1;
  for (let l = LENGTH_BASE[s]; l <= hi; l++) LEN_SYM[l] = 257 + s;
}
for (let s = 0; s < 30; s++) {
  const hi = s === 29 ? 32768 : DIST_BASE[s + 1] - 1;
  for (let d = DIST_BASE[s]; d <= hi; d++) DIST_SYM[d] = s;
}

/**
 * Matches at every position, by hash chains over 3-byte sequences: the longest match, and the
 * smallest-distance matches reaching length 6 and 24 (the walk goes newest first, so the first
 * candidate reaching a threshold holds its smallest distance). The shorter, nearer matches are
 * what let the parse trade length for a cheaper distance code. Each (length, distance) pair is
 * packed into one Int32 — length in the low 9 bits, distance above — so the three tables cost
 * 12 bytes per input byte instead of 24.
 */
function findMatches(data, maxChain) {
  const n = data.length;
  const main = new Int32Array(n);
  const subS = new Int32Array(n);
  const subM = new Int32Array(n);
  if (n < 3) return { main, subS, subM };
  const HASH_BITS = 15;
  const HASH_SIZE = 1 << HASH_BITS;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const hashAt = (i) => (((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & (HASH_SIZE - 1));
  for (let i = 0; i + 2 < n; i++) {
    const h = hashAt(i);
    prev[i] = head[h];
    head[h] = i;
  }
  for (let i = 0; i + 2 < n; i++) {
    const maxLen = Math.min(258, n - i);
    if (maxLen < 3) continue;
    let bestLen = 0;
    let bestDist = 0;
    let sLen = 0, sDist = 0; // smallest distance reaching length 6
    let mLen = 0, mDist = 0; // smallest distance reaching length 24
    // The match at i-1, shifted by one, is a match here too: seed with it so the chain
    // walk's quick reject has a high bar from the start.
    if (i > 0 && (main[i - 1] & 511) > 3) {
      bestLen = Math.min((main[i - 1] & 511) - 1, maxLen);
      bestDist = main[i - 1] >>> 9;
      if (bestLen >= 6) { sLen = bestLen; sDist = bestDist; }
      if (bestLen >= 24) { mLen = bestLen; mDist = bestDist; }
    }
    // Inside a long run the seed already holds a long match at a cheap distance; walking
    // the chain for a marginally longer one costs far more than it can save, so those
    // positions keep the seed and skip the walk. (Deterministic: a function of the data.)
    let cand = bestLen >= 32 && bestDist <= 4096 ? -1 : prev[i];
    let chain = 0;
    let limit = maxChain;
    while (cand >= 0 && chain < limit) {
      const dist = i - cand;
      if (dist > 32768) break;
      // A candidate can matter three ways: beat the longest, or be the nearest reaching 6 or 24.
      // The quick reject only serves the longest; nearer-than-known candidates are measured in full.
      const forSub = (sDist === 0 || dist < sDist) || (mDist === 0 || dist < mDist);
      if (forSub || bestLen === 0 || data[cand + bestLen] === data[i + bestLen]) {
        let len = 0;
        while (len < maxLen && data[cand + len] === data[i + len]) len++;
        if (len >= 6 && (sDist === 0 || dist < sDist)) { sLen = len; sDist = dist; }
        if (len >= 24 && (mDist === 0 || dist < mDist)) { mLen = len; mDist = dist; }
        if (len > bestLen) {
          bestLen = len;
          bestDist = dist;
          if (len >= maxLen) break;
          if (len >= 64) break;
          if (len >= 16 && limit > 8) limit = 8;
        }
      }
      cand = prev[cand];
      chain++;
    }
    if (bestLen >= 3) main[i] = bestLen | (bestDist << 9);
    if (sLen >= 6 && sDist !== bestDist) subS[i] = sLen | (sDist << 9);
    if (mLen >= 24 && mDist !== bestDist && mDist !== sDist) subM[i] = mLen | (mDist << 9);
  }
  return { main, subS, subM };
}

/** Length-limited Huffman code lengths (package-merge), at most maxBits; 0 for unused symbols. */
function huffmanLengths(counts, maxBits) {
  const n = counts.length;
  const lengths = new Int32Array(n);
  const used = [];
  for (let i = 0; i < n; i++) if (counts[i] > 0) used.push(i);
  if (used.length === 0) return lengths;
  if (used.length === 1) { lengths[used[0]] = 1; return lengths; }
  // Package-merge: repeatedly package pairs of the lightest items.
  let items = used.map((s) => ({ w: counts[s], syms: [s] })).sort((a, b) => a.w - b.w);
  const base = items;
  for (let level = 1; level < maxBits; level++) {
    const packages = [];
    for (let i = 0; i + 1 < items.length; i += 2) {
      packages.push({ w: items[i].w + items[i + 1].w, syms: items[i].syms.concat(items[i + 1].syms) });
    }
    items = packages.concat(base).sort((a, b) => a.w - b.w);
  }
  const take = items.slice(0, 2 * used.length - 2);
  for (const it of take) for (const s of it.syms) lengths[s]++;
  return lengths;
}

/** Canonical Huffman codes from code lengths: {codes, lengths} with codes bit-reversed for LSB-first writing. */
function canonicalCodes(lengths) {
  const n = lengths.length;
  const blCount = new Int32Array(16);
  for (let i = 0; i < n; i++) if (lengths[i] > 0) blCount[lengths[i]]++;
  const next = new Int32Array(16);
  let code = 0;
  for (let bits = 1; bits <= 15; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    next[bits] = code;
  }
  const codes = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    if (lengths[i] === 0) continue;
    let c = next[lengths[i]]++;
    // Reverse the bits: deflate writes Huffman codes most-significant-bit first into an LSB-first stream.
    let rev = 0;
    for (let b = 0; b < lengths[i]; b++) { rev = (rev << 1) | (c & 1); c >>>= 1; }
    codes[i] = rev;
  }
  return codes;
}

const STATIC_LITLEN = (() => {
  const l = new Int32Array(288);
  for (let i = 0; i < 144; i++) l[i] = 8;
  for (let i = 144; i < 256; i++) l[i] = 9;
  for (let i = 256; i < 280; i++) l[i] = 7;
  for (let i = 280; i < 288; i++) l[i] = 8;
  return l;
})();
const STATIC_DIST = new Int32Array(32).fill(5);

/**
 * The shortest-path parse of `data` under the given code-length costs. Returns the symbol stream
 * as parallel arrays: lit[i] is a literal byte (0..255) when len[i] is 0, else a match of length
 * len[i] at distance dist[i]. Also returns symbol counts.
 */
function optimalParse(data, matches, litlenLen, distLen) {
  const n = data.length;
  const { main, subS, subM } = matches;
  const cost = new Float64Array(n + 1);
  const choiceLen = new Int32Array(n); // 0 = literal
  const choiceDist = new Int32Array(n);
  // Per-length and per-distance symbol costs under these tables, computed once.
  const lenCost = new Float64Array(259);
  for (let len = 3; len <= 258; len++) {
    const s = LEN_SYM[len];
    lenCost[len] = litlenLen[s] + LENGTH_EXTRA[s - 257];
  }
  const distCost = new Float64Array(32769);
  for (let d = 1; d <= 32768; d++) {
    const s = DIST_SYM[d];
    distCost[d] = distLen[s] + DIST_EXTRA[s];
  }
  cost[n] = 0;
  for (let i = n - 1; i >= 0; i--) {
    let best = litlenLen[data[i]] + cost[i + 1];
    let bestLen = 0;
    let bestDist = 0;
    const maxLen = main[i] & 511;
    if (maxLen >= 3) {
      const dist = main[i] >>> 9;
      const dc = distCost[dist];
      // Candidate lengths: every length up to 16, then each length-symbol boundary, then the max.
      const upTo = Math.min(maxLen, 16);
      for (let len = 3; len <= upTo; len++) {
        const c = lenCost[len] + dc + cost[i + len];
        if (c < best) { best = c; bestLen = len; bestDist = dist; }
      }
      if (maxLen > 16) {
        for (let s = 8; s < 29; s++) {
          const len = LENGTH_BASE[s];
          if (len > maxLen) break;
          const c = lenCost[len] + dc + cost[i + len];
          if (c < best) { best = c; bestLen = len; bestDist = dist; }
        }
        const c = lenCost[maxLen] + dc + cost[i + maxLen];
        if (c < best) { best = c; bestLen = maxLen; bestDist = dist; }
      }
      // The nearer matches: shorter, but their distance code is cheaper. Their candidate
      // lengths are the short range, the symbol boundaries and their own length.
      for (let p = 0; p < 2; p++) {
        const packed = p === 0 ? subM[i] : subS[i];
        const pLen = packed & 511;
        if (pLen < 3) continue;
        const pDist = packed >>> 9;
        const pdc = distCost[pDist];
        const pUpTo = Math.min(pLen, 8);
        for (let len = 3; len <= pUpTo; len++) {
          const c = lenCost[len] + pdc + cost[i + len];
          if (c < best) { best = c; bestLen = len; bestDist = pDist; }
        }
        if (pLen > 8) {
          for (let s = 6; s < 29; s++) {
            const len = LENGTH_BASE[s];
            if (len > pLen) break;
            const c = lenCost[len] + pdc + cost[i + len];
            if (c < best) { best = c; bestLen = len; bestDist = pDist; }
          }
          const c = lenCost[pLen] + pdc + cost[i + pLen];
          if (c < best) { best = c; bestLen = pLen; bestDist = pDist; }
        }
      }
    }
    cost[i] = best;
    choiceLen[i] = bestLen;
    choiceDist[i] = bestDist;
  }
  // Walk the choices into a symbol stream.
  const lit = [];
  const len = [];
  const dist = [];
  const litCounts = new Int32Array(288);
  const distCounts = new Int32Array(32);
  for (let i = 0; i < n;) {
    if (choiceLen[i] === 0) {
      lit.push(data[i]); len.push(0); dist.push(0);
      litCounts[data[i]]++;
      i++;
    } else {
      lit.push(0); len.push(choiceLen[i]); dist.push(choiceDist[i]);
      litCounts[LEN_SYM[choiceLen[i]]]++;
      distCounts[DIST_SYM[choiceDist[i]]]++;
      i += choiceLen[i];
    }
  }
  litCounts[256]++; // end-of-block
  return { lit, len, dist, litCounts, distCounts };
}

class BitWriter {
  constructor() {
    this.bytes = [];
    this.acc = 0;
    this.nbits = 0;
  }
  write(value, bits) {
    this.acc |= value << this.nbits;
    this.nbits += bits;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  finish() {
    if (this.nbits > 0) this.bytes.push(this.acc & 0xff);
    return Uint8Array.from(this.bytes);
  }
}

/** Writes one block's symbols (from symbol index `from` to `to`) with the given tables. */
function writeBlockSymbols(bw, parse, from, to, litCodes, litLen, distCodes, distLen) {
  for (let s = from; s < to; s++) {
    if (parse.len[s] === 0) {
      const b = parse.lit[s];
      bw.write(litCodes[b], litLen[b]);
    } else {
      const l = parse.len[s];
      const lsym = LEN_SYM[l];
      bw.write(litCodes[lsym], litLen[lsym]);
      const lextra = LENGTH_EXTRA[lsym - 257];
      if (lextra > 0) bw.write(l - LENGTH_BASE[lsym - 257], lextra);
      const d = parse.dist[s];
      const dsym = DIST_SYM[d];
      bw.write(distCodes[dsym], distLen[dsym]);
      const dextra = DIST_EXTRA[dsym];
      if (dextra > 0) bw.write(d - DIST_BASE[dsym], dextra);
    }
  }
  bw.write(litCodes[256], litLen[256]);
}

/** The dynamic-Huffman header for the given litlen/dist code lengths, written to bw. */
function writeDynamicHeader(bw, litLen, distLen) {
  let hlit = 288;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 32;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const all = [];
  for (let i = 0; i < hlit; i++) all.push(litLen[i]);
  for (let i = 0; i < hdist; i++) all.push(distLen[i]);
  // Run-length encode the lengths: symbols 0..15 literal, 16 = repeat previous 3..6,
  // 17 = repeat 0 for 3..10, 18 = repeat 0 for 11..138.
  const rle = []; // [symbol, extraValue, extraBits]
  for (let i = 0; i < all.length;) {
    const v = all[i];
    let run = 1;
    while (i + run < all.length && all[i + run] === v) run++;
    if (v === 0) {
      let left = run;
      while (left >= 11) {
        const take = Math.min(left, 138);
        rle.push([18, take - 11, 7]);
        left -= take;
      }
      if (left >= 3) { rle.push([17, left - 3, 3]); left = 0; }
      while (left-- > 0) rle.push([0, 0, 0]);
    } else {
      rle.push([v, 0, 0]);
      let left = run - 1;
      while (left >= 3) {
        const take = Math.min(left, 6);
        rle.push([16, take - 3, 2]);
        left -= take;
      }
      while (left-- > 0) rle.push([v, 0, 0]);
    }
    i += run;
  }
  const clenCounts = new Int32Array(19);
  for (const [sym] of rle) clenCounts[sym]++;
  const clenLen = huffmanLengths(clenCounts, 7);
  const clenCodes = canonicalCodes(clenLen);
  let hclen = 19;
  while (hclen > 4 && clenLen[CLEN_ORDER[hclen - 1]] === 0) hclen--;
  bw.write(hlit - 257, 5);
  bw.write(hdist - 1, 5);
  bw.write(hclen - 4, 4);
  for (let i = 0; i < hclen; i++) bw.write(clenLen[CLEN_ORDER[i]], 3);
  for (const [sym, extra, ebits] of rle) {
    bw.write(clenCodes[sym], clenLen[sym]);
    if (ebits > 0) bw.write(extra, ebits);
  }
}

/** Emits the parse as deflate blocks split every `splitBytes` of covered input (Infinity = one block). */
function emitDeflate(data, parse, splitBytes) {
  const bw = new BitWriter();
  const totalSyms = parse.lit.length;
  // Block boundaries at symbol indices.
  const bounds = [0];
  if (splitBytes !== Infinity) {
    let covered = 0;
    for (let s = 0; s < totalSyms; s++) {
      covered += parse.len[s] === 0 ? 1 : parse.len[s];
      if (covered >= splitBytes && s + 1 < totalSyms) {
        bounds.push(s + 1);
        covered = 0;
      }
    }
  }
  bounds.push(totalSyms);
  for (let b = 0; b + 1 < bounds.length; b++) {
    const from = bounds[b];
    const to = bounds[b + 1];
    const isLast = b + 2 === bounds.length;
    // Per-block counts and lengths.
    const litCounts = new Int32Array(288);
    const distCounts = new Int32Array(32);
    for (let s = from; s < to; s++) {
      if (parse.len[s] === 0) litCounts[parse.lit[s]]++;
      else {
        litCounts[LEN_SYM[parse.len[s]]]++;
        distCounts[DIST_SYM[parse.dist[s]]]++;
      }
    }
    litCounts[256]++;
    const litLen = huffmanLengths(litCounts, 15);
    const distLen = huffmanLengths(distCounts, 15);
    if (distCounts.every((c) => c === 0)) distLen[0] = 1; // a block with no matches still names one distance code
    const litCodes = canonicalCodes(litLen);
    const distCodes = canonicalCodes(distLen);
    bw.write(isLast ? 1 : 0, 1);
    bw.write(2, 2); // dynamic Huffman
    writeDynamicHeader(bw, litLen, distLen);
    writeBlockSymbols(bw, parse, from, to, litCodes, litLen, distCodes, distLen);
  }
  return bw.finish();
}

/** Emits the parse as one static-Huffman block. */
function emitStatic(parse) {
  const bw = new BitWriter();
  bw.write(1, 1);
  bw.write(1, 2);
  writeBlockSymbols(bw, parse, 0, parse.lit.length, canonicalCodes(STATIC_LITLEN), STATIC_LITLEN, canonicalCodes(STATIC_DIST), STATIC_DIST);
  return bw.finish();
}

/**
 * A zlib stream of `data` by optimal parsing: match finding once, then `iterations` rounds of
 * parse -> counts -> Huffman lengths. The best of {one dynamic block, split dynamic blocks,
 * one static block} wins. Verified by inflating before it is trusted.
 */
function optimalDeflate(data, iterations, maxChain) {
  const matches = findMatches(data, maxChain);
  let litLen = STATIC_LITLEN;
  let distLen = STATIC_DIST;
  let parse = null;
  for (let it = 0; it < iterations; it++) {
    parse = optimalParse(data, matches, litLen, distLen);
    litLen = huffmanLengths(parse.litCounts, 15);
    distLen = huffmanLengths(parse.distCounts, 15);
    if (parse.distCounts.every((c) => c === 0)) distLen[0] = 1;
  }
  // One last parse under the final lengths, so the emitted symbols match the tables' statistics.
  parse = optimalParse(data, matches, litLen, distLen);
  const candidates = [
    emitDeflate(data, parse, Infinity),
    emitStatic(parse),
  ];
  let best = candidates[0];
  for (const c of candidates) if (c.length < best.length) best = c;
  const out = new Uint8Array(2 + best.length + 4);
  out[0] = 0x78;
  out[1] = 0xda;
  out.set(best, 2);
  new DataView(out.buffer).setUint32(2 + best.length, adler32(data));
  // Trust nothing: the stream must inflate back to the exact input.
  const back = inflateSync(out, { maxOutputLength: data.length });
  if (back.length !== data.length) throw new Error('optimal deflate round-trip length');
  for (let i = 0; i < data.length; i++) if (back[i] !== data[i]) throw new Error('optimal deflate round-trip bytes');
  return out;
}

// ---------------------------------------------------------------- the squeeze
// Screening only ranks candidates — the winner is re-deflated at full strength afterwards —
// so a level-1 pass is plenty and several times faster than level 6.
const SCREEN = { level: 1, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };

// Brute-force filtering deflates five trials per row; worth it on small filtered data
// (palette screenshots, where it earns its keep), far too slow on multi-megabyte photo data.
const BRUTE_MAX = 4 << 20;

const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

/** The smallest stream for this filtered data: zlib level 9 (two strategies) vs the optimal parse. */
function bestStream(data, precomputed) {
  let best = null;
  const consider = (buf) => {
    const u = new Uint8Array(buf.buffer, buf.byteOffset, buf.length);
    if (best === null || u.length < best.length) best = u;
  };
  // The brute/cheap face-off already deflated this data at level 9 under the default
  // strategy; when that stream is handed over, do not pay for the same deflate twice.
  if (precomputed) consider(precomputed);
  else consider(deflateSync(data, { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY }));
  // A second level-9 pass under the filtered strategy earns little on very large data,
  // where each pass costs seconds; past 16 MiB the default strategy stands alone.
  if (data.length <= (16 << 20)) consider(deflateSync(data, { level: 9, memLevel: 9, strategy: constants.Z_FILTERED }));
  if (data.length <= (1 << 20)) consider(deflateSync(data, { level: 9, memLevel: 9, strategy: constants.Z_RLE }));
  // Fixed work budget by size: the optimal parse runs only up to 2 MiB of filtered data (past
  // that its match and parse tables alone would strain memory), and only when zlib already
  // compresses the data below a fifth of its size — that is where matches are plentiful and
  // choosing between them pays; on photo-like data zlib level 9 already wins and the parse
  // would be seconds spent for nothing. One cost-model refinement round, short match chain.
  if (data.length <= (2 << 20) && best.length * 5 < data.length) {
    const maxChain = data.length <= (1 << 20) ? 16 : 8;
    try {
      consider(optimalDeflate(data, 1, maxChain));
    } catch {
      // The zlib streams above stand.
    }
  }
  return best;
}

/** The smallest PNG of this image the trials find. */
function squeeze(rgba, width, height) {
  // Pick the form: every form weighed under the minimum-sum filter by the quick screen (forms
  // differ by bytes per pixel, so one representative choice ranks them reliably); palette forms
  // also get the unfiltered trial, under which their entry order matters most. The screen
  // filters and deflates only the first 512 rows — the same pixels for every form, so the
  // ranking stays comparable while the cost stops growing with image height.
  let bestForm = null;
  let bestFormBytes = Infinity;
  const screenRows = Math.min(height, 512);
  for (const form of formsOf(rgba)) {
    const formChoices = form.bpp === 1 ? [0, 'minsum'] : ['minsum'];
    for (const choice of formChoices) {
      const data = filtered(form.samples, width, height, form.bpp, choice, screenRows);
      const bytes = deflateSync(data, SCREEN).length + chunkBytes(form);
      if (bytes < bestFormBytes) { bestFormBytes = bytes; bestForm = form; }
    }
  }
  // Pick the filtered data: the winning form under the cheap filter choices (and brute force,
  // when the data is small enough), weighed by the quick screen; the best cheap data and the
  // brute data then face off at level 9, and the winner goes through the full deflate contest.
  // (Brute force optimises for a zlib cost model, which does not always agree with the optimal
  // parse, so both are kept in play when brute runs.)
  // Each choice costs a full filtering pass (the heuristics try all five filters per row),
  // so the choice list shrinks as the data grows: past 4 MiB the two choices that almost
  // never win there go, and past 16 MiB only fixed Paeth and the minimum-sum heuristic stay.
  const rawLen = height * (width * bestForm.bpp + 1);
  const cheapChoices = rawLen <= (4 << 20) ? [0, 1, 2, 3, 4, 'minsum', 'pairs']
    : rawLen <= (16 << 20) ? [0, 1, 2, 4, 'minsum']
    : [4, 'minsum'];
  let cheapData = null;
  let cheapBytes = Infinity;
  // Losing candidates' buffers are recycled as the next trial's scratch, so at most two
  // filtered buffers (the best so far and the scratch) are ever alive at once.
  let scratch = null;
  for (const choice of cheapChoices) {
    const data = filtered(bestForm.samples, width, height, bestForm.bpp, choice, height, scratch);
    const bytes = deflateSync(data, SCREEN).length;
    if (bytes < cheapBytes) { cheapBytes = bytes; cheapData = data; scratch = null; }
    else scratch = data;
  }
  let data = cheapData;
  let precomputed = null;
  // Brute force earns its keep only where the data already compresses hard (palette-like
  // screenshots): on photo-like data the per-row trials cost seconds and the face-off picks
  // the cheap data anyway. The level-1 screen ratio predicts that, so gate on it.
  if (cheapData.length <= BRUTE_MAX && cheapBytes * 4 < cheapData.length) {
    const bruteData = filtered(bestForm.samples, width, height, bestForm.bpp, 'brute');
    const zCheap = deflateSync(cheapData, { level: 9, memLevel: 9 });
    const zBrute = deflateSync(bruteData, { level: 9, memLevel: 9 });
    if (zBrute.length < zCheap.length) { data = bruteData; precomputed = zBrute; }
    else precomputed = zCheap;
  }
  const idat = bestStream(data, precomputed);
  return writePng(width, height, bestForm.colourType, bestForm.plte, bestForm.trns, idat);
}

// ---------------------------------------------------------------- main
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  mkdirSync(join(O, id), { recursive: true });
  const inPath = join(I, id, 'image.png');
  const outPath = join(O, id, 'image.png');
  try {
    const image = readPng(new Uint8Array(readFileSync(inPath)));
    writeFileSync(outPath, squeeze(image.rgba, image.width, image.height));
  } catch {
    // Never leave an instance unanswered: the stored input is itself a readable PNG.
    copyFileSync(inPath, outPath);
  }
}
