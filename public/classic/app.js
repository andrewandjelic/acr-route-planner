const map = L.map('map').setView([30.2672, -97.7431], 12);
const osm = L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
  attribution: '&copy; OpenStreetMap contributors', maxZoom: 19
}).addTo(map);
const esriSat = () => L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', {
  attribution: 'Imagery &copy; Esri', maxZoom: 19
});
const labels = L.tileLayer('https://{s}.basemaps.cartocdn.com/light_only_labels/{z}/{x}/{y}{r}.png', {
  attribution: '&copy; CARTO', maxZoom: 19
});
L.control.layers({
  'Streets (OSM)': osm,
  'Satellite': esriSat(),
  'Hybrid': L.layerGroup([esriSat(), labels])
}, null, { position: 'topright' }).addTo(map);

const routeLayer = L.layerGroup().addTo(map);
const watchLayer = L.layerGroup().addTo(map);
const regroupLayer = L.layerGroup().addTo(map);
const provenLayer = L.layerGroup().addTo(map);
const editLayer = L.layerGroup().addTo(map);

function emojiIcon(emoji, size = 22) {
  return L.divIcon({ className: 'emoji-marker', html: `<span style="font-size:${size}px">${emoji}</span>`, iconSize: [size + 4, size + 4], iconAnchor: [(size + 4) / 2, (size + 4) / 2] });
}

// Direction arrows along a geometry, one every ~1.2 mi, rotated to the bearing
function drawArrows(geometry, layer) {
  const hav = (a, b, c, d) => {
    const R = 3958.8, p = Math.PI / 180;
    return 2 * R * Math.asin(Math.sqrt(Math.sin((c - a) * p / 2) ** 2 + Math.cos(a * p) * Math.cos(c * p) * Math.sin((d - b) * p / 2) ** 2));
  };
  let acc = 0;
  for (let i = 1; i < geometry.length; i++) {
    acc += hav(geometry[i - 1][1], geometry[i - 1][0], geometry[i][1], geometry[i][0]);
    if (acc >= 1.2) {
      acc = 0;
      const dLon = (geometry[i][0] - geometry[i - 1][0]) * Math.cos(geometry[i][1] * Math.PI / 180);
      const dLat = geometry[i][1] - geometry[i - 1][1];
      const deg = Math.atan2(dLon, dLat) * 180 / Math.PI;
      const icon = L.divIcon({
        className: 'arrow-marker',
        html: `<span style="display:inline-block;transform:rotate(${deg.toFixed(0)}deg)">⮝</span>`,
        iconSize: [16, 16], iconAnchor: [8, 8]
      });
      layer.addLayer(L.marker([geometry[i][1], geometry[i][0]], { icon, interactive: false }));
    }
  }
}

function drawAnnotations(c) {
  watchLayer.clearLayers();
  regroupLayer.clearLayers();
  for (const w of (c.watch || [])) {
    const emoji = w.control === 'signal' ? '🚦' : w.control === 'stop' ? '🛑' : '⚠️';
    const what = w.control === 'signal' ? 'Signalized — time the light, blockers ready' : w.control === 'stop' ? 'Stop-controlled — block & roll through' : 'Uncontrolled — watch carefully / block';
    L.marker([w.lat, w.lon], { icon: emojiIcon(emoji, 18) })
      .bindTooltip(what + (w.from ? ` (${w.from} → ${w.to})` : '')).addTo(watchLayer);
  }
  for (const x of (c.crossings || [])) {
    let tip;
    if (x.familiar) {
      const list = (x.usedBy || []).join(', ');
      const more = (x.usedByCount || 0) > (x.usedBy || []).length ? ` +${x.usedByCount - x.usedBy.length} more` : '';
      tip = `Highway crossing — used by ${x.usedByCount} proven ride(s):<br>${list}${more}`;
    } else {
      tip = 'Highway crossing at UNPROVEN location — find a known bridge/underpass';
    }
    L.marker([x.lat, x.lon], { icon: emojiIcon(x.familiar ? '🌉' : '🚨', 22) })
      .bindTooltip(tip)
      .bindPopup(`${tip}<br><button class="avoid-btn" onclick="avoidCrossing(${x.lat},${x.lon})">🚫 Avoid this crossing &amp; re-route</button>`)
      .addTo(watchLayer);
  }
  for (const r of (c.regroups || [])) {
    L.marker([r.lat, r.lon], { icon: emojiIcon('🅿️', r.curated ? 24 : 16) })
      .bindTooltip(`${r.curated ? '⭐ ' : ''}${r.name}`).addTo(regroupLayer);
  }
}

