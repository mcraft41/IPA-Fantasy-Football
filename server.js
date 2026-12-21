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
// Runs the roster/stats/auto-advance jobs from an in-process timer instead of relying
// on an external scheduler. Safe to leave on for a FREE Render plan too (it just won't
// fire reliably while the dyno is asleep — same as any other in-process timer there) —
// but it's really meant for a plan where the dyno stays awake around the clock, so the
// timer is actually guaranteed to run on schedule. Set INTERNAL_SCHEDULER=off to
// disable it (e.g. if you're relying on the GitHub Actions workflow instead and don't
// want both running).
const INTERNAL_SCHEDULER = (process.env.INTERNAL_SCHEDULER || 'on').toLowerCase() !== 'off';
const API_KEY = process.env.SYNC_API_KEY || 'change-me';
// Shared secret for the scheduled /api/cron/* endpoints (hit by an external scheduler
// such as a GitHub Actions workflow, since Render's free tier can't run its own cron and
// sleeps when idle). Set this in Render's environment variables and mirror it as a GitHub
// Actions secret — see README.md.
const CRON_SECRET = process.env.CRON_SECRET || 'change-me-cron';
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
 * LIVE DATA SOURCE — ESPN's public site API (replaces the earlier nflverse-based
 * setup, at the league's request: nflverse is a community archive that only publishes
 * after the fact, so it never moved during a live game).
 *
 * This is ESPN's own undocumented API — the same one espn.com's scoreboard and
 * box-score pages call — not an official, published, versioned API. There is no
 * equivalent "just fetch JSON" option on NFL.com: NFL's live data lives behind
 * api.nfl.com, which requires a private OAuth client NFL has not published for outside
 * use, so there's nothing stable to wire up there. If NFL.com ever publishes a public
 * API, this is the section to extend.
 *
 * Because it's unofficial, ESPN can change its response shape at any time without
 * notice, which would break these fetches silently. The code below reads fields by
 * name/label rather than fixed array position wherever ESPN's response allows it, and
 * every per-team/per-game fetch is wrapped so one bad response doesn't take down the
 * whole refresh — but none of this has been exercised against a real live game, since
 * this environment has no network path to espn.com to test with. Run the
 * Commissioner tab's manual "Run Complete NFL Roster Update" / "Run Stats Update Now"
 * buttons once and sanity-check the results before trusting the automated schedule.
 * ------------------------------------------------------------------------- */
const ESPN_BASE = 'https://site.api.espn.com/apis/site/v2/sports/football/nfl';

