// Secure Profile Lock — helpers shared by the extension pages.

const $ = (id) => document.getElementById(id);

// Sends a request to the background worker. Resolves to null if it is unreachable.
async function send(action, params) {
  try {
    const result = await chrome.runtime.sendMessage({ action, ...params });
    return result === undefined ? null : result;
  } catch (e) {
    return null;
  }
}

function setMessage(el, text, type) {
  el.textContent = text || '';
  el.className = text ? `message ${type || 'error'}` : 'message hidden';
}

function shake(el) {
  el.classList.remove('shake');
  void el.offsetWidth; // force a reflow so the animation can replay
  el.classList.add('shake');
}

// On a slow computer a form can be submitted before its page is ready. The browser would then
// reload the page and lose the input. The returned function repeats such a submission; call it
// when the page is ready.
function holdSubmits(...forms) {
  let early = null;
  const hold = (e) => {
    e.preventDefault();
    e.stopImmediatePropagation();
    early = e.target;
  };
  forms.forEach((form) => form.addEventListener('submit', hold));
  return () => {
    forms.forEach((form) => form.removeEventListener('submit', hold));
    if (early) early.requestSubmit();
  };
}

// "45 s", "5 min"
function formatWait(ms) {
  const seconds = Math.ceil(ms / 1000);
  return seconds <= 90 ? t('time_seconds', seconds) : t('time_minutes', Math.ceil(seconds / 60));
}

// Error text for a failed password / recovery code check.
function describeFailure(result, wrongKey) {
  if (!result) return t('err_unreachable');
  if (result.cooldownMs) return t('cooldown', formatWait(result.cooldownMs));
  if (result.attemptsLeft) return `${t(wrongKey)} ${t('attempts_left', result.attemptsLeft)}`;
  return t(wrongKey);
}

// Adds a show/hide button to every <div class="input-wrap" data-eye>.
function initEyes() {
  document.querySelectorAll('[data-eye]').forEach((wrap) => {
    const input = wrap.querySelector('input');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'eye';
    btn.innerHTML =
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12s3.5-6.5 10-6.5S22 12 22 12s-3.5 6.5-10 6.5S2 12 2 12z"/><circle cx="12" cy="12" r="2.8"/><path class="eye-slash" d="M4 4l16 16"/></svg>';
    const set = (visible) => {
      input.type = visible ? 'text' : 'password';
      btn.classList.toggle('on', visible);
      btn.setAttribute('aria-label', t(visible ? 'aria_hide_password' : 'aria_show_password'));
    };
    set(false);
    btn.addEventListener('click', () => {
      set(input.type === 'password');
      input.focus();
    });
    // Never submit a visible password: Chrome remembers text fields for autofill.
    if (input.form) input.form.addEventListener('submit', () => set(false), true);
    wrap.append(btn);
  });
}

// Shows a freshly generated recovery code inside a [data-recovery] block.
function initRecoveryBlock(block, code) {
  const output = block.querySelector('.recovery-code');
  output.textContent = code;

  const copy = block.querySelector('[data-copy]');
  copy.textContent = t('btn_copy');
  copy.onclick = async () => {
    await navigator.clipboard.writeText(code).catch(() => {});
    copy.textContent = t('copied');
    setTimeout(() => (copy.textContent = t('btn_copy')), 1600);
  };

  block.querySelector('[data-download]').onclick = () => {
    const link = document.createElement('a');
    const text = `${t('appName')}\n${t('recovery_file_text')}\n\n${code}\n`;
    link.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
    link.download = 'secure-profile-lock-recovery.txt';
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  };
}

async function closeThisTab() {
  const tab = await chrome.tabs.getCurrent();
  if (tab) chrome.tabs.remove(tab.id);
}
