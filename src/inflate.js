/**
 * Pure-JavaScript DEFLATE (RFC 1951) and zlib (RFC 1950) decoder.
 *
 * Peelback ships as a single auditable HTML file with no dependencies and no CDN,
 * so it cannot use pako in the browser or zlib in Node. This is that decoder.
 *
 * Verified against Node's zlib.deflateSync in test/inflate.test.js.
 */

'use strict';

const LENGTH_BASE = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31,
  35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258,
];
const LENGTH_EXTRA = [
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2,
  3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
];
const DIST_BASE = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193,
  257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193,
  12289, 16385, 24577,
];
const DIST_EXTRA = [
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6,
  7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
];
const CODE_LENGTH_ORDER = [
  16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
];

class InflateError extends Error {
  constructor(message) {
    super(message);
    this.name = 'InflateError';
  }
}

/**
 * Canonical Huffman decoding table.
 *
 * `counts[n]` is how many symbols have code length n; `symbols` lists the symbols
 * ordered by (length, symbol value). This is the compact representation from the
 * puff.c reference decoder, which decodes bit-by-bit without building a lookup
 * table -- slower than a multi-level LUT but far easier to verify as correct,
 * which matters more here than raw speed.
 */
function buildHuffman(lengths, maxSymbols) {
  const counts = new Int32Array(16);
  for (let i = 0; i < maxSymbols; i++) counts[lengths[i]]++;
  counts[0] = 0;

  // Reject over-subscribed code sets (more codes than the bit-length allows).
  let left = 1;
  for (let len = 1; len <= 15; len++) {
    left <<= 1;
    left -= counts[len];
    if (left < 0) throw new InflateError('over-subscribed Huffman code');
  }

  const offsets = new Int32Array(16);
  for (let len = 1; len < 15; len++) offsets[len + 1] = offsets[len] + counts[len];

  const symbols = new Int32Array(maxSymbols);
  for (let sym = 0; sym < maxSymbols; sym++) {
    if (lengths[sym] !== 0) symbols[offsets[lengths[sym]]++] = sym;
  }
  return { counts, symbols };
}

class BitReader {
  constructor(bytes, start) {
    this.bytes = bytes;
    this.pos = start;
    this.bitBuf = 0;
    this.bitCount = 0;
  }

  /** Read `n` bits LSB-first. */
  bits(n) {
    let val = this.bitBuf;
    while (this.bitCount < n) {
      if (this.pos >= this.bytes.length) {
        throw new InflateError('unexpected end of compressed stream');
      }
      val |= this.bytes[this.pos++] << this.bitCount;
      this.bitCount += 8;
    }
    this.bitBuf = val >>> n;
    this.bitCount -= n;
    return val & ((1 << n) - 1);
  }

  /** Decode one symbol using a canonical Huffman table. */
  decode(table) {
    const { counts, symbols } = table;
    let code = 0;
    let first = 0;
    let index = 0;
    for (let len = 1; len <= 15; len++) {
      code |= this.bits(1);
      const count = counts[len];
      if (code - first < count) return symbols[index + (code - first)];
      index += count;
      first += count;
      first <<= 1;
      code <<= 1;
    }
    throw new InflateError('invalid Huffman code');
  }

  alignToByte() {
    this.bitBuf = 0;
    this.bitCount = 0;
  }
}

class OutputBuffer {
  constructor(initial) {
    this.buf = new Uint8Array(Math.max(initial | 0, 1024));
    this.length = 0;
  }
  _ensure(extra) {
    if (this.length + extra <= this.buf.length) return;
    let cap = this.buf.length;
    while (cap < this.length + extra) cap *= 2;
    const next = new Uint8Array(cap);
    next.set(this.buf.subarray(0, this.length));
    this.buf = next;
  }
  push(byte) {
    this._ensure(1);
    this.buf[this.length++] = byte;
  }
  copyFrom(distance, length) {
    if (distance > this.length) {
      throw new InflateError('back-reference points before start of output');
    }
    this._ensure(length);
    let from = this.length - distance;
    for (let i = 0; i < length; i++) this.buf[this.length++] = this.buf[from++];
  }
  appendRaw(bytes, offset, length) {
    this._ensure(length);
    this.buf.set(bytes.subarray(offset, offset + length), this.length);
    this.length += length;
  }
  result() {
    return this.buf.subarray(0, this.length);
  }
}

let FIXED_LITERAL = null;
let FIXED_DISTANCE = null;

function fixedTables() {
  if (FIXED_LITERAL) return { literal: FIXED_LITERAL, distance: FIXED_DISTANCE };
  const lit = new Uint8Array(288);
  for (let i = 0; i < 144; i++) lit[i] = 8;
  for (let i = 144; i < 256; i++) lit[i] = 9;
  for (let i = 256; i < 280; i++) lit[i] = 7;
  for (let i = 280; i < 288; i++) lit[i] = 8;
  const dist = new Uint8Array(30).fill(5);
  FIXED_LITERAL = buildHuffman(lit, 288);
  FIXED_DISTANCE = buildHuffman(dist, 30);
  return { literal: FIXED_LITERAL, distance: FIXED_DISTANCE };
}

