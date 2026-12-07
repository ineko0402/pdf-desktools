import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createCanvas } from '@napi-rs/canvas';
import { PDFDocument, PDFName, StandardFonts, degrees, rgb } from 'pdf-lib';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { deskewMatrix } from '../web/deskew.mjs';
import { checkDeskewPages, composePdf } from '../web/project.mjs';

test('deskew preserves page boxes and searchable text without rescaling the page content', async () => {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([500, 360]);
  page.setCropBox(40, 20, 400, 300);
  page.setRotation(degrees(90));
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  page.drawText('TIME CARD', { x: 120, y: 180, font });
  const sources = new Map([['source', { data: await pdf.save() }]]);
  const edit = { sourceId:'source', sourceIndex:0, rotation:0, deskew:4, stamps:[] };
  await checkDeskewPages(sources, [edit]);
  const task = getDocument({ data: await composePdf(sources, [edit]),
    standardFontDataUrl: fileURLToPath(new URL('../node_modules/pdfjs-dist/standard_fonts/', import.meta.url)).replaceAll('\\', '/') });
  try {
    const result = await (await task.promise).getPage(1);
    assert.deepEqual(result.view, [40, 20, 440, 320]);
    assert.equal(result.rotate, 90);
    const text = (await result.getTextContent()).items[0];
    assert.equal(text.str, 'TIME CARD');
    const angle = Math.atan2(text.transform[1], text.transform[0]);
    assert.ok(Math.abs(angle + 4 * Math.PI / 180) < 1e-6);
    assert.ok(Math.abs(Math.hypot(text.transform[0], text.transform[1]) - 24) < 1e-5);
    const [a,b,c,d,e,f] = deskewMatrix(result.view, 4);
    assert.ok(Math.abs(text.transform[4] - (a * 120 + c * 180 + e)) < 1e-5);
    assert.ok(Math.abs(text.transform[5] - (b * 120 + d * 180 + f)) < 1e-5);
    const outside = [[40,20], [440,20], [40,320], [440,320]].some(([x,y]) => {
      const tx = a*x + c*y + e;
      const ty = b*x + d*y + f;
      return tx < 40 || tx > 440 || ty < 20 || ty > 320;
    });
    assert.ok(outside, 'Unscaled rotation should extend beyond the fixed CropBox.');
  } finally {
    await task.destroy();
  }
});

test('deskew clips to the fixed paper and fills exposed corners white', async () => {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([200, 200]);
  page.setCropBox(20, 20, 160, 160);
  page.drawRectangle({ x:0, y:0, width:200, height:200, color:rgb(0,1,0) });
  page.drawRectangle({ x:20, y:20, width:160, height:160, color:rgb(1,0,0) });
  const sources = new Map([['source', { data: await pdf.save() }]]);
  const edit = { sourceId:'source', sourceIndex:0, rotation:0, deskew:8, stamps:[] };
  const output = await PDFDocument.load(await composePdf(sources, [edit]));
  // Inspect the surrounding MediaBox to verify the output stream itself clips the drawing.
  output.getPage(0).setCropBox(0, 0, 200, 200);
  const task = getDocument({ data: await output.save() });
  try {
    const result = await (await task.promise).getPage(1);
    const canvas = createCanvas(200, 200);
    const context = canvas.getContext('2d');
    await result.render({ canvasContext:context, viewport:result.getViewport({ scale:1 }), background:'#0000ff' }).promise;
    const pixel = (x,y) => [...context.getImageData(x,y,1,1).data];
    assert.deepEqual(pixel(100,100), [255,0,0,255]);
    assert.deepEqual(pixel(21,21), [255,255,255,255]);
    assert.deepEqual(pixel(100,17), [0,0,255,255]);
  } finally {
    await task.destroy();
  }
});

test('pages with PDF annotations are rejected before deskewing or exporting', async () => {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage();
  const link = pdf.context.register(pdf.context.obj({ Type:'Annot', Subtype:'Link', Rect:[0,0,20,20] }));
  page.node.set(PDFName.of('Annots'), pdf.context.obj([link]));
  const sources = new Map([['source', { data: await pdf.save() }]]);
  const edit = { sourceId:'source', sourceIndex:0, rotation:0, deskew:2, stamps:[] };
  await assert.rejects(() => checkDeskewPages(sources, [edit]), /注釈/);
  await assert.rejects(() => composePdf(sources, [edit]), /注釈/);
});
