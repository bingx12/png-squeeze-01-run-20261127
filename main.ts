// png-squeeze-01: lossless PNG re-encoder.
// Reads 8 screenshots (1280x720 RGBA) from /input/<id>/image.png and writes the
// smallest lossless PNG it can for each to /output/<id>/image.png.
// Method: per-instance colour-type reduction (palette / grey / grey+alpha / RGB /
// RGBA, with a tRNS key when one transparent value fits), per-row filter choice
// (fixed None or minimum-sum adaptive), and a zopfli-style optimal-parsing
// DEFLATE (hash-chain LZ77 with sublen breakpoints, shortest-path parse,
// length-limited Huffman, adaptive block splitting). Work is budgeted by fixed
// iteration counts and fixed candidate sets, never by the clock; the program is
// deterministic and reads nothing outside /bot, /input, /output and /tmp.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------- PNG codec ----------

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const READABLE_CHUNKS = ['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND'];

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function adler32(bytes: Uint8Array): number {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function ihdrOf(width: number, height: number, colourType: number): Uint8Array {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

function pngOf(chunks: Array<[string, Uint8Array]>): Uint8Array {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

type Decoded = { ok: true; width: number; height: number; rgba: Uint8Array } | { ok: false; why: string };

function decodePng(bytes: Uint8Array): Decoded {
  const fail = (why: string): Decoded => ({ ok: false, why });
  if (!(bytes instanceof Uint8Array)) return fail('it is not bytes');
  if (bytes.length < SIGNATURE.length || SIGNATURE.some((b, i) => bytes[i] !== b)) return fail('it does not start with the PNG signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = SIGNATURE.length;
  let width = 0, height = 0, colourType = -1;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let idatDone = false;
  let ended = false;
  let seenHeader = false;
  while (at < bytes.length) {
    if (ended) return fail('it holds bytes after IEND');
    if (at + 12 > bytes.length) return fail('a chunk is cut short');
    const len = view.getUint32(at);
    if (len > 0x7fffffff || at + 12 + len > bytes.length) return fail('a chunk claims bytes the file does not hold');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (!/^[A-Za-z]{4}$/.test(type)) return fail('a chunk has no chunk type');
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) return fail(`the ${type} chunk fails its CRC`);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (!READABLE_CHUNKS.includes(type)) return fail(`it holds a ${type} chunk, and only ${READABLE_CHUNKS.join(', ')} are read`);
    if (!seenHeader && type !== 'IHDR') return fail('its first chunk is not IHDR');
    if (type !== 'IDAT' && idat.length > 0) idatDone = true;
    if (type === 'IHDR') {
      if (seenHeader) return fail('it holds IHDR twice');
      if (len !== 13) return fail('its IHDR is not 13 bytes');
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      width = dv.getUint32(0); height = dv.getUint32(4);
      const depth = data[8]; colourType = data[9];
      if (width === 0 || height === 0) return fail('its width or height is 0');
      if (depth !== 8) return fail('its bit depth is not 8');
      if (!(colourType in CHANNELS)) return fail('its colour type is not 0, 2, 3, 4 or 6');
      if (data[10] !== 0 || data[11] !== 0) return fail('its compression or filter method is not 0');
      if (data[12] !== 0) return fail('it is interlaced');
      seenHeader = true;
    } else if (type === 'PLTE') {
      if (palette !== null) return fail('it holds PLTE twice');
      if (colourType !== 3) return fail('it holds PLTE with a colour type other than 3');
      if (idat.length > 0) return fail('its PLTE follows IDAT');
      if (len === 0 || len % 3 !== 0 || len > 768) return fail('its PLTE is not 1 to 256 entries');
      palette = data;
    } else if (type === 'tRNS') {
      if (trns !== null) return fail('it holds tRNS twice');
      if (idat.length > 0) return fail('its tRNS follows IDAT');
      if (colourType === 3) {
        if (palette === null) return fail('its tRNS comes before PLTE');
        if (len > palette.length / 3) return fail('its tRNS holds more entries than its palette');
      } else if (colourType === 0 || colourType === 2) {
        if (len !== (colourType === 0 ? 2 : 6)) return fail('its tRNS is the wrong size');
        for (let i = 0; i < len; i += 2) if (data[i] !== 0) return fail('its tRNS names a sample over 255');
      } else return fail('it holds tRNS with an unsupported colour type');
      trns = data;
    } else if (type === 'IDAT') {
      if (idatDone) return fail('its IDAT chunks are not in a row');
      if (colourType === 3 && palette === null) return fail('its IDAT comes before PLTE');
      idat.push(data);
    } else {
      if (len !== 0) return fail('its IEND is not empty');
      ended = true;
    }
  }
  if (!ended) return fail('it has no IEND');
  if (idat.length === 0) return fail('it has no IDAT');
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  let raw: Uint8Array;
  try {
    raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  } catch (err) {
    return fail(`its IDAT data is not one whole zlib stream (${String(err && (err as Error).message).split('\n')[0]})`);
  }
  if (raw.length !== expected) return fail(`its IDAT inflates to ${raw.length} bytes, not ${expected}`);
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) return fail(`row ${y} has filter type ${ft}`);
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
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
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
  } else {
    const entries = (palette as Uint8Array).length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = (palette as Uint8Array)[e * 3];
      lut[e * 4 + 1] = (palette as Uint8Array)[e * 3 + 1];
      lut[e * 4 + 2] = (palette as Uint8Array)[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) return fail(`pixel ${i} names palette entry ${e} of ${entries}`);
      rgba[d] = lut[e * 4]; rgba[d + 1] = lut[e * 4 + 1]; rgba[d + 2] = lut[e * 4 + 2]; rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { ok: true, width, height, rgba };
}

// One row filtered by `type` into out (stride bytes). bpp is a pixel's bytes.
function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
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

// Sum of a filtered row's bytes read as signed (-128..127), absolute.
function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) { const v = row[i]; s += v < 128 ? v : 256 - v; }
  return s;
}

