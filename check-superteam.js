#!/usr/bin/env node
/**
 * Draait elke paar minuten via GitHub Actions en doet vijf dingen:
 *  1. Stand per ronde bijhouden (rang en punten van Simons twee teams aan
 *     het einde van elke ronde) in data.json -> history.
 *  2. Werkelijke punten per speler en populariteit (ownership) opnieuw
 *     ophalen zodra de stand verandert, in data.json -> actual / ownership.
 *  3. Een pushmelding via ntfy.sh sturen als de stand is bijgewerkt.
 *  4. Een voorlopige stand berekenen voor wedstrijden die Superteam nog niet
 *     heeft verwerkt, op basis van ESPN, in data.json -> live.
 *  5. Eenmalig de punten van speelronde 1 t/m 5 narekenen (die tellen bij
 *     Superteam niet mee), in data.json -> early.
 *
 * Alle gebruikte API-adressen van Superteam zijn openbaar (geen inlog nodig).
 *
 * Omgevingsvariabele (GitHub Actions secret):
 *   NTFY_TOPIC  - geheime kanaalnaam voor ntfy.sh
 *
 * state.json (alleen de laatste "handtekening" van de stand) leeft via
 * actions/cache tussen runs en wordt niet gecommit.
 */

const fs = require('fs/promises');

const API = 'https://api.super-team.nl/api';
const ESPN = 'https://site.api.espn.com/apis/site/v2/sports/soccer/ned.1';
const EDITION_ID = 13;
const STATE_FILE = 'state.json';
const DATA_FILE = 'data.json';
const POOL_FILE = 'index.html'; // spelerslijst staat in <script id="pooldata">

const MY_LINEUPS = [
  { lineupId: 5485, naam: 'FC Sportfreunden' },
  { lineupId: 5486, naam: 'Prive' }
];

/* ---------- API ---------- */
async function getUrl(url, tries = 3) {
  for (let i = 1; ; i++) {
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`${res.status} op ${url}`);
      return await res.json();
    } catch (err) {
      if (i >= tries) throw err;
      await new Promise(r => setTimeout(r, 1000 * i));
    }
  }
}

const get = (path, tries) => getUrl(API + path, tries);

async function pool(items, size, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: size }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i]); }
  }));
  return out;
}

const edition = { first: null, seasonId: null };
const standingsFor = seq => get(`/ranks/lineups/editions/${EDITION_ID}/totals/${seq}?page=0&size=1000`);
const totalScore = s => (s.models || []).reduce((a, m) => a + (m.score || 0), 0);

/**
 * Haalt de stand op voor elke ronde vanaf de eerste ronde van deze editie.
 * Superteam geeft voor rondes die nog niet begonnen zijn dezelfde (cumulatieve)
 * stand terug als de laatste gespeelde ronde; daar stoppen we.
 */
async function allRounds() {
  const ed = await get(`/editions/${EDITION_ID}`);
  const first = ed.models[0].firstRoundSequence;
  edition.first = first;
  edition.seasonId = ed.models[0].seasonId;
  const rounds = [];
  let prevSum = -1;
  for (let seq = first; seq < first + 40; seq++) {
    let s;
    try { s = await standingsFor(seq); } catch { break; }
    const sum = totalScore(s);
    if (!s.models || !s.models.length || sum <= prevSum) break;
    rounds.push({ seq, ronde: seq - first + 1, standings: s });
    prevSum = sum;
  }
  return rounds;
}

/* ---------- spelerspool uit index.html ---------- */
const PARTS = new Set(['van', 'von', 'de', 'der', 'den', 'du', 'da', 'das', 'dos', 'do', 'del', 'di', 'el', 'le', 'la', 'ter', 'te', 'ten', "'t", 'of', 'bin', 'al']);
const norm = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
function nameKey(naam) {
  const toks = norm(naam).split(' ');
  const rest = toks.slice(1);
  while (rest.length && PARTS.has(rest[0])) rest.shift();
  return [toks[0], ...rest].join(' ');
}

async function loadPool() {
  const html = await fs.readFile(POOL_FILE, 'utf-8');
  const m = html.match(/<script[^>]*id="pooldata"[^>]*>([\s\S]*?)<\/script>/);
  const rows = m[1].trim().split('\n').slice(1).map(l => {
    const [club, pos, naam] = l.split(',');
    return { club, pos, naam, id: club + '|' + naam };
  });
  const byKey = new Map();
  for (const p of rows) {
    const k = nameKey(p.naam);
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push(p);
  }
  return byKey;
}

function matchPlayer(byKey, apiPlayer, apiClub) {
  const naam = [apiPlayer.firstname, apiPlayer.prefix, apiPlayer.lastname].filter(Boolean).join(' ');
  const cand = byKey.get(nameKey(naam));
  if (!cand) return null;
  if (cand.length === 1) return cand[0];
  const c = norm(apiClub);
  return cand.find(p => c.includes(norm(p.club)) || norm(p.club).includes(c)) || cand[0];
}

/* ---------- werkelijke punten + populariteit ---------- */
async function crawlPlayers(seq, lineupIds) {
  const byKey = await loadPool();
  const views = await pool(lineupIds, 4, id => get(`/lineups/${id}/view`).catch(() => null));
  const details = await pool(lineupIds, 4, id => get(`/lineups/${id}/details/totals/${seq}`).catch(() => null));

  const playerPool = new Map(); // api playerId -> pool speler
  const ownCount = {}, clubCount = {};
  let teams = 0;
  views.forEach(v => {
    const lu = v && v.models && v.models[0];
    const list = lu && (lu.players || lu.subs);
    if (!list || !list.length) return;
    teams++;
    for (const e of list) {
      const p = matchPlayer(byKey, e.player || {}, e.club && e.club.name);
      if (!p) continue;
      playerPool.set(e.playerId, p);
      ownCount[p.id] = (ownCount[p.id] || 0) + 1;
      clubCount[p.club] = (clubCount[p.club] || 0) + 1;
    }
  });

  const actual = {};
  details.forEach(d => {
    for (const s of (d && d.models) || []) {
      const p = playerPool.get(s.playerId);
      if (!p || actual[p.id]) continue;
      actual[p.id] = {
        m: s.played || 0, tp: (s.winScore || 0) + (s.tieScore || 0), cs: s.zero || 0,
        g: (s.goal || 0) + (s.penaltyHit || 0), y: s.yellow || 0, y2: s.yellow2 || 0, r: s.red || 0,
        og: s.ownGoal || 0, ps: s.penaltyStop || 0, pm: s.penaltyMiss || 0, tpm: 1, csm: 1
      };
    }
  });
  const okViews = views.filter(Boolean).length, okDetails = details.filter(Boolean).length;
  console.log(`Gecrawld: ${okViews}/${lineupIds.length} opstellingen, ${okDetails} puntenoverzichten, ${Object.keys(actual).length} spelers met punten.`);
  if (okViews < lineupIds.length * 0.95 || okDetails < lineupIds.length * 0.95) {
    throw new Error('Te veel opstellingen niet opgehaald, data.json niet aangepast.');
  }
  return {
    ownership: {
      totalTeams: teams,
      totalSlots: Object.values(clubCount).reduce((a, b) => a + b, 0),
      players: ownCount, clubs: clubCount
    },
    actual,
    poolOf: playerPool,
    views: lineupIds.map((id, i) => ({ id, view: views[i] }))
  };
}

