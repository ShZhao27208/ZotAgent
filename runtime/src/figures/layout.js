// Ported from zotero-figure (src/domain/layout.ts, src/domain/pdfCoordinates.ts),
// Copyright the zotero-figure authors, AGPL-3.0-or-later.
// Rects are [minX, minY, maxX, maxY]. Detector rects use normalized top-left
// image coordinates; PDF chars and candidates use bottom-left PDF user space.

const LATIN_PAGE_HINT =
  /(?:^|[^a-z0-9_])(?:fig(?:ure)?s?|tables?|charts?|schemes?|equations?|eqs?|formulae?|figura|figure|tabella|tabelle|grafico|grafici|schema|schemi|equazione|equazioni)(?:$|[^a-z0-9_])/i;
const RUSSIAN_PAGE_HINT =
  /(?:^|[^а-яё0-9_])(?:рис(?:\.|унок|унка|унки)?|табл(?:\.|ица|ицы)?|график(?:а|и)?|схем(?:а|ы)|формул(?:а|ы)|уравнен(?:ие|ия))(?:$|[^а-яё0-9_])/i;
const CHINESE_NUMBER = "[0-9一二三四五六七八九十百零〇]+";
const CHINESE_PAGE_HINT = new RegExp(
  `(?:图|表|式)\\s*${CHINESE_NUMBER}|(?:上|下|本|该|如(?:下)?)\\s*(?:图|表|式)|图\\s*(?:中|示)|表\\s*中|公式|方程`, "i");
const MATHEMATICAL_PAGE_HINT = /[=∑∫√±≤≥≈≠]/;
const CAPTION_PADDING = 5;
const MAX_CAPTION_DISTANCE_RATIO = 0.3;
const MAX_FOOTNOTE_DISTANCE_RATIO = 0.2;
const MAX_FORMULA_CAPTION_DISTANCE_RATIO = 0.25;

export function charsToText(chars) {
  const text = [];
  for (const char of chars) {
    text.push(char.c);
    if ((char.spaceAfter || char.lineBreakAfter) && char !== chars.at(-1) && !text.at(-1).endsWith("-")) text.push(" ");
  }
  return text.join("");
}

export function pageMayContainFigures(chars) {
  const pageText = charsToText(chars).toLocaleLowerCase();
  // Image-only pages and failed text extraction must still reach the model.
  if (!pageText.trim()) return true;
  return [LATIN_PAGE_HINT, RUSSIAN_PAGE_HINT, CHINESE_PAGE_HINT, MATHEMATICAL_PAGE_HINT].some(hint => hint.test(pageText));
}

