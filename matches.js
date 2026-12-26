// Sixer Live match aggregation (server-side, cached, shared across users).
//
// Why this exists: the phone app used to call CricketData directly with a
// 100-hits/day free key. Its `matches` fixtures list is flooded by Indian
// domestic fixtures (Ranji etc.), so the first pages the app could afford
// contained almost no international cricket, and the per-device daily cap
// burned out quickly leaving a stale domestic-only cache.
//
// Sources aggregated here (all cached aggressively):
//  1. ESPN public scoreboard header — discovers currently active series
//     (numeric series IDs change per tour, so they are never hardcoded).
//  2. ESPN per-series scoreboard?season=YYYY — full fixture list of each
//     discovered series plus known major franchise leagues (BBL/IPL/SA20/
//     CPL/MLC recurring IDs), giving upcoming internationals with dates,
//     venues, status and scores.
//  3. TheSportsDB eventsday (next 14 days) — adds internationals/leagues
//     ESPN header has not surfaced yet (e.g. SA v ENG Test, Super Smash).
//     Uses THESPORTSDB_KEY env if set, else the public test key (rate
//     limited, hence the long cache). Set a real key for production scale.
//  4. CricketData currentMatches — only if CRICKETDATA_KEY env is set on
//     the server (key stays server-side, never in the APK). Optional.
//
// Cache: fixtures 6h, live header merge 2min. One cached response is
// shared by every phone instead of each phone calling sources directly.
'use strict';

const UA = { 'User-Agent': 'Mozilla/5.0 (SixerLive server)' };
const SPORTSDB_KEY = process.env.THESPORTSDB_KEY || '123';
const CRICKETDATA_KEY = process.env.CRICKETDATA_KEY || '';
const KNOWN_SERIES = [
  { id: 8044, name: 'Big Bash League' },
  { id: 8048, name: 'Indian Premier League' },
  { id: 21275, name: 'SA20' },
  { id: 8623, name: 'Caribbean Premier League' },
  { id: 21266, name: 'Major League Cricket' },
];
const WINDOW_PAST = 3 * 86400000, WINDOW_FUTURE = 21 * 86400000;
const COUNTRIES = new Set(['india','pakistan','australia','england','bangladesh','sri lanka',
  'new zealand','south africa','afghanistan','zimbabwe','ireland','nepal','scotland','netherlands',
  'west indies','usa','united states','canada','uae','united arab emirates','oman','namibia',
  'papua new guinea','hong kong','malaysia','singapore','kenya','uganda','wales']);
const isCountryTeam = t => COUNTRIES.has(cleanTeam(t).toLowerCase().replace(/\s+women$/i, ''));
const SEARCH_QUERIES = ['India tour', 'tour of India', 'Australia tour', 'England tour',
  'Pakistan tour', 'South Africa tour', 'New Zealand tour', 'Sri Lanka tour',
  'Bangladesh tour', 'West Indies tour', 'Afghanistan tour', 'Zimbabwe tour'];

async function getJSON(url, ms) {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), ms || 15000);
  try {
    const r = await fetch(url, { headers: UA, signal: c.signal });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return await r.json();
  } finally { clearTimeout(t); }
}
const decode = s => String(s == null ? '' : s)
  .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'")
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ').trim();
const cleanTeam = s => decode(s).replace(/\s+Cricket$/i, '').trim();

