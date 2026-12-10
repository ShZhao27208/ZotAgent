#!/usr/bin/env node
import { createDshWebManager } from "./dsh-web.js";
import { createAcpClient } from "./acp-client.js";
import http from "node:http";
import { spawn, execFile } from "node:child_process";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { isAbsolute, join } from "node:path";
import { writeFileSync, mkdirSync, unlinkSync, statSync, readFileSync } from "node:fs";
import { DATA_DIR, loadConfig } from "./config.js";
import {
  envelope,
  isAuthorized,
  readJSON,
  startNDJSON,
  writeEvent,
  writeJSON,
} from "./protocol.js";
import { createAdapters } from "./adapters/index.js";
import {
  classifyRawEvent,
  extractError,
  extractSessionID,
  createTextExtractor,
  extractModel,
  parseAgentLine,
} from "./normalize.js";
import { listSessions, upsertSession, deleteSession } from "./sessions.js";
import {
  createPtySession,
  getPtySession,
  writePtyInput,
  closePtySession,
  listPtySessions,
  subscribePtySession,
  resizePtySession,
} from "./pty-manager.js";
import { ptyShellArgs } from "./shell.js";
import { createAgentLauncher, agentPlatform, nativePlatform, pathMatchesPlatform, toWSLPath, toWindowsPath } from "./agent-launch.js";

import { createModelCatalog, selectModel } from "./opencode-models.js";
import { createFigureExtractor } from "./figures/extract.js";
import { figureFilesNote, parseFigures, saveFigureFiles } from "./figures/files.js";

import { runtimeBuildID } from "./runtime-identity.js";
const buildID = runtimeBuildID();
// The packaged Runtime carries its own package.json; a source checkout uses the project's.
const runtimeVersion = [join(import.meta.dirname, "../package.json"), join(import.meta.dirname, "../../package.json")]
  .map(file => { try { return JSON.parse(readFileSync(file, "utf8")).version; } catch { return null; } })
  .find(Boolean) || "unknown";
const config = loadConfig();
const BARE_COMMANDS = { dsh: ["dsh"], opencode: ["opencode"], codex: ["codex"], "claude-code": ["claude", "claude-code"] };

class RequestError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}
if (process.platform === "win32") {
  const { dirname, delimiter } = await import("node:path");
  process.env.Path = [dirname(process.execPath), process.env.APPDATA ? join(process.env.APPDATA, "npm") : "", process.env.Path || process.env.PATH || ""].filter(Boolean).join(delimiter);
}
// Capability lookup only; launches build an adapter from the resolved location.
const platformAdapters = () => createAdapters({}, Object.fromEntries(Object.keys(config.platforms).map(name => [name, agentPlatform(config, name)])));
let adapters = platformAdapters();
const running = new Map();
const preparing = new Map();
const launcher = createAgentLauncher(config);
const dshWeb = createDshWebManager(launcher, terminateProcess);
const modelCatalog = createModelCatalog(launcher, { storePath: join(DATA_DIR, "opencode-models.json") });
const figureExtractor = createFigureExtractor(DATA_DIR);
const instanceID = randomUUID();
let stopping = false;

function validateRunRequest(body) {
  const agent = String(body.agent || "");
  if (!adapters[agent]) throw new RequestError(`Unsupported agent: ${agent}`);
  const prompt = String(body.prompt || "");
  if (!prompt.trim()) throw new RequestError("prompt is required");
  const adapter = adapters[agent];
  const rawCwd = String(body.cwd || "");
  const cwd = adapter.resolveCwd(
    rawCwd || (adapter.platform === "windows" ? config.defaultWindowsCwd : config.defaultCwd),
    config.defaultWindowsCwd,
  );
  if (!isAbsolute(cwd) && !/^[a-z]:[\\/]/i.test(cwd)) throw new RequestError("cwd must be an absolute path");
  // `image` is the single-image field of protocol 8 clients.
  const images = Array.isArray(body.images) ? body.images.map(String) : body.image ? [String(body.image)] : [];
  let figures;
  try { figures = parseFigures(body.figures, images); } catch (error) { throw new RequestError(error.message); }
  return {
    requestID: String(body.requestID || randomUUID()),
    windowID: String(body.windowID || "unknown-window"),
    agent,
    prompt,
    cwd,
    model: body.model ? String(body.model) : null,
    agentMode: body.agentMode ? String(body.agentMode) : null,
    nativeSessionID: body.nativeSessionID
      ? String(body.nativeSessionID)
      : null,
    // System that owns nativeSessionID; an automatic Agent resumes there.
    sessionPlatform: ["windows", "wsl"].includes(body.platform) ? body.platform : null,
    files: Array.isArray(body.files) ? body.files.map(String) : [],
    images,
    figures,
    figureFolder: body.figureFolder ? String(body.figureFolder) : "",
  };
}

