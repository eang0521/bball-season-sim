const modeSelect = document.getElementById('mode');
const seedInput = document.getElementById('seed');
const newLeagueBtn = document.getElementById('newLeagueBtn');
const playBtn = document.getElementById('playBtn');
const statusEl = document.getElementById('status');

const teamSelect = document.getElementById('teamSelect');
const rosterBody = document.getElementById('rosterBody');

let worker = null;
let latestRoster = [];
let seasonHistory = []; // full seasonResult snapshots, one per simulated season
let viewingIndex = -1; // which snapshot is currently displayed
let currentLeaderCategory = 'ppg';
let playersSortKey = 'overall';
let playersSortDir = 'desc';
let partialStats = []; // live per-player stat lines for the season in progress (see chunkResult)

// ── Settings (persisted) ──────────────────────────────────────────────
const DEFAULT_SETTINGS = {
  gamesPerTeam: 58,
  homeCourtAdvantage: true,
  ratingUncertainty: false,
  uncertaintyStdev: 3,
  injuriesEnabled: false,
  showLeaders: true,
  showAwards: true,
};
const SETTINGS_KEY = 'bballSeasonSimSettings';

function loadSettings() {
  try {
    return { ...DEFAULT_SETTINGS, ...JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

let latestSettings = loadSettings();

function applySettingsToUI(s) {
  document.getElementById('gamesPerTeam').value = s.gamesPerTeam;
  document.getElementById('homeCourtAdvantage').checked = s.homeCourtAdvantage;
  document.getElementById('ratingUncertainty').checked = s.ratingUncertainty;
  document.getElementById('uncertaintyStdev').value = s.uncertaintyStdev;
  document.getElementById('stdevVal').textContent = s.uncertaintyStdev;
  document.getElementById('stdevRow').style.display = s.ratingUncertainty ? '' : 'none';
  document.getElementById('injuriesEnabled').checked = s.injuriesEnabled;
  document.getElementById('showLeaders').checked = s.showLeaders;
  document.getElementById('showAwards').checked = s.showAwards;
}

let toastTimer = null;
function showToast() {
  const t = document.getElementById('toast');
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 1400);
}

function saveSettings() {
  latestSettings = {
    gamesPerTeam: Math.max(1, Math.min(200, parseInt(document.getElementById('gamesPerTeam').value, 10) || 58)),
    homeCourtAdvantage: document.getElementById('homeCourtAdvantage').checked,
    ratingUncertainty: document.getElementById('ratingUncertainty').checked,
    uncertaintyStdev: parseInt(document.getElementById('uncertaintyStdev').value, 10),
    injuriesEnabled: document.getElementById('injuriesEnabled').checked,
    showLeaders: document.getElementById('showLeaders').checked,
    showAwards: document.getElementById('showAwards').checked,
  };
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(latestSettings));
  showToast();
  // Re-render the currently viewed season so a Leaders/Awards toggle takes effect immediately.
  if (viewingIndex >= 0) renderSnapshot(seasonHistory[viewingIndex]);
}

applySettingsToUI(latestSettings);
document.getElementById('gamesPerTeam').addEventListener('change', saveSettings);
document.getElementById('homeCourtAdvantage').addEventListener('change', saveSettings);
document.getElementById('ratingUncertainty').addEventListener('change', function () {
  document.getElementById('stdevRow').style.display = this.checked ? '' : 'none';
  saveSettings();
});
document.getElementById('uncertaintyStdev').addEventListener('input', function () {
  document.getElementById('stdevVal').textContent = this.value;
  saveSettings();
});
document.getElementById('injuriesEnabled').addEventListener('change', saveSettings);
document.getElementById('showLeaders').addEventListener('change', saveSettings);
document.getElementById('showAwards').addEventListener('change', saveSettings);
document.getElementById('resetSettingsBtn').addEventListener('click', () => {
  localStorage.removeItem(SETTINGS_KEY);
  latestSettings = { ...DEFAULT_SETTINGS };
  applySettingsToUI(latestSettings);
  showToast();
});

// ── Tabs ────────────────────────────────────────────────────────────
document.getElementById('tabs').addEventListener('click', (e) => {
  const btn = e.target.closest('.tab');
  if (!btn) return;
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t === btn));
  document.querySelectorAll('.tab-panel').forEach((p) =>
    p.classList.toggle('active', p.id === `tab-${btn.dataset.tab}`),
  );
  closeSidebar();
});

