import { rmSync, mkdirSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture, put, get, git, invoke, config } from './helpers.mjs';
import { handleEvent, recordTurn } from '../skills/geppetto-adopt/scripts/hook.mjs';
import { projectDataPath } from '../skills/geppetto-adopt/scripts/project-records.mjs';
const plain = { requirements: { changes: false }, feedback: { applies: false }, frustration: { applies: false } };
async function setup(t, frustration = true) {
  const cwd = fixture(t); git(cwd, ['init','-q']); git(cwd,['config','user.name','Fixture']); git(cwd,['config','user.email','fixture@example.invalid']);
  put(cwd,'AGENTS.md','# Rules\n'); put(cwd,'.geppetto/config.json',{...config(),hooks:{reviewGate:{enabled:true,threshold:1000},learnNudge:{enabled:false}}}); git(cwd,['add','.']); git(cwd,['commit','-qm','baseline']);
  const send = (kind, extra={}) => handleEvent({cwd,session_id:'same',turn_id:'turn',hook_event_name:kind,...extra});
  const record = value => invoke('hook.mjs',['--record-turn',JSON.stringify(value),'--session','same','--turn','turn'],{cwd});
  await send('UserPromptSubmit'); assert.equal(record({...plain,frustration: frustration ? {applies:true,cause:'Repeated concrete mistake.',prevention:'Correct the owning instruction.'} : {applies:false}}).status,0);
  return {cwd,send,record};
}
for (const outcome of ['lesson','covered','one-off','blocked']) test(`frustration closes with ${outcome} and records its evidence`,async t=>{
  const {cwd,send,record}=await setup(t); if(outcome==='lesson')put(cwd,'AGENTS.md','# Rules\nVerify the actual saved file before reporting success.\n');
  const learning={outcome,reason:'The saved file must be inspected before delivery.',...(['lesson','covered'].includes(outcome)?{path:'AGENTS.md'}:{}),...(outcome==='blocked'?{path:'external-owner',key:'saved-file-check'}:{})};
  const result=record({learning});assert.equal(result.status,0,result.stderr); assert.notEqual((await send('Stop')).decision,'block');
  const events=get(cwd,projectDataPath(cwd,'hook-events.jsonl')).trim().split('\n').map(JSON.parse); assert.equal(events.filter(e=>e.hook==='learningOutcome'&&e.outcome===outcome).length,1);
  assert.equal(record({learning}).status,0); assert.equal(get(cwd,projectDataPath(cwd,'hook-events.jsonl')).trim().split('\n').map(JSON.parse).filter(e=>e.hook==='learningOutcome').length,1);
  if(outcome==='blocked')assert.equal(JSON.parse(get(cwd,projectDataPath(cwd,'signals.jsonl'))).status,'open');
});
for(const unchanged of [false,true])test(`Codex Stop stays blocked for ${unchanged?'unchanged lesson owner':'missing outcome'}`,async t=>{
 const {send,record}=await setup(t);if(unchanged)assert.equal(record({learning:{outcome:'lesson',path:'AGENTS.md',reason:'Inspect the actual saved file.'}}).status,0);
 const first=await send('Stop');assert.equal(first.decision,'block');assert.match(first.reason,/--record-turn/);assert.equal((await send('Stop',{stop_hook_active:true})).decision,'block');
});
test('plain steering needs no learning outcome',async t=>{const {send}=await setup(t,false);assert.notEqual((await send('Stop')).decision,'block');});
test('an outcome check error lets Stop end and writes a diagnostic',async t=>{
 const {cwd,send,record}=await setup(t);assert.equal(record({learning:{outcome:'lesson',path:'AGENTS.md',reason:'Inspect the actual saved file.'}}).status,0);rmSync(resolve(cwd,'AGENTS.md'));mkdirSync(resolve(cwd,'AGENTS.md'));
 const result=await send('Stop');assert.notEqual(result.decision,'block');assert.match(get(cwd,projectDataPath(cwd,'hook-events.jsonl')),/error/);
});
import { appendFile } from 'node:fs/promises';
const message = text => JSON.stringify({type:'response_item',payload:{role:'user',content:[{type:'input_text',text}]}})+'\n';
test('Claude Stop retries keep an accepted outcome through hook and T3 notifications', async t => {
  const { cwd, send } = await setup(t, false);
  const transcript = resolve(fixture(t), 'claude.jsonl');
  const claudeUser = (content, metadata = {}) =>
    JSON.stringify({ type: 'user', message: { role: 'user', content }, ...metadata }) + '\n';
  const claude = { harness: 'claude', turn_id: undefined, transcript_path: transcript };
  put(cwd, transcript, claudeUser('The draft was lost again.'));
  await send('UserPromptSubmit', claude);
  const record = value => recordTurn(cwd, 'same', undefined, value);
  const complaint = { ...plain, frustration: { applies: true, cause: 'Repeated loss of a draft.', prevention: 'Preserve the latest draft.' } };
  assert.deepEqual(await record(complaint), complaint);
  const blocked = await send('Stop', claude);
  assert.match(blocked.reason, /Frustration needs a learning outcome/);

  const learning = { outcome: 'covered', path: 'AGENTS.md', reason: 'The existing rules cover draft preservation.' };
  await record({ learning });
  await appendFile(transcript, claudeUser([{ type: 'text', text: blocked.reason }], { isMeta: true, rowSource: 'hook' }));
  assert.notEqual((await send('Stop', { ...claude, stop_hook_active: true })).decision, 'block');
  const events = () => get(cwd, projectDataPath(cwd, 'hook-events.jsonl')).trim().split('\n').map(JSON.parse);
  assert.equal(events().filter(row => row.hook === 'learningOutcome' && row.outcome === 'covered').length, 1);

  const notification = '[T3 Code: the agent in T3 thread "fixture" sent this message, not the user.]\n\nA review completed.';
  await appendFile(transcript, claudeUser(notification, { entrypoint: 't3-code', promptSource: 'sdk' }));
  await send('UserPromptSubmit', claude);
  assert.notEqual((await send('Stop', claude)).decision, 'block');
  assert.equal(events().filter(row => row.hook === 'learningOutcome').length, 1);
  assert.equal(events().filter(row => row.status === 'user-message').length, 0);
  await assert.rejects(() => record({ learning: { ...learning, reason: 'A different reason would replace the original outcome.' } }),
    /already has an outcome/);

  await appendFile(transcript, claudeUser('The same draft was lost again.'));
  await send('UserPromptSubmit', claude);
  assert.deepEqual(await record(complaint), complaint);
  await appendFile(transcript, claudeUser(notification, { entrypoint: 't3-code', promptSource: 'sdk' }));
  await send('UserPromptSubmit', claude);
  assert.notEqual((await send('Stop', claude)).decision, 'block', 'a notification cannot issue the first block for a complaint');
  await appendFile(transcript, claudeUser('I am still waiting for the correction.'));
  await send('UserPromptSubmit', claude);
  assert.deepEqual(await record(complaint), complaint);
  assert.match((await send('Stop', claude)).reason, /Frustration needs a learning outcome/);
});

