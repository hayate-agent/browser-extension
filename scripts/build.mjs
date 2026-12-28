// Builds dist/chromium and dist/firefox (+ zips). Same DOM core and protocol client, separate manifests and platform entries.
import { build } from 'esbuild';
import { cp, mkdir, rm, writeFile, readFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
// An optional release identity supplied by the packaging build, not a browser version.
const buildId = process.env.HAYATE_BROWSER_BUILD_ID ?? '';
if (buildId && !/^[a-f0-9]{64}$/.test(buildId)) throw Error('Invalid HAYATE_BROWSER_BUILD_ID');
const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
const common = {
  manifest_version: 3, name: 'Hayate Browser', version: pkg.version,
  description: 'Lets a paired Hayate agent drive task tabs in this browser.',
  permissions: ['tabs', 'storage', 'alarms'],
  host_permissions: ['http://*/*', 'https://*/*'],
  content_scripts: [{ matches: ['http://*/*', 'https://*/*'], js: ['content.js'], run_at: 'document_idle', all_frames: false },
    // Activity only. DOM commands stay in the top frame, which alone may answer them.
    { matches: ['http://*/*', 'https://*/*'], js: ['activity.js'], run_at: 'document_start', all_frames: true, match_about_blank: true }],
  options_ui: { page: 'options.html', open_in_tab: true },
};
export const manifests = {
  chromium: { ...common, minimum_chrome_version: '116', permissions: [...common.permissions, 'debugger'], background: { service_worker: 'background.js', type: 'module' } },
  firefox: { ...common, background: { scripts: ['background.js'], type: 'module' },
    browser_specific_settings: { gecko: { id: 'browser@hayate.local', strict_min_version: '128.0' } } },
};

for (const target of Object.keys(manifests)) {
  const out = path.join(root, 'dist', target);
  await rm(out, { recursive: true, force: true }); await mkdir(out, { recursive: true });
  await build({ entryPoints: { background: path.join(root, 'src/platform', target + '.js') }, outdir: out, bundle: true, format: 'esm', target: 'es2022', logLevel: 'warning',
    define: { __HAYATE_BROWSER_BUILD_ID__: JSON.stringify(buildId) } });
  await build({ entryPoints: { content: path.join(root, 'src/content.js'), activity: path.join(root, 'src/activity.js'), options: path.join(root, 'src/ui/options.js') }, outdir: out, bundle: true, format: 'iife', target: 'es2022', logLevel: 'warning' });
  await cp(path.join(root, 'src/ui/options.html'), path.join(out, 'options.html'));
  await cp(path.join(root, 'LICENSE'), path.join(out, 'LICENSE'));
  await writeFile(path.join(out, 'manifest.json'), JSON.stringify(manifests[target], null, 2) + '\n');
  const zip = path.join(root, 'dist', `hayate-browser-${target}-${pkg.version}.zip`);
  await rm(zip, { force: true });
  execFileSync('zip', ['-qr', zip, '.'], { cwd: out });
  console.log('built', path.relative(root, out));
}
