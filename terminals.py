"""Terminals for the app's Terminal windows: real PTYs with the user's login shell, kept by the server.

Used by server.py; the UI side is static/term.js. Only for the user: the gate (permissions.py BYPASS) blocks
Claude from this API, because commands typed here don't pass the permission rules.

- One Term = one shell on a PTY with three threads (read, write, wait). Output goes into a ring of the last
  RING bytes, split into segments by terminal size, so a page that (re)connects gets an exact replay.
- Each page connects with one WebSocket per terminal (`serve`). Binary frames = output, JSON text = control.
  server → page: {t:'reset',e}, {t:'size',cols,rows}, {t:'live',cols,rows}, {t:'info',…}, {t:'exit',code}
  page → server: {i:text} typed, {b:latin1} raw bytes, {r:[cols,rows]} resize, {a:bytes,e} processed, {k:1} clear
- Flow control: the PTY is read only while every page keeps up (LAG). A page that stops answering (hidden,
  suspended) never blocks a program: after STALL s it is marked stale and gets a fresh replay later.
- A server self-restart (os.execv) keeps the shells: `handoff()` passes the PTYs and rings on, `adopt()` takes over.
Nothing typed or printed here is ever written to disk (the handoff file is unlinked before use).
"""
import base64, collections, ctypes, errno, fcntl, hashlib, json, os, pwd, re, secrets, select, signal, socket
import struct, sys, tempfile, termios, threading, time

RING = 2 * 1024 * 1024      # output kept per terminal for replay
LAG = 512 * 1024            # how far a page may be behind before the program has to wait
STALL = 2.0                 # s without progress until a page stops counting for that
MAX_TERMS = 12
MAX_INPUT = 8 * 1024 * 1024
HANDOFF_ENV = 'ADMINHELPER_TERMS_FD'
DECMODE = re.compile(rb'\x1bc|\x1b\[\?([\d;]+)([hl])')
ALT = (b'47', b'1047', b'1049')

TERMS = {}
LOCK = threading.Lock()


# ---------------------------------------------------------------- process info (libproc, no subprocesses)
try:
    _proc = ctypes.CDLL('/usr/lib/libproc.dylib', use_errno=True)
except OSError:
    _proc = None


def proc_name(pid):
    if not _proc or pid <= 0:
        return ''
    buf = ctypes.create_string_buffer(256)
    n = _proc.proc_name(pid, buf, 256)
    return buf.raw[:n].split(b'\0')[0].decode('utf-8', 'replace') if n > 0 else ''


def proc_cwd(pid):
    if not _proc or pid <= 0:
        return ''
    buf = ctypes.create_string_buffer(2352)              # struct proc_vnodepathinfo; vip_path at 152
    n = _proc.proc_pidinfo(pid, 9, ctypes.c_uint64(0), buf, 2352)   # 9 = PROC_PIDVNODEPATHINFO
    return buf.raw[152:152 + 1024].split(b'\0')[0].decode('utf-8', 'replace') if n > 152 else ''


def user_shell():
    sh = pwd.getpwuid(os.getuid()).pw_shell
    return sh if sh and os.access(sh, os.X_OK) else '/bin/zsh'


def locale_name():
    try:
        import plistlib
        with open(os.path.expanduser('~/Library/Preferences/.GlobalPreferences.plist'), 'rb') as f:
            loc = str(plistlib.load(f).get('AppleLocale') or '').split('@')[0]
        if re.fullmatch(r'[a-z]{2}_[A-Z]{2}', loc) and os.path.isdir(f'/usr/share/locale/{loc}.UTF-8'):
            return loc + '.UTF-8'
    except Exception:
        pass
    return 'en_US.UTF-8'


