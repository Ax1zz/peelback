'use strict';

/**
 * Guards the browser build.
 *
 * The single-file HTML is what most users will actually run, so it needs the same
 * guarantees as the Node path: it must load, it must produce byte-identical findings,
 * and it must not reference anything remote.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const DIST = path.join(ROOT, 'dist', 'peelback.html');
const FIXTURES = path.join(__dirname, 'fixtures');

const { analyze } = require('../src/analyze.js');

function distHtml() {
  if (!fs.existsSync(DIST)) {
    // Build on demand so `npm test` works from a clean checkout.
    require('node:child_process').execFileSync(process.execPath, [path.join(ROOT, 'build.js')], {
      cwd: ROOT, stdio: 'ignore',
    });
  }
  return fs.readFileSync(DIST, 'utf8');
}

function loadBundle(html) {
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  const engine = scripts.find((s) => s.includes('window.Peelback'));
  assert.ok(engine, 'the built HTML must contain the engine script');

  const sandbox = {
    window: {}, console, TextDecoder, Uint8Array, Int32Array, Uint16Array, Float64Array,
    Math, Date, JSON, Map, Set, Array, Object, String, Number, Boolean, Error, TypeError,
    RangeError, parseInt, parseFloat, isNaN, isFinite, Symbol,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(engine, sandbox, { filename: 'peelback.bundle.js', timeout: 30000 });
  return sandbox.window;
}

test('the built HTML contains no external resource references', () => {
  const html = distHtml();
  assert.doesNotMatch(html, /<script[^>]+src=/i, 'no <script src>');
  assert.doesNotMatch(html, /<link[^>]+href=/i, 'no <link href>');
  assert.doesNotMatch(html, /@import\s/i, 'no CSS @import');
  assert.doesNotMatch(html, /fonts\.googleapis|fonts\.gstatic|cdn\.|unpkg|jsdelivr/i, 'no CDN hosts');

  const urls = html.match(/https?:\/\/[^\s"'<>)]+/gi) || [];
  const offenders = urls.filter((u) => !/github\.com|w3\.org\/2000\/svg|schema\.org/i.test(u));
  assert.deepStrictEqual(offenders, [], 'the offline promise must hold: no remote URLs');
});

test('the bundle exposes a working analyze()', () => {
  const win = loadBundle(distHtml());
  assert.ok(win.Peelback, 'window.Peelback must exist');
  assert.strictEqual(typeof win.Peelback.analyze, 'function');
  assert.strictEqual(typeof win.Peelback.VERSION, 'string');
});

test('the bundle produces identical findings to the source modules', () => {
  const win = loadBundle(distHtml());
  const names = fs.readdirSync(FIXTURES).filter((n) => n.endsWith('.pdf')).sort();
  assert.ok(names.length >= 10, 'fixtures should be generated before running this test');

  for (const name of names) {
    const bytes = new Uint8Array(fs.readFileSync(path.join(FIXTURES, name)));
    const fromBundle = win.Peelback.analyze(bytes, { filename: name });
    const fromSource = analyze(new Uint8Array(fs.readFileSync(path.join(FIXTURES, name))), { filename: name });

    assert.strictEqual(fromBundle.ok, fromSource.ok, `${name}: ok flag must match`);
    assert.deepStrictEqual(
      JSON.parse(JSON.stringify(fromBundle.findings)),
      JSON.parse(JSON.stringify(fromSource.findings)),
      `${name}: bundle and source must report identical findings`,
    );
    if (fromBundle.ok) {
      assert.strictEqual(
        fromBundle.summary.verdict, fromSource.summary.verdict,
        `${name}: verdict must match`,
      );
    }
  }
});

test('the bundle survives hostile input without throwing', () => {
  const win = loadBundle(distHtml());
  const inputs = [new Uint8Array(0), new Uint8Array(50), new Uint8Array(2000).fill(0x3c)];
  for (const i of inputs) {
    assert.doesNotThrow(() => win.Peelback.analyze(i));
  }
});