const CAND_COLORS = ['#d9480f', '#1971c2', '#5c940d', '#e8590c'];

let config = null;
let shops = [];
let hitLine = null;
let current = null;       // last /api/route response
let adapted = null;       // last /api/adapt response
let currentShopName = '';
let selectedIdx = 0;

const $ = id => document.getElementById(id);

function setStatus(msg, isError = false) {
  $('status').textContent = msg;
  $('status').className = isError ? 'error' : '';
}

async function init() {
  const [cfgRes, shopsRes] = await Promise.all([fetch('/api/config'), fetch('/api/shops')]);
  config = await cfgRes.json();
  shops = await shopsRes.json();

  const startSel = $('start');
  for (const s of config.starts) {
    const opt = document.createElement('option');
    opt.value = s.key;
    opt.textContent = s.name + (s.verified ? '' : ' ⚠ unverified coords');
    startSel.appendChild(opt);
    L.circleMarker([s.lat, s.lon], { radius: 7, color: '#2b6cb0', fillColor: '#2b6cb0', fillOpacity: 0.9 })
      .bindTooltip(`Start: ${s.name}`).addTo(map);
  }
  startSel.value = 'bridge';

  const shopSel = $('shop-select');
  for (let i = 0; i < shops.length; i++) {
    const sh = shops[i];
    const opt = document.createElement('option');
    opt.value = i;
    opt.textContent = `${sh.name}${sh.branch ? ' (' + sh.branch + ')' : ''} — ${sh.visits}× visited${sh.closed ? ' [CLOSED]' : ''}`;
    shopSel.appendChild(opt);
  }

  $('shop-input').value = 'Merit Coffee, 1200 S Lamar Blvd, Austin, TX';
  generate();
}

$('shop-select').addEventListener('change', () => {
  const i = $('shop-select').value;
  if (i !== '') $('shop-input').value = `${shops[i].name}, ${shops[i].address}`;
});

$('target').addEventListener('input', () => { $('target-val').textContent = $('target').value; });
$('go').addEventListener('click', generate);
$('show-watch').addEventListener('change', () => {
  if ($('show-watch').checked) map.addLayer(watchLayer); else map.removeLayer(watchLayer);
});
$('show-regroup').addEventListener('change', () => {
  if ($('show-regroup').checked) map.addLayer(regroupLayer); else map.removeLayer(regroupLayer);
});

async function generate() {
  const q = $('shop-input').value.trim();
  if (!q) return setStatus('Enter a coffee shop or address.', true);
  setStatus('Geocoding shop…');
  adapted = null;
  avoidPoints = [];
  clearEditAnchors();
  try {
    const geo = await fetch(`/api/geocode?q=${encodeURIComponent(q)}`);
    if (!geo.ok) throw new Error('Could not find that address — try adding the street address.');
    const shop = await geo.json();

    setStatus('Planning route (proven routes first)…');
    const params = new URLSearchParams({
      start: $('start').value, lat: shop.lat, lon: shop.lon,
      profile: $('profile').value, target: $('target').value
    });
    const res = await fetch(`/api/plan?${params}`);
    if (!res.ok) throw new Error((await res.json()).error || 'routing failed');
    current = await res.json();
    current.shopGeo = shop;
    currentShopName = q;
    selectedIdx = 0;
    render();
    const nSafe = current.candidates.filter(c => c.safe).length;
    setStatus(current.mode === 'proven'
      ? `${current.candidates.length} proven route(s) adapted to this shop (${nSafe} pass the screen).`
      : `No proven route near this shop — ${current.candidates.length} loops generated, ${nSafe} pass the screen.`);
    history = []; histIdx = -1;
    snapshot(`generated: ${q.split(',')[0]}`);
    loadProven(shop);
  } catch (e) {
    setStatus(e.message, true);
  }
}

