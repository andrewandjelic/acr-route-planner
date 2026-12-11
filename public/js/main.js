// App state and flows: plan, select, edit, undo, export.
import { $, el, nextFriday, prettyDate, routeIdentity } from './util.js';
import { api } from './api.js';
import * as M from './map.js';
import * as P from './panel.js';
import { createDemo } from './demo.js';

const state = {
  config: null,
  shops: [],
  pickedShop: null,
  plan: null,          // /api/plan response (+ shopLabel, edited candidates)
  selected: 0,
  history: [],
  histIdx: -1,
  avoidPoints: [],     // crossings the leader has excluded (per selected route)
  libraryHits: [],
  previewId: null,
  busy: false,
  requestSeq: 0
};

// ---------------------------------------------------------------------------
// Toasts and progress
// ---------------------------------------------------------------------------
let toastTimer;
function toast(msg, kind = 'info', ms = 4500) {
  const t = $('toast');
  t.className = `toast toast-${kind}`;
  t.replaceChildren(el('span', { text: msg }),
    el('button', { class: 'toast-close', type: 'button', 'aria-label': 'Dismiss', onclick: () => t.classList.add('hidden') }, '✕'));
  clearTimeout(toastTimer);
  if (kind !== 'error') toastTimer = setTimeout(() => t.classList.add('hidden'), ms);
}

let progressTimer;
function setBusy(on, label = '') {
  state.busy = on;
  $('go').disabled = on;
  $('download').disabled = on || !state.plan;
  $('progress').classList.toggle('hidden', !on);
  clearInterval(progressTimer);
  if (!on) return;
  const t0 = Date.now();
  const stages = typeof label === 'string' ? [[0, label]] : label;
  const tick = () => {
    const s = (Date.now() - t0) / 1000;
    let text = stages[0][1];
    for (const [at, msg] of stages) if (s >= at) text = msg;
    $('progress-text').textContent = text;
    $('progress-time').textContent = `${Math.floor(s)}s`;
  };
  tick();
  progressTimer = setInterval(tick, 500);
}

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------
async function init() {
  M.initMap();
  try {
    const [config, shops] = await Promise.all([api.config(), api.shops()]);
    state.config = config;
    fillStarts(config);
    fillShops(shops);
    fillHelp(config);
  } catch (e) {
    toast(`Couldn't load the planner: ${e.message}`, 'error');
    return;
  }

  document.addEventListener('acr-toast', e => toast(e.detail, 'error'));
  $('date').value = nextFriday();
  $('date').addEventListener('change', warmClosures);
  $('start').addEventListener('change', () => M.drawStarts(state.config.starts, $('start').value));
  initShopCombo();
  $('target').addEventListener('input', () => { $('target-val').textContent = `${$('target').value} mi`; });
  $('plan-form').addEventListener('submit', e => { e.preventDefault(); plan(); });
  $('example-btn').addEventListener('click', () => {
    $('start').value = 'bridge';
    pickShop(state.shops.find(s => /^merit/i.test(s.name) && /1105 S Lamar/i.test(s.address))
      || { name: 'Merit Coffee', branch: 'South Lamar', address: '1105 S Lamar Blvd, Austin, TX', visits: 0 });
    M.drawStarts(state.config.starts, 'bridge');
    plan();
  });
  $('help-btn').addEventListener('click', () => $('help').showModal());

  // Demo mode: callout above step 1 (hideable) and a button in the help dialog
  const demo = createDemo({ state, plan, pickShop, selected, addHandle });
  $('demo-start').addEventListener('click', () => demo.start());
  $('help-demo-start').addEventListener('click', () => demo.start());
  if (localStorage.getItem('acr-demo-dismissed')) $('demo-callout').classList.add('hidden');
  $('demo-dismiss').addEventListener('click', () => {
    $('demo-callout').classList.add('hidden');
    localStorage.setItem('acr-demo-dismissed', '1');
    toast('The demo is always in the ? menu.', 'info', 3500);
  });
  // ?demo starts the tour (handy as a link to share); drop it so a reload doesn't restart it
  if (new URLSearchParams(location.search).has('demo')) {
    history.replaceState(null, '', location.pathname + location.hash);
    setTimeout(() => demo.start(), 600);
  }
  $('undo').addEventListener('click', () => restore(state.histIdx - 1));
  $('redo').addEventListener('click', () => restore(state.histIdx + 1));
  $('download').addEventListener('click', download);
  document.addEventListener('keydown', onKey);
  window.addEventListener('hashchange', () => fromHash(true));

  M.drawStarts(state.config.starts, $('start').value);
  fromHash(false);   // may set the date from a shared link, so warm closures after it
  warmClosures();
}

