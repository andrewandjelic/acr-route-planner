const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const closures = require('./closures');

const app = express();
const PORT = Number(process.env.PORT) || 5050;
// Local tool: listen on this computer only. Set HOST=0.0.0.0 to share it on
// purpose (a hosting service, a trusted network).
const HOST = process.env.HOST || '127.0.0.1';
// Only the maintainer changes the route list ("Not a usual coffee route?").
// Everyone else, ride leaders included, gets a read-only library.
// Start with ACR_ADMIN=1 to turn editing on.
// Hosted mode (ACR_ACCESS_CODE set): the whole planner sits behind the club's
// access code and route-building is rate limited. See access.js.
const ACCESS_CODE = process.env.ACR_ACCESS_CODE || '';
const HOSTED = ACCESS_CODE.trim() !== '';
// Admin mode is for the maintainer's own computer only, never a hosted copy.
const ADMIN = process.env.ACR_ADMIN === '1' && !HOSTED;
if (process.env.ACR_ADMIN === '1' && HOSTED) console.warn('ACR_ADMIN ignored: the route list stays read-only when ACR_ACCESS_CODE is set.');

app.disable('x-powered-by');
if (process.env.ACR_TRUST_PROXY === '1') app.set('trust proxy', 1);
app.use((req, res, next) => {
  // strict-origin-when-cross-origin, not same-origin: OpenStreetMap's tile
  // servers block map tiles requested without a Referer (their usage policy).
  // Other sites only ever see the planner's address, never the page or plan.
  res.set({ 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'strict-origin-when-cross-origin' });
  next();
});
if (HOSTED) {
  const { createGate, rateLimit, busyCap } = require('./access');
  if (!process.env.ACR_SESSION_SECRET) console.warn('ACR_SESSION_SECRET not set: riders will have to re-enter the code after every restart.');
  app.use(createGate({ code: ACCESS_CODE, secret: process.env.ACR_SESSION_SECRET }));
  const TEN_MIN = 10 * 60 * 1000;
  const slowDown = 'You have planned a lot of routes in the last few minutes. Wait a few minutes and try again.';
  app.use(['/api/plan', '/api/adapt'], rateLimit({ windowMs: TEN_MIN, max: 20, message: slowDown }));
  app.use(['/api/refactor', '/api/extend', '/api/dragvia', '/api/dropvia'], rateLimit({ windowMs: TEN_MIN, max: 150, message: slowDown }));
  app.use(['/api/geocode', '/api/closures'], rateLimit({ windowMs: TEN_MIN, max: 40, message: slowDown }));
  app.use(['/api/plan', '/api/adapt', '/api/refactor', '/api/extend', '/api/dragvia', '/api/dropvia'], busyCap(4));
}

const BROUTER_BASE = 'https://brouter.de/brouter';
const NOMINATIM_BASE = 'https://nominatim.openstreetmap.org/search';
const USER_AGENT = 'ACR-route-planner/0.1 (Austin Coffee Ride, dev)';
const M_TO_MI = 0.000621371, M_TO_FT = 3.28084;

// ---------------------------------------------------------------------------
// Config: the four usual ACR start locations.
// "North" start coords are unconfirmed - update when known.
// ---------------------------------------------------------------------------
const START_LOCATIONS = {
  govalle: { key: 'govalle', name: 'Govalle Park', lat: 30.2600443, lon: -97.6901515, verified: true },
  // launches: mandatory first/last waypoints by direction - the club "almost
  // exclusively" exits the bridge north via Electric Drive (then W 3rd) and
  // south via the path behind Doug Sahm Hill (Butler Park).
  bridge:  { key: 'bridge',  name: 'Pfluger Pedestrian Bridge', lat: 30.2657446, lon: -97.7556498, verified: true,
             launches: {
               // waypoints = handoff points of the CANONICAL launch geometry
               // (data/launches-bridge.json, consensus of proven rides); the
               // canonical polyline replaces the first/last stretch verbatim
               north: [{ lat: 30.27056, lon: -97.75620, name: 'north launch handoff' }],
               south: [{ lat: 30.26076, lon: -97.75544, name: 'south launch handoff (Doug Sahm path)' }]
             } },
  mueller: { key: 'mueller', name: 'Mueller Lake Park', lat: 30.2962149, lon: -97.7054339, verified: true },
  north:   { key: 'north',   name: 'North (location TBD)', lat: 30.3398, lon: -97.7195, verified: false }
};

// Beginner-achievable envelope from the ride-history spreadsheet. Difficulty
// is ONE budget - distance trades against climbing (effort = mi + ft/100):
// long fast flat rides or punchy short rides both fit, as long as effort stays
// in the lines (p10-p90 of the 136 recorded rides: 14.8-25.3).
const ENVELOPE = {
  effortMin: 14, effortMax: 26,
  minMiles: 7, maxMiles: 24, maxElevFt: 1300, // absolute guardrails
  medianMiles: 14.6, medianElevFt: 476
};
function effortOf(miles, elevFt) { return +(miles + elevFt / 100).toFixed(1); }
function withinEnvelope(miles, elevFt) {
  const ef = effortOf(miles, elevFt);
  return ef >= ENVELOPE.effortMin && ef <= ENVELOPE.effortMax &&
         miles >= ENVELOPE.minMiles && miles <= ENVELOPE.maxMiles && elevFt <= ENVELOPE.maxElevFt;
}

// Ride shape: loop from start back to start, coffee shop ideally in the last
// third of the ride (never an out-and-back).
const MIN_SHOP_FRACTION = 0.5;

// Timing: roll out at 7:00, coffee between 8:00 and 8:30(ish). ETA from
// effort-miles to the shop (climbing slows the group) at the club's usual
// pace, plus regroup/staging overhead.
const RIDE_TIMING = { startMin: 7 * 60, effortMph: 13.5, overheadMin: 8, windowStart: 8 * 60, windowEnd: 8 * 60 + 35 };
function shopEta(milesToShop, elevToShopFt) {
  const etaMin = Math.round(RIDE_TIMING.startMin + RIDE_TIMING.overheadMin +
    60 * (milesToShop + elevToShopFt / 100) / RIDE_TIMING.effortMph);
  const eta = `${Math.floor(etaMin / 60)}:${String(etaMin % 60).padStart(2, '0')}`;
  return { shopEta: eta, shopEtaMin: etaMin, etaInWindow: etaMin >= RIDE_TIMING.windowStart && etaMin <= RIDE_TIMING.windowEnd };
}

// ---------------------------------------------------------------------------
// Geometry helpers
// ---------------------------------------------------------------------------
function haversineMi(lat1, lon1, lat2, lon2) {
  const R = 3958.8, toR = Math.PI / 180;
  const dLat = (lat2 - lat1) * toR, dLon = (lon2 - lon1) * toR;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * toR) * Math.cos(lat2 * toR) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}
// compass bearing (deg) from point 1 to point 2, flat-earth (fine at city scale)
function bearingDeg(lat1, lon1, lat2, lon2) {
  const dLon = (lon2 - lon1) * Math.cos(lat1 * Math.PI / 180);
  return (Math.atan2(dLon, lat2 - lat1) * 180 / Math.PI + 360) % 360;
}
const MI_PER_DEG_LAT = 69.0;
function offsetPoint(p, bearingDeg, distMi) {
  const rad = bearingDeg * Math.PI / 180;
  return {
    lat: p.lat + (distMi * Math.cos(rad)) / MI_PER_DEG_LAT,
    lon: p.lon + (distMi * Math.sin(rad)) / (MI_PER_DEG_LAT * Math.cos(p.lat * Math.PI / 180))
  };
}
// point-to-segment distance in miles, equirectangular (fine at city scale)
function ptSegMi(plat, plon, alat, alon, blat, blon) {
  const kx = Math.cos(plat * Math.PI / 180) * 69.17, ky = 69.0;
  const px = plon * kx, py = plat * ky, ax = alon * kx, ay = alat * ky, bx = blon * kx, by = blat * ky;
  const dx = bx - ax, dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t = len2 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  const qx = ax + t * dx, qy = ay + t * dy;
  return Math.hypot(px - qx, py - qy);
}

// ---------------------------------------------------------------------------
// The coffee stop. ONE rule everywhere: the stop is the LATEST close pass to
// the shop (an early drive-by is not the stop). `dist` is how close the route
// gets; if that grows past SHOP_REACH_MI the route no longer reaches coffee.
// ---------------------------------------------------------------------------
const SHOP_REACH_MI = 0.1;      // farther than this = coffee stop is gone
const SHOP_PROTECT_MI = 0.12;   // edits never replace geometry this close to the shop
function shopPass(coords, shop) {
  let dist = Infinity;
  for (const c of coords) {
    const d = haversineMi(c[1], c[0], shop.lat, shop.lon);
    if (d < dist) dist = d;
  }
  let idx = 0;
  for (let i = coords.length - 1; i >= 0; i--) {
    if (haversineMi(coords[i][1], coords[i][0], shop.lat, shop.lon) < dist + 0.02) { idx = i; break; }
  }
  const pre = routeStats(coords.slice(0, idx + 1));
  const total = routeStats(coords).miles;
  return { idx, dist, miles: pre.miles, elevFt: pre.elevFt, fraction: total > 0 ? pre.miles / total : 0 };
}

// Walk `miles` along pts from index `from` in direction dir (+1/-1). The
// first and last points are never consumed (the ride must keep its start).
function walkMiles(pts, from, dir, miles) {
  let k = from, acc = 0;
  while (k + dir > 0 && k + dir < pts.length - 1 && acc < miles) {
    acc += haversineMi(pts[k][1], pts[k][0], pts[k + dir][1], pts[k + dir][0]);
    k += dir;
  }
  return k;
}

// Shrink an edit window [a, b] (around grab index `at`) so it never replaces
// the stretch near a protected point. Returns null when no safe window is
// left - the caller must refuse the edit rather than cut out the coffee stop.
function clampWindow(pts, a, b, at, protect) {
  for (const p of protect) {
    let ps = -1, pe = -1;
    for (let i = 0; i < pts.length; i++) {
      if (haversineMi(pts[i][1], pts[i][0], p.lat, p.lon) < SHOP_PROTECT_MI) { if (ps < 0) ps = i; pe = i; }
    }
    if (ps < 0 || b < ps || a > pe) continue;   // window clear of this point
    if (at < ps) b = Math.min(b, ps - 1);
    else if (at > pe) a = Math.max(a, pe + 1);
    else return null;                            // grabbed right at the shop
  }
  return (a < at && b > at && b - a >= 2) ? { a, b } : null;
}

// ---------------------------------------------------------------------------
// Ride history (data/rides.csv)
// ---------------------------------------------------------------------------
function parseCsv(text) {
  const rows = [];
  let row = [], field = '', inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') inQuotes = false;
      else field += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some(f => f.trim() !== '')) rows.push(row);
      row = [];
    } else field += c;
  }
  if (field !== '' || row.length) { row.push(field); if (row.some(f => f.trim() !== '')) rows.push(row); }
  return rows;
}

function loadShops() {
  const csvPath = path.join(__dirname, 'data', 'rides.csv');
  if (!fs.existsSync(csvPath)) return [];
  const rows = parseCsv(fs.readFileSync(csvPath, 'utf-8'));
  const header = rows[0].map(h => h.trim());
  const idx = name => header.indexOf(name);
  const shops = new Map();
  for (const r of rows.slice(1)) {
    const name = (r[idx('Shop')] || '').trim();
    const address = (r[idx('Address')] || '').trim();
    if (!name || !address) continue;
    const key = name.toLowerCase() + '|' + address.toLowerCase();
    if (!shops.has(key)) {
      shops.set(key, {
        name, branch: (r[idx('Branch')] || '').trim(), address, visits: 0,
        closed: (r[idx('Perm Closed?')] || '').trim().toUpperCase() === 'YES'
      });
    }
    shops.get(key).visits++;
  }
  return [...shops.values()].sort((a, b) => a.name.localeCompare(b.name));
}
const SHOPS = loadShops();

// ---------------------------------------------------------------------------
// Proven-route library (routes/*.gpx)
// ---------------------------------------------------------------------------
function parseGpx(text) {
  const pts = [];
  const re = /<trkpt lat="([-\d.]+)" lon="([-\d.]+)">(?:\s*<ele>([-\d.]+)<\/ele>)?/g;
  let m;
  while ((m = re.exec(text))) pts.push([+m[2], +m[1], m[3] ? +m[3] : null]); // [lon, lat, ele]
  const name = decodeXmlText((text.match(/<name>([\s\S]*?)<\/name>/) || [])[1] || 'Unnamed');
  return { name: name.trim() || 'Unnamed', pts };
}
// GPX names are XML text: decode entities and CDATA so "To Beecaves &amp;
// Back" reads as written (the browser escapes it again when displaying).
function decodeXmlText(s) {
  return s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n))
    .replace(/&amp;/g, '&');
}
const xmlEscape = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function routeStats(pts) {
  let miles = 0, elevFt = 0;
  for (let i = 1; i < pts.length; i++) {
    miles += haversineMi(pts[i - 1][1], pts[i - 1][0], pts[i][1], pts[i][0]);
    // skip elevation across points without ele data (e.g. canonical launch
    // geometry) - a null->real jump would count as fake climbing
    if (pts[i][2] == null || pts[i - 1][2] == null) continue;
    const d = pts[i][2] - pts[i - 1][2];
    if (d > 0.3) elevFt += d * M_TO_FT;
  }
  return { miles, elevFt };
}

