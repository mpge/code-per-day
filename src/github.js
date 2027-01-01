// Code Per Day - GitHub Action
// Author: MPGE (https://github.com/mpge)
// Licensed under MIT

const { graphql } = require("@octokit/graphql");
const { toDateKey, shiftDateKey } = require("./aggregator");

const sleepFor = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * True for failures worth retrying: 5xx responses, rate limits, timeouts and
 * dropped connections. GitHub answers heavy GraphQL queries with a 502 now
 * and then, and before retries existed one 502 dropped a whole repo.
 */
function isTransientError(err) {
  const status = err && (err.status || (err.response && err.response.status));
  if (status >= 500 || status === 429) return true;
  if (status === 403 && /rate limit|abuse/i.test(err.message || "")) return true;
  if (err && Array.isArray(err.errors) && err.errors.some((e) => e.type === "RATE_LIMITED")) return true;
  return /502 Bad Gateway|503 Service|504 Gateway|timeout|ECONNRESET|ETIMEDOUT|socket hang up/i.test(
    (err && err.message) || ""
  );
}

function retryDelayMs(err, attempt, baseDelayMs) {
  const headers = (err && err.response && err.response.headers) || {};
  const retryAfter = Number(headers["retry-after"]);
  if (retryAfter > 0) return retryAfter * 1000;
  return baseDelayMs * 2 ** attempt;
}

/**
 * Wrap a graphql function so transient failures are retried with backoff.
 */
function withRetry(gql, { retries = 4, baseDelayMs = 2000, sleep = sleepFor } = {}) {
  return async (query, variables) => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await gql(query, variables);
      } catch (err) {
        if (attempt >= retries || !isTransientError(err)) throw err;
        const delay = retryDelayMs(err, attempt, baseDelayMs);
        console.warn(`  GitHub API hiccup (${shortError(err)}), retrying in ${Math.round(delay / 1000)}s...`);
        await sleep(delay);
      }
    }
  };
}

/**
 * One-line error summary: GitHub's 502 pages are a screen of HTML.
 */
function shortError(err) {
  const message = (err && err.message) || String(err);
  const title = message.match(/<title>([^<]*)<\/title>/i);
  if (title) return title[1].trim();
  return message.split("\n")[0].slice(0, 200);
}

/**
 * Create an authenticated graphql client that retries transient failures.
 */
function createClient(token, retryOptions) {
  const raw = graphql.defaults({
    headers: { authorization: `token ${token}` },
  });
  return withRetry(raw, retryOptions);
}

/**
 * Split [from, to] into consecutive windows of at most `months` months.
 * contributionsCollection rejects spans over a year and caps each answer at
 * 100 repos; search caps each answer at 1,000 results. Smaller windows keep
 * each query under those limits.
 */
function splitIntoWindows(from, to, months = 1) {
  const windows = [];
  let start = new Date(from);
  const end = new Date(to);
  while (start < end) {
    const next = new Date(start);
    next.setUTCMonth(next.getUTCMonth() + months);
    const windowEnd = next < end ? new Date(next.getTime() - 1) : end;
    windows.push({ from: start, to: windowEnd });
    start = next;
  }
  return windows;
}

/**
 * Split the inclusive day range [fromKey, toKey] (YYYY-MM-DD) into
 * non-overlapping ranges of about a month, for search's `merged:a..b`
 * syntax, which includes both ends.
 */
function splitIntoDayRanges(fromKey, toKey) {
  const ranges = [];
  let start = fromKey;
  while (start <= toKey) {
    const next = new Date(`${start}T00:00:00Z`);
    next.setUTCMonth(next.getUTCMonth() + 1);
    const nextStart = next.toISOString().slice(0, 10);
    const end = shiftDateKey(nextStart, -1) < toKey ? shiftDateKey(nextStart, -1) : toKey;
    ranges.push({ from: start, to: end });
    start = nextStart;
  }
  return ranges;
}

/**
 * Get the authenticated user's login and node ID.
 */
async function getAuthenticatedUser(gql) {
  const { viewer } = await gql(`{
    viewer { login id databaseId }
  }`);
  return viewer;
}

