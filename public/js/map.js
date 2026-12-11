// Leaflet map: basemaps, route drawing, annotations, legend, edit handles.
import { el, bearingDeg, cumulativeMiles } from './util.js';
import { api } from './api.js';

// Routes use cool colors; red/orange are reserved for problems (blocked
// routes, closures) so a closure never reads as part of the route.
export const ROUTE_COLORS = ['#1c64d6', '#7048e8', '#0b8a8a', '#c2255c', '#5c7cfa'];
const BLOCKED_COLOR = '#c92a2a';
// Roads the club has ridden: coffee brown, kept apart from the route colors.
// Each ride is drawn faintly, so streets many rides share come out darker.
const RIDDEN_COLOR = '#7a5a2b';

let map, layers, lotsVisible = false;
const toggles = {
  intersections: true,
  crossings: true,
  regroups: true,
  closures: true,
  starts: true,
  ridden: false
};
let riddenLoad = null; // the ridden-roads geometry, fetched the first time it's shown

export function initMap() {
  map = L.map('map', { zoomControl: false }).setView([30.2672, -97.7431], 13);
  L.control.zoom({ position: 'topright' }).addTo(map);

  const osm = L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    attribution: '&copy; OpenStreetMap contributors', maxZoom: 19
  }).addTo(map);
  const sat = () => L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', {
    attribution: 'Imagery &copy; Esri', maxZoom: 19
  });
  const labels = L.tileLayer('https://{s}.basemaps.cartocdn.com/light_only_labels/{z}/{x}/{y}{r}.png', {
    attribution: '&copy; CARTO', maxZoom: 19
  });
  L.control.layers({ 'Streets': osm, 'Satellite': sat(), 'Hybrid': L.layerGroup([sat(), labels]) },
    null, { position: 'topright' }).addTo(map);
  L.control.scale({ imperial: true, metric: false, position: 'bottomright' }).addTo(map);

  // under the routes (overlayPane is 400) but above the tiles
  map.createPane('ridden').style.zIndex = 350;
  layers = {
    ridden: L.layerGroup(),
    starts: L.layerGroup().addTo(map),
    closures: L.layerGroup().addTo(map),
    routes: L.layerGroup().addTo(map),
    preview: L.layerGroup().addTo(map),
    intersections: L.layerGroup().addTo(map),
    crossings: L.layerGroup().addTo(map),
    regroups: L.layerGroup().addTo(map),
    lots: L.layerGroup(), // candidate parking lots: only when zoomed in
    flash: L.layerGroup().addTo(map),
    handles: L.layerGroup().addTo(map),
    cursor: L.layerGroup().addTo(map)
  };
  map.on('zoomend', syncLots);
  addLegend();
  return map;
}

export const getMap = () => map;

// ---------------------------------------------------------------------------
// Icons (CSS-drawn so they stay small and consistent across platforms)
// ---------------------------------------------------------------------------
const icon = (cls, html = '', size = 14) => L.divIcon({
  className: `mk ${cls}`, html, iconSize: [size, size], iconAnchor: [size / 2, size / 2]
});
const ICONS = {
  signal: () => icon('mk-signal', '', 11),
  stop: () => icon('mk-stop', '', 11),
  crossingKnown: () => icon('mk-crossing', 'HWY', 26),
  crossingNew: () => icon('mk-crossing mk-crossing-new', 'HWY', 26),
  regroup: curated => icon(`mk-regroup${curated ? ' mk-regroup-curated' : ''}`, 'P', curated ? 20 : 15),
  closure: full => icon(`mk-closure${full ? ' mk-closure-full' : ''}`, '<span>!</span>', 20),
  coffee: () => icon('mk-coffee', '☕', 30),
  handle: () => icon('mk-handle', '', 16),
  handleNew: () => icon('mk-handle mk-handle-new', '', 22)
};