async function espnGet(pathAndQuery) {
  const res = await fetch(`${ESPN_BASE}${pathAndQuery}`, {
    headers: { 'User-Agent': 'CapRoomLeague/1.0 (+https://github.com/mcraft41/ipa-fantasy-football)' },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching ESPN ${pathAndQuery}`);
  return res.json();
}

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
// ESPN's own team abbreviations differ from the codes above for a couple of franchises
// (Washington is 'WSH' not 'WAS'; the Rams are always 'LAR', never the old 'LA' code).
// This app's existing D/ST ids/lineups were seeded using the codes above, so rather than
// change those (and break every league's existing data), fetches to ESPN are translated
// through this map instead.
const TEAM_CODE_TO_ESPN = { WAS: 'WSH', LA: 'LAR' };
function toEspnTeamCode(code) { return TEAM_CODE_TO_ESPN[code] || code; }

// This app's week numbers: preseason weeks are -2/-1/0 (Preseason Week 1/2/3), then the
// regular season starts at 1. ESPN's seasontype is 1=preseason, 2=regular, 3=postseason,
// with week numbers restarting at 1 within each type.
function appWeekToEspn(appWeek) {
  if (appWeek <= 0) return { seasonType: 1, week: appWeek + 3 };
  return { seasonType: 2, week: appWeek };
}

let _teamCache = null, _teamCacheAt = 0;
// ESPN's list of the 32 teams (id + its own abbreviation) — needed to loop team
// rosters and to resolve each team's numeric id. Cached for an hour since this is
// static data; refetched automatically after that in case of a franchise rename/move.
async function fetchEspnTeams() {
  if (_teamCache && (Date.now() - _teamCacheAt) < 60 * 60 * 1000) return _teamCache;
  const data = await espnGet('/teams?limit=32');
  const list = ((data.sports && data.sports[0] && data.sports[0].leagues && data.sports[0].leagues[0] && data.sports[0].leagues[0].teams) || [])
    .map(t => ({ id: t.team.id, abbreviation: t.team.abbreviation, name: t.team.name, displayName: t.team.displayName }));
  if (list.length) { _teamCache = list; _teamCacheAt = Date.now(); }
  return list;
}

async function fetchScoreboard(season, appWeek) {
  const { seasonType, week } = appWeekToEspn(appWeek);
  const data = await espnGet(`/scoreboard?seasontype=${seasonType}&week=${week}&year=${season}&limit=100`);
  return (data.events || []).map(ev => {
    const comp = ev.competitions && ev.competitions[0];
    const competitors = (comp && comp.competitors) || [];
    const home = competitors.find(c => c.homeAway === 'home') || {};
    const away = competitors.find(c => c.homeAway === 'away') || {};
    return {
      id: ev.id,
      completed: !!(comp && comp.status && comp.status.type && comp.status.type.completed),
      homeTeam: home.team && home.team.abbreviation,
      awayTeam: away.team && away.team.abbreviation,
      homeScore: parseInt(home.score, 10),
      awayScore: parseInt(away.score, 10),
    };
  });
}

// Figures out which teams have no game in a given app week (i.e. are on a bye), by
// checking which teams don't appear in that week's scoreboard at all. Best-effort: if
// the scoreboard fetch fails or comes back empty, nobody is marked as on bye rather
// than guessing.
async function fetchByeTeams(season, appWeek) {
  if (appWeek == null) return new Set();
  try {
    const events = await fetchScoreboard(season, appWeek);
    if (!events.length) return new Set();
    const playing = new Set();
    events.forEach(e => { if (e.homeTeam) playing.add(e.homeTeam); if (e.awayTeam) playing.add(e.awayTeam); });
    return new Set(Object.keys(TEAM_TO_DST_NAME).filter(code => !playing.has(toEspnTeamCode(code))));
  } catch (e) {
    return new Set();
  }
}

// Checks whether every game in a given app week has finished. Used by the auto-advance
// job so it doesn't push the league into a new week while games are still being played.
async function isWeekFullyFinal(season, appWeek) {
  const events = await fetchScoreboard(season, appWeek);
  if (!events.length) return false; // no schedule data yet — don't advance on a guess
  return events.every(e => e.completed);
}

// Normalizes ESPN's free-text injury status into the handful of labels the app
// surfaces to owners (ESPN's own values vary: 'Active', 'Questionable', 'Doubtful',
// 'Out', 'Injured Reserve', 'IR', 'PUP', 'Suspended', etc).
function normalizeStatus(raw) {
  const s = (raw || '').toUpperCase().trim();
  if (!s || s === 'ACTIVE' || s === 'ACT') return 'ACT';
  if (s.includes('IR') || s.includes('INJURED RESERVE')) return 'IR';
  if (s.includes('PUP')) return 'PUP';
  if (s.includes('SUSPEND')) return 'SUSPENDED';
  if (s.includes('DOUBT')) return 'DOUBTFUL';
  if (s.includes('QUESTION')) return 'QUESTIONABLE';
  if (s.includes('OUT')) return 'OUT';
  return s; // fall back to whatever ESPN said rather than hiding it
}

/* ---------------------------------------------------------------------------
 * MARKET SALARY PRICING — on every roster update, every player's price is set from
 * the average of DraftKings' and FanDuel's current NFL salary-cap slate prices (both
 * run the same "salary cap, pick a lineup under a budget" format this league uses).
 * If only one platform has a price for a player, that one is used alone; if neither
 * does, the player's price is left as whatever it already was (or the flat default,
 * for a brand-new player).
 *
 * IMPORTANT — same caveat as the ESPN section above, but more so: neither DraftKings
 * nor FanDuel publishes an official, documented, stable public API for this. These are
 * the internal endpoints their own lobby pages call, reverse-engineered the way most
 * hobbyist DFS tools do it. They can rename fields, require new auth/headers, rate-limit,
 * or block entirely at any time with zero notice, and this sandbox has no network path
 * to draftkings.com or fanduel.com to test against. Code below is defensive (every
 * platform fetch is wrapped so a failure there just means "that platform didn't
 * contribute a price this run," never a crash), but treat this as experimental until
 * you've watched a real "Run Complete NFL Roster Update" and confirmed prices moved
 * the way you expect.
 * ------------------------------------------------------------------------- */

// Loose name matching across three different sources that don't spell names the same
// way (suffixes, periods, hyphens): "Patrick Mahomes II" / "P. Mahomes" / "Mahomes".
function normalizeName(name) {
  return (name || '')
    .toLowerCase()
    .replace(/[.'`]/g, '')
    .replace(/\b(jr|sr|ii|iii|iv|v)\b\.?/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

// DraftKings: finds the current NFL "Classic" (full-roster) slate and pulls its
// player salaries. DK groups contests into draft groups by slate; this picks the
// draft group shared by the most contests, which in practice is reliably the
// main/Classic full-slate (single-game "Showdown" slates are split out into their own
// much smaller groups, so they naturally lose this vote).
async function fetchDraftKingsSalaries() {
  const lobby = await fetch('https://www.draftkings.com/lobby/getcontests?sport=NFL', {
    headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' },
  });
  if (!lobby.ok) throw new Error(`DraftKings lobby HTTP ${lobby.status}`);
  const lobbyData = await lobby.json();
  const contests = lobbyData.Contests || lobbyData.contests || [];
  if (!contests.length) throw new Error('DraftKings returned no NFL contests');

  const countByGroup = {};
  contests.forEach(c => {
    const dg = c.dg || c.DraftGroupId;
    if (dg != null) countByGroup[dg] = (countByGroup[dg] || 0) + 1;
  });
  const draftGroupId = Object.entries(countByGroup).sort((a, b) => b[1] - a[1])[0][0];

  const dgRes = await fetch(`https://api.draftkings.com/draftgroups/v1/draftgroups/${draftGroupId}/draftables`, {
    headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' },
  });
  if (!dgRes.ok) throw new Error(`DraftKings draftables HTTP ${dgRes.status}`);
  const dgData = await dgRes.json();
  const byName = {}, byTeam = {};
  (dgData.draftables || []).forEach(d => {
    const name = d.displayName || `${d.firstName || ''} ${d.lastName || ''}`.trim();
    const salary = Number(d.salary);
    if (!name || !salary) return;
    const posName = (d.position || (d.rosterSlotId && '') || '').toUpperCase();
    if (posName === 'DST' || posName === 'DEF') {
      const team = (d.teamAbbreviation || '').toUpperCase();
      if (team) byTeam[team] = salary;
    } else {
      byName[normalizeName(name)] = salary;
    }
  });
  return { byName, byTeam };
}

// FanDuel: finds the current NFL main slate (same "most contests share this id" trick
// as DraftKings above) and pulls its player salaries.
async function fetchFanDuelSalaries() {
  const listRes = await fetch('https://api.fanduel.com/fixture-lists?sport=NFL', {
    headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' },
  });
  if (!listRes.ok) throw new Error(`FanDuel fixture-lists HTTP ${listRes.status}`);
  const listData = await listRes.json();
  const fixtureLists = listData.fixture_lists || listData.fixtureLists || [];
  if (!fixtureLists.length) throw new Error('FanDuel returned no NFL fixture lists');
  // Prefer whichever fixture list has the most games — that's the full main slate,
  // as opposed to a single-game or short-slate special.
  const main = fixtureLists.slice().sort((a, b) =>
    ((b.fixtures || []).length) - ((a.fixtures || []).length)
  )[0];
  const fixtureListId = main.id;

  const playersRes = await fetch(`https://api.fanduel.com/fixture-lists/${fixtureListId}/players`, {
    headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' },
  });
  if (!playersRes.ok) throw new Error(`FanDuel players HTTP ${playersRes.status}`);
  const playersData = await playersRes.json();
  const list = playersData.players || playersData.data || [];
  const byName = {}, byTeam = {};
  list.forEach(p => {
    const name = p.full_name || `${p.first_name || ''} ${p.last_name || ''}`.trim();
    const salary = Number(p.salary);
    if (!name || !salary) return;
    const pos = (p.position || '').toUpperCase();
    if (pos === 'D' || pos === 'DST' || pos === 'DEF') {
      const team = (p.team && (p.team.abbreviation || p.team)) || '';
      if (team) byTeam[String(team).toUpperCase()] = salary;
    } else {
      byName[normalizeName(name)] = salary;
    }
  });
  return { byName, byTeam };
}

// Calls both platforms and averages whatever each one found. A platform that errors
// out just contributes nothing (logged, not thrown) rather than failing the whole
// roster refresh — the other platform's prices (or, failing that, existing prices)
// still go through.
async function fetchMarketSalaries() {
  const [dk, fd] = await Promise.all([
    fetchDraftKingsSalaries().catch(e => { console.warn('DraftKings pricing unavailable this run:', e.message); return null; }),
    fetchFanDuelSalaries().catch(e => { console.warn('FanDuel pricing unavailable this run:', e.message); return null; }),
  ]);

  function average(key, dkMap, fdMap) {
    const result = {};
    const names = new Set([...Object.keys(dkMap || {}), ...Object.keys(fdMap || {})]);
    names.forEach(n => {
      const vals = [];
      if (dkMap && dkMap[n] != null) vals.push(dkMap[n]);
      if (fdMap && fdMap[n] != null) vals.push(fdMap[n]);
      if (vals.length) result[n] = Math.round(vals.reduce((a, b) => a + b, 0) / vals.length / 100) * 100;
    });
    return result;
  }

  return {
    byName: average('byName', dk && dk.byName, fd && fd.byName),
    byTeam: average('byTeam', dk && dk.byTeam, fd && fd.byTeam),
    dkOk: !!dk, fdOk: !!fd,
  };
}

// Applies the DraftKings/FanDuel average onto every player in the pool (offense
// matched by normalized name, D/ST matched by team code). Players neither platform
// has a current listing for — a bye-week player, a practice-squad call-up, etc. —
// simply keep whatever salary they already had, rather than being zeroed out.
function applyMarketPricing(players, market) {
  let priced = 0;
  players.forEach(p => {
    if (p.pos === 'DST') {
      const v = market.byTeam[p.team];
      if (v != null) { p.salary = v; priced++; }
    } else {
      const v = market.byName[normalizeName(p.name)];
      if (v != null) { p.salary = v; priced++; }
    }
  });
  return priced;
}

/* ---------------------------------------------------------------------------
 * LIVE ROSTER REFRESH — lets the commissioner pull the current active NFL roster
 * (plus each player's status and bye week) with one click, instead of running a
 * separate script by hand. Loops all 32 teams' rosters from ESPN's site API.
 * ------------------------------------------------------------------------- */
async function fetchLiveRoster(season, appWeek) {
  const FANTASY_POS = ['QB', 'RB', 'WR', 'TE'];
  const teams = await fetchEspnTeams();
  const byeTeams = await fetchByeTeams(season, appWeek);
  const players = [];

  for (const team of teams) {
    try {
      const data = await espnGet(`/teams/${team.id}/roster`);
      const groups = data.athletes || [];
      groups.forEach(group => {
        (group.items || []).forEach(a => {
          const pos = a.position && a.position.abbreviation;
          if (!FANTASY_POS.includes(pos)) return;
          const name = a.fullName || a.displayName;
          if (!name) return;
          const injury = a.injuries && a.injuries[0];
          const rawStatus = injury && (injury.status || (injury.type && injury.type.description));
          players.push({
            name, pos, team: team.abbreviation,
            status: normalizeStatus(rawStatus),
            bye: byeTeams.has(team.abbreviation),
          });
        });
      });
    } catch (e) {
      // One team's roster failing to load shouldn't take down the whole refresh.
      console.warn(`ESPN roster fetch failed for ${team.abbreviation}: ${e.message}`);
    }
  }

  // Salary note: the old nflverse-based version estimated a DraftKings-style salary
  // from each player's season-long scoring average. ESPN's public site API doesn't
  // expose an equivalent single season-totals file, so newly-added players now get a
  // flat default by position instead — the commissioner can still hand-adjust any
  // salary afterward from the Commissioner tab, same as always.
  const FLAT_DEFAULT = { QB: 6000, RB: 5500, WR: 5500, TE: 4200 };
  players.forEach(p => {
    p.salary = FLAT_DEFAULT[p.pos];
    p.id = 'p_' + p.name.toLowerCase().replace(/[^a-z0-9]+/g, '_');
  });

  Object.entries(TEAM_TO_DST_NAME).forEach(([teamCode, name]) => {
    players.push({ id: 'p_' + name.toLowerCase().replace(/[^a-z0-9]+/g, '_'), name, pos: 'DST', team: teamCode, salary: 3000, status: 'ACT', bye: byeTeams.has(teamCode) });
  });

  return players;
}

// Merges a freshly-pulled roster into the league's existing player pool: matches by
// name (case-insensitive) so existing players keep their id (their history/lineups
// stay valid). By default (keepCurrentSalary=true) an existing player's salary is left
// alone — only team/pos/status/bye refresh, and new players get the flat default salary
// for their position. Set keepCurrentSalary=false to also overwrite existing players'
// salaries from the fresh pull.
function mergeRoster(existingPlayers, freshPlayers, keepCurrentSalary) {
  const byName = new Map(existingPlayers.map(p => [p.name.toLowerCase(), p]));
  let added = 0, updated = 0;
  freshPlayers.forEach(fp => {
    const existing = byName.get(fp.name.toLowerCase());
    if (existing) {
      existing.team = fp.team;
      existing.pos = fp.pos;
      existing.status = fp.status;
      existing.bye = fp.bye;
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

/* ---------------------------------------------------------------------------
 * LIVE STATS REFRESH — pulls real game stats from ESPN's scoreboard + box-score
 * endpoints, which update throughout a live game (unlike nflverse's after-the-fact
 * archive). Offense is standard PPR, computed directly from raw box-score stats since
 * ESPN doesn't publish a pre-computed fantasy-points column the way nflverse did.
 * Defense/special teams score on points-allowed (same tiers as before) plus sacks,
 * interceptions, and defensive/return touchdowns pulled from the box score and the
 * game's scoring-play log. Kickers are scored from the scoring-play log too, with
 * field goals tiered by distance (same ESPN-style tiers as this league always used).
 * ------------------------------------------------------------------------- */
const POINTS_ALLOWED_TIER = (pa) => {
  if (pa === 0) return 10;
  if (pa <= 6) return 7;
  if (pa <= 13) return 4;
  if (pa <= 20) return 1;
  if (pa <= 27) return 0;
  if (pa <= 34) return -1;
  return -4;
};

// Standard PPR offensive scoring: 1pt/25 pass yds, 4pt pass TD, -2 interception thrown,
// 1pt/10 rush or receiving yds, 6pt rush/receiving TD, 1pt per reception, -2 fumble
// lost, 2pt for a 2-point conversion.
function offensePoints(stat) {
  let pts = 0;
  pts += (stat.passYds || 0) / 25;
  pts += (stat.passTD || 0) * 4;
  pts += (stat.passInt || 0) * -2;
  pts += (stat.rushYds || 0) / 10;
  pts += (stat.rushTD || 0) * 6;
  pts += (stat.rec || 0) * 1;
  pts += (stat.recYds || 0) / 10;
  pts += (stat.recTD || 0) * 6;
  pts += (stat.fumLost || 0) * -2;
  pts += (stat.twoPt || 0) * 2;
  return Math.round(pts * 10) / 10;
}

// Pulls a named stat out of an ESPN box-score athlete row by matching the category's
// `labels` (column headers) rather than a fixed index, since ESPN doesn't guarantee
// column order and this is the part of the response most likely to shift over time.
function statByLabel(labels, statsArr, aliases) {
  for (const alias of aliases) {
    const idx = (labels || []).findIndex(l => (l || '').toUpperCase() === alias);
    if (idx !== -1) {
      const v = parseFloat(statsArr[idx]);
      if (!isNaN(v)) return v;
    }
  }
  return 0;
}

async function fetchGameBoxscoreStats(eventId) {
  const data = await espnGet(`/summary?event=${eventId}`);
  const offenseByName = {};
  const teamDefenseTotals = {}; // espnTeamAbbr -> { sacks, int }
  const ensure = (name) => offenseByName[name] || (offenseByName[name] = {});

  const boxTeams = (data.boxscore && data.boxscore.players) || [];
  boxTeams.forEach(teamBlock => {
    const teamAbbr = teamBlock.team && teamBlock.team.abbreviation;
    (teamBlock.statistics || []).forEach(cat => {
      const labels = cat.labels || [];
      (cat.athletes || []).forEach(row => {
        const name = row.athlete && (row.athlete.displayName || row.athlete.fullName);
        if (!name) return;
        const s = row.stats || [];
        if (cat.name === 'passing') {
          const b = ensure(name);
          b.passYds = statByLabel(labels, s, ['YDS']);
          b.passTD = statByLabel(labels, s, ['TD']);
          b.passInt = statByLabel(labels, s, ['INT']);
        } else if (cat.name === 'rushing') {
          const b = ensure(name);
          b.rushYds = statByLabel(labels, s, ['YDS']);
          b.rushTD = statByLabel(labels, s, ['TD']);
        } else if (cat.name === 'receiving') {
          const b = ensure(name);
          b.rec = statByLabel(labels, s, ['REC']);
          b.recYds = statByLabel(labels, s, ['YDS']);
          b.recTD = statByLabel(labels, s, ['TD']);
        } else if (cat.name === 'fumbles') {
          const b = ensure(name);
          b.fumLost = statByLabel(labels, s, ['LOST']);
        } else if ((cat.name === 'defensive' || cat.name === 'interceptions') && teamAbbr) {
          teamDefenseTotals[teamAbbr] = teamDefenseTotals[teamAbbr] || { sacks: 0, int: 0 };
          teamDefenseTotals[teamAbbr].sacks += statByLabel(labels, s, ['SACKS', 'SACK']);
          teamDefenseTotals[teamAbbr].int += statByLabel(labels, s, ['INT', 'NO']);
        }
      });
    });
  });

  // Fumble recoveries and defensive/return touchdowns aren't broken out as clean,
  // reliable per-team totals in the box-score stat categories, so those (plus kicker
  // scoring, which ESPN also doesn't tier by distance in the box score) come from the
  // human-readable scoring-play log instead — parsed on a best-effort basis.
  const scoringPlays = data.scoringPlays || [];
  const kickerPointsByName = {};
  const dstBonusByTeam = {}; // espnTeamAbbr -> extra points (defensive/return TD, safety)
  scoringPlays.forEach(play => {
    const text = play.text || '';
    const teamAbbr = play.team && play.team.abbreviation;
    let m;
    if ((m = text.match(/^(.*?)\s+(\d+)\s+Yd Field Goal/i))) {
      const dist = parseInt(m[2], 10);
      const pts = dist >= 50 ? 5 : dist >= 40 ? 4 : 3;
      kickerPointsByName[m[1].trim()] = (kickerPointsByName[m[1].trim()] || 0) + pts;
    } else if (/extra point/i.test(text) && !/no good|missed|blocked/i.test(text)) {
      if ((m = text.match(/^(.*?)\s+(Extra Point|Kick)/i))) {
        kickerPointsByName[m[1].trim()] = (kickerPointsByName[m[1].trim()] || 0) + 1;
      }
    } else if (teamAbbr && /interception return|fumble return|blocked .* return|defensive touchdown/i.test(text)) {
      dstBonusByTeam[teamAbbr] = (dstBonusByTeam[teamAbbr] || 0) + 6;
    } else if (teamAbbr && /safety/i.test(text)) {
      dstBonusByTeam[teamAbbr] = (dstBonusByTeam[teamAbbr] || 0) + 2;
    }
  });

  return { offenseByName, teamDefenseTotals, kickerPointsByName, dstBonusByTeam };
}

async function fetchWeeklyFantasyScores(season, appWeek) {
  const events = await fetchScoreboard(season, appWeek);
  const scoresByName = {};
  const pointsAllowedByEspnTeam = {};
  let dstNote = null;

  events.forEach(e => {
    if (e.homeTeam && !isNaN(e.awayScore)) pointsAllowedByEspnTeam[e.homeTeam] = e.awayScore;
    if (e.awayTeam && !isNaN(e.homeScore)) pointsAllowedByEspnTeam[e.awayTeam] = e.homeScore;
  });

  const defenseExtrasByEspnTeam = {};
  for (const e of events) {
    try {
      const { offenseByName, teamDefenseTotals, kickerPointsByName, dstBonusByTeam } = await fetchGameBoxscoreStats(e.id);
      Object.entries(offenseByName).forEach(([name, stat]) => { scoresByName[name] = offensePoints(stat); });
      Object.entries(kickerPointsByName).forEach(([name, pts]) => { scoresByName[name] = (scoresByName[name] || 0) + pts; });
      Object.entries(teamDefenseTotals).forEach(([teamAbbr, totals]) => {
        const extra = (totals.sacks || 0) * 1 + (totals.int || 0) * 2 + (dstBonusByTeam[teamAbbr] || 0);
        defenseExtrasByEspnTeam[teamAbbr] = (defenseExtrasByEspnTeam[teamAbbr] || 0) + extra;
      });
      Object.entries(dstBonusByTeam).forEach(([teamAbbr, pts]) => {
        if (!teamDefenseTotals[teamAbbr]) defenseExtrasByEspnTeam[teamAbbr] = (defenseExtrasByEspnTeam[teamAbbr] || 0) + pts;
      });
    } catch (err) {
      dstNote = (dstNote ? dstNote + ' ' : '') + `Could not load the box score for one game (event ${e.id}): ${err.message}.`;
    }
  }

  Object.entries(TEAM_TO_DST_NAME).forEach(([code, name]) => {
    const espnCode = toEspnTeamCode(code);
    const pa = pointsAllowedByEspnTeam[espnCode];
    if (pa == null) return; // team is on a bye, or this game hasn't reported a score yet
    const pts = POINTS_ALLOWED_TIER(pa) + (defenseExtrasByEspnTeam[espnCode] || 0);
    scoresByName[name] = Math.round(pts * 10) / 10;
  });

  return { scoresByName, dstNote };
}

function requireApiKey(req, res) {
  const key = req.headers['x-api-key'];
  if (key !== API_KEY) {
    sendJSON(res, 401, { error: 'Missing or incorrect X-Api-Key header.' });
    return false;
  }
  return true;
}

// Guards the /api/cron/* endpoints, which an external scheduler (GitHub Actions, in the
// README's setup) hits unattended on a timer. Accepts the key as either a header or a
// query string (?key=...), since the simplest schedulers are just a `curl` one-liner
// without custom-header support. Not meant as serious security — same trust model as the
// rest of this app — just enough that a stranger with the URL can't trigger writes.
function requireCronKey(req, res, url) {
  const key = req.headers['x-cron-key'] || url.searchParams.get('key');
  if (key !== CRON_SECRET) {
    sendJSON(res, 401, { ok: false, error: 'Missing or incorrect cron key.' });
    return false;
  }
  return true;
}

/* ---------------------------------------------------------------------------
 * SHARED CRON LOGIC — the actual work behind the three /api/cron/* endpoints above,
 * pulled out into plain functions so both the HTTP handlers and this server's own
 * built-in scheduler (runInternalScheduler, near the bottom of this file) can call the
 * exact same code instead of two copies drifting apart.
 * ------------------------------------------------------------------------- */
async function runRosterRefresh(seasonOverride) {
  const db = loadDB();
  const season = seasonOverride || (db.kv.settings && db.kv.settings.season) || new Date().getFullYear();
  const appWeek = db.kv.settings ? db.kv.settings.currentWeek : null;
  const freshPlayers = await fetchLiveRoster(season, appWeek);
  const existingPlayers = Array.isArray(db.kv.players) ? db.kv.players : [];
  const { players, added, updated } = mergeRoster(existingPlayers, freshPlayers, true);

  // Every roster update re-prices every player from the DraftKings/FanDuel average,
  // not just newly-added ones — see "MARKET SALARY PRICING" above for how and why.
  let priced = 0, dkOk = false, fdOk = false;
  try {
    const market = await fetchMarketSalaries();
    dkOk = market.dkOk; fdOk = market.fdOk;
    priced = applyMarketPricing(players, market);
  } catch (e) {
    console.warn('Market pricing skipped this run:', e.message);
  }

  db.kv.players = players;
  saveDB(db);
  return {
    season, appWeek, added, updated, total: players.length,
    priced, pricingSources: { draftKings: dkOk, fanDuel: fdOk },
    refreshedAt: new Date().toISOString(),
  };
}

async function runStatsRefresh(seasonOverride) {
  const db = loadDB();
  const season = seasonOverride || (db.kv.settings && db.kv.settings.season) || new Date().getFullYear();
  const appWeek = db.kv.settings ? db.kv.settings.currentWeek : null;
  if (appWeek == null) return { error: 'No current week set yet.' };

  const { scoresByName, dstNote } = await fetchWeeklyFantasyScores(season, appWeek);
  const players = Array.isArray(db.kv.players) ? db.kv.players : [];
  const byName = new Map(players.map(p => [p.name.toLowerCase(), p.id]));
  const scoresKey = 'week:' + appWeek + ':scores';
  const scores = db.kv[scoresKey] || {};
  let matched = 0;
  Object.entries(scoresByName).forEach(([name, pts]) => {
    const id = byName.get(name.toLowerCase());
    if (id) { scores[id] = pts; matched++; }
  });
  db.kv[scoresKey] = scores;
  saveDB(db);
  return { season, appWeek, matched, dstNote, refreshedAt: new Date().toISOString() };
}

async function runAutoAdvance() {
  const db = loadDB();
  const settings = db.kv.settings;
  if (!settings) return { error: 'League not set up yet.' };
  const season = settings.season || new Date().getFullYear();
  const appWeek = settings.currentWeek;

  const final = await isWeekFullyFinal(season, appWeek);
  if (!final) return { advanced: false, reason: 'Not every game in the current week is final yet.' };

  const scoresKey = 'week:' + appWeek + ':scores';
  const scores = db.kv[scoresKey] || {};
  if (!Object.keys(scores).length) {
    return { advanced: false, reason: 'Games are final, but stats haven’t been pulled for this week yet — waiting for the next stats refresh.' };
  }

  const newWeek = appWeek + 1;
  settings.currentWeek = newWeek;
  settings.weekLocked = false;
  db.kv.settings = settings;
  const weeks = Array.isArray(db.kv.weeks) ? db.kv.weeks : [];
  if (!weeks.includes(newWeek)) weeks.push(newWeek);
  db.kv.weeks = weeks;
  saveDB(db);
  return { advanced: true, fromWeek: appWeek, toWeek: newWeek };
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
  // tab. Pulls the current active roster straight from ESPN right here on the
  // server (no separate script needed), and merges it into the league's live player
  // pool (db.kv.players) — existing players keep their id/history, new ones get added.
  // No API key required, matching the rest of this app's "shared, no login" model —
  // it's gated by the Commissioner tab's passcode in the browser instead.
  //
  // Every completed roster update also re-prices every player (new and existing) from
  // the DraftKings/FanDuel salary average — see "MARKET SALARY PRICING" further up.
  // `keepCurrentSalary` still governs the old ESPN-only fallback behavior (what a
  // player's salary does when NEITHER platform has a current listing for them), but no
  // longer blocks the platform-average price from landing when one is found.
  if (req.method === 'POST' && url.pathname === '/api/roster/live-refresh') {
    try {
      const body = await readBody(req);
      const season = body.season || new Date().getFullYear();
      const keepCurrentSalary = body.keepCurrentSalary !== false; // default true — see mergeRoster below
      const db = loadDB();
      const appWeek = body.week != null ? body.week : (db.kv.settings ? db.kv.settings.currentWeek : null);
      const freshPlayers = await fetchLiveRoster(season, appWeek);

      const existingPlayers = Array.isArray(db.kv.players) ? db.kv.players : [];
      const { players, added, updated } = mergeRoster(existingPlayers, freshPlayers, keepCurrentSalary);

      let priced = 0, dkOk = false, fdOk = false;
      try {
        const market = await fetchMarketSalaries();
        dkOk = market.dkOk; fdOk = market.fdOk;
        priced = applyMarketPricing(players, market);
      } catch (e) {
        console.warn('Market pricing skipped this run:', e.message);
      }

      db.kv.players = players;
      saveDB(db);

      sendJSON(res, 200, {
        ok: true, season, added, updated, total: players.length, keepCurrentSalary,
        priced, pricingSources: { draftKings: dkOk, fanDuel: fdOk },
        refreshedAt: new Date().toISOString(),
      });
    } catch (e) {
      sendJSON(res, 502, { ok: false, error: 'Could not complete the roster update: ' + e.message });
    }
    return;
  }

  // ---- POST /api/stats/live-refresh  { season, week }  ----
  // One-click "run this week's stats" for the commissioner. Fetches real stats from
  // ESPN for the given app week and returns a { playerId: points } map the client
  // can drop straight into the score-entry table for review before saving. Doesn't
  // write scores itself — the commissioner still reviews and clicks Save Scores,
  // same as the manual paste-in flow.
  if (req.method === 'POST' && url.pathname === '/api/stats/live-refresh') {
    try {
      const body = await readBody(req);
      const season = body.season || new Date().getFullYear();
      const appWeek = body.week;
      if (appWeek == null) { sendJSON(res, 400, { ok: false, error: 'Expected { week }.' }); return; }

      const { scoresByName, dstNote } = await fetchWeeklyFantasyScores(season, appWeek);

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
        ok: true, season, appWeek,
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

  // ---- /api/cron/refresh-roster?key=...  (GET or POST) ----
  // Hourly automated player-status update. See runRosterRefresh() below for what it
  // does — this just gates it behind the cron key and reports the result as JSON. Hit
  // on a schedule either by an external scheduler (see README.md) or by this server's
  // own built-in timer (see runInternalScheduler() near the bottom of this file).
  if ((req.method === 'GET' || req.method === 'POST') && url.pathname === '/api/cron/refresh-roster') {
    if (!requireCronKey(req, res, url)) return;
    try {
      sendJSON(res, 200, { ok: true, ...(await runRosterRefresh(Number(url.searchParams.get('season')) || null)) });
    } catch (e) {
      sendJSON(res, 502, { ok: false, error: 'Roster cron failed: ' + e.message });
    }
    return;
  }

  // ---- /api/cron/refresh-stats?key=...  (GET or POST) ----
  // 30-minute (or more often, if set up that way) automated fantasy-score update. See
  // runStatsRefresh() below — unlike the Commissioner's manual "Run Stats Update"
  // button (which stages results for review), this saves automatically so owners
  // watching the leaderboard see it move without anyone having to click Save.
  if ((req.method === 'GET' || req.method === 'POST') && url.pathname === '/api/cron/refresh-stats') {
    if (!requireCronKey(req, res, url)) return;
    try {
      const result = await runStatsRefresh(Number(url.searchParams.get('season')) || null);
      if (result.error) { sendJSON(res, 400, { ok: false, error: result.error }); return; }
      sendJSON(res, 200, { ok: true, ...result });
    } catch (e) {
      sendJSON(res, 502, { ok: false, error: 'Stats cron failed: ' + e.message });
    }
    return;
  }

  // ---- /api/cron/auto-advance?key=...  (GET or POST) ----
  // Automatically opens next week once every game in the current week is final AND the
  // stats cron has actually recorded scores for it. See runAutoAdvance() below — mirrors
  // the Commissioner's manual "Advance to Next Week" button, just triggered by the
  // scheduler instead of a click. Never advances out of a locked week early and never
  // advances on a guess: if the schedule data isn't available yet, it does nothing and
  // reports why.
  if ((req.method === 'GET' || req.method === 'POST') && url.pathname === '/api/cron/auto-advance') {
    if (!requireCronKey(req, res, url)) return;
    try {
      const result = await runAutoAdvance();
      if (result.error) { sendJSON(res, 400, { ok: false, error: result.error }); return; }
      sendJSON(res, 200, { ok: true, ...result });
    } catch (e) {
      sendJSON(res, 502, { ok: false, error: 'Auto-advance cron failed: ' + e.message });
    }
    return;
  }

  sendJSON(res, 404, { error: 'Not found. See README.md for available endpoints.' });
});

// Built-in scheduler: fires the same three jobs the /api/cron/* endpoints expose,
// straight from this process's own timers — no external scheduler needed, as long as
// the dyno is actually staying up around the clock (a paid Render plan, basically any
// non-free host, or running this locally/on your own server). Logs each run's result
// to the console (visible in Render's Logs tab) instead of returning JSON, since
// nobody's making an HTTP request to see it.
function runInternalScheduler() {
  console.log('Internal scheduler is on: roster/status every hour, stats + auto-advance every 30 minutes.');

  const logResult = (label, promise) => {
    promise
      .then(result => console.log(`[scheduler] ${label}:`, JSON.stringify(result)))
      .catch(e => console.error(`[scheduler] ${label} failed:`, e.message));
  };

  // Hourly: player status/bye refresh.
  setInterval(() => logResult('refresh-roster', runRosterRefresh(null)), 60 * 60 * 1000);

  // Every 30 minutes: live stats, then check whether the week can auto-advance.
  setInterval(() => {
    logResult('refresh-stats', runStatsRefresh(null).then(async (result) => {
      logResult('auto-advance', runAutoAdvance());
      return result;
    }));
  }, 30 * 60 * 1000);

  // Run once shortly after startup too, rather than waiting a full hour/30 minutes for
  // the first data.
  setTimeout(() => logResult('refresh-roster (startup)', runRosterRefresh(null)), 15 * 1000);
  setTimeout(() => logResult('refresh-stats (startup)', runStatsRefresh(null)), 30 * 1000);
}

server.listen(PORT, () => {
  console.log(`Cap Room sync backend listening on port ${PORT}`);
  if (API_KEY === 'change-me') {
    console.warn('WARNING: SYNC_API_KEY is not set — using the insecure default. Set it before going live.');
  }
  if (CRON_SECRET === 'change-me-cron') {
    console.warn('WARNING: CRON_SECRET is not set — the /api/cron/* endpoints are using the insecure default. Set it before wiring up a scheduler.');
  }
  if (INTERNAL_SCHEDULER) {
    runInternalScheduler();
  } else {
    console.log('Internal scheduler is off (INTERNAL_SCHEDULER=off) — relying on an external scheduler for /api/cron/* instead.');
  }
});
