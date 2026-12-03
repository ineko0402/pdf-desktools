import { getDocument, GlobalWorkerOptions } from 'pdfjs-dist';
import { createStampFont, defaultStampColor, documentProperties, isShape, normalizeAngle, removeDocumentMetadata } from './pdf.mjs';
import { composePdf, inputPdf, movePage, placePreset, presetStamps, sourcePageCount } from './project.mjs';

import { stampLayer } from './stamp-layer.mjs';
import { addTextLayer, readerPage } from './reader.mjs';

import { rasterPublicCopy } from './public-copy.mjs';
import { findText, hitRange } from './search.mjs';
import { loadRecentFiles, recordRecentFiles, renameRecentFile, saveRecentFiles } from './recent-files.mjs';
import { clearPositions, getPosition, loadSettings, pdfKey, savePosition, saveSettings } from './view-settings.mjs';

GlobalWorkerOptions.workerSrc = './pdf.worker.mjs';
const ui = Object.fromEntries([...document.querySelectorAll('[id]')]
  .map(element => [element.id.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase()), element]));
const svgNamespace = 'http://www.w3.org/2000/svg';
function icon(name) {
  const svg = document.createElementNS(svgNamespace, 'svg');
  svg.classList.add('ui-icon');
  svg.setAttribute('aria-hidden', 'true');
  const shape = document.createElementNS(svgNamespace, 'use');
  shape.setAttribute('href', `#icon-${name}`);
  svg.append(shape);
  return svg;
}

let contextTarget;
function dismissContext(refocus = false) {
  contextTarget?.classList.remove('context-target');
  if (refocus) contextTarget?.focus();
  contextTarget = undefined;
  ui.contextActions.hidden = true;
}

function bindContext(target, actions) {
  target.oncontextmenu = event => {
    if (busy || redactionMode || target.disabled) return;
    event.preventDefault();
    dismissContext();
    contextTarget = target;
    target.classList.add('context-target');
    ui.contextActions.replaceChildren();
    for (const [label, action] of actions()) {
      const button = document.createElement('button');
      button.textContent = label;
      button.setAttribute('role', 'menuitem');
      button.onclick = () => { dismissContext(true); action(); };
      ui.contextActions.append(button);
    }
    if (!ui.contextActions.children.length) return dismissContext();
    ui.contextActions.hidden = false;
    const rect = target.getBoundingClientRect();
    const x = event.clientX || rect.left;
    const y = event.clientY || rect.bottom;
    ui.contextActions.style.left = Math.max(4, Math.min(x, innerWidth - ui.contextActions.offsetWidth - 4)) + 'px';
    ui.contextActions.style.top = Math.max(4, Math.min(y, innerHeight - ui.contextActions.offsetHeight - 4)) + 'px';
    ui.contextActions.firstElementChild.focus();
  };
}
document.addEventListener('pointerdown', event => {
  if (!ui.contextActions.contains(event.target)) dismissContext();
});
window.addEventListener('resize', () => dismissContext());
ui.contextActions.onkeydown = event => {
  const choices = [...ui.contextActions.children];
  if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
    event.preventDefault();
    const index = choices.indexOf(document.activeElement);
    choices[(index + (event.key === 'ArrowDown' ? 1 : -1) + choices.length) % choices.length].focus();
  } else if (event.key === 'Escape' || event.key === 'Tab') {
    event.preventDefault();
    dismissContext(true);
  }
};

const labels = { check: 'チェックマーク', fax: 'FAX番号', note: '定型文', line: '線', arrow: '矢印', rectangle: '四角', highlight: 'ハイライト' };
const examples = { check: '', fax: 'FAX 000-0000-0000', note: '営業所の皆さまへ\n月次資料をご確認ください。\n確認後、ご返信をお願いします。' };
let viewport;
let outputBytes;
const sourceTasks = new Map();
const previewFonts = new Map();
const thumbnailRows = new Map();
let readerObserver;
let activeTab = 'view';
let panelStateBeforeReading;
let filesWidth = 235;
let sources = new Map();
let presets = [];
const exportSelection = new Set();
let edits = [];
let pageIndex = 0;
let selected;
let placing = false;
let busy = false;
let drag;
const fontRequests = new Map();
const host = window.chrome?.webview;
const requests = new Map();
let draggedPage;
let viewSettings = loadSettings();
const savedLocations = new Map();
const systemTheme = matchMedia('(prefers-color-scheme: dark)');
function applyTheme() {
  document.documentElement.dataset.theme = viewSettings.theme === 'system'
    ? (systemTheme.matches ? 'dark' : 'light') : viewSettings.theme;
}
systemTheme.addEventListener('change', applyTheme);
applyTheme();
const undoStack = [];
const redoStack = [];
let savedOrder = [];
const savedDocuments = new Map();
let announcedDirty = false;
let searchHits = [];
let searchedDocument;
let matchIndex = -1;
let activeMatchToReveal;
const mountedText = new Map();
const outlines = new Map();
let outlineGeneration = 0;
let positionTimer;
let positionGeneration = 0;
ui.zoom.value = viewSettings.zoom;

let selectionMode;
let pageEdit;
let pendingSource;
let comparisonIsNew = false;
const redactions = new Map();
let redactionMode = false;
let redactionDrag;
let savingPublicCopy = false;
let privacyOwner;
const owner = page => page?.documentId ?? page?.sourceId;
const current = () => edits[pageIndex];
const status = message => { ui.status.textContent = message; };

function showError(message) {
  ui.errorPanel.hidden = false;
  ui.errorMessage.textContent = message;
}

function clearError() {
  ui.errorMessage.textContent = '';
  ui.errorPanel.hidden = true;
}

function fieldError(field, message = '') {
  const input = ui[field];
  const feedback = ui[field + 'Error'];
  input.setAttribute('aria-invalid', String(Boolean(message)));
  feedback.textContent = message;
  feedback.hidden = !message;
}

ui.dismissError.onclick = clearError;
ui.filename.oninput = () => fieldError('filename');
ui.presetName.oninput = () => fieldError('presetName');

function refreshControls() {
  for (const name of ['save', 'print', 'zoom', 'rotate', 'kind', 'size', 'add', 'stamps',
    'rotateFile', 'rotation', 'mergeSave', 'startInsert', 'startReplace', 'startDelete', 'filename', 'color', 'export', 'extract', 'split', 'reading', 'query', 'find', 'searchScope', 'imageFormat', 'imageScope']) {
    ui[name].disabled = busy || !current();
  }
  ui.openFiles.disabled = ui.railOpen.disabled = ui.emptyOpen.disabled = ui.open.disabled = busy || redactionMode;
  ui.fitWidth.disabled = ui.fitPage.disabled = busy || !current() || redactionMode;
  ui.fitWidth.setAttribute('aria-pressed', String(ui.zoom.value === 'fit'));
  ui.fitPage.setAttribute('aria-pressed', String(ui.zoom.value === 'whole'));
  ui.railRecent.disabled = ui.emptyRecent.disabled = ui.recentOpen.disabled = !host || busy || redactionMode;
  ui.pageForm.hidden = !current();
  ui.privacyBack.disabled = busy || redactionMode;
  ui.undo.disabled = busy || !undoStack.length || Boolean(pageEdit);
  ui.redo.disabled = busy || !redoStack.length || Boolean(pageEdit);
  ui.pageNumber.disabled = busy || !current();
  for (const button of ui.pageForm.querySelectorAll('button')) {
    const step = button.dataset.jump;
    button.disabled = busy || !current() || (['first', 'previous'].includes(step) && pageIndex === 0)
      || (['last', 'next'].includes(step) && pageIndex === edits.length - 1);
  }
  ui.openSearch.disabled = !current();
  ui.viewMode.disabled = ui.settingsOpen.disabled = redactionMode;
  ui.pageTotal.textContent = edits.length ? `/ ${edits.length}` : '';
  const checked = edits.filter(page => exportSelection.has(page.id)).length;
  if (pageEdit) for (const name of ['rotate', 'up', 'down', 'duplicate', 'moveTarget']) ui[name].disabled = true;
  ui.rotateFile.disabled = busy || Boolean(pageEdit) || !edits.some(page => owner(page) === owner(current()));
  ui.rotateChecked.disabled = ui.moveChecked.disabled = busy || Boolean(pageEdit) || !checked;
  ui.exclude.disabled = busy || Boolean(pageEdit) || !checked || checked === edits.length;
  ui.duplicate.disabled = busy || Boolean(pageEdit) || !current();
  ui.moveTarget.disabled = busy || Boolean(pageEdit) || !current();
  ui.moveTarget.max = edits.length + 1;
  ui.previousMatch.disabled = ui.nextMatch.disabled = busy || !searchHits.length;
  ui.matchCount.textContent = searchHits.length ? `${matchIndex + 1} / ${searchHits.length}` : '';
  ui.add.disabled = busy || !current() || ui.reading.checked;
  ui.applyPreset.disabled = busy || !current() || ui.reading.checked || !ui.presets.value;
  const shape = isShape(ui.kind.value);
  ui.font.disabled = busy || !current() || ui.kind.value === 'check' || shape;
  ui.shapeSize.hidden = !shape;
  ui.fontSizeRow.hidden = shape;
  ui.shapeHeightRow.hidden = !['rectangle', 'highlight'].includes(ui.kind.value);
  ui.stampOpacity.disabled = ui.shapeWidth.disabled = ui.shapeHeight.disabled = busy || !current();
  ui.bringFront.disabled = ui.sendBack.disabled = busy || !selected || current()?.stamps.length < 2;
  ui.privacyOpen.disabled = busy || !current() || redactionMode;
  if (redactionMode) {
    ui.pages.inert = ui.files.inert = ui.documentTabs.inert = ui.pageForm.inert = ui.tools.inert = true;
    ui.openFiles.disabled = ui.open.disabled = ui.openSearch.disabled = true;
  } else {
    ui.files.inert = ui.documentTabs.inert = ui.pageForm.inert = ui.tools.inert = false;
  }
  ui.rename.disabled = busy || !sources.get(owner(current()))?.renameable;
  ui.up.disabled = busy || Boolean(pageEdit) || !current() || pageIndex === 0;
  ui.down.disabled = busy || Boolean(pageEdit) || !current() || pageIndex >= edits.length - 1;
  ui.savePreset.disabled = busy || !current()?.stamps.length;
  ui.deletePreset.disabled = busy || !ui.presets.value;
  ui.pages.inert = busy;
  ui.copy.disabled = busy || !current() || ui.kind.value === 'check' || shape;
  ui.edit.disabled = ui.delete.disabled = busy || !selected;
  refreshScopeSummary();
  refreshPageEditControls();
  ui.sheet.classList.toggle('placing', placing);
}

function populateStamps() {
  ui.stamps.replaceChildren(new Option('選択なし', ''));
  current()?.stamps.forEach((stamp, index) => {
    ui.stamps.add(new Option(`${index + 1}. ${labels[stamp.kind]}`, stamp.id));
  });
  ui.stamps.value = selected?.id ?? '';
  drawMarkers();
}

