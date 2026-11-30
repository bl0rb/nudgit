// @ts-check
// LLM support of the browser extension (extension/llm.js + the service
// worker's messages), against a mocked chrome API and fetch.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  LLM_STORAGE_KEY,
  NOT_CONFIGURED_ERROR,
  MAX_TEXT_LENGTH,
  normalizeLlmSettings,
  publicLlmSettings,
  normalizeBaseUrl,
  mergeLlmSettings,
  chatCompletionsUrl,
  originPattern,
  buildLlmRequest,
  extractContent,
  httpErrorMessage,
  runLlm,
  parseEventStream,
  normalizeBaseUrl as normalizeBaseUrlForTest,
} from '../extension/llm.js';
import { handleMessage } from '../extension/service-worker.js';

const KEY = 'sk-secret-123';

/**
 * @param {{ settings?: any, granted?: string[], openOptionsError?: Error }} [opts]
 */
function createChrome(opts = {}) {
  /** @type {Record<string, any>} */
  const local = {};
  if (opts.settings !== undefined) local[LLM_STORAGE_KEY] = structuredClone(opts.settings);
  const calls = { contains: /** @type {any[]} */ ([]), openOptions: 0 };
  const granted = new Set(opts.granted || []);
  return {
    calls,
    local,
    runtime: {
      id: 'test-ext',
      openOptionsPage: async () => {
        calls.openOptions++;
        if (opts.openOptionsError) throw opts.openOptionsError;
      },
    },
    storage: {
      local: {
        get: async (/** @type {string} */ key) => ({ [key]: local[key] === undefined ? undefined : structuredClone(local[key]) }),
        set: async (/** @type {Record<string, any>} */ items) => Object.assign(local, structuredClone(items)),
      },
    },
    permissions: {
      contains: async (/** @type {{ origins: string[] }} */ p) => {
        calls.contains.push(p);
        return p.origins.every((o) => granted.has(o));
      },
    },
  };
}

/**
 * @param {{ status?: number, body?: any, raw?: string, error?: Error, hang?: boolean, contentType?: string, delayMs?: number }} [res]
 */
function createFetch(res = {}) {
  const calls = /** @type {Array<{ url: string, init: any }>} */ ([]);
  /** @type {any} */
  const fn = async (/** @type {string} */ url, /** @type {any} */ init) => {
    calls.push({ url, init });
    if (res.hang) {
      return new Promise((_, reject) => {
        init.signal.addEventListener('abort', () => reject(new DOMException('This operation was aborted', 'AbortError')));
      });
    }
    if (res.error) throw res.error;
    if (res.delayMs) await new Promise((r) => setTimeout(r, res.delayMs));
    const status = res.status ?? 200;
    const text = res.raw ?? JSON.stringify(res.body ?? { model: 'gpt-4o-mini', choices: [{ message: { role: 'assistant', content: 'Summary' } }], usage: { total_tokens: 12 } });
    const type = res.contentType || 'application/json';
    return { ok: status >= 200 && status < 300, status, headers: { get: (/** @type {string} */ h) => (h === 'content-type' ? type : null) }, text: async () => text };
  };
  fn.calls = calls;
  return fn;
}

const PROMPTS = [
  { name: 'Review', text: 'Summarize this review.' },
  { name: 'Other', text: 'Answer the question.' },
];
const CONFIGURED = { baseUrl: 'http://localhost:4000/v1', apiKey: KEY, model: 'gpt-4o-mini', prompts: PROMPTS };
const GRANTED = ['http://localhost:4000/*'];

// --- settings ---------------------------------------------------------------

test('normalizeLlmSettings fills missing / non-string fields with ""', () => {
  assert.deepEqual(normalizeLlmSettings(undefined), { baseUrl: '', apiKey: '', model: '', prompts: [] });
  assert.deepEqual(normalizeLlmSettings({ baseUrl: 'http://x', model: 5, extra: 1 }), { baseUrl: 'http://x', apiKey: '', model: '', prompts: [] });
});

