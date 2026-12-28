import test from 'node:test';
import assert from 'node:assert/strict';
import { makePlatform, wireBackground } from '../src/platform/common.js';

test('new controlled tabs are visible and their window is focused', async () => {
  const calls = [];
  const api = {
    tabs: {
      create: async args => { calls.push(['create', args]); return { id: 7, windowId: 3 }; },
      get: async () => ({ status: 'complete', windowId: 3 }),
      onUpdated: { addListener() {}, removeListener() {} },
    },
    windows: { update: async (...args) => { calls.push(['focus', ...args]); } },
  };
  const platform = makePlatform(api);
  const id = await platform.openTab('https://example.org', async tabId => { calls.push(['owned', tabId]); });
  assert.equal(id, 7);
  await platform.prepareTab(id);
  assert.deepEqual(calls, [
    ['create', { url: 'https://example.org', active: true }],
    ['owned', 7],
    ['focus', 3, { focused: true }],
  ]);
});

test('trusted activity from an embedded frame keeps its tab alive; other senders do not', async () => {
  const touched = []; let receive;
  const api = { runtime: { id: 'self', getURL: p => 'chrome-extension://self' + p, onMessage: { addListener: fn => { receive = fn; } } } };
  wireBackground(api, { start: async () => {}, touchTab: async id => { touched.push(id); } });
  const activity = { hayate: 'tab-activity' };
  receive(activity, { id: 'self', frameId: 0, tab: { id: 7 } });
  receive(activity, { id: 'self', frameId: 12, tab: { id: 8 } });
  receive(activity, { id: 'other', frameId: 0, tab: { id: 9 } });
  receive(activity, { id: 'self' });
  assert.deepEqual(touched, [7, 8]);
});
