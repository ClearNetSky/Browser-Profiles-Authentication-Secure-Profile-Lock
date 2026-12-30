// Secure Profile Lock — background service worker (Manifest V3)
//
// Storage layout
//
// chrome.storage.local (persistent, trusted contexts only):
//   secure_profile_password        legacy plaintext password (migrated away on first run)
//   secure_profile_pwd_hash        base64 PBKDF2-SHA256 hash
//   secure_profile_pwd_salt        base64 random salt (16 bytes)
//   secure_profile_pwd_iterations  PBKDF2 iteration count used for the stored hash
//   secure_profile_hint            optional password hint (plaintext)
//   secure_profile_recovery        { hash, salt, iterations, createdAt } recovery code
//   secure_profile_windows         ids of the windows open while the profile is unlocked
//   secure_profile_attempts        { count, lockedUntil, level } brute-force throttle state
//   secure_profile_settings        see DEFAULT_SETTINGS
//   secure_profile_log             last LOG_LIMIT security events
//   secure_profile_alert           { count, last } failed attempts to report to the owner
//   secure_profile_whatsnew        version string whose What's New page is pending
//   secure_profile_lang / _theme   interface preferences
//   redir_<uuid>                   { url, shown, at } where a locked tab returns to after
//                                  unlock; shown: the page was open, so the tab's history has it
//
// chrome.storage.session (memory only, wiped when the browser closes):
//   unlocked      true while the profile is unlocked. Absent means LOCKED, so a
//                 fresh browser session is locked before any code has run.
//   booted        marks that this session was already initialised
//   reset         true after a recovery code was used: a new password may be set
//   announce      true if the What's New page should open after the next unlock
//   tab_<id>      the redir_<uuid> key that belongs to a tab

const LEGACY_PASSWORD_KEY = 'secure_profile_password';
const HASH_KEY = 'secure_profile_pwd_hash';
const SALT_KEY = 'secure_profile_pwd_salt';
const ITERATIONS_KEY = 'secure_profile_pwd_iterations';
const HINT_KEY = 'secure_profile_hint';
const RECOVERY_KEY = 'secure_profile_recovery';
const WINDOWS_KEY = 'secure_profile_windows';
const ATTEMPTS_KEY = 'secure_profile_attempts';
const SETTINGS_KEY = 'secure_profile_settings';
const LOG_KEY = 'secure_profile_log';
const ALERT_KEY = 'secure_profile_alert';
const WHATSNEW_KEY = 'secure_profile_whatsnew';
const LANG_KEY = 'secure_profile_lang';
const THEME_KEY = 'secure_profile_theme';
const REDIRECT_PREFIX = 'redir_';

const UNLOCKED = 'unlocked';
const BOOTED = 'booted';
const RESET = 'reset';
const ANNOUNCE = 'announce';

const PBKDF2_ITERATIONS = 600000;
const MIN_PASSWORD_LENGTH = 8;
const MAX_ATTEMPTS = 5;
const COOLDOWNS_MS = [30, 60, 5 * 60, 15 * 60, 60 * 60].map((s) => s * 1000);
const LOG_LIMIT = 50;
const REDIRECT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const INJECT_TIMEOUT_MS = 15 * 1000;
const COVER_WAIT_MS = 1500;
const IDLE_ALARM = 'idle-recheck';
const UNLOCKED_SCRIPT = 'unlocked';

const ROOT_URL = chrome.runtime.getURL('');
const UNLOCK_URL = chrome.runtime.getURL('html/unlock.html');
const SETUP_URL = chrome.runtime.getURL('html/password-setup.html');
const OPTIONS_URL = chrome.runtime.getURL('html/options.html');
const WHATSNEW_URL = chrome.runtime.getURL('html/whatsnew.html');
const NEW_TAB_URL = 'chrome://newtab/';

const DEFAULT_SETTINGS = {
  clearOnLock: false,
  clearData: {
    history: true,
    downloads: true,
    cache: false,
    cookies: false,
    formData: false
  },
  idleLock: false,
  idleMinutes: 10,
  idleSkipMedia: true,
  screenLock: false
};

const local = chrome.storage.local;
const session = chrome.storage.session;

// Runs async jobs one after another. Read-modify-write sequences on storage go
// through a queue so parallel messages cannot overwrite each other.
function createQueue() {
  let tail = Promise.resolve();
  return (job) => {
    const run = tail.then(job, job);
    tail = run.catch(() => {});
    return run;
  };
}
const authQueue = createQueue();
const logQueue = createQueue();
const settingsQueue = createQueue();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Every call to the browser can take up to a second on a busy computer, and locking must not
// wait for that. What decides about a lock is therefore read from storage only once: nobody but
// this worker changes it. null means not read yet.
let unlocked = null;
let passwordExists = null;

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

function sanitizeSettings(input) {
  const src = input || {};
  const data = src.clearData || {};
  const bool = (value, fallback) => (typeof value === 'boolean' ? value : fallback);
  const d = DEFAULT_SETTINGS;
  return {
    clearOnLock: bool(src.clearOnLock, d.clearOnLock),
    clearData: Object.fromEntries(
      Object.entries(d.clearData).map(([key, fallback]) => [key, bool(data[key], fallback)])
    ),
    idleLock: bool(src.idleLock, d.idleLock),
    idleMinutes: Math.min(240, Math.max(1, parseInt(src.idleMinutes, 10) || d.idleMinutes)),
    idleSkipMedia: bool(src.idleSkipMedia, d.idleSkipMedia),
    screenLock: bool(src.screenLock, d.screenLock)
  };
}

