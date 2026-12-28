import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, access } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
execFileSync('node', ['scripts/build.mjs'], { cwd: root, stdio: 'pipe' });
const manifest = async t => JSON.parse(await readFile(path.join(root, 'dist', t, 'manifest.json'), 'utf8'));

test('chromium build: MV3 service worker, required debugger (CDP), all referenced files exist', async () => {
  const m = await manifest('chromium');
  assert.equal(m.manifest_version, 3);
  assert.equal(m.background.service_worker, 'background.js');
  assert.ok(!m.optional_permissions, 'Chromium does not allow optional debugger permission');
  assert.ok(m.permissions.includes('debugger'), 'Screenshot support requires installation-time debugger permission');
  assert.ok(!m.browser_specific_settings);
  for (const f of ['background.js', 'content.js', 'activity.js', 'options.html', 'options.js']) await access(path.join(root, 'dist/chromium', f));
});

test('firefox build: MV3 event page, gecko id, no CDP, all referenced files exist', async () => {
  const m = await manifest('firefox');
  assert.equal(m.manifest_version, 3);
  assert.deepEqual(m.background.scripts, ['background.js']);
  assert.ok(!m.background.service_worker);
  assert.ok(m.browser_specific_settings.gecko.id);
  assert.ok(!m.optional_permissions && !m.permissions.includes('debugger'));
  for (const f of ['background.js', 'content.js', 'activity.js', 'options.html', 'options.js']) await access(path.join(root, 'dist/firefox', f));
});

test('Apache-2.0 metadata and full license are included in both distributed archives', async () => {
  const license = await readFile(path.join(root, 'LICENSE'), 'utf8');
  assert.match(license, /Apache License/);
  assert.match(license, /Version 2\.0, January 2004/);
  assert.match(license, /END OF TERMS AND CONDITIONS/);
  const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
  const lock = JSON.parse(await readFile(path.join(root, 'package-lock.json'), 'utf8'));
  assert.equal(pkg.license, 'Apache-2.0');
  assert.equal(lock.packages[''].license, pkg.license);
  for (const target of ['chromium', 'firefox']) {
    assert.equal(await readFile(path.join(root, 'dist', target, 'LICENSE'), 'utf8'), license);
    const zip = path.join(root, 'dist', `hayate-browser-${target}-${pkg.version}.zip`);
    assert.equal(execFileSync('unzip', ['-p', zip, 'LICENSE'], { encoding: 'utf8' }), license);
  }
});

test('platform separation: the other browser\'s entry is not bundled; credential code is not in the content script', async () => {
  const read = (t, f) => readFile(path.join(root, 'dist', t, f), 'utf8');
  assert.ok(!(await read('firefox', 'background.js')).includes('debugger'));
  assert.ok((await read('chromium', 'background.js')).includes('Page.captureScreenshot'));
  const content = await read('chromium', 'content.js');
  assert.ok(!content.includes('credential') && !content.includes('WebSocket'));
});
