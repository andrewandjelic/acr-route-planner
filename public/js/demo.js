// Demo mode: an animated, narrated walkthrough that plans a real ride.
//
// It picks a shop the club has ridden to (one that plans well from its usual
// start) and a Friday between next week and early March 2027, then walks the
// whole tool: the form, more options, routing rules, how routes are built from
// proven rides, verdicts and review, difficulty, coffee timing, safety and
// logistics, closures, the map legend, where the club has ridden, edit
// handles, undo and download, and Explore mode for new roads.
// Everything on screen is the real planner; the demo only drives it.
import { $, el, prettyDate, isoDate } from './util.js';
import * as M from './map.js';

// Shops that plan cleanly from the start the club used for them
// (each has passing routes with a quiet street to demo a drag on; Lynny's is
// left out because its only route is Blocked, Palomino because its one route
// has no quiet one-block move)
const DEMO_SHOPS = [
  { match: /^funky sol/i, start: 'bridge' },
  { match: /^vaco house/i, start: 'govalle' },
  { match: /^figure 8/i, start: 'govalle' }
];

// How long each step waits before moving on by itself: 0.1 s a word plus
// time to look at what's highlighted. Hovering the card holds the timer, but
// only for holdMaxMs, so a mouse left resting on the card can't stall the tour.
const DWELL = { baseMs: 1500, perWordMs: 100, minMs: 3000, holdMaxMs: 10000 };

// Pauses inside a step's animation. When the viewer has already clicked ahead,
// they finish at once so the queued step comes up right away.
let hurrying = () => false;
const sleep = ms => new Promise(r => setTimeout(r, hurrying() ? 0 : ms));
const pick = arr => arr[Math.floor(Math.random() * arr.length)];

// A Friday from next week through early March 2027
function demoFriday() {
  const d = new Date(); d.setHours(12, 0, 0, 0);
  d.setDate(d.getDate() + ((5 - d.getDay() + 7) % 7 || 7) + 7);
  const last = new Date('2027-03-05T12:00');
  const fridays = [];
  for (const x = new Date(d); x <= last; x.setDate(x.getDate() + 7)) fridays.push(isoDate(new Date(x)));
  return fridays.length ? pick(fridays) : isoDate(d);
}

