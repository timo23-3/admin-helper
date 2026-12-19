# Admin Helper

A native Mac chat app for everyday admin (mail, deadlines, forms, research, letters), running headless
[Claude Code](https://claude.com/claude-code) underneath. It reads your mail, calendar, WhatsApp and files through
read-only tools, keeps a to-do list, and asks for your approval (Touch ID) before anything is sent or changed.
Developer notes: [DEVELOPING.md](DEVELOPING.md).

## Install on a Mac

You need macOS 12 or later, [Claude Code](https://claude.com/claude-code) installed and signed in (run `claude` once), and
Apple's command line tools (`xcode-select --install`). Python from [Homebrew](https://brew.sh) is recommended
(`brew install python`). The app expects to live in exactly this folder:

```
git clone <this repository's URL> ~/Documents/AdminHelper
cd ~/Documents/AdminHelper
calkit/build.sh        # calendar
vault/build.sh         # Mail Vault: keeps mail passwords, asks for Touch ID
app/build.sh           # the app itself, installed in /Applications
```

Then open **Admin Helper** and connect your mail accounts in Settings. WhatsApp is optional and needs `wasync/build.sh` plus
your own code-signing certificate, see [DEVELOPING.md](DEVELOPING.md).

## Android app (optional)

Write to Admin Helper from your phone. No account, no server and no VPN: the phone talks to your own Mac over your Wi-Fi.

1. On the phone (Android 9 or later), open the [latest release](../../releases/latest) and download `AdminHelper.apk`.
2. Open the file. Android asks once whether your browser may install apps: allow it, then tap **Install**.
3. On the Mac: **Admin Helper → Settings → Phone → Connect a phone**. Phone and Mac must be on the same Wi-Fi.
4. In the phone app, scan the QR code. Done.

Good to know:

- **Away from home or Mac off:** you can still write and read saved chats. Messages wait on the phone and go to the Mac once both
  are on the same Wi-Fi again and the Mac is awake. If your Claude limit is used up, they wait under "Waiting for credits".
- Guest, school and office networks often keep devices apart; the phone can't reach the Mac there.
- Text only for now. Approvals (sending mail, changes) stay on the Mac.
- The connection is encrypted and only phones you paired get in. Remove one in Settings → Phone.
- Every phone needs its own Mac with Admin Helper; the Android app does nothing alone.

To build it yourself: `android/build.sh` (needs the Android SDK, see [DEVELOPING.md](DEVELOPING.md)).

## Your profile (what it knows about you)

Admin Helper keeps its own memory about **you** in `profile/` (Markdown files; one topic per file, `index.md` lists them).
It does not depend on Claude Code's auto-memory. `profile/` and `data/` are git-ignored, so your personal data is never committed.

```
bin/profile-setup                  # create profile/ from profile-template/
bin/profile-setup --import-claude  # optional: let Claude copy what it already learned about you from its memory
```

Or skip it: a fresh chat notices the empty profile and asks you a few questions, then saves the answers. Details and file format:
[profile-template/README.md](profile-template/README.md).

Also set your calendar in `data/settings.json` (`"default_calendar": "<calendar name>"`, see `bin/cal calendars`). Optional: `"timezone": "Area/City"` (default: the Mac's own timezone).

Personal overrides live in one git-ignored folder, `local/`. Copy `local.example/` to `local/` and edit: `providers.json` (extra mail providers), `vault.json` (`mail_font`), `date-hints.json` (extra month names and start-date words for the to-do date detection). The first two are compiled into the vault by `vault/build.sh`. `profile/` (memory) and `data/` (chats, to-dos, settings) are git-ignored too.

## Before you publish a fork

Check `git status` shows no `profile/` or `data/`, and grep for your own name and addresses.

## Third-party code

[ZXing](https://github.com/zxing/zxing) (Apache 2.0, QR scanning), [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator)
(MIT) and [xterm.js](https://github.com/xtermjs/xterm.js) (MIT).