async function getSettings() {
  return sanitizeSettings((await local.get(SETTINGS_KEY))[SETTINGS_KEY]);
}

function updateSettings(patch) {
  return settingsQueue(async () => {
    const current = await getSettings();
    const next = sanitizeSettings({
      ...current,
      ...patch,
      clearData: { ...current.clearData, ...((patch || {}).clearData || {}) }
    });
    await local.set({ [SETTINGS_KEY]: next });
    await applyIdleSettings();
    return next;
  });
}

// ---------------------------------------------------------------------------
// Security log
// ---------------------------------------------------------------------------

function logEvent(type, detail) {
  return logQueue(async () => {
    const log = (await local.get(LOG_KEY))[LOG_KEY] || [];
    log.push({ at: Date.now(), type, detail: detail || '' });
    await local.set({ [LOG_KEY]: log.slice(-LOG_LIMIT) });
  }).catch(() => {});
}

// Tells the owner about failed attempts made while the profile was locked. The
// owner's own typo right before the correct password is not worth an alert.
async function raiseAlertForFailures() {
  await logQueue(async () => {
    const log = (await local.get(LOG_KEY))[LOG_KEY] || [];
    const fails = [];
    for (let i = log.length - 1; i >= 0 && log[i].type !== 'unlock'; i -= 1) {
      if (log[i].type === 'fail') fails.push(log[i]);
    }
    const old = fails.some((f) => Date.now() - f.at > 2 * 60 * 1000);
    if (fails.length >= 3 || old) {
      await local.set({ [ALERT_KEY]: { count: fails.length, last: fails[0].at } });
    }
  }).catch(() => {});
}

// ---------------------------------------------------------------------------
// Crypto helpers
// ---------------------------------------------------------------------------

function bytesToBase64(bytes) {
  return btoa(String.fromCharCode(...bytes));
}

function base64ToBytes(str) {
  return Uint8Array.from(atob(str), (c) => c.charCodeAt(0));
}

async function deriveHash(secret, salt, iterations) {
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    keyMaterial,
    256
  );
  return bytesToBase64(new Uint8Array(bits));
}

async function hashSecret(secret) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return {
    hash: await deriveHash(secret, salt, PBKDF2_ITERATIONS),
    salt: bytesToBase64(salt),
    iterations: PBKDF2_ITERATIONS
  };
}

async function storePassword(password, hint) {
  const { hash, salt, iterations } = await hashSecret(password);
  await local.set({
    [HASH_KEY]: hash,
    [SALT_KEY]: salt,
    [ITERATIONS_KEY]: iterations,
    [HINT_KEY]: hint || ''
  });
  passwordExists = true;
  await local.remove(LEGACY_PASSWORD_KEY);
}

async function hasPassword() {
  if (passwordExists === null) {
    const data = await local.get([HASH_KEY, LEGACY_PASSWORD_KEY]);
    passwordExists ??= Boolean(data[HASH_KEY] || data[LEGACY_PASSWORD_KEY]);
  }
  return passwordExists;
}

async function checkPassword(input) {
  const data = await local.get([
    HASH_KEY,
    SALT_KEY,
    ITERATIONS_KEY,
    HINT_KEY,
    LEGACY_PASSWORD_KEY
  ]);
  if (data[HASH_KEY] && data[SALT_KEY]) {
    const iterations = data[ITERATIONS_KEY] || 310000;
    const hash = await deriveHash(input, base64ToBytes(data[SALT_KEY]), iterations);
    if (hash !== data[HASH_KEY]) return false;
    // Hashes made by older versions are strengthened on the next correct entry.
    if (iterations < PBKDF2_ITERATIONS) await storePassword(input, data[HINT_KEY]);
    return true;
  }
  return Boolean(data[LEGACY_PASSWORD_KEY]) && input === data[LEGACY_PASSWORD_KEY];
}

// Users upgrading from 1.x have a plaintext password in storage — replace it
// with a salted hash without changing the hint or lock state.
async function migrateLegacyPassword() {
  const data = await local.get([LEGACY_PASSWORD_KEY, HASH_KEY, HINT_KEY]);
  if (data[LEGACY_PASSWORD_KEY] && !data[HASH_KEY]) {
    await storePassword(data[LEGACY_PASSWORD_KEY], data[HINT_KEY]);
  }
}

// Recovery code: 20 symbols from a 32-letter alphabet without look-alikes
// (no I, O, 0, 1) = 100 bits of entropy. Only its hash is stored.
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function normalizeCode(code) {
  return String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

async function createRecoveryCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(20));
  const code = Array.from(bytes, (b) => CODE_ALPHABET[b & 31]).join('');
  await local.set({ [RECOVERY_KEY]: { ...(await hashSecret(code)), createdAt: Date.now() } });
  await logEvent('recovery-created');
  return code.match(/.{5}/g).join('-');
}

async function checkRecoveryCode(input) {
  const stored = (await local.get(RECOVERY_KEY))[RECOVERY_KEY];
  if (!stored) return false;
  const hash = await deriveHash(normalizeCode(input), base64ToBytes(stored.salt), stored.iterations);
  return hash === stored.hash;
}

