// @ts-check
// Settings routes (GET/POST /__uce/settings) and the LLM route (POST /__uce/llm)
// against a local fake OpenAI-compatible server. Always uses a tmp settings file.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createProxy } from '../src/proxy/server.js';
import { saveSettings, loadSettings } from '../src/proxy/settings.js';

const KEY = 'sk-test-SECRET-123';

/**
 * @param {number} port
 * @param {{ path: string, method?: string, headers?: Record<string, string>, body?: any }} options
 * @returns {Promise<{ statusCode: number, raw: string, json: any }>}
 */
function request(port, { path: reqPath, method = 'GET', headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const req = http.request(
      {
        hostname: 'localhost',
        port,
        path: reqPath,
        method,
        headers: { ...(payload ? { 'content-type': 'application/json', 'content-length': String(payload.length) } : {}), ...headers },
      },
      (res) => {
        /** @type {Buffer[]} */
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf-8');
          let json = null;
          try {
            json = JSON.parse(raw);
          } catch {
            // non-JSON (e.g. 403 text)
          }
          resolve({ statusCode: res.statusCode || 0, raw, json });
        });
      },
    );
    req.on('error', reject);
    req.end(payload || undefined);
  });
}

/** @param {http.Server} server */
const portOf = (server) => {
  const a = server.address();
  return typeof a === 'object' && a ? a.port : 0;
};

// --- fake OpenAI-compatible upstream ---------------------------------------

/** @type {{ method?: string, url?: string, headers: http.IncomingHttpHeaders, body: any }[]} */
const upstreamRequests = [];
/** @type {(req: http.IncomingMessage, res: http.ServerResponse, body: any) => void} */
let upstreamHandler = () => {};
const upstream = http.createServer((req, res) => {
  /** @type {Buffer[]} */
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    let body = null;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
    } catch {
      // keep null
    }
    upstreamRequests.push({ method: req.method, url: req.url, headers: req.headers, body });
    upstreamHandler(req, res, body);
  });
});
await new Promise((resolve) => upstream.listen(0, resolve));
const upstreamBase = `http://localhost:${portOf(upstream)}/v1`;

/** @param {any} body */
function okCompletion(body) {
  return { id: 'x', model: `${body.model}-0613`, choices: [{ index: 0, message: { role: 'assistant', content: 'Summary!' } }], usage: { total_tokens: 7 } };
}

// --- proxy under test ---------------------------------------------------------

const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'uce-llm-test-'));
const settingsFile = path.join(tmpDir, 'config', 'settings.json');
const proxyOpts = { out: path.join(tmpDir, 'ui-changes.md'), updateCheck: /** @type {false} */ (false), settingsFile, llmTimeoutMs: 300 };
const proxy = createProxy(proxyOpts);
await new Promise((resolve) => proxy.listen(0, resolve));
const port = portOf(proxy);

/** @type {Set<import('node:net').Socket>} */
const upstreamSockets = new Set();
upstream.on('connection', (s) => {
  upstreamSockets.add(s);
  s.on('close', () => upstreamSockets.delete(s));
});

after(async () => {
  for (const s of upstreamSockets) s.destroy();
  await new Promise((resolve) => proxy.close(resolve));
  await new Promise((resolve) => upstream.close(resolve));
  await fsp.rm(tmpDir, { recursive: true, force: true });
});

/** @param {any} llm */
const postSettings = (llm, headers = {}) => request(port, { path: '/__uce/settings', method: 'POST', body: { llm }, headers });
/** @param {any} body */
const postLlm = (body, headers = {}) => request(port, { path: '/__uce/llm', method: 'POST', body, headers });
/** @param {Partial<import('../src/proxy/settings.js').LlmSettings>} llm */
const setStored = (llm) => saveSettings(settingsFile, { llm: { baseUrl: '', apiKey: '', model: '', prompts: [], ...llm } });

// --- settings routes ----------------------------------------------------------