/* ---------- punten van ALLE spelers, uit de wedstrijdverslagen ----------
 * De puntenoverzichten per opstelling dekken alleen spelers die iemand heeft.
 * Voor de rest rekenen we de cijfers zelf uit /matches/{id}/view na, met
 * dezelfde regels als Superteam (getoetst: identiek voor alle gekozen spelers). */
async function crawlMatchStats(seasonId, first, clubs) {
  const byKey = await loadPool();
  const roundList = (await get(`/seasons/${seasonId}/rounds`)).models.filter(r => r.sequence >= first);
  const perRound = await pool(roundList, 4, r => get(`/rounds/${r.id}/matches`).then(m => m.models || []));
  const played = perRound.flat().filter(m => m.homeScore != null && m.awayScore != null);
  const views = await pool(played, 4, m => get(`/matches/${m.id}/view`).then(v => v.models && v.models[0]).catch(() => null));
  const lists = await pool(played, 4, m => get(`/matches/${m.id}/players`).then(v => v.models || []).catch(() => []));
  if (views.filter(Boolean).length < played.length) throw new Error('Niet alle wedstrijdverslagen opgehaald.');

  const info = new Map();
  lists.flat().forEach(p => info.set(p.id, p));
  const st = new Map();
  const row = (id, club) => {
    if (!st.has(id)) st.set(id, { club: null, m: 0, tp: 0, cs: 0, g: 0, y: 0, y2: 0, r: 0, og: 0, ps: 0, pm: 0 });
    const s = st.get(id);
    if (club) s.club = club;
    return s;
  };
  played.forEach((m, i) => {
    const v = views[i];
    for (const side of ['home', 'away']) {
      const home = side === 'home';
      const gf = home ? m.homeScore : m.awayScore, ga = home ? m.awayScore : m.homeScore;
      const club = clubs[home ? m.homeClubId : m.awayClubId];
      for (const [slot, e] of Object.entries(v[side] || {})) {
        const s = row(e.playerId, club);
        if (!(Number(slot) <= 11 || e.replacementPlayerId != null)) continue; // bankzitter, niet ingevallen
        s.m++;
        s.tp += gf > ga ? 3 : gf === ga ? 1 : 0;
        if (ga === 0) s.cs++;
        s.g += (e.goals || []).length;
        s.og += (e.ownGoals || []).length;
        if (e.yellow != null) s.y++;
        if (e.yellow2 != null) s.y2++;
        if (e.red != null) s.r++;
        for (const p of e.penalties || []) {
          if (p.hit) s.g++;
          else { s.pm++; if (p.keeperId) row(p.keeperId).ps++; }
        }
      }
    }
  });

  const actual = {};
  let unmatched = 0;
  for (const [id, s] of st) {
    const p = matchPlayer(byKey, info.get(id) || {}, s.club);
    if (!p) { if (s.m) unmatched++; continue; }
    if (actual[p.id]) continue;
    const { club, ...x } = s;
    if (p.pos !== 'keeper' && p.pos !== 'verdediger') x.cs = 0;
    if (p.pos !== 'keeper') x.ps = 0;
    actual[p.id] = { ...x, tpm: 1, csm: 1 };
  }
  console.log(`Wedstrijdverslagen: ${played.length} wedstrijden, ${Object.keys(actual).length} spelers, ${unmatched} spelers met minuten niet in de spelerslijst.`);
  return actual;
}

/* ---------- opstellingen bewaren voor de voorlopige stand ---------- */
async function buildSquads(viewList, previous) {
  const prevTeams = new Map(((previous && previous.teams) || []).map(t => [t.id, t]));
  const prevPlayers = (previous && previous.players) || [];

  const players = [], index = new Map(), clubs = { ...((previous && previous.clubs) || {}) };
  const addPlayer = p => {
    if (!index.has(p.pid)) { index.set(p.pid, players.length); players.push(p); }
    return index.get(p.pid);
  };
  const teams = viewList.map(({ id, view }) => {
    const lu = view && view.models && view.models[0];
    const list = lu && (lu.players || lu.subs);
    if (!list || !list.length) {
      const old = prevTeams.get(id);
      if (!old) return { id, n: `Team ${id}`, s: [] };
      return { ...old, s: old.s.map(i => addPlayer(prevPlayers[i])) };
    }
    const mine = MY_LINEUPS.find(t => t.lineupId === id);
    const s = list.map(e => {
      clubs[e.club.id] = e.club.name;
      return addPlayer({
        pid: e.playerId,
        f: e.player.firstname || '', x: e.player.prefix || '', l: e.player.lastname || '',
        c: e.club.name, p: (e.transfer && e.transfer.position) || 'A'
      });
    });
    return { id, n: mine ? mine.naam : `Team ${id}`, s };
  });
  return { teams, players, clubs };
}

/* ---------- voorlopige stand ---------- */
const CLUB_KEYS = ['ado', 'az', 'ajax', 'cambuur', 'excelsior', 'twente', 'utrecht', 'feyenoord', 'fortuna', 'go ahead', 'groningen', 'nec', 'pec', 'psv', 'heerenveen', 'sparta', 'telstar', 'willem'];
const fold = s => String(s || '').replace(/[øØ]/g, 'o').replace(/[æÆ]/g, 'ae').replace(/ß/g, 'ss').replace(/[þÞ]/g, 'th')
  .normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
