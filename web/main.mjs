import { getDocument, GlobalWorkerOptions } from 'pdfjs-dist';
import { defaultStampColor, normalizeAngle } from './pdf.mjs';
import { composePdf, inputPdf, movePage, placePreset, presetStamps, sourcePageCount } from './project.mjs';

GlobalWorkerOptions.workerSrc = './pdf.worker.mjs';
const ui = Object.fromEntries([...document.querySelectorAll('[id]')]
  .map(element => [element.id.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase()), element]));
const labels = { check: 'チェックマーク', fax: 'FAX番号', note: '定型文' };
const examples = { check: '', fax: 'FAX 000-0000-0000', note: '営業所の皆さまへ\n月次資料をご確認ください。\n確認後、ご返信をお願いします。' };
let bytes, pdf, loadingTask, viewport;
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
let thumbnailObserver;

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
  for (const name of ['save', 'print', 'zoom', 'rotate', 'kind', 'size', 'add', 'stamps', 'files',
    'rotateFile', 'closeFile', 'filename', 'color', 'export', 'imageFormat', 'imageScope']) {
    ui[name].disabled = busy || !pdf;
  }
  ui.open.disabled = busy;
  ui.font.disabled = busy || !pdf || ui.kind.value === 'check';
  ui.rename.disabled = busy || !sources.get(ui.files.value)?.renameable;
  ui.up.disabled = busy || !pdf || pageIndex === 0;
  ui.down.disabled = busy || !pdf || pageIndex >= edits.length - 1;
  ui.savePreset.disabled = busy || !current()?.stamps.length;
  ui.applyPreset.disabled = busy || !pdf || !ui.presets.value;
  ui.deletePreset.disabled = busy || !ui.presets.value;
  ui.pages.inert = busy;
  ui.copy.disabled = busy || !pdf || ui.kind.value === 'check';
  ui.edit.disabled = ui.delete.disabled = busy || !selected;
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
    ui.size.value = stamp.size;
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
      drag = { stamp, marker, pointer: event.pointerId, x: event.clientX, y: event.clientY };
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