// ---------------------------------------------------------------------------
// Brute-force throttling: every 5 misses start a cooldown, each longer than
// the previous one. A correct entry resets everything.
// ---------------------------------------------------------------------------

async function readAttempts() {
  const stored = (await local.get(ATTEMPTS_KEY))[ATTEMPTS_KEY] || {};
  const attempts = {
    count: stored.count || 0,
    lockedUntil: stored.lockedUntil || 0,
    level: stored.level || 0
  };
  // If the system clock was moved back, never wait longer than one cooldown.
  const longest = COOLDOWNS_MS[Math.max(0, Math.min(attempts.level, COOLDOWNS_MS.length) - 1)];
  attempts.lockedUntil = Math.min(attempts.lockedUntil, Date.now() + longest);
  return attempts;
}

async function getCooldown() {
  return Math.max(0, (await readAttempts()).lockedUntil - Date.now());
}

function throttled(check) {
  return authQueue(async () => {
    const attempts = await readAttempts();
    const waitMs = attempts.lockedUntil - Date.now();
    if (waitMs > 0) return { ok: false, cooldownMs: waitMs, attemptsLeft: 0 };

    if (await check()) {
      await local.remove(ATTEMPTS_KEY);
      return { ok: true };
    }

    await logEvent('fail');
    attempts.count += 1;
    if (attempts.count >= MAX_ATTEMPTS) {
      const cooldownMs = COOLDOWNS_MS[Math.min(attempts.level, COOLDOWNS_MS.length - 1)];
      await local.set({
        [ATTEMPTS_KEY]: {
          count: 0,
          lockedUntil: Date.now() + cooldownMs,
          level: attempts.level + 1
        }
      });
      return { ok: false, cooldownMs, attemptsLeft: 0 };
    }
    await local.set({ [ATTEMPTS_KEY]: attempts });
    return { ok: false, attemptsLeft: MAX_ATTEMPTS - attempts.count };
  });
}

const verifyPassword = (input) => throttled(() => checkPassword(String(input || '')));

// ---------------------------------------------------------------------------
// Lock state
// ---------------------------------------------------------------------------

async function isLocked() {
  if (unlocked === null) {
    const state = await session.get(UNLOCKED);
    unlocked ??= state[UNLOCKED] === true;
  }
  return !unlocked && (await hasPassword());
}

async function markUnlocked() {
  unlocked = true;
  await session.set({ [UNLOCKED]: true });
  syncUnlockedScript();
  await rememberWindows();
}

// While the profile is unlocked, unlocked.js shows new pages right away. It is never kept for
// the next browser session: a freshly started browser hides pages until the lock is checked.
// Callers do not wait for this: it must never hold up a lock or an unlock.
const scriptQueue = createQueue();
function syncUnlockedScript() {
  return scriptQueue(async () => {
    const wanted = !(await isLocked());
    const ids = [UNLOCKED_SCRIPT];
    const registered = (await chrome.scripting.getRegisteredContentScripts({ ids })).length > 0;
    if (registered && !wanted) await chrome.scripting.unregisterContentScripts({ ids });
    if (!registered && wanted) {
      await chrome.scripting.registerContentScripts([
        {
          id: UNLOCKED_SCRIPT,
          js: ['scripts/unlocked.js'],
          matches: ['<all_urls>'],
          runAt: 'document_start',
          persistAcrossSessions: false
        }
      ]);
    }
  }).catch(() => {}); // pages only appear a little later without it
}

// Updating the extension wipes session storage as well. To avoid locking people out
// in the middle of their work, the ids of the open windows are remembered while the
// profile is unlocked. The browser never reuses these ids after a restart, so finding
// one of them open proves that the same browser session is still running.
async function rememberWindows() {
  const windows = await chrome.windows.getAll({});
  await local.set({ [WINDOWS_KEY]: windows.map((w) => w.id) });
  if (await isLocked()) await local.remove(WINDOWS_KEY); // locked in the meantime
}

async function wasUnlockedInThisSession() {
  const known = (await local.get(WINDOWS_KEY))[WINDOWS_KEY] || [];
  if (!known.length) return false;
  const windows = await chrome.windows.getAll({});
  return windows.some((w) => known.includes(w.id));
}

// Which pages a locked profile must not show. Everything is blocked except:
//  - pages of other extensions, DevTools and about:blank;
//  - the extensions page, so that the owner always stays in control of what is
//    installed (Chrome Web Store policy);
//  - our own unlock and What's New pages.
function mustBlock(url) {
  if (!url) return false;
  if (url.startsWith(ROOT_URL)) {
    return url.startsWith(OPTIONS_URL) || url.startsWith(SETUP_URL);
  }
  if (/^(chrome-extension|extension|devtools|about|javascript):/i.test(url)) return false;
  return !/^[a-z]+:\/\/extensions(\/|\?|#|$)/i.test(url);
}

// Internal addresses of the new tab page are not meant to be opened directly.
function normalizeUrl(url) {
  return /^(chrome|edge):\/\/(newtab|new-tab-page|new-tab-page-third-party)(\/|$)/i.test(url) ||
    /^https:\/\/ntp\.msn\.com\//i.test(url)
    ? NEW_TAB_URL
    : url;
}

// Tabs cannot be changed while the user drags one, and Microsoft Edge does not remove an active
// new tab page: try again for a moment. Resolves to null after a failure.
async function insist(change) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      return (await change()) || true;
    } catch (e) {
      if (!/dragging|cannot be edited|cannot remove/i.test(String(e && e.message))) return null;
      await sleep(250);
    }
  }
  return null;
}
const updateTab = (tabId, props) => insist(() => chrome.tabs.update(tabId, props));

