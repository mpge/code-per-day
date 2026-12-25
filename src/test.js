const assert = require("assert");
const { processData } = require("./aggregator");
const { parseImageTypes, getOutputFileName } = require("./index");
const { extendCalendarForStreak } = require("./github");

function makeDate(date) {
  return new Date(`${date}T12:00:00Z`);
}

function testProcessDataTracksCommitCounts() {
  const commits = [
    { date: "2026-05-01T12:00:00Z", additions: 10, deletions: 3, commits: 1 },
    { date: "2026-05-01T15:00:00Z", additions: 4, deletions: 1, commits: 1 },
    { date: "2026-05-03T09:00:00Z", additions: 2, deletions: 2, commits: 1 },
  ];

  const calendar = new Map([
    ["2026-05-01", 2],
    ["2026-05-02", 0],
    ["2026-05-03", 1],
  ]);

  const { chartData, stats } = processData(
    commits,
    makeDate("2026-05-01"),
    makeDate("2026-05-03"),
    makeDate("2025-05-03"),
    calendar
  );

  assert.strictEqual(chartData.length, 3);
  assert.strictEqual(chartData[0].commits, 2);
  assert.strictEqual(chartData[1].commits, 0);
  assert.strictEqual(chartData[2].commits, 1);
  assert.strictEqual(stats.today.commits, 1);
  assert.strictEqual(stats.periodTotal.commits, 3);
  assert.strictEqual(stats.periodAvg.commits, 1);
  assert.strictEqual(stats.mostCommitsDay.date, "2026-05-01");
  assert.strictEqual(stats.mostCommitsDay.commits, 2);
}

function testImageTypeParsing() {
  assert.deepStrictEqual(parseImageTypes("code, commits"), ["code", "commits"]);
  assert.deepStrictEqual(parseImageTypes("all"), ["code", "commits"]);
  assert.strictEqual(getOutputFileName("code", "dark"), "code-per-day-dark.svg");
  assert.strictEqual(getOutputFileName("commits", "dark"), "commits-per-day-dark.svg");
}

async function testStreakNotCappedAtOneYear() {
  // Activity every day from 2024-07-09 (900 days before 2026-12-25), nothing before.
  const end = new Date("2026-12-25T00:00:00Z");
  const start = new Date(end);
  start.setUTCDate(start.getUTCDate() - 899);
  const dayCount = (date) => (date >= start && date <= end ? 1 : 0);

  let requests = 0;
  const fakeGql = async (_query, { from, to }) => {
    requests++;
    const days = [];
    const d = new Date(from.slice(0, 10) + "T00:00:00Z");
    const last = new Date(to.slice(0, 10) + "T00:00:00Z");
    for (; d <= last; d.setUTCDate(d.getUTCDate() + 1)) {
      days.push({ date: d.toISOString().slice(0, 10), contributionCount: dayCount(d) });
    }
    return { user: { contributionsCollection: { contributionCalendar: { weeks: [{ contributionDays: days }] } } } };
  };

  // Initial one-year window, as fetchAllCommitData loads it
  const calendar = new Map();
  for (let d = new Date("2025-12-25T00:00:00Z"); d <= end; d.setUTCDate(d.getUTCDate() + 1)) {
    calendar.set(d.toISOString().slice(0, 10), dayCount(d));
  }

  await extendCalendarForStreak(fakeGql, "someone", calendar, { stopAt: new Date("2015-01-01T00:00:00Z") });
  const { stats } = processData([], end, end, end, calendar);
  assert.strictEqual(stats.streak, 900);
  assert.strictEqual(requests, 2);

  // A streak that breaks inside the first year needs no extra requests
  requests = 0;
  const short = new Map([["2026-12-23", 0], ["2026-12-24", 3], ["2026-12-25", 1]]);
  await extendCalendarForStreak(fakeGql, "someone", short);
  assert.strictEqual(requests, 0);
}

async function run() {
  testProcessDataTracksCommitCounts();
  testImageTypeParsing();
  await testStreakNotCappedAtOneYear();
  console.log("All tests passed");
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