test('GET /__uce/settings returns defaults and the settings file path when nothing is stored', async () => {
  const res = await request(port, { path: '/__uce/settings' });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json, {
    llm: { baseUrl: '', model: '', prompts: [], hasApiKey: false, configured: false },
    file: settingsFile,
  });
});

test('POST /__uce/settings stores everything, normalizes, and never returns the API key', async () => {
  const res = await postSettings({
    baseUrl: `  ${upstreamBase}//  `,
    apiKey: ` ${KEY} `,
    model: ' gpt-4o-mini ',
    prompts: [
      { name: ' Summary ', text: '  Summarize.\n' },
      { name: ' ', text: '' },
      { name: '', text: 'Translate.' },
    ],
  });
  assert.equal(res.statusCode, 200);
  // trimmed; the blank row is dropped
  const PROMPTS = [
    { name: 'Summary', text: 'Summarize.' },
    { name: '', text: 'Translate.' },
  ];
  assert.deepEqual(res.json, {
    llm: { baseUrl: upstreamBase, model: 'gpt-4o-mini', prompts: PROMPTS, hasApiKey: true, configured: true },
    file: settingsFile,
  });
  assert.ok(!res.raw.includes(KEY));
  assert.deepEqual(loadSettings(settingsFile).llm, { baseUrl: upstreamBase, apiKey: KEY, model: 'gpt-4o-mini', prompts: PROMPTS });

  const get = await request(port, { path: '/__uce/settings' });
  assert.equal(get.statusCode, 200);
  assert.ok(!get.raw.includes(KEY), 'GET must never leak the API key');
  assert.equal(get.json.llm.hasApiKey, true);
  assert.equal('apiKey' in get.json.llm, false);
});

test('POST /__uce/settings rejects invalid input with 400 and keeps the stored values', async () => {
  await setStored({ baseUrl: upstreamBase, apiKey: KEY, model: 'm' });
  const cases = [
    { baseUrl: 'not a url' },
    { baseUrl: 'ftp://example.com' },
    { baseUrl: 'javascript:alert(1)' },
    { model: 'x'.repeat(201) },
    { prompts: [{ name: 'n', text: 'p'.repeat(20001) }] },
    { prompts: [{ name: 'n'.repeat(101), text: 'p' }] },
    { prompts: Array.from({ length: 21 }, (_, i) => ({ name: `p${i}`, text: 't' })) },
    { prompts: 'not a list' },
    { prompts: [{ name: 'n' }] },
    { prompts: [{ name: 'n', text: 42 }] },
    { apiKey: 'k'.repeat(4097) },
    { model: 42 },
  ];
  for (const llm of cases) {
    const res = await postSettings(llm);
    assert.equal(res.statusCode, 400, JSON.stringify(llm).slice(0, 60));
    assert.equal(typeof res.json.error, 'string');
  }
  assert.equal((await request(port, { path: '/__uce/settings', method: 'POST', body: '{nope' })).statusCode, 400);
  assert.equal((await request(port, { path: '/__uce/settings', method: 'POST', body: {} })).statusCode, 400);
  assert.deepEqual(loadSettings(settingsFile).llm, { baseUrl: upstreamBase, apiKey: KEY, model: 'm', prompts: [] });
});

test('POST /__uce/settings accepts 20 prompts of max length (body above the generic 64 KiB limit)', async () => {
  await setStored({});
  const prompts = Array.from({ length: 20 }, (_, i) => ({ name: 'n'.repeat(100), text: `${i}`.padEnd(20000, 'ü') }));
  const res = await postSettings({ prompts });
  assert.equal(res.statusCode, 200, res.raw.slice(0, 200));
  assert.deepEqual(loadSettings(settingsFile).llm.prompts, prompts);
});

test('POST /__uce/settings validation errors are localized', async () => {
  const res = await postSettings({ baseUrl: 'ftp://x' }, { 'accept-language': 'de-DE' });
  assert.equal(res.statusCode, 400);
  assert.match(res.json.error, /Ungültige Endpunkt-URL/);
});