function chooseStamp(stamp) {
  selected = stamp;
  placing = false;
  if (stamp) {
    ui.kind.value = stamp.kind;
    ui.copy.value = stamp.text;
    ui.font.value = stamp.font ?? 'sans';
    ui.color.value = stamp.color ?? defaultStampColor;
    ui.size.value = stamp.size ?? 18;
    ui.stampOpacity.value = Math.round((stamp.opacity ?? 1) * 100);
    ui.shapeWidth.value = stamp.width ?? 120;
    ui.shapeHeight.value = stamp.height ?? 24;
  }
  populateStamps();
  refreshControls();
}

function drawMarkers() {
  ui.markers.replaceChildren();
  if (!viewport) return;
  for (const stamp of current()?.stamps ?? []) {
    const [x, y] = viewport.convertToViewportPoint(stamp.x, stamp.y);
    const marker = document.createElement('button');
    marker.className = stamp === selected ? 'marker selected' : 'marker';
    marker.setAttribute('aria-label', labels[stamp.kind]);
    marker.style.left = `${x}px`;
    marker.style.top = `${y}px`;
    marker.onclick = () => chooseStamp(stamp);
    marker.onpointerdown = event => {
      if (busy || event.button !== 0) return;
      event.stopPropagation();
      const shape = [...ui.stampPreview.querySelectorAll('[data-stamp]')].find(node => node.dataset.stamp === stamp.id);
      drag = { stamp, marker, shape, pointer: event.pointerId, x: event.clientX, y: event.clientY };
      marker.setPointerCapture(event.pointerId);
    };
    ui.markers.append(marker);
  }
}

function loadPdf(data) {
  return getDocument({
    data: data.slice(),
    cMapUrl: './cmaps/',
    cMapPacked: true,
    standardFontDataUrl: './standard_fonts/',
    iccUrl: './iccs/',
    wasmUrl: './wasm/',
    enableXfa: false,
  });
}

async function sourcePage(edit, sourceMap = sources) {
  if (!sourceTasks.has(edit.sourceId)) {
    const task = loadPdf(sourceMap.get(edit.sourceId).data);
    sourceTasks.set(edit.sourceId, task);
    task.promise.catch(() => {
      sourceTasks.delete(edit.sourceId);
      task.destroy();
    });
  }
  const doc = await sourceTasks.get(edit.sourceId).promise;
  return doc.getPage(edit.sourceIndex + 1);
}

function pageView(page, edit, zoom = ui.zoom.value) {
  const rotation = normalizeAngle(page.rotate + edit.rotation);
  const natural = page.getViewport({ scale: 1, rotation });
  let scale = Number(zoom);
  if (zoom === 'fit' || zoom === 'whole') {
    scale = Math.max(0.01, (ui.preview.clientWidth - 42) / natural.width);
    if (zoom === 'whole') scale = Math.min(scale, Math.max(0.01, (ui.preview.clientHeight - 42) / natural.height));
  }
  return page.getViewport({ scale, rotation });
}

function previewFont(family) {
  if (!previewFonts.has(family)) {
    previewFonts.set(family, fontData(family).then(createStampFont).catch(error => {
      previewFonts.delete(family);
      throw error;
    }));
  }
  return previewFonts.get(family);
}

async function render(edit, sourceMap) {
  const page = await sourcePage(edit, sourceMap);
  const view = pageView(page, edit);
  const layer = await stampLayer(edit.stamps, view, previewFont);
  const canvas = document.createElement('canvas');
  canvas.id = 'canvas';
  const density = window.devicePixelRatio || 1;
  canvas.width = Math.ceil(view.width * density);
  canvas.height = Math.ceil(view.height * density);
  canvas.style.width = `${view.width}px`;
  canvas.style.height = `${view.height}px`;
  await page.render({ canvas, viewport: view, transform: [density, 0, 0, density, 0, 0] }).promise;
  mountedText.clear();
  ui.singleText.replaceChildren();
  ui.singleText.hidden = true;
  if (searchHits.some(hit => hit.pageId === edit.id) && !ui.reading.checked) {
    const content = document.createElement('div');
    const text = await addTextLayer(page, view, content);
    ui.singleText.replaceChildren(content);
    ui.singleText.hidden = false;
    mountedText.set(edit.id, text);
    updateHighlights();
  }
  ui.canvas.replaceWith(canvas);
  ui.canvas = canvas;
  ui.stampPreview.replaceChildren(layer);
  viewport = view;
  ui.sheet.hidden = ui.reading.checked;
  renderRedactions(edit.id);
}

function editedOutput() {
  outputBytes ??= composePdf(sources, edits, fontData).catch(error => {
    outputBytes = undefined;
    throw error;
  });
  return outputBytes;
}

async function operation(action, field) {
  if (busy) return;
  busy = true;
  clearError();
  if (field) fieldError(field);
  let failed = false;
  refreshControls();
  try {
    await action();
  } catch (error) {
    failed = true;
    showError(error.message);
    if (field) fieldError(field, error.message);
  } finally {
    busy = false;
    publishDirty();
    refreshControls();
    if (failed && field) ui[field].focus();
  }
}

function fontData(family) {
  if (!fontRequests.has(family)) {
    const filename = family === 'serif' ? 'NotoSerifJP.ttf' : 'NotoSansJP.ttf';
    const request = fetch(filename).then(response => {
      if (!response.ok) throw new Error('同梱フォントを読み込めませんでした。');
      return response.arrayBuffer();
    }).catch(error => {
      fontRequests.delete(family);
      throw error;
    });
    fontRequests.set(family, request);
  }
  return fontRequests.get(family);
}

function snapshot() {
  return { pages: edits.slice(), sources, activeId: current()?.id, stampId: selected?.id,
    checked: new Set(exportSelection) };
}

function documentNeedsSave(id, pages) {
  const saved = savedDocuments.get(id);
  return pages.some(page => redactions.has(page.id)) || !saved || saved.length !== pages.length ||
    pages.some((page, index) => saved[index] !== page);
}

function orderNeedsSave() {
  const currentIds = new Set(edits.map(page => page.id));
  const currentOwners = new Set(edits.map(owner));
  if (savedOrder.some(page => sources.has(owner(page)) && !currentOwners.has(owner(page)))) return true;

  // Compare the interleaving using pages that exist in both versions. Order
  // within a document is tracked by its own saved snapshot.
  const oldIds = new Set(savedOrder.map(page => page.id));
  const oldOrder = savedOrder.filter(page => currentIds.has(page.id)).map(owner);
  const newOrder = edits.filter(page => oldIds.has(page.id)).map(owner);
  return newOrder.some((id, index) => id !== oldOrder[index]);
}

function publishDirty() {
  const byDocument = new Map();
  for (const page of edits) {
    const id = owner(page);
    if (!byDocument.has(id)) byDocument.set(id, []);
    byDocument.get(id).push(page);
  }
  const dirty = orderNeedsSave() || [...byDocument].some(([id, pages]) => documentNeedsSave(id, pages));
  for (const tab of ui.documentTabs.querySelectorAll('[data-document-id]')) {
    const id = tab.dataset.documentId;
    const unsaved = documentNeedsSave(id, byDocument.get(id) ?? []);
    tab.querySelector('.document-unsaved').hidden = !unsaved;
    const button = tab.firstElementChild;
    const name = sources.get(id).name;
    button.setAttribute('aria-label', unsaved ? `${name}、未保存の変更あり` : name);
  }
  refreshSaveLocation();
  if (dirty === announcedDirty) return;
  announcedDirty = dirty;
  host?.postMessage({ action: 'dirty-state', dirty });
}

function recordEdit() {
  undoStack.push(snapshot());
  if (undoStack.length > 100) undoStack.shift();
  redoStack.length = 0;
}

function resetHistory() {
  undoStack.length = redoStack.length = 0;
}

async function replayHistory(from, to) {
  const next = from.at(-1);
  const before = snapshot();
  await commit(next.pages, next.sources, next.activeId, next.stampId);
  from.pop();
  to.push(before);
  exportSelection.clear();
  if (selectionMode) for (const id of next.checked) exportSelection.add(id);
  refreshPages();
  status('編集履歴を適用しました。');
}

ui.undo.onclick = () => operation(() => replayHistory(undoStack, redoStack));
ui.redo.onclick = () => operation(() => replayHistory(redoStack, undoStack));

async function commit(next, nextSources, nextPageId, selectionId, record = false) {
  const index = next.findIndex(page => page.id === nextPageId);
  await render(next[index], nextSources);
  if (record) recordEdit();
  edits = next;
  sources = nextSources;
  clearSearch();
  pageIndex = index;
  outputBytes = undefined;
  refreshFiles();
  refreshPages();
  chooseStamp(current().stamps.find(stamp => stamp.id === selectionId));
  if (ui.reading.checked) await refreshReader();
  refreshNavigation();
  status('プレビューを更新しました。');
}

async function update(change, selectionId, rotate = false) {
  const next = structuredClone(current());
  change(next);
  if (rotate) {
    const pages = edits.slice();
    pages[pageIndex] = next;
    return commit(pages, sources, next.id, selectionId, true);
  }
  const layer = await stampLayer(next.stamps, viewport, previewFont);
  recordEdit();
  ui.stampPreview.replaceChildren(layer);
  edits[pageIndex] = next;
  outputBytes = undefined;
  refreshPages();
  chooseStamp(next.stamps.find(stamp => stamp.id === selectionId));
  status('プレビューを更新しました。');
}

function position(event) {
  const rect = ui.canvas.getBoundingClientRect();
  const x = Math.max(0, Math.min(rect.width, event.clientX - rect.left));
  const y = Math.max(0, Math.min(rect.height, event.clientY - rect.top));
  const [pdfX, pdfY] = viewport.convertToPdfPoint(x, y);
  return { x: pdfX, y: pdfY };
}

function stampFields() {
  const kind = ui.kind.value;
  const opacity = ui.stampOpacity.value === '' ? NaN : Number(ui.stampOpacity.value);
  if (!Number.isFinite(opacity) || opacity < 0 || opacity > 100) throw new Error('不透明度は0〜100で指定してください。');
  const paint = { kind, color: ui.color.value, opacity: opacity / 100 };
  if (isShape(kind)) {
    const width = Number(ui.shapeWidth.value);
    const height = Number(ui.shapeHeight.value);
    if (!Number.isFinite(width) || !Number.isFinite(height) || width < 1 || height < 1) {
      throw new Error('図形の大きさは1 pt以上で指定してください。');
    }
    return { ...paint, width, height, text: '' };
  }
  const size = Number(ui.size.value);
  if (!Number.isFinite(size) || size < 6 || size > 96) throw new Error('サイズは6〜96 ptで指定してください。');
  if (kind !== 'check' && !ui.copy.value.trim()) throw new Error('文面を入力してください。');
  return { ...paint, size, text: ui.copy.value, font: ui.font.value };
}

function askHost(action, payload = {}, files) {
  if (!host) return Promise.reject(new Error('この操作はWindows版アプリで利用できます。'));
  const requestId = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      requests.delete(requestId);
      reject(new Error('Windows側から応答がありませんでした。'));
    }, 300000);
    requests.set(requestId, { resolve, reject, timer });
    try {
      const message = { ...payload, action, requestId };
      if (files) host.postMessageWithAdditionalObjects(message, files);
      else host.postMessage(message);
    } catch (error) {
      clearTimeout(timer);
      requests.delete(requestId);
      reject(error);
    }
  });
}

