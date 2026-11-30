// @ts-check
// Overlay "send element text to an LLM" action (src/overlay/actions/llm.js +
// its wiring in select.js). Proxy mode is decided by `import.meta.url`
// (`/__uce/…`), so proxy scenarios load the overlay through a Node module
// hook that serves `http://proxy-<n>.test/__uce/overlay/*` from src/overlay —
// every scenario gets its own host, i.e. a fresh module graph. `fetch` is
// mocked; the proxy routes themselves are covered by the server tests.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { register } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';
import { extractText } from '../src/overlay/actions/llm.js';

const OVERLAY_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '../src/overlay');

const hooks = `
import fs from 'node:fs';
import path from 'node:path';
const OVERLAY_DIR = ${JSON.stringify(OVERLAY_DIR)};
const isProxyUrl = (u) => /^http:\\/\\/proxy-\\d+\\.test\\//.test(u);
export async function resolve(specifier, context, nextResolve) {
  const parent = context.parentURL || '';
  if (isProxyUrl(specifier) || isProxyUrl(parent)) {
    return { url: new URL(specifier, parent || undefined).href, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
export async function load(url, context, nextLoad) {
  if (!isProxyUrl(url)) return nextLoad(url, context);
  const rel = new URL(url).pathname.replace(/^\\/__uce\\/overlay\\//, '');
  return { format: 'module', source: fs.readFileSync(path.join(OVERLAY_DIR, rel), 'utf-8'), shortCircuit: true };
}
`;
register('data:text/javascript,' + encodeURIComponent(hooks));

const GLOBAL_NAMES = [
  'window', 'document', 'location', 'localStorage', 'navigator',
  'HTMLElement', 'Node', 'Text', 'MutationObserver', 'Event', 'CustomEvent',
  'requestAnimationFrame', 'cancelAnimationFrame', 'getComputedStyle', 'CSS',
];

let scenario = 0;
const tick = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));

const CONFIGURED = { llm: { baseUrl: 'http://localhost:4000/v1', model: 'gpt-4o-mini', prompts: [{ name: 'Summary', text: 'Summarize:' }], hasApiKey: true, configured: true }, file: '/tmp/settings.json' };

/**
 * @param {number} status
 * @param {any} body
 */
function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/**
 * Loads the overlay into a fresh jsdom page, either in proxy mode (via the
 * module hook) or as a plain module (no proxy), with `fetch` mocked.
 * @param {{ proxy: boolean, fetch?: (url: string, init?: any) => Promise<Response> }} opts
 * @param {(env: { window: any, ctx: any, host: HTMLElement, shadow: ShadowRoot, calls: { url: string, init?: any }[] }) => Promise<void>} run
 */
async function withOverlay(opts, run) {
  const dom = new JSDOM(
    `<!doctype html><html><body>
      <div id="reviews"><p>Great   </p>


      <p>service</p></div>
      <div id="empty">   </div>
    </body></html>`,
    { url: 'http://localhost:4400/review/x', pretendToBeVisual: true }
  );
  const { window } = dom;
  /** @type {{ url: string, init?: any }[]} */
  const calls = [];
  const fetchImpl = opts.fetch || (async () => jsonResponse(200, CONFIGURED));

  const previous = /** @type {Record<string, PropertyDescriptor|undefined>} */ ({});
  const setGlobal = (/** @type {string} */ name, /** @type {any} */ value) => {
    previous[name] = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, writable: true, configurable: true, enumerable: true });
  };
  for (const name of GLOBAL_NAMES) if (name in window) setGlobal(name, /** @type {any} */ (window)[name]);
  setGlobal('fetch', async (/** @type {string} */ url, /** @type {any} */ init) => {
    calls.push({ url, init });
    return fetchImpl(url, init);
  });

  try {
    const n = ++scenario;
    const url = opts.proxy
      ? `http://proxy-${n}.test/__uce/overlay/index.js?target=${encodeURIComponent('https://de.example.com/review/x')}`
      : `${pathToFileURL(path.join(OVERLAY_DIR, 'index.js')).href}?scenario=${n}`;
    await import(url);
    const host = /** @type {HTMLElement} */ (window.document.querySelector('uce-root'));
    assert.ok(host, 'overlay host created');
    await run({ window, ctx: window.__uceOverlay, host, shadow: /** @type {ShadowRoot} */ (host.shadowRoot), calls });
  } finally {
    for (const name of Object.keys(previous)) {
      const desc = previous[name];
      if (desc) Object.defineProperty(globalThis, name, desc);
      else delete (/** @type {any} */ (globalThis))[name];
    }
    window.close();
  }
}

