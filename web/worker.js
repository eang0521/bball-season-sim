// Runs the season sim off the main thread so a full schedule (and now the
// postseason on top of it) never freezes the page.
import { createRng } from '../src/season/rng.js';
import { defaultRules } from '../src/season/config.js';
import { generateInitialLeague, fastForwardSeasons } from '../src/season/league.js';
import { generateRealLeague } from '../src/season/realLeague.js';
import { DEFAULT_SEASON_SETTINGS } from '../src/season/season.js';
import { createSeasonRunner } from '../src/season/seasonRunner.js';
import { runOffseason } from '../src/season/offseason.js';
import { runPostseason } from '../src/season/playoffs.js';
import { computeAwards, computeFinalsMvp } from '../src/season/awards.js';
import { splitByConference } from '../src/season/conferences.js';
import { statSummary } from '../src/season/stats.js';
import { withPositions } from '../src/season/positions.js';

const BOOTSTRAP_SEASONS = 10;
const LEADER_CATEGORIES = [
  ['ppg', 'Points'], ['rpg', 'Rebounds'], ['apg', 'Assists'],
  ['spg', 'Steals'], ['bpg', 'Blocks'], ['pmpg', '+/-'],
  ['fgPct', 'FG%'], ['tpPct', '3P%'],
];
const LEADER_MIN_GAMES_FRACTION = 0.5;

// Day-at-a-time simulation units, matching basketball-gm's Play menu.
// "Week"/"month" are counted in scheduled sim-days, not real calendar
// time (this sim has no off-days/back-to-back calendar, just a packed
// sequence of game days — see assignDays in schedule.js). The All-Star
// break target sits a bit past the halfway point of the schedule,
// loosely matching where it falls in a real NBA season.
const DAYS_PER_WEEK = 7;
const DAYS_PER_MONTH = 30;
const ALL_STAR_FRACTION = 0.55;

let rng = null;
let league = null;
let season = 0;
let rookieIds = new Set();
// The in-progress regular season's day-by-day runner, created on the
// first chunk of a new season and cleared once that season's offseason
// has run (a brand new schedule gets built for the next season).
let seasonRunner = null;
// The most recently live-simulated day's full slate (every game's final
// score and timeline, not just the one originally watched), so the user
// can go back and watch another game from that same day later without
// re-simulating it (results are already final either way). Replaced the
// next time a day is simulated live; otherwise left alone, since a past
// day's games are still perfectly valid to rewatch after play moves on.
let lastDaySlate = null;
// Every name anyone in this league has ever had (active or retired), so
// a newly drafted rookie never ends up sharing a name with someone else
// already in the league's history -- names are drawn from a large but
// finite pool, so collisions are real without this (confirmed: it can
// happen within a handful of seasons otherwise).
let usedNames = new Set();

// league.players is kept position-annotated at all times (see every
// place `league =` is assigned below), so this just passes it through —
// including when called with a single team's slice, which couldn't
// rank itself league-wide on its own.
function rosterSummary(players) {
  return [...players]
    .sort((a, b) => b.overall - a.overall)
    .map((p) => ({
      id: p.id, name: p.name, team: p.team, age: p.age, position: p.position,
      overall: p.overall, potential: p.potential, ratings: p.ratings,
      salary: p.salary, yearsLeft: p.yearsLeft,
    }));
}

function topBy(players, key, n = 5) {
  return [...players].sort((a, b) => b[key] - a[key]).slice(0, n);
}

function buildLeaders(stats, gamesPerTeam) {
  const minGames = Math.max(1, Math.round(gamesPerTeam * LEADER_MIN_GAMES_FRACTION));
  const summaries = stats.filter((s) => s.games >= minGames).map(statSummary);
  const leaders = {};
  for (const [key, label] of LEADER_CATEGORIES) {
    leaders[key] = { label, top: [...summaries].sort((a, b) => b[key] - a[key]).slice(0, 10) };
  }
  return leaders;
}