test('normalizeLlmSettings migrates a single stored prompt (1.3.0) and skips invalid prompt entries', () => {
  assert.deepEqual(normalizeLlmSettings({ prompt: 'Old' }).prompts, [{ name: '', text: 'Old' }]);
  assert.deepEqual(normalizeLlmSettings({ prompt: '' }).prompts, []);
  assert.deepEqual(normalizeLlmSettings({ prompt: '  \n' }).prompts, [], '1.3.0 stored prompts untrimmed');
  assert.deepEqual(normalizeLlmSettings({ prompt: ' Old \n' }).prompts, [{ name: '', text: 'Old' }]);
  assert.deepEqual(
    normalizeLlmSettings({ prompt: 'ignored', prompts: [null, 'x', { name: 1, text: 't' }, { name: '', text: '' }, { name: 'n', text: '' }] }).prompts,
    [
      { name: '', text: 't' },
      { name: 'n', text: '' },
    ],
  );
});

test('publicLlmSettings never contains the API key', () => {
  const pub = publicLlmSettings(CONFIGURED);
  assert.deepEqual(pub, { baseUrl: 'http://localhost:4000/v1', model: 'gpt-4o-mini', prompts: PROMPTS, hasApiKey: true, configured: true });
  assert.ok(!('apiKey' in pub));
  assert.ok(!JSON.stringify(pub).includes(KEY));
  assert.equal(publicLlmSettings({ ...CONFIGURED, apiKey: '' }).hasApiKey, false);
  assert.equal(publicLlmSettings({ ...CONFIGURED, model: '' }).configured, false);
  assert.equal(publicLlmSettings({ ...CONFIGURED, baseUrl: '' }).configured, false);
});

test('normalizeBaseUrl trims, strips trailing slashes and only accepts http(s)', () => {
  assert.deepEqual(normalizeBaseUrl('  http://localhost:4000/v1//  '), { ok: true, value: 'http://localhost:4000/v1' });
  assert.deepEqual(normalizeBaseUrl(''), { ok: true, value: '' });
  assert.deepEqual(normalizeBaseUrl('   '), { ok: true, value: '' });
  assert.equal(normalizeBaseUrl('ftp://example.com').ok, false);
  assert.equal(normalizeBaseUrl('javascript:alert(1)').ok, false);
  assert.equal(normalizeBaseUrl('localhost:4000').ok, false);
  assert.equal(normalizeBaseUrl('not a url').ok, false);
});

test('mergeLlmSettings validates lengths and the URL', () => {
  const cur = normalizeLlmSettings(null);
  assert.equal(/** @type {any} */ (mergeLlmSettings(cur, { baseUrl: 'file:///etc' })).field, 'baseUrl');
  assert.equal(/** @type {any} */ (mergeLlmSettings(cur, { model: 'm'.repeat(201) })).field, 'model');
  assert.deepEqual(mergeLlmSettings(cur, { prompts: [{ name: 'a', text: 'ok' }, { name: 'b', text: 'p'.repeat(20001) }] }), {
    ok: false,
    field: 'prompt',
    index: 1,
    error: 'Prompt must be at most 20000 characters',
  });
  assert.equal(/** @type {any} */ (mergeLlmSettings(cur, { prompts: [{ name: 'n'.repeat(101), text: '' }] })).field, 'promptName');
  assert.equal(/** @type {any} */ (mergeLlmSettings(cur, { prompts: Array.from({ length: 21 }, () => ({ name: 'n', text: 't' })) })).field, 'prompts');
  assert.equal(/** @type {any} */ (mergeLlmSettings(cur, { apiKey: 'k'.repeat(4097) })).field, 'apiKey');
  const ok = mergeLlmSettings(cur, {
    baseUrl: ' https://llm.example.com/ ',
    model: ' gpt ',
    prompts: [{ name: ' A ', text: '  trimmed ' }, { name: ' ', text: ' ' }, null],
    apiKey: ` ${KEY} `,
  });
  assert.deepEqual(ok, { ok: true, keyDropped: false, settings: { baseUrl: 'https://llm.example.com', model: 'gpt', prompts: [{ name: 'A', text: 'trimmed' }], apiKey: KEY } });
  const max = Array.from({ length: 20 }, () => ({ name: 'n'.repeat(100), text: 'p'.repeat(20000) }));
  assert.equal(mergeLlmSettings(cur, { model: 'm'.repeat(200), prompts: max, apiKey: 'k'.repeat(4096) }).ok, true);
});

