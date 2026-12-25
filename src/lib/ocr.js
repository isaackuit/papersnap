// On-device OCR with Tesseract.js. Worker + wasm core ship with the app;
// language packs are fetched once from our own static host, then cached in IndexedDB
// by Tesseract (works offline afterwards, also inside the Android APK).
import { LANG_BASE_URL, appUrl, isNative } from './platform.js';
import { db } from './db.js';
import { writeBlob } from './share.js';

// In the Android app, Google ML Kit (on-device, offline, models built into the APK) is used by
// default: faster and usually more accurate on phone photos. Tesseract stays as the fallback and
// is the engine on iPhone / web.
export const useMlKit = (settings) => isNative && settings.ocrEngine !== 'tesseract';

export const OCR_LANGS = [
  { code: 'eng', label: 'English', bytes: 2952873 },
  { code: 'msa', label: 'Bahasa Melayu', bytes: 1177136 },
  { code: 'chi_sim', label: '简体中文', bytes: 1718768 },
  { code: 'chi_tra', label: '繁體中文', bytes: 1656239 },
];

let current = null; // {key, worker}

async function getWorker(langs, onProgress) {
  const key = langs.slice().sort().join('+');
  if (current?.key === key) return current.worker;
  if (current) { await current.worker.terminate(); current = null; }
  const { createWorker } = await import('tesseract.js');
  const worker = await createWorker(langs, 1, {
    workerPath: appUrl('ocr/worker.min.js'),
    corePath: appUrl('ocr/core'),
    langPath: LANG_BASE_URL,
    workerBlobURL: false,
    gzip: true,
    logger: (m) => onProgress?.(m),
  });
  current = { key, worker };
  return worker;
}

// Downloads (or loads from cache) the chosen language packs. Called from Settings.
export async function prepareLanguages(langs, onProgress) {
  await getWorker(langs, onProgress);
}

export async function releaseOcr() {
  if (current) { await current.worker.terminate(); current = null; }
}

async function recognizeMlKit(page, proc, langs) {
  const { TextRecognition, Script } = await import('@capacitor-mlkit/text-recognition');
  const { Filesystem, Directory } = await import('@capacitor/filesystem');
  const path = `ocr-${page.id}.jpg`;
  const file = await writeBlob(Filesystem, { path, directory: Directory.Cache }, proc);
  try {
    // The Chinese model also reads Latin letters, so mixed EN/MS/中文 pages work with it.
    const script = langs.some((l) => l.startsWith('chi')) ? Script.Chinese : Script.Latin;
    const res = await TextRecognition.processImage({ path: file.uri, script });
    const words = [];
    for (const b of res.blocks || []) for (const line of b.lines || []) for (const el of line.elements || []) {
      const r = el.boundingBox;
      if (el.text?.trim() && r) words.push({ t: el.text, x0: r.left, y0: r.top, x1: r.right, y1: r.bottom });
    }
    return { text: (res.text || '').trim(), words, engine: 'mlkit' };
  } finally {
    Filesystem.deleteFile({ path, directory: Directory.Cache }).catch(() => {});
  }
}

// Runs OCR on a stored page; saves {text, words, w, h} on the page record.
// settings decides the engine; ML Kit errors fall back to Tesseract.
export async function recognizePage(pageId, langs, onProgress, settings = {}) {
  const page = await db.get('pages', pageId);
  const proc = await db.get('blobs', `${pageId}:proc`);
  if (!page || !proc) throw new Error('page not ready');
  if (useMlKit(settings)) {
    try {
      onProgress?.({ status: 'recognizing text', progress: 0.3 });
      const r = await recognizeMlKit(page, proc, langs);
      page.ocr = { ...r, w: page.width, h: page.height, langs, at: Date.now() };
      await db.put('pages', page);
      return page.ocr;
    } catch (e) {
      console.warn('ML Kit failed, falling back to Tesseract', e);
      if (!LANG_BASE_URL) throw e;
    }
  }
  const worker = await getWorker(langs, onProgress);
  const { data } = await worker.recognize(proc, {}, { text: true, blocks: true });
  const words = [];
  for (const b of data.blocks || []) for (const para of b.paragraphs || []) for (const line of para.lines || []) for (const w of line.words || []) {
    if (w.text?.trim()) words.push({ t: w.text, x0: w.bbox.x0, y0: w.bbox.y0, x1: w.bbox.x1, y1: w.bbox.y1 });
  }
  page.ocr = { text: (data.text || '').trim(), words, w: page.width, h: page.height, langs, engine: 'tesseract', at: Date.now() };
  await db.put('pages', page);
  return page.ocr;
}
