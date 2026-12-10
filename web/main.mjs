import { createMediator, mountRoot, requestOperation } from './ui-root.mjs';
import { EncryptedPDFError } from 'pdf-lib';
import { getDocument, GlobalWorkerOptions } from 'pdfjs-dist';
import { createStampFont, defaultStampColor, documentProperties, isShape, normalizeAngle, removeDocumentMetadata } from './pdf.mjs';
import { transformDeskew } from './deskew.mjs';
import { checkDeskewPages, composePdf, inputPdf, movePage, placePreset, presetStamps, sourcePageCount } from './project.mjs';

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

const labels = { check: 'チェックマーク', fax: 'FAX番号', note: 'テキストボックス', line: '線', arrow: '矢印', rectangle: '四角', highlight: 'ハイライト' };
const examples = { check: '', fax: 'FAX 000-0000-0000', note: '営業所の皆さまへ\n月次資料をご確認ください。\n確認後、ご返信をお願いします。' };
let viewport;
let outputBytes;
const sourceTasks = new Map();
const previewFonts = new Map();
const thumbnailRows = new Map();
let readerObserver;
let activeTab = 'pages';
let sidebarExpanded = true;
let panelStateBeforeReading;
let filesWidth = 253;
let sources = new Map();
let presets = [];
const outputSelection = new Set();
const editSelection = new Set();
let exportSelection = outputSelection;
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
ui.reading.checked = viewSettings.continuous;

let selectionMode;
let pageEdit;
let pendingSource;
let organizerOwner;
let organizerReader;
let merging = false;
let mergeReader;
let organizerWasContinuous = false;
let outlineShown = false;
const redactions = new Map();
let redactionMode = false;
let redactionDrag;
let savingPublicCopy = false;
let privacyOwner;
const owner = page => page?.documentId ?? page?.sourceId;
const current = () => edits[pageIndex];
const pagesFor = id => edits.filter(page => owner(page) === id);
const visiblePages = () => pagesFor(owner(current()));
const status = message => { ui.status.textContent = message; };
let noticeTimer;
function showNotice(message, path) {
  status(message);
  clearTimeout(noticeTimer);
  ui.noticeMessage.textContent = message;
  ui.noticeSaveFolder.hidden = !path;
  ui.noticeSaveFolder.onclick = path ? () => openSavedFolder(path) : null;
  ui.repairNotice.hidden = false;
  noticeTimer = setTimeout(() => { ui.repairNotice.hidden = true; }, 6500);
}

let deskewPageId;
let deskewDocumentId;
let guidePosition = 50;
const deskewSelected = new Set();

function displayDeskew() {
  return !ui.deskewPanel.hidden && deskewPageId === current()?.id
    ? Number(ui.deskewAngle.value) : current()?.deskew ?? 0;
}

function setGuidePosition(value) {
  guidePosition = Math.max(0, Math.min(100, Math.round(value)));
  ui.deskewGuide.style.top = `${guidePosition}%`;
  ui.deskewGuide.setAttribute('aria-valuenow', guidePosition);
  ui.deskewGuide.setAttribute('aria-valuetext', `上端から${guidePosition}%`);
}

function moveGuide(event) {
  const rect = ui.sheet.getBoundingClientRect();
  if (rect.height) setGuidePosition(100 * (event.clientY - rect.top) / rect.height);
}

ui.deskewGuide.onpointerdown = event => {
  if (event.button !== 0 || busy) return;
  ui.deskewGuide.focus({ preventScroll: true });
  ui.deskewGuide.setPointerCapture(event.pointerId);
  moveGuide(event);
};
ui.deskewGuide.onpointermove = event => {
  if (ui.deskewGuide.hasPointerCapture(event.pointerId)) moveGuide(event);
};
ui.deskewGuide.onkeydown = event => {
  const positions = { ArrowUp: guidePosition - 1, ArrowDown: guidePosition + 1,
    PageUp: guidePosition - 10, PageDown: guidePosition + 10, Home: 0, End: 100 };
  if (!(event.key in positions)) return;
  event.preventDefault();
  event.stopPropagation();
  setGuidePosition(positions[event.key]);
};

function deskewTargets() {
  const scope = ui.deskewScope.value;
  if (scope === 'page') return current() ? [current()] : [];
  return visiblePages().filter(page => scope === 'all' || deskewSelected.has(page.id));
}

function syncDeskew() {
  const open = !ui.deskewPanel.hidden && Boolean(current());
  if (open && deskewDocumentId !== owner(current())) {
    deskewDocumentId = owner(current());
    deskewSelected.clear();
  }
  if (open && deskewPageId !== current().id) {
    deskewPageId = current().id;
    ui.deskewAngle.value = current().deskew ?? 0;
  }
  if (open && ui.deskewScope.value === 'selected') {
    const pages = visiblePages();
    const signature = pages.map(page => page.id).join('/');
    if (ui.deskewPages.dataset.pages !== signature) {
      ui.deskewPages.dataset.pages = signature;
      ui.deskewPages.replaceChildren(...pages.map((page, index) => {
        const label = document.createElement('label');
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.checked = deskewSelected.has(page.id);
        checkbox.onchange = () => {
          if (checkbox.checked) deskewSelected.add(page.id);
          else deskewSelected.delete(page.id);
          syncDeskew();
        };
        label.append(checkbox, ` ${index + 1}`);
        return label;
      }));
    }
  }
  ui.deskewSelection.hidden = ui.deskewScope.value !== 'selected';
  const draft = Number(ui.deskewAngle.value);
  ui.deskewValue.value = `${draft.toFixed(1)}°`;
  ui.deskewApply.disabled = !open || busy || !deskewTargets().some(page => (page.deskew ?? 0) !== draft);
  ui.deskewGuide.hidden = !open || !ui.deskewGuideToggle.checked;
  if (viewport) transformDeskew(ui.sheetContent, displayDeskew());
}

function closeDeskew() {
  if (ui.deskewPanel.hidden) return;
  ui.deskewPanel.hidden = true;
  ui.deskewOpen.setAttribute('aria-expanded', 'false');
  deskewPageId = undefined;
  syncDeskew();
}

function toggleDeskew() {
  if (!ui.deskewPanel.hidden) {
    closeDeskew();
    return;
  }
  return operation(() => openDeskew(true));
}

async function openDeskew(focus = false) {
  if (panelStateBeforeReading) toggleViewMode();
  if (ui.reading.checked) {
    ui.reading.checked = false;
    await changeReading(false);
  }
  setSidebar('scan');
  placing = false;
  ui.deskewPanel.hidden = false;
  ui.deskewOpen.setAttribute('aria-expanded', 'true');
  setGuidePosition(guidePosition);
  syncDeskew();
  if (focus) ui.deskewAngle.focus();
}
ui.deskewOpen.onclick = () => requestOperation(ui.deskewOpen, 'toggle-deskew');
ui.deskewClose.onclick = () => requestOperation(ui.deskewClose, 'close-deskew');
ui.deskewAngle.oninput = ui.deskewScope.onchange = ui.deskewGuideToggle.onchange = syncDeskew;
ui.deskewZero.onclick = () => { ui.deskewAngle.value = 0; syncDeskew(); };
async function applyDeskew() {
  const angle = Number(ui.deskewAngle.value);
  const targets = deskewTargets().filter(page => (page.deskew ?? 0) !== angle);
  if (!targets.length) return;
  if (angle) await checkDeskewPages(sources, targets);
  const ids = new Set(targets.map(page => page.id));
  deskewPageId = undefined;
  await commit(edits.map(page => ids.has(page.id) ? { ...page, deskew: angle } : page),
    sources, current().id, selected?.id, true);
  status(`${targets.length}ページに傾き補正を適用しました。`);
}
ui.deskewApply.onclick = () => requestOperation(ui.deskewApply, 'apply-deskew');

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

const root = document.body;
const mediator = createMediator({
  readState: () => ({
    documentId: owner(current()),
    pageId: current()?.id,
    isPdf: Boolean(sources.get(owner(current()))?.isPdf),
    continuousReading: ui.reading.checked,
    placingStamp: placing,
    selectedStampId: selected?.id,
    stampCount: current()?.stamps.length ?? 0,
    get stampIds() { return current()?.stamps.map(stamp => stamp.id) ?? []; },
    deskewOpen: !ui.deskewPanel.hidden,
    canUseHost: Boolean(host),
    editingPages: Boolean(organizerOwner),
    selectingPages: Boolean(selectionMode),
    get thumbnailPageIds() { return (selectionMode === 'output' ? edits : visiblePages()).map(page => page.id); },
    merging,
    markingRedaction: redactionMode,
    busy,
    modalOpen: !ui.contextActions.hidden || Boolean(root.querySelector('dialog[open]')),
  }),
  runPrint: id => operation(() => {
    if (!ui.fileMenu.hidden) setFileMenu(false);
    return outputDocument('print', id);
  }),
  saveDocument: id => operation(() => outputDocument('save', id)),
  writeStamp,
  scanDocument(type, id) {
    if (type === 'toggle-deskew') return toggleDeskew();
    if (type === 'close-deskew') {
      closeDeskew();
      ui.deskewOpen.focus();
      return;
    }
    return operation(type === 'apply-deskew' ? applyDeskew : () => repairDocument(id));
  },
  openOrganizer: () => operation(openOrganizer),
  returnFromOrganizer: () => operation(async () => {
    await returnFromOrganizer();
    ui.toolbarEdit.focus();
  }),
  openMerge: showMerge,
  returnFromMerge: () => {
    leaveMerge();
    ui.fileMenuToggle.focus();
  },
  selectPage: id => operation(() => selectThumbnailPage(id)),
  editThumbnail: (type, id) => operation(() => editThumbnail(type, id)),
  rotatePage: (id, angle) => operation(() => rotateDocumentPages(new Set([id]), angle)),
  deletePage: id => operation(async () => {
    if (await deleteDocumentPages(new Set([id]))) {
      thumbnailRows.get(current()?.id)?.button.focus({ preventScroll:true });
    }
  }),
});
mountRoot(root, mediator);

