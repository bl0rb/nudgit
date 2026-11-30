// @ts-check
// Reverse proxy that sits between the browser and a target web app, injects the
// nudgit overlay script into HTML responses, and serves the overlay + export routes
// under the reserved /__uce/ prefix. Also serves a launcher page (GET /__uce/)
// so the target and output directory can be picked/changed at runtime, without
// a URL argument on the CLI ("launcher mode").

import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

import { injectScript, injectHeadScript } from './inject.js';
import { stripSecurityHeaders, rewriteLocation, rewriteSetCookie, rewriteFwdLocation } from './headers.js';
import { launcherHtml } from './launcher.js';
import { pickLang, messages } from './i18n.js';
import { defaultSettingsFile, loadSettings, saveSettings } from './settings.js';
import { chatCompletion } from './llm.js';

/** Launcher icons served under /__uce/static/ (whitelist → content type). */
const STATIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'static');
/** @type {Record<string, string>} */
const STATIC_FILES = {
  'favicon-32.png': 'image/png',
  'apple-touch-icon.png': 'image/png',
  'icon.svg': 'image/svg+xml',
};
import { pickDirectory as defaultPickDirectory, isSupported as isPickDirSupported } from './pick-dir.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const DEFAULT_OVERLAY_DIR = path.join(REPO_ROOT, 'src', 'overlay');
const MAX_EXPORT_BYTES = 5 * 1024 * 1024;
const MAX_JSON_BODY_BYTES = 64 * 1024;
/** Body limit for POST /__uce/llm (page text can be large). */
const MAX_LLM_BODY_BYTES = 1024 * 1024;
const MAX_LLM_TEXT_CHARS = 200000;
const MAX_MODEL_CHARS = 200;
const MAX_PROMPT_CHARS = 20000;
const MAX_PROMPTS = 20;
const MAX_PROMPT_NAME_CHARS = 100;
/** Body limit for POST /__uce/settings (up to MAX_PROMPTS prompts). */
const MAX_SETTINGS_BODY_BYTES = 2 * 1024 * 1024;
const MAX_API_KEY_CHARS = 4096;
const DEFAULT_LLM_TIMEOUT_MS = 120000;
const REACHABILITY_TIMEOUT_MS = 700;
const UPDATE_CHECK_TIMEOUT_MS = 4000;
const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
/** Path prefix for `/__uce/fwd/<scheme>/<host:port>/<path>` requests (see `resolveFwd`). */
const FWD_PREFIX = '/__uce/fwd/';
/** Matches a fwd pathname; groups: scheme, host(:port), rest-of-path (with leading slash, or undefined for root). */
const FWD_PATH_RE = /^\/__uce\/fwd\/(https?|wss?)\/([^/]+)(\/.*)?$/;

/**
 * Create the nudgit proxy server. The caller is responsible for calling `.listen(...)`.
 *
 * @param {{ target?: string, out?: string, overlayDir?: string, onQuit?: () => void, forwardHosts?: string[],
 *   settingsFile?: string, llmTimeoutMs?: number,
 *   pickDirectory?: (opts: { title?: string, startDir?: string }) => Promise<{path: string}|{cancelled: true}>,
 *   updateCheck?: false | (() => Promise<{current: string, latest: string, url: string, downloadUrl?: string}|null>) }} [options]
 *   `target` is the full target URL (e.g. http://localhost:8787/admin). When
 *   omitted, the proxy starts in launcher mode: every non-/__uce/ request
 *   redirects to the launcher page until a target is set via POST /__uce/target.
 *   `out` is the export file path (default: `<cwd>/ui-changes.md`).
 *   `overlayDir` is the directory the /__uce/ overlay modules are served from
 *   (default: `src/overlay` relative to this repo).
 *   `onQuit` is invoked (after the response is flushed) when POST /__uce/quit
 *   is called; the CLI wires this to close the server and exit the process.
 *   `pickDirectory` overrides the OS-native folder chooser used by POST
 *   /__uce/pick-dir (tests inject a fake so no real dialog opens). When
 *   provided, /__uce/state reports `canPickDir: true` unconditionally.
 *   `updateCheck`, when a function, is called once at creation (its promise
 *   is not awaited, so startup never blocks on it) and its result is served
 *   from GET /__uce/update. Omitted or `false` disables the check entirely
 *   (`/__uce/update` then always answers `{ update: null, checked: false }`).
 *   `forwardHosts` lists extra hostnames (e.g. a remote dev API) the fwd route
 *   may forward to, in addition to loopback hosts, the target's hostname and its site;
 *   the launcher can replace the list at runtime via POST /__uce/target.
 *   `settingsFile` is the persistent settings JSON (LLM endpoint for POST
 *   /__uce/llm; default: `defaultSettingsFile()` in the user's config dir). It is
 *   only read/written when a settings or LLM route is used.
 *   `llmTimeoutMs` caps each upstream LLM request (default 120 s).
 * @returns {import('http').Server}
 */