function loadLibrary() {
  const dir = path.join(__dirname, 'routes');
  if (!fs.existsSync(dir)) return [];
  const lib = [];
  for (const f of fs.readdirSync(dir).filter(f => f.endsWith('.gpx'))) {
    const id = f.replace('.gpx', '');
    try {
      const { name, pts } = parseGpx(fs.readFileSync(path.join(dir, f), 'utf-8'));
      if (pts.length < 10) continue;
      const { miles, elevFt } = routeStats(pts);
      let bestStart = null, bestD = Infinity;
      for (const s of Object.values(START_LOCATIONS)) {
        const d = haversineMi(pts[0][1], pts[0][0], s.lat, s.lon);
        if (d < bestD) { bestD = d; bestStart = s.key; }
      }
      lib.push({ id, name, miles, elevFt, startKey: bestD < 1.0 ? bestStart : null, pts });
    } catch (e) { /* skip */ }
  }
  console.log(`Route library: ${lib.length} proven routes loaded`);
  return lib;
}
// The same route is often saved to Strava more than once (copied by other
// leaders) - identical name and geometry. Keep one so it can't fill several
// candidate slots.
const LIBRARY = (() => {
  const seen = new Set();
  return loadLibrary().filter(r => {
    const p = r.pts, key = `${r.name}|${p.length}|${p[0] && p[0].join()}|${p[p.length - 1] && p[p.length - 1].join()}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
})();

function minDistToRoute(route, lat, lon) {
  let best = Infinity, bestIdx = 0;
  for (let i = 0; i < route.pts.length; i++) {
    const d = haversineMi(route.pts[i][1], route.pts[i][0], lat, lon);
    if (d < best) { best = d; bestIdx = i; }
  }
  return { dist: best, idx: bestIdx };
}

// Familiarity grid: which ~0.06mi cells contain proven-route points
const GRID = new Set();
const CELL = 0.001; // ~110m lat
function cellKey(lat, lon) { return `${Math.round(lat / CELL)}:${Math.round(lon / CELL)}`; }
// Only coffee-ride routes define "familiar": a road ridden once by a gravel,
// Hill Country or training ride is not proven for the 90-rider Friday group.
// (r.coffeeLike is set by the curation pass below, which then calls this.)
function rebuildFamiliarity() {
  GRID.clear();
  for (const r of LIBRARY) if (r.coffeeLike) for (const p of r.pts) GRID.add(cellKey(p[1], p[0]));
}
function familiarity(coords) {
  if (!GRID.size || !coords.length) return 0;
  let hit = 0;
  const step = Math.max(1, Math.floor(coords.length / 500));
  let n = 0;
  for (let i = 0; i < coords.length; i += step) {
    n++;
    const la = Math.round(coords[i][1] / CELL), lo = Math.round(coords[i][0] / CELL);
    let found = false;
    for (let a = -1; a <= 1 && !found; a++)
      for (let b = -1; b <= 1 && !found; b++)
        if (GRID.has(`${la + a}:${lo + b}`)) found = true;
    if (found) hit++;
  }
  return hit / n;
}

// ---------------------------------------------------------------------------
// Avoid corridors (ride-leader feedback; data/avoid-corridors.json from OSM)
// Riding ALONG these is rejected; crossing at a light is fine.
// ---------------------------------------------------------------------------
const CORRIDORS = (() => {
  const p = path.join(__dirname, 'data', 'avoid-corridors.json');
  return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf-8')) : [];
})();
// One threshold everywhere: more than this along a corridor fails the screen;
// between WARN and FAIL is flagged so a leader confirms it is only a crossing
// (a square crossing at a light measures ~0.04 mi inside the 30 m buffer).
const CORRIDOR_FAIL_MI = 0.12, CORRIDOR_WARN_MI = 0.06;
// corridors marked level:'warn' are discouraged, never blocking (e.g. Congress
// bridge southbound: possible, but tight for the full group)
const isWarnCorridor = name => { const c = CORRIDORS.find(k => k.name === name); return !!(c && c.level === 'warn'); };

function loadJson(name, fallback) {
  const p = path.join(__dirname, 'data', name);
  return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf-8')) : fallback;
}
const HIGHWAYS = loadJson('highways.json', []);          // motorway/trunk polylines [[lat,lon],...]
const BRIDGE_LAUNCH = loadJson('launches-bridge.json', null); // canonical bridge exit geometry {north/south: [[lat,lon],...]}

// The bridge start is effectively hard-coded: replace the first (and last)
// stretch of any bridge route with the canonical launch polyline verbatim -
// no routing quirks, no notches, exactly the path the club always rides.
const CONGRESS_SB = 'Congress Ave bridge southbound (tight for the full group - return via Electric Drive and the Pfluger approach)';
async function preferElectricDriveReturn(coords, profile, protect = [], legsOut = null) {
  const canon = BRIDGE_LAUNCH && BRIDGE_LAUNCH.north;
  if (!canon || !CORRIDORS.some(c => c.name === CONGRESS_SB)) return coords;
  // only the last 3 miles count as "the return"
  let from = coords.length - 1, acc = 0;
  while (from > 0 && acc < 3) { acc += haversineMi(coords[from][1], coords[from][0], coords[from - 1][1], coords[from - 1][0]); from--; }
  const tail = coords.slice(from);
  const { hits, pointsBy } = corridorMiles(tail);
  if (!(hits[CONGRESS_SB] > CORRIDOR_FAIL_MI)) return coords;
  const first = (pointsBy[CONGRESS_SB] || [])[0];
  if (!first) return coords;
  let hit = from;
  for (let i = from; i < coords.length; i++) {
    if (haversineMi(coords[i][1], coords[i][0], first.lat, first.lon) < 0.01) { hit = i; break; }
  }
  // back up ~0.25 mi so the new leg leaves from downtown, not mid-bridge
  let a = hit; acc = 0;
  while (a > from && acc < 0.25) { acc += haversineMi(coords[a][1], coords[a][0], coords[a - 1][1], coords[a - 1][0]); a--; }
  for (let i = a; i < coords.length; i++) {
    if (protect.some(p => haversineMi(coords[i][1], coords[i][0], p.lat, p.lon) < 0.12)) return coords; // coffee is in there
  }
  const end = canon[canon.length - 1];
  const conn = await brouter([{ lat: coords[a][1], lon: coords[a][0] }, { lat: end[0], lon: end[1] }], profile, [], {});
  const canonRev = [...canon].reverse().map(p => [p[1], p[0], null]);
  const candidate = [...coords.slice(0, a + 1), ...conn.coords, ...canonRev];
  const oldMi = routeStats(coords.slice(a)).miles, newMi = conn.miles + routeStats(canonRev).miles;
  if (newMi > oldMi + 0.5) return coords;
  if ((corridorMiles(candidate).hits[CONGRESS_SB] || 0) > CORRIDOR_FAIL_MI) return coords;
  if (legsOut) legsOut.push(conn);
  return candidate;
}

// Every planned or edited route ends here, so this is also where U-turn
// fingers get cut - after the launch connector, which used to create them.
async function enforceLaunch(coords, startKey, profile, protect = [], legsOut = null) {
  return cutUturns(await stitchLaunch(coords, startKey, profile, protect, legsOut), protect);
}
async function stitchLaunch(coords, startKey, profile, protect = [], legsOut = null) {
  if (startKey !== 'bridge' || !BRIDGE_LAUNCH || coords.length < 20) return coords;

  const START = START_LOCATIONS.bridge;
  const toLonLat = pts => pts.map(p => [p[1], p[0], null]);
  const atMile = (pts, mi, fromEnd) => {
    let cum = 0, i = fromEnd ? pts.length - 1 : 0;
    const dir = fromEnd ? -1 : 1;
    while (i + dir >= 0 && i + dir < pts.length && cum < mi) {
      cum += haversineMi(pts[i][1], pts[i][0], pts[i + dir][1], pts[i + dir][0]);
      i += dir;
    }
    return i;
  };
  let out = coords;

  // Pick the canonical the route actually ALIGNS with: nearest approach of
  // the route (within the window) to each canonical's handoff point. A
  // south-heading route can never pick the north launch this way - no more
  // phantom northbound out-and-backs at the bridge.
  const bestAlign = fromEnd => {
    let lim = atMile(out, 1.5, fromEnd);
    // never replace across a protected point (the coffee stop can sit in the
    // last mile) - recompute against CURRENT geometry, indices shift after
    // the head replacement
    let firstProt = out.length, lastProt = -1;
    for (let i = 0; i < out.length; i++) {
      for (const p of protect) {
        if (haversineMi(out[i][1], out[i][0], p.lat, p.lon) < 0.12) {
          if (i < firstProt) firstProt = i;
          if (i > lastProt) lastProt = i;
        }
      }
    }
    if (!fromEnd && firstProt < out.length) lim = Math.min(lim, Math.max(0, firstProt - 1));
    if (fromEnd && lastProt >= 0) lim = Math.max(lim, Math.min(out.length - 1, lastProt + 1));
    let best = null;
    for (const key of ['north', 'south']) {
      const canon = BRIDGE_LAUNCH[key];
      if (!canon) continue;
      const end = canon[canon.length - 1];
      let m = fromEnd ? out.length - 1 : 0, bd = Infinity;
      const lo = fromEnd ? lim : 0, hi = fromEnd ? out.length - 1 : lim;
      for (let i = lo; i <= hi; i++) {
        const d = haversineMi(out[i][1], out[i][0], end[0], end[1]);
        if (d < bd) { bd = d; m = i; }
      }
      if (!best || bd < best.bd) best = { canon, end, m, bd };
    }
    return best && best.bd < 0.3 ? best : null;
  };

  // HEAD
  try {
    const pick = bestAlign(false);
    if (pick) {
      if (pick.bd < 0.02) out = [...toLonLat(pick.canon), ...out.slice(pick.m)];
      else {
        const conn = await brouter([{ lat: pick.end[0], lon: pick.end[1] }, { lat: out[pick.m][1], lon: out[pick.m][0] }], profile, [], { ignoreNogos: true });
        if (legsOut) legsOut.push(conn);
        out =[...toLonLat(pick.canon), ...conn.coords, ...out.slice(pick.m)];
      }
    }
  } catch (e) { /* keep as-is */ }

  // RETURN VIA ELECTRIC DRIVE: coming back south over the Congress bridge to
  // reach the south end of Pfluger is tight for the full group. If the return
  // does that, try heading from downtown straight to Electric Drive and in on
  // the north launch (the way the ride usually left) instead.
  try { out = await preferElectricDriveReturn(out, profile, protect, legsOut); } catch (e) { /* keep */ }

  // TAIL: same idea, canonical reversed at the end
  try {
    const pick = bestAlign(true);
    if (pick) {
      if (pick.bd < 0.02) out = [...out.slice(0, pick.m + 1), ...toLonLat([...pick.canon].reverse())];
      else {
        const conn = await brouter([{ lat: out[pick.m][1], lon: out[pick.m][0] }, { lat: pick.end[0], lon: pick.end[1] }], profile, [], { ignoreNogos: true });
        if (legsOut) legsOut.push(conn);
        out =[...out.slice(0, pick.m + 1), ...conn.coords, ...toLonLat([...pick.canon].reverse())];
      }
    }
  } catch (e) { /* keep as-is */ }
  return out;
}

// Polish: remove pointless block detours - an excursion much longer than the
// gap it spans, where BRouter confirms a meaningfully shorter direct line.
async function polishGeometry(coords, profile, protect = [], extraNogos = [], legsOut = null) {
  let pts = coords;
  for (let pass = 0; pass < 2; pass++) {
    const cum = [0];
    for (let k = 1; k < pts.length; k++)
      cum[k] = cum[k - 1] + haversineMi(pts[k - 1][1], pts[k - 1][0], pts[k][1], pts[k][0]);
    let worst = null;
    for (let i = 0; i < pts.length - 2; i += 2) {
      for (let j = i + 2; j < pts.length && cum[j] - cum[i] <= 0.6; j++) {
        const exLen = cum[j] - cum[i];
        if (exLen < 0.15) continue;
        const pinch = haversineMi(pts[i][1], pts[i][0], pts[j][1], pts[j][0]);
        if (pinch <= 0.025 || pinch > exLen * 0.45) continue;
        // check EVERY point - index-based sampling can miss the shop when
        // point density is uneven, and then polish eats the coffee stop
        const isProtected = protect.some(p => {
          for (let k = i; k <= j; k++)
            if (haversineMi(pts[k][1], pts[k][0], p.lat, p.lon) < 0.12) return true;
          return false;
        });
        if (isProtected) continue;
        const gain = exLen - pinch;
        if (!worst || gain > worst.gain) worst = { i, j, exLen, gain };
      }
    }
    if (!worst) break;
    try {
      const seg = await brouter([{ lat: pts[worst.i][1], lon: pts[worst.i][0] }, { lat: pts[worst.j][1], lon: pts[worst.j][0] }], profile, extraNogos);
      if (seg.miles < worst.exLen * 0.8) {
        if (legsOut) legsOut.push(seg);
        pts =[...pts.slice(0, worst.i), ...seg.coords, ...pts.slice(worst.j + 1)];
        continue; // look for another
      }
    } catch (e) { /* keep */ }
    break; // detour is real road topology - keep it
  }
  return pts;
}
const SIGNALS = loadJson('signals.json', { signals: [], stops: [] });
const PARKING = loadJson('parking.json', []);            // surface lot centroids [lat,lon]
const REGROUP_SPOTS = loadJson('regroup-spots.json', []); // curated regroup spots

// Signal/stop lookup grid (~55m cells)
const SIGCELL = 0.0005;
const SIGGRID = new Map();
for (const [lat, lon] of SIGNALS.stops) SIGGRID.set(`${Math.round(lat / SIGCELL)}:${Math.round(lon / SIGCELL)}`, 'stop');
for (const [lat, lon] of SIGNALS.signals) SIGGRID.set(`${Math.round(lat / SIGCELL)}:${Math.round(lon / SIGCELL)}`, 'signal');

// Remove "fingers": spots where the route runs out and doubles back on itself
// (BRouter touching an exact via-point). Cheaper mileage, cleaner route.
// Cut "fingers": excursions that leave a point and return to (nearly) the same
// spot without enclosing real area - dead-end spurs, lollipops, same-street
// doublebacks. Distance-based (BRouter thins straight streets to few points)
// and area-based (an out-and-back encloses ~zero area; a real loop doesn't).
// protect: points (the coffee shop) whose detour is the point of the ride.
function removeSpurs(coords, protect = []) {
  let pts = coords, changed = true, guard = 0;
  while (changed && guard++ < 25) {
    changed = false;
    const cum = [0];
    for (let k = 1; k < pts.length; k++)
      cum[k] = cum[k - 1] + haversineMi(pts[k - 1][1], pts[k - 1][0], pts[k][1], pts[k][0]);
    outer:
    for (let i = 0; i < pts.length - 2; i++) {
      for (let j = i + 2; j < pts.length && cum[j] - cum[i] <= 1.5; j++) {
        const exLen = cum[j] - cum[i];
        const pinch = haversineMi(pts[i][1], pts[i][0], pts[j][1], pts[j][0]);
        if (pinch > 0.025) continue;
        // tiny pure backtracks ("notches") count from 0.015mi when the pinch
        // is very tight; normal excursions need 0.09mi
        if (exLen < (pinch < 0.008 ? 0.015 : 0.09)) continue;
        // enclosed area (shoelace, equirect miles)
        const kx = Math.cos(pts[i][1] * Math.PI / 180) * 69.17, ky = 69.0;
        let area = 0;
        for (let k = i; k < j; k++) {
          area += (pts[k][0] * kx) * (pts[k + 1][1] * ky) - (pts[k + 1][0] * kx) * (pts[k][1] * ky);
        }
        area += (pts[j][0] * kx) * (pts[i][1] * ky) - (pts[i][0] * kx) * (pts[j][1] * ky);
        if (Math.abs(area / 2) > 0.012) continue; // encloses real area - a legit mini-loop
        const isProtected = protect.some(p => {
          for (let k = i; k <= j; k++)
            if (haversineMi(pts[k][1], pts[k][0], p.lat, p.lon) < 0.09) return true;
          return false;
        });
        if (isProtected) continue;
        pts = [...pts.slice(0, i + 1), ...pts.slice(j)];
        changed = true;
        break outer;
      }
    }
  }
  return pts;
}

// U-turn fingers: the route reverses heading (>150 deg within ~30 m) and
// retraces itself. removeSpurs needs two vertices within 40 m and misses
// fingers whose two legs sit on opposite sides of a street or path, and it
// runs before the bridge connector (which is where most of them came from).
// findUturns works on a 10 m resample so vertex spacing doesn't matter.
const UTURN_MIN_MI = 0.03;     // shorter than ~50 m is a jog, not a finger
const UTURN_MATCH_MI = 0.0125; // legs within ~20 m count as the same street
function findUturns(coords, protect = []) {
  const step = 0.006, s = [];
  let total = 0;
  for (let k = 0; k < coords.length; k++) {
    if (k > 0) {
      const a = coords[k - 1], b = coords[k];
      const d = haversineMi(a[1], a[0], b[1], b[0]);
      const prevMi = total;
      total += d;
      const last = s.length ? s[s.length - 1].mi : 0;
      for (let t = last + step; t < total; t += step) {
        const f = d ? (t - prevMi) / d : 0;
        s.push({ lat: a[1] + (b[1] - a[1]) * f, lon: a[0] + (b[0] - a[0]) * f, mi: t });
      }
    }
    if (k === 0) s.push({ lat: coords[0][1], lon: coords[0][0], mi: 0 });
  }
  const W = 5, out = [];
  for (let k = W; k < s.length - W; k++) {
    const turn = Math.abs(((bearingDeg(s[k].lat, s[k].lon, s[k + W].lat, s[k + W].lon) - bearingDeg(s[k - W].lat, s[k - W].lon, s[k].lat, s[k].lon)) % 360 + 540) % 360 - 180);
    if (turn < 150) continue;
    if (protect.some(p => haversineMi(s[k].lat, s[k].lon, p.lat, p.lon) < (p.r || 0.15))) { k += W; continue; }
    // walk back from the apex while the way out has a match on the way back
    let m = 1, backIdx = k;
    while (k - m >= 0 && k + m < s.length) {
      const p = s[k - m];
      let near = Infinity, at = -1;
      for (let q = k; q <= Math.min(s.length - 1, k + 2 * m + 8); q++) {
        const d = haversineMi(p.lat, p.lon, s[q].lat, s[q].lon);
        if (d < near) { near = d; at = q; }
      }
      if (near > UTURN_MATCH_MI) break;
      backIdx = at;
      m++;
    }
    const fromMi = s[k - m + 1].mi, toMi = s[backIdx].mi;
    if (s[k].mi - fromMi >= UTURN_MIN_MI) out.push({ apex: { lat: s[k].lat, lon: s[k].lon }, apexMi: s[k].mi, fromMi, toMi, lenMi: s[k].mi - fromMi });
    k = Math.max(k + W, backIdx);
  }
  return out;
}

// Cut U-turn fingers out of a route: keep everything up to where the finger
// leaves, then rejoin where it comes back (the two are within ~20 m).
// Never touches the first or last point (the start).
function cutUturns(coords, protect = [], minMi = 0) {
  let pts = coords;
  for (let guard = 0; guard < 12; guard++) {
    const f = findUturns(pts, protect).find(u => u.lenMi >= minMi);
    if (!f) break;
    const cum = [0];
    for (let k = 1; k < pts.length; k++) cum[k] = cum[k - 1] + haversineMi(pts[k - 1][1], pts[k - 1][0], pts[k][1], pts[k][0]);
    let i = 0;
    while (i + 1 < pts.length && cum[i + 1] <= f.fromMi) i++;
    let j = i + 1;
    while (j < pts.length - 1 && cum[j] < f.toMi) j++;
    if (i < 1 || j >= pts.length - 1 || j <= i + 1) break;
    // interpolated point where the finger leaves
    const segD = cum[i + 1] - cum[i], t = segD ? (f.fromMi - cum[i]) / segD : 0;
    const a = pts[i], b = pts[i + 1];
    const leave = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] != null && b[2] != null ? a[2] + (b[2] - a[2]) * t : (a[2] ?? null)];
    pts = [...pts.slice(0, i + 1), leave, ...pts.slice(j)];
  }
  return pts;
}

// Sidewalk/footway and gravel mileage from BRouter way tags
function surfaceMetrics(messages) {
  if (!messages || messages.length < 2) return { sidewalkMi: 0, sidewalkRunMi: 0, gravelMi: 0 };
  const header = messages[0];
  const di = header.indexOf('Distance'), wt = header.indexOf('WayTags');
  let sidewalkMi = 0, gravelMi = 0, run = 0, sidewalkRunMi = 0;
  for (const m of messages.slice(1)) {
    const tags = m[wt] || '';
    const hw = (tags.match(/highway=([^\s]+)/) || [])[1] || '';
    const mi = (+m[di] || 0) * M_TO_MI;
    const isWalk = hw === 'footway' || hw === 'pedestrian' || hw === 'steps' || /footway=sidewalk/.test(tags);
    if (isWalk) { sidewalkMi += mi; run += mi; sidewalkRunMi = Math.max(sidewalkRunMi, run); }
    else run = 0;
    if (/surface=(gravel|fine_gravel|unpaved|dirt|ground|compacted|sand)/.test(tags)) gravelMi += mi;
  }
  return { sidewalkMi, sidewalkRunMi, gravelMi };
}

// Coordinates of primary/secondary segments on never-ridden roads (repair targets)
function unfamiliarBigPoints(messages) {
  if (!messages || messages.length < 2) return [];
  const header = messages[0];
  const li = header.indexOf('Longitude'), la = header.indexOf('Latitude'), wt = header.indexOf('WayTags');
  const pts = [];
  for (const m of messages.slice(1)) {
    const hw = ((m[wt] || '').match(/highway=([^\s]+)/) || [])[1] || '';
    if (hw !== 'primary' && hw !== 'primary_link' && hw !== 'secondary') continue;
    const lat = +m[la] / 1e6, lon = +m[li] / 1e6;
    if (!familiarAt(lat, lon)) pts.push({ lat, lon });
  }
  return pts;
}

// Where does the route cross a motorway/trunk? (geometric crossing = bridge,
// underpass, or at-grade). Familiar crossings are ones the proven routes use.
function segIntersects(a1, a2, b1, b2) {
  const d = (p, q, r) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
  const o1 = d(a1, a2, b1), o2 = d(a1, a2, b2), o3 = d(b1, b2, a1), o4 = d(b1, b2, a2);
  return ((o1 > 0) !== (o2 > 0)) && ((o3 > 0) !== (o4 > 0));
}
// Arterial (primary/secondary) exposure: the group prefers minimal time on
// arterials and minimal crossings of them - busy in the morning. Cell-set of
// arterial geometry (interpolated ~45m) lets us measure any route's exposure.
const ARTERIALS = loadJson('arterials.json', []);
const ART_CELLS = (() => {
  const cells = new Set();
  const add = (lat, lon) => cells.add(`${Math.round(lat / SIGCELL)}:${Math.round(lon / SIGCELL)}`);
  for (const seg of ARTERIALS) {
    for (let i = 1; i < seg.length; i++) {
      const [alat, alon] = seg[i - 1], [blat, blon] = seg[i];
      const d = haversineMi(alat, alon, blat, blon);
      const n = Math.max(1, Math.ceil(d / 0.028));
      for (let k = 0; k <= n; k++) add(alat + (blat - alat) * k / n, alon + (blon - alon) * k / n);
    }
  }
  return cells;
})();
// Strava's route builder often snaps a drawn line onto a separately-mapped
// sidewalk or side path beside a major road (e.g. the Congress Ave bridge).
// The group rides in the road, so move those stretches onto the road:
// points 7-22 m from an arterial, running parallel to it for 50 m+.
// Start areas and the canonical bridge launches (club GPS) are left alone.
const ART_INDEX = (() => {
  const cell = 0.002, idx = new Map();
  ARTERIALS.forEach((seg, si) => {
    for (let i = 1; i < seg.length; i++) {
      const [alat, alon] = seg[i - 1], [blat, blon] = seg[i];
      const n = Math.max(1, Math.ceil(haversineMi(alat, alon, blat, blon) / 0.1));
      for (let k = 0; k <= n; k++) {
        const key = `${Math.round((alat + (blat - alat) * k / n) / cell)}:${Math.round((alon + (blon - alon) * k / n) / cell)}`;
        if (!idx.has(key)) idx.set(key, []);
        const arr = idx.get(key);
        if (!arr.some(x => x[0] === si && x[1] === i)) arr.push([si, i]);
      }
    }
  });
  return { cell, idx };
})();
function nearestArterial(lat, lon) {
  const { cell, idx } = ART_INDEX;
  const ca = Math.round(lat / cell), co = Math.round(lon / cell);
  let best = null;
  const kx = Math.cos(lat * Math.PI / 180);
  for (let da = -1; da <= 1; da++) for (let dc = -1; dc <= 1; dc++) {
    for (const [si, i] of idx.get(`${ca + da}:${co + dc}`) || []) {
      const [alat, alon] = ARTERIALS[si][i - 1], [blat, blon] = ARTERIALS[si][i];
      const bx = (blon - alon) * kx, by = blat - alat, px = (lon - alon) * kx, py = lat - alat;
      const L = bx * bx + by * by;
      const t = L ? Math.max(0, Math.min(1, (px * bx + py * by) / L)) : 0;
      const plat = alat + (blat - alat) * t, plon = alon + (blon - alon) * t;
      const d = haversineMi(lat, lon, plat, plon);
      if (!best || d < best.d) best = { d, lat: plat, lon: plon, bearing: bearingDeg(alat, alon, blat, blon), si, i };
    }
  }
  return best;
}
const SNAP_MIN_MI = 0.0044, SNAP_MAX_MI = 0.0137; // 7 m - 22 m
function snapSidewalksToRoad(pts) {
  const launches = BRIDGE_LAUNCH ? Object.values(BRIDGE_LAUNCH) : [];
  const keep = (lat, lon) =>
    Object.values(START_LOCATIONS).some(s => haversineMi(lat, lon, s.lat, s.lon) < 0.1) ||
    launches.some(c => c.some((p, k) => k > 0 && ptSegMi(lat, lon, c[k - 1][0], c[k - 1][1], p[0], p[1]) < 0.008));
  const cand = pts.map((p, i) => {
    const [lon, lat] = p;
    const n = nearestArterial(lat, lon);
    if (!n || n.d < SNAP_MIN_MI || n.d > SNAP_MAX_MI) return null;
    const a = pts[Math.max(0, i - 1)], b = pts[Math.min(pts.length - 1, i + 1)];
    if (a === b) return null;
    const diff = Math.abs(((bearingDeg(a[1], a[0], b[1], b[0]) - n.bearing) % 180 + 180) % 180);
    if (Math.min(diff, 180 - diff) > 25) return null;
    if (keep(lat, lon)) return null;
    return n;
  });
  // fill short gaps (sidewalk jogs, a cross street momentarily closer) by
  // projecting onto the same road as the neighbours - otherwise the snapped
  // line zigzags between road and sidewalk
  const project = (lat, lon, ref) => {
    const [alat, alon] = ARTERIALS[ref.si][ref.i - 1], [blat, blon] = ARTERIALS[ref.si][ref.i];
    const kx = Math.cos(lat * Math.PI / 180);
    const bx = (blon - alon) * kx, by = blat - alat, px = (lon - alon) * kx, py = lat - alat;
    const L = bx * bx + by * by;
    const tt = L ? (px * bx + py * by) / L : 0;
    if (tt < -3 || tt > 4) return null; // arterial segments are short; project along the line
    const plat = alat + (blat - alat) * tt, plon = alon + (blon - alon) * tt;
    const d = haversineMi(lat, lon, plat, plon);
    return d <= 0.016 ? { ...ref, d, lat: plat, lon: plon } : null;
  };
  for (let i = 1; i < pts.length - 1; i++) {
    if (cand[i]) continue;
    let p = i - 1, back = 0;
    while (p > 0 && !cand[p] && back < 0.03) { back += haversineMi(pts[p][1], pts[p][0], pts[p - 1][1], pts[p - 1][0]); p--; }
    let q = i + 1, fwd = 0;
    while (q < pts.length - 1 && !cand[q] && fwd < 0.03) { fwd += haversineMi(pts[q][1], pts[q][0], pts[q + 1][1], pts[q + 1][0]); q++; }
    if (!cand[p] || !cand[q] || keep(pts[i][1], pts[i][0])) continue;
    cand[i] = project(pts[i][1], pts[i][0], cand[p]) || project(pts[i][1], pts[i][0], cand[q]);
  }
  const out = pts.map(p => [...p]);
  let moved = 0;
  for (let i = 0; i < pts.length;) {
    if (!cand[i]) { i++; continue; }
    let j = i, len = 0;
    while (j + 1 < pts.length && cand[j + 1]) { len += haversineMi(pts[j][1], pts[j][0], pts[j + 1][1], pts[j + 1][0]); j++; }
    if (len >= 0.03) for (let k = i; k <= j; k++) { out[k][0] = cand[k].lon; out[k][1] = cand[k].lat; moved++; }
    i = j + 1;
  }
  return { pts: out, moved };
}
{
  let routes = 0, pts = 0;
  for (const r of process.env.ACR_NO_SNAP ? [] : LIBRARY) { // ACR_NO_SNAP=1 to compare
    const s = snapSidewalksToRoad(r.pts);
    if (s.moved) { r.pts = s.pts; routes++; pts += s.moved; }
  }
  console.log(`Sidewalk snap: moved ${pts} points onto the road in ${routes} proven routes`);
}

function onArterial(lat, lon) {
  // exact cell only (~±30m): a quiet street one block off an arterial must
  // not count as arterial riding
  return ART_CELLS.has(`${Math.round(lat / SIGCELL)}:${Math.round(lon / SIGCELL)}`);
}
// Runs of consecutive on-arterial travel: short runs (<0.08mi) are crossings,
// longer runs are riding along the arterial.
function arterialExposure(coords) {
  let alongMi = 0, crossings = 0, run = 0;
  for (let i = 1; i < coords.length; i++) {
    const stepMi = haversineMi(coords[i - 1][1], coords[i - 1][0], coords[i][1], coords[i][0]);
    if (onArterial(coords[i][1], coords[i][0])) run += stepMi;
    else if (run > 0) {
      if (run < 0.08) crossings++; else alongMi += run;
      run = 0;
    }
  }
  if (run >= 0.08) alongMi += run; else if (run > 0) crossings++;
  return { arterialMi: +alongMi.toFixed(2), arterialCrossings: crossings };
}

// Signals and stop signs the route actually passes through - watch points for
// the blocking crew, computed from geometry so they work on adapted/proven
// routes too (which carry no BRouter road metadata).
function signalsAlong(coords) {
  const cells = new Set();
  for (const c of coords) cells.add(`${Math.round(c[1] / SIGCELL)}:${Math.round(c[0] / SIGCELL)}`);
  const all = [
    ...SIGNALS.signals.map(p => ({ lat: p[0], lon: p[1], control: 'signal' })),
    ...SIGNALS.stops.map(p => ({ lat: p[0], lon: p[1], control: 'stop' }))
  ];
  const found = [];
  for (const n of all) {
    const la = Math.round(n.lat / SIGCELL), lo = Math.round(n.lon / SIGCELL);
    let nearCell = false;
    for (let a = -1; a <= 1 && !nearCell; a++)
      for (let b = -1; b <= 1 && !nearCell; b++)
        if (cells.has(`${la + a}:${lo + b}`)) nearCell = true;
    if (!nearCell) continue;
    let onRoute = false;
    for (let i = 0; i < coords.length && !onRoute; i++)
      if (haversineMi(coords[i][1], coords[i][0], n.lat, n.lon) < 0.015) onRoute = true;
    if (onRoute && !found.some(f => haversineMi(f.lat, f.lon, n.lat, n.lon) < 0.04)) found.push(n);
  }
  return found;
}

// Patch a route's geometry around avoid points: reroute a ~0.6mi window with a
// nogo circle at each point. Shared by /api/refactor and adapted auto-repair.
async function patchGeometry(coords, avoidPts, profile, protect = [], windowMi = 0.6, legsOut = null) {
  let pts = coords;
  const nogos = avoidPts.map(p => ({ ...p, r: p.r || 200 }));
  for (const ap of avoidPts) {
    let bi = -1, best = 0.12;
    for (let i = 0; i < pts.length; i++) {
      const d = haversineMi(pts[i][1], pts[i][0], ap.lat, ap.lon);
      if (d < best) { best = d; bi = i; }
    }
    if (bi < 0) continue;
    const walk = (from, dir, miles) => {
      let k = from, acc = 0;
      while (k + dir > 0 && k + dir < pts.length - 1 && acc < miles) {
        acc += haversineMi(pts[k][1], pts[k][0], pts[k + dir][1], pts[k + dir][0]);
        k += dir;
      }
      return k;
    };
    const a = walk(bi, -1, windowMi), b = walk(bi, 1, windowMi);
    // never patch across a protected point (the coffee stop!) - rerouting
    // that window would silently delete the detour that is the ride's purpose
    let spansProtected = false;
    for (const p of protect) {
      for (let k = a; k <= b && !spansProtected; k++)
        if (haversineMi(pts[k][1], pts[k][0], p.lat, p.lon) < 0.12) spansProtected = true;
    }
    if (spansProtected) continue;
    const seg = await brouter([{ lat: pts[a][1], lon: pts[a][0] }, { lat: pts[b][1], lon: pts[b][0] }], profile, nogos);
    if (legsOut) legsOut.push(seg);
    pts = [...pts.slice(0, a), ...seg.coords, ...pts.slice(b + 1)];
  }
  return removeSpurs(pts, protect);
}

// ---------------------------------------------------------------------------
// Library curation: not everything shared on Discord is a usual coffee route
// (Boogie rides use the trails, gravel/overland rides leave town). Tier each
// route; /api/plan only adapts 'coffee'-tier routes. data/route-curation.json
// holds manual overrides ({id: 'coffee'|'excluded'}).
// ---------------------------------------------------------------------------
const CURATION_PATH = path.join(__dirname, 'data', 'route-curation.json');
let CURATION = {};
try {
  if (fs.existsSync(CURATION_PATH)) CURATION = JSON.parse(fs.readFileSync(CURATION_PATH, 'utf-8'));
} catch (e) {
  console.log(`WARNING: ${CURATION_PATH} is unreadable (${e.message}) - starting with no manual curation`);
}

const NOT_COFFEE_NAMES = /boogie|gravel|hill country|overland|thorndale|mtb|dirty|rando|salt lake|colorado|research|\bhills\b|great northern|\bgnb\b|sunday|saturday|w\/ caleb|training/i;
const COFFEE_NAMES = /acr|coffee|#\d{2,3}|ride \d{2,3}/i;

for (const r of LIBRARY) {
  const manual = CURATION[r.id];
  if (manual) { r.tier = manual; r.coffeeLike = manual === 'coffee'; continue; }
  const { totals } = corridorMiles(r.pts);
  const corridorViolationMi = Object.entries(totals).filter(([n]) => !isWarnCorridor(n)).reduce((s, [, m]) => s + m, 0);
  r.corridorViolationMi = +corridorViolationMi.toFixed(2);
  // coffeeLike = a real coffee ride regardless of since-flagged corridors: the
  // group did ride those streets, so they count as familiar ground (the
  // corridor screen handles the flagged parts separately)
  r.coffeeLike = !NOT_COFFEE_NAMES.test(r.name) && r.miles <= 30 && r.elevFt <= 2000 &&
    (COFFEE_NAMES.test(r.name) || !!r.startKey);
  // an ACR ride is a loop: a track that ends away from where it started would
  // produce a ride that doesn't return to the meeting spot
  const isLoop = haversineMi(r.pts[0][1], r.pts[0][0], r.pts[r.pts.length - 1][1], r.pts[r.pts.length - 1][0]) <= 0.3;
  if (NOT_COFFEE_NAMES.test(r.name)) r.tier = 'other';
  else if (!isLoop) r.tier = 'other';
  else if (corridorViolationMi > 0.35) r.tier = 'other';           // rides the trail / flagged roads
  else if (r.miles > 30 || r.elevFt > 2000) r.tier = 'other';      // way outside coffee-ride scale
  else if (COFFEE_NAMES.test(r.name) || r.startKey) r.tier = 'coffee';
  else r.tier = 'other';
}
console.log(`Library tiers: ${LIBRARY.filter(r => r.tier === 'coffee').length} coffee, ${LIBRARY.filter(r => r.tier === 'other').length} other, ${LIBRARY.filter(r => r.tier === 'excluded').length} excluded`);
rebuildFamiliarity();
console.log(`Familiar ground: ${GRID.size} cells from ${LIBRARY.filter(r => r.coffeeLike).length} coffee rides`);

// Barrier-aware effective distance: a shop 0.2mi away ACROSS the river or an
// expressway is practically much farther (nearest bridge/crossing detour).
const RIVER = loadJson('river.json', []);
function crossesAny(aLat, aLon, bLat, bLon, segments) {
  const a1 = [aLat, aLon], a2 = [bLat, bLon];
  let n = 0;
  for (const seg of segments) {
    for (let s = 1; s < seg.length; s++) {
      if (segIntersects(a1, a2, seg[s - 1], seg[s])) { n++; break; }
    }
  }
  return n;
}
function effectiveDistToShop(route, lat, lon) {
  const { dist, idx } = minDistToRoute(route, lat, lon);
  const p = route.pts[idx];
  let eff = dist;
  if (crossesAny(p[1], p[0], lat, lon, RIVER) > 0) eff += 2.5;       // river = go find a bridge
  eff += 1.0 * Math.min(2, crossesAny(p[1], p[0], lat, lon, HIGHWAYS)); // expressway = find a crossing
  return { dist, eff: +eff.toFixed(2) };
}

// Which proven routes pass near a point - the "citation" for a POI
function routesNear(lat, lon, maxMi = 0.06) {
  const names = [];
  for (const r of LIBRARY) {
    if (!r.coffeeLike) continue; // only coffee rides prove a crossing for this group
    const step = Math.max(1, Math.floor(r.pts.length / 300));
    for (let i = 0; i < r.pts.length; i += step) {
      if (haversineMi(r.pts[i][1], r.pts[i][0], lat, lon) <= maxMi) { names.push(r.name); break; }
    }
  }
  return names;
}

// bounding box per highway polyline: skip far-away highways without the
// per-segment intersection math (was ~120 ms per call on long routes)
const HIGHWAY_BOXES = HIGHWAYS.map(seg => {
  let s = 90, w = 180, n = -90, e = -180;
  for (const [lat, lon] of seg) { s = Math.min(s, lat); n = Math.max(n, lat); w = Math.min(w, lon); e = Math.max(e, lon); }
  return { s, w, n, e };
});
function highwayCrossings(coords) {
  const found = [];
  for (let i = 1; i < coords.length; i++) {
    const a1 = [coords[i - 1][1], coords[i - 1][0]], a2 = [coords[i][1], coords[i][0]];
    const ls = Math.min(a1[0], a2[0]), ln = Math.max(a1[0], a2[0]);
    const lw = Math.min(a1[1], a2[1]), le = Math.max(a1[1], a2[1]);
    for (let h = 0; h < HIGHWAYS.length; h++) {
      const bx = HIGHWAY_BOXES[h];
      if (bx.e < lw || bx.w > le || bx.n < ls || bx.s > ln) continue;
      const seg = HIGHWAYS[h];
      for (let s = 1; s < seg.length; s++) {
        if (segIntersects(a1, a2, seg[s - 1], seg[s])) {
          const lat = (a1[0] + a2[0]) / 2, lon = (a1[1] + a2[1]) / 2;
          if (!found.some(f => haversineMi(f.lat, f.lon, lat, lon) < 0.12)) {
            const usedBy = routesNear(lat, lon);
            found.push({ lat, lon, familiar: usedBy.length > 0, usedBy: usedBy.slice(0, 5), usedByCount: usedBy.length });
          }
        }
      }
    }
  }
  return found;
}

// Regroup candidates: curated spots plus low-key surface lots near the route
function regroupsNear(coords) {
  const out = [];
  const near = (lat, lon, maxMi) => {
    const step = Math.max(1, Math.floor(coords.length / 600));
    for (let i = 0; i < coords.length; i += step)
      if (haversineMi(coords[i][1], coords[i][0], lat, lon) <= maxMi) return true;
    return false;
  };
  for (const s of REGROUP_SPOTS) if (near(s.lat, s.lon, 0.25)) out.push({ ...s });
  for (const [lat, lon] of PARKING) {
    if (out.length >= 18) break;
    if (!near(lat, lon, 0.045)) continue;
    if (out.some(o => haversineMi(o.lat, o.lon, lat, lon) < 0.12)) continue;
    out.push({ name: 'Parking lot (candidate regroup)', lat, lon, curated: false });
  }
  return out;
}

function corridorMiles(coords) {
  // Riding ALONG an avoid corridor, per corridor. A step only counts when both
  // of its ends are within ~30m of the corridor, so a square crossing at a
  // light scores ~0 while riding along it accrues the full distance.
  //   hits   = longest continuous run along each corridor (what the screen judges)
  //   totals = all along-corridor miles per corridor (library tiering)
  // (corridors may set nearMi to tighten, e.g. where a banned path parallels
  // an allowed road within the default radius)
  const NEAR = 0.019; // ~30m in miles
  const hits = {}, totals = {}, hitPoints = [], pointsBy = {};
  const run = {}, wasNear = {};
  const nearCorridorAt = (c, lat, lon) => {
    const bx = corridorBox(c);
    if (lat < bx.s || lat > bx.n || lon < bx.w || lon > bx.e) return false; // far away: skip the math
    if (inException(c, lat, lon, true)) return false; // allowed structures (bridges etc.)
    for (let k = 0; k < c.segments.length; k++) {
      const sb = c._segBoxes[k];
      if (lat < sb.s || lat > sb.n || lon < sb.w || lon > sb.e) continue;
      const seg = c.segments[k];
      for (let s = 1; s < seg.length; s++)
        if (ptSegMi(lat, lon, seg[s - 1][0], seg[s - 1][1], seg[s][0], seg[s][1]) < (c.nearMi || NEAR)) return true;
    }
    return false;
  };
  if (coords.length) for (const c of CORRIDORS) wasNear[c.name] = nearCorridorAt(c, coords[0][1], coords[0][0]);
  for (let i = 1; i < coords.length; i++) {
    const [lon, lat] = coords[i];
    const stepMi = haversineMi(coords[i - 1][1], coords[i - 1][0], lat, lon);
    let stepBearing = null; // computed lazily for directional corridors
    for (const c of CORRIDORS) {
      const near = nearCorridorAt(c, lat, lon);
      let counts = near && wasNear[c.name];
      wasNear[c.name] = near;
      if (counts && c.direction) {
        // directional corridor: only riding in the banned bearing range counts
        if (stepBearing == null) {
          const dLon = (lon - coords[i - 1][0]) * Math.cos(lat * Math.PI / 180);
          const dLat = lat - coords[i - 1][1];
          stepBearing = (Math.atan2(dLon, dLat) * 180 / Math.PI + 360) % 360;
        }
        if (!(stepBearing >= c.direction.fromDeg && stepBearing <= c.direction.toDeg)) counts = false;
      }
      if (counts) {
        run[c.name] = (run[c.name] || 0) + stepMi;
        totals[c.name] = (totals[c.name] || 0) + stepMi;
        if (run[c.name] > (hits[c.name] || 0)) hits[c.name] = run[c.name];
        hitPoints.push({ lat, lon });
        (pointsBy[c.name] = pointsBy[c.name] || []).push({ lat, lon });
      } else run[c.name] = 0;
    }
  }
  return { hits, totals, hitPoints, pointsBy };
}
// Per-corridor and per-segment bounding boxes (padded by the match radius),
// computed once - corridorMiles runs for every library route at startup.
function corridorBox(c) {
  if (c._box) return c._box;
  const pad = 0.0004; // ~40 m, more than any nearMi
  const boxOf = pts => {
    let s = 90, w = 180, n = -90, e = -180;
    for (const [lat, lon] of pts) { s = Math.min(s, lat); n = Math.max(n, lat); w = Math.min(w, lon); e = Math.max(e, lon); }
    return { s: s - pad, w: w - pad, n: n + pad, e: e + pad };
  };
  c._segBoxes = c.segments.map(boxOf);
  c._box = boxOf(c.segments.flat());
  return c._box;
}

// Coordinates of sidewalk/footway segments (for targeted repair nogos)
function sidewalkPoints(messages) {
  if (!messages || messages.length < 2) return [];
  const header = messages[0];
  const li = header.indexOf('Longitude'), la = header.indexOf('Latitude'), wt = header.indexOf('WayTags');
  const pts = [];
  for (const m of messages.slice(1)) {
    const tags = m[wt] || '';
    const hw = (tags.match(/highway=([^\s]+)/) || [])[1] || '';
    if (hw === 'footway' || hw === 'pedestrian' || hw === 'steps' || /footway=sidewalk/.test(tags))
      pts.push({ lat: +m[la] / 1e6, lon: +m[li] / 1e6 });
  }
  return pts;
}

// Nogos for BRouter, so the router steers around avoid corridors up front
// (verified: brouter.de honors &polylines= and &nogos=).
// - Straight streets -> one simplified nogo polyline.
// - Corridors with exceptions (Butler trail: MoPac bridge, wishbone bridge,
//   Holly sections stay allowed) -> nogo circles along the way, with gaps at
//   the exception zones so BRouter can still cross there.
// Exceptions: allowed structures (MoPac/wishbone bridges, Holly sections) plus
// a zone around each ACR start - the group gathers on Pfluger Bridge itself.
// forScreen: the safety screen only honours the start zone for corridors
// marked startZoneExempt (the lake trail - the group gathers on the bridge)
// and only at verified starts. Without it (nogo building, via nudging) every
// start zone stays open so BRouter can always leave the start.
function inException(c, lat, lon, forScreen = false) {
  if ((c.exceptions || []).some(e => haversineMi(lat, lon, e.lat, e.lon) <= e.radiusMi)) return true;
  if (forScreen && !c.startZoneExempt) return false;
  return Object.values(START_LOCATIONS)
    .filter(s => !forScreen || s.verified)
    .some(s => haversineMi(lat, lon, s.lat, s.lon) <= 0.15);
}

// Ramer-Douglas-Peucker simplification (tolerance in miles)
function rdp(pts, epsMi) {
  if (pts.length < 3) return pts;
  let maxD = 0, maxI = 0;
  for (let i = 1; i < pts.length - 1; i++) {
    const d = ptSegMi(pts[i][0], pts[i][1], pts[0][0], pts[0][1], pts[pts.length - 1][0], pts[pts.length - 1][1]);
    if (d > maxD) { maxD = d; maxI = i; }
  }
  if (maxD <= epsMi) return [pts[0], pts[pts.length - 1]];
  return [...rdp(pts.slice(0, maxI + 1), epsMi).slice(0, -1), ...rdp(pts.slice(maxI), epsMi)];
}

// Chain-merge OSM way segments that share endpoints, so each corridor becomes
// a few long polylines instead of hundreds of short ones (brouter.de kills
// requests with overly complex nogo payloads).
function mergeSegments(segments) {
  const key = p => p[0].toFixed(5) + ',' + p[1].toFixed(5);
  let chains = segments.map(s => [...s]);
  let merged = true;
  while (merged) {
    merged = false;
    outer:
    for (let i = 0; i < chains.length; i++) {
      for (let j = 0; j < chains.length; j++) {
        if (i === j) continue;
        const a = chains[i], b = chains[j];
        if (key(a[a.length - 1]) === key(b[0])) { chains[i] = [...a, ...b.slice(1)]; }
        else if (key(a[a.length - 1]) === key(b[b.length - 1])) { chains[i] = [...a, ...b.slice(0, -1).reverse()]; }
        else if (key(a[0]) === key(b[b.length - 1])) { chains[i] = [...b, ...a.slice(1)]; }
        else if (key(a[0]) === key(b[0])) { chains[i] = [...b.slice(1).reverse(), ...a]; }
        else continue;
        chains.splice(j, 1);
        merged = true;
        break outer;
      }
    }
  }
  return chains;
}

// Nogo polylines per corridor: chain-merged, split at exception zones,
// aggressively simplified. No weight suffix = absolutely forbidden.
const NOGO_POLYLINES = (() => {
  const lines = [];
  // directional corridors can't be expressed as BRouter nogos (they'd block
  // both directions) - they're enforced by the post-check + repair pass only
  for (const c of CORRIDORS.filter(c => !c.direction)) {
    for (const seg of mergeSegments(c.segments)) {
      let run = [];
      const flush = () => {
        if (run.length >= 2) {
          const simple = rdp(run, 0.012); // ~20m tolerance
          lines.push(simple.map(p => `${p[1]},${p[0]}`).join(','));
        }
        run = [];
      };
      for (const p of seg) {
        if (inException(c, p[0], p[1])) flush();
        else run.push(p);
      }
      flush();
    }
  }
  console.log(`Nogo payload: ${lines.length} polylines, ${lines.join('|').length} chars`);
  return lines.join('|');
})();

function familiarAt(lat, lon) {
  const la = Math.round(lat / CELL), lo = Math.round(lon / CELL);
  for (let a = -1; a <= 1; a++)
    for (let b = -1; b <= 1; b++)
      if (GRID.has(`${la + a}:${lo + b}`)) return true;
  return false;
}

// Primary-road miles on roads the group has NEVER ridden (proven routes use
// plenty of primaries deliberately - those are fine).
function unfamiliarPrimaryMiles(messages) {
  if (!messages || messages.length < 2) return 0;
  const header = messages[0];
  const li = header.indexOf('Longitude'), la = header.indexOf('Latitude');
  const di = header.indexOf('Distance'), wt = header.indexOf('WayTags');
  let mi = 0;
  for (const m of messages.slice(1)) {
    const hw = ((m[wt] || '').match(/highway=([^\s]+)/) || [])[1] || '';
    if (hw !== 'primary' && hw !== 'primary_link' && hw !== 'secondary') continue;
    if (!familiarAt(+m[la] / 1e6, +m[li] / 1e6)) mi += (+m[di] || 0) * M_TO_MI;
  }
  return mi;
}

// ---------------------------------------------------------------------------
// BRouter - calls are serialized (brouter.de's watchdog kills parallel
// requests carrying our large nogo payload) and watchdog kills are retried.
// ---------------------------------------------------------------------------
let brouterQueue = Promise.resolve();
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Custom ACR profile (data/acr.brf): safety.brf with sidewalks/steps/park
// paths heavily penalized, rougher unpaved costs, pricier primaries.
// brouter.de stores uploads temporarily, so re-upload periodically.
let acrProfile = { id: null, at: 0 };
async function ensureAcrProfile() {
  if (acrProfile.id && Date.now() - acrProfile.at < 25 * 60 * 1000) return acrProfile.id;
  try {
    const body = fs.readFileSync(path.join(__dirname, 'data', 'acr.brf'), 'utf-8');
    const res = await fetch(`https://brouter.de/brouter/profile`, {
      method: 'POST', body, headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(20000)
    });
    const j = await res.json();
    if (j.profileid) {
      acrProfile = { id: j.profileid, at: Date.now() };
      console.log(`ACR profile uploaded: ${j.profileid}`);
      return j.profileid;
    }
  } catch (e) { console.log('ACR profile upload failed:', e.message); }
  return 'safety'; // fallback - callers report it (isProfileFallback)
}
async function resolveProfile(p) {
  const allowed = ['acr', 'safety', 'trekking', 'fastbike'];
  const want = allowed.includes(p) ? p : 'acr';
  return want === 'acr' ? await ensureAcrProfile() : want;
}
// True when the leader asked for the ACR profile but routing fell back
const isProfileFallback = (requested, used) => (requested || 'acr') === 'acr' && !String(used).startsWith('custom_');

