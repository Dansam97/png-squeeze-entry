// png-squeeze-01-run-20261127: squeeze 1280x720 RGBA screenshots into the
// smallest lossless PNG. One run answers every instance in the input directory.
//
// How it works:
//   1. Decode each input PNG to RGBA (own decoder: chunk walk, inflate, unfilter,
//      expand every colour type the checker reads to RGBA).
//   2. Analyse the pixels: opaque? grey? at most 256 distinct colours?
//      A single fully-transparent value that no opaque pixel uses?
//   3. Build the candidate forms that can hold the image exactly:
//      palette (colour type 3, entries ordered by count and by luminance,
//      transparent entries first so tRNS stays short), grey / grey+alpha
//      (types 0 / 4), RGB / RGBA (types 2 / 6), and the tRNS-key form when
//      the image has exactly one transparent value.
//   4. For every form, try the filter choices: one fixed filter for all rows
//      (None, Sub, Up, Paeth), the minimum-signed-sum heuristic, the
//      fewest-distinct-pairs heuristic, and brute force (every row tried with
//      all five filters, each weighed by a real level-9 deflate of that row
//      after the 32 KiB written before it). Weigh each choice with one zlib
//      level-6 pass plus its PLTE/tRNS chunk cost and keep the smallest.
//   5. Write the winner with zlib level 9, trying the default and the
//      filtered strategy on the best candidates and keeping the smallest.
// Only Node built-ins, no network, no clock, no environment input besides
// the input/output directory overrides: the same input always yields the
// same bytes. Plain JavaScript, no TypeScript syntax, so it runs as-is on
// Node 22 (and 24).

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const BRUTE_CONTEXT = 32768; // bytes of filtered data a brute trial looks back at
const BRUTE_LEVEL = 9; // zlib level each brute-force row trial is weighed at

// ---------------------------------------------------------------- CRC-32
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(bytes, from, to) {
  let c = -1;
  for (let i = from; i < to; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ---------------------------------------------------------------- PNG writer
function writeChunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function writeIhdr(width, height, colourType) {
  const data = new Uint8Array(13);
  new DataView(data.buffer).setUint32(0, width);
  new DataView(data.buffer).setUint32(4, height);
  data[8] = 8; // bit depth
  data[9] = colourType; // compression 0, filter 0, interlace 0 stay zero
  return data;
}

function assemblePng(width, height, form, idat) {
  const parts = [Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10)];
  parts.push(writeChunk('IHDR', writeIhdr(width, height, form.colourType)));
  if (form.plte !== null) parts.push(writeChunk('PLTE', form.plte));
  if (form.trns !== null) parts.push(writeChunk('tRNS', form.trns));
  parts.push(writeChunk('IDAT', idat));
  parts.push(writeChunk('IEND', new Uint8Array(0)));
  let size = 0;
  for (const p of parts) size += p.length;
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

// ---------------------------------------------------------------- PNG decoder
function paethPredict(left, up, upLeft) {
  const p = left + up - upLeft;
  const pa = Math.abs(p - left);
  const pb = Math.abs(p - up);
  const pc = Math.abs(p - upLeft);
  if (pa <= pb && pa <= pc) return left;
  return pb <= pc ? up : upLeft;
}

const SAMPLES_PER_PIXEL = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idatParts = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type =
      String.fromCharCode(bytes[at + 4]) +
      String.fromCharCode(bytes[at + 5]) +
      String.fromCharCode(bytes[at + 6]) +
      String.fromCharCode(bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), colourType: data[9] };
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idatParts.push(data);
    else if (type === 'IEND') break;
  }
  if (header === null || idatParts.length === 0) throw new Error('not a PNG this decoder reads');
  const { width, height, colourType } = header;
  const channels = SAMPLES_PER_PIXEL[colourType];
  const stride = width * channels;
  const raw = inflateSync(Buffer.concat(idatParts));
  if (raw.length !== height * (stride + 1)) throw new Error('IDAT inflates to the wrong length');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const out = y * stride;
    const above = out - stride;
    if (filter === 0) {
      samples.set(raw.subarray(src, src + stride), out);
    } else if (filter === 1) {
      for (let i = 0; i < stride; i++) {
        samples[out + i] = raw[src + i] + (i >= channels ? samples[out + i - channels] : 0);
      }
    } else if (filter === 2) {
      for (let i = 0; i < stride; i++) {
        samples[out + i] = raw[src + i] + (y > 0 ? samples[above + i] : 0);
      }
    } else if (filter === 3) {
      for (let i = 0; i < stride; i++) {
        const left = i >= channels ? samples[out + i - channels] : 0;
        const up = y > 0 ? samples[above + i] : 0;
        samples[out + i] = raw[src + i] + ((left + up) >> 1);
      }
    } else if (filter === 4) {
      for (let i = 0; i < stride; i++) {
        const left = i >= channels ? samples[out + i - channels] : 0;
        const up = y > 0 ? samples[above + i] : 0;
        const upLeft = y > 0 && i >= channels ? samples[above + i - channels] : 0;
        samples[out + i] = raw[src + i] + paethPredict(left, up, upLeft);
      }
    } else throw new Error(`row ${y} has filter type ${filter}`);
  }
  const pixels = width * height;
  const rgba = new Uint8Array(pixels * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < pixels; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] =
        ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < pixels; i++, d += 4) {
      const g = samples[i];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < pixels; i++, s += 2, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s];
      rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    const table = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      table[e * 4] = palette[e * 3];
      table[e * 4 + 1] = palette[e * 3 + 1];
      table[e * 4 + 2] = palette[e * 3 + 2];
      table[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < pixels; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) throw new Error('palette index out of range');
      rgba[d] = table[e * 4];
      rgba[d + 1] = table[e * 4 + 1];
      rgba[d + 2] = table[e * 4 + 2];
      rgba[d + 3] = table[e * 4 + 3];
    }
  }
  return { rgba, width, height };
}