test('a complaint recorded while its transcript row is incomplete still gates Stop', async t => {
  const { cwd, send, record } = await setup(t, false);
  const transcript = resolve(fixture(t), 'claude.jsonl');
  put(cwd, transcript, message('Initial message'));
  const event = { transcript_path: transcript };
  await send('UserPromptSubmit', event);
  const complaintRow = message('The same draft was lost again.');
  await appendFile(transcript, complaintRow.slice(0, -1));
  await send('UserPromptSubmit', event);
  const complaint = { ...plain, frustration: { applies: true, cause: 'Repeated loss of a draft.', prevention: 'Preserve the latest draft.' } };
  assert.equal(record(complaint).status, 0);
  await appendFile(transcript, '\n');
  assert.match((await send('Stop', event)).reason, /Frustration needs a learning outcome/);
});

test('a new user message cannot reuse a prior outcome or pre-existing dirty lesson',async t=>{
 const {cwd,send,record}=await setup(t);const transcript=cwd+'/chat.jsonl';put(cwd,'chat.jsonl',message('Initial complaint'));await send('PreToolUse',{transcript_path:transcript,tool_name:'Read',tool_input:{}});
 put(cwd,'AGENTS.md','# Rules\nInspect the actual saved file.\n');assert.equal(record({learning:{outcome:'lesson',path:'AGENTS.md',reason:'Check the written result.'}}).status,0);assert.notEqual((await send('Stop',{transcript_path:transcript})).decision,'block');
 await appendFile(transcript,message('You repeated the same mistake.'));await send('PreToolUse',{transcript_path:transcript,tool_name:'Read',tool_input:{}});
 assert.equal(record({...plain,frustration:{applies:true,cause:'Repeated the saved-file mistake.',prevention:'Inspect the actual saved file.'}}).status,0);
 assert.equal((await send('Stop',{transcript_path:transcript})).decision,'block');assert.equal(record({learning:{outcome:'lesson',path:'AGENTS.md',reason:'Check the written result.'}}).status,0);assert.equal((await send('Stop',{transcript_path:transcript})).decision,'block');
 const events=get(cwd,projectDataPath(cwd,'hook-events.jsonl')).trim().split('\n').map(JSON.parse);assert.equal(events.filter(e=>e.hook==='learningOutcome').length,1,'unchanged dirty file is not counted as a new lesson');
});
test('manual signal closure retains reference and reason and a later occurrence reopens it',async t=>{
 const {cwd}=await setup(t,false);const observe=session=>invoke('signal.mjs',['Inspect actual saves','--key','saved-file','--session',session,'--category','workflow','--source','agent'],{cwd});assert.equal(observe('one').status,0);assert.equal(observe('two').status,0);
 const result=invoke('signal.mjs',['--close','saved-file','--reference','https://example.invalid/pull/1','--reason','Merged the owning instruction.'],{cwd});assert.equal(result.status,0,result.stderr);assert.deepEqual(JSON.parse(invoke('signal.mjs',['--list'],{cwd}).stdout),[]);assert.equal(observe('three').status,0);assert.deepEqual(JSON.parse(invoke('signal.mjs',['--list'],{cwd}).stdout),['saved-file']);
});
test('installer removes obsolete lock and companion temporary files only in its selected home',t=>{
 const cwd=fixture(t),home=fixture(t);put(home,'.geppetto/learn.lock','51428');put(home,'.geppetto/integrations.md.123.tmp','old');put(home,'.geppetto/worktrees/unread/lesson.md','Unread lesson');
 const result=invoke('install.mjs',['--target','claude','--project',cwd],{cwd,home});assert.equal(result.status,0,result.stderr);assert.equal(invoke('signal.mjs',['--list'],{cwd}).status,0);
 assert.throws(()=>get(home,'.geppetto/learn.lock'),/ENOENT/);assert.throws(()=>get(home,'.geppetto/integrations.md.123.tmp'),/ENOENT/);assert.equal(get(home,'.geppetto/worktrees/unread/lesson.md'),'Unread lesson');
});
test('blocked agent friction preserves configured categories and agent provenance',async t=>{
 const {cwd,send,record}=await setup(t,false);const cfg=JSON.parse(get(cwd,'.geppetto/config.json'));cfg.categories=[{id:'custom',definition:'A custom observation class.',score:'Count confirmed episodes.'}];put(cwd,'.geppetto/config.json',cfg);
 assert.equal(record({learning:{outcome:'blocked',path:'external-owner',reason:'The external repository is read-only here.',key:'external-rule'}}).status,0);await send('Stop');
 const row=JSON.parse(get(cwd,projectDataPath(cwd,'signals.jsonl')));assert.equal(row.source,'agent');assert.equal(row.category,'other');assert.equal(row.evidence,'external-owner');
});
test('an eligible signal closes with the same in-turn outcome command',async t=>{
 const {cwd,send,record}=await setup(t,false);const signal=invoke('signal.mjs',['Inspect saves','--key','save-check','--session','prior','--category','workflow','--source','agent'],{cwd});assert.equal(signal.status,0);
 assert.equal(record({learning:{outcome:'covered',path:'AGENTS.md',reason:'The existing rule owns this requirement.',key:'save-check'}}).status,0);await send('Stop');
 assert.deepEqual(JSON.parse(invoke('signal.mjs',['--list'],{cwd}).stdout),[]);
});
test('a Git-ignored file cannot be the lesson owner', async t => {
  const { cwd, send, record } = await setup(t);
  put(cwd, 'LOCAL.md', 'Private notes.\n'); put(cwd, '.git/info/exclude', 'LOCAL.md\n');
  assert.equal(record({ learning: { outcome: 'lesson', path: 'LOCAL.md', reason: 'Inspect the actual saved file.' } }).status, 0);
  const first = await send('Stop'); assert.equal(first.decision, 'block'); assert.match(first.reason, /ignored by Git/);
});

