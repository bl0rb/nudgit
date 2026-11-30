// @ts-check
// Launcher mode: no target at startup, GET /__uce/ launcher page, POST
// /__uce/target to set target+out at runtime, POST /__uce/quit, /__uce/state,
// and the cross-origin POST guard shared by /__uce/target, /__uce/export and
// /__uce/quit.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { JSDOM } from 'jsdom';

import { createProxy } from '../src/proxy/server.js';
import { launcherHtml } from '../src/proxy/launcher.js';
import { APPLESCRIPT } from '../src/proxy/pick-dir.js';

/** @returns {Promise<import('http').Server>} */
function startTargetServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><head><title>T</title></head><body><p>Ziel-App</p></body></html>');
    });
    server.listen(0, () => resolve(server));
  });
}

/**
 * @param {number} port
 * @param {{ path?: string, method?: string, headers?: Record<string, string>, body?: string }} [options]
 */
function request(port, options = {}) {
  return new Promise((resolve, reject) => {
    const headers = { ...(options.headers || {}) };
    if (options.body !== undefined && headers['content-length'] === undefined) {
      headers['content-length'] = String(Buffer.byteLength(options.body));
    }
    const req = http.request(
      { hostname: 'localhost', port, path: options.path || '/', method: options.method || 'GET', headers },
      (res) => {
        /** @type {Buffer[]} */
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ statusCode: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

const targetServer = await startTargetServer();
const targetAddress = targetServer.address();
const targetPort = typeof targetAddress === 'object' && targetAddress ? targetAddress.port : 0;
const targetOrigin = `http://localhost:${targetPort}`;

const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'uce-launcher-test-'));
const overlayDir = path.join(tmpDir, 'overlay');
await fsp.mkdir(overlayDir, { recursive: true });
await fsp.writeFile(path.join(overlayDir, 'index.js'), '// fake overlay\nexport const marker = "overlay";\n');
const outDir = path.join(tmpDir, 'out');
await fsp.mkdir(outDir, { recursive: true });
const outFile = path.join(outDir, 'ui-changes.md');

let settingsFileCount = 0;
let quitCalls = 0;
const proxy = createProxy({
  out: outFile,
  overlayDir,
  settingsFile: path.join(tmpDir, `settings-${++settingsFileCount}.json`),
  updateCheck: false,
  onQuit: () => {
    quitCalls++;
  },
});
await new Promise((resolve) => proxy.listen(0, resolve));
const proxyAddress = proxy.address();
const proxyPort = typeof proxyAddress === 'object' && proxyAddress ? proxyAddress.port : 0;

// A second proxy instance with an injected fake picker, so pick-dir tests
// never open a real OS dialog. `fakePicker.impl` is reassigned per test.
/** @type {{ impl: (opts: { title?: string, startDir?: string }) => Promise<any> }} */
const fakePicker = { impl: async () => ({ cancelled: true }) };
const pickerProxy = createProxy({
  out: path.join(tmpDir, 'picker-ui-changes.md'),
  overlayDir,
  settingsFile: path.join(tmpDir, `settings-${++settingsFileCount}.json`),
  updateCheck: false,
  pickDirectory: (opts) => fakePicker.impl(opts),
});
await new Promise((resolve) => pickerProxy.listen(0, resolve));
const pickerAddress = pickerProxy.address();
const pickerPort = typeof pickerAddress === 'object' && pickerAddress ? pickerAddress.port : 0;

// Two more proxy instances with an injected update checker, so /__uce/update
// tests never hit the real GitHub API.
const updateInfoFixture = {
  current: '1.0.1',
  latest: '1.0.2',
  url: 'https://github.com/bl0rb/nudgit/releases/tag/v1.0.2',
};
const updateProxy = createProxy({
  out: path.join(tmpDir, 'update-ui-changes.md'),
  overlayDir,
  settingsFile: path.join(tmpDir, `settings-${++settingsFileCount}.json`),
  updateCheck: () => Promise.resolve(updateInfoFixture),
});
await new Promise((resolve) => updateProxy.listen(0, resolve));
const updateAddress = updateProxy.address();
const updatePort = typeof updateAddress === 'object' && updateAddress ? updateAddress.port : 0;

const noUpdateProxy = createProxy({
  out: path.join(tmpDir, 'no-update-ui-changes.md'),
  overlayDir,
  settingsFile: path.join(tmpDir, `settings-${++settingsFileCount}.json`),
  updateCheck: () => Promise.resolve(null),
});
await new Promise((resolve) => noUpdateProxy.listen(0, resolve));
const noUpdateAddress = noUpdateProxy.address();
const noUpdatePort = typeof noUpdateAddress === 'object' && noUpdateAddress ? noUpdateAddress.port : 0;

after(async () => {
  await new Promise((resolve) => proxy.close(resolve));
  await new Promise((resolve) => pickerProxy.close(resolve));
  await new Promise((resolve) => updateProxy.close(resolve));
  await new Promise((resolve) => noUpdateProxy.close(resolve));
  await new Promise((resolve) => targetServer.close(resolve));
  await fsp.rm(tmpDir, { recursive: true, force: true });
});

test('without a target, any non-/__uce/ request redirects (302) to /__uce/', async () => {
  const res = await request(proxyPort, { path: '/admin' });
  assert.equal(res.statusCode, 302);
  assert.equal(res.headers.location, '/__uce/');
});

test('GET /__uce/ serves the bilingual launcher page (en default, de embedded for the toggle)', async () => {
  const res = await request(proxyPort, { path: '/__uce/' });
  assert.equal(res.statusCode, 200);
  assert.match(String(res.headers['content-type']), /text\/html/);
  const html = res.body.toString('utf-8');
  assert.match(html, /<html lang="en">/);
  assert.match(html, /nudgit/);
  assert.match(html, /Open/);
  assert.match(html, /Quit/);
  assert.match(html, /Öffnen/);
  assert.match(html, /Beenden/);
  assert.match(html, /id="uce-lang-en"/);
  assert.match(html, /id="uce-lang-de"/);
  assert.match(html, /uce-lang/);
  assert.match(html, /localhost:3000\/admin/);
  assert.match(html, /id="uce-update-banner"/);
  assert.match(html, /View release/);
  assert.match(html, /Release ansehen/);
  assert.match(html, /Download macOS app/);
  assert.match(html, /macOS-App laden/);
});

test('GET /__uce/state reports no target initially', async () => {
  const res = await request(proxyPort, { path: '/__uce/state' });
  assert.equal(res.statusCode, 200);
  const data = JSON.parse(res.body.toString('utf-8'));
  assert.equal(data.target, null);
  assert.equal(data.out, outFile);
});

test('POST /__uce/target rejects an empty URL with 400', async () => {
  const res = await request(proxyPort, {
    path: '/__uce/target',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: '   ' }),
  });
  assert.equal(res.statusCode, 400);
});

test('POST /__uce/target rejects an unsupported protocol with 400', async () => {
  const res = await request(proxyPort, {
    path: '/__uce/target',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: 'ftp://example.com' }),
  });
  assert.equal(res.statusCode, 400);
});