function refreshControls() {
  for (const name of ['zoom', 'zoomIn', 'zoomOut', 'kind', 'size', 'add', 'stamps',
    'rotation', 'startInsert', 'startReplace', 'filename', 'color', 'export', 'extract', 'split',
    'reading', 'query', 'find', 'searchScope', 'imageFormat', 'imageScope']) {
    ui[name].disabled = busy || !current() || redactionMode;
  }
  ui.openFiles.disabled = ui.emptyOpen.disabled = ui.open.disabled = busy || redactionMode;
  ui.emptyRecent.disabled = ui.recentOpen.disabled = !host || busy || redactionMode;
  const inWorkspace = Boolean(organizerOwner) || merging;
  ui.print.disabled = mediator.printPresentation().disabled;
  const documentView = mediator.documentPresentation();
  ui.toolbarSave.disabled = ui.save.disabled = documentView.saveDisabled;
  ui.pageForm.hidden = !current() || inWorkspace;
  const workspaceView = mediator.workspacePresentation();
  ui.toolbarEdit.disabled = workspaceView.editDisabled;
  ui.toolbarEdit.setAttribute('aria-pressed', String(workspaceView.editingPages));
  ui.mergeSave.disabled = workspaceView.mergeDisabled;
  ui.mergeWorkspace.inert = ui.mergeInput.inert = busy;
  ui.documentTabs.inert = merging || redactionMode;
  ui.privacyBack.disabled = busy || redactionMode;
  ui.undo.disabled = busy || !undoStack.length || Boolean(pageEdit);
  ui.redo.disabled = busy || !redoStack.length || Boolean(pageEdit);
  const list = visiblePages();
  const thumbnailView = mediator.thumbnailPresentation(list.length);
  for (const { actions, commands } of thumbnailRows.values()) {
    actions.hidden = thumbnailView.hidden;
    for (const { command, angle } of commands) {
      command.disabled = !angle && thumbnailView.deleteDisabled;
      command.setAttribute('aria-disabled', String(thumbnailView.busy || command.disabled));
    }
  }
  const position = list.indexOf(current());
  ui.pageNumber.disabled = busy || !current();
  for (const button of ui.pageForm.querySelectorAll('[data-jump]')) {
    const step = button.dataset.jump;
    button.disabled = busy || !current() || (['first', 'previous'].includes(step) && position === 0)
      || (['last', 'next'].includes(step) && position === list.length - 1);
  }
  ui.pageSlider.max = Math.max(1, list.length);
  ui.pageSlider.value = Math.max(1, position + 1);
  ui.pageSlider.disabled = busy || list.length < 2;
  ui.sidebarSwitch.inert = busy || redactionMode;
  ui.organizerBatch.inert = busy;
  ui.mergeSave.inert = busy || redactionMode;
  const searchUnavailable = !current() || inWorkspace || redactionMode;
  if (searchUnavailable && !ui.searchBar.hidden) setSearch(false, { focus:false, refresh:false });
  ui.openSearch.disabled = ui.sidebarQuery.disabled = searchUnavailable;
  ui.toolbarOpen.disabled = ui.openFiles.disabled || merging;
  ui.sidebarSearch.disabled = searchUnavailable || busy;
  ui.viewMode.disabled = inWorkspace || redactionMode;
  ui.settingsOpen.disabled = redactionMode;
  ui.pageTotal.textContent = list.length ? `/ ${list.length}` : '';
  const checked = list.filter(page => editSelection.has(page.id)).length;
  ui.organizerCount.textContent = `${checked}ページを選択中`;
  ui.organizerBack.disabled = ui.organizerAll.disabled = busy;
  ui.organizerAll.checked = checked > 0 && checked === list.length;
  ui.organizerAll.indeterminate = checked > 0 && checked < list.length;
  ui.organizerBatch.hidden = Boolean(pageEdit);
  ui.organizerActions.hidden = !checked;
  ui.rotateChecked.disabled = ui.duplicate.disabled = busy || !checked;
  ui.moveChecked.disabled = ui.moveTarget.disabled = busy || !checked || checked === list.length;
  ui.moveTarget.max = Math.max(1, list.length - checked + 1);
  ui.exclude.disabled = busy || !checked || checked === list.length;
  ui.up.disabled = busy || !list.some((page, index) => index > 0 && editSelection.has(page.id) && !editSelection.has(list[index - 1].id));
  ui.down.disabled = busy || !list.some((page, index) => index + 1 < list.length && editSelection.has(page.id) && !editSelection.has(list[index + 1].id));
  ui.previousMatch.disabled = ui.nextMatch.disabled = busy || !searchHits.length;
  ui.matchCount.textContent = searchHits.length ? `${matchIndex + 1} / ${searchHits.length}` : '一致なし';
  ui.add.disabled = documentView.writeDisabled;
  ui.applyPreset.disabled = documentView.writeDisabled || !ui.presets.value;
  ui.stampOpacityValue.value = ui.stampOpacity.value + '%';
  const shape = isShape(ui.kind.value);
  ui.font.disabled = busy || !current() || ui.kind.value === 'check' || shape;
  ui.shapeSize.hidden = !shape;
  ui.fontSizeRow.hidden = shape;
  ui.shapeHeightRow.hidden = !['rectangle', 'highlight'].includes(ui.kind.value);
  ui.stampOpacity.disabled = ui.shapeWidth.disabled = ui.shapeHeight.disabled = busy || !current();
  ui.bringFront.disabled = ui.sendBack.disabled = documentView.stackDisabled;
  ui.privacyOpen.disabled = busy || !current() || redactionMode;
  if (redactionMode) {
    ui.pages.inert = ui.files.inert = ui.documentTabs.inert = ui.pageForm.inert = ui.tools.inert = true;
    ui.openFiles.disabled = ui.open.disabled = ui.openSearch.disabled = true;
  } else {
    ui.files.inert = ui.pageForm.inert = ui.tools.inert = false;
  }
  ui.rename.disabled = busy || !sources.get(owner(current()))?.renameable;
  ui.savePreset.disabled = busy || !current()?.stamps.length;
  ui.deletePreset.disabled = busy || !ui.presets.value;
  ui.pages.inert = busy;
  ui.copy.disabled = busy || !current() || ui.kind.value === 'check' || shape;
  ui.edit.disabled = ui.delete.disabled = documentView.changeStampDisabled;
  refreshScopeSummary();
  refreshPageEditControls();
  if (!ui.deskewPanel.hidden && (inWorkspace || redactionMode || ui.reading.checked || !current())) closeDeskew();
  ui.deskewOpen.disabled = documentView.deskewDisabled;
  syncDeskew();
  ui.repairPdf.disabled = documentView.repairDisabled;
  ui.fileMenuToggle.disabled = busy || merging || redactionMode;
  ui.closeActiveDocument.disabled = !current() || busy || merging || redactionMode;
  for (const tab of sidebarTabs) tab.disabled = merging && tab !== ui.sidebarOutput;
  for (const item of ui.fileMenu.querySelectorAll('[data-command]')) {
    const target = document.getElementById(item.dataset.command);
    item.disabled = busy || redactionMode || target.disabled || (!current() && item.dataset.command !== 'open-files' && item.dataset.command !== 'recent-open');
  }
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
    selectWritingTool('select');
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
      if (!ui.deskewPanel.hidden) return;
      if (busy || event.button !== 0) return;
      event.stopPropagation();
      const shape = [...ui.stampPreview.querySelectorAll('[data-stamp]')].find(node => node.dataset.stamp === stamp.id);
      drag = { stamp, pageId:current().id, marker, shape, pointer: event.pointerId, x: event.clientX, y: event.clientY };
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
  transformDeskew(ui.sheetContent, edit.deskew);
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
    editChecked: new Set(editSelection), outputChecked: new Set(outputSelection) };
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
  deskewPageId = undefined;
  await commit(next.pages, next.sources, next.activeId, next.stampId);
  from.pop();
  to.push(before);
  editSelection.clear();
  outputSelection.clear();
  for (const id of next.editChecked) if (organizerOwner && pagesFor(organizerOwner).some(page => page.id === id)) editSelection.add(id);
  for (const id of next.outputChecked) outputSelection.add(id);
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
  if (organizerOwner && organizerOwner !== owner(current())) await leaveOrganizer();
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
  const rect = ui.sheet.getBoundingClientRect();
  const { width, height } = viewport;
  const angle = current()?.deskew ?? 0;
  const radians = angle * Math.PI / 180;
  const dx = event.clientX - rect.left - width / 2;
  const dy = event.clientY - rect.top - height / 2;
  const x = Math.cos(radians) * dx + Math.sin(radians) * dy + width / 2;
  const y = -Math.sin(radians) * dx + Math.cos(radians) * dy + height / 2;
  const [pdfX, pdfY] = viewport.convertToPdfPoint(
    Math.max(0, Math.min(width, x)), Math.max(0, Math.min(height, y)));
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

