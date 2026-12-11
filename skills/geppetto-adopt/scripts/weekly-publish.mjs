import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { atomicJson, gitOutput, jsonFile, rejectSymlinks } from './common.mjs';
import { projectDataPath } from './project-records.mjs';
import { learningCommand } from './learn-runner.mjs';
import { weeklyTrialBudget } from './weekly-report.mjs';
import { runWeeklyHost } from './weekly-trial.mjs';
import { upgradeEnabled } from './weekly-upgrade.mjs';
import { installTimeout, installWeeklyRelease } from './weekly-release.mjs';

export const geppettoRepository = 'immagiov4/geppetto';
const ciBudgetMs = 30 * 60_000;
const reviewBudgetMs = 15 * 60_000;
const deliveryCommandBudgetMs = 30_000;
const pollMs = 15_000;
const sha = '[a-f0-9]{40}';
const githubRepo = /^(?:https:\/\/github\.com\/|git@github\.com:)([\w.-]+\/[\w.-]+?)(?:\.git)?$/i;

export function weeklyDeliveryReserve(remote) {
  if (remote.local) return 4 * deliveryCommandBudgetMs;
  if (remote.repository.toLowerCase() !== geppettoRepository) return 6 * deliveryCommandBudgetMs;
  // Three targets can each need a marketplace refresh, plugin update, version check and installation.
  return reviewBudgetMs + ciBudgetMs + 12 * installTimeout + 20 * deliveryCommandBudgetMs;
}

function timeLeft(deadline, limit) {
  const remaining = Math.min(deadline - Date.now(), limit);
  if (remaining <= 0) throw new Error('The weekly run reached its time limit during delivery.');
  return remaining;
}

export function proposalRemote(project, deadline = Infinity) {
  const git = args => gitOutput(project, args, { execute: runWeeklyHost, timeout: timeLeft(deadline, 15_000), detail: false });
  if (!git(['remote']).split(/\r?\n/).includes('origin')) {
    return { local: true, base: git(['rev-parse', '--verify', 'HEAD^{commit}']), url: project };
  }
  const remote = git(['remote', 'get-url', 'origin']);
  const repository = githubRepo.exec(remote)?.[1];
  if (!repository || git(['remote', 'get-url', '--push', 'origin']) !== remote) {
    throw new Error('The project has no matching GitHub fetch and push remote.');
  }
  const value = git(['ls-remote', '--symref', 'origin', 'HEAD']);
  const defaultBranch = /^ref: refs\/heads\/([^\s]+)\s+HEAD$/m.exec(value)?.[1];
  const base = new RegExp(`^(${sha})\\s+HEAD$`, 'm').exec(value)?.[1];
  if (!defaultBranch || !base) throw new Error('The GitHub default branch could not be resolved.');
  return { repository, defaultBranch, base, url: remote };
}

