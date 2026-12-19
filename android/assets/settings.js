/* Settings on the phone: model and effort, what the to-do list shows, usage, this connection. The rest stays on the Mac. */
(() => {
  'use strict';
  const Ph = window.Ph, { $, el, call, S } = Ph;
  let data = null, drawn = '';

  const set = async (body) => { const r = await call('post', { path: '/v1/settings', body }); data = r; drawn = JSON.stringify([data, S.online]); };
  const only = (names, allowed) => Object.fromEntries(Object.entries(names).filter(([k]) => allowed.includes(k)));
  function card(title, ...nodes) { const c = el('div', 'set'); c.append(el('h3', '', title), ...nodes); return c; }
  function draw() {
    $('#set-net').textContent = Ph.netText(' · changes need the Mac');
    const now = JSON.stringify([data, S.online]);
    if (now === drawn) return;
    drawn = now;
    const box = $('#set-main'), y = box.scrollTop;
    box.textContent = '';
    if (data) {
      const s = data.settings, v = data.values, pick = (label, names, k) => Ph.choice(label, only(names, v[k]), s[k], v[k].includes('') ? 'Default' : '', (x) => set({ [k]: x }));
      box.append(card('New chats', pick('Model', Ph.MODELS, 'model'), pick('Effort', Ph.EFFORTS, 'effort')),
        card('Catch-up', pick('Model', Ph.MODELS, 'tracker_model'), pick('Effort', Ph.EFFORTS, 'tracker_effort')),
        card('To-do list', Ph.choice('Hidden items', { yes: 'Show', no: 'Don’t show' }, s.show_hidden === false ? 'no' : 'yes', '', (x) => set({ show_hidden: x === 'yes' }))));
      let lang = ''; try { lang = localStorage.getItem('ah.speech') || ''; } catch (e) { /* no storage */ }
      box.append(card('Speaking', Ph.choice('Language', { 'en-GB': 'English', 'de-DE': 'German' }, lang, 'As on this phone', (x) => localStorage.setItem('ah.speech', x)),
        el('p', 'info', 'Your phone’s own speech input turns what you say into text. Depending on the phone, the recording goes to its maker or Google for that.')));
      const u = el('div'), re = el('button', '', 'Refresh');
      Ph.usage(u, data.usage);
      const at = data.usage && data.usage.updated;
      re.onclick = async () => { re.disabled = true; try { await call('post', { path: '/v1/usage/refresh' }); setTimeout(Ph.refresh, 3000); } catch (e) { Ph.toast(e.message); } setTimeout(() => { re.disabled = false; }, 3000); };
      box.append(card('Usage', u, el('p', 'info', at ? 'As of ' + Ph.clock(at * 1000) : 'Not known yet'), re));
    } else box.append(el('p', 'empty', S.online === false ? 'Your Mac can’t be reached.' : 'Loading…'));
    const off = el('button', 'bad', 'Disconnect this phone');
    off.onclick = async () => {
      if (off.dataset.sure !== '1') { off.dataset.sure = '1'; off.textContent = 'Really disconnect? Tap again'; return; }
      await call('unpair'); S.list = null; data = null; drawn = ''; Ph.refresh();
    };
    box.append(card('Connection', el('p', 'info', S.online ? 'Connected to your Mac.' : 'Not connected right now.'), off),
      el('p', 'info', 'Permissions, approvals, mail accounts, WhatsApp chats and the terminal are only on the Mac.'));
    box.scrollTop = y;
  }
  $('#set-back').onclick = () => Ph.tab('list');
  Ph.views.settings = {
    async fetch(run) {
      const r = await call('get', { path: '/v1/settings' });
      if (run !== S.run) return 0;
      Ph.online(r);
      if (r.data) data = r.data;
      return 0;
    },
    draw,
    back() { Ph.tab('list'); return true; },
    leave() { drawn = ''; },
  };
})();
