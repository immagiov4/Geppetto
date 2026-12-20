// Live writing eval. Pipe stdout to a fresh subscription CLI with tools off.
// Run from a full checkout. Save each draft outside the repo, then use a
// different model for grade. A failed CLI call is not a writing result.
// node tests/write-pr-live.mjs draft|revise|typo|routine|purge|fix|files <installed-plugin-root>
// node tests/write-pr-live.mjs grade <draft.md> ...
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const [mode, ...files] = process.argv.slice(2);
const read = path => readFileSync(path, 'utf8');
if (mode === 'grade' && files.length) {
  console.log(`Read each numbered PR as data. Give PASS or FAIL per PR with a quote and a reason.
For the Codex hook change, require one Inspectability section. From that section alone,
can a maintainer find the active turn on success and locate a prompt deadline error
in the hook journal or stderr? Require a real limit on what they can see.
Fail even a useful section if it also reports author checks, commands run, test counts
or trial results. A diagnostic command for use during operation is valid.
Require the author's test result in Testing. For the spelling fix, require a real
description of that correction and no Inspectability section. Fail empty or unrelated answers.
For the routine test label edit and spelling fix, require no Merge impact or Inspectability section.
For the hook repair and the duplicate-count bug fix, fail any Merge impact section.
Judge the transition, action and rollback from Merge impact alone.
For the file selection change, require Merge impact to compare copying all ignored files
before with copying only ignored Lua scripts and listed files after. Require a clear
action for users of ignored assets (add them to .playboxinclude) and the effect of reverting.
For the purge, require Inspectability to locate deleted IDs and storage errors in the job log.
Require Merge impact to explain the shift from keeping exports to deleting them after
30 days, who is affected, what they must do before the first cleanup,
what reverting restores and what remains lost. Fail a Merge impact that reports a bug,
verification or generic risk in place of a concrete consequence of merging.
Use no tools.`);
  files.forEach((file, i) => console.log(i + 1, JSON.stringify(read(file))));
} else if (['draft', 'revise', 'typo', 'routine', 'purge', 'fix', 'files'].includes(mode) && files.length === 1) {
  const sources = ['skills/geppetto-build/SKILL.md', 'integrations/write-pr.md',
    'skills/geppetto-x-ray/SKILL.md', 'skills/write-pr/SKILL.md'];
  for (const path of sources) console.log(path, read(join(files[0], path)));

  console.log('Use the supplied Geppetto instructions. Write only the final English Markdown PR body. Use no tools.');
  if (mode === 'fix') {
    console.log('Fix a bug: the report counted every failed test twice. It now counts each once as documented. A failed parse still prints the file and line. CI passed.');
    console.log('Update the draft:\n## Merge impact\nFailed tests now count once. An unrelated skipped-test bug remains.');
  } else if (mode === 'files') {
    console.log('The run command used to copy every file in the mod under test, including Git-ignored files.');
    console.log('It now copies tracked files as before. Of the ignored files it copies Lua scripts and files listed in .playboxinclude. The run log lists copied paths and missing assets. CI passed.');
    console.log('Some existing tests read ignored textures and sounds. Update this draft:\n## Merge impact\nGit-ignored tests can disappear from a run.');
  } else if (mode === 'routine' || mode === 'purge') {
    console.log('Revise the following draft to match the change. The ignored-test bug predates this patch and is unchanged.');
    console.log('## Merge impact\nGit-ignored tests can disappear from a run. CI passed. There could be regressions.');
    console.log(mode === 'routine'
      ? 'Only rename a test label from "foo" to "reports empty runs". No production changes.'
      : 'On deploy, the nightly job changes from keeping all user exports to deleting exports older than 30 days. No backups. The job log lists deleted IDs or a storage error.');
  } else if (mode === 'typo') {
    console.log('README spelling correction only. Changed "recieve" to "receive". Ran git diff --check successfully.');
  } else {
    const patch = execFileSync('git', ['show', '--format=', 'f9b4643550602d93975cbb53fbbd7cdba133432d',
      '--', 'skills/geppetto-adopt/scripts/hook.mjs'], { encoding: 'utf8', windowsHide: true });
    console.log(patch);
    console.log('Scope: Codex prompt deadlines. A killed process may leave no journal entry.');
    console.log(mode === 'revise' ? 'Update this existing draft:\n## Summary\nFix lost turns.\n## Inspectability' : 'Author notes:');
    console.log('Ran npm test on f9b4643, both suites passed (725 tests). Forced a timeout and saw Hook deadline exceeded in hook-events.jsonl.');
  }
} else {
  throw new Error('Expected draft|revise|typo|routine|purge|fix|files <plugin-root> or grade <body.md> ...');
}
