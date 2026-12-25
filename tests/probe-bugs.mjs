// Reproduces suspected real-use bugs in headless Chrome. Each check prints PASS/FAIL.
// Usage: npm run build && node tests/probe-bugs.mjs
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeFileSync, mkdirSync } from 'node:fs';
const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
const { chromium } = require(process.env.PLAYWRIGHT_PATH || 'playwright');
const out = (f) => join(here, 'out', f);
mkdirSync(join(here, 'out'), { recursive: true });
writeFileSync(out('broken.heic'), Buffer.from('this is not really an image'));

const server = spawn('npx', ['vite', 'preview', '--port', '4175', '--strictPort'], { cwd: join(here, '..'), stdio: 'pipe', detached: true });
await new Promise((r) => server.stdout.on('data', (d) => String(d).includes('4175') && r()));
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome',
  args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-video-capture=${out('fakecam.y4m')}`] });
const results = [];
const report = (name, ok, detail = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`); };
const samples = ['01-a4-desk', '02-receipt', '03-business-card', '04-oblique', '05-low-light', '06-shadow'].map((s) => join(here, 'samples', s + '.jpg'));

async function fresh() {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true, permissions: ['camera'] });
  const page = await ctx.newPage();
  await page.goto('http://localhost:4175/');
  await page.getByText('No scans yet').waitFor();
  return { ctx, page };
}
const dbState = (page) => page.evaluate(() => new Promise((res) => {
  const r = indexedDB.open('papersnap');
  r.onsuccess = () => {
    const db = r.result, tx = db.transaction(['docs', 'pages'], 'readonly');
    const d = tx.objectStore('docs').getAll(), p = tx.objectStore('pages').getAll();
    tx.oncomplete = () => res({ docs: d.result, pages: p.result });
  };
}));
async function importFiles(page, files) {
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.getByRole('button', { name: 'Import photos' }).click()]);
  await chooser.setFiles(files);
}
const waitIdle = (page, ms = 90000) => page.waitForFunction(() => document.querySelectorAll('.page-thumb').length > 0 && !document.querySelector('.tile-busy'), null, { timeout: ms }).then(() => true, () => false);