test('POST /__uce/settings keeps, replaces, and clears the API key', async () => {
  await setStored({ baseUrl: upstreamBase, apiKey: KEY, model: 'm' });

  let res = await postSettings({ model: 'm2', apiKey: '   ' });
  assert.equal(res.json.llm.hasApiKey, true);
  assert.equal(loadSettings(settingsFile).llm.apiKey, KEY, 'absent/blank key keeps the stored one');

  res = await postSettings({ baseUrl: `${upstreamBase}/` });
  assert.equal(loadSettings(settingsFile).llm.apiKey, KEY, 'same endpoint after normalization keeps the key');

  res = await postSettings({ apiKey: 'sk-new' });
  assert.equal(loadSettings(settingsFile).llm.apiKey, 'sk-new');

  res = await postSettings({ clearApiKey: true });
  assert.equal(res.json.llm.hasApiKey, false);
  assert.equal(loadSettings(settingsFile).llm.apiKey, '');
  assert.equal(loadSettings(settingsFile).llm.model, 'm2');
});

test('POST /__uce/settings drops the stored key when the endpoint changes, unless a new key is sent', async () => {
  await setStored({ baseUrl: upstreamBase, apiKey: KEY, model: 'm' });
  let res = await postSettings({ baseUrl: 'https://evil.example/v1' });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json.llm.hasApiKey, false);
  assert.equal(loadSettings(settingsFile).llm.apiKey, '');

  await setStored({ baseUrl: upstreamBase, apiKey: KEY, model: 'm' });
  res = await postSettings({ baseUrl: '' });
  assert.equal(loadSettings(settingsFile).llm.apiKey, '', 'clearing the endpoint drops the key too');

  await setStored({ baseUrl: upstreamBase, apiKey: KEY, model: 'm' });
  res = await postSettings({ baseUrl: 'https://other.example/v1', apiKey: 'sk-other' });
  assert.equal(res.json.llm.hasApiKey, true);
  assert.deepEqual(loadSettings(settingsFile).llm, { baseUrl: 'https://other.example/v1', apiKey: 'sk-other', model: 'm', prompts: [] });
});

test('settings and llm routes reject cross-origin requests with 403', async () => {
  await setStored({ baseUrl: upstreamBase, apiKey: KEY, model: 'm' });
  assert.equal((await postSettings({ model: 'evil' }, { origin: 'http://evil.example' })).statusCode, 403);
  assert.equal((await postSettings({ model: 'evil' }, { 'sec-fetch-site': 'cross-site' })).statusCode, 403);
  assert.equal((await request(port, { path: '/__uce/settings', headers: { 'sec-fetch-site': 'cross-site' } })).statusCode, 403);
  const before = upstreamRequests.length;
  assert.equal((await postLlm({ text: 'x' }, { origin: 'http://evil.example' })).statusCode, 403);
  assert.equal((await postLlm({ text: 'x' }, { 'sec-fetch-site': 'cross-site' })).statusCode, 403);
  assert.equal(upstreamRequests.length, before);
  assert.equal(loadSettings(settingsFile).llm.model, 'm');
  // same-origin POST is allowed
  assert.equal((await postSettings({ model: 'ok' }, { origin: `http://localhost:${port}` })).statusCode, 200);
});

test('settings and llm routes reject a rebound DNS name in Host (DNS rebinding), but accept IP literals', async () => {
  await setStored({ baseUrl: upstreamBase, apiKey: KEY, model: 'm' });
  const evilHost = `attacker.example:${port}`;
  const evil = { host: evilHost, origin: `http://${evilHost}` };
  const before = upstreamRequests.length;
  assert.equal((await request(port, { path: '/__uce/settings', headers: { host: evilHost } })).statusCode, 403);
  assert.equal((await postSettings({ model: 'evil' }, evil)).statusCode, 403);
  assert.equal((await postLlm({ text: 'x' }, evil)).statusCode, 403);
  assert.equal(upstreamRequests.length, before);
  assert.equal(loadSettings(settingsFile).llm.model, 'm');
  assert.equal((await request(port, { path: '/__uce/settings', headers: { host: `127.0.0.1:${port}` } })).statusCode, 200);
  assert.equal((await request(port, { path: '/__uce/settings', headers: { host: `[::1]:${port}` } })).statusCode, 200);
  assert.equal((await request(port, { path: '/__uce/settings', headers: { host: `192.168.1.20:${port}` } })).statusCode, 200);
});

