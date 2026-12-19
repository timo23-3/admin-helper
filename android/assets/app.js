/* The phone's pages. All data comes from the native side through call(); nothing here touches the network. */
(() => {
  'use strict';
  const $ = (s) => document.querySelector(s);
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };

  // ---- icons (24 x 24 strokes), set on everything with data-ic
  const ICONS = {
    back: '<path d="M15 5l-7 7 7 7"/>', more: '<circle cx="12" cy="5" r="1.4"/><circle cx="12" cy="12" r="1.4"/><circle cx="12" cy="19" r="1.4"/>',
    plus: '<path d="M12 5v14M5 12h14"/>', up: '<path d="M12 19V5M6 11l6-6 6 6"/>',
    gear: '<circle cx="12" cy="12" r="3"/><path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.2 2.2M16.2 16.2l2.2 2.2M18.4 5.6l-2.2 2.2M7.8 16.2l-2.2 2.2"/>',
    chat: '<path d="M4 5h16v11H10l-5 4v-4H4z"/>', check: '<path d="M4 6l2 2 3-4M4 16l2 2 3-4M13 7h7M13 17h7"/>', note: '<path d="M6 3h9l4 4v14H6zM9 11h7M9 15h7"/>',
    pin: '<path d="M9 4h6l-1 6 3 3H7l3-3zM12 13v7"/>', pen: '<path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>', trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>',
    move: '<path d="M3 6h6l2 2h10v11H3zM10 13h6M13.5 10.5L16 13l-2.5 2.5"/>', restore: '<path d="M9 14L4 9l5-5M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/>',
    mic: '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v3"/>', scan: '<path d="M4 8V4h4M16 4h4v4M20 16v4h-4M8 20H4v-4M8 12h8"/>',
    camera: '<path d="M4 8h4l2-3h4l2 3h4v11H4z"/><circle cx="12" cy="13" r="3.5"/>', file: '<path d="M20 11l-8.5 8.5a5 5 0 0 1-7-7L13 4a3.4 3.4 0 0 1 4.8 4.8l-8.4 8.4a1.7 1.7 0 0 1-2.4-2.4L14.5 7.5"/>',
    clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7v5l3 2"/>', spark: '<path d="M12 4l2 6 6 2-6 2-2 6-2-6-6-2 6-2z"/>', copy: '<path d="M9 9h11v11H9zM5 15H4V4h11v1"/>',
  };
  const icon = (name) => { const s = el('span', 'ic'); s.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true">' + ICONS[name] + '</svg>'; return s; };
  for (const b of document.querySelectorAll('[data-ic]')) b.prepend(icon(b.dataset.ic));

  // ---- native bridge
  const pending = new Map();
  let seq = 0;
  const call = (name, args = {}) => new Promise((resolve, reject) => { pending.set(++seq, [resolve, reject]); window.Phone.call(seq, name, JSON.stringify(args)); });
  window.ahReply = (n, json) => {
    const p = pending.get(n), r = JSON.parse(json);
    pending.delete(n);
    if (!p) return;
    if ('ok' in r) p[0](r.ok); else p[1](Object.assign(new Error(r.error), r));
  };
  window.ahScanned = (link) => { if (S.view === 'pair') pair(link); else follow(link); };
  /** A code the Mac shows for one chat or note: open it here and offer what the phone is good for. */
  function follow(link) {
    const m = /^adminhelper:\/\/open\?(?:chat=(\w+)|note=(\w+))$/.exec(link);
    if (!m) return;
    if (m[1]) Ph.openChat({ id: m[1], title: ((S.list && [...S.list.chats, ...(S.list.deleted || [])]) || []).reduce((t, c) => c.id === m[1] ? c.title : t, '') });
    else Ph.openNote(m[2]);
    Ph.actions(m[1] ? 'Add to this chat' : 'Add to this note', Ph.inputs());
  }
  // ---- the phone's camera, files and speech: the section on the screen takes what comes back
  const to = (what, ...a) => { const v = Ph.views[S.view]; if (v && v[what]) v[what](...a); else if (what === 'picked') call('unpick', { key: a[0] }); };
  window.ahPicked = (key, name, size) => to('picked', key, name, size);
  window.ahHeard = (text) => to('heard', text);
  window.ahPickFailed = (t) => toast(t);
  window.ahEvent = (e) => { S.visible = e !== 'pause'; if (S.visible) refresh(); else for (const v of Object.values(Ph.views)) if (v.pause) v.pause(); };
  window.ahBack = () => {
    if (closeSheet()) return true;
    const v = Ph.views[S.view];
    return !!(v && v.back && v.back());
  };

  const S = { view: null, visible: true, items: [], map: {}, list: null, at: 0, online: null, why: '', settings: null, chat: null, data: null, timer: 0, run: 0 };

  // Every section registers itself in Ph.views: {fetch(run) → seconds until the next one (optional), draw(), back(), pause(), leave()}.
  const Ph = window.Ph = { $, el, icon, call, S, views: {}, tabs: ['list', 'todos', 'notes'] };
  const speak = () => { let lang = ''; try { lang = localStorage.getItem('ah.speech') || ''; } catch (e) { /* no storage */ } call('speak', { lang }); };
  Ph.speak = speak;
  Ph.inputs = () => [['camera', 'Take a photo', () => call('pick', { camera: true })], ['file', 'Choose photos or files', () => call('pick')], ['mic', 'Speak', speak]];
  /** Put dictated text where the cursor is. */
  Ph.insert = (box, text) => {
    const a = box.selectionStart, pre = box.value.slice(0, a), post = box.value.slice(box.selectionEnd);
    const t = (pre && !/\s$/.test(pre) ? ' ' : '') + text + (post && !/^\s/.test(post) ? ' ' : '');
    box.value = pre + t + post; box.setSelectionRange(a + t.length, a + t.length);
    box.dispatchEvent(new Event('input'));
  };
  function show(view) {
    closeSheet();
    const prev = Ph.views[S.view];
    if (prev && S.view !== view && prev.leave) prev.leave();
    S.view = view;
    for (const v of document.querySelectorAll('.view')) v.hidden = v.id !== view;
    $('#tabs').hidden = !Ph.tabs.includes(view);
    for (const b of document.querySelectorAll('#tabs button')) b.classList.toggle('on', b.dataset.tab === view);
  }
  /** Open a section: from the tab bar, or by name. */
  Ph.tab = (name) => {
    if (name === S.view) { const m = document.querySelector('#' + name + ' main'); if (m) m.scrollTo({ top: 0, behavior: 'smooth' }); return; }
    show(name); draw(); refresh();
  };
  for (const b of document.querySelectorAll('#tabs button')) b.onclick = () => Ph.tab(b.dataset.tab);
  /** Pull down at the top of a scrolling box to refresh, like the usual phone gesture. */
  Ph.pull = (box) => {
    const ind = el('div', 'ptr', ''); ind.hidden = true; box.parentNode.insertBefore(ind, box);
    let y0 = null, dy = 0, busy = false;
    box.addEventListener('touchstart', (e) => { y0 = box.scrollTop <= 0 && !busy ? e.touches[0].clientY : null; dy = 0; }, { passive: true });
    box.addEventListener('touchmove', (e) => {
      if (y0 === null) return;
      dy = e.touches[0].clientY - y0;
      if (dy <= 8 || box.scrollTop > 0) { ind.hidden = true; return; }
      ind.hidden = false; ind.textContent = dy > 80 ? 'Release to refresh' : 'Pull to refresh'; ind.style.opacity = Math.min(1, dy / 80);
    }, { passive: true });
    box.addEventListener('touchend', async () => {
      if (y0 === null) return;
      const go = dy > 80; y0 = null;
      if (!go) { ind.hidden = true; return; }
      busy = true; ind.textContent = 'Refreshing…'; ind.style.opacity = 1;
      try { await refresh(); } finally { busy = false; ind.hidden = true; }
    }, { passive: true });
  };
  Ph.online = (r) => online(r);
  Ph.toast = (t) => toast(t);
  Ph.clock = (ms) => clock(ms);
  Ph.chats = () => (S.list && S.list.chats) || [];
  Ph.show = show;
  Ph.refresh = () => refresh();

  // ---- sheet from the bottom edge: {form, close}. The back key and a tap beside it close it.
  let sheetNow = null;
  function closeSheet() { if (!sheetNow) return false; sheetNow.remove(); sheetNow = null; return true; }
  Ph.sheet = (title) => {
    closeSheet();
    const host = sheetNow = el('div'), scrim = el('div', 'scrim'), form = el('form');
    host.id = 'sheet'; scrim.onclick = closeSheet;
    form.onsubmit = (e) => e.preventDefault();
    if (title) form.append(el('h2', '', title));
    host.append(scrim, form); document.body.append(host);
    return { form, close: () => { if (sheetNow === host) closeSheet(); } };
  };
  /** A sheet of actions: [icon, label, fn, {bad, sure: 'text asked before it runs'}]. */
  Ph.actions = (title, list) => {
    const s = Ph.sheet(title);
    for (const [ic, label, fn, o = {}] of list) {
      const b = el('button', 'act' + (o.bad ? ' bad' : '')), t = el('span', '', label);
      b.type = 'button'; b.append(icon(ic), t);
      b.onclick = async () => {
        if (o.sure && b.dataset.sure !== '1') { b.dataset.sure = '1'; t.textContent = o.sure; return; }
        s.close();
        try { await fn(); } catch (e) { toast(e.message); }
      };
      s.form.append(b);
    }
  };

  let toastTimer;
  function toast(t) { const b = $('#toast'); b.textContent = t; b.hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => { b.hidden = true; }, 4500); }

  const clock = (ms) => {
    const d = new Date(ms), t = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    return d.toDateString() === new Date().toDateString() ? t : d.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' }) + ', ' + t;
  };
  const day = (ms) => {  // the same groups as on the Mac
    const a = new Date(ms), b = new Date(), d = new Date(ms);
    a.setHours(0, 0, 0, 0); b.setHours(0, 0, 0, 0);
    const n = Math.round((b - a) / 864e5);
    return n <= 0 ? 'Today' : n === 1 ? 'Yesterday' : n < 7 ? 'Previous 7 days' : n < 30 ? 'Previous 30 days' : d.toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });
  };

  // ---- pairing
  async function pair(link) {
    if (S.view !== 'pair') return;
    $('#pair-msg').textContent = 'Connecting…';
    try { await call('pair', { link }); $('#code').value = ''; $('#pair-msg').textContent = ''; Ph.tab('list'); } catch (e) {
      $('#pair-msg').textContent = e.offline ? 'Your Mac can’t be reached. Are both on the same Wi-Fi? Some guest, school and office networks keep devices apart.' : e.message;
    }
  }
  $('#scan').onclick = () => call('scan');
  $('#paste-go').onclick = () => pair($('#code').value);

  // ---- state
  async function local() {
    const s = await call('state');
    S.items = s.items; S.map = s.chats;
    if (S.chat && S.chat.local && S.map[S.chat.local]) Ph.landed(S.chat, S.map[S.chat.local]);  // it is on the Mac now
    S.link = s.link || S.link;  // a code scanned with the phone's own camera app
    return s.paired;
  }

  /** Hand over what is waiting here, then fetch what is on the screen. Runs again by itself while the app is open. */
  async function refresh() {
    clearTimeout(S.timer);
    const run = ++S.run;
    let next = 10000;
    try {
      if (!await local()) { S.data = null; show('pair'); return; }
      if (S.view === null || S.view === 'pair') show('list');
      draw();
      if (S.link) { const l = S.link; S.link = ''; follow(l); return; }  // opening it refreshes again
      if (S.items.some((i) => !i.error)) { try { await call('sync'); await local(); } catch (e) { if (e.gone) throw e; } }
      if (run !== S.run) return;
      const secs = await Ph.views[S.view].fetch(run);
      if (run !== S.run) return;
      if (secs) next = secs * 1000;
      draw();
    } catch (e) {
      if (e.gone) { S.data = null; show('pair'); $('#pair-msg').textContent = e.message; return; }
      if (run === S.run && S.view === 'chat' && /no such chat/.test(e.message)) { toast('This chat was deleted on the Mac'); S.run++; Ph.tab('list'); return; }
      if (run === S.run) toast(e.message);
    } finally {
      if (run === S.run && S.visible && S.view !== 'pair') S.timer = setTimeout(refresh, next);
    }
  }
  function online(r) { S.online = r.online; S.at = r.at || 0; S.why = r.why || ''; }
  function draw() { if (Ph.views[S.view]) Ph.views[S.view].draw(); }

  // ---- no connection: a red line in every section, a tap on it says what to check
  Ph.netText = (extra) => S.online === false ? 'Mac not reachable' + (S.at ? ' · as of ' + clock(S.at) : '') + (extra || '') + ' · Why?' : '';
  for (const n of document.querySelectorAll('.netline')) n.onclick = () => {
    const s = Ph.sheet('Your Mac can’t be reached');
    const ol = el('ol');
    for (const t of ['The phone and the Mac have to be on the same Wi-Fi. Guest, school and office networks often keep devices apart.',
      'The Mac has to be on and awake, with Admin Helper running.',
      'On the Mac, open Admin Helper → Settings → Phone. “This network” has to be allowed.']) ol.append(el('li', '', t));
    const b = el('button', 'primary', 'Try again'); b.type = 'button';
    b.onclick = () => { s.close(); refresh(); };
    s.form.append(ol);
    if (S.why) s.form.append(el('div', 'info', 'Detail: ' + S.why));
    s.form.append(b);
  };

  // ---- list
  Ph.usage = (box, u) => {
    box.textContent = '';
    for (const [k, name] of [['five_hour', '5-hour limit'], ['seven_day', 'Weekly limit']]) {
      const w = u && u[k];
      if (!w || !w.resets) continue;
      const over = w.resets * 1000 < Date.now(), used = over ? 0 : Math.min(100, Math.round((w.used || 0) * 100));
      const row = el('div', 'limit' + (used >= 100 ? ' full' : ''));
      row.append(el('span', '', name), el('span', 'num', used + ' %' + (over ? '' : ' · resets ' + clock(w.resets * 1000))));
      const bar = el('div', 'bar'), fill = el('i'); fill.style.width = used + '%'; bar.append(fill); row.append(bar);
      box.append(row);
    }
  };

  /** Change one chat on the Mac (title, pinned, category, deleted, model, effort). */
  Ph.edit = async (c, body) => { const r = await call('post', { path: '/v1/chats/' + c.id, body }); refresh(); return r; };
  Ph.rename = (c) => {
    const s = Ph.sheet('Rename chat'), i = el('input'), b = el('button', 'primary', 'Save');
    i.value = c.title || ''; i.maxLength = 120; b.type = 'submit';
    s.form.append(i, b);
    s.form.onsubmit = async (e) => {
      e.preventDefault();
      if (!i.value.trim()) return;
      b.disabled = true;
      try { await Ph.edit(c, { title: i.value.trim() }); s.close(); } catch (err) { b.disabled = false; toast(err.message); }
    };
    i.focus(); i.select();
  };
  /** What can be done with a chat; extra actions come first. */
  Ph.chatMenu = (c, extra = []) => {
    const leave = () => { if (S.view === 'chat') Ph.tab('list'); };
    Ph.actions(c.title || 'Chat', c.deleted ? [
      ['restore', 'Restore', () => Ph.edit(c, { deleted: false })],
      ['trash', 'Delete for good', async () => { await call('post', { path: '/v1/chats/' + c.id + '/delete' }); leave(); refresh(); }, { bad: true, sure: 'Really delete for good? Tap again' }],
    ] : c.kind === 'tracker' ? extra : [...extra,
      ['pin', c.pinned ? 'Unpin' : 'Pin to the top', () => Ph.edit(c, { pinned: !c.pinned })],
      ['pen', 'Rename', () => Ph.rename(c)],
      ['move', c.category === 'app' ? 'Move to Help' : 'Move to App improvements', () => Ph.edit(c, { category: c.category === 'app' ? 'help' : 'app' })],
      ['trash', 'Move to Deleted', async () => { await Ph.edit(c, { deleted: true }); leave(); }, { bad: true }]]);
  };

  // ---- Catch-up: the pinned chat that checks mail, WhatsApp and calendar and fills the to-do list
  function drawCatchup() {
    const box = $('#catchup'), t = Ph.chats().find((c) => c.kind === 'tracker');
    box.textContent = '';
    if (!S.list) return;
    const last = S.list.last_check, card = el('div', 'card'), b = el('button', 'body'), go = el('button', 'go', t && t.running ? 'Checking…' : 'Check now');
    b.append(icon('spark'), el('span', 'name', 'Catch-up'), el('span', 'sub', t && t.needs_ok ? 'Needs your OK on the Mac' : last ? 'Last check ' + clock(last * 1000) : 'Not checked yet'));
    b.onclick = () => { if (t) Ph.openChat(t); else toast('Tap “Check now” for the first check'); };
    go.disabled = !!(t && t.running) || S.online === false;
    go.onclick = async () => {
      go.disabled = true; go.textContent = 'Checking…';
      try { await call('post', { path: '/v1/tracker/check' }); toast('Checking your mail, WhatsApp and calendar'); } catch (e) { toast(e.message); }
      refresh();
    };
    card.append(b, go); box.append(card);
  }

  // ---- chat list
  const FOLDS = (() => { try { return JSON.parse(localStorage.getItem('ah.chat.folds')) || {}; } catch (e) { return {}; } })();
  function drawList() {
    $('#net').textContent = Ph.netText();
    const main = $('#chats'), y = main.scrollTop;
    drawCatchup();
    Ph.usage($('#usage'), S.list && S.list.usage);
    const q = $('#find').value.trim().toLowerCase(), hit = (c) => !q || (c.title || '').toLowerCase().includes(q);
    const all = Ph.chats(), chats = all.filter((c) => c.kind !== 'tracker' && hit(c)), gone = ((S.list && S.list.deleted) || []).filter(hit).sort((a, b) => b.deleted - a.deleted);
    const box = $('#chat-list');
    box.textContent = '';
    const groups = new Map();
    const put = (g, node) => { if (!groups.has(g)) groups.set(g, []); groups.get(g).push(node); };
    const here = new Map();  // chats with messages still on this phone
    for (const i of S.items) {
      const k = i.chat || S.map[i.local] || i.local;
      if (!here.has(k)) here.set(k, { id: i.chat || S.map[i.local], local: i.local, title: i.title, n: 0, error: null });
      const h = here.get(k); h.n++; h.error = h.error || i.error;
    }
    const entry = (c, sub, cls) => {
      const r = el('div', 'item' + (cls ? ' ' + cls : '')), b = el('button', 'body');
      b.append(el('span', 'name', c.title || 'New chat'));
      if (sub) b.append(el('span', 'sub', sub));
      b.onclick = () => Ph.openChat(c);
      r.append(b);
      if (c.id && c.updated) {
        const m = el('button', 'icon'); m.append(icon('more')); m.setAttribute('aria-label', 'Options for ' + (c.title || 'chat'));
        m.onclick = () => Ph.chatMenu(c);
        r.oncontextmenu = (e) => { e.preventDefault(); Ph.chatMenu(c); };  // long press
        r.append(m);
      }
      return r;
    };
    const state = (c) => entry(c, c.needs_ok ? 'Needs your OK on the Mac' : c.running ? 'Working…' : c.scheduled && !c.deleted ? 'Scheduled · ' + clock(c.scheduled * 1000) : '', c.running ? 'busy' : '');
    const W = 'Waiting for credits';
    for (const [k, h] of here) {
      const c = all.find((x) => x.id === k) || { id: h.id, local: h.id ? undefined : h.local, title: h.title };
      if (hit(c)) put(W, entry(c, h.error ? 'Not sent: ' + h.error : 'Saved on this phone · sent on the same Wi-Fi as your Mac', h.error ? 'bad' : ''));
    }
    const rest = chats.filter((c) => !here.has(c.id));
    for (const c of rest.filter((x) => x.waiting).sort((a, b) => a.scheduled - b.scheduled))
      put(W, entry(c, c.waiting === 'away' ? 'Claude is signed out or offline on the Mac · keeps trying' : c.scheduled * 1000 > Date.now() ? 'Runs when the limit resets, ' + clock(c.scheduled * 1000) : 'Next in line'));
    const idle = rest.filter((c) => !c.waiting);
    for (const c of idle.filter((x) => x.pinned)) put('Pinned', state(c));
    for (const c of idle.filter((x) => !x.pinned && x.category !== 'app')) put(day(c.updated * 1000), state(c));
    for (const [g, nodes] of groups) box.append(el('h3', '', g), ...nodes);
    const fold = (key, label, list, extra) => {
      if (!list.length) return;
      const open = !!q || !!FOLDS[key], h = el('button', 'tgroup' + (open ? ' open' : ''));
      h.append(el('span', 'chev', '›'), el('span', '', label), el('span', 'n', String(list.length)));
      h.onclick = () => { FOLDS[key] = !FOLDS[key]; try { localStorage.setItem('ah.chat.folds', JSON.stringify(FOLDS)); } catch (e) { /* no storage */ } drawList(); };
      box.append(h);
      if (open) box.append(...list.map(state), ...(extra ? [extra] : []));
    };
    fold('app', 'App improvements', idle.filter((x) => !x.pinned && x.category === 'app'));
    const empty = el('button', 'danger-text', 'Empty Deleted');
    empty.onclick = () => Ph.actions('Deleted', [['trash', 'Delete all ' + gone.length + ' chats for good', async () => {
      for (const c of gone) await call('post', { path: '/v1/chats/' + c.id + '/delete' });
      refresh();
    }, { bad: true, sure: 'Really delete them all? Tap again' }]]);
    fold('deleted', 'Deleted', gone, q ? null : empty);
    if (!box.childElementCount) box.append(el('p', 'empty', q ? 'No chats match.' : S.list ? 'No chats yet.' : S.online === false ? 'Your Mac can’t be reached. You can already write: it is saved here and sent later.' : 'Loading…'));
    main.scrollTop = y;
  }
  $('#find').oninput = drawList;
  $('#scan-add').onclick = () => call('scan');
  $('#gear').onclick = () => Ph.tab('settings');
  Ph.views.list = {
    async fetch(run) {
      const r = await call('get', { path: '/v1/chats' });
      if (run !== S.run) return 0;
      online(r);
      if (r.data) S.list = r.data;
      return r.online && r.data.chats.some((c) => c.running) ? 4 : 0;
    },
    draw: drawList,
  };
  Ph.pull($('#chats'));
})();
