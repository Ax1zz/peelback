/**
 * Generates real PDF files with deliberately planted leaks.
 *
 * These are genuine PDF bytes, not mocks: a real /Prev chain for the incremental
 * fixture, a real black rectangle painted over real text for the redaction fixture,
 * a real cross-reference stream and object stream for the modern-syntax fixture.
 * Tests that pass against these are tests that mean something.
 *
 * Usage: node tools/mkfixtures.js [outputDir]
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const enc = (s) => Buffer.from(s, 'latin1');

/** Assemble a classic (xref-table) PDF from numbered object bodies. */
function buildPDF(objects, trailerExtra = {}) {
  const parts = [enc('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n')];
  let offset = parts[0].length;
  const offsets = new Map();
  const maxNum = Math.max(...objects.map((o) => o.num));

  for (const obj of objects) {
    offsets.set(obj.num, offset);
    const head = enc(`${obj.num} 0 obj\n`);
    const body = Buffer.isBuffer(obj.body) ? obj.body : enc(obj.body);
    const tail = enc('\nendobj\n');
    parts.push(head, body, tail);
    offset += head.length + body.length + tail.length;
  }

  const xrefStart = offset;
  let xref = `xref\n0 ${maxNum + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= maxNum; i++) {
    const off = offsets.get(i);
    xref += off === undefined
      ? '0000000000 65535 f \n'
      : `${String(off).padStart(10, '0')} 00000 n \n`;
  }
  let trailer = `trailer\n<< /Size ${maxNum + 1} /Root 1 0 R`;
  for (const [k, v] of Object.entries(trailerExtra)) trailer += ` /${k} ${v}`;
  trailer += ` >>\nstartxref\n${xrefStart}\n%%EOF\n`;

  parts.push(enc(xref), enc(trailer));
  return Buffer.concat(parts);
}

/** Append an incremental update: new object bodies plus a new xref chained via /Prev. */
function appendIncremental(baseBuf, objects, trailerExtra = {}) {
  const prevStart = parseInt(
    baseBuf.toString('latin1').match(/startxref\s+(\d+)\s+%%EOF\s*$/m)[1],
    10,
  );
  const sizeMatch = baseBuf.toString('latin1').match(/\/Size\s+(\d+)/);
  const baseSize = sizeMatch ? parseInt(sizeMatch[1], 10) : 1;

  const parts = [baseBuf];
  let offset = baseBuf.length;
  const offsets = new Map();

  for (const obj of objects) {
    offsets.set(obj.num, offset);
    const head = enc(`${obj.num} 0 obj\n`);
    const body = Buffer.isBuffer(obj.body) ? obj.body : enc(obj.body);
    const tail = enc('\nendobj\n');
    parts.push(head, body, tail);
    offset += head.length + body.length + tail.length;
  }

  const xrefStart = offset;
  const nums = [...offsets.keys()].sort((a, b) => a - b);
  const newSize = Math.max(baseSize, Math.max(...nums) + 1);

  // One subsection per contiguous run of object numbers.
  let xref = 'xref\n';
  let i = 0;
  while (i < nums.length) {
    let j = i;
    while (j + 1 < nums.length && nums[j + 1] === nums[j] + 1) j++;
    xref += `${nums[i]} ${j - i + 1}\n`;
    for (let k = i; k <= j; k++) {
      xref += `${String(offsets.get(nums[k])).padStart(10, '0')} 00000 n \n`;
    }
    i = j + 1;
  }
  let trailer = `trailer\n<< /Size ${newSize} /Root 1 0 R /Prev ${prevStart}`;
  for (const [k, v] of Object.entries(trailerExtra)) trailer += ` /${k} ${v}`;
  trailer += ` >>\nstartxref\n${xrefStart}\n%%EOF\n`;

  parts.push(enc(xref), enc(trailer));
  return Buffer.concat(parts);
}

function stream(dictBody, data, compress = false) {
  let payload = Buffer.isBuffer(data) ? data : enc(data);
  let extra = '';
  if (compress) {
    payload = zlib.deflateSync(payload);
    extra = ' /Filter /FlateDecode';
  }
  return Buffer.concat([
    enc(`<< ${dictBody}${extra} /Length ${payload.length} >>\nstream\n`),
    payload,
    enc('\nendstream'),
  ]);
}

const FONT = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';

function simpleDoc(contentStr, { pageExtra = '', extraObjects = [], catalogExtra = '', trailerExtra = {}, compress = false } = {}) {
  const objs = [
    { num: 1, body: `<< /Type /Catalog /Pages 2 0 R ${catalogExtra} >>` },
    { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
    {
      num: 3,
      body: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] ` +
            `/Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R ${pageExtra} >>`,
    },
    { num: 4, body: stream('', contentStr, compress) },
    { num: 5, body: FONT },
    ...extraObjects,
  ];
  return buildPDF(objs, trailerExtra);
}