function brouter(points, profile, extraNogos = [], opts = {}) {
  const run = async () => {
    const lonlats = points.map(p => `${p.lon},${p.lat}`).join('|');
    let url = `${BROUTER_BASE}?lonlats=${lonlats}&profile=${profile}&alternativeidx=0&format=geojson`;
    // user-forced edits (dragged pins) may deliberately override avoid zones;
    // the safety screen still reports the violation afterward
    if (NOGO_POLYLINES && !opts.ignoreNogos) url += `&polylines=${NOGO_POLYLINES}`;
    if (extraNogos.length) url += `&nogos=${extraNogos.map(n => `${n.lon},${n.lat},${n.r || 40}`).join('|')}`;
    for (let attempt = 0; ; attempt++) {
      let res, text;
      try {
        // every call waits in one queue - a hung socket must not stall the
        // whole planner for minutes
        res = await fetch(url, { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(30000) });
        text = await res.text();
      } catch (e) {
        const err = new Error(e.name === 'TimeoutError' ? 'The routing service (brouter.de) timed out - try again in a minute' : `Routing service unreachable: ${e.message}`);
        err.transient = true;
        throw err;
      }
      // brouter.de drops uploaded profiles after a while: forget ours so the
      // next request re-uploads instead of failing until the cache expires
      if (!res.ok && String(profile).startsWith('custom_') && /profile/i.test(text)) acrProfile = { id: null, at: 0 };
      if (res.ok) {
        const f = JSON.parse(text).features[0];
        return {
          coords: f.geometry.coordinates,
          miles: +f.properties['track-length'] * M_TO_MI,
          elevFt: +f.properties['filtered ascend'] * M_TO_FT,
          messages: f.properties.messages || []
        };
      }
      // brouter.de's watchdog kills requests when it's busy - back off and retry
      // ...and rate-limits bursts with 403 "Please, retry later"
      const busy = /watchdog/.test(text) || (res.status === 403 && /retry later/i.test(text));
      if (attempt < 4 && busy) { await sleep(1500 * 2 ** attempt * (res.status === 403 ? 2 : 1)); continue; }
      if (busy) {
        const err = new Error('The routing service (brouter.de) is overloaded right now. Wait a minute and try again.');
        err.transient = true;
        throw err;
      }
      throw new Error(`BRouter ${res.status}: ${text.slice(0, 150)}`);
    }
  };
  const result = brouterQueue.then(() => run()).then(async r => { await sleep(250); return r; });
  brouterQueue = result.catch(() => {});
  return result;
}

