# Admin Helper — developer handoff

Read this before changing the app.

## What it is
A native Mac app ("Admin Helper.app", installed by `app/build.sh`; own Dock icon and ⌘-Tab entry) for the user's admin work.
It is a chat UI in front of headless Claude Code: every message runs one `claude -p` process that
resumes the chat's Claude Code session, so each chat keeps its full context. Design decision: a native app,
no browser window; keep it that way.

The install folder is `~/Documents/AdminHelper/` by default; the env var `ADMIN_HELPER_ROOT`, or a file `~/Library/Application Support/AdminHelper/root` containing the path, overrides it.

Personal, git-ignored settings and extensions of the public defaults live in `local/` (copy `local.example/`, see its README): `settings.json` (read at runtime), `vault.json` and `providers.json` (compiled into the vault by `vault/build.sh`, so the AI cannot change them at runtime) and an optional `prompt.md` appended to the helper prompt. Also git-ignored: `profile/` (memory) and `data/` (chats, to-dos, notes). New customisation points should read from `local/`, never hardcode.

```
~/Documents/AdminHelper/
  server.py          Python stdlib HTTP server on 127.0.0.1:8765: API, SSE, runs claude
  helper-prompt.md   appended to Claude Code's system prompt on every turn (read fresh each turn)
  terminals.py       the terminals the user uses themselves: PTYs, output buffer, WebSocket (see "Terminal and windows")
  notes.py           notes: the scratch pad and archived notes as JSON files in data/notes/ (generated ids, shared by desktop and phone)
  phone.py           the phone's own small HTTPS API, on the local network only (see "Phone"); android/ is the app for it
  static/            the UI: index.html, app.js (logic), md.js (safe Markdown), style.css, icons,
                     dock.js (windows on the right), todo.js, term.js, xterm/ (xterm.js 6, MIT)
  bin/mail           mail tool (Gmail, other IMAP, local providers); everything goes through vault/mailvault
  vault/             Mail Vault: mailvault.m (Objective-C) + build.sh; holds the mail passwords (see Security)
                     local/providers.json (git-ignored) is compiled in by build.sh; format in local.example/providers.json
  permissions.py     the user's permission rules (root-owned file), defaults, connector/tool classification
  bin/gate           PreToolUse hook: applies the rules to every Bash/web/connector call (see Security)
  profile/           the user's own memory (git-ignored); profile-template/ is the committed starting point; bin/profile-setup
  agents.json        the helper's sub-agents (mail, whatsapp, calendar, research, files), passed as --agents
  bin/cal            calendar tool; reads through bin/calkit, adds via AppleScript to Calendar.app
  calkit/            calkit.m (Objective-C, EventKit, read-only) + build.sh → bin/calkit
  bin/wa             WhatsApp tool (read-only); reads only the filtered view written by WhatsApp Sync
  wasync/            WhatsApp Sync app (wasync.m, Info.plist, build.sh): the ONLY reader of WhatsApp's own data
  app/               native app: main.m (Objective-C, WKWebView), Info.plist, AppIcon.icns, build.sh
  data/              chats/*.json, uploads/, attachments/, 
                     token (API secret), server.log — the user's data, don't delete
```
Files the helper writes for the user go to `~/Documents/Admin/`.

## How a turn works
1. UI `POST /api/chats/<id>/send {text, files}` (header `X-Token`).
2. `server.py` starts `claude -p --output-format stream-json --verbose --include-partial-messages
   --permission-mode auto --permission-prompts none --disallowedTools AskUserQuestion EnterPlanMode
   ExitPlanMode EnterWorktree --append-system-prompt <helper-prompt.md>` with `--session-id <uuid>` on
   the first turn and `--resume <uuid>` afterwards; cwd is `~` (sessions are shared with
   the user's normal Claude Code sessions in `~/.claude/projects/-Users-<name>/`; Claude Code's auto-memory is switched off for these runs, see Profile). Prompts go on stdin as stream-json lines (see 6).
   Settings (model, effort) come from local/settings.json. `--disallowedTools` gets BLOCKED_TOOLS plus
   `P.disallowed_tools()` (browser/computer control always, and every connector/tool the user set to Deny);
   `--settings` (run_settings) adds bin/gate as PreToolUse hook; agents.json goes in as `--agents`.