// ── Sidebar (off-canvas on narrow screens) ───────────────────────────
const sidebar = document.getElementById('sidebar');
const sidebarBackdrop = document.getElementById('sidebarBackdrop');
function openSidebar() {
  sidebar.classList.add('open');
  sidebarBackdrop.classList.add('show');
}
function closeSidebar() {
  sidebar.classList.remove('open');
  sidebarBackdrop.classList.remove('show');
}
document.getElementById('sidebarToggle').addEventListener('click', () => {
  sidebar.classList.contains('open') ? closeSidebar() : openSidebar();
});
sidebarBackdrop.addEventListener('click', closeSidebar);

// ── Shared helpers ──────────────────────────────────────────────────
function setBusy(busy, label) {
  newLeagueBtn.disabled = busy;
  playBtn.disabled = busy || !worker;
  statusEl.textContent = label ?? '';
}

function pct(wins, losses) {
  const total = wins + losses;
  return total > 0 ? (wins / total).toFixed(3).replace(/^0/, '') : '.000';
}

function playerLine(p, pot = p.potential) {
  return `<li>${p.name} <span style="color:#748ffc">(${p.team}, age ${p.age}, OVR ${p.overall}, POT ${pot})</span></li>`;
}

// ── Standings ───────────────────────────────────────────────────────
function renderConferenceTable(tbodyId, teams) {
  const tbody = document.getElementById(tbodyId);
  tbody.innerHTML = teams
    .map((t, i) => {
      const cls = i === 5 ? 'playoff-line' : i === 9 ? 'playin-line' : '';
      return `<tr class="${cls}"><td>${i + 1}</td><td>${t.abbr}</td><td>${t.wins}</td><td>${t.losses}</td><td>${pct(t.wins, t.losses)}</td></tr>`;
    })
    .join('');
}

function renderStandings(conferences) {
  document.getElementById('standingsPlaceholder').hidden = true;
  document.getElementById('standingsGrid').hidden = false;
  document.getElementById('standingsLegend').hidden = false;
  document.getElementById('standingsFooter').hidden = false;
  const eastSorted = [...conferences.East].sort((a, b) => b.wins - a.wins);
  const westSorted = [...conferences.West].sort((a, b) => b.wins - a.wins);
  renderConferenceTable('eastBody', eastSorted);
  renderConferenceTable('westBody', westSorted);
}

function renderOffseasonSummary({ retireeCount, draftedCount, retirees, draftees }) {
  document.getElementById('offseasonSummary').innerHTML = `
    <p>${retireeCount} retirements &rarr; ${draftedCount} rookies drafted.</p>
    <h4>Notable retirements</h4>
    <ul>${retirees.map((p) => playerLine(p)).join('') || '<li>None</li>'}</ul>
    <h4>Top draftees (by potential)</h4>
    <ul>${draftees.map((p) => playerLine(p, p.draftPotential ?? p.potential)).join('') || '<li>None</li>'}</ul>
  `;
}

function renderHistory() {
  document.getElementById('historyList').innerHTML = seasonHistory
    .map(
      (h, i) =>
        `<li class="${i === viewingIndex ? 'viewing' : ''}" data-index="${i}"><span>Season ${h.season}</span><span class="champ">${h.champion.abbr} (${h.champion.wins}-${h.champion.losses})</span></li>`,
    )
    .reverse()
    .join('');
}

document.getElementById('historyList').addEventListener('click', (e) => {
  const li = e.target.closest('li[data-index]');
  if (li) viewSeason(Number(li.dataset.index));
});

// ── Season navigator ──────────────────────────────────────────────────
function renderSeasonNav() {
  const nav = document.getElementById('seasonNav');
  if (!seasonHistory.length) {
    nav.hidden = true;
    return;
  }
  nav.hidden = false;
  document.getElementById('seasonNavLabel').textContent = `Season ${viewingIndex + 1} of ${seasonHistory.length}`;
  document.getElementById('prevSeasonBtn').disabled = viewingIndex <= 0;
  document.getElementById('nextSeasonBtn').disabled = viewingIndex >= seasonHistory.length - 1;
  document.getElementById('latestSeasonBtn').hidden = viewingIndex === seasonHistory.length - 1;
}

function viewSeason(index) {
  if (!seasonHistory.length) return;
  viewingIndex = Math.max(0, Math.min(seasonHistory.length - 1, index));
  renderSnapshot(seasonHistory[viewingIndex]);
  renderHistory();
}

document.getElementById('prevSeasonBtn').addEventListener('click', () => viewSeason(viewingIndex - 1));
document.getElementById('nextSeasonBtn').addEventListener('click', () => viewSeason(viewingIndex + 1));
document.getElementById('latestSeasonBtn').addEventListener('click', () => viewSeason(seasonHistory.length - 1));

