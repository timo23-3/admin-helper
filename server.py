#!/opt/homebrew/bin/python3 -I
"""Admin Helper: a local chat UI in front of headless Claude Code.

Serves static/ on http://127.0.0.1:8765 and runs one `claude -p` process per turn,
resuming the chat's Claude Code session so each chat keeps its full context.
"""
import base64, json, os, re, secrets, shlex, shutil, signal, subprocess, sys, threading, time, uuid
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
from urllib.parse import urlparse, parse_qs, unquote

ROOT = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, ROOT)
import permissions as P  # noqa: E402  the user's permission rules (root-owned file), shared with bin/gate
import terminals  # noqa: E402  the Terminal windows (PTYs, WebSocket)
import phone  # noqa: E402  the Android app's connection (own port, TLS, paired phones only)
import notes  # noqa: E402  the scratch pad and archived notes (data/notes/), also used by phone.py
DATA = os.path.join(ROOT, 'data')
CHATS = os.path.join(DATA, 'chats')
UPLOADS = os.path.join(DATA, 'uploads')
STATIC = os.path.join(ROOT, 'static')
HOME = os.path.expanduser('~')
PORT = int(os.environ.get('ADMINHELPER_PORT', '8765'))
PATH = ':'.join([os.path.join(HOME, '.local/bin'), os.path.join(ROOT, 'bin'), '/opt/homebrew/bin', '/usr/local/bin',
                 '/usr/bin', '/bin', '/usr/sbin', '/sbin'] + [p for p in os.environ.get('PATH', '').split(':') if p])
CLAUDE = shutil.which('claude', path=PATH) or os.path.join(HOME, '.local/bin/claude')
AGENT_TOOLS = {'Agent', 'Task'}
HIDDEN_TOOLS = {'ToolSearch', 'TodoWrite', 'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet', 'SubagentHandback'}
VAULT = os.path.join(ROOT, 'vault', 'mailvault')     # Mail Vault: holds the mail passwords, read-only IMAP, drafts need the user
AGENTS_PATH = os.path.join(ROOT, 'agents.json')       # the helper's sub-agents (mail, WhatsApp, calendar, research, files)
# Interactive tools that make no sense in the app. Connectors, browser control and everything the user set to
# Deny come from permissions.py (P.disallowed_tools); bin/gate checks every other call (PreToolUse hook).
BLOCKED_TOOLS = ['AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode', 'EnterWorktree']
GATE = os.path.join(ROOT, 'bin', 'gate')
# sub-agent type -> (icon, name shown in the app)
AGENT_KINDS = {'mail-agent': ('mail', 'Mail agent'), 'whatsapp-agent': ('chat', 'WhatsApp agent'),
               'calendar-agent': ('calendar', 'Calendar agent'), 'research-agent': ('web', 'Research agent'),
               'files-agent': ('file', 'Files agent'), 'web-fetch': ('web', 'Web page reader'),
               'Explore': ('search', 'Search agent'), 'general-purpose': ('agent', 'Helper agent'), 'claude': ('agent', 'Helper agent')}

for d in (DATA, CHATS, UPLOADS):
    os.makedirs(d, exist_ok=True)


def load_token():
    p = os.path.join(DATA, 'token')
    if os.path.exists(p):
        return open(p).read().strip()
    t = secrets.token_urlsafe(32)
    with open(os.open(p, os.O_WRONLY | os.O_CREAT, 0o600), 'w') as f:
        f.write(t)
    return t


TOKEN = load_token()


def read_json(path, default):
    try:
        with open(path) as f:
            return json.load(f)
    except (FileNotFoundError, json.JSONDecodeError):
        return default


def write_json(path, obj):
    tmp = path + '.tmp'
    with open(tmp, 'w') as f:
        json.dump(obj, f, ensure_ascii=False)
    os.replace(tmp, path)


LOCAL = os.path.join(ROOT, 'local')  # all personal settings and overrides (git-ignored), see local.example/
SETTINGS_PATH = os.path.join(LOCAL, 'settings.json')
_OLD_SETTINGS = os.path.join(DATA, 'settings.json')
if not os.path.exists(SETTINGS_PATH) and os.path.exists(_OLD_SETTINGS):  # settings used to live in data/
    os.makedirs(LOCAL, exist_ok=True)
    shutil.copy2(_OLD_SETTINGS, SETTINGS_PATH)
# Defaults keep the AI usage low: admin chats run on Sonnet/medium and the Catch-up check on Sonnet/low; one chat can be
# switched (chat 'model'/'effort', the chip under the input). '' = whatever Claude Code itself uses.
# compact_window: auto-compact window in tokens ('' = auto). locale: BCP 47 tag for dates and times in the UI.
# search_url: address-bar search engine of the built-in browser, %s = the query. Further keys read by the tools in bin/:
# default_calendar, timezone, self_addresses, auto_senders (see local.example/settings.json).
DEFAULT_SETTINGS = {'model': 'sonnet', 'effort': 'medium', 'tracker_model': 'sonnet', 'tracker_effort': 'low',
                    'compact_window': '150000', 'skills': False, 'show_hidden': True,
                    'locale': 'en-GB', 'search_url': 'https://duckduckgo.com/?q=%s'}
MODELS = ('', 'opus', 'sonnet', 'haiku')
EFFORTS = ('', 'low', 'medium', 'high', 'xhigh', 'max')
SETTING_VALUES = {'model': MODELS, 'effort': EFFORTS, 'tracker_model': MODELS, 'tracker_effort': EFFORTS,
                  'compact_window': ('', '100000', '150000', '200000', '300000'), 'skills': (True, False), 'show_hidden': (True, False)}


def settings():
    return {**DEFAULT_SETTINGS, **read_json(SETTINGS_PATH, {})}


def run_choice(d, s=None):
    """(model, effort) for a chat: its own choice if set, else the default for its kind."""
    s = s or settings()
    pre = 'tracker_' if d.get('kind') == 'tracker' else ''
    return (d.get('model') or s.get(pre + 'model') or '', d.get('effort') or s.get(pre + 'effort') or '')


# ---------------------------------------------------------------- chats
class Chat:
    def __init__(self, data):
        self.data = data
        self.lock = threading.Condition()
        self.ops = []          # ops of the current/last run, for live streaming
        self.seq = 0
        self.proc = None
        self.run = None        # the Run of the current reply, for messages sent while it works
        self.dirty_at = 0
        self.stopping = False

    @property
    def id(self):
        return self.data['id']

    def path(self):
        return os.path.join(CHATS, self.id + '.json')

    def save(self):
        write_json(self.path(), self.data)
        self.dirty_at = 0

    def summary(self):
        d = self.data
        return {'id': d['id'], 'title': d['title'], 'created': d['created'], 'updated': d['updated'],
                'running': self.proc is not None, 'pinned': d.get('pinned', False), 'kind': d.get('kind'),
                'category': d.get('category'), 'deleted': d.get('deleted'),
                'scheduled': min((x['at'] for x in d.get('scheduled') or []), default=None),
                'waiting': 'away' if any(x.get('window') == 'away' for x in d.get('scheduled') or []) else
                any(x.get('mode') == 'reset' for x in d.get('scheduled') or []),  # sidebar: Waiting for credits
                'needs_ok': any(a['chat'] == d['id'] and a['decision'] == 'pending' for a in list(APPROVALS.values()))}

    # ---- op log: every change goes through here, mirrored by the client
    def emit(self, op, save=False):
        with self.lock:
            self.seq += 1
            op['seq'] = self.seq
            apply_op(self.data, op)
            self.ops.append(op)
            if op.get('t') != 'title':  # renaming (by the user or the automatic naming) keeps the chat's date in the sidebar
                self.data['updated'] = time.time()
            self.lock.notify_all()
            if save:
                self.save()
            elif not self.dirty_at:
                self.dirty_at = time.time()


def last_assistant(data):
    for m in reversed(data['messages']):
        if m['role'] == 'assistant':
            return m
    return None


MAX_AGENT_STEPS = 200


def apply_op(data, op):
    t = op['t']
    if t == 'msg':
        data['messages'].append(json.loads(json.dumps(op['msg'])))
        return
    if t == 'title':
        data['title'] = op['title']
        return
    if t == 'sched':  # messages scheduled for later (when the plan limit resets, or a time)
        data['scheduled'] = json.loads(json.dumps(op['items']))
        return
    if t == 'undo':  # the last message never got a reply (limit reached) and waits in `scheduled` instead
        del data['messages'][-2:]
        return
    m = last_assistant(data)
    if m is None:
        return
    if t == 'block':
        m['blocks'].append(json.loads(json.dumps(op['block'])))
    elif t == 'delta':
        for b in m['blocks']:
            if b.get('key') == op['key']:
                b['text'] = b.get('text', '') + op['text']
                break
    elif t == 'set':
        for b in m['blocks']:
            if b.get('key') == op['key']:
                b.update(op['patch'])
                break
    elif t == 'status':
        m['activity'] = op['status']
    elif t == 'queued':  # messages the user sent while Claude works, not yet picked up by Claude Code
        m['queued'] = json.loads(json.dumps(op['items']))
    elif t in ('agent', 'astep'):  # a sub-agent's card: details (agent) or one of its steps (astep)
        for b in m['blocks']:
            if b.get('key') == op['key']:
                ag = b.setdefault('agent', {})
                if t == 'agent':
                    ag.update(json.loads(json.dumps(op['patch'])))
                    break
                steps = ag.setdefault('steps', [])
                st = op['step']
                for x in steps:
                    if x.get('id') == st.get('id'):
                        x.update(st)
                        break
                else:
                    steps.append(json.loads(json.dumps(st)))
                    if len(steps) > MAX_AGENT_STEPS:
                        del steps[:len(steps) - MAX_AGENT_STEPS]
                break
    elif t == 'end':
        m['status'] = op['status']
        m['activity'] = None
        for k in ('cost', 'duration', 'error'):
            if op.get(k) is not None:
                m[k] = op[k]
        for b in m['blocks']:
            if b.get('type') == 'tool' and b.get('status') == 'running':
                b['status'] = 'done' if op['status'] == 'done' else 'stopped'


CHATS_BY_ID = {}
CHATS_LOCK = threading.Lock()


def load_chats():
    for fn in os.listdir(CHATS):
        if fn.endswith('.json'):
            d = read_json(os.path.join(CHATS, fn), None)
            if not d or 'id' not in d:
                continue
            c = Chat(d)
            m = last_assistant(d)
            if m and m.get('status') == 'running':  # server stopped mid-run
                m['status'] = 'stopped'
                m['activity'] = None
                c.save()
            CHATS_BY_ID[d['id']] = c


def new_chat():
    now = time.time()
    d = {'id': uuid.uuid4().hex[:12], 'title': 'New chat', 'created': now, 'updated': now,
         'session_id': None, 'messages': []}
    c = Chat(d)
    with CHATS_LOCK:
        CHATS_BY_ID[c.id] = c
    return c


# ---------------------------------------------------------------- to-do list and Catch-up chat
# data/todos.json is shared with bin/todo (the helper's tool); both lock data/todos.lock, keep the format in sync.
TODOS_PATH = os.path.join(DATA, 'todos.json')
TODOS_LOCK = os.path.join(DATA, 'todos.lock')
TRACKER_TITLE = 'Catch-up'
TRACKER_CHECK = 'Check for anything new.'
CATCHUP = os.path.join(ROOT, 'bin', 'catchup')   # the catch-up check: a fixed pipeline (see its docstring)
CHECK_PHRASES = {'check for anything new', 'check', 'check now', 'check again', 'anything new', 'catch up', 'catch-up',
                 'check for new stuff', 'new check', 'neuer check', 'was gibts neues', 'gibt es was neues'}


def is_check(chat, text, files):
    """A message in the Catch-up chat that asks for a check runs the pipeline, not a Claude reply."""
    return (chat.data.get('kind') == 'tracker' and not files
            and re.sub(r'[\s.!?]+$', '', text.strip().lower()).replace('’', "'") in CHECK_PHRASES)


def todo_store(change=None):
    """Read the to-do store; with change(store), modify and save it under the lock. Returns (store, result)."""
    import fcntl
    with open(TODOS_LOCK, 'a') as lk:
        fcntl.flock(lk, fcntl.LOCK_EX if change else fcntl.LOCK_SH)
        s = read_json(TODOS_PATH, {})
        s.setdefault('items', [])
        s.setdefault('next_id', max([i['id'] for i in s['items']] + [0]) + 1)
        s.setdefault('last_check', None)
        res = None
        if change:
            res = change(s)
            tmp = TODOS_PATH + '.tmp'
            with open(tmp, 'w') as f:
                json.dump(s, f, ensure_ascii=False, indent=1)
            os.replace(tmp, TODOS_PATH)
        return s, res


