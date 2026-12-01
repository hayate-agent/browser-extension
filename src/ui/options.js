const api = globalThis.browser ?? globalThis.chrome;
const $ = id => document.getElementById(id);
const call = message => api.runtime.sendMessage({ hayate: 'ui', ...message });

async function refresh() {
  const s = await call({ op: 'status' });
  $('status').textContent = s?.status ?? 'unknown';
  $('origin').textContent = s?.device?.origin ?? '';
}
$('pair').addEventListener('submit', async event => {
  event.preventDefault();
  const r = await call({ op: 'pair', origin: $('agent').value.trim(), code: $('code').value.trim(), name: $('name').value.trim() });
  $('msg').textContent = r?.error ? `Failed: ${r.error.message}` : 'Pairing requested. Approve it in Hayate: /browser approve <id>.';
  $('code').value = '';
  await refresh();
});
$('unpair').addEventListener('click', async () => { await call({ op: 'unpair' }); await refresh(); });
void refresh(); setInterval(refresh, 3000);
