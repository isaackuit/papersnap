// PDF export with pdf-lib. Optional invisible OCR text layer → searchable PDF.
//
// Black-and-white pages (B&W and Ink saver filters) are stored as 1-bit Flate images instead of
// JPEG: no blur around letters, higher resolution, and usually smaller. Ink saver uses the same
// 1-bit data with a Decode array that prints "black" as mid-grey.
import { PDFDocument, StandardFonts, pushGraphicsState, popGraphicsState, concatTransformationMatrix, drawObject } from 'pdf-lib';
import { deflate } from 'pako';
import { db } from './db.js';
import { reencode, decode } from './images.js';

export const QUALITY = {
  small: { maxSide: 1240, q: 0.55, bilevelSide: 1754 },     // B&W ≈ 150 dpi on A4
  standard: { maxSide: 1754, q: 0.72, bilevelSide: 2480 },  // B&W ≈ 200 dpi
  high: { maxSide: 3508, q: 0.88, bilevelSide: 3508 },      // B&W ≈ 300 dpi
};

const SIZES = { a4: [595.28, 841.89], letter: [612, 792] };
const INK_SAVER_GREY = 0.47; // matches the 120/255 ink used by the filter

export const isBilevel = (page) => page.filter === 'bw' || page.filter === 'inksaver';

// Pack an RGBA image into 1-bit rows (1 = white), MSB first, rows padded to whole bytes.
export function packBits(img, threshold = 190) {
  const { data, width: w, height: h } = img;
  const rowBytes = (w + 7) >> 3;
  const out = new Uint8Array(rowBytes * h);
  for (let y = 0; y < h; y++) {
    let o = y * rowBytes, i = y * w * 4, byte = 0, bit = 7;
    for (let x = 0; x < w; x++, i += 4) {
      if (data[i] >= threshold) byte |= 1 << bit;
      if (--bit < 0) { out[o++] = byte; byte = 0; bit = 7; }
    }
    if (bit !== 7) out[o] = byte;
  }
  return out;
}

// One page ready for the PDF: {kind:'jpg', bytes, w, h} or {kind:'bilevel', bytes (deflated), w, h, grey}.
async function pageAsset(page, quality) {
  const proc = await db.get('blobs', `${page.id}:proc`);
  if (!proc) throw new Error('page not ready');
  const preset = QUALITY[quality];
  if (isBilevel(page)) {
    const img = await decode(proc, preset.bilevelSide);
    return { kind: 'bilevel', bytes: deflate(packBits(img)), w: img.width, h: img.height, grey: page.filter === 'inksaver' };
  }
  const jpg = await reencode(proc, preset.maxSide, 'image/jpeg', preset.q);
  return { kind: 'jpg', bytes: new Uint8Array(await jpg.arrayBuffer()) };
}

// Estimate final size by preparing up to 3 pages and extrapolating.
export async function estimatePdfSize(pages, quality) {
  if (!pages.length) return 0;
  const sample = pages.length <= 3 ? pages : [pages[0], pages[Math.floor(pages.length / 2)], pages[pages.length - 1]];
  let bytes = 0;
  for (const p of sample) bytes += (await pageAsset(p, quality)).bytes.length;
  return Math.round((bytes / sample.length) * pages.length + 2000 + pages.length * 600);
}

// Latin-1 only: the standard PDF font can't carry CJK glyphs, and embedding a CJK font
// would add many MB. Chinese text stays searchable in the app; PDF layer covers EN/MS.
const latin = (s) => s.replace(/[^\x20-\x7E\xA0-\xFF]/g, '');

export async function buildPdf(doc, pages, { pageSize = 'a4', quality = 'standard', textLayer = false } = {}, onProgress) {
  const pdf = await PDFDocument.create();
  pdf.setTitle(doc.name);
  pdf.setCreator('PaperSnap');
  pdf.setProducer('PaperSnap');
  const font = textLayer ? await pdf.embedFont(StandardFonts.Helvetica) : null;

  for (let i = 0; i < pages.length; i++) {
    const p = pages[i];
    const asset = await pageAsset(p, quality);
    let draw, iw, ih;
    if (asset.kind === 'jpg') {
      const jpg = await pdf.embedJpg(asset.bytes);
      iw = jpg.width; ih = jpg.height;
      draw = (page, x, y, w, h) => page.drawImage(jpg, { x, y, width: w, height: h });
    } else {
      iw = asset.w; ih = asset.h;
      const dict = { Type: 'XObject', Subtype: 'Image', Width: iw, Height: ih, ColorSpace: 'DeviceGray', BitsPerComponent: 1, Filter: 'FlateDecode' };
      if (asset.grey) dict.Decode = [INK_SAVER_GREY, 1];
      const ref = pdf.context.register(pdf.context.stream(asset.bytes, dict));
      draw = (page, x, y, w, h) => {
        const name = page.node.newXObject('Im', ref);
        page.pushOperators(pushGraphicsState(), concatTransformationMatrix(w, 0, 0, h, x, y), drawObject(name), popGraphicsState());
      };
    }

    let pw, ph;
    if (pageSize === 'fit') {
      // ~200 dpi equivalent of the full-resolution page keeps physical size sensible.
      const full = Math.max(p.width || iw, 1) / iw;
      pw = iw * full * 72 / 200; ph = ih * full * 72 / 200;
    } else {
      [pw, ph] = SIZES[pageSize];
      if (iw > ih) [pw, ph] = [ph, pw];
    }
    const page = pdf.addPage([pw, ph]);
    const s = Math.min(pw / iw, ph / ih);
    const dw = iw * s, dh = ih * s, dx = (pw - dw) / 2, dy = (ph - dh) / 2;
    draw(page, dx, dy, dw, dh);

    if (font && p.ocr?.words?.length) {
      const k = dw / p.ocr.w;
      for (const w of p.ocr.words) {
        const text = latin(w.t);
        if (!text.trim()) continue;
        const boxW = (w.x1 - w.x0) * k, boxH = (w.y1 - w.y0) * k;
        const unit = font.widthOfTextAtSize(text, 1) || 1;
        const size = Math.max(1, Math.min(boxW / unit, boxH * 1.3));
        page.drawText(text, { x: dx + w.x0 * k, y: ph - dy - w.y1 * k + boxH * 0.15, size, font, opacity: 0 });
      }
    }
    onProgress?.((i + 1) / pages.length);
  }
  const bytes = await pdf.save();
  return new Blob([bytes], { type: 'application/pdf' });
}

export async function pageImage(pageId, format) {
  const proc = await db.get('blobs', `${pageId}:proc`);
  if (format === 'png') return reencode(proc, 4096, 'image/png');
  return reencode(proc, 4096, 'image/jpeg', 0.92);
}