test('POST /__uce/target rejects a missing output directory with 400', async () => {
  const res = await request(proxyPort, {
    path: '/__uce/target',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: targetOrigin, outDir: path.join(tmpDir, 'does-not-exist') }),
  });
  assert.equal(res.statusCode, 400);
});

test('POST /__uce/target rejects a cross-origin Origin header with 403', async () => {
  const res = await request(proxyPort, {
    path: '/__uce/target',
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'http://evil.example' },
    body: JSON.stringify({ url: targetOrigin }),
  });
  assert.equal(res.statusCode, 403);
});

test('POST /__uce/export rejects a cross-origin Origin header with 403', async () => {
  const res = await request(proxyPort, {
    path: '/__uce/export',
    method: 'POST',
    headers: { 'content-type': 'text/markdown', origin: 'http://evil.example' },
    body: '# test',
  });
  assert.equal(res.statusCode, 403);
});

test('POST /__uce/export rejects Sec-Fetch-Site: cross-site with 403', async () => {
  const res = await request(proxyPort, {
    path: '/__uce/export',
    method: 'POST',
    headers: { 'content-type': 'text/markdown', 'sec-fetch-site': 'cross-site' },
    body: '# test',
  });
  assert.equal(res.statusCode, 403);
});

test('POST /__uce/target accepts a schemeless URL, sets target+out, and subsequent requests are proxied + injected with the new target', async () => {
  const res = await request(proxyPort, {
    path: '/__uce/target',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: `localhost:${targetPort}/foo`, outDir }),
  });
  assert.equal(res.statusCode, 200);
  const data = JSON.parse(res.body.toString('utf-8'));
  assert.equal(data.ok, true);
  assert.equal(data.path, '/foo');

  const stateRes = await request(proxyPort, { path: '/__uce/state' });
  const state = JSON.parse(stateRes.body.toString('utf-8'));
  assert.equal(state.target, `${targetOrigin}/foo`);
  assert.equal(state.out, outFile);

  const pageRes = await request(proxyPort, { path: '/foo' });
  assert.equal(pageRes.statusCode, 200);
  const html = pageRes.body.toString('utf-8');
  assert.match(html, /<script type="module" src="\/__uce\/overlay\.js\?target=/);
  assert.match(html, /Ziel-App/);
  const tagMatch = html.match(/target=([^"]+)/);
  assert.ok(tagMatch);
  assert.equal(decodeURIComponent(tagMatch[1]), `${targetOrigin}/foo`);
});

test('POST /__uce/target with forwardHosts replaces the forward list (URLs reduced to hostnames) and passes it to the net shim', async () => {
  const res = await request(proxyPort, {
    path: '/__uce/target',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: targetOrigin, outDir, forwardHosts: 'https://API.example.com/api/v1/me, auth.example.com' }),
  });
  assert.equal(res.statusCode, 200);
  const state = JSON.parse((await request(proxyPort, { path: '/__uce/state' })).body.toString('utf-8'));
  assert.deepEqual(state.forwardHosts, ['api.example.com', 'auth.example.com']);

  const html = (await request(proxyPort, { path: '/' })).body.toString('utf-8');
  assert.match(html, /net-shim\.js\?target=[^"]*&fwd=api\.example\.com%2Cauth\.example\.com"/);

  // omitting forwardHosts keeps the current list
  await request(proxyPort, {
    path: '/__uce/target',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: targetOrigin, outDir }),
  });
  const kept = JSON.parse((await request(proxyPort, { path: '/__uce/state' })).body.toString('utf-8'));
  assert.deepEqual(kept.forwardHosts, ['api.example.com', 'auth.example.com']);
});

