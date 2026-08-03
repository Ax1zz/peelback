/**
 * PDF document model: cross-reference resolution, object access, page tree,
 * and -- the part that matters most here -- incremental revision recovery.
 *
 * ISO 32000-2:2020 sect. 7.5.6: incremental updates append changes and leave the
 * original bytes intact, chaining revisions through /Prev. A document that was
 * redacted and then saved incrementally still contains its unredacted predecessor.
 * `getRevisions()` exposes those predecessors as independently loadable documents.
 */

'use strict';

const {
  Name, Ref, PDFString, Dict, StreamObj, Command, Parser, EOF,
  indexOfBytes, lastIndexOfBytes,
} = require('./lexer.js');
const { decodeStream } = require('./filters.js');

class PDFDocument {
  constructor(bytes) {
    this.bytes = bytes;
    this.xref = new Map();        // objNum -> {type:'offset'|'instream', ...}
    this.trailers = [];           // trailer dicts, newest first
    this.cache = new Map();
    this.objStmCache = new Map();
    this.warnings = [];
    this.encrypted = false;
    this.encryptDict = null;
    this.recovered = false;       // true when we had to scan instead of trusting xref
    this.version = null;
    this._resolving = new Set();  // reference-cycle guard
  }

  static load(bytes) {
    if (!(bytes instanceof Uint8Array)) throw new TypeError('PDFDocument.load expects a Uint8Array');
    const doc = new PDFDocument(bytes);
    doc._readHeader();
    try {
      doc._readXrefChain();
    } catch (err) {
      doc.warnings.push(`xref parse failed (${err.message}); rebuilt by scanning`);
    }
    // Always build the scan index as a fallback: real-world files lie about offsets.
    doc._buildScanIndex();
    doc._detectEncryption();
    return doc;
  }

  _readHeader() {
    const head = this.bytes.subarray(0, Math.min(1024, this.bytes.length));
    const idx = indexOfBytes(head, '%PDF-');
    if (idx < 0) { this.warnings.push('no %PDF- header found'); return; }
    let s = '';
    for (let i = idx + 5; i < Math.min(idx + 13, head.length); i++) {
      const c = String.fromCharCode(head[i]);
      if (/[\d.]/.test(c)) s += c; else break;
    }
    this.version = s || null;
    if (idx > 0) this.warnings.push(`%PDF- header is ${idx} bytes into the file, not at offset 0`);
  }

  // ---------------------------------------------------------------- xref

  _readXrefChain() {
    const tailFrom = Math.max(0, this.bytes.length - 2048);
    const sxIdx = lastIndexOfBytes(this.bytes, 'startxref');
    if (sxIdx < 0 || sxIdx < tailFrom - this.bytes.length) {
      throw new Error('startxref not found');
    }
    const p = new Parser(this.bytes, sxIdx + 'startxref'.length);
    const offset = p.parseObject();
    if (typeof offset !== 'number') throw new Error('startxref value is not a number');

    const seen = new Set();
    let next = offset;
    let guard = 0;
    while (typeof next === 'number' && next >= 0 && next < this.bytes.length && !seen.has(next)) {
      if (++guard > 128) { this.warnings.push('xref chain longer than 128 sections; stopped'); break; }
      seen.add(next);
      const trailer = this._readXrefSection(next);
      if (!trailer) break;
      this.trailers.push(trailer);
      // /XRefStm points at a cross-reference stream in a hybrid-reference file.
      const hybrid = trailer.get('XRefStm');
      if (typeof hybrid === 'number' && !seen.has(hybrid)) {
        seen.add(hybrid);
        const t2 = this._readXrefSection(hybrid);
        if (t2) this.trailers.push(t2);
      }
      next = trailer.get('Prev');
      if (next instanceof Ref) next = null;
    }
    if (this.trailers.length === 0) throw new Error('no trailer recovered');
  }

  /** Reads either a classic `xref` table or a cross-reference stream. Returns the trailer dict. */
  _readXrefSection(offset) {
    const probe = this._ascii(offset, 20);
    if (/^\s*xref/.test(probe)) return this._readXrefTable(offset);
    return this._readXrefStream(offset);
  }

