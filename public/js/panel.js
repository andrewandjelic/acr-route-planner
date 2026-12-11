// Side-panel rendering: result cards, the selected-route review, the library.
import { $, el, fmtMi, fmtFt, difficulty, routeIdentity, cumulativeMiles, haversineMi } from './util.js';
import { routeColor } from './map.js';

// ---------------------------------------------------------------------------
// Checks: one list per route, each with a level, a short title, a detail and
// (when it happens somewhere specific) points to show on the map.
// ---------------------------------------------------------------------------
const LEVEL_ORDER = { block: 0, warn: 1, info: 2 };

// Older server responses only carry sentences; map them to levels.
function checksFromStrings(c) {
  const out = [];
  for (const p of c.problems || []) out.push({ level: 'block', title: p, detail: '' });
  for (const w of c.warnings || []) {
    const info = /at known spots|riding along arterials/.test(w) && !/UNPROVEN/.test(w);
    out.push({ level: info ? 'info' : 'warn', title: w, detail: '' });
  }
  return out;
}

export function checksFor(c, plan) {
  const out = (c.checks ? c.checks.map(x => ({ ...x })) : checksFromStrings(c));
  const env = plan.envelope || {};

  // Wrong meeting spot is the easiest mistake to publish - check it here too.
  const start = plan.start;
  if (start && c.geometry && c.geometry.length) {
    const [lon, lat] = c.geometry[0];
    const [elon, elat] = c.geometry[c.geometry.length - 1];
    const off = Math.max(haversineMi(lat, lon, start.lat, start.lon), haversineMi(elat, elon, start.lat, start.lon));
    if (off > 0.3) {
      out.push({
        level: 'block', category: 'start', title: `Doesn't start and end at ${start.name}`,
        detail: `This route's ends are ${off.toFixed(1)} mi from the meeting spot you picked. Pick another route or change the start.`,
        points: [{ lat, lon }]
      });
    }
  }
  if (c.withinEffort === false) {
    out.push({
      level: 'warn', category: 'effort', title: 'Harder or easier than a usual Friday',
      detail: `Difficulty ${c.effort} (miles + feet of climbing ÷ 100). Most club rides land between ${env.effortMin} and ${env.effortMax}.`
    });
  }
  if (c.shopEta && c.etaInWindow === false) {
    out.push({
      level: 'warn', category: 'timing', title: `Coffee around ${c.shopEta}`,
      detail: 'The group aims to arrive between 8:00 and 8:35 after a 7:00 roll-out. Estimate assumes the usual group pace with regroups.'
    });
  }
  if (c.shopFraction != null && c.shopFraction < (plan.minShopFraction || 0.5)) {
    out.push({
      level: 'warn', category: 'shape', title: 'Coffee comes early in the ride',
      detail: `The shop is ${Math.round(c.shopFraction * 100)}% of the way through. ACR rides usually stop in the last third.`
    });
  }
  if (c.reversed) {
    out.push({
      level: 'info', category: 'route', title: 'Ridden in reverse',
      detail: 'This proven route runs backwards here. The planner re-routed it for one-way streets, but check turns and side paths.'
    });
  }
  return out.sort((a, b) => LEVEL_ORDER[a.level] - LEVEL_ORDER[b.level]);
}

export function verdictFor(checks) {
  const blocks = checks.filter(x => x.level === 'block').length;
  const warns = checks.filter(x => x.level === 'warn').length;
  if (blocks) return { key: 'blocked', label: 'Blocked', count: blocks, tip: `${blocks} safety rule${blocks > 1 ? 's' : ''} broken` };
  if (warns) return { key: 'review', label: 'Review', count: warns, tip: `${warns} thing${warns > 1 ? 's' : ''} to look at` };
  return { key: 'ready', label: 'Ready', count: 0, tip: 'Passes every check' };
}

const peppers = n => '🌶'.repeat(n);
const tagChips = tags => tags.map(t => el('span', { class: `tag tag-${t.tone}`, title: t.tip, text: t.text }));