async function addFiles(files, nativeIds, options = {}) {
  if (!files.length) return;
  await resetPageEdit();
  const ids = nativeIds ?? files.map(() => crypto.randomUUID());
  const registered = nativeIds ?? (host?.postMessageWithAdditionalObjects
    ? await askHost('register', { ids }, files).catch(() => []) : []);
  const next = [...edits];
  const nextSources = new Map(sources);
  const failures = [];
  const opened = [];
  for (const [index, file] of files.entries()) {
    try {
      const data = await inputPdf(file.name, new Uint8Array(await file.arrayBuffer()));
      const count = await sourcePageCount(data);
      if (!count) throw new Error('ページがありません。');
      const sourceId = ids[index];
      nextSources.set(sourceId, { data, name: file.name, isPdf: /\.pdf$/i.test(file.name), renameable: registered.includes(sourceId), noRestore: options.noRestore === true });
      opened.push(sourceId);
      for (let sourceIndex = 0; sourceIndex < count; sourceIndex++) {
        next.push({ id: crypto.randomUUID(), sourceId, sourceIndex, rotation: 0, stamps: [] });
      }
    } catch (error) {
      failures.push(`${file.name}（${error.message}）`);
    }
  }
  if (next.length > edits.length) {
    const first = next[edits.length];
    let target = first;
    const source = nextSources.get(first.sourceId);
    const alreadyOpen = edits.length > 0;
    ui.zoom.value = viewSettings.zoom;
    if (viewSettings.restore && source.isPdf && !source.noRestore) {
      source.viewKey = await pdfKey(source.data);
      const position = getPosition(source.viewKey);
      if (position) {
        target = next.find(page => page.sourceId === first.sourceId && page.sourceIndex === position.index) ?? first;
        ui.zoom.value = position.zoom;
      }
    }
    if (options.page != null) {
      const requested = next.find(page => page.sourceId === first.sourceId && page.sourceIndex === options.page - 1);
      target = requested ?? first;
      if (!requested) failures.push(`${source.name}（${options.page}ページ目がないため、先頭ページを開きました。）`);
    }
    if (options.zoom != null) ui.zoom.value = options.zoom;
    const addedPages = next.slice(edits.length);
    await commit(next, nextSources, target.id, undefined, alreadyOpen);
    for (const id of opened) {
      if (nextSources.get(id)?.isPdf) savedDocuments.set(id, addedPages.filter(page => owner(page) === id));
    }
    savedOrder.push(...addedPages);
    if (host && !options.noHistory && loadRecentFiles().enabled && opened.length) {
      try {
        recordRecentFiles(await askHost('source-paths', { ids: opened }));
      } catch (error) {
        failures.push(`最近開いたPDFに記録できませんでした。（${error.message}）`);
      }
    }
    if (!alreadyOpen) resetHistory();
    ui.empty.hidden = true;
  }
  if (failures.length) showError(`PDFを開く際に確認が必要な項目があります。\n${failures.join('\n')}`);
}

function refreshFiles() {
  const files = document.createDocumentFragment();
  const tabs = document.createDocumentFragment();
  const counts = new Map();
  for (const page of edits) counts.set(owner(page), (counts.get(owner(page)) ?? 0) + 1);
  for (const [id, source] of sources) {
    const count = counts.get(id);
    if (!count) continue;
    const makeButton = text => {
      const button = document.createElement('button');
      button.textContent = text;
      button.title = source.name;
      bindContext(button, () => [
        ...(source.renameable ? [['名前を変更', () => showRename(id)]] : []),
        ['このPDFを閉じる', () => operation(() => closeDocument(id))],
      ]);
      button.setAttribute('aria-current', String(id === owner(current())));
      button.onclick = () => operation(() => choosePage(edits.find(page => owner(page) === id).id));
      return button;
    };
    const tab = document.createElement('div');
    tab.className = 'document-tab';
    tab.dataset.documentId = id;
    const marker = document.createElement('span');
    marker.className = 'document-unsaved';
    marker.textContent = '●';
    marker.title = '未保存の変更あり';
    marker.setAttribute('aria-hidden', 'true');
    marker.hidden = true;
    const row = document.createElement('div');
    row.className = 'file-row';
    const close = document.createElement('button');
    close.append(icon('close'));
    close.setAttribute('aria-label', `${source.name} を一覧から外す`);
    close.title = close.getAttribute('aria-label');
    close.onclick = () => operation(() => closeDocument(id));
    const tabName = makeButton(source.name);
    const split = source.name.length > 14 ? Math.max(1, source.name.lastIndexOf('.') - 4)
      : Math.max(1, source.name.lastIndexOf('.'));
    const first = document.createElement('span');
    first.className = 'tab-name-start';
    first.textContent = source.name.slice(0, split);
    const end = document.createElement('span');
    end.className = 'tab-name-end';
    end.textContent = source.name.slice(split);
    tabName.replaceChildren(first, end);
    bindContext(tabName, () => {
      const others = [...new Set(edits.map(owner))].filter(other => other !== id);
      return [
        ...(source.renameable ? [['名前を変更', () => showRename(id)]] : []),
        ['このPDFを閉じる', () => operation(() => closeDocument(id))],
        ...(others.length ? [['ほかのPDFを閉じる', () => operation(async () => {
          for (const other of others) if (!await closeDocument(other)) break;
        })]] : []),
      ];
    });
    tab.append(tabName, marker, close.cloneNode(true));
    tab.lastElementChild.onclick = close.onclick;
    tabs.append(tab);
    row.append(makeButton(`${source.name} · ${count}ページ`), close);
    files.append(row);
  }
  ui.files.replaceChildren(files);
  ui.documentTabs.replaceChildren(tabs);
  ui.activeSaveScope.textContent = current()
    ? `${sources.get(owner(current())).name} · ${counts.get(owner(current()))}ページ` : '';
  ui.mergeScope.textContent = current() ? `${counts.size}ファイル · 一覧順で${edits.length}ページ` : '';
  refreshSaveLocation();
  refreshControls();
}

async function choosePage(id) {
  const index = edits.findIndex(page => page.id === id);
  if (ui.reading.checked) {
    document.getElementById(`reading-${id}`)?.scrollIntoView({ block: 'start' });
  } else {
    await render(edits[index]);
    ui.preview.scrollTo(0, 0);
  }
  pageIndex = index;
  comparisonIsNew = false;
  refreshFiles();
  markActivePage();
  chooseStamp();
  refreshNavigation();
}

function markActivePage() {
  for (const button of ui.pages.querySelectorAll('button')) {
    button.setAttribute('aria-current', String(button.dataset.id === current().id));
  }
}

async function drawThumbnail(edit, target) {
  const page = await sourcePage(edit);
  const rotation = normalizeAngle(page.rotate + edit.rotation);
  const natural = page.getViewport({ scale: 1, rotation });
  const view = page.getViewport({ scale: 168 / Math.max(natural.width, natural.height), rotation });
  let canvas = target.querySelector('canvas');
  if (target.dataset.rotation !== `${edit.sourceId}/${edit.sourceIndex}/${rotation}`) {
    canvas = document.createElement('canvas');
    canvas.width = Math.ceil(view.width);
    canvas.height = Math.ceil(view.height);
    await page.render({ canvas, viewport: view }).promise;
  }
  const layer = await stampLayer(edit.stamps, view, previewFont);
  if (thumbnailEdits.get(target) !== edit || !target.isConnected) return;
  target.dataset.rotation = `${edit.sourceId}/${edit.sourceIndex}/${rotation}`;
  target.style.width = `min(100%, ${view.width}px)`;
  target.style.aspectRatio = `${view.width} / ${view.height}`;
  target.replaceChildren(canvas, layer, target.querySelector('.thumbnail-number'));
}

const thumbnailEdits = new WeakMap();
const thumbnailVisibility = new IntersectionObserver(entries => {
  for (const { isIntersecting, target } of entries) {
    if (!isIntersecting) continue;
    thumbnailVisibility.unobserve(target);
    drawThumbnail(thumbnailEdits.get(target), target).catch(error => console.warn(error.message));
  }
});

function createThumbnailRow(page) {
  const row = document.createElement('li');
  const included = document.createElement('input');
  included.type = 'checkbox';
  included.title = '出力するページ';
  included.checked = exportSelection.has(page.id);
  included.onchange = () => {
    if (included.checked) exportSelection.add(page.id);
    else exportSelection.delete(page.id);
    refreshControls();
  };
  const button = document.createElement('button');
  button.className = 'page-button';
  button.dataset.id = page.id;
  const title = document.createElement('span');
  title.className = 'thumbnail-title';
  const number = document.createElement('span');
  number.className = 'thumbnail-number';
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 84;
  const thumbnail = document.createElement('div');
  thumbnail.className = 'thumbnail';
  thumbnail.append(canvas, number);
  const badge = document.createElement('small');
  badge.textContent = '⇄ 差し替え予定';
  badge.hidden = true;
  button.append(thumbnail, title, badge);
  button.onclick = () => operation(() => choosePage(page.id));
  bindContext(button, () => {
    const start = mode => operation(async () => {
      await resetPageEdit();
      await choosePage(page.id);
      if (panelStateBeforeReading) toggleViewMode();
      setPanels(!ui.filesPanel.hidden, true);
      selectTab('page');
      await activatePageEdit(mode);
    });
    return [
      ['このページを差し替える', () => start('replace')],
      ['このページを削除', () => start('delete')],
    ];
  });
  button.draggable = true;
  button.ondragstart = event => {
    draggedPage = page.id;
    event.dataTransfer.setData('text/plain', page.id);
    event.dataTransfer.effectAllowed = 'move';
  };
  button.ondragend = () => { draggedPage = undefined; };
  button.ondragover = event => { if (draggedPage) event.preventDefault(); };
  button.ondrop = event => {
    if (!draggedPage) return;
    event.preventDefault();
    const rect = button.getBoundingClientRect();
    const after = event.clientY > rect.top + rect.height / 2;
    reorder(draggedPage, page.id, after);
  };
  row.append(included, button);
  return { row, button, included, title, thumbnail, number, badge };
}

function refreshPages() {
  const ids = new Set(edits.map(page => page.id));
  for (const [id, entry] of thumbnailRows) {
    if (ids.has(id)) continue;
    thumbnailVisibility.unobserve(entry.thumbnail);
    entry.row.remove();
    thumbnailRows.delete(id);
  }
  for (const [index, page] of edits.entries()) {
    if (!thumbnailRows.has(page.id)) thumbnailRows.set(page.id, createThumbnailRow(page));
    const entry = thumbnailRows.get(page.id);
    entry.title.textContent = `${index + 1}. ${sources.get(owner(page)).name} / ${page.sourceIndex + 1}`;
    entry.number.textContent = index + 1;
    entry.button.title = entry.title.textContent;
    entry.button.setAttribute('aria-label', entry.title.textContent);
    entry.included.checked = exportSelection.has(page.id);
    entry.included.setAttribute('aria-label', `${index + 1}ページを出力する`);
    const old = thumbnailEdits.get(entry.thumbnail);
    if (old?.sourceId !== page.sourceId || old?.sourceIndex !== page.sourceIndex || old?.rotation !== page.rotation || old?.stamps !== page.stamps) {
      thumbnailEdits.set(entry.thumbnail, page);
      thumbnailVisibility.observe(entry.thumbnail);
    }
    if (ui.pages.children[index] !== entry.row) ui.pages.insertBefore(entry.row, ui.pages.children[index] ?? null);
  }
  if (current()) markActivePage();
}

