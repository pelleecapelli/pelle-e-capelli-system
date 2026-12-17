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
export function hBars(items, { fmt = v => String(Math.round(v)), title = '', W = 420 } = {}) {
  const row = 30, L = W < 400 ? 92 : W > 500 ? 150 : 104, R = 74, H = Math.max(items.length, 1) * row + 6;
  const max = Math.max(...items.map(i => i.value), 0) || 1;
  const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, class: 'chart', style: `max-width:${W}px`, role: 'img', 'aria-label': title || 'Bar chart', preserveAspectRatio: 'xMidYMid meet' });
  items.forEach((it, i) => {
    const y = 4 + i * row, w = Math.max((it.value / max) * (W - L - R), it.value > 0 ? 2 : 0);
    svg.append(s('g', { class: 'mark' }, s('title', {}, `${it.label}: ${fmt(it.value)}`),
      s('text', { x: L - 8, y: y + 17, class: 'lbl', 'text-anchor': 'end' }, it.label.length > (W > 500 ? 28 : W < 400 ? 12 : 15) ? it.label.slice(0, (W > 500 ? 27 : W < 400 ? 11 : 14)) + '…' : it.label),
      s('rect', { x: L, y: y + 4, width: w, height: 16, rx: 3, class: 'cbar' }),
      s('text', { x: L + w + 6, y: y + 17, class: 'val' }, fmt(it.value))));
  });
  return svg;
}


// Horizontal stacked bars against target. items: [{label, value, target}]
// green = earned up to the target, blue = still to earn, teal = above target. Names at the left edge, numbers in one right-aligned column.
export function hBarsTarget(items, { fmt = v => String(Math.round(v)), title = '', W = 420 } = {}) {
  const row = 40, L = 46, R = 96, top = 4, H = Math.max(items.length, 1) * row + top + 22;
  const max = Math.max(...items.flatMap(i => [i.value, i.target || 0]), 0) || 1, iw = W - L - R - 8, sc = v => (v / max) * iw;
  const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, class: 'chart', style: `max-width:${W}px`, role: 'img', 'aria-label': title || 'Bars against target', preserveAspectRatio: 'xMidYMid meet' });
  items.forEach((it, i) => {
    const y = top + i * row, has = it.target > 0, v = it.value, t = it.target || 0, pct = has ? Math.round((v / t) * 100) : null;
    const name = it.label.length > 7 ? it.label.slice(0, 6) + '…' : it.label;
    const g = s('g', { class: 'mark' }, s('title', {}, has ? `${it.label}: ${fmt(v)} of ${fmt(t)} target (${pct}%)` : `${it.label}: ${fmt(v)} (no target set)`));
    g.append(s('text', { x: 0, y: y + 24, class: 'lbl' }, name));
    const rect = (x, w, fill) => w > 0.5 ? s('rect', { x, y: y + 10, width: w, height: 20, fill, rx: 3 }) : null;
    if (!has) {
      g.append(rect(L, Math.max(sc(v), v > 0 ? 2 : 0), '#3b4a8c'));
    } else {
      const done = Math.min(v, t), gap = 2;
      if (done > 0) g.append(rect(L, sc(done), '#1f8f5c'));
      if (v < t) g.append(rect(L + sc(done) + gap, sc(t) - sc(done) - gap, '#3b4a8c'));
      if (v > t) g.append(rect(L + sc(t) + gap, sc(v) - sc(t) - gap, '#12a0ae'));
      g.append(s('text', { x: L + 6, y: y + 24, class: 'pin' }, `${pct}%`));
    }
    g.append(s('text', { x: W, y: y + 18, class: 'val', 'text-anchor': 'end' }, fmt(v)));
    g.append(s('text', { x: W, y: y + 31, class: 'tick', 'text-anchor': 'end' }, has ? `target ${fmt(t)}` : 'no target set'));
    svg.append(g);
  });
  const ly = top + items.length * row + 12;
  [['#1f8f5c', 'Earned'], ['#3b4a8c', 'Still to earn'], ['#12a0ae', 'Above target']].forEach(([c, t], k) => {
    const x = L + [0, 62, 150][k];
    svg.append(s('rect', { x, y: ly - 8, width: 9, height: 9, rx: 2, fill: c }), s('text', { x: x + 13, y: ly, class: 'tick' }, t));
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

// ---------- additional charts for the dashboard (palette validated: navy, teal, amber, violet) ----------
export const PAL = ['#3b4a8c', '#12a0ae', '#d9951a', '#8a63d2'];
const tip = (el, t) => { el.append(s('title', {}, t)); return el; };

// Line chart, one or two series on ONE axis. series: [{name, color, dash, points:[{label,value,tip}]}]
export function lineChart(series, { height = 220, fmt = compact, title = '', mark = null, W = 640 } = {}) {
  const H = height, L = 40, R = 14, T = 12, B = 26, iw = W - L - R, ih = H - T - B;
  const n = Math.max(...series.map(x => x.points.length), 1);
  const top = nice(Math.max(...series.flatMap(x => x.points.map(p => p.value)), 0));
  const X = i => L + (n > 1 ? (i / (n - 1)) * iw : iw / 2), Y = v => T + ih - (v / top) * ih;
  const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, class: 'chart', style: `max-width:${W}px`, role: 'img', 'aria-label': title || 'Line chart' });
  for (let i = 0; i <= 3; i++) { const v = (top * i) / 3, y = Y(v); svg.append(s('line', { x1: L, x2: W - R, y1: y, y2: y, class: i ? 'grid' : 'axis' }), s('text', { x: L - 6, y: y + 4, class: 'tick', 'text-anchor': 'end' }, fmt(v))); }
  const base = series[0].points, every = Math.ceil(n / 7);
  base.forEach((p, i) => { if (i % every === 0 || i === n - 1) svg.append(s('text', { x: X(i), y: H - 8, class: 'tick', 'text-anchor': i === 0 ? 'start' : i === n - 1 ? 'end' : 'middle' }, p.label)); });
  [...series].reverse().forEach(x => {
    svg.append(s('polyline', { points: x.points.map((p, i) => `${X(i)},${Y(p.value)}`).join(' '), fill: 'none', stroke: x.color, 'stroke-width': x.dash ? 2 : 3, 'stroke-dasharray': x.dash ? '5 4' : null, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }));
  });
  // hover columns: one tooltip per day listing every series
  base.forEach((p, i) => {
    const w = iw / Math.max(n - 1, 1);
    svg.append(tip(s('rect', { x: X(i) - w / 2, y: T, width: w, height: ih, class: 'hit' }), series.map(x => x.points[i] ? (x.points[i].tip || `${x.points[i].label}: ${fmt(x.points[i].value)}`) + ` (${x.name})` : '').filter(Boolean).join('\n')));
  });
  if (mark != null && series[0].points[mark]) { const p = series[0].points[mark]; svg.append(s('circle', { cx: X(mark), cy: Y(p.value), r: 5, fill: '#c8963e', stroke: '#fff', 'stroke-width': 2 })); }
  return svg;
}

