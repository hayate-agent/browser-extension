// Chromium-only: MV3 service worker. CDP (chrome.debugger) is optional and only used after the user grants it.
import { BridgeAgent } from '../core/agent.js';
import { makePlatform, wireBackground, storageOf } from './common.js';

const api = globalThis.chrome;
const hasDebugger = () => api.permissions.contains({ permissions: ['debugger'] }).catch(() => false);

const platform = makePlatform(api, {
  capabilities: async () => ((await hasDebugger()) ? ['cdp', 'screenshot'] : []),
  screenshot: async tabId => {
    if (!await hasDebugger()) throw Object.assign(Error('CDP permission not granted'), { code: 'CDP_NOT_GRANTED' });
    const target = { tabId };
    await api.debugger.attach(target, '1.3');
    try {
      const { data } = await api.debugger.sendCommand(target, 'Page.captureScreenshot', { format: 'png' });
      return { mime: 'image/png', base64: data };
    } finally { await api.debugger.detach(target).catch(() => {}); }
  },
});

const agent = new BridgeAgent({ platform, storage: storageOf(api), fetch: globalThis.fetch.bind(globalThis), WebSocket: globalThis.WebSocket, browser: 'chromium', version: navigator.userAgent.match(/Chrome\/([\d.]+)/)?.[1] ?? '' });
wireBackground(api, agent, { keepAlive: true });
