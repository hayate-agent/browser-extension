/// <reference path="./build-globals.d.ts" />
// Chromium-only: MV3 service worker. CDP requires installation-time debugger permission; attachment is limited to capture.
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
      // Leave room for receipt metadata below the bridge's 4 MiB frame limit.
      if (typeof data !== 'string' || !data.length) throw Object.assign(Error('Empty screenshot data'), { code: 'INVALID_SCREENSHOT' });
      if (data.length > 3 * 1024 * 1024) throw Object.assign(Error('Screenshot exceeds 3 MiB base64 limit'), { code: 'SCREENSHOT_TOO_LARGE' });
      return { mime: 'image/png', base64: data };
    } finally { await api.debugger.detach(target).catch(() => {}); }
  },
});

// Native text entry: the content script focuses and selects the rich-text editor, then the browser inserts the text
// through Input.* over the same installation-time debugger permission. Attach is always paired with detach.
async function insertNative(tabId, text) {
  const target = { tabId };
  await api.debugger.attach(target, '1.3');
  try {
    if (text === '') {
      // Selection already covers the editor contents: Backspace clears them like a user would.
      for (const type of ['keyDown', 'keyUp']) await api.debugger.sendCommand(target, 'Input.dispatchKeyEvent', { type, key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
    } else await api.debugger.sendCommand(target, 'Input.insertText', { text });
  } finally { await api.debugger.detach(target).catch(() => {}); }
}

// Native key press: "Enter", "Tab", "a", "Control+a", "Shift+Enter" etc. Modifiers map to CDP bit flags.
const MODIFIER_BITS = { Alt: 1, Control: 2, Ctrl: 2, Meta: 4, Shift: 8 };
const NAMED_KEYS = {
  Enter: { code: 'Enter', vk: 13, text: '\r' }, Tab: { code: 'Tab', vk: 9 }, Escape: { code: 'Escape', vk: 27 },
  Backspace: { code: 'Backspace', vk: 8 }, Delete: { code: 'Delete', vk: 46 }, Space: { code: 'Space', vk: 32, text: ' ' },
  ArrowLeft: { code: 'ArrowLeft', vk: 37 }, ArrowUp: { code: 'ArrowUp', vk: 38 }, ArrowRight: { code: 'ArrowRight', vk: 39 }, ArrowDown: { code: 'ArrowDown', vk: 40 },
  Home: { code: 'Home', vk: 36 }, End: { code: 'End', vk: 35 }, PageUp: { code: 'PageUp', vk: 33 }, PageDown: { code: 'PageDown', vk: 34 },
};
function keyEvent(spec) {
  const cut = spec.lastIndexOf('+');
  const mods = cut > 0 ? spec.slice(0, cut).split('+') : [];
  const key = cut > 0 ? spec.slice(cut + 1) : spec;
  let modifiers = 0;
  for (const m of mods) {
    if (!MODIFIER_BITS[m]) throw Object.assign(Error(`Unknown modifier: ${m}`), { code: 'INVALID' });
    modifiers |= MODIFIER_BITS[m];
  }
  if (!key) throw Object.assign(Error('press needs a key'), { code: 'INVALID' });
  const named = NAMED_KEYS[key];
  const isChar = [...key].length === 1;
  const vk = named?.vk ?? (isChar ? key.toUpperCase().charCodeAt(0) : 0);
  const code = named?.code ?? (/^[a-z]$/i.test(key) ? 'Key' + key.toUpperCase() : /^[0-9]$/.test(key) ? 'Digit' + key : key);
  // Ctrl/Alt/Meta combinations do not produce text in a browser; plain keys, Shift and Enter do.
  const producesText = !(modifiers & (2 | 1 | 4));
  const base = named ? named.text : (isChar ? (modifiers & 8 ? key.toUpperCase() : key) : undefined);
  const text = producesText ? base : undefined;
  return { key, code, windowsVirtualKeyCode: vk, modifiers, ...(text === undefined ? {} : { text }) };
}
async function pressNative(tabId, spec) {
  const target = { tabId };
  const params = keyEvent(spec);
  await api.debugger.attach(target, '1.3');
  try {
    await api.debugger.sendCommand(target, 'Input.dispatchKeyEvent', { type: 'keyDown', ...params });
    const { text, ...up } = params;
    await api.debugger.sendCommand(target, 'Input.dispatchKeyEvent', { type: 'keyUp', ...up });
  } finally { await api.debugger.detach(target).catch(() => {}); }
}

// Native click: the content script has already scrolled the target into view and hit-tested it; x/y are current
// viewport coordinates of the visible, unobstructed target.
async function clickNative(tabId, x, y) {
  const target = { tabId };
  await api.debugger.attach(target, '1.3');
  try {
    await api.debugger.sendCommand(target, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await api.debugger.sendCommand(target, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
    await api.debugger.sendCommand(target, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
  } finally { await api.debugger.detach(target).catch(() => {}); }
}

const scriptedDom = platform.dom;
platform.dom = async (tabId, op, args) => {
  if ((op !== 'fill' && op !== 'press' && op !== 'click') || !await hasDebugger()) return scriptedDom(tabId, op, args);
  const prepared = await scriptedDom(tabId, op, { ...args, nativeInput: true });
  if (!prepared?.native) return prepared;
  const { native, x, y, ...rest } = prepared;
  if (op === 'click') {
    await clickNative(tabId, x, y);
    return { ...rest, clicked: 'native' };
  }
  if (op === 'press') {
    await pressNative(tabId, String(args.value ?? ''));
    return { ...rest, pressed: 'native' };
  }
  await insertNative(tabId, String(args.value ?? ''));
  return { ...rest, inserted: 'native' };
};

const agent = new BridgeAgent({ platform, storage: storageOf(api), fetch: globalThis.fetch.bind(globalThis), WebSocket: globalThis.WebSocket, browser: 'chromium', version: navigator.userAgent.match(/Chrome\/([\d.]+)/)?.[1] ?? '' });
if (typeof __HAYATE_BROWSER_BUILD_ID__ !== 'undefined') agent.buildId = __HAYATE_BROWSER_BUILD_ID__;
wireBackground(api, agent, { keepAlive: true, capabilityPermission: 'debugger' });