function clubKey(name) {
  const n = fold(name);
  return CLUB_KEYS.find(k => n.split(' ').includes(k) || (k.length > 3 && n.includes(k))) || n;
}
function distance(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++)
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}
function findRow(rows, p) {
  const ck = clubKey(p.c), fn = fold(p.f), ln = fold(p.l);
  const full = fold([p.f, p.x, p.l].filter(Boolean).join(' '));
  const c = rows.filter(r => r.ck === ck);
  const last = ln.split(' ').pop();
  const tail = r => r.nn.split(' ').pop();
  return c.find(r => r.nn === full) || c.find(r => r.nn === fold(`${p.f} ${p.l}`))
    || c.find(r => r.nn.endsWith(' ' + ln) && r.nn[0] === fn[0]) || c.find(r => r.nn.endsWith(' ' + ln))
    || c.find(r => tail(r) === last && r.nn[0] === fn[0])
    || (last.length >= 6 && c.find(r => r.nn[0] === fn[0] && distance(tail(r), last) <= 2)) || null;
}
function playerPoints(m, pos) {
  if (!m || !m.app) return 0;
  const goal = pos === 'K' || pos === 'D' ? 6 : pos === 'M' ? 4 : 3;
  const clean = m.ga === 0 ? (pos === 'K' ? 4 : pos === 'D' ? 1 : 0) : 0;
  const result = m.gf > m.ga ? 3 : m.gf === m.ga ? 1 : 0;
  return 1 + result + clean + m.g * goal - m.y - 2 * m.y2 - 4 * m.r - 2 * m.og + 3 * m.ps - 3 * m.pm;
}
function matchRows(s) {
  const comp = s.header.competitions[0];
  const score = {};
  comp.competitors.forEach(c => { score[c.homeAway] = Number(c.score) || 0; });
  const second = new Set(), missed = {}, stopped = { home: 0, away: 0 };
  const sideOf = name => {
    for (const r of s.rosters || []) if ((r.roster || []).some(p => p.athlete.displayName === name)) return r.homeAway;
    return null;
  };
  for (const k of s.keyEvents || []) {
    const type = (k.type && k.type.text) || '';
    const who = ((k.participants || [])[0] || {}).athlete;
    const name = who && who.displayName;
    if (/second yellow/i.test(k.text || '') && name) second.add(name);
    if (/^Penalty - (Missed|Saved)/i.test(type) && name) {
      missed[name] = (missed[name] || 0) + 1;
      const side = sideOf(name);
      if (side) stopped[side === 'home' ? 'away' : 'home']++;
    }
  }
  const rows = [];
  for (const r of s.rosters || []) {
    const gf = score[r.homeAway], ga = score[r.homeAway === 'home' ? 'away' : 'home'], ck = clubKey(r.team.displayName);
    let keeperDone = false;
    for (const p of r.roster || []) {
      const st = {};
      (p.stats || []).forEach(x => { st[x.name] = x.value; });
      const name = p.athlete.displayName, two = second.has(name), app = st.appearances ? 1 : 0;
      const isKeeper = !keeperDone && app && p.position && p.position.abbreviation === 'G';
      if (isKeeper) keeperDone = true;
      rows.push({
        nn: fold(name), ck, app, gf, ga, g: st.totalGoals || 0, og: st.ownGoals || 0,
        y: two ? 1 : (st.yellowCards || 0), y2: two ? 1 : 0, r: two ? 0 : (st.redCards || 0),
        pm: missed[name] || 0, ps: isKeeper ? stopped[r.homeAway] : 0
      });
    }
  }
  return rows;
}
const ymd = d => d.toISOString().slice(0, 10).replace(/-/g, '');

async function computeLive(seasonId, standings, cur, squads) {
  const roundList = (await get(`/seasons/${seasonId}/rounds`)).models.filter(r => r.sequence >= cur.first);
  const perRound = await pool(roundList, 4, r => get(`/rounds/${r.id}/matches`).then(m => m.models || []));

  const events = new Map();
  const days = Array.from({ length: 17 }, (_, i) => ymd(new Date(Date.now() + (1 - i) * 86400000)));
  const boards = await pool(days, 3, d => getUrl(`${ESPN}/scoreboard?dates=${d}`));
  boards.forEach(b => (b.events || []).forEach(e => {
    const c = e.competitions[0], team = side => c.competitors.find(x => x.homeAway === side);
    events.set(`${clubKey(team('home').team.displayName)}|${clubKey(team('away').team.displayName)}`, {
      id: e.id, date: e.date, state: e.status.type.state, detail: e.status.type.shortDetail,
      hs: Number(team('home').score), as: Number(team('away').score),
      hn: team('home').team.displayName, an: team('away').team.displayName
    });
  }));

  const rounds = roundList.map((r, i) => ({
    seq: r.sequence,
    matches: perRound[i].map(m => {
      const home = squads.clubs[m.homeClubId], away = squads.clubs[m.awayClubId];
      const ev = events.get(`${clubKey(home)}|${clubKey(away)}`);
      return { home, away, official: m.homeScore != null, hs: m.homeScore, as: m.awayScore, ev };
    })
  }));

  // Superteam zet de wedstrijden van een ronde soms pas laat in de API (ronde
  // nog onzichtbaar, 0 wedstrijden) terwijl de eerste wedstrijd al gespeeld is.
  // ESPN-wedstrijden die bij geen enkele bekende wedstrijd horen, gaan dan naar
  // de eerste lege ronde na de laatste ronde met wedstrijden.
  const used = new Set(rounds.flatMap(r => r.matches).map(m => `${clubKey(m.home)}|${clubKey(m.away)}`));
  const lastFilled = rounds.reduce((a, r, i) => r.matches.length ? i : a, -1);
  const empty = rounds[lastFilled + 1];
  if (empty && !empty.matches.length) {
    const name = n => Object.values(squads.clubs).find(c => clubKey(c) === clubKey(n)) || n;
    const after = rounds.flatMap(r => r.matches).reduce((a, m) => m.ev && m.ev.date > a ? m.ev.date : a, '');
    for (const [key, ev] of events) {
      if (used.has(key) || ev.date <= after) continue;
      empty.matches.push({ home: name(ev.hn), away: name(ev.an), official: false, hs: null, as: null, ev });
    }
    if (empty.matches.length) console.log(`Ronde ${empty.seq - cur.first + 1} nog leeg bij Superteam, ${empty.matches.length} wedstrijd(en) van ESPN gebruikt.`);
  }

  const open = rounds.flatMap(r => r.matches).filter(m => !m.official && m.ev && m.ev.state !== 'pre');
  const summaries = await pool(open, 3, m => getUrl(`${ESPN}/summary?event=${m.ev.id}`));
  const perMatch = summaries.map(matchRows);

  const score = new Map(standings.models.map(m => [m.lineupId, m]));
  const pts = squads.players.map(p => perMatch.reduce((a, rows) => a + playerPoints(findRow(rows, p), p.p), 0));
  const result = squads.teams.map(t => {
    const o = score.get(t.id) || { score: 0, rank: null };
    const add = t.s.reduce((a, i) => a + pts[i], 0);
    return { id: t.id, n: t.n, or: o.rank, o: o.score, l: o.score + add, ok: t.s.length === 11 };
  }).sort((a, b) => b.l - a.l || a.or - b.or);
  let rank = 0, last = null;
  result.forEach((r, i) => { if (r.l !== last) { rank = i + 1; last = r.l; } r.r = rank; });

  const started = rounds.filter(r => r.matches.some(m => m.official || (m.ev && m.ev.state !== 'pre')));
  const shown = started[started.length - 1] || rounds[0];

  // Punten en rang binnen de getoonde ronde: totaal min de stand na de vorige ronde.
  let base = new Map();
  if (shown.seq > cur.first) {
    const prev = await standingsFor(shown.seq - 1);
    base = new Map((prev.models || []).map(m => [m.lineupId, m.score || 0]));
  }
  result.forEach(r => { r.rp = r.l - (base.get(r.id) || 0); });
  const byRound = [...result].sort((a, b) => b.rp - a.rp);
  rank = 0; last = null;
  byRound.forEach((r, i) => { if (r.rp !== last) { rank = i + 1; last = r.rp; } r.rr = rank; });
  const status = m => m.official ? 'official' : !m.ev || m.ev.state === 'pre' ? 'pre' : m.ev.state === 'in' ? 'live' : 'done';
  return {
    ronde: shown.seq - cur.first + 1,
    counted: open.length,
    incomplete: result.filter(r => !r.ok).length,
    matches: shown.matches.map(m => ({
      h: m.home, a: m.away, st: status(m),
      hs: m.official ? m.hs : m.ev && m.ev.state !== 'pre' ? m.ev.hs : null,
      as: m.official ? m.as : m.ev && m.ev.state !== 'pre' ? m.ev.as : null,
      t: m.ev && m.ev.state === 'in' ? m.ev.detail : null,
      d: m.ev ? m.ev.date : null
    })).sort((x, y) => String(x.d).localeCompare(String(y.d))),
    rows: result.map(({ ok, ...r }) => r)
  };
}

