// DocLayout-YOLO post-processing ported from zotero-figure
// (addon/chrome/content/yolo-worker.js), AGPL-3.0-or-later.

export const MODEL_SIZE = 640;
export const MODEL_FILE = "doclayout-yolo-docstructbench-q8-6c25a56c.onnx";
export const MODEL_SHA256 = "6c25a56caf796a074e26def15eea9018686836155fd9e15e5e0950e9c08a4cac";
export const MODEL_BYTES = 19505323;
// id2label from the model's config.json.
const LABELS = ["title", "plain_text", "abandon", "figure", "figure_caption", "table",
  "table_caption", "table_footnote", "isolate_formula", "formula_caption"];
const RELEVANT_TYPES = new Set(["figure", "figure_caption", "table", "table_caption",
  "table_footnote", "isolate_formula", "formula_caption"]);
const CLASS_THRESHOLDS = { 0: 0.25, 1: 0.1, 2: 0.5, 5: 0.25 };
const DEFAULT_THRESHOLD = 0.1;
const NMS_IOU = 0.45;

// RGB pixels of a page already rendered at MODEL_SIZE x MODEL_SIZE become a
// CHW float tensor scaled to [0, 1], matching the model's preprocessor config.
export function pixelsToTensor(pixels, width, height, stride, components) {
  const plane = MODEL_SIZE * MODEL_SIZE;
  const data = new Float32Array(3 * plane);
  for (let y = 0; y < Math.min(height, MODEL_SIZE); y++) {
    for (let x = 0; x < Math.min(width, MODEL_SIZE); x++) {
      const source = y * stride + x * components, target = y * MODEL_SIZE + x;
      data[target] = pixels[source] / 255;
      data[plane + target] = pixels[source + 1] / 255;
      data[2 * plane + target] = pixels[source + 2] / 255;
    }
  }
  return data;
}

// output0 has shape [1, 4 + classes, anchors]: cx, cy, w, h, then class scores.
export function decodeDetections(data, dims) {
  const anchors = dims[2], classes = dims[1] - 4, detections = [];
  for (let anchor = 0; anchor < anchors; anchor++) {
    let classID = -1, score = Number.NEGATIVE_INFINITY;
    for (let index = 0; index < classes; index++) {
      const value = data[anchor + (4 + index) * anchors];
      if (value > score) { classID = index; score = value; }
    }
    const type = LABELS[classID] ?? `unknown_${classID}`;
    if (score <= (CLASS_THRESHOLDS[classID] ?? DEFAULT_THRESHOLD) || !RELEVANT_TYPES.has(type)) continue;
    const [cx, cy, w, h] = [0, 1, 2, 3].map(offset => data[anchor + offset * anchors]);
    const box = [cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2];
    detections.push({ box, classID, score, type,
      xyxy: box.map(value => Math.round(Math.max(0, Math.min(1, value / MODEL_SIZE)) * 10_000) / 10_000) });
  }
  return detections;
}

export function nonMaxSuppression(detections) {
  const sorted = [...detections].sort((a, b) => b.score - a.score);
  const suppressed = new Uint8Array(sorted.length), selected = [];
  for (let current = 0; current < sorted.length; current++) {
    if (suppressed[current]) continue;
    selected.push(sorted[current]);
    for (let other = current + 1; other < sorted.length; other++) {
      if (!suppressed[other] && sorted[current].classID === sorted[other].classID
        && iou(sorted[current].box, sorted[other].box) > NMS_IOU) suppressed[other] = 1;
    }
  }
  return selected.map(({ box, classID, ...detection }) => detection);
}

function iou(first, second) {
  const width = Math.max(0, Math.min(first[2], second[2]) - Math.max(first[0], second[0]));
  const height = Math.max(0, Math.min(first[3], second[3]) - Math.max(first[1], second[1]));
  const intersection = width * height;
  const area = rect => (rect[2] - rect[0]) * (rect[3] - rect[1]);
  return intersection / (area(first) + area(second) - intersection + 1e-6);
}
