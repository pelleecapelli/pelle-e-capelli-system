import { state, fetchBookings, techName, fetchApprovals, dashboardData, commissionDays, fetchSalonTarget, fetchTipsOwed, fetchPayouts } from '../store.js?v=202612112148';
import { h, toast, errMsg, statusBadge, money, setKids } from '../ui.js?v=202612112148';
import { todayKey, addDays, dayRange, timeKey } from '../logic.js?v=202612112148';
import { barChart, hBars, meter } from '../charts.js?v=202612112148';

const dayLabel = k => String(+k.slice(8, 10));
const sum = (a, f) => a.reduce((n, x) => n + Number(f(x) || 0), 0);

// Landing page for every role: today at a glance, then charts shaped by who is looking.
export async function mount(root) {
  const role = state.profile.role;
  const S = { span: 14 };
  const body = h('div', { class: 'stack' });
  const range = h('div', { class: 'range', role: 'group', 'aria-label': 'Chart period' });

  async function ops() {
    const [f, t] = dayRange(todayKey());
    const rows = await fetchBookings({ from: f, to: t, technicianId: role === 'technician' ? state.profile.technician_id : undefined });
    const count = s => rows.filter(b => b.status === s).length;
    const live = rows.filter(b => !['Cancelled', 'No Show'].includes(b.status)).length;
    const stats = role === 'technician'
      ? [['Today', live], ['In progress', count('In Progress')], ['Done', count('Service Done') + count('Completed')]]
      : [['Bookings today', live], ['Confirmed', count('Confirmed')], ['Arrived', count('Arrived')], ['In progress', count('In Progress')], ['To complete', count('Service Done')], ['Completed', count('Completed')], ['Cancelled / no-show', count('Cancelled') + count('No Show')]];
    const next = rows.filter(b => ['Confirmed', 'Arrived', 'In Progress'].includes(b.status)).slice(0, 8);
    return { stats, next };
  }

  async function approvals() {
    if (role !== 'manager') return null;
    try {
      const a = await fetchApprovals();
      if (!a.discounts.length && !a.refunds.length) return null;
      return h('section', { class: 'card' }, h('h3', {}, 'Needs your approval'),
        ...a.discounts.map(d => h('a', { class: 'appr', href: `#/jobcards/${d.id}` }, `Discount ${+(d.discount_pct * 100).toFixed(1)}% · ${d.customer_name} · ${d.ref} · ${d.discount_reason || ''}`)),
        ...a.refunds.map(r => h('a', { class: 'appr', href: `#/jobcards/${r.booking_id}` }, `Refund ${money(r.amount)} · ${r.bookings?.customer_name || ''} · ${r.reason}`)));
    } catch { return null; }
  }

  async function signoffs() {
    if (!['owner', 'manager'].includes(role)) return null;
    try {
      const p = (await fetchPayouts(50)).filter(x => !x.signed_at);
      if (!p.length) return null;
      return h('section', { class: 'card' }, h('h3', {}, 'Tip payouts waiting for sign-off'),
        ...p.map(x => h('a', { class: 'appr', href: '#/team' }, `${techName(x.technician_id)} · ${money(x.amount)}`)));
    } catch { return null; }
  }

  async function money_blocks() {
    const today = todayKey(), from = addDays(today, -(S.span - 1)), mStart = today.slice(0, 8) + '01';
    const wide = from < mStart ? from : mStart;
    const [data, com] = await Promise.all([dashboardData(wide, today), commissionDays(mStart, today)]);
    const days = data.days || [];
    const inSpan = days.filter(d => d.day >= from);
    const rev = k => sum(days.filter(d => d.day >= k), d => d.revenue);
    const todayRev = sum(days.filter(d => d.day === today), d => d.revenue);
    const out = [];

    if (role === 'technician') {
      const me = com.filter(c => c.day === today)[0];
      const quota = me?.quota ?? 0;
      let owed = 0, paid = 0;
      try { const tips = await fetchTipsOwed(); owed = sum(tips.filter(t => t.status === 'owed'), t => t.amount); paid = sum(tips.filter(t => t.status === 'paid'), t => t.amount); } catch { /* ignore */ }
      out.push(h('div', { class: 'kpis' },
        h('div', { class: 'kpi' }, h('strong', {}, money(todayRev)), h('span', {}, 'My revenue today')),
        h('div', { class: 'kpi' }, h('strong', {}, money(rev(addDays(today, -6)))), h('span', {}, 'Last 7 days')),
        h('div', { class: 'kpi' }, h('strong', {}, money(rev(mStart))), h('span', {}, 'This month')),
        h('div', { class: 'kpi' }, h('strong', {}, money(sum(com.filter(c => c.day === today), c => c.commission))), h('span', {}, 'Commission today')),
        h('div', { class: 'kpi' }, h('strong', {}, money(sum(com, c => c.commission))), h('span', {}, 'Commission this month')),
        h('div', { class: 'kpi' }, h('strong', {}, money(owed)), h('span', {}, `Tips owed to me${paid ? ` · ${money(paid)} paid out` : ''}`))));
      const q = state.technicians.find(t => t.id === state.profile.technician_id)?.daily_quota;
      if (quota || q) out.push(h('section', { class: 'card' }, h('h3', {}, 'Today’s quota'),
        h('p', { class: 'muted' }, `${money(todayRev)} of ${money(quota || q)} — commission starts once the quota is reached, and then applies to the whole day’s total.`), meter(todayRev, quota || q)));
    } else {
      let target = null; try { target = await fetchSalonTarget(); } catch { /* ignore */ }
      out.push(h('div', { class: 'kpis' },
        h('div', { class: 'kpi' }, h('strong', {}, money(todayRev)), h('span', {}, 'Revenue today (before VAT)')),
        h('div', { class: 'kpi' }, h('strong', {}, money(rev(addDays(today, -6)))), h('span', {}, 'Last 7 days')),
        h('div', { class: 'kpi' }, h('strong', {}, money(rev(mStart))), h('span', {}, 'This month')),
        h('div', { class: 'kpi' }, h('strong', {}, money(sum(com.filter(c => c.day === today), c => c.commission))), h('span', {}, 'Technician commission today'))));
      if (target?.daily_target > 0) out.push(h('section', { class: 'card' }, h('h3', {}, 'Salon daily target'),
        h('p', { class: 'muted' }, `${money(todayRev)} of ${money(target.daily_target)}${todayRev >= target.daily_target ? ' — reached, reception on shift earns ' + +(target.reception_pct * 100).toFixed(2) + '% each' : ''}`), meter(todayRev, target.daily_target)));
    }

    const revItems = inSpan.map(d => ({ label: dayLabel(d.day), value: Number(d.revenue), highlight: d.day === today, tip: `${d.day}: ${money(d.revenue)}` }));
    const bkItems = inSpan.map(d => ({ label: dayLabel(d.day), value: d.bookings, highlight: d.day === today, tip: `${d.day}: ${d.bookings} booking(s)` }));
    const cards = [
      h('section', { class: 'card chart-card' }, h('h3', {}, role === 'technician' ? 'My revenue per day' : 'Revenue per day'), h('div', { class: 'sub' }, 'Completed job cards, before VAT · today in red'), barChart(revItems, { fmt: v => (v >= 1000 ? `${+(v / 1000).toFixed(1)}k` : String(Math.round(v))), title: 'Revenue per day' })),
      h('section', { class: 'card chart-card' }, h('h3', {}, role === 'technician' ? 'My bookings per day' : 'Bookings per day'), h('div', { class: 'sub' }, 'Excluding cancelled and no-shows'), barChart(bkItems, { fmt: v => String(Math.round(v)), title: 'Bookings per day' })),
    ];
    const spanData = span => span;
    if (role !== 'technician' && data.by_tech?.length) cards.push(h('section', { class: 'card chart-card' }, h('h3', {}, 'Revenue by technician'), h('div', { class: 'sub' }, `${from} to ${today}`), hBars(data.by_tech.map(t => ({ label: t.name, value: Number(t.revenue) })), { fmt: v => money(v, 0), title: 'Revenue by technician' })));
    if (data.by_service?.length) cards.push(h('section', { class: 'card chart-card' }, h('h3', {}, 'Top services'), h('div', { class: 'sub' }, 'By revenue'), hBars(data.by_service.map(t => ({ label: t.name, value: Number(t.revenue) })), { fmt: v => money(v, 0), title: 'Top services' })));
    if (role !== 'technician' && data.payments?.length) cards.push(h('section', { class: 'card chart-card' }, h('h3', {}, 'How customers paid'), h('div', { class: 'sub' }, 'Includes VAT'), hBars(data.payments.map(t => ({ label: t.method, value: Number(t.amount) })), { fmt: v => money(v, 0), title: 'Payment methods' })));
    void spanData;
    out.push(h('div', { class: 'chart-grid' }, cards));
    return out;
  }

  async function load() {
    try {
      const [o, ap, so] = await Promise.all([ops(), approvals(), signoffs()]);
      let blocks = []; let moneyError = null;
      try { blocks = await money_blocks(); } catch (e) { moneyError = e; }
      range.replaceChildren(...[7, 14, 30].map(n => h('button', { class: `seg${S.span === n ? ' active' : ''}`, type: 'button', onclick: () => { S.span = n; load(); } }, `${n} days`)));
      const opsBlock = role === 'owner' ? null : [
        h('div', { class: 'stat-grid' }, o.stats.map(([k, v]) => h('div', { class: 'stat' }, h('strong', {}, String(v)), h('span', {}, k)))),
        h('h3', {}, 'Coming up today'),
        o.next.length ? h('div', { class: 'stack' }, o.next.map(b => h('a', { class: 'card job', href: role === 'technician' ? '#/myday' : `#/jobcards/${b.id}` },
          h('div', { class: 'row gap spread' }, h('strong', {}, `${timeKey(new Date(b.start_at))} · ${b.customer_name}`), statusBadge(b.status)),
          h('div', { class: 'muted' }, [...new Set((b.booking_lines || []).map(l => techName(l.technician_id)))].join(', '))))) : h('p', { class: 'hint' }, 'Nothing else today.')];
      setKids(body, ap, so, ...(blocks.length ? [h('div', { class: 'row gap spread' }, h('h3', {}, 'Performance'), range)] : []), ...blocks,
        moneyError ? h('p', { class: 'hint' }, `Charts are not available yet: ${errMsg(moneyError)}`) : null, opsBlock);
    } catch (e) { toast(errMsg(e), 'error'); }
  }
  root.replaceChildren(h('h2', { class: 'view-title' }, 'Dashboard'), body);
  await load();
  return { refresh: load };
}
