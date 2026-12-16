import { state, fetchBookings, setStatus, techName, addLine, proposePrice, technicianJobSummary, customerFlagForBooking, addBookingNote, fetchBookingNotes } from '../store.js?v=202612161807';
import { pickService } from '../picker.js?v=202612161807';
import { h, toast, errMsg, openModal, statusBadge, money, flagBanner, setKids } from '../ui.js?v=202612161807';
import { todayKey, dateKey, addDays, dayRange, timeKey, fmtDay, fmtDateTime } from '../logic.js?v=202612161807';

// Start: the technician sees the services (including any changed at arrival) and presses Start to acknowledge them
function startDialog(b, mine) {
  return new Promise(resolve => {
    let answered = false;
    const end = v => close => { answered = true; resolve(v); close(); };
    openModal(b.location === 'HS' ? 'Start now?' : 'Start the service?', h('div', { class: 'stack' },
      h('p', {}, h('strong', {}, `${b.customer_name}`)),
      b.location === 'HS' ? h('p', { class: 'hint' }, 'Confirm you have arrived at the customer.') : null,
      h('div', { class: 'start-list' }, mine.map(l => h('div', { class: 'start-item' }, `${l.name}${l.qty > 1 ? ` ×${l.qty}` : ''} · ${Math.round((new Date(l.end_at) - new Date(l.start_at)) / 60000)} min`, l.added_at_arrival ? h('span', { class: 'tag-arrival' }, 'added at arrival') : null))),
      h('p', { class: 'hint' }, 'Pressing Start means you have seen these services.')),
      [{ label: 'Cancel', onClick: end(false) }, { label: 'Start', class: 'primary', onClick: end(true) }], { confirm: true, onClose: () => { if (!answered) resolve(false); } });
  });
}
const arrivalText = ac => ac ? `Updated at arrival: ${[...(ac.added || []).map(n => `${n} added`), ...(ac.removed || []).map(n => `${n} removed`)].join(', ')} (by ${ac.role === 'manager' ? 'the manager' : 'reception'}, ${timeKey(new Date(ac.at))})` : '';

// "Service done": an optional note to reception first (e.g. which extras were done, or the price when it is not fixed)
function finishDialog(b, onDone, sumLines) {
  const note = h('textarea', { rows: 5, maxlength: 1000, placeholder: 'e.g. Also did nail art on both hands, customer agreed. Or: starting-price service, final price should be …', 'aria-label': 'Note to reception' });
  // "from" services: the technician proposes the final price, reception confirms it
  const me = state.profile.technician_id;
  const fromLines = (sumLines ? sumLines.filter(l => l.mine).map(l => ({ ...l, technician_id: me })) : (b.booking_lines || [])).filter(l => l.technician_id === me && l.status === 'active' && l.price_type === 'from' && !l.combo_id && l.price_confirmed === false);
  const fields = fromLines.map(l => ({ l, price: h('input', { type: 'number', inputmode: 'decimal', min: '0.01', step: '0.01', value: l.proposed_price ?? l.list_price, 'aria-label': `Final price of ${l.name}` }),
    why: h('input', { type: 'text', maxlength: 80, placeholder: 'Reason (needed if the price changes)', value: l.proposed_reason || '' }) }));
  const priceBox = fields.length ? h('div', { class: 'price-prop' }, h('strong', {}, 'Final price'),
    ...fields.map(f => h('div', { class: 'price-prop-row' }, h('div', { class: 'muted small' }, `${f.l.name}${f.l.qty > 1 ? ` ×${f.l.qty} (per unit)` : ''} · starting price ${money(f.l.list_price)}`),
      h('div', { class: 'row gap' }, h('span', {}, 'AED'), f.price), f.why)),
    h('p', { class: 'hint' }, 'Reception confirms the final price. The price can be higher or lower than the starting price. Any change needs a reason.')) : null;
  openModal('Service done', h('div', { class: 'stack' },
    h('p', {}, h('strong', {}, b.customer_name)),
    priceBox,
    h('label', { class: 'field' }, h('span', {}, 'Note to reception (optional)'), note),
    h('p', { class: 'hint' }, 'Tell reception about extras you did, a price that is not fixed, or anything else they need before they complete the job card.')),
    [{ label: 'Service done', class: 'primary', onClick: async close => {
      try {
        for (const f of fields) {
          const v = Number(f.price.value);
          if (!(v > 0)) throw new Error(`Enter the final price of ${f.l.name}`);
          if (v !== Number(f.l.list_price) && !f.why.value.trim()) throw new Error(`Give a reason for the price change of ${f.l.name}`);
          if (v !== Number(f.l.proposed_price ?? f.l.list_price) || f.why.value.trim() !== (f.l.proposed_reason || '')) await proposePrice(f.l.id, v, f.why.value.trim());
        }
        if (note.value.trim()) await addBookingNote(b.id, note.value.trim());
        await setStatus(b.id, 'Service Done');
        toast('Your part is marked done', 'success'); close(); onDone();
      } catch (e) { toast(errMsg(e), 'error'); }
    } }]);
}

