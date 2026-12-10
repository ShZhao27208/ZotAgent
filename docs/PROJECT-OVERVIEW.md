# ZotAgent 项目说明（架构速查）

版本 0.8.0 · AGPL-3.0-or-later（0.7.2 及以前为 Apache-2.0） · Node ≥ 24 · 无构建框架，纯 JS（ESM Runtime + Zotero 子脚本插件）。
本文件供后续复用或接手时快速定位。代码行号对应已发布的 `v0.8.0`（提交 `a86c744`），后续修改会让行号偏移，以符号名为准。

## 1. 一句话架构

```
Zotero 插件 (plugin/)  ──HTTP + Bearer Token──▶  本地 Runtime (runtime/src/, Node)  ──spawn──▶  Agent CLI
  面板 / 选区 / 全文 / 截图 / 归档笔记          127.0.0.1:24119, NDJSON 事件流          codex / claude / opencode / dsh
  图表缩略图行                                  node-pty 原生终端                       (Windows 或 WSL)
                                                 worker_threads：MuPDF + ONNX 图表识别
```

- 插件不直接启动 CLI，全部经 Runtime。Runtime 没有数据库，只有 `sessions.json` 索引、OpenCode 模型缓存和图表结果缓存。
- 传输是 HTTP + NDJSON 流（`application/x-ndjson`），没有 WebSocket（README 中“WebSocket”字样不准确）。
- 协议版本 `protocolVersion: 9`（`runtime/src/index.js:498`），插件低于 9 视为过期（`plugin/content/zot-agent.js:188`）。9 起 `/v1/run` 支持多图 `images` 和图表文件 `figures`。

## 2. 目录与模块

### runtime/src/（Node ESM，可独立运行：`npm run runtime`）

| 文件 | 职责 | 关键导出 / 节点 |
|---|---|---|
| `index.js` | HTTP 服务、路由、请求生命周期、进程管理 | `validateRunRequest` :73，`saveRequestFigures` :111，`prepareAndRun` :163，`runAgent` :186，`figurePdfPath` / `extractFigures` :381 / :391，`collectVersion` :412，路由表 :450–716，`shutdown` :741 |
| `config.js` | 环境变量/参数 → 配置；PATH/NVM 扫描 | `loadConfig`，`resolveFromPath`，`resolveClaudePath`，`DATA_DIR` |
| `protocol.js` | 鉴权、JSON 读写、NDJSON、事件信封 | `isAuthorized`（timingSafeEqual），`readJSON`（4 MiB 上限），`envelope`，`writeEvent` |
| `agent-launch.js` | 定位 CLI、Windows↔WSL 跨系统调用、路径转换 | `createAgentLauncher` → `{resolve, locate, discoverAll, resolveNode, invocation, clear}`；`toWSLPath`/`toWindowsPath`/`pathMatchesPlatform`；`npmEntry`（绕过 .cmd shim） |
| `shell.js` | shell 检测与参数转义（cmd/PowerShell/POSIX） | `shellInvocation`，`quoteCmd`（caret 转义），`ptyShellArgs` |
| `adapters/*.js` | 每个 Agent 的 CLI 参数拼装 | `buildInvocation(request)`，`interactiveArgs(sessionID, cwd)`，`supportsImages` |
| `normalize.js` | 各 CLI 原始 JSON 行 → 统一事件 | `parseAgentLine`，`classifyRawEvent`，`createTextExtractor`（Claude 去重流式文本），`extractSessionID/Model/Error` |
| `acp-client.js` | DSH 的 ACP（JSON-RPC over stdio）客户端 | `initialize → session/new|resume → set_config_option → prompt → close`；权限请求一律 cancelled |
| `dsh-web.js` | 启动 `dsh --profile web`，解析本地 URL | 只接受 127.0.0.1/localhost；stderr 丢弃（可能含凭据） |
| `desktop-discovery.js` | PowerShell 脚本：注册表/MSIX 中找桌面版内置 CLI | 只认 resources/vendor/cli 目录下的 exe |
| `pty-manager.js` | node-pty 原生终端会话 | 输出保留 256 KiB；未被认领 30 s 自动关闭 |
| `opencode-models.js` | `opencode models` 结果缓存 | TTL 5 min，持久化，过期先返回旧值再后台刷新；多调用方共享子进程 |
| `sessions.js` | `sessions.json` 索引（原子写：tmp + rename） | `listSessions`/`upsertSession`/`deleteSession` |
| `runtime-identity.js` | 源码 sha256 构建指纹 | 插件用它判断已部署 Runtime 是否过期 |
| `figures/extract.js` | 图表提取调度与缓存 | `createFigureExtractor(dataDir)` → `{extract, size, close}`；按 PDF 内容 + 模型哈希缓存到 `figures/<sha256>/`，临时目录 + rename 原子写 |
| `figures/worker.js` | worker 线程：MuPDF + ONNX 推理 | 逐页：取字 → 文字筛页 → 640×640 拉伸渲染检测 → 配对 → 区域高清渲染（长边 ≤1600 px，≤3 MP） |
| `figures/detect.js` | 模型常量与后处理 | `MODEL_SHA256`、`pixelsToTensor`、`decodeDetections`（分类阈值）、`nonMaxSuppression`（IoU 0.45） |
| `figures/files.js` | 把 `/v1/run` 中所选图表写入 `<cwd>/zotagent-figures/<文献>/` | `parseFigures`（按 `imageIndex` 引用 `images`）、`saveFigureFiles`、`safeName`（防路径穿越）、`figureFilesNote` |
| `figures/layout.js` | 移植自 zotero-figure 的纯几何逻辑 | `pageMayContainFigures`、`mapLayoutElementsToPdf`、`buildAnnotationCandidates`（图注在图下、表注在表上，公式可无编号） |