// Donut with direct labels beside it. items: [{label,value}] (max 4 slices; the rest fold into Other)
export function donut(items, { fmt = v => String(Math.round(v)), title = '', W = 330 } = {}) {
  let list = items.filter(i => i.value > 0).sort((a, b) => b.value - a.value);
  if (list.length > 4) list = [...list.slice(0, 3), { label: 'Other', value: list.slice(3).reduce((n, i) => n + i.value, 0) }];
  const total = list.reduce((n, i) => n + i.value, 0) || 1, H = 170, cx = 80, cy = 85, r = 52, C = 2 * Math.PI * r;
  const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, class: 'chart', style: `max-width:${W}px`, role: 'img', 'aria-label': title || 'Donut chart' });
  let off = 0;
  list.forEach((it, i) => {
    const len = (it.value / total) * C;
    svg.append(tip(s('circle', { cx, cy, r, fill: 'none', stroke: PAL[i], 'stroke-width': 24, 'stroke-dasharray': `${Math.max(len - 2, 0)} ${C}`, 'stroke-dashoffset': -off, transform: `rotate(-90 ${cx} ${cy})` }), `${it.label}: ${fmt(it.value)} (${Math.round((it.value / total) * 100)}%)`));
    off += len;
    svg.append(s('rect', { x: 158, y: 34 + i * 28, width: 10, height: 10, rx: 2, fill: PAL[i] }), s('text', { x: 174, y: 44 + i * 28, class: 'lbl' }, `${it.label.length > 14 ? it.label.slice(0, 13) + '…' : it.label} ${Math.round((it.value / total) * 100)}%`));
  });
  if (!list.length) svg.append(s('text', { x: 158, y: 90, class: 'tick' }, 'No data yet'));
  return svg;
}

// One horizontal stacked bar with a legend (HTML) underneath. items: [{label,value,color?}]
export function stackBar(items, { fmt = v => String(Math.round(v)), title = '' } = {}) {
  const list = items.filter(i => i.value > 0), total = list.reduce((n, i) => n + i.value, 0) || 1;
  const wrap = document.createElement('div'); wrap.className = 'stackbar';
  const bar = document.createElement('div'); bar.className = 'sb-bar'; bar.setAttribute('role', 'img'); bar.setAttribute('aria-label', title || 'Share');
  const leg = document.createElement('div'); leg.className = 'sb-leg';
  list.forEach((it, i) => {
    const col = it.color || PAL[i % 4], seg = document.createElement('span');
    seg.style.cssText = `flex:${it.value};background:${col}`; seg.title = `${it.label}: ${fmt(it.value)} (${Math.round((it.value / total) * 100)}%)`; bar.append(seg);
    const li = document.createElement('span'); const dot = document.createElement('i'); dot.style.background = col; li.append(dot, document.createTextNode(`${it.label} ${Math.round((it.value / total) * 100)}%`)); leg.append(li);
  });
  if (!list.length) leg.textContent = 'No data yet';
  wrap.append(bar, leg); return wrap;
}

