// Real-extension E2E (Firefox, WebDriver BiDi, temporary add-on). Not part of `npm test`; run: node test/e2e/firefox.mjs
// Env: BROWSER_BIN (default Firefox.app), HAYATE_PLUGINS, HEADLESS=1 optional.
import { createServer } from 'node:http';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import net from 'node:net';

// Minimal Marionette client (geckodriver-style): one classic session with webSocketUrl:true owns the browser; Puppeteer attaches to its BiDi endpoint.
// Needed because BiDi alone refuses moz-extension:// navigation and a second session is rejected.
async function marionette(port) {
  const sock = await new Promise((res, rej) => { const c = net.connect(port, '127.0.0.1', () => res(c)); c.on('error', rej); });
  let buf = ''; const waiters = new Map(); let first; const firstP = new Promise(r => { first = r; }); let id = 0;
  sock.on('data', d => { buf += d; for (;;) { const m = buf.match(/^(\d+):/); if (!m) break; const n = +m[1], st = m[0].length; if (Buffer.byteLength(buf) < st + n) break; const msg = JSON.parse(buf.slice(st, st + n)); buf = buf.slice(st + n); if (Array.isArray(msg) && msg[0] === 1) waiters.get(msg[1])?.(msg); else first(msg); } });
  await firstP;
  const send = (name, params = {}) => new Promise((resolve, reject) => { const i = ++id; waiters.set(i, m => (m[2] ? reject(new Error(name + ': ' + (m[2].message ?? JSON.stringify(m[2])))) : resolve(m[3]))); const body = JSON.stringify([0, i, name, params]); sock.write(Buffer.byteLength(body) + ':' + body); });
  return { send, close: () => sock.destroy() };
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

const ROOT = path.resolve(import.meta.dirname, '../..');
const PLUGINS = process.env.HAYATE_PLUGINS ?? path.resolve(ROOT, '../hayate-plugins');
const BIN = process.env.BROWSER_BIN ?? '/Applications/Firefox.app/Contents/MacOS/firefox';
const { BrowserBridge } = await import(path.join(PLUGINS, 'browser-bridge/service.mjs'));
const { handleDeviceRequest } = await import(path.join(PLUGINS, 'browser-bridge/http.mjs'));
const { WebSocketServer } = await import(path.join(PLUGINS, 'agent-link/vendor/websocket.mjs'));

const home = await mkdtemp(path.join(tmpdir(), 'bb-e2e-'));
const bridge = new BrowserBridge({ home, WebSocketServer, commandTimeoutMs: 15000, heartbeatMs: 60000 });
await bridge.start();
const server = createServer((req, res) => { res.on('finish', () => process.env.DEBUG_E2E && console.log('http', req.method, req.url, res.statusCode)); handleDeviceRequest(bridge, req, res); });
server.on('upgrade', (req, socket, head) => { process.env.DEBUG_E2E && console.log('upgrade', req.url, 'origin', req.headers.origin, 'proto', String(req.headers['sec-websocket-protocol']).slice(0, 30)); bridge.handleUpgrade(req, socket, head); });
const site = createServer((req, res) => { res.setHeader('content-type', 'text/html'); res.end('<title>Form</title><body><label for=n>Name</label><input id=n><button id=b onclick="document.getElementById(\'out\').textContent=\'Hello \'+document.getElementById(\'n\').value">Send</button><p id=out></p></body>'); });
await new Promise(r => server.listen(0, '127.0.0.1', r));
await new Promise(r => site.listen(0, '127.0.0.1', r));
const origin = `http://127.0.0.1:${server.address().port}`;
const siteUrl = `http://127.0.0.1:${site.address().port}/`;

let mn, ffProc; const result = { browser: null, steps: [] };
const step = (n, ok, extra) => { result.steps.push({ n, ok, ...(extra ? { extra } : {}) }); console.log(ok ? 'OK  ' : 'FAIL', n, extra ?? ''); if (!ok) throw new Error('step failed: ' + n); };
try {
  const UUID = '5b1d3c1e-0000-4000-8000-00000000a11a';
  const profile = path.join(home, 'profile'); await mkdir(profile, { recursive: true });
  await writeFile(path.join(profile, 'user.js'), `user_pref("extensions.webextensions.uuids", ${JSON.stringify(JSON.stringify({ '[EMAIL]': UUID }))});\nuser_pref("xpinstall.signatures.required", false);\nuser_pref("marionette.port", 2828);\nuser_pref("network.proxy.type", 0);\n// Firefox MV3 default CSP carries upload-insecure-requests, which upgrades the plain-http loopback test agent ws:// to wss://. Production agents are https, so only this test relaxes it.\nuser_pref("extensions.webextensions.default-content-security-policy.v3", "script-src 'self';");\n`);
  ffProc = spawn(BIN, ['-profile', profile, '-no-remote', '-marionette', '-remote-allow-system-access', '-remote-debugging-port', '9339'], { env: { ...process.env, MOZ_HEADLESS: '1' }, stdio: 'ignore' });
  for (let i = 0; i < 100 && !mn; i++) { try { mn = await marionette(2828); } catch { await sleep(300); } }
  step('marionette connected', !!mn);
  const caps = await mn.send('WebDriver:NewSession', { webSocketUrl: true });
  const wsUrl = caps.capabilities?.webSocketUrl ?? `ws://127.0.0.1:9339/session/${caps.sessionId}`; console.log('ws', wsUrl.replace(/session\/.*/, 'session/…'), 'cap?', !!caps.capabilities?.webSocketUrl); step('BiDi endpoint from session', !!wsUrl);
  result.browser = caps.capabilities?.browserVersion; console.log('firefox', result.browser);
  const installed = await mn.send('Addon:Install', { path: path.join(ROOT, 'dist/firefox'), temporary: true }); step('temporary add-on installed', !!installed?.value, installed?.value);
  const extId = UUID;

  const { code, pairingId } = await bridge.issuePairing('operator');
  await mn.send('Marionette:SetContext', { value: 'chrome' });
  const optionsUrl = (await mn.send('WebDriver:ExecuteScript', { script: `const url = WebExtensionPolicy.getByID(arguments[0]).getURL('options.html'); const w = Services.wm.getMostRecentWindow('navigator:browser'); w.gBrowser.selectedTab = w.gBrowser.addTab(url, { triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal() }); return url;`, args: [installed.value] })).value;
  await mn.send('Marionette:SetContext', { value: 'content' });
  const tabUrl = async h => { await mn.send('WebDriver:SwitchToWindow', { handle: h, focus: true }); return mn.send('WebDriver:GetCurrentURL'); };
  const findTab = async pred => { for (let i = 0; i < 50; i++) { for (const h of await mn.send('WebDriver:GetWindowHandles')) { const u = (await tabUrl(h))?.value ?? ''; if (pred(u)) return h; } await sleep(200); } };
  const optionsHandle = await findTab(u => u.startsWith('moz-extension://'));
  step('options page opened', !!optionsHandle);
  await mn.send('WebDriver:SwitchToWindow', { handle: optionsHandle });
  const pairRes = (await mn.send('WebDriver:ExecuteAsyncScript', { script: `const [o, c, done] = arguments; (window.wrappedJSObject ?? window).browser.runtime.sendMessage({ hayate: 'ui', op: 'pair', origin: o, code: c, name: 'e2e firefox' }).then(r => done(JSON.parse(JSON.stringify(r))), e => done({ error: String(e) }));`, args: [origin, code] })).value;
  step('pair request', !!pairRes?.pairingId, pairRes?.status ?? JSON.stringify(pairRes));
  await bridge.approve('operator', pairingId);
  for (let i = 0; i < 100 && !bridge.devices('operator')[0]?.connected; i++) await new Promise(r => setTimeout(r, 200));
  step('device connected over WebSocket', bridge.devices('operator')[0]?.connected === true);

  const opened = await bridge.open('task-1', 'operator', { url: siteUrl });
  step('open', opened.status === 'completed', opened.status);
  const snap = await bridge.command('task-1', { tabHandle: opened.tabHandle, operation: 'snapshot' });
  step('snapshot', snap.status === 'completed', snap.status);
  const s = snap.result ?? snap.receipt?.result ?? snap;
  const els = s.elements ?? s.snapshot?.elements ?? JSON.parse(JSON.stringify(snap)).result?.elements;
  const snapshotId = s.snapshotId ?? s.snapshot?.snapshotId;
  const input = els?.find(e => e.name === 'Name'), button = els?.find(e => e.name === 'Send');
  step('snapshot contains Name input + Send button', !!(input && button && snapshotId));
  const filled = await bridge.command('task-1', { tabHandle: opened.tabHandle, operation: 'fill', args: { snapshotId, elementRef: input.ref, value: 'Karsten' } });
  step('fill', filled.status === 'completed', filled.status);
  const clicked = await bridge.command('task-1', { tabHandle: opened.tabHandle, operation: 'click', args: { elementRef: button.ref } });
  step('click', clicked.status === 'completed', clicked.status);
  const waited = await bridge.command('task-1', { tabHandle: opened.tabHandle, operation: 'wait', args: { condition: { text: 'Hello Karsten' }, timeoutMs: 5000 } });
  step('wait (result receipt)', waited.status === 'completed', waited.status);
  const siteHandle = await findTab(u => u === siteUrl); let text = null;
  if (siteHandle) text = (await mn.send('WebDriver:ExecuteScript', { script: `return document.getElementById('out').textContent;` })).value;
  step('page DOM really changed', text === 'Hello Karsten', text);
  const stopped = await bridge.stopSession('task-1', opened.browserSessionId);
  step('stop session closes tab', stopped.status === 'completed', stopped.status);
  console.log('RESULT PASS'); process.exitCode = 0;
} catch (e) { console.log('RESULT FAIL', e.message); process.exitCode = 1; }
finally { mn?.send('Marionette:Quit').catch(() => {}); mn?.close(); await sleep(500); ffProc?.kill(); server.close(); site.close(); await bridge.stop?.(); await rm(home, { recursive: true, force: true }); setTimeout(() => process.exit(process.exitCode), 200); }
