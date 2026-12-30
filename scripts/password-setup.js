// Secure Profile Lock — password setup / change / reset screen logic.

(async () => {
  const form = $('passwordForm');
  const releaseSubmits = holdSubmits(form);
  await i18nReady;

  const card = $('card');
  const currentInput = $('currentPassword');
  const passwordInput = $('password');
  const confirmInput = $('confirmPassword');
  const hintInput = $('hint');
  const submitBtn = $('submitBtn');
  const message = $('message');
  const strength = $('strength');

  initEyes();

  // --- Mode: first setup, change, or reset after a recovery code --------------
  const state = (await send('getState')) || {};
  const resetMode = Boolean(state.hasPassword && state.resetAllowed);
  const changeMode = Boolean(state.hasPassword && !resetMode);
  const submitKey = state.hasPassword ? 'btn_update' : 'btn_save';

  if (state.hasPassword) {
    const title = t(resetMode ? 'reset_title' : 'change_title');
    $('pageTitle').textContent = title;
    $('pageSubtitle').textContent = t(resetMode ? 'reset_subtitle' : 'change_subtitle');
    document.title = `${title} — ${t('appName')}`;
    submitBtn.textContent = t(submitKey);
    $('currentField').classList.toggle('hidden', !changeMode);
  }
  // Somebody may have started typing already.
  if (document.activeElement === document.body) (changeMode ? currentInput : passwordInput).focus();

  // --- Strength meter ------------------------------------------------------------
  const COMMON = /^(password|passw0rd|qwerty|qwertyuiop|йцукен|пароль|admin|letmein|welcome|iloveyou|abc|123)/i;

  function scorePassword(pwd) {
    if (!pwd) return 0;
    if (pwd.length < 8 || COMMON.test(pwd) || new Set(pwd).size < 5) return 1;
    const kinds = [/\p{Ll}/u, /\p{Lu}/u, /\d/, /[^\p{L}\d]/u].filter((re) => re.test(pwd)).length;
    let score = 1;
    if (kinds >= 2 || pwd.length >= 12) score += 1;
    if (pwd.length >= 12 && kinds >= 2) score += 1;
    if (pwd.length >= 16 || (pwd.length >= 12 && kinds >= 3)) score += 1;
    return Math.min(score, 4);
  }
  const STRENGTH_KEYS = [null, 'strength_weak', 'strength_fair', 'strength_good', 'strength_strong'];

  passwordInput.addEventListener('input', () => {
    const score = scorePassword(passwordInput.value);
    strength.dataset.score = String(score);
    $('strengthLabel').textContent = score ? t(STRENGTH_KEYS[score]) : '';
  });

  // --- Submit ----------------------------------------------------------------------
  function fail(text, input, type) {
    setMessage(message, text, type || 'error');
    shake(card);
    if (input) input.focus();
  }

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (submitBtn.disabled) return;

    const password = passwordInput.value;
    const hint = hintInput.value.trim();
    if (changeMode && !currentInput.value) return fail(t('err_enter_current'), currentInput);
    if (password.length < 8) return fail(t('err_too_short'), passwordInput);
    if (password !== confirmInput.value) return fail(t('err_mismatch'), confirmInput);
    if (hint.toLowerCase().includes(password.toLowerCase())) {
      return fail(t('err_hint_equals'), hintInput);
    }

    submitBtn.disabled = true;
    submitBtn.textContent = t('btn_saving');
    const result = await send('setPassword', {
      password,
      hint,
      currentPassword: currentInput.value
    });
    submitBtn.disabled = false;
    submitBtn.textContent = t(submitKey);

    if (result && result.ok) {
      form.reset();
      showSuccess(result.recoveryCode);
    } else if (result && result.error === 'wrong-current') {
      currentInput.value = '';
      fail(
        describeFailure(result, 'err_wrong_current'),
        currentInput,
        result.cooldownMs ? 'warning' : 'error'
      );
    } else {
      fail(t(result ? 'err_save_failed' : 'err_unreachable'));
    }
  });

  // --- Success state ------------------------------------------------------------------
  function showSuccess(recoveryCode) {
    $('formState').classList.add('hidden');
    if (state.hasPassword) {
      $('successTitle').textContent = t('success_change_title');
      $('successText').textContent = t('success_change_text');
    }
    if (recoveryCode) {
      const block = $('recoveryBlock');
      initRecoveryBlock(block, recoveryCode);
      block.classList.remove('hidden');
    }
    $('successState').classList.remove('hidden');
  }

  $('doneBtn').addEventListener('click', closeThisTab);
  // The background script sends this tab to the lock screen together with the others.
  $('lockNowBtn').addEventListener('click', () => send('lockNow'));

  releaseSubmits();
})();
