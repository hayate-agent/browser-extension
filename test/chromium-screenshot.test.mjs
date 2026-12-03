import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

// Exercise the real Chromium adapter without starting a browser or connection.
const source = (await readFile(new URL('../src/platform/chromium.js', import.meta.url), 'utf8'))
  .replace(/^import .*;\n/gm, '');
function adapter({ granted = true, attachError, captureError, data = 'cG5n' } = {}) {
  const calls = [];
  let platform;
  const chrome = {
    permissions: { contains: async () => granted },
    debugger: {
      attach: async target => { calls.push(['attach', target.tabId]); if (attachError) throw attachError; },
      sendCommand: async (target, method) => {
        calls.push(['capture', target.tabId, method]);
        if (captureError) throw captureError;
        return { data };
      },
      detach: async target => { calls.push(['detach', target.tabId]); },
    },
  };
  vm.runInNewContext(source, {
    chrome, navigator: { userAgent: 'Chrome/123' }, fetch() {}, WebSocket: class {},
    BridgeAgent: class {}, storageOf() {}, wireBackground() {},
    makePlatform(_api, extra) { platform = extra; return extra; },
  });
  return { platform, calls };
}

test('screenshot permission refusal never attaches the debugger', async () => {
  const { platform, calls } = adapter({ granted: false });
  await assert.rejects(platform.screenshot(42), { code: 'CDP_NOT_GRANTED' });
  assert.deepEqual(calls, []);
  assert.equal((await platform.capabilities()).length, 0);
});
test('successful screenshot detaches from the exact captured tab', async () => {
  const { platform, calls } = adapter();
  const result = await platform.screenshot(42);
  assert.equal(result.mime, 'image/png');
  assert.equal(result.base64, 'cG5n');
  assert.deepEqual(calls, [['attach', 42], ['capture', 42, 'Page.captureScreenshot'], ['detach', 42]]);
});
test('capture failure still detaches and preserves the original error', async () => {
  const error = Error('capture failed');
  const { platform, calls } = adapter({ captureError: error });
  await assert.rejects(platform.screenshot(42), e => e === error);
  assert.deepEqual(calls.at(-1), ['detach', 42]);
});
test('oversized and empty captures fail before transport and still detach', async () => {
  for (const [data, code] of [['A'.repeat(3 * 1024 * 1024 + 4), 'SCREENSHOT_TOO_LARGE'], ['', 'INVALID_SCREENSHOT']]) {
    const { platform, calls } = adapter({ data });
    await assert.rejects(platform.screenshot(42), { code });
    assert.deepEqual(calls.at(-1), ['detach', 42]);
  }
});
test('capture at the exact base64 limit remains supported', async () => {
  const data = 'A'.repeat(3 * 1024 * 1024);
  const { platform, calls } = adapter({ data });
  assert.equal((await platform.screenshot(42)).base64.length, data.length);
  assert.deepEqual(calls.at(-1), ['detach', 42]);
});
test('failed attachment never captures or detaches an unowned debugger session', async () => {
  const error = Error('another debugger attached');
  const { platform, calls } = adapter({ attachError: error });
  await assert.rejects(platform.screenshot(42), e => e === error);
  assert.deepEqual(calls, [['attach', 42]]);
});