// ── Leaders ─────────────────────────────────────────────────────────
function renderLeaderTabs(leaders) {
  const container = document.getElementById('leaderTabs');
  container.innerHTML = Object.entries(leaders)
    .map(([key, { label }]) => `<button class="btn leader-tab" data-key="${key}">${label}</button>`)
    .join('');
  container.querySelectorAll('.leader-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      currentLeaderCategory = btn.dataset.key;
      renderLeaderTable(leaders);
    });
  });
}

function formatLeaderValue(key, value) {
  return key === 'fgPct' || key === 'tpPct' ? `${(value * 100).toFixed(1)}%` : value.toFixed(1);
}

function renderLeaderTable(leaders) {
  const category = leaders[currentLeaderCategory] ? currentLeaderCategory : Object.keys(leaders)[0];
  const { label, top } = leaders[category];
  document.getElementById('leaderValueHeader').textContent = label;
  document.querySelectorAll('.leader-tab').forEach((b) => b.classList.toggle('primary', b.dataset.key === category));
  document.getElementById('leaderBody').innerHTML = top
    .map((p, i) => `<tr><td>${i + 1}</td><td>${p.name}</td><td>${p.team}</td><td>${formatLeaderValue(category, p[category])}</td></tr>`)
    .join('');
}

function renderLeaders(leaders) {
  document.getElementById('leadersPlaceholder').hidden = true;
  document.getElementById('leadersContent').hidden = false;
  renderLeaderTabs(leaders);
  renderLeaderTable(leaders);
}

function hideLeaders() {
  const el = document.getElementById('leadersPlaceholder');
  el.hidden = false;
  el.textContent = 'Leaders are hidden — enable "Show Statistical Leaders" in Settings.';
  document.getElementById('leadersContent').hidden = true;
}

// ── Awards ──────────────────────────────────────────────────────────
// Stat lines match nba-game-sim's season.html award cards exactly:
// offense-oriented awards show PPG/RPG/APG, DPOY shows SPG/BPG/RPG, and
// All-NBA/All-Rookie list rows show PPG while All-Defensive rows show
// SPG/BPG.
function offLine(p) {
  return `${p.ppg.toFixed(1)} PPG &middot; ${p.rpg.toFixed(1)} RPG &middot; ${p.apg.toFixed(1)} APG`;
}
function defLine(p) {
  return `${p.spg.toFixed(1)} SPG &middot; ${p.bpg.toFixed(1)} BPG &middot; ${p.rpg.toFixed(1)} RPG`;
}
function ppgLine(p) {
  return `${p.ppg.toFixed(1)} PPG`;
}
function sbLine(p) {
  return `${p.spg.toFixed(1)} SPG &middot; ${p.bpg.toFixed(1)} BPG`;
}

function recordFor(team, standings) {
  const t = standings?.find((row) => row.abbr === team);
  return t ? `${t.wins}-${t.losses}` : '';
}

function awardCard(title, player, statLine, standings) {
  if (!player) return `<div class="award-card"><div class="award-title">${title}</div><div class="award-name">—</div></div>`;
  const rec = recordFor(player.team, standings);
  return `<div class="award-card">
    <div class="award-title">${title}</div>
    <div class="award-name">${player.name}</div>
    <div class="award-meta">${player.team}${rec ? ` &middot; ${rec}` : ''}</div>
    <div class="award-stat-line">${statLine ? statLine(player) : ''}</div>
  </div>`;
}

function teamList(title, players, statLine) {
  return `<div><h3>${title}</h3><ol>${
    players.map((p) => `<li>${p.name} (${p.team}) &mdash; ${statLine(p)}</li>`).join('') || '<li>None</li>'
  }</ol></div>`;
}

function renderAwards(awards, finalsMvp, standings) {
  document.getElementById('awardsPlaceholder').hidden = true;
  const el = document.getElementById('awardsContent');
  el.hidden = false;
  el.innerHTML = `
    <div class="award-cards">
      ${awardCard('MVP', awards.mvp, offLine, standings)}
      ${awardCard('Defensive Player of the Year', awards.dpoy, defLine, standings)}
      ${awardCard('Rookie of the Year', awards.roy, offLine, standings)}
      ${awardCard('Sixth Man of the Year', awards.sixthManOfTheYear, offLine, standings)}
      ${awardCard('Finals MVP', finalsMvp, offLine, standings)}
    </div>
    <div class="team-list-grid">
      ${teamList('All-NBA First Team', awards.allNba.first, ppgLine)}
      ${teamList('All-NBA Second Team', awards.allNba.second, ppgLine)}
      ${teamList('All-NBA Third Team', awards.allNba.third, ppgLine)}
    </div>
    <div class="team-list-grid">
      ${teamList('All-Defensive First Team', awards.allDefensive.first, sbLine)}
      ${teamList('All-Defensive Second Team', awards.allDefensive.second, sbLine)}
      ${teamList('All-Rookie First Team', awards.allRookie.first, ppgLine)}
      ${teamList('All-Rookie Second Team', awards.allRookie.second, ppgLine)}
    </div>
  `;
}

