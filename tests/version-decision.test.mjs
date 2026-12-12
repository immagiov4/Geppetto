import './setup.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkVersionDecision, parseVersionDecision } from '../scripts/check-version-decision.mjs';

const at = (v) => [['package.json', v], ['plugin.json', v]];
const body = (section) => `## Summary\n\nStuff.\n\n## Version\n\n${section}\n\n## Inspectability\n\nNone.`;

test('a PR without a Version section fails', () => {
  assert.match(checkVersionDecision({ body: '## Summary\n\nx', baseVersion: '1.0.0', headVersions: at('1.0.0') }), /Missing "## Version"/);
});

test('the section must say yes or no and give a reason', () => {
  assert.match(parseVersionDecision(body('Maybe later')).error, /must start with/);
  assert.match(parseVersionDecision(body('Bump: no')).error, /needs a reason/);
  assert.deepEqual(parseVersionDecision(body('Bump: no — only CI configuration changed')), { bump: false, reason: 'only CI configuration changed' });
  assert.equal(parseVersionDecision('## Version\nBump: YES\nShips the new feedback rules.').bump, true);
});

test('yes requires a higher version and a changelog entry', () => {
  const yes = body('Bump: yes — ships a skill change');
  assert.match(checkVersionDecision({ body: yes, baseVersion: '1.0.0', headVersions: at('1.0.0') }), /not higher/);
  assert.equal(checkVersionDecision({ body: yes, baseVersion: '1.0.0', headVersions: at('1.0.1') }), null);
  assert.equal(checkVersionDecision({ body: yes, baseVersion: '1.9.0', headVersions: at('1.10.0') }), null);
  assert.match(checkVersionDecision({ body: yes, baseVersion: '1.0.0', headVersions: at('1.0.1'), changelogError: 'no changelog' }), /no changelog/);
  assert.match(checkVersionDecision({ body: yes, baseVersion: '1.0.0', headVersions: [['a', '1.0.1'], ['b', '1.0.2']] }), /disagree/);
});

test('no requires the version to stay unchanged', () => {
  const no = body('Bump: no — repository tooling only, nothing shipped');
  assert.equal(checkVersionDecision({ body: no, baseVersion: '1.0.0', headVersions: at('1.0.0') }), null);
  assert.match(checkVersionDecision({ body: no, baseVersion: '1.0.0', headVersions: at('1.0.1') }), /changed from/);
});
