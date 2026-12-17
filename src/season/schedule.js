import { shuffle } from './rng.js';

// Builds a schedule where every team plays exactly `gamesPerTeam` games,
// for any positive integer (not just multiples of a round-robin's 29) by
// greedily pairing the two teams with the most games still left to
// schedule. That always balances exactly, since 30 teams means the total
// games-left pool is always even. Ties are shuffled for matchup variety.
export function buildSchedule(teamAbbrs, gamesPerTeam, rng) {
  const remaining = new Map(teamAbbrs.map((abbr) => [abbr, gamesPerTeam]));
  const schedule = [];

  for (;;) {
    let needing = [...remaining.entries()].filter(([, n]) => n > 0).map(([abbr]) => abbr);
    if (needing.length < 2) break;

    needing = shuffle(rng, needing).sort((a, b) => remaining.get(b) - remaining.get(a));
    const [home, away] = needing;
    schedule.push([home, away]);
    remaining.set(home, remaining.get(home) - 1);
    remaining.set(away, remaining.get(away) - 1);
  }

  return schedule;
}

// Packs a flat schedule into calendar days for day/week/month-at-a-time
// simulation: each matchup goes into the earliest day where neither team
// is already playing, same idea as graph coloring. This doesn't change
// which games get played, only how they're grouped for incremental sim.
export function assignDays(schedule) {
  const days = [];
  for (const matchup of schedule) {
    const [a, b] = matchup;
    let placed = false;
    for (const day of days) {
      if (!day.teams.has(a) && !day.teams.has(b)) {
        day.games.push(matchup);
        day.teams.add(a);
        day.teams.add(b);
        placed = true;
        break;
      }
    }
    if (!placed) days.push({ games: [matchup], teams: new Set([a, b]) });
  }
  return days.map((d) => d.games);
}