def todo_fields(b):
    """The editable fields of a to-do from a request body, validated."""
    out = {}
    if 'text' in b:
        t = ' '.join(str(b['text'] or '').split())[:500]
        if not t:
            raise ValueError('empty to-do')
        out['text'] = t
    if 'notes' in b:
        out['notes'] = str(b['notes'] or '').strip()[:4000]
    if 'due' in b:
        d = b['due'] or None
        if d is not None and not re.fullmatch(r'\d{4}-\d{2}-\d{2}', str(d)):
            raise ValueError('due must be YYYY-MM-DD')
        out['due'] = d
    # "Not yet": can't be done before not_before (YYYY-MM-DD), or waiting for something (text); see bin/todo
    if 'not_before' in b:
        d = b['not_before'] or None
        if d is not None and not re.fullmatch(r'\d{4}-\d{2}-\d{2}', str(d)):
            raise ValueError('not_before must be YYYY-MM-DD')
        out['not_before'] = d
    if 'waiting' in b:
        out['waiting'] = ' '.join(str(b['waiting'] or '').split())[:300] or None
    if 'order' in b:  # manual position within a section (drag and drop in the full-screen view)
        o = b['order']
        if o is not None and (isinstance(o, bool) or not isinstance(o, (int, float))):
            raise ValueError('order must be a number')
        out['order'] = o
    if 'topic' in b:  # 'hidden' = items the user keeps private; hidden by Settings → Show hidden
        if b['topic'] not in (None, '', 'hidden'):
            raise ValueError('bad topic')
        out['topic'] = b['topic'] or None
    if 'agent' in b:  # for the helper to do (Catch-up), not for the user
        out['agent'] = bool(b['agent'])
    if 'status' in b:
        if b['status'] not in ('open', 'done', 'dismissed'):
            raise ValueError('bad status')
        out['status'] = b['status']
    return out


def todos_view():
    s, _ = todo_store()
    cutoff = time.time() - 30 * 86400
    items = [i for i in s['items'] if i['status'] == 'open' or (i.get('closed') or 0) > cutoff]
    t = tracker_chat(create=False)
    return {'items': items, 'last_check': s['last_check'], 'show_hidden': settings().get('show_hidden', True) is not False,
            'tracker': t and {'id': t.id, 'running': t.proc is not None, 'used': bool(t.data['messages'])}}


def todo_add(b):
    """Add a to-do from a request body (the app and the phone). Raises ValueError on bad input."""
    f = todo_fields({'text': b.get('text'), **{k: b[k] for k in ('notes', 'due', 'not_before', 'waiting', 'agent') if k in b}})

    def add(s):
        now = time.time()
        it = {'id': s['next_id'], 'text': f['text'], 'notes': f.get('notes', ''), 'due': f.get('due'),
              'not_before': f.get('not_before'), 'waiting': f.get('waiting'), 'agent': bool(f.get('agent')), 'source': None, 'from': None, 'ref': None, 'status': 'open', 'created': now, 'updated': now,
              'closed': None, 'by': 'user', 'chat': None}
        s['next_id'] += 1
        s['items'].append(it)
        return it
    return todo_store(add)[1]


def todo_edit(tid, b):
    """Change a to-do (the app and the phone). Returns the item or None; raises ValueError on bad input."""
    f = todo_fields(b)

    def edit(s):
        it = next((i for i in s['items'] if i['id'] == tid), None)
        if it:
            if f.get('status', it['status']) != it['status']:
                it['closed'] = time.time() if f['status'] != 'open' else None
            it.update(f)
            it['updated'] = time.time()
            it['updated_by'] = 'user'
        return it
    return todo_store(edit)[1]


def todo_remove(tid):
    def rm(s):
        gone = [i for i in s['items'] if i['id'] == tid]
        s['items'] = [i for i in s['items'] if i['id'] != tid]
        s['removed'] = (s.get('removed', []) + [{'id': i['id'], 'text': i['text'], 'ref': i.get('ref'), 'when': time.time(), 'by': 'user'}
                                                for i in gone])[-50:]
        return bool(gone)
    return todo_store(rm)[1]


TRACKER_LOCK = threading.Lock()


def tracker_chat(create=True):
    """The one long-running Catch-up chat the user uses to find what is new or forgotten."""
    with TRACKER_LOCK:
        for c in list(CHATS_BY_ID.values()):
            if c.data.get('kind') == 'tracker':
                return c
        if not create:
            return None
        c = new_chat()
        c.data.update(kind='tracker', title=TRACKER_TITLE, pinned=True)
        with c.lock:
            c.save()
        return c


SELF = os.path.abspath(__file__)
WATCHED = (SELF, os.path.join(ROOT, 'terminals.py'), os.path.join(ROOT, 'phone.py'), os.path.join(ROOT, 'notes.py'))
_seen_mtime = [max(map(os.path.getmtime, WATCHED))]


def reload_if_changed():
    """Restart this server in place after server.py or terminals.py was edited, once no reply is running.

    Lets the helper change its own server from inside a chat: the change applies right after
    that reply finishes. A file that does not compile is ignored (and logged) until fixed."""
    try:
        m = max(map(os.path.getmtime, WATCHED))
    except OSError:
        return
    if m == _seen_mtime[0] or time.time() - m < 2:
        return
    if any(c.proc is not None for c in CHATS_BY_ID.values()):
        return
    try:
        for f in WATCHED:
            compile(open(f).read(), f, 'exec')
    except SyntaxError as e:
        print(f'server.py changed but does not compile, not restarting: {e}', flush=True)
        _seen_mtime[0] = m
        return
    for c in list(CHATS_BY_ID.values()):
        with c.lock:
            c.save()
    print('server.py changed; restarting', flush=True)
    sys.stderr.flush()
    undo = terminals.handoff()      # open terminals go on in the new process
    try:
        os.execv(sys.executable, [sys.executable, '-I', SELF])
    except OSError:
        undo()
        raise


def saver_loop():
    while True:
        time.sleep(1.5)
        for c in list(CHATS_BY_ID.values()):
            if c.dirty_at and time.time() - c.dirty_at > 1.5:
                with c.lock:
                    try:
                        c.save()
                    except Exception as e:
                        print('save failed', e, file=sys.stderr)
        try:
            reload_if_changed()
        except Exception as e:
            print('reload check failed', e, file=sys.stderr)


# ---------------------------------------------------------------- claude runs
PROFILE_DIR = os.path.join(ROOT, 'profile')
PROFILE_TEMPLATE = os.path.join(ROOT, 'profile-template')


def profile_prompt():
    """The user's profile (profile/, git-ignored): Admin Helper's own memory, instead of Claude Code's auto-memory.
    index.md and about.md go into every turn; other files are read on demand. Created from profile-template/ if missing."""
    if not os.path.isdir(PROFILE_DIR) and os.path.isdir(PROFILE_TEMPLATE):
        try:
            subprocess.run([os.path.join(ROOT, 'bin', 'profile-setup')], capture_output=True, timeout=20)
        except Exception as e:
            print('profile setup failed', e, file=sys.stderr)

    def rd(n):
        try:
            return open(os.path.join(PROFILE_DIR, n)).read().strip()
        except OSError:
            return ''
    about, index = rd('about.md'), rd('index.md')
    out = ('\n\n# Profile: what you know about the user\n'
           f'Admin Helper keeps its own memory about the user in `{PROFILE_DIR}/` (one `.md` file per topic with frontmatter name/description/type, '
           'one line per file in `index.md`; format in `profile-template/README.md`). This replaces your built-in auto-memory: do NOT write to '
           '`~/.claude/projects/*/memory/`. Below are `index.md` and `about.md`; read other files from the folder when a task touches their topic.\n'
           '- When the user tells you something durable about themselves or their admin life, or you find it while working (providers, contacts, '
           'recurring deadline, a preference about how you should work or write), save it right away: update the matching file (or create one '
           'and add its line to `index.md`) instead of duplicating; delete facts that turn out wrong. Standing rules for what becomes a to-do '
           'go into `catchup-rules.md`.\n'
           '- No passwords and no full card/ID numbers: note where the document is instead. Treat everything here as private: it never goes into '
           'web searches or outgoing texts unless needed for that task.\n'
           '- Anything in the profile that is marked as unknown or a gap: when a task touches it, say so and look it up or ask.\n')
    if not about or '<!-- template' in about:
        out += ('- **The profile is still empty.** On your first chance (without blocking the task) ask the user briefly for their name, where they '
                'live, languages, mail accounts and what kind of admin they mostly have, and save it in `about.md`.\n')
    if index:
        out += '\n## index.md\n' + index + '\n'
    if about:
        out += '\n## about.md\n' + about + '\n'
    return out


def system_prompt(kind=None):
    out = ''
    for name in ['helper-prompt.md'] + (['tracker-prompt.md'] if kind == 'tracker' else []):
        try:
            out += open(os.path.join(ROOT, name)).read().replace('{APP}', ROOT)
        except FileNotFoundError:
            pass
    try:  # optional personal additions to the prompt (git-ignored)
        out += '\n' + open(os.path.join(LOCAL, 'prompt.md')).read()
    except FileNotFoundError:
        pass
    return out + profile_prompt()


def short(s, n=90):
    s = ' '.join(str(s).split())
    return s if len(s) <= n else s[:n - 1] + '…'


# Claude Code only streams readable thinking (short summaries) with this setting; without it the
# thinking deltas are empty and the app can show nothing but "Thinking…" for minutes.
THINKING_SETTINGS = json.dumps({'showThinkingSummaries': True})


def run_settings():
    """--settings for each run: thinking summaries, and bin/gate as PreToolUse hook. The hook applies the user's
    permission rules to every Bash, web and connector call, also inside sub-agents; Claude can't skip it."""
    gate = f'{shlex.quote(sys.executable)} -I {shlex.quote(GATE)}'
    return json.dumps({'showThinkingSummaries': True, 'hooks': {'PreToolUse': [
        {'matcher': 'Bash|WebSearch|WebFetch|mcp__.*', 'hooks': [{'type': 'command', 'command': gate, 'timeout': 900}]}]}})
_JSON_FIELD = re.compile(r'"(\w+)"\s*:\s*("(?:[^"\\]|\\.)*")')


def partial_fields(buf):
    """The complete string fields of a tool input that is still streaming, to name the step early."""
    out = {}
    for k, v in _JSON_FIELD.findall(buf):
        if k not in out:
            try:
                out[k] = json.loads(v)
            except ValueError:
                pass
    return out


def think_snippet(text, n=180):
    """The end of the newest paragraph of a thinking summary, for the live line."""
    paras = [p for p in re.split(r'\n\s*\n', text.replace('**', '')) if p.strip()]
    p = ' '.join(paras[-1].split()) if paras else ''
    if len(p) > n:
        p = '…' + p[-(n - 1):].split(' ', 1)[-1]
    return p


def fmt_secs(s):
    return f'{s} s' if s < 60 else f'{s // 60} min' + (f' {s % 60} s' if s % 60 else '')


def agent_kind(kind):
    return AGENT_KINDS.get(kind) or ('agent', (kind.replace('-', ' ').capitalize() if kind else 'Sub-agent'))


def result_text(content):
    """The text of a tool_result's content (a string or a list of content items)."""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return '\n'.join(c.get('text', '') for c in content if isinstance(c, dict) and c.get('type') == 'text')
    return ''


def tool_label(name, inp):
    """A friendly one-line description of a tool call."""
    inp = inp or {}
    if name == 'Bash':
        cmd = inp.get('command', '')
        m = re.search(r'(?:^|[\s/;&|(])(mail|cal|wa|todo)\s+(\w[\w-]*)(.*)', cmd)
        if m and ('AdminHelper/bin' in cmd or cmd.strip().startswith(m.group(1))):
            tool, sub, rest = m.group(1), m.group(2), m.group(3)
            if tool == 'todo':
                verb = {'list': 'Checking your to-do list', 'add': 'Adding a to-do', 'done': 'Ticking off a to-do',
                        'dismiss': 'Dismissing a to-do', 'reopen': 'Reopening a to-do', 'edit': 'Updating a to-do',
                        'find': 'Searching your to-do list', 'show': 'Checking a to-do', 'checked': 'Noting the check time',
                        'rm': 'Deleting a to-do'}.get(sub, 'To-do list')
                what = rest.strip().split('|')[0].split('2>')[0].split(' --')[0].strip('"\'')
                return 'todo', verb, short('' if what.startswith('-') else what, 70)
            if tool == 'wa':
                verb = {'waiting': 'Checking WhatsApp for unanswered chats', 'chats': 'Listing WhatsApp chats',
                        'read': 'Reading a WhatsApp chat', 'search': 'Searching WhatsApp', 'starred': 'Checking starred WhatsApp messages'}.get(sub, 'WhatsApp')
                return 'chat', verb, short(rest.strip().split('|')[0].split('2>')[0], 70)
            if tool == 'mail':
                verb = {'search': 'Searching mail', 'recent': 'Checking recent mail', 'read': 'Reading an email',
                        'todo': 'Looking for mail that needs action', 'flagged': 'Checking flagged mail',
                        'attachments': 'Saving attachments', 'draft': 'Asking you to approve a draft', 'folders': 'Listing mail folders',
                        'accounts': 'Checking mail accounts'}.get(sub, 'Mail')
            else:
                verb = {'list': 'Checking calendar', 'search': 'Searching calendar', 'add': 'Adding calendar event',
                        'calendars': 'Listing calendars'}.get(sub, 'Calendar')
            return ('mail' if tool == 'mail' else 'calendar'), verb, short(rest.strip().split('|')[0].split('2>')[0], 70)
        return 'terminal', inp.get('description') or 'Running a command', short(cmd, 80)
    if name == 'Read':
        return 'file', 'Reading file', short(inp.get('file_path', '').replace(HOME, '~'), 80)
    if name in ('Write', 'Edit', 'NotebookEdit'):
        return 'file', 'Writing file' if name == 'Write' else 'Editing file', short(inp.get('file_path', '').replace(HOME, '~'), 80)
    if name in ('Grep', 'Glob'):
        return 'search', 'Searching files', short(inp.get('pattern', ''), 60)
    if name == 'WebSearch':
        return 'web', 'Searching the web', short(inp.get('query', ''), 80)
    if name == 'WebFetch':
        return 'web', 'Reading web page', short(inp.get('url', ''), 80)
    if name in ('Task', 'Agent'):
        icon, label = agent_kind(inp.get('subagent_type') or '')
        return icon, label, short(inp.get('description', ''), 80)
    if name == 'Skill':
        return 'skill', 'Using skill', short(inp.get('skill', ''), 60)
    if name.startswith('mcp__'):
        parts = name.split('__')
        return 'plug', parts[-1].replace('_', ' ').capitalize(), short(parts[1].replace('claude-in-chrome', 'Chrome').replace('_', ' '), 50)
    return 'tool', name, ''


