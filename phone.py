"""The phone connection: a second, much smaller API for the user's Android app (android/).

It is separate from the Mac app's API on purpose. Phone and Mac talk directly over the local network, with nothing in
between. It listens only while a phone is paired (or being paired), only on networks the user allowed, and only on a
private address, never on a public one. It speaks TLS with a self-signed certificate whose fingerprint the phone learns
from the pairing QR code, and every call needs the token of a paired phone. On allowed networks it is announced by
Bonjour, so the phone finds the Mac again when its address has changed.
A phone can do what the Mac app's chats, Catch-up, to-do list and notes can (the same code), attach files from the phone
to a chat, and choose the model and effort. It can't reach terminals, permissions, approvals, mail accounts, WhatsApp's
chat choice or the files on the Mac: those routes don't exist here.

Pairing: Settings → Phone → Connect a phone shows a QR code with a one-time secret (5 minutes). The phone trades
it for its own token; only the token's SHA-256 is stored here (data/phone.json), so removing the phone in
Settings locks it out at once.
"""
import hashlib, ipaddress, json, os, re, secrets, shutil, ssl, subprocess, sys, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, quote, urlparse

import notes  # the scratch pad and archived notes, shared with the Mac app

PAIR_SECS = 300
MAX_BODY = 2 * 1024 * 1024
MAX_TEXT = 100_000
MAX_UPLOAD = 100 * 1024 * 1024   # one attached file
SETTING_KEYS = ('model', 'effort', 'tracker_model', 'tracker_effort', 'show_hidden')   # the settings a phone may change
CHAT_FIELDS = ('title', 'category', 'pinned', 'deleted', 'model', 'effort')            # and what on a chat
TODO_FIELDS = ('text', 'notes', 'due', 'not_before', 'waiting', 'status')   # what the phone may set on a to-do
KEEP_SEEN = 2000
MAX_CONNS = 24     # at the same time; others on the Wi-Fi can't tie up the Mac
CHECK_SECS = 8

CORE = None        # the server module's hooks, set by start()
LOCK = threading.RLock()
WAKE = threading.Event()
PAIRING = {}       # {'hash', 'until', 'net'}: the one open pairing code and the network it was shown on
STATE = {'srv': None, 'addr': None, 'error': None, 'announce': None}


def _path(name):
    return os.path.join(CORE['data'], name)


def store(change=None):
    with LOCK:
        d = CORE['read_json'](_path('phone.json'), {})
        d.setdefault('devices', [])
        d.setdefault('networks', [])  # allowed networks: hashes of their router's hardware address
        d.setdefault('seen', {})     # phone message id -> chat id, so a repeated hand-over never runs twice
        d.setdefault('chats', {})    # the phone's own id of a chat started there -> chat id here
        out = None
        if change:
            out = change(d)
            CORE['write_json'](_path('phone.json'), d)
            os.chmod(_path('phone.json'), 0o600)
        return d, out


def sha(s):
    return hashlib.sha256(s.encode()).hexdigest()


# ---------------------------------------------------------------- address and certificate
def _run(*cmd):
    try:
        return subprocess.run(cmd, capture_output=True, text=True, timeout=5).stdout
    except (OSError, subprocess.TimeoutExpired):
        return ''


def network():
    """(this Mac's address, network id) on the local network, or None.

    Only Wi-Fi/Ethernet (en*) and only private addresses, so this is never reachable from the internet. The id is a
    hash of the router's hardware address: macOS hides the Wi-Fi name, and an address range says nothing (every home
    uses the same ones)."""
    if CORE.get('bind'):
        return CORE['bind'], 'test'
    iface = ''
    for line in _run('/sbin/ifconfig').splitlines():
        if line and not line[0].isspace():
            iface = line.split(':')[0]
        m = re.match(r'\s+inet (\d+\.\d+\.\d+\.\d+) ', line)
        if not m or not re.fullmatch(r'en\d+', iface):
            continue
        ip = ipaddress.ip_address(m.group(1))
        if not any(ip in n for n in PRIVATE):
            continue
        router = _run('/usr/sbin/ipconfig', 'getoption', iface, 'router').strip()
        mac = re.search(r' at ([0-9a-f:]{11,17}) ', _run('/usr/sbin/arp', '-n', router)) if router else None
        if mac:
            return str(ip), sha('network ' + mac.group(1))[:16]
    return None


