// Connection protocol client (hayate.browser.v1). Background-only: it holds the device credential.
// All browser specifics come in through `platform`, `storage`, `fetch` and `WebSocket`.

export const PROTOCOL_VERSION = 1;
export const SUBPROTOCOL = 'hayate.browser.v1';
const TERMINAL = new Set(['completed', 'failed']);
const DOM_OPS = new Set(['snapshot', 'click', 'fill', 'select', 'press', 'scroll', 'wait']);
const MAX_RECEIPTS = 200;

export class AgentError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

export class BridgeAgent {
  /** @type {string | undefined} */ buildId;
  /** @type {any} */ platform; /** @type {any} */ storage; /** @type {any} */ fetch; /** @type {any} */ WebSocket;
  /** @type {string} */ browser; /** @type {string} */ version; /** @type {any} */ setTimeout; /** @type {any} */ clearTimeout; /** @type {any} */ onStatus;
  /**
   * @param {{ platform: object, storage: {get(k):Promise<any>, set(k,v):Promise<void>}, fetch: typeof fetch,
   *   WebSocket: typeof WebSocket, browser: 'chromium'|'firefox', version?: string, setTimeout?: Function, clearTimeout?: Function, onStatus?: Function }} deps
   */
  constructor(deps) {
    Object.assign(this, { setTimeout: globalThis.setTimeout.bind(globalThis), clearTimeout: globalThis.clearTimeout.bind(globalThis), onStatus: () => {}, version: '', ...deps });
    this.status = 'unpaired';  // unpaired | pending | connecting | connected | revoked | offline
    this.epoch = undefined; this.socket = undefined; this.running = false; this.backoff = 1000; this.timer = undefined;
    this.inflight = new Set();
  }

  #set(status) { this.status = status; this.onStatus(status); }

  /** Pairing step 1: the code only creates a pending request. The operator approves it in Hayate. */
  async pair(origin, code, name) {
    const base = new URL(origin);
    const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(base.host.replace(/:\d+$/, ''));
    if (base.protocol !== 'https:' && !(base.protocol === 'http:' && loopback)) throw new AgentError('INVALID', 'Agent origin must be https');
    const res = await this.fetch(base.origin + '/api/browser/v1/pairings/claim', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, device: { name, browser: this.browser, version: this.version, capabilities: await this.platform.capabilities() } }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new AgentError(body.code ?? 'PAIRING_FAILED', body.error ?? 'Pairing failed');
    await this.storage.set('device', { origin: base.origin, credential: body.credential, pairingId: body.pairingId });
    this.#set('pending');
    return { pairingId: body.pairingId, status: body.status };
  }

