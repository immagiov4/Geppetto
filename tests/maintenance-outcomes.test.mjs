import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { delimiter, resolve } from 'node:path';
import { fixture, put, get, invoke, repo, git } from './helpers.mjs';
import { refreshMaintenanceLauncher, scheduleMaintenance } from '../skills/geppetto-adopt/scripts/maintenance.mjs';
import { reconcileMachine } from '../skills/geppetto-adopt/scripts/machine.mjs';

const fakeWeeklyCodex = (mode = 'success') => `
  const { spawnSync } = require('node:child_process');
  const a = process.argv.slice(2);
  if (a[0] !== 'exec' || !a.includes('--skip-git-repo-check') || a[a.indexOf('--sandbox') + 1] !== 'read-only' || !a.includes('features.shell_tool=false')) process.exit(2);
  const prompt = require('node:fs').readFileSync(0, 'utf8');
  const args = JSON.parse(a.find(value => value.startsWith('mcp_servers=')).match(/args=(\\[.*\\]),default_tools_approval_mode/)[1]);
  const files = JSON.parse(args[6]);
  const mode = ${JSON.stringify(mode)};
  if (mode === 'scope' && (!prompt.includes('Compare content and its consumers') ||
      !prompt.includes('Use the supplied companion inventory') || !prompt.includes('including memory index entries, as citations'))) process.exit(5);
  if (mode === 'large') {
    if (prompt.length > 1048576) process.exit(7);
    const { reports } = JSON.parse(prompt.split('Resolved machine context: ')[1].split('\\n')[0]);
    const { metrics, evidence } = reports[0];
    if (metrics.resourceCount !== 1200 || metrics.resources.length !== 10 || metrics.resources.at(-1).worktreeCount !== 1199) process.exit(8);
    if (evidence.neverReadCount < 1 || 'neverRead' in evidence) process.exit(9);
    console.log(JSON.stringify({ promptOutcomes: evidence.outcomes }));
  }
  const refusesProposal = mode === 'refused-required-and-proposal';
  const refusesRequired = mode === 'refused-required' || refusesProposal;
  if (refusesRequired) args[3] = JSON.stringify(JSON.parse(args[3]).filter(name => name !== 'Read'));
  if (mode === 'missing') args[3] = JSON.stringify(JSON.parse(args[3]).filter(name => name !== 'ProposeExperiments'));
  const requests = [{ jsonrpc: '2.0', id: 1, method: 'tools/list' },
    ...files.map((path, i) => ({ jsonrpc: '2.0', id: i + 2, method: 'tools/call', params: { name: 'Read', arguments: { path } } }))];
  const requiredReadIds = new Set(requests.slice(1).map(request => request.id));
  if (mode === 'retried-required') {
    const refusedArgs = [...args];
    refusedArgs[3] = '[]';
    const denied = spawnSync(process.execPath, refusedArgs, { input: JSON.stringify(requests[1]) + '\\n', encoding: 'utf8', windowsHide: true });
    if (denied.status !== 0 || !JSON.parse(denied.stdout).result.isError) process.exit(6);
  }
  if (mode === 'skipped') requests.pop();
  const optionalReadId = files.length + 2;
  if (['optional', 'corrupt-receipts', 'cleanup-failure'].includes(mode)) requests.push({ jsonrpc: '2.0', id: optionalReadId, method: 'tools/call', params: { name: 'Read', arguments: { path: 'https://example.invalid/item?X-Amz-Signature=synthetic-fixture-secret' } } });
  if (mode !== 'missing') requests.push({ jsonrpc: '2.0', id: optionalReadId + 1, method: 'tools/call', params: { name: 'ProposeExperiments', arguments: { proposals: refusesProposal ? null : [] } } });
  const call = spawnSync(process.execPath, args, { input: requests.map(row => JSON.stringify(row)).join('\\n') + '\\n', encoding: 'utf8', windowsHide: true });
  const rows = call.stdout.trim().split('\\n').map(JSON.parse);
  if (call.status !== 0 || rows[0].result.tools.some(row => row.name === 'ProposeExperiments') !== (mode !== 'missing')) process.exit(3);
  if (rows.slice(1).some(row => row.result.isError && row.id !== optionalReadId && !(refusesRequired && requiredReadIds.has(row.id)))) process.exit(4);
  if (mode === 'corrupt-receipts') {
    require('node:fs').appendFileSync(args[7], '{');
    process.exitCode = 7;
  }
  if (mode === 'cleanup-failure') {
    require('node:fs').writeFileSync(require('node:path').resolve(args[7], '../unexpected-file'), '');
  }
`;

