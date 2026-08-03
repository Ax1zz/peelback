/**
 * Content-stream interpreter.
 *
 * Walks a page's operator stream maintaining the graphics and text state, and emits
 * two things the leak checks need: positioned text runs (with render mode and fill
 * colour) and filled rectangles (with colour and opacity). Everything else about
 * rendering is deliberately ignored -- Peelback never draws a pixel.
 */

'use strict';

const { Name, Ref, PDFString, Dict, StreamObj, Command, Lexer, EOF } = require('./lexer.js');
const { decodeStream } = require('./filters.js');
const { stdWidths } = require('./stdfonts.js');

// ---------------------------------------------------------------- matrices

function mul(a, b) {
  // [a b 0; c d 0; e f 1] row-vector convention, as PDF uses.
  return [
    a[0] * b[0] + a[1] * b[2],
    a[0] * b[1] + a[1] * b[3],
    a[2] * b[0] + a[3] * b[2],
    a[2] * b[1] + a[3] * b[3],
    a[4] * b[0] + a[5] * b[2] + b[4],
    a[4] * b[1] + a[5] * b[3] + b[5],
  ];
}
function apply(m, x, y) {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}
const IDENTITY = [1, 0, 0, 1, 0, 0];

// ------------------------------------------------------------------ colour

/**
 * Reduce a named colour space to the family we need for luminance.
 *
 * The important case is Separation and DeviceN: those components are *ink amounts*,
 * so a tint of 1.0 is solid ink (dark) and 0.0 is bare paper (light) -- the exact
 * inverse of DeviceGray. Print-oriented workflows draw redaction boxes in a spot
 * black separation, and reading that as white would make a real redaction invisible
 * to the covered-text check.
 */
function resolveColorSpace(doc, resDict, name) {
  if (name === 'DeviceGray' || name === 'G') return 'DeviceGray';
  if (name === 'DeviceRGB' || name === 'RGB') return 'DeviceRGB';
  if (name === 'DeviceCMYK' || name === 'CMYK') return 'DeviceCMYK';
  if (name === 'Pattern') return 'Unknown';

  let cs = null;
  try {
    const spaces = doc.get(resDict, 'ColorSpace');
    if (spaces instanceof Dict) cs = doc.resolve(spaces.get(name));
  } catch { /* unresolvable resource */ }
  if (!cs) return 'Unknown';

  if (cs instanceof Name) return resolveColorSpace(doc, null, cs.name);
  if (!Array.isArray(cs) || !cs.length) return 'Unknown';

  const head = doc.resolve(cs[0]);
  const family = head instanceof Name ? head.name : '';
  switch (family) {
    case 'Separation':
    case 'DeviceN':
      return 'Tint';
    case 'CalGray':
      return 'DeviceGray';
    case 'CalRGB':
      return 'DeviceRGB';
    case 'Lab':
      return 'Lab';
    case 'ICCBased': {
      const stream = doc.resolve(cs[1]);
      const n = stream && stream.dict ? doc.resolve(stream.dict.get('N')) : null;
      if (n === 1) return 'DeviceGray';
      if (n === 3) return 'DeviceRGB';
      if (n === 4) return 'DeviceCMYK';
      return 'Unknown';
    }
    case 'Indexed':
    case 'Pattern':
    default:
      return 'Unknown';
  }
}

/** Normalise a colour operand list to greyscale luminance in [0,1], or null if unknown. */
function toLuminance(comps, family) {
  if (!comps || !comps.length) return null;
  const n = comps.map((c) => (typeof c === 'number' ? c : 0));

  if (family === 'Tint') {
    // Ink coverage: take the heaviest component, since any full-tint channel is dark.
    return 1 - Math.min(1, Math.max(0, Math.max(...n)));
  }
  if (family === 'Lab') return Math.min(1, Math.max(0, n[0] / 100));

  if (family === 'DeviceCMYK' || (family !== 'DeviceRGB' && family !== 'DeviceGray' && n.length === 4)) {
    const [c, m, y, k] = n;
    const r = 1 - Math.min(1, c + k);
    const g = 1 - Math.min(1, m + k);
    const b = 1 - Math.min(1, y + k);
    return 0.299 * r + 0.587 * g + 0.114 * b;
  }
  if (family === 'DeviceRGB' || n.length === 3) {
    return 0.299 * n[0] + 0.587 * n[1] + 0.114 * n[2];
  }
  if (n.length === 1) return Math.min(1, Math.max(0, n[0]));
  return null;
}