/* ---------- speelronde 1 t/m 5 (fictief) ----------
 * Superteam telt pas vanaf speelronde 6 en geeft voor de rondes daarvoor geen wedstrijden terug.
 * De punten van die rondes rekenen we daarom na op basis van ESPN, met dezelfde spelregels.
 * Alleen voor de schakelaar op de pagina Wissels, dit raakt de echte stand nergens. */
const EARLY_VERSION = 2; // ophogen = opnieuw berekenen
const EARLY_FIXTURES = [ // thuis|uit, één regel per speelronde
  'pec|ajax', 'heerenveen|twente', 'psv|fortuna', 'cambuur|excelsior', 'groningen|utrecht', 'sparta|feyenoord', 'go ahead|willem', 'nec|telstar', 'az|ado',
  'willem|nec', 'utrecht|az', 'telstar|sparta', 'ado|groningen', 'fortuna|cambuur', 'ajax|heerenveen', 'excelsior|psv', 'twente|pec', 'feyenoord|go ahead',
  'heerenveen|pec', 'psv|groningen', 'cambuur|feyenoord', 'sparta|utrecht', 'fortuna|az', 'go ahead|ado', 'ajax|willem', 'nec|excelsior', 'twente|telstar',
  'pec|nec', 'willem|heerenveen', 'utrecht|psv', 'cambuur|twente', 'telstar|ajax', 'groningen|fortuna', 'excelsior|sparta', 'az|go ahead', 'feyenoord|ado',
  'willem|excelsior', 'utrecht|go ahead', 'heerenveen|az', 'telstar|cambuur', 'ado|fortuna', 'groningen|twente', 'sparta|pec', 'ajax|psv', 'nec|feyenoord'
];
const EARLY_FROM = Date.UTC(2026, 7, 7);

// Koppelt spelers aan één naam bij ESPN. Eerst exact, daarna pas op achternaam, en nooit twee spelers aan dezelfde naam.
function resolvePlayers(rows, list) {
  const seen = new Map();
  rows.forEach(r => seen.set(`${r.ck}|${r.nn}`, r));
  const names = [...seen.values()], taken = new Set(), out = new Array(list.length).fill(null);
  const claim = (i, r) => { if (!r) return; out[i] = `${r.ck}|${r.nn}`; taken.add(out[i]); };
  const full = p => fold([p.f, p.x, p.l].filter(Boolean).join(' '));
  list.forEach((p, i) => claim(i, names.find(r => r.ck === clubKey(p.c) && r.nn === full(p))));
  list.forEach((p, i) => { if (!out[i]) claim(i, findRow(names.filter(r => !taken.has(`${r.ck}|${r.nn}`)), p)); });
  // Dubbele achternaam die ESPN inkort (Didillon-Hodl > Didillon).
  list.forEach((p, i) => { if (!out[i]) claim(i, names.find(r => r.ck === clubKey(p.c) && r.nn.includes(' ') && full(p).startsWith(r.nn + ' ') && !taken.has(`${r.ck}|${r.nn}`))); });
  // Speelde toen nog bij een andere club in de Eredivisie.
  list.forEach((p, i) => { if (!out[i]) claim(i, names.find(r => r.nn === full(p) && !taken.has(`${r.ck}|${r.nn}`))); });
  return out;
}
function sumStats(rows, pos) {
  const s = { m: 0, tp: 0, cs: 0, g: 0, y: 0, y2: 0, r: 0, og: 0, ps: 0, pm: 0 };
  for (const r of rows) {
    if (!r.app) continue;
    s.m++;
    s.tp += r.gf > r.ga ? 3 : r.gf === r.ga ? 1 : 0;
    if (r.ga === 0 && (pos === 'K' || pos === 'D')) s.cs++;
    for (const k of ['g', 'y', 'y2', 'r', 'og', 'pm']) s[k] += r[k];
    if (pos === 'K') s.ps += r.ps;
  }
  return s;
}
const POOL_POS = { keeper: 'K', verdediger: 'D', middenvelder: 'M', aanvaller: 'A' };

// Alle wedstrijden per speler. Wie in deze periode binnen de Eredivisie verhuisde staat bij ESPN onder beide clubs.
function rowsPerPlayer(rows, list) {
  const by = new Map(), byName = new Map();
  rows.forEach(r => {
    const k = `${r.ck}|${r.nn}`;
    if (!by.has(k)) { by.set(k, []); byName.set(r.nn, [...(byName.get(r.nn) || []), k]); }
    by.get(k).push(r);
  });
  const keys = resolvePlayers(rows, list), claimed = new Set(keys.filter(Boolean));
  return keys.map(k => k ? byName.get(k.split('|')[1]).filter(x => x === k || !claimed.has(x)).flatMap(x => by.get(x)) : []);
}

