// Page lifecycle: capture/import → detect edges → warp + filter → store.
//
// Two queues:
//  - docLock: every change to a document record (adding/removing/reordering pages, renaming)
//    runs one at a time, so parallel imports can't overwrite each other's page lists.
//  - enqueue: heavy image work runs one at a time, so only one full-size image is in memory.
import { db, uid } from './db.js';
import { decode, encode, reencode, rotateBlob } from './images.js';
import { detect, processImage } from './cv.js';
import { emit } from './bus.js';

function serialQueue() {
  let chain = Promise.resolve();
  return (fn) => {
    const p = chain.then(fn, fn);
    chain = p.catch(() => {});
    return p;
  };
}
export const enqueue = serialQueue();
export const docLock = serialQueue();

const THUMB_SIDE = 360;

// Read-modify-write a document under the lock. patch: object or (doc) => changes.
export function updateDoc(docId, patch) {
  return docLock(async () => {
    const doc = await db.get('docs', docId);
    if (!doc) return null;
    const changes = typeof patch === 'function' ? patch(doc) : patch;
    const next = { ...doc, ...changes, updatedAt: Date.now() };
    await db.put('docs', next);
    emit('doc', next);
    return next;
  });
}

async function markFailed(page, err) {
  console.warn('page failed', page.id, err);
  page.rendering = false;
  page.failed = String(err?.message || err || 'error');
  page.version = (page.version || 0) + 1;
  await db.put('pages', page);
  emit('page', page);
}

async function saveRendered(page, out) {
  const proc = await encode(out, 'image/jpeg', 0.9);
  const thumb = await reencode(proc, THUMB_SIDE, 'image/jpeg', 0.8);
  await db.put('blobs', proc, `${page.id}:proc`);
  await db.put('blobs', thumb, `${page.id}:thumb`);
  page.width = out.width; page.height = out.height; page.rendering = false; page.failed = null;
  page.version = (page.version || 0) + 1;
  await db.put('pages', page);
  emit('page', page);
}

// Re-render a page from its original with its current quad / filter / rotation / aspect.
// Never leaves a page stuck in "processing": failures are recorded on the page.
export function renderPage(pageId) {
  return enqueue(async () => {
    const page = await db.get('pages', pageId);
    if (!page) return;
    try {
      const orig = await db.get('blobs', `${pageId}:orig`);
      if (!orig) {
        // Original already removed: rotation is the only change we can still apply.
        const proc = await db.get('blobs', `${pageId}:proc`);
        const delta = (page.rotation || 0) - (page.renderedRotation || 0);
        if (proc && delta) {
          const rotated = await rotateBlob(proc, delta);
          await db.put('blobs', rotated, `${pageId}:proc`);
          await db.put('blobs', await reencode(rotated, THUMB_SIDE), `${pageId}:thumb`);
          page.renderedRotation = page.rotation;
          if (delta % 2) [page.width, page.height] = [page.height, page.width];
        }
        page.rendering = false;
        page.version = (page.version || 0) + 1;
        await db.put('pages', page);
        emit('page', page);
        return;
      }
      if (!page.quad) {
        const det = await detect(await decode(orig, 800));
        page.quad = det.quad;
        page.detected = det.found;
      }
      const img = await decode(orig);
      const out = await processImage(img, { quad: page.quad, rotation: page.rotation, filter: page.filter, aspect: page.aspect });
      page.renderedRotation = page.rotation;
      await saveRendered(page, out);
    } catch (e) {
      // A page that rendered before keeps its last good image; a new one is marked failed.
      if (await db.get('blobs', `${pageId}:proc`)) {
        page.rendering = false;
        await db.put('pages', page);
        emit('page', page);
        throw e;
      }
      await markFailed(page, e);
    }
  });
}

// Step 1 (fast, under the doc lock): store the photo and attach the page to its document.
export function registerPage(docId, blob, settings) {
  return docLock(async () => {
    const page = {
      id: uid(), docId, createdAt: Date.now(),
      quad: null, rotation: 0, renderedRotation: 0,
      filter: settings.defaultFilter, aspect: settings.defaultAspect,
      width: 0, height: 0, hasOriginal: true, rendering: true, failed: null, ocr: null,
    };
    await db.put('blobs', blob, `${page.id}:orig`);
    await db.put('pages', page);
    const doc = await db.get('docs', docId);
    doc.pageIds.push(page.id);
    doc.updatedAt = Date.now();
    await db.put('docs', doc);
    emit('doc', doc);
    return page;
  });
}

// Step 1 + step 2 (detect + render, in the image queue). Resolves with the final page.
export async function addPage(docId, blob, { settings }) {
  const page = await registerPage(docId, blob, settings);
  await renderPage(page.id);
  return db.get('pages', page.id);
}

export async function replaceOriginal(pageId, blob, { render = true } = {}) {
  const page = await db.get('pages', pageId);
  await db.put('blobs', blob, `${pageId}:orig`);
  Object.assign(page, { quad: null, detected: false, rotation: 0, renderedRotation: 0, hasOriginal: true, createdAt: Date.now(), rendering: true, failed: null, ocr: null });
  await db.put('pages', page);
  emit('page', page);
  if (render) await renderPage(pageId);
}

// After the app was closed mid-processing (iOS often kills a PWA in the background),
// pick up every page that was still waiting.
export async function resumePending() {
  const pending = (await db.all('pages')).filter((p) => p.rendering);
  for (const p of pending.sort((a, b) => a.createdAt - b.createdAt)) renderPage(p.id).catch(() => {});
  return pending.length;
}

// New page order from a drag, merged with the stored list: pages added meanwhile are kept
// (appended), pages deleted meanwhile are dropped.
export function reorderPages(docId, order) {
  return updateDoc(docId, (doc) => {
    const stored = new Set(doc.pageIds), dragged = new Set(order);
    return { pageIds: [...order.filter((id) => stored.has(id)), ...doc.pageIds.filter((id) => !dragged.has(id))] };
  });
}

// Remove one page (blobs + record) and detach it from its document, under the doc lock.
export async function deletePage(pageId) {
  const page = await db.get('pages', pageId);
  await Promise.all(['orig', 'proc', 'thumb'].map((k) => db.del('blobs', `${pageId}:${k}`)));
  await db.del('pages', pageId);
  if (page) await updateDoc(page.docId, (doc) => ({ pageIds: doc.pageIds.filter((id) => id !== pageId) }));
}
