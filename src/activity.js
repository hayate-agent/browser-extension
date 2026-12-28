// Runs in every frame: input inside an embedded editor never reaches the parent document.
// Only real input extends the idle deadline. Never send input values, URLs or text.
const api = globalThis.browser ?? globalThis.chrome;

let lastReport = -Infinity;
for (const type of ['pointerdown', 'keydown', 'wheel', 'touchstart']) {
  window.addEventListener(type, event => {
    if (!event.isTrusted || performance.now() - lastReport < 5000) return;
    lastReport = performance.now();
    void api.runtime.sendMessage({ hayate: 'tab-activity' }).catch(() => {});
  }, { capture: true, passive: true });
}
