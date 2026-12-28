// WebExtension glue shared by Chromium and Firefox. `api` is `chrome` or `browser` (promise based, MV3).

const LOAD_TIMEOUT_MS = 30000;

export function makePlatform(api, extra = {}) {
  const loaded = (tabId) => new Promise((resolve, reject) => {
    const done = (fn, v) => { api.tabs.onUpdated.removeListener(listener); clearTimeout(timer); fn(v); };
    const listener = (id, info) => { if (id === tabId && info.status === 'complete') done(resolve); };
    const timer = setTimeout(() => done(reject, Object.assign(Error('Page load timeout'), { code: 'LOAD_TIMEOUT' })), LOAD_TIMEOUT_MS);
    api.tabs.onUpdated.addListener(listener);
    api.tabs.get(tabId).then(tab => { if (tab.status === 'complete') done(resolve); }, error => done(reject, error));
  });

  const platform = {
    async capabilities() { return ['dom', ...(await (extra.capabilities?.() ?? []))]; },
    async tabExists(tabId) { try { await api.tabs.get(tabId); return true; } catch { return false; } },
    async openTab(url, own = async id => {}) {
      const tab = await api.tabs.create({ url, active: true });
      // Record ownership before focus/readiness can fail or suspend the worker.
      try { await own(tab.id); }
      catch (error) { await api.tabs.remove(tab.id).catch(() => {}); throw error; }
      return tab.id;
    },
    async prepareTab(tabId) {
      const tab = await api.tabs.get(tabId);
      if (tab.windowId !== undefined && api.windows?.update) await api.windows.update(tab.windowId, { focused: true });
      await loaded(tabId);
    },
    async closeTab(tabId) { await api.tabs.remove(tabId); },
    async navigate(tabId, url) { await api.tabs.update(tabId, { url }); await loaded(tabId); return platform.dom(tabId, 'snapshot', {}); },
    async history(tabId, direction) {
      await (direction === 'back' ? api.tabs.goBack(tabId) : api.tabs.goForward(tabId));
      await loaded(tabId);
      return platform.dom(tabId, 'snapshot', {});
    },
    /** Structured message to the content script; the page never sees extension credentials. */
    async dom(tabId, op, args) {
      let reply;
      try { reply = await api.tabs.sendMessage(tabId, { hayate: 'dom', op, args }); }
      catch { throw Object.assign(Error('No content script in this tab (page not scriptable or still loading)'), { code: 'NO_CONTENT_SCRIPT' }); }
      if (!reply) throw Object.assign(Error('Empty content script reply'), { code: 'NO_CONTENT_SCRIPT' });
      if (reply.error) throw Object.assign(Error(reply.error.message), { code: reply.error.code });
      return reply.result;
    },
  };
  if (extra.screenshot) platform.screenshot = extra.screenshot;
  return platform;
}

/** Wires a BridgeAgent into the background context: lifecycle plus the options page API. */
export function wireBackground(api, agent, { keepAlive = false, capabilityPermission = '' } = {}) {
  const run = () => agent.start().catch(() => {});
  // Refresh hello capabilities, without reviving stopped/revoked connections.
  const permissionsChanged = change => {
    if (!capabilityPermission || !change.permissions?.includes(capabilityPermission) || !agent.running) return;
    agent.stop();
    void run();
  };
  api.permissions?.onAdded?.addListener(permissionsChanged);
  api.permissions?.onRemoved?.addListener(permissionsChanged);
  api.runtime.onStartup?.addListener(run);
  api.runtime.onInstalled?.addListener(run);
  if (api.alarms) {
    const idleAlarm = 'hayate-task-tab-cleanup';
    api.alarms.onAlarm.addListener(alarm => {
      if (alarm.name === idleAlarm) void agent.sweepTabs().catch(() => {});
      if (alarm.name === 'hayate-keepalive' && agent.running && !agent.socket) run();
    });
    const ensureAlarm = async () => {
      if (!await api.alarms.get(idleAlarm)) await api.alarms.create(idleAlarm, { periodInMinutes: 1 });
    };
    void ensureAlarm().catch(() => {});
    if (keepAlive) api.alarms.create('hayate-keepalive', { periodInMinutes: 0.5 });
  }
  api.tabs?.onRemoved?.addListener(id => { void agent.forgetTab(id).catch(() => {}); });
  api.tabs?.onActivated?.addListener(({ tabId }) => { void agent.touchTab(tabId).catch(() => {}); });
  api.runtime.onMessage.addListener((message, sender) => {
    if (sender.id === api.runtime.id && message?.hayate === 'tab-activity' && Number.isInteger(sender.tab?.id)) {
      void agent.touchTab(sender.tab.id).catch(() => {});
      return undefined;
    }
    // Only extension pages (options/popup, possibly opened in a tab) may talk to the agent: content scripts report the web page URL as sender.url, so the extension origin check excludes them.
    if (sender.id !== api.runtime.id || message?.hayate !== 'ui' || !String(sender.url ?? '').startsWith(api.runtime.getURL('/'))) return undefined;
    const answer = (async () => {
      if (message.op === 'status') return { status: agent.status, device: await agent.storage.get('device').then(d => d && { origin: d.origin }) };
      if (message.op === 'pair') { const r = await agent.pair(message.origin, message.code, message.name); void run(); return r; }
      if (message.op === 'unpair') { await agent.unpair(); return { status: agent.status }; }
      if (message.op === 'connect') { await run(); return { status: agent.status }; }
      return { error: { code: 'UNSUPPORTED', message: 'Unknown UI op' } };
    })().catch(error => ({ error: { code: error.code ?? 'ERROR', message: String(error.message) } }));
    return answer;
  });
  run();
}

export const storageOf = api => ({
  // Tab IDs are only authoritative in the current browser session. Never use
  // the old disk-backed IDs to close a tab after a browser restart.
  get: async key => (await (key === 'tabs' ? api.storage.session : api.storage.local).get(key))[key],
  set: async (key, value) => {
    const storage = key === 'tabs' ? api.storage.session : api.storage.local;
    if (value === undefined) await storage.remove(key); else await storage.set({ [key]: value });
  },
});
