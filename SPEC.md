# Peelback — Specification

> See what your PDF is still telling people.

## 1. What this is

Peelback is a **pre-publication forensic audit for PDF files**. You give it a PDF you are about
to file, publish, or send. It tells you everything a recipient could extract from that file that
you probably did not intend to disclose.

It runs **entirely on your machine**. The file is never uploaded, and the tool works with the
network disconnected. The browser version is a single self-contained HTML file with no CDN
references, no npm dependencies, and no telemetry.

## 2. Who it is for

| Audience | Why they need it |
|---|---|
| Litigators and paralegals | ABA Model Rule 1.6 duty of confidentiality. An inadvertently disclosed filing is a malpractice event. |
| Journalists publishing source documents | Publishing a leaked document with the source's name recoverable can endanger a person. |
| FOIA / public-records officers | Statutory exemptions (privacy, law enforcement, deliberative process) are meaningless if the text is recoverable. |
| Compliance, HR, corporate counsel | Board packets, investigation reports, and separation agreements circulate as PDFs. |
| Anyone publishing a PDF publicly | Metadata routinely leaks author names, internal usernames, and local directory structure. |

The defining constraint for all of these: **they cannot upload the document to a web service to
check it**, because the reason they need to check it is that the contents are confidential.

## 3. Why it exists

Three failure modes recur, and the third is almost never checked.

