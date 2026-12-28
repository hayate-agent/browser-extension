// End-to-end against the real browser-bridge service (hayate-plugins checkout). Skipped when it is not present.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { JSDOM } from 'jsdom';
import { BridgeAgent } from '../src/core/agent.js';
import { DomCore } from '../src/core/dom.js';

const PLUGINS = process.env.HAYATE_PLUGINS ?? path.resolve(import.meta.dirname, '../../hayate-plugins');
const present = existsSync(path.join(PLUGINS, 'browser-bridge/service.mjs')) && existsSync(path.join(PLUGINS, 'agent-link/vendor/websocket.mjs'));

test('real bridge: pair → approve → open → snapshot → fill → click → wait with a jsdom page behind the platform', { skip: !present && 'hayate-plugins checkout not found' }, async t => {
  const { BrowserBridge } = await import(path.join(PLUGINS, 'browser-bridge/service.mjs'));
  const { handleDeviceRequest } = await import(path.join(PLUGINS, 'browser-bridge/http.mjs'));
  const { browserTools } = await import(path.join(PLUGINS, 'browser-bridge/index.mjs'));
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aL1sAAAAASUVORK5CYII=';
  let captures = 0;
  let screenshotGranted = true;
  const { WebSocketServer } = await import(path.join(PLUGINS, 'agent-link/vendor/websocket.mjs'));
  const home = await mkdtemp(path.join(tmpdir(), 'bb-int-'));
  const bridge = new BrowserBridge({ home, WebSocketServer, commandTimeoutMs: 5000, heartbeatMs: 60000 });
  await bridge.start();
  const server = createServer((req, res) => handleDeviceRequest(bridge, req, res));
  server.on('upgrade', (req, socket, head) => bridge.handleUpgrade(req, socket, head));
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${server.address().port}`;

  // The "browser": one jsdom page per tab, driven by the real DomCore through the platform seam.
  const pages = new Map(); let nextTab = 1;
  const html = '<title>Form</title><body><label for=n>Name</label><input id=n><button id=b>Send</button><p id=out></p><script></script></body>';
  const platform = {
    capabilities: async () => ['dom', 'screenshot'], tabExists: async id => pages.has(id),
    screenshot: async id => {
      assert.equal(pages.has(id), true);
      if (!screenshotGranted) throw Object.assign(Error('CDP permission not granted'), { code: 'CDP_NOT_GRANTED' });
      captures++;
      return { mime: 'image/png', base64: png };
    },
    openTab: async (url, own) => { const dom = new JSDOM(html, { url, pretendToBeVisual: true }); const id = nextTab++; pages.set(id, { dom, core: new DomCore(dom.window) });
      await own(id);
      dom.window.document.getElementById('b').addEventListener('click', () => { dom.window.document.getElementById('out').textContent = 'Hello ' + dom.window.document.getElementById('n').value; }); return id; },
    closeTab: async id => { pages.delete(id); }, navigate: async () => ({}), history: async () => ({}),
    dom: (id, op, args) => pages.get(id).core.handle(op, args),
  };
  const mem = new Map();
  const storage = { get: async k => mem.get(k), set: async (k, v) => { v === undefined ? mem.delete(k) : mem.set(k, v); } };
  const agent = new BridgeAgent({ platform, storage, fetch, WebSocket, browser: 'firefox', version: '133' });
  t.after(async () => { agent.stop(); await bridge.stop(); server.closeAllConnections(); server.close(); await rm(home, { recursive: true, force: true }); });

  const { code, pairingId } = await bridge.issuePairing('operator');
  await agent.pair(origin, code, 'Test browser');
  await bridge.approve('operator', pairingId);
  await agent.start();
  for (let i = 0; i < 300 && agent.status !== 'connected'; i++) await new Promise(r => setTimeout(r, 10));
  assert.equal(agent.status, 'connected');
  assert.equal(bridge.devices('operator')[0].connected, true);

  const opened = await bridge.open('task-1', 'operator', { url: 'https://form.example/' });
  assert.equal(opened.status, 'completed');
  const snap = await bridge.command('task-1', { tabHandle: opened.tabHandle, operation: 'snapshot' });
  assert.equal(snap.status, 'completed');
  const live = pages.get(1).core.snapshot();   // refs are stable, so the live ids are what the agent saw
  const input = live.elements.find(e => e.name === 'Name'), button = live.elements.find(e => e.name === 'Send');
  const filled = await bridge.command('task-1', { tabHandle: opened.tabHandle, operation: 'fill', args: { snapshotId: live.snapshotId, elementRef: input.ref, value: 'Karsten' } });
  assert.equal(filled.status, 'completed');
  assert.equal((await bridge.command('task-1', { tabHandle: opened.tabHandle, operation: 'click', args: { elementRef: button.ref } })).status, 'completed');
  const waited = await bridge.command('task-1', { tabHandle: opened.tabHandle, operation: 'wait', args: { condition: { text: 'Hello Karsten' }, timeoutMs: 2000 } });
  assert.equal(waited.status, 'completed');
  assert.equal(pages.get(1).dom.window.document.getElementById('out').textContent, 'Hello Karsten');
  // Real protocol/transport and tool conversion, with capture stubbed at the platform seam.
  const screenshot = browserTools(bridge).find(tool => tool.name === 'plugin_browser_screenshot');
  const shotInput = { tabHandle: opened.tabHandle, requestId: 'integration-shot' };
  const shot = await screenshot.execute(shotInput, { sessionKey: 'task-1' });
  assert.deepEqual(shot.content[1], { type: 'image', data: png, mimeType: 'image/png' });
  assert.equal(JSON.parse(shot.content[0].text).status, 'completed');
  assert.doesNotMatch(shot.content[0].text, /base64|iVBOR/);
  const duplicate = JSON.parse(await screenshot.execute(shotInput, { sessionKey: 'task-1' }));
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.imageAvailable, false);
  assert.equal(captures, 1);
  const foreign = JSON.parse(await screenshot.execute({ tabHandle: opened.tabHandle }, { sessionKey: 'task-2' }));
  assert.equal(foreign.error.code, 'NOT_FOUND');
  assert.equal(captures, 1);
  screenshotGranted = false;
  const denied = JSON.parse(await screenshot.execute({ tabHandle: opened.tabHandle, requestId: 'integration-denied' }, { sessionKey: 'task-1' }));
  assert.equal(denied.status, 'failed');
  assert.equal(denied.error.code, 'CDP_NOT_GRANTED');
  assert.equal(captures, 1);
  // Another task cannot drive this tab; a stale snapshot is reported as a failed receipt, not retried.
  await assert.rejects(bridge.command('task-2', { tabHandle: opened.tabHandle, operation: 'snapshot' }), /Unknown tab/);
  const stale = await bridge.command('task-1', { tabHandle: opened.tabHandle, operation: 'click', args: { snapshotId: 's_old', elementRef: button.ref } });
  assert.equal(stale.status, 'failed'); assert.equal(stale.error.code, 'STALE_SNAPSHOT');
  assert.equal((await bridge.stopSession('task-1', opened.browserSessionId)).status, 'completed');
  assert.equal(pages.size, 0);
});