// Puts a new tab in the place of an existing one; without an address it is a new tab page.
// One at a time: every replacement shifts the positions of the other tabs.
const replaceQueue = createQueue();
function replaceTab(tabId, url) {
  const reuse = () => updateTab(tabId, { url: url || NEW_TAB_URL });
  return replaceQueue(async () => {
    const { windowId, index, active, pinned, groupId } = await chrome.tabs.get(tabId);
    const created = await chrome.tabs.create({ url, windowId, index, active, pinned });
    if (groupId > -1) await chrome.tabs.group({ tabIds: created.id, groupId }).catch(() => {});
    const removed = await insist(async () => {
      // The tab of a window that is just opening becomes active a little later.
      const { active: shown } = await chrome.tabs.get(tabId);
      if (shown) await chrome.tabs.update(created.id, { active: true });
      await chrome.tabs.remove(tabId);
    });
    if (removed) return;
    await chrome.tabs.remove(created.id);
    await reuse();
  }).catch(reuse);
}

// Remembers where a tab returns to after the unlock. The address is stored persistently
// under a random id kept in the tab's own URL, so tabs survive a browser restart that
// happens while the profile is locked.
async function saveAddress(tabId, url, shown) {
  const tabKey = 'tab_' + tabId;
  const known = (await session.get(tabKey))[tabKey];
  const key = known || REDIRECT_PREFIX + crypto.randomUUID();
  await session.set({ [tabKey]: key }); // first: marks the address as being in use
  const saving = local.set({ [key]: { url, shown, at: Date.now() } }).catch(() => {});
  return { lockUrl: `${UNLOCK_URL}?r=${key.slice(REDIRECT_PREFIX.length)}`, saving };
}

async function sendToUnlockPage(tabId, url, shown) {
  const address = normalizeUrl(url);
  // On a new tab page the cursor is in the address bar and would stay there: the password
  // would be typed into it and sent to a search engine. A tab of its own gets the focus.
  if (address === NEW_TAB_URL) {
    await replaceTab(tabId, UNLOCK_URL);
    return;
  }
  // The lock does not wait for the disk and works even if the disk is full.
  const { lockUrl, saving } = await saveAddress(tabId, address, shown);
  await updateTab(tabId, { url: lockUrl });
  await saving;
}

// Makes sure that a tab sent to the unlock page gets there. The Esc key stops a tab on its way
// and would keep the page open: a new tab takes its place then.
async function ensureArrival(tabId, isCurrent) {
  let tab = null;
  for (let i = 0; i < 100; i += 1) {
    tab = await chrome.tabs.get(tabId);
    if (!isCurrent()) return; // sent again by a newer navigation
    if (tab.status !== 'loading' && !tab.pendingUrl) break;
    await sleep(100);
  }
  if (!mustBlock(tab.url) || !(await isLocked()) || (await injectOverlay(tabId))) return;
  const { lockUrl, saving } = await saveAddress(tabId, normalizeUrl(tab.url), false);
  await session.remove('tab_' + tabId); // the address belongs to the new tab now
  await replaceTab(tabId, lockUrl);
  await saving;
}

// Two navigation events and a lock may ask for the same tab at once: they share one job.
const redirecting = new Map();
// Tabs that were sent to the unlock page and have not arrived yet.
const onTheWay = new Map();
function redirectToUnlock(tabId, url, shown) {
  // A page that is open already does not change anything: its tab has been sent away.
  if (!redirecting.has(tabId) && !(shown && onTheWay.has(tabId))) {
    const job = sendToUnlockPage(tabId, url, shown).finally(() => redirecting.delete(tabId));
    redirecting.set(tabId, job);
    const trip = job
      .then(() => ensureArrival(tabId, () => onTheWay.get(tabId) === trip))
      .catch(() => {}) // the tab was closed
      .then(() => onTheWay.get(tabId) === trip && onTheWay.delete(tabId));
    onTheWay.set(tabId, trip);
  }
  return redirecting.get(tabId);
}

// Shows the lock overlay on top of a loaded page, keeping the page (and any
// unsaved input) intact underneath. Resolves to false if the page refuses scripts.
// The timeout is generous because the fallback, a redirect, discards the page.
async function injectOverlay(tabId) {
  const injection = chrome.scripting
    .executeScript({ target: { tabId }, files: ['scripts/content.js'], injectImmediately: true })
    .then((results) => Boolean(results && results[0] && results[0].result === true))
    .catch(() => false);
  return Promise.race([injection, sleep(INJECT_TIMEOUT_MS).then(() => false)]);
}

