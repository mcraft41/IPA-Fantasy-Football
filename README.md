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
SYNC_API_KEY=pick-a-real-secret node server.js
```

Visit `http://localhost:3000/` to see the league itself, or `http://localhost:3000/health`
for a quick `{"ok":true}` check.

## Deploy for free — Render.com (recommended, easiest)

1. Put this `backend` folder in its own GitHub repo (or a folder in an existing one).
2. Go to [render.com](https://render.com) → sign up free → **New +** → **Web Service**.
3. Connect the repo. Render auto-detects Node; set:
   - **Build Command:** `npm install`
   - **Start Command:** `node server.js`
4. Under **Environment**, add a variable: `SYNC_API_KEY` = a secret you make up (only
   needed if you're also using Option B; harmless to set either way).
5. Deploy. Render gives you a URL like `https://cap-room-sync.onrender.com`.
6. Visit that URL directly — you should see the league itself. Share this URL with
   your league.

Free tier note: Render's free web services spin down after ~15 minutes of no traffic
and take a few seconds to wake back up on the next request — the first visitor after
a quiet spell will see a few seconds' delay, then it's normal speed for everyone else.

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
