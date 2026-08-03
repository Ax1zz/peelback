'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { analyze } = require('../src/analyze.js');
const { PDFDocument } = require('../src/document.js');

const FIXTURES = path.join(__dirname, 'fixtures');

function load(name) {
  return new Uint8Array(fs.readFileSync(path.join(FIXTURES, name)));
}
function run(name) {
  return analyze(load(name), { filename: name });
}
function findingsById(report, id) {
  return report.findings.filter((f) => f.id === id);
}
function evidenceText(report, id) {
  return findingsById(report, id)
    .flatMap((f) => f.evidence || [])
    .join('\n');
}

// ------------------------------------------------------------ the flagship

test('recovers text hidden under a black rectangle', () => {
  const r = run('covered-text.pdf');
  assert.ok(r.ok, 'report should be ok');
  const hits = findingsById(r, 'covered-text');
  assert.strictEqual(hits.length, 1, 'expected exactly one covered-text finding');
  assert.strictEqual(hits[0].severity, 'critical');

  const ev = evidenceText(r, 'covered-text');
  assert.match(ev, /Jonathan Everly Marsh/, 'must recover the covered name');
  assert.match(ev, /4417 8890 2231 0067/, 'must recover the covered account number');
  assert.doesNotMatch(ev, /genuinely public/, 'must not flag uncovered text');
  assert.strictEqual(r.summary.verdict, 'do-not-send');
});

test('recovers content from a prior incremental revision', () => {
  const r = run('incremental.pdf');
  assert.ok(r.ok);
  assert.strictEqual(r.stats.revisions, 2, 'file should have two revisions');
  assert.strictEqual(r.stats.priorRevisions, 1);

  const hits = findingsById(r, 'prior-revision-content');
  assert.strictEqual(hits.length, 1, 'expected a prior-revision-content finding');
  assert.strictEqual(hits[0].severity, 'critical');

  const ev = evidenceText(r, 'prior-revision-content');
  assert.match(ev, /Halcyon Robotics GmbH/, 'must recover the redacted acquisition target');
  assert.match(ev, /48,500,000/, 'must recover the redacted figure');
  assert.doesNotMatch(ev, /Memo to the board/, 'unchanged text must not be reported as lost');
});

test('a single-revision file reports no revision history', () => {
  const r = run('clean.pdf');
  assert.strictEqual(r.stats.revisions, 1);
  assert.strictEqual(r.stats.priorRevisions, 0);
  assert.strictEqual(findingsById(r, 'prior-revision-content').length, 0);
  assert.strictEqual(findingsById(r, 'prior-revisions').length, 0);
});

test('detects text cropped out of view but still in the file', () => {
  const r = run('cropbox.pdf');
  const hits = findingsById(r, 'off-canvas-content');
  assert.strictEqual(hits.length, 1);
  assert.strictEqual(hits[0].severity, 'high');
  assert.match(evidenceText(r, 'off-canvas-content'), /PRIVILEGED DRAFT/);
  // Must not also be reported as off-page; that would be the same leak counted twice.
  assert.strictEqual(findingsById(r, 'off-page-text').length, 0);
});

test('detects embedded page thumbnails', () => {
  const r = run('thumbnail.pdf');
  const hits = findingsById(r, 'embedded-thumbnails');
  assert.strictEqual(hits.length, 1);
  assert.strictEqual(hits[0].severity, 'high');
  assert.match(evidenceText(r, 'embedded-thumbnails'), /page 1/);
});

// ------------------------------------------------------------- text layer

test('detects invisible text (rendering mode 3)', () => {
  const r = run('invisible-text.pdf');
  const hits = findingsById(r, 'invisible-text');
  assert.strictEqual(hits.length, 1);
  assert.strictEqual(hits[0].severity, 'critical');
  assert.match(evidenceText(r, 'invisible-text'), /settlement authority up to 2\.4 million/);
});

