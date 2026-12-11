// Thin wrapper over the local server's JSON API.

async function getJSON(url, init) {
  let res;
  try {
    res = await fetch(url, init);
  } catch (e) {
    throw new Error('Could not reach the planner server. Is it still running?');
  }
  let body = null;
  try { body = await res.json(); } catch (e) { /* non-JSON error page */ }
  // Hosted copy: the sign-in ran out. Back to the code page, keeping the plan.
  if (res.status === 401 && body && body.signIn) {
    location.href = '/login?next=' + encodeURIComponent(location.pathname + location.search) + location.hash;
  }
  if (!res.ok) throw new Error((body && body.error) || `Request failed (${res.status})`);
  return body;
}

const qs = params => new URLSearchParams(
  Object.fromEntries(Object.entries(params).filter(([, v]) => v != null && v !== ''))
).toString();

export const api = {
  config: () => getJSON('/api/config'),
  shops: () => getJSON('/api/shops'),
  ridden: () => getJSON('/api/ridden'),
  geocode: q => getJSON(`/api/geocode?${qs({ q })}`),
  plan: p => getJSON(`/api/plan?${qs(p)}`),
  nearby: p => getJSON(`/api/nearby?${qs(p)}`),
  library: id => getJSON(`/api/library/${encodeURIComponent(id)}`),
  adapt: p => getJSON(`/api/adapt?${qs(p)}`),
  refactor: p => getJSON(`/api/refactor?${qs(p)}`),
  extend: p => getJSON(`/api/extend?${qs(p)}`),
  dragvia: p => getJSON(`/api/dragvia?${qs(p)}`),
  dropvia: p => getJSON(`/api/dropvia?${qs(p)}`),
  curate: body => getJSON('/api/curate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  closures: p => getJSON(`/api/closures?${qs(p)}`),
  gpxUrl: p => `/api/gpx?${qs(p)}`,
  libraryGpxUrl: id => `/api/library/${encodeURIComponent(id)}/gpx`
};