// ---------------------------------------------------------------- image analysis
// One pass: opaque? grey? the distinct colours (up to 256) and their counts.
function analyseImage(rgba) {
  const pixels = rgba.length >>> 2;
  const words = new Uint32Array(rgba.buffer, rgba.byteOffset, pixels);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let tooMany = false;
  for (let i = 0; i < pixels; i++) {
    const d = i * 4;
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!tooMany) {
      const w = words[i];
      const seen = counts.get(w);
      if (seen === undefined) {
        if (counts.size >= 256) tooMany = true;
        else counts.set(w, 1);
      } else counts.set(w, seen + 1);
    }
  }
  let colours = null;
  if (!tooMany) {
    colours = [...counts.entries()].map(([word, count]) => {
      // Read the channels back from the bytes, never from the word, so the
      // result does not depend on the platform's byte order.
      const b = new Uint8Array(new Uint32Array([word]).buffer);
      return { r: b[0], g: b[1], b: b[2], a: b[3], word, count };
    });
  }
  return { opaque, grey, colours };
}

// The one fully-transparent value the image may key by tRNS instead of
// carrying an alpha channel: every non-opaque pixel is that exact value at
// alpha 0, and no opaque pixel shares the value. Null when there is none.
function findTransparentKey(rgba, grey) {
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

// ---------------------------------------------------------------- candidate forms
function orderPaletteEntries(colours, byLuminance) {
  const luminance = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
  return [...colours].sort((x, y) => {
    const tx = x.a === 255 ? 1 : 0;
    const ty = y.a === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty; // transparent entries first: short tRNS
    if (tx === 0 && x.a !== y.a) return x.a - y.a;
    if (byLuminance) return luminance(x) - luminance(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

function buildPaletteForm(rgba, colours, byLuminance) {
  const entries = orderPaletteEntries(colours, byLuminance);
  const indexOf = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let lastTransparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) lastTransparent = i + 1;
  });
  const trns =
    lastTransparent === 0
      ? null
      : Uint8Array.from(entries.slice(0, lastTransparent), (c) => c.a);
  const pixels = rgba.length >>> 2;
  const words = new Uint32Array(rgba.buffer, rgba.byteOffset, pixels);
  const indices = new Uint8Array(pixels);
  for (let i = 0; i < pixels; i++) indices[i] = indexOf.get(words[i]);
  return { colourType: 3, samplesPerPixel: 1, samples: indices, plte, trns };
}

function buildChannelForm(rgba, colourType, trns) {
  const pixels = rgba.length >>> 2;
  const channels = colourType === 0 ? 1 : colourType === 4 ? 2 : colourType === 2 ? 3 : 4;
  if (colourType === 6) {
    return { colourType, samplesPerPixel: 4, samples: rgba, plte: null, trns: null };
  }
  const out = new Uint8Array(pixels * channels);
  for (let i = 0, d = 0, s = 0; i < pixels; i++, d += 4, s += channels) {
    if (colourType === 0) out[s] = rgba[d];
    else if (colourType === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return { colourType, samplesPerPixel: channels, samples: out, plte: null, trns };
}

// The forms that can hold this image exactly, each with the filter choices
// worth screening for it.
function candidateForms(rgba) {
  const { opaque, grey, colours } = analyseImage(rgba);
  const forms = [];
  const channelFilters = [0, 1, 2, 4, 'minsum', 'pairs', 'brute'];
  if (colours !== null) {
    forms.push({
      form: buildPaletteForm(rgba, colours, false),
      filters: [0],
    });
    forms.push({
      form: buildPaletteForm(rgba, colours, true),
      filters: [0, 'minsum', 'brute'],
    });
  }
  if (colours === null || grey) {
    const key = opaque ? null : findTransparentKey(rgba, grey);
    let colourType;
    let trns = null;
    if (grey) {
      colourType = opaque || key !== null ? 0 : 4;
      if (key !== null) trns = Uint8Array.of(0, key);
    } else {
      colourType = opaque || key !== null ? 2 : 6;
      if (key !== null) {
        trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
      }
    }
    forms.push({ form: buildChannelForm(rgba, colourType, trns), filters: channelFilters });
  }
  return forms;
}

// ---------------------------------------------------------------- row filtering
function filterRowInto(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
    return;
  }
  if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    if (prev === null) {
      out.set(cur);
      return;
    }
    for (let i = 0; i < n; i++) out[i] = cur[i] - prev[i];
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      const left = i >= bpp ? cur[i - bpp] : 0;
      const up = prev === null ? 0 : prev[i];
      out[i] = cur[i] - ((left + up) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const left = i >= bpp ? cur[i - bpp] : 0;
      const up = prev === null ? 0 : prev[i];
      const upLeft = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paethPredict(left, up, upLeft);
    }
  }
}

// Sum of a filtered row's bytes read as signed values: the PNG spec's
// minimum-sum filter heuristic.
function signedAbsSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// How many distinct neighbouring byte pairs a filtered row holds.
const PAIR_MARKS = new Uint32Array(65536);
let pairStamp = 0;
function distinctPairs(row) {
  const stamp = ++pairStamp;
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (PAIR_MARKS[pair] !== stamp) {
      PAIR_MARKS[pair] = stamp;
      n++;
    }
  }
  return n;
}

// Filter every row of `samples` by `choice`: a fixed filter type, or
// 'minsum' / 'pairs' (cheapest heuristic cost per row), or 'brute' (every
// row's five filters each weighed by a real deflate of that row after the
// filtered bytes written before it, the smallest kept, the lower type on a
// tie). Returns the filtered stream: one filter byte, then the row, per row.
function filterSamples(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  if (typeof choice === 'number') {
    for (let y = 0; y < height; y++) {
      const at = y * (stride + 1);
      raw[at] = choice;
      filterRowInto(
        choice,
        samples.subarray(y * stride, (y + 1) * stride),
        y === 0 ? null : samples.subarray((y - 1) * stride, y * stride),
        bpp,
        raw.subarray(at + 1, at + 1 + stride),
      );
    }
    return raw;
  }
  const trials = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    for (let t = 0; t < 5; t++) filterRowInto(t, cur, prev, bpp, trials[t].subarray(1));
    let type = 0;
    let best = Infinity;
    if (choice === 'minsum') {
      for (let t = 0; t < 5; t++) {
        const cost = signedAbsSum(trials[t].subarray(1));
        if (cost < best) {
          best = cost;
          type = t;
        }
      }
    } else if (choice === 'pairs') {
      for (let t = 0; t < 5; t++) {
        const cost = distinctPairs(trials[t].subarray(1));
        if (cost < best) {
          best = cost;
          type = t;
        }
      }
    } else {
      const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
      for (let t = 0; t < 5; t++) {
        const cost = deflateSync(
          trials[t],
          before.length === 0
            ? { level: BRUTE_LEVEL, memLevel: 9 }
            : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before },
        ).length;
        if (cost < best) {
          best = cost;
          type = t;
        }
      }
    }
    raw.set(trials[type], at);
  }
  return raw;
}