test('launcher records early failures and successful outcomes and skips absent projects', async t => {
 const home=fixture(t), project=fixture(t), missing=resolve(home,'absent');
 await refreshMaintenanceLauncher(home,{path:repo});
 put(home,'.geppetto/machine.json',{jobs:{'curate-skills':{status:'scheduled'}},projects:{[missing]:{codex:'absent-source'},[project]:{codex:repo}}});
 const launcher=resolve(home,'.geppetto/bin/maintenance-launcher.mjs');
 let result=invoke(launcher,['--run','curate-skills','--dry-run'],{home});
 assert.equal(result.status,0,result.stderr); assert.ok(JSON.parse(result.stdout).roots.includes(project));
 assert.match(get(home,'.geppetto/curate-skills.log'),/skipped.*absent/); assert.match(get(home,'.geppetto/curate-skills.log'),/success/);
 result=invoke(launcher,['--run','bogus'],{home}); assert.equal(result.status,1); assert.match(get(home,'.geppetto/unknown.log'),/failure.*Usage/);
});

test('registration from linked worktree records durable main checkout', async t => {
 const home=fixture(t), main=fixture(t), linked=resolve(fixture(t),'linked');
 assert.equal(git(main,['init']).status,0); git(main,['config','user.email','fixture@example.test']); git(main,['config','user.name','Fixture']);
 put(main,'app','fixture'); git(main,['add','.']); git(main,['commit','-m','fixture']); assert.equal(git(main,['worktree','add','-b','linked',linked]).status,0);
 await reconcileMachine(linked,'codex',{path:repo},{home,pluginHooks:true,memoryChoice:'none',scheduler:async()=>null});
 assert.deepEqual(Object.keys(JSON.parse(get(home,'.geppetto/machine.json')).projects),[main]);
});

test('source resolution errors are redacted before package imports', async t => {
  const home = fixture(t);
  await refreshMaintenanceLauncher(home, { path: resolve(home, 'github_pat_fixture123456789', '0.12.2') });
  const result = invoke(resolve(home, '.geppetto/bin/maintenance-launcher.mjs'), ['--run', 'curate-skills'], { home });
  assert.equal(result.status, 1);
  assert.match(get(home, '.geppetto/curate-skills.log'), /failure.*No installed Geppetto maintenance package.*\[REDACTED\]/);
});


test('Windows launcher logs when Node cannot start', { skip: process.platform !== 'win32' }, async t => {
  const home = fixture(t);
  const launcher = '.geppetto/maintenance.vbs';
  await scheduleMaintenance('curate-skills', {
    home, host: 'codex', source: { path: repo }, command: {},
    execute: () => ({ status: 0, stdout: '{"id":"Geppetto-curate-skills","nextRun":"2026-11-23T09:00:00"}' }),
  });
  put(home, launcher, get(home, launcher).replace(process.execPath, resolve(home, 'missing-node.exe')));
  const result = spawnSync('cscript.exe', ['//B', '//Nologo', resolve(home, launcher), 'curate-skills'], { windowsHide: true });
  assert.equal(result.status, 1);
  assert.match(get(home, '.geppetto/curate-skills.log'), /curate-skills failure could not start the Node maintenance launcher/);
});


test('scheduled curation runs Codex from a plain directory with file-only tools and publishes a receipt', t => {
  const home = fixture(t), project = fixture(t);
  put(home, '.geppetto/machine.json', { jobs: { 'curate-skills': { status: 'scheduled' } }, projects: { [project]: {} } });
  put(home, 'node_modules/@openai/codex/bin/codex.js', fakeWeeklyCodex());
  const result = invoke('maintenance.mjs', ['--run', 'curate-skills'], {
    home, cwd: home, env: { PATH: home + delimiter + process.env.PATH },
  });
  assert.equal(result.status, 0, get(home, '.geppetto/curate-skills.log'));
  assert.match(get(home, '.geppetto/curate-skills.log'), /Weekly metrics report:/);
  const check = JSON.parse(get(home, '.geppetto/health.json')).checks['job:curate-skills'];
  assert.equal(check.state, 'ok');
  assert.equal(check.receipt.verified, true);
});