/**
 * @param {any} window
 * @param {EventTarget} target
 * @param {string} key
 * @param {object} [extra]
 */
function keydown(window, target, key, extra = {}) {
  target.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, composed: true, ...extra }));
}

/** @param {any} env */
function selectReviews(env) {
  env.ctx.setMode('edit');
  env.ctx.setSelection(env.window.document.getElementById('reviews'));
}

/** @param {any} env */
function openViaShortcut(env) {
  selectReviews(env);
  keydown(env.window, env.window, 'l');
  const popover = env.shadow.querySelector('.uce-llm-popover');
  assert.ok(popover, 'L opens the LLM popover');
  return /** @type {HTMLElement} */ (popover);
}

/** @param {HTMLElement} popover */
function sendButton(popover) {
  const btn = /** @type {HTMLButtonElement[]} */ ([...popover.querySelectorAll('.uce-popover-actions button')]).find((b) =>
    b.classList.contains('uce-primary')
  );
  assert.ok(btn, 'Send button');
  return btn;
}

test('extractText normalizes line endings, trailing spaces and blank-line runs', () => {
  const fake = (/** @type {any} */ props) => /** @type {Element} */ (/** @type {unknown} */ (props));
  assert.equal(extractText(fake({ innerText: '  Line 1   \r\nLine 2\t\r\n\r\n\r\n\r\nLine 3  \n\n\n', textContent: 'ignored' })), 'Line 1\nLine 2\n\nLine 3');
  assert.equal(extractText(fake({ innerText: '', textContent: ' from textContent \n\n\n\nx ' })), 'from textContent\n\nx');
  assert.equal(extractText(fake({ textContent: 'no innerText' })), 'no innerText');
  assert.equal(extractText(fake({ innerText: '  \n ', textContent: '' })), '');
});

test('no proxy: no LLM quick icon, L does nothing', async () => {
  await withOverlay({ proxy: false }, async (env) => {
    assert.equal(env.ctx.proxyMode, false);
    selectReviews(env);
    const quick = /** @type {HTMLElement} */ (env.shadow.querySelector('.uce-quick'));
    assert.ok(!quick.hidden);
    assert.equal(quick.querySelector('[data-quick="llm"]'), null);
    keydown(env.window, env.window, 'l');
    assert.equal(env.shadow.querySelector('.uce-llm-popover'), null);
    assert.equal(env.calls.length, 0);
  });
});

test('proxy mode: quick icon + L open the popover, prompt prefilled from settings, Esc closes', async () => {
  await withOverlay({ proxy: true }, async (env) => {
    assert.equal(env.ctx.proxyMode, true);
    selectReviews(env);
    const quick = /** @type {HTMLElement} */ (env.shadow.querySelector('.uce-quick'));
    const icon = /** @type {HTMLElement} */ (quick.querySelector('[data-quick="llm"]'));
    assert.ok(icon, 'proxy mode adds the LLM quick icon');
    assert.match(icon.title, /\(L\)/);

    icon.dispatchEvent(new env.window.MouseEvent('click', { bubbles: true, composed: true }));
    let popover = /** @type {HTMLElement} */ (env.shadow.querySelector('.uce-llm-popover'));
    assert.ok(popover, 'the quick icon opens the popover');
    keydown(env.window, popover.querySelector('textarea'), 'Escape');
    assert.equal(env.shadow.querySelector('.uce-llm-popover'), null, 'Esc closes the popover');
    assert.equal(env.ctx.getSelection(), env.window.document.getElementById('reviews'), 'Esc in the popover keeps the selection');

    popover = openViaShortcut(env);
    const [textArea, promptArea] = /** @type {HTMLTextAreaElement[]} */ ([...popover.querySelectorAll('textarea')]);
    assert.equal(textArea.value, 'Great\n\n      service');
    assert.match(popover.querySelector('.uce-llm-count')?.textContent || '', /^\d+ /);
    await tick();
    assert.deepEqual(env.calls.map((c) => c.url), ['/__uce/settings', '/__uce/settings']);
    assert.equal(promptArea.value, 'Summarize:');
    assert.ok(/** @type {HTMLElement} */ (popover.querySelector('.uce-llm-preset')).hidden, 'one prompt: no picker');
    assert.equal(sendButton(popover).disabled, false);
    assert.ok(/** @type {HTMLElement} */ (popover.querySelector('.uce-llm-notconfigured')).hidden);

    // typing in the popover's fields is not an edit-mode shortcut (C would open the comment popover)
    keydown(env.window, promptArea, 'c');
    assert.equal(env.shadow.querySelector('.uce-popover:not(.uce-llm-popover)'), null);
    // …but a focused popover *button* does not swallow shortcuts meant for the selection
    keydown(env.window, sendButton(popover), 'c');
    assert.ok(env.shadow.querySelector('.uce-popover:not(.uce-llm-popover)'), 'C on a popover button reaches the selection');

    // leaving edit mode closes it
    env.ctx.setMode('view');
    assert.equal(env.shadow.querySelector('.uce-llm-popover'), null);
  });
});