// Weekday x hour heat map. cells: [{dow 0=Sun..6, hour, n}]
export function heatmap(cells, { title = '', W = 640, from = 10, to = 20 } = {}) {
  const days = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'], order = [1, 2, 3, 4, 5, 6, 0];
  const h0 = from, h1 = Math.max(to, from + 1), cols = h1 - h0 + 1;
  const shown = cells.filter(c => c.hour >= h0 && c.hour <= h1);
  const max = Math.max(...shown.map(c => c.n), 1), L = 40, cw = (W - L) / cols, rh = 26, H = 7 * rh + 28;
  const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, class: 'chart', style: `max-width:${W}px`, role: 'img', 'aria-label': title || 'Busiest times' });
  order.forEach((d, r) => {
    svg.append(s('text', { x: 0, y: r * rh + 18, class: 'tick' }, days[r]));
    for (let h = h0; h <= h1; h++) {
      const n = shown.find(c => c.dow === d && c.hour === h)?.n || 0;
      svg.append(tip(s('rect', { x: L + (h - h0) * cw + 1, y: r * rh + 2, width: cw - 2, height: rh - 4, rx: 4, fill: PAL[0], 'fill-opacity': n ? (0.12 + 0.88 * n / max).toFixed(2) : 0.05 }), `${days[r]} ${String(h).padStart(2, '0')}:00 — ${n} booking(s)`));
    }
  });
  for (let h = h0; h <= h1; h += Math.ceil(cols / 12)) svg.append(s('text', { x: L + (h - h0) * cw + cw / 2, y: H - 6, class: 'tick', 'text-anchor': 'middle' }, `${h}:00`));
  return svg;
}

// Stacked columns (two parts). items: [{label, a, b, tip}] a = bottom part
export function stackCols(items, { names = ['', ''], title = '', W = 520 } = {}) {
  const H = 200, L = 30, B = 26, T = 10, ih = H - T - B, bw = (W - L - 6) / Math.max(items.length, 1), bar = Math.min(bw * 0.6, 40);
  const top = nice(Math.max(...items.map(i => i.a + i.b), 0));
  const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, class: 'chart', style: `max-width:${W}px`, role: 'img', 'aria-label': title || 'Stacked columns' });
  for (let i = 0; i <= 2; i++) { const v = (top * i) / 2, y = T + ih - (v / top) * ih; svg.append(s('line', { x1: L, x2: W - 6, y1: y, y2: y, class: i ? 'grid' : 'axis' }), s('text', { x: L - 6, y: y + 4, class: 'tick', 'text-anchor': 'end' }, String(Math.round(v)))); }
  items.forEach((it, i) => {
    const x = L + i * bw + (bw - bar) / 2, ha = (it.a / top) * ih, hb = (it.b / top) * ih;
    svg.append(tip(s('g', { class: 'mark' }, s('rect', { x, y: T + ih - ha, width: bar, height: ha, fill: PAL[0] }), s('rect', { x, y: T + ih - ha - hb - 2, width: bar, height: Math.max(hb, 0), rx: 3, fill: PAL[1] })), `${it.label}\n${names[0]}: ${it.a}\n${names[1]}: ${it.b}`), s('text', { x: x + bar / 2, y: H - 8, class: 'tick', 'text-anchor': 'middle' }, it.label));
  });
  return svg;
}

// Progress ring with the percentage in the middle
export function ring(value, goal, { sub = '' } = {}) {
  const pct = goal > 0 ? Math.min(value / goal, 1) : 0, r = 62, C = 2 * Math.PI * r;
  const svg = s('svg', { viewBox: '0 0 200 170', class: 'chart ring', role: 'img', 'aria-label': `${Math.round(pct * 100)}% of target` });
  svg.append(s('circle', { cx: 100, cy: 85, r, fill: 'none', stroke: '#eef0f8', 'stroke-width': 18 }),
    s('circle', { cx: 100, cy: 85, r, fill: 'none', stroke: value >= goal && goal > 0 ? '#1f8f5c' : PAL[0], 'stroke-width': 18, 'stroke-linecap': 'round', 'stroke-dasharray': `${pct * C} ${C}`, transform: 'rotate(-90 100 85)' }),
    s('text', { x: 100, y: 92, 'text-anchor': 'middle', class: 'ringnum' }, `${Math.round((goal > 0 ? value / goal : 0) * 100)}%`),
    s('text', { x: 100, y: 112, 'text-anchor': 'middle', class: 'tick' }, sub));
  return svg;
}
