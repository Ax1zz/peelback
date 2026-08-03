/**
 * Orchestrator: loads a PDF, runs every check, and returns a structured report.
 * A failure inside one check must never take down the rest of the audit.
 */

'use strict';

const { PDFDocument } = require('./document.js');
const { interpretContent } = require('./content.js');
const { Dict, Name, StreamObj } = require('./lexer.js');
const T = require('./checks/text.js');
const S = require('./checks/structure.js');
const R = require('./checks/revisions.js');

const SEVERITY_ORDER = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };
const VERSION = '1.0.0';

function buildPageContexts(doc, limits) {
  const pages = [];
  const list = doc.getPages();
  const max = Math.min(list.length, limits.maxPages);
  let anyFallbackWidths = false;
  let anyTruncated = false;

  for (let i = 0; i < max; i++) {
    const page = list[i];
    const boxes = T.pageBoxes(doc, page);
    let content = new Uint8Array(0);
    try { content = doc.getPageContent(page); } catch { /* unreadable page content */ }

    let res = { textRuns: [], rects: [], truncated: false, hasImages: false, usedFallbackWidths: false };
    if (content.length) {
      try {
        res = interpretContent(doc, content, doc.resolve(page.get('Resources')), null);
      } catch {
        res.truncated = true;
      }
    }
    if (res.usedFallbackWidths) anyFallbackWidths = true;
    if (res.truncated) anyTruncated = true;

    pages.push({
      number: i + 1,
      media: boxes.media,
      crop: boxes.crop,
      cropDeclared: boxes.cropDeclared,
      textRuns: res.textRuns,
      rects: res.rects,
      hasImages: res.hasImages,
      hasText: res.textRuns.length > 0,
    });
  }
  return { pages, anyFallbackWidths, anyTruncated, totalPages: list.length, analysedPages: max };
}

function safe(label, fn, warnings) {
  try {
    const r = fn();
    return Array.isArray(r) ? r : [];
  } catch (err) {
    warnings.push(`check "${label}" failed: ${err && err.message ? err.message : String(err)}`);
    return [];
  }
}

/**
 * @param {Uint8Array} bytes
 * @param {{maxPages?: number, filename?: string}} [options]
 */
