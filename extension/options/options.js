// @ts-check
// Options page of the extension = nudgit's LLM settings. The stored API key
// is never put back into the form; validation and merging live in ../llm.js
// (shared with the service worker). Plain DOM, text via textContent only.

import { LLM_STORAGE_KEY, MAX_PROMPTS, endpointOrigin, loadLlmSettings, mergeLlmSettings, normalizeLlmSettings, originPattern } from '../llm.js';

/** @typedef {'en'|'de'} Lang */

const LANG_KEY = 'uce-lang';

/** @type {Record<Lang, Record<string, string>>} */
const MESSAGES = {
  en: {
    title: 'nudgit – LLM settings',
    intro: 'nudgit can send the text of a page element together with a prompt to an LLM. The request is made by the extension; the API key is never passed to web pages.',
    baseUrl: 'Endpoint URL',
    baseUrlHint: 'OpenAI-compatible, e.g. LiteLLM',
    apiKey: 'API key',
    keySaved: 'saved – leave empty to keep',
    keyHintNone: 'Optional. Stored in this browser only.',
    keyHintSaved: 'A key is saved. It is dropped when the endpoint URL changes.',
    removeKey: 'Remove key',
    model: 'Model',
    prompts: 'Prompts',
    promptHint: 'Sent as system message before the text. The first prompt is preselected; the others can be picked when sending. Leave the text empty to send the text only.',
    promptName: 'Name, e.g. Summary',
    promptText: 'Summarize the following reviews…',
    addPrompt: 'Add prompt',
    removePrompt: 'Remove',
    save: 'Save',
    saving: 'Saving…',
    saved: 'Saved.',
    keyDropped: 'Saved. The API key was removed because the endpoint URL changed.',
    keyRemoved: 'API key removed.',
    permissionDenied: 'Saved, but access to {origin} was not granted. LLM requests will fail until you click Save again and allow it.',
    saveFailed: 'Could not save: {error}',
    loadFailed: 'Could not load the settings: {error}',
    'invalid.baseUrl': 'Enter an http:// or https:// URL (or leave it empty).',
    'invalid.model': 'The model name is too long (max 200 characters).',
    'invalid.prompt': 'The prompt is too long (max 20000 characters).',
    'invalid.promptName': 'The prompt name is too long (max 100 characters).',
    'invalid.prompts': 'Too many prompts (max 20).',
    'invalid.apiKey': 'The API key is too long (max 4096 characters).',
    language: 'Language',
  },
  de: {
    title: 'nudgit – LLM-Einstellungen',
    intro: 'nudgit kann den Text eines Seitenelements zusammen mit einem Prompt an ein LLM senden. Die Anfrage stellt die Erweiterung; der API-Key wird nie an Webseiten weitergegeben.',
    baseUrl: 'Endpunkt-URL',
    baseUrlHint: 'OpenAI-kompatibel, z. B. LiteLLM',
    apiKey: 'API-Key',
    keySaved: 'gespeichert – leer lassen zum Behalten',
    keyHintNone: 'Optional. Wird nur in diesem Browser gespeichert.',
    keyHintSaved: 'Ein Key ist gespeichert. Er wird verworfen, wenn sich die Endpunkt-URL ändert.',
    removeKey: 'Key entfernen',
    model: 'Modell',
    prompts: 'Prompts',
    promptHint: 'Wird als System-Nachricht vor dem Text gesendet. Der erste Prompt ist vorausgewählt, die anderen sind beim Senden wählbar. Text leer lassen, um nur den Text zu senden.',
    promptName: 'Name, z. B. Zusammenfassung',
    promptText: 'Fasse die folgenden Bewertungen zusammen…',
    addPrompt: 'Prompt hinzufügen',
    removePrompt: 'Entfernen',
    save: 'Speichern',
    saving: 'Wird gespeichert…',
    saved: 'Gespeichert.',
    keyDropped: 'Gespeichert. Der API-Key wurde entfernt, weil sich die Endpunkt-URL geändert hat.',
    keyRemoved: 'API-Key entfernt.',
    permissionDenied: 'Gespeichert, aber der Zugriff auf {origin} wurde nicht erlaubt. LLM-Anfragen schlagen fehl, bis du erneut auf Speichern klickst und ihn erlaubst.',
    saveFailed: 'Speichern fehlgeschlagen: {error}',
    loadFailed: 'Einstellungen konnten nicht geladen werden: {error}',
    'invalid.baseUrl': 'Gib eine http://- oder https://-URL ein (oder lass das Feld leer).',
    'invalid.model': 'Der Modellname ist zu lang (max. 200 Zeichen).',
    'invalid.prompt': 'Der Prompt ist zu lang (max. 20000 Zeichen).',
    'invalid.promptName': 'Der Prompt-Name ist zu lang (max. 100 Zeichen).',
    'invalid.prompts': 'Zu viele Prompts (max. 20).',
    'invalid.apiKey': 'Der API-Key ist zu lang (max. 4096 Zeichen).',
    language: 'Sprache',
  },
};