function hideAwards() {
  const el = document.getElementById('awardsPlaceholder');
  el.hidden = false;
  el.textContent = 'Awards are hidden — enable "Show Season Awards" in Settings.';
  document.getElementById('awardsContent').hidden = true;
}

// ── Playoffs ────────────────────────────────────────────────────────
function seriesCard(title, series) {
  if (!series) return '';
  const winner = series.winner.abbr, loser = series.loser.abbr;
  const wins = series.winsFor;
  const gamesHtml = series.games
    .map((g) => `<div class="game-line">G${g.game}: ${g.score[Object.keys(g.score)[0]]}-${g.score[Object.keys(g.score)[1]]} (${g.winner} win, @ ${g.home})</div>`)
    .join('');
  return `<div class="series-card">
    <div class="series-title">${title}</div>
    <div class="series-matchup"><span class="winner">${winner} ${wins[winner]}</span><span>${loser} ${wins[loser]}</span></div>
    <details><summary>${series.games.length} games</summary>${gamesHtml}</details>
  </div>`;
}

function playInCard(game) {
  if (!game) return '';
  return `<div class="series-card">
    <div class="series-title">${game.label}</div>
    <div class="series-matchup"><span class="winner">${game.winner.abbr}</span><span>${game.loser.abbr}</span></div>
  </div>`;
}

function renderConferencePostseason(name, data) {
  if (!data.bracket) return `<div class="bracket-conf"><h3>${name}</h3><p class="placeholder">Not enough teams for a bracket.</p></div>`;
  const { round1, round2, confFinal } = data.bracket;
  return `<div class="bracket-conf">
    <h3>${name} — Play-In</h3>
    <div class="series-row">${data.playIn.games.map(playInCard).join('')}</div>
    <h3>${name} — Round 1</h3>
    <div class="series-row">${[round1.top, round1.midTop, round1.midBottom, round1.bottom].map((s) => seriesCard('Round 1', s)).join('')}</div>
    <h3>${name} — Round 2</h3>
    <div class="series-row">${[round2.top, round2.bottom].map((s) => seriesCard('Round 2', s)).join('')}</div>
    <h3>${name} — Conference Finals</h3>
    <div class="series-row">${seriesCard(`${name} Finals`, confFinal)}</div>
  </div>`;
}

function renderPlayoffs(postseason, finalsMvp) {
  document.getElementById('playoffsPlaceholder').hidden = true;
  const el = document.getElementById('playoffsContent');
  el.hidden = false;
  el.innerHTML = `
    ${renderConferencePostseason('Eastern Conference', postseason.conferences.East)}
    ${renderConferencePostseason('Western Conference', postseason.conferences.West)}
    <h3>NBA Finals</h3>
    <div class="series-row">${seriesCard('NBA Finals', postseason.finals)}</div>
    ${postseason.champion ? `<div class="champion-banner"><div class="title">League Champion</div><div class="name">${postseason.champion}</div>${finalsMvp ? `<div class="award-meta">Finals MVP: ${finalsMvp.name}</div>` : ''}</div>` : ''}
  `;
}

// ── Injuries ────────────────────────────────────────────────────────
function renderInjuries(report) {
  const placeholder = document.getElementById('injuriesPlaceholder');
  const table = document.getElementById('injuriesTable');
  if (!report.length) {
    placeholder.hidden = false;
    placeholder.textContent = latestSettings.injuriesEnabled
      ? 'No injuries occurred this season.'
      : 'Enable Injuries in Settings and simulate a season to see this.';
    table.hidden = true;
    return;
  }
  placeholder.hidden = true;
  table.hidden = false;
  // Same columns and newest-first order as nba-game-sim's injury log.
  document.getElementById('injuriesBody').innerHTML = [...report]
    .reverse()
    .map(
      (r) => `<tr>
        <td>${r.name}</td><td>${r.team}</td><td>vs ${r.opponent}</td>
        <td>${r.phase} (G${r.gameNum})</td><td>Q${r.quarter} ${r.clockFmt}</td>
        <td>${r.outGames}</td>
      </tr>`,
    )
    .join('');
}

// ── Players ─────────────────────────────────────────────────────────
const EMPTY_STAT_LINE = { games: 0, ppg: 0, rpg: 0, apg: 0, spg: 0, bpg: 0, pmpg: 0, fgPct: 0, tpPct: 0 };

