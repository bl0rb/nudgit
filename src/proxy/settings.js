// @ts-check
// Persistent nudgit settings (currently only the LLM endpoint used by
// POST /__uce/llm). Stored as JSON in the user's config directory so they
// survive restarts; the file may hold an API key, so it is written with
// mode 0600 inside a 0700 directory.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

/**
 * @typedef {{ name: string, text: string }} LlmPrompt
 * @typedef {{ baseUrl: string, apiKey: string, model: string, prompts: LlmPrompt[] }} LlmSettings
 * @typedef {{ llm: LlmSettings }} Settings
 */

/**
 * Default location of the settings file: `$NUDGIT_CONFIG_DIR/settings.json`,
 * else `%APPDATA%\nudgit\settings.json` on Windows, else
 * `$XDG_CONFIG_HOME/nudgit/settings.json` (default `~/.config`).
 * @param {NodeJS.ProcessEnv} [env]
 * @param {NodeJS.Platform} [platform]
 * @param {string} [homedir]
 * @returns {string}
 */
export function defaultSettingsFile(env = process.env, platform = process.platform, homedir = os.homedir()) {
  if (env.NUDGIT_CONFIG_DIR) return path.join(env.NUDGIT_CONFIG_DIR, 'settings.json');
  if (platform === 'win32') {
    return path.join(env.APPDATA || path.join(homedir, 'AppData', 'Roaming'), 'nudgit', 'settings.json');
  }
  return path.join(env.XDG_CONFIG_HOME || path.join(homedir, '.config'), 'nudgit', 'settings.json');
}

/** @param {unknown} v */
const str = (v) => (typeof v === 'string' ? v : '');

/**
 * The preconfigured prompts (the first one is preselected in the overlay).
 * Entries that are not objects or have neither name nor text are skipped; a
 * single `prompt` string (settings written by nudgit 1.3.0) becomes one
 * unnamed prompt.
 * @param {any} llm
 * @returns {LlmPrompt[]}
 */
export function normalizePrompts(llm) {
  if (!Array.isArray(llm.prompts)) return str(llm.prompt).trim() ? [{ name: '', text: llm.prompt.trim() }] : [];
  /** @type {LlmPrompt[]} */
  const prompts = [];
  for (const p of llm.prompts) {
    if (!p || typeof p !== 'object') continue;
    const name = str(p.name);
    const text = str(p.text);
    if (name || text) prompts.push({ name, text });
  }
  return prompts;
}

/**
 * Normalize arbitrary (parsed JSON) input into the settings shape; unknown or
 * non-string fields become "".
 * @param {any} raw
 * @returns {Settings}
 */
export function normalizeSettings(raw) {
  const llm = raw && typeof raw === 'object' && raw.llm && typeof raw.llm === 'object' ? raw.llm : {};
  return { llm: { baseUrl: str(llm.baseUrl), apiKey: str(llm.apiKey), model: str(llm.model), prompts: normalizePrompts(llm) } };
}

/**
 * Read the settings file. A missing, unreadable or invalid file yields the
 * defaults; never throws.
 * @param {string} file
 * @returns {Settings}
 */
export function loadSettings(file) {
  try {
    return normalizeSettings(JSON.parse(fs.readFileSync(file, 'utf-8')));
  } catch {
    return normalizeSettings(null);
  }
}

/**
 * Atomically write the settings file (temp file + rename), owner-only.
 * @param {string} file
 * @param {Settings} settings
 * @returns {Promise<void>}
 */
export async function saveSettings(file, settings) {
  const dir = path.dirname(file);
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`);
  const data = JSON.stringify(normalizeSettings(settings), null, 2) + '\n';
  try {
    await fsp.writeFile(tmp, data, { encoding: 'utf-8', mode: 0o600 });
    await fsp.rename(tmp, file);
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
  // best-effort: rename keeps the tmp file's mode, but umask/odd filesystems may interfere
  await fsp.chmod(file, 0o600).catch(() => {});
}
