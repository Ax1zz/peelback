/**
 * PDF stream filters and predictors.
 *
 * Only the filters that carry recoverable *text* matter to a leak audit, so image
 * codecs (DCT, JPX, JBIG2, CCITT) are detected and reported as opaque rather than
 * decoded -- Peelback needs to know a thumbnail exists, not to render it.
 */

'use strict';

const { inflate } = require('./inflate.js');
const { Name, Dict } = require('./lexer.js');

const IMAGE_FILTERS = new Set(['DCTDecode', 'DCT', 'JPXDecode', 'JBIG2Decode', 'CCITTFaxDecode', 'CCF']);

function asciiHexDecode(bytes) {
  const out = [];
  let hi = -1;
  for (let i = 0; i < bytes.length; i++) {
    const c = bytes[i];
    if (c === 0x3e) break; // '>' EOD
    let v = -1;
    if (c >= 0x30 && c <= 0x39) v = c - 0x30;
    else if (c >= 0x41 && c <= 0x46) v = c - 0x37;
    else if (c >= 0x61 && c <= 0x66) v = c - 0x57;
    else continue;
    if (hi < 0) hi = v;
    else { out.push((hi << 4) | v); hi = -1; }
  }
  if (hi >= 0) out.push(hi << 4);
  return Uint8Array.from(out);
}

function ascii85Decode(bytes) {
  const out = [];
  let tuple = 0;
  let count = 0;
  let i = 0;
  // Optional '<~' prefix
  if (bytes[0] === 0x3c && bytes[1] === 0x7e) i = 2;
  for (; i < bytes.length; i++) {
    const c = bytes[i];
    if (c === 0x7e) break; // '~' begins EOD
    if (c === 0x7a && count === 0) { out.push(0, 0, 0, 0); continue; } // 'z' => four zero bytes
    if (c < 0x21 || c > 0x75) continue; // whitespace and junk
    tuple = tuple * 85 + (c - 0x21);
    if (++count === 5) {
      out.push((tuple >>> 24) & 0xff, (tuple >>> 16) & 0xff, (tuple >>> 8) & 0xff, tuple & 0xff);
      tuple = 0; count = 0;
    }
  }
  if (count > 0) {
    // Pad the partial group with 'u' (84) then emit count-1 bytes
    for (let k = count; k < 5; k++) tuple = tuple * 85 + 84;
    const full = [(tuple >>> 24) & 0xff, (tuple >>> 16) & 0xff, (tuple >>> 8) & 0xff, tuple & 0xff];
    for (let k = 0; k < count - 1; k++) out.push(full[k]);
  }
  return Uint8Array.from(out);
}

function runLengthDecode(bytes) {
  const out = [];
  let i = 0;
  while (i < bytes.length) {
    const n = bytes[i++];
    if (n === 128) break; // EOD
    if (n < 128) {
      for (let k = 0; k <= n && i < bytes.length; k++) out.push(bytes[i++]);
    } else {
      const b = bytes[i++];
      for (let k = 0; k < 257 - n; k++) out.push(b);
    }
  }
  return Uint8Array.from(out);
}

function lzwDecode(bytes, earlyChange = 1) {
  const out = [];
  const dict = [];
  const reset = () => {
    dict.length = 0;
    for (let i = 0; i < 256; i++) dict.push([i]);
    dict.push(null, null); // 256 = clear, 257 = EOD
  };
  reset();

  let codeWidth = 9;
  let prev = null;
  let bitBuf = 0;
  let bitCount = 0;
  let i = 0;

  for (;;) {
    while (bitCount < codeWidth) {
      if (i >= bytes.length) return Uint8Array.from(out);
      bitBuf = (bitBuf << 8) | bytes[i++];
      bitCount += 8;
    }
    const code = (bitBuf >> (bitCount - codeWidth)) & ((1 << codeWidth) - 1);
    bitCount -= codeWidth;

    if (code === 256) { reset(); codeWidth = 9; prev = null; continue; }
    if (code === 257) break;

    let entry;
    if (code < dict.length && dict[code]) entry = dict[code];
    else if (prev) entry = prev.concat(prev[0]);
    else break; // corrupt

    for (const b of entry) out.push(b);
    if (prev) dict.push(prev.concat(entry[0]));
    prev = entry;

    const limit = dict.length + earlyChange;
    if (limit >= 512 && codeWidth === 9) codeWidth = 10;
    else if (limit >= 1024 && codeWidth === 10) codeWidth = 11;
    else if (limit >= 2048 && codeWidth === 11) codeWidth = 12;
    else if (limit >= 4096 && codeWidth === 12) { reset(); codeWidth = 9; prev = null; }
  }
  return Uint8Array.from(out);
}