// Selected figures are written into the Agent's working directory so it can
// reuse them (for example in slides). Failure never blocks the question.
function saveRequestFigures(request, location) {
  if (!request.figures.length) return;
  const localCwd = location.platform === nativePlatform ? request.cwd
    : nativePlatform === "wsl" ? toWSLPath(request.cwd) : toWindowsPath(request.cwd, location.distro);
  let paths = [], failure = null;
  try { paths = saveFigureFiles(localCwd, request.figureFolder, request.figures); }
  catch (error) { failure = error.message; }
  request.prompt += figureFilesNote(paths, failure);
  return { paths, error: failure };
}

const PTY_CLAIM_TIMEOUT_MS = Number(process.env.ZOTAGENT_PTY_CLAIM_MS) || 30000;
const TEMP_DIR = join(DATA_DIR, "tmp");

function saveImageToTemp(dataURL) {
  mkdirSync(TEMP_DIR, { recursive: true });
  const match = dataURL.match(/^data:image\/(\w+);base64,(.+)$/);
  if (!match) return null;
  const ext = match[1] === "jpeg" ? "jpg" : match[1];
  const buffer = Buffer.from(match[2], "base64");
  const filename = `capture-${randomUUID()}.${ext}`;
  const filePath = join(TEMP_DIR, filename);
  writeFileSync(filePath, buffer);
  return filePath;
}