function earlyFromRows(rows, poolList, squads) {
  const list = poolList.map(p => { const t = p.naam.split(' '); return { f: t[0], x: '', l: t.slice(1).join(' '), c: p.club }; });
  const players = {};
  rowsPerPlayer(rows, list).forEach((own, i) => {
    const s = sumStats(own, POOL_POS[poolList[i].pos]);
    if (s.m) players[poolList[i].id] = s;
  });
  const pts = rowsPerPlayer(rows, squads.players).map((own, i) =>
    own.reduce((a, r) => a + playerPoints(r, squads.players[i].p), 0));
  const teams = {};
  squads.teams.forEach(t => { teams[t.id] = t.s.reduce((a, i) => a + pts[i], 0); });
  return { players, teams };
}

async function crawlEarly(squads) {
  const want = new Set(EARLY_FIXTURES), ids = new Map();
  // Ingehaalde duels kunnen later gespeeld zijn: doorzoeken tot alles gevonden is.
  for (let t = EARLY_FROM; t <= Date.now() && ids.size < want.size; t += 7 * 86400000) {
    const days = Array.from({ length: 7 }, (_, i) => ymd(new Date(t + i * 86400000)));
    const boards = await pool(days, 3, d => getUrl(`${ESPN}/scoreboard?dates=${d}`));
    boards.forEach(b => (b.events || []).forEach(e => {
      const c = e.competitions[0], team = side => clubKey(c.competitors.find(x => x.homeAway === side).team.displayName);
      const k = `${team('home')}|${team('away')}`;
      if (want.has(k) && e.status.type.completed) ids.set(k, e.id);
    }));
  }
  if (ids.size < want.size) throw new Error(`Maar ${ids.size} van ${want.size} wedstrijden van speelronde 1 t/m 5 gevonden, mist: ${[...want].filter(k => !ids.has(k)).join(', ')}`);
  const summaries = await pool([...ids.values()], 3, id => getUrl(`${ESPN}/summary?event=${id}`));
  const { players, teams } = earlyFromRows(summaries.flatMap(matchRows), await poolRows(), squads);
  console.log(`Speelronde 1 t/m 5: ${ids.size} wedstrijden, ${Object.keys(players).length} spelers met punten.`);
  return { v: EARLY_VERSION, rounds: 5, matches: ids.size, players, teams };
}

/* ---------- blessures en schorsingen ---------- */
// Homepage van blessuresenschorsingen.nl: alle clubs onder elkaar, met status,
// reden en verwachte terugkeer. De liveblog toont alleen de wijzigingen per ronde.
const INJ_URL = 'https://www.blessuresenschorsingen.nl/';
const INJ_EVERY_MIN = 30; // niet elke 5 minuten een pagina van 1 MB ophalen

const ENT = { nbsp: ' ', quot: '"', apos: "'", lt: '<', gt: '>', amp: '&', mdash: '—', ndash: '–', acute: '´', hellip: '…', middot: '·', bull: '•', eacute: 'é', euml: 'ë', iuml: 'ï', ouml: 'ö', uuml: 'ü' };
const decode = s => s.replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n))
  .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)))
  .replace(/&([a-z]+);/gi, (m, n) => ENT[n.toLowerCase()] ?? m);

function parseInjuries(html) {
  const text = s => decode(s.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
  const start = html.indexOf('id="club-list"');
  if (start < 0) throw new Error('Blok club-list niet gevonden op blessuresenschorsingen.nl');
  const body = html.slice(start);
  const heads = [...body.matchAll(/<h2[^>]*>([\s\S]*?)<\/h2>/g)].map(m => ({ at: m.index, club: text(m[1]) }));
  const out = [];
  const rowRe = /<a\s+href="([^"]+)"\s+class="player-row[^"]*"[^>]*>([\s\S]*?)<\/a>/g;
  let m;
  while ((m = rowRe.exec(body))) {
    const h = heads.filter(x => x.at < m.index).pop();
    const inner = m[2];
    const naamM = inner.match(/<strong[^>]*>([\s\S]*?)<\/strong>/);
    const iconM = inner.match(/<img[^>]*\btitle="([^"]+)"/);
    if (!h || !naamM) continue;
    const naam = text(naamM[1]);
    const t = text(inner);
    const rest = t.slice(t.indexOf(naam) + naam.length).trim();
    const r = rest.match(/^(KEE|VER|MID|AAN)\s+(\S+)\s+(.*?)\s+(Ster|Basis|Rotatie|Reserve)speler\s+Terugkeer\s+(.*?)(?:\s+(\d\d\/\d\d\/\d\d|Onbekend))?\s+·\s+(.*)$/);
    if (!r) { console.error('Blessureregel niet herkend:', h.club, naam, rest); continue; }
    const d = r[6] && r[6] !== 'Onbekend' ? `20${r[6].slice(6)}-${r[6].slice(3, 5)}-${r[6].slice(0, 2)}` : null;
    out.push({
      club: h.club, naam, pos: r[1], type: iconM ? decode(iconM[1]) : 'Blessure', status: r[2], reden: r[3], rol: r[4],
      terug: d, terugTekst: r[5].replace(/\s*\d\d\/\d\d\/\d\d$/, ''),
      sinds: r[7].replace(/^afwezig\s*—?\s*/, '').trim() || null,
      url: 'https://www.blessuresenschorsingen.nl' + m[1]
    });
  }
  return out;
}

