import { CONFIG } from './config.js?v=202612160043';

// Tiny DOM builder. Text is always inserted as text nodes (never innerHTML),
// so customer names and notes can't inject markup.
export function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false || k === 'value') continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'checked' || k === 'disabled' || k === 'selected' || k === 'hidden') el[k] = true;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false) continue;
    el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  if (props && props.value != null) el.value = props.value;
  return el;
}

export const $ = (sel, root = document) => root.querySelector(sel);

// Like el.replaceChildren(...) but skips null/false, so optional pieces don't render as the text "null".
export function setKids(el, ...kids) {
  el.replaceChildren(...kids.flat(Infinity).filter(k => k != null && k !== false));
}

export function debounce(fn, ms = 300) {
  let t;
  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}

export function money(n, dp = 2) {
  return `${CONFIG.CURRENCY} ${Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp })}`;
}

// "from 49" for starting prices, "n/a" when not offered
export function priceCell(row, key, dp = 0) {
  const v = row[key];
  return v == null ? 'n/a' : `${row.price_type === 'from' ? 'from ' : ''}${money(v, dp)}`;
}

export function errMsg(e) {
  const generic = 'Something went wrong. Please try again.';
  const pick = x => (typeof x === 'string' && x.trim() ? x.trim() : null);
  if (!e) return generic;
  if (typeof e === 'string') return pick(e) || generic;
  if (e.code === '23P01') return 'That technician was just booked for this time. Please pick another slot.';
  if (e.code === '42501') return 'You do not have permission to do that.';
  if (e.code === '23505') return 'That already exists. Use a different name or code.';
  if (e.code === '23503') return 'This is still used elsewhere, so it cannot be removed.';
  const raw = pick(e.message) || pick(e.error_description) || pick(e.error) || pick(e.details) || pick(e.hint);
  if (raw && /failed to fetch|networkerror|load failed/i.test(raw)) return 'Cannot reach the server. Check the internet connection and try again.';
  if (raw && /jwt expired|invalid jwt/i.test(raw)) return 'Your sign-in expired. Please sign out and sign in again.';
  return raw || (e.code ? `${generic} (code ${e.code})` : generic);
}

export function toast(msg, type = 'info') {
  const box = document.getElementById('toasts');
  const text = (typeof msg === 'string' && msg.trim()) ? msg.trim() : (type === 'error' ? 'Something went wrong. Please try again.' : 'Done');
  const bad = type === 'error';
  let timer1, timer2;
  const dismiss = () => { clearTimeout(timer1); clearTimeout(timer2); el.classList.add('out'); setTimeout(() => el.remove(), 300); };
  const el = h('div', { class: `toast ${type}`, role: bad ? 'alert' : 'status', onclick: dismiss },
    h('span', { class: 'toast-ic', 'aria-hidden': 'true' }, bad ? '!' : type === 'success' ? '✓' : 'i'),
    h('span', { class: 'toast-msg' }, text),
    bad ? h('button', { class: 'toast-x', type: 'button', 'aria-label': 'Dismiss', onclick: e => { e.stopPropagation(); dismiss(); } }, '✕') : null);
  box.append(el);
  const ms = bad ? Math.min(15000, 7000 + text.length * 60) : 3800; // problems stay long enough to read, or until tapped
  timer1 = setTimeout(() => el.classList.add('out'), ms);
  timer2 = setTimeout(() => el.remove(), ms + 500);
}

