/**
 * Structural leak checks: everything that survives "Save As" and is invisible in a
 * normal viewer -- metadata, annotations, form values, attachments, hidden layers,
 * active content, bookmark titles, and embedded page thumbnails.
 */

'use strict';

const { Name, Ref, PDFString, Dict, StreamObj } = require('../lexer.js');
const { decodeStream } = require('../filters.js');

function textOf(v) {
  if (v instanceof PDFString) return v.toText();
  if (v instanceof Name) return '/' + v.name;
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return null;
}

function tidy(s, max = 300) {
  const t = String(s).replace(/[\r\n]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  return t.length > max ? t.slice(0, max) + '…' : t;
}

/**
 * Local filesystem paths in metadata are the sharpest metadata leak: they expose a
 * username and the internal directory layout of the machine that made the file.
 */
const PATH_PATTERNS = [
  /^[A-Za-z]:\\/,                       // C:\Users\jsmith\...
  /\\\\[^\\]+\\/,                       // \\fileserver\share\...
  /^\/(Users|home|Volumes|mnt|media|srv|var|tmp|opt|private)\//,
  /file:\/\/\//i,
  /[A-Za-z]:\\Users\\/i,
];
function looksLikePath(s) {
  return PATH_PATTERNS.some((re) => re.test(s));
}

function checkMetadata(doc) {
  const findings = [];
  const info = doc.getInfo();
  const rows = [];
  const pathHits = [];

  if (info instanceof Dict) {
    for (const [k, rawV] of info.entries()) {
      const v = doc.resolve(rawV);
      const s = textOf(v);
      if (s === null || s.trim() === '') continue;
      if (k === 'CreationDate' || k === 'ModDate') { rows.push(`${k}: ${tidy(s, 60)}`); continue; }
      rows.push(`${k}: ${tidy(s)}`);
      if (looksLikePath(s)) pathHits.push(`${k}: ${tidy(s)}`);
    }
  }

  // XMP: search it for the same person/path signals without pretending to parse RDF.
  let xmpRows = [];
  const cat = doc.getCatalog();
  const mdRef = cat ? cat.get('Metadata') : null;
  const md = doc.resolve(mdRef);
  if (md instanceof StreamObj) {
    try {
      const dec = decodeStream(md, (v) => doc.resolve(v));
      let xml = '';
      for (let i = 0; i < dec.data.length; i++) xml += String.fromCharCode(dec.data[i]);
      const interesting = [
        'dc:creator', 'xmp:CreatorTool', 'pdf:Producer', 'xmpMM:DocumentID',
        'xmpMM:InstanceID', 'photoshop:AuthorsPosition', 'dc:title', 'dc:subject',
        'xmp:CreateDate', 'xmp:ModifyDate', 'pdfaid:part', 'xmpMM:History',
      ];
      for (const tag of interesting) {
        const re = new RegExp(`<${tag}[^>]*>([\\s\\S]{0,400}?)</${tag}>`, 'i');
        const m = xml.match(re);
        if (m) {
          const val = tidy(m[1].replace(/<[^>]+>/g, ' '));
          if (val) {
            xmpRows.push(`${tag}: ${val}`);
            if (looksLikePath(val)) pathHits.push(`XMP ${tag}: ${val}`);
          }
        }
      }
      // Stray absolute paths anywhere in the XMP packet
      const pathRe = /(?:[A-Za-z]:\\[^\s"'<>]{3,120}|\/(?:Users|home|Volumes)\/[^\s"'<>]{3,120})/g;
      const found = xml.match(pathRe) || [];
      for (const f of new Set(found.slice(0, 10))) pathHits.push(`XMP: ${tidy(f)}`);
      if (dec.data.length && !xmpRows.length) xmpRows.push(`XMP packet present (${dec.data.length} bytes)`);
    } catch { /* metadata stream unreadable; not fatal */ }
  }

  if (pathHits.length) {
    findings.push({
      id: 'metadata-filepath',
      severity: 'high',
      title: 'Metadata contains a local file path',
      page: null,
      count: pathHits.length,
      detail:
        'An absolute path from the machine that produced this file is stored in its metadata. ' +
        'Paths routinely expose a username, an employer, a matter or client name, and the ' +
        'internal folder structure of a private system.',
      evidence: [...new Set(pathHits)].slice(0, 20),
    });
  }

  const all = [...rows, ...xmpRows];
  if (all.length) {
    findings.push({
      id: 'metadata',
      severity: 'medium',
      title: 'Document metadata is present',
      page: null,
      count: all.length,
      detail:
        'These fields travel with the file and are visible in any viewer\'s properties dialog. ' +
        'Author and producer fields commonly identify a named individual and the software and ' +
        'organisation that created the document.',
      evidence: all.slice(0, 30),
    });
  }
  return findings;
}

const HIDDEN_FLAG = 2;      // bit position 2 in /F
const NOVIEW_FLAG = 32;     // bit position 6

function checkAnnotations(doc, pages) {
  const findings = [];
  const comments = [];
  const unappliedRedactions = [];
  const links = [];

  pages.forEach((page, i) => {
    const annots = doc.resolve(page.get('Annots'));
    if (!Array.isArray(annots)) return;
    for (const aRef of annots.slice(0, 3000)) {
      const a = doc.resolve(aRef);
      if (!(a instanceof Dict)) continue;
      const sub = doc.resolve(a.get('Subtype'));
      const subName = sub instanceof Name ? sub.name : '?';
      const contents = textOf(doc.resolve(a.get('Contents')));
      const title = textOf(doc.resolve(a.get('T')));
      const flags = doc.resolve(a.get('F'));
      const hidden = typeof flags === 'number' && ((flags & HIDDEN_FLAG) || (flags & NOVIEW_FLAG));

      if (subName === 'Redact') {
        const overlay = textOf(doc.resolve(a.get('OverlayText')));
        unappliedRedactions.push(
          `page ${i + 1}: /Redact annotation${overlay ? ` (overlay "${tidy(overlay, 60)}")` : ''}`,
        );
        continue;
      }
      if (subName === 'Link') {
        const act = doc.resolve(a.get('A'));
        const uri = act instanceof Dict ? textOf(doc.resolve(act.get('URI'))) : null;
        if (uri) links.push(`page ${i + 1}: ${tidy(uri, 160)}`);
        continue;
      }
      if (subName === 'Popup') continue;  // the parent annotation already carries the text
      if (subName === 'Widget') continue; // form fields are reported by checkFormFields
      if (contents || title) {
        comments.push(
          `page ${i + 1} [${subName}${hidden ? ', hidden' : ''}]` +
          `${title ? ` by ${tidy(title, 60)}` : ''}: ${tidy(contents || '(no text)', 200)}`,
        );
      }
    }
  });

  if (unappliedRedactions.length) {
    findings.push({
      id: 'unapplied-redaction',
      severity: 'critical',
      title: 'Redaction marks were placed but never applied',
      page: null,
      count: unappliedRedactions.length,
      detail:
        'The file contains /Redact annotations. These are only marks describing what should be ' +
        'removed; until the redaction is applied the underlying content is completely intact. ' +
        'A file in this state has been marked up for redaction, not redacted.',
      evidence: unappliedRedactions.slice(0, 30),
    });
  }
  if (comments.length) {
    findings.push({
      id: 'annotations',
      severity: 'medium',
      title: 'Comments and annotations are still attached',
      page: null,
      count: comments.length,
      detail:
        'Review comments, sticky notes and markup remain in the file. They carry both text and ' +
        'author names, and are often internal deliberation never meant for the recipient.',
      evidence: comments.slice(0, 40),
    });
  }
  if (links.length) {
    findings.push({
      id: 'external-links',
      severity: 'low',
      title: 'External link targets',
      page: null,
      count: links.length,
      detail: 'Link annotations point outside the document. Check that none reference an internal host or a private share.',
      evidence: [...new Set(links)].slice(0, 25),
    });
  }
  return findings;
}

function checkFormFields(doc) {
  const cat = doc.getCatalog();
  if (!cat) return [];
  const acro = doc.resolve(cat.get('AcroForm'));
  if (!(acro instanceof Dict)) return [];
  const fields = doc.resolve(acro.get('Fields'));
  if (!Array.isArray(fields)) return [];

  const rows = [];
  const seen = new Set();
  const walk = (ref, depth, prefix) => {
    if (depth > 24 || rows.length > 800) return;
    const key = ref instanceof Ref ? ref.key : null;
    if (key) { if (seen.has(key)) return; seen.add(key); }
    const f = doc.resolve(ref);
    if (!(f instanceof Dict)) return;

    const partial = textOf(doc.resolve(f.get('T')));
    const fullName = partial ? (prefix ? `${prefix}.${partial}` : partial) : prefix;
    const kids = doc.resolve(f.get('Kids'));
    if (Array.isArray(kids) && kids.length) {
      for (const k of kids) walk(k, depth + 1, fullName);
      // A widget kid can also hold a value; fall through only if this node has one.
    }
    const v = doc.resolve(f.get('V'));
    const s = textOf(v);
    if (s !== null && s.trim() !== '' && s !== '/Off') {
      const flags = doc.resolve(f.get('Ff'));
      const annotFlags = doc.resolve(f.get('F'));
      const hidden = typeof annotFlags === 'number' && (annotFlags & HIDDEN_FLAG);
      rows.push(`${fullName || '(unnamed)'}${hidden ? ' [hidden]' : ''} = ${tidy(s, 180)}`);
    }
  };
  for (const f of fields.slice(0, 2000)) walk(f, 0, '');

  if (!rows.length) return [];
  return [{
    id: 'form-fields',
    severity: 'medium',
    title: 'Form fields still hold their values',
    page: null,
    count: rows.length,
    detail:
      'Filled form values are stored separately from the page content. Flattening the appearance ' +
      'or printing to PDF does not always clear them, and hidden fields are never visible at all.',
    evidence: rows.slice(0, 40),
  }];
}

function checkAttachments(doc) {
  const cat = doc.getCatalog();
  const found = [];

  const addFileSpec = (fsRaw, where) => {
    const fs = doc.resolve(fsRaw);
    if (!(fs instanceof Dict)) return;
    const name = textOf(doc.resolve(fs.get('UF'))) || textOf(doc.resolve(fs.get('F'))) || '(unnamed)';
    const ef = doc.resolve(fs.get('EF'));
    let size = null;
    if (ef instanceof Dict) {
      const stream = doc.resolve(ef.get('F')) || doc.resolve(ef.get('UF'));
      if (stream instanceof StreamObj) {
        const params = doc.resolve(stream.dict.get('Params'));
        const declared = params instanceof Dict ? doc.resolve(params.get('Size')) : null;
        size = typeof declared === 'number' ? declared : stream.raw.length;
      }
    }
    found.push(`${tidy(name, 120)}${size !== null ? ` (${size} bytes)` : ''}${where ? ` — ${where}` : ''}`);
  };

  // Document-level: /Names /EmbeddedFiles name tree
  if (cat) {
    const names = doc.resolve(cat.get('Names'));
    if (names instanceof Dict) {
      const walkTree = (nodeRaw, depth) => {
        if (depth > 24) return;
        const node = doc.resolve(nodeRaw);
        if (!(node instanceof Dict)) return;
        const arr = doc.resolve(node.get('Names'));
        if (Array.isArray(arr)) for (let i = 1; i < arr.length; i += 2) addFileSpec(arr[i], null);
        const kids = doc.resolve(node.get('Kids'));
        if (Array.isArray(kids)) for (const k of kids.slice(0, 500)) walkTree(k, depth + 1);
      };
      walkTree(names.get('EmbeddedFiles'), 0);
    }
  }
  // Page-level: FileAttachment annotations
  for (const [i, page] of doc.getPages().entries()) {
    const annots = doc.resolve(page.get('Annots'));
    if (!Array.isArray(annots)) continue;
    for (const aRef of annots.slice(0, 2000)) {
      const a = doc.resolve(aRef);
      if (!(a instanceof Dict)) continue;
      const sub = doc.resolve(a.get('Subtype'));
      if (sub instanceof Name && sub.name === 'FileAttachment') addFileSpec(a.get('FS'), `page ${i + 1}`);
    }
  }

  if (!found.length) return [];
  return [{
    id: 'attachments',
    severity: 'high',
    title: 'Files are embedded inside this PDF',
    page: null,
    count: found.length,
    detail:
      'Whole files are carried inside the document. Recipients can extract them, and an embedded ' +
      'spreadsheet or original source document frequently contains far more than the PDF shows.',
    evidence: [...new Set(found)].slice(0, 25),
  }];
}

function checkOptionalContent(doc) {
  const cat = doc.getCatalog();
  if (!cat) return [];
  const ocp = doc.resolve(cat.get('OCProperties'));
  if (!(ocp instanceof Dict)) return [];

  const nameOf = (ref) => {
    const g = doc.resolve(ref);
    if (!(g instanceof Dict)) return null;
    return textOf(doc.resolve(g.get('Name'))) || '(unnamed layer)';
  };
  const all = (doc.resolve(ocp.get('OCGs')) || []).map((r) => ({ ref: r, name: nameOf(r) })).filter((x) => x.name);
  const dflt = doc.resolve(ocp.get('D'));
  const offRefs = dflt instanceof Dict ? (doc.resolve(dflt.get('OFF')) || []) : [];
  const offKeys = new Set(offRefs.map((r) => (r instanceof Ref ? r.key : String(r))));
  const offNames = all.filter((x) => x.ref instanceof Ref && offKeys.has(x.ref.key)).map((x) => x.name);

  if (!all.length) return [];
  const severity = offNames.length ? 'high' : 'medium';
  return [{
    id: 'optional-content',
    severity,
    title: offNames.length
      ? 'Hidden layers are switched off but still present'
      : 'Document uses optional content layers',
    page: null,
    count: all.length,
    detail:
      'Optional content groups (layers) can be toggled by the reader. A layer that is off by ' +
      'default is invisible on open but fully present in the file, and any viewer can switch it ' +
      'back on.' + (offNames.length ? ` Layers off by default: ${offNames.map((n) => `"${n}"`).join(', ')}.` : ''),
    evidence: all.map((x) => x.name + (offNames.includes(x.name) ? '  [OFF by default]' : '')).slice(0, 30),
  }];
}

function checkActiveContent(doc) {
  const cat = doc.getCatalog();
  const hits = [];
  // /GoTo and /Named merely jump to a page on open. Flagging those as "active content"
  // would fire on a large share of ordinary documents and train users to ignore this
  // check, so only genuinely executable or outbound actions count.
  const BENIGN_ACTIONS = new Set(['GoTo', 'Named', 'Thread', 'Trans']);
  if (cat) {
    if (cat.has('OpenAction')) {
      const oa = doc.resolve(cat.get('OpenAction'));
      if (oa instanceof Dict) {
        const s = doc.resolve(oa.get('S'));
        const kind = s instanceof Name ? s.name : null;
        if (kind && !BENIGN_ACTIONS.has(kind)) {
          hits.push(`/OpenAction (/${kind}) runs when the document is opened`);
        }
      }
      // An array-valued OpenAction is a plain destination; nothing executes.
    }
    if (cat.has('AA')) hits.push('/AA additional-actions dictionary on the document');
    const names = doc.resolve(cat.get('Names'));
    if (names instanceof Dict && names.has('JavaScript')) hits.push('Document-level JavaScript in /Names');
  }
  for (const [i, page] of doc.getPages().entries()) {
    if (page.has('AA')) hits.push(`page ${i + 1}: /AA page actions`);
    const annots = doc.resolve(page.get('Annots'));
    if (!Array.isArray(annots)) continue;
    for (const aRef of annots.slice(0, 1500)) {
      const a = doc.resolve(aRef);
      if (!(a instanceof Dict)) continue;
      const act = doc.resolve(a.get('A'));
      if (!(act instanceof Dict)) continue;
      const s = doc.resolve(act.get('S'));
      const sn = s instanceof Name ? s.name : '';
      if (sn === 'JavaScript') hits.push(`page ${i + 1}: JavaScript action on an annotation`);
      else if (sn === 'Launch') hits.push(`page ${i + 1}: /Launch action (runs an external file)`);
    }
  }
  if (!hits.length) return [];
  return [{
    id: 'active-content',
    severity: 'medium',
    title: 'Document contains active content',
    page: null,
    count: hits.length,
    detail:
      'Scripts and automatic actions are embedded. Beyond the security question, script source ' +
      'often contains internal comments, server names, or logic that reveals how the document was produced.',
    evidence: [...new Set(hits)].slice(0, 25),
  }];
}

function checkThumbnails(doc, pages) {
  const withThumb = [];
  pages.forEach((page, i) => {
    const t = page.get('Thumb');
    if (!t) return;
    const st = doc.resolve(t);
    const size = st instanceof StreamObj ? st.raw.length : null;
    withThumb.push(`page ${i + 1}${size !== null ? ` (${size} bytes)` : ''}`);
  });
  if (!withThumb.length) return [];
  return [{
    id: 'embedded-thumbnails',
    severity: 'high',
    title: 'Embedded page thumbnails are present',
    page: null,
    count: withThumb.length,
    detail:
      'The file carries pre-rendered thumbnail images of its pages. Thumbnails are generated at ' +
      'save time and are not regenerated when page content changes, so a thumbnail can still ' +
      'depict the page as it looked before an edit or a redaction. Extract and inspect them.',
    evidence: withThumb.slice(0, 30),
  }];
}

function checkOutline(doc) {
  const cat = doc.getCatalog();
  if (!cat) return [];
  const outlines = doc.resolve(cat.get('Outlines'));
  if (!(outlines instanceof Dict)) return [];
  const titles = [];
  const seen = new Set();
  const walk = (ref, depth) => {
    if (depth > 32 || titles.length > 400) return;
    let node = ref;
    let guard = 0;
    while (node && guard++ < 2000) {
      const key = node instanceof Ref ? node.key : null;
      if (key) { if (seen.has(key)) break; seen.add(key); }
      const d = doc.resolve(node);
      if (!(d instanceof Dict)) break;
      const t = textOf(doc.resolve(d.get('Title')));
      if (t) titles.push('  '.repeat(depth) + tidy(t, 120));
      if (d.has('First')) walk(d.get('First'), depth + 1);
      node = d.get('Next');
    }
  };
  if (outlines.has('First')) walk(outlines.get('First'), 0);
  if (!titles.length) return [];
  return [{
    id: 'outline',
    severity: 'low',
    title: 'Bookmark titles',
    page: null,
    count: titles.length,
    detail:
      'Bookmarks are stored as text and often keep original section names, working titles, or ' +
      'the names of exhibits that were later removed from the body.',
    evidence: titles.slice(0, 40),
  }];
}

module.exports = {
  checkMetadata, checkAnnotations, checkFormFields, checkAttachments,
  checkOptionalContent, checkActiveContent, checkThumbnails, checkOutline,
  looksLikePath, textOf,
};
