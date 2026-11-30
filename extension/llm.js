// @ts-check
// LLM support of the extension: settings (chrome.storage.local) and the call
// to an OpenAI-compatible /chat/completions endpoint (e.g. LiteLLM). Used by
// the service worker (which does the request, so the API key never reaches
// a page) and by the options page (validation/merging of the settings).
// Every function that touches the browser takes the chrome API (and fetch)
// as parameters so it can be tested with mocks.

export const LLM_STORAGE_KEY = 'nudgitLlmSettings';
export const LLM_TIMEOUT_MS = 120000;
/**
 * Chrome stops an idle extension service worker after 30 s; an extension API
 * call resets that timer (Chrome 110+). Pinged while a request runs.
 */
export const KEEPALIVE_MS = 20000;
export const MAX_TEXT_LENGTH = 200000;
export const MAX_MODEL_LENGTH = 200;
export const MAX_PROMPT_LENGTH = 20000;
export const MAX_PROMPTS = 20;
export const MAX_PROMPT_NAME_LENGTH = 100;
export const MAX_API_KEY_LENGTH = 4096;
export const NOT_CONFIGURED_ERROR = 'LLM is not configured. Open the nudgit extension options to set it up.';

/**
 * @typedef {{ name: string, text: string }} LlmPrompt
 * @typedef {{ baseUrl: string, apiKey: string, model: string, prompts: LlmPrompt[] }} LlmSettings
 * @typedef {{ baseUrl: string, model: string, prompts: LlmPrompt[], hasApiKey: boolean, configured: boolean }} PublicLlmSettings
 */

/** @param {unknown} err */
function errorMessage(err) {
  return String((err && /** @type {Error} */ (err).message) || err);
}

/**
 * Arbitrary stored value -> settings shape; non-string fields become "".
 * @param {any} raw
 * @returns {LlmSettings}
 */
export function normalizeLlmSettings(raw) {
  const obj = raw && typeof raw === 'object' ? raw : {};
  return { baseUrl: str(obj.baseUrl), apiKey: str(obj.apiKey), model: str(obj.model), prompts: normalizePrompts(obj) };
}

/** @param {unknown} v */
const str = (v) => (typeof v === 'string' ? v : '');

/**
 * The preconfigured prompts (the first one is preselected in the overlay).
 * Entries that are not objects or have neither name nor text are skipped; a
 * single `prompt` string (stored by nudgit 1.3.0) becomes one unnamed prompt.
 * @param {any} obj
 * @returns {LlmPrompt[]}
 */
export function normalizePrompts(obj) {
  if (!Array.isArray(obj.prompts)) return str(obj.prompt).trim() ? [{ name: '', text: obj.prompt.trim() }] : [];
  /** @type {LlmPrompt[]} */
  const prompts = [];
  for (const p of obj.prompts) {
    if (!p || typeof p !== 'object') continue;
    const name = str(p.name);
    const text = str(p.text);
    if (name || text) prompts.push({ name, text });
  }
  return prompts;
}

/**
 * What may leave the service worker: everything but the API key.
 * @param {LlmSettings} settings
 * @returns {PublicLlmSettings}
 */
export function publicLlmSettings(settings) {
  const { baseUrl, model, prompts, apiKey } = normalizeLlmSettings(settings);
  return { baseUrl, model, prompts, hasApiKey: apiKey !== '', configured: baseUrl !== '' && model !== '' };
}

/**
 * Trims, checks for an http(s) URL and strips trailing slashes. "" is allowed
 * (= not configured).
 * @param {unknown} input
 * @returns {{ ok: true, value: string } | { ok: false, error: string }}
 */
export function normalizeBaseUrl(input) {
  const value = typeof input === 'string' ? input.trim() : '';
  if (value === '') return { ok: true, value: '' };
  let url;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, error: 'Endpoint URL is not a valid URL' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, error: 'Endpoint URL must start with http:// or https://' };
  }
  if (url.username || url.password || url.search || url.hash) {
    // "/chat/completions" is appended to the path; credentials belong in the API key
    return { ok: false, error: 'Endpoint URL must not contain user:password@, ?query or #fragment' };
  }
  return { ok: true, value: value.replace(/\/+$/, '') };
}