try {
  // 1. Multi-select import: every photo must end up in the document, in the chosen order.
  {
    const { ctx, page } = await fresh();
    await importFiles(page, samples);
    await waitIdle(page);
    const s = await dbState(page);
    const doc = s.docs[0];
    const ordered = doc.pageIds.map((id) => s.pages.find((p) => p.id === id)?.createdAt);
    report('import 6 photos → 6 pages in document', doc.pageIds.length === 6 && s.pages.length === 6, `pageIds=${doc.pageIds.length}, pages stored=${s.pages.length}`);
    report('imported pages keep the selection order', ordered.every((t, i) => i === 0 || t >= ordered[i - 1]));
    await ctx.close();
  }
  // 2. A photo the phone can't decode (e.g. HEIC on Android) must not hang the document forever.
  {
    const { ctx, page } = await fresh();
    await importFiles(page, [samples[0], out('broken.heic')]);
    const idle = await waitIdle(page, 40000);
    const exportEnabled = await page.getByRole('button', { name: 'Export', exact: true }).isEnabled().catch(() => false);
    report('undecodable photo does not block the document', idle && exportEnabled, `idle=${idle} exportEnabled=${exportEnabled}`);
    await ctx.close();
  }
  // 3. App closed mid-processing (iOS often kills PWAs): pages must not stay "processing" forever.
  {
    const { ctx, page } = await fresh();
    await importFiles(page, samples.slice(0, 4));
    await page.waitForTimeout(600);
    await page.reload();
    await page.locator('.doc-row').first().click();
    const idle = await waitIdle(page, 60000);
    report('reload mid-processing recovers', idle);
    await ctx.close();
  }
  // 4. Deleting the only page from the editor must land on Home, not a blank screen.
  {
    const { ctx, page } = await fresh();
    await importFiles(page, [samples[1]]);
    await waitIdle(page);
    await page.getByRole('button', { name: 'Edit page 1' }).click();
    await page.getByRole('button', { name: 'Delete page' }).click();
    await page.locator('.sheet').getByRole('button', { name: 'Delete', exact: true }).click();
    const home = await page.getByText('No scans yet').waitFor({ timeout: 5000 }).then(() => true, () => false);
    report('delete last page from editor → Home', home);
    await ctx.close();
  }
  // 5. Batch + auto capture with the page not moving: must not keep re-capturing the same page.
  {
    const { ctx, page } = await fresh();
    await page.getByRole('button', { name: 'Scan', exact: true }).click();
    await page.getByRole('button', { name: '1 page captured' }).waitFor({ timeout: 60000 });
    await page.waitForTimeout(6000);
    const label = await page.locator('.cam-count').getAttribute('aria-label');
    report('auto capture does not duplicate a still page', label === '1 page captured', label);
    await ctx.close();
  }
  // 6. Dragging a corner across the opposite side must not produce a crossed (bow-tie) crop.
  {
    const { ctx, page } = await fresh();
    await importFiles(page, [samples[0]]);
    await waitIdle(page);
    await page.getByRole('button', { name: 'Edit page 1' }).click();
    await page.locator('.handle.corner').first().waitFor();
    const tl = await page.locator('.handle.corner').nth(0).boundingBox();
    const br = await page.locator('.handle.corner').nth(2).boundingBox();
    await page.mouse.move(tl.x + tl.width / 2, tl.y + tl.height / 2);
    await page.mouse.down();
    await page.mouse.move(br.x + br.width / 2 + 30, br.y + br.height / 2 + 30, { steps: 10 });
    await page.mouse.up();
    const pts = await page.locator('.editor-quad').getAttribute('points');
    const q = pts.split(' ').map((s) => s.split(',').map(Number));
    const sgn = (a, b, c) => Math.sign((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]));
    const signs = q.map((_, i) => sgn(q[i], q[(i + 1) % 4], q[(i + 2) % 4]));
    report('corner drag keeps a valid (convex) shape', signs.every((s) => s === signs[0]));
    await ctx.close();
  }
  // 7. Single mode: capture opens the editor right away (no long wait); Save renders the page.
  {
    const { ctx, page } = await fresh();
    await page.getByRole('button', { name: 'Scan', exact: true }).click();
    await page.getByText(/Auto capture on/).click(); // manual
    await page.getByRole('button', { name: 'Single', exact: true }).click();
    await page.waitForFunction(() => !/Getting ready/.test(document.querySelector('.cam-hint')?.innerText || 'Getting ready'), null, { timeout: 60000 });
    const t0 = Date.now();
    await page.getByRole('button', { name: 'Capture', exact: true }).click();
    await page.locator('.handle.corner').first().waitFor({ timeout: 15000 });
    const tEditor = Date.now() - t0;
    await page.waitForFunction(() => {
      const q = document.querySelector('.editor-quad')?.getAttribute('points'); if (!q) return false;
      const xs = q.split(' ').map((p) => +p.split(',')[0]); return Math.min(...xs) > 20; // detected, not full frame
    }, null, { timeout: 15000 }).catch(() => {});
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    const ok = await waitIdle(page, 60000);
    report('single mode → editor fast, save renders', ok && tEditor < 8000, `editor after ${tEditor} ms`);
    // 8. Retake from the editor: editor comes back with the new photo, Save renders it.
    await page.getByRole('button', { name: 'Edit page 1' }).click();
    await page.getByRole('button', { name: 'Retake', exact: true }).click();
    await page.waitForFunction(() => !/Getting ready/.test(document.querySelector('.cam-hint')?.innerText || 'Getting ready'), null, { timeout: 60000 });
    await page.getByRole('button', { name: 'Capture', exact: true }).click();
    await page.locator('.handle.corner').first().waitFor({ timeout: 15000 });
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    report('retake → editor → save', await waitIdle(page, 60000));
    await ctx.close();
  }
  // 9. Leaving a fresh single-capture editor with Back (no Save) still renders the page.
  {
    const { ctx, page } = await fresh();
    await page.getByRole('button', { name: 'Scan', exact: true }).click();
    await page.getByText(/Auto capture on/).click();
    await page.getByRole('button', { name: 'Single', exact: true }).click();
    await page.waitForFunction(() => !/Getting ready/.test(document.querySelector('.cam-hint')?.innerText || 'Getting ready'), null, { timeout: 60000 });
    await page.getByRole('button', { name: 'Capture', exact: true }).click();
    await page.locator('.handle.corner').first().waitFor({ timeout: 15000 });
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    report('back from fresh editor still renders page', await waitIdle(page, 60000));
    await ctx.close();
  }
  // 10. Drag to reorder: new order is saved and no page is lost.
  {
    const { ctx, page } = await fresh();
    await importFiles(page, samples.slice(0, 3));
    await waitIdle(page);
    const before = (await dbState(page)).docs[0].pageIds;
    const g1 = await page.locator('.grip').nth(0).boundingBox();
    const t3 = await page.locator('.page-tile').nth(2).boundingBox();
    await page.mouse.move(g1.x + g1.width / 2, g1.y + g1.height / 2);
    await page.mouse.down();
    await page.mouse.move(t3.x + t3.width / 2, t3.y + t3.height / 2, { steps: 12 });
    await page.mouse.up();
    await page.waitForTimeout(500);
    const after = (await dbState(page)).docs[0].pageIds;
    report('drag reorder saves, keeps all pages', after.length === 3 && after[0] !== before[0] && new Set(after).size === 3, `${before.map((x) => x.slice(-3))} → ${after.map((x) => x.slice(-3))}`);
    await ctx.close();
  }
  // 11. Editor previous/next: moves between pages and keeps the edit made before moving.
  {
    const { ctx, page } = await fresh();
    await importFiles(page, samples.slice(0, 3));
    await waitIdle(page);
    await page.getByRole('button', { name: 'Edit page 1' }).click();
    await page.locator('.handle.corner').first().waitFor();
    await page.getByRole('radio', { name: 'Gray' }).click();
    await page.getByRole('button', { name: 'Next page' }).click();
    await page.locator('.editor-title', { hasText: '2 / 3' }).waitFor({ timeout: 5000 }).catch(() => {});
    const t2 = await page.locator('.editor-title').innerText();
    await page.getByRole('button', { name: 'Next page' }).click();
    await page.locator('.editor-title', { hasText: '3 / 3' }).waitFor({ timeout: 5000 }).catch(() => {});
    const t3 = await page.locator('.editor-title').innerText();
    const nextDisabled = await page.getByRole('button', { name: 'Next page' }).isDisabled();
    await page.getByRole('button', { name: 'Previous page' }).click();
    await page.locator('.editor-title', { hasText: '2 / 3' }).waitFor({ timeout: 5000 }).catch(() => {});
    await page.getByRole('button', { name: 'Previous page' }).click();
    await page.locator('.editor-title', { hasText: '1 / 3' }).waitFor({ timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(300);
    const grayChecked = await page.getByRole('radio', { name: 'Gray' }).getAttribute('aria-checked');
    report('editor prev/next keeps edits', t2.includes('2 / 3') && t3.includes('3 / 3') && nextDisabled && grayChecked === 'true', `${t2.trim()} → ${t3.trim()}, gray kept=${grayChecked}`);
    await ctx.close();
  }
} finally {
  await browser.close();
  try { process.kill(-server.pid); } catch {}
  console.log(`\n${results.filter(Boolean).length}/${results.length} passed`);
  process.exit(0);
}