// ---------------------------------------------------------------------------
// Start locations
// ---------------------------------------------------------------------------
export function drawStarts(starts, selectedKey) {
  layers.starts.clearLayers();
  for (const s of starts) {
    const selected = s.key === selectedKey;
    const m = L.marker([s.lat, s.lon], {
      icon: L.divIcon({
        className: `mk mk-start${selected ? ' mk-start-selected' : ''}`,
        html: selected ? `<span>Start · ${s.name}</span>` : '',
        iconSize: selected ? null : [12, 12],
        iconAnchor: selected ? [0, 12] : [6, 6]
      }),
      zIndexOffset: selected ? 500 : 0,
      keyboard: false
    }).bindTooltip(`${s.name}${s.verified ? '' : ' (location not confirmed)'}`);
    layers.starts.addLayer(m);
  }
}

// ---------------------------------------------------------------------------
// Candidate routes
// ---------------------------------------------------------------------------
export function routeColor(c, i) {
  return c.safe === false ? BLOCKED_COLOR : ROUTE_COLORS[i % ROUTE_COLORS.length];
}

export function drawRoutes(candidates, selectedIdx, shop, { onSelect, onRouteClick, fit = true }) {
  layers.routes.clearLayers();
  if (!candidates || !candidates.length) return;

  // unselected first (underneath), selected last (on top)
  const order = candidates.map((c, i) => i).filter(i => i !== selectedIdx).concat([selectedIdx]);
  let selectedBounds = null;
  for (const i of order) {
    const c = candidates[i];
    const selected = i === selectedIdx;
    // blocked alternatives stay off the map unless selected - less to untangle
    if (!selected && c.safe === false) continue;
    const latlngs = c.geometry.map(p => [p[1], p[0]]);
    const color = routeColor(c, i);
    if (selected) {
      layers.routes.addLayer(L.polyline(latlngs, { color: '#fff', weight: 10, opacity: 0.9, interactive: false }));
    }
    const line = L.polyline(latlngs, {
      color, weight: selected ? 5.5 : 3.5, opacity: selected ? 1 : 0.5,
      dashArray: c.safe === false ? '8 8' : null
    });
    if (!selected) line.on('click', () => onSelect(i));
    layers.routes.addLayer(line);
    if (selected) {
      selectedBounds = line.getBounds();
      drawArrows(c.geometry, color);
      // fat invisible hit line on top: forgiving click target for editing
      const hit = L.polyline(latlngs, { weight: 24, opacity: 0.001, color: '#000', className: 'route-hit' });
      hit.on('click', e => onRouteClick(snapToGeometry(e.latlng, c.geometry)));
      hit.bindTooltip('Click to add an edit handle', { sticky: true, direction: 'top', opacity: 0.85 });
      layers.routes.addLayer(hit);
    }
  }
  if (shop) {
    layers.routes.addLayer(L.marker([shop.lat, shop.lon], { icon: ICONS.coffee(), zIndexOffset: 1000 })
      .bindTooltip(shop.label || 'Coffee', { permanent: true, direction: 'top', offset: [0, -14], className: 'shop-label' }));
  }
  if (fit && selectedBounds) map.fitBounds(selectedBounds.pad(0.06), { paddingTopLeft: [0, 10] });
}

function snapToGeometry(latlng, geom) {
  let best = Infinity, snap = latlng;
  for (const p of geom) {
    const d = map.distance(latlng, [p[1], p[0]]);
    if (d < best) { best = d; snap = L.latLng(p[1], p[0]); }
  }
  return snap;
}