// ---------- image analysis and forms ----------

type Colour = { rgba: [number, number, number, number]; word: number; count: number };
type Form = {
  colourType: number; bpp: number; samples: Uint8Array;
  plte: Uint8Array | null; trns: Uint8Array | null;
};

// What the image holds: opaque, grey, and its colours when at most 256.
function analyse(rgba: Uint8Array): { opaque: boolean; grey: boolean; colours: Colour[] | null } {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true, grey = true;
  const counts = new Map<number, number>();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  if (many) return { opaque, grey, colours: null };
  const colours: Colour[] = [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]] as [number, number, number, number], word: c, count: counts.get(c) as number };
  });
  return { opaque, grey, colours };
}

// The one fully transparent value the image may key by tRNS instead of an
// alpha channel: every non-opaque pixel is that exact value at alpha 0, and no
// opaque pixel has that value. Null when there is none.
function transparentKey(rgba: Uint8Array, grey: boolean): number | null {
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

function samplesOf(rgba: Uint8Array, ct: number): Uint8Array {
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

// Palette entries in trial order: transparent ones first (by alpha), then by
// `order` ('count' = most frequent first, 'luminance' = darkest first).
function paletteOrder(colours: Colour[], order: string): Colour[] {
  const lum = (c: Colour) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

function paletteForm(rgba: Uint8Array, colours: Colour[], order: string): Form {
  const entries = paletteOrder(colours, order);
  const index = new Map<number, number>(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]) as number;
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

// The forms an image can be written in, each with the filter choices it is
// screened with. A palette image that is not grey is only tried as a palette:
// it holds in a third of the bytes of RGB or less.
function formsOf(rgba: Uint8Array): Form[] {
  const { opaque, grey, colours } = analyse(rgba);
  const forms: Form[] = [];
  if (colours !== null) {
    forms.push(paletteForm(rgba, colours, 'count'));
    forms.push(paletteForm(rgba, colours, 'luminance'));
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct: number;
  let trns: Uint8Array | null = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct] as number;
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns });
  return forms;
}

// ---------- filtering ----------

// Fewest-distinct-pairs cost: how many distinct pairs of neighbouring bytes
// a filtered row holds (seen[] stamped per row).
function pairsOf(row: Uint8Array, seen: Uint32Array, stamp: number): number {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
  }
  return n;
}

// The image's filtered data for one form under one filter choice: a fixed type
// (0..4) for every row, or 'minsum' (each row the type whose filtered bytes
// have the least signed sum) or 'pairs' (each row the type with the fewest
// distinct neighbouring byte pairs), the lower type on a tie.
function filteredData(samples: Uint8Array, width: number, height: number, bpp: number, choice: number | 'minsum' | 'pairs'): Uint8Array {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (choice === 'minsum' || choice === 'pairs') {
      let type = 0, best = Infinity;
      for (let t = 0; t < 5; t++) {
        filterRow(t, cur, prev, bpp, trial[t]);
        const s = choice === 'minsum' ? signedSum(trial[t]) : pairsOf(trial[t], seen, ++stamp);
        if (s < best) { best = s; type = t; }
      }
      raw[at] = type;
      raw.set(trial[type], at + 1);
    } else {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
    }
  }
  return raw;
}

