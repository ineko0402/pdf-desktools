import { mkdir, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { createCanvas } from '@napi-rs/canvas';
import { PDFDocument, StandardFonts, degrees, rgb } from 'pdf-lib';

export const fixtureName = 'スタンプ検証.pdf';
export const cases = [
  { title: '1. Normal', rotation: 0 },
  { title: '2. Source rotation 90', rotation: 90 },
  { title: '3. Rotate in app', rotation: 0 },
  { title: '4. Offset MediaBox and CropBox', rotation: 270 },
];

export async function createFixture() {
  const document = await PDFDocument.create();
  const font = await document.embedFont(StandardFonts.Helvetica);
  for (const [index, sample] of cases.entries()) {
    const page = document.addPage([440, 360]);
    if (index === 3) {
      page.setMediaBox(10, 20, 440, 360);
      page.setCropBox(35, 50, 395, 310);
    }
    page.setRotation(degrees(sample.rotation));
    const { x, y, width, height } = page.getCropBox();
    const gray = rgb(0.65, 0.65, 0.65);
    page.drawRectangle({
      x: x + 20, y: y + 20, width: width - 40, height: height - 40, borderWidth: 1, borderColor: gray,
    });
    for (const fraction of [0.25, 0.5, 0.75]) {
      const gridX = x + fraction * width;
      const gridY = y + fraction * height;
      page.drawLine({ start: { x: gridX, y: y + 20 }, end: { x: gridX, y: y + height - 20 }, color: gray });
      page.drawLine({ start: { x: x + 20, y: gridY }, end: { x: x + width - 20, y: gridY }, color: gray });
    }
    page.drawText(sample.title, { x: x + 30, y: y + 30, font, size: 12 });
  }
  return document.save();
}

export function sampleImage(width, height, type) {
  const canvas = createCanvas(width, height);
  const context = canvas.getContext('2d');
  context.fillStyle = '#24516e';
  context.fillRect(0, 0, width, height);
  context.fillStyle = '#ffc25e';
  context.fillRect(0, 0, width / 2, height / 2);
  return type === 'png' ? canvas.toBuffer('image/png') : canvas.toBuffer('image/jpeg');
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await mkdir('artifacts', { recursive: true });
  const pdf = await createFixture();
  await Promise.all([
    writeFile(`artifacts/${fixtureName}`, pdf),
    writeFile('artifacts/並び替え検証.pdf', pdf),
    writeFile('artifacts/横長サンプル.png', sampleImage(480, 240, 'png')),
    writeFile('artifacts/縦長サンプル.jpg', sampleImage(240, 480, 'jpeg')),
  ]);
}