test('detects near-white text on a white page', () => {
  const r = run('whiteout.pdf');
  const hits = findingsById(r, 'low-contrast-text');
  assert.strictEqual(hits.length, 1);
  assert.match(evidenceText(r, 'low-contrast-text'), /BLUEJAY/);
  assert.doesNotMatch(evidenceText(r, 'low-contrast-text'), /Public paragraph/);
});

test('detects text parked outside the page boundary', () => {
  const r = run('offpage.pdf');
  const hits = findingsById(r, 'off-page-text');
  assert.strictEqual(hits.length, 1);
  assert.match(evidenceText(r, 'off-page-text'), /replace exhibit C/);
  assert.doesNotMatch(evidenceText(r, 'off-page-text'), /below the fold/);
});

// ------------------------------------------------------------- structural

test('flags a local filesystem path in metadata', () => {
  const r = run('metadata.pdf');
  const hits = findingsById(r, 'metadata-filepath');
  assert.strictEqual(hits.length, 1);
  assert.strictEqual(hits[0].severity, 'high');
  const ev = evidenceText(r, 'metadata-filepath');
  assert.match(ev, /rokonkwo/, 'should surface the leaked username');
  assert.match(ev, /41822-Hendricks/, 'should surface the leaked matter name');
  // And the ordinary metadata finding should still list the author.
  assert.match(evidenceText(r, 'metadata'), /R\. Okonkwo/);
});

test('detects embedded file attachments with their size', () => {
  const r = run('attachment.pdf');
  const hits = findingsById(r, 'attachments');
  assert.strictEqual(hits.length, 1);
  assert.strictEqual(hits[0].severity, 'high');
  const ev = evidenceText(r, 'attachments');
  assert.match(ev, /comp\.csv/);
  assert.match(ev, /\d+ bytes/);
});

test('distinguishes unapplied redaction marks from applied ones', () => {
  const r = run('annotations.pdf');
  const redact = findingsById(r, 'unapplied-redaction');
  assert.strictEqual(redact.length, 1);
  assert.strictEqual(redact[0].severity, 'critical');
  assert.match(evidenceText(r, 'unapplied-redaction'), /REDACTED/);

  const comments = findingsById(r, 'annotations');
  assert.strictEqual(comments.length, 1);
  assert.match(evidenceText(r, 'annotations'), /opposing counsel/);
  assert.match(evidenceText(r, 'annotations'), /M\. Bramley/);
});

test('reports form field values including hidden fields', () => {
  const r = run('formfields.pdf');
  const hits = findingsById(r, 'form-fields');
  assert.strictEqual(hits.length, 1);
  const ev = evidenceText(r, 'form-fields');
  assert.match(ev, /Priya Raghunathan/);
  assert.match(ev, /credit flag 3/);
  assert.match(ev, /\[hidden\]/, 'the hidden field should be labelled as hidden');
  // Widgets must not be double-reported as comment annotations.
  assert.strictEqual(findingsById(r, 'annotations').length, 0);
});

test('detects optional content layers that are off by default', () => {
  const r = run('layers.pdf');
  const hits = findingsById(r, 'optional-content');
  assert.strictEqual(hits.length, 1);
  assert.strictEqual(hits[0].severity, 'high');
  assert.match(hits[0].detail, /Internal review notes/);
  assert.match(evidenceText(r, 'optional-content'), /OFF by default/);
});

// -------------------------------------------------------- parsing breadth

test('handles FlateDecode-compressed content streams', () => {
  const r = run('compressed.pdf');
  assert.ok(r.ok);
  assert.match(evidenceText(r, 'covered-text'), /patient identifier 88213-K/);
});

test('handles cross-reference streams and object streams', () => {
  const r = run('xrefstream.pdf');
  assert.ok(r.ok, `expected ok, got: ${r.error}`);
  assert.strictEqual(r.stats.pages, 1, 'page tree inside an object stream must be readable');
  assert.match(evidenceText(r, 'covered-text'), /case number 2026-CR-00417/);
});

