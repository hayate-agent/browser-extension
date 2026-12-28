import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import { BridgeAgent, SUBPROTOCOL } from '../src/core/agent.js';

const memory = () => { const m = new Map(); return { get: async k => m.get(k), set: async (k, v) => { v === undefined ? m.delete(k) : m.set(k, v); }, m }; };

/** Stub of the agent side: speaks the browser-bridge HTTP + WS protocol. */
async function stub(t, { approved = true } = {}) {
  const seen = { claims: [], tickets: [], hello: [], frames: [], protocols: [] };
  const wss = new WebSocketServer({ noServer: true, handleProtocols: p => (p.has(SUBPROTOCOL) ? SUBPROTOCOL : false) });
  let sockets = [];
  const server = createServer(async (req, res) => {
    let body = ''; for await (const c of req) body += c;
    const json = (status, o) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (req.url === '/api/browser/v1/pairings/claim') { seen.claims.push(JSON.parse(body)); return json(200, { pairingId: 'p_1', credential: 'CRED', status: 'pending-approval' }); }
    if (req.url === '/api/browser/v1/tickets') {
      seen.tickets.push(req.headers.authorization);
      if (req.headers.authorization !== 'Bearer CRED') return json(403, { code: 'REFUSED', error: 'no' });
      if (!approved) return json(409, { code: 'PENDING', error: 'pending' });
      return json(200, { ticket: 'T' + seen.tickets.length });
    }
    json(404, {});
  });
  server.on('upgrade', (req, socket, head) => {
    seen.protocols.push({ url: req.url, offered: req.headers['sec-websocket-protocol'] });
    wss.handleUpgrade(req, socket, head, ws => {
      sockets.push(ws);
      ws.on('message', bytes => {
        const f = JSON.parse(bytes.toString()); seen.frames.push(f);
        if (f.type === 'hello') { seen.hello.push(f); ws.send(JSON.stringify({ type: 'welcome', v: 1, deviceId: 'dev_1', connectionEpoch: 'c_' + seen.hello.length })); }
      });
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => { for (const s of sockets) s.terminate(); server.closeAllConnections(); server.close(); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const command = (ws, frame, epoch = 'c_1') => ws.send(JSON.stringify({ type: 'command', v: 1, connectionEpoch: epoch, browserSessionId: 'b_1', deadline: new Date(Date.now() + 5000).toISOString(), args: {}, ...frame }));
  return { seen, origin, sockets: () => sockets, command };
}

function fakePlatform() {
  const calls = []; const tabs = new Set([99]); let next = 10;
  return {
    calls,
    capabilities: async () => ['dom'],
    tabs,
    tabExists: async id => tabs.has(id),
    openTab: async (url, own) => { calls.push(['open', url]); const id = next++; tabs.add(id); await own(id); return id; },
    closeTab: async id => { calls.push(['close', id]); tabs.delete(id); },
    navigate: async (id, url) => { calls.push(['navigate', id, url]); return { url }; },
    history: async () => ({}),
    dom: async (id, op, args) => { calls.push(['dom', id, op, args]); return { url: 'https://x.example/', title: 'X', documentId: 'd_1', op }; },
  };
}
const until = async (fn, ms = 3000) => { const t = Date.now(); while (!fn()) { if (Date.now() - t > ms) throw Error('timeout'); await new Promise(r => setTimeout(r, 10)); } };

async function ready(t, opts) {
  const s = await stub(t, opts); const platform = fakePlatform(); const storage = memory();
  const agent = new BridgeAgent({ platform, storage, fetch, WebSocket, browser: 'chromium', version: '131' });
  t.after(() => agent.stop());
  return { s, platform, storage, agent };
}

test('pairing claim + connect: ticket in subprotocol (not URL), hello/welcome, credential only in background storage', async t => {
  const { s, agent, storage } = await ready(t);
  assert.deepEqual(await agent.pair(s.origin, 'ABCDE-12345', 'Laptop'), { pairingId: 'p_1', status: 'pending-approval' });
  assert.deepEqual(s.seen.claims[0], { code: 'ABCDE-12345', device: { name: 'Laptop', browser: 'chromium', version: '131', capabilities: ['dom'] } });
  assert.equal(agent.status, 'pending');
  await agent.start(); await until(() => agent.status === 'connected');
  assert.equal(s.seen.tickets[0], 'Bearer CRED');
  assert.equal(s.seen.protocols[0].url, '/api/browser/v1/socket');
  assert.match(s.seen.protocols[0].offered, /hayate\.browser\.v1,\s*ticket\.T1/);
  assert.deepEqual({ ...s.seen.hello[0], receipts: undefined }, { type: 'hello', v: 1, browser: 'chromium', capabilities: ['dom'], receipts: undefined });
  assert.equal(agent.epoch, 'c_1');
  assert.equal((await storage.get('device')).credential, 'CRED');
});

test('release build identity is reported in hello after reconnect without changing pairing', async t => {
  const { s, agent } = await ready(t);
  agent.buildId = 'a'.repeat(64);
  await agent.pair(s.origin, 'C', 'L');
  await agent.start(); await until(() => agent.epoch === 'c_1');
  s.sockets()[0].terminate();
  await until(() => agent.epoch === 'c_2');
  assert.deepEqual(s.seen.hello.map(frame => frame.buildId), [agent.buildId, agent.buildId]);
  assert.equal(s.seen.claims.length, 1);
  assert.equal(Object.hasOwn(s.seen.claims[0].device, 'buildId'), false);
});

test('idle sweep works disconnected, retries failed closes and never closes a personal tab', async t => {
  const { agent, platform, storage } = await ready(t);
  platform.tabs.add(10);
  platform.tabs.add(11);
  await storage.set('tabs', { idle: { tabId: 10, lastActivity: 0 }, used: { tabId: 11, lastActivity: 0 } });
  await agent.touchTab(11);
  await agent.touchTab(99);
  const close = platform.closeTab;
  platform.closeTab = async () => { throw Error('temporary close failure'); };
  await agent.sweepTabs();
  assert.ok((await storage.get('tabs')).idle);
  platform.closeTab = close;
  await agent.sweepTabs();
  assert.deepEqual([...platform.tabs].sort(), [11, 99]);
  await agent.forgetTab(11);
  assert.deepEqual(Object.keys(await storage.get('tabs')), []);
});

test('a failed initial snapshot cannot strand a task tab', async t => {
  const { s, agent, platform, storage } = await ready(t);
  platform.dom = async () => { throw Object.assign(Error('no content'), { code: 'NO_CONTENT_SCRIPT' }); };
  await agent.pair(s.origin, 'C', 'L'); await agent.start(); await until(() => agent.status === 'connected');
  s.command(s.sockets()[0], { requestId: 'failed-open', operation: 'open', tabHandle: 'test', args: { url: 'https://x.example/' } });
  const result = () => s.seen.frames.find(f => f.type === 'result' && f.requestId === 'failed-open');
  await until(result);
  assert.equal(result().error.code, 'NO_CONTENT_SCRIPT');
  assert.deepEqual([...platform.tabs], [99]);
  assert.deepEqual(Object.keys(await storage.get('tabs')), []);
});

test('plain http to a non-loopback agent is refused', async t => {
  const { agent } = await ready(t);
  await assert.rejects(agent.pair('http://agent.example', 'X', 'n'), { code: 'INVALID' });
});

test('open → snapshot → act → wait → close: commands map to platform calls, results carry requestId and are stored as receipts', async t => {
  const { s, agent, platform, storage } = await ready(t);
  await agent.pair(s.origin, 'C', 'L'); await agent.start(); await until(() => agent.status === 'connected');
  const ws = s.sockets()[0]; const results = () => s.seen.frames.filter(f => f.type === 'result');
  const send = async (frame) => { s.command(ws, frame); await until(() => results().some(r => r.requestId === frame.requestId)); return results().find(r => r.requestId === frame.requestId); };

  const opened = await send({ requestId: 'r1', operation: 'open', tabHandle: 't_1', args: { url: 'https://x.example/' } });
  assert.equal(opened.status, 'completed'); assert.equal(opened.result.op, 'snapshot');
  assert.deepEqual(platform.calls[0], ['open', 'https://x.example/']);
  assert.ok(s.seen.frames.some(f => f.type === 'accepted' && f.requestId === 'r1'));
  assert.equal((await send({ requestId: 'r2', operation: 'snapshot', tabHandle: 't_1', args: {} })).status, 'completed');
  assert.equal((await send({ requestId: 'r3', operation: 'fill', tabHandle: 't_1', args: { elementRef: 'e1', value: 'v' } })).status, 'completed');
  assert.equal((await send({ requestId: 'r4', operation: 'click', tabHandle: 't_1', args: { elementRef: 'e2' } })).status, 'completed');
  assert.equal((await send({ requestId: 'r5', operation: 'wait', tabHandle: 't_1', args: { condition: { text: 'ok' } } })).status, 'completed');
  assert.deepEqual(platform.calls.filter(c => c[0] === 'dom').map(c => c[2]), ['snapshot', 'snapshot', 'fill', 'click', 'wait']);
  assert.equal((await send({ requestId: 'r6', operation: 'close', tabHandle: 't_1', args: {} })).result.closed, true);
  assert.deepEqual(platform.calls.at(-1), ['close', 10]);
  assert.equal((await storage.get('receipts')).find(r => r.requestId === 'r4').status, 'completed');
});

test('safety: unknown tab, wrong epoch, passed deadline and unsupported ops are not executed; page cannot name tabs', async t => {
  const { s, agent, platform } = await ready(t);
  await agent.pair(s.origin, 'C', 'L'); await agent.start(); await until(() => agent.status === 'connected');
  const ws = s.sockets()[0]; const res = id => s.seen.frames.find(f => f.type === 'result' && f.requestId === id);
  s.command(ws, { requestId: 'a', operation: 'click', tabHandle: 't_unknown', args: { elementRef: 'e1' } });
  await until(() => res('a')); assert.equal(res('a').error.code, 'UNKNOWN_TAB');
  s.command(ws, { requestId: 'b', operation: 'snapshot', tabHandle: 't_1' }, 'c_OTHER');
  s.command(ws, { requestId: 'c', operation: 'open', tabHandle: 't_9', deadline: new Date(Date.now() - 1000).toISOString(), args: { url: 'https://x.example/' } });
  await until(() => res('c')); assert.equal(res('c').error.code, 'DEADLINE_PASSED');
  s.command(ws, { requestId: 'd', operation: 'open', tabHandle: 't_8', args: { url: 'javascript:alert(1)' } });
  await until(() => res('d')); assert.equal(res('d').error.code, 'INVALID');
  s.command(ws, { requestId: 'e', operation: 'eval', tabHandle: 't_8', args: {} });
  assert.equal(res('b'), undefined);
  assert.equal(platform.calls.filter(c => c[0] === 'open').length, 0);
});

test('no blind replay: a repeated requestId answers from the receipt and never executes twice; an interrupted command reports unknown', async t => {
  const { s, agent, platform, storage } = await ready(t);
  await agent.pair(s.origin, 'C', 'L'); await agent.start(); await until(() => agent.status === 'connected');
  const ws = s.sockets()[0]; const results = id => s.seen.frames.filter(f => f.type === 'result' && f.requestId === id);
  s.command(ws, { requestId: 'o', operation: 'open', tabHandle: 't_1', args: { url: 'https://x.example/' } });
  await until(() => results('o').length === 1);
  s.command(ws, { requestId: 'o', operation: 'open', tabHandle: 't_1', args: { url: 'https://x.example/' } });
  await until(() => results('o').length === 2);
  assert.equal(platform.calls.filter(c => c[0] === 'open').length, 1);
  assert.equal(results('o')[1].status, 'completed');
  // Simulated browser restart after accept but before result.
  await storage.set('receipts', [...await storage.get('receipts'), { requestId: 'half', status: 'accepted', operation: 'click' }]);
  s.command(ws, { requestId: 'half', operation: 'click', tabHandle: 't_1', args: { elementRef: 'e1' } });
  await until(() => results('half').length === 1);
  assert.equal(results('half')[0].error.code, 'OUTCOME_UNKNOWN');
  assert.equal(platform.calls.filter(c => c[0] === 'dom' && c[2] === 'click').length, 0);
});

test('native input failures persist failed receipts and are not replayed', async t => {
  const { s, agent, platform, storage } = await ready(t);
  await agent.pair(s.origin, 'C', 'L'); await agent.start(); await until(() => agent.status === 'connected');
  const ws = s.sockets()[0];
  const results = id => s.seen.frames.filter(f => f.type === 'result' && f.requestId === id);
  s.command(ws, { requestId: 'open-failure-test', operation: 'open', tabHandle: 't_1', args: { url: 'https://x.example/' } });
  await until(() => results('open-failure-test').length === 1);
  let calls = 0;
  platform.dom = async () => { calls++; throw Object.assign(new Error('Native input rejected'), { code: 'NATIVE_INPUT_FAILED' }); };
  for (const operation of ['fill', 'press', 'click']) {
    const requestId = `failed-${operation}`;
    const command = { requestId, operation, tabHandle: 't_1', args: { elementRef: 'e1', value: 'x' } };
    s.command(ws, command);
    await until(() => results(requestId).length === 1);
    assert.equal(results(requestId)[0].status, 'failed');
    assert.equal(results(requestId)[0].error.code, 'NATIVE_INPUT_FAILED');
    const receipt = (await storage.get('receipts')).find(r => r.requestId === requestId);
    assert.equal(receipt.status, 'failed');
    assert.equal(receipt.error.message, 'Native input rejected');
    const before = calls;
    s.command(ws, command);
    await until(() => results(requestId).length === 2);
    assert.equal(results(requestId)[1].status, 'failed');
    assert.equal(calls, before);
  }
  assert.equal(calls, 3);
});

test('reconnect: new ticket, new epoch, terminal receipts reported in hello; revoke (4001) stops reconnecting', async t => {
  const { s, agent } = await ready(t);
  agent.backoff = 10;
  await agent.pair(s.origin, 'C', 'L'); await agent.start(); await until(() => agent.status === 'connected');
  s.command(s.sockets()[0], { requestId: 'o', operation: 'open', tabHandle: 't_1', args: { url: 'https://x.example/' } });
  await until(() => s.seen.frames.some(f => f.type === 'result'));
  s.sockets()[0].terminate();
  await until(() => s.seen.hello.length === 2 && agent.status === 'connected');
  assert.equal(agent.epoch, 'c_2');
  assert.deepEqual(s.seen.hello[1].receipts.map(r => [r.requestId, r.status]), [['o', 'completed']]);
  s.sockets()[1].close(4001, 'revoked');
  await until(() => agent.status === 'revoked');
  await new Promise(r => setTimeout(r, 100));
  assert.equal(s.seen.hello.length, 2);
});

test('unapproved device stays pending and keeps polling; refused credential ends as revoked', async t => {
  const { s, agent, storage } = await ready(t, { approved: false });
  agent.backoff = 10;
  await agent.pair(s.origin, 'C', 'L'); await agent.start();
  await until(() => s.seen.tickets.length >= 2); assert.equal(agent.status, 'pending');
  await storage.set('device', { ...(await storage.get('device')), credential: 'BAD' });
  await until(() => agent.status === 'revoked');
});
