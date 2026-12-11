// Hosted mode: a shared access code in front of the whole planner, plus rate
// limits so one visitor (or a script) can't hog the free routing service.
//
// Turned on by setting ACR_ACCESS_CODE. Run locally without it and none of
// this applies (the planner only listens on your own computer then).
//
//   ACR_ACCESS_CODE     the code riders type (any letter case works)
//   ACR_SESSION_SECRET  random string that signs the "already signed in" cookie;
//                       keep it the same across restarts so riders stay signed in
//   ACR_TRUST_PROXY=1   behind a hosting proxy (Fly.io, Render...): take the
//                       visitor's IP from X-Forwarded-For for lockouts and limits
//
// The check runs on the server for every request (pages, scripts, API), so
// guessing URLs gets nowhere without the code.
const crypto = require('crypto');
const express = require('express');

const COOKIE = 'acr_access';
const SESSION_DAYS = 30;
const FAIL_WINDOW_MS = 15 * 60 * 1000;
const FAILS_PER_IP = 5;      // wrong codes per IP per 15 min before a lockout
const FAILS_GLOBAL = 100;    // wrong codes from everyone per 15 min (spread-out guessing)

const norm = s => String(s || '').trim().toUpperCase();
const sha = s => crypto.createHash('sha256').update(s).digest();

function readCookie(req, name) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) {
      try { return decodeURIComponent(part.slice(i + 1).trim()); } catch { return ''; }
    }
  }
  return '';
}

// Only same-site paths: never redirect off the planner after sign-in.
function safeNext(next) {
  const s = String(next || '/');
  return s.startsWith('/') && !s.startsWith('//') && !s.startsWith('/\\') && !/[\r\n]/.test(s) && !s.startsWith('/login') ? s : '/';
}
function safeHash(h) {
  const s = String(h || '');
  return /^#[^\s<>"]{0,600}$/.test(s) ? s : '';
}