### plugin/（Zotero 7+ bootstrap 插件，Manifest V2）

| 文件 | 职责 |
|---|---|
| `bootstrap.js` | 生命周期；按顺序 loadSubScript：zot-agent → archive-format → conversation-archive → archive-export → preferences → runtime-build → runtime-installer |
| `content/zot-agent.js`（约 3500 行，主体） | 见下表 |
| `content/archive-format.js` | 归档记录 HTML 渲染、笔记命名模板、排序；`Zotero.ZotAgent.archiveFormat` |
| `content/conversation-archive.js` | 归档目标笔记选择、按 key 串行写入、图片导入、重试；`Zotero.ZotAgent.archive` |
| `content/archive-export.js` | 笔记 → Markdown + 图片；`insertFigures` 把图表链接插到全文中对应图注之前（`captionOffset` 用图注前 8 个词宽松匹配）；`Zotero.ZotAgent.archiveExport` |
| `content/runtime-installer.js` | 找 Windows node.exe；把 XPI 内 `runtime.zip` 解压到 `<Zotero数据目录>/zotagent/runtime/<版本>-<buildID>/`，`.complete` 标记，防 zip 路径穿越 |
| `content/runtime-build.js` | 构建时生成，只写 `_runtimeBuildID` |
| `content/preferences.{js,xhtml}` | 设置页：检测 Agent（按钮在可换行的 `.zotagent-test-buttons` 里，按 ID 绑定事件）、刷新模型、Runtime 启停 |
| `prefs.js` | 默认偏好，前缀 `extensions.zotagent.` |

`zot-agent.js` 内部结构：

