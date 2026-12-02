import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import { getDocument, OPS } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { composePdf, inputPdf, movePage, placePreset, presetStamps } from '../web/project.mjs';
import { createFixture, sampleImage } from './fixtures.mjs';

test('combined pages preserve source geometry, rotation, stamps and raster aspect ratios', async () => {
  const original = await createFixture();
  const sources = new Map([
    ['a', { data: original }],
    ['b', { data: original }],
    ['png', { data: await inputPdf('横長.png', sampleImage(480, 240, 'png')) }],
    ['jpg', { data: await inputPdf('縦長.jpg', sampleImage(240, 480, 'jpeg')) }],
  ]);
  const pages = [
    { id: 'a4', sourceId: 'a', sourceIndex: 3, rotation: 0, stamps: [] },
    { id: 'a2', sourceId: 'a', sourceIndex: 1, rotation: 90, stamps: [
      { kind: 'note', x: 250, y: 160, size: 16, angle: 0, text: 'ご確認ください。', font: 'serif', color: '#2255aa' },
    ] },
    { id: 'b1', sourceId: 'b', sourceIndex: 0, rotation: 90, stamps: [] },
    { id: 'png1', sourceId: 'png', sourceIndex: 0, rotation: 90, stamps: [] },
    { id: 'jpg1', sourceId: 'jpg', sourceIndex: 0, rotation: 0, stamps: [] },
  ];
  movePage(pages, 'a2', 'b1', true);
  assert.deepEqual(pages.map(page => page.id), ['a4', 'b1', 'a2', 'png1', 'jpg1']);
  const result = await composePdf(sources, pages, () =>
    readFile('node_modules/@expo-google-fonts/noto-serif-jp/400Regular/NotoSerifJP_400Regular.ttf'));
  const task = getDocument({ data: result, standardFontDataUrl: 'node_modules/pdfjs-dist/standard_fonts/' });
  try {
    const pdf = await task.promise;
    assert.equal(pdf.numPages, 5);
    const [crop, b, a, png, jpg] = await Promise.all(pages.map((_, index) => pdf.getPage(index + 1)));
    assert.deepEqual(crop.view, [35, 50, 430, 360]);
    assert.deepEqual([crop.rotate, b.rotate, a.rotate, png.rotate, jpg.rotate], [270, 90, 180, 90, 0]);
    const contains = async (page, text) => (await page.getTextContent()).items.some(item => item.str === text);
    assert.ok(await contains(b, '1. Normal'));
    assert.ok(!(await contains(b, 'ご確認ください。')));
    assert.ok(await contains(a, '2. Source rotation 90'));
    assert.ok(await contains(a, 'ご確認ください。'));
    assert.deepEqual(png.view, [0, 0, 360, 180]);
    assert.deepEqual(jpg.view, [0, 0, 180, 360]);
    for (const page of [png, jpg]) assert.ok((await page.getOperatorList()).fnArray.includes(OPS.paintImageXObject));

    const sourceView = a.getViewport({ scale: 1.5 });
    const targetView = crop.getViewport({ scale: 0.75 });
    const originalStamp = pages[2].stamps[0];
    const [placement] = JSON.parse(JSON.stringify(presetStamps([originalStamp], sourceView)));
    const [stamp] = placePreset([placement], targetView, () => 'new-stamp');
    const [left, top] = targetView.convertToViewportPoint(stamp.x, stamp.y);
    assert.ok(Math.abs(left / targetView.width - placement.left) < 0.0001);
    assert.ok(Math.abs(top / targetView.height - placement.top) < 0.0001);
    assert.equal(stamp.angle, 90);
    assert.equal(stamp.size, originalStamp.size);
    assert.equal(stamp.font, 'serif');
    assert.equal(stamp.color, '#2255aa');
    assert.equal(stamp.id, 'new-stamp');
  } finally {
    await task.destroy();
  }

  const source = await PDFDocument.load(original);
  assert.equal(source.getPage(1).getRotation().angle, 90);
});