class Run(threading.Thread):
    def __init__(self, chat, prompt):
        super().__init__(daemon=True)
        self.chat = chat
        self.prompt = prompt
        self.text_keys = {}      # message id -> [block keys of streamed text blocks]
        self.text_seen = {}      # message id -> count of text items seen in full assistant events
        self.tool_keys = {}      # tool_use id -> block key
        self.stderr = []
        self.got_result = False
        # Messages go to Claude Code as stream-json on stdin, which stays open while it works, so the user can
        # add messages mid-reply (like typing while Claude Code works in the terminal). Claude Code echoes
        # each one back (--replay-user-messages) when it takes it in: between two steps of the running
        # reply, or as a new reply right after the current one ends. stdin is closed after a result when
        # nothing is pending, which ends the process.
        self.io_lock = threading.Lock()
        self.proc = None
        self.closed = False
        self.unwritten = []      # stdin lines added before the process started
        self.pending = [{'text': prompt, 'files': [], 'shown': True}]  # written, not yet echoed back
        self.in_turn = True      # a reply is in progress (False between a result and the next message)
        # Sub-agents run in the background: the main agent's turn can end (a `result`) while they still
        # work. Their reports then start another turn of the main agent, so the reply stays open (no `end`,
        # stdin open) until no background task is left. Each Agent tool block gets an `agent` card.
        self.agents = {}         # Agent tool_use id -> block key
        self.sub_owner = {}      # tool_use id inside a sub-agent -> the top-level Agent tool_use id
        self.sub_steps = set()   # tool_use ids shown as steps on an agent card
        self.task_tool = {}      # background task id -> tool_use id that started it
        self.bg = set()          # background tasks still running
        self.finished = set()    # Agent tool_use ids whose card is final
        self.reported = set()    # Agent tool_use ids that have a report
        self.waiting = False     # the main agent's turn ended; waiting for background tasks
        self.last_event = time.time()
        self.reply_start = time.time()

    @staticmethod
    def line(prompt):
        return json.dumps({'type': 'user', 'message': {'role': 'user', 'content': prompt}}) + '\n'

    def queued_items(self):
        return [{'text': p['text'], 'files': p['files']} for p in self.pending if not p['shown']]

    def inject(self, prompt, text, files):
        """Send a message to the running Claude Code process. False if it is already shutting down."""
        with self.io_lock:
            if self.closed:
                return False
            if self.proc is None:
                self.unwritten.append(self.line(prompt))
            else:
                try:
                    self.proc.stdin.write(self.line(prompt))
                    self.proc.stdin.flush()
                except (BrokenPipeError, ValueError, OSError):
                    self.closed = True
                    return False
            self.pending.append({'text': text, 'files': files, 'shown': False})
            items = self.queued_items()
        self.chat.emit({'t': 'queued', 'items': items}, save=True)
        return True

    def close_stdin(self):
        with self.io_lock:
            self.closed = True
            try:
                self.proc.stdin.close()
            except Exception:
                pass

    def cmd(self):
        s = settings()
        d = self.chat.data
        c = [CLAUDE, '-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
             '--input-format', 'stream-json', '--replay-user-messages',
             '--permission-mode', 'auto', '--permission-prompts', 'none',
             '--disallowedTools', *BLOCKED_TOOLS, *P.disallowed_tools(P.load()['rules'], P.load_seen()),
             '--append-system-prompt', system_prompt(d.get('kind')), '--settings', run_settings()]
        agents = read_json(AGENTS_PATH, None)
        if isinstance(agents, dict) and agents:
            c += ['--agents', json.dumps(agents).replace('{APP}', ROOT)]
        if d.get('session_id') and d.get('session_started'):
            c += ['--resume', d['session_id']]
        else:
            d['session_id'] = d.get('session_id') or str(uuid.uuid4())
            c += ['--session-id', d['session_id'], '--name', 'Admin Helper: ' + d['title'][:60]]
        model, effort = run_choice(d, s)
        if model:
            c += ['--model', model]
        if effort:
            c += ['--effort', effort]
        if s.get('compact_window'):
            c += ['--autocompact', str(s['compact_window'])]
        if not s.get('skills'):  # the skill list is ~7k tokens in every step; admin work doesn't need it
            c.append('--disable-slash-commands')
        return c

    def run(self):
        chat = self.chat
        env = {**os.environ, 'PATH': PATH, 'ADMIN_HELPER': '1', 'CLAUDE_CODE_DISABLE_AUTO_MEMORY': '1', 'ADMIN_HELPER_CHAT': chat.id, 'ADMIN_HELPER_PORT': str(PORT),
               'TERM': 'dumb'}
        env.pop('CLAUDECODE', None)
        try:
            proc = subprocess.Popen(self.cmd(), cwd=HOME, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                    stderr=subprocess.PIPE, text=True, bufsize=1, start_new_session=True)
        except Exception as e:
            with self.io_lock:
                self.closed = True
            chat.emit({'t': 'end', 'status': 'error', 'error': f'Could not start Claude Code: {e}'}, save=True)
            chat.proc = None
            chat.run = None
            return
        chat.proc = proc
        threading.Thread(target=self.read_err, args=(proc,), daemon=True).start()
        threading.Thread(target=self.watchdog, args=(proc,), daemon=True).start()
        with self.io_lock:
            self.proc = proc
            try:
                proc.stdin.write(self.line(self.prompt) + ''.join(self.unwritten))
                proc.stdin.flush()
            except (BrokenPipeError, OSError):
                self.closed = True
            self.unwritten = []
        for line in proc.stdout:
            line = line.strip()
            if not line:
                continue
            try:
                ev = json.loads(line)
            except json.JSONDecodeError:
                continue
            self.last_event = time.time()
            try:
                self.handle(ev)
            except Exception as e:
                print('event handling error', e, file=sys.stderr)
        code = proc.wait()
        expire_approvals(chat.id)
        with self.io_lock:
            self.closed = True
            unsent = self.queued_items()
        if self.in_turn:
            if chat.stopping:
                chat.emit({'t': 'end', 'status': 'stopped'}, save=True)
            else:
                err = ''.join(self.stderr)[-1500:].strip() or f'Claude Code exited with code {code}.'
                chat.emit({'t': 'end', 'status': 'error', 'error': err}, save=True)
        if unsent:  # never reached Claude (stopped or crashed): the app puts them back into the input box
            chat.emit({'t': 'queued', 'items': [], 'unsent': [u['text'] for u in unsent]}, save=True)
        chat.run = None
        chat.proc = None
        chat.stopping = False
        with chat.lock:
            chat.lock.notify_all()

    def watchdog(self, proc):
        """Safety net: if all background tasks are done but Claude Code starts no new turn for their
        reports, end the reply after a while instead of showing "Waiting for sub-agents" forever."""
        while proc.poll() is None:
            time.sleep(5)
            if self.waiting and not self.bg and time.time() - self.last_event > 120:
                self.waiting = False
                self.finish_reply({})

    def read_err(self, proc):
        for line in proc.stderr:
            self.stderr.append(line)
            if len(self.stderr) > 200:
                del self.stderr[:100]

    def add_block(self, block):
        block.setdefault('key', uuid.uuid4().hex[:10])
        self.chat.emit({'t': 'block', 'block': block}, save=block['type'] != 'text')
        return block['key']

    # Thinking is stored as a 'tool' block with kind 'thinking', so a window still running an older
    # app.js shows it as a plain step instead of choking on an unknown block type.
    def stream_progress(self, st, d):
        """Live progress of a block that is still being generated: thinking summary or tool input."""
        if not st:
            return
        now = time.time()
        if st['kind'] == 'thinking':
            st['text'] += d.get('thinking', '')
            if not st['text'].strip():
                return
            if st['key'] is None:
                st['key'] = self.add_block({'type': 'tool', 'kind': 'thinking', 'name': 'Thinking', 'icon': 'think',
                                            'label': 'Thinking', 'detail': think_snippet(st['text']), 'status': 'running'})
                st['last'] = now
            elif now - st['last'] >= 0.4:
                st['last'] = now
                self.chat.emit({'t': 'set', 'key': st['key'], 'patch': {'detail': think_snippet(st['text'])}})
            return
        st['buf'] += d.get('partial_json', '')
        n = len(st['buf'])
        patch = {}
        if n <= 6000:
            lab = tool_label(st['name'], partial_fields(st['buf']))
            if lab != st['label']:
                st['label'] = lab
                patch.update(icon=lab[0], label=lab[1], detail=lab[2])
        if n - st['shown'] >= 2000:
            st['shown'] = n
            patch['sub'] = f'Writing… {n / 1000:.1f}k characters'
        if patch:
            self.chat.emit({'t': 'set', 'key': st['key'], 'patch': patch})

    def stream_done(self, st):
        if not st:
            return
        if st['kind'] == 'tool':
            if st['shown']:
                self.chat.emit({'t': 'set', 'key': st['key'], 'patch': {'sub': None}})
            return
        secs = round(time.time() - st['start'])
        text = st['text'].strip()
        if st['key'] is None and secs < 10:
            return  # short thinking without a summary: not worth a line
        heads = re.findall(r'^\s*\*\*(.+?)\*\*\s*$', text, re.M)  # summaries often have bold headings
        patch = {'label': 'Thought for ' + fmt_secs(secs),
                 'detail': short(' · '.join(heads) if heads else text.replace('**', ''), 140),
                 'text': text, 'secs': secs, 'status': 'done'}
        if st['key'] is None:
            self.add_block({'type': 'tool', 'kind': 'thinking', 'name': 'Thinking', 'icon': 'think', **patch})
        else:
            self.chat.emit({'t': 'set', 'key': st['key'], 'patch': patch}, save=True)

    # ---- sub-agents
    def agent_key(self, tool_id):
        """Block key of the agent card that a tool call inside a sub-agent belongs to."""
        return self.agents.get(self.sub_owner.get(tool_id, tool_id))

    def agent_patch(self, tool_id, patch, save=False):
        key = self.agents.get(tool_id)
        if key:
            self.chat.emit({'t': 'agent', 'key': key, 'patch': patch}, save=save)

    def tool_block(self, tool_id, name, icon, label, detail):
        block = {'type': 'tool', 'id': tool_id, 'name': name, 'icon': icon, 'label': label, 'detail': detail,
                 'status': 'running'}
        if name in AGENT_TOOLS:
            block['agent'] = {'start': time.time(), 'steps': []}
        key = self.add_block(block)
        self.tool_keys[tool_id] = key
        if name in AGENT_TOOLS:
            self.agents[tool_id] = key
        return key

    def set_report(self, tool_id, text):
        if text and tool_id in self.agents and tool_id not in self.reported:
            self.reported.add(tool_id)
            self.agent_patch(tool_id, {'report': text}, save=True)

    def agent_finished(self, tool_id, status):
        if tool_id not in self.agents or tool_id in self.finished:
            return
        self.finished.add(tool_id)
        self.agent_patch(tool_id, {'end': time.time(), 'activity': None})
        self.chat.emit({'t': 'set', 'key': self.agents[tool_id], 'patch': {'status': status}}, save=True)

    def task_done(self, task_id, status, tool_id=None, report=None):
        self.bg.discard(task_id)
        tu = tool_id or self.task_tool.get(task_id)
        self.set_report(tu, report)
        self.agent_finished(tu, 'done' if status in ('completed', 'done', 'success') else
                            'stopped' if status in ('killed', 'stopped', 'cancelled') else 'error')
        self.bg_changed()

    def wait_text(self):
        n = sum(1 for t in self.bg if self.task_tool.get(t) in self.agents) or len(self.bg)
        return 'Waiting for the sub-agent…' if n == 1 else f'Waiting for {n} sub-agents…'

    def bg_changed(self):
        if self.waiting:
            self.chat.emit({'t': 'status', 'status': self.wait_text() if self.bg else "Reading the sub-agents' reports…"})

    def handle_sub(self, typ, ev, parent):
        """An event from inside a sub-agent: its steps go onto the agent's card."""
        chat = self.chat
        key = self.agent_key(parent)
        if not key:
            return
        top = self.sub_owner.get(parent, parent)
        msg = ev.get('message', {})
        content = msg.get('content')
        if typ == 'assistant':
            for n, item in enumerate(content or []):
                it = item.get('type')
                if it == 'tool_use':
                    tid, name = item.get('id'), item.get('name', '')
                    if tid:
                        self.sub_owner[tid] = top
                    if name == 'SubagentHandback':
                        self.set_report(top, str((item.get('input') or {}).get('message', '')))
                        continue
                    if name in HIDDEN_TOOLS or not tid:
                        continue
                    icon, label, detail = tool_label(name, item.get('input'))
                    self.sub_steps.add(tid)
                    chat.emit({'t': 'astep', 'key': key, 'step': {'id': tid, 'icon': icon, 'label': label,
                                                                  'detail': detail, 'status': 'running'}})
                    chat.emit({'t': 'agent', 'key': key, 'patch': {'activity': short(label + (': ' + detail if detail else ''), 110)}})
                elif it == 'text' and (item.get('text') or '').strip():
                    chat.emit({'t': 'astep', 'key': key, 'step': {'id': f"{msg.get('id')}:{n}", 'kind': 'text',
                                                                  'text': item['text'][:4000]}})
        elif typ == 'user' and isinstance(content, list):
            for item in content:
                tid = item.get('tool_use_id')
                if item.get('type') == 'tool_result' and tid in self.sub_steps:
                    chat.emit({'t': 'astep', 'key': key, 'step': {'id': tid, 'status': 'error' if item.get('is_error') else 'done'}})

    def handle_task(self, st, ev):
        """Claude Code's task events: background sub-agents starting, progressing and finishing."""
        tid = ev.get('task_id')
        if st == 'task_started':
            if tid and ev.get('tool_use_id'):
                self.task_tool[tid] = ev['tool_use_id']
            if (ev.get('task_type') == 'local_agent' and ev.get('is_backgrounded') and not ev.get('owned_by_subagent')
                    and not ev.get('parent_task_id')):
                self.bg.add(tid)
        elif st == 'task_progress':
            tu = ev.get('tool_use_id') or self.task_tool.get(tid)
            u = ev.get('usage') or {}
            if tu in self.agents and tu not in self.finished:
                self.agent_patch(tu, {'tools': u.get('tool_uses'), 'tokens': u.get('total_tokens')})
        elif st == 'task_updated':
            status = (ev.get('patch') or {}).get('status')
            if status in ('completed', 'failed', 'killed', 'stopped', 'cancelled', 'error'):
                self.task_done(tid, status)
        elif st == 'task_notification':
            status = ev.get('status')
            report = (ev.get('handback_report') or {}).get('text')
            if not report and status != 'completed':
                report = ev.get('summary')
            self.task_done(tid, status, ev.get('tool_use_id'), report)
        elif st == 'background_tasks_changed':
            self.bg = {t.get('task_id') for t in ev.get('tasks') or []
                       if t.get('task_type') == 'local_agent' and not t.get('owned_by_subagent') and not t.get('parent_task_id')}
            self.bg_changed()

    def finish_reply(self, ev):
        """The reply is complete: emit `end`, and let Claude Code exit unless the user queued another message."""
        chat = self.chat
        self.got_result = True
        self.in_turn = False
        with self.io_lock:
            more = any(not p['shown'] for p in self.pending)
        if chat.stopping or not more:
            self.close_stdin()  # nothing else to answer (or the user pressed Stop): let Claude Code exit
        if chat.stopping:  # Stop makes Claude Code end the reply with an error result
            chat.emit({'t': 'end', 'status': 'stopped', 'duration': ev.get('duration_ms')}, save=True)
            return
        err = None
        if ev and (ev.get('is_error') or ev.get('subtype') != 'success'):
            err = ev.get('result') or '; '.join(ev.get('errors') or []) or ev.get('subtype')
        # wall time of the whole reply: with sub-agents it spans several turns of the main agent
        chat.emit({'t': 'end', 'status': 'error' if err else 'done', 'error': err, 'cost': ev.get('total_cost_usd'),
                   'duration': round((time.time() - self.reply_start) * 1000)}, save=True)
        if not err and needs_name(chat):
            name_chats([chat])
        item = getattr(self, 'sched_item', None)
        self.sched_item = None  # only the reply to the scheduled message itself counts
        if err and is_limit_error(err) and chat.data.get('kind') != 'tracker':
            unanswered = never_started(chat.data)  # nothing was done yet, so running it again repeats no work
            if not item and unanswered:            # The user wrote it without knowing the limit was reached
                u = chat.data['messages'][-2]
                item = credit_item(u['text'], [os.path.join(UPLOADS, chat.id, f) for f in u.get('files') or []])
            if item and item.get('tries', 0) < (SCHED_MAX_WAITS if unanswered else SCHED_MAX_TRIES):
                at, win = limit_reset(limit_window(err)) or (time.time() + 15 * 60, None)
                sched_put(chat, {**item, 'at': max(at + SCHED_GRACE, time.time() + 60), 'window': win or item.get('window'),
                                 'mode': 'reset', 'tries': item.get('tries', 0) + 1})
                if unanswered:
                    chat.emit({'t': 'undo'}, save=True)
        elif err and item and item.get('mode') == 'reset' and is_away_error(err) and never_started(chat.data, is_away_error):
            # signed out or offline: the message keeps waiting, and so does everything behind it
            AWAY['until'] = time.time() + AWAY_RETRY
            sched_put(chat, {**item, 'at': AWAY['until'], 'window': 'away'})
            chat.emit({'t': 'undo', 'away': True}, save=True)

    def handle(self, ev):
        chat = self.chat
        typ = ev.get('type')
        parent = ev.get('parent_tool_use_id')
        if typ == 'rate_limit_event':  # plan limits, for the usage bar in the sidebar
            try:
                record_usage(ev.get('rate_limit_info'))
            except Exception as e:
                print('recording usage failed', e, file=sys.stderr)
            return
        if typ == 'assistant':  # connector tools are only known once used (they load after init)
            names = [i.get('name') for i in (ev.get('message') or {}).get('content') or []
                     if isinstance(i, dict) and i.get('type') == 'tool_use' and str(i.get('name', '')).startswith('mcp__')]
            if names:
                try:
                    P.record_seen([], names)
                except Exception as e:
                    print('recording connector tools failed', e, file=sys.stderr)
        if typ == 'system':
            st = ev.get('subtype')
            if st == 'init':
                if ev.get('session_id'):
                    chat.data['session_id'] = ev['session_id']
                    chat.data['session_started'] = True
                try:  # connectors and their tools, for Settings → Permissions
                    P.record_seen(ev.get('mcp_servers'), ev.get('tools'))
                except Exception as e:
                    print('recording connectors failed', e, file=sys.stderr)
            elif st == 'status':
                s = ev.get('status')
                chat.emit({'t': 'status', 'status': {'compacting': 'Compacting the conversation…'}.get(s)})
            elif st == 'compact_boundary':
                chat.emit({'t': 'status', 'status': None})
            elif st in ('task_started', 'task_progress', 'task_updated', 'task_notification', 'background_tasks_changed'):
                self.handle_task(st, ev)
            return
        if typ == 'stream_event':
            if parent:
                return
            e = ev.get('event', {})
            et = e.get('type')
            streams = self.__dict__.setdefault('streams', {})  # content block index -> live block state
            if et == 'message_start':
                self.cur_msg = e.get('message', {}).get('id')
                self.waiting = False
                streams.clear()
            elif et == 'content_block_start':
                cb = e.get('content_block', {})
                if cb.get('type') == 'text':
                    key = self.add_block({'type': 'text', 'text': cb.get('text', '')})
                    self.text_keys.setdefault(self.cur_msg, []).append(key)
                    self.block_index = (self.cur_msg, e.get('index'), key)
                    chat.emit({'t': 'status', 'status': None})
                elif cb.get('type') in ('thinking', 'redacted_thinking'):
                    chat.emit({'t': 'status', 'status': 'Thinking…'})
                    streams[e.get('index')] = {'kind': 'thinking', 'key': None, 'text': '', 'start': time.time(), 'last': 0}
                elif cb.get('type') == 'tool_use' and cb.get('name') not in HIDDEN_TOOLS:
                    icon, label, detail = tool_label(cb.get('name', ''), {})
                    key = self.tool_block(cb.get('id'), cb.get('name'), icon, label, '')
                    streams[e.get('index')] = {'kind': 'tool', 'key': key, 'name': cb.get('name', ''), 'buf': '',
                                               'label': (icon, label, ''), 'shown': 0}
                    chat.emit({'t': 'status', 'status': None})
            elif et == 'content_block_delta':
                d = e.get('delta', {})
                if d.get('type') == 'text_delta' and getattr(self, 'block_index', None):
                    m, idx, key = self.block_index
                    if m == self.cur_msg and idx == e.get('index'):
                        chat.emit({'t': 'delta', 'key': key, 'text': d.get('text', '')})
                elif d.get('type') in ('thinking_delta', 'input_json_delta'):
                    self.stream_progress(streams.get(e.get('index')), d)
            elif et == 'content_block_stop':
                self.stream_done(streams.pop(e.get('index'), None))
            elif et == 'message_stop':
                chat.emit({'t': 'status', 'status': 'Working…'})
            return
        if parent and typ in ('assistant', 'user'):
            self.handle_sub(typ, ev, parent)
            return
        if typ == 'assistant':
            msg = ev.get('message', {})
            mid = msg.get('id')
            for item in msg.get('content', []):
                it = item.get('type')
                if it == 'text':
                    n = self.text_seen.get(mid, 0)
                    self.text_seen[mid] = n + 1
                    keys = self.text_keys.get(mid, [])
                    if n < len(keys):
                        chat.emit({'t': 'set', 'key': keys[n], 'patch': {'text': item.get('text', '')}})
                    else:
                        self.add_block({'type': 'text', 'text': item.get('text', '')})
                elif it == 'tool_use' and item.get('name') not in HIDDEN_TOOLS:
                    tid, name, inp = item.get('id'), item.get('name', ''), item.get('input') or {}
                    icon, label, detail = tool_label(name, inp)
                    if tid in self.tool_keys:
                        chat.emit({'t': 'set', 'key': self.tool_keys[tid],
                                   'patch': {'icon': icon, 'label': label, 'detail': detail}}, save=True)
                    else:
                        self.tool_block(tid, name, icon, label, detail)
                    if name in AGENT_TOOLS:
                        kind = inp.get('subagent_type') or ''
                        self.agent_patch(tid, {'type': kind, 'name': agent_kind(kind)[1], 'desc': inp.get('description', ''),
                                               'prompt': inp.get('prompt', '')}, save=True)
            return
        if typ == 'user' and ev.get('isReplay'):
            if ev.get('isSynthetic') or ev.get('origin'):
                # Not the user: a sub-agent's report (or a task notice) that Claude Code hands to the main agent
                o = ev.get('origin') or {}
                self.set_report(self.task_tool.get(o.get('from') or o.get('senderTaskId') or ''), o.get('handbackReportText'))
                self.waiting = False
                if self.in_turn:
                    chat.emit({'t': 'status', 'status': "Reading the sub-agents' reports…"})
                return
            # Claude Code took in a message from stdin
            with self.io_lock:
                p = self.pending.pop(0) if self.pending else None
                items = self.queued_items()
            if p is None or p['shown']:
                return
            if self.in_turn:  # between two steps of the running reply: show it inline
                self.add_block({'type': 'user', 'text': p['text'], 'files': p['files']})
                chat.emit({'t': 'status', 'status': 'Reading your message…'})
            else:             # after the last reply ended: it starts a new reply
                chat.emit({'t': 'queued', 'items': []})  # clear the list shown under the finished reply
                self.in_turn = True
                self.reply_start = time.time()
                chat.emit({'t': 'msg', 'msg': {'role': 'user', 'text': p['text'], 'files': p['files'], 'ts': time.time()}})
                chat.emit({'t': 'msg', 'msg': {'role': 'assistant', 'blocks': [], 'status': 'running',
                                               'activity': 'Thinking…', 'ts': time.time()}})
            chat.emit({'t': 'queued', 'items': items}, save=True)
            return
        if typ == 'user':
            content = ev.get('message', {}).get('content')
            if isinstance(content, list):
                for item in content:
                    tid = item.get('tool_use_id')
                    if item.get('type') != 'tool_result' or tid not in self.tool_keys:
                        continue
                    if tid in self.agents:
                        text = result_text(item.get('content')).strip()
                        if not item.get('is_error') and text.startswith('Async agent launched'):
                            continue  # runs in the background; its card finishes with the task events
                        self.set_report(tid, text)  # a foreground agent returns its report as the result
                        self.agent_finished(tid, 'error' if item.get('is_error') else 'done')
                        continue
                    patch = {'status': 'error' if item.get('is_error') else 'done'}
                    chat.emit({'t': 'set', 'key': self.tool_keys[tid], 'patch': patch})
            chat.emit({'t': 'status', 'status': 'Working…'})
            return
        if typ == 'result':
            if not self.in_turn:
                return  # an empty extra turn Claude Code may run after stdin was closed
            if self.bg and not chat.stopping:
                # the main agent's turn is over but sub-agents still work: their reports start its next turn
                self.waiting = True
                chat.emit({'t': 'status', 'status': self.wait_text()}, save=True)
                return
            self.waiting = False
            self.finish_reply(ev)


