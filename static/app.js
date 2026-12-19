(() => {
  'use strict';
  const TOKEN = document.querySelector('meta[name=token]').content;
  const $ = (s) => document.querySelector(s);
  const el = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; };
  const esc = window.escapeHtml;

  const ICONS = {
    mail: '<svg viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 7l9 6 9-6"/></svg>',
    calendar: '<svg viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/></svg>',
    chat: '<svg viewBox="0 0 24 24"><path d="M21 12a8.5 8.5 0 0 1-12.6 7.4L3 21l1.6-5.2A8.5 8.5 0 1 1 21 12z"/></svg>',
    web: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/></svg>',
    file: '<svg viewBox="0 0 24 24"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/></svg>',
    terminal: '<svg viewBox="0 0 24 24"><path d="M5 8l4 4-4 4M12 16h7"/></svg>',
    search: '<svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="6.5"/><path d="M16 16l4 4"/></svg>',
    agent: '<svg viewBox="0 0 24 24"><circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/></svg>',
    skill: '<svg viewBox="0 0 24 24"><path d="M12 3l2.6 5.4 5.9.8-4.3 4.1 1 5.8L12 16.4 6.8 19.1l1-5.8L3.5 9.2l5.9-.8z"/></svg>',
    plug: '<svg viewBox="0 0 24 24"><path d="M9 3v5M15 3v5M6 8h12v3a6 6 0 0 1-12 0zM12 17v4"/></svg>',
    tool: '<svg viewBox="0 0 24 24"><path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18l3 3 6.3-6.3a4 4 0 0 0 5.4-5.4l-2.6 2.6-2.4-.6-.6-2.4z"/></svg>',
    think: '<svg viewBox="0 0 24 24"><path d="M9 18h6M10 21h4M12 3a6 6 0 0 0-3.6 10.8c.7.5 1.1 1.3 1.1 2.2h5c0-.9.4-1.7 1.1-2.2A6 6 0 0 0 12 3z"/></svg>',
    todo: '<svg viewBox="0 0 24 24"><path d="M4 6.5l1.8 1.8L9 5M4 12.5l1.8 1.8L9 11M4 18.5l1.8 1.8L9 17M12 7h8M12 13h8M12 19h8"/></svg>',
  };
  const CHECK = '<svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
  const CROSS = '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg>';
  const CHEV = '<svg class="chev" viewBox="0 0 24 24"><path d="M9 6l6 6-6 6"/></svg>';
  const COPY = '<svg viewBox="0 0 24 24"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h9"/></svg>';
  const PIN = '<svg viewBox="0 0 24 24"><path d="M9 4h6l-1 6 3 3H7l3-3zM12 13v7"/></svg>';
  const UNPIN = '<svg viewBox="0 0 24 24"><path d="M9 4h6l-1 6 3 3H7l3-3zM12 13v7M4 4l16 16"/></svg>';
  const CLOCK = '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 7.5V12l3 2"/></svg>';
  const PAPER = '<svg viewBox="0 0 24 24"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/></svg>';
  const LOCK = '<svg viewBox="0 0 24 24"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>';

  const S = { chats: [], cur: null, seq: 0, es: null, files: [], openSteps: new Set(), openThink: new Set(), openAgents: new Set(), renderQueued: false, stick: true, notified: new Set(), okNotified: new Set() };

  // ---------------------------------------------------------------- api
  async function api(method, path, body) {
    const r = await fetch(path, { method, headers: { 'X-Token': TOKEN, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    let j = {};
    try { j = await r.json(); } catch (e) { /* empty */ }
    if (r.status === 403) { toast('The helper was restarted. Reloading…'); setTimeout(() => location.reload(), 800); }
    if (!r.ok) throw new Error(j.error || r.statusText);
    return j;
  }
  const NATIVE = !!(window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.native);
  function copyText(t) {
    if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(t).catch(() => legacyCopy(t));
    legacyCopy(t);
    return Promise.resolve();
  }
  function legacyCopy(t) {
    const ta = document.createElement('textarea');
    ta.value = t; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.append(ta); ta.select(); document.execCommand('copy'); ta.remove();
  }
  function toast(msg, ms = 2600) {
    const t = $('#toast'); t.textContent = msg; t.hidden = false;
    clearTimeout(toast._t); toast._t = setTimeout(() => { t.hidden = true; }, ms);
  }

  // ---------------------------------------------------------------- sidebar
  async function loadChats() {
    try { S.chats = await api('GET', '/api/chats'); } catch (e) { return; }
    for (const c of S.chats) {  // a chat is waiting for the user's OK on an Ask rule: tell the user once
      if (!c.needs_ok) { S.okNotified.delete(c.id); continue; }
      if (S.okNotified.has(c.id)) continue;
      S.okNotified.add(c.id);
      if (!(S.cur && S.cur.id === c.id && document.hasFocus())) nativeNotify('Admin Helper needs your OK', c.title);
    }
    renderSidebar();
  }
  function nativeNotify(title, body) {
    if (NATIVE) { window.webkit.messageHandlers.native.postMessage({ type: 'notify', title, body: String(body || '').slice(0, 200) }); return; }
    if (!window.Notification || Notification.permission !== 'granted') return;
    const n = new Notification(title, { body }); n.onclick = () => { window.focus(); n.close(); };
  }
  function groupOf(ts) {
    const d = new Date(ts * 1000), now = new Date();
    const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
    const diff = (day(now) - day(d)) / 864e5;
    if (diff < 1) return 'Today';
    if (diff < 2) return 'Yesterday';
    if (diff < 7) return 'Previous 7 days';
    if (diff < 30) return 'Previous 30 days';
    return d.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
  }
  // Sidebar: Pinned, then help chats by date; folded "App improvements" (category 'app', set by the server's
  // Haiku naming or the move button) and "Deleted" (soft-deleted; deleting there removes the chat for good).
  const TRASH = '<svg viewBox="0 0 24 24"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/></svg>';
  const MOVE = '<svg viewBox="0 0 24 24"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path d="M10 13h6M13.5 10.5 16 13l-2.5 2.5"/></svg>';
  const RESTORE = '<svg viewBox="0 0 24 24"><path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/></svg>';
  const SIDE_FOLDS = JSON.parse(localStorage.getItem('ah.side.folds') || '{}');  // {app: true} = open
  function chatItem(c) {
    const b = el('div', 'chat-item' + (S.cur && S.cur.id === c.id ? ' active' : '') + (c.deleted ? ' deleted' : ''));
    b.dataset.id = c.id;
    b.tabIndex = 0;
    const acts = c.deleted
      ? '<button data-act="restore" title="Restore">' + RESTORE + '</button>' +
        '<button data-act="purge" title="Delete for good">' + TRASH + '</button>'
      : '<button data-act="pin" title="' + (c.pinned ? 'Unpin' : 'Pin to the top') + '">' + (c.pinned ? UNPIN : PIN) + '</button>' +
        '<button data-act="move" title="' + (c.category === 'app' ? 'Move to Help' : 'Move to App improvements') + '">' + MOVE + '</button>' +
        '<button data-act="rename" title="Rename"><svg viewBox="0 0 24 24"><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/></svg></button>' +
        '<button data-act="delete" title="Move to Deleted">' + TRASH + '</button>';
    b.innerHTML = (c.running ? '<span class="dot" title="Working…"></span>' : '') + '<span class="t">' + esc(c.title) + '</span>' +
      (c.needs_ok ? '<span class="ok-badge" title="Waiting for your OK">OK?</span>' : '') +
      (c.scheduled && !c.deleted ? '<span class="sched-ic" title="' + (c.waiting ? 'Waiting for credits · ' : 'Scheduled message · ') + esc(fmtReset(c.scheduled)) + '">' + CLOCK + '</span>' : '') +
      '<span class="acts">' + acts + '</span>';
    return b;
  }
  function renderSidebar() {
    const list = $('#chat-list');
    if (list.querySelector('.editing')) return;
    const f = $('#chat-filter').value.trim().toLowerCase();
    const chats = S.chats.filter((c) => c.kind !== 'tracker' && (!f || c.title.toLowerCase().includes(f)))  // Catch-up has its own entry (todo.js)
      .sort((a, b) => b.updated - a.updated);
    list.innerHTML = '';
    if (!chats.length) { list.append(el('div', 'no-chats', f ? 'No chats match.' : 'Your chats will show up here.')); return; }
    const live = chats.filter((c) => !c.deleted);
    const waiting = live.filter((c) => c.waiting).sort((a, b) => a.scheduled - b.scheduled);  // sent by the server once there are credits
    const pinned = live.filter((c) => c.pinned && !c.waiting);
    const help = live.filter((c) => !c.pinned && !c.waiting && c.category !== 'app');
    const app = live.filter((c) => !c.pinned && !c.waiting && c.category === 'app');
    if (waiting.length) { list.append(el('div', 'group-label', 'Waiting for credits')); waiting.forEach((c) => list.append(chatItem(c))); }
    const deleted = chats.filter((c) => c.deleted).sort((a, b) => b.deleted - a.deleted);
    if (pinned.length) { list.append(el('div', 'group-label', 'Pinned')); pinned.forEach((c) => list.append(chatItem(c))); }
    let last = null;
    for (const c of help) {
      const g = groupOf(c.updated);
      if (g !== last) { list.append(el('div', 'group-label', esc(g))); last = g; }
      list.append(chatItem(c));
    }
    const fold = (key, label, items, extra) => {
      if (!items.length) return;
      const open = !!f || !!SIDE_FOLDS[key];
      const h = el('div', 'side-fold' + (open ? ' open' : ''));
      const t = el('button', 'side-fold-btn', '<svg viewBox="0 0 24 24"><path d="m9 6 6 6-6 6"/></svg><span>' + label + '</span><span class="n">' + items.length + '</span>');
      t.onclick = () => { SIDE_FOLDS[key] = !SIDE_FOLDS[key]; localStorage.setItem('ah.side.folds', JSON.stringify(SIDE_FOLDS)); renderSidebar(); };
      h.append(t);
      if (extra && open) h.append(extra);
      list.append(h);
      if (open) items.forEach((c) => list.append(chatItem(c)));
      else items.filter((c) => S.cur && S.cur.id === c.id).forEach((c) => list.append(chatItem(c)));  // keep the open chat visible
    };
    fold('app', 'App improvements', app);
    const empty = el('button', 'side-fold-empty', 'Empty');
    empty.title = 'Delete all of these for good';
    empty.onclick = async () => {
      if (!confirm('Delete all ' + deleted.length + ' chats in Deleted for good?')) return;
      for (const c of deleted) { try { await api('DELETE', '/api/chats/' + c.id); } catch (err) { toast(err.message); } }
      loadChats();
    };
    fold('deleted', 'Deleted', deleted, empty);
  }
  $('#chat-list').addEventListener('click', async (e) => {
    const item = e.target.closest('.chat-item');
    if (!item) return;
    const act = e.target.closest('[data-act]');
    const id = item.dataset.id;
    const c = S.chats.find((x) => x.id === id);
    const quick = async (patch, body) => {  // optimistic sidebar change, then the server
      e.stopPropagation();
      if (!c) return;
      Object.assign(c, patch); renderSidebar();
      try { await api('PATCH', '/api/chats/' + id, body); } catch (err) { toast(err.message); }
      loadChats();
    };
    if (act && act.dataset.act === 'delete') {  // no confirm: it only moves to Deleted
      if (S.cur && S.cur.id === id) newChat();
      return quick({ deleted: Date.now() / 1000 }, { deleted: true });
    }
    if (act && act.dataset.act === 'restore') return quick({ deleted: null }, { deleted: false });
    if (act && act.dataset.act === 'move') { const k = c && c.category === 'app' ? 'help' : 'app'; return quick({ category: k }, { category: k }); }
    if (act && act.dataset.act === 'purge') {
      e.stopPropagation();
      S.chats = S.chats.filter((x) => x.id !== id); renderSidebar();
      try { await api('DELETE', '/api/chats/' + id); } catch (err) { toast(err.message); }
      if (S.cur && S.cur.id === id) newChat();
      loadChats();
      return;
    }
    if (act && act.dataset.act === 'rename') { e.stopPropagation(); startRename(item); return; }
    if (act && act.dataset.act === 'pin') {
      e.stopPropagation();
      const c = S.chats.find((x) => x.id === id);
      if (!c) return;
      c.pinned = !c.pinned; renderSidebar();
      try { await api('PATCH', '/api/chats/' + id, { pinned: c.pinned }); } catch (err) { toast(err.message); }
      loadChats();
      return;
    }
    if (item.classList.contains('editing')) return;
    location.hash = id;
    if (window.innerWidth <= 760) setSide(false);
  });
  $('#chat-list').addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.classList.contains('chat-item')) e.target.click(); });
  function startRename(item) {
    const id = item.dataset.id;
    const c = S.chats.find((x) => x.id === id);
    item.classList.add('editing');
    const t = item.querySelector('.t');
    const inp = el('input');
    inp.value = c.title;
    t.replaceWith(inp);
    inp.focus(); inp.select();
    let done = false;
    const finish = async (save) => {
      if (done) return; done = true;
      item.classList.remove('editing');
      if (save && inp.value.trim() && inp.value.trim() !== c.title) {
        await api('PATCH', '/api/chats/' + id, { title: inp.value.trim() });
        if (S.cur && S.cur.id === id) { S.cur.title = inp.value.trim(); $('#chat-title').textContent = S.cur.title; }
      }
      loadChats();
    };
    inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') finish(true); if (e.key === 'Escape') finish(false); });
    inp.addEventListener('blur', () => finish(true));
  }
  $('#chat-filter').addEventListener('input', renderSidebar);

  function setSide(open) {
    $('#app').classList.toggle('side-closed', !open);
    localStorage.setItem('side', open ? '1' : '0');
  }
  $('#hide-side').onclick = () => setSide(false);
  $('#show-side').onclick = () => setSide(true);
  $('#scrim').onclick = () => setSide(false);
  setSide(localStorage.getItem('side') !== '0' && window.innerWidth > 760);

  // ---------------------------------------------------------------- chat state
  function applyOp(d, op) {
    const t = op.t;
    if (t === 'msg') { d.messages.push(JSON.parse(JSON.stringify(op.msg))); return; }
    if (t === 'title') { d.title = op.title; $('#chat-title').textContent = op.title; document.title = op.title + ' · Admin Helper'; return; }
    if (t === 'sched') { d.scheduled = JSON.parse(JSON.stringify(op.items || [])); return; }  // scheduled messages (mirrors apply_op)
    if (t === 'undo') { d.messages.splice(-2); return; }  // it never got a reply (limit) and waits in d.scheduled instead
    const m = [...d.messages].reverse().find((x) => x.role === 'assistant');
    if (!m) return;
    if (t === 'block') m.blocks.push(JSON.parse(JSON.stringify(op.block)));
    else if (t === 'delta') { const b = m.blocks.find((x) => x.key === op.key); if (b) b.text = (b.text || '') + op.text; }
    else if (t === 'set') { const b = m.blocks.find((x) => x.key === op.key); if (b) Object.assign(b, op.patch); }
    else if (t === 'status') m.activity = op.status;
    else if (t === 'queued') m.queued = JSON.parse(JSON.stringify(op.items || []));
    else if (t === 'agent' || t === 'astep') {  // a sub-agent's card (mirrors apply_op in server.py)
      const b = m.blocks.find((x) => x.key === op.key);
      if (!b) return;
      const ag = b.agent || (b.agent = {});
      if (t === 'agent') { Object.assign(ag, JSON.parse(JSON.stringify(op.patch))); return; }
      const steps = ag.steps || (ag.steps = []);
      const old = steps.find((x) => x.id === op.step.id);
      if (old) Object.assign(old, op.step);
      else { steps.push(JSON.parse(JSON.stringify(op.step))); if (steps.length > 200) steps.splice(0, steps.length - 200); }
    }
    else if (t === 'end') {
      m.status = op.status; m.activity = null;
      for (const k of ['cost', 'duration', 'error']) if (op[k] != null) m[k] = op[k];
      for (const b of m.blocks) if (b.type === 'tool' && b.status === 'running') b.status = op.status === 'done' ? 'done' : 'stopped';
      d.running = false;
    }
  }

  function closeStream() { if (S.es) { S.es.close(); S.es = null; } }
  const NO_STREAM = new URLSearchParams(location.search).has('snapshot');  // for static screenshots
  function openStream() {
    closeStream();
    if (!S.cur || NO_STREAM) return;
    const id = S.cur.id;
    const es = new EventSource('/api/chats/' + id + '/events?after=' + S.seq + '&token=' + encodeURIComponent(TOKEN));
    S.es = es;
    es.onmessage = (ev) => {
      if (!S.cur || S.cur.id !== id) return;
      const op = JSON.parse(ev.data);
      if (op.seq <= S.seq) return;
      S.seq = op.seq;
      if (op.t === 'msg' && op.msg.role === 'assistant') S.cur.running = true;
      applyOp(S.cur, op);
      if (op.t === 'queued' && op.unsent && op.unsent.length) {  // stopped before Claude read them: give them back
        input.value = op.unsent.join('\n\n') + (input.value.trim() ? '\n\n' + input.value : '');
        autosize(); toast('Your queued message was not sent; it is back in the input box');
      }
      if (op.t === 'block' && op.block && op.block.kind === 'approval') loadChats();  // badge + notification
      if (op.t === 'sched') { renderScheduled(); loadChats(); return; }
      if (op.t === 'end' && isLimitError(op.error)) loadUsage(false);  // the reset time came with this reply
      if (op.t === 'undo') { renderAll(); renderScheduled(); loadChats(); toast(op.away ? 'Claude is signed out or offline: your message keeps waiting' : 'Limit reached: your message is in “Waiting for credits”', 4000); return; }
      if (op.t === 'msg' || op.t === 'end' || op.t === 'title') { renderAll(); loadChats(); if (op.t === 'end') notifyDone(op); }
      else scheduleRender();
    };
    es.addEventListener('resync', () => { closeStream(); openChat(id, true); });
    es.onerror = () => {
      es.close();
      if (S.es === es) { S.es = null; setTimeout(() => { if (S.cur && S.cur.id === id && !S.es) openStream(); }, 1500); }
    };
  }

  // Each chat keeps its own unsent text and attachments: saved when you leave it, restored when you come back.
  // Text is also mirrored to localStorage, so drafts survive ⌘R and restarts (attachments only live until reload).
  S.drafts = {}; S.draftKey = null;  // draftKey: whose draft the input box currently shows ('' = new chat)
  try { const o = JSON.parse(localStorage.getItem('ah-drafts') || '{}'); for (const k in o) if (o[k]) S.drafts[k] = { text: o[k], files: [] }; } catch (e) { /* none */ }
  function persistDrafts() {
    const o = {};
    for (const k in S.drafts) if (S.drafts[k].text) o[k] = S.drafts[k].text;
    if (S.draftKey !== null && input.value) o[S.draftKey] = input.value;
    try { if (Object.keys(o).length) localStorage.setItem('ah-drafts', JSON.stringify(o)); else localStorage.removeItem('ah-drafts'); } catch (e) { /* full or blocked */ }
  }
  function saveDraft() {
    if (S.draftKey === null) return;
    const k = S.draftKey, v = { text: input.value, files: S.files };
    if (v.text || v.files.length) S.drafts[k] = v; else delete S.drafts[k];
    S.draftKey = null; persistDrafts();
  }
  function restoreDraft(k) {
    const v = S.drafts[k]; delete S.drafts[k];
    S.draftKey = k;
    input.value = v ? v.text : ''; S.files = v ? v.files : [];
    renderFiles(); autosize(); updateComposer(); persistDrafts();
  }
  async function openChat(id, keepScroll) {
    closeStream();
    const switching = !S.cur || S.cur.id !== id;
    if (switching) saveDraft();
    let d;
    try { d = await api('GET', '/api/chats/' + id); } catch (e) { toast('Chat not found'); newChat(); return; }
    S.cur = d; S.seq = d.seq;
    if (switching) restoreDraft(id);
    renderModelChip();
    $('#chat-title').textContent = d.title;
    document.title = d.title + ' · Admin Helper';
    if (!keepScroll) S.stick = true;
    renderAll();
    if (!keepScroll) scrollBottom(true);
    openStream();
    renderSidebar();
    if (!keepScroll) $('#input').focus();
  }
  function newChat() {
    closeStream();
    saveDraft();
    S.cur = null; S.seq = 0; S.pendingRun = {};
    restoreDraft('');
    renderModelChip();
    if (location.hash) history.replaceState(null, '', location.pathname);
    $('#chat-title').textContent = '';
    document.title = 'Admin Helper';
    renderAll(); renderSidebar();
    $('#input').focus();
  }
  window.addEventListener('hashchange', () => { const id = location.hash.slice(1); if (id) openChat(id); else newChat(); });

  // ---------------------------------------------------------------- rendering
  function scheduleRender() {
    if (S.renderQueued) return;
    S.renderQueued = true;
    requestAnimationFrame(() => { S.renderQueued = false; renderLast(); });
  }
  function renderAll() {
    const box = $('#messages');
    box.innerHTML = '';
    const msgs = S.cur ? S.cur.messages : [];
    $('#empty').hidden = msgs.length > 0 || !!(S.cur && (S.cur.scheduled || []).length);
    msgs.forEach((m, i) => box.append(renderMsg(m, i)));
    renderScheduled();
    updateComposer();
    if (S.stick) scrollBottom();
  }
  function renderLast() {
    if (!S.cur) return;
    const box = $('#messages');
    const i = S.cur.messages.length - 1;
    const old = box.lastElementChild;
    const fresh = renderMsg(S.cur.messages[i], i);
    if (old && +old.dataset.i === i) old.replaceWith(fresh); else box.append(fresh);
    updateComposer();
    if (S.stick) scrollBottom();
  }
  function renderMsg(m, i) {
    const wrap = el('div', 'msg ' + m.role);
    wrap.dataset.i = i;
    if (m.role === 'user') {
      if (m.files && m.files.length) {
        const f = el('div', 'files');
        for (const n of m.files) f.append(el('span', 'chip', PAPER + '<span>' + esc(n) + '</span>'));
        wrap.append(f);
      }
      const b = el('div', 'bubble');
      b.textContent = m.text;
      wrap.append(b);
      return wrap;
    }
    // assistant: text blocks as markdown, consecutive tool blocks grouped
    const blocks = m.blocks || [];
    const running = m.status === 'running';
    let k = 0;
    while (k < blocks.length) {
      const b = blocks[k];
      if (b.type === 'text') {
        if ((b.text || '').trim()) wrap.append(el('div', 'md', window.renderMarkdown(b.text)));
        k++;
        continue;
      }
      if (b.type === 'user') {  // a message the user sent while this reply was running
        wrap.append(userNote(b, 'inline-user'));
        k++;
        continue;
      }
      if (b.type === 'tool' && b.kind === 'approval') {  // a rule set to Ask: Allow / Deny card
        wrap.append(approvalCard(b, running));
        k++;
        continue;
      }
      if (b.type === 'tool' && b.agent) {  // sub-agents: one card each, side by side
        const box = el('div', 'agents');
        while (k < blocks.length && blocks[k].type === 'tool' && blocks[k].agent) box.append(agentCard(blocks[k++], running));
        wrap.append(box);
        continue;
      }
      const group = [];
      while (k < blocks.length && blocks[k].type === 'tool' && !blocks[k].agent && blocks[k].kind !== 'approval') group.push(blocks[k++]);
      const live = running && k === blocks.length;
      wrap.append(renderSteps(group, live, i + ':' + (k - group.length)));
    }
    if (running) {
      const waitingOk = blocks.some((x) => x.kind === 'approval' && x.decision === 'pending');
      const a = el('div', 'activity', '<span class="spinner"></span><span class="shimmer">' + esc(waitingOk ? 'Waiting for your OK…' : (m.activity || 'Working…')) + '</span>' +
        '<span class="elapsed" data-since="' + (Number(m.ts) || 0) + '">' + fmtElapsed(Number(m.ts) || 0) + '</span>');
      const lastB = blocks[blocks.length - 1];
      if (!(lastB && lastB.type === 'text' && !m.activity)) wrap.append(a);
    }
    for (const q of m.queued || []) {
      const n = userNote(q, 'inline-user queued');
      n.prepend(el('div', 'q-label', 'Queued · Claude reads it after the current step'));
      wrap.append(n);
    }
    if (m.status === 'error') wrap.append(el('div', 'err', esc(m.error || 'Something went wrong.')));
    if (m.status === 'error' && isLimitError(m.error) && i === S.cur.messages.length - 1 && !(S.cur.scheduled || []).length) {
      const u = [...S.cur.messages.slice(0, i)].reverse().find((x) => x.role === 'user');
      if (u) {
        const b = el('button', 'retry-btn', CLOCK + 'Send again when the limit resets');
        b.onclick = () => schedule({ mode: 'reset', window: limitWindow(m.error) }, u.text, u.files || []);
        wrap.append(b);
      }
    }
    if (!running) {
      const meta = el('div', 'meta');
      const text = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n\n').trim();
      if (text) {
        const c = el('button', '', COPY + 'Copy');
        c.onclick = () => { copyText(text); toast('Copied'); };
        meta.append(c);
      }
      if (m.status === 'stopped') meta.append(el('span', 'stopped', 'Stopped'));
      if (m.duration) {
        const s = Math.round(m.duration / 1000);
        meta.append(el('span', '', esc(s >= 60 ? Math.floor(s / 60) + ' min ' + (s % 60) + ' s' : s + ' s')));
      }
      wrap.append(meta);
    }
    return wrap;
  }
  // Shown when bin/gate holds a tool call that the user's rules set to Ask. The gate waits for this answer.
  function approvalCard(b, running) {
    const pending = b.decision === 'pending' && running;
    const c = el('div', 'approval ' + (pending ? 'pending' : (b.decision || '')));
    c.append(el('div', 'ap-head', LOCK + '<span>' + esc(b.label || 'Claude wants to do something') + '</span>'));
    if (b.detail) { const pre = el('pre', 'ap-detail'); pre.textContent = b.detail; c.append(pre); }
    if (pending) {
      const row = el('div', 'ap-actions');
      const no = el('button', 'ap-deny', 'Deny'), yes = el('button', 'ap-allow', 'Allow once');
      const decide = async (d) => {
        no.disabled = yes.disabled = true;
        try { await api('POST', '/api/approvals/' + b.id, { decision: d }); } catch (e) { toast(e.message); no.disabled = yes.disabled = false; }
      };
      no.onclick = () => decide('deny');
      yes.onclick = () => decide('allow');
      row.append(el('span', 'ap-hint', 'Just this once. The rule itself is in Settings → Permissions.'), no, yes);
      c.append(row);
    } else {
      c.append(el('div', 'ap-state', esc({ allowed: 'You allowed this once.', denied: 'You said no, so it was not done.', expired: 'Not answered, so it was not done.' }[b.decision] || 'Not answered, so it was not done.')));
    }
    return c;
  }
  const fmtSecs = (s) => s >= 60 ? Math.floor(s / 60) + ' min' + (s % 60 ? ' ' + (s % 60) + ' s' : '') : s + ' s';
  // Thinking: the summary streams in live; afterwards one line ("Thought for 45 s · …") that opens the full summary.
  function thinkRow(g) {
    const running = g.status === 'running';
    const row = el('div', 'step think ' + (g.status || ''),
      '<span class="ic">' + ICONS.think + '</span><span class="txt"><span class="lbl">' + esc(g.label || 'Thinking') + '</span>' +
      (g.detail ? '<span class="tdet">' + esc(g.detail) + '</span>' : '') + '</span>' +
      '<span class="st">' + (running ? '<span class="spinner"></span>' : '') + '</span>');
    if (!running && g.text) {
      row.classList.add('expandable');
      row.querySelector('.txt').append(el('div', 'tfull', window.renderMarkdown(g.text)));
      if (S.openThink.has(g.key)) row.classList.add('expanded');
      row.onclick = (ev) => {
        if (ev.target.closest('a, code.path') || String(window.getSelection())) return;
        row.classList.toggle('expanded');
        if (row.classList.contains('expanded')) S.openThink.add(g.key); else S.openThink.delete(g.key);
      };
    }
    return row;
  }
  function renderSteps(group, live, key) {
    const box = el('div', 'steps');
    const open = live || S.openSteps.has(key);
    if (open) box.classList.add('open');
    const tools = group.filter((g) => g.kind !== 'thinking');  // thinking rows are not counted as steps
    const thought = group.reduce((s, g) => s + (g.kind === 'thinking' ? Number(g.secs) || 0 : 0), 0);
    const nDone = tools.filter((g) => g.status !== 'running').length;
    const errs = tools.filter((g) => g.status === 'error').length;
    const kinds = [...new Set(tools.map((g) => g.icon || 'tool'))];
    let summary;
    if (!tools.length) summary = live ? 'Thinking' : (group.length === 1 && group[0].label) || 'Thought for ' + fmtSecs(thought);
    else summary = live ? 'Working · ' + nDone + '/' + tools.length + (tools.length === 1 ? ' step' : ' steps') :
      tools.length + (tools.length === 1 ? ' step' : ' steps') + summaryKinds(kinds) + (errs ? ' · ' + errs + ' failed' : '') +
      (thought >= 5 ? ' · thought ' + fmtSecs(thought) : '');
    const tg = el('button', 'steps-toggle', CHEV + '<span>' + esc(summary) + '</span>');
    tg.onclick = () => { box.classList.toggle('open'); if (box.classList.contains('open')) S.openSteps.add(key); else S.openSteps.delete(key); };
    box.append(tg);
    const list = el('div', 'steps-list');
    const show = live && group.length > 6 ? group.slice(-6) : group;
    if (show.length < group.length) list.append(el('div', 'step', '<span class="txt">… ' + (group.length - show.length) + ' earlier steps</span>'));
    for (const g of show) list.append(g.kind === 'thinking' ? thinkRow(g) : stepRow(g));
    box.append(list);
    return box;
  }
  function stepRow(g) {
    if (g.kind === 'text') return el('div', 'step note', '<span class="ic"></span><span class="txt">' + esc(g.text.length > 400 ? g.text.slice(0, 399) + '…' : g.text) + '</span>');
    const st = g.status === 'running' ? '<span class="spinner"></span>' : g.status === 'error' ? CROSS : g.status === 'done' ? CHECK : '';
    return el('div', 'step ' + (g.status || ''),
      '<span class="ic">' + (ICONS[g.icon] || ICONS.tool) + '</span><span class="txt"><span class="lbl">' + esc(g.label || g.name) + '</span>' +
      (g.detail ? '<span class="det">' + esc(g.detail) + '</span>' : '') +
      (g.sub && g.status === 'running' ? '<span class="sub">' + esc(g.sub) + '</span>' : '') + '</span><span class="st">' + st + '</span>');
  }
  // A sub-agent as a card: name, task and live steps while it works; click for its full task, steps and report.
  const STOP_IC = '<svg viewBox="0 0 24 24"><rect x="7" y="7" width="10" height="10" rx="2"/></svg>';
  function agentCard(b, msgRunning) {
    const ag = b.agent || {};
    const status = b.status === 'running' && !msgRunning ? 'stopped' : (b.status || 'running');
    const running = status === 'running';
    const open = S.openAgents.has(b.key);
    const card = el('div', 'agent-card ' + status + (open ? ' open' : ''));
    const steps = ag.steps || [];
    const tools = steps.filter((x) => x.kind !== 'text');
    const n = tools.length || ag.tools || 0;
    const since = Number(ag.start) || 0;
    const secs = since ? Math.max(0, Math.round((Number(ag.end) || Date.now() / 1000) - since)) : 0;
    const st = running ? '<span class="spinner"></span>' : status === 'done' ? CHECK : status === 'error' ? CROSS : STOP_IC;
    const name = ag.name || b.label || 'Sub-agent';
    const head = el('button', 'ag-head',
      '<span class="ag-ic">' + (ICONS[b.icon] || ICONS.agent) + '</span>' +
      '<span class="ag-title"><span class="ag-name">' + esc(name) + '</span><span class="ag-desc">' + esc(ag.desc || b.detail || '') + '</span></span>' +
      '<span class="ag-meta">' + (n ? n + (n === 1 ? ' step' : ' steps') + ' · ' : '') +
      '<span class="ag-time"' + (running && since ? ' data-since="' + since + '"' : '') + '>' + (since ? fmtSecs(secs) : '') + '</span></span>' +
      '<span class="st">' + st + '</span>' + CHEV);
    head.title = open ? 'Hide details' : 'Show task, steps and report';
    head.onclick = () => { if (S.openAgents.has(b.key)) S.openAgents.delete(b.key); else S.openAgents.add(b.key); card.replaceWith(agentCard(b, msgRunning)); };
    card.append(head);
    if (!open) {
      if (running) {
        const live = el('div', 'ag-live');
        const last = steps.slice(-3);
        if (last.length) { const l = el('div', 'steps-list'); for (const x of last) l.append(stepRow(x)); live.append(l); }
        else live.append(el('div', 'ag-wait', '<span class="shimmer">Starting…</span>'));
        card.append(live);
      } else if (ag.report) {
        card.append(el('div', 'ag-preview', esc(ag.report.replace(/[#*_`>|]/g, '').replace(/\s+/g, ' ').trim().slice(0, 220))));
      } else if (status === 'stopped') card.append(el('div', 'ag-preview', 'Stopped before it reported.'));
      return card;
    }
    const body = el('div', 'ag-body');
    if (ag.prompt) {
      const sec = el('div', 'ag-sec', '<div class="ag-label">Task from the main assistant</div>');
      sec.append(el('div', 'md ag-prompt', window.renderMarkdown(ag.prompt)));
      body.append(sec);
    }
    const sSec = el('div', 'ag-sec', '<div class="ag-label">Steps' + (n ? ' (' + n + ')' : '') + '</div>');
    const list = el('div', 'steps-list');
    if (!steps.length) list.append(el('div', 'step', '<span class="txt">' + (running ? 'Starting…' : 'No steps recorded.') + '</span>'));
    for (const x of steps) list.append(stepRow(x));
    sSec.append(list);
    body.append(sSec);
    if (ag.report) {
      const r = el('div', 'ag-sec', '<div class="ag-label">Report</div>');
      r.append(el('div', 'md ag-report', window.renderMarkdown(ag.report)));
      body.append(r);
    } else if (running) body.append(el('div', 'ag-sec ag-wait', '<span class="shimmer">Working…</span>'));
    card.append(body);
    return card;
  }
  function userNote(b, cls) {
    const n = el('div', cls);
    if (b.files && b.files.length) {
      const f = el('div', 'files');
      for (const name of b.files) f.append(el('span', 'chip', PAPER + '<span>' + esc(name) + '</span>'));
      n.append(f);
    }
    const bub = el('div', 'bubble');
    bub.textContent = b.text || '';
    n.append(bub);
    return n;
  }
  // elapsed time since the reply started, next to "Thinking…", so long silent stretches don't look frozen
  function fmtElapsed(since) {
    if (!since) return '';
    const s = Math.max(0, Math.round(Date.now() / 1000 - since));
    return '· ' + (s >= 60 ? Math.floor(s / 60) + ' min ' + (s % 60) + ' s' : s + ' s');
  }
  setInterval(() => {
    for (const e of document.querySelectorAll('.activity .elapsed')) e.textContent = fmtElapsed(Number(e.dataset.since));
    for (const e of document.querySelectorAll('.ag-time[data-since]')) e.textContent = fmtSecs(Math.max(0, Math.round(Date.now() / 1000 - Number(e.dataset.since))));
  }, 1000);
  function summaryKinds(kinds) {
    const names = { mail: 'mail', calendar: 'calendar', chat: 'WhatsApp', web: 'web', file: 'files', search: 'files', terminal: 'commands', agent: 'sub-agents', todo: 'to-dos' };
    const n = [...new Set(kinds.map((k) => names[k]).filter(Boolean))];
    return n.length ? ' · ' + n.slice(0, 4).join(', ') : '';
  }
  function scrollBottom(force) {
    const sc = $('#scroller');
    if (force || S.stick) sc.scrollTop = sc.scrollHeight;
  }
  $('#scroller').addEventListener('scroll', () => {
    const sc = $('#scroller');
    S.stick = sc.scrollHeight - sc.scrollTop - sc.clientHeight < 80;
  });

  // links, paths, code copy
  $('#messages').addEventListener('click', async (e) => {
    const p = e.target.closest('code.path');
    if (p) {
      try { await api('POST', '/api/open', { path: p.dataset.path, reveal: e.altKey }); } catch (err) { toast(err.message); }
      return;
    }
    const cc = e.target.closest('.copy-code');
    if (cc) {
      copyText(cc.closest('.code').querySelector('code').textContent);
      cc.textContent = 'Copied'; setTimeout(() => { cc.textContent = 'Copy'; }, 1400);
    }
  });

  // ---------------------------------------------------------------- composer
  const input = $('#input');
  function autosize() { input.style.height = 'auto'; input.style.height = Math.min(input.scrollHeight, window.innerHeight * 0.4) + 'px'; }
  input.addEventListener('input', () => { autosize(); updateComposer(); persistDrafts(); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); }
  });
  function isRunning() { return !!(S.cur && S.cur.messages.length && S.cur.messages[S.cur.messages.length - 1].status === 'running'); }
  // While Claude works, typing turns the Stop button back into Send: the message goes to the running
  // reply and Claude reads it after its current step (like typing while Claude Code works). Esc stops.
  const PLACEHOLDER = input.placeholder;
  function stopMode() { return isRunning() && !input.value.trim() && !S.files.length; }
  function updateComposer() {
    const btn = $('#send');
    const stopping = stopMode();
    const lim = !isRunning() && limitInfo();  // limit reached: Send schedules the message for the reset
    btn.classList.toggle('stop', stopping);
    btn.classList.toggle('sched', !!lim && !stopping);
    btn.title = stopping ? 'Stop (Esc)' : isRunning() ? 'Add to the running task' : lim ? lim.name + ' reached: sends when it resets, ' + fmtReset(lim.at) : 'Send';
    btn.disabled = !isRunning() && !input.value.trim() && !S.files.length;
    input.placeholder = isRunning() ? 'Add a message: Claude reads it after its current step · Esc to stop' :
      lim ? lim.name + ' reached · your message is sent when it resets, ' + fmtReset(lim.at) : PLACEHOLDER;
  }
  $('#send').onclick = () => { if (stopMode()) stop(); else send(); };

  // ---- plan limit: scheduling a message for when it resets (or for a time); the server sends it
  function isLimitError(e) { return /hit your .{0,40}limit|usage limit reached|limit reached/i.test(String(e || '')); }
  function limitWindow(e) { e = String(e || '').toLowerCase(); return /week/.test(e) ? 'seven_day' : /5-hour|session/.test(e) ? 'five_hour' : null; }
  function limitInfo() {
    // the used-up window (the later reset if both), from the usage numbers; null if not at a limit
    const u = U.data || {}, now = Date.now() / 1000;
    let best = null;
    for (const [k, name] of WINDOWS) {
      const w = u[k];
      if (!w || !w.resets || w.resets <= now) continue;
      if ((w.status && w.status !== 'allowed' && w.status !== 'allowed_warning') || Number(w.used) >= 1) {
        if (!best || w.resets > best.at) best = { at: w.resets, key: k, name };
      }
    }
    return best;
  }
  async function ensureChat() {
    if (S.cur) return;
    const d = await api('POST', '/api/chats');
    history.replaceState(null, '', '#' + d.id);
    S.cur = d; S.seq = d.seq; S.draftKey = d.id;
    if (S.pendingRun.model || S.pendingRun.effort) {  // chosen with the chip before the chat existed
      try { const r = await api('PATCH', '/api/chats/' + d.id, S.pendingRun); S.cur.model = r.model; S.cur.effort = r.effort; } catch (e) { toast('Model choice not saved: ' + e.message); }
    }
    S.pendingRun = {};
    openStream();
  }
  async function uploadFiles() {
    const paths = [];
    for (const f of S.files) {
      const r = await api('POST', '/api/chats/' + S.cur.id + '/upload', { name: f.name, data: f.data });
      paths.push(r.path);
    }
    return paths;
  }
  // opts: {mode: 'reset'|'time', at (seconds), window}. With text given ("Send again"), the composer stays as it is.
  async function schedule(opts, text, fileNames) {
    const fromInput = text == null;
    if (fromInput) text = input.value.trim();
    if ((!text && !(fromInput && S.files.length)) || S.sending) { if (!S.sending) toast('Write the message first'); return; }
    S.sending = true;
    closeSchedMenu();
    try {
      await ensureChat();
      const body = { text, mode: opts.mode, at: opts.at, window: opts.window };
      if (fromInput) body.files = await uploadFiles(); else body.file_names = fileNames || [];
      const it = await api('POST', '/api/chats/' + S.cur.id + '/schedule', body);
      if (fromInput) { input.value = ''; autosize(); S.files = []; renderFiles(); persistDrafts(); }
      toast((it.mode === 'reset' ? 'Waiting for credits: ' : 'Scheduled: ') + schedWhen(it), 4000);
      if (!S.cur.scheduled || !S.cur.scheduled.some((x) => x.id === it.id)) { S.cur.scheduled = [...(S.cur.scheduled || []), it]; renderAll(); }
      loadChats();
    } catch (e) { toast(e.message, 5000); } finally { S.sending = false; updateComposer(); }
  }
  function schedWhen(it) {
    if (it.window === 'away') return 'Claude is signed out or offline, next try ' + fmtReset(it.at);
    const w = it.window === 'seven_day' ? 'weekly' : '5-hour';
    return it.mode === 'reset' ? 'sends when your ' + w + ' limit resets, ' + fmtReset(it.at) : 'sends ' + fmtReset(it.at);
  }
  function renderScheduled() {
    const box = $('#scheduled');
    box.innerHTML = '';
    const items = (S.cur && S.cur.scheduled) || [];
    if (S.cur && !S.cur.messages.length) $('#empty').hidden = items.length > 0;
    const now = Date.now() / 1000;
    for (const it of items) {
      const n = userNote(it.files ? { ...it, files: it.files.map((f) => f.split('/').pop()) } : it, 'inline-user queued scheduled');
      const due = it.at <= now;
      const credits = it.mode === 'reset', what = credits ? 'Waiting for credits · ' : 'Scheduled · ';
      let label = what + (!due ? schedWhen(it) : isRunning() ? 'sends when the current reply is done' : credits ? 'next in line' : 'sending…');
      if (it.tries > 1) label += ' (the limit was still reached, so it waits for the next reset)';
      n.prepend(el('div', 'q-label', CLOCK + '<span>' + esc(label) + '</span>'));
      const acts = el('div', 'sched-acts');
      const mk = (txt, cls, fn) => { const b = el('button', cls, txt); b.onclick = fn; acts.append(b); };
      const act = async (action) => {
        try { await api('POST', '/api/chats/' + S.cur.id + '/schedule/' + it.id, { action }); } catch (e) { toast(e.message); }
      };
      mk('Send now', '', () => act('now'));
      mk('Edit', '', async () => {
        await act('cancel');
        input.value = it.text + (input.value.trim() ? '\n\n' + input.value : ''); autosize(); updateComposer(); input.focus();
      });
      mk('Cancel', 'danger', () => act('cancel'));
      n.append(acts);
      box.append(n);
    }
  }
  setInterval(() => { if (S.cur && (S.cur.scheduled || []).length) renderScheduled(); updateComposer(); }, 30000);

  // the clock button: a small menu above the input
  function closeSchedMenu() { $('#sched-menu').hidden = true; $('#sched-btn').classList.remove('on'); }
  function openSchedMenu() {
    if (typeof closeModelMenu === 'function') closeModelMenu();
    const lim = limitInfo(), u = U.data || {}, now = Date.now() / 1000;
    const next = lim || (u.five_hour && u.five_hour.resets > now ? { at: u.five_hour.resets, name: '5-hour limit' } : null);
    $('#sched-reset-sub').textContent = next ? (lim ? lim.name + ' reached · ' : '5-hour limit · ') + 'resets ' + fmtReset(next.at) : 'Reset time is looked up when you schedule';
    $('#sched-now').hidden = !lim;
    const d = new Date(Date.now() + 3600e3); d.setMinutes(Math.ceil(d.getMinutes() / 15) * 15, 0, 0);
    const pad = (x) => String(x).padStart(2, '0');
    if (!$('#sched-at').value || new Date($('#sched-at').value) < new Date()) $('#sched-at').value = d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + 'T' + pad(d.getHours()) + ':' + pad(d.getMinutes());
    $('#sched-menu').hidden = false; $('#sched-btn').classList.add('on');
  }
  $('#sched-btn').onclick = (e) => { e.stopPropagation(); if ($('#sched-menu').hidden) openSchedMenu(); else closeSchedMenu(); };
  $('#sched-menu').addEventListener('click', (e) => e.stopPropagation());
  document.addEventListener('click', () => { if (!$('#sched-menu').hidden) closeSchedMenu(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('#sched-menu').hidden) { closeSchedMenu(); input.focus(); } });
  $('#sched-reset').onclick = () => { const l = limitInfo(); schedule({ mode: 'reset', window: l ? l.key : null }); };
  $('#sched-at-go').onclick = () => {
    const v = $('#sched-at').value;
    if (!v) { toast('Pick a date and time'); return; }
    schedule({ mode: 'time', at: new Date(v).getTime() / 1000 });
  };
  $('#sched-at').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); $('#sched-at-go').click(); } });
  $('#sched-now').onclick = () => { closeSchedMenu(); send(true); };

  async function send(force) {
    const text = input.value.trim();
    if ((!text && !S.files.length) || S.sending) return;
    if (force !== true && !isRunning()) {
      const lim = limitInfo();
      if (lim) return schedule({ mode: 'reset', window: lim.key });
    }
    S.sending = true;
    if (!NATIVE && window.Notification && Notification.permission === 'default') Notification.requestPermission();
    $('#send').disabled = true;
    try {
      await ensureChat();
      const paths = await uploadFiles();
      const sentId = S.cur.id, seqBefore = S.seq, countBefore = S.cur.messages.length;
      await api('POST', '/api/chats/' + sentId + '/send', { text, files: paths });
      // Safety net: if the live stream did not deliver the new message (stale stream), reload the chat.
      setTimeout(() => { if (S.cur && S.cur.id === sentId && S.seq === seqBefore && S.cur.messages.length === countBefore) openChat(sentId, true); }, 2500);
      input.value = ''; autosize();
      S.files = []; renderFiles(); persistDrafts();
      S.stick = true;
      loadChats();
    } catch (e) {
      toast(e.message);
    } finally { S.sending = false; updateComposer(); }
  }
  async function stop() {
    if (!S.cur) return;
    try { await api('POST', '/api/chats/' + S.cur.id + '/stop'); } catch (e) { toast(e.message); }
  }
  function notifyDone(op) {
    const m = S.cur.messages[S.cur.messages.length - 1];
    const text = (m.blocks || []).filter((b) => b.type === 'text').map((b) => b.text).join(' ').replace(/[#*_`>|]/g, '').trim();
    if (NATIVE) {
      window.webkit.messageHandlers.native.postMessage({ type: 'notify', title: op.status === 'done' ? 'Reply ready: ' + S.cur.title : 'Stopped: ' + S.cur.title, body: text.slice(0, 200) });
      return;
    }
    if (document.hasFocus() || !window.Notification || Notification.permission !== 'granted') return;
    const n = new Notification(op.status === 'done' ? 'Admin Helper is done' : 'Admin Helper stopped', { body: (S.cur.title + ': ' + text).slice(0, 180) });
    n.onclick = () => { window.focus(); n.close(); };
  }

  // attachments
  $('#attach').onclick = () => $('#file-input').click();
  $('#file-input').onchange = (e) => { addFiles(e.target.files); e.target.value = ''; };
  const drop = $('#drop');
  ['dragenter', 'dragover'].forEach((t) => document.addEventListener(t, (e) => { if (e.dataTransfer && [...e.dataTransfer.types].includes('Files')) { e.preventDefault(); drop.classList.add('drag'); } }));
  ['dragleave', 'drop'].forEach((t) => document.addEventListener(t, (e) => { if (t === 'dragleave' && e.relatedTarget) return; drop.classList.remove('drag'); }));
  document.addEventListener('drop', (e) => { if (e.dataTransfer && e.dataTransfer.files.length) { e.preventDefault(); addFiles(e.dataTransfer.files); } });
  input.addEventListener('paste', (e) => { const fs = [...(e.clipboardData.files || [])]; if (fs.length) { e.preventDefault(); addFiles(fs); } });
  function addFiles(list) {
    for (const f of list) {
      if (f.size > 40 * 1024 * 1024) { toast(f.name + ' is larger than 40 MB'); continue; }
      const r = new FileReader();
      r.onload = () => { S.files.push({ name: f.name || 'pasted-image.png', data: String(r.result).split(',')[1] || '' }); renderFiles(); };
      r.readAsDataURL(f);
    }
  }
  function renderFiles() {
    const box = $('#attachments');
    box.innerHTML = '';
    S.files.forEach((f, i) => {
      const c = el('span', 'chip', PAPER + '<span>' + esc(f.name) + '</span>');
      const x = el('button', '', CROSS);
      x.title = 'Remove';
      x.onclick = () => { S.files.splice(i, 1); renderFiles(); };
      c.append(x);
      box.append(c);
    });
    updateComposer();
  }

  // suggestions
  document.querySelectorAll('.sugg').forEach((b) => b.addEventListener('click', () => {
    input.value = b.textContent; autosize(); updateComposer(); input.focus();
    if (!b.textContent.endsWith(' ')) send();
  }));

  // ---------------------------------------------------------------- settings
  // Mail accounts live in Mail Vault: "Connect" opens the vault's own password window (the password
  // never passes through this page or the server), and the vault only reads and saves approved drafts.
  const DEFAULT_EMAIL = {};
  async function loadAccounts() {
    let accts = [];
    try { accts = await api('GET', '/api/mail/accounts'); } catch (e) { /* shown as empty */ }
    const box = $('#acct-list');
    box.innerHTML = '';
    if (!accts.length) box.append(el('p', 'muted', 'No mail account connected yet.'));
    for (const a of accts) {
      const r = el('div', 'acct', '<span style="color:var(--accent)">' + CHECK + '</span><span class="em">' + esc(a.email) +
        ' <span class="host">' + esc(a.host || '') + '</span></span>');
      const del = el('button', '', 'Remove');
      del.onclick = async () => {
        if (!confirm('Remove ' + a.email + ' from Mail Vault? The helper can no longer read it until you connect it again.')) return;
        try { await api('DELETE', '/api/mail/accounts/' + encodeURIComponent(a.email)); } catch (err) { toast(err.message); }
        loadAccounts();
      };
      r.append(del);
      box.append(r);
    }
    const have = new Set(accts.map((a) => String(a.email || '').toLowerCase()));
    for (const b of document.querySelectorAll('#acct-connect button[data-provider]')) {
      const known = b.dataset.email || DEFAULT_EMAIL[b.dataset.provider];
      b.classList.toggle('done', !!known && have.has(known));
      b.title = known ? (have.has(known) ? 'Connected · click to connect it again' : 'Connect ' + known) : 'Any other IMAP account';
    }
  }
  $('#acct-connect').addEventListener('click', async (e) => {
    const b = e.target.closest('button[data-provider]');
    if (!b || S.connecting) return;
    const p = b.dataset.provider;
    const msg = $('#acct-msg');
    S.connecting = true;
    msg.className = 'info'; msg.hidden = false;
    msg.textContent = 'Mail Vault opened its own window: type your password there. (If you don\'t see it, it may be behind this window.)';
    try {
      const r = await api('POST', '/api/mail/connect', { provider: p, email: b.dataset.email || DEFAULT_EMAIL[p] || '' });
      if (r.status === 'connected') { msg.className = 'ok'; msg.textContent = 'Connected ' + r.email + '.'; }
      else if (r.status === 'cancelled') msg.hidden = true;
      else { msg.className = 'bad'; msg.textContent = r.message || 'Could not connect.'; }
      loadAccounts();
    } catch (err) {
      msg.className = 'bad'; msg.textContent = err.message;
    } finally { S.connecting = false; }
  });
  // ---------------------------------------------------------------- permissions
  // The rules live in a root-owned file (permissions.py); Save goes through macOS's administrator-password
  // prompt, so Claude can't change them. Reading: Allow / Deny. Sending or changing things: Ask / Deny.
  const LEVEL_NAME = { allow: 'Allow', ask: 'Ask', deny: 'Deny' };
  const PERM = { data: null, pending: {} };
  function segmented(key, levels, current) {
    const box = el('div', 'seg');
    const want = PERM.pending[key] || current;
    for (const l of levels) {
      const b = el('button', 'lv-' + l + (want === l ? ' on' : '') + (PERM.pending[key] === l ? ' changed' : ''), LEVEL_NAME[l]);
      b.type = 'button';
      b.onclick = () => { if (l === current) delete PERM.pending[key]; else PERM.pending[key] = l; $('#perm-msg').hidden = true; renderPerms(); };
      box.append(b);
    }
    return box;
  }
  function permRow(key, label, desc, levels, current) {
    const r = el('div', 'perm-row');
    r.append(el('div', 'perm-txt', '<div class="perm-label">' + esc(label) + '</div>' + (desc ? '<div class="perm-desc">' + esc(desc) + '</div>' : '')),
      segmented(key, levels, current));
    return r;
  }
  function renderPerms() {
    const d = PERM.data;
    const list = $('#perm-list');
    list.innerHTML = '';
    if (!d) return;
    const st = $('#perm-status');
    st.className = d.locked ? 'perm-ok' : 'perm-warn';
    st.innerHTML = d.locked
      ? LOCK + '<span>Locked: only you can change these, with your Mac password.' + (d.updated ? ' Last change ' + esc(String(d.updated).slice(0, 16).replace('T', ' ')) + '.' : '') + '</span>'
      : '<span>' + (d.installed ? 'The rules file is not owned by root, so it is ignored and the defaults below apply.' : 'The built-in defaults below apply.') +
        ' Lock them into a file only you can change:</span>';
    if (!d.locked) {
      const lockBtn = el('button', '', 'Lock rules…');
      lockBtn.type = 'button';
      lockBtn.onclick = () => savePerms();
      st.append(lockBtn);
    }
    const BY = { vault: 'Enforced by Mail Vault, the only program with your mail passwords.', gate: 'Checked by Claude Code before every tool call.' };
    for (const g of d.groups) {
      const feats = d.features.filter((f) => f.group === g);
      if (!feats.length) continue;
      const box = el('div', 'perm-group');
      box.append(el('div', 'perm-ghead', '<span>' + esc(g) + '</span><span class="perm-by">' + esc(BY[feats[0].by] || '') + '</span>'));
      for (const f of feats) box.append(permRow(f.key, f.label, f.desc, f.levels, f.level));
      if (g === 'Mail') box.append(el('div', 'perm-row fixed', '<div class="perm-txt"><div class="perm-label">Delete, move or flag mail</div>' +
        '<div class="perm-desc">Not possible: Mail Vault has no code for it.</div></div><span class="seg-fixed">Never</span>'));
      list.append(box);
    }
    const cbox = el('div', 'perm-group');
    cbox.append(el('div', 'perm-ghead', '<span>Connectors</span><span class="perm-by">' + esc(BY.gate) + ' Denied tools are not even loaded.</span>'));
    if (!d.connectors.length) cbox.append(el('p', 'perm-desc', 'None seen yet. Connectors you add at claude.ai show up here after your next message.'));
    const tl = (a) => a.length ? a.map((t) => t.replace(/_/g, ' ')).join(', ') : 'none seen yet';
    for (const c of d.connectors) {
      const st2 = c.status && !['connected', 'pending'].includes(c.status) ? ' · ' + c.status.replace(/-/g, ' ') : '';
      cbox.append(el('div', 'perm-cname', esc(c.name.replace(/^claude\.ai /, '')) + ' <span>' + esc((c.name.startsWith('claude.ai ') ? 'claude.ai connector' : 'MCP server') + st2) + '</span>'));
      cbox.append(permRow('connector:' + c.prefix + ':read', 'Read tools', tl(c.read_tools), d.levels.read, c.read));
      cbox.append(permRow('connector:' + c.prefix + ':write', 'Tools that change or send things', tl(c.write_tools), d.levels.action, c.write));
    }
    list.append(cbox);
    const n = Object.keys(PERM.pending).length;
    $('#perm-bar').hidden = !n;
    $('#perm-count').textContent = n === 1 ? '1 unsaved change' : n + ' unsaved changes';
  }
  async function loadPerms() {
    try { PERM.data = await api('GET', '/api/permissions'); } catch (e) { $('#perm-status').textContent = 'Could not load the permissions: ' + e.message; return; }
    renderPerms();
  }
  async function savePerms() {
    const msg = $('#perm-msg');
    msg.className = 'info'; msg.hidden = false;
    msg.textContent = 'macOS is asking for your Mac password; its window lists the changes. (If you don\'t see it, it may be behind this window.)';
    $('#perm-save').disabled = true;
    try {
      const r = await api('POST', '/api/permissions', { changes: PERM.pending });
      if (r.status === 'saved' || r.status === 'unchanged') { PERM.pending = {}; msg.className = 'ok'; msg.textContent = 'Saved and locked.'; }
      else if (r.status === 'cancelled') { msg.className = 'info'; msg.textContent = 'Cancelled: nothing changed.'; }
      else { msg.className = 'bad'; msg.textContent = r.message || 'Could not save.'; }
    } catch (e) { msg.className = 'bad'; msg.textContent = e.message; } finally { $('#perm-save').disabled = false; }
    loadPerms();
  }
  $('#perm-discard').onclick = () => { PERM.pending = {}; $('#perm-msg').hidden = true; renderPerms(); };
  $('#perm-save').onclick = savePerms;

  // ---- model and effort: defaults per chat kind in Settings, one chat's own choice via the chip under the input
  const SET_KEYS = ['model', 'effort', 'tracker_model', 'tracker_effort', 'compact_window', 'skills', 'show_hidden'];
  const MODEL_NAMES = { opus: 'Opus', sonnet: 'Sonnet', haiku: 'Haiku' };
  const EFFORT_NAMES = { low: 'low', medium: 'medium', high: 'high', xhigh: 'extra high', max: 'max' };
  S.settings = null; S.pendingRun = {};  // pendingRun: choice made before a new chat exists
  async function loadSettings() { try { S.settings = await api('GET', '/api/settings'); } catch (e) { /* keep last */ } renderModelChip(); }
  function chatRun() {
    const own = S.cur || S.pendingRun, s = S.settings || {};
    const pre = S.cur && S.cur.kind === 'tracker' ? 'tracker_' : '';
    return { own, model: own.model || s[pre + 'model'] || '', effort: own.effort || s[pre + 'effort'] || '' };
  }
  function renderModelChip() {
    const r = chatRun(), b = $('#model-btn');
    b.textContent = (MODEL_NAMES[r.model] || 'Claude Code default') + (r.effort ? ' · ' + EFFORT_NAMES[r.effort] : '');
    b.classList.toggle('custom', !!(r.own.model || r.own.effort));
    b.title = 'Model and effort for this chat' + (r.own.model || r.own.effort ? ' (changed for this chat)' : ' (default from Settings)');
  }
  function closeModelMenu() { $('#model-menu').hidden = true; $('#model-btn').classList.remove('on'); }
  $('#model-btn').onclick = (e) => {
    e.stopPropagation();
    if (!$('#model-menu').hidden) return closeModelMenu();
    closeSchedMenu();
    const r = chatRun();
    $('#chat-model').value = r.own.model || ''; $('#chat-effort').value = r.own.effort || '';
    $('#model-menu').hidden = false; $('#model-btn').classList.add('on');
  };
  $('#model-menu').addEventListener('click', (e) => e.stopPropagation());
  document.addEventListener('click', () => { if (!$('#model-menu').hidden) closeModelMenu(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('#model-menu').hidden) { closeModelMenu(); input.focus(); } });
  async function setChatRun() {
    const v = { model: $('#chat-model').value, effort: $('#chat-effort').value };
    if (!S.cur) { S.pendingRun = v; renderModelChip(); return; }
    try {
      const d = await api('PATCH', '/api/chats/' + S.cur.id, v);
      S.cur.model = d.model; S.cur.effort = d.effort;
      renderModelChip(); toast('This chat: ' + $('#model-btn').textContent + ' · from the next message');
    } catch (e) { toast('Could not change: ' + e.message); }
  }
  ['#chat-model', '#chat-effort'].forEach((s) => $(s).addEventListener('change', setChatRun));

  async function loadWhatsapp() {
    let w = null;
    try { w = await api('GET', '/api/whatsapp'); } catch (e) { /* shown below */ }
    const box = $('#wa-status');
    box.innerHTML = '';
    if (!w) { box.append(el('p', 'muted', 'Could not load the WhatsApp status.')); return; }
    $('#wa-pick').disabled = !w.installed;
    if (!w.installed) { box.append(el('p', 'muted', 'The WhatsApp Sync app is not installed yet. Ask the helper to run wasync/build.sh (it asks for your Mac password).')); return; }
    const when = w.synced ? new Date(w.synced * 1000).toLocaleString() : 'not yet';
    box.append(el('p', 'muted', w.allowed.length + ' chat' + (w.allowed.length === 1 ? '' : 's') + ' allowed · last sync: ' + esc(when) +
      (w.ok === false ? ' · failed: ' + esc(w.error || '') : '')));
    if (w.allowed.length) box.append(el('p', 'help', w.allowed.map((c) => esc(c.name)).join(', ')));
  }
  $('#wa-pick').onclick = async () => {
    const msg = $('#wa-msg');
    try {
      await api('POST', '/api/whatsapp/pick', {});
      msg.className = 'info'; msg.hidden = false;
      msg.textContent = 'The WhatsApp Sync window opened (it may be behind this one). Tick the chats and press Save. Reopen Settings afterwards to see the list.';
    } catch (err) { msg.className = 'bad'; msg.hidden = false; msg.textContent = err.message; }
  };

  // ---------------------------------------------------------------- phone (the Android app, phone.py)
  const PHONE = { timer: null, until: 0 };
  async function loadPhone() {
    const box = $('#phone-status');
    let p = null;
    try { p = await api('GET', '/api/phone'); } catch (e) { /* shown below */ }
    box.innerHTML = '';
    $('#phone-pair').disabled = !p || !p.address;
    if (!p) { box.append(el('p', 'muted', 'Not available yet: the helper restarts itself once no reply is running.')); return; }
    if (!p.address) box.append(el('p', 'muted', 'This Mac is not on a Wi-Fi or local network right now.'));
    else if (p.devices.length) {
      const row = el('div', 'acct', '<span class="em">This network</span><span class="host">' + (p.allowed ? 'your phone can connect here' : '<b class="warn">not allowed: your phone can’t connect here until you press Allow</b>') + '</span>');
      const b = el('button', '', p.allowed ? 'Stop allowing' : 'Allow');
      b.type = 'button';
      b.onclick = async () => {
        if (!confirm(p.allowed ? 'Stop allowing phone connections on this network? Your phone can’t reach this Mac here until you allow it again.'
          : 'Allow phone connections on this network? Do this only on networks you trust, like your home Wi-Fi.')) return;
        try { await api('POST', '/api/phone/network', { allow: !p.allowed }); } catch (e) { toast(e.message); }
        loadPhone();
      };
      row.append(b); box.append(row);
    }
    if (p.error) box.append(el('p', 'muted', 'Phone connection failed: ' + esc(p.error)));
    for (const d of p.devices) {
      const row = el('div', 'acct', '<span class="em">' + esc(d.name) + '</span><span class="host">last seen ' + esc(new Date(d.seen * 1000).toLocaleString()) + '</span>');
      const b = el('button', '', 'Disconnect');
      b.type = 'button';
      b.onclick = async () => {
        if (!confirm('Disconnect ' + d.name + '? It can no longer reach this Mac until you connect it again.')) return;
        try { await api('DELETE', '/api/phone/' + d.id); } catch (e) { toast(e.message); }
        loadPhone();
      };
      row.append(b); box.append(row);
    }
    if (PHONE.timer && !p.pairing) { closePairing(); if (Date.now() / 1000 < PHONE.until) toast('Phone connected'); }
  }
  function closePairing() { clearInterval(PHONE.timer); PHONE.timer = null; $('#phone-code').hidden = true; $('#phone-qr').innerHTML = ''; }
  $('#phone-pair').onclick = async () => {
    try {
      const r = await api('POST', '/api/phone/pair', {});
      const q = window.qrcode(0, 'M');
      q.addData(r.link); q.make();
      $('#phone-qr').innerHTML = q.createSvgTag({ cellSize: 4, margin: 16, scalable: true });
      $('#phone-code').hidden = false;
      PHONE.until = r.until; PHONE.link = r.link;
      clearInterval(PHONE.timer);
      PHONE.timer = setInterval(loadPhone, 2000);
    } catch (e) { toast(e.message, 5000); }
  };
  /** Show a code that opens the chat on the screen, or a note ({note: id}), on the connected phone. It holds no secret. */
  async function phoneAdd(what) {
    try {
      const p = await api('GET', '/api/phone');
      const ok = p.devices.length && p.address && p.allowed, note = what && what.note;
      let link = '';
      if (ok) { if (!note) await ensureChat(); link = 'adminhelper://open?' + (note ? 'note=' + note : 'chat=' + S.cur.id); }
      $('#phone-add-title').textContent = ok ? (note ? 'Add to this note with your phone' : 'Add to this chat with your phone') : 'Your phone can’t connect yet';
      $('#phone-add-qr').innerHTML = '';
      if (ok) { const q = window.qrcode(0, 'M'); q.addData(link); q.make(); $('#phone-add-qr').innerHTML = q.createSvgTag({ cellSize: 4, margin: 16, scalable: true }); }
      $('#phone-add-text').textContent = ok ? 'Scan it with the phone’s camera, or with the scan button in the Admin Helper app. Then take a photo, choose files or speak.'
        : !p.devices.length ? 'Connect it once in Settings → Phone.' : !p.address ? 'This Mac is not on a Wi-Fi or local network right now.' : 'Phone connections are not allowed on this network. You can allow them in Settings → Phone.';
      $('#phone-add-set').hidden = !!ok;
      $('#phone-add-box').showModal();
    } catch (e) { toast(e.message); }
  }
  $('#phone-add').onclick = () => phoneAdd();
  $('#phone-add-close').onclick = () => $('#phone-add-box').close();
  $('#phone-add-set').onclick = () => { $('#phone-add-box').close(); openSettings(); };
  $('#phone-copy').onclick = () => copyText(PHONE.link || '').then(() => toast('Code copied'));
  $('#settings').addEventListener('close', closePairing);

  async function openSettings() {
    const s = await api('GET', '/api/settings');
    for (const k of SET_KEYS) $('#set-' + k).value = String(s[k] ?? '');
    if (!S.connecting) $('#acct-msg').hidden = true;
    PERM.pending = {};
    $('#perm-msg').hidden = true;
    $('#wa-msg').hidden = true;
    await Promise.all([loadAccounts(), loadPerms(), loadWhatsapp(), loadPhone()]);
    $('#settings').showModal();
  }
  const saveSettings = () => {
    const b = {};
    for (const k of SET_KEYS) { const v = $('#set-' + k).value; b[k] = (k === 'skills' || k === 'show_hidden') ? v === 'true' : v; }
    return api('POST', '/api/settings', b).then((s) => { S.settings = s; renderModelChip(); toast('Saved · applies to the next message'); })
      .catch((e) => toast('Could not save: ' + e.message));
  };
  SET_KEYS.forEach((k) => $('#set-' + k).addEventListener('change', saveSettings));
  $('#open-settings').onclick = openSettings;
  $('#settings').addEventListener('click', (e) => { if (e.target === $('#settings')) $('#settings').close(); });

  // ---------------------------------------------------------------- plan usage (bottom of the sidebar)
  // 5-hour and weekly limits as reported by Claude Code with every reply. When the numbers are older than
  // 15 min (the user also uses Claude Code elsewhere) and they are looking at the app, the server fetches fresh
  // ones with a tiny call; a click on the bar does that too.
  const U = { data: null, asked: 0 };
  const WINDOWS = [['five_hour', '5-hour limit'], ['seven_day', 'Weekly limit']];
  function fmtReset(ts) {
    const d = new Date(ts * 1000), now = new Date();
    const time = d.toLocaleTimeString(window.AH.locale(), { hour: '2-digit', minute: '2-digit' });
    const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
    const diff = Math.round((day(d) - day(now)) / 864e5);
    if (diff === 0) return time;
    if (diff === 1) return 'tomorrow ' + time;
    if (diff > 1 && diff < 7) return d.toLocaleDateString(window.AH.locale(), { weekday: 'short' }) + ' ' + time;
    return d.toLocaleDateString(window.AH.locale(), { weekday: 'short', day: 'numeric', month: 'short' }) + ' ' + time;
  }
  function ago(ts) {
    const m = Math.round((Date.now() / 1000 - ts) / 60);
    return m < 1 ? 'just now' : m < 60 ? m + ' min ago' : Math.round(m / 60) + ' h ago';
  }
  function renderUsage() {
    const box = $('#usage'), u = U.data;
    if (!u || (!u.five_hour && !u.seven_day)) { box.hidden = true; return; }
    const now = Date.now() / 1000;
    let html = '';
    for (const [k, name] of WINDOWS) {
      const w = u[k];
      if (!w) continue;
      const past = w.resets && w.resets < now;  // window ended since the last report: back to 0
      const pct = past ? 0 : Math.max(0, Math.min(100, Math.round((Number(w.used) || 0) * 100)));
      const lvl = (w.status && w.status !== 'allowed' && !past) || pct >= 90 ? ' full' : pct >= 75 ? ' high' : '';
      html += '<span class="u-row' + lvl + '"><span class="u-top"><span class="u-name">' + name + '</span><span class="u-val">' +
        (past ? 'reset' : pct + '%') + (w.resets ? ' · ' + (past ? 'since ' : 'resets ') + esc(fmtReset(w.resets)) : '') +
        '</span></span><span class="u-bar"><i style="width:' + pct + '%"></i></span></span>';
    }
    box.innerHTML = html;
    box.hidden = false;
    box.classList.toggle('loading', !!u.refreshing);
    box.title = 'Claude plan usage' + (u.updated ? ', updated ' + ago(u.updated) : '') + (u.refreshing ? ' · updating…' : ' · click to update');
    updateComposer();
  }
  async function loadUsage(refresh) {
    try { U.data = await api(refresh ? 'POST' : 'GET', refresh ? '/api/usage/refresh' : '/api/usage'); } catch (e) { return; }
    renderUsage();
    if (U.data.refreshing) setTimeout(() => loadUsage(false), 2000);
  }
  function maybeRefreshUsage() {
    if (NO_STREAM || document.visibilityState !== 'visible') return;
    const u = U.data || {}, now = Date.now() / 1000;
    const old = !u.updated || now - u.updated > 15 * 60;
    const passed = WINDOWS.some(([k]) => u[k] && u[k].resets && u[k].resets < now);
    if ((old || passed) && now - U.asked > 300) { U.asked = now; loadUsage(true); }
  }
  $('#usage').onclick = () => { U.asked = Date.now() / 1000; loadUsage(true); };
  window.addEventListener('focus', maybeRefreshUsage);
  document.addEventListener('visibilitychange', maybeRefreshUsage);
  setInterval(() => loadUsage(false).then(() => { if (document.hasFocus()) maybeRefreshUsage(); }), 30000);
  loadUsage(false).then(maybeRefreshUsage);

  // ---------------------------------------------------------------- keys & boot
  $('#new-chat').onclick = () => { newChat(); if (window.innerWidth <= 760) setSide(false); };
  $('#top-new').onclick = newChat;
  document.addEventListener('keydown', (e) => {
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.shiftKey && (e.key === 'o' || e.key === 'O')) { e.preventDefault(); newChat(); }
    else if (mod && (e.key === 'b' || e.key === 'B')) { e.preventDefault(); setSide($('#app').classList.contains('side-closed')); }
    else if (e.key === 'Escape' && isRunning() && document.activeElement === input) stop();
  });

  // used by todo.js (to-do panel and the Catch-up chat)
  window.AH = { api, toast, phoneAdd, setting: (k) => (S.settings || {})[k],
    locale: () => (S.settings && S.settings.locale) || 'en-GB', newChat, fill: (t) => { input.value = t; autosize(); updateComposer(); input.focus(); } };

  if (new URLSearchParams(location.search).has('settings')) openSettings();  // for screenshots
  if (!NO_STREAM) setInterval(loadChats, 4000);
  loadChats();
  loadSettings();
  const id = location.hash.slice(1);
  if (id) openChat(id); else newChat();
})();
