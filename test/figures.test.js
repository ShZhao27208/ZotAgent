import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildAnnotationCandidates, mapLayoutElementsToPdf, pageMayContainFigures } from '../runtime/src/figures/layout.js';
import { decodeDetections, nonMaxSuppression, pixelsToTensor, MODEL_SIZE } from '../runtime/src/figures/detect.js';
import { fixture } from './helpers/plugin-fixture.js';
import { createAdapters } from '../runtime/src/adapters/index.js';

const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const chars = (text, rect) => [...text].map((c, i) => ({ c, rect: [rect[0] + i * 4, rect[1], rect[0] + i * 4 + 4, rect[3]] }));

test('figures pair with the caption below and tables with the caption above', () => {
  // A 600 x 800 page; xyxy are normalized top-left detector coordinates, and
  // chars use bottom-left PDF coordinates (figure caption at y 440-464,
  // table caption at y 384-400).
  const page = { pageIndex: 2, width: 600, height: 800, viewBox: [0, 0, 600, 800],
    chars: [...chars('Fig. 3 Results', [60, 448, 0, 456]), ...chars('Table 2 Values', [60, 388, 0, 396])],
    elements: [
      { type: 'figure', xyxy: [0.1, 0.1, 0.9, 0.42] }, { type: 'figure_caption', xyxy: [0.1, 0.42, 0.6, 0.45] },
      { type: 'table_caption', xyxy: [0.1, 0.5, 0.6, 0.52] }, { type: 'table', xyxy: [0.1, 0.52, 0.9, 0.8] },
      { type: 'figure', xyxy: [0.1, 0.9, 0.3, 0.95] },
    ] };
  const candidates = buildAnnotationCandidates(page);
  assert.deepEqual(candidates.map(c => c.tag).sort(), ['Figure 3', 'Table 2']);
  const figure = candidates.find(c => c.tag === 'Figure 3');
  assert.equal(figure.comment, 'Fig. 3 Results');
  assert.equal(figure.pageIndex, 2);
  assert.ok(figure.rect[1] < figure.rect[3], 'PDF rects keep a bottom-left origin');
  assert.ok(!candidates.some(c => c.rect[3] < 100), 'a figure without a caption is dropped');
});

test('formulae are kept with or without an equation number', () => {
  const page = { pageIndex: 0, width: 600, height: 800, viewBox: [0, 0, 600, 800], chars: chars('(4)', [520, 600, 540, 612]),
    elements: [{ type: 'isolate_formula', xyxy: [0.2, 0.22, 0.8, 0.26] }, { type: 'formula_caption', xyxy: [0.86, 0.23, 0.91, 0.25] },
      { type: 'isolate_formula', xyxy: [0.2, 0.5, 0.8, 0.54] }] };
  assert.deepEqual(buildAnnotationCandidates(page).map(c => c.tag), ['Formula 4', 'Formula']);
});

test('page hints skip text-only pages but keep image-only pages', () => {
  assert.equal(pageMayContainFigures(chars('Plain introduction text only', [0, 0, 1, 1])), false);
  assert.equal(pageMayContainFigures(chars('如图 2 所示', [0, 0, 1, 1])), true);
  assert.equal(pageMayContainFigures([]), true);
});

test('detector boxes map through rotation and crop offsets', () => {
  // A page rotated 90 degrees: page space x maps to PDF y.
  const geometry = { pageBounds: [0, 0, 800, 600], pageToPdf: [0, 1, 1, 0, 0, 0], viewBox: [0, 0, 600, 800] };
  const [element] = mapLayoutElementsToPdf([{ type: 'figure', xyxy: [0, 0, 0.5, 0.5] }], geometry);
  assert.deepEqual(element.xyxy, [0, 0.5, 0.5, 1]);
});

