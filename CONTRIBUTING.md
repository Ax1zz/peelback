# Contributing to Peelback

Thank you for looking. This tool makes accusations about people's confidential documents, so
correctness matters more here than features.

## The single most valuable contribution

**A case Peelback got wrong.** Either direction:

- *"Peelback missed this."* A PDF with recoverable content that came back clean. This is the
  serious one — a false negative is someone filing a document they thought was safe.
- *"Peelback flagged this and it was fine."* A false positive. Almost as bad, because a tool
  that cries wolf gets ignored, and then it misses the real thing.

### ⚠️ Never attach a confidential document to an issue

This should not need saying on this particular project, but: do not upload a real client file,
a sealed filing, an unpublished manuscript, or anything else you would not put on a billboard.

Instead, do one of these:

1. **Reproduce it synthetically.** [`tools/mkfixtures.js`](tools/mkfixtures.js) builds PDFs with
   planted leaks from scratch. Copy the closest fixture, change it until it reproduces your
   problem, and attach that.
2. **Describe the provenance.** Which program produced the PDF, which version, which export or
   save settings, which redaction method. That is often enough to reconstruct the case.
3. **Send the structure, not the content.** `peelback yourfile.pdf --json` output with the
   `evidence` arrays stripped tells us a lot and leaks nothing.

## Development

```bash
git clone https://github.com/Ax1zz/peelback.git
cd peelback
npm run fixtures     # generate the test PDFs
npm test             # run the suite
npm run build        # rebuild dist/peelback.html
```

No dependencies to install. That is deliberate — see below.

## House rules

**Zero dependencies, permanently.** Both `dependencies` and `devDependencies` are empty and must
stay that way. The whole value proposition is a single auditable file that a security team can
read before approving. Every package added is a supply chain that a user of this tool would have
to audit. If you need DEFLATE, it is in `src/inflate.js`. If you need to parse something, parse it.

**No network, ever.** `build.js` fails the build if the output references any remote resource,
and `test/bundle.test.js` asserts it independently. Do not add a font, a CDN script, an icon
set, or an analytics beacon.

**Every new check needs a fixture.** Add a generator to `tools/mkfixtures.js` that produces a
real PDF containing the real leak, then a test that asserts detection. Mocked input proves
nothing about a format this hostile.

**Every new check must also prove it is quiet.** Add an assertion that the clean fixture, and
ideally the real-world PDFs you tested with, do not trigger it. A check that fires on ordinary
documents is worse than no check.

**Analysis must never throw.** `analyze()` returns a report with `ok: false` on bad input; it
does not raise. Any check that can throw belongs inside the `safe()` wrapper in `analyze.js`.

**Never report a file as clean when you could not read it.** If parsing was incomplete, say so
loudly. Silence from a failed parse is the most dangerous output this tool could produce.

## Code style

Plain CommonJS, no transpiler, no build step for the library. Comments explain *why*, not *what*
— particularly for the PDF-spec quirks, since the next reader will not have the spec open.
Reference the ISO 32000 section when the behaviour is spec-driven.

## Security

If you find a way to make Peelback exfiltrate data, execute code from a crafted PDF, or hang the
browser indefinitely, please open a normal issue — the tool holds no secrets and processes
everything locally, so there is no embargo to respect. Do include the crafted file, since by
definition it is yours and not a client's.