export function createProxy({
  target,
  out,
  overlayDir,
  onQuit,
  pickDirectory,
  updateCheck,
  forwardHosts = [],
  settingsFile,
  llmTimeoutMs = DEFAULT_LLM_TIMEOUT_MS,
} = {}) {
  /** @type {URL|null} */
  let currentTargetUrl = target ? new URL(target) : null;
  let currentOut = path.resolve(out || path.join(process.cwd(), 'ui-changes.md'));
  const resolvedOverlayDir = path.resolve(overlayDir || DEFAULT_OVERLAY_DIR);
  let extraFwdHosts = parseForwardHosts(forwardHosts);
  /** @type {{ ca?: string[] }} extra trusted CA certificates for https upstreams (set via the launcher) */
  let tlsOptions = {};
  const pickDirFn = pickDirectory || defaultPickDirectory;
  const canPickDir = pickDirectory ? true : isPickDirSupported();
  let pickDirBusy = false;
  const resolvedSettingsFile = path.resolve(settingsFile || defaultSettingsFile());
  /** Serializes settings read-modify-write cycles (concurrent POST /__uce/settings). */
  let settingsQueue = Promise.resolve();

  const updateCheckEnabled = typeof updateCheck === 'function';
  /** @type {Promise<{current: string, latest: string, url: string, downloadUrl?: string}|null>} */
  const updateCheckPromise = updateCheckEnabled
    ? Promise.resolve()
        .then(() => /** @type {() => Promise<any>} */ (updateCheck)())
        .then((info) => info || null)
        .catch(() => null)
    : Promise.resolve(null);

  const server = http.createServer((req, res) => {
    try {
      handleRequest(req, res);
    } catch {
      if (!res.headersSent) {
        send(res, 502, 'text/plain; charset=utf-8', messages(pickLang(req.headers['accept-language'])).gatewayError);
      }
    }
  });

  server.on('upgrade', (req, clientSocket, head) => {
    clientSocket.on('error', () => {});
    const parsedUrl = new URL(/** @type {string} */ (req.url), 'http://internal');
    if (parsedUrl.pathname.startsWith(FWD_PREFIX)) {
      try {
        handleFwdUpgrade(req, clientSocket, head, parsedUrl);
      } catch {
        clientSocket.destroy();
      }
      return;
    }
    if (!currentTargetUrl) {
      clientSocket.destroy();
      return;
    }
    try {
      handleUpgrade(req, clientSocket, head, currentTargetUrl);
    } catch {
      clientSocket.destroy();
    }
  });

  /** @type {any} */ (server).uce = {
    getTarget: () => (currentTargetUrl ? currentTargetUrl.href : null),
    setTarget: (/** @type {string} */ url) => {
      currentTargetUrl = new URL(url);
    },
    getOut: () => currentOut,
    setOut: (/** @type {string} */ p) => {
      currentOut = path.resolve(p);
    },
    getUpdateInfo: () => updateCheckPromise,
  };

  return server;

  /** @param {import('http').IncomingMessage} req @param {import('http').ServerResponse} res */
  function handleRequest(req, res) {
    const parsedUrl = new URL(/** @type {string} */ (req.url), 'http://internal');
    if (parsedUrl.pathname.startsWith('/__uce/')) {
      return handleUceRoute(req, res, parsedUrl);
    }
    if (!currentTargetUrl) {
      // browsers (Safari in particular) ask for /favicon.ico regardless of <link rel="icon">
      if (parsedUrl.pathname === '/favicon.ico') return serveStaticFile(req, res, 'favicon-32.png');
      res.writeHead(302, { location: '/__uce/' });
      res.end();
      return;
    }
    return proxyRequest(req, res, currentTargetUrl);
  }

  /**
   * @param {import('http').IncomingMessage} req
   * @param {import('http').ServerResponse} res
   * @param {URL} parsedUrl
   */
  function handleUceRoute(req, res, parsedUrl) {
    const proxyOrigin = `http://${req.headers.host}`;
    if (parsedUrl.pathname.startsWith(FWD_PREFIX)) {
      return handleFwd(req, res, parsedUrl, proxyOrigin);
    }
    if (parsedUrl.pathname === '/__uce/') {
      if (req.method === 'GET') {
        return send(res, 200, 'text/html; charset=utf-8', launcherHtml(currentState()));
      }
      return notFound(req, res);
    }
    if (parsedUrl.pathname === '/__uce/state') {
      if (req.method === 'GET') return sendJson(res, 200, currentState());
      return notFound(req, res);
    }
    if (parsedUrl.pathname === '/__uce/update') {
      if (req.method === 'GET') return handleUpdateCheck(res);
      return notFound(req, res);
    }
    if (parsedUrl.pathname === '/__uce/export') {
      if (req.method === 'GET') {
        if (req.headers['sec-fetch-site'] === 'cross-site') return forbidden(req, res);
        return handleExportGet(req, res);
      }
      if (req.method !== 'POST') return notFound(req, res);
      if (isCrossOriginPost(req, proxyOrigin)) return forbidden(req, res);
      return handleExport(req, res);
    }
    if ((parsedUrl.pathname === '/__uce/settings' || parsedUrl.pathname === '/__uce/llm') && !isDirectHost(req.headers.host)) {
      // DNS rebinding: another site's name resolved to this server must not
      // reach the stored LLM key/settings (its Origin would match its Host).
      return forbidden(req, res);
    }
    if (parsedUrl.pathname === '/__uce/settings') {
      if (req.method === 'GET') {
        if (req.headers['sec-fetch-site'] === 'cross-site') return forbidden(req, res);
        return sendJson(res, 200, publicSettings(loadSettings(resolvedSettingsFile)));
      }
      if (req.method !== 'POST') return notFound(req, res);
      if (isCrossOriginPost(req, proxyOrigin)) return forbidden(req, res);
      return handleSaveSettings(req, res);
    }
    if (parsedUrl.pathname === '/__uce/llm') {
      if (req.method !== 'POST') return notFound(req, res);
      if (isCrossOriginPost(req, proxyOrigin)) return forbidden(req, res);
      return handleLlm(req, res);
    }
    if (parsedUrl.pathname === '/__uce/target') {
      if (req.method !== 'POST') return notFound(req, res);
      if (isCrossOriginPost(req, proxyOrigin)) return forbidden(req, res);
      return handleSetTarget(req, res);
    }
    if (parsedUrl.pathname === '/__uce/forward-host') {
      if (req.method !== 'POST') return notFound(req, res);
      if (isCrossOriginPost(req, proxyOrigin)) return forbidden(req, res);
      return handleForwardHost(req, res);
    }
    if (parsedUrl.pathname === '/__uce/quit') {
      if (req.method !== 'POST') return notFound(req, res);
      if (isCrossOriginPost(req, proxyOrigin)) return forbidden(req, res);
      return handleQuit(req, res);
    }
    if (parsedUrl.pathname === '/__uce/pick-dir') {
      if (req.method !== 'POST') return notFound(req, res);
      if (isCrossOriginPost(req, proxyOrigin)) return forbidden(req, res);
      return handlePickDir(req, res);
    }
    if (req.method === 'GET' && parsedUrl.pathname.startsWith('/__uce/static/')) {
      return serveStaticFile(req, res, parsedUrl.pathname.slice('/__uce/static/'.length));
    }
    if (req.method === 'GET' && parsedUrl.pathname.endsWith('.js')) {
      const relPath =
        parsedUrl.pathname === '/__uce/overlay.js'
          ? 'index.js'
          : parsedUrl.pathname.slice('/__uce/'.length);
      return serveOverlayFile(req, res, relPath);
    }
    return notFound(req, res);
  }

  /** @returns {{ target: string|null, out: string, canPickDir: boolean }} */
  function currentState() {
    return { target: currentTargetUrl ? currentTargetUrl.href : null, out: currentOut, canPickDir, forwardHosts: extraFwdHosts };
  }

  /** @param {import('http').IncomingMessage} req @param {import('http').ServerResponse} res @param {string} relPath */
  function serveOverlayFile(req, res, relPath) {
    const resolved = path.resolve(resolvedOverlayDir, relPath);
    const root = resolvedOverlayDir + path.sep;
    if (!resolved.startsWith(root)) return notFound(req, res);
    fs.readFile(resolved, (err, data) => {
      if (err) return notFound(req, res);
      send(res, 200, 'text/javascript; charset=utf-8', data);
    });
  }

  /** @param {import('http').IncomingMessage} req @param {import('http').ServerResponse} res @param {string} name */
  function serveStaticFile(req, res, name) {
    const type = STATIC_FILES[name];
    if (!type) return notFound(req, res);
    fs.readFile(path.join(STATIC_DIR, name), (err, data) => {
      if (err) return notFound(req, res);
      res.writeHead(200, { 'content-type': type, 'content-length': String(data.length), 'cache-control': 'max-age=86400' });
      res.end(data);
    });
  }

  /** @param {import('http').IncomingMessage} req @param {import('http').ServerResponse} res */
  function handleExport(req, res) {
    const t = messages(pickLang(req.headers['accept-language']));
    /** @type {Buffer[]} */
    const chunks = [];
    let total = 0;
    let rejected = false;
    req.on('data', (chunk) => {
      if (rejected) return;
      total += chunk.length;
      if (total > MAX_EXPORT_BYTES) {
        rejected = true;
        send(res, 413, 'text/plain; charset=utf-8', t.exportTooLarge);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (rejected) return;
      const markdown = Buffer.concat(chunks).toString('utf-8');
      fs.writeFile(currentOut, markdown, 'utf-8', (err) => {
        if (err) return send(res, 500, 'text/plain; charset=utf-8', t.writeFailed);
        send(res, 200, 'application/json; charset=utf-8', JSON.stringify({ path: currentOut }));
      });
    });
    req.on('error', () => {});
  }

  /** Serves the current export file, or 404 when it doesn't exist yet. @param {import('http').IncomingMessage} req @param {import('http').ServerResponse} res */
  function handleExportGet(req, res) {
    fs.readFile(currentOut, (err, data) => {
      if (err) return notFound(req, res);
      send(res, 200, 'text/markdown; charset=utf-8', data);
    });
  }

  /** @param {import('http').IncomingMessage} req @param {import('http').ServerResponse} res */
  function handleSetTarget(req, res) {
    const t = messages(pickLang(req.headers['accept-language']));
    readJsonBody(req, (err, data) => {
      if (err) return sendJson(res, 400, { error: t.invalidRequest });
      const rawUrl = typeof data?.url === 'string' ? data.url.trim() : '';
      if (!rawUrl) return sendJson(res, 400, { error: t.missingUrl });

      const withScheme = SCHEME_RE.test(rawUrl) ? rawUrl : `http://${rawUrl}`;
      /** @type {URL} */
      let parsed;
      try {
        parsed = new URL(withScheme);
      } catch {
        return sendJson(res, 400, { error: t.invalidUrl(rawUrl) });
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return sendJson(res, 400, { error: t.unsupportedScheme });
      }

      const rawOutDir = typeof data?.outDir === 'string' ? data.outDir.trim() : '';
      const outDir = path.resolve(rawOutDir || path.dirname(currentOut));
      let stat;
      try {
        stat = fs.statSync(outDir);
      } catch {
        return sendJson(res, 400, { error: t.dirNotFound(outDir) });
      }
      if (!stat.isDirectory()) return sendJson(res, 400, { error: t.notADir(outDir) });
      const nextFwdHosts = data?.forwardHosts === undefined ? null : parseForwardHosts(data.forwardHosts);
      /** @type {{ ca?: string[] }|null} */
      let nextTlsOptions = null;
      if (typeof data?.caCerts === 'string') {
        const certs = data.caCerts.trim() ? parseCaCerts(data.caCerts) : [];
        if (!certs) return sendJson(res, 400, { error: t.invalidCaCert });
        nextTlsOptions = certs.length ? { ca: [...tls.rootCertificates, ...certs] } : {};
      }

      checkReachable(parsed, nextTlsOptions || tlsOptions, (reachable) => {
        currentTargetUrl = parsed;
        if (nextFwdHosts) extraFwdHosts = nextFwdHosts;
        if (nextTlsOptions) tlsOptions = nextTlsOptions;
        currentOut = path.join(outDir, 'ui-changes.md');
        const openPath = `${parsed.pathname}${parsed.search}${parsed.hash}` || '/';
        /** @type {{ ok: true, path: string, warning?: string }} */
        const body = { ok: true, path: openPath };
        if (!reachable) body.warning = t.targetMaybeUnreachable;
        sendJson(res, 200, body);
      });
    });
  }

  /**
   * Adds hosts to the forward list (the overlay's "Forward" button). Accepts a
   * hostname or URL (reduced to its hostname) and answers with the full list.
   * @param {import('http').IncomingMessage} req
   * @param {import('http').ServerResponse} res
   */
  function handleForwardHost(req, res) {
    const t = messages(pickLang(req.headers['accept-language']));
    readJsonBody(req, (err, data) => {
      const hosts = err ? [] : parseForwardHosts(data?.host);
      if (!hosts.length) return sendJson(res, 400, { error: t.invalidRequest });
      extraFwdHosts = [...extraFwdHosts, ...hosts.filter((h) => !extraFwdHosts.includes(h))];
      sendJson(res, 200, { ok: true, forwardHosts: extraFwdHosts });
    });
  }

  /**
   * Answers with the pending update-check result, waiting at most
   * UPDATE_CHECK_TIMEOUT_MS for it to settle (never rejects/throws).
   * @param {import('http').ServerResponse} res
   */
  function handleUpdateCheck(res) {
    if (!updateCheckEnabled) return sendJson(res, 200, { update: null, checked: false });
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      sendJson(res, 200, { update: null, checked: false });
    }, UPDATE_CHECK_TIMEOUT_MS);
    updateCheckPromise.then((info) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sendJson(res, 200, { update: info, checked: true });
    });
  }

  /**
   * Settings as served to the browser: never includes the API key itself.
   * @param {import('./settings.js').Settings} settings
   */
  function publicSettings(settings) {
    const { baseUrl, model, prompts, apiKey } = settings.llm;
    return {
      llm: { baseUrl, model, prompts, hasApiKey: apiKey !== '', configured: baseUrl !== '' && model !== '' },
      file: resolvedSettingsFile,
    };
  }

  /**
   * Updates the stored LLM settings. Absent fields keep their value. The API key
   * is dropped when the endpoint changes without a new key, so a key is never
   * sent to an endpoint other than the one it was entered for.
   * @param {import('http').IncomingMessage} req
   * @param {import('http').ServerResponse} res
   */
  function handleSaveSettings(req, res) {
    const t = messages(pickLang(req.headers['accept-language']));
    readJsonBody(req, (err, data) => {
      if (err && /** @type {any} */ (err).code === 'EBODYTOOLARGE') return sendJson(res, 413, { error: t.settingsPromptTooLong });
      const input = !err && data && typeof data.llm === 'object' && data.llm ? data.llm : null;
      if (!input) return sendJson(res, 400, { error: t.invalidRequest });
      for (const key of ['baseUrl', 'model', 'apiKey']) {
        if (input[key] !== undefined && typeof input[key] !== 'string') return sendJson(res, 400, { error: t.invalidRequest });
      }
      /** @type {string|undefined} */
      let baseUrl;
      if (input.baseUrl !== undefined) {
        baseUrl = input.baseUrl.trim();
        if (baseUrl) {
          let parsed;
          try {
            parsed = new URL(baseUrl);
          } catch {
            return sendJson(res, 400, { error: t.settingsInvalidBaseUrl });
          }
          if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            return sendJson(res, 400, { error: t.settingsInvalidBaseUrl });
          }
          // "/chat/completions" is appended to the path; credentials belong in the API key
          if (parsed.username || parsed.password || parsed.search || parsed.hash) {
            return sendJson(res, 400, { error: t.settingsInvalidBaseUrl });
          }
          baseUrl = baseUrl.replace(/\/+$/, '');
        }
      }
      const model = input.model === undefined ? undefined : input.model.trim();
      if (model !== undefined && model.length > MAX_MODEL_CHARS) return sendJson(res, 400, { error: t.settingsModelTooLong });
      /** @type {import('./settings.js').LlmPrompt[]|undefined} */
      let prompts;
      if (input.prompts !== undefined) {
        if (!Array.isArray(input.prompts) || input.prompts.length > MAX_PROMPTS) {
          return sendJson(res, 400, { error: Array.isArray(input.prompts) ? t.settingsTooManyPrompts : t.invalidRequest });
        }
        prompts = [];
        for (const p of input.prompts) {
          if (!p || typeof p !== 'object' || typeof p.name !== 'string' || typeof p.text !== 'string') {
            return sendJson(res, 400, { error: t.invalidRequest });
          }
          const name = p.name.trim();
          const text = p.text.trim();
          if (name.length > MAX_PROMPT_NAME_CHARS) return sendJson(res, 400, { error: t.settingsPromptNameTooLong });
          if (text.length > MAX_PROMPT_CHARS) return sendJson(res, 400, { error: t.settingsPromptTooLong });
          if (name || text) prompts.push({ name, text }); // blank rows are dropped
        }
      }
      const apiKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
      if (apiKey.length > MAX_API_KEY_CHARS) return sendJson(res, 400, { error: t.settingsApiKeyTooLong });

      settingsQueue = settingsQueue.then(async () => {
        const current = loadSettings(resolvedSettingsFile);
        const next = { ...current.llm };
        if (baseUrl !== undefined) next.baseUrl = baseUrl;
        if (model !== undefined) next.model = model;
        if (prompts !== undefined) next.prompts = prompts;
        if (apiKey) next.apiKey = apiKey;
        else if (input.clearApiKey === true || next.baseUrl !== current.llm.baseUrl) next.apiKey = '';
        const settings = { ...current, llm: next };
        try {
          await saveSettings(resolvedSettingsFile, settings);
        } catch {
          return sendJson(res, 500, { error: t.settingsWriteFailed });
        }
        sendJson(res, 200, publicSettings(settings));
      });
    }, MAX_SETTINGS_BODY_BYTES);
  }

  /**
   * Sends page text to the configured OpenAI-compatible endpoint and answers
   * with the completion. The API key stays server-side.
   * @param {import('http').IncomingMessage} req
   * @param {import('http').ServerResponse} res
   */
  function handleLlm(req, res) {
    const t = messages(pickLang(req.headers['accept-language']));
    readJsonBody(
      req,
      (err, data) => {
        if (err) {
          if (/** @type {any} */ (err).code === 'EBODYTOOLARGE') return sendJson(res, 413, { error: t.llmTextTooLong });
          return sendJson(res, 400, { error: t.invalidRequest });
        }
        const text = typeof data?.text === 'string' ? data.text.trim() : '';
        if (!text) return sendJson(res, 400, { error: t.llmNoText });
        if (text.length > MAX_LLM_TEXT_CHARS) return sendJson(res, 413, { error: t.llmTextTooLong });
        const { llm } = loadSettings(resolvedSettingsFile);
        if (!llm.baseUrl || !llm.model) return sendJson(res, 400, { error: t.llmNotConfigured, notConfigured: true });
        // the overlay sends the (possibly edited) prompt; without one, the first preconfigured prompt applies
        const prompt = (typeof data.prompt === 'string' ? data.prompt : llm.prompts[0]?.text ?? '').trim();
        chatCompletion({
          baseUrl: llm.baseUrl,
          apiKey: llm.apiKey,
          model: llm.model,
          prompt,
          text,
          tlsOptions,
          timeoutMs: llmTimeoutMs,
        }).then(
          (result) => sendJson(res, 200, { content: result.content, model: result.model, usage: result.usage }),
          (error) => {
            if (error && error.code === 'ETIMEDOUT') return sendJson(res, 504, { error: t.llmTimeout });
            sendJson(res, 502, { error: t.llmRequestFailed(error && error.message ? error.message : String(error)) });
          },
        );
      },
      MAX_LLM_BODY_BYTES,
    );
  }

  /** @param {import('http').IncomingMessage} req @param {import('http').ServerResponse} res */
  function handleQuit(req, res) {
    sendJson(res, 200, { ok: true });
    res.on('finish', () => {
      if (onQuit) onQuit();
    });
  }

  /** @param {import('http').IncomingMessage} req @param {import('http').ServerResponse} res */
  function handlePickDir(req, res) {
    const t = messages(pickLang(req.headers['accept-language']));
    if (pickDirBusy) return sendJson(res, 409, { error: t.pickDirBusy });
    pickDirBusy = true;
    readJsonBody(req, (err, data) => {
      if (err) {
        pickDirBusy = false;
        return sendJson(res, 400, { error: t.invalidRequest });
      }
      const startDir = typeof data?.startDir === 'string' ? data.startDir.trim() : '';
      Promise.resolve()
        .then(() => pickDirFn({ title: t.pickDirPrompt, startDir }))
        .then((result) => {
          pickDirBusy = false;
          if (!result || /** @type {any} */ (result).cancelled) return sendJson(res, 200, { cancelled: true });
          const chosen = /** @type {{path: string}} */ (result).path;
          let stat;
          try {
            stat = fs.statSync(chosen);
          } catch {
            return sendJson(res, 400, { error: t.dirNotFound(chosen) });
          }
          if (!stat.isDirectory()) return sendJson(res, 400, { error: t.notADir(chosen) });
          sendJson(res, 200, { path: chosen });
        })
        .catch((error) => {
          pickDirBusy = false;
          const msg = error && typeof error.message === 'string' && error.message ? error.message : t.pickDirFailed;
          sendJson(res, 500, { error: msg });
        });
    });
  }

  /**
   * @param {import('http').IncomingMessage} req
   * @param {import('http').ServerResponse} res
   * @param {URL} targetUrl
   */
  function proxyRequest(req, res, targetUrl) {
    const targetIsHttps = targetUrl.protocol === 'https:';
    const proxyOrigin = `http://${req.headers.host}`;
    const headers = { ...req.headers };
    headers.host = targetUrl.host;
    rewriteOriginReferer(headers, proxyOrigin, targetUrl.origin);
    if (isDocumentRequest(req.headers)) {
      // Never let the browser revalidate a cached page: a 304 would keep the old
      // injected net-shim tag (with its stale forward-host list, see below).
      delete headers['if-none-match'];
      delete headers['if-modified-since'];
    }

    const requestModule = targetIsHttps ? https : http;
    const proxyReq = requestModule.request(
      {
        hostname: targetUrl.hostname,
        port: targetUrl.port || (targetIsHttps ? 443 : 80),
        path: req.url,
        method: req.method,
        headers,
        ...tlsOptions,
      },
      (proxyRes) => handleProxyResponse(req, res, proxyRes, proxyOrigin, targetUrl),
    );

    proxyReq.on('error', () => {
      if (!res.headersSent) {
        send(res, 502, 'text/plain; charset=utf-8', messages(pickLang(req.headers['accept-language'])).gatewayError);
      } else {
        res.destroy();
      }
    });
    req.on('error', () => proxyReq.destroy());
    req.pipe(proxyReq);
  }

  /**
   * @param {import('http').IncomingMessage} req
   * @param {import('http').ServerResponse} res
   * @param {import('http').IncomingMessage} proxyRes
   * @param {string} proxyOrigin
   * @param {URL} targetUrl
   */
  function handleProxyResponse(req, res, proxyRes, proxyOrigin, targetUrl) {
    const headers = prepareResponseHeaders(proxyRes.headers, proxyOrigin, targetUrl);
    const contentType = String(headers['content-type'] || '').toLowerCase().split(';')[0].trim();
    const isHtml = contentType === 'text/html';
    const skipBody = req.method === 'HEAD' || proxyRes.statusCode === 204 || proxyRes.statusCode === 304;

    if (!isHtml || skipBody) {
      res.writeHead(/** @type {number} */ (proxyRes.statusCode), headers);
      proxyRes.pipe(res);
      return;
    }

    /** @type {Buffer[]} */
    const chunks = [];
    proxyRes.on('data', (chunk) => chunks.push(chunk));
    proxyRes.on('error', () => res.destroy());
    proxyRes.on('end', () => {
      const raw = Buffer.concat(chunks);
      let html;
      try {
        html = decompress(raw, proxyRes.headers['content-encoding']);
      } catch {
        // Could not decompress; forward the original bytes unmodified.
        res.writeHead(/** @type {number} */ (proxyRes.statusCode), proxyRes.headers);
        res.end(raw);
        return;
      }
      const fwdParam = extraFwdHosts.length ? `&fwd=${encodeURIComponent(extraFwdHosts.join(','))}` : '';
      const netShimTag = `<script src="/__uce/net-shim.js?target=${encodeURIComponent(targetUrl.href)}${fwdParam}"></script>`;
      const overlayTag = `<script type="module" src="/__uce/overlay.js?target=${encodeURIComponent(targetUrl.href)}"></script>`;
      let htmlStr = injectHeadScript(html.toString('utf-8'), netShimTag);
      htmlStr = injectScript(htmlStr, overlayTag);
      const body = Buffer.from(htmlStr, 'utf-8');
      delete headers['content-encoding'];
      delete headers['transfer-encoding'];
      // The injected shim tag embeds the current forward-host list, so the page must not be cached or revalidated.
      delete headers.etag;
      delete headers['last-modified'];
      headers['cache-control'] = 'no-store';
      headers['content-length'] = String(Buffer.byteLength(body));
      res.writeHead(/** @type {number} */ (proxyRes.statusCode), headers);
      res.end(body);
    });
  }

  /**
   * @param {import('http').IncomingHttpHeaders} rawHeaders
   * @param {string} proxyOrigin
   * @param {URL} targetUrl
   * @returns {import('http').OutgoingHttpHeaders}
   */
  function prepareResponseHeaders(rawHeaders, proxyOrigin, targetUrl) {
    const headers = /** @type {import('http').OutgoingHttpHeaders} */ ({ ...rawHeaders });
    stripSecurityHeaders(headers);
    if (headers.location) {
      const loc = Array.isArray(headers.location) ? headers.location[0] : headers.location;
      headers.location = rewriteLocation(String(loc), targetUrl.origin, proxyOrigin);
    }
    if (headers['set-cookie']) {
      const cookies = Array.isArray(headers['set-cookie']) ? headers['set-cookie'] : [String(headers['set-cookie'])];
      const targetIsHttps = targetUrl.protocol === 'https:';
      headers['set-cookie'] = cookies.map((c) => rewriteSetCookie(c, { targetIsHttps, proxyIsHttps: false }));
    }
    return headers;
  }

  /**
   * @param {import('http').IncomingMessage} req
   * @param {import('stream').Duplex} clientSocket
   * @param {Buffer} head
   * @param {URL} targetUrl
   */
  function handleUpgrade(req, clientSocket, head, targetUrl) {
    const targetIsHttps = targetUrl.protocol === 'https:';
    const proxyOrigin = `http://${req.headers.host}`;
    const headers = { ...req.headers };
    headers.host = targetUrl.host;
    rewriteOriginReferer(headers, proxyOrigin, targetUrl.origin);

    const requestModule = targetIsHttps ? https : http;
    const proxyReq = requestModule.request({
      hostname: targetUrl.hostname,
      port: targetUrl.port || (targetIsHttps ? 443 : 80),
      path: req.url,
      method: req.method,
      headers,
      ...tlsOptions,
    });

    proxyReq.on('upgrade', (proxyRes, targetSocket, targetHead) => {
      targetSocket.on('error', () => clientSocket.destroy());
      const statusLine = `HTTP/1.1 ${proxyRes.statusCode} ${proxyRes.statusMessage}\r\n`;
      const headerLines = Object.entries(proxyRes.headers)
        .flatMap(([k, v]) => (Array.isArray(v) ? v.map((vv) => `${k}: ${vv}`) : [`${k}: ${v}`]))
        .join('\r\n');
      clientSocket.write(statusLine + headerLines + '\r\n\r\n');
      if (targetHead && targetHead.length) targetSocket.unshift(targetHead);
      if (head && head.length) clientSocket.unshift(head);
      targetSocket.pipe(clientSocket);
      clientSocket.pipe(targetSocket);
    });
    proxyReq.on('error', () => clientSocket.destroy());
    proxyReq.end();
  }

  /**
   * Validate and resolve a `/__uce/fwd/<scheme>/<host:port>/<path>` pathname
   * against the current target. Only loopback hosts (localhost, *.localhost,
   * 127.0.0.0/8, ::1), a host matching the current target's hostname, a host
   * under the target's site (last two DNS labels, see `siteOf`) or one of
   * `forwardHosts` are allowed, so the proxy can't be used as an open relay to
   * arbitrary hosts.
   *
   * @param {string} pathname
   * @returns {{ ok: true, scheme: 'http'|'https'|'ws'|'wss', host: string, hostname: string, port: number,
   *   upstreamPath: string, isHttpsUpstream: boolean, upstreamOrigin: string, fwdPrefix: string } | { ok: false }}
   */
  function resolveFwd(pathname) {
    if (!currentTargetUrl) return { ok: false };
    const m = FWD_PATH_RE.exec(pathname);
    if (!m) return { ok: false };
    const scheme = /** @type {'http'|'https'|'ws'|'wss'} */ (m[1]);
    const host = m[2];
    const upstreamPath = m[3] || '/';
    /** @type {URL} */
    let hostUrl;
    try {
      hostUrl = new URL(`http://${host}`);
    } catch {
      return { ok: false };
    }
    const hostname = hostUrl.hostname;
    if (!isAllowedFwdHost(hostname, currentTargetUrl.hostname) && !extraFwdHosts.includes(hostname.toLowerCase())) {
      return { ok: false };
    }
    const isHttpsUpstream = scheme === 'https' || scheme === 'wss';
    const port = hostUrl.port ? Number(hostUrl.port) : isHttpsUpstream ? 443 : 80;
    return {
      ok: true,
      scheme,
      host,
      hostname,
      port,
      upstreamPath,
      isHttpsUpstream,
      upstreamOrigin: `${isHttpsUpstream ? 'https' : 'http'}://${host}`,
      fwdPrefix: `/__uce/fwd/${scheme}/${host}`,
    };
  }

  /**
   * Build the outgoing headers for a fwd request: same as the incoming
   * request's headers, but with `Host` set to the upstream host and
   * `Origin`/`Referer` rewritten to the main target's origin (what the
   * backend's CORS/CSRF checks expect), not the proxy origin the browser
   * actually sent the request from.
   *
   * @param {import('http').IncomingHttpHeaders} reqHeaders
   * @param {string} host
   * @param {string} proxyOrigin
   * @param {string} targetOrigin
   * @returns {import('http').OutgoingHttpHeaders}
   */
  function buildFwdRequestHeaders(reqHeaders, host, proxyOrigin, targetOrigin) {
    const headers = /** @type {import('http').OutgoingHttpHeaders} */ ({ ...reqHeaders });
    headers.host = host;
    if (typeof headers.origin === 'string') headers.origin = targetOrigin;
    if (typeof headers.referer === 'string' && headers.referer.startsWith(proxyOrigin)) {
      headers.referer = targetOrigin + headers.referer.slice(proxyOrigin.length);
    }
    return headers;
  }

  /**
   * Handle a `GET/POST/... /__uce/fwd/<scheme>/<host:port>/<path>` request:
   * forward it to the given local backend and stream the response back
   * unmodified except for security headers, Location and Set-Cookie (never
   * buffered, so SSE/chat streaming responses work).
   *
   * @param {import('http').IncomingMessage} req
   * @param {import('http').ServerResponse} res
   * @param {URL} parsedUrl
   * @param {string} proxyOrigin
   */
  function handleFwd(req, res, parsedUrl, proxyOrigin) {
    const t = messages(pickLang(req.headers['accept-language']));
    if (req.headers['sec-fetch-site'] === 'cross-site') return forbidden(req, res);
    const resolved = resolveFwd(parsedUrl.pathname);
    if (!resolved.ok) {
      const m = FWD_PATH_RE.exec(parsedUrl.pathname);
      return send(res, 403, 'text/plain; charset=utf-8', t.fwdHostNotAllowed(m ? m[2] : parsedUrl.pathname));
    }
    const { hostname, port, upstreamPath, isHttpsUpstream, upstreamOrigin, fwdPrefix } = resolved;
    const targetOrigin = /** @type {URL} */ (currentTargetUrl).origin;
    const headers = buildFwdRequestHeaders(req.headers, resolved.host, proxyOrigin, targetOrigin);

    const requestModule = isHttpsUpstream ? https : http;
    const proxyReq = requestModule.request(
      {
        hostname,
        port,
        path: upstreamPath + parsedUrl.search,
        method: req.method,
        headers,
        ...tlsOptions,
      },
      (proxyRes) => {
        const respHeaders = /** @type {import('http').OutgoingHttpHeaders} */ ({ ...proxyRes.headers });
        stripSecurityHeaders(respHeaders);
        if (respHeaders.location) {
          const loc = Array.isArray(respHeaders.location) ? respHeaders.location[0] : respHeaders.location;
          respHeaders.location = rewriteFwdLocation(String(loc), upstreamOrigin, targetOrigin, proxyOrigin, fwdPrefix);
        }
        if (respHeaders['set-cookie']) {
          const cookies = Array.isArray(respHeaders['set-cookie'])
            ? respHeaders['set-cookie']
            : [String(respHeaders['set-cookie'])];
          respHeaders['set-cookie'] = cookies.map((c) =>
            rewriteSetCookie(c, { targetIsHttps: isHttpsUpstream, proxyIsHttps: false, pathPrefix: fwdPrefix }),
          );
        }
        res.writeHead(/** @type {number} */ (proxyRes.statusCode), respHeaders);
        proxyRes.on('error', () => res.destroy());
        proxyRes.pipe(res);
      },
    );
    proxyReq.on('error', () => {
      if (!res.headersSent) {
        send(res, 502, 'text/plain; charset=utf-8', t.gatewayError);
      } else {
        res.destroy();
      }
    });
    req.on('error', () => proxyReq.destroy());
    req.pipe(proxyReq);
  }

  /**
   * Handle a WebSocket upgrade on a `/__uce/fwd/ws(s)/<host:port>/<path>` URL:
   * same host allow-list and Origin/Referer rewriting as `handleFwd`, then
   * pipe the raw sockets together once the upstream accepts the upgrade.
   *
   * @param {import('http').IncomingMessage} req
   * @param {import('stream').Duplex} clientSocket
   * @param {Buffer} head
   * @param {URL} parsedUrl
   */
  function handleFwdUpgrade(req, clientSocket, head, parsedUrl) {
    const reject = () => {
      try {
        clientSocket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      } catch {
        // socket may already be gone; destroy() below covers it
      }
      clientSocket.destroy();
    };
    if (req.headers['sec-fetch-site'] === 'cross-site') return reject();
    const resolved = resolveFwd(parsedUrl.pathname);
    if (!resolved.ok) return reject();
    const { hostname, port, upstreamPath, isHttpsUpstream } = resolved;
    const proxyOrigin = `http://${req.headers.host}`;
    const targetOrigin = /** @type {URL} */ (currentTargetUrl).origin;
    const headers = buildFwdRequestHeaders(req.headers, resolved.host, proxyOrigin, targetOrigin);

    const requestModule = isHttpsUpstream ? https : http;
    const proxyReq = requestModule.request({
      hostname,
      port,
      path: upstreamPath + parsedUrl.search,
      method: req.method,
      headers,
      ...tlsOptions,
    });

    proxyReq.on('upgrade', (proxyRes, targetSocket, targetHead) => {
      targetSocket.on('error', () => clientSocket.destroy());
      const statusLine = `HTTP/1.1 ${proxyRes.statusCode} ${proxyRes.statusMessage}\r\n`;
      const headerLines = Object.entries(proxyRes.headers)
        .flatMap(([k, v]) => (Array.isArray(v) ? v.map((vv) => `${k}: ${vv}`) : [`${k}: ${v}`]))
        .join('\r\n');
      clientSocket.write(statusLine + headerLines + '\r\n\r\n');
      if (targetHead && targetHead.length) targetSocket.unshift(targetHead);
      if (head && head.length) clientSocket.unshift(head);
      targetSocket.pipe(clientSocket);
      clientSocket.pipe(targetSocket);
    });
    proxyReq.on('error', () => clientSocket.destroy());
    proxyReq.end();
  }
}