def shell_env():
    """What Terminal.app would give a new shell: a short allow-list, so nothing from the app leaks in."""
    keep = ('HOME', 'USER', 'LOGNAME', 'TMPDIR', 'SSH_AUTH_SOCK', '__CF_USER_TEXT_ENCODING', 'XPC_FLAGS', 'XPC_SERVICE_NAME')
    env = {k: os.environ[k] for k in keep if k in os.environ}
    pw = pwd.getpwuid(os.getuid())
    env.setdefault('HOME', pw.pw_dir)
    env.setdefault('USER', pw.pw_name)
    env.setdefault('LOGNAME', pw.pw_name)
    env.update(SHELL=user_shell(), PATH='/usr/bin:/bin:/usr/sbin:/sbin', LANG=locale_name(),
               TERM='xterm-256color', COLORTERM='truecolor', TERM_PROGRAM='AdminHelper')
    return env


def clamp_size(cols, rows):
    try:
        return max(2, min(1000, int(cols))), max(1, min(500, int(rows)))
    except (TypeError, ValueError):
        return 80, 24


# ---------------------------------------------------------------- one terminal
class Term:
    def __init__(self, n, fd, pid, cols, rows, tid=None):
        self.id = tid or secrets.token_hex(5)
        self.n, self.fd, self.pid = n, fd, pid
        self.cols, self.rows = cols, rows
        self.segs = collections.deque([[cols, rows, bytearray()]])
        self.base = self.end = 0           # absolute offsets of the ring's first and next byte
        self.modes = {}                    # private modes set in output that has left the ring
        self.trimmed = False
        self.cond = threading.Condition(threading.RLock())
        self.clients = set()
        self.inbuf = bytearray()
        self.ended = None                  # exit code (negative: killed by that signal)
        self.closing = False
        self.created = time.time()

    def start(self):
        os.set_blocking(self.fd, False)
        for f in (self._read, self._write, self._wait):
            threading.Thread(target=f, daemon=True, name=f'term-{self.n}{f.__name__}').start()

    # ---- threads
    def _read(self):
        late = 0
        while True:
            with self.cond:
                since = time.monotonic()
                while True:      # wait for pages that are far behind
                    slow = [c for c in self.clients if not c.stale and self.end - c.ack > LAG]
                    if not slow or self.ended is not None:
                        break
                    now = time.monotonic()
                    for c in slow:
                        if now - max(since, c.ack_at) > STALL:
                            c.stale = True
                    self.cond.wait(0.25)
            try:
                r, _, _ = select.select([self.fd], [], [], 0.5)
            except (OSError, ValueError):
                break
            with self.cond:
                if self.ended is not None:       # background jobs may go on printing: not forever
                    late = late or time.monotonic() + 1
                    if time.monotonic() > late:
                        break
                if not r:
                    if self.ended is not None:   # shell gone and nothing more to read
                        break
                    continue
                try:
                    data = os.read(self.fd, 65536)
                except BlockingIOError:
                    continue
                except OSError:
                    data = b''
                if not data:
                    break
                self._append(data)
        # the PTY is done; wait for the exit code, then let go of it
        with self.cond:
            while self.ended is None:
                self.cond.wait(1)
            self.closing = True
            fd, self.fd = self.fd, -1
            self.inbuf.clear()
            self.cond.notify_all()
        os.close(fd)

    def _write(self):
        while True:
            with self.cond:
                while not self.inbuf and not self.closing:
                    self.cond.wait()
                if self.closing:
                    return
                fd = self.fd
            try:
                _, w, _ = select.select([], [fd], [], 0.5)
            except (OSError, ValueError):
                w = []
            with self.cond:
                if self.closing:
                    return
                if not w or not self.inbuf:
                    continue
                try:
                    n = os.write(self.fd, bytes(self.inbuf[:1024]))
                    del self.inbuf[:n]
                except BlockingIOError:
                    n = 0
                except OSError:
                    self.inbuf.clear()
                    n = 1
            if not n:
                time.sleep(0.02)

    def _wait(self):
        try:
            _, st = os.waitpid(self.pid, 0)
            code = os.waitstatus_to_exitcode(st)
        except (ChildProcessError, ValueError):
            code = 0
        with self.cond:
            self.ended = code
            self.cond.notify_all()

    # ---- output ring
    def _append(self, data):
        s = self.segs[-1]
        if (s[0], s[1]) != (self.cols, self.rows):
            if s[2]:
                self.segs.append([self.cols, self.rows, bytearray()])
            else:
                s[0], s[1] = self.cols, self.rows
            s = self.segs[-1]
        s[2] += data
        self.end += len(data)
        if self.end - self.base > RING * 5 // 4:      # trim in bigger steps, not on every read
            self._trim(self.end - self.base - RING)
        self.cond.notify_all()

    def _trim(self, n):
        self.trimmed = True
        while n > 0 and self.segs:
            s = self.segs[0]
            if n >= len(s[2]) and len(self.segs) > 1:
                cut = len(s[2])
            else:      # cut where no character or escape sequence is split
                cut = min(n, len(s[2]))
                at = [i for i in (s[2].find(b'\n', cut, cut + 8192) + 1, s[2].find(b'\x1b', cut, cut + 8192)) if i > 0]
                cut = min(at) if at else cut
            self._note_modes(bytes(s[2][:cut]))
            self.base += cut
            n -= cut
            if cut == len(s[2]) and len(self.segs) > 1:
                self.segs.popleft()
            else:
                del s[2][:cut]
                break

    def _note_modes(self, data):
        for m in DECMODE.finditer(data):
            if not m.group(1):
                self.modes.clear()
                continue
            for x in m.group(1).split(b';'):
                self.modes[x] = m.group(2)

    def in_alt(self):
        on = {k for k in ALT if self.modes.get(k) == b'h'}
        for s in self.segs:
            for m in DECMODE.finditer(s[2]):
                for x in (m.group(1) or b'').split(b';'):
                    if x in ALT:
                        on = {x} if m.group(2) == b'h' else set()
        return bool(on)

    def snapshot(self):
        """[(cols, rows, bytes)] that redraws the terminal, and the offset it goes up to."""
        pre = b''.join(b'\x1b[?' + k + v for k, v in self.modes.items() if (v == b'h') != (k in (b'7', b'25')))
        out = []
        for c, r, buf in self.segs:
            data = pre + bytes(buf)
            pre = b''
            if data or not out:
                out.append((c, r, data))
        return out, self.end

    def slice(self, pos, limit):
        out, at = b'', self.base
        for _, _, buf in self.segs:
            if pos < at + len(buf):
                out = bytes(buf[pos - at:pos - at + limit])
                break
            at += len(buf)
        return out

    # ---- actions
    def type(self, data):
        with self.cond:
            if self.ended is None and not self.closing and len(self.inbuf) + len(data) <= MAX_INPUT:
                self.inbuf += data
                self.cond.notify_all()

    def resize(self, cols, rows, force=False):
        cols, rows = clamp_size(cols, rows)
        with self.cond:
            if (cols, rows) == (self.cols, self.rows) and not force:
                return
            self.cols, self.rows = cols, rows
            if self.fd >= 0:
                try:
                    fcntl.ioctl(self.fd, termios.TIOCSWINSZ, struct.pack('HHHH', rows, cols, 0, 0))
                except OSError:
                    pass

    def redraw(self):
        """Full-screen program whose first output is no longer kept: make it paint itself again."""
        c, r = self.cols, self.rows
        self.resize(c, max(1, r - 1), True)
        time.sleep(0.06)
        with self.cond:
            if (self.cols, self.rows) == (c, max(1, r - 1)):
                self.resize(c, r, True)

    def clear(self):
        """⌘K: forget the output except the line the cursor is on (the page does the same)."""
        with self.cond:
            tail = bytes(self.segs[-1][2][-4096:]).rpartition(b'\n')[2]
            for s in self.segs:
                self._note_modes(bytes(s[2]))
            self.base = self.end - len(tail)
            self.segs = collections.deque([[self.cols, self.rows, bytearray(tail)]])
            self.trimmed = True

    def fg(self):
        """Process group in the foreground (0 if unknown)."""
        with self.cond:
            if self.fd < 0 or self.ended is not None:
                return 0
            try:
                return os.tcgetpgrp(self.fd)
            except OSError:
                return 0

    def busy(self):
        g = self.fg()
        return g > 0 and g != self.pid

    def info(self):
        g = self.fg()
        busy = g > 0 and g != self.pid
        return {'id': self.id, 'n': self.n, 'cmd': proc_name(g) if busy else '', 'busy': busy,
                'cwd': proc_cwd(self.pid) if self.ended is None else '', 'ended': self.ended}

    def kill(self):
        g = self.fg()
        for p in {self.pid, g} - {0, 1, os.getpgrp()}:
            try:
                os.killpg(p, signal.SIGHUP)
                os.killpg(p, signal.SIGCONT)      # stopped jobs only react once they continue
            except OSError:
                pass

        def hard():
            end = time.time() + 2
            while self.ended is None and time.time() < end:
                time.sleep(0.05)
            for p in {self.pid, g} - {0, 1, os.getpgrp()}:
                if p == self.pid and self.ended is not None:
                    continue          # already reaped: the number may belong to someone else now
                try:
                    os.killpg(p, signal.SIGKILL)
                except OSError:
                    pass
        threading.Thread(target=hard, daemon=True).start()
        for c in list(self.clients):
            c.shut()