// Bytes a form's PLTE and tRNS chunks take in its file.
function chunkBytes(form: Form): number {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

// Screen the forms: each form tried unfiltered and minimum-sum, the smallest by
// zlib level 6 (plus its PLTE/tRNS chunks) wins. Returns the winning form and
// its filtered data.
function screenForm(rgba: Uint8Array, width: number, height: number): { form: Form; data: Uint8Array } {
  let best: { form: Form; data: Uint8Array; bytes: number } | null = null;
  for (const form of formsOf(rgba)) {
    // A palette's indices are one byte a pixel; only None and minimum-sum are
    // screened for it. Channel forms also try the fewest-pairs filter.
    const choices: Array<number | 'minsum' | 'pairs'> = form.colourType === 3 ? [0, 'minsum'] : [0, 'minsum', 'pairs'];
    for (const choice of choices) {
      const data = filteredData(form.samples, width, height, form.bpp, choice);
      const bytes = deflateSync(data, { level: 6, memLevel: 8 }).length + chunkBytes(form);
      if (best === null || bytes < best.bytes) best = { form, data, bytes };
    }
  }
  return { form: (best as { form: Form; data: Uint8Array }).form, data: (best as { form: Form; data: Uint8Array }).data };
}

// ---------- optimal-parsing DEFLATE ----------
// zopfli-style: hash-chain LZ77 with sublen (Pareto) breakpoints, shortest-path
// parse over the breakpoints, length-limited Huffman, dynamic/fixed blocks,
// adaptive block splitting. Fixed work: one matcher pass, one greedy pass for
// the initial cost model, one optimal-parse pass, one greedy block split.

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

function lenSym(len: number): number {
  let lo = 0, hi = 28;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (LEN_BASE[mid] <= len) lo = mid; else hi = mid - 1; }
  return 257 + lo;
}
function distSym(d: number): number {
  let lo = 0, hi = 29;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (DIST_BASE[mid] <= d) lo = mid; else hi = mid - 1; }
  return lo;
}

const FIXED_LIT_LEN = (() => {
  const a = new Uint8Array(288);
  for (let i = 0; i < 288; i++) a[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
  return a;
})();

// Length-limited Huffman lengths from frequencies. Heap-built; if any length
// exceeds maxBits, halve all frequencies (floor 1) and rebuild — terminates at
// near-uniform frequencies, where the max length is ~ceil(log2(n)) <= maxBits.
function huffmanLengths(freq: Int32Array | Uint8Array, maxBits: number): Uint8Array {
  const n = freq.length;
  const work = new Int32Array(n);
  let cur: Int32Array | Uint8Array = freq;
  for (;;) {
    work.set(cur as Int32Array);
    const len = huffmanLengthsOnce(work);
    let mx = 0;
    for (let i = 0; i < n; i++) if (len[i] > mx) mx = len[i];
    if (mx <= maxBits) return len;
    for (let i = 0; i < n; i++) if (work[i] > 1) work[i] >>= 1;
    cur = work;
  }
}

function huffmanLengthsOnce(freq: Int32Array): Uint8Array {
  const n = freq.length;
  const len = new Uint8Array(n);
  const syms: number[] = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) return len;
  if (syms.length === 1) { len[syms[0]] = 1; return len; }
  const heapF: number[] = [], heapS: number[] = [];
  const left = new Int32Array(2 * n), right = new Int32Array(2 * n);
  const push = (f: number, s: number) => {
    heapF.push(f); heapS.push(s);
    let i = heapF.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heapF[p] <= heapF[i]) break;
      const tf = heapF[p]; heapF[p] = heapF[i]; heapF[i] = tf;
      const ts = heapS[p]; heapS[p] = heapS[i]; heapS[i] = ts;
      i = p;
    }
  };
  const pop = (): [number, number] => {
    const f = heapF[0], s = heapS[0];
    const lf = heapF.pop() as number, ls = heapS.pop() as number;
    if (heapF.length > 0) {
      heapF[0] = lf; heapS[0] = ls;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1, r = l + 1;
        let m = i;
        if (l < heapF.length && heapF[l] < heapF[m]) m = l;
        if (r < heapF.length && heapF[r] < heapF[m]) m = r;
        if (m === i) break;
        const tf = heapF[m]; heapF[m] = heapF[i]; heapF[i] = tf;
        const ts = heapS[m]; heapS[m] = heapS[i]; heapS[i] = ts;
        i = m;
      }
    }
    return [f, s];
  };
  for (const s of syms) push(freq[s], s);
  let next = n;
  while (heapF.length > 1) {
    const [f1, s1] = pop();
    const [f2, s2] = pop();
    left[next] = s1; right[next] = s2;
    push(f1 + f2, next++);
  }
  const root = heapS[0];
  const stack: Array<[number, number]> = [[root, 0]];
  while (stack.length > 0) {
    const [node, d] = stack.pop() as [number, number];
    if (node < n) len[node] = d;
    else { stack.push([left[node], d + 1]); stack.push([right[node], d + 1]); }
  }
  return len;
}

