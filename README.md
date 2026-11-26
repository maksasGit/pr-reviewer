# Review Dashboard

A static page that shows open PRs across a whole GitHub org that need review, how long they have been waiting, and an internal priority score. No backend, no build step: the browser talks to the GitHub API with your own token.

Two sections:

1. **Awaiting our review**: PRs from other teams where `team-review-requested:<org>/<team>` is set. PRs authored by team members are removed on the client.
2. **Our PRs awaiting review**: PRs authored by team members (taken from the team's member list), still waiting for a review.

Only open, non-draft, non-archived PRs are fetched. PRs that are `APPROVED` or `CHANGES_REQUESTED` are always excluded (and counted).

## Run locally

```bash
cd review-dashboard
python3 serve.py        # open http://localhost:8000 (no-cache static server)
```

Paste a token on first load. It is stored in `localStorage` of this browser only and sent only to `api.github.com`.

Smoke test in the terminal (token from `GH_TOKEN` or `gh auth token`):

```bash
node cli.js                       # top 15 per section
node cli.js --top=30
node cli.js --org=zendesk --team=butlers
```

## Token

- Classic PAT with scopes `repo` and `read:org`.
- For private repos, authorize the token for SAML SSO (GitHub > Settings > Tokens > Configure SSO).
- Quick option: `gh auth token`, then paste the output.

## Use it for another team

Either edit `config.js` or pass URL parameters:

```
http://localhost:8000/?org=zendesk&team=<your-team-slug>
```

`team` is the team slug (as in `github.com/orgs/<org>/teams/<slug>`). Your token user must be able to read the team's members.

## Score

`score = label + age + size + ci + conflict + incoming` (higher = review sooner). Hover the score to see the breakdown. All weights live in `config.js`.

| Component | Rule |
|---|---|
| label | max of matched labels: `hotfix`, `p0` = 100; `p1`, `blocks-release` = 50; `p2` = 20 |
| age | +1 per hour since the PR was opened, capped at 72 |
| size | additions+deletions: <=50 +15, <=200 +10, <=500 0, <=1000 -10, more -20 |
| ci | SUCCESS 0, PENDING/EXPECTED -5, FAILURE/ERROR -30 |
| conflict | `mergeable == CONFLICTING`: -20 |
| incoming | PR from another team waiting on us: +10 |

## UI filters

Hide bots, hide WIP titles (`Draft:`, `[WIP]`, `[DO NOT MERGE]`), hide stale PRs (older than `staleDays`, default 30), filter by repo, free text search. Counters of excluded PRs are shown above each table. Column headers are sortable.

## Files

- `index.html`: UI (DOM + `textContent`, no `innerHTML` with data)
- `lib.js`: API calls with retry, search pagination, normalize, filters, score. Works in browser and Node.
- `config.js`: org, team, weights, stale days, WIP pattern
- `cli.js`: Node smoke test

## Known limitations

- `team-review-requested` finds only PRs where the team was requested explicitly (usually via CODEOWNERS). PRs in repos without `@<org>/<team>` in CODEOWNERS may be missing.
- GraphQL search with CI and mergeable fields returns 502 on large pages, so the page size is 20 with retries on 502/503/504. A full load takes roughly 30 seconds.
- `mergeable` can be `UNKNOWN` right after a push; it is treated as no conflict.
- GitHub search returns at most 1000 results per query.