function readDynamicTables(reader) {
  const hlit = reader.bits(5) + 257;
  const hdist = reader.bits(5) + 1;
  const hclen = reader.bits(4) + 4;
  if (hlit > 286 || hdist > 30) throw new InflateError('invalid dynamic block header');

  const clLengths = new Uint8Array(19);
  for (let i = 0; i < hclen; i++) clLengths[CODE_LENGTH_ORDER[i]] = reader.bits(3);
  const clTable = buildHuffman(clLengths, 19);

  const lengths = new Uint8Array(hlit + hdist);
  let i = 0;
  while (i < hlit + hdist) {
    const sym = reader.decode(clTable);
    if (sym < 16) {
      lengths[i++] = sym;
    } else if (sym === 16) {
      if (i === 0) throw new InflateError('repeat with no previous length');
      const prev = lengths[i - 1];
      let repeat = 3 + reader.bits(2);
      while (repeat-- > 0 && i < lengths.length) lengths[i++] = prev;
    } else if (sym === 17) {
      let repeat = 3 + reader.bits(3);
      while (repeat-- > 0 && i < lengths.length) lengths[i++] = 0;
    } else {
      let repeat = 11 + reader.bits(7);
      while (repeat-- > 0 && i < lengths.length) lengths[i++] = 0;
    }
  }

  return {
    literal: buildHuffman(lengths.subarray(0, hlit), hlit),
    distance: buildHuffman(lengths.subarray(hlit), hdist),
  };
}

function inflateBlocks(reader, out, tolerant) {
  for (;;) {
    let final, type;
    try {
      final = reader.bits(1);
      type = reader.bits(2);
    } catch (err) {
      if (tolerant && out.length > 0) return;
      throw err;
    }

    try {
      if (type === 0) {
        reader.alignToByte();
        if (reader.pos + 4 > reader.bytes.length) {
          throw new InflateError('truncated stored block header');
        }
        const len = reader.bytes[reader.pos] | (reader.bytes[reader.pos + 1] << 8);
        const nlen = reader.bytes[reader.pos + 2] | (reader.bytes[reader.pos + 3] << 8);
        reader.pos += 4;
        if ((len ^ 0xffff) !== nlen) throw new InflateError('stored block length check failed');
        if (reader.pos + len > reader.bytes.length) {
          throw new InflateError('truncated stored block body');
        }
        out.appendRaw(reader.bytes, reader.pos, len);
        reader.pos += len;
      } else if (type === 1 || type === 2) {
        const tables = type === 1 ? fixedTables() : readDynamicTables(reader);
        for (;;) {
          const sym = reader.decode(tables.literal);
          if (sym < 256) {
            out.push(sym);
          } else if (sym === 256) {
            break;
          } else {
            const li = sym - 257;
            if (li >= LENGTH_BASE.length) throw new InflateError('invalid length symbol');
            const length = LENGTH_BASE[li] + reader.bits(LENGTH_EXTRA[li]);
            const dsym = reader.decode(tables.distance);
            if (dsym >= DIST_BASE.length) throw new InflateError('invalid distance symbol');
            const distance = DIST_BASE[dsym] + reader.bits(DIST_EXTRA[dsym]);
            out.copyFrom(distance, length);
          }
        }
      } else {
        throw new InflateError('invalid block type 3');
      }
    } catch (err) {
      // Real-world PDFs contain streams truncated by buggy producers. When we already
      // recovered output, returning the partial result beats discarding evidence.
      if (tolerant && out.length > 0) return;
      throw err;
    }

    if (final) return;
  }
}

/**
 * Raw DEFLATE stream (RFC 1951).
 * @param {Uint8Array} bytes
 * @param {{tolerant?: boolean, expected?: number}} [opts]
 * @returns {Uint8Array}
 */
function inflateRaw(bytes, opts = {}) {
  if (!(bytes instanceof Uint8Array)) throw new TypeError('inflateRaw expects a Uint8Array');
  const out = new OutputBuffer(opts.expected || bytes.length * 4);
  const reader = new BitReader(bytes, 0);
  inflateBlocks(reader, out, opts.tolerant !== false);
  return out.result();
}

/**
 * zlib-wrapped DEFLATE (RFC 1950), which is what PDF's FlateDecode uses.
 * Falls back to raw DEFLATE when the two-byte header is absent or corrupt, because
 * a meaningful number of PDFs in the wild are written that way.
 *
 * @param {Uint8Array} bytes
 * @param {{tolerant?: boolean, expected?: number}} [opts]
 * @returns {Uint8Array}
 */
function inflate(bytes, opts = {}) {
  if (!(bytes instanceof Uint8Array)) throw new TypeError('inflate expects a Uint8Array');
  if (bytes.length === 0) return new Uint8Array(0);

  const cmf = bytes[0];
  const flg = bytes[1];
  const looksZlib =
    bytes.length > 2 &&
    (cmf & 0x0f) === 8 &&
    ((cmf << 8) | flg) % 31 === 0 &&
    (flg & 0x20) === 0; // preset dictionary unsupported, and vanishingly rare in PDFs

  if (looksZlib) {
    try {
      const out = new OutputBuffer(opts.expected || bytes.length * 4);
      const reader = new BitReader(bytes, 2);
      inflateBlocks(reader, out, opts.tolerant !== false);
      return out.result();
    } catch (err) {
      // fall through and retry as raw
    }
  }

  return inflateRaw(bytes, opts);
}

module.exports = { inflate, inflateRaw, InflateError };
