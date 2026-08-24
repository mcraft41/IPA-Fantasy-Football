/**
 * Cap Room backend — now doing double duty.
 *
 * PART 1 — STATS/ROSTER RELAY (original purpose)
 * The Claude.ai artifact version of the league lives in a browser (window.storage) with
 * no outside door for a script to write through. The companion script pushes weekly
 * stats and roster pulls here; the Commissioner tab in that artifact checks here.
 *
 * PART 2 — STANDALONE LEAGUE HOSTING (for people without Claude access)
 * This server ALSO serves the full league app as a plain web page (public/league.html)
 * and stores ALL of its data (settings, players, lineups, scores) here as simple
 * key/value pairs. Deploy this once, share the resulting URL with anyone — no Claude
 * account, no artifact link, no download required. They just open the URL like any
 * other website.
 *
 * RUN LOCALLY
 *   npm install
 *   SYNC_API_KEY=pick-a-secret node server.js
 *   Then open http://localhost:3000 in a browser.
 *
 * DEPLOY FOR FREE (Render.com example — see README.md for step-by-step)
 *   Build command: npm install
 *   Start command: node server.js
 *   Environment variable: SYNC_API_KEY = pick-a-secret
 *   Share the resulting https://your-app.onrender.com URL with your league.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const API_KEY = process.env.SYNC_API_KEY || 'change-me';
const DB_FILE = path.join(__dirname, 'data.json');

// Simple one-way hash for 4-digit lineup PINs. This is NOT meant to be bank-grade
// security — it's just enough to stop someone casually typing your name and editing
// your lineup for a laugh. A salted SHA-256 is plenty for that; anyone who really
// wants to brute-force a 4-digit PIN against a hash could, but the whole app has no
// login system to begin with, so this matches the existing trust model.
const PIN_SALT = 'cap-room-pin-v1';
function hashPin(pin) {
  return crypto.createHash('sha256').update(PIN_SALT + ':' + String(pin)).digest('hex');
}

function loadDB() {
  try {
    const db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    db.kv = db.kv || {};
    return db;
  }
  catch (e) { return { stats: {}, rosters: {}, kv: {} }; }
}
function saveDB(db) {
  fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
}

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' };
function serveStatic(res, filePath) {
  try {
    const data = fs.readFileSync(filePath);
    const ext = path.extname(filePath);
    res.writeHead(200, { 'Content-Type': (MIME[ext] || 'application/octet-stream') });
    res.end(data);
  } catch (e) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found: ' + filePath);
  }
}

function sendJSON(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Api-Key',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', chunk => { data += chunk; if (data.length > 5_000_000) req.destroy(); });
    req.on('end', () => {
      try { resolve(data ? JSON.parse(data) : {}); }
      catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

/* ---------------------------------------------------------------------------
 * LIVE ROSTER REFRESH — lets the commissioner pull the current active NFL
 * roster straight from nflverse (a free, community-maintained stats archive)
 * with one click in the app, instead of running the companion script by hand.
 * Same data source and logic as nfl_stats_sync.js's "roster" mode, just living
 * server-side so the standalone site can do it entirely on its own.
 * ------------------------------------------------------------------------- */
const NFLVERSE_BASE = 'https://github.com/nflverse/nflverse-data/releases/download';

const TEAM_TO_DST_NAME = {
  ARI: 'Cardinals D/ST', ATL: 'Falcons D/ST', BAL: 'Ravens D/ST', BUF: 'Bills D/ST',
  CAR: 'Panthers D/ST', CHI: 'Bears D/ST', CIN: 'Bengals D/ST', CLE: 'Browns D/ST',
  DAL: 'Cowboys D/ST', DEN: 'Broncos D/ST', DET: 'Lions D/ST', GB: 'Packers D/ST',
  HOU: 'Texans D/ST', IND: 'Colts D/ST', JAX: 'Jaguars D/ST', KC: 'Chiefs D/ST',
  LA: 'Rams D/ST', LAC: 'Chargers D/ST', LAR: 'Rams D/ST', LV: 'Raiders D/ST',
  MIA: 'Dolphins D/ST', MIN: 'Vikings D/ST', NE: 'Patriots D/ST', NO: 'Saints D/ST',
  NYG: 'Giants D/ST', NYJ: 'Jets D/ST', PHI: 'Eagles D/ST', PIT: 'Steelers D/ST',
  SEA: 'Seahawks D/ST', SF: '49ers D/ST', TB: 'Buccaneers D/ST', TEN: 'Titans D/ST',
  WAS: 'Commanders D/ST',
};