/**
 * Whether a request's Host header names this server directly: a loopback name
 * or any IP literal (only DNS names can be rebound to it).
 * @param {string|undefined} hostHeader
 * @returns {boolean}
 */
function isDirectHost(hostHeader) {
  if (typeof hostHeader !== 'string' || !hostHeader) return false;
  let hostname;
  try {
    hostname = new URL(`http://${hostHeader}`).hostname.replace(/^\[|\]$/g, '');
  } catch {
    return false;
  }
  return isLoopbackHost(hostname) || net.isIP(hostname) !== 0;
}

/**
 * @param {string} hostname
 * @returns {boolean}
 */
function isLoopbackHost(hostname) {
  const h = hostname.toLowerCase();
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  if (h === '::1') return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (m) return Number(m[1]) === 127;
  return false;
}

/**
 * Normalize `--forward-host` / launcher input to lowercase hostnames: accepts
 * an array and/or comma- or whitespace-separated strings; full URLs (e.g.
 * copied from a console error) are reduced to their hostname.
 *
 * @param {unknown} value
 * @returns {string[]}
 */
function parseForwardHosts(value) {
  /** @type {string[]} */
  const hosts = [];
  for (const item of Array.isArray(value) ? value : [value]) {
    if (typeof item !== 'string') continue;
    for (const part of item.split(/[\s,]+/)) {
      if (!part) continue;
      try {
        const hostname = new URL(SCHEME_RE.test(part) ? part : `http://${part}`).hostname.toLowerCase();
        if (hostname && !hosts.includes(hostname)) hosts.push(hostname);
      } catch {
        // not a valid host; ignore it
      }
    }
  }
  return hosts;
}