// -------------------------------------------------------------- font model

const STD_WIDTH_DEFAULT = 0.5;

function parseToUnicode(bytes) {
  // Minimal CMap reader: enough for bfchar/bfrange, which is all ToUnicode uses.
  const map = new Map();
  const lex = new Lexer(bytes, 0);
  const stack = [];
  // A bfchar destination is UTF-16BE: pairs of bytes, possibly a surrogate pair for
  // one astral character. A single stray byte is a malformed-but-common case.
  const hexToStr = (s) => {
    const b = s.bytes;
    if (b.length === 1) return String.fromCharCode(b[0]);
    let out = '';
    for (let i = 0; i + 1 < b.length; i += 2) out += String.fromCharCode((b[i] << 8) | b[i + 1]);
    return out;
  };
  const hexToInt = (s) => {
    let v = 0;
    for (let i = 0; i < s.bytes.length; i++) v = (v << 8) | s.bytes[i];
    return v >>> 0;
  };

  for (let guard = 0; guard < 500000; guard++) {
    const t = lex.nextToken();
    if (t === EOF) break;
    if (t instanceof Command) {
      if (t.op === 'endbfchar') {
        for (let i = 0; i + 1 < stack.length; i += 2) {
          const src = stack[i], dst = stack[i + 1];
          if (src instanceof PDFString && dst instanceof PDFString) {
            map.set(hexToInt(src), hexToStr(dst));
          }
        }
        stack.length = 0;
      } else if (t.op === 'endbfrange') {
        for (let i = 0; i + 2 < stack.length; i += 3) {
          const lo = stack[i], hi = stack[i + 1], dst = stack[i + 2];
          if (!(lo instanceof PDFString) || !(hi instanceof PDFString)) continue;
          const a = hexToInt(lo), b = hexToInt(hi);
          if (b - a > 65535) continue;
          if (dst instanceof PDFString) {
            const base = hexToStr(dst);
            const baseCode = base.charCodeAt(base.length - 1) || 0;
            for (let c = a; c <= b; c++) {
              map.set(c, base.slice(0, -1) + String.fromCharCode(baseCode + (c - a)));
            }
          } else if (Array.isArray(dst)) {
            for (let c = a; c <= b && c - a < dst.length; c++) {
              const d = dst[c - a];
              if (d instanceof PDFString) map.set(c, hexToStr(d));
            }
          }
        }
        stack.length = 0;
      } else if (t.op === 'beginbfchar' || t.op === 'beginbfrange') {
        stack.length = 0;
      } else if (t.op === '[') {
        // collect array of hex strings
        const arr = [];
        for (let g2 = 0; g2 < 70000; g2++) {
          const t2 = lex.nextToken();
          if (t2 === EOF) break;
          if (t2 instanceof Command && t2.op === ']') break;
          arr.push(t2);
        }
        stack.push(arr);
      }
      continue;
    }
    stack.push(t);
    if (stack.length > 3000) stack.splice(0, 1500);
  }
  return map;
}