function reorder(from, to, after) {
  if (from === to || pageEdit) return;
  operation(async () => {
    const active = current().id;
    const next = edits.slice();
    movePage(next, from, to, after);
    if (next.every((page, i) => page === edits[i])) return;
    recordEdit();
    edits = next;
    pageIndex = edits.findIndex(page => page.id === active);
    outputBytes = undefined;
    clearSearch();
    refreshPages();
    if (ui.reading.checked) arrangeReader();
    refreshNavigation();
    status('ページの順番を変更しました。');
  });
}

function setPageListStyle(list) {
  ui.pages.classList.toggle('list-view', list);
  ui.thumbnailView.setAttribute('aria-pressed', String(!list));
  ui.listView.setAttribute('aria-pressed', String(list));
}
ui.thumbnailView.onclick = () => setPageListStyle(false);
ui.listView.onclick = () => setPageListStyle(true);
ui.openFiles.onclick = ui.railOpen.onclick = ui.emptyOpen.onclick = () => ui.open.click();
ui.open.onchange = () => {
  const files = [...ui.open.files];
  ui.open.value = '';
  operation(() => addFiles(files));
};
document.addEventListener('dragover', event => {
  if (!event.dataTransfer.types.includes('Files')) return;
  event.preventDefault();
  if (!busy && !redactionMode) ui.preview.classList.add('drop');
});
document.addEventListener('dragleave', event => {
  if (!event.relatedTarget) ui.preview.classList.remove('drop');
});
document.addEventListener('drop', event => {
  if (!event.dataTransfer.types.includes('Files')) return;
  event.preventDefault();
  ui.preview.classList.remove('drop');
  if (redactionMode) return;
  const files = [...event.dataTransfer.files];
  operation(() => addFiles(files));
});
ui.up.onclick = () => reorder(current().id, edits[pageIndex - 1].id, false);
ui.down.onclick = () => reorder(current().id, edits[pageIndex + 1].id, true);
let renameId;
function showRename(id) {
  renameId = id;
  fieldError('filename');
  ui.filename.value = sources.get(id).name.replace(/\.[^.]+$/, '');
  ui.renameDialog.showModal();
  ui.filename.select();
}
ui.cancelRename.onclick = () => ui.renameDialog.close();
ui.renameForm.onsubmit = event => {
  event.preventDefault();
  operation(async () => {
    const { filename, ids, original, destination } = await askHost('rename', { id: renameId, name: ui.filename.value });
    for (const id of ids) if (sources.has(id)) sources.get(id).name = filename;
    refreshFiles();
    refreshPages();
    status(`名前を変更しました。 ${filename}`);
    ui.renameDialog.close();
    if (original && destination) renameRecentFile(original, destination);
  }, 'filename');
};
async function closeDocument(id) {
  const documentPages = edits.filter(page => owner(page) === id);
  if (documentNeedsSave(id, documentPages) || orderNeedsSave()) {
    const hasRedactions = documentPages.some(page => redactions.has(page.id));
    const dialog = ui.closeDocumentDialog;
    ui.closeDocumentName.textContent = sources.get(id).name;
    ui.closeDocumentNote.textContent = hasRedactions
      ? '墨消し予定があります。必要なら公開前チェックから保存してください。'
      : documentNeedsSave(id, documentPages) ? 'このPDFを閉じる前に変更を保存しますか？'
        : '結合用のページ順に未保存の変更があります。このPDFを閉じますか？';
    ui.saveBeforeClose.disabled = hasRedactions || !documentNeedsSave(id, documentPages);
    dialog.returnValue = 'cancel';
    const choice = await new Promise(resolve => {
      dialog.addEventListener('close', () => resolve(dialog.returnValue), { once: true });
      dialog.showModal();
    });
    if (choice === 'save') {
      if (!await outputDocument('save', id)) return false;
    } else if (choice !== 'discard') return false;
  }
  await resetPageEdit();
  const previous = current();
  const removed = edits.filter(page => owner(page) === id);
  const next = edits.filter(page => owner(page) !== id);
  const usedSources = new Set(next.flatMap(page => [page.sourceId, owner(page)]));
  const nextSources = new Map([...sources].filter(([key]) => usedSources.has(key)));
  if (next.length) {
    await commit(next, nextSources, next.includes(previous) ? previous.id : next[Math.min(pageIndex, next.length - 1)].id);
    savedDocuments.delete(id);
    savedLocations.delete(id);
    savedOrder = savedOrder.filter(page => owner(page) !== id);
    for (const page of removed) {
      exportSelection.delete(page.id);
      redactions.delete(page.id);
    }
    resetHistory();
    await releaseClosedSources();
    return true;
  }
  readerObserver?.disconnect();
  ui.reader.replaceChildren();
  ui.reader.hidden = true;
  edits = [];
  pageIndex = 0;
  sources = nextSources;
  outputBytes = viewport = undefined;
  exportSelection.clear();
  refreshPages();
  refreshFiles();
  clearSearch();
  ui.sheet.hidden = true;
  ui.empty.hidden = false;
  chooseStamp();
  savedDocuments.clear();
  savedLocations.clear();
  savedOrder = [];
  redactions.clear();
  resetHistory();
  await releaseClosedSources();
  refreshNavigation();
  status('PDF・PNG・JPEGを追加してください。');
  return true;
}
async function releaseClosedSources() {
  for (const [key, task] of sourceTasks) {
    if (sources.has(key)) continue;
    sourceTasks.delete(key);
    outlines.delete(key);
    await task.destroy();
  }
}

function setSelectionMode(mode) {
  if (selectionMode !== mode) exportSelection.clear();
  selectionMode = mode;
  ui.pages.classList.toggle('selecting', Boolean(mode));
  ui.selectForBatch.setAttribute('aria-pressed', String(mode === 'batch'));
  ui.selectForOutput.setAttribute('aria-pressed', String(mode === 'output'));
  refreshControls();
}

function refreshPageEditControls() {
  const target = edits.find(page => page.id === pageEdit?.id);
  const replacing = pageEdit?.mode === 'replace';
  const deleting = pageEdit?.mode === 'delete';
  const viewingTarget = target === current();
  const ready = Boolean(pendingSource && target);
  const count = exportSelection.size || 1;
  ui.pageEdit.hidden = !pageEdit;
  ui.editFileRow.hidden = deleting;
  ui.sourcePageRow.hidden = !ready || pendingSource.count <= 1;
  ui.insertPositionRow.hidden = pageEdit?.mode !== 'insert';
  ui.replacementCompare.hidden = !replacing || !ready || !viewingTarget;
  ui.compareOriginal.setAttribute('aria-pressed', String(!comparisonIsNew));
  ui.compareNew.setAttribute('aria-pressed', String(comparisonIsNew));
  ui.returnTarget.hidden = !replacing || viewingTarget;
  ui.applyPageEdit.textContent = deleting ? `${count}ページを削除` : replacing ? '差し替えを適用' : 'ページを追加';
  ui.applyPageEdit.disabled = busy || (deleting ? count >= edits.length : !ready || (replacing && !viewingTarget));
  ui.editFile.disabled = ui.sourcePage.disabled = busy;
  const number = edits.indexOf(target) + 1;
  ui.pageEditSummary.textContent = deleting
    ? (count >= edits.length ? '少なくとも1ページ残してください。' : exportSelection.size ? `チェックした${count}ページを一覧から削除します。` : 'チェックがない場合は表示中のページを削除します。')
    : target ? `${sources.get(owner(target)).name} · 一覧の${number}ページ目${ready ? ` ← ${pendingSource.name} の${Number(ui.sourcePage.value) + 1}ページ目` : ''}`
    : '';
  for (const [index, edit] of edits.entries()) {
    const row = thumbnailRows.get(edit.id);
    if (!row) continue;
    row.included.hidden = !selectionMode;
    row.included.checked = exportSelection.has(edit.id);
    row.badge.hidden = !replacing || index + 1 !== number;
  }
}

async function showComparison(showNew) {
  const target = current();
  if (ui.replacementCompare.hidden && showNew) return;
  if (showNew) {
    const sourceMap = new Map(sources).set(pendingSource.id, pendingSource);
    const incoming = { ...target, sourceId: pendingSource.id, sourceIndex: Number(ui.sourcePage.value), rotation: 0, stamps: [] };
    await render(incoming, sourceMap);
    ui.markers.replaceChildren();
    ui.redactionLayer.replaceChildren();
  } else {
    await render(target);
    drawMarkers();
  }
  comparisonIsNew = showNew;
  refreshPageEditControls();
}

async function resetPageEdit() {
  if (comparisonIsNew && current()) await showComparison(false);
  if (pendingSource && !sources.has(pendingSource.id)) {
    await sourceTasks.get(pendingSource.id)?.destroy();
    sourceTasks.delete(pendingSource.id);
  }
  pendingSource = pageEdit = undefined;
  ui.editFile.value = '';
  setSelectionMode(undefined);
}

async function activatePageEdit(mode) {
  if (ui.reading.checked && mode === 'replace') {
    ui.reading.checked = false;
    await changeReading(false);
  }
  pageEdit = { mode, id: current().id };
  if (mode === 'delete') setSelectionMode('delete');
}

function startPageEdit(mode) {
  operation(async () => {
    await resetPageEdit();
    await activatePageEdit(mode);
  });
}

ui.startInsert.onclick = () => startPageEdit('insert');
ui.startReplace.onclick = () => startPageEdit('replace');
ui.startDelete.onclick = () => startPageEdit('delete');
ui.cancelPageEdit.onclick = () => operation(resetPageEdit);
ui.selectForBatch.onclick = () => operation(async () => {
  const next = selectionMode === 'batch' ? undefined : 'batch';
  await resetPageEdit();
  setSelectionMode(next);
});
ui.selectForOutput.onclick = () => setSelectionMode(selectionMode === 'output' ? undefined : 'output');
ui.returnTarget.onclick = () => operation(() => choosePage(pageEdit.id));
ui.compareOriginal.onclick = () => operation(() => showComparison(false));
ui.compareNew.onclick = () => operation(() => showComparison(true));
ui.sourcePage.onchange = () => operation(() => comparisonIsNew ? showComparison(true) : undefined);
ui.editFile.onchange = () => {
  const file = ui.editFile.files[0];
  if (!file) return;
  operation(async () => {
    if (comparisonIsNew) await showComparison(false);
    if (pendingSource) {
      await sourceTasks.get(pendingSource.id)?.destroy();
      sourceTasks.delete(pendingSource.id);
      pendingSource = undefined;
    }
    const data = await inputPdf(file.name, new Uint8Array(await file.arrayBuffer()));
    const count = await sourcePageCount(data);
    if (!count) throw new Error('ページがありません。');
    pendingSource = { data, name: file.name, count, id: crypto.randomUUID() };
    ui.sourcePage.replaceChildren(...Array.from({ length: count }, (_, index) => new Option(String(index + 1), index)));
  });
};

