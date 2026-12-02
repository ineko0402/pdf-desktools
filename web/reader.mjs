import { TextLayer } from 'pdfjs-dist';

export async function readerPage(page, view, target, overlay) {
  const canvas = document.createElement('canvas');
  const density = window.devicePixelRatio || 1;
  canvas.width = Math.ceil(view.width * density);
  canvas.height = Math.ceil(view.height * density);
  await page.render({ canvas, viewport: view, transform: [density, 0, 0, density, 0, 0] }).promise;
  const text = document.createElement('div');
  text.className = 'textLayer';
  text.style.setProperty('--total-scale-factor', view.scale * view.userUnit);
  text.style.setProperty('--scale-round-x', '1px');
  text.style.setProperty('--scale-round-y', '1px');
  target.replaceChildren(canvas, overlay, text);
  await new TextLayer({ textContentSource: page.streamTextContent(), container: text, viewport: view }).render();
}