function commitMemoryLesson(memory, path) {
  const name = relative(memory, path);
  const result = git(memory, ['add', '--', name]);
  assert.equal(result.status, 0, result.stderr);
  const commit = git(memory, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    'commit', '-qm', 'Save the fixture lesson', '-m', 'Memory-Event: save', '--only', '--', name]);
  assert.equal(commit.status, 0, commit.stderr);
}

test('Codex can verify a change to its personal instructions without admitting other external files', async t => {
  const home = resolve(fixture(t), process.platform === 'win32' ? 'Codex' : 'Codex\\Home');
  const path = resolve(home, 'AGENTS.md');
  put(home, 'AGENTS.md', 'Personal rule.\n');
  put(home, 'other.md', 'Unrelated.\n');
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  t.after(() => { process.env.CODEX_HOME = previous; });
  const { cwd, send } = await setup(t);
  const save = path => invoke('hook.mjs', ['--record-turn', JSON.stringify({
    learning: { outcome: 'lesson', path, reason: 'The personal rule applies across projects.' },
  }), '--session', 'same', '--turn', 'turn'], { cwd, env: { CODEX_HOME: home } });
  assert.equal(save(resolve(home, 'other.md')).status, 2);
  const result = save(process.platform === 'win32' ? path.toLowerCase() : path);
  assert.equal(result.status, 0, result.stderr);
  assert.match((await send('Stop')).reason, /did not change/);
  rmSync(path);
  assert.match((await send('Stop')).reason, /could not be verified/);
  put(home, 'AGENTS.md', 'Personal rule.\nCheck the saved file.\n');
  assert.notEqual((await send('Stop')).decision, 'block');
  const events = get(cwd, projectDataPath(cwd, 'hook-events.jsonl'));
  assert.match(events, /"hook":"learningOutcome"/);
  assert.match(events, /\$CODEX_HOME\/AGENTS\.md/);
  assert.doesNotMatch(events, /Personal rule/);
});

