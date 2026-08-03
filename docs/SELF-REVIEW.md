# Self-review notes

After the first working version, I read the whole codebase back as a hostile reviewer looking
for reasons this tool would fail a real user. Seven problems came out of that pass. All seven
are fixed; the notable ones have regression tests. Recording them here because the *reasoning*
is more durable than the diffs, and because a couple of them are traps anyone writing a similar
tool will hit.

---

### 1. Every scanned document would have screamed CRITICAL

**Severity: this alone would have made the tool unusable in a law firm.**

OCR software lays an invisible text layer (rendering mode 3) over the page image. That is
exactly the signature the invisible-text check looks for. A firm's scanned archive — which is
most of what a firm has — would have come back critical on every single page.

A detector that fires on routine documents does not get treated as noisy. It gets treated as
broken, and then it is ignored on the day it finds something real. That is a worse outcome than
not having the check.

**Fix:** when a page has images, five or more invisible runs, and almost no visible text, it is
an OCR layer. Report it at `low` with an honest title, and still show the recovered text —
because if the page *image* was redacted after OCR ran, the original words are still sitting in
that layer. The user needs to see it; they do not need to be alarmed by it.
Fixture: `ocr-scan.pdf`.

---

### 2. A real redaction could read as white and be missed entirely

**Severity: a false negative on the tool's headline check.**

In `Separation` and `DeviceN` colour spaces the components are *ink amounts*. A tint of `1.0` is
solid black — the exact inverse of `DeviceGray`, where `1.0` is white. The original code treated
any single component as greyscale.

Print-oriented workflows routinely draw in a spot black separation. So a genuinely redacted
document, produced by a professional toolchain, would have had its black box read as white,
scored as high-contrast, and been declared safe.

**Fix:** resolve the named colour space from page resources and classify it properly —
Separation and DeviceN as tint (inverted), ICCBased by component count, Lab by lightness,
CalGray/CalRGB as their device equivalents. Fixture: `separation-redaction.pdf`, which asserts
the covered name is still recovered.

---

### 3. The revision diff would hang the browser on a real filing

The comparison was `finalBlob.includes(line)` for every line of every prior revision:
O(prior_lines × document_size) substring searches. Fine on a two-page fixture. On a 400-page
filing with several revisions it is millions of scans over a multi-megabyte string, on the main
thread, with no progress indicator.

**Fix:** exact membership against a `Set` of normalised final lines, with substring probing kept
as a bounded fallback (400 probes) for the case where runs merge differently between
generations. Plus a hard cap on lines scanned per revision.

---

### 4. The text-merge comparator was undefined behaviour

`sort((a, b) => Math.abs(a.y - b.y) > 2 ? b.y - a.y : a.x - b.x)` is not transitive: `a≈b` and
`b≈c` does not give `a≈c`. `Array.prototype.sort` requires a consistent comparator and is free
to produce arbitrary output otherwise.

The visible consequence would be recovered evidence coming out in scrambled word order —
occasionally, unpredictably, on some documents. For a tool whose output might be read in a
professional-responsibility context, "usually in the right order" is not good enough.

**Fix:** quantise y into rows first, then sort by (row, x). Test asserts the output is identical
across five shuffled input orderings.

---

### 5. A damaged file reported "CLEAN"

The worst possible output. `broken.pdf` (truncated mid-object) parsed partially, found no
findings in the fragment it could read, and returned a green verdict.

Silence from a failed parse is not evidence of safety, and presenting it as such is precisely
the mistake that gets someone to file a document they should not have.

**Fix:** two gates. A file with no readable pages and no header returns `ok: false` with
"treat this result as unknown, not safe". A file that parsed only after xref repair gets an
explicit `high` finding saying the audit is incomplete. Non-PDF input is now rejected outright
rather than analysed into a reassuring void.

---

### 6. Routine print trim generated permanent noise

The CropBox check fired on any crop box smaller than the media box. That describes a large share
of professionally produced PDFs, where a few points of print trim is normal. Every one of them
would have carried a finding.

**Fix:** stay silent unless text was actually found in the trimmed margin, or the trimmed region
exceeds 8% of the page — big enough to hold something worth hiding.

---

### 7. Assorted robustness

- **`maxPages: 0` silently became 200**, because `options.maxPages || 200` treats `0` as absent.
  Caught by a test that was written before the bug was noticed, which is the argument for
  writing that kind of test.
- **No file size guard.** A forensic parse allocates several times the input size; a browser tab
  has a finite heap. A 500 MB PDF would have crashed and lost the report. Now refused politely
  at 300 MB with a pointer to the CLI.
- **`parseToUnicode`'s hex decoder** had a convoluted, partly wrong loop condition. Rewritten
  plainly.
- **`/OpenAction` with a `/GoTo` destination was flagged as active content.** A `/GoTo` just
  opens the document at a page; nothing executes. It fired on the arXiv paper used for
  real-world testing. Benign action types are now excluded — same reasoning as items 1 and 6.

---

## The pattern

Four of the seven were **false positives or false negatives**, not crashes. That is the failure
mode that actually matters for a detector: it does not fall over, it just quietly stops being
believed, or quietly misses the thing it exists to catch.

Which is why the test suite asserts silence as hard as it asserts detection.
