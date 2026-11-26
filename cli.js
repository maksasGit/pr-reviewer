#!/usr/bin/env node
// Smoke test: node cli.js [--org=zendesk] [--team=butlers] [--top=15]
// Token: GH_TOKEN env var or `gh auth token`.
const { execSync } = require('node:child_process');
require('./config.js');
const RD = require('./lib.js');

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => a.replace(/^--/, '').split('=')).map(([k, v]) => [k, v ?? true]),
);
const config = { ...globalThis.REVIEW_CONFIG };
const org = args.org || config.org;
const team = args.team || config.team;
const top = Number(args.top || 15);

function getToken() {
  if (process.env.GH_TOKEN) return process.env.GH_TOKEN;
  return execSync('gh auth token', { encoding: 'utf8' }).trim();
}

function printSection(title, prs, incoming) {
  const now = Date.now();
  const { visible, excluded } = RD.applyFilters(
    prs, config, { hideBots: true, hideWip: true, hideStale: true }, now,
  );
  console.log(`\n== ${title}: ${visible.length} shown / ${prs.length} fetched ==`);
  console.log(`   excluded: ${JSON.stringify(excluded)}`);
  const rows = visible
    .map((pr) => ({ pr, parts: RD.scoreParts(pr, config, { incoming, now }) }))
    .map((r) => ({ ...r, total: Object.values(r.parts).reduce((a, b) => a + b, 0) }))
    .sort((a, b) => b.total - a.total)
    .slice(0, top);
  for (const { pr, parts, total } of rows) {
    console.log(
      `${String(total).padStart(4)}  ${RD.formatAge(pr, now).padStart(4)}  ${pr.repo.padEnd(34)} ${pr.author.padEnd(20)} ${pr.title.slice(0, 60)}`,
    );
    console.log(`        ${JSON.stringify(parts)}  approvers=[${pr.approvers.join(',')}]  ${pr.url}`);
  }
}

(async () => {
  const t0 = Date.now();
  const data = await RD.fetchDashboard({
    org, team, token: getToken(),
    onProgress: (m) => process.stderr.write(`\r${m.padEnd(70)}`),
  });
  process.stderr.write('\n');
  console.log(`Team ${org}/${team}: ${data.members.length} members (${data.members.join(', ')})`);
  printSection('Awaiting OUR review', data.incoming, true);
  printSection('OUR PRs awaiting review', data.mine, false);
  console.log(`\nDone in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
})().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