ui.applyPageEdit.onclick = () => operation(async () => {
  const next = edits.slice();
  const sourceMap = new Map(sources);
  let active;
  if (pageEdit.mode === 'delete') {
    const removed = exportSelection.size ? exportSelection : new Set([current().id]);
    const kept = next.filter(page => !removed.has(page.id));
    if (!kept.length) return;
    active = kept.includes(current()) ? current() : kept[Math.min(pageIndex, kept.length - 1)];
    await commit(kept, sourceMap, active.id, undefined, true);
    await resetPageEdit();
    return;
  }
  const targetIndex = next.findIndex(page => page.id === pageEdit.id);
  const target = next[targetIndex];
  if (!target || !pendingSource) return;
  sourceMap.set(pendingSource.id, pendingSource);
  active = { id: crypto.randomUUID(), sourceId: pendingSource.id, documentId: owner(target),
    sourceIndex: Number(ui.sourcePage.value), rotation: 0, stamps: [] };
  if (pageEdit.mode === 'replace') {
    if (current() !== target) return;
    next.splice(targetIndex, 1, active);
  } else {
    const position = ui.insertPosition.value;
    const index = position === 'end' ? next.findLastIndex(page => owner(page) === owner(target)) + 1
      : targetIndex + Number(position === 'after');
    next.splice(index, 0, active);
  }
  await commit(next, sourceMap, active.id, undefined, true);
  comparisonIsNew = false;
  await resetPageEdit();
});

ui.rotation.onchange = () => {
  const name = ui.rotation.value === '-90' ? 'rotate_left' : 'rotate_right';
  for (const control of [ui.rotate, ui.rotateFile, ui.rotateChecked]) {
    control.querySelector('use').setAttribute('href', `#icon-${name}`);
  }
};

ui.rotateFile.onclick = () => operation(() => {
  const angle = Number(ui.rotation.value);
  const next = edits.map(page => owner(page) === owner(current())
    ? { ...page, rotation: normalizeAngle(page.rotation + angle) } : page);
  return commit(next, sources, current().id, selected?.id, true);
});

ui.rotateChecked.onclick = () => operation(() => {
  const angle = Number(ui.rotation.value);
  const next = edits.map(page => exportSelection.has(page.id)
    ? { ...page, rotation: normalizeAngle(page.rotation + angle) } : page);
  return commit(next, sources, current().id, selected?.id, true);
});

ui.moveChecked.onclick = () => operation(() => {
  const target = Number(ui.moveTarget.value);
  if (!Number.isInteger(target) || target < 1 || target > edits.length + 1) {
    throw new Error(`移動先は1〜${edits.length + 1}を入力してください。最後尾へは最大の番号を指定します。`);
  }
  if (target <= edits.length && exportSelection.has(edits[target - 1].id)) {
    throw new Error('移動先には、チェックしていないページか最後尾を指定してください。');
  }
  const moving = edits.filter(page => exportSelection.has(page.id));
  const before = edits.slice(0, target - 1).filter(page => !exportSelection.has(page.id));
  const after = edits.slice(target - 1).filter(page => !exportSelection.has(page.id));
  const next = [...before, ...moving, ...after];
  if (next.every((page, index) => page === edits[index])) return;
  return commit(next, sources, current().id, selected?.id, true);
});

ui.duplicate.onclick = () => operation(() => {
  const duplicate = structuredClone(current());
  duplicate.id = crypto.randomUUID();
  for (const stamp of duplicate.stamps) stamp.id = crypto.randomUUID();
  const next = edits.toSpliced(pageIndex + 1, 0, duplicate);
  return commit(next, sources, duplicate.id, undefined, true);
});

ui.exclude.onclick = () => operation(async () => {
  const next = edits.filter(page => !exportSelection.has(page.id));
  if (!next.length) throw new Error('少なくとも1ページ残してください。');
  const active = next.find(page => page.id === current().id) ?? next[Math.min(pageIndex, next.length - 1)];
  await commit(next, sources, active.id, undefined, true);
  exportSelection.clear();
  refreshPages();
});

document.addEventListener('keydown', event => {
  if (busy || redactionMode || event.defaultPrevented || event.isComposing || ui.settings.open || ui.recentDialog.open || ui.renameDialog.open || !ui.contextActions.hidden ||
      event.target.closest?.('input, textarea, select, [contenteditable]:not([contenteditable=false])')) return;
  const key = event.key.toLowerCase();
  if ((event.ctrlKey || event.metaKey) && !event.altKey) {
    const action = key === 'z' ? (event.shiftKey ? ui.redo : ui.undo) : key === 'y' ? ui.redo : undefined;
    if (action && !action.disabled) {
      event.preventDefault();
      action.click();
    }
  } else if (!event.altKey && (key === 'backspace' || key === 'delete') && selected && !ui.reading.checked) {
    event.preventDefault();
    ui.delete.click();
  }
});

ui.zoom.onchange = () => operation(async () => {
  if (ui.reading.checked) await refreshReader();
  else if (comparisonIsNew) await showComparison(true);
  else { await render(current()); drawMarkers(); }
  rememberPosition();
});
ui.rotate.onclick = () => operation(() =>
  update(edit => { edit.rotation = normalizeAngle(edit.rotation + Number(ui.rotation.value)); }, selected?.id, true));
ui.kind.onchange = () => {
  ui.copy.value = examples[ui.kind.value] ?? '';
  if (ui.kind.value === 'highlight') {
    ui.color.value = '#ffd72a';
    ui.stampOpacity.value = '45';
  }
  refreshControls();
};
ui.stamps.onchange = () => chooseStamp(current().stamps.find(stamp => stamp.id === ui.stamps.value));
ui.add.onclick = () => {
  placing = true;
  refreshControls();
  status('プレビュー上でスタンプの位置をクリックしてください。');
};
ui.sheet.onclick = event => {
  if (redactionMode || !placing || event.target !== ui.canvas) return;
  operation(() => {
    const stamp = { id: crypto.randomUUID(), ...stampFields(), ...position(event), angle: viewport.rotation };
    return update(edit => edit.stamps.push(stamp), stamp.id);
  });
};
ui.sheet.onpointermove = event => {
  if (drag?.pointer !== event.pointerId) return;
  const point = position(event);
  const [x, y] = viewport.convertToViewportPoint(point.x, point.y);
  drag.marker.style.left = `${x}px`;
  drag.marker.style.top = `${y}px`;
  drag.shape?.setAttribute('transform', `translate(${point.x} ${point.y}) rotate(${drag.stamp.angle})`);
};
ui.sheet.onpointercancel = () => {
  drag?.shape?.setAttribute('transform', `translate(${drag.stamp.x} ${drag.stamp.y}) rotate(${drag.stamp.angle})`);
  drag = undefined;
  drawMarkers();
};
ui.sheet.onpointerup = event => {
  if (drag?.pointer !== event.pointerId) return;
  const { stamp, x, y } = drag;
  drag = undefined;
  if (Math.hypot(event.clientX - x, event.clientY - y) < 3) {
    return;
  }
  const nextPosition = position(event);
  operation(async () => {
    try {
      await update(edit => Object.assign(edit.stamps.find(item => item.id === stamp.id), nextPosition), stamp.id);
    } finally {
      drawMarkers();
    }
  });
};
ui.edit.onclick = () => operation(() => {
  const fields = stampFields();
  return update(edit => Object.assign(edit.stamps.find(stamp => stamp.id === selected.id), fields), selected.id);
});
ui.delete.onclick = () => operation(() =>
  update(edit => { edit.stamps = edit.stamps.filter(stamp => stamp.id !== selected.id); }));

function changeStack(front) {
  operation(() => update(page => {
    const index = page.stamps.findIndex(stamp => stamp.id === selected.id);
    const [stamp] = page.stamps.splice(index, 1);
    if (front) page.stamps.push(stamp);
    else page.stamps.unshift(stamp);
  }, selected.id));
}

ui.bringFront.onclick = () => changeStack(true);
ui.sendBack.onclick = () => changeStack(false);

const publicPages = () => edits.filter(page => owner(page) === owner(current()));
const publicRedactionCount = () => publicPages().filter(page => redactions.get(page.id)?.length).length;

function refreshPrivacyControls() {
  const count = publicRedactionCount();
  ui.savePublicCopy.disabled = !ui.removeMetadata.checked && !count;
  ui.clearRedaction.disabled = !redactions.has(current()?.id);
  ui.redactionSummary.textContent = count
    ? `墨消し予定 ${count}ページ。公開用PDFは全ページを画像にするため、文字の検索・選択、注釈・添付・リンク・しおりは引き継がれません。`
    : '保存するまで墨消しは適用されません。';
}

async function inspectPublicContent() {
  let comments = 0, links = 0, external = 0;
  for (const edit of publicPages()) {
    const page = await sourcePage(edit);
    for (const annotation of await page.getAnnotations()) {
      if (annotation.subtype === 'Link') {
        links++;
        if (annotation.url || annotation.unsafeUrl) external++;
      } else if (annotation.subtype !== 'Widget') comments++;
    }
  }
  const id = owner(current());
  if (!sourceTasks.has(id)) sourceTasks.set(id, loadPdf(sources.get(id).data));
  const doc = await sourceTasks.get(id).promise;
  const attachments = Object.keys(await doc.getAttachments() ?? {}).length;
  const outline = await doc.getOutline() ?? [];
  ui.privacyContent.textContent = `元のページの注釈 ${comments}件、外部リンク ${external}件、その他のリンク ${links - external}件。現在の原稿にある文書添付 ${attachments}件、最上位のしおり ${outline.length}件。`;
}

async function openPrivacy() {
  privacyOwner = owner(current());
  const source = sources.get(privacyOwner);
  const properties = await documentProperties(source.data);
  ui.privacyFile.textContent = source.name;
  ui.privacyProperties.replaceChildren();
  for (const [label, value] of [['タイトル', properties.title], ['作成者', properties.author],
    ['件名', properties.subject], ['キーワード', properties.keywords], ['XMP', properties.xmp ? 'あり' : 'なし']]) {
    const term = document.createElement('dt');
    term.textContent = label;
    const description = document.createElement('dd');
    description.textContent = value || 'なし';
    ui.privacyProperties.append(term, description);
  }
  ui.privacyStatus.textContent = '';
  await inspectPublicContent();
  refreshPrivacyControls();
  selectTab('privacy');
}

ui.privacyOpen.onclick = () => operation(async () => {
  ui.removeMetadata.checked = false;
  await resetPageEdit();
  await openPrivacy();
});
ui.privacyBack.onclick = () => selectTab('output');
ui.removeMetadata.onchange = refreshPrivacyControls;
ui.clearRedaction.onclick = () => {
  redactions.delete(current().id);
  publishDirty();
  renderRedactions(current().id);
  refreshPrivacyControls();
};

function rectangleMarker(rectangle) {
  const [x1, y1] = viewport.convertToViewportPoint(rectangle[0], rectangle[1]);
  const [x2, y2] = viewport.convertToViewportPoint(rectangle[2], rectangle[3]);
  const mark = document.createElement('span');
  Object.assign(mark.style, {
    left: `${Math.min(x1, x2)}px`, top: `${Math.min(y1, y2)}px`,
    width: `${Math.abs(x2 - x1)}px`, height: `${Math.abs(y2 - y1)}px`,
  });
  mark.textContent = '墨消し予定';
  return mark;
}

function renderRedactions(id, provisional) {
  ui.redactionLayer.replaceChildren(...(redactions.get(id) ?? []).map(rectangleMarker));
  if (provisional) ui.redactionLayer.append(rectangleMarker(provisional));
}