function buildFont(doc, fontDict) {
  const font = {
    widths: new Map(),
    defaultWidth: STD_WIDTH_DEFAULT,
    twoByte: false,
    toUnicode: null,
    name: null,
    widthsKnown: false,
  };
  if (!(fontDict instanceof Dict)) return font;

  const base = doc.resolve(fontDict.get('BaseFont'));
  if (base instanceof Name) {
    font.name = base.name;
    if (/Courier|Mono/i.test(base.name)) font.defaultWidth = 0.6;
  }

  const subtype = doc.resolve(fontDict.get('Subtype'));
  const stName = subtype instanceof Name ? subtype.name : '';

  const enc = doc.resolve(fontDict.get('Encoding'));
  if (enc instanceof Name && /Identity-[HV]/.test(enc.name)) font.twoByte = true;
  if (stName === 'Type0') font.twoByte = true;

  const tu = doc.resolve(fontDict.get('ToUnicode'));
  if (tu instanceof StreamObj) {
    try {
      const dec = decodeStream(tu, (v) => doc.resolve(v));
      if (dec.data && dec.data.length) font.toUnicode = parseToUnicode(dec.data);
    } catch { /* ToUnicode is a nicety, not a requirement */ }
  }

  if (stName === 'Type0') {
    const desc = doc.resolve(fontDict.get('DescendantFonts'));
    const d0 = Array.isArray(desc) ? doc.resolve(desc[0]) : null;
    if (d0 instanceof Dict) {
      const dw = doc.resolve(d0.get('DW'));
      font.defaultWidth = typeof dw === 'number' ? dw / 1000 : 1.0;
      const w = doc.resolve(d0.get('W'));
      if (Array.isArray(w)) {
        font.widthsKnown = true;
        for (let i = 0; i < w.length; ) {
          const first = doc.resolve(w[i]);
          const second = doc.resolve(w[i + 1]);
          if (Array.isArray(second)) {
            for (let k = 0; k < second.length; k++) {
              const wv = doc.resolve(second[k]);
              if (typeof wv === 'number') font.widths.set(first + k, wv / 1000);
            }
            i += 2;
          } else {
            const wv = doc.resolve(w[i + 2]);
            if (typeof second === 'number' && typeof wv === 'number') {
              const span = Math.min(second - first, 65535);
              for (let c = 0; c <= span; c++) font.widths.set(first + c, wv / 1000);
            }
            i += 3;
          }
        }
      }
    }
    return font;
  }

  const firstChar = doc.resolve(fontDict.get('FirstChar'));
  const widths = doc.resolve(fontDict.get('Widths'));
  if (Array.isArray(widths) && typeof firstChar === 'number' && widths.length) {
    font.widthsKnown = true;
    for (let i = 0; i < widths.length; i++) {
      const wv = doc.resolve(widths[i]);
      if (typeof wv === 'number') font.widths.set(firstChar + i, wv / 1000);
    }
  } else {
    // Standard-14 fonts are permitted to omit /Widths because every reader knows
    // their metrics. Use the real AFM numbers rather than guessing.
    const table = stdWidths(font.name);
    if (table) {
      font.widthsKnown = true;
      for (let i = 0; i < table.length; i++) font.widths.set(32 + i, table[i] / 1000);
      const sum = table.reduce((a, b) => a + b, 0);
      font.defaultWidth = sum / table.length / 1000;
    }
  }
  const fd = doc.resolve(fontDict.get('FontDescriptor'));
  if (fd instanceof Dict) {
    const mw = doc.resolve(fd.get('MissingWidth'));
    if (typeof mw === 'number' && mw > 0) font.defaultWidth = mw / 1000;
  }
  return font;
}

function decodeCodes(font, bytes) {
  const codes = [];
  if (font.twoByte) {
    for (let i = 0; i + 1 < bytes.length; i += 2) codes.push((bytes[i] << 8) | bytes[i + 1]);
    if (bytes.length % 2) codes.push(bytes[bytes.length - 1]);
  } else {
    for (let i = 0; i < bytes.length; i++) codes.push(bytes[i]);
  }
  return codes;
}

function codeToChar(font, code) {
  if (font.toUnicode) {
    const s = font.toUnicode.get(code);
    if (s !== undefined) return s;
  }
  if (font.twoByte) return code >= 32 && code < 0xd800 ? String.fromCharCode(code) : '';
  // WinAnsi/Standard encodings agree with Latin-1 across the printable range.
  if (code >= 32 && code !== 127) return String.fromCharCode(code);
  return '';
}

// ------------------------------------------------------------ interpreter

const MAX_OPS = 400000;
const MAX_TEXT_RUNS = 60000;
const MAX_RECTS = 40000;

/**
 * @returns {{textRuns: Array, rects: Array, ops: number, truncated: boolean,
 *            hasImages: boolean, usedFallbackWidths: boolean}}
 */
