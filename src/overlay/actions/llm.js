// @ts-check
import { placeFloating } from '../dom-utils.js';
import { copyText } from '../export.js';
import { t } from '../i18n.js';

/**
 * @typedef {import('../index.js').OverlayContext} OverlayContext
 */

/** Launcher page section with the LLM endpoint settings. */
const SETTINGS_URL = '/__uce/#llm-settings';
/** Same limit as the proxy / extension enforce. */
export const MAX_TEXT_CHARS = 200000;
/** Separator between collected elements' texts. */
const ITEM_SEPARATOR = '\n\n---\n\n';
/** Pixels of a dragged popover that stay inside the viewport (so it can be grabbed again). */
const MIN_VISIBLE = 64;

/** @type {HTMLElement|null} */
let openPopoverEl = null;
/**
 * Adds another element's text to the open popover (collect mode), or null
 * when no popover is open.
 * @type {((el: Element) => void)|null}
 */
let appendToOpen = null;
/**
 * Bumped on every open/close: async responses (settings, LLM result) only
 * touch the popover if their token is still current, so a late answer never
 * lands in a closed or reopened popover.
 */
let requestToken = 0;
/**
 * Where the user dragged the popover (viewport px); later popovers on this
 * page open there too, out of the way of what the user wants to see.
 * @type {{ left: number, top: number }|null}
 */
let draggedPos = null;
/** Preconfigured prompt picked last; preselected in the next popover. */
let lastPromptIndex = 0;

/**
 * Closes the currently open LLM popover, if any.
 */
export function closeLlmPopover() {
  requestToken++;
  if (openPopoverEl && openPopoverEl.parentNode) {
    openPopoverEl.parentNode.removeChild(openPopoverEl);
  }
  openPopoverEl = null;
  appendToOpen = null;
}

/**
 * Talks to whatever does the LLM call: the proxy's `/__uce/*` routes, or the
 * extension's service worker (which keeps the API key in its own storage).
 * Both answer in the same shape.
 * @param {Pick<OverlayContext, 'extensionMode'>} ctx
 */
export function createTransport(ctx) {
  const chromeApi = /** @type {any} */ (globalThis).chrome;
  if (ctx.extensionMode) {
    /** @param {object} message */
    const ask = async (message) => {
      const res = await chromeApi.runtime.sendMessage(message);
      if (!res) throw new Error('no response from the extension');
      return res;
    };
    return {
      /** @returns {Promise<{ ok: boolean, llm?: any, error?: string }>} */
      async getSettings() {
        const res = await ask({ type: 'nudgit:llm-settings' });
        return res.ok ? { ok: true, llm: res.llm } : { ok: false, error: res.error };
      },
      /** @param {string} text @param {string} prompt @returns {Promise<{ ok: boolean, content?: string, error?: string, notConfigured?: boolean }>} */
      async send(text, prompt) {
        return ask({ type: 'nudgit:llm', text, prompt });
      },
      /** @returns {Promise<{ ok: boolean, error?: string }>} */
      async openSettings() {
        return ask({ type: 'nudgit:open-options' });
      },
    };
  }
  return {
    async getSettings() {
      const res = await fetch('/__uce/settings');
      const data = await readJson(res);
      if (!res.ok || !data || !data.llm) return { ok: false, error: data && typeof data.error === 'string' && data.error ? data.error : `HTTP ${res.status}` };
      return { ok: true, llm: data.llm };
    },
    /** @param {string} text @param {string} prompt */
    async send(text, prompt) {
      const res = await fetch('/__uce/llm', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text, prompt }),
      });
      const data = await readJson(res);
      if (!res.ok) {
        return {
          ok: false,
          notConfigured: Boolean(data && data.notConfigured),
          error: data && typeof data.error === 'string' && data.error ? data.error : `HTTP ${res.status}`,
        };
      }
      return { ok: true, content: data && typeof data.content === 'string' ? data.content : '' };
    },
    async openSettings() {
      window.location.href = SETTINGS_URL;
      return { ok: true };
    },
  };
}

/**
 * Visible text of an element (`innerText` where the browser supports it,
 * else `textContent`), normalized: CRLF → LF, trailing spaces per line
 * removed, 3+ newlines collapsed to 2, trimmed.
 * @param {Element} el
 * @returns {string}
 */