# ---------------------------------------------------------------- create / list / end
def spawn(cols=80, rows=24, cwd=None, n=None):
    cols, rows = clamp_size(cols, rows)
    master, slave = os.openpty()
    try:
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', rows, cols, 0, 0))
        a = termios.tcgetattr(slave)
        a[0] |= getattr(termios, 'IUTF8', 0x4000)      # backspace deletes whole characters (ü) in plain line input
        termios.tcsetattr(slave, termios.TCSANOW, a)
        # the child part (bottom of this file) makes the PTY its controlling terminal and starts the shell;
        # a plain fork would not be safe in a process with threads
        acts = [(os.POSIX_SPAWN_DUP2, slave, i) for i in (0, 1, 2)]
        pid = os.posix_spawn(sys.executable, [sys.executable, '-I', '-S', os.path.abspath(__file__), cwd or ''],
                             shell_env(), file_actions=acts)
    except BaseException:
        os.close(master)
        raise
    finally:
        os.close(slave)
    with LOCK:
        if n is None:
            used = {t.n for t in TERMS.values()}
            n = next(i for i in range(1, 1000) if i not in used)
        t = Term(n, master, pid, cols, rows)
        TERMS[t.id] = t
    t.start()
    return t


def create(b):
    src = TERMS.get(str(b.get('cwd_from') or ''))
    old = TERMS.get(str(b.get('replace') or ''))
    if not old and len(TERMS) >= MAX_TERMS:
        raise ValueError(f'{MAX_TERMS} terminals are open already. End one first.')
    cwd = proc_cwd(src.pid) if src and src.ended is None else None
    n = None
    if old:
        n = old.n
        end(old.id)
    return spawn(b.get('cols'), b.get('rows'), cwd, n)


