// Real-extension E2E (Chromium family). Not part of `npm test`; run: node test/e2e/chromium.mjs
// Env: BROWSER_BIN (default Brave), BROWSER_EXTENSION_DIR, HAYATE_PLUGINS, HEADLESS=1 optional.
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import puppeteer from 'puppeteer-core';

const ROOT = path.resolve(import.meta.dirname, '../..');
const PLUGINS = process.env.HAYATE_PLUGINS ?? path.resolve(ROOT, '../hayate-plugins');
const BIN = process.env.BROWSER_BIN ?? '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser';
const EXTENSION = path.resolve(process.env.BROWSER_EXTENSION_DIR ?? path.join(ROOT, 'dist/chromium'));
const { BrowserBridge } = await import(path.join(PLUGINS, 'browser-bridge/service.mjs'));
const { browserTools } = await import(path.join(PLUGINS, 'browser-bridge/index.mjs'));
const { handleDeviceRequest } = await import(path.join(PLUGINS, 'browser-bridge/http.mjs'));
const { WebSocketServer } = await import(path.join(PLUGINS, 'agent-link/vendor/websocket.mjs'));

const home = await mkdtemp(path.join(tmpdir(), 'bb-e2e-'));
const bridge = new BrowserBridge({ home, WebSocketServer, commandTimeoutMs: 15000, heartbeatMs: 60000 });
await bridge.start();
const server = createServer((req, res) => handleDeviceRequest(bridge, req, res));
server.on('upgrade', (req, socket, head) => bridge.handleUpgrade(req, socket, head));
const site = createServer((req, res) => { res.setHeader('content-type', 'text/html'); res.end('<title>Form</title><body><label for=n>Name</label><input id=n><button id=b onclick="document.getElementById(\'out\').textContent=\'Hello \'+document.getElementById(\'n\').value">Send</button><p id=out></p></body>'); });
await new Promise(r => server.listen(0, '127.0.0.1', r));
await new Promise(r => site.listen(0, '127.0.0.1', r));
const origin = `http://127.0.0.1:${server.address().port}`;
const siteUrl = `http://127.0.0.1:${site.address().port}/`;

