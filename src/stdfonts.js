/**
 * Glyph widths for the 14 standard PDF fonts.
 *
 * These fonts are allowed to omit a /Widths array because every conforming reader is
 * required to know their metrics. A tool that guesses instead of knowing produces
 * wrong bounding boxes, and wrong bounding boxes mean missed redactions -- so the
 * numbers are here, from the Adobe Core 14 AFM metrics, in 1/1000 em units.
 *
 * Arrays are indexed from character code 32 (space) through 126 (~), which covers
 * essentially all Latin body text. Codes outside that range fall back to the font's
 * average width.
 */

'use strict';

// prettier-ignore
const HELVETICA = [
  278,278,355,556,556,889,667,191,333,333,389,584,278,333,278,278,
  556,556,556,556,556,556,556,556,556,556,278,278,584,584,584,556,
  1015,667,667,722,722,667,611,778,722,278,500,667,556,833,722,778,
  667,778,722,667,611,722,667,944,667,667,611,278,278,278,469,556,
  333,556,556,500,556,556,278,556,556,222,222,500,222,833,556,556,
  556,556,333,500,278,556,500,722,500,500,500,334,260,334,584,
];

// prettier-ignore
const HELVETICA_BOLD = [
  278,333,474,556,556,889,722,238,333,333,389,584,278,333,278,278,
  556,556,556,556,556,556,556,556,556,556,333,333,584,584,584,611,
  975,722,722,722,722,667,611,778,722,278,556,722,611,833,722,778,
  667,778,722,667,611,722,667,944,667,667,611,333,278,333,584,556,
  333,556,611,556,611,556,333,611,611,278,278,556,278,889,611,611,
  611,611,389,556,333,611,556,778,556,556,500,389,280,389,584,
];

// prettier-ignore
const TIMES_ROMAN = [
  250,333,408,500,500,833,778,180,333,333,500,564,250,333,250,278,
  500,500,500,500,500,500,500,500,500,500,278,278,564,564,564,444,
  921,722,667,667,722,611,556,722,722,333,389,722,611,889,722,722,
  556,722,667,556,611,722,722,944,722,722,611,333,278,333,469,500,
  333,444,500,444,500,444,333,500,500,278,278,500,278,778,500,500,
  500,500,333,389,278,500,500,722,500,500,444,480,200,480,541,
];

// prettier-ignore
const TIMES_BOLD = [
  250,333,555,500,500,1000,833,278,333,333,500,570,250,333,250,278,
  500,500,500,500,500,500,500,500,500,500,333,333,570,570,570,500,
  930,722,667,722,722,667,611,778,778,389,500,778,667,944,722,778,
  611,778,722,556,667,722,722,1000,722,722,667,333,278,333,581,500,
  333,500,556,444,556,444,333,500,556,278,333,556,278,833,556,500,
  556,556,444,389,333,556,500,722,500,500,444,394,220,394,520,
];

// prettier-ignore
const TIMES_ITALIC = [
  250,333,420,500,500,833,778,214,333,333,500,675,250,333,250,278,
  500,500,500,500,500,500,500,500,500,500,333,333,675,675,675,500,
  920,611,611,667,722,611,611,722,722,333,444,667,556,833,667,722,
  611,722,611,500,556,722,611,833,611,556,556,389,278,389,422,500,
  333,500,500,444,500,444,278,500,500,278,278,444,278,722,500,500,
  500,500,389,389,278,500,444,667,444,444,389,400,275,400,541,
];

const COURIER = new Array(95).fill(600);

const TABLES = {
  Helvetica: HELVETICA,
  'Helvetica-Bold': HELVETICA_BOLD,
  'Helvetica-Oblique': HELVETICA,
  'Helvetica-BoldOblique': HELVETICA_BOLD,
  Arial: HELVETICA,
  'Arial-Bold': HELVETICA_BOLD,
  'Arial,Bold': HELVETICA_BOLD,
  'Times-Roman': TIMES_ROMAN,
  'Times-Bold': TIMES_BOLD,
  'Times-Italic': TIMES_ITALIC,
  'Times-BoldItalic': TIMES_BOLD,
  TimesNewRoman: TIMES_ROMAN,
  'TimesNewRoman,Bold': TIMES_BOLD,
  Courier: COURIER,
  'Courier-Bold': COURIER,
  'Courier-Oblique': COURIER,
  'Courier-BoldOblique': COURIER,
  CourierNew: COURIER,
  Symbol: null,
  ZapfDingbats: null,
};

/**
 * Resolve a /BaseFont name to a width table. Handles subset prefixes ("ABCDEF+Arial")
 * and the many spellings producers use for the same face.
 * @returns {number[]|null} widths indexed from code 32, in 1/1000 em
 */
function stdWidths(baseFont) {
  if (!baseFont) return null;
  let name = String(baseFont).replace(/^[A-Z]{6}\+/, '');

  if (TABLES[name] !== undefined) return TABLES[name];

  const lower = name.toLowerCase();
  const bold = /bold|black|heavy|semibold|[-,]bd\b/.test(lower);
  const italic = /italic|oblique|[-,]it\b/.test(lower);

  if (/courier|mono/.test(lower)) return COURIER;
  if (/times|serif|georgia|garamond|book|roman|minion|cambria/.test(lower)) {
    if (bold) return TIMES_BOLD;
    if (italic) return TIMES_ITALIC;
    return TIMES_ROMAN;
  }
  if (/helvetica|arial|sans|verdana|tahoma|calibri|segoe|roboto|lato|open ?sans/.test(lower)) {
    return bold ? HELVETICA_BOLD : HELVETICA;
  }
  return null;
}

module.exports = { stdWidths, HELVETICA, HELVETICA_BOLD, TIMES_ROMAN, TIMES_BOLD, TIMES_ITALIC, COURIER };