function rosterByTeamMap(players) {
  const map = new Map();
  for (const p of players) {
    if (!map.has(p.team)) map.set(p.team, []);
    map.get(p.team).push(p);
  }
  return map;
}

function postReady() {
  self.postMessage({
    type: 'ready',
    season,
    teams: league.teams.map((t) => t.abbr),
    roster: rosterSummary(league.players),
  });
}

self.onmessage = (event) => {
  const { type, payload } = event.data;

  if (type === 'init') {
    rng = createRng(payload?.seed ?? Date.now());
    season = 0;
    rookieIds = new Set();
    seasonRunner = null;
    lastDaySlate = null;

    if (payload?.mode === 'real') {
      const real = generateRealLeague(defaultRules, rng);
      league = { teams: real.teams, players: withPositions(real.players) };
      usedNames = new Set(real.players.map((p) => p.name));
      postReady();
      return;
    }

    self.postMessage({ type: 'bootstrapProgress', season: 0, total: BOOTSTRAP_SEASONS });
    usedNames = new Set();
    const rookieLeague = generateInitialLeague(defaultRules, rng, undefined, usedNames);
    const matured = fastForwardSeasons(rookieLeague, defaultRules, rng, BOOTSTRAP_SEASONS, (done, total) => {
      self.postMessage({ type: 'bootstrapProgress', season: done, total });
    }, 29, usedNames);
    league = { teams: matured.teams, players: withPositions(matured.players) };
    rookieIds = new Set(matured.lastDraftees.map((p) => p.id));
    postReady();
    return;
  }

  // Runs the postseason -> awards -> offseason pipeline once a season's
  // regular-season games are exhausted. Unchanged from before this file
  // supported day-at-a-time sim — only how we get here (one big
  // playSeason() call vs. however many simulateChunk messages it took)
  // is different.
  function finishSeason(settings) {
    const { standings, stats, injuryReport } = seasonRunner.finalize();
    standings.sort((a, b) => b.wins - a.wins);

    const rosterByTeam = rosterByTeamMap(league.players);
    const postseason = runPostseason(standings, rosterByTeam, rng, settings);
    const finalsMvp = computeFinalsMvp(postseason.finals, league.players);
    const awards = computeAwards(stats, standings, league.players, rookieIds, settings.gamesPerTeam);
    const leaders = buildLeaders(stats, settings.gamesPerTeam);
    const allPlayerStats = stats.map(statSummary);
    // The roster as it actually played this season (ratings before the
    // offseason ages/replaces anyone), for the Players tab and history.
    const playedRoster = rosterSummary(league.players);

    league = { teams: standings, players: league.players };
    const { players, retirees, draftees } = runOffseason(league, defaultRules, rng, usedNames);
    league = { teams: standings, players: withPositions(players) };
    rookieIds = new Set(draftees.map((p) => p.id));
    season += 1;
    seasonRunner = null;

    self.postMessage({
      type: 'seasonResult',
      season,
      standings,
      conferences: splitByConference(standings),
      champion: standings[0],
      leaders,
      awards,
      finalsMvp,
      postseason,
      injuryReport,
      retirees: topBy(retirees, 'overall'),
      // Ranked by draftPotential (how good they looked on draft day),
      // not the already-aged `potential` they enter their first season
      // with.
      draftees: topBy(draftees, 'draftPotential'),
      retireeCount: retirees.length,
      draftedCount: draftees.length,
      roster: rosterSummary(league.players),
      playedRoster,
      allPlayerStats,
    });
  }

  // Lets the UI show a "pick a game to watch" list for the upcoming day
  // before anything is actually simulated — basketball-gm's daily
  // schedule screen. Creates the runner (so the schedule exists) but
  // doesn't advance it.
  if (type === 'peekDay') {
    const settings = { ...DEFAULT_SEASON_SETTINGS, ...payload?.settings };
    if (!seasonRunner) seasonRunner = createSeasonRunner(league, rng, settings);
    self.postMessage({ type: 'dayPeek', ...seasonRunner.peekDay() });
    return;
  }

  // Simulates one chunk of the in-progress regular season — a day, a
  // week, a month, or everything up to a checkpoint (the All-Star break
  // or the end of the regular season) — the same units as
  // basketball-gm's Play menu. `live`/`liveGameIndex` capture the chosen
  // game's full timeline (for the live playback view) on the last day of
  // this chunk; for a live single day, every game on that day gets its
  // timeline captured (see captureFullDay below) and stashed in
  // `lastDaySlate`, so the rest of that day's slate can be watched later.
  if (type === 'simulateChunk') {
    const settings = { ...DEFAULT_SEASON_SETTINGS, ...payload?.settings };
    if (!seasonRunner) seasonRunner = createSeasonRunner(league, rng, settings);

    const unit = payload?.unit;
    let daysToRequest;
    if (unit === 'day') daysToRequest = 1;
    else if (unit === 'week') daysToRequest = DAYS_PER_WEEK;
    else if (unit === 'month') daysToRequest = DAYS_PER_MONTH;
    else if (unit === 'allstar') {
      const target = Math.round(seasonRunner.totalDays * ALL_STAR_FRACTION);
      daysToRequest = Math.max(0, target - seasonRunner.dayIndex);
    } else {
      daysToRequest = seasonRunner.totalDays - seasonRunner.dayIndex;
    }

    const live = Boolean(payload?.live);
    const liveGameIndex = live ? (payload?.liveGameIndex ?? 0) : -1;
    const chunk = seasonRunner.simulateDays(daysToRequest, {
      liveGameIndex,
      captureFullDay: live,
      onGame: (played, total) => {
        if (played % 50 === 0 || played === total) {
          self.postMessage({ type: 'simProgress', played, total });
        }
      },
    });

    let daySlate = null;
    if (chunk.dayGames) {
      lastDaySlate = { dayIndex: chunk.dayIndex - 1, games: chunk.dayGames };
      daySlate = {
        dayIndex: lastDaySlate.dayIndex,
        games: chunk.dayGames.map(({ teamA, teamB, finalScore, winner }) => ({ teamA, teamB, finalScore, winner })),
      };
    }

    const standingsSorted = [...chunk.standings].sort((a, b) => b.wins - a.wins);
    self.postMessage({
      type: 'chunkResult',
      dayIndex: chunk.dayIndex,
      totalDays: chunk.totalDays,
      gamesPlayed: chunk.gamesPlayed,
      totalGames: chunk.totalGames,
      done: chunk.done,
      standings: standingsSorted,
      conferences: splitByConference(chunk.standings),
      allPlayerStats: seasonRunner.isComplete() ? [] : seasonRunner.liveStats(),
      liveTimeline: chunk.liveTimeline,
      liveMatchup: chunk.liveMatchup,
      liveGameIndex: chunk.liveTimeline ? liveGameIndex : null,
      daySlate,
    });

    if (chunk.done) finishSeason(settings);
    return;
  }

  // Replays a game from the most recently live-simulated day's slate
  // on demand — no re-simulation, just handing back the timeline that
  // was already captured and stashed when that day was played.
  if (type === 'watchStoredGame') {
    const game = lastDaySlate?.games[payload?.gameIndex];
    if (!game) return;
    self.postMessage({
      type: 'storedGameReplay',
      gameIndex: payload.gameIndex,
      liveMatchup: { teamA: game.teamA, teamB: game.teamB, finalScore: game.finalScore, winner: game.winner },
      liveTimeline: game.timeline,
    });
    return;
  }

  if (type === 'getRoster') {
    const players = league.players.filter((p) => p.team === payload.team);
    self.postMessage({ type: 'roster', team: payload.team, players: rosterSummary(players) });
  }
};
