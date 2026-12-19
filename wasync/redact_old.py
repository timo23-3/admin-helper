#!/usr/bin/env python3
"""One-off: redact old WhatsApp outputs from Claude session logs and Admin Helper chat logs.
Usage: python3 -I redact_old.py [--apply]   (default: dry run, counts only)"""
import json, os, re, sys, glob, tempfile

APPLY = '--apply' in sys.argv
PH = '[WhatsApp output deleted]'
HOME = os.path.expanduser('~')
SESS = os.path.join(HOME, '.claude/projects/' + HOME.replace('/', '-'))
ROOT = os.path.dirname(os.path.dirname(os.path.realpath(__file__)))
CHATS = os.path.join(ROOT, 'data/chats')
ATT = os.path.join(ROOT, 'data/attachments/whatsapp')

WA_CMD = re.compile(r'(bin/wa\b|(^|[\s;&|(])wa\s+(waiting|chats|read|search|starred|file|refresh|--)|wabridge|ChatStorage|group\.net\.whatsapp|attachments/whatsapp)')
WA_AGENT = re.compile(r'whatsapp-agent')


def is_wa_use(b):
    if b.get('type') != 'tool_use':
        return False
    inp = b.get('input') or {}
    if b.get('name') == 'Bash':
        return bool(WA_CMD.search(inp.get('command', '')))
    if b.get('name') == 'Agent':
        return bool(WA_AGENT.search(str(inp.get('subagent_type', ''))))
    if b.get('name') == 'Read':
        return 'attachments/whatsapp' in str(inp.get('file_path', ''))
    return False


def atomic_write(path, text):
    d = os.path.dirname(path)
    fd, tmp = tempfile.mkstemp(dir=d)
    with os.fdopen(fd, 'w') as f:
        f.write(text)
    os.chmod(tmp, os.stat(path).st_mode & 0o777)
    os.replace(tmp, path)


def do_session(path):
    lines = open(path, encoding='utf-8').read().split('\n')
    objs = []
    ids = set()
    for l in lines:
        if not l.strip():
            objs.append(None); continue
        try:
            o = json.loads(l)
        except Exception:
            objs.append(l); continue
        objs.append(o)
        c = (o.get('message') or {}).get('content') if isinstance(o, dict) else None
        if isinstance(c, list):
            for b in c:
                if isinstance(b, dict) and is_wa_use(b):
                    ids.add(b.get('id'))
    n = 0
    out = []
    for l, o in zip(lines, objs):
        if not isinstance(o, dict):
            out.append(l); continue
        c = (o.get('message') or {}).get('content')
        hit = False
        if isinstance(c, list):
            for b in c:
                if isinstance(b, dict) and b.get('type') == 'tool_result' and b.get('tool_use_id') in ids:
                    b['content'] = PH
                    hit = True
        if hit:
            o['toolUseResult'] = PH
            n += 1
        out.append(json.dumps(o, ensure_ascii=False) if hit else l)
    if n and APPLY:
        atomic_write(path, '\n'.join(out))
    return n


KEEP = {'type', 'kind', 'name', 'icon', 'label', 'id', 'status'}
WA_WORD = re.compile(r'whatsapp|\bwa\b|wabridge|ChatStorage', re.I)


def do_chat(path):
    d = json.load(open(path, encoding='utf-8'))
    n = 0
    for m in d.get('messages', []):
        for a in (m.get('activity') or []):
            if not isinstance(a, dict):
                continue
            s = json.dumps(a, ensure_ascii=False)
            if not WA_WORD.search(s):
                continue
            for k, v in list(a.items()):
                if k in KEEP or v in (None, '', PH):
                    continue
                if isinstance(v, str) and WA_WORD.search(v) or (not isinstance(v, str) and WA_WORD.search(json.dumps(v, ensure_ascii=False))):
                    a[k] = PH
                    n += 1
    if n and APPLY:
        atomic_write(path, json.dumps(d, ensure_ascii=False, indent=1))
    return n


tot = 0
for p in sorted(glob.glob(SESS + '/**/*.jsonl', recursive=True)):
    import time
    if time.time() - os.path.getmtime(p) < 900:  # live session, redact on a later run
        print('skipped (active):', os.path.basename(p)); continue
    n = do_session(p)
    if n:
        print('session', os.path.relpath(p, SESS)[:70], n)
        tot += n
print('session results redacted:', tot)
tot = 0
for p in sorted(glob.glob(CHATS + '/*.json')):
    n = do_chat(p)
    if n:
        print('chat', os.path.basename(p), n)
        tot += n
print('chat fields redacted:', tot)
files = glob.glob(ATT + '/*')
print('photos to delete:', len(files))
if APPLY:
    for f in files:
        os.remove(f)
print('APPLIED' if APPLY else 'DRY RUN')