async function coverTab(tab) {
  // Unloaded tabs are blocked by the navigation listener when they wake up.
  if (tab.id === undefined || tab.discarded || tab.status === 'unloaded') return;
  const url = tab.url || tab.pendingUrl || '';
  // An empty window may have been filled by the site that opened it (e.g. a print preview).
  if (!mustBlock(url) && !/^about:blank/i.test(url)) return;
  if (/^(https?|file|ftp|blob|about):/i.test(url) && (await injectOverlay(tab.id))) return;

  // Extension pages cannot be opened in incognito tabs.
  if (tab.incognito) return;
  const fresh = await chrome.tabs.get(tab.id).catch(() => null);
  if (!fresh || !mustBlock(fresh.url) || !(await isLocked())) return;
  await redirectToUnlock(fresh.id, fresh.url, true);
}

// Tabs are handled in parallel: one frozen tab must not delay the others.
async function coverAllTabs() {
  const tabs = await chrome.tabs.query({});
  await Promise.all(tabs.map((tab) => coverTab(tab).catch(() => {})));
}

// Opens a helper tab next to the current one: unlock.html?o=<id of the current tab>.
// After unlocking it closes and brings the user back to the page they were on.
async function openUnlockTab({ preferredWindowId, focus }) {
  const helperUrl = `${UNLOCK_URL}?o=`;
  const shows = (tab, url) => (tab.pendingUrl || tab.url || '').startsWith(url);
  const windows = await chrome.windows.getAll({ windowTypes: ['normal'] });
  const usable = windows.filter((w) => !w.incognito);
  const target =
    usable.find((w) => w.id === preferredWindowId) || usable.find((w) => w.focused) || usable[0];
  if (!target) {
    await chrome.windows.create({ url: `${helperUrl}0`, focused: focus });
    return;
  }

  const tabs = await chrome.tabs.query({ windowId: target.id });
  const active = tabs.find((t) => t.active);
  if (!active || !shows(active, UNLOCK_URL)) {
    const helper = tabs.find((t) => shows(t, helperUrl));
    if (helper) await chrome.tabs.remove(helper.id).catch(() => {}); // next to another page
    await chrome.tabs.create({
      url: helperUrl + (active ? active.id : 0),
      windowId: target.id,
      active: true,
      ...(active ? { index: active.index + 1, openerTabId: active.id } : {})
    });
  }
  if (focus && !target.focused) {
    await chrome.windows.update(target.id, { focused: true }).catch(() => {});
  }
}

// reason: manual | shortcut | idle | screen | windows | startup
async function lockProfile(reason) {
  if (!(await hasPassword())) return { ok: false, error: 'no-password' };
  // At startup the profile is already locked by default, but tabs still have to
  // be covered and data cleared.
  const alreadyLocked = reason !== 'startup' && (await isLocked());

  unlocked = false;
  await session.remove([UNLOCKED, RESET]);
  await local.remove(WINDOWS_KEY);
  syncUnlockedScript();
  if (!alreadyLocked) await logEvent('lock', reason);

  // A tab that does not respond must not hold up the unlock page.
  const covering = coverAllTabs();
  await Promise.race([covering, sleep(COVER_WAIT_MS)]);

  if (reason !== 'startup' && reason !== 'windows') {
    const windows = await chrome.windows.getAll({ windowTypes: ['normal'] });
    if (windows.length && (await isLocked())) {
      // Never pull the browser in front of another program on an automatic lock.
      const focus = reason === 'manual' || reason === 'shortcut';
      await openUnlockTab({ focus }).catch(() => {});
    }
  }

  await Promise.all([covering, alreadyLocked ? null : clearDataIfEnabled(reason)]);
  return { ok: true };
}

async function unlockProfile(method) {
  await markUnlocked();
  await raiseAlertForFailures();
  await logEvent('unlock', method);
  await refreshBadge();
  // Unlock pages restore their own tab, content scripts remove the overlay. Nobody
  // listening is a normal situation.
  chrome.runtime.sendMessage({ action: 'unlocked' }).catch(() => {});
  const tabs = await chrome.tabs.query({});
  for (const tab of tabs) {
    if (tab.id === undefined || tab.discarded) continue;
    chrome.tabs.sendMessage(tab.id, { action: 'sync' }, { frameId: 0 }).catch(() => {});
  }
  if ((await session.get(ANNOUNCE))[ANNOUNCE]) await announceUpdate();
}

async function announceUpdate() {
  await session.remove(ANNOUNCE);
  await chrome.tabs.create({ url: WHATSNEW_URL }).catch(() => {});
}

