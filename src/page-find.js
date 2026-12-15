// Local, literal search in the currently displayed document.
(() => {
  'use strict';
  if (window.__pageWordFind) return;
  window.__pageWordFind = true;

  const labels = {
    tr: ['Sayfada bul', 'Önceki', 'Sonraki', 'Kapat', 'Sonuç yok'],
    en: ['Find on page', 'Previous', 'Next', 'Close', 'No matches'],
    ar: ['بحث في الصفحة', 'السابق', 'التالي', 'إغلاق', 'لا توجد نتائج'],
  };
  let panel, field, count, previousFocus, area, words, active = 0, hits = [];
  let markedField, observer, dirty = false;
  const allKey = 'page-word-find-all', activeKey = 'page-word-find-current';

  function clearMarks() {
    window.CSS?.highlights?.delete(allKey);
    window.CSS?.highlights?.delete(activeKey);
    markedField?.classList.remove('page-word-find-field');
    markedField = null;
  }

  function collect(query) {
    if (!query) return [];
    let literal = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (words === labels.tr) literal = literal.replace(/[iİIı]/g, '[iİIı]');
    const regex = new RegExp(literal, 'giu');
    const result = [];
    let run = '', parts = [];

    function flush() {
      let first = 0, last = 0;
      for (const match of run.matchAll(regex)) {
        const from = match.index, to = from + match[0].length;
        while (parts[first].end <= from) first++;
        last = Math.max(first, last);
        while (parts[last].end < to) last++;
        const range = document.createRange();
        range.setStart(parts[first].node, from - parts[first].start);
        range.setEnd(parts[last].node, to - parts[last].start);
        result.push({ range });
      }
      run = ''; parts = [];
    }

    function walk(node) {
      if (node.nodeType === Node.TEXT_NODE) {
        const start = run.length;
        run += node.data;
        parts.push({ node, start, end: run.length });
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE || node === panel ||
          node.matches('script,style,noscript,template,svg,[hidden],[inert]')) return;
      const style = getComputedStyle(node);
      if (style.display === 'none' || style.visibility !== 'visible' ||
          style.contentVisibility === 'hidden' || style.opacity === '0') return;
      if (node.matches('input,textarea,select')) {
        flush();
        if (node.matches('textarea,input:not([type]),input[type=text i],input[type=search i],input[type=email i],input[type=url i],input[type=tel i],select')) {
          const value = node.tagName === 'SELECT' ? [...node.selectedOptions].map(option => option.text).join(' ') : node.value;
          for (const match of value.matchAll(regex)) result.push({ element: node, from: match.index, to: match.index + match[0].length });
        }
        return;
      }
      const boundary = node.tagName === 'BR' || !['inline', 'contents'].includes(style.display);
      if (boundary) flush();
      const children = node.matches('details:not([open])') ? [node.querySelector(':scope > summary')].filter(Boolean) : node.childNodes;
      for (const child of children) walk(child);
      if (boundary) flush();
    }
    walk(area);
    flush();
    return result;
  }

  function showHit() {
    markedField?.classList.remove('page-word-find-field');
    markedField = null;
    window.CSS?.highlights?.delete(activeKey);
    count.textContent = hits.length ? (active + 1) + ' / ' + hits.length : (field.value ? words[4] : '');
    for (const button of panel.querySelectorAll('[data-step]')) button.disabled = hits.length === 0;
    if (!hits.length) return;
    const { range, element, from, to } = hits[active];
    if (range) {
      if (window.CSS?.highlights) CSS.highlights.set(activeKey, new Highlight(range));
      else {
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
      }
      const anchor = range.startContainer.parentElement;
      anchor.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      // A long text node can span multiple viewports inside a scrolling pane.
      const rect = range.getBoundingClientRect();
      for (let parent = anchor; parent; parent = parent.parentElement) {
        if (parent.scrollHeight <= parent.clientHeight || !/(auto|scroll)/.test(getComputedStyle(parent).overflowY)) continue;
        const bounds = parent.getBoundingClientRect();
        if (rect.top < bounds.top || rect.bottom > bounds.bottom) parent.scrollTop += rect.top - bounds.top - parent.clientHeight / 2;
        break;
      }
      const pos = range.getBoundingClientRect();
      if (pos.top < 0 || pos.bottom > innerHeight) window.scrollBy(0, pos.top - innerHeight / 2);
    } else {
      element.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      if (element.selectionStart != null) element.setSelectionRange(from, to);
      element.classList.add('page-word-find-field');
      markedField = element;
    }
  }

  function refresh() {
    clearMarks();
    hits = collect(field.value);
    active = 0;
    if (window.CSS?.highlights) {
      const highlight = new Highlight();
      for (const hit of hits) if (hit.range) highlight.add(hit.range);
      CSS.highlights.set(allKey, highlight);
    }
    showHit();
    dirty = false;
  }
  function step(delta) {
    if (dirty) { refresh(); return; }
    if (hits.length) active = (active + delta + hits.length) % hits.length;
    showHit();
  }
  function close() {
    observer.disconnect();
    clearMarks();
    panel.remove(); panel = null; hits = [];
    if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
  }
  function open() {
    if (panel && !panel.isConnected) { observer.disconnect(); clearMarks(); panel = null; }
    if (!panel) {
      previousFocus = document.activeElement;
      area = [...document.querySelectorAll('dialog:modal')].at(-1) || document.body;
      words = labels[(document.documentElement.lang || 'tr').slice(0, 2)] || labels.en;
      panel = document.createElement('div');
      panel.id = 'page-word-find'; panel.setAttribute('role', 'search');
      panel.setAttribute('aria-label', words[0]);
      field = document.createElement('input'); field.type = 'text'; field.autocomplete = 'off';
      field.spellcheck = false; field.placeholder = words[0]; field.setAttribute('aria-label', words[0]);
      count = document.createElement('span'); count.setAttribute('role', 'status');
      panel.append(field, count);
      for (const [i, symbol] of ['↑', '↓', '×'].entries()) {
        const button = document.createElement('button'); button.type = 'button';
        button.textContent = symbol; button.title = words[i+1]; button.setAttribute('aria-label', words[i+1]);
        if (i < 2) button.dataset.step = String(i ? 1 : -1);
        button.onclick = () => { if (i === 2) close(); else { step(i ? 1 : -1); field.focus(); } };
        panel.append(button);
      }
      area.append(panel);
      field.value = window.getSelection()?.toString().trim().slice(0, 240) || '';
      field.addEventListener('input', refresh);
      observer = new MutationObserver(records => {
        if (panel && records.some(record => !panel.contains(record.target))) dirty = true;
      });
      observer.observe(area, { childList: true, characterData: true, subtree: true });
      refresh();
    } else if (dirty) refresh();
    field.focus(); field.select();
  }
  document.addEventListener('keydown', event => {
    if (event.isComposing || event.defaultPrevented) return;
    const find = (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'f';
    if (find) { event.preventDefault(); open(); return; }
    if (!panel) return;
    const inBar = panel.contains(event.target);
    if (event.key === 'Escape' || event.key === 'F3' || (event.key === 'Enter' && event.target === field)) {
      if (!inBar && event.key !== 'F3' && event.key !== 'Escape') return;
      event.preventDefault(); event.stopPropagation();
      if (event.key === 'Escape') close(); else step(event.shiftKey ? -1 : 1);
    }
  }, true);
})();
