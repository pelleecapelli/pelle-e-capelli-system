import {
  state, lineAbsent, worksOn, frontMarkTechDone, fetchBookings, fetchJobCard, searchBookings, fetchClose, setStatus, techName, addLine, confirmLine, setLinePrice, cancelLine, requestDiscount, decideDiscount,
  customerFlagForBooking, fetchBookingNotes, resolveBookingNote, openNoteBookingIds, addPayment, removePayment, completeBooking, addInvoice, reopenBooking, requestRefund, decideRefund, reassignLine, splitLine,
} from '../store.js?v=202612161810';
import { h, toast, errMsg, money, confirmDialog, askDialog, statusBadge, openModal, debounce, setKids, flagBanner } from '../ui.js?v=202612161810';
import { todayKey, dateKey, addDays, dayRange, fmtDay, fmtDateTime, timeKey, round2, invoiceProblem, jobTotals, minutesOf, minutesToTime } from '../logic.js?v=202612161810';
import { printInvoice, shareInvoice, canShareFiles } from '../invoicedoc.js?v=202612161810';
import { pickService } from '../picker.js?v=202612161810';

// Stage A: bookings list + booking detail with the status flow. The full job card (payments, discounts, completion) is Stage B.
export async function mount(root, { arg } = {}) {
  return arg ? detail(root, arg) : list(root);
}

const STAGES = ['Confirmed', 'Arrived', 'In Progress', 'Service Done', 'Completed', 'Cancelled', 'No Show'];

async function list(root) {
  const S = { date: todayKey(), term: '', rows: [], filter: 'All', tech: 'all', notes: new Set() };
  const chips = h('div', { class: 'jc-chips', role: 'tablist' });
  const box = h('div', { class: 'jc-list' });
  const label = h('strong', { class: 'jc-date jc-datelabel' });
  async function load() {
    try {
      if (S.term.length >= 2) S.rows = await searchBookings(S.term);
      else { const [f, t] = dayRange(S.date); S.rows = await fetchBookings({ from: f, to: t }); }
      S.notes = await openNoteBookingIds();
      draw();
    } catch (e) { toast(errMsg(e), 'error'); }
  }
  const stKey = st => st.toLowerCase().replace(/\s+/g, '-');
  function rowFor(b) {
    const lines = (b.booking_lines || []).filter(l => l.status === 'active');
    const techs = [...new Set(lines.map(l => techName(l.technician_id)))];
    let total = null;
    try { total = jobTotals(b, b.booking_lines || []).total; } catch { /* leave blank */ }
    const d = new Date(b.start_at);
    const absent = ['Confirmed', 'Arrived', 'In Progress'].includes(b.status) && lines.some(lineAbsent);
    return h('a', { class: `jc-row st-${stKey(b.status)}`, href: `#/jobcards/${b.id}` },
      h('div', { class: 'jc-time' }, h('strong', {}, timeKey(d)), S.term.length >= 2 ? h('span', {}, fmtDay(dateKey(d), { day: 'numeric', month: 'short' })) : null),
      h('div', { class: 'jc-main' },
        h('div', { class: 'jc-top' }, h('strong', { class: 'jc-name' }, b.customer_name), absent ? h('span', { class: 'abs-pill', title: 'The technician is not working that day. Reassign from the Roster page.' }, 'Technician absent') : null, h('span', { class: `jc-loc ${b.location === 'HS' ? 'hs' : ''}` }, b.location === 'HS' ? 'Home' : 'Salon')),
        h('div', { class: 'jc-svcs' }, lines.map(l => h('span', { class: 'jc-svc' }, l.name))),
        b.status === 'In Progress' && techs.length > 1 ? h('div', { class: 'jc-prog' }, [...new Set(lines.map(l => l.technician_id))].map(tid => {
          const ls = lines.filter(l => l.technician_id === tid), d = ls.every(l => l.tech_done_at);
          return h('span', { class: d ? 'prog-ok' : ls.some(l => l.tech_started_at) ? 'prog-wk' : 'muted' }, `${techName(tid)} ${d ? '✓ done' : ls.some(l => l.tech_started_at) ? 'working' : 'not started'}`);
        })) : null,
        h('div', { class: 'jc-meta' }, b.customers?.phone ? `${b.customers.phone} · ` : '', b.ref, techs.length ? ` · ${techs.join(', ')}` : '', S.notes.has(b.id) ? h('span', { class: 'jc-note' }, ' · Note from technician') : null)),
      h('div', { class: 'jc-side' }, statusBadge(b.status), total != null ? h('span', { class: 'jc-total' }, money(total)) : null));
  }
  function draw() {
    dateIn.value = S.date;
    label.textContent = S.term.length >= 2 ? 'Search results' : fmtDay(S.date, { weekday: 'long', day: 'numeric', month: 'long' });
    const rows = S.tech === 'all' ? S.rows : S.rows.filter(b => (b.booking_lines || []).some(l => l.status === 'active' && l.technician_id === S.tech));
    const counts = {}; rows.forEach(b => { counts[b.status] = (counts[b.status] || 0) + 1; });
    const opts = ['All', ...STAGES.filter(x => counts[x])];
    if (!opts.includes(S.filter)) S.filter = 'All';
    setKids(chips, opts.map(o => h('button', { class: `jc-chip${S.filter === o ? ' on' : ''}`, role: 'tab', 'aria-selected': String(S.filter === o), onclick: () => { S.filter = o; draw(); } },
      o, h('span', {}, String(o === 'All' ? rows.length : counts[o])))));
    const shown = rows.filter(b => S.filter === 'All' || b.status === S.filter);
    setKids(box, shown.length ? shown.map(rowFor) : [h('div', { class: 'jc-empty' }, S.rows.length ? (S.tech !== 'all' && !rows.length ? 'No job cards for this technician.' : 'Nothing with this status.') : 'No bookings for this day.')]);
  }
  const go = n => { S.date = addDays(S.date, n); S.term = ''; search.value = ''; load(); };
  const search = h('input', { type: 'search', placeholder: 'Search mobile number, name or reference…', 'aria-label': 'Search job cards', oninput: debounce(() => { S.term = search.value.trim(); load(); }, 300) });
  const dateIn = h('input', { type: 'date', 'aria-label': 'Choose a date', onchange: () => { if (dateIn.value) { S.date = dateIn.value; S.term = ''; search.value = ''; load(); } } });
  const techSel = h('select', { 'aria-label': 'Filter by technician', onchange: () => { S.tech = techSel.value; draw(); } },
    h('option', { value: 'all' }, 'All technicians'), ...state.technicians.filter(t => t.active).map(t => h('option', { value: t.id }, t.name)));
  root.replaceChildren(h('h2', { class: 'view-title' }, 'Job cards'),
    h('div', { class: 'jc-bar' },
      h('div', { class: 'jc-nav' }, h('button', { class: 'btn', 'aria-label': 'Previous day', onclick: () => go(-1) }, '‹'), h('button', { class: 'btn', onclick: () => { S.date = todayKey(); S.term = ''; search.value = ''; load(); } }, 'Today'), h('button', { class: 'btn', 'aria-label': 'Next day', onclick: () => go(1) }, '›'), dateIn, label),
      search, techSel),
    chips, box);
  await load();
  return { refresh: load };
}

