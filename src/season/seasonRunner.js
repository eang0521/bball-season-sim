// A resumable version of playSeason() (see season.js): builds the same
// schedule and plays games through the same engine, but lets a caller
// simulate it a handful of days at a time (day/week/month/etc., like
// basketball-gm's Play menu) instead of only all-at-once. Also supports
// capturing one game's full possession-by-possession timeline for a
// "live" playback view, without changing anything about how that game
// (or the rest of the day) is simulated.
import { simulateGame } from '../engine/gameEngine.js';
import { buildSchedule, assignDays } from './schedule.js';
import { createStatAccumulator, addGameBoxScore, statSummary } from './stats.js';
import { createInjuryTracker } from './injuries.js';
import { DEFAULT_SEASON_SETTINGS, groupByTeam, jitterRoster, idByTeamName } from './season.js';

export function createSeasonRunner(league, rng, settings = {}) {
  const cfg = { ...DEFAULT_SEASON_SETTINGS, ...settings };
  const rosterByTeam = groupByTeam(league.players);
  if (cfg.ratingUncertainty) {
    for (const [abbr, roster] of rosterByTeam) {
      rosterByTeam.set(abbr, jitterRoster(roster, cfg.uncertaintyStdev, rng));
    }
  }

  const wins = new Map(league.teams.map((t) => [t.abbr, 0]));
  const gamesPlayed = new Map(league.teams.map((t) => [t.abbr, 0]));
  const abbrs = league.teams.map((t) => t.abbr);
  const flatSchedule = buildSchedule(abbrs, cfg.gamesPerTeam, rng);
  const days = assignDays(flatSchedule);
  const totalGames = flatSchedule.length;
  const stats = createStatAccumulator(league.players);
  const injuries = cfg.injuriesEnabled ? createInjuryTracker() : null;
  const nameToId = cfg.injuriesEnabled ? idByTeamName(league.players) : null;

  let dayIndex = 0;
  let gamesPlayedTotal = 0;

  function simulateOneGame(aAbbr, bAbbr, includeTimeline) {
    const fullA = rosterByTeam.get(aAbbr);
    const fullB = rosterByTeam.get(bAbbr);
    const rosterA = injuries ? injuries.filterAvailable(fullA) : fullA;
    const rosterB = injuries ? injuries.filterAvailable(fullB) : fullB;
    if (injuries) {
      injuries.decrement(fullA);
      injuries.decrement(fullB);
    }

    const result = simulateGame(
      { abbr: aAbbr, players: rosterA },
      { abbr: bAbbr, players: rosterB },
      rng,
      { homeCourtAdvantage: cfg.homeCourtAdvantage, injuriesEnabled: cfg.injuriesEnabled, includeTimeline },
    );
    wins.set(result.winner, wins.get(result.winner) + 1);
    addGameBoxScore(stats, result.boxScore[aAbbr], aAbbr);
    addGameBoxScore(stats, result.boxScore[bAbbr], bAbbr);
    if (injuries && result.injuryEvents.length) {
      const gameNumByTeam = {
        [aAbbr]: gamesPlayed.get(aAbbr) + 1,
        [bAbbr]: gamesPlayed.get(bAbbr) + 1,
      };
      injuries.recordEvents(result.injuryEvents, nameToId, gameNumByTeam, 'Regular Season');
    }
    gamesPlayed.set(aAbbr, gamesPlayed.get(aAbbr) + 1);
    gamesPlayed.set(bAbbr, gamesPlayed.get(bAbbr) + 1);
    gamesPlayedTotal += 1;
    return result;
  }

  function standingsSoFar() {
    return league.teams.map((t) => ({
      abbr: t.abbr,
      wins: wins.get(t.abbr),
      losses: gamesPlayed.get(t.abbr) - wins.get(t.abbr),
      gamesPlayed: gamesPlayed.get(t.abbr),
    }));
  }

  // Simulates up to `n` more days (fewer if the season ends first).
  // `liveGameIndex`, if >= 0, captures that game's full timeline on the
  // LAST day simulated by this call (so "one day, live" captures the
  // single day it plays). `captureFullDay`, if true, captures every
  // game's timeline on that same last day (not just liveGameIndex's),
  // returned as `dayGames`, so the rest of that day's slate can be
  // watched later without re-simulating it (results are already final —
  // re-simulating would roll new, different outcomes). `onGame(played,
  // total)` fires after every game, same contract as playSeason's.
  function simulateDays(n, { liveGameIndex = -1, captureFullDay = false, onGame } = {}) {
    let liveTimeline = null;
    let liveMatchup = null;
    let dayGames = null;
    const daysToRun = Math.max(0, Math.min(n, days.length - dayIndex));
    for (let d = 0; d < daysToRun; d++) {
      const isTargetDay = d === daysToRun - 1 && (liveGameIndex >= 0 || captureFullDay);
      const matchups = days[dayIndex];
      if (isTargetDay && captureFullDay) dayGames = [];
      matchups.forEach(([aAbbr, bAbbr], i) => {
        const wantTimeline = isTargetDay && (i === liveGameIndex || captureFullDay);
        const result = simulateOneGame(aAbbr, bAbbr, wantTimeline);
        if (isTargetDay && wantTimeline) {
          const entry = { teamA: aAbbr, teamB: bAbbr, finalScore: result.score, winner: result.winner, timeline: result.timeline };
          if (i === liveGameIndex) {
            liveTimeline = result.timeline;
            liveMatchup = entry;
          }
          if (captureFullDay) dayGames.push(entry);
        }
        onGame?.(gamesPlayedTotal, totalGames);
      });
      dayIndex += 1;
    }
    return {
      daysSimulated: daysToRun,
      dayIndex,
      totalDays: days.length,
      gamesPlayed: gamesPlayedTotal,
      totalGames,
      done: dayIndex >= days.length,
      standings: standingsSoFar(),
      liveTimeline,
      liveMatchup,
      dayGames,
    };
  }

  // The upcoming (not-yet-simulated) day's matchups, for a "pick a game
  // to watch" UI before anything is actually played out.
  function peekDay() {
    if (dayIndex >= days.length) return null;
    return { dayIndex, totalDays: days.length, matchups: days[dayIndex].map(([teamA, teamB]) => ({ teamA, teamB })) };
  }

  function finalize() {
    return { standings: standingsSoFar(), stats: [...stats.values()], injuryReport: injuries ? injuries.finalize() : [] };
  }

  return {
    get totalDays() { return days.length; },
    get totalGames() { return totalGames; },
    get dayIndex() { return dayIndex; },
    isComplete: () => dayIndex >= days.length,
    simulateDays,
    peekDay,
    standingsSoFar,
    liveStats: () => [...stats.values()].map(statSummary),
    finalize,
  };
}