test('decoding applies class thresholds and NMS keeps the best overlapping box', () => {
  const anchors = 3, classes = 10, data = new Float32Array((4 + classes) * anchors);
  const set = (anchor, box, classID, score) => {
    box.forEach((value, offset) => { data[anchor + offset * anchors] = value; });
    data[anchor + (4 + classID) * anchors] = score;
  };
  set(0, [320, 320, 200, 200], 3, 0.9);
  set(1, [322, 322, 200, 200], 3, 0.6);
  set(2, [100, 100, 50, 50], 2, 0.4); // "abandon" is never relevant
  const results = nonMaxSuppression(decodeDetections(data, [1, 4 + classes, anchors]));
  assert.equal(results.length, 1);
  assert.equal(results[0].type, 'figure');
  assert.deepEqual(results[0].xyxy, [0.3438, 0.3438, 0.6563, 0.6563]);
  const tensor = pixelsToTensor(new Uint8ClampedArray([255, 0, 51]), 1, 1, 3, 3);
  assert.deepEqual([tensor[0], tensor[MODEL_SIZE ** 2], tensor[2 * MODEL_SIZE ** 2]].map(v => +v.toFixed(2)), [1, 0, 0.2]);
});

async function startRuntime(t) {
  const directory = await mkdtemp(join(tmpdir(), 'zotagent-figures-'));
  const child = spawn(process.execPath, ['runtime/src/index.js', '--port', '0', '--token', 'figure-token'], {
    env: { ...process.env, ZOTAGENT_DATA_DIR: directory }, stdio: ['ignore', 'ignore', 'pipe'] });
  t.after(async () => { child.kill('SIGTERM'); await rm(directory, { recursive: true, force: true }); });
  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('startup timeout')), 5000); let text = '';
    child.stderr.on('data', chunk => { text += chunk; const match = text.match(/127\.0\.0\.1:(\d+)/); if (match) { clearTimeout(timer); resolve(match[1]); } });
  });
  const extract = async pdfPath => {
    const response = await fetch(`http://127.0.0.1:${port}/v1/figures/extract`, { method: 'POST',
      headers: { authorization: 'Bearer figure-token', 'content-type': 'application/json' }, body: JSON.stringify({ pdfPath }) });
    return { status: response.status, events: (await response.text()).trim().split('\n').map(JSON.parse) };
  };
  return { directory, extract };
}

test('Runtime extracts a captioned figure from a real PDF and serves it from cache', { timeout: 120000 }, async t => {
  const { directory, extract } = await startRuntime(t);
  const pdfPath = new URL('./fixtures/figure-sample.pdf', import.meta.url).pathname;
  const first = await extract(pdfPath);
  assert.equal(first.status, 200);
  const items = first.events.filter(e => e.type === 'figures.item');
  assert.equal(items.length, 1);
  const [{ figure }] = items;
  assert.equal(figure.tag, 'Figure 1');
  assert.equal(figure.kind, 'figure');
  assert.equal(figure.pageLabel, '1');
  assert.match(figure.comment, /^Fig\. 1 \| Bar chart/);
  assert.match(figure.image, /^data:image\/png;base64,iVBOR/);
  assert.ok(Math.max(figure.width, figure.height) <= 1600);
  assert.deepEqual(first.events.at(-1), { type: 'figures.completed', cached: false, count: 1 });
  assert.ok(first.events.some(e => e.type === 'figures.progress' && e.page === 1 && e.pageCount === 1));

  const second = await extract(pdfPath);
  assert.deepEqual(second.events.at(-1), { type: 'figures.completed', cached: true, count: 1 });
  assert.equal(second.events.find(e => e.type === 'figures.item').figure.image, figure.image);
  const cacheEntries = await readdir(join(directory, 'figures'));
  assert.equal(cacheEntries.length, 1, 'no staging directory is left behind');
});

test('Runtime rejects missing or empty PDF paths for extraction', async t => {
  const { extract } = await startRuntime(t);
  const missing = await extract('/zotagent-no-such-file.pdf');
  assert.equal(missing.status, 404);
  assert.equal((await extract('')).status, 400);
});

const FIGURES = [
  { id: 'p3-1', tag: 'Figure 2', kind: 'figure', pageIndex: 2, pageLabel: '3', comment: 'Fig. 2 Results.', width: 800, height: 600, image: 'data:image/jpeg;base64,aaaa' },
  { id: 'p4-2', tag: 'Table 1', kind: 'table', pageIndex: 3, pageLabel: '4', comment: 'Table 1 Values.', width: 900, height: 300, image: 'data:image/png;base64,bbbb' },
  { id: 'p5-3', tag: 'Formula 3', kind: 'formula', pageIndex: 4, pageLabel: '5', comment: '', width: 500, height: 80, image: 'data:image/png;base64,cccc' },
];

