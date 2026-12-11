# ACR Route Planner — audit and redesign (Dec 11, 2026)

## Summary

The planner's routing ideas were sound, but three bugs could silently hand a ride leader the wrong route, and the interface made it hard for anyone new to tell what they were looking at. All three bugs are fixed, the UI is rebuilt around a three-step flow, and construction and closure data from the City of Austin is now flagged on every route.

The previous UI is preserved at `/classic/`.

## Fixed: bugs that could publish a wrong route

| # | Problem | What happened | Fix |
|---|---|---|---|
| 1 | **Edits could cut out the coffee stop** | Dragging the route, removing a handle, or "+2 mi" replaced a window of up to 2.5 mi with one routed segment without checking whether the shop was inside it. The route still showed a coffee ETA. | Every edit window is clamped around the shop. If an edit can't avoid it, it is refused with a clear message. Every route report also blocks a route that no longer passes within 0.1 mi of the shop. |
| 2 | **Plans ignored the chosen start** | Proven routes from your start were only *preferred*. Choosing Govalle for Merit returned Pfluger Bridge loops, and Mueller/North almost always returned another start's route. | `/api/plan` only uses proven routes that start where you said. If none fits, it routes new loops from that start and says so. The UI also blocks any route whose ends are more than 0.3 mi from the chosen start. |
| 3 | **"As ridden" routes could be reversed and rebuilt** | The reverse-direction decision ran before the as-ridden check, so in 27 of 368 simulated cases a leader's hand-built route was rebuilt through BRouter, still labeled "(as ridden)". | As-ridden routes are never reversed. The direction choice now compares miles into the ride, not point counts. |

## Fixed: robustness

- **No timeouts on outside services.** BRouter calls run one at a time, so one hung connection stalled every request for up to 5 minutes. BRouter now times out at 30 s, the address lookup at 15 s, and the profile upload at 20 s.
- **Routing outages looked like "no proven route".** When brouter.de is overloaded, the planner used to quietly fall back to from-scratch loops. Now it retries with backoff (4 tries), and if it still fails it says the routing service is busy.
- **Silent profile fallback.** If the custom ACR routing profile failed to upload, routing quietly switched to a profile that allows sidewalks. Now the route shows a warning, and a dropped profile is re-uploaded instead of failing for up to 25 minutes.
- **Crossing-avoid could do nothing and still say "rerouted".** It now reports when it can't re-route.
- **Edits overwrote the canonical Pfluger launch.** Edits now re-apply it.
- **Generated loops were measured differently** from adapted routes (coffee position, road screening). Both now share one coffee-stop finder and one screen.
- **The repair pass compared unlike totals.** It could reject a good patch or accept a worse one. It now compares failing miles to failing miles.
- **Corrupt `route-curation.json` crashed startup.** Loading now survives a bad file, and saves are atomic.
- **Non-loop routes** (ending more than 0.3 mi from their start) no longer count as coffee routes.

## Fixed: security (local-tool scope)

- The server listened on every network interface. It now binds to `127.0.0.1` only. Set `HOST=0.0.0.0` to share it on a trusted network on purpose.
- `/api/curate` wrote to disk on a GET, so any web page could trigger it. It is now POST-only.
- Route and shop names were inserted as HTML in several places. The new UI builds every element as text, and GPX names are XML-decoded on load and escaped on export.
- Library GPX downloads now always carry `<type>cycling</type>`. Five shared files said `gravel_biking` or `Skateboard`.

## Fixed: performance

- Server startup went from **8.3 s to about 1 s**, using bounding-box pre-checks in the corridor and highway-crossing scans.

## UI audit: what made the old screen hard to use

1. It auto-planned Merit Coffee on page load, with no explanation of what the tool does.
2. The raw library list ("Proven routes near this shop") sat *above* the actual results.
3. Results were walls of free-text sentences, and every warning looked equally urgent.
4. The main actions (Download, Extend) sat below two long lists and needed scrolling.
5. There was no progress feedback during a 20–40 s plan, and the button could be clicked twice.
6. Dozens of same-weight emoji markers sat on the map with no legend.
7. Editing (drag handles, avoiding a crossing, curation) was undiscoverable.
8. The "Target distance" slider looked important but only affected the rare from-scratch loops.
9. There was no elevation profile, no ride date, no shareable link, and no mobile layout.

## The redesign

