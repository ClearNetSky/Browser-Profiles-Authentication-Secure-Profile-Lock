// Secure Profile Lock — unlock screen logic.
//
// URL parameters:
//   ?r=<id>  the tab was redirected here; <id> refers to its original address
//   ?o=<id>  the tab was opened only to enter the password; it closes afterwards and
//            returns to the tab with this id
//   none     the tab was a new tab page

(async () => {
  const params = new URLSearchParams(location.search);
  let submitting = false;
  let leaving = false;
  let cooldownTimer = null;
  let cooldownUntil = 0;
  let hintText = '';
  const releaseSubmits = holdSubmits($('unlockForm'), $('recoveryForm'));

  // --- Leave the lock screen -------------------------------------------------
  // Resolves to false if there is no page to go back to. The browser does not report that, but
  // otherwise the tab is soon on its way to another address.
  async function stepBack() {
    if (history.length < 2) return false;
    history.back();
    for (let i = 0; i < 50; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const tab = await chrome.tabs.getCurrent();
      if (tab && tab.pendingUrl) return true;
    }
    return false;
  }

  async function leave() {
    if (leaving) return true;
    leaving = true;
    let result = await send('resumeTab', { id: params.get('r'), opened: params.get('o') });
    if (result && result.back && !(await stepBack())) {
      result = await send('resumeTab', { url: result.url });
    }
    leaving = Boolean(result && result.ok);
    if (leaving && result.url && !result.back) location.replace(result.url);
    return leaving;
  }

  // Another tab was used to unlock the profile.
  chrome.runtime.onMessage.addListener((request) => {
    if (request && request.action === 'unlocked' && !submitting) leave();
  });

  await i18nReady;
  const state = await send('getState');
  // E.g. a lock screen brought back by "reopen closed tab" while already unlocked.
  if (state && state.locked === false && (await leave())) return;

  const card = $('card');
  const form = $('unlockForm');
  const recoveryForm = $('recoveryForm');
  const passwordInput = $('password');
  const recoveryInput = $('recoveryCode');
  const submitBtn = $('submitBtn');
  const recoveryBtn = $('recoveryBtn');
  const message = $('message');
  const hint = $('hint');
  const hintToggle = $('hintToggle');
  const forgotBtn = $('forgotBtn');

  initEyes();
  passwordInput.focus();

  // --- Clock -------------------------------------------------------------------
  const tickClock = () => {
    const now = new Date();
    $('clockTime').textContent = now.toLocaleTimeString(uiLocale(), {
      hour: 'numeric',
      minute: '2-digit'
    });
    $('clockDate').textContent = now.toLocaleDateString(uiLocale(), {
      weekday: 'long',
      day: 'numeric',
      month: 'long'
    });
  };
  tickClock();
  setInterval(tickClock, 1000);

  // --- Keep curious visitors out of the developer tools --------------------------
  // Not a security boundary (the browser menu still has them), just less inviting.
  document.addEventListener('contextmenu', (e) => {
    if (!(e.target instanceof HTMLInputElement)) e.preventDefault();
  });
  document.addEventListener('keydown', (e) => {
    const devtools = e.code === 'F12' || (e.ctrlKey && e.shiftKey && /^Key[IJC]$/.test(e.code));
    if (devtools) e.preventDefault();
  });

  // --- Hint (revealed on demand) ---------------------------------------------------
  send('getHint').then((text) => {
    hintText = typeof text === 'string' ? text : '';
    hint.textContent = hintText;
    hintToggle.classList.toggle('hidden', !hintText || form.classList.contains('hidden'));
  });
  hintToggle.addEventListener('click', () => {
    const hidden = hint.classList.toggle('hidden');
    hintToggle.textContent = t(hidden ? 'show_hint' : 'hide_hint');
  });

  // --- Caps Lock indicator -----------------------------------------------------------
  const updateCaps = (e) => {
    if (typeof e.getModifierState === 'function') {
      $('capsWarning').classList.toggle('hidden', !e.getModifierState('CapsLock'));
    }
  };
  passwordInput.addEventListener('keydown', updateCaps);
  passwordInput.addEventListener('keyup', updateCaps);

  // --- Password / recovery code switch --------------------------------------------------
  forgotBtn.addEventListener('click', () => {
    if (!state || !state.hasRecovery) {
      setMessage(message, t('forgot_no_code'), 'info');
      return;
    }
    const recovery = recoveryForm.classList.toggle('hidden') === false;
    form.classList.toggle('hidden', recovery);
    hintToggle.classList.toggle('hidden', recovery || !hintText);
    hint.classList.add('hidden');
    hintToggle.textContent = t('show_hint');
    $('subtitle').textContent = t(recovery ? 'recovery_prompt' : 'unlock_subtitle');
    forgotBtn.textContent = t(recovery ? 'use_password' : 'forgot_password');
    setMessage(message);
    if (cooldownTimer) showCooldown();
    (recovery ? recoveryInput : passwordInput).focus();
  });

  // --- Submit -----------------------------------------------------------------------------
  async function submit(input, action, param, emptyKey, wrongKey) {
    if (submitting || input.disabled) return;
    if (!input.value.trim()) {
      setMessage(message, t(emptyKey), 'error');
      shake(card);
      input.focus();
      return;
    }

    setBusy(true);
    const result = await send(action, { [param]: input.value });
    if (result && result.ok) {
      input.value = '';
      card.classList.add('unlocked');
      $('links').classList.add('hidden');
      hint.classList.add('hidden');
      setMessage(message, t('msg_unlocked'), 'success');
      setTimeout(async () => {
        if (!(await leave())) location.reload(); // locked again in the meantime
      }, 450);
      return;
    }

    setBusy(false);
    shake(card);
    if (result && result.cooldownMs) {
      startCooldown(result.cooldownMs);
    } else {
      setMessage(message, describeFailure(result, wrongKey), 'error');
    }
    if (result && action === 'verifyPassword') input.value = '';
    input.focus();
  }

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    submit(passwordInput, 'verifyPassword', 'password', 'err_enter_password', 'err_wrong_password');
  });
  recoveryForm.addEventListener('submit', (e) => {
    e.preventDefault();
    submit(recoveryInput, 'useRecoveryCode', 'code', 'err_enter_code', 'err_wrong_code');
  });

  function setBusy(busy) {
    submitting = busy;
    for (const btn of [submitBtn, recoveryBtn]) {
      btn.disabled = busy || (btn === submitBtn && Boolean(cooldownTimer));
      btn.textContent = t(busy ? 'btn_unlocking' : 'btn_unlock');
    }
  }

  // --- Cooldown (password only: the recovery code keeps working) ---------------------------
  function startCooldown(ms) {
    cooldownUntil = Date.now() + ms;
    passwordInput.disabled = true;
    submitBtn.disabled = true;
    clearInterval(cooldownTimer);
    cooldownTimer = setInterval(showCooldown, 500);
    showCooldown();
  }

  function showCooldown() {
    const passwordMode = !form.classList.contains('hidden');
    const left = cooldownUntil - Date.now();
    if (left > 0) {
      if (passwordMode) setMessage(message, t('cooldown', formatWait(left)), 'warning');
      return;
    }
    clearInterval(cooldownTimer);
    cooldownTimer = null;
    passwordInput.disabled = false;
    submitBtn.disabled = submitting;
    if (passwordMode) {
      setMessage(message);
      passwordInput.focus();
    }
  }
  // A cooldown started in another tab or before a reload is still running.
  if (state && state.cooldownMs > 0) startCooldown(state.cooldownMs);

  releaseSubmits();
})();