test('mergeLlmSettings key rules: replace, remove, keep, drop on endpoint change', () => {
  const form = { baseUrl: CONFIGURED.baseUrl, model: CONFIGURED.model, prompts: CONFIGURED.prompts };
  const merge = (/** @type {any} */ input) => /** @type {any} */ (mergeLlmSettings(CONFIGURED, input));

  assert.equal(merge({ ...form, apiKey: '' }).settings.apiKey, KEY, 'empty input keeps the key');
  assert.equal(merge({ ...form, apiKey: 'sk-new' }).settings.apiKey, 'sk-new', 'new key replaces');
  assert.equal(merge({ ...form, apiKey: '', removeKey: true }).settings.apiKey, '', 'remove clears');

  const trailing = merge({ ...form, baseUrl: 'http://localhost:4000/v1/' });
  assert.equal(trailing.settings.apiKey, KEY, 'a trailing slash is not an endpoint change');
  assert.equal(trailing.keyDropped, false);

  const moved = merge({ ...form, baseUrl: 'https://evil.example.com/v1' });
  assert.equal(moved.settings.apiKey, '', 'key is never sent to another endpoint');
  assert.equal(moved.keyDropped, true);

  const movedWithKey = merge({ ...form, baseUrl: 'https://other.example.com/v1', apiKey: 'sk-other' });
  assert.equal(movedWithKey.settings.apiKey, 'sk-other');
  assert.equal(movedWithKey.keyDropped, false);

  const cleared = merge({ ...form, baseUrl: '' });
  assert.equal(cleared.settings.apiKey, '', 'clearing the endpoint drops the key too');
});

// --- request building / parsing ----------------------------------------------

test('chatCompletionsUrl appends /chat/completions unless already there', () => {
  assert.equal(chatCompletionsUrl('http://localhost:4000/v1'), 'http://localhost:4000/v1/chat/completions');
  assert.equal(chatCompletionsUrl('http://localhost:4000'), 'http://localhost:4000/chat/completions');
  assert.equal(chatCompletionsUrl('https://x.example.com/v1/chat/completions'), 'https://x.example.com/v1/chat/completions');
  assert.equal(originPattern('http://localhost:4000/v1'), 'http://localhost:4000/*');
  assert.equal(originPattern(''), '');
});

test('buildLlmRequest: auth header only with a key, system message only with a prompt', () => {
  const withAll = buildLlmRequest(CONFIGURED, 'Great service', 'Summarize');
  assert.equal(withAll.init.method, 'POST');
  assert.equal(withAll.init.headers.authorization, `Bearer ${KEY}`);
  assert.equal(withAll.init.headers['content-type'], 'application/json');
  assert.equal(withAll.init.headers.accept, 'text/event-stream, application/json');
  assert.deepEqual(JSON.parse(withAll.init.body), {
    model: 'gpt-4o-mini',
    messages: [
      { role: 'system', content: 'Summarize' },
      { role: 'user', content: 'Great service' },
    ],
    stream: true,
  });

  const bare = buildLlmRequest({ ...CONFIGURED, apiKey: '' }, 'Great service', '');
  assert.ok(!('authorization' in bare.init.headers));
  assert.deepEqual(JSON.parse(bare.init.body).messages, [{ role: 'user', content: 'Great service' }]);
});

test('extractContent handles strings, part arrays and missing content', () => {
  assert.equal(extractContent({ choices: [{ message: { content: 'hi' } }] }), 'hi');
  assert.equal(extractContent({ choices: [{ message: { content: [{ type: 'text', text: 'a' }, { type: 'image_url' }, { type: 'text', text: 'b' }] } }] }), 'ab');
  assert.equal(extractContent({ choices: [] }), null);
  assert.equal(extractContent(null), null);
});

