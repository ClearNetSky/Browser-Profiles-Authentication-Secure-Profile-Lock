// Secure Profile Lock — What's New page logic.

(async () => {
  await i18nReady;
  // Viewing the page marks the announcement as seen and clears the badge.
  send('whatsnewSeen');

  $('openSettings').addEventListener('click', () => {
    location.href = chrome.runtime.getURL('html/options.html');
  });
  $('dismiss').addEventListener('click', closeThisTab);
})();
