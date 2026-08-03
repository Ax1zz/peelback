/**
 * Text-layer leak checks: content that exists in the file but that a reader
 * cannot see -- because something was drawn over it, because it was painted
 * invisibly, or because it sits outside the visible page area.
 */

'use strict';

const { Name, Dict } = require('../lexer.js');

const MIN_COVER_FRACTION = 0.6;   // how much of a glyph box must sit under a rect
const MIN_CONTRAST = 0.30;        // luminance gap below which text is unreadable
const OPAQUE_ALPHA = 0.85;

function rectOf(arr) {
  if (!Array.isArray(arr) || arr.length < 4) return null;
  const n = arr.map((v) => (typeof v === 'number' ? v : NaN));
  if (n.some((v) => !Number.isFinite(v))) return null;
  const x0 = Math.min(n[0], n[2]), x1 = Math.max(n[0], n[2]);
  const y0 = Math.min(n[1], n[3]), y1 = Math.max(n[1], n[3]);
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

function pageBoxes(doc, page) {
  const media = rectOf(doc.get(page, 'MediaBox')) || { x: 0, y: 0, w: 612, h: 792 };
  const cropRaw = rectOf(doc.get(page, 'CropBox'));
  // Per spec the crop box is intersected with the media box.
  let crop = cropRaw ? {
    x: Math.max(cropRaw.x, media.x),
    y: Math.max(cropRaw.y, media.y),
    x1: Math.min(cropRaw.x + cropRaw.w, media.x + media.w),
    y1: Math.min(cropRaw.y + cropRaw.h, media.y + media.h),
  } : null;
  if (crop) crop = { x: crop.x, y: crop.y, w: crop.x1 - crop.x, h: crop.y1 - crop.y };
  return { media, crop: crop && crop.w > 0 && crop.h > 0 ? crop : null, cropDeclared: !!cropRaw };
}

function intersectArea(a, b) {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const x1 = Math.min(a.x + a.w, b.x + b.w);
  const y1 = Math.min(a.y + a.h, b.y + b.h);
  if (x1 <= x || y1 <= y) return 0;
  return (x1 - x) * (y1 - y);
}

function tidy(s, max = 240) {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max) + '…' : t;
}

/**
 * Merge adjacent runs that were hidden by the same rectangle into readable phrases.
 *
 * Rows are quantised before sorting. Comparing raw y with a tolerance produces a
 * non-transitive comparator (a≈b, b≈c, but a≉c), which is undefined behaviour for
 * Array.sort and can silently scramble the recovered text.
 */
function mergeRuns(runs) {
  const ROW = 2.5;
  const sorted = runs
    .slice()
    .sort((a, b) => {
      const ra = Math.round(a.y / ROW);
      const rb = Math.round(b.y / ROW);
      if (ra !== rb) return rb - ra; // top of page first
      return a.x - b.x;
    });
  const out = [];
  let cur = null;
  for (const r of sorted) {
    if (cur && Math.abs(r.y - cur.y) <= 2 && r.x - (cur.x + cur.w) < Math.max(6, cur.h * 0.8)) {
      const gap = r.x - (cur.x + cur.w) > cur.h * 0.18 ? ' ' : '';
      cur.text += gap + r.text;
      cur.w = r.x + r.w - cur.x;
    } else {
      if (cur) out.push(cur);
      cur = { ...r };
    }
  }
  if (cur) out.push(cur);
  return out;
}