// Distance-weighted road-class analysis from BRouter messages
function roadClassMiles(messages) {
  if (!messages || messages.length < 2) return {};
  const header = messages[0];
  const di = header.indexOf('Distance'), wt = header.indexOf('WayTags');
  const out = {};
  for (const m of messages.slice(1)) {
    const hw = ((m[wt] || '').match(/highway=([^\s]+)/) || [])[1] || 'unknown';
    out[hw] = (out[hw] || 0) + (+m[di] || 0) * M_TO_MI;
  }
  return out;
}


// Safety verdict for a candidate loop
// Hard rejects: highways/trunks, riding along a flagged corridor, or big-road
// miles on streets the group has never ridden. Primaries the proven routes
// already use are fine - the group deliberately rides in the road.
// Every finding is a check: { level: block|warn|info, category, title, detail,
// points? }. block = breaks a club safety rule (route is not publishable as
// is); warn = a leader must look; info = good to know. `problems`/`warnings`
// sentences are kept for the classic UI and offline scripts.
function check(level, category, title, detail = '', points = null) {
  const c = { level, category, title, detail };
  if (points && points.length) c.points = thinPoints(points, 12);
  return c;
}
function thinPoints(points, max) {
  if (points.length <= max) return points;
  const step = points.length / max;
  return Array.from({ length: max }, (_, i) => points[Math.floor(i * step)]);
}
// "Cesar Chavez (keep the group off)" -> { short: 'Cesar Chavez', rule: 'keep the group off' }
function corridorLabel(name) {
  const m = name.match(/^(.*?)\s*\((.*)\)\s*$/);
  return m ? { short: m[1], rule: m[2] } : { short: name, rule: '' };
}
function summarizeChecks(checks) {
  const sentence = c => c.detail ? `${c.title} - ${c.detail}` : c.title;
  return {
    problems: checks.filter(c => c.level === 'block').map(sentence),
    warnings: checks.filter(c => c.level !== 'block').map(sentence),
    safe: !checks.some(c => c.level === 'block')
  };
}