async function validatePdf(data) {
  const count = await sourcePageCount(data);
  if (!count) throw new Error('ページがありません。');
  const task = loadPdf(data);
  try {
    const document = await task.promise;
    if (document.numPages !== count) throw new Error('PDFのページ構成を読み取れません。');
    await document.getPage(1);
    return count;
  } finally {
    await task.destroy();
  }
}

async function repairBytes(data) {
  if (data.length > 128 * 1024 * 1024) throw new Error('修復できるPDFは128 MiBまでです。');
  status('PDFを修復しています…');
  const result = await askHost('repair-pdf', { data: data.toBase64() });
  const repaired = Uint8Array.fromBase64(result.data);
  const count = await validatePdf(repaired);
  return { data: repaired, count, warnings: result.warnings };
}

function repairFilename(name) {
  const stem = name.replace(/\.pdf$/i, '');
  return stem.endsWith('_修復') ? stem + '.pdf' : stem + '_修復.pdf';
}

async function addFiles(files, nativeIds, options = {}) {
  if (!files.length || merging) return;
  await leaveOrganizer();
  await resetPageEdit();
  const ids = nativeIds ?? files.map(() => crypto.randomUUID());
  const registered = nativeIds ?? (host?.postMessageWithAdditionalObjects
    ? await askHost('register', { ids }, files).catch(() => []) : []);
  const next = [...edits];
  const nextSources = new Map(sources);
  const failures = [];
  const opened = [];
  const repairs = [];
  for (const [index, file] of files.entries()) {
    try {
      const isPdf = /\.pdf$/i.test(file.name);
      let data = await inputPdf(file.name, new Uint8Array(await file.arrayBuffer()));
      let count;
      let repaired = options.repaired === true;
      try {
        count = isPdf ? await validatePdf(data) : await sourcePageCount(data);
        if (!count) throw new Error('ページがありません。');
      } catch (error) {
        if (!isPdf || !host || repaired || error instanceof EncryptedPDFError || error.name === 'PasswordException') throw error;
        try {
          const result = await repairBytes(data);
          ({ data, count } = result);
          repaired = true;
          repairs.push(result.warnings);
        } catch (repairError) {
          showNotice('PDFを修復できませんでした。');
          throw repairError;
        }
      }
      const sourceId = ids[index];
      nextSources.set(sourceId, { data, name: file.name, isPdf, repaired, pageCount: count,
        renameable: !repaired && registered.includes(sourceId), saveSourceId: options.saveSourceId ?? sourceId, noRestore: options.noRestore === true });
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
      if (nextSources.get(id)?.isPdf && !nextSources.get(id).repaired) savedDocuments.set(id, addedPages.filter(page => owner(page) === id));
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
  if (repairs.length) showNotice(repairs.some(Boolean)
    ? '警告のあるPDFを修復して開きました。内容を確認し、別名で保存してください。'
    : 'PDFを修復して開きました。別名で保存できます。');
  if (failures.length) showError(`PDFを開く際に確認が必要な項目があります。\n${failures.join('\n')}`);
  return opened.length;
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
  refreshSaveLocation();
  refreshControls();
}

async function choosePage(id, { preserveScroll = false } = {}) {
  const index = edits.findIndex(page => page.id === id);
  if (index < 0) return;
  const switching = owner(edits[index]) !== owner(current());
  if (switching && organizerOwner) await leaveOrganizer();
  if (ui.reading.checked && switching) {
    pageIndex = index;
    await refreshReader();
  } else if (ui.reading.checked) {
    document.getElementById(`reading-${id}`)?.scrollIntoView({ block: 'start' });
  } else {
    await render(edits[index]);
    if (!preserveScroll) ui.preview.scrollTo(0, 0);
  }
  pageIndex = index;
  refreshFiles();
  refreshPages();
  chooseStamp();
  refreshNavigation();
}

function markActivePage() {
  for (const button of ui.pages.querySelectorAll('.page-button')) {
    button.setAttribute('aria-current', String(button.dataset.id === current().id));
  }
}

async function drawThumbnail(edit, target, sourceMap = sources) {
  const page = await sourcePage(edit, sourceMap);
  const rotation = normalizeAngle(page.rotate + edit.rotation);
  const natural = page.getViewport({ scale: 1, rotation });
  const view = page.getViewport({ scale: 168 / Math.max(natural.width, natural.height), rotation });
  let canvas = target.querySelector('canvas');
  if (!canvas || target.dataset.rotation !== `${edit.sourceId}/${edit.sourceIndex}/${rotation}`) {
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
  const number = target.querySelector('.thumbnail-number');
  const content = document.createElement('div');
  content.className = 'deskew-thumbnail';
  content.append(canvas, layer);
  transformDeskew(content, edit.deskew);
  target.replaceChildren(content, ...(number ? [number] : []));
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
  button.onclick = () => requestOperation(button, 'select-thumbnail', { pageId:page.id });
  bindPageActions(button, page.id);
  const grip = document.createElement('button');
  grip.className = 'page-grip';
  grip.textContent = '⠿';
  grip.title = 'ドラッグまたは矢印キーで移動';
  grip.draggable = true;
  grip.ondragstart = event => {
    draggedPage = page.id;
    event.dataTransfer.setData('text/plain', page.id);
    event.dataTransfer.effectAllowed = 'move';
  };
  grip.ondragend = () => { draggedPage = undefined; };
  grip.onkeydown = event => {
    const direction = { ArrowLeft:-1, ArrowUp:-1, ArrowRight:1, ArrowDown:1 }[event.key];
    if (!direction) return;
    event.preventDefault();
    const list = visiblePages();
    const target = list[list.findIndex(item => item.id === page.id) + direction];
    if (target) reorder(page.id, target.id, direction > 0);
  };
  row.ondragover = event => { if (organizerOwner && draggedPage && !pageEdit) event.preventDefault(); };
  row.ondrop = event => {
    if (!organizerOwner || !draggedPage || pageEdit) return;
    event.preventDefault();
    const rect = row.getBoundingClientRect();
    reorder(draggedPage, page.id, event.clientX > rect.left + rect.width / 2);
  };
  const actions = document.createElement('div');
  actions.className = 'thumbnail-actions';
  const commands = [
    [-90, 'rotate_left', '左へ90°回転'],
    [90, 'rotate_right', '右へ90°回転'],
    [0, 'delete', '削除'],
  ].map(([angle, icon, label]) => {
    const command = document.createElement('button');
    command.type = 'button';
    command.innerHTML = `<svg class="ui-icon" aria-hidden="true"><use href="#icon-${icon}"></use></svg>`;
    command.onclick = () => requestOperation(command, angle ? 'rotate-thumbnail' : 'delete-thumbnail', { pageId:page.id, angle });
    actions.append(command);
    return { command, label, angle };
  });
  row.append(included, button, grip, actions);
  return { row, button, included, title, thumbnail, number, badge, grip, actions, commands };
}

async function selectThumbnailPage(id) {
  if (organizerOwner && pageEdit) {
    const scroll = ui.preview.scrollTop;
    pageEdit.id = id;
    await choosePage(id, { preserveScroll:true });
    ui.preview.scrollTop = scroll;
    return;
  }
  if (organizerOwner) {
    thumbnailRows.get(id)?.included.click();
    return;
  }
  await choosePage(id);
}

function refreshPages() {
  const ids = new Set(edits.map(page => page.id));
  for (const [id, entry] of thumbnailRows) {
    if (ids.has(id)) continue;
    thumbnailVisibility.unobserve(entry.thumbnail);
    entry.row.remove();
    thumbnailRows.delete(id);
  }
  const list = selectionMode === 'output' ? edits : visiblePages();
  const shown = new Set(list.map(page => page.id));
  for (const [id, entry] of thumbnailRows) {
    if (shown.has(id) || !entry.row.isConnected) continue;
    thumbnailVisibility.unobserve(entry.thumbnail);
    entry.row.remove();
    entry.thumbnail.dataset.stale = 'true';
  }
  const numbersByDocument = new Map();
  for (const [index, page] of list.entries()) {
    if (!thumbnailRows.has(page.id)) thumbnailRows.set(page.id, createThumbnailRow(page));
    const entry = thumbnailRows.get(page.id);
    const id = owner(page);
    const number = (numbersByDocument.get(id) ?? 0) + 1;
    numbersByDocument.set(id, number);
    const filename = sources.get(id).name;
    entry.title.textContent = `${number}. ${filename} / ${page.sourceIndex + 1}`;
    entry.number.textContent = number;
    for (const { command, label } of entry.commands) {
      command.title = `${number}ページ目を${label}`;
      command.setAttribute('aria-label', command.title);
    }
    entry.button.title = entry.title.textContent;
    entry.button.setAttribute('aria-label', entry.title.textContent);
    entry.included.checked = exportSelection.has(page.id);
    entry.included.setAttribute('aria-label', `${filename} の ${number}ページ目を選択`);
    entry.grip.hidden = !organizerOwner || Boolean(pageEdit);
    entry.grip.setAttribute('aria-label', `${index + 1}ページ目を移動`);
    const old = thumbnailEdits.get(entry.thumbnail);
    if (entry.thumbnail.dataset.stale || old?.sourceId !== page.sourceId || old?.sourceIndex !== page.sourceIndex || old?.rotation !== page.rotation || old?.deskew !== page.deskew || old?.stamps !== page.stamps) {
      delete entry.thumbnail.dataset.stale;
      thumbnailEdits.set(entry.thumbnail, page);
      thumbnailVisibility.observe(entry.thumbnail);
    }
    if (ui.pages.children[index] !== entry.row) {
      const focused = entry.row.contains(document.activeElement) ? document.activeElement : undefined;
      ui.pages.insertBefore(entry.row, ui.pages.children[index] ?? null);
      focused?.focus({ preventScroll:true });
    }
  }
  if (current()) markActivePage();
}

function bindPageActions(button, id) {
  bindContext(button, () => [
    ...(organizerOwner ? [['このページを閲覧', () => requestOperation(button, 'view-thumbnail', { pageId:id })]] : []),
    ['このページを差し替える', () => requestOperation(button, 'replace-thumbnail', { pageId:id })],
    ['このページを削除…', () => requestOperation(button, 'prepare-thumbnail-deletion', { pageId:id })],
  ]);
}

async function editThumbnail(type, id) {
  if (type === 'view-thumbnail') {
    await leaveOrganizer();
    await choosePage(id);
    ui.preview.focus();
    return;
  }
  await choosePage(id);
  await openOrganizer();
  if (type === 'replace-thumbnail') {
    await activatePageEdit('replace');
    return;
  }
  editSelection.add(id);
  refreshPages();
  refreshControls();
  ui.exclude.focus();
}

function reorder(from, to, after) {
  if (from === to || pageEdit || !organizerOwner) return;
  operation(() => {
    const list = visiblePages();
    if (!list.some(page => page.id === from) || !list.some(page => page.id === to)) return;
    movePage(list, from, to, after);
    return commitDocumentOrder(list);
  });
}

function commitDocumentOrder(order) {
  let index = 0;
  const next = edits.map(page => owner(page) === organizerOwner ? order[index++] : page);
  if (next.every((page, position) => page === edits[position])) return;
  const active = current();
  recordEdit();
  edits = next;
  pageIndex = edits.indexOf(active);
  outputBytes = undefined;
  clearSearch();
  refreshPages();
  refreshNavigation();
  status('ページの順番を変更しました。');
}

function setPageListStyle(list) {
  ui.pages.classList.toggle('list-view', list);
  ui.thumbnailView.setAttribute('aria-pressed', String(!list));
  ui.listView.setAttribute('aria-pressed', String(list));
}
ui.thumbnailView.onclick = () => setPageListStyle(false);
ui.listView.onclick = () => setPageListStyle(true);
ui.openFiles.onclick = ui.emptyOpen.onclick = () => ui.open.click();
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
function stepSelectedPages(direction) {
  const list = visiblePages();
  for (let index = direction < 0 ? 1 : list.length - 2; index >= 0 && index < list.length; index -= direction) {
    const next = index + direction;
    if (list[next] && editSelection.has(list[index].id) && !editSelection.has(list[next].id)) {
      [list[index], list[next]] = [list[next], list[index]];
    }
  }
  return commitDocumentOrder(list);
}
ui.up.onclick = () => operation(() => stepSelectedPages(-1));
ui.down.onclick = () => operation(() => stepSelectedPages(1));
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
  await leaveOrganizer();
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
      outputSelection.delete(page.id);
      editSelection.delete(page.id);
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
  outputSelection.clear();
  editSelection.clear();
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
  status('開いているPDFはありません。');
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
  selectionMode = mode;
  exportSelection = mode === 'batch' ? editSelection : outputSelection;
  ui.pages.classList.toggle('selecting', Boolean(mode) && !pageEdit);
  ui.pages.classList.toggle('output-picking', mode === 'output');
  ui.selectForOutput.setAttribute('aria-pressed', String(mode === 'output'));
  ui.selectForOutput.textContent = mode === 'output' ? '出力ページの選択を閉じる' : '出力するページを選ぶ';
  refreshPages();
  refreshControls();
}

function refreshPageEditControls() {
  const list = visiblePages();
  const target = list.find(page => page.id === pageEdit?.id);
  const replacing = pageEdit?.mode === 'replace';
  const ready = Boolean(pendingSource && target);
  const number = list.indexOf(target) + 1;
  ui.pageEdit.hidden = !pageEdit;
  ui.startInsert.setAttribute('aria-expanded', String(pageEdit?.mode === 'insert'));
  ui.startReplace.setAttribute('aria-expanded', String(replacing));
  ui.sourcePageRow.hidden = !ready || pendingSource.count <= 1;
  ui.insertPositionRow.hidden = pageEdit?.mode !== 'insert';
  ui.applyPageEdit.textContent = replacing ? '差し替えを適用' : 'ページを追加';
  ui.applyPageEdit.disabled = busy || !ready;
  ui.editFile.disabled = ui.sourcePage.disabled = busy;
  ui.incomingPreview.hidden = !ready;
  ui.pageEditSummary.textContent = !target ? '' : replacing
    ? `差し替え前 ${number}ページ目${ready ? ` → 差し替え後 ${pendingSource.name} の ${Number(ui.sourcePage.value) + 1}ページ目` : ''}`
    : `挿入位置 ${ui.insertPosition.value === 'end' ? '文書の末尾' : number + 'ページ目' + (ui.insertPosition.value === 'before' ? 'の前' : 'の後')}`;
  for (const [id, row] of thumbnailRows) {
    row.included.hidden = !selectionMode || Boolean(pageEdit);
    row.included.checked = exportSelection.has(id);
    row.badge.hidden = !replacing || id !== target?.id;
  }
  ui.pages.classList.toggle('selecting', Boolean(selectionMode) && !pageEdit);
}

async function previewIncoming() {
  if (!pendingSource) return;
  const edit = { sourceId: pendingSource.id, sourceIndex: Number(ui.sourcePage.value), rotation:0, stamps:[] };
  thumbnailEdits.set(ui.incomingPreview, edit);
  await drawThumbnail(edit, ui.incomingPreview, new Map(sources).set(pendingSource.id, pendingSource));
}

async function resetPageEdit() {
  const old = pendingSource;
  pendingSource = pageEdit = undefined;
  ui.editFile.value = '';
  thumbnailEdits.delete(ui.incomingPreview);
  ui.incomingPreview.replaceChildren();
  if (old && !sources.has(old.id)) {
    const task = sourceTasks.get(old.id);
    sourceTasks.delete(old.id);
    await task?.destroy();
  }
  refreshPages();
  refreshControls();
}

function captureReader() {
  return { id:current()?.id, position:visiblePages().indexOf(current()), scroll:ui.preview.scrollTop,
    category:activeTab, expanded:sidebarExpanded };
}

async function openOrganizer() {
  if (organizerOwner || merging || !current()) return;
  organizerReader = captureReader();
  organizerWasContinuous = ui.reading.checked;
  if (organizerWasContinuous) {
    ui.reading.checked = false;
    await changeReading(false);
  }
  if (!ui.searchBar.hidden) setSearch(false);
  organizerOwner = owner(current());
  setSidebar('pages');
  ui.organizerDocument.textContent = sources.get(organizerOwner).name;
  ui.workspace.classList.add('organizing');
  ui.organizer.hidden = false;
  ui.organizerPages.append(ui.pages);
  editSelection.clear();
  setSelectionMode('batch');
  ui.organizerHeading.focus();
}

async function leaveOrganizer() {
  if (!organizerOwner) return;
  organizerOwner = undefined;
  ui.organizer.hidden = true;
  ui.workspace.classList.remove('organizing');
  ui.pageList.append(ui.pages);
  editSelection.clear();
  setSelectionMode(undefined);
  await resetPageEdit();
  setSidebar(organizerReader.category, organizerReader.expanded);
  if (organizerWasContinuous && current()) {
    ui.reading.checked = true;
    await changeReading(true);
  }
}

async function activatePageEdit(mode) {
  await resetPageEdit();
  pageEdit = { mode, id: current().id };
  refreshPages();
  refreshPageEditControls();
  ui.editFile.focus();
}

async function returnFromOrganizer() {
  const before = organizerReader;
  await leaveOrganizer();
  const list = visiblePages();
  const target = list.find(page => page.id === before.id) ?? list[Math.min(before.position, list.length - 1)];
  if (target && target !== current()) await choosePage(target.id);
  if (target?.id === before.id) ui.preview.scrollTop = before.scroll;
}
ui.toolbarEdit.onclick = () => requestOperation(ui.toolbarEdit, 'toggle-organizer');
ui.organizerBack.onclick = () => requestOperation(ui.organizerBack, 'return-organizer');
ui.startInsert.onclick = () => operation(() => activatePageEdit('insert'));
ui.startReplace.onclick = () => operation(() => activatePageEdit('replace'));
ui.cancelPageEdit.onclick = () => operation(async () => { await resetPageEdit(); ui.startInsert.focus(); });
ui.selectForOutput.onclick = () => {
  const show = selectionMode !== 'output';
  if (show) { setSidebar('pages'); selectOutline(false); }
  setSelectionMode(show ? 'output' : undefined);
};
ui.organizerAll.onchange = () => {
  editSelection.clear();
  if (ui.organizerAll.checked) for (const page of visiblePages()) editSelection.add(page.id);
  refreshControls();
};
ui.sourcePage.onchange = () => operation(previewIncoming);
ui.insertPosition.onchange = refreshPageEditControls;
ui.editFile.onchange = () => {
  const file = ui.editFile.files[0];
  if (!file) return;
  operation(async () => {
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
    await previewIncoming();
  });
};

ui.applyPageEdit.onclick = () => operation(async () => {
  const next = edits.slice();
  const sourceMap = new Map(sources);
  let active;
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
  await resetPageEdit();
});

ui.rotation.onchange = () => {
  const name = ui.rotation.value === '-90' ? 'rotate_left' : 'rotate_right';
  ui.rotateChecked.querySelector('use').setAttribute('href', `#icon-${name}`);
};

function rotateDocumentPages(ids, angle) {
  const next = edits.map(page => ids.has(page.id)
    ? { ...page, rotation: normalizeAngle(page.rotation + angle) } : page);
  return commit(next, sources, current().id, selected?.id, true);
}
ui.rotateChecked.onclick = () => operation(() => rotateDocumentPages(editSelection, Number(ui.rotation.value)));

ui.moveChecked.onclick = () => operation(() => {
  const list = visiblePages();
  const moving = list.filter(page => editSelection.has(page.id));
  const next = list.filter(page => !editSelection.has(page.id));
  const target = Number(ui.moveTarget.value);
  if (!Number.isInteger(target) || target < 1 || target > next.length + 1) {
    throw new Error(`移動先は1〜${next.length + 1}を入力してください。`);
  }
  next.splice(target - 1, 0, ...moving);
  return commitDocumentOrder(next);
});

ui.duplicate.onclick = () => operation(async () => {
  const duplicates = new Map();
  const next = edits.flatMap(page => {
    if (!editSelection.has(page.id)) return [page];
    const duplicate = { ...structuredClone(page), id:crypto.randomUUID() };
    for (const stamp of duplicate.stamps) stamp.id = crypto.randomUUID();
    duplicates.set(duplicate.id, page.id);
    return [page, duplicate];
  });
  await commit(next, sources, current().id, selected?.id, true);
  editSelection.clear();
  for (const [id, original] of duplicates) {
    editSelection.add(id);
    const planned = redactions.get(original);
    if (planned?.length) redactions.set(id, structuredClone(planned));
  }
  refreshPages();
  refreshControls();
});

async function deleteDocumentPages(ids) {
  const list = visiblePages();
  const remaining = list.filter(page => !ids.has(page.id));
  if (!remaining.length || remaining.length === list.length) return false;
  const count = list.length - remaining.length;
  const number = list.findIndex(page => ids.has(page.id)) + 1;
  ui.deletePagesMessage.textContent = count === 1
    ? `${number}ページ目を編集中のPDFから削除します。`
    : `${count}ページを編集中のPDFから削除します。`;
  ui.deletePagesDialog.returnValue = '';
  const confirmed = new Promise(resolve => {
    ui.deletePagesDialog.addEventListener('close', () => resolve(ui.deletePagesDialog.returnValue === 'delete'), { once:true });
  });
  ui.deletePagesDialog.showModal();
  if (!await confirmed) return false;
  const remainingBefore = list.slice(0, list.indexOf(current())).filter(page => !ids.has(page.id)).length;
  const active = remaining.includes(current()) ? current() : remaining[Math.min(remainingBefore, remaining.length - 1)];
  await commit(edits.filter(page => !ids.has(page.id)), sources, active.id,
    active === current() ? selected?.id : undefined, true);
  return true;
}
ui.exclude.onclick = () => operation(async () => {
  if (await deleteDocumentPages(editSelection)) {
    editSelection.clear();
    refreshControls();
  }
});

document.addEventListener('keydown', event => {
  if (document.querySelector('dialog[open]') || busy || redactionMode || event.defaultPrevented || event.isComposing || ui.settings.open || ui.recentDialog.open || ui.renameDialog.open || !ui.contextActions.hidden ||
      event.target.closest?.('input, textarea, select, [contenteditable]:not([contenteditable=false])')) return;
  const key = event.key.toLowerCase();
  if ((event.ctrlKey || event.metaKey) && !event.altKey) {
    const action = key === 'z' ? (event.shiftKey ? ui.redo : ui.undo) : key === 'y' ? ui.redo : undefined;
    if (action && !action.disabled) {
      event.preventDefault();
      action.click();
    }
  } else if (!organizerOwner && !event.altKey && (key === 'backspace' || key === 'delete') && selected && !ui.reading.checked) {
    event.preventDefault();
    ui.delete.click();
  }
});

ui.zoom.onchange = () => operation(async () => {
  if (ui.reading.checked) await refreshReader();
  else { await render(current()); drawMarkers(); }
  rememberPosition();
});
const writingButtons = [...ui.panelStamp.querySelectorAll('[data-writing]')];
function selectWritingTool(mode) {
  for (const button of writingButtons) button.setAttribute('aria-pressed', String(button.dataset.writing === mode));
}
ui.kind.onchange = () => {
  const kind = ui.kind.value;
  selectWritingTool(kind === 'highlight' ? kind : isShape(kind) ? 'arrow' : 'note');
  ui.copy.value = examples[ui.kind.value] ?? '';
  if (ui.kind.value === 'highlight') {
    ui.color.value = '#ffd72a';
    ui.stampOpacity.value = '45';
  }
  refreshControls();
};
ui.stampOpacity.oninput = () => { ui.stampOpacityValue.value = ui.stampOpacity.value + '%'; };
for (const button of writingButtons) {
  button.onclick = () => {
    const mode = button.dataset.writing;
    if (mode === 'select') {
      placing = false;
      refreshControls();
      ui.stamps.focus();
    } else if (ui.kind.value !== mode) {
      ui.kind.value = mode;
      ui.kind.onchange();
    }
    selectWritingTool(mode);
  };
}
ui.stamps.onchange = () => chooseStamp(current().stamps.find(stamp => stamp.id === ui.stamps.value));
ui.add.onclick = () => requestOperation(ui.add, 'start-stamp');
ui.sheet.onclick = event => {
  if (!placing || redactionMode || !ui.deskewPanel.hidden || event.target !== ui.canvas) return;
  requestOperation(ui.sheet, 'place-stamp', { pageId:current().id, point:position(event), angle:viewport.rotation });
};
ui.sheet.onpointermove = event => {
  if (drag?.pointer !== event.pointerId || drag.pageId !== current()?.id) return;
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
  const { stamp, pageId, shape, marker, x, y } = drag;
  drag = undefined;
  shape?.setAttribute('transform', `translate(${stamp.x} ${stamp.y}) rotate(${stamp.angle})`);
  if (current()?.id !== pageId) return;
  const [left, top] = viewport.convertToViewportPoint(stamp.x, stamp.y);
  marker.style.left = `${left}px`;
  marker.style.top = `${top}px`;
  if (Math.hypot(event.clientX - x, event.clientY - y) < 3) {
    return;
  }
  requestOperation(ui.sheet, 'move-stamp', { pageId, stampId:stamp.id, point:position(event) });
};

function requestSelectedStamp(button, type, payload) {
  requestOperation(button, type, { pageId:current()?.id, stampId:selected?.id, ...payload });
}

ui.edit.onclick = () => requestSelectedStamp(ui.edit, 'edit-stamp');
ui.delete.onclick = () => requestSelectedStamp(ui.delete, 'remove-stamp');
ui.bringFront.onclick = () => requestSelectedStamp(ui.bringFront, 'stack-stamp', { front:true });
ui.sendBack.onclick = () => requestSelectedStamp(ui.sendBack, 'stack-stamp', { front:false });

function writeStamp(type, { stampId, point, angle, front }) {
  if (type === 'start-stamp') {
    closeDeskew();
    placing = true;
    refreshControls();
    status('プレビュー上でスタンプの位置をクリックしてください。');
    return;
  }
  if (type === 'apply-stamp-preset') return operation(applyStampPreset);
  return operation(async () => {
    if (type === 'place-stamp') {
      const stamp = { id:crypto.randomUUID(), ...stampFields(), ...point, angle };
      await update(page => page.stamps.push(stamp), stamp.id);
    } else if (type === 'remove-stamp') {
      await update(page => { page.stamps = page.stamps.filter(stamp => stamp.id !== stampId); });
    } else if (type === 'stack-stamp') {
      await update(page => {
        const index = page.stamps.findIndex(stamp => stamp.id === stampId);
        const [stamp] = page.stamps.splice(index, 1);
        if (front) page.stamps.push(stamp);
        else page.stamps.unshift(stamp);
      }, stampId);
    } else {
      try {
        const fields = type === 'edit-stamp' ? stampFields() : point;
        await update(page => Object.assign(page.stamps.find(stamp => stamp.id === stampId), fields), stampId);
      } finally {
        if (type === 'move-stamp') drawMarkers();
      }
    }
  });
}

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
  closeDeskew();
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
    if (result) {
      ui.privacyStatus.textContent = result.message ?? result;
      showNotice(result.message ?? result);
    }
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

async function outputDocument(action, id) {
  const documentPages = pagesFor(id);
  requireNormalOutput(documentPages);
  const source = sources.get(id);
  const filename = source.name;
  const canCopyRepaired = source.repaired && documentPages.length === source.pageCount
    && documentPages.every((page, index) => page.sourceId === id && page.sourceIndex === index && !page.rotation && !page.deskew && !page.stamps.length);
  const data = canCopyRepaired ? source.data : documentPages.length === edits.length
    ? await editedOutput() : await composePdf(sources, documentPages, fontData);
  const result = await askHost(action, { filename, data: data.toBase64(),
    ...(action === 'save' ? { returnPath: true, sourceId: source.saveSourceId ?? id, ...(source.repaired ? { suggestedFilename: repairFilename(filename) } : {}) } : {}) });
  if (!result) return false;
  if (action === 'save') {
    savedDocuments.set(id, documentPages);
    if (result.path) savedLocations.set(id, result.path);
    refreshSaveLocation();
  }
  if (action === 'save') showNotice(result.message ?? result, result.path);
  else status(result.message ?? result);
  return true;
}

function refreshSaveLocation() {
  const id = owner(current());
  const path = savedLocations.get(id);
  ui.openSaveFolder.hidden = !path;
  ui.openSaveFolder.title = path ?? '';
  ui.saveLocation.hidden = !id || (!path && !documentNeedsSave(id, edits.filter(page => owner(page) === id)));
  if (ui.saveLocation.hidden) return;
  const fields = path?.split(/[\\/]/);
  ui.saveLocation.textContent = path ? '前回の保存先 ' + ['…', ...fields.slice(-2)].join('\\') : '保存先未指定';
  ui.saveLocation.title = path ?? '保存先未指定';
  bindContext(ui.saveLocation, () => path ? [
    ['パスをコピー', () => operation(() => askHost('copy-text', { text: path }))],
    ['保存先フォルダーを開く', () => openSavedFolder(path)],
  ] : [['別名保存', () => ui.save.click()]]);
}
ui.saveLocation.onclick = () => ui.saveLocation.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));

