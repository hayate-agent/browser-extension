import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';

async function run(reply) {
  const html = await readFile(new URL('../src/ui/options.html', import.meta.url), 'utf8');
  const script = await readFile(new URL('../src/ui/options.js', import.meta.url), 'utf8');
  const dom = new JSDOM(html.replace(/<script[^>]*><\/script>/, ''), { runScripts: 'outside-only' });
  const { window } = dom;
  const sent = [];
  window.chrome = { runtime: { sendMessage: async m => { sent.push(m); return m.op === 'status' ? { status: 'pending' } : reply; } } };
  window.eval(script);
  window.document.getElementById('agent').value = 'https://agent.example';
  window.document.getElementById('code').value = 'ABCDE-12345';
  window.document.getElementById('pair').dispatchEvent(new window.Event('submit', { cancelable: true }));
  for (let i = 0; i < 20; i++) await new Promise(r => setTimeout(r, 5));
  const msg = window.document.getElementById('msg').textContent;
  const code = window.document.getElementById('code').value;
  window.close();
  return { msg, code, sent };
}

test('after claim the options page shows the full approve command with the returned pairingId', async () => {
  const { msg, code } = await run({ pairingId: 'p_abc123', status: 'pending-approval', credential: 'SECRET-CRED' });
  assert.match(msg, /\/browser approve p_abc123$/);
  assert.doesNotMatch(msg, /<id>|SECRET-CRED|ABCDE-12345/);
  assert.equal(code, '');
});

test('failed claim or missing pairingId never shows an approve command', async () => {
  assert.doesNotMatch((await run({ error: { message: 'Pairing refused' } })).msg, /approve/);
  assert.doesNotMatch((await run({ status: 'pending-approval' })).msg, /\/browser approve/);
});