test('httpErrorMessage prefers error.message, then a string error, then the raw body', () => {
  assert.equal(httpErrorMessage(401, '{"error":{"message":"bad key"}}'), 'LLM request failed: HTTP 401: bad key');
  assert.equal(httpErrorMessage(400, '{"error":"nope"}'), 'LLM request failed: HTTP 400: nope');
  assert.equal(httpErrorMessage(502, 'x'.repeat(800)), `LLM request failed: HTTP 502: ${'x'.repeat(500)}`);
});

// --- service worker messages ---------------------------------------------------

test('nudgit:llm-settings returns the public settings without the key', async () => {
  const api = createChrome({ settings: CONFIGURED });
  const res = await handleMessage(api, { type: 'nudgit:llm-settings' }, { id: 'test-ext' });
  assert.deepEqual(res, { ok: true, llm: publicLlmSettings(CONFIGURED) });
  assert.ok(!JSON.stringify(res).includes(KEY));

  const empty = await handleMessage(createChrome(), { type: 'nudgit:llm-settings' }, { id: 'test-ext' });
  assert.deepEqual(empty, { ok: true, llm: { baseUrl: '', model: '', prompts: [], hasApiKey: false, configured: false } });
});

test('messages from other extensions are ignored', () => {
  const api = createChrome({ settings: CONFIGURED });
  assert.equal(handleMessage(api, { type: 'nudgit:llm-settings' }, { id: 'other-ext' }), undefined);
  assert.equal(handleMessage(api, { type: 'nudgit:llm', text: 'x' }, { id: 'other-ext' }), undefined);
});

test('nudgit:open-options opens the options page', async () => {
  const api = createChrome();
  assert.deepEqual(await handleMessage(api, { type: 'nudgit:open-options' }, { id: 'test-ext' }), { ok: true });
  assert.equal(api.calls.openOptions, 1);

  const failing = createChrome({ openOptionsError: new Error('no options page') });
  assert.deepEqual(await handleMessage(failing, { type: 'nudgit:open-options' }, { id: 'test-ext' }), { ok: false, error: 'no options page' });
});

test('nudgit:llm sends the text with the stored prompt and returns content, model and usage', async () => {
  const api = createChrome({ settings: CONFIGURED, granted: GRANTED });
  const fetch = createFetch();
  const res = await handleMessage(api, { type: 'nudgit:llm', text: 'Great service, slow claims.' }, { id: 'test-ext', tab: { id: 1 } }, { fetch });

  assert.deepEqual(res, { ok: true, content: 'Summary', model: 'gpt-4o-mini', usage: { total_tokens: 12 } });
  assert.deepEqual(api.calls.contains, [{ origins: ['http://localhost:4000/*'] }]);
  assert.equal(fetch.calls.length, 1);
  assert.equal(fetch.calls[0].url, 'http://localhost:4000/v1/chat/completions');
  assert.equal(fetch.calls[0].init.method, 'POST');
  assert.equal(fetch.calls[0].init.headers.authorization, `Bearer ${KEY}`);
  assert.ok(fetch.calls[0].init.signal, 'abortable');
  assert.deepEqual(JSON.parse(fetch.calls[0].init.body).messages, [
    { role: 'system', content: 'Summarize this review.' },
    { role: 'user', content: 'Great service, slow claims.' },
  ]);
});

test('nudgit:llm request URL for base URLs without /v1 and with explicit /chat/completions', async () => {
  for (const [baseUrl, url] of [
    ['http://localhost:4000', 'http://localhost:4000/chat/completions'],
    ['http://localhost:4000/v1/chat/completions', 'http://localhost:4000/v1/chat/completions'],
  ]) {
    const api = createChrome({ settings: { ...CONFIGURED, baseUrl }, granted: GRANTED });
    const fetch = createFetch();
    await runLlm(api, { text: 'x' }, { fetch });
    assert.equal(fetch.calls[0].url, url);
  }
});

test('nudgit:llm without a key sends no authorization header', async () => {
  const api = createChrome({ settings: { ...CONFIGURED, apiKey: '' }, granted: GRANTED });
  const fetch = createFetch();
  const res = await runLlm(api, { text: 'x' }, { fetch });
  assert.equal(res.ok, true);
  assert.ok(!('authorization' in fetch.calls[0].init.headers));
});

