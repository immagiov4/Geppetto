import { projectDataPath } from '../skills/geppetto-adopt/scripts/project-records.mjs';
import { homedir } from 'node:os';
import { existsSync, mkdirSync, renameSync, rmSync, utimesSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture, put, get, invoke, git } from './helpers.mjs';

test('signal appends one valid redacted record per call outside versioned project files', t => {
  const cwd = fixture(t); git(cwd, ['init', '-q']);
  let r = invoke('signal.mjs', ['Failed token=hello-secret Bearer secret-value sk-or-v1-abcdefghijklmnop', '--category', 'efficiency', '--key', 'failed', '--session', 'one', '--kind', 'error', '--scope', 'build'], { cwd }); assert.equal(r.status, 0, r.stderr);
  r = invoke('signal.mjs', ['Second signal', '--category', 'efficiency', '--key', 'efficiency', '--session', 'one'], { cwd }); assert.equal(r.status, 0, r.stderr);
  const records = get(cwd, projectDataPath(cwd, 'signals.jsonl')).trim().split('\n').map(JSON.parse);
  assert.equal(records.length, 2); assert.equal(records[0].text, 'Failed token=[REDACTED] Bearer [REDACTED] [REDACTED]'); assert.equal(records[0].kind, 'error'); assert.equal(records[0].scope, 'build'); assert.equal(records[1].category, 'efficiency'); assert.notEqual(records[0].id, records[1].id); assert.equal(new Date(records[0].ts).toISOString(), records[0].ts);
  assert.doesNotMatch(git(cwd, ['status', '--porcelain', '--untracked-files=all']).stdout, /signals\.jsonl/);
  assert.equal(invoke('signal.mjs', ['text', '--category', 'efficiency', '--key', 'efficiency', '--session', 'one', '--kind', 'other'], { cwd }).status, 2);
});

test('adopted signal recovery never creates a temporary journal directory', t => {
  const cwd = fixture(t), directory = projectDataPath(cwd, '.');
  put(cwd, '.geppetto/config.json', {});
  const result = invoke('signal.mjs', ['--list'], { cwd, home: homedir() });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(directory), false);
  assert.equal(existsSync(resolve(cwd, '.geppetto/legacy')), false);
});

test('legacy journal recovery ignores backups and entries without imported text', t => {
  const cwd = fixture(t);
  put(cwd, '.geppetto/config.json', {});
  put(cwd, '.geppetto/legacy/signals-backup.json', 'not a journal');
  put(cwd, '.geppetto/legacy/signals-' + 'a'.repeat(64) + '.json', { text: [] });
  const result = invoke('signal.mjs', ['--list'], { cwd });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), '[]');
});

test('renaming a scratch folder keeps a legacy signal closed', t => {
  const parent = fixture(t), cwd = resolve(parent, 'before'), renamed = resolve(parent, 'after'), home = homedir();
  put(cwd, '.geppetto/signals.jsonl', { id: 'legacy', key: 'old', status: 'open', session: 'one', ts: '2026-01-01T00:00:00Z' });
  const closed = invoke('signal.mjs', ['--close', 'old', '--reference', 'fixture', '--reason', 'resolved'], { cwd, home });
  assert.equal(closed.status, 0, closed.stderr);
  renameSync(cwd, renamed);
  const result = invoke('signal.mjs', ['--list'], { cwd: renamed, home });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), '[]');
});

test('stale scratch cleanup removes hook state but keeps a legacy signal closed', t => {
  const cwd = fixture(t), home = homedir(), directory = projectDataPath(cwd, '.');
  put(cwd, '.geppetto/signals.jsonl', { id: 'legacy', key: 'old', status: 'open', session: 'one', ts: '2026-01-01T00:00:00Z' });
  const closed = invoke('signal.mjs', ['--close', 'old', '--reference', 'fixture', '--reason', 'resolved'], { cwd, home });
  assert.equal(closed.status, 0, closed.stderr);
  put(directory, 'hook-state/note', 'expired');
  utimesSync(directory, 1, 1);
  projectDataPath(fixture(t), '.');
  assert.equal(existsSync(resolve(directory, 'hook-state')), false);
  const list = invoke('signal.mjs', ['--list'], { cwd, home });
  assert.equal(list.status, 0, list.stderr);
  assert.equal(list.stdout.trim(), '[]');
});

test('reusing a deleted directory path cannot expose previous private signals', t => {
  const parent = fixture(t), cwd = resolve(parent, 'scratch'), replacement = resolve(parent, 'replacement');
  mkdirSync(cwd);
  mkdirSync(replacement);
  const old = projectDataPath(cwd, 'signals.jsonl');
  put(cwd, old, { id: 'private', key: 'secret', session: 'old', status: 'open' });
  rmSync(cwd, { recursive: true });
  renameSync(replacement, cwd);
  assert.notEqual(projectDataPath(cwd, 'signals.jsonl'), old);
  assert.equal(git(cwd, ['init', '-q']).status, 0);
  const result = invoke('signal.mjs', ['--list'], { cwd, home: homedir() });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), '[]');
});

for (const mode of ['git', 'config']) test('signals survive adoption through ' + mode + ' without recreating ephemeral files', t => {
  const cwd = fixture(t), home = homedir();
  const ephemeral = projectDataPath(cwd, 'signals.jsonl');
  const signal = (...args) => {
    const result = invoke('signal.mjs', args, { cwd, home });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  assert.equal(signal('--list'), '[]');
  assert.equal(existsSync(resolve(cwd, '.geppetto')), false);
  put(cwd, '.geppetto/signals.jsonl', { id: 'legacy', key: 'old', status: 'open', session: 'one', ts: '2026-01-01T00:00:00Z' });
  signal('--close', 'old', '--reference', 'fixture', '--reason', 'resolved');
  signal('fresh', '--key', 'new', '--category', 'efficiency', '--session', 'two');
  if (mode === 'git') assert.equal(git(cwd, ['init', '-q']).status, 0);
  else put(cwd, '.geppetto/config.json', {});
  assert.equal(signal('--list'), '["new"]');
  assert.equal(existsSync(ephemeral), true);
  rmSync(ephemeral);
  assert.equal(signal('--list'), '["new"]');
  assert.equal(existsSync(ephemeral), false);
  if (mode === 'config') {
    assert.equal(git(cwd, ['init', '-q']).status, 0);
    assert.doesNotMatch(git(cwd, ['status', '--porcelain', '--untracked-files=all']).stdout, /\.geppetto\/legacy\//);
    assert.equal(signal('--list'), '["new"]');
  }
});

test('signals redact quoted JSON secrets, environment keys and embedded URL credentials', t => {
  const cwd = fixture(t);
  const r = invoke('signal.mjs', ['{"api_key": "private-json"} OPENROUTER_API_KEY=private-env https://user:password@example.com', '--category', 'efficiency', '--key', 'efficiency', '--session', 'one'], { cwd, home: homedir() }); assert.equal(r.status, 0, r.stderr);
  const record = JSON.parse(get(cwd, projectDataPath(cwd, 'signals.jsonl'))); assert.equal(record.text, '{"api_key=[REDACTED]} OPENROUTER_API_KEY=[REDACTED] https://[REDACTED]@example.com');
});

