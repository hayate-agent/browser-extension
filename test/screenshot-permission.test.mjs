import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';
import { wireBackground } from '../src/platform/common.js';

const html = await readFile(new URL('../src/ui/options.html', import.meta.url), 'utf8');
const script = await readFile(new URL('../src/ui/options.js', import.meta.url), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));
async function options(t, { chromium = true, granted = false, error } = {}) {
  const dom = new JSDOM(html.replace(/<script[^>]*><\/script>/, ''), { runScripts: 'outside-only' });
  t.after(() => dom.window.close());
  const requests = [];
  dom.window.chrome = {
    runtime: { getManifest: () => ({ permissions: chromium ? ['debugger'] : [] }), sendMessage: async () => ({ status: 'connected' }) },
    permissions: {
      contains: async () => { if (error) throw error; return granted; },
      request: async value => { requests.push(value); throw Error('Must not request debugger at runtime'); },
    },
  };
  dom.window.eval(script);
  await tick();
  return { document: dom.window.document, requests };
}
test('installation-time grant is displayed without requesting optional permissions', async t => {
  const { document, requests } = await options(t, { granted: true });
  assert.equal(document.getElementById('screenshots').hidden, false);
  assert.equal(document.getElementById('enable-screenshots'), null);
  assert.equal(document.getElementById('screenshot-status').textContent, 'Screenshots allowed.');
  assert.deepEqual(requests, []);
});
test('missing grant and permission API failure explain the required extension update', async t => {
  for (const config of [{ granted: false }, { error: Error('refused') }]) {
    const { document, requests } = await options(t, config);
    assert.match(document.getElementById('screenshot-status').textContent, /Approve the extension update/);
    assert.deepEqual(requests, []);
  }
});
test('Firefox hides Chromium-specific permission status', async t => {
  const { document, requests } = await options(t, { chromium: false });
  assert.equal(document.getElementById('screenshots').hidden, true);
  assert.deepEqual(requests, []);
});
test('debugger grant/removal reconnects to refresh hello, but does not revive stopped agents', async () => {
  const listeners = {};
  const api = {
    permissions: Object.fromEntries(['onAdded', 'onRemoved'].map(name => [name, { addListener: fn => { listeners[name] = fn; } }])),
    runtime: { onMessage: { addListener() {} } },
  };
  const calls = [];
  const agent = { running: false, async start() { this.running = true; calls.push('start'); }, stop() { this.running = false; calls.push('stop'); } };
  wireBackground(api, agent, { capabilityPermission: 'debugger' });
  assert.deepEqual(calls, ['start']);
  listeners.onAdded({ permissions: ['tabs'] });
  assert.deepEqual(calls, ['start']);
  for (const event of ['onAdded', 'onRemoved']) listeners[event]({ permissions: ['debugger'] });
  assert.deepEqual(calls, ['start', 'stop', 'start', 'stop', 'start']);
  agent.running = false;
  listeners.onAdded({ permissions: ['debugger'] });
  assert.equal(calls.length, 5);
});
