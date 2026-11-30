import assert from 'node:assert/strict';
import { require, mockModules } from './testLoader.mjs';
let clicked, popup, options = 0, captures = 0, creates = [], uploads = [], titles = [];
let authenticated = true, captureFails = false, coverFails = false, createFails = false;
let activeId = 7, currentUrl = 'https://example.com/page', captureWait;
const tab = { id: 7, windowId: 2, url: currentUrl, title: 'Current page' };
const local = {};
const badges = [];
let bitmapSize = { width: 1440, height: 900 }, encodeFails = false;
let drawn, bitmapClosed;
const jpeg = new Blob(['encoded'], { type: 'image/jpeg' });
globalThis.createImageBitmap = async blob => {
  assert.equal(blob.type, 'image/png');
  bitmapClosed = false;
  return { ...bitmapSize, close: () => { bitmapClosed = true; } };
};
globalThis.OffscreenCanvas = class {
  constructor(width, height) { this.width = width; this.height = height; }
  getContext() { return { drawImage: (bitmap, ...dest) => { drawn = dest; assert.equal(bitmap.width, bitmapSize.width); } }; }
  async convertToBlob(options) {
    assert.deepEqual(options, { type: 'image/jpeg', quality: 0.8 });
    assert.deepEqual(drawn, [0, 0, this.width, this.height]);
    if (encodeFails) throw new Error('Encoding failed');
    return jpeg;
  }
};
mockModules({
  'webextension-polyfill': {
    action: { onClicked: { addListener: fn => { clicked = fn; } }, setPopup: async value => { popup = value.popup; }, setTitle: async value => { titles.push(value.title); } },
    tabs: { get: async () => ({ ...tab, url: currentUrl }), query: async () => [{ id: activeId }] },
    storage: { local: { set: async values => Object.assign(local, values) } },
  },
  '../utils/browser': { openOptionsPageSafely: async () => { options++; } },
  './screenshot': { captureTabScreenshot: async id => { captures++; assert.equal(id, 7); if (captureWait) await captureWait; return captureFails ? null : 'data:image/png;base64,c2NyZWVuc2hvdA=='; } },
  './badge': { setActionBadge: (...args) => badges.push(args) },
  '@arcable/shared/utils': {
    dataUrlToBlob: require('../../../packages/shared/src/utils/raindropClient.ts').dataUrlToBlob,
    isPanelUrl: value => /^https?:\/\//.test(value),
    createRaindropBookmark: async (token, input) => { assert.equal(token, 'test-session'); if (createFails) throw new Error('offline'); creates.push(input); return { _id: 123 }; },
    uploadRaindropCover: async (token, id, image) => { uploads.push({ token, id, image }); return coverFails ? null : 'https://cover.example/screenshot.png'; },
  },
});
require('../src/background/extensionAction.ts').initExtensionActionBehavior(async () => ({ isAuthenticated: authenticated, accessToken: authenticated ? 'test-session' : undefined }));
assert.equal(popup, '');
await clicked(tab);
assert.equal(options, 0);
assert.deepEqual(drawn, [0, 0, 500, 313]);
assert.equal(bitmapClosed, true);
assert.deepEqual(creates[0], { link: tab.url, title: tab.title, collectionId: -1, pleaseParse: { disabled: true } });
assert.deepEqual(uploads[0], { token: 'test-session', id: 123, image: jpeg });
assert.equal(badges.at(-1)[0], '✅');
assert.equal(badges.at(-1)[2], 3000);
authenticated = false; await clicked(tab);
assert.equal(options, 1); assert.equal(local.optionsInitialTab, 'sync'); assert.equal(creates.length, 1);
authenticated = true;
await clicked({ ...tab, url: 'chrome://extensions' }); assert.equal(captures, 1);
activeId = 8; await clicked(tab); assert.equal(captures, 1); assert.equal(creates.length, 1);
activeId = 7; captureFails = true; await clicked(tab); assert.equal(creates.length, 1);
captureFails = false; currentUrl = 'https://example.com/changed'; await clicked(tab); assert.equal(creates.length, 1);
currentUrl = tab.url;
let release;
captureWait = new Promise(resolve => { release = resolve; });
const saving = clicked(tab);
await new Promise(resolve => setImmediate(resolve));
await clicked(tab); // Repeated clicks while a save is in flight must not duplicate it.
release(); await saving; captureWait = undefined;
assert.equal(creates.length, 2);
coverFails = true; await clicked(tab);
assert.equal(badges.at(-1)[0], '❌'); assert.match(titles.at(-1), /Page saved.*cover upload failed/);
coverFails = false; createFails = true; const beforeUploads = uploads.length; await clicked(tab);
assert.equal(uploads.length, beforeUploads); assert.equal(badges.at(-1)[0], '❌');
createFails = false; await clicked(tab); assert.equal(badges.at(-1)[0], '✅', 'Failure must release the in-flight guard');
bitmapSize = { width: 320, height: 640 }; await clicked(tab);
assert.deepEqual(drawn, [0, 0, 320, 640]);
assert.equal(uploads.at(-1).image, jpeg);
encodeFails = true; const previousUploads = uploads.length; await clicked(tab);
assert.equal(bitmapClosed, true); assert.equal(uploads.length, previousUploads);
assert.match(titles.at(-1), /Page saved.*cover upload failed/);
console.log('PASS proportional cover resizing, no upscaling, JPEG encoding, and encode failure');
console.log('PASS toolbar Unsorted save, screenshot cover, login fallback, tab-change safety, duplicate clicks, and failure feedback');
