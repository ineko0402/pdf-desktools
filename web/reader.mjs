import { TextLayer } from 'pdfjs-dist';
import { transformDeskew } from './deskew.mjs';

export async function readerPage(page, view, target, overlay, angle) {
  const canvas = document.createElement('canvas');
  const density = window.devicePixelRatio || 1;
  canvas.width = Math.ceil(view.width * density);
  canvas.height = Math.ceil(view.height * density);
  await page.render({ canvas, viewport: view, transform: [density, 0, 0, density, 0, 0] }).promise;
  const text = document.createElement('div');
  const content = document.createElement('div');
  content.className = 'deskew-reader-content';
  content.append(canvas, overlay, text);
  transformDeskew(content, view.width, view.height, angle);
  target.replaceChildren(content);
  return addTextLayer(page, view, text);
}


export async function addTextLayer(page, view, target) {
  target.className = 'textLayer';
  target.style.setProperty('--total-scale-factor', view.scale * view.userUnit);
  target.style.setProperty('--scale-round-x', '1px');
  target.style.setProperty('--scale-round-y', '1px');
  const layer = new TextLayer({ textContentSource: page.streamTextContent(), container: target, viewport: view });
  await layer.render();
  return layer;
}
