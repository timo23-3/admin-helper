"""The user's permission rules for Admin Helper: what Claude may do, Claude-app style.

Reading is Allow or Deny. Anything that sends or changes something is Ask or Deny: "allow" is not a
valid level for it, so Claude can never do it without the user's OK.

The rules live in POLICY_PATH, a file owned by root. Claude runs as the user and cannot write it; only the
Settings page can, through a macOS administrator-password prompt that shows the change. A missing file, or
one that is not root-owned and locked, is ignored and the defaults below apply.

Who enforces what:
  mail.*            Mail Vault (vault/mailvault.m reads the same file itself; keep its defaults in sync)
  everything else   bin/gate, a PreToolUse hook that Claude Code runs before every tool call, plus
                    --disallowedTools (server.py) so denied connectors and tools are not even loaded.
Used by server.py and bin/gate.
"""
import json, os, re, stat, time

POLICY_DIR = '/Library/Application Support/AdminHelper'
POLICY_PATH = POLICY_DIR + '/permissions.json'
ROOT = os.path.dirname(os.path.abspath(__file__))
SEEN_PATH = os.path.join(ROOT, 'data', 'connectors.json')   # connectors seen in Claude Code sessions (not a rule)

LEVELS = {'read': ('allow', 'deny'), 'action': ('ask', 'deny'), 'local': ('allow', 'deny')}

# key: (group, label, description, kind, default, enforced_by)
FEATURES = {
    'mail.read': ('Mail', 'Read mail', 'Search and read mail in your connected accounts.', 'read', 'allow', 'vault'),
    'mail.drafts': ('Mail', 'Save drafts', 'Each draft opens a Mail Vault window; it is saved only after you confirm with Touch ID.', 'action', 'ask', 'vault'),
    'mail.send': ('Mail', 'Send mail', 'Each mail opens a Mail Vault window showing exactly what goes out; it is sent only after you click Send and confirm with Touch ID.', 'action', 'deny', 'vault'),
    'calendar.read': ('Calendar', 'Read calendar', 'Your events in macOS Calendar (synced with Google).', 'read', 'allow', 'gate'),
    'calendar.add': ('Calendar', 'Add events', 'Adds an event to your Google calendar.', 'action', 'ask', 'gate'),
    'whatsapp.read': ('WhatsApp', 'Read chats', 'Read-only; sending WhatsApp messages is not possible at all.', 'read', 'allow', 'gate'),
    'web': ('Web', 'Search the web and read pages', 'Web search and reading public pages.', 'read', 'allow', 'gate'),
    'todo.write': ('To-do list', 'Add and tick off to-dos', 'Only the list inside this app; nothing leaves your Mac.', 'local', 'allow', 'gate'),
}
GROUP_ORDER = ['Mail', 'Calendar', 'WhatsApp', 'Web', 'To-do list']

# Connectors whose defaults are stricter than read=allow / write=ask.
CONNECTOR_DEFAULTS = {
    'claude_ai_Gmail': {'read': 'deny', 'write': 'deny'},   # a second way to mail, outside Mail Vault
}
# Always off, not configurable: they act in your logged-in browser or apps, which could send mail
# through webmail or your mail app and get around every rule above.
LOCKED_OFF = ['mcp__claude-in-chrome', 'mcp__computer-use', 'mcp__Claude_Browser', 'mcp__remote-devices']


# ------------------------------------------------------------------ the root-owned file
def locked_path(path):
    """The file and every folder above it belong to root, are writable by nobody else, and are no symlinks."""
    p = path
    while len(p) > 1:
        try:
            st = os.lstat(p)
        except OSError:
            return False
        if stat.S_ISLNK(st.st_mode) or st.st_uid != 0 or st.st_mode & (stat.S_IWGRP | stat.S_IWOTH):
            return False
        p = os.path.dirname(p)
    return True


def load():
    """{'installed', 'locked', 'rules', 'updated'}; rules are {} unless the file is installed and locked."""
    out = {'installed': os.path.exists(POLICY_PATH), 'locked': False, 'rules': {}, 'updated': None}
    if out['installed'] and locked_path(POLICY_PATH):
        out['locked'] = True
        try:
            with open(POLICY_PATH) as f:
                j = json.load(f)
            if isinstance(j, dict) and isinstance(j.get('rules'), dict):
                out['rules'] = j['rules']
                out['updated'] = j.get('updated')
        except (OSError, ValueError):
            pass
    return out


def kind_of(key):
    if key in FEATURES:
        return FEATURES[key][3]
    m = re.fullmatch(r'connector:([\w-]+):(read|write)', key)
    if m:
        return 'read' if m.group(2) == 'read' else 'action'
    return None


def default_of(key):
    if key in FEATURES:
        return FEATURES[key][4]
    m = re.fullmatch(r'connector:([\w-]+):(read|write)', key)
    if m:
        return CONNECTOR_DEFAULTS.get(m.group(1), {}).get(m.group(2), 'allow' if m.group(2) == 'read' else 'ask')
    return 'deny'


