/**
 * Renders a report as plain text for the terminal.
 * Kept separate from analysis so the same report object can drive the CLI, the
 * browser UI, and JSON output without any of them re-deriving conclusions.
 */

'use strict';

const SEVERITY_LABEL = {
  critical: 'CRITICAL',
  high: 'HIGH    ',
  medium: 'MEDIUM  ',
  low: 'LOW     ',
  info: 'INFO    ',
};

const COLOURS = {
  critical: '\x1b[1;97;41m',
  high: '\x1b[1;31m',
  medium: '\x1b[33m',
  low: '\x1b[36m',
  info: '\x1b[90m',
  reset: '\x1b[0m',
  dim: '\x1b[90m',
  bold: '\x1b[1m',
};

const VERDICT_TEXT = {
  'do-not-send': 'DO NOT SEND',
  review: 'NEEDS REVIEW',
  minor: 'MINOR FINDINGS',
  clean: 'CLEAN',
};

function wrap(text, width, indent) {
  const words = String(text).split(/\s+/);
  const lines = [];
  let line = '';
  for (const w of words) {
    if (line.length + w.length + 1 > width) { lines.push(line); line = w; }
    else line = line ? line + ' ' + w : w;
  }
  if (line) lines.push(line);
  return lines.map((l) => indent + l).join('\n');
}

function renderText(report, opts = {}) {
  const useColour = !!opts.colour;
  const width = Math.min(Math.max(opts.width || 92, 60), 120);
  const c = (key, s) => (useColour ? COLOURS[key] + s + COLOURS.reset : s);
  const out = [];

  out.push('');
  out.push(c('bold', `  peelback ${report.version}`) + c('dim', '  ·  local PDF disclosure audit'));
  if (report.filename) out.push(c('dim', `  file: ${report.filename}  (${report.bytes.toLocaleString()} bytes)`));
  out.push('  ' + '─'.repeat(width - 4));

  if (!report.ok) {
    out.push('');
    out.push(c('high', '  COULD NOT ANALYSE'));
    out.push(wrap(report.error || 'unknown error', width - 6, '  '));
    out.push('');
    return out.join('\n');
  }

  const v = report.summary.verdict;
  const verdictColour = v === 'do-not-send' ? 'critical' : v === 'review' ? 'high' : v === 'minor' ? 'medium' : 'info';
  out.push('');
  out.push('  ' + c(verdictColour, ` ${VERDICT_TEXT[v]} `) + '  ' + report.summary.headline);

  const cnt = report.summary.counts;
  const bits = ['critical', 'high', 'medium', 'low', 'info']
    .filter((k) => cnt[k] > 0)
    .map((k) => `${cnt[k]} ${k}`);
  out.push(c('dim', `  ${bits.length ? bits.join(' · ') : 'no findings'}   |   ` +
    `${report.stats.pages} page(s), ${report.stats.revisions} revision(s), ` +
    `${report.stats.elapsedMs}ms`));

  for (const f of report.findings) {
    out.push('');
    const head = `  ${SEVERITY_LABEL[f.severity]}  ${f.title}` + (f.page ? `  (page ${f.page})` : '');
    out.push(c(f.severity, head));
    out.push(wrap(f.detail, width - 12, '            '));
    if (f.evidence && f.evidence.length) {
      out.push('');
      for (const e of f.evidence.slice(0, opts.maxEvidence || 25)) {
        const line = String(e);
        out.push(c('dim', '            │ ') + (line.length > width - 16 ? line.slice(0, width - 19) + '…' : line));
      }
      if (f.evidence.length > (opts.maxEvidence || 25)) {
        out.push(c('dim', `            │ … and ${f.evidence.length - (opts.maxEvidence || 25)} more (use --json for all)`));
      }
    }
    if (f.remedy) out.push(wrap('Fix: ' + f.remedy, width - 12, '            '));
  }

  if (report.warnings.length) {
    out.push('');
    out.push(c('dim', '  Notes on this scan:'));
    for (const w of report.warnings.slice(0, 10)) out.push(c('dim', wrap('· ' + w, width - 8, '    ')));
  }

  out.push('');
  out.push(c('dim', '  Peelback reports what it can find. It is evidence, not a guarantee —'));
  out.push(c('dim', '  no tool can prove a document is safe to publish.'));
  out.push('');
  return out.join('\n');
}

module.exports = { renderText, VERDICT_TEXT, SEVERITY_LABEL };
