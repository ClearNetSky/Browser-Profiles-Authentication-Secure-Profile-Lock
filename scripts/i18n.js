// Secure Profile Lock — language and theme for extension pages.
//
// By default strings come from chrome.i18n (browser UI language) and the theme
// follows the system. Both can be overridden; the choice is kept in
// chrome.storage.local. An overridden language is loaded from its _locales file,
// and missing keys fall back to chrome.i18n.
//
// Usage in HTML:
//   <span data-i18n="msgKey">fallback</span>
//   <input data-i18n-placeholder="msgKey">
//   <button data-i18n-aria="msgKey">
//   <body data-i18n-title="msgKey">   → sets document.title to "<msg> — <appName>"
//   <select id="langSelect">          → wired up automatically as the language switcher
//   <select id="themeSelect">         → wired up automatically as the theme switcher
//
// In scripts: await i18nReady, then t('msgKey') or t('msgKey', substitution) —
// %s in the message is replaced with the substitution.

const LANG_KEY = 'secure_profile_lang';
const THEME_KEY = 'secure_profile_theme';
const LANGUAGES = ['en', 'ru'];
const THEMES = ['auto', 'light', 'dark'];

let i18nDict = null; // null → chrome.i18n only
let uiPrefs = { lang: 'auto', theme: 'auto' };

function t(key, sub) {
  const msg = (i18nDict && i18nDict[key]) || chrome.i18n.getMessage(key) || '';
  return sub === undefined ? msg : msg.replace('%s', () => String(sub));
}

// Locale for dates and times: the interface language in the user's own regional
// variant, if there is one (en-GB users expect a 24-hour clock).
function uiLocale() {
  const lang = t('htmlLang') || 'en';
  return navigator.language.toLowerCase().startsWith(lang) ? navigator.language : lang;
}

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
}

async function loadPreferences() {
  try {
    const data = await chrome.storage.local.get([LANG_KEY, THEME_KEY]);
    if (THEMES.includes(data[THEME_KEY])) uiPrefs.theme = data[THEME_KEY];
    if (LANGUAGES.includes(data[LANG_KEY])) uiPrefs.lang = data[LANG_KEY];
    applyTheme(uiPrefs.theme);
    if (uiPrefs.lang !== 'auto') {
      const res = await fetch(chrome.runtime.getURL(`_locales/${uiPrefs.lang}/messages.json`));
      const json = await res.json();
      i18nDict = Object.fromEntries(Object.entries(json).map(([k, v]) => [k, v.message]));
    }
  } catch (e) {
    i18nDict = null; // fall back to the browser language
  }
}

function applyI18n() {
  document.documentElement.lang = t('htmlLang') || 'en';

  document.querySelectorAll('[data-i18n]').forEach((el) => {
    const msg = t(el.dataset.i18n);
    if (msg) el.textContent = msg;
  });
  document.querySelectorAll('[data-i18n-placeholder]').forEach((el) => {
    const msg = t(el.dataset.i18nPlaceholder);
    if (msg) el.placeholder = msg;
  });
  document.querySelectorAll('[data-i18n-aria]').forEach((el) => {
    const msg = t(el.dataset.i18nAria);
    if (msg) el.setAttribute('aria-label', msg);
  });

  const titleKey = document.body.dataset.i18nTitle;
  if (titleKey) document.title = `${t(titleKey)} — ${t('appName')}`;
}

function bindPreferences() {
  const lang = document.getElementById('langSelect');
  if (lang) {
    lang.value = uiPrefs.lang;
    lang.addEventListener('change', async () => {
      await chrome.storage.local.set({ [LANG_KEY]: lang.value });
      location.reload();
    });
  }
  const theme = document.getElementById('themeSelect');
  if (theme) {
    theme.value = uiPrefs.theme;
    theme.addEventListener('change', () => {
      applyTheme(theme.value);
      chrome.storage.local.set({ [THEME_KEY]: theme.value });
    });
  }
}

// Resolves once the page is translated. The stylesheet keeps the page invisible
// until then, so nobody sees a flash of the wrong language or theme.
const i18nReady = (async () => {
  const domReady = new Promise((resolve) => {
    if (document.readyState !== 'loading') resolve();
    else document.addEventListener('DOMContentLoaded', resolve, { once: true });
  });
  await Promise.all([loadPreferences(), domReady]);
  applyI18n();
  bindPreferences();
  document.documentElement.dataset.ready = '';
})();