function finishRedaction() {
  redactionMode = false;
  redactionDrag = undefined;
  ui.redactionBanner.hidden = true;
  ui.sheet.classList.remove('marking-redaction');
  renderRedactions(current().id);
  refreshControls();
  refreshPrivacyControls();
  ui.privacyPanel.hidden = false;
}

ui.planRedaction.onclick = () => {
  ui.privacyPanel.hidden = true;
  operation(async () => {
    if (ui.reading.checked) {
      ui.reading.checked = false;
      await changeReading(false);
    }
    redactionMode = true;
    ui.redactionBanner.hidden = false;
    ui.sheet.classList.add('marking-redaction');
  });
};
ui.cancelRedaction.onclick = finishRedaction;
ui.canvas.parentElement.addEventListener('pointerdown', event => {
  if (!redactionMode || busy || event.target !== ui.canvas || event.button !== 0) return;
  redactionDrag = { start: position(event), pointer: event.pointerId };
  ui.sheet.setPointerCapture(event.pointerId);
});
function redactionRectangle(event) {
  const end = position(event);
  return [redactionDrag.start.x, redactionDrag.start.y, end.x, end.y];
}
ui.sheet.addEventListener('pointermove', event => {
  if (redactionDrag?.pointer === event.pointerId) renderRedactions(current().id, redactionRectangle(event));
});
ui.sheet.addEventListener('pointerup', event => {
  if (redactionDrag?.pointer !== event.pointerId) return;
  const rectangle = redactionRectangle(event);
  if (Math.abs(rectangle[2] - rectangle[0]) < 1 || Math.abs(rectangle[3] - rectangle[1]) < 1) {
    redactionDrag = undefined;
    renderRedactions(current().id);
    return;
  }
  redactions.set(current().id, [...(redactions.get(current().id) ?? []), rectangle]);
  publishDirty();
  finishRedaction();
});
ui.sheet.addEventListener('pointercancel', () => {
  if (!redactionMode) return;
  redactionDrag = undefined;
  renderRedactions(current().id);
});

ui.savePublicCopy.onclick = () => operation(async () => {
  if (savingPublicCopy) return;
  savingPublicCopy = true;
  ui.savePublicCopy.disabled = ui.removeMetadata.disabled = ui.planRedaction.disabled = ui.clearRedaction.disabled = true;
  try {
    const id = owner(current());
    const pages = publicPages();
    const rectangles = new Map(pages.filter(page => redactions.has(page.id))
      .map(page => [page.id, structuredClone(redactions.get(page.id))]));
    const data = await composePdf(sources, pages, fontData);
    let clean;
    if (rectangles.size) {
      const task = loadPdf(data);
      try {
        clean = await rasterPublicCopy(await task.promise, pages, rectangles);
      } finally {
        await task.destroy();
      }
    } else clean = await removeDocumentMetadata(data);
    const filename = sources.get(id).name.replace(/\.[^.]+$/, '') + '_公開用.pdf';
    const result = await askHost('save', { filename, suggestedFilename: filename, data: clean.toBase64() });
    if (result) ui.privacyStatus.textContent = result;
  } catch (error) {
    ui.privacyStatus.textContent = error.message;
  } finally {
    savingPublicCopy = false;
    ui.removeMetadata.disabled = ui.planRedaction.disabled = false;
    refreshPrivacyControls();
  }
});

function requireNormalOutput(pages) {
  if (pages.some(page => redactions.get(page.id)?.length)) {
    throw new Error('墨消し予定のページが含まれています。「公開前チェック」から別名保存するか、予定を取り消してください。');
  }
}

async function outputDocument(action, id, merged = false) {
  const documentPages = edits.filter(page => owner(page) === id);
  requireNormalOutput(merged ? edits : documentPages);
  const filename = merged ? '結合.pdf' : sources.get(id).name;
  const data = merged || documentPages.length === edits.length
    ? await editedOutput() : await composePdf(sources, documentPages, fontData);
  const result = await askHost(action, { filename, data: data.toBase64(), ...(action === 'save' && !merged ? { returnPath: true } : {}) });
  if (!result) return false;
  if (action === 'save') {
    if (merged) savedOrder = edits.slice();
    else {
      savedDocuments.set(id, documentPages);
      if (result.path) savedLocations.set(id, result.path);
      refreshSaveLocation();
    }
  }
  status(result.message ?? result);
  return true;
}

function refreshSaveLocation() {
  const id = owner(current());
  const path = savedLocations.get(id);
  ui.saveLocation.hidden = !id || (!path && !documentNeedsSave(id, edits.filter(page => owner(page) === id)));
  if (ui.saveLocation.hidden) return;
  const fields = path?.split(/[\\/]/);
  ui.saveLocation.textContent = path ? '前回の保存先 ' + ['…', ...fields.slice(-2)].join('\\') : '保存先未指定';
  ui.saveLocation.title = path ?? '保存先未指定';
  bindContext(ui.saveLocation, () => path ? [
    ['パスをコピー', () => operation(() => askHost('copy-text', { text: path }))],
    ['保存先フォルダーを開く', () => operation(() => askHost('saved-folder', { path }))],
  ] : [['別名保存', () => ui.save.click()]]);
}
ui.saveLocation.onclick = () => ui.saveLocation.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));

ui.save.onclick = () => operation(() => outputDocument('save', owner(current())));
ui.mergeSave.onclick = () => operation(() => outputDocument('save', owner(current()), true));
ui.print.onclick = () => operation(() => outputDocument('print', owner(current())));
host?.addEventListener('message', event => {
  if (typeof event.data === 'string') {
    status(event.data);
    return;
  }
  if (event.data.command === 'save-as') {
    if (!busy && current() && !redactionMode && ui.contextActions.hidden && !document.querySelector('dialog[open]')) {
      ui.save.click();
    }
    return;
  }
  const { requestId, result, error } = event.data;
  const request = requests.get(requestId);
  if (!request) return;
  requests.delete(requestId);
  clearTimeout(request.timer);
  if (error) request.reject(new Error(error));
  else request.resolve(result);
});

function refreshPresets(selectedName = ui.presets.value) {
  ui.presets.replaceChildren(new Option('選択してください', ''),
    ...presets.map(preset => new Option(preset.name, preset.name)));
  ui.presets.value = selectedName;
  refreshControls();
}

async function storePresets(next, selection) {
  await askHost('save-presets', { presets: next });
  presets = next;
  refreshPresets(selection);
}

ui.presets.onchange = refreshControls;
ui.savePreset.onclick = () => operation(async () => {
  const name = ui.presetName.value.trim();
  if (!name) throw new Error('プリセットの名前を入力してください。');
  if (presets.some(preset => preset.name === name)) throw new Error(`「${name}」は登録済みです。別のプリセット名を入力してください。`);
  await storePresets([...presets, { name, stamps: presetStamps(current().stamps, viewport) }], name);
  status(`プリセットを保存しました。 ${name}`);
}, 'presetName');
ui.applyPreset.onclick = () => operation(() => {
  const preset = presets.find(item => item.name === ui.presets.value);
  const stamps = placePreset(preset.stamps, viewport);
  return update(page => page.stamps.push(...stamps), stamps[0]?.id);
});
ui.deletePreset.onclick = () => operation(async () => {
  await storePresets(presets.filter(item => item.name !== ui.presets.value), '');
  status('プリセットを削除しました。');
});

async function pageImage(pdf, index, format) {
  const page = await pdf.getPage(index + 1);
  const view = page.getViewport({ scale: 144 / 72 });
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(view.width);
  canvas.height = Math.ceil(view.height);
  await page.render({ canvas, viewport: view, background: 'white' }).promise;
  const type = format === 'png' ? 'image/png' : 'image/jpeg';
  const blob = await new Promise(resolve => canvas.toBlob(resolve, type, 0.92));
  if (!blob || blob.type !== type) throw new Error('指定した形式で画像化できませんでした。');
  return new Uint8Array(await blob.arrayBuffer()).toBase64();
}

function selectedIndices() {
  if (ui.imageScope.value === 'all') return edits.map((_, index) => index);
  if (ui.imageScope.value === 'current' || !exportSelection.size) return [pageIndex];
  const indexById = new Map(edits.map((page, index) => [page.id, index]));
  return [...exportSelection].map(id => indexById.get(id));
}

function refreshScopeSummary() {
  if (!current()) {
    ui.scopeSummary.textContent = 'ファイルを追加してください。';
  } else if (ui.imageScope.value === 'all') {
    ui.scopeSummary.textContent = `全${edits.length}ページを一覧順に出力します。`;
  } else if (ui.imageScope.value === 'selected' && exportSelection.size) {
    ui.scopeSummary.textContent = `${exportSelection.size}ページをチェックした順に出力します。`;
  } else {
    const prefix = ui.imageScope.value === 'selected' ? 'チェックがないため、' : '';
    ui.scopeSummary.textContent = `${prefix}表示中の${pageIndex + 1}ページ目を出力します。`;
  }
}

ui.imageScope.onchange = refreshScopeSummary;

async function exportFiles(format, produce) {
  const indices = selectedIndices();
  requireNormalOutput(indices.map(index => edits[index]));
  const digits = Math.max(3, String(edits.length).length);
  const items = indices.map(index => {
    const number = String(index + 1).padStart(digits, '0');
    return { index, name: `page-${number}.${format}` };
  });
  if (!await askHost('image-folder', { names: items.map(item => item.name) })) return;
  let written = 0;
  try {
    for (const { index, name } of items) {
      status(`ファイルを出力しています。 ${written + 1}/${items.length}`);
      const data = await produce(index);
      await askHost('write-image', { name, data });
      written++;
    }
  } catch (error) {
    throw new Error(`${written}/${items.length}ページを保存しました。 ${error.message}`);
  }
  status(`${written}ページを保存しました。`);
}

ui.export.onclick = () => operation(async () => {
  const format = ui.imageFormat.value;
  let task;
  try {
    await exportFiles(format, async index => {
      task ??= loadPdf(await editedOutput());
      return pageImage(await task.promise, index, format);
    });
  } finally {
    await task?.destroy();
  }
});
ui.extract.onclick = () => operation(async () => {
  const pages = selectedIndices().map(index => edits[index]);
  requireNormalOutput(pages);
  const data = await composePdf(sources, pages, fontData);
  const result = await askHost('save', { filename: 'ページ抽出.pdf', data: data.toBase64() });
  if (result) status(result);
});
ui.split.onclick = () => operation(() =>
  exportFiles('pdf', async index => (await composePdf(sources, [edits[index]], fontData)).toBase64()));

function arrangeReader() {
  for (const [index, edit] of edits.entries()) {
    const target = document.getElementById(`reading-${edit.id}`);
    if (target && ui.reader.children[index] !== target) {
      ui.reader.insertBefore(target, ui.reader.children[index] ?? null);
    }
  }
}

