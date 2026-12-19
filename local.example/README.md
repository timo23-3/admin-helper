# local/ : everything personal, git-ignored

Copy this folder to `local/` and edit. Nothing in `local/` is ever committed.

| File | What it does |
|---|---|
| `settings.json` | App and tool settings (read at runtime, the Settings panel writes `model`/`effort` etc. here): `default_calendar`, `timezone`, `locale`, `self_addresses`, `auto_senders` (extra regexes for automated senders), `search_url` |
| `vault.json` | Compiled into the mail vault by `vault/build.sh`: `mail_font`, `folder_names` (extra Drafts/Sent folder names). Needs a rebuild, on purpose: a file the AI can edit at runtime must not be able to change where mail goes |
| `providers.json` | Extra mail providers, compiled in like `vault.json` (see the example) |
| `prompt.md` | Optional: extra instructions appended to the helper prompt |

Personal content lives next to it: `profile/` (what the assistant knows about you) and `data/` (chats, to-dos, notes).
