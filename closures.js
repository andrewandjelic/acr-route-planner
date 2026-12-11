// Construction, closures and city notices for a ride date.
//
// Sources (all public, no API key):
//  - Roadway Work Zones (data.austintexas.gov, qyfh-gwei): right-of-way and
//    excavation permits from the city's AMANDA system. Covers Austin Energy,
//    Austin Water, city capital projects and private contractors. Hourly.
//    Dates are whole days; vehicle_impact is all-lanes-closed or
//    some-lanes-closed (the "all lanes" flag is known to be unreliable, so it
//    is a warning to verify, never a hard block).
//  - Street_Events_AMANDA (City ArcGIS): street closures for races, parades,
//    UT games. Times are stored as local wall-clock time in a UTC field.
//  - City news RSS: headlines only; matched against landmarks ACR rides use.
//
// TxDOT (MoPac, I-35, Ben White) needs a DriveTexas API key - not wired in.

const USER_AGENT = 'ACR-route-planner/0.2 (Austin Coffee Ride, local tool)';
const WZ_URL = 'https://data.austintexas.gov/resource/qyfh-gwei.geojson';
const EV_URL = 'https://services.arcgis.com/0L95CJ0VTaxqcmED/arcgis/rest/services/Street_Events_AMANDA/FeatureServer/0/query';
const RSS_URL = 'https://www.austintexas.gov/site/news/rss.xml';
const WZ_PAGE = 'https://data.austintexas.gov/Transportation-and-Mobility/Roadway-Work-Zones/qyfh-gwei';
const EV_PAGE = 'https://www.austintexas.gov/department/special-events';

// Central Austin - every start location and coffee shop the club uses
const BBOX = { s: 30.16, w: -97.86, n: 30.42, e: -97.62 };
// Ride window on the ride date (local time): roll-out 7:00, back by ~10:00
const RIDE_WINDOW = { fromHour: 6, toHour: 10 };

const CACHE_MS = 20 * 60 * 1000;
const cache = new Map();   // date -> { at, promise }
let newsCache = { at: 0, promise: null };

// --------------------------------------------------------------------------
// Geometry (self-contained; coords are [lon, lat])
// --------------------------------------------------------------------------
function haversineMi(lat1, lon1, lat2, lon2) {
  const R = 3958.8, p = Math.PI / 180;
  const a = Math.sin((lat2 - lat1) * p / 2) ** 2 +
    Math.cos(lat1 * p) * Math.cos(lat2 * p) * Math.sin((lon2 - lon1) * p / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}
function ptSegMi(plat, plon, alat, alon, blat, blon) {
  const kx = Math.cos(plat * Math.PI / 180) * 69.17, ky = 69.0;
  const px = plon * kx, py = plat * ky, ax = alon * kx, ay = alat * ky, bx = blon * kx, by = blat * ky;
  const dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy;
  let t = len2 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}
function bboxOf(lines, padDeg = 0) {
  let s = 90, w = 180, n = -90, e = -180;
  for (const line of lines) for (const [lon, lat] of line) {
    if (lat < s) s = lat; if (lat > n) n = lat; if (lon < w) w = lon; if (lon > e) e = lon;
  }
  return { s: s - padDeg, w: w - padDeg, n: n + padDeg, e: e + padDeg };
}
const boxesTouch = (a, b) => !(a.e < b.w || b.e < a.w || a.n < b.s || b.n < a.s);
function linesOf(geom) {
  if (!geom) return [];
  if (geom.type === 'LineString') return [geom.coordinates];
  if (geom.type === 'MultiLineString') return geom.coordinates;
  if (geom.type === 'Polygon') return geom.coordinates;
  if (geom.type === 'MultiPolygon') return geom.coordinates.flat();
  return [];
}
// Densify a polyline to points every ~stepMi so overlap can be measured
function densify(line, stepMi = 0.01) {
  const out = [];
  for (let i = 1; i < line.length; i++) {
    const [lon1, lat1] = line[i - 1], [lon2, lat2] = line[i];
    const n = Math.max(1, Math.ceil(haversineMi(lat1, lon1, lat2, lon2) / stepMi));
    for (let k = 0; k < n; k++) out.push([lon1 + (lon2 - lon1) * k / n, lat1 + (lat2 - lat1) * k / n]);
  }
  if (line.length) out.push(line[line.length - 1]);
  return out;
}

// --------------------------------------------------------------------------
// Fetching
// --------------------------------------------------------------------------
async function fetchJson(url, ms = 45000) {
  const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(ms) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

const titleCase = s => (s || '').toLowerCase().replace(/\b([a-z])/g, m => m.toUpperCase())
;
const fmtDay = iso => {
  const d = new Date(iso);
  return isNaN(d) ? '' : d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'America/Chicago' });
};
function agencyOf(name) {
  if (/(^|[\s/])AE[U]?\b|Austin Energy/i.test(name)) return 'Austin Energy';
  if (/(^|[\s/])AWU\b|Austin Water/i.test(name)) return 'Austin Water';
  if (/^CIP\b/i.test(name)) return 'City capital project';
  if (/^SBO\b/i.test(name)) return 'Street & Bridge Operations';
  return 'Right-of-way permit';
}