async function refreshReader() {
  readerObserver?.disconnect();
  mountedText.clear();
  const views = await Promise.all(edits.map(async edit => {
    const page = await sourcePage(edit);
    return { edit, page, view: pageView(page, edit) };
  }));
  const observer = new IntersectionObserver(entries => {
    for (const { isIntersecting, target } of entries) {
      if (!isIntersecting) continue;
      observer.unobserve(target);
      const { edit, page, view } = views[Number(target.dataset.view)];
      stampLayer(edit.stamps, view, previewFont)
        .then(layer => readerPage(page, view, target, layer))
        .then(layer => {
          if (!target.isConnected) return;
          mountedText.set(edit.id, layer);
          updateHighlights();
        })
        .catch(error => {
          if (!target.isConnected) return;
          target.textContent = 'ページを表示できませんでした。';
          showError(error.message);
        });
    }
  }, { root: ui.preview, rootMargin: '250px 0px' });
  readerObserver = observer;
  ui.reader.replaceChildren();
  for (const [index, { edit, view }] of views.entries()) {
    const target = document.createElement('div');
    target.id = `reading-${edit.id}`;
    target.dataset.view = index;
    target.className = 'reader-page';
    target.style.width = `${view.width}px`;
    target.style.height = `${view.height}px`;
    ui.reader.append(target);
    observer.observe(target);
  }
  ui.sheet.hidden = true;
  ui.reader.hidden = false;
  document.getElementById(`reading-${current().id}`)?.scrollIntoView({ block: 'start' });
}

async function changeReading(on) {
  if (on) {
    await refreshReader();
    return;
  }
  readerObserver?.disconnect();
  ui.reader.replaceChildren();
  ui.reader.hidden = true;
  await render(current());
  drawMarkers();
}

ui.reading.onchange = () => operation(() => changeReading(ui.reading.checked));
ui.preview.addEventListener('scroll', () => {
  if (busy || !ui.reading.checked || !current()) return;
  const top = ui.preview.getBoundingClientRect().top + 24;
  const visible = [...ui.reader.children].find(item => item.getBoundingClientRect().bottom > top);
  if (!visible) return;
  const index = edits.findIndex(edit => `reading-${edit.id}` === visible.id);
  if (index < 0 || index === pageIndex) return;
  pageIndex = index;
  comparisonIsNew = false;
  refreshFiles();
  markActivePage();
  refreshNavigation();
});

function clearSearch() {
  searchHits = [];
  searchedDocument = undefined;
  matchIndex = -1;
  activeMatchToReveal = undefined;
  ui.singleText.hidden = true;
  updateHighlights();
}

function updateHighlights() {
  const matches = new Highlight();
  const active = new Highlight();
  active.priority = 1;
  for (const [index, hit] of searchHits.entries()) {
    const layer = mountedText.get(hit.pageId);
    if (!layer) continue;
    const range = hitRange(layer, hit);
    if (!range) continue;
    (index === matchIndex ? active : matches).add(range);
    if (index === activeMatchToReveal) {
      const area = ui.preview.getBoundingClientRect();
      const bounds = range.getBoundingClientRect();
      if (bounds.height && (bounds.top < area.top || bounds.bottom > area.bottom)) {
        ui.preview.scrollTop += bounds.top - area.top - area.height / 3;
      }
      if (bounds.width && (bounds.left < area.left || bounds.right > area.right)) {
        ui.preview.scrollLeft += bounds.left - area.left - 20;
      }
      activeMatchToReveal = undefined;
    }
  }
  CSS.highlights.set('pdf-search', matches);
  CSS.highlights.set('pdf-search-active', active);
}

async function goToMatch(index) {
  matchIndex = (index + searchHits.length) % searchHits.length;
  const { pageId } = searchHits[matchIndex];
  if (pageId !== current().id || !mountedText.has(pageId)) await choosePage(pageId);
  activeMatchToReveal = matchIndex;
  updateHighlights();
  status(`一致 ${matchIndex + 1} / ${searchHits.length}`);
}

ui.findForm.onsubmit = event => {
  event.preventDefault();
  operation(async () => {
    const query = ui.query.value.trim();
    if (!query) throw new Error('検索する文字を入力してください。');
    const hits = [];
    const id = owner(current());
    const candidates = ui.searchScope.value === 'all' ? edits : edits.filter(edit => owner(edit) === id);
    for (const edit of candidates) {
      const page = await sourcePage(edit);
      const { items } = await page.getTextContent();
      hits.push(...findText(items, query).map(hit => ({ ...hit, pageId: edit.id })));
    }
    clearSearch();
    searchedDocument = ui.searchScope.value === 'document' ? id : undefined;
    searchHits = hits;
    if (hits.length) await goToMatch(0);
    else status('一致する文字がありません。');
  });
};
ui.previousMatch.onclick = () => operation(() => goToMatch(matchIndex - 1));
ui.nextMatch.onclick = () => operation(() => goToMatch(matchIndex + 1));

function setSearch(open) {
  ui.searchBar.hidden = !open;
  ui.openSearch.setAttribute('aria-expanded', String(open));
  if (open) {
    ui.searchScope.value = 'document';
    ui.query.focus();
  }
  else {
    clearSearch();
    refreshControls();
    ui.openSearch.focus();
  }
}

ui.searchScope.onchange = () => {
  clearSearch();
  refreshControls();
};
ui.openSearch.onclick = () => setSearch(ui.searchBar.hidden);
ui.closeSearch.onclick = () => setSearch(false);
document.addEventListener('keydown', event => {
  if (!current() || ui.settings.open || ui.recentDialog.open || ui.renameDialog.open || !ui.contextActions.hidden || event.isComposing) return;
  if (redactionMode) {
    if (event.key === 'Escape') { event.preventDefault(); finishRedaction(); }
    return;
  }
  if (ui.closeDocumentDialog.open) return;
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
    event.preventDefault();
    ui.save.click();
  } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
    event.preventDefault();
    if (ui.searchBar.hidden) setSearch(true);
    else ui.query.focus();
  } else if (event.key === 'Escape' && !ui.searchBar.hidden) setSearch(false);
  else if ((event.ctrlKey || event.metaKey) && ['+', '=', '-'].includes(event.key)) {
    event.preventDefault();
    const steps = ['0.75', '1', '1.5', '2'];
    const position = steps.indexOf(ui.zoom.value);
    setZoom(steps[position < 0 ? 1 : Math.max(0, Math.min(steps.length - 1, position + (event.key === '-' ? -1 : 1)))]);
  } else if (!event.altKey && !event.ctrlKey && !event.metaKey &&
      !event.target.closest('input,textarea,select,[contenteditable]')) {
    if (event.key === 'PageDown' || event.key === 'PageUp') {
      event.preventDefault();
      navigateRelative(event.key === 'PageDown' ? 1 : -1);
    } else if (event.key === ' ' && !event.target.closest('button,a,summary')) {
      event.preventDefault();
      const direction = event.shiftKey ? -1 : 1;
      const maxScroll = ui.preview.scrollHeight - ui.preview.clientHeight;
      const edge = direction > 0 ? ui.preview.scrollTop >= maxScroll - 1 : ui.preview.scrollTop <= 1;
      if (edge && !ui.reading.checked) navigateRelative(direction, direction < 0);
      else ui.preview.scrollTop += direction * Math.round(ui.preview.clientHeight * .9);
    }
  }
});
function navigateRelative(direction, bottom = false) {
  const target = edits[pageIndex + direction];
  if (!target) return;
  operation(async () => {
    await choosePage(target.id);
    if (!ui.reading.checked) ui.preview.scrollTop = bottom ? ui.preview.scrollHeight : 0;
  });
}
function setZoom(value) {
  if (ui.zoom.disabled || !value || ui.zoom.value === value) return;
  ui.zoom.value = value;
  ui.zoom.onchange();
}
ui.fitWidth.onclick = () => setZoom('fit');
ui.fitPage.onclick = () => setZoom('whole');
for (const button of ui.pageForm.querySelectorAll('[data-jump]')) {
  button.onclick = () => operation(() => {
    const index = { first: 0, previous: pageIndex - 1, next: pageIndex + 1, last: edits.length - 1 }[button.dataset.jump];
    return choosePage(edits[index].id);
  });
}

ui.pageForm.onsubmit = event => {
  event.preventDefault();
  operation(async () => {
    const input = ui.pageNumber.value.trim().normalize('NFKC');
    const index = Number(input) - 1;
    if (!/^\d+$/.test(input) || !edits[index]) throw new Error('一覧にあるページ番号を入力してください。');
    await choosePage(edits[index].id);
  });
};

async function readOutline(doc, items, depth = 0) {
  const entries = [];
  for (const item of items) {
    try {
      const dest = typeof item.dest === 'string' ? await doc.getDestination(item.dest) : item.dest;
      if (Array.isArray(dest)) {
        const index = typeof dest[0] === 'number' ? dest[0] : await doc.getPageIndex(dest[0]);
        entries.push({ title: item.title, depth, index });
      }
    } catch {
      // Some PDFs retain bookmarks that point to deleted destinations.
    }
    if (item.items?.length) entries.push(...await readOutline(doc, item.items, depth + 1));
  }
  return entries;
}

async function renderOutline() {
  const generation = ++outlineGeneration;
  const sourceId = current()?.sourceId;
  if (!sourceId || ui.listMode.value !== 'outline') return;
  ui.outline.textContent = '目次を読み込み中…';
  try {
    if (!outlines.has(sourceId)) {
      const doc = await sourceTasks.get(sourceId).promise;
      outlines.set(sourceId, await readOutline(doc, await doc.getOutline() ?? []));
    }
    if (generation !== outlineGeneration) return;
    const entries = [];
    for (const entry of outlines.get(sourceId)) {
      const page = edits.find(edit => edit.sourceId === sourceId && edit.sourceIndex === entry.index);
      if (!page) continue;
      const row = document.createElement('li');
      row.style.paddingInlineStart = `${Math.min(entry.depth, 4) * 8}px`;
      const button = document.createElement('button');
      button.textContent = entry.title;
      button.onclick = () => operation(() => choosePage(page.id));
  bindContext(button, () => {
    const start = mode => operation(async () => {
      await resetPageEdit();
      await choosePage(page.id);
      if (panelStateBeforeReading) toggleViewMode();
      setPanels(!ui.filesPanel.hidden, true);
      selectTab('page');
      await activatePageEdit(mode);
    });
    return [
      ['このページを差し替える', () => start('replace')],
      ['このページを削除', () => start('delete')],
    ];
  });
      row.append(button);
      entries.push(row);
    }
    ui.outline.replaceChildren(...entries);
    if (!entries.length) ui.outline.textContent = '移動できるPDFの目次がありません。';
  } catch (error) {
    if (generation === outlineGeneration) {
      ui.outline.textContent = '目次を読み込めませんでした。';
      showError(error.message);
    }
  }
}

ui.listMode.onchange = () => {
  const displayOutline = ui.listMode.value === 'outline';
  ui.pageList.hidden = displayOutline;
  ui.outlinePanel.hidden = !displayOutline;
  renderOutline();
};

function refreshNavigation() {
  if (activeTab === 'privacy' && privacyOwner !== owner(current())) selectTab('output');
  if (searchedDocument && searchedDocument !== owner(current())) clearSearch();
  if (document.activeElement !== ui.pageNumber) ui.pageNumber.value = current() ? pageIndex + 1 : '';
  if (!current()) ui.outline.textContent = 'PDFを追加してください。';
  renderOutline();
  rememberPosition();
}

