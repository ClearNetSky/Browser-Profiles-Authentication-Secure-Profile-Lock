// Secure Profile Lock — toolbar popup logic.

(async () => {
  await i18nReady;

  const hero = $('hero');
  const mainBtn = $('mainBtn');
  const openPage = (page) => {
    chrome.tabs.create({ url: chrome.runtime.getURL(`html/${page}.html`) });
    window.close();
  };

  function render(name, titleKey, textKey, buttonKey, onClick) {
    hero.dataset.state = name;
    $('statusTitle').textContent = t(titleKey);
    $('statusText').textContent = textKey ? t(textKey) : '';
    if (!buttonKey) return;
    mainBtn.textContent = t(buttonKey);
    mainBtn.classList.remove('hidden');
    mainBtn.addEventListener('click', onClick);
  }

  const state = await send('getState');
  if (!state || !state.version) {
    render('none', 'status_unavailable', 'err_unreachable');
    return;
  }
  $('version').textContent = `v${state.version}`;

  if (!state.hasPassword) {
    render('none', 'status_no_password', 'status_no_password_text', 'btn_setup_password', () =>
      openPage('password-setup')
    );
  } else if (state.locked) {
    render('locked', 'status_locked', 'status_locked_text', 'btn_unlock', async () => {
      await send('openUnlock');
      window.close();
    });
  } else {
    render('ok', 'status_protected', 'status_protected_text', 'btn_lock_now', async () => {
      mainBtn.disabled = true;
      mainBtn.textContent = t('btn_locking');
      await send('lockNow');
      window.close();
    });
    $('menu').classList.remove('hidden');

    const commands = await chrome.commands.getAll();
    const lock = commands.find((c) => c.name === 'lock-now');
    if (lock && lock.shortcut) {
      $('shortcut').textContent = lock.shortcut;
      $('shortcut').classList.remove('hidden');
    }
  }

  if (state.whatsnewPending) {
    $('whatsnewBanner').classList.remove('hidden');
    $('whatsnewBanner').addEventListener('click', () => openPage('whatsnew'));
  }

  if (state.alert) {
    const when = new Date(state.alert.last).toLocaleString(uiLocale(), {
      dateStyle: 'medium',
      timeStyle: 'short'
    });
    $('alertText').textContent = `${t('alert_failed', state.alert.count)} ${t('alert_last', when)}`;
    $('alertBox').classList.remove('hidden');
    $('alertDismiss').addEventListener('click', async () => {
      await send('dismissAlert');
      $('alertBox').classList.add('hidden');
    });
  }

  $('changeBtn').addEventListener('click', () => openPage('password-setup'));
  $('settingsBtn').addEventListener('click', () => {
    chrome.runtime.openOptionsPage();
    window.close();
  });
})();