test('POST /__uce/target rejects an invalid caCerts value with 400', async () => {
  const res = await request(proxyPort, {
    path: '/__uce/target',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: targetOrigin, outDir, caCerts: 'not a certificate' }),
  });
  assert.equal(res.statusCode, 400);
});

test('POST /__uce/target with caCerts makes fwd trust an https backend signed by that certificate', async (t) => {
  const certFile = path.join(tmpDir, 'cert.pem');
  const keyFile = path.join(tmpDir, 'key.pem');
  try {
    await new Promise((resolve, reject) => {
      execFile(
        'openssl',
        ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyFile, '-out', certFile, '-days', '1',
          '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost'],
        (err) => (err ? reject(err) : resolve(undefined)),
      );
    });
  } catch {
    t.skip('openssl not available');
    return;
  }
  const cert = await fsp.readFile(certFile, 'utf-8');
  const httpsServer = https.createServer({ cert, key: await fsp.readFile(keyFile) }, (req, res) => res.end('secure-ok'));
  await new Promise((resolve) => httpsServer.listen(0, () => resolve(undefined)));
  const httpsAddress = httpsServer.address();
  const httpsPort = typeof httpsAddress === 'object' && httpsAddress ? httpsAddress.port : 0;
  /** @param {string} caCerts */
  const setTarget = (caCerts) =>
    request(proxyPort, {
      path: '/__uce/target',
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: targetOrigin, outDir, caCerts }),
    });
  const fwdPath = `/__uce/fwd/https/localhost:${httpsPort}/`;

  try {
    assert.equal((await setTarget('')).statusCode, 200);
    assert.equal((await request(proxyPort, { path: fwdPath })).statusCode, 502);

    assert.equal((await setTarget(cert)).statusCode, 200);
    const trusted = await request(proxyPort, { path: fwdPath });
    assert.equal(trusted.statusCode, 200);
    assert.equal(trusted.body.toString('utf-8'), 'secure-ok');

    assert.equal((await setTarget('')).statusCode, 200);
    assert.equal((await request(proxyPort, { path: fwdPath })).statusCode, 502);
  } finally {
    httpsServer.closeAllConnections();
    await new Promise((resolve) => httpsServer.close(() => resolve(undefined)));
  }
});

test('POST /__uce/quit responds ok and then invokes onQuit', async () => {
  const res = await request(proxyPort, { path: '/__uce/quit', method: 'POST' });
  assert.equal(res.statusCode, 200);
  const data = JSON.parse(res.body.toString('utf-8'));
  assert.equal(data.ok, true);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(quitCalls, 1);
});

// ---------------------------------------------------------------------------
// POST /__uce/pick-dir + GET /__uce/state canPickDir
// ---------------------------------------------------------------------------

test('GET /__uce/state reports canPickDir as a boolean; true when a picker is injected', async () => {
  const plainState = await request(proxyPort, { path: '/__uce/state' });
  const plainData = JSON.parse(plainState.body.toString('utf-8'));
  assert.equal(typeof plainData.canPickDir, 'boolean');

  const pickerState = await request(pickerPort, { path: '/__uce/state' });
  const pickerData = JSON.parse(pickerState.body.toString('utf-8'));
  assert.equal(pickerData.canPickDir, true);
});

test('POST /__uce/pick-dir: injected picker success returns the chosen path', async () => {
  fakePicker.impl = async () => ({ path: tmpDir });
  const res = await request(pickerPort, {
    path: '/__uce/pick-dir',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ startDir: tmpDir }),
  });
  assert.equal(res.statusCode, 200);
  const data = JSON.parse(res.body.toString('utf-8'));
  assert.equal(data.path, tmpDir);
});