**Cosmetic redaction.** A black rectangle is drawn over text. The text remains in the page content
stream and is recoverable with copy-paste or `pdftotext`.
- *United States v. Manafort*, 8 January 2019 — filed redactions defeated by copy-paste
  ([ABA Judges' Journal](https://www.americanbar.org/groups/judicial/resources/judges-journal/archive/embarrassing-redaction-failures/)).
- DOJ Epstein court-filing release, December 2025 – February 2026 — roughly 12,000 text-based PDFs
  published with rectangles drawn over live text. One complaint alone yielded 285 recoverable
  fragments; DOJ re-released the archive rasterized by 25 February 2026
  ([research dataset](https://github.com/rhowardstone/Epstein-research-data/tree/main/defective_redactions)).

**Structural residue.** Metadata, XMP, annotations, form field values, attachments, hidden optional
content layers, JavaScript and launch actions, and outline titles all survive "Save As" and are
invisible in a normal viewer.

**Prior revisions.** This is the one that catches people who did everything else right.
ISO 32000-2:2020 §7.5.6 specifies that PDF *incremental updates* append changes and leave the
original bytes intact, chained through `/Prev` in successive trailers. If you redact a document and
your editor saves incrementally, **the unredacted earlier revision is still inside the file you
filed.**

## 4. Competitive position

The shallow version of this concept is not vacant — at least eight free browser tools do
covered-text plus metadata checking, all shipped during 2026, all unestablished. The genuinely deep
audits are desktop software: Sherlock Forensics (free tier, Windows/Linux) and Adobe Acrobat Pro
"Remove Hidden Information" ($239.88/year).

Peelback's claim is specific and falsifiable:

| Check | Browser tools | Acrobat Pro | Sherlock | Peelback |
|---|---|---|---|---|
| Covered text ("fake redaction") | yes | partial | yes | yes |
| Metadata / XMP / leaked file paths | yes | yes | yes | yes |
| Annotations, form fields, attachments | some | yes | yes | yes |
| Optional content (hidden layers) | rare | yes | yes | yes |
| Invisible text (render mode 3, white-on-white) | no | yes | yes | yes |
| **Prior revisions from incremental updates** | **no** | yes | yes | **yes** |
| **CropBox/MediaBox off-canvas content** | **no** | **no** | **no** | **yes** |
| **Embedded page thumbnails (`/Thumb`)** | **no** | **no** | **no** | **yes** |
| Runs in a browser, no upload | yes | n/a (desktop) | n/a (desktop) | yes |
| Single auditable file, works air-gapped | no | no | no | yes |

Every existing browser competitor is built on pdf.js, and pdf.js deliberately does not expose raw
xref chains, prior revisions, `/Thumb` entries, or separate CropBox and MediaBox values. They all
inherited the same ceiling. Peelback ships its own PDF object parser, which is why it can go lower.

## 5. The checks (MVP scope)

Each finding carries: severity, page number where applicable, a human explanation, and the actual
recovered evidence.

| # | Check | Severity | What it reports |
|---|---|---|---|
| 1 | **Covered text** | critical | Text whose bounding box lies under an opaque filled rectangle. Reports the recovered text. |
| 2 | **Invisible text** | critical | Text with rendering mode 3 (invisible), or fill colour equal to the background it sits on. |
| 3 | **Off-page text** | high | Text positioned outside the visible page box. |
| 4 | **Prior revisions** | critical | Incremental update generations. Reports how many, their byte offsets, and text present in an earlier revision that is absent from the final one. |
| 5 | **Off-canvas content** | high | CropBox strictly inside MediaBox — content trimmed from view but still in the file. Reports text in the trimmed margin. |
| 6 | **Embedded thumbnails** | high | `/Thumb` images, which are generated at save time and may depict a pre-redaction page. |
| 7 | **Document metadata** | medium/high | `/Info` and XMP. Escalates to high when a value looks like a local filesystem path, which leaks a username and directory layout. |
| 8 | **Annotations** | medium | Comments, sticky notes, popups, unapplied `/Redact` annotations, with their text. |
| 9 | **Form fields** | medium | Field values including hidden and read-only fields. |
| 10 | **Attachments** | high | Embedded files, with name and size. |
| 11 | **Optional content** | medium | OCG layers, flagged when configured OFF by default. |
| 12 | **Active content** | medium | `/OpenAction`, `/AA`, `/JavaScript`, `/Launch`, and external `/URI` targets. |
| 13 | **Outline titles** | low | Bookmark titles, which often retain original section names. |

## 6. Explicitly NOT in the MVP

Stated plainly so the boundary is honest:

- **It does not fix anything.** Peelback is a detector, not a redaction tool. Recommending a
  destructive tool is safer than pretending to be one.
- **No OCR.** Text baked into a scanned image is out of scope; Peelback says so when a page has no
  extractable text.
- **No encrypted PDFs.** Password-protected files are reported as unanalysable rather than
  half-analysed. (Detection of encryption is in scope; decryption is not.)
- **No glyph-position statistical attack.** The PoPETs 2023 technique for recovering *properly
  deleted* text from glyph spacing is real but out of scope; the tool notes it as a residual risk.
- **No CJK/CID font width tables.** Bounding boxes for CID-keyed fonts fall back to a conservative
  estimate, and the report says so rather than silently guessing.
- **Not a certification.** The report is evidence, not a guarantee. The README says this plainly.

## 7. Architecture

Deliberately zero-dependency, so the browser build is one auditable file.

```
src/inflate.js     Pure-JS DEFLATE/zlib decoder (no zlib, no pako)
src/lexer.js       PDF tokenizer + object parser (dicts, arrays, strings, names, streams, refs)
src/filters.js     FlateDecode, ASCIIHex, ASCII85, RunLength, LZW + PNG/TIFF predictors
src/document.js    xref tables and xref streams, trailer /Prev chain, object resolution,
                   revision splitting, encryption detection
src/content.js     Content-stream interpreter: CTM, text matrix, colour space, render mode,
                   font widths; emits positioned text runs and filled rectangles
src/checks/*.js    One module per detector, each pure: (doc, ctx) -> Finding[]
src/analyze.js     Orchestrator -> Report { findings, summary, stats }
src/report.js      Severity ordering, grouping, plain-text rendering
cli.js             Node CLI: peelback file.pdf [--json]
build.js           Inlines src/* into a single dist/peelback.html
tools/mkfixtures.js  Generates PDFs with deliberately planted leaks, for real tests
```

**Runtime targets:** Node 18+ (CLI, tests) and any modern browser (single HTML file). The same
engine source serves both; there is no browser-only or Node-only logic in the analysis path.

## 8. Correctness strategy

The tool makes accusations about people's confidential documents, so it must be right.

1. **Real fixtures, not mocks.** `tools/mkfixtures.js` writes genuine PDF bytes containing each
   planted leak — a real incremental update with a real `/Prev` chain, a real black rectangle over
   real text, a real `/Thumb`. Tests assert the detectors find exactly those.
2. **Inflate verified against zlib.** The hand-written DEFLATE decoder is fuzz-tested against
   Node's `zlib.deflateSync` output across many random and pathological inputs.
3. **Clean files must stay clean.** A fixture with no planted leaks must produce zero
   critical/high findings. False positives are treated as failures, because a tool that cries wolf
   on every document is worse than no tool.
4. **Malformed input must not crash.** Truncated, garbage, and adversarial files must produce a
   diagnostic, never an unhandled exception.

## 9. Success criteria for the MVP

- Detects every planted leak in the fixture suite, with zero findings on the clean fixture.
- Analyses a real-world PDF end to end in the browser with no network access.
- CLI exits non-zero when critical findings exist, so it can be used as a pre-filing gate in CI.
- The single-file build opens from `file://` with no server.
