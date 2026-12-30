// Secure Profile Lock — content script.
//
// Covers a page with a lock overlay while the profile is locked. The page itself
// stays loaded underneath (hidden and inert), so unsaved text is still there after
// unlocking. The password is never typed here: the button opens the extension's own
// unlock page, which the website cannot observe.
//
// The script runs at document_start and may be injected again at any time. Its last
// expression resolves to true when the overlay is shown.

(() => {
  const GLOBAL = '__secureProfileLock';
  const HOST_TAG = 'secure-profile-lock';
  const HANDOVER = 'secure-profile-lock-handover';
  const MAX_REPAIRS = 50; // per second
  const HOUR = 3600 * 1000;

  const isAlive = () => {
    try {
      return Boolean(chrome.runtime && chrome.runtime.id);
    } catch (e) {
      return false;
    }
  };

  if (window.top !== window) return false;

  function create() {
    let host = null;
    let hideStyle = null;
    let observer = null;
    let lockedTitle = '';
    let savedTitle = null;
    let ownTitle = null; // the <title> element added by this script, if the page had none
    let pdfTitle = '';
    let nameTimer = 0;
    const html = (tag) => document.createElementNS('http://www.w3.org/1999/xhtml', tag);

    // A freshly started browser can load a page faster than the background script answers.
    // Until then the page stays invisible; see also unlocked.js.
    const veil = html('style');
    veil.textContent = ':root { opacity: 0 !important; }';
    const covered = document.querySelector(HOST_TAG);
    if ((document.readyState === 'loading' || covered) && document.documentElement) {
      document.documentElement.append(veil);
    }
    const unveil = () => veil.remove();

    // If the extension was updated while the page was locked, the script of the previous version
    // is still here, but cut off from the extension. It takes its overlay down when asked to. A
    // website cannot use this: the request is ignored as long as the extension is reachable.
    document.dispatchEvent(new Event(HANDOVER));
    document.addEventListener(HANDOVER, () => !isAlive() && hide());
    document.querySelectorAll(HOST_TAG).forEach((el) => el.remove());

    const CSS = `
      dialog {
        --bg: #0b1220; --glow: rgba(59, 130, 246, .20); --text: #eef2f8; --muted: #9aa8bd;
        box-sizing: border-box; position: fixed; inset: 0; margin: 0; padding: 24px; border: 0;
        width: 100vw; height: 100vh; max-width: none; max-height: none;
        display: flex; flex-direction: column; align-items: center; justify-content: center;
        text-align: center; color: var(--text); outline: none;
        background: radial-gradient(900px 520px at 50% -8%, var(--glow), transparent 65%), var(--bg);
        font: 16px/1.5 'Segoe UI Variable', 'Segoe UI', system-ui, -apple-system, Roboto, sans-serif;
      }
      dialog::backdrop { background: #0b1220; }
      dialog.light { --bg: #f3f6fb; --glow: rgba(59, 130, 246, .16); --text: #131c2b; --muted: #55637a; }
      .badge {
        width: 76px; height: 76px; border-radius: 24px; margin-bottom: 24px;
        display: grid; place-items: center; background: linear-gradient(145deg, #4f9cf0, #2563eb);
        box-shadow: 0 14px 34px rgba(37, 99, 235, .35);
      }
      svg { width: 36px; height: 36px; fill: none; stroke: #fff; stroke-width: 2;
            stroke-linecap: round; stroke-linejoin: round; }
      h1 { margin: 0 0 8px; font-size: 28px; font-weight: 650; letter-spacing: -.02em; }
      p { margin: 0 0 28px; color: var(--muted); max-width: 420px; }
      button {
        font: inherit; font-weight: 600; color: #fff; background: #2563eb; border: 0;
        border-radius: 12px; padding: 13px 28px; cursor: pointer;
      }
      button:hover { background: #1d4fd7; }
      button:focus-visible { outline: 3px solid rgba(96, 165, 250, .6); outline-offset: 2px; }
    `;

    function build(info) {
      host = html(HOST_TAG);
      // Inline !important wins over any stylesheet of the page.
      for (const [name, value] of [
        ['all', 'initial'],
        ['display', 'block'],
        ['visibility', 'visible'],
        ['position', 'fixed'],
        ['inset', '0'],
        ['opacity', '1'],
        ['z-index', '2147483647']
      ]) {
        host.style.setProperty(name, value, 'important');
      }

      const root = host.attachShadow({ mode: 'closed' });
      const style = html('style');
      style.textContent = CSS;

      const dialog = html('dialog');
      const light =
        info.theme === 'light' ||
        (info.theme !== 'dark' && matchMedia('(prefers-color-scheme: light)').matches);
      if (light) dialog.className = 'light';

      const badge = html('div');
      badge.className = 'badge';
      const svgNs = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(svgNs, 'svg');
      svg.setAttribute('viewBox', '0 0 24 24');
      svg.setAttribute('aria-hidden', 'true');
      for (const d of [
        'M6.5 10.5h11A2.5 2.5 0 0 1 20 13v5a2.5 2.5 0 0 1-2.5 2.5h-11A2.5 2.5 0 0 1 4 18v-5a2.5 2.5 0 0 1 2.5-2.5z',
        'M8 10.5V7a4 4 0 0 1 8 0v3.5',
        'M12 14.5v2'
      ]) {
        const path = document.createElementNS(svgNs, 'path');
        path.setAttribute('d', d);
        svg.append(path);
      }
      badge.append(svg);

      const title = html('h1');
      title.textContent = info.title;
      const text = html('p');
      text.textContent = info.subtitle;
      const button = html('button');
      button.type = 'button';
      button.textContent = info.button;
      button.addEventListener('click', () => {
        if (!isAlive()) {
          location.reload(); // the extension was removed or disabled
          return;
        }
        chrome.runtime.sendMessage({ action: 'openUnlock' }).catch(() => {});
        sync(); // in case the profile is unlocked already
      });

      dialog.append(badge, title, text, button);
      // Escape must not close the overlay.
      dialog.addEventListener('cancel', (e) => e.preventDefault());
      dialog.addEventListener('close', () => host && dialog.isConnected && dialog.showModal());
      root.append(style, dialog);
      host.openDialog = () => {
        if (dialog.open) dialog.close();
        else dialog.showModal();
      };

      hideStyle = html('style');
      hideStyle.textContent = `:root, :root *:not(${HOST_TAG}) { visibility: hidden !important; }`;
    }

    // Both functions return true if there was something to do.
    function attach() {
      const parent = document.documentElement;
      if (!parent || !host) return false;
      const lost = host.parentNode !== parent || hideStyle.parentNode !== parent;
      if (hideStyle.parentNode !== parent) parent.append(hideStyle);
      if (host.parentNode !== parent) {
        parent.append(host);
        // A modal dialog sits above everything, including fullscreen video and the
        // page's own dialogs, and makes the rest of the page inert.
        host.openDialog();
      }
      return lost;
    }

    function maskTitle() {
      if (document.title === lockedTitle) return false;
      const titleOf = () => document.head && document.head.querySelector('title');
      const existed = titleOf();
      savedTitle = pdfTitle || document.title;
      document.title = lockedTitle;
      if (!existed) ownTitle = titleOf();
      return true;
    }

    function watch(withTitle) {
      let repairs = 0;
      let since = 0;
      observer = new MutationObserver(() => {
        const lost = attach();
        const renamed = withTitle && maskTitle();
        if (!lost && !renamed) return;
        if (Date.now() - since > 1000) {
          since = Date.now();
          repairs = 0;
        }
        repairs += 1;
        if (repairs <= MAX_REPAIRS) return;
        // The page or another extension undoes every change at once, and going on would freeze
        // the tab. The title is not worth it; instead of a page that does not keep the overlay
        // the lock screen is shown.
        observer.disconnect();
        if (lost) chrome.runtime.sendMessage({ action: 'overlayRefused' }).catch(() => {});
        else watch(false);
      });
      observer.observe(document, { childList: true });
      if (document.documentElement) {
        observer.observe(document.documentElement, { childList: true });
      }
      if (withTitle && document.head) {
        observer.observe(document.head, { childList: true, subtree: true, characterData: true });
      }
    }

    // The viewer of a PDF names the tab when the file has arrived, maybe after the lock. The
    // document does not show that, only the browser knows the name.
    const isPdf = document.contentType === 'application/pdf';
    const pdfName = (info) => (isPdf && info.tabTitle !== lockedTitle ? info.tabTitle : '');

    // Asks for that name while the profile is locked, less and less often.
    function recheckName(delay) {
      clearTimeout(nameTimer);
      nameTimer = setTimeout(() => {
        if (host) sync().then(() => recheckName(Math.min(delay * 2, HOUR)));
      }, delay);
    }

    // Page shortcuts must not react to keys pressed on the lock screen.
    const swallowKeys = (e) => host && e.stopImmediatePropagation();
    for (const type of ['keydown', 'keypress', 'keyup']) {
      window.addEventListener(type, swallowKeys, true);
    }

    function show(info) {
      if (host) {
        attach();
        if (!pdfName(info)) return;
        pdfTitle = savedTitle = info.tabTitle;
        document.title = `${lockedTitle}\u200b`; // setting the same title again has no effect
        document.title = lockedTitle;
        return;
      }
      if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
      if (document.pictureInPictureElement) document.exitPictureInPicture().catch(() => {});
      document.querySelectorAll('video, audio').forEach((media) => {
        if (!media.paused && !media.srcObject) media.pause(); // calls keep running
      });
      lockedTitle = info.title;
      savedTitle = null;
      ownTitle = null;
      pdfTitle = pdfName(info);
      build(info);
      attach();
      maskTitle();
      watch(true);
      if (isPdf) recheckName(1000);
    }

    function hide() {
      if (!host) return;
      observer.disconnect();
      const oldHost = host;
      host = null;
      oldHost.remove();
      hideStyle.remove();
      if (!savedTitle && ownTitle) {
        ownTitle.remove(); // the page's own title came later or does not exist
      } else if (savedTitle !== null) {
        document.title = savedTitle;
      }
      // Versions before 3.0 replaced the page with an iframe — bring the page back.
      if (isAlive() && document.querySelector(`iframe[src^="${chrome.runtime.getURL('')}"]`)) {
        location.reload();
      }
    }

    let lastSync = 0;
    async function sync() {
      // A lock quickly followed by an unlock may be answered out of order: only the
      // newest question counts.
      lastSync += 1;
      const current = lastSync;
      let info;
      try {
        info = await chrome.runtime.sendMessage({ action: 'checkLockStatus' });
      } catch (e) {
        unveil();
        return false; // the extension was reloaded or removed
      }
      if (current !== lastSync) return Boolean(info && info.locked);
      if (!info || info.locked !== true) {
        // Anything but a clear "unlocked" leaves the overlay as it is.
        if (info && info.locked === false) {
          savedTitle = pdfName(info) || savedTitle;
          hide();
        }
        unveil();
        return false;
      }
      // HTML is not rendered inside standalone SVG and XML documents.
      if (!(document.documentElement instanceof HTMLElement)) return false;
      try {
        show(info);
        unveil();
        // The head may not have existed yet when the overlay was attached.
        if (!document.head) {
          document.addEventListener(
            'DOMContentLoaded',
            () => {
              if (!host) return;
              observer.disconnect();
              attach();
              maskTitle();
              watch(true);
            },
            { once: true }
          );
        }
        return true;
      } catch (e) {
        return false; // the background script redirects the tab instead
      }
    }

    chrome.runtime.onMessage.addListener((request) => {
      if (request && request.action === 'sync') sync();
    });
    // Pages that come back from the back/forward cache or wake up after a freeze may
    // have missed a lock or an unlock.
    window.addEventListener('pageshow', (e) => e.persisted && sync());
    document.addEventListener('prerenderingchange', () => sync());
    document.addEventListener('visibilitychange', () => {
      if (host && document.visibilityState === 'visible' && isAlive()) sync();
    });

    return { sync, isAlive, unveil };
  }

  if (!globalThis[GLOBAL] || !globalThis[GLOBAL].isAlive()) globalThis[GLOBAL] = create();
  return globalThis[GLOBAL].sync();
})();