function parseCSV(text) {
  const rows = [];
  let row = [], field = '', inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i], next = text[i + 1];
    if (inQuotes) {
      if (c === '"' && next === '"') { field += '"'; i++; }
      else if (c === '"') { inQuotes = false; }
      else field += c;
    } else {
      if (c === '"') inQuotes = true;
      else if (c === ',') { row.push(field); field = ''; }
      else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
      else if (c === '\r') { /* skip */ }
      else field += c;
    }
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  const header = rows.shift() || [];
  return rows
    .filter(r => r.length === header.length)
    .map(r => Object.fromEntries(header.map((h, idx) => [h, r[idx]])));
}

async function downloadCSV(tag, asset) {
  const url = `${NFLVERSE_BASE}/${tag}/${asset}`;
  const res = await fetch(url, {
    headers: { 'User-Agent': 'CapRoomLeague/1.0 (+https://github.com/nflverse/nflverse-data)' },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
  return parseCSV(await res.text());
}

async function fetchLiveRoster(season) {
  const FANTASY_POS = ['QB', 'RB', 'WR', 'TE'];
  const rows = await downloadCSV('weekly_rosters', `roster_weekly_${season}.csv`);

  const latestByPlayer = {};
  rows.forEach(r => {
    if (!FANTASY_POS.includes(r.position)) return;
    if (r.status && r.status !== 'ACT') return;
    const key = r.gsis_id || r.full_name;
    const wk = parseInt(r.week, 10) || 0;
    if (!latestByPlayer[key] || wk > latestByPlayer[key].week) {
      latestByPlayer[key] = { name: r.full_name, pos: r.position, team: r.team, week: wk };
    }
  });

  let seasonPPG = {};
  try {
    const statRows = await downloadCSV('player_stats', `player_stats_${season}.csv`);
    const totals = {}, games = {};
    statRows.filter(r => String(r.season) === String(season)).forEach(r => {
      const name = r.player_display_name || r.player_name;
      const pts = parseFloat(r.fantasy_points_ppr);
      if (name && !isNaN(pts)) {
        totals[name] = (totals[name] || 0) + pts;
        games[name] = (games[name] || 0) + 1;
      }
    });
    Object.keys(totals).forEach(name => { seasonPPG[name] = totals[name] / Math.max(1, games[name]); });
  } catch (e) { /* fine — new players just get flat default salaries below */ }

  const FLOORS = { QB: 4500, RB: 4000, WR: 4000, TE: 3500 };
  const CEILS = { QB: 9200, RB: 9500, WR: 9500, TE: 7500 };
  const FLAT_DEFAULT = { QB: 6000, RB: 5500, WR: 5500, TE: 4200 };

  const players = Object.values(latestByPlayer).map(p => {
    const ppg = seasonPPG[p.name];
    let salary;
    if (ppg != null) {
      salary = Math.round((2200 + ppg * 320) / 100) * 100;
      salary = Math.max(FLOORS[p.pos], Math.min(CEILS[p.pos], salary));
    } else {
      salary = FLAT_DEFAULT[p.pos];
    }
    return { id: 'p_' + p.name.toLowerCase().replace(/[^a-z0-9]+/g, '_'), name: p.name, pos: p.pos, team: p.team, salary };
  });

  Object.entries(TEAM_TO_DST_NAME).forEach(([teamCode, name]) => {
    players.push({ id: 'p_' + name.toLowerCase().replace(/[^a-z0-9]+/g, '_'), name, pos: 'DST', team: teamCode, salary: 3000 });
  });

  return players;
}

// Merges a freshly-pulled roster into the league's existing player pool: matches by
// name (case-insensitive) so existing players keep their id (their history/lineups
// stay valid). By default (keepCurrentSalary=true) an existing player's salary is left
// alone — only team/pos refresh, and new players get nflverse-derived salaries. Set
// keepCurrentSalary=false to also overwrite existing players' salaries from the fresh
// pull (nflverse-derived, since a live DraftKings salary feed isn't something this can
// reliably do — see fetchDraftKingsSalaries below for why).
function mergeRoster(existingPlayers, freshPlayers, keepCurrentSalary) {
  const byName = new Map(existingPlayers.map(p => [p.name.toLowerCase(), p]));
  let added = 0, updated = 0;
  freshPlayers.forEach(fp => {
    const existing = byName.get(fp.name.toLowerCase());
    if (existing) {
      existing.team = fp.team;
      existing.pos = fp.pos;
      if (!keepCurrentSalary) existing.salary = fp.salary;
      updated++;
    } else {
      existingPlayers.push({ ...fp });
      byName.set(fp.name.toLowerCase(), fp);
      added++;
    }
  });
  return { players: existingPlayers, added, updated };
}

// DraftKings salaries were requested as a "real-time cost" source, but DraftKings has
// no public, documented, stable API for this — their salary data lives behind contest
// pages that require a live draft-group ID (which changes constantly) and isn't meant
// for outside scraping. Rather than build something that looks like it works but is
// actually fetching from an undocumented endpoint that could break or get blocked at
// any time with no warning, this returns null and the roster-refresh endpoint falls
// back to nflverse-derived salaries (which ARE a stable, intended-for-this public
// dataset) whenever "keep current salary" is turned off. If DraftKings publishes an
// official way to pull this, this is the function to fill in.
async function fetchDraftKingsSalaries() {
  return null;
}

/* ---------------------------------------------------------------------------
 * LIVE STATS REFRESH — one-click "run this week's stats" for the commissioner.
 * Pulls real game stats from nflverse (offense via player_stats' fantasy_points_ppr
 * column, which already matches standard PPR scoring; team defense via the schedules
 * file, scored on points-allowed only — sacks/INTs/return TDs aren't in a single clean
 * nflverse file, so those aren't included in the automated pull. The commissioner can
 * still hand-adjust any DST score after running this, same as always.
 * ------------------------------------------------------------------------- */

// This app's week numbers: preseason weeks are -2/-1/0 (Preseason Week 1/2/3), then the
// regular season starts at 1. nflverse numbers preseason weeks 1/2/3 separately from
// regular season weeks 1+, with a season_type column distinguishing them.
function appWeekToNflverse(appWeek) {
  if (appWeek <= 0) return { seasonType: 'PRE', nflWeek: appWeek + 3 };
  return { seasonType: 'REG', nflWeek: appWeek };
}

const POINTS_ALLOWED_TIER = (pa) => {
  if (pa === 0) return 10;
  if (pa <= 6) return 7;
  if (pa <= 13) return 4;
  if (pa <= 20) return 1;
  if (pa <= 27) return 0;
  if (pa <= 34) return -1;
  return -4;
};

async function fetchWeeklyFantasyScores(season, appWeek) {
  const { seasonType, nflWeek } = appWeekToNflverse(appWeek);
  const scoresByName = {};

  // Offense: player_stats already carries a standard-PPR fantasy_points_ppr column.
  const statRows = await downloadCSV('player_stats', `player_stats_${season}.csv`);
  statRows.forEach(r => {
    if (String(r.season) !== String(season)) return;
    if (String(r.week) !== String(nflWeek)) return;
    if ((r.season_type || r.game_type || '') !== seasonType) return;
    const name = r.player_display_name || r.player_name;
    const pts = parseFloat(r.fantasy_points_ppr);
    if (name && !isNaN(pts)) scoresByName[name] = Math.round(pts * 10) / 10;
  });

  // Defense: points-allowed only, from that week's final scores.
  let dstNote = null;
  try {
    const gameRows = await downloadCSV('schedules', 'games.csv');
    gameRows.forEach(r => {
      if (String(r.season) !== String(season)) return;
      if (String(r.week) !== String(nflWeek)) return;
      if ((r.game_type || '') !== seasonType) return;
      const homeScore = parseInt(r.home_score, 10), awayScore = parseInt(r.away_score, 10);
      if (isNaN(homeScore) || isNaN(awayScore)) return; // game hasn't been played/finalized yet
      const homeName = TEAM_TO_DST_NAME[r.home_team];
      const awayName = TEAM_TO_DST_NAME[r.away_team];
      if (homeName) scoresByName[homeName] = POINTS_ALLOWED_TIER(awayScore);
      if (awayName) scoresByName[awayName] = POINTS_ALLOWED_TIER(homeScore);
    });
  } catch (e) {
    dstNote = 'Could not fetch team defense scores this run (offense scores above are still good): ' + e.message;
  }

  return { scoresByName, seasonType, nflWeek, dstNote };
}

function requireApiKey(req, res) {
  const key = req.headers['x-api-key'];
  if (key !== API_KEY) {
    sendJSON(res, 401, { error: 'Missing or incorrect X-Api-Key header.' });
    return false;
  }
  return true;
}


const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const parts = url.pathname.split('/').filter(Boolean); // e.g. ['api','stats','latest']

  if (req.method === 'OPTIONS') { sendJSON(res, 204, {}); return; }

  if (url.pathname === '/health') { sendJSON(res, 200, { ok: true }); return; }

  // ---- Standalone league app: serve the page and its data ----
  // GET / or /league.html — the actual app, servable to anyone with the URL, no Claude needed.
  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/league.html')) {
    serveStatic(res, path.join(__dirname, 'public', 'league.html'));
    return;
  }

  // GET /api/kv/:key — read one piece of league data (settings, players, a week's lineups, etc.)
  if (req.method === 'GET' && parts[0] === 'api' && parts[1] === 'kv' && parts.length === 3) {
    const key = decodeURIComponent(parts[2]);
    const db = loadDB();
    if (!(key in db.kv)) { sendJSON(res, 200, { found: false }); return; }
    sendJSON(res, 200, { found: true, value: db.kv[key] });
    return;
  }

  // POST /api/kv/:key  { value }  — write one piece of league data. Open to anyone with the
  // URL, same as the Claude-artifact version's "shared" storage — there's no login system,
  // so anyone who can reach this server can submit a lineup or (in principle) write other
  // keys too. That matches the original app's trust model; it's not meant to hold anything
  // sensitive.
  if (req.method === 'POST' && parts[0] === 'api' && parts[1] === 'kv' && parts.length === 3) {
    const key = decodeURIComponent(parts[2]);
    try {
      const body = await readBody(req);
      if (!('value' in body)) { sendJSON(res, 400, { error: 'Expected { value: ... }.' }); return; }
      const db = loadDB();
      db.kv[key] = body.value;
      saveDB(db);
      sendJSON(res, 200, { ok: true });
    } catch (e) {
      sendJSON(res, 400, { error: 'Invalid JSON body: ' + e.message });
    }
    return;
  }

  // ---- POST /api/stats  { season, week, data }  (requires X-Api-Key) ----
  if (req.method === 'POST' && url.pathname === '/api/stats') {
    if (!requireApiKey(req, res)) return;
    try {
      const body = await readBody(req);
      const { season, week, data } = body;
      if (!season || !week || !data) { sendJSON(res, 400, { error: 'Expected { season, week, data }.' }); return; }
      const db = loadDB();
      db.stats[String(season)] = db.stats[String(season)] || {};
      db.stats[String(season)][String(week)] = { data, syncedAt: new Date().toISOString() };
      saveDB(db);
      sendJSON(res, 200, { ok: true, season, week, playerCount: Object.keys(data).length });
    } catch (e) {
      sendJSON(res, 400, { error: 'Invalid JSON body: ' + e.message });
    }
    return;
  }

  // ---- GET /api/stats/latest?season=2026 ----
  if (req.method === 'GET' && parts[0] === 'api' && parts[1] === 'stats' && parts[2] === 'latest') {
    const season = url.searchParams.get('season');
    const db = loadDB();
    const seasonStats = db.stats[String(season)] || {};
    const weeks = Object.keys(seasonStats).map(Number).sort((a, b) => b - a);
    if (!weeks.length) { sendJSON(res, 200, { found: false }); return; }
    const latestWeek = weeks[0];
    sendJSON(res, 200, { found: true, season: Number(season), week: latestWeek, ...seasonStats[latestWeek] });
    return;
  }

  // ---- GET /api/stats/:season/:week ----
  if (req.method === 'GET' && parts[0] === 'api' && parts[1] === 'stats' && parts.length === 4) {
    const [, , season, week] = parts;
    const db = loadDB();
    const entry = db.stats[season] && db.stats[season][week];
    if (!entry) { sendJSON(res, 200, { found: false }); return; }
    sendJSON(res, 200, { found: true, season: Number(season), week: Number(week), ...entry });
    return;
  }

  // ---- POST /api/roster  { season, players }  (requires X-Api-Key) ----
  if (req.method === 'POST' && url.pathname === '/api/roster') {
    if (!requireApiKey(req, res)) return;
    try {
      const body = await readBody(req);
      const { season, players } = body;
      if (!season || !Array.isArray(players)) { sendJSON(res, 400, { error: 'Expected { season, players: [...] }.' }); return; }
      const db = loadDB();
      db.rosters[String(season)] = { players, syncedAt: new Date().toISOString() };
      saveDB(db);
      sendJSON(res, 200, { ok: true, season, playerCount: players.length });
    } catch (e) {
      sendJSON(res, 400, { error: 'Invalid JSON body: ' + e.message });
    }
    return;
  }

  // ---- GET /api/roster/latest?season=2026 ----
  if (req.method === 'GET' && parts[0] === 'api' && parts[1] === 'roster' && parts[2] === 'latest') {
    const season = url.searchParams.get('season');
    const db = loadDB();
    const entry = db.rosters[String(season)];
    if (!entry) { sendJSON(res, 200, { found: false }); return; }
    sendJSON(res, 200, { found: true, season: Number(season), ...entry });
    return;
  }

  // ---- POST /api/roster/live-refresh  { season }  ----
  // One-click "run a complete NFL roster update" for the standalone site's Commissioner
  // tab. Pulls the current active roster straight from nflverse right here on the
  // server (no separate script needed), and merges it into the league's live player
  // pool (db.kv.players) — existing players keep their id/history, new ones get added.
  // No API key required, matching the rest of this app's "shared, no login" model —
  // it's gated by the Commissioner tab's passcode in the browser instead.
  if (req.method === 'POST' && url.pathname === '/api/roster/live-refresh') {
    try {
      const body = await readBody(req);
      const season = body.season || new Date().getFullYear();
      const keepCurrentSalary = body.keepCurrentSalary !== false; // default true — see mergeRoster below
      const freshPlayers = await fetchLiveRoster(season);

      const db = loadDB();
      const existingPlayers = Array.isArray(db.kv.players) ? db.kv.players : [];
      const { players, added, updated } = mergeRoster(existingPlayers, freshPlayers, keepCurrentSalary);
      db.kv.players = players;
      saveDB(db);

      sendJSON(res, 200, { ok: true, season, added, updated, total: players.length, keepCurrentSalary, refreshedAt: new Date().toISOString() });
    } catch (e) {
      sendJSON(res, 502, { ok: false, error: 'Could not complete the roster update: ' + e.message });
    }
    return;
  }

  // ---- POST /api/stats/live-refresh  { season, week }  ----
  // One-click "run this week's stats" for the commissioner. Fetches real stats from
  // nflverse for the given app week and returns a { playerId: points } map the client
  // can drop straight into the score-entry table for review before saving. Doesn't
  // write scores itself — the commissioner still reviews and clicks Save Scores,
  // same as the manual paste-in flow.
  if (req.method === 'POST' && url.pathname === '/api/stats/live-refresh') {
    try {
      const body = await readBody(req);
      const season = body.season || new Date().getFullYear();
      const appWeek = body.week;
      if (appWeek == null) { sendJSON(res, 400, { ok: false, error: 'Expected { week }.' }); return; }

      const { scoresByName, seasonType, nflWeek, dstNote } = await fetchWeeklyFantasyScores(season, appWeek);

      const db = loadDB();
      const players = Array.isArray(db.kv.players) ? db.kv.players : [];
      const byName = new Map(players.map(p => [p.name.toLowerCase(), p.id]));
      const scoresByPlayerId = {};
      let matched = 0;
      const unmatched = [];
      Object.entries(scoresByName).forEach(([name, pts]) => {
        const id = byName.get(name.toLowerCase());
        if (id) { scoresByPlayerId[id] = pts; matched++; }
        else unmatched.push(name);
      });

      sendJSON(res, 200, {
        ok: true, season, appWeek, nflverseSeasonType: seasonType, nflverseWeek: nflWeek,
        scoresByPlayerId, matched, unmatched: unmatched.slice(0, 30), unmatchedCount: unmatched.length, dstNote,
      });
    } catch (e) {
      sendJSON(res, 502, { ok: false, error: 'Could not complete the stats update: ' + e.message });
    }
    return;
  }

  // ---- POST /api/lineup/save  { week, managerName, pin, slots }  ----
  // PIN-protected lineup save. First time a manager name is used, whatever 4-digit PIN
  // comes in becomes that name's PIN going forward. Every save after that must match,
  // or the request is rejected — this is what stops anyone else from editing someone
  // else's lineup, while still requiring no account/login to set up in the first place.
  if (req.method === 'POST' && url.pathname === '/api/lineup/save') {
    try {
      const body = await readBody(req);
      const { week, managerName, pin, slots } = body;
      if (week == null || !managerName || !slots) {
        sendJSON(res, 400, { ok: false, error: 'Expected { week, managerName, pin, slots }.' });
        return;
      }
      if (!/^\d{4}$/.test(String(pin || ''))) {
        sendJSON(res, 400, { ok: false, error: 'PIN must be exactly 4 digits.' });
        return;
      }

      const db = loadDB();
      db.kv.managerPins = db.kv.managerPins || {};
      const nameKey = managerName.trim().toLowerCase();
      const incomingHash = hashPin(pin);
      const existingHash = db.kv.managerPins[nameKey];

      if (existingHash && existingHash !== incomingHash) {
        sendJSON(res, 403, { ok: false, error: 'Incorrect PIN for this name. If this isn\u2019t your first time using this name, double-check your PIN.' });
        return;
      }
      if (!existingHash) {
        db.kv.managerPins[nameKey] = incomingHash; // first use of this name — this PIN is now theirs
      }

      const lineupsKey = 'week:' + week + ':lineups';
      const lineups = db.kv[lineupsKey] || {};
      lineups[managerName] = { slots, submittedAt: new Date().toISOString() };
      db.kv[lineupsKey] = lineups;
      saveDB(db);

      sendJSON(res, 200, { ok: true, isNewName: !existingHash });
    } catch (e) {
      sendJSON(res, 400, { ok: false, error: 'Invalid request: ' + e.message });
    }
    return;
  }

  sendJSON(res, 404, { error: 'Not found. See README.md for available endpoints.' });
});

server.listen(PORT, () => {
  console.log(`Cap Room sync backend listening on port ${PORT}`);
  if (API_KEY === 'change-me') {
    console.warn('WARNING: SYNC_API_KEY is not set — using the insecure default. Set it before going live.');
  }
});
