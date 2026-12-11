// Route-shape audit: finds fingers (out-and-backs) in planned routes.
//
//   node tools/audit-fingers.js                 # audit a spread of shops
//   node tools/audit-fingers.js --library       # audit the proven-route GPX files themselves
//
// A finger is a U-turn (heading reverses >150 deg within ~30 m) followed by
// the route retracing itself. U-turns within 0.15 mi of the coffee shop are
// the coffee stop and are not counted. Needs the server on localhost:5050.
'use strict';
const fs = require('fs');
const path = require('path');

const BASE = process.env.ACR_URL || 'http://localhost:5050';
const R = 3958.8;
const rad = d => d * Math.PI / 180;
function hav(lat1, lon1, lat2, lon2) {
  const a = Math.sin(rad(lat2 - lat1) / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(rad(lon2 - lon1) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}
function bearing(a, b) {
  const y = Math.sin(rad(b.lon - a.lon)) * Math.cos(rad(b.lat));
  const x = Math.cos(rad(a.lat)) * Math.sin(rad(b.lat)) - Math.sin(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.cos(rad(b.lon - a.lon));
  return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
}
const angDiff = (a, b) => { const d = Math.abs(a - b) % 360; return d > 180 ? 360 - d : d; };

// resample a [lon,lat] polyline every `step` miles
function resample(coords, step = 0.006) {
  const out = [{ lat: coords[0][1], lon: coords[0][0], mi: 0 }];
  let carry = 0, total = 0;
  for (let k = 1; k < coords.length; k++) {
    const a = { lat: coords[k - 1][1], lon: coords[k - 1][0] }, b = { lat: coords[k][1], lon: coords[k][0] };
    const d = hav(a.lat, a.lon, b.lat, b.lon);
    let t = step - carry;
    while (t <= d) {
      const f = t / d;
      out.push({ lat: a.lat + (b.lat - a.lat) * f, lon: a.lon + (b.lon - a.lon) * f, mi: total + t });
      t += step;
    }
    carry = d - (t - step);
    total += d;
  }
  return out;
}

function findFingers(coords, shop) {
  const s = resample(coords);
  const W = 5; // ~30 m each side
  const fingers = [];
  for (let k = W; k < s.length - W; k++) {
    const hin = bearing(s[k - W], s[k]), hout = bearing(s[k], s[k + W]);
    if (angDiff(hin, hout) < 150) continue;
    // retrace length: walk back from the apex while the route has a matching point on the way out
    let m = 1;
    while (k - m >= 0 && k + m < s.length) {
      const p = s[k - m];
      let near = Infinity;
      for (let q = k; q <= Math.min(s.length - 1, k + 2 * m + 8); q++) near = Math.min(near, hav(p.lat, p.lon, s[q].lat, s[q].lon));
      if (near > 0.0125) break; // 20 m
      m++;
    }
    const len = s[k].mi - s[k - m + 1].mi;
    const nearShop = shop ? hav(s[k].lat, s[k].lon, shop.lat, shop.lon) < 0.15 : false;
    fingers.push({ at: s[k].mi, lat: +s[k].lat.toFixed(5), lon: +s[k].lon.toFixed(5), lenMi: +len.toFixed(3), nearShop, startMi: s[0] && hav(s[k].lat, s[k].lon, s[0].lat, s[0].lon) });
    k += Math.max(W, m); // skip the rest of this turnaround
  }
  return { fingers, retraces: findRetraces(s, shop), totalMi: s[s.length - 1].mi };
}

// Stretches ridden twice (either direction), outside the coffee-shop block:
// lollipop stems, out-and-backs, loops on a stick. Grid-bucketed.
function findRetraces(s, shop) {
  const cell = 0.0002, grid = new Map();
  const key = (a, b) => `${a}:${b}`;
  s.forEach((p, i) => {
    const k = key(Math.round(p.lat / cell), Math.round(p.lon / cell));
    if (!grid.has(k)) grid.set(k, []);
    grid.get(k).push(i);
  });
  const twice = s.map((p, i) => {
    if (shop && hav(p.lat, p.lon, shop.lat, shop.lon) < 0.15) return false;
    const a = Math.round(p.lat / cell), b = Math.round(p.lon / cell);
    for (let da = -1; da <= 1; da++) for (let db = -1; db <= 1; db++) {
      for (const j of grid.get(key(a + da, b + db)) || []) {
        if (Math.abs(s[j].mi - p.mi) > 0.08 && hav(p.lat, p.lon, s[j].lat, s[j].lon) < 0.009) return true;
      }
    }
    return false;
  });
  const runs = [];
  let st = -1;
  for (let i = 0; i <= s.length; i++) {
    if (i < s.length && twice[i]) { if (st < 0) st = i; continue; }
    if (st >= 0) {
      const len = s[i - 1].mi - s[st].mi;
      if (len >= 0.1) runs.push({ from: +s[st].mi.toFixed(2), to: +s[i - 1].mi.toFixed(2), lenMi: +len.toFixed(2), lat: +s[st].lat.toFixed(5), lon: +s[st].lon.toFixed(5) });
      st = -1;
    }
  }
  // each doubled stretch appears twice (once per pass); report the first pass
  const out = [];
  for (const r of runs) if (!out.some(o => hav(o.lat, o.lon, r.lat, r.lon) < 0.05 || Math.abs(o.lenMi - r.lenMi) < 0.03 && r.from > o.to)) out.push(r);
  return out;
}

async function getJSON(url) {
  const res = await fetch(url);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || res.status);
  return body;
}

function describe(f, totalMi) {
  const where = f.startMi < 0.4 ? 'near START' : f.at > totalMi - 0.6 || f.at < 0.6 ? 'launch/return' : 'mid-route';
  return `${f.lenMi.toFixed(2)} mi finger at mile ${f.at.toFixed(1)} (${f.lat}, ${f.lon}) ${where}`;
}

async function auditLibrary() {
  const dir = path.join(__dirname, '..', 'routes');
  const { LIBRARY } = require('../server.js');
  let withFingers = 0;
  for (const r of LIBRARY.filter(r => r.tier === 'coffee')) {
    const { fingers, totalMi } = findFingers(r.coords, null);
    const real = fingers.filter(f => f.lenMi >= 0.03);
    if (real.length) withFingers++;
    console.log(`${real.length ? '✗' : '✓'} ${r.name} (${r.startKey || '?'}, ${totalMi.toFixed(1)} mi)${real.length ? '' : ''}`);
    for (const f of real) console.log(`    ${describe(f, totalMi)}`);
  }
  console.log(`\n${withFingers} coffee-tier library routes contain U-turn fingers (these may be real turnarounds at the shop)`);
}

async function auditPlans(cases) {
  const rows = [];
  for (const c of cases) {
    let p;
    try {
      p = await getJSON(`${BASE}/api/plan?start=${c.start}&lat=${c.lat}&lon=${c.lon}&date=2026-12-11&profile=acr`);
    } catch (e) { console.log(`! ${c.name} from ${c.start}: ${e.message}`); continue; }
    console.log(`\n== ${c.name} from ${c.start} (${p.mode})`);
    for (const cand of p.candidates) {
      const { fingers, totalMi } = findFingers(cand.geometry, p.shop);
      const bad = fingers.filter(f => !f.nearShop && f.lenMi >= 0.03);
      rows.push({ shop: c.name, start: c.start, route: cand.name, kind: cand.kind, reversed: cand.reversed, fingers: bad });
      console.log(`${bad.length ? '✗' : '✓'} [${cand.kind}${cand.reversed ? ', reversed' : ''}] ${cand.name} — ${totalMi.toFixed(1)} mi, ${bad.length} finger(s)`);
      for (const f of bad) console.log(`    ${describe(f, totalMi)}`);
    }
  }
  const n = rows.length, bad = rows.filter(r => r.fingers.length).length;
  console.log(`\nSUMMARY: ${bad}/${n} candidates have at least one finger (${rows.reduce((s, r) => s + r.fingers.length, 0)} total)`);
  const byWhere = {};
  for (const r of rows) for (const f of r.fingers) { const w = f.startMi < 0.4 ? 'start' : 'elsewhere'; byWhere[w] = (byWhere[w] || 0) + 1; }
  console.log('by location:', JSON.stringify(byWhere));
  return rows;
}

if (require.main === module) {
  (async () => {
    if (process.argv.includes('--library')) return auditLibrary();
    const casesFile = process.argv[2];
    const cases = casesFile ? JSON.parse(fs.readFileSync(casesFile, 'utf-8')) : [
      { name: 'Merit (S Lamar)', start: 'bridge', lat: 30.2558, lon: -97.7631 }
    ];
    const rows = await auditPlans(cases);
    if (process.env.AUDIT_OUT) fs.writeFileSync(process.env.AUDIT_OUT, JSON.stringify(rows, null, 1));
  })().catch(e => { console.error(e); process.exit(1); });
}
module.exports = { findFingers };