function fillStarts(config) {
  const sel = $('start');
  const counts = (config.library && config.library.byStart) || {};
  const starts = [...config.starts].sort((a, b) => (b.verified - a.verified) || ((counts[b.key] || 0) - (counts[a.key] || 0)));
  for (const s of starts) {
    const n = counts[s.key] || 0;
    const name = s.name.replace(/\s*\(location TBD\)/i, '');
    sel.append(el('option', { value: s.key, text: `${name}${s.verified ? '' : ' (location not confirmed)'} · ${n} proven ride${n === 1 ? '' : 's'}` }));
  }
  sel.value = starts.some(s => s.key === 'bridge') ? 'bridge' : starts[0].key;
}

// Coffee-shop picker: a searchable list of every shop the club has visited.
// Picking one uses its stored map position (no lookup); anything else typed
// is treated as an address and looked up when routes are requested.
const norm = s => String(s || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
const shopLabel = s => `${s.name}${s.branch ? ` (${s.branch})` : ''}`;

function fillShops(shops) {
  state.shops = shops
    .map(s => ({ ...s, _name: norm(`${s.name} ${s.branch}`), _all: norm(`${s.name} ${s.branch} ${s.address}`) }))
    .sort((a, b) => (a.closed - b.closed) || (b.visits - a.visits) || a.name.localeCompare(b.name));
}

function matchShops(q) {
  const nq = norm(q);
  if (!nq) return state.shops.slice(0, 40);
  const words = nq.split(' ');
  const squash = nq.replace(/ /g, '');
  const scored = [];
  for (const s of state.shops) {
    let score;
    if (s._name.startsWith(nq) || s._name.replace(/ /g, '').startsWith(squash)) score = 0;
    else if (words.every(w => s._name.includes(w))) score = 1;
    else if (s._name.replace(/ /g, '').includes(squash)) score = 2;
    else if (words.every(w => s._all.includes(w))) score = 3;
    else continue;
    scored.push([score, s]);
  }
  return scored.sort((a, b) => a[0] - b[0]).map(x => x[1]).slice(0, 40);
}

function initShopCombo() {
  const input = $('shop'), menu = $('shop-menu');
  let items = [], active = -1;
  const open = () => {
    items = matchShops(input.value);
    active = items.length ? 0 : -1;
    const typed = input.value.trim();
    menu.replaceChildren(...items.map((s, i) => el('li', {
      role: 'option', id: `shop-opt-${i}`, class: `combo-item${s.closed ? ' combo-closed' : ''}`,
      onmousedown: e => { e.preventDefault(); pickShop(s); close(); }
    }, el('span', { class: 'combo-name', text: shopLabel(s) }),
       el('span', { class: 'combo-meta', text: `${s.address.replace(/,\s*Austin.*$/i, '')} · ${s.closed ? 'closed · ' : ''}${s.visits} visit${s.visits === 1 ? '' : 's'}` }))));
    if (typed && !items.length) menu.append(el('li', { class: 'combo-empty', text: `No past shop matches — “${typed}” will be looked up as an address.` }));
    highlight();
    menu.classList.toggle('hidden', !menu.children.length);
    input.setAttribute('aria-expanded', String(!menu.classList.contains('hidden')));
  };
  const close = () => { menu.classList.add('hidden'); input.setAttribute('aria-expanded', 'false'); };
  const highlight = () => {
    [...menu.querySelectorAll('.combo-item')].forEach((li, i) => li.classList.toggle('active', i === active));
    const li = menu.querySelector('.combo-item.active');
    if (li) { li.scrollIntoView({ block: 'nearest' }); input.setAttribute('aria-activedescendant', li.id); }
  };
  input.addEventListener('input', () => { state.pickedShop = null; updateShopHint(); open(); });
  input.addEventListener('focus', () => { if (!state.pickedShop) open(); });
  input.addEventListener('click', () => { if (menu.classList.contains('hidden')) open(); });
  input.addEventListener('blur', () => setTimeout(close, 120));
  input.addEventListener('keydown', e => {
    const shown = !menu.classList.contains('hidden');
    if (e.key === 'ArrowDown') { e.preventDefault(); if (!shown) open(); else if (items.length) { active = (active + 1) % items.length; highlight(); } }
    else if (e.key === 'ArrowUp' && shown && items.length) { e.preventDefault(); active = (active - 1 + items.length) % items.length; highlight(); }
    else if (e.key === 'Enter' && shown && active >= 0) { e.preventDefault(); pickShop(items[active]); close(); }
    else if (e.key === 'Escape' && shown) { e.preventDefault(); close(); }
  });
}

function pickShop(s) {
  state.pickedShop = s;
  $('shop').value = shopLabel(s);
  updateShopHint();
}

function updateShopHint() {
  const s = state.pickedShop;
  $('shop-hint').textContent = s
    ? `${s.address}${s.visits ? ` · the club has ridden here ${s.visits} time${s.visits === 1 ? '' : 's'}` : ''}${s.closed ? ' · marked permanently closed' : ''}`
    : 'Pick a shop the club has visited, or type any Austin address.';
  $('shop-hint').classList.toggle('field-hint-warn', !!(s && s.closed));
}

function fillHelp(config) {
  const lib = config.library || {};
  $('help-library').textContent = `${lib.coffeeRoutes || 'dozens of'} past coffee rides from the club's Strava and Discord`;
  const rules = $('help-rules');
  rules.replaceChildren(...(config.corridors || []).map(c => el('li', {},
    el('strong', { text: c.short }), c.rule ? ` — ${c.rule}` : '', c.direction ? ' (one direction only)' : '', c.caution ? ' · a caution, never blocks' : '')));
}

// Construction data for the date: load it while the leader fills the form,
// and surface city notices about closures.
async function warmClosures() {
  const date = $('date').value;
  if (!date) { $('date-hint').textContent = 'Pick a date to check construction and closures.'; return; }
  $('date-hint').textContent = `Loading construction and closures for ${prettyDate(date)}…`;
  try {
    const r = await api.closures({ date });
    if (date !== $('date').value) return;
    const c = r.counts;
    $('date-hint').textContent = r.errors.length
      ? `Some city closure data didn't load (${r.errors.join('; ')}). Routes will say so.`
      : `Checked ${prettyDate(date)}: ${c.fullClosures + c.laneClosures} permitted work zones and ${c.events} street-event closure${c.events === 1 ? '' : 's'} in central Austin.`;
    const notices = $('notices');
    if (r.news && r.news.length) {
      $('notices-summary').textContent = `${r.news.length} recent city notice${r.news.length === 1 ? '' : 's'} about closures`;
      $('notices-list').replaceChildren(...r.news.map(n => el('li', {},
        el('a', { href: n.url, target: '_blank', rel: 'noopener', text: n.title }),
        el('span', { class: 'fine', text: ` · ${n.date.replace(/\s+\d{1,2}:\d{2}.*$/, '')}${n.landmarks.length ? ` · near ${n.landmarks.join(', ')}` : ''}` }))));
      notices.classList.remove('hidden');
    } else notices.classList.add('hidden');
  } catch (e) {
    $('date-hint').textContent = `Couldn't load construction data: ${e.message}`;
  }
}

// ---------------------------------------------------------------------------
// Planning
// ---------------------------------------------------------------------------
async function plan() {
  if (state.busy) return;
  const q = $('shop').value.trim();
  if (!q) { toast('Pick or type a coffee shop first.', 'error'); $('shop').focus(); return; }
  const known = state.pickedShop;
  const label = known ? known.name : q.split(',')[0];
  const seq = ++state.requestSeq;

  setBusy(true, $('explore').checked
    ? [[0, 'Finding the coffee shop…'], [2, 'Routing new loops in four directions…'],
      [30, 'Checking safety rules and construction…'], [60, 'Still working — new loops take a minute or two…']]
    : [[0, 'Finding the coffee shop…'], [2, 'Looking for proven rides that pass the shop…'],
      [6, 'Splicing the coffee stop into each ride…'], [18, 'Checking safety rules and construction…'],
      [40, 'Still working — the routing service can be slow…']]);
  try {
    const shop = known && known.lat != null ? known
      : await api.geocode(known ? known.address : q).catch(e => {
        throw new Error(known ? `Couldn't place ${known.name} on the map (${e.message}).` : e.message);
      });
    const p = await api.plan({
      start: $('start').value, lat: shop.lat, lon: shop.lon,
      date: $('date').value, profile: $('profile').value, target: $('target').value,
      explore: $('explore').checked ? '1' : null
    });
    if (seq !== state.requestSeq) return;
    p.shopLabel = label;
    p.shopGeo = { lat: shop.lat, lon: shop.lon, label };
    state.plan = p;
    state.avoidPoints = [];
    state.previewId = null;
    M.clearPreview();
    M.clearHandles();
    // open on the first route that isn't blocked (best match otherwise)
    const verdicts = p.candidates.map(c => P.verdictFor(P.checksFor(c, p)).key);
    state.selected = Math.max(0, verdicts.findIndex(v => v !== 'blocked'));
    state.history = []; state.histIdx = -1;
    snapshot('Found routes');
    renderAll({ fit: true });
    // Explore: show where the club has ridden, so the new stretches stand out
    if (p.mode === 'explore') M.showRidden(true).catch(() => {});
    $('welcome').classList.add('hidden');
    const count = k => verdicts.filter(v => v === k).length;
    const tally = [['ready', 'ready'], ['review', 'to review'], ['blocked', 'blocked']]
      .filter(([k]) => count(k)).map(([k, w]) => `${count(k)} ${w}`).join(', ');
    toast(p.mode === 'explore'
      ? `${p.note} ${tally}.`
      : p.mode === 'proven'
      ? `Found ${p.candidates.length} route${p.candidates.length > 1 ? 's' : ''} from proven rides: ${tally}.`
      : `${p.note || 'No proven ride fits, so these loops were routed from scratch.'} ${tally}.`, p.mode === 'proven' ? 'ok' : 'info', 6000);
    writeHash();
    loadLibrary(shop);
  } catch (e) {
    toast(e.message, 'error');
  } finally {
    if (seq === state.requestSeq) setBusy(false);
  }
}

function selected() { return state.plan && state.plan.candidates[state.selected]; }

function renderAll({ fit = false } = {}) {
  const p = state.plan;
  if (!p) return;
  const c = selected();
  $('results').classList.remove('hidden');
  $('detail').classList.remove('hidden');
  $('action-bar').classList.remove('hidden');
  P.renderResults(p, state.selected, { onSelect: select });
  P.renderDetail(c, p, {
    onShowPoints: M.flashPoints,
    onProfileHover: M.setCursor,
    onExtend: extend,
    onPreviewBase: previewBase,
    onExcludeBase: state.config && state.config.canCurate ? excludeBase : null
  });
  M.drawRoutes(p.candidates, state.selected, p.shopGeo, { onSelect: select, onRouteClick: addHandle, fit });
  M.drawAnnotations(c, { onAvoidCrossing: avoidCrossing });
  M.drawClosures(c.closures || [], { onRouteIds: new Set((c.closures || []).map(z => z.id)) });
  M.drawStarts(state.config.starts, p.start.key);
  updateHistoryUI();
  $('download').disabled = state.busy;
}

function select(i) {
  if (i === state.selected) return;
  state.selected = i;
  state.avoidPoints = [];
  M.clearHandles();
  renderAll({ fit: true });
  if (state.history[state.histIdx]) state.history[state.histIdx].state.selected = i;
}

// ---------------------------------------------------------------------------
// Editing
// ---------------------------------------------------------------------------
function editParams(extra = {}) {
  const c = selected();
  return {
    token: c.token, shoplat: state.plan.shopGeo.lat, shoplon: state.plan.shopGeo.lon,
    profile: $('profile').value, date: $('date').value, ...extra
  };
}

// Run an edit, merge the result into the selected route, save an undo point.
async function applyEdit(run, label, busyText) {
  if (state.busy) return false;
  const before = selected();
  setBusy(true, busyText);
  try {
    const result = await run();
    state.plan.candidates[state.selected] = { ...before, ...result, edited: true };
    snapshot(label);
    renderAll({ fit: false });
    const d = result.miles - before.miles;
    toast(`${label} · now ${result.miles.toFixed(1)} mi (${d >= 0 ? '+' : ''}${d.toFixed(1)}), coffee ~${result.shopEta}`, 'ok');
    return true;
  } catch (e) {
    toast(e.message, 'error');
    return false;
  } finally {
    setBusy(false);
  }
}

function addHandle(latlng) {
  return M.addHandle(latlng, {
    onMove: (from, to) => applyEdit(() => api.dragvia(editParams({ fromlat: from.lat, fromlon: from.lng, tolat: to.lat, tolon: to.lng })),
      'Moved the route', 'Re-routing through your point…'),
    onRemove: pos => applyEdit(() => api.dropvia(editParams({ lat: pos.lat, lon: pos.lng })), 'Removed a handle', 'Removing the handle…')
  });
}

function extend() {
  return applyEdit(() => api.extend(editParams({ addMiles: 2 })), 'Added miles before coffee', 'Adding about 2 miles before the coffee stop…');
}

async function avoidCrossing(x) {
  state.avoidPoints.push({ lat: x.lat, lon: x.lon });
  const ok = await applyEdit(() => api.refactor(editParams({ avoid: state.avoidPoints.map(p => `${p.lon},${p.lat}`).join('|') })),
    'Avoided a highway crossing', 'Finding another way across…');
  if (!ok) state.avoidPoints.pop();
}

async function excludeBase(id, name) {
  if (!confirm(`Hide “${name}” from future plans?\n\nUse this when a ride shared on Discord isn't a usual coffee route (trail rides, gravel, training loops). It stays in the library and can be restored in data/route-curation.json.`)) return;
  try {
    await api.curate({ id, status: 'excluded' });
    toast(`“${name}” won't be used for planning. Finding routes again…`, 'ok');
    plan();
  } catch (e) { toast(e.message, 'error'); }
}

// ---------------------------------------------------------------------------
// Proven-ride library near the shop
// ---------------------------------------------------------------------------
async function loadLibrary(shop) {
  try {
    const hits = await api.nearby({ lat: shop.lat, lon: shop.lon, start: $('start').value, maxMi: 1.2 });
    const used = new Set(state.plan.candidates.map(c => c.baseId).filter(Boolean));
    state.libraryHits = hits.filter(h => !used.has(h.id));
    renderLibrary();
  } catch (e) { /* the library list is optional */ }
}

function renderLibrary() {
  P.renderLibrary(state.libraryHits, {
    activeId: state.previewId,
    onPreview: previewLibrary,
    onUse: useLibrary,
    onDownload: h => { window.location = api.libraryGpxUrl(h.id); }
  });
}

async function previewLibrary(h) {
  if (state.previewId === h.id) { state.previewId = null; M.clearPreview(); renderLibrary(); return; }
  try {
    const r = await api.library(h.id);
    state.previewId = h.id;
    M.drawPreview(r);
    renderLibrary();
  } catch (e) { toast(e.message, 'error'); }
}

async function previewBase(id, name) {
  try {
    const r = await api.library(id);
    M.drawPreview(r);
    toast(`Showing “${name}” as originally drawn (dotted purple). Pick a route card to hide it.`, 'info', 6000);
  } catch (e) { toast(e.message, 'error'); }
}

async function useLibrary(h) {
  if (state.busy) return;
  setBusy(true, `Splicing ${state.plan.shopLabel} into “${h.name}”…`);
  try {
    const r = await api.adapt({ routeId: h.id, lat: state.plan.shopGeo.lat, lon: state.plan.shopGeo.lon, profile: $('profile').value, date: $('date').value });
    state.plan.candidates.push(r);
    state.selected = state.plan.candidates.length - 1;
    state.previewId = null;
    M.clearPreview();
    M.clearHandles();
    state.libraryHits = state.libraryHits.filter(x => x.id !== h.id);
    snapshot(`Added “${h.name}”`);
    renderAll({ fit: true });
    renderLibrary();
    toast(`Added a route based on “${h.name}”.`, 'ok');
  } catch (e) { toast(e.message, 'error'); }
  finally { setBusy(false); }
}

// ---------------------------------------------------------------------------
// Undo / redo: every edit is a save point
// ---------------------------------------------------------------------------
function snapshot(label) {
  state.history = state.history.slice(0, state.histIdx + 1);
  state.history.push({ label, state: structuredClone({ candidates: state.plan.candidates, selected: state.selected, avoidPoints: state.avoidPoints }) });
  state.histIdx = state.history.length - 1;
  updateHistoryUI();
}
function restore(i) {
  if (state.busy || i < 0 || i >= state.history.length) return;
  const goingBack = i < state.histIdx;
  const undone = state.history[goingBack ? state.histIdx : i].label;
  state.histIdx = i;
  const s = structuredClone(state.history[i].state);
  state.plan.candidates = s.candidates;
  state.selected = s.selected;
  state.avoidPoints = s.avoidPoints;
  M.clearHandles();
  renderAll({ fit: false });
  toast(`${goingBack ? 'Undid' : 'Redid'}: ${undone}`, 'info', 2500);
}
function updateHistoryUI() {
  $('undo').disabled = state.histIdx <= 0;
  $('redo').disabled = state.histIdx >= state.history.length - 1;
  $('undo').title = state.histIdx > 0 ? `Undo: ${state.history[state.histIdx].label} (Ctrl+Z)` : 'Nothing to undo';
  $('redo').title = state.histIdx < state.history.length - 1 ? `Redo: ${state.history[state.histIdx + 1].label} (Ctrl+Y)` : 'Nothing to redo';
}
function onKey(e) {
  if (/^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName)) return;
  const k = e.key.toLowerCase();
  if ((e.ctrlKey || e.metaKey) && k === 'z' && !e.shiftKey) { e.preventDefault(); restore(state.histIdx - 1); }
  if ((e.ctrlKey || e.metaKey) && (k === 'y' || (k === 'z' && e.shiftKey))) { e.preventDefault(); restore(state.histIdx + 1); }
}

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------
function download() {
  const c = selected();
  if (!c) return;
  const checks = P.checksFor(c, state.plan);
  const blocks = checks.filter(x => x.level === 'block');
  if (blocks.length && !confirm(`This route breaks ${blocks.length} safety check${blocks.length > 1 ? 's' : ''}:\n\n• ${blocks.map(b => b.title).join('\n• ')}\n\nDownload it anyway?`)) return;
  const id = routeIdentity(c);
  const name = `ACR ${$('date').value || ''} ${state.plan.shopLabel} (${id.name})`.replace(/\s+/g, ' ').trim();
  window.location = api.gpxUrl({ token: c.token, name });
  toast('GPX downloaded. In Strava: Create Route → Import → choose the file.', 'ok', 7000);
}

// ---------------------------------------------------------------------------
// Shareable links: #start=bridge&shop=Merit%20Coffee&date=2026-12-11
// ---------------------------------------------------------------------------
function writeHash() {
  const h = new URLSearchParams({ start: $('start').value, shop: $('shop').value.trim(), date: $('date').value });
  if ($('explore').checked) h.set('explore', '1');
  history.replaceState(null, '', `#${h}`);
}
function fromHash(fromEvent) {
  const h = new URLSearchParams(location.hash.slice(1));
  if (!h.get('shop')) return;
  $('explore').checked = h.get('explore') === '1';
  if (h.get('start') && [...$('start').options].some(o => o.value === h.get('start'))) $('start').value = h.get('start');
  if (h.get('date') && h.get('date') !== $('date').value) {
    $('date').value = h.get('date');
    if (fromEvent) warmClosures();   // on first load init() warms after this
  }
  const linked = state.shops.find(s => shopLabel(s) === h.get('shop'));
  if (linked) pickShop(linked);
  else { state.pickedShop = null; $('shop').value = h.get('shop'); updateShopHint(); }
  M.drawStarts(state.config.starts, $('start').value);
  if (fromEvent || !state.plan) plan();
}

init();