function checkCoveredText(ctx) {
  const findings = [];
  for (const pg of ctx.pages) {
    const covers = pg.rects.filter((r) => r.alpha >= OPAQUE_ALPHA && r.w > 1 && r.h > 1);
    if (!covers.length || !pg.textRuns.length) continue;

    const hidden = [];
    for (const run of pg.textRuns) {
      if (run.renderMode === 3 || run.renderMode === 7) continue; // handled by the invisible-text check
      const area = Math.max(run.w * run.h, 1e-6);
      for (const rect of covers) {
        if (rect.seq < run.seq) continue;            // drawn before the text: it is a background
        const frac = intersectArea(run, rect) / area;
        if (frac < MIN_COVER_FRACTION) continue;
        const textLum = run.fillLum === null || run.fillLum === undefined ? 0 : run.fillLum;
        if (Math.abs(rect.lum - textLum) >= MIN_CONTRAST) continue; // still legible on top
        hidden.push({ ...run, rect });
        break;
      }
    }
    if (!hidden.length) continue;

    const merged = mergeRuns(hidden);
    const phrases = merged.map((m) => tidy(m.text)).filter((s) => s.length > 0);
    if (!phrases.length) continue;

    findings.push({
      id: 'covered-text',
      severity: 'critical',
      title: 'Text is still readable underneath a filled shape',
      page: pg.number,
      count: phrases.length,
      detail:
        'Text remains in the page content stream beneath an opaque shape of the same colour. ' +
        'It is not visible on screen, but anyone can recover it by selecting and copying the ' +
        'page, or by running a text-extraction tool. This is the classic redaction failure.',
      evidence: phrases.slice(0, 40),
      truncatedEvidence: phrases.length > 40,
    });
  }
  return findings;
}

function checkInvisibleText(ctx) {
  const findings = [];
  for (const pg of ctx.pages) {
    const invisible = [];
    const whiteOnWhite = [];

    for (const run of pg.textRuns) {
      if (run.renderMode === 3 || run.renderMode === 7) { invisible.push(run); continue; }
      const lum = run.fillLum === null || run.fillLum === undefined ? 0 : run.fillLum;
      if (lum < 0.88) continue;
      // Light text is only a problem if nothing dark sits behind it.
      const hasDarkBacking = pg.rects.some(
        (r) => r.seq < run.seq && r.alpha >= OPAQUE_ALPHA && r.lum < 0.6 &&
               intersectArea(run, r) / Math.max(run.w * run.h, 1e-6) > 0.5,
      );
      if (!hasDarkBacking) whiteOnWhite.push(run);
    }

    if (invisible.length) {
      const phrases = mergeRuns(invisible).map((m) => tidy(m.text)).filter(Boolean);
      if (phrases.length) {
        // Every OCR scanner in existence lays an invisible text layer over the page
        // image. Calling that CRITICAL would light up every scanned document a law
        // firm owns, and a tool that cries wolf on routine files gets ignored --
        // which is far more dangerous than the finding it was trying to make.
        const visibleRuns = pg.textRuns.length - invisible.length;
        const looksLikeOcrLayer =
          pg.hasImages && invisible.length >= 5 && visibleRuns <= invisible.length * 0.1;

        findings.push({
          id: 'invisible-text',
          severity: looksLikeOcrLayer ? 'low' : 'critical',
          title: looksLikeOcrLayer
            ? 'Invisible text layer over a scanned page (probably OCR)'
            : 'Text is painted in invisible rendering mode',
          page: pg.number,
          count: phrases.length,
          detail: looksLikeOcrLayer
            ? 'This page is an image with an invisible text layer on top, which is what OCR ' +
              'software produces. That is normal and usually intentional. It is listed because ' +
              'the text is fully extractable: if the page image was redacted after OCR ran, the ' +
              'original words are still here. Read the recovered text below and confirm it ' +
              'matches what the page actually shows.'
            : 'This text uses PDF text rendering mode 3 (invisible) or 7 (clip-only). It never ' +
              'appears on screen or in print, but it is fully present in the file and extracts ' +
              'cleanly. This page has no scanned image, so an OCR layer does not explain it.',
          evidence: phrases.slice(0, 40),
          truncatedEvidence: phrases.length > 40,
        });
      }
    }

    if (whiteOnWhite.length) {
      const phrases = mergeRuns(whiteOnWhite).map((m) => tidy(m.text)).filter(Boolean);
      if (phrases.length) {
        findings.push({
          id: 'low-contrast-text',
          severity: 'high',
          title: 'Near-white text with nothing dark behind it',
          page: pg.number,
          count: phrases.length,
          detail:
            'This text is almost white and does not sit on a darker shape, so on a white page it ' +
            'is effectively invisible while remaining fully extractable.',
          evidence: phrases.slice(0, 30),
          truncatedEvidence: phrases.length > 30,
        });
      }
    }
  }
  return findings;
}