async function render(document, index) {
  const page = await document.getPage(index + 1);
  const view = page.getViewport({ scale: Number(ui.zoom.value) });
  const canvas = window.document.createElement('canvas');
  const density = window.devicePixelRatio || 1;
  canvas.width = Math.ceil(view.width * density);
  canvas.height = Math.ceil(view.height * density);
  canvas.style.width = `${view.width}px`;
  canvas.style.height = `${view.height}px`;
  await page.render({
    canvas,
    viewport: view,
    transform: [density, 0, 0, density, 0, 0],
  }).promise;
  ui.canvas.replaceWith(canvas);
  ui.canvas = canvas;
  viewport = view;
  ui.sheet.hidden = false;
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

async function commit(next, nextSources, nextPageId, selectionId) {
  const index = next.findIndex(page => page.id === nextPageId);
  const output = await composePdf(nextSources, next, fontData);
  await showDocument(output, index);
  bytes = output;
  edits = next;
  sources = nextSources;
  pageIndex = index;
  refreshFiles();
  refreshPages();
  chooseStamp(current().stamps.find(stamp => stamp.id === selectionId));
  status('プレビューを更新しました。');
}

function update(change, selectionId) {
  const next = structuredClone(edits);
  change(next[pageIndex]);
  return commit(next, sources, current().id, selectionId);
}

async function showDocument(data, index) {
  const task = loadPdf(data);
  try {
    const document = await task.promise;
    await render(document, index);
    pdf = document;
  } catch (error) {
    await task.destroy();
    throw error;
  }
  const previous = loadingTask;
  loadingTask = task;
  await previous?.destroy();
}

function position(event) {
  const rect = ui.canvas.getBoundingClientRect();
  const x = Math.max(0, Math.min(rect.width, event.clientX - rect.left));
  const y = Math.max(0, Math.min(rect.height, event.clientY - rect.top));
  const [pdfX, pdfY] = viewport.convertToPdfPoint(x, y);
  return { x: pdfX, y: pdfY };
}

function stampFields() {
  const size = Number(ui.size.value);
  if (!Number.isFinite(size) || size < 6 || size > 96) {
    throw new Error('サイズは6〜96 ptで指定してください。');
  }
  if (ui.kind.value !== 'check' && !ui.copy.value.trim()) {
    throw new Error('文面を入力してください。');
  }
  return { kind: ui.kind.value, text: ui.copy.value, size, font: ui.font.value, color: ui.color.value };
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

async function addFiles(files) {
  if (!files.length) return;
  const ids = files.map(() => crypto.randomUUID());
  const registered = host?.postMessageWithAdditionalObjects
    ? await askHost('register', { ids }, files).catch(() => []) : [];
  const next = [...edits];
  const nextSources = new Map(sources);
  const failures = [];
  for (const [index, file] of files.entries()) {
    try {
      const data = await inputPdf(file.name, new Uint8Array(await file.arrayBuffer()));
      const count = await sourcePageCount(data);
      if (!count) throw new Error('ページがありません。');
      const sourceId = ids[index];
      nextSources.set(sourceId, { data, name: file.name, renameable: registered.includes(sourceId) });
      for (let sourceIndex = 0; sourceIndex < count; sourceIndex++) {
        next.push({ id: crypto.randomUUID(), sourceId, sourceIndex, rotation: 0, stamps: [] });
      }
    } catch (error) {
      failures.push(`${file.name}（${error.message}）`);
    }
  }
  if (next.length > edits.length) {
    await commit(next, nextSources, next[edits.length].id);
    ui.empty.hidden = true;
  }
  if (failures.length) showError(`追加できないファイルがあります。\n${failures.join('\n')}`);
}

function refreshFiles() {
  ui.files.replaceChildren(...Array.from(sources, ([id, source]) => new Option(source.name, id)));
  ui.files.value = current().sourceId;
  fillFilename();
}

function fillFilename() {
  fieldError('filename');
  ui.filename.value = (sources.get(ui.files.value)?.name ?? '').replace(/\.[^.]+$/, '');
  refreshControls();
}

async function choosePage(id) {
  const index = edits.findIndex(page => page.id === id);
  await render(pdf, index);
  pageIndex = index;
  ui.files.value = current().sourceId;
  fillFilename();
  markActivePage();
  chooseStamp();
}

function markActivePage() {
  for (const button of ui.pages.querySelectorAll('button')) {
    button.setAttribute('aria-current', String(button.dataset.id === current().id));
  }
}

async function drawThumbnail(doc, index, canvas) {
  const page = await doc.getPage(index + 1);
  const natural = page.getViewport({ scale: 1 });
  const view = page.getViewport({ scale: 84 / Math.max(natural.width, natural.height) });
  canvas.width = Math.ceil(view.width);
  canvas.height = Math.ceil(view.height);
  await page.render({ canvas, viewport: view }).promise;
}

function refreshPages() {
  thumbnailObserver?.disconnect();
  const doc = pdf;
  const observer = new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const canvas = entry.target;
      observer.unobserve(canvas);
      drawThumbnail(doc, Number(canvas.dataset.index), canvas).catch(() => {});
    }
  });
  thumbnailObserver = observer;
  ui.pages.replaceChildren();
  for (const [index, page] of edits.entries()) {
    const row = document.createElement('li');
    const included = document.createElement('input');
    included.type = 'checkbox';
    included.title = '画像出力の対象';
    included.setAttribute('aria-label', `${index + 1}ページを画像出力の対象にする`);
    included.checked = exportSelection.has(page.id);
    included.onchange = () => included.checked ? exportSelection.add(page.id) : exportSelection.delete(page.id);
    const button = document.createElement('button');
    button.className = 'page-button';
    button.dataset.id = page.id;
    const title = document.createElement('span');
    title.textContent = `${index + 1}. ${sources.get(page.sourceId).name} / ${page.sourceIndex + 1}`;
    button.title = title.textContent;
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 84;
    canvas.dataset.index = index;
    button.append(canvas, title);
    button.onclick = () => operation(() => choosePage(page.id));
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
    ui.pages.append(row);
    thumbnailObserver.observe(canvas);
  }
  markActivePage();
}

function reorder(from, to, after) {
  if (from === to) return;
  operation(async () => {
    const next = [...edits];
    movePage(next, from, to, after);
    await commit(next, sources, from);
  });
}