function analyze(bytes, options = {}) {
  const started = Date.now();
  // Nullish, not falsy: maxPages 0 is a legitimate request, not "use the default".
  const limits = {
    maxPages: Number.isInteger(options.maxPages) && options.maxPages >= 0 ? options.maxPages : 200,
  };
  const warnings = [];
  const report = {
    tool: 'peelback',
    version: VERSION,
    filename: options.filename || null,
    bytes: bytes ? bytes.length : 0,
    findings: [],
    warnings,
    stats: {},
    ok: true,
  };

  if (!(bytes instanceof Uint8Array)) {
    report.ok = false;
    report.error = 'input is not a byte array';
    return report;
  }
  if (bytes.length < 32) {
    report.ok = false;
    report.error = 'file is too small to be a PDF';
    return report;
  }
  // A browser tab has a finite heap, and a forensic parse allocates several times the
  // file size. Refusing politely beats an out-of-memory crash that loses the report.
  const MAX_BYTES = options.maxBytes || 300 * 1024 * 1024;
  if (bytes.length > MAX_BYTES) {
    report.ok = false;
    report.error =
      `This file is ${(bytes.length / 1048576).toFixed(0)} MB, above the ` +
      `${Math.round(MAX_BYTES / 1048576)} MB limit for a single scan. Split it, or use the ` +
      'command-line version, which can be given a larger heap.';
    return report;
  }

  let doc;
  try {
    doc = PDFDocument.load(bytes);
  } catch (err) {
    report.ok = false;
    report.error = `could not parse the PDF: ${err && err.message ? err.message : String(err)}`;
    return report;
  }

  warnings.push(...doc.warnings);
  report.stats.pdfVersion = doc.version;
  report.stats.encrypted = doc.encrypted;

  if (doc.encrypted) {
    report.ok = false;
    report.error =
      'This PDF is encrypted. Peelback does not attempt decryption, and analysing it partially ' +
      'would give you false reassurance. Open it with its password, save an unencrypted copy, ' +
      'and scan that instead.';
    report.stats.revisions = doc.getRevisions().length;
    return report;
  }

  // A file we cannot really read must never be allowed to look clean. Silence from a
  // broken parse is the single most dangerous output this tool could produce.
  const structurallyUnreadable =
    doc.getPages().length === 0 &&
    (doc.version === null || doc.trailers.length === 0);
  if (structurallyUnreadable) {
    report.ok = false;
    report.error = doc.version === null
      ? 'This file does not look like a PDF: no %PDF- header and no page objects were found. ' +
        'Nothing was analysed, so treat this result as "unknown", not "safe".'
      : 'No pages could be read from this PDF. The file is damaged or uses a structure ' +
        'Peelback cannot parse. Nothing was analysed, so treat this result as "unknown".';
    return report;
  }

  const ctxInfo = buildPageContexts(doc, limits);
  const ctx = { pages: ctxInfo.pages };

  report.stats.pages = ctxInfo.totalPages;
  report.stats.pagesAnalysed = ctxInfo.analysedPages;
  report.stats.revisions = doc.getRevisions().length;
  report.stats.priorRevisions = doc.priorRevisionCount;
  report.stats.textRuns = ctxInfo.pages.reduce((n, p) => n + p.textRuns.length, 0);
  report.stats.recoveredXref = doc.recovered;

  if (ctxInfo.totalPages > ctxInfo.analysedPages) {
    warnings.push(
      `only the first ${ctxInfo.analysedPages} of ${ctxInfo.totalPages} pages were analysed ` +
      '(raise --max-pages to scan them all)',
    );
  }
  if (ctxInfo.anyTruncated) {
    warnings.push('at least one page hit an interpreter limit; results for that page may be incomplete');
  }
  if (ctxInfo.anyFallbackWidths) {
    warnings.push(
      'some fonts did not declare glyph widths, so text bounding boxes for them are estimated; ' +
      'a covered-text result on those fonts is approximate',
    );
  }

  const f = report.findings;

  // Integrity gate: if the cross-reference data was unusable we reconstructed the file
  // by scanning, which can miss objects entirely. Say so loudly rather than letting a
  // short findings list read as reassurance.
  const noEofMarker = doc.getRevisions().length === 0;
  if (doc.recovered || doc.trailers.length === 0 || noEofMarker) {
    const reasons = [];
    if (doc.trailers.length === 0) reasons.push('no usable trailer or cross-reference table');
    if (doc.recovered) reasons.push('object offsets were wrong, so objects were located by scanning');
    if (noEofMarker) reasons.push('no %%EOF marker, so the file is truncated');
    f.push({
      id: 'damaged-structure',
      severity: 'high',
      title: 'This file is damaged, so the audit is incomplete',
      page: null,
      count: reasons.length,
      detail:
        'Peelback had to repair the file structure in order to read anything at all. Parts of ' +
        'the document may not have been examined, which means an absence of findings here does ' +
        'NOT mean the file is safe. Repair or re-export the PDF and scan it again.',
      evidence: reasons,
    });
  }

  f.push(...safe('covered-text', () => T.checkCoveredText(ctx), warnings));
  f.push(...safe('invisible-text', () => T.checkInvisibleText(ctx), warnings));
  f.push(...safe('off-page-text', () => T.checkOffPageText(ctx), warnings));
  f.push(...safe('off-canvas', () => T.checkOffCanvasContent(ctx), warnings));
  f.push(...safe('revisions', () => R.checkRevisions(doc, PDFDocument, interpretContent), warnings));
  f.push(...safe('metadata', () => S.checkMetadata(doc), warnings));
  f.push(...safe('annotations', () => S.checkAnnotations(doc, doc.getPages()), warnings));
  f.push(...safe('form-fields', () => S.checkFormFields(doc), warnings));
  f.push(...safe('attachments', () => S.checkAttachments(doc), warnings));
  f.push(...safe('optional-content', () => S.checkOptionalContent(doc), warnings));
  f.push(...safe('active-content', () => S.checkActiveContent(doc), warnings));
  f.push(...safe('thumbnails', () => S.checkThumbnails(doc, doc.getPages()), warnings));
  f.push(...safe('outline', () => S.checkOutline(doc), warnings));

  // A page with no text layer cannot be audited for covered text at all -- say so
  // rather than letting a clean report imply safety.
  const imageOnly = ctxInfo.pages.filter((p) => !p.hasText && p.hasImages).map((p) => p.number);
  if (imageOnly.length) {
    f.push({
      id: 'image-only-pages',
      severity: 'info',
      title: `${imageOnly.length} page${imageOnly.length === 1 ? ' has' : 's have'} no extractable text`,
      page: null,
      count: imageOnly.length,
      detail:
        'These pages contain images but no text layer, which usually means they were scanned or ' +
        'rasterised. Peelback cannot check them for covered text because there is no text to ' +
        'find. Rasterising is generally a good sign for redaction safety, but any text baked ' +
        'into the image is beyond this tool — read those pages with your own eyes.',
      evidence: [`pages: ${imageOnly.slice(0, 60).join(', ')}${imageOnly.length > 60 ? ' …' : ''}`],
    });
  }

  f.sort((a, b) => {
    const s = SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity];
    if (s !== 0) return s;
    return (a.page || 0) - (b.page || 0);
  });

  report.summary = summarise(f);
  report.stats.elapsedMs = Date.now() - started;
  return report;
}

function summarise(findings) {
  const counts = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
  for (const x of findings) counts[x.severity] = (counts[x.severity] || 0) + 1;
  let verdict, headline;
  if (counts.critical > 0) {
    verdict = 'do-not-send';
    headline = 'Content is recoverable from this file. Do not publish it as-is.';
  } else if (counts.high > 0) {
    verdict = 'review';
    headline = 'Findings that could disclose more than you intend. Review before sending.';
  } else if (counts.medium > 0) {
    verdict = 'minor';
    headline = 'No hidden content found. Some routine metadata is present.';
  } else {
    verdict = 'clean';
    headline = 'Nothing recoverable was found.';
  }
  return { verdict, headline, counts, total: findings.length };
}

module.exports = { analyze, VERSION, SEVERITY_ORDER };
