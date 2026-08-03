<div align="center">

# peelback

**See what your PDF is still telling people.**

A forensic audit for PDFs you are about to file, publish, or send. It finds the text under
your redaction boxes, the version of the document you thought you overwrote, and everything
else a recipient could pull out of the file. It runs entirely on your machine.

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A518-339933.svg)](https://nodejs.org)
[![Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](package.json)
[![Tests](https://img.shields.io/badge/tests-48%20passing-brightgreen.svg)](test/)
[![Offline](https://img.shields.io/badge/network-never-black.svg)](#the-privacy-claim-is-verifiable)

English · [Русский](README.ru.md)

</div>

---

![Peelback recovering text hidden underneath black redaction boxes](docs/screenshot-covered-text.png)

## The thirty-second version

```bash
npx peelback contract.pdf
```

Or open [`dist/peelback.html`](dist/peelback.html) in any browser — one file, no install, no
server, works with the network unplugged.

---

## Why this exists

**Drawing a black box over text does not remove the text.** It stays in the page content
stream, and anybody can get it back by selecting the page and pressing copy.

This is not a theoretical concern. It is a recurring, public, career-damaging failure:

- **United States v. Manafort, 8 January 2019.** Defence counsel filed a response with black-box
  redactions. Reporters recovered the hidden passages by copy-and-paste within minutes.
  The American Bar Association's *Judges' Journal* has
  [a standing article on the genre](https://www.americanbar.org/groups/judicial/resources/judges-journal/archive/embarrassing-redaction-failures/).
- **DOJ Epstein filings, December 2025 – February 2026.** Roughly 12,000 text-based PDFs were
  published with rectangles drawn over live text. In *USVI v. JPMorgan*, one complaint alone
  yielded **285 recoverable fragments**
  ([research dataset](https://github.com/rhowardstone/Epstein-research-data/tree/main/defective_redactions)).
  DOJ re-released the entire archive as flattened images by 25 February 2026.

### And then there is the one almost nobody checks

PDF supports **incremental saving**. When you edit a file, the changes are *appended* and the
original bytes are left exactly where they were, chained together by `/Prev` entries — this is
ISO 32000-2:2020, §7.5.6, working exactly as specified.

The consequence:

> **Redact a document, save it normally, and the unredacted version is still inside the file you sent.**

Peelback reconstructs those earlier generations and shows you the text that exists in an older
one but not in the current one — which is precisely the shape of whatever was taken out.

![Peelback recovering an earlier revision of a document from inside the same file](docs/screenshot-revisions.png)

---

## What it checks

| # | Check | Severity | What it finds |
|---|---|---|---|
| 1 | **Covered text** | critical | Text under an opaque shape of the same colour. Recovers and prints it. |
| 2 | **Prior revisions** | critical | Earlier saved generations inside the file, and what they said. |
| 3 | **Invisible text** | critical | Rendering mode 3 and clip-only text. Downgraded when it is an OCR layer. |
| 4 | **Unapplied redactions** | critical | `/Redact` marks placed but never committed. |
| 5 | **Off-canvas content** | high | Crop box smaller than the page; text hiding in the trimmed margin. |
| 6 | **Embedded thumbnails** | high | `/Thumb` images, which can still depict a page as it looked before an edit. |
| 7 | **Leaked file paths** | high | Metadata holding an absolute path — a username, a client, a matter number. |
| 8 | **Attachments** | high | Whole files embedded inside the PDF. |
| 9 | **Off-page text** | high | Text parked outside the page boundary. |
| 10 | **Near-white text** | high | Light text with nothing dark behind it. |
| 11 | **Document metadata** | medium | `/Info` and XMP, including author and producer. |
| 12 | **Comments** | medium | Annotations with their text and author names. |
| 13 | **Form fields** | medium | Filled values, including hidden and read-only fields. |
| 14 | **Hidden layers** | medium | Optional content groups switched off by default. |
| 15 | **Active content** | medium | JavaScript, `/Launch`, and automatic actions. |
| 16 | **Bookmarks & links** | low | Outline titles and external link targets. |

---

## Install and use

### Browser — the way most people should use it

Download [`dist/peelback.html`](dist/peelback.html), open it, drop in a PDF. That is the whole
product. One file, ~150 KB, no dependencies, no build step, no server. Save it to a USB stick
and run it on an air-gapped machine if that is your situation.

### Command line

```bash
npx peelback brief.pdf                    # audit one file
npx peelback *.pdf --quiet                # only show files with findings
npx peelback brief.pdf --json > audit.json
npx peelback brief.pdf --fail-on high     # stricter gate
```

Exit codes make it usable as a pre-filing check:

| Code | Meaning |
|---|---|
| `0` | Nothing at or above the threshold |
| `1` | Findings at or above `--fail-on` (default: `critical`) |
| `2` | The file could not be read or parsed |

```bash
# refuse to let a document out the door if anything is recoverable
peelback ./outbound/*.pdf || { echo "BLOCKED — see findings above"; exit 1; }
```

### As a library

```js
const { analyze } = require('peelback');
const report = analyze(new Uint8Array(fs.readFileSync('brief.pdf')));

if (report.summary.verdict === 'do-not-send') {
  for (const f of report.findings.filter(x => x.severity === 'critical')) {
    console.error(f.title, f.evidence);
  }
}
```

---

## How it compares

Every other browser-based checker is built on **pdf.js**, which deliberately does not expose raw
cross-reference chains, prior revisions, `/Thumb` entries, or separate CropBox and MediaBox
values. They all inherit the same ceiling. Peelback ships its own PDF parser, which is the only
reason it can go lower.

| | Browser checkers¹ | Acrobat Pro² | Sherlock Forensics³ | mat2 / Dangerzone | **Peelback** |
|---|:---:|:---:|:---:|:---:|:---:|
| Price | free | $239.88/yr | free / $29 yr | free | **free** |
| Runs in a browser, no upload | ✅ | — | — | — | **✅** |
| Covered text | ✅ | partial | ✅ | — | **✅** |
| Metadata / XMP / file paths | ✅ | ✅ | ✅ | strips only | **✅** |
| Annotations, forms, attachments | some | ✅ | ✅ | strips only | **✅** |
| Hidden optional-content layers | rare | ✅ | ✅ | — | **✅** |
| Invisible text (mode 3) | ❌ | ✅ | ✅ | — | **✅** |
| **Prior incremental revisions** | ❌ | ✅ | ✅ | ❌ | **✅** |
| **CropBox / MediaBox off-canvas** | ❌ | ❌ | ❌ | ❌ | **✅** |
| **Embedded page thumbnails** | ❌ | ❌ | ❌ | ❌ | **✅** |
| Single auditable file, air-gappable | ❌ | ❌ | ❌ | ❌ | **✅** |
| Reports vs. destroys | reports | both | reports | destroys | **reports** |

<sub>¹ The 2026 crop of free browser tools — Essex PDF Metadata Remover, unredact.phaselab.co,
AltFTool Redaction Proof Checker, Photovoid PDF Inspector and similar.
² Adobe Acrobat Pro "Remove Hidden Information", desktop only.
³ Sherlock Forensics PDF Editor, Windows/Linux desktop.
Capabilities as observed in August 2026; corrections welcome via issue.</sub>

**Peelback does not remove anything.** It is a detector. If you need content actually destroyed,
use [Dangerzone](https://github.com/freedomofpress/dangerzone) (rasterises everything) or a
redaction tool that commits its changes. A detector and a destroyer are different products, and
pretending to be both is how people get hurt.

---

## The privacy claim is verifiable

Most tools that handle confidential documents ask you to trust a privacy policy. This one is
built so you do not have to:

- The browser build has **no `<script src>`, no `<link>`, no web fonts, no analytics, no
  network calls of any kind.** The build script *fails* if it would emit a file that references
  anything remote, and [a test asserts it](test/bundle.test.js).
- **Zero dependencies.** Not "few". The `dependencies` and `devDependencies` blocks are empty.
  There is no supply chain to audit because there is no supply chain. Even DEFLATE decompression
  is [implemented here](src/inflate.js) and fuzz-tested against Node's `zlib`.
- **The test is simple:** save the HTML file, turn off your network, open it. It still works.

This matters because the people who most need to verify a redaction are exactly the people who
cannot upload the document to find out. A lawyer under ABA Model Rule 1.6 cannot send a sealed
filing to a stranger's server to ask whether it leaks.

---

## How it works

```
src/inflate.js       Pure-JS DEFLATE/zlib decoder, fuzz-tested against zlib
src/lexer.js         PDF tokenizer and object parser (byte-level, never string-level)
src/filters.js       FlateDecode, LZW, ASCIIHex, ASCII85, RunLength + PNG/TIFF predictors
src/stdfonts.js      Adobe Core 14 glyph metrics, so bounding boxes are measured not guessed
src/document.js      xref tables and streams, /Prev chain, object streams, revision splitting
src/content.js       Content-stream interpreter: CTM, text matrix, colour space, render mode
src/checks/*.js      One module per detector
src/analyze.js       Orchestrator; a failure in any check never takes down the audit
```

Two details worth calling out, because they are where the accuracy comes from:

**Draw order decides everything.** A rectangle painted *before* some text is a background; the
same rectangle painted *after* it is a cover. Peelback tracks a monotonic paint sequence and
only reports text when an opaque shape of insufficient contrast was drawn over it afterwards.
Without that distinction you either miss every real redaction or flag every page background.

**Separation colour is inverted.** In a Separation or DeviceN space the components are *ink
amounts*, so a tint of `1.0` is solid black — the exact opposite of DeviceGray. Print-oriented
workflows draw redaction boxes in spot black, and a tool that reads that as white will cheerfully
tell you a redacted document is clean. There is
[a fixture and a test](test/analyze.test.js) for exactly this.

### Correctness

Tests run against **real generated PDFs, not mocks** — a genuine `/Prev` chain, a genuine black
rectangle over genuine text, a genuine cross-reference stream with an object stream inside it.
[`tools/mkfixtures.js`](tools/mkfixtures.js) writes 19 fixtures with deliberately planted leaks.

```bash
npm run fixtures && npm test
```

The suite also asserts the things that are easy to get wrong:

- A **clean file produces zero critical or high findings.** False positives are treated as
  failures, because a tool that cries wolf gets ignored.
- A **damaged or non-PDF file is never reported as clean** — it returns "unknown", loudly.
- The **browser bundle produces byte-identical findings** to the Node modules.
- Analysis **never throws**, on any input, including truncated files and self-referential page trees.

---

## What it deliberately does not do

- **It does not fix anything.** Detector, not redactor.
- **It cannot read scanned pages.** A page that is one big image has no text layer to examine.
  Peelback says so explicitly rather than letting silence read as safety.
- **It will not open encrypted PDFs.** Analysing one partially would give false comfort.
- **No glyph-position attack.** [PoPETs 2023](https://petsymposium.org/2023/files/papers/issue3/popets-2023-0069.pdf)
  showed that even *properly deleted* text can sometimes be recovered from the spacing of the
  glyphs around it. Peelback does not implement that, so a clean report does not rule it out.
- **It is evidence, not a guarantee.** No tool can prove a document is safe to publish.

---

## Roadmap

- [ ] Glyph-position residual analysis (the PoPETs 2023 technique)
- [ ] Diff two revisions visually rather than as text lines
- [ ] Extract and preview embedded `/Thumb` images so you can see the pre-redaction page
- [ ] Image-region analysis: detect a black rectangle burned into a raster page
- [ ] Encrypted PDFs when the user supplies the password
- [ ] A `--fix` mode that shells out to a rasteriser, clearly separated from detection

## Contributing

Bug reports of the form *"Peelback missed this"* or *"Peelback flagged this and it was fine"*
are the most valuable thing you can send. See [CONTRIBUTING.md](CONTRIBUTING.md).

**Please do not attach confidential documents to an issue.** Reproduce the problem with a
synthetic file — [`tools/mkfixtures.js`](tools/mkfixtures.js) shows how to build one — or
describe the software and settings that produced the original.

## License

[MIT](LICENSE).

<div align="center">
<sub>Peelback reports what it can find. Absence of findings is not proof of safety.</sub>
</div>