async function fetchWorkZones(date) {
  const poly = `POLYGON((${BBOX.w} ${BBOX.s},${BBOX.e} ${BBOX.s},${BBOX.e} ${BBOX.n},${BBOX.w} ${BBOX.n},${BBOX.w} ${BBOX.s}))`;
  const params = new URLSearchParams({
    $limit: '5000',
    $select: 'folderrsn,name,road_names,direction,vehicle_impact,start_date,end_date,geometry',
    $where: `start_date <= '${date}T23:59:59' AND end_date >= '${date}T00:00:00' AND intersects(geometry,'${poly}')`
  });
  const gj = await fetchJson(`${WZ_URL}?${params}`, 60000);
  // one feature per direction of travel - merge by permit
  const byPermit = new Map();
  for (const f of gj.features || []) {
    const p = f.properties || {};
    const key = p.folderrsn || p.name;
    if (!f.geometry) continue;
    if (!byPermit.has(key)) {
      const impact = p.vehicle_impact === 'all-lanes-closed' ? 'full' : 'partial';
      const name = (p.name || 'Work zone').replace(/\s+/g, ' ').trim();
      byPermit.set(key, {
        id: `wz-${key}`,
        source: 'City of Austin work zones',
        url: WZ_PAGE,
        kind: 'construction',
        impact,
        agency: agencyOf(name),
        title: impact === 'full' ? `Possible closure: ${titleCase(p.road_names) || 'work zone'}` : `Lane work: ${titleCase(p.road_names) || 'work zone'}`,
        where: [titleCase(p.road_names), p.direction].filter(Boolean).join(' · '),
        detail: name,
        dates: `${fmtDay(p.start_date)} – ${fmtDay(p.end_date)}`,
        start: p.start_date, end: p.end_date,
        lines: []
      });
    }
    byPermit.get(key).lines.push(...linesOf(f.geometry));
  }
  return [...byPermit.values()];
}

// Event times are local wall-clock values stored as if UTC.
function wallClockMs(date, hour) {
  const [y, m, d] = date.split('-').map(Number);
  return Date.UTC(y, m - 1, d, hour, 0, 0);
}
function fmtWall(ms) {
  const d = new Date(ms);
  const h = d.getUTCHours(), mi = d.getUTCMinutes();
  const t = `${((h + 11) % 12) + 1}:${String(mi).padStart(2, '0')} ${h < 12 ? 'am' : 'pm'}`;
  return `${d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })} ${t}`;
}

