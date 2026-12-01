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

- Chromium/Brave/Chrome: `chrome://extensions` → Entwicklermodus → „Entpackte Erweiterung laden“ → `dist/chromium`.
- Firefox: `about:debugging#/runtime/this-firefox` → „Temporäres Add-on laden“ → `dist/firefox/manifest.json`.
  Dauerhaft installierbar erst nach Signierung durch Mozilla (AMO, auch „unlisted“).
- Pairing: im Agenten `/browser pair`, Code in den Optionen der Extension eintragen, dann im Agenten
  `/browser approve <id>`.

## Stand

Gebaut und per Unit-/Protokolltests geprüft. Nicht geprüft: Lauf in einem echten Chromium/Firefox,
Store-Veröffentlichung, Signierung.
