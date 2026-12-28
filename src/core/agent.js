// Connection protocol client (hayate.browser.v1). Background-only: it holds the device credential.
// All browser specifics come in through `platform`, `storage`, `fetch` and `WebSocket`.

export const PROTOCOL_VERSION = 1;
export const SUBPROTOCOL = 'hayate.browser.v1';
const TERMINAL = new Set(['completed', 'failed']);
const DOM_OPS = new Set(['snapshot', 'click', 'fill', 'select', 'press', 'scroll', 'wait']);
const MAX_RECEIPTS = 200;
const TAB_IDLE_MS = 15 * 60_000;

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
    this.tabQueue = Promise.resolve();
    this.receiptQueue = Promise.resolve();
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

  async unpair() {
    this.stop();
    await this.#withTabs(async () => {
      await this.storage.set('device', undefined);
      await this.storage.set('receipts', []);
      const tabs = await this.#tabs();
      for (const handle of Object.keys(tabs)) await this.#closeTab(tabs, handle).catch(() => {});
    });
    this.#set('unpaired');
  }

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
  #putReceipt(receipt) {
    const write = this.receiptQueue.then(async () => {
      const list = (await this.#receipts()).filter(r => r.requestId !== receipt.requestId);
      list.push(receipt);
      await this.storage.set('receipts', list.slice(-MAX_RECEIPTS));
    });
    this.receiptQueue = write.catch(() => {});
    return write;
  }

  #send(ws, frame) { if (ws.readyState === 1) ws.send(JSON.stringify(frame)); }

  async #command(ws, frame) {
    // Authority comes from the agent's envelope on this socket/epoch, never from page content.
    if (frame.v !== PROTOCOL_VERSION || frame.connectionEpoch !== this.epoch || typeof frame.requestId !== 'string') return;
    const { requestId } = frame;
    if (this.inflight.has(requestId)) return;                  // already running: do not start a second time
    this.inflight.add(requestId);
    try {
      const known = (await this.#receipts()).find(r => r.requestId === requestId);
      if (known) { // Never execute a replay of a known command.
        if (TERMINAL.has(known.status)) this.#send(ws, { type: 'result', requestId, status: known.status, result: known.result, error: known.error });
        else this.#send(ws, { type: 'result', requestId, status: 'failed', error: { code: 'OUTCOME_UNKNOWN', message: 'Command was accepted before a restart; outcome unknown. Take a fresh snapshot' } });
        return;
      }
      if (Date.parse(frame.deadline) <= Date.now()) return this.#send(ws, { type: 'result', requestId, status: 'failed', error: { code: 'DEADLINE_PASSED', message: 'Deadline passed; not executed' } });
      await this.#putReceipt({ requestId, status: 'accepted', operation: frame.operation });  // persisted before anything executes
      this.#send(ws, { type: 'accepted', requestId });
      let outcome;
      try {
        const result = await this.#withTabs(() => {
          if (ws !== this.socket || frame.connectionEpoch !== this.epoch || Date.parse(frame.deadline) <= Date.now()) {
            throw new AgentError('NO_LONGER_CURRENT', 'Connection or deadline changed before execution');
          }
          return this.#execute(frame);
        });
        outcome = { status: 'completed', result };
      }
      catch (error) { outcome = { status: 'failed', error: { code: String(error?.code ?? 'ERROR'), message: String(error?.message ?? error).slice(0, 300) } }; }
      await this.#putReceipt({ requestId, operation: frame.operation, ...outcome });
      this.#send(ws, { type: 'result', requestId, ...outcome });
    } finally { this.inflight.delete(requestId); }
  }

  #withTabs(work) {
    const result = this.tabQueue.then(work);
    this.tabQueue = result.catch(() => {});
    return result;
  }

  async #tabs() { return Object.assign(Object.create(null), await this.storage.get('tabs')); }

  async #closeTab(tabs, handle) {
    const { tabId } = tabs[handle];
    try { await this.platform.closeTab(tabId); }
    catch (error) { if (await this.platform.tabExists(tabId)) throw error; }
    delete tabs[handle];
    await this.storage.set('tabs', tabs);
  }

  sweepTabs(now = Date.now()) {
    return this.#withTabs(async () => {
      const tabs = await this.#tabs();
      for (const [handle, tab] of Object.entries(tabs)) {
        if (now - tab.lastActivity >= TAB_IDLE_MS) await this.#closeTab(tabs, handle).catch(() => {});
      }
    });
  }

  forgetTab(tabId) {
    return this.#withTabs(async () => {
      const tabs = await this.#tabs();
      const handle = Object.keys(tabs).find(key => tabs[key].tabId === tabId);
      if (handle === undefined) return;
      delete tabs[handle];
      await this.storage.set('tabs', tabs);
    });
  }

  touchTab(tabId) {
    return this.#withTabs(async () => {
      const tabs = await this.#tabs();
      const tab = Object.values(tabs).find(tab => tab.tabId === tabId);
      if (!tab) return;
      tab.lastActivity = Date.now();
      await this.storage.set('tabs', tabs);
    });
  }

  /** @param {{ operation: string, args?: any, tabHandle?: string, browserSessionId?: string }} frame */
  async #execute({ operation, args = {}, tabHandle, browserSessionId }) {
    const p = this.platform;
    const tabs = await this.#tabs();
    if (operation === 'open') {
      if (!tabHandle || !browserSessionId) throw new AgentError('INVALID', 'open needs a tabHandle and session');
      if (tabs[tabHandle]) throw new AgentError('TAB_EXISTS', 'Tab handle is already in use');
      const url = new URL(args.url); if (!['http:', 'https:'].includes(url.protocol)) throw new AgentError('INVALID', 'Only http(s) URLs');
      const own = async tabId => {
        tabs[tabHandle] = { tabId, browserSessionId, lastActivity: Date.now() };
        await this.storage.set('tabs', tabs);
      };
      try {
        const tabId = await p.openTab(url.href, own);
        await p.prepareTab?.(tabId);
        return await this.#opened(tabId);
      } catch (error) {
        if (tabs[tabHandle]) await this.#closeTab(tabs, tabHandle).catch(() => {});
        throw error;
      }
    }
    if (operation === 'stop') {
      let failure;
      for (const [handle, tab] of Object.entries(tabs)) {
        if (tab.browserSessionId === browserSessionId) await this.#closeTab(tabs, handle).catch(error => { failure = error; });
      }
      if (failure) throw failure;
      return { stopped: true };
    }
    const tab = tabs[tabHandle];
    // Only tabs this extension opened for exactly this browser session are controllable.
    if (!tab || tab.browserSessionId !== browserSessionId) throw new AgentError('UNKNOWN_TAB', 'Tab is not a task tab of this session');
    if (operation === 'close') {
      await this.#closeTab(tabs, tabHandle);
      return { closed: true };
    }
    if (!await p.tabExists(tab.tabId)) {
      delete tabs[tabHandle];
      await this.storage.set('tabs', tabs);
      throw new AgentError('TAB_GONE', 'Tab no longer exists');
    }
    let work;
    if (DOM_OPS.has(operation)) work = () => p.dom(tab.tabId, operation, args);
    else if (operation === 'navigate') {
      const url = new URL(args.url); if (!['http:', 'https:'].includes(url.protocol)) throw new AgentError('INVALID', 'Only http(s) URLs');
      work = () => p.navigate(tab.tabId, url.href);
    } else if (operation === 'back' || operation === 'forward') work = () => p.history(tab.tabId, operation);
    else if (operation === 'screenshot') work = () => p.screenshot(tab.tabId);
    else throw new AgentError('UNSUPPORTED', 'Unsupported operation: ' + operation);
    const result = await work();
    // Failed polls must not keep an unusable tab alive forever.
    tab.lastActivity = Date.now();
    await this.storage.set('tabs', tabs);
    return result;
  }

  async #opened(tabId) {
    const p = this.platform;
    return p.dom(tabId, 'snapshot', {});
  }
}