/**
 * Split PEM text into its certificates and check that each parses as X.509.
 *
 * @param {string} pem
 * @returns {string[]|null} the certificates, or null if there are none or one is invalid
 */
function parseCaCerts(pem) {
  const certs = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g);
  if (!certs) return null;
  try {
    for (const cert of certs) new crypto.X509Certificate(cert);
  } catch {
    return null;
  }
  return certs;
}

/**
 * @param {string} hostname
 * @param {string} targetHostname
 * @returns {boolean}
 */
function isAllowedFwdHost(hostname, targetHostname) {
  const h = hostname.toLowerCase();
  const site = siteOf(targetHostname);
  return isLoopbackHost(h) || h === targetHostname.toLowerCase() || (!!site && (h === site || h.endsWith(`.${site}`)));
}

/**
 * The "site" of a hostname for the automatic same-site forwarding: its last two
 * DNS labels (`paddledoc-dev.stg.eks.aws.hanse-merkur.de` -> `hanse-merkur.de`).
 * `null` for loopback hosts, IP addresses and single-label names. Known
 * limitation: for two-part public suffixes (`co.uk`, `com.au`, ...) this yields
 * the suffix itself, so every host under it would count as same-site.
 *
 * @param {string} hostname
 * @returns {string|null}
 */
export function siteOf(hostname) {
  const h = hostname.toLowerCase().replace(/\.$/, '');
  if (!h || isLoopbackHost(h) || h.includes(':') || h.startsWith('[') || /^[0-9.]+$/.test(h)) return null;
  const labels = h.split('.');
  return labels.length < 2 ? null : labels.slice(-2).join('.');
}

