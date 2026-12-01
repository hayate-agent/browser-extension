// Content script: structured messages only, no remote JavaScript execution.
import { DomCore } from './core/dom.js';

const api = globalThis.browser ?? globalThis.chrome;
const core = new DomCore(window);

api.runtime.onMessage.addListener((message, sender) => {
  if (sender.id !== api.runtime.id || message?.hayate !== 'dom') return undefined;
  return core.handle(message.op, message.args ?? {}).then(
    result => ({ result }),
    error => ({ error: { code: error.code ?? 'ERROR', message: String(error.message).slice(0, 300) } }),
  );
});