// ---------- ESPN ----------
function normEspnEvent(e, seriesName, seriesId) {
  const c = (e.competitions || [])[0] || {};
  const comps = (c.competitors || []).slice().sort((a, b) => (a.order || 0) - (b.order || 0));
  if (comps.length < 2) return null;
  const teams = comps.map(x => cleanTeam((x.team || {}).displayName || (x.team || {}).name || ''));
  if (!teams[0] || !teams[1]) return null;
  const score = [];
  const session = (c.status || {}).session || '';
  const reviews = comps.map(x => {
    const rv = ((x.linescores || [])[0] || {}).reviews || null;
    return rv ? { left: rv.remaining, successful: rv.successful, unsuccessful: rv.unsuccessful } : null;
  });
  comps.forEach((x, i) => {
    (x.linescores || []).filter(l => l && l.isBatting).forEach(l => {
      const cats = ((l.statistics || {}).categories || [])[0], sv = {};
      ((cats && cats.stats) || []).forEach(z => { sv[z.name] = z.value; });
      const pship = (l.partnerships || []).slice(-1)[0];
      score.push({ inning: teams[i] + ' Innings', r: l.runs, w: l.wickets, o: normOvers(l.overs), session,
        ovRem: sv.remainingOvers !== '' && sv.remainingOvers !== undefined ? sv.remainingOvers : null,
        pship: pship ? pship.runs + ' (' + (pship.batsmen || []).reduce((a, b) => a + (+b.balls || 0), 0) + ')' : null,
        reviews });
    });
  });
  const st = (c.status || {}).type || {};
  const state = st.state || 'pre';
  const cls = c.class || {};
  const series = decode(seriesName || '');
  return {
    id: 'espn' + e.id,
    name: teams.join(' vs ') + (series ? ', ' + series : ''),
    series,
    teams, score,
    status: decode((c.status || {}).summary || st.detail || ''),
    venue: decode(((c.venue || {}).fullName) || ''),
    date: e.date || c.date || '',
    type: String(cls.eventType || cls.generalClassCard || '').toUpperCase(),
    intl: teams.every(isCountryTeam),
    ended: state === 'post',
    started: state !== 'pre',
    source: 'espn',
    // Needed for ball-by-ball: ESPN summary?event= under this series.
    espnSeries: seriesId ? String(seriesId) : '',
    espnEvent: String(e.id),
  };
}
async function espnHeader() {
  const j = await getJSON('https://site.web.api.espn.com/apis/v2/scoreboard/header?sport=cricket');
  const leagues = (((j.sports || [])[0] || {}).leagues) || [];
  const series = [], events = [];
  for (const lg of leagues) {
    if (lg.id) series.push({ id: lg.id, name: lg.name || lg.abbreviation || '' });
    for (const e of lg.events || []) {
      // Header events are slimmer than scoreboard events; normalise what
      // exists and let the series-season fetch fill the rest.
      const m = normEspnEvent(e, lg.name, lg.id);
      if (m) events.push(m);
      else if (e.name && e.date) {
        const parts = String(e.name).split(/\s+v(?:s)?\.?\s+/i).map(cleanTeam);
        if (parts.length > 1) events.push({
          id: 'espn' + e.id, name: parts.join(' vs ') + (lg.name ? ', ' + lg.name : ''),
          series: decode(lg.name || ''), teams: parts.slice(0, 2), score: [],
          status: e.status === 'post' ? 'Match finished' : (e.status === 'in' ? 'Live' : 'Match not started yet'),
          venue: '', date: e.date, type: '', intl: false,
          ended: e.status === 'post', started: e.status !== 'pre', source: 'espn',
          espnSeries: lg.id ? String(lg.id) : '', espnEvent: String(e.id),
        });
      }
    }
  }
  return { series, events };
}
async function espnSeriesFixtures(seriesList) {
  const year = new Date().getUTCFullYear();
  const out = [];
  const seen = new Set();
  const jobs = [];
  for (const s of seriesList) {
    if (!s.id || seen.has(String(s.id))) continue;
    seen.add(String(s.id));
    jobs.push((async () => {
      for (const y of [year, year + 1, year - 1]) {
        try {
          const j = await getJSON(
            `https://site.api.espn.com/apis/site/v2/sports/cricket/${s.id}/scoreboard?season=${y}`);
          const ev = j.events || [];
          if (!ev.length) continue;
          const lgName = ((j.leagues || [])[0] || {}).name || s.name;
          for (const e of ev) { const m = normEspnEvent(e, lgName, ((j.leagues || [])[0] || {}).id || s.id); if (m) out.push(m); }
          return;
        } catch (e) { /* try next season label */ }
      }
    })());
  }
  await Promise.allSettled(jobs);
  return out;
}