PRIVATE = [ipaddress.ip_network(n) for n in ('10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16')]


def pairing_open():
    return bool(PAIRING and PAIRING['until'] > time.time())


def wanted():
    """The address to listen on right now, or None. Nothing is opened without a paired phone or an open pairing."""
    d = store()[0]
    if not (pairing_open() or d['devices']):
        return None
    net = network()
    return net[0] if net and (pairing_open() or net[1] in d['networks']) else None


def allow(on, nid=None):
    """Allow or forget a network: nid, or else the one this Mac is on now."""
    if not nid:
        net = network()
        if not net:
            return False
        nid = net[1]

    def change(d):
        d['networks'] = [n for n in d['networks'] if n != nid] + ([nid] if on else [])
    store(change)
    WAKE.set()
    return True


def certificate():
    """(cert path, key path, SHA-256 fingerprint); made once and then kept, because phones pin it."""
    cert, key = _path('phone-cert.pem'), _path('phone-key.pem')
    if not (os.path.exists(cert) and os.path.exists(key)):
        old = os.umask(0o077)
        try:
            subprocess.run(['/usr/bin/openssl', 'req', '-x509', '-newkey', 'rsa:3072', '-nodes', '-sha256', '-days', '7300',
                            '-subj', '/CN=Admin Helper', '-keyout', key, '-out', cert], check=True, capture_output=True, timeout=60)
        finally:
            os.umask(old)
    der = ssl.PEM_cert_to_DER_cert(open(cert).read())
    return cert, key, hashlib.sha256(der).hexdigest()


class Server(ThreadingHTTPServer):
    daemon_threads = True
    slots = threading.BoundedSemaphore(MAX_CONNS)

    def process_request(self, request, client_address):
        if not self.slots.acquire(blocking=False):
            return self.shutdown_request(request)
        try:
            super().process_request(request, client_address)
        except BaseException:
            self.slots.release()
            raise

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self.slots.release()

    def finish_request(self, request, client_address):
        # TLS handshake in the connection's own thread, with a timeout: a silent client can't block others
        request.settimeout(30)
        with self.tls.wrap_socket(request, server_side=True) as s:
            self.RequestHandlerClass(s, client_address, self)

    def handle_error(self, request, client_address):
        pass  # dropped connections and failed handshakes are normal for a phone


def listen_loop():
    """Follow the network: the address can appear, change or vanish while the app runs."""
    while True:
        try:
            want = wanted()
            if want != STATE['addr']:
                close()
                if want:
                    cert, key, fp = certificate()
                    srv = Server((want, CORE['port']), Handler)
                    srv.tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
                    srv.tls.minimum_version = ssl.TLSVersion.TLSv1_2
                    srv.tls.load_cert_chain(cert, key)
                    threading.Thread(target=srv.serve_forever, daemon=True).start()
                    STATE.update(srv=srv, addr=want, announce=announce(want, fp))
                    print(f'Phone connection on https://{want}:{CORE["port"]}', flush=True)
            STATE['error'] = None
        except Exception as e:
            if str(e) != STATE['error']:
                print('phone connection failed', e, file=sys.stderr, flush=True)
            STATE['error'] = str(e)
        WAKE.wait(CHECK_SECS)
        WAKE.clear()


