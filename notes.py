"""Notes: one scratch pad plus archived notes, stored as small JSON files in data/notes/.

Shared by the Mac app (server.py, /api/notes) and the phone (phone.py, /v1/notes), so both see the same notes.
Ids are generated here (16 hex characters) and checked against a strict pattern before they touch a file name, so a
request can never reach a path outside data/notes/. The scratch pad is the one fixed id 'scratch'.

Saving takes the `updated` value the client last saw (`base`). If the note changed elsewhere in the meantime, the
incoming text is kept as a new archived note instead of overwriting anything, and the caller gets the current note back
with conflict=True, so no text is ever lost.

Pictures and other files of a note are in data/notes/files/ under a random id; the note's JSON lists them with a small
preview. They don't change `updated`, so adding one from the phone never collides with text being typed on the Mac.
"""
import base64, json, os, re, secrets, subprocess, threading, time

SCRATCH = 'scratch'
ID_RE = re.compile(r'[0-9a-f]{16}')
MAX_TEXT = 200_000
MAX_NOTES = 5000
MAX_RESULTS = 200
MAX_FILES = 20  # per note
DIR = None
LOCK = threading.RLock()


def init(data_dir):
    global DIR
    DIR = os.path.join(data_dir, 'notes')
    os.makedirs(os.path.join(DIR, 'files'), mode=0o700, exist_ok=True)


def valid(nid):
    return nid == SCRATCH or bool(ID_RE.fullmatch(str(nid)))


def _file(nid):
    if not valid(nid):
        raise KeyError('no such note')
    return os.path.join(DIR, nid + '.json')


def _read(nid):
    try:
        with open(_file(nid)) as f:
            d = json.load(f)
        return d if isinstance(d, dict) else None
    except (OSError, ValueError):
        return None


def _write(note):
    path = _file(note['id'])
    tmp = path + '.tmp'
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, 'w') as f:
        json.dump(note, f, ensure_ascii=False)
    os.replace(tmp, path)


def _clean(text):
    text = str(text if text is not None else '').replace('\r\n', '\n')
    if len(text) > MAX_TEXT:
        raise ValueError('This note is too long')
    return text


def title_of(text):
    for line in text.split('\n'):
        line = line.strip().lstrip('#').strip()
        if line:
            return line[:80]
    return 'Empty note'


def _stamp(prev):
    return max(int(time.time() * 1000), (prev or 0) + 1)


def _full(d):
    return {'id': d['id'], 'text': d.get('text', ''), 'created': d.get('created'), 'updated': d.get('updated', 0),
            'files': [{k: f.get(k) for k in ('id', 'name', 'thumb')} for f in d.get('files') or []]}


def _summary(d, q=None):
    text = d.get('text', '')
    rest = text.strip().split('\n', 1)[1] if '\n' in text.strip() else ''
    snippet = ' '.join(rest.split())[:140]
    if q:
        words = q.lower().split()
        low = text.lower()
        at = low.find(words[0]) if words else -1
        if at >= 0:
            snippet = ' '.join(text[max(0, at - 40):at + 100].split())
    n = len(d.get('files') or [])
    if n:
        snippet = (f'{n} file' + ('s' if n > 1 else '') + ' · ' + snippet).rstrip(' ·')
    return {'id': d['id'], 'title': title_of(text) if text.strip() or not n else 'Pictures', 'snippet': snippet, 'created': d.get('created'),
            'updated': d.get('updated', 0), 'chars': len(text)}


def _new(text, now=None, files=None):
    now = _stamp(now)
    note = {'id': secrets.token_hex(8), 'text': text, 'created': now, 'updated': now}
    if files:
        note['files'] = files
    _write(note)
    return note


def _count():
    return sum(1 for n in os.listdir(DIR) if ID_RE.fullmatch(n[:-5]) and n.endswith('.json'))


def get(nid):
    with LOCK:
        d = _read(nid)
        if d is None:
            if nid == SCRATCH:
                return {'id': SCRATCH, 'text': '', 'created': None, 'updated': 0}
            raise KeyError('no such note')
        d['id'] = nid
        return _full(d)


def save(nid, text, base=None):
    """Save text into the scratch pad or an archived note. Returns (note, conflict)."""
    text = _clean(text)
    with LOCK:
        cur = _read(nid)
        if cur is None and nid != SCRATCH:
            raise KeyError('no such note')
        cur = cur or {'id': SCRATCH, 'text': '', 'created': None, 'updated': 0}
        cur['id'] = nid
        if base is not None and base != cur.get('updated', 0) and text != cur.get('text', ''):
            if text.strip():
                if _count() >= MAX_NOTES:
                    raise ValueError('Too many notes. Delete some first.')
                _new(text)
            return _full(cur), True
        if text != cur.get('text', ''):
            cur['text'] = text
            cur['updated'] = _stamp(cur.get('updated'))
            if not cur.get('created'):
                cur['created'] = cur['updated']
            _write(cur)
        return _full(cur), False