/**
 * Whether a request is a page (document) navigation: `Sec-Fetch-Dest: document`
 * or an `Accept` header asking for HTML.
 * @param {import('http').IncomingHttpHeaders} headers
 * @returns {boolean}
 */
function isDocumentRequest(headers) {
  return headers['sec-fetch-dest'] === 'document' || String(headers.accept || '').toLowerCase().includes('text/html');
}

/**
 * @param {import('http').IncomingMessage} req
 * @param {string} proxyOrigin
 * @returns {boolean}
 */
function isCrossOriginPost(req, proxyOrigin) {
  const origin = req.headers.origin;
  if (typeof origin === 'string' && origin !== proxyOrigin) return true;
  const secFetchSite = req.headers['sec-fetch-site'];
  if (secFetchSite === 'cross-site') return true;
  return false;
}

/** @param {import('http').IncomingMessage} req @param {import('http').ServerResponse} res */
function forbidden(req, res) {
  send(res, 403, 'text/plain; charset=utf-8', messages(pickLang(req.headers['accept-language'])).crossOriginError);
}

/**
 * @param {import('http').IncomingMessage} req
 * @param {(err: Error|null, data?: any) => void} cb
 * @param {number} [maxBytes] body size limit; exceeding it yields an error with code 'EBODYTOOLARGE'
 */
