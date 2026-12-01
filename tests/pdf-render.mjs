import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import fontkit from '@pdf-lib/fontkit';
import { PDFDocument } from 'pdf-lib';
import { editedPdf } from '../web/pdf.mjs';

test('Poppler draws every visible FAX and Japanese glyph in the saved PDF', async () => {
  const fontBytes = await readFile('node_modules/@expo-google-fonts/noto-sans-jp/400Regular/NotoSansJP_400Regular.ttf');
  const font = fontkit.create(fontBytes);
  const source = await PDFDocument.create();
  const width = 600;
  const height = 200;
  source.addPage([width, height]);
  const lines = ['FAX 000-0000-0000', 'ご担当者様', 'お疲れ様です。11月分の資料です。', 'ご確認よろしくお願いいたします。'];
  const size = 18;
  const scale = 2;
  const x = 30;
  const stamps = lines.map((text, index) => ({
    kind: 'note', text, size, x, y: 165 - index * 35, angle: 0,
  }));
  const output = await editedPdf(await source.save(), [{ rotation: 0, stamps }], fontBytes);
  const directory = await mkdtemp(join(tmpdir(), 'pdf-desktools-'));
  try {
    const file = join(directory, 'stamp.pdf');
    await writeFile(file, output);
    const prefix = join(directory, 'stamp');
    execFileSync('pdftoppm', ['-r', String(72 * scale), '-singlefile', file, prefix]);
    const image = await readFile(prefix + '.ppm');
    const pixelWidth = width * scale;
    const header = `P6\n${pixelWidth} ${height * scale}\n255\n`;
    assert.equal(image.subarray(0, header.length).toString(), header);
    const pixels = image.subarray(header.length);

    for (const stamp of stamps) {
      let left = stamp.x * scale;
      const baseline = (height - stamp.y) * scale;
      for (const character of stamp.text) {
        const glyph = font.glyphForCodePoint(character.codePointAt(0));
        const right = left + glyph.advanceWidth / font.unitsPerEm * size * scale;
        if (character !== ' ') {
          let red = 0;
          for (let row = baseline - size * scale; row < baseline + 5; row++) {
            for (let col = Math.ceil(left + 1); col < right - 1; col++) {
              const pixel = (row * pixelWidth + col) * 3;
              if (pixels[pixel] > 140 && pixels[pixel + 1] < 100 && pixels[pixel + 2] < 100) red++;
            }
          }
          assert.ok(red > 4, `Missing rendered glyph "${character}" at x=${left} in "${stamp.text}"`);
        }
        left = right;
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
