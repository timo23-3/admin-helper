/* The to-do section. Same list, grouping and rules as the Mac app (static/todo.js); the Mac keeps the data. */
(() => {
  'use strict';
  const { $, el, call, S } = window.Ph;
  const Ph = window.Ph;
  const T = { data: null, sheet: false, showDone: false };
  const FOLD_KEY = 'ah.todo.folds';
  const folds = (() => { try { return JSON.parse(localStorage.getItem(FOLD_KEY)) || {}; } catch (e) { return {}; } })();
  const isFolded = (s) => (s in folds ? folds[s] : s === 'Agent');
  const SECTIONS = ['Overdue', 'Today', 'Next 7 days', 'Later', 'No date', 'Not yet', 'Agent', 'Hidden'];
  const SOURCES = { mail: 'Mail', whatsapp: 'WhatsApp', calendar: 'Calendar', other: 'Other' };

  // ---- dates (days as YYYY-MM-DD, local time)
  const today0 = () => { const t = new Date(); return new Date(t.getFullYear(), t.getMonth(), t.getDate()); };
  const parseDay = (d) => { const [y, m, dd] = d.split('-').map(Number); return new Date(y, m - 1, dd); };
  const dayDiff = (d) => Math.round((parseDay(d) - today0()) / 864e5);
  const iso = (d) => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  const inDays = (n) => { const d = today0(); d.setDate(d.getDate() + n); return iso(d); };
  function fmtDay(d) {
    const x = parseDay(d), o = { weekday: 'short', day: 'numeric', month: 'short' };
    if (x.getFullYear() !== new Date().getFullYear()) o.year = 'numeric';
    return x.toLocaleDateString('en-GB', o).replace(',', '');
  }
  function dueLabel(d) {
    const n = dayDiff(d);
    return n < 0 ? 'Overdue · ' + fmtDay(d) : n === 0 ? 'Today' : n === 1 ? 'Tomorrow' : fmtDay(d);
  }
  function when(ts) {
    if (!ts) return '';
    const d = new Date(ts * 1000), n = Math.round((today0() - new Date(d.getFullYear(), d.getMonth(), d.getDate())) / 864e5);
    return (n === 0 ? 'today' : n === 1 ? 'yesterday' : d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' }).replace(',', ''));
  }

  // ---- grouping, the same rules as on the Mac
  const isHidden = (it) => it.topic === 'hidden';
  const notYet = (it) => it.status === 'open' && !isHidden(it) && (!!it.waiting || (!!it.not_before && dayDiff(it.not_before) > 0));
  function section(it) {
    if (isHidden(it)) return 'Hidden';
    if (it.agent) return 'Agent';
    if (notYet(it)) return 'Not yet';
    if (!it.due) return 'No date';
    const n = dayDiff(it.due);
    return n < 0 ? 'Overdue' : n === 0 ? 'Today' : n <= 7 ? 'Next 7 days' : 'Later';
  }
  function notYetLabel(it) {
    const bits = [];
    if (it.not_before && dayDiff(it.not_before) > 0) bits.push('From ' + fmtDay(it.not_before));
    if (it.waiting) bits.push((bits.length ? 'waiting for ' : 'Waiting for ') + it.waiting);
    return bits.join(' · ');
  }
  const items = () => (T.data && T.data.items) || [];

  // ---- list
  function draw() {
    const d = T.data, box = $('#todo-main');
    $('#todo-net').textContent = Ph.netText(' · changes need the Mac');
    const open = items().filter((i) => i.status === 'open')
      .sort((x, y) => ((x.order ?? 1e9) - (y.order ?? 1e9)) || (x.due || '9999').localeCompare(y.due || '9999') || y.created - x.created);
    const closed = items().filter((i) => i.status !== 'open').sort((x, y) => (y.closed || 0) - (x.closed || 0));
    const now = open.filter((i) => !notYet(i) && !i.agent && !isHidden(i));
    const overdue = now.filter((i) => i.due && dayDiff(i.due) < 0).length;
    $('#todo-sub').textContent = d ? now.length + ' open' + (overdue ? ' · ' + overdue + ' overdue' : '') : '';
    const y = box.scrollTop;
    box.textContent = '';
    if (!d) { box.append(el('p', 'empty', S.online === false ? 'Your Mac can’t be reached and nothing is saved here yet.' : 'Loading…')); return; }
    if (!now.length) box.append(el('p', 'empty', open.some((i) => !i.agent) ? 'Nothing you can do right now.' : items().length ? 'All done. Nice.' : 'No to-dos yet. Tap + To-do to add one.'));
    const groups = {};
    for (const it of open) (groups[section(it)] = groups[section(it)] || []).push(it);
    if (groups['Not yet']) groups['Not yet'].sort((x, y) => (x.not_before || x.due || '9999').localeCompare(y.not_before || y.due || '9999') || x.id - y.id);
    for (const s of SECTIONS) {
      if (!groups[s]) continue;
      const fold = isFolded(s);
      const h = el('button', 'tgroup' + (fold ? '' : ' open') + (s === 'Overdue' ? ' overdue' : ''));
      h.append(el('span', 'chev', '›'), el('span', '', s), el('span', 'n', String(groups[s].length)));
      if (s === 'Not yet') h.append(el('span', 'hint', 'can’t be done yet'));
      if (s === 'Agent') h.append(el('span', 'hint', 'the helper does these'));
      h.onclick = () => { folds[s] = !fold; try { localStorage.setItem(FOLD_KEY, JSON.stringify(folds)); } catch (e) { /* no storage */ } draw(); };
      box.append(h);
      if (!fold) for (const it of groups[s]) box.append(row(it));
    }
    if (closed.length) {
      const h = el('button', 'tgroup' + (T.showDone ? ' open' : ''));
      h.append(el('span', 'chev', '›'), el('span', '', 'Done and dismissed'), el('span', 'n', String(closed.length)));
      h.onclick = () => { T.showDone = !T.showDone; draw(); };
      box.append(h);
      if (T.showDone) for (const it of closed) box.append(row(it));
    }
    box.scrollTop = y;
  }

  function row(it) {
    const done = it.status !== 'open', ny = notYet(it);
    const r = el('div', 'todo' + (done ? ' ' + it.status : '') + (ny ? ' notyet' : '') + (it.by === 'helper' && !done ? ' fresh' : ''));
    const ck = el('button', 'check'), mark = el('i', '', it.status === 'done' ? '✓' : it.status === 'dismissed' ? '–' : '');
    ck.append(mark);
    ck.setAttribute('aria-label', done ? 'Mark as not done: ' + it.text : 'Done: ' + it.text);
    ck.onclick = () => patch(it, { status: done ? 'open' : 'done' });
    const b = el('button', 'body');
    b.append(el('span', 'text', it.text));
    const meta = el('span', 'meta');
    if (ny) meta.append(el('span', '', '⏳ ' + notYetLabel(it)));
    if (it.due && !done) meta.append(el('span', 'due' + (dayDiff(it.due) < 0 ? ' overdue' : dayDiff(it.due) <= 1 ? ' soon' : ''), (ny ? 'Due ' : '') + dueLabel(it.due)));
    const src = it.from || SOURCES[it.source] || it.source;
    if (src) meta.append(el('span', '', src));
    if (done) meta.append(el('span', '', (it.status === 'dismissed' ? 'Dismissed ' : 'Done ') + when(it.closed)));
    if (meta.childNodes.length) b.append(meta);
    if (it.notes) b.append(el('span', 'pre', it.notes.replace(/\s+/g, ' ')));
    b.onclick = () => sheet(it);
    r.append(ck, b);
    return r;
  }

  // ---- changes: shown at once, then saved on the Mac; a failure puts things back
  async function patch(it, body) {
    const before = JSON.parse(JSON.stringify(it));
    Object.assign(it, body);
    if ('status' in body) it.closed = body.status === 'open' ? null : Date.now() / 1000;
    draw();
    try { await call('post', { path: '/v1/todos/' + it.id, body }); } catch (e) { Object.assign(it, before); draw(); Ph.toast(e.message); return false; }
    Ph.refresh();
    return true;
  }

  // the first message of a chat about a to-do, the same as on the Mac
  function askText(it) {
    const src = [it.source, it.from, it.ref].filter(Boolean).join(', ');
    return 'Help me with this to-do: ' + it.text + (it.due ? ' (due ' + fmtDay(it.due) + ')' : '') + (notYet(it) ? '\nNot yet: ' + notYetLabel(it) : '') +
      (it.notes ? '\nNotes: ' + it.notes : '') + (src ? '\nSource: ' + src : '') +
      '\n(To-do #' + it.id + ' on my list: tick it off with `todo done ' + it.id + '` when it is done.)';
  }

  // ---- add / edit sheet
  function field(label, node) { const w = el('div'); w.append(el('label', '', label), node); return w; }
  function sheet(it) {
    if (T.sheet) return;
    T.sheet = true;
    const host = el('div'); host.id = 'sheet';
    const scrim = el('div', 'scrim'), form = el('form');
    host.append(scrim, form);
    const close = () => { T.sheet = false; host.remove(); };
    scrim.onclick = close;
    form.append(el('h2', '', it ? 'To-do' : 'New to-do'));
    const text = el('textarea'); text.rows = 2; text.maxLength = 500; text.value = it ? it.text : ''; text.placeholder = 'What needs doing?';
    form.append(field('Text', text));
    const due = el('input'); due.type = 'date'; due.value = (it && it.due) || '';
    const chips = el('div', 'chips');
    for (const [name, v] of [['Today', () => inDays(0)], ['Tomorrow', () => inDays(1)], ['Next week', () => inDays(7)], ['No date', () => '']]) {
      const c = el('button', '', name); c.type = 'button'; c.onclick = () => { due.value = v(); }; chips.append(c);
    }
    const dw = field('Due date', due); dw.append(chips); form.append(dw);
    const notes = el('textarea'); notes.rows = 4; notes.value = (it && it.notes) || ''; notes.placeholder = 'Notes';
    form.append(field('Notes', notes));
    const nb = el('input'); nb.type = 'date'; nb.value = (it && it.not_before) || '';
    const wt = el('input'); wt.value = (it && it.waiting) || ''; wt.placeholder = 'Waiting for…'; wt.maxLength = 300;
    const ny = el('details'); ny.append(el('summary', '', 'Not yet…'), field('Not before', nb), field('Waiting for', wt));
    if (it && (it.not_before || it.waiting)) ny.open = true;
    form.append(ny);
    if (it) {
      const info = [];
      const src = [it.from, SOURCES[it.source] || it.source].filter(Boolean);
      if (src.length) info.push('Source: ' + src.join(' · '));
      info.push((it.by === 'helper' ? 'Added by the helper ' : 'Added ') + when(it.created));
      form.append(el('div', 'info', info.join('\n')));
      form.lastChild.style.whiteSpace = 'pre-line';
    }
    const save = el('button', 'primary', it ? 'Save' : 'Add'); save.type = 'submit';
    form.append(save);
    if (it) {
      const ask = el('button', '', 'Ask the helper'); ask.type = 'button'; ask.onclick = () => { close(); Ph.ask(askText(it)); };
      form.append(ask);
      const acts = el('div', 'row');
      const chat = it.chat && Ph.chats().find((c) => c.id === it.chat);
      if (chat) { const o = el('button', '', 'Open its chat'); o.type = 'button'; o.onclick = () => { close(); Ph.openChat({ id: chat.id, title: chat.title }); }; acts.append(o); }
      const done = it.status === 'open';
      const d = el('button', '', done ? 'Done' : 'Reopen'); d.type = 'button';
      d.onclick = () => { close(); patch(it, { status: done ? 'done' : 'open' }); };
      acts.append(d);
      if (done) { const n = el('button', '', 'Not relevant'); n.type = 'button'; n.onclick = () => { close(); patch(it, { status: 'dismissed' }); }; acts.append(n); }
      if (!it.ref) {  // like on the Mac: to-dos that came from a message are dismissed, not deleted
        const x = el('button', 'bad', 'Delete'); x.type = 'button';
        x.onclick = async () => {
          if (x.dataset.sure !== '1') { x.dataset.sure = '1'; x.textContent = 'Really delete? Tap again'; return; }
          try { await call('post', { path: '/v1/todos/' + it.id + '/delete' }); T.data.items = items().filter((i) => i.id !== it.id); close(); draw(); Ph.refresh(); } catch (e) { Ph.toast(e.message); }
        };
        acts.append(x);
      }
      form.append(acts);
    }
    form.onsubmit = async (e) => {
      e.preventDefault();
      const body = { text: text.value, notes: notes.value, due: due.value || null, not_before: nb.value || null, waiting: wt.value };
      if (!body.text.trim()) { Ph.toast('Write what needs doing'); return; }
      save.disabled = true;
      try {
        if (it) {
          const diff = {};
          for (const k of Object.keys(body)) if ((body[k] || '') !== (it[k] || '') && !(k === 'text' && body.text.trim().replace(/\s+/g, ' ') === it.text)) diff[k] = body[k];
          if (Object.keys(diff).length) { const r = await call('post', { path: '/v1/todos/' + it.id, body: diff }); Object.assign(it, r); }
        } else {
          const r = await call('post', { path: '/v1/todos', body });
          if (T.data) T.data.items.push(r);
        }
        close(); draw(); Ph.refresh();
      } catch (err) { save.disabled = false; Ph.toast(err.message); }
    };
    document.body.append(host);
    if (!it) text.focus();
  }

  $('#todo-new').onclick = () => sheet(null);
  Ph.pull($('#todo-main'));
  Ph.views.todos = {
    async fetch(run) {
      const r = await call('get', { path: '/v1/todos' });
      if (run !== S.run || S.view !== 'todos') return;
      Ph.online(r);
      if (r.data && !T.sheet) T.data = r.data;
      else if (r.data && !T.data) T.data = r.data;
    },
    draw() { if (!T.sheet) draw(); },
    back() { const s = $('#sheet'); if (!s) return false; T.sheet = false; s.remove(); return true; },
    leave() { const s = $('#sheet'); if (s) { T.sheet = false; s.remove(); } },
  };
})();