function mergeStats(roster, statsList) {
  const statsById = new Map(statsList.map((s) => [s.id, s]));
  return roster.map((p) => ({ ...p, ...(statsById.get(p.id) ?? EMPTY_STAT_LINE) }));
}

function mergePlayers(snapshot) {
  return mergeStats(snapshot.playedRoster, snapshot.allPlayerStats);
}

// Before any season has been played this league, there's no stat line
// yet, but the roster (ratings, position, contract) should still show —
// so this falls back to the live roster with an all-zero stat line. While
// a season is being simulated day-by-day, partialStats carries live,
// still-accumulating per-game averages for the roster as it stands now —
// but only once the viewer is at the latest season; explicitly browsing
// an older completed one (via Previous) should keep showing that one.
function currentPlayersRows() {
  const atLatest = viewingIndex === seasonHistory.length - 1;
  if (atLatest && partialStats.length) return mergeStats(latestRoster, partialStats);
  if (viewingIndex >= 0) return mergePlayers(seasonHistory[viewingIndex]);
  return latestRoster.map((p) => ({ ...p, ...EMPTY_STAT_LINE }));
}

const POSITION_ORDER = ['PG', 'G', 'SG', 'GF', 'SF', 'F', 'PF', 'FC', 'C'];

function getSortValue(row, key) {
  if (key === 'twoPt' || key === 'threePt' || key === 'def' || key === 'reb') return row.ratings[key];
  if (key === 'position') return POSITION_ORDER.indexOf(row.position);
  return row[key];
}

function renderPlayersTable(rows) {
  const sorted = [...rows].sort((a, b) => {
    const av = getSortValue(a, playersSortKey);
    const bv = getSortValue(b, playersSortKey);
    if (typeof av === 'string') return playersSortDir === 'asc' ? av.localeCompare(bv) : bv.localeCompare(av);
    return playersSortDir === 'asc' ? av - bv : bv - av;
  });
  document.getElementById('playersBody').innerHTML = sorted
    .map(
      (p) => `<tr>
        <td>${p.name}</td><td>${p.team}</td><td>${p.position ?? '—'}</td><td>${p.age}</td>
        <td>${p.ratings.twoPt}</td><td>${p.ratings.threePt}</td><td>${p.ratings.def}</td><td>${p.ratings.reb}</td>
        <td>${p.overall}</td><td>${p.potential}</td>
        <td>${p.salary}</td><td>${p.yearsLeft}</td>
        <td>${p.games}</td><td>${p.ppg.toFixed(1)}</td><td>${p.rpg.toFixed(1)}</td><td>${p.apg.toFixed(1)}</td>
        <td>${p.spg.toFixed(1)}</td><td>${p.bpg.toFixed(1)}</td><td>${p.pmpg.toFixed(1)}</td>
        <td>${(p.fgPct * 100).toFixed(1)}%</td><td>${(p.tpPct * 100).toFixed(1)}%</td>
      </tr>`,
    )
    .join('');
  document.querySelectorAll('#playersTable th').forEach((th) => {
    th.classList.toggle('sorted', th.dataset.key === playersSortKey);
    th.classList.toggle('asc', th.dataset.key === playersSortKey && playersSortDir === 'asc');
  });
}

function renderPlayers() {
  document.getElementById('playersPlaceholder').hidden = true;
  document.getElementById('playersContent').hidden = false;
  renderPlayersTable(currentPlayersRows());
}

document.querySelector('#playersTable thead').addEventListener('click', (e) => {
  const th = e.target.closest('th[data-key]');
  if (!th) return;
  const key = th.dataset.key;
  if (playersSortKey === key) playersSortDir = playersSortDir === 'asc' ? 'desc' : 'asc';
  else {
    playersSortKey = key;
    playersSortDir = key === 'name' || key === 'team' ? 'asc' : 'desc';
  }
  renderPlayersTable(currentPlayersRows());
});

// ── Roster ──────────────────────────────────────────────────────────
function renderTeamOptions(teams) {
  teamSelect.innerHTML = teams.slice().sort().map((abbr) => `<option value="${abbr}">${abbr}</option>`).join('');
}

function renderRoster(team) {
  const players = latestRoster.filter((p) => p.team === team).sort((a, b) => b.overall - a.overall);
  rosterBody.innerHTML = players
    .map(
      (p) => `<tr>
        <td>${p.name}</td><td>${p.position ?? '—'}</td><td>${p.age}</td>
        <td>${p.ratings.twoPt}</td><td>${p.ratings.threePt}</td>
        <td>${p.ratings.def}</td><td>${p.ratings.reb}</td>
        <td>${p.overall}</td><td>${p.potential}</td>
        <td>${p.salary}</td><td>${p.yearsLeft}</td>
      </tr>`,
    )
    .join('');
}