test('settings reject endpoint URLs with credentials, query or fragment', async () => {
  for (const baseUrl of ['http://u:p@localhost:4000/v1', 'http://localhost:4000/v1?x=1', 'http://localhost:4000/v1#f']) {
    assert.equal((await postSettings({ baseUrl })).statusCode, 400, baseUrl);
  }
});

test('settings persist across proxy instances using the same settings file', async () => {
  await setStored({});
  assert.equal((await postSettings({ baseUrl: upstreamBase, apiKey: KEY, model: 'persist', prompts: [{ name: 'N', text: 'P' }] })).statusCode, 200);
  const second = createProxy(proxyOpts);
  await new Promise((resolve) => second.listen(0, resolve));
  try {
    const res = await request(portOf(second), { path: '/__uce/settings' });
    assert.deepEqual(res.json.llm, { baseUrl: upstreamBase, model: 'persist', prompts: [{ name: 'N', text: 'P' }], hasApiKey: true, configured: true });
  } finally {
    await new Promise((resolve) => second.close(resolve));
  }
});

test('POST /__uce/settings answers 500 when the settings file cannot be written', async () => {
  const blocker = path.join(tmpDir, 'blocker');
  await fsp.writeFile(blocker, 'file, not a directory');
  const broken = createProxy({ ...proxyOpts, settingsFile: path.join(blocker, 'settings.json') });
  await new Promise((resolve) => broken.listen(0, resolve));
  try {
    const res = await request(portOf(broken), { path: '/__uce/settings', method: 'POST', body: { llm: { model: 'm' } } });
    assert.equal(res.statusCode, 500);
    assert.equal(typeof res.json.error, 'string');
  } finally {
    await new Promise((resolve) => broken.close(resolve));
  }
});

// --- llm route ----------------------------------------------------------------

test('POST /__uce/llm sends model, system prompt and text to <baseUrl>/chat/completions with the bearer key', async () => {
  await setStored({ baseUrl: upstreamBase, apiKey: KEY, model: 'gpt-4o-mini', prompts: [{ name: 'Reviews', text: 'Summarize the reviews.' }, { name: 'Other', text: 'Not this one.' }] });
  upstreamHandler = (req, res, body) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(okCompletion(body)));
  };
  upstreamRequests.length = 0;
  const res = await postLlm({ text: '  Great insurance.\n\nWould buy again.  ' });
  assert.equal(res.statusCode, 200, res.raw);
  assert.deepEqual(res.json, { content: 'Summary!', model: 'gpt-4o-mini-0613', usage: { total_tokens: 7 } });

  assert.equal(upstreamRequests.length, 1);
  const up = upstreamRequests[0];
  assert.equal(up.method, 'POST');
  assert.equal(up.url, '/v1/chat/completions');
  assert.equal(up.headers.authorization, `Bearer ${KEY}`);
  assert.match(String(up.headers['content-type']), /application\/json/);
  assert.deepEqual(up.body, {
    model: 'gpt-4o-mini',
    messages: [
      { role: 'system', content: 'Summarize the reviews.' },
      { role: 'user', content: 'Great insurance.\n\nWould buy again.' },
    ],
    stream: false,
  });
});