  _readXrefTable(offset) {
    const parser = new Parser(this.bytes, offset);
    let tok = parser.lexer.nextToken();
    if (!(tok instanceof Command) || tok.op !== 'xref') return null;

    for (;;) {
      const save = parser.lexer.pos;
      tok = parser.lexer.nextToken();
      if (tok === EOF) return null;
      if (tok instanceof Command && tok.op === 'trailer') {
        const t = parser.parseObject();
        return t instanceof Dict ? t : null;
      }
      if (typeof tok !== 'number') { parser.lexer.pos = save; return null; }
      const start = tok;
      const count = parser.lexer.nextToken();
      if (typeof count !== 'number') return null;

      for (let i = 0; i < count; i++) {
        const f1 = parser.lexer.nextToken();
        const f2 = parser.lexer.nextToken();
        const f3 = parser.lexer.nextToken();
        if (typeof f1 !== 'number' || typeof f2 !== 'number') return null;
        const inUse = f3 instanceof Command && f3.op === 'n';
        const num = start + i;
        if (inUse && !this.xref.has(num)) {
          this.xref.set(num, { type: 'offset', offset: f1, gen: f2 });
        }
      }
    }
  }

  _readXrefStream(offset) {
    const parser = new Parser(this.bytes, offset);
    // Expect: N G obj << ... >> stream
    const t1 = parser.lexer.nextToken();
    const t2 = parser.lexer.nextToken();
    const t3 = parser.lexer.nextToken();
    if (typeof t1 !== 'number' || typeof t2 !== 'number' ||
        !(t3 instanceof Command) || t3.op !== 'obj') return null;

    const obj = parser.parseObject();
    if (!(obj instanceof StreamObj)) return null;
    const dict = obj.dict;

    const dec = decodeStream(obj, (v) => this.resolve(v));
    if (!dec.ok && dec.data.length === 0) return null;
    const data = dec.data;

    const w = (dict.get('W') || []).map((x) => this.resolve(x));
    if (w.length < 3) return null;
    const [w0, w1, w2] = w.map((x) => (typeof x === 'number' ? x : 0));
    const rowLen = w0 + w1 + w2;
    if (rowLen <= 0) return null;

    const size = this.resolve(dict.get('Size'));
    let index = this.resolve(dict.get('Index'));
    if (!Array.isArray(index)) index = [0, typeof size === 'number' ? size : 0];

    let pos = 0;
    const readField = (width, dflt) => {
      if (width === 0) return dflt;
      let v = 0;
      for (let k = 0; k < width; k++) v = v * 256 + (data[pos++] | 0);
      return v;
    };

    for (let s = 0; s + 1 < index.length; s += 2) {
      const start = this.resolve(index[s]);
      const count = this.resolve(index[s + 1]);
      for (let i = 0; i < count; i++) {
        if (pos + rowLen > data.length) break;
        const type = readField(w0, 1);
        const f2v = readField(w1, 0);
        const f3v = readField(w2, 0);
        const num = start + i;
        if (this.xref.has(num)) continue;
        if (type === 1) this.xref.set(num, { type: 'offset', offset: f2v, gen: f3v });
        else if (type === 2) this.xref.set(num, { type: 'instream', stmNum: f2v, idx: f3v });
        // type 0 = free
      }
    }
    return dict; // an xref stream's own dict doubles as the trailer
  }

  /**
   * Scan the whole file for `N G obj` headers. Serves two purposes: repairing files
   * with wrong xref offsets, and giving prior-revision documents something to read
   * when their xref is superseded.
   */
  _buildScanIndex() {
    this.scanIndex = new Map();
    const b = this.bytes;
    const OBJ = [0x6f, 0x62, 0x6a]; // 'obj'
    for (let i = 0; i + 2 < b.length; i++) {
      if (b[i] !== OBJ[0] || b[i + 1] !== OBJ[1] || b[i + 2] !== OBJ[2]) continue;
      const after = b[i + 3];
      if (after !== undefined && !(after === 0x20 || after === 0x0a || after === 0x0d ||
          after === 0x09 || after === 0x3c || after === 0x5b || after === 0x2f ||
          after === 0x25 || after === 0x28)) continue;

      // Walk backwards over: whitespace, generation digits, whitespace, object digits
      let p = i - 1;
      while (p >= 0 && (b[p] === 0x20 || b[p] === 0x0a || b[p] === 0x0d || b[p] === 0x09)) p--;
      const genEnd = p;
      while (p >= 0 && b[p] >= 0x30 && b[p] <= 0x39) p--;
      const genStart = p + 1;
      if (genStart > genEnd) continue;
      while (p >= 0 && (b[p] === 0x20 || b[p] === 0x0a || b[p] === 0x0d || b[p] === 0x09)) p--;
      const numEnd = p;
      while (p >= 0 && b[p] >= 0x30 && b[p] <= 0x39) p--;
      const numStart = p + 1;
      if (numStart > numEnd) continue;
      if (numEnd - numStart > 9) continue;

      let numS = '';
      for (let k = numStart; k <= numEnd; k++) numS += String.fromCharCode(b[k]);
      const num = parseInt(numS, 10);
      if (!Number.isFinite(num)) continue;
      // Later definitions win: an incremental update supersedes earlier objects.
      this.scanIndex.set(num, numStart);
    }
  }

