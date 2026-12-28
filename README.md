# Hayate Browser Extension

A WebExtension for Hayate browser automation, supporting Chromium MV3 and Firefox MV3. It connects to the `browser-bridge` plugin in hayate-plugins. The browser can run on a different machine from the agent: the extension initiates an **outbound** HTTPS/WSS connection.

## Architecture

| Path | Role |
|---|---|
| `src/core/dom.js` | Shared DOM engine: snapshots (text, element references, links, tables), click, fill, select, press, scroll and wait. No extension APIs or network access. |
| `src/core/agent.js` | `hayate.browser.v1` protocol: pairing claims, tickets, WSS handshake, commands and receipts; no automatic replay. |
| `src/platform/common.js` | Shared WebExtension integration: tabs, content-script messaging and options-page API. |
| `src/platform/chromium.js` | Chromium service worker, native CDP input and screenshot adapter. See the screenshot limitation below. |
| `src/platform/firefox.js` | Firefox event page; DOM operations only. |
| `src/content.js` | Accepts structured messages only; does not execute arbitrary supplied JavaScript. |
| `src/activity.js` | Runs in every frame and reports only that real user input occurred, never values, URLs or text. |
| `src/ui/options.*` | Pairing (agent URL, code and device name), connection status and screenshot permission UI. |

## Screenshot support

The Chromium adapter briefly attaches the debugger for screenshots and native text, keyboard and pointer input, then detaches afterwards, including on errors. Screenshot data is limited to 3 MiB of base64 before transmission. Agent-side support also requires the screenshot bridge tool and the Core native image-result contract.

Chromium requires `debugger` permission at installation or update; it cannot be requested as an optional runtime permission. The Chromium manifest declares it as required, and the options page displays its status rather than requesting it. Approve the permission change in your browser when updating an existing installation. Permission alone does not attach the debugger: attachment is limited to each screenshot or native-input operation. Firefox remains DOM-only and does not request this permission.

The local Chromium end-to-end test has verified native PNG capture, duplicate-request handling and release of the extension's debugger session in a disposable Brave profile. This does not establish that a published archive or an existing remote installation has been updated.

## Published prerelease

Download v0.1.0: https://github.com/hayate-agent/browser-extension/releases/tag/v0.1.0
Archives: `hayate-browser-chromium-0.1.0.zip` and `hayate-browser-firefox-0.1.0.zip`; checksums are in `SHA256SUMS.txt`
(`shasum -a 256 -c SHA256SUMS.txt`). These ZIPs are for manual installation, not browser-store packages. This earlier prerelease does not include the screenshot changes described above.

## Security and connection behavior

The device credential is stored only in the background context (`storage.local`), never in the content script. Commands are accepted only on the socket and connection epoch on which they arrived. The extension controls only tabs it opened for the corresponding `browserSessionId`.

Known request IDs return receipts rather than executing again. An interrupted operation with an uncertain result reports `OUTCOME_UNKNOWN`. Only HTTP(S) URLs are supported; unencrypted HTTP agent connections are restricted to loopback.

Tabs opened by the extension are closed after 15 minutes without a successful Bridge command or local user interaction. A browser alarm checks once a minute, including while the agent is disconnected. Input inside embedded frames counts as interaction. Manual browser tabs are never enrolled. Successful polling can keep one working tab open; failed polls do not extend its lifetime. Ownership survives extension worker sleep, not a full browser restart or extension reload: restored or legacy tabs are left alone because their ownership cannot be verified.

## Build and test

```sh
npm ci
npm run build      # dist/chromium, dist/firefox and versioned ZIP archives
npm test           # DOM, protocol, manifest and bridge integration tests
npm run typecheck
```

`test/bridge-integration.test.mjs` uses `../hayate-plugins`, or the checkout specified by `HAYATE_PLUGINS`. It is skipped if that checkout is unavailable.

## Installation and pairing

Existing prerelease downloads (v0.1.0):
https://git.vanillacore.net/harness/browser-extension/releases/tag/v0.1.0

Archives: `hayate-browser-chromium-0.1.0.zip` and `hayate-browser-firefox-0.1.0.zip`. Verify published checksums with `shasum -a 256 -c SHA256SUMS.txt`. Published archives do not necessarily contain the latest development changes. These are manual-installation archives, not signed store packages.

- **Chromium / Brave / Chrome:** extract the ZIP, open `chrome://extensions`, enable **Developer mode**, choose **Load unpacked** and select the extracted directory. When building from source, select `dist/chromium`. This is not a signed store installation.
- **Firefox:** open `about:debugging#/runtime/this-firefox`, choose **Load Temporary Add-on** and select `dist/firefox/manifest.json`. Persistent installation requires Mozilla signing (AMO, including unlisted distribution).
- **Pairing:** run `/browser pair` in the agent, enter the agent URL and code in the extension options, then approve the request in the agent with `/browser approve <id>`. The options page displays the approval command with the actual pairing ID.

## Real-browser end-to-end tests

These tests are separate from `npm test`:

```sh
npm run e2e:chromium
npm run e2e:firefox
```

The Chromium test uses Brave/Chrome through Puppeteer (`BROWSER_BIN` selects the executable; `HEADLESS=1` enables headless mode). The Firefox test uses Marionette and installs a temporary add-on with `Addon:Install`. Both start the real `browser-bridge` service (`HAYATE_PLUGINS`, default `../hayate-plugins`) and exercise pairing, open, snapshot, fill, click, wait and stop against a local page, checking that the DOM actually changes.

The Chromium test also checks the installation-time debugger grant, options-page status, advertised screenshot capability, native PNG return, duplicate-request handling and release of the extension's debugger session. Adapter and transport tests separately cover permission denial and continued DOM access. The test uses a disposable browser profile; it does not modify existing browser installations.

The Firefox test relaxes its MV3 CSP only for the plain-HTTP loopback fixture; production agents use HTTPS. If macOS Firefox blocks on an updater authorization dialog, select a separate app copy with `BROWSER_BIN`.

Store publication and signing are not provided by these local builds. A build does not update an installed extension.

## License

Licensed under the [Apache License, Version 2.0](LICENSE). Distributed extension archives include the license text. Third-party dependencies remain subject to their own licenses.
