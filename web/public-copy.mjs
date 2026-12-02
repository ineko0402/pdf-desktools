import { PDFDocument } from 'pdf-lib';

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
      const [x1, y1] = view.convertToViewportPoint(rectangle[0], rectangle[1]);
      const [x2, y2] = view.convertToViewportPoint(rectangle[2], rectangle[3]);
      const left = Math.max(0, Math.floor(Math.min(x1, x2)));
      const top = Math.max(0, Math.floor(Math.min(y1, y2)));
      const right = Math.min(canvas.width, Math.ceil(Math.max(x1, x2)));
      const bottom = Math.min(canvas.height, Math.ceil(Math.max(y1, y2)));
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
