// Code Per Day - GitHub Action
// Author: MPGE (https://github.com/mpge)
// Licensed under MIT

const dayFormatters = new Map();

function dayFormatter(timeZone) {
  if (!dayFormatters.has(timeZone)) {
    // en-CA formats dates as YYYY-MM-DD
    dayFormatters.set(
      timeZone,
      new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" })
    );
  }
  return dayFormatters.get(timeZone);
}

/**
 * Throw a clear error for a time zone name Intl does not know.
 */
function assertValidTimeZone(timeZone) {
  try {
    dayFormatter(timeZone);
  } catch {
    throw new Error(`Unknown time zone "${timeZone}". Use an IANA name such as America/New_York or Europe/London.`);
  }
}

/**
 * Convert a Date to a YYYY-MM-DD string for the calendar day it falls on in
 * `timeZone` (UTC by default).
 */
function toDateKey(d, timeZone = "UTC") {
  if (timeZone === "UTC") return d.toISOString().slice(0, 10);
  return dayFormatter(timeZone).format(d);
}

/**
 * Move a YYYY-MM-DD key by a number of days.
 */
function shiftDateKey(key, days) {
  const d = new Date(`${key}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * Aggregate raw commit data into per-day totals.
 * Returns a Map<string, { additions, deletions, commits }> keyed by YYYY-MM-DD.
 * Entries that already carry a `day` key keep it.
 */
function aggregateByDay(commits, timeZone = "UTC") {
  const map = new Map();
  for (const c of commits) {
    const key = c.day || toDateKey(new Date(c.date), timeZone);
    const entry = map.get(key) || { additions: 0, deletions: 0, commits: 0 };
    entry.additions += c.additions;
    entry.deletions += c.deletions;
    entry.commits += c.commits ?? 1;
    map.set(key, entry);
  }
  return map;
}

/**
 * Fill missing days with zeros and return a sorted array covering every day
 * from `from` to `to` as seen in `timeZone`.
 */
function fillDays(dayMap, from, to, timeZone = "UTC") {
  const result = [];
  const endKey = toDateKey(to, timeZone);
  for (let key = toDateKey(from, timeZone); key <= endKey; key = shiftDateKey(key, 1)) {
    const entry = dayMap.get(key) || { additions: 0, deletions: 0, commits: 0 };
    result.push({ date: key, ...entry });
  }
  return result;
}

/**
 * Calculate streak from the contribution calendar (matches GitHub's green squares).
 * Tolerates today being empty (not yet committed).
 */
function calculateStreakFromCalendar(calendar) {
  if (!calendar || calendar.size === 0) return 0;

  // Sort calendar dates descending
  const dates = [...calendar.keys()].sort().reverse();

  let streak = 0;
  let started = false;
  for (const date of dates) {
    const count = calendar.get(date);
    if (count > 0) {
      started = true;
      streak++;
    } else if (!started) {
      // Skip trailing empty days (today not yet committed)
      continue;
    } else {
      break;
    }
  }
  return streak;
}

/**
 * Calculate summary statistics.
 */
function calculateStats(dailyData, allDailyData, calendar) {
  const today = dailyData.length > 0
    ? dailyData[dailyData.length - 1]
    : { additions: 0, deletions: 0, commits: 0 };

  const sum = (arr, key) => arr.reduce((s, d) => s + d[key], 0);
  const avg = (arr, key) => arr.length > 0 ? Math.round(sum(arr, key) / arr.length) : 0;

  // Period average (the charted days)
  const periodAvgAdd = avg(dailyData, "additions");
  const periodAvgDel = avg(dailyData, "deletions");
  const periodAvgCommits = avg(dailyData, "commits");

  // Yearly average (all data)
  const yearAvgAdd = avg(allDailyData, "additions");
  const yearAvgDel = avg(allDailyData, "deletions");
  const yearAvgCommits = avg(allDailyData, "commits");

  // Period totals
  const periodTotalAdd = sum(dailyData, "additions");
  const periodTotalDel = sum(dailyData, "deletions");
  const periodTotalCommits = sum(dailyData, "commits");

  // Yearly totals
  const yearTotalAdd = sum(allDailyData, "additions");
  const yearTotalDel = sum(allDailyData, "deletions");
  const yearTotalCommits = sum(allDailyData, "commits");

  // Busiest day
  let busiestDay = dailyData[0] || { date: "N/A", additions: 0, deletions: 0, commits: 0 };
  for (const d of dailyData) {
    if (d.additions + d.deletions > busiestDay.additions + busiestDay.deletions) {
      busiestDay = d;
    }
  }

  let mostCommitsDay = dailyData[0] || { date: "N/A", additions: 0, deletions: 0, commits: 0 };
  for (const d of dailyData) {
    if (d.commits > mostCommitsDay.commits) {
      mostCommitsDay = d;
    }
  }

  // Use contribution calendar for streak if available (matches GitHub's green squares)
  // Falls back to commit data if calendar not provided
  const streak = calendar
    ? calculateStreakFromCalendar(calendar)
    : (() => {
        let s = 0;
        let started = false;
        for (let i = allDailyData.length - 1; i >= 0; i--) {
          const hasActivity = allDailyData[i].additions > 0 || allDailyData[i].deletions > 0;
          if (hasActivity) { started = true; s++; }
          else if (!started) { continue; }
          else { break; }
        }
        return s;
      })();

  return {
    today: { additions: today.additions, deletions: today.deletions, commits: today.commits },
    periodAvg: { additions: periodAvgAdd, deletions: periodAvgDel, commits: periodAvgCommits },
    yearAvg: { additions: yearAvgAdd, deletions: yearAvgDel, commits: yearAvgCommits },
    periodTotal: { additions: periodTotalAdd, deletions: periodTotalDel, commits: periodTotalCommits },
    yearTotal: { additions: yearTotalAdd, deletions: yearTotalDel, commits: yearTotalCommits },
    busiestDay,
    mostCommitsDay,
    streak,
    periodDays: dailyData.length,
  };
}

/**
 * Process raw commit data into chart-ready data.
 */
function processData(commits, since, now, yearAgo, calendar, timeZone = "UTC") {
  const dayMap = aggregateByDay(commits, timeZone);
  const chartData = fillDays(dayMap, since, now, timeZone);
  const allData = fillDays(dayMap, yearAgo, now, timeZone);
  const stats = calculateStats(chartData, allData, calendar);
  return { chartData, stats };
}

module.exports = { processData, toDateKey, shiftDateKey, assertValidTimeZone };