- **Three steps:** 1. Plan the ride, 2. Pick a route, 3. Review before you publish.
- **First-run guide** and a **help dialog** covering the rules the planner enforces, how to read a route, editing, and map symbols.
- **One verdict per route:** Ready / Review / Blocked. Behind it is a checklist where each item has a plain-English title, a detail line, and a "Show" button that zooms the map to the spot.
- **Review panel:** stat tiles (distance, climbing, difficulty in peppers, coffee ETA), an elevation profile linked to a marker on the map, the leader's logistics (signals, stop signs, highway crossings, arterial miles, regroup spots), and editing instructions.
- **Sticky action bar** with Undo, Redo and Download GPX. Download asks for confirmation if the route breaks a rule.
- **Quieter map:** a legend with layer toggles, small dots for signals and stop signs, and parking lots only when zoomed in. Routes are drawn in cool colors, because red and orange are reserved for problems.
- **Shareable links:** `#start=bridge&shop=…&date=…` re-runs the plan.
- **Ride date** (defaults to the coming Friday), a **mobile layout**, and keyboard undo/redo.
- **Brand:** the ACR logo plus a black-and-white palette and heavy uppercase headings, matching the logo and the group-photo banner. The newer brand colors and logo files weren't findable (they're likely on WhatsApp). Every brand value lives in the variables at the top of `public/css/app.css`.

## New: construction and closures (flags only)

Sources (no API keys needed):

- **Roadway Work Zones** (`data.austintexas.gov`, dataset `qyfh-gwei`): right-of-way permits, including Austin Energy and Austin Water. Hourly updates, with line geometry.
- **Street_Events_AMANDA** (City ArcGIS): street closures for races, parades and UT games.
- **City news RSS:** headlines about closures, matched to landmarks ACR rides use (Longhorn Dam, Pfluger, Holly, Zilker, and others).

By design, closures **never change a route and never fail one.** Most permits close lanes for part of the day, many run for a year or more, and a bike group can usually get past. Only a single-day street event during the 6–10 am ride window asks for a look. Long-running permits (over 90 days) are grouped separately.

Not covered: TxDOT roads (MoPac, I-35, Ben White). The DriveTexas API needs a free key, requested by email at api.drivetexas.org.

## Still open (recommended next)

- **Split `server.js`** (about 1,900 lines) into modules: routing, geometry, screening, API. The audit found four different "where is the coffee stop" rules and five copies of "walk N miles". The main paths now share `shopPass`, `walkMiles` and `clampWindow`, but `adaptRoute` and `enforceLaunch` still have their own walkers.
- **Dead code** left in `server.js`: `surfaceMetrics`, `roadClassMiles`, `unfamiliarPrimaryMiles`, `SIGGRID`.
- **No automated tests.** A small regression suite over known routes (Merit from Pfluger and Govalle, a Mueller shop, an edit at the shop) would catch the "silently wrong route" class of bug.
- **Coverage gaps:** Mueller has 2 proven coffee rides and North has 0, so those starts usually get from-scratch loops. North's coordinates are still unconfirmed.
- **Elevation jumps at splice joins** (between recorded GPS elevations and routed segments) can add a little phantom climbing.
- **Directional corridors** don't handle bearing ranges that wrap past north (0°). Today's only one (35–145°) is fine.
- **Coffee ETA calibration:** 13.5 effort-mph plus 8 min of overhead is still an estimate. It needs a few big-Friday activity files to tune.

## Follow-up (Dec 11, afternoon)

### Brand palette
Source: the KLCTVE "Branding Deck" pinned on the club Instagram (Sep 2024). Its "Brand Colors" slide names seven colors but prints no hex codes, so these were sampled from the image: Black #000000, White #ffffff, Light Gray #adadad, Dark Gray #606060, Tan #bca37a, Cream #e4d8b2, Green #456500 (bright olive). The planner uses the deeper forest green from the deck's own merch slide (#2b452c) for `--brand-green`; change one token to switch back to the olive. The header follows the deck cover: black, white logo, tan tagline, heavy italic wordmark.

### Coffee-shop picker
- Bug: picking a past shop sent "Shop name, address" to OpenStreetMap, which usually can't match business names (A Hole Coffee failed; its address alone works).
- Fix: every past shop is looked up once by street address and saved to `data/shop-coords.json`. Picking a shop uses that stored position with no lookup. Typed text falls back through name+address, address only, without suite/zip, and "+ Austin, TX". Lookups run in the background at Nominatim's 1/sec limit and retry by themselves if the service stops answering.
- The native datalist was replaced with a searchable dropdown. It ignores punctuation ("a-hole" finds A Hole Coffee), shows the address and visit count, and supports the keyboard.

### Fingers (out-and-backs)
- Tool: `node tools/audit-fingers.js <cases.json>` plans each case and reports U-turn fingers (heading reverses >150° and the route retraces itself), excluding the coffee-shop block. `--library` audits the proven GPX files.
- Root cause at the bridge: the canonical-launch stitcher connected the ride to the launch through a routed connector *after* the finger cutter had run. When the ride's closest approach wasn't the natural handoff, the connector doubled back. The old cutter also needed two vertices within 40 m, so it missed fingers whose legs sit on opposite sides of a street.
- Fix: `cutUturns` runs as the final step of every planned or edited route (inside `enforceLaunch`), on a 10 m resample. As-ridden routes reused for a different shop now drop old-shop turn-ins of 0.15 mi+ anywhere (previously back half only). Any remaining out-and-back of 0.05 mi+ is a warning with a Show button.
- Result: before the fix, MERIT LAMAR had a 0.30 mi finger leaving the bridge. After it, 38/39 candidates across 16 shops and all three starts have no fingers. The remaining one is a leader-drawn as-ridden route with ~80 m jogs, now flagged for review.
- Not a finger: sharing the start/finish approach. 29 of 44 proven coffee routes ride the last ~0.5 mi back the way they left.

