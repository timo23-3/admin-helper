// Minimal, safe Markdown renderer: all input is HTML-escaped first, then formatted.
(function () {
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  const PATH_RE = /^(~|\/Users\/|\/private\/|\/tmp\/|\/Volumes\/)[^\s`]*$/;

  function inline(src) {
    const slots = [];
    const put = (html) => '\u0000' + (slots.push(html) - 1) + '\u0000';
    let s = src;
    // code spans (before escaping, so their content stays literal)
    s = s.replace(/(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/g, (m, ticks, code) => {
      const c = code.replace(/^ (.*) $/, '$1');
      if (PATH_RE.test(c)) return put('<code class="path" data-path="' + esc(c) + '" title="Click to open · ⌥-click to show in Finder">' + esc(c) + '</code>');
      return put('<code>' + esc(c) + '</code>');
    });
    // markdown links [text](url)
    s = s.replace(/\[([^\]\n]+)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g, (m, text, url) => {
      if (/^(https?:|mailto:)/i.test(url)) return put('<a href="' + esc(url) + '" target="_blank" rel="noopener noreferrer">' + esc(text) + '</a>');
      if (PATH_RE.test(url)) return put('<code class="path" data-path="' + esc(url) + '">' + esc(text) + '</code>');
      return m;
    });
    // bare URLs
    s = s.replace(/\bhttps?:\/\/[^\s<>()\u0000]*[^\s<>().,;:!?'"\]\u0000*_]/g, (url) =>
      put('<a href="' + esc(url) + '" target="_blank" rel="noopener noreferrer">' + esc(url) + '</a>'));
    s = esc(s);
    s = s.replace(/\*\*([^\s*](?:[\s\S]*?[^\s*])?)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/__([^\s_](?:[\s\S]*?[^\s_])?)__/g, '<strong>$1</strong>');
    s = s.replace(/(^|[^\w*])\*([^\s*](?:[^*]*?[^\s*])?)\*(?!\w)/g, '$1<em>$2</em>');
    s = s.replace(/(^|[^\w])_([^\s_](?:[^_]*?[^\s_])?)_(?![\w])/g, '$1<em>$2</em>');
    s = s.replace(/~~([^~]+)~~/g, '<del>$1</del>');
    s = s.replace(/\u0000(\d+)\u0000/g, (m, i) => slots[+i]);
    return s;
  }

  const isFence = (l) => /^\s{0,3}(```|~~~)/.test(l);
  const isHr = (l) => /^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(l);
  const isHeading = (l) => /^\s{0,3}#{1,6}\s/.test(l);
  const isQuote = (l) => /^\s{0,3}>/.test(l);
  const LIST_RE = /^(\s*)([-*+]|\d{1,3}[.)])\s+(.*)$/;
  const isSep = (l) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(l) && l.includes('-');
  const isTableStart = (lines, i) => lines[i].includes('|') && i + 1 < lines.length && isSep(lines[i + 1]);

  function splitRow(l) {
    let s = l.trim();
    if (s.startsWith('|')) s = s.slice(1);
    if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
    const cells = [];
    let cur = '', inCode = false;
    for (let k = 0; k < s.length; k++) {
      const ch = s[k];
      if (ch === '`') inCode = !inCode;
      if (ch === '\\' && s[k + 1] === '|') { cur += '|'; k++; continue; }
      if (ch === '|' && !inCode) { cells.push(cur.trim()); cur = ''; continue; }
      cur += ch;
    }
    cells.push(cur.trim());
    return cells;
  }

  function renderList(items) {
    // items: [{indent, ordered, text}] -> nested lists
    let html = '';
    const stack = [];
    for (const it of items) {
      while (stack.length && it.indent < stack[stack.length - 1].indent) {
        html += '</li></' + stack.pop().tag + '>';
      }
      const top = stack[stack.length - 1];
      if (!top || it.indent > top.indent) {
        const tag = it.ordered ? 'ol' : 'ul';
        html += '<' + tag + (it.ordered && it.start !== 1 ? ' start="' + it.start + '"' : '') + '>';
        stack.push({ indent: it.indent, tag });
      } else {
        html += '</li>';
      }
      let t = it.text;
      let cls = '';
      const task = t.match(/^\[( |x|X)\]\s+(.*)$/s);
      if (task) { cls = ' class="task' + (task[1] === ' ' ? '' : ' done') + '"'; t = task[2]; }
      html += '<li' + cls + '>' + (task ? '<span class="box">' + (task[1] === ' ' ? '' : '✓') + '</span>' : '') + inline(t).replace(/\n/g, '<br>');
    }
    while (stack.length) html += '</li></' + stack.pop().tag + '>';
    return html;
  }

  function blocks(src) {
    const lines = src.replace(/\r\n?/g, '\n').split('\n');
    let out = '';
    let i = 0;
    while (i < lines.length) {
      const l = lines[i];
      if (!l.trim()) { i++; continue; }
      if (isFence(l)) {
        const fence = l.trim().slice(0, 3);
        const lang = l.trim().slice(3).trim();
        const buf = [];
        i++;
        while (i < lines.length && !lines[i].trim().startsWith(fence)) buf.push(lines[i++]);
        i++;
        out += '<div class="code"><div class="code-head"><span>' + esc(lang || 'text') + '</span><button class="copy-code" type="button">Copy</button></div><pre><code>' + esc(buf.join('\n')) + '</code></pre></div>';
        continue;
      }
      if (isHeading(l)) {
        const m = l.trim().match(/^(#{1,6})\s+(.*?)\s*#*\s*$/);
        const n = Math.min(6, m[1].length + 1);
        out += '<h' + n + '>' + inline(m[2]) + '</h' + n + '>';
        i++;
        continue;
      }
      if (isHr(l)) { out += '<hr>'; i++; continue; }
      if (isTableStart(lines, i)) {
        const head = splitRow(lines[i]);
        const aligns = splitRow(lines[i + 1]).map((c) => (/^:-+:$/.test(c) ? 'center' : /-:$/.test(c) ? 'right' : ''));
        i += 2;
        let t = '<div class="table-wrap"><table><thead><tr>' + head.map((c, k) => '<th' + (aligns[k] ? ' style="text-align:' + aligns[k] + '"' : '') + '>' + inline(c) + '</th>').join('') + '</tr></thead><tbody>';
        while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
          const cells = splitRow(lines[i]);
          t += '<tr>' + head.map((_, k) => '<td' + (aligns[k] ? ' style="text-align:' + aligns[k] + '"' : '') + '>' + inline(cells[k] || '') + '</td>').join('') + '</tr>';
          i++;
        }
        out += t + '</tbody></table></div>';
        continue;
      }
      if (isQuote(l)) {
        const buf = [];
        while (i < lines.length && lines[i].trim() && (isQuote(lines[i]) || !isHeading(lines[i]))) {
          if (!isQuote(lines[i]) && !buf.length) break;
          buf.push(lines[i].replace(/^\s{0,3}>\s?/, ''));
          i++;
        }
        out += '<blockquote>' + blocks(buf.join('\n')) + '</blockquote>';
        continue;
      }
      if (LIST_RE.test(l)) {
        const items = [];
        while (i < lines.length) {
          const m = lines[i].match(LIST_RE);
          if (m) {
            const ordered = /\d/.test(m[2]);
            items.push({ indent: m[1].replace(/\t/g, '    ').length, ordered, start: ordered ? parseInt(m[2], 10) : 1, text: m[3] });
            i++;
          } else if (lines[i].trim() && /^\s{2,}/.test(lines[i]) && items.length) {
            items[items.length - 1].text += '\n' + lines[i].trim();
            i++;
          } else if (!lines[i].trim() && i + 1 < lines.length && (LIST_RE.test(lines[i + 1]) || /^\s{2,}\S/.test(lines[i + 1])) && items.length) {
            i++;
          } else break;
        }
        out += renderList(items);
        continue;
      }
      const buf = [];
      while (i < lines.length && lines[i].trim() && !isFence(lines[i]) && !isHeading(lines[i]) && !isHr(lines[i]) &&
             !isQuote(lines[i]) && !LIST_RE.test(lines[i]) && !isTableStart(lines, i)) {
        buf.push(lines[i]);
        i++;
      }
      if (!buf.length) { buf.push(lines[i]); i++; }
      out += '<p>' + buf.map(inline).join('<br>') + '</p>';
    }
    return out;
  }

  window.renderMarkdown = (src) => blocks(src || '');
  window.escapeHtml = esc;
})();