// ------------------------------------------------- false positives matter

test('a clean document produces no critical or high findings', () => {
  const r = run('clean.pdf');
  assert.ok(r.ok);
  const noisy = r.findings.filter((f) => f.severity === 'critical' || f.severity === 'high');
  assert.deepStrictEqual(
    noisy.map((f) => f.id), [],
    'a clean file must not raise alarms; false positives destroy trust in the tool',
  );
  assert.strictEqual(r.summary.verdict, 'clean');
});

test('ordinary visible text is never reported as covered', () => {
  for (const name of ['clean.pdf', 'metadata.pdf', 'attachment.pdf', 'layers.pdf']) {
    const r = run(name);
    assert.strictEqual(
      findingsById(r, 'covered-text').length, 0,
      `${name} should have no covered-text finding`,
    );
  }
});

// ------------------------------------------- regressions worth guarding

test('an OCR text layer over a scan is not treated as a critical leak', () => {
  // Every scanner produces an invisible text layer. Reporting each one as critical
  // would flood a law firm's scanned archive with false alarms and train people to
  // ignore the tool -- more dangerous than the finding itself.
  const r = run('ocr-scan.pdf');
  assert.ok(r.ok);
  const hits = findingsById(r, 'invisible-text');
  assert.strictEqual(hits.length, 1, 'the layer should still be reported');
  assert.strictEqual(hits[0].severity, 'low', 'but not as critical');
  assert.match(hits[0].title, /OCR/i, 'and it should be named as a probable OCR layer');
  assert.notStrictEqual(r.summary.verdict, 'do-not-send');
  // The text must still be shown, because an OCR layer can outlive a redacted image.
  assert.match(evidenceText(r, 'invisible-text'), /BC-2026-114872/);
});

test('a redaction drawn in a Separation colour space is still caught', () => {
  // Separation components are ink amounts, so tint 1.0 is solid black -- the inverse
  // of DeviceGray. Getting this backwards would make print-workflow redactions
  // invisible to the covered-text check.
  const r = run('separation-redaction.pdf');
  const hits = findingsById(r, 'covered-text');
  assert.strictEqual(hits.length, 1, 'a Separation-black box must register as a cover');
  assert.strictEqual(hits[0].severity, 'critical');
  assert.match(evidenceText(r, 'covered-text'), /Adaeze Nwachukwu/);
  assert.doesNotMatch(evidenceText(r, 'covered-text'), /meant to be public/);
});

test('text merging is stable and does not scramble recovered evidence', () => {
  // A tolerance-based comparator is non-transitive, which is undefined behaviour for
  // Array.sort. Recovered evidence has to come out in reading order, every time.
  const { mergeRuns } = require('../src/checks/text.js');
  const runs = [];
  for (let i = 0; i < 400; i++) {
    runs.push({ x: (i * 11) % 500, y: 700 - ((i * 7) % 40), w: 18, h: 10, text: 'w' + i });
  }
  const first = JSON.stringify(mergeRuns(runs).map((m) => m.text));
  for (let k = 0; k < 5; k++) {
    const shuffled = runs.slice().sort(() => Math.random() - 0.5);
    assert.strictEqual(
      JSON.stringify(mergeRuns(shuffled).map((m) => m.text)), first,
      'merge output must not depend on input order',
    );
  }
});

test('an oversized file is refused rather than crashing the tab', () => {
  const r = analyze(new Uint8Array(4096), { maxBytes: 1024 });
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /limit for a single scan/);
});

// --------------------------------------------------------- robustness

test('a non-PDF is reported as unknown, never as clean', () => {
  const r = run('notapdf.pdf');
  assert.strictEqual(r.ok, false, 'must not claim success on a non-PDF');
  assert.match(r.error, /does not look like a PDF/);
  assert.ok(!r.summary || r.summary.verdict !== 'clean');
});

