# ACR Route Planner

Plans Austin Coffee Ride routes: a loop from one of the club's meeting spots that stops at a coffee shop late in the ride. It builds on rides the club has already ridden instead of inventing streets, checks every route against the club's safety rules, and flags construction on the ride date.

## Set it up on your computer

You don't need a Strava account or any keys. The planner needs:

- **Node.js 18 or newer.** Get the "LTS" installer from [nodejs.org](https://nodejs.org/en/download). The launcher checks for it and opens that page if it's missing.
- **An internet connection.** Routing, address search, closures and the map all come from public services.

### Windows

1. On this repository's GitHub page, click **Code → Download ZIP**, and unzip it somewhere you'll find it again.
2. Double-click **`Start Planner.cmd`**. If Windows shows "Windows protected your PC", click **More info → Run anyway**.
3. The first start installs what the planner needs (about a minute). After that it opens in your browser at http://localhost:5050.

### Mac

1. On this repository's GitHub page, click **Code → Download ZIP**. Safari unzips it into Downloads as `acr-route-planner-main`.
2. Double-click **`Start Planner.command`** in that folder. The first time, macOS refuses ("not opened because Apple could not verify it is free of malware"). Click **Done**. This happens because the launcher isn't signed with a paid Apple developer account, not because anything is wrong with it.
3. Open **System Settings → Privacy & Security** and scroll down to **Security**. Next to the message about `Start Planner.command`, click **Open Anyway**, enter your Mac password, then click **Open Anyway** again.
4. The first start installs what the planner needs (about a minute), then it opens in your browser at http://localhost:5050.

You only do steps 2–3 once. After that, double-clicking **`Start Planner.command`** just starts it.

Comfortable with Terminal? This downloads and starts it with no warning at all (only browser downloads get flagged):

```bash
cd ~ && curl -L https://github.com/andrewandjelic/acr-route-planner/archive/refs/heads/main.tar.gz | tar xz && open ~/acr-route-planner-main/"Start Planner.command"
```

### Both

Leave the black Terminal window open while you plan; close it to stop the planner. To update, download the ZIP again (or `git pull` if you cloned it).

From a terminal, `npm install` then `npm start` does the same thing. The planner only listens on your own computer. To share it on purpose (a hosting service, a trusted network): `HOST=0.0.0.0 npm start`. `PORT` sets the port.

### The route list is read-only

Hiding a proven ride from planning ("Not a usual coffee route?") is for the maintainer only, so the planner turns it off unless it's started in admin mode. Ride leaders who want a route hidden or restored should ask the maintainer.

Admin mode, PowerShell:

```powershell
$env:ACR_ADMIN='1'; npm start
```

Mac or Linux: `ACR_ADMIN=1 npm start`.

## Host it for the club (optional)

Setting `ACR_ACCESS_CODE` turns on hosted mode:

- **Access code on everything.** Every page, script and API call needs the club's access code first (any letter case), so guessing URLs gets nowhere.
- **Sign-in:** lasts 30 days. Five wrong codes from one address lock it out for 15 minutes.
- **Rate limits:** each visitor gets a fair share of route-building, and at most four routes build at once across everyone.
- **Route list:** read-only, even if `ACR_ADMIN` is set.

| Setting | What it does |
|---|---|
| `ACR_ACCESS_CODE` | The code riders type. Use more than one word: a single club word is easy to guess. |
| `ACR_SESSION_SECRET` | A long random string that keeps riders signed in across restarts. |
| `ACR_TRUST_PROXY=1` | Behind a hosting proxy, so lockouts and limits see each visitor's real address. Already set in `fly.toml`. |

The repo includes a `Dockerfile` and a `fly.toml` for [Fly.io](https://fly.io) (always on, Virginia region, 512 MB, a few dollars a month). Steps:

1. Install `flyctl`. Windows, in PowerShell: `iwr https://fly.io/install.ps1 -useb | iex`. Mac: `brew install flyctl`.
2. Sign up or sign in: `fly auth signup` or `fly auth login`.
3. Create the app from this folder without deploying yet: `fly launch --copy-config --no-deploy`. Pick a unique app name.
4. Set the secrets: `fly secrets set ACR_ACCESS_CODE="..." ACR_SESSION_SECRET="<long random string>"`.
5. Deploy: `fly deploy`. The planner is then at `https://<app-name>.fly.dev`.
6. Your own subdomain (optional): `fly certs add planner.example.com`, then add the CNAME record it prints at your DNS host.

To stop paying, delete the app: `fly apps destroy <app-name>`.

## Using it

1. **Plan the ride:** pick the start, the coffee shop (past ACR shops autocomplete), and the ride date (defaults to the coming Friday).
2. **Pick a route:** each card shows one verdict.
   - **Ready:** passes every check.
   - **Review:** something to look at.
   - **Blocked:** breaks a club rule as drawn.
3. **Review before you publish:**
   - Stats: distance, climbing, difficulty (peppers), coffee ETA.
   - The elevation profile.
   - The checklist. "Show" zooms the map to each finding.
   - Possible closures, and what the ride leaders will deal with.

Then adjust if needed and download the GPX. In Strava: Create Route → Import → choose the file.

- **Editing:** click the selected route to add a handle and drag it onto another street. Right-click a handle to remove it. Click a HWY marker to avoid that crossing. Every change can be undone (Ctrl+Z / Ctrl+Y). Edits never cut out the coffee stop.
- **Explore new roads:** tick it to skip the proven rides and route fresh loops that may leave the club's usual streets (a new area, or a different way to a familiar shop). The safety checks still run. Two things change: busy roads the club has never ridden show as Review instead of Blocked, and a route with more than a mile of new roads is marked Review so a leader scouts it first. Explore takes a minute or two.
- **Where the club has ridden:** the last row of the map legend draws every proven coffee ride (darker streets are ridden more often). It's what "familiar" means in the checks, and it turns on by itself with Explore results so new stretches stand out.
- **Sharing:** the page URL (`#start=…&shop=…&date=…`) re-runs the same plan.
- The **?** button explains the rules, the checks, and the map symbols.
- The previous UI is at `/classic/`.

## How it works

- **Library first.** `routes/` holds the club's proven rides, from Strava and Discord shares. `/api/plan` takes proven coffee rides **that start where you chose** and pass within 1.2 mi of the shop (river and expressway crossings count as extra distance). It splices the shop into the loop, late in the ride and never as an out-and-back. A ride that already passes the shop is used **as ridden**. When no proven ride fits, it routes new loops from that start with [BRouter](https://brouter.de) and the custom `data/acr.brf` profile.
- **Club rules** live in `data/avoid-corridors.json`, built from ride-leader feedback with geometry from OSM. Examples: no Cesar Chavez, no lake trail except the MoPac bridge, the wishbone bridge and Holly, no eastbound Barton Springs Rd through Zilker. Crossing a corridor at a light is fine; riding along one fails the check.
- **Other checks:**
  - No highways or sidewalks.
  - Only short gravel.
  - Busy roads only where past coffee rides went.
  - Highway crossings only where the club has crossed before.
  - As little arterial riding as possible.
  - Coffee in the second half of the ride.
  - A difficulty budget of miles + feet ÷ 100, in the 14–26 band.
- **Pfluger Bridge launch:** the start and finish always follow the club's usual paths (`data/launches-bridge.json`).
- **Construction and closures** (`closures.js`) come from the City of Austin's Roadway Work Zones permits (which include Austin Energy and Austin Water work), special-event street closures, and city news about closures near landmarks on the route. They are **flags only**: they never change or fail a route. TxDOT roads aren't covered (the DriveTexas API needs a key).

See `docs/AUDIT.md` for the December 2026 audit: what was fixed and what's still open.

## Data

- `data/rides.csv`: ride history export (shops, addresses, stats). Refresh from the Google Sheet's `/export?format=csv` URL.
- `data/route-curation.json`: manual tiers (`coffee` / `excluded`), written by the "Not a usual coffee route?" link (admin mode only).
- Start locations are in `server.js` (`START_LOCATIONS`). **The "North" start's coordinates are a placeholder.**
- Brand: `public/img/acr-logo.png`, plus the variables at the top of `public/css/app.css`.

## Credits, license and privacy

- Code: MIT license (see `LICENSE`). The route library and ride history are the club's; the license covers the planner, not the riders' routes.
- Map data © [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors (ODbL); the corridor, highway, signal, parking, river and arterial files in `data/` are derived from it. Routing by [BRouter](https://brouter.de). Closures from the City of Austin open data portal.
- Route files are committed without the rider's name and Strava profile link. Maintainers who commit routes need the git filter once per clone (see the top of `tools/gpx-public.js`).