/**
 * Get repositories the user contributed to within a date range.
 * Uses contributionsCollection - note this filters out repos the GitHub
 * privacy model classifies as "restricted contributions" (typically private
 * repos, even with a repo-scope token). getAccessibleRepos backfills those.
 *
 * Each query returns at most 100 repos and may span at most a year, so the
 * range is queried a month at a time and the results are merged.
 */
async function getContributedRepos(gql, login, from, to) {
  const byName = new Map();

  for (const window of splitIntoWindows(from, to, 1)) {
    const { user } = await gql(
      `query($login: String!, $from: DateTime!, $to: DateTime!) {
        user(login: $login) {
          contributionsCollection(from: $from, to: $to) {
            commitContributionsByRepository(maxRepositories: 100) {
              repository {
                nameWithOwner
                owner { login }
                name
                defaultBranchRef { name }
                isPrivate
                isFork
              }
              contributions { totalCount }
            }
          }
        }
      }`,
      { login, from: window.from.toISOString(), to: window.to.toISOString() }
    );

    const entries = user.contributionsCollection.commitContributionsByRepository;
    if (entries.length >= 100) {
      console.warn(
        `  contributionsCollection hit its 100-repo limit for ${toDateKey(window.from)}..${toDateKey(window.to)}; some repos may be missing`
      );
    }

    for (const entry of entries) {
      if (!entry.repository.defaultBranchRef) continue; // skip empty repos
      const existing = byName.get(entry.repository.nameWithOwner);
      if (existing) {
        existing.totalCommits += entry.contributions.totalCount;
        continue;
      }
      byName.set(entry.repository.nameWithOwner, {
        owner: entry.repository.owner.login,
        name: entry.repository.name,
        nameWithOwner: entry.repository.nameWithOwner,
        branch: entry.repository.defaultBranchRef.name,
        isPrivate: entry.repository.isPrivate,
        isFork: entry.repository.isFork,
        totalCommits: entry.contributions.totalCount,
      });
    }
  }

  return [...byName.values()];
}

/**
 * Enumerate repositories the token can read directly (owned, collaborator,
 * or via org membership), filtered to ones pushed within the window.
 * Covers private repos that contributionsCollection silently drops.
 * Only runs when username is not overridden (token owner == target user).
 */
async function getAccessibleRepos(gql, since) {
  const repos = [];
  let cursor = null;
  let hasNext = true;

  while (hasNext) {
    const result = await gql(
      `query($cursor: String) {
        viewer {
          repositories(
            first: 100,
            after: $cursor,
            affiliations: [OWNER, COLLABORATOR, ORGANIZATION_MEMBER],
            orderBy: { field: PUSHED_AT, direction: DESC }
          ) {
            pageInfo { hasNextPage endCursor }
            nodes {
              nameWithOwner
              name
              owner { login }
              defaultBranchRef { name }
              isPrivate
              isFork
              pushedAt
            }
          }
        }
      }`,
      { cursor }
    );

    const page = result.viewer.repositories;
    for (const repo of page.nodes) {
      if (!repo.defaultBranchRef) continue;
      if (!repo.pushedAt || new Date(repo.pushedAt) < since) {
        // Ordered by PUSHED_AT desc, so once we cross the boundary we can stop
        return repos;
      }
      repos.push({
        owner: repo.owner.login,
        name: repo.name,
        nameWithOwner: repo.nameWithOwner,
        branch: repo.defaultBranchRef.name,
        isPrivate: repo.isPrivate,
        isFork: repo.isFork,
        totalCommits: null,
      });
    }

    hasNext = page.pageInfo.hasNextPage;
    cursor = page.pageInfo.endCursor;
  }

  return repos;
}

/**
 * Merge two repo lists, deduping by nameWithOwner.
 */
