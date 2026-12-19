// Terminals for the windows on the right (dock.js): xterm.js in the page, real shells in the server (terminals.py).
// Only the user uses these; the helper has no access. Shells keep running when a window is closed, on ⌘R and when the app quits.
(() => {
  'use strict';
  const AH = window.AH, D = AH && AH.dock;
  if (!D) return;
  const $ = (s) => document.querySelector(s);
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const TOKEN = $('meta[name="token"]').content;
  const FONT = 'ui-monospace, "SF Mono", Menlo, monospace';
  const V = new Map();        // id → view (made when a terminal is first shown)
  let list = [], loaded = null, creating = false, nNew = 0, used = [];

  const dark = window.matchMedia('(prefers-color-scheme: dark)');
  const THEMES = {
    light: {
      background: '#fdfcfa', foreground: '#1d1c1a', cursor: '#2f6f62', cursorAccent: '#fdfcfa', selectionBackground: '#cfe3dd', selectionInactiveBackground: '#e4e0d6',
      black: '#1d1c1a', red: '#b4412f', green: '#3a7d34', yellow: '#946200', blue: '#2a64b0', magenta: '#9141a0', cyan: '#177a80', white: '#77736a',
      brightBlack: '#8a857b', brightRed: '#cc4b37', brightGreen: '#458f3e', brightYellow: '#a87200', brightBlue: '#3674c8', brightMagenta: '#a64fb6', brightCyan: '#1d8d94', brightWhite: '#4b4842',
    },
    dark: {
      background: '#171716', foreground: '#ecebe6', cursor: '#5fb3a0', cursorAccent: '#171716', selectionBackground: '#2f5249', selectionInactiveBackground: '#393935',
      black: '#2f2f2c', red: '#e0806c', green: '#8fc07a', yellow: '#e0b25c', blue: '#7fb0e8', magenta: '#cf9bdb', cyan: '#6cc3c6', white: '#d3d1c9',
      brightBlack: '#8a877d', brightRed: '#ee9885', brightGreen: '#a6d492', brightYellow: '#efc87b', brightBlue: '#9cc4f3', brightMagenta: '#dfb3e9', brightCyan: '#8ad7da', brightWhite: '#ffffff',
    },
  };
  const look = () => ({ theme: dark.matches ? THEMES.dark : THEMES.light, minimumContrastRatio: dark.matches ? 1 : 4.5 });
  dark.addEventListener('change', () => V.forEach((v) => Object.assign(v.x.options, look())));

  const vid = (view) => view.slice(2);
  const info = (id) => list.find((t) => t.id === id);
  const home = (p) => { p = (p || '').replace(/^\/private(?=\/(tmp|var)\b)/, ''); const m = /^\/Users\/[^/]+/.exec(p || ''); return m ? '~' + p.slice(m[0].length) : p; };

  // answers to questions programs ask the terminal (position, version, colours): not again while old output is replayed
  const REPLY = /^(?:\x1b\[[?>=]?[\d;]*[cnR]|\x1b\[\??[\d;]+\$y|\x1b\[\d+(?:;\d+)*t|\x1b[P\]][\s\S]*)$/;

  // ---------------------------------------------------------------- one terminal
  function make(id) {
    const v = { id, ws: null, ready: false, replay: false, q: [], pending: 0, got: 0, acked: 0, epoch: 0, ended: null, gone: false, out: [], size: '' };
    const box = v.el = el('div', 'term'), screen = el('div', 'term-screen');
    v.note = el('div', 'term-note', 'Reconnecting…'); v.note.hidden = true;
    v.bar = el('div', 'term-end'); v.bar.hidden = true;
    box.append(screen, v.note, v.bar);
    const x = v.x = new Terminal({
      allowProposedApi: true, fontFamily: FONT, fontSize: 13, lineHeight: 1.15, scrollback: 10000, cursorBlink: true, cursorInactiveStyle: 'outline',
      macOptionClickForcesSelection: true, smoothScrollDuration: 0, ...look(),
      linkHandler: { activate: (e, uri) => openLink(e, uri), hover: (e, uri) => tip(e, uri), leave: () => tip(null), allowNonHttpProtocols: false },
    });
    v.fit = new FitAddon.FitAddon();
    x.loadAddon(v.fit);
    x.loadAddon(new Unicode11Addon.Unicode11Addon());
    x.unicode.activeVersion = '11';
    x.loadAddon(new WebLinksAddon.WebLinksAddon((e, uri) => openLink(e, uri), { hover: (e, uri) => tip(e, uri), leave: () => tip(null) }));
    v.screen = screen;
    x.onData((d) => { if (!(v.replay && REPLY.test(d))) input(v, { i: d }); });
    x.onBinary((d) => input(v, { b: d }));
    x.attachCustomKeyEventHandler((e) => keys(v, e));
    // everything without ⌘ belongs to the terminal: Esc, Ctrl-B, Ctrl-J … must not reach the app's shortcuts
    for (const t of ['keydown', 'keyup', 'keypress']) box.addEventListener(t, (e) => { if (!e.metaKey && screen.contains(e.target)) e.stopPropagation(); });
    box.addEventListener('focusin', () => { used = [v.id, ...used.filter((i) => i !== v.id)]; });
    box.addEventListener('drop', (e) => {
      if (!e.dataTransfer) return;
      e.preventDefault();
      if (e.dataTransfer.files.length) {
        e.stopPropagation();
        $('#drop').classList.remove('drag');
        AH.toast('To insert a file’s path: select it in Finder, press ⌥⌘C, then ⌘V here');
      } else { const t = e.dataTransfer.getData('text/plain'); if (t) { x.paste(t); x.focus(); } }
    });
    box.addEventListener('dragover', (e) => e.preventDefault());
    new ResizeObserver(() => fitSoon(v)).observe(screen);
    V.set(id, v);
    return v;
  }
  function opened(v) { if (!v.x.element && v.screen.isConnected && v.screen.clientWidth) { v.x.open(v.screen); v.x.textarea.setAttribute('aria-label', 'Terminal input'); } return !!v.x.element; }

  function keys(v, e) {
    if (v.ended != null && !e.metaKey) { if (e.type === 'keydown' && e.key === 'Enter' && !e.repeat) restart(v); if (e.key !== 'Tab') e.preventDefault(); return false; }
    if (e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {   // word jump, as in macOS Terminal
      e.preventDefault();
      if (e.type === 'keydown') v.x.input(e.key === 'ArrowLeft' ? '\x1bb' : '\x1bf');
      return false;
    }
    if (!e.metaKey || e.ctrlKey || e.altKey) return true;
    const send = { ArrowLeft: '\x01', ArrowRight: '\x05', Backspace: '\x15' }[e.key];
    const k = e.key.toLowerCase();
    if (!e.shiftKey && (send || k === 'k')) {
      e.preventDefault();
      if (e.type === 'keydown') { if (send) v.x.input(send); else clear(v); }
      return false;
    }
    return k === 'a' || k === 'c' || k === 'v';   // the rest (⌘T, ⌘J, ⌘B, ⌘R …) is for the app
  }
  function clear(v) {
    if (v.x.buffer.active.type === 'alternate') return;   // vim & co.: nothing to clear
    v.x.clear();
    tx(v, { k: 1 });
  }

  // links: ⌘-click, as in macOS Terminal
  let tipEl = null;
  function tip(e, uri) {
    if (tipEl) { tipEl.remove(); tipEl = null; }
    if (!e) return;
    tipEl = el('div', 'term-tip', '⌘-click to open ' + (uri.length > 140 ? uri.slice(0, 140) + '…' : uri));
    document.body.append(tipEl);
    const r = tipEl.getBoundingClientRect();
    tipEl.style.left = Math.max(6, Math.min(window.innerWidth - r.width - 6, e.clientX)) + 'px';
    tipEl.style.top = (e.clientY + 18 + r.height > window.innerHeight ? e.clientY - r.height - 10 : e.clientY + 18) + 'px';
  }
  function openLink(e, uri) {
    if (!e.metaKey || !/^https?:\/\//i.test(uri)) return;
    tip(null);
    window.open(uri, '_blank', 'noopener');
  }

  // ---------------------------------------------------------------- size
  function fitSoon(v) {
    if (v.fitT) return;
    v.fitT = setTimeout(() => { v.fitT = 0; fit(v); }, 50);
  }
  function fit(v, force) {
    if (v.replay || !opened(v) || !v.screen.offsetParent) return false;
    const d = v.fit.proposeDimensions();
    if (!d || !isFinite(d.cols) || !isFinite(d.rows) || v.screen.clientWidth < 60 || v.screen.clientHeight < 20) return false;
    if (d.cols !== v.x.cols || d.rows !== v.x.rows) v.x.resize(d.cols, d.rows);
    const s = v.x.cols + 'x' + v.x.rows;
    if (v.ready && (force || s !== v.size)) { v.size = s; tx(v, { r: [v.x.cols, v.x.rows] }); }
    return true;
  }

  // ---------------------------------------------------------------- connection
  const tx = (v, m) => { if (v.ws && v.ws.readyState === 1) { v.ws.send(JSON.stringify(m)); return true; } return false; };
  function input(v, m) {
    if (v.ended != null || v.gone) return;
    if (!v.ready) { if (v.out.length < 500) v.out.push(m); return; }     // reconnecting or just starting: send it right after
    tx(v, m);
  }
  function connect(v) {
    if (v.ws || v.gone || /^new/.test(v.id)) return;
    const ws = v.ws = new WebSocket('ws://' + location.host + '/api/terms/' + v.id + '/ws?token=' + encodeURIComponent(TOKEN));
    ws.binaryType = 'arraybuffer';
    ws.onmessage = (e) => { v.q.push(typeof e.data === 'string' ? JSON.parse(e.data) : new Uint8Array(e.data)); pump(v); };
    ws.onclose = async () => {
      if (v.ws !== ws) return;
      v.ws = null; v.ready = false; v.q = [];
      if (v.gone || v.ended != null) return;
      v.lost = v.lost || Date.now();
      const slow = setTimeout(() => { if (!v.ready && !v.gone) v.note.hidden = false; }, 900);
      await new Promise((r) => setTimeout(r, 350));
      const ok = await refresh();
      if (V.get(v.id) !== v) return clearTimeout(slow);
      if (ok && !info(v.id)) { v.gone = true; v.note.hidden = true; clearTimeout(slow); return ended(v, 'This terminal no longer exists'); }
      if (!ok) await new Promise((r) => setTimeout(r, 800));
      connect(v);
    };
  }
  // messages strictly in order: a size change waits until all output before it is drawn
  function pump(v) {
    while (v.q.length) {
      const m = v.q[0];
      if (m instanceof Uint8Array) {
        v.q.shift(); v.pending++;
        const ep = v.epoch;
        v.x.write(m, () => {
          v.pending--;
          if (ep === v.epoch) {
            v.got += m.length;
            if (!v.pending || v.got - v.acked > 65536) { v.acked = v.got; tx(v, { a: v.got, e: ep }); }
          }
          if (!v.pending && v.q.length) pump(v);
        });
      } else {
        if (v.pending) return;
        v.q.shift(); control(v, m);
      }
    }
  }
  function control(v, m) {
    if (m.t === 'reset') { v.epoch = m.e; v.got = v.acked = 0; v.replay = true; v.ready = false; v.note.hidden = true; v.x.reset(); }
    else if (m.t === 'size') { if (v.x.cols !== m.cols || v.x.rows !== m.rows) v.x.resize(m.cols, m.rows); }
    else if (m.t === 'live') {
      v.x.resize(m.cols, m.rows);
      v.replay = false; v.ready = true; v.size = m.cols + 'x' + m.rows;
      fit(v);
      const o = v.out; v.out = [];
      o.forEach((x) => tx(v, x));
    } else if (m.t === 'info') {
      const { t, ...i } = m, k = list.findIndex((y) => y.id === v.id);
      if (k >= 0) list[k] = i; else if (i.ended == null) list.push(i);
      D.update();
    } else if (m.t === 'exit') {
      const i = info(v.id); if (i) { i.ended = m.code; i.busy = false; }
      v.x.options.cursorBlink = false;
      ended(v, 'Shell ended' + (m.code > 0 ? ' with code ' + m.code : m.code < 0 ? ' (stopped from outside)' : ''), m.code);
      D.update();
    }
  }
  function ended(v, text, code) {
    v.ended = code == null ? -1 : code;
    const go = el('button', 'td-btn', 'Start a new one'), no = el('button', 'td-btn quiet', 'Close');
    go.title = 'Enter';
    go.onclick = () => restart(v); no.onclick = () => end('t:' + v.id);
    v.bar.replaceChildren(el('span', '', text), no, go);
    v.bar.hidden = false;
  }

  // ---------------------------------------------------------------- list of terminals
  async function refresh() {
    try { const l = await AH.api('GET', '/api/terms'); if (!Array.isArray(l)) return false; list = l; } catch (e) { return false; }
    D.update();
    return true;
  }
  const all = () => list.map((t) => 't:' + t.id);

  // Opens the window first, so the shell starts with its real size. place(view) puts it into the layout.
  async function create(from, place, replace) {
    if (creating) return;
    creating = true;
    const key = 'new' + (++nNew), v = make(key);
    v.n = replace ? (info(replace) || {}).n : null;
    const { panes, solo, full } = D.S, before = { panes: panes.slice(), solo, full };
    place('t:' + key);
    try {
      fit(v);
      const body = { cols: v.x.cols, rows: v.x.rows };
      if (from && from !== 'todo') body.cwd_from = vid(from);
      if (replace) body.replace = replace;
      const t = await AH.api('POST', '/api/terms', body);
      V.delete(key); v.id = t.id; V.set(t.id, v);
      used = [t.id, ...used.filter((i) => i !== key && i !== replace)];
      list = list.filter((y) => y.id !== replace).concat(t).sort((a, b) => a.n - b.n);
      D.rename('t:' + key, 't:' + t.id);
      if (replace) drop(replace);
      connect(v);
      D.update();
      D.focusView('t:' + t.id);
    } catch (e) {
      if (replace && V.has(replace)) D.rename('t:' + key, 't:' + replace); else if (D.S.panes.includes('t:' + key)) Object.assign(D.S, before);   // the window shows again what it showed
      D.S.lastTerms = D.S.lastTerms.filter((w) => w !== 't:' + key);
      drop(key);
      D.layout();
      AH.toast('Could not open a terminal: ' + e.message);
    } finally { creating = false; }
  }
  function restart(v) { create(null, (nv) => { D.rename('t:' + v.id, nv); D.layout(); D.focusView(nv); }, v.id); }
  function drop(id) {
    const v = V.get(id);
    if (!v) return;
    V.delete(id); v.gone = true;
    if (v.ws) v.ws.close();
    v.x.dispose(); v.el.remove();
    tip(null);
  }
  async function end(view) {
    const id = vid(view);
    if (/^new/.test(id)) return false;
    const i0 = info(id);
    if (i0 && i0.ended == null) await refresh();       // is something running right now?
    const i = info(id);
    if (i && i.busy && !confirm('“' + (i.cmd || 'A command') + '” is still running in Terminal ' + i.n + '. End it?')) return false;
    try { if (i) await AH.api('DELETE', '/api/terms/' + id); } catch (e) { AH.toast(e.message); return false; }
    list = list.filter((t) => t.id !== id);
    D.remove(view);
    drop(id);
    D.update();
    return true;
  }

  // ---------------------------------------------------------------- for dock.js
  D.term = {
    el(view) { return (V.get(vid(view)) || make(vid(view))).el; },
    layout(views) {
      for (const w of views) {
        const v = V.get(vid(w));
        requestAnimationFrame(() => { if (opened(v)) fit(v); });
        connect(v);
      }
    },
    title(view) { const i = info(vid(view)), v = V.get(vid(view)); const n = (i && i.n) || (v && v.n); return 'Terminal' + (n ? ' ' + n : ''); },
    sub(view) { const i = info(vid(view)); return !i ? '' : i.ended != null ? 'ended' : i.busy && i.cmd ? i.cmd + ' · ' + home(i.cwd) : home(i.cwd); },
    focus(view) { const v = V.get(vid(view)); if (v && opened(v)) v.x.focus(); else if (v) requestAnimationFrame(() => { if (opened(v)) v.x.focus(); }); },
    busy: () => list.filter((t) => t.busy).map((t) => 't:' + t.id),
    recent: (views) => views.slice().sort((a, b) => (used.indexOf(vid(a)) + 1 || 99) - (used.indexOf(vid(b)) + 1 || 99))[0],
    exists: (view) => !!info(vid(view)),
    ready: () => loaded, all, create, end, refresh,
  };

  // another page (or browser tab) may have shown the same terminal at a different size
  window.addEventListener('focus', () => V.forEach((v) => { if (D.isVisible('t:' + v.id)) fit(v, true); }));
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => V.forEach((v) => fitSoon(v)));
  setInterval(() => { if (!document.hidden && list.length) refresh(); }, 5000);

  // boot: terminals of the saved layout that no longer exist (after a Mac restart) are replaced by a new shell
  loaded = refresh();
  (async () => {
    const lost = D.S.panes.filter((w) => w !== 'todo');
    if (lost.length) {
      const ok = await loaded;
      if (ok) {
        const gone = lost.filter((w) => !D.term.exists(w));
        if (gone.length) {
          const slots = D.S.panes.slice();
          D.S.panes = D.S.panes.filter((w) => !gone.includes(w));
          D.start();
          if (window.innerWidth > 1100) for (const w of gone) {
            await create(null, (n) => { D.show(n); if (slots.indexOf(w) === 0 && D.S.panes[1] === n) { D.S.panes.reverse(); D.layout(); } });
          }
          if (document.activeElement && document.activeElement.closest('.term')) $('#input').focus();
          return;
        }
      }
    }
    D.start();
  })();
})();