function checkOffPageText(ctx) {
  const findings = [];
  for (const pg of ctx.pages) {
    // Deliberately the media box, not the crop box: text merely outside the crop is
    // reported by checkOffCanvasContent, and reporting it twice is noise.
    const visible = pg.media;
    if (!visible) continue;
    const pad = 1;
    const box = { x: visible.x - pad, y: visible.y - pad, w: visible.w + pad * 2, h: visible.h + pad * 2 };
    const outside = pg.textRuns.filter(
      (r) => intersectArea(r, box) / Math.max(r.w * r.h, 1e-6) < 0.05,
    );
    if (!outside.length) continue;
    const phrases = mergeRuns(outside).map((m) => tidy(m.text)).filter(Boolean);
    if (!phrases.length) continue;
    findings.push({
      id: 'off-page-text',
      severity: 'high',
      title: 'Text positioned outside the visible page area',
      page: pg.number,
      count: phrases.length,
      detail:
        'This text is placed beyond the edges of the page box, so no viewer displays it. ' +
        'It is still part of the page content and extracts normally.',
      evidence: phrases.slice(0, 30),
      truncatedEvidence: phrases.length > 30,
    });
  }
  return findings;
}

function checkOffCanvasContent(ctx) {
  const findings = [];
  for (const pg of ctx.pages) {
    if (!pg.crop || !pg.cropDeclared) continue;
    const m = pg.media, c = pg.crop;
    const trimmed =
      c.x > m.x + 0.5 || c.y > m.y + 0.5 ||
      c.x + c.w < m.x + m.w - 0.5 || c.y + c.h < m.y + m.h - 0.5;
    if (!trimmed) continue;

    const inMargin = pg.textRuns.filter((r) => {
      const insideCrop = intersectArea(r, c) / Math.max(r.w * r.h, 1e-6);
      const insideMedia = intersectArea(r, m) / Math.max(r.w * r.h, 1e-6);
      return insideCrop < 0.05 && insideMedia > 0.3;
    });

    const phrases = mergeRuns(inMargin).map((x) => tidy(x.text)).filter(Boolean);

    // A crop box a few points inside the media box is routine print trim, present in a
    // large share of professionally produced PDFs. Reporting every one of those trains
    // the reader to skip this check, so stay quiet unless something is actually hidden
    // there or the trimmed region is big enough to hold real content.
    const trimmedArea = m.w * m.h - c.w * c.h;
    const trimmedFraction = trimmedArea / Math.max(m.w * m.h, 1);
    if (!phrases.length && trimmedFraction < 0.08) continue;

    findings.push({
      id: 'off-canvas-content',
      severity: phrases.length ? 'high' : 'low',
      title: phrases.length
        ? 'Text hidden in the area cropped out of view'
        : 'Page is cropped, so content may lie outside the visible area',
      page: pg.number,
      count: phrases.length,
      detail:
        `The crop box (${fmtBox(c)}) is smaller than the media box (${fmtBox(m)}). Cropping only ` +
        'changes what is displayed; anything in the trimmed margin is still in the file and is ' +
        'revealed by resetting the crop box. ' +
        (phrases.length
          ? 'Extractable text was found in the trimmed margin.'
          : 'No text was found in the trimmed margin, but images and vector art may still be there.'),
      evidence: phrases.slice(0, 20),
      truncatedEvidence: phrases.length > 20,
    });
  }
  return findings;
}

function fmtBox(b) {
  const r = (v) => Math.round(v * 10) / 10;
  return `${r(b.w)}×${r(b.h)} at ${r(b.x)},${r(b.y)}`;
}

module.exports = {
  checkCoveredText, checkInvisibleText, checkOffPageText, checkOffCanvasContent,
  pageBoxes, intersectArea, mergeRuns, tidy,
};
