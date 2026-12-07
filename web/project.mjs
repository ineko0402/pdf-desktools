import { PDFDocument } from 'pdf-lib';
import { applyEdits, normalizeAngle } from './pdf.mjs';

export async function inputPdf(name, data) {
  const extension = name.split('.').at(-1).toLowerCase();
  if (extension === 'pdf') return data;
  if (!['png', 'jpg', 'jpeg'].includes(extension)) throw new Error('PDF、PNG、JPEGを選択してください。');
  const document = await PDFDocument.create();
  const image = extension === 'png' ? await document.embedPng(data) : await document.embedJpg(data);
  // Use 96 DPI up to an A4-sized rectangle, preserving the image's aspect ratio.
  const landscape = image.width > image.height;
  const scale = Math.min(0.75, (landscape ? 842 : 595) / image.width, (landscape ? 595 : 842) / image.height);
  const width = image.width * scale;
  const height = image.height * scale;
  document.addPage([width, height]).drawImage(image, { x: 0, y: 0, width, height });
  return document.save();
}

export async function sourcePageCount(data) {
  return (await PDFDocument.load(data, { updateMetadata: false })).getPageCount();
}

export async function checkDeskewPages(sources, pages) {
  const documents = new Map();
  for (const page of pages) {
    if (!documents.has(page.sourceId)) {
      documents.set(page.sourceId, await PDFDocument.load(sources.get(page.sourceId).data, { updateMetadata: false }));
    }
    if (documents.get(page.sourceId).getPage(page.sourceIndex).node.Annots()?.size()) {
      throw new Error('リンク・注釈・フォームがあるページは傾き補正できません。適用するページを確認してください。');
    }
  }
}

export async function composePdf(sources, pages, fontData) {
  const documents = new Map();
  for (const { sourceId } of pages) {
    if (!documents.has(sourceId)) {
      documents.set(sourceId, await PDFDocument.load(sources.get(sourceId).data, { updateMetadata: false }));
    }
  }
  const first = documents.get(pages[0].sourceId);
  const inSourceOrder = documents.size === 1 && first.getPageCount() === pages.length
    && pages.every((page, index) => page.sourceIndex === index);
  let document = first;
  if (!inSourceOrder) {
    document = await PDFDocument.create();
    const copiesById = new Map();
    for (const [sourceId, original] of documents) {
      const selected = pages.filter(page => page.sourceId === sourceId);
      const copies = await document.copyPages(original, selected.map(page => page.sourceIndex));
      selected.forEach((page, index) => copiesById.set(page.id, copies[index]));
    }
    for (const page of pages) document.addPage(copiesById.get(page.id));
  }
  await applyEdits(document, pages, fontData);
  return document.save();
}

export function movePage(pages, fromId, toId, after = false) {
  if (fromId === toId) return;
  const index = pages.findIndex(page => page.id === fromId);
  const [page] = pages.splice(index, 1);
  const target = pages.findIndex(item => item.id === toId);
  pages.splice(target + Number(after), 0, page);
}

export function presetStamps(stamps, view) {
  return stamps.map(({ id, x, y, angle, ...fields }) => {
    const [left, top] = view.convertToViewportPoint(x, y);
    return { ...fields, left: left / view.width, top: top / view.height,
      angle: normalizeAngle(angle - view.rotation) };
  });
}

export function placePreset(stamps, view, newId = () => crypto.randomUUID()) {
  return stamps.map(({ left, top, angle, ...fields }) => {
    const [x, y] = view.convertToPdfPoint(left * view.width, top * view.height);
    return { ...fields, id: newId(), x, y, angle: normalizeAngle(angle + view.rotation) };
  });
}