// the technician proposes (or edits) the final price of one "from" service
function proposalDialog(l, onDone) {
  const price = h('input', { type: 'number', inputmode: 'decimal', min: '0.01', step: '0.01', value: l.proposed_price ?? l.list_price });
  const why = h('input', { type: 'text', maxlength: 80, placeholder: 'Reason (needed if the price changes)', value: l.proposed_reason || '' });
  openModal(`Final price: ${l.name}`, h('div', { class: 'stack' },
    h('p', { class: 'muted' }, `Starting price ${money(l.list_price)}${l.qty > 1 ? ' (per unit)' : ''}. Reception confirms the final price. It can be higher or lower. Any change needs a reason.`),
    h('label', { class: 'field' }, h('span', {}, 'Final price (AED)'), price), h('label', { class: 'field' }, h('span', {}, 'Reason'), why)),
    [{ label: 'Save proposal', class: 'primary', onClick: async close => {
      try {
        const v = Number(price.value);
        if (!(v > 0)) throw new Error('Enter the final price');
        if (v !== Number(l.list_price) && !why.value.trim()) throw new Error('Give a reason for the price change');
        await proposePrice(l.id, v, why.value.trim()); toast('Proposal sent to reception', 'success'); close(); onDone();
      } catch (e) { toast(errMsg(e), 'error'); }
    } }]);
}

