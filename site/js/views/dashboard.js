import { state, fetchBookings, techName, fetchApprovals, dashboardData, dashboardExtra, commissionDays, fetchSalonTarget, dashboardHourly, fetchTipsOwed, fetchPayouts } from '../store.js?v=202612161813';
import { h, toast, errMsg, statusBadge, money, setKids } from '../ui.js?v=202612161813';
import { loadAttention } from '../absence.js?v=202612161813';
import { todayKey, addDays, dayRange, timeKey } from '../logic.js?v=202612161813';
import { barChart, hBars, hBarsTarget, meter, lineChart, donut, stackBar, heatmap, stackCols, ring, PAL } from '../charts.js?v=202612161813';

const dayLabel = k => String(+k.slice(8, 10));
const sum = (a, f) => a.reduce((n, x) => n + Number(f(x) || 0), 0);

// Landing page for every role: today at a glance, then charts shaped by who is looking.
export async function mount(root) {
  const role = state.profile.role;
  const S = { span: 0, cmp: true };   // span 0 = Today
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


  const pct = (a, b) => (b > 0 ? ((a - b) / b) * 100 : null);
  const kfmt = v => (v >= 1000 ? `${+(v / 1000).toFixed(1)}k` : String(Math.round(v)));
  function kpi(label, value, cur, prev, { lowerIsBetter = false, spark = null } = {}) {
    const d = S.cmp ? pct(cur, prev) : null;
    const good = d == null ? 'flat' : (d === 0 ? 'flat' : ((d > 0) !== lowerIsBetter ? 'up' : 'down'));
    const sp = spark && spark.length > 1 ? (() => { const mx = Math.max(...spark, 1); const pts = spark.map((v, i) => `${(i / (spark.length - 1)) * 150},${28 - (v / mx) * 24}`).join(' '); const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); svg.setAttribute('viewBox', '0 0 150 30'); svg.setAttribute('class', 'spark'); svg.setAttribute('preserveAspectRatio', 'none'); const pl = document.createElementNS('http://www.w3.org/2000/svg', 'polyline'); pl.setAttribute('points', pts); svg.append(pl); return svg; })() : null;
    return h('div', { class: 'kpi' }, h('span', {}, label), h('strong', {}, value),
      d == null ? (S.cmp ? h('span', { class: 'delta flat' }, 'no earlier figure') : null) : h('span', { class: `delta ${good}` }, `${d > 0 ? '▲' : d < 0 ? '▼' : '•'} ${Math.abs(d).toFixed(1)}% vs previous`), sp);
  }

  async function frontBlocks() {
    const today = todayKey(), len = S.span || 1, from = addDays(today, -(len - 1)), pTo = addDays(from, -1), pFrom = addDays(pTo, -(len - 1));
    const soft = p => p.catch(() => null);
    const [cur, prev, xc, xp] = await Promise.all([dashboardData(from, today), S.cmp ? soft(dashboardData(pFrom, pTo)) : null, soft(dashboardExtra(from, today)), S.cmp ? soft(dashboardExtra(pFrom, pTo)) : null]);
    let target = null; try { target = await fetchSalonTarget(); } catch { /* ignore */ }
    const days = cur.days || [], pdays = prev?.days || [];
    const rev = sum(days, d => d.revenue), prevRev = sum(pdays, d => d.revenue);
    const done = xc?.completed ?? null, avg = done ? rev / done : 0, pAvg = xp?.completed ? prevRev / xp.completed : 0;
    const out = [];
    out.push(h('div', { class: 'kpi5' },
      kpi('Revenue (before VAT)', money(rev, 0), rev, prevRev, { spark: days.map(d => Number(d.revenue)) }),
      xc ? kpi('Job cards completed', String(done), done, xp?.completed ?? 0, { spark: days.map(d => d.bookings) }) : h('div', { class: 'kpi' }, h('span', {}, 'Job cards completed'), h('strong', {}, '—')),
      xc ? kpi('Average per job card', money(avg, 0), avg, pAvg) : h('div', { class: 'kpi' }, h('span', {}, 'Average per job card'), h('strong', {}, '—')),
      xc ? kpi('New customers', String(xc.new_customers), xc.new_customers, xp?.new_customers ?? 0) : h('div', { class: 'kpi' }, h('span', {}, 'New customers'), h('strong', {}, '—')),
      xc ? kpi('Cancelled + no-shows', String(xc.lost), xc.lost, xp?.lost ?? 0, { lowerIsBetter: true }) : h('div', { class: 'kpi' }, h('span', {}, 'Cancelled + no-shows'), h('strong', {}, '—'))));

    const series = [{ name: 'This period', color: PAL[0], points: days.map(d => ({ label: dayLabel(d.day), value: Number(d.revenue), tip: `${d.day}: ${money(d.revenue)}` })) }];
    if (S.cmp && pdays.length) series.push({ name: 'Previous period', color: '#9aa2c4', dash: true, points: pdays.map(d => ({ label: dayLabel(d.day), value: Number(d.revenue), tip: `${d.day}: ${money(d.revenue)}` })) });
    const todayIdx = days.findIndex(d => d.day === today);
    const stH = state.settings || {}, hrOpen = parseInt(String(stH.open_time || '10:00'), 10), hrClose = Math.max(hrOpen + 1, parseInt(String(stH.close_time || '20:00'), 10));
    let hourly = null; if (!S.span) hourly = await dashboardHourly(today).catch(() => null);
    const todayRev = sum(days.filter(d => d.day === today), d => d.revenue), dt = Number(target?.daily_target || 0);
    const metDays = dt > 0 ? days.filter(d => Number(d.revenue) >= dt).length : 0;
    out.push(h('div', { class: 'dash-row r21' },
      h('section', { class: 'card chart-card' }, h('h3', {}, hourly ? 'Revenue by hour' : 'Revenue trend'), h('div', { class: 'sub' }, hourly ? 'Today against the same weekday last week · before VAT' : `Daily, before VAT${S.cmp ? ' · against the previous period' : ''} · today marked`),
        hourly ? lineChart([{ name: 'Today', color: PAL[0], points: (hourly.today || []).filter(p => p.hour >= hrOpen && p.hour <= hrClose).map(p => ({ label: String(p.hour), value: Number(p.revenue), tip: `${p.hour}:00 — ${money(p.revenue)}` })) },
          { name: 'Same weekday last week', color: '#9aa2c4', dash: true, points: (hourly.previous || []).filter(p => p.hour >= hrOpen && p.hour <= hrClose).map(p => ({ label: String(p.hour), value: Number(p.revenue), tip: `${p.hour}:00 — ${money(p.revenue)}` })) }], { title: 'Revenue by hour', fmt: kfmt, W: 720 })
          : lineChart(series, { title: 'Revenue trend', fmt: kfmt, W: 720, mark: todayIdx >= 0 ? todayIdx : null }),
        h('div', { class: 'chart-key' }, (hourly ? [{ name: 'Today', color: PAL[0] }, { name: 'Same weekday last week', color: '#9aa2c4' }] : series).map(x => h('span', {}, h('i', { style: `background:${x.color}` }), x.name)))),
      h('section', { class: 'card chart-card' }, h('h3', {}, 'Daily target'),
        dt > 0 ? [h('div', { class: 'sub' }, `Today ${money(todayRev, 0)} of ${money(dt, 0)}`), ring(todayRev, dt, { sub: 'of today’s target' }), h('p', { class: 'hint', style: 'text-align:center' }, (days.length > 1 ? `Target met on ${metDays} of the last ${days.length} days` : ''))] : h('p', { class: 'hint' }, 'No salon target is set (Setup → Targets).'))));

    const maxT = Math.max(...(cur.by_tech || []).map(t => Number(t.revenue)), 0);
    const row3 = [
      h('section', { class: 'card chart-card' }, h('h3', {}, 'Revenue by technician'), h('div', { class: 'sub' }, `${S.span ? `${from} to ${today}` : 'Today'} · tick = daily target${S.span ? ' × days rostered' : ''}`), hBarsTarget((cur.by_tech || []).map(t => ({ label: t.name, value: Number(t.revenue), target: Number(t.target || 0) })), { fmt: v => money(v, 0), title: 'Revenue by technician against target', W: 340 })),
      xc ? h('section', { class: 'card chart-card' }, h('h3', {}, 'Revenue by category'), h('div', { class: 'sub' }, 'Share of the period'), donut((xc.categories || []).map(c => ({ label: c.name, value: Number(c.revenue) })), { fmt: v => money(v, 0), title: 'Revenue by category', W: 330 })) : null,
      h('section', { class: 'card chart-card' }, h('h3', {}, 'How customers paid'), h('div', { class: 'sub' }, 'Includes VAT'), stackBar((cur.payments || []).map(p => ({ label: p.method, value: Number(p.amount) })), { fmt: v => money(v, 0), title: 'Payment methods' }),
        xc ? [h('h3', { style: 'margin-top:1rem' }, 'Bookings by status'), h('div', { class: 'sub' }, 'All bookings in the period'), stackBar((xc.status || []).map(x => ({ label: x.status, value: x.n, color: { Completed: '#1f8f5c', Cancelled: '#b0b4c4', 'No Show': '#7a7f93' }[x.status] || PAL[2] })), { title: 'Bookings by status' })] : null)];
    void maxT;
    out.push(h('div', { class: 'dash-row r3' }, row3));
    const topSvc = h('section', { class: 'card chart-card' }, h('h3', {}, 'Top services'), h('div', { class: 'sub' }, 'By revenue'), hBars((cur.by_service || []).map(t => ({ label: t.name, value: Number(t.revenue) })), { fmt: v => money(v, 0), title: 'Top services', W: 560 }));
    if (xc) {
      const st = state.settings || {}, openH = parseInt(String(st.open_time || '10:00'), 10), closeH = Math.max(openH + 1, parseInt(String(st.close_time || '20:00'), 10));
      const outside = (xc.heat || []).filter(c => c.hour < openH || c.hour > closeH).reduce((n, c) => n + c.n, 0);
      const wk = (xc.weeks || []).map(w => ({ label: String(w.week).slice(5), a: w.returning, b: w.new }));
      out.push(h('div', { class: 'dash-row r1' }, h('section', { class: 'card chart-card' }, h('h3', {}, 'Busiest times'), h('div', { class: 'sub' }, 'Bookings by weekday and hour — darker is busier'), heatmap(xc.heat || [], { title: 'Busiest times', W: 1060, from: openH, to: closeH }), outside ? h('p', { class: 'hint' }, `${outside} booking(s) outside opening hours are not shown.`) : null)));
      out.push(h('div', { class: 'dash-row r2' }, topSvc,
        h('section', { class: 'card chart-card' }, h('h3', {}, 'New and returning customers'), h('div', { class: 'sub' }, 'Customers booked, per week (week start)'), wk.length ? stackCols(wk, { names: ['Returning', 'New'], title: 'New and returning customers', W: 560 }) : h('p', { class: 'hint' }, 'No bookings in this period.'),
          h('div', { class: 'chart-key' }, h('span', {}, h('i', { style: `background:${PAL[0]}` }), 'Returning'), h('span', {}, h('i', { style: `background:${PAL[1]}` }), 'New')))));
    } else out.push(h('p', { class: 'hint' }, 'Some charts need Patch 13 in Supabase (SQL Editor) — they appear once it has been run.'), topSvc);
    return out;
  }

  async function money_blocks() {
    if (role !== 'technician') return frontBlocks();
    const today = todayKey(), from = addDays(today, -((S.span || 1) - 1)), mStart = today.slice(0, 8) + '01';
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
      range.replaceChildren(...[0, 7, 14, 30].map(n => h('button', { class: `seg${S.span === n ? ' active' : ''}`, type: 'button', onclick: () => { S.span = n; load(); } }, n ? `${n} days` : 'Today')), ...(role === 'technician' ? [] : [h('button', { class: `seg${S.cmp ? ' active' : ''}`, type: 'button', title: 'Compare with the previous period', onclick: () => { S.cmp = !S.cmp; load(); } }, 'Compare')]));
      const opsBlock = role === 'owner' ? null : [
        h('div', { class: 'stat-grid' }, o.stats.map(([k, v]) => h('div', { class: 'stat' }, h('strong', {}, String(v)), h('span', {}, k)))),
        h('h3', {}, 'Coming up today'),
        o.next.length ? h('div', { class: 'stack' }, o.next.map(b => h('a', { class: 'card job', href: role === 'technician' ? '#/myday' : `#/jobcards/${b.id}` },
          h('div', { class: 'row gap spread' }, h('strong', {}, `${timeKey(new Date(b.start_at))} · ${b.customer_name}`), statusBadge(b.status)),
          h('div', { class: 'muted' }, [...new Set((b.booking_lines || []).map(l => techName(l.technician_id)))].join(', '))))) : h('p', { class: 'hint' }, 'Nothing else today.')];
      setKids(body, ap, so, ...(blocks.length ? [h('div', { class: 'row gap spread perf-head' }, h('h3', {}, 'Performance'), range)] : []), ...blocks,
        moneyError ? h('p', { class: 'hint' }, `Charts are not available yet: ${errMsg(moneyError)}`) : null, opsBlock);
    } catch (e) { toast(errMsg(e), 'error'); }
  }
  const absBox = h('div', {});
  root.replaceChildren(h('h2', { class: 'view-title' }, 'Dashboard'), absBox, body);
  if (role === 'reception' || role === 'manager') loadAttention().then(items => {
    if (!items.length) return;
    setKids(absBox, h('a', { class: 'warn-box abs-box', href: '#/roster', style: 'display:block;text-decoration:none' },
      h('strong', {}, `${items.length} booking${items.length > 1 ? 's' : ''} with a technician who is absent`), ' · open the Roster to reassign them'));
  });
  await load();
  return { refresh: load };
}