// ---------------------------------------------------------------- fixtures

const fixtures = {};

// 1. A clean document: visible text, nothing hidden. Must produce zero critical/high.
fixtures['clean.pdf'] = () =>
  simpleDoc(`BT /F1 14 Tf 72 700 Td (Quarterly Report) Tj ET
BT /F1 11 Tf 72 670 Td (All figures in this document are approved for public release.) Tj ET
BT /F1 11 Tf 72 650 Td (Contact the press office with questions.) Tj ET`);

// 2. Cosmetic redaction: a black rectangle painted over black text that is still there.
fixtures['covered-text.pdf'] = () =>
  simpleDoc(`BT /F1 12 Tf 72 700 Td (Witness name: ) Tj ET
BT /F1 12 Tf 160 700 Td (Jonathan Everly Marsh) Tj ET
BT /F1 12 Tf 72 670 Td (Account number: ) Tj ET
BT /F1 12 Tf 180 670 Td (4417 8890 2231 0067) Tj ET
BT /F1 12 Tf 72 640 Td (This line is genuinely public.) Tj ET
0 0 0 rg
158 694 150 18 re f
178 664 140 18 re f`);

// 3. Invisible text: rendering mode 3.
fixtures['invisible-text.pdf'] = () =>
  simpleDoc(`BT /F1 12 Tf 72 700 Td (Visible summary paragraph.) Tj ET
BT /F1 12 Tf 3 Tr 72 660 Td (INTERNAL ONLY: settlement authority up to 2.4 million) Tj ET`);

// 4. Incremental update: v1 contains the secret, v2 "redacts" it, both live in one file.
fixtures['incremental.pdf'] = () => {
  const v1 = simpleDoc(`BT /F1 12 Tf 72 700 Td (Memo to the board) Tj ET
BT /F1 12 Tf 72 670 Td (Proposed acquisition target: Halcyon Robotics GmbH) Tj ET
BT /F1 12 Tf 72 650 Td (Offer ceiling: EUR 48,500,000) Tj ET`);
  // The update replaces object 4 with a sanitised page. Object 4's original bytes remain.
  const redacted = stream('', `BT /F1 12 Tf 72 700 Td (Memo to the board) Tj ET
BT /F1 12 Tf 72 670 Td (Proposed acquisition target: [REDACTED]) Tj ET
BT /F1 12 Tf 72 650 Td (Offer ceiling: [REDACTED]) Tj ET`);
  return appendIncremental(v1, [{ num: 4, body: redacted }]);
};

// 5. Metadata carrying a Windows path, which leaks a username and matter name.
fixtures['metadata.pdf'] = () =>
  simpleDoc('BT /F1 12 Tf 72 700 Td (Filing copy.) Tj ET', {
    extraObjects: [{
      num: 6,
      body: '<< /Title (Motion to Compel) /Author (R. Okonkwo) ' +
            '/Creator (Microsoft Word) ' +
            '/Producer (Acrobat Distiller 23.0) ' +
            '/Subject (C:\\\\Users\\\\rokonkwo\\\\Matters\\\\41822-Hendricks\\\\draft-v7.docx) >>',
    }],
    trailerExtra: { Info: '6 0 R' },
  });