// ESPN search discovers upcoming tour series the header has not surfaced
// yet (series IDs are per-tour). League results for major-country tour
// queries, current/next season only, capped.
async function espnSearchSeries() {
  const year = new Date().getUTCFullYear();
  const seasonTags = [String(year), String(year + 1), year + '/' + String(year + 1).slice(2)];
  const found = new Map();
  await Promise.allSettled(SEARCH_QUERIES.map(async q => {
    const j = await getJSON('https://site.web.api.espn.com/apis/search/v2?query=' +
      encodeURIComponent(q) + '&limit=10');
    for (const r of j.results || []) {
      if (r.type !== 'league') continue;
      for (const c of r.contents || []) {
        const name = c.displayName || '';
        const id = c.defaultLeagueSlug || (String(c.uid || '').match(/l:(\d+)/) || [])[1];
        if (!id || c.sport !== 'cricket') continue;
        if (!seasonTags.some(t => name.includes(t))) continue;
        if (!found.has(String(id))) found.set(String(id), { id, name });
      }
    }
  }));
  return [...found.values()].slice(0, 24);
}

// ---------- TheSportsDB ----------
async function sportsDbFixtures(days) {
  const out = [];
  const today = new Date();
  const jobs = [];
  for (let i = 0; i < (days || 14); i++) {
    const d = new Date(today.getTime() + i * 86400000).toISOString().slice(0, 10);
    jobs.push((async () => {
      try {
        const j = await getJSON(
          `https://www.thesportsdb.com/api/v1/json/${SPORTSDB_KEY}/eventsday.php?d=${d}&s=Cricket`);
        for (const e of j.events || []) {
          const teams = [cleanTeam(e.strHomeTeam), cleanTeam(e.strAwayTeam)];
          if (!teams[0] || !teams[1]) continue;
          const series = decode(e.strLeague || '');
          const ts = e.strTimestamp ? e.strTimestamp + 'Z' : (e.dateEvent + 'T' + (e.strTime || '00:00:00') + 'Z');
          const result = decode(e.strResult || '');
          out.push({
            id: 'sdb' + e.idEvent,
            name: teams.join(' vs ') + (series ? ', ' + series : ''),
            series, teams, score: [],
            status: result || (decode(e.strStatus || '') && decode(e.strStatus) !== 'NS' ? decode(e.strStatus) : 'Match not started yet'),
            venue: decode(e.strVenue || ''),
            date: ts, type: /test championship|test/i.test(series) ? 'TEST' : '',
            intl: /world test|one day international|t20 international|icc/i.test(series),
            ended: !!result, started: !!result, source: 'sportsdb',
          });
        }
      } catch (e) { /* one day failing must not sink the feed */ }
    })());
  }
  await Promise.allSettled(jobs);
  return out;
}

// ---------- CricketData (optional, server key only) ----------
async function cricketDataCurrent() {
  if (!CRICKETDATA_KEY) return [];
  const out = [];
  for (let off = 0; off < 50; off += 25) {
    const j = await getJSON(
      `https://api.cricapi.com/v1/currentMatches?offset=${off}&apikey=${CRICKETDATA_KEY}`);
    const data = j.data || [];
    for (const m of data) {
      const teams = (m.teams || []).map(cleanTeam);
      if (teams.length < 2) continue;
      out.push({
        id: String(m.id), name: decode(m.name || teams.join(' vs ')), series: '',
        teams,
        score: (m.score || []).map(s => ({ inning: decode(s.inning || ''), r: s.r, w: s.w, o: s.o })),
        status: decode(m.status || ''), venue: decode(m.venue || ''),
        date: m.dateTimeGMT || m.date || '', type: String(m.matchType || '').toUpperCase(),
        intl: false, ended: !!m.matchEnded, started: !!m.matchStarted, source: 'cricketdata',
      });
    }
    if (data.length < 25) break;
  }
  return out;
}

// ---------- merge / dedupe ----------
const teamSlug = t => cleanTeam(t).toLowerCase().replace(/women|u19|under-19/g, '')
  .replace(/[^a-z0-9]+/g, ' ').trim();
