/**
 * Incremental revision recovery.
 *
 * ISO 32000-2:2020 sect. 7.5.6 -- an incremental update appends new objects and a new
 * cross-reference section, then chains back to the previous one via /Prev. The original
 * bytes are never rewritten. Truncating the file at any earlier `%%EOF` therefore yields
 * a complete, loadable PDF of that earlier generation.
 *
 * The consequence people miss: if you redact a document and your editor saves
 * incrementally, the unredacted version is still inside the file you sent.
 *
 * No browser-based tool checks this. It is the reason Peelback parses PDF itself
 * instead of wrapping a rendering library.
 */

'use strict';

const { mergeRuns, pageBoxes, tidy } = require('./text.js');

const MAX_REVISIONS_ANALYSED = 12;
const MAX_PAGES_PER_REVISION = 40;
const MAX_LOST_PHRASES = 60;

/** Normalise for comparison: collapse whitespace, drop case and punctuation noise. */
function normalise(s) {
  return s
    .replace(/\s+/g, ' ')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .trim()
    .toLowerCase();
}

/**
 * Extract readable text lines from a document, ignoring nothing -- we want the
 * complete text layer of that generation, including anything covered or invisible,
 * because that is exactly what a recipient could recover.
 */
function extractLines(doc, interpretContent) {
  const lines = [];
  let pages;
  try { pages = doc.getPages(); } catch { return lines; }

  for (const page of pages.slice(0, MAX_PAGES_PER_REVISION)) {
    let content;
    try { content = doc.getPageContent(page); } catch { continue; }
    if (!content || !content.length) continue;
    let res;
    try {
      res = interpretContent(doc, content, doc.resolve(page.get('Resources')), null);
    } catch { continue; }
    for (const m of mergeRuns(res.textRuns)) {
      const t = m.text.replace(/\s+/g, ' ').trim();
      if (t.length >= 3) lines.push(t);
    }
  }
  return lines;
}

function checkRevisions(doc, PDFDocument, interpretContent) {
  const revisions = doc.getRevisions();
  if (revisions.length <= 1) return [];

  const priorCount = revisions.length - 1;
  const offsets = revisions.map((r) => r.endOffset);

  const findings = [];
  const summaryEvidence = revisions.map((r, i) => {
    const kb = (r.endOffset / 1024).toFixed(1);
    return `revision ${i + 1}${r.isFinal ? ' (current)' : ''}: ends at byte ${r.endOffset} (${kb} KB)`;
  });

  // Text of the current generation, used as the baseline for the diff.
  let finalLines = [];
  try { finalLines = extractLines(doc, interpretContent); } catch { /* leave empty */ }

  // Membership is a hash-set lookup, not a substring scan. The naive version --
  // `finalBlob.includes(line)` for every line of every prior revision -- is
  // O(prior_lines x document_size) and will hang the browser on a real filing.
  const finalSet = new Set(finalLines.map(normalise));
  const finalBlob = ' ' + finalLines.map(normalise).join(' | ') + ' ';
  const MAX_SUBSTRING_PROBES = 400;
  let substringProbes = 0;

  /** Did this line survive into the current revision? */
  function survives(n) {
    if (finalSet.has(n)) return true;
    // Merged runs can split differently between generations, so fall back to a
    // substring probe -- but only a bounded number of them.
    if (substringProbes >= MAX_SUBSTRING_PROBES) return false;
    substringProbes++;
    return finalBlob.includes(n);
  }

  const lostByRevision = [];
  let analysed = 0;
  let analysisFailed = 0;

  for (const rev of revisions) {
    if (rev.isFinal) continue;
    if (analysed >= MAX_REVISIONS_ANALYSED) break;
    analysed++;
    let priorDoc;
    try {
      priorDoc = PDFDocument.load(rev.bytes);
    } catch {
      analysisFailed++;
      continue;
    }
    if (priorDoc.encrypted) continue;

    let priorLines;
    try { priorLines = extractLines(priorDoc, interpretContent); } catch { analysisFailed++; continue; }

    const lost = [];
    const seen = new Set();
    let scanned = 0;
    for (const line of priorLines) {
      if (++scanned > 20000) break;   // hard bound on pathological documents
      const n = normalise(line);
      if (n.length < 8) continue;     // too short to be meaningful evidence
      if (seen.has(n)) continue;
      seen.add(n);
      if (survives(n)) continue;
      lost.push(line);
      if (lost.length >= MAX_LOST_PHRASES) break;
    }
    if (lost.length) {
      lostByRevision.push({ index: rev.index + 1, endOffset: rev.endOffset, lost });
    }
  }

  const totalLost = lostByRevision.reduce((n, r) => n + r.lost.length, 0);

  if (totalLost > 0) {
    const evidence = [];
    for (const r of lostByRevision) {
      evidence.push(`— from revision ${r.index} (bytes 0–${r.endOffset}):`);
      for (const l of r.lost.slice(0, 25)) evidence.push(`    ${tidy(l, 220)}`);
    }
    findings.push({
      id: 'prior-revision-content',
      severity: 'critical',
      title: 'An earlier version of this document is still inside the file',
      page: null,
      count: totalLost,
      detail:
        `This PDF was saved with ${priorCount} incremental update${priorCount === 1 ? '' : 's'}. ` +
        'Incremental saves append changes and leave the original bytes untouched, so every ' +
        'earlier version of the document is still present and can be recovered by truncating ' +
        'the file at an earlier end-of-file marker. The text below appears in an earlier ' +
        'generation but not in the current one — which is precisely the shape of content that ' +
        'was edited out or redacted after the first save.',
      evidence,
      remedy:
        'Save a flattened copy (Print to PDF, or "Save As" with incremental save disabled) and ' +
        're-run this check. A clean file reports one revision and no prior content.',
    });
  } else {
    findings.push({
      id: 'prior-revisions',
      severity: priorCount > 0 ? 'medium' : 'info',
      title: `File contains ${priorCount} earlier revision${priorCount === 1 ? '' : 's'}`,
      page: null,
      count: priorCount,
      detail:
        'This PDF was saved incrementally, so earlier generations of the document are still ' +
        'embedded in the bytes. No text was found that exists in an earlier revision but not in ' +
        'the current one, so nothing obvious was removed — but earlier revisions can also differ ' +
        'in images, annotations and metadata, which this comparison does not cover.' +
        (analysisFailed ? ` ${analysisFailed} earlier revision(s) could not be parsed.` : ''),
      evidence: summaryEvidence,
      remedy: 'To remove the history entirely, save a flattened copy.',
    });
  }

  return findings;
}

module.exports = { checkRevisions, extractLines, normalise };