test('a truncated PDF is flagged as damaged rather than clean', () => {
  const r = run('broken.pdf');
  if (r.ok) {
    const damaged = findingsById(r, 'damaged-structure');
    assert.strictEqual(damaged.length, 1, 'a damaged file must raise the integrity warning');
    assert.strictEqual(damaged[0].severity, 'high');
    assert.notStrictEqual(r.summary.verdict, 'clean');
  } else {
    assert.match(r.error, /damaged|unknown|does not look/i);
  }
});

test('analysis never throws, whatever the input', () => {
  const inputs = [
    new Uint8Array(0),
    new Uint8Array([0]),
    new Uint8Array(200).fill(0x25),
    Uint8Array.from(Buffer.from('%PDF-1.4\n')),
    Uint8Array.from(Buffer.from('%PDF-1.4\ntrailer<</Root 1 0 R>>\nstartxref\n999999\n%%EOF')),
    Uint8Array.from(Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 1 0 R >>\nendobj\ntrailer<</Root 1 0 R>>\n%%EOF')),
  ];
  for (const [i, input] of inputs.entries()) {
    assert.doesNotThrow(() => {
      const r = analyze(input);
      assert.strictEqual(typeof r.ok, 'boolean', `input ${i} must yield a boolean ok`);
    }, `input ${i} must not throw`);
  }
});

test('rejects non-byte-array input without throwing', () => {
  for (const bad of [null, undefined, 'string', 42, {}, []]) {
    const r = analyze(bad);
    assert.strictEqual(r.ok, false);
    assert.ok(r.error);
  }
});

test('survives a self-referential page tree without hanging', () => {
  const evil = Buffer.from(
    '%PDF-1.4\n' +
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n' +
    '2 0 obj\n<< /Type /Pages /Kids [2 0 R 3 0 R] /Count 2 >>\nendobj\n' +
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>\nendobj\n' +
    'trailer\n<< /Root 1 0 R >>\nstartxref\n0\n%%EOF\n',
  );
  const r = analyze(new Uint8Array(evil));
  assert.strictEqual(typeof r.ok, 'boolean');
});

test('respects the maxPages limit and says so', () => {
  const r = analyze(load('clean.pdf'), { maxPages: 0 });
  assert.ok(r.warnings.some((w) => /pages were analysed/.test(w)) || r.stats.pagesAnalysed === 0);
});

// ------------------------------------------------------------- document

test('revision splitting yields loadable earlier generations', () => {
  const doc = PDFDocument.load(load('incremental.pdf'));
  const revs = doc.getRevisions();
  assert.strictEqual(revs.length, 2);
  assert.strictEqual(revs[0].isFinal, false);
  assert.strictEqual(revs[1].isFinal, true);
  assert.ok(revs[0].endOffset < revs[1].endOffset);

  const prior = PDFDocument.load(revs[0].bytes);
  assert.strictEqual(prior.getPages().length, 1, 'the earlier revision must load as a real PDF');
});

test('report shape is stable and serialisable', () => {
  const r = run('covered-text.pdf');
  assert.strictEqual(r.tool, 'peelback');
  assert.ok(typeof r.version === 'string');
  assert.ok(Array.isArray(r.findings));
  assert.ok(Array.isArray(r.warnings));
  assert.ok(r.summary && typeof r.summary.verdict === 'string');
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(r)));
  for (const f of r.findings) {
    assert.ok(f.id && f.severity && f.title && f.detail, 'every finding needs id/severity/title/detail');
    assert.ok(['critical', 'high', 'medium', 'low', 'info'].includes(f.severity));
  }
});

test('findings are ordered by severity, worst first', () => {
  const r = run('metadata.pdf');
  const order = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };
  for (let i = 1; i < r.findings.length; i++) {
    assert.ok(
      order[r.findings[i - 1].severity] <= order[r.findings[i].severity],
      'findings must be sorted by descending severity',
    );
  }
});