// 6. Embedded file attachment.
fixtures['attachment.pdf'] = () => {
  const payload = 'name,salary,notes\nA. Vasquez,184000,flight risk\nD. Oyelaran,171500,promote Q3\n';
  return simpleDoc('BT /F1 12 Tf 72 700 Td (See attached summary.) Tj ET', {
    catalogExtra: '/Names << /EmbeddedFiles << /Names [(comp.csv) 7 0 R] >> >>',
    extraObjects: [
      { num: 7, body: '<< /Type /Filespec /F (comp.csv) /UF (comp.csv) /EF << /F 8 0 R >> >>' },
      { num: 8, body: stream('/Type /EmbeddedFile', payload) },
    ],
  });
};

// 7. Comment annotation plus an unapplied /Redact annotation.
fixtures['annotations.pdf'] = () =>
  simpleDoc('BT /F1 12 Tf 72 700 Td (Draft settlement terms.) Tj ET', {
    pageExtra: '/Annots [6 0 R 7 0 R]',
    extraObjects: [
      {
        num: 6,
        body: '<< /Type /Annot /Subtype /Text /Rect [200 690 220 710] /T (M. Bramley) ' +
              '/Contents (Do not let opposing counsel see the reserve figure before mediation.) >>',
      },
      {
        num: 7,
        body: '<< /Type /Annot /Subtype /Redact /Rect [72 640 300 660] /OverlayText (REDACTED) >>',
      },
    ],
  });

// 8. CropBox smaller than MediaBox, hiding text in the trimmed margin.
fixtures['cropbox.pdf'] = () =>
  simpleDoc(`BT /F1 12 Tf 100 700 Td (Visible body text within the crop.) Tj ET
BT /F1 9 Tf 100 60 Td (PRIVILEGED DRAFT - reviewer initials TKM - do not circulate) Tj ET`, {
    pageExtra: '/CropBox [72 200 540 760]',
  });

// 9. An embedded page thumbnail.
fixtures['thumbnail.pdf'] = () => {
  const px = Buffer.alloc(8 * 8 * 3, 0x40);
  return simpleDoc('BT /F1 12 Tf 72 700 Td (Page with a stored thumbnail.) Tj ET', {
    pageExtra: '/Thumb 6 0 R',
    extraObjects: [{
      num: 6,
      body: stream('/Type /XObject /Subtype /Image /Width 8 /Height 8 ' +
                   '/ColorSpace /DeviceRGB /BitsPerComponent 8', px),
    }],
  });
};

// 10. Text parked outside the page box.
fixtures['offpage.pdf'] = () =>
  simpleDoc(`BT /F1 12 Tf 72 700 Td (Everything below the fold is intentional.) Tj ET
BT /F1 10 Tf 900 400 Td (staging note: replace exhibit C before filing) Tj ET`);

// 11. An optional-content layer that is off by default.
fixtures['layers.pdf'] = () =>
  simpleDoc(`BT /F1 12 Tf 72 700 Td (Published version.) Tj ET
/OC /MC0 BDC
BT /F1 12 Tf 72 660 Td (Internal annotations layer) Tj ET
EMC`, {
    catalogExtra: '/OCProperties << /OCGs [6 0 R] /D << /OFF [6 0 R] >> >>',
    pageExtra: '/Resources << /Font << /F1 5 0 R >> /Properties << /MC0 6 0 R >> >>',
    extraObjects: [{ num: 6, body: '<< /Type /OCG /Name (Internal review notes) >>' }],
  });

// 12. AcroForm with a filled, hidden field.
fixtures['formfields.pdf'] = () =>
  simpleDoc('BT /F1 12 Tf 72 700 Td (Application form.) Tj ET', {
    catalogExtra: '/AcroForm << /Fields [6 0 R 7 0 R] >>',
    pageExtra: '/Annots [6 0 R 7 0 R]',
    extraObjects: [
      {
        num: 6,
        body: '<< /Type /Annot /Subtype /Widget /FT /Tx /T (applicantName) ' +
              '/V (Priya Raghunathan) /Rect [72 600 300 620] >>',
      },
      {
        num: 7,
        body: '<< /Type /Annot /Subtype /Widget /FT /Tx /T (internalScore) ' +
              '/V (declined - credit flag 3) /F 2 /Rect [72 560 300 580] >>',
      },
    ],
  });

