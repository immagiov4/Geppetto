import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { fixture, get, git, put } from './helpers.mjs';
import { executeWeeklyProposal } from '../skills/geppetto-adopt/scripts/weekly-executor.mjs';
import { saveWeeklyDecision } from '../skills/geppetto-adopt/scripts/weekly-trial.mjs';

const proposal = { title: 'Reuse test setup', kind: 'experiment', benefit: 'time', minimumImprovement: 10 };

for (const after of [79, 95]) test(`weekly executor ${after === 79 ? 'opens a project PR' : 'rejects a subthreshold gain'} from a clean isolated base`, async t => {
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
    home, host: 'codex', verifyShell: () => {},
    resolveRemote: () => ({ repository: 'fixture/project', defaultBranch: 'main', base }),
    learn: async ({ cwd, trial }) => {
      assert.equal(get(cwd, 'script.txt'), 'baseline');
      put(cwd, 'script.txt', 'candidate');
      if (++attempts === 1) throw new Error('recoverable fixture failure');
      put(cwd, trial.proof, [{ exit: 0 }]);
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
  assert.equal(deliveries, after === 79 ? 1 : 0);
  assert.equal(outcome.status, after === 79 ? 'proposed' : 'rejected', outcome.reason);
  assert.equal(get(project, 'script.txt'), 'unsaved edit in the main checkout');
  assert.deepEqual(await readdir(resolve(home, '.geppetto/worktrees')), []);
});