test('weekly curation fits a large resource journal into a Codex request and keeps the full audit', t => {
  const home = fixture(t), project = fixture(t);
  put(home, '.geppetto/machine.json', { jobs: { 'curate-skills': { status: 'scheduled' } }, projects: { [project]: {} } });
  put(home, 'node_modules/@openai/codex/bin/codex.js', fakeWeeklyCodex('large'));
  const unread = '.agents/skills/sample/SKILL.md', read = '.agents/skills/used/SKILL.md';
  put(project, unread, '# Sample');
  put(project, read, '# Used');
  const ts = new Date().toISOString();
  put(project, '.geppetto/config.json', {});
  put(project, '.geppetto/signals.jsonl', [unread, read].map((path, i) =>
    JSON.stringify({ key: 'lesson-' + i, status: 'resolved', reference: 'abc', paths: [path], ts })).join('\n'));
  put(project, '.geppetto/reads.jsonl', { path: resolve(project, read), kind: 'skill', ts, session: 'one' });
  put(project, '.geppetto/metrics.jsonl', Array.from({ length: 1200 }, (_, worktreeCount) =>
    JSON.stringify({ ts, kind: 'resource', key: 'stop', worktreeCount, host: 'x'.repeat(900) })).join('\n'));
  const result = invoke('maintenance.mjs', ['--run', 'curate-skills'], {
    home, cwd: home, env: { PATH: home + delimiter + process.env.PATH },
  });
  const log = get(home, '.geppetto/curate-skills.log');
  assert.equal(result.status, 0, log.slice(-350));
  const audit = JSON.parse(log.split('\n').find(line => line.startsWith('{"reports":')));
  assert.equal(audit.reports[0].metrics.resources.length, 1200);
  const { promptOutcomes } = JSON.parse(log.split('\n').find(line => line.startsWith('{"promptOutcomes":')));
  assert.deepEqual(promptOutcomes, audit.reports[0].evidence.outcomes);
  assert.deepEqual(promptOutcomes.map(change => change.neverRead), [[unread], []]);
});

test('failed scheduled curation publishes non-success health and retains its reason', t => {
  const home = fixture(t), project = fixture(t);
  put(home, '.geppetto/machine.json', { jobs: { 'curate-skills': { status: 'scheduled' } }, projects: { [project]: {} } });
  put(home, 'node_modules/@openai/codex/bin/codex.js', 'process.exitCode = 7; process.stdin.resume();');
  const result = invoke('maintenance.mjs', ['--run', 'curate-skills'], {
    home, cwd: home, env: { PATH: home + delimiter + process.env.PATH },
  });
  assert.equal(result.status, 1, result.stderr);
  const check = JSON.parse(get(home, '.geppetto/health.json')).checks['job:curate-skills'];
  assert.equal(check.state, 'degraded');
  assert.match(check.receipt.reason, /Learning CLI failed \(exit 7\)/);
});

for (const [mode, state, reason, refusals] of [
  ['corrupt-receipts', 'degraded', /Learning CLI failed \(exit 7\)/, 1],
  ['cleanup-failure', 'broken', /ENOTEMPTY/, 1],
  ['refused-required-and-proposal', 'degraded', /Learning CLI failed \(exit 4\)/, 0],
]) test('scheduled curation records the failure for ' + mode, t => {
  const home = fixture(t), project = fixture(t);
  put(home, '.geppetto/machine.json', { jobs: { 'curate-skills': { status: 'scheduled' } }, projects: { [project]: {} } });
  put(home, 'node_modules/@openai/codex/bin/codex.js', fakeWeeklyCodex(mode));
  const result = invoke('maintenance.mjs', ['--run', 'curate-skills'], {
    home, cwd: home, env: { PATH: home + delimiter + process.env.PATH },
  });
  assert.equal(result.status, 1, result.stderr);
  const check = JSON.parse(get(home, '.geppetto/health.json')).checks['job:curate-skills'];
  assert.equal(check.state, state);
  assert.match(check.receipt.reason, reason);
  assert.equal(check.receipt.optionalReadRefusals, refusals);
});