function peppers(c) {
  if (c.effort == null) return '';
  const n = c.effort <= 15 ? 1 : c.effort <= 18.5 ? 2 : c.effort <= 22 ? 3 : c.effort <= 26 ? 4 : 5;
  return '🌶'.repeat(n);
}

function candBadges(c) {
  const b = [];
  b.push(`☕ at mi ${c.shopAtMi.toFixed(1)} (${Math.round(c.shopFraction * 100)}%)` +
    (c.shopEta ? ` · ETA ~${c.shopEta}${c.etaInWindow ? '' : ' ⏰ outside 8:00–8:35'}` : ''));
  if (c.effort != null) b.push(`${peppers(c)} difficulty ${c.effort}`);
  if (c.elevFt >= 1000) b.push(`⛰️ Jaime's "super flat" special`);
  b.push(`${Math.round(c.familiarity * 100)}% familiar roads`);
  if (c.arterialMi != null) b.push(`arterials: ${c.arterialMi} mi · ${c.arterialCrossings} crossing(s)`);
  if (c.base) b.push(`based on "${c.base}"${c.reversed ? ' (reversed)' : ''}, splice ${c.spliceMi} mi${config.canCurate ? ` <button class="curate-btn" onclick="event.stopPropagation();excludeBase('${c.baseId}')">🚷 not a coffee route</button>` : ''}`);
  if (!c.safe) b.push(`🚫 ${c.problems.join('; ')}`);
  if ((c.warnings || []).length) b.push(`⚠ ${c.warnings.join('; ')}`);
  return b;
}