function safetyCheck(roadMiles, corridorHits, unfamiliarBigMi, extras = {}) {
  const checks = [];
  const rows = extras.rows || [];
  const rowPts = pred => rows.filter(pred).map(r => ({ lat: r.lat, lon: r.lon }));
  const trunkMi = (roadMiles.trunk || 0) + (roadMiles.motorway || 0) + (roadMiles.motorway_link || 0) + (roadMiles.trunk_link || 0);
  if (trunkMi > 0.02) checks.push(check('block', 'highway', 'Rides on a highway',
    `${trunkMi.toFixed(2)} mi on a highway or highway ramp. The group can't ride there.`,
    rowPts(r => /^(motorway|trunk)/.test(r.hw))));
  const bigPts = () => rowPts(r => /^(primary|primary_link|secondary)$/.test(r.hw) && !familiarAt(r.lat, r.lon));
  if (extras.explore && unfamiliarBigMi > 0.2) checks.push(check('warn', 'roads', 'Uses busy roads the club has never ridden',
    `${unfamiliarBigMi.toFixed(1)} mi on major roads that no past coffee ride uses. Explore mode lets these through: scout them for traffic and shoulders before the ride.`, bigPts()));
  else if (unfamiliarBigMi > 0.6) checks.push(check('block', 'roads', 'Uses busy roads the club has never ridden',
    `${unfamiliarBigMi.toFixed(1)} mi on major roads that no past coffee ride uses. Busy roads the club already rides are fine.`, bigPts()));
  else if (unfamiliarBigMi > 0.2) checks.push(check('warn', 'roads', 'Short stretch on an unfamiliar busy road',
    `${unfamiliarBigMi.toFixed(1)} mi on a major road no past coffee ride uses.`, bigPts()));
  for (const [name, mi] of Object.entries(corridorHits)) {
    const { short, rule } = corridorLabel(name);
    const pts = (extras.corridorPoints || {})[name];
    if (mi > CORRIDOR_FAIL_MI && isWarnCorridor(name)) checks.push(check('warn', 'corridor', `Rides along ${short}`,
      `${mi.toFixed(2)} mi along it. Possible, but${rule ? ` ${rule}` : ' check it with the leaders'}.`, pts));
    else if (mi > CORRIDOR_FAIL_MI) checks.push(check('block', 'corridor', `Rides along ${short}`,
      `${mi.toFixed(2)} mi along it.${rule ? ` Club rule: ${rule}.` : ''}`, pts));
    else if (mi >= CORRIDOR_WARN_MI) checks.push(check('warn', 'corridor', `Touches ${short}`,
      `${mi.toFixed(2)} mi next to it - confirm the route only crosses it.${rule ? ` Club rule: ${rule}.` : ''}`, pts));
  }
  // No sidewalks - the group takes the road, incl. at intersections.
  // Judge by the longest continuous stretch: tiny signalized-crossing
  // connectors are unavoidable, a real sidewalk run is not.
  const walkPts = () => rowPts(r => /^(footway|pedestrian|steps)$/.test(r.hw) || /footway=sidewalk/.test(r.tags));
  if ((extras.sidewalkRunMi || 0) > 0.05) checks.push(check('block', 'sidewalk', 'Uses a sidewalk or footpath',
    `${extras.sidewalkRunMi.toFixed(2)} mi in a row on a sidewalk or path. The group takes the road, including at intersections.`, walkPts()));
  else if ((extras.sidewalkMi || 0) > 0.2) checks.push(check('warn', 'sidewalk', 'Short footpath pieces',
    `${extras.sidewalkMi.toFixed(2)} mi total on short footpath connectors.`, walkPts()));
  // Short easy gravel is tolerable, not desirable
  const gravelPts = () => rowPts(r => /surface=(gravel|fine_gravel|unpaved|dirt|ground|compacted|sand)/.test(r.tags));
  if ((extras.gravelMi || 0) > 1.0) checks.push(check('block', 'gravel', 'Long gravel section',
    `${extras.gravelMi.toFixed(1)} mi of gravel or dirt.`, gravelPts()));
  else if ((extras.gravelMi || 0) > 0.1) checks.push(check('warn', 'gravel', 'Short gravel section',
    `${extras.gravelMi.toFixed(1)} mi of gravel. Short and easy is OK, but not ideal.`, gravelPts()));
  // Highway crossings: proven spots are fine; unproven ones are strongly
  // discouraged but acceptable if they're the best option - leader's call.
  const unknown = (extras.crossings || []).filter(c => !c.familiar);
  const known = (extras.crossings || []).filter(c => c.familiar);
  if (unknown.length) checks.push(check('warn', 'crossing', `Crosses a highway where the club hasn't before`,
    `${unknown.length} crossing${unknown.length > 1 ? 's' : ''} at spots no past coffee ride uses. Check it's a bridge or underpass the group can use, or avoid it from the map.`,
    unknown.map(c => ({ lat: c.lat, lon: c.lon }))));
  if (known.length) checks.push(check('info', 'crossing', `Crosses a highway at ${known.length} proven spot${known.length > 1 ? 's' : ''}`,
    'The club has crossed here before.', known.map(c => ({ lat: c.lat, lon: c.lon }))));
  return { checks, ...summarizeChecks(checks) };
}

// Explore mode: say how much of the route is new ground. Anything past a
// mile of roads no coffee ride has used is Review - nobody has scouted it.
function exploreCheck(coords, miles) {
  const newMi = +(miles * (1 - familiarity(coords))).toFixed(1);
  if (newMi >= 1) return check('warn', 'explore', `About ${newMi} mi on roads no coffee ride has used`,
    'Explore route: the planner checked road types, club rules and crossings, but nobody has ridden these roads with the group. Scout them before publishing.');
  return check('info', 'explore', 'Explore route, mostly on familiar roads',
    `Only about ${newMi} mi is new to the club.`);
}

function arterialCheck(art) {
  if (art.arterialMi > 3) return check('warn', 'arterial', `${art.arterialMi} mi along busy arterials`,
    `Plus ${art.arterialCrossings} arterial crossings. These roads are busy in the morning - less is better.`);
  if (art.arterialMi > 1.5) return check('info', 'arterial', `${art.arterialMi} mi along busy arterials`,
    `Plus ${art.arterialCrossings} arterial crossings.`);
  return null;
}

// Shared tail of every route report: is the coffee stop still there,
// construction on the ride date, and the routing profile actually used.
function contextChecks(coords, shop, pass, ctx = {}) {
  const out = [];
  if (pass.dist > SHOP_REACH_MI) {
    out.push(check('block', 'shop', 'Route no longer reaches the coffee shop',
      `The closest the route gets is ${pass.dist.toFixed(2)} mi away. Undo the last edit or pick another route.`, [{ lat: shop.lat, lon: shop.lon }]));
  }
  // planned routes have fingers cut already; anything left is in a leader's
  // as-ridden file or protected (dragged handle) - point it out, don't cut it
  const fingers = findUturns(coords, [shop]).filter(f => f.lenMi >= 0.05);
  if (fingers.length) {
    const longest = Math.max(...fingers.map(f => f.lenMi));
    out.push(check('warn', 'shape', fingers.length === 1 ? 'Out-and-back on the route' : `${fingers.length} out-and-backs on the route`,
      `The route turns around and rides back the way it came (${fingers.map(f => `${f.lenMi.toFixed(2)} mi at mile ${f.apexMi.toFixed(1)}`).join('; ')}). ACR rides avoid these — a 90-rider U-turn is slow and messy.${longest >= 0.25 ? ' Drag the route to make it a loop.' : ''}`,
      fingers.map(f => f.apex)));
  }
  if (ctx.profileFallback) {
    out.push(check('warn', 'routing', 'Routed without the ACR road rules',
      'The custom ACR routing profile could not be loaded, so new sections used the stock "safety" profile, which is more willing to use sidewalks and park paths. Check new sections closely.'));
  }
  if (ctx.closureData) {
    const on = closures.closuresOnRoute(coords, ctx.closureData);
    out.push(...closures.closureChecks(on, ctx.closureData, ctx.date));
    out.push(...closures.newsChecks(coords, ctx.news));
    return { checks: out, closures: on };
  }
  out.push(check('info', 'construction', 'Construction not checked', 'Pick a ride date to check closures and construction on the route.'));
  return { checks: out, closures: [] };
}

// ---------------------------------------------------------------------------
// Generated-route cache (for GPX download by token)
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Road metadata for BRouter-built sections ("rows"). Proven-route geometry
// carries no road tags, but every section the planner itself routes (shop
// splice, repair patch, polish shortcut, launch connector, reversal rebuild,
// extension, dragged edit) does - so those sections get the full highway /
// unfamiliar-big-road / sidewalk / gravel screen, and the rows travel with the
// route so later edits keep (or clear) the findings.
// ---------------------------------------------------------------------------
let legSeq = 0;
function legRows(leg) {
  const messages = leg && leg.messages;
  if (!messages || messages.length < 2) return [];
  const h = messages[0];
  const li = h.indexOf('Longitude'), la = h.indexOf('Latitude'), di = h.indexOf('Distance'), wt = h.indexOf('WayTags');
  const legId = ++legSeq;
  return messages.slice(1).map(m => {
    const tags = m[wt] || '';
    return {
      lat: +m[la] / 1e6, lon: +m[li] / 1e6, mi: (+m[di] || 0) * M_TO_MI, tags,
      hw: (tags.match(/highway=([^\s]+)/) || [])[1] || 'unknown', legId
    };
  });
}
function nearPolyline(lat, lon, lonLatPts, maxMi) {
  for (let i = 1; i < lonLatPts.length; i++)
    if (ptSegMi(lat, lon, lonLatPts[i - 1][1], lonLatPts[i - 1][0], lonLatPts[i][1], lonLatPts[i][0]) < maxMi) return true;
  return false;
}
// Add new legs to a route's rows; old rows the new leg re-describes (same
// street) are dropped so mileage is not counted twice.
function addLegs(rows, legs) {
  let out = rows || [];
  for (const leg of legs) {
    if (!leg || !leg.coords || leg.coords.length < 2) continue;
    out = out.filter(r => !nearPolyline(r.lat, r.lon, leg.coords, 0.012));
    // trustLine: geometry already proven as ridden (a reversal rebuild follows
    // the original track) - only where the leg leaves it is it a new section
    let rows = legRows(leg);
    if (leg.trustLine) rows = rows.filter(r => !nearPolyline(r.lat, r.lon, leg.trustLine, 0.012));
    out = [...out, ...rows];
  }
  return out;
}
// Allowed structures never count against a route: verified start zones, the
// canonical bridge launch paths, and the trail exceptions (MoPac bridge,
// wishbone bridge, Holly) - these are paths the club rides on purpose.
const LAUNCH_LINES = BRIDGE_LAUNCH
  ? Object.values(BRIDGE_LAUNCH).filter(Array.isArray).map(line => line.map(p => [p[1], p[0]]))
  : [];
function rowExempt(r) {
  if (Object.values(START_LOCATIONS).some(s => s.verified && haversineMi(r.lat, r.lon, s.lat, s.lon) <= 0.15)) return true;
  if (LAUNCH_LINES.some(line => nearPolyline(r.lat, r.lon, line, 0.012))) return true;
  return CORRIDORS.some(c => (c.exceptions || []).some(e => haversineMi(r.lat, r.lon, e.lat, e.lon) <= e.radiusMi));
}
// Rows still on the final geometry (later stages cut spurs, swap in the
// canonical launch, reroute windows)
function liveRows(rows, coords) {
  return (rows || []).filter(r => nearPolyline(r.lat, r.lon, coords, 0.012) && !rowExempt(r));
}
function screenRows(rows) {
  const roadMiles = {};
  let unfamiliarBigMi = 0, sidewalkMi = 0, gravelMi = 0, run = 0, sidewalkRunMi = 0, lastLeg = null;
  for (const r of rows) {
    if (r.legId !== lastLeg) { run = 0; lastLeg = r.legId; }
    roadMiles[r.hw] = (roadMiles[r.hw] || 0) + r.mi;
    if ((r.hw === 'primary' || r.hw === 'primary_link' || r.hw === 'secondary') && !familiarAt(r.lat, r.lon)) unfamiliarBigMi += r.mi;
    const isWalk = r.hw === 'footway' || r.hw === 'pedestrian' || r.hw === 'steps' || /footway=sidewalk/.test(r.tags);
    if (isWalk) { sidewalkMi += r.mi; run += r.mi; sidewalkRunMi = Math.max(sidewalkRunMi, run); }
    else run = 0;
    if (/surface=(gravel|fine_gravel|unpaved|dirt|ground|compacted|sand)/.test(r.tags)) gravelMi += r.mi;
  }
  return { roadMiles, unfamiliarBigMi, sidewalkMi, sidewalkRunMi, gravelMi };
}

const GENERATED = new Map();
function remember(name, coords, rows = [], meta = {}) {
  const token = crypto.randomBytes(8).toString('hex');
  GENERATED.set(token, { name, coords, rows, at: Date.now(), startKey: meta.startKey || null, explore: !!meta.explore });
  if (GENERATED.size > (HOSTED ? 400 : 80)) { // shared by every visitor when hosted
    const oldest = [...GENERATED.entries()].sort((a, b) => a[1].at - b[1].at)[0][0];
    GENERATED.delete(oldest);
  }
  return token;
}