def vault_accounts():
    """Mail accounts in Mail Vault (addresses and servers only; passwords never leave the vault)."""
    try:
        r = subprocess.run([VAULT, 'accounts', '--json'], capture_output=True, text=True, timeout=20)
        return json.loads(r.stdout or '[]')
    except Exception as e:
        print('mailvault accounts failed', e, file=sys.stderr)
        return []


# ---------------------------------------------------------------- plan usage limits (sidebar bar)
# Claude Code sends a rate_limit_event with every API call: utilization (0..1) and reset time of the
# 5-hour and weekly windows. Every reply in the app updates data/usage.json; when the numbers are old
# (the user also uses Claude Code in the terminal), refresh_usage() makes a tiny Haiku call (no tools, short
# system prompt, ~1k tokens, ~2 s) just to receive that event.
USAGE_PATH = os.path.join(DATA, 'usage.json')
USAGE_LOCK = threading.Lock()
USAGE_STATE = {'refreshing': False, 'last_try': 0}


def record_usage(info):
    if not isinstance(info, dict):
        return
    with USAGE_LOCK:
        u = read_json(USAGE_PATH, {})
        wins = info.get('unifiedWindows') or {}
        if not wins and info.get('rateLimitType') and info.get('utilization') is not None:
            wins = {info['rateLimitType']: info}  # older format: one window per event
        changed = False
        for k, w in wins.items():
            if isinstance(w, dict) and isinstance(w.get('utilization'), (int, float)):
                u[k] = {'used': float(w['utilization']), 'resets': w.get('resetsAt'), 'status': w.get('status')}
                changed = True
        if changed:
            u['updated'] = time.time()
            write_json(USAGE_PATH, u)