/**
 * @param {string} baseUrl - normalized
 * @returns {string} e.g. "http://localhost:4000", "" if not a URL
 */
export function endpointOrigin(baseUrl) {
  try {
    return new URL(baseUrl).origin;
  } catch {
    return '';
  }
}

/**
 * Host permission pattern for the endpoint, as used with chrome.permissions.
 * @param {string} baseUrl
 * @returns {string} e.g. "http://localhost:4000/*", "" if not a URL
 */
export function originPattern(baseUrl) {
  const origin = endpointOrigin(baseUrl);
  return origin ? origin + '/*' : '';
}

/**
 * Applies the form input of the options page to the stored settings.
 * A non-empty apiKey replaces the stored one, removeKey clears it, otherwise
 * it is kept – except when the endpoint changed: a key is never sent to
 * another endpoint than the one it was entered for.
 * @param {LlmSettings} current
 * @param {{ baseUrl?: unknown, apiKey?: unknown, model?: unknown, prompts?: unknown, removeKey?: boolean }} input
 * @returns {{ ok: true, settings: LlmSettings, keyDropped: boolean } | { ok: false, field: string, index?: number, error: string }}
 */
export function mergeLlmSettings(current, input) {
  const stored = normalizeLlmSettings(current);
  const base = normalizeBaseUrl(input.baseUrl);
  if (!base.ok) return { ok: false, field: 'baseUrl', error: base.error };
  const model = typeof input.model === 'string' ? input.model.trim() : '';
  if (model.length > MAX_MODEL_LENGTH) return { ok: false, field: 'model', error: `Model must be at most ${MAX_MODEL_LENGTH} characters` };
  const rawPrompts = Array.isArray(input.prompts) ? input.prompts : [];
  if (rawPrompts.length > MAX_PROMPTS) return { ok: false, field: 'prompts', error: `At most ${MAX_PROMPTS} prompts` };
  /** @type {LlmPrompt[]} */
  const prompts = [];
  for (const [index, p] of rawPrompts.entries()) {
    const name = p && typeof p.name === 'string' ? p.name.trim() : '';
    const text = p && typeof p.text === 'string' ? p.text.trim() : '';
    if (name.length > MAX_PROMPT_NAME_LENGTH) return { ok: false, field: 'promptName', index, error: `Prompt name must be at most ${MAX_PROMPT_NAME_LENGTH} characters` };
    if (text.length > MAX_PROMPT_LENGTH) return { ok: false, field: 'prompt', index, error: `Prompt must be at most ${MAX_PROMPT_LENGTH} characters` };
    if (name || text) prompts.push({ name, text }); // blank rows are dropped
  }
  const newKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
  if (newKey.length > MAX_API_KEY_LENGTH) return { ok: false, field: 'apiKey', error: `API key must be at most ${MAX_API_KEY_LENGTH} characters` };

  const endpointChanged = base.value !== stored.baseUrl.trim().replace(/\/+$/, '');
  let apiKey = stored.apiKey;
  let keyDropped = false;
  if (newKey) apiKey = newKey;
  else if (input.removeKey) apiKey = '';
  else if (endpointChanged && apiKey) {
    apiKey = '';
    keyDropped = true;
  }
  return { ok: true, settings: { baseUrl: base.value, apiKey, model, prompts }, keyDropped };
}

/**
 * @param {string} baseUrl - normalized (no trailing slash)
 * @returns {string}
 */
export function chatCompletionsUrl(baseUrl) {
  const base = baseUrl.replace(/\/+$/, '');
  return base.endsWith('/chat/completions') ? base : base + '/chat/completions';
}

/**
 * @param {LlmSettings} settings
 * @param {string} text
 * @param {string} prompt - effective prompt; "" sends no system message
 * @returns {{ url: string, init: { method: string, headers: Record<string, string>, body: string } }}
 */
