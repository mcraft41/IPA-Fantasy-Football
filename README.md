[README.md](https://github.com/user-attachments/files/36663465/README.md)
# Cap Room backend

This server does two jobs now:

1. **Hosts the whole league as a normal website** — anyone with the URL can use it,
   whether or not they have a Claude account. This is the important one if you want
   people without Claude access in the league.
2. **Relay for the Claude.ai artifact version** — if you're running the league as a
   Claude artifact instead, this same server can also feed it weekly stats/roster
   pulls from the companion script. (Skip this if you're only using the standalone
   site — see below.)

Zero external dependencies (plain Node `http` + `fs`) — nothing to go wrong with
package installs.

## Option A: Host the league as a public website (no Claude needed)

This is the setup for "some people in the league don't/can't use Claude."

1. Deploy this `backend` folder (see **Deploy for free** below).
2. Share the resulting URL — e.g. `https://your-app.onrender.com` — with everyone in
   the league. That's it. They open it like any other website: no Claude account, no
   artifact link, no download.
3. All league data (settings, players, lineups, scores) lives on this server now,
   in `data.json`, at the path `backend/`. Unlike the relay use below, **this data
   matters and isn't automatically recreated** — see the persistence note below.

The page it serves lives at `public/league.html`. You generally don't need to touch it.

### Persistence note (important for Option A)

Some free hosts (Render's free tier, for instance) use an ephemeral filesystem — a
redeploy or restart can wipe `data.json`. For a short-lived event (a single-day office
league) that's usually fine. For anything that needs to survive weeks, either:
- pick a host with a persistent disk/volume (Render's paid tier, Fly.io volumes, a
  small VPS, etc.), or
- periodically back up `data.json` yourself (it's a plain JSON file — copy it
  somewhere safe), or
- ask for a proper database to be added instead of the flat file (a reasonable next
  step if this needs to run for a full season reliably).

## Option B: Relay for the Claude.ai artifact version

If you're running the league as a Claude artifact (not this standalone site) and just
want the companion script to push weekly stats/rosters to it automatically, see the
"Wiring it up" section at the bottom — same server, same deploy steps, different use.

## Endpoints

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | `/` or `/league.html` | none | The standalone league app itself |
| GET | `/api/kv/:key` | none | Read one piece of league data (Option A's storage) |
| POST | `/api/kv/:key` | none | Write one piece of league data (Option A's storage) |
| POST | `/api/stats` | `X-Api-Key` header | Script pushes `{ season, week, data }` (Option B) |
| GET | `/api/stats/latest?season=2026` | none | Check for the newest synced week (Option B) |
| GET | `/api/stats/:season/:week` | none | Fetch a specific week (Option B) |
| POST | `/api/roster` | `X-Api-Key` header | Script pushes `{ season, players }` (Option B) |
| GET | `/api/roster/latest?season=2026` | none | Check for the newest synced roster (Option B) |
| POST | `/api/roster/live-refresh` | none (Commissioner-tab gated) | One-click roster pull, now also tags each player's status (ACT/IR/OUT/etc) and bye week |
| POST | `/api/stats/live-refresh` | none (Commissioner-tab gated) | One-click stats pull for commissioner review before saving |
| GET/POST | `/api/cron/refresh-roster?key=...` | `CRON_SECRET` | **New.** Scheduled hourly player-status/bye refresh — auto-saves, no review step |
| GET/POST | `/api/cron/refresh-stats?key=...` | `CRON_SECRET` | **New.** Scheduled 30-minute live score refresh — auto-saves, no review step |
| GET/POST | `/api/cron/auto-advance?key=...` | `CRON_SECRET` | **New.** Advances to next week once that week's games are final and stats are in |
| GET | `/health` | none | Health check |

The `/api/kv/*` endpoints have no login, same as the original app's "shared, no
login" design — anyone with the URL can submit a lineup, which is the point, but also
means anyone with the URL could in principle write other keys too. Don't put anything
sensitive in this league. The `/api/stats` and `/api/roster` **write** endpoints (used
only by the companion script) require the API key so randoms can't push fake scores.

## Run it locally

```
cd backend
npm install        # no-op, there are no dependencies — just for convention
SYNC_API_KEY=pick-a-real-secret CRON_SECRET=pick-another-secret node server.js
```

Visit `http://localhost:3000/` to see the league itself, or `http://localhost:3000/health`
for a quick `{"ok":true}` check.

## Deploy for free — Render.com (recommended, easiest)

1. Put this `backend` folder in its own GitHub repo (or a folder in an existing one).
2. Go to [render.com](https://render.com) → sign up free → **New +** → **Web Service**.
3. Connect the repo. Render auto-detects Node; set:
   - **Build Command:** `npm install`
   - **Start Command:** `node server.js`
4. Under **Environment**, add variables:
   - `SYNC_API_KEY` = a secret you make up (only needed if you're also using Option B;
     harmless to set either way).
   - `CRON_SECRET` = another secret you make up — protects the `/api/cron/*`
     endpoints used by the automated features below.
5. Deploy. Render gives you a URL like `https://cap-room-sync.onrender.com`.
6. Visit that URL directly — you should see the league itself. Share this URL with
   your league.

Free tier note: Render's free web services spin down after ~15 minutes of no traffic
and take a few seconds to wake back up on the next request. **If you're on a paid
Render plan, this doesn't apply to you** — the dyno stays up around the clock, which
is exactly what the automated features below need to run reliably.

## Live data source: ESPN

The one-click roster/stats pulls, and all of the scheduled automation below, read
from ESPN's public site API (the same one espn.com's own scoreboard/box-score pages
use) — not from a static end-of-season archive, so stats and status actually move
during a live game.

A couple of honest caveats, since this is ESPN's own internal API rather than an
official, documented, versioned one:
- It can change shape at any time without notice, which would break these fetches.
  The code reads fields by name rather than fixed position wherever possible, and
  wraps each team/game fetch so one bad response doesn't take the whole refresh down
  — but this hasn't been exercised against a real live game yet (this environment has
  no network path to espn.com to test with). **Run the Commissioner tab's "Run
  Complete NFL Roster Update" and "Run Stats Update Now" buttons once and check the
  results before trusting the automated schedule.**
- NFL.com was the other source asked for, but it doesn't have an equivalent public
  API — NFL's live data lives behind `api.nfl.com`, which needs a private OAuth client
  NFL hasn't published for outside use. If that changes, `server.js`'s "LIVE DATA
  SOURCE" section at the top is where to add it.
- Kicker scoring (field-goal distance tiers) and defensive touchdowns/fumble
  recoveries are parsed from ESPN's scoring-play text log rather than a clean stat
  column, since ESPN doesn't break those out as neatly as passing/rushing/receiving
  stats. It's best-effort — matched by exact text pattern (e.g. "`Jones 43 Yd Field
  Goal`") — and the commissioner can always hand-correct a D/ST or kicker score from
  the Commissioner tab same as before.
- Salaries aren't priced from ESPN at all — see "Market pricing: DraftKings + FanDuel
  average," right below.

## Market pricing: DraftKings + FanDuel average

Every completed roster update (manual button, hourly automated refresh — doesn't
matter which) re-prices **every** player, not just new ones, from the average of
DraftKings' and FanDuel's current NFL salary-cap slate prices. Both run the same
"salary cap, build a lineup under a budget" contest format this league uses, which is
why those two specifically were picked as the reference prices.

- If both platforms have a price for a player, their prices are averaged (rounded to
  the nearest $100).
- If only one platform lists them, that one price is used alone.
- If neither platform has them listed this run (a bye week, a practice-squad call-up,
  someone between NFL teams, etc.), their price is left exactly as it was — never
  reset or zeroed out for lack of data.
- A brand-new player nobody's ever priced before, with no DK/FD listing either, gets
  the same flat default-by-position as before (adjustable by the commissioner).

**This is experimental and unverified.** Neither DraftKings nor FanDuel publishes an
official, documented, stable public API for salary data — the functions in
`server.js` (`fetchDraftKingsSalaries`, `fetchFanDuelSalaries`) hit the same internal
endpoints their own lobby pages call, the way most hobbyist DFS tools do it. That
means:
- Either one can change its response shape, add new auth requirements, rate-limit, or
  block this kind of access entirely, at any time, with no warning.
- This sandbox has no network path to draftkings.com or fanduel.com, so none of this
  has been tested against the real, current responses — only written to the shape
  those endpoints are commonly documented (by other open-source tools) to return.
- Each platform fetch is wrapped so a failure there just means "that platform
  contributed nothing this run" (logged, not thrown) — the other platform's prices,
  or failing that, whatever salaries already existed, still carry through untouched.

**Please run the Commissioner tab's "Run Complete NFL Roster Update" button once and
check the result message (it reports how many players got priced and which
platform(s) it came from) before relying on the automated hourly version.** If both
platforms come back unavailable, you'll see that in the message and in Render's Logs
tab (`Market pricing skipped this run: ...`) — salaries just won't move that run, and
the app keeps working normally otherwise.

## Automated features (new)

Four things now happen without anyone clicking a button:

1. **Hourly player-status updates** — IR, Out, Questionable, bye week, and other
   status changes are pulled in and shown as a badge next to the player's name
   (lineup builder, player pool). Previously, a player who wasn't fully active just
   silently disappeared from the pool instead of being flagged — that's fixed too.
2. **Live score updates every 30 minutes** — real stats are pulled from ESPN and saved
   straight into the current week's scores, so the Leaderboard and Players tabs move
   on their own while people have the page open (the page also polls in the browser
   every 60 seconds to pick up whatever the last server-side refresh found).
3. **Reuse last week's lineup** — a button next to "Submit Lineup" that copies a
   manager's most recent previous week's picks into the current week's draft for them
   to review/tweak and resubmit. Pure client-side logic — needs no setup.
4. **Auto-advance to the next week** — once every game in the current week is final
   *and* that week's stats have actually been pulled in, the league automatically
   opens the next week (same as clicking "Advance to Next Week" in the Commissioner
   tab).

Features 1, 2, and 4 need something to actually trigger them on a schedule. Since you're
on a **paid Render plan**, the simplest option is this server's own built-in scheduler —
no extra setup, no third-party account:

### Option 1 (recommended for a paid plan): built-in scheduler

`server.js` now runs its own timers — roster/status every hour, stats + the
auto-advance check every 30 minutes — directly in the Node process. This only works
reliably when the dyno doesn't sleep, which is exactly what you get on a paid plan.
It's on by default; nothing to configure. You'll see each run logged in Render's
**Logs** tab (`[scheduler] refresh-roster: {...}`, etc.) so you can confirm it's
firing and check its results.

To turn it off (e.g. if you'd rather drive everything from Option 2 below instead):
add an environment variable `INTERNAL_SCHEDULER` = `off` in Render.

You should still set `CRON_SECRET` (see below) even when using the built-in
scheduler, since the `/api/cron/*` endpoints stay reachable over HTTP too and are
worth keeping key-protected.

### Option 2: external scheduler (GitHub Actions)

This repo also includes `.github/workflows/scheduled-sync.yml`, which hits the same
three `/api/cron/*` endpoints over HTTP on a timer, for free, using GitHub's own
infrastructure. Useful as a backup to Option 1, or if you ever move off a plan that
keeps the dyno awake.

1. **On Render:** open your service → **Environment** → add `CRON_SECRET` = some long
   random string (anything — a password generator's output is fine) → save (this
   redeploys the service).
2. **On GitHub:** open this repo → **Settings** → **Secrets and variables** →
   **Actions** → **New repository secret**, and add two secrets:
   - `LEAGUE_URL` = your Render URL, e.g. `https://ipa-fantasy-football.onrender.com`
     (no trailing slash)
   - `CRON_SECRET` = the exact same string you just set in Render
3. That's it. The workflow starts running on its own once it's on the default branch.
4. To test it without waiting for the clock: go to the **Actions** tab → **Scheduled
   league sync** → **Run workflow** → pick a job (`roster`, `stats`, `advance`, or
   `all`) → **Run workflow**. Check the run's logs for the JSON response.

Notes:
- If both Option 1 and Option 2 are left on at once, the jobs just run twice —
  harmless, just a little redundant. Turn off one if you'd rather not.
- GitHub's scheduled workflows are "best effort" — a run can land a few minutes late
  during busy periods, so "every hour" / "every 30 minutes" means "about that often,"
  not to the second.
- Any other scheduler that can hit a URL on a timer works the same way too —
  cron-job.org, UptimeRobot (as a monitor with a URL), a Render paid **Cron Job**
  service, etc. Just have it call the three `/api/cron/*` URLs with the same `?key=`
  query string.

## Alternatives (also free)

- **Railway.app** — similar flow, connect repo, get a URL.
- **Fly.io** — `fly launch` in this folder, gives a persistent volume option for Option A.
- **Replit** — paste these files into a new Node repl, hit Run, share the repl's URL.

Any of these work — all you need is something that can run `node server.js` and stays
reachable at a URL. Fly.io is worth a look specifically for Option A since it offers
actual persistent volumes on the free tier, avoiding the ephemeral-disk caveat above.

## Wiring it up (Option B only — Claude artifact + relay)

- **Script side:** run with `--backend https://your-url.onrender.com --key your-secret`
  added to any `stats`, `roster`, or `watch` command — it'll POST results here in
  addition to writing the local JSON file.
- **Artifact side:** open the Commissioner tab → "Weekly stats sync" → paste the same
  URL once. Use "Check for synced stats" / "Check for synced roster" to pull in
  whatever the script has pushed.
- If you're using Option A (the standalone site) and also want the stats script to
  auto-feed it, just point the script at the same URL — leave the "Stats source URL"
  field on the site blank (it defaults to itself).