  async unpair() { this.stop(); await this.storage.set('device', undefined); await this.storage.set('receipts', []); await this.storage.set('tabs', {}); this.#set('unpaired'); }

  async start() {
    this.running = true;
    const device = await this.storage.get('device');
    if (!device) return this.#set('unpaired');
    await this.#connect(device);
  }

  stop() {
    this.running = false; this.clearTimeout(this.timer); this.timer = undefined;
    try { this.socket?.close(1000, 'stop'); } catch { /* closed */ }
    this.socket = undefined;
  }

  #retry() {
    if (!this.running || this.timer) return;
    this.timer = this.setTimeout(() => { this.timer = undefined; void this.start().catch(() => this.#retry()); }, this.backoff);
    this.backoff = Math.min(this.backoff * 2, 30000);
  }

  async #connect(device) {
    this.#set('connecting');
    let ticket;
    try {
      const res = await this.fetch(device.origin + '/api/browser/v1/tickets', { method: 'POST', headers: { authorization: 'Bearer ' + device.credential, 'content-type': 'application/json' }, body: '{}' });
      const body = await res.json().catch(() => ({}));
      if (res.status === 409) { this.#set('pending'); return this.#retry(); }                 // not approved yet
      if (res.status === 403) { this.running = false; return this.#set('revoked'); }          // refused or revoked: do not hammer
      if (!res.ok) throw new Error('ticket');
      ticket = body.ticket;
    } catch { this.#set('offline'); return this.#retry(); }
    const url = device.origin.replace(/^http/, 'ws') + '/api/browser/v1/socket';
    const ws = new this.WebSocket(url, [SUBPROTOCOL, 'ticket.' + ticket]);   // ticket in the subprotocol list, never the URL
    this.socket = ws; this.epoch = undefined;
    ws.addEventListener('open', async () => {
      const receipts = (await this.storage.get('receipts') ?? []).filter(r => TERMINAL.has(r.status)).map(({ requestId, status, result, error }) => ({ requestId, status, result, error }));
      ws.send(JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, browser: this.browser, capabilities: await this.platform.capabilities(), receipts,
        ...(/^[a-f0-9]{64}$/.test(this.buildId ?? '') ? { buildId: this.buildId } : {}) }));
    });
    ws.addEventListener('message', event => { void this.#message(ws, String(event.data)).catch(() => {}); });
    ws.addEventListener('close', event => {
      if (this.socket !== ws) return;
      this.socket = undefined; this.epoch = undefined;
      if (event.code === 4001) { this.running = false; return this.#set('revoked'); }
      this.#set('offline'); this.#retry();
    });
    ws.addEventListener('error', () => {});
  }

  async #message(ws, raw) {
    let frame; try { frame = JSON.parse(raw); } catch { return; }
    if (frame?.type === 'welcome') { this.epoch = frame.connectionEpoch; this.backoff = 1000; this.#set('connected'); return; }
    if (frame?.type === 'command') await this.#command(ws, frame);
  }

  async #receipts() { return (await this.storage.get('receipts')) ?? []; }
  async #putReceipt(receipt) {
    const list = (await this.#receipts()).filter(r => r.requestId !== receipt.requestId);
    list.push(receipt);
    await this.storage.set('receipts', list.slice(-MAX_RECEIPTS));
  }

  #send(ws, frame) { if (ws.readyState === 1) ws.send(JSON.stringify(frame)); }

  async #command(ws, frame) {
    // Authority comes from the agent's envelope on this socket/epoch, never from page content.
    if (frame.v !== PROTOCOL_VERSION || frame.connectionEpoch !== this.epoch || typeof frame.requestId !== 'string') return;
    const { requestId } = frame;
    if (this.inflight.has(requestId)) return;                  // already running: do not start a second time
    const known = (await this.#receipts()).find(r => r.requestId === requestId);
    if (known) {                                               // replay of a known command: answer from the receipt, never execute again
      if (TERMINAL.has(known.status)) this.#send(ws, { type: 'result', requestId, status: known.status, result: known.result, error: known.error });
      else this.#send(ws, { type: 'result', requestId, status: 'failed', error: { code: 'OUTCOME_UNKNOWN', message: 'Command was accepted before a restart; outcome unknown. Take a fresh snapshot' } });
      return;
    }
    const fail = (code, message) => this.#send(ws, { type: 'result', requestId, status: 'failed', error: { code, message } });
    if (Date.parse(frame.deadline) <= Date.now()) return fail('DEADLINE_PASSED', 'Deadline passed; not executed');
    this.inflight.add(requestId);
    try {
      await this.#putReceipt({ requestId, status: 'accepted', operation: frame.operation });  // persisted before anything executes
      this.#send(ws, { type: 'accepted', requestId });
      let outcome;
      try { outcome = { status: 'completed', result: await this.#execute(frame) }; }
      catch (error) { outcome = { status: 'failed', error: { code: String(error?.code ?? 'ERROR'), message: String(error?.message ?? error).slice(0, 300) } }; }
      await this.#putReceipt({ requestId, operation: frame.operation, ...outcome });
      this.#send(ws, { type: 'result', requestId, ...outcome });
    } finally { this.inflight.delete(requestId); }
  }

  async #tab(frame) {
    const tabs = (await this.storage.get('tabs')) ?? {};
    const tab = tabs[frame.tabHandle];
    // Only tabs this extension opened for exactly this browser session are controllable.
    if (!tab || tab.browserSessionId !== frame.browserSessionId) throw new AgentError('UNKNOWN_TAB', 'Tab is not a task tab of this session');
    if (!await this.platform.tabExists(tab.tabId)) throw new AgentError('TAB_GONE', 'Tab no longer exists');
    return tab;
  }

  /** @param {{ operation: string, args?: any, tabHandle?: string, browserSessionId?: string }} frame */
  async #execute({ operation, args = {}, tabHandle, browserSessionId }) {
    const p = this.platform;
    if (operation === 'open') {
      if (!tabHandle) throw new AgentError('INVALID', 'open needs a tabHandle');
      const url = new URL(args.url); if (!['http:', 'https:'].includes(url.protocol)) throw new AgentError('INVALID', 'Only http(s) URLs');
      const tabId = await p.openTab(url.href);                  // background tab, no focus steal
      const tabs = (await this.storage.get('tabs')) ?? {}; tabs[tabHandle] = { tabId, browserSessionId };
      await this.storage.set('tabs', tabs);
      return p.dom(tabId, 'snapshot', {});
    }
    if (operation === 'stop') {
      const tabs = (await this.storage.get('tabs')) ?? {};
      for (const [handle, tab] of Object.entries(tabs)) if (tab.browserSessionId === browserSessionId) { await p.closeTab(tab.tabId).catch(() => {}); delete tabs[handle]; }
      await this.storage.set('tabs', tabs);
      return { stopped: true };
    }
    const tab = await this.#tab({ tabHandle, browserSessionId });
    if (DOM_OPS.has(operation)) return p.dom(tab.tabId, operation, args);
    if (operation === 'navigate') {
      const url = new URL(args.url); if (!['http:', 'https:'].includes(url.protocol)) throw new AgentError('INVALID', 'Only http(s) URLs');
      return p.navigate(tab.tabId, url.href);
    }
    if (operation === 'back' || operation === 'forward') return p.history(tab.tabId, operation);
    if (operation === 'screenshot') return p.screenshot(tab.tabId);
    if (operation === 'close') {
      await p.closeTab(tab.tabId);
      const tabs = (await this.storage.get('tabs')) ?? {}; delete tabs[tabHandle]; await this.storage.set('tabs', tabs);
      return { closed: true };
    }
    throw new AgentError('UNSUPPORTED', 'Unsupported operation: ' + operation);
  }
}