async function extractedDialog() {
  const f = fixture(), paper = await f.paper();
  const attachment = new f.Zotero.Item('attachment'); await attachment.save();
  attachment.getFilePathAsync = async () => '/papers/a.pdf';
  paper.attachments = [attachment.id];
  const dialog = f.dialog(paper);
  dialog.updateContext(paper);
  let requested;
  dialog.runtime.extractFigures = async (pdfPath, onEvent) => {
    requested = pdfPath;
    onEvent({ type: 'figures.progress', page: 1, pageCount: 5 });
    for (const figure of FIGURES) onEvent({ type: 'figures.item', figure });
    return { type: 'figures.completed', cached: false, count: FIGURES.length };
  };
  let sent;
  dialog.runtime.run = async (payload, onEvent) => {
    sent = payload;
    onEvent({ requestID: payload.requestID, windowID: payload.windowID, type: 'message.delta', data: { text: 'answer' } });
    return { status: 'completed', endedAt: Date.now(), error: '' };
  };
  await dialog.extractFigures();
  const thumbs = [...dialog.element.querySelectorAll('.zotagent-figure-thumb')];
  const ask = async question => { dialog.promptInput.value = question; await dialog.send(); await f.archive.drain(); return sent; };
  return { f, paper, dialog, thumbs, ask, requested: () => requested };
}

const tabs = dialog => Object.fromEntries([...dialog.figureStrip.querySelectorAll('.zotagent-figure-tab')].map(tab => [tab.dataset.kind, tab]));
const visible = thumbs => thumbs.filter(thumb => !thumb.hidden).map(thumb => thumb.dataset.kind);

test('extracted figures form one row above the PDF selection', async () => {
  const { dialog, thumbs, requested } = await extractedDialog();
  assert.equal(requested(), '/papers/a.pdf');
  assert.equal(dialog.figureStrip.parentNode, dialog.selectionBox);
  const order = [...dialog.selectionBox.children];
  assert.ok(order.indexOf(dialog.figureStrip) < order.indexOf(dialog.selectionInput), 'the row sits above the selection text');
  assert.equal(dialog.figureStrip.style.display, '');
  assert.equal(dialog.figureList.querySelectorAll('.zotagent-figure-thumb').length, 3);
  assert.equal(thumbs.length, 3);
  const image = dialog.figureList.querySelector('img');
  assert.equal(image.getAttribute('src'), FIGURES[0].image, 'thumbnails show the extracted image');
  // Sizes are inline so a stale or missing stylesheet cannot show full-size images.
  assert.equal(image.getAttribute('width'), '88');
  assert.equal(image.getAttribute('height'), '78');
  assert.equal(image.style.width, '88px');
  assert.equal(image.style.height, '78px');
  assert.equal(thumbs[0].style.width, '96px');
  assert.equal(thumbs[0].style.height, '104px');
  assert.equal(dialog.figureList.style.flexDirection, 'row');
  assert.equal(dialog.figureList.style.overflowX, 'auto');
  assert.equal(dialog.figureList.style.height, '112px');
  assert.equal(dialog.figureList.parentNode.style.display, 'flex', 'scroll buttons sit beside the row, not above it');
  assert.equal(thumbs[0].style.display, '', 'display stays with CSS so category filtering can hide thumbnails');
  assert.ok(!dialog.element.classList.contains('has-figures'), 'the dialog keeps its single-column layout');
  assert.match(dialog.statusElement.textContent, /已找到 3 个图表/);
});

test('figures are grouped by kind with counted tabs', async () => {
  const { dialog, thumbs } = await extractedDialog();
  const tab = tabs(dialog);
  assert.deepEqual(Object.keys(tab), ['all', 'figure', 'table', 'formula']);
  assert.deepEqual(Object.values(tab).map(t => t.textContent), ['全部 3', '图 1', '表 1', '公式 1']);
  assert.ok(tab.all.classList.contains('is-active'));
  tab.table.click();
  assert.deepEqual(visible(thumbs), ['table']);
  assert.ok(tab.table.classList.contains('is-active'));
  thumbs[0].click();
  assert.equal(dialog.selectedFigures().length, 1, 'a hidden thumbnail is not clickable by the user, so nothing changes visibly');
  tab.all.click();
  assert.deepEqual(visible(thumbs), ['figure', 'table', 'formula']);
});

