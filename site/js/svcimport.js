// Excel import of the service list: turns sheet rows into "new / changed / same / error" lines (nothing is saved here).
export const SVC_COLS = ['Code', 'Service', 'Category', 'Minutes', 'Salon price (IS)', 'Home price (HS)', 'Price type', 'Active'];

const norm = s => String(s ?? '').trim().toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const HEAD = { code: ['code'], name: ['service', 'name', 'service name'], category: ['category'], dur: ['minutes', 'min', 'duration', 'duration minutes'],
  pis: ['salon price is', 'is price', 'salon price', 'price is'], phs: ['home price hs', 'hs price', 'home price', 'price hs'], type: ['price type', 'type'], active: ['active'] };

export function parseServiceRows(matrix, existing) {
  // the header row is the first one that has both "Code" and a service-name column
  const hi = matrix.findIndex(r => r.some(c => HEAD.code.includes(norm(c))) && r.some(c => HEAD.name.includes(norm(c))));
  if (hi < 0) throw new Error('Could not find the header row. The first columns must be Code and Service — export the list first and edit that file.');
  const idx = {}; matrix[hi].forEach((c, i) => { for (const k in HEAD) if (idx[k] === undefined && HEAD[k].includes(norm(c))) idx[k] = i; });
  const byCode = new Map(existing.map(s => [String(s.code).toUpperCase(), s]));
  const seen = new Set(), items = [];
  matrix.slice(hi + 1).forEach((r, n) => {
    const get = k => (idx[k] === undefined ? '' : (r[idx[k]] ?? ''));
    if (r.every(c => String(c ?? '').trim() === '')) return;
    if (/^total$/i.test(String(get('code')).trim())) return;
    const errs = [], line = r.rn ?? hi + n + 2;
    const code = String(get('code')).trim().toUpperCase(), name = String(get('name')).trim();
    if (!code) errs.push('Code is missing'); if (!name) errs.push('Service name is missing');
    if (code && seen.has(code)) errs.push('Code appears twice in the file'); seen.add(code);
    const money = (k, label) => { const v = get(k); if (v === '' || v === null) return null; const x = Number(String(v).replace(/,/g, '')); if (!Number.isFinite(x) || x < 0) { errs.push(`${label} is not a valid price`); return null; } return x; };
    const price_is = money('pis', 'Salon price'), price_hs = money('phs', 'Home price');
    if (price_is === null && price_hs === null) errs.push('Needs a salon price or a home price');
    let dur = get('dur'); dur = dur === '' ? 30 : Number(dur); if (!Number.isFinite(dur) || dur < 5) { errs.push('Minutes must be 5 or more'); dur = 30; }
    const t = norm(get('type')); let price_type = 'fixed';
    if (t === 'from' || t === 'starting' || t === 'starting from') price_type = 'from'; else if (t && t !== 'fixed') errs.push('Price type must be Fixed or From');
    const a = norm(get('active')); const active = a === '' ? true : !['no', 'n', 'false', '0', 'inactive'].includes(a);
    const row = { code, name, category: String(get('category')).trim() || 'General', duration_mins: Math.round(dur), price_is, price_hs, price_type, active };
    const old = byCode.get(code);
    if (errs.length) { items.push({ status: 'error', line, row, errors: errs }); return; }
    if (!old) { items.push({ status: 'new', line, row, changes: [] }); return; }
    const labels = { name: 'name', category: 'category', duration_mins: 'minutes', price_is: 'salon price', price_hs: 'home price', price_type: 'price type', active: 'active' };
    const oldN = { ...old, price_type: old.price_type || 'fixed', active: old.active !== false };
    const changes = Object.keys(labels).filter(k => (oldN[k] ?? null) !== (row[k] ?? null) && !(k === 'price_is' || k === 'price_hs' ? Number(oldN[k]) === Number(row[k]) && oldN[k] !== null && row[k] !== null : false)).map(k => labels[k]);
    items.push({ status: changes.length ? 'changed' : 'same', line, id: old.id, row: { ...row, id: old.id }, changes });
  });
  return items;
}
