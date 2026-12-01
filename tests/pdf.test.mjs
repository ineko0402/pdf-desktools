import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import { getDocument, OPS } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { editedPdf } from '../web/pdf.mjs';
import { cases, createFixture } from './fixtures.mjs';

const fax = 'FAX 000-0000-0000';
const lines = ['ご担当者様', 'お疲れ様です。11月分の資料です。', 'ご確認よろしくお願いいたします。'];
const font = await readFile('node_modules/@expo-google-fonts/noto-sans-jp/400Regular/NotoSansJP_400Regular.ttf');
const load = bytes => getDocument({ data: bytes.slice(),
  standardFontDataUrl: 'node_modules/pdfjs-dist/standard_fonts/',
});
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 0.02, `${actual} != ${expected}`);

test('vector check and embedded Japanese text stay at the chosen positions on all fixture pages', async () => {
  const input = await createFixture();
  const originalTask = load(input);
  const original = await originalTask.promise;
  const edits = [];
  for (const [index, sample] of cases.entries()) {
    const page = await original.getPage(index + 1);
    const rotation = index === 2 ? 90 : 0;
    const view = page.getViewport({ scale: 1.5, rotation: sample.rotation + rotation });
    const stamp = (kind, text, size, left, top) => {
      const [x, y] = view.convertToPdfPoint(left * 1.5, top * 1.5);
      return { kind, text, size, x, y, angle: view.rotation };
    };
    edits.push({ rotation, stamps: [
      stamp('check', '', 18, 95, 75),
      stamp('fax', fax, 14, 120, 110),
      stamp('note', lines.join('\n'), 16, 32, 160),
    ] });
  }
  const result = await editedPdf(input, edits, font);
  const savedTask = load(result);
  const saved = await savedTask.promise;
  try {
    const originalStructure = await PDFDocument.load(input);
    const savedStructure = await PDFDocument.load(result);
    for (const [index, sample] of cases.entries()) {
      const page = await saved.getPage(index + 1);
      const originalPage = await original.getPage(index + 1);
      assert.deepEqual(page.view, originalPage.view);
      assert.equal(page.rotate, sample.rotation + edits[index].rotation);
      assert.deepEqual(savedStructure.getPage(index).getMediaBox(), originalStructure.getPage(index).getMediaBox());
      assert.deepEqual(savedStructure.getPage(index).getCropBox(), originalStructure.getPage(index).getCropBox());
      const view = page.getViewport({ scale: 1 });
      const { items } = await page.getTextContent();
      for (const [lineIndex, text] of [fax, ...lines].entries()) {
        const item = items.find(candidate => candidate.str === text);
        assert.ok(item, JSON.stringify(items.map(i => i.str)));
        const [x, y] = view.convertToViewportPoint(item.transform[4], item.transform[5]);
        near(x, lineIndex === 0 ? 120 : 32);
        near(y, lineIndex === 0 ? 110 : 160 + (lineIndex - 1) * 16 * 1.35);
        near(item.height, lineIndex === 0 ? 14 : 16);
      }
      const [before, after] = await Promise.all([originalPage.getOperatorList(), page.getOperatorList()]);
      const paths = list => list.fnArray.filter(fn => fn === OPS.constructPath).length;
      assert.equal(paths(after) - paths(before), 2);
      assert.ok(!after.fnArray.includes(OPS.paintImageXObject));
    }
  } finally {
    await Promise.all([originalTask.destroy(), savedTask.destroy()]);
  }
});