// Returns an unlock page's tab to where it was before the lock. The answer may leave the last
// step to the page: { url } to open or { back: true } to go back in the tab's history. If there
// is nothing to go back to, the page asks again, with the address only.
async function resumeTab(request, tab) {
  if (await isLocked()) return { ok: false };
  if (!tab || tab.id === undefined) return { ok: false };

  let address = request.url;
  if (/^[0-9a-f-]{36}$/i.test(request.id || '')) {
    const key = REDIRECT_PREFIX + request.id;
    const { url, shown } = (await local.get(key))[key] || {};
    await local.remove(key);
    await session.remove('tab_' + tab.id);
    // Web pages are opened by the unlock page itself with location.replace(), which
    // keeps the unlock screen out of the tab's back/forward history.
    if (/^https?:/i.test(url || '')) return { ok: true, url };
    // Any other page that was open is one step back in that history. For local files this is
    // the only way: browsers do not let extensions open them by address.
    if (shown !== false) return { ok: true, back: true, url };
    address = url;
  } else if (request.opened) {
    const siblings = await chrome.tabs.query({ windowId: tab.windowId });
    if (siblings.length > 1) {
      const origin = siblings.find((t) => t.id === Number(request.opened));
      if (origin && tab.active) await updateTab(origin.id, { active: true });
      await chrome.tabs.remove(tab.id).catch(() => {});
      return { ok: true };
    }
  }

  if (address && (await updateTab(tab.id, { url: address }))) return { ok: true };
  // A new tab page may belong to another extension, and browsers refuse to open its address
  // for us. A tab created without an address always shows the right page.
  await replaceTab(tab.id);
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Clear-on-lock (optional, requires the "browsingData" permission)
// ---------------------------------------------------------------------------

async function clearDataIfEnabled(reason) {
  const settings = await getSettings();
  if (!settings.clearOnLock || !chrome.browsingData) return;
  if (!Object.values(settings.clearData).some(Boolean)) return;
  // Addresses kept for tabs that no longer exist are history too. At startup the
  // restored tabs may not be listed yet, so nothing is removed then.
  if (settings.clearData.history && reason !== 'startup') await forgetClosedTabs();
  try {
    await chrome.browsingData.remove({ since: 0 }, settings.clearData);
  } catch (e) {
    // Never let a clearing failure prevent the lock itself.
  }
}

// ---------------------------------------------------------------------------
// Idle / screen auto-lock (optional, requires the "idle" permission)
// ---------------------------------------------------------------------------

async function applyIdleSettings() {
  if (!chrome.idle) return;
  const settings = await getSettings();
  chrome.idle.setDetectionInterval(settings.idleMinutes * 60);
  if (!settings.idleLock) chrome.alarms.clear(IDLE_ALARM).catch(() => {});
}

async function handleIdleState(state) {
  await boot;
  if (state === 'active') {
    chrome.alarms.clear(IDLE_ALARM).catch(() => {});
    return;
  }
  if (await isLocked()) return;
  const settings = await getSettings();

  if (state === 'locked') {
    if (settings.screenLock || settings.idleLock) await lockProfile('screen');
    return;
  }
  if (!settings.idleLock) return;
  if (settings.idleSkipMedia && (await chrome.tabs.query({ audible: true })).length) {
    // Something is playing — look again in a minute, no new idle event will come.
    chrome.alarms.create(IDLE_ALARM, { delayInMinutes: 1 });
    return;
  }
  await lockProfile('idle');
}

// chrome.idle exists only after the permission is granted. The listener is added
// on every worker start and also right when the permission arrives.
let idleListening = false;
function listenForIdle() {
  if (idleListening || !chrome.idle) return;
  idleListening = true;
  chrome.idle.onStateChanged.addListener(handleIdleState);
}
listenForIdle();
chrome.permissions.onAdded.addListener(() => {
  listenForIdle();
  applyIdleSettings();
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== IDLE_ALARM || !chrome.idle) return;
  const settings = await getSettings();
  handleIdleState(await chrome.idle.queryState(settings.idleMinutes * 60));
});

// ---------------------------------------------------------------------------
// Session start
// ---------------------------------------------------------------------------

async function savedAddresses() {
  const all = Object.entries(await local.get(null));
  return all.filter(([key]) => key.startsWith(REDIRECT_PREFIX));
}

async function forgetOldAddresses() {
  const old = (await savedAddresses()).filter(
    ([, value]) => !(Date.now() - value.at < REDIRECT_MAX_AGE_MS)
  );
  await local.remove(old.map(([key]) => key));
}

async function forgetClosedTabs() {
  const saved = await savedAddresses(); // read first: newer ones are left alone
  const inUse = await session.get(null);
  const tabs = await chrome.tabs.query({});
  const belongs = (key, tab) =>
    inUse['tab_' + tab.id] === key ||
    `${tab.url} ${tab.pendingUrl}`.includes(key.slice(REDIRECT_PREFIX.length));
  const orphans = saved.map(([key]) => key).filter((key) => !tabs.some((tab) => belongs(key, tab)));
  await local.remove(orphans);
}

async function startWorker() {
  // Content scripts run inside web pages: keep them away from the hash and state.
  try {
    await local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
  } catch (e) {
    // Not supported by this browser — everything else still works.
  }
  if ((await session.get(BOOTED))[BOOTED]) return false;
  await session.set({ [BOOTED]: true });

  await migrateLegacyPassword();
  await local.remove('secure_profile_locked'); // written by versions before 3.0
  if (await wasUnlockedInThisSession()) {
    unlocked = true;
    await session.set({ [UNLOCKED]: true });
    return false;
  }
  return isLocked();
}

// Every handler waits for this before it looks at the lock state.
const startup = startWorker().catch(() => false);
const boot = startup.then(() => {});

startup.then(async (freshLock) => {
  syncUnlockedScript();
  await applyIdleSettings();
  await refreshBadge();
  if (freshLock) {
    await lockProfile('startup');
    await forgetOldAddresses();
  }
});

// Locking at browser start needs no code of its own: a new session has no "unlocked"
// mark. The listener makes the browser start this worker right away, before the first
// page asks for it.
chrome.runtime.onStartup.addListener(() => boot);

