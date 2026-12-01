import { cp, mkdir } from 'node:fs/promises';
import { build } from 'esbuild';

const output = 'dist';
const pdfjs = 'node_modules/pdfjs-dist';
const font = 'node_modules/@expo-google-fonts/noto-sans-jp';
await mkdir(output, { recursive: true });
await Promise.all([
  build({ entryPoints: ['web/main.mjs'], outfile: 'dist/main.mjs', bundle: true, format: 'esm' }),
  cp('web/index.html', 'dist/index.html'),
  cp('web/style.css', 'dist/style.css'),
  cp(`${pdfjs}/build/pdf.worker.mjs`, 'dist/pdf.worker.mjs'),
  ...['cmaps', 'iccs', 'standard_fonts', 'wasm'].map(name =>
    cp(`${pdfjs}/${name}`, `dist/${name}`, { recursive: true })),
  cp(`${font}/400Regular/NotoSansJP_400Regular.ttf`, 'dist/NotoSansJP.ttf'),
  mkdir('dist/licenses', { recursive: true }).then(() => Promise.all([
    cp(`${font}/LICENSE_FONT`, 'dist/licenses/NotoSansJP.txt'),
    cp(`${pdfjs}/LICENSE`, 'dist/licenses/PDF.js.txt'),
    cp('node_modules/pdf-lib/LICENSE.md', 'dist/licenses/pdf-lib.txt'),
    cp('web/licenses/fontkit.txt', 'dist/licenses/fontkit.txt'),
  ])),
]);