test('POST /__uce/pick-dir: injected picker cancel returns { cancelled: true }', async () => {
  fakePicker.impl = async () => ({ cancelled: true });
  const res = await request(pickerPort, {
    path: '/__uce/pick-dir',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(res.statusCode, 200);
  const data = JSON.parse(res.body.toString('utf-8'));
  assert.equal(data.cancelled, true);
});

test('POST /__uce/pick-dir: a picked path that does not exist is rejected with an error', async () => {
  const missing = path.join(tmpDir, 'does-not-exist-xyz');
  fakePicker.impl = async () => ({ path: missing });
  const res = await request(pickerPort, {
    path: '/__uce/pick-dir',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(res.statusCode, 400);
  const data = JSON.parse(res.body.toString('utf-8'));
  assert.ok(data.error);
});

test('POST /__uce/pick-dir: rejects a cross-origin Origin header with 403 (picker never invoked)', async () => {
  fakePicker.impl = async () => {
    throw new Error('picker should not be called for a blocked cross-origin request');
  };
  const res = await request(pickerPort, {
    path: '/__uce/pick-dir',
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'http://evil.example' },
    body: JSON.stringify({}),
  });
  assert.equal(res.statusCode, 403);
});

test('POST /__uce/pick-dir: a second request while a dialog is open gets 409', async () => {
  let resolveDialog;
  fakePicker.impl = () => new Promise((resolve) => { resolveDialog = resolve; });

  const firstPromise = request(pickerPort, {
    path: '/__uce/pick-dir',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  // Give the first request time to mark the picker busy before firing the second.
  await new Promise((resolve) => setTimeout(resolve, 30));

  const second = await request(pickerPort, {
    path: '/__uce/pick-dir',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(second.statusCode, 409);

  resolveDialog({ cancelled: true });
  const first = await firstPromise;
  assert.equal(first.statusCode, 200);
});

// ---------------------------------------------------------------------------
// GET /__uce/update
// ---------------------------------------------------------------------------

test('GET /__uce/update returns the injected update info with checked:true when an update is available', async () => {
  const res = await request(updatePort, { path: '/__uce/update' });
  assert.equal(res.statusCode, 200);
  const data = JSON.parse(res.body.toString('utf-8'));
  assert.deepEqual(data, { update: updateInfoFixture, checked: true });
});

test('GET /__uce/update returns update:null with checked:true when no update is available', async () => {
  const res = await request(noUpdatePort, { path: '/__uce/update' });
  assert.equal(res.statusCode, 200);
  const data = JSON.parse(res.body.toString('utf-8'));
  assert.deepEqual(data, { update: null, checked: true });
});

test('GET /__uce/update returns update:null with checked:false when the update check is disabled', async () => {
  const res = await request(proxyPort, { path: '/__uce/update' });
  assert.equal(res.statusCode, 200);
  const data = JSON.parse(res.body.toString('utf-8'));
  assert.deepEqual(data, { update: null, checked: false });
});

// ---------------------------------------------------------------------------
// Launcher page update banner (client-side script, driven via jsdom)
// ---------------------------------------------------------------------------

test('launcher page: shows the update banner and hides+remembers it on dismiss', async () => {
  const html = launcherHtml({ target: null, out: outFile, canPickDir: false });
  const info = { current: '1.0.1', latest: '1.0.2', url: 'https://github.com/bl0rb/nudgit/releases/tag/v1.0.2' };
  const dom = new JSDOM(html, {
    url: 'http://localhost/__uce/',
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    beforeParse(window) {
      window.fetch = (/** @type {string} */ url) => {
        if (url === '/__uce/update') {
          return Promise.resolve({ ok: true, json: () => Promise.resolve({ update: info, checked: true }) });
        }
        return Promise.reject(new Error(`unexpected fetch ${url}`));
      };
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 20));

  const { window } = dom;
  const banner = /** @type {any} */ (window.document.getElementById('uce-update-banner'));
  assert.equal(banner.hidden, false);
  const text = window.document.getElementById('uce-update-text').textContent;
  assert.match(text, /1\.0\.2/);
  assert.match(text, /1\.0\.1/);
  const link = /** @type {any} */ (window.document.getElementById('uce-update-link'));
  assert.equal(link.href, info.url);
  assert.equal(link.target, '_blank');
  assert.match(link.rel, /noopener/);
  assert.equal(/** @type {any} */ (window.document.getElementById('uce-update-download')).hidden, true);

  window.document.getElementById('uce-update-dismiss').dispatchEvent(new window.Event('click', { bubbles: true }));
  assert.equal(banner.hidden, true);
  assert.equal(window.localStorage.getItem('uce-update-dismissed'), '1.0.2');
});

test('launcher page: shows the macOS download link only when downloadUrl is present and the UA looks like macOS', async () => {
  const html = launcherHtml({ target: null, out: outFile, canPickDir: false });
  const info = {
    current: '1.0.1',
    latest: '1.0.2',
    url: 'https://github.com/bl0rb/nudgit/releases/tag/v1.0.2',
    downloadUrl: 'https://github.com/bl0rb/nudgit/releases/download/v1.0.2/nudgit-macos.zip',
  };
  const dom = new JSDOM(html, {
    url: 'http://localhost/__uce/',
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    resources: { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15' },
    beforeParse(window) {
      window.fetch = (/** @type {string} */ url) => {
        if (url === '/__uce/update') {
          return Promise.resolve({ ok: true, json: () => Promise.resolve({ update: info, checked: true }) });
        }
        return Promise.reject(new Error(`unexpected fetch ${url}`));
      };
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 20));

  const downloadLink = /** @type {any} */ (dom.window.document.getElementById('uce-update-download'));
  assert.equal(downloadLink.hidden, false);
  assert.equal(downloadLink.href, info.downloadUrl);
});

test('launcher page: prefills the forward-hosts field and sends it and the stored CA certificate with the target', async () => {
  const html = launcherHtml({ target: null, out: outFile, canPickDir: false, forwardHosts: ['api.example.com'] });
  /** @type {any[]} */
  const posted = [];
  const dom = new JSDOM(html, {
    url: 'http://localhost/__uce/',
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    beforeParse(window) {
      window.localStorage.setItem('uce-ca-cert', JSON.stringify({ name: 'corp-ca.pem', pem: 'PEM-TEXT' }));
      window.fetch = (/** @type {string} */ url, /** @type {any} */ init) => {
        if (url === '/__uce/target') posted.push(JSON.parse(init.body));
        return new Promise(() => {});
      };
    },
  });
  const { document } = dom.window;
  const fwdInput = /** @type {any} */ (document.getElementById('uce-fwd'));
  assert.equal(fwdInput.value, 'api.example.com');
  fwdInput.value = 'api.example.com, auth.example.com';
  /** @type {any} */ (document.getElementById('uce-url')).value = 'http://localhost:4200';
  document.getElementById('uce-form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  assert.equal(posted.length, 1);
  assert.equal(posted[0].forwardHosts, 'api.example.com, auth.example.com');
  assert.equal(posted[0].caCerts, 'PEM-TEXT');
  assert.equal(document.getElementById('uce-ca-name').textContent, 'corp-ca.pem');

  // removing the certificate clears it for the next submit and in storage
  document.getElementById('uce-ca-remove').dispatchEvent(new dom.window.Event('click', { bubbles: true }));
  assert.equal(dom.window.localStorage.getItem('uce-ca-cert'), null);
  /** @type {any} */ (document.getElementById('uce-open')).disabled = false;
  document.getElementById('uce-form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  assert.equal(posted[1].caCerts, '');
});

test('launcher page: hints which hosts are forwarded automatically (same site as the typed or current target), in both languages', () => {
  const html = launcherHtml({ target: null, out: outFile, canPickDir: false });
  const dom = new JSDOM(html, {
    url: 'http://localhost/__uce/',
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    beforeParse(window) {
      window.localStorage.setItem('uce-lang', 'en');
      window.fetch = () => new Promise(() => {});
    },
  });
  const { document } = dom.window;
  const hint = /** @type {any} */ (document.getElementById('uce-fwd-hint'));
  const urlInput = /** @type {any} */ (document.getElementById('uce-url'));
  /** @param {string} value */
  const type = (value) => {
    urlInput.value = value;
    urlInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  };

  assert.equal(hint.textContent, '');
  type('https://paddledoc-dev.stg.eks.aws.hanse-merkur.de/');
  assert.equal(hint.textContent, 'Hosts under hanse-merkur.de are forwarded automatically.');
  type('app.example.com:8443/admin');
  assert.equal(hint.textContent, 'Hosts under example.com are forwarded automatically.');
  for (const value of ['localhost:3000', 'http://127.0.0.1:3000', 'http://192.168.1.20', 'intranet', 'http://[not', '']) {
    type(value);
    assert.equal(hint.textContent, '', `no hint for ${value}`);
  }

  type('https://app.example.com');
  document.getElementById('uce-lang-de').dispatchEvent(new dom.window.Event('click', { bubbles: true }));
  assert.equal(hint.textContent, 'Hosts unter example.com werden automatisch weitergeleitet.');
});

test('launcher page: shows nothing when there is no update', async () => {
  const html = launcherHtml({ target: null, out: outFile, canPickDir: false });
  const dom = new JSDOM(html, {
    url: 'http://localhost/__uce/',
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    beforeParse(window) {
      window.fetch = () => Promise.resolve({ ok: true, json: () => Promise.resolve({ update: null, checked: true }) });
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(/** @type {any} */ (dom.window.document.getElementById('uce-update-banner')).hidden, true);
});

test('launcher page: shows nothing when the update check request fails', async () => {
  const html = launcherHtml({ target: null, out: outFile, canPickDir: false });
  const dom = new JSDOM(html, {
    url: 'http://localhost/__uce/',
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    beforeParse(window) {
      window.fetch = () => Promise.reject(new Error('network down'));
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(/** @type {any} */ (dom.window.document.getElementById('uce-update-banner')).hidden, true);
});

// ---------------------------------------------------------------------------
// Launcher page LLM settings section (client-side script, driven via jsdom)
// ---------------------------------------------------------------------------

const llmSettingsFixture = {
  llm: {
    baseUrl: 'http://localhost:4000/v1',
    model: 'gpt-4o-mini',
    prompts: [
      { name: 'Summary', text: 'Summarize.' },
      { name: '', text: 'Translate.' },
    ],
    hasApiKey: true,
    configured: true,
  },
  file: '/home/user/.config/nudgit/settings.json',
};

/**
 * Renders the launcher in jsdom with a fake fetch. GET /__uce/settings answers
 * `settings`; POST /__uce/settings bodies are recorded in `posts` and answered
 * by `onPost(body)` (default: echo as saved settings).
 * @param {{ lang?: string, hash?: string, settings?: any, onPost?: (body: any) => { status: number, data: any } }} [opts]
 */
function openLauncher(opts = {}) {
  const html = launcherHtml({ target: null, out: outFile, canPickDir: false });
  /** @type {{ url: string, body: any }[]} */
  const posts = [];
  const settings = opts.settings || llmSettingsFixture;
  const dom = new JSDOM(html, {
    url: `http://localhost/__uce/${opts.hash || ''}`,
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    beforeParse(window) {
      window.localStorage.setItem('uce-lang', opts.lang || 'en');
      window.fetch = (/** @type {string} */ url, /** @type {any} */ init) => {
        if (init && init.method === 'POST') {
          const body = JSON.parse(init.body);
          posts.push({ url, body });
          if (url !== '/__uce/settings') return new Promise(() => {});
          const reply = opts.onPost
            ? opts.onPost(body)
            : { status: 200, data: { llm: { ...settings.llm, ...body.llm, hasApiKey: !!body.llm.apiKey }, file: settings.file } };
          return Promise.resolve({ ok: reply.status < 400, status: reply.status, json: () => Promise.resolve(reply.data) });
        }
        if (url === '/__uce/settings') {
          return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(settings) });
        }
        return new Promise(() => {});
      };
    },
  });
  return { dom, document: dom.window.document, posts };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

/**
 * The prompt rows of the LLM settings (name input, text area, remove button).
 * @param {Document} document
 */
function promptRows(document) {
  return [...document.querySelectorAll('#uce-llm-prompts .uce-llm-prompt-row')].map((row) => ({
    name: /** @type {any} */ (row.querySelector('input')),
    text: /** @type {any} */ (row.querySelector('textarea')),
    remove: /** @type {any} */ (row.querySelector('button')),
  }));
}

test('launcher page: LLM settings section has all fields outside the Open form, in en and de', async () => {
  const { dom, document } = openLauncher({ lang: 'en' });
  await tick();
  const details = /** @type {any} */ (document.getElementById('llm-settings'));
  assert.equal(details.tagName, 'DETAILS');
  assert.equal(details.open, false);
  assert.equal(details.closest('#uce-form'), null);
  assert.equal(document.getElementById('uce-llm-summary').textContent, 'LLM (send page text)');
  assert.equal(document.getElementById('uce-llm-url-label').textContent, 'Endpoint URL');
  assert.equal(document.getElementById('uce-llm-url-hint').textContent, 'OpenAI-compatible, e.g. LiteLLM');
  assert.equal(document.getElementById('uce-llm-key-label').textContent, 'API key');
  assert.equal(document.getElementById('uce-llm-model-label').textContent, 'Model');
  assert.equal(document.getElementById('uce-llm-prompts-label').textContent, 'Prompts');
  assert.equal(document.getElementById('uce-llm-prompt-add').textContent, 'Add prompt');
  assert.match(document.getElementById('uce-llm-prompts-hint').textContent, /first prompt is preselected/);
  assert.equal(document.getElementById('uce-llm-save').textContent, 'Save');
  assert.equal(document.getElementById('uce-llm-clear-label').textContent, 'Remove key');
  const urlInput = /** @type {any} */ (document.getElementById('uce-llm-url'));
  const keyInput = /** @type {any} */ (document.getElementById('uce-llm-key'));
  const modelInput = /** @type {any} */ (document.getElementById('uce-llm-model'));
  const [row] = promptRows(document);
  assert.equal(urlInput.placeholder, 'http://localhost:4000/v1');
  assert.equal(keyInput.type, 'password');
  assert.equal(keyInput.getAttribute('autocomplete'), 'off');
  assert.equal(keyInput.placeholder, 'saved – leave empty to keep');
  assert.equal(modelInput.placeholder, 'gpt-4o-mini');
  assert.equal(row.text.tagName, 'TEXTAREA');
  assert.equal(row.text.placeholder, 'Summarize the following reviews…');
  assert.equal(row.name.placeholder, 'Name, e.g. Summary');
  assert.equal(row.remove.textContent, 'Remove');
  const fileHint = document.getElementById('uce-llm-file-hint').textContent;
  assert.match(fileHint, /Stored in \/home\/user\/\.config\/nudgit\/settings\.json\./);
  assert.match(fileHint, /re-entering the API key/);
  for (const id of ['uce-llm-url', 'uce-llm-key', 'uce-llm-model', 'uce-llm-prompts', 'uce-llm-save']) {
    assert.equal(/** @type {any} */ (document.getElementById(id)).closest('#uce-form'), null, `${id} outside #uce-form`);
  }

  document.getElementById('uce-lang-de').dispatchEvent(new dom.window.Event('click', { bubbles: true }));
  assert.equal(document.getElementById('uce-llm-summary').textContent, 'LLM (Seitentext senden)');
  assert.equal(document.getElementById('uce-llm-url-label').textContent, 'Endpunkt-URL');
  assert.equal(document.getElementById('uce-llm-url-hint').textContent, 'OpenAI-kompatibel, z. B. LiteLLM');
  assert.equal(document.getElementById('uce-llm-key-label').textContent, 'API-Schlüssel');
  assert.equal(document.getElementById('uce-llm-model-label').textContent, 'Modell');
  assert.equal(document.getElementById('uce-llm-save').textContent, 'Speichern');
  assert.equal(document.getElementById('uce-llm-clear-label').textContent, 'Schlüssel entfernen');
  assert.equal(keyInput.placeholder, 'gespeichert – leer lassen zum Beibehalten');
  assert.equal(row.text.placeholder, 'Fasse die folgenden Bewertungen zusammen…');
  assert.equal(row.name.placeholder, 'Name, z. B. Zusammenfassung');
  assert.equal(row.remove.textContent, 'Entfernen');
  assert.equal(document.getElementById('uce-llm-prompt-add').textContent, 'Prompt hinzufügen');
  assert.match(document.getElementById('uce-llm-file-hint').textContent, /Gespeichert in \/home\/user/);
});

test('launcher page: GET /__uce/settings fills the LLM fields but never an API key value', async () => {
  const { document } = openLauncher({
    // even if a (buggy) server sent a key, the page must not put it into the field
    settings: { ...llmSettingsFixture, llm: { ...llmSettingsFixture.llm, apiKey: 'sk-secret' } },
  });
  await tick();
  assert.equal(/** @type {any} */ (document.getElementById('uce-llm-url')).value, 'http://localhost:4000/v1');
  assert.equal(/** @type {any} */ (document.getElementById('uce-llm-model')).value, 'gpt-4o-mini');
  assert.deepEqual(
    promptRows(document).map((r) => [r.name.value, r.text.value]),
    [
      ['Summary', 'Summarize.'],
      ['', 'Translate.'],
    ],
  );
  assert.equal(/** @type {any} */ (document.getElementById('uce-llm-key')).value, '');
  assert.equal(/** @type {any} */ (document.getElementById('uce-llm-clear-row')).hidden, false);
  assert.doesNotMatch(document.body.innerHTML, /sk-secret/);

  const noKey = openLauncher({ settings: { llm: { baseUrl: '', model: '', prompts: [], hasApiKey: false, configured: false }, file: '/x.json' } });
  await tick();
  assert.equal(promptRows(noKey.document).length, 1, 'no stored prompts: one empty row');
  assert.equal(promptRows(noKey.document)[0].text.value, '');
  assert.equal(/** @type {any} */ (noKey.document.getElementById('uce-llm-key')).placeholder, '');
  assert.equal(/** @type {any} */ (noKey.document.getElementById('uce-llm-clear-row')).hidden, true);
});

test('launcher page: Save posts the LLM settings (apiKey only when typed, clearApiKey when removing) and refreshes from the response', async () => {
  const { dom, document, posts } = openLauncher();
  await tick();
  const urlInput = /** @type {any} */ (document.getElementById('uce-llm-url'));
  const keyInput = /** @type {any} */ (document.getElementById('uce-llm-key'));
  const clearInput = /** @type {any} */ (document.getElementById('uce-llm-clear'));
  const statusEl = document.getElementById('uce-llm-status');
  const save = async () => {
    document.getElementById('uce-llm-save').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    await tick();
  };

  urlInput.value = '  https://llm.example.com/v1  ';
  /** @type {any} */ (document.getElementById('uce-llm-model')).value = 'claude';
  promptRows(document)[0].text.value = 'Be brief.';
  promptRows(document)[1].remove.click(); // drop "Translate."
  document.getElementById('uce-llm-prompt-add').click();
  assert.equal(promptRows(document).length, 2);
  promptRows(document)[1].name.value = 'Questions';
  promptRows(document)[1].text.value = 'List the questions.';
  await save();
  assert.equal(posts.length, 1);
  assert.equal(posts[0].url, '/__uce/settings');
  assert.deepEqual(posts[0].body, {
    llm: {
      baseUrl: 'https://llm.example.com/v1',
      model: 'claude',
      prompts: [
        { name: 'Summary', text: 'Be brief.' },
        { name: 'Questions', text: 'List the questions.' },
      ],
    },
  });
  assert.equal(statusEl.textContent, 'Saved');
  assert.equal(statusEl.getAttribute('data-error'), '0');
  assert.equal(urlInput.value, 'https://llm.example.com/v1');

  keyInput.value = ' sk-new ';
  await save();
  assert.equal(posts[1].body.llm.apiKey, 'sk-new');
  assert.equal('clearApiKey' in posts[1].body.llm, false);
  assert.equal(keyInput.value, '');

  clearInput.checked = true;
  await save();
  assert.equal(posts[2].body.llm.clearApiKey, true);
  assert.equal('apiKey' in posts[2].body.llm, false);
  assert.equal(clearInput.checked, false);
  assert.equal(/** @type {any} */ (document.getElementById('uce-llm-clear-row')).hidden, true);

  // language toggle re-renders the status
  document.getElementById('uce-lang-de').dispatchEvent(new dom.window.Event('click', { bubbles: true }));
  assert.equal(statusEl.textContent, 'Gespeichert');
});

test('launcher page: a server validation error is shown as text in the LLM status line', async () => {
  const { dom, document } = openLauncher({
    onPost: () => ({ status: 400, data: { error: '<b>Invalid endpoint URL</b>' } }),
  });
  await tick();
  document.getElementById('uce-llm-save').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
  await tick();
  const statusEl = document.getElementById('uce-llm-status');
  assert.equal(statusEl.textContent, '<b>Invalid endpoint URL</b>');
  assert.equal(statusEl.querySelector('b'), null);
  assert.equal(statusEl.getAttribute('data-error'), '1');
  assert.equal(/** @type {any} */ (document.getElementById('uce-llm-save')).disabled, false);
});

test('launcher page: prompt rows: at most 20, removing the last one leaves an empty row', async () => {
  const { document } = openLauncher();
  await tick();
  const addBtn = /** @type {any} */ (document.getElementById('uce-llm-prompt-add'));
  while (!addBtn.disabled) addBtn.click();
  assert.equal(promptRows(document).length, 20);
  addBtn.click();
  assert.equal(promptRows(document).length, 20);
  for (let i = 0; i < 20; i++) promptRows(document)[0].remove.click();
  assert.equal(promptRows(document).length, 1);
  assert.equal(promptRows(document)[0].text.value, '');
  assert.equal(addBtn.disabled, false);
});

test('launcher page: #llm-settings opens the LLM section', async () => {
  const opened = openLauncher({ hash: '#llm-settings' });
  assert.equal(/** @type {any} */ (opened.document.getElementById('llm-settings')).open, true);
  const closed = openLauncher();
  assert.equal(/** @type {any} */ (closed.document.getElementById('llm-settings')).open, false);
});

test('launcher page: Enter in an LLM settings field saves the settings and does not submit the Open form', async () => {
  const { dom, document, posts } = openLauncher();
  await tick();
  /** @type {any} */ (document.getElementById('uce-url')).value = 'http://localhost:4200';
  const modelInput = /** @type {any} */ (document.getElementById('uce-llm-model'));
  const openForm = document.getElementById('uce-form');
  for (const id of ['uce-llm-url', 'uce-llm-key', 'uce-llm-model']) {
    assert.notEqual(/** @type {any} */ (document.getElementById(id)).form, openForm, `${id} not in the Open form`);
  }
  modelInput.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  // implicit submission submits the field's own form
  modelInput.form.requestSubmit();
  await tick();
  assert.equal(posts.filter((p) => p.url === '/__uce/target').length, 0);
  assert.equal(posts.filter((p) => p.url === '/__uce/settings').length, 1);
});

test('the macOS AppleScript source compiles (osacompile), without ever running it', async (t) => {
  if (process.platform !== 'darwin') {
    t.skip('osacompile only available on macOS');
    return;
  }
  const srcFile = path.join(tmpDir, 'uce-pick-dir-check.applescript');
  const outFile2 = path.join(tmpDir, 'uce-pick-dir-check.scpt');
  await fsp.writeFile(srcFile, APPLESCRIPT, 'utf-8');
  await new Promise((resolve, reject) => {
    execFile('osacompile', ['-o', outFile2, srcFile], (err, stdout, stderr) => {
      if (err) return reject(new Error(stderr || err.message));
      resolve(undefined);
    });
  });
  await fsp.rm(outFile2, { force: true });
  await fsp.rm(srcFile, { force: true });
});

test('launcher icons are served from /__uce/static/ and as /favicon.ico without a target', async () => {
  const png = await request(pickerPort, { path: '/__uce/static/favicon-32.png' });
  assert.equal(png.statusCode, 200);
  assert.equal(png.headers['content-type'], 'image/png');
  assert.deepEqual([...png.body.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
  const svg = await request(pickerPort, { path: '/__uce/static/icon.svg' });
  assert.equal(svg.statusCode, 200);
  assert.equal(svg.headers['content-type'], 'image/svg+xml');
  const ico = await request(pickerPort, { path: '/favicon.ico' });
  assert.equal(ico.statusCode, 200);
  assert.equal(ico.headers['content-type'], 'image/png');
  assert.equal((await request(pickerPort, { path: '/__uce/static/../server.js' })).statusCode, 404);
  assert.equal((await request(pickerPort, { path: '/__uce/static/nope.png' })).statusCode, 404);
  const html = (await request(pickerPort, { path: '/__uce/' })).body.toString();
  assert.match(html, /<link rel="icon" type="image\/png" sizes="32x32" href="\/__uce\/static\/favicon-32.png">/);
});