test('proxy mode: Send posts { text, prompt } and renders the answer as plain text', async () => {
  const html = '<img src=x onerror="alert(1)"><b>bold</b>';
  await withOverlay(
    {
      proxy: true,
      fetch: async (url) =>
        url === '/__uce/llm' ? jsonResponse(200, { content: html, model: 'gpt-4o-mini', usage: {} }) : jsonResponse(200, CONFIGURED),
    },
    async (env) => {
      const popover = openViaShortcut(env);
      await tick();
      const [textArea, promptArea] = /** @type {HTMLTextAreaElement[]} */ ([...popover.querySelectorAll('textarea')]);
      textArea.value = 'Edited text';
      promptArea.value = 'Translate:';
      keydown(env.window, promptArea, 'Enter', { metaKey: true });
      await tick();

      const post = env.calls.find((c) => c.url === '/__uce/llm');
      assert.ok(post, 'Cmd+Enter posts to /__uce/llm');
      assert.equal(post.init.method, 'POST');
      assert.deepEqual(JSON.parse(post.init.body), { text: 'Edited text', prompt: 'Translate:' });

      const result = /** @type {HTMLElement} */ (popover.querySelector('.uce-llm-result'));
      assert.equal(result.textContent, html);
      assert.equal(result.children.length, 0, 'HTML in the answer must not create elements');
      assert.equal(popover.querySelector('img'), null);
      assert.ok(!(/** @type {HTMLElement} */ (popover.querySelector('.uce-llm-result-wrap')).hidden));
      assert.equal(sendButton(popover).disabled, false, 'Send is enabled again after the answer');
    }
  );
});

test('proxy mode: a server error is shown in the popover', async () => {
  await withOverlay(
    {
      proxy: true,
      fetch: async (url) =>
        url === '/__uce/llm' ? jsonResponse(502, { error: 'LLM request failed: 401 bad key' }) : jsonResponse(200, CONFIGURED),
    },
    async (env) => {
      const popover = openViaShortcut(env);
      await tick();
      sendButton(popover).click();
      await tick();
      const status = /** @type {HTMLElement} */ (popover.querySelector('.uce-llm-status'));
      assert.ok(!status.hidden);
      assert.ok(status.classList.contains('uce-llm-error'));
      assert.match(status.textContent || '', /401 bad key/);
      assert.ok(/** @type {HTMLElement} */ (popover.querySelector('.uce-llm-result-wrap')).hidden);
    }
  );
});

test('proxy mode: not configured disables Send and offers the settings link', async () => {
  await withOverlay(
    {
      proxy: true,
      fetch: async () => jsonResponse(200, { llm: { baseUrl: '', model: '', prompts: [], hasApiKey: false, configured: false }, file: '/tmp/s.json' }),
    },
    async (env) => {
      const popover = openViaShortcut(env);
      await tick();
      const notice = /** @type {HTMLElement} */ (popover.querySelector('.uce-llm-notconfigured'));
      assert.ok(!notice.hidden, 'not-configured notice is shown');
      assert.equal(sendButton(popover).disabled, true);
      sendButton(popover).click();
      await tick();
      assert.equal(env.calls.filter((c) => c.url === '/__uce/llm').length, 0, 'nothing is sent');
      assert.ok(notice.querySelector('button'), 'an "Open settings" button');
    }
  );
});

