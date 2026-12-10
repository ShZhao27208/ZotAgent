import { Worker } from "node:worker_threads";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MODEL_SHA256 } from "./detect.js";

// Bump when extraction output changes so cached results are rebuilt.
const EXTRACTOR_VERSION = 2;

function cancelled(signal) {
  return signal.reason instanceof Error ? signal.reason : new Error("图表提取已取消");
}

// Runs one worker per PDF and caches results by PDF content, so reopening the
// same attachment (or a copy of it) returns immediately.
export function createFigureExtractor(dataDir) {
  const root = join(dataDir, "figures");
  const active = new Map();

  function cacheKey(pdfPath) {
    return createHash("sha256").update(readFileSync(pdfPath)).update(`\0${EXTRACTOR_VERSION}\0${MODEL_SHA256}`).digest("hex");
  }

  function readCache(key) {
    const directory = join(root, key), indexPath = join(directory, "index.json");
    if (!existsSync(indexPath)) return null;
    try {
      return JSON.parse(readFileSync(indexPath, "utf8")).map(({ file, ...figure }) => ({ ...figure, data: readFileSync(join(directory, file)) }));
    } catch (error) {
      process.stderr.write(`[ZotAgent Runtime] figure cache ${key} is unreadable and will be rebuilt: ${error.message}\n`);
      return null;
    }
  }

  // Write into a temporary directory and rename it, so a crash never leaves a
  // partial cache that would be served later.
  function writeCache(key, figures) {
    mkdirSync(root, { recursive: true });
    const target = join(root, key), staging = join(root, `${key}.${randomUUID()}.tmp`);
    mkdirSync(staging);
    try {
      const index = figures.map(({ data, ...figure }) => {
        const file = `${figure.id}.${figure.mime === "image/jpeg" ? "jpg" : "png"}`;
        writeFileSync(join(staging, file), data);
        return { ...figure, file };
      });
      writeFileSync(join(staging, "index.json"), JSON.stringify(index));
      rmSync(target, { recursive: true, force: true });
      renameSync(staging, target);
    } catch (error) {
      rmSync(staging, { recursive: true, force: true });
      throw error;
    }
  }

  function runWorker(pdfPath, { onFigure, onProgress, signal }) {
    const worker = new Worker(new URL("./worker.js", import.meta.url), { workerData: { pdfPath } });
    const figures = [];
    return new Promise((resolve, reject) => {
      const abort = () => { void worker.terminate(); reject(cancelled(signal)); };
      signal.addEventListener("abort", abort, { once: true });
      const finish = (error, value) => {
        signal.removeEventListener("abort", abort);
        void worker.terminate();
        if (error) reject(error); else resolve(value);
      };
      worker.on("message", message => {
        if (message.type === "figure") {
          const figure = { ...message.figure, id: `p${message.figure.pageIndex + 1}-${figures.length + 1}`, data: Buffer.from(message.figure.data) };
          figures.push(figure);
          onFigure(figure);
        } else if (message.type === "progress") onProgress({ page: message.page, pageCount: message.pageCount });
        else if (message.type === "done") finish(null, figures);
        else if (message.type === "error") finish(new Error(`图表提取失败：${message.message}`));
      });
      worker.on("error", error => finish(new Error(`图表提取失败：${error.message}`)));
      worker.on("exit", code => finish(new Error(`图表提取进程意外退出（${code}）`)));
      if (signal.aborted) abort();
    });
  }

  async function extract(pdfPath, { onFigure, onProgress, signal }) {
    const key = cacheKey(pdfPath);
    const cached = readCache(key);
    if (cached) {
      cached.forEach(onFigure);
      return { cached: true, count: cached.length };
    }
    if (active.has(key)) throw new Error("该文献正在提取图表，请等待当前提取完成");
    const controller = new AbortController();
    const forward = () => controller.abort(signal.reason);
    signal.addEventListener("abort", forward, { once: true });
    active.set(key, controller);
    try {
      const figures = await runWorker(pdfPath, { onFigure, onProgress, signal: controller.signal });
      writeCache(key, figures);
      return { cached: false, count: figures.length };
    } finally {
      active.delete(key);
      signal.removeEventListener("abort", forward);
    }
  }

  return {
    extract,
    get size() { return active.size; },
    close() { for (const controller of active.values()) controller.abort(new Error("Runtime 正在停止")); },
  };
}
