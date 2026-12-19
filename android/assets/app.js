/* The phone's pages. All data comes from the native side through call(); nothing here touches the network. */
(() => {
  'use strict';
  const $ = (s) => document.querySelector(s);
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };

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
  window.ahScanned = (link) => pair(link);
  window.ahEvent = (e) => { S.visible = e !== 'pause'; if (S.visible) refresh(); else for (const v of Object.values(Ph.views)) if (v.pause) v.pause(); };
  window.ahBack = () => {
    const v = Ph.views[S.view];
    if (v && v.back && v.back()) return true;
    if (S.view !== 'chat') return false;
    showList(); return true;
  };

  const S = { view: null, visible: true, items: [], map: {}, list: null, at: 0, online: null, chat: null, data: null, drafts: {}, timer: 0, run: 0 };

  // The other sections (to-dos.js, notes.js) register themselves in Ph.views: {fetch(run), draw(), back(), pause(), leave()}.
  const Ph = window.Ph = { $, el, call, S, views: {}, tabs: ['list', 'todos', 'notes'] };
  function show(view) {
    const prev = Ph.views[S.view];
    if (prev && S.view !== view && prev.leave) prev.leave();
    S.view = view;
    for (const v of ['pair', 'list', 'chat', 'todos', 'notes']) $('#' + v).hidden = v !== view;
    $('#tabs').hidden = !Ph.tabs.includes(view);
    for (const b of document.querySelectorAll('#tabs button')) b.classList.toggle('on', b.dataset.tab === view);
  }
  /** Switch between the three main sections from the tab bar. */
  Ph.tab = (name) => {
    if (name === S.view) { const m = document.querySelector('#' + name + ' main'); if (m) m.scrollTo({ top: 0, behavior: 'smooth' }); return; }
    keepDraft(); S.chat = null; S.data = null; $('#menu-box').hidden = true;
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
  Ph.openChat = (c) => { Ph.tab('list'); openChat(c); };
  Ph.refresh = () => refresh();

  let toastTimer;
  function toast(t) { const b = $('#toast'); b.textContent = t; b.hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => { b.hidden = true; }, 4500); }

  const clock = (ms) => {
    const d = new Date(ms), t = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    return d.toDateString() === new Date().toDateString() ? t : d.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' }) + ', ' + t;
  };
  const day = (ms) => {
    const a = new Date(ms), b = new Date();
    a.setHours(0, 0, 0, 0); b.setHours(0, 0, 0, 0);
    const n = Math.round((b - a) / 864e5);
    return n <= 0 ? 'Today' : n === 1 ? 'Yesterday' : n < 7 ? 'This week' : 'Earlier';
  };

  // ---- pairing
  async function pair(link) {
    if (S.view !== 'pair') return;
    $('#pair-msg').textContent = 'Connecting…';
    try { await call('pair', { link }); $('#code').value = ''; $('#pair-msg').textContent = ''; showList(); } catch (e) {
      $('#pair-msg').textContent = e.offline ? 'Your Mac can’t be reached. Are both on the same Wi-Fi? Some guest, school and office networks keep devices apart.' : e.message;
    }
  }
  $('#scan').onclick = () => call('scan');
  $('#paste-go').onclick = () => pair($('#code').value);
  $('#menu').onclick = () => { $('#menu-box').hidden = !$('#menu-box').hidden; };
  $('#unpair').onclick = async () => {
    $('#menu-box').hidden = true;
    if ($('#unpair').dataset.sure !== '1') { $('#unpair').dataset.sure = '1'; $('#unpair').textContent = 'Really disconnect? Tap again'; $('#menu-box').hidden = false; return; }
    await call('unpair'); S.list = null; refresh();
  };

  // ---- state
  async function local() {
    const s = await call('state');
    S.items = s.items; S.map = s.chats;
    if (S.chat && S.chat.local && S.map[S.chat.local]) S.chat = { id: S.map[S.chat.local], title: S.chat.title };  // it is on the Mac now
    return s.paired;
  }
  const mine = () => S.items.filter((i) => S.chat && (S.chat.id ? i.chat === S.chat.id || (i.local && S.map[i.local] === S.chat.id) : i.local === S.chat.local));

  /** Hand over what is waiting here, then fetch what is on the screen. Runs again by itself while the app is open. */
  async function refresh() {
    clearTimeout(S.timer);
    const run = ++S.run;
    let next = 10000;
    try {
      if (!await local()) { S.data = null; show('pair'); return; }
      if (S.view === null || S.view === 'pair') show('list');
      draw();
      if (S.items.some((i) => !i.error)) { try { await call('sync'); await local(); } catch (e) { if (e.gone) throw e; } }
      if (run !== S.run) return;
      if (S.view === 'chat') {
        const id = S.chat.id;
        if (id) {
          const r = await call('get', { path: '/v1/chats/' + id });
          if (run !== S.run || S.view !== 'chat' || S.chat.id !== id) return;
          online(r);
          if (r.data) { S.data = r.data; if (r.online && (r.data.running || r.data.scheduled.length)) next = r.data.running ? 2000 : 5000; }
        } else online({ online: false });
      } else if (Ph.views[S.view]) {
        await Ph.views[S.view].fetch(run);
        if (run !== S.run) return;
      } else {
        const r = await call('get', { path: '/v1/chats' });
        if (run !== S.run) return;
        online(r);
        if (r.data) { S.list = r.data; if (r.online && r.data.chats.some((c) => c.running)) next = 4000; }
      }
      draw();
    } catch (e) {
      if (e.gone) { S.data = null; show('pair'); $('#pair-msg').textContent = e.message; return; }
      if (run === S.run && S.view === 'chat' && /no such chat/.test(e.message)) { toast('This chat was deleted on the Mac'); S.run++; showList(); return; }
      if (run === S.run) toast(e.message);
    } finally {
      if (run === S.run && S.visible && S.view !== 'pair') S.timer = setTimeout(refresh, next);
    }
  }
  function online(r) { S.online = r.online; S.at = r.at || 0; }
  function draw() { if (S.view === 'list') drawList(); else if (S.view === 'chat') drawChat(); else if (Ph.views[S.view]) Ph.views[S.view].draw(); }

  // ---- list
  function showList() { keepDraft(); S.chat = null; S.data = null; show('list'); drawList(); refresh(); }

  const netText = () => S.online === false ? 'Mac not reachable' + (S.at ? ' · as of ' + clock(S.at) : '') : '';

  function drawUsage(u) {
    const box = $('#usage');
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
  }

  function drawList() {
    $('#net').textContent = netText();
    drawUsage(S.list && S.list.usage);
    const box = $('#chats'), chats = ((S.list && S.list.chats) || []).filter((c) => c.kind !== 'tracker');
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
      const b = el('button', 'item' + (cls ? ' ' + cls : ''));
      b.append(el('span', 'name', c.title || 'New chat'));
      if (sub) b.append(el('span', 'sub', sub));
      b.onclick = () => openChat(c);
      return b;
    };
    const W = 'Waiting for credits';
    for (const [k, h] of here) {
      const c = chats.find((x) => x.id === k);
      put(W, entry(c || { id: h.id, local: h.id ? undefined : h.local, title: h.title }, h.error ? 'Not sent: ' + h.error : 'Saved on this phone · sent on the same Wi-Fi as your Mac', h.error ? 'bad' : ''));
    }
    for (const c of chats.filter((x) => x.waiting && !here.has(x.id)).sort((a, b) => a.scheduled - b.scheduled))
      put(W, entry(c, c.waiting === 'away' ? 'Claude is signed out or offline on the Mac · keeps trying' : c.scheduled * 1000 > Date.now() ? 'Runs when the limit resets, ' + clock(c.scheduled * 1000) : 'Next in line'));
    for (const c of [...chats].sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0))) {
      if (c.waiting || here.has(c.id)) continue;
      put(c.pinned ? 'Pinned' : day(c.updated * 1000), entry(c, c.needs_ok ? 'Needs your OK on the Mac' : c.running ? 'Working…' : '', c.running ? 'busy' : ''));
    }
    for (const [g, nodes] of groups) { box.append(el('h3', '', g), ...nodes); }
    if (!groups.size) box.append(el('p', 'empty', S.list ? 'No chats yet.' : S.online === false ? 'Your Mac can’t be reached. You can already write: it is saved here and sent later.' : 'Loading…'));
  }
  $('#new').onclick = () => openChat({ local: 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10), title: '' }, true);

  // ---- chat
  const input = $('#input');
  const key = () => S.chat && (S.chat.id || S.chat.local);
  function keepDraft() { if (S.chat) S.drafts[key()] = input.value; }
  function grow() { input.style.height = 'auto'; input.style.height = Math.min(input.scrollHeight, 180) + 'px'; $('#send').disabled = !input.value.trim(); }
  input.oninput = grow;

  function openChat(c, focus) {
    $('#menu-box').hidden = true;
    S.chat = { id: c.id, local: c.id ? undefined : c.local, title: c.title };
    S.data = null; S.drawn = '';
    input.value = S.drafts[key()] || '';
    $('#msgs').textContent = '';
    show('chat'); grow(); drawChat(); refresh();
    if (focus) input.focus();
  }
  $('#back').onclick = showList;

  $('#composer').onsubmit = async (e) => {
    e.preventDefault();
    const text = input.value.trim(), c = S.chat;
    if (!text || !c || $('#send').disabled) return;
    $('#send').disabled = true;
    const title = c.title || text.split('\n')[0].slice(0, 60);
    try {
      await call('add', { chat: c.id || '', local: c.local || '', title, text });
      c.title = title;
      if (S.chat === c) { input.value = ''; S.stick = true; }
      delete S.drafts[c.id || c.local];
      refresh();
    } catch (err) { toast('Not saved: ' + err.message); }
    grow();
  };
  $('#stop').onclick = async () => { try { await call('post', { path: '/v1/chats/' + S.chat.id + '/stop' }); } catch (e) { toast(e.message); } refresh(); };

  function md(src) {
    const d = el('div', 'md');
    d.innerHTML = window.renderMarkdown(src);  // escapes everything itself
    d.querySelectorAll('.path').forEach((p) => { p.removeAttribute('title'); p.classList.remove('path'); });  // files are on the Mac
    d.querySelectorAll('.copy-code').forEach((b) => b.remove());
    return d;
  }

  function waitingBubble(text, label, buttons, bad) {
    const w = el('div', 'user wait' + (bad ? ' bad' : ''));
    w.append(el('div', 'label', label), el('div', 'bubble', text));
    const r = el('div', 'acts');
    for (const [name, fn] of buttons) { const b = el('button', '', name); b.onclick = async () => { b.disabled = true; try { await fn(); } catch (e) { toast(e.message); } refresh(); }; r.append(b); }
    w.append(r);
    return w;
  }

  function drawChat() {
    const d = S.data, out = mine();
    $('#title').textContent = (d && d.title) || (S.chat && S.chat.title) || 'New chat';
    $('#chat-net').textContent = S.chat.id ? netText() : '';
    $('#stop').hidden = !(d && d.running && S.online);
    const now = JSON.stringify([d, out]);
    if (now === S.drawn) return;
    S.drawn = now;
    const box = $('#msgs'), bottom = S.stick || box.scrollHeight - box.scrollTop - box.clientHeight < 80 || !box.childElementCount;
    S.stick = false;
    box.textContent = '';
    for (const m of (d && d.messages) || []) {
      if (m.role === 'user') {
        const u = el('div', 'user'); u.append(el('div', 'bubble', m.text));
        if (m.files.length) u.append(el('div', 'label', m.files.length === 1 ? '1 file' : m.files.length + ' files'));
        box.append(u); continue;
      }
      const a = el('div', 'assistant');
      let steps = null;
      for (const b of m.blocks) {
        if (b.type === 'tool') {
          if (b.approval && b.status === 'running') { a.append(el('div', 'needs', 'Needs your OK on the Mac: ' + b.label)); steps = null; continue; }
          if (!steps) { steps = el('details', 'steps'); steps.append(el('summary')); a.append(steps); }
          steps.append(el('div', 'step', b.label));
          const n = steps.querySelectorAll('.step').length;
          steps.firstChild.textContent = n === 1 ? b.label : n + ' steps · ' + b.label;
        } else if (b.type === 'user') { const u = el('div', 'user'); u.append(el('div', 'bubble', b.text)); a.append(u); steps = null; }
        else if (b.text) { a.append(md(b.text)); steps = null; }
      }
      for (const q of m.queued || []) { const u = el('div', 'user'); u.append(el('div', 'bubble', q)); a.append(u); }
      if (m.error) a.append(el('div', 'error', m.error));
      box.append(a);
    }
    if (d && d.running) box.append(el('div', 'working', ((d.messages[d.messages.length - 1] || {}).activity || 'Working') + '…'));
    for (const s of (d && d.scheduled) || []) {
      const due = s.at * 1000 <= Date.now();
      const label = s.mode === 'reset' ? 'Waiting for credits · ' + (s.window === 'away' ? 'Claude is signed out or offline on the Mac, keeps trying' : due ? 'next in line' : 'runs ' + clock(s.at * 1000)) : 'Scheduled · ' + clock(s.at * 1000);
      const path = '/v1/chats/' + d.id + '/waiting/' + s.id;
      box.append(waitingBubble(s.text, label, [['Send now', () => call('post', { path, body: { action: 'now' } })], ['Cancel', () => call('post', { path, body: { action: 'cancel' } })]]));
    }
    for (const i of out) box.append(waitingBubble(i.text, i.error ? 'Not sent: ' + i.error : 'Waiting for credits · saved on this phone, sent once you are on the same Wi-Fi as your Mac',
      [['Cancel', () => call('drop', { id: i.id })]], !!i.error));
    if (!box.childElementCount) box.append(el('p', 'empty', S.chat.id ? (S.online === false ? 'This chat isn’t stored on the phone yet.' : 'Loading…') : 'Write something. It runs on your Mac as soon as it is reachable and you have credits.'));
    if (bottom) box.scrollTop = box.scrollHeight;
  }
  new ResizeObserver(() => { const b = $('#msgs'); if (S.view === 'chat' && document.activeElement === input) b.scrollTop = b.scrollHeight; }).observe($('#msgs'));

  Ph.pull($('#chats'));
  refresh();
})();