test('proxy mode: a late answer after closing the popover is ignored', async () => {
  /** @type {(r: Response) => void} */
  let resolveLlm = () => {};
  await withOverlay(
    {
      proxy: true,
      fetch: async (url) =>
        url === '/__uce/llm' ? new Promise((resolve) => { resolveLlm = resolve; }) : jsonResponse(200, CONFIGURED),
    },
    async (env) => {
      const first = openViaShortcut(env);
      await tick();
      sendButton(first).click();
      await tick();
      assert.match(first.querySelector('.uce-llm-status')?.textContent || '', /…/);
      keydown(env.window, first, 'Escape');
      const second = openViaShortcut(env);
      await tick();
      resolveLlm(jsonResponse(200, { content: 'stale answer' }));
      await tick();
      assert.equal(first.querySelector('.uce-llm-result')?.textContent, '', 'closed popover is not updated');
      assert.equal(second.querySelector('.uce-llm-result')?.textContent, '', 'reopened popover ignores the old answer');
      assert.ok(/** @type {HTMLElement} */ (second.querySelector('.uce-llm-status')).hidden);
      assert.equal(sendButton(second).disabled, false);
    }
  );
});

test('proxy mode: L on further elements collects their texts into one request; repeats are skipped', async () => {
  await withOverlay(
    { proxy: true, fetch: async (url) => (url === '/__uce/llm' ? jsonResponse(200, { content: 'ok' }) : jsonResponse(200, CONFIGURED)) },
    async (env) => {
      const doc = env.window.document;
      doc.body.insertAdjacentHTML('beforeend', '<p id="q2">Second question?</p><p id="q3">Third question?</p>');
      const popover = openViaShortcut(env);
      await tick();
      const textArea = /** @type {HTMLTextAreaElement} */ (popover.querySelector('textarea'));
      // focus sits in the popover; selecting another page element releases it
      sendButton(popover).focus();
      env.ctx.setSelection(doc.getElementById('q2'));
      keydown(env.window, env.window, 'l');
      env.ctx.setSelection(doc.getElementById('q3'));
      keydown(env.window, env.window, 'l');
      keydown(env.window, env.window, 'l'); // same element again: skipped
      assert.equal(env.shadow.querySelectorAll('.uce-llm-popover').length, 1, 'still one popover');
      assert.equal(textArea.value, 'Great\n\n      service\n\n---\n\nSecond question?\n\n---\n\nThird question?');
      assert.match(popover.querySelector('.uce-llm-count')?.textContent || '', /^3 /);
      sendButton(popover).click();
      await tick();
      const post = env.calls.find((c) => c.url === '/__uce/llm');
      assert.ok(post);
      assert.equal(JSON.parse(post.init.body).text, textArea.value);
    }
  );
});

test('proxy mode: text over the limit is rejected before sending', async () => {
  await withOverlay({ proxy: true }, async (env) => {
    const popover = openViaShortcut(env);
    await tick();
    const textArea = /** @type {HTMLTextAreaElement} */ (popover.querySelector('textarea'));
    textArea.value = 'x'.repeat(200001);
    sendButton(popover).click();
    await tick();
    assert.equal(env.calls.filter((c) => c.url === '/__uce/llm').length, 0);
    assert.match(popover.querySelector('.uce-llm-status')?.textContent || '', /200000/);
  });
});

test('proxy mode: an element whose text was deleted from the field can be collected again', async () => {
  await withOverlay({ proxy: true }, async (env) => {
    const doc = env.window.document;
    doc.body.insertAdjacentHTML('beforeend', '<p id="q2">Second question?</p>');
    const popover = openViaShortcut(env);
    await tick();
    const textArea = /** @type {HTMLTextAreaElement} */ (popover.querySelector('textarea'));
    env.ctx.setSelection(doc.getElementById('q2'));
    keydown(env.window, env.window, 'l');
    textArea.value = textArea.value.replace('Second question?', '');
    keydown(env.window, env.window, 'l');
    assert.ok(textArea.value.endsWith('Second question?'), 're-added after the user removed it');
  });
});