function render() {
  if (!map.hasLayer(routeLayer)) map.addLayer(routeLayer);
  routeLayer.clearLayers();
  watchLayer.clearLayers();

  const shop = current.shopGeo;
  let bounds = null;

  current.candidates.forEach((c, i) => {
    // rejected loops stay off the map unless explicitly selected from the list
    if (!c.safe && i !== selectedIdx) return;
    const latlngs = c.geometry.map(p => [p[1], p[0]]);
    const line = L.polyline(latlngs, {
      color: c.safe ? CAND_COLORS[i % CAND_COLORS.length] : '#c0392b',
      weight: i === selectedIdx ? 5 : 3,
      opacity: i === selectedIdx ? 0.9 : 0.5,
      dashArray: c.safe ? null : '7 9'
    }).bindTooltip(`${c.name}: ${c.miles.toFixed(1)} mi, ${Math.round(c.elevFt)} ft${c.safe ? '' : ' — FAILS SAFETY SCREEN'}`);
    line.on('click', e => {
      if (i !== selectedIdx) { selectedIdx = i; clearEditAnchors(); render(); }
    });
    routeLayer.addLayer(line);
    if (i === selectedIdx) {
      bounds = line.getBounds();
      drawArrows(c.geometry, routeLayer);
    }
  });

  // Fat invisible hit-line over the SELECTED route: forgiving click target for
  // drag-to-edit, snapped to the route. Created last + kept on top so overlap
  // with other candidates/proven overlays never steals the click.
  const selGeom = current.candidates[selectedIdx].geometry;
  hitLine = L.polyline(selGeom.map(p => [p[1], p[0]]), { weight: 25, opacity: 0.01, color: '#000' });
  hitLine.on('click', e => {
    let best = Infinity, snap = e.latlng;
    for (const p of selGeom) {
      const d = map.distance(e.latlng, [p[1], p[0]]);
      if (d < best) { best = d; snap = L.latLng(p[1], p[0]); }
    }
    spawnDragAnchor(snap);
  });
  routeLayer.addLayer(hitLine);
  hitLine.bringToFront();

  const sel = current.candidates[selectedIdx];
  drawAnnotations(sel);

  L.marker([shop.lat, shop.lon]).bindTooltip(`☕ ${shop.display.split(',')[0]}`, { permanent: true, direction: 'top' }).addTo(routeLayer);
  if (bounds) map.fitBounds(bounds.pad(0.08));

  $('stats').classList.remove('hidden');
  $('cand-header').textContent = current.mode === 'proven'
    ? '⭐ Adapted proven routes (shop spliced into the loop)'
    : 'Generated loops (no proven route near this shop)';
  const list = $('candidates');
  list.innerHTML = '';
  current.candidates.forEach((c, i) => {
    const div = document.createElement('div');
    div.className = 'cand' + (i === selectedIdx ? ' selected' : '') + (c.safe ? '' : ' unsafe');
    div.innerHTML =
      `<div class="cand-top"><span class="swatch" style="background:${c.safe ? CAND_COLORS[i % CAND_COLORS.length] : '#868e96'}"></span>` +
      `<span class="cand-name">${c.name}</span>` +
      `<span class="cand-stats">${c.miles.toFixed(1)} mi · ${Math.round(c.elevFt)} ft ${peppers(c)} ${c.withinEffort && c.safe ? '✔' : c.safe ? '⚠' : '🚫'}</span></div>` +
      `<div class="cand-badges">${candBadges(c).join(' · ')}</div>`;
    div.addEventListener('click', () => { if (i !== selectedIdx) clearEditAnchors(); selectedIdx = i; render(); });
    list.appendChild(div);
  });

  const env = current.envelope;
  const note = $('envelope-note');
  const okShape = sel.shopFraction >= (current.minShopFraction || 0.5);
  if (sel.safe && sel.withinEffort && okShape) {
    note.className = 'ok';
    note.textContent = `✔ Loop starts & ends at ${current.start.name}; coffee at ${Math.round(sel.shopFraction * 100)}% of the ride. Difficulty ${sel.effort} in the lines (${env.effortMin}–${env.effortMax}, where effort = mi + ft/100 — trade distance for climbing freely).`;
  } else {
    note.className = 'warn';
    const why = [];
    if (!sel.safe) why.push(sel.problems.join('; '));
    if (!sel.withinEffort) why.push(`difficulty ${sel.effort} vs lines ${env.effortMin}–${env.effortMax} (${sel.miles.toFixed(1)} mi + ${Math.round(sel.elevFt)} ft)`);
    if (!okShape) why.push(`coffee too early (${Math.round(sel.shopFraction * 100)}%)`);
    note.textContent = `⚠ ${why.join(' · ')}`;
  }
}

// ---------------------------------------------------------------------------
// Snapshot history: the first generated map is snapshot 0; every edit (crossing
// exclusion / re-route) pushes a save point you can step back and forward to.
// ---------------------------------------------------------------------------
let history = [], histIdx = -1;
function snapshot(label) {
  history = history.slice(0, histIdx + 1);
  history.push({ label, state: structuredClone({ current, avoidPoints, selectedIdx }) });
  histIdx = history.length - 1;
  updateHistUI();
}
function restoreSnapshot(i) {
  if (i < 0 || i >= history.length) return;
  histIdx = i;
  const s = structuredClone(history[i].state);
  current = s.current;
  avoidPoints = s.avoidPoints;
  selectedIdx = s.selectedIdx;
  clearEditAnchors(); // anchors reference the pre-restore geometry
  render();
  updateHistUI();
  setStatus(`Restored: ${history[i].label} (${i + 1}/${history.length})`);
}
function updateHistUI() {
  $('undo').disabled = histIdx <= 0;
  $('redo').disabled = histIdx >= history.length - 1;
  $('hist-label').textContent = history.length ? `${histIdx + 1}/${history.length} · ${history[histIdx].label}` : '';
}
document.addEventListener('DOMContentLoaded', () => {
  $('undo').addEventListener('click', () => restoreSnapshot(histIdx - 1));
  $('redo').addEventListener('click', () => restoreSnapshot(histIdx + 1));
});
document.addEventListener('keydown', e => {
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT' || e.target.tagName === 'TEXTAREA') return;
  if (e.ctrlKey && e.key === 'z') { e.preventDefault(); restoreSnapshot(histIdx - 1); }
  if (e.ctrlKey && e.key === 'y') { e.preventDefault(); restoreSnapshot(histIdx + 1); }
});