### Other
- Duplicate library entries (the same route saved to Strava under several IDs) are dropped at load: 174 → 167.
- BRouter's 403 "Please, retry later" rate limit is now retried with backoff like watchdog errors. Heavy back-to-back planning (60 plans in a few minutes) still trips it.

## Follow-up (Dec 11, evening)

### Sidewalk geometry from Strava
Strava's route builder snaps drawn routes onto separately-mapped sidewalks, so library routes showed the group riding on the sidewalk (e.g. Minimo over the Congress Ave bridge, 10–17 m west of the centerline). At load, any stretch 7–22 m beside a primary/secondary road, parallel to it for 50 m+, is moved onto the road (`snapSidewalksToRoad`). Short gaps between snapped stretches are projected onto the same road so the line doesn't zigzag. Start areas and the canonical bridge launches are left alone. 4,188 points in 106 routes moved. Checked against an unsnapped run (`ACR_NO_SNAP=1`): no tier changes, lengths within ±0.06 mi, and no new avoid-corridor mileage.

### Returning over the Congress bridge
- New corridor: "Congress Ave bridge southbound", direction-specific and `level: "warn"`. It flags but never blocks, never triggers repair, and never counts against a route's tier. Possible, but tight for 60–120 riders.
- Bridge routes the planner builds or edits now try to come back via Electric Drive and the north launch, the way the ride usually left (`preferElectricDriveReturn`, inside the launch stitcher). The change is kept only if it's no more than 0.5 mi longer and doesn't touch the coffee stop. On Minimo's geometry it saved 0.32 mi and removed the Congress crossing.
- As-ridden routes keep the leader's drawing and get the caution instead.
- Leaving and returning the same way at a start is normal and is never flagged.

### Demo mode
`public/js/demo.js`: a 24-step animated tour that drives the real planner. It chooses a shop known to plan well from its usual start and a random Friday from next week through early March 2027. It has an animated spotlight, narration card, fake cursor with click ripples, typed shop search, slider wiggle, profile sweep, a Show click, a legend layer toggle, and a demo-only edit handle that glides without editing. It starts from the callout above step 1 (hideable, remembered), from the button at the top of the help dialog, or from `/?demo`. Exit, Escape or Close removes everything, and the planned demo ride stays loaded.
- **Autoplay (added later the same evening):** each step moves on by itself when a slowly filling bar under the text completes. The time is 1.5 s + 0.1 s per word (minimum 3 s), so about 3–8 s per step and roughly 2 minutes for the whole tour; hovering is the way to read at leisure. The timer starts only after a step's animation finishes, and only after the live route search returns. Hovering the card holds it for up to 10 s (the bar turns tan), then it carries on, so a resting mouse can't stall the tour. Pause/Play or the space bar stops it; Next and Back still work. Tune the timing with `DWELL` at the top of `public/js/demo.js`.
- **Real drag in the demo:** the "Edit handles" step now edits the route for real, using the same handle and `/api/dragvia` call as a person dragging. `/api/demo-edit` picks the spot. It looks for a point on the selected route in a quiet neighborhood: no arterial within ~300 ft, 0.6 mi+ from the start and the shop, a straight stretch the route passes only once. One block across (300–750 ft) there must be a parallel street that past coffee rides have used. It then test-routes the top few candidates with the same window a drag uses. It keeps the first whose new stretch stays within ~600 ft of the old one and adds under a third of a mile, with a 6-second limit. If the open route has no such spot, the demo clicks the next passing option; if none has one, it falls back to the show-only handle. Afterwards the old line fades out as grey dashes. The Undo step really undoes the drag, then redoes it, unless the drag made the route Blocked.
- Demo shops trimmed to Funky Sol (bridge), Vaco House and Figure 8 (Govalle). Lynny's only route is Blocked (lake trail). Palomino's single route has no quiet one-block move. The Merit at 1105 S Lamar isn't in the shop list.
- Step counter fixed at 24: the notices and closures steps always show, saying when there's nothing to show. A stray "null" on the last card came from `replaceChildren` stringifying null; fixed.
- **Rapid clicking:** step changes now run one at a time (`go`/`nav` in demo.js). Clicks during a change are queued, not dropped. Next and Back count from the step the viewer is heading to, so three clicks move three steps. Forward jumps still pass through every step in between, because those steps pick the shop, set the date and start the route search, and their animations run instantly while clicks are queued. The card moves beside each highlight and slides away from the mouse, so a click on the backdrop or on the card's text within 1 s of a Next click also counts as Next. A lone stray click does nothing.