// Canonical Huffman codes (bit-reversed for DEFLATE's LSB-first packing).
function canonicalCodes(len: Uint8Array): Uint32Array {
  const n = len.length;
  const blCount = new Int32Array(16);
  for (let i = 0; i < n; i++) if (len[i]) blCount[len[i]]++;
  let code = 0;
  const nextCode = new Int32Array(16);
  for (let b = 1; b < 16; b++) { code = (code + blCount[b - 1]) << 1; nextCode[b] = code; }
  const codes = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    const l = len[i];
    if (l === 0) continue;
    const c = nextCode[l]++;
    let r = 0;
    for (let j = 0; j < l; j++) r = (r << 1) | ((c >>> j) & 1);
    codes[i] = r;
  }
  return codes;
}

class BitWriter {
  buf: Uint8Array;
  pos = 0;
  bit = 0;
  constructor(cap: number) { this.buf = new Uint8Array(cap); }
  put(v: number, nbits: number): void {
    let val = v >>> 0;
    let nb = nbits;
    while (nb > 0) {
      const take = Math.min(nb, 8 - this.bit);
      this.buf[this.pos] |= ((val & ((1 << take) - 1)) << this.bit) & 0xff;
      this.bit += take;
      val >>>= take;
      nb -= take;
      if (this.bit === 8) { this.pos++; this.bit = 0; }
    }
  }
  bits(): number { return this.pos * 8 + this.bit; }
  bytes(): Uint8Array { return this.buf.subarray(0, this.pos + (this.bit > 0 ? 1 : 0)); }
}

function costTable(lenArr: Uint8Array): Int32Array {
  const c = new Int32Array(lenArr.length);
  for (let i = 0; i < lenArr.length; i++) c[i] = lenArr[i] * 256;
  return c;
}

// ---------- LZ77 matcher ----------
// Per position: sublen breakpoints (len, dist) sorted by len ascending with
// dist ascending: for lengths in (prevLen, len] the minimum distance is dist.
// Max 4 breakpoints per position.
const MAXBP = 4;
const _candLen = new Uint16Array(24), _candDist = new Uint16Array(24);

type Matches = {
  lenA: Uint16Array; distA: Uint16Array; lenB: Uint16Array; distB: Uint16Array;
  bpCount: Uint8Array; bpLen: Uint16Array; bpDist: Uint16Array;
};

