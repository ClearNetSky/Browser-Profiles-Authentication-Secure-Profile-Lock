// Secure Profile Lock — settings page logic.
// Optional permissions (browsingData, idle) are requested only when the user turns
// the corresponding feature on.

(async () => {
  await i18nReady;

  let state = await send('getState');
  if (!state) {
    setMessage($('message'), t('err_unreachable'), 'error');
    return;
  }
  // The background script is replacing this page with the lock screen right now.
  if (state.locked) return;
  $('version').textContent = `v${state.version}`;
  initEyes();

  let toastTimer = null;
  function showToast(key) {
    $('toast').textContent = t(key);
    $('toast').classList.add('visible');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => $('toast').classList.remove('visible'), 1800);
  }

  // --- Security ----------------------------------------------------------------
  function renderSecurity() {
    $('passwordStatus').textContent = t(state.hasPassword ? 'password_on' : 'password_off');
    $('passwordBtn').textContent = t(state.hasPassword ? 'btn_change' : 'btn_setup_password');
    $('passwordBtn').classList.toggle('btn-ghost', state.hasPassword);
    $('recoveryStatus').textContent = t(state.hasRecovery ? 'recovery_on' : 'recovery_off');
    $('recoveryBtn').textContent = t(state.hasRecovery ? 'btn_new_code' : 'btn_create');
    document.querySelectorAll('.needs-password').forEach((row) => {
      row.classList.toggle('hidden', !state.hasPassword);
    });
  }
  renderSecurity();

  $('passwordBtn').addEventListener('click', () => {
    location.href = chrome.runtime.getURL('html/password-setup.html');
  });

  async function renderBrowserStatus() {
    const command = (await chrome.commands.getAll()).find((c) => c.name === 'lock-now');
    $('shortcutStatus').textContent = (command && command.shortcut) || t('shortcut_none');
    const allowed = await chrome.extension.isAllowedIncognitoAccess();
    $('incognitoStatus').textContent = t(allowed ? 'incognito_on' : 'incognito_off');
  }
  renderBrowserStatus();
  window.addEventListener('focus', renderBrowserStatus);

  $('shortcutBtn').addEventListener('click', () => {
    chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
  });
  $('incognitoBtn').addEventListener('click', () => {
    chrome.tabs.create({ url: `chrome://extensions/?id=${chrome.runtime.id}` });
  });

  // --- Password confirmation dialog ------------------------------------------------
  const dialog = $('confirmDialog');
  let onConfirm = null;

  function askPassword({ title, text, button, danger, run }) {
    $('confirmTitle').textContent = t(title);
    $('confirmText').textContent = t(text);
    $('confirmSubmit').textContent = t(button);
    $('confirmSubmit').classList.toggle('btn-danger', Boolean(danger));
    $('confirmForm').reset();
    $('confirmForm').classList.remove('hidden');
    $('recoveryBlock').classList.add('hidden');
    setMessage($('confirmMessage'));
    onConfirm = run;
    dialog.showModal();
    $('confirmPassword').focus();
  }

  $('confirmCancel').addEventListener('click', () => dialog.close());
  $('recoveryDone').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => {
    $('confirmForm').reset();
    $('recoveryBlock').querySelector('.recovery-code').textContent = '';
  });
  // A stray Escape must not lose a code that is shown only once.
  dialog.addEventListener('cancel', (e) => {
    if (!$('recoveryBlock').classList.contains('hidden')) e.preventDefault();
  });

  $('confirmForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = $('confirmPassword');
    if (!input.value) {
      setMessage($('confirmMessage'), t('err_enter_current'), 'error');
      input.focus();
      return;
    }
    $('confirmSubmit').disabled = true;
    const result = await onConfirm(input.value);
    $('confirmSubmit').disabled = false;
    if (!result || !result.ok) {
      setMessage($('confirmMessage'), describeFailure(result, 'err_wrong_current'), 'error');
      input.value = '';
      input.focus();
      return;
    }
    state = (await send('getState')) || state;
    renderSecurity();
    renderLog();
  });

  $('recoveryBtn').addEventListener('click', () => {
    askPassword({
      title: 'recovery_code',
      text: state.hasRecovery ? 'recovery_replace_text' : 'recovery_create_text',
      button: 'btn_create',
      run: async (password) => {
        const result = await send('createRecoveryCode', { password });
        if (result && result.ok) {
          initRecoveryBlock($('recoveryBlock'), result.recoveryCode);
          $('confirmForm').classList.add('hidden');
          $('recoveryBlock').classList.remove('hidden');
        }
        return result;
      }
    });
  });

  $('disableBtn').addEventListener('click', () => {
    askPassword({
      title: 'row_disable',
      text: 'disable_confirm_text',
      button: 'btn_turn_off',
      danger: true,
      run: async (password) => {
        const result = await send('disableProtection', { password });
        if (result && result.ok) {
          dialog.close();
          showToast('protection_off');
        }
        return result;
      }
    });
  });

  // --- Settings ------------------------------------------------------------------------
  const minutes = $('idleMinutes');
  const settings = await send('getSettings');
  const options = new Set([1, 2, 5, 10, 15, 30, 60, 120, settings.idleMinutes]);
  [...options]
    .sort((a, b) => a - b)
    .forEach((value) => minutes.add(new Option(t('time_minutes', value), String(value))));

  const dataBoxes = {
    history: $('dataHistory'),
    downloads: $('dataDownloads'),
    cache: $('dataCache'),
    cookies: $('dataCookies'),
    formData: $('dataFormData')
  };
  const switches = {
    idleLock: $('idleLock'),
    idleSkipMedia: $('idleSkipMedia'),
    screenLock: $('screenLock'),
    clearOnLock: $('clearOnLock')
  };
  const permissionFor = { idleLock: 'idle', screenLock: 'idle', clearOnLock: 'browsingData' };

  for (const [key, el] of Object.entries(switches)) {
    const permission = permissionFor[key];
    // A permission can be revoked in the browser; the switch must tell the truth.
    const available =
      !permission || (await chrome.permissions.contains({ permissions: [permission] }));
    el.checked = settings[key] && available;
    // Otherwise the feature would silently come back together with the permission.
    if (settings[key] && !available) await send('setSettings', { settings: { [key]: false } });
  }
  for (const [key, box] of Object.entries(dataBoxes)) box.checked = settings.clearData[key];
  minutes.value = String(settings.idleMinutes);
  updateSubOptions();

  function updateSubOptions() {
    for (const [id, on] of [
      ['idleOptions', switches.idleLock.checked],
      ['clearDataOptions', switches.clearOnLock.checked]
    ]) {
      $(id).classList.toggle('disabled', !on);
      $(id)
        .querySelectorAll('input, select')
        .forEach((el) => (el.disabled = !on));
    }
  }

  async function save(patch) {
    const result = await send('setSettings', { settings: patch });
    if (result && result.ok) showToast('options_saved');
    else setMessage($('message'), t('err_unreachable'), 'error');
  }

  for (const [key, el] of Object.entries(switches)) {
    el.addEventListener('change', async () => {
      setMessage($('message'));
      const permission = permissionFor[key];
      if (el.checked && permission) {
        const granted = await chrome.permissions
          .request({ permissions: [permission] })
          .catch(() => false);
        if (!granted) {
          el.checked = false;
          setMessage($('message'), t('permission_denied'), 'warning');
          $('message').scrollIntoView({ block: 'center' });
          return;
        }
      }
      updateSubOptions();
      save({ [key]: el.checked });
    });
  }
  for (const [key, box] of Object.entries(dataBoxes)) {
    box.addEventListener('change', () => save({ clearData: { [key]: box.checked } }));
  }
  minutes.addEventListener('change', () => save({ idleMinutes: Number(minutes.value) }));

  // --- Activity log --------------------------------------------------------------------------
  async function renderLog() {
    const events = (await send('getLog')) || [];
    const list = $('log');
    list.textContent = '';
    $('clearLogBtn').classList.toggle('hidden', !events.length);
    if (!events.length) {
      const empty = document.createElement('li');
      empty.className = 'log-empty';
      empty.textContent = t('log_empty');
      list.append(empty);
      return;
    }
    for (const event of events.reverse()) {
      const item = document.createElement('li');
      item.dataset.type = event.type;
      const text = document.createElement('span');
      const base = t(`log_${event.type.replace(/-/g, '_')}`);
      const detail = event.detail ? t(`log_by_${event.detail}`) : '';
      text.textContent = detail ? `${base} · ${detail}` : base;
      const time = document.createElement('time');
      time.textContent = new Date(event.at).toLocaleString(uiLocale(), {
        dateStyle: 'medium',
        timeStyle: 'short'
      });
      item.append(text, time);
      list.append(item);
    }
  }
  renderLog();

  $('clearLogBtn').addEventListener('click', async () => {
    await send('clearLog');
    renderLog();
  });

  // --- Highlight the visible section in the sidebar -----------------------------------------------
  const links = new Map(
    [...document.querySelectorAll('#nav a')].map((a) => [a.getAttribute('href').slice(1), a])
  );
  const mark = (id) => links.forEach((a, key) => a.classList.toggle('active', key === id));
  const onScroll = () => {
    const sections = [...links.keys()].map((id) => $(id));
    const atEnd = innerHeight + scrollY >= document.documentElement.scrollHeight - 4;
    const passed = sections.filter((s) => s.getBoundingClientRect().top < innerHeight * 0.35);
    mark((atEnd && scrollY > 0 ? sections.at(-1) : passed.at(-1) || sections[0]).id);
  };
  addEventListener('scroll', onScroll, { passive: true });
  onScroll();
})();
