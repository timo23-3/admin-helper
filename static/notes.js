// Notes window for the dock (dock.js, view id 'notes'): a scratch pad that saves by itself, plus archived notes.
// Data: GET /api/notes[?q=], GET/POST /api/notes/<id|scratch>, POST /api/notes/archive, DELETE /api/notes/<id>.
// Pictures and files: POST /api/notes/<id>/files {name, data}, …/files/<fid>/open, …/files/<fid>/delete.
// The phone uses the same notes (phone.py), so while the window is shown it checks for changes made elsewhere.
(() => {
  'use strict';
  const AH = window.AH, D = AH && AH.dock;
  if (!D) return;
  const el = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; };
  const text = (tag, cls, t) => { const e = el(tag, cls); e.textContent = t; return e; };
  const SAVE_MS = 700, POLL_MS = 5000;

  const N = { shown: false, tab: 'scratch', open: null, q: '', list: [], timer: 0, poll: 0, searchT: 0 };
  // the pad being edited: {id, base (the `updated` the server last gave us), saved (text on the server), dirty}
  let pad = null, busy = false;

  const root = el('div', 'nt');
  const tabs = el('div', 'nt-tabs');
  const bScratch = text('button', 'nt-tab', 'Scratch pad'), bArchive = text('button', 'nt-tab', 'Archive');
  bScratch.type = bArchive.type = 'button';
  tabs.append(bScratch, bArchive);
  const body = el('div', 'nt-body');
  root.append(tabs, body);
  bScratch.onclick = () => { N.tab = 'scratch'; N.open = null; draw(); };
  bArchive.onclick = () => { N.tab = 'archive'; N.open = null; draw(); };

  const clock = (ms) => {
    const d = new Date(ms), t = d.toLocaleTimeString(window.AH.locale(), { hour: '2-digit', minute: '2-digit' });
    return d.toDateString() === new Date().toDateString() ? 'today ' + t : d.toLocaleDateString(window.AH.locale(), { day: 'numeric', month: 'short', year: 'numeric' });
  };

  // ---------------------------------------------------------------- editor (scratch pad and one archived note)
  function editor(id, extra) {
    flush();
    const wrap = el('div', 'nt-ed');
    const ta = el('textarea', 'nt-text');
    ta.placeholder = id === 'scratch' ? 'Write anything. It is saved as you type.' : '';
    ta.spellcheck = true;
    ta.setAttribute('aria-label', id === 'scratch' ? 'Scratch pad' : 'Note');
    const status = el('span', 'nt-status');
    const bar = el('div', 'nt-bar');
    bar.append(status, ...extra);
    const files = el('div', 'nt-files');
    const pic = el('button', 'nt-btn', 'Add picture'), tel = el('button', 'nt-btn', 'Phone'), inp = el('input');
    pic.type = tel.type = 'button'; inp.type = 'file'; inp.multiple = true; inp.hidden = true;
    tel.title = 'Show a code to add photos or speak with your phone';
    pic.onclick = () => inp.click();
    inp.onchange = () => { addFiles([...inp.files]); inp.value = ''; };
    tel.onclick = () => window.AH.phoneAdd({ note: id });
    ta.addEventListener('paste', (e) => { const l = [...e.clipboardData.files]; if (l.length) { e.preventDefault(); addFiles(l); } });
    status.after(pic, tel, inp);
    wrap.append(ta, files, bar);
    pad = { files, id, base: 0, saved: '', dirty: false, ta, status, failed: false };
    ta.oninput = () => { pad.dirty = true; mark('Typing…'); clearTimeout(N.timer); N.timer = setTimeout(save, SAVE_MS); };
    ta.addEventListener('blur', () => { if (pad && pad.ta === ta && pad.dirty) save(); });
    load(true);
    return wrap;
  }
  function mark(t) { if (pad) pad.status.textContent = t; }

  function drawFiles(list) {
    const p = pad, now = JSON.stringify(list || []);
    if (!p || p.files.dataset.now === now) return;
    p.files.dataset.now = now; p.files.replaceChildren();
    for (const f of list || []) {
      const w = el('span', 'nt-file'), b = el('button'), x = text('button', 'nt-x', '×'), at = '/api/notes/' + p.id + '/files/' + f.id;
      b.type = x.type = 'button'; b.title = 'Open ' + f.name; x.title = 'Remove'; x.setAttribute('aria-label', 'Remove ' + f.name);
      if (f.thumb) { const i = el('img'); i.src = f.thumb; i.alt = f.name; b.append(i); } else b.textContent = f.name;
      b.onclick = () => AH.api('POST', at + '/open', {}).catch((e) => AH.toast(e.message));
      x.onclick = async () => { if (!confirm('Remove “' + f.name + '” from this note for good?')) return; try { const n = await AH.api('POST', at + '/delete', {}); if (pad === p) drawFiles(n.files); } catch (e) { AH.toast(e.message); } };
      w.append(b, x); p.files.append(w);
    }
  }
  async function addFiles(list) {
    const p = pad;
    for (const f of list) {
      if (f.size > 40 * 1024 * 1024) { AH.toast(f.name + ' is larger than 40 MB'); continue; }
      try {
        const data = await new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(String(r.result).split(',')[1] || ''); r.onerror = no; r.readAsDataURL(f); });
        const n = await AH.api('POST', '/api/notes/' + p.id + '/files', { name: f.name || 'picture.png', data });
        if (pad === p) drawFiles(n.files);
      } catch (e) { AH.toast(e.message || 'The file can’t be read'); }
    }
  }

  async function load(first) {
    const p = pad;
    if (!p) return;
    try {
      const n = await AH.api('GET', '/api/notes/' + p.id);
      if (pad !== p) return;
      drawFiles(n.files);
      if (first || (!p.dirty && !busy && n.updated !== p.base)) {
        const at = p.ta.selectionStart;
        p.ta.value = n.text; p.saved = n.text; p.base = n.updated;
        if (!first) p.ta.setSelectionRange(Math.min(at, n.text.length), Math.min(at, n.text.length));
        mark(n.updated ? 'Saved ' + clock(n.updated) : '');
      }
    } catch (e) {
      if (pad === p && first) { mark(''); p.ta.value = ''; if (/no such/.test(e.message)) { N.open = null; N.tab = 'archive'; draw(); } }
    }
  }

  async function save() {
    clearTimeout(N.timer);
    const p = pad;
    if (!p || busy || !p.dirty) return;
    const value = p.ta.value;
    busy = true;
    mark('Saving…');
    try {
      const r = await AH.api('POST', '/api/notes/' + p.id, { text: value, base: p.base });
      p.base = r.updated; p.saved = r.text; p.failed = false;
      if (r.conflict) {
        p.ta.value = r.text; p.dirty = false;
        AH.toast('This note was changed somewhere else. Your version was kept as a separate note in the archive.');
      } else if (p.ta.value === value) p.dirty = false;
      mark(p.dirty ? 'Typing…' : 'Saved ' + clock(r.updated));
    } catch (e) { p.failed = true; mark('Not saved: ' + e.message); N.timer = setTimeout(save, 4000); } finally { busy = false; }
    if (pad === p && p.dirty && !p.failed) save();
  }
  // wait until the last edit is on the server before the pad is replaced
  function flush() { if (pad && pad.dirty) { const p = pad; clearTimeout(N.timer); return save().then(() => { if (pad === p) pad = null; }); } pad = null; return Promise.resolve(); }

  async function archiveNow() {
    if (!pad || pad.id !== 'scratch') return;
    if (!pad.ta.value.trim() && !pad.files.childElementCount) { AH.toast('The scratch pad is empty'); return; }
    try {
      const r = await AH.api('POST', '/api/notes/archive', { text: pad.ta.value, base: pad.base });
      pad.ta.value = ''; pad.saved = ''; pad.base = r.scratch.updated; pad.dirty = false;
      drawFiles([]);
      mark('Saved to the archive. New note started.');
      pad.ta.focus();
    } catch (e) { AH.toast(e.message); }
  }

  // ---------------------------------------------------------------- archive
  async function fetchList() {
    try { const r = await AH.api('GET', '/api/notes' + (N.q ? '?q=' + encodeURIComponent(N.q) : '')); N.list = r.notes; } catch (e) { AH.toast(e.message); }
  }
  function listView() {
    const wrap = el('div', 'nt-arch');
    const s = el('input', 'nt-search');
    s.type = 'search'; s.placeholder = 'Search notes'; s.value = N.q; s.autocomplete = 'off'; s.spellcheck = false;
    s.setAttribute('aria-label', 'Search notes');
    const list = el('div', 'nt-list');
    const fill = () => {
      list.replaceChildren();
      if (!N.list.length) list.append(text('p', 'nt-empty', N.q ? 'No note contains that.' : 'No archived notes yet. In the scratch pad, “Save and start new” keeps the current note here.'));
      for (const n of N.list) {
        const b = el('button', 'nt-item');
        b.type = 'button';
        b.append(text('span', 'nt-t', n.title), text('span', 'nt-s', n.snippet), text('span', 'nt-d', clock(n.updated)));
        b.onclick = () => { N.open = n.id; draw(); };
        list.append(b);
      }
    };
    s.oninput = () => { N.q = s.value.trim(); clearTimeout(N.searchT); N.searchT = setTimeout(async () => { await fetchList(); fill(); }, 250); };
    wrap.append(s, list);
    fill();
    fetchList().then(fill);
    return wrap;
  }
  function noteView() {
    const back = text('button', 'nt-btn', '← All notes'), del = text('button', 'nt-btn danger', 'Delete');
    back.type = del.type = 'button';
    back.onclick = () => { N.open = null; draw(); };
    del.onclick = async () => {
      if (!confirm('Delete this note for good?')) return;
      const id = N.open;
      clearTimeout(N.timer); if (pad) pad.dirty = false;
      try { await AH.api('DELETE', '/api/notes/' + id); } catch (e) { AH.toast(e.message); return; }
      N.open = null; draw();
    };
    return editor(N.open, [back, del]);
  }

  // ---------------------------------------------------------------- the window
  async function draw() {
    await flush();
    bScratch.classList.toggle('on', N.tab === 'scratch');
    bArchive.classList.toggle('on', N.tab === 'archive');
    let v;
    if (N.tab === 'scratch') {
      const fresh = text('button', 'nt-btn', 'Save and start new');
      fresh.type = 'button'; fresh.title = 'Keep this note in the archive and start an empty one';
      fresh.onclick = archiveNow;
      v = editor('scratch', [fresh]);
    } else v = N.open ? noteView() : listView();
    body.replaceChildren(v);
    D.update();
  }
  function tick() { N.poll = 0; if (!N.shown) return; if (pad && !busy) load(false); N.poll = setTimeout(tick, POLL_MS); }

  D.notes = {
    el: () => root,
    layout(on) {
      N.shown = on;
      if (on) { if (!body.firstChild) draw(); if (!N.poll) N.poll = setTimeout(tick, POLL_MS); } else { clearTimeout(N.poll); N.poll = 0; if (pad && pad.dirty) save(); }
    },
    title: () => 'Notes',
    sub: () => (N.tab === 'archive' ? 'Archive' : 'Scratch pad'),
    focus: () => { if (pad && pad.ta) pad.ta.focus(); },
  };
  window.addEventListener('pagehide', () => { if (pad && pad.dirty) save(); });
})();
