// Only reuse native tests. Checkout, install, pack, platform probes, typecheck,
// audit and the release workflow's exact-SHA checks are independent of this hint.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export function fingerprint({ tree, parents, matrix, image, version, os, arch, node, npm, installed }) {
  if (!/^[a-f0-9]{40}$/.test(tree) || parents.length !== 2 || !parents.every(p => /^[a-f0-9]{40}$/.test(p)) ||
      ![image, version, os, arch, node, npm, installed].every(s => typeof s === 'string' && s.trim()) ||
      !matrix?.os || !matrix.suite || !matrix.shardName) throw new Error('Incomplete environment');
  return createHash('sha256').update(JSON.stringify([tree, parents, Object.entries(matrix).sort(),
    image, version, os, arch, node, npm, installed])).digest('hex');
}

export function findProof({ repo, sha, parents: [base, head], key, api, now = Date.now() }) {
  const prs = api(`commits/${sha}/pulls`);
  if (prs.length !== 1) return;
  const [pr] = prs;
  if (!pr.merged_at || pr.merge_commit_sha !== sha || pr.base?.repo?.full_name !== repo || pr.base.ref !== 'main' ||
      pr.head?.repo?.full_name !== repo || pr.head.ref !== 'dev' || pr.head.sha !== head || !Number.isSafeInteger(pr.number)) return;
  const runs = api(`actions/workflows/validate.yml/runs?event=pull_request&head_sha=${head}&per_page=2`);
  if (runs.total_count !== 1 || runs.workflow_runs.length !== 1) return;
  const [run] = runs.workflow_runs;
  const age = now - Date.parse(run.created_at);
  if (run.repository?.full_name !== repo || run.head_repository?.full_name !== repo ||
      run.path !== '.github/workflows/validate.yml' || run.event !== 'pull_request' || run.head_branch !== 'dev' ||
      run.head_sha !== head || run.status !== 'completed' || run.conclusion !== 'success' ||
      !Number.isSafeInteger(run.id) || run.id < 1 || run.run_attempt !== 1 || !(age >= 0 && age < 6 * 3600000) ||
      !(Date.parse(run.updated_at) <= Date.parse(pr.merged_at))) return;
  // Match metadata only: never download, extract or execute PR artifacts. The key
  // includes both ordered parents, not a mutable PR base ref or the head tree.
  const name = `checked-${pr.number}-${base}-${key}`;
  const result = api(`actions/runs/${run.id}/artifacts?name=${name}`);
  if (result.total_count !== 1 || result.artifacts.length !== 1) return;
  const [a] = result.artifacts;
  if (a.name === name && a.expired === false && a.workflow_run?.id === run.id && a.workflow_run.head_sha === head)
    return `${run.id}:${run.run_attempt}`;
}

function main(env) {
  const output = (key, value) => appendFileSync(env.GITHUB_OUTPUT, `${key}=${value}\n`);
  const exec = (command, args) => execFileSync(command, args, { encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const sha = exec('git', ['rev-parse', 'HEAD']);
  // Shallow checkout hides parents in git log; read the actual commit header.
  const header = exec('git', ['cat-file', 'commit', 'HEAD']).split('\n\n')[0];
  const tree = /^tree (\w+)$/m.exec(header)?.[1];
  const parents = [...header.matchAll(/^parent (\w+)$/gm)].map(match => match[1]);
  if (sha !== env.GITHUB_SHA) return;
  const key = fingerprint({ tree, parents, matrix: JSON.parse(env.SHARD), image: env.ImageOS, version: env.ImageVersion,
    os: env.RUNNER_OS, arch: env.RUNNER_ARCH, node: process.version,
    npm: exec(process.platform === 'win32' ? 'cmd.exe' : 'npm', process.platform === 'win32' ? ['/d', '/c', 'npm --version'] : ['--version']),
    installed: readFileSync('node_modules/.package-lock.json', 'utf8') });
  const repo = env.GITHUB_REPOSITORY;
  if (env.GITHUB_EVENT_NAME === 'pull_request') {
    const pr = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8')).pull_request;
    if (pr.head.repo.full_name === repo && pr.head.ref === 'dev' && pr.base.ref === 'main' &&
        pr.base.sha === parents[0] && pr.head.sha === parents[1] && env.GITHUB_RUN_ATTEMPT === '1')
      output('receipt', `checked-${pr.number}-${parents[0]}-${key}`);
  } else if (env.GITHUB_EVENT_NAME === 'push' && env.GITHUB_REF === 'refs/heads/main') {
    const proof = findProof({ repo, sha, parents, key, api: path => JSON.parse(exec('gh', ['api', `repos/${repo}/${path}`])) });
    if (proof) {
      console.log(`Reusing successful PR Validate ${proof}, environment ${key}.`);
      output('reuse', 'true');
    } else console.log('No equivalent PR shard; running native tests.');
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main(process.env); } catch { console.log('Incomplete validation evidence; running native tests.'); }
}
