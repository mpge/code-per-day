const assert = require("assert");
const { processData } = require("./aggregator");
const { parseImageTypes, getOutputFileName } = require("./index");
const {
  extendCalendarForStreak,
  withRetry,
  isCommitByAuthor,
  dedupeCommits,
  splitIntoDayRanges,
  getRepoCommitStats,
  resolveTarget,
  mergeCommitAndPRStats,
} = require("./github");
const { toDateKey } = require("./aggregator");
const { renderCommitChart, computeCommitScale, niceCeiling } = require("./svg/commits-chart");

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

  // Future padding must neither revive a missed streak nor hide a live one.
  const padded = new Map([
    ["2026-12-23", 2], ["2026-12-24", 0], ["2026-12-25", 0], ["2026-12-26", 0],
  ]);
  const options = { today: "2026-12-25", maxYears: 1 };
  await extendCalendarForStreak(fakeGql, "someone", padded, options);
  assert.strictEqual(requests, 0);
  padded.set("2026-12-24", 1);
  await extendCalendarForStreak(fakeGql, "someone", padded, options);
  assert.strictEqual(requests, 1);
}

function badGateway() {
  const err = new Error("<html><head><title>502 Bad Gateway</title></head></html>");
  err.status = 502;
  return err;
}

async function testRetriesTransientErrors() {
  let calls = 0;
  const flaky = async () => {
    calls++;
    if (calls < 3) throw badGateway();
    return { ok: true };
  };
  const gql = withRetry(flaky, { baseDelayMs: 1, sleep: async () => {} });
  assert.deepStrictEqual(await gql("q"), { ok: true });
  assert.strictEqual(calls, 3);

  // Non-transient errors are not retried
  calls = 0;
  const broken = withRetry(async () => { calls++; throw new Error("Could not resolve to a Repository"); }, { sleep: async () => {} });
  await assert.rejects(broken("q"));
  assert.strictEqual(calls, 1);
}

async function testCommitPagesShrinkOnRepeated502() {
  const sizes = [];
  const gql = async (_q, vars) => {
    sizes.push(vars.first);
    if (vars.first > 25) throw badGateway();
    return {
      repository: { defaultBranchRef: { target: { history: {
        nodes: [{ oid: "a1", additions: 5, deletions: 1, committedDate: "2026-12-20T10:00:00Z", author: { user: { id: "U1", login: "dev" } } }],
        pageInfo: { hasNextPage: false, endCursor: null },
      } } } },
    };
  };
  const { commits, failed } = await getRepoCommitStats(gql, "o", "r", new Date("2026-01-01"), "U1", "dev");
  assert.deepStrictEqual(sizes, [100, 50, 25]);
  assert.strictEqual(failed, false);
  assert.strictEqual(commits.length, 1);
}

