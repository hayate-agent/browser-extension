# Hayate Browser Extension

WebExtension (Chromium MV3 + Firefox MV3) für die Hayate-Browserautomation. Gegenstück zum Plugin
`browser-bridge` (hayate-plugins). Der Browser darf auf einer anderen Maschine laufen als der Agent:
die Extension verbindet sich **ausgehend** per HTTPS/WSS.

## Aufbau

| Pfad | Rolle |
|---|---|
| `src/core/dom.js` | gemeinsamer DOM-Kern: snapshot (Text, Elemente mit Refs, Links, Tabellen), click, fill, select, press, scroll, wait. Kein Extension-API, kein Netz |
| `src/core/agent.js` | Verbindungsprotokoll `hayate.browser.v1`: Pairing-Claim, Ticket, WSS-Handshake, Command→Receipt, kein Replay |
| `src/platform/common.js` | WebExtension-Klebstoff (Tabs, Nachrichten an Content Script, Options-API) |
| `src/platform/chromium.js` | Service Worker; optional CDP (`debugger` als *optionale* Berechtigung, Screenshot) |
| `src/platform/firefox.js` | Event Page; nur DOM |
| `src/content.js` | nimmt nur strukturierte Nachrichten an, führt kein fremdes JavaScript aus |
| `src/ui/options.*` | Pairing (Agent-URL, Code, Gerätename), Status |

Sicherheit: Das Geräte-Credential liegt nur im Background (`storage.local`), nie im Content Script.
Befehle zählen nur auf dem Socket/der Epoche, auf der sie ankamen; steuerbar sind nur Tabs, die die
Extension für genau diese `browserSessionId` selbst geöffnet hat. Eine bekannte `requestId` wird aus dem
Receipt beantwortet und nie erneut ausgeführt; ein vor dem Ergebnis unterbrochener Befehl meldet
`OUTCOME_UNKNOWN`. Seiten öffnen im Hintergrund-Tab. Nur `http(s)`-URLs. Klartext-`http` nur für Loopback.

## Build, Test, Installation

    npm install
    npm run build      # dist/chromium, dist/firefox, dist/hayate-browser-<browser>-<version>.zip
    npm test           # DOM-Kern, Protokoll gegen Stub, Builds/Manifeste, echter browser-bridge-Service

`test/bridge-integration.test.mjs` nutzt `../hayate-plugins` (oder `HAYATE_PLUGINS=<pfad>`) und wird
sonst übersprungen.

Download (v0.1.0, Prerelease): https://git.vanillacore.net/harness/browser-extension/releases/tag/v0.1.0
Pakete: `hayate-browser-chromium-0.1.0.zip`, `hayate-browser-firefox-0.1.0.zip`, Prüfsummen in `SHA256SUMS.txt`
(`shasum -a 256 -c SHA256SUMS.txt`). Die ZIPs sind für manuelle Installation; sie enthalten die Extension, kein Store-Paket.

- Chromium/Brave/Chrome: ZIP entpacken, `chrome://extensions` → Entwicklermodus → „Entpackte Erweiterung laden“ → entpackten Ordner wählen.
  Ohne Store-Signierung ist das kein dauerhaftes Store-Paket.
- Chromium/Brave/Chrome (aus Quellcode): `chrome://extensions` → Entwicklermodus → „Entpackte Erweiterung laden“ → `dist/chromium`.
- Firefox: `about:debugging#/runtime/this-firefox` → „Temporäres Add-on laden“ → `dist/firefox/manifest.json`.
  Dauerhaft installierbar erst nach Signierung durch Mozilla (AMO, auch „unlisted“).
- Pairing: im Agenten `/browser pair`, Code in den Optionen der Extension eintragen, dann im Agenten
  `/browser approve <id>`.

## Stand

Gebaut und per Unit-/Protokolltests geprüft. Nicht geprüft: Lauf in einem echten Chromium/Firefox,
Store-Veröffentlichung, Signierung.

## Real-browser E2E (not part of `npm test`)

`npm run e2e:chromium` (Brave/Chrome via Puppeteer, `BROWSER_BIN`, `HEADLESS=1`) and `npm run e2e:firefox` (Firefox driven over Marionette; temporary add-on via `Addon:Install`). Both start the real `browser-bridge` service (`HAYATE_PLUGINS`, default `../hayate-plugins`) and run pair → open → snapshot → fill → click → wait → stop against a local page, then assert the DOM really changed.

Notes: Firefox test relaxes the MV3 default CSP (`upload-insecure-requests`) only because the test agent is plain-http loopback; production agents are https. If a macOS Firefox.app blocks on an updater authorization dialog, run a copy of the app via `BROWSER_BIN`. `npm run typecheck` needs `tsc` and `@types/node` on the path.
