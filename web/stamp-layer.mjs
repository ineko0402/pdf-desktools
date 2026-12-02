import { checkPoints, defaultStampColor, isShape, shapeLines, stampFeatures, stampLines } from './pdf.mjs';

const namespace = 'http://www.w3.org/2000/svg';
function element(name, attributes) {
  const node = document.createElementNS(namespace, name);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
  return node;
}

export async function stampLayer(stamps, view, fontFor) {
  const layer = element('svg', { class: 'stamp-layer', 'aria-hidden': 'true',
    viewBox: `0 0 ${view.width} ${view.height}` });
  const coordinates = element('g', { transform: `matrix(${view.transform.join(' ')})` });
  layer.append(coordinates);
  for (const stamp of stamps) {
    const color = stamp.color ?? defaultStampColor;
    const group = element('g', { 'data-stamp': stamp.id,
      transform: `translate(${stamp.x} ${stamp.y}) rotate(${stamp.angle})` });
    const opacity = stamp.opacity ?? 1;
    if (stamp.kind === 'rectangle' || stamp.kind === 'highlight') {
      const fill = stamp.kind === 'highlight';
      group.append(element('rect', { x: 0, y: -stamp.height, width: stamp.width, height: stamp.height,
        fill: fill ? color : 'none', stroke: fill ? 'none' : color, 'stroke-width': 2, opacity }));
    } else if (isShape(stamp.kind)) {
      for (const [[x1, y1], [x2, y2]] of shapeLines(stamp)) {
        group.append(element('line', { x1, y1, x2, y2, stroke: color, 'stroke-width': 2, opacity }));
      }
    } else if (stamp.kind === 'check') {
      const points = checkPoints(stamp.size);
      for (const [index, [x, y]] of points.slice(0, -1).entries()) {
        const [x2, y2] = points[index + 1];
        group.append(element('line', { x1: x, y1: y, x2, y2, stroke: color,
          'stroke-width': stamp.size * 0.09, opacity }));
      }
    } else {
      const font = await fontFor(stamp.font ?? 'sans');
      const scale = stamp.size / font.unitsPerEm;
      for (const { text, y } of stampLines(stamp)) {
        if (!text) continue;
        if ([...text].some(char => !font.hasGlyphForCodePoint(char.codePointAt(0)))) {
          throw new Error('同梱フォントで表示できない文字があります。');
        }
        const line = element('g', { fill: color, opacity, transform: `translate(0 ${y}) scale(${scale})` });
        let x = 0;
        for (const glyph of font.layout(text, stampFeatures).glyphs) {
          line.append(element('path', { d: glyph.path.toSVG(), transform: `translate(${x} 0)` }));
          x += glyph.advanceWidth;
        }
        group.append(line);
      }
    }
    coordinates.append(group);
  }
  return layer;
}