test('proxy mode: preconfigured prompts can be picked; the pick is remembered for the next popover', async () => {
  const settings = {
    ...CONFIGURED,
    llm: {
      ...CONFIGURED.llm,
      prompts: [
        { name: 'Summary', text: 'Summarize:' },
        { name: '', text: 'Translate:' },
      ],
    },
  };
  await withOverlay({ proxy: true, fetch: async () => jsonResponse(200, settings) }, async (env) => {
    let popover = openViaShortcut(env);
    await tick();
    let select = /** @type {HTMLSelectElement} */ (popover.querySelector('.uce-llm-preset'));
    let promptArea = /** @type {HTMLTextAreaElement} */ (popover.querySelector('.uce-llm-prompt'));
    assert.equal(select.hidden, false);
    assert.deepEqual([...select.options].map((o) => o.textContent), ['Summary', 'Prompt 2']);
    assert.equal(select.value, '0');
    assert.equal(promptArea.value, 'Summarize:');

    select.value = '1';
    select.dispatchEvent(new env.window.Event('change', { bubbles: true }));
    assert.equal(promptArea.value, 'Translate:');

    keydown(env.window, promptArea, 'Escape');
    popover = openViaShortcut(env);
    await tick();
    select = /** @type {HTMLSelectElement} */ (popover.querySelector('.uce-llm-preset'));
    promptArea = /** @type {HTMLTextAreaElement} */ (popover.querySelector('.uce-llm-prompt'));
    assert.equal(select.value, '1', 'last pick preselected');
    assert.equal(promptArea.value, 'Translate:');

    // the picked (possibly edited) prompt is what gets sent
    promptArea.value = 'Translate to German:';
    sendButton(popover).click();
    await tick();
    const post = env.calls.find((c) => c.url === '/__uce/llm');
    assert.ok(post);
    assert.equal(JSON.parse(post.init.body).prompt, 'Translate to German:');
  });
});

test('proxy mode: the popover can be dragged by its title bar; the position is kept for the next popover', async () => {
  await withOverlay({ proxy: true }, async (env) => {
    let popover = openViaShortcut(env);
    const head = /** @type {HTMLElement} */ (popover.querySelector('.uce-llm-head'));
    assert.ok(head, 'title bar');
    const pointer = (/** @type {string} */ type, /** @type {number} */ x, /** @type {number} */ y) =>
      head.dispatchEvent(new env.window.MouseEvent(type, { clientX: x, clientY: y, button: 0, bubbles: true, cancelable: true, composed: true }));
    const left = parseFloat(popover.style.left);
    const top = parseFloat(popover.style.top);

    pointer('pointerdown', 100, 100);
    assert.ok(popover.classList.contains('uce-llm-dragging'));
    pointer('pointermove', 150, 130);
    assert.equal(parseFloat(popover.style.left), left + 50);
    assert.equal(parseFloat(popover.style.top), top + 30);
    pointer('pointerup', 150, 130);
    assert.ok(!popover.classList.contains('uce-llm-dragging'));
    pointer('pointermove', 400, 400);
    assert.equal(parseFloat(popover.style.left), left + 50, 'no move after pointerup');
    assert.equal(env.ctx.getSelection(), env.window.document.getElementById('reviews'), 'dragging keeps the selection');

    // the title bar stays reachable: at most dragged off to MIN_VISIBLE px
    pointer('pointerdown', 0, 0);
    pointer('pointermove', 100000, 100000);
    pointer('pointerup', 100000, 100000);
    const width = env.window.innerWidth;
    const height = env.window.innerHeight;
    assert.equal(parseFloat(popover.style.left), width - 64);
    assert.ok(parseFloat(popover.style.top) <= height - 1 && parseFloat(popover.style.top) > 0);
    pointer('pointerdown', 0, 0);
    pointer('pointermove', -100000, -100000);
    pointer('pointerup', -100000, -100000);
    assert.equal(parseFloat(popover.style.top), 0);
    assert.ok(parseFloat(popover.style.left) < 0, 'may leave the viewport partly');

    pointer('pointerdown', 0, 0);
    pointer('pointermove', 30, 40);
    pointer('pointerup', 30, 40);
    const dropped = { left: popover.style.left, top: popover.style.top };
    keydown(env.window, /** @type {HTMLElement} */ (popover.querySelector('textarea')), 'Escape');
    popover = openViaShortcut(env);
    assert.deepEqual({ left: popover.style.left, top: popover.style.top }, dropped, 'reopens where it was dropped');
  });
});