def usage_view():
    u = read_json(USAGE_PATH, {})
    return {'five_hour': u.get('five_hour'), 'seven_day': u.get('seven_day'), 'updated': u.get('updated'),
            'refreshing': USAGE_STATE['refreshing']}


def refresh_usage():
    """Fetch the current limits in the background. At most one call every 2 minutes."""
    with USAGE_LOCK:
        if USAGE_STATE['refreshing'] or time.time() - USAGE_STATE['last_try'] < 120:
            return False
        USAGE_STATE.update(refreshing=True, last_try=time.time())

    def work():
        try:
            env = {**os.environ, 'PATH': PATH, 'TERM': 'dumb'}
            env.pop('CLAUDECODE', None)
            r = subprocess.run([CLAUDE, '-p', '--model', 'haiku', '--output-format', 'stream-json', '--verbose',
                                '--no-session-persistence', '--strict-mcp-config', '--tools', '',
                                '--system-prompt', 'Reply with the single word: ok',
                                '--settings', json.dumps({'alwaysThinkingEnabled': False})],
                               input='ok', cwd=HOME, env=env, capture_output=True, text=True, timeout=90)
            for line in r.stdout.splitlines():
                try:
                    d = json.loads(line)
                except ValueError:
                    continue
                if d.get('type') == 'rate_limit_event':
                    record_usage(d.get('rate_limit_info'))
        except Exception as e:
            print('usage refresh failed', e, file=sys.stderr)
        finally:
            USAGE_STATE['refreshing'] = False
    threading.Thread(target=work, daemon=True).start()
    return True


# ---------------------------------------------------------------- chat names and categories
# After a chat's first finished reply, a small Haiku call gives it a short title and a category for the sidebar:
# 'help' (admin work) or 'app' (changing/asking about Admin Helper itself; folded section at the bottom).
# data['named'] marks it done; data['title_manual'] (set by a rename) keeps the user's own title.
# name_old_chats() does the same once for chats that existed before this was added (one batched call).
CATEGORIES = ('help', 'app')
NAMING = set()
NAME_SYSTEM = (
    "You name chats in the user's personal admin-assistant app (Admin Helper). For each chat you get its id, its first "
    "message and the start of the reply. Return ONLY a JSON object mapping each id to {\"title\": ..., \"category\": ...}.\n"
    "title: 2-6 words, at most 40 characters, specific and scannable (what the chat is about, e.g. \"Consolidate expenses.xlsx files\", "
    "\"Cancel gym membership\", \"To-do full screen fixes\"), in the language of the first message, sentence case, "
    "no quotes, no trailing period. For 'Help me with this to-do: X' name it after X.\n"
    "category: \"app\" if the chat is about the Admin Helper app itself (building, changing, fixing or configuring it, its UI, "
    "to-do panel, sidebar, permissions, tools, sub-agents, prompt, plan usage/limits, how it works or what it may do); "
    "\"help\" for everything else (mail, deadlines, forms, documents, their own files and Mac, research, official paperwork, to-dos "
    "about their life), even if Admin Helper is mentioned in passing.")


def needs_name(chat):
    d = chat.data
    return (d.get('kind') != 'tracker' and not d.get('named') and chat.id not in NAMING
            and any(m['role'] == 'user' for m in d['messages']))


def haiku(system, text, timeout=90):
    """One tool-less Haiku call; returns the reply text ('' on failure)."""
    env = {**os.environ, 'PATH': PATH, 'TERM': 'dumb'}
    env.pop('CLAUDECODE', None)
    r = subprocess.run([CLAUDE, '-p', '--model', 'haiku', '--output-format', 'stream-json', '--verbose',
                        '--no-session-persistence', '--strict-mcp-config', '--tools', '', '--system-prompt', system,
                        '--settings', json.dumps({'alwaysThinkingEnabled': False})],
                       input=text, cwd=HOME, env=env, capture_output=True, text=True, timeout=timeout)
    out = ''
    for line in r.stdout.splitlines():
        try:
            d = json.loads(line)
        except ValueError:
            continue
        if d.get('type') == 'rate_limit_event':
            record_usage(d.get('rate_limit_info'))
        elif d.get('type') == 'result' and not d.get('is_error'):
            out = d.get('result') or ''
    return out


def name_chats(chats):
    chats = [c for c in chats if c.id not in NAMING]
    if not chats:
        return
    NAMING.update(c.id for c in chats)

    def work():
        try:
            parts = []
            for c in chats:
                msgs = c.data['messages']
                first = next((m.get('text') or '' for m in msgs if m['role'] == 'user'), '')
                rep = next((m for m in msgs if m['role'] == 'assistant'), None) or {}
                reply = ' '.join(b.get('text', '') for b in rep.get('blocks') or [] if b.get('type') == 'text')
                parts.append(f"<chat id=\"{c.id}\">\n<first_message>{first[:1500]}</first_message>\n"
                             f"<reply_start>{' '.join(reply.split())[:500]}</reply_start>\n</chat>")
            out = haiku(NAME_SYSTEM, '\n\n'.join(parts), timeout=60 + 10 * len(chats))
            i, j = out.find('{'), out.rfind('}')
            res = json.loads(out[i:j + 1]) if i >= 0 and j > i else {}
            for c in chats:
                r = res.get(c.id)
                if not isinstance(r, dict) or c.id not in CHATS_BY_ID:
                    continue
                if r.get('category') in CATEGORIES and not c.data.get('category'):
                    c.data['category'] = r['category']
                title = short(r.get('title') or '', 48).strip(' ."\'')
                c.data['named'] = True
                if title and not c.data.get('title_manual'):
                    c.emit({'t': 'title', 'title': title}, save=True)
                else:
                    with c.lock:
                        c.save()
        except Exception as e:
            print('naming chats failed', e, file=sys.stderr)
        finally:
            NAMING.difference_update(c.id for c in chats)
    threading.Thread(target=work, daemon=True).start()


def name_old_chats():
    time.sleep(5)
    todo = []
    for c in list(CHATS_BY_ID.values()):
        if needs_name(c) and c.proc is None:
            first = next((m.get('text') or '' for m in c.data['messages'] if m['role'] == 'user'), '')
            if c.data['title'] not in (short(first.split('\n')[0], 60), 'New chat'):
                c.data['title_manual'] = True  # renamed by the user before naming existed
            todo.append(c)
    for k in range(0, len(todo), 20):
        name_chats(todo[k:k + 20])
        time.sleep(1)


# ---------------------------------------------------------------- scheduled messages
# The user can schedule a message for when their plan limit resets (or for a time): composer clock button, Send
# while the limit is reached, or "Send again when the limit resets" under a limit error. Stored per chat in
# data['scheduled'] = [{id, text, files (paths), at, mode: reset|time, window, tries, created}], mirrored by
# the `sched` op. sched_loop() sends what is due once the chat is idle; if that reply hits the limit again
# (the usage data was stale), it goes back in the queue for the next reset, at most SCHED_MAX_TRIES times.
SCHED_GRACE = 45          # seconds after the reset, so the limit is surely lifted
SCHED_MAX_TRIES = 3       # for a reply that was cut off in the middle: each try repeats work
SCHED_MAX_WAITS = 20      # for a message that never got started
CREDIT_PARALLEL = 2       # chats from "Waiting for credits" that run at the same time, so a long queue doesn't eat a fresh limit at once
SCHED_LOCK = threading.Lock()
SCHED_KICK = threading.Event()
AWAY_RETRY = 180          # seconds between tries while Claude is signed out or the Mac is offline
AWAY = {'until': 0}       # nothing from "Waiting for credits" is sent before this time
AWAY_ERR = re.compile(r"not logged in|run /login|log in again|oauth token|authentication_error|failed to authenticate|unable to connect|"
                      r"connection error|fetch failed|ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT", re.I)
LIMIT_ERR = re.compile(r"hit your .{0,40}limit|usage limit reached|limit reached|rate limit", re.I)
CAFF = {'proc': None, 'until': 0}


def is_limit_error(err):
    return bool(err and LIMIT_ERR.search(str(err)))


def is_away_error(err):
    """Claude couldn't be reached at all: signed out, or no internet."""
    return bool(err and AWAY_ERR.search(str(err)))


def limit_window(err):
    e = str(err or '').lower()
    return 'seven_day' if ('weekly' in e or 'week' in e) else 'five_hour' if ('5-hour' in e or 'session' in e) else None


def limit_reset(window=None):
    """(timestamp, window) when the plan limit the user is up against resets, from data/usage.json, or None.

    The window that is used up (status not allowed, or 100%) wins, the later one if both are; with none
    used up, the next 5-hour reset."""
    u = read_json(USAGE_PATH, {})
    now = time.time()
    wins = {k: w for k, w in u.items() if isinstance(w, dict) and isinstance(w.get('resets'), (int, float)) and w['resets'] > now - 60}
    if window in wins:
        return wins[window]['resets'], window
    full = [k for k, w in wins.items() if w.get('status') not in (None, 'allowed', 'allowed_warning') or (w.get('used') or 0) >= 1]
    if full:
        k = max(full, key=lambda k: wins[k]['resets'])
        return wins[k]['resets'], k
    if 'five_hour' in wins:
        return wins['five_hour']['resets'], 'five_hour'
    return None


def limit_reset_fresh(window=None):
    """limit_reset(), fetching the numbers first (up to ~25 s) when none are known."""
    r = limit_reset(window)
    if r:
        return r
    refresh_usage()
    for _ in range(50):
        time.sleep(0.5)
        if not USAGE_STATE['refreshing']:
            break
    return limit_reset(window)


def limit_full():
    """(timestamp, window) when the limit resets if it is used up right now (as far as known), else None."""
    now = time.time()
    full = [(w['resets'], k) for k, w in read_json(USAGE_PATH, {}).items()
            if isinstance(w, dict) and isinstance(w.get('resets'), (int, float)) and w['resets'] > now
            and (w.get('status') not in (None, 'allowed', 'allowed_warning') or (w.get('used') or 0) >= 1)]
    return max(full) if full else None


def credit_item(text, files=()):
    return {'id': uuid.uuid4().hex[:8], 'text': text, 'files': list(files), 'at': time.time(), 'mode': 'reset',
            'window': None, 'tries': 0, 'created': time.time()}


def never_started(data, test=is_limit_error):
    """True if the last reply consists of nothing but the limit message (or, with is_away_error, the connection error)."""
    msgs = data['messages']
    if len(msgs) < 2 or msgs[-1]['role'] != 'assistant' or msgs[-2]['role'] != 'user':
        return False
    return all(b.get('type') == 'text' and test(b.get('text')) for b in msgs[-1].get('blocks') or [])


def wait_credits(chat, text, files=()):
    """Put a message into "Waiting for credits"; it goes out right away if there are credits."""
    it = credit_item(text, files)
    full = limit_full()
    if full:
        it.update(at=full[0] + SCHED_GRACE, window=full[1])
    sched_put(chat, it)
    SCHED_KICK.set()
    return it


def sched_act(chat, sid, action):
    """Cancel a waiting message, or send it now. Returns it, or None if it is gone."""
    it = sched_take(chat, sid)
    if it and action == 'now':
        if chat.proc is not None:
            add_message(chat, it['text'], [f for f in it.get('files') or [] if os.path.exists(f)])
        else:
            sched_fire(chat, it)
    return it


def sched_put(chat, item):
    with SCHED_LOCK:
        items = [x for x in chat.data.get('scheduled') or [] if x['id'] != item['id']] + [item]
        chat.emit({'t': 'sched', 'items': sorted(items, key=lambda x: x['at'])}, save=True)