// 13. Compressed content stream, to exercise FlateDecode on the real path.
fixtures['compressed.pdf'] = () =>
  simpleDoc(`BT /F1 12 Tf 72 700 Td (Compressed content stream.) Tj ET
BT /F1 12 Tf 72 670 Td (Hidden beneath a box: ) Tj ET
BT /F1 12 Tf 220 670 Td (patient identifier 88213-K) Tj ET
0 0 0 rg
218 664 170 18 re f`, { compress: true });

// 14. Modern syntax: cross-reference stream plus an object stream.
fixtures['xrefstream.pdf'] = () => {
  const content = `BT /F1 12 Tf 72 700 Td (Cross-reference stream document.) Tj ET
BT /F1 12 Tf 72 670 Td (Covered value: ) Tj ET
BT /F1 12 Tf 170 670 Td (case number 2026-CR-00417) Tj ET
0 0 0 rg
168 664 190 18 re f`;

  const parts = [enc('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n')];
  let offset = parts[0].length;
  const offsets = new Map();
  const push = (num, body) => {
    offsets.set(num, offset);
    const head = enc(`${num} 0 obj\n`);
    const b = Buffer.isBuffer(body) ? body : enc(body);
    const tail = enc('\nendobj\n');
    parts.push(head, b, tail);
    offset += head.length + b.length + tail.length;
  };

  // Objects 1,2,3,5 go inside an object stream; 4 (content) and 6 (objstm) are top level.
  const inner = [
    [1, '<< /Type /Catalog /Pages 2 0 R >>'],
    [2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>'],
    [3, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] ' +
        '/Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>'],
    [5, FONT],
  ];
  let header = '';
  let bodyStr = '';
  for (const [num, src] of inner) {
    header += `${num} ${bodyStr.length} `;
    bodyStr += src + '\n';
  }
  const objStmData = Buffer.from(header + bodyStr, 'latin1');
  const first = header.length;

  push(4, stream('', content));
  push(6, stream(`/Type /ObjStm /N ${inner.length} /First ${first}`, objStmData, true));

  // Object 7 is the cross-reference stream itself.
  const xrefOffset = offset;
  const entries = [];
  const w = [1, 4, 2];
  const row = (type, f2, f3) => {
    const b = Buffer.alloc(7);
    b[0] = type;
    b.writeUInt32BE(f2 >>> 0, 1);
    b.writeUInt16BE(f3 & 0xffff, 5);
    return b;
  };
  entries.push(row(0, 0, 65535));                       // obj 0, free
  entries.push(row(2, 6, 0));                           // obj 1 in objstm 6, index 0
  entries.push(row(2, 6, 1));
  entries.push(row(2, 6, 2));
  entries.push(row(1, offsets.get(4), 0));              // obj 4 at offset
  entries.push(row(2, 6, 3));                           // obj 5 in objstm 6, index 3
  entries.push(row(1, offsets.get(6), 0));              // obj 6
  entries.push(row(1, xrefOffset, 0));                  // obj 7 (this stream)
  const xrefData = Buffer.concat(entries);

  offsets.set(7, xrefOffset);
  const head = enc('7 0 obj\n');
  const xb = stream(
    `/Type /XRef /Size 8 /W [${w.join(' ')}] /Root 1 0 R /Index [0 8]`,
    xrefData, true,
  );
  parts.push(head, xb, enc('\nendobj\n'));
  parts.push(enc(`startxref\n${xrefOffset}\n%%EOF\n`));
  return Buffer.concat(parts);
};

// 15. Deliberately broken: truncated mid-object. Must not crash the analyzer.
fixtures['broken.pdf'] = () => {
  const good = fixtures['clean.pdf']();
  return good.subarray(0, Math.floor(good.length * 0.55));
};