def archive(text=None, base=None):
    """Keep the scratch pad's text as an archived note and empty the pad. Returns (archived note, fresh scratch pad)."""
    with LOCK:
        if text is not None:
            save(SCRATCH, text, base)
        cur = get(SCRATCH)
        files = (_read(SCRATCH) or {}).get('files') or []
        if not cur['text'].strip() and not files:
            raise ValueError('The note is empty')
        if _count() >= MAX_NOTES:
            raise ValueError('Too many notes. Delete some first.')
        kept = _new(cur['text'], cur['updated'], files)
        fresh = {'id': SCRATCH, 'text': '', 'created': None, 'updated': _stamp(cur['updated'])}
        _write(fresh)
        return _full(kept), _full(fresh)


def delete(nid):
    if nid == SCRATCH or not valid(nid):
        raise KeyError('no such note')
    with LOCK:
        files = (_read(nid) or {}).get('files') or []
        try:
            os.remove(_file(nid))
        except FileNotFoundError:
            raise KeyError('no such note')
        for f in files:
            _unlink(f)


# ---- files of a note

def _stored(f):
    """Where a file is kept; its name on disk comes only from values made here."""
    if not ID_RE.fullmatch(str(f.get('id'))) or not re.fullmatch(r'(\.[a-z0-9]{1,8})?', str(f.get('ext') or '')):
        raise KeyError('no such file')
    return os.path.join(DIR, 'files', f['id'] + (f.get('ext') or ''))


def _unlink(f):
    try:
        os.remove(_stored(f))
    except (OSError, KeyError):
        pass


def _thumb(path):
    """A small JPEG as a data: address, or None if macOS can't draw this file."""
    out = path + '.thumb'
    try:
        r = subprocess.run(['/usr/bin/sips', '-s', 'format', 'jpeg', '-s', 'formatOptions', '65', '-Z', '320', path, '--out', out],
                           capture_output=True, timeout=30)
        if r.returncode == 0 and os.path.getsize(out) < 200_000:
            with open(out, 'rb') as f:
                return 'data:image/jpeg;base64,' + base64.b64encode(f.read()).decode()
    except (OSError, subprocess.SubprocessError):
        pass
    finally:
        if os.path.exists(out):
            os.remove(out)
    return None


def temp_file():
    """A free path to write an incoming file to, before add_file() takes it."""
    return os.path.join(DIR, 'files', 'in-' + secrets.token_hex(8))


def add_file(nid, name, path):
    """Move the file at path (from temp_file()) into a note. Returns the note."""
    name = re.sub(r'[\x00-\x1f/\\]', '_', str(name or ''))[:120] or 'file'
    ext = os.path.splitext(name)[1].lower()
    f = {'id': secrets.token_hex(8), 'name': name, 'ext': ext if re.fullmatch(r'\.[a-z0-9]{1,8}', ext) else ''}
    try:
        get(nid)
        f['thumb'] = _thumb(path)
        with LOCK:
            d = _read(nid) or get(nid)  # deleted meanwhile: KeyError
            d['id'] = nid
            files = d.get('files') or []
            if len(files) >= MAX_FILES:
                raise ValueError(f'A note can have up to {MAX_FILES} files')
            os.replace(path, _stored(f))
            d['files'] = files + [f]
            _write(d)
            return _full(d)
    finally:
        if os.path.exists(path):
            os.remove(path)


def _entry(d, fid):
    for f in (d or {}).get('files') or []:
        if f.get('id') == fid:
            return f
    raise KeyError('no such file')


def file_path(nid, fid):
    with LOCK:
        return _stored(_entry(_read(nid), fid))


def remove_file(nid, fid):
    with LOCK:
        d = _read(nid)
        f = _entry(d, fid)
        d['id'] = nid
        d['files'] = [x for x in d['files'] if x is not f]
        _write(d)
        _unlink(f)
        return _full(d)


def listing(q=''):
    """Archived notes, newest first; q keeps those containing every word (case-insensitive)."""
    words = str(q or '').lower().split()[:8]
    out = []
    with LOCK:
        for name in os.listdir(DIR):
            if not name.endswith('.json') or not ID_RE.fullmatch(name[:-5]):
                continue
            d = _read(name[:-5])
            if d is None:
                continue
            d['id'] = name[:-5]
            low = d.get('text', '').lower()
            if all(w in low for w in words):
                out.append(d)
    out.sort(key=lambda d: -d.get('updated', 0))
    return [_summary(d, ' '.join(words)) for d in out[:MAX_RESULTS]]
