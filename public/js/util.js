// Small shared helpers. Geometry arrays from the server are [lon, lat, ele].

export const $ = id => document.getElementById(id);

export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return node;
}

export function haversineMi(lat1, lon1, lat2, lon2) {
  const R = 3958.8, p = Math.PI / 180;
  const a = Math.sin((lat2 - lat1) * p / 2) ** 2 +
    Math.cos(lat1 * p) * Math.cos(lat2 * p) * Math.sin((lon2 - lon1) * p / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

// Cumulative distance (mi) per geometry point
export function cumulativeMiles(geom) {
  const out = [0];
  for (let i = 1; i < geom.length; i++) {
    out.push(out[i - 1] + haversineMi(geom[i - 1][1], geom[i - 1][0], geom[i][1], geom[i][0]));
  }
  return out;
}

export function bearingDeg(a, b) {
  const dLon = (b[0] - a[0]) * Math.cos(b[1] * Math.PI / 180);
  return Math.atan2(dLon, b[1] - a[1]) * 180 / Math.PI;
}

// The ride is on Fridays: default to today if it's Friday, else the next one.
export function nextFriday(from = new Date()) {
  const d = new Date(from.getFullYear(), from.getMonth(), from.getDate());
  d.setDate(d.getDate() + ((5 - d.getDay() + 7) % 7));
  return isoDate(d);
}
export function isoDate(d) {
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
export function prettyDate(iso) {
  if (!iso) return '';
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
}

export const fmtMi = n => `${(+n).toFixed(1)} mi`;
export const fmtFt = n => `${Math.round(n).toLocaleString()} ft`;

// Difficulty on the club's single budget: effort = miles + feet/100.
// Bands come from the ride history (p10-p90 of 136 rides: 14.8-25.3).
export function difficulty(effort) {
  if (effort == null) return { peppers: 0, label: 'Unknown' };
  if (effort <= 15) return { peppers: 1, label: 'Easy' };
  if (effort <= 18.5) return { peppers: 2, label: 'Moderate' };
  if (effort <= 22) return { peppers: 3, label: 'Typical Friday' };
  if (effort <= 26) return { peppers: 4, label: 'Hard' };
  return { peppers: 5, label: 'Very hard' };
}

// Base route names carry pipeline suffixes ("→ adapted (REVERSED - review
// turns!)", "(as ridden)", "(edited)") - show the clean name plus tags instead.
export function routeIdentity(c) {
  const raw = c.base || c.name || 'Route';
  const tags = [];
  const kind = c.kind || (/\(as ridden\)/.test(c.name) ? 'as-ridden'
    : c.base ? 'adapted' : 'generated');
  if (kind === 'as-ridden' && !c.edited) tags.push({ text: 'As ridden', tone: 'good', tip: 'This proven route already passes the shop - geometry kept exactly as the leader drew it.' });
  if (kind === 'adapted') tags.push({ text: 'Adapted', tone: 'neutral', tip: 'A proven route with the coffee shop spliced into the loop.' });
  if (kind === 'explore') tags.push({ text: 'Explore', tone: 'warn', tip: 'Routed from scratch and allowed onto roads the club hasn\'t ridden. Scout new sections before publishing.' });
  if (kind === 'generated') tags.push({ text: 'Generated', tone: 'warn', tip: 'No proven route passes near this shop, so this loop was routed from scratch. Review every turn.' });
  if (c.reversed) tags.push({ text: 'Reversed', tone: 'warn', tip: 'Ridden in the opposite direction from the original. Check turns and one-way streets.' });
  if (c.edited) tags.push({ text: 'Edited', tone: 'neutral', tip: 'You changed this route with the editing tools. Undo steps back through every edit.' });
  const name = kind === 'generated' || kind === 'explore' ? (c.name || 'New loop').replace(/^ACR (loop|explore) via /, '') : raw;
  return { name, tags, kind };
}

export function debounce(fn, ms) {
  let t;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}
