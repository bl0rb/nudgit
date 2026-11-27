// @ts-check
// Minimal client for an OpenAI-compatible chat completions endpoint (e.g.
// LiteLLM, OpenAI, Ollama's /v1). Uses node:http/https instead of fetch so the
// proxy's extra trusted CA certificates (tlsOptions) apply.

import http from 'node:http';
import https from 'node:https';

const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;

/**
 * Error thrown by `chatCompletion`. `status` is set for upstream HTTP errors,
 * `code` for transport errors ('ETIMEDOUT' on timeout). `message` never
 * contains the API key.
 * @typedef {Error & { status?: number, code?: string }} LlmError
 */

/**
 * @param {string} message
 * @param {{ status?: number, code?: string }} [props]
 * @returns {LlmError}
 */
function llmError(message, props = {}) {
  const err = /** @type {LlmError} */ (new Error(message));
  if (props.status !== undefined) err.status = props.status;
  if (props.code !== undefined) err.code = props.code;
  return err;
}

/**
 * Chat completions URL for a base URL: used as-is when it already ends in
 * `/chat/completions`, otherwise that path is appended.
 * @param {string} baseUrl
 * @returns {string}
 */
export function completionsUrl(baseUrl) {
  const base = baseUrl.replace(/\/+$/, '');
  return /\/chat\/completions$/.test(base) ? base : `${base}/chat/completions`;
}

/**
 * Extract the assistant text from a chat completion response.
 * @param {any} json
 * @returns {string|null} null when the response has no choices[0].message
 */
function extractContent(json) {
  const message = json && Array.isArray(json.choices) && json.choices[0] ? json.choices[0].message : null;
  if (!message || typeof message !== 'object') return null;
  const content = message.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'string' ? part : part && typeof part.text === 'string' ? part.text : ''))
      .join('');
  }
  return '';
}

/**
 * Best-effort error details from an upstream error response body.
 * @param {string} body
 * @returns {string}
 */
function upstreamMessage(body) {
  try {
    const json = JSON.parse(body);
    const err = json && json.error;
    if (err && typeof err.message === 'string' && err.message) return err.message;
    if (typeof err === 'string' && err) return err;
    if (json && typeof json.message === 'string' && json.message) return json.message;
  } catch {
    // not JSON: fall through to the raw body
  }
  return body.trim().slice(0, 500);
}

/**
 * Send `text` (as the user message, with `prompt` as the system message when
 * non-empty) to an OpenAI-compatible chat completions endpoint.
 *
 * @param {{ baseUrl: string, apiKey?: string, model: string, prompt?: string, text: string,
 *   tlsOptions?: { ca?: string[] }, timeoutMs?: number }} options
 * @returns {Promise<{ content: string, model: string, usage: any }>}
 * @throws {LlmError}
 */
export async function chatCompletion({ baseUrl, apiKey = '', model, prompt = '', text, tlsOptions = {}, timeoutMs = 120000 }) {
  /** @param {string} s */
  const scrub = (s) => (apiKey ? s.split(apiKey).join('***') : s);

  let url;
  try {
    url = new URL(completionsUrl(baseUrl));
  } catch {
    throw llmError('invalid endpoint URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw llmError('unsupported endpoint URL scheme');

  /** @type {{ role: string, content: string }[]} */
  const messages = [];
  if (prompt) messages.push({ role: 'system', content: prompt });
  messages.push({ role: 'user', content: text });
  const payload = Buffer.from(JSON.stringify({ model, messages, stream: false }), 'utf-8');

  /** @type {Record<string, string>} */
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json',
    'content-length': String(payload.length),
  };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;

  const isHttps = url.protocol === 'https:';
  const mod = isHttps ? https : http;

  /** @type {{ status: number, body: string }} */
  const result = await new Promise((resolve, reject) => {
    let done = false;
    /** @param {LlmError|null} err @param {{ status: number, body: string }} [value] */
    const finish = (err, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(/** @type {{ status: number, body: string }} */ (value));
    };
    const upstream = mod.request(
      {
        protocol: url.protocol,
        hostname: url.hostname.replace(/^\[|\]$/g, ''), // IPv6 literal without brackets
        port: url.port || (isHttps ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method: 'POST',
        headers,
        ...(isHttps ? tlsOptions : {}),
      },
      (res) => {
        /** @type {Buffer[]} */
        const chunks = [];
        let total = 0;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total > MAX_RESPONSE_BYTES) {
            finish(llmError('response too large'));
            upstream.destroy();
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => finish(null, { status: res.statusCode || 0, body: Buffer.concat(chunks).toString('utf-8') }));
        res.on('error', (e) => finish(llmError(scrub(e.message || 'response error'), { code: /** @type {any} */ (e).code })));
      },
    );
    const timer = setTimeout(() => {
      finish(llmError(`timed out after ${timeoutMs} ms`, { code: 'ETIMEDOUT' }));
      upstream.destroy();
    }, timeoutMs);
    upstream.on('error', (e) => finish(llmError(scrub(e.message || 'request failed'), { code: /** @type {any} */ (e).code })));
    upstream.end(payload);
  });

  if (result.status < 200 || result.status >= 300) {
    throw llmError(scrub(`HTTP ${result.status}: ${upstreamMessage(result.body)}`), { status: result.status });
  }
  let json;
  try {
    json = JSON.parse(result.body);
  } catch {
    throw llmError('invalid JSON response');
  }
  const content = extractContent(json);
  if (content === null) throw llmError(scrub(`unexpected response: ${upstreamMessage(result.body)}`));
  return { content, model: typeof json.model === 'string' && json.model ? json.model : model, usage: json.usage ?? null };
}