for (const mode of ['missing', 'optional', 'scope', 'skipped', 'refused-required', 'retried-required', 'missing-index']) test(`scheduled curation distinguishes ${mode}`, t => {
  const home = fixture(t), project = fixture(t);
  const memory = fixture(t);
  put(home, '.geppetto/machine.json', { jobs: { 'curate-skills': { status: 'scheduled' } }, projects: { [project]: {} } });
  if (mode === 'missing-index') {
    put(home, '.geppetto/config.json', { memory: { localPath: memory } });
    put(memory, 'index.md', '# Memory');
  }
  put(home, 'node_modules/@openai/codex/bin/codex.js', fakeWeeklyCodex(mode));
  const result = invoke('maintenance.mjs', ['--run', 'curate-skills'], {
    home, cwd: home, env: { PATH: home + delimiter + process.env.PATH },
  });
  const healthy = mode === 'optional' || mode === 'scope';
  assert.equal(result.status, healthy ? 0 : 1, result.stderr);
  const check = JSON.parse(get(home, '.geppetto/health.json')).checks['job:curate-skills'];
  assert.equal(check.state, healthy ? 'ok' : 'degraded');
  assert.equal(check.receipt.reports.length, healthy || mode === 'retried-required' ? 1 : 0);
  if (healthy) {
    assert.equal(check.receipt.optionalReadRefusals, mode === 'optional' ? 1 : 0);
    assert.doesNotMatch(get(home, '.geppetto/curate-skills.log'), /synthetic-fixture-secret/);
  } else assert.match(check.receipt.reason, { missing: /ProposeExperiments/, skipped: /machine\.json/, 'refused-required': /inputs refused:.*machine\.json/, 'retried-required': /inputs refused:.*machine\.json/, 'missing-index': /preferences[/\\]index\.md/ }[mode]);
});


test('curation names unreadable journal evidence and still reports on other projects', t => {
  const home = fixture(t), invalid = fixture(t), valid = fixture(t);
  put(home, '.geppetto/machine.json', { jobs: { 'curate-skills': { status: 'scheduled' } }, projects: { [invalid]: {}, [valid]: {} } });
  put(invalid, '.geppetto/config.json', {});
  put(valid, '.geppetto/config.json', {});
  put(invalid, '.geppetto/signals.jsonl', 'invalid journal row');
  put(home, 'node_modules/@openai/codex/bin/codex.js', fakeWeeklyCodex());
  const result = invoke('maintenance.mjs', ['--run', 'curate-skills'], {
    home, cwd: home, env: { PATH: home + delimiter + process.env.PATH },
  });
  assert.equal(result.status, 1);
  const check = JSON.parse(get(home, '.geppetto/health.json')).checks['job:curate-skills'];
  assert.equal(check.state, 'degraded');
  assert.match(check.receipt.reason, /journal evidence/);
  assert.equal(check.receipt.reports.length, 1);
  assert.ok(check.receipt.reports[0].startsWith(valid));
});


for (const stage of ['package', 'prompt']) test('a launcher failure loading the ' + stage + ' invalidates an earlier healthy receipt', async t => {
  const { heal } = await import('../skills/geppetto-adopt/scripts/heal.mjs');
  const { newCheck } = await import('../skills/geppetto-adopt/scripts/health.mjs');
  const home = fixture(t), name = 'curate-skills', id = 'job:' + name;
  const previous = new Date(Date.now() - 3_600_000).toISOString();
  put(home, '.geppetto/machine.json', { projects: {}, hooks: {}, jobs: { [name]: { status: 'scheduled' } } });
  put(home, '.geppetto/health.json', { v: 1, writtenAt: previous, checks: { [id]: {
    ...newCheck(), state: 'ok', outcome: 'done', lastRun: previous, lastOk: previous, receipt: { verified: true },
  } } });
  const source = stage === 'package' ? resolve(home, 'missing', '0.29.6') : fixture(t);
  if (stage === 'prompt') put(source, 'skills/geppetto-adopt/scripts/maintenance.mjs',
    "export async function main() { throw new Error('Memory prompt missing'); }");
  await refreshMaintenanceLauncher(home, { path: source });
  assert.equal(invoke(resolve(home, '.geppetto/bin/maintenance-launcher.mjs'), ['--run', name], { home }).status, 1);
  assert.equal(invoke(resolve(home, '.geppetto/bin/maintenance-launcher.mjs'), ['--run', name, '--dry-run'], { home }).status, 1);
  await reconcileMachine(home, 'codex', { path: repo }, { home, memoryChoice: 'none', pluginHooks: true, scheduler: async () => null });
  await heal({ home });
  const result = JSON.parse(get(home, '.geppetto/health.json')).checks[id];
  assert.equal(result.state, 'broken');
  assert.match(result.escalation, /launcher.*could not start/i);
});