// ---------------------------------------------------------------- encode one image
const SCREEN = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };

function chunkOverhead(form) {
  return (
    (form.plte === null ? 0 : 12 + form.plte.length) +
    (form.trns === null ? 0 : 12 + form.trns.length)
  );
}

function encodeImage(rgba, width, height) {
  const scored = [];
  for (const { form, filters } of candidateForms(rgba)) {
    const extra = chunkOverhead(form);
    for (const choice of filters) {
      const data = filterSamples(form.samples, width, height, form.samplesPerPixel, choice);
      const z = deflateSync(data, SCREEN);
      scored.push({ form, data, bytes: z.length + extra });
    }
  }
  scored.sort((a, b) => a.bytes - b.bytes);
  // Final pass at level 9: the three best screened candidates with the
  // default strategy, and the filtered strategy on the best of them.
  // Compare file totals (zlib stream plus the form's PLTE/tRNS chunks):
  // a palette form's zlib stream alone can look smaller while its PLTE
  // makes the file bigger, which is exactly what happened to i008.
  const finalists = scored.slice(0, 3);
  let winner = null;
  for (const cand of finalists) {
    const z = deflateSync(cand.data, { level: 9 });
    const total = z.length + chunkOverhead(cand.form);
    if (winner === null || total < winner.total) {
      winner = { form: cand.form, zlib: z, total };
    }
  }
  const zFiltered = deflateSync(finalists[0].data, {
    level: 9,
    strategy: constants.Z_FILTERED,
  });
  const filteredTotal = zFiltered.length + chunkOverhead(finalists[0].form);
  if (filteredTotal < winner.total) {
    winner = { form: finalists[0].form, zlib: zFiltered, total: filteredTotal };
  }
  return assemblePng(width, height, winner.form, new Uint8Array(winner.zlib));
}

// ---------------------------------------------------------------- main
for (const id of readdirSync(INPUT_DIR).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png'))));
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), encodeImage(image.rgba, image.width, image.height));
}