// ---------------------------------------------------------------------------
// Result cards
// ---------------------------------------------------------------------------
export function renderResults(plan, selectedIdx, { onSelect }) {
  const list = $('cards');
  list.replaceChildren();
  const shopName = plan.shopLabel || 'the shop';
  $('results-hint').textContent = plan.mode === 'proven'
    ? `Built from proven ACR rides that pass near ${shopName}. Best match first.`
    : plan.mode === 'explore'
    ? `Explore mode: new loops to ${shopName}, free to leave the club's usual roads. The brown lines on the map are where the club has ridden; anything off them is new, so scout it before publishing.`
    : `No proven ride passes near ${shopName}, so these loops were routed from scratch. Expect to edit them.`;

  plan.candidates.forEach((c, i) => {
    const id = routeIdentity(c);
    const verdict = verdictFor(checksFor(c, plan));
    const d = difficulty(c.effort);
    const card = el('button', {
      class: `route-card${i === selectedIdx ? ' selected' : ''} v-${verdict.key}`,
      type: 'button', 'aria-pressed': i === selectedIdx ? 'true' : 'false',
      onclick: () => onSelect(i)
    },
      el('span', { class: 'route-swatch', style: `background:${routeColor(c, i)}` }),
      el('span', { class: 'route-main' },
        el('span', { class: 'route-head' },
          el('span', { class: 'route-name', text: id.name }),
          el('span', { class: `verdict verdict-${verdict.key}`, title: verdict.tip, text: verdict.count ? `${verdict.label} · ${verdict.count}` : verdict.label })
        ),
        id.tags.length ? el('span', { class: 'route-tags' }, tagChips(id.tags)) : null,
        el('span', { class: 'route-stats' },
          el('span', { text: fmtMi(c.miles) }),
          el('span', { text: fmtFt(c.elevFt) }),
          el('span', { title: `Difficulty: ${d.label}`, text: peppers(d.peppers) }),
          c.shopEta ? el('span', { class: c.etaInWindow === false ? 'late' : '', title: 'Estimated coffee arrival', text: `☕ ${c.shopEta}` }) : null
        )
      )
    );
    list.append(card);
  });
}

// ---------------------------------------------------------------------------
// Selected route review
// ---------------------------------------------------------------------------
export function renderDetail(c, plan, handlers) {
  const body = $('detail-body');
  body.replaceChildren();
  if (!c) return;
  const id = routeIdentity(c);
  const checks = checksFor(c, plan);
  const verdict = verdictFor(checks);
  const d = difficulty(c.effort);

  body.append(
    el('div', { class: 'detail-title' },
      el('h3', { text: id.name }),
      el('div', { class: 'route-tags' }, tagChips(id.tags))
    ),
    el('div', { class: 'tiles' },
      tile('Distance', fmtMi(c.miles), 'Start to start'),
      tile('Climbing', fmtFt(c.elevFt), c.elevFt >= 1000 ? 'Jaime\'s "super flat" special' : 'Total elevation gain'),
      tile('Difficulty', peppers(d.peppers), `${d.label} · ${c.effort ?? '–'}`, 'Miles + feet of climbing ÷ 100. A typical Friday is 3 peppers.'),
      tile('Coffee', c.shopEta ? `~${c.shopEta}` : '–', `Mile ${c.shopAtMi.toFixed(1)} · ${Math.round(c.shopFraction * 100)}% in`, 'Estimated arrival after a 7:00 roll-out at the usual group pace.', c.etaInWindow === false ? 'late' : '')
    ),
    profile(c, handlers)
  );

  // Checklist: club safety rules and logistics first; construction flags apart
  const isWork = x => x.category === 'construction';
  const safety = checks.filter(x => !isWork(x));
  const actionable = safety.filter(x => x.level !== 'info');
  const listEl = el('ul', { class: 'checks' });
  if (!actionable.length) {
    listEl.append(el('li', { class: 'check check-ok' },
      el('span', { class: 'check-icon', text: '✓' }),
      el('div', {}, el('div', { class: 'check-title', text: 'Passes every safety check' }),
        el('div', { class: 'check-detail', text: 'Club corridors, sidewalks, highways, gravel, start and coffee timing were all checked.' }))));
  }
  for (const x of safety) listEl.append(checkRow(x, handlers));
  body.append(el('div', { class: 'block' },
    el('div', { class: 'block-head' },
      el('h4', { text: 'Safety & logistics' }),
      el('span', { class: `verdict verdict-${verdict.key}`, text: verdict.label })),
    listEl));

  const work = checks.filter(isWork);
  if (work.length) {
    const workList = el('ul', { class: 'checks' });
    for (const x of work) workList.append(checkRow(x, handlers));
    body.append(el('div', { class: 'block' },
      el('h4', { text: `Possible closures${plan.date ? ` on ${new Date(plan.date + 'T12:00').toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })}` : ''}` }),
      el('p', { class: 'block-note', text: 'Flags from city permits and notices. They never change the route — most permits only close lanes for part of the day, and a bike group can usually get past. Check the ones that look like they matter.' }),
      workList));
  }

  // What the ride leaders will deal with
  const signals = (c.watch || []).filter(w => w.control === 'signal').length;
  const stops = (c.watch || []).filter(w => w.control === 'stop').length;
  const xKnown = (c.crossings || []).filter(x => x.familiar).length;
  const xNew = (c.crossings || []).length - xKnown;
  const regroups = (c.regroups || []).filter(r => r.curated).map(r => r.name);
  body.append(el('div', { class: 'block' },
    el('h4', { text: 'On this route' }),
    el('ul', { class: 'facts' },
      fact('🚦', `${signals} traffic signals and ${stops} stop signs`, 'Shown as small dots on the map.'),
      fact('🛣', (c.crossings || []).length ? `${(c.crossings || []).length} highway crossing${(c.crossings || []).length > 1 ? 's' : ''}${xNew ? ` (${xNew} not proven)` : ' at proven spots'}` : 'No highway crossings', 'Click a HWY marker to see which rides used it, or to avoid it.'),
      fact('🛤', `${c.arterialMi ?? 0} mi along busy arterials, ${c.arterialCrossings ?? 0} arterial crossings`, 'Less is better in morning traffic.'),
      fact('🅿', regroups.length ? `Regroup at ${regroups.join(', ')}` : 'No named regroup spot on this route', 'Parking lots next to the route appear when you zoom in.'),
      fact('🗺', `${Math.round((c.familiarity || 0) * 100)}% on roads from past coffee rides`)
    )));

  // Editing
  body.append(el('div', { class: 'block' },
    el('h4', { text: 'Adjust the route' }),
    el('ul', { class: 'how' },
      el('li', {}, el('strong', { text: 'Move it: ' }), 'click the route on the map to add a handle, then drag the handle onto the street you want.'),
      el('li', {}, el('strong', { text: 'Undo a handle: ' }), 'right-click it, or use Undo below.'),
      el('li', {}, el('strong', { text: 'Skip a highway crossing: ' }), 'click its HWY marker and choose “Avoid”.')
    ),
    el('div', { class: 'btn-row' },
      el('button', { class: 'btn', type: 'button', onclick: handlers.onExtend, title: 'Adds a loop of about 2 miles before the coffee stop, through streets the club rides' }, '+ Add about 2 mi'),
      c.baseId ? el('button', { class: 'btn btn-ghost', type: 'button', onclick: () => handlers.onPreviewBase(c.baseId, c.base) }, 'Show original route') : null
    ),
    c.baseId ? el('p', { class: 'fine' },
      `Based on the proven ride “${c.base}”. `,
      handlers.onExcludeBase
        ? el('a', { href: '#', onclick: e => { e.preventDefault(); handlers.onExcludeBase(c.baseId, c.base); } }, 'Not a usual coffee route? Hide it from planning.')
        : null
    ) : null
  ));
}