function dedupeKey(m) {
  const day = String(m.date || '').slice(0, 10);
  const pair = (m.teams || []).map(teamSlug).sort().join('|');
  return pair + '@' + day;
}
function richness(m) {
  return (m.score && m.score.length ? 4 : 0) + (m.started ? 2 : 0) +
    (m.venue ? 1 : 0) + (m.source === 'espn' ? 2 : 0) + (m.intl ? 1 : 0) +
    (m.espnSeries ? 3 : 0);
}
function mergeMatches(lists) {
  const byKey = new Map(), byId = new Map();
  for (const list of lists) for (const m of list || []) {
    if (!m || !m.teams || !m.teams[0] || !m.teams[1]) continue;
    if (/^tba$/i.test(m.teams[0]) || /^tba$/i.test(m.teams[1])) continue;
    const k = dedupeKey(m);
    let prev = byKey.get(k) || byId.get(m.id);
    if (!prev) { // same teams, start times within 36h = same match (UTC vs local date slice)
      const tk = (m.teams || []).map(teamSlug).sort().join('|'), tm = Date.parse(m.date || '');
      for (const q of byKey.values()) {
        if ((q.teams || []).map(teamSlug).sort().join('|') === tk && tm && Date.parse(q.date || '') &&
            Math.abs(tm - Date.parse(q.date)) < 36 * 3600000) { prev = q; break; }
      }
    }
    if (!prev) { byKey.set(k, m); byId.set(m.id, m); }
    else {
      // Richer identity wins, fresher score/status overlays it, so a stale
      // fixture score never hides the live header score.
      const ballsOf = x => (x.score || []).reduce((a, z) => {
        const p = String(z.o || '0').split('.'); return a + (+p[0] || 0) * 6 + (+p[1] || 0); }, 0);
      const win = richness(m) > richness(prev) ? m : prev, lose = win === m ? prev : m;
      if (ballsOf(lose) > ballsOf(win)) {
        win.score = lose.score; win.status = lose.status;
        win.started = lose.started || win.started; win.ended = lose.ended;
      }
      if (!win.espnSeries && lose.espnSeries) { win.espnSeries = lose.espnSeries; win.espnEvent = lose.espnEvent; }
      byKey.delete(dedupeKey(prev)); byId.delete(prev.id);
      byKey.set(dedupeKey(win), win); byId.set(win.id, win);
    }
  }
  return [...byKey.values()];
}
function inWindow(m, now) {
  const t = Date.parse(m.date || '');
  if (!t) return !!m.started && !m.ended;
  return t >= now - WINDOW_PAST && t <= now + WINDOW_FUTURE;
}

// ---------- caches ----------
let fixturesCache = { at: 0, data: [] };
let liveCache = { at: 0, data: [], series: [] };
const FIXTURES_TTL = 6 * 3600000, LIVE_TTL = 30000; // live header 30s (was 2min)

async function getMatches(force) {
  const now = Date.now();
  const sources = [];
  if (force || now - liveCache.at > LIVE_TTL) {
    try {
      const h = await espnHeader();
      liveCache = { at: now, data: h.events, series: h.series };
    } catch (e) { /* keep stale live cache */ }
  }
  const nearStart = fixturesCache.data.some(m => { const t = Date.parse(m.date || '');
    return t && !m.ended && t - now <= 3 * 3600000 && now - t <= 14 * 3600000; });
  const fxTtl = nearStart ? 90000 : FIXTURES_TTL; // near/live fixtures 90s (was 10min)
  if (force || now - fixturesCache.at > fxTtl || !fixturesCache.data.length) {
    const searched = await espnSearchSeries().catch(() => []);
    const seriesList = KNOWN_SERIES.concat(liveCache.series || [], searched);
    const [espnFx, sdbFx, cdFx] = await Promise.all([
      espnSeriesFixtures(seriesList).catch(() => []),
      sportsDbFixtures(14).catch(() => []),
      cricketDataCurrent().catch(() => []),
    ]);
    const retained = fixturesCache.data.filter(m => { const t = Date.parse(m.date || '');
      return t && !m.ended && t <= now + 2 * 3600000 && now - t <= 14 * 3600000; });
    const merged = mergeMatches([espnFx, sdbFx, cdFx, retained]).filter(m => inWindow(m, now));
    if (merged.length) fixturesCache = { at: now, data: merged };
    if (espnFx.length) sources.push('espn');
    if (sdbFx.length) sources.push('sportsdb');
    if (cdFx.length) sources.push('cricketdata');
  }
  const all = mergeMatches([liveCache.data, fixturesCache.data])
    .filter(m => inWindow(m, now))
    .sort((a, b) => (Date.parse(a.date) || 9e15) - (Date.parse(b.date) || 9e15));
  return {
    ok: true, at: now, count: all.length, sources,
    fixturesAt: fixturesCache.at, liveAt: liveCache.at, matches: all,
  };
}