async function fetchEvents(date) {
  const from = wallClockMs(date, RIDE_WINDOW.fromHour), to = wallClockMs(date, RIDE_WINDOW.toHour);
  const params = new URLSearchParams({
    where: `END_DATE >= TIMESTAMP '${date} 00:00:00' AND START_DATE <= TIMESTAMP '${date} 23:59:59'`,
    outFields: 'OBJECTID,FOLDERNAME,FOLDERSTATUS,FOLDERDESCRIPTION,START_DATE,END_DATE,FOLDERWORKTYPE',
    geometry: `${BBOX.w},${BBOX.s},${BBOX.e},${BBOX.n}`,
    geometryType: 'esriGeometryEnvelope', inSR: '4326', spatialRel: 'esriSpatialRelIntersects',
    outSR: '4326', f: 'geojson'
  });
  const gj = await fetchJson(`${EV_URL}?${params}`);
  const out = [];
  for (const f of gj.features || []) {
    const p = f.properties || {};
    if (!f.geometry) continue;
    // only events whose closure overlaps the ride window that morning
    if (!(p.START_DATE <= to && p.END_DATE >= from)) continue;
    if (/NOTIFICATIONS\/MAP ONLY/i.test(p.FOLDERNAME || '')) continue;
    out.push({
      id: `ev-${p.OBJECTID}`,
      source: 'City of Austin special events',
      url: EV_PAGE,
      kind: 'event',
      impact: 'event',
      agency: 'Special event',
      title: `Street closed for event: ${(p.FOLDERNAME || 'special event').replace(/\s+/g, ' ').trim()}`,
      where: '',
      detail: (p.FOLDERDESCRIPTION || '').replace(/\s+/g, ' ').trim().slice(0, 280),
      dates: `${fmtWall(p.START_DATE)} – ${fmtWall(p.END_DATE)}`,
      start: p.START_DATE, end: p.END_DATE,
      lines: linesOf(f.geometry)
    });
  }
  return out;
}

// Closures active on a ride date. Never throws: failures come back in
// `errors` so the planner can say the check could not run.
function closuresForDate(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) return Promise.resolve({ date, items: [], errors: ['no ride date'] });
  const hit = cache.get(date);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.promise;
  const promise = (async () => {
    const errors = [];
    const [wz, ev] = await Promise.all([
      fetchWorkZones(date).catch(e => { errors.push(`work zones: ${e.message}`); return []; }),
      fetchEvents(date).catch(e => { errors.push(`street events: ${e.message}`); return []; })
    ]);
    const items = [...ev, ...wz];
    for (const it of items) it.box = bboxOf(it.lines, 0.0003);
    console.log(`Closures for ${date}: ${wz.length} work zones, ${ev.length} events${errors.length ? ` (errors: ${errors.join('; ')})` : ''}`);
    return { date, items, errors, fetchedAt: new Date().toISOString() };
  })();
  cache.set(date, { at: Date.now(), promise });
  // a failed fetch should be retried soon, not cached for 20 minutes
  promise.then(r => { if (r.errors.length) cache.set(date, { at: Date.now() - CACHE_MS + 60000, promise }); });
  return promise;
}

// --------------------------------------------------------------------------
// Matching closures to a route
// --------------------------------------------------------------------------
const NEAR_MI = 0.016;          // ~25 m: on the street the route uses
const ALONG_MIN_MI = 0.025;     // ~40 m of overlap = riding along it, not just crossing

function minDistToCoords(lat, lon, coords, box) {
  if (lat < box.s || lat > box.n || lon < box.w || lon > box.e) return Infinity;
  let best = Infinity;
  for (let i = 1; i < coords.length; i++) {
    const d = ptSegMi(lat, lon, coords[i - 1][1], coords[i - 1][0], coords[i][1], coords[i][0]);
    if (d < best) best = d;
  }
  return best;
}