function mergeRepoLists(a, b) {
  const seen = new Map();
  for (const r of a) seen.set(r.nameWithOwner, r);
  for (const r of b) if (!seen.has(r.nameWithOwner)) seen.set(r.nameWithOwner, r);
  return Array.from(seen.values());
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Check if a commit was authored by the given user.
 * Matches by node ID, login, noreply email, an email whose local part is the
 * login, or a git author name equal to the login.
 */
function isCommitByAuthor(commitAuthor, authorId, authorLogin) {
  if (!commitAuthor) return false;

  // Match by GitHub user node ID
  if (commitAuthor.user?.id === authorId) return true;

  // Match by GitHub login
  if (commitAuthor.user?.login === authorLogin) return true;

  const email = (commitAuthor.email || "").toLowerCase();
  const login = authorLogin.toLowerCase();

  // GitHub noreply email: {login}@ or {id}+{login}@users.noreply.github.com
  const noreplyPattern = new RegExp(`^(\\d+\\+)?${escapeRegExp(login)}@users\\.noreply\\.github\\.com$`);
  if (noreplyPattern.test(email)) return true;

  // Email whose local part is exactly the login (e.g. login@company.com).
  // A substring match here used to count anyone whose email merely
  // contained the login.
  if (email && email.split("@")[0] === login) return true;

  // Match by git author name (fallback for some bot/action commits)
  if (commitAuthor.name === authorLogin) return true;

  return false;
}

const COMMIT_PAGE_SIZES = [100, 50, 25, 10];

/**
 * Fetch commit additions/deletions for a single repo.
 * Fetches all commits (no server-side author filter) and filters client-side
 * to catch squash merges, web UI commits, and other edge cases.
 *
 * Asking for additions/deletions on 100 commits is heavy enough that GitHub
 * sometimes times out with a 502. When a page still fails after the client's
 * retries, the page is requested again in smaller sizes before giving up.
 *
 * Forks carry their upstream's whole history (one had 20,000+ commits in a
 * year, none by the user), so for forks GitHub filters by author instead.
 * Returns { commits, failed }.
 */
async function getRepoCommitStats(gql, owner, name, since, authorId, authorLogin, { isFork = false } = {}) {
  const commits = [];
  let hasNext = true;
  let cursor = null;
  let sizeIndex = 0;

  const query = `query($owner: String!, $name: String!, $since: GitTimestamp!, $first: Int!, $after: String, $author: CommitAuthor) {
    repository(owner: $owner, name: $name) {
      defaultBranchRef {
        target {
          ... on Commit {
            history(since: $since, first: $first, after: $after, author: $author) {
              nodes {
                oid
                additions
                deletions
                committedDate
                author {
                  user { login id }
                  email
                  name
                }
              }
              pageInfo {
                hasNextPage
                endCursor
              }
            }
          }
        }
      }
    }
  }`;

  while (hasNext) {
    let result;
    try {
      result = await gql(query, {
        owner,
        name,
        since: since.toISOString(),
        first: COMMIT_PAGE_SIZES[sizeIndex],
        after: cursor,
        author: isFork ? { id: authorId } : null,
      });
    } catch (err) {
      if (isTransientError(err) && sizeIndex < COMMIT_PAGE_SIZES.length - 1) {
        sizeIndex++;
        console.warn(`  ${owner}/${name}: retrying with pages of ${COMMIT_PAGE_SIZES[sizeIndex]} commits`);
        continue;
      }
      console.warn(`  Skipping ${owner}/${name}: ${shortError(err)}`);
      return { commits, failed: true };
    }

    const history = result.repository?.defaultBranchRef?.target?.history;
    if (!history) break;

    for (const node of history.nodes) {
      if (isCommitByAuthor(node.author, authorId, authorLogin)) {
        commits.push({
          oid: node.oid,
          additions: node.additions,
          deletions: node.deletions,
          date: node.committedDate,
        });
      }
    }

    hasNext = history.pageInfo.hasNextPage;
    cursor = history.pageInfo.endCursor;
  }

  return { commits, failed: false };
}

/**
 * Drop commits seen more than once. A fork carries its upstream's history,
 * so the same commit can come back from several repos.
 */
function dedupeCommits(commits) {
  const seen = new Set();
  const unique = [];
  for (const c of commits) {
    if (c.oid) {
      if (seen.has(c.oid)) continue;
      seen.add(c.oid);
    }
    unique.push(c);
  }
  return unique;
}

/**
 * Fetch merged PRs authored by the user and collect their additions/deletions.
 * This catches contributions from squash-merged PRs that may not appear as
 * commits authored by the user on the default branch.
 *
 * Search returns at most 1,000 results per query, so the range is searched a
 * month at a time. Returns { prs, failed }.
 */
async function getPullRequestStats(gql, login, since, now = new Date()) {
  const prs = [];
  let failed = false;

  const windows = splitIntoDayRanges(toDateKey(since), toDateKey(now));
  while (windows.length) {
    const window = windows.shift();
    const range = `${window.from}..${window.to}`;
    const searchQuery = `author:${login} type:pr is:merged merged:${range}`;
    let cursor = null;
    let hasNext = true;

    while (hasNext) {
      let result;
      try {
        result = await gql(
          `query($searchQuery: String!, $cursor: String) {
            search(query: $searchQuery, type: ISSUE, first: 100, after: $cursor) {
              issueCount
              nodes {
                ... on PullRequest {
                  additions
                  deletions
                  mergedAt
                  repository { nameWithOwner }
                }
              }
              pageInfo {
                hasNextPage
                endCursor
              }
            }
          }`,
          { searchQuery, cursor }
        );
      } catch (err) {
        console.warn(`  Skipping PR search for ${range}: ${shortError(err)}`);
        failed = true;
        break;
      }

      if (cursor === null && result.search.issueCount > 1000) {
        // Discard this page before splitting so a PR cannot appear twice.
        if (window.from < window.to) {
          const span = (Date.parse(window.to) - Date.parse(window.from)) / 86400000;
          const midpoint = shiftDateKey(window.from, Math.floor(span / 2));
          windows.unshift(
            { from: window.from, to: midpoint },
            { from: shiftDateKey(midpoint, 1), to: window.to }
          );
          break;
        }
        failed = true;
        console.warn(`  More than 1,000 merged PRs on ${window.from}; this day may be incomplete`);
      }

      for (const node of result.search.nodes) {
        if (node?.mergedAt) {
          prs.push({
            additions: node.additions,
            deletions: node.deletions,
            date: node.mergedAt,
            repo: node.repository?.nameWithOwner,
          });
        }
      }

      hasNext = result.search.pageInfo.hasNextPage;
      cursor = result.search.pageInfo.endCursor;
    }
  }

  return { prs, failed };
}

/**
 * Fetch the contribution calendar (green squares) which includes ALL
 * contributions across all branches, PRs, and repos.
 * Returns a Map<string, number> of date -> contribution count.
 */
async function getContributionCalendar(gql, login, from, to) {
  const { user } = await gql(
    `query($login: String!, $from: DateTime!, $to: DateTime!) {
      user(login: $login) {
        contributionsCollection(from: $from, to: $to) {
          contributionCalendar {
            weeks {
              contributionDays {
                date
                contributionCount
              }
            }
          }
        }
      }
    }`,
    { login, from: from.toISOString(), to: to.toISOString() }
  );

  const calendar = new Map();
  for (const week of user.contributionsCollection.contributionCalendar.weeks) {
    for (const day of week.contributionDays) {
      calendar.set(day.date, day.contributionCount);
    }
  }
  return calendar;
}

/**
 * True when the current streak runs all the way back to the oldest day
 * loaded, meaning older calendar data could extend it.
 */
function streakReachesCalendarStart(calendar, today) {
  if (!calendar.size) return false;
  const dates = [...calendar.keys()].sort();
  const end = today ?? dates.at(-1);
  // Match the displayed streak: today may be empty, but yesterday may not
  // also be empty. GitHub can pad the end of the week with future dates.
  const lastActive = calendar.get(end) > 0 ? end : shiftDateKey(end, -1);
  if (lastActive < dates[0]) return false;
  for (let day = lastActive; day >= dates[0]; day = shiftDateKey(day, -1)) {
    if (!(calendar.get(day) > 0)) return false;
  }
  return true;
}

/**
 * contributionsCollection only spans one year per query, so a streak longer
 * than a year would be cut off at ~365 days. While the streak still reaches
 * the oldest loaded day, fetch the year before it and merge it in.
 */
async function extendCalendarForStreak(gql, login, calendar, { stopAt, maxYears = 30, today } = {}) {
  for (let i = 0; i < maxYears && streakReachesCalendarStart(calendar, today); i++) {
    const earliest = [...calendar.keys()].sort()[0];
    const to = new Date(`${earliest}T00:00:00Z`);
    to.setUTCMilliseconds(-1);
    if (stopAt && to < stopAt) break;
    const from = new Date(to);
    from.setUTCFullYear(from.getUTCFullYear() - 1);
    from.setUTCMilliseconds(from.getUTCMilliseconds() + 1);

    const older = await getContributionCalendar(gql, login, from, to);
    let added = 0;
    for (const [date, count] of older) {
      if (!calendar.has(date)) {
        calendar.set(date, count);
        added++;
      }
    }
    if (added === 0) break;
  }
  return calendar;
}

/**
 * Merge PR stats with commit stats, avoiding double-counting.
 * For each day, take the maximum of commit-based and PR-based totals.
 * Days are keyed in `timeZone`; each entry carries its `day` key.
 */
function mergeCommitAndPRStats(commits, prStats, timeZone = "UTC") {
  const commitsByDate = new Map();
  for (const c of commits) {
    const dateKey = toDateKey(new Date(c.date), timeZone);
    if (!commitsByDate.has(dateKey)) {
      commitsByDate.set(dateKey, { additions: 0, deletions: 0, commits: 0 });
    }
    const entry = commitsByDate.get(dateKey);
    entry.additions += c.additions;
    entry.deletions += c.deletions;
    entry.commits += 1;
  }

  const prsByDate = new Map();
  for (const pr of prStats) {
    const dateKey = toDateKey(new Date(pr.date), timeZone);
    if (!prsByDate.has(dateKey)) {
      prsByDate.set(dateKey, { additions: 0, deletions: 0 });
    }
    const entry = prsByDate.get(dateKey);
    entry.additions += pr.additions;
    entry.deletions += pr.deletions;
  }

  const allDates = new Set([...commitsByDate.keys(), ...prsByDate.keys()]);
  const merged = [];

  for (const dateKey of allDates) {
    const commitData = commitsByDate.get(dateKey) || { additions: 0, deletions: 0, commits: 0 };
    const prData = prsByDate.get(dateKey) || { additions: 0, deletions: 0 };

    merged.push({
      day: dateKey,
      additions: Math.max(commitData.additions, prData.additions),
      deletions: Math.max(commitData.deletions, prData.deletions),
      commits: commitData.commits,
      date: `${dateKey}T12:00:00Z`,
    });
  }

  return merged;
}

/**
 * Work out whose activity to chart. A workflow's built-in GITHUB_TOKEN
 * authenticates as github-actions[bot], which has no user profile; in that
 * case fall back to the owner of the repository the workflow runs in.
 */
async function resolveTarget(gql, username, env = process.env) {
  if (!username) {
    const viewer = await getAuthenticatedUser(gql);
    if (!viewer.login.endsWith("[bot]")) {
      return { login: viewer.login, id: viewer.id, isViewer: true };
    }
    username = env.GITHUB_REPOSITORY_OWNER;
    if (!username) {
      throw new Error(
        `The token belongs to ${viewer.login}, which is not a user. Set the username input or use a personal access token.`
      );
    }
    console.log(`Token belongs to ${viewer.login}; charting repository owner @${username} instead`);
  }

  const { user } = await gql(
    `query($login: String!) { user(login: $login) { login id } }`,
    { login: username }
  );
  if (!user) {
    throw new Error(`Could not find a GitHub user named ${username}. Organizations are not supported.`);
  }
  return { login: user.login, id: user.id, isViewer: false };
}

// Calendar arithmetic avoids adding or losing a day across daylight-saving
// transitions. The returned instant merely needs to lie within the first day.
function chartStart(now, days, timeZone) {
  const first = shiftDateKey(toDateKey(now, timeZone), 1 - days);
  const noon = new Date(`${first}T12:00:00Z`);
  // East of UTC+12, noon UTC falls on the following local day.
  if (toDateKey(noon, timeZone) > first) noon.setUTCHours(0);
  return noon;
}

/**
 * Main entry: fetch all commit data for the user across contributed repos.
 */
async function fetchAllCommitData(token, username, days, { timeZone = "UTC", gql: injectedGql } = {}) {
  const gql = injectedGql || createClient(token);

  const { login, id, isViewer } = await resolveTarget(gql, username);

  console.log(`Fetching data for @${login} (last ${days} days, days in ${timeZone})`);

  const now = new Date();
  // Chart exactly `days` days, today included
  const since = chartStart(now, days, timeZone);

  // Also fetch a full year for yearly average calculation
  const yearAgo = new Date(now);
  yearAgo.setFullYear(yearAgo.getFullYear() - 1);

  // One extra day so the oldest charted day is complete in any time zone
  const firstKey = toDateKey(since, timeZone);
  const yearKey = toDateKey(yearAgo, timeZone);
  const oldest = firstKey < yearKey ? firstKey : yearKey;
  const fetchSince = new Date(`${shiftDateKey(oldest, -1)}T00:00:00Z`);

  // Fetch contribution calendar (for accurate streak counting)
  const calendar = await getContributionCalendar(gql, login, yearAgo, now);
  const { user: account } = await gql(
    `query($login: String!) { user(login: $login) { createdAt } }`,
    { login }
  );
  await extendCalendarForStreak(gql, login, calendar, {
    today: toDateKey(now, timeZone),
    stopAt: account && account.createdAt ? new Date(account.createdAt) : undefined,
  });
  console.log(`Contribution calendar: ${calendar.size} days loaded`);

  const contributed = await getContributedRepos(gql, login, fetchSince, now);
  console.log(`contributionsCollection found ${contributed.length} repos`);

  // contributionsCollection filters out "restricted" (usually private) contributions
  // even with a repo-scope token. When querying self, backfill by enumerating
  // every repo the token can read directly, then filter commits by author later.
  let repos = contributed;
  if (isViewer) {
    const accessible = await getAccessibleRepos(gql, fetchSince);
    console.log(`viewer.repositories added ${accessible.length} accessible repos`);
    repos = mergeRepoLists(contributed, accessible);
    console.log(`Merged repo list: ${repos.length} unique repos`);
  }

  // Fetch commit stats from each repo (client-side author filtering)
  const allCommits = [];
  const skippedRepos = [];
  for (const repo of repos) {
    const hint = repo.totalCommits != null ? ` (${repo.totalCommits} total)` : "";
    const forkNote = repo.isFork ? " [fork: your commits only]" : "";
    console.log(`  Fetching ${repo.nameWithOwner}${hint}${forkNote}...`);
    const { commits, failed } = await getRepoCommitStats(gql, repo.owner, repo.name, fetchSince, id, login, {
      isFork: repo.isFork,
    });
    if (failed) skippedRepos.push(repo.nameWithOwner);
    allCommits.push(...commits);
  }

  const uniqueCommits = dedupeCommits(allCommits);
  console.log(
    `Total commits fetched: ${uniqueCommits.length}` +
      (uniqueCommits.length < allCommits.length ? ` (${allCommits.length - uniqueCommits.length} duplicates from forks dropped)` : "")
  );

  // Fetch merged PR stats to capture squash-merged contributions
  console.log(`Fetching merged PRs for @${login}...`);
  const { prs: prStats, failed: prSearchFailed } = await getPullRequestStats(gql, login, fetchSince, now);
  console.log(`Total merged PRs fetched: ${prStats.length}`);

  // Merge commit and PR data, deduplicating by date
  const mergedData = mergeCommitAndPRStats(uniqueCommits, prStats, timeZone);
  console.log(`Total daily entries after merge: ${mergedData.length}`);

  return {
    login,
    commits: mergedData,
    since,
    now,
    yearAgo,
    calendar,
    warnings: { skippedRepos, prSearchFailed },
  };
}

module.exports = {
  fetchAllCommitData,
  chartStart,
  extendCalendarForStreak,
  streakReachesCalendarStart,
  withRetry,
  isTransientError,
  isCommitByAuthor,
  dedupeCommits,
  splitIntoWindows,
  splitIntoDayRanges,
  getRepoCommitStats,
  getPullRequestStats,
  resolveTarget,
  mergeCommitAndPRStats,
};