function openSavedFolder(path) {
  return operation(() => askHost('saved-folder', { path }));
}
ui.openSaveFolder.onclick = () => {
  const path = savedLocations.get(owner(current()));
  if (path) openSavedFolder(path);
};


ui.save.onclick = () => requestOperation(ui.save, 'save-document');
let mergeEntries = [];
let mergeIndex = 0;
let mergePreviewRequest = 0;

function mergePages() {
  const result = [];
  for (const entry of mergeEntries.filter(item => item.checked)) {
    const list = pagesFor(entry.id);
    if (!entry.range.trim()) {
      result.push(...list);
      continue;
    }
    const indices = parsePageRange(entry.range, list.length);
    if (!indices) throw new Error(`${sources.get(entry.id).name} のページ範囲を確認してください。`);
    result.push(...list.filter((_, index) => indices.has(index)));
  }
  return result;
}

async function updateMergePreview(reset = false) {
  let list = [];
  let error;
  try { list = mergePages(); }
  catch (failure) { error = failure.message; }
  const count = mergeEntries.filter(entry => entry.checked).length;
  ui.mergeExport.disabled = count < 2 || Boolean(error);
  ui.mergeStatus.textContent = error ?? (count < 2 ? '結合するPDFを2件以上選んでください。' : `${count}件 · ${list.length}ページ`);
  mergeIndex = reset ? 0 : Math.max(0, Math.min(mergeIndex, list.length - 1));
  const page = list[mergeIndex];
  ui.mergePrev.disabled = mergeIndex === 0;
  ui.mergeNext.disabled = mergeIndex >= list.length - 1;
  ui.mergePageLabel.textContent = page ? `${mergeIndex + 1} / ${list.length} · ${sources.get(owner(page)).name}` : 'プレビューするページがありません。';
  ui.mergePreview.hidden = !page;
  const request = ++mergePreviewRequest;
  ui.mergePreview.replaceChildren();
  thumbnailEdits.delete(ui.mergePreview);
  if (!page) return;
  thumbnailEdits.set(ui.mergePreview, page);
  try { await drawThumbnail(page, ui.mergePreview); }
  catch (failure) {
    if (request === mergePreviewRequest) ui.mergeStatus.textContent = failure.message;
  }
}

