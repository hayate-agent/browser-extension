// Shared DOM core (Chromium + Firefox). Pure DOM: no extension API, no network.
// Operates on one Window; the content script and the unit tests (jsdom) use the same code.

export class DomError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

const INTERACTIVE = [
  'a[href]', 'button', 'input:not([type=hidden])', 'select', 'textarea', 'summary',
  '[role=button]', '[role=link]', '[role=checkbox]', '[role=textbox]', '[role=menuitem]', '[role=tab]',
  '[contenteditable=""]', '[contenteditable=true]', '[onclick]',
].join(',');
const MAX_ELEMENTS = 300, PAGE_ELEMENTS = 100, MAX_TEXT = 20000;
const rand = prefix => prefix + '_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
const clip = (s, n) => { s = String(s ?? '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };

export class DomCore {
  /** @param {Window & typeof globalThis} win */
  constructor(win) {
    this.win = win; this.doc = win.document;
    this.documentId = rand('d'); // changes with every page load, i.e. every new DomCore
    this.snapshotId = undefined;
    this.refs = new Map();        // ref -> WeakRef(element)
    this.elementRefs = new WeakMap();
    this.counter = 0;
  }

  #base() { return { url: this.win.location.href, title: this.doc.title, documentId: this.documentId }; }

  #ref(el) {
    let ref = this.elementRefs.get(el);
    if (!ref) { ref = 'e' + ++this.counter; this.elementRefs.set(el, ref); this.refs.set(ref, new WeakRef(el)); }
    return ref;
  }

  visible(el) {
    for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
      if (n.hidden || n.getAttribute('aria-hidden') === 'true') return false;
      const style = this.win.getComputedStyle(n);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
    }
    return true;
  }

  #name(el) {
    const aria = el.getAttribute('aria-label'); if (aria) return clip(aria, 100);
    if (el.labels?.length) return clip([...el.labels].map(l => l.textContent).join(' '), 100);
    const tag = el.tagName.toLowerCase();
    if (tag === 'input' && ['button', 'submit', 'reset'].includes(el.type)) return clip(el.value, 100);
    return clip(el.getAttribute('placeholder') || el.getAttribute('alt') || el.getAttribute('title') || el.textContent, 100);
  }

  #describe(el) {
    const tag = el.tagName.toLowerCase();
    const out = { ref: this.#ref(el), tag, role: el.getAttribute('role') || undefined, name: this.#name(el) };
    if (tag === 'input') out.type = el.type;
    if (['input', 'textarea', 'select'].includes(tag)) {
      if (el.type !== 'password' && !['button', 'submit', 'reset'].includes(el.type)) out.value = clip(el.value, 200);
      if (el.type === 'password') out.masked = true;
      if (el.type === 'checkbox' || el.type === 'radio') out.checked = el.checked;
    }
    if (el.isContentEditable || ['', 'true', 'plaintext-only'].includes(el.getAttribute('contenteditable'))) {
      out.value = clip(el.innerText ?? el.textContent, 200);
    }
    if (tag === 'a') out.href = el.href;
    if (el.disabled) out.disabled = true;
    return out;
  }

  /** Read-only. Every call issues a new snapshotId; elements keep their ref while they stay in the document. */
  snapshot({ cursor = 0, include = ['text', 'elements', 'tables', 'links'] } = {}) {
    const want = new Set(include);
    this.snapshotId = rand('s');
    /** @type {Record<string, any>} */
    const out = { ...this.#base(), snapshotId: this.snapshotId };
    if (want.has('text') && cursor === 0) {
      const text = (this.doc.body?.innerText ?? this.doc.body?.textContent ?? '').replace(/\n{3,}/g, '\n\n').trim();
      out.text = text.slice(0, MAX_TEXT); if (text.length > MAX_TEXT) out.textTruncated = true;
    }
    const all = [...this.doc.querySelectorAll(INTERACTIVE)].filter(el => this.visible(el)).slice(0, MAX_ELEMENTS);
    if (want.has('elements')) {
      out.elements = all.slice(cursor, cursor + PAGE_ELEMENTS).map(el => this.#describe(el));
      if (cursor + PAGE_ELEMENTS < all.length) out.nextCursor = cursor + PAGE_ELEMENTS;
    }
    if (want.has('links') && cursor === 0) {
      out.links = all.filter(el => el.tagName === 'A').slice(0, 100).map(el => ({ ref: this.#ref(el), text: this.#name(el), href: /** @type {any} */ (el).href }));
    }
    if (want.has('tables') && cursor === 0) {
      out.tables = [...this.doc.querySelectorAll('table')].filter(t => this.visible(t)).slice(0, 10).map(t => ({
        rows: [...t.rows].slice(0, 50).map(r => [...r.cells].slice(0, 20).map(c => clip(c.textContent, 200))),
      }));
    }
    return out;
  }

  #resolve(args) {
    if (args.snapshotId !== undefined && args.snapshotId !== this.snapshotId)
      throw new DomError('STALE_SNAPSHOT', 'Snapshot is outdated; take a fresh snapshot');
    const el = this.refs.get(args.elementRef)?.deref();
    if (!el) throw new DomError('UNKNOWN_ELEMENT', 'Unknown element ref; take a fresh snapshot');
    if (!el.isConnected) throw new DomError('STALE_ELEMENT', 'Element left the document; take a fresh snapshot');
    if (!this.visible(el)) throw new DomError('NOT_VISIBLE', 'Element is not visible');
    return el;
  }

  #actionable(el) {
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') throw new DomError('NOT_ACTIONABLE', 'Element is disabled');
    return el;
  }

  #selectContents(el) {
    const range = this.doc.createRange(); range.selectNodeContents(el);
    const selection = this.win.getSelection(); selection.removeAllRanges(); selection.addRange(range);
  }

  #fire(el, type, init = {}) {
    const Ctor = type.startsWith('key') ? this.win.KeyboardEvent : this.win.Event;
    return el.dispatchEvent(new Ctor(type, { bubbles: true, cancelable: true, ...init }));
  }

  click(args) {
    const el = this.#actionable(this.#resolve(args));
    el.scrollIntoView?.({ block: 'center' });
    // With nativeInput the platform sends a real mouse click at the returned viewport point. Never click blindly:
    // the point must lie inside the viewport and hit the target (or a descendant), not an overlaying element.
    if (args.nativeInput) return { ...this.#base(), native: true, ...this.#clickPoint(el) };
    el.click();
    return this.#base();
  }

  #clickPoint(el) {
    const r = el.getBoundingClientRect();
    const vw = this.win.innerWidth, vh = this.win.innerHeight;
    const left = Math.max(r.left, 0), right = Math.min(r.right, vw), top = Math.max(r.top, 0), bottom = Math.min(r.bottom, vh);
    if (!(right > left && bottom > top)) throw new DomError('NOT_CLICKABLE', 'Element is outside the viewport');
    const x = Math.round((left + right) / 2), y = Math.round((top + bottom) / 2);
    const hit = this.doc.elementFromPoint?.(x, y);
    if (!hit || !(hit === el || el.contains(hit))) throw new DomError('NOT_CLICKABLE', 'Element is covered by another element; nothing was clicked');
    return { x, y };
  }

  fill(args) {
    const el = this.#actionable(this.#resolve(args));
    const value = String(args.value ?? '');
    const tag = el.tagName.toLowerCase();
    if (tag === 'select') return this.select(args);
    if (tag === 'input' && (el.type === 'checkbox' || el.type === 'radio')) {
      const target = value === 'true';
      if (el.checked !== target) el.click();
      return { ...this.#base(), checked: el.checked };
    }
    if (tag === 'input' || tag === 'textarea') {
      el.focus();
      // Use the prototype setter so frameworks that track the value property still see the change.
      const proto = tag === 'input' ? this.win.HTMLInputElement.prototype : this.win.HTMLTextAreaElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
    } else if (el.isContentEditable || el.getAttribute('contenteditable') !== null) {
      el.focus();
      // Rich-text editors (e.g. Teams) need real input events. With nativeInput the platform inserts the text
      // through the browser input pipeline after this call; the current selection is replaced by it.
      if (args.nativeInput) { this.#selectContents(el); return { ...this.#base(), native: true }; }
      el.textContent = value;
    } else throw new DomError('NOT_ACTIONABLE', 'Element cannot be filled');
    this.#fire(el, 'input'); this.#fire(el, 'change');
    return this.#base();
  }

  select(args) {
    const el = this.#actionable(this.#resolve(args));
    if (el.tagName !== 'SELECT') throw new DomError('NOT_ACTIONABLE', 'Element is not a select');
    const value = String(args.value ?? '');
    const option = [...el.options].find(o => o.value === value) ?? [...el.options].find(o => o.text.trim() === value);
    if (!option) throw new DomError('NO_SUCH_OPTION', 'No option with this value or label');
    el.value = option.value;
    this.#fire(el, 'input'); this.#fire(el, 'change');
    return { ...this.#base(), selected: option.value };
  }

  press(args) {
    const el = args.elementRef ? this.#actionable(this.#resolve(args)) : (this.doc.activeElement ?? this.doc.body);
    const key = String(args.value ?? '');
    if (!key) throw new DomError('INVALID', 'press needs a key');
    el.focus?.();
    // With nativeInput the platform sends real key events through the browser input pipeline instead of DOM events.
    if (args.nativeInput) return { ...this.#base(), native: true };
    const init = { key, code: key.length === 1 ? 'Key' + key.toUpperCase() : key };
    const proceed = this.#fire(el, 'keydown', init);
    this.#fire(el, 'keypress', init);
    this.#fire(el, 'keyup', init);
    if (key === 'Enter' && proceed && el.form && el.tagName === 'INPUT') el.form.requestSubmit?.();
    return this.#base();
  }

  scroll(args) {
    if (args.elementRef) { this.#resolve(args).scrollIntoView?.({ block: 'center' }); return this.#base(); }
    const v = args.value ?? 'down', h = this.win.innerHeight || 600;
    if (v === 'top') this.win.scrollTo(0, 0);
    else if (v === 'bottom') this.win.scrollTo(0, this.doc.documentElement.scrollHeight);
    else if (v === 'up') this.win.scrollBy(0, -h * 0.8);
    else if (v === 'down') this.win.scrollBy(0, h * 0.8);
    else throw new DomError('INVALID', 'scroll value must be up, down, top or bottom');
    return this.#base();
  }

  #conditionMet(c) {
    if (c.urlIncludes !== undefined && !this.win.location.href.includes(c.urlIncludes)) return false;
    if (c.text !== undefined && !(this.doc.body?.textContent ?? '').includes(c.text)) return false;
    if (c.elementRef !== undefined) {
      const el = this.refs.get(c.elementRef)?.deref();
      const shown = !!el && el.isConnected && this.visible(el);
      if ((c.state ?? 'visible') === 'visible' ? !shown : shown) return false;
    }
    return true;
  }

  /** Polls until all given conditions hold; no arbitrary script evaluation. */
  async wait({ condition = {}, timeoutMs = 10000 } = {}) {
    if (!Object.keys(condition).length) throw new DomError('INVALID', 'wait needs a condition');
    const started = Date.now();
    return new Promise((resolve, reject) => {
      const check = () => {
        if (this.#conditionMet(condition)) return resolve({ ...this.#base(), matched: true });
        if (Date.now() - started >= timeoutMs) return reject(new DomError('WAIT_TIMEOUT', 'Condition not met in time'));
        this.win.setTimeout(check, 100);
      };
      check();
    });
  }

  /** Message entry point shared by the content script and tests. */
  async handle(op, args = {}) {
    switch (op) {
      case 'snapshot': return this.snapshot(args);
      case 'click': return this.click(args);
      case 'fill': return this.fill(args);
      case 'select': return this.select(args);
      case 'press': return this.press(args);
      case 'scroll': return this.scroll(args);
      case 'wait': return this.wait(args);
      default: throw new DomError('UNSUPPORTED', 'Unsupported DOM operation: ' + op);
    }
  }
}