test('selection across tabs is kept and sent together', async () => {
  const { dialog, thumbs, ask } = await extractedDialog();
  const tab = tabs(dialog);
  tab.figure.click(); thumbs[0].click();
  tab.formula.click(); thumbs[2].click();
  assert.equal(dialog.figureCount.textContent, '已选 2');
  const sent = await ask('compare');
  assert.deepEqual([...sent.images], [FIGURES[0].image, FIGURES[2].image]);
  assert.match(sent.prompt, /图像 1：Figure 2（第 3 页）\n图注：Fig\. 2 Results\./);
  assert.match(sent.prompt, /图像 2：Formula 3（第 5 页）/);
});

test('one click selects one figure; a second click deselects it', async () => {
  const { dialog, thumbs, ask } = await extractedDialog();
  thumbs[1].click();
  assert.ok(thumbs[1].classList.contains('is-selected'));
  assert.equal(thumbs[1].getAttribute('aria-pressed'), 'true');
  let sent = await ask('single');
  assert.deepEqual([...sent.images], [FIGURES[1].image]);
  thumbs[1].click();
  assert.ok(!thumbs[1].classList.contains('is-selected'));
  sent = await ask('none');
  assert.deepEqual([...sent.images], []);
});

test('scroll buttons move the row and disable at either end', async () => {
  const { dialog } = await extractedDialog();
  const list = dialog.figureList;
  let left = 0;
  Object.defineProperty(list, 'scrollWidth', { value: 900, configurable: true });
  Object.defineProperty(list, 'clientWidth', { value: 300, configurable: true });
  Object.defineProperty(list, 'scrollLeft', { get: () => left, set: value => { left = Math.max(0, Math.min(600, value)); }, configurable: true });
  list.scrollBy = undefined;
  dialog.updateFigureScroll();
  assert.equal(dialog.figurePrev.disabled, true);
  assert.equal(dialog.figureNext.disabled, false);
  dialog.figureNext.click();
  assert.equal(left, 240);
  assert.equal(dialog.figurePrev.disabled, false);
  dialog.figureNext.click(); dialog.figureNext.click();
  assert.equal(left, 600);
  assert.equal(dialog.figureNext.disabled, true);
  dialog.figurePrev.click();
  assert.equal(left, 360);
  const wheel = new (dialog.doc.defaultView.Event)('wheel', { cancelable: true });
  Object.assign(wheel, { deltaX: 0, deltaY: 120 });
  list.dispatchEvent(wheel);
  assert.equal(left, 480, 'a vertical wheel scrolls the row sideways');
});

test('a screenshot is sent first, before the selected figures', async () => {
  const { dialog, thumbs, ask } = await extractedDialog();
  dialog.capturedImage = 'data:image/png;base64,shot';
  thumbs[1].click();
  const sent = await ask('q');
  assert.deepEqual([...sent.images], ['data:image/png;base64,shot', FIGURES[1].image]);
  assert.deepEqual(JSON.parse(JSON.stringify(sent.figures)), [{ imageIndex: 1, tag: 'Table 1', pageLabel: '4' }]);
  assert.match(sent.prompt, /图像 1：用户框选的 PDF 区域截图\n图像 2：Table 1（第 4 页）/);
});

test('selected figures are named for the Agent to save under the paper', async () => {
  const { paper, dialog, thumbs, ask } = await extractedDialog();
  thumbs[0].click(); thumbs[2].click();
  const sent = await ask('make slides');
  assert.equal(sent.figureFolder, `${paper.key}_Paper A`);
  assert.deepEqual(JSON.parse(JSON.stringify(sent.figures)), [
    { imageIndex: 0, tag: 'Figure 2', pageLabel: '3' },
    { imageIndex: 1, tag: 'Formula 3', pageLabel: '5' },
  ]);
  dialog.clearFigureSelection();
  const plain = await ask('no figures');
  assert.equal(plain.figures, undefined);
});

