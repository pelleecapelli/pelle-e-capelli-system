import { state, fetchBookings, techName, fetchApprovals } from '../store.js?v=202612111824';
import { h, toast, errMsg, statusBadge, money } from '../ui.js?v=202612111824';
import { todayKey, dayRange, timeKey } from '../logic.js?v=202612111824';

// Landing page for every role. Stage A: today's operations. Money blocks, quotas and approvals arrive in Stage C.
export async function mount(root) {
  const role = state.profile.role;
  const body = h('div', { class: 'stack' });
  async function load() {
    try {
      const [f, t] = dayRange(todayKey());
      let rows = await fetchBookings({ from: f, to: t, technicianId: role === 'technician' ? state.profile.technician_id : undefined });
      const count = s => rows.filter(b => b.status === s).length;
      const stats = role === 'technician'
        ? [['Today', rows.filter(b => !['Cancelled', 'No Show'].includes(b.status)).length], ['In progress', count('In Progress')], ['Done', count('Service Done') + count('Completed')]]
        : [['Bookings today', rows.filter(b => !['Cancelled', 'No Show'].includes(b.status)).length], ['Confirmed', count('Confirmed')], ['Arrived', count('Arrived')], ['In progress', count('In Progress')], ['To complete', count('Service Done')], ['Completed', count('Completed')], ['Cancelled / no-show', count('Cancelled') + count('No Show')]];
      const next = rows.filter(b => ['Confirmed', 'Arrived', 'In Progress'].includes(b.status)).slice(0, 8);
      let appr = null;
      if (role === 'manager') {
        try {
          const a = await fetchApprovals();
          if (a.discounts.length || a.refunds.length) appr = h('section', { class: 'card' }, h('h3', {}, 'Needs your approval'),
            ...a.discounts.map(d => h('a', { class: 'appr', href: `#/jobcards/${d.id}` }, `Discount ${+(d.discount_pct * 100).toFixed(1)}% · ${d.customer_name} · ${d.ref} · ${d.discount_reason || ''}`)),
            ...a.refunds.map(r => h('a', { class: 'appr', href: `#/jobcards/${r.booking_id}` }, `Refund ${money(r.amount)} · ${r.bookings?.customer_name || ''} · ${r.reason}`)));
        } catch { /* approvals need Stage B tables; ignore until applied */ }
      }
      body.replaceChildren(
        appr,
        h('div', { class: 'stat-grid' }, stats.map(([k, v]) => h('div', { class: 'stat' }, h('strong', {}, String(v)), h('span', {}, k)))),
        h('h3', {}, 'Coming up today'),
        next.length ? h('div', { class: 'stack' }, next.map(b => h('a', { class: 'card job', href: role === 'technician' ? '#/myday' : `#/jobcards/${b.id}` },
          h('div', { class: 'row gap spread' }, h('strong', {}, `${timeKey(new Date(b.start_at))} · ${b.customer_name}`), statusBadge(b.status)),
          h('div', { class: 'muted' }, [...new Set((b.booking_lines || []).map(l => techName(l.technician_id)))].join(', '))))) : h('p', { class: 'hint' }, 'Nothing else today.'));
    } catch (e) { toast(errMsg(e), 'error'); }
  }
  root.replaceChildren(h('h2', { class: 'view-title' }, 'Dashboard'), body);
  await load();
  return { refresh: load };
}