function rememberPosition() {
  clearTimeout(positionTimer);
  const generation = ++positionGeneration;
  const page = current();
  const source = sources.get(page?.sourceId);
  if (!viewSettings.restore || !source?.isPdf || source.noRestore || sources.get(owner(page))?.noRestore) return;
  const zoom = ui.zoom.value;
  const store = () => {
    if (viewSettings.restore && generation === positionGeneration && ui.zoom.value === zoom) {
      savePosition(source.viewKey, page.sourceIndex, zoom);
    }
  };
  try {
    if (source.viewKey) store();
    else positionTimer = setTimeout(async () => {
      try {
        source.viewKey ??= await pdfKey(source.data);
        store();
      } catch (error) {
        showError(error.message);
      }
    }, 100);
  } catch (error) {
    showError(error.message);
  }
}

function openSettings(focusZoom = false) {
  ui.restorePosition.checked = viewSettings.restore;
  ui.recordRecent.checked = loadRecentFiles().enabled;
  ui.defaultZoom.value = viewSettings.zoom;
  ui.themeChoice.value = viewSettings.theme;
  ui.settingsStatus.textContent = '';
  ui.settings.returnValue = '';
  ui.settings.showModal();
  if (focusZoom) ui.defaultZoom.focus();
}

ui.defaultZoom.replaceChildren(...[...ui.zoom.options].map(option => new Option(option.text, option.value)));
ui.settingsOpen.onclick = () => openSettings();
ui.startupHelp.disabled = ui.trialBuilds.disabled = ui.recentOpen.disabled = !host;
ui.projectLink.disabled = ui.copyVersion.disabled = !host;
ui.projectLink.onclick = () => askHost('project-link').catch(error => { ui.settingsStatus.textContent = error.message; });
ui.copyVersion.onclick = () => askHost('copy-text', { text: ui.buildVersion.textContent }).then(() => {
  ui.settingsStatus.textContent = 'バージョンをコピーしました。';
}).catch(error => { ui.settingsStatus.textContent = error.message; });
ui.trialBuilds.onclick = async () => {
  try { await askHost('trial-builds'); }
  catch (error) { ui.settingsStatus.textContent = error.message; }
};
ui.startupHelp.onclick = async () => {
  try { await askHost('startup-help'); }
  catch (error) { ui.settingsStatus.textContent = error.message; }
};
ui.clearRecent.onclick = () => {
  try {
    saveRecentFiles(loadRecentFiles().enabled, []);
    ui.settingsStatus.textContent = '最近開いたPDFの履歴を消去しました。';
  } catch (error) { ui.settingsStatus.textContent = error.message; }
};
function renderRecentFiles() {
  const recent = loadRecentFiles();
  const elements = recent.paths.map(path => {
    const separator = path.lastIndexOf('\\');
    const row = document.createElement('div');
    row.className = 'recent-file';
    const open = document.createElement('button');
    open.type = 'button';
    open.textContent = path.slice(separator + 1);
    open.title = path;
    const folder = document.createElement('small');
    folder.textContent = path.slice(0, separator);
    open.append(folder);
    open.onclick = () => operation(async () => {
      try {
        const openIds = [...new Set(edits.map(owner))];
        const entry = await askHost('open-recent', { path, openIds });
        if (entry.error) throw new Error(entry.error);
        if (entry.existingId) {
          const target = owner(current()) === entry.existingId
            ? current() : edits.find(page => owner(page) === entry.existingId);
          await choosePage(target.id);
          recordRecentFiles([path]);
        } else await addFiles([startupFile(entry)], [entry.id]);
        ui.recentDialog.close();
      } catch (error) {
        ui.recentStatus.textContent = `${open.firstChild.textContent} を開けませんでした。（${error.message}）`;
      }
    });
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = '履歴から削除';
    remove.setAttribute('aria-label', `${open.firstChild.textContent} を履歴から削除`);
    remove.onclick = () => {
      try {
        const latest = loadRecentFiles();
        saveRecentFiles(latest.enabled, latest.paths.filter(item => item !== path));
        renderRecentFiles();
        ui.recentDialog.querySelector('button')?.focus();
      } catch (error) { ui.recentStatus.textContent = error.message; }
    };
    row.append(open, remove);
    return row;
  });
  ui.recentList.replaceChildren(...elements);
  if (!elements.length) ui.recentList.textContent = recent.enabled ? '履歴はありません。' : '履歴の記録はオフです。';
}
ui.recentOpen.onclick = ui.railRecent.onclick = ui.emptyRecent.onclick = () => {
  ui.recentStatus.textContent = '';
  renderRecentFiles();
  ui.recentDialog.showModal();
};
ui.viewDefaults.onclick = () => openSettings(true);
ui.registerOpenWith.disabled = !host;
ui.registerOpenWith.onclick = async () => {
  ui.registerOpenWith.disabled = true;
  try {
    ui.settingsStatus.textContent = await askHost('register-open-with');
  } catch (error) {
    ui.settingsStatus.textContent = error.message;
  } finally {
    ui.registerOpenWith.disabled = false;
  }
};
ui.clearPositions.onclick = () => {
  clearTimeout(positionTimer);
  positionGeneration++;
  try {
    clearPositions();
    ui.settingsStatus.textContent = '保存した閲覧位置を消去しました。';
  } catch (error) {
    ui.settingsStatus.textContent = error.message;
  }
};
ui.settings.onclose = () => {
  if (ui.settings.returnValue !== 'save') return;
  try {
    const next = { restore: ui.restorePosition.checked, zoom: ui.defaultZoom.value, theme: ui.themeChoice.value };
    const enabling = next.restore && !viewSettings.restore;
    saveRecentFiles(ui.recordRecent.checked, loadRecentFiles().paths);
    saveSettings(next);
    viewSettings = next;
    applyTheme();
    if (!next.restore) { clearTimeout(positionTimer); positionGeneration++; }
    if (enabling) rememberPosition();
  } catch (error) {
    showError(error.message);
  }
};

function selectTab(name) {
  activeTab = name;
  ui.privacyPanel.hidden = name !== 'privacy';
  for (const tab of ui.tools.querySelectorAll('[role=tab]')) {
    const active = tab.dataset.panel === name;
    tab.setAttribute('aria-selected', String(active || (name === 'privacy' && tab.dataset.panel === 'output')));
    document.getElementById(tab.getAttribute('aria-controls')).hidden = !active;
  }
}

for (const tab of ui.tools.querySelectorAll('[role=tab]')) {
  tab.onclick = () => operation(async () => {
    if (activeTab !== tab.dataset.panel) await resetPageEdit();
    selectTab(tab.dataset.panel);
    if (current() && ui.reading.checked && activeTab === 'stamp') {
      ui.reading.checked = false;
      await changeReading(false);
    }
  });
}
selectTab('view');

function setPanels(files, tools) {
  const reading = Boolean(panelStateBeforeReading);
  ui.workspace.classList.toggle('reading-mode', reading);
  ui.workspace.classList.toggle('files-hidden', !files);
  ui.workspace.classList.toggle('tools-hidden', !tools);
  ui.filesPanel.hidden = ui.filesDivider.hidden = !files;
  ui.tools.hidden = !tools;
  ui.filesRailPanel.hidden = files || reading;
  ui.toolsRail.hidden = tools || reading;
  ui.viewMode.setAttribute('aria-pressed', String(reading));
  const label = reading ? '閲覧モードを終了' : '閲覧モード';
  ui.viewMode.querySelector('span').textContent = label;
  ui.viewMode.setAttribute('aria-label', label);
  ui.viewMode.title = label;
  ui.viewMode.querySelector('use').setAttribute('href', reading ? '#icon-fullscreen_exit' : '#icon-fullscreen');
}

ui.toggleFiles.onclick = () => {
  setPanels(false, !ui.tools.hidden);
  ui.filesRail.focus();
};
ui.filesRail.onclick = () => {
  setPanels(true, !ui.tools.hidden);
  ui.toggleFiles.focus();
};
for (const tab of ui.tools.querySelectorAll('[role=tab]')) {
  const button = document.createElement('button');
  button.append(tab.querySelector('svg').cloneNode(true));
  button.title = tab.title;
  button.setAttribute('aria-label', tab.title);
  button.onclick = () => {
    setPanels(!ui.filesPanel.hidden, true);
    tab.click();
    tab.focus();
  };
  ui.toolsRail.append(button);
}
ui.collapse.onclick = () => {
  setPanels(!ui.filesPanel.hidden, false);
  ui.toolsRail.querySelector('button').focus();
};
function toggleViewMode() {
  if (panelStateBeforeReading) {
    const { files, tools } = panelStateBeforeReading;
    panelStateBeforeReading = undefined;
    setPanels(files, tools);
  } else {
    panelStateBeforeReading = { files: !ui.filesPanel.hidden, tools: !ui.tools.hidden };
    setPanels(false, false);
  }
}
ui.viewMode.onclick = toggleViewMode;

function resizeFiles(width) {
  filesWidth = Math.min(460, Math.max(180, Math.round(width)));
  ui.workspace.style.setProperty('--files-width', `${filesWidth}px`);
  ui.filesDivider.setAttribute('aria-valuenow', filesWidth);
}

ui.filesDivider.onpointerdown = event => {
  if (event.button === 0) ui.filesDivider.setPointerCapture(event.pointerId);
};
ui.filesDivider.onpointermove = event => {
  if (ui.filesDivider.hasPointerCapture(event.pointerId)) {
    resizeFiles(event.clientX - ui.workspace.getBoundingClientRect().left);
  }
};
ui.filesDivider.onkeydown = event => {
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
  event.preventDefault();
  const widths = { ArrowLeft: filesWidth - 16, ArrowRight: filesWidth + 16, Home: 180, End: 460 };
  resizeFiles(widths[event.key]);
};

let resizeTimer;
let lastPreviewSize;
function renderResizedPreview() {
  if (!current() || redactionMode || !['fit', 'whole'].includes(ui.zoom.value)) return;
  if (busy) {
    resizeTimer = setTimeout(renderResizedPreview, 100);
    return;
  }
  ui.zoom.onchange();
}
new ResizeObserver(() => {
  const size = `${ui.preview.clientWidth}x${ui.preview.clientHeight}`;
  if (size === lastPreviewSize) return;
  lastPreviewSize = size;
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(renderResizedPreview, 120);
}).observe(ui.preview);

function startupFile(entry) {
  return new File([Uint8Array.fromBase64(entry.data)], entry.name, { type: 'application/pdf' });
}

refreshPresets();
if (host) operation(async () => {
  const errors = [];
  ui.buildVersion.textContent = await askHost('build-version').catch(() => '') ?? '';
  try {
    presets = JSON.parse(await askHost('load-presets'));
    refreshPresets();
  } catch (error) {
    errors.push(error.message);
  }
  const options = await askHost('startup-options') ?? {};
  if (options.view) toggleViewMode();
  if (options.zoom != null) ui.zoom.value = options.zoom;
  const files = [];
  const ids = [];
  for (let entry = await askHost('startup-next'); entry; entry = await askHost('startup-next')) {
    if (entry.error) {
      errors.push(`${entry.name}（${entry.error}）`);
    } else {
      files.push(startupFile(entry));
      ids.push(entry.id);
    }
  }
  await addFiles(files, ids, options);
  if (errors.length) showError([ui.errorMessage.textContent, ...errors].filter(Boolean).join('\n'));
});
