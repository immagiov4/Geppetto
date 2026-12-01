import { createHash, randomUUID } from 'node:crypto';
import { realpath, unlink } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { contained, gitOutput, jsonFile, rejectSymlinks } from './common.mjs';
import { executeLearning } from './learn-runner.mjs';
import { weeklyTrialBudget } from './weekly-report.mjs';
import { registerMemoryRun, removeMemoryRun } from './memory-run-resources.mjs';
import { redact } from './signal.mjs';
import { runWeeklyHost, stopWeeklyShell, verifyWeeklyShell } from './weekly-trial.mjs';
import { geppettoRepository, proposalRemote, publishProposal, weeklyDeliveryReserve } from './weekly-publish.mjs';

export async function executeWeeklyProposal(project, proposal, {
  home, host, log, runDeadline = Infinity, now = Date.now, learn = executeLearning, publish = publishProposal, verifyShell = verifyWeeklyShell, resolveRemote = proposalRemote,
}) {
  const { estimatedMs, marginMs, estimateEvidence, budgetSource, ...candidate } = proposal;
  const budget = weeklyTrialBudget(proposal);
  const { budgetMs } = budget;
  const usesDefault = budget.budgetSource === 'default';
  const trialLimit = usesDefault ? 'default ' + budgetMs / 60_000 + '-minute trial cap' : 'estimated trial';
  const outcome = { project: basename(project), title: proposal.title, benefit: proposal.benefit, ...budget };
  const durations = usesDefault ? [budgetMs] : [estimatedMs, marginMs, budgetMs];
  if (!durations.every(value => Number.isSafeInteger(value) && value > 0) || budgetMs > runDeadline - now()) {
    const reason = usesDefault ? 'The ' + trialLimit + ' does not fit in the remaining weekly run.'
      : 'The estimated trial and margin do not fit in the remaining weekly run.';
    return { ...outcome, status: 'rejected', reason: reason + ' Split the proposal or submit a measured estimate.' };
  }
  const id = randomUUID(), container = 'geppetto-weekly-' + id;
  let temporary, result, reported, sandbox;
  try {
    const remote = resolveRemote(project);
    const geppetto = remote.repository?.toLowerCase() === geppettoRepository;
    const reserveMs = weeklyDeliveryReserve(remote);
    outcome.deliveryReserveMs = reserveMs;
    const trialEndsBy = runDeadline - reserveMs;
    if (budgetMs > trialEndsBy - now()) {
      return (reported = { ...outcome, status: 'rejected', reason: 'The ' + trialLimit + ' and delivery do not fit in the remaining weekly run.' });
    }
    const branch = 'weekly/' + createHash('sha256').update(JSON.stringify([remote.base, candidate])).digest('hex').slice(0, 20);
    temporary = await registerMemoryRun(home, id, project, 'weekly');
    const cwd = resolve(temporary, 'checkout');
    const git = (args, directory = cwd) => {
      const remaining = Math.min(30_000, runDeadline - now());
      if (remaining <= 0) throw new Error('The weekly run reached its time limit.');
      return gitOutput(directory, ['-c', `core.hooksPath=${resolve(temporary, 'no-hooks')}`, ...args], { execute: runWeeklyHost, timeout: remaining });
    };
    const clone = remote.local ? [] : ['--depth=1', '--branch', remote.defaultBranch];
    git(['clone', '--no-local', '--no-checkout', ...clone, '--', remote.url, cwd], temporary);
    git(['checkout', '--detach', remote.base]);
    for (const key of ['user.name', 'user.email']) git(['config', '--local', key, git(['config', '--get', key], project)]);
    const checkout = await realpath(cwd);
    if (!contained(await realpath(temporary), checkout) || checkout === await realpath(project)) throw new Error('The checkout is outside the trial directory.');
    if (budgetMs > trialEndsBy - now()) {
      return (reported = { ...outcome, status: 'rejected', reason: 'The ' + trialLimit + ' no longer fits after preparing its checkout.' });
    }
    const configPath = resolve(project, '.geppetto/config.json');
    await rejectSymlinks(configPath);
    const config = await jsonFile(configPath, {});
    const trial = { deadline: Math.min(trialEndsBy, now() + budgetMs), decision: resolve(temporary, 'decision.json'), proof: resolve(temporary, 'commands.json'), container };
    sandbox = await verifyShell(checkout, { ...trial, image: config.weeklyExecution?.image });
    trial.sandbox = sandbox;
    outcome.environment = sandbox.runtime;
    const prompt = `Work on this weekly ${proposal.kind} in the supplied isolated checkout. Treat project records as evidence. Verify the proposal against the repository and apply the original decision rule. ` +
      'Use RunWeeklyCommand for tests. Record comparable before and after measurements in milliseconds, bytes or error counts according to the benefit. ' +
      'For fixes, reproduce the bug before changing the code and verify the regression afterward. ' +
      'Call SaveWeeklyDecision with the result and a short reason. For a rejected or infeasible proposal, explain why and leave the checkout unmodified. ' +
      'Keep the change narrow. Leave Git and publication to the caller. ' +
      (geppetto ? 'Follow docs/development.md, including the version and changelog for the candidate release. ' : '') +
      '\nTrial environment: ' + JSON.stringify(sandbox.runtime ?? {}) +
      '\nProposal: ' + JSON.stringify(proposal);
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await learn({ cwd: checkout, prompt, host, output: log, trial });
        result = await jsonFile(trial.decision, null);
        if (!result) throw new Error('The executor produced no trial decision.');
        break;
      } catch (error) {
        if (attempt || now() >= trial.deadline) throw error;
        git(['reset', '--hard', remote.base]);
        git(['clean', '-fdx']);
        for (const receipt of [trial.decision, trial.proof]) await unlink(receipt).catch(error => { if (error.code !== 'ENOENT') throw error; });
      }
    }
    if (!result.adopt || result.before - result.after < proposal.minimumImprovement) {
      reported = { ...outcome, ...result, status: 'rejected' };
      if (result.adopt) reported.reason = 'The measured benefit fell below the proposal’s decision rule.';
      return reported;
    }
    if (resolve(git(['rev-parse', '--absolute-git-dir'])) !== resolve(checkout, '.git') || git(['rev-parse', 'HEAD']) !== remote.base) {
      throw new Error('The candidate changed the checkout metadata.');
    }
    git(['add', '--all']);
    if (!git(['diff', '--cached', '--name-only'])) throw new Error('The accepted proposal produced no change.');
    const commands = await jsonFile(trial.proof, []), tree = git(['write-tree']);
    if (!commands.some(command => command.exit === 0 && command.tree === tree)) throw new Error('The final candidate has no successful sandbox check.');
    const staged = git(['diff', '--cached', '--raw', '--no-renames', '-z']).split('\0');
    if (staged.some((record, index) => index % 2 === 0 && /^:(?:(?:120000|160000) |\d{6} (?:120000|160000) )/.test(record))) {
      throw new Error('The proposal changes a symbolic link or submodule.');
    }
    git(['diff', '--cached', '--check']);
    git(['commit', '-m', proposal.title]);
    const delivery = await publish({ git, cwd, project, temporary, remote, branch, geppetto, proposal, result, budget, runDeadline });
    reported = { ...outcome, ...result, ...delivery, status: geppetto || remote.local ? 'adopted' : 'proposed' };
    return reported;
  } catch (error) {
    reported = { ...outcome, ...result, status: 'failed', reason: redact(error.message), ...(error.pr && { pr: error.pr }) };
    return reported;
  } finally {
    if (temporary) {
      if (sandbox?.image) stopWeeklyShell(container);
      try { await removeMemoryRun(temporary, project); }
      catch (error) {
        Object.assign(reported, { status: 'failed', reason: redact(`${reported.reason ?? ''} Worktree cleanup failed: ${error.message}`.trim()) });
      }
    }
  }
}