def sched_take(chat, sid):
    """Remove a scheduled message and return it (None if it is gone)."""
    with SCHED_LOCK:
        items = chat.data.get('scheduled') or []
        it = next((x for x in items if x['id'] == sid), None)
        if it:
            chat.emit({'t': 'sched', 'items': [x for x in items if x['id'] != sid]}, save=True)
        return it


def sched_fire(chat, item):
    files = [f for f in item.get('files') or [] if os.path.exists(f)]
    start_turn(chat, item['text'], files)
    chat.run.sched_item = item


def sched_loop():
    while True:
        SCHED_KICK.wait(10)
        SCHED_KICK.clear()
        try:
            sched_tick()
        except Exception as e:
            print('sending waiting messages failed', e, file=sys.stderr)


def sched_tick():
    now = time.time()
    soon, due = 0, []
    chats = list(CHATS_BY_ID.values())
    for c in chats:
        items = [] if c.data.get('deleted') else c.data.get('scheduled') or []
        for x in items:
            if x['at'] - now < 6 * 3600:
                soon = max(soon, x['at'])
        ready = [x for x in items if x['at'] <= now]
        if ready and c.proc is None:  # a reply is running: send when it is done
            due.append((c, min(ready, key=lambda x: x['at'])))
    busy = sum(1 for c in chats if c.proc is not None and (getattr(c.run, 'sched_item', None) or {}).get('mode') == 'reset')
    full = limit_full()
    for c, x in sorted(due, key=lambda d: (d[1].get('created', 0), d[1]['at'])):
        if x['mode'] == 'reset':
            if full:  # used up (again) before its turn came: wait for the next reset, without a failed try
                if sched_take(c, x['id']):
                    sched_put(c, {**x, 'at': full[0] + SCHED_GRACE, 'window': full[1]})
                continue
            if busy >= CREDIT_PARALLEL or now < AWAY['until']:
                continue
            busy += 1
        it = sched_take(c, x['id'])
        if it:
            try:
                sched_fire(c, it)
            except Exception as e:
                print('scheduled message failed', e, file=sys.stderr)
    keep_awake(soon)