function tile(label, value, sub, tip, cls = '') {
  return el('div', { class: `tile ${cls}`, title: tip || null },
    el('div', { class: 'tile-label', text: label }),
    el('div', { class: 'tile-value', text: value }),
    el('div', { class: 'tile-sub', text: sub }));
}
function fact(icon, text, tip) {
  return el('li', { title: tip || null }, el('span', { class: 'fact-icon', text: icon }), el('span', { text }));
}
function checkRow(x, handlers) {
  const icon = { block: '⛔', warn: '⚠', info: 'i' }[x.level];
  return el('li', { class: `check check-${x.level}` },
    el('span', { class: 'check-icon', text: icon }),
    el('div', { class: 'check-text' },
      el('div', { class: 'check-title', text: x.title }),
      x.detail ? el('div', { class: 'check-detail', text: x.detail }) : null),
    x.points && x.points.length
      ? el('button', { class: 'btn btn-ghost btn-sm', type: 'button', onclick: () => handlers.onShowPoints(x.points), title: 'Zoom the map to this spot' }, 'Show')
      : null);
}

// ---------------------------------------------------------------------------
// Elevation profile (hover moves a marker along the route on the map)
// ---------------------------------------------------------------------------
function profile(c, handlers) {
  const g = c.geometry || [];
  const cum = cumulativeMiles(g);
  const pts = [];
  for (let i = 0; i < g.length; i++) if (g[i][2] != null) pts.push([cum[i], g[i][2] * 3.28084, i]);
  if (pts.length < 5) return el('div', { class: 'profile profile-empty', text: 'No elevation data for this route.' });

  const W = 340, H = 86, P = { l: 30, r: 6, t: 8, b: 16 };
  const total = cum[cum.length - 1] || 1;
  let lo = Math.min(...pts.map(p => p[1])), hi = Math.max(...pts.map(p => p[1]));
  if (hi - lo < 60) { const mid = (hi + lo) / 2; lo = mid - 30; hi = mid + 30; }
  const x = m => P.l + (m / total) * (W - P.l - P.r);
  const y = f => P.t + (1 - (f - lo) / (hi - lo)) * (H - P.t - P.b);
  const line = pts.map(p => `${x(p[0]).toFixed(1)},${y(p[1]).toFixed(1)}`).join(' ');
  const area = `${x(pts[0][0]).toFixed(1)},${H - P.b} ${line} ${x(pts[pts.length - 1][0]).toFixed(1)},${H - P.b}`;
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  svg.setAttribute('class', 'profile-svg');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', `Elevation profile, ${Math.round(lo)} to ${Math.round(hi)} feet`);
  const add = (tag, attrs) => { const n = document.createElementNS(ns, tag); for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v); svg.append(n); return n; };
  add('polygon', { points: area, class: 'pf-area' });
  add('polyline', { points: line, class: 'pf-line' });
  add('text', { x: 2, y: P.t + 8, class: 'pf-axis' }).textContent = `${Math.round(hi)}`;
  add('text', { x: 2, y: H - P.b, class: 'pf-axis' }).textContent = `${Math.round(lo)} ft`;
  add('text', { x: W - P.r, y: H - 3, class: 'pf-axis', 'text-anchor': 'end' }).textContent = fmtMi(total);
  add('text', { x: P.l, y: H - 3, class: 'pf-axis' }).textContent = '0';
  if (c.shopAtMi != null) {
    add('line', { x1: x(c.shopAtMi), x2: x(c.shopAtMi), y1: P.t, y2: H - P.b, class: 'pf-coffee' });
    add('text', { x: x(c.shopAtMi), y: P.t + 2, class: 'pf-coffee-label', 'text-anchor': 'middle' }).textContent = '☕';
  }
  const cursor = add('line', { x1: 0, x2: 0, y1: P.t, y2: H - P.b, class: 'pf-cursor', visibility: 'hidden' });
  const readout = el('div', { class: 'profile-readout', text: 'Hover the profile to find a spot on the map' });

  svg.addEventListener('mousemove', e => {
    const r = svg.getBoundingClientRect();
    const mi = Math.max(0, Math.min(total, ((e.clientX - r.left) / r.width * W - P.l) / (W - P.l - P.r) * total));
    let k = 0;
    while (k < pts.length - 1 && pts[k + 1][0] < mi) k++;
    const p = pts[k];
    cursor.setAttribute('x1', x(p[0])); cursor.setAttribute('x2', x(p[0]));
    cursor.setAttribute('visibility', 'visible');
    readout.textContent = `Mile ${p[0].toFixed(1)} · ${Math.round(p[1])} ft`;
    handlers.onProfileHover([g[p[2]][1], g[p[2]][0]]);
  });
  svg.addEventListener('mouseleave', () => {
    cursor.setAttribute('visibility', 'hidden');
    readout.textContent = 'Hover the profile to find a spot on the map';
    handlers.onProfileHover(null);
  });
  return el('div', { class: 'profile' }, svg, readout);
}