function readJsonBody(req, cb, maxBytes = MAX_JSON_BODY_BYTES) {
  /** @type {Buffer[]} */
  const chunks = [];
  let total = 0;
  let rejected = false;
  req.on('data', (chunk) => {
    if (rejected) return;
    total += chunk.length;
    if (total > maxBytes) {
      rejected = true;
      cb(Object.assign(new Error('body too large'), { code: 'EBODYTOOLARGE' }));
      req.destroy();
      return;
    }
    chunks.push(chunk);
  });
  req.on('end', () => {
    if (rejected) return;
    try {
      const raw = Buffer.concat(chunks).toString('utf-8');
      cb(null, raw ? JSON.parse(raw) : {});
    } catch (err) {
      cb(/** @type {Error} */ (err));
    }
  });
  req.on('error', () => {});
}

/**
 * Best-effort reachability check with a short timeout; never rejects, only
 * reports true/false via the callback (used for a warning, not a hard failure).
 * @param {URL} url
 * @param {{ ca?: string[] }} tlsOptions
 * @param {(reachable: boolean) => void} cb
 */
function checkReachable(url, tlsOptions, cb) {
  const mod = url.protocol === 'https:' ? https : http;
  let done = false;
  /** @param {boolean} ok */
  const finish = (ok) => {
    if (done) return;
    done = true;
    cb(ok);
  };
  try {
    const reqCheck = mod.request(
      {
        hostname: url.hostname,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: '/',
        method: 'HEAD',
        timeout: REACHABILITY_TIMEOUT_MS,
        ...tlsOptions,
      },
      (r) => {
        r.resume();
        finish(true);
      },
    );
    reqCheck.on('timeout', () => {
      reqCheck.destroy();
      finish(false);
    });
    reqCheck.on('error', () => finish(false));
    reqCheck.end();
  } catch {
    finish(false);
  }
}