// On phones every pop-up except a confirmation (confirm: true) opens as a full screen, so nothing jumps while typing or searching.
export function openModal(title, body, actions = [], { onClose, confirm = false } = {}) {
  const root = document.getElementById('modal-root');
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    overlay.remove();
    document.removeEventListener('keydown', onKey);
    onClose?.();
  };
  const onKey = e => { if (e.key === 'Escape') close(); };
  let downOnBackdrop = false; // selecting text and releasing the mouse outside must not close the pop-up
  const overlay = h('div', { class: 'overlay', onmousedown: e => { downOnBackdrop = e.target === overlay; }, ontouchstart: e => { downOnBackdrop = e.target === overlay; }, onclick: e => { if (e.target === overlay && downOnBackdrop) close(); downOnBackdrop = false; } },
    h('div', { class: `modal${confirm ? ' modal-confirm' : ''}`, role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
      h('div', { class: 'modal-head' }, h('h3', {}, title),
        h('button', { class: 'icon-btn', 'aria-label': 'Close', onclick: close }, '✕')),
      h('div', { class: 'modal-body' }, body),
      actions.length ? h('div', { class: 'modal-foot' }, actions.map(a =>
        h('button', {
          class: `btn ${a.class || ''}`,
          onclick: async ev => {
            const btn = ev.currentTarget;
            btn.disabled = true;
            try { await a.onClick?.(close); } catch (e) { toast(errMsg(e), 'error'); } finally { btn.disabled = false; }
          },
        }, a.label))) : null));
  document.addEventListener('keydown', onKey);
  root.append(overlay);
  return close;
}

export function confirmDialog(message, okLabel = 'Confirm', danger = false) {
  return new Promise(resolve => {
    let answered = false;
    const answer = v => { answered = true; resolve(v); };
    openModal('Please confirm', h('p', {}, message), [
      { label: 'Cancel', onClick: c => { answer(false); c(); } },
      { label: okLabel, class: danger ? 'danger' : 'primary', onClick: c => { answer(true); c(); } },
    ], { confirm: true, onClose: () => { if (!answered) resolve(false); } });
  });
}

// Asks for a reason (or any short text) in a small pop-up. Resolves with the text, or null when cancelled.
export function askDialog({ title = 'Please confirm', message = '', label = 'Reason', okLabel = 'Confirm', danger = false, required = true, value = '', type = 'text', extra = null }) {
  return new Promise(resolve => {
    let answered = false;
    const input = h('input', { type, value, 'aria-label': label, step: type === 'number' ? '0.01' : null, min: type === 'number' ? '0' : null });
    const answer = v => { answered = true; resolve(v); };
    openModal(title, h('div', { class: 'stack' }, message ? h('p', {}, message) : null, extra, h('label', { class: 'field' }, h('span', {}, label), input)), [
      { label: 'Cancel', onClick: c => { answer(null); c(); } },
      { label: okLabel, class: danger ? 'danger' : 'primary', onClick: c => {
        const v = input.value.trim();
        if (required && !v) { toast(`${label} is required`, 'error'); input.focus(); return; }
        answer(v); c();
      } },
    ], { confirm: true, onClose: () => { if (!answered) resolve(null); } });
    setTimeout(() => input.focus(), 50);
  });
}

export function statusBadge(status) {
  return h('span', { class: `badge st-${status.toLowerCase().replace(/\s+/g, '-')}` }, status);
}

// <optgroup>/<option> list of services grouped by category
export function serviceOptions(services, loc = 'IS') {
  const byCat = new Map();
  for (const s of services.filter(s => s.active)) {
    if (!byCat.has(s.category)) byCat.set(s.category, []);
    byCat.get(s.category).push(s);
  }
  return [...byCat].map(([cat, list]) =>
    h('optgroup', { label: cat }, list.map(s => {
      const p = loc === 'HS' ? s.price_hs : s.price_is;
      const hs = s.price_hs == null ? 'HS n/a' : `HS ${money(s.price_hs, 0)}`;
      return h('option', { value: s.id, disabled: p == null }, `${s.code} | ${s.name} | ${s.duration_mins} min | IS ${s.price_is == null ? 'n/a' : money(s.price_is, 0)} | ${hs}`);
    })));
}