// ---------------------------------------------------------------------------
// Other proven routes near the shop
// ---------------------------------------------------------------------------
export function renderLibrary(hits, { onPreview, onUse, onDownload, activeId }) {
  const list = $('library-list');
  list.replaceChildren();
  $('library-count').textContent = hits.length ? `(${hits.length})` : '';
  if (!hits.length) {
    list.append(el('p', { class: 'fine', text: 'No other proven ride passes within about a mile of this shop.' }));
    return;
  }
  for (const h of hits) {
    const active = h.id === activeId;
    const sub = [`${h.miles} mi · ${h.elevFt} ft`, `passes ${h.distToShopMi} mi away`];
    if (h.effectiveMi > h.distToShopMi) sub.push(`river or expressway in between (≈${h.effectiveMi} mi)`);
    if (h.tier && h.tier !== 'coffee') sub.push('not a usual coffee route');
    list.append(el('div', { class: `lib-row${active ? ' active' : ''}` },
      el('button', { class: 'lib-main', type: 'button', onclick: () => onPreview(h) },
        el('span', { class: 'lib-name', text: h.name }),
        el('span', { class: 'lib-sub', text: sub.join(' · ') })),
      active ? el('div', { class: 'btn-row' },
        el('button', { class: 'btn btn-sm', type: 'button', onclick: () => onUse(h) }, 'Use for this shop'),
        el('button', { class: 'btn btn-ghost btn-sm', type: 'button', onclick: () => onDownload(h) }, 'Original GPX')
      ) : null
    ));
  }
}