/** PNG (predictor >= 10) and TIFF (predictor 2) un-prediction. */
function applyPredictor(data, params, resolve) {
  const g = (k, d) => {
    let v = params && params.get ? params.get(k) : undefined;
    if (resolve) v = resolve(v);
    return v === undefined || v === null ? d : v;
  };
  const predictor = g('Predictor', 1);
  if (predictor <= 1) return data;

  const colors = g('Colors', 1);
  const bpc = g('BitsPerComponent', 8);
  const columns = g('Columns', 1);
  const bpp = Math.ceil((colors * bpc) / 8);
  const rowLen = Math.ceil((colors * bpc * columns) / 8);

  if (predictor === 2) {
    if (bpc !== 8) return data; // sub-byte TIFF prediction is vanishingly rare in PDFs
    const rows = Math.floor(data.length / rowLen);
    for (let r = 0; r < rows; r++) {
      const off = r * rowLen;
      for (let c = bpp; c < rowLen; c++) data[off + c] = (data[off + c] + data[off + c - bpp]) & 0xff;
    }
    return data;
  }

  // PNG predictors: each row is prefixed by a filter-type byte.
  const stride = rowLen + 1;
  const rows = Math.floor(data.length / stride);
  const out = new Uint8Array(rows * rowLen);
  let prevRow = new Uint8Array(rowLen);

  for (let r = 0; r < rows; r++) {
    const ft = data[r * stride];
    const src = data.subarray(r * stride + 1, r * stride + 1 + rowLen);
    const row = out.subarray(r * rowLen, (r + 1) * rowLen);
    row.set(src);
    switch (ft) {
      case 0: break; // None
      case 1: for (let c = bpp; c < rowLen; c++) row[c] = (row[c] + row[c - bpp]) & 0xff; break;
      case 2: for (let c = 0; c < rowLen; c++) row[c] = (row[c] + prevRow[c]) & 0xff; break;
      case 3:
        for (let c = 0; c < rowLen; c++) {
          const left = c >= bpp ? row[c - bpp] : 0;
          row[c] = (row[c] + ((left + prevRow[c]) >> 1)) & 0xff;
        }
        break;
      case 4:
        for (let c = 0; c < rowLen; c++) {
          const a = c >= bpp ? row[c - bpp] : 0;
          const b = prevRow[c];
          const cc = c >= bpp ? prevRow[c - bpp] : 0;
          const p = a + b - cc;
          const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - cc);
          const pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : cc;
          row[c] = (row[c] + pred) & 0xff;
        }
        break;
      default: break; // unknown filter type: leave the row as-is
    }
    prevRow = row;
  }
  return out;
}

function toArray(v) {
  if (v === undefined || v === null) return [];
  return Array.isArray(v) ? v : [v];
}

/**
 * Decode a stream's bytes through its filter chain.
 * @returns {{data: Uint8Array, ok: boolean, imageFilter: string|null, error: string|null}}
 */
function decodeStream(streamObj, resolve = (x) => x) {
  const dict = streamObj.dict;
  let data = streamObj.raw;

  const filters = toArray(resolve(dict.get('Filter') ?? dict.get('F')))
    .map((f) => (resolve(f) instanceof Name ? resolve(f).name : null))
    .filter(Boolean);
  const parmsList = toArray(resolve(dict.get('DecodeParms') ?? dict.get('DP')));

  if (filters.length === 0) return { data, ok: true, imageFilter: null, error: null };

  for (let i = 0; i < filters.length; i++) {
    const f = filters[i];
    if (IMAGE_FILTERS.has(f)) {
      // Stop here: the payload is an image codec we deliberately do not decode.
      return { data, ok: false, imageFilter: f, error: null };
    }
    let parms = resolve(parmsList[i]);
    if (!(parms instanceof Dict)) parms = null;
    try {
      switch (f) {
        case 'FlateDecode': case 'Fl':
          data = inflate(data, { tolerant: true });
          break;
        case 'LZWDecode': case 'LZW': {
          let early = 1;
          if (parms) { const e = resolve(parms.get('EarlyChange')); if (typeof e === 'number') early = e; }
          data = lzwDecode(data, early);
          break;
        }
        case 'ASCIIHexDecode': case 'AHx': data = asciiHexDecode(data); break;
        case 'ASCII85Decode': case 'A85': data = ascii85Decode(data); break;
        case 'RunLengthDecode': case 'RL': data = runLengthDecode(data); break;
        case 'Crypt': break; // identity in practice for unencrypted documents
        default:
          return { data, ok: false, imageFilter: null, error: `unsupported filter /${f}` };
      }
      if (parms) data = applyPredictor(data, parms, resolve);
    } catch (err) {
      return { data, ok: false, imageFilter: null, error: `${f}: ${err.message}` };
    }
  }
  return { data, ok: true, imageFilter: null, error: null };
}

module.exports = {
  decodeStream, asciiHexDecode, ascii85Decode, runLengthDecode, lzwDecode,
  applyPredictor, IMAGE_FILTERS,
};