test('nudgit:llm prompt override applies to this request only; "" sends no system message', async () => {
  const api = createChrome({ settings: CONFIGURED, granted: GRANTED });
  const fetch = createFetch();
  await runLlm(api, { text: 'x', prompt: 'Translate to English' }, { fetch });
  await runLlm(api, { text: 'x', prompt: '' }, { fetch });
  await runLlm(api, { text: 'x', prompt: /** @type {any} */ (42) }, { fetch });

  const messages = fetch.calls.map((c) => JSON.parse(c.init.body).messages);
  assert.deepEqual(messages[0][0], { role: 'system', content: 'Translate to English' });
  assert.deepEqual(messages[1], [{ role: 'user', content: 'x' }]);
  assert.deepEqual(messages[2][0], { role: 'system', content: 'Summarize this review.' }, 'non-string prompt falls back to the first stored one');
  assert.deepEqual(api.local[LLM_STORAGE_KEY].prompts, PROMPTS, 'stored prompts unchanged');

  const noStoredPrompt = createChrome({ settings: { ...CONFIGURED, prompts: [] }, granted: GRANTED });
  const fetch2 = createFetch();
  await runLlm(noStoredPrompt, { text: 'x' }, { fetch: fetch2 });
  assert.deepEqual(JSON.parse(fetch2.calls[0].init.body).messages, [{ role: 'user', content: 'x' }]);
});

test('nudgit:llm joins the text parts of an array content', async () => {
  const api = createChrome({ settings: CONFIGURED, granted: GRANTED });
  const fetch = createFetch({ body: { choices: [{ message: { content: [{ type: 'text', text: 'Hello ' }, { type: 'text', text: 'world' }] } }] } });
  assert.deepEqual(await runLlm(api, { text: 'x' }, { fetch }), { ok: true, content: 'Hello world' });
});

test('nudgit:llm HTTP errors carry the endpoint message but never the key', async () => {
  const api = createChrome({ settings: CONFIGURED, granted: GRANTED });
  const fetch = createFetch({ status: 401, body: { error: { message: `Invalid API key: ${KEY}` } } });
  const res = /** @type {any} */ (await runLlm(api, { text: 'x' }, { fetch }));
  assert.equal(res.ok, false);
  assert.match(res.error, /^LLM request failed: HTTP 401: Invalid API key/);
  assert.ok(!res.error.includes(KEY));

  const raw = await runLlm(api, { text: 'x' }, { fetch: createFetch({ status: 500, raw: 'Internal Server Error' }) });
  assert.deepEqual(raw, { ok: false, error: 'LLM request failed: HTTP 500: Internal Server Error' });
});

test('nudgit:llm network failures and bad responses', async () => {
  const api = createChrome({ settings: CONFIGURED, granted: GRANTED });
  assert.deepEqual(await runLlm(api, { text: 'x' }, { fetch: createFetch({ error: new TypeError('Failed to fetch') }) }), {
    ok: false,
    error: 'LLM request failed: Failed to fetch',
  });
  assert.equal((await runLlm(api, { text: 'x' }, { fetch: createFetch({ raw: '<html>' }) })).ok, false);
  assert.equal((await runLlm(api, { text: 'x' }, { fetch: createFetch({ body: { choices: [] } }) })).ok, false);
});

test('nudgit:llm without host permission does not fetch', async () => {
  const api = createChrome({ settings: CONFIGURED, granted: [] });
  const fetch = createFetch();
  const res = /** @type {any} */ (await runLlm(api, { text: 'x' }, { fetch }));
  assert.equal(res.ok, false);
  assert.match(res.error, /http:\/\/localhost:4000/);
  assert.match(res.error, /not granted/);
  assert.match(res.error, /Save again/);
  assert.equal(fetch.calls.length, 0);
});

test('nudgit:llm times out', async () => {
  const api = createChrome({ settings: CONFIGURED, granted: GRANTED });
  const res = await runLlm(api, { text: 'x' }, { fetch: createFetch({ hang: true }), timeoutMs: 20 });
  assert.deepEqual(res, { ok: false, error: 'LLM request timed out' });
});