// ---------------------------------------------------------------------------
// Candidate builder: loop start -> arc vias -> shop -> start.
// Shop lands late in the ride because the return leg is the direct safe path.
// ---------------------------------------------------------------------------
async function buildCandidates(start, shop, profile, target, ctx = {}) {
  // pick the club's standard launch corridor for the direction of travel
  const launchFor = bearingDeg => {
    if (!start.launches) return [];
    const b = ((bearingDeg % 360) + 360) % 360;
    return b > 100 && b < 260 ? start.launches.south : start.launches.north;
  };
  const shopBearing = Math.atan2(
    (shop.lon - start.lon) * Math.cos(start.lat * Math.PI / 180),
    shop.lat - start.lat) * 180 / Math.PI;
  const backLaunch = [...launchFor(shopBearing)].reverse(); // return leg: same corridor, reversed
  const back = await brouter([shop, ...backLaunch, start], profile);
  const outTarget = Math.max(1, target - back.miles);
  const direct = await brouter([start, ...launchFor(shopBearing), shop], profile);

  const anchor = { lat: (start.lat + shop.lat) / 2, lon: (start.lon + shop.lon) / 2 };
  // a via inside a nogo makes BRouter reject the whole request - nudge it out
  const nearCorridor = p => {
    for (const c of CORRIDORS) {
      if (c.direction) continue; // directional corridors are fine one way
      if (inException(c, p.lat, p.lon)) continue;
      for (const seg of c.segments)
        for (let s = 1; s < seg.length; s++)
          if (ptSegMi(p.lat, p.lon, seg[s - 1][0], seg[s - 1][1], seg[s][0], seg[s][1]) < 0.06) return true;
    }
    return false;
  };
  const nudgeClear = (p, bearing) => {
    let q = p;
    for (let t = 0; t < 6 && nearCorridor(q); t++) q = offsetPoint(q, bearing, 0.15);
    return q;
  };
  // Keep vias inside club territory: if a via lands where no proven route has
  // ever been (e.g. west of MoPac), pull it back toward the anchor until it
  // sits on familiar ground.
  const inTerritory = p => {
    if (ctx.explore) return p; // explore: let the loop go somewhere new
    let q = p;
    for (let t = 0; t < 8 && !familiarAt(q.lat, q.lon); t++) {
      q = { lat: q.lat + (anchor.lat - q.lat) * 0.22, lon: q.lon + (anchor.lon - q.lon) * 0.22 };
    }
    return q;
  };
  const ROAD_FACTOR = 1.35;
  const arcs = [
    { name: 'North loop', bearing: 0 },
    { name: 'East loop', bearing: 90 },
    { name: 'South loop', bearing: 180 },
    { name: 'West loop', bearing: 270 }
  ];

  // Analyze one out+back pair into a full candidate
  async function analyze(arcName, out, backLeg) {
    const launchLegs = [];
    const coords = await enforceLaunch(removeSpurs([...out.coords, ...backLeg.coords], [shop]), start.key, profile, [shop], launchLegs);
    const { miles: totalMiles, elevFt: totalElevFt } = routeStats(coords);
    // measured on the FINAL geometry with the same rules as adapted routes
    const pass = shopPass(coords, shop);
    const merged = out.messages && out.messages.length ? [...out.messages, ...backLeg.messages.slice(1)] : backLeg.messages;
    const rows = liveRows(addLegs([], [out, backLeg, ...launchLegs]), coords);
    const scr = screenRows(rows);
    const { hits: corridorHits, hitPoints, pointsBy } = corridorMiles(coords);
    const crossings = highwayCrossings(coords);
    const safety = safetyCheck(scr.roadMiles, corridorHits, scr.unfamiliarBigMi,
      { ...scr, rows, crossings, corridorPoints: pointsBy, explore: ctx.explore });
    // watch points: every signal/stop the ride passes through
    const watch = signalsAlong(coords);
    const art = arterialExposure(coords);
    const extra = contextChecks(coords, shop, pass, await ctx);
    const checks = [...safety.checks, arterialCheck(art), ctx.explore && exploreCheck(coords, totalMiles), ...extra.checks].filter(Boolean);
    const sum = summarizeChecks(checks);
    return {
      name: arcName, kind: ctx.explore ? 'explore' : 'generated', coords,
      miles: totalMiles, elevFt: totalElevFt,
      shopAtMi: pass.miles, shopFraction: pass.fraction,
      ...shopEta(pass.miles, pass.elevFt),
      familiarity: familiarity(coords),
      ...art,
      watch, crossings,
      regroups: regroupsNear(coords),
      closures: extra.closures,
      checks, ...sum,
      effort: effortOf(totalMiles, totalElevFt),
      withinEffort: withinEnvelope(totalMiles, totalElevFt),
      _repair: { hitPoints, sidewalks: sidewalkPoints(merged), unprovenX: crossings.filter(x => !x.familiar), bigRoads: unfamiliarBigPoints(merged) },
      token: remember(`ACR ${ctx.explore ? 'explore' : 'loop'} via ${arcName}`, coords, rows, { startKey: start.key, explore: ctx.explore })
    };
  }

  const candidates = await Promise.all(arcs.map(async arc => {
    try {
      const D = direct.miles;
      let r = Math.max(0.7, (outTarget / ROAD_FACTOR - D) / 2.6);
      let out = null, outMi = 0, via1, via2;
      for (let iter = 0; iter < 4; iter++) {
        via1 = nudgeClear(inTerritory(offsetPoint(anchor, arc.bearing - 32, r)), arc.bearing - 32);
        via2 = nudgeClear(inTerritory(offsetPoint(anchor, arc.bearing + 32, r)), arc.bearing + 32);
        out = await brouter([start, ...launchFor(arc.bearing), via1, via2, shop], profile);
        outMi = routeStats(removeSpurs(out.coords, [shop])).miles; // measure AFTER spur cut
        if (Math.abs(outMi - outTarget) <= outTarget * 0.09) break;
        r = Math.max(0.4, Math.min(9, r * Math.pow(outTarget / Math.max(outMi, 1), 1.15)));
      }
      let cand = await analyze(arc.name, out, back);

      // Repair pass: nogo the specific violation points and re-route once.
      if (!cand.safe) {
        const rep = cand._repair;
        const nogos = [
          ...rep.sidewalks.map(p => ({ ...p, r: 35 })),
          ...rep.unprovenX.map(p => ({ ...p, r: 60 })),
          ...rep.bigRoads.filter((_, i) => i % 3 === 0).map(p => ({ ...p, r: 35 })),
          ...rep.hitPoints.filter((_, i) => i % 4 === 0).map(p => ({ ...p, r: 35 }))
        ].filter(n => [start, shop, via1, via2].every(w => haversineMi(n.lat, n.lon, w.lat, w.lon) > 0.1))
         .slice(0, 70);
        if (nogos.length) {
          try {
            const out2 = await brouter([start, ...launchFor(arc.bearing), via1, via2, shop], profile, nogos);
            const back2 = await brouter([shop, ...backLaunch, start], profile, nogos);
            const cand2 = await analyze(arc.name + ' (repaired)', out2, back2);
            if (cand2.problems.length < cand.problems.length) cand = cand2;
          } catch (e) { /* keep original */ }
        }
      }
      delete cand._repair;
      return cand;
    } catch (e) { console.log(`  ${arc.name} failed: ${e.message}`); return null; }
  }));

  const ok = candidates.filter(Boolean);
  // safe first, then least arterial time (busy mornings), then most-familiar
  ok.sort((a, b) => (b.safe - a.safe)
    || (Math.round(a.arterialMi * 2) - Math.round(b.arterialMi * 2))
    || (ctx.explore ? a.familiarity - b.familiarity : b.familiarity - a.familiarity)
    || (Math.abs(a.miles - target) - Math.abs(b.miles - target)));
  return ok;
}

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------
// Nominatim allows ~1 request/second; every lookup goes through this queue.
const geocodeCache = new Map();
let nominatimChain = Promise.resolve();
function nominatim(q) {
  const run = nominatimChain.then(async () => {
    const url = `${NOMINATIM_BASE}?format=json&limit=1&countrycodes=us&viewbox=-98.05,30.55,-97.45,30.05&q=${encodeURIComponent(q)}`;
    let res;
    try {
      res = await fetch(url, { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(15000) });
    } catch (e) {
      throw new Error('The address lookup service did not respond - try again');
    } finally { await sleep(1100); }
    if (!res.ok) throw new Error(`Address lookup failed (Nominatim ${res.status})`);
    const data = await res.json();
    return data.length ? { lat: +data[0].lat, lon: +data[0].lon, display: data[0].display_name } : null;
  });
  nominatimChain = run.catch(() => {});
  return run;
}

// Business names rarely match OpenStreetMap, so a free-text query is tried as
// given, then as its address part, then without suite numbers / zip.
function geocodeVariants(q) {
  q = String(q || '').trim();
  const out = [q];
  const firstComma = q.indexOf(',');
  if (firstComma > 0 && /^\D/.test(q) && /\d/.test(q.slice(firstComma))) out.push(q.slice(firstComma + 1).trim());
  for (const v of [...out]) {
    const simpler = v.replace(/\s*(#|suite|ste\.?|unit|bldg\.?|building)\s*[\w-]+/gi, '').replace(/\s+\d{5}(-\d{4})?\s*$/, '').trim();
    if (simpler !== v) out.push(simpler);
  }
  if (!/austin|tx\b|texas/i.test(q)) out.push(`${q}, Austin, TX`);
  return [...new Set(out.filter(Boolean))];
}

async function geocode(q) {
  const key = String(q || '').trim().toLowerCase();
  if (!key) return null;
  if (geocodeCache.has(key)) return geocodeCache.get(key);
  const shop = SHOP_INDEX.get(key);
  if (shop && shop.lat != null) return { lat: shop.lat, lon: shop.lon, display: shop.address };
  let hit = null;
  for (const v of geocodeVariants(q)) {
    hit = await nominatim(v);
    if (hit) break;
  }
  if (geocodeCache.size > 500) geocodeCache.delete(geocodeCache.keys().next().value);
  if (hit) geocodeCache.set(key, hit);
  return hit;
}

// Past shops: coordinates are looked up once by street address and kept in
// data/shop-coords.json, so picking a shop from the list never waits on (or
// fails at) the lookup service.
const SHOP_COORDS_PATH = path.join(__dirname, 'data', 'shop-coords.json');
const shopCoordKey = s => `${s.name}|${s.address}`.toLowerCase();
const SHOP_INDEX = new Map();
(function attachShopCoords() {
  let saved = {};
  try { saved = JSON.parse(fs.readFileSync(SHOP_COORDS_PATH, 'utf-8')); } catch { /* first run */ }
  for (const s of SHOPS) {
    const c = saved[shopCoordKey(s)];
    if (c && c.lat != null) { s.lat = c.lat; s.lon = c.lon; }
    else if (c && c.failed) s.lookupFailed = true;
    SHOP_INDEX.set(`${s.name}, ${s.address}`.toLowerCase(), s);
    SHOP_INDEX.set(s.address.toLowerCase(), s);
  }
})();
async function fillShopCoords() {
  const todo = SHOPS.filter(s => s.lat == null && !s.lookupFailed);
  if (!todo.length) return;
  console.log(`Looking up ${todo.length} shop addresses in the background (~${Math.ceil(todo.length * 1.2 / 60)} min)`);
  let saved = {};
  try { saved = JSON.parse(fs.readFileSync(SHOP_COORDS_PATH, 'utf-8')); } catch { /* first run */ }
  let n = 0;
  for (const s of todo) {
    let hit = null;
    try {
      for (const v of geocodeVariants(s.address)) { hit = await nominatim(v); if (hit) break; }
      if (!hit) hit = await nominatim(`${s.name}, Austin, TX`);
    } catch (e) {
      console.warn(`shop lookup paused (${e.message}) - retrying in 10 min`);
      setTimeout(() => fillShopCoords().catch(() => {}), 10 * 60 * 1000);
      break;
    }
    if (hit && haversineMi(hit.lat, hit.lon, 30.27, -97.74) < 25) { s.lat = hit.lat; s.lon = hit.lon; saved[shopCoordKey(s)] = { lat: hit.lat, lon: hit.lon }; }
    else { s.lookupFailed = true; saved[shopCoordKey(s)] = { failed: true }; }
    if (++n % 10 === 0 || n === todo.length) {
      const tmp = SHOP_COORDS_PATH + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(saved, null, 1));
      fs.renameSync(tmp, SHOP_COORDS_PATH);
    }
  }
  console.log(`Shop lookup done: ${SHOPS.filter(s => s.lat != null).length}/${SHOPS.length} located`);
}

app.use(express.json({ limit: '50kb' }));

app.get('/api/config', (req, res) => {
  res.json({
    starts: Object.values(START_LOCATIONS).map(({ key, name, lat, lon, verified }) => ({ key, name, lat, lon, verified })),
    envelope: ENVELOPE,
    ride: { rollOut: '7:00', coffeeWindow: '8:00–8:35' },
    canCurate: ADMIN,
    corridors: CORRIDORS.map(c => ({ name: c.name, ...corridorLabel(c.name), direction: c.direction ? 'one direction only' : null, caution: c.level === 'warn' })),
    library: {
      routes: LIBRARY.length,
      coffeeRoutes: LIBRARY.filter(r => r.tier === 'coffee').length,
      byStart: Object.fromEntries(Object.keys(START_LOCATIONS).map(k => [k, LIBRARY.filter(r => r.tier === 'coffee' && r.startKey === k).length]))
    }
  });
});

// Where the club has ridden: the coffee rides that define "familiar" for the
// checks (same set as the familiarity grid), simplified for drawing. Rebuilt
// when the curation changes which rides count.
let riddenCache = null;
app.get('/api/ridden', (req, res) => {
  const rides = LIBRARY.filter(r => r.coffeeLike);
  const key = rides.map(r => r.id).join(',');
  if (!riddenCache || riddenCache.key !== key) {
    const round = v => Math.round(v * 1e5) / 1e5;
    riddenCache = {
      key,
      body: {
        rides: rides.length,
        lines: rides.map(r => rdp(r.pts.map(p => [p[1], p[0]]), 0.004).map(p => [round(p[0]), round(p[1])]))
      }
    };
  }
  res.set('Cache-Control', 'private, max-age=600');
  res.json(riddenCache.body);
});

// Closures and city notices for a ride date (also warms the cache while the
// leader fills in the rest of the form)
app.get('/api/closures', async (req, res) => {
  const date = String(req.query.date || '');
  const [data, news] = await Promise.all([closures.closuresForDate(date), closures.cityNews()]);
  res.json({
    date, errors: data.errors, fetchedAt: data.fetchedAt,
    counts: {
      events: data.items.filter(i => i.kind === 'event').length,
      fullClosures: data.items.filter(i => i.impact === 'full').length,
      laneClosures: data.items.filter(i => i.impact === 'partial').length
    },
    news: news.items.map(n => ({ title: n.title, url: n.url, date: n.date, landmarks: n.landmarks.map(l => l.name) })),
    newsError: news.error
  });
});

app.get('/api/shops', (req, res) => res.json(SHOPS.map(({ name, branch, address, visits, closed, lat, lon }) => ({ name, branch, address, visits, closed, lat, lon }))));

app.get('/api/geocode', async (req, res) => {
  try {
    const hit = await geocode(req.query.q || '');
    if (!hit) return res.status(404).json({ error: `Couldn't find "${String(req.query.q || '').slice(0, 80)}" on the map. Try the street address, e.g. "2312 Morelos St".` });
    res.json(hit);
  } catch (e) { res.status(502).json({ error: e.message }); }
});

// Adapt a proven route to a new shop: splice a short detour into the track.
const MAX_SPLICE_MI = 1.2; // a base route must pass this close to the shop
async function adaptRoute(route, shop, profile, ctx = {}) {
    const { dist } = minDistToRoute(route, shop.lat, shop.lon);
    if (dist > MAX_SPLICE_MI) throw new Error(`route passes ${dist.toFixed(1)} mi from shop - too far to splice`);

    // The coffee stop belongs LATE in the ride. Consider every pass the track
    // makes near the shop (clusters of near points) in both directions, and
    // pick the splice point with the latest ride-fraction.
    function bestSplice(pts) {
      const near = [];
      for (let i = 0; i < pts.length; i++) {
        const d = haversineMi(pts[i][1], pts[i][0], shop.lat, shop.lon);
        if (d <= dist + 0.25) near.push({ i, d });
      }
      const clusters = [];
      for (const n of near) {
        const last = clusters[clusters.length - 1];
        if (last && n.i - last.end <= 20) { last.end = n.i; if (n.d < last.d) { last.d = n.d; last.i = n.i; } }
        else clusters.push({ i: n.i, end: n.i, d: n.d });
      }
      return clusters.length ? clusters[clusters.length - 1].i : null; // latest pass
    }
    const legs = []; // every BRouter-built section, for the new-section screen
    const fwd = route.pts, rev = [...route.pts].reverse();
    const fi = bestSplice(fwd), ri = bestSplice(rev);
    // how far into the ride (by miles, not point count) a splice index sits
    const frac = (pts, i) => {
      if (i == null) return -1;
      const total = routeStats(pts).miles;
      return total > 0 ? routeStats(pts.slice(0, i + 1)).miles / total : -1;
    };
    // A route that already rides to the shop's door is the leader's file and is
    // never reversed or rebuilt - only a back-half stub trim (below).
    const asRidden = dist < 0.05;
    const useReversed = !asRidden && frac(rev, ri) > frac(fwd, fi);
    let pts = useReversed ? rev : fwd;
    if (useReversed) {
      // A naively reversed track breaks one-ways and direction-specific side
      // paths (unsafe/illegal riding). Rebuild the reversed direction through
      // BRouter, pinned to the same corridor with waypoints every ~0.7 mi, so
      // the router applies one-way and side-path rules for the new direction.
      const wpts = [{ lat: pts[0][1], lon: pts[0][0] }];
      let acc = 0;
      for (let i = 1; i < pts.length - 1; i++) {
        acc += haversineMi(pts[i - 1][1], pts[i - 1][0], pts[i][1], pts[i][0]);
        if (acc >= 0.7) { acc = 0; wpts.push({ lat: pts[i][1], lon: pts[i][0] }); }
      }
      wpts.push({ lat: pts[pts.length - 1][1], lon: pts[pts.length - 1][0] });
      try {
        const legal = await brouter(wpts, profile, [], { ignoreNogos: true });
        pts = legal.coords;
        legs.push({ ...legal, trustLine: route.pts });
      } catch (e) { /* keep naive reversal; the REVERSED flag still warns */ }
    }
    const idx = useReversed ? bestSplice(pts) : fi;
    if (idx == null) throw new Error('could not place the shop on this route');

    // Replace a WIDE section of the track with upstream -> shop -> downstream,
    // so the loop flows THROUGH the shop's street instead of dead-ending on a
    // finger. If the in/out legs still overlap (same street), widen and retry.
    const walk = (from, dir, miles) => {
      let k = from, acc = 0;
      while (k + dir >= 0 && k + dir < pts.length && acc < miles) {
        acc += haversineMi(pts[k][1], pts[k][0], pts[k + dir][1], pts[k + dir][0]);
        k += dir;
      }
      return k;
    };
    let a, b, legIn, legOut;
    const EMPTY_LEG = { coords: [], miles: 0, messages: [] };
    if (asRidden) {
      a = idx; b = idx; legIn = EMPTY_LEG; legOut = EMPTY_LEG;
    } else
    for (const sep of [0.7, 1.15]) {
      a = walk(idx, -1, sep);
      b = walk(idx, +1, sep);
      const pa = { lat: pts[a][1], lon: pts[a][0] };
      const pb = { lat: pts[b][1], lon: pts[b][0] };
      legIn = await brouter([pa, shop], profile);
      legOut = await brouter([shop, pb], profile);
      // overlap fraction: how much of the inbound leg the outbound reuses
      let overlapHits = 0, samples = 0;
      const step = Math.max(1, Math.floor(legIn.coords.length / 40));
      for (let k = 0; k < legIn.coords.length; k += step) {
        samples++;
        const [lon, lat] = legIn.coords[k];
        if (legOut.coords.some(c => haversineMi(c[1], c[0], lat, lon) < 0.02)) overlapHits++;
      }
      if (samples === 0 || overlapHits / samples < 0.5) break; // distinct in/out streets
    }

    // assemble, then cut fingers (proven routes + splices can have them too);
    // the shop detour itself is protected from the cut
    legs.push(legIn, legOut);
    let coords = asRidden ? [...pts] : [...pts.slice(0, a + 1), ...legIn.coords, ...legOut.coords, ...pts.slice(b)];
    if (!asRidden) coords = removeSpurs(coords, [shop]);
    // As-ridden reuse for a DIFFERENT shop: the base route still carries the
    // turn-in to its own coffee stop (e.g. the Fairmont stub on the Good
    // Things route). Coffee always sits in the back half of an ACR ride, so
    // cut dead-end out-and-backs there; a long turn-in (0.15 mi+) is cut
    // wherever it is, since the old stop can sit just before halfway. The new
    // shop is protected and short turnarounds stay as the leader drew them.
    let oldStubMi = 0;
    if (asRidden) {
      const total = routeStats(coords).miles;
      let h = 0, acc = 0;
      while (h < coords.length - 1 && acc < total / 2) {
        acc += haversineMi(coords[h][1], coords[h][0], coords[h + 1][1], coords[h + 1][0]);
        h++;
      }
      const tail = cutUturns(removeSpurs(coords.slice(h), [shop]), [shop]);
      // turn-ins of 0.15 mi+ anywhere are stubs to places this ride isn't
      // going; shorter ones (regroup-lot loops) stay and get flagged
      const trimmed = cutUturns([...coords.slice(0, h), ...tail], [shop], 0.15);
      if (trimmed.length < coords.length) {
        oldStubMi = total - routeStats(trimmed).miles;
        coords = trimmed;
      }
    }

    // Auto-repair: proven routes may ride roads since flagged (e.g. Stassney) -
    // patch those sections away instead of just failing the screen.
    let { hits: corridorHits, hitPoints } = corridorMiles(coords);
    const violated = Object.entries(corridorHits).filter(([n, mi]) => mi > CORRIDOR_FAIL_MI && !isWarnCorridor(n));
    if (!asRidden && violated.length && hitPoints.length) {
      const clusters = [];
      for (const p of hitPoints) {
        if (!clusters.some(c => haversineMi(c.lat, c.lon, p.lat, p.lon) < 0.35)) clusters.push({ ...p, r: 150 });
        if (clusters.length >= 6) break;
      }
      try {
        const patchLegs = [];
        const patched = await patchGeometry(coords, clusters, profile, [shop], 1.1, patchLegs);
        const re = corridorMiles(patched);
        // compare like with like: failing miles before vs failing miles after
        const failingMi = hits => Object.entries(hits).filter(([n, mi]) => mi > CORRIDOR_FAIL_MI && !isWarnCorridor(n)).reduce((s, [, mi]) => s + mi, 0);
        if (failingMi(re.hits) < failingMi(corridorHits)) { coords = patched; corridorHits = re.hits; legs.push(...patchLegs); }
      } catch (e) { /* keep original */ }
    }

    if (!asRidden) {
      coords = await polishGeometry(coords, profile, [shop], [], legs);
      coords = await enforceLaunch(coords, route.startKey, profile, [shop], legs); // canonical goes on LAST, verbatim
    }
    // Screen the FINAL geometry: polish and the launch connector (which routes
    // with the avoid corridors switched off) both run after the repair pass.
    const corr = corridorMiles(coords);
    const { miles, elevFt } = routeStats(coords);
    const pass = shopPass(coords, shop); // latest close pass, final geometry
    const crossings = highwayCrossings(coords);
    // full screen on the sections the planner routed itself (the proven
    // sections carry no road tags and are trusted as ridden)
    const rows = liveRows(addLegs([], legs), coords);
    const scr = screenRows(rows);
    const safety = safetyCheck(scr.roadMiles, corr.hits, scr.unfamiliarBigMi,
      { ...scr, rows, crossings, corridorPoints: corr.pointsBy });
    const checks = [...safety.checks];
    if (oldStubMi > 0.005) checks.push(check('warn', 'route', 'Trimmed the old coffee stop',
      `Removed ${oldStubMi.toFixed(2)} mi of out-and-back from the back half of the base route (where it turned in to its own coffee shop). Check the map there.`));
    // watch points: every signal/stop the ride passes through (geometric -
    // works on the proven sections which carry no BRouter metadata)
    const watch = signalsAlong(coords);
    const art = arterialExposure(coords);
    ctx = await ctx; // may be a promise: construction data loads alongside routing
    if (ctx.fallbackBase) checks.push(check('warn', 'route', 'Based on a ride that isn\'t a usual coffee route',
      'No regular coffee route passes this shop, so this one was used instead. Review it carefully.'));
    const extra = contextChecks(coords, shop, pass, ctx);
    checks.push(arterialCheck(art), ...extra.checks);
    const allChecks = checks.filter(Boolean);
    const name = asRidden ? `${route.name} (as ridden)` : `${route.name} → adapted${useReversed ? ' (REVERSED - review turns!)' : ''}`;
    return {
      name, kind: asRidden ? 'as-ridden' : 'adapted',
      base: route.name, baseId: route.id, reversed: useReversed, miles, elevFt,
      shopAtMi: pass.miles, shopFraction: pass.fraction,
      ...shopEta(pass.miles, pass.elevFt),
      spliceMi: +(legIn.miles + legOut.miles).toFixed(2),
      distToShop: +dist.toFixed(2),
      familiarity: familiarity(coords),
      ...art,
      watch, crossings,
      regroups: regroupsNear(coords),
      closures: extra.closures,
      checks: allChecks, ...summarizeChecks(allChecks),
      effort: effortOf(miles, elevFt),
      withinEffort: withinEnvelope(miles, elevFt),
      geometry: coords,
      token: remember(name, coords, rows, { startKey: route.startKey })
    };
}

// Context shared by every report for one plan or edit: construction for the
// ride date, city notices, and whether routing fell back to the stock profile.
async function planContext(req, profile) {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.date || '')) ? String(req.query.date) : null;
  const [closureData, news] = date
    ? await Promise.all([closures.closuresForDate(date), closures.cityNews()])
    : [null, null];
  return { date, closureData, news, profileFallback: isProfileFallback(req.query.profile, profile) };
}