test('finishing a partial message keeps personal instruction evidence from that message only', async t => {
  const home = fixture(t);
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  t.after(() => { process.env.CODEX_HOME = previous; });
  const path = resolve(home, 'AGENTS.md');
  put(home, 'AGENTS.md', 'Original.\n');
  const { cwd, send } = await setup(t, false);
  const event = { transcript_path: resolve(fixture(t), 'chat.jsonl') };
  put(cwd, event.transcript_path, message('Initial message'));
  await send('UserPromptSubmit', event);
  await appendFile(event.transcript_path, message('Preserve the draft.').slice(0, -1));
  await send('UserPromptSubmit', event);
  put(home, 'AGENTS.md', 'Preserve the draft.\n');
  const result = invoke('hook.mjs', ['--record-turn', JSON.stringify({
    learning: { outcome: 'lesson', path, reason: 'Protect the draft across projects.' },
  }), '--session', 'same', '--turn', 'turn'], { cwd, env: { CODEX_HOME: home } });
  assert.equal(result.status, 0, result.stderr);
  await appendFile(event.transcript_path, '\n');
  assert.notEqual((await send('Stop', event)).decision, 'block');
  assert.match(get(cwd, projectDataPath(cwd, 'hook-events.jsonl')), /"hook":"learningOutcome"/);
});