function terminateProcess(child) {
  if (!child || child.exitCode !== null) return;
  try {
    if (process.platform !== "win32" && child.pid) process.kill(-child.pid, "SIGTERM");
    else if (child.pid) execFile("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true }, () => {});
  } catch {
    child.kill("SIGTERM");
  }
}

function assertSessionIdle(agent, nativeSessionID, resumePicker = false) {
  // A native picker can select any session and does not report its selection.
  // Reserve this Agent while it is open so another window cannot write to it.
  const active = [...running.values(), ...preparing.values()].some(entry => entry.request.agent === agent && (resumePicker || nativeSessionID && entry.request.nativeSessionID === nativeSessionID));
  const terminal = listPtySessions().some(session => session.alive && session.agent === agent && (resumePicker || session.resumePicker || nativeSessionID && session.nativeSessionID === nativeSessionID));
  if (active || terminal) throw new RequestError("该会话仍在执行、停止中或已在原生终端打开，请等待任务退出或先关闭原生终端");
}

// Map a working directory across the Windows/WSL boundary for the Agent's system.
function agentCwd(cwd, location) {
  if (location.platform === nativePlatform) return pathMatchesPlatform(cwd, location.platform) ? cwd : location.defaultCwd;
  if (!cwd || cwd === config.defaultCwd || cwd === config.defaultWindowsCwd) return location.defaultCwd;
  const mapped = location.platform === "wsl" ? toWSLPath(cwd) : toWindowsPath(cwd);
  return pathMatchesPlatform(mapped, location.platform) ? mapped : location.defaultCwd;
}

async function prepareAndRun(request, response) {
  if (running.has(request.requestID) || preparing.has(request.requestID)) throw new RequestError("重复的 requestID");
  assertSessionIdle(request.agent, request.nativeSessionID);
  const controller = new AbortController();
  const entry = { request, controller };
  preparing.set(request.requestID, entry);
  const cancel = () => controller.abort(new Error("请求已取消或连接断开"));
  response.once("close", cancel);
  try {
    startNDJSON(response);
    writeEvent(response, envelope(request, "request.preparing", { message: "Runtime 已连接，正在准备 Agent 和模型" }));
    await runAgent(request, response, controller.signal);
  }
  catch (error) {
    writeEvent(response, envelope(request, "error", { message: error.message }));
    writeEvent(response, envelope(request, "request.completed", { code: 1, stderr: error.message }));
    if (!response.writableEnded) response.end();
  } finally {
    if (preparing.get(request.requestID) === entry) preparing.delete(request.requestID);
    response.removeListener("close", cancel);
  }
}

async function runAgent(request, response, signal) {
  const check = () => {
    signal.throwIfAborted();
    if (stopping || response.destroyed || response.writableEnded) throw new Error("请求已停止或连接断开");
  };
  check();
  let abortResolve;
  const location = await Promise.race([
    launcher.resolve(request.agent, { prefer: request.nativeSessionID ? request.sessionPlatform : null }),
    new Promise((_, reject) => {
      abortResolve = () => reject(signal.reason);
      signal.addEventListener("abort", abortResolve, { once: true });
      if (signal.aborted) abortResolve();
    }),
  ]).finally(() => signal.removeEventListener("abort", abortResolve));
  check();
  request.cwd = agentCwd(request.cwd, location);
  request.platform = location.platform;
  if (request.agent === "opencode") {
    const catalog = await modelCatalog(location, false, { signal, recent: !request.model, model: request.model });
    check();
    request.model = selectModel(catalog.models, request.model, catalog.recent, catalog.recentError);
  }
  check();
  const savedFigures = saveRequestFigures(request, location);
  if (savedFigures) writeEvent(response, envelope(request, "figures.saved", savedFigures));
  const ownedFiles = new Set();
  const cleanup = () => {
    for (const file of ownedFiles) { try { unlinkSync(file); } catch {} }
    ownedFiles.clear();
  };
  if (!["claude-code", "dsh"].includes(request.agent)) {
    for (const image of request.images) {
      const imagePath = saveImageToTemp(image);
      if (!imagePath) { cleanup(); throw new Error("Invalid screenshot data"); }
      request.files.push(imagePath);
      ownedFiles.add(imagePath);
    }
  }
  const adapter = createAdapters({ [request.agent]: location.executable }, { [request.agent]: location.platform })[request.agent];
  let invocation;
  try {
    // Claude receives image bytes from this process; other Agents open files themselves.
    const mapPath = location.platform === nativePlatform ? null : location.platform === "wsl" ? toWSLPath : value => toWindowsPath(value);
    const input = mapPath && !["claude-code", "dsh"].includes(request.agent) ? { ...request, files: request.files.map(mapPath) } : request;
    const built = adapter.buildInvocation(input);
    if (location.platform === "wsl" && mapPath && request.agent === "claude-code") built.args = built.args.map(toWSLPath);
    invocation = launcher.invocation(location, built, request.agent);
  }
  catch (error) { cleanup(); throw error; }
  if (invocation.nativeSessionID) {
    request.nativeSessionID = invocation.nativeSessionID;
  }

  writeEvent(response, envelope(request, "request.started", {
    cwd: request.cwd,
    platform: request.platform,
    nativeSessionID: request.nativeSessionID,
  }));
  if (request.agent === "opencode") {
    writeEvent(response, envelope(request, "model.updated", { model: request.model }));
  }
  if (request.nativeSessionID) {
    writeEvent(response, envelope(request, "session.updated", {
      nativeSessionID: request.nativeSessionID,
    }));
    upsertSession({
      agent: request.agent,
      nativeSessionID: request.nativeSessionID,
      windowID: request.windowID,
      cwd: request.cwd,
      createdAt: new Date().toISOString(),
    });
  }

  let child;
  try { child = spawn(invocation.command, invocation.args, {
    cwd: invocation.cwd,
    env: process.env,
    shell: false,
    windowsHide: true,
    windowsVerbatimArguments: invocation.windowsVerbatimArguments === true,
    detached: process.platform !== "win32",
    stdio: ["pipe", "pipe", "pipe"],
  }); } catch (error) {
    cleanup();
    writeEvent(response, envelope(request, "error", { message: error.message }));
    writeEvent(response, envelope(request, "request.completed", { code: null, stderr: error.message }));
    response.end(); return;
  }
  let stderrTail = "", stdoutTail = "";
  let inputWritten = false, agentResponded = false, submissionSent = false;
  const confirmSubmission = () => {
    if (inputWritten && agentResponded && !submissionSent) {
      submissionSent = true;
      writeEvent(response, envelope(request, "input.submitted"));
    }
  };
  const extractVisibleText = createTextExtractor(request.agent);
  preparing.delete(request.requestID);
  running.set(request.requestID, { child, request, response });

  let acp;
  const stdout = createInterface({ input: child.stdout });
  const handleLine = (line, normalized = false) => {
    if (!line) return;
    const raw = parseAgentLine(line);
    if (acp && !normalized) { acp.receive(raw); return; }
    if (!raw || raw.type === "process.output") stdoutTail = (stdoutTail + line + "\n").slice(-4000);
    if (raw && raw.type !== "process.output") { agentResponded = true; confirmSubmission(); }
    const sessionID = extractSessionID(raw);
    if (sessionID && sessionID !== request.nativeSessionID) {
      request.nativeSessionID = sessionID;
      writeEvent(response, envelope(request, "session.updated", {
        nativeSessionID: sessionID,
      }));
      upsertSession({
        agent: request.agent,
        nativeSessionID: sessionID,
        windowID: request.windowID,
        cwd: request.cwd,
      });
    }
    const text = extractVisibleText(raw);
    if (text) {
      writeEvent(response, envelope(request, "message.delta", {
        text,
        nativeSessionID: request.nativeSessionID,
      }));
    }
    const model = extractModel(raw);
    if (model && model !== request.detectedModel) {
      request.detectedModel = model;
      writeEvent(response, envelope(request, "model.updated", { model }));
    }
    const eventType = classifyRawEvent(raw);
    writeEvent(response, envelope(request, eventType, {
      ...(eventType === "error" ? { message: extractError(raw) + (request.agent === "opencode" ? ` · 模型：${request.model}。请检查该模型的服务状态、登录或额度；可在设置中刷新模型后重试。` : "") } : {}),
      raw,
      nativeSessionID: request.nativeSessionID,
    }));
  };
  if (invocation.protocol === "acp") acp = createAcpClient(child, invocation.acp,
    raw => handleLine(JSON.stringify(raw), true), () => { inputWritten = true; agentResponded = true; confirmSubmission(); });
  stdout.on("line", handleLine);

  const stderr = createInterface({ input: child.stderr });
  stderr.on("line", (line) => {
    if (line) {
      stderrTail = (stderrTail + line + "\n").slice(-4000);
      writeEvent(response, envelope(request, "process.stderr", { line }));
    }
  });

  child.on("error", (error) => {
    writeEvent(response, envelope(request, "error", { message: error.message }));
  });

  child.on("close", (code, signal) => {
    acp?.dispose();
    if (code === 0 && !acp) { agentResponded = true; confirmSubmission(); }
    running.delete(request.requestID);
    cleanup();
    writeEvent(response, envelope(request, "request.completed", {
      code,
      signal,
      stderr: stderrTail.trim() || (code !== 0 ? stdoutTail.trim() : "") || null,
      nativeSessionID: request.nativeSessionID,
    }));
    if (!response.writableEnded) response.end();
  });

  // Require both a written input pipe and native events (or successful exit).
  // A spawned shell alone does not prove the CLI received the input.
  child.stdin.on("error", (error) => {
    writeEvent(response, envelope(request, "error", { message: `Agent input failed: ${error.message}` }));
  });
  child.on("spawn", () => {
    if (acp) { void acp.start(); return; }
    const submitted = (error) => {
      if (!error) { inputWritten = true; confirmSubmission(); }
    };
    if (invocation.keepStdinOpen) child.stdin.write(invocation.stdin || "", submitted);
    else child.stdin.end(invocation.stdin ?? undefined, submitted);
  });

  response.on("close", () => {
    if (running.has(request.requestID)) {
      terminateProcess(child);
      running.delete(request.requestID);
    }
  });
}

// Zotero passes the attachment path of its own system; map it to this Runtime's.
function figurePdfPath(value) {
  const raw = String(value || "").trim();
  if (!raw) throw new RequestError("pdfPath is required");
  const local = pathMatchesPlatform(raw, nativePlatform) ? raw : nativePlatform === "wsl" ? toWSLPath(raw) : toWindowsPath(raw);
  let stats;
  try { stats = statSync(local); } catch { throw new RequestError(`找不到 PDF 文件：${raw}`, 404); }
  if (!stats.isFile()) throw new RequestError(`不是 PDF 文件：${raw}`);
  return local;
}

async function extractFigures(body, response) {
  const pdfPath = figurePdfPath(body.pdfPath);
  const controller = new AbortController();
  const cancel = () => controller.abort(new Error("图表提取已取消"));
  response.once("close", cancel);
  startNDJSON(response);
  try {
    const result = await figureExtractor.extract(pdfPath, {
      signal: controller.signal,
      onProgress: progress => writeEvent(response, { type: "figures.progress", ...progress }),
      onFigure: ({ data, mime, ...figure }) => writeEvent(response, { type: "figures.item", figure: { ...figure, image: `data:${mime};base64,${data.toString("base64")}` } }),
    });
    writeEvent(response, { type: "figures.completed", ...result });
  } catch (error) {
    writeEvent(response, { type: "error", message: error.message });
  } finally {
    response.removeListener("close", cancel);
    if (!response.writableEnded) response.end();
  }
}

async function collectVersion(adapter, agent) {
  let location;
  try { location = await launcher.resolve(agent); }
  catch (error) { return { available: false, platform: agentPlatform(config, agent), executable: "", error: error.message }; }
  return new Promise((resolve) => {
    const invocation = launcher.invocation(location, { command: location.executable, args: ["--version"], cwd: location.defaultCwd }, agent);
    const child = spawn(invocation.command, invocation.args, {
      cwd: invocation.cwd,
      windowsHide: true,
      env: process.env,
      shell: false,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments === true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdoutOutput = "";
    let stderrOutput = "";
    const timeout = setTimeout(() => terminateProcess(child), 5000);
    child.stdout.on("data", (chunk) => (stdoutOutput += chunk));
    child.stderr.on("data", (chunk) => (stderrOutput += chunk));
    child.on("error", (error) => {
      clearTimeout(timeout);
      resolve({ available: false, platform: location.platform, executable: location.executable, error: error.message });
    });
    child.on("close", (code) => {
      clearTimeout(timeout);
      resolve({
        available: code === 0,
        error: code === 0 ? null : (stderrOutput.trim() || stdoutOutput.trim() || `版本检测失败（退出码 ${code}，可能超时）`),
        version: stdoutOutput.trim().split(/\r?\n/).find(Boolean) || stderrOutput.trim().split(/\r?\n/).find(Boolean) || null,
        executable: location.executable,
        platform: location.platform,
        defaultCwd: location.defaultCwd,
        shell: config.shell,
      });
    });
  });
}

const server = http.createServer(async (request, response) => {
  if (request.method === "OPTIONS") {
    response.writeHead(204, {
      "access-control-allow-origin": "*",
      "access-control-allow-headers": "authorization, content-type",
      "access-control-allow-methods": "GET, POST, OPTIONS",
    });
    response.end();
    return;
  }

  if (!isAuthorized(request, config.token)) {
    writeJSON(response, 401, { error: "unauthorized" });
    return;
  }

  try {
    const url = new URL(request.url, `http://${config.host}:${config.port}`);
    if (request.method === "POST" && url.pathname === "/v1/runtime/stop") {
      const body = await readJSON(request);
      if (body.instanceID !== instanceID) { writeJSON(response, 409, { error: "Runtime 实例已改变，请重新检测" }); return; }
      if (!body.force && (running.size || preparing.size || dshWeb.size || figureExtractor.size || listPtySessions().some(s => s.alive))) { writeJSON(response, 409, { error: "有新任务正在运行，请重新确认停止" }); return; }
      stopping = true;
      writeJSON(response, 202, { status: "stopping" });
      setImmediate(shutdown); return;
    }
    if (stopping) { writeJSON(response, 503, { error: "Runtime 正在停止" }); return; }
    if (request.method === "GET" && url.pathname === "/v1/opencode/models") {
      const controller = new AbortController();
      const cancel = () => controller.abort(new Error("模型菜单已断开"));
      response.once("close", cancel);
      try {
        const location = await launcher.resolve("opencode");
        controller.signal.throwIfAborted();
        const result = await modelCatalog(location, url.searchParams.get("refresh") === "1", { signal: controller.signal });
        if (!response.destroyed) writeJSON(response, 200, result);
      } finally { response.removeListener("close", cancel); }
      return;
    }
    if (request.method === "GET" && url.pathname === "/v1/health") {
      let cwdExists = null;
      const requestedCwd = url.searchParams.get("cwd");
      if (requestedCwd) {
        try { cwdExists = isAbsolute(requestedCwd) && statSync(requestedCwd).isDirectory(); }
        catch { cwdExists = false; }
      }
      writeJSON(response, 200, {
        status: "ok",
        protocolVersion: 9,
        runtimeVersion, buildID,
        service: "zotagent", instanceID,
        activeRequests: [...running.values(), ...preparing.values()].map(({ request }) => ({ agent: request.agent, requestID: request.requestID })),
        activeTerminals: listPtySessions().filter(s => s.alive).map(s => ({ agent: s.agent, id: s.id })),
        platform: nativePlatform,
        wslDistro: process.env.WSL_DISTRO_NAME || null,
        cwdExists,
        pid: process.pid,
        runningRequests: running.size + preparing.size + dshWeb.size,
        preparingRequests: preparing.size,
        defaultCwd: config.defaultCwd,
        shell: config.shell,
      });
      return;
    }
    if (request.method === "GET" && url.pathname === "/v1/agents") {
      const entries = await Promise.all(
        Object.entries(adapters).map(async ([name, adapter]) => [
          name,
          {
            ...(await collectVersion(adapter, name)),
            // Installations on both systems, so each can be saved independently.
            installations: await launcher.discoverAll(name),
            shell: config.shell,
            supportsImages: adapter.supportsImages,
            supportsApproval: adapter.supportsApproval,
          },
        ]),
      );
      writeJSON(response, 200, Object.fromEntries(entries));
      return;
    }
    if (request.method === "GET" && url.pathname === "/v1/nodes") {
      const nodes = {};
      for (const platform of ["windows", "wsl"]) {
        try { nodes[platform] = await launcher.resolveNode(platform); } catch { nodes[platform] = null; }
      }
      writeJSON(response, 200, nodes);
      return;
    }
    if (request.method === "POST" && url.pathname === "/v1/config/agents") {
      const body = await readJSON(request);
      const next = { ...config, platforms: { ...config.platforms }, executables: { windows: { ...config.executables.windows }, wsl: { ...config.executables.wsl } } };
      if (typeof body.wslDistro === "string" && body.wslDistro.trim()) next.wslDistro = body.wslDistro.trim();
      for (const name of ["opencode", "codex", "claude-code", "dsh"]) {
        const platform = body.platforms?.[name];
        if (["windows", "wsl", "auto"].includes(platform)) next.platforms[name] = platform;
        // A flat { agent: path } body names paths on the Runtime's own system.
        const flat = Object.hasOwn(body.executables || {}, name) ? { [nativePlatform]: { [name]: body.executables[name] } } : {};
        for (const system of ["windows", "wsl"]) {
          const source = flat[system] || body.executables?.[system];
          if (!Object.hasOwn(source || {}, name)) continue;
          const value = String(source[name] || "").trim();
          // Empty or a bare command name resets to automatic detection.
          if (!value || BARE_COMMANDS[name].includes(value)) { next.executables[system][name] = ""; continue; }
          if (!pathMatchesPlatform(value, system)) throw new RequestError(`Invalid ${system} path for ${name}: ${value}`);
          next.executables[system][name] = value;
        }
      }
      const changed = JSON.stringify([config.executables, config.platforms, config.wslDistro]) !== JSON.stringify([next.executables, next.platforms, next.wslDistro]);
      Object.assign(config, next);
      if (changed) { launcher.clear(); modelCatalog.clear(); }
      adapters = platformAdapters();
      writeJSON(response, 200, {
        status: "updated",
        executables: config.executables,
        platforms: config.platforms,
        shell: config.shell,
      });
      return;
    }
    if (request.method === "POST" && url.pathname === "/v1/figures/extract") {
      await extractFigures(await readJSON(request), response);
      return;
    }
    if (request.method === "POST" && url.pathname === "/v1/run") {
      await prepareAndRun(validateRunRequest(await readJSON(request)), response);
      return;
    }
    const cancelMatch = url.pathname.match(/^\/v1\/requests\/([^/]+)\/cancel$/);
    if (request.method === "POST" && cancelMatch) {
      const requestID = decodeURIComponent(cancelMatch[1]);
      const pending = preparing.get(requestID);
      if (pending) {
        pending.controller.abort(new Error("用户已中断模型准备"));
        writeJSON(response, 202, { status: "cancelling", requestID }); return;
      }
      const active = running.get(requestID);
      if (!active) {
        writeJSON(response, 404, { error: "request not found" });
        return;
      }
      terminateProcess(active.child);
      writeJSON(response, 202, { status: "cancelling", requestID });
      return;
    }
    const approveMatch = url.pathname.match(/^\/v1\/requests\/([^/]+)\/approve$/);
    if (request.method === "POST" && approveMatch) {
      const requestID = decodeURIComponent(approveMatch[1]);
      const active = running.get(requestID);
      if (!active) {
        writeJSON(response, 404, { error: "request not found" });
        return;
      }
      if (!active.child.stdin.writable) {
        writeJSON(response, 409, { error: "stdin is closed, approval not supported in this mode" });
        return;
      }
      const body = await readJSON(request);
      const input = body.approved ? "y\n" : "n\n";
      try {
        active.child.stdin.write(input);
      } catch {
        writeJSON(response, 500, { error: "failed to write to agent stdin" });
        return;
      }
      writeJSON(response, 200, { status: "sent", approved: body.approved });
      return;
    }
    if (request.method === "GET" && url.pathname === "/v1/sessions") {
      const agent = url.searchParams.get("agent") || null;
      writeJSON(response, 200, { sessions: listSessions(agent) });
      return;
    }
    if (request.method === "DELETE" && url.pathname.startsWith("/v1/sessions/")) {
      const parts = url.pathname.split("/");
      const agent = decodeURIComponent(parts[3] || "");
      const sessionID = decodeURIComponent(parts[4] || "");
      if (!agent || !sessionID) {
        writeJSON(response, 400, { error: "agent and sessionID required" });
        return;
      }
      const deleted = deleteSession(agent, sessionID);
      writeJSON(response, deleted ? 200 : 404, { deleted });
      return;
    }
    if (request.method === "POST" && url.pathname === "/v1/dsh/open") {
      const body = await readJSON(request);
      const location = await launcher.resolve("dsh", { prefer: body.platform });
      const result = await dshWeb.open(location, agentCwd(String(body.cwd || ""), location));
      writeJSON(response, 200, result); return;
    }
    if (request.method === "POST" && url.pathname === "/v1/pty/create") {
      const body = await readJSON(request);
      const agent = String(body.agent || "");
      if (!adapters[agent]) {
        writeJSON(response, 400, { error: `Unsupported agent: ${agent}` });
        return;
      }
      let disconnected = false;
      const onClose = () => { disconnected = true; };
      response.once("close", onClose);
      let location;
      const preferred = body.sessionID && ["windows", "wsl"].includes(body.platform) ? body.platform : null;
      try { location = await launcher.resolve(agent, { prefer: preferred }); }
      finally { response.removeListener("close", onClose); }
      // WSL discovery can outlast the client's wait; never start a terminal nobody can close.
      if (disconnected || response.destroyed) return;
      const adapter = createAdapters({ [agent]: location.executable }, { [agent]: location.platform })[agent];
      const cwd = agentCwd(String(body.cwd || ""), location);
      const nativeSessionID = body.sessionID ? String(body.sessionID) : null;
      const interactive = adapter.interactiveArgs(nativeSessionID, cwd);
      assertSessionIdle(agent, nativeSessionID, interactive.resumePicker);
      const ptyInvocation = launcher.invocation(location, interactive, agent);
      if (stopping) throw new RequestError("Runtime 正在停止", 503);
      const session = createPtySession(ptyInvocation.command, ptyShellArgs(ptyInvocation), ptyInvocation.cwd, ptyInvocation.env || {}, { cols: body.cols, rows: body.rows, claimTimeoutMs: PTY_CLAIM_TIMEOUT_MS });
      const resumedID = agent === "opencode" || interactive.resumePicker ? null : nativeSessionID;
      session.agent = agent; session.nativeSessionID = resumedID;
      session.resumePicker = interactive.resumePicker === true;
      writeJSON(response, 200, { ptyID: session.id, agent, cwd, nativeSessionID: resumedID,
        resumeMode: session.resumePicker ? "picker" : "direct", previousNativeSessionID: nativeSessionID,
        platform: location.platform, wslDistro: location.distro || (location.platform === "wsl" ? process.env.WSL_DISTRO_NAME || null : null), executable: location.executable });
      return;
    }
    if (request.method === "POST" && url.pathname === "/v1/pty/write") {
      const body = await readJSON(request);
      const ok = writePtyInput(String(body.ptyID || ""), String(body.input || ""));
      writeJSON(response, ok ? 200 : 404, { written: ok });
      return;
    }
    if (request.method === "GET" && url.pathname === "/v1/pty/read") {
      const ptyID = url.searchParams.get("id");
      const session = getPtySession(ptyID);
      if (!session) {
        writeJSON(response, 404, { error: "pty session not found" });
        return;
      }
      startNDJSON(response);
      const onData = (data, state) => {
        if (data) writeEvent(response, { type: "pty.output", data, ptyID });
        if (state && !response.writableEnded) {
          writeEvent(response, { type: "pty.closed", code: state.exitCode, signal: state.signal, ptyID });
          response.end();
        }
      };
      const unsubscribe = subscribePtySession(ptyID, onData);
      response.on("close", () => {
        unsubscribe?.();
      });
      return;
    }
    if (request.method === "POST" && url.pathname === "/v1/pty/resize") {
      const body = await readJSON(request);
      const resized = resizePtySession(String(body.ptyID || ""), body.cols, body.rows);
      writeJSON(response, resized ? 200 : 404, { resized });
      return;
    }
    if (request.method === "POST" && url.pathname === "/v1/pty/close") {
      const body = await readJSON(request);
      const closed = closePtySession(String(body.ptyID || ""));
      writeJSON(response, closed ? 200 : 404, { closed });
      return;
    }
    if (request.method === "GET" && url.pathname === "/v1/pty/list") {
      writeJSON(response, 200, { sessions: listPtySessions() });
      return;
    }
    writeJSON(response, 404, { error: "not found" });
  } catch (error) {
    if (response.headersSent) { response.end(); return; }
    // Agent discovery and launch errors are configuration problems the user can
    // fix (400); file-system failures in the Runtime itself are internal (500).
    const status = error instanceof RequestError ? error.status : error.syscall && error.syscall !== "spawn" && !String(error.syscall).startsWith("spawn ") ? 500 : 400;
    if (status >= 500) process.stderr.write(`[ZotAgent Runtime] ${request.method} ${request.url}: ${error.stack || error.message}\n`);
    writeJSON(response, status, { error: error.message });
  }
});

server.on("error", (error) => {
  process.stderr.write(`[ZotAgent Runtime] server error: ${error.message}\n`);
  process.exitCode = 1;
});

server.listen(config.port, config.host, () => {
  process.stderr.write(
    `[ZotAgent Runtime] listening on http://${config.host}:${server.address().port}\n`,
  );
  if (config.generatedToken) {
    process.stderr.write(`[ZotAgent Runtime] generated token: ${config.token}\n`);
  }
});

function shutdown() {
  dshWeb.close();
  figureExtractor.close();
  stopping = true;
  setTimeout(() => { server.closeAllConnections(); process.exit(0); }, 2500).unref();
  for (const { controller } of preparing.values()) controller.abort(new Error("Runtime 正在停止"));
  modelCatalog.clear();
  for (const { child } of running.values()) terminateProcess(child);
  for (const session of listPtySessions()) closePtySession(session.id);
  server.close(() => process.exit(0));
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