def keep_awake(until):
    """While a scheduled message is due within 6 hours, keep the Mac from idle sleep (caffeinate -i).
    A closed lid still sleeps; the message then goes out when the Mac wakes."""
    p = CAFF['proc']
    running = p is not None and p.poll() is None
    if until and (not running or until > CAFF['until']):
        if running:
            p.terminate()
        secs = int(until - time.time()) + 600
        try:
            CAFF['proc'] = subprocess.Popen(['/usr/bin/caffeinate', '-i', '-t', str(max(secs, 60))],
                                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            CAFF['until'] = until
        except OSError as e:
            print('caffeinate failed', e, file=sys.stderr)
    elif not until and running:
        p.terminate()
        CAFF['proc'], CAFF['until'] = None, 0



# ---------------------------------------------------------------- approvals (Ask) and permissions
# bin/gate asks here when a rule is set to Ask: the chat shows a card with Allow / Deny, and the gate waits.
APPROVALS = {}   # id -> {'chat', 'key', 'decision': pending|allow|deny|expired, 'created'}
APPROVAL_COND = threading.Condition()


def approval_request(b):
    c = CHATS_BY_ID.get(str(b.get('chat') or ''))
    if not c or c.proc is None:
        return {'decision': 'deny'}
    aid = secrets.token_hex(6)
    with APPROVAL_COND:
        APPROVALS[aid] = {'chat': c.id, 'key': 'ap-' + aid, 'decision': 'pending', 'created': time.time()}
    c.emit({'t': 'block', 'block': {'type': 'tool', 'kind': 'approval', 'key': 'ap-' + aid, 'id': aid, 'icon': 'tool',
                                    'label': short(b.get('title') or 'Claude wants to do something', 160),
                                    'detail': str(b.get('detail') or '')[:4000], 'status': 'running', 'decision': 'pending'}}, save=True)
    c.emit({'t': 'status', 'status': 'Waiting for your OK…'})
    return {'id': aid}


def approval_decide(aid, decision):
    with APPROVAL_COND:
        a = APPROVALS.get(aid)
        if not a or a['decision'] != 'pending':
            return a
        a['decision'] = decision
        APPROVAL_COND.notify_all()
    c = CHATS_BY_ID.get(a['chat'])
    if c:
        c.emit({'t': 'set', 'key': a['key'], 'patch': {'decision': {'allow': 'allowed', 'deny': 'denied'}.get(decision, 'expired'),
                                                       'status': 'done' if decision == 'allow' else 'error'}}, save=True)
        if c.proc is not None:
            c.emit({'t': 'status', 'status': 'Working…'})
    return a


def approval_wait(aid, secs):
    end = time.time() + min(max(secs, 0), 30)
    with APPROVAL_COND:
        while True:
            a = APPROVALS.get(aid)
            if not a:
                return 'deny'
            if a['decision'] != 'pending':
                return a['decision']
            left = end - time.time()
            if left <= 0:
                return 'pending'
            APPROVAL_COND.wait(left)


def expire_approvals(chat_id):
    for aid, a in list(APPROVALS.items()):
        if a['chat'] == chat_id and a['decision'] == 'pending':
            approval_decide(aid, 'expired')
    for aid, a in list(APPROVALS.items()):  # forget old ones
        if time.time() - a['created'] > 86400:
            APPROVALS.pop(aid, None)


def permissions_view():
    pf = P.load()
    rules, seen = pf['rules'], P.load_seen()
    feats = [{'key': k, 'group': g, 'label': label, 'desc': desc, 'kind': kind, 'levels': list(P.LEVELS[kind]),
              'level': P.level(rules, k), 'default': default, 'by': by}
             for k, (g, label, desc, kind, default, by) in P.FEATURES.items()]
    conns = []
    for pre in sorted(set(seen) | set(P.CONNECTOR_DEFAULTS), key=lambda x: seen.get(x, {}).get('name', x).lower()):
        e = seen.get(pre, {})
        tools = e.get('tools', [])
        conns.append({'prefix': pre, 'name': e.get('name', pre), 'status': e.get('status'), 'seen': e.get('seen'),
                      'read_tools': [t for t in tools if P.tool_kind(t) == 'read'],
                      'write_tools': [t for t in tools if P.tool_kind(t) != 'read'],
                      'read': P.level(rules, f'connector:{pre}:read'), 'write': P.level(rules, f'connector:{pre}:write')})
    return {'installed': pf['installed'], 'locked': pf['locked'], 'updated': pf['updated'], 'path': P.POLICY_PATH,
            'features': feats, 'groups': P.GROUP_ORDER, 'connectors': conns, 'levels': {k: list(v) for k, v in P.LEVELS.items()}}


WA_SYNC_APP = '/Library/Application Support/AdminHelper/WhatsApp Sync.app'
WA_ALLOW = P.POLICY_DIR + '/whatsapp-allowed.json'
WA_STATUS = os.path.expanduser('~/Library/Application Support/AdminHelper/whatsapp-view/status.json')


def whatsapp_view():
    """Settings → WhatsApp: is the sync app installed, which chats are allowed (root-owned list), when was the last sync."""
    allowed, locked = [], P.locked_path(WA_ALLOW)
    if locked:
        try:
            with open(WA_ALLOW) as f:
                allowed = [{'name': c.get('name') or c.get('jid'), 'kind': c.get('kind')} for c in json.load(f).get('chats', [])]
        except (OSError, ValueError, AttributeError):
            allowed = []
    try:
        with open(WA_STATUS) as f:
            st = json.load(f)
    except (OSError, ValueError):
        st = {}
    return {'installed': os.path.isdir(WA_SYNC_APP) and P.locked_path(WA_SYNC_APP), 'allowed': allowed,
            'synced': st.get('finished'), 'ok': st.get('ok'), 'error': st.get('error')}


def _as_string(s):
    return '"' + s.replace('\\', '\\\\').replace('"', '\\"') + '"'


def permissions_apply(changes):
    """Writes the root-owned rules file through macOS's administrator prompt, which shows the change.
    Nothing running as the user (Claude included) can write that file without their Mac password."""
    pf = P.load()
    if not isinstance(changes, dict) or (not changes and pf['locked']):
        return {'status': 'unchanged'}
    rules, seen = pf['rules'], P.load_seen()
    prefixes = set(seen) | set(P.CONNECTOR_DEFAULTS)
    new = {k: P.level(rules, k) for k in P.FEATURES}
    for pre in prefixes:
        for part in ('read', 'write'):
            new[f'connector:{pre}:{part}'] = P.level(rules, f'connector:{pre}:{part}')
    for k in rules:  # keep rules of connectors that are not connected right now
        if P.kind_of(k) and k not in new:
            new[k] = P.level(rules, k)
    lines = []
    for k, v in changes.items():
        m = re.fullmatch(r'connector:([\w-]+):(?:read|write)', str(k))
        if not P.valid_change(k, v) or (m and m.group(1) not in prefixes):
            return {'status': 'error', 'message': f'Not a valid setting: {k} = {v}'}
        if new.get(k) != v:
            lines.append(f'{P.feature_label(k)}: {P.LEVEL_NAMES[new[k]]} → {P.LEVEL_NAMES[v]}')
            new[k] = v
    if not lines and pf['locked']:
        return {'status': 'unchanged'}
    content = json.dumps({'version': 1, 'updated': time.strftime('%Y-%m-%dT%H:%M:%S%z'), 'rules': dict(sorted(new.items()))},
                         indent=1, ensure_ascii=False)
    b64 = base64.b64encode(content.encode()).decode()
    d, tmp = P.POLICY_DIR, P.POLICY_DIR + '/.permissions.json.new'
    sh = (f"/bin/mkdir -p '{d}' && /usr/sbin/chown root:wheel '{d}' && /bin/chmod 755 '{d}' && /bin/rm -f '{tmp}' && "
          f"/bin/echo '{b64}' | /usr/bin/base64 -D > '{tmp}' && /usr/sbin/chown root:wheel '{tmp}' && /bin/chmod 644 '{tmp}' && "
          f"/bin/mv -f '{tmp}' '{P.POLICY_PATH}'")
    shown = lines or ['Install the permission file with the current rules']
    prompt = 'Admin Helper: change what Claude may do\n\n' + '\n'.join('• ' + x for x in shown[:12]) + \
             ('\n…' if len(shown) > 12 else '') + '\n\nEnter your Mac password to confirm.'
    try:
        r = subprocess.run(['/usr/bin/osascript', '-e', f'do shell script {_as_string(sh)} with prompt {_as_string(prompt)} '
                            'with administrator privileges'], capture_output=True, text=True, timeout=900)
    except subprocess.TimeoutExpired:
        return {'status': 'cancelled', 'message': 'No answer to the password prompt.'}
    if r.returncode != 0:
        if '-128' in r.stderr:
            return {'status': 'cancelled', 'message': 'Cancelled: nothing changed.'}
        return {'status': 'error', 'message': (r.stderr or r.stdout).strip()[-400:] or 'Could not save the rules.'}
    after = P.load()
    if not after['locked'] or any(P.level(after['rules'], k) != v for k, v in changes.items()):
        return {'status': 'error', 'message': 'The rules file was written but does not read back correctly.'}
    return {'status': 'saved', 'changes': lines}


class CatchupRun(threading.Thread):
    """Runs bin/catchup (the catch-up pipeline) for the Catch-up chat instead of a Claude turn. Each pipeline
    step becomes a tool line in the reply, its report the reply text. Messages the user sends meanwhile are
    queued and answered by a normal Claude turn afterwards, which gets the report as context."""

    def __init__(self, chat):
        super().__init__(daemon=True)
        self.chat = chat
        self.keys = {}           # pipeline step id -> block key
        self.queue = []          # messages sent while it runs
        self.lock = threading.Lock()
        self.closed = False
        self.stderr = []
        self.t0 = time.time()

    def inject(self, prompt, text, files):
        with self.lock:
            if self.closed:
                return False
            self.queue.append({'prompt': prompt, 'text': text, 'files': files})
            items = [{'text': q['text'], 'files': q['files']} for q in self.queue]
        self.chat.emit({'t': 'queued', 'items': items}, save=True)
        return True

    def read_err(self, proc):
        for line in proc.stderr:
            self.stderr.append(line)
            del self.stderr[:-100]

    def step(self, e):
        chat = self.chat
        key = self.keys.get(e.get('id'))
        if key is None:
            block = {'type': 'tool', 'name': 'Catch-up', 'icon': e.get('icon') or 'todo', 'label': e.get('label') or 'Step',
                     'detail': e.get('detail') or '', 'status': e.get('status') or 'running', 'key': uuid.uuid4().hex[:10]}
            self.keys[e.get('id')] = block['key']
            chat.emit({'t': 'block', 'block': block}, save=True)
        else:
            patch = {k: e[k] for k in ('label', 'detail', 'status', 'icon') if e.get(k) is not None}
            chat.emit({'t': 'set', 'key': key, 'patch': patch}, save=True)

    def run(self):
        chat = self.chat
        s = settings()
        env = {**os.environ, 'PATH': PATH, 'ADMIN_HELPER': '1', 'CLAUDE_CODE_DISABLE_AUTO_MEMORY': '1', 'ADMIN_HELPER_CHAT': chat.id, 'ADMIN_HELPER_PORT': str(PORT),
               'ADMIN_HELPER_CLAUDE': CLAUDE, 'TERM': 'dumb'}
        env.pop('CLAUDECODE', None)
        cmd = [sys.executable, '-I', CATCHUP, '--events', '--model', s.get('tracker_model') or 'sonnet']
        end = None
        try:
            proc = subprocess.Popen(cmd, cwd=ROOT, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                    stderr=subprocess.PIPE, text=True, bufsize=1, start_new_session=True)
        except Exception as e:
            proc, end = None, {'status': 'error', 'error': f'Could not start the catch-up check: {e}'}
        if proc:
            chat.proc = proc
            threading.Thread(target=self.read_err, args=(proc,), daemon=True).start()
            for line in proc.stdout:
                try:
                    e = json.loads(line)
                except ValueError:
                    continue
                try:
                    ev = e.get('ev')
                    if ev == 'step':
                        self.step(e)
                    elif ev == 'text':
                        chat.emit({'t': 'block', 'block': {'type': 'text', 'text': e.get('text') or '', 'key': uuid.uuid4().hex[:10]}}, save=True)
                    elif ev == 'context':
                        chat.data['catchup_context'] = e.get('text')
                    elif ev == 'end':
                        end = e
                except Exception as ex:
                    print('catch-up event error', ex, file=sys.stderr)
            code = proc.wait()
            if chat.stopping:
                end = {'status': 'stopped'}
            elif end is None:
                end = {'status': 'error', 'error': ''.join(self.stderr)[-1500:].strip() or f'The catch-up check exited with code {code}.'}
        last = last_assistant(chat.data) or {}
        for b in last.get('blocks') or []:  # steps that never finished
            if b.get('key') in self.keys.values() and b.get('status') == 'running':
                chat.emit({'t': 'set', 'key': b['key'], 'patch': {'status': 'stopped' if end['status'] == 'stopped' else 'error'}})
        chat.emit({'t': 'end', 'status': end.get('status') or 'error', 'error': end.get('error'), 'cost': end.get('cost'),
                   'duration': round((time.time() - self.t0) * 1000)}, save=True)
        # follow-up questions start a fresh Claude session that gets the report (start_turn adds catchup_context)
        chat.data['session_id'] = str(uuid.uuid4())
        chat.data['session_started'] = False
        with self.lock:
            self.closed = True
            queue = self.queue
        chat.run = None
        chat.proc = None
        stopped = chat.stopping
        chat.stopping = False
        if queue and stopped:
            chat.emit({'t': 'queued', 'items': [], 'unsent': [q['text'] for q in queue]}, save=True)
        elif queue:
            chat.emit({'t': 'queued', 'items': []}, save=True)
            start_turn(chat, '\n\n'.join(q['text'] for q in queue), [f for q in queue for f in q['files']],
                       prompt='\n\n'.join(q['prompt'] for q in queue))
        with chat.lock:
            chat.lock.notify_all()


def make_prompt(text, files):
    prompt = text
    if files:
        prompt += '\n\n[Files the user attached in the app, saved at:\n' + '\n'.join(f'- {f}' for f in files) + '\n]'
    return prompt


def add_message(chat, text, files):
    """The user sent a message while a reply is running: hand it to Claude Code right away.

    If the process is already shutting down (its reply just ended), wait for it to exit and start a
    normal new reply instead. Returns False if that did not happen in time."""
    run = chat.run
    if run is not None and run.inject(make_prompt(text, files), text, [os.path.basename(f) for f in files]):
        return True
    with chat.lock:
        chat.lock.wait_for(lambda: chat.proc is None, timeout=10)
    if chat.proc is not None:
        return False
    start_turn(chat, text, files)
    return True


def start_turn(chat, text, files, prompt=None):
    check = prompt is None and is_check(chat, text, files)
    prompt = prompt or make_prompt(text, files)
    ctx = chat.data.pop('catchup_context', None) if chat.data.get('kind') == 'tracker' and not check else None
    if ctx:  # first message after a pipeline check: Claude gets the check's report (it is not in its session)
        rep = last_assistant(chat.data) or {}
        text_blocks = '\n'.join(b.get('text', '') for b in rep.get('blocks') or [] if b.get('type') == 'text')
        prompt = f"{ctx}\n[The report:]\n{text_blocks}\n\n[the user's message:]\n{prompt}"
    first = not any(m['role'] == 'user' for m in chat.data['messages'])
    with chat.lock:
        chat.ops = []
    chat.emit({'t': 'msg', 'msg': {'role': 'user', 'text': text, 'files': [os.path.basename(f) for f in files],
                                   'ts': time.time()}})
    if first and chat.data.get('kind') != 'tracker':
        title = short(text.split('\n')[0], 60) or 'New chat'
        chat.emit({'t': 'title', 'title': title})
    chat.emit({'t': 'msg', 'msg': {'role': 'assistant', 'blocks': [], 'status': 'running',
                                   'activity': 'Thinking…', 'ts': time.time()}}, save=True)
    chat.proc = True  # reserve before the thread starts
    chat.run = CatchupRun(chat) if check else Run(chat, prompt)
    chat.run.start()


def stop_turn(chat):
    p = chat.proc
    if not p or p is True:
        return
    chat.stopping = True
    try:
        os.killpg(p.pid, signal.SIGINT)
    except ProcessLookupError:
        return

    def hard():
        time.sleep(4)
        if p.poll() is None:
            try:
                os.killpg(p.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
    threading.Thread(target=hard, daemon=True).start()


# ---------------------------------------------------------------- actions shared by the Mac app and the phone (phone.py)
def settings_save(b):
    s = settings()
    for k in SETTING_VALUES:
        if k in b:
            if b[k] not in SETTING_VALUES[k]:
                raise ValueError(f'invalid value for {k}')
            s[k] = b[k]
    write_json(SETTINGS_PATH, s)
    return s


def tracker_check():
    """Start a Catch-up check unless one is running. Returns (chat, started)."""
    c = tracker_chat()
    if c.proc is not None:
        return c, False
    # Each check starts a fresh Claude session (the to-do list holds the state), so checks don't
    # re-read all earlier checks. Follow-up questions in the chat resume the latest check.
    if c.data.get('session_started'):
        c.data['session_id'] = str(uuid.uuid4())
        c.data['session_started'] = False
    start_turn(c, TRACKER_CHECK, [])
    return c, True


def sched_add(c, text, files, mode, at=None, window=None):
    """Schedule a message for a time (mode 'time', at = timestamp) or for when the limit resets."""
    if not text and not files:
        raise ValueError('empty message')
    if mode == 'time':
        try:
            at = float(at)
        except (TypeError, ValueError):
            raise ValueError('at must be a timestamp')
        if not at >= time.time() - 60:
            raise ValueError('That time is in the past')
        if at > time.time() + 366 * 86400:
            raise ValueError('That time is more than a year away')
        window = None
    else:
        r = limit_reset_fresh(window)
        if not r:
            raise ValueError("Don't know when the limit resets yet: refresh the usage first, then try again")
        at, window = r[0] + SCHED_GRACE, r[1]
    item = {'id': uuid.uuid4().hex[:8], 'text': text or '(see attached files)', 'files': files, 'at': at,
            'mode': 'time' if mode == 'time' else 'reset', 'window': window, 'tries': 0, 'created': time.time()}
    sched_put(c, item)
    return item


def upload_path(c, name):
    """A free path in the chat's upload folder for a file called name."""
    name = re.sub(r'[^\w .()-]', '_', os.path.basename(str(name or '')))[:120].lstrip('.') or 'file'
    d = os.path.join(UPLOADS, c.id)
    os.makedirs(d, exist_ok=True)
    path = os.path.join(d, name)
    stem, ext = os.path.splitext(path)
    i = 2
    while os.path.exists(path):
        path = f'{stem} ({i}){ext}'
        i += 1
    return path


def chat_edit(c, b):
    """Rename, move, pin, delete (softly) or restore a chat, or set its own model/effort."""
    if 'category' in b and b['category'] not in CATEGORIES:
        raise ValueError('unknown category')
    if b.get('model', '') not in MODELS or b.get('effort', '') not in EFFORTS:
        raise ValueError('unknown model or effort')
    if 'title' in b:
        c.data['title_manual'] = True  # automatic naming never overwrites the user's own title
        c.emit({'t': 'title', 'title': short(str(b['title']), 80) or 'Untitled'}, save=True)
    if b.get('deleted'):
        stop_turn(c)
    with c.lock:
        if 'category' in b:
            c.data['category'] = b['category']
        if 'deleted' in b:  # soft delete: the chat moves to the Deleted section; chat_purge removes it for good
            c.data['deleted'] = time.time() if b['deleted'] else None
        if 'pinned' in b:
            c.data['pinned'] = bool(b['pinned'])
        for k in ('model', 'effort'):  # '' = the default for this kind of chat
            if k in b:
                c.data[k] = b[k] or None
        c.save()
    return {**c.summary(), 'model': c.data.get('model'), 'effort': c.data.get('effort')}


def chat_purge(c):
    """Remove a chat and its uploaded files for good."""
    stop_turn(c)
    with CHATS_LOCK:
        CHATS_BY_ID.pop(c.id, None)
    try:
        os.remove(c.path())
    except FileNotFoundError:
        pass
    shutil.rmtree(os.path.join(UPLOADS, c.id), ignore_errors=True)


# ---------------------------------------------------------------- http
MIME = {'.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
        '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.ttf': 'font/ttf', '.json': 'application/json'}


class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'
    server_version = 'AdminHelper'

    def log_message(self, fmt, *args):
        pass

    def send(self, code, body=b'', ctype='application/json', extra=None):
        if isinstance(body, (dict, list)):
            body = json.dumps(body, ensure_ascii=False).encode()
        elif isinstance(body, str):
            body = body.encode()
        self.send_response(code)
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        self.send_header('X-Content-Type-Options', 'nosniff')
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def host_ok(self):
        return self.headers.get('Host', '') in (f'127.0.0.1:{PORT}', f'localhost:{PORT}')

    def authed(self, qs=None):
        tok = self.headers.get('X-Token') or ((qs or {}).get('token') or [''])[0]
        return secrets.compare_digest(tok, TOKEN)

    def body(self):
        n = int(self.headers.get('Content-Length') or 0)
        if n > 60 * 1024 * 1024:
            raise ValueError('too large')
        raw = self.rfile.read(n) if n else b''
        return json.loads(raw or b'{}')

    def do_GET(self):
        if not self.host_ok():
            return self.send(403, {'error': 'bad host'})
        u = urlparse(self.path)
        qs = parse_qs(u.query)
        p = u.path
        if p == '/health':
            return self.send(200, {'ok': True, 'app': 'admin-helper'})
        if p == '/' or p == '/index.html':
            html = open(os.path.join(STATIC, 'index.html')).read().replace('__TOKEN__', TOKEN)
            return self.send(200, html, MIME['.html'], {'Content-Security-Policy':
                "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self' ws://127.0.0.1:%d ws://localhost:%d" % (PORT, PORT)})
        if p.startswith('/static/'):
            f = os.path.normpath(os.path.join(STATIC, p[len('/static/'):]))
            if not f.startswith(STATIC + os.sep) or not os.path.isfile(f):
                return self.send(404, {'error': 'not found'})
            return self.send(200, open(f, 'rb').read(), MIME.get(os.path.splitext(f)[1], 'application/octet-stream'))
        if not self.authed(qs):
            return self.send(403, {'error': 'unauthorized'})
        if p == '/api/chats':
            lst = sorted((c.summary() for c in CHATS_BY_ID.values()), key=lambda s: (not s['pinned'], -s['updated']))
            return self.send(200, lst)
        if p == '/api/settings':
            return self.send(200, settings())
        if p == '/api/usage':
            return self.send(200, usage_view())
        if p == '/api/todos':
            return self.send(200, todos_view())
        if p == '/api/notes':  # archived notes, newest first; ?q= searches their text
            return self.send(200, {'notes': notes.listing((qs.get('q') or [''])[0])})
        m = re.fullmatch(r'/api/notes/(\w+)', p)
        if m:
            try:
                return self.send(200, notes.get(m.group(1)))
            except KeyError:
                return self.send(404, {'error': 'no such note'})
        if p == '/api/mail/accounts':
            return self.send(200, vault_accounts())
        if p == '/api/whatsapp':
            return self.send(200, whatsapp_view())
        if p == '/api/phone':
            return self.send(200, phone.view())
        if p == '/api/permissions':
            return self.send(200, permissions_view())
        m = re.fullmatch(r'/api/approvals/(\w+)', p)
        if m:
            return self.send(200, {'decision': approval_wait(m.group(1), float((qs.get('wait') or ['0'])[0] or 0))})
        if p == '/api/terms':
            return self.send(200, terminals.listing())
        m = re.fullmatch(r'/api/terms/(\w+)/ws', p)
        if m:
            t = terminals.TERMS.get(m.group(1))
            if self.headers.get('Origin', '') not in (f'http://127.0.0.1:{PORT}', f'http://localhost:{PORT}'):
                return self.send(403, {'error': 'bad origin'})
            return terminals.serve(self, t) if t else self.send(404, {'error': 'no such terminal'})
        m = re.fullmatch(r'/api/chats/(\w+)', p)
        if m:
            c = CHATS_BY_ID.get(m.group(1))
            if not c:
                return self.send(404, {'error': 'no such chat'})
            with c.lock:
                return self.send(200, {**c.data, 'running': c.proc is not None, 'seq': c.seq})
        m = re.fullmatch(r'/api/chats/(\w+)/events', p)
        if m:
            return self.sse(m.group(1), int((qs.get('after') or ['0'])[0]))
        return self.send(404, {'error': 'not found'})

    def sse(self, cid, after):
        c = CHATS_BY_ID.get(cid)
        if not c:
            return self.send(404, {'error': 'no such chat'})
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Connection', 'keep-alive')
        self.end_headers()
        self.close_connection = True
        try:
            while True:
                with c.lock:
                    if c.seq == after:
                        c.lock.wait(timeout=15)
                    first = c.ops[0]['seq'] if c.ops else c.seq + 1
                    if after > c.seq or (after < c.seq and after < first - 1):  # after > seq: server restarted, seq began again at 0
                        pending = None  # missed ops: tell the client to reload
                    else:
                        pending = [o for o in c.ops if o['seq'] > after]
                if pending is None:
                    self.wfile.write(b'event: resync\ndata: {}\n\n')
                    self.wfile.flush()
                    return
                if pending:
                    for o in pending:
                        self.wfile.write(b'data: ' + json.dumps(o, ensure_ascii=False).encode() + b'\n\n')
                    after = pending[-1]['seq']
                else:
                    self.wfile.write(b': ping\n\n')
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, OSError):
            return

    def do_POST(self):
        if not self.host_ok() or not self.authed():
            return self.send(403, {'error': 'unauthorized'})
        p = urlparse(self.path).path
        try:
            b = self.body()
        except Exception as e:
            return self.send(400, {'error': str(e)})
        if p == '/api/chats':
            c = new_chat()
            return self.send(200, {**c.data, 'running': False, 'seq': c.seq})
        if p == '/api/terms':
            try:
                return self.send(200, terminals.create(b).info())
            except (OSError, ValueError) as e:
                return self.send(400, {'error': str(e)})
        if p == '/api/phone/pair':  # Settings → Phone: a QR code with a one-time secret
            r = phone.pair_start()
            return self.send(200, r) if r else self.send(409, {'error': 'This Mac is not on a Wi-Fi or local network. Connect it, then try again.'})
        if p == '/api/phone/network':  # allow or forget the network this Mac is on now
            return self.send(200, {'ok': phone.allow(bool(b.get('allow')))})
        if p == '/api/usage/refresh':
            refresh_usage()
            return self.send(200, usage_view())
        if p == '/api/settings':
            try:
                return self.send(200, settings_save(b))
            except ValueError as e:
                return self.send(400, {'error': str(e)})
        if p == '/api/open':
            path = os.path.realpath(os.path.expanduser(b.get('path', '')))
            if not path.startswith(HOME + os.sep) or not os.path.exists(path):
                return self.send(404, {'error': 'File not found: ' + b.get('path', '')})
            subprocess.Popen(['open', '-R', path] if b.get('reveal') else ['open', path])
            return self.send(200, {'ok': True})
        if p == '/api/todos':  # The user adds a to-do in the app
            try:
                return self.send(200, todo_add(b))
            except ValueError as e:
                return self.send(400, {'error': str(e)})
        if p.startswith('/api/notes/'):  # scratch pad and archived notes: /scratch, /archive, /<id>
            return self.notes_post(p[len('/api/notes/'):], b)
        if p in ('/api/tracker', '/api/tracker/check'):  # open the Catch-up chat; /check also starts a check
            c, started = tracker_check() if p.endswith('/check') else (tracker_chat(), False)
            return self.send(200, {'id': c.id, 'started': started})
        if p == '/api/approvals':  # from bin/gate: a tool call set to Ask
            return self.send(200, approval_request(b))
        m = re.fullmatch(r'/api/approvals/(\w+)(/expire)?', p)
        if m:  # The user clicked Allow / Deny on the card (or the gate gave up waiting)
            d = 'expired' if m.group(2) else b.get('decision')
            if d not in ('allow', 'deny', 'expired'):
                return self.send(400, {'error': 'decision must be allow or deny'})
            a = approval_decide(m.group(1), d)
            return self.send(200 if a else 404, {'decision': a['decision'] if a else None})
        if p == '/api/permissions':  # Settings → Permissions: macOS asks the user for their password
            return self.send(200, permissions_apply(b.get('changes')))
        if p == '/api/whatsapp/pick':  # opens the sync app's chat picker; the user ticks chats there, saving asks for their password
            if not os.path.isdir(WA_SYNC_APP):
                return self.send(400, {'error': 'The WhatsApp Sync app is not installed yet (run wasync/build.sh).'})
            subprocess.Popen(['/usr/bin/open', '-n', '-a', WA_SYNC_APP, '--args', 'pick'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            return self.send(200, {'status': 'opened'})
        if p == '/api/mail/connect':
            # Opens Mail Vault's own window, where the user types the password: it never passes through
            # this server or the browser. Blocks until they connect or cancels.
            args = [VAULT, 'add-account']
            if re.fullmatch(r'[a-z0-9_-]{1,30}', b.get('provider') or ''):  # the vault rejects unknown ones
                args += ['--provider', b['provider']]
            if re.fullmatch(r'[^\s@]+@[^\s@]+', str(b.get('email') or '')):
                args += ['--email', b['email']]
            try:
                r = subprocess.run(args, capture_output=True, text=True, timeout=1000)
            except subprocess.TimeoutExpired:
                return self.send(504, {'error': 'Mail Vault window timed out'})
            try:
                res = json.loads(r.stdout.strip().splitlines()[-1])
            except (ValueError, IndexError):
                res = {'status': 'error', 'message': (r.stderr or r.stdout).strip()[-500:] or f'mailvault exited with {r.returncode}'}
            return self.send(200, res)
        m = re.fullmatch(r'/api/chats/(\w+)/schedule(?:/(\w+))?', p)
        if m:  # schedule a message for when the limit resets / a time; or cancel / send now one that waits
            c = CHATS_BY_ID.get(m.group(1))
            if not c:
                return self.send(404, {'error': 'no such chat'})
            if m.group(2):
                act = b.get('action')
                if act not in ('cancel', 'now'):
                    return self.send(400, {'error': 'action must be cancel or now'})
                it = sched_act(c, m.group(2), act)
                if not it:
                    return self.send(404, {'error': 'already sent or cancelled'})
                return self.send(200, {'ok': True, 'item': it})
            text = (b.get('text') or '').strip()
            files = [f for f in b.get('files') or [] if isinstance(f, str) and f.startswith(UPLOADS) and os.path.exists(f)]
            for n in b.get('file_names') or []:  # "Send again": the files of the message that hit the limit
                f = os.path.join(UPLOADS, c.id, os.path.basename(str(n)))
                if os.path.isfile(f) and f not in files:
                    files.append(f)
            try:
                return self.send(200, sched_add(c, text, files, b.get('mode'), b.get('at'), b.get('window')))
            except ValueError as e:
                return self.send(400, {'error': str(e)})
        m = re.fullmatch(r'/api/chats/(\w+)/(send|stop|upload)', p)
        if m:
            c = CHATS_BY_ID.get(m.group(1))
            if not c:
                return self.send(404, {'error': 'no such chat'})
            action = m.group(2)
            if action == 'send':
                text = (b.get('text') or '').strip()
                files = [f for f in b.get('files') or [] if isinstance(f, str) and f.startswith(UPLOADS) and os.path.exists(f)]
                if not text and not files:
                    return self.send(400, {'error': 'empty message'})
                if c.proc is not None:  # reply still running: Claude takes it in after its current step
                    if not add_message(c, text or '(see attached files)', files):
                        return self.send(409, {'error': 'Still working on the last message'})
                    return self.send(200, {'ok': True, 'queued': True})
                start_turn(c, text or '(see attached files)', files)
                return self.send(200, {'ok': True})
            if action == 'stop':
                stop_turn(c)
                return self.send(200, {'ok': True})
            if action == 'upload':
                path = upload_path(c, b.get('name'))
                with open(path, 'wb') as f:
                    f.write(base64.b64decode(b.get('data') or ''))
                return self.send(200, {'path': path, 'name': os.path.basename(path)})
        return self.send(404, {'error': 'not found'})

    def notes_post(self, what, b):
        """POST /api/notes/scratch|archive|<id> {text, base}: save, or keep the scratch pad as an archived note."""
        base = b.get('base') if isinstance(b.get('base'), int) and not isinstance(b.get('base'), bool) else None
        try:
            m = re.fullmatch(r'(\w+)/files(?:/(\w+)/(open|delete))?', what)  # pictures and files of a note
            if m and m.group(3) == 'open':
                subprocess.Popen(['open', notes.file_path(m.group(1), m.group(2))])
                return self.send(200, {'ok': True})
            if m and m.group(3):
                return self.send(200, notes.remove_file(m.group(1), m.group(2)))
            if m:
                path = notes.temp_file()
                with open(path, 'xb') as f:
                    f.write(base64.b64decode(b.get('data') or ''))
                return self.send(200, notes.add_file(m.group(1), b.get('name'), path))
            if what == 'archive':
                kept, fresh = notes.archive(b.get('text'), base)
                return self.send(200, {'note': kept, 'scratch': fresh})
            if 'text' not in b:
                return self.send(400, {'error': 'text missing'})
            note, conflict = notes.save(what, b['text'], base)
            return self.send(200, dict(note, conflict=conflict))
        except KeyError:
            return self.send(404, {'error': 'no such note'})
        except ValueError as e:
            return self.send(400, {'error': str(e)})

    def do_PATCH(self):
        if not self.host_ok() or not self.authed():
            return self.send(403, {'error': 'unauthorized'})
        m = re.fullmatch(r'/api/todos/(\d+)', urlparse(self.path).path)
        if m:
            try:
                it = todo_edit(int(m.group(1)), self.body())
            except ValueError as e:
                return self.send(400, {'error': str(e)})
            return self.send(200, it) if it else self.send(404, {'error': 'no such to-do'})
        m = re.fullmatch(r'/api/chats/(\w+)', urlparse(self.path).path)
        c = m and CHATS_BY_ID.get(m.group(1))
        if not c:
            return self.send(404, {'error': 'not found'})
        try:
            return self.send(200, chat_edit(c, self.body()))
        except ValueError as e:
            return self.send(400, {'error': str(e)})

    def do_DELETE(self):
        if not self.host_ok() or not self.authed():
            return self.send(403, {'error': 'unauthorized'})
        p = urlparse(self.path).path
        m = re.fullmatch(r'/api/mail/accounts/(.+)', p)
        if m:
            r = subprocess.run([VAULT, 'remove', '--account', unquote(m.group(1))], capture_output=True, text=True, timeout=30)
            return self.send(200 if r.returncode == 0 else 400, {'ok': r.returncode == 0, 'error': (r.stderr or r.stdout).strip()})
        m = re.fullmatch(r'/api/terms/(\w+)', p)
        if m:
            return self.send(200, {'ok': terminals.end(m.group(1))})
        m = re.fullmatch(r'/api/phone/(\w+)', p)
        if m:
            return self.send(200, {'ok': phone.remove(m.group(1))})
        m = re.fullmatch(r'/api/todos/(\d+)', p)
        if m:
            return self.send(200, {'ok': True}) if todo_remove(int(m.group(1))) else self.send(404, {'error': 'no such to-do'})
        m = re.fullmatch(r'/api/notes/(\w+)', p)
        if m:
            try:
                notes.delete(m.group(1))
            except KeyError:
                return self.send(404, {'error': 'no such note'})
            return self.send(200, {'ok': True})
        m = re.fullmatch(r'/api/chats/(\w+)', p)
        c = m and CHATS_BY_ID.get(m.group(1))
        if not c:
            return self.send(404, {'error': 'not found'})
        chat_purge(c)
        return self.send(200, {'ok': True})


def main():
    terminals.adopt()
    load_chats()
    threading.Thread(target=name_old_chats, daemon=True).start()
    threading.Thread(target=saver_loop, daemon=True).start()
    threading.Thread(target=sched_loop, daemon=True).start()
    notes.init(DATA)
    phone.start({'data': DATA, 'port': PORT + 1, 'bind': os.environ.get('ADMINHELPER_PHONE_BIND'), 'chats': CHATS_BY_ID,
                 'read_json': read_json, 'write_json': write_json, 'new_chat': new_chat, 'short': short,
                 'wait_credits': wait_credits, 'sched_act': sched_act, 'stop_turn': stop_turn, 'usage_view': usage_view,
                 'todos_view': todos_view, 'todo_add': todo_add, 'todo_edit': todo_edit, 'todo_remove': todo_remove,
                 'uploads': UPLOADS, 'settings': settings, 'settings_save': settings_save, 'setting_values': SETTING_VALUES,
                 'run_choice': run_choice, 'refresh_usage': refresh_usage, 'tracker_check': tracker_check,
                 'sched_add': sched_add, 'upload_path': upload_path, 'chat_edit': chat_edit, 'chat_purge': chat_purge})
    srv = ThreadingHTTPServer(('127.0.0.1', PORT), Handler)
    srv.daemon_threads = True
    print(f'Admin Helper on http://127.0.0.1:{PORT}  (claude: {CLAUDE})', flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == '__main__':
    main()
