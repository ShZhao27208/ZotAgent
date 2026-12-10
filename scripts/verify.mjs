import fs from "node:fs/promises";
import path from "node:path";
import { inflateRawSync } from "node:zlib";
import { spawnSync } from "node:child_process";

const root = path.resolve(import.meta.dirname, "..");
const packageJSON = JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf8"));
const manifest = JSON.parse(await fs.readFile(path.join(root, "plugin/manifest.json"), "utf8"));
const required = [
  "plugin/bootstrap.js",
  "plugin/content/runtime-installer.js",
  "plugin/content/runtime-build.js",
  "plugin/prefs.js",
  "plugin/content/zot-agent.js",
  "plugin/content/preferences.xhtml",
  "runtime/src/index.js",
];

if (manifest.applications?.zotero?.strict_min_version !== "6.999") {
  throw new Error("Manifest compatibility floor must be 6.999 for Zotero Manifest V2");
}
for (const file of required) await fs.access(path.join(root, file));

const scripts = [
  "plugin/bootstrap.js",
  "plugin/content/runtime-installer.js",
  "plugin/content/runtime-build.js",
  "plugin/content/zot-agent.js",
  "plugin/content/preferences.js",
  "plugin/content/archive-format.js",
  "plugin/content/conversation-archive.js",
  "plugin/content/archive-export.js",
  "runtime/src/index.js",
  "runtime/src/normalize.js",
  "runtime/src/agent-launch.js",
  "runtime/src/opencode-models.js",
  "runtime/src/runtime-identity.js",
  "runtime/src/protocol.js",
  "runtime/src/config.js",
  "runtime/src/adapters/opencode.js",
  "runtime/src/adapters/claude.js",
  "runtime/src/adapters/dsh.js",
  "runtime/src/acp-client.js",
  "runtime/src/dsh-web.js",
  "runtime/src/desktop-discovery.js",
  "runtime/src/adapters/codex.js",
  "runtime/src/pty-manager.js",
];
for (const script of scripts) {
  const result = spawnSync(process.execPath, ["--check", path.join(root, script)], {
    encoding: "utf8",
  });
  if (result.status !== 0) throw new Error(`${script}: ${result.stderr}`);
}

const xpi = path.join(root, "dist", `zotagent-${packageJSON.version}.xpi`);
const entries = unzip(await fs.readFile(xpi));
if (JSON.parse(entries.get("manifest.json").toString()).version !== packageJSON.version) throw new Error("XPI version mismatch");
for (const script of scripts.filter(name => name.startsWith("plugin/"))) {
  const source = await fs.readFile(path.join(root, script));
  if (!entries.get(script.slice(7))?.equals(source)) throw new Error(`Stale XPI source: ${script}`);
}
const runtime = unzip(entries.get("runtime.zip"));
const license = await fs.readFile(path.join(root, "LICENSE"));
if (packageJSON.license !== "AGPL-3.0-or-later" || !license.toString().startsWith("                    GNU AFFERO GENERAL PUBLIC LICENSE")
  || !entries.get("LICENSE")?.equals(license) || !runtime.get("LICENSE")?.equals(license))
  throw new Error("Missing or stale AGPL-3.0 license");
const notice = await fs.readFile(path.join(root, "NOTICE"));
if (!entries.get("NOTICE")?.equals(notice) || !runtime.get("NOTICE")?.equals(notice)) throw new Error("Missing or stale NOTICE");
if (!runtime.get("node_modules/mupdf/LICENSE")?.equals(await fs.readFile(path.join(root, "node_modules/mupdf/LICENSE"))))
  throw new Error("Missing MuPDF license");
if (!entries.get("content/vendor/xterm-LICENSE")?.equals(await fs.readFile(path.join(root, "node_modules/@xterm/xterm/LICENSE"))))
  throw new Error("Missing xterm license");
const forbidden = /(?:^|\/)(?:\.env(?:\.[^/]*)?|\.git|\.omc|\.zotero-test|coverage|test|tests)(?:\/|$)|(?:\.log|\.tmp|\.bak|:Zone\.Identifier)$/i;
for (const [label, archive] of [["XPI", entries], ["Runtime", runtime]]) {
  for (const name of archive.keys()) if (forbidden.test(name)) throw new Error(`${label} contains local-only file: ${name}`);
}

const { runtimeBuildID } = await import("../runtime/src/runtime-identity.js");
if (!entries.get("content/runtime-build.js").toString().includes(runtimeBuildID())) throw new Error("Stale Runtime build identity");
for (const name of ["src/desktop-discovery.js", "src/adapters/dsh.js", "src/acp-client.js", "src/dsh-web.js", "src/index.js", "src/runtime-identity.js", "src/protocol.js", "src/opencode-models.js", "src/normalize.js", "src/agent-launch.js", "src/config.js", "src/adapters/claude.js", "src/adapters/codex.js", "src/adapters/opencode.js", "src/pty-manager.js"]) {
  if (!runtime.get(name)?.equals(await fs.readFile(path.join(root, "runtime", name)))) throw new Error(`Stale Runtime source: ${name}`);
}
for (const name of ["src/figures/detect.js", "src/figures/extract.js", "src/figures/files.js", "src/figures/layout.js", "src/figures/worker.js"]) {
  if (!runtime.get(name)?.equals(await fs.readFile(path.join(root, "runtime", name)))) throw new Error(`Stale Runtime source: ${name}`);
}
const { MODEL_FILE, MODEL_SHA256 } = await import("../runtime/src/figures/detect.js");
const { createHash } = await import("node:crypto");
const models = [...runtime.keys()].filter(name => name.endsWith(".onnx"));
if (models.length !== 1 || models[0] !== `models/${MODEL_FILE}` || createHash("sha256").update(runtime.get(models[0])).digest("hex") !== MODEL_SHA256)
  throw new Error("Runtime must contain exactly the recorded layout model");
for (const name of ["node_modules/mupdf/dist/mupdf-wasm.wasm", "node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm", "node_modules/onnxruntime-common/dist/esm/index.js"]) {
  if (!runtime.has(name)) throw new Error(`Missing figure extraction dependency: ${name}`);
}
for (const arch of ["x64", "arm64"]) {
  if (![...runtime.keys()].some(name => name.includes(`prebuilds/win32-${arch}/`) && name.endsWith(".node"))) throw new Error(`Missing Windows ${arch} PTY binary`);
}
function unzip(buffer) {
  if (!buffer) throw new Error("Missing ZIP archive");
  const files = new Map();
  let offset = 0;
  while (offset + 30 <= buffer.length && buffer.readUInt32LE(offset) === 0x04034b50) {
    const method = buffer.readUInt16LE(offset + 8), size = buffer.readUInt32LE(offset + 18);
    const nameLength = buffer.readUInt16LE(offset + 26), extraLength = buffer.readUInt16LE(offset + 28);
    const name = buffer.subarray(offset + 30, offset + 30 + nameLength).toString();
    const start = offset + 30 + nameLength + extraLength, data = buffer.subarray(start, start + size);
    if (method !== 0 && method !== 8) throw new Error("Unsupported ZIP method");
    files.set(name, method === 8 ? inflateRawSync(data) : data);
    offset = start + size;
  }
  return files;
}
process.stdout.write(`Verified manifest, scripts, and ${xpi}\n`);