def end(tid):
    with LOCK:
        t = TERMS.pop(tid, None)
    if t:
        t.kill()
    return bool(t)


def listing():
    return [t.info() for t in sorted(list(TERMS.values()), key=lambda t: t.n)]


# ---------------------------------------------------------------- server self-restart
def handoff():
    """Right before os.execv: stop all terminal threads and hand PTYs and output to the next process."""
    with LOCK:
        terms = list(TERMS.values())
    if not terms:
        return lambda: None
    for t in terms:
        t.cond.acquire()             # reading, writing and ending all need this lock: nothing gets lost
    f = tempfile.TemporaryFile()
    metas, blobs = [], []
    for t in terms:
        if t.ended is not None and t.fd >= 0:
            t.closing = True
        metas.append({'id': t.id, 'n': t.n, 'fd': t.fd, 'pid': t.pid, 'cols': t.cols, 'rows': t.rows, 'ended': t.ended,
                      'created': t.created, 'trimmed': t.trimmed, 'modes': {k.decode(): v.decode() for k, v in t.modes.items()},
                      'segs': [[c, r, len(b)] for c, r, b in t.segs], 'inbuf': len(t.inbuf)})
        blobs += [bytes(b) for _, _, b in t.segs] + [bytes(t.inbuf)]
        if t.fd >= 0:
            os.set_inheritable(t.fd, True)
    f.write(json.dumps(metas).encode() + b'\n' + b''.join(blobs))
    f.flush()
    f.seek(0)
    os.set_inheritable(f.fileno(), True)
    os.environ[HANDOFF_ENV] = str(f.fileno())

    def undo():                      # execv failed: carry on
        os.environ.pop(HANDOFF_ENV, None)
        f.close()
        for t in terms:
            if t.fd >= 0:
                os.set_inheritable(t.fd, False)
            t.cond.release()
    return undo