export function extractText(el) {
  const inner = /** @type {HTMLElement} */ (el).innerText;
  const raw = typeof inner === 'string' && inner !== '' ? inner : el.textContent || '';
  return raw
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * @param {Response} res
 * @returns {Promise<any>}
 */
async function readJson(res) {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

/**
 * @param {unknown} err
 * @returns {string}
 */
function errorMessage(err) {
  return err && /** @type {Error} */ (err).message ? /** @type {Error} */ (err).message : String(err);
}

/**
 * Opens the "send to LLM" popover for the element (key `L`; proxy or
 * extension mode): its extracted text and the prompt (prefilled from the
 * settings, overridable per request) are editable; Send (Cmd/Ctrl+Enter)
 * hands them to the proxy (`/__uce/llm`) or the extension's service worker,
 * which calls the configured endpoint. The answer is shown as plain text
 * with a Copy button. While the popover is open, `L` on another element
 * adds that element's text (collect several reviews/questions, send once).
 * @param {OverlayContext} ctx
 * @param {Element} el
 */
export function openLlmPopover(ctx, el) {
  if (!ctx.proxyMode && !ctx.extensionMode) {
    ctx.toast(t('llm.proxyOnly'), { error: true });
    return;
  }
  const text = extractText(el);
  if (!text) {
    ctx.toast(t('llm.noText'), { error: true });
    return;
  }
  if (appendToOpen) {
    appendToOpen(el);
    return;
  }
  closeLlmPopover();
  const transport = createTransport(ctx);
  /** Elements whose text is in the text field (collect mode skips repeats). */
  const collected = new Set([el]);
  const token = requestToken;
  const isCurrent = () => token === requestToken;
  const doc = ctx.shadow.ownerDocument;

  /**
   * @param {string} tag
   * @param {string} [className]
   * @param {string} [content]
   */
  function make(tag, className, content) {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    if (content != null) node.textContent = content;
    return node;
  }

  const popover = make('div', 'uce-popover uce-llm-popover');

  // title bar = drag handle
  const head = make('div', 'uce-llm-head');
  head.title = t('llm.dragHint');
  head.append(make('span', '', t('llm.title')));

  const textLabel = make('div', 'uce-llm-label');
  const textCount = make('span', 'uce-llm-count');
  textLabel.append(make('span', '', t('llm.textLabel')), textCount);
  const textArea = /** @type {HTMLTextAreaElement} */ (make('textarea', 'uce-llm-text'));
  textArea.value = text;
  const updateCount = () => {
    if (!textArea.value.trim()) collected.clear(); // emptied: start collecting afresh
    const chars = t('llm.chars', { count: textArea.value.length });
    textCount.textContent = collected.size > 1 ? `${t('llm.items', { count: collected.size })} · ${chars}` : chars;
    textCount.classList.toggle('uce-llm-error', textArea.value.trim().length > MAX_TEXT_CHARS);
  };
  updateCount();
  textArea.addEventListener('input', updateCount);

  const promptLabel = make('div', 'uce-llm-label');
  /** Picks one of the preconfigured prompts; shown when there is more than one. */
  const presetSelect = /** @type {HTMLSelectElement} */ (make('select', 'uce-llm-preset'));
  presetSelect.setAttribute('aria-label', t('llm.presetLabel'));
  presetSelect.hidden = true;
  promptLabel.append(make('span', '', t('llm.promptLabel')), presetSelect);
  const promptArea = /** @type {HTMLTextAreaElement} */ (make('textarea', 'uce-llm-prompt'));
  promptArea.placeholder = t('llm.promptPlaceholder');
  let promptEdited = false;
  promptArea.addEventListener('input', () => {
    promptEdited = true;
  });

  const notConfiguredEl = make('div', 'uce-llm-notconfigured');
  notConfiguredEl.hidden = true;
  const settingsBtn = /** @type {HTMLButtonElement} */ (make('button', 'uce-btn', t('llm.openSettings')));
  settingsBtn.type = 'button';
  settingsBtn.addEventListener('click', () => {
    transport.openSettings().then(
      (res) => {
        if (!res.ok) ctx.toast(t('llm.failed', { name: res.error || '?' }), { error: true });
      },
      (err) => ctx.toast(t('llm.failed', { name: errorMessage(err) }), { error: true }),
    );
  });
  notConfiguredEl.append(make('span', '', t('llm.notConfigured')), settingsBtn);

  const statusEl = make('div', 'uce-llm-status');
  statusEl.hidden = true;

  const resultWrap = make('div', 'uce-llm-result-wrap');
  resultWrap.hidden = true;
  const resultEl = make('div', 'uce-llm-result');
  const copyBtn = /** @type {HTMLButtonElement} */ (make('button', 'uce-btn', t('toolbar.copy')));
  copyBtn.type = 'button';
  copyBtn.addEventListener('click', async () => {
    try {
      await copyText(resultEl.textContent || '');
      ctx.toast(t('toast.copied'));
    } catch {
      ctx.toast(t('toast.copyFailed'), { error: true });
    }
  });
  resultWrap.append(make('div', 'uce-llm-label', t('llm.resultLabel')), resultEl, copyBtn);

  const actionsRow = make('div', 'uce-popover-actions');
  const closeBtn = /** @type {HTMLButtonElement} */ (make('button', 'uce-btn', t('llm.close')));
  closeBtn.type = 'button';
  const sendBtn = /** @type {HTMLButtonElement} */ (make('button', 'uce-btn uce-primary', t('llm.send')));
  sendBtn.type = 'button';
  actionsRow.append(closeBtn, sendBtn);

  let notConfigured = false;
  let sending = false;
  const updateSend = () => {
    sendBtn.disabled = sending || notConfigured;
  };

  /**
   * @param {string} message
   * @param {boolean} [isError]
   */
  function setStatus(message, isError = false) {
    statusEl.textContent = message;
    statusEl.hidden = !message;
    statusEl.classList.toggle('uce-llm-error', isError);
  }

  function showNotConfigured() {
    notConfigured = true;
    notConfiguredEl.hidden = false;
    updateSend();
    place();
  }

  async function send() {
    if (sending || notConfigured) return;
    const text = textArea.value.trim();
    const length = text.length;
    if (!length) {
      setStatus(t('llm.noText'), true);
      return;
    }
    if (length > MAX_TEXT_CHARS) {
      setStatus(t('llm.tooLong', { count: MAX_TEXT_CHARS }), true);
      return;
    }
    sending = true;
    updateSend();
    resultWrap.hidden = true;
    setStatus(t('llm.sending'));
    try {
      const result = await transport.send(text, promptArea.value);
      if (!isCurrent()) return;
      if (!result.ok) {
        if (result.notConfigured) showNotConfigured();
        setStatus(t('llm.failed', { name: result.error || '?' }), true);
        return;
      }
      const content = typeof result.content === 'string' ? result.content : '';
      resultEl.textContent = content;
      resultWrap.hidden = false;
      setStatus(content ? '' : t('llm.emptyAnswer'));
    } catch (err) {
      if (!isCurrent()) return;
      setStatus(t('llm.failed', { name: errorMessage(err) }), true);
    } finally {
      if (isCurrent()) {
        sending = false;
        updateSend();
        place();
      }
    }
  }

  /**
   * Extension mode: the overlay lives in the page's DOM (open shadow root), so
   * the page could fill the fields and "click" Send itself, spending the
   * user's key on its own requests. Only real user input may send there. (In
   * proxy mode the page shares the proxy origin and could call /__uce/llm
   * directly anyway.)
   * @param {Event} e
   */
  const fromUser = (e) => !ctx.extensionMode || e.isTrusted;
  sendBtn.addEventListener('click', (e) => {
    if (fromUser(e)) void send();
  });
  closeBtn.addEventListener('click', () => closeLlmPopover());
  popover.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      if (fromUser(e)) void send();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closeLlmPopover();
    }
    // keystrokes typed here are ours: never let them reach the page
    e.stopPropagation();
  });
  // Clicking a page element keeps focus in the popover (edit mode cancels
  // mousedown); drop it from buttons so L/C/Delete reach the new selection.
  popover.addEventListener('click', (e) => {
    const btn = /** @type {Element} */ (e.target).closest('button');
    if (btn) /** @type {HTMLElement} */ (btn).blur();
  });
  for (const type of ['keyup', 'keypress', 'input', 'change']) {
    popover.addEventListener(type, (e) => e.stopPropagation());
  }

  popover.append(head, textLabel, textArea, promptLabel, promptArea, notConfiguredEl, statusEl, resultWrap, actionsRow);
  updateSend();

  ctx.layer.appendChild(popover);
  const win = el.ownerDocument.defaultView || window;
  /** Anchor for placement: the first element; stays put while the popover grows. */
  const anchorRect = el.getBoundingClientRect();
  /** @type {{ left: number, top: number }|null} */
  let placed = null;
  /**
   * Places the popover next to the element, then keeps it inside the
   * viewport whenever its content grows (answer, status, notice), so the
   * buttons never end up below the fold. Once the user dragged it, it stays
   * where it was dropped (only the title bar is kept reachable).
   */
  function place() {
    const viewport = { width: win.innerWidth, height: win.innerHeight };
    const size = { width: popover.offsetWidth || 420, height: popover.offsetHeight || 360 };
    if (draggedPos) {
      const headHeight = head.offsetHeight || 28;
      draggedPos = {
        left: Math.round(Math.max(MIN_VISIBLE - size.width, Math.min(draggedPos.left, viewport.width - MIN_VISIBLE))),
        top: Math.round(Math.max(0, Math.min(draggedPos.top, viewport.height - headHeight))),
      };
      popover.style.left = `${draggedPos.left}px`;
      popover.style.top = `${draggedPos.top}px`;
      return;
    }
    if (!placed) {
      placed = placeFloating(anchorRect, size, viewport, { align: 'left', insideAlign: 'right', insideGap: 48 });
    }
    const top = Math.max(8, Math.min(placed.top, viewport.height - size.height - 8));
    popover.style.left = `${placed.left}px`;
    popover.style.top = `${top}px`;
  }
  place();
  openPopoverEl = popover;
  promptArea.focus();

  head.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault(); // no text selection, focus stays in the popover
    const start = { x: e.clientX, y: e.clientY };
    const origin = { left: parseFloat(popover.style.left) || 0, top: parseFloat(popover.style.top) || 0 };
    try {
      head.setPointerCapture(e.pointerId);
    } catch {
      // no pointer capture (old browser / test DOM): moves over the head still work
    }
    popover.classList.add('uce-llm-dragging');
    /** @param {PointerEvent} ev */
    const move = (ev) => {
      draggedPos = { left: origin.left + ev.clientX - start.x, top: origin.top + ev.clientY - start.y };
      place();
    };
    const end = () => {
      popover.classList.remove('uce-llm-dragging');
      head.removeEventListener('pointermove', move);
      head.removeEventListener('pointerup', end);
      head.removeEventListener('pointercancel', end);
    };
    head.addEventListener('pointermove', move);
    head.addEventListener('pointerup', end);
    head.addEventListener('pointercancel', end);
  });

  appendToOpen = (next) => {
    const nextText = extractText(next);
    if (collected.has(next) && nextText && textArea.value.includes(nextText)) {
      ctx.toast(t('llm.alreadyAdded'));
      return;
    }
    if (!nextText) {
      ctx.toast(t('llm.noText'), { error: true });
      return;
    }
    collected.add(next);
    const current = textArea.value.replace(/\s+$/, '');
    textArea.value = current ? `${current}${ITEM_SEPARATOR}${nextText}` : nextText;
    textArea.scrollTop = textArea.scrollHeight;
    updateCount();
    ctx.toast(t('llm.added', { count: collected.size }));
  };

  /**
   * Offers the preconfigured prompts; the last picked (else the first) one
   * fills the prompt field unless the user already typed there.
   * @param {unknown[]} list
   */
  function fillPresets(list) {
    const prompts = list.filter(
      (p) => p && typeof (/** @type {any} */ (p).name) === 'string' && typeof (/** @type {any} */ (p).text) === 'string',
    );
    const presets = /** @type {{ name: string, text: string }[]} */ (prompts);
    if (!presets.length) return;
    const index = lastPromptIndex < presets.length ? lastPromptIndex : 0;
    presets.forEach((p, i) => {
      const option = /** @type {HTMLOptionElement} */ (make('option', '', p.name || t('llm.untitledPrompt', { n: i + 1 })));
      option.value = String(i);
      presetSelect.append(option);
    });
    presetSelect.value = String(index);
    presetSelect.hidden = presets.length < 2;
    presetSelect.addEventListener('change', (e) => {
      // extension mode: a page script must not page through all prompts or overwrite an edited one
      if (!fromUser(e)) return;
      const picked = presets[Number(presetSelect.value)];
      if (!picked) return;
      lastPromptIndex = Number(presetSelect.value);
      promptArea.value = picked.text;
      promptEdited = false;
    });
    if (!promptEdited) promptArea.value = presets[index].text;
  }

  void (async () => {
    try {
      const result = await transport.getSettings();
      if (!isCurrent()) return;
      if (!result.ok || !result.llm) {
        setStatus(t('llm.settingsFailed', { name: result.error || '?' }), true);
        place();
        return;
      }
      fillPresets(Array.isArray(result.llm.prompts) ? result.llm.prompts : []);
      if (result.llm.configured === false) showNotConfigured();
    } catch (err) {
      if (!isCurrent()) return;
      setStatus(t('llm.settingsFailed', { name: errorMessage(err) }), true);
      place();
    }
  })();
}
