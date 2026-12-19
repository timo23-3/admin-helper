// To-do list (button "To do", top right; ⌘J; shown in a window of dock.js) and the Catch-up chat (sidebar entry, "Check now").
// Data: GET/POST /api/todos, PATCH/DELETE /api/todos/<id>, POST /api/tracker[/check]. The helper edits the
// same list with bin/todo, so the panel polls and redraws when something changed.
(() => {
  'use strict';
  const AH = window.AH;
  if (!AH) return;
  const $ = (s) => document.querySelector(s);
  const esc = window.escapeHtml;
  const el = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; };

  const IC = {
    check: '<svg viewBox="0 0 24 24"><path d="M6 12.5l4 4L18 8"/></svg>',
    mail: '<svg viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 7l9 6 9-6"/></svg>',
    whatsapp: '<svg viewBox="0 0 24 24"><path d="M21 12a8.5 8.5 0 0 1-12.6 7.4L3 21l1.6-5.2A8.5 8.5 0 1 1 21 12z"/></svg>',
    calendar: '<svg viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/></svg>',
    other: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="3"/></svg>',
    ask: '<svg viewBox="0 0 24 24"><path d="M21 12a8.5 8.5 0 0 1-12.6 7.4L3 21l1.6-5.2A8.5 8.5 0 1 1 21 12z"/><path d="M12 8.5v7M8.5 12h7"/></svg>',
    open: '<svg viewBox="0 0 24 24"><path d="M14 4h6v6M20 4l-8 8M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/></svg>',
    chev: '<svg class="chev" viewBox="0 0 24 24"><path d="M9 6l6 6-6 6"/></svg>',
    move: '<svg viewBox="0 0 24 24"><path d="M12 3v18M3 12h18M12 3l-3 3M12 3l3 3M12 21l-3-3M12 21l3-3M3 12l3-3M3 12l3 3M21 12l-3-3M21 12l-3 3"/></svg>',
    later: '<svg viewBox="0 0 24 24"><path d="M6 3h12M6 21h12M7 3v3a5 5 0 0 0 10 0V3M7 21v-3a5 5 0 0 1 10 0v3"/></svg>',
  };
  const T = {
    items: [], lastCheck: null, tracker: null, raw: '', expanded: null, showDone: false, pending: false, nyOpen: null,
    full: false,   // full screen: groups as columns (set by dock.js)
    seenAt: Number(localStorage.getItem('todoSeen') || 0),
  };
  const panel = $('#todo-panel'), list = $('#tp-list');

  // ---------------------------------------------------------------- dates
  const today0 = () => { const t = new Date(); return new Date(t.getFullYear(), t.getMonth(), t.getDate()); };
  const parseDay = (d) => { const [y, m, dd] = d.split('-').map(Number); return new Date(y, m - 1, dd); };
  const dayDiff = (d) => Math.round((parseDay(d) - today0()) / 864e5);
  function fmtDay(d) {
    const x = parseDay(d);
    const o = { weekday: 'short', day: 'numeric', month: 'short' };
    if (x.getFullYear() !== new Date().getFullYear()) o.year = 'numeric';
    return x.toLocaleDateString('en-GB', o).replace(',', '');
  }
  function dueLabel(d) {
    const n = dayDiff(d);
    if (n < 0) return 'Overdue · ' + fmtDay(d);
    if (n === 0) return 'Today';
    if (n === 1) return 'Tomorrow';
    return fmtDay(d);
  }
  // "Not yet": coming up, but can't be done yet (waiting for something, or its not-before day is ahead)
  const notYet = (it) => it.status === 'open' && !isHidden(it) && (!!it.waiting || (!!it.not_before && dayDiff(it.not_before) > 0));
  function notYetLabel(it) {
    const bits = [];
    if (it.not_before && dayDiff(it.not_before) > 0) bits.push('From ' + fmtDay(it.not_before));
    if (it.waiting) bits.push((bits.length ? 'waiting for ' : 'Waiting for ') + it.waiting);
    return bits.join(' · ');
  }
  const SECTIONS = ['Overdue', 'Today', 'Next 7 days', 'Later', 'No date', 'Not yet', 'Hidden', 'Agent'];
  // sections can be folded; "Agent" (items the helper does itself) starts folded
  const FOLD_KEY = 'ah.todo.folds';
  const folds = (() => { try { return JSON.parse(localStorage.getItem(FOLD_KEY)) || {}; } catch (e) { return {}; } })();
  const isFolded = (s) => (s in folds ? folds[s] : s === 'Agent');
  const isHidden = (it) => it.topic === 'hidden';  // hidden entirely when Settings → Show hidden is off
  function section(it) {
    if (isHidden(it)) return 'Hidden';
    if (it.agent) return 'Agent';
    if (notYet(it)) return 'Not yet';
    if (!it.due) return 'No date';
    const n = dayDiff(it.due);
    return n < 0 ? 'Overdue' : n === 0 ? 'Today' : n <= 7 ? 'Next 7 days' : 'Later';
  }
  function fmtWhen(ts) {
    if (!ts) return 'never';
    const d = new Date(ts * 1000);
    const n = Math.round((today0() - new Date(d.getFullYear(), d.getMonth(), d.getDate())) / 864e5);
    const hm = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
    return (n === 0 ? 'today' : n === 1 ? 'yesterday' : d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' }).replace(',', '')) + ' ' + hm;
  }

  // ---------------------------------------------------------------- data
  async function poll() {
    let d;
    try { d = await AH.api('GET', '/api/todos'); } catch (e) { return; }
    const raw = JSON.stringify(d);
    if (raw === T.raw) return;
    T.raw = raw; T.items = d.items || []; T.apps = d.show_hidden !== false;
    if (!T.apps) T.items = T.items.filter((x) => !isHidden(x)); T.lastCheck = d.last_check; T.tracker = d.tracker;
    render();
  }
  async function patch(id, body) {
    const it = T.items.find((x) => x.id === id);
    if (it) { Object.assign(it, body); if ('status' in body) it.closed = body.status === 'open' ? null : Date.now() / 1000; }
    render();
    try { await AH.api('PATCH', '/api/todos/' + id, body); } catch (e) { AH.toast(e.message); }
    T.raw = ''; poll();
  }
  // several edits at once (drag and drop): update locally, one redraw, then save in parallel
  async function patchMany(changes) {
    for (const [id, body] of changes) { const it = T.items.find((x) => x.id === id); if (it) Object.assign(it, body); }
    render();
    try { await Promise.all(changes.map(([id, body]) => AH.api('PATCH', '/api/todos/' + id, body))); } catch (e) { AH.toast(e.message); }
    T.raw = ''; poll();
  }
  const isNew = (it) => it.by === 'helper' && it.status === 'open' && it.created > T.seenAt;

  // ---------------------------------------------------------------- render
  function render() {
    renderChrome();
    if (!panel.classList.contains('shown') || T.dragging) return;
    // don't redraw under the user's cursor while they edit; the next poll catches up
    const a = document.activeElement;
    if (a && list.contains(a) && /INPUT|TEXTAREA/.test(a.tagName)) { T.raw = ''; return; }
    const open = T.items.filter((i) => i.status === 'open')
      .sort((x, y) => ((x.order ?? 1e9) - (y.order ?? 1e9)) || (x.due || '9999').localeCompare(y.due || '9999') || y.created - x.created);
    const closed = T.items.filter((i) => i.status !== 'open').sort((x, y) => (y.closed || 0) - (x.closed || 0));
    list.innerHTML = '';
    if (!open.some((i) => !notYet(i) && !i.agent && !isHidden(i))) {
      list.append(el('div', 'tp-empty', open.some((i) => !i.agent) ? 'Nothing you can do right now.' : T.items.length ? 'All done. Nice.' :
        'Nothing here yet. Add something above, or press <b>Check for new stuff</b> and the helper collects what needs your attention from mail, WhatsApp and your calendar.'));
    }
    const groups = {};
    const wide = T.full;
    list.classList.toggle('full', wide);
    for (const it of open) (groups[section(it)] = groups[section(it)] || []).push(it);
    if (groups['Not yet']) groups['Not yet'].sort((x, y) => (x.not_before || x.due || '9999').localeCompare(y.not_before || y.due || '9999') || x.id - y.id);
    for (const s of SECTIONS) {
      if (!groups[s]) continue;
      const fold = isFolded(s);
      const h = el('button', 'tp-group' + (s === 'Overdue' ? ' overdue' : s === 'Not yet' ? ' notyet' : s === 'Agent' ? ' agent' : '') + (fold ? '' : ' open'),
        IC.chev + '<span>' + esc(s) + '</span><span class="tp-group-n">' + groups[s].length + '</span>');
      if (s === 'Not yet') { h.title = "Coming up, but you can't do these yet"; h.append(el('span', 'tp-group-hint', "can't be done yet")); }
      if (s === 'Hidden') { h.title = 'Settings → Show hidden'; }
      if (s === 'Agent') { h.title = 'The helper does these itself during the next catch-up check'; h.append(el('span', 'tp-group-hint', 'the helper does these')); }
      h.onclick = () => { folds[s] = !fold; try { localStorage.setItem(FOLD_KEY, JSON.stringify(folds)); } catch (e) {} render(); };
      let host = list;
      if (wide) { host = el('section', 'tp-col' + (s === 'Overdue' ? ' overdue' : s === 'Not yet' ? ' notyet' : s === 'Agent' ? ' agent' : '')); host.dataset.section = s; list.append(host); }
      host.append(h);
      if (!fold) for (const it of groups[s]) host.append(itemEl(it));
    }
    if (closed.length) {
      const tg = el('button', 'tp-done-toggle' + (T.showDone ? ' open' : ''), IC.chev + '<span>Done and dismissed (' + closed.length + ')</span>');
      tg.onclick = () => { T.showDone = !T.showDone; render(); };
      list.append(tg);
      if (T.showDone) for (const it of closed) list.append(itemEl(it));
    }
  }
  function renderChrome() {
    const all = T.items.filter((i) => i.status === 'open' && !i.agent && !isHidden(i));  // hidden items have their own section, not in the badge
    const open = all.filter((i) => !notYet(i));  // the badge and counts are what they can act on now
    const later = all.length - open.length;
    const cnt = $('#todo-count');
    cnt.textContent = open.length || '';
    cnt.hidden = !open.length;
    const fresh = open.some(isNew);
    cnt.classList.toggle('new', fresh);
    const overdue = open.filter((i) => i.due && dayDiff(i.due) < 0).length;
    $('#todo-btn').title = 'To-do list (⌘J)' + (open.length ? ' · ' + open.length + ' open' : '') + (overdue ? ', ' + overdue + ' overdue' : '') + (fresh ? ' · new from the helper' : '');
    $('#tp-sub').textContent = open.length + ' open' + (overdue ? ' · ' + overdue + ' overdue' : '') + (later ? ' · ' + later + ' not yet' : '');
    if (AH.dock.term) AH.dock.update();
    const running = !!(T.tracker && T.tracker.running);
    for (const b of [$('#tp-check'), $('#catchup-now'), $('#catchup-first')]) {
      b.classList.toggle('busy', running);
      b.querySelector('.lbl').textContent = running ? 'Checking…' : b.dataset.label;
    }
    $('#tp-last').textContent = 'Last check: ' + fmtWhen(T.lastCheck);
    const here = !!(T.tracker && location.hash === '#' + T.tracker.id);
    $('#catchup').classList.toggle('active', here);
    $('#catchup').querySelector('.dot').hidden = !running;
    $('#catchup-now').hidden = !here;
    $('#app').classList.toggle('in-catchup', here);
  }
  function srcLine(it) {
    const bits = [];
    if (it.from) bits.push(esc(it.from));
    else if (it.source) bits.push(esc({ mail: 'Mail', whatsapp: 'WhatsApp', calendar: 'Calendar' }[it.source] || it.source));
    return bits.length ? '<span class="td-src">' + (IC[it.source] || '') + bits.join(' · ') + '</span>' : '';
  }
  function itemEl(it) {
    const done = it.status !== 'open';
    const ny = notYet(it);
    const row = el('div', 'td-item' + (done ? ' closed ' + it.status : '') + (ny ? ' notyet' : '') + (isNew(it) ? ' new' : '') + (T.expanded === it.id ? ' expanded' : ''));
    row.dataset.id = it.id;
    const ck = el('button', 'td-check', done && it.status === 'done' ? IC.check : '');
    ck.title = done ? 'Mark as not done' : 'Done';
    ck.onclick = (e) => {
      e.stopPropagation();
      if (!done) { row.classList.add('ticking'); setTimeout(() => patch(it.id, { status: 'done' }), 260); } else patch(it.id, { status: 'open' });
    };
    row.append(ck);
    const body = el('div', 'td-body');
    let meta = '';
    if (ny) meta += '<span class="td-later">' + IC.later + esc(notYetLabel(it)) + '</span>';
    if (it.due && !done) meta += '<span class="td-due' + (dayDiff(it.due) < 0 ? ' overdue' : dayDiff(it.due) <= 1 ? ' soon' : '') + '">' + (ny ? 'Due ' : '') + esc(dueLabel(it.due)) + '</span>';
    meta += srcLine(it);
    if (done) meta += '<span class="td-src">' + (it.status === 'dismissed' ? 'Dismissed' : 'Done') + ' ' + esc(fmtWhen(it.closed)) + '</span>';
    body.innerHTML = '<div class="td-text">' + esc(it.text) + '</div>' + (meta ? '<div class="td-meta">' + meta + '</div>' : '') +
      (it.notes && T.expanded !== it.id ? '<div class="td-notes">' + esc(it.notes) + '</div>' : '');
    body.onclick = (e) => {
      e.stopPropagation();
      if (T.expanded === it.id) { collapse(); return; }
      if (document.activeElement && list.contains(document.activeElement)) document.activeElement.blur();  // saves the item being edited
      T.expanded = it.id; render();
      const t = list.querySelector('.td-e-text'); if (t) t.focus();
    };
    row.append(body);
    if (!done) {
      const ask = el('button', 'td-ask', IC.ask);
      ask.title = 'Ask the helper about this';
      ask.onclick = (e) => { e.stopPropagation(); askHelper(it); };
      row.append(ask);
      if (T.full && !narrow()) {
        const mv = el('button', 'td-move', IC.move);
        mv.title = 'Hold and drag to move';
        mv.addEventListener('pointerdown', (e) => startDrag(e, it, row));
        row.append(mv);
      }
    }
    if (T.expanded === it.id) row.append(editor(it));
    return row;
  }
  // ---------------------------------------------------------------- drag and drop (full screen only)
  // Hold the move button and drag. Inside a column = reorder (saved as `order`). Into another column = also change
  // the to-do: Today / Next 7 days / Later / No date set the due date, Agent hands it to the helper. Overdue and
  // "Not yet" can't be dropped into (they follow from the dates / waiting).
  const iso = (d) => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  const inDays = (n) => { const d = today0(); d.setDate(d.getDate() + n); return iso(d); };
  const NODROP = ['Overdue', 'Hidden'];
  function startDrag(e, it, row) {
    if (e.button !== 0) return;
    e.preventDefault(); e.stopPropagation();
    const mv = e.currentTarget;
    try { mv.setPointerCapture(e.pointerId); } catch (x) {}
    const from = section(it);
    T.dragging = true;
    const r = row.getBoundingClientRect();
    const ghost = row.cloneNode(true);
    ghost.classList.add('td-ghost'); ghost.classList.remove('expanded');
    ghost.style.width = r.width + 'px';
    document.body.append(ghost);
    const dx = e.clientX - r.left, dy = e.clientY - r.top;
    const place = (ev) => { ghost.style.left = (ev.clientX - dx) + 'px'; ghost.style.top = (ev.clientY - dy) + 'px'; };
    place(e);
    row.classList.add('dragging'); list.classList.add('dragmode');
    document.body.style.userSelect = 'none';
    // empty sections need a target too, while dragging
    const have = new Set([...list.querySelectorAll('.tp-col')].map((c) => c.dataset.section));
    for (const s of SECTIONS) {
      if (have.has(s) || NODROP.includes(s)) continue;
      const c = el('section', 'tp-col tmp'); c.dataset.section = s;
      c.append(el('div', 'tp-group open', '<span>' + esc(s) + '</span>'));
      const after = [...list.querySelectorAll('.tp-col')].find((x) => SECTIONS.indexOf(x.dataset.section) > SECTIONS.indexOf(s));
      list.insertBefore(c, after || list.querySelector('.tp-done-toggle') || null);
    }
    for (const c of list.querySelectorAll('.tp-col')) c.classList.toggle('nodrop', NODROP.includes(c.dataset.section) && c.dataset.section !== from);
    const marker = el('div', 'td-drop');
    let target = null;
    const move = (ev) => {
      place(ev);
      marker.remove(); target = null;
      const under = document.elementFromPoint(ev.clientX, ev.clientY);
      const col = under && under.closest('.tp-col');
      if (!col || col.classList.contains('nodrop')) return;
      const items = [...col.querySelectorAll(':scope > .td-item')].filter((x) => x !== row);
      let idx = items.length;
      for (let i = 0; i < items.length; i++) { const b = items[i].getBoundingClientRect(); if (ev.clientY < b.top + b.height / 2) { idx = i; break; } }
      if (idx < items.length) col.insertBefore(marker, items[idx]); else col.append(marker);
      target = { sec: col.dataset.section, ids: items.map((x) => Number(x.dataset.id)), idx };
    };
    const end = (ev, ok) => {
      mv.removeEventListener('pointermove', move); mv.removeEventListener('pointerup', up); mv.removeEventListener('pointercancel', cancel);
      document.removeEventListener('keydown', key, true);
      try { mv.releasePointerCapture(ev.pointerId); } catch (x) {}
      ghost.remove(); marker.remove(); row.classList.remove('dragging'); list.classList.remove('dragmode');
      document.body.style.userSelect = '';
      T.dragging = false;
      if (ok && target) drop(it, from, target); else render();
    };
    const up = (ev) => end(ev, true), cancel = (ev) => end(ev, false);
    const key = (ev) => { if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); end(e, false); } };
    mv.addEventListener('pointermove', move); mv.addEventListener('pointerup', up); mv.addEventListener('pointercancel', cancel);
    document.addEventListener('keydown', key, true);
  }
  // Dropped into "Not yet": pick the day it becomes a to-do. A start date in the text ("starts 12 Jan", "opens 3 February",
  // "from 2027-01-12") means 7 days before it, so there is notice; otherwise 2 weeks, or a week before the due date.
  // English by default. Extra languages or phrases come from the optional, git-ignored file static/local/date-hints.json:
  //   { "months": { "enero": 1, "febrero": 2 }, "start_words": ["desde", "a partir de"] }
  const MONTHS = { jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4, may: 5, jun: 6, june: 6,
    jul: 7, july: 7, aug: 8, august: 8, sep: 9, sept: 9, september: 9, oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12 };
  const START_WORDS = ['start\\w*', 'begin\\w*', 'from', 'opens?', 'opening', 'earliest', 'not before', 'available', 'as of'];
  let MON = '', START_KW = null;
  const reEsc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  function buildDateHints() {
    MON = '(' + Object.keys(MONTHS).sort((x, y) => y.length - x.length).map(reEsc).join('|') + ')';
    START_KW = new RegExp('(?:^|\\s|\\W)(' + START_WORDS.join('|') + ')\\W{0,12}$', 'i');
  }
  buildDateHints();
  fetch('/static/local/date-hints.json').then((r) => (r.ok ? r.json() : null)).then((h) => {
    if (!h) return;
    for (const [k, v] of Object.entries(h.months || {})) if (v >= 1 && v <= 12) MONTHS[String(k).toLowerCase()] = v;
    for (const w of h.start_words || []) if (typeof w === 'string' && w) START_WORDS.push(w);
    buildDateHints();
  }).catch(() => {});
  function findStartDate(text) {
    const found = [];
    const add = (idx, y, m, d) => {
      if (!(m >= 1 && m <= 12 && d >= 1 && d <= 31)) return;
      const t0 = today0();
      let dt = new Date(y || t0.getFullYear(), m - 1, d);
      if (!y && dt < t0) dt = new Date(t0.getFullYear() + 1, m - 1, d);
      if (dt.getMonth() !== m - 1) return;
      found.push({ idx, date: iso(dt) });
    };
    let m;
    const iso1 = /(\d{4})-(\d{2})-(\d{2})/g;
    while ((m = iso1.exec(text))) add(m.index, +m[1], +m[2], +m[3]);
    const dmy = /(\d{1,2})\.(\d{1,2})\.(\d{4}|\d{2})?/g;
    while ((m = dmy.exec(text))) add(m.index, m[3] ? (m[3].length === 2 ? 2000 + +m[3] : +m[3]) : 0, +m[2], +m[1]);
    const dmon = new RegExp('(\\d{1,2})(?:st|nd|rd|th)?\\.?\\s*' + MON + '\\b\\.?(?:,?\\s*(\\d{4}))?', 'gi');
    while ((m = dmon.exec(text))) add(m.index, m[3] ? +m[3] : 0, MONTHS[m[2].toLowerCase()] || 0, +m[1]);
    const mond = new RegExp('\\b' + MON + '\\b\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b(?:,?\\s*(\\d{4}))?', 'gi');
    while ((m = mond.exec(text))) add(m.index, m[3] ? +m[3] : 0, MONTHS[m[1].toLowerCase()] || 0, +m[2]);
    const tmrw = iso(new Date(today0().getTime() + 864e5 + 3e6));
    return found.filter((f) => START_KW.test(text.slice(Math.max(0, f.idx - 30), f.idx)) && f.date >= tmrw)
      .sort((a, b) => a.date.localeCompare(b.date))[0] || null;
  }
  function notYetDate(it) {
    const start = findStartDate((it.text || '') + '\n' + (it.notes || ''));
    const addDays = (d, n) => { const x = parseDay(d); x.setDate(x.getDate() + n); return iso(x); };
    if (start) {
      const nb = addDays(start.date, -7);
      if (dayDiff(nb) < 1) return { error: 'The start (' + fmtDay(start.date) + ') is less than a week away, so it is already time to look at it.' };
      return { date: nb, why: '7 days before the start on ' + fmtDay(start.date) };
    }
    if (it.due) {
      const nb = addDays(it.due, -7);
      if (dayDiff(nb) >= 1) return { date: dayDiff(nb) < 14 ? nb : inDays(14), why: dayDiff(nb) < 14 ? '7 days before its due date' : '2 weeks' };
      return { date: inDays(1), why: 'tomorrow, as it is due soon' };
    }
    return { date: inDays(14), why: '2 weeks' };
  }
  function drop(it, from, t) {
    const body = {};
    if (t.sec === 'Not yet' && from !== 'Not yet') {
      const r = notYetDate(it);
      if (r.error) { AH.toast(r.error); render(); return; }
      AH.toast('Not yet until ' + fmtDay(r.date) + ' (' + r.why + ')');
      patchMany([[it.id, Object.assign({ not_before: r.date }, from === 'Agent' ? { agent: false } : {})]]);
      return;
    }
    if (t.sec === 'Not yet') { render(); return; }
    if (t.sec !== from) {
      if (t.sec === 'Today') body.due = inDays(0);
      else if (t.sec === 'Next 7 days') body.due = inDays(1);
      else if (t.sec === 'Later') body.due = inDays(14);
      else if (t.sec === 'No date') body.due = null;
      if (t.sec === 'Agent') body.agent = true;
      if (from === 'Agent') body.agent = false;
      if (from === 'Not yet') { body.waiting = null; body.not_before = null; }
      body.order = null;
    }
    const ids = t.ids.slice(); ids.splice(t.idx, 0, it.id);
    const changes = [];
    ids.forEach((id, k) => {
      const cur = T.items.find((x) => x.id === id);
      const b = id === it.id ? Object.assign({}, body) : {};
      if (cur && cur.order !== k * 10) b.order = k * 10;
      if (Object.keys(b).length) changes.push([id, b]);
    });
    if (changes.length) patchMany(changes); else render();
  }
  function editor(it) {
    const ed = el('div', 'td-edit');
    const t = el('input', 'td-e-text'); t.value = it.text; t.placeholder = 'What needs doing';
    const n = el('textarea', 'td-e-notes'); n.value = it.notes || ''; n.placeholder = 'Notes'; n.rows = Math.max(2, (it.notes || '').split('\n').length + 1);
    const fit = () => { n.style.height = 'auto'; n.style.height = (n.scrollHeight + 2) + 'px'; };  // show the whole note, no inner scrolling
    n.addEventListener('input', fit); requestAnimationFrame(() => requestAnimationFrame(fit)); setTimeout(fit, 60);
    const due = el('input', 'td-e-due'); due.type = 'date'; due.value = it.due || '';
    t.addEventListener('change', () => { if (t.value.trim() && t.value.trim() !== it.text) patch(it.id, { text: t.value.trim() }); });
    n.addEventListener('change', () => { if (n.value !== (it.notes || '')) patch(it.id, { notes: n.value }); });
    due.addEventListener('change', () => patch(it.id, { due: due.value || null }));
    for (const x of [t, n]) x.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.preventDefault(); collapse(); }
      if (e.key === 'Enter' && x === t) { e.preventDefault(); t.blur(); collapse(); }
    });
    const dueRow = el('div', 'td-e-row');
    const lab = el('label', 'td-e-label', 'Due ');
    lab.append(due);
    dueRow.append(lab);
    if (it.due) { const clr = el('button', 'td-link', 'No date'); clr.onclick = () => patch(it.id, { due: null }); dueRow.append(clr); }
    // "Not yet": can't start before a day, or waiting for something (an invoice, a letter)
    const hasNy = !!(it.not_before || it.waiting);
    const nyRow = el('div', 'td-e-row td-e-ny');
    const nb = el('input', 'td-e-nb'); nb.type = 'date'; nb.value = it.not_before || '';
    const wt = el('input', 'td-e-wait'); wt.value = it.waiting || ''; wt.placeholder = 'Waiting for… (e.g. the invoice)';
    nb.addEventListener('change', () => patch(it.id, { not_before: nb.value || null }));
    wt.addEventListener('change', () => { if (wt.value.trim() !== (it.waiting || '')) patch(it.id, { waiting: wt.value.trim() || null }); });
    wt.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.preventDefault(); collapse(); }
      if (e.key === 'Enter') { e.preventDefault(); wt.blur(); }
    });
    const nbLab = el('label', 'td-e-label', 'Not before ');
    nbLab.append(nb);
    nyRow.append(nbLab, wt);
    if (hasNy) {
      const rd = el('button', 'td-link', 'Ready now');
      rd.title = 'Move it out of "Not yet"';
      rd.onclick = () => { T.nyOpen = null; patch(it.id, { not_before: null, waiting: null }); };
      nyRow.append(rd);
    } else if (it.status === 'open') {
      const ny = el('button', 'td-link', 'Not yet…');
      ny.title = "Something coming up that you can't do yet";
      ny.onclick = () => { T.nyOpen = it.id; render(); const w = list.querySelector('.td-e-wait'); if (w) w.focus(); };
      dueRow.append(ny);
    }
    nyRow.hidden = !(hasNy || T.nyOpen === it.id);
    const where = [];
    if (it.source) where.push({ mail: 'Mail', whatsapp: 'WhatsApp', calendar: 'Calendar', other: 'Other' }[it.source] || it.source);
    if (it.ref) where.push(it.ref);
    where.push((it.by === 'helper' ? 'added by the helper ' : 'added ') + fmtWhen(it.created));
    const acts = el('div', 'td-e-row acts');
    if (it.status === 'open') {
      const ask = el('button', 'td-btn', IC.ask + 'Ask the helper'); ask.onclick = () => askHelper(it); acts.append(ask);
    }
    if (it.chat && it.chat !== (location.hash || '').slice(1)) {
      const oc = el('button', 'td-btn', IC.open + 'Open its chat'); oc.onclick = () => { location.hash = it.chat; maybeClose(); }; acts.append(oc);
    }
    acts.append(el('span', 'grow'));
    if (it.ref && it.status === 'open') {
      const dis = el('button', 'td-btn quiet', 'Not relevant');
      dis.title = 'Hide it; the Catch-up check will not bring it up again';
      dis.onclick = () => { T.expanded = null; patch(it.id, { status: 'dismissed' }); };
      acts.append(dis);
    } else {
      const del = el('button', 'td-btn danger', 'Delete');
      del.onclick = async () => {
        T.expanded = null;
        T.items = T.items.filter((x) => x.id !== it.id); render();
        try { await AH.api('DELETE', '/api/todos/' + it.id); } catch (e) { AH.toast(e.message); }
        T.raw = ''; poll();
      };
      acts.append(del);
    }
    ed.append(t, n, dueRow, nyRow, el('div', 'td-where', esc(where.join(' · '))), acts);
    ed.addEventListener('click', (e) => e.stopPropagation());
    return ed;
  }
  function collapse() { T.expanded = null; T.nyOpen = null; if (document.activeElement) document.activeElement.blur(); setTimeout(render, 0); }
  // clicking elsewhere in the panel closes the open item
  panel.addEventListener('click', (e) => { if (T.expanded != null && !e.target.closest('.td-item.expanded')) collapse(); });

  function askHelper(it) {
    let t = 'Help me with this to-do: ' + it.text;
    if (it.due) t += ' (due ' + fmtDay(it.due) + ')';
    if (notYet(it)) t += '\nNot yet: ' + notYetLabel(it);
    if (it.notes) t += '\nNotes: ' + it.notes;
    const src = [it.source, it.from, it.ref].filter(Boolean).join(', ');
    if (src) t += '\nSource: ' + src;
    t += '\n(To-do #' + it.id + ' on my list: tick it off with `todo done ' + it.id + '` when it is done.)';
    AH.newChat();
    maybeClose();
    renderChrome();
    AH.fill(t);
    // the chat was hidden in full screen: measure again once the layout is back
    requestAnimationFrame(() => { AH.fill(t); setTimeout(() => AH.fill(t), 120); });
  }

  // ---------------------------------------------------------------- add
  $('#tp-add').addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = $('#tp-new').value.trim();
    if (!text || T.pending) return;
    T.pending = true;
    try {
      await AH.api('POST', '/api/todos', { text, due: $('#tp-new-due').value || null });
      $('#tp-new').value = ''; $('#tp-new-due').value = '';
      T.raw = ''; await poll();
    } catch (err) { AH.toast(err.message); } finally { T.pending = false; }
  });

  // ---------------------------------------------------------------- open/close
  // The panel is shown in one of the windows on the right; dock.js opens, closes and enlarges it and calls this.
  const narrow = () => window.innerWidth <= 1100;
  const seen = () => { T.seenAt = Date.now() / 1000; localStorage.setItem('todoSeen', String(T.seenAt)); renderChrome(); };
  function onLayout(visible, full) {
    const was = panel.classList.contains('shown');
    panel.classList.toggle('shown', visible);
    panel.classList.toggle('full', full);
    if (T.full !== full) { T.full = full; T.expanded = null; if (visible && was) render(); list.scrollTop = list.scrollLeft = 0; }
    if (visible && !was) {
      T.raw = ''; poll();
      // "new" marks stay visible while the panel is open; the badge counts them as seen from now on
      setTimeout(seen, 4000);
    } else if (!visible && was) { T.expanded = null; seen(); }
  }
  // after opening a chat from the panel: leave full screen so the chat is visible; on narrow windows close the overlay
  function maybeClose() { AH.dock.leave(); }
  AH.dock.todo = { el: () => panel, layout: onLayout, title: () => 'To do', sub: () => $('#tp-sub').textContent, editing: () => T.expanded != null };

  // ---------------------------------------------------------------- Catch-up chat
  async function check() {
    try {
      const r = await AH.api('POST', '/api/tracker/check');
      if (location.hash !== '#' + r.id) location.hash = r.id;
      if (!r.started) AH.toast('A check is already running');
      if (!T.full) maybeClose();  // in full screen the new items show up right in the overview
      T.raw = ''; setTimeout(poll, 600);
    } catch (e) { AH.toast(e.message); }
  }
  $('#tp-check').onclick = check;
  $('#catchup-now').onclick = check;
  $('#catchup-first').onclick = check;
  $('#catchup').onclick = async () => {
    // the first time it is opened, start with a check; later just open the chat
    if (!T.tracker || !T.tracker.used) { check(); }
    else location.hash = T.tracker.id;
    if (window.innerWidth <= 760) $('#app').classList.add('side-closed');
  };
  $('#tp-open-catchup').onclick = async () => {
    try { const r = await AH.api('POST', '/api/tracker'); location.hash = r.id; maybeClose(); } catch (e) { AH.toast(e.message); }
  };
  window.addEventListener('hashchange', renderChrome);

  // ---------------------------------------------------------------- boot
  poll();
  setInterval(() => { if (!document.hidden) poll(); }, 4000);
})();