/** @returns {Lang} */
function getLang() {
  try {
    const stored = localStorage.getItem(LANG_KEY);
    if (stored === 'en' || stored === 'de') return stored;
  } catch {
    // localStorage unavailable: fall through
  }
  return String(navigator.language || '').toLowerCase().startsWith('de') ? 'de' : 'en';
}

/**
 * @param {string} key
 * @param {Record<string, string>} [params]
 */
function t(key, params = {}) {
  const text = MESSAGES[getLang()][key] ?? MESSAGES.en[key] ?? key;
  return text.replace(/\{(\w+)\}/g, (_, name) => params[name] ?? '');
}

/** @param {unknown} err */
function errorText(err) {
  return String((err && /** @type {Error} */ (err).message) || err);
}

const api = /** @type {any} */ (globalThis).chrome;
const $ = (/** @type {string} */ id) => /** @type {any} */ (document.getElementById(id));
const form = /** @type {HTMLFormElement} */ ($('form'));
const fields = { baseUrl: $('baseUrl'), apiKey: $('apiKey'), model: $('model') };
const promptsEl = $('prompts');
const addPromptBtn = $('addPrompt');
const removeKeyBtn = $('removeKey');
const saveBtn = $('save');
const statusEl = $('status');

/** The settings as stored; loaded once so Save can request the permission without awaiting first. */
let stored = normalizeLlmSettings(null);
/** @type {{ key: string, params?: Record<string, string>, kind: string }|null} */
let status = null;

/** @param {{ key: string, params?: Record<string, string>, kind: string }|null} next */
function setStatus(next) {
  status = next;
  statusEl.textContent = next ? t(next.key, next.params) : '';
  statusEl.className = next ? next.kind : '';
}

function renderTexts() {
  const lang = getLang();
  document.documentElement.lang = lang;
  document.title = t('title');
  for (const el of document.querySelectorAll('[data-i18n]')) el.textContent = t(/** @type {string} */ (el.getAttribute('data-i18n')));
  const langBtn = $('lang');
  langBtn.textContent = lang.toUpperCase();
  langBtn.title = t('language');
  langBtn.setAttribute('aria-label', t('language'));
  removeKeyBtn.textContent = t('removeKey');
  saveBtn.textContent = t('save');
  addPromptBtn.textContent = t('addPrompt');
  renderPromptTexts();
  renderKeyState();
  setStatus(status);
}

function renderKeyState() {
  const hasKey = stored.apiKey !== '';
  fields.apiKey.placeholder = hasKey ? t('keySaved') : '';
  removeKeyBtn.hidden = !hasKey;
  $('keyHint').textContent = hasKey ? t('keyHintSaved') : t('keyHintNone');
}

/**
 * One row per preconfigured prompt (name + text); the first one is
 * preselected in the overlay.
 * @param {{ name: string, text: string }|null} prompt
 */
function addPromptRow(prompt) {
  const row = document.createElement('div');
  row.className = 'prompt-row';
  const head = document.createElement('div');
  head.className = 'row';
  const name = document.createElement('input');
  name.type = 'text';
  name.className = 'prompt-name';
  name.maxLength = 100;
  name.autocomplete = 'off';
  name.value = prompt ? prompt.name : '';
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'remove-prompt';
  remove.addEventListener('click', () => {
    row.remove();
    if (!promptsEl.children.length) addPromptRow(null);
    renderPromptTexts();
  });
  head.append(name, remove);
  const text = document.createElement('textarea');
  text.className = 'prompt-text';
  text.rows = 5;
  text.value = prompt ? prompt.text : '';
  row.append(head, text);
  promptsEl.append(row);
  return row;
}

function renderPromptTexts() {
  for (const row of promptsEl.children) {
    const name = row.querySelector('.prompt-name');
    name.placeholder = t('promptName');
    name.setAttribute('aria-label', t('promptName'));
    row.querySelector('.remove-prompt').textContent = t('removePrompt');
    const text = row.querySelector('.prompt-text');
    text.placeholder = t('promptText');
    text.setAttribute('aria-label', t('prompts'));
  }
  addPromptBtn.disabled = promptsEl.children.length >= MAX_PROMPTS;
}