const INJ_POS = { KEE: 'keeper', VER: 'verdediger', MID: 'middenvelder', AAN: 'aanvaller' };
async function poolRows() {
  const html = await fs.readFile(POOL_FILE, 'utf-8');
  const m = html.match(/<script[^>]*id="pooldata"[^>]*>([\s\S]*?)<\/script>/);
  return m[1].trim().split('\n').slice(1).map(l => {
    const [club, pos, naam] = l.split(',');
    return { club, pos, naam, id: club + '|' + naam, ck: clubKey(club), nn: fold(naam) };
  });
}
function matchInjury(rows, inj) {
  const ck = clubKey(String(inj.club).replace(/\./g, '')), nn = fold(inj.naam), toks = nn.split(' ');
  const first = toks[0], last = toks[toks.length - 1];
  const c = rows.filter(r => r.ck === ck);
  const tail = r => r.nn.split(' ').pop();
  const one = list => list.length === 1 ? list[0] : (list.find(r => r.pos === INJ_POS[inj.pos]) || null);
  return c.find(r => r.nn === nn)
    || one(c.filter(r => tail(r) === last && r.nn[0] === first[0]))
    || one(c.filter(r => r.nn.startsWith(nn + ' ') || nn.startsWith(r.nn + ' ')))
    || one(c.filter(r => tail(r) === last))
    || one(c.filter(r => r.nn[0] === first[0] && last.length >= 5 && distance(tail(r), last) <= 2))
    || null;
}
async function fetchInjuries() {
  const res = await fetch(INJ_URL, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (compatible; superteam-dashboard; +https://github.com/OvionDigital/super-team)',
      'Accept': 'text/html', 'Accept-Language': 'nl-NL,nl;q=0.9'
    }
  });
  if (!res.ok) throw new Error(`${res.status} op ${INJ_URL}`);
  const list = parseInjuries(await res.text());
  if (list.length < 10) throw new Error(`Maar ${list.length} spelers gevonden, pagina is waarschijnlijk veranderd.`);
  const rows = await poolRows();
  const players = list.map(p => { const r = matchInjury(rows, p); return { id: r ? r.id : null, ...p }; });
  console.log(`Blessures: ${players.length} spelers, ${players.filter(p => p.id).length} gekoppeld aan de spelerslijst.`);
  return players;
}

/* ---------- blessuregevoeligheidsindex (BGI) ---------- */
// Elke spelerspagina op blessuresenschorsingen.nl heeft een BGI van 0 tot 100, ook bij fitte spelers.
// De clubpagina's geven de links naar alle spelers. Per run halen we een portie spelerspagina's op,
// zodat elke speler ongeveer eens per dag ververst wordt zonder de site (of de run) te belasten.
const INJ_BASE = 'https://www.blessuresenschorsingen.nl';
const BGI_EVERY_H = 24;        // spelerspagina opnieuw ophalen na zoveel uur
const BGI_INDEX_EVERY_H = 24;  // clubpagina's (wie speelt waar) opnieuw na zoveel uur
const BGI_INDEX_VERSION = 3;  // ophogen = clubpagina's direct opnieuw lezen
const BGI_BATCH = 40;          // spelerspagina's per run
const BGI_GAP_MS = Number(process.env.BGI_GAP_MS ?? 400);        // pauze tussen verzoeken
const BGI_CATS = ['Laag risico', 'Licht verhoogd', 'Gemiddeld risico', 'Verhoogd risico', 'Zeer hoog risico'];
const BGI_POS = { Keeper: 'keeper', Doelman: 'keeper', Verdediger: 'verdediger', Middenvelder: 'middenvelder', Aanvaller: 'aanvaller' };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const htmlText = s => decode(s.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();

async function getHtml(url) {
  const res = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (compatible; superteam-dashboard; +https://github.com/OvionDigital/super-team)',
      'Accept': 'text/html', 'Accept-Language': 'nl-NL,nl;q=0.9'
    }
  });
  if (!res.ok) throw new Error(`${res.status} op ${url}`);
  return res.text();
}

