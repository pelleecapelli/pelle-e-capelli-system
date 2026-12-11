// Small dependency-free SVG charts. One series per chart, text in ink tokens, a table-style tooltip on every mark.
const NS = 'http://www.w3.org/2000/svg';
function s(tag, attrs = {}, ...kids) {
  const el = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null) el.setAttribute(k, v);
  for (const k of kids.flat()) if (k != null) el.append(k.nodeType ? k : document.createTextNode(String(k)));
  return el;
}
const nice = max => { if (max <= 0) return 1; const p = 10 ** Math.floor(Math.log10(max)); const f = max / p; return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * p; };
const compact = n => (Math.abs(n) >= 1000 ? `${+(n / 1000).toFixed(1)}k` : String(Math.round(n)));

// Vertical bars over time. items: [{label, value, tip, highlight}]
export function barChart(items, { height = 190, fmt = compact, title = '' } = {}) {
  const W = 420, H = height, L = 38, R = 6, T = 10, B = 24, iw = W - L - R, ih = H - T - B;
  const top = nice(Math.max(...items.map(i => i.value), 0));
  const bw = iw / Math.max(items.length, 1), bar = Math.min(bw * 0.62, 28);
  const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, class: 'chart', role: 'img', 'aria-label': title || 'Bar chart', preserveAspectRatio: 'xMidYMid meet' });
  for (let i = 0; i <= 2; i++) {
    const v = (top * i) / 2, y = T + ih - (v / top) * ih;
    svg.append(s('line', { x1: L, x2: W - R, y1: y, y2: y, class: i ? 'grid' : 'axis' }), s('text', { x: L - 6, y: y + 4, class: 'tick', 'text-anchor': 'end' }, fmt(v)));
  }
  const every = Math.ceil(items.length / 8);
  items.forEach((it, i) => {
    const x = L + i * bw + (bw - bar) / 2, hgt = (it.value / top) * ih, y = T + ih - hgt;
    const g = s('g', { class: 'mark' }, s('title', {}, it.tip || `${it.label}: ${fmt(it.value)}`),
      s('rect', { x: L + i * bw, y: T, width: bw, height: ih, class: 'hit' }),
      hgt > 0 ? s('path', { d: `M${x},${T + ih} V${y + Math.min(4, hgt)} Q${x},${y} ${x + Math.min(4, bar / 2)},${y} H${x + bar - Math.min(4, bar / 2)} Q${x + bar},${y} ${x + bar},${y + Math.min(4, hgt)} V${T + ih} Z`, class: it.highlight ? 'cbar hi' : 'cbar' }) : null);
    svg.append(g);
    if (i % every === 0 || i === items.length - 1) svg.append(s('text', { x: x + bar / 2, y: H - 8, class: 'tick', 'text-anchor': 'middle' }, it.label));
  });
  return svg;
}

// Horizontal bars with the value written at the end of each bar. items: [{label, value}]
export function hBars(items, { fmt = v => String(Math.round(v)), title = '' } = {}) {
  const row = 30, W = 420, L = 104, R = 74, H = Math.max(items.length, 1) * row + 6;
  const max = Math.max(...items.map(i => i.value), 0) || 1;
  const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, class: 'chart', role: 'img', 'aria-label': title || 'Bar chart', preserveAspectRatio: 'xMidYMid meet' });
  items.forEach((it, i) => {
    const y = 4 + i * row, w = Math.max((it.value / max) * (W - L - R), it.value > 0 ? 2 : 0);
    svg.append(s('g', { class: 'mark' }, s('title', {}, `${it.label}: ${fmt(it.value)}`),
      s('text', { x: L - 8, y: y + 17, class: 'lbl', 'text-anchor': 'end' }, it.label.length > 15 ? it.label.slice(0, 14) + '…' : it.label),
      s('rect', { x: L, y: y + 4, width: w, height: 16, rx: 3, class: 'cbar' }),
      s('text', { x: L + w + 6, y: y + 17, class: 'val' }, fmt(it.value))));
  });
  return svg;
}

// Progress toward a daily quota or target
export function meter(value, goal) {
  const pct = goal > 0 ? Math.min(value / goal, 1) : 0;
  const el = document.createElement('div');
  el.className = 'meter' + (goal > 0 && value >= goal ? ' reached' : '');
  el.setAttribute('role', 'progressbar'); el.setAttribute('aria-valuenow', String(Math.round(pct * 100))); el.setAttribute('aria-valuemin', '0'); el.setAttribute('aria-valuemax', '100');
  const fill = document.createElement('span'); fill.style.width = `${pct * 100}%`; el.append(fill);
  return el;
}
