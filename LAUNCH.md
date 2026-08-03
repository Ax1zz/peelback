# Launch plan

Working notes on distribution. Kept in the repo because the reasoning should be inspectable,
and because the "where the pain is" list came out of real research rather than guessing.

## The one rule

**Answer a question somebody actually asked. Never drop a link into a thread that was not about
this.** The audience here is lawyers, journalists and security people — professionally
suspicious, allergic to marketing, and quick to punish anyone who spams their space. One good
reply in a thread where someone is genuinely stuck is worth more than fifty posts nobody asked
for.

Every post below leads with the *problem* and mentions the tool second. If a draft reads like an
announcement rather than an answer, it is not ready.

---

## Where the pain actually lives

Ranked by how well the audience matches, based on where the original research found people
describing this problem.

| Venue | Why it fits | Approach |
|---|---|---|
| **Hacker News** (Show HN) | The revision-recovery finding is genuinely novel to most engineers, and the zero-dependency claim is the kind of thing HN checks rather than believes | Show HN, lead with the ISO §7.5.6 detail |
| **r/lawyers, r/LawFirm, r/paralegal** | ABA Model Rule 1.6 makes this a malpractice question, not a convenience one | Reply to existing redaction threads only |
| **r/privacy, r/netsec, r/opsec** | Local-first, zero-dependency, auditable — this is their exact value system | Show-and-tell post, invite them to break it |
| **r/foia** and public-records communities | Statutory exemptions are meaningless if the text is recoverable | Practical framing: check before you release |
| **Investigative journalism (IRE / NICAR list, r/Journalism)** | Publishing a source document with the source's name recoverable can endanger a person | Safety framing, not tooling framing |
| **Lobsters** | Appreciates the parser-from-scratch angle | Technical writeup |
| **freelawproject/x-ray** (813★) | Same problem space, one check deep; a friendly complement | Issue or discussion, not a competing pitch |
| **r/sysadmin, r/compliance** | DLP angle: `--fail-on critical` in an outbound pipeline | Only if a relevant thread appears |
| **Product Hunt** | Broad reach, low intent | Low priority, launch after HN |

---

## Show HN draft

> **Show HN: Peelback – find the text still hiding in a PDF you're about to send**
>
> Everyone knows a black box drawn over text doesn't remove the text. What I didn't know until I
> started digging is the second failure mode, and it's worse because it catches people who did
> the redaction correctly.
>
> PDF supports incremental saving: when you edit a file, the changes are appended and the
> original bytes are left exactly where they were, chained through `/Prev` (ISO 32000-2 §7.5.6).
> So you can redact a document properly, hit save, and ship a file that still contains its own
> unredacted previous revision. Truncate at an earlier `%%EOF` and it's right there.
>
> Peelback reconstructs those earlier generations and diffs them against the current one, plus
> the usual suspects: text under filled shapes, invisible render mode, cropped-away content,
> `/Thumb` images that can predate a redaction, metadata with absolute file paths in it,
> attachments, hidden OCGs.
>
> Two things I'd point at specifically:
>
> **It parses PDF itself rather than wrapping pdf.js.** Not for fun — pdf.js doesn't expose raw
> xref chains, prior revisions, `/Thumb`, or separate CropBox/MediaBox, so every browser-based
> checker I found is capped at the same set of shallow checks. Own parser, own DEFLATE
> implementation, fuzz-tested against zlib.
>
> **Zero dependencies, and the build fails if the output references anything remote.** The
> browser version is one 150 KB HTML file. Save it, unplug your network, it still works. That
> matters because the people who most need to check a redaction are exactly the ones who can't
> upload the document to find out.
>
> It reports, it doesn't fix. Detector and destroyer are different products and I'd rather not
> pretend to be both.
>
> Tests run against generated PDFs with deliberately planted leaks — real `/Prev` chains, real
> rectangles over real text — and there's an explicit test that a clean file produces zero
> findings, because false positives are how a tool like this gets ignored.
>
> Would especially like to hear about files it gets wrong in either direction.
>
> https://github.com/Ax1zz/peelback

**Timing:** Tuesday–Thursday, 08:00–10:00 ET. Be present for the first three hours; HN rewards
an author who answers technical questions properly.

**Expect to be asked:** why not pdf.js (answer above); what about glyph-position recovery
(PoPETs 2023, not implemented, documented as a gap); does it handle encrypted files (no, refuses
rather than half-analysing); how is this different from Acrobat's Remove Hidden Information
(Acrobat is close on coverage, but it's $239.88/yr, desktop-only, and doesn't do CropBox or
`/Thumb`).