/**
 * @param {import('http').OutgoingHttpHeaders} headers
 * @param {string} proxyOrigin
 * @param {string} targetOrigin
 */
function rewriteOriginReferer(headers, proxyOrigin, targetOrigin) {
  if (typeof headers.origin === 'string' && headers.origin === proxyOrigin) {
    headers.origin = targetOrigin;
  }
  if (typeof headers.referer === 'string' && headers.referer.startsWith(proxyOrigin)) {
    headers.referer = targetOrigin + headers.referer.slice(proxyOrigin.length);
  }
}

/**
 * @param {Buffer} buffer
 * @param {string | string[] | undefined} encoding
 * @returns {Buffer}
 */
function decompress(buffer, encoding) {
  const enc = String(Array.isArray(encoding) ? encoding[0] : encoding || '').toLowerCase();
  switch (enc) {
    case 'gzip':
      return zlib.gunzipSync(buffer);
    case 'deflate':
      return zlib.inflateSync(buffer);
    case 'br':
      return zlib.brotliDecompressSync(buffer);
    default:
      return buffer;
  }
}

/**
 * @param {import('http').ServerResponse} res
 * @param {number} statusCode
 * @param {string} contentType
 * @param {string | Buffer} body
 */
function send(res, statusCode, contentType, body) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf-8');
  res.writeHead(statusCode, { 'content-type': contentType, 'content-length': String(buf.length) });
  res.end(buf);
}

/**
 * @param {import('http').ServerResponse} res
 * @param {number} statusCode
 * @param {object} obj
 */
function sendJson(res, statusCode, obj) {
  send(res, statusCode, 'application/json; charset=utf-8', JSON.stringify(obj));
}

/** @param {import('http').IncomingMessage} req @param {import('http').ServerResponse} res */
function notFound(req, res) {
  send(res, 404, 'text/plain; charset=utf-8', messages(pickLang(req.headers['accept-language'])).notFound);
}