| 符号 | 行 | 作用 |
|---|---|---|
| `preferredPDF` / `extractPdfText` | 45 / 59 | 选 PDF 附件、用 Zotero PDFWorker 提取全文 |
| `RuntimeManager`（对象） | 91–415 | 探活 `probe`（:178）、启动 `launch`、`ensureRunning`、`stop`；Windows/WSL Runtime 配置迁移 |
| `SessionHistory` | 417 | 插件侧会话历史（与 Runtime 的 sessions.json 分开） |
| `NoteService` | 656 | 子笔记创建、光标插入 |
| `RuntimeClient` | 876 | `syncAgentPaths`、`run`（读 NDJSON 流）、`extractFigures`（:1013）、`cancel`、`approve` |
| `AgentDialog` | 1066 | 单个浮动面板：UI 构建、选区、截图、图表、多文献、发送、PTY 模式、回答右键菜单 |
| ├ `buildFigureStrip` | 1388 | 图表缩略图行：分类标签、‹ › 滚动按钮、横向滚轮 |
| ├ `exportPDFTexts` / `writeExportFigures` | 1608 / 1640 | 导出 PDF 文本；有图表缓存时把图片写到 `<名称>_images/` 并插入 Markdown |
| ├ `setFigureFilter` / `scrollFigures` | 2152 / 2161 | 按类别隐藏缩略图；滚动并刷新按钮禁用状态 |
| ├ `extractFigures` | 2176 | 调 Runtime 提取，逐个 `addFigure`，完成后写入 `Zotero.ZotAgent.figureCache` |
| ├ `renderFigureThumb` / `toggleFigure` | 2215 / 2237 | 单个缩略图（尺寸写在元素上）；点击切换选中 |
| ├ `send` / `executeQuestion` | 2351 / 2403 | **一次提问的主流程**（见 §3.1） |
| ├ `buildRequestPrompt` | 2514 | 拼 prompt：文献上下文 → 全文 → 图像说明 → 选区 → 问题 |
| ├ `figurePayload` / `describeImages` | 2528 / 2539 | 所选图表 → `figures`（按 `imageIndex` 引用）与 `figureFolder`；prompt 中逐张编号说明 |
| ├ `finalizeRequest` | 2550 | 结束后交给 `archive.save` 写子笔记 |
| └ `startPty` / `streamPtyOutput` | 2889 / 2982 | 原生终端（xterm.js） |
| `MainWindowController` | 3093 | 加载样式表、工具栏按钮、阅读器选区监听、快捷键、多面板管理 |
| `hooks.onStartup/onShutdown` | 3441 / 3469 | 插件入口；关闭时强制停止 Runtime |
| `Zotero.ZotAgent.figureCache` | 3487 | 附件 key → 已提取图表，供各面板和导出共用；只在内存中，重启 Zotero 后清空 |

### scripts/ 与 test/

- `build.mjs`：生成 runtime-build.js → 复制 plugin、runtime/src、node-pty（仅 win32-x64/arm64 prebuilds）、mupdf 与 onnxruntime-web 的 Node 入口和 wasm、版面模型（先校验 SHA-256）、LICENSE/NOTICE、xterm → 自写 ZIP 打包 `dist/zotagent-<版本>.xpi`（约 34 MB）。
- `verify.mjs`：校验 XPI 与源码逐字节一致、版本号、AGPL 许可证与 NOTICE、buildID、PTY 二进制、恰好一个且哈希正确的 `.onnx` 模型、图表依赖齐全、禁止本地文件混入。
- `update-manifest.mjs` + `.github/workflows/update-feed.yml`：GitHub Release 后更新 `update.json`（Zotero 自动更新源）。
- `update-version-history.mjs`：维护 `docs/VERSION-HISTORY.md`；`.githooks/pre-push` 运行 verify + version-history。
- `fake-agent.cjs`：测试用假 CLI；`*-smoke.*`、`test-*.ps1`：Windows/Zotero 实机冒烟。
- `test/`：`node:test`，215 项；`helpers/plugin-fixture.js` 用 linkedom 模拟 Zotero 环境加载插件脚本。`figures.test.js` 覆盖几何规则、真实 PDF 端到端提取（`fixtures/figure-sample.pdf`）、缩略图行、导出插图和工作目录保存。注意：插件跑在 vm 沙箱里，断言数组要先展开成普通数组（`[...sent.images]`）再 `deepEqual`。

## 3. 关键流程

### 3.1 一次提问（结构化模式）