function loginPage({ error = '', next = '/' } = {}) {
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>ACR Route Planner</title>
<link rel="icon" type="image/png" href="/img/acr-logo.png">
<style>
  :root { --green: #2b452c; --ink: #111; --muted: #606060; --line: #d8d8d8; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #f4f2ec; color: var(--ink);
         font: 16px/1.45 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; padding: 24px; }
  main { width: 100%; max-width: 360px; background: #fff; border: 1px solid var(--line); border-radius: 12px; padding: 28px 24px; }
  img { display: block; width: 72px; height: 72px; margin: 0 auto 12px; }
  h1 { margin: 0 0 4px; font-size: 22px; text-align: center; font-style: italic; font-weight: 800; }
  p { margin: 0 0 20px; text-align: center; color: var(--muted); font-size: 14px; }
  label { display: block; font-weight: 600; font-size: 14px; margin-bottom: 6px; }
  input { width: 100%; font: inherit; padding: 10px 12px; border: 1px solid #bbb; border-radius: 8px; text-transform: uppercase; letter-spacing: .08em; }
  input:focus { outline: 2px solid var(--green); outline-offset: 1px; border-color: var(--green); }
  button { width: 100%; margin-top: 14px; font: inherit; font-weight: 700; padding: 11px; border: 0; border-radius: 8px; background: var(--green); color: #fff; cursor: pointer; }
  button:hover { filter: brightness(1.15); }
  .error { margin: 12px 0 0; color: #a32020; font-size: 14px; text-align: left; }
</style>
</head>
<body>
<main>
  <img src="/img/acr-logo.png" alt="">
  <h1>ACR Route Planner</h1>
  <p>For Austin Coffee Ride leaders. Enter the club's access code.</p>
  <form method="post" action="/login" autocomplete="off">
    <label for="code">Access code</label>
    <input id="code" name="code" type="password" required autofocus maxlength="100" autocapitalize="characters" spellcheck="false">
    <input type="hidden" name="next" value="${esc(next)}">
    <input type="hidden" name="hash" id="hash" value="">
    <button type="submit">Open the planner</button>
    ${error ? `<p class="error" role="alert">${esc(error)}</p>` : ''}
  </form>
</main>
<script>document.getElementById('hash').value = location.hash;</script>
</body>
</html>`;
}

function createGate({ code, secret }) {
  const want = sha(norm(code));
  // Signing key covers the code too, so changing the code signs everyone out.
  const key = crypto.createHmac('sha256', secret || crypto.randomBytes(32)).update('acr-gate|' + norm(code)).digest();
  const sign = exp => crypto.createHmac('sha256', key).update(String(exp)).digest('base64url');
  const isSignedIn = req => {
    const [exp, sig] = readCookie(req, COOKIE).split('.');
    if (!exp || !sig || !(+exp > Date.now())) return false;
    const good = Buffer.from(sign(exp));
    const got = Buffer.from(sig);
    return got.length === good.length && crypto.timingSafeEqual(got, good);
  };

  const fails = new Map(); // ip -> [time, ...]
  let globalFails = [];
  const recent = list => list.filter(t => t > Date.now() - FAIL_WINDOW_MS);
  const lockedOut = ip => recent(fails.get(ip) || []).length >= FAILS_PER_IP || recent(globalFails).length >= FAILS_GLOBAL;
  const noteFail = ip => {
    fails.set(ip, [...recent(fails.get(ip) || []), Date.now()]);
    globalFails = [...recent(globalFails), Date.now()];
    if (fails.size > 5000) for (const [k, v] of fails) if (!recent(v).length) fails.delete(k);
  };

  const router = express.Router();
  // The login page shows the logo before sign-in; nothing else is public.
  const PUBLIC = new Set(['/img/acr-logo.png', '/favicon.ico', '/robots.txt']);

  router.get('/robots.txt', (req, res) => res.type('text/plain').send('User-agent: *\nDisallow: /\n'));

  router.get('/login', (req, res) => {
    if (isSignedIn(req)) return res.redirect(302, safeNext(req.query.next));
    res.set('Cache-Control', 'no-store').type('html').send(loginPage({ next: safeNext(req.query.next) }));
  });

  router.post('/login', express.urlencoded({ extended: false, limit: '2kb' }), (req, res) => {
    const ip = req.ip || 'unknown';
    const next = safeNext(req.body && req.body.next);
    res.set('Cache-Control', 'no-store');
    if (lockedOut(ip)) {
      return res.status(429).type('html').send(loginPage({ next, error: 'Too many wrong codes. Wait 15 minutes and try again.' }));
    }
    const ok = crypto.timingSafeEqual(sha(norm(req.body && req.body.code)), want);
    if (!ok) {
      noteFail(ip);
      return res.status(401).type('html').send(loginPage({ next, error: "That's not the code. Ask a ride leader for it." }));
    }
    fails.delete(ip);
    const exp = Date.now() + SESSION_DAYS * 86400 * 1000;
    res.cookie(COOKIE, `${exp}.${sign(exp)}`, {
      httpOnly: true, sameSite: 'lax', secure: req.secure, path: '/', maxAge: SESSION_DAYS * 86400 * 1000
    });
    res.redirect(303, next + safeHash(req.body && req.body.hash));
  });

  router.use((req, res, next) => {
    if (isSignedIn(req) || PUBLIC.has(req.path)) return next();
    res.set('Cache-Control', 'no-store');
    if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'Sign in with the access code first.', signIn: true });
    if (req.method === 'GET' && req.accepts('html')) return res.redirect(302, '/login?next=' + encodeURIComponent(req.originalUrl));
    res.status(401).type('text/plain').send('Sign in with the access code first.');
  });
  return router;
}

// Fixed-window request limit per visitor IP.
function rateLimit({ windowMs, max, message }) {
  const hits = new Map(); // ip -> { start, n }
  return (req, res, next) => {
    const ip = req.ip || 'unknown';
    const now = Date.now();
    let h = hits.get(ip);
    if (!h || now - h.start >= windowMs) { h = { start: now, n: 0 }; hits.set(ip, h); }
    if (++h.n > max) {
      res.set('Retry-After', String(Math.ceil((h.start + windowMs - now) / 1000)));
      return res.status(429).json({ error: message });
    }
    if (hits.size > 5000) for (const [k, v] of hits) if (now - v.start >= windowMs) hits.delete(k);
    next();
  };
}

// Cap on route-building requests in flight across all visitors. Routing calls
// go one at a time to brouter.de, so a long line just means timeouts.
function busyCap(max) {
  let active = 0;
  return (req, res, next) => {
    if (active >= max) {
      return res.status(503).set('Retry-After', '30')
        .json({ error: "The planner is busy with other riders' routes. Try again in a minute." });
    }
    active++;
    let done = false;
    const release = () => { if (!done) { done = true; active--; } };
    res.on('finish', release);
    res.on('close', release);
    next();
  };
}

module.exports = { createGate, rateLimit, busyCap };