app.get('/api/adapt', async (req, res) => {
  try {
    const route = LIBRARY.find(r => r.id === req.query.routeId);
    if (!route) return res.status(404).json({ error: 'route not found' });
    const shop = { lat: +req.query.lat, lon: +req.query.lon };
    if (isNaN(shop.lat) || isNaN(shop.lon)) return res.status(400).json({ error: 'bad shop coords' });
    const profile = await resolveProfile(req.query.profile);
    res.json(await adaptRoute(route, shop, profile, planContext(req, profile)));
  } catch (e) { res.status(e.message.includes('too far') ? 400 : 502).json({ error: e.message }); }
});

// Library-first planner: snap to the closest proven coffee-ride routes FROM
// THE CHOSEN START and splice the shop in; loops routed from scratch (from
// that same start) only when no proven route fits.
app.get('/api/plan', async (req, res) => {
  try {
    const start = START_LOCATIONS[req.query.start];
    if (!start) return res.status(400).json({ error: 'unknown start' });
    const shop = { lat: +req.query.lat, lon: +req.query.lon };
    if (isNaN(shop.lat) || isNaN(shop.lon)) return res.status(400).json({ error: 'bad shop coords' });
    const profile = await resolveProfile(req.query.profile);
    const target = Math.min(30, Math.max(5, +req.query.target || ENVELOPE.medianMiles));
    // construction + news load while the routes are being built
    const ctxBase = planContext(req, profile);
    const explore = req.query.explore === '1';

    const seen = new Set();
    // A route from another meeting spot would publish the wrong start - the
    // base route MUST start where the leader said the ride starts.
    const fromStart = r => r.startKey === start.key;
    const measure = r => { const m = effectiveDistToShop(r, shop.lat, shop.lon); return { r, d: m.eff, rawD: m.dist }; };
    const near = x => x.rawD <= MAX_SPLICE_MI && x.d <= MAX_SPLICE_MI;
    let usingFallback = false;
    // Explore skips the library: the point is a route the club hasn't ridden
    let poolRanked = explore ? [] : LIBRARY.filter(r => r.tier === 'coffee' && fromStart(r)).map(measure).filter(near);
    if (!poolRanked.length && !explore) {
      usingFallback = true;
      poolRanked = LIBRARY.filter(r => r.tier === 'other' && fromStart(r)).map(measure).filter(near);
    }
    const ranked = poolRanked
      .map(x => ({ ...x, envFit: withinEnvelope(x.r.miles, x.r.elevFt) }))
      .sort((a, b) => (b.envFit - a.envFit) || (a.d - b.d))
      // the library holds duplicate shares of some routes - keep one per name
      .filter(x => { const k = x.r.name.trim().toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; })
      .slice(0, 3);

    const ctx = ctxBase.then(c => ({ ...c, fallbackBase: usingFallback }));
    const adapted = [];
    let outage = null;
    for (const x of ranked) {
      try { adapted.push(await adaptRoute(x.r, shop, profile, ctx)); }
      catch (e) { if (e.transient) outage = e; console.log(`  adapt "${x.r.name}" failed: ${e.message}`); }
    }
    // Proven rides exist but the routing service is down: say so. Falling back
    // to from-scratch loops would quietly swap good routes for worse ones.
    if (!adapted.length && ranked.length && outage) return res.status(503).json({ error: outage.message });
    const ctxDone = await ctx;
    const meta = {
      start, shop, profile, target, envelope: ENVELOPE, minShopFraction: MIN_SHOP_FRACTION,
      date: ctxDone.date,
      construction: ctxDone.closureData ? { checked: true, errors: ctxDone.closureData.errors, fetchedAt: ctxDone.closureData.fetchedAt } : { checked: false }
    };
    if (adapted.length) return res.json({ mode: 'proven', ...meta, candidates: adapted });

    const candidates = await buildCandidates(start, shop, profile, target, { ...ctxDone, explore });
    if (!candidates.length) return res.status(502).json({ error: explore ? 'Couldn\'t route any new loops to this shop. Try again in a minute.' : 'no proven route nearby and all generation attempts failed' });
    res.json({
      mode: explore ? 'explore' : 'generated', ...meta,
      note: explore
        ? `Explore mode: new loops from ${start.name}, not pulled back onto roads the club already rides.`
        : `No proven coffee ride from ${start.name} passes near this shop, so these loops were routed from scratch.`,
      candidates: candidates.map(c => ({ ...c, coords: undefined, geometry: c.coords }))
    });
  } catch (e) { res.status(502).json({ error: e.message }); }
});

// Re-route an existing generated/adapted route around user-excluded points
// (e.g. "avoid this highway crossing"): patch a window of the geometry around
// each avoid point with BRouter + a nogo circle there.
app.get('/api/refactor', async (req, res) => {
  try {
    const g = GENERATED.get(req.query.token);
    if (!g) return res.status(404).json({ error: 'route expired - regenerate first' });
    const shop = { lat: +req.query.shoplat, lon: +req.query.shoplon };
    if (isNaN(shop.lat) || isNaN(shop.lon)) return res.status(400).json({ error: 'bad shop coords' });
    const profile = await resolveProfile(req.query.profile);
    const avoidPts = (req.query.avoid || '').split('|').map(s => {
      const [lon, lat] = s.split(',').map(Number);
      return { lat, lon };
    }).filter(p => !isNaN(p.lat) && !isNaN(p.lon));
    if (!avoidPts.length) return res.status(400).json({ error: 'no avoid points' });

    const legs = [];
    let coords = await patchGeometry(g.coords, avoidPts.map(p => ({ ...p, r: 200 })), profile, [shop], 0.6, legs);
    if (!legs.length) {
      return res.status(422).json({ error: 'Couldn\'t re-route around that spot: it is too close to the coffee stop, or the route doesn\'t pass there anymore.' });
    }
    coords = await polishGeometry(coords, profile, [shop], avoidPts.map(p => ({ ...p, r: 200 })), legs);
    coords = await enforceLaunch(coords, g.startKey, profile, [shop], legs);
    const name = g.name.replace(/( \(rerouted\))?$/, ' (rerouted)');
    res.json(await routeReport(name, coords, shop, addLegs(g.rows, legs), planContext(req, profile), g));
  } catch (e) { res.status(502).json({ error: e.message }); }
});

// Full analysis of an arbitrary route geometry (shared by every edit)
async function routeReport(name, coords, shop, rows = [], ctx = {}, from = {}) {
  ctx = await ctx;
  const { miles, elevFt } = routeStats(coords);
  const pass = shopPass(coords, shop);
  const corr = corridorMiles(coords);
  const crossings = highwayCrossings(coords);
  // same screen as a fresh route: rows = road metadata of every BRouter-built
  // section still on this geometry (carried over from the route being edited)
  const live = liveRows(rows, coords);
  const scr = screenRows(live);
  const safety = safetyCheck(scr.roadMiles, corr.hits, scr.unfamiliarBigMi,
    { ...scr, rows: live, crossings, corridorPoints: corr.pointsBy, explore: from.explore });
  const art = arterialExposure(coords);
  const extra = contextChecks(coords, shop, pass, ctx);
  const checks = [...safety.checks, arterialCheck(art), from.explore && exploreCheck(coords, miles), ...extra.checks].filter(Boolean);
  return {
    name, miles, elevFt,
    shopAtMi: pass.miles, shopFraction: pass.fraction,
    ...shopEta(pass.miles, pass.elevFt),
    familiarity: familiarity(coords),
    ...art,
    watch: signalsAlong(coords),
    crossings,
    regroups: regroupsNear(coords),
    closures: extra.closures,
    checks, ...summarizeChecks(checks),
    effort: effortOf(miles, elevFt),
    withinEffort: withinEnvelope(miles, elevFt),
    geometry: coords,
    token: remember(name, coords, live, { startKey: from.startKey, explore: from.explore })
  };
}

// Extend a route's mileage: bulge a window of the PRE-shop section outward
// through familiar territory, so coffee stays late in the ride.
app.get('/api/extend', async (req, res) => {
  try {
    const g = GENERATED.get(req.query.token);
    if (!g) return res.status(404).json({ error: 'route expired - regenerate first' });
    const shop = { lat: +req.query.shoplat, lon: +req.query.shoplon };
    if (isNaN(shop.lat) || isNaN(shop.lon)) return res.status(400).json({ error: 'bad shop coords' });
    const profile = await resolveProfile(req.query.profile);
    const addMiles = Math.min(6, Math.max(0.5, +req.query.addMiles || 2));

    const pts = g.coords;
    const baseMiles = routeStats(pts).miles;
    // anchor the bulge around the middle of the pre-shop section
    const preMiles = shopPass(pts, shop).miles;
    const mid = walkMiles(pts, 0, 1, preMiles * 0.5);
    const win = clampWindow(pts, walkMiles(pts, mid, -1, 0.8), walkMiles(pts, mid, 1, 0.8), mid, [shop]);
    if (!win) return res.status(422).json({ error: 'The coffee stop is too close to the start to add miles before it. Drag the route instead.' });
    const { a, b } = win;
    const A = { lat: pts[a][1], lon: pts[a][0] }, B = { lat: pts[b][1], lon: pts[b][0] };
    const axis = Math.atan2((B.lon - A.lon) * Math.cos(A.lat * Math.PI / 180), B.lat - A.lat) * 180 / Math.PI;
    const midPt = { lat: (A.lat + B.lat) / 2, lon: (A.lon + B.lon) / 2 };

    let bestRoute = null;
    for (const side of [90, -90]) {
      let r = Math.max(0.5, addMiles / 2.4);
      for (let iter = 0; iter < 3; iter++) {
        let via = offsetPoint(midPt, axis + side, r);
        // pull into club territory (explore routes may go somewhere new)
        for (let t = 0; t < 8 && !g.explore && !familiarAt(via.lat, via.lon); t++)
          via = { lat: via.lat + (midPt.lat - via.lat) * 0.22, lon: via.lon + (midPt.lon - via.lon) * 0.22 };
        try {
          const seg = await brouter([A, via, B], profile);
          // protect the bulge's via - an out-and-back extension is still an
          // intentional extension, not a finger to cut
          const candidate = removeSpurs([...pts.slice(0, a), ...seg.coords, ...pts.slice(b + 1)], [shop, via]);
          const gained = routeStats(candidate).miles - baseMiles;
          if (gained > 0.3 && (!bestRoute || Math.abs(gained - addMiles) < Math.abs(bestRoute.gained - addMiles))) {
            bestRoute = { coords: candidate, gained, seg };
          }
          if (gained >= addMiles * 0.7 && gained <= addMiles * 1.5) break;
          r = Math.max(0.3, Math.min(5, r * Math.pow(addMiles / Math.max(gained, 0.2), 0.8)));
        } catch (e) { break; }
      }
      if (bestRoute && Math.abs(bestRoute.gained - addMiles) < addMiles * 0.35) break;
    }
    if (!bestRoute) return res.status(502).json({ error: 'Couldn\'t find a clean way to add miles here. Try dragging the route out instead.' });
    const name = g.name.replace(/( \(extended\))?$/, ' (extended)');
    const legs = [bestRoute.seg];
    const coords = await enforceLaunch(bestRoute.coords, g.startKey, profile, [shop], legs);
    res.json(await routeReport(name, coords, shop, addLegs(g.rows, legs), planContext(req, profile), g));
  } catch (e) { res.status(502).json({ error: e.message }); }
});

