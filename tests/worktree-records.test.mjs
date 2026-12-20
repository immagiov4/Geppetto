import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { rename, symlink } from 'node:fs/promises';
import { fixture, put, git, reviewFixture } from './helpers.mjs';
import { appendRecord } from '../skills/geppetto-adopt/scripts/common.mjs';
import { localRecords, signalArchive } from '../skills/geppetto-adopt/scripts/signal.mjs';


import { learningAudit } from '../skills/geppetto-adopt/scripts/audit.mjs';
import { handleEvent, recordReview } from '../skills/geppetto-adopt/scripts/hook.mjs';

function repositories(t) {
  const parent = fixture(t), root = resolve(parent, 'main'), other = resolve(parent, 'other');
  const check = (cwd, args) => { const result = git(cwd, args); assert.equal(result.status, 0, result.stderr); return result; };
  check(parent, ['init', '-q', root]);
  check(root, ['config', 'user.name', 'Fixture']); check(root, ['config', 'user.email', 'fixture@example.invalid']);
  put(root, 'README.md', '# Project\n'); check(root, ['add', '.']); check(root, ['commit', '-qm', 'initial']);
  check(root, ['worktree', 'add', '-q', '-b', 'other', other]);
  return { root, other, check };
}

test('fixtures inside an enclosing checkout cannot read or append its signals', async t => {
  const { root } = repositories(t);
  await appendRecord(root, 'signals', { key: 'parent', session: 'real', status: 'open' });
  const result = spawnSync(process.execPath, ['--import', './tests/setup.mjs', '--input-type=module', '-e', `
    import { mkdtempSync } from 'node:fs';
    import { tmpdir } from 'node:os';
    import { join } from 'node:path';
    import { appendRecord } from './skills/geppetto-adopt/scripts/common.mjs';
    import { signalArchive } from './skills/geppetto-adopt/scripts/signal.mjs';
    const fixture = mkdtempSync(join(tmpdir(), 'nested-'));
    await appendRecord(fixture, 'signals', { key: 'child', session: 'test', status: 'open' });
    console.log(JSON.stringify((await signalArchive(fixture)).map(row => row.key)));
  `], { windowsHide: true, encoding: 'utf8', env: { ...process.env, TMPDIR: root, TMP: root, TEMP: root } });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), ['child']);
  assert.deepEqual((await signalArchive(root)).map(row => row.key), ['parent']);
});

test('worktree evidence is shared and survives removal of its originating checkout', async t => {
  const { root, other, check } = repositories(t);
  await appendRecord(other, 'signals', { id: 'one', key: 'lost-work', session: 'delegated', status: 'open' });
  assert.equal((await signalArchive(root))[0]?.key, 'lost-work');
  check(root, ['worktree', 'remove', '--force', other]);
  const records = await localRecords(root, 'signals');
  assert.equal(records.length, 1); assert.equal(records[0].worktree, other);
  assert.equal(records[0].revision, check(root, ['rev-parse', 'HEAD']).stdout.trim());
  const unrelated = fixture(t); assert.deepEqual(await localRecords(unrelated, 'signals'), []);
});

test('a replaced linked checkout cannot import unrelated scratch or Git journals', async t => {
  const { root, other, check } = repositories(t);
  await rename(other, resolve(other, '../offline'));
  put(other, 'example', 'unrelated');
  await appendRecord(other, 'signals', { key: 'private', status: 'open' });
  assert.equal((await localRecords(other, 'signals'))[0].key, 'private');
  assert.deepEqual(await localRecords(root, 'signals'), []);
  check(other, ['init', '-q']);
  put(other, '.geppetto/signals.jsonl', { key: 'unrelated', status: 'open' });
  assert.deepEqual(await localRecords(root, 'signals'), []);
});

test('legacy evidence from all live worktrees is recovered once, without losing later appends', async t => {
  const { root, other, check } = repositories(t);
  put(root, '.geppetto/signals.jsonl', '{"id":"old-main","ts":"2026-01-01","key":"old","status":"open"}\n');
  put(other, '.geppetto/signals.jsonl', '{"id":"old-other","ts":"2026-01-02","key":"other","status":"open"}\n');
  assert.equal((await localRecords(root, 'signals')).length, 2);
  await Promise.all([appendRecord(root, 'signals', { id: 'new-main' }), appendRecord(other, 'signals', { id: 'new-other' })]);
  assert.equal((await localRecords(other, 'signals')).length, 4);
  assert.equal((await localRecords(root, 'signals')).length, 4);
  check(root, ['worktree', 'remove', '--force', other]);
  assert.equal((await localRecords(root, 'signals')).length, 4);
});

test('checkout-specific evidence recognizes an explicit root alias', async t => {
  const { root } = repositories(t), alias = resolve(fixture(t), 'alias');
  await symlink(root, alias, process.platform === 'win32' ? 'junction' : 'dir');
  put(root, '.geppetto/turns.jsonl', '{"turnId":"before-alias"}\n');
  assert.equal((await localRecords(alias, 'turns', { currentWorktree: true }))[0]?.turnId, 'before-alias');
  await appendRecord(alias, 'turns', { turnId: 'through-alias' });
  assert.equal((await localRecords(root, 'turns', { currentWorktree: true })).length, 2);
});

test('all journals survive deletion while review eligibility remains checkout-specific', async t => {
  const { root, other, check } = repositories(t);
  for (const journal of ['turns', 'reviews', 'reads', 'hook-events', 'category-proposals']) {
    await appendRecord(other, journal, { ts: '2026-01-01T00:00:00Z', id: journal, path: resolve(other, 'README.md') });
    assert.equal((await localRecords(root, journal)).length, 1);
  }
  assert.deepEqual(await localRecords(root, 'reviews', { currentWorktree: true }), []);
  assert.equal((await localRecords(other, 'reviews', { currentWorktree: true })).length, 1);
  check(root, ['worktree', 'remove', '--force', other]);
  assert.equal((await learningAudit(root, { home: fixture(t) })).userFriction.turns, 1);
});

test('reusing a removed checkout path cannot inherit its archived review approval', async t => {
  const { root, other, check } = repositories(t);
  const content = Array.from({ length: 40 }, (_, i) => `export const x${i} = ${i};\n`).join('');
  put(other, 'app.mjs', content);
  const evidence = reviewFixture(t, other);
  await recordReview(other, 'HEAD', 'passed', { evidence, codexHome: resolve(evidence, '.codex') });
  check(root, ['worktree', 'remove', '--force', other]); check(root, ['worktree', 'add', '-q', other, 'other']);
  put(other, '.geppetto/config.json', { hooks: { signalLearning: { enabled: false }, learnNudge: { enabled: false } } });
  await handleEvent({ cwd: other, hook_event_name: 'UserPromptSubmit', session_id: 'replacement', turn_id: 'one' });
  put(other, 'app.mjs', content);
  const result = await handleEvent({ cwd: other, hook_event_name: 'Stop', review_checkpoint: 'delivery', session_id: 'replacement', turn_id: 'one' });
  assert.equal(result.decision, 'block'); assert.match(result.reason, /independent review/);
});