def announce(ip, fp):
    """Bonjour, so the phone finds this address. The shell stops dns-sd as soon as this process is gone or lets go of
    the pipe (the server replaces itself with exec when its code changes)."""
    try:
        return subprocess.Popen(['/bin/sh', '-c', '/usr/bin/dns-sd -R "$1" _adminhelper._tcp local "$2" "a=$3" </dev/null & read x; kill $!',
                                 'sh', 'Admin Helper ' + fp[:8], str(CORE['port']), ip],
                                stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except OSError as e:
        print('announcing the phone connection failed', e, file=sys.stderr, flush=True)
        return None


def close():
    srv, ann = STATE['srv'], STATE['announce']
    STATE.update(srv=None, addr=None, announce=None)
    if ann:
        ann.stdin.close()
        ann.wait(5)
    if srv:
        srv.shutdown()
        srv.server_close()


# ---------------------------------------------------------------- for Settings on the Mac
def view():
    d, net = store()[0], network()
    return {'address': net and net[0], 'allowed': bool(net and net[1] in d['networks']), 'listening': STATE['addr'] is not None, 'error': STATE['error'],
            'devices': [{k: x.get(k) for k in ('id', 'name', 'created', 'seen')} for x in d['devices']],
            'pairing': pairing_open()}


def pair_start():
    net = network()
    if not net:
        return None
    code = secrets.token_urlsafe(24)
    fp = certificate()[2]
    with LOCK:
        PAIRING.clear()
        PAIRING.update(hash=sha(code), until=time.time() + PAIR_SECS, net=net[1])
    link = f'adminhelper://pair?h={quote(net[0])}&p={CORE["port"]}&f={fp}&c={code}'
    WAKE.set()
    return {'link': link, 'until': PAIRING['until']}


def pair_finish(code, name):
    with LOCK:
        if not PAIRING or PAIRING['until'] < time.time() or not secrets.compare_digest(PAIRING['hash'], sha(code)):
            return None
        nid = PAIRING['net']
        PAIRING.clear()
    token = secrets.token_urlsafe(32)
    dev = {'id': secrets.token_hex(4), 'name': re.sub(r'[^\w .()+-]', '', name)[:60] or 'Phone', 'hash': sha(token),
           'created': time.time(), 'seen': time.time()}
    store(lambda d: d['devices'].append(dev))
    allow(True, nid)  # connecting a phone allows the network the code was shown on
    return {'token': token, 'id': dev['id']}


def remove(did):
    def rm(d):
        n = len(d['devices'])
        d['devices'] = [x for x in d['devices'] if x['id'] != did]
        return len(d['devices']) < n
    return store(rm)[1]


# ---------------------------------------------------------------- what the phone gets
def slim_chat(c):
    """A chat for the phone: texts in full, tool steps and sub-agents only in short."""
    with c.lock:
        d = json.loads(json.dumps(c.data))
        running = c.proc is not None
    out = []
    for m in d['messages']:
        if m['role'] == 'user':
            out.append({'role': 'user', 'text': m.get('text', ''), 'files': [os.path.basename(str(f)) for f in m.get('files') or []], 'ts': m.get('ts')})
            continue
        blocks = []
        for b in m.get('blocks') or []:
            t = b.get('type')
            if t == 'text':
                blocks.append({'type': 'text', 'text': b.get('text', '')})
            elif t == 'user':
                blocks.append({'type': 'user', 'text': b.get('text', '')})
            elif t == 'tool':
                x = {'type': 'tool', 'label': str(b.get('label') or b.get('name') or '')[:200], 'status': b.get('status')}
                if b.get('kind') == 'approval':
                    x['approval'] = True
                if b.get('kind') == 'thinking':
                    x.update(thinking=True, secs=b.get('secs'))
                if b.get('detail'):
                    x['detail'] = str(b['detail'])[:300]
                if isinstance(b.get('agent'), dict):
                    x['agent'] = slim_agent(b['agent'])
                blocks.append(x)
        out.append({'role': 'assistant', 'blocks': blocks, 'status': m.get('status'), 'activity': m.get('activity'),
                    'error': m.get('error'), 'ts': m.get('ts'), 'queued': [q.get('text', '') for q in m.get('queued') or []]})
    model, effort = CORE['run_choice'](d)
    return {'id': d['id'], 'title': d['title'], 'updated': d['updated'], 'running': running, 'messages': out,
            'kind': d.get('kind'), 'category': d.get('category'), 'pinned': bool(d.get('pinned')), 'deleted': d.get('deleted'),
            'model': d.get('model'), 'effort': d.get('effort'), 'runs': {'model': model, 'effort': effort},
            'scheduled': [{**{k: x.get(k) for k in ('id', 'text', 'at', 'mode', 'window')},
                           'files': [os.path.basename(str(f)) for f in x.get('files') or []]} for x in d.get('scheduled') or []]}


def slim_agent(a):
    """A sub-agent's card: what it was asked, its latest steps and its report."""
    steps = [{'label': str(x.get('label') or x.get('text') or '')[:200], 'detail': str(x.get('detail') or '')[:200], 'status': x.get('status')}
             for x in (a.get('steps') or [])[-40:]]
    return {**{k: a.get(k) for k in ('name', 'desc', 'start', 'end', 'tools')}, 'activity': str(a.get('activity') or '')[:200],
            'prompt': str(a.get('prompt') or '')[:4000], 'report': str(a.get('report') or ''), 'steps': steps}


def chat_list():
    """(chats, deleted chats), newest first. Separate lists: an older version of the app knows only the first one."""
    keep = ('id', 'title', 'updated', 'running', 'pinned', 'kind', 'category', 'scheduled', 'waiting', 'needs_ok', 'deleted')
    lst = sorted(({k: s.get(k) for k in keep} for s in (c.summary() for c in list(CORE['chats'].values()))), key=lambda s: -s['updated'])
    return [s for s in lst if not s['deleted']], [s for s in lst if s['deleted']]


def settings_view():
    s = CORE['settings']()
    return {'settings': {k: s.get(k) for k in SETTING_KEYS}, 'values': {k: CORE['setting_values'][k] for k in SETTING_KEYS},
            'usage': CORE['usage_view'](), 'now': time.time()}


def todo_list():
    """The to-do list as the Mac shows it: open items plus those closed in the last 30 days. Items marked hidden follow
    the same Settings switch as on the Mac."""
    v = CORE['todos_view']()
    items = v['items'] if v.get('show_hidden', True) else [i for i in v['items'] if i.get('topic') != 'hidden']
    return {'items': items, 'last_check': v.get('last_check'), 'now': time.time()}


def todo_post(path, b):
    """POST /v1/todos (add), /v1/todos/<id> (edit), /v1/todos/<id>/delete. Returns (status, body)."""
    m = re.fullmatch(r'/v1/todos(?:/(\d+)(/delete)?)?', path)
    if not m:
        return 404, {'error': 'not found'}
    fields = {k: b[k] for k in TODO_FIELDS if k in b}
    try:
        if not m.group(1):
            return 200, CORE['todo_add'](fields)
        tid = int(m.group(1))
        if m.group(2):
            return (200, {'ok': True}) if CORE['todo_remove'](tid) else (404, {'error': 'no such to-do'})
        it = CORE['todo_edit'](tid, fields)
        return (200, it) if it else (404, {'error': 'no such to-do'})
    except ValueError as e:
        return 400, {'error': str(e)}


def notes_get(path):
    """GET /v1/notes (archived, newest first), /v1/notes/scratch, /v1/notes/<id>."""
    if path == '/v1/notes':
        return 200, {'notes': notes.listing(''), 'now': time.time()}
    try:
        return 200, notes.get(path[len('/v1/notes/'):])
    except KeyError:
        return 404, {'error': 'no such note'}


def notes_post(path, b):
    """POST /v1/notes/search {q}, /scratch|<id> {text, base} (save), /archive {text, base}, /<id>/delete, /<id>/files/<fid>/delete."""
    what = path[len('/v1/notes/'):]
    base = b.get('base') if isinstance(b.get('base'), int) and not isinstance(b.get('base'), bool) else None
    try:
        if what == 'search':
            return 200, {'notes': notes.listing(str(b.get('q') or '')[:200])}
        if what == 'archive':
            kept, fresh = notes.archive(b.get('text'), base)
            return 200, {'note': kept, 'scratch': fresh}
        m = re.fullmatch(r'(\w+)/files/(\w+)/delete', what)
        if m:
            return 200, notes.remove_file(m.group(1), m.group(2))
        if what.endswith('/delete'):
            notes.delete(what[:-len('/delete')])
            return 200, {'ok': True}
        if 'text' not in b:
            return 400, {'error': 'text missing'}
        note, conflict = notes.save(what, b['text'], base)
        return 200, dict(note, conflict=conflict)
    except KeyError:
        return 404, {'error': 'no such note'}
    except ValueError as e:
        return 400, {'error': str(e)}


def files_of(c, names):
    """The paths of files the phone uploaded to this chat. Only names count, so nothing outside its folder is reachable."""
    names = names if isinstance(names, list) else []
    out = [os.path.join(CORE['uploads'], c.id, os.path.basename(str(n))) for n in names[:20]]
    if not all(os.path.isfile(f) for f in out):
        raise ValueError('An attached file is missing on the Mac. Attach it again.')
    return out


def chat_post(c, what, b):
    """POST /v1/chats/<id> (edit), /delete, /stop, /schedule, /waiting/<sid>. Returns (status, body)."""
    try:
        if not what:
            return 200, CORE['chat_edit'](c, {k: b[k] for k in CHAT_FIELDS if k in b})
        if what == 'delete':  # for good, so only what is in Deleted already
            if not c.data.get('deleted'):
                return 400, {'error': 'Only deleted chats can be removed for good'}
            CORE['chat_purge'](c)
            return 200, {'ok': True}
        if what == 'stop':
            CORE['stop_turn'](c)
            return 200, {'ok': True}
        if what == 'schedule':
            text = str(b.get('text') or '').strip()
            if len(text) > MAX_TEXT:
                return 400, {'error': 'This message is too long'}
            it = CORE['sched_add'](c, text, files_of(c, b.get('files')), 'time' if b.get('mode') == 'time' else 'reset', b.get('at'))
            return 200, {'id': it['id'], 'at': it['at']}
        if b.get('action') not in ('cancel', 'now'):
            return 400, {'error': 'action must be cancel or now'}
        ok = CORE['sched_act'](c, what[len('waiting/'):], b['action'])
        return (200, {'ok': True}) if ok else (404, {'error': 'already sent or cancelled'})
    except ValueError as e:
        return 400, {'error': str(e)}


def take(item):
    """Accept one message from the phone. The same id handed over twice (lost answer) is only taken once."""
    mid, text = str(item.get('id') or ''), str(item.get('text') or '').strip()
    if not re.fullmatch(r'[\w-]{8,64}', mid) or not (text or item.get('files')) or len(text) > MAX_TEXT:
        return {'id': mid, 'error': 'invalid message'}
    with LOCK:
        d = store()[0]
        if mid in d['seen']:
            return {'id': mid, 'chat': d['seen'][mid]}
        cid, local = item.get('chat'), str(item.get('local') or '')
        if not cid and local:
            cid = d['chats'].get(local)
        c = CORE['chats'].get(cid) if cid else None
        if cid and not c and not local:
            return {'id': mid, 'error': 'This chat no longer exists on the Mac'}
        if item.get('files') and not c:  # files are uploaded to a chat that exists already
            return {'id': mid, 'error': 'An attached file is missing on the Mac. Attach it again.'}
        try:
            files = files_of(c, item.get('files')) if c else []
        except ValueError as e:
            return {'id': mid, 'error': str(e)}
        text = text or '(see attached files)'
        if c and c.data.get('deleted'):  # writing in a deleted chat brings it back
            CORE['chat_edit'](c, {'deleted': False})
        fresh = not c
        if fresh:
            c = CORE['new_chat']()
        if fresh or not (c.data['messages'] or c.data.get('scheduled') or c.data.get('title_manual')):
            c.emit({'t': 'title', 'title': CORE['short'](text.split('\n')[0], 60) or 'New chat'}, save=True)

        def note(s):
            s['seen'][mid] = c.id
            if local:
                s['chats'][local] = c.id
            for k in ('seen', 'chats'):
                s[k] = dict(list(s[k].items())[-KEEP_SEEN:])
        # queued first, noted second: after a crash in between a message may show twice, but is never lost
        CORE['wait_credits'](c, text, files)
        store(note)
        return {'id': mid, 'chat': c.id}


class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'
    server_version = 'AdminHelper'
    sys_version = ''

    def log_message(self, fmt, *args):
        pass

    def reply(self, code, body):
        raw = json.dumps(body, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(raw)))
        self.send_header('Cache-Control', 'no-store')
        self.end_headers()
        self.wfile.write(raw)

    def device(self):
        tok = self.headers.get('Authorization', '')
        if not tok.startswith('Bearer '):
            return None
        h = sha(tok[7:])
        dev = next((x for x in store()[0]['devices'] if secrets.compare_digest(x['hash'], h)), None)
        if dev and time.time() - (dev.get('seen') or 0) > 60:
            def seen(d):
                for x in d['devices']:
                    if x['id'] == dev['id']:
                        x['seen'] = time.time()
            store(seen)
        return dev

    def body(self):
        n = int(self.headers.get('Content-Length') or 0)
        if not 0 <= n <= MAX_BODY:
            self.close_connection = True
            raise ValueError('too large')
        b = json.loads(self.rfile.read(n) or b'{}')
        if not isinstance(b, dict):
            raise ValueError('expected an object')
        return b

    def do_GET(self):
        if not self.device():
            return self.reply(401, {'error': 'This phone is not connected any more'})
        p = urlparse(self.path).path
        if p == '/v1/chats':
            chats, gone = chat_list()
            return self.reply(200, {'chats': chats, 'deleted': gone, 'usage': CORE['usage_view'](), 'now': time.time(),
                                    'last_check': CORE['todos_view']().get('last_check')})
        if p == '/v1/settings':
            return self.reply(200, settings_view())
        if p == '/v1/todos':
            return self.reply(200, todo_list())
        if p == '/v1/notes' or p.startswith('/v1/notes/'):
            code, out = notes_get(p)
            return self.reply(code, out)
        m = re.fullmatch(r'/v1/chats/(\w+)', p)
        c = m and CORE['chats'].get(m.group(1))
        if not c:
            return self.reply(404, {'error': 'no such chat'})
        return self.reply(200, slim_chat(c))

    def upload(self, kind, oid, name):
        """One file from the phone, as the raw body: written straight to the chat's upload folder, or into a note."""
        c = CORE['chats'].get(oid) if kind == 'chats' else None
        if kind == 'notes':
            try:
                c = notes.get(oid)
            except KeyError:
                pass
        n = int(self.headers.get('Content-Length') or 0)
        if not c or not 0 <= n <= MAX_UPLOAD or shutil.disk_usage(CORE['data']).free < n + 10 ** 9:
            self.close_connection = True  # the body stays unread
            return self.reply(*((404, {'error': 'no such chat or note'}) if not c else (400, {'error': 'Files can have up to 100 MB'})
                                if n > MAX_UPLOAD else (400, {'error': 'The Mac has no room for this file'})))
        path = CORE['upload_path'](c, name) if kind == 'chats' else notes.temp_file()
        with open(path, 'xb') as f:
            try:
                while n:
                    chunk = self.rfile.read(min(n, 1 << 16))
                    if not chunk:
                        raise ConnectionError('upload cut off')
                    f.write(chunk)
                    n -= len(chunk)
            except BaseException:
                os.remove(path)
                raise
        if kind == 'notes':
            try:
                return self.reply(200, notes.add_file(oid, name, path))
            except (KeyError, ValueError) as e:
                return self.reply(400, {'error': str(e.args[0])})
        return self.reply(200, {'name': os.path.basename(path)})

    def do_POST(self):
        p = urlparse(self.path).path
        try:
            dev = self.device()
            if not dev and p != '/v1/pair':
                self.close_connection = True
                return self.reply(401, {'error': 'This phone is not connected any more'})
            m = re.fullmatch(r'/v1/(chats|notes)/(\w+)/upload', p)
            if m:
                return self.upload(m.group(1), m.group(2), parse_qs(urlparse(self.path).query).get('name', [''])[0])
            b = self.body()
        except ValueError as e:
            return self.reply(400, {'error': str(e)})
        if p == '/v1/pair':
            r = pair_finish(str(b.get('code') or ''), str(b.get('name') or ''))
            return self.reply(200, r) if r else self.reply(403, {'error': 'This code has expired. Show a new one on the Mac.'})
        if p == '/v1/outbox':
            items = b.get('items')
            if not isinstance(items, list):
                return self.reply(400, {'error': 'items missing'})
            return self.reply(200, {'results': [take(x) for x in items[:100] if isinstance(x, dict)]})
        if p == '/v1/todos' or p.startswith('/v1/todos/'):
            code, out = todo_post(p, b)
            return self.reply(code, out)
        if p.startswith('/v1/notes/'):
            code, out = notes_post(p, b)
            return self.reply(code, out)
        if p == '/v1/unpair':
            remove(dev['id'])
            return self.reply(200, {'ok': True})
        if p == '/v1/settings':
            try:
                CORE['settings_save']({k: b[k] for k in SETTING_KEYS if k in b})
            except ValueError as e:
                return self.reply(400, {'error': str(e)})
            return self.reply(200, settings_view())
        if p == '/v1/usage/refresh':
            CORE['refresh_usage']()
            return self.reply(200, CORE['usage_view']())
        if p == '/v1/tracker/check':
            c, started = CORE['tracker_check']()
            return self.reply(200, {'id': c.id, 'started': started})
        if p == '/v1/chats':  # an empty chat, for files or a schedule before its first message
            return self.reply(200, {'id': CORE['new_chat']().id})
        m = re.fullmatch(r'/v1/chats/(\w+)(?:/(delete|stop|schedule|waiting/\w+))?', p)
        c = m and CORE['chats'].get(m.group(1))
        if not c:
            return self.reply(404, {'error': 'not found'})
        code, out = chat_post(c, m.group(2), b)
        return self.reply(code, out)


def start(core):
    global CORE
    CORE = core
    threading.Thread(target=listen_loop, daemon=True).start()