1. `AgentDialog.send` → `executeQuestion`：按需提取全文 → `buildRequestPrompt` → `RuntimeClient.run` POST `/v1/run`。
2. Runtime `validateRunRequest`（agent 合法、prompt 非空、cwd 绝对路径）→ `prepareAndRun`：`assertSessionIdle` 防同一原生会话并发 → 推 `request.preparing`。
3. `runAgent`：`launcher.resolve` 定位 CLI（续接时优先会话所属系统）→ `agentCwd` 跨系统映射 cwd → OpenCode 选模型 → 截图存临时文件（Claude/DSH 直接传字节）→ adapter 拼参数 → `launcher.invocation` 包装成本机/WSL/Windows 调用 → `spawn`。
4. stdout 逐行：`parseAgentLine` → 提取 sessionID（写 `session.updated` + sessions.json）、可见文本（`message.delta`）、模型（`model.updated`）、`classifyRawEvent` 分类事件。DSH 走 `acp-client` 转换后同样进入此管道。
5. `input.submitted` 只在“stdin 写入成功 + Agent 有输出（或 0 退出）”后发出，用于判断全文是否真正送达。
6. 进程关闭 → `request.completed`（code、stderr 尾部 4000 字符）→ 清理临时文件。客户端断开会杀进程树（POSIX 进程组 / `taskkill /T`）。
7. 插件 `finalizeRequest` → `archive.save` 串行写入目标子笔记；可选自动保存子笔记/插入光标。

### 3.2 图表提取与使用

1. 点“提取图表” → `AgentDialog.extractFigures` → `RuntimeClient.extractFigures` POST `/v1/figures/extract {pdfPath}`。
2. Runtime `figurePdfPath` 把路径转成本系统路径 → `createFigureExtractor.extract`：按 PDF 内容 + `EXTRACTOR_VERSION` + 模型哈希算缓存键，命中直接返回；否则起一个 worker 线程。
3. `figures/worker.js` 逐页：MuPDF 取字 → `pageMayContainFigures` 跳过无图迹象的纯文字页 → 拉伸渲染成 640×640 → ONNX 推理 → `decodeDetections` + `nonMaxSuppression` → `mapLayoutElementsToPdf` → `buildAnnotationCandidates` 配对图注 → 从显示列表高清渲染区域（照片类图用 JPEG，表格和公式用 PNG）。
4. 每个结果以 `figures.item`（dataURL）推回插件，插件 `addFigure` 生成缩略图；结束后写缓存，并存入 `Zotero.ZotAgent.figureCache`。
5. 提问时 `send` 收集 `selectedFigures()`：图像按“截图在前、图表按列表顺序”放进 `images`；`figurePayload` 生成 `figures`（`imageIndex` 引用 `images`，不重复传字节）和 `figureFolder`。
6. Runtime `saveRequestFigures` 把图写进 `<cwd>/zotagent-figures/<文献>/`（`safeName` 过滤路径），发 `figures.saved`，并在 prompt 末尾追加文件列表，供 Agent 做 PPT 等。保存失败只提示，不中断提问。
7. 导出 PDF 文本时，`writeExportFigures` 读 `figureCache` 写出图片，`insertFigures` 把链接插到对应图注所在行之前；找不到图注的放到文末“图表”一节。导出本身不触发提取。

### 3.3 统一事件信封

```json
{ "type": "...", "timestamp": 0, "windowID": "", "requestID": "", "agent": "", "nativeSessionID": null, "data": {} }
```

事件类型：`request.preparing|started|completed`、`input.submitted`、`figures.saved`、`session.updated`、`message.delta`、`model.updated`、`tool.started|completed`、`command.started|output`、`file.diff`、`artifact.created`、`usage.updated`、`approval.requested|resolved`、`session.created|resumed`、`message.completed`、`process.stderr`、`error`、`agent.event`（兜底）。

### 3.4 原生终端（PTY）

`/v1/pty/create` → adapter `interactiveArgs`（Codex/Claude 打开恢复列表，会锁定该 Agent 防止并发写同一会话）→ `createPtySession` → 插件 `/v1/pty/read` 读 NDJSON（`pty.output`/`pty.closed`），`/write`、`/resize`、`/close`。PTY 中的新消息不归档。

### 3.5 Runtime 部署与启动

插件 `RuntimeManager.ensureRunning` → `probe` GET `/v1/health`（核对 service、protocolVersion、buildID）→ 过期则带 instanceID 调 `/v1/runtime/stop` → `prepareWindowsRuntime` 解压内置 Runtime → 用 node 启动并轮询健康检查。停止只对 token + instanceID 都匹配的实例生效。