export function transformRect(rect, matrix) {
  const points = [[rect[0], rect[1]], [rect[2], rect[1]], [rect[0], rect[3]], [rect[2], rect[3]]]
    .map(([x, y]) => [x * matrix[0] + y * matrix[2] + matrix[4], x * matrix[1] + y * matrix[3] + matrix[5]]);
  const xs = points.map(([x]) => x), ys = points.map(([, y]) => y);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

const clampUnit = value => Math.max(0, Math.min(1, value));

// Detector output is relative to the rendered page bounds; convert it through
// the page transform so crop boxes, rotation and non-zero origins stay exact.
export function mapLayoutElementsToPdf(elements, { pageBounds, pageToPdf, viewBox }) {
  const pageWidth = pageBounds[2] - pageBounds[0], pageHeight = pageBounds[3] - pageBounds[1];
  const pdfWidth = viewBox[2] - viewBox[0], pdfHeight = viewBox[3] - viewBox[1];
  if (![pageWidth, pageHeight, pdfWidth, pdfHeight].every(value => Number.isFinite(value) && value > 0)) throw new Error("Invalid PDF page dimensions");
  return elements.map(element => {
    const pageRect = [
      pageBounds[0] + element.xyxy[0] * pageWidth, pageBounds[1] + element.xyxy[1] * pageHeight,
      pageBounds[0] + element.xyxy[2] * pageWidth, pageBounds[1] + element.xyxy[3] * pageHeight,
    ];
    const pdfRect = transformRect(pageRect, pageToPdf);
    return { ...element, xyxy: [
      clampUnit((pdfRect[0] - viewBox[0]) / pdfWidth), clampUnit(1 - (pdfRect[3] - viewBox[1]) / pdfHeight),
      clampUnit((pdfRect[2] - viewBox[0]) / pdfWidth), clampUnit(1 - (pdfRect[1] - viewBox[1]) / pdfHeight),
    ] };
  });
}

export function buildAnnotationCandidates(page) {
  return [...matchSubjectType(page, "figure"), ...matchSubjectType(page, "table"), ...matchFormulae(page)];
}

function offsetRect(crop, viewBox) {
  const [xMin, yMin] = viewBox;
  return [crop[0] + xMin, crop[1] + yMin, crop[2] + xMin, crop[3] + yMin].map(roundCoordinate);
}

// Figures and tables are kept only when a caption can be paired with them.
function matchSubjectType(page, subjectType) {
  const captions = collectTextRegions(page, `${subjectType}_caption`);
  const footnotes = subjectType === "table" ? collectTextRegions(page, "table_footnote") : [];
  const usedCaptions = new Set(), usedFootnotes = new Set(), candidates = [];
  for (const element of page.elements) {
    if (element.type !== subjectType) continue;
    const subject = toPdfRect(element.xyxy, page.width, page.height);
    const captionIndex = findClosestCaption(subject, captions, usedCaptions, subjectType, page.height);
    if (captionIndex === undefined) continue;
    const caption = captions[captionIndex];
    let crop = subject, comment = caption.text;
    const footnoteIndex = subjectType === "table" ? findClosestRegionBelow(subject, footnotes, usedFootnotes, page.height) : undefined;
    if (footnoteIndex !== undefined) {
      usedFootnotes.add(footnoteIndex);
      crop = unionRects(crop, footnotes[footnoteIndex]);
      comment = [comment, footnotes[footnoteIndex].text].filter(Boolean).join("\n\n");
    }
    const rect = offsetRect(crop, page.viewBox);
    if (!comment && rect[2] - rect[0] < 30) continue;
    usedCaptions.add(captionIndex);
    candidates.push({ comment, pageIndex: page.pageIndex, rect, tag: `${capitalize(subjectType)} ${caption.number}`.trim() });
  }
  return candidates;
}

// Display formulae are kept with or without an equation number.
function matchFormulae(page) {
  const captions = collectTextRegions(page, "formula_caption");
  const usedCaptions = new Set(), candidates = [];
  for (const element of page.elements) {
    if (element.type !== "isolate_formula") continue;
    const subject = toPdfRect(element.xyxy, page.width, page.height);
    const captionIndex = findClosestFormulaCaption(subject, captions, usedCaptions, page.width);
    const caption = captionIndex === undefined ? undefined : captions[captionIndex];
    if (caption) usedCaptions.add(captionIndex);
    candidates.push({
      comment: caption?.text ?? "", pageIndex: page.pageIndex,
      rect: offsetRect(caption ? unionRects(subject, caption) : subject, page.viewBox),
      tag: `Formula ${caption?.number ?? ""}`.trim(),
    });
  }
  return candidates;
}

function collectTextRegions(page, regionType) {
  return page.elements.filter(element => element.type === regionType).map(element => {
    const [left, bottom, right, top] = toPdfRect(element.xyxy, page.width, page.height);
    const text = charsToText(page.chars.filter(char => isCharacterCenteredInRect(char, [left, bottom, right, top])));
    return { bottom, left, number: text.match(/\d+/)?.[0] ?? "", right, text, top };
  });
}

function findClosestRegionBelow(subject, regions, usedRegions, pageHeight) {
  let closestIndex, closestDistance = Number.POSITIVE_INFINITY;
  regions.forEach((region, index) => {
    if (usedRegions.has(index)) return;
    const horizontalOverlap = Math.min(subject[2], region.right) - Math.max(subject[0], region.left);
    if (horizontalOverlap <= 0 || subject[1] + CAPTION_PADDING < region.top) return;
    const distance = subject[1] - region.top;
    if (distance > pageHeight * MAX_FOOTNOTE_DISTANCE_RATIO || distance >= closestDistance) return;
    closestDistance = distance;
    closestIndex = index;
  });
  return closestIndex;
}

function findClosestFormulaCaption(subject, captions, usedCaptions, pageWidth) {
  let closestIndex, closestDistance = Number.POSITIVE_INFINITY;
  captions.forEach((caption, index) => {
    if (usedCaptions.has(index)) return;
    const verticalGap = Math.max(0, caption.bottom - subject[3], subject[1] - caption.top);
    if (verticalGap > Math.max(subject[3] - subject[1], caption.top - caption.bottom) + CAPTION_PADDING) return;
    const horizontalGap = Math.max(0, caption.left - subject[2], subject[0] - caption.right);
    if (horizontalGap > pageWidth * MAX_FORMULA_CAPTION_DISTANCE_RATIO || horizontalGap >= closestDistance) return;
    closestDistance = horizontalGap;
    closestIndex = index;
  });
  return closestIndex;
}

function findClosestCaption(subject, captions, usedCaptions, subjectType, pageHeight) {
  let closestIndex, closestDistance = Number.POSITIVE_INFINITY;
  captions.forEach((caption, index) => {
    if (usedCaptions.has(index)) return;
    if (Math.min(subject[2], caption.right) - Math.max(subject[0], caption.left) <= 0) return;
    const distance = getCaptionDistance(subject, caption, subjectType);
    if (distance === undefined || Math.abs(distance) > pageHeight * MAX_CAPTION_DISTANCE_RATIO) return;
    if (distance < closestDistance) { closestDistance = distance; closestIndex = index; }
  });
  return closestIndex;
}

// Figure captions sit below the figure; table captions sit above the table.
function getCaptionDistance(subject, caption, subjectType) {
  const [, subjectBottom, , subjectTop] = subject;
  if (subjectType === "figure") return subjectBottom + CAPTION_PADDING < caption.top ? undefined : subjectBottom - caption.top;
  return subjectTop - CAPTION_PADDING > caption.bottom ? undefined : caption.bottom - subjectTop;
}

function unionRects(first, second) {
  const rect = Array.isArray(second) ? second : [second.left, second.bottom, second.right, second.top];
  return [Math.min(first[0], rect[0]), Math.min(first[1], rect[1]), Math.max(first[2], rect[2]), Math.max(first[3], rect[3])];
}

function isCharacterCenteredInRect(char, [left, bottom, right, top]) {
  const centerX = (char.rect[0] + char.rect[2]) / 2, centerY = (char.rect[1] + char.rect[3]) / 2;
  return centerX >= left - CAPTION_PADDING && centerX <= right + CAPTION_PADDING
    && centerY >= bottom - CAPTION_PADDING && centerY <= top + CAPTION_PADDING;
}

function toPdfRect(xyxy, width, height) {
  return [xyxy[0] * width, (1 - xyxy[3]) * height, xyxy[2] * width, (1 - xyxy[1]) * height];
}

function roundCoordinate(value) { return Math.round(value * 100) / 100; }
function capitalize(value) { return value ? value[0].toUpperCase() + value.slice(1) : value; }