def adopt():
    """At server start: take over the terminals of the process before the restart, if any."""
    fd = os.environ.pop(HANDOFF_ENV, '')
    if not fd.isdigit():
        return
    try:
        with os.fdopen(int(fd), 'rb') as f:
            metas = json.loads(f.readline())
            for m in metas:
                t = Term(m['n'], m['fd'], m['pid'], m['cols'], m['rows'], m['id'])
                t.segs = collections.deque([c, r, bytearray(f.read(k))] for c, r, k in m['segs'])
                t.inbuf = bytearray(f.read(m['inbuf']))
                t.end = sum(len(s[2]) for s in t.segs)
                t.modes = {k.encode(): v.encode() for k, v in m['modes'].items()}
                t.trimmed, t.created, t.ended = m['trimmed'], m['created'], m['ended']
                TERMS[t.id] = t
                if t.fd >= 0:
                    os.set_inheritable(t.fd, False)
                if t.ended is None:
                    t.start()
                else:
                    t.closing = True
                    if t.fd >= 0:
                        os.close(t.fd)
                        t.fd = -1
    except Exception as e:
        print('could not take over terminals:', e, file=sys.stderr, flush=True)


# ---------------------------------------------------------------- WebSocket
class Client:
    def __init__(self, sock):
        self.sock = sock
        self.wlock = threading.Lock()
        self.epoch = 0          # counts replays; acks of an older one are ignored
        self.start = 0          # ring offset where live output of this epoch begins
        self.lead = 0           # bytes of replay before it
        self.sent = self.got = 0
        self.ack = 0            # ring offset the page has processed
        self.ack_at = time.monotonic()
        self.stale = False

    def frame(self, data, op):
        n = len(data)
        head = bytes([0x80 | op]) + (bytes([n]) if n < 126 else b'\x7e' + struct.pack('>H', n) if n < 65536
                                     else b'\x7f' + struct.pack('>Q', n))
        with self.wlock:
            self.sock.sendall(head + data)

    def ctl(self, **m):
        self.frame(json.dumps(m).encode(), 1)

    def out(self, data):
        self.sent += len(data)
        self.frame(data, 2)

    def shut(self):
        try:
            self.sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass


def read_frame(f):
    """(opcode, payload, fin) or None at the end."""
    h = f.read(2)
    if len(h) < 2:
        return None
    n = h[1] & 0x7f
    if n > 125:
        k = 2 if n == 126 else 8
        n = int.from_bytes(f.read(k), 'big')
    if n > MAX_INPUT * 2 or not h[1] & 0x80:      # browsers always mask
        return None
    key = f.read(4)
    data = f.read(n)
    if len(data) < n:
        return None
    pad = (key * (n // 4 + 1))[:n]
    return h[0] & 15, (int.from_bytes(data, 'big') ^ int.from_bytes(pad, 'big')).to_bytes(n, 'big') if n else b'', h[0] & 0x80


def serve(h, t):
    """Run the WebSocket of one page for terminal t on request handler h (already authorised)."""
    key = h.headers.get('Sec-WebSocket-Key')
    if not key or h.headers.get('Upgrade', '').lower() != 'websocket':
        return h.send(400, {'error': 'websocket only'})
    h.close_connection = True
    acc = base64.b64encode(hashlib.sha1((key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').encode()).digest()).decode()
    h.wfile.write(('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
                   f'Sec-WebSocket-Accept: {acc}\r\n\r\n').encode())
    h.wfile.flush()
    h.connection.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
    c = Client(h.connection)
    threading.Thread(target=_pump, args=(t, c), daemon=True).start()
    try:
        buf, kind = b'', 0
        while True:
            fr = read_frame(h.rfile)
            if not fr or fr[0] == 8:
                break
            op, data, fin = fr
            if op == 9:
                c.frame(data, 10)
                continue
            if op == 10:
                continue
            if op:
                kind, buf = op, b''
            buf += data
            if fin and kind == 1:
                _message(t, c, json.loads(buf))
    except (OSError, ValueError, KeyError, TypeError):
        pass
    finally:
        with t.cond:
            t.clients.discard(c)
            c.closed = True
            t.cond.notify_all()
        c.shut()


def _message(t, c, m):
    if 'a' in m:
        with t.cond:
            if m.get('e') == c.epoch:
                c.got = int(m['a'])
                c.ack = max(c.ack, c.start + c.got - c.lead)
                c.ack_at = time.monotonic()
                t.cond.notify_all()
    elif 'i' in m:
        t.type(str(m['i']).encode('utf-8', 'replace'))
    elif 'b' in m:
        t.type(str(m['b']).encode('latin-1', 'replace'))
    elif 'r' in m:
        t.resize(*m['r'][:2])
    elif m.get('k'):
        t.clear()


def _replay(t, c):
    with t.cond:
        segs, pos = t.snapshot()
        cols, rows = t.cols, t.rows
        lost = t.trimmed and t.ended is None and t.in_alt()
        c.epoch += 1
        c.start, c.lead, c.sent, c.got = pos, sum(len(s[2]) for s in segs), 0, 0
        c.ack, c.ack_at, c.stale = pos, time.monotonic(), False
        t.clients.add(c)
    c.ctl(t='reset', e=c.epoch)
    for sc, sr, data in segs:
        c.ctl(t='size', cols=sc, rows=sr)
        for i in range(0, len(data), 65536):
            c.out(data[i:i + 65536])
    c.ctl(t='live', cols=cols, rows=rows)
    if lost:
        t.redraw()
    return pos


def _pump(t, c):
    c.closed = False
    info, info_at, told = None, 0, False
    try:
        pos = _replay(t, c)
        while True:
            with t.cond:
                if c.closed:
                    return
                idle = pos >= t.end or c.stale or pos - c.ack > LAG
                done = t.closing and pos >= t.end
                if idle and not (done and not told) and not (c.stale and c.got >= c.sent):
                    t.cond.wait(0.7)
                if c.closed:
                    return
                again = c.got >= c.sent if c.stale else pos < t.base
                data = b'' if again or c.stale or pos - c.ack > LAG else t.slice(pos, 65536)
                done = t.closing and not again and pos + len(data) >= t.end
            if again:
                pos = _replay(t, c)
                continue
            if data:
                c.out(data)
                pos += len(data)
            now = time.monotonic()
            if now - info_at > 0.6:      # what runs and where, for the window title
                info_at = now
                i = t.info()
                if i != info:
                    info = i
                    c.ctl(t='info', **i)
            if done and not told:
                told = True
                c.ctl(t='exit', code=t.ended)
    except OSError:
        c.shut()


# ---------------------------------------------------------------- child: become a terminal session, start the shell
def _child(cwd):
    for s in range(1, 32):           # Python ignores SIGPIPE and the parent may ignore more; a shell wants defaults
        try:
            signal.signal(s, signal.SIG_DFL)
        except (OSError, ValueError):
            pass
    signal.pthread_sigmask(signal.SIG_SETMASK, [])
    os.setsid()
    fcntl.ioctl(0, termios.TIOCSCTTY, 0)
    env = dict(os.environ)
    for d in (cwd, env.get('HOME'), '/'):
        try:
            if d:
                os.chdir(d)
                env['PWD'] = d
                break
        except OSError:
            continue
    sh = env.get('SHELL') or '/bin/zsh'
    os.execve(sh, ['-' + os.path.basename(sh)], env)      # leading "-": login shell, as in Terminal.app


if __name__ == '__main__':
    try:
        _child(sys.argv[1] if len(sys.argv) > 1 else '')
    except Exception as e:
        print('Could not start the shell:', e)
        sys.exit(1)