## 4. HTTP API（全部需 `Authorization: Bearer <token>`）

| 方法 路径 | 用途 |
|---|---|
| GET `/v1/health?cwd=` | 状态、协议版本、buildID、instanceID、活动请求/终端 |
| GET `/v1/agents` | 各 Agent 版本检测 + 两个系统上的安装路径 |
| GET `/v1/nodes` | Windows / WSL 的 node 路径 |
| POST `/v1/config/agents` | 更新 `platforms`、`executables.{windows,wsl}`、`wslDistro`；变化时清发现缓存 |
| GET `/v1/opencode/models?refresh=1` | OpenCode 模型列表 |
| POST `/v1/run` | 提问，返回 NDJSON 事件流 |
| POST `/v1/requests/:id/cancel` | 中断准备或运行中的请求 |
| POST `/v1/requests/:id/approve` | 向 stdin 写 y/n（结构化模式基本不可用） |
| GET / DELETE `/v1/sessions[/:agent/:id]` | 会话索引 |
| POST `/v1/dsh/open` | 启动 DSH Web 界面，返回 URL |
| POST `/v1/pty/{create,write,resize,close}`，GET `/v1/pty/{read,list}` | 原生终端 |
| POST `/v1/runtime/stop` | `{instanceID, force}`，有任务时需 force |
| POST `/v1/figures/extract` | `{pdfPath}`（自动转换 Windows/WSL 路径），NDJSON：`figures.progress`、`figures.item`（含 PNG 或 JPEG dataURL、`kind`、`tag`、`pageLabel`、`comment`、宽高）、`figures.completed {cached, count}`、`error` |

`/v1/run` 请求体：`{ agent, prompt, cwd?, model?, agentMode?, nativeSessionID?, platform?, files?, images?(dataURL[]), figures?([{imageIndex, tag, pageLabel}]), figureFolder?, requestID?, windowID? }`。协议 8 的单图字段 `image` 仍被接受。带 `figures` 时 Runtime 先写图片文件、发 `figures.saved` 事件，再在 prompt 末尾追加文件列表。

## 5. Agent 适配一览

| Agent | 结构化调用 | 续接 | 图片 | 原生界面 |
|---|---|---|---|---|
| `codex` | `codex exec --json --skip-git-repo-check -`（stdin） | `exec resume <id> -` | `--image <file>` | `resume --all --include-non-interactive` |
| `claude-code` | `claude --print --output-format stream-json --verbose`（stdin） | `--resume <id>`；新会话预生成 `--session-id` | base64 内嵌，`--input-format stream-json` | `--resume` + `CLAUDE_CODE_ENTRYPOINT=sdk-cli` |
| `opencode` | `opencode run --format json`（stdin） | `--session <id>` | `--file <file>` | 默认 TUI |
| `dsh` | `dsh --profile acp`（ACP JSON-RPC） | `session/resume` | ACP image block（需握手声明支持） | `dsh --profile web`（浏览器） |

新增 Agent 需要改：`adapters/<name>.js` + `adapters/index.js`、`agent-launch.js` 的 `names`/`packages`、`index.js` 的 `BARE_COMMANDS` 与 `/v1/config/agents` 名单、`config.js` 的 executables/platforms、`desktop-discovery.js`、插件 `AGENT_PREFS`/`BARE_COMMANDS`、`prefs.js`、`preferences.xhtml`，必要时 `normalize.js`。

## 6. 配置与数据位置

