#!/usr/bin/env node
/**
 * Builds a self-running demo page from the real dist/peelback.html.
 *
 * It embeds a fixture PDF as base64 and feeds it through the genuine drop handler by
 * dispatching a real change event on the file input — so what you see rendered is the
 * actual product code path, not a mock-up of it. Used for screenshots and for eyeballing
 * the result UI without a file picker.
 *
 * Usage: node tools/mkdemo.js <fixture.pdf> [outName.html]
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const fixture = process.argv[2] || 'incremental.pdf';
const outName = process.argv[3] || ('demo-' + fixture.replace(/\.pdf$/, '') + '.html');

const distPath = path.join(ROOT, 'dist', 'peelback.html');
if (!fs.existsSync(distPath)) {
  process.stderr.write('run `node build.js` first\n');
  process.exit(1);
}
const html = fs.readFileSync(distPath, 'utf8');
const pdfPath = path.join(ROOT, 'test', 'fixtures', fixture);
const b64 = fs.readFileSync(pdfPath).toString('base64');

// --compact hides the chrome so the report itself fills the frame, which is what a
// README screenshot should show.
const compact = process.argv.includes('--compact');

const injected = `
<script>
(function () {
  var b64 = ${JSON.stringify(b64)};
  var bin = atob(b64);
  var bytes = new Uint8Array(bin.length);
  for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  var file = new File([bytes], ${JSON.stringify(fixture)}, { type: 'application/pdf' });
  var dt = new DataTransfer();
  dt.items.add(file);
  var input = document.getElementById('file');
  input.files = dt.files;
  input.dispatchEvent(new Event('change', { bubbles: true }));
  ${compact ? `
  setTimeout(function () {
    var hide = ['#drop', '.about', 'footer', '.assure'];
    hide.forEach(function (s) {
      var el = document.querySelector(s);
      if (el) el.style.display = 'none';
    });
    var h = document.querySelector('header');
    if (h) h.style.padding = '30px 0 18px';
    var o = document.getElementById('out');
    if (o) o.style.marginTop = '22px';
  }, 260);` : ''}
})();
</script>
`;

const out = html.replace('</body>', injected + '</body>');
const outPath = path.join(ROOT, 'dist', outName);
fs.writeFileSync(outPath, out);
process.stdout.write(`wrote dist/${outName} (auto-runs ${fixture})\n`);