function renderMerge() {
  ui.mergeList.replaceChildren(...mergeEntries.map((entry, index) => {
    const row = document.createElement('div');
    row.className = 'merge-entry';
    const label = document.createElement('label');
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = entry.checked;
    checkbox.onchange = () => { entry.checked = checkbox.checked; updateMergePreview(true); };
    const name = sources.get(entry.id).name;
    label.append(checkbox, ` ${name} · ${pagesFor(entry.id).length}ページ`);
    const range = document.createElement('input');
    range.value = entry.range;
    range.placeholder = '全ページ（例：1, 3-5）';
    range.setAttribute('aria-label', name + ' のページ範囲');
    range.oninput = () => { entry.range = range.value; updateMergePreview(true); };
    const controls = document.createElement('div');
    controls.className = 'row';
    for (const direction of [-1, 1]) {
      const button = document.createElement('button');
      const target = index + direction;
      button.textContent = direction < 0 ? '上へ' : '下へ';
      button.disabled = !mergeEntries[target];
      button.setAttribute('aria-label', name + ' を' + button.textContent);
      button.onclick = () => {
        [mergeEntries[index], mergeEntries[target]] = [mergeEntries[target], mergeEntries[index]];
        renderMerge();
        updateMergePreview(true);
        ui.mergeList.children[target].querySelector('input').focus();
      };
      controls.append(button);
    }
    row.append(label, controls, range);
    return row;
  }));
}

