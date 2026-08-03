#!/usr/bin/env node
/**
 * peelback — local PDF disclosure audit.
 *
 * Exits 2 when critical findings exist and 1 when high findings exist, so it can be
 * wired into a pre-filing gate:  peelback brief.pdf || echo "do not file"
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { analyze, VERSION } = require('./src/analyze.js');
const { renderText } = require('./src/report.js');

const USAGE = `
peelback ${VERSION} — see what your PDF is still telling people

  Audits a PDF for content a recipient could recover but you did not mean to
  disclose: text under redaction boxes, earlier saved revisions, invisible text,
  cropped-away content, metadata, attachments, hidden layers and more.

  Everything runs locally. Nothing is uploaded, and no network is used.

USAGE
  peelback <file.pdf> [file2.pdf ...] [options]

OPTIONS
  --json              Machine-readable output (all evidence, nothing truncated)
  --quiet             Only print files that have findings
  --fail-on <level>   Exit non-zero at this level or worse.
                      One of: critical (default), high, medium, low, any, never
  --max-pages <n>     Page limit per file (default 200)
  --no-colour         Disable ANSI colour
  --version           Print version
  --help              This message

EXIT CODES
  0  clean, or below the --fail-on threshold
  1  findings at or above the threshold
  2  a file could not be read or parsed
`;

const LEVELS = ['critical', 'high', 'medium', 'low', 'info'];

function parseArgs(argv) {
  const opts = { files: [], json: false, quiet: false, failOn: 'critical', maxPages: 200, colour: true };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') opts.json = true;
    else if (a === '--quiet' || a === '-q') opts.quiet = true;
    else if (a === '--no-colour' || a === '--no-color') opts.colour = false;
    else if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--version' || a === '-V') opts.version = true;
    else if (a === '--fail-on') {
      const v = argv[++i];
      if (!v || !(LEVELS.includes(v) || v === 'any' || v === 'never')) {
        throw new Error(`--fail-on needs one of: ${LEVELS.join(', ')}, any, never`);
      }
      opts.failOn = v;
    } else if (a === '--max-pages') {
      const v = parseInt(argv[++i], 10);
      if (!Number.isInteger(v) || v < 0) throw new Error('--max-pages needs a non-negative integer');
      opts.maxPages = v;
    } else if (a.startsWith('-')) {
      throw new Error(`unknown option ${a}`);
    } else {
      opts.files.push(a);
    }
  }
  return opts;
}

function thresholdMet(report, failOn) {
  if (failOn === 'never') return false;
  if (!report.ok) return true;
  const c = report.summary.counts;
  if (failOn === 'any') return report.summary.total > 0;
  const idx = LEVELS.indexOf(failOn);
  return LEVELS.slice(0, idx + 1).some((l) => (c[l] || 0) > 0);
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`peelback: ${err.message}\n`);
    process.exit(2);
  }

  if (opts.version) { process.stdout.write(VERSION + '\n'); return; }
  if (opts.help || opts.files.length === 0) {
    process.stdout.write(USAGE);
    process.exit(opts.help ? 0 : 2);
  }

  const colour = opts.colour && process.stdout.isTTY && !process.env.NO_COLOR;
  const results = [];
  let worstExit = 0;

  for (const file of opts.files) {
    let bytes;
    try {
      bytes = new Uint8Array(fs.readFileSync(file));
    } catch (err) {
      process.stderr.write(`peelback: cannot read ${file}: ${err.code || err.message}\n`);
      worstExit = 2;
      continue;
    }

    let report;
    try {
      report = analyze(bytes, { filename: path.basename(file), maxPages: opts.maxPages });
    } catch (err) {
      // analyze() is designed never to throw; if it does, that is a bug worth surfacing.
      process.stderr.write(`peelback: internal error on ${file}: ${err && err.stack ? err.stack : err}\n`);
      worstExit = 2;
      continue;
    }

    results.push(report);
    if (!report.ok) worstExit = Math.max(worstExit, 2);
    else if (thresholdMet(report, opts.failOn)) worstExit = Math.max(worstExit, 1);

    if (!opts.json) {
      const interesting = !report.ok || report.summary.total > 0;
      if (!opts.quiet || interesting) {
        process.stdout.write(renderText(report, { colour, width: process.stdout.columns || 92 }));
      }
    }
  }

  if (opts.json) {
    process.stdout.write(JSON.stringify(opts.files.length === 1 ? results[0] : results, null, 2) + '\n');
  }
  process.exit(worstExit);
}

if (require.main === module) main();
module.exports = { parseArgs, thresholdMet };
