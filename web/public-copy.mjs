import { PDFDocument } from 'pdf-lib';
import { deskewMatrix } from './deskew.mjs';

export async function rasterPublicCopy(pdf, pages, rectangles) {
  if (pdf.numPages !== pages.length) throw new Error('墨消し範囲と出力ページが一致しません。');
  const output = await PDFDocument.create({ updateMetadata: false });
  for (const [index, edit] of pages.entries()) {
    const page = await pdf.getPage(index + 1);
    const natural = page.getViewport({ scale: 1 });
    const scale = Math.min(2, 4096 / Math.max(natural.width, natural.height));
    const view = page.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.ceil(view.width);
    canvas.height = Math.ceil(view.height);
    await page.render({ canvas, viewport: view, background: 'white' }).promise;
    const context = canvas.getContext('2d');
    context.fillStyle = '#000';
    for (const rectangle of rectangles.get(edit.id) ?? []) {
      const [x1, y1, x2, y2] = rectangle;
      const matrix = edit.deskew ? deskewMatrix(page.view, edit.deskew) : [1, 0, 0, 1, 0, 0];
      const [a, b, c, d, e, f] = matrix;
      const corners = [[x1, y1], [x1, y2], [x2, y1], [x2, y2]].map(([x, y]) =>
        view.convertToViewportPoint(a * x + c * y + e, b * x + d * y + f));
      const left = Math.max(0, Math.floor(Math.min(...corners.map(([x]) => x))));
      const top = Math.max(0, Math.floor(Math.min(...corners.map(([, y]) => y))));
      const right = Math.min(canvas.width, Math.ceil(Math.max(...corners.map(([x]) => x))));
      const bottom = Math.min(canvas.height, Math.ceil(Math.max(...corners.map(([, y]) => y))));
      // Redaction ranges on content clipped entirely off the fixed paper need no mask.
      if (edit.deskew && (right <= 0 || bottom <= 0 || left >= canvas.width || top >= canvas.height)) continue;
      if (right <= left || bottom <= top) throw new Error(`${index + 1}ページ目の墨消し範囲が無効です。`);
      context.fillRect(left, top, right - left, bottom - top);
    }
    const bitmap = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
    if (!bitmap) throw new Error(`${index + 1}ページ目を画像化できませんでした。`);
    const image = await output.embedPng(await bitmap.arrayBuffer());
    output.addPage([natural.width, natural.height]).drawImage(image, {
      x: 0, y: 0, width: natural.width, height: natural.height,
    });
    canvas.width = canvas.height = 0;
  }
  return output.save();
}