def level(rules, key):
    """The level in force for key. Junk (or "allow" for an action) fails closed to deny."""
    kind = kind_of(key)
    if kind is None:
        return 'deny'
    v = rules.get(key)
    if v is None:
        return default_of(key)
    return v if v in LEVELS[kind] else 'deny'


def valid_change(key, lvl):
    k = kind_of(key)
    return k is not None and lvl in LEVELS[k]


# ------------------------------------------------------------------ connectors (MCP servers)
def norm(name):
    """'claude.ai Gmail' -> 'claude_ai_Gmail', as in Claude Code tool names (mcp__claude_ai_Gmail__send_message)."""
    return re.sub(r'[^A-Za-z0-9_-]', '_', name or '')


READ_VERBS = {'get', 'list', 'search', 'read', 'fetch', 'query', 'find', 'describe', 'view', 'lookup', 'show',
              'count', 'guide', 'preview', 'resolve', 'check', 'browse', 'retrieve', 'inspect', 'status', 'whoami'}
WRITE_WORDS = {'send', 'create', 'update', 'delete', 'remove', 'write', 'post', 'reply', 'forward', 'move', 'modify',
               'add', 'insert', 'edit', 'set', 'share', 'invite', 'publish', 'upload', 'draft', 'drafts', 'label', 'archive',
               'trash', 'batch', 'apply', 'run', 'execute', 'submit', 'pay', 'book', 'cancel', 'accept', 'decline', 'mark',
               'save', 'export', 'import', 'copy', 'rename', 'comment', 'reply', 'respond', 'schedule', 'enable', 'disable',
               'start', 'stop', 'approve', 'merge', 'push', 'commit', 'transfer', 'order', 'purchase', 'subscribe'}


def tool_kind(tool):
    """'read' only for tools that clearly just look things up (get_thread, search_files); everything else is
    'action', so a tool we can't classify needs the user's OK rather than running freely."""
    words = [w.lower() for w in re.split(r'[_\-\s.]+|(?<=[a-z0-9])(?=[A-Z])', tool) if w]
    if words and words[0] in READ_VERBS and not any(w in WRITE_WORDS for w in words):
        return 'read'
    return 'action'


def load_seen():
    try:
        with open(SEEN_PATH) as f:
            j = json.load(f)
        return j if isinstance(j, dict) else {}
    except (OSError, ValueError):
        return {}


def record_seen(mcp_servers, tools):
    """Remember connectors and their tools from a Claude Code init event (for the Settings page)."""
    seen = load_seen()
    changed = False
    now = time.time()
    for s in mcp_servers or []:
        if not isinstance(s, dict) or not s.get('name'):
            continue
        pre = norm(s['name'])
        if any(('mcp__' + pre).startswith(x) for x in LOCKED_OFF):
            continue
        e = seen.setdefault(pre, {'name': s['name'], 'tools': []})
        status = s.get('status')
        if status == 'pending' and e.get('status'):  # still connecting: keep what we knew
            status = e['status']
        if e.get('status') != status or e.get('name') != s['name']:
            changed = True
        e['name'], e['status'], e['seen'] = s['name'], status, now
    for t in tools or []:
        if not isinstance(t, str) or not t.startswith('mcp__'):
            continue
        pre, tool = split_tool(t, seen)
        if pre is None or any(t.startswith(x) for x in LOCKED_OFF):
            continue
        e = seen.setdefault(pre, {'name': pre, 'tools': []})
        if tool not in e['tools']:
            e['tools'].append(tool)
            e['tools'].sort()
            changed = True
    if changed:
        os.makedirs(os.path.dirname(SEEN_PATH), exist_ok=True)
        tmp = SEEN_PATH + '.tmp'
        with open(tmp, 'w') as f:
            json.dump(seen, f, ensure_ascii=False, indent=1)
        os.replace(tmp, SEEN_PATH)
    return seen


def split_tool(name, seen=None):
    """'mcp__claude_ai_Gmail__send_message' -> ('claude_ai_Gmail', 'send_message')."""
    if not name.startswith('mcp__'):
        return None, None
    rest = name[5:]
    for pre in sorted((seen or {}), key=len, reverse=True):
        if rest.startswith(pre + '__'):
            return pre, rest[len(pre) + 2:]
    if '__' in rest:
        pre, tool = rest.split('__', 1)
        return pre, tool
    return rest, ''


def connector_level(rules, prefix, tool):
    return level(rules, f'connector:{prefix}:{"read" if tool_kind(tool) == "read" else "write"}')


def disallowed_tools(rules, seen):
    """Tool rules for --disallowedTools: denied tools are not even loaded into the session."""
    out = list(LOCKED_OFF)
    if level(rules, 'web') == 'deny':
        out += ['WebSearch', 'WebFetch']
    prefixes = set(seen) | set(CONNECTOR_DEFAULTS) | {m.group(1) for k in rules
                                                     for m in [re.fullmatch(r'connector:([\w-]+):(?:read|write)', k)] if m}
    for pre in sorted(prefixes):
        r, w = level(rules, f'connector:{pre}:read'), level(rules, f'connector:{pre}:write')
        if r == 'deny' and w == 'deny':
            out.append('mcp__' + pre)
            continue
        for tool in seen.get(pre, {}).get('tools', []):
            if (r if tool_kind(tool) == 'read' else w) == 'deny':
                out.append(f'mcp__{pre}__{tool}')
    return out


