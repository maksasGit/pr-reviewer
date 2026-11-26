// Review Dashboard core logic. Works in the browser (globalThis.ReviewDashboard)
// and in Node (module.exports). No dependencies.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.ReviewDashboard = api;
})(globalThis, function () {
  const GRAPHQL_URL = 'https://api.github.com/graphql';
  const REST_URL = 'https://api.github.com';
  const PAGE_SIZE = 20; // 100 with CI + mergeable gives 502 on GitHub
  const AUTHORS_PER_QUERY = 5; // search limits the number of OR operators
  const MAX_RETRIES = 3;
  const CONCURRENCY = 3;

  const PR_FIELDS = `
    title url createdAt isDraft additions deletions reviewDecision mergeable
    repository { nameWithOwner }
    author { login __typename }
    labels(first: 10) { nodes { name } }
    latestOpinionatedReviews(first: 20) { nodes { state author { login } } }
    commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
  `;

  const SEARCH_QUERY = `
    query($q: String!, $first: Int!, $after: String) {
      search(query: $q, type: ISSUE, first: $first, after: $after) {
        issueCount
        pageInfo { hasNextPage endCursor }
        nodes { ... on PullRequest { ${PR_FIELDS} } }
      }
    }
  `;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  class GitHubError extends Error {
    constructor(message, status) {
      super(message);
      this.name = 'GitHubError';
      this.status = status;
    }
  }

  // fetch with retry on 502/503/504 and network errors
  async function request(url, { token, method = 'GET', body } = {}) {
    let lastErr;
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      if (attempt > 0) await sleep(1000 * 2 ** (attempt - 1));
      let res;
      try {
        res = await fetch(url, {
          method,
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/vnd.github+json',
            ...(body ? { 'Content-Type': 'application/json' } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
        });
      } catch (e) {
        lastErr = new GitHubError(`Network error: ${e.message}`, 0);
        continue;
      }
      if ([502, 503, 504].includes(res.status)) {
        lastErr = new GitHubError(`GitHub returned ${res.status}`, res.status);
        continue;
      }
      if (res.status === 401) throw new GitHubError('Invalid or expired token (401)', 401);
      if (res.status === 403 || res.status === 429) {
        const text = await res.text();
        throw new GitHubError(`Forbidden / rate limited (${res.status}): ${text.slice(0, 300)}`, res.status);
      }
      if (!res.ok) {
        const text = await res.text();
        throw new GitHubError(`GitHub ${res.status}: ${text.slice(0, 300)}`, res.status);
      }
      return res.json();
    }
    throw lastErr;
  }

  async function graphql(query, variables, token) {
    const json = await request(GRAPHQL_URL, { token, method: 'POST', body: { query, variables } });
    if (json.errors && !json.data) {
      throw new GitHubError(`GraphQL: ${json.errors.map((e) => e.message).join('; ')}`, 200);
    }
    return json.data; // partial errors (e.g. one inaccessible repo) are tolerated
  }

  // Search PRs page by page (20 per page). Returns normalized PRs.
  async function searchPRs(q, token, { onPage } = {}) {
    const out = [];
    let after = null;
    for (;;) {
      const data = await graphql(SEARCH_QUERY, { q, first: PAGE_SIZE, after }, token);
      const search = data.search;
      for (const node of search.nodes) {
        if (node && node.url) out.push(normalize(node));
      }
      if (onPage) onPage(out.length, search.issueCount);
      if (!search.pageInfo.hasNextPage) break;
      after = search.pageInfo.endCursor;
    }
    return out;
  }

  async function fetchTeamMembers(org, team, token) {
    const members = [];
    for (let page = 1; ; page++) {
      const url = `${REST_URL}/orgs/${encodeURIComponent(org)}/teams/${encodeURIComponent(team)}/members?per_page=100&page=${page}`;
      const batch = await request(url, { token });
      members.push(...batch.map((m) => m.login));
      if (batch.length < 100) break;
    }
    return members;
  }

  function normalize(node) {
    const rollup = node.commits?.nodes?.[0]?.commit?.statusCheckRollup;
    return {
      title: node.title,
      url: node.url,
      repo: node.repository?.nameWithOwner ?? '',
      author: node.author?.login ?? 'ghost',
      isBot: node.author?.__typename === 'Bot',
      createdAt: node.createdAt,
      isDraft: !!node.isDraft,
      additions: node.additions ?? 0,
      deletions: node.deletions ?? 0,
      reviewDecision: node.reviewDecision ?? null,
      mergeable: node.mergeable ?? 'UNKNOWN',
      labels: (node.labels?.nodes ?? []).map((l) => l.name),
      // latest opinionated review per reviewer; keep those who approved
      approvers: (node.latestOpinionatedReviews?.nodes ?? [])
        .filter((r) => r.state === 'APPROVED' && r.author)
        .map((r) => r.author.login),
      ci: rollup?.state ?? null,
    };
  }

  const chunk = (arr, n) => {
    const res = [];
    for (let i = 0; i < arr.length; i += n) res.push(arr.slice(i, i + n));
    return res;
  };

  // Run async tasks with limited concurrency
  async function pool(tasks, limit) {
    const results = new Array(tasks.length);
    let next = 0;
    async function worker() {
      while (next < tasks.length) {
        const i = next++;
        results[i] = await tasks[i]();
      }
    }
    await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
    return results;
  }

  function baseQuery(org) {
    return `is:pr is:open draft:false archived:false org:${org}`;
  }

  // Fetches both sections. Filtering/scoring is done separately (applyFilters / score).
  // onProgress(message) is optional.
  async function fetchDashboard({ org, team, token, onProgress = () => {} }) {
    onProgress(`Loading ${org}/${team} members...`);
    const members = await fetchTeamMembers(org, team, token);
    const memberSet = new Set(members.map((m) => m.toLowerCase()));
    const base = baseQuery(org);

    const incomingTask = async () => {
      const prs = await searchPRs(`${base} team-review-requested:${org}/${team}`, token, {
        onPage: (n, total) => onProgress(`Awaiting our review: ${n}/${total}`),
      });
      // client-side exclusion of our own authors (query length limits)
      return prs.filter((p) => !memberSet.has(p.author.toLowerCase()));
    };

    const authorChunks = chunk(members, AUTHORS_PER_QUERY);
    const mineTasks = authorChunks.map((authors, i) => async () => {
      const q = `${base} ${authors.map((a) => `author:${a}`).join(' ')}`;
      const prs = await searchPRs(q, token, {
        onPage: (n, total) => onProgress(`Our PRs (group ${i + 1}/${authorChunks.length}): ${n}/${total}`),
      });
      // keep only PRs of our members, in case the search treated qualifiers loosely
      return prs.filter((p) => memberSet.has(p.author.toLowerCase()));
    });

    const [incoming, ...mineGroups] = await pool([incomingTask, ...mineTasks], CONCURRENCY);

    const seen = new Set();
    const mine = [];
    for (const pr of mineGroups.flat()) {
      if (seen.has(pr.url)) continue;
      seen.add(pr.url);
      mine.push(pr);
    }
    return { members, incoming, mine, fetchedAt: new Date().toISOString() };
  }

  // ---- classification ----
  function isAwaitingReview(pr) {
    return pr.reviewDecision !== 'APPROVED' && pr.reviewDecision !== 'CHANGES_REQUESTED';
  }

  function isWip(pr, config) {
    return new RegExp(config.wipTitlePattern, 'i').test(pr.title);
  }

  function ageHours(pr, now = Date.now()) {
    return Math.max(0, (now - new Date(pr.createdAt).getTime()) / 3600000);
  }

  // ---- score ----
  function scoreParts(pr, config, { incoming = false, now = Date.now() } = {}) {
    const label = Math.max(
      0,
      ...pr.labels.map((l) => config.labelWeights[l.toLowerCase()] ?? 0),
    );
    const age = Math.min(ageHours(pr, now), config.ageCapHours) * config.agePointsPerHour;
    const lines = pr.additions + pr.deletions;
    const size = (config.sizeBuckets.find(([max]) => lines <= max) ?? [0, 0])[1];
    const ci = pr.ci ? config.ci[pr.ci] ?? 0 : 0;
    const conflict = pr.mergeable === 'CONFLICTING' ? config.conflictPenalty : 0;
    const incomingBonus = incoming ? config.incomingBonus : 0;
    return { label, age: Math.round(age), size, ci, conflict, incoming: incomingBonus };
  }

  function score(pr, config, opts) {
    const p = scoreParts(pr, config, opts);
    return p.label + p.age + p.size + p.ci + p.conflict + p.incoming;
  }

  // Filters + counters of what was excluded.
  // opts: { hideBots, hideWip, hideStale, showReviewed, repos: string[], authors: string[], text }
  // showReviewed = keep APPROVED / CHANGES_REQUESTED PRs (default: they are excluded and counted)
  // Empty repos/authors = no filtering by that field.
  function applyFilters(prs, config, opts = {}, now = Date.now()) {
    const excluded = { approved: 0, changesRequested: 0, wip: 0, bots: 0, stale: 0 };
    const text = (opts.text ?? '').trim().toLowerCase();
    const repos = new Set(opts.repos ?? []);
    const authors = new Set((opts.authors ?? []).map((a) => a.toLowerCase()));
    const visible = [];
    for (const pr of prs) {
      if (!opts.showReviewed) {
        if (pr.reviewDecision === 'APPROVED') { excluded.approved++; continue; }
        if (pr.reviewDecision === 'CHANGES_REQUESTED') { excluded.changesRequested++; continue; }
      }
      if (opts.hideBots && pr.isBot) { excluded.bots++; continue; }
      if (opts.hideWip && isWip(pr, config)) { excluded.wip++; continue; }
      if (opts.hideStale && ageHours(pr, now) > config.staleDays * 24) { excluded.stale++; continue; }
      if (repos.size && !repos.has(pr.repo)) continue;
      if (authors.size && !authors.has(pr.author.toLowerCase())) continue;
      if (text && !`${pr.title} ${pr.author} ${pr.repo}`.toLowerCase().includes(text)) continue;
      visible.push(pr);
    }
    return { visible, excluded };
  }

  function formatAge(pr, now = Date.now()) {
    const h = ageHours(pr, now);
    if (h < 1) return `${Math.round(h * 60)}m`;
    if (h < 48) return `${Math.floor(h)}h`;
    return `${Math.floor(h / 24)}d`;
  }

  return {
    request, graphql, searchPRs, fetchTeamMembers, normalize, fetchDashboard,
    isAwaitingReview, isWip, ageHours, scoreParts, score, applyFilters, formatAge,
    baseQuery, chunk,
  };
});
