import { PDFDocument, degrees, rgb } from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';

export const defaultStampColor = '#bf121c';

function stampColor(hex) {
  if (!/^#[0-9a-f]{6}$/i.test(hex)) return rgb(0.75, 0.07, 0.11);
  const packed = Number.parseInt(hex.slice(1), 16);
  return rgb((packed >> 16) / 255, ((packed >> 8) & 255) / 255, (packed & 255) / 255);
}

export const normalizeAngle = angle => ((angle % 360) + 360) % 360;

function offset(stamp, x, y) {
  const radians = stamp.angle * Math.PI / 180;
  return {
    x: stamp.x + x * Math.cos(radians) - y * Math.sin(radians),
    y: stamp.y + x * Math.sin(radians) + y * Math.cos(radians),
  };
}

export async function editedPdf(source, edits, fontBytes) {
  const document = await PDFDocument.load(source, { updateMetadata: false });
  await applyEdits(document, edits, () => fontBytes);
  return document.save();
}

export async function applyEdits(document, edits, fontData) {
  const fonts = new Map();
  document.registerFontkit(fontkit);
  for (const [index, edit] of edits.entries()) {
    const page = document.getPage(index);
    if (edit.rotation) {
      page.setRotation(degrees(normalizeAngle(page.getRotation().angle + edit.rotation)));
    }
    for (const stamp of edit.stamps) {
      const color = stampColor(stamp.color);
      if (stamp.kind === 'check') {
        const points = [offset(stamp, 0, 0), offset(stamp, stamp.size * 0.28, -stamp.size * 0.28),
          offset(stamp, stamp.size * 0.83, stamp.size * 0.37)];
        page.drawLine({ start: points[0], end: points[1], thickness: stamp.size * 0.09, color });
        page.drawLine({ start: points[1], end: points[2], thickness: stamp.size * 0.09, color });
        continue;
      }
      const family = stamp.font ?? 'sans';
      if (!fonts.has(family)) {
        // The fontkit subset loses visible glyphs in some PDF viewers.
        const font = await document.embedFont(await fontData(family), { features: { locl: false } });
        fonts.set(family, { font, characters: new Set(font.getCharacterSet()) });
      }
      const { font, characters } = fonts.get(family);
      const lines = stamp.text.split(/\r?\n/);
      for (const [lineIndex, line] of lines.entries()) {
        if (!line) continue;
        if ([...line].some(character => !characters.has(character.codePointAt(0)))) {
          throw new Error('同梱フォントで表示できない文字があります。');
        }
        page.drawText(line, {
          ...offset(stamp, 0, -stamp.size * 1.35 * lineIndex),
          size: stamp.size,
          font,
          rotate: degrees(stamp.angle),
          color,
        });
      }
    }
  }
}