test('a configured memory bucket can own a lesson and unchanged external owners still need evidence', async t => {
  const { cwd, record } = await setup(t);
  const memory = fixture(t);
  git(memory, ['init', '-q']);
  const path = resolve(memory, 'buckets/workflow/notes.md');
  put(memory, 'buckets/workflow/notes.md', 'Existing rule.\n');
  put(memory, 'index.md', '| Bucket | Scope | Holds |\n| --- | --- | --- |\n| [workflow](buckets/workflow/index.md) | global | Workflow rules |\n');
  put(cwd, '.geppetto/machine.json', { memory: { localPath: memory, repo: memory } });
  const send = kind => handleEvent({ cwd, session_id: 'same', turn_id: 'next', hook_event_name: kind }, { home: cwd });
  await send('UserPromptSubmit');
  const save = value => invoke('hook.mjs', ['--record-turn', JSON.stringify(value), '--session', 'same', '--turn', 'next'], { cwd });
  assert.equal(save({ ...plain, frustration: { applies: true, cause: 'Repeated mistake.', prevention: 'Record the shared rule.' } }).status, 0);
  const learning = { outcome: 'lesson', path, reason: 'The shared bucket owns this cross-session rule.' };
  const result = save({ learning });
  assert.equal(result.status, 0, result.stderr);
  assert.match((await send('Stop')).reason, /did not change/);
  put(memory, 'buckets/workflow/notes.md', 'Existing rule.\nCheck the actual saved file.\n');
  commitMemoryLesson(memory, path);
  assert.notEqual((await send('Stop')).decision, 'block');
  assert.equal(record({ learning: { ...learning, outcome: 'covered', path: resolve(fixture(t), 'outside.md') } }).status, 2);
});

test('lessons can use linked and global memory buckets and reject unrelated project buckets', async t => {
  const { cwd } = await setup(t);
  const memory = fixture(t);
  git(memory, ['init', '-q']);
  put(memory, 'index.md', '| Bucket | Scope | Holds |\n| --- | --- | --- |\n' +
    ['linked', 'unlinked', 'shared'].map(bucket => `| [${bucket}](buckets/${bucket}/index.md) | ${bucket === 'shared' ? 'global' : 'project'} | Fixture |\n`).join(''));
  put(cwd, '.geppetto/machine.json', { memory: { localPath: memory, repo: memory } });
  const configPath = '.geppetto/config.json';
  put(cwd, configPath, { ...JSON.parse(get(cwd, configPath)), memory: { buckets: ['linked'] } });
  for (const [bucket, allowed] of [['unlinked', false], ['linked', true], ['shared', true]]) {
    const path = resolve(memory, 'buckets', bucket, 'index.md');
    put(memory, path, 'Existing rule.\n');
    const send = kind => handleEvent({ cwd, session_id: bucket, turn_id: 'turn', hook_event_name: kind }, { home: cwd });
    await send('UserPromptSubmit');
    put(memory, path, 'Existing rule.\nInspect the result after saving.\n');
    const learning = { outcome: 'lesson', path, reason: 'The memory bucket owns the shared procedure.' };
    const record = invoke('hook.mjs', ['--record-turn', JSON.stringify({ learning }), '--session', bucket, '--turn', 'turn'], { cwd });
    assert.equal(record.status, allowed ? 0 : 2, bucket + ': ' + record.stderr);
    if (allowed) {
      commitMemoryLesson(memory, path);
      assert.deepEqual(await send('Stop'), {});
    }
  }
});

test('an unknown learning field reports the accepted fields', async t => {
  const { record } = await setup(t);
  const result = record({ learning: { outcome: 'lesson', owner: 'AGENTS.md' } });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Unknown learning\.owner.*outcome, path, reason, key/);
});
