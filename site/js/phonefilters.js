// Phone view only: a row of filter buttons (3 or more) is shown as a drop-down instead.
// The buttons stay in the page (hidden on phones by CSS), the drop-down just clicks the matching button,
// so every screen keeps its own logic and the full-size view is unchanged.
const GROUPS = '.jc-chips, .rep-chips, .range[aria-label="Chart period"], [data-phone-pick]';
const wraps = new WeakMap();
const isOn = b => b.classList.contains('on') || b.classList.contains('active') || b.getAttribute('aria-selected') === 'true';
const labelOf = b => {
  const sp = b.querySelector('span, b');
  const base = [...b.childNodes].filter(n => n.nodeType === 3).map(n => n.textContent).join('').trim();
  return sp && base ? `${base} · ${sp.textContent.trim()}` : b.textContent.trim();
};
function makeSelect(title, buttons, labels, onPick) {
  const sel = document.createElement('select');
  sel.className = 'phone-pick-select'; sel.setAttribute('aria-label', title);
  (labels || buttons).forEach((_, i) => { const b = buttons[i]; const o = document.createElement('option'); o.value = String(i); o.textContent = labels ? labels[i] : labelOf(b); if (!labels && isOn(b)) o.selected = true; sel.appendChild(o); });
  sel.addEventListener('change', () => (onPick ? onPick(sel.value) : buttons[Number(sel.value)]?.click()));
  const f = document.createElement('label'); f.className = 'phone-pick-field';
  const s = document.createElement('span'); s.textContent = title; f.append(s, sel);
  return f;
}
function sync(group) {
  const all = [...group.querySelectorAll(':scope > button')];
  let fields = [];
  if (group.getAttribute('aria-label') === 'Chart period') {
    const per = all.filter(b => /^(Today|\d+ days)$/.test(b.textContent.trim())), rest = all.filter(b => !per.includes(b));
    if (per.length >= 3) fields.push(makeSelect('Period', per));
    // a toggle button (Compare): Off = not pressed, On = pressed; picking the other value presses it once
    rest.forEach(b => {
      const f = makeSelect(b.textContent.trim(), [b], ['Off', 'On'], v => { if ((v === '1') !== isOn(b)) b.click(); });
      f.querySelector('select').value = isOn(b) ? '1' : '0';
      fields.push(f);
    });
  } else if (all.length >= 3) fields.push(makeSelect('Show', all));
  const key = fields.map(f => f.textContent).join('|') + all.map(isOn).join('');
  const prev = wraps.get(group);
  if (prev && prev.key === key && prev.el.isConnected) return;
  prev?.el.remove();
  if (!fields.length) { group.classList.remove('has-pick'); wraps.delete(group); return; }
  const el = document.createElement('div'); el.className = 'phone-pick'; el.append(...fields);
  group.before(el); group.classList.add('has-pick'); wraps.set(group, { el, key });
}
let queued = false;
function run() {
  queued = false;
  document.querySelectorAll('.phone-pick').forEach(el => { const g = el.nextElementSibling; if (!g || !g.matches(GROUPS)) el.remove(); });
  document.querySelectorAll(GROUPS).forEach(g => { try { sync(g); } catch { /* never break a screen */ } });
}
export function startPhoneFilters() {
  const mo = new MutationObserver(() => { if (!queued) { queued = true; requestAnimationFrame(run); } });
  mo.observe(document.getElementById('app') || document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'aria-selected'] });
  run();
}