chrome.runtime.onInstalled.addListener(async (details) => {
  await boot;
  if (details.reason === 'install') {
    chrome.tabs.create({ url: SETUP_URL }).catch(() => {});
    return;
  }
  if (details.reason === 'update') {
    const prevMajor = parseInt(details.previousVersion || '0', 10) || 0;
    if (prevMajor < 3) {
      await local.set({ [WHATSNEW_KEY]: chrome.runtime.getManifest().version });
      await refreshBadge();
      if (await isLocked()) await session.set({ [ANNOUNCE]: true });
      else await announceUpdate();
    }
  }
});

// With "continue running background apps" (and always on macOS) Chrome outlives its
// windows, so closing the last one has to lock the profile explicitly.
chrome.windows.onRemoved.addListener(async () => {
  await boot;
  if (await isLocked()) return;
  const windows = await chrome.windows.getAll({});
  if (windows.length === 0) await lockProfile('windows');
  else await rememberWindows();
});
chrome.windows.onCreated.addListener(async () => {
  await boot;
  if (!(await isLocked())) await rememberWindows();
});

// ---------------------------------------------------------------------------
// Navigation interception (registered at the top level so it survives
// service-worker restarts — MV3 workers are shut down when idle)
// ---------------------------------------------------------------------------

async function blockNavigation(details, shown) {
  const { tabId } = details;
  if (details.frameId !== 0 || details.documentLifecycle === 'prerender') return;
  // The way back to a local file leads through the tab's history: let it get there first.
  if (!shown && /^file:/i.test(details.url)) return;
  await boot;
  if (!(await isLocked())) return;
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab || tab.incognito) return; // incognito pages get the overlay instead
  const target = tab.pendingUrl || tab.url || '';
  // The page may open although its tab has been sent away already. Sending the tab again would
  // load the lock screen twice, and what was typed there would be lost.
  const leaving = shown && onTheWay.has(tabId);
  if (!leaving && target.startsWith(UNLOCK_URL)) return;
  // A new tab page supplied by another extension is reported under that extension's address.
  const url = normalizeUrl(target) === NEW_TAB_URL ? NEW_TAB_URL : details.url;
  if (!mustBlock(url)) return;
  if (!leaving) {
    await redirectToUnlock(tabId, url, shown);
  } else if (url !== NEW_TAB_URL) {
    await redirecting.get(tabId);
    await (await saveAddress(tabId, normalizeUrl(url), true)).saving; // it is in the history now
  }
}

// The first event is early enough to stop a page before it loads, but the browser does not
// send it for extension pages. The second one covers those.
chrome.webNavigation.onBeforeNavigate.addListener((details) => blockNavigation(details, false));
chrome.webNavigation.onCommitted.addListener((details) => blockNavigation(details, true));

// Microsoft Edge loads the new tab page in advance: both events come before its tab exists.
chrome.tabs.onCreated.addListener(async (tab) => {
  if (normalizeUrl(tab.url || '') !== NEW_TAB_URL) return;
  await boot;
  if (await isLocked()) await coverTab(tab);
});

chrome.tabs.onRemoved.addListener(async (tabId, info) => {
  // While the browser is closing, keep the saved address for session restore.
  if (info.isWindowClosing) return;
  const tabKey = 'tab_' + tabId;
  const key = (await session.get(tabKey))[tabKey];
  if (!key) return;
  await session.remove(tabKey);
  await local.remove(key);
});

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== 'lock-now') return;
  await boot;
  const result = await lockProfile('shortcut');
  if (!result.ok) chrome.tabs.create({ url: SETUP_URL }).catch(() => {});
});

// ---------------------------------------------------------------------------
// Toolbar badge and texts for the in-page overlay
// ---------------------------------------------------------------------------

async function refreshBadge() {
  const data = await local.get([WHATSNEW_KEY, ALERT_KEY]);
  let text = '';
  let color = '#3b82f6';
  if (!(await hasPassword()) || data[ALERT_KEY]) {
    text = '!';
    color = '#d97706';
  } else if (data[WHATSNEW_KEY]) {
    text = '1';
  }
  await chrome.action.setBadgeBackgroundColor({ color }).catch(() => {});
  await chrome.action.setBadgeText({ text }).catch(() => {});
}

async function getOverlayTexts() {
  const data = await local.get([LANG_KEY, THEME_KEY]);
  const lang = data[LANG_KEY];
  let dict = null;
  if (/^[a-z]{2}$/.test(lang || '')) {
    dict = await fetch(chrome.runtime.getURL(`_locales/${lang}/messages.json`))
      .then((res) => res.json())
      .catch(() => null);
  }
  const text = (key) => (dict && dict[key] && dict[key].message) || chrome.i18n.getMessage(key);
  return {
    title: text('unlock_title'),
    subtitle: text('overlay_text'),
    button: text('overlay_button'),
    theme: data[THEME_KEY] || 'auto'
  };
}

// ---------------------------------------------------------------------------
// Message API
// ---------------------------------------------------------------------------

function validateNewPassword(password, hint) {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) return 'too-short';
  if (String(hint || '').toLowerCase().includes(password.toLowerCase())) return 'hint-has-password';
  return '';
}

