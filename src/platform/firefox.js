// Firefox-only: MV3 event page (background.scripts). DOM only; no CDP in Firefox.
import { BridgeAgent } from '../core/agent.js';
import { makePlatform, wireBackground, storageOf } from './common.js';

const api = globalThis.browser;
const platform = makePlatform(api);
const agent = new BridgeAgent({ platform, storage: storageOf(api), fetch: globalThis.fetch.bind(globalThis), WebSocket: globalThis.WebSocket, browser: 'firefox', version: navigator.userAgent.match(/Firefox\/([\d.]+)/)?.[1] ?? '' });
wireBackground(api, agent, { keepAlive: true });