// ---------- Ball-by-ball (ESPN summary commentaries) ----------
// ESPN's public summary endpoint carries per-ball commentaries for the
// matches it covers (internationals, BBL/IPL/major leagues): shortText
// ("Stanlake to Malajczuk, SIX"), scoreValue, dismissal flag, batsman and
// bowler names, over/ball. It only returns a recent window of balls, so
// the app accumulates by key across polls. Cached 15s here and shared by
// every phone; the app falls back to calling ESPN directly until this
// server version is deployed.
function normOvers(o){const p=String(o||'0').split('.');const b=(+p[0]||0)*6+(+p[1]||0);return Math.floor(b/6)+'.'+(b%6)}
function parseEspnSummary(j) {
  const comp = (((j.header || {}).competitions) || [])[0] || {};
  const comps = (comp.competitors || []).slice().sort((a, b) => (a.order || 0) - (b.order || 0));
  const teams = comps.map(x => cleanTeam((x.team || {}).displayName || (x.team || {}).name || ''));
  const score = [];
  const session = (comp.status || {}).session || '';
  const reviews = comps.map(x => {
    const rv = ((x.linescores || [])[0] || {}).reviews || null;
    return rv ? { left: rv.remaining, successful: rv.successful, unsuccessful: rv.unsuccessful } : null;
  });
  comps.forEach((x, i) => {
    (x.linescores || []).filter(l => l && l.isBatting).forEach(l => {
      const cats = ((l.statistics || {}).categories || [])[0], sv = {};
      ((cats && cats.stats) || []).forEach(z => { sv[z.name] = z.value; });
      const pship = (l.partnerships || []).slice(-1)[0];
      score.push({ inning: teams[i] + ' Innings', r: l.runs, w: l.wickets, o: normOvers(l.overs), session,
        ovRem: sv.remainingOvers !== '' && sv.remainingOvers !== undefined ? sv.remainingOvers : null,
        pship: pship ? pship.runs + ' (' + (pship.batsmen || []).reduce((a, b) => a + (+b.balls || 0), 0) + ')' : null,
        reviews });
    });
  });
  const st = (comp.status || {}).type || {};
  const homeId = (((comps.find(x => x.homeAway === 'home') || comps[0] || {}).team) || {}).id;
  const balls = Object.values(comp.commentaries || {}).map(c => {
    const short = String(c.shortText || '');
    const ov = c.over || {};
    const ts = String((c.team && String(c.team.id) === String(homeId)) ? (c.homeScore || '') : (c.awayScore || '')).match(/(\d+)\/(\d+)/);
    return {
      key: 'e' + (c.period || 1) + '-' + c.id,
      seq: c.sequence || 0, period: c.period || 1,
      teamRuns: ts ? +ts[1] : null, teamWkts: ts ? +ts[2] : null,
      overComplete: !!ov.complete,
      otherBowler: ((c.otherBowler || {}).athlete || {}).displayName || '',
      over: ov.number ? ov.number - 1 : Math.floor(parseFloat(ov.actual || 0)),
      ball: ov.ball || 1,
      overLabel: String(ov.actual !== undefined ? ov.actual : ((ov.number ? ov.number - 1 : 0) + '.' + (ov.ball || 1))),
      batsman: ((c.batsman || {}).athlete || {}).displayName || '',
      bowler: ((c.bowler || {}).athlete || {}).displayName || '',
      runs: c.scoreValue !== undefined ? c.scoreValue : 0,
      extra: /leg bye/i.test(short) ? 'leg bye' : (/bye/i.test(short) ? 'bye' : (/wide/i.test(short) ? 'wide' : (/no ball/i.test(short) ? 'no ball' : ''))),
      wicket: !!((c.dismissal || {}).dismissal) || /,\s*OUT\b/i.test(short),
      commentary: decode(c.text || short).replace(/<[^>]+>/g, ''),
      shortText: short,
      batRuns: (c.batsman || {}).totalRuns,
      batBalls: (c.batsman || {}).faced,
      batFours: (c.batsman || {}).fours, batSixes: (c.batsman || {}).sixes,
      dismissalText: decode(((c.dismissal || {}).text) || ''),
      otherBatsman: ((c.otherBatsman || {}).athlete || {}).displayName || '',
      otherRuns: (c.otherBatsman || {}).totalRuns, otherBalls: (c.otherBatsman || {}).faced,
      otherFours: (c.otherBatsman || {}).fours, otherSixes: (c.otherBatsman || {}).sixes,
      bowlOvers: (c.bowler || {}).overs, bowlRuns: (c.bowler || {}).conceded,
      bowlWkts: (c.bowler || {}).wickets,
    };
  }).sort((a, b) => a.seq - b.seq);
  const cards = {};
  (j.matchcards || []).forEach(c => {
    const inn = c.inningsNumber || '1';
    cards[inn] = cards[inn] || { inning: (c.teamName || '') + ' Innings', batting: [], bowling: [] };
    if (c.headline === 'Batting') {
      cards[inn].inning = (c.teamName || '') + ' Innings';
      cards[inn].batting = (c.playerDetails || []).map(x => ({
        batsman: { name: x.playerName }, r: x.runs, b: x.ballsFaced,
        '4s': x.fours, '6s': x.sixes,
        sr: (+x.ballsFaced) ? (100 * (+x.runs) / (+x.ballsFaced)).toFixed(1) : '',
        dismissal: x.dismissal || '',
      }));
    }
    if (c.headline === 'Bowling') {
      cards[inn].bowling = (c.playerDetails || []).map(x => ({
        bowler: { name: x.playerName }, o: x.overs, r: x.conceded, w: x.wickets, eco: x.economyRate,
      }));
    }
  });
  const scorecard = Object.keys(cards).sort().map(k => cards[k])
    .filter(c => c.batting.length || c.bowling.length);
  return {
    ok: true, balls, score, teams,
    status: decode((comp.status || {}).summary || st.detail || ''),
    state: st.state || '',
    scorecard: scorecard.length ? { scorecard } : null,
  };
}
const bbbCache = new Map(); // "series:event" -> {at, data}
const bbbInflight = new Map();
const BBB_TTL = 1000; // 2s shared cache: with 3.5s app polling (and the app
// racing ESPN direct) worst case is a few seconds, not a full ball.
async function getBBB(series, event) {
  if (!/^\d+$/.test(String(series)) || !/^\d+$/.test(String(event)))
    throw new Error('numeric series and event required');
  const k = series + ':' + event;
  const hit = bbbCache.get(k);
  if (hit && Date.now() - hit.at < BBB_TTL) return hit.data;
  if (bbbInflight.has(k)) return bbbInflight.get(k);
  const job = (async () => {
    const j = await getJSON(
      `https://site.api.espn.com/apis/site/v2/sports/cricket/${series}/summary?event=${event}`, 10000);
    const data = parseEspnSummary(j);
    data.at = Date.now();
    bbbCache.set(k, { at: Date.now(), data });
    if (bbbCache.size > 64) bbbCache.delete(bbbCache.keys().next().value);
    return data;
  })();
  bbbInflight.set(k, job);
  try { return await job; } finally { bbbInflight.delete(k); }
}

module.exports = { getMatches, getBBB, parseEspnSummary, mergeMatches, dedupeKey, normEspnEvent, cleanTeam };