// Drag-to-edit: click the selected route to drop an anchor, drag it where you
// want the route to go, release to reroute through it. Anchors persist:
// re-drag to adjust, right-click (or popup button) to delete the point.
async function applyEdit(url, okLabel) {
  const sel = current.candidates[selectedIdx];
  const res = await fetch(url);
  if (!res.ok) throw new Error((await res.json()).error || 'reroute failed');
  const result = await res.json();
  current.candidates[selectedIdx] = { ...sel, ...result };
  render();
  snapshot(okLabel);
  setStatus(`${okLabel} — now ${result.miles.toFixed(1)} mi, ☕ ETA ~${result.shopEta}.`);
  return result;
}

function baseEditParams() {
  return {
    token: current.candidates[selectedIdx].token,
    shoplat: current.shopGeo.lat, shoplon: current.shopGeo.lon,
    profile: $('profile').value
  };
}

function spawnDragAnchor(latlng) {
  const m = L.marker(latlng, { draggable: true, icon: emojiIcon('📍', 26) })
    .bindTooltip('Drag me to reroute through a new point', { permanent: true, direction: 'top' });
  m._pos = { lat: latlng.lat, lon: latlng.lng }; // last position ON the route
  m._fresh = true;
  m.on('dragstart', () => { if (m.isTooltipOpen && m.getTooltip()) m.unbindTooltip(); });
  m.on('dragend', async () => {
    const to = m.getLatLng();
    if (map.distance(L.latLng(m._pos.lat, m._pos.lon), to) < 20) { m.setLatLng([m._pos.lat, m._pos.lon]); return; }
    setStatus('Rerouting through dragged point…');
    try {
      const params = new URLSearchParams({
        ...baseEditParams(),
        fromlat: m._pos.lat, fromlon: m._pos.lon,
        tolat: to.lat, tolon: to.lng
      });
      await applyEdit(`/api/dragvia?${params}`, 'Rerouted through your point');
      m._pos = { lat: to.lat, lon: to.lng };
      m._fresh = false;
      m.setIcon(emojiIcon('🔘', 13)); // applied pins shrink - less map clutter
    } catch (e) {
      m.setLatLng([m._pos.lat, m._pos.lon]); // snap back on failure
      setStatus(e.message, true);
    }
  });
  const removeAnchor = async () => {
    editLayer.removeLayer(m); // the marker always goes away immediately
    if (m._fresh) return;     // never applied - nothing to reroute
    setStatus('Removing point and rerouting…');
    try {
      const params = new URLSearchParams({ ...baseEditParams(), lat: m._pos.lat, lon: m._pos.lon });
      await applyEdit(`/api/dropvia?${params}`, 'Point removed');
    } catch (e) {
      // route no longer passes there = nothing to undo anyway
      setStatus('Point removed (route already bypasses it: ' + e.message + ')');
    }
  };
  m.on('contextmenu', removeAnchor);
  m.bindPopup(() => {
    const btn = document.createElement('button');
    btn.className = 'avoid-btn';
    btn.textContent = '🗑 Remove this point';
    btn.addEventListener('click', () => { map.closePopup(); removeAnchor(); });
    return btn;
  });
  editLayer.addLayer(m);
}

function clearEditAnchors() { editLayer.clearLayers(); }

