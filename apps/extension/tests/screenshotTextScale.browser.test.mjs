// Build the Chrome extension first. Requires Playwright with Chromium installed
// (set NODE_PATH to its node_modules if installed outside this workspace).
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const { chromium } = createRequire(import.meta.url)('playwright');
const extension = fileURLToPath(new URL('../dist/chrome', import.meta.url));
const profile = await mkdtemp(join(tmpdir(), 'arcable-text-scale-'));
const artifacts = process.env.ARCABLE_ARTIFACTS;
const key = 'editorTextScale';
const viewport = { width: 1100, height: 720 };
let browser, worker;

async function launch(record = false) {
  browser = await chromium.launchPersistentContext(profile, {
    channel: 'chromium',
    executablePath: process.env.CHROME_BIN,
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
    viewport,
    ...(record && artifacts ? { recordVideo: { dir: artifacts, size: viewport } } : {}),
  });
  browser.setDefaultTimeout(5000);
  worker = browser.serviceWorkers()[0] ?? await browser.waitForEvent('serviceworker', { timeout: 5000 });
}

async function openScreenshot() {
  // Populate the same local handoff used by screenshot capture with a test-only image.
  const fixture = browser.pages()[0] ?? await browser.newPage();
  await fixture.setContent(`<!doctype html><body style="margin:56px;background:#eff6ff;color:#18304d;font:20px system-ui">
    <h1>Screenshot text annotations</h1><p>Arcable · Browser regression fixture</p>
    <hr style="border:0;border-bottom:1px solid #a1b7d2;margin:28px 0"></body>`);
  const image = await fixture.screenshot();
  await worker.evaluate((dataUrl) => chrome.storage.local.set({ editorScreenshot: dataUrl, editorDecorationPreferences: { enabled: false } }), `data:image/png;base64,${image.toString('base64')}`);
  const page = await browser.newPage();
  await page.goto(new URL('/editor/index.html', worker.url()).href);
  await page.locator('.tl-canvas').waitFor();
  await page.locator('#editor-status.hidden').waitFor({ state: 'attached' });
  return page;
}

function textShape(page, text) {
  return page.locator('.tl-shape[data-shape-type="text"]').filter({ hasText: text });
}

async function scale(page, text) {
  // The inner rich-text wrapper carries the text shape's scale, not the camera zoom.
  return textShape(page, text).evaluate((el) => {
    const scaled = el.querySelector('[style*="scale("]');
    if (!scaled) throw new Error(el.outerHTML.slice(0, 1500));
    return new DOMMatrix(scaled.style.transform).a;
  });
}

async function addText(page, text, x, y) {
  await page.getByTestId('tools.text').click();
  await page.mouse.click(x, y);
  return finishText(page, text);
}

async function finishText(page, text) {
  await page.locator('.tl-canvas [contenteditable="true"]').waitFor();
  await page.keyboard.insertText(text);
  await page.keyboard.press('Escape');
  return scale(page, text);
}

async function storedScale() {
  return worker.evaluate(async (key) => (await chrome.storage.local.get(key))[key], key);
}

async function expectStored(expected, message) {
  for (let i = 0; i < 40; i++) {
    if (Math.abs((await storedScale()) - expected) < 0.0001) return;
    await delay(25);
  }
  assert.equal(await storedScale(), expected, message);
}

function sameScale(actual, expected, message) {
  assert.ok(Math.abs(actual - expected) < 0.0001, `${message}: expected ${expected}, got ${actual}`);
}

