// Browser window for the dock (dock.js, view id 'browser'). The page is a native WKWebView that app/main.m lays over
// the .br-view area; this file draws the toolbar, tells the app where the area is (every frame while shown) and
// receives the page state (url, title, loading) back. Outside the native app there is no browser: it shows a note.
// The browser view has no access to the app (it has no `native` message handler) and no access to the helper.
(() => {
  'use strict';
  const AH = window.AH, D = AH && AH.dock;
  if (!D) return;
  const el = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; };
  const NATIVE = !!(window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.native);
  const send = (m) => { if (NATIVE) window.webkit.messageHandlers.native.postMessage(Object.assign({ type: 'browser' }, m)); };
  const svg = (p) => '<svg viewBox="0 0 24 24">' + p + '</svg>';
  const IC = {
    back: svg('<path d="M15 5l-7 7 7 7"/>'), fwd: svg('<path d="M9 5l7 7-7 7"/>'),
    reload: svg('<path d="M20 12a8 8 0 1 1-2.6-5.9"/><path d="M20 4v5h-5"/>'), stop: svg('<path d="M6 6l12 12M18 6L6 18"/>'),
    out: svg('<path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>'),
  };
  const KEY = 'ah.browser.url';
  let st = { url: '', title: '', loading: false, back: false, fwd: false, progress: 0 };
  let alive = !NATIVE, shown = false, loop = 0, lastRect = '', saved = '';
  try { saved = localStorage.getItem(KEY) || ''; } catch (e) { /* no storage */ }

  // ---------------------------------------------------------------- the view
  const root = el('div', 'br');
  const bar = el('div', 'br-bar');
  const mk = (icon, title, fn) => { const b = el('button', 'icon-btn', IC[icon]); b.type = 'button'; b.title = title; b.setAttribute('aria-label', title); b.onclick = fn; return b; };
  const bBack = mk('back', 'Back (⌘[)', () => send({ op: 'back' }));
  const bFwd = mk('fwd', 'Forward (⌘])', () => send({ op: 'forward' }));
  const bReload = mk('reload', 'Reload', () => send({ op: st.loading ? 'stop' : 'reload' }));
  const bOut = mk('out', 'Open in your normal browser', () => { if (st.url) send({ op: 'external' }); });
  const form = el('form', 'br-form'), url = el('input', 'br-url'), prog = el('div', 'br-prog');
  url.type = 'text'; url.placeholder = 'Search or enter address'; url.spellcheck = false; url.autocapitalize = 'off'; url.autocomplete = 'off';
  url.setAttribute('aria-label', 'Address');
  form.append(url, prog);
  bar.append(bBack, bFwd, bReload, form, bOut);
  const view = el('div', 'br-view');
  root.append(bar, view);

  function norm(s) {
    s = s.trim();
    if (!s) return '';
    if (/^https?:\/\//i.test(s)) return s;
    if (!/\s/.test(s) && /^(localhost|\d{1,3}(\.\d{1,3}){3})(:\d+)?([/?#].*)?$/i.test(s)) return 'http://' + s;
    if (!/\s/.test(s) && /^[\w-]+(\.[\w-]+)+(:\d+)?([/?#].*)?$/i.test(s)) return 'https://' + s;
    const tpl = (window.AH && window.AH.setting('search_url')) || 'https://duckduckgo.com/?q=%s';
    return tpl.replace('%s', encodeURIComponent(s));
  }
  function go(s) { const u = norm(s); if (u) { send({ op: 'go', url: u }); url.blur(); } }
  form.onsubmit = (e) => { e.preventDefault(); go(url.value); };
  url.addEventListener('focus', () => url.select());
  url.addEventListener('keydown', (e) => { if (e.key === 'Escape') { url.value = st.url; url.blur(); e.stopPropagation(); } });

  function note() {
    view.replaceChildren();
    const live = alive && !!st.url;
    view.classList.toggle('live', live);
    if (live) return;
    if (!NATIVE) { view.append(el('div', '', '<b>Browser</b><p>The browser works in the Admin Helper app, not in a normal browser window.</p>')); return; }
    if (!alive) { view.append(el('div', '', '<b>Browser</b><p>Quit Admin Helper (⌘Q) and open it again to turn the browser on.</p>')); return; }
    const d = el('div', '', '<b>Browser</b><p>Type an address or a search above.</p>');
    const links = el('div', 'br-links');
    if (saved) { const b = el('button', '', 'Back to last page'); b.type = 'button'; b.onclick = () => go(saved); links.append(b); }
    d.append(links);
    view.append(d);
  }

  function paint() {
    bBack.disabled = !st.back; bFwd.disabled = !st.fwd; bOut.disabled = !st.url;
    bReload.innerHTML = st.loading ? IC.stop : IC.reload;
    bReload.title = st.loading ? 'Stop' : 'Reload';
    if (document.activeElement !== url) url.value = st.url;
    prog.style.opacity = st.loading ? 1 : 0;
    prog.style.width = (st.loading ? Math.max(0.08, st.progress) * 100 : 100) + '%';
    note();
    D.update();
  }

  // state from the app: {url, title, loading, back, fwd, progress}
  function native(s) {
    const first = !alive;
    alive = true;
    const before = st.url;
    st = Object.assign(st, s);
    if (st.url && /^https?:/i.test(st.url) && st.url !== before) { saved = st.url; try { localStorage.setItem(KEY, saved); } catch (e) { /* ignore */ } }
    if (first) { note(); if (shown && !st.url && saved) go(saved); }
    paint();
  }

  // ---------------------------------------------------------------- where the native view goes
  const rect = () => {
    if (!shown || !D.isOpen() || D.menuOpen() || document.hidden || document.querySelector('dialog[open]') || !st.url) return null;
    const r = view.getBoundingClientRect();
    const x = Math.max(0, r.left), y = Math.max(0, r.top), x2 = Math.min(window.innerWidth, r.right), y2 = Math.min(window.innerHeight, r.bottom);
    if (x2 - x < 8 || y2 - y < 8 || r.width < 8) return null;
    return { x: Math.round(x), y: Math.round(y), w: Math.round(x2 - x), h: Math.round(y2 - y) };
  };
  function sync(force) {
    const r = rect(), key = r ? [r.x, r.y, r.w, r.h].join() : 'hidden';
    if (force || key !== lastRect) { lastRect = key; send(r ? { op: 'frame', ...r } : { op: 'hide' }); }
  }
  function tick() { loop = 0; if (!shown || !NATIVE) return; sync(false); loop = requestAnimationFrame(tick); }
  function layout(on) {
    shown = on;
    if (!NATIVE) return;
    if (on) { if (!loop) loop = requestAnimationFrame(tick); } else { if (loop) { cancelAnimationFrame(loop); loop = 0; } sync(false); }
  }
  window.addEventListener('focus', () => { if (shown) sync(true); });

  // ---------------------------------------------------------------- hooks for the dock and the app menu
  D.browser = {
    el: () => root,
    layout,
    title: () => 'Browser',
    sub: () => (st.url ? st.title || st.url.replace(/^https?:\/\/(www\.)?/, '') : ''),
    focus: () => {
      if (!NATIVE) return;
      if (st.url) send({ op: 'focus' }); else { send({ op: 'focusui' }); requestAnimationFrame(() => url.focus()); }
    },
  };
  AH.browser = {
    native,
    // from the app's menu (works while the native view has the keyboard)
    menu(cmd) {
      if (cmd === 'toggle') D.toggleBrowser();
      else if (cmd === 'address') { if (!D.isVisible('browser')) D.show('browser'); send({ op: 'focusui' }); setTimeout(() => url.focus(), 30); }
      else if (!D.isVisible('browser')) return;
      else if (cmd === 'back') send({ op: 'back' });
      else if (cmd === 'forward') send({ op: 'forward' });
      else if (cmd === 'reload') send({ op: st.loading ? 'stop' : 'reload' });
    },
  };
  if (!NATIVE) document.addEventListener('keydown', (e) => { if (e.metaKey && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'b') { e.preventDefault(); D.toggleBrowser(); } });
  note();
  send({ op: 'state' });          // an app without browser support never answers: the note then says to reopen it
  if (NATIVE) setTimeout(() => { if (!alive) note(); }, 0);
})();
