import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

// Exercise the real Chromium adapter without starting a browser or connection.
const source = (await readFile(new URL('../src/platform/chromium.js', import.meta.url), 'utf8'))
  .replace(/^import .*;\n/gm, '');
function adapter({ granted = true, attachError, captureError, insertError, mouseError, domError, domResult = { native: true }, data = 'cG5n' } = {}) {
  const calls = [];
  const inputs = [];
  let platform;
  const chrome = {
    permissions: { contains: async () => granted },
    debugger: {
      attach: async target => { calls.push(['attach', target.tabId]); if (attachError) throw attachError; },
      sendCommand: async (target, method, params) => {
        calls.push(['capture', target.tabId, method]);
        if (method.startsWith('Input.')) inputs.push({ method, ...params });
        if (method === 'Input.insertText' && insertError) throw insertError;
        if (method === 'Input.dispatchMouseEvent' && mouseError && params.type === 'mousePressed') throw mouseError;
        if (captureError) throw captureError;
        return { data };
      },
      detach: async target => { calls.push(['detach', target.tabId]); },
    },
  };
  vm.runInNewContext(source, {
    chrome, navigator: { userAgent: 'Chrome/123' }, fetch() {}, WebSocket: class {},
    BridgeAgent: class {}, storageOf() {}, wireBackground() {},
    makePlatform(_api, extra) {
      platform = { ...extra, dom: async (tabId, op, args) => { calls.push(['dom', tabId, op, args]); if (domError) throw domError; return domResult; } };
      return platform;
    },
  });
  return { platform, calls, inputs };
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

test('native fill in a rich-text editor inserts through Input.insertText and always detaches', async () => {
  const { platform, calls } = adapter();
  const result = await platform.dom(7, 'fill', { elementRef: 'e1', value: 'Hallo  Welt' });
  assert.equal(result.inserted, 'native');
  assert.equal(result.native, undefined);
  assert.deepEqual(calls.map(c => c[0]), ['dom', 'attach', 'capture', 'detach']);
  // The adapter runs in a vm realm, so compare plain data rather than prototypes.
  assert.equal(JSON.stringify(calls[0]), JSON.stringify(['dom', 7, 'fill', { elementRef: 'e1', value: 'Hallo  Welt', nativeInput: true }]));
  assert.deepEqual(calls[2], ['capture', 7, 'Input.insertText']);
});

test('native fill sends the text and never a scripted DOM fallback when debugger is granted', async () => {
  const { platform, calls } = adapter();
  await platform.dom(7, 'fill', { elementRef: 'e1', value: 'Grüße ✓' });
  const sent = calls.filter(c => c[0] === 'capture');
  assert.deepEqual(sent, [['capture', 7, 'Input.insertText']]);
  assert.equal(calls.filter(c => c[0] === 'dom' && c[2] === 'fill' && c[3].value === 'Grüße ✓').length, 1);
});

test('empty native fill clears the selected editor content with Backspace and detaches', async () => {
  const { platform, calls } = adapter();
  await platform.dom(7, 'fill', { elementRef: 'e1', value: '' });
  const keys = calls.filter(c => c[0] === 'capture' && c[2] === 'Input.dispatchKeyEvent');
  assert.equal(keys.length, 2);
  assert.equal(calls.at(-1)[0], 'detach');
});

test('without debugger permission fill keeps the scripted DOM path', async () => {
  const { platform, calls } = adapter({ granted: false });
  const result = await platform.dom(7, 'fill', { elementRef: 'e1', value: 'x' });
  assert.equal(result.inserted, undefined);
  assert.deepEqual(calls, [['dom', 7, 'fill', { elementRef: 'e1', value: 'x' }]]);
});

test('failed native insertion still detaches the debugger and preserves the error', async () => {
  const error = Error('insert failed');
  const { platform, calls } = adapter({ insertError: error });
  await assert.rejects(platform.dom(7, 'fill', { elementRef: 'e1', value: 'x' }), e => e === error);
  assert.equal(calls.at(-1)[0], 'detach');
});

test('native press sends keyDown and keyUp with modifiers inside one attach/detach pair', async () => {
  const { platform, calls, inputs } = adapter();
  const result = await platform.dom(7, 'press', { value: 'Control+Enter' });
  assert.equal(result.pressed, 'native');
  assert.deepEqual(inputs.map(i => [i.method, i.type, i.modifiers, i.key]), [
    ['Input.dispatchKeyEvent', 'keyDown', 2, 'Enter'],
    ['Input.dispatchKeyEvent', 'keyUp', 2, 'Enter'],
  ]);
  assert.deepEqual(calls.map(c => c[0]), ['dom', 'attach', 'capture', 'capture', 'detach']);
  // Ctrl combinations must not emit text, even for Enter.
  assert.equal(inputs[0].text, undefined);
  assert.equal(inputs[1].text, undefined);
});

test('native press maps plain characters to text and Shift+letter to the uppercase key', async () => {
  const { platform, inputs } = adapter();
  await platform.dom(7, 'press', { value: 'a' });
  assert.equal(inputs[0].text, 'a');
  assert.equal(inputs[0].code, 'KeyA');
  assert.equal(inputs[0].windowsVirtualKeyCode, 65);
  await platform.dom(7, 'press', { value: 'Shift+a' });
  assert.equal(inputs[2].text, 'A');
  assert.equal(inputs[2].modifiers, 8);
});

test('native press rejects unknown modifiers before attaching the debugger', async () => {
  const { platform, calls } = adapter();
  await assert.rejects(platform.dom(7, 'press', { value: 'Hyper+a' }), { code: 'INVALID' });
  assert.equal(calls.some(c => c[0] === 'attach'), false);
});

test('native press without debugger permission keeps the scripted DOM path', async () => {
  const { platform, calls } = adapter({ granted: false });
  const result = await platform.dom(7, 'press', { value: 'Enter' });
  assert.equal(result.pressed, undefined);
  assert.deepEqual(calls, [['dom', 7, 'press', { value: 'Enter' }]]);
});

test('native click dispatches move/press/release at the prepared viewport point inside one attach/detach pair', async () => {
  const { platform, calls, inputs } = adapter({ domResult: { native: true, x: 120, y: 45, url: 'u' } });
  const result = await platform.dom(7, 'click', { elementRef: 'e1' });
  assert.equal(result.clicked, 'native');
  assert.equal(result.native, undefined);
  assert.equal(result.x, undefined);
  assert.deepEqual(inputs.map(i => [i.method, i.type, i.x, i.y]), [
    ['Input.dispatchMouseEvent', 'mouseMoved', 120, 45],
    ['Input.dispatchMouseEvent', 'mousePressed', 120, 45],
    ['Input.dispatchMouseEvent', 'mouseReleased', 120, 45],
  ]);
  assert.equal(inputs[1].button, 'left');
  assert.equal(inputs[1].clickCount, 1);
  assert.deepEqual(calls.map(c => c[0]), ['dom', 'attach', 'capture', 'capture', 'capture', 'detach']);
  assert.deepEqual(calls[0].slice(0, 3), ['dom', 7, 'click']);
  assert.equal(calls[0][3].nativeInput, true);
});

test('failed native click still detaches the debugger and preserves the error', async () => {
  const error = Error('mouse failed');
  const { platform, calls } = adapter({ domResult: { native: true, x: 1, y: 2 }, mouseError: error });
  await assert.rejects(platform.dom(7, 'click', { elementRef: 'e1' }), e => e === error);
  assert.equal(calls.at(-1)[0], 'detach');
});

test('native click is not sent when the content script rejects the target (covered/outside): no attach, no click', async () => {
  const error = Object.assign(Error('covered'), { code: 'NOT_CLICKABLE' });
  const { platform, calls, inputs } = adapter({ domError: error });
  await assert.rejects(platform.dom(7, 'click', { elementRef: 'e1' }), e => e === error);
  assert.equal(calls.some(c => c[0] === 'attach'), false);
  assert.equal(inputs.length, 0);
});

test('click without debugger permission keeps the scripted DOM path', async () => {
  const { platform, calls } = adapter({ granted: false });
  const result = await platform.dom(7, 'click', { elementRef: 'e1' });
  assert.equal(result.clicked, undefined);
  assert.deepEqual(calls, [['dom', 7, 'click', { elementRef: 'e1' }]]);
});
