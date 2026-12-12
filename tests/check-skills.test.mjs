import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, cpSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, dirname, basename, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkPack } from '../scripts/check-skills.mjs';

const source = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function fixture(t) {
  const root = mkdtempSync(resolve(tmpdir(), 'geppetto-skills-'));
  t.after(() => {
    assert.ok(root.startsWith(`${resolve(tmpdir())}${sep}`) && basename(root).startsWith('geppetto-skills-'));
    rmSync(root, { recursive: true, force: true });
  });
  cpSync(resolve(source, 'skills'), resolve(root, 'skills'), { recursive: true });
  cpSync(resolve(source, 'integrations'), resolve(root, 'integrations'), { recursive: true });
  for (const name of ['README.md', 'THIRD_PARTY_NOTICES.md', 'CHANGELOG.md', 'package.json', 'plugin.json']) {
    cpSync(resolve(source, name), resolve(root, name));
  }
  for (const dir of ['.claude-plugin', '.codex-plugin', '.agents/plugins', 'assets', 'docs']) {
    cpSync(resolve(source, dir), resolve(root, dir), { recursive: true });
  }
  return root;
}

test('complete shipped pack resolves its local reading path', t => {
  assert.deepEqual(checkPack(fixture(t)).errors, []);
});

test('a missing bundled entrypoint prevents a complete-pack claim', t => {
  const root = fixture(t);
  rmSync(resolve(root, 'skills/retro/SKILL.md'));
  assert.ok(checkPack(root).errors.some(error => error.includes('retro/SKILL.md:1: Required file missing')));
});

for (const template of ['hooks/claude/settings.json', 'hooks/codex/.codex/hooks.json', 'hooks/antigravity/hooks.json', 'ci/pr-gate.yml']) {
  test(`adoption stays incomplete when its shipped ${template} is missing`, t => {
    const root = fixture(t);
    const path = `skills/geppetto-adopt/assets/templates/${template}`;
    rmSync(resolve(root, path));
    assert.ok(checkPack(root).errors.some(error => error === `${path}:1: Required file missing`));
  });
}

test('a broken procedure pointer reports its file and line', t => {
  const root = fixture(t);
  const path = resolve(root, 'skills/geppetto-build/SKILL.md');
  writeFileSync(path, `${readFileSync(path, 'utf8')}\n[Required evidence](references/missing.md)\n`);
  assert.ok(checkPack(root).errors.some(error => error.includes('geppetto-build/SKILL.md:') && error.includes('Unresolved local link')));
});

test('package validation accepts longer skills and instruction templates with valid structure', t => {
  const root = fixture(t);
  for (const file of ['geppetto-adopt/assets/templates/AGENTS.md', 'geppetto-build/SKILL.md']) {
    const path = resolve(root, 'skills', file);
    writeFileSync(path, readFileSync(path, 'utf8') + '\n' + 'Additional guidance.\n'.repeat(900));
  }
  assert.deepEqual(checkPack(root).errors, []);
});

test('fenced Markdown examples do not create false missing-file errors', t => {
  const root = fixture(t);
  const path = resolve(root, 'skills/geppetto-build/SKILL.md');
  writeFileSync(path, `${readFileSync(path, 'utf8')}\n\`\`\`md\n[Example](missing.md)\n\`\`\`\n`);
  assert.deepEqual(checkPack(root).errors, []);
});

test('missing or empty CHANGELOG.md section for current version fails package validation', t => {
  const root = fixture(t);
  const version = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')).version;
  writeFileSync(resolve(root, 'CHANGELOG.md'), '# Changelog\n\n## 0.0.1\n\n- Old.\n');
  assert.ok(checkPack(root).errors.some(error => error.includes('CHANGELOG.md') && error.includes(version)));
  writeFileSync(resolve(root, 'CHANGELOG.md'), `# Changelog\n\n## ${version}\n\n## 0.0.1\n\n- Old.\n`);
  assert.ok(checkPack(root).errors.some(error => error.includes('CHANGELOG.md') && error.includes(version)));
  writeFileSync(resolve(root, 'CHANGELOG.md'), `# Changelog\n\n## ${version}\n\nPrevious release\n----------------\n\n- Old.\n`);
  assert.ok(checkPack(root).errors.some(error => error.includes('CHANGELOG.md') && error.includes(version)));
  writeFileSync(resolve(root, 'CHANGELOG.md'), `# Changelog\n\n    ## ${version}\n\n    - Indented code.\n`);
  assert.ok(checkPack(root).errors.some(error => error.includes('CHANGELOG.md') && error.includes(version)));
  writeFileSync(resolve(root, 'CHANGELOG.md'), `# Changelog\n\n\`\`\`md\n## ${version}\n\n- Fenced.\n\`\`\`\n`);
  assert.ok(checkPack(root).errors.some(error => error.includes('CHANGELOG.md') && error.includes(version)));
  writeFileSync(resolve(root, 'CHANGELOG.md'), `# Changelog\n\n## ${version}#\n\n- Trailing hash.\n`);
  assert.ok(checkPack(root).errors.some(error => error.includes('CHANGELOG.md') && error.includes(version)));
  writeFileSync(resolve(root, 'CHANGELOG.md'), `# Changelog\n\n## ${version}\n\n- Fix followed by thematic break.\n---\n`);
  assert.deepEqual(checkPack(root).errors, []);
  rmSync(resolve(root, 'CHANGELOG.md'));
  assert.ok(checkPack(root).errors.some(error => error.includes('CHANGELOG.md:1: Required file missing')));
  mkdirSync(resolve(root, 'CHANGELOG.md'));
  assert.ok(checkPack(root).errors.some(error => error.includes('CHANGELOG.md:1: Required file missing')));
});

test('titled changelog links pass and malformed escapes report file-and-line errors', t => {
  const root = fixture(t);
  const version = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')).version;
  writeFileSync(resolve(root, 'CHANGELOG.md'), `# Changelog\n\n## ${version}\n\n- See [Development](docs/development.md?view=1 "Guide").\n`);
  assert.deepEqual(checkPack(root).errors, []);
  writeFileSync(resolve(root, 'CHANGELOG.md'), `# Changelog\n\n## ${version}\n\n- Broken [Notes](notes%.md).\n`);
  assert.ok(checkPack(root).errors.some(error => error.includes('CHANGELOG.md:5: Malformed local link')));
});

test('mismatched or malformed manifest versions report the offending manifest', t => {
  const root = fixture(t);
  const pkgPath = resolve(root, 'plugin.json');
  const doc = JSON.parse(readFileSync(pkgPath, 'utf8'));
  doc.version = '0.0.0';
  writeFileSync(pkgPath, JSON.stringify(doc, null, 2) + '\n');
  assert.ok(checkPack(root).errors.some(error => error.includes('plugin.json') && error.includes('0.0.0')));
  writeFileSync(pkgPath, '{');
  assert.ok(checkPack(root).errors.some(error => error.startsWith('plugin.json:1: Invalid version manifest:')));
});
