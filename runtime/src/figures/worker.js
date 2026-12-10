// Figure extraction worker: MuPDF renders and reads text, DocLayout-YOLO finds
// regions, and matched regions are re-rendered from the vector PDF.
// Rendering parameters follow zotero-figure (mupdf-worker.js), AGPL-3.0-or-later.
import { parentPort, workerData } from "node:worker_threads";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import * as mupdf from "mupdf";
import * as ort from "onnxruntime-web";
import { MODEL_BYTES, MODEL_FILE, MODEL_SHA256, MODEL_SIZE, decodeDetections, nonMaxSuppression, pixelsToTensor } from "./detect.js";
import { buildAnnotationCandidates, mapLayoutElementsToPdf, pageMayContainFigures, transformRect } from "./layout.js";

// Images go to vision models inside a 4 MiB request, so stay below the
// 2400 px zotero-figure keeps for local display.
const REGION_TARGET_DIMENSION = 1600;
const REGION_MAX_SCALE = 4;
const REGION_MAX_PIXELS = 3_000_000;
const JPEG_QUALITY = 90;
const KINDS = { Figure: "figure", Table: "table", Formula: "formula" };

async function createSession() {
  const model = readFileSync(new URL(`../../models/${MODEL_FILE}`, import.meta.url));
  const hash = createHash("sha256").update(model).digest("hex");
  if (model.byteLength !== MODEL_BYTES || hash !== MODEL_SHA256) throw new Error("版面检测模型文件损坏，请重新安装 ZotAgent");
  ort.env.wasm.numThreads = 1;
  return ort.InferenceSession.create(model, { executionProviders: ["wasm"] });
}

function pageGeometry(page) {
  const pageBounds = page.getBounds();
  const pdfToPage = page.getTransform();
  const pageToPdf = mupdf.Matrix.invert(pdfToPage);
  return { pageBounds, pdfToPage, pageToPdf, viewBox: transformRect(pageBounds, pageToPdf) };
}

function pageChars(page, pageToPdf) {
  const text = page.toStructuredText("preserve-whitespace");
  const chars = [];
  let lineStart = 0;
  try {
    text.walk({
      beginLine() { lineStart = chars.length; },
      onChar(c, _origin, _font, _size, quad) {
        if (!c) return;
        const xs = [quad[0], quad[2], quad[4], quad[6]], ys = [quad[1], quad[3], quad[5], quad[7]];
        chars.push({ c, rect: transformRect([Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)], pageToPdf) });
      },
      endLine() { if (chars.length > lineStart) chars.at(-1).lineBreakAfter = true; },
    });
  } finally { text.destroy(); }
  return chars;
}

// The model's preprocessor stretches each page to 640 x 640 without keeping the
// aspect ratio, so render with independent horizontal and vertical scales.
async function detect(session, page, bounds) {
  const width = bounds[2] - bounds[0], height = bounds[3] - bounds[1];
  const pixmap = page.toPixmap(mupdf.Matrix.scale(MODEL_SIZE / width, MODEL_SIZE / height), mupdf.ColorSpace.DeviceRGB, false, false);
  let input;
  try {
    input = pixelsToTensor(pixmap.getPixels(), pixmap.getWidth(), pixmap.getHeight(), pixmap.getStride(), pixmap.getNumberOfComponents());
  } finally { pixmap.destroy(); }
  const tensor = new ort.Tensor("float32", input, [1, 3, MODEL_SIZE, MODEL_SIZE]);
  const { output0 } = await session.run({ [session.inputNames[0]]: tensor });
  try { return nonMaxSuppression(decodeDetections(output0.data, output0.dims)); }
  finally { output0.dispose?.(); }
}

function regionScale(width, height) {
  return Math.min(REGION_MAX_SCALE, REGION_TARGET_DIMENSION / Math.max(width, height), Math.sqrt(REGION_MAX_PIXELS / (width * height)));
}

// Render only the region, at high resolution, from the page display list.
function renderRegion(displayList, geometry, rect, photographic) {
  const projected = transformRect(rect, geometry.pdfToPage), bounds = geometry.pageBounds;
  const area = [Math.max(projected[0], bounds[0]), Math.max(projected[1], bounds[1]), Math.min(projected[2], bounds[2]), Math.min(projected[3], bounds[3])];
  const width = area[2] - area[0], height = area[3] - area[1];
  if (!(width > 0 && height > 0)) return null;
  const scale = regionScale(width, height);
  const bbox = [Math.floor(area[0] * scale), Math.floor(area[1] * scale), Math.ceil(area[2] * scale), Math.ceil(area[3] * scale)];
  const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, bbox, false);
  let device;
  try {
    pixmap.clear(255);
    device = new mupdf.DrawDevice(mupdf.Matrix.identity, pixmap);
    displayList.run(device, mupdf.Matrix.scale(scale, scale));
    device.close();
    // Photographic figures are several times smaller as JPEG, which keeps a
    // multi-figure question inside the 4 MiB request limit. Copy out of WASM
    // memory into an unpooled buffer that can be transferred.
    const png = new Uint8Array(pixmap.asPNG());
    const jpeg = photographic ? new Uint8Array(pixmap.asJPEG(JPEG_QUALITY)) : null;
    const image = jpeg && jpeg.byteLength < png.byteLength ? { data: jpeg, mime: "image/jpeg" } : { data: png, mime: "image/png" };
    return { ...image, width: pixmap.getWidth(), height: pixmap.getHeight() };
  } finally { device?.destroy(); pixmap.destroy(); }
}

function pageLabel(page, pageIndex) {
  try { return page.getLabel?.() || String(pageIndex + 1); } catch { return String(pageIndex + 1); }
}

async function analyzePage(session, page, pageIndex) {
  const geometry = pageGeometry(page);
  const chars = pageChars(page, geometry.pageToPdf);
  if (!pageMayContainFigures(chars)) return [];
  const elements = mapLayoutElementsToPdf(await detect(session, page, geometry.pageBounds), geometry);
  const { viewBox } = geometry;
  const candidates = buildAnnotationCandidates({ chars, elements, pageIndex, viewBox, width: viewBox[2] - viewBox[0], height: viewBox[3] - viewBox[1] });
  if (!candidates.length) return [];
  const displayList = page.toDisplayList(false);
  try {
    const label = pageLabel(page, pageIndex);
    return candidates.map(candidate => {
      const kind = KINDS[candidate.tag.split(" ")[0]];
      const image = renderRegion(displayList, geometry, candidate.rect, kind === "figure");
      return image && { ...candidate, ...image, pageLabel: label, kind };
    }).filter(Boolean);
  } finally { displayList.destroy(); }
}

async function run({ pdfPath }) {
  const session = await createSession();
  const document = mupdf.Document.openDocument(readFileSync(pdfPath), "application/pdf");
  try {
    if (document.needsPassword()) throw new Error("不支持加密的 PDF");
    const pageCount = document.countPages();
    for (let pageIndex = 0; pageIndex < pageCount; pageIndex++) {
      const page = document.loadPage(pageIndex);
      try {
        for (const figure of await analyzePage(session, page, pageIndex)) parentPort.postMessage({ type: "figure", figure }, [figure.data.buffer]);
      } finally { page.destroy(); }
      parentPort.postMessage({ type: "progress", page: pageIndex + 1, pageCount });
    }
  } finally {
    document.destroy();
    await session.release();
  }
}

run(workerData).then(
  () => parentPort.postMessage({ type: "done" }),
  error => parentPort.postMessage({ type: "error", message: error?.message || String(error) }),
);
