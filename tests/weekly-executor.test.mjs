import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { fixture, get, git, put } from './helpers.mjs';
import { executeWeeklyProposal } from '../skills/geppetto-adopt/scripts/weekly-executor.mjs';
import { resumeWeeklyDelivery, reviewContract } from '../skills/geppetto-adopt/scripts/weekly-publish.mjs';
import { saveWeeklyDecision, verifyWeeklyShell, weeklyShell, weeklyTree } from '../skills/geppetto-adopt/scripts/weekly-trial.mjs';

const proposal = { title: 'Reuse test setup', kind: 'experiment', benefit: 'time', minimumImprovement: 10, estimatedMs: 2000, marginMs: 20_000 };

for (const [after, checked, expected] of [[79, true, 'proposed'], [95, true, 'rejected'], [79, false, 'failed']]) test(`weekly executor records ${expected} from a clean isolated base (${checked ? 'candidate' : 'baseline'} checked)`, async t => {
  const home = fixture(t), project = fixture(t), remote = fixture(t);
  const checkedGit = (root, args) => {
    const result = git(root, args);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  checkedGit(project, ['init', '-b', 'main']);
  checkedGit(project, ['config', 'user.email', 'fixture@example.invalid']);
  checkedGit(project, ['config', 'user.name', 'Fixture']);
  put(project, 'script.txt', 'baseline');
  checkedGit(project, ['add', 'script.txt']);
  checkedGit(project, ['commit', '-m', 'base']);
  const base = checkedGit(project, ['rev-parse', 'HEAD']);
  checkedGit(remote, ['init', '--bare', '-b', 'main']);
  checkedGit(project, ['remote', 'add', 'origin', remote]);
  checkedGit(project, ['push', 'origin', 'main']);
  put(project, 'script.txt', 'unsaved edit in the main checkout');

  let attempts = 0, deliveries = 0;
  const outcome = await executeWeeklyProposal(project, proposal, {
    home, host: 'codex', now: () => 100_000, runDeadline: 100_000 + 24 * 60_000, verifyShell: () => ({}),
    resolveRemote: () => ({ repository: 'fixture/project', defaultBranch: 'main', base, url: remote }),
    learn: async ({ cwd, trial }) => {
      assert.equal(get(cwd, 'script.txt'), 'baseline');
      put(cwd, 'script.txt', 'candidate');
      if (++attempts === 1) throw new Error('recoverable fixture failure');
      const tree = checked ? weeklyTree(cwd, trial.proof + '.index') : checkedGit(cwd, ['rev-parse', 'HEAD^{tree}']);
      put(cwd, trial.proof, [{ exit: 0, tree }]);
      await saveWeeklyDecision(trial.decision, { adopt: true, reason: 'Paired runs kept the checks green.', before: 100, after });
    },
    publish: ({ cwd, git: readGit, geppetto }) => {
      deliveries++;
      assert.equal(geppetto, false);
      assert.equal(get(cwd, 'script.txt'), 'candidate');
      assert.equal(readGit(['rev-parse', 'HEAD^']), base);
      return { pr: 'https://github.com/fixture/project/pull/42' };
    },
  });
  assert.equal(attempts, 2);
  assert.equal(deliveries, expected === 'proposed' ? 1 : 0);
  assert.equal(outcome.status, expected, outcome.reason);
  assert.equal(get(project, 'script.txt'), 'unsaved edit in the main checkout');
  assert.deepEqual(await readdir(resolve(home, '.geppetto/worktrees')), []);
});

test('a project without origin and timing history adopts within the default cap on a local branch', async t => {
  const home = fixture(t), project = fixture(t);
  const check = args => {
    const result = git(project, args);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  check(['init', '-b', 'main']);
  check(['config', 'user.email', 'fixture@example.invalid']);
  check(['config', 'user.name', 'Fixture']);
  put(project, 'script.txt', 'baseline');
  check(['add', 'script.txt']);
  check(['commit', '-m', 'base']);
  const base = check(['rev-parse', 'HEAD']);
  put(project, 'script.txt', 'uncommitted source');
  const { estimatedMs, marginMs, ...untimed } = proposal;
  const outcome = await executeWeeklyProposal(project, { ...untimed, budgetSource: 'default' }, {
    home, host: 'codex', now: () => 100_000, runDeadline: 100_000 + 24 * 60_000, verifyShell: () => ({}),
    learn: async ({ cwd, trial }) => {
      assert.equal(trial.deadline, 100_000 + 15 * 60_000);
      assert.equal(get(cwd, 'script.txt'), 'baseline');
      put(cwd, 'script.txt', 'accepted candidate');
      put(cwd, trial.proof, [{ exit: 0, tree: weeklyTree(cwd, trial.proof + '.index') }]);
      await saveWeeklyDecision(trial.decision, { adopt: true, reason: 'Paired checks passed.', before: 100, after: 79 });
    },
  });
  assert.equal(outcome.status, 'adopted', outcome.reason);
  assert.equal(outcome.budgetSource, 'default');
  assert.equal(outcome.budgetMs, 15 * 60_000);
  assert.match(outcome.branch, /^weekly\/[0-9a-f]+$/);
  assert.equal(check(['show', outcome.branch + ':script.txt']), 'accepted candidate');
  assert.equal(check(['rev-parse', outcome.branch + '^']), base);
  assert.equal(check(['rev-parse', 'HEAD']), base);
  assert.equal(check(['remote']), '');
  assert.equal(get(project, 'script.txt'), 'uncommitted source');
  assert.deepEqual(await readdir(resolve(home, '.geppetto/worktrees')), []);
});

test('the trial uses its measured estimate plus margin and drops work that cannot fit', async () => {
  const budgetMs = 22 * 60_000;
  const measured = { ...proposal, estimatedMs: 20 * 60_000, marginMs: 2 * 60_000 };
  const now = 100_000;
  let entered = false;
  const outcome = await executeWeeklyProposal('fixture', measured, {
    now: () => now, runDeadline: now + budgetMs - 1,
    resolveRemote: () => { entered = true; throw new Error('an oversized proposal started'); },
  });
  assert.equal(outcome.status, 'rejected', outcome.reason);
  assert.equal(entered, false);
  assert.equal(outcome.budgetMs, budgetMs);
  assert.match(outcome.reason, /estimated trial and margin/);
});

for (const remainingMs of [14 * 60_000, 15 * 60_000]) test('an untimed trial names its default cap when rejected with ' + remainingMs + ' ms left', async () => {
  const { estimatedMs, marginMs, ...untimed } = proposal;
  const outcome = await executeWeeklyProposal('fixture', { ...untimed, budgetSource: 'default' }, {
    now: () => 0, runDeadline: remainingMs,
    resolveRemote: () => ({ local: true }),
    verifyShell: () => assert.fail('the trial started without enough time'),
  });
  assert.equal(outcome.status, 'rejected');
  assert.match(outcome.reason, /default 15-minute trial cap/);
});

test('a legacy pending delivery recovers the measured budget from its proposal', async t => {
  const project = fixture(t);
  const estimateEvidence = 'Comparable test runs in the weekly report.';
  put(project, '.geppetto/weekly-metrics/pending-delivery.json', {
    pr: 'https://github.com/fixture/project/pull/42', proposal: { ...proposal, estimateEvidence },
    remote: { repository: 'fixture/project' }, result: { adopt: true, before: 100, after: 79 },
  });
  const outcome = await resumeWeeklyDelivery(project);
  assert.equal(outcome.status, 'failed');
  assert.equal(outcome.budgetSource, 'measured');
  assert.equal(outcome.budgetMs, 22_000);
  assert.equal(outcome.estimatedMs, 2_000);
  assert.equal(outcome.estimateEvidence, estimateEvidence);
});

test('a delivery recovery receipt retains the default cap even when delivery is still blocked', async t => {
  const project = fixture(t);
  put(project, '.geppetto/weekly-metrics/pending-delivery.json', {
    pr: 'https://github.com/fixture/project/pull/42', proposal,
    remote: { repository: 'fixture/project' }, result: { adopt: true, before: 100, after: 79 },
    budget: { budgetSource: 'default', budgetMs: 900_000 },
  });
  const outcome = await resumeWeeklyDelivery(project);
  assert.equal(outcome.status, 'failed');
  assert.equal(outcome.budgetSource, 'default');
  assert.equal(outcome.budgetMs, 900_000);
});

test('admission reserves time for delivery before starting the trial', async () => {
  const now = 100_000;
  const outcome = await executeWeeklyProposal('fixture', proposal, {
    now: () => now, runDeadline: now + 60_000,
    resolveRemote: () => ({ repository: 'immagiov4/geppetto' }),
    verifyShell: () => assert.fail('the trial started without time for delivery'),
  });
  assert.equal(outcome.status, 'rejected', outcome.reason);
  assert.match(outcome.reason, /trial and delivery/);
  assert.ok(outcome.deliveryReserveMs > 60_000);
});

test('a Windows trial executes from the checkout through the native sandbox', async t => {
  const cwd = fixture(t), receipts = fixture(t);
  git(cwd, ['init', '-b', 'main']);
  git(cwd, ['-c', 'user.email=fixture@example.invalid', '-c', 'user.name=Fixture', 'commit', '--allow-empty', '-m', 'base']);
  put(cwd, '.node-version', '26\n');
  put(cwd, 'package.json', { packageManager: 'bun@1.4.0' });
  const command = 'node --version; bun --version';
  const proof = resolve(receipts, 'commands.json');
  const calls = [];
  const output = await weeklyShell(cwd, command, {
    deadline: Date.now() + 10_000, container: 'fixture', proof,
    sandbox: await verifyWeeklyShell(cwd, { deadline: Date.now() + 10_000 }, {
      findTools: tool => tool === 'node' ? ['older-node.exe', 'node-26.exe'] : ['bun-1.4.0.exe'],
      buildSandbox: (checkout, binaries, scratch) => ({
        executable: 'fixture-codex.exe', args: ['sandbox', '--permission-profile', 'weekly'], env: { PATH: binaries.join(';') },
        scratch, shell: 'fixture-pwsh.exe', platform: 'win32',
      }),
      launch: (executable, args) => ({ status: 0, stdout: {
        'older-node.exe': 'v22.23.4', 'node-26.exe': 'v26.4.0', 'bun-1.4.0.exe': '1.4.0',
      }[args.at(-2)] }),
    }),
  }, {
    execute: async (executable, args, options) => {
      calls.push({ executable, args, options });
      return { stdout: 'v26.4.0\n1.4.0\n', stderr: '' };
    },
  });
  assert.match(output, /v26\.4\.0\n1\.4\.0/);
  const [call] = calls;
  assert.equal(call.executable, 'fixture-codex.exe');
  assert.equal(call.options.cwd, cwd);
  assert.equal(call.options.windowsHide, true);
  assert.equal(call.options.env.PATH, 'node-26.exe;bun-1.4.0.exe');
  assert.deepEqual(call.args.slice(0, 4), ['sandbox', '--permission-profile', 'weekly', '--']);
  assert.equal(call.args.at(-6), 'fixture-pwsh.exe');
  assert.ok(Buffer.from(call.args.at(-1), 'base64').toString('utf16le').includes('try {\n' + command + '\n'));
  assert.deepEqual(JSON.parse(get(cwd, proof)).map(({ exit, tree }) => [exit, tree]),
    [[0, weeklyTree(cwd, proof + '.index')]]);
});

test('the release review contract states the problem, never the planned fix, its check or the trial outcome', () => {
  const full = { ...proposal, evidence: 'Setup repeats per file.', procedure: 'Share one setup.', decisionRule: 'Adopt if setup time drops by 10 ms.' };
  assert.deepEqual(JSON.parse(reviewContract(full)), { kind: 'experiment', title: 'Reuse test setup', benefit: 'time', evidence: 'Setup repeats per file.' });
});