async function showMerge() {
  await operation(async () => {
    if (merging || !current()) return;
    if (organizerOwner) await returnFromOrganizer();
    mergeReader = captureReader();
    merging = true;
    if (!ui.searchBar.hidden) setSearch(false, { focus:false });
    setSidebar('output');
    ui.workspace.classList.add('merging');
    ui.mergeWorkspace.hidden = false;
    ui.preview.scrollTop = 0;
    mergeEntries = [...new Set(edits.map(owner))].map(id => ({ id, checked:id === owner(current()), range:'' }));
    renderMerge();
    await updateMergePreview(true);
  });
  if (merging) ui.mergeHeading.focus();
}
ui.mergeSave.onclick = () => requestOperation(ui.mergeSave, 'open-merge');
function leaveMerge() {
  merging = false;
  ui.mergeWorkspace.hidden = true;
  ui.workspace.classList.remove('merging');
  mergePreviewRequest++;
  thumbnailEdits.delete(ui.mergePreview);
  ui.mergePreview.replaceChildren();
  setSidebar(mergeReader.category, mergeReader.expanded);
  ui.preview.scrollTop = mergeReader.scroll;
  refreshControls();
}
ui.mergeCancel.onclick = () => requestOperation(ui.mergeCancel, 'return-merge');
ui.mergePrev.onclick = () => { mergeIndex--; updateMergePreview(); };
ui.mergeNext.onclick = () => { mergeIndex++; updateMergePreview(); };
ui.mergeExport.onclick = async () => {
  if (!merging || busy || ui.mergeExport.disabled) return;
  await operation(async () => {
    try {
      const list = mergePages();
      requireNormalOutput(list);
      const data = await composePdf(sources, list, fontData);
      const result = await askHost('save', { filename:'結合.pdf', data:data.toBase64() });
      if (!result) return;
      if (list.length === edits.length && list.every((page, index) => page === edits[index])) savedOrder = edits.slice();
      showNotice(result.message ?? result);
      leaveMerge();
    } catch (error) {
      ui.mergeStatus.textContent = error.message;
    }
  });
  if (merging) ui.mergeExport.focus();
  else ui.fileMenuToggle.focus();
};
ui.print.onclick = () => requestOperation(ui.print, 'print');
host?.addEventListener('message', event => {
  if (typeof event.data === 'string') {
    status(event.data);
    return;
  }
  if (event.data.command === 'print') {
    requestOperation(root, 'print');
    return;
  }
  if (event.data.command === 'save-as') {
    requestOperation(root, 'save-document');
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
function applyStampPreset() {
  const preset = presets.find(item => item.name === ui.presets.value);
  if (!preset) return;
  const stamps = placePreset(preset.stamps, viewport);
  return update(page => page.stamps.push(...stamps), stamps[0]?.id);
}
ui.applyPreset.onclick = () => requestOperation(ui.applyPreset, 'apply-stamp-preset');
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

function parsePageRange(value, count) {
  const indices = new Set();
  for (const token of value.normalize('NFKC').split(',')) {
    const match = token.trim().match(/^(\d+)(?:\s*[-–]\s*(\d+))?$/);
    const first = Number(match?.[1]);
    const last = Number(match?.[2] ?? match?.[1]);
    if (!match || first < 1 || last < first || last > count) return undefined;
    for (let page = first; page <= last; page++) indices.add(page - 1);
  }
  return indices;
}

function selectedIndices() {
  if (!current()) return [];
  const scope = ui.imageScope.value;
  if (scope === 'current') return [pageIndex];
  if (scope === 'selected') {
    const indexById = new Map(edits.map((page, index) => [page.id, index]));
    return [...outputSelection].map(id => indexById.get(id)).filter(index => index !== undefined);
  }
  const list = visiblePages();
  if (scope === 'all') return list.map(page => edits.indexOf(page));
  const range = parsePageRange(ui.outputRange.value, list.length);
  return range ? [...range].map(index => edits.indexOf(list[index])) : [];
}

function refreshScopeSummary() {
  const scope = ui.imageScope.value;
  const indices = selectedIndices();
  const targets = scope === 'selected' ? indices.map(index => {
    const page = edits[index];
    const row = document.createElement('li');
    row.textContent = `${sources.get(owner(page)).name} の ${pagesFor(owner(page)).indexOf(page) + 1}ページ目`;
    return row;
  }) : [];
  ui.outputTargets.replaceChildren(...targets);
  ui.outputTargets.hidden = !targets.length;
  ui.outputRangeRow.hidden = scope !== 'range';
  ui.outputRange.disabled = busy || !current() || redactionMode;
  ui.selectForOutput.hidden = scope !== 'selected';
  ui.selectForOutput.disabled = busy || !current() || redactionMode;
  for (const button of [ui.export, ui.extract, ui.split]) {
    button.disabled = busy || redactionMode || !indices.length;
  }
  ui.scopeSummary.textContent = !current() ? 'ファイルを追加してください。'
    : indices.length ? `${indices.length}ページを出力します。`
    : scope === 'selected' ? '出力するページをチェックしてください。'
    : '表示中のPDFにあるページ番号を入力してください。';
}

ui.imageScope.onchange = () => {
  if (ui.imageScope.value !== 'selected' && selectionMode === 'output') setSelectionMode(undefined);
  else refreshScopeSummary();
};
ui.outputRange.oninput = refreshScopeSummary;

async function exportFiles(format, produce) {
  const indices = selectedIndices();
  if (!indices.length) return;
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
  if (!pages.length) return;
  requireNormalOutput(pages);
  const data = await composePdf(sources, pages, fontData);
  const result = await askHost('save', { filename: 'ページ抽出.pdf', data: data.toBase64() });
  if (result) showNotice(result.message ?? result);
});
ui.split.onclick = () => operation(() =>
  exportFiles('pdf', async index => (await composePdf(sources, [edits[index]], fontData)).toBase64()));

async function refreshReader() {
  readerObserver?.disconnect();
  mountedText.clear();
  const views = await Promise.all(visiblePages().map(async edit => {
    const page = await sourcePage(edit);
    return { edit, page, view: pageView(page, edit) };
  }));
  const observer = new IntersectionObserver(entries => {
    for (const { isIntersecting, target } of entries) {
      if (!isIntersecting) continue;
      observer.unobserve(target);
      const { edit, page, view } = views[Number(target.dataset.view)];
      stampLayer(edit.stamps, view, previewFont)
        .then(layer => readerPage(page, view, target, layer, edit.deskew))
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
  refreshFiles();
  refreshPages();
  refreshNavigation();
});

function clearSearch() {
  ui.searchResults.hidden = true;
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
    ui.searchResults.hidden = false;
    if (hits.length) await goToMatch(0);
    else status('一致する文字がありません。');
  });
};
ui.previousMatch.onclick = () => operation(() => goToMatch(matchIndex - 1));
ui.nextMatch.onclick = () => operation(() => goToMatch(matchIndex + 1));

function positionToolbarPopup(popup, trigger) {
  if (popup.hidden) return;
  const anchor = trigger.getBoundingClientRect();
  const left = Math.max(8, Math.min(anchor.left, innerWidth - popup.offsetWidth - 8));
  popup.style.left = `${left}px`;
  popup.style.top = `${anchor.bottom + 4}px`;
}

function setFileMenu(open, focus = true) {
  ui.fileMenu.hidden = !open;
  ui.fileMenuToggle.setAttribute('aria-expanded', String(open));
  if (open) {
    positionToolbarPopup(ui.fileMenu, ui.fileMenuToggle);
    ui.fileMenu.querySelector('button:enabled')?.focus();
  } else if (focus) ui.fileMenuToggle.focus();
}

async function repairDocument(id) {
  const source = sources.get(id);
  const dialog = ui.repairDialog;
  ui.repairDescription.textContent = `${source.name} の修復版を別の文書として開きます。現在の編集は元のタブに残ります。`;
  dialog.returnValue = '';
  const confirmed = await new Promise(resolve => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'repair'), { once:true });
    dialog.showModal();
  });
  if (!confirmed) return;
  try {
    const result = await repairBytes(source.data);
    const file = new File([result.data], repairFilename(source.name), { type:'application/pdf' });
    const opened = await addFiles([file], [crypto.randomUUID()], { repaired:true, noHistory:true, noRestore:true, saveSourceId:source.saveSourceId ?? id });
    if (!opened) throw new Error('修復したPDFを開けませんでした。');
    showNotice(result.warnings
      ? '警告のあるPDFを修復して開きました。内容を確認し、別名で保存してください。'
      : 'PDFを修復しました。別名で保存できます。');
  } catch (error) {
    showNotice('PDFを修復できませんでした。');
    throw error;
  }
}
ui.repairPdf.onclick = () => requestOperation(ui.repairPdf, 'repair-document');
ui.fileMenuToggle.onclick = () => setFileMenu(ui.fileMenu.hidden);
ui.toolbarOpen.onclick = () => ui.openFiles.click();
ui.toolbarSave.onclick = () => requestOperation(ui.toolbarSave, 'save-document');
ui.closeActiveDocument.onclick = () => {
  setFileMenu(false);
  operation(() => closeDocument(owner(current())));
};
ui.fileMenu.onclick = event => {
  const item = event.target.closest('button[data-command]');
  if (!item || item.disabled) return;
  setFileMenu(false);
  const name = item.dataset.command;
  if (name === 'panel-output' || name === 'privacy-open') {
    operation(async () => {
      if (organizerOwner) await leaveOrganizer();
      if (panelStateBeforeReading) toggleViewMode();
      setSidebar('output');
      if (name === 'privacy-open') {
        ui.removeMetadata.checked = false;
        await resetPageEdit();
        await openPrivacy();
        ui.privacyBack.focus();
      } else {
        selectTab('output');
        ui.privacyOpen.focus();
      }
    });
  } else document.getElementById(name).click();
};
ui.fileMenu.onkeydown = event => {
  if (!['ArrowUp','ArrowDown','Home','End'].includes(event.key)) return;
  event.preventDefault();
  const rows = [...ui.fileMenu.querySelectorAll('button:enabled')];
  if (!rows.length) return;
  const index = rows.indexOf(document.activeElement);
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? rows.length - 1
    : (index + (event.key === 'ArrowUp' ? -1 : 1) + rows.length) % rows.length;
  rows[next].focus();
};
document.addEventListener('pointerdown', event => {
  if (!ui.fileMenu.hidden && !event.target.closest('#file-menu, #file-menu-toggle')) setFileMenu(false, false);
});
function alignReaderPopups() {
  positionToolbarPopup(ui.searchBar, ui.openSearch);
  positionToolbarPopup(ui.fileMenu, ui.fileMenuToggle);
}
new ResizeObserver(alignReaderPopups).observe(document.querySelector('.view-bar'));
window.addEventListener('resize', alignReaderPopups);