try {
  if (artifacts) await mkdir(artifacts, { recursive: true });
  await launch(true);
  const page = await openScreenshot();
  sameScale(await addText(page, 'Source annotation', 185, 265), 1, 'fresh profile starts at default');
  sameScale(await addText(page, 'Original size', 185, 475), 1, 'default scale');
  await textShape(page, 'Source annotation').getByText('Source annotation').click();
  const box = await textShape(page, 'Source annotation').boundingBox();
  const x = box.x + box.width, y = box.y + box.height;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 155, y + 44, { steps: 12 });
  await page.mouse.up();
  const resized = await scale(page, 'Source annotation');
  assert.ok(resized > 1.4, `source annotation was enlarged: ${resized}`);
  if (artifacts) {
    await page.screenshot({ path: join(artifacts, 'source-resized.png') });
    await delay(650);
  }
  const reused = await addText(page, 'New annotation', 185, 372);
  if (artifacts) {
    await page.screenshot({ path: join(artifacts, 'new-annotation.png') });
    await delay(1300);
  }
  sameScale(reused, resized, 'new text should reuse resized scale');
  await expectStored(resized, 'resize updates local preference');
  sameScale(await scale(page, 'Source annotation'), resized, 'the source keeps its scale');
  sameScale(await scale(page, 'Original size'), 1, 'unselected existing text keeps its scale');
  console.log(`PASS default scale 1; resizing to ${resized} carried over to new text`);

  await textShape(page, 'Original size').getByText('Original size').click();
  await expectStored(1, 'selection updates the preference');
  sameScale(await addText(page, 'After selection', 560, 500), 1, 'new text uses selected scale');

  // Capture tldraw's real clipboard payload in memory instead of writing to the system clipboard.
  await page.evaluate(() => {
    navigator.clipboard.write = async ([item]) => {
      window.testClipboard = await (await item.getType('text/html')).text();
    };
  });
  await textShape(page, 'Original size').getByText('Original size').click();
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+c' : 'Control+c');
  await page.waitForFunction(() => !!window.testClipboard);
  await textShape(page, 'Source annotation').getByText('Source annotation').dblclick();
  await page.locator('.tl-canvas [contenteditable="true"]').waitFor();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.insertText('Source annotation edited');
  await page.keyboard.press('Escape');
  await expectStored(resized, 'editing updates the preference');
  await page.mouse.dblclick(635, 235);
  sameScale(await finishText(page, 'Double click'), resized, 'double-click creation inherits scale');

  await page.getByTestId('tools.text').click();
  await page.mouse.move(545, 570);
  await page.mouse.down();
  await delay(180); // tldraw's text tool distinguishes a drag from a click after 150 ms.
  await page.mouse.move(850, 570, { steps: 8 });
  await page.mouse.up();
  sameScale(await finishText(page, 'Drag a text box'), resized, 'drag-to-create inherits scale');

  const toolbarText = await page.getByTestId('tools.text').boundingBox();
  await page.mouse.move(toolbarText.x + toolbarText.width / 2, toolbarText.y + toolbarText.height / 2);
  await page.mouse.down();
  await page.mouse.move(790, 445, { steps: 12 });
  await page.mouse.up();
  sameScale(await finishText(page, 'Toolbar drag'), resized, 'toolbar drag inherits scale');

  await page.getByTestId('tools.text').click();
  await page.evaluate(() => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/html', window.testClipboard);
    document.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true }));
  });
  const originals = textShape(page, 'Original size');
  await originals.nth(1).waitFor();
  for (const label of await originals.locator('.tl-text-shape-label').all()) {
    sameScale(await label.evaluate(el => new DOMMatrix(el.style.transform).a), 1, 'pasted and original text keep their own scale');
  }
  console.log('PASS selection, editing, alternate creation paths, and existing/pasted scale preservation');

  // Set the non-default scale again after pasting auto-selected the pasted annotation.
  await page.getByTestId('tools.select').click();
  await textShape(page, 'Source annotation').getByText('Source annotation edited', { exact: true }).click();
  await expectStored(resized, 'non-default scale selected before reopening');
  const reopened = await openScreenshot();
  sameScale(await addText(reopened, 'Different screenshot', 185, 265), resized, 'a new screenshot inherits the preference');
  const video = page.video();
  if (video) {
    await page.close();
    await video.saveAs(join(artifacts, 'remember-text-scale.webm'));
    await video.delete();
  }
  await browser.close();
  await launch();
  const restarted = await openScreenshot();
  sameScale(await addText(restarted, 'After restart', 185, 265), resized, 'same profile retains scale across a browser restart');
  console.log('PASS persistence across screenshots and a full Chromium restart');

  for (const invalid of [0, -2, '2']) {
    await worker.evaluate(([key, value]) => chrome.storage.local.set({ [key]: value }), [key, invalid]);
    const page = await openScreenshot();
    sameScale(await addText(page, 'Fallback', 185, 265), 1, `invalid preference ${JSON.stringify(invalid)} falls back to default`);
    await page.close();
  }
  console.log('PASS invalid saved values fall back to the default');
} finally {
  await browser?.close();
  await rm(profile, { recursive: true, force: true });
}
