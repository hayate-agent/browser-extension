import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { DomCore } from '../src/core/dom.js';

const page = (html, url = 'https://shop.example/start') => {
  const dom = new JSDOM(html, { url, pretendToBeVisual: true });
  return { dom, core: new DomCore(dom.window), doc: dom.window.document };
};
const FORM = `<title>Shop</title><body><h1>Login</h1>
<form id=f><label for=u>User</label><input id=u name=u>
<input id=p type=password value=secret>
<select id=s><option value=a>Alpha</option><option value=b>Beta</option></select>
<input id=c type=checkbox>
<button id=go type=submit>Sign in</button><button id=off disabled>Off</button></form>
<a id=l href="/next">Next</a><div style="display:none"><button id=hid>hidden</button></div>
<table><tr><th>Item</th><th>Price</th></tr><tr><td>Tea</td><td>3</td></tr></table></body>`;

test('snapshot: text, visible elements with refs, links, tables; password value never exposed', () => {
  const { core } = page(FORM);
  const s = core.snapshot();
  assert.match(s.snapshotId, /^s_/); assert.match(s.documentId, /^d_/);
  assert.equal(s.url, 'https://shop.example/start'); assert.equal(s.title, 'Shop');
  assert.match(s.text, /Login/);
  const byName = n => s.elements.find(e => e.name === n);
  assert.equal(byName('User').tag, 'input');
  assert.equal(byName('Sign in').tag, 'button');
  assert.ok(!s.elements.some(e => e.name === 'hidden'), 'hidden elements are excluded');
  const pw = s.elements.find(e => e.type === 'password');
  assert.equal(pw.masked, true); assert.equal(pw.value, undefined);
  assert.equal(s.links[0].href, 'https://shop.example/next');
  assert.deepEqual(s.tables[0].rows, [['Item', 'Price'], ['Tea', '3']]);
  assert.equal(core.snapshot().elements.find(e => e.name === 'User').ref, byName('User').ref, 'refs are stable across snapshots');
  assert.notEqual(core.snapshot().snapshotId, s.snapshotId);
});

test('fill: sets value, fires input/change, rejects stale snapshot and disabled/unknown elements', () => {
  const { core, doc } = page(FORM);
  const s = core.snapshot();
  const ref = n => s.elements.find(e => e.name === n).ref;
  const events = []; const u = doc.getElementById('u');
  for (const t of ['input', 'change']) u.addEventListener(t, () => events.push(t));
  core.fill({ elementRef: ref('User'), snapshotId: s.snapshotId, value: 'karsten' });
  assert.equal(u.value, 'karsten'); assert.deepEqual(events, ['input', 'change']);
  core.fill({ elementRef: s.elements.find(e => e.type === 'checkbox').ref, value: 'true' });
  assert.equal(doc.getElementById('c').checked, true);
  core.fill({ elementRef: s.elements.find(e => e.tag === 'select').ref, value: 'Beta' });
  assert.equal(doc.getElementById('s').value, 'b');
  assert.throws(() => core.fill({ elementRef: ref('Off'), value: 'x' }), { code: 'NOT_ACTIONABLE' });
  assert.throws(() => core.fill({ elementRef: 'e999', value: 'x' }), { code: 'UNKNOWN_ELEMENT' });
  core.snapshot();
  assert.throws(() => core.fill({ elementRef: ref('User'), snapshotId: s.snapshotId, value: 'y' }), { code: 'STALE_SNAPSHOT' });
  doc.getElementById('u').remove();
  assert.throws(() => core.fill({ elementRef: ref('User'), value: 'y' }), { code: 'STALE_ELEMENT' });
});

test('click: triggers the element, refuses disabled', () => {
  const { core, doc } = page(FORM);
  const s = core.snapshot(); let clicks = 0;
  doc.getElementById('l').addEventListener('click', e => { clicks++; e.preventDefault(); });
  core.click({ elementRef: s.elements.find(e => e.name === 'Next').ref, snapshotId: s.snapshotId });
  assert.equal(clicks, 1);
  assert.throws(() => core.click({ elementRef: s.elements.find(e => e.name === 'Off').ref }), { code: 'NOT_ACTIONABLE' });
});

test('wait: resolves when text appears, selector gone, rejects on timeout', async () => {
  const { core, doc, dom } = page('<body><div id=spin><button>busy</button></div><p id=out></p></body>');
  const s = core.snapshot(); const spin = s.elements[0].ref;
  dom.window.setTimeout(() => { doc.getElementById('out').textContent = 'Done!'; doc.getElementById('spin').remove(); }, 150);
  assert.equal((await core.wait({ condition: { text: 'Done!' }, timeoutMs: 3000 })).matched, true);
  assert.equal((await core.wait({ condition: { elementRef: spin, state: 'gone' }, timeoutMs: 1000 })).matched, true);
  assert.equal((await core.wait({ condition: { urlIncludes: 'shop.example' }, timeoutMs: 500 })).matched, true);
  await assert.rejects(core.wait({ condition: { text: 'never' }, timeoutMs: 300 }), { code: 'WAIT_TIMEOUT' });
  await assert.rejects(core.wait({ condition: {} }), { code: 'INVALID' });
});

test('handle(): dispatch by operation, unsupported ops rejected (no arbitrary script)', async () => {
  const { core } = page(FORM);
  assert.ok((await core.handle('snapshot', {})).elements.length);
  await assert.rejects(core.handle('eval', { code: '1' }), { code: 'UNSUPPORTED' });
});