  _detectEncryption() {
    for (const t of this.trailers) {
      const enc = t.get('Encrypt');
      if (enc) {
        this.encrypted = true;
        try { this.encryptDict = this.resolve(enc); } catch { this.encryptDict = null; }
        break;
      }
    }
  }

  // ------------------------------------------------------------- objects

  _ascii(pos, n) {
    let s = '';
    for (let i = pos; i < Math.min(pos + n, this.bytes.length); i++) s += String.fromCharCode(this.bytes[i]);
    return s;
  }

  /** Resolve an indirect reference (possibly chained) to a direct object. */
  resolve(obj, depth = 0) {
    if (!(obj instanceof Ref)) return obj;
    if (depth > 32) return null;
    return this.resolve(this.getObject(obj.num, obj.gen), depth + 1);
  }

  getObject(num) {
    if (this.cache.has(num)) return this.cache.get(num);
    if (this._resolving.has(num)) return null; // cycle
    this._resolving.add(num);
    let value = null;
    try {
      const entry = this.xref.get(num);
      if (entry && entry.type === 'offset') value = this._parseObjectAt(entry.offset, num);
      else if (entry && entry.type === 'instream') value = this._fromObjectStream(entry.stmNum, entry.idx, num);
      if (value === null && this.scanIndex && this.scanIndex.has(num)) {
        value = this._parseObjectAt(this.scanIndex.get(num), num);
        if (value !== null) this.recovered = true;
      }
      if (value === null) value = this._searchObjectStreamsFor(num);
    } catch (err) {
      this.warnings.push(`object ${num}: ${err.message}`);
      value = null;
    } finally {
      this._resolving.delete(num);
    }
    this.cache.set(num, value);
    return value;
  }

  _parseObjectAt(offset, expectNum) {
    if (!(offset >= 0 && offset < this.bytes.length)) return null;
    const parser = new Parser(this.bytes, offset, -1, {
      resolveStreamLength: (ref) => this.resolve(ref),
    });
    const t1 = parser.lexer.nextToken();
    const t2 = parser.lexer.nextToken();
    const t3 = parser.lexer.nextToken();
    if (typeof t1 !== 'number' || !(t3 instanceof Command) || t3.op !== 'obj') return null;
    if (expectNum !== undefined && t1 !== expectNum) return null;
    const v = parser.parseObject();
    return v === EOF ? null : v;
  }

  _getObjectStream(stmNum) {
    if (this.objStmCache.has(stmNum)) return this.objStmCache.get(stmNum);
    let parsed = null;
    try {
      const stm = this.resolve(new Ref(stmNum, 0));
      if (stm instanceof StreamObj) {
        const dec = decodeStream(stm, (v) => this.resolve(v));
        if (dec.data && dec.data.length) {
          const n = this.resolve(stm.dict.get('N')) || 0;
          const first = this.resolve(stm.dict.get('First')) || 0;
          const headParser = new Parser(dec.data, 0, first);
          const pairs = [];
          for (let i = 0; i < n; i++) {
            const objNum = headParser.lexer.nextToken();
            const off = headParser.lexer.nextToken();
            if (typeof objNum !== 'number' || typeof off !== 'number') break;
            pairs.push([objNum, off]);
          }
          parsed = { data: dec.data, first, pairs };
        }
      }
    } catch (err) {
      this.warnings.push(`object stream ${stmNum}: ${err.message}`);
    }
    this.objStmCache.set(stmNum, parsed);
    return parsed;
  }

  _fromObjectStream(stmNum, idx, wantNum) {
    const os = this._getObjectStream(stmNum);
    if (!os) return null;
    let entry = os.pairs[idx];
    if (!entry || (wantNum !== undefined && entry[0] !== wantNum)) {
      entry = os.pairs.find((p) => p[0] === wantNum);
    }
    if (!entry) return null;
    const p = new Parser(os.data, os.first + entry[1]);
    const v = p.parseObject();
    return v === EOF ? null : v;
  }

  /** Last resort: some files reference objects only reachable via object streams. */
  _searchObjectStreamsFor(num) {
    if (!this.scanIndex) return null;
    if (!this._objStmNums) {
      this._objStmNums = [];
      for (const [n, off] of this.scanIndex) {
        const probe = this._ascii(off, 400);
        if (probe.includes('/ObjStm')) this._objStmNums.push(n);
      }
    }
    for (const stmNum of this._objStmNums) {
      const os = this._getObjectStream(stmNum);
      if (!os) continue;
      const hit = os.pairs.findIndex((p) => p[0] === num);
      if (hit >= 0) return this._fromObjectStream(stmNum, hit, num);
    }
    return null;
  }

