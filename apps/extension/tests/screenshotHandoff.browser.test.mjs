// Build Chrome first. Optionally pass the path to an unmodified Chrome build
// as argv[2] to reproduce the quota error before exercising the fix.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const { chromium } = createRequire(import.meta.url)('playwright');
const viewport = { width: 960, height: 600 };
const artifacts = process.env.ARCABLE_ARTIFACTS;
const launcher = process.env.ALPHA_BRO_BROWSER_LAUNCHER;
const fixture = createServer((_req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.end(`<!doctype html><style>
    body { margin: 0; font: bold 38px system-ui; color: white; }
    section { height: 600px; box-sizing: border-box; padding: 54px; background: #164877; }
    section:nth-child(2) { background: #2d6e39; }
    section:nth-child(3) { background: #813b66; height: 300px; }
    body.alternate section:first-child { background: #a34021; }
  </style><section id="top">Arcable screenshot fixture · TOP</section>
  <section>MIDDLE</section><section>BOTTOM</section>`);
});

async function launch(extension, profile) {
  const start = (options) => chromium.launchPersistentContext(profile, {
    ...options, viewport, channel: 'chromium',
    ignoreDefaultArgs: [...(options.ignoreDefaultArgs ?? []), '--disable-extensions'],
    args: [...(options.args ?? []), '--window-size=1100,850', `--load-extension=${extension}`, `--disable-extensions-except=${extension}`],
  });
  if (!launcher) {
    const context = await start({ headless: true });
    return { context, close: () => context.close() };
  }
  // Unpacked extensions require the temporary persistent context. Adapt the
  // scoped launcher to that context so its budget and cleanup still apply.
  const { launchBrowser } = await import(launcher);
  return launchBrowser({ launch: async (options) => {
    const persistent = await start({ ...options, args: [...options.args, '--remote-debugging-port=0'] });
    try {
      const [port] = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n');
      const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
      const disconnect = browser.close.bind(browser);
      browser.newContext = async () => browser.contexts()[0];
      browser.newPage = () => browser.contexts()[0].newPage();
      browser.close = async () => {
        try { await disconnect(); } finally { await persistent.close(); }
      };
      return browser;
    } catch (error) {
      await persistent.close();
      throw error;
    }
  } }, { webgl: true, context: { viewport } });
}

async function readImage(page, rows) {
  const img = page.locator('.tl-image').first();
  await img.waitFor({ state: 'visible', timeout: 10000 });
  return img.evaluate(async (image, ys) => {
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(image, 0, 0);
    return {
      width: canvas.width, height: canvas.height,
      pixels: ys.map((y) => Array.from(ctx.getImageData(12, y, 1, 1).data)),
      src: image.src,
    };
  }, rows);
}