export function buildLlmRequest(settings, text, prompt) {
  /** @type {Record<string, string>} */
  const headers = { 'content-type': 'application/json', accept: 'text/event-stream, application/json' };
  if (settings.apiKey) headers.authorization = `Bearer ${settings.apiKey}`;
  const messages = [];
  if (prompt) messages.push({ role: 'system', content: prompt });
  messages.push({ role: 'user', content: text });
  return {
    url: chatCompletionsUrl(settings.baseUrl),
    // Streamed: Chrome stops a service worker whose fetch() response takes
    // more than 30 s to arrive, and a non-streamed completion only answers
    // once the model is done. With stream:true the headers arrive at once.
    init: { method: 'POST', headers, body: JSON.stringify({ model: settings.model, messages, stream: true }) },
  };
}

/**
 * Joins a streamed (server-sent events) chat completion: the content deltas
 * of choices[0], plus model/usage when sent.
 * @param {string} body - the raw event-stream body
 * @returns {{ ok: true, content: string, model?: string, usage?: object } | { ok: false, error: string }}
 */
export function parseEventStream(body) {
  let content = '';
  let sawChunk = false;
  /** @type {{ model?: string, usage?: object }} */
  const extra = {};
  for (const line of body.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') continue;
    let json;
    try {
      json = JSON.parse(data);
    } catch {
      continue; // not a JSON event
    }
    if (json && json.error) {
      const err = json.error;
      return { ok: false, error: `LLM request failed: ${typeof err === 'string' ? err : (err && err.message) || 'error event in stream'}` };
    }
    const choice = json && Array.isArray(json.choices) ? json.choices[0] : null;
    if (choice) sawChunk = true;
    const delta = choice && (choice.delta || choice.message);
    const part = delta && delta.content;
    if (typeof part === 'string') content += part;
    else if (Array.isArray(part)) content += part.map((p) => (typeof p === 'string' ? p : p && typeof p.text === 'string' ? p.text : '')).join('');
    if (json && typeof json.model === 'string') extra.model = json.model;
    if (json && json.usage && typeof json.usage === 'object') extra.usage = json.usage;
  }
  if (!sawChunk) return { ok: false, error: 'LLM request failed: response has no message content' };
  return { ok: true, content, ...extra };
}

/**
 * choices[0].message.content as a string; an array of content parts is
 * joined from its text parts.
 * @param {any} json
 * @returns {string|null} null if the response has no usable content
 */
export function extractContent(json) {
  const content = json && Array.isArray(json.choices) && json.choices[0] && json.choices[0].message && json.choices[0].message.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'string' ? part : part && typeof part.text === 'string' ? part.text : ''))
      .join('');
  }
  return null;
}

/**
 * @param {number} status
 * @param {string} body - raw response body
 * @returns {string}
 */
export function httpErrorMessage(status, body) {
  let detail = '';
  try {
    const json = JSON.parse(body);
    const err = json && json.error;
    if (err && typeof err.message === 'string') detail = err.message;
    else if (typeof err === 'string') detail = err;
  } catch {
    // not JSON
  }
  if (!detail) detail = String(body || '').slice(0, 500);
  return `LLM request failed: HTTP ${status}: ${detail}`;
}

/**
 * Replaces the key wherever an endpoint echoed it back.
 * @param {string} message
 * @param {string} apiKey
 */
function redact(message, apiKey) {
  return apiKey ? message.split(apiKey).join('***') : message;
}

/**
 * @param {any} api - the chrome namespace
 * @returns {Promise<LlmSettings>}
 */
export async function loadLlmSettings(api) {
  const data = await api.storage.local.get(LLM_STORAGE_KEY);
  return normalizeLlmSettings(data && data[LLM_STORAGE_KEY]);
}

/**
 * @param {any} api
 * @returns {Promise<{ ok: true, llm: PublicLlmSettings } | { ok: false, error: string }>}
 */
export async function getLlmSettings(api) {
  try {
    return { ok: true, llm: publicLlmSettings(await loadLlmSettings(api)) };
  } catch (err) {
    return { ok: false, error: errorMessage(err) };
  }
}

