import './setup.mjs';
import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
const source = resolve('scripts');
test('version checks cover commits and pushes to main', () => {
 const dir = mkdtempSync(join(tmpdir(), 'version-rule-'));
 const run = (cmd, args, input) => spawnSync(cmd, args, { cwd: dir, input, encoding: 'utf8', windowsHide: true });
 const git = (...args) => { const r = run('git', args); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
 const check = (mode, input) => run(process.execPath, [join(source, 'check-version.mjs'), mode, dir], input);
 try {
  git('init', '-b', 'main'); git('config', 'user.email', 'test@example.com'); git('config', 'user.name', 'Test');
  for (const file of ['package.json', 'plugin.json', '.claude-plugin/plugin.json', '.claude-plugin/marketplace.json', '.codex-plugin/plugin.json', '.agents/plugins/marketplace.json']) {
   mkdirSync(join(dir, file, '..'), { recursive: true }); writeFileSync(join(dir, file), JSON.stringify(file.includes('marketplace') ? { plugins: [{ name: 'geppetto', version: '1.0.0' }] } : { version: '1.0.0' }));
  }
  writeFileSync(join(dir, 'CHANGELOG.md'), '# Changelog\n\n## 1.0.0\n\n- Initial release.\n');
  git('add', '.'); git('commit', '-m', 'base'); const base = git('rev-parse', 'HEAD'); git('switch', '-c', 'work');
  writeFileSync(join(dir, 'package.json'), '{"version":"1.0.1"}'); git('add', '.'); assert.notEqual(check('commit').status, 0);
  writeFileSync(join(dir, 'package.json'), '{"version":"1.0.0"}'); git('add', '.'); assert.equal(check('commit').status, 0);
  // Missing or empty CHANGELOG.md entry for the current version must fail commit check.
  writeFileSync(join(dir, 'CHANGELOG.md'), '# Changelog\n\n```md\n## 1.0.0\n\n- Fenced example.\n```\n'); git('add', '.'); assert.notEqual(check('commit').status, 0);
  writeFileSync(join(dir, 'CHANGELOG.md'), '# Changelog\n\n## 1.0.0\n\n## 0.9.0\n\n- Older.\n'); git('add', '.'); assert.notEqual(check('commit').status, 0);
  writeFileSync(join(dir, 'CHANGELOG.md'), '# Changelog\n\n## 1.0.0\n\n- Initial release.\n'); git('add', '.'); assert.equal(check('commit').status, 0);
  writeFileSync(join(dir, 'README.md'), 'docs'); git('add', '.'); git('commit', '-m', 'docs');
  const input = sha => `refs/heads/main ${sha} refs/heads/main ${base}\n`;
  assert.equal(check('push', input(git('rev-parse', 'HEAD'))).status, 0);
  mkdirSync(join(dir, 'skills')); writeFileSync(join(dir, 'skills', 'file'), 'change'); git('add', '.'); git('commit', '-m', 'shipped');
  assert.notEqual(check('push', input(git('rev-parse', 'HEAD'))).status, 0);
  assert.equal(run(process.execPath, [join(source, 'bump-version.mjs'), '1.0.1']).status, 0);
  git('add', '.'); git('commit', '-m', 'bump-without-changelog');
  // Bumped version without matching CHANGELOG.md section must fail push check.
  assert.notEqual(check('push', input(git('rev-parse', 'HEAD'))).status, 0);
  writeFileSync(join(dir, 'CHANGELOG.md'), '# Changelog\n\n## 1.0.1\n\n- Shipped fix.\n\n## 1.0.0\n\n- Initial release.\n');
  git('add', '.'); git('commit', '-m', 'add-changelog'); assert.equal(check('push', input(git('rev-parse', 'HEAD'))).status, 0);
  // First push introducing a new manifest (e.g. plugin.json absent on remote main) must succeed when bumped with changelog.
  const prePlugin = git('rev-parse', 'HEAD');
  git('rm', '-q', 'plugin.json'); git('commit', '-m', 'without-plugin-manifest');
  const withoutPlugin = git('rev-parse', 'HEAD');
  git('checkout', prePlugin, '--', 'plugin.json');
  assert.equal(run(process.execPath, [join(source, 'bump-version.mjs'), '1.0.2']).status, 0);
  writeFileSync(join(dir, 'CHANGELOG.md'), '# Changelog\n\n## 1.0.2\n\n- Add plugin manifest.\n\n## 1.0.1\n\n- Shipped fix.\n');
  git('add', '.'); git('commit', '-m', 'add-plugin-manifest');
  git('update-ref', 'refs/heads/main', withoutPlugin);
  assert.equal(check('push', `refs/heads/main ${git('rev-parse', 'HEAD')} refs/heads/main ${withoutPlugin}\n`).status, 0);
  // A legacy prerelease or missing version on remote main must not block a push that repairs it.
  writeFileSync(join(dir, 'plugin.json'), '{}');
  git('add', 'plugin.json'); git('commit', '-m', 'legacy-missing-version');
  const legacyMain = git('rev-parse', 'HEAD');
  assert.equal(run(process.execPath, [join(source, 'bump-version.mjs'), '1.0.3']).status, 0);
  writeFileSync(join(dir, 'CHANGELOG.md'), '# Changelog\n\n## 1.0.3\n\n- Repair version.\n\n## 1.0.2\n\n- Add plugin manifest.\n');
  git('add', '.'); git('commit', '-m', 'repair-version');
  git('update-ref', 'refs/heads/main', legacyMain);
  assert.equal(check('push', `refs/heads/main ${git('rev-parse', 'HEAD')} refs/heads/main ${legacyMain}\n`).status, 0);
 } finally { rmSync(dir, { recursive: true, force: true }); }
});