// ── Snapshot rendering (one season's worth of results) ────────────────
function renderSnapshot(snapshot) {
  renderStandings(snapshot.conferences);
  renderOffseasonSummary(snapshot);

  if (latestSettings.showLeaders) renderLeaders(snapshot.leaders);
  else hideLeaders();

  if (latestSettings.showAwards) renderAwards(snapshot.awards, snapshot.finalsMvp, snapshot.standings);
  else hideAwards();

  renderPlayoffs(snapshot.postseason, snapshot.finalsMvp);
  renderInjuries(snapshot.injuryReport);
  renderPlayers();
  renderSeasonNav();
}

function resetSnapshotViews() {
  document.getElementById('standingsPlaceholder').hidden = false;
  document.getElementById('standingsGrid').hidden = true;
  document.getElementById('standingsLegend').hidden = true;
  document.getElementById('standingsFooter').hidden = true;
  document.getElementById('leadersPlaceholder').hidden = false;
  document.getElementById('leadersPlaceholder').textContent = 'Simulate a season to see league leaders here.';
  document.getElementById('leadersContent').hidden = true;
  document.getElementById('awardsPlaceholder').hidden = false;
  document.getElementById('awardsPlaceholder').textContent = 'Simulate a season to see awards here.';
  document.getElementById('awardsContent').hidden = true;
  document.getElementById('playoffsPlaceholder').hidden = false;
  document.getElementById('playoffsContent').hidden = true;
  document.getElementById('injuriesPlaceholder').hidden = false;
  document.getElementById('injuriesPlaceholder').textContent = 'Enable Injuries in Settings and simulate a season to see this.';
  document.getElementById('injuriesTable').hidden = true;
  document.getElementById('playersPlaceholder').hidden = false;
  document.getElementById('playersContent').hidden = true;
  document.getElementById('seasonNav').hidden = true;
}

// ── Live Game Simulation (play-by-play playback) ───────────────────────
// The game itself is already fully simulated by the time this runs (see
// gameEngine.js's `timeline`, captured for exactly one game per "live"
// chunk) — this just replays that fixed sequence of events on a timer,
// the same way basketball-gm's live_game page does ("the results of this
// game are already final, though").
const SPEED_INTERVALS = { 1: 650, 2: 400, 3: 220, 4: 90 };
let liveTimer = null;
let liveTimeline = [];
let liveIdx = 0;
let liveMatchup = null;
// The most recently live-simulated day's full slate of games (final
// scores only — timelines are fetched from the worker on demand when a
// game is picked), so any of that day's other games can be watched
// later without re-simulating anything.
let currentDaySlate = null;
let watchingGameIndex = -1;

function minutesFmt(sec) { return (sec / 60).toFixed(1); }

function renderLiveBoxTable(tbodyId, snap) {
  const rows = [...snap]
    .sort((a, b) => b.sec - a.sec || b.pts - a.pts)
    .map(
      (p) => `<tr>
        <td class="${p.on_court ? '' : 'live-bench'}">${p.name}</td>
        <td>${minutesFmt(p.sec)}</td><td>${p.pts}</td><td>${p.reb}</td><td>${p.ast}</td>
      </tr>`,
    )
    .join('');
  document.getElementById(tbodyId).innerHTML = rows;
}

function applyLiveEvent(ev) {
  document.getElementById('liveScoreA').textContent = ev.t1Score;
  document.getElementById('liveScoreB').textContent = ev.t2Score;
  document.getElementById('liveClock').textContent = `Q${ev.quarter} ${ev.clockFmt}`;
  renderLiveBoxTable('liveBoxA', ev.t1Snap);
  renderLiveBoxTable('liveBoxB', ev.t2Snap);
  const pbp = document.getElementById('livePbp');
  const line = document.createElement('div');
  line.className = 'pbp-line';
  line.textContent = ev.text;
  pbp.appendChild(line);
  pbp.scrollTop = pbp.scrollHeight;
}

function stepLive() {
  if (liveIdx >= liveTimeline.length) {
    pauseLive();
    return;
  }
  applyLiveEvent(liveTimeline[liveIdx]);
  liveIdx += 1;
}

function pauseLive() {
  clearInterval(liveTimer);
  liveTimer = null;
  document.getElementById('livePauseBtn').textContent = 'Resume';
}