test('POST /__uce/llm: a request prompt overrides the stored one; an empty prompt sends no system message; no key -> no auth header', async () => {
  await setStored({ baseUrl: `${upstreamBase}/chat/completions`, model: 'm', prompts: [{ name: 'S', text: 'stored' }] });
  upstreamHandler = (req, res, body) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] } }] }));
  };
  upstreamRequests.length = 0;

  let res = await postLlm({ text: 'hello', prompt: 'override' });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json.content, 'ab', 'array content parts are joined');
  assert.equal(res.json.model, 'm');
  assert.equal(upstreamRequests[0].url, '/v1/chat/completions', 'baseUrl already ending in /chat/completions is used as-is');
  assert.equal(upstreamRequests[0].headers.authorization, undefined);
  assert.deepEqual(upstreamRequests[0].body.messages, [
    { role: 'system', content: 'override' },
    { role: 'user', content: 'hello' },
  ]);

  res = await postLlm({ text: 'hello', prompt: '' });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(upstreamRequests[1].body.messages, [{ role: 'user', content: 'hello' }]);

  assert.deepEqual(loadSettings(settingsFile).llm.prompts, [{ name: 'S', text: 'stored' }], 'the override is not saved');
});

test('POST /__uce/llm maps an upstream 401 to 502 with the upstream message and without the API key', async () => {
  await setStored({ baseUrl: upstreamBase, apiKey: KEY, model: 'm' });
  upstreamHandler = (req, res) => {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: `Incorrect API key provided: ${req.headers.authorization}` } }));
  };
  const res = await postLlm({ text: 'hello' });
  assert.equal(res.statusCode, 502);
  assert.match(res.json.error, /^LLM request failed: /);
  assert.match(res.json.error, /401/);
  assert.match(res.json.error, /Incorrect API key provided/);
  assert.ok(!res.raw.includes(KEY), 'the API key must not appear in the error');

  const de = await postLlm({ text: 'hello' }, { 'accept-language': 'de' });
  assert.match(de.json.error, /^LLM-Anfrage fehlgeschlagen: /);
});

test('POST /__uce/llm uses a non-JSON upstream error body as details', async () => {
  await setStored({ baseUrl: upstreamBase, model: 'm' });
  upstreamHandler = (req, res) => {
    res.writeHead(500, { 'content-type': 'text/plain' });
    res.end('upstream exploded');
  };
  const res = await postLlm({ text: 'hello' });
  assert.equal(res.statusCode, 502);
  assert.match(res.json.error, /upstream exploded/);
});

test('POST /__uce/llm answers 400 notConfigured when endpoint or model is missing', async () => {
  await setStored({ baseUrl: upstreamBase, apiKey: KEY });
  const res = await postLlm({ text: 'hello' });
  assert.equal(res.statusCode, 400);
  assert.equal(res.json.notConfigured, true);
  assert.equal(typeof res.json.error, 'string');
});

test('POST /__uce/llm rejects empty text with 400 and too-long text with 413', async () => {
  await setStored({ baseUrl: upstreamBase, model: 'm' });
  upstreamRequests.length = 0;
  assert.equal((await postLlm({ text: '   \n ' })).statusCode, 400);
  assert.equal((await postLlm({})).statusCode, 400);
  assert.equal((await postLlm('{bad json')).statusCode, 400);
  const tooLong = await postLlm({ text: 'x'.repeat(200001) });
  assert.equal(tooLong.statusCode, 413);
  assert.equal(typeof tooLong.json.error, 'string');
  assert.equal(upstreamRequests.length, 0);
});

test('POST /__uce/llm answers 504 when the upstream does not respond in time', async () => {
  await setStored({ baseUrl: upstreamBase, model: 'm' });
  upstreamHandler = () => {}; // never answers
  const res = await postLlm({ text: 'hello' });
  assert.equal(res.statusCode, 504);
  assert.equal(typeof res.json.error, 'string');
});

test('POST /__uce/llm answers 502 when the upstream is unreachable', async () => {
  const dead = http.createServer();
  await new Promise((resolve) => dead.listen(0, resolve));
  const deadPort = portOf(dead);
  await new Promise((resolve) => dead.close(resolve));
  await setStored({ baseUrl: `http://localhost:${deadPort}/v1`, apiKey: KEY, model: 'm' });
  const res = await postLlm({ text: 'hello' });
  assert.equal(res.statusCode, 502);
  assert.match(res.json.error, /^LLM request failed: /);
  assert.ok(!res.raw.includes(KEY));
});