// Technician's phone-friendly view of their own day (extras reporting arrives in Stage B)
export async function mount(root, { arg } = {}) {
  if ((arg || '').startsWith('job-')) return summary(root, arg.slice(4));
  const me = state.profile.technician_id;
  const S = { filter: 'focus', date: /^\d{4}-\d{2}-\d{2}$/.test(arg || '') ? arg : todayKey(), list: [] };
  const box = h('div', { class: 'stack' });
  const dateLabel = h('small', {});
  const chipBox = h('div', { class: 'fchips' });
  async function load() {
    try {
      const [from, to] = dayRange(S.date);
      S.list = (await fetchBookings({ from, to, technicianId: me })).filter(b => !['Cancelled', 'No Show'].includes(b.status));
      draw();
    } catch (e) { toast(errMsg(e), 'error'); }
  }
  async function act(fn, msg) { try { await fn(); toast(msg, 'success'); await load(); } catch (e) { toast(errMsg(e), 'error'); } }

  function draw() {
    dateLabel.textContent = fmtDay(S.date, { weekday: 'long', day: 'numeric', month: 'long' });
    const info = S.list.map(b => {
      const mine = (b.booking_lines || []).filter(l => l.technician_id === me && l.status === 'active');
      if (!mine.length) return null;   // nothing of this booking is left for this technician
      const started = mine.filter(l => l.tech_started_at).map(l => +new Date(l.tech_started_at)), myDone = mine.every(l => l.tech_done_at);
      const ready = (b.location === 'IS' && b.status === 'Arrived') || (b.location === 'HS' && b.status === 'Confirmed') || (b.status === 'In Progress' && !started.length);
      const working = b.status === 'In Progress' && started.length && !myDone;
      const done = myDone || ['Service Done', 'Completed'].includes(b.status);
      const group = done ? 'done' : (ready || working || b.status === 'Arrived') ? 'focus' : 'later';
      return { b, mine, started, myDone, ready, working, group };
    }).filter(Boolean);
    const count = g => info.filter(x => g === 'all' || x.group === g).length;
    chipBox.replaceChildren(...[['focus', 'Focus'], ['later', 'Later'], ['done', 'Done'], ['all', 'All']].map(([k, label]) =>
      h('button', { class: `fchip${S.filter === k ? ' on' : ''}`, onclick: () => { S.filter = k; draw(); } }, label, h('b', {}, String(count(k))))));
    const cards = info.filter(x => S.filter === 'all' || x.group === S.filter).map(({ b, mine, started, myDone, ready, working }) => {
      const first = mine[0].name, svc = mine.length > 1 ? `${first} +${mine.length - 1}` : first;
      const chips = [];
      if (working) chips.push(['amb', `Working · since ${timeKey(new Date(Math.min(...started)))}`]);
      if (myDone) chips.push(['grn', '✓ You are done'], ...(b.status === 'In Progress' ? [['', 'Waiting for the others']] : []));
      if (mine.some(l => l.kind === 'additional' && !l.confirmed)) chips.push(['blu', 'Extra waiting']);
      if (b.location === 'HS') chips.push(['blu', '🏠 Home visit']);
      if (b.status === 'Confirmed' && b.location === 'IS') chips.push(['', 'Not arrived yet']);
      if (b.arrival_change && ['Confirmed', 'Arrived'].includes(b.status)) chips.push(['amb', 'Updated']);
      return h('div', { class: `card job2 st-${b.status.toLowerCase().replace(/\s+/g, '-')}` },
        h('div', { class: 'j2-top' }, h('strong', {}, timeKey(new Date(Math.min(...mine.map(l => +new Date(l.start_at)))))), h('span', { class: 'j2-name' }, b.customer_name), statusBadge(b.status)),
        h('div', { class: 'j2-svc' }, svc),
        chips.length ? h('div', { class: 'j2-chips' }, chips.map(([c, t]) => h('span', { class: `chip ${c}` }, t))) : null,
        h('div', { class: 'j2-act' },
          ready ? h('button', { class: 'btn primary', onclick: async () => {
            if (await startDialog(b, mine)) act(() => setStatus(b.id, 'In Progress'), 'Started');
          } }, 'Start') : working ? h('a', { class: 'btn primary', href: `#/myday/job-${b.id}` }, 'Open to finish') : null,
          ready ? h('a', { class: 'j2-more', href: `#/myday/job-${b.id}` }, 'Job summary ›') : working ? null : h('a', { class: 'btn', href: `#/myday/job-${b.id}` }, 'Job summary')));
    });
    const empties = { focus: 'Nothing needs you right now.', later: 'No later bookings.', done: 'Nothing finished yet.', all: 'Nothing booked for you on this day.' };
    box.replaceChildren(...(cards.length ? cards : [h('p', { class: 'hint' }, empties[S.filter])]));
  }
  const go = n => { S.date = addDays(S.date, n); load(); };
  root.replaceChildren(h('h2', { class: 'view-title' }, `My day · ${techName(me)}`),
    h('div', { class: 'datebar' }, h('button', { class: 'nb', 'aria-label': 'Previous day', onclick: () => go(-1) }, '‹'),
      h('button', { class: 'dl', onclick: () => { S.date = todayKey(); load(); } }, h('strong', {}, 'Today'), dateLabel), h('button', { class: 'nb', 'aria-label': 'Next day', onclick: () => go(1) }, '›')), chipBox, box);
  await load();
  return { refresh: load };
}