function resumeLive() {
  if (liveIdx >= liveTimeline.length) return;
  clearInterval(liveTimer);
  const speed = Number(document.getElementById('liveSpeed').value);
  liveTimer = setInterval(stepLive, SPEED_INTERVALS[speed] ?? 400);
  document.getElementById('livePauseBtn').textContent = 'Pause';
}

function openLiveGame(matchup, timeline, gameIndex = -1) {
  liveMatchup = matchup;
  liveTimeline = timeline;
  liveIdx = 0;
  watchingGameIndex = gameIndex;
  document.getElementById('liveTeamA').textContent = matchup.teamA;
  document.getElementById('liveTeamB').textContent = matchup.teamB;
  document.getElementById('liveBoxTitleA').textContent = matchup.teamA;
  document.getElementById('liveBoxTitleB').textContent = matchup.teamB;
  document.getElementById('liveScoreA').textContent = '0';
  document.getElementById('liveScoreB').textContent = '0';
  document.getElementById('liveClock').textContent = 'Q1 12:00';
  document.getElementById('livePbp').innerHTML = '';
  document.getElementById('liveBoxA').innerHTML = '';
  document.getElementById('liveBoxB').innerHTML = '';
  document.getElementById('liveOverlay').hidden = false;
  renderDaySlate();
  resumeLive();
}

function closeLiveGame() {
  clearInterval(liveTimer);
  liveTimer = null;
  document.getElementById('liveOverlay').hidden = true;
}

// ── Day slate (today's other games — watch now, or come back later) ──
// Builds one row of clickable chips for a day's games, shared between
// the in-overlay switcher (while a game is playing) and the persistent
// panel in the main content (for picking one after closing the overlay).
function daySlateChipsHtml(slate, watchingIndex) {
  return slate.games
    .map((g, i) => {
      const score = `${g.finalScore[g.teamA]}-${g.finalScore[g.teamB]}`;
      const cls = i === watchingIndex ? ' watching' : '';
      return `<button class="day-slate-item${cls}" data-index="${i}">${g.teamA} ${score} ${g.teamB}</button>`;
    })
    .join('');
}

function renderDaySlate() {
  const slateRow = document.getElementById('liveSlateRow');
  const panel = document.getElementById('daySlatePanel');
  if (!currentDaySlate) {
    slateRow.hidden = true;
    panel.hidden = true;
    return;
  }
  const html = daySlateChipsHtml(currentDaySlate, watchingGameIndex);
  slateRow.innerHTML = html;
  slateRow.hidden = document.getElementById('liveOverlay').hidden ? true : currentDaySlate.games.length < 2;
  document.getElementById('daySlateDayNum').textContent = currentDaySlate.dayIndex + 1;
  document.getElementById('daySlateList').innerHTML = html;
  panel.hidden = false;
}

function watchStoredGame(gameIndex) {
  if (!worker || gameIndex === watchingGameIndex) return;
  worker.postMessage({ type: 'watchStoredGame', payload: { gameIndex } });
}

document.getElementById('liveSlateRow').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-index]');
  if (btn) watchStoredGame(Number(btn.dataset.index));
});
document.getElementById('daySlateList').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-index]');
  if (btn) watchStoredGame(Number(btn.dataset.index));
});

// ── Game picker (pick which of today's games to watch, before simulating it) ──
let pendingPeek = null;

function openGamePicker(peek) {
  pendingPeek = peek;
  document.getElementById('pickerDayNum').textContent = peek.dayIndex + 1;
  document.getElementById('pickerList').innerHTML = peek.matchups
    .map((m, i) => `<button class="day-slate-item" data-index="${i}">${m.teamA} @ ${m.teamB}</button>`)
    .join('');
  document.getElementById('pickerOverlay').hidden = false;
}

function closeGamePicker() {
  pendingPeek = null;
  document.getElementById('pickerOverlay').hidden = true;
}

document.getElementById('pickerList').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-index]');
  if (!btn || !worker || !pendingPeek) return;
  const liveGameIndex = Number(btn.dataset.index);
  closeGamePicker();
  setBusy(true, 'Simulating a live game…');
  worker.postMessage({ type: 'simulateChunk', payload: { unit: 'day', live: true, liveGameIndex, settings: latestSettings } });
});
document.getElementById('pickerCancelBtn').addEventListener('click', closeGamePicker);

document.getElementById('livePauseBtn').addEventListener('click', () => {
  liveTimer ? pauseLive() : resumeLive();
});
document.getElementById('liveFFBtn').addEventListener('click', () => {
  clearInterval(liveTimer);
  while (liveIdx < liveTimeline.length) stepLive();
  pauseLive();
});
document.getElementById('liveSpeed').addEventListener('input', () => {
  if (liveTimer) resumeLive();
});
document.getElementById('liveCloseBtn').addEventListener('click', closeLiveGame);