// Returns the closures that touch the route, with overlap and where.
function closuresOnRoute(coords, data) {
  if (!data || !data.items || !coords || coords.length < 2) return [];
  const routeBox = bboxOf([coords], 0.0004);
  const out = [];
  for (const it of data.items) {
    if (!boxesTouch(routeBox, it.box)) continue;
    let alongMi = 0, touched = false;
    const touchPts = [];
    for (const line of it.lines) {
      const pts = densify(line, 0.01);
      for (const [lon, lat] of pts) {
        if (minDistToCoords(lat, lon, coords, routeBox) <= NEAR_MI) {
          alongMi += 0.01; touched = true;
          if (touchPts.length < 8) touchPts.push({ lat, lon });
        }
      }
    }
    if (!touched) continue;
    out.push({
      id: it.id, source: it.source, url: it.url, kind: it.kind, impact: it.impact, agency: it.agency,
      title: it.title, where: it.where, detail: it.detail, dates: it.dates,
      alongMi: +alongMi.toFixed(2), along: alongMi >= ALONG_MIN_MI,
      spanHours: it.kind === 'event' ? (it.end - it.start) / 3600000 : null,
      spanDays: it.kind === 'event' ? null : Math.round((new Date(it.end) - new Date(it.start)) / 86400000),
      points: touchPts,
      geometry: { type: 'MultiLineString', coordinates: it.lines }
    });
  }
  return out.sort((a, b) => b.alongMi - a.alongMi);
}

// Turn on-route closures into checklist items.
//
// Closures are FLAGS, never route changes and never a failing verdict: most
// permits only close lanes for part of the day, many run for a year or more,
// and a bike group can usually get past. The one thing worth a leader's look
// is a single-day street event (race, parade) during the ride window.
const LONG_RUNNING_DAYS = 90;
function closureChecks(onRoute, data, date) {
  const checks = [];
  const flag = (title, detail, zs, level = 'info') => checks.push({
    level, category: 'construction', title, detail,
    points: zs.flatMap(z => z.points.slice(0, 2)).slice(0, 12), closureIds: zs.map(z => z.id)
  });
  const list = zs => zs.slice(0, 4).map(z => `${z.where || z.title.replace(/^[^:]+:\s*/, '')} (${z.agency}, ${z.dates})`).join('; ') + (zs.length > 4 ? `; and ${zs.length - 4} more` : '');

  if (!data || data.errors.includes('no ride date')) {
    checks.push({ level: 'info', category: 'construction', title: 'Construction not checked', detail: 'Pick a ride date to flag possible closures on the route.' });
    return checks;
  }
  if (data.errors.length) {
    checks.push({
      level: 'info', category: 'construction', title: 'Some city closure data didn\'t load',
      detail: `(${data.errors.join('; ')}). Closures on this route may be missing from this list.`
    });
  }

  const events = onRoute.filter(z => z.kind === 'event');
  for (const z of events.filter(z => z.spanHours <= 26)) {
    flag(`Street event that morning: ${z.title.replace(/^Street closed for event:\s*/, '')}`,
      `${z.dates}. ${z.detail}`.trim(), [z], 'warn');
  }
  const multiDay = events.filter(z => z.spanHours > 26);
  if (multiDay.length) {
    flag(`Event permit on the route: ${multiDay.map(z => z.title.replace(/^Street closed for event:\s*/, '')).join(', ')}`,
      `Multi-day event (${multiDay.map(z => z.dates).join('; ')}). Closures are usually only at certain hours - check: ${multiDay[0].detail}`, multiDay);
  }

  const works = onRoute.filter(z => z.kind !== 'event' && (z.along || z.impact === 'full'));
  const current = works.filter(z => (z.spanDays ?? 0) <= LONG_RUNNING_DAYS);
  const longRunning = works.filter(z => (z.spanDays ?? 0) > LONG_RUNNING_DAYS);
  const currentFull = current.filter(z => z.impact === 'full');
  const currentLanes = current.filter(z => z.impact !== 'full');
  if (currentFull.length) {
    flag(`${currentFull.length} possible closure${currentFull.length > 1 ? 's' : ''} on the route`,
      `Short-term permits marked "all lanes closed" (the flag isn't always accurate, and bikes can often get by): ${list(currentFull)}.`, currentFull);
  }
  if (currentLanes.length) {
    flag(`${currentLanes.length} spot${currentLanes.length > 1 ? 's' : ''} with lane work`,
      `The group may squeeze into fewer lanes: ${list(currentLanes)}.`, currentLanes);
  }
  if (longRunning.length) {
    flag(`${longRunning.length} long-running work permit${longRunning.length > 1 ? 's' : ''} along the route`,
      `Permits open for months or years - often no active work on a given morning: ${list(longRunning)}.`, longRunning);
  }
  return checks;
}