// Curation: permanently mark a base route as not-a-coffee-route, then re-plan
window.excludeBase = async function (id) {
  if (!id) return;
  try {
    const res = await fetch('/api/curate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, status: 'excluded' }) });
    const r = await res.json();
    setStatus(`"${r.name}" marked not-a-coffee-route — re-planning…`);
    generate();
  } catch (e) { setStatus('curation failed: ' + e.message, true); }
};

// "X out" a crossing: accumulate exclusions and re-route the selected
// candidate around them (server patches the geometry with nogo circles)
let avoidPoints = [];
window.avoidCrossing = async function (lat, lon) {
  if (!current) return;
  map.closePopup();
  avoidPoints.push({ lat, lon });
  const sel = current.candidates[selectedIdx];
  setStatus('Re-routing around excluded crossing…');
  try {
    const params = new URLSearchParams({
      token: sel.token,
      shoplat: current.shopGeo.lat, shoplon: current.shopGeo.lon,
      profile: $('profile').value,
      avoid: avoidPoints.map(p => `${p.lon},${p.lat}`).join('|')
    });
    const res = await fetch(`/api/refactor?${params}`);
    if (!res.ok) throw new Error((await res.json()).error || 'refactor failed');
    const result = await res.json();
    current.candidates[selectedIdx] = { ...sel, ...result };
    render();
    snapshot(`avoided crossing (${lat.toFixed(3)}, ${lon.toFixed(3)})`);
    const gone = !result.crossings.some(x => Math.abs(x.lat - lat) < 0.002 && Math.abs(x.lon - lon) < 0.002);
    setStatus(gone ? 'Re-routed — crossing avoided.' : 'Re-routed, but the route still needs a crossing near there — check the new position.');
  } catch (e) { setStatus(e.message, true); }
};

async function loadProven(shop) {
  provenLayer.clearLayers();
  const res = await fetch(`/api/nearby?lat=${shop.lat}&lon=${shop.lon}&start=${$('start').value}&maxMi=1.2`);
  const hits = await res.json();
  const panel = $('proven'), list = $('proven-list');
  list.innerHTML = '';
  const old = document.getElementById('proven-actions');
  if (old) old.remove();
  panel.classList.remove('hidden');
  if (!hits.length) {
    list.innerHTML = '<div class="hint" style="padding:4px 0">No proven route passes within 1.2 mi — generated loops are the fallback.</div>';
    return;
  }
  for (const h of hits) {
    const div = document.createElement('div');
    div.className = 'cand proven-item';
    div.innerHTML = `<div class="cand-top"><span class="swatch" style="background:#9c36b5"></span>` +
      `<span class="cand-name">${h.name}${h.matchesStart ? ' 🏁' : ''}</span>` +
      `<span class="cand-stats">${h.miles} mi · ${h.elevFt} ft ${h.withinEnvelope ? '✔' : ''}</span></div>` +
      `<div class="cand-badges">passes ${h.distToShopMi} mi from shop${h.effectiveMi > h.distToShopMi ? ` · ⚠ effectively ${h.effectiveMi} mi (river/expressway between)` : ''}${h.startKey ? ' · starts near ' + h.startKey : ''}</div>`;
    div.addEventListener('click', () => showProven(h));
    list.appendChild(div);
  }
}

async function showProven(h) {
  provenLayer.clearLayers();
  const res = await fetch(`/api/library/${h.id}`);
  const r = await res.json();
  const line = L.polyline(r.coords.map(c => [c[1], c[0]]), { color: '#9c36b5', weight: 5, opacity: 0.9, dashArray: '1 7' })
    .bindTooltip(`⭐ ${r.name}: ${r.miles.toFixed(1)} mi, ${Math.round(r.elevFt)} ft`);
  provenLayer.addLayer(line);
  if (hitLine) hitLine.bringToFront(); // keep drag-to-edit clicks on top
  map.fitBounds(line.getBounds().pad(0.08));

  const old = document.getElementById('proven-actions');
  if (old) old.remove();
  const wrap = document.createElement('div');
  wrap.id = 'proven-actions';

  const adaptBtn = document.createElement('button');
  adaptBtn.textContent = `🔧 Adapt "${h.name}" to this shop`;
  adaptBtn.addEventListener('click', () => adaptProven(h));
  wrap.appendChild(adaptBtn);

  const dl = document.createElement('button');
  dl.textContent = `⬇ Original GPX`;
  dl.className = 'secondary';
  dl.addEventListener('click', () => { window.location = `/api/library/${h.id}/gpx`; });
  wrap.appendChild(dl);

  $('proven-list').after(wrap);
}

async function adaptProven(h) {
  setStatus(`Splicing ${currentShopName.split(',')[0]} into "${h.name}"…`);
  try {
    const params = new URLSearchParams({
      routeId: h.id, lat: current.shopGeo.lat, lon: current.shopGeo.lon, profile: $('profile').value
    });
    const res = await fetch(`/api/adapt?${params}`);
    if (!res.ok) throw new Error((await res.json()).error || 'adapt failed');
    adapted = await res.json();

    // adapted route replaces the generated loops on screen - no ambiguity
    map.removeLayer(routeLayer);
    provenLayer.clearLayers();
    const line = L.polyline(adapted.geometry.map(c => [c[1], c[0]]), { color: '#9c36b5', weight: 5, opacity: 0.95 })
      .bindTooltip(`🔧 ${adapted.name}: ${adapted.miles.toFixed(1)} mi, ${Math.round(adapted.elevFt)} ft`);
    provenLayer.addLayer(line);
    drawArrows(adapted.geometry, provenLayer);
    L.marker([current.shopGeo.lat, current.shopGeo.lon], { icon: emojiIcon('☕', 24) }).addTo(provenLayer);
    drawAnnotations(adapted);
    map.fitBounds(line.getBounds().pad(0.08));

    const wrap = document.getElementById('proven-actions');
    wrap.innerHTML = '';
    const info = document.createElement('div');
    info.className = 'cand-badges';
    info.style.padding = '6px 2px';
    info.textContent = `${adapted.miles.toFixed(1)} mi · ${Math.round(adapted.elevFt)} ft · ☕ at mi ${adapted.shopAtMi.toFixed(1)} (${Math.round(adapted.shopFraction * 100)}%) · splice adds ${adapted.spliceMi} mi` +
      (adapted.safe ? '' : ` · 🚫 ${adapted.problems.join('; ')}`) +
      ((adapted.warnings || []).length ? ` · ⚠ ${adapted.warnings.join('; ')}` : '');
    wrap.appendChild(info);
    const dl = document.createElement('button');
    dl.textContent = `⬇ Download adapted GPX`;
    dl.addEventListener('click', () => {
      const name = `ACR ${currentShopName.split(',')[0]} (from ${adapted.base})`;
      window.location = `/api/gpx?token=${adapted.token}&name=${encodeURIComponent(name)}`;
    });
    wrap.appendChild(dl);
    const back = document.createElement('button');
    back.textContent = '← Back to generated loops';
    back.className = 'secondary';
    back.addEventListener('click', () => {
      adapted = null;
      provenLayer.clearLayers();
      map.addLayer(routeLayer);
      wrap.remove();
      render();
    });
    wrap.appendChild(back);
    setStatus(`Adapted "${adapted.base}" — generated loops hidden; review the splice.`);
  } catch (e) { setStatus(e.message, true); }
}

$('extend').addEventListener('click', async () => {
  if (!current) return;
  const sel = current.candidates[selectedIdx];
  setStatus('Extending route (~2 mi bulge through familiar streets)…');
  try {
    const params = new URLSearchParams({
      token: sel.token,
      shoplat: current.shopGeo.lat, shoplon: current.shopGeo.lon,
      profile: $('profile').value, addMiles: 2
    });
    const res = await fetch(`/api/extend?${params}`);
    if (!res.ok) throw new Error((await res.json()).error || 'extend failed');
    const result = await res.json();
    const gained = (result.miles - sel.miles).toFixed(1);
    current.candidates[selectedIdx] = { ...sel, ...result };
    render();
    snapshot(`extended +${gained} mi`);
    setStatus(`Extended by ${gained} mi — now ${result.miles.toFixed(1)} mi, ☕ ETA ~${result.shopEta}.`);
  } catch (e) { setStatus(e.message, true); }
});

$('download').addEventListener('click', () => {
  if (!current) return;
  const sel = current.candidates[selectedIdx];
  const name = `ACR ${new Date().toISOString().slice(0, 10)} ${currentShopName.split(',')[0]} (${sel.name})`;
  window.location = `/api/gpx?token=${sel.token}&name=${encodeURIComponent(name)}`;
});

init();
