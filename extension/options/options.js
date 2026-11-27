// @ts-check
// Options page of the extension = nudgit's LLM settings. The stored API key
// is never put back into the form; validation and merging live in ../llm.js
// (shared with the service worker). Plain DOM, text via textContent only.

import { LLM_STORAGE_KEY, endpointOrigin, loadLlmSettings, mergeLlmSettings, normalizeLlmSettings, originPattern } from '../llm.js';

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
    prompt: 'Prompt',
    promptHint: 'Sent as system message before the text. Leave empty to send the text only.',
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
    prompt: 'Prompt',
    promptHint: 'Wird als System-Nachricht vor dem Text gesendet. Leer lassen, um nur den Text zu senden.',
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
const fields = { baseUrl: $('baseUrl'), apiKey: $('apiKey'), model: $('model'), prompt: $('prompt') };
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
  renderKeyState();
  setStatus(status);
}

function renderKeyState() {
  const hasKey = stored.apiKey !== '';
  fields.apiKey.placeholder = hasKey ? t('keySaved') : '';
  removeKeyBtn.hidden = !hasKey;
  $('keyHint').textContent = hasKey ? t('keyHintSaved') : t('keyHintNone');
}

function fillForm() {
  fields.baseUrl.value = stored.baseUrl;
  fields.apiKey.value = ''; // never prefilled
  fields.model.value = stored.model;
  fields.prompt.value = stored.prompt;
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
  for (const el of Object.values(fields)) el.classList.remove('invalid');
  const result = mergeLlmSettings(stored, {
    baseUrl: fields.baseUrl.value,
    apiKey: fields.apiKey.value,
    model: fields.model.value,
    prompt: fields.prompt.value,
  });
  if (!result.ok) {
    const field = /** @type {keyof typeof fields} */ (result.field);
    if (fields[field]) {
      fields[field].classList.add('invalid');
      fields[field].focus();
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

renderTexts();
saveBtn.disabled = true;
loadLlmSettings(api)
  .then((settings) => {
    stored = settings;
    fillForm();
    saveBtn.disabled = false;
  })
  .catch((err) => setStatus({ key: 'loadFailed', params: { error: errorText(err) }, kind: 'error' }));