function matchAll(data: Uint8Array, maxChain: number, niceLen: number, rowStride: number): Matches {
  const n = data.length;
  const HSIZE = 1 << 16;
  const head = new Int32Array(HSIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const lenA = new Uint16Array(n), distA = new Uint16Array(n);
  const lenB = new Uint16Array(n), distB = new Uint16Array(n);
  const bpCount = new Uint8Array(n);
  const bpLen = new Uint16Array(n * MAXBP), bpDist = new Uint16Array(n * MAXBP);
  const MAX_DIST = 32768, MAX_MATCH = 258;
  for (let i = 0; i + 3 <= n; i++) {
    const h = ((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & (HSIZE - 1);
    let cur = head[h];
    head[h] = i;
    prev[i] = cur;
    const maxLen = Math.min(MAX_MATCH, n - i);
    let ncand = 0;
    let bestLen = 2;
    // Hash chain (increasing distance); once dist exceeds MAX_DIST every later
    // candidate is farther still, so the walk ends.
    let chain = 0;
    while (cur >= 0 && chain < maxChain) {
      const dist = i - cur;
      if (dist > MAX_DIST) break;
      let m = 0;
      if (bestLen < 3 || data[cur + bestLen] === data[i + bestLen]) {
        while (m < maxLen && data[cur + m] === data[i + m]) m++;
      }
      if (m >= 3) {
        let dominated = false;
        for (let k = 0; k < ncand; k++) if (_candLen[k] >= m && _candDist[k] <= dist) { dominated = true; break; }
        if (!dominated) {
          let w = 0;
          for (let k = 0; k < ncand; k++) {
            if (!(_candLen[k] <= m && _candDist[k] >= dist)) { _candLen[w] = _candLen[k]; _candDist[w] = _candDist[k]; w++; }
          }
          ncand = w;
          _candLen[ncand] = m; _candDist[ncand] = dist; ncand++;
          if (m > bestLen) bestLen = m;
          if (m >= niceLen) break;
        }
      }
      cur = prev[cur];
      chain++;
    }
    // Row-stride candidates (increasing distance); force a full compare: a
    // stride match may be nearer than a far long match.
    if (rowStride > 0 && bestLen < niceLen) {
      for (let k = 1; k <= 8; k++) {
        const j = i - k * rowStride;
        if (j < 0) break;
        const dist = i - j;
        if (dist > MAX_DIST) break;
        if (data[j] === data[i] && data[j + 1] === data[i + 1] && data[j + 2] === data[i + 2]) {
          let m = 0;
          while (m < maxLen && data[j + m] === data[i + m]) m++;
          if (m >= 3) {
            let dominated = false;
            for (let kk = 0; kk < ncand; kk++) if (_candLen[kk] >= m && _candDist[kk] <= dist) { dominated = true; break; }
            if (!dominated) {
              let w = 0;
              for (let kk = 0; kk < ncand; kk++) {
                if (!(_candLen[kk] <= m && _candDist[kk] >= dist)) { _candLen[w] = _candLen[kk]; _candDist[w] = _candDist[kk]; w++; }
              }
              ncand = w;
              _candLen[ncand] = m; _candDist[ncand] = dist; ncand++;
              if (m > bestLen) bestLen = m;
              if (m >= niceLen) break;
            }
          }
        }
      }
    }
    if (ncand === 0) continue;
    // Breakpoints: sort by len descending, sweep keeping the minimum distance;
    // a candidate is a breakpoint when it improves the min distance.
    for (let a = 1; a < ncand; a++) {
      const L = _candLen[a], D = _candDist[a];
      let b = a - 1;
      while (b >= 0 && _candLen[b] < L) { _candLen[b + 1] = _candLen[b]; _candDist[b + 1] = _candDist[b]; b--; }
      _candLen[b + 1] = L; _candDist[b + 1] = D;
    }
    let nbp = 0;
    let minDist = Infinity;
    for (let a = 0; a < ncand; a++) {
      const L = _candLen[a], D = _candDist[a];
      if (D < minDist) { minDist = D; _candLen[nbp] = L; _candDist[nbp] = D; nbp++; }
    }
    // nbp entries are descending len; reverse to ascending, compact to MAXBP
    // keeping first, last and evenly spaced intermediates.
    for (let a = 0, b = nbp - 1; a < b; a++, b--) {
      const L = _candLen[a]; _candLen[a] = _candLen[b]; _candLen[b] = L;
      const D = _candDist[a]; _candDist[a] = _candDist[b]; _candDist[b] = D;
    }
    let kept = nbp;
    if (nbp > MAXBP) {
      const tmpL = new Uint16Array(MAXBP), tmpD = new Uint16Array(MAXBP);
      tmpL[0] = _candLen[0]; tmpD[0] = _candDist[0];
      for (let t = 1; t < MAXBP - 1; t++) {
        const idx = Math.round((t * (nbp - 1)) / (MAXBP - 1));
        tmpL[t] = _candLen[idx]; tmpD[t] = _candDist[idx];
      }
      tmpL[MAXBP - 1] = _candLen[nbp - 1]; tmpD[MAXBP - 1] = _candDist[nbp - 1];
      for (let t = 0; t < MAXBP; t++) { _candLen[t] = tmpL[t]; _candDist[t] = tmpD[t]; }
      kept = MAXBP;
    }
    const base = i * MAXBP;
    bpCount[i] = kept;
    for (let k = 0; k < kept; k++) { bpLen[base + k] = _candLen[k]; bpDist[base + k] = _candDist[k]; }
    lenA[i] = _candLen[kept - 1]; distA[i] = _candDist[kept - 1];
    lenB[i] = _candLen[0]; distB[i] = _candDist[0];
  }
  return { lenA, distA, lenB, distB, bpCount, bpLen, bpDist };
}

// ---------- parses ----------

type Tokens = { toks: number[]; dists: number[] };

function parseGreedy(data: Uint8Array, m: Matches): Tokens {
  const n = data.length;
  const toks: number[] = [], dists: number[] = [];
  let i = 0;
  while (i < n) {
    const bestLen = m.lenA[i];
    if (bestLen >= 3 && i + 1 < n && m.lenA[i + 1] > bestLen) { toks.push(data[i]); dists.push(0); i++; continue; }
    if (bestLen >= 3) { toks.push(-bestLen); dists.push(m.distA[i]); i += bestLen; }
    else { toks.push(data[i]); dists.push(0); i++; }
  }
  toks.push(256); dists.push(0);
  return { toks, dists };
}

// Trial lengths: small lengths plus each length-code's base length plus 258.
const TRIAL_LENS = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];

function parseDP(data: Uint8Array, m: Matches, litCost: Int32Array, lenCost: Int32Array, distCost: Int32Array): Tokens {
  const n = data.length;
  const INF = 1e18;
  const dp = new Float64Array(n + 1).fill(INF);
  const prevPos = new Int32Array(n + 1);
  const tokLen = new Uint16Array(n + 1);
  const tokDist = new Uint16Array(n + 1);
  dp[0] = 0;
  for (let i = 0; i < n; i++) {
    const base = dp[i];
    if (base === INF) continue;
    // Literal.
    const lc = base + litCost[data[i]];
    if (lc < dp[i + 1]) { dp[i + 1] = lc; prevPos[i + 1] = i; tokLen[i + 1] = 0; tokDist[i + 1] = 0; }
    const nbp = m.bpCount[i];
    if (nbp === 0) continue;
    const baseBp = i * MAXBP;
    let prevLen = 2;
    for (let b = 0; b < nbp; b++) {
      const ml = m.bpLen[baseBp + b];
      const md = m.bpDist[baseBp + b];
      const ds = distSym(md);
      const dcost = distCost[ds] + DIST_EXTRA[ds] * 256;
      let lastTried = prevLen;
      for (let t = 0; t < TRIAL_LENS.length; t++) {
        const L = TRIAL_LENS[t];
        if (L <= prevLen) continue;
        if (L > ml) break;
        lastTried = L;
        const ls = lenSym(L);
        const cost = base + lenCost[ls] + LEN_EXTRA[ls - 257] * 256 + dcost;
        const j = i + L;
        if (cost < dp[j]) { dp[j] = cost; prevPos[j] = i; tokLen[j] = L; tokDist[j] = md; }
      }
      if (ml !== lastTried) {
        const ls = lenSym(ml);
        const cost = base + lenCost[ls] + LEN_EXTRA[ls - 257] * 256 + dcost;
        const j = i + ml;
        if (cost < dp[j]) { dp[j] = cost; prevPos[j] = i; tokLen[j] = ml; tokDist[j] = md; }
      }
      prevLen = ml;
    }
  }
  const toks: number[] = [], dists: number[] = [];
  let j = n;
  while (j > 0) {
    const p = prevPos[j], L = tokLen[j];
    if (L === 0) { toks.push(data[p]); dists.push(0); }
    else { toks.push(-L); dists.push(tokDist[j]); }
    j = p;
  }
  toks.reverse(); dists.reverse();
  toks.push(256); dists.push(0);
  return { toks, dists };
}

function tokenFreqs(toks: number[], dists: number[]): { lf: Int32Array; df: Int32Array } {
  const lf = new Int32Array(288), df = new Int32Array(30);
  for (let k = 0; k < toks.length; k++) {
    const t = toks[k];
    if (t >= 0) lf[t]++;
    else { lf[lenSym(-t)]++; df[distSym(dists[k])]++; }
  }
  return { lf, df };
}

// ---------- block emission ----------

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// The dynamic header's parts (RLE sequence + code-length code), shared by the
// emitter and the block-split cost model so both agree on the header's cost.
function dynamicHeaderParts(litLen: Uint8Array, distLen: Uint8Array): {
  seq: Array<[number, number, number]>; clLen: Uint8Array; clCode: Uint32Array;
  hlitN: number; hdistN: number; hclen: number; bits: number;
} {
  let hlit = 29; while (hlit > 0 && litLen[256 + hlit] === 0) hlit--;
  let hdist = 29; while (hdist > 0 && distLen[hdist] === 0) hdist--;
  const hlitN = 257 + hlit, hdistN = 1 + hdist;
  const all = new Uint8Array(hlitN + hdistN);
  all.set(litLen.subarray(0, hlitN), 0);
  all.set(distLen.subarray(0, hdistN), hlitN);
  const seq: Array<[number, number, number]> = [];
  let k = 0;
  while (k < all.length) {
    const v = all[k];
    let run = 1;
    while (k + run < all.length && all[k + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const t = Math.min(r, 138); seq.push([18, t - 11, 7]); r -= t; }
      if (r >= 3) { seq.push([17, r - 3, 3]); r = 0; }
      while (r > 0) { seq.push([0, 0, 0]); r--; }
    } else {
      seq.push([v, 0, 0]);
      let r = run - 1;
      while (r >= 3) { const t = Math.min(r, 6); seq.push([16, t - 3, 2]); r -= t; }
      while (r > 0) { seq.push([v, 0, 0]); r--; }
    }
    k += run;
  }
  const clf = new Int32Array(19);
  for (const [s] of seq) clf[s]++;
  const clLen = huffmanLengths(clf, 7);
  let nz = 0; for (let i = 0; i < 19; i++) if (clLen[i]) nz++;
  if (nz === 0) { clLen[0] = 1; clLen[1] = 1; }
  else if (nz === 1) { for (let i = 0; i < 19; i++) if (!clLen[i]) { clLen[i] = 1; break; } }
  const clCode = canonicalCodes(clLen);
  let hclen = 19; while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  let bits = 5 + 5 + 4 + 3 * hclen;
  for (const [s, , eb] of seq) bits += clLen[s] + eb;
  return { seq, clLen, clCode, hlitN, hdistN, hclen, bits };
}

function emitDynamicHeader(w: BitWriter, p: ReturnType<typeof dynamicHeaderParts>): void {
  w.put(p.hlitN - 257, 5);
  w.put(p.hdistN - 1, 5);
  w.put(p.hclen - 4, 4);
  for (let i = 0; i < p.hclen; i++) w.put(p.clLen[CL_ORDER[i]], 3);
  for (const [s, e, eb] of p.seq) { w.put(p.clCode[s], p.clLen[s]); if (eb) w.put(e, eb); }
}

function emitTokens(w: BitWriter, toks: number[], dists: number[], litLen: Uint8Array, distLen: Uint8Array): void {
  const litCode = canonicalCodes(litLen), distCode = canonicalCodes(distLen);
  for (let k = 0; k < toks.length; k++) {
    const t = toks[k];
    if (t >= 0) w.put(litCode[t], litLen[t]);
    else {
      const L = -t, ls = lenSym(L);
      w.put(litCode[ls], litLen[ls]);
      if (LEN_EXTRA[ls - 257]) w.put(L - LEN_BASE[ls - 257], LEN_EXTRA[ls - 257]);
      const d = dists[k], ds = distSym(d);
      w.put(distCode[ds], distLen[ds]);
      if (DIST_EXTRA[ds]) w.put(d - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
}

function emitFixed(w: BitWriter, toks: number[], dists: number[]): void {
  const litCode = canonicalCodes(FIXED_LIT_LEN);
  const distCode = canonicalCodes(new Uint8Array(30).fill(5));
  for (let k = 0; k < toks.length; k++) {
    const t = toks[k];
    if (t >= 0) w.put(litCode[t], FIXED_LIT_LEN[t]);
    else {
      const L = -t, ls = lenSym(L);
      w.put(litCode[ls], FIXED_LIT_LEN[ls]);
      if (LEN_EXTRA[ls - 257]) w.put(L - LEN_BASE[ls - 257], LEN_EXTRA[ls - 257]);
      const d = dists[k], ds = distSym(d);
      w.put(distCode[ds], 5);
      if (DIST_EXTRA[ds]) w.put(d - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
}

// Exact bit cost of encoding tokens [a, b) as one block (dynamic or fixed,
// whichever is smaller), including its end-of-block symbol and header.
function blockCost(toks: number[], dists: number[], a: number, b: number): number {
  const lf = new Int32Array(288), df = new Int32Array(30);
  let extra = 0, fixBits = 0;
  for (let k = a; k < b; k++) {
    const t = toks[k];
    if (t >= 0) { lf[t]++; fixBits += FIXED_LIT_LEN[t]; }
    else {
      const L = -t, ls = lenSym(L);
      lf[ls]++; extra += LEN_EXTRA[ls - 257]; fixBits += FIXED_LIT_LEN[ls];
      const ds = distSym(dists[k]);
      df[ds]++; extra += DIST_EXTRA[ds]; fixBits += 5;
    }
  }
  if (b === 0 || toks[b - 1] !== 256) lf[256]++;
  fixBits += FIXED_LIT_LEN[256];
  const litLen = huffmanLengths(lf, 15);
  const distLen = huffmanLengths(df, 15);
  let dynBits = extra + dynamicHeaderParts(litLen, distLen).bits;
  for (let s = 0; s < 288; s++) dynBits += lf[s] * litLen[s];
  for (let s = 0; s < 30; s++) dynBits += df[s] * distLen[s];
  return Math.min(3 + dynBits, 3 + extra + fixBits);
}

// Greedy adaptive splitting: repeatedly split the block whose split saves the
// most bits (tried at 1/4, 1/2 and 3/4 of its token range), until no split
// saves anything or maxBlocks is reached. Kept deliberately cheap: the split
// search is O(blocks x fractions x tokens), so a fine search costs more time
// on token-heavy instances than the bytes it saves.
function splitBlocks(toks: number[], dists: number[], maxBlocks: number): Array<[number, number]> {
  const T = toks.length;
  const ranges: Array<[number, number]> = [[0, T]];
  const costs = [blockCost(toks, dists, 0, T)];
  while (ranges.length < maxBlocks) {
    let bestGain = 0, bestBi = -1, bestMid = -1;
    for (let bi = 0; bi < ranges.length; bi++) {
      const [a, b] = ranges[bi];
      if (b - a < 256) continue;
      for (const f of [1, 2, 3]) {
        const mid = a + (((b - a) * f) >> 2);
        if (mid <= a + 64 || mid >= b - 64) continue;
        const sum = blockCost(toks, dists, a, mid) + blockCost(toks, dists, mid, b);
        const gain = costs[bi] - sum;
        if (gain > bestGain) { bestGain = gain; bestBi = bi; bestMid = mid; }
      }
    }
    if (bestGain <= 0) break;
    const [a, b] = ranges[bestBi];
    ranges.splice(bestBi, 1, [a, bestMid], [bestMid, b]);
    costs.splice(bestBi, 1, blockCost(toks, dists, a, bestMid), blockCost(toks, dists, bestMid, b));
  }
  return ranges;
}

// ---------- top-level DEFLATE ----------

const MAX_CHAIN = 64;
const NICE_LEN = 258;
const MAX_BLOCKS = 8;

function deflateOptimal(data: Uint8Array, rowStride: number): Uint8Array {
  const n = data.length;
  if (n === 0) {
    const w = new BitWriter(8);
    w.put(1, 1); w.put(1, 2); w.put(0, 7);
    const body = w.bytes();
    const out = new Uint8Array(2 + body.length + 4);
    out[0] = 0x78; out[1] = 0x9c;
    out.set(body, 2);
    new DataView(out.buffer).setUint32(2 + body.length, adler32(data));
    return out;
  }
  const m = matchAll(data, MAX_CHAIN, NICE_LEN, rowStride);
  // Initial cost model from a greedy parse (one pass, no DP).
  const g = parseGreedy(data, m);
  const gf = tokenFreqs(g.toks, g.dists);
  let litLen = huffmanLengths(gf.lf, 15);
  let distLen = huffmanLengths(gf.df, 15);
  // One optimal-parse pass with that cost model.
  const litCost = costTable(litLen), lenCost = costTable(litLen), distCost = costTable(distLen);
  const { toks, dists } = parseDP(data, m, litCost, lenCost, distCost);
  // Adaptive block splitting; every block ends with the end-of-block symbol.
  const ranges = splitBlocks(toks, dists, MAX_BLOCKS);
  const blocks = ranges.map(([a, b]) => ({ toks: toks.slice(a, b), dists: dists.slice(a, b) }));
  for (let b = 0; b < blocks.length - 1; b++) { blocks[b].toks.push(256); blocks[b].dists.push(0); }
  const last = blocks[blocks.length - 1];
  if (last.toks[last.toks.length - 1] !== 256) { last.toks.push(256); last.dists.push(0); }
  const cap = n + 65536;
  const w = new BitWriter(cap);
  for (let b = 0; b < blocks.length; b++) {
    const blk = blocks[b];
    const isFinal = b === blocks.length - 1;
    const { lf: blf, df: bdf } = tokenFreqs(blk.toks, blk.dists);
    if (blf[256] === 0) blf[256] = 1;
    const blitLen = huffmanLengths(blf, 15);
    const bdistLen = huffmanLengths(bdf, 15);
    const wDyn = new BitWriter(cap);
    emitDynamicHeader(wDyn, dynamicHeaderParts(blitLen, bdistLen));
    emitTokens(wDyn, blk.toks, blk.dists, blitLen, bdistLen);
    const wFix = new BitWriter(cap);
    emitFixed(wFix, blk.toks, blk.dists);
    if (wDyn.bits() <= wFix.bits()) {
      w.put(isFinal ? 1 : 0, 1); w.put(2, 2);
      emitDynamicHeader(w, dynamicHeaderParts(blitLen, bdistLen));
      emitTokens(w, blk.toks, blk.dists, blitLen, bdistLen);
    } else {
      w.put(isFinal ? 1 : 0, 1); w.put(1, 2);
      emitFixed(w, blk.toks, blk.dists);
    }
  }
  const body = w.bytes();
  const out = new Uint8Array(2 + body.length + 4);
  out[0] = 0x78; out[1] = 0x9c;
  out.set(body, 2);
  new DataView(out.buffer).setUint32(2 + body.length, adler32(data));
  return out;
}

// ---------- main ----------

function pngOfForm(width: number, height: number, form: Form, idat: Uint8Array): Uint8Array {
  const chunks: Array<[string, Uint8Array]> = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

function processOne(id: string): void {
  const image = decodePng(new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png'))));
  if (!image.ok) throw new Error(`${id}/image.png: ${(image as { why: string }).why}`);
  const { width, height, rgba } = image as { width: number; height: number; rgba: Uint8Array };
  const { form, data } = screenForm(rgba, width, height);
  const rowStride = width * form.bpp + 1;
  const stream = deflateOptimal(data, rowStride);
  const png = pngOfForm(width, height, form, stream);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), png);
}

for (const id of readdirSync(INPUT_DIR).sort()) {
  processOne(id);
}
