import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRng } from '../src/season/rng.js';
import { defaultRules } from '../src/season/config.js';
import { generateInitialLeague } from '../src/season/league.js';
import { buildSchedule, assignDays } from '../src/season/schedule.js';
import { createSeasonRunner } from '../src/season/seasonRunner.js';

const ABBRS = Array.from({ length: 30 }, (_, i) => `T${i}`);

test('assignDays never gives a team two games the same day, and keeps every matchup', () => {
  for (const gamesPerTeam of [1, 7, 41, 82]) {
    const rng = createRng(3);
    const schedule = buildSchedule(ABBRS, gamesPerTeam, rng);
    const days = assignDays(schedule);

    // Every matchup from the flat schedule shows up in exactly one day.
    const flattened = days.flat();
    assert.equal(flattened.length, schedule.length);
    const asKey = (m) => m.join('|');
    assert.deepEqual(
      [...flattened].map(asKey).sort(),
      [...schedule].map(asKey).sort(),
    );

    for (const day of days) {
      const seen = new Set();
      for (const [a, b] of day) {
        assert.ok(!seen.has(a), `${a} plays twice in one day`);
        assert.ok(!seen.has(b), `${b} plays twice in one day`);
        seen.add(a); seen.add(b);
      }
    }
  }
});

// Note: actual game outcomes (who wins) are drawn from Math.random(), not
// the seeded season rng (see simulateGame's comment in gameEngine.js) --
// only the schedule shape and home-court assignment are seeded. So these
// tests check structural invariants (every team plays exactly
// gamesPerTeam games, no games dropped or double-counted by chunking),
// not exact standings.
test('day-by-day simulation (one day at a time) gives every team exactly gamesPerTeam games', () => {
  const rng = createRng(11);
  const league = generateInitialLeague(defaultRules, rng);
  const settings = { gamesPerTeam: 20, homeCourtAdvantage: true };
  const runner = createSeasonRunner(league, rng, settings);
  assert.equal(runner.totalGames, (league.teams.length * settings.gamesPerTeam) / 2);

  let guard = 0;
  while (!runner.isComplete() && guard < 1000) {
    runner.simulateDays(1);
    guard += 1;
  }
  assert.ok(runner.isComplete(), 'runner should finish within totalDays days');

  const { standings } = runner.finalize();
  for (const row of standings) {
    assert.equal(row.gamesPlayed, settings.gamesPerTeam, `${row.abbr} should have played every scheduled game`);
    assert.equal(row.wins + row.losses, row.gamesPlayed);
  }
});

test('simulateDays(n) in varying chunk sizes always reaches isComplete with all games played', () => {
  const rng = createRng(5);
  const league = generateInitialLeague(defaultRules, rng);
  const runner = createSeasonRunner(league, rng, { gamesPerTeam: 15 });

  let totalDaysSimulated = 0;
  while (!runner.isComplete()) {
    const chunk = runner.simulateDays(3);
    totalDaysSimulated += chunk.daysSimulated;
    assert.ok(chunk.daysSimulated > 0, 'should always make progress while not complete');
  }
  assert.equal(totalDaysSimulated, runner.totalDays);

  const { standings } = runner.finalize();
  const totalGamesPlayed = standings.reduce((sum, t) => sum + t.gamesPlayed, 0) / 2;
  assert.equal(totalGamesPlayed, runner.totalGames);
});

test('liveGameIndex captures a non-empty timeline for the requested game, matching its final score', () => {
  const rng = createRng(7);
  const league = generateInitialLeague(defaultRules, rng);
  const runner = createSeasonRunner(league, rng, { gamesPerTeam: 10 });

  const chunk = runner.simulateDays(1, { liveGameIndex: 0 });
  assert.ok(chunk.liveTimeline, 'should capture a timeline for day 1, game 0');
  assert.ok(chunk.liveTimeline.length > 0);
  assert.ok(chunk.liveMatchup.teamA && chunk.liveMatchup.teamB);

  const last = chunk.liveTimeline[chunk.liveTimeline.length - 1];
  const { teamA, teamB, finalScore } = chunk.liveMatchup;
  assert.equal(last.t1Score, finalScore[teamA]);
  assert.equal(last.t2Score, finalScore[teamB]);
});
