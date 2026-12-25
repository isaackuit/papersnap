// Compares old (JPEG) vs new (1-bit Flate) PDF output for a B&W page. Writes tests/out/bilevel-*.pdf
import sharp from 'sharp';
import { createRequire } from 'node:module';
import { writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PDFDocument, pushGraphicsState, popGraphicsState, concatTransformationMatrix, drawObject } from 'pdf-lib';
import { deflate } from 'pako';
const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
let cv = require('../node_modules/@techstark/opencv-js/dist/opencv.js');
if (typeof cv.then === 'function') cv = await cv;
await import('../public/worker/imageproc.js');
const P = globalThis.PaperSnapProc;
// packBits copied from src/lib/pdf.js (that module imports browser-only helpers)
function packBits(img, threshold = 190) {
  const { data, width: w, height: h } = img; const rowBytes = (w + 7) >> 3; const out = new Uint8Array(rowBytes * h);
  for (let y = 0; y < h; y++) { let o = y * rowBytes, i = y * w * 4, byte = 0, bit = 7;
    for (let x = 0; x < w; x++, i += 4) { if (data[i] >= threshold) byte |= 1 << bit; if (--bit < 0) { out[o++] = byte; byte = 0; bit = 7; } }
    if (bit !== 7) out[o] = byte; }
  return out;
}
const { data, info } = await sharp(join(here, 'samples/06-shadow.jpg')).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
const src = { data: new Uint8ClampedArray(data), width: info.width, height: info.height };
const det = P.detectQuad(cv, src);
for (const [filter, grey] of [['bw', false], ['inksaver', true]]) {
  const page = P.processPage(cv, src, { quad: det.quad, filter, aspect: 'auto' });
  // Stored page is JPEG q0.9 (as in the app), then each export path:
  const stored = await sharp(Buffer.from(page.data.buffer), { raw: { width: page.width, height: page.height, channels: 4 } }).jpeg({ quality: 90 }).toBuffer();
  for (const [label, side, q] of [['standard', 1754, 72], ['standard', 2480, null]]) {
    const pdf = await PDFDocument.create(); const pg = pdf.addPage([595.28, 841.89]);
    if (q) {
      const jpg = await sharp(stored).resize({ width: side, height: side, fit: 'inside' }).jpeg({ quality: q }).toBuffer();
      const im = await pdf.embedJpg(jpg); const s = Math.min(595.28 / im.width, 841.89 / im.height);
      pg.drawImage(im, { x: 0, y: 0, width: im.width * s, height: im.height * s });
    } else {
      const { data: d, info: inf } = await sharp(stored).resize({ width: side, height: side, fit: 'inside' }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      const bits = deflate(packBits({ data: d, width: inf.width, height: inf.height }));
      const dict = { Type: 'XObject', Subtype: 'Image', Width: inf.width, Height: inf.height, ColorSpace: 'DeviceGray', BitsPerComponent: 1, Filter: 'FlateDecode' };
      if (grey) dict.Decode = [0.47, 1];
      const ref = pdf.context.register(pdf.context.stream(bits, dict)); const name = pg.node.newXObject('Im', ref);
      const s = Math.min(595.28 / inf.width, 841.89 / inf.height);
      pg.pushOperators(pushGraphicsState(), concatTransformationMatrix(inf.width * s, 0, 0, inf.height * s, 0, 0), drawObject(name), popGraphicsState());
    }
    const bytes = await pdf.save();
    const f = join(here, 'out', `bilevel-${filter}-${q ? 'jpeg' : '1bit'}.pdf`);
    writeFileSync(f, bytes);
    console.log(`${filter} ${q ? 'old JPEG 1754px q72' : 'new 1-bit 2480px'}: ${(bytes.length / 1024).toFixed(0)} KB`);
  }
}
process.exit(0);
