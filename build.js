#!/usr/bin/env node
/**
 * Bundles src/ plus the UI into one self-contained HTML file.
 *
 * The output has no <script src>, no <link>, no fonts, no CDN and no network calls of
 * any kind. That is a product requirement, not an optimisation: the target users are
 * people whose IT policy forbids sending a confidential document anywhere, and a single
 * auditable file is something a security team can actually read before approving.
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = __dirname;
const SRC = path.join(ROOT, 'src');
const OUT_DIR = path.join(ROOT, 'dist');

const ENTRY = 'analyze';
const MODULES = [
  'inflate', 'lexer', 'filters', 'stdfonts', 'document', 'content',
  'checks/text', 'checks/structure', 'checks/revisions', 'analyze', 'report',
];

/** Rewrite a relative require in module `from` to a canonical module id. */
function resolveId(from, spec) {
  if (!spec.startsWith('.')) return null;
  const dir = path.posix.dirname(from);
  let id = path.posix.normalize(path.posix.join(dir, spec));
  return id.replace(/\.js$/, '');
}

function bundle() {
  const chunks = [];
  for (const id of MODULES) {
    const file = path.join(SRC, id + '.js');
    let code = fs.readFileSync(file, 'utf8');

    code = code.replace(/require\((['"])([^'"]+)\1\)/g, (match, q, spec) => {
      const resolved = resolveId(id, spec);
      if (!resolved) throw new Error(`${id}.js requires a non-relative module "${spec}"; ` +
        'the browser bundle must have zero external dependencies');
      if (!MODULES.includes(resolved)) throw new Error(`${id}.js requires unknown module "${resolved}"`);
      return `__req(${JSON.stringify(resolved)})`;
    });

    chunks.push(
      `__mod[${JSON.stringify(id)}] = function (module, exports) {\n${code}\n};`,
    );
  }

  return `(function () {
'use strict';
var __mod = {}, __cache = {};
function __req(id) {
  if (__cache[id]) return __cache[id].exports;
  var m = { exports: {} };
  __cache[id] = m;
  __mod[id](m, m.exports);
  return m.exports;
}
${chunks.join('\n\n')}

window.Peelback = __req(${JSON.stringify(ENTRY)});
window.PeelbackReport = __req('report');
})();`;
}

function main() {
  const uiPath = path.join(ROOT, 'ui', 'index.html');
  let html = fs.readFileSync(uiPath, 'utf8');

  const engine = bundle();
  if (!html.includes('/*__PEELBACK_ENGINE__*/')) {
    throw new Error('ui/index.html is missing the /*__PEELBACK_ENGINE__*/ placeholder');
  }
  // Using a function replacer avoids $-pattern expansion mangling the code.
  html = html.replace('/*__PEELBACK_ENGINE__*/', () => engine);

  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  html = html.replace(/__VERSION__/g, pkg.version);

  // Enforce the zero-external-resource promise at build time so it cannot rot.
  const violations = [];
  if (/<script[^>]+src=/i.test(html)) violations.push('<script src=...>');
  if (/<link[^>]+href=/i.test(html)) violations.push('<link href=...>');
  if (/@import\s/i.test(html)) violations.push('CSS @import');
  const urlHits = html.match(/https?:\/\/[^\s"'<>)]+/gi) || [];
  const allowed = urlHits.filter((u) => /github\.com|w3\.org\/2000\/svg|schema\.org/i.test(u));
  if (urlHits.length !== allowed.length) {
    violations.push(`remote URL reference: ${urlHits.find((u) => !allowed.includes(u))}`);
  }
  if (violations.length) {
    throw new Error('build would produce a file that touches the network: ' + violations.join(', '));
  }

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const outFile = path.join(OUT_DIR, 'peelback.html');
  fs.writeFileSync(outFile, html);

  const kb = (Buffer.byteLength(html) / 1024).toFixed(1);
  process.stdout.write(`built dist/peelback.html  (${kb} KB, ${MODULES.length} modules, 0 external resources)\n`);
}

if (require.main === module) {
  try { main(); } catch (err) {
    process.stderr.write('build failed: ' + err.message + '\n');
    process.exit(1);
  }
}
module.exports = { bundle };