// ── Worker wiring ───────────────────────────────────────────────────
function startWorker(seed, mode) {
  if (worker) worker.terminate();
  worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
  seasonHistory = [];
  viewingIndex = -1;
  resetSnapshotViews();
  renderHistory();
  currentDaySlate = null;
  watchingGameIndex = -1;
  closeLiveGame();
  closeGamePicker();
  renderDaySlate();
  setBusy(true, mode === 'real' ? 'Loading real rosters…' : 'Generating rookies…');

  worker.onerror = (event) => {
    console.error('Worker error:', event.message, event);
    setBusy(false, `Error: ${event.message || 'something went wrong in the simulation.'}`);
  };

  worker.onmessage = (event) => {
    const msg = event.data;

    if (msg.type === 'bootstrapProgress') {
      setBusy(true, `Fast-forwarding league: season ${msg.season}/${msg.total}…`);
      return;
    }
    if (msg.type === 'simProgress') {
      setBusy(true, `Simulating… ${msg.played}/${msg.total} games`);
      return;
    }

    if (msg.type === 'ready') {
      latestRoster = msg.roster;
      partialStats = [];
      currentDaySlate = null;
      watchingGameIndex = -1;
      renderDaySlate();
      renderTeamOptions(msg.teams);
      renderRoster(teamSelect.value);
      renderPlayers();
      setBusy(false, `League ready — ${msg.teams.length} teams.`);
      return;
    }

    if (msg.type === 'dayPeek') {
      openGamePicker(msg);
      return;
    }

    if (msg.type === 'chunkResult') {
      partialStats = msg.allPlayerStats ?? [];
      if (!msg.done) {
        renderStandings(msg.conferences);
        renderPlayers();
        setBusy(false, `Day ${msg.dayIndex} of ${msg.totalDays} — ${msg.gamesPlayed}/${msg.totalGames} games played.`);
      } else {
        setBusy(true, 'Running playoffs and offseason…');
      }
      if (msg.daySlate) currentDaySlate = msg.daySlate;
      if (msg.liveTimeline) openLiveGame(msg.liveMatchup, msg.liveTimeline, msg.liveGameIndex);
      else renderDaySlate();
      return;
    }

    if (msg.type === 'storedGameReplay') {
      openLiveGame(msg.liveMatchup, msg.liveTimeline, msg.gameIndex);
      return;
    }

    if (msg.type === 'seasonResult') {
      latestRoster = msg.roster;
      partialStats = [];
      seasonHistory.push(msg);
      viewingIndex = seasonHistory.length - 1;
      renderSnapshot(msg);
      renderHistory();
      renderRoster(teamSelect.value);

      setBusy(false, `Season ${msg.season} complete.`);
      return;
    }

    if (msg.type === 'roster') {
      latestRoster = latestRoster.filter((p) => p.team !== msg.team).concat(msg.players);
      renderRoster(msg.team);
    }
  };

  worker.postMessage({ type: 'init', payload: { seed, mode } });
}

newLeagueBtn.addEventListener('click', () => {
  const raw = seedInput.value.trim();
  const seed = raw === '' ? undefined : Number(raw);
  startWorker(seed, modeSelect.value);
});

// ── Play dropdown (day/week/month/.../live, like basketball-gm's Play menu) ──
const playMenu = document.getElementById('playMenu');
const UNIT_LABELS = {
  day: 'day', week: 'week', month: 'month',
  allstar: 'All-Star break', playoffs: 'playoffs',
};

playBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  playMenu.hidden = !playMenu.hidden;
});
document.addEventListener('click', () => { playMenu.hidden = true; });
playMenu.addEventListener('click', (e) => e.stopPropagation());

playMenu.addEventListener('click', (e) => {
  const btn = e.target.closest('.play-item');
  if (!btn || !worker) return;
  playMenu.hidden = true;
  const unit = btn.dataset.unit;
  const live = btn.dataset.live === 'true';
  if (live) {
    worker.postMessage({ type: 'peekDay', payload: { settings: latestSettings } });
    return;
  }
  const prefix = unit === 'allstar' || unit === 'playoffs' ? '' : 'one ';
  setBusy(true, `Simulating ${prefix}${UNIT_LABELS[unit]}…`);
  worker.postMessage({ type: 'simulateChunk', payload: { unit, live, settings: latestSettings } });
});

teamSelect.addEventListener('change', () => renderRoster(teamSelect.value));

// Auto-start a league on load so the page isn't empty.
startWorker(undefined, modeSelect.value);