// Drag-to-edit: reroute a window of the route through a user-dragged point.
app.get('/api/dragvia', async (req, res) => {
  try {
    const g = GENERATED.get(req.query.token);
    if (!g) return res.status(404).json({ error: 'route expired - regenerate first' });
    const shop = { lat: +req.query.shoplat, lon: +req.query.shoplon };
    const from = { lat: +req.query.fromlat, lon: +req.query.fromlon }; // where they grabbed the route
    const to = { lat: +req.query.tolat, lon: +req.query.tolon };       // where they dropped it
    for (const p of [shop, from, to]) if (isNaN(p.lat) || isNaN(p.lon)) return res.status(400).json({ error: 'bad coords' });
    const profile = await resolveProfile(req.query.profile);

    const pts = g.coords;
    let bi = 0, best = Infinity;
    for (let i = 0; i < pts.length; i++) {
      const d = haversineMi(pts[i][1], pts[i][0], from.lat, from.lon);
      if (d < best) { best = d; bi = i; }
    }
    if (best > 0.15) return res.status(400).json({ error: 'grab point is not on the route' });
    // window scales with how far the point was dragged, and never reaches
    // into the coffee stop (that would silently cut it out of the ride)
    const dragDist = haversineMi(from.lat, from.lon, to.lat, to.lon);
    const span = Math.min(2.5, Math.max(0.6, dragDist * 1.3));
    const win = clampWindow(pts, walkMiles(pts, bi, -1, span), walkMiles(pts, bi, 1, span), bi, [shop]);
    if (!win) return res.status(422).json({ error: 'That handle is right at the coffee stop - grab the route a little farther from the shop.' });
    const { a, b } = win;
    // a dragged pin is an explicit user decision - it may override avoid zones
    // (Zilker etc.); the safety screen still reports what it touches
    const seg = await brouter([{ lat: pts[a][1], lon: pts[a][0] }, to, { lat: pts[b][1], lon: pts[b][0] }], profile, [], { ignoreNogos: true });
    const legs = [seg];
    let coords = removeSpurs([...pts.slice(0, a), ...seg.coords, ...pts.slice(b + 1)], [shop, to]);
    coords = await polishGeometry(coords, profile, [shop, to], [], legs);
    coords = await enforceLaunch(coords, g.startKey, profile, [shop, to], legs);
    res.json(await routeReport(g.name.replace(/( \(edited\))?$/, ' (edited)'), coords, shop, addLegs(g.rows, legs), planContext(req, profile), g));
  } catch (e) { res.status(502).json({ error: e.message }); }
});

// Demo: a low-stakes spot to demonstrate dragging. Finds a point on the route
// in a quiet neighborhood (no arterial nearby, away from the start and the
// shop) where a parallel street one block over has been ridden by past coffee
// rides, so the demo's drag moves the ride onto a known street.
let demoIdx = null;
function demoLibraryIndex() {
  const key = LIBRARY.filter(r => r.coffeeLike).length + ':' + LIBRARY.length;
  if (demoIdx && demoIdx.key === key) return demoIdx;
  const cell = 0.002, idx = new Map();
  for (const r of LIBRARY) {
    if (!r.coffeeLike) continue;
    for (let i = 1; i < r.pts.length; i++) {
      const [lon0, lat0] = r.pts[i - 1], [lon, lat] = r.pts[i];
      if (haversineMi(lat0, lon0, lat, lon) < 0.004) continue;
      const k = `${Math.round(lat / cell)}:${Math.round(lon / cell)}`;
      if (!idx.has(k)) idx.set(k, []);
      idx.get(k).push([lat, lon, bearingDeg(lat0, lon0, lat, lon)]);
    }
  }
  return (demoIdx = { key, cell, idx });
}
const angleDiff = (a, b) => { const d = Math.abs(((a - b) % 360 + 360) % 360); return d > 180 ? 360 - d : d; };
const lineDiff = (a, b) => Math.min(angleDiff(a, b), angleDiff(a, b + 180)); // streets have no direction

app.get('/api/demo-edit', async (req, res) => {
  try {
    const g = GENERATED.get(req.query.token);
    if (!g) return res.status(404).json({ error: 'route expired' });
    const shop = { lat: +req.query.shoplat, lon: +req.query.shoplon };
    const profile = await resolveProfile(req.query.profile);
    const pts = g.coords, start = { lat: pts[0][1], lon: pts[0][0] };
    const cum = [0];
    for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + haversineMi(pts[i - 1][1], pts[i - 1][0], pts[i][1], pts[i][0]));
    const total = cum[cum.length - 1];
    const at = mi => { const i = cum.findIndex(c => c >= mi); return i < 0 ? pts.length - 1 : i; };
    const quiet = (lat, lon) => { const a = nearestArterial(lat, lon); return !a || a.d > 0.06; };
    const nearRoute = (lat, lon, mi, skipMi) => pts.some((q, j) => Math.abs(cum[j] - mi) > skipMi && haversineMi(lat, lon, q[1], q[0]) < 0.12);
    const { cell, idx } = demoLibraryIndex();
    const cands = [];
    for (let mi = total * 0.2; mi <= total * 0.8; mi += 0.04) {
      const i = at(mi), [lon, lat] = pts[i];
      if (haversineMi(lat, lon, shop.lat, shop.lon) < 0.6 || haversineMi(lat, lon, start.lat, start.lon) < 0.6) continue;
      if (!quiet(lat, lon)) continue;
      // the route must run straight here, so "one street over" is well defined
      const pa = pts[at(mi - 0.06)], pb = pts[at(mi + 0.06)];
      const b1 = bearingDeg(pa[1], pa[0], lat, lon), b2 = bearingDeg(lat, lon, pb[1], pb[0]);
      if (angleDiff(b1, b2) > 20) continue;
      // and pass here only once (a loop doubling back nearby makes the drag ambiguous)
      if (nearRoute(lat, lon, mi, 0.8)) continue;
      let best = null;
      const ca = Math.round(lat / cell), co = Math.round(lon / cell);
      for (let da = -1; da <= 1; da++) for (let dc = -1; dc <= 1; dc++) {
        for (const [qlat, qlon, qb] of idx.get(`${ca + da}:${co + dc}`) || []) {
          const d = haversineMi(lat, lon, qlat, qlon);
          if (d < 0.06 || d > 0.14) continue;
          if (lineDiff(qb, b1) > 20) continue;                                  // a parallel street
          const across = angleDiff(bearingDeg(lat, lon, qlat, qlon), b1);
          if (across < 65 || across > 115) continue;                           // straight across, not ahead
          if (!quiet(qlat, qlon)) continue;
          if (pts.some(q => haversineMi(qlat, qlon, q[1], q[0]) < 0.045)) continue; // really a different street
          const score = Math.abs(d - 0.09) + Math.abs(mi / total - 0.45) * 0.2;
          if (!best || score < best.score) best = { score, i, mi, from: { lat, lon }, to: { lat: qlat, lon: qlon } };
        }
      }
      if (best) cands.push(best);
    }
    cands.sort((a, b) => a.score - b.score);
    // Route the top few the way a drag would (same window as /api/dragvia) and
    // keep the first that just shifts over a block: the new stretch stays
    // within ~600 ft of the old one and adds at most a third of a mile.
    const deadline = Date.now() + 6000; // the demo is waiting; a busy router means use the fallback
    for (const c of cands.slice(0, 6)) {
      if (Date.now() > deadline) break;
      const win = clampWindow(pts, walkMiles(pts, c.i, -1, 0.6), walkMiles(pts, c.i, 1, 0.6), c.i, [shop]);
      if (!win) continue;
      const old = pts.slice(win.a, win.b + 1);
      let seg;
      try { seg = await brouter([{ lat: pts[win.a][1], lon: pts[win.a][0] }, c.to, { lat: pts[win.b][1], lon: pts[win.b][0] }], profile, [], { ignoreNogos: true }); }
      catch { continue; }
      const local = seg.coords.every(q => old.some(o => haversineMi(q[1], q[0], o[1], o[0]) < 0.12));
      const added = routeStats(seg.coords).miles - (cum[win.b] - cum[win.a]);
      if (local && added > -0.1 && added < 0.35) {
        return res.json({ found: true, from: c.from, to: c.to, atMi: +c.mi.toFixed(2), addedMi: +added.toFixed(2) });
      }
    }
    res.json({ found: false, tried: Math.min(6, cands.length) });
  } catch (e) { res.status(502).json({ error: e.message }); }
});

// Remove a dragged via: reroute its window directly (no via), i.e. "delete point"
app.get('/api/dropvia', async (req, res) => {
  try {
    const g = GENERATED.get(req.query.token);
    if (!g) return res.status(404).json({ error: 'route expired - regenerate first' });
    const shop = { lat: +req.query.shoplat, lon: +req.query.shoplon };
    const at = { lat: +req.query.lat, lon: +req.query.lon };
    for (const p of [shop, at]) if (isNaN(p.lat) || isNaN(p.lon)) return res.status(400).json({ error: 'bad coords' });
    const profile = await resolveProfile(req.query.profile);
    const pts = g.coords;
    let bi = 0, best = Infinity;
    for (let i = 0; i < pts.length; i++) {
      const d = haversineMi(pts[i][1], pts[i][0], at.lat, at.lon);
      if (d < best) { best = d; bi = i; }
    }
    if (best > 0.2) return res.status(400).json({ error: 'That point is no longer on the route.' });
    const win = clampWindow(pts, walkMiles(pts, bi, -1, 0.9), walkMiles(pts, bi, 1, 0.9), bi, [shop]);
    if (!win) return res.status(422).json({ error: 'That point is right at the coffee stop - use Undo instead.' });
    const { a, b } = win;
    const seg = await brouter([{ lat: pts[a][1], lon: pts[a][0] }, { lat: pts[b][1], lon: pts[b][0] }], profile);
    const legs = [seg];
    let coords = removeSpurs([...pts.slice(0, a), ...seg.coords, ...pts.slice(b + 1)], [shop]);
    coords = await polishGeometry(coords, profile, [shop], [], legs);
    coords = await enforceLaunch(coords, g.startKey, profile, [shop], legs);
    res.json(await routeReport(g.name.replace(/( \(edited\))?$/, ' (edited)'), coords, shop, addLegs(g.rows, legs), planContext(req, profile), g));
  } catch (e) { res.status(502).json({ error: e.message }); }
});

// Manual curation: mark a route as not-a-coffee-route (or restore it).
// POST only - it writes to disk, so a stray link or <img> must not trigger it.
app.post('/api/curate', (req, res) => {
  if (!ADMIN) return res.status(403).json({ error: 'The route list is read-only. Ask the planner maintainer to hide or restore a route.' });
  const body = req.body || {};
  const r = LIBRARY.find(x => x.id === body.id);
  if (!r) return res.status(404).json({ error: 'route not found' });
  const status = body.status === 'coffee' ? 'coffee' : 'excluded';
  const next = { ...CURATION, [r.id]: status };
  try {
    // write-then-rename so a crash mid-write can't leave a corrupt file
    const tmp = `${CURATION_PATH}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 1));
    fs.renameSync(tmp, CURATION_PATH);
  } catch (e) {
    return res.status(500).json({ error: `Couldn't save the change: ${e.message}` });
  }
  CURATION = next;
  r.tier = status;
  r.coffeeLike = status === 'coffee';
  rebuildFamiliarity();
  res.json({ id: r.id, name: r.name, tier: r.tier });
});

app.get('/api/nearby', (req, res) => {
  const lat = +req.query.lat, lon = +req.query.lon;
  if (isNaN(lat) || isNaN(lon)) return res.status(400).json({ error: 'bad coords' });
  const maxMi = +req.query.maxMi || 0.35;
  const startKey = req.query.start || null;
  const hits = LIBRARY
    .filter(r => r.tier !== 'excluded')
    .map(r => { const m = effectiveDistToShop(r, lat, lon); return { r, d: m.eff, rawD: m.dist }; })
    .filter(x => x.rawD <= maxMi)
    .sort((a, b) => (a.r.tier === 'coffee' ? 0 : 1) - (b.r.tier === 'coffee' ? 0 : 1) || a.d - b.d)
    .slice(0, 12)
    .map(x => ({
      id: x.r.id, name: x.r.name, tier: x.r.tier,
      miles: +x.r.miles.toFixed(1), elevFt: Math.round(x.r.elevFt),
      distToShopMi: +x.rawD.toFixed(2),
      effectiveMi: +x.d.toFixed(2), // includes river/expressway barrier penalties
      startKey: x.r.startKey,
      matchesStart: startKey ? x.r.startKey === startKey : null,
      withinEnvelope: withinEnvelope(x.r.miles, x.r.elevFt)
    }));
  res.json(hits);
});

app.get('/api/library/:id', (req, res) => {
  const r = LIBRARY.find(x => x.id === req.params.id);
  if (!r) return res.status(404).json({ error: 'not found' });
  res.json({ id: r.id, name: r.name, miles: r.miles, elevFt: r.elevFt, coords: r.pts });
});

app.get('/api/library/:id/gpx', (req, res) => {
  const r = LIBRARY.find(x => x.id === req.params.id);
  if (!r) return res.status(404).json({ error: 'not found' });
  res.setHeader('Content-Type', 'application/gpx+xml');
  res.setHeader('Content-Disposition', `attachment; filename="${r.name.replace(/[^\w\- ]/g, '') || 'route'}.gpx"`);
  // some shared files say gravel_biking / Skateboard - Strava should see a ride
  const gpx = fs.readFileSync(path.join(__dirname, 'routes', r.id + '.gpx'), 'utf-8')
    .replace(/(<trk>[\s\S]*?)<type>[^<]*<\/type>/, '$1<type>cycling</type>');
  res.send(gpx);
});

app.get('/api/gpx', (req, res) => {
  const g = GENERATED.get(req.query.token);
  if (!g) return res.status(404).json({ error: 'expired - regenerate the route' });
  const name = xmlEscape(String(req.query.name || g.name).slice(0, 120));
  const pts = g.coords.map(c =>
    `      <trkpt lat="${(+c[1]).toFixed(6)}" lon="${(+c[0]).toFixed(6)}">${c[2] != null ? `<ele>${c[2]}</ele>` : ''}</trkpt>`
  ).join('\n');
  const gpx = `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="ACR Route Planner" xmlns="http://www.topografix.com/GPX/1/1">
  <metadata><name>${name}</name></metadata>
  <trk>
    <name>${name}</name>
    <type>cycling</type>
    <trkseg>
${pts}
    </trkseg>
  </trk>
</gpx>`;
  res.setHeader('Content-Type', 'application/gpx+xml');
  const file = String(req.query.name || g.name).replace(/[^\w\- ]/g, '').trim().slice(0, 100) || 'ACR route';
  res.setHeader('Content-Disposition', `attachment; filename="${file}.gpx"`);
  res.send(gpx);
});

app.use(express.static(path.join(__dirname, 'public')));

// exported for offline checks (node -e "require('./server.js')" does not listen)
module.exports = { preferElectricDriveReturn, nearestArterial, snapSidewalksToRoad, geocodeVariants, findUturns, cutUturns, LIBRARY, CORRIDORS, BRIDGE_LAUNCH, GRID, corridorMiles, safetyCheck, legRows, addLegs, liveRows, screenRows, highwayCrossings, familiarAt, CORRIDOR_FAIL_MI, CORRIDOR_WARN_MI };
if (require.main === module) {
  const url = `http://localhost:${PORT}`;
  // The Start Planner launchers set ACR_OPEN_BROWSER=1 so a double-click
  // ends with the planner open in the default browser.
  const openBrowser = () => {
    if (process.env.ACR_OPEN_BROWSER !== '1') return;
    const cmd = process.platform === 'win32' ? `start "" "${url}"` : process.platform === 'darwin' ? `open "${url}"` : `xdg-open "${url}"`;
    require('child_process').exec(cmd, () => {});
  };
  const server = app.listen(PORT, HOST, () => {
    console.log(`ACR Route Planner at ${url}${ADMIN ? ' | ADMIN (route list editable)' : ''}${HOSTED ? ' | HOSTED (access code on, rate limits on)' : ''} | ${SHOPS.length} shops | ${LIBRARY.length} proven routes | ${CORRIDORS.length} avoid corridors`);
    console.log('Leave this window open while you use the planner. Close it (or press Ctrl+C) to stop.');
    openBrowser();
  });
  server.on('error', e => {
    if (e.code !== 'EADDRINUSE') throw e;
    console.log(`Port ${PORT} is already in use: the planner is probably already running in another window. Opening ${url}`);
    openBrowser();
    setTimeout(() => process.exit(0), 1500);
  });
  // warm the construction cache for this week's ride
  const d = new Date(); d.setDate(d.getDate() + ((5 - d.getDay() + 7) % 7));
  const friday = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  closures.closuresForDate(friday); closures.cityNews();
  setTimeout(() => fillShopCoords().catch(e => console.warn('shop lookup:', e.message)), 3000);
}