async function verify(extension, baseline) {
  const profile = await mkdtemp(join(tmpdir(), 'arcable-handoff-'));
  let scoped;
  try {
    scoped = await launch(extension, profile);
    const { context } = scoped;
    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker', { timeout: 10000 });
    const editorPath = new URL('/editor/index.html', worker.url()).href;
    const controller = context.pages()[0] ?? await context.newPage();
    await controller.goto(editorPath);
    const page = await context.newPage();
    const endpoint = `http://127.0.0.1:${fixture.address().port}/`;
    await page.goto(endpoint);
    const tabId = await worker.evaluate(async (url) => (await chrome.tabs.query({ url }))[0].id, endpoint);
    const warnings = [];
    worker.on('console', (message) => {
      if (message.text().startsWith('[screenshot]')) warnings.push(message.text());
    });
    const pressure = await worker.evaluate(async () => {
      // Observe the real API, without substituting a PNG or a quota limit.
      globalThis.captureAttempts = [];
      const capture = chrome.tabs.captureVisibleTab.bind(chrome.tabs);
      chrome.tabs.captureVisibleTab = (windowId, options, callback) => capture(windowId, options, (url) => {
        captureAttempts.push({ url, error: chrome.runtime.lastError?.message });
        callback(url);
      });
      const create = chrome.tabs.create.bind(chrome.tabs);
      chrome.tabs.create = (options, ...rest) => {
        if (globalThis.rejectEditorTab && options.url?.startsWith('editor/index.html?')) {
          throw new Error('Test: editor tab creation rejected');
        }
        return create(options, ...rest);
      };
      await chrome.storage.local.set({ editorDecorationPreferences: { enabled: false } });
      const quota = chrome.storage.local.QUOTA_BYTES;
      const base = await chrome.storage.local.getBytesInUse();
      await chrome.storage.local.set({ quotaFixture: 'x'.repeat(quota - base - 512) });
      return { quota, used: await chrome.storage.local.getBytesInUse() };
    });
    console.log(`${baseline ? 'Baseline' : 'Fixed'} · ${scoped.browser?.version() ?? await page.evaluate(() => navigator.userAgent)} · renderer: ${scoped.renderer ?? 'not probed'}`, pressure);
    async function capture(type = 'TAKE_SCREENSHOT') {
      await page.bringToFront();
      return controller.evaluate(({ type, tabId }) => chrome.runtime.sendMessage({ type, payload: { tabId } }), { type, tabId });
    }
    const response = await capture();
    const attempts = await worker.evaluate(() => captureAttempts.splice(0));
    assert.equal(attempts.length, 1);
    const [captured] = attempts;
    assert.ok(captured?.url?.startsWith('data:image/png;base64,'));
    assert.equal(captured.error, undefined);
    const png = Buffer.from(captured.url.split(',')[1], 'base64');
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    const writeBytes = Buffer.byteLength('editorScreenshot') + Buffer.byteLength(JSON.stringify(captured.url));
    assert.ok(pressure.used + writeBytes > pressure.quota);
    console.log({ response, pngBytes: png.length, oldWriteBytes: writeBytes, captureApiError: captured.error ?? null });
    const local = () => worker.evaluate(async () => ({
      used: await chrome.storage.local.getBytesInUse(),
      legacy: Object.hasOwn(await chrome.storage.local.get('editorScreenshot'), 'editorScreenshot'),
    }));
    assert.deepEqual(await local(), { used: pressure.used, legacy: false });
    if (baseline) {
      assert.deepEqual(response, { success: false });
      assert.equal(context.pages().length, 2, 'failed capture must not open an editor');
      assert.ok(warnings.some((warning) => /Capture failed:.*quota_?bytes/i.test(warning)), warnings.join('\n'));
      console.log('Background warning:', warnings.join('\n'));
      if (artifacts) await page.screenshot({ path: join(artifacts, 'quota-baseline-fixture.png') });
      return { ...pressure, pngBytes: png.length, oldWriteBytes: writeBytes };
    }

    const editor = context.pages().find((candidate) => candidate !== controller && candidate !== page);
    assert.deepEqual(response, { success: true });
    assert.ok(editor, 'successful capture must open an editor');
    const first = await readImage(editor, [12, 570]);
    const firstUrl = editor.url();
    assert.ok(new URL(firstUrl).searchParams.get('screenshot'));
    assert.equal(first.src, captured.url, 'editor must decode the exact captured PNG');
    assert.deepEqual([first.width, first.height], [960, 600]);
    console.log('Quota pressure: exact PNG decoded and visible', first.width, first.height, first.pixels);
    if (artifacts) await editor.screenshot({ path: join(artifacts, 'quota-fixed-editor.png') });
    await editor.close();

    // Back to ordinary storage. Seed the obsolete key, then confirm a normal
    // capture drops only that key and gets a different PNG on a fresh URL.
    await worker.evaluate((url) => chrome.storage.local.remove('quotaFixture')
      .then(() => chrome.storage.local.set({ editorScreenshot: url })), captured.url);
    await page.evaluate(() => {
      document.body.classList.add('alternate');
      document.getElementById('top').textContent += ' · SECOND';
    });
    await delay(600); // Keep independent captures below Chromium's capture rate limit.
    const secondReady = context.waitForEvent('page');
    assert.deepEqual(await capture(), { success: true });
    const secondEditor = await secondReady;
    const second = await readImage(secondEditor, [12]);
    assert.notEqual(secondEditor.url(), firstUrl);
    assert.deepEqual(second.pixels[0], [163, 64, 33, 255]);
    assert.notEqual(second.src, first.src);
    assert.equal((await local()).legacy, false);
    assert.deepEqual(await worker.evaluate(() => chrome.storage.local.get('editorDecorationPreferences')), {
      editorDecorationPreferences: { enabled: false },
    });
    await secondEditor.close();
    // Reopen the earlier editor after the newer capture; its ID still selects its own image.
    await controller.goto(firstUrl);
    assert.equal((await readImage(controller, [12])).src, first.src);
    console.log('Successive viewport captures: distinct IDs and PNGs; older URL still loads its own PNG; legacy key removed, preference retained.');

    await delay(600);
    // Keep the emulated viewport within the headless content surface.
    await page.setViewportSize({ width: viewport.width, height: 480 });
    const fullReady = context.waitForEvent('page');
    assert.deepEqual(await capture('CAPTURE_FULL_PAGE'), { success: true });
    const full = await fullReady;
    const stitched = await readImage(full, [12, 780, 1480]);
    assert.deepEqual([stitched.width, stitched.height], [960, 1500]);
    assert.deepEqual(stitched.pixels, [[163, 64, 33, 255], [45, 110, 57, 255], [129, 59, 102, 255]]);
    assert.ok(stitched.src.startsWith('data:image/png;base64,'));
    console.log('Full page: visible PNG with all three bands', stitched.width, stitched.height, stitched.pixels);
    if (artifacts) await full.screenshot({ path: join(artifacts, 'quota-full-page-editor.png') });
    await full.close();

    const firstId = new URL(firstUrl).searchParams.get('screenshot');
    const keys = (expireId) => worker.evaluate(async (id) => {
      const db = await new Promise((ok, fail) => {
        const request = indexedDB.open('arcable-screenshot-handoff');
        request.onsuccess = () => ok(request.result);
        request.onerror = () => fail(request.error);
      });
      try {
        return await new Promise((ok, fail) => {
          const tx = db.transaction('screenshots', 'readwrite');
          const store = tx.objectStore('screenshots');
          const all = store.getAllKeys();
          if (id) {
            const record = store.get(id);
            record.onsuccess = () => store.put({ ...record.result, expiresAt: 0 }, id);
          }
          tx.oncomplete = () => ok(all.result);
          tx.onabort = () => fail(tx.error);
        });
      } finally { db.close(); }
    }, expireId);
    const beforeFailure = await keys(firstId);
    assert.ok(beforeFailure.includes(firstId));
    await controller.reload();
    await controller.getByText('No screenshot found. Take a screenshot again.', { exact: true }).waitFor();
    // The capture must prune the expired row and roll back only the new row
    // when the editor tab creation fails; other valid screenshots stay put.
    await delay(600);
    await worker.evaluate(() => { globalThis.rejectEditorTab = true; });
    assert.deepEqual(await capture(), { success: false });
    assert.ok(warnings.some((warning) => warning.includes('Test: editor tab creation rejected')));
    assert.deepEqual(await keys(null), beforeFailure.filter((id) => id !== firstId));
    console.log('Expired ID rejected and pruned; failed editor opening discarded only its own handoff.');
    return { ...pressure, pngBytes: png.length, oldWriteBytes: writeBytes };
  } finally {
    try { await scoped?.close(); } finally { await rm(profile, { recursive: true, force: true }); }
  }
}

await new Promise((ready) => fixture.listen(0, '127.0.0.1', ready));
try {
  const baseline = process.argv[2] && await verify(resolve(process.argv[2]), true);
  const fixed = await verify(fileURLToPath(new URL('../dist/chrome', import.meta.url)), false);
  if (baseline) assert.deepEqual(fixed, baseline, 'old and new runs must have identical quota pressure');
} finally {
  await new Promise((done) => fixture.close(done));
}
