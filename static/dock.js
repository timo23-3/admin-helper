// The window area on the right: one or two windows, each showing the to-do list or a terminal.
// This file owns the layout (which windows, sizes, full screen, picker); todo.js and term.js fill the windows.
//
// A view is 'todo', 'notes' (notes.js), 'browser' (browser.js, a native web view laid over the window) or 't:<terminal id>'.
// Providers (D.todo, D.notes, D.browser, D.term) implement:
//   el(view) → element to show    layout(view, visible, full)    title(view) / sub(view) / icon
// State is kept in localStorage 'ah.dock'. Closing a window never ends what runs in it.
(() => {
  'use strict';
  const AH = window.AH;
  if (!AH) return;
  const $ = (s) => document.querySelector(s);
  const app = $('#app'), dock = $('#dock'), box = $('#dock-panes'), park = $('#dock-park'), grip = $('#dock-grip');
  const el = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; };
  const svg = (p) => '<svg viewBox="0 0 24 24">' + p + '</svg>';
  const IC = {
    todo: svg('<path d="M4 6.5l1.8 1.8L9 5M4 12.5l1.8 1.8L9 11M4 18.5l1.8 1.8L9 17M12 7h8M12 13h8M12 19h8"/>'),
    term: svg('<rect x="3" y="4" width="18" height="16" rx="3"/><path d="M7 9.5l3 2.5-3 2.5M12.5 15H16"/>'),
    notes: svg('<path d="M6 3h9l4 4v14H6zM14 3v5h5M9 12h7M9 16h7"/>'),
    browser: svg('<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.6 2.7 3.9 5.7 3.9 9s-1.3 6.3-3.9 9c-2.6-2.7-3.9-5.7-3.9-9S9.4 5.7 12 3z"/>'),
    plus: svg('<path d="M12 5v14M5 12h14"/>'),
    chev: svg('<path d="M7 10l5 5 5-5"/>'),
    close: svg('<path d="M6 6l12 12M18 6L6 18"/>'),
    grow: svg('<path d="M14 4h6v6M10 20H4v-6M20 4l-7 7M4 20l7-7"/>'),
    shrink: svg('<path d="M20 10h-6V4M4 14h6v6M14 10l7-7M10 14l-7 7"/>'),
    trash: svg('<path d="M4 7h16M9 7V4.5h6V7M6 7l1 13h10l1-13M10 11v5M14 11v5"/>'),
    second: svg('<rect x="3" y="4" width="18" height="16" rx="3"/><path d="M12 8.5v7M8.5 12h7"/>'),
    cols: svg('<rect x="3" y="4" width="18" height="16" rx="3"/><path d="M12 4v16"/>'),
    rows: svg('<rect x="3" y="4" width="18" height="16" rx="3"/><path d="M3 12h18"/>'),
    check: svg('<path d="M5 12.5l4.5 4.5L19 7.5"/>'),
  };
  const DEF = { todo: 360, notes: 400, term: 520, browser: 560, row: 900 };   // default widths: to-do only, with a terminal, side by side
  const MIN_W = 280, CHAT_MIN = 380, MIN_PANE = { col: 110, row: 160 };

  const S = Object.assign({
    panes: [], solo: null, full: false, fullOf: {}, split: {}, dir: {}, w: {}, lastTerms: [],
  }, load());
  function load() {
    let s = null;
    try { s = JSON.parse(localStorage.getItem('ah.dock')); } catch (e) { /* damaged: start fresh */ }
    if (s && Array.isArray(s.panes)) {
      for (const k of ['fullOf', 'split', 'dir', 'w']) if (!s[k] || typeof s[k] !== 'object') s[k] = {};
      if (!Array.isArray(s.lastTerms)) s.lastTerms = [];
      for (const k of ['split', 'w']) for (const x in s[k]) if (!(s[k][x] > 0 && isFinite(s[k][x]))) delete s[k][x];
      s.panes = [...new Set(s.panes.filter((v) => v === 'todo' || v === 'notes' || v === 'browser' || /^t:\w+$/.test(v)))].slice(0, 2);
      return s;
    }
    // before the terminal existed the to-do panel kept its own state
    const open = localStorage.getItem('todoOpen') === '1', full = localStorage.getItem('todoFull') === '1';
    return { panes: open ? ['todo'] : [], full: open && full, fullOf: { todo: full } };
  }
  function save() {
    const keep = (v) => !/^t:new/.test(v);
    localStorage.setItem('ah.dock', JSON.stringify({ ...S, panes: S.panes.filter(keep), lastTerms: S.lastTerms.filter(keep) }));
  }

  const D = { S, IC, todo: null, notes: null, term: null, browser: null };
  const isTerm = (v) => /^t:/.test(v);
  const kind = (v) => (v === 'todo' || v === 'notes' || v === 'browser' ? v : 'term');
  const prov = (v) => D[kind(v)];
  const narrow = () => window.innerWidth <= 1100;
  const tiny = () => window.innerWidth <= 560;
  const visible = () => (S.solo != null && S.panes.length === 2 ? [S.panes[S.solo]] : S.panes.slice());
  const isVisible = (v) => visible().includes(v);
  const mode = () => (S.full ? 'full' : 'side');
  const dir = () => (tiny() ? 'col' : S.dir[mode()] || (S.full ? 'row' : 'col'));
  const wkey = () => (visible().length === 2 && dir() === 'row' ? 'row' : visible().some(isTerm) ? 'term' : visible().includes('browser') ? 'browser' : visible().includes('notes') ? 'notes' : 'todo');
  const terms = () => S.panes.filter(isTerm);

  // ---------------------------------------------------------------- windows
  const slots = [0, 1].map((i) => {
    const p = el('section', 'dk-pane'), bar = el('div', 'dk-bar'), body = el('div', 'dk-body');
    p.append(bar, body);
    return { i, p, bar, body, view: null };
  });
  const divider = el('div', 'dk-split');
  divider.tabIndex = 0;
  divider.setAttribute('role', 'separator');
  divider.title = 'Drag to resize · double-click: equal size';
  box.append(slots[0].p, divider, slots[1].p);

  function btn(icon, title, fn, cls) {
    const b = el('button', 'icon-btn' + (cls ? ' ' + cls : ''), IC[icon]);
    b.title = title; b.setAttribute('aria-label', title);
    b.onclick = (e) => { e.stopPropagation(); fn(b); };
    return b;
  }

  function layout() {
    const vis = visible(), open = S.panes.length > 0, both = vis.length === 2;
    closeMenu();
    app.classList.toggle('dock-open', open);
    app.classList.toggle('dock-full', open && S.full);
    dock.inert = !open;
    setWidth(S.w[wkey()] || DEF[wkey()]);
    if (open) {      // when closing, the content stays for the slide-out
      box.classList.toggle('dk-row', dir() === 'row');
      divider.hidden = !both;
      divider.setAttribute('aria-orientation', dir() === 'row' ? 'vertical' : 'horizontal');
      applySplit();
      slots.forEach((s) => {
        const v = S.panes[s.i];
        s.p.hidden = !v || !vis.includes(v);
        s.view = v || null;
        if (!v) return;
        const c = prov(v).el(v);
        if (s.body.firstChild !== c || s.body.childNodes.length !== 1) {
          const tops = [...c.querySelectorAll('#tp-list')].map((x) => [x, x.scrollTop]);   // moving an element resets its scroll position
          park.append(...s.body.childNodes);      // views not shown wait there, still part of the page
          s.body.append(c);
          tops.forEach(([x, t]) => { x.scrollTop = t; });
        }
        bar(s);
      });
    }
    $('#todo-btn').classList.toggle('on', isVisible('todo'));
    $('#term-btn').classList.toggle('on', vis.some(isTerm));
    $('#browser-btn').classList.toggle('on', isVisible('browser'));
    $('#notes-btn').classList.toggle('on', isVisible('notes'));
    D.todo.layout(isVisible('todo'), open && S.full);
    D.browser.layout(isVisible('browser'), open && S.full);
    D.notes.layout(isVisible('notes'));
    D.term.layout(vis.filter(isTerm));
    save();
    tight();
  }

  function bar(s) {
    const v = s.view, two = S.panes.length === 2, shown = visible().length;
    const pick = el('button', 'dk-pick');
    pick.title = 'Choose what this window shows';
    pick.setAttribute('aria-haspopup', 'menu');
    pick.append(el('span', 'dk-ic', IC[kind(v)]), el('span', 'dk-title'), el('span', 'dk-sub'), el('span', 'dk-chev', IC.chev));
    pick.onclick = (e) => { e.stopPropagation(); openMenu(s, pick, false); };
    const bs = el('div', 'dk-btns');
    if (!two) bs.append(btn('second', 'Open a second window', (b) => openMenu(s, b, true)));
    else if (shown === 1) bs.append(btn(dir() === 'row' ? 'cols' : 'rows', 'Show both windows', () => { S.solo = null; layout(); }));
    else if (s.i === 0 && !tiny()) {
      const row = dir() === 'row';
      bs.append(btn(row ? 'rows' : 'cols', row ? 'Put the windows above each other' : 'Put the windows side by side', () => { S.dir[mode()] = row ? 'col' : 'row'; layout(); }));
    }
    if (isTerm(v)) bs.append(btn('trash', 'End this terminal', () => D.term.end(v)));
    if (!S.full) bs.append(btn('grow', 'Full screen', () => setFull(true, s.i)));
    else {
      if (shown === 2) bs.append(btn('grow', 'Only this window', () => { S.solo = s.i; layout(); focusView(v); }));
      bs.append(btn('shrink', 'Back to the side (Esc)', () => { setFull(false); focusView(v); }));
    }
    bs.append(btn('close', v === 'todo' ? 'Close (⌘J)' : v === 'browser' ? 'Close (⌘B) · the page stays loaded' : v === 'notes' ? 'Close · notes are saved as you type' : 'Close window (⌘T) · the terminal keeps running', () => hide(v), 'dk-x'));
    s.bar.replaceChildren(pick, bs);
    s.bar.ondblclick = (e) => { if (!e.target.closest('button')) setFull(!S.full, s.i); };
    text(s);
  }
  function text(s) {
    const v = s.view, p = v && prov(v), t = s.bar.querySelector('.dk-title');
    if (!t) return;
    const title = p.title(v), sub = p.sub(v), x = s.bar.querySelector('.dk-sub');
    if (t.textContent !== title) t.textContent = title;
    if (x.textContent !== sub) { x.textContent = sub; x.title = sub; }
    s.p.setAttribute('aria-label', title);
  }
  // titles only (a command started, the folder changed, a to-do was ticked)
  function update() {
    slots.forEach((s) => { if (s.view && S.panes.includes(s.view)) text(s); });
    const busy = D.term.busy().filter((v) => !isVisible(v)).length;
    $('#term-dot').hidden = !busy;
    $('#term-btn').title = 'Terminal (⌘T)' + (busy ? ' · a command is running' : '');
  }

  // ---------------------------------------------------------------- what is shown
  function add(v) {
    const i = S.panes.indexOf(v);
    if (i >= 0) { if (S.solo != null) S.solo = i; return; }
    if (!S.panes.length) { S.full = !!S.fullOf[kind(v)]; S.solo = null; }
    if (S.panes.length < 2) { if (v === 'todo') S.panes.unshift(v); else S.panes.push(v); S.solo = null; return; }
    if (S.solo == null) {       // two windows: replace the terminal that was not used last (to-do and browser stay)
      const keep = S.panes.includes('todo') ? 'todo' : S.panes.includes('notes') ? 'notes' : S.panes.includes('browser') ? 'browser' : D.term.recent(S.panes);
      S.lastTerms = terms();
      S.panes[S.panes[0] === keep ? 1 : 0] = v;
    } else S.panes[S.solo] = v;
  }
  function show(v) { add(v); layout(); }
  function hide(...vs) {
    const had = dock.contains(document.activeElement), t = terms();
    if (vs.some(isTerm)) S.lastTerms = t;
    const left = S.panes.filter((v) => !vs.includes(v));
    if (!left.length && S.panes.length) { S.fullOf[kind(S.panes[S.solo || 0])] = S.full; S.full = false; }
    S.panes = left; S.solo = null;
    layout();
    if (had) { if (S.full && S.panes[0]) focusView(S.panes[0]); else $('#input').focus(); }
  }
  function setFull(on, i) {
    S.full = on;
    S.solo = on && i != null && S.panes.length === 2 ? i : null;
    S.panes.forEach((v) => { if (isVisible(v)) S.fullOf[kind(v)] = on; });
    layout();
    if (on && i != null) focusView(S.panes[i]);
  }
  const focusView = (v) => { if (v && v !== 'todo' && isVisible(v)) prov(v).focus(v); };
  function swapIn(s, v) {      // choose a view for a window; if the other window shows it, they trade places
    const o = 1 - s.i;
    if (S.panes[o] === v) S.panes.reverse();
    else { if (isTerm(s.view)) S.lastTerms = terms(); S.panes[s.i] = v; }
    layout();
    focusView(v);
  }
  // after opening a chat from here: make it visible
  function leave() {
    if (S.full) setFull(false);
    if (narrow() && S.panes.length) hide(...S.panes);
  }
  function toggleTodo() { if (isVisible('todo')) hide('todo'); else show('todo'); }
  function toggleNotes() { if (isVisible('notes')) hide('notes'); else { show('notes'); focusView('notes'); } }
  function toggleBrowser() { if (isVisible('browser')) hide('browser'); else { show('browser'); focusView('browser'); } }
  async function toggleTerm(key) {
    const vis = visible().filter(isTerm);
    if (vis.length) {
      const inTerm = document.activeElement && document.activeElement.closest('.term');
      if (key && !inTerm) return focusView(D.term.recent(vis));
      return hide(...(S.solo != null ? vis : terms()));
    }
    await D.term.ready();
    const hid = terms().filter(D.term.exists);
    let want = hid.length ? [D.term.recent(hid)] : S.lastTerms.filter(D.term.exists).slice(0, 2 - S.panes.length || 1);
    if (!want.length) want = D.term.all().slice(0, 1);
    if (!want.length) return D.term.create(null, show);
    want.forEach(add);
    layout();
    focusView(D.term.recent(want));
  }
  function remove(v) { S.lastTerms = S.lastTerms.filter((x) => x !== v); if (S.panes.includes(v)) { const l = S.lastTerms; hide(v); S.lastTerms = l; save(); } }
  function rename(a, b) { S.panes = S.panes.map((v) => (v === a ? b : v)); S.lastTerms = S.lastTerms.map((v) => (v === a ? b : v)); slots.forEach((s) => { if (s.view === a) { s.view = b; bar(s); } }); save(); }

  // ---------------------------------------------------------------- picker
  let menu = null;
  function closeMenu() { if (menu) { menu.from.removeAttribute('aria-expanded'); menu.m.remove(); menu = null; } }
  async function openMenu(s, from, second) {
    if (menu && menu.from === from) return closeMenu();
    closeMenu();
    const m = el('div', 'dk-menu' + (second ? ' right' : ''));
    m.setAttribute('role', 'menu');
    menu = { m, from };
    from.setAttribute('aria-expanded', 'true');
    s.p.append(m);
    const pick = (v) => { if (second) { show(v); focusView(v); } else if (v === s.view) { closeMenu(); focusView(v); } else swapIn(s, v); };
    const fill = () => {
      if (second) m.replaceChildren(el('div', 'dk-m-head', 'Second window')); else m.replaceChildren();
      for (const v of ['todo', 'notes', 'browser', ...D.term.all()]) {
        if (second && S.panes.includes(v)) continue;
        const p = prov(v), r = el('div', 'dk-m-row'), b = el('button', 'dk-m-item', IC[kind(v)]);
        b.setAttribute('role', 'menuitem');
        const t = el('span', 'dk-m-t');
        t.append(Object.assign(el('span'), { textContent: p.title(v) }), Object.assign(el('small'), { textContent: p.sub(v) }));
        b.append(t);
        if (!second && v === s.view) b.append(el('span', 'dk-m-on', IC.check));
        else if (S.panes.includes(v)) b.append(Object.assign(el('small', 'dk-m-other'), { textContent: 'other window' }));
        b.onclick = () => pick(v);
        r.append(b);
        if (isTerm(v)) r.append(btn('trash', 'End this terminal', async () => { if (await D.term.end(v) && menu && menu.m === m) fill(); }, 'dk-m-end'));
        m.append(r);
      }
      const n = el('button', 'dk-m-item new', IC.plus + '<span class="dk-m-t"><span>New terminal</span></span>');
      n.setAttribute('role', 'menuitem');
      n.onclick = () => { const i = s.i; closeMenu(); D.term.create(s.view, second ? show : (v) => swapIn(slots[i], v)); };
      m.append(n);
    };
    fill();
    const first = m.querySelector('.dk-m-item');
    first.focus({ preventScroll: true });
    await D.term.refresh();
    if (menu && menu.m === m) { const k = [...m.querySelectorAll('.dk-m-item')].indexOf(document.activeElement); fill(); (m.querySelectorAll('.dk-m-item')[k] || m.querySelector('.dk-m-item')).focus({ preventScroll: true }); }
  }
  document.addEventListener('pointerdown', (e) => { if (menu && !menu.m.contains(e.target) && !menu.from.contains(e.target)) closeMenu(); }, true);
  dock.addEventListener('keydown', (e) => {
    if (!menu) return;
    const items = [...menu.m.querySelectorAll('.dk-m-item')], i = items.indexOf(document.activeElement);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); items[(i + (e.key === 'ArrowDown' ? 1 : items.length - 1) + (i < 0 && e.key === 'ArrowUp' ? 1 : 0)) % items.length].focus(); }
    else if (e.key === 'Tab') closeMenu();
  });

  // ---------------------------------------------------------------- sizes
  const sideW = () => (app.classList.contains('side-closed') ? 0 : $('#sidebar').offsetWidth);
  const maxW = () => (tiny() ? window.innerWidth : narrow() ? window.innerWidth - 48 : Math.max(MIN_W, window.innerWidth - sideW() - CHAT_MIN));
  function setWidth(w) { dock.style.setProperty('--dock-w', Math.round(w) + 'px'); }   // style: clamped again in dock.css
  function applySplit() {
    const r = S.split[dir()] || 0.5, both = visible().length === 2;
    slots[0].p.style.flex = (both ? r : 1) + ' 1 0px';
    slots[1].p.style.flex = (both ? 1 - r : 1) + ' 1 0px';
    divider.setAttribute('aria-valuenow', Math.round(r * 100));
  }
  function resizeW(w) { S.w[wkey()] = Math.max(Math.min(MIN_W, maxW()), Math.min(maxW(), w)); setWidth(S.w[wkey()]); }
  function resizeSplit(px) {
    const d = dir(), total = (d === 'row' ? box.clientWidth : box.clientHeight) - 1, min = Math.min(MIN_PANE[d], total / 2);
    S.split[d] = Math.max(min, Math.min(total - min, px)) / total;
    applySplit();
  }
  function drag(h, start) {
    h.addEventListener('pointerdown', (e) => {
      if (e.button) return;
      e.preventDefault();
      const move = start(e), cls = h === grip || dir() === 'row' ? 'dk-drag-x' : 'dk-drag-y';
      h.setPointerCapture(e.pointerId);
      document.documentElement.classList.add(cls);
      const end = () => {
        document.documentElement.classList.remove(cls);
        h.removeEventListener('pointermove', move); h.removeEventListener('pointerup', end); h.removeEventListener('lostpointercapture', end);
        save();
      };
      h.addEventListener('pointermove', move); h.addEventListener('pointerup', end); h.addEventListener('lostpointercapture', end);
    });
  }
  drag(grip, (e) => { const off = e.clientX - dock.getBoundingClientRect().left; return (m) => resizeW(window.innerWidth - m.clientX + off); });
  drag(divider, (e) => {
    const a = divider.getBoundingClientRect(), off = dir() === 'row' ? e.clientX - a.left : e.clientY - a.top;
    return (m) => { const b = box.getBoundingClientRect(); resizeSplit(dir() === 'row' ? m.clientX - b.left - off : m.clientY - b.top - off); };
  });
  grip.ondblclick = () => { delete S.w[wkey()]; setWidth(DEF[wkey()]); save(); };
  divider.ondblclick = () => { delete S.split[dir()]; applySplit(); save(); };
  grip.addEventListener('keydown', (e) => {
    const k = { ArrowLeft: 24, ArrowRight: -24 }[e.key];
    if (k && !e.metaKey) { e.preventDefault(); resizeW(dock.offsetWidth + k); save(); }
  });
  divider.addEventListener('keydown', (e) => {
    const row = dir() === 'row', k = { [row ? 'ArrowLeft' : 'ArrowUp']: -24, [row ? 'ArrowRight' : 'ArrowDown']: 24 }[e.key];
    if (k && !e.metaKey) { e.preventDefault(); resizeSplit((row ? slots[0].p.offsetWidth : slots[0].p.offsetHeight) + k); save(); }
  });
  // little room in the top bar: buttons show only their icons
  const tight = () => app.classList.toggle('tight', !app.classList.contains('dock-full') && $('#main').clientWidth < 600);
  new ResizeObserver(tight).observe($('#main'));
  let wasTiny = tiny();
  window.addEventListener('resize', () => { if (wasTiny !== tiny()) { wasTiny = tiny(); layout(); } });

  // ---------------------------------------------------------------- keys and buttons
  $('#todo-btn').onclick = toggleTodo;
  $('#term-btn').onclick = () => toggleTerm(false);
  $('#browser-btn').onclick = toggleBrowser;
  $('#notes-btn').onclick = toggleNotes;
  document.addEventListener('keydown', (e) => {
    if (e.repeat || e.altKey || e.shiftKey || document.querySelector('dialog[open]')) return;
    const k = e.key.toLowerCase();
    if ((e.metaKey || e.ctrlKey) && k === 'j') { e.preventDefault(); toggleTodo(); }
    else if (e.metaKey && !e.ctrlKey && k === 't') { e.preventDefault(); toggleTerm(true); }
  });
  // Esc, seen before anything else handles it (todo.js closes an open item with it): menu → full screen → overlay.
  // In a terminal or a text field Esc belongs to that.
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || document.querySelector('dialog[open]')) return;
    if (menu) { const f = menu.from; closeMenu(); f.focus(); e.stopPropagation(); e.preventDefault(); return; }
    if (!S.panes.length || /INPUT|TEXTAREA|SELECT/.test((document.activeElement || {}).tagName || '')) return;
    if (D.todo.editing() || !$('#sched-menu').hidden || !$('#model-menu').hidden) return;
    if (S.full) setFull(false);
    else if (narrow()) hide(...S.panes);
  }, true);
  // a chat opened from the sidebar must be visible
  $('#sidebar').addEventListener('click', (e) => {
    const c = e.target.closest('.chat-item');
    if (S.full && (e.target.closest('#new-chat, #catchup') || (c && !e.target.closest('button, input')))) setFull(false);
  });
  $('#top-new').addEventListener('click', () => { if (S.full) setFull(false); });
  document.addEventListener('keydown', (e) => { if (S.full && (e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === 'o') setFull(false); });

  // called by term.js once everything is loaded
  function start() {
    const q = new URLSearchParams(location.search);
    if (q.has('snapshot')) S.panes = S.panes.filter((v) => v === 'todo');
    if (q.has('todo') && !S.panes.includes('todo')) S.panes = ['todo'];
    if (q.has('browser') && !S.panes.includes('browser')) S.panes = ['browser'];
    if (q.has('full')) S.full = true;
    if (narrow() && !q.has('todo') && S.panes.length) {     // an overlay would hide the chat right at the start
      if (terms().length) S.lastTerms = terms();
      S.panes = [];
    }
    if (!S.panes.length) S.full = false;
    if (S.solo != null && (S.panes.length < 2 || !S.full)) S.solo = null;
    dock.classList.add('still');
    layout();
    update();
    requestAnimationFrame(() => requestAnimationFrame(() => dock.classList.remove('still')));
  }
  // the native browser view lies over the page, so it must give way while a menu of the dock is open
  Object.assign(D, { show, hide, remove, rename, setFull, leave, update, layout, start, isVisible, isFull: () => S.full, focusView, toggleBrowser, toggleNotes, menuOpen: () => !!menu, isOpen: () => S.panes.length > 0 });
  AH.dock = D;
})();