let browser; const result = { browser: null, steps: [] };
const step = (n, ok, extra) => { result.steps.push({ n, ok, ...(extra ? { extra } : {}) }); console.log(ok ? 'OK  ' : 'FAIL', n, extra ?? ''); if (!ok) throw new Error('step failed: ' + n); };
try {
  browser = await puppeteer.launch({ executablePath: BIN, headless: process.env.HEADLESS === '1', pipe: true, enableExtensions: [EXTENSION], userDataDir: path.join(home, 'profile'), args: ['--no-first-run', '--no-default-browser-check'] });
  result.browser = await browser.version(); console.log(result.browser);
  const sw = await browser.waitForTarget(t => t.type() === 'service_worker' && t.url().startsWith('chrome-extension://'), { timeout: 15000 });
  const extId = new URL(sw.url()).host; step('extension service worker running', true, extId);

  const { code, pairingId } = await bridge.issuePairing('operator');
  const page = await browser.newPage();
  await page.goto(`chrome-extension://${extId}/options.html`);
  const pairRes = await page.evaluate((o, c) => chrome.runtime.sendMessage({ hayate: 'ui', op: 'pair', origin: o, code: c, name: 'e2e chromium' }), origin, code);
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
  const pages = await browser.pages(); let text = null;
  for (const p of pages) if (p.url() === siteUrl) text = await p.$eval('#out', e => e.textContent);
  step('page DOM really changed', text === 'Hello Karsten', text);
  const screenshot = browserTools(bridge).find(tool => tool.name === 'plugin_browser_screenshot');
  const allowed = await page.evaluate(() => chrome.permissions.contains({ permissions: ['debugger'] }));
  step('installed test extension has required debugger grant', allowed === true);
  step('permission UI shows installation-time grant', await page.$eval('#screenshot-status', e => e.textContent === 'Screenshots allowed.'));
  {
    for (let i = 0; i < 100 && !bridge.devices('operator')[0]?.capabilities?.includes('screenshot'); i++) await new Promise(r => setTimeout(r, 100));
    step('debugger grant advertised by connected extension', bridge.devices('operator')[0]?.capabilities?.includes('screenshot') === true);
    const shot = await screenshot.execute({ tabHandle: opened.tabHandle, requestId: 'e2e-granted' }, { sessionKey: 'task-1' });
    step('real screenshot returned as native PNG', shot.content?.[1]?.type === 'image' && shot.content[1].mimeType === 'image/png' && shot.content[1].data.startsWith('iVBOR'));
    const duplicate = JSON.parse(await screenshot.execute({ tabHandle: opened.tabHandle, requestId: 'e2e-granted' }, { sessionKey: 'task-1' }));
    step('duplicate does not capture again', duplicate.duplicate === true && duplicate.imageAvailable === false);
    // Puppeteer also attaches to pages: verify our extension released its session
    // by acquiring a fresh session (an existing extension attachment would reject).
    const detached = await page.evaluate(async url => {
      const tab = (await chrome.tabs.query({})).find(tab => tab.url === url);
      if (!tab) return false;
      const target = { tabId: tab.id };
      await chrome.debugger.attach(target, '1.3');
      await chrome.debugger.detach(target);
      return true;
    }, siteUrl);
    step('debugger detached after screenshot', detached);
  }
  const stopped = await bridge.stopSession('task-1', opened.browserSessionId);
  step('stop session closes tab', stopped.status === 'completed', stopped.status);
  const framed = await bridge.open('task-frame', 'operator', { url: `${siteUrl}framed` });
  const framedPage = await (await browser.waitForTarget(t => t.url() === `${siteUrl}framed`)).page();
  const lastActivity = () => page.evaluate(async h => (await chrome.storage.session.get('tabs')).tabs[h].lastActivity, framed.tabHandle);
  for (const [name, origin] of [['cross-origin', `http://localhost:${site.address().port}`], ['srcdoc', '']]) {
    await framedPage.evaluate(src => {
      const frame = document.createElement('iframe');
      if (src) frame.src = src + '/embedded'; else frame.srcdoc = '<input id=n>';
      return new Promise(done => { frame.onload = () => done(); document.body.replaceChildren(frame); });
    }, origin);
    await page.evaluate(async h => {
      const { tabs } = await chrome.storage.session.get('tabs');
      tabs[h].lastActivity = 1; await chrome.storage.session.set({ tabs });
    }, framed.tabHandle);
    const input = await (await (await framedPage.$('iframe')).contentFrame()).waitForSelector('#n');
    await input.type('x');
    const deadline = Date.now() + 5000;
    while (await lastActivity() === 1 && Date.now() < deadline) await new Promise(r => setTimeout(r, 100));
    step(`typing in a ${name} frame counts as activity`, await lastActivity() > 1);
  }
  await bridge.stopSession('task-frame', framed.browserSessionId);
  const personal = await browser.newPage();
  await personal.goto(`${siteUrl}personal`);
  const idle = await bridge.open('task-idle', 'operator', { url: `${siteUrl}idle` });
  step('idle scenario opens a second controlled tab', idle.status === 'completed', idle.status);
  await page.evaluate(async handle => {
    const { tabs } = await chrome.storage.session.get('tabs');
    if (!tabs?.[handle]) throw Error('Missing ownership in browser session storage');
    tabs[handle].lastActivity = Date.now() - 16 * 60_000;
    await chrome.storage.session.set({ tabs });
    await chrome.alarms.create('hayate-task-tab-cleanup', { when: Date.now() + 100, periodInMinutes: 1 });
  }, idle.tabHandle);
  await page.waitForFunction(async url => !(await chrome.tabs.query({})).some(tab => tab.url === url), { polling: 250, timeout: 65_000 }, `${siteUrl}idle`);
  step('real browser alarm closes the idle controlled tab only', !personal.isClosed());
  console.log('RESULT PASS'); process.exitCode = 0;
} catch (e) { console.log('RESULT FAIL', e.message); process.exitCode = 1; }
finally { await browser?.close().catch(() => {}); server.close(); site.close(); await bridge.stop?.(); await rm(home, { recursive: true, force: true }); setTimeout(() => process.exit(process.exitCode), 200); }