test('clear, close and paper switch reset the row', async () => {
  const { f, dialog, thumbs, ask } = await extractedDialog();
  thumbs[0].click(); thumbs[1].click();
  await ask('first');
  assert.equal(dialog.selectedFigures().length, 2, 'follow-up questions can reuse the same figures');
  dialog.figureStrip.querySelector('.zotagent-figure-toolbar .zotagent-small-button').click();
  assert.equal(dialog.selectedFigures().length, 0);
  thumbs[2].click();
  [...dialog.element.querySelectorAll('button')].find(b => b.textContent === '清除').click();
  assert.equal(dialog.selectedFigures().length, 0, 'the selection 清除 button also clears figures');
  dialog.figureStrip.querySelector('.zotagent-figure-toolbar .zotagent-icon-button').click();
  assert.equal(dialog.figureStrip.style.display, 'none');
  assert.equal(dialog.figures.length, 0);
  await dialog.extractFigures();
  dialog.updateContext(await f.paper('other'));
  assert.equal(dialog.element.querySelectorAll('.zotagent-figure-thumb').length, 0, 'switching papers clears the row');
  assert.equal(dialog.figureStrip.style.display, 'none');
  await tick();
});

test('full-text Markdown places each figure before its caption', () => {
  const f = fixture();
  const text = 'Intro text.\nFig. 2 Results. More caption text\nbody\nTable 1 Values. rows\nend';
  const figures = [
    { ...FIGURES[0], path: 'paper_images/01_Figure_2_p3.jpg' },
    { ...FIGURES[1], comment: 'Table  1\nValues. rows', path: 'paper_images/02_Table_1_p4.png' },
    { ...FIGURES[2], comment: '', path: 'paper_images/03_Formula 3_p5.png' },
  ];
  const output = f.Zotero.ZotAgent.archiveExport.insertFigures(text, figures);
  assert.equal(output, [
    'Intro text.',
    '![Figure 2（第 3 页）](paper_images/01_Figure_2_p3.jpg)',
    '',
    'Fig. 2 Results. More caption text',
    'body',
    '![Table 1（第 4 页）](paper_images/02_Table_1_p4.png)',
    '',
    'Table 1 Values. rows',
    'end',
    '',
    '## 图表',
    '',
    '![Formula 3（第 5 页）](paper_images/03_Formula%203_p5.png)',
  ].join('\n'));
});

