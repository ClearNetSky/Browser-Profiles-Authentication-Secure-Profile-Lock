# 🔒 Secure Profile Lock - Chrome Extension

[![Chrome Web Store Version](https://img.shields.io/chrome-web-store/v/aonieimkkkiknekpipfblglanjganbol?color=blue)](https://chrome.google.com/webstore/detail/browser-profiles-authenti/aonieimkkkiknekpipfblglanjganbol)
[![GitHub license](https://img.shields.io/badge/license-GPL%20v3-blue)](https://github.com/ClearNetSky/Browser-Profiles-Authentication-Secure-Profile-Lock/blob/main/LICENSE)
![Manifest Version](https://img.shields.io/badge/manifest-v3-important)

<div align="center">
  <img src="images/icon-128.png" alt="Secure Profile Lock Logo" width="128">
  <p><em>Password protection for browser profiles - Keep your browsing private and secure</em></p>
</div>

---

## 📖 Overview

**Secure Profile Lock** adds a password to your browser profile. It is meant for shared computers: family members, colleagues, or anyone who sits down at your desk cannot open your tabs, history or accounts without the password.

The profile locks every time the browser starts, on demand, and (if you want) after inactivity. All data is stored locally on your device - no servers, no cloud, no tracking.

## 🌟 Key Features

- 🔐 **Password-protected profile** - Locked by default on every browser start
- 📝 **Open pages survive a lock** - Tabs and unsaved text on websites are still there after you unlock
- 🧷 **Browser pages are locked too** - History, saved passwords, settings, bookmarks, the new tab page and local files
- 🆘 **Recovery code** - A one-time code unlocks the profile if you forget the password
- ⚡ **Lock on demand** - From the toolbar popup or with a shortcut (`Alt+Shift+L`)
- 😴 **Auto-lock (optional)** - After inactivity, or together with the computer's screen lock
- 🧹 **Auto-clear on lock (optional)** - Erase history, downloads, cache, cookies and form data on every lock
- 🛑 **Brute-force protection** - A pause after every 5 wrong attempts, from 30 seconds up to 1 hour
- 🔔 **Failed attempt alerts** - The popup tells you if somebody tried to guess the password
- 📋 **Activity log** - The last 50 locks, unlocks and failed attempts, stored only on your device
- 🧂 **Hashed storage** - Password and recovery code are kept as salted PBKDF2-SHA256 hashes, never in plaintext
- 🎨 **Light and dark themes**, English and Russian interface

## 🚀 Installation

### Option 1: Chrome Web Store (Recommended)

1. Visit the [Chrome Web Store page](https://chrome.google.com/webstore/detail/browser-profiles-authenti/aonieimkkkiknekpipfblglanjganbol)
2. Click **"Add to Chrome"**
3. Click **"Add extension"** in the confirmation dialog
4. Set up your password when prompted

### Option 2: Manual Installation (For Development)

1. **Clone the repository:**
   ```bash
   git clone https://github.com/ClearNetSky/Browser-Profiles-Authentication-Secure-Profile-Lock.git
   cd Browser-Profiles-Authentication-Secure-Profile-Lock
   ```

2. **Load the extension in Chrome** (version 114 or newer):
   - Open Chrome and navigate to `chrome://extensions/`
   - Enable **"Developer mode"** (toggle in top-right corner)
   - Click **"Load unpacked"**
   - Select the cloned repository folder

3. **Set up your password** on the page that opens automatically

To update a manual installation, replace the files and press the reload button (↻) on the extension's card. Restarting the browser is not enough: Chrome may keep running the old background script.

## 📱 How to Use

### First-Time Setup

1. After installation, the extension opens the **Password Setup** page
2. Enter a password (minimum 8 characters) and confirm it
3. (Optional) Add a password hint
4. **Save the recovery code.** It is shown only once - keep it outside this browser

### Daily Use

- **Locking:** automatic when the browser closes, or at any moment with `Alt+Shift+L` or the toolbar popup → **"Lock Now"**
- **Unlocking:** enter the password. Websites that were open stay loaded under the lock screen; pages opened while the profile was locked load after you unlock
- **Browser pages and local files** are replaced by the lock screen and opened again after you unlock. To keep local files loaded as well, turn on **"Allow access to file URLs"** on the extension's card in `chrome://extensions`

### Forgot the password?

Click **"Forgot password?"** on the lock screen and enter your recovery code (it also works during the pause after wrong attempts). You will be asked to choose a new password and will get a new code.

If you never created a code (for example, you set the password before version 3.0), create one in **Settings → Security**. Without a code the only way back in is to remove the extension and install it again.

### Settings

Open the toolbar popup → **"Settings"**:

| Section | What you can do |
| --- | --- |
| **Security** | Change the password, create a recovery code, change the shortcut, include incognito windows, turn protection off |
| **Auto-lock** | Lock after 1-120 minutes of inactivity (optionally waiting while audio or video is playing), lock together with the computer |
| **Privacy** | Choose which browsing data is erased on every lock |
| **Appearance** | Theme and language |
| **Activity** | Recent locks, unlocks and failed attempts |

Auto-lock and clearing are **off by default**. Chrome asks for the `idle` or `browsingData` permission the first time you enable them.

## 🔒 Security

### How it works

- **Locked by default.** The "unlocked" mark exists only in memory (`chrome.storage.session`) and disappears with the browser session, so a freshly started browser is locked before any page loads.
- **Password storage.** PBKDF2-SHA256, 600,000 iterations, random 16-byte salt. Hashes from older versions are strengthened automatically the next time you enter the password.
- **Isolation from websites.** Extension storage is not accessible from content scripts, and the password is only ever typed on the extension's own page, which websites cannot embed or observe.
- **Lock enforcement.** Loaded pages are covered by an overlay that hides the page and makes it inert; pages that do not accept it are replaced by the lock screen. New navigations are redirected to the lock screen and restored after unlocking, even if the browser was restarted in between. In a freshly started browser, websites stay invisible until the lock state has been checked.
- **Clear-on-lock.** Chrome does not let extensions run code when they are uninstalled. Erasing data at every lock gives the same result: a locked profile has nothing left to reveal.

### Limitations

This extension protects against casual access. It is not a replacement for a separate operating system account:

- ⚠️ Extensions cannot prevent their own removal. Anyone who can open `chrome://extensions` can remove or disable the extension - use **clear-on-lock** if that matters to you
- ⚠️ Someone with developer tools or access to your files can bypass the lock or read browser data directly. Your password itself cannot be recovered from storage
- ⚠️ The browser's own interface cannot be covered: the bookmarks bar, suggestions in the address bar and the side panel stay visible
- ⚠️ Incognito windows are included only if you allow the extension there. Browser pages and local files inside them are not covered
- ⚠️ Tabs of other extensions are not covered, except a new tab page that another extension supplies

For stronger protection, lock your operating system account when you leave the computer.

## 🛠️ Project Structure

```
Browser-Profiles-Authentication-Secure-Profile-Lock/
├── _locales/                 # English and Russian strings
├── base_script/
│   └── background.js         # Service worker: lock state, hashing, throttling, navigation, message API
├── html/
│   ├── unlock.html           # Lock screen
│   ├── password-setup.html   # Password setup / change / reset
│   ├── popup.html            # Toolbar popup
│   ├── options.html          # Settings
│   └── whatsnew.html         # Update announcement
├── images/                   # Icons
├── scripts/
│   ├── content.js            # Lock overlay for loaded pages
│   ├── unlocked.js           # Shows pages without delay while unlocked
│   ├── i18n.js               # Language and theme
│   ├── ui.js                 # Helpers shared by the pages
│   └── …                     # One script per page
├── styles/
│   └── styles.css            # Shared design system, light and dark
└── manifest.json             # Extension manifest (Manifest V3)
```

## ❓ FAQ & Troubleshooting

### Q: I forgot my password. How can I recover it?
**A:** Use your recovery code: **"Forgot password?"** on the lock screen. Without a code, remove the extension at `chrome://extensions` and install it again. Your bookmarks, history and accounts are not affected by that.

### Q: Can I use this on multiple profiles?
**A:** Yes. Each browser profile has its own password. Install the extension on each profile you want to protect.

### Q: Does this work in other browsers?
**A:** It is tested in Chrome and Microsoft Edge. Other Chromium-based browsers (Brave, Opera, Vivaldi) should work too. Firefox is not supported.

### Q: I updated from an earlier version. Do I need to do anything?
**A:** Your password and settings are kept. The browser may ask for the password once right after the update. We recommend creating a recovery code in Settings.

### Q: How do I turn the protection off?
**A:** **Settings → Security → Turn off protection**, or remove the extension.

### Q: The shortcut does not work.
**A:** Another program or extension may already use `Alt+Shift+L`. Choose a different one in **Settings → Security → Lock shortcut**.

### Q: Can the extension delete my history if someone uninstalls it to bypass the lock?
**A:** No extension can run code at the moment it is uninstalled. Turn on **"Clear browsing data when the profile locks"** instead: the data is erased at every lock, so there is nothing to find while the profile is locked.

### Q: Why does the extension ask for the browsingData / idle permission?
**A:** Only when you enable clearing on lock or auto-lock. If you never enable them, the permissions are never requested.

## 🤝 Contributing

Contributions are welcome:

1. **Fork the repository** and create a branch: `git checkout -b feature/AmazingFeature`
2. **Make your changes** and test them in Chrome, including a browser restart while locked
3. Add new interface strings to **both** files in `_locales/`
4. **Open a Pull Request**

## 📄 License

This project is licensed under the **GNU General Public License v3.0** - see the [LICENSE](LICENSE) file for details.

## 👨‍💻 Author

**Aristarh Ucolov**
- GitHub: [@AristarhUcolov](https://github.com/AristarhUcolov/)
- Email: aristarh.ucolov@gmail.com

---

<div align="center">
  <p>If you find this extension useful, please consider giving it a ⭐ on GitHub!</p>
  <p>Made with ❤️ by <a href="https://github.com/AristarhUcolov/">Aristarh Ucolov</a></p>
</div>