---

## Reddit — reply template for r/lawyers, r/LawFirm, r/paralegal

Only post as a **reply** in a thread where somebody is already asking about redaction, metadata,
or an inadvertent-disclosure scare. Search terms that surface those threads: *"redaction
failed"*, *"metadata scrubbing"*, *"inadvertent disclosure"*, *"how do you check redactions"*,
*"opposing counsel found"*.

> Two things worth knowing here, because the second one catches people who did everything right.
>
> The obvious one: a black box drawn in Preview, Word, or most annotation tools sits *on top of*
> the text. The text is still in the file and comes out with copy-paste. That's what happened in
> the Manafort filing in 2019.
>
> The one almost nobody checks: PDF saves incrementally by default. Edits get appended and the
> original bytes stay put. So you can redact properly, save, and send a file that still contains
> the unredacted version inside it.
>
> Practical answer that doesn't depend on any tool: **flatten before you file.** Print to PDF, or
> export as images. That destroys the text layer and collapses the revision history at the same
> time.
>
> If you want to verify rather than assume, I wrote a free thing that checks for both — it runs
> entirely in your browser with no upload, which was the whole point, since you obviously can't
> send a client file to a website to ask whether it leaks. One HTML file, MIT licensed, no
> account: https://github.com/Ax1zz/peelback
>
> It only reports; it doesn't fix anything. Flattening is still the fix.

**Note to self:** the flattening advice must come *before* the link and must be genuinely useful
on its own. If someone reads only the first half they should still leave better off.

---

## r/privacy / r/netsec / Lobsters draft

> **A PDF leak scanner that runs entirely in your browser, with zero dependencies**
>
> Built this after reading through the DOJ Epstein release analysis — roughly 12,000 text-based
> PDFs published with rectangles drawn over live text, 285 recoverable fragments in a single
> complaint, whole archive re-issued as flat images two months later.
>
> The design constraint that drove everything: the person who needs to verify a redaction cannot
> upload the document to verify it. So:
>
> - One HTML file, ~150 KB. No `<script src>`, no `<link>`, no fonts, no analytics.
> - Zero dependencies. Not "minimal" — the `dependencies` block is empty. DEFLATE is implemented
>   in the repo and fuzz-tested against zlib.
> - The build script fails if it would emit a file referencing anything remote, and a test
>   asserts it separately.
> - Save it, disconnect, open it. That's the test.
>
> Beyond the usual metadata scrubbing it does prior-revision recovery from the `/Prev` chain,
> CropBox/MediaBox off-canvas content, and `/Thumb` thumbnails that can predate a redaction —
> none of which the pdf.js-based tools can reach.
>
> Please try to break it. Crafted files welcome.

---

## Investigative journalism framing

Different emphasis: for reporters the risk is not embarrassment, it is a source getting hurt.

> If you publish source documents, two things in PDF can burn a source after you've redacted:
> text under drawn boxes, and the previous revision that incremental saving leaves inside the
> file. The second one survives a correct redaction.
>
> Rasterising before publication defeats both. If you want to check a file rather than trust the
> process, this runs locally with no upload: https://github.com/Ax1zz/peelback

Post to the NICAR-L list and relevant journalism communities. **Do not** post to public threads
about a live investigation.

---

## Product Hunt

**Tagline:** See what your PDF is still telling people.

**Description:**

> Drawing a black box over text doesn't remove the text — and PDF's incremental saving keeps your
> unredacted previous version inside the file even when you redact correctly.
>
> Peelback audits a PDF before you send it: text hiding under redaction boxes, earlier saved
> revisions, invisible text, cropped-away content, embedded thumbnails that predate an edit,
> metadata leaking your username and folder structure, attachments, hidden layers.
>
> It runs entirely in your browser. One HTML file, no upload, no server, no account, no
> dependencies — save it and it works offline. Free and MIT licensed.
>
> Built for the people who can't upload a document to check it: lawyers, journalists,
> public-records officers.

---

## What success looks like

Deliberately modest, because this is a utility and not a company:

- **Month 1:** Show HN front page; a handful of "this found something in a file I was about to
  send" reports. Those reports are the real metric.
- **Month 3:** Cited in a legal-tech or journalism-security guide. Someone wires the CLI into an
  outbound-document pipeline.
- **Ongoing:** False-negative reports arriving and getting fixed. That loop is the only thing
  that makes a detector trustworthy over time.

**Non-goals:** monetisation, a hosted version (it would defeat the entire premise), and
enterprise anything.
