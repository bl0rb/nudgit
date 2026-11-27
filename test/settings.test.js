// @ts-check
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { defaultSettingsFile, loadSettings, saveSettings } from '../src/proxy/settings.js';

const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'uce-settings-test-'));
after(() => fsp.rm(tmpDir, { recursive: true, force: true }));

const EMPTY = { llm: { baseUrl: '', apiKey: '', model: '', prompt: '' } };

test('defaultSettingsFile honours NUDGIT_CONFIG_DIR on every platform', () => {
  assert.equal(defaultSettingsFile({ NUDGIT_CONFIG_DIR: '/cfg' }, 'linux', '/home/u'), path.join('/cfg', 'settings.json'));
  assert.equal(defaultSettingsFile({ NUDGIT_CONFIG_DIR: '/cfg', APPDATA: '/a' }, 'win32', '/home/u'), path.join('/cfg', 'settings.json'));
});

test('defaultSettingsFile uses XDG_CONFIG_HOME or ~/.config on non-Windows', () => {
  assert.equal(defaultSettingsFile({ XDG_CONFIG_HOME: '/xdg' }, 'linux', '/home/u'), path.join('/xdg', 'nudgit', 'settings.json'));
  assert.equal(defaultSettingsFile({}, 'darwin', '/home/u'), path.join('/home/u', '.config', 'nudgit', 'settings.json'));
});

test('defaultSettingsFile uses APPDATA or ~/AppData/Roaming on Windows', () => {
  assert.equal(defaultSettingsFile({ APPDATA: '/appdata' }, 'win32', '/home/u'), path.join('/appdata', 'nudgit', 'settings.json'));
  assert.equal(defaultSettingsFile({}, 'win32', '/home/u'), path.join('/home/u', 'AppData', 'Roaming', 'nudgit', 'settings.json'));
});

test('loadSettings returns defaults for a missing file, invalid JSON, or wrong shapes', async () => {
  assert.deepEqual(loadSettings(path.join(tmpDir, 'missing.json')), EMPTY);
  const bad = path.join(tmpDir, 'bad.json');
  await fsp.writeFile(bad, '{not json');
  assert.deepEqual(loadSettings(bad), EMPTY);
  await fsp.writeFile(bad, JSON.stringify({ llm: { baseUrl: 42, model: 'm' } }));
  assert.deepEqual(loadSettings(bad), { llm: { baseUrl: '', apiKey: '', model: 'm', prompt: '' } });
  await fsp.writeFile(bad, 'null');
  assert.deepEqual(loadSettings(bad), EMPTY);
  assert.deepEqual(loadSettings(tmpDir), EMPTY, 'a directory is unreadable as a file');
});

test('saveSettings creates missing directories, round-trips, and leaves no temp files', async () => {
  const file = path.join(tmpDir, 'nested', 'dir', 'settings.json');
  const settings = { llm: { baseUrl: 'http://localhost:4000/v1', apiKey: 'sk-1', model: 'gpt-4o-mini', prompt: 'Summarize' } };
  await saveSettings(file, settings);
  assert.deepEqual(loadSettings(file), settings);
  await saveSettings(file, { llm: { ...settings.llm, model: 'other' } });
  assert.equal(loadSettings(file).llm.model, 'other');
  assert.deepEqual(await fsp.readdir(path.dirname(file)), ['settings.json']);
});

test('saveSettings writes the file with mode 0600 and the directory with 0700', { skip: process.platform === 'win32' }, async () => {
  const file = path.join(tmpDir, 'perm', 'settings.json');
  await saveSettings(file, { llm: { baseUrl: '', apiKey: 'secret', model: '', prompt: '' } });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
});
