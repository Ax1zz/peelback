/**
 * PDF tokenizer and object parser.
 *
 * Operates directly on bytes, because PDF is a binary format and strings inside it
 * are byte sequences, not text. Anything that assumes UTF-8 will silently corrupt
 * evidence, which for a forensic tool is worse than failing.
 */

'use strict';

class Name {
  constructor(name) { this.name = name; }
  toString() { return '/' + this.name; }
}
const nameCache = new Map();
function nm(s) {
  let n = nameCache.get(s);
  if (!n) { n = new Name(s); nameCache.set(s, n); }
  return n;
}

class Ref {
  constructor(num, gen) { this.num = num; this.gen = gen; }
  get key() { return this.num + 'R' + this.gen; }
  toString() { return `${this.num} ${this.gen} R`; }
}

class PDFString {
  constructor(bytes, isHex) { this.bytes = bytes; this.isHex = !!isHex; }

  /**
   * Decode to a JS string. PDF text strings are either UTF-16BE (BOM-prefixed),
   * UTF-8 (BOM-prefixed, PDF 2.0), or PDFDocEncoding, which is Latin-1 for the
   * printable range we care about.
   */
  toText() {
    const b = this.bytes;
    if (b.length >= 2 && b[0] === 0xfe && b[1] === 0xff) {
      let s = '';
      for (let i = 2; i + 1 < b.length; i += 2) s += String.fromCharCode((b[i] << 8) | b[i + 1]);
      return s;
    }
    if (b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) {
      try { return new TextDecoder('utf-8').decode(b.subarray(3)); } catch { /* fall through */ }
    }
    let s = '';
    for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
    return s;
  }
  toString() { return this.toText(); }
}

class Dict {
  constructor(map) { this.map = map || new Map(); }
  get(key) { return this.map.get(key); }
  has(key) { return this.map.has(key); }
  set(key, value) { this.map.set(key, value); }
  keys() { return [...this.map.keys()]; }
  entries() { return [...this.map.entries()]; }
  get size() { return this.map.size; }
}

class StreamObj {
  constructor(dict, raw) { this.dict = dict; this.raw = raw; }
}

const EOF = Symbol('EOF');
const CMD = Symbol('CMD');
class Command {
  constructor(op) { this.op = op; }
  toString() { return this.op; }
}

function isWhite(c) {
  return c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09 || c === 0x0c || c === 0x00;
}
function isDelim(c) {
  return c === 0x28 || c === 0x29 || c === 0x3c || c === 0x3e || c === 0x5b ||
         c === 0x5d || c === 0x7b || c === 0x7d || c === 0x2f || c === 0x25;
}
function isRegular(c) { return !isWhite(c) && !isDelim(c); }
function hexVal(c) {
  if (c >= 0x30 && c <= 0x39) return c - 0x30;
  if (c >= 0x41 && c <= 0x46) return c - 0x37;
  if (c >= 0x61 && c <= 0x66) return c - 0x57;
  return -1;
}

class Lexer {
  constructor(bytes, pos = 0, end = -1) {
    this.bytes = bytes;
    this.pos = pos;
    this.end = end < 0 ? bytes.length : end;
  }

  skipWhitespaceAndComments() {
    const b = this.bytes;
    while (this.pos < this.end) {
      const c = b[this.pos];
      if (isWhite(c)) { this.pos++; continue; }
      if (c === 0x25) { // '%' comment runs to end of line
        while (this.pos < this.end && b[this.pos] !== 0x0a && b[this.pos] !== 0x0d) this.pos++;
        continue;
      }
      break;
    }
  }

  /** Returns a number, PDFString, Name, Command, or EOF. Structure is assembled by Parser. */
  nextToken() {
    this.skipWhitespaceAndComments();
    if (this.pos >= this.end) return EOF;
    const b = this.bytes;
    const c = b[this.pos];

    if ((c >= 0x30 && c <= 0x39) || c === 0x2b || c === 0x2d || c === 0x2e) return this.readNumber();
    if (c === 0x28) return this.readLiteralString();
    if (c === 0x2f) return this.readName();
    if (c === 0x3c) {
      if (b[this.pos + 1] === 0x3c) { this.pos += 2; return new Command('<<'); }
      return this.readHexString();
    }
    if (c === 0x3e) {
      if (b[this.pos + 1] === 0x3e) { this.pos += 2; return new Command('>>'); }
      this.pos++; return new Command('>');
    }
    if (c === 0x5b) { this.pos++; return new Command('['); }
    if (c === 0x5d) { this.pos++; return new Command(']'); }
    if (c === 0x7b) { this.pos++; return new Command('{'); }
    if (c === 0x7d) { this.pos++; return new Command('}'); }
    if (c === 0x29) { this.pos++; return new Command(')'); } // stray, tolerate

    // Bare keyword: obj, endobj, stream, R, true, false, null, or a content operator
    const start = this.pos;
    while (this.pos < this.end && isRegular(b[this.pos])) this.pos++;
    if (this.pos === start) { this.pos++; return new Command(String.fromCharCode(c)); }
    let s = '';
    for (let i = start; i < this.pos; i++) s += String.fromCharCode(b[i]);
    return new Command(s);
  }