// Full-screen read-only summary: the technician can walk the customer through the services and the cost
async function summary(root, id) {
  const me = state.profile.technician_id;
  const box = h('div', { class: 'stack' });
  const back = h('a', { class: 'btn', href: '#/myday' }, '‹ My day');
  async function load() {
    try {
      const [sum, flag, notes] = await Promise.all([technicianJobSummary(id), customerFlagForBooking(id), fetchBookingNotes(id).catch(() => [])]);
      if (!sum) { setKids(box, h('p', { class: 'hint' }, 'This job is not available.')); return; }
      draw(sum, flag, notes || []);
    } catch (e) { setKids(box, h('p', { class: 'hint error' }, errMsg(e))); }
  }
  async function act(fn, msg) { try { await fn(); toast(msg, 'success'); await load(); } catch (e) { toast(errMsg(e), 'error'); } }
  function draw({ booking: b, lines, totals: t, rejected = [], progress = [] }, flag, notes) {
    const myProg = progress.find(p => p.mine) || {}, myStarted = !!myProg.started_at, myDone = !!myProg.done_at;
    // waiting amount: unconfirmed extras (at the proposed price if the technician proposed one) plus the rise of a proposed final price on confirmed services
    const pendingAmt = lines.reduce((a, l) => {
      const prop = l.price_type === 'from' && l.price_confirmed === false && l.proposed_price != null ? Number(l.proposed_price) : Number(l.price);
      return a + (l.confirmed === false ? prop * l.qty : (prop - Number(l.price)) * l.qty);
    }, 0);
    const pending = lines.some(l => l.confirmed === false), unpriced = lines.some(l => l.confirmed !== false && l.price_confirmed === false);
    const ready = (b.location === 'IS' && b.status === 'Arrived') || (b.location === 'HS' && b.status === 'Confirmed') || (b.status === 'In Progress' && !myStarted);
    const when = `${fmtDay(timeKeyDate(b.start_at), { weekday: 'short', day: 'numeric', month: 'short' })} · ${timeKey(new Date(b.start_at))}–${timeKey(new Date(b.end_at))}`;
    setKids(box,
      h('div', { class: `card job st-${b.status.toLowerCase().replace(/\s+/g, '-')}` },
        h('div', { class: 'row gap spread' }, h('h2', { class: 'view-title' }, b.customer_name), statusBadge(b.status)),
        h('p', { class: 'muted' }, `${when} · ${b.location === 'HS' ? 'Home service' : 'In salon'}`),
        b.location === 'HS' ? h('p', {}, `🏠 ${b.addr_building}, ${b.addr_unit}${b.addr_contact ? ` · contact ${b.addr_contact}` : ''}`) : null,
        b.notes ? h('p', {}, `Note: ${b.notes}`) : null),
      flagBanner(flag),
      b.arrival_change && ['Confirmed', 'Arrived'].includes(b.status) ? h('div', { class: 'arrival-note' }, arrivalText(b.arrival_change)) : null,
      progress.length > 1 || (progress.length === 1 && myStarted) ? h('section', { class: 'card sum-card' }, h('h3', {}, 'Progress'),
        h('div', { class: 'prog' }, progress.map(p => h('div', { class: 'prog-row' }, h('span', {}, h('strong', {}, p.technician), p.mine ? ' (you)' : ''),
          p.done_at ? h('span', { class: 'prog-ok' }, `✓ Done ${timeKey(new Date(p.done_at))}`)
            : p.started_at ? h('span', { class: 'prog-wk' }, `Working · started ${timeKey(new Date(p.started_at))}`) : h('span', { class: 'muted' }, 'Not started')))),
        myDone && b.status === 'In Progress' ? h('p', { class: 'hint', style: 'margin:.5rem 0 0' }, 'The job card goes to reception when everyone has finished.') : null) : null,
      h('section', { class: 'card sum-card' }, h('h3', {}, 'Services'),
        h('div', { class: 'sum-lines' }, lines.map(l => {
          const waiting = l.confirmed === false, from = l.price_type === 'from' && l.price_confirmed === false;
          return h('div', { class: `sum-line${l.mine ? ' mine' : ''}${waiting ? ' waiting' : ''}` },
            h('div', { class: 'sum-main' }, h('strong', {}, `${l.name}${l.qty > 1 ? ` ×${l.qty}` : ''}`),
              h('div', { class: 'muted small' }, `${l.technician}${l.mine ? ' (you)' : ''} · ${timeKey(new Date(l.start_at))}–${timeKey(new Date(l.end_at))}${l.kind === 'additional' ? ' · extra' : ''}`),
              l.added_at_arrival ? h('div', {}, h('span', { class: 'tag-arrival' }, 'Added at arrival')) : null,
              waiting ? h('div', { class: 'small flag' }, 'Waiting for reception to confirm. Not in the total yet') : null,
              !waiting && l.kind === 'additional' && l.reported_by === 'technician' && b.status !== 'Completed' ? h('div', { class: 'small flag' }, 'Added by you. Reception will review it') : null,
              from && l.proposed_price == null ? h('div', { class: 'small flag' }, 'Starting price. Reception sets the final price') : null,
              from && l.proposed_price != null ? h('div', { class: 'small flag' }, `Your proposal: ${money(l.proposed_price)}${l.proposed_reason ? ` (${l.proposed_reason})` : ''}. Waiting for reception`) : null,
              l.price_type === 'from' && l.price_confirmed && l.proposed_price != null && l.mine ? h('div', { class: 'small muted' },
                Number(l.price) === Number(l.proposed_price) ? `Final price confirmed: ${money(l.price)}` : `You proposed ${money(l.proposed_price)}. Reception set ${money(l.price)}${l.price_reason ? ` (${l.price_reason})` : ''}`) : null,
              from && l.mine && ['In Progress', 'Service Done'].includes(b.status) && !l.combo_code ? h('button', { class: 'btn small', onclick: () => proposalDialog(l, load) }, l.proposed_price == null ? 'Propose final price' : 'Edit proposal') : null),
            h('div', { class: 'sum-price' }, `${from ? 'from ' : ''}${money(Number(l.price) * l.qty)}`));
        }))),
      rejected.length ? h('section', { class: 'card sum-card' }, h('h3', {}, 'Rejected extras'),
        h('div', { class: 'note-list' }, rejected.map(r => h('div', { class: 'note-item' }, h('strong', {}, r.name), h('div', { class: 'muted small' }, `Rejected: ${r.reason || 'no reason given'}`))))) : null,
      h('section', { class: 'card sum-card' }, h('h3', {}, 'Cost'),
        h('div', { class: 'sum-row total' }, h('span', {}, 'Services total'), h('span', {}, money(t.subtotal))),
        pendingAmt !== 0 ? h('div', { class: 'sum-row pending' }, h('span', {}, 'Waiting for reception'), h('span', {}, `${pendingAmt > 0 ? "+" : "−"} ${money(Math.abs(pendingAmt))}`)) : null,
        pendingAmt !== 0 ? h('div', { class: 'sum-row pending newtotal' }, h('span', {}, 'New total (if reception confirms)'), h('span', {}, money(Number(t.subtotal) + pendingAmt))) : null,
        pending || unpriced ? h('p', { class: 'hint' }, 'The total can still change: some services are waiting for reception to confirm them or set the final price.') : null),
      notes.length ? h('section', { class: 'card sum-card' }, h('h3', {}, 'Notes to reception'),
        h('div', { class: 'note-list' }, notes.map(n => h('div', { class: `note-item${n.resolved_at ? ' seen' : ''}` },
          h('div', {}, n.body), h('div', { class: 'muted small' }, `${n.author_name} · ${fmtDateTime(n.created_at)} · ${n.resolved_at ? 'Seen by reception' : 'Sent, not seen yet'}`))))) : null,
      h('div', { class: 'sum-actions' },
        ready ? h('button', { class: 'btn primary', onclick: async () => { if (await startDialog(b, lines.filter(l => l.mine))) act(() => setStatus(b.id, 'In Progress'), 'Started'); } }, 'Start') : null,
        b.status === 'In Progress' && myStarted && !myDone ? h('button', { class: 'btn primary', onclick: () => pickService({ loc: b.location, title: 'Add an extra service you did', filter: sv => state.techServices.get(me)?.has(sv.id),
          onPick: async sv => { try { await addLine(b.id, sv.id, 1, me); toast(`${sv.name} added. Reception will confirm it`, 'success'); load(); } catch (e) { toast(errMsg(e), 'error'); } } }) }, '+ Add an extra service you did') : null,
        b.status === 'In Progress' && myStarted && !myDone ? h('button', { class: 'btn primary', onclick: () => finishDialog(b, load, lines) }, 'Service done') : null),
      b.status === 'In Progress' && myStarted && !myDone ? h('p', { class: 'hint' }, 'Reception confirms an extra before it counts. Add extras before you press Service done. After that, ask reception to book it as a new booking.') : null);
  }
  root.replaceChildren(h('div', { class: 'row gap' }, back), box);
  await load();
  const timer = setInterval(() => { if (!document.hidden && root.isConnected) load(); }, 20000);
  return { refresh: load, destroy: () => clearInterval(timer) };
}
const timeKeyDate = iso => dateKey(new Date(iso));