test('nudgit:llm when not configured', async () => {
  for (const settings of [undefined, { ...CONFIGURED, model: '' }, { ...CONFIGURED, baseUrl: '' }]) {
    const fetch = createFetch();
    const res = await handleMessage(createChrome({ settings, granted: GRANTED }), { type: 'nudgit:llm', text: 'x' }, { id: 'test-ext' }, { fetch });
    assert.deepEqual(res, { ok: false, notConfigured: true, error: NOT_CONFIGURED_ERROR });
    assert.equal(fetch.calls.length, 0);
  }
});

test('nudgit:llm rejects missing, empty and too long text', async () => {
  const api = createChrome({ settings: CONFIGURED, granted: GRANTED });
  const fetch = createFetch();
  for (const text of [undefined, 42, '', '   \n ', 'x'.repeat(MAX_TEXT_LENGTH + 1)]) {
    const res = /** @type {any} */ (await runLlm(api, { text }, { fetch }));
    assert.equal(res.ok, false, String(text).slice(0, 10));
    assert.ok(res.error);
    assert.ok(!res.notConfigured);
  }
  assert.equal(fetch.calls.length, 0);
  assert.equal((await runLlm(api, { text: 'x'.repeat(MAX_TEXT_LENGTH) }, { fetch })).ok, true);
});

// --- streaming / service-worker lifetime ------------------------------------

const SSE = [
  'data: {"id":"1","model":"gpt-4o-mini","choices":[{"index":0,"delta":{"role":"assistant","content":"Sum"}}]}',
  '',
  'data: {"id":"1","choices":[{"index":0,"delta":{"content":"mary"}}]}',
  '',
  ': keep-alive comment',
  'data: {"id":"1","choices":[],"usage":{"total_tokens":7}}',
  '',
  'data: [DONE]',
  '',
].join('\n');

test('parseEventStream joins the content deltas and keeps model/usage; error events fail', () => {
  assert.deepEqual(parseEventStream(SSE), { ok: true, content: 'Summary', model: 'gpt-4o-mini', usage: { total_tokens: 7 } });
  assert.deepEqual(parseEventStream('data: {"error":{"message":"rate limited"}}\n\n'), { ok: false, error: 'LLM request failed: rate limited' });
  assert.equal(parseEventStream('data: [DONE]\n').ok, false);
});

test('runLlm reads a streamed answer, and still accepts plain JSON from endpoints that ignore stream', async () => {
  const api = createChrome({ settings: CONFIGURED, granted: GRANTED });
  const streamed = await runLlm(api, { text: 'Great' }, { fetch: createFetch({ raw: SSE, contentType: 'text/event-stream; charset=utf-8' }) });
  assert.deepEqual(streamed, { ok: true, content: 'Summary', model: 'gpt-4o-mini', usage: { total_tokens: 7 } });
  const plain = await runLlm(api, { text: 'Great' }, { fetch: createFetch() });
  assert.equal(plain.ok && plain.content, 'Summary');
});

test('runLlm pings an extension API while the request runs (keeps the service worker alive) and stops afterwards', async () => {
  const api = /** @type {any} */ (createChrome({ settings: CONFIGURED, granted: GRANTED }));
  let pings = 0;
  api.runtime.getPlatformInfo = async () => {
    pings++;
    return {};
  };
  const res = await runLlm(api, { text: 'Great' }, { fetch: createFetch({ delayMs: 60 }), keepAliveMs: 10 });
  assert.equal(res.ok, true);
  assert.ok(pings >= 2, `pinged ${pings} times`);
  const after = pings;
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(pings, after, 'no pings after the request finished');
});

test('normalizeBaseUrl rejects credentials, query and fragment (the path gets /chat/completions appended)', () => {
  for (const bad of ['https://user:pass@x.example/v1', 'https://x.example/v1?api-version=1', 'https://x.example/v1#a']) {
    assert.equal(normalizeBaseUrlForTest(bad).ok, false, bad);
  }
  assert.deepEqual(normalizeBaseUrlForTest('https://x.example/v1/'), { ok: true, value: 'https://x.example/v1' });
});