  /** Convenience: resolve a dictionary key in one step. */
  get(dict, key) {
    if (!(dict instanceof Dict) && !(dict instanceof StreamObj)) return undefined;
    const d = dict instanceof StreamObj ? dict.dict : dict;
    return this.resolve(d.get(key));
  }

  get trailer() { return this.trailers[0] || null; }

  getCatalog() {
    for (const t of this.trailers) {
      const root = this.resolve(t.get('Root'));
      if (root instanceof Dict && root.has('Pages')) return root;
      if (root instanceof Dict) return root;
    }
    // Repair path: find any object whose /Type is /Catalog
    if (this.scanIndex) {
      for (const [num, off] of this.scanIndex) {
        const probe = this._ascii(off, 300);
        if (probe.includes('/Catalog')) {
          const o = this.getObject(num);
          if (o instanceof Dict) return o;
        }
      }
    }
    return null;
  }

  getInfo() {
    for (const t of this.trailers) {
      const info = this.resolve(t.get('Info'));
      if (info instanceof Dict) return info;
    }
    return null;
  }

  /** Flattened page list with inherited attributes applied. */
  getPages() {
    if (this._pages) return this._pages;
    const pages = [];
    const cat = this.getCatalog();
    const rootPages = cat ? this.resolve(cat.get('Pages')) : null;
    const INHERITED = ['Resources', 'MediaBox', 'CropBox', 'Rotate'];

    const walk = (node, inherited, depth, seen) => {
      if (!(node instanceof Dict) || depth > 64 || pages.length > 10000) return;
      const inh = { ...inherited };
      for (const k of INHERITED) if (node.has(k)) inh[k] = node.get(k);

      const type = this.resolve(node.get('Type'));
      const kids = this.resolve(node.get('Kids'));
      if (Array.isArray(kids) && (!(type instanceof Name) || type.name !== 'Page')) {
        for (const kidRef of kids) {
          const key = kidRef instanceof Ref ? kidRef.key : null;
          if (key && seen.has(key)) continue;
          if (key) seen.add(key);
          walk(this.resolve(kidRef), inh, depth + 1, seen);
        }
        return;
      }
      for (const k of INHERITED) if (!node.has(k) && inh[k] !== undefined) node.set(k, inh[k]);
      pages.push(node);
    };

    if (rootPages) walk(rootPages, {}, 0, new Set());
    if (pages.length === 0 && this.scanIndex) {
      // Repair path: collect anything that declares /Type /Page
      for (const [num, off] of this.scanIndex) {
        const probe = this._ascii(off, 400);
        if (/\/Type\s*\/Page[^s]/.test(probe)) {
          const o = this.getObject(num);
          if (o instanceof Dict) pages.push(o);
        }
      }
      if (pages.length) this.warnings.push('page tree unreadable; pages recovered by scanning');
    }
    this._pages = pages;
    return pages;
  }

  /** Concatenated, decoded content stream bytes for a page. */
  getPageContent(page) {
    const contents = this.resolve(page.get('Contents'));
    const parts = [];
    const push = (obj) => {
      const s = this.resolve(obj);
      if (s instanceof StreamObj) {
        const dec = decodeStream(s, (v) => this.resolve(v));
        if (dec.data && dec.data.length) parts.push(dec.data);
      }
    };
    if (Array.isArray(contents)) contents.forEach(push);
    else push(contents);

    if (parts.length === 0) return new Uint8Array(0);
    if (parts.length === 1) return parts[0];
    let total = 0;
    for (const p of parts) total += p.length + 1;
    const out = new Uint8Array(total);
    let o = 0;
    for (const p of parts) { out.set(p, o); o += p.length; out[o++] = 0x0a; }
    return out;
  }

  // ----------------------------------------------------------- revisions

  /**
   * Split the file into incremental-update generations.
   *
   * Every `%%EOF` marks the end of a revision; because updates are appended, the
   * bytes from 0 to that marker are a complete, loadable PDF of that generation.
   */
  getRevisions() {
    if (this._revisions) return this._revisions;
    const marks = [];
    let from = 0;
    for (;;) {
      const idx = indexOfBytes(this.bytes, '%%EOF', from);
      if (idx < 0) break;
      marks.push(idx + 5);
      from = idx + 5;
    }
    // A trailing %%EOF at (near) end-of-file is the current revision, not a prior one.
    const revisions = marks.map((end, i) => ({
      index: i,
      endOffset: end,
      isFinal: i === marks.length - 1,
      bytes: this.bytes.subarray(0, end),
    }));
    this._revisions = revisions;
    return revisions;
  }

  /** How many *prior* generations exist (0 for a normally-saved file). */
  get priorRevisionCount() {
    return Math.max(0, this.getRevisions().length - 1);
  }
}

module.exports = { PDFDocument };