3. `Run.handle()` turns stream-json events into small **ops**, applied to the stored chat by
   `apply_op()` (Python) and mirrored by `applyOp()` in app.js (keep the two in sync):
   `msg` (append message), `title`, `block` (text or tool block), `delta` (text append by block key),
   `set` (patch a block), `status` (activity line), `end` (status done/error/stopped, cost, duration).
   `agent` (patch a sub-agent card: type, name, desc, prompt, report, activity, start/end, tools) and
   `astep` (add or update one step of a card by step id). Old windows ignore unknown ops.
   **Sub-agents**: an Agent/Task tool block gets an `agent` dict and renders as a card (agentCard in app.js).
   Events with parent_tool_use_id are the sub-agent's own steps (handle_sub); its report comes from its
   SubagentHandback call (or the tool result for foreground agents). Background agents: the main agent's
   turn can end with a `result` while they still work; the server then keeps stdin open and the reply
   running ("Waiting for N sub-agents…", tracked from task_started/task_notification/background_tasks_changed,
   local_agent only). Their reports arrive as replayed user events with `isSynthetic`/`origin`: those are
   not the user's messages and must not pop `pending`. A watchdog ends the reply if nothing comes 120 s after the
   last agent finished. A `result` while no reply is open is ignored (Claude Code runs an empty extra turn
   after stdin closes).
   **Live progress** (`Run.stream_progress/stream_done`): claude runs with
   `--settings '{"showThinkingSummaries": true}'`. Without it thinking deltas are empty, and a long
   plan shows only "Thinking…" for minutes. Each thinking block with a summary becomes a `tool` block
   with `kind: 'thinking'`: the live `detail` is the end of the newest summary paragraph, and on stop
   `label` becomes "Thought for 2 min", `text` holds the full summary and `secs` the duration. It is a
   `tool` block so an old app.js shows it as a plain step. Thinking blocks that last 10 s or more but
   have no summary still get a "Thought for …" line. Tool inputs that are still streaming
   (`input_json_delta`) set the step's label early via `partial_fields()`, and every 2k characters
   they set `sub` to "Writing… 4.2k characters", which is cleared when the input is complete.
4. UI listens on `GET /api/chats/<id>/events?after=<seq>&token=…` (SSE). Ops have increasing `seq`;
   the client ignores seq it has seen and reloads on a `resync` event. The sidebar polls `/api/chats`.
5. Stop: `POST …/stop` sends SIGINT to the claude process group, SIGTERM after 4 s. With stream-json input
   Claude Code answers SIGINT with an error result; `handle()` shows that as "Stopped".
6. **Messages while a reply runs** (like typing while Claude Code works in the terminal): claude runs with
   `--input-format stream-json --replay-user-messages` and stdin stays open. `send` on a running chat calls
   `add_message()` → `Run.inject()`, which writes the message to stdin and lists it as `queued` (op `queued`,
   shown dashed under the reply). Claude Code echoes it back (`isReplay`) when it takes it in: between two
   steps → a `user` block inline in the running reply; after a result → a new user + assistant message in
   the same process. After a result with nothing pending, stdin is closed so the process exits. Messages
   never taken in (Stop, crash) come back in the `queued` op's `unsent` and the UI puts them into the input
   box. In the UI, typing while a reply runs turns Stop into Send; Esc stops.

Tool calls show as friendly labels via `tool_label()` (mail/cal/wa commands are recognised there).