/**
 * @param {any} api
 * @returns {Promise<{ ok: true } | { ok: false, error: string }>}
 */
export async function openOptions(api) {
  try {
    await api.runtime.openOptionsPage();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: errorMessage(err) };
  }
}

/**
 * Sends `text` (plus the stored or given prompt) to the configured endpoint.
 * @param {any} api
 * @param {{ text?: unknown, prompt?: unknown }} message
 * @param {{ fetch?: typeof fetch, timeoutMs?: number, keepAliveMs?: number }} [deps]
 * @returns {Promise<{ ok: true, content: string, model?: string, usage?: object } | { ok: false, error: string, notConfigured?: true }>}
 */
export async function runLlm(api, message, deps = {}) {
  const fetchFn = deps.fetch || ((/** @type {any} */ url, /** @type {any} */ init) => fetch(url, init));
  const timeoutMs = deps.timeoutMs ?? LLM_TIMEOUT_MS;
  const text = message && message.text;
  if (typeof text !== 'string') return { ok: false, error: 'text must be a string' };
  if (text.trim() === '') return { ok: false, error: 'text is empty' };
  if (text.length > MAX_TEXT_LENGTH) return { ok: false, error: `text is too long (max ${MAX_TEXT_LENGTH} characters)` };

  let settings;
  try {
    settings = await loadLlmSettings(api);
  } catch (err) {
    return { ok: false, error: `could not read LLM settings: ${errorMessage(err)}` };
  }
  if (!publicLlmSettings(settings).configured) return { ok: false, notConfigured: true, error: NOT_CONFIGURED_ERROR };

  const origin = endpointOrigin(settings.baseUrl);
  if (!origin) return { ok: false, error: 'LLM endpoint URL is invalid. Open the nudgit extension options to fix it.' };
  const denied = `Permission to access ${origin} is not granted. Open the nudgit extension options and click Save again.`;
  try {
    if (!(await api.permissions.contains({ origins: [origin + '/*'] }))) return { ok: false, error: denied };
  } catch {
    return { ok: false, error: denied };
  }

  // the overlay sends the (possibly edited) prompt; without one, the first preconfigured prompt applies
  const prompt = (typeof message.prompt === 'string' ? message.prompt : settings.prompts[0]?.text ?? '').trim();
  const { url, init } = buildLlmRequest(settings, text, prompt);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const keepAlive = setInterval(() => {
    Promise.resolve()
      .then(() => api.runtime.getPlatformInfo())
      .catch(() => {});
  }, deps.keepAliveMs ?? KEEPALIVE_MS);
  try {
    const res = await fetchFn(url, { ...init, signal: controller.signal });
    const body = await res.text();
    if (!res.ok) return { ok: false, error: redact(httpErrorMessage(res.status, body), settings.apiKey) };
    const type = (res.headers && typeof res.headers.get === 'function' && res.headers.get('content-type')) || '';
    if (/text\/event-stream/i.test(type)) {
      const streamed = parseEventStream(body);
      return streamed.ok ? streamed : { ok: false, error: redact(streamed.error, settings.apiKey) };
    }
    // an endpoint that ignores stream:true answers with plain JSON
    let json;
    try {
      json = JSON.parse(body);
    } catch {
      return { ok: false, error: 'LLM request failed: response is not JSON' };
    }
    const content = extractContent(json);
    if (content === null) return { ok: false, error: 'LLM request failed: response has no message content' };
    /** @type {{ ok: true, content: string, model?: string, usage?: object }} */
    const out = { ok: true, content };
    if (typeof json.model === 'string') out.model = json.model;
    if (json.usage && typeof json.usage === 'object') out.usage = json.usage;
    return out;
  } catch (err) {
    if (controller.signal.aborted) return { ok: false, error: 'LLM request timed out' };
    return { ok: false, error: redact(`LLM request failed: ${errorMessage(err)}`, settings.apiKey) };
  } finally {
    clearTimeout(timer);
    clearInterval(keepAlive);
  }
}