async function detail(root, id) {
  const box = h('div', { class: 'stack' });
  const front = ['reception', 'manager'].includes(state.profile.role);
  const isManager = state.profile.role === 'manager';
  const field = (label, el) => h('label', { class: 'field' }, h('span', {}, label), el);
  const payMethods = () => state.settings.payment_methods?.length ? state.settings.payment_methods : ['Cash', 'Card', 'Bank transfer', 'Other'];
  const tipMethods = () => payMethods().filter(m => m !== 'Cash');
  const S = { billName: '', billCompany: '', billTrn: '', tipMethod: 'Card', tipAmount: '', splitOpen: false, split: {} };

  async function load() {
    try { const [jb, fl, nt] = await Promise.all([fetchJobCard(id), customerFlagForBooking(id), fetchBookingNotes(id).catch(() => [])]); draw(jb, fl, nt || []); } catch (e) { box.replaceChildren(h('p', { class: 'hint error' }, errMsg(e))); }
  }
  async function act(fn, msg) { try { await fn(); if (msg) toast(msg, 'success'); await load(); } catch (e) { toast(errMsg(e), 'error'); } }

  // invoices and credit notes issued for a job card, with Print / WhatsApp for each
  function invoiceTrail(list, phone) {
    if (!list.length) return null;
    const btn = (label, cls, fn) => h('button', { class: `btn ${cls}`, onclick: fn }, label);
    const docs = [...list].sort((x, y) => new Date(x.issued_at) - new Date(y.issued_at));
    const run = (fn, ok) => async () => { try { const r = await fn(); if (ok && r !== 'cancelled') toast(ok, 'success'); } catch (e) { toast(errMsg(e), 'error'); } };
    return h('div', { class: 'stack' }, h('h4', {}, 'Invoices'), docs.map(d => {
      const cn = d.kind === 'credit_note', cancelled = !cn && d.credited_by;
      return h('div', { class: `inv-row${cancelled ? ' inv-void' : ''}` },
        h('div', { class: 'row gap spread wrap' }, h('strong', {}, `${cn ? 'Credit note' : 'Invoice'} ${d.number}`), h('span', { class: 'muted' }, `${money(d.total)} · ${fmtDateTime(d.issued_at)}`)),
        cn ? h('div', { class: 'muted small' }, `Cancels ${d.data.original_number}: ${d.reason || ''}`) : (cancelled ? h('div', { class: 'muted small' }, 'Cancelled by a credit note') : null),
        h('div', { class: 'row gap wrap' },
          btn('Print', 'small', run(() => printInvoice(d))),
          btn(canShareFiles() ? 'Share PDF on WhatsApp' : 'Send on WhatsApp', 'small', run(() => shareInvoice(d, phone)))));
    }), h('p', { class: 'hint' }, 'On a computer, Send on WhatsApp saves the PDF and opens the customer chat: attach the file there.'));
  }

  function addInvoiceDialog(b) {
    const inv = h('input', { type: 'text', placeholder: 'Invoice no. from the POS', autocomplete: 'off' });
    const tot = h('input', { type: 'number', min: 0, step: '0.01', inputmode: 'decimal', placeholder: 'Total on the POS invoice' });
    openModal('Add invoice number', h('div', { class: 'stack' }, h('p', { class: 'muted' }, `${b.ref} · ${b.customer_name}. Nothing else on a completed card can be changed. This is recorded in the Audit log.`),
      field('Invoice number *', inv), field('POS invoice total (AED) *', tot)),
      [{ label: 'Save', class: 'primary', onClick: async close => {
        const prob = invoiceProblem(inv.value); if (!inv.value.trim() || prob) throw new Error(prob || 'Enter the invoice number');
        if (tot.value === '' || +tot.value < 0) throw new Error('Enter the invoice total from the POS');
        await addInvoice(b.id, inv.value.trim(), +tot.value); toast('Invoice added', 'success'); close(); load();
      } }]);
  }
  const asPrompt = (title, body, label, fn, cls = 'primary') => openModal(title, body, [{ label, class: cls, onClick: async close => { await fn(); close(); } }]);

  // One pop-up for every price: accept the technician's proposal, or type another price
  function priceDialog(l) {
    const proposed = !l.price_confirmed && l.proposed_price != null;
    const qty = l.qty > 1 ? ` (per unit, ×${l.qty})` : '';
    const start = proposed ? Number(l.proposed_price) : Number(l.price);
    const price = h('input', { type: 'number', min: '0.01', step: '0.01', value: start });
    const reason = h('input', { type: 'text', maxlength: 80, placeholder: 'Reason, e.g. longer hair', value: l.price_reason || (proposed ? l.proposed_reason || '' : '') });
    const reasonLbl = h('span', {}, 'Reason');
    const intro = proposed
      ? `Starting price ${money(l.list_price)}${qty}. ${techName(l.technician_id)} proposed ${money(l.proposed_price)}${l.proposed_reason ? `: "${l.proposed_reason}"` : ''}.`
      : `Starting price ${money(l.list_price)}${qty}. The final price can be higher or lower; any change needs a reason. Leave it as it is if the customer pays the starting price.`;
    let okBtn = null;
    const sync = () => {
      const v = Number(price.value), differs = v > 0 && round2(v) !== Number(l.list_price);
      reasonLbl.textContent = differs ? 'Reason (needed because the price differs from the starting price)' : 'Reason';
      if (okBtn) okBtn.textContent = !(v > 0) ? 'Save price' : (proposed && round2(v) === start ? `Accept ${money(v)}` : `Save ${money(v)}`);
    };
    price.oninput = sync;
    openModal(`Final price — ${l.name}`, h('div', { class: 'stack' }, h('p', { class: 'muted' }, intro),
      h('label', {}, 'Final price (AED)', price), h('label', {}, reasonLbl, reason)),
      [{ label: 'Save price', class: 'primary', onClick: async close => {
        const v = Number(price.value);
        if (!(v > 0)) throw new Error('Enter the final price');
        if (round2(v) !== Number(l.list_price) && !reason.value.trim()) throw new Error('Give a reason for the price change');
        await setLinePrice(l.id, v, reason.value);
        toast('Price saved', 'success'); close(); load();
      } }]);
    okBtn = document.querySelector('#modal-root .modal-foot .btn.primary'); sync();
  }

  // Split a finished service between two technicians (each keeps a line with their share)
  function splitDialog(l, b) {
    const day = dateKey(new Date(l.start_at));
    const techs = state.technicians.filter(t => t.active && t.id !== l.technician_id && state.techServices.get(t.id)?.has(l.service_id) && (b.location === 'IS' || t.does_home) && worksOn(t.id, day));
    if (!techs.length) { toast(`No other technician who does ${l.name} is working that day`, 'error'); return; }
    const total = Number(l.price);
    const sel = h('select', {}, ...techs.map(t => h('option', { value: t.id }, t.name)));
    const mine = h('input', { type: 'number', min: '0.01', step: '0.01' }), other = h('input', { type: 'number', min: '0.01', step: '0.01' });
    const reason = h('input', { type: 'text', maxlength: 120, placeholder: 'e.g. Both worked on it together', value: 'Both technicians worked on it together' });
    const check = h('div', { class: 'sum-check' });
    const setMine = v => { mine.value = round2(v).toFixed(2); other.value = round2(total - round2(v)).toFixed(2); sync(); };
    const sync = () => {
      const a = Number(mine.value), c = Number(other.value), ok = a > 0 && c > 0 && Math.abs(a + c - total) < 0.005;
      check.className = `sum-check ${ok ? 'ok' : 'bad'}`;
      check.textContent = `${money(a || 0)} + ${money(c || 0)} = ${money(round2((a || 0) + (c || 0)))} ${ok ? '✓ matches the service price' : `✗ must be ${money(total)}`}`;
    };
    mine.oninput = () => { other.value = Math.max(0, round2(total - Number(mine.value || 0))).toFixed(2); sync(); };
    other.oninput = sync;
    setMine(total / 2);
    const quick = [[50, 50], [60, 40], [70, 30]].map(([p, q]) => h('button', { class: 'btn small', type: 'button', onclick: () => setMine(total * p / 100) }, `${p} / ${q}`));
    openModal(`Split ${l.name} (${money(total)})`, h('div', { class: 'stack' },
      h('p', { class: 'muted' }, 'The service stays one job at the same time. The price is shared so each technician gets credit for their part. The total does not change.'),
      h('div', { class: 'split-row' }, h('div', {}, h('strong', {}, techName(l.technician_id)), h('span', { class: 'muted small' }, ' current technician')), mine),
      h('div', { class: 'split-row' }, h('div', {}, sel, h('div', { class: 'muted small' }, `Only technicians who do ${l.name} and work that day`)), other),
      h('div', { class: 'row gap' }, h('span', { class: 'muted small' }, 'Quick split:'), ...quick), check,
      field('Reason (kept in the audit log)', reason),
      h('p', { class: 'hint' }, b.invoices?.some(i => i.kind === 'invoice' && !i.credited_by) ? 'When you complete the job card again, the old invoice is cancelled by a credit note for the full amount and a new invoice is issued.' : 'The invoice is issued with both lines when you complete the job card.')),
      [{ label: 'Split', class: 'primary', onClick: async close => {
        if (!reason.value.trim()) throw new Error('Give a reason');
        await splitLine(l.id, sel.value, Number(mine.value), Number(other.value), reason.value.trim());
        toast('Service split', 'success'); close(); load();
      } }]);
  }

  // "More ▾": the less-used line actions live in one menu so each line keeps one or two buttons
  function moreBtn(items) {
    return h('button', { class: 'btn small', 'aria-haspopup': 'menu', onclick: ev => {
      ev.stopPropagation();
      document.querySelectorAll('.more-menu').forEach(m => m.remove());
      const r = ev.currentTarget.getBoundingClientRect();
      const menu = h('div', { class: 'more-menu', role: 'menu' }, items.map(it => h('button', { class: `more-item${it.danger ? ' danger' : ''}`, role: 'menuitem', onclick: () => { menu.remove(); it.fn(); } },
        h('span', {}, it.label), it.hint ? h('small', {}, it.hint) : null)));
      document.body.append(menu);
      const w = menu.offsetWidth, ht = menu.offsetHeight;
      menu.style.left = `${Math.max(8, Math.min(window.innerWidth - w - 8, r.right - w))}px`;
      menu.style.top = `${r.bottom + ht + 12 > window.innerHeight ? Math.max(8, r.top - ht - 4) : r.bottom + 4}px`;
      const off = e => { if (!menu.contains(e.target)) { menu.remove(); document.removeEventListener('click', off, true); document.removeEventListener('keydown', esc, true); window.removeEventListener('scroll', gone, true); } };
      const esc = e => { if (e.key === 'Escape') off({ target: document.body }); };
      const gone = () => off({ target: document.body });
      setTimeout(() => { document.addEventListener('click', off, true); document.addEventListener('keydown', esc, true); window.addEventListener('scroll', gone, true); });
    } }, 'More ▾');
  }

  function cancelBookingDialog(b, status) {
    const list = state.settings.cancel_reasons?.length ? state.settings.cancel_reasons : ['Customer cancelled', 'No answer', 'Other'];
    const why = h('select', {}, h('option', { value: '' }, 'Choose a reason…'), ...list.map(r => h('option', { value: r }, r)));
    const note = h('input', { type: 'text', placeholder: 'Extra note (optional)' });
    asPrompt(status === 'Cancelled' ? 'Cancel booking' : 'Mark as no-show', h('div', { class: 'stack' }, h('p', {}, `${b.customer_name} · ${fmtDateTime(b.start_at)}`), field('Reason', why), note),
      status === 'Cancelled' ? 'Cancel booking' : 'Mark no-show', async () => {
        if (!why.value) throw new Error('Choose a reason');
        await setStatus(b.id, status, why.value + (note.value.trim() ? ` — ${note.value.trim()}` : '')); toast(`Booking ${status.toLowerCase()}`, 'success'); load();
      }, 'danger');
  }

  function cancelLineDialog(l, b) {
    const reason = h('input', { type: 'text', placeholder: 'Reason (required)' });
    const isCombo = !!l.combo_id;
    const mates = b.booking_lines.filter(x => x.group_no === l.group_no && x.status === 'active' && x.id !== l.id);
    const whole = h('input', { type: 'radio', name: 'cw', value: 'whole' }), one = h('input', { type: 'radio', name: 'cw', value: 'one', checked: true });
    asPrompt(`Cancel ${l.name}`, h('div', { class: 'stack' },
      isCombo && mates.length ? h('div', { class: 'stack' },
        h('label', { class: 'check' }, one, ` Only ${l.name}. ${mates.map(m => m.name).join(', ')} stays as a regular service at its normal price (${mates.map(m => money(m.list_price)).join(', ')}).`),
        h('label', { class: 'check' }, whole, ' The whole combo is removed.')) : null,
      reason),
    'Cancel service', async () => {
      if (!reason.value.trim()) throw new Error('Give a reason');
      await cancelLine(l.id, reason.value.trim(), isCombo && whole.checked); toast('Service cancelled', 'success'); load();
    }, 'danger');
  }

  function reassignDialog(l, b) {
    const techs = state.technicians.filter(t => t.active && t.id !== l.technician_id && state.techServices.get(t.id)?.has(l.service_id) && (b.location === 'IS' || t.does_home));
    if (!techs.length) { toast(`No other technician is set up for ${l.name}`, 'error'); return; }
    const sel = h('select', {}, ...techs.map(t => h('option', { value: t.id }, t.name)));
    const reason = h('input', { type: 'text', placeholder: 'Reason (required)' });
    asPrompt(`Reassign ${l.name}`, h('div', { class: 'stack' },
      h('p', {}, `Now: ${techName(l.technician_id)} · ${timeKey(new Date(l.start_at))}–${timeKey(new Date(l.end_at))}`),
      field('Move to', sel), field('Reason', reason),
      h('p', { class: 'hint' }, 'The new technician must offer this service, be working that day and be free at that time. The change is recorded in the audit log.' + (b.status === 'Completed' ? ' Commission moves with the service.' : ''))),
    'Reassign', async () => {
      if (!reason.value.trim()) throw new Error('Give a reason');
      await reassignLine(l.id, sel.value, reason.value.trim()); toast('Service reassigned', 'success'); load();
    });
  }

  async function rejectExtra(l) {
    const why = await askDialog({ title: `Reject ${l.name}`, message: 'The technician will see this reason on their job summary.', label: 'Reason', okLabel: 'Reject', danger: true, required: true });
    if (why) act(() => confirmLine(l.id, false, why), 'Extra rejected');
  }
  // a service that still has to be done becomes its own booking and job card
  function bookAnother(b) {
    const step = Number(state.settings.slot_minutes) || 15, now = minutesOf(timeKey(new Date()));
    state.prefill = { date: todayKey(), time: minutesToTime(Math.min(Math.ceil(now / step) * step, 23 * 60 + 45)), phone: b.customers?.phone || '' };
    location.hash = '#/booking';
  }

  function addExtraDialog(b) {
    pickService({ loc: b.location, title: 'Add a service', onPick: svc => {
      const used = [...new Set(b.booking_lines.filter(l => l.status === 'active').map(l => l.technician_id))];
      const techs = state.technicians.filter(t => t.active && state.techServices.get(t.id)?.has(svc.id) && (b.location === 'IS' || t.does_home));
      const sel = h('select', {}, ...techs.map(t => h('option', { value: t.id, selected: t.id === used.find(u => techs.some(x => x.id === u)) }, t.name)));
      if (!techs.length) { toast(`No technician is set up for ${svc.name}`, 'error'); return; }
      const why = h('input', { type: 'text', placeholder: 'e.g. Technician could not add it (reason is recorded)', maxlength: 200 });
      asPrompt(`Add ${svc.name} (manager)`, h('div', { class: 'stack' }, field('Technician who did it', sel), field('Reason (required)', why),
        h('p', { class: 'hint' }, 'Normally the technician adds extras. This is recorded in the Audit log and shown to the technician.')), 'Add service',
        async () => { if (!why.value.trim()) throw new Error('Give a reason'); await addLine(b.id, svc.id, 1, sel.value, why.value.trim()); toast('Service added', 'success'); load(); });
    } });
  }

  function discountDialog(b) {
    const cap = Number(state.settings.discount_cap);
    const pct = h('input', { type: 'number', min: 0, max: cap * 100, step: '0.5', value: b.discount_pct ? +(b.discount_pct * 100).toFixed(1) : '', style: 'width:100px' });
    const reason = h('select', {}, h('option', { value: '' }, 'Choose a reason…'), ...(state.settings.discount_reasons || []).map(r => h('option', { value: r, selected: r === b.discount_reason }, r)));
    const note = h('input', { type: 'text', placeholder: 'Note (optional)' });
    const sub = jobTotals(b, b.booking_lines).subtotal;
    const preview = h('p', { class: 'muted' });
    const upd = () => { const v = Math.min(+pct.value || 0, cap * 100); preview.textContent = `Discount ${money(round2(sub * v / 100))} off ${money(sub)} (before VAT). Needs manager approval.`; };
    pct.addEventListener('input', upd); upd();
    asPrompt('Request discount', h('div', { class: 'stack' }, field(`Discount % (maximum ${cap * 100}%)`, pct), field('Reason', reason), note, preview), 'Send for approval', async () => {
      const v = (+pct.value || 0) / 100;
      if (v > cap + 1e-9) throw new Error(`The maximum discount is ${cap * 100}%`);
      if (v > 0 && !reason.value) throw new Error('Choose a reason');
      await requestDiscount(b.id, v, reason.value, note.value.trim() || null); toast(v > 0 ? 'Discount sent for approval' : 'Discount removed', 'success'); load();
    });
  }

  function paymentDialog(b, due) {
    const method = h('select', {}, payMethods().map(m => h('option', { value: m }, m)));
    const amount = h('input', { type: 'number', step: '0.01', min: 0, value: due > 0 ? due.toFixed(2) : '' });
    const ref = h('input', { type: 'text', placeholder: 'Reference / last 4 digits / transfer ID' });
    asPrompt('Add payment', h('div', { class: 'stack' }, field('Method', method), field('Amount', amount), field('Reference', ref)), 'Add payment', async () => {
      await addPayment(b.id, method.value, +amount.value, ref.value.trim() || null); toast('Payment added', 'success'); load();
    });
  }

  function refundDialog(b, refundable) {
    const amount = h('input', { type: 'number', step: '0.01', min: 0, value: refundable.toFixed(2) });
    const method = h('select', {}, payMethods().map(m => h('option', { value: m }, m)));
    const reason = h('input', { type: 'text', placeholder: 'Reason (required)' });
    const tip = h('input', { type: 'checkbox' });
    asPrompt('Request refund', h('div', { class: 'stack' }, field('Amount', amount), field('Refund by', method), reason,
      h('label', { class: 'check' }, tip, ' Also reverse the tip (if not yet paid out)'), h('p', { class: 'hint' }, 'A manager must approve. Approval reverses the sale and commission.')),
    'Request refund', async () => { await requestRefund(b.id, +amount.value, method.value, reason.value.trim(), tip.checked); toast('Refund sent for approval', 'success'); load(); });
  }

  function draw(b, flag, notes = []) {
    const lines = [...(b.booking_lines || [])].sort((x, y) => new Date(x.start_at) - new Date(y.start_at));
    const tot = jobTotals(b, lines);
    const payments = (b.booking_payments || []).sort((x, y) => new Date(x.created_at) - new Date(y.created_at));
    const paid = round2(payments.reduce((a, p) => a + Number(p.amount), 0));
    const due = round2(tot.total - paid);
    const open = ['Arrived', 'In Progress', 'Service Done'].includes(b.status);
    const completed = b.status === 'Completed';
    const unconfirmed = lines.filter(l => !l.confirmed && l.status === 'active');
    const unpriced = lines.filter(l => l.status === 'active' && l.confirmed && l.price_confirmed === false);
    const techs = [...new Set(lines.filter(l => l.status === 'active' && l.confirmed).map(l => l.technician_id))];
    const canCancelLine = front && (['Confirmed', 'Arrived'].includes(b.status) || (isManager && ['In Progress', 'Service Done'].includes(b.status)));
    const btn = (label, cls, fn, extra = {}) => h('button', { class: `btn ${cls}`, onclick: fn, ...extra }, label);

    // ---- booking actions ----
    const actions = [];
    if (front) {
      if (b.status === 'Confirmed') {
        actions.push(btn('Edit booking', '', () => { location.hash = `#/booking/${b.id}`; }));
        if (b.location === 'IS') actions.push(btn('Customer arrived', 'primary', async () => {
          if (await confirmDialog(`Mark ${b.customer_name} as arrived? The technician will be able to start the service.`, 'Yes, arrived')) act(() => setStatus(b.id, 'Arrived'), 'Marked as arrived');
        }));
        if (b.location === 'HS') actions.push(btn('Mark service done', '', async () => { if (await confirmDialog('The technician has not marked this home service as done. Mark it done on their behalf? This is recorded in the log.', 'Mark as done')) act(() => setStatus(b.id, 'Service Done'), 'Marked as done'); }));
        actions.push(btn('Cancel', 'danger-ghost', () => cancelBookingDialog(b, 'Cancelled')), btn('No-show', 'danger-ghost', () => cancelBookingDialog(b, 'No Show')));
      } else if (b.status === 'Arrived') {
        actions.push(btn('Edit booking (change services)', 'primary', () => { location.hash = `#/booking/${b.id}`; }));
        actions.push(btn('Undo arrived', '', () => act(() => setStatus(b.id, 'Confirmed'), 'Arrival undone')), btn('Cancel booking', 'danger-ghost', () => cancelBookingDialog(b, 'Cancelled')));
      }
      if (['In Progress', 'Service Done', 'Completed'].includes(b.status)) actions.push(btn(`+ Book another service for ${String(b.customer_name).split(' ')[0]}`, '', () => bookAnother(b)));
    }

    // ---- services table ----
    const rows = lines.map(l => {
      const cancelled = l.status === 'cancelled';
      const acts = [];
      if (!cancelled && l.confirmed && l.price_type === 'from' && !l.combo_id && front && open) {
        const proposedPrice = !l.price_confirmed && l.proposed_price != null;
        acts.push(btn(proposedPrice ? 'Review price' : (l.price_confirmed ? 'Edit price' : 'Set price'), l.price_confirmed ? 'small' : 'small primary', () => priceDialog(l)));
      }
      if (!cancelled && !l.confirmed && front && open) acts.push(btn('Confirm', 'small primary', () => act(() => confirmLine(l.id, true), 'Extra confirmed')), btn('Reject', 'small danger-ghost', () => rejectExtra(l)));
      const autoExtra = !cancelled && l.confirmed && l.kind === 'additional' && l.reported_by === 'technician' && !completed;
      if (autoExtra && front) acts.push(btn('Reject', 'small danger-ghost', () => rejectExtra(l)));
      const menu = [];
      if (!cancelled && l.confirmed && front && b.status === 'Service Done' && !l.combo_id && l.qty === 1) menu.push({ label: 'Split with another technician', hint: 'Two technicians did this service together', fn: () => splitDialog(l, b) });
      if (!cancelled && l.confirmed && front && !['Cancelled', 'No Show', 'Completed'].includes(b.status)) menu.push({ label: 'Reassign to another technician', hint: 'Only if they have not started', fn: () => reassignDialog(l, b) });
      if (!cancelled && l.confirmed && canCancelLine) menu.push({ label: 'Cancel this service', danger: true, fn: () => cancelLineDialog(l, b) });
      if (menu.length) acts.push(moreBtn(menu));
      return h('tr', { class: `${cancelled ? 'line-cancelled' : ''}${(autoExtra || (!l.confirmed && !cancelled)) ? ' line-review' : ''}` },
        h('td', {}, `${l.name}${l.qty > 1 ? ` ×${l.qty}` : ''}`, h('div', { class: 'muted small' }, `${l.code}${l.combo_code ? ` · combo ${l.combo_code}` : ''}${l.kind === 'additional' ? ' · extra' : ''}`, l.added_at_arrival ? h('span', { class: 'tag-arrival' }, 'Added at arrival') : null),
          cancelled ? h('div', { class: 'small error' }, `Cancelled: ${l.cancel_reason}`) : null,
          !cancelled && !l.price_confirmed && l.proposed_price != null ? h('div', { class: 'price-prop-box' }, h('strong', {}, `Proposed by ${techName(l.technician_id)}: ${money(l.proposed_price)}`), ` (starting price ${money(l.list_price)})`, l.proposed_reason ? h('div', {}, `Reason: ${l.proposed_reason}`) : null) : null,
          !cancelled && l.price_confirmed && l.proposed_price != null && Number(l.proposed_price) !== Number(l.price) ? h('div', { class: 'small muted' }, `${techName(l.technician_id)} proposed ${money(l.proposed_price)}`) : null,
          !l.confirmed && !cancelled ? h('div', { class: 'small flag' }, 'Reported by technician — needs confirming') : null,
          autoExtra ? h('div', { class: 'small flag' }, 'Added by the technician — counted in the total, please review') : null),
        h('td', {}, techName(l.technician_id)), h('td', { class: 'nowrap' }, `${timeKey(new Date(l.start_at))}–${timeKey(new Date(l.end_at))}`),
        h('td', { class: 'num' }, money(cancelled || !l.confirmed ? 0 : Number(l.price) * l.qty),
          l.price_type === 'from' && !cancelled ? h('div', { class: l.price_confirmed ? 'muted small' : 'small flag' }, l.price_confirmed ? `from ${money(l.list_price)}${l.price_reason ? ` · ${l.price_reason}` : ''}` : `from ${money(l.list_price)} · final price not set`) : null),
        h('td', { class: 'acts' }, acts));
    });
    // progress by technician (only when someone has started and more than one technician works on the card)
    const byTech = new Map();
    for (const l of lines.filter(x => x.status === 'active')) { const a = byTech.get(l.technician_id) || []; a.push(l); byTech.set(l.technician_id, a); }
    const progressCard = ['In Progress', 'Service Done'].includes(b.status) && byTech.size > 0 ? h('section', { class: 'card' },
      h('h3', {}, byTech.size > 1 ? 'Progress by technician' : 'Technician'),
      h('div', { class: 'prog' }, [...byTech.entries()].map(([tid, ls]) => {
        const started = ls.filter(l => l.tech_started_at).map(l => +new Date(l.tech_started_at)), done = ls.every(l => l.tech_done_at);
        return h('div', { class: 'prog-row' }, h('span', {}, h('strong', {}, techName(tid)), ` · ${ls.map(l => l.name).join(', ')}`),
          h('span', { class: 'row gap', style: 'align-items:center' },
            done ? h('span', { class: 'prog-ok' }, `✓ Done ${timeKey(new Date(Math.max(...ls.map(l => +new Date(l.tech_done_at)))))}`)
              : h('span', { class: 'prog-wk' }, started.length ? `Working · started ${timeKey(new Date(Math.min(...started)))}` : 'Not started'),
            front && b.status === 'In Progress' && !done ? btn(`Mark ${techName(tid)}'s part done`, 'small', async () => {
              if (await confirmDialog(`${techName(tid)} has not marked their part as done. Mark it done on their behalf? This is recorded in the log.`, 'Mark as done')) act(() => frontMarkTechDone(b.id, tid), 'Marked as done');
            }) : null));
      }))) : null;
    const servicesCard = h('section', { class: 'card' },
      h('div', { class: 'row gap spread' }, h('h3', {}, 'Services'),
        isManager && b.status === 'In Progress' ? btn('+ Add service (manager)', 'small', () => addExtraDialog(b))
          : front && b.status === 'In Progress' ? h('span', { class: 'hint' }, 'Extras are added by the technician. Confirm or reject them below.')
          : front && b.status === 'Arrived' ? h('span', { class: 'hint' }, 'To change the services, use Edit booking.') : null),
      h('div', { class: 'tbl-wrap' }, h('table', { class: 'tbl svc-tbl' },
        h('thead', {}, h('tr', {}, ['Service', 'Technician', 'Time', 'Price', ''].map((t, i) => h('th', { class: i === 3 ? 'num' : '' }, t)))), h('tbody', {}, rows))));

    // ---- totals & discount ----
    const dStatus = b.discount_status;
    const discountLine = dStatus === 'none' ? null : h('div', { class: `sum-row` }, h('span', { class: 'muted' }, `Discount ${+(b.discount_pct * 100).toFixed(1)}% · ${b.discount_reason || ''}`),
      h('span', {}, dStatus === 'approved' ? `− ${money(tot.discount)}` : h('span', { class: `badge ds-${dStatus}` }, dStatus === 'pending' ? 'Waiting for approval' : 'Rejected')));
    const discActions = [];
    if (front && open && !completed) discActions.push(btn(dStatus === 'none' ? 'Request discount' : 'Change / remove discount', 'small', () => discountDialog(b)));
    if (isManager && dStatus === 'pending') discActions.push(
      btn(`Approve (${money(round2(tot.subtotal * b.discount_pct))})`, 'small primary', () => act(() => decideDiscount(b.id, true), 'Discount approved')),
      btn('Reject', 'small danger-ghost', () => act(() => decideDiscount(b.id, false), 'Discount rejected')));
    const row = (k, v, cls = '') => h('div', { class: `sum-row ${cls}` }, h('span', { class: cls ? '' : 'muted' }, k), h('span', {}, v));
    const totalsCard = h('section', { class: 'card' }, h('h3', {}, 'Total'),
      row('Subtotal', money(tot.subtotal)), discountLine, row(`VAT ${Math.round(b.vat_rate * 100)}%`, money(tot.vat)), row('Total', money(tot.total), 'total'),
      b.discount_note ? h('p', { class: 'hint' }, `Note: ${b.discount_note}`) : null,
      discActions.length ? h('div', { class: 'job-actions' }, discActions) : null);

    // ---- payments ----
    const payCard = (open || completed) ? h('section', { class: 'card' }, h('h3', {}, 'Payments'),
      payments.length ? h('table', { class: 'tbl' }, h('tbody', {}, payments.map(p => h('tr', {},
        h('td', {}, p.method), h('td', { class: 'muted' }, p.reference || ''), h('td', { class: 'num' }, money(p.amount)),
        h('td', {}, front && !completed ? btn('Remove', 'small danger-ghost', async () => { if (await confirmDialog(`Remove this ${p.method} payment of ${money(p.amount)}?`, 'Remove payment', true)) act(() => removePayment(p.id), 'Payment removed'); }) : null))))) : h('p', { class: 'hint' }, 'No payments yet.'),
      row('Paid', money(paid)), row(due > 0.004 ? 'Balance due' : due < -0.004 ? 'Over-paid' : 'Balance', money(due), 'total'),
      front && open && due > 0.004 ? h('div', { class: 'job-actions' }, btn('+ Add payment', 'small', () => paymentDialog(b, due))) : null) : null;

    // ---- completion ----
    let completeCard = null;
    if (front && open) {
      const done = b.status === 'Service Done';
      const checks = [
        [done, b.status === 'Service Done' ? 'Service marked as done' : (() => { const w = [...new Set(lines.filter(l => l.status === 'active' && !l.tech_done_at).map(l => techName(l.technician_id)))]; return w.length ? `Still working: ${w.join(', ')}` : `The technician has not marked the service as done (now: ${b.status})`; })()],
        [!unpriced.length, unpriced.length ? `Set the final price of: ${unpriced.map(l => l.name).join(', ')}` : 'Final prices set'],
        [!unconfirmed.length, unconfirmed.length ? `${unconfirmed.length} extra service(s) to confirm` : 'Extra services confirmed'],
        [dStatus !== 'pending', dStatus === 'pending' ? 'Discount waiting for manager approval' : 'Discount settled'],
        [Math.abs(due) < 0.005, Math.abs(due) < 0.005 ? 'Payments equal the total' : `Payments differ from the total by ${money(due)}`],
      ];
      const ready = checks.every(c => c[0]);
      const markDone = ['Arrived', 'In Progress'].includes(b.status) ? btn('Mark service done myself', 'small', async () => {
        if (await confirmDialog('The technician has not marked this service as done. Mark it done on their behalf? This is recorded in the log.', 'Mark as done')) act(() => setStatus(b.id, 'Service Done'), 'Marked as done');
      }) : null;
      const prior = (b.invoices || []).filter(i => i.kind === 'invoice' && !i.credited_by)[0];     // reopened card: the invoice issued before
      if (!S.billName && !S.billNameEdited) S.billName = b.customer_name || '';
      const bn = h('input', { type: 'text', placeholder: b.customer_name, value: S.billName, oninput: () => { S.billName = bn.value; S.billNameEdited = true; } });
      const bc = h('input', { type: 'text', placeholder: 'Only if the customer asks', value: S.billCompany, oninput: () => { S.billCompany = bc.value; } });
      const bt = h('input', { type: 'text', inputmode: 'numeric', maxlength: 15, placeholder: 'Only if the customer asks', value: S.billTrn, oninput: () => { S.billTrn = bt.value.replace(/\D/g, ''); bt.value = S.billTrn; drawInv(); } });
      const invMsg = h('div', {});
      const invFields = h('div', { class: 'stack' });
      const trnOk = !!state.settings.trn;
      const billBad = () => S.billTrn && S.billTrn.length !== 15;
      function drawInv() {
        setKids(invMsg,
          !trnOk ? h('p', { class: 'warn-box' }, 'The salon TRN is not set. A manager must enter it in Setup before invoices can be issued.') : null,
          billBad() ? h('p', { class: 'hint error' }, 'The customer TRN must be 15 digits.') : null,
          prior ? h('p', { class: 'hint' }, `Invoice ${prior.number} was issued before. If nothing changed it stays valid. If amounts changed, a credit note cancels it and a new invoice is issued.`) : null);
        if (typeof doneBtn !== 'undefined') doneBtn.disabled = !ready || !trnOk || !!billBad();
      }
      invFields.append(h('p', { class: 'muted' }, 'Tax invoice for the customer'), field('Invoice to', bn), field('Company name', bc), field('Customer TRN', bt));
      const tipMethod = h('select', { onchange: () => { S.tipMethod = tipMethod.value; } }, tipMethods().map(m => h('option', { value: m, selected: m === S.tipMethod }, m)));
      const tipAmount = h('input', { type: 'number', min: 0, step: '0.01', placeholder: 'Tip amount (card / transfer only)', value: S.tipAmount, style: 'width:200px',
        oninput: () => { S.tipAmount = tipAmount.value; drawSplit(); } });
      const splitBox = h('div', { class: 'stack' });
      const weights = techs.map(t => [t, lines.filter(l => l.technician_id === t && l.status === 'active' && l.confirmed).reduce((a, l) => a + l.price * l.qty, 0)]);
      const wSum = weights.reduce((a, w) => a + w[1], 0);
      function drawSplit() {
        const amt = +S.tipAmount || 0;
        if (!amt || techs.length < 2) return setKids(splitBox);
        let left = amt; const auto = {};
        weights.forEach(([t, w], i) => { const v = i === weights.length - 1 ? left : round2(amt * (wSum ? w / wSum : 1 / weights.length)); auto[t] = v; left = round2(left - v); });
        if (!S.splitOpen) return setKids(splitBox, h('p', { class: 'hint' }, `Split in proportion to each technician's price: ${weights.map(([t]) => `${techName(t)} ${money(auto[t])}`).join(', ')}. `,
          h('a', { href: '#', onclick: e => { e.preventDefault(); S.split = { ...auto }; S.splitOpen = true; drawSplit(); } }, 'Adjust')));
        const ins = techs.map(t => h('label', { class: 'field' }, h('span', {}, techName(t)), h('input', { type: 'number', step: '0.01', min: 0, value: S.split[t] ?? auto[t], style: 'width:120px', oninput: e => { S.split[t] = +e.target.value; } })));
        setKids(splitBox, h('div', { class: 'row gap wrap' }, ins), h('p', { class: 'hint' }, 'The amounts must add up to the tip. ', h('a', { href: '#', onclick: e => { e.preventDefault(); S.splitOpen = false; drawSplit(); } }, 'Back to proportional')));
      }
      drawSplit();
      const doneBtn = btn('Issue invoice and complete', 'primary', async () => {
        if (!await confirmDialog(`Issue the tax invoice and complete this job card for ${money(tot.total)}? It will be locked.`, 'Issue invoice')) return;
        const amt = +S.tipAmount || 0;
        const tips = amt > 0 ? [{ method: S.tipMethod, amount: amt, ...(S.splitOpen ? { split: S.split } : {}) }] : [];
        act(() => completeBooking(b.id, tips, { name: S.billName.trim(), company: S.billCompany.trim(), trn: S.billTrn }), 'Invoice issued, job card completed');
      }, ready ? {} : { disabled: true });
      completeCard = h('section', { class: 'card' }, h('h3', {}, 'Complete the job card'),
        h('ul', { class: 'checks' }, checks.map(([ok, t], i) => h('li', { class: ok ? 'ok' : 'no' }, `${t} `, i === 0 && !ok ? markDone : null))),
        invFields, invMsg,
        h('div', { class: 'field' }, h('span', {}, 'Tip (optional)'), h('div', { class: 'row gap wrap' }, tipMethod, tipAmount)), splitBox,
        h('p', { class: 'hint' }, 'Cash tips handed straight to the technician are not recorded.'),
        doneBtn);
      drawInv();
    }

    // ---- completed: lock, tips, refunds ----
    let doneCard = null;
    if (completed) {
      const tips = b.booking_tips || [], refunds = (b.booking_refunds || []).sort((x, y) => new Date(x.requested_at) - new Date(y.requested_at));
      const refunded = round2(refunds.filter(r => r.status !== 'rejected').reduce((a, r) => a + Number(r.amount), 0));
      const refundable = round2(paid - refunded);
      const ra = [];
      if (front && refundable > 0.004) ra.push(btn('Request refund', 'small', () => refundDialog(b, refundable)));
      if (isManager) { const slot = h('span', {}); ra.push(slot); fetchClose(dateKey(new Date(b.completed_at || b.start_at))).then(c => {
        if (c) slot.replaceChildren(h('span', { class: 'hint' }, 'This day is closed. Reopen the day (Close the day) before this job card can be reopened.'));
        else slot.replaceChildren(reopenBtn);
      }).catch(() => slot.replaceChildren(reopenBtn)); }
      const reopenBtn = btn('Reopen job card', 'small', () => {
        const reason = h('input', { type: 'text', placeholder: 'Reason (required)' });
        asPrompt('Reopen job card', h('div', { class: 'stack' }, h('p', {}, 'The job card becomes editable again. This is logged. The invoice already issued is NOT cancelled. When you complete the card again, the system compares the bill: if nothing changed the same invoice stays; if amounts changed, a credit note cancels it and a new invoice is issued.'), reason), 'Reopen',
          async () => { if (!reason.value.trim()) throw new Error('Give a reason'); await reopenBooking(b.id, reason.value.trim()); toast('Reopened', 'success'); load(); });
      });
      doneCard = h('section', { class: 'card locked' }, h('h3', {}, '🔒 Completed'),
        h('p', { class: 'muted' }, `Completed ${b.completed_at ? fmtDateTime(b.completed_at) : ''}${b.external_invoice_no ? ` · POS invoice ${b.external_invoice_no}` : ''}`),
        invoiceTrail(b.invoices || [], b.customers?.phone),
        tips.length ? h('div', {}, h('strong', {}, 'Tips: '), tips.map(t => `${techName(t.technician_id)} ${money(t.amount)} (${t.method}${t.status === 'paid' ? ', paid' : ', owed'})`).join(' · ')) : null,
        refunds.length ? h('table', { class: 'tbl' }, h('tbody', {}, refunds.map(r => h('tr', {},
          h('td', {}, `Refund ${money(r.amount)} · ${r.method}`), h('td', { class: 'muted' }, r.reason), h('td', {}, h('span', { class: `badge ds-${r.status === 'requested' ? 'pending' : r.status}` }, r.status)),
          h('td', {}, isManager && r.status === 'requested' ? [btn('Approve', 'small primary', () => act(() => decideRefund(r.id, true), 'Refund approved')), ' ', btn('Reject', 'small danger-ghost', () => act(() => decideRefund(r.id, false), 'Refund rejected'))] : null))))) : null,
        ra.length ? h('div', { class: 'job-actions' }, ra) : null);
    }

    setKids(box,
      h('div', { class: 'row gap' }, h('a', { class: 'btn', href: '#/jobcards' }, '‹ Job cards')),
      flagBanner(flag),
      notes.length ? h('section', { class: 'card' }, h('h3', {}, 'Notes from technicians'),
        h('div', { class: 'note-list' }, notes.map(n => h('div', { class: `note-item${n.resolved_at ? ' seen' : ''}` },
          h('div', {}, n.body), h('div', { class: 'row gap spread' }, h('span', { class: 'muted small' }, `${n.author_name} · ${fmtDateTime(n.created_at)}`),
            n.resolved_at ? h('span', { class: 'muted small' }, 'Seen') : (front ? btn('Mark as seen', 'small', () => act(() => resolveBookingNote(n.id))) : null)))))) : null,
      h('div', { class: `card job st-${b.status.toLowerCase().replace(/\s+/g, '-')}` },
        h('div', { class: 'row gap spread' }, h('h2', { class: 'view-title' }, `${b.ref} · ${b.customer_name}`), statusBadge(b.status)),
        h('p', { class: 'muted' }, `${fmtDateTime(b.start_at)} – ${timeKey(new Date(b.end_at))} · ${b.location === 'HS' ? 'Home service' : 'In salon'}${b.customers?.phone ? ` · ${b.customers.phone}` : ''}`),
        b.location === 'HS' ? h('p', {}, `🏠 ${b.addr_building}, ${b.addr_unit} · contact ${b.addr_contact || b.customers?.phone || '—'}`) : null,
        b.notes ? h('p', {}, `Note: ${b.notes}`) : null,
        actions.length ? h('div', { class: 'job-actions' }, actions) : null,
        front && b.status === 'Arrived' ? h('p', { class: 'hint' }, 'The technician has not started yet. Changes are logged and shown to the technician when they press Start.') : null),
      progressCard,
      servicesCard,
      ['Cancelled', 'No Show', 'Confirmed'].includes(b.status) ? null : h('div', { class: 'jc-grid' }, h('div', { class: 'stack' }, totalsCard, payCard), h('div', { class: 'stack' }, completeCard, doneCard)));
  }
  root.replaceChildren(box);
  await load();
  return { refresh: load };
}