## Making changes (and seeing them)
- **UI** (static/): served fresh on every request → press ⌘R in the app.
- **helper-prompt.md** and **bin/** tools: used by the next message, nothing to restart.
- **server.py, terminals.py**: the server restarts itself (os.execv, same port and token) as soon as no reply is
  running and the file compiles. So an edit made from inside a chat applies right after that reply ends.
  A syntax error is logged to data/server.log and the old server keeps running.
  **Never kill or restart the server yourself while a reply is running**: that kills the reply,
  including the one making the change.
- **Native app** (app/main.m, Info.plist): run `app/build.sh` (installs the app bundle and registers it with
  LaunchServices/Spotlight), then quit (⌘Q) and reopen it. The app is Objective-C compiled with clang.
  Each rebuild changes the ad-hoc code signature, so macOS may ask for privacy permissions
  (Documents, other apps' data) again.

## Testing without touching the user's window
```
cd ~/Documents/AdminHelper
ADMINHELPER_PORT=8799 /opt/homebrew/bin/python3 -I server.py &     # second server, same data/
T=$(cat data/token); curl -s -H "X-Token: $T" http://127.0.0.1:8799/api/chats
# screenshot (snapshot mode disables SSE so headless Chrome finishes):
"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless=new --hide-scrollbars \
  --user-data-dir=/tmp/ah-chrome --window-size=1280,860 --virtual-time-budget=3000 \
  --screenshot=/tmp/ah.png "http://127.0.0.1:8799/?snapshot#<chat id>"   # kill it after ~20 s if it hangs
```
Kill the test server afterwards (by its pid). Delete test chats via `DELETE /api/chats/<id>`.
Several chats may be developing the app at the same time: check the port is free first
(`lsof -nP -iTCP:8799 -sTCP:LISTEN`), otherwise your requests hit another session's test server. That
server also uses the real data/, so test to-dos and the Catch-up chat land in the real data. For tests
that write (to-dos, chats), copy the app to /tmp and run the copy on a free port (bin/todo writes next to
itself: `<copy>/data/todos.json`).

## Security model (keep it)
- (The phone connection is a separate server with its own tokens: see "Phone".) The main server binds 127.0.0.1 only, rejects other Host headers (DNS rebinding), and every API call needs
  the token (meta tag in index.html, `X-Token` header, or `token=` for SSE). CSP forbids inline script.
- md.js escapes all HTML before formatting; emails and web pages can contain hostile text. Never render
  model output as raw HTML. Links only http(s)/mailto; local paths become `code.path` → `POST /api/open`
  (restricted to files under ~).
- **Permissions** (Claude-app style, enforced outside the model, and never changeable by Claude): reading is
  Allow|Deny, anything that sends or changes something is Ask|Deny ("allow" is
  invalid for actions and fails closed to deny). Rules: `/Library/Application Support/AdminHelper/permissions.json`,
  root:wheel 644 in a root-owned 755 folder. Readers (permissions.py, mailvault.m) ignore it unless the file and
  every parent are root-owned, not group/other-writable and no symlinks, and then use the strict defaults.
  Only Settings → Permissions writes it: `POST /api/permissions` → `permissions_apply()` → osascript
  `do shell script … with administrator privileges` whose prompt lists the changes; the content is passed inline
  (base64), not via a user-writable temp file. Keep defaults in sync between permissions.py and mailvault.m.
  - Mail (mail.read/drafts/send) is enforced by Mail Vault itself. Everything else by **bin/gate** (PreToolUse hook,
    also runs for sub-agent tool calls): Deny → `permissionDecision: deny`; Ask → `POST
    /api/approvals` → card (tool block `kind: 'approval'`) with Allow once / Deny → gate long-polls
    `GET /api/approvals/<id>?wait=25`, 10 min max. The gate never returns "allow": an OK only lets Claude Code's
    normal checks (auto mode) continue. It also always denies mail around the vault (SMTP, mail-app automation,
    System Events keystrokes, Terminal/.command) and Claude touching /api/approvals, /api/permissions, accounts
    or /api/terms.
  - Connectors: seen from init (`mcp_servers`) and from tool_use names (they load after init) → data/connectors.json
    (display only). claude.ai connectors do load in `claude -p`. Tools are classed read/action by name (tool_kind: only
    clear look-up verbs are "read"). Rules `connector:<prefix>:read|write`; defaults read=allow, write=ask; connectors
    with send tools can additionally be listed in BLOCKED_TOOLS.
  - Honest limits: the gate is pattern-based for Bash; a deliberately misbehaving process running as the user could
    still edit this app's code (incl. server.py/gate) or script other apps. The root-owned rules and Mail Vault are
    the hard parts.
  - When developing the app from a chat: the gate also blocks Bash commands whose text merely mentions the approval,
    permission, mail-account or terminal API paths (e.g. a heredoc patch of app.js). Use the Edit/Write tools for such edits
    (they are not gated), and don't loosen the pattern.
- **Mail Vault** (vault/mailvault): mail is hard-locked. Reading per mail.read; drafts and sending
  only per mail.drafts/mail.send = ask, each with the vault's own window + Touch ID. There is no Allow for them.
  - Passwords live in login-Keychain items (service "AdminHelper Mail Vault") whose access list trusts only the
    exact mailvault binary (ad-hoc signed, hardened runtime, pinned by code hash). Any other program (security,
    Python, a rebuilt vault) gets a macOS Keychain prompt that only the user can answer. So **every rebuild
    (vault/build.sh) means one Keychain prompt** for the user; tell them beforehand, and to click "Always Allow"
    only right after their own rebuild.
  - `mailvault imap --account X` is a read-only IMAP proxy: it signs in itself and forwards only an allow-list
    (no SELECT, so mailboxes open read-only via EXAMINE; no STORE/COPY/MOVE/APPEND/EXPUNGE/DELETE); it rejects
    smuggled CR/LF and non-synchronizing literals. bin/mail connects with imaplib.IMAP4_stream through it.
  - `mailvault draft` shows an editable native approval window, then Touch ID / Mac password
    (LocalAuthentication), then APPENDs to the \Drafts folder. `mailvault send` (exit 5 unless mail.send = ask)
    shows the same window in send mode (red title, no Return-key default), Touch ID, then SMTP to the provider's
    fixed server (Providers: gmail smtp.gmail.com:465, plus those in local/providers.json) and APPENDs a copy to \Sent (not for Gmail, which does that itself). `smtp-check --provider X`
    tests the connection without signing in; `policy` prints the mail rules in force.
  - `add-account` (native password window; Settings → "Connect" calls it via `POST /api/mail/connect`),
    `accounts --json`, `remove`, `selftest`. The host is stored in the secret, so it can't be redirected.
  - Residual paths outside the vault: logged-in webmail in the user's browser and mail-app automation
    are guarded only by macOS prompts (Automation, Accessibility, Keychain) and BLOCKED_TOOLS.

## Data sources and their quirks
- **Mail** (`bin/mail`): IMAP. Gmail imap.gmail.com (app password); other providers via "Other (IMAP)" or, with sending support, local/providers.json (git-ignored, compiled in by vault/build.sh, format in local.example/providers.json; rebuild after editing). Providers that require OAuth are not supported. `todo` = flagged + unread/unanswered from people, using the
  Sent folder to detect replies.
- **Calendar** (`bin/cal`): reads through `bin/calkit` (EventKit; JSON out; EventKit expands recurrences;
  all-day ends are 23:59:59 of the last day). It needs only the Calendars permission, NOT Full Disk Access
  (so Safari cookies, Mail data etc. stay protected). Don't read the Calendar.sqlitedb file. calkit is read-only on
  purpose: adding stays in `cal add` (AppleScript to Calendar.app,
  the default calendar from settings), which the gate classifies as calendar.add (Ask). If you ever give
  calkit a write command, teach permissions.bash_features about it first. Rebuild: `calkit/build.sh`
  (ad-hoc signed, no hardened runtime; a rebuild may make macOS ask for Calendars access again).
- **WhatsApp** (`bin/wa`): ChatStorage.sqlite in group.net.whatsapp.WhatsApp.shared. ZLASTMESSAGETEXT is
  protobuf junk (use the newest ZWAMESSAGE), pinned chats have a far-future ZLASTMESSAGEDATE, some group
  members are LID jids with no name. Only as fresh as the Mac app's last sync. Read-only by design.
  **Privacy design: only chats the user ticks are visible to Claude.** Claude and
  Admin Helper never read WhatsApp's container. `wasync/wasync.m` is its own app ("WhatsApp Sync", bundle id
  local.adminhelper.wasync, LSUIElement), installed ROOT-OWNED at /Library/Application Support/AdminHelper/
  WhatsApp Sync.app by `wasync/build.sh` (admin password prompt; `--no-install` only compiles). macOS's "access data
  from other apps" grant therefore belongs to that app, not to Admin Helper. WhatsApp Sync needs Full Disk Access
  (System Settings → Privacy & Security), because otherwise the per-launch "other apps' data" prompt keeps coming back even with a stable signing cert. It is started by `open -n -g -a APP
  --args export` (headless, writes status.json) or `--args pick` (window with the chat list; Save writes the
  allow-list through an admin prompt, then exports). Allow-list: root-owned
  /Library/Application Support/AdminHelper/whatsapp-allowed.json ({chats:[{jid,name,kind}]}, same lock rules as
  permissions.json; missing/unlocked = nothing exported). Export builds a NEW sqlite from an allow-list (ZWACHATSESSION
  where ZCONTACTJID is ticked, and only those chats' rows of ZWAMESSAGE, ZWAMEDIAITEM, ZWAGROUPMEMBER,
  ZWAPROFILEPUSHNAME) plus the media files of those messages, into ~/Library/Application Support/AdminHelper/
  whatsapp-view/ (not in Documents, to avoid another macOS prompt); media of chats no longer ticked is deleted.
  bin/wa reads that view read-only and runs `open ... export` itself when the view is older than 5 min (`wa refresh`
  forces it; first run waits up to 330 s for the macOS prompt). Settings → WhatsApp (index.html #wa-section,
  loadWhatsapp in app.js, /api/whatsapp and /api/whatsapp/pick in server.py) shows the list and opens the picker.
  Gate: `whatsapp.read` also covers the view folder. To change wasync.m: edit, run build.sh, the user types the password.
- **Model, effort and usage**: long chats re-send a lot of context per step, so `settings()` defaults are
  frugal: chats `sonnet`/`medium`, Catch-up `tracker_model`/`tracker_effort` = `sonnet`/`low`,
  `compact_window` 150000 (passed as `--autocompact`), `skills` false (`--disable-slash-commands`). A chat can have its
  own `model`/`effort` (`PATCH /api/chats/<id>`; chip `#model-btn` under the input, `run_choice()`); '' = Claude Code's
  own setting. Each Catch-up check (`/api/tracker/check`) starts a fresh session id, so checks don't re-read old checks.
  Note: a message's stored `cost` is Claude Code's cumulative session cost, not the cost of that reply.
- **Plan usage** (sidebar bar under Settings): Claude Code's stream-json has a `rate_limit_event` per API call with
  `rate_limit_info.unifiedWindows.{five_hour,seven_day}.{utilization 0..1, resetsAt, status}`. Run.handle stores
  it via `record_usage()` in data/usage.json; `GET /api/usage`. `POST /api/usage/refresh` (max every 2 min) runs a
  tiny Haiku call (no tools, 1-line system prompt, ~1k tokens, ~$0.0002, ~2 s) only to get that event; the UI
  asks for it when the numbers are >15 min old or a window has reset, and only while the window is visible.

## Scheduled messages (send when the plan limit resets)
- Stored per chat in `data['scheduled'] = [{id, text, files (upload paths), at, mode: reset|time, window, tries,
  created}]`, mirrored to the client by the chat-level `sched` op (apply_op / applyOp, like `title`).
- `POST /api/chats/<id>/schedule {text, files | file_names, mode: 'reset'|'time', at, window}`; `mode: reset` takes
  the reset time from data/usage.json via `limit_reset()` (the used-up window, the later one if both; otherwise the
  next 5-hour reset; fetches fresh numbers first if none are known) plus SCHED_GRACE (45 s).
  `POST /api/chats/<id>/schedule/<sid> {action: cancel|now}`.
- `sched_loop()` (thread, every 10 s) sends due items with `start_turn` once the chat is idle (one at a time).
  If that reply ends with a limit error (`is_limit_error`, e.g. "You've hit your 5-hour limit · resets 4am"),
  `finish_reply` puts it back for the next reset, at most SCHED_MAX_TRIES times. While something is due within 6 h,
  `keep_awake()` runs `caffeinate -i -t …` (idle sleep only; with the lid closed it goes out on wake). The app must
  be running; items survive server restarts (saved in the chat file).
- UI (app.js): clock button left of Send opens `#sched-menu` (When the limit resets / At a time / Send now anyway).
  When the usage numbers say a limit is reached (`limitInfo()`), Send/Enter schedules for the reset instead and the
  send button shows a clock. Under a limit error (last message): "Send again when the limit resets" (re-sends the
  last user message with its files via `file_names`). Waiting items render in `#scheduled` below the messages
  (Send now / Edit / Cancel); the sidebar shows a clock on chats with one (`summary()['scheduled']`).
- **Waiting for credits**: every `mode: reset` item. Messages written after the limit is used up are queued and all run
  once credits are available. Sidebar section on top (`summary()['waiting']`: true, or `'away'`).
  - A message that only got the limit error (`never_started`) is queued by itself, also if it wasn't scheduled; the op
    `undo` removes it and the empty reply from the chat. A reply cut off midway is not repeated automatically
    unless it came from the queue (SCHED_MAX_TRIES), because tools may already have done something.
  - `sched_tick` sends oldest first, at most CREDIT_PARALLEL (2) at once, and moves items on without a try while
    `limit_full()`.
  - Signed out or offline (`is_away_error`): the queued message goes back with `window: 'away'`, and `AWAY['until']`
    holds the whole queue for AWAY_RETRY (3 min). These tries are not counted.
- Testing: copy the app, point `CLAUDE` in the copy at a fake script that prints stream-json (an init event, a
  `rate_limit_event`, a `result` with `is_error` and the limit text), and lower SCHED_GRACE in the copy.

## Phone: connection and Android app
Direct Wi-Fi connection, no relay server: the phone talks to this Mac directly on the same
local network, and keeps what it can't hand over.
- **phone.py**: a second HTTPS server on port 8766, separate from the main one. It listens only on a private
  address of an `en*` interface, only on networks the user allowed (id = hash of the router's MAC; pairing allows the
  current one, Settings → Phone changes it), and only while pairing or when a phone is paired. At most 24 connections.
  Announced over Bonjour (`_adminhelper._tcp`, a `dns-sd -R` child that ends with the server), so the phone finds the Mac
  again when its address changes. Own endpoints under `/v1/`: pair, unpair, outbox, chats (GET list with usage, one chat;
  POST new, edit, `/delete`, `/stop`, `/schedule`, `/waiting/<id>`, `/upload?name=`), settings (GET, POST), `usage/refresh`,
  `tracker/check`, todos (GET list; POST add, edit, `/delete`), notes (GET list, scratch, one note; POST search, save,
  archive, `/delete`, `/upload?name=`, `/files/<fid>/delete`).
  **The line**: everyday use is on the phone. Not there: terminals, browser, approvals, permissions, mail accounts and the
  WhatsApp choice. Approvals stay on the Mac (the phone shows "Needs your OK on the Mac"). Settings are limited to models,
  effort, Catch-up and hidden to-dos, each checked against a list of allowed values.
  - Desktop and phone share the actions in server.py (`settings_save`, `tracker_check`, `sched_add`, `upload_path`,
    `chat_edit`, `chat_purge`): add a new one there, not in one of the two handlers.
  - Uploads are raw bytes, saved like desktop uploads. The phone gets and sends file names only, never paths.
  - Pairing: Settings → Phone shows a QR code (one-time code, short-lived, plus the certificate's SHA-256, which the phone
    pins). The phone gets a token; `data/phone.json` (0600) holds only its hash. Settings → Phone → Disconnect revokes it.
  - Every phone message has an id; `seen` in phone.json makes a repeated hand-over harmless. All phone messages go through
    `wait_credits()`, so they run at once if there are credits.
  - `ADMINHELPER_PHONE_BIND=127.0.0.1` replaces the address in tests.
- **android/**: Java + a WebView with bundled pages (`assets/`, plus static/md.js copied at build time); no Gradle, no
  AndroidX. `android/build.sh` → `android/build/AdminHelper.apk` (needs ~/Library/Android/sdk: platform 35, build-tools
  35.0.0). The signing key is in `~/Library/Application Support/AdminHelper/android/`; without it an update needs
  an uninstall first. The version code is set by build.sh.
  - `Mac.java`/`Net.java`: pinned TLS. `Finder.java`: finds the Mac's new address over Bonjour. `Store.java`: files encrypted with a Keystore key (token, outbox, cached chats).
    `SyncJob.java`: hands the outbox over in the background (Android decides when, roughly every 15 min).
    Lock (fingerprint/PIN) on opening and after 60 s in the background.
  - `Photo.java`: camera picture, turned upright and scaled down before the upload.
  - **QR for one chat or note**: the phone button in the desktop composer and "Phone" in Notes show `adminhelper://open?chat=<id>`
    or `?note=<id|scratch>` (`phoneAdd()` in static/app.js). It holds no secret and only opens that screen, with "Add to this
    chat/note" (photo, files, speak). Scanned with the phone's camera app or the app's scan button.
  - **Speaking**: the phone's own speech recognition (RecognizerIntent), so the sound may go to its maker. Language in the
    phone's Settings. The text lands in the box and is not sent by itself.
  - Sections: Chats, To do, Notes (tab bar), plus `chat.js` and `settings.js`; each registers in `Ph.views` of `app.js`,
    and `start.js` (last) starts the first refresh. To-dos use the
    same grouping as the desktop and the same store (`todo_add/edit/remove` in server.py); the phone may only change
    text, notes, due, not_before, waiting, status. Notes: `notes.py`, ids are `scratch` or 16 hex chars (no paths from
    clients); saves carry `base` (last known `updated`), a stale base keeps both texts (the other one as a new archived
    note). Desktop endpoints: `/api/notes`. Phone note edits are not queued offline: they retry while the app runs.
    Pictures and files of a note (at most 20) are in `data/notes/files/`, listed as `files: [{id, name, thumb}]` in the note;
    they move along when it is archived and are deleted with it. Desktop: POST `/api/notes/<id>/files` {name, data}, then
    `…/files/<fid>/open` and `/delete`.
  - Testing the pages without a phone: serve `assets/` (plus static/md.js) with a fake `window.Phone.call(n, name, args)`
    that answers through `ahReply(n, json)`; `get` answers `{online, at, data}`.
  - Not built: notifications, approvals from the phone.

## Sidebar: names, categories, Deleted
- **Naming**: after a chat's first finished reply, `name_chats()` makes one tool-less Haiku call (`haiku()`, same flags as the
  usage refresh) → short title + `category` ('help' | 'app' = about Admin Helper itself). `data['named']` marks it done;
  a rename by the user sets `title_manual`, which naming never overwrites. `name_old_chats()` (thread at start) does the same
  for unnamed chats in batches of 20. The `title` op no longer bumps `updated`, so renaming keeps a chat's date group.
- **Sidebar** (renderSidebar/chatItem in app.js): Pinned → help chats under the usual date labels (no heading) → folded "App improvements" → folded "Deleted"
  (fold state in localStorage `ah.side.folds`; a search opens all; the open chat stays visible in a folded section).
  Hover actions: pin, move (flips category via `PATCH {category}`), rename, delete.
- **Delete** without confirm = soft delete (`PATCH {deleted: true}` stops a running reply, sets `data['deleted']`; sched_loop
  skips such chats). In Deleted: Restore (`{deleted: false}`) or delete for good (`DELETE`); "Empty" deletes all (one confirm).
- To-do full screen: the expand button turns into a shrink icon and stays with the X at the panel's top-right corner;
  opening a chat from the panel (Ask the helper, Open its chat, Open Catch-up) leaves full screen (`maybeClose`).

## To-do list and the Catch-up chat
- **Change log**: items carry `updated_by` ('user' from the app's PATCH, 'helper' from bin/todo); deletions
  are logged in the store's `removed` list (last 50, {id,text,when,by}). `todo changes [--since]` lists what was added/
  done/dismissed/edited/deleted since `last_check`. `wa new [--since]` prints every message since `last_check` (read from
  data/todos.json), chat by chat, the self-chat first (detected as a person chat whose messages are all ZISFROMME).
  `removed` entries also keep the item's `ref`, so bin/catchup never re-adds what the user deleted.
- **Catch-up pipeline**: the check is enforced by code, not by a prompt the agent can half-follow.
  `bin/catchup [--dry-run] [--model M] [--events]` runs the check as code; see its docstring for the steps. Code
  collects (WhatsApp via bin/wa as a module, `mail recent/search`, `cal list`), narrow `claude -p --tools ""
  --json-schema` calls judge one source each (self-chat notes, other chats, mail triage → full read → actions,
  calendar), code validates (ref must come from that step's data, dates, ids, ref dedupe incl. deleted) and applies
  via bin/todo, due Agent items get one call with Bash/Read under bin/gate, `todo checked` only if no step failed,
  and the report is a code template. Every self-chat note must be accounted for, or it is added as written.
  `data/catchup-state.json` keeps seen ids (mail, sent mail, WhatsApp message keys, calendar events; 10 days) so
  nothing is "new" twice; collection starts 6 h before `last_check` to catch late WhatsApp syncs. Logs:
  `data/catchup-runs/<time>.json` (last 60). Standing preferences for every step: `catchup-rules.md`.
  server.py: `start_turn` runs `CatchupRun` instead of `Run` when `is_check()` (tracker chat, message in
  `CHECK_PHRASES`, e.g. the Check now button's text). It maps `{"ev":"step"|"text"|"context"|"end"}` lines to tool
  blocks, a text block and `end`; Stop works (killpg); messages sent meanwhile are queued and answered by a normal
  turn afterwards. After a check the session is reset and `catchup_context` (changes + log path) plus the report is
  put before the user's next message, so follow-ups know the check. Test: `bin/catchup --dry-run` (changes nothing).
- **Store**: `data/todos.json` (`{items, next_id, last_check, removed}`), written by `bin/todo` (the helper's tool, any
  chat or terminal session) and by server.py (`todo_store()`, the app's edits). Both take `fcntl` locks on
  `data/todos.lock` and must keep the same format. Item: `id` (int), `text`, `notes`, `due` (YYYY-MM-DD or
  null), `source` (mail/whatsapp/calendar/other), `from`, `ref`, `status` (open/done/dismissed), `created`,
  `updated`, `closed`, `by` (helper/user), `chat` (from env `ADMIN_HELPER_CHAT`, set for every claude run),
  `not_before` (YYYY-MM-DD or null), `waiting` (text or null).
- **Agent**: item field `agent: true` (`todo add/edit --agent`, `--no-agent`) = an errand for the helper, not the user. Own "Agent" section (folded by default), not counted in the badge/"open". bin/catchup does the due ones (step 5). All section headers in todo.js fold; state in localStorage `ah.todo.folds`.
- **Not yet**: things that are coming up but can't be done yet. An open item with
  `waiting` set, or a `not_before` day still ahead, is listed in its own "Not yet" section at the bottom (bin/todo
  `list`, and the panel), dimmed and left out of the badge/open count. Date-based ones move up by themselves on that
  day; waiting ones stay until cleared (`todo edit ID --ready`, or "Ready now" in the panel's editor; "Not yet…" there
  sets them). tracker-prompt.md tells the Catch-up check to add such items with `--not-before`/`--waiting` and to
  clear `waiting` when the awaited mail arrives.
- **Refs dedupe**: `todo add --ref X` does nothing if any item (also done/dismissed) has ref X, so a check never
  brings back what the user handled or waved off. Mail ID, `wa:<chat>:<time of last msg>`, `cal:<title>:<date>`.
  "Not relevant" in the UI = dismissed (ref kept); Delete is only offered for items without a ref.
- **API**: `GET /api/todos` (open + closed in the last 30 days, last_check, tracker {id, running, used}),
  `POST /api/todos`, `PATCH|DELETE /api/todos/<id>`, `POST /api/tracker` (get or create the Catch-up chat),
  `POST /api/tracker/check` (same, and starts a check with the message "Check for anything new." unless running).
- **Catch-up chat**: one chat with `kind: 'tracker'` (pinned, title kept). Its runs get `tracker-prompt.md`
  appended after helper-prompt.md (`system_prompt(kind)`), which covers follow-ups; the check itself is bin/catchup
  (see "Catch-up pipeline" above). The sidebar hides it from the chat
  list and shows a fixed "Catch-up" entry instead; first click on an unused one starts the first check.
- **UI**: static/todo.js + todo.css (kept separate from app.js). app.js exposes `window.AH = {api, toast,
  newChat, fill}` for it. "To do" button top right (⌘J) with a badge (accent = new items from the helper not
  seen yet), shown in a window on the right (dock.js decides where and how big, see "Terminal and windows"), polls
  `/api/todos` every 4 s and does not redraw while an item's field has focus. "Ask the helper" opens a new chat with
  the to-do prefilled. `?todo` in the URL opens the list, `?full` the full-screen board (for screenshots).
- **Drag and drop** (full-screen view only): a move button next to "Ask the helper" (hold and drag, Esc
  cancels). Reorder inside a column = item field `order` (number, set for the whole column; sort: order first, then due).
  Drop into another column also edits the item: Today/Next 7 days (tomorrow)/Later (+14 d)/No date set `due`, Agent sets
  `agent`, leaving Agent clears it, leaving "Not yet" clears `waiting`/`not_before`. Overdue can't be dropped into.
  Dropping into "Not yet" sets `not_before` (notYetDate in todo.js): a start date found in text/notes after a keyword
  (start/from/opens…) minus 7 days; else due−7 (max 2 weeks); else 2 weeks. A start less than 8 days away is refused. Code: startDrag/drop/patchMany in todo.js; server.py `todo_fields` accepts `order`.

## Terminal and windows
Terminals the user can use themselves, opened like "To do", in one or two freely resizable windows that each show
what the user picks.
- **Windows** (static/dock.js, dock.css): the dock on the right holds one or two windows. A window shows the to-do list
  or a terminal and has a picker in its title. State is in localStorage `ah.dock`; `load()` drops broken values. Closing
  a window never ends its terminal. Views not shown wait in `#dock-park`. todo.js and term.js plug in as `AH.dock.todo`
  and `AH.dock.term`. Below 1100 px the dock is an overlay and does not open by itself at start. Esc leaves full screen
  or closes the overlay, but inside a terminal it belongs to the terminal.
- **Terminals** (terminals.py, static/term.js): login shells in PTYs, max 12. `GET/POST /api/terms`,
  `DELETE /api/terms/<id>`, WebSocket `GET /api/terms/<id>/ws?token=…`. The server keeps recent output and replays it
  after ⌘R. On a self-restart `handoff()` carries the PTYs and their output through execv and `adopt()` takes them
  over, so running commands survive; keep the two compatible with the version before when changing them. If a saved
  terminal no longer exists (e.g. after a Mac restart), its window gets a new shell.
- **Only for the user**: commands typed there run outside the permission rules, so the gate denies Bash commands that
  mention the terminal API (BYPASS in permissions.py; pattern-based like the rest). Don't loosen it.
- **Testing**: in a /tmp copy on a free port, in WebKit (the app's engine), not only Chrome. Worth repeating after
  changes: two windows, full screen, ⌘R and a server restart during output, vim, a big paste, ending a busy terminal.

## Browser window
A third kind of dock window next to To do and terminals (view id `'browser'`, button "Browser", ⌘B). Iframes can't do this
(most sites refuse framing), so the page is a **native WKWebView** that app/main.m (`ensureBrowser`, `browserOp`) lays over
the `.br-view` area of the window.
- **static/browser.js + browser.css**: toolbar (back, forward, reload/stop, address, open externally), start page, and the
  frame loop: while the window is shown, every animation frame the rect of `.br-view` is sent to the app
  (`webkit.messageHandlers.native` `{type:'browser', op:'frame'|'hide'|'go'|'back'|'forward'|'reload'|'stop'|'external'|'focus'|'focusui'|'state'}`);
  hidden while a dock menu or a dialog is open (the native view would cover them). The app answers by calling
  `AH.browser.native({url,title,loading,back,fwd,progress})` (KVO on the browser view). Address text without a dot/scheme is a DuckDuckGo search.
- **dock.js** treats it as a kind (`kind()`, `isTerm()`); `D.browser` is the provider; `toggleBrowser`, `menuOpen`, `isOpen` are exported for it.
- **Security**: the browser view has its own config with **no `native` message handler**, so web pages can't reach the app;
  only http(s) load (mailto/tel go to the system, file: and other schemes are cancelled); files it can't show open in the
  normal browser; new windows open in the same view. Cookies/logins persist (default data store). The helper has no access
  to it (it is the user's own browser; the helper can't see or drive it).
- **Menu "Browser"** in main.m (⌘B show/hide, ⌘L address, ⌘[ ⌘], ⇧⌘R) calls `AH.browser.menu(cmd)`: it works while the native
  view has the keyboard (⌘J/⌘T don't then, because the page can't see keys).
- Needs `app/build.sh` and a relaunch; an old app build never answers `state`, so the window says to reopen the app.
  In Chrome (tests) it shows a note; `?browser` in the URL opens the window.
- Not done: tabs (one page only), find in page, downloads (go to the normal browser), password autofill.

## Ideas not done yet
- Interrupted tool calls show as "failed" after Stop (they come back as errors from Claude Code).
- Stable signing identity for the other apps (Admin Helper, Mail Vault, Calendar); WhatsApp Sync already uses "AdminHelper Local Signing" (self-signed, login keychain).

## Rebuilding native parts
Run `vault/build.sh`, `calkit/build.sh`, `wasync/build.sh` or `app/build.sh` yourself when a change needs it; don't ask the user to do it in Terminal.
Say in one line that a Keychain prompt (Mail Vault) will appear and the user should click "Always Allow"; then run the next mail command.
Mail drafts/sends are multipart/alternative: plain text (what the user approves) + an HTML copy.

## Profile (the user's memory)
Everything personal lives in `profile/` (git-ignored; template in `profile-template/`, setup `bin/profile-setup [--import-claude]`).
`server.py profile_prompt()` appends `index.md` + `about.md` to the system prompt of every turn (read fresh) and tells Claude to read other
files on demand and to save new facts there; runs set `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` so nothing goes to `~/.claude/.../memory`.
`profile/catchup-rules.md` is read by bin/catchup. The prompts (helper-prompt.md, tracker-prompt.md, agents.json) must stay free of personal
facts: put them in the profile. The default calendar for `cal add` is `default_calendar` in local/settings.json.