test('PDF text export writes extracted figures beside the Markdown', async () => {
  const { mkdtemp, readFile, readdir, rm, writeFile } = await import('node:fs/promises');
  const path = await import('node:path');
  const fs = await import('node:fs');
  const { f, dialog } = await extractedDialog();
  const dir = await mkdtemp(join(tmpdir(), 'zotagent-export-'));
  try {
    f.Zotero.PDFWorker.getFullText = async () => ({ text: 'Intro.\nFig. 2 Results. caption\nTable 1 Values.\nend' });
    class File {
      constructor(p) { this.path = p; }
      get leafName() { return path.basename(this.path); }
      get parent() { return new File(path.dirname(this.path)); }
      clone() { return new File(this.path); } append(name) { this.path = path.join(this.path, name); }
      exists() { return fs.existsSync(this.path); } remove() { fs.rmSync(this.path, { recursive: true }); }
      create() { fs.mkdirSync(this.path); }
      createUnique() { fs.closeSync(fs.openSync(this.path, 'wx')); }
    }
    f.context.Components = { interfaces: { nsIFile: { NORMAL_FILE_TYPE: 0, DIRECTORY_TYPE: 1 } } };
    f.context.IOUtils = { write: (file, bytes) => writeFile(file, bytes) };
    f.window.atob = atob;
    f.Zotero.File = { pathToFile: p => new File(p), getValidFileName: s => s, putContentsAsync: (file, text) => writeFile(file.path, text) };
    const result = await dialog.exportPDFTexts([dialog.context], dir);
    assert.equal(result.failed.length, 0, result.failed.join());
    const markdown = await readFile(result.saved[0], 'utf8');
    assert.match(markdown, /Intro\.\n!\[Figure 2（第 3 页）\]\(Paper%20A_images\/01_Figure_2_p3\.jpg\)\n\nFig\. 2 Results/);
    assert.match(markdown, /!\[Table 1（第 4 页）\]\(Paper%20A_images\/02_Table_1_p4\.png\)\n\nTable 1 Values/);
    assert.match(markdown, /## 图表\n\n!\[Formula 3（第 5 页）\]/);
    assert.deepEqual((await readdir(join(dir, 'Paper A_images'))).sort(), ['01_Figure_2_p3.jpg', '02_Table_1_p4.png', '03_Formula_3_p5.png']);
    assert.deepEqual([...await readFile(join(dir, 'Paper A_images', '01_Figure_2_p3.jpg'))], [...Buffer.from('aaaa', 'base64')]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('Runtime saves selected figures into the working directory for the Agent', { timeout: 30000 }, async t => {
  const { mkdtemp: makeTemp, writeFile, readFile, readdir, rm: remove } = await import('node:fs/promises');
  const directory = await makeTemp(join(tmpdir(), 'zotagent-ppt-'));
  const agent = join(directory, 'fake-codex');
  await writeFile(agent, `#!${process.execPath}\nlet input='';process.stdin.on('data',c=>input+=c);process.stdin.on('end',()=>console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:input}})));\n`, { mode: 0o755 });
  const child = spawn(process.execPath, ['runtime/src/index.js', '--port', '0', '--token', 'ppt-token'], {
    env: { ...process.env, ZOTAGENT_DATA_DIR: join(directory, 'data'), ZOTAGENT_CODEX: agent, ZOTAGENT_CODEX_PLATFORM: process.platform === 'win32' ? 'windows' : 'wsl' },
    stdio: ['ignore', 'ignore', 'pipe'] });
  t.after(async () => { child.kill('SIGTERM'); await remove(directory, { recursive: true, force: true }); });
  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('startup timeout')), 5000); let text = '';
    child.stderr.on('data', chunk => { text += chunk; const match = text.match(/127\.0\.0\.1:(\d+)/); if (match) { clearTimeout(timer); resolve(match[1]); } });
  });
  const png = Buffer.from('iVBORw0KGgo=', 'base64').toString('base64');
  const run = body => fetch(`http://127.0.0.1:${port}/v1/run`, { method: 'POST',
    headers: { authorization: 'Bearer ppt-token', 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const response = await run({ agent: 'codex', cwd: directory, prompt: 'make slides',
    images: [`data:image/png;base64,${png}`, `data:image/jpeg;base64,${png}`],
    figureFolder: 'KEY_A/../../etc: Paper', figures: [{ imageIndex: 0, tag: 'Figure 1', pageLabel: '2' }, { imageIndex: 1, tag: 'Figure 1', pageLabel: '2' }] });
  const events = (await response.text()).trim().split('\n').map(JSON.parse);
  const saved = events.find(e => e.type === 'figures.saved');
  assert.deepEqual(saved.data.paths, ['zotagent-figures/KEY_A_etc_Paper/Figure_1_p2.png', 'zotagent-figures/KEY_A_etc_Paper/Figure_1_p2_2.jpg']);
  assert.deepEqual((await readdir(join(directory, 'zotagent-figures', 'KEY_A_etc_Paper'))).sort(), ['Figure_1_p2.png', 'Figure_1_p2_2.jpg']);
  assert.deepEqual([...await readFile(join(directory, 'zotagent-figures', 'KEY_A_etc_Paper', 'Figure_1_p2.png'))], [...Buffer.from(png, 'base64')]);
  const answer = events.filter(e => e.type === 'message.delta').map(e => e.data.text).join('');
  assert.match(answer, /## 图表文件[\s\S]*- zotagent-figures\/KEY_A_etc_Paper\/Figure_1_p2\.png/);
  const invalid = await run({ agent: 'codex', cwd: directory, prompt: 'q', images: [], figures: [{ imageIndex: 0 }] });
  assert.equal(invalid.status, 400);
});

test('Runtime adapters receive every image', () => {
  const images = ['data:image/png;base64,aGVsbG8=', 'data:image/jpeg;base64,d29ybGQ='];
  const request = { prompt: 'Q', cwd: '/project', files: [], images };
  const adapters = createAdapters({ 'claude-code': 'claude', dsh: 'dsh' });
  const claude = JSON.parse(adapters['claude-code'].buildInvocation(request).stdin).message.content;
  assert.deepEqual(claude.slice(1).map(block => block.source.media_type), ['image/png', 'image/jpeg']);
  const dsh = adapters.dsh.buildInvocation(request).acp.prompt;
  assert.deepEqual(dsh.slice(1).map(block => block.mimeType), ['image/png', 'image/jpeg']);
});
