/* The notes section: a scratch pad that saves itself, and an archive of older notes. The Mac keeps the notes. */
(() => {
  'use strict';
  const { $, el, call, S } = window.Ph;
  const Ph = window.Ph;
  const N = {
    tab: 'scratch',              // scratch | archive
    scratch: null,               // {id, text, updated}
    open: null,                  // an archived note being edited
    list: null, q: '', found: null,
    built: '',                   // which screen is in the DOM: scratch | list | note
    dirty: false, saving: false, again: false, timer: 0, retry: 0, status: '',
  };
  const body = () => $('#note-body');
  const cur = () => (N.open || (N.tab === 'scratch' ? N.scratch : null));
  const ta = () => body().querySelector('textarea.pad');

  function stamp(ms) {
    const d = new Date(ms), now = new Date(), same = d.toDateString() === now.toDateString();
    return same ? d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
      : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric' });
  }
  function setStatus(t) { N.status = t; const s = body().querySelector('.note-status'); if (s) s.textContent = t; }

  // ---- saving: typing is saved after a short pause; a failure is retried until it works
  function edited() {
    N.dirty = true; setStatus('Saving…');
    clearTimeout(N.timer); N.timer = setTimeout(flush, 700);
  }
  async function flush() {
    clearTimeout(N.timer); clearTimeout(N.retry);
    const t = cur(), box = ta();
    if (!t || !box || !N.dirty) return true;
    if (N.saving) { N.again = true; return false; }
    N.saving = true;
    const sent = box.value, open = N.open;
    try {
      const r = await call('post', { path: '/v1/notes/' + t.id, body: { text: sent, base: t.updated } });
      t.updated = r.updated;
      if (r.conflict) {
        t.text = r.text;
        Ph.toast('Changed on another device. Your text was kept as a separate note.');
        N.list = null; N.dirty = false;
        const b = ta(); if (b && cur() === t) b.value = r.text;
        setStatus('Saved');
      } else {
        t.text = sent;
        N.dirty = ta() ? ta().value !== sent : false;
        setStatus(N.dirty ? 'Saving…' : 'Saved');
      }
      if (open) N.list = null;
    } catch (e) {
      if (e.gone) throw e;
      setStatus('Not saved yet. Will retry.');
      N.retry = setTimeout(flush, 5000);
    }
    N.saving = false;
    if (N.dirty && (N.again || !N.retry)) { N.again = false; N.timer = setTimeout(flush, 300); }
    return !N.dirty;
  }

  // ---- screens
  function showScratch() {
    const b = body(); b.textContent = '';
    const box = el('textarea', 'pad'); box.placeholder = 'Write anything. It is saved as you type.';
    box.value = N.scratch ? N.scratch.text : ''; box.disabled = !N.scratch;
    box.oninput = edited;
    box.onblur = () => { if (N.dirty) flush(); };
    const bar = el('div', 'note-bar');
    const st = el('span', 'note-status', N.status);
    const ar = el('button', 'primary', 'Save and start new');
    ar.onclick = archive;
    bar.append(st, ar);
    b.append(box, bar);
    N.built = 'scratch';
  }
  async function archive() {
    const box = ta(); if (!box || !N.scratch) return;
    if (!box.value.trim()) { Ph.toast('The note is empty'); return; }
    try {
      clearTimeout(N.timer);
      const r = await call('post', { path: '/v1/notes/archive', body: { text: box.value, base: N.scratch.updated } });
      N.scratch = r.scratch; N.dirty = false; N.list = null; N.status = '';
      showScratch();
      Ph.toast('Saved to the archive. Fresh note ready.');
    } catch (e) { if (e.gone) throw e; Ph.toast(e.message); }
  }

  function showList() {
    const b = body(); b.textContent = '';
    const q = el('input', 'search'); q.type = 'search'; q.placeholder = 'Search notes'; q.value = N.q;
    let wait = 0;
    q.oninput = () => {
      clearTimeout(wait);
      wait = setTimeout(async () => {
        N.q = q.value.trim();
        if (!N.q) { N.found = null; drawList(); return; }
        try { const r = await call('post', { path: '/v1/notes/search', body: { q: N.q } }); if (N.q === q.value.trim()) { N.found = r.notes; drawList(); } } catch (e) { if (e.gone) throw e; Ph.toast(e.message); }
      }, 300);
    };
    const list = el('div', 'notes-list'); list.id = 'note-list';
    b.append(q, list);
    N.built = 'list';
    drawList();
  }
  function drawList() {
    const list = $('#note-list'); if (!list) return;
    const rows = N.q ? N.found : N.list;
    list.textContent = '';
    if (!rows) { list.append(el('p', 'empty', S.online === false ? 'Your Mac can’t be reached and no notes are saved here yet.' : 'Loading…')); return; }
    if (!rows.length) list.append(el('p', 'empty', N.q ? 'No note matches.' : 'No archived notes yet. “Save and start new” on the scratch pad adds one.'));
    for (const n of rows) {
      const r = el('button', 'note-row');
      r.append(el('span', 'nt-title', n.title || 'Empty note'), el('span', 'nt-when', stamp(n.updated)));
      if (n.snippet) r.append(el('span', 'nt-snip', n.snippet));
      r.onclick = () => openNote(n.id);
      list.append(r);
    }
  }

  async function openNote(id) {
    try {
      const r = await call('get', { path: '/v1/notes/' + id });
      if (!r.data) { Ph.toast('This note isn’t stored on the phone yet'); return; }
      N.open = r.data; N.status = r.online === false ? 'Mac not reachable. Changes can’t be saved yet.' : '';
      showNote();
    } catch (e) { if (e.gone) throw e; Ph.toast(e.message); }
  }
  function showNote() {
    const b = body(); b.textContent = '';
    const box = el('textarea', 'pad'); box.value = N.open.text;
    box.oninput = edited;
    box.onblur = () => { if (N.dirty) flush(); };
    b.append(box, el('div', 'note-bar', ''));
    b.lastChild.append(el('span', 'note-status', N.status));
    N.built = 'note';
    chrome();
  }
  async function closeNote() {
    if (N.dirty) await flush();
    if (N.dirty) { Ph.toast('Not saved yet. Wait until the Mac is reachable.'); return; }
    N.open = null; N.list = null; N.status = '';
    show(); Ph.refresh();
  }
  let sure = 0;
  $('#note-del').onclick = async () => {
    const x = $('#note-del');
    if (!N.open) return;
    if (!sure) { sure = setTimeout(() => { sure = 0; x.textContent = 'Delete'; }, 4000); x.textContent = 'Tap again to delete'; return; }
    clearTimeout(sure); sure = 0; x.textContent = 'Delete';
    try {
      clearTimeout(N.timer); N.dirty = false;
      await call('post', { path: '/v1/notes/' + N.open.id + '/delete' });
      N.open = null; N.list = null;
      show(); Ph.refresh();
    } catch (e) { if (e.gone) throw e; Ph.toast(e.message); }
  };
  $('#note-back').onclick = () => closeNote();

  function chrome() {
    const inNote = !!N.open;
    $('#note-back').hidden = !inNote; $('#note-del').hidden = !inNote;
    $('#note-seg').hidden = inNote;
    $('#note-title').textContent = inNote ? (N.open.text.trim().split('\n')[0].slice(0, 60) || 'Note') : 'Notes';
    for (const b of document.querySelectorAll('#note-seg button')) b.classList.toggle('on', b.dataset.n === N.tab);
    $('#note-net').textContent = S.online === false ? 'Mac not reachable' + (S.at ? ' · as of ' + Ph.clock(S.at) : '') + ' · changes need the Mac' : '';
  }
  function show() {
    chrome();
    if (N.open) { if (N.built !== 'note') showNote(); return; }
    if (N.tab === 'scratch') { if (N.built !== 'scratch') showScratch(); } else if (N.built !== 'list') showList();
  }

  for (const b of document.querySelectorAll('#note-seg button')) {
    b.onclick = async () => {
      if (N.tab === b.dataset.n) return;
      if (N.dirty) await flush();
      N.tab = b.dataset.n; N.built = ''; show(); Ph.refresh();
    };
  }

  Ph.views.notes = {
    async fetch(run) {
      if (N.open) return;
      if (N.tab === 'scratch') {
        const r = await call('get', { path: '/v1/notes/scratch' });
        if (run !== S.run || S.view !== 'notes') return;
        Ph.online(r);
        const d = r.data;
        if (!d) return;
        if (!N.scratch || (!N.dirty && !N.saving && d.updated !== N.scratch.updated)) {
          N.scratch = d;
          const b = ta();
          if (b) { b.disabled = false; if (b.value !== d.text) b.value = d.text; } else N.built = '';
        }
      } else {
        const r = await call('get', { path: '/v1/notes' });
        if (run !== S.run || S.view !== 'notes') return;
        Ph.online(r);
        if (r.data) N.list = r.data.notes;
      }
    },
    draw() { show(); if (N.built === 'list') drawList(); },
    back() { if (N.open) { closeNote(); return true; } return false; },
    pause() { if (N.dirty) flush(); },
    leave() { if (N.dirty) flush(); },
  };
})();