export function downloadCSV(filename, rows) {
  const esc = v => {
    let s = String(v ?? '');
    // stop spreadsheet formula injection from customer-typed text (phone numbers are left alone)
    if (/^[=+\-@\t\r]/.test(s) && !/^\+?[\d\s-]+$/.test(s)) s = "'" + s;
    return `"${s.replace(/"/g, '""')}"`;
  };
  const csv = rows.map(r => r.map(esc).join(',')).join('\n');
  const blob = new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8' });
  const a = h('a', { href: URL.createObjectURL(blob), download: filename });
  document.body.append(a);
  a.click();
  a.remove();
}

// Red warning for a blacklisted customer (plain box, no pill) and a calm note box for customer notes
export function flagBanner(c, { notes = true } = {}) {
  if (!c || (!c.blacklisted && !(notes && c.notes))) return null;
  return h('div', { class: 'flagbox' },
    c.blacklisted ? h('div', { class: 'flag-red', role: 'alert' }, h('strong', {}, 'Blacklisted customer'), c.blacklist_reason ? h('span', {}, ` · ${c.blacklist_reason}`) : null) : null,
    notes && c.notes ? h('div', { class: 'flag-note' }, h('strong', {}, 'Customer note'), h('span', {}, ` · ${c.notes}`)) : null);
}

// Row of category chips (All + each category). Tap one to filter; the current one is highlighted.
export function categoryChips(cats, current, onPick) {
  return h('div', { class: 'jc-chips cat-chips', role: 'tablist' }, ['All', ...cats].map(c =>
    h('button', { type: 'button', class: `jc-chip${current === c ? ' on' : ''}`, role: 'tab', 'aria-selected': String(current === c), onclick: () => onPick(c) }, c)));
}
export const categoriesOf = items => [...new Set(items.map(s => s.category).filter(Boolean))].sort((a, b) => a.localeCompare(b));

// ---- paging for long lists: P = { page, size }; the table design stays as it is ----
export function pageSlice(rows, P) {
  const pages = Math.max(1, Math.ceil(rows.length / P.size));
  P.page = Math.min(Math.max(1, P.page), pages);
  return rows.slice((P.page - 1) * P.size, P.page * P.size);
}
export function pager(total, P, onChange) {
  const pages = Math.max(1, Math.ceil(total / P.size));
  if (total <= 25) return null;
  const go = n => { P.page = Math.min(Math.max(1, n), pages); onChange(); };
  const btn = (label, n, { on = false, off = false } = {}) => h('button', { type: 'button', class: `btn pg-btn${on ? ' pg-on' : ''}`, disabled: off || on, 'aria-label': typeof label === 'number' ? `Page ${label}` : label, onclick: () => go(n) }, String(label));
  const nums = new Set([1, pages, P.page - 1, P.page, P.page + 1]);
  const list = [...nums].filter(n => n >= 1 && n <= pages).sort((a, b) => a - b);
  const numEls = []; let prev = 0;
  for (const n of list) { if (n - prev > 1) numEls.push(h('span', { class: 'pg-gap' }, '…')); numEls.push(btn(n, n, { on: n === P.page })); prev = n; }
  const from = (P.page - 1) * P.size + 1, to = Math.min(total, P.page * P.size);
  const size = h('select', { 'aria-label': 'Rows per page', onchange: () => { P.size = Number(size.value); P.page = 1; onChange(); } },
    [25, 50, 100].map(n => h('option', { value: String(n), selected: n === P.size }, String(n))));
  return h('div', { class: 'pager' },
    h('span', { class: 'muted pg-info' }, `Showing ${from}–${to} of ${total}`),
    h('div', { class: 'pg-nav' }, btn('‹ Previous', P.page - 1, { off: P.page === 1 }), h('span', { class: 'pg-nums' }, numEls), h('span', { class: 'pg-m' }, `Page ${P.page} of ${pages}`), btn('Next ›', P.page + 1, { off: P.page === pages })),
    h('label', { class: 'pg-size muted' }, 'Rows ', size));
}