function interpretContent(doc, contentBytes, resources, initialCTM) {
  const textRuns = [];
  const rects = [];
  let opCount = 0;
  let truncated = false;
  let hasImages = false;
  let usedFallbackWidths = false;
  // Monotonic paint counter. Draw order decides whether a rectangle is a background
  // (drawn before the text) or a cover (drawn after it) -- the whole covered-text
  // check hinges on this distinction.
  let seq = 0;

  const fontCache = new Map();

  function getFont(resDict, nameStr) {
    const key = (resDict && resDict.__id ? resDict.__id : 'r') + '/' + nameStr;
    if (fontCache.has(key)) return fontCache.get(key);
    let f = null;
    const fonts = doc.get(resDict, 'Font');
    if (fonts instanceof Dict) f = buildFont(doc, doc.resolve(fonts.get(nameStr)));
    if (!f) f = buildFont(doc, null);
    if (!f.widthsKnown) usedFallbackWidths = true;
    fontCache.set(key, f);
    return f;
  }

  function run(bytes, resDict, ctm, depth, formsSeen) {
    if (depth > 12) return;
    const lex = new Lexer(bytes, 0);
    const stack = [];

    // Graphics state
    let gs = {
      ctm: ctm.slice(),
      fillLum: 0, fillFamily: 'DeviceGray', fillComps: [0],
      fillAlpha: 1,
      strokeLum: 0,
    };
    const gsStack = [];

    // Text state (persists across BT/ET for Tf, Tr etc. per spec)
    let font = null;
    let fontSize = 0;
    let charSpacing = 0, wordSpacing = 0, hScale = 1, leading = 0, rise = 0, renderMode = 0;
    let tm = IDENTITY.slice(), tlm = IDENTITY.slice();

    let pendingPath = [];

    const showText = (strBytes) => {
      if (textRuns.length >= MAX_TEXT_RUNS) { truncated = true; return; }
      if (!font) font = buildFont(doc, null);
      const codes = decodeCodes(font, strBytes);
      let text = '';
      let advance = 0;
      for (const code of codes) {
        const w = font.widths.has(code) ? font.widths.get(code) : font.defaultWidth;
        text += codeToChar(font, code);
        let a = w * fontSize + charSpacing;
        if (!font.twoByte && code === 32) a += wordSpacing;
        advance += a * hScale;
      }
      if (text.length === 0 && advance === 0) return;

      const trm = mul([fontSize * hScale, 0, 0, fontSize, 0, rise], mul(tm, gs.ctm));
      const [x0, y0] = apply(mul(tm, gs.ctm), 0, rise);
      const [x1] = apply(mul(tm, gs.ctm), advance, rise);

      // Approximate glyph box: baseline to ascender, with a small descender allowance.
      const scaleY = Math.hypot(trm[2], trm[3]) || Math.abs(fontSize) || 1;
      const height = scaleY;
      const width = Math.abs(x1 - x0) || Math.abs(advance * (Math.hypot(trm[0], trm[1]) / (fontSize || 1)));

      if (text.trim().length > 0) {
        textRuns.push({
          seq: seq++,
          text,
          x: Math.min(x0, x1),
          y: y0 - height * 0.2,
          w: width,
          h: height * 1.05,
          renderMode,
          fillLum: gs.fillLum,
          fillAlpha: gs.fillAlpha,
          fontName: font.name,
          fontSize: Math.abs(scaleY),
          widthsKnown: font.widthsKnown,
        });
      }
      // Advance the text matrix
      tm = mul([1, 0, 0, 1, advance, 0], tm);
    };

    for (;;) {
      if (++opCount > MAX_OPS) { truncated = true; return; }
      const t = lex.nextToken();
      if (t === EOF) break;

      if (!(t instanceof Command)) { stack.push(t); if (stack.length > 64) stack.shift(); continue; }
      const op = t.op;

      // Inline images: skip the binary payload wholesale.
      if (op === 'BI') {
        hasImages = true;
        const eiAt = findEI(bytes, lex.pos);
        lex.pos = eiAt < 0 ? bytes.length : eiAt + 2;
        stack.length = 0;
        continue;
      }
      if (op === '[') {
        const arr = [];
        for (let g = 0; g < 20000; g++) {
          const t2 = lex.nextToken();
          if (t2 === EOF) break;
          if (t2 instanceof Command && t2.op === ']') break;
          arr.push(t2);
        }
        stack.push(arr);
        continue;
      }
      if (op === '<<') {
        // Inline dictionary operand (e.g. for BDC). Consume to matching '>>'.
        for (let g = 0; g < 20000; g++) {
          const t2 = lex.nextToken();
          if (t2 === EOF) break;
          if (t2 instanceof Command && t2.op === '>>') break;
        }
        stack.push(new Dict());
        continue;
      }

      const num = (i) => {
        const v = stack[stack.length - i];
        return typeof v === 'number' ? v : 0;
      };

      switch (op) {
        case 'q': gsStack.push({ ...gs, ctm: gs.ctm.slice(), fillComps: gs.fillComps.slice() }); break;
        case 'Q': if (gsStack.length) gs = gsStack.pop(); break;
        case 'cm': gs.ctm = mul([num(6), num(5), num(4), num(3), num(2), num(1)], gs.ctm); break;

        case 'gs': {
          // ExtGState may carry fill alpha, which decides whether a rectangle hides anything.
          const egs = doc.get(resDict, 'ExtGState');
          const key = stack[stack.length - 1];
          if (egs instanceof Dict && key instanceof Name) {
            const g = doc.resolve(egs.get(key.name));
            if (g instanceof Dict) {
              const ca = doc.resolve(g.get('ca'));
              if (typeof ca === 'number') gs.fillAlpha = ca;
            }
          }
          break;
        }

        // Colour: fill
        case 'g': gs.fillFamily = 'DeviceGray'; gs.fillComps = [num(1)]; gs.fillLum = num(1); break;
        case 'rg': gs.fillFamily = 'DeviceRGB'; gs.fillComps = [num(3), num(2), num(1)];
          gs.fillLum = toLuminance(gs.fillComps, 'DeviceRGB'); break;
        case 'k': gs.fillFamily = 'DeviceCMYK'; gs.fillComps = [num(4), num(3), num(2), num(1)];
          gs.fillLum = toLuminance(gs.fillComps, 'DeviceCMYK'); break;
        case 'cs': {
          const n = stack[stack.length - 1];
          gs.fillFamily = n instanceof Name ? resolveColorSpace(doc, resDict, n.name) : 'Unknown';
          gs.fillComps = [0];
          // Separation/DeviceN measure INK, so tint 0 is blank paper, not black.
          gs.fillLum = gs.fillFamily === 'Tint' ? 1 : 0;
          break;
        }
        case 'sc': case 'scn': {
          const comps = [];
          for (let i = 0; i < stack.length; i++) if (typeof stack[i] === 'number') comps.push(stack[i]);
          if (!comps.length) break; // e.g. `/P0 scn` for a pattern fill
          const lum = toLuminance(comps, gs.fillFamily);
          if (lum !== null) gs.fillLum = lum;
          gs.fillComps = comps;
          break;
        }
        case 'G': gs.strokeLum = num(1); break;
        case 'RG': gs.strokeLum = toLuminance([num(3), num(2), num(1)], 'DeviceRGB'); break;
        case 'K': gs.strokeLum = toLuminance([num(4), num(3), num(2), num(1)], 'DeviceCMYK'); break;

        // Path construction
        case 're': {
          const x = num(4), y = num(3), w = num(2), h = num(1);
          pendingPath.push({ x, y, w, h });
          break;
        }
        case 'm': case 'l': case 'c': case 'v': case 'y': case 'h':
          // Non-rectangular paths are not tracked; a redaction drawn as a polygon is
          // reported by the generic "text with no visible contrast" heuristics instead.
          break;

        // Path painting
        case 'f': case 'F': case 'f*': case 'b': case 'b*': case 'B': case 'B*': {
          for (const r of pendingPath) {
            if (rects.length >= MAX_RECTS) { truncated = true; break; }
            const c0 = apply(gs.ctm, r.x, r.y);
            const c1 = apply(gs.ctm, r.x + r.w, r.y + r.h);
            const x = Math.min(c0[0], c1[0]);
            const y = Math.min(c0[1], c1[1]);
            const w = Math.abs(c1[0] - c0[0]);
            const h = Math.abs(c1[1] - c0[1]);
            rects.push({
              seq: seq++, x, y, w, h,
              lum: gs.fillLum === null ? 0 : gs.fillLum,
              alpha: gs.fillAlpha,
            });
          }
          pendingPath = [];
          break;
        }
        case 'S': case 's': case 'n': pendingPath = []; break;
        case 'W': case 'W*': break; // clipping is not modelled

        // Text
        case 'BT': tm = IDENTITY.slice(); tlm = IDENTITY.slice(); break;
        case 'ET': break;
        case 'Tf': {
          fontSize = num(1);
          const n = stack[stack.length - 2];
          if (n instanceof Name) font = getFont(resDict, n.name);
          break;
        }
        case 'Td': tlm = mul([1, 0, 0, 1, num(2), num(1)], tlm); tm = tlm.slice(); break;
        case 'TD': leading = -num(1); tlm = mul([1, 0, 0, 1, num(2), num(1)], tlm); tm = tlm.slice(); break;
        case 'Tm': tlm = [num(6), num(5), num(4), num(3), num(2), num(1)]; tm = tlm.slice(); break;
        case 'T*': tlm = mul([1, 0, 0, 1, 0, -leading], tlm); tm = tlm.slice(); break;
        case 'TL': leading = num(1); break;
        case 'Tc': charSpacing = num(1); break;
        case 'Tw': wordSpacing = num(1); break;
        case 'Tz': hScale = num(1) / 100; break;
        case 'Ts': rise = num(1); break;
        case 'Tr': renderMode = num(1); break;

        case 'Tj': {
          const s = stack[stack.length - 1];
          if (s instanceof PDFString) showText(s.bytes);
          break;
        }
        case "'": {
          tlm = mul([1, 0, 0, 1, 0, -leading], tlm); tm = tlm.slice();
          const s = stack[stack.length - 1];
          if (s instanceof PDFString) showText(s.bytes);
          break;
        }
        case '"': {
          wordSpacing = num(3); charSpacing = num(2);
          tlm = mul([1, 0, 0, 1, 0, -leading], tlm); tm = tlm.slice();
          const s = stack[stack.length - 1];
          if (s instanceof PDFString) showText(s.bytes);
          break;
        }
        case 'TJ': {
          const arr = stack[stack.length - 1];
          if (Array.isArray(arr)) {
            for (const el of arr) {
              if (el instanceof PDFString) showText(el.bytes);
              else if (typeof el === 'number') {
                const adj = (-el / 1000) * fontSize * hScale;
                tm = mul([1, 0, 0, 1, adj, 0], tm);
              }
            }
          }
          break;
        }

        case 'Do': {
          const n = stack[stack.length - 1];
          const xobjs = doc.get(resDict, 'XObject');
          if (n instanceof Name && xobjs instanceof Dict) {
            const ref = xobjs.get(n.name);
            const refKey = ref instanceof Ref ? ref.key : 'x' + n.name;
            const xo = doc.resolve(ref);
            if (xo instanceof StreamObj) {
              const st = doc.resolve(xo.dict.get('Subtype'));
              const stn = st instanceof Name ? st.name : '';
              if (stn === 'Image') {
                hasImages = true;
              } else if (stn === 'Form' && !formsSeen.has(refKey)) {
                formsSeen.add(refKey);
                try {
                  const dec = decodeStream(xo, (v) => doc.resolve(v));
                  if (dec.data && dec.data.length) {
                    const mtx = doc.resolve(xo.dict.get('Matrix'));
                    let sub = gs.ctm;
                    if (Array.isArray(mtx) && mtx.length === 6) {
                      sub = mul(mtx.map((v) => (typeof v === 'number' ? v : 0)), gs.ctm);
                    }
                    const subRes = doc.resolve(xo.dict.get('Resources')) || resDict;
                    run(dec.data, subRes, sub, depth + 1, formsSeen);
                  }
                } catch { /* a broken form XObject must not abort the page */ }
                formsSeen.delete(refKey);
              }
            }
          }
          break;
        }
        default: break;
      }
      stack.length = 0;
    }
  }

  try {
    run(contentBytes, resources, initialCTM || IDENTITY, 0, new Set());
  } catch (err) {
    truncated = true;
  }
  return { textRuns, rects, ops: opCount, truncated, hasImages, usedFallbackWidths };
}

function findEI(bytes, from) {
  // 'EI' delimited by whitespace on both sides, to avoid matching binary noise.
  for (let i = from; i + 1 < bytes.length; i++) {
    if (bytes[i] !== 0x45 || bytes[i + 1] !== 0x49) continue;
    const before = bytes[i - 1];
    const after = bytes[i + 2];
    const wsBefore = before === 0x20 || before === 0x0a || before === 0x0d || before === 0x09;
    const wsAfter = after === undefined || after === 0x20 || after === 0x0a ||
                    after === 0x0d || after === 0x09 || after === 0x2f || after === 0x5b;
    if (wsBefore && wsAfter) return i;
  }
  return -1;
}

module.exports = { interpretContent, mul, apply, IDENTITY, buildFont, parseToUnicode, toLuminance };
