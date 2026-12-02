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
  stamps.push({ kind: 'check', x: 360, y: 165, angle: 0, size, color: '#008800' });
  stamps.push({ kind: 'note', x: 400, y: 165, angle: 0, size, text: 'FAX', color: '#0033cc' });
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

    for (const stamp of stamps.slice(0, lines.length)) {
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
    function countColor(left, right, matches) {
      let count = 0;
      for (let row = 30; row < 85; row++) {
        for (let col = left * scale; col < right * scale; col++) {
          const pixel = (row * pixelWidth + col) * 3;
          if (matches(pixels[pixel], pixels[pixel + 1], pixels[pixel + 2])) count++;
        }
      }
      return count;
    }
    assert.ok(countColor(355, 385, (r, g, b) => g > 110 && r < 50 && b < 50) > 30);
    assert.ok(countColor(395, 450, (r, g, b) => b > 150 && r < 50 && g < 100) > 30);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