- Runtime 环境变量：`ZOTAGENT_TOKEN|HOST|PORT|CWD|WIN_CWD|WSL_DISTRO|SHELL|DATA_DIR|PTY_CLAIM_MS`，`ZOTAGENT_{CODEX,CLAUDE,OPENCODE,DSH}[_PLATFORM]`。也支持 `--token/--host/--port`。未给 token 时随机生成并打印到 stderr。
- 数据目录 `~/.local/share/zotero-full-agent/`：`sessions.json`、`opencode-models.json`、`tmp/`（截图，请求结束删除）、`figures/<sha256>/`（图表缓存：`index.json` + 图片，不会自动清理）。
- Agent 工作目录：`zotagent-figures/<文献 key>_<标题>/`，带图提问时写入，供 Agent 复用。
- 版面模型：`runtime/models/doclayout-yolo-docstructbench-q8-6c25a56c.onnx`（19 MB，普通 git 文件，未用 LFS）；常量在 `figures/detect.js`。
- 插件偏好 `extensions.zotagent.*`：`runtimeEndpoint`、`runtimeToken`、`runtimeHost`（auto/wsl）、`runtimeNodePath`、`runtimeScriptPath`、`<agent>Path{Windows,WSL}`、`<agent>Platform`、`opencodeModel`、`defaultAgent`、`autoSaveNotes`、`autoInsertAtCursor`、`shortcut`、`archive*`（命名/排序）。
- 路径按系统分别保存；空值或裸命令名表示自动检测；“auto” 平台先本机后另一系统，手动路径会锁定系统。

## 7. 设计约束（改代码前先看）

- **跨系统**：Windows Runtime 通过 `wsl.exe -d <distro> --exec bash -l -c` 调 WSL Agent（会 source nvm）；WSL Runtime 通过 interop 直接执行 Windows exe，环境变量经 `WSLENV` 转发；`.cmd` shim 尽量经 `npmEntry` 解析为真实 exe/js，避免 cmd 重新解析参数。
- **安全**：仅监听 127.0.0.1；token 常量时间比较；请求体 4 MiB；shell 参数全部转义；env 变量名白名单正则；DSH 启动输出不记录；runtime.zip 解压拒绝 `..`、`\`、`:`。
- **不自动审批**：结构化模式下所有权限请求都拒绝或提示去原生界面。
- **会话互斥**：同一 Agent 同一 nativeSessionID 不允许同时在运行请求和 PTY 中打开；PTY 恢复列表会锁住整个 Agent。
- **归档与会话分离**：Zotero 子笔记是研究记录，Agent 原生会话由 CLI 自己管理，二者互不回灌；归档不调用模型。
- **全文不截断**：只受 4 MiB 请求体限制，超限报错。多图提问也受这个限制，所以图表长边限制在 1600 px、照片类图用 JPEG。
- **许可证**：自 0.8.0 起为 AGPL-3.0-or-later，因为 `runtime/src/figures/` 移植自 zotero-figure，且内置 MuPDF 与 DocLayout-YOLO（都是 AGPL）。把这些代码用到别的项目里，那个项目也要遵守 AGPL。第三方组件见 `NOTICE`。
- **样式表缓存**：Zotero 按网址缓存 `chrome://` 样式表，更新插件后不重启会沿用旧 CSS。`MainWindowController.mount` 给样式表网址加版本参数，图表缩略图和行的关键尺寸也写在元素上，不只依赖 CSS。改界面时同样要考虑这一点。
- 用户可见错误信息为中文，代码与注释为英文。

## 8. 常用命令

```bash
npm ci                # 依赖：node-pty, @xterm/xterm, mupdf, onnxruntime-web；dev: linkedom
npm test              # node --test
npm run runtime       # 直接启动 Runtime
npm run build         # dist/zotagent-<version>.xpi
npm run verify        # 校验 XPI 与源码一致
npm run update-manifest -- vX.Y.Z
```

## 9. 相关文档

`CHANGELOG.md`（版本改动）、`docs/VERSION-HISTORY.md`（发布与推送记录，pre-push 钩子自动重写，不单独提交）、`docs/LOCAL-STATUS.md`（本地验证状态）、`NOTICE`（第三方组件与许可证）。

发布流程：改 `package.json` 与 `plugin/manifest.json` 版本 → `npm test` / `build` / `verify` → 提交（实现和测试分开）→ 打 `vX.Y.Z` 标签并推送 → `gh release create` 上传 XPI → `update-feed.yml` 工作流自动把 `update.json` 指向新版并提交到 `main`，发布后要拉回本地。
