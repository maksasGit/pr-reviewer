// Team-specific settings. Any team can copy this file and change org/team/weights.
// org/team can also be overridden via URL: index.html?org=zendesk&team=butlers
globalThis.REVIEW_CONFIG = {
  org: 'zendesk',
  team: 'butlers',

  // Score = label + age + size + ci + conflict (+ incoming bonus). Higher = review sooner.
  labelWeights: { hotfix: 100, p0: 100, p1: 50, 'blocks-release': 50, p2: 20 },
  agePointsPerHour: 1,
  ageCapHours: 72,
  // [maxLines, points] - first bucket where additions+deletions <= maxLines wins
  sizeBuckets: [[50, 15], [200, 10], [500, 0], [1000, -10], [Infinity, -20]],
  ci: { SUCCESS: 0, PENDING: -5, EXPECTED: -5, FAILURE: -30, ERROR: -30 },
  conflictPenalty: -20,
  incomingBonus: 10,

  // Titles starting with "Draft:", "[WIP]", "[DO NOT MERGE]" are treated as work in progress
  // (\b prevents matching words like "wipe" or "drafting")
  wipTitlePattern: '^\\s*\\[?\\s*(draft|wip|do not merge)\\b\\s*\\]?\\s*:?',
  staleDays: 30,
};
