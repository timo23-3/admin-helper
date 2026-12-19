/* One chat: messages, steps and sub-agents, writing, files, sending later, model and effort. */
(() => {
  'use strict';
  const Ph = window.Ph, { $, el, icon, call, S } = Ph, toast = Ph.toast, clock = Ph.clock;
  const input = $('#input');
  const drafts = {};          // key → {text, files: [{key, name, size, sent}]}; sent: its name on the Mac
  const open = new Set();     // what the user folded open: step groups and sub-agents
  let stick = false, drawn = '', busy = false;

  const key = () => S.chat && (S.chat.id || S.chat.local);
  const files = () => { const k = key(); return (drafts[k] = drafts[k] || { text: '', files: [] }).files; };
  const mine = () => S.items.filter((i) => S.chat && (S.chat.id ? i.chat === S.chat.id || (i.local && S.map[i.local] === S.chat.id) : i.local === S.chat.local));
  const path = (what) => '/v1/chats/' + S.chat.id + (what ? '/' + what : '');
  const size = (n) => n < 1e6 ? Math.max(1, Math.round(n / 1e3)) + ' KB' : (n / 1e6).toFixed(1) + ' MB';
  const secs = (s) => s >= 60 ? Math.floor(s / 60) + ' min' + (s % 60 ? ' ' + (s % 60) + ' s' : '') : s + ' s';

  // ---- open and leave
  function keepDraft() { if (S.chat) { files(); drafts[key()].text = input.value; } }
  function grow() {
    input.style.height = 'auto'; input.style.height = Math.min(input.scrollHeight, 180) + 'px';
    $('#send').disabled = busy || !(input.value.trim() || (S.chat && files().length));
  }
  input.oninput = grow;
  Ph.openChat = (c, focus) => {
    if (S.view === 'chat') keepDraft();
    S.chat = { id: c.id, local: c.id ? undefined : c.local, title: c.title };
    S.data = null; drawn = ''; open.clear();
    files(); input.value = drafts[key()].text;
    $('#msgs').textContent = '';
    Ph.show('chat'); grow(); drawFiles(); draw(); Ph.refresh();
    if (focus) input.focus();
  };
  /** A chat that started on this phone now exists on the Mac. */
  Ph.landed = (c, id) => {
    if (S.view === 'chat') keepDraft();
    if (drafts[c.local]) { drafts[id] = drafts[c.local]; delete drafts[c.local]; }
    c.id = id; c.local = undefined;
  };
  const fresh = () => ({ local: 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10), title: '' });
  $('#new').onclick = () => Ph.openChat(fresh(), true);
  /** A new chat with this text ready to send. */
  Ph.ask = (text) => { Ph.openChat(fresh()); input.value = text; grow(); input.focus(); };
  $('#back').onclick = () => Ph.tab('list');

  // ---- files: chosen here, sent to the Mac together with the message
  function drawFiles(note) {
    const box = $('#files'), l = S.chat ? files() : [];
    box.textContent = ''; box.hidden = !l.length;
    for (const f of l) {
      const b = el('button', 'fchip'); b.type = 'button';
      b.append(el('span', 'fn', f.name), el('span', 'fs', size(f.size) + ' ✕'));
      b.setAttribute('aria-label', 'Remove ' + f.name);
      b.onclick = () => { if (busy) return; l.splice(l.indexOf(f), 1); call('unpick', { key: f.key }); drawFiles(); grow(); };
      box.append(b);
    }
    if (note) { box.append(el('span', 'fnote', note)); box.hidden = false; }
  }
  /** Make the open chat exist on the Mac (files, a schedule and its own model need that). */
  async function ensure() {
    const c = S.chat;
    if (c.id) return c;
    const r = await call('post', { path: '/v1/chats' });
    Ph.landed(c, r.id);
    return c;
  }
  async function uploaded(c) {
    const l = drafts[c.id || c.local].files;
    for (const [i, f] of l.entries()) {
      if (f.sent) continue;
      if (S.chat === c) drawFiles('Sending ' + (i + 1) + ' of ' + l.length + '…');
      f.sent = (await call('upload', { key: f.key, kind: 'chats', id: c.id })).name;
    }
    return l.map((f) => f.sent);
  }
  function sentAll(c, text) {
    const k = c.id || c.local;
    for (const f of (drafts[k] || { files: [] }).files) call('unpick', { key: f.key });
    delete drafts[k];
    if (S.chat === c) { if (input.value.trim() === text) input.value = ''; stick = true; }
  }
  /** Run fn(chat, text, names of the uploaded files); what was written stays if it fails. */
  async function deliver(fn, onMac) {
    const text = input.value.trim(), c = S.chat;
    if (busy || !c || !(text || files().length)) return;
    busy = true; grow();
    const title = c.title || (text || files()[0].name).split('\n')[0].slice(0, 60);
    try {
      if (onMac || files().length) await ensure();
      await fn(c, text, await uploaded(c), title);
      c.title = title;
      sentAll(c, text);
    } catch (e) { toast((e.offline ? 'Not sent: files and scheduled messages need the Mac. ' : 'Not sent: ') + e.message); }
    busy = false;
    if (S.chat === c) { drawFiles(); grow(); }
    Ph.refresh();
  }
  $('#composer').onsubmit = (e) => {
    e.preventDefault();
    deliver((c, text, names, title) => call('add', { chat: c.id || '', local: c.local || '', title, text, files: names }));
  };

  // ---- + : attach or send later
  $('#plus').onclick = () => Ph.actions('', [
    ...Ph.inputs(),
    ['clock', 'Send later…', later],
  ]);
  $('#mic').onclick = Ph.speak;
  function later() {
    if (!input.value.trim() && !files().length) { toast('Write the message first, then choose when to send it'); return; }
    const s = Ph.sheet('Send later'), at = el('input'), chips = el('div', 'chips'), go = el('button', 'primary', 'Schedule'), re = el('button', '', 'When my limit resets');
    const local = (d) => new Date(d - d.getTimezoneOffset() * 6e4).toISOString().slice(0, 16);
    const day = (n, h) => { const d = new Date(); d.setDate(d.getDate() + n); d.setHours(h, 0, 0, 0); return d; };
    at.type = 'datetime-local'; at.value = local(new Date(Date.now() + 36e5));
    for (const [name, d] of [['In 1 hour', new Date(Date.now() + 36e5)], ['Today 18:00', day(0, 18)], ['Tomorrow 8:00', day(1, 8)]]) {
      if (d < Date.now()) continue;
      const b = el('button', '', name); b.type = 'button'; b.onclick = () => { at.value = local(d); }; chips.append(b);
    }
    const send = (mode, t) => { s.close(); deliver((c, text, names) => call('post', { path: '/v1/chats/' + c.id + '/schedule', body: { text, files: names, mode, at: t } }), true); };
    re.type = go.type = 'button';
    re.onclick = () => send('reset');
    go.onclick = () => { const t = new Date(at.value).getTime(); if (t > Date.now()) send('time', t / 1000); else toast('Choose a time that is still to come'); };
    s.form.append(re, at, chips, go, el('div', 'info', 'Your Mac sends it then. It has to be on and awake.'));
  }

  // ---- model and effort of this chat
  const MODELS = Ph.MODELS = { opus: 'Opus', sonnet: 'Sonnet', haiku: 'Haiku' };
  const EFFORTS = Ph.EFFORTS = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max' };
  /** One row of choices; the first is the default. */
  Ph.choice = (label, names, value, first, set) => {
    const w = el('div'), row = el('div', 'chips');
    for (const [v, n] of [...(first ? [['', first]] : []), ...Object.entries(names)]) {
      const b = el('button', v === (value || '') ? 'on' : '', n); b.type = 'button';
      b.setAttribute('aria-pressed', v === (value || ''));
      b.onclick = async () => {
        const was = row.querySelector('.on');
        if (was === b) return;
        if (was) was.classList.remove('on');
        b.classList.add('on');
        try { await set(v); } catch (e) { b.classList.remove('on'); if (was) was.classList.add('on'); toast(e.message); }
      };
      row.append(b);
    }
    w.append(el('label', '', label), row);
    return w;
  };
  async function modelSheet() {
    const s = Ph.sheet('Model and effort'), c = S.chat, d = S.data || {};
    const set = async (body) => {
      await ensure();
      const r = await call('post', { path: '/v1/chats/' + c.id, body });
      if (S.data) Object.assign(S.data, { model: r.model, effort: r.effort });
      Ph.refresh();
    };
    s.form.append(Ph.choice('Model', MODELS, d.model, 'Default', (model) => set({ model })), Ph.choice('Effort', EFFORTS, d.effort, 'Default', (effort) => set({ effort })),
      el('div', 'info', 'For this chat, from the next message. The defaults are in Settings.'));
  }
  $('#model').onclick = modelSheet;
  $('#more').onclick = () => {
    const d = S.data, c = d || S.chat, own = [['spark', 'Model and effort', modelSheet]];
    if (!S.chat.id || !d) Ph.actions(c.title || 'New chat', own); else Ph.chatMenu(d, own);
  };
  $('#restore').onclick = async () => { try { await Ph.edit(S.chat, { deleted: false }); } catch (e) { toast(e.message); } };
  $('#stop').onclick = async () => { try { await call('post', { path: path('stop') }); } catch (e) { toast(e.message); } Ph.refresh(); };

  // ---- messages
  const copy = async (text) => { await call('copy', { text }); toast('Copied'); };
  function md(src) {
    const d = el('div', 'md');
    d.innerHTML = window.renderMarkdown(src);  // escapes everything itself
    d.querySelectorAll('.path').forEach((p) => { p.removeAttribute('title'); p.classList.remove('path'); });  // files are on the Mac
    d.querySelectorAll('.copy-code').forEach((b) => { b.onclick = () => copy(b.closest('.code').querySelector('pre').textContent); });
    return d;
  }
  function bubble(text, names, label) {
    const u = el('div', 'user');
    if (label) u.append(el('div', 'label', label));
    if (text) u.append(el('div', 'bubble', text));
    if (names && names.length) u.append(el('div', 'label', names.join(' · ')));
    return u;
  }
  function waiting(text, names, label, buttons, bad) {
    const w = bubble(text, names, label), r = el('div', 'acts');
    w.classList.add('wait'); if (bad) w.classList.add('bad');
    for (const [name, fn] of buttons) { const b = el('button', '', name); b.onclick = async () => { b.disabled = true; try { await fn(); } catch (e) { toast(e.message); } Ph.refresh(); }; r.append(b); }
    w.append(r);
    return w;
  }
  const mark = (st) => st === 'running' ? el('span', 'spin') : el('span', 'mk', st === 'error' ? '✕' : st === 'done' ? '✓' : '');
  function stepRow(b) {
    const r = el('div', 'step' + (b.status === 'error' ? ' err' : '')), t = el('span', 'txt', b.label);
    if (b.detail) t.append(el('span', 'det', b.detail));
    r.append(t, mark(b.status));
    return r;
  }
  function fold(id, cls) {
    const d = el('details', cls); d.open = open.has(id);
    d.ontoggle = () => { if (d.open) open.add(id); else open.delete(id); };
    return d;
  }
  function steps(list, live, id) {
    const box = fold(id, 'steps'), tools = list.filter((b) => !b.thinking), errs = tools.filter((b) => b.status === 'error').length;
    const thought = list.reduce((n, b) => n + (b.thinking ? Number(b.secs) || 0 : 0), 0), n = tools.length + (tools.length === 1 ? ' step' : ' steps');
    box.append(el('summary', '', !tools.length ? (live ? 'Thinking' : 'Thought' + (thought ? ' for ' + secs(thought) : ''))
      : live ? 'Working · ' + n : n + (errs ? ' · ' + errs + ' failed' : '') + (thought >= 5 ? ' · thought ' + secs(thought) : '')));
    for (const b of list) box.append(stepRow(b));
    return box;
  }
  function agentCard(b, running, id) {
    const a = b.agent, st = b.status === 'running' && !running ? '' : b.status, box = fold(id, 'agent'), head = el('summary');
    const n = a.steps.length || a.tools || 0, t = a.start ? Math.max(0, Math.round((a.end || Date.now() / 1000) - a.start)) : 0;
    const name = el('span', 'txt', a.name || b.label || 'Sub-agent');
    name.append(el('span', 'det', a.desc || b.detail || ''));
    if (st === 'running' && a.activity) name.append(el('span', 'det live', a.activity));
    head.append(name, el('span', 'num', (n ? n + (n === 1 ? ' step' : ' steps') : '') + (t ? ' · ' + secs(t) : '')), mark(st));
    box.append(head);
    if (a.prompt) box.append(el('h4', '', 'Task'), el('div', 'task', a.prompt));
    if (a.steps.length) box.append(el('h4', '', 'Steps'), ...a.steps.map(stepRow));
    if (a.report) box.append(el('h4', '', 'Report'), md(a.report));
    return box;
  }
  function reply(m, i, running) {
    const a = el('div', 'assistant');
    let group = [], first = 0;
    const flush = (live) => { if (group.length) a.append(steps(group, live, i + ':' + first)); group = []; };
    m.blocks.forEach((b, j) => {
      if (b.type === 'tool' && !b.agent && !(b.approval && b.status === 'running')) { if (!group.length) first = j; group.push(b); return; }
      if (b.type === 'text' && !b.text) return;
      flush(false);
      if (b.agent) a.append(agentCard(b, running, i + ':' + j));
      else if (b.approval) a.append(el('div', 'needs', 'Needs your OK on the Mac: ' + b.label));
      else if (b.type === 'user') a.append(bubble(b.text));
      else a.append(md(b.text));
    });
    flush(running);
    for (const q of m.queued || []) a.append(bubble(q));
    if (m.error) a.append(el('div', 'error', m.error));
    const text = m.blocks.filter((b) => b.type === 'text' && b.text).map((b) => b.text).join('\n\n');
    if (text && !running) { const b = el('button', 'copy'); b.append(icon('copy'), el('span', '', 'Copy')); b.onclick = () => copy(text); a.append(b); }
    return a;
  }
  const IDEAS = ['What did I forget? Check my mail and WhatsApp for anything I still need to answer or do.', 'What’s on my calendar for the next two weeks, and is anything clashing?',
    'Find all deadlines in my recent emails and list them by date.', 'Help me write an email to '];
  function empty(box) {
    if (S.chat.id) { box.append(el('p', 'empty', S.data ? 'Write something.' : S.online === false ? 'This chat isn’t stored on the phone yet.' : 'Loading…')); return; }
    const w = el('div', 'ideas'); w.append(el('h3', '', 'What can I do for you?'));
    for (const t of IDEAS) { const b = el('button', '', t.trim() + (t.endsWith(' ') ? ' …' : '')); b.onclick = () => { input.value = t; grow(); input.focus(); }; w.append(b); }
    w.append(el('p', 'info', 'It runs on your Mac as soon as the Mac is reachable and you have credits.'));
    box.append(w);
  }

  function draw() {
    const d = S.data, out = mine(), run = d && d.runs;
    $('#title').textContent = (d && d.title) || (S.chat && S.chat.title) || 'New chat';
    $('#model').textContent = run ? (MODELS[run.model] || 'Claude Code default') + (run.effort ? ' · ' + (EFFORTS[run.effort] || run.effort) : '') : S.chat.id ? '' : 'Default model';
    $('#chat-net').textContent = S.chat.id ? Ph.netText() : '';
    $('#stop').hidden = !(d && d.running && S.online);
    $('#gone').hidden = !(d && d.deleted); $('#composer').hidden = !!(d && d.deleted);
    const now = JSON.stringify([key(), d, out, S.online]);
    if (now === drawn) return;
    const sel = window.getSelection();
    if (drawn && sel && !sel.isCollapsed && $('#msgs').contains(sel.anchorNode)) return;  // text is being selected: draw on the next round
    drawn = now;
    const box = $('#msgs'), y = box.scrollTop, bottom = stick || box.scrollHeight - y - box.clientHeight < 80 || !box.childElementCount;
    stick = false;
    box.textContent = '';
    const msgs = (d && d.messages) || [];
    msgs.forEach((m, i) => box.append(m.role === 'user' ? bubble(m.text, m.files) : reply(m, i, d.running && i === msgs.length - 1)));
    if (d && d.running) box.append(el('div', 'working', ((msgs[msgs.length - 1] || {}).activity || 'Working') + '…'));
    for (const s of (d && d.scheduled) || []) {
      const due = s.at * 1000 <= Date.now(), to = path('waiting/' + s.id);
      const label = s.mode === 'reset' ? 'Waiting for credits · ' + (s.window === 'away' ? 'Claude is signed out or offline on the Mac, keeps trying' : due ? 'next in line' : 'runs ' + clock(s.at * 1000)) : 'Scheduled · ' + clock(s.at * 1000);
      box.append(waiting(s.text, s.files, label, [['Send now', () => call('post', { path: to, body: { action: 'now' } })], ['Cancel', () => call('post', { path: to, body: { action: 'cancel' } })]]));
    }
    for (const i of out) box.append(waiting(i.text, i.files, i.error ? 'Not sent: ' + i.error : 'Saved on this phone · sent once you are on the same Wi-Fi as your Mac',
      [['Cancel', () => call('drop', { id: i.id })]], !!i.error));
    if (!box.childElementCount) empty(box);
    box.scrollTop = bottom ? box.scrollHeight : y;
  }
  new ResizeObserver(() => { const b = $('#msgs'); if (S.view === 'chat' && document.activeElement === input) b.scrollTop = b.scrollHeight; }).observe($('#msgs'));

  Ph.views.chat = {
    async fetch(run) {
      const id = S.chat.id;
      if (!id) { S.online = null; return 0; }
      const r = await call('get', { path: '/v1/chats/' + id });
      if (run !== S.run || S.view !== 'chat' || S.chat.id !== id) return 0;
      Ph.online(r);
      if (r.data) S.data = r.data;
      return r.online ? (r.data.running ? 2 : r.data.scheduled.length ? 5 : 0) : 0;
    },
    draw,
    back() { Ph.tab('list'); return true; },
    picked(k, name, n) { files().push({ key: k, name, size: n }); drawFiles(); grow(); },
    heard(text) { Ph.insert(input, text); grow(); },
    leave() { keepDraft(); S.chat = null; S.data = null; },
  };
})();