// Available to content scripts (web pages cannot reach this API at all).
const publicHandlers = {
  checkLockStatus: async (request, sender) => {
    const tabTitle = (sender.tab && sender.tab.title) || '';
    if (!(await isLocked())) return { locked: false, tabTitle };
    return { locked: true, tabTitle, ...(await getOverlayTexts()) };
  },

  // The page keeps removing the overlay: the lock screen takes its place.
  overlayRefused: async (request, sender) => {
    const { tab } = sender;
    if (tab && !tab.incognito && mustBlock(tab.url) && (await isLocked())) {
      await redirectToUnlock(tab.id, tab.url, true);
    }
    return { ok: true };
  },

  openUnlock: async (request, sender) => {
    if (await isLocked()) {
      await openUnlockTab({ preferredWindowId: sender.tab && sender.tab.windowId, focus: true });
    }
    return { ok: true };
  }
};

// Extension pages only.
const pageHandlers = {
  getState: async () => {
    const data = await local.get([WHATSNEW_KEY, RECOVERY_KEY, ALERT_KEY]);
    const locked = await isLocked();
    return {
      locked,
      hasPassword: await hasPassword(),
      hasRecovery: Boolean(data[RECOVERY_KEY]),
      resetAllowed: Boolean((await session.get(RESET))[RESET]),
      cooldownMs: await getCooldown(),
      whatsnewPending: Boolean(data[WHATSNEW_KEY]),
      alert: locked ? null : data[ALERT_KEY] || null,
      version: chrome.runtime.getManifest().version
    };
  },

  getHint: async () => (await local.get(HINT_KEY))[HINT_KEY] || '',

  verifyPassword: async (request) => {
    const result = await verifyPassword(request.password);
    if (result.ok) await unlockProfile('password');
    return result;
  },

  // Not throttled: 100 random bits cannot be guessed, and the owner must be able to get
  // in even if somebody else has caused a long pause.
  useRecoveryCode: async (request) => {
    if (!(await checkRecoveryCode(request.code))) {
      await logEvent('fail');
      return { ok: false };
    }
    await local.remove(ATTEMPTS_KEY);
    await session.set({ [RESET]: true });
    await unlockProfile('recovery');
    await chrome.tabs.create({ url: SETUP_URL }).catch(() => {});
    return { ok: true };
  },

  resumeTab: (request, sender) => resumeTab(request, sender.tab),

  lockNow: () => lockProfile('manual'),

  openUnlock: publicHandlers.openUnlock,

  whatsnewSeen: async () => {
    await local.remove(WHATSNEW_KEY);
    await refreshBadge();
    return { ok: true };
  }
};

// Extension pages only, and only while the profile is unlocked.
const ownerHandlers = {
  // Changing an existing password requires the current one, unless the owner has
  // just proved themselves with a recovery code.
  setPassword: async (request) => {
    const error = validateNewPassword(request.password, request.hint);
    if (error) return { ok: false, error };

    const existed = await hasPassword();
    const reset = Boolean((await session.get(RESET))[RESET]);
    if (existed && !reset) {
      const check = await verifyPassword(request.currentPassword);
      if (!check.ok) return { ...check, error: 'wrong-current' };
    }
    // Without this the profile would lock the moment its first password is saved.
    await markUnlocked();
    await storePassword(request.password, String(request.hint || '').slice(0, 120));
    await session.remove(RESET);
    await logEvent('password-set');
    await refreshBadge();
    // First password or used-up recovery code: hand out a fresh one.
    if (!existed || reset) return { ok: true, recoveryCode: await createRecoveryCode() };
    return { ok: true };
  },

  createRecoveryCode: async (request) => {
    const check = await verifyPassword(request.password);
    if (!check.ok) return check;
    return { ok: true, recoveryCode: await createRecoveryCode() };
  },

  disableProtection: async (request) => {
    const check = await verifyPassword(request.password);
    if (!check.ok) return check;
    await local.remove([
      HASH_KEY,
      SALT_KEY,
      ITERATIONS_KEY,
      LEGACY_PASSWORD_KEY,
      HINT_KEY,
      RECOVERY_KEY,
      ATTEMPTS_KEY,
      ALERT_KEY
    ]);
    passwordExists = false;
    await session.remove(RESET);
    await logEvent('password-removed');
    await refreshBadge();
    return { ok: true };
  },

  getSettings: () => getSettings(),

  setSettings: async (request) => ({ ok: true, settings: await updateSettings(request.settings) }),

  getLog: async () => (await local.get(LOG_KEY))[LOG_KEY] || [],

  clearLog: async () => {
    await logQueue(() => local.remove(LOG_KEY));
    return { ok: true };
  },

  dismissAlert: async () => {
    await local.remove(ALERT_KEY);
    await refreshBadge();
    return { ok: true };
  }
};

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  const action = request && request.action;
  const has = (group) => Object.prototype.hasOwnProperty.call(group, action);
  const fromOwnPage = String(sender.url || '').startsWith(ROOT_URL);

  let handler = null;
  if (has(publicHandlers)) handler = publicHandlers[action];
  else if (fromOwnPage && has(pageHandlers)) handler = pageHandlers[action];
  else if (fromOwnPage && has(ownerHandlers)) {
    handler = async (...args) =>
      (await isLocked()) ? { ok: false, error: 'locked' } : ownerHandlers[action](...args);
  }
  if (!handler) return false;

  boot
    .then(() => handler(request, sender))
    .then(sendResponse)
    .catch((e) => sendResponse({ ok: false, error: String(e) }));
  return true;
});