// --------------------------------------------------------------------------
// City news: headlines that mention closures, matched to landmarks on routes
// --------------------------------------------------------------------------
const LANDMARKS = [
  { name: 'Longhorn Dam', words: /longhorn dam|wishbone/i, lat: 30.2505, lon: -97.7135 },
  { name: 'Pfluger Bridge', words: /pfluger/i, lat: 30.2657, lon: -97.7556 },
  { name: 'Congress Avenue Bridge', words: /congress (avenue|ave\.?) bridge|ann w\.? richards/i, lat: 30.2615, lon: -97.7451 },
  { name: 'Lamar Boulevard Bridge', words: /lamar (boulevard|blvd\.?) bridge/i, lat: 30.2652, lon: -97.7568 },
  { name: 'South First Street Bridge', words: /(south|s\.?) (1st|first) (street|st\.?) bridge/i, lat: 30.2614, lon: -97.7489 },
  { name: 'Holly Street', words: /holly (street|st\b)/i, lat: 30.2533, lon: -97.7231 },
  { name: 'Boardwalk', words: /boardwalk/i, lat: 30.2478, lon: -97.7262 },
  { name: 'Zilker Park', words: /zilker/i, lat: 30.2669, lon: -97.7729 },
  { name: 'Barton Springs Road', words: /barton springs (road|rd)/i, lat: 30.2635, lon: -97.7620 },
  { name: 'Govalle Park', words: /govalle/i, lat: 30.2600, lon: -97.6902 },
  { name: 'Mueller', words: /mueller/i, lat: 30.2962, lon: -97.7054 }
];
const ROAD_WORDS = /road|street|lane|traffic|detour|closure|closed|bridge|construction|trail|dam\b|sidewalk|paving/i;

function decodeXml(s) {
  return (s || '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n))
    .trim();
}

function cityNews() {
  if (newsCache.promise && Date.now() - newsCache.at < 60 * 60 * 1000) return newsCache.promise;
  const promise = (async () => {
    try {
      const res = await fetch(RSS_URL, { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(20000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const xml = await res.text();
      const items = [];
      for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
        const get = tag => decodeXml((m[1].match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`)) || [])[1]);
        const title = get('title');
        if (!ROAD_WORDS.test(title)) continue;
        items.push({
          title, url: get('link'), date: get('pubDate'),
          landmarks: LANDMARKS.filter(l => l.words.test(title)).map(l => ({ name: l.name, lat: l.lat, lon: l.lon }))
        });
      }
      return { items, error: null };
    } catch (e) {
      newsCache.at = 0; // retry next time
      return { items: [], error: e.message };
    }
  })();
  newsCache = { at: Date.now(), promise };
  return promise;
}

// Headlines naming a landmark this route passes (within ~0.25 mi)
function newsChecks(coords, news) {
  const out = [];
  if (!news || !news.items) return out;
  for (const n of news.items) {
    const near = n.landmarks.filter(l => coords.some(c => haversineMi(c[1], c[0], l.lat, l.lon) < 0.25));
    if (!near.length) continue;
    out.push({
      level: 'info', category: 'construction',
      title: `City notice near the route: ${n.title}`,
      detail: `Posted ${n.date.replace(/\s+\d{1,2}:\d{2}.*$/, '')}. The route passes ${near.map(l => l.name).join(', ')}. Read the notice: ${n.url}`,
      points: near.map(l => ({ lat: l.lat, lon: l.lon })), url: n.url
    });
  }
  return out;
}

module.exports = { closuresForDate, closuresOnRoute, closureChecks, cityNews, newsChecks, BBOX };