export function deliveryCommand(program, args, cwd, timeout = deliveryCommandBudgetMs) {
  const result = runWeeklyHost(program, args, { cwd, timeout, maxBuffer: 8 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(`${program} ${args.slice(0, 2).join(' ')} failed: ${result.stderr?.trim() || result.error?.code || result.signal || result.status}`);
  return result.stdout.trim();
}

/** The proposal, fixed before the trial, is the authoritative brief. The trial's own decision, reason and measurements stay out: they are the implementer's claims. */
export const reviewContract = proposal => JSON.stringify(proposal, null, 2);

async function reviewCandidate({ temporary, git, cwd, remote, proposal, runDeadline }) {
  const base = remote.base, head = git(['rev-parse', 'HEAD']);
  const review = resolve(temporary, 'review');
  for (const [side, rev] of [['before', base], ['after', head]]) {
    const archive = resolve(temporary, side + '.tar'), directory = resolve(review, side);
    await mkdir(directory, { recursive: true });
    git(['archive', '--format=tar', `--output=${archive}`, rev]);
    deliveryCommand('tar', ['-xf', archive, '-C', directory], cwd);
  }
  const changed = git(['diff', '--name-only', '--no-renames', '-z', base, head]).split('\0').filter(Boolean);
  git(['diff', '--binary', '--no-ext-diff', `--output=${resolve(review, 'diff.patch')}`, base, head]);
  await writeFile(resolve(review, 'contract.md'), reviewContract(proposal));
  await atomicJson(resolve(review, 'manifest.json'), { base, head, changed_files: changed });
  const evidence = resolve(temporary, 'review-output');
  const runner = fileURLToPath(new URL('../../code-review/scripts/run_review.py', import.meta.url));
  const command = learningCommand('codex');
  if (!command) throw new Error('The review requires an available Codex CLI.');
  const codex = !command.prefix.length ? command.executable : process.platform === 'win32'
    ? resolve(command.prefix[0], '../../../../../codex.cmd') : 'codex';
  deliveryCommand('python', [runner, '--case', review, '--output', evidence, '--codex', codex,
    '--strategy', 'lenses', '--profile', 'standard', '--effort', 'medium', '--verify-effort', 'high',
    '--model', 'gpt-6.2-sol', '--timeout-seconds', String(timeLeft(runDeadline, reviewBudgetMs) / 1000)], cwd, timeLeft(runDeadline, reviewBudgetMs));
  const report = await jsonFile(resolve(evidence, 'findings.json'), null);
  if (!Array.isArray(report?.findings) || report.findings.length) throw new Error('The independent review did not clear the candidate.');
}

async function waitForChecks(gh, pr, head, runDeadline) {
  const deadline = Math.min(runDeadline, Date.now() + ciBudgetMs);
  while (Date.now() < deadline) {
    const snapshot = JSON.parse(gh(['pr', 'view', pr, '--json', 'headRefOid,statusCheckRollup']));
    if (snapshot.headRefOid !== head) throw new Error('The pull request head changed after review.');
    const rows = snapshot.statusCheckRollup;
    if (rows.some(row => ['FAILURE', 'CANCELLED', 'TIMED_OUT', 'ACTION_REQUIRED', 'ERROR', 'STARTUP_FAILURE'].includes(row.conclusion ?? row.state))) {
      throw new Error('The candidate did not pass GitHub checks.');
    }
    const [workflow] = JSON.parse(gh(['run', 'list', '--workflow', 'package-ci.yml', '--event', 'pull_request', '--commit', head,
      '--limit', '1', '--json', 'status,conclusion']));
    if (workflow?.status === 'completed' && workflow.conclusion !== 'success') throw new Error('The package workflow failed.');
    if (workflow?.conclusion === 'success' && rows.length && rows.every(row => ['SUCCESS', 'SKIPPED', 'NEUTRAL'].includes(row.conclusion ?? row.state))) return;
    await wait(Math.max(0, Math.min(pollMs, deadline - Date.now())));
  }
  throw new Error('GitHub checks did not finish in the weekly delivery budget.');
}

export async function publishProposal(context) {
  const { git, cwd, temporary, remote, branch, geppetto, proposal, result, budget, runDeadline = Infinity } = context;
  if (remote.local) {
    const ref = 'refs/heads/' + branch;
    const refs = git(['for-each-ref', '--format=%(refname)', ref], remote.url).split('\n');
    if (refs.includes(ref)) {
      if (git(['rev-parse', ref + '^{tree}'], remote.url) !== git(['rev-parse', 'HEAD^{tree}']) ||
          git(['rev-parse', ref + '^'], remote.url) !== remote.base) {
        throw new Error('The existing local weekly branch has a different candidate.');
      }
    } else {
      const head = git(['rev-parse', 'HEAD']);
      git(['fetch', '--no-tags', '--no-write-fetch-head', '--', cwd, head], remote.url);
      git(['update-ref', ref, head, '0'.repeat(head.length)], remote.url);
    }
    return { branch };
  }
  const gh = args => deliveryCommand('gh', [...args, '--repo', remote.repository], cwd, timeLeft(runDeadline, deliveryCommandBudgetMs));
  let head = git(['rev-parse', 'HEAD']);
  const tree = git(['rev-parse', 'HEAD^{tree}']);
  const version = geppetto && (await jsonFile(resolve(cwd, 'package.json'))).version;
  if (geppetto) {
    const previous = JSON.parse(git(['show', 'HEAD^:package.json'])).version;
    if (!/^\d+\.\d+\.\d+$/.test(version) || version === previous) throw new Error('A Geppetto candidate must include a new release version.');
    await reviewCandidate(context);
  }
  const bodyFile = resolve(temporary, 'pull-request.md');
  const unit = { time: 'ms', space: 'bytes', errors: 'errors' }[proposal.benefit];
  await writeFile(bodyFile, `## Problem\n\n${proposal.evidence}\n\n## Approach\n\n${proposal.procedure}\n\n## Verification\n\n${proposal.decisionRule}\n\n${result.reason} (${result.before} to ${result.after} ${unit}).\n\n## Inspectability\n\nThe weekly job records the original decision rule, measurements and delivery outcome in the project report and machine receipt.\n`);
  let pr;
  try {
    const matches = JSON.parse(gh(['pr', 'list', '--head', branch, '--state', 'all', '--json', 'url,headRefOid,state,mergeCommit']));
    const current = matches[0];
    if (current?.state === 'CLOSED' || matches.length > 1) throw new Error('An existing weekly pull request owns this proposal.');
    const previousHead = current?.headRefOid || git(['ls-remote', '--heads', 'origin', `refs/heads/${branch}`]).split('\t')[0];
    if (previousHead && previousHead !== head) {
      git(['fetch', '--no-tags', 'origin', previousHead]);
      if (git(['rev-parse', `${previousHead}^{tree}`]) !== tree) throw new Error('The existing weekly branch has a different candidate.');
      head = previousHead;
    }
    if (current) {
      pr = current.url;
    } else {
      if (!previousHead) git(['push', 'origin', `${head}:refs/heads/${branch}`]);
      pr = gh(['pr', 'create', '--head', branch, '--base', remote.defaultBranch, '--title', proposal.title, '--body-file', bodyFile]);
    }
    if (!geppetto) return { pr };
    const pending = deliveryPath(context.project);
    await rejectSymlinks(pending);
    const checkpoint = { remote, head, tree, version, pr, proposal, result, budget };
    await atomicJson(pending, checkpoint, { mode: 0o600 });
    return await finishDelivery(cwd, git, checkpoint, pending, runDeadline);
  } catch (error) {
    if (pr) error.pr = pr;
    throw error;
  }
}

const deliveryPath = project => projectDataPath(project, 'weekly-metrics/pending-delivery.json');

async function finishDelivery(cwd, git, checkpoint, pending, runDeadline = Infinity) {
  const { remote, head, tree, pr, version, result } = checkpoint;
  const gh = args => deliveryCommand('gh', [...args, '--repo', remote.repository], cwd, timeLeft(runDeadline, deliveryCommandBudgetMs));
  const view = () => JSON.parse(gh(['pr', 'view', pr, '--json', 'headRefOid,mergeCommit,state']));
  let state = view();
  if (state.headRefOid !== head || state.state === 'CLOSED') throw new Error('The reviewed pull request changed or was closed.');
  if (state.state !== 'MERGED') {
    await waitForChecks(gh, pr, head, runDeadline);
    git(['fetch', '--no-tags', '--no-write-fetch-head', 'origin', head]);
    if (git(['rev-list', '--parents', '-1', head]) !== `${head} ${remote.base}` || git(['rev-parse', `${head}^{tree}`]) !== tree) {
      throw new Error('The reviewed candidate is not one commit on the checked base.');
    }
    const baseRef = `refs/heads/${remote.defaultBranch}`;
    // The compare-and-swap is server-side. The candidate is already a single squashed commit.
    git(['push', `--force-with-lease=${baseRef}:${remote.base}`, 'origin', `${head}:${baseRef}`]);
    state = view();
  }
  const merged = state.state === 'MERGED' && state.mergeCommit?.oid;
  if (!new RegExp(`^${sha}$`).test(merged ?? '')) throw new Error('GitHub has not reported the pull request as merged.');
  git(['fetch', '--no-tags', '--no-write-fetch-head', 'origin', merged]);
  if (git(['rev-parse', `${merged}^{tree}`]) !== tree) throw new Error('The merged tree differs from the checked candidate.');
  const tag = 'v' + version;
  const remoteTag = git(['ls-remote', '--tags', 'origin', 'refs/tags/' + tag]);
  if (remoteTag && !remoteTag.startsWith(merged + '\t')) throw new Error('The release tag already identifies a different revision.');
  if (!remoteTag) git(['push', 'origin', `${merged}:refs/tags/${tag}`]);
  const lookup = runWeeklyHost('gh', ['release', 'view', tag, '--repo', remote.repository, '--json', 'url'], { cwd });
  const release = lookup.status === 0 ? JSON.parse(lookup.stdout).url :
    gh(['release', 'create', tag, '--verify-tag', '--title', 'Geppetto ' + version, '--notes', result.reason]);
  await finishInstallation(pending, checkpoint, {
    cwd, version, merged, resolveRemote: project => proposalRemote(project, runDeadline),
    execute: (program, args, directory, timeout) => deliveryCommand(program, args, directory, timeLeft(runDeadline, timeout)),
  });
  return { pr, release };
}

/** Keep the release checkpoint until every opted-in copy has caught up. */
export async function finishInstallation(pending, checkpoint, options) {
  const previous = checkpoint.upgrades ?? [];
  const key = item => JSON.stringify([item.project, item.target]);
  const receipts = new Map(previous.map(item => [key(item), item]));
  const save = () => atomicJson(pending, { ...checkpoint, upgrades: [...receipts.values()] }, { mode: 0o600 });
  const upgrades = await installWeeklyRelease({
    ...options,
    record: async rows => {
      for (const row of rows) {
        const prior = receipts.get(key(row));
        if (row.acceptance === 'failed' && prior?.pr) row.pr = prior.pr;
        receipts.set(key(row), row);
      }
      await save();
    },
  });
  const seen = new Set(upgrades.map(key));
  for (const row of previous) {
    if (seen.has(key(row))) continue;
    const local = await jsonFile(resolve(row.project, '.geppetto/install.json'), {});
    if (!local.installations?.[row.target]?.plugin && await upgradeEnabled(row.project)) receipts.set(key(row), { ...row, acceptance: 'missing-installation', reason: undefined });
    else receipts.delete(key(row));
  }
  if (previous.length) await save();
  const waiting = [...receipts.values()].filter(item => !['installed', 'disabled'].includes(item.acceptance));
  if (waiting.length) throw new Error('Standalone project upgrades pending. See weekly-metrics/pending-delivery.json.');
  await unlink(pending);
}

export async function resumeWeeklyDelivery(project, runDeadline = Infinity) {
  const pending = deliveryPath(project);
  await rejectSymlinks(pending);
  const checkpoint = await jsonFile(pending, null);
  if (!checkpoint) return null;
  const { remote, proposal, result, pr, budget } = checkpoint;
  const outcome = { ...(budget ?? weeklyTrialBudget(proposal)), ...result, title: proposal.title, benefit: proposal.benefit, pr };
  try {
    const current = proposalRemote(project);
    if (current.repository?.toLowerCase() !== geppettoRepository || current.url !== remote.url || current.defaultBranch !== remote.defaultBranch) {
      throw new Error('The pending delivery belongs to another repository or default branch.');
    }
    const git = args => gitOutput(project, ['-c', `core.hooksPath=${resolve(pending, '../no-hooks')}`, ...args], { execute: runWeeklyHost, timeout: 30_000 });
    return { ...outcome, ...await finishDelivery(project, git, checkpoint, pending, runDeadline), status: 'adopted' };
  } catch (error) {
    return { ...outcome, status: 'failed', reason: error.message };
  }
}
