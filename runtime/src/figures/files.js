import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const FIGURE_DIRECTORY = "zotagent-figures";
const DATA_URL = /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/=\r\n]+)$/;
const MAX_NAME = 60;

// Names come from the request, so strip anything a file system or shell could
// read as structure; the result is never "." or "..".
export function safeName(value, fallback) {
  const name = String(value || "").replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ").replace(/\.{2,}/g, " ")
    .trim().replace(/\s+/g, "_").replace(/_{2,}/g, "_").replace(/^[._]+|[._]+$/g, "").slice(0, MAX_NAME);
  return name || fallback;
}

// Figures reference request.images by index, so image bytes are sent once.
export function parseFigures(value, images) {
  if (!Array.isArray(value)) return [];
  return value.map((figure, index) => {
    const image = images[Number(figure?.imageIndex)];
    if (!Number.isInteger(Number(figure?.imageIndex)) || !DATA_URL.test(String(image || ""))) throw new Error(`图表 ${index + 1} 的图像无效`);
    return { tag: String(figure.tag || ""), pageLabel: String(figure.pageLabel || ""), image };
  });
}

// Writes figures under <cwd>/zotagent-figures/<folder>/ and returns paths
// relative to the Agent's working directory, so they hold on either system.
export function saveFigureFiles(cwd, folder, figures) {
  const directoryName = safeName(folder, "paper");
  const directory = join(cwd, FIGURE_DIRECTORY, directoryName);
  mkdirSync(directory, { recursive: true });
  const used = new Set();
  return figures.map((figure, index) => {
    const [, type, data] = figure.image.match(DATA_URL);
    const base = safeName(`${figure.tag || `figure_${index + 1}`}${figure.pageLabel ? `_p${figure.pageLabel}` : ""}`, `figure_${index + 1}`);
    let name = base;
    for (let n = 2; used.has(name); n++) name = `${base}_${n}`;
    used.add(name);
    const file = `${name}.${type === "jpeg" ? "jpg" : "png"}`;
    writeFileSync(join(directory, file), Buffer.from(data, "base64"));
    return `${FIGURE_DIRECTORY}/${directoryName}/${file}`;
  });
}

export function figureFilesNote(paths, error) {
  if (error) return `\n\n## 图表文件\n所选图表未能保存到工作目录（${error}），请直接使用随附的图像。`;
  return `\n\n## 图表文件\n所选图表已按上面的顺序保存到工作目录，可直接用于制作 PPT 等文件：\n${paths.map(path => `- ${path}`).join("\n")}`;
}