  readNumber() {
    const b = this.bytes;
    const start = this.pos;
    if (b[this.pos] === 0x2b || b[this.pos] === 0x2d) this.pos++;
    while (this.pos < this.end) {
      const c = b[this.pos];
      // Tolerate junk like "6.-2" and multiple dots by consuming number-ish bytes
      if ((c >= 0x30 && c <= 0x39) || c === 0x2e || c === 0x2d || c === 0x2b || c === 0x45 || c === 0x65) this.pos++;
      else break;
    }
    let s = '';
    for (let i = start; i < this.pos; i++) s += String.fromCharCode(b[i]);
    const v = parseFloat(s);
    return Number.isFinite(v) ? v : 0;
  }

  readName() {
    const b = this.bytes;
    this.pos++; // skip '/'
    let s = '';
    while (this.pos < this.end && isRegular(b[this.pos])) {
      let c = b[this.pos++];
      if (c === 0x23 && this.pos + 1 < this.end) {
        const h1 = hexVal(b[this.pos]);
        const h2 = hexVal(b[this.pos + 1]);
        if (h1 >= 0 && h2 >= 0) { c = (h1 << 4) | h2; this.pos += 2; }
      }
      s += String.fromCharCode(c);
    }
    return nm(s);
  }

  readLiteralString() {
    const b = this.bytes;
    this.pos++; // skip '('
    const out = [];
    let depth = 1;
    while (this.pos < this.end) {
      let c = b[this.pos++];
      if (c === 0x5c) { // backslash escape
        if (this.pos >= this.end) break;
        const e = b[this.pos++];
        switch (e) {
          case 0x6e: out.push(0x0a); break; // \n
          case 0x72: out.push(0x0d); break; // \r
          case 0x74: out.push(0x09); break; // \t
          case 0x62: out.push(0x08); break; // \b
          case 0x66: out.push(0x0c); break; // \f
          case 0x28: out.push(0x28); break;
          case 0x29: out.push(0x29); break;
          case 0x5c: out.push(0x5c); break;
          case 0x0d: if (b[this.pos] === 0x0a) this.pos++; break; // line continuation
          case 0x0a: break;
          default:
            if (e >= 0x30 && e <= 0x37) { // octal, up to 3 digits
              let v = e - 0x30;
              for (let k = 0; k < 2 && this.pos < this.end; k++) {
                const d = b[this.pos];
                if (d < 0x30 || d > 0x37) break;
                v = v * 8 + (d - 0x30);
                this.pos++;
              }
              out.push(v & 0xff);
            } else out.push(e);
        }
        continue;
      }
      if (c === 0x28) { depth++; out.push(c); continue; }
      if (c === 0x29) { depth--; if (depth === 0) break; out.push(c); continue; }
      out.push(c);
    }
    return new PDFString(Uint8Array.from(out), false);
  }

  readHexString() {
    const b = this.bytes;
    this.pos++; // skip '<'
    const out = [];
    let hi = -1;
    while (this.pos < this.end) {
      const c = b[this.pos++];
      if (c === 0x3e) break;
      const v = hexVal(c);
      if (v < 0) continue; // whitespace and junk are ignored per spec
      if (hi < 0) hi = v;
      else { out.push((hi << 4) | v); hi = -1; }
    }
    if (hi >= 0) out.push(hi << 4); // odd digit count: pad with 0
    return new PDFString(Uint8Array.from(out), true);
  }
}

/**
 * Assembles tokens into PDF objects. `resolveStreamLength` lets the document layer
 * resolve an indirect /Length; without it we fall back to scanning for `endstream`.
 */
class Parser {
  constructor(bytes, pos = 0, end = -1, opts = {}) {
    this.lexer = new Lexer(bytes, pos, end);
    this.bytes = bytes;
    this.resolveStreamLength = opts.resolveStreamLength || null;
    this.maxDepth = opts.maxDepth || 64;
  }
  get pos() { return this.lexer.pos; }
  set pos(v) { this.lexer.pos = v; }

  parseObject(depth = 0) {
    const tok = this.lexer.nextToken();
    return this._fromToken(tok, depth);
  }