# ------------------------------------------------------------------ what a Bash command does
def _cmd(word):  # the word as a command: at the start, after ; & | ( ` $( or a path slash
    return r'(?:^|[\s;&|(`/])' + word + r'\s+'


CAL = re.compile(_cmd('cal') + r'([a-z-]+)')
WA = re.compile(_cmd('wa') + r'[a-z-]+')
TODO = re.compile(_cmd('todo') + r'(add|done|dismiss|edit|rm|checked|undo|reopen)\b')
CAL_DB = re.compile(r'Calendar\.sqlitedb|group\.com\.apple\.calendar|\bcalkit\b', re.I)
WA_DB = re.compile(r'ChatStorage\.sqlite|group\.net\.whatsapp|whatsapp-view|WhatsApp Sync', re.I)
CAL_SCRIPT = re.compile(r'application\s+(?:id\s+)?"(?:Calendar|iCal|com\.apple\.iCal)"|Application\(\s*["\']Calendar|'
                        r'\bEventKit\b|\bEKEventStore\b', re.I)

# Ways to send mail around Mail Vault, or to approve or rewrite permissions from inside a chat.
# Always denied (not a setting): mail goes through Mail Vault only, and only the user approves things.
BYPASS = [
    (re.compile(r'smtplib|nodemailer|smtps?://|\bsendmail\b|\bswaks\b|\bmsmtp\b|\bmutt\b|\bmailx?\s+-s\b|'
                r'(?:s_client|\bcurl\b|\bsocket\b)[^\n]*:(?:25|465|587|2525)\b|'
                r'(?:\bnc\b|\bncat\b|\btelnet\b)[^\n]*\s(?:25|465|587|2525)\b', re.I),
     'Sending mail outside Mail Vault is blocked. Use `mail send` (the user approves each mail) if sending is allowed.'),
    (re.compile(r'application\s+(?:id\s+)?"(?:Mail|Microsoft Outlook|com\.apple\.mail|com\.microsoft\.Outlook|Thunderbird|Spark)"|'
                r'Application\(\s*["\'](?:Mail|Microsoft Outlook)', re.I),
     'Controlling Mail or Outlook is blocked: mail goes through Mail Vault only.'),
    (re.compile(r'System Events|\bkeystroke\b|\bkey code\b|\bcliclick\b', re.I),
     'Scripting keystrokes and clicks in other apps is blocked (it could send mail or messages around every rule).'),
    (re.compile(r'\bopen\s[^\n;|&]*(?:-a\s*["\']?(?:Terminal|iTerm)|\.command\b)', re.I),
     'Opening Terminal or .command scripts from a chat is blocked (they would run outside these rules).'),
    (re.compile(r'/api/approvals|/api/permissions|/api/phone|/api/mail/(?:connect|accounts)|mailvault\b[^\n]*\s(?:remove|add-account|import)\b', re.I),
     'Approvals, permission rules, phones and mail accounts are only for the user (in the app), not for Claude.'),
    (re.compile(r'/api/terms\b', re.I),
     'The terminals in the app are only for the user: commands typed there would run outside these rules. Use Bash.'),
]


def bash_features(cmd):
    """[(feature key, short description)] for a Bash command; a BYPASS match comes back as ('!deny', reason)."""
    out = []
    for rx, why in BYPASS:
        if rx.search(cmd):
            return [('!deny', why)]
    for m in CAL.finditer(cmd):
        out.append(('calendar.add', 'add a calendar event') if m.group(1) == 'add' else ('calendar.read', 'read your calendar'))
    if CAL_SCRIPT.search(cmd):
        out.append(('calendar.add', 'script the Calendar app'))
    elif CAL_DB.search(cmd):
        out.append(('calendar.read', 'read your calendar'))
    if WA.search(cmd) or WA_DB.search(cmd):
        out.append(('whatsapp.read', 'read WhatsApp'))
    if TODO.search(cmd):
        out.append(('todo.write', 'change your to-do list'))
    seen = set()
    return [x for x in out if not (x[0] in seen or seen.add(x[0]))]


def feature_label(key):
    if key in FEATURES:
        g, label = FEATURES[key][:2]
        return f'{g} · {label}'
    m = re.fullmatch(r'connector:([\w-]+):(read|write)', key)
    if m:
        name = load_seen().get(m.group(1), {}).get('name', m.group(1))
        return f'{name} · {"read tools" if m.group(2) == "read" else "tools that change or send things"}'
    return key


LEVEL_NAMES = {'allow': 'Allow', 'ask': 'Ask', 'deny': 'Deny'}
