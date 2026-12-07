import { clip, concatTransformationMatrix, endPath, fill, PDFContentStream, popGraphicsState, pushGraphicsState, rectangle, setFillingColor, PDFDict, PDFDocument, PDFName, PDFRawStream, PDFRef, degrees, rgb } from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import { deskewMatrix } from './deskew.mjs';

export const defaultStampColor = '#bf121c';

function stampColor(hex) {
  if (!/^#[0-9a-f]{6}$/i.test(hex)) return rgb(0.75, 0.07, 0.11);
  const packed = Number.parseInt(hex.slice(1), 16);
  return rgb((packed >> 16) / 255, ((packed >> 8) & 255) / 255, (packed & 255) / 255);
}

export const normalizeAngle = angle => ((angle % 360) + 360) % 360;

export const createStampFont = bytes => fontkit.create(new Uint8Array(bytes));
export const stampFeatures = { locl: false };

export function checkPoints(size) {
  return [[0, 0], [size * 0.28, -size * 0.28], [size * 0.83, size * 0.37]];
}

export const isShape = kind => ['line', 'arrow', 'rectangle', 'highlight'].includes(kind);

export function shapeLines(stamp) {
  const width = stamp.width;
  if (stamp.kind === 'arrow') {
    const head = Math.min(12, width / 3);
    return [[[0, 0], [width, 0]], [[width - head, head / 2], [width, 0]], [[width, 0], [width - head, -head / 2]]];
  }
  return [[[0, 0], [width, 0]]];
}

export async function removeDocumentMetadata(bytes) {
  const document = await PDFDocument.load(bytes, { updateMetadata: false });
  const info = document.context.trailerInfo.Info;
  const key = PDFName.of('Metadata');
  const removed = new Set([info]);
  delete document.context.trailerInfo.Info;
  const metadataType = PDFName.of('Metadata');
  const type = PDFName.of('Type');
  for (const [ref, object] of document.context.enumerateIndirectObjects()) {
    const dictionary = object instanceof PDFRawStream ? object.dict : object;
    if (!(dictionary instanceof PDFDict)) continue;
    const xmp = dictionary.get(key);
    if (xmp) {
      removed.add(xmp);
      dictionary.delete(key);
    }
    if (object instanceof PDFRawStream && dictionary.get(type) === metadataType) removed.add(ref);
  }
  for (const ref of removed) if (ref instanceof PDFRef) document.context.delete(ref);
  return document.save();
}

export async function documentProperties(bytes) {
  const document = await PDFDocument.load(bytes, { updateMetadata: false });
  if (!document.context.trailerInfo.Info) {
    return { title: undefined, author: undefined, subject: undefined, keywords: undefined,
      xmp: document.catalog.has(PDFName.of('Metadata')) };
  }
  return { title: document.getTitle(), author: document.getAuthor(), subject: document.getSubject(),
    keywords: document.getKeywords(), xmp: document.catalog.has(PDFName.of('Metadata')) };
}

export function stampLines(stamp) {
  return stamp.text.split(/\r?\n/).map((text, index) => ({ text, y: -stamp.size * 1.35 * index }));
}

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
      const opacity = stamp.opacity ?? 1;
      if (stamp.kind === 'rectangle' || stamp.kind === 'highlight') {
        const fill = stamp.kind === 'highlight';
        page.drawRectangle({ ...offset(stamp, 0, -stamp.height), width: stamp.width, height: stamp.height,
          rotate: degrees(stamp.angle), ...(fill ? { color, opacity } : { borderColor: color, borderOpacity: opacity, borderWidth: 2 }) });
        continue;
      }
      if (isShape(stamp.kind)) {
        for (const [a, b] of shapeLines(stamp)) {
          page.drawLine({ start: offset(stamp, ...a), end: offset(stamp, ...b), thickness: 2, color, opacity });
        }
        continue;
      }
      if (stamp.kind === 'check') {
        const points = checkPoints(stamp.size).map(([x, y]) => offset(stamp, x, y));
        page.drawLine({ start: points[0], end: points[1], thickness: stamp.size * 0.09, color, opacity });
        page.drawLine({ start: points[1], end: points[2], thickness: stamp.size * 0.09, color, opacity });
        continue;
      }
      const family = stamp.font ?? 'sans';
      if (!fonts.has(family)) {
        // The fontkit subset loses visible glyphs in some PDF viewers.
        const font = await document.embedFont(await fontData(family), { features: stampFeatures });
        fonts.set(family, { font, characters: new Set(font.getCharacterSet()) });
      }
      const { font, characters } = fonts.get(family);
      for (const { text: line, y } of stampLines(stamp)) {
        if (!line) continue;
        if ([...line].some(character => !characters.has(character.codePointAt(0)))) {
          throw new Error('同梱フォントで表示できない文字があります。');
        }
        page.drawText(line, {
          ...offset(stamp, 0, y),
          size: stamp.size,
          font,
          rotate: degrees(stamp.angle),
          color, opacity,
        });
      }
    }
    if (edit.deskew) {
      if (page.node.Annots()?.size()) throw new Error('リンク・注釈・フォームがあるページは傾き補正できません。');
      const media = page.getMediaBox();
      const crop = page.getCropBox();
      const left = Math.max(media.x, crop.x);
      const bottom = Math.max(media.y, crop.y);
      const right = Math.min(media.x + media.width, crop.x + crop.width);
      const top = Math.min(media.y + media.height, crop.y + crop.height);
      const box = right > left && top > bottom ? [left, bottom, right, top]
        : [media.x, media.y, media.x + media.width, media.y + media.height];
      page.node.normalize();
      if (page.node.Contents()) {
        const ctx = document.context;
        const pageRect = () => rectangle(box[0], box[1], box[2] - box[0], box[3] - box[1]);
        const start = ctx.register(PDFContentStream.of(ctx.obj({}), [
          pushGraphicsState(), pageRect(), clip(), endPath(),
          pushGraphicsState(), setFillingColor(rgb(1, 1, 1)), pageRect(), fill(), popGraphicsState(),
          concatTransformationMatrix(...deskewMatrix(box, edit.deskew)), pageRect(), clip(), endPath(),
        ]));
        const end = ctx.register(PDFContentStream.of(ctx.obj({}), [popGraphicsState()]));
        page.node.wrapContentStreams(start, end);
      }
    }
  }
}
