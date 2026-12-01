import { getDocument, GlobalWorkerOptions } from 'pdfjs-dist';
import { editedPdf, normalizeAngle } from './pdf.mjs';

GlobalWorkerOptions.workerSrc = './pdf.worker.mjs';
const ui = Object.fromEntries(
  ['open', 'save', 'print', 'page', 'zoom', 'rotate', 'kind', 'size', 'copy', 'add',
    'stamps', 'edit', 'delete', 'sheet', 'canvas', 'markers', 'status']
    .map(id => [id, document.getElementById(id)]),
);
const labels = { check: 'チェックマーク', fax: 'FAX番号', note: '定型文' };
const examples = { check: '', fax: 'FAX 000-0000-0000', note: '営業所の皆さまへ\n月次資料をご確認ください。\n確認後、ご返信をお願いします。' };
let source, filename, bytes, pdf, loadingTask, viewport;
let edits = [];
let pageIndex = 0;
let selected;
let placing = false;
let busy = false;
let drag;
let fontRequest;

const current = () => edits[pageIndex];
const status = message => { ui.status.textContent = message; };

function refreshControls() {
  for (const name of ['save', 'print', 'page', 'zoom', 'rotate', 'kind', 'size', 'add', 'stamps']) {
    ui[name].disabled = busy || !pdf;
  }
  ui.open.disabled = busy;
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

async function operation(action) {
  if (busy) return;
  busy = true;
  refreshControls();
  try {
    await action();
  } catch (error) {
    status(error.message);
  } finally {
    busy = false;
    refreshControls();
  }
}

function fontData() {
  fontRequest ??= fetch('./NotoSansJP.ttf').then(response => {
    if (!response.ok) throw new Error('同梱フォントを読み込めませんでした。');
    return response.arrayBuffer();
  }).catch(error => {
    fontRequest = undefined;
    throw error;
  });
  return fontRequest;
}

async function update(change, selectionId) {
  const next = structuredClone(edits);
  change(next[pageIndex]);
  const hasText = next.some(edit => edit.stamps.some(stamp => stamp.kind !== 'check'));
  const output = await editedPdf(source, next, hasText ? await fontData() : undefined);
  await showDocument(output, pageIndex);
  bytes = output;
  edits = next;
  chooseStamp(current().stamps.find(stamp => stamp.id === selectionId));
  status('プレビューを更新しました。');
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
  return { kind: ui.kind.value, text: ui.copy.value, size };
}

ui.open.onchange = () => {
  const file = ui.open.files[0];
  ui.open.value = '';
  if (!file) return;
  operation(async () => {
    const data = new Uint8Array(await file.arrayBuffer());
    await showDocument(data, 0);
    source = bytes = data;
    filename = file.name;
    pageIndex = 0;
    edits = Array.from({ length: pdf.numPages }, () => ({ rotation: 0, stamps: [] }));
    ui.page.replaceChildren(...edits.map((_, index) => new Option(String(index + 1), index)));
    chooseStamp();
    status(file.name);
  });
};

ui.page.onchange = () => operation(async () => {
  const index = Number(ui.page.value);
  try {
    await render(pdf, index);
  } catch (error) {
    ui.page.value = pageIndex;
    throw error;
  }
  pageIndex = index;
  chooseStamp();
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
  if (!window.chrome?.webview) {
    status('保存・印刷はWindows版アプリで利用できます。');
    return;
  }
  try {
    window.chrome.webview.postMessage({ action, filename, data: bytes.toBase64() });
  } catch (error) {
    status(error.message);
  }
}

ui.save.onclick = () => sendOutput('save');
ui.print.onclick = () => sendOutput('print');
window.chrome?.webview?.addEventListener('message', event => status(event.data));
refreshControls();