export function createDemo(app) {
  let run = null; // active run: { stopped, step, steps, ... }

  // ------------------------------------------------------------- overlay DOM
  const spot = el('div', { class: 'demo-spot' });
  const cursor = el('div', { class: 'demo-cursor', 'aria-hidden': 'true' });
  const card = el('div', { class: 'demo-card', role: 'dialog', 'aria-live': 'polite', 'aria-label': 'Demo' });
  // the moved card can land under the mouse mid-burst too (its buttons act normally)
  card.addEventListener('click', e => { if (!e.target.closest('button')) burstNext(); });
  // hovering the card holds the timer, so a slow reader never gets cut off
  card.addEventListener('mouseenter', () => {
    if (!run) return;
    run.hover = true; syncTimer();
    clearTimeout(run.holdTimer);
    run.holdTimer = setTimeout(() => { if (run) { run.hover = false; syncTimer(); } }, DWELL.holdMaxMs);
  });
  card.addEventListener('mouseleave', () => { if (run) { clearTimeout(run.holdTimer); run.hover = false; syncTimer(); } });
  const shade = el('div', { class: 'demo-shade' }); // blocks clicks on the app while the demo drives it
  // The card moves beside each step's highlight, so in a burst of Next clicks
  // the button slides out from under the mouse. A click on the backdrop soon
  // after a Next click is taken as another Next; a lone stray click does nothing.
  const burstNext = () => {
    if (run && Date.now() - (run.lastNextAt || 0) < 1000) { run.lastNextAt = Date.now(); nav(1); }
  };
  shade.addEventListener('click', burstNext);
  const banner = el('div', { class: 'demo-banner' },
    el('span', { class: 'demo-dot' }), el('strong', { text: 'Demo mode' }),
    el('span', { class: 'demo-banner-sub', text: 'a real plan, nothing is saved' }),
    el('button', { class: 'btn btn-ghost btn-sm', type: 'button', onclick: () => stop() }, 'Exit'));

  function mount() {
    document.body.append(shade, spot, cursor, card);
    $('panel').prepend(banner);
    document.body.classList.add('demo-on');
    window.addEventListener('resize', place);
    $('panel-body').addEventListener('scroll', place, { passive: true });
  }
  function unmount() {
    for (const n of [shade, spot, cursor, card, banner]) n.remove();
    document.body.classList.remove('demo-on');
    window.removeEventListener('resize', place);
    $('panel-body').removeEventListener('scroll', place);
  }

  // ------------------------------------------------------- spotlight + card
  let target = null;
  function place() {
    if (!run) return;
    const r = target && target.getBoundingClientRect();
    const pad = 8;
    if (!r || (!r.width && !r.height)) {
      Object.assign(spot.style, { left: `${innerWidth / 2}px`, top: `${innerHeight / 2}px`, width: '0px', height: '0px' });
      card.classList.add('demo-card-center');
      Object.assign(card.style, { left: '', top: '' });
      return;
    }
    Object.assign(spot.style, {
      left: `${r.left - pad}px`, top: `${r.top - pad}px`,
      width: `${r.width + pad * 2}px`, height: `${r.height + pad * 2}px`
    });
    // the card goes beside the target: right if there is room, else below/above
    card.classList.remove('demo-card-center');
    const cw = Math.min(360, innerWidth - 24), ch = card.offsetHeight || 220;
    let left, top;
    if (r.right + pad + 16 + cw < innerWidth) { left = r.right + pad + 16; top = r.top; }
    else if (r.left - pad - 16 - cw > 0) { left = r.left - pad - 16 - cw; top = r.top; }
    else { left = Math.max(12, Math.min(r.left, innerWidth - cw - 12)); top = r.bottom + pad + 14 + ch < innerHeight ? r.bottom + pad + 14 : r.top - pad - 14 - ch; }
    top = Math.max(12, Math.min(top, innerHeight - ch - 12));
    Object.assign(card.style, { left: `${left}px`, top: `${top}px`, width: `${cw}px` });
  }
  async function focus(elOrFn) {
    const node = typeof elOrFn === 'function' ? elOrFn() : elOrFn;
    target = node || null;
    if (node && $('panel-body').contains(node)) {
      node.scrollIntoView({ block: 'center', behavior: 'smooth' });
      await sleep(420);
    }
    place();
  }

  // ------------------------------------------------------- animated cursor
  function cursorTo(node, { dx = 0.5, dy = 0.5 } = {}) {
    const r = node.getBoundingClientRect();
    cursor.classList.add('on');
    cursor.style.left = `${r.left + r.width * dx}px`;
    cursor.style.top = `${r.top + r.height * dy}px`;
    return sleep(650);
  }
  async function click(node, opts) {
    await cursorTo(node, opts);
    cursor.classList.remove('click'); void cursor.offsetWidth; cursor.classList.add('click');
    await sleep(260);
  }
  const hideCursor = () => cursor.classList.remove('on', 'click');

  async function typeInto(input, text) {
    input.focus();
    input.value = '';
    for (const ch of text) {
      guard();
      input.value += ch;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await sleep(70 + Math.random() * 60);
    }
  }

  // stop everything when the user exits mid-animation
  function guard() { if (!run || run.stopped) throw new Error('demo-stopped'); }

  // ---------------------------------------------------------------- steps
  function buildSteps(choice) {
    const fmtDate = prettyDate(choice.date);
    const c = () => app.selected();
    const detail = sel => () => $('detail-body').querySelector(sel);
    const noNotices = () => $('notices').classList.contains('hidden');
    const selectedVerdict = () => ($('cards').querySelector('.route-card.selected .verdict') || {}).textContent || '';
    // fallback when no quiet one-block move is found: a look-alike handle that edits nothing
    async function fakeDrag(route, map, px) {
      const g = route.geometry, at = g[Math.floor(g.length * 0.3)], from = L.latLng(at[1], at[0]);
      map.flyTo(from, Math.max(map.getZoom(), 15), { duration: 0.8 });
      await sleep(1000); guard();
      cursor.classList.add('on');
      let q = px(from); cursor.style.left = `${q.x}px`; cursor.style.top = `${q.y}px`;
      await sleep(650);
      cursor.classList.remove('click'); void cursor.offsetWidth; cursor.classList.add('click');
      const h = M.demoHandle(from);
      run.cleanup.push(() => h.remove());
      await sleep(600); guard();
      const p0 = map.latLngToContainerPoint(from), to = map.containerPointToLatLng(L.point(p0.x + 90, p0.y - 60));
      q = px(to);
      cursor.style.transition = 'left 1.4s ease-in-out, top 1.4s ease-in-out';
      cursor.style.left = `${q.x}px`; cursor.style.top = `${q.y}px`;
      await h.glide(to, 1400);
      cursor.style.transition = '';
      h.settle();
      card.querySelector('.demo-text').textContent += ' (This one is just for show: it doesn\'t change the route.)';
    }
    const blockWith = text => () => [...$('detail-body').querySelectorAll('.block')].find(b => b.querySelector('h4') && b.querySelector('h4').textContent.startsWith(text));

    return [
      {
        title: 'Watch it plan a real ride',
        text: `This demo drives the planner for you: a ride to ${choice.shop.name} on ${fmtDate}. Everything you'll see is real, built from the club's own rides and today's city data. It moves on by itself when the bar under each card fills. Hover a card to hold it, Pause to stop, or use Next and Back.`,
        target: null
      },
      {
        title: 'Every ride starts at a club spot',
        text: 'ACR rides are loops: start and finish at one of the usual meeting spots. The count is how many proven coffee rides leave from each, and that\'s the planner\'s raw material.',
        target: () => $('start').closest('.field'),
        async act() {
          const sel = $('start');
          await click(sel);
          sel.value = choice.start;
          sel.dispatchEvent(new Event('change', { bubbles: true }));
        }
      },
      {
        title: 'Pick the coffee shop',
        text: 'Search any of the 200+ shops the club has visited. Picking one uses its saved location, so there\'s no address lookup to fail. A brand-new spot? Type its street address.',
        target: () => $('shop').closest('.field'),
        async act() {
          const input = $('shop');
          await click(input);
          await typeInto(input, choice.shop.name.slice(0, Math.min(choice.shop.name.length, 7)));
          await sleep(500);
          guard();
          app.pickShop(choice.shop);
          $('shop-menu').classList.add('hidden');
          input.blur();
        }
      },
      {
        title: 'The ride date matters',
        text: 'The date isn\'t cosmetic. The planner loads the City of Austin\'s permits for that morning: construction and lane closures (Austin Energy and Austin Water work included), plus street events like races.',
        target: () => $('date').closest('.field'),
        async act() {
          await click($('date'));
          $('date').value = choice.date;
          $('date').dispatchEvent(new Event('change', { bubbles: true }));
          for (let i = 0; i < 40 && /Loading/.test($('date-hint').textContent); i++) { guard(); await sleep(250); }
          place();
        }
      },
      {
        title: 'City notices',
        text: () => noNotices()
          ? 'When the City of Austin posts news about road closures near a place the club rides (Longhorn Dam, the Pfluger Bridge…), it shows up under the date. There\'s none right now.'
          : 'Recent City of Austin news about road closures shows here, tagged when it mentions a place the club rides, like Longhorn Dam or the Pfluger Bridge.',
        target: () => noNotices() ? $('date').closest('.field') : $('notices'),
        async act() { if (noNotices()) return; await click($('notices-summary')); $('notices').open = true; place(); },
        async leave() { $('notices').open = false; }
      },
      {
        title: 'More options: loop length',
        text: 'Proven rides keep their own length. This slider only matters when no proven ride passes near the shop and the planner has to route a brand-new loop.',
        target: () => $('target').closest('.field'),
        async act() {
          const adv = document.querySelector('details.advanced');
          await click(adv.querySelector('summary'));
          adv.open = true;
          await sleep(250);
          await focus(() => $('target').closest('.field'));
          // nudge the slider so it's obvious what it does, then put it back
          const s = $('target'), orig = s.value;
          await cursorTo(s, { dx: 0.4 });
          for (const v of [15, 15.5, 16, 15.5, 15, orig]) { guard(); s.value = v; s.dispatchEvent(new Event('input', { bubbles: true })); await sleep(140); }
        }
      },
      {
        title: 'More options: routing rules',
        text: 'Any new stretch of road (the splice to the shop, a detour, your edits) is routed with the ACR rules: roads first, no sidewalks or park paths, busy roads only where past rides went. The other profiles are there for comparison.',
        target: () => $('profile').closest('.field'),
        async act() { await cursorTo($('profile')); },
        async leave() { document.querySelector('details.advanced').open = false; }
      },
      {
        title: 'Find routes',
        text: 'Off it goes. This is a live request: the planner is working right now.',
        target: () => $('go'),
        async act() {
          await click($('go'));
          run.planning = app.plan();
        }
      },
      {
        title: 'How it builds a route',
        text: `It doesn't invent streets. It looks through the club's proven coffee rides from this start, keeps the ones that pass near ${choice.shop.name}, and splices the coffee stop into each loop late in the ride, never as an out-and-back. New connecting streets follow the ACR rules, the bridge start and finish always use the club's usual path, then every result is checked.`,
        target: () => $('progress').classList.contains('hidden') ? $('results') : $('progress'),
        async act() {
          setNext(false, 'Waiting for routes…');
          await run.planning;
          guard();
          if (!app.state.plan || !app.state.plan.candidates.length) {
            card.querySelector('.demo-text').textContent = 'The routing service didn\'t answer this time (it\'s a free public service and gets busy). Exit and press "Find routes" to try again in a minute.';
            return;
          }
          setNext(true, 'Next');
          await focus($('results'));
        }
      },
      {
        title: 'Your options, best first',
        text: 'Each card is a complete loop built from a proven ride. "As ridden" means a leader\'s route already passes the shop, used exactly as drawn. "Adapted" means the shop was spliced in. "Reversed" means it runs the other way and the turns deserve a look. The badge is the verdict.',
        target: () => $('cards')
      },
      {
        title: 'The review process',
        text: 'Ready: passes every check. Review: something a ride leader should look at before publishing, like coffee arriving late or an unproven highway crossing. Blocked: breaks a club rule as drawn, so edit it or pick another. Leaders read every flag, click Show to see it on the map, fix or accept it, and only then publish.',
        target: () => $('cards').querySelector('.route-card.selected .verdict') || $('cards')
      },
      {
        title: 'On the map',
        text: 'The bold line is the selected route. Arrows show direction, the cup marks the coffee stop, and the faint lines are the other options. Click a card or a faint line to switch.',
        target: () => $('map')
      },
      {
        title: 'Distance and climbing',
        text: 'Start-to-start miles and total climbing. Over 1,000 ft earns the Jaime\'s "super flat" special label.',
        target: detail('.tiles .tile:nth-child(1)'),
        async act() { await focus(() => { const t = $('detail-body').querySelector('.tiles'); return t; }); }
      },
      {
        title: 'Difficulty: one budget',
        text: 'Difficulty is miles + feet of climbing ÷ 100, so long-and-flat and short-and-punchy can score the same. A typical Friday is about 3 peppers; the club\'s rides land between 14 and 26. Beginners should be fine anywhere in that band.',
        target: detail('.tiles .tile:nth-child(3)')
      },
      {
        title: 'Coffee time',
        text: 'Estimated arrival after a 7:00 roll-out at the usual group pace, regroups included. The target is 8:00–8:35, with coffee late in the ride (shown as mile and % of the way). Late arrivals turn the tile amber.',
        target: detail('.tiles .tile:nth-child(4)')
      },
      {
        title: 'Elevation, linked to the map',
        text: 'Hover the profile and a dot runs along the route on the map, handy for finding where the climbs are. The coffee stop is marked.',
        target: detail('.profile'),
        async act() {
          const svg = $('detail-body').querySelector('.profile svg');
          if (!svg) return;
          const r = svg.getBoundingClientRect();
          cursor.classList.add('on');
          for (let k = 0; k <= 30; k++) {
            guard();
            const x = r.left + r.width * (0.05 + 0.9 * k / 30), y = r.top + r.height * 0.5;
            cursor.style.transition = 'none';
            cursor.style.left = `${x}px`; cursor.style.top = `${y}px`;
            svg.dispatchEvent(new MouseEvent('mousemove', { clientX: x, clientY: y, bubbles: true }));
            await sleep(70);
          }
          cursor.style.transition = '';
          svg.dispatchEvent(new MouseEvent('mouseleave', { bubbles: true }));
        }
      },
      {
        title: 'Safety & logistics',
        text: 'The club\'s rules, checked on the final route: avoid corridors (Cesar Chavez, the lake trail, Zilker interior…), sidewalks, highways, gravel, out-and-backs, unfamiliar busy roads, the start, and coffee timing. Every flag has a Show button that zooms the map to the spot.',
        target: blockWith('Safety'),
        async act() {
          const btn = blockWith('Safety')() && blockWith('Safety')().querySelector('.check .btn');
          if (btn) { await click(btn); btn.click(); await sleep(900); }
        }
      },
      {
        title: 'Possible closures',
        text: () => (blockWith('Possible closures')()
          ? 'For the ride date: city right-of-way permits along the route, event closures, and city news. '
          : 'Nothing is flagged along this route for that date. When there is, it lists city right-of-way permits along the route, event closures, and city news. ')
          + 'These are flags only. They never change or block a route, because most permits close a lane for part of the day and a bike group can usually get past. Skim them; check the ones that look like they matter.',
        target: () => blockWith('Possible closures')() || blockWith('Safety')()
      },
      {
        title: 'What the leaders will deal with',
        text: 'Signals and stop signs the blocking crew will manage, highway crossings (and whether past rides used them), time on busy arterials, named regroup spots, and how much of the route is on roads from past coffee rides.',
        target: blockWith('On this route')
      },
      {
        title: 'The map legend',
        text: 'Small dots are signals and stop signs, HWY badges are highway crossings (red means no past ride crossed there), P marks regroup spots, and the ! markers are construction. Each checkbox hides or shows that layer.',
        target: () => document.querySelector('.legend'),
        async act() {
          M.expandLegend(true);
          await sleep(300);
          place();
          const box = document.querySelector('.legend input[type=checkbox]');
          const rows = [...document.querySelectorAll('.legend .legend-row input')];
          const closures = rows[3] || box;
          if (closures) {
            await click(closures);
            closures.click(); await sleep(700); guard();
            closures.click(); await sleep(300);
          }
        }
      },
      {
        title: 'Where the club has ridden',
        text: 'The last legend row draws every proven coffee ride at once. Darker streets are ridden more often. This is what "familiar" means in the checks: busy roads and highway crossings on these lines are proven, anything off them is new to the club.',
        target: () => $('map'),
        async act() {
          const map = M.getMap();
          const box = document.querySelector('.legend-row input[data-key="ridden"]');
          this.wasOn = !!(box && box.checked);
          this.view = { center: map.getCenter(), zoom: map.getZoom() };
          if (box) { await click(box); }
          try { await M.showRidden(true); } catch { return; }
          guard();
          const b = M.riddenBounds();
          if (b) map.flyToBounds(b, { padding: [20, 20], duration: 1.1 });
          await sleep(1300);
        },
        async leave() {
          if (!this.wasOn) M.showRidden(false);
          if (this.view) M.getMap().setView(this.view.center, this.view.zoom, { animate: false });
        }
      },
      {
        title: 'Edit handles',
        text: 'To move the route, click it on the map: a handle appears. Drag it onto the street you want and the route re-routes through it, keeping the coffee stop. Watch: this one moves the ride one block over, in a quiet neighborhood where either street works.',
        target: () => $('map'),
        async act() {
          let route = c();
          if (!route) return;
          const map = M.getMap(), shop = app.state.plan.shopGeo;
          const px = ll => { const p = map.latLngToContainerPoint(ll), b = $('map').getBoundingClientRect(); return { x: b.left + p.x, y: b.top + p.y }; };
          // find a quiet one-block move: on the open route, else on the next option
          const findSpot = r => fetch(`/api/demo-edit?token=${encodeURIComponent(r.token)}&shoplat=${shop.lat}&shoplon=${shop.lon}&profile=${encodeURIComponent($('profile').value)}`)
            .then(x => x.json()).catch(() => null);
          let spot = await findSpot(route);
          guard();
          if (!spot || !spot.found) {
            const cands = app.state.plan.candidates, sel = app.state.selected;
            for (let k = 0; k < cands.length && !(spot && spot.found); k++) {
              if (k === sel || cands[k].safe === false) continue;
              const s2 = await findSpot(cands[k]);
              guard();
              if (s2 && s2.found) {
                const cardEl = $('cards').querySelectorAll('.route-card')[k];
                card.querySelector('.demo-text').textContent = 'This route has no quiet one-block move handy, so the demo switches to the next option. To move a route, click it on the map: a handle appears. Drag it onto the street you want and the route re-routes through it, keeping the coffee stop.';
                if (cardEl) { await focus(cardEl); await click(cardEl); cardEl.click(); await sleep(900); guard(); await focus($('map')); }
                spot = s2;
              }
            }
          }
          if (!spot || !spot.found) return fakeDrag(c(), map, px);
          route = c();
          const from = L.latLng(spot.from.lat, spot.from.lon), to = L.latLng(spot.to.lat, spot.to.lon);
          map.flyToBounds(L.latLngBounds([from, to]).pad(3), { maxZoom: 17, duration: 0.9 });
          await sleep(1200); guard();
          // click the route: a real handle appears
          cursor.classList.add('on');
          let q = px(from); cursor.style.left = `${q.x}px`; cursor.style.top = `${q.y}px`;
          await sleep(650); guard();
          cursor.classList.remove('click'); void cursor.offsetWidth; cursor.classList.add('click');
          const m = app.addHandle(from);
          await sleep(900); guard();
          // drag it one street over
          m.unbindTooltip();
          q = px(to);
          cursor.style.transition = 'left 1.4s ease-in-out, top 1.4s ease-in-out';
          cursor.style.left = `${q.x}px`; cursor.style.top = `${q.y}px`;
          await M.glideMarker(m, to, 1400);
          cursor.style.transition = '';
          hideCursor();
          // drop: the real edit runs (re-route, re-check, undo point)
          const before = route.geometry, oldToken = route.token;
          const verdictBefore = selectedVerdict();
          m.fire('dragend');
          for (let k = 0; k < 8 && !app.state.busy; k++) await sleep(100);
          for (let k = 0; k < 240 && app.state.busy; k++) { guard(); await sleep(250); }
          guard();
          const now = c();
          if (!now || now.token === oldToken) {
            card.querySelector('.demo-text').textContent = 'The router didn\'t take that drag this time (it\'s a free public service and gets busy). In your own edits, a drag that can\'t be routed just snaps the handle back.';
            return;
          }
          M.fadeOldLine(before);
          run.editMadeWorse = /blocked/i.test(selectedVerdict()) && !/blocked/i.test(verdictBefore);
          const d = now.miles - route.miles;
          card.querySelector('.demo-text').textContent = `Dropped. The planner re-routed that stretch through the handle, onto a street past coffee rides have used, and re-checked the whole ride: now ${now.miles.toFixed(1)} mi (${d >= 0 ? '+' : ''}${d.toFixed(2)}). The grey dashes are the old line. The handle stays: drag it again, or right-click it to take it out.`;
          place();
        }
      },
      {
        title: 'More ways to adjust',
        text: '"+ Add about 2 mi" bulges the ride out before coffee through streets the club rides. "Show original route" overlays the proven ride this one came from. A HWY marker\'s popup can avoid that crossing. Every edit is re-checked.',
        target: blockWith('Adjust the route')
      },
      {
        title: 'Undo, redo, download',
        text: 'Every change is a save point. Watch: Undo puts the route back the way it was before the drag, Redo brings the edit back (Ctrl+Z / Ctrl+Y work too). When it looks right, Download GPX and upload it to Strava by hand to publish for the club.',
        target: () => $('action-bar'),
        async act() {
          const u = $('undo'), r = $('redo');
          if (u.disabled) return;
          await click(u); u.click(); await sleep(1800); guard();
          if (r.disabled || run.editMadeWorse) return; // a worse edit stays undone
          await click(r); r.click(); await sleep(900);
        }
      },
      {
        title: 'Explore new roads',
        text: 'Want somewhere new: a neighborhood the club hasn\'t ridden, or a different way to a familiar shop? Tick Explore new roads. It skips the proven rides and routes fresh loops that are free to leave the club\'s usual streets. The same safety checks run, but a busy road the club hasn\'t ridden is Review instead of Blocked, and a route with more than a mile of new roads is marked Review so a leader scouts it first. The brown ridden-roads layer comes on with the results so the new stretches stand out. Explore takes a minute or two, so the demo leaves it to you.',
        target: () => $('explore').closest('.field'),
        async act() {
          const box = $('explore');
          this.was = box.checked;
          await click(box);
          box.checked = true;
          await sleep(1200);
        },
        async leave() { $('explore').checked = !!this.was; }
      },
      {
        title: 'Your turn',
        text: 'That\'s the tour. The demo ride stays loaded, so click around, drag the route, or plan your own. The ? button up top has the details any time, and the demo too.',
        target: null,
        last: true
      }
    ];
  }

  // ----------------------------------------------------------- navigation
  function setNext(enabled, label) {
    const b = card.querySelector('.demo-next');
    if (!b) return;
    b.disabled = !enabled;
    if (label) b.textContent = label;
  }

  async function show(i) {
    guard();
    const steps = run.steps;
    // skip steps that don't apply to this ride (no closures, no notices…)
    const dir = i >= run.step ? 1 : -1;
    while (steps[i] && steps[i].skip && steps[i].skip()) i += dir;
    if (i < 0) i = 0;
    if (i >= steps.length) return stop();
    const prev = steps[run.step];
    if (prev && prev !== steps[i] && prev.leave) await prev.leave();
    run.step = i;
    const s = steps[i];
    // every step always shows (steps with nothing to point at say so), so the
    // count is fixed from the start
    const n = steps.length, k = i + 1;
    card.classList.remove('in'); void card.offsetWidth;
    card.replaceChildren(...[
      el('div', { class: 'demo-step', text: `${k} / ${n}` }),
      el('h3', { class: 'demo-title', text: s.title }),
      el('p', { class: 'demo-text', text: typeof s.text === 'function' ? s.text() : s.text }),
      s.last ? null : el('div', { class: 'demo-progress', title: 'Moves on by itself when the bar fills. Hover the card to hold it.' }, el('span')),
      el('div', { class: 'demo-actions' },
        el('button', { class: 'btn btn-ghost btn-sm', type: 'button', onclick: () => stop() }, s.last ? 'Close' : 'Exit demo'),
        el('span', { class: 'demo-spacer' }),
        i > 0 && !s.last ? el('button', { class: 'btn btn-ghost btn-sm', type: 'button', onclick: () => nav(-1) }, 'Back') : null,
        s.last ? null : el('button', { class: 'btn btn-ghost btn-sm demo-play', type: 'button', onclick: () => togglePause() }, run.paused ? '▶ Play' : '❚❚ Pause'),
        el('button', { class: 'btn btn-primary btn-sm demo-next', type: 'button', onclick: () => { if (s.last) return stop(); run.lastNextAt = Date.now(); nav(1); } }, s.last ? 'Start planning' : 'Next'))].filter(Boolean));
    stopTimer();
    await focus(s.target);
    card.classList.add('in');
    card.querySelector('.demo-next').focus({ preventScroll: true });
    if (s.act) {
      try { await s.act.call(s); } catch (e) { if (e.message !== 'demo-stopped') console.warn('demo step:', e); }
      if (!run || run.stopped) return;
      if (run.pending == null) await focus(s.target);
    }
    hideCursor();
    if (run.pending == null) startTimer(i);
  }

  // ------------------------------------------------------------ autoplay
  // Each step waits much longer than it takes to read, with a bar that fills
  // slowly, then moves on by itself. Hovering the card holds it; Pause stops it.
  function dwellMs() {
    const words = (card.querySelector('.demo-text')?.textContent || '').split(/\s+/).filter(Boolean).length;
    return Math.max(DWELL.minMs, DWELL.baseMs + words * DWELL.perWordMs);
  }
  function startTimer(i) {
    const s = run.steps[i], bar = card.querySelector('.demo-progress span'), next = card.querySelector('.demo-next');
    if (s.last || !bar || !next || next.disabled) return;
    run.timer = bar.animate([{ width: '0%' }, { width: '100%' }], { duration: dwellMs(), easing: 'linear', fill: 'forwards' });
    syncTimer();
    run.timer.finished.then(() => { if (run && !run.stopped && run.step === i) go(i + 1); }, () => {});
  }
  function stopTimer() { if (run && run.timer) { run.timer.cancel(); run.timer = null; } }
  function syncTimer() {
    if (!run) return;
    const hold = run.paused || run.hover;
    if (run.timer) hold ? run.timer.pause() : run.timer.play();
    card.classList.toggle('demo-held', !!hold);
    const b = card.querySelector('.demo-play');
    if (b) b.textContent = run.paused ? '▶ Play' : '❚❚ Pause';
  }
  function togglePause() { if (!run) return; run.paused = !run.paused; syncTimer(); }
  // Step changes run one at a time. A click while one is in progress (the card
  // moving, an animation playing) is queued, not lost, and Next/Back count from
  // the step the viewer is heading to, so three quick clicks move three steps.
  function nav(delta) {
    if (!run) return;
    const from = run.pending != null ? run.pending : run.target != null ? run.target : run.step;
    go(Math.max(0, Math.min(run.steps.length - 1, from + delta)));
  }
  function go(i) {
    if (!run) return;
    if (run.navigating) { run.pending = i; return; }
    run.navigating = true;
    run.target = i;
    show(i).catch(() => {}).finally(() => {
      if (!run) return;
      run.navigating = false;
      run.target = null;
      if (run.pending == null) return;
      // forward jumps pass through each step in between (fast-forwarded):
      // they pick the shop, set the date and start the route search
      const next = run.pending > run.step + 1 ? run.step + 1 : run.pending;
      if (next === run.pending) run.pending = null;
      go(next);
    });
  }

  function onKey(e) {
    if (!run) return;
    if (e.key === 'Escape') { e.preventDefault(); stop(); }
    else if ((e.key === 'ArrowRight' || e.key === 'Enter') && !card.querySelector('.demo-next').disabled) { e.preventDefault(); card.querySelector('.demo-next').click(); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); nav(-1); }
    else if (e.key === ' ') { e.preventDefault(); togglePause(); }
  }

  // --------------------------------------------------------------- start
  function chooseRide() {
    const options = DEMO_SHOPS.map(d => ({
      d, shop: app.state.shops.find(s => d.match.test(s.name) && (!d.addr || d.addr.test(s.address)) && !s.closed)
    })).filter(o => o.shop);
    const o = options.length ? pick(options) : null;
    const shop = o ? o.shop : app.state.shops.find(s => !s.closed);
    return { shop, start: o ? o.d.start : 'bridge', date: demoFriday() };
  }

  async function start() {
    if (run) return;
    if (app.state.busy) return;
    $('help').open && $('help').close();
    run = { stopped: false, step: 0, cleanup: [], paused: false, hover: false, timer: null, navigating: false, pending: null, target: null };
    hurrying = () => !!(run && run.pending != null);
    run.steps = buildSteps(chooseRide());
    mount();
    document.addEventListener('keydown', onKey, true);
    requestAnimationFrame(() => spot.classList.add('on'));
    go(0);
  }

  function stop() {
    if (!run) return;
    stopTimer();
    clearTimeout(run.holdTimer);
    run.stopped = true;
    const s = run.steps[run.step];
    if (s && s.leave) s.leave();
    for (const f of run.cleanup) { try { f(); } catch { /* gone */ } }
    document.removeEventListener('keydown', onKey, true);
    run = null;
    target = null;
    unmount();
  }

  return { start, stop, isRunning: () => !!run };
}
