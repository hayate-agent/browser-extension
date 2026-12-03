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
  $('msg').textContent = r?.error ? `Failed: ${r.error.message}`
    : r?.pairingId ? `Pairing requested. Run this in Hayate to approve it: /browser approve ${r.pairingId}`
    : 'Pairing requested, but the agent returned no pairing ID.';
  $('code').value = '';
  await refresh();
});
$('unpair').addEventListener('click', async () => { await call({ op: 'unpair' }); await refresh(); });
// Chromium requires debugger permission at installation, not at runtime.
const debuggerPermission = { permissions: ['debugger'] };
if (api.runtime.getManifest?.().permissions?.includes('debugger')) {
  $('screenshots').hidden = false;
  const permissionStatus = $('screenshot-status');
  const showPermission = granted => {
    permissionStatus.textContent = granted ? 'Screenshots allowed.' : 'Debugger permission is missing. Approve the extension update in your browser to enable screenshots. Normal page interaction remains available.';
  };
  api.permissions.contains(debuggerPermission).then(showPermission).catch(() => showPermission(false));
  api.permissions.onAdded?.addListener(() => { void api.permissions.contains(debuggerPermission).then(showPermission); });
  api.permissions.onRemoved?.addListener(() => { void api.permissions.contains(debuggerPermission).then(showPermission); });
}
void refresh(); setInterval(refresh, 3000);
