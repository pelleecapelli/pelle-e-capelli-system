import { state, techName, commissionDays, receptionBonusDays, fetchTipsOwed, fetchPayouts, payOutTips, signoffPayout } from '../store.js?v=202612170835';
import { downloadXlsx } from '../xlsx.js?v=202612170835';
import { h, toast, errMsg, money, confirmDialog, openModal } from '../ui.js?v=202612170835';
import { todayKey, addDays, startOfWeek, fmtDay, fmtDateTime } from '../logic.js?v=202612170835';

const sum = (a, f) => a.reduce((n, x) => n + Number(f(x) || 0), 0);

// Commission, reception share and tips. Reception, manager and owner see everyone; technicians see this on their dashboard.
export async function mount(root) {
  const role = state.profile.role, front = ['reception', 'manager'].includes(role), signer = ['owner', 'manager'].includes(role);
  const S = { preset: 'week', from: startOfWeek(todayKey()), to: todayKey() };
  const out = h('div', { class: 'stack' });
  const controls = h('div', { class: 'row gap wrap no-print team-controls' });

  function setPreset(p) {
    const t = todayKey(); S.preset = p;
    if (p === 'today') { S.from = t; S.to = t; }
    if (p === 'week') { S.from = startOfWeek(t); S.to = t; }
    if (p === 'month') { S.from = t.slice(0, 8) + '01'; S.to = t; }
    load();
  }
  function drawControls() {
    const seg = (p, label) => h('button', { class: `seg${S.preset === p ? ' active' : ''}`, type: 'button', onclick: () => setPreset(p) }, label);
    const f = h('input', { type: 'date', value: S.from, 'aria-label': 'From', onchange: () => { S.preset = 'custom'; S.from = f.value; load(); } });
    const t = h('input', { type: 'date', value: S.to, 'aria-label': 'To', onchange: () => { S.preset = 'custom'; S.to = t.value; load(); } });
    controls.replaceChildren(h('div', { class: 'range' }, seg('today', 'Today'), seg('week', 'This week'), seg('month', 'This month')), h('div', { style: 'width:150px', class: 'team-date' }, h('span', { class: 'rep-date-lbl' }, 'From'), f), h('span', { class: 'team-dash' }, '–'), h('div', { style: 'width:150px', class: 'team-date' }, h('span', { class: 'rep-date-lbl' }, 'To'), t));
  }

  async function load() {
    drawControls();
    try {
      const [com, rec, tips, payouts] = await Promise.all([commissionDays(S.from, S.to), receptionBonusDays(S.from, S.to), fetchTipsOwed(), fetchPayouts(30)]);
      const byTech = new Map();
      for (const c of com) {
        const x = byTech.get(c.technician_id) || { name: c.name, days: 0, met: 0, revenue: 0, commission: 0 };
        x.days++; x.met += c.quota_met ? 1 : 0; x.revenue += Number(c.revenue); x.commission += Number(c.commission); byTech.set(c.technician_id, x);
      }
      const rows = [...byTech.values()].sort((a, b) => b.revenue - a.revenue);
      const commissionCard = h('section', { class: 'card' }, h('div', { class: 'row gap spread' }, h('h3', {}, 'Technician commission'),
        h('button', { class: 'btn small no-print', type: 'button', onclick: async () => { try { await downloadXlsx({ fileName: `Commission ${S.from} to ${S.to}`, title: 'Technician commission', subtitle: `${S.from} – ${S.to}`, summary: false, tables: [
          { sheet: 'By technician', title: 'Commission by technician', cols: [['Technician'], ['Days worked', 'n'], ['Days quota reached', 'n'], ['Revenue (before VAT)', 'm'], ['Commission', 'm']], rows: rows.map(r => [r.name, r.days, r.met, r.revenue, r.commission]), foot: rows.length ? ['Total', sum(rows, r => r.days), sum(rows, r => r.met), sum(rows, r => r.revenue), sum(rows, r => r.commission)] : null },
          { sheet: 'Day by day', title: 'Commission day by day', cols: [['Date', 'd'], ['Technician'], ['Revenue (before VAT)', 'm'], ['Daily quota', 'm'], ['Rate', 'p'], ['Quota reached'], ['Commission', 'm']], rows: com.map(c => [c.day, c.name, c.revenue, c.quota, Number(c.rate) * 100, c.quota_met ? 'Yes' : 'No', c.commission]), foot: com.length ? ['Total', '', sum(com, c => c.revenue), '', '', '', sum(com, c => c.commission)] : null }] }); } catch (e) { toast(errMsg(e), 'error'); } } }, 'Download Excel')),
        h('p', { class: 'hint' }, 'Completed job cards only, before VAT. Each day stands alone: once a technician reaches the daily quota, the rate applies to that whole day’s total.'),
        rows.length ? h('div', { class: 'tbl-wrap' }, h('table', { class: 'tbl plain' },
          h('thead', {}, h('tr', {}, ['Technician', 'Days worked', 'Quota reached', 'Revenue', 'Commission'].map((t, i) => h('th', { class: i > 0 ? 'num' : '' }, t)))),
          h('tbody', {}, rows.map(r => h('tr', {}, h('td', {}, r.name), h('td', { class: 'num' }, r.days), h('td', { class: 'num' }, `${r.met} / ${r.days}`), h('td', { class: 'num' }, money(r.revenue)), h('td', { class: 'num' }, h('strong', {}, money(r.commission)))))),
          h('tfoot', {}, h('tr', {}, h('td', {}, 'Total'), h('td', {}), h('td', {}), h('td', { class: 'num' }, money(sum(rows, r => r.revenue))), h('td', { class: 'num' }, h('strong', {}, money(sum(rows, r => r.commission)))))))) : h('p', { class: 'hint' }, 'No completed job cards in this period.'),
        com.length ? h('details', {}, h('summary', {}, 'Day by day'), h('div', { class: 'tbl-wrap' }, h('table', { class: 'tbl plain' },
          h('thead', {}, h('tr', {}, ['Date', 'Technician', 'Revenue', 'Quota', 'Rate', 'Commission'].map((t, i) => h('th', { class: i > 1 ? 'num' : '' }, t)))),
          h('tbody', {}, com.map(c => h('tr', {}, h('td', {}, fmtDay(c.day)), h('td', {}, c.name), h('td', { class: 'num' }, money(c.revenue)), h('td', { class: 'num' }, money(c.quota, 0)), h('td', { class: 'num' }, `${+(c.rate * 100).toFixed(2)}%`),
            h('td', { class: 'num' }, c.quota_met ? money(c.commission) : h('span', { class: 'muted' }, `below quota (${money(Math.max(c.quota - c.revenue, 0), 0)} to go)`)))))))) : null);

      const recByUser = new Map();
      for (const r of rec) { const x = recByUser.get(r.user_id) || { name: r.full_name, days: 0, hit: 0, bonus: 0 }; x.days++; x.hit += r.bonus > 0 ? 1 : 0; x.bonus += Number(r.bonus); recByUser.set(r.user_id, x); }
      const recCard = h('section', { class: 'card' }, h('h3', {}, 'Reception share of the salon target'),
        recByUser.size ? h('div', { class: 'tbl-wrap' }, h('table', { class: 'tbl plain' }, h('thead', {}, h('tr', {}, ['Receptionist', 'Days on shift', 'Target reached', 'Share'].map((t, i) => h('th', { class: i > 0 ? 'num' : '' }, t)))),
          h('tbody', {}, [...recByUser.values()].map(r => h('tr', {}, h('td', {}, r.name), h('td', { class: 'num' }, r.days), h('td', { class: 'num' }, `${r.hit} / ${r.days}`), h('td', { class: 'num' }, h('strong', {}, money(r.bonus)))))))) : h('p', { class: 'hint' }, 'Nothing in this period (no completed days, or no receptionist rostered).'));

      // tips
      const owed = new Map(), paid = new Map();
      for (const t of tips) { const m = t.status === 'owed' ? owed : paid; m.set(t.technician_id, (m.get(t.technician_id) || 0) + Number(t.amount)); }
      const tipTechs = [...new Set([...owed.keys(), ...paid.keys()])];
      const oldest = new Map(); for (const t of tips) if (t.status === 'owed' && t.created_at && (!oldest.has(t.technician_id) || t.created_at < oldest.get(t.technician_id))) oldest.set(t.technician_id, t.created_at);
      const ageDays = iso => Math.floor((Date.now() - Date.parse(iso)) / 864e5);
      const ageText = iso => { const d = ageDays(iso); return d <= 0 ? 'today' : d === 1 ? '1 day ago' : `${d} days ago`; };
      const totalOwed = [...owed.values()].reduce((n, v) => n + v, 0), owedTechs = [...owed.entries()].filter(([, v]) => v > 0).length;
      const oldestAll = [...oldest.values()].sort()[0], waiting = payouts.filter(p => !p.signed_at);
      const pin = h('div', { class: `tips-pin${totalOwed > 0 ? ' due' : ''}` },
        h('div', {}, h('div', { class: 'muted small' }, 'Tips waiting for payout (all days)'), h('strong', { class: 'tips-big' }, money(totalOwed))),
        h('div', { class: 'muted small' }, totalOwed > 0 ? `across ${owedTechs} technician${owedTechs === 1 ? '' : 's'}` : 'Nothing waiting', totalOwed > 0 && oldestAll ? h('br') : null, totalOwed > 0 && oldestAll ? `oldest unpaid: ${ageText(oldestAll)}` : null),
        h('div', { class: 'grow' }),
        h('div', {}, h('div', { class: 'muted small' }, 'Payouts waiting for sign-off'), h('strong', {}, String(waiting.length)), waiting.length ? h('span', { class: 'muted small' }, ` (${money(waiting.reduce((n, p) => n + Number(p.amount), 0))}${waiting.length === 1 ? ', ' + techName(waiting[0].technician_id) : ''})`) : null));
      const tipsCard = h('section', { class: 'card' }, h('h3', {}, 'Tips'),
        h('p', { class: 'hint' }, 'Card and bank-transfer tips are collected by the salon and paid out to the technician. Cash tips handed over directly are not recorded. A payout needs a second person to sign it off.'),
        tipTechs.length ? h('div', { class: 'tbl-wrap' }, h('table', { class: 'tbl plain' }, h('thead', {}, h('tr', {}, ['Technician', 'Owed', 'Oldest unpaid', 'Paid out', ''].map((t, i) => h('th', { class: i === 1 || i === 3 ? 'num' : '' }, t)))),
          h('tbody', {}, tipTechs.map(id => h('tr', {}, h('td', {}, techName(id)), h('td', { class: 'num' }, h('strong', {}, money(owed.get(id) || 0))), h('td', {}, oldest.has(id) && (owed.get(id) || 0) > 0 ? h('span', { class: ageDays(oldest.get(id)) > 7 ? 'tip-old' : '' }, ageText(oldest.get(id))) : h('span', { class: 'muted' }, '—')), h('td', { class: 'num' }, money(paid.get(id) || 0)),
            h('td', { class: 'num' }, front && (owed.get(id) || 0) > 0 ? h('button', { class: 'btn small primary', type: 'button', onclick: async () => {
              if (!await confirmDialog(`Pay ${techName(id)} ${money(owed.get(id))} in tips? A manager or the owner then signs it off.`, 'Record payout')) return;
              try { const po = await payOutTips(id); toast(po && po.signed_at ? 'Payout recorded and signed off' : 'Payout recorded — waiting for sign-off', 'success'); load(); } catch (e) { toast(errMsg(e), 'error'); }
            } }, 'Pay out') : null)))))) : h('p', { class: 'hint' }, 'No tips recorded yet.'),
        payouts.length ? h('div', {}, h('h4', {}, 'Recent payouts'), h('div', { class: 'tbl-wrap' }, h('table', { class: 'tbl plain' },
          h('tbody', {}, payouts.map(p => h('tr', {}, h('td', {}, fmtDateTime(p.created_at)), h('td', {}, techName(p.technician_id)), h('td', { class: 'num' }, money(p.amount)),
            h('td', {}, p.signed_at ? h('span', { class: 'pill ok' }, `Signed off ${fmtDateTime(p.signed_at)}`) : h('span', { class: 'pill warn' }, 'Waiting for sign-off')),
            h('td', {}, !p.signed_at && signer && p.created_by !== state.user?.id ? h('button', { class: 'btn small primary', type: 'button', onclick: async () => {
              try { await signoffPayout(p.id); toast('Payout signed off', 'success'); load(); } catch (e) { toast(errMsg(e), 'error'); }
            } }, 'Sign off') : (!p.signed_at && p.created_by === state.user?.id ? h('span', { class: 'muted small' }, 'Someone else must sign off') : null)))))))) : null);
      out.replaceChildren(pin, tipsCard, commissionCard, recCard);
    } catch (e) { out.replaceChildren(h('p', { class: 'hint error' }, errMsg(e))); }
  }

  root.replaceChildren(h('h2', { class: 'view-title' }, 'Team & tips'), controls, out);
  await load();
  return { refresh: load };
}