/** @returns {{ name: string, text: string }[]} */
function readPrompts() {
  return [...promptsEl.children].map((row) => ({
    name: row.querySelector('.prompt-name').value,
    text: row.querySelector('.prompt-text').value,
  }));
}

addPromptBtn.addEventListener('click', () => {
  if (promptsEl.children.length >= MAX_PROMPTS) return;
  const row = addPromptRow(null);
  renderPromptTexts();
  /** @type {HTMLInputElement} */ (row.querySelector('.prompt-name')).focus();
});

function fillForm() {
  fields.baseUrl.value = stored.baseUrl;
  fields.apiKey.value = ''; // never prefilled
  fields.model.value = stored.model;
  promptsEl.replaceChildren();
  for (const prompt of stored.prompts) addPromptRow(prompt);
  if (!stored.prompts.length) addPromptRow(null);
  renderPromptTexts();
  renderKeyState();
}

/** @param {import('../llm.js').LlmSettings} settings */
async function write(settings) {
  await api.storage.local.set({ [LLM_STORAGE_KEY]: settings });
  stored = settings;
  fillForm();
}

/**
 * Requests the host permission for the endpoint. Must be called before any
 * await in the click handler (user gesture).
 * @param {string} pattern
 * @returns {Promise<boolean>}
 */
function requestPermission(pattern) {
  try {
    return Promise.resolve(api.permissions.request({ origins: [pattern] })).then(Boolean, () => false);
  } catch {
    return Promise.resolve(false);
  }
}

form.addEventListener('submit', (event) => {
  event.preventDefault();
  for (const el of form.querySelectorAll('.invalid')) el.classList.remove('invalid');
  const result = mergeLlmSettings(stored, {
    baseUrl: fields.baseUrl.value,
    apiKey: fields.apiKey.value,
    model: fields.model.value,
    prompts: readPrompts(),
  });
  if (!result.ok) {
    const row = result.index === undefined ? null : promptsEl.children[result.index];
    const invalid = row
      ? row.querySelector(result.field === 'promptName' ? '.prompt-name' : '.prompt-text')
      : fields[/** @type {keyof typeof fields} */ (result.field)];
    if (invalid) {
      invalid.classList.add('invalid');
      invalid.focus();
    }
    setStatus({ key: `invalid.${result.field}`, kind: 'error' });
    return;
  }
  const { settings, keyDropped } = result;
  const pattern = originPattern(settings.baseUrl);
  const oldPattern = originPattern(stored.baseUrl);
  // first, synchronously within the user gesture
  const granted = pattern ? requestPermission(pattern) : Promise.resolve(true);
  saveBtn.disabled = true;
  setStatus({ key: 'saving', kind: '' });
  (async () => {
    try {
      const ok = await granted;
      await write(settings);
      if (oldPattern && oldPattern !== pattern) {
        // the old endpoint is no longer used: give its host access back
        try {
          await api.permissions.remove({ origins: [oldPattern] });
        } catch {
          // already gone, or Chrome refused: nothing the user can act on
        }
      }
      if (!ok) setStatus({ key: 'permissionDenied', params: { origin: endpointOrigin(settings.baseUrl) }, kind: 'warn' });
      else setStatus({ key: keyDropped ? 'keyDropped' : 'saved', kind: keyDropped ? 'warn' : 'ok' });
    } catch (err) {
      setStatus({ key: 'saveFailed', params: { error: errorText(err) }, kind: 'error' });
    } finally {
      saveBtn.disabled = false;
    }
  })();
});

removeKeyBtn.addEventListener('click', async () => {
  const result = mergeLlmSettings(stored, { ...stored, apiKey: '', removeKey: true });
  if (!result.ok) return; // stored values are already valid
  try {
    // only the key changes: keep unsaved edits in the other fields
    await api.storage.local.set({ [LLM_STORAGE_KEY]: result.settings });
    stored = result.settings;
    fields.apiKey.value = '';
    renderKeyState();
    setStatus({ key: 'keyRemoved', kind: 'ok' });
  } catch (err) {
    setStatus({ key: 'saveFailed', params: { error: errorText(err) }, kind: 'error' });
  }
});

$('lang').addEventListener('click', () => {
  try {
    localStorage.setItem(LANG_KEY, getLang() === 'de' ? 'en' : 'de');
  } catch {
    // not persisted; nothing else to do
  }
  renderTexts();
});

addPromptRow(null); // replaced once the stored settings are loaded
renderTexts();
saveBtn.disabled = true;
loadLlmSettings(api)
  .then((settings) => {
    stored = settings;
    fillForm();
    saveBtn.disabled = false;
  })
  .catch((err) => setStatus({ key: 'loadFailed', params: { error: errorText(err) }, kind: 'error' }));