// Clubs van de homepage. Eerst het clubmenu (aria-label="clubs"), daarnaast de link om elke h2 in de clublijst.
// updateBgi houdt daarna alleen clubs over die in de Superteam-lijst voorkomen.
function parseClubLinks(html) {
  const out = [];
  const add = (slug, club) => { if (club && slug && !/-\d+$/.test(slug) && !out.some(c => c.slug === slug)) out.push({ club, slug }); };
  const linkRe = /<a\s[^>]*href=["'](?:https?:\/\/www\.blessuresenschorsingen\.nl)?\/([a-z0-9-]+)\/?["'][^>]*>([\s\S]*?)<\/a>/g;
  const navAt = html.search(/aria-label=["']clubs["']/i);
  if (navAt >= 0) {
    const end = html.indexOf('club-list', navAt);
    for (const m of html.slice(navAt, end > navAt ? end : navAt + 8000).matchAll(linkRe)) add(m[1], htmlText(m[2]));
  }
  const start = html.indexOf('id="club-list"');
  if (start >= 0) {
    const body = html.slice(start);
    let prevEnd = 0;
    for (const m of body.matchAll(/<h2[^>]*>([\s\S]*?)<\/h2>/g)) {
      const before = body.slice(Math.max(prevEnd, m.index - 1500), m.index);
      prevEnd = m.index + m[0].length;
      const links = [...before.matchAll(/href=["'](?:https?:\/\/www\.blessuresenschorsingen\.nl)?\/([a-z0-9-]+)\/?["']/g)].map(x => x[1]).filter(x => !/-\d+$/.test(x));
      if (links.length) add(links.pop(), htmlText(m[1]));
    }
  }
  return out;
}

// Alle spelers op een clubpagina: geblesseerden (player-row) en het blok zonder blessure.
function parseClubPlayers(html) {
  const out = new Map();
  const re = /<a\s[^>]*href="(?:https?:\/\/www\.blessuresenschorsingen\.nl)?\/([a-z0-9-]+-\d+)"[^>]*>([\s\S]*?)<\/a>/g;
  let m;
  while ((m = re.exec(html))) {
    if (out.has(m[1])) continue;
    const inner = m[2];
    const strong = inner.match(/<strong[^>]*>([\s\S]*?)<\/strong>/);
    const alt = inner.match(/<img[^>]*\balt="([^"]+)"/);
    let naam = strong ? htmlText(strong[1]) : alt ? decode(alt[1]).trim() : htmlText(inner);
    const w = naam.split(' ');
    if (w.length % 2 === 0 && w.slice(0, w.length / 2).join(' ') === w.slice(w.length / 2).join(' ')) naam = w.slice(0, w.length / 2).join(' ');
    if (naam) out.set(m[1], naam);
  }
  return [...out].map(([slug, naam]) => ({ slug, naam }));
}

// BGI-blok van een spelerspagina. Leest de tekst, niet de opmaak, zodat een nieuwe class-naam niets breekt.
function parseBgi(html) {
  const t = htmlText(html);
  const num = s => parseFloat(String(s).replace(',', '.'));
  const exact = t.match(/BGI van (\d+(?:[.,]\d+)?)/);
  const whole = t.match(/BGI-score\s+(?:[A-Za-z]+ ){1,3}(\d+)\s+\d+\s*\/\s*100/) || t.match(/(\d+)\s*\/\s*100\s+\S+ valt in de bandbreedte/);
  const s = exact ? num(exact[1]) : whole ? num(whole[1]) : null;
  if (s === null || isNaN(s) || s < 0 || s > 100) return null;
  const catM = t.match(new RegExp('BGI-score\\s+(' + BGI_CATS.join('|') + ')'));
  const cat = catM ? catM[1] : BGI_CATS[Math.min(4, Math.floor(s / 20))];
  const relM = t.match(/100\s+([A-Za-z][A-Za-z ]*?)\s*·\s*gebaseerd op (\d+) seizoen/);
  const part = label => { const x = t.match(new RegExp(label + '\\s+(\\d+)\\s*/\\s*100')); return x ? +x[1] : null; };
  const int = re => { const x = t.match(re); return x ? +x[1] : null; };
  const str = re => { const x = t.match(re); const v = x && x[1].trim(); return v && v !== '—' && v !== '-' ? v : null; };
  const posM = t.match(/\((?:[A-Z]{2,3})\)\s+(Keeper|Doelman|Verdediger|Middenvelder|Aanvaller)\b/);
  return {
    s: Math.round(s * 10) / 10, cat,
    rel: relM ? relM[1].trim() : null, seiz: relM ? +relM[2] : null,
    z: part('Zwaarte'), h: part('Herhaling'), sp: part('Spreiding'), ac: part('Hoe actueel'),
    n: int(/Totaal blessures\s+(\d+)/), dagen: int(/Totale dagen out\s+(\d+)/), langst: int(/Langste afwezigheidsperiode\s+(\d+)/),
    zone: str(/Dominante blessurezone\s+(.+?)\s+Blessurepatroon/), patroon: str(/Blessurepatroon\s+(.+?)\s+Totaal blessures/),
    pos: posM ? BGI_POS[posM[1]] : null
  };
}

// Werkt data.bgi bij. state houdt bij wie waar staat en wanneer we iemand voor het laatst ophaalden.
async function updateBgi(prevBgi, state) {
  const now = Date.now(), H = 36e5;
  const players = { ...((prevBgi && prevBgi.players) || {}) };
  let index = state.bgiIndex || null, indexAt = state.bgiIndexAt || null;
  const seen = { ...(state.bgiSeen || {}) };
  let changed = false;

  if (!index || !indexAt || state.bgiIndexV !== BGI_INDEX_VERSION || now - Date.parse(indexAt) > BGI_INDEX_EVERY_H * H || process.env.FORCE_CRAWL) {
    const rows = await poolRows();
    const ours = new Set(rows.map(r => r.ck));
    const found = parseClubLinks(await getHtml(INJ_BASE + '/'));
    const clubs = found.filter(c => ours.has(clubKey(c.club.replace(/\./g, ''))));
    if (clubs.length < 15) throw new Error(`Maar ${clubs.length} clubs herkend op de homepage (gevonden: ${found.map(c => c.slug).join(', ') || 'geen'}).`);
    const next = {};
    let unmatched = 0;
    for (const c of clubs) {
      await sleep(BGI_GAP_MS);
      let list;
      try { list = parseClubPlayers(await getHtml(`${INJ_BASE}/${c.slug}`)); }
      catch (err) { console.error(`BGI: clubpagina ${c.slug} mislukt:`, err.message); continue; }
      for (const p of list) {
        const r = matchInjury(rows, { club: c.club, naam: p.naam });
        if (r) next[r.id] = `${INJ_BASE}/${p.slug}`; else unmatched++;
      }
    }
    if (Object.keys(next).length < 200) throw new Error(`Maar ${Object.keys(next).length} spelers gekoppeld via de clubpagina's.`);
    index = next; indexAt = new Date().toISOString();
    for (const id of Object.keys(players)) if (!index[id]) { delete players[id]; changed = true; }
    console.log(`BGI: ${Object.keys(index).length} spelers gekoppeld via ${clubs.length} clubpagina's, ${unmatched} niet in de Superteam-lijst.`);
  }

  // Nieuwe spelers eerst, daarna wie het langst niet is opgehaald.
  const due = Object.keys(index)
    .filter(id => !players[id] || !seen[id] || now - Date.parse(seen[id]) > BGI_EVERY_H * H || players[id].url !== index[id])
    .sort((a, b) => (players[a] ? 1 : 0) - (players[b] ? 1 : 0) || String(seen[a] || '').localeCompare(String(seen[b] || '')))
    .slice(0, BGI_BATCH);
  let ok = 0, miss = 0;
  for (const id of due) {
    await sleep(BGI_GAP_MS);
    let r = null;
    try { r = parseBgi(await getHtml(index[id])); }
    catch (err) { console.error(`BGI: ${id} mislukt:`, err.message); }
    seen[id] = new Date().toISOString();
    if (!r) { miss++; if (miss >= 5 && !ok) throw new Error('Geen BGI gevonden op 5 spelerspagina\'s op rij, pagina is waarschijnlijk veranderd.'); continue; }
    ok++;
    const { pos: _p, ...val } = r;
    const entry = { url: index[id], ...val };
    if (JSON.stringify(players[id]) !== JSON.stringify(entry)) { players[id] = entry; changed = true; }
  }
  for (const id of Object.keys(seen)) if (!index[id]) delete seen[id];
  if (due.length) console.log(`BGI: ${ok} van ${due.length} spelerspagina's gelezen, ${Object.keys(players).length} spelers met een BGI.`);

  state.bgiIndex = index; state.bgiIndexAt = indexAt; state.bgiSeen = seen; state.bgiIndexV = BGI_INDEX_VERSION;
  const bgi = { updatedAt: changed || !prevBgi ? new Date().toISOString() : prevBgi.updatedAt, source: INJ_BASE, players };
  return { bgi, changed: changed || !!(prevBgi && prevBgi.error) || !prevBgi };
}

/* ---------- main ---------- */
async function main() {
  const { NTFY_TOPIC } = process.env;

  let prevState = {};
  try { prevState = JSON.parse(await fs.readFile(STATE_FILE, 'utf-8')); } catch { /* eerste run */ }
  let data = {};
  try { data = JSON.parse(await fs.readFile(DATA_FILE, 'utf-8')); } catch { /* bestaat nog niet */ }

  const rounds = await allRounds();
  if (!rounds.length) throw new Error('Geen standen gevonden.');
  const cur = rounds[rounds.length - 1];
  const signature = `${cur.seq}:${cur.standings.models.length}:${totalScore(cur.standings)}`;
  console.log(`Actuele ronde: ${cur.ronde} (sequence ${cur.seq}) | handtekening ${signature} | vorige ${prevState.signature || '(nog geen)'}`);

  // 1. Stand per ronde. De laatste ronde is "lopend" tot de volgende ronde punten krijgt.
  const history = rounds.map(r => ({
    ronde: r.ronde,
    seq: r.seq,
    asOf: `ronde ${r.ronde}`,
    final: r !== cur,
    totalTeams: r.standings.models.length,
    teams: MY_LINEUPS.map(t => {
      const m = r.standings.models.find(x => x.lineupId === t.lineupId);
      return { lineupId: t.lineupId, naam: t.naam, rank: m ? m.rank : null, punten: m ? m.score : null };
    })
  }));
  const before = JSON.stringify(data);
  data.history = history;

  // 2. Spelerspunten + populariteit: bij een gewijzigde stand of als ze achterlopen.
  const asOf = `tot en met ronde ${cur.ronde}`;
  const changed = prevState.signature !== signature;
  if (changed || !data.actual || !data.squads || data.actual.asOf !== asOf || data.actual.allPlayers === undefined || !data.mine || process.env.FORCE_CRAWL) {
    const lineupIds = cur.standings.models.map(m => m.lineupId);
    const res = await crawlPlayers(cur.seq, lineupIds);
    data.ownership = { asOf, ...res.ownership };
    data.squads = await buildSquads(res.views, data.squads);

    // Spelers die niemand heeft: zelf narekenen. De officiele cijfers gaan voor.
    let extra = null;
    try { extra = await crawlMatchStats(edition.seasonId, edition.first, data.squads.clubs); }
    catch (err) { console.error('Punten van niet-gekozen spelers mislukt:', err); }
    data.actual = { asOf, allPlayers: !!extra, players: { ...(extra || {}), ...res.actual } };

    // Eigen elftallen als spelers-id's uit de spelerslijst (voor de wisselhulp).
    const mine = MY_LINEUPS.map(t => {
      const v = res.views.find(x => x.id === t.lineupId);
      const lu = v && v.view && v.view.models && v.view.models[0];
      const list = (lu && (lu.players || lu.subs)) || [];
      const ids = list.map(e => (res.poolOf.get(e.playerId) || {}).id).filter(Boolean);
      return { lineupId: t.lineupId, naam: t.naam, players: ids };
    });
    if (mine.every(t => t.players.length === 11)) data.mine = mine;
    else console.error('Niet alle spelers van de eigen elftallen herkend:', mine.map(t => t.players.length).join('/'));
  }

  // 2b. Speelronde 1 t/m 5, fictief. Verandert alleen als er iemand gewisseld is in de poule.
  const lineupKey = data.squads.teams.map(t => `${t.id}:${t.s.map(i => data.squads.players[i].pid).join(',')}`).join(';');
  const earlyKey = require('crypto').createHash('sha1').update(lineupKey).digest('hex').slice(0, 12);
  if (!data.early || data.early.v !== EARLY_VERSION || data.early.key !== earlyKey) {
    try { data.early = { key: earlyKey, ...(await crawlEarly(data.squads)) }; }
    catch (err) { console.error('Speelronde 1 t/m 5 ophalen mislukt:', err); }
  }

  // 3. Voorlopige stand. Een storing hier mag de rest van de run niet raken.
  try {
    const live = await computeLive(edition.seasonId, cur.standings, { first: edition.first }, data.squads);
    const { updatedAt: _a, error: _b, ...previous } = data.live || {};
    if (JSON.stringify(previous) !== JSON.stringify(live) || (data.live && data.live.error)) {
      data.live = { updatedAt: new Date().toISOString(), ...live };
    }
    console.log(`Voorlopige stand: ronde ${live.ronde}, ${live.counted} wedstrijd(en) meegerekend.`);
  } catch (err) {
    console.error('Voorlopige stand mislukt:', err);
    data.live = { ...(data.live || {}), error: 'De voorlopige stand kon niet worden bijgewerkt.' };
  }

  // 3b. Blessures en schorsingen, hooguit elk half uur. Ook dit mag de rest niet raken.
  let injuriesAt = prevState.injuriesAt || null;
  const injDue = !injuriesAt || Date.now() - Date.parse(injuriesAt) > INJ_EVERY_MIN * 60e3 || !data.injuries || process.env.FORCE_CRAWL;
  if (injDue) {
    try {
      const players = await fetchInjuries();
      const prev = data.injuries || {};
      if (JSON.stringify(prev.players) !== JSON.stringify(players) || prev.error) {
        data.injuries = { updatedAt: new Date().toISOString(), source: INJ_URL, players };
      }
      injuriesAt = new Date().toISOString();
    } catch (err) {
      console.error('Blessures ophalen mislukt:', err);
      if (data.injuries && !data.injuries.error) data.injuries = { ...data.injuries, error: 'Blessures konden niet worden bijgewerkt.' };
    }
  }

  // 3c. Blessuregevoeligheidsindex, in porties. Ook dit mag de rest niet raken.
  const bgiState = { bgiIndex: prevState.bgiIndex, bgiIndexAt: prevState.bgiIndexAt, bgiSeen: prevState.bgiSeen, bgiIndexV: prevState.bgiIndexV };
  try {
    const { bgi, changed: bgiChanged } = await updateBgi(data.bgi, bgiState);
    if (bgiChanged) data.bgi = bgi;
  } catch (err) {
    console.error('BGI ophalen mislukt:', err);
    if (data.bgi && !data.bgi.error) data.bgi = { ...data.bgi, error: 'De blessuregevoeligheid kon niet worden bijgewerkt.' };
  }

  if (JSON.stringify(data) !== before) {
    data.updatedAt = new Date().toISOString();
    await fs.writeFile(DATA_FILE, JSON.stringify(data, null, 2));
    console.log('data.json bijgewerkt.');
  } else {
    console.log('Niets veranderd in data.json.');
  }

  // 4. Melding (pas na het wegschrijven, zodat de site al klopt als je kijkt).
  if (prevState.signature && prevState.signature.split(':').length === 3 && changed && NTFY_TOPIC) {
    const me = history[history.length - 1].teams.map(t => `${t.naam}: #${t.rank} (${t.punten} pt)`).join(', ');
    await fetch(`https://ntfy.sh/${NTFY_TOPIC}`, {
      method: 'POST',
      headers: { Title: `Superteam bijgewerkt, ronde ${cur.ronde}` },
      body: me
    });
    console.log('Melding verstuurd.');
  }

  await fs.writeFile(STATE_FILE, JSON.stringify({ signature, checkedAt: new Date().toISOString(), injuriesAt, ...bgiState }, null, 2));
}

if (require.main === module) main().catch(err => { console.error(err); process.exit(1); });
module.exports = { crawlEarly, earlyFromRows, resolvePlayers, parseInjuries, matchInjury, poolRows, decode, computeLive, parseBgi, parseClubLinks, parseClubPlayers, updateBgi };