let searchFromSidebar = false;
function setSearch(open, { focus = true, fromSidebar = false, refresh = true } = {}) {
  ui.searchBar.hidden = !open;
  ui.openSearch.setAttribute('aria-expanded', String(open));
  if (open) {
    searchFromSidebar = fromSidebar;
    ui.searchScope.value = 'document';
    positionToolbarPopup(ui.searchBar, ui.openSearch);
    if (focus) ui.query.focus();
  }
  else {
    clearSearch();
    if (refresh) refreshControls();
    if (focus) (searchFromSidebar && activeTab === 'pages' && sidebarExpanded && !panelStateBeforeReading && !ui.sidebarQuery.disabled ? ui.sidebarQuery : ui.openSearch).focus();
  }
}

ui.searchScope.onchange = () => {
  clearSearch();
  refreshControls();
};
ui.openSearch.onclick = () => setSearch(ui.searchBar.hidden);
ui.sidebarQuery.oninput = () => { ui.query.value = ui.sidebarQuery.value; };
ui.query.oninput = () => { ui.sidebarQuery.value = ui.query.value; };
ui.sidebarFind.onsubmit = event => {
  event.preventDefault();
  const query = ui.sidebarQuery.value.trim();
  if (!query || ui.sidebarSearch.disabled) return;
  setSearch(true, { focus:false, fromSidebar:true });
  ui.query.value = query;
  ui.findForm.requestSubmit();
};
ui.closeSearch.onclick = () => setSearch(false);
document.addEventListener('keydown', event => {
  if (event.ctrlKey && !event.altKey && !event.shiftKey && !event.metaKey && event.key.toLowerCase() === 'p') {
    event.preventDefault();
    if (!event.isComposing && !event.repeat) requestOperation(root, 'print');
    return;
  }
  if (merging) {
    if (event.key === 'Escape' && !busy && !document.querySelector('dialog[open]')) {
      event.preventDefault();
      requestOperation(root, 'return-merge');
    }
    return;
  }
  if (event.key === 'Escape' && !ui.fileMenu.hidden) {
    event.preventDefault();
    setFileMenu(false);
    return;
  }
  if (!event.defaultPrevented && !event.isComposing && !busy && !redactionMode &&
      !document.querySelector('dialog[open]') && event.ctrlKey && !event.altKey && event.key.toLowerCase() === 'o') {
    event.preventDefault();
    setFileMenu(false, false);
    ui.openFiles.click();
    return;
  }
  if (!current() || ui.settings.open || ui.recentDialog.open || ui.renameDialog.open || !ui.contextActions.hidden || event.isComposing) return;
  if (redactionMode) {
    if (event.key === 'Escape') { event.preventDefault(); finishRedaction(); }
    return;
  }
  if (document.querySelector('dialog[open]') || organizerOwner) return;
  if (event.key === 'Escape' && !ui.deskewPanel.hidden) {
    event.preventDefault();
    requestOperation(root, 'close-deskew');
    return;
  }
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
    event.preventDefault();
    requestOperation(root, 'save-document');
  } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
    event.preventDefault();
    if (ui.searchBar.hidden) setSearch(true);
    else ui.query.focus();
  } else if (event.key === 'Escape' && !ui.searchBar.hidden) setSearch(false);
  else if ((event.ctrlKey || event.metaKey) && ['+', '=', '-'].includes(event.key)) {
    event.preventDefault();
    stepZoom(event.key === '-' ? -1 : 1);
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
  const list = visiblePages();
  const target = list[list.indexOf(current()) + direction];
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
function stepZoom(direction) {
  const steps = ['0.75', '1', '1.25', '1.5', '2'];
  const position = steps.indexOf(ui.zoom.value);
  setZoom(steps[position < 0 ? 1 : Math.max(0, Math.min(steps.length - 1, position + direction))]);
}
ui.zoomIn.onclick = () => stepZoom(1);
ui.zoomOut.onclick = () => stepZoom(-1);
ui.pageSlider.onchange = () => operation(() => choosePage(visiblePages()[Number(ui.pageSlider.value) - 1].id));
for (const button of ui.pageForm.querySelectorAll('[data-jump]')) {
  button.onclick = () => operation(() => {
    const list = visiblePages();
    const position = list.indexOf(current());
    const index = { first: 0, previous: position - 1, next: position + 1, last: list.length - 1 }[button.dataset.jump];
    return choosePage(list[index].id);
  });
}

ui.pageForm.onsubmit = event => {
  event.preventDefault();
  operation(async () => {
    const input = ui.pageNumber.value.trim().normalize('NFKC');
    const index = Number(input) - 1;
    const target = visiblePages()[index];
    if (!/^\d+$/.test(input) || !target) throw new Error('表示中のPDFのページ番号を入力してください。');
    await choosePage(target.id);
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
  if (!sourceId || !outlineShown) return;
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
      bindPageActions(button, page.id);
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

function selectOutline(outline) {
  outlineShown = outline;
  ui.pageList.hidden = outline || Boolean(organizerOwner);
  ui.outlinePanel.hidden = !outline;
  ui.showPages.setAttribute('aria-pressed', String(!outline));
  ui.showOutline.setAttribute('aria-pressed', String(outline));
  renderOutline();
}
ui.showPages.onclick = () => selectOutline(false);
ui.showOutline.onclick = () => selectOutline(true);

function refreshNavigation() {
  if (activeTab === 'privacy' && privacyOwner !== owner(current())) selectTab('output');
  if (searchedDocument && searchedDocument !== owner(current())) clearSearch();
  ui.pageNumber.value = current() ? visiblePages().indexOf(current()) + 1 : '';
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

function openSettings() {
  ui.restorePosition.checked = viewSettings.restore;
  ui.recordRecent.checked = loadRecentFiles().enabled;
  ui.defaultZoom.value = viewSettings.zoom;
  ui.defaultContinuous.checked = viewSettings.continuous;
  ui.externalOpenView.checked = viewSettings.externalOpenView;
  ui.themeChoice.value = viewSettings.theme;
  ui.settingsStatus.textContent = '';
  ui.settings.returnValue = '';
  ui.settings.showModal();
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
ui.recentOpen.onclick = ui.emptyRecent.onclick = () => {
  ui.recentStatus.textContent = '';
  renderRecentFiles();
  ui.recentDialog.showModal();
};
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
    const next = {
      restore: ui.restorePosition.checked,
      zoom: ui.defaultZoom.value,
      continuous: ui.defaultContinuous.checked,
      externalOpenView: ui.externalOpenView.checked,
      theme: ui.themeChoice.value,
    };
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

const sidebarTabs = [...ui.sidebarSwitch.querySelectorAll('[data-category]')];
const categoryLabels = { files:'ファイル', pages:'ページ', stamp:'書き込み',
  scan:'スキャン', output:'出力', privacy:'公開前チェック' };

function setSidebar(category, expanded = true) {
  activeTab = category;
  sidebarExpanded = expanded;
  const reading = Boolean(panelStateBeforeReading);
  const visible = expanded && !reading;
  const currentCategory = category === 'privacy' ? 'output' : category;
  ui.sidebarSwitch.hidden = reading;
  ui.sidebarContent.hidden = ui.filesDivider.hidden = !visible;
  ui.workspace.classList.toggle('sidebar-collapsed', !visible);
  ui.workspace.classList.toggle('reading-mode', reading);
  ui.sidebarTitle.textContent = categoryLabels[category];
  ui.tools.hidden = !['stamp', 'output', 'privacy'].includes(category);
  ui.filesPanel.hidden = !ui.tools.hidden;
  ui.filesPanelContent.hidden = category !== 'files';
  ui.pagesPanelContent.hidden = category !== 'pages';
  ui.organizerSidebar.hidden = !organizerOwner;
  ui.sidebarFind.hidden = ui.sidebarPageNavigation.hidden = Boolean(organizerOwner);
  ui.pageList.hidden = Boolean(organizerOwner) || !ui.showPages.matches('[aria-pressed=true]');
  ui.scanPanel.hidden = category !== 'scan';
  ui.panelStamp.hidden = category !== 'stamp';
  ui.outputContent.hidden = currentCategory !== 'output';
  ui.panelOutput.hidden = category !== 'output' || merging;
  ui.mergeInput.hidden = !merging;
  ui.privacyPanel.hidden = category !== 'privacy';
  if (!visible || category !== 'scan') closeDeskew();

  for (const tab of sidebarTabs) {
    const active = tab.dataset.category === currentCategory;
    tab.setAttribute('aria-selected', String(active));
    tab.tabIndex = active ? 0 : -1;
  }
  ui.viewMode.setAttribute('aria-pressed', String(reading));
  const label = reading ? '閲覧モードを終了' : '閲覧モード';
  ui.viewMode.querySelector('span').textContent = label;
  ui.viewMode.setAttribute('aria-label', label);
  ui.viewMode.title = label;
  ui.viewMode.querySelector('use').setAttribute('href', reading ? '#icon-fullscreen_exit' : '#icon-fullscreen');
}

function selectTab(name) {
  setSidebar(name);
}

async function selectSidebarCategory(category) {
  if (organizerOwner && category !== 'pages') await returnFromOrganizer();
  if (category !== 'pages' && selectionMode === 'output') setSelectionMode(undefined);
  setSidebar(category);
  if (current() && category === 'scan' && ui.deskewPanel.hidden) await openDeskew();
  if (current() && ui.reading.checked && category === 'stamp') {
    ui.reading.checked = false;
    await changeReading(false);
  }
}

for (const [index, tab] of sidebarTabs.entries()) {
  tab.onclick = () => operation(() => selectSidebarCategory(tab.dataset.category));
  tab.onkeydown = event => {
    const offset = { ArrowUp:-1, ArrowDown:1 }[event.key];
    const target = event.key === 'Home' ? sidebarTabs[0]
      : event.key === 'End' ? sidebarTabs.at(-1)
        : offset ? sidebarTabs[(index + offset + sidebarTabs.length) % sidebarTabs.length] : undefined;
    if (!target || target.disabled) return;
    event.preventDefault();
    target.click();
    target.focus();
  };
}

ui.toggleFiles.onclick = () => {
  setSidebar(activeTab, false);
  sidebarTabs.find(tab => tab.getAttribute('aria-selected') === 'true')?.focus();
};

function toggleViewMode() {
  if (panelStateBeforeReading) {
    const { category, expanded } = panelStateBeforeReading;
    panelStateBeforeReading = undefined;
    setSidebar(category, expanded);
  } else {
    panelStateBeforeReading = { category:activeTab, expanded:sidebarExpanded };
    setSidebar(activeTab, false);
  }
}
ui.viewMode.onclick = () => operation(async () => { await leaveOrganizer(); toggleViewMode(); });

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
    resizeFiles(event.clientX - ui.sidebarContent.getBoundingClientRect().left);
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

setSidebar('pages');
refreshPresets();
if (host) operation(async () => {
  let options;
  let externalView = false;
  try {
    options = await askHost('startup-options') ?? {};
    externalView = viewSettings.externalOpenView && options.hasInput;
    if (options.view || externalView) toggleViewMode();
    if (options.zoom != null) ui.zoom.value = options.zoom;
  } finally {
    document.body.classList.remove('startup-pending');
  }

  const errors = [];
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
  try {
    await addFiles(files, ids, options);
  } finally {
    if (externalView && !options.view && !current() && panelStateBeforeReading) toggleViewMode();
  }
  if (errors.length) showError([ui.errorMessage.textContent, ...errors].filter(Boolean).join('\n'));
  ui.buildVersion.textContent = await askHost('build-version').catch(() => '') ?? '';
  try {
    presets = JSON.parse(await askHost('load-presets'));
    refreshPresets();
  } catch (error) {
    showError([ui.errorMessage.textContent, error.message].filter(Boolean).join('\n'));
  }
});
else document.body.classList.remove('startup-pending');