function drawArrows(geom, color) {
  const cum = cumulativeMiles(geom);
  let next = 0.6;
  for (let i = 1; i < geom.length; i++) {
    if (cum[i] < next) continue;
    next = cum[i] + 0.9;
    const deg = bearingDeg(geom[i - 1], geom[i]);
    layers.routes.addLayer(L.marker([geom[i][1], geom[i][0]], {
      interactive: false, keyboard: false,
      icon: L.divIcon({
        className: 'mk mk-arrow',
        html: `<svg viewBox="0 0 16 16" style="transform:rotate(${deg.toFixed(0)}deg)"><path d="M3 11 L8 4 L13 11" fill="none" stroke="${color}" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
        iconSize: [16, 16], iconAnchor: [8, 8]
      })
    }));
  }
}

// ---------------------------------------------------------------------------
// Annotations for the selected route
// ---------------------------------------------------------------------------
export function drawAnnotations(c, { onAvoidCrossing }) {
  for (const k of ['intersections', 'crossings', 'regroups', 'lots']) layers[k].clearLayers();
  if (!c) return;

  for (const w of c.watch || []) {
    const isSignal = w.control === 'signal';
    layers.intersections.addLayer(L.marker([w.lat, w.lon], { icon: isSignal ? ICONS.signal() : ICONS.stop(), keyboard: false })
      .bindTooltip(isSignal ? 'Traffic signal — regroup at the light, don\'t split the group'
        : 'Stop sign — blockers stop traffic, group rolls through together'));
  }

  for (const x of c.crossings || []) {
    const body = el('div', { class: 'popup' },
      el('strong', { text: x.familiar ? 'Highway crossing (proven)' : 'Highway crossing (not proven)' }),
      el('p', {
        text: x.familiar
          ? `The club has crossed here on ${x.usedByCount} proven ride${x.usedByCount === 1 ? '' : 's'}: ${(x.usedBy || []).join(', ')}${x.usedByCount > (x.usedBy || []).length ? ', …' : ''}.`
          : 'No proven ride crosses the highway here. Check that this is a bridge or underpass the group can use.'
      }),
      el('button', { class: 'btn btn-danger btn-sm', text: 'Avoid this crossing and re-route', onclick: () => { map.closePopup(); onAvoidCrossing(x); } })
    );
    layers.crossings.addLayer(L.marker([x.lat, x.lon], { icon: x.familiar ? ICONS.crossingKnown() : ICONS.crossingNew(), zIndexOffset: 300 })
      .bindTooltip(x.familiar ? 'Highway crossing — proven' : 'Highway crossing — NOT proven')
      .bindPopup(body, { maxWidth: 280 }));
  }

  for (const r of c.regroups || []) {
    const target = r.curated ? layers.regroups : layers.lots;
    target.addLayer(L.marker([r.lat, r.lon], { icon: ICONS.regroup(r.curated), keyboard: false })
      .bindTooltip(r.curated ? `Regroup spot: ${r.name}` : 'Possible regroup spot (parking lot next to the route)'));
  }
  syncLots();
}

// Candidate lots are numerous; show them only once zoomed in to a few blocks
function syncLots() {
  const want = toggles.regroups && map.getZoom() >= 15;
  if (want && !lotsVisible) { map.addLayer(layers.lots); lotsVisible = true; }
  if (!want && lotsVisible) { map.removeLayer(layers.lots); lotsVisible = false; }
}

// ---------------------------------------------------------------------------
// Construction & closures
// ---------------------------------------------------------------------------
export function drawClosures(closures, { onRouteIds = new Set() } = {}) {
  layers.closures.clearLayers();
  for (const z of closures || []) {
    const onRoute = onRouteIds.has(z.id);
    const full = z.impact === 'full';
    const body = el('div', { class: 'popup' },
      el('strong', { text: z.title || 'Construction' }),
      z.where ? el('p', { class: 'muted', text: z.where }) : null,
      z.detail ? el('p', { text: z.detail }) : null,
      el('p', { class: 'muted', text: [z.dates, z.source].filter(Boolean).join(' · ') }),
      z.url ? el('a', { href: z.url, target: '_blank', rel: 'noopener', text: 'Source' }) : null
    );
    // Visual weight matches the checklist: only a single-day street event or a
    // short-term full closure gets bold red/black "barricade" stripes and a
    // marker. Lane work, long-running permits and multi-day event permits are
    // a thin dashed orange line - present, but not shouting.
    const major = (z.impact === 'event' && z.spanHours != null && z.spanHours <= 26) ||
      (full && z.spanDays != null && z.spanDays <= 90);
    const g = z.geometry;
    let layer = null;
    if (g && (g.type === 'LineString' || g.type === 'MultiLineString' || g.type === 'Polygon' || g.type === 'MultiPolygon')) {
      layer = major
        ? L.layerGroup([
          L.geoJSON(g, { style: () => ({ color: '#212529', weight: 7, opacity: 0.85, fillOpacity: 0 }) }),
          L.geoJSON(g, { style: () => ({ color: '#e03131', weight: 4, opacity: 1, dashArray: '8 8', fillOpacity: 0.08 }) })
        ])
        : L.geoJSON(g, { style: () => ({ color: '#f08c00', weight: 3, opacity: 0.8, dashArray: '3 6', fillOpacity: 0 }) });
      layer.eachLayer(l => l.bindPopup && l.bindPopup(body, { maxWidth: 300 }));
      layers.closures.addLayer(layer);
    }
    // markers only for the closures worth a look
    const pt = (z.points && z.points[0]) || null;
    if (pt && major) {
      layers.closures.addLayer(L.marker([pt.lat, pt.lon], { icon: ICONS.closure(major), zIndexOffset: major ? 400 : 100 })
        .bindTooltip(z.title || 'Construction').bindPopup(body, { maxWidth: 300 }));
    }
  }
}

// ---------------------------------------------------------------------------
// Library preview (a proven route shown as-is, before using it)
// ---------------------------------------------------------------------------
export function drawPreview(route) {
  layers.preview.clearLayers();
  if (!route) return;
  const line = L.polyline(route.coords.map(c => [c[1], c[0]]), { color: '#7048e8', weight: 4, opacity: 0.9, dashArray: '2 8', lineCap: 'round' })
    .bindTooltip(`${route.name} (original)`, { sticky: true });
  layers.preview.addLayer(line);
  map.fitBounds(line.getBounds().pad(0.06));
}
export const clearPreview = () => layers.preview.clearLayers();

// ---------------------------------------------------------------------------
// Highlighting a spot (from the checklist) and the elevation-profile cursor
// ---------------------------------------------------------------------------
export function flashPoints(points) {
  layers.flash.clearLayers();
  if (!points || !points.length) return;
  for (const p of points.slice(0, 40)) {
    layers.flash.addLayer(L.circleMarker([p.lat, p.lon], { radius: 14, color: '#fa5252', weight: 3, fillOpacity: 0.12, className: 'flash' }));
  }
  const b = L.latLngBounds(points.map(p => [p.lat, p.lon]));
  if (points.length === 1) map.setView(b.getCenter(), Math.max(map.getZoom(), 16));
  else map.fitBounds(b.pad(0.4), { maxZoom: 17 });
  setTimeout(() => layers.flash.clearLayers(), 4000);
}

export function setCursor(latlng) {
  layers.cursor.clearLayers();
  if (latlng) layers.cursor.addLayer(L.circleMarker(latlng, { radius: 7, color: '#fff', weight: 3, fillColor: '#212529', fillOpacity: 1, interactive: false }));
}

// ---------------------------------------------------------------------------
// Edit handles (drag the route through a new point)
// ---------------------------------------------------------------------------
export function addHandle(latlng, { onMove, onRemove }) {
  const m = L.marker(latlng, { draggable: true, icon: ICONS.handleNew(), zIndexOffset: 2000, autoPan: true });
  m._pos = latlng;
  m._applied = false;
  m.bindTooltip('Drag me where the route should go', { permanent: true, direction: 'top', offset: [0, -10] });
  m.on('dragstart', () => m.unbindTooltip());
  m.on('dragend', async () => {
    const to = m.getLatLng();
    if (map.distance(m._pos, to) < 20) { m.setLatLng(m._pos); return; }
    const ok = await onMove(m._pos, to, m._applied);
    if (ok) { m._pos = to; m._applied = true; m.setIcon(ICONS.handle()); }
    else m.setLatLng(m._pos);
  });
  const remove = async () => {
    map.closePopup();
    layers.handles.removeLayer(m);
    if (m._applied) await onRemove(m._pos);
  };
  m.on('contextmenu', remove);
  m.bindPopup(() => el('button', { class: 'btn btn-danger btn-sm', text: 'Remove this point', onclick: remove }));
  layers.handles.addLayer(m);
  return m;
}
export const clearHandles = () => layers.handles.clearLayers();

// ---------------------------------------------------------------------------
// Demo helpers: a look-alike handle that never edits anything, legend control
// ---------------------------------------------------------------------------
// Animate a marker from where it is to `to` over `ms`, trailing a dashed line
// (the line is removed when the glide ends). Used by the demo to "drag" a handle.
export async function glideMarker(m, to, ms = 1400) {
  const from = m.getLatLng(), t0 = performance.now();
  const trail = L.polyline([from, from], { color: '#111', weight: 3, dashArray: '6 6', opacity: 0.8, interactive: false });
  layers.handles.addLayer(trail);
  await new Promise(done => {
    const step = now => {
      const k = Math.min(1, (now - t0) / ms), e = k < 0.5 ? 2 * k * k : 1 - (-2 * k + 2) ** 2 / 2;
      const p = L.latLng(from.lat + (to.lat - from.lat) * e, from.lng + (to.lng - from.lng) * e);
      m.setLatLng(p);
      trail.setLatLngs([from, p]);
      k < 1 ? requestAnimationFrame(step) : done();
    };
    requestAnimationFrame(step);
  });
  layers.handles.removeLayer(trail);
}

// Show a route's previous line faintly, fading out, so an edit reads as a change.
export function fadeOldLine(coords, ms = 3500) {
  const line = L.polyline(coords.map(c => [c[1], c[0]]), { color: '#868e96', weight: 6, opacity: 0.85, dashArray: '4 8', lineCap: 'round', interactive: false });
  layers.preview.addLayer(line);
  const t0 = performance.now();
  const step = now => {
    const k = Math.min(1, (now - t0) / ms);
    line.setStyle({ opacity: 0.85 * (1 - k * k) });
    k < 1 ? requestAnimationFrame(step) : layers.preview.removeLayer(line);
  };
  setTimeout(() => requestAnimationFrame(step), 600);
  return () => layers.preview.removeLayer(line);
}

// A look-alike handle that never edits anything (fallback when the demo finds
// no low-stakes spot to really drag)
export function demoHandle(latlng) {
  const m = L.marker(latlng, { icon: ICONS.handleNew(), zIndexOffset: 2000, interactive: false });
  layers.handles.addLayer(m);
  return {
    marker: m,
    glide: (to, ms) => glideMarker(m, to, ms),
    settle() { m.setIcon(ICONS.handle()); },
    remove() { layers.handles.removeLayer(m); }
  };
}
export function expandLegend(open = true) {
  const box = document.querySelector('.legend');
  if (!box) return;
  box.classList.toggle('collapsed', !open);
  const t = box.querySelector('.legend-title');
  if (t) t.setAttribute('aria-expanded', String(open));
}

// ---------------------------------------------------------------------------
// Legend with layer toggles
// ---------------------------------------------------------------------------
function addLegend() {
  const Legend = L.Control.extend({
    options: { position: 'bottomleft' },
    onAdd() {
      const row = (key, swatch, label, tip) => {
        const input = el('input', { type: 'checkbox', checked: toggles[key] ? true : null, 'data-key': key });
        input.addEventListener('change', () => setToggle(key, input.checked));
        return el('label', { class: 'legend-row', title: tip }, input, swatch, el('span', { text: label }));
      };
      const title = el('button', { class: 'legend-title', type: 'button', 'aria-expanded': 'true', text: 'On the map' });
      const box = el('div', { class: 'legend' },
        title,
        el('div', { class: 'legend-row legend-static' }, el('span', { class: 'lg lg-route' }), el('span', { text: 'Selected route (arrows show direction)' })),
        row('intersections', el('span', { class: 'lg lg-pair' }, el('span', { class: 'mk-signal lg-inline' }), el('span', { class: 'mk-stop lg-inline' })), 'Signals & stop signs', 'Intersections the blocking crew needs to manage'),
        row('crossings', el('span', { class: 'mk-crossing lg-inline lg-badge', text: 'HWY' }), 'Highway crossings', 'Where the route crosses a freeway or expressway'),
        row('regroups', el('span', { class: 'mk-regroup lg-inline lg-badge', text: 'P' }), 'Regroup spots', 'Named spots always; nearby parking lots when zoomed in'),
        row('closures', el('span', { class: 'mk-closure lg-inline lg-badge' }, el('span', { text: '!' })), 'Construction & closures', 'Closures and construction active on the ride date'),
        row('starts', el('span', { class: 'mk-start lg-inline lg-dot' }), 'Start locations', 'The club\'s usual meeting spots'),
        row('ridden', el('span', { class: 'lg lg-ridden' }), 'Where the club has ridden', 'Every proven coffee ride. Darker streets are ridden more often. Roads off these lines are new to the club.')
      );
      const setOpen = open => { box.classList.toggle('collapsed', !open); title.setAttribute('aria-expanded', String(open)); };
      title.addEventListener('click', () => setOpen(box.classList.contains('collapsed')));
      setOpen(window.innerWidth > 820); // small screens: keep the map clear
      L.DomEvent.disableClickPropagation(box);
      L.DomEvent.disableScrollPropagation(box);
      return box;
    }
  });
  new Legend().addTo(map);
}

// Show or hide the ridden-roads layer (also used by the demo). Resolves once
// the lines are drawn; the legend checkbox follows.
export async function showRidden(on) {
  toggles.ridden = on;
  const box = document.querySelector('.legend-row input[data-key="ridden"]');
  if (box) box.checked = on;
  if (!on) { map.removeLayer(layers.ridden); return; }
  map.addLayer(layers.ridden);
  if (!riddenLoad) {
    riddenLoad = api.ridden().then(data => {
      const renderer = L.canvas({ pane: 'ridden' });
      for (const line of data.lines) {
        layers.ridden.addLayer(L.polyline(line, { renderer, color: RIDDEN_COLOR, weight: 4, opacity: 0.28, interactive: false }));
      }
      return data;
    }).catch(e => { riddenLoad = null; throw e; });
  }
  return riddenLoad;
}
// Where most of the riding is: a few long rides reach far out (Round Rock,
// the Hill Country), so trim the outer 3% each way.
export function riddenBounds() {
  const lats = [], lons = [];
  layers.ridden.eachLayer(l => { for (const p of l.getLatLngs()) { lats.push(p.lat); lons.push(p.lng); } });
  if (!lats.length) return null;
  lats.sort((a, b) => a - b); lons.sort((a, b) => a - b);
  const q = (arr, f) => arr[Math.min(arr.length - 1, Math.floor(arr.length * f))];
  return L.latLngBounds([q(lats, 0.03), q(lons, 0.03)], [q(lats, 0.97), q(lons, 0.97)]);
}

function setToggle(key, on) {
  if (key === 'ridden') {
    showRidden(on).catch(e => {
      toggles.ridden = false;
      map.removeLayer(layers.ridden);
      const box = document.querySelector('.legend-row input[data-key="ridden"]');
      if (box) box.checked = false;
      document.dispatchEvent(new CustomEvent('acr-toast', { detail: `Couldn't load the club's rides: ${e.message}` }));
    });
    return;
  }
  toggles[key] = on;
  if (key === 'regroups') {
    on ? map.addLayer(layers.regroups) : map.removeLayer(layers.regroups);
    syncLots();
    return;
  }
  on ? map.addLayer(layers[key]) : map.removeLayer(layers[key]);
}