// 16. Not a PDF at all.
fixtures['notapdf.pdf'] = () => Buffer.from('This is a plain text file pretending to be a PDF.\n'.repeat(20));

// 17. White text on a white page: invisible in practice, extractable in fact.
fixtures['whiteout.pdf'] = () =>
  simpleDoc(`BT /F1 12 Tf 72 700 Td (Public paragraph.) Tj ET
1 1 1 rg
BT /F1 12 Tf 72 660 Td (concealed: informant codename BLUEJAY) Tj ET`);

// 18. A scanned page: full-page image with an invisible OCR text layer over it.
// This must NOT be reported as a critical invisible-text leak -- every OCR'd document
// in existence looks like this, and flagging them all would make the tool useless.
fixtures['ocr-scan.pdf'] = () => {
  const px = Buffer.alloc(16 * 16 * 3, 0xd8);
  const content = `q 612 0 0 792 0 0 cm /Im0 Do Q
BT /F1 11 Tf 3 Tr 72 700 Td (SUPERIOR COURT OF THE STATE OF CALIFORNIA) Tj ET
BT /F1 11 Tf 3 Tr 72 680 Td (Case No. BC-2026-114872) Tj ET
BT /F1 11 Tf 3 Tr 72 660 Td (DECLARATION OF CUSTODIAN OF RECORDS) Tj ET
BT /F1 11 Tf 3 Tr 72 640 Td (I am the custodian of records for the entity named above.) Tj ET
BT /F1 11 Tf 3 Tr 72 620 Td (The attached records were prepared in the ordinary course.) Tj ET
BT /F1 11 Tf 3 Tr 72 600 Td (Executed on March 4, 2026 at Los Angeles, California.) Tj ET`;
  return simpleDoc(content, {
    pageExtra: '/Resources << /Font << /F1 5 0 R >> /XObject << /Im0 6 0 R >> >>',
    extraObjects: [{
      num: 6,
      body: stream('/Type /XObject /Subtype /Image /Width 16 /Height 16 ' +
                   '/ColorSpace /DeviceRGB /BitsPerComponent 8', px),
    }],
  });
};

// 19. A redaction box painted in a Separation colour space.
// Separation components are INK amounts, so tint 1.0 is solid black, the inverse of
// DeviceGray. Reading it the wrong way round makes a genuine redaction invisible to
// the covered-text check, which is exactly the failure this tool must never have.
fixtures['separation-redaction.pdf'] = () => {
  const content = `BT /F1 12 Tf 72 700 Td (Informant identity: ) Tj ET
BT /F1 12 Tf 195 700 Td (Sgt. Adaeze Nwachukwu, badge 4471) Tj ET
BT /F1 12 Tf 72 670 Td (This sentence is meant to be public.) Tj ET
/CS0 cs
1 scn
193 694 235 18 re f`;
  return simpleDoc(content, {
    pageExtra: '/Resources << /Font << /F1 5 0 R >> ' +
               '/ColorSpace << /CS0 6 0 R >> >>',
    extraObjects: [{
      num: 6,
      body: '[ /Separation /Black /DeviceCMYK 7 0 R ]',
    }, {
      num: 7,
      body: '<< /FunctionType 2 /Domain [0 1] /C0 [0 0 0 0] /C1 [0 0 0 1] /N 1 >>',
    }],
  });
};

function main() {
  const outDir = process.argv[2] || path.join(__dirname, '..', 'test', 'fixtures');
  fs.mkdirSync(outDir, { recursive: true });
  let n = 0;
  for (const [name, make] of Object.entries(fixtures)) {
    const buf = make();
    fs.writeFileSync(path.join(outDir, name), buf);
    n++;
    process.stdout.write(`  ${name.padEnd(20)} ${String(buf.length).padStart(7)} bytes\n`);
  }
  process.stdout.write(`\n${n} fixtures written to ${outDir}\n`);
}

if (require.main === module) main();

module.exports = { fixtures, buildPDF, appendIncremental, stream, simpleDoc };