  _fromToken(tok, depth) {
    if (tok === EOF) return EOF;
    if (depth > this.maxDepth) return null; // defends against pathological nesting

    if (typeof tok === 'number') {
      // Could be "N G R" (reference) or just a number. Look ahead without committing.
      const save = this.lexer.pos;
      const t2 = this.lexer.nextToken();
      if (typeof t2 === 'number' && Number.isInteger(tok) && Number.isInteger(t2) && tok >= 0) {
        const save2 = this.lexer.pos;
        const t3 = this.lexer.nextToken();
        if (t3 instanceof Command && t3.op === 'R') return new Ref(tok, t2);
        this.lexer.pos = save2;
      }
      this.lexer.pos = save;
      return tok;
    }

    if (tok instanceof Name || tok instanceof PDFString) return tok;

    if (tok instanceof Command) {
      switch (tok.op) {
        case '[': {
          const arr = [];
          for (;;) {
            const t = this.lexer.nextToken();
            if (t === EOF) break;
            if (t instanceof Command && t.op === ']') break;
            const v = this._fromToken(t, depth + 1);
            if (v === EOF) break;
            arr.push(v);
          }
          return arr;
        }
        case '<<': {
          const dict = new Dict();
          for (;;) {
            const t = this.lexer.nextToken();
            if (t === EOF) break;
            if (t instanceof Command && t.op === '>>') break;
            if (!(t instanceof Name)) continue; // skip malformed keys rather than abort
            const v = this.parseObject(depth + 1);
            if (v === EOF) break;
            dict.set(t.name, v);
          }
          return this._maybeStream(dict);
        }
        case 'true': return true;
        case 'false': return false;
        case 'null': return null;
        default: return tok; // content-stream operator, or endobj/obj markers
      }
    }
    return tok;
  }

  /** After a dictionary, check for a `stream` keyword and capture the raw bytes. */
  _maybeStream(dict) {
    const save = this.lexer.pos;
    const t = this.lexer.nextToken();
    if (!(t instanceof Command) || t.op !== 'stream') {
      this.lexer.pos = save;
      return dict;
    }
    const b = this.bytes;
    let p = this.lexer.pos;
    // Per spec: 'stream' is followed by CRLF or LF (not CR alone), then data.
    if (b[p] === 0x0d && b[p + 1] === 0x0a) p += 2;
    else if (b[p] === 0x0a) p += 1;
    else if (b[p] === 0x0d) p += 1; // tolerate non-conforming producers

    const dataStart = p;
    let len = dict.get('Length');
    if (len instanceof Ref && this.resolveStreamLength) {
      try { len = this.resolveStreamLength(len); } catch { len = null; }
    }

    let dataEnd = -1;
    if (typeof len === 'number' && len >= 0 && dataStart + len <= b.length) {
      // Trust /Length only if 'endstream' actually follows it.
      const probe = dataStart + len;
      const window = this._asciiAt(probe, 20);
      if (/^\s*endstream/.test(window)) dataEnd = probe;
    }
    if (dataEnd < 0) dataEnd = this._scanForEndstream(dataStart);
    if (dataEnd < 0) dataEnd = b.length;

    const raw = b.subarray(dataStart, dataEnd);
    // Move past 'endstream'
    const idx = this._indexOf(ENDSTREAM, dataEnd);
    this.lexer.pos = idx >= 0 ? idx + ENDSTREAM.length : dataEnd;
    return new StreamObj(dict, raw);
  }

  _asciiAt(pos, n) {
    let s = '';
    for (let i = pos; i < Math.min(pos + n, this.bytes.length); i++) {
      s += String.fromCharCode(this.bytes[i]);
    }
    return s;
  }

  _scanForEndstream(from) {
    const idx = this._indexOf(ENDSTREAM, from);
    if (idx < 0) return -1;
    // Trim the EOL that precedes 'endstream', which is not part of the data.
    let e = idx;
    if (e > from && this.bytes[e - 1] === 0x0a) e--;
    if (e > from && this.bytes[e - 1] === 0x0d) e--;
    return e;
  }

  _indexOf(needle, from) {
    const b = this.bytes;
    const n = needle.length;
    outer: for (let i = Math.max(0, from); i <= b.length - n; i++) {
      for (let j = 0; j < n; j++) if (b[i + j] !== needle[j]) continue outer;
      return i;
    }
    return -1;
  }
}

const ENDSTREAM = Uint8Array.from([0x65, 0x6e, 0x64, 0x73, 0x74, 0x72, 0x65, 0x61, 0x6d]);

/** Byte-level substring search over a Uint8Array. Returns -1 when absent. */
function indexOfBytes(haystack, needleStr, from = 0) {
  const needle = [];
  for (let i = 0; i < needleStr.length; i++) needle.push(needleStr.charCodeAt(i));
  const n = needle.length;
  outer: for (let i = Math.max(0, from); i <= haystack.length - n; i++) {
    for (let j = 0; j < n; j++) if (haystack[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}

/** Last occurrence of a byte pattern at or before `from`. */
function lastIndexOfBytes(haystack, needleStr, from = -1) {
  const needle = [];
  for (let i = 0; i < needleStr.length; i++) needle.push(needleStr.charCodeAt(i));
  const n = needle.length;
  const start = from < 0 ? haystack.length - n : Math.min(from, haystack.length - n);
  outer: for (let i = start; i >= 0; i--) {
    for (let j = 0; j < n; j++) if (haystack[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}

module.exports = {
  Name, nm, Ref, PDFString, Dict, StreamObj, Command, Lexer, Parser,
  EOF, CMD, indexOfBytes, lastIndexOfBytes, isWhite, isDelim, isRegular,
};
