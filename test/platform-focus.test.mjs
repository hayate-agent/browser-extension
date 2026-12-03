import test from 'node:test';
import assert from 'node:assert/strict';
import { makePlatform } from '../src/platform/common.js';

test('new controlled tabs are visible and their window is focused', async () => {
  const calls = [];
  const api = {
    tabs: {
      create: async args => { calls.push(['create', args]); return { id: 7, windowId: 3 }; },
      get: async () => ({ status: 'complete' }),
      onUpdated: { addListener() {}, removeListener() {} },
    },
    windows: { update: async (...args) => { calls.push(['focus', ...args]); } },
  };
  assert.equal(await makePlatform(api).openTab('https://example.org'), 7);
  assert.deepEqual(calls, [
    ['create', { url: 'https://example.org', active: true }],
    ['focus', 3, { focused: true }],
  ]);
});