async function testForksAskGitHubForOnlyTheUsersCommits() {
  const authors = [];
  const gql = async (_q, vars) => {
    authors.push(vars.author);
    return { repository: { defaultBranchRef: { target: { history: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } } };
  };
  await getRepoCommitStats(gql, "o", "fork", new Date("2026-01-01"), "U1", "dev", { isFork: true });
  await getRepoCommitStats(gql, "o", "own", new Date("2026-01-01"), "U1", "dev");
  assert.deepStrictEqual(authors, [{ id: "U1" }, null]);
}

function testAuthorMatching() {
  const match = (author) => isCommitByAuthor(author, "U1", "mpge");
  assert.ok(match({ user: { id: "U1" } }));
  assert.ok(match({ email: "12345+mpge@users.noreply.github.com" }));
  assert.ok(match({ email: "mpge@users.noreply.github.com" }));
  assert.ok(match({ email: "MPGE@example.com" }));
  assert.ok(!match({ email: "ampgeorge@example.com" }));
  assert.ok(!match({ email: "someone@mpge.dev" }));
  assert.ok(!match({ email: "12345+mpgex@users.noreply.github.com" }));
}

function testDedupeDropsForkCopies() {
  const commits = dedupeCommits([
    { oid: "a", additions: 1, deletions: 0, date: "2026-12-01T00:00:00Z" },
    { oid: "a", additions: 1, deletions: 0, date: "2026-12-01T00:00:00Z" },
    { oid: "b", additions: 2, deletions: 0, date: "2026-12-01T00:00:00Z" },
  ]);
  assert.deepStrictEqual(commits.map((c) => c.oid), ["a", "b"]);
}

function testDayRangesDoNotOverlap() {
  const ranges = splitIntoDayRanges("2025-12-24", "2026-12-25");
  assert.strictEqual(ranges[0].from, "2025-12-24");
  assert.strictEqual(ranges[ranges.length - 1].to, "2026-12-25");
  for (let i = 1; i < ranges.length; i++) {
    assert.ok(ranges[i].from > ranges[i - 1].to, `overlap at ${ranges[i].from}`);
    assert.ok(ranges[i].from <= ranges[i].to);
  }
}

async function testBotTokenFallsBackToRepoOwner() {
  const gql = async (query, vars) => {
    if (query.includes("viewer")) return { viewer: { login: "github-actions[bot]", id: "B1" } };
    return { user: { login: vars.login, id: "U9" } };
  };
  const target = await resolveTarget(gql, "", { GITHUB_REPOSITORY_OWNER: "mpge" });
  assert.deepStrictEqual(target, { login: "mpge", id: "U9", isViewer: false });
  await assert.rejects(resolveTarget(gql, "", {}), /not a user/);
}

function testTimeZoneMovesLateCommitsToTheirLocalDay() {
  // 01:30 UTC on Dec 21 is 20:30 on Dec 20 in New York
  const late = new Date("2026-12-21T01:30:00Z");
  assert.strictEqual(toDateKey(late), "2026-12-21");
  assert.strictEqual(toDateKey(late, "America/New_York"), "2026-12-20");

  const merged = mergeCommitAndPRStats(
    [{ additions: 7, deletions: 2, date: "2026-12-21T01:30:00Z" }],
    [],
    "America/New_York"
  );
  const now = new Date("2026-12-21T02:00:00Z");
  const since = new Date("2026-12-19T02:00:00Z");
  const { chartData, stats } = processData(merged, since, now, since, null, "America/New_York");
  assert.deepStrictEqual(chartData.map((d) => d.date), ["2026-12-18", "2026-12-19", "2026-12-20"]);
  assert.strictEqual(stats.today.additions, 7);
}

function barHeights(svg) {
  return [...svg.matchAll(/<rect [^>]*height="([\d.]+)"[^>]*><title>/g)].map((m) => Number(m[1]));
}

function testCommitBarsScaleToTheBusiestDay() {
  // A real month: most days near 25 commits, two very busy days.
  const counts = [12, 18, 25, 25, 25, 26, 26, 29, 32, 34, 45, 46, 49, 51, 82, 127, 177];
  const data = counts.map((commits, i) => ({ date: `2026-12-${String(i + 1).padStart(2, "0")}`, commits }));

  assert.deepStrictEqual(computeCommitScale(data), { ceiling: 200, capped: false });

  const theme = { gridLine: "#111", border: "#222", textSecondary: "#333", accent: "#444" };
  const svg = renderCommitChart(data, theme, { chartX: 60, chartY: 100, chartW: 700, chartH: 300 });
  const heights = barHeights(svg);

  assert.strictEqual(heights.length, counts.length);
  // 127 and 177 used to draw as the same full-height bar.
  assert.ok(heights[16] > heights[15] * 1.3, "the 177-commit day must stand taller than the 127-commit day");
  assert.ok(!svg.includes("<polygon"), "no bar is cut off");
  for (const tick of ["200", "150", "100", "50", "0"]) {
    assert.ok(svg.includes(`>${tick}</text>`), `axis shows ${tick}`);
  }
}

function testCommitScaleOnlyHoldsDownAnExtremeDay() {
  const data = Array.from({ length: 30 }, (_, i) => ({ date: `2026-11-${String(i + 1).padStart(2, "0")}`, commits: 5 }));
  data[10].commits = 4000;

  const scale = computeCommitScale(data);
  assert.strictEqual(scale.capped, true);
  assert.strictEqual(scale.ceiling, 12);

  const theme = { gridLine: "#111", border: "#222", textSecondary: "#333", accent: "#444" };
  const svg = renderCommitChart(data, theme, { chartX: 60, chartY: 100, chartW: 700, chartH: 300 });
  assert.ok(svg.includes(">4,000</text>"), "a cut-off bar carries its real count");

  assert.strictEqual(niceCeiling(1), 4);
  assert.strictEqual(niceCeiling(9), 12);
  assert.strictEqual(niceCeiling(100), 100);
  assert.strictEqual(niceCeiling(1001), 1200);
}

async function run() {
  {
    const { generateSVG } = require("./svg/generator");
    const when = makeDate("2026-01-02");
    const { chartData, stats } = processData([], when, when, when);
    const render = (animate) => generateSVG(chartData, stats, "someone", {}, { animate });
    assert.ok(render(true).includes("prefers-reduced-motion: reduce"));
    assert.ok(!render(false).includes("@keyframes"));
  }
  {
    const { generateSVG } = require("./svg/generator");
    const when = makeDate("2026-12-31");
    const { chartData, stats } = processData([{ date: when, additions: 6, deletions: 2, commits: 4 }], when, when, when);
    for (const imageType of ["commits", "code"]) {
      const svg = generateSVG(chartData, stats, "a&b", {}, { imageType });
      assert.ok(svg.includes('role="img"') && svg.includes("@a&amp;b</title>"));
      assert.ok(svg.includes(imageType === "commits" ? "<desc>4 commits" : "<desc>6 additions and 2 deletions"));
      assert.ok(svg.includes("to 2026-12-31.</desc>"));
    }
  }
  {
    const { renderAreaChart } = require("./svg/chart");
    const svg = renderAreaChart([{ date: "2026-01-04", additions: 42, deletions: 12 }],
      {}, { chartX: 60, chartY: 100, chartW: 700, chartH: 300 });
    assert.ok(svg.includes("+42 additions") && svg.includes("-12 deletions"));
    assert.ok(!svg.includes("NaN"));
  }
  {
    const { dateTicks } = require("./svg/chart");
    for (const length of [1, 7, 30, 182, 365, 730]) {
      const ticks = [...dateTicks(length)];
      assert.strictEqual(ticks[0], 0);
      assert.strictEqual(ticks.at(-1), length - 1);
      assert.ok(ticks.length <= 7);
      for (let i = 1; i < ticks.length; i++) {
        assert.ok(ticks[i] - ticks[i - 1] >= Math.floor((length - 1) / 6));
      }
    }
  }
  {
    const { renderBarChart } = require("./svg/chart");
    for (const days of [30, 365, 730]) {
      const rows = Array.from({ length: days }, () => ({ date: "2026-01-01", additions: 1, deletions: 1, commits: 1 }));
      for (const render of [renderBarChart, renderCommitChart]) {
        const svg = render(rows, {}, { chartX: 60, chartY: 100, chartW: 700, chartH: 300 });
        const bars = [...svg.matchAll(/<rect x="([\d.]+)" [^>]*width="([\d.]+)"/g)];
        assert.strictEqual(bars.length, days * (render === renderBarChart ? 2 : 1));
        for (const [, x, width] of bars) assert.ok(+width > 0 && +x >= 60 && +x + +width <= 760);
      }
    }
  }
  {
    const { chartStart } = require("./github");
    for (const [instant, zone, expected] of [
      ["2026-03-09T04:15:00Z", "America/Toronto", "2026-03-08"],
      ["2026-11-02T04:30:00Z", "America/Toronto", "2026-10-31"],
      ["2026-12-31T16:00:00Z", "Pacific/Kiritimati", "2026-12-31"],
      ["2026-01-01T05:00:00Z", "Etc/GMT+12", "2025-12-30"]
    ]) {
      const now = new Date(instant);
      const start = chartStart(now, 2, zone);
      assert.strictEqual(toDateKey(start, zone), expected);
      assert.strictEqual(processData([], start, now, start, null, zone).chartData.length, 2);
    }
  }
  {
    const { getPullRequestStats } = require("./github");
    const ranges = [];
    const result = await getPullRequestStats(async (_, { searchQuery }) => {
      const range = searchQuery.split("merged:")[1];
      ranges.push(range);
      return { search: { issueCount: ranges.length === 1 ? 1111 : 1,
        nodes: [null, { mergedAt: range.slice(0,10), additions: ranges.length, deletions: 0 }],
        pageInfo: { hasNextPage: false } } };
    }, "sample", makeDate("2026-12-30"), makeDate("2026-12-31"));
    assert.deepStrictEqual(ranges, ["2026-12-30..2026-12-31", "2026-12-30..2026-12-30", "2026-12-31..2026-12-31"]);
    assert.deepStrictEqual(result.prs.map(pr => pr.additions), [2, 3]);
    assert.strictEqual(result.failed, false);
  }
  const end = makeDate("2027-01-01");
  const activity = new Map([["2026-12-30", 5], ["2026-12-31", 0], ["2027-01-01", 0], ["2027-01-02", 0]]);
  assert.strictEqual(processData([], end, end, end, activity).stats.streak, 0);
  activity.set("2026-12-31", 1);
  assert.strictEqual(processData([], end, end, end, activity).stats.streak, 2);
  activity.delete("2026-12-31");
  activity.set("2027-01-01", 1);
  assert.strictEqual(processData([], end, end, end, activity).stats.streak, 1);
  // 8 pm on January 1 in Toronto is already January 2 in UTC. The day is not
  // over yet where the user is, so the streak is still alive.
  const evening = new Date("2027-01-02T01:00:00Z");
  const quiet = new Map([["2026-12-30", 1], ["2026-12-31", 1], ["2027-01-01", 0], ["2027-01-02", 0]]);
  assert.strictEqual(processData([], evening, evening, evening, quiet, "America/Toronto").stats.streak, 2);
  assert.strictEqual(processData([], evening, evening, evening, quiet).stats.streak, 0);
  const { parsePeriod } = require("./index");
  assert.strictEqual(parsePeriod(""), 30);
  assert.strictEqual(parsePeriod(" 730 "), 730);
  for (const value of ["0", "2.5", "-3", "30days", "1e4", "9007199254740993"]) {
    assert.throws(() => parsePeriod(value), /whole number/);
  }
  // A merged PR can carry line changes without a commit authored on the merge day.
  const day = makeDate("2026-12-10");
  const merged = mergeCommitAndPRStats([], [{ date: day, additions: 15, deletions: 1 }]);
  const report = processData(merged, day, day, day);
  assert.deepStrictEqual(report.stats.today, { additions: 15, deletions: 1, commits: 0 });
  assert.strictEqual(report.stats.yearTotal.commits, 0);
  assert.strictEqual(processData([{ date: day, additions: 0, deletions: 0 }], day, day, day).stats.today.commits, 1);
  testProcessDataTracksCommitCounts();
  testImageTypeParsing();
  await testStreakNotCappedAtOneYear();
  await testRetriesTransientErrors();
  await testCommitPagesShrinkOnRepeated502();
  await testForksAskGitHubForOnlyTheUsersCommits();
  testAuthorMatching();
  testDedupeDropsForkCopies();
  testDayRangesDoNotOverlap();
  await testBotTokenFallsBackToRepoOwner();
  testTimeZoneMovesLateCommitsToTheirLocalDay();
  testCommitBarsScaleToTheBusiestDay();
  testCommitScaleOnlyHoldsDownAnExtremeDay();
  console.log("All tests passed");
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