ui.open.onchange = () => {
  const files = [...ui.open.files];
  ui.open.value = '';
  operation(() => addFiles(files));
};
document.addEventListener('dragover', event => {
  if (!event.dataTransfer.types.includes('Files')) return;
  event.preventDefault();
  if (!busy) ui.preview.classList.add('drop');
});
document.addEventListener('dragleave', event => {
  if (!event.relatedTarget) ui.preview.classList.remove('drop');
});
document.addEventListener('drop', event => {
  if (!event.dataTransfer.types.includes('Files')) return;
  event.preventDefault();
  ui.preview.classList.remove('drop');
  const files = [...event.dataTransfer.files];
  operation(() => addFiles(files));
});
ui.files.onchange = () => operation(() => choosePage(edits.find(page => page.sourceId === ui.files.value).id));
ui.up.onclick = () => reorder(current().id, edits[pageIndex - 1].id, false);
ui.down.onclick = () => reorder(current().id, edits[pageIndex + 1].id, true);
ui.rename.onclick = () => operation(async () => {
  const { filename, ids } = await askHost('rename', { id: ui.files.value, name: ui.filename.value });
  for (const id of ids) if (sources.has(id)) sources.get(id).name = filename;
  refreshFiles();
  refreshPages();
  status(`名前を変更しました。 ${filename}`);
}, 'filename');
ui.closeFile.onclick = () => operation(async () => {
  const sourceId = ui.files.value;
  const editsBeforeClose = edits;
  const next = edits.filter(page => page.sourceId !== sourceId);
  const nextSources = new Map(sources);
  nextSources.delete(sourceId);
  if (next.length) {
    await commit(next, nextSources, next[Math.min(pageIndex, next.length - 1)].id);
    for (const page of editsBeforeClose) if (page.sourceId === sourceId) exportSelection.delete(page.id);
    return;
  }
  await loadingTask.destroy();
  thumbnailObserver?.disconnect();
  edits = [];
  pageIndex = 0;
  sources = nextSources;
  bytes = pdf = loadingTask = viewport = undefined;
  exportSelection.clear();
  ui.pages.replaceChildren();
  ui.files.replaceChildren();
  ui.filename.value = '';
  ui.sheet.hidden = true;
  ui.empty.hidden = false;
  chooseStamp();
  status('PDF・PNG・JPEGを追加してください。');
});
ui.rotateFile.onclick = () => operation(() => {
  const next = structuredClone(edits);
  for (const page of next) {
    if (page.sourceId === ui.files.value) page.rotation = normalizeAngle(page.rotation + 90);
  }
  return commit(next, sources, current().id, selected?.id);
});

ui.zoom.onchange = () => operation(async () => {
  await render(pdf, pageIndex);
  drawMarkers();
});
ui.rotate.onclick = () => operation(() =>
  update(edit => { edit.rotation = normalizeAngle(edit.rotation + 90); }, selected?.id));
ui.kind.onchange = () => {
  ui.copy.value = examples[ui.kind.value];
  refreshControls();
};
ui.stamps.onchange = () => chooseStamp(current().stamps.find(stamp => stamp.id === ui.stamps.value));
ui.add.onclick = () => {
  placing = true;
  refreshControls();
  status('プレビュー上でスタンプの位置をクリックしてください。');
};
ui.sheet.onclick = event => {
  if (!placing || event.target !== ui.canvas) return;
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
};
ui.sheet.onpointercancel = () => {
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

function sendOutput(action) {
  operation(async () => {
    const filename = sources.get(current().sourceId).name;
    const result = await askHost(action, { filename, data: bytes.toBase64() });
    if (result) status(result);
  });
}

ui.save.onclick = () => sendOutput('save');
ui.print.onclick = () => sendOutput('print');
host?.addEventListener('message', event => {
  if (typeof event.data === 'string') {
    status(event.data);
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

async function pageImage(index, format) {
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

ui.export.onclick = () => operation(async () => {
  const format = ui.imageFormat.value;
  const all = ui.imageScope.value === 'all';
  let indices = [pageIndex];
  if (all) indices = edits.map((_, index) => index);
  else if (exportSelection.size) {
    const indexById = new Map(edits.map((page, index) => [page.id, index]));
    indices = [...exportSelection].map(id => indexById.get(id));
  }
  const digits = Math.max(3, String(edits.length).length);
  const items = indices.map(index => {
    const number = String(index + 1).padStart(digits, '0');
    return { index, name: `page-${number}.${format}` };
  });
  if (!await askHost('image-folder', { names: items.map(item => item.name) })) return;
  let written = 0;
  try {
    for (const { index, name } of items) {
      status(`画像を出力しています。 ${written + 1}/${items.length}`);
      const data = await pageImage(index, format);
      await askHost('write-image', { name, data });
      written++;
    }
  } catch (error) {
    throw new Error(`${written}/${items.length}ページを保存しました。 ${error.message}`);
  }
  status(`${written}ページを画像として保存しました。`);
});

refreshPresets();
if (host) operation(async () => {
  presets = JSON.parse(await askHost('load-presets'));
  refreshPresets();
});
