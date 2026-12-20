import { stateRoot } from './project-records.mjs';
import { screenCredentialsMismatch, screenRunMismatch, screenChoiceReminder, screenSourceStatus } from './screen-config.mjs';
import { weeklyReportNotice } from './weekly-report.mjs';
import { updateNotice } from './update-check.mjs';
import { captureResources } from './resource-metrics.mjs';
import { readFileSync, statSync } from 'node:fs';
import { open, readFile, writeFile, unlink, lstat, mkdir, mkdtemp, readlink, realpath, rm } from 'node:fs/promises';
import { resolve, relative, matchesGlob, dirname } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { completedReviewSession, reviewMaterialSeal } from './review-evidence.mjs';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { commandSignal, remainingCommandTime, withCommandDeadline, cli, isMain, hookMain, run, UsageError, projectRoot, remapProjectAlias, userHome, jsonFile, atomicJson, ignoreLocalFiles, gitOutput, reviewGateDefaults, parseArgs, claimFile, appendRecord, recordContext, exists, contained, rejectSymlinks } from './common.mjs';
import { hookWorkBudgetMs, messageCheckpoint, withTurnLock, turnStatePath, readTurnState, decisionPath, currentDecision } from './turn-messages.mjs';
import { logHookEvent, logReads } from './hook-events.mjs';
import { beginFeedback, checkFeedback, feedbackEnabled, observeFeedback } from './feedback-classifier.mjs';
import { compileIntegrations } from './maintenance.mjs';
import { healthContext } from './health.mjs';
import { redact, localRecords, signalArchive, resolveSignals, redactValue, learningPolicy } from './signal.mjs';
import { learningEvent, learningFields } from './learn-nudge.mjs';
import { memorySettings } from './memory-config.mjs';
import { memoryCatalog } from './memory-index.mjs';
import { nativeMemoryEvent, handleMemoryEvent, memorySyncGate } from './memory-hook.mjs';
import { placeholderReason } from './gate-sections.mjs';
import { turnPolicy, decisionFields, toolCommand, toolName, nativeFileTool, implementationDelegate, modifyingTool, publicationTarget, reviewDispatch, reviewResult, isShellTool, commandSegments, commandArgs, userTurnDecision } from './turn-checks.mjs';
import { beginReviewFeedback, checkpointHint, checkpoints, confirmReviewFeedback, feedbackReminder, logReviewFeedback, matchesReviewRead, pendingReviewFeedback, readReviewFeedback, receiveReviewFeedback, requestReviewFeedback, resetReviewFeedback, resolveReviewFeedback, reviewToolFailed } from './review-feedback.mjs';
import { isAntigravityEvent, normalizeAntigravityEvent, handleAntigravityEvent } from './antigravity.mjs';
function sectionFeedback(body, cwd, runCommand) {
  const result = runCommand(process.execPath, [fileURLToPath(new URL('./gate-sections.mjs', import.meta.url)), '--pr', '-'], { cwd, input: body });
  if (result.status === 0) return 'Geppetto: PR sections pass.';
  return `Geppetto PR feedback: ${redact(result.stderr?.trim() || result.error?.message || 'Section check failed')}. Update the PR body before publishing; CI repeats this check.`; }
const digest = text => createHash('sha256').update(text).digest('hex');
const hasTurnDecision = (staged, state) => staged?.epoch === state.epoch ||
  (staged && state.epoch !== state.userEpoch && staged.userEpoch === state.userEpoch);
const credentialsBlockPath = (path, state) => `${path}.${state.userEpoch}.credentials`;
const fingerprintLineLength = digest('').length + 1;
const currentState = state => state && typeof state.turn === 'string' && typeof state.epoch === 'string' && typeof state.worktree === 'string' && typeof state.base === 'string' && typeof state.snapshot === 'string' ? state : null;
const completesPendingMessage = (state, checkpoint) => state.pendingMessage !== undefined &&
  state.pendingMessage === checkpoint.userPosition && state.promptCursor?.path === checkpoint.cursor.path &&
  state.promptCursor.identity === checkpoint.cursor.identity;
async function worktreeFingerprint(root) {
  const status = gitOutput(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', '.', ':(exclude).geppetto/.gitignore'], { trim: false }); const gitRoot = gitOutput(root, ['rev-parse', '--show-toplevel']), hash = createHash('sha256').update(status), entries = status.split('\0').filter(Boolean);
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i], name = entry.slice(3); if (/[RC]/.test(entry.slice(0, 2))) i++; const stat = await lstat(resolve(gitRoot, name), { bigint: true }).catch(error => { if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error; });
    if (stat) hash.update(`${name}\0${stat.size}\0${stat.mtimeNs}\0${stat.ctimeNs}\n`);
  } return hash.digest('hex');
}
async function learningFile(root, name) {
  const path = resolve(root, name);
  if (!contained(root, path) || name.startsWith('.geppetto/hook-state/')) return;
  try {
    if (!(await lstat(path)).isFile()) return;
    await rejectSymlinks(path);
    const file = await open(path, 'r');
    try {
      // Size and read the same opened file, even across a rename or append.
      const { size } = await file.stat();
      if (!size) return digest('');
      const hash = createHash('sha256');
      const stream = file.createReadStream({ end: size - 1, autoClose: false, signal: commandSignal() });
      for await (const chunk of stream) hash.update(chunk);
      return hash.digest('hex');
    } finally { await file.close(); }
  } catch (error) {
    if (error.message?.endsWith('Reconcile symbolic link before writing')) return;
    if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
  }
}
async function learningFiles(root) {
  const files = {}, batchSize = 8;
  const names = gitOutput(root, ['ls-files', '-c', '-o', '--exclude-standard', '-z'], { trim: false }).split('\0').filter(Boolean);
  for (let i = 0; i < names.length; i += batchSize) {
    remainingCommandTime();
    // Drain in-flight reads before releasing the turn lock, even on failure. Keep Git order.
    const batch = names.slice(i, i + batchSize);
    const results = await Promise.allSettled(batch.map(name => learningFile(root, name)));
    for (const [index, result] of results.entries()) {
      if (result.status === 'rejected') throw result.reason;
      if (result.value) files[batch[index].replaceAll('\\', '/')] = result.value;
    }
  }
  return files;
}
async function personalInstructions() {
  const path = resolve(nativeReviewHome(), 'AGENTS.md');
  try {
    await rejectSymlinks(path);
    if ((await lstat(path)).isFile()) return { path, hash: digest(await readFile(path, { signal: commandSignal() })) };
  } catch (error) {
    if (error.code === 'ENOENT') return { path, hash: null };
    if (!error.message?.endsWith('Reconcile symbolic link before writing')) console.error('Geppetto personal instructions unavailable:', error.code);
  }
  return null;
}
async function learningBaselines(root, home, gitProject, harness) {
  const memoryRoot = (await memorySettings(root, home))?.localPath;
  return {
    codexInstructions: harness === 'codex' ? await personalInstructions() : null,
    learningFiles: gitProject ? await learningFiles(root) : null,
    memoryRoot,
    memoryLearningFiles: memoryRoot && run('git', ['rev-parse', '--is-inside-work-tree'], { cwd: memoryRoot }).status === 0
      ? await learningFiles(memoryRoot) : null,
  };
}
async function learningOwner(root, path, state, home) {
  const absolute = resolve(root, path);
  const memory = await memorySettings(root, home);
  const owner = memory?.localPath && contained(memory.localPath, absolute) ? memory.localPath :
    contained(root, absolute) ? root : null;
  const personal = state.codexInstructions?.path;
  if (!owner && personal && !relative(personal, absolute) && !relative(personal, resolve(nativeReviewHome(), 'AGENTS.md'))) {
    await rejectSymlinks(personal);
    return { absolute: personal, personal: true };
  }
  if (!owner || !contained(owner, absolute)) throw new UsageError('Use a project owner, a permitted memory file or the active Codex personal AGENTS.md.');
  const name = relative(owner, absolute).replaceAll('\\', '/');
  if (!name || name.split('/').some(part => part.toLowerCase() === '.git')) throw new UsageError('Learning owner must be a file outside Git metadata.');
  await rejectSymlinks(absolute);
  const canonical = await realpath(absolute);
  const canonicalName = relative(owner, canonical).replaceAll('\\', '/');
  const [directory, bucket] = canonicalName.split('/');
  const isBucket = process.platform === 'win32' ? directory.toLowerCase() === 'buckets' : directory === 'buckets';
  if (owner !== root && isBucket && !memory.buckets.includes(bucket)) {
    const catalog = await memoryCatalog(memory).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    if (!catalog.some(entry => entry.name === bucket && entry.scope === 'global')) {
      throw new UsageError('Use a global memory bucket or one linked to this project.');
    }
  }
  return { absolute: canonical, owner, name: canonicalName };
}
const episodeLearning = (state, staged) => (staged?.userEpoch === state.userEpoch &&
  staged?.pendingMessage === state.pendingMessage ? staged?.learningOutcome : undefined) ??
  (state.learningPendingMessage === state.pendingMessage ? state.learningOutcome : undefined);

async function validateLearning(root, existingOutcome, learning, state) {
  if (!learning || typeof learning !== 'object' || Array.isArray(learning)) throw new UsageError('learning must be an object.');
  const unknown = Object.keys(learning).find(key => !learningFields.includes(key));
  if (unknown !== undefined) throw new UsageError(`Unknown learning.${unknown} field. Accepted fields: ${learningFields.join(', ')}.`);
  if (!['lesson', 'covered', 'one-off', 'blocked'].includes(learning.outcome)) throw new UsageError('learning.outcome must be lesson, covered, one-off, or blocked.');
  if (typeof learning.reason !== 'string' || /[\r\n]/.test(learning.reason) || placeholderReason(learning.reason)) throw new UsageError('learning.reason needs a meaningful one-line reason.');
  if ((learning.outcome === 'blocked' || learning.key !== undefined) &&
      (typeof learning.key !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(learning.key))) throw new UsageError('learning.key must be a signal slug.');
  if ((learning.outcome !== 'one-off' || learning.path !== undefined) &&
      (typeof learning.path !== 'string' || !learning.path.trim())) throw new UsageError('learning.path needs its owner path.');
  if (['lesson', 'covered'].includes(learning.outcome)) {
    try {
      const { absolute, owner, name, personal } = await learningOwner(root, learning.path, state);
      if (!(await lstat(absolute)).isFile()) throw new UsageError('The owner must be a file.');
      learning = { ...learning, path: personal ? absolute : owner === root ? name : absolute.replaceAll('\\', '/') };
    } catch (error) {
      if (['ENOENT', 'ENOTDIR'].includes(error.code)) throw new UsageError('learning.path must name an existing file.');
      if (error.message?.endsWith('Reconcile symbolic link before writing')) throw new UsageError('learning.path must avoid symbolic links and junctions.');
      if (error instanceof UsageError) throw new UsageError(`learning.path: ${error.message}`);
      throw error;
    }
  }
  if (existingOutcome) {
    const recorded = { ...existingOutcome };
    delete recorded.signalId;
    if (!isDeepStrictEqual(recorded, learning)) throw new UsageError('learning already has an outcome for this user message.');
    return existingOutcome;
  }
  if (state.harness === 'hermes' && learning.key && learning.outcome !== 'blocked') {
    let signalId = null;
    try { signalId = (await signalArchive(root)).find(row => row.key === learning.key && row.status === 'open')?.id ?? null; }
    catch (error) { console.error('Geppetto learning signal diagnostic:', redact(error.message)); }
    return { ...learning, signalId };
  }
  return learning;
}
async function finishLearning(root, state, statePath, event, learning, staged) {
  if (!learning) return;
  const { signalId, ...outcome } = learning;
  if (outcome.path && resolve(root, outcome.path) === state.codexInstructions?.path) outcome.path = '$CODEX_HOME/AGENTS.md';
  const ts = new Date().toISOString();
  if (learning.outcome === 'blocked') {
    const decision = userTurnDecision({ decisions: staged?.decisions.slice(staged.userDecisionIndex ?? 0) }), source = decision?.frustration?.applies || decision?.feedback?.applies ? 'user' : 'agent';
    const prior = (await signalArchive(root)).find(row => row.key === learning.key), categories = learningPolicy(await jsonFile(resolve(root, '.geppetto/config.json'), {})).categories;
    await appendRecord(root, 'signals', redactValue({ key: learning.key, text: `${learning.path}: ${learning.reason}`, session: event.session_id, turn: state.turn, source, category: prior?.category ?? (categories.some(row => row.id === 'workflow') ? 'workflow' : 'other'), evidence: learning.path, status: 'open', id: randomUUID(), ts, transcript_path: state.transcript_path }));
  }
  else if (learning.key) {
    const signal = (await signalArchive(root)).find(row => row.key === learning.key); if (!signal || signal.status !== 'open') throw new UsageError('Learning key must name an open signal.');
    if (signalId !== undefined && signalId !== signal.id) throw new UsageError('Learning key no longer identifies the signal recorded in this turn.');
    await resolveSignals(root, [learning.key], { reference: `${event.session_id}:${state.turn}`, reason: learning.reason, paths: outcome.path ? [outcome.path] : [], through: { [learning.key]: signal.id } });
  }
  state.learningRecorded = true; await atomicJson(statePath, state);
  await logHookEvent(root, { hook: 'learningOutcome', ...redactValue(outcome), userEpoch: state.userEpoch ?? 'initial', ts, modelCalls: 0 }, event);
}
async function learningGate(root, state, statePath, event, staged, home) {
  if (state.learningRecorded || state.notificationWake) return {};
  const marker = `${statePath}.${digest(state.userEpoch ?? state.turn)}.learning-blocked`;
  const retry = await exists(marker);
  const currentAssessment = staged?.userEpoch === state.userEpoch ? staged : undefined;
  const outcome = currentAssessment?.learningOutcome ?? state.learningOutcome;
  const frustration = currentAssessment?.decisions.slice(currentAssessment.userDecisionIndex ?? 0).some(row => row.decision.frustration?.applies);
  let reason = frustration && !outcome ? 'Frustration needs a learning outcome in this turn.' : '';
  if (outcome?.outcome === 'lesson' && resolve(root, outcome.path) === state.codexInstructions?.path) {
    const current = await personalInstructions();
    if (!current?.hash || relative(current.path, state.codexInstructions.path) || current.hash === state.codexInstructions.hash)
      reason = 'The personal lesson owner did not change or could not be verified in this user turn.';
  } else if (outcome?.outcome === 'lesson') {
    const { absolute, owner, name } = await learningOwner(root, outcome.path, state, home);
    const baseline = owner === root ? state.learningFiles : owner === state.memoryRoot ? state.memoryLearningFiles : null;
    if (!baseline || digest(await readFile(absolute)) === baseline[name]) reason = 'The lesson owner did not change in this user turn.';
    else if (!(name in baseline) && run('git', ['check-ignore', '-q', '--', name], { cwd: owner }).status === 0) reason = 'The lesson owner is ignored by Git; write the lesson in a shared file.';
  }
  if (!reason) {
    await finishLearning(root, state, statePath, event, outcome, currentAssessment);
    if (frustration) await logHookEvent(root, { hook: 'learningGate', status: 'closed', disposition: 'outcome', retry }, event);
    return {};
  }
  const strict = event.harness === 'codex';
  if (strict && overrideFor(state, 'stop')) {
    await logHookEvent(root, { hook: 'learningGate', status: 'override', disposition: 'override', retry }, event);
    return {};
  }
  const first = (strict || !event.stop_hook_active) && await claimFile(marker);
  const block = strict || first;
  await logHookEvent(root, { hook: 'learningGate', status: block ? 'block' : 'second-stop', disposition: block ? (first ? 'denied' : 'retry-denied') : 'unresolved', retry, reason, modelCalls: 0 }, event);
  return block ? { decision: 'block', reason: `${reason} Update the responsible instruction or memory file, then record ${recordCommand(event.session_id, state.turn)} with {"learning":{"outcome":"lesson|covered|one-off|blocked","path":"<owner>","reason":"<why>","key":"<signal-key when blocked or closing a signal>"}}. A lesson names a file changed now; covered names an existing rule; one-off explains why it cannot recur; blocked names the inaccessible owner and requires a key.${strict ? ` For an explicit override, run ${overrideCommand(event, state, 'stop')} with the real reason.` : ''}` } : {};
}
async function sessionStart(event, options) {
  let memory = await handleMemoryEvent(event, options); if (!event.session_id) return memory; const root = await projectRoot(event.cwd ?? '.');
  const update = await updateNotice(root, { ...options, harness: event.harness });
  const adopted = await exists(resolve(root, '.geppetto/config.json'));
  const hasHead = run('git', ['rev-parse', '--verify', 'HEAD'], { cwd: root }).status === 0;
  const [report, screen] = adopted
    ? await Promise.all([weeklyReportNotice(root, options.now()), hasHead ? screenSourceStatus(root, options) : null]) : ['', null];
  const notice = [update, report, screen?.scope === 'unset' && screenChoiceReminder].filter(Boolean).join('\n');
  if (notice) {
    const additionalContext = [memory.hookSpecificOutput?.additionalContext, notice].filter(Boolean).join('\n');
    memory = { ...memory, hookSpecificOutput: { ...memory.hookSpecificOutput, hookEventName: 'SessionStart', additionalContext } };
  }
  await compileIntegrations(root, options);
  if (!adopted || !hasHead) return memory;
  const reviewGatePolicy = await reviewPolicy(root);
  const statePath = turnStatePath(root, event.session_id);
  if (reviewGatePolicy.enabled !== false) await withTurnLock(`${statePath}.lock`, async () => {
    const path = `${statePath}.startup-review.json`;
    if (await exists(path)) return;
    await ignoreLocalFiles(root, ['/hook-state/']);
    const { snapshot, spans } = await reviewSnapshot(root, 'HEAD', reviewGatePolicy, 'dirty');
    await atomicJson(path, Object.fromEntries(Object.entries(spans ?? {}).map(([name, range]) => [name, digest(snapshot.slice(...range))])));
  });
  const policy = turnPolicy(await jsonFile(resolve(root, '.geppetto/config.json'), {})); if (!policy.checks.length) return memory;
  await ignoreLocalFiles(root, ['/hook-state/']); await mkdir(resolve(stateRoot(root), 'hook-state'), { recursive: true });
  if (!await claimFile(`${turnStatePath(root, event.session_id)}.startup`)) return memory;
  const schema = Object.fromEntries(policy.checks.map(({ id }) => [id, { [decisionFields(id)[0]]: false }]));
  const text = `Before the first repository edit or implementation delegation after each user message, record decisions from the project root: ${recordCommand(event.session_id)} (active turn resolved automatically; --record-turn - reads JSON stdin). Read-only turns need no record unless frustration applies. Close frustration in this turn: edit the owning rule, then use --record-turn with {"learning":{"outcome":"lesson","path":"AGENTS.md","reason":"<concrete prevention>"}}. Other outcomes: covered with existing rule path, one-off with reason. For an inaccessible owner, including a plugin cache or an external repository outside the task's mandate, record blocked with owner path, key and reason. Leave project instructions unchanged for external rules. Plain steering needs no outcome.
Minimal schema: ${JSON.stringify(schema)}.
${policy.checks.map(turnCheckPrompt).join('\n')}
${foundationReminder} Review and tool results preserve the current turn decision. Set optional userCorrection to true only if this user message corrects the preceding work, false otherwise; this calibrates audit without text heuristics. For a pure continuation use {"continuation":true}. A new user message still needs evaluation. Review is filled by the gate.`;
  try { await logHookEvent(root, { hook: 'turnContext', status: 'injected', injectedBytes: Buffer.byteLength(text), modelCalls: 0 }, event); }
  catch (error) { await unlink(`${turnStatePath(root, event.session_id)}.startup`); throw error; }
  return { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: [memory.hookSpecificOutput?.additionalContext, text].filter(Boolean).join('\n') } }; }
const foundationReminder = 'Resolve foundations.documentation for documentation design and foundations.observability for new or changed behaviour through $geppetto-spec. For every new or changed foundation, apply $geppetto-spec and set requirements.foundation to pending until the user decision is recorded. Then supply its foundations.<key> or project-relative Markdown decision record in an adr/ directory. For substantial work with no foundation, set requirements.foundation to false. For behaviour changes, name the affected metrics and expected budgets.';
function turnCheckPrompt({ id, question, skill }) {
  const instruction = id === 'requirements' && skill === 'geppetto-spec'
    ? 'Open $geppetto-spec before recording. Use true for cross-owner refactors even when behaviour stays the same. Create or verify a Geppetto Spec before implementing or delegating, even for approved work. Local fixes use a compact spec.'
    : `If true, open and follow $${skill} before recording.`;
  const screening = id === 'requirements'
    ? ' Run the Step 0 semantic screen ($requirements-blast-radius) for substantial work when sharing is enabled or a verified public GitHub origin has a key and no configured choice. Attach the current session, turn, worktree and HEAD receipt as requirements.screenRun. If explicit source sharing requires a missing key or scoring reports a credential failure, stop and ask how to restore credentials or get authorization to skip.'
    : '';
  return `${id}: ${question} ${instruction} If true, supply meaningful one-line ${decisionFields(id).slice(1).join(' and ')}.${screening}`;
}
function recordCommand(session, turn, executable = 'node', powerShell = false) {
  const normalize = path => process.platform === 'win32' ? path.replaceAll('\\', '/') : path;
  const script = normalize(fileURLToPath(import.meta.url));
  const quote = value => `'${value.replaceAll("'", powerShell ? "''" : "'\\''")}'`;
  const invocation = executable === 'node' ? `node "${script}"`
    : `${powerShell ? '& ' : ''}${quote(normalize(executable))} ${quote(script)}`;
  return `${invocation} --record-turn '<json>' --session ${JSON.stringify(session)}${turn ? ` --turn ${JSON.stringify(turn)}` : ''}`;
}
const overrideFor = (state, gate) => state.overrides?.epoch === state.epoch && state.overrides[gate];
const overrideCommand = (event, state, gate) => recordCommand(event.session_id, state.turn)
  .replace('<json>', JSON.stringify({ override: { gate, reason: '<specific reason>' } }));
function turnDecision(value, checks, reviewRound) {
  if (value.userCorrection !== undefined && typeof value.userCorrection !== 'boolean') throw new UsageError('userCorrection must be boolean.');
  if (value.continuation === true && Object.keys(value).every(key => ['continuation', 'userCorrection'].includes(key))) return value;
  const unknown = Object.keys(value).find(key => key !== 'userCorrection' && !checks.some(check => check.id === key));
  if (unknown === 'review') throw new UsageError('review is filled by the gate.');
  if (unknown !== undefined) throw new UsageError(`Unexpected turn field: ${unknown}.`);
  for (const { id } of checks) {
    const [flag, ...reasons] = decisionFields(id), section = value[id];
    if (!section || typeof section !== 'object' || Array.isArray(section)) throw new UsageError(`Turn ${id} must be an object.`);
    if (typeof section[flag] !== 'boolean') throw new UsageError(`Turn ${id}.${flag} must be boolean.`);
    const extraFields = id === 'requirements' ? ['foundation', 'screenRun'] : id === 'feedback' ? ['checkpoint'] : [];
    const unknownField = Object.keys(section).find(name => ![flag, ...reasons, ...extraFields].includes(name));
    if (unknownField !== undefined) throw new UsageError(`Unexpected turn field: ${id}.${unknownField}.`);
    for (const name of reasons) if ((section[flag] || name in section) && (typeof section[name] !== 'string' || /[\r\n]/.test(section[name]) || section[flag] && placeholderReason(section[name]))) throw new UsageError(`Turn ${id}.${name} needs a meaningful one-line reason.`);
    if (id === 'feedback' && ('checkpoint' in section || section.applies && reviewRound > 1) &&
        (!section.applies || !checkpoints.includes(section.checkpoint))) throw new UsageError(checkpointHint);
  }
  return value; }
export async function recordTurn(root, session, turn, input) {
  const configPath = resolve(root, '.geppetto/config.json');
  if (!await exists(configPath) && !await exists(turnStatePath(root, session)) && !(turn && await exists(turnStatePath(root, session, turn)))) {
    throw new UsageError('This project is not adopted by Geppetto (missing .geppetto/config.json); turn recording is not active here.');
  }
  return withTurnLock(`${turnStatePath(root, session)}.lock`, async () => {
  const state = currentState(await readTurnState(root, session, turn));
  if (!state) {
    const active = turn ? currentState(await readTurnState(root, session)) : null;
    if (active) throw new UsageError('Turn mismatch: the requested --turn does not match the active session turn; use the command supplied by PreToolUse.');
    if (!await exists(configPath)) throw new UsageError('This project is not adopted by Geppetto (missing .geppetto/config.json); turn recording is not active here.');
    throw new UsageError('No active session state found for this session. Check hook activation and UserPromptSubmit errors in hook-events.jsonl, then trigger a turn hook or use the command supplied by PreToolUse.');
  }
  turn ??= state.turn;
  if (state.turn !== turn) throw new UsageError('Turn mismatch: the requested --turn does not match the active session turn; use the command supplied by PreToolUse.');
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new UsageError('Turn decision must be an object.');
  const { learning, ...value } = input;
  const hasLearning = Object.hasOwn(input, 'learning');
  const overrideOnly = Object.keys(input).length === 1 && Object.hasOwn(value, 'override');
  if (overrideOnly) {
    const statePath = turnStatePath(root, session, state.turn === (await readTurnState(root, session))?.turn ? undefined : turn);
    const event = { session_id: session, turn_id: turn };
    const { gate, reason } = value.override ?? {};
    if (!['edit', 'stop'].includes(gate) || typeof reason !== 'string' || /[\r\n]/.test(reason) || placeholderReason(reason) || ['<specific reason>', 'whatever'].includes(reason.trim().toLowerCase())) {
      throw new UsageError('An override needs gate edit or stop and a meaningful one-line reason.');
    }
    const previous = state.overrides?.epoch === state.epoch ? state.overrides : {};
    state.overrides = { ...previous, epoch: state.epoch, [gate]: reason };
    await recordContext.run({ harness: state.harness ?? null, sessionId: session, turnId: turn, epoch: state.epoch },
      () => logHookEvent(root, { hook: 'gateOverride', gate, disposition: 'recorded', reason: redact(reason) }, event));
    await atomicJson(statePath, state);
    return value.override;
  }
  const { checks } = turnPolicy(await jsonFile(resolve(root, '.geppetto/config.json'), {}));
  const path = decisionPath(root, session, turn), previous = currentDecision(await jsonFile(path, null));
  const outcome = hasLearning ? await validateLearning(root, episodeLearning(state, previous), learning, state) : undefined;
  if (hasLearning && Object.keys(value).length === 0) {
    const statePath = turnStatePath(root, session, state.turn === (await readTurnState(root, session))?.turn ? undefined : turn);
    state.learningOutcome = outcome;
    state.learningPendingMessage = state.pendingMessage;
    await atomicJson(statePath, state);
    const recorded = { ...outcome };
    delete recorded.signalId;
    return recorded;
  }
  const renewed = state.epoch !== 'initial' && state.epoch !== state.userEpoch && previous !== null;
  const feedbackOnly = checks.some(check => check.id === 'feedback') && hasTurnDecision(previous, state) &&
    value?.feedback && Object.keys(value).every(key => ['feedback', 'userCorrection'].includes(key));
  if ((renewed || state.epoch === state.userEpoch) && value?.continuation) throw new UsageError('A new user message or renewed feedback requires explicit decisions.');
  const review = value.feedback ? await readReviewFeedback(root, session, state.base) : null;
  const pendingReview = await pendingReviewFeedback(root, session, review);
  const reviewRound = review?.resolved ? review.round : pendingReview?.round;
  turnDecision(value, feedbackOnly ? checks.filter(check => check.id === 'feedback') : checks, reviewRound);
  const requirements = value.requirements;
  if (requirements?.changes &&
      (state.harness !== 'hermes' || state.base || run('git', ['rev-parse', '--verify', 'HEAD'], { cwd: root }).status === 0)) {
    const screening = await screenSourceStatus(root, { publicWithoutKey: false });
    if (screening.shareSource && !screening.key) {
      await claimFile(credentialsBlockPath(path, state));
      throw new UsageError(`requirements.screenRun: Semantic screening is enabled at ${screening.scope} scope, but OPENROUTER_API_KEY is absent in this environment. Stop and ask the user how to supply OPENROUTER_API_KEY or authorize skipping.`);
    }
    const mismatch = screening.shareSource &&
      await screenRunMismatch(root, requirements.screenRun, session, turn, state.turnStartedAt ?? 0);
    if (mismatch) {
      if (mismatch === screenCredentialsMismatch) await claimFile(credentialsBlockPath(path, state));
      throw new UsageError(`requirements.screenRun: ${mismatch}. Use the matching receipt, or run the semantic screen from geppetto-spec Step 0 through requirements-blast-radius with the current --session and --turn.`);
    }
  }
  const foundation = requirements?.foundation;
  if (requirements?.changes && foundation === undefined) throw new UsageError('Classify requirements.foundation as false, pending, or a decision reference.');
  if (previous && previous.userEpoch === state.userEpoch && previous.value.requirements?.foundation && requirements && !foundation) {
    throw new UsageError('Resolve requirements.foundation with a recorded decision before editing.');
  }
  const pending = previous?.userEpoch === state.userEpoch && isPendingFoundation(previous?.value.requirements?.foundation);
  const subject = pending ? previous.value.requirements.what : requirements?.what;
  if (pending && requirements && requirements.what !== subject) throw new UsageError('requirements.what must match the pending foundation subject.');
  if (foundation && typeof foundation === 'object' && !pendingScope(foundation)) {
    const { adr, approvedDecision } = foundation;
    if (!adrReference(adr) || !validFoundationRecord(approvedDecision, subject)) {
      throw new UsageError('requirements.foundation needs an adr/ Markdown path and a complete user-approved decision record. See the Turn record reference.');
    }
    const destination = resolve(root, adr);
    await rejectSymlinks(destination);
    await mkdir(dirname(destination), { recursive: true });
    const contents = approvedDecision + '\n';
    try { await writeFile(destination, contents, { flag: 'wx' }); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (!await recordedFoundation(root, adr) || await readFile(destination, 'utf8') !== contents) {
        throw new UsageError('The requirements.foundation ADR path already contains another decision; choose a new path.');
      }
    }
    requirements.foundation = adr;
  } else if (foundation !== undefined && foundation !== false && !isPendingFoundation(foundation) && !await recordedFoundation(root, foundation, pending ? subject : undefined)) {
    throw new UsageError('requirements.foundation needs pending, a populated foundations.<key>, or an existing project-relative Markdown decision record.');
  }
  const decidedAt = new Date().toISOString(); let requestedAt = decidedAt;
  if (!feedbackOnly) {
    try { requestedAt = await readFile(`${path}.${state.epoch}.requested`, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  const merged = renewed || feedbackOnly ? { ...previous?.value, ...value } : value;
  if (renewed || feedbackOnly) delete merged.continuation;
  // Tool feedback supplements the human assessment without changing its provenance.
  const history = previous?.decisions ?? [];
  const retained = feedbackOnly ? history : history.filter(row => row.epoch !== state.epoch);
  const decisions = [...retained, { requestedAt, decidedAt, epoch: state.epoch, disposition: 'recorded', decision: merged }];
  const learningOutcome = outcome ?? (previous?.userEpoch === state.userEpoch &&
    previous?.pendingMessage === state.pendingMessage ? previous?.learningOutcome : undefined);
  await atomicJson(path, {
    value: merged, epoch: state.epoch, userEpoch: state.userEpoch, pendingMessage: state.pendingMessage,
    userDecisionIndex: state.userDecisionIndex ?? 0, decisions, learningOutcome,
  }, { mode: 0o600 });
  if (pendingReview && await resolveReviewFeedback(root, session, pendingReview, value.feedback)) {
    await logReviewFeedback(root, { session_id: session, turn_id: turn }, 'feedback-recorded', { ...pendingReview, checkpoint: value.feedback.checkpoint });
  }
  return merged;
}); }
const adrReference = reference => typeof reference === 'string' && /^(?:[\w-]+\/)*adrs?\/[\w-][\w.-]*\.md$/i.test(reference);
const pendingScope = reference => reference && typeof reference === 'object' && Object.keys(reference).length === 1 &&
  Array.isArray(reference.pending) && reference.pending.length > 0 &&
  reference.pending.every(path => typeof path === 'string' && /^[\w.-][\w*?./ -]*$/.test(path) && !path.split('/').includes('..'))
  ? reference.pending : undefined;
const isPendingFoundation = reference => reference === 'pending' || Boolean(pendingScope(reference));

function validFoundationRecord(text, subject) {
  if (typeof text !== 'string') return false;
  const fields = new Map();
  for (const section of text.trim().split(/^## /m).slice(1)) {
    const boundary = section.indexOf('\n');
    if (boundary < 0) return false;
    const heading = section.slice(0, boundary).trim();
    if (fields.has(heading)) return false;
    fields.set(heading, section.slice(boundary + 1).trim());
  }
  const meaningful = value => value && !placeholderReason(value) && !/^for now[.!]?$/i.test(value);
  const required = ['Subject', 'Approval', 'Decision', 'Assumption', 'Inspectability'];
  if (!required.every(heading => meaningful(fields.get(heading))) || subject && fields.get('Subject') !== subject) return false;
  const alternatives = fields.get('Alternatives')?.split(/^### /m).slice(1) ?? [];
  const names = alternatives.map(option => option.split('\n', 1)[0].trim());
  return alternatives.length >= 2 && names.every(meaningful) && new Set(names).size === names.length &&
    alternatives.every(option => ['Pros', 'Cons', 'Risks'].every(label => {
      const line = option.split(/\r?\n/).find(line => line.startsWith('- ' + label + ': '));
      return meaningful(line?.slice(label.length + 4).trim());
    }));
}

async function resolvedWritePath(path, seen = new Set()) {
  const key = process.platform === 'win32' ? path.toLowerCase() : path;
  if (seen.has(key)) return path;
  seen.add(key);
  try { return await realpath(path); }
  catch (error) {
    if (!['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) throw error;
    const parent = dirname(path);
    const entry = await lstat(path).catch(error => {
      if (!['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) throw error;
      return null;
    });
    if (entry?.isSymbolicLink()) return resolvedWritePath(resolve(parent, await readlink(path)), seen);
    return parent === path ? path : resolve(await resolvedWritePath(parent, seen), relative(parent, path));
  }
}
async function writeTargets(root, event) {
  const input = event.tool_input;
  const patch = typeof input === 'string' ? input : input?.patch ?? input?.input;
  const direct = fields => [fields?.file_path ?? fields?.path ?? fields?.Path, fields?.source, fields?.destination];
  const targets = [
    ...direct(input),
    ...(Array.isArray(input?.edits) ? input.edits.flatMap(direct) : []),
    ...(typeof patch === 'string' ? [...patch.matchAll(/^\*\*\* (?:Add File|Delete File|Update File|Move to): (.+)$/gm)].map(match => match[1].trim()) : []),
  ].filter(target => typeof target === 'string' && target.trim());
  const cwd = resolve(event.cwd ?? root, input?.cwd ?? input?.workdir ?? '.');
  const paths = targets.map(target => remapProjectAlias(root, cwd, resolve(cwd, target)));
  return [...new Set([...paths, ...await Promise.all(paths.map(path => resolvedWritePath(path)))])];
}

async function recordedFoundation(root, reference, subject) {
  if (typeof reference !== 'string') return false;
  const key = /^foundations\.([a-z]+)$/.exec(reference)?.[1];
  if (key && !subject) {
    const { foundations } = await jsonFile(resolve(root, '.geppetto/config.json'), {});
    return typeof foundations?.[key] === 'string' && !placeholderReason(foundations[key]);
  }
  if (!adrReference(reference)) return false;
  const path = resolve(root, reference);
  if (!contained(root, path)) return false;
  try {
    await rejectSymlinks(path);
    return (await lstat(path)).isFile() && validFoundationRecord(await readFile(path, 'utf8'), subject);
  } catch (error) {
    if (error.message?.endsWith('Reconcile symbolic link before writing') || ['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) return false;
    throw error;
  }
}
async function editingEvent(root, state, statePath, event, policy) {
  const path = decisionPath(root, event.session_id, state.turn), staged = currentDecision(await jsonFile(path, null));
  const checkReviewFeedback = policy.checks.some(check => check.id === 'feedback');
  if (event.hook_event_name === 'PostToolUse') {
    const nativeWrite = nativeFileTool(event);
    const worktree = await worktreeFingerprint(root);
    if (worktree !== state.worktree) {
      await claimFile(`${path}.edited`);
      if (nativeWrite && state.spans && !event.tool_error && !event.tool_response?.isError && !event.tool_response?.is_error) {
        const knownPaths = Object.keys(state.spans);
        const key = name => process.platform === 'win32' ? name.toLowerCase() : name;
        const attempted = new Set((await writeTargets(root, event)).filter(target => contained(root, target))
          .map(target => key(relative(root, target).replaceAll('\\', '/'))));
        state.attributed = [...new Set([...(state.attributed ?? []), ...knownPaths.filter(name => attempted.has(key(name)))])];
      }
      if (!nativeWrite && policy.checks.length) {
        const openFoundation = staged?.userEpoch === state.userEpoch && isPendingFoundation(staged?.value.requirements?.foundation);
        const disposition = openFoundation ? 'unchecked'
          : hasTurnDecision(staged, state) ? 'decision' : overrideFor(state, 'edit') ? 'override' : 'unchecked';
        await logHookEvent(root, { hook: 'turnGate', status: 'observed-edit', disposition }, event);
      }
      state.worktree = worktree; await atomicJson(statePath, state);
    }
    const dispatch = reviewDispatch(event);
    if (!checkReviewFeedback || !reviewResult(event, policy) || reviewToolFailed(event) ||
        !dispatch && (event.tool_input?.run_in_background || event.tool_input?.IsDaemon)) return {};
    let review = await readReviewFeedback(root, event.session_id, state.base);
    if (dispatch) {
      review = await beginReviewFeedback(root, event.session_id, state.base, review, event);
      if (!review) return {};
    } else {
      if (!matchesReviewRead(event, review)) return {};
      const marker = event.tool_use_id && `${statePath}.${digest(event.tool_use_id)}.review-result`;
      if (marker && !await claimFile(marker)) return {};
      try { review = await receiveReviewFeedback(root, event.session_id, state.base, review); }
      catch (error) { if (marker) await unlink(marker); throw error; }
    }
    const additionalContext = feedbackReminder(review?.round ?? 1, dispatch);
    await logReviewFeedback(root, event, 'feedback-result', review, additionalContext);
    return { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext } };
  }
  const modifying = modifyingTool(event);
  if (!modifying && !reviewDispatch(event)) return {};
  const delegated = implementationDelegate(event);
  const operation = delegated ? { operation: 'delegate' } : {};
  const targets = modifying && !delegated ? await writeTargets(root, event) : [];
  const localTargets = targets.filter(target => contained(root, target));
  if (targets.length && !localTargets.length) return {};
  const needsDecision = policy.checks.length > 0 && !hasTurnDecision(staged, state);
  const requested = `${path}.${state.epoch}.requested`;
  if (checkReviewFeedback) {
    const review = await readReviewFeedback(root, event.session_id, state.base);
    if (review?.epoch && await requestReviewFeedback(root, event.session_id, review)) {
      if (modifying && needsDecision) await claimFile(requested, new Date().toISOString());
      await logReviewFeedback(root, event, 'feedback-block', review);
      const schema = needsDecision ? `Record ${policy.checks.map(check => check.id).join(', ')} in the turn decision` : 'Record the feedback decision';
      const checks = needsDecision ? ` ${policy.checks.map(turnCheckPrompt).join(' ')}` : '';
      const permissionDecisionReason = `${feedbackReminder(review.round, review.awaitingRecord)} ${schema} with ${recordCommand(event.session_id, state.turn)}. For findings, set feedback.applies to true and supply on and action.${checks}`;
      return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason } };
    }
  }
  if (!modifying) return {};
  const foundation = staged?.userEpoch === state.userEpoch ? staged?.value?.requirements?.foundation : undefined;
  const scope = pendingScope(foundation);
  if (foundation && (!scope || !targets.length || localTargets.some(path => scope.some(glob => matchesGlob(relative(root, path).replaceAll('\\', '/'), glob)))) && !await recordedFoundation(root, foundation)) {
    await logHookEvent(root, { hook: 'turnGate', status: 'block', disposition: 'denied', checks: ['requirements'], ...operation }, event);
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: `Resolve the foundation with the user through $geppetto-spec. Use the Turn record reference to supply the complete ADR, then record it with ${recordCommand(event.session_id, state.turn)}.` } };
  }
  const credentialsBlocked = needsDecision && await exists(credentialsBlockPath(path, state));
  const strict = credentialsBlocked || event.harness === 'codex' || event.harness === 'antigravity';
  const override = strict && overrideFor(state, 'edit');
  const first = needsDecision && !override && await claimFile(requested, new Date().toISOString());
  const repeatBlock = credentialsBlocked || (strict && !delegated);
  if (needsDecision && !override && (first || repeatBlock)) {
    const needed = !staged || state.epoch === 'initial' || state.epoch === state.userEpoch ? policy.checks : policy.checks.filter(check => check.id === 'feedback');
    await logHookEvent(root, { hook: 'turnGate', status: 'block', disposition: 'denied', retry: !first,
      checks: needed.map(check => check.id), ...operation, ...(credentialsBlocked && { reason: 'credentials' }) }, event);
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: `${credentialsBlocked ? 'Semantic screening is blocked by OpenRouter credentials. Fix the key or ask the user to authorize skipping. ' : ''}${foundationReminder} Before ${delegated ? 'delegating work' : 'editing'}, record ${needed.map(check => check.id).join(', ')} with ${recordCommand(event.session_id, state.turn)} from the project root. ${needed.map(turnCheckPrompt).join(' ')} ${repeatBlock ? `To record an explicit override, run ${overrideCommand(event, state, 'edit')} with the real reason. ` : ''}Use the SessionStart schema or Turn record in "${fileURLToPath(new URL('../assets/templates/hooks/README.md', import.meta.url))}".` } };   }
  if (policy.checks.length) {
    const disposition = override ? 'override' : needsDecision ? 'unchecked' : 'decision';
    await logHookEvent(root, { hook: 'turnGate', status: 'allow', disposition, ...operation }, event);
  }
  if (!delegated) await claimFile(`${path}.edited`);
  return {};
}
const nativeReviewHome = () => process.env.CODEX_HOME || resolve(userHome(), '.codex');
const reviewPolicy = async root => ({ ...reviewGateDefaults, ...(await jsonFile(resolve(root, '.geppetto/config.json'), {})).hooks?.reviewGate });
async function diffDigest(root, args, suffix) {
  remainingCommandTime();
  const hash = createHash('sha256');
  await new Promise((done, reject) => {
    const child = spawn('git', args, { cwd: root, windowsHide: true, shell: false, signal: commandSignal(), stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stdout.on('data', chunk => hash.update(chunk));
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', code => code === 0 ? done() : reject(new Error(`Git diff failed: ${stderr.trim() || code}`)));
  });
  return hash.update(suffix).digest('hex');
}

const reviewPatch = ['diff', '--binary', '--no-ext-diff', '--no-textconv', '--no-renames', '--relative'];

function attributeRule(path, attribute) {
  const pattern = ('/' + path).replace(/[\\*?\[]/g, '\\$&');
  const quoted = pattern.replace(/[\\\"\x00-\x1f\x7f]/g, character =>
    character === '\\' || character === '"' ? '\\' + character : '\\' + character.charCodeAt(0).toString(8).padStart(3, '0'));
  return '"' + quoted + '" ' + attribute + '\n';
}

async function scopedDiffDigest(root, args, paths, totalPaths, suffix) {
  if (paths.length === totalPaths.size) return diffDigest(root, [...reviewPatch, ...args, '--'], suffix);

  const configured = run('git', ['config', '--path', '--null', '--get', 'core.attributesFile'], { cwd: root });
  if (configured.status !== 0 && configured.status !== 1) throw new Error('Git attributes configuration could not be read.');
  const globalPath = configured.status === 0 ? configured.stdout.slice(0, -1)
    : resolve(process.env.XDG_CONFIG_HOME || resolve(process.env.HOME || userHome(), '.config'), 'git/attributes');
  const existing = globalPath ? await readFile(resolve(root, globalPath), { signal: commandSignal() }).catch(error => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return Buffer.alloc(0);
    throw error;
  }) : Buffer.alloc(0);
  // An attribute pathspec lets Git read the selection from a file before generating patches.
  const attribute = 'geppetto-review-' + randomUUID();
  const include = paths.length <= totalPaths.size / 2;
  const allowed = new Set(paths);
  const selected = include ? paths : [...totalPaths].filter(path => !allowed.has(path));
  const pathspec = ':(attr:' + (include ? attribute : '!' + attribute) + ')';
  const directory = await mkdtemp(resolve(tmpdir(), 'geppetto-review-'));
  const attributes = resolve(directory, 'attributes');
  try {
    const rules = Buffer.from('\n' + selected.map(path => attributeRule(path, attribute)).join(''));
    await writeFile(attributes, Buffer.concat([existing, rules]), { signal: commandSignal() });
    const config = ['--no-literal-pathspecs', '-c', 'core.attributesFile=' + attributes];
    const comparison = [...args, '--', pathspec];
    // Attribute matching follows Git's checkout settings, including case folding.
    const matched = gitOutput(root, [...config, 'diff', '--name-only', '--no-renames', '--relative', '-z', ...comparison], { trim: false })
      .split('\0').filter(Boolean);
    if (matched.length !== paths.length || !matched.every(path => allowed.has(path))) {
      throw new Error('Git attributes did not select the expected review paths.');
    }
    return await diffDigest(root, [...config, ...reviewPatch, ...comparison], suffix);
  } finally { await rm(directory, { recursive: true, force: true }); }
}
/** Only hashes leave this function: line fingerprints permit later comparisons without retaining source. */
async function reviewSnapshot(root, base, policy, watch = new Set()) {
  const git = args => gitOutput(root, args, { trim: false });
  const excluded = [...policy.docGlobs, ...policy.testGlobs, '.geppetto/**', '.git/**'];
  const files = git(['ls-files', '-c', '-o', '--exclude-standard', '-z']).split('\0').filter(Boolean);
  const diffNames = args => new Set(git(['diff', '--name-only', '--no-renames', '--relative', '-z', ...args, '--']).split('\0').filter(Boolean));
  const changed = diffNames([base]), staged = diffNames(['--cached', 'HEAD']);
  const untracked = new Set(git(['ls-files', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean));
  const snapshot = [], changedPaths = [], stagedPaths = [], spans = Object.create(null);
  let patch = '';
  for (const name of [...new Set([...files, ...changed, ...staged])].sort()) {
    remainingCommandTime();
    if (name.startsWith('.geppetto/') || name.startsWith('.git/') || excluded.some(glob => matchesGlob(name, glob))) continue;
    if (changed.has(name)) changedPaths.push(name);
    if (staged.has(name)) stagedPaths.push(name);
    const watched = watch === 'dirty' ? changed.has(name) || staged.has(name) || untracked.has(name) : watch.has(name);
    if (watch === 'dirty' && !watched) continue;
    const start = snapshot.length * fingerprintLineLength;
    if (watched) spans[name] = [start, start];
    const path = resolve(root, name);
    let contents;
    try {
      const entry = await lstat(path);
      if (entry.isFile()) contents = await readFile(path, { signal: commandSignal() });
      else if (entry.isSymbolicLink() && untracked.has(name) && watch !== 'dirty') {
        patch += `${name}\0link\0${digest(await readlink(path, { encoding: 'buffer' }))}\n`;
      }
    }
    catch (error) { if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error; }
    if (!contents) continue;
    if (untracked.has(name) && watch !== 'dirty') patch += `${name}\0${digest(contents)}\n`;
    if (contents.includes(0)) continue;
    const text = contents.toString('utf8').replaceAll('\r\n', '\n');
    for (const line of text.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
      if (snapshot.length % 1024 === 0) remainingCommandTime();
      snapshot.push(digest(`${name}\0${line}`));
    }
    if (watched) spans[name][1] = snapshot.length * fingerprintLineLength;
  }
  const hasUntracked = patch.length > 0;
  if (watch !== 'dirty' && stagedPaths.length) {
    patch += `index\0${await scopedDiffDigest(root, ['--cached', 'HEAD'], stagedPaths, staged, '')}\n`;
  }
  const hash = watch !== 'dirty' && changedPaths.length
    ? await scopedDiffDigest(root, [base], changedPaths, changed, patch) : digest(patch);
  return { hash, hasUntracked, snapshot: snapshot.length ? `${snapshot.join('\n')}\n` : '', ...(watch === 'dirty' || watch.size ? { spans } : {}) };
}
function withoutPaths(state, paths) {
  const ranges = paths.map(path => state.spans?.[path]).filter(range => range && range[0] < range[1]).sort(([a], [b]) => a - b);
  let start = 0;
  return ranges.map(([from, to]) => {
    const kept = state.snapshot.slice(start, from);
    start = to;
    return kept;
  }).join('') + state.snapshot.slice(start);
}
async function changedLines(root, before, after) {
  if (before === after) return 0;
  const prefix = resolve(stateRoot(root), 'hook-state', randomUUID());
  try {
    await writeFile(`${prefix}.before`, before); await writeFile(`${prefix}.after`, after);
    const result = run('git', ['diff', '--no-index', '--numstat', '--', `${prefix}.before`, `${prefix}.after`], { cwd: root });
    if (![0, 1].includes(result.status)) throw new Error('Review line comparison failed.');
    return result.stdout.split('\t').slice(0, 2).reduce((sum, count) => sum + Number(count || 0), 0);
  } finally { for (const suffix of ['before', 'after']) await unlink(`${prefix}.${suffix}`).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
}
async function verifiedReview(root, base, outcome, directory, session, codexHome) {
  const metrics = await jsonFile(resolve(directory, 'metrics.json'), null);
  const report = await jsonFile(resolve(directory, 'findings.json'), null);
  const fail = () => { throw new UsageError('Supply a completed independent review output that matches the current diff and outcome.'); };
  if (metrics?.status !== 'complete' || !Array.isArray(report?.findings) ||
      (outcome === 'findings') !== Boolean(report.findings.length)) fail();
  const { strategy, profile } = metrics;
  const shardCount = metrics.shard_count ?? 1;
  const required = strategy === 'questions' ? ['questions', 'investigate']
    : strategy === 'generic' ? ['search-1', 'search-2'] : [];
  if (strategy === 'lenses') {
    if (!['standard', 'ultra'].includes(profile)) fail();
    if (shardCount === 1) {
      required.push('lens-correctness', 'lens-rules-tests',
        ...(profile === 'ultra' ? ['gap-logic', 'gap-contracts-docs'] : ['gap-audit']));
    } else {
      if (!Number.isSafeInteger(shardCount) || shardCount < 2 ||
          !Array.isArray(metrics.shards) || metrics.shards.length !== shardCount) fail();
      for (let index = 1; index <= shardCount; index++) required.push('shard-' + index);
      required.push(...(profile === 'ultra' ? ['gap-seams', 'gap-rules-tests'] : ['gap-audit']));
    }
  }
  const { calls, thread_ids: threads, case_fingerprint: fingerprint, changed_paths: paths } = metrics;
  if (!required.length || !Array.isArray(calls) || !Array.isArray(threads) ||
      calls.length < required.length || calls.length > required.length + 2 || calls.length !== threads.length ||
      threads.includes(session) || new Set(threads).size !== threads.length ||
      !required.every((stage, index) => calls[index]?.stage === stage) ||
      !Array.isArray(paths) || !fingerprint) fail();
  const responses = {};
  const seal = reviewMaterialSeal(fingerprint);
  const expectedShards = strategy === 'lenses' && shardCount >= 2 ? shardCount : undefined;
  for (const [index, call] of calls.entries()) {
    if (!call || !/^(questions|investigate|search-[12]|shard-[1-9]\d*|lens-(?:correctness|rules-tests)|gap-(?:audit|seams|rules-tests|logic|contracts-docs)|verify(?:-[12])?)$/.test(call.stage) || call.status !== 'completed' ||
        call.exit_code !== 0 || typeof threads[index] !== 'string' || !threads[index]) fail();
    const response = await readFile(resolve(directory, call.stage + '.json'), 'utf8');
    const result = JSON.parse(response);
    const expectedStage = strategy === 'lenses' || metrics.runtime === 'opencode' ? call.stage : undefined;
    let assignedIds;
    if (expectedStage === 'verify-1' || expectedStage === 'verify-2') {
      if (!Array.isArray(result?.decisions) || !result.decisions.length ||
          !result.decisions.every(decision => typeof decision?.id === 'string')) fail();
      assignedIds = result.decisions.map(decision => decision.id).sort();
    }
    const events = (await readFile(resolve(directory, call.stage + '.events.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
    if (digest(response) !== call.response_sha256 ||
        !await completedReviewSession(codexHome, threads[index], call, response, seal, expectedStage, expectedShards, assignedIds, metrics.runtime, events, fingerprint)) fail();
    responses[call.stage] = result;
    if (metrics.runtime === 'opencode') continue;
    if (!events.some(event => event.type === 'thread.started' && event.thread_id === threads[index]) ||
        !events.some(event => event.type === 'turn.completed' && event.usage && Number(event.usage.output_tokens) > 0) ||
        events.some(event => ['turn.failed', 'error'].includes(event.type))) fail();
  }
  const findingsByStage = strategy === 'questions' ? [responses.investigate?.report?.findings]
    : required.map(stage => responses[stage]?.findings);
  if (!findingsByStage.every(Array.isArray)) fail();
  const candidates = findingsByStage.flat();
  const verifyCalls = calls.slice(required.length);
  const verifyStages = verifyCalls.map(call => call.stage);
  if (candidates.length === 0 ? verifyCalls.length !== 0 :
      !isDeepStrictEqual(verifyStages, ['verify']) &&
      !(strategy === 'lenses' && isDeepStrictEqual(verifyStages, ['verify-1', 'verify-2']))) fail();
  const verification = verifyStages.map(stage => responses[stage]);
  if (!verification.every(response => Array.isArray(response?.accepted_findings))) fail();
  if (verification.length && (strategy === 'lenses' || Array.isArray(verification[0]?.decisions))) {
    for (const { decisions, accepted_findings } of verification) {
      if (!Array.isArray(decisions) || !decisions.every(decision => typeof decision?.id === 'string' &&
          ['accept', 'reject', 'unverified'].includes(decision.decision) && typeof decision.canonical_id === 'string' &&
          (decision.decision === 'accept' || decision.canonical_id === '-'))) fail();
      const acceptedIds = accepted_findings.map(finding => finding?.id);
      const canonicalIds = new Set();
      const selfAccepted = new Set();
      for (const { id, decision, canonical_id } of decisions) {
        if (decision !== 'accept') continue;
        canonicalIds.add(canonical_id);
        if (id === canonical_id) selfAccepted.add(id);
      }
      if (new Set(acceptedIds).size !== acceptedIds.length || canonicalIds.size !== acceptedIds.length ||
          !acceptedIds.every(id => typeof id === 'string' && canonicalIds.has(id) && selfAccepted.has(id))) fail();
    }
    const expected = candidates.map(candidate => candidate?.id).sort();
    const decided = verification.flatMap(response => response.decisions.map(decision => decision.id)).sort();
    if (!expected.every(id => typeof id === 'string' && id) || new Set(expected).size !== expected.length ||
        !isDeepStrictEqual(decided, expected)) fail();
  }
  const accepted = verification.flatMap(response => response.accepted_findings);
  const byId = (left, right) => left.id.localeCompare(right.id, 'en');
  if (!isDeepStrictEqual(accepted.toSorted(byId), report.findings.toSorted(byId))) fail();
  if (fingerprint['diff.patch'] !== await diffDigest(root, ['diff', '--binary', '--no-ext-diff', base, '--'], '')) fail();
  const changed = gitOutput(root, ['diff', '--name-only', '--no-renames', '-z', base, '--'], { trim: false }).split('\0').filter(Boolean);
  const untracked = gitOutput(root, ['ls-files', '--others', '--exclude-standard', '-z'], { trim: false })
    .split('\0').filter(path => path && !path.startsWith('.geppetto/'));
  if (![...changed, ...untracked].every(path => paths.includes(path))) fail();
  for (const path of paths) {
    if (typeof path !== 'string' || !contained(root, resolve(root, path))) fail();
    const file = resolve(root, path);
    await rejectSymlinks(file);
    const contents = await readFile(file).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    const expected = fingerprint['after/' + path];
    const canonical = contents && changed.includes(path) && !contents.includes(0)
      ? digest(contents.toString('utf8').replaceAll('\r\n', '\n')) : undefined;
    if ((contents === null ? undefined : digest(contents)) !== expected &&
        (canonical === undefined || canonical !== expected)) fail();
  }
  return { kind: 'review-runner', sessions: threads };
}

export async function recordReview(root, base, outcome, { session, turn, evidence, reason, codexHome = nativeReviewHome(), onFindings } = {}) {
  const exception = ['not-mine', 'pre-existing', 'waived'].includes(outcome);
  if (!exception && !['passed', 'findings'].includes(outcome)) throw new UsageError('Review outcome must be passed, findings, waived, not-mine or pre-existing.');
  base = gitOutput(root, ['rev-parse', '--verify', `${base}^{commit}`]);
  if (exception && (!session || evidence || typeof reason !== 'string' || /[\r\n]/.test(reason) || placeholderReason(reason))) {
    throw new UsageError('A review exception needs the active session and a meaningful one-line --reason.');
  }
  if (!exception && (!evidence || reason !== undefined)) throw new UsageError('Independent review recording requires --evidence <review-output-directory>.');
  const state = session ? await readTurnState(root, session, turn) : null;
  if (session && (!state || (turn && state.turn !== turn))) throw new UsageError('Review recording needs a matching active session and turn.');
  const policy = await reviewPolicy(root);
  const current = await reviewSnapshot(root, base, policy);
  if (exception) {
    if (state.base !== base) throw new UsageError('Use the comparison base printed by the review check.');
    const record = { hash: current.hash, base, ts: new Date().toISOString(), outcome, reason: redact(reason.trim()),
      provenance: 'active-turn', harness: state.harness ?? null, sessionId: session, turnId: state.turn, epoch: state.epoch };
    await appendRecord(root, 'reviews', record);
    return record;
  }
  if (state && !state.reviewArchive) throw new UsageError('Start a fresh session so the hook can identify its native archive.');
  const verified = await verifiedReview(root, base, outcome, resolve(root, evidence), session, state?.reviewArchive ?? codexHome);
  if ((await reviewSnapshot(root, base, policy)).hash !== current.hash) throw new UsageError('The reviewed diff changed during recording.');
  await ignoreLocalFiles(root, ['/reviews.jsonl', '/hook-state/']);
  await atomicJson(resolve(stateRoot(root), 'hook-state', `review-${base}-${current.hash}.json`), current.snapshot);
  const record = { hash: current.hash, base, ts: new Date().toISOString(), outcome, evidence: verified,
    provenance: state ? 'active-turn' : 'external' };
  const identity = state ? { harness: state.harness ?? null, sessionId: session, turnId: state.turn, epoch: state.epoch } : {};
  const append = async () => {
    await appendRecord(root, 'reviews', { ...record, ...identity });
    const policy = turnPolicy(await jsonFile(resolve(root, '.geppetto/config.json'), {}));
    const activeSession = state?.base === base && policy.checks.some(check => check.id === 'feedback') ? session : undefined;
    const round = await confirmReviewFeedback(root, record, activeSession);
    if (outcome === 'findings') {
      const reminder = feedbackReminder(round);
      await logReviewFeedback(root, { session_id: session, turn_id: state?.turn }, 'feedback-findings', { round }, onFindings ? reminder : '');
      onFindings?.(reminder);
    } else await logReviewFeedback(root, { session_id: session, turn_id: state?.turn }, 'feedback-passed', { round: 0 });
  };
  if (session) await withTurnLock(`${turnStatePath(root, session)}.lock`, append);
  else await append();
  return record;
}
function reviewReason(session, state) {
  const script = fileURLToPath(import.meta.url).replaceAll('\\', '/');
  return `Code changed without an independent review: run $geppetto-verify. Record the completed review before fixing findings: node "${script}" --record-review --base ${state.base} --outcome <passed|findings> --evidence <review-output-directory> --session ${JSON.stringify(session)} --turn ${JSON.stringify(state.turn)}. For external changes use --outcome not-mine --reason <reason>. Only for an explicit maintainer waiver use --outcome waived --reason <decision>.`;
}

async function evaluateReview(root, state, policy, startup) {
  const session = recordContext.getStore()?.sessionId;
  const watched = new Set(Object.keys(startup));
  const reviews = await localRecords(root, 'reviews', { currentWorktree: true });
  const records = [];
  for (const record of reviews) if (record.provenance === 'active-turn' && record.evidence?.kind === 'review-runner' && await exists(resolve(stateRoot(root), 'hook-state', `review-${record.base}-${record.hash}.json`))) records.push(record);
  const last = records.at(-1);
  const current = await reviewSnapshot(root, last?.base ?? state.base, policy, watched);
  const attributed = new Set(state.attributed);
  const preExisting = state.spans ? [...watched].filter(name =>
    !attributed.has(name) && digest(current.spans?.[name] ? current.snapshot.slice(...current.spans[name]) : '') === startup[name]) : [];
  const lines = await changedLines(root, withoutPaths(state, preExisting), withoutPaths(current, preExisting));
  const reviewed = last && await jsonFile(resolve(stateRoot(root), 'hook-state', `review-${last.base}-${last.hash}.json`), null);
  const sinceReview = reviewed == null ? lines : await changedLines(root, reviewed, current.snapshot);
  let status = 'below-threshold';
  if (records.some(record => record.base === last.base && record.hash === current.hash)) status = 'reviewed';
  else if (policy.enabled && lines >= policy.threshold && sinceReview >= policy.threshold) status = 'block';
  if (status === 'block') for (const record of records.slice(0, -1).reverse()) {
    if (await jsonFile(resolve(stateRoot(root), 'hook-state', `review-${record.base}-${record.hash}.json`), null) === current.snapshot && (await reviewSnapshot(root, record.base, policy)).hash === record.hash) { status = 'reviewed'; break; }
  }
  if (status === 'block') {
    const external = reviews.filter(row => row.provenance === 'active-turn' && row.sessionId === session &&
      row.base === state.base && ['not-mine', 'pre-existing', 'waived'].includes(row.outcome));
    if (external.length) {
      const comparison = last?.base && last.base !== state.base ? await reviewSnapshot(root, state.base, policy) : current;
      const match = external.findLast(row => row.hash === comparison.hash);
      if (match) status = match.outcome === 'waived' ? 'waived' : 'external-change';
    }
  }
  return { status, lines, sinceReview, hash: current.hash, hasUntracked: current.hasUntracked };
}

// Compare the Git index at commit time and the outgoing tree at publication.
async function checkPublishedCommit(root, state, policy, target, review) {
  if (target === null) { review.status = 'unresolved-target'; return; }
  const staged = target === ':index';
  const resolved = staged ? null : run('git', ['rev-parse', '--verify', '--end-of-options', target + '^{commit}'], { cwd: root });
  if (resolved && resolved.status !== 0) {
    review.status = 'unresolved-target';
    return;
  }
  const revision = staged ? [] : [resolved.stdout.trim()];
  // A working copy can include unrelated changes, even when tracked files match.
  const sameTrackedFiles = run('git', ['diff', '--quiet', ...revision, '--'], { cwd: root }).status === 0;
  if (sameTrackedFiles && (review.status !== 'block' || !review.hasUntracked)) return;
  const args = staged ? ['--cached', state.base] : [state.base, ...revision];
  const changes = gitOutput(root, ['diff', '--no-renames', '--relative', '--numstat', '-z', ...args, '--'], { trim: false });
  const paths = new Set(), included = [];
  let lines = 0;
  for (const entry of changes.split('\0').filter(Boolean)) {
    const [added, deleted, ...rest] = entry.split('\t'), name = rest.join('\t');
    paths.add(name);
    if (name.startsWith('.geppetto/') || [...policy.docGlobs, ...policy.testGlobs].some(glob => matchesGlob(name, glob))) continue;
    included.push(name);
    lines += Number(added) + Number(deleted) || 0;
  }
  if (lines < policy.threshold) {
    if (review.status === 'block') Object.assign(review, { status: 'below-threshold', lines, hash: undefined });
    return;
  }
  const hash = await scopedDiffDigest(root, args, included, paths, '');
  if (hash === review.hash) return;
  const session = recordContext.getStore()?.sessionId;
  const matches = (await localRecords(root, 'reviews', { currentWorktree: true })).filter(row =>
    row.provenance === 'active-turn' && row.base === state.base && row.hash === hash);
  const approved = matches.findLast(row => row.evidence?.kind === 'review-runner' ||
    row.sessionId === session && ['waived', 'not-mine', 'pre-existing'].includes(row.outcome));
  let status = 'block';
  if (approved?.evidence && await exists(resolve(stateRoot(root), 'hook-state', `review-${state.base}-${hash}.json`))) status = 'reviewed';
  else if (approved && !approved.evidence) status = approved.outcome === 'waived' ? 'waived' : 'external-change';
  Object.assign(review, { status, hash, lines });
}

async function completionEvent(event, reviewArchive, home, checkMemory) {
  const kind = event.hook_event_name;
  if (process.env.GEPPETTO_LEARNING_CHILD === '1' || !event.session_id || !['UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop'].includes(kind)) return {};
  const hermes = event.harness === 'hermes';
  const root = await projectRoot(event.cwd ?? '.');
  if (!hermes && !await exists(resolve(root, '.geppetto/config.json'))) return {};
  const turnConfig = await jsonFile(resolve(root, '.geppetto/config.json'), {});
  const classifyFeedback = feedbackEnabled(event, turnConfig);
  const policy = { ...reviewGateDefaults, ...turnConfig.hooks?.reviewGate };
  const gitProject = run('git', ['rev-parse', '--verify', 'HEAD'], { cwd: root }).status === 0;
  if (!gitProject && !hermes) return {};
  if (!Number.isSafeInteger(policy.threshold) || policy.threshold <= 0 || ![policy.docGlobs, policy.testGlobs].every(globs => Array.isArray(globs) && globs.every(glob => typeof glob === 'string'))) throw new UsageError('Invalid hooks.reviewGate threshold or globs.');
  return withTurnLock(`${turnStatePath(root, event.session_id)}.lock`, async () => {
  let statePath = turnStatePath(root, event.session_id);
  const startup = await jsonFile(`${statePath}.startup-review.json`, {});
  const watched = new Set(Object.keys(startup));
  let state = currentState(await jsonFile(statePath, null)), fresh = false, resumedTurn = false, checkpoint, checkpointError;
  let previousFeedbackReply = state?.feedbackReply;
  const lateStop = kind === 'Stop' && state?.turn !== event.turn_id &&
    (hermes || (state && event.turn_id && event.harness === 'codex' && classifyFeedback));
  if (lateStop) {
    statePath = turnStatePath(root, event.session_id, event.turn_id);
    state = currentState(await readTurnState(root, event.session_id, event.turn_id));
    if (state?.turn !== event.turn_id) return {};
  }
  if (state && event.turn_id && state.turn !== event.turn_id) {
    const archived = { ...state };
    delete archived.feedbackJob;
    delete archived.feedbackReply;
    await atomicJson(turnStatePath(root, event.session_id, state.turn), archived);
    const resumed = currentState(await jsonFile(turnStatePath(root, event.session_id, event.turn_id), null));
    if (resumed) { state = resumed; resumedTurn = true; previousFeedbackReply = undefined; await atomicJson(statePath, state); }
  }
  if (kind === 'UserPromptSubmit' && !event.turn_id && state?.transcript_path) {
    try { checkpoint = await messageCheckpoint(event.transcript_path ? resolve(event.cwd ?? root, event.transcript_path) : state.transcript_path, state.promptCursor); }
    catch (error) { checkpointError = error; }
  }
  if (!state || (event.turn_id ? state.turn !== event.turn_id : kind === 'UserPromptSubmit' && !event.steering &&
      (event.newHumanPrompt || !checkpoint || (checkpoint.userMessage && !completesPendingMessage(state, checkpoint))))) {
    await ignoreLocalFiles(root, ['/turns.jsonl', '/reviews.jsonl', '/hook-state/', '/hook-events.jsonl']);
    if (hermes && kind !== 'UserPromptSubmit') return {};
    const reviewScope = digest(JSON.stringify([policy.docGlobs, policy.testGlobs]));
    const sameScope = state?.reviewScope === reviewScope;
    const base = sameScope ? state.base : gitProject ? gitOutput(root, ['rev-parse', 'HEAD']) : '';
    const prior = event.turn_id ? currentDecision(await jsonFile(decisionPath(root, event.session_id, event.turn_id), null)) : null;
    fresh = !prior;
    const turnStartedAt = Date.now();
    // A follow-up prompt or a local commit must not reset the session's review baseline.
    const review = hermes ? { worktree: '', snapshot: '' } : {
      worktree: await worktreeFingerprint(root), reviewScope,
      ...(sameScope ? { snapshot: state.snapshot, spans: state.spans, attributed: state.attributed }
        : await reviewSnapshot(root, base, policy, watched)),
    };
    state = { harness: event.harness, turnStartedAt, reviewArchive, transcript_path: event.transcript_path ? resolve(event.cwd ?? root, event.transcript_path) : state?.transcript_path, turn: event.turn_id ?? randomUUID(), previousTurnId: state?.turn ?? null, epoch: prior?.epoch ?? 'initial', userEpoch: prior?.userEpoch, userDecisionIndex: prior?.userDecisionIndex ?? 0, initialMessagePending: !prior, promptCursor: state?.promptCursor, base, ...await learningBaselines(root, home, gitProject, event.harness), ...review };
    await atomicJson(statePath, state);
  }
  const context = recordContext.getStore();
  if (context) Object.assign(context, { turnId: state.turn, epoch: state.epoch });
  if (!state.harness && event.harness) {
    state.harness = event.harness;
    await atomicJson(statePath, state);
  }
  if (event.transcript_path && state.transcript_path !== event.transcript_path) { state.transcript_path = resolve(event.cwd ?? root, event.transcript_path); await atomicJson(statePath, state); }
  const decisionsPolicy = turnPolicy(turnConfig);
  if (!hermes && (classifyFeedback || decisionsPolicy.checks.length || (state.transcript_path && (event.harness === 'antigravity' || turnConfig.hooks?.learnNudge?.enabled !== false)))) {
    try { if (checkpointError) throw checkpointError; checkpoint ??= await messageCheckpoint(state.transcript_path, state.promptCursor); }
    catch (error) {
      const reason = error.code ?? 'invalid-transcript';
      if (state.messageError !== reason) {
        state.messageError = reason;
        await atomicJson(statePath, state);
        await logHookEvent(root, { hook: 'turnGate', status: 'transcript-unavailable', reason, modelCalls: 0 }, event);
      }
    }
    if (checkpoint) {
      const feedbackChanged = classifyFeedback && observeFeedback(state, checkpoint);
      if (resumedTurn) await logHookEvent(root, { hook: 'turnGate', status: 'resumed', bytesRead: checkpoint.bytesRead, modelCalls: 0 }, event);
      if (checkpoint.userMessage && state.initialMessagePending) {
        state.initialMessagePending = false;
        const prior = currentDecision(await jsonFile(decisionPath(root, event.session_id, state.turn), null));
        if (!fresh && checkpoint.userMessages === 1 && !prior?.value?.continuation &&
            prior?.pendingMessage === undefined && state.learningPendingMessage === undefined) checkpoint.userMessage = null;
      }
      if (!fresh && checkpoint.userMessage && state.userEpoch !== `user-${checkpoint.userMessage}`) {
        const path = decisionPath(root, event.session_id, state.turn);
        const prior = currentDecision(await jsonFile(path, null));
        const completedPendingRow = completesPendingMessage(state, checkpoint);
        state.userEpoch = `user-${checkpoint.userMessage}`; state.epoch = state.userEpoch; if (context) context.epoch = state.epoch;
        if (!completedPendingRow || state.learningPendingMessage !== checkpoint.userPosition) delete state.learningOutcome;
        delete state.learningPendingMessage; delete state.learningRecorded;
        Object.assign(state, await learningBaselines(root, home, gitProject, event.harness));
        if (completedPendingRow && state.pendingInstructions !== undefined) state.codexInstructions = state.pendingInstructions;
        state.userDecisionIndex = prior?.userEpoch === state.userEpoch ? prior.userDecisionIndex : prior?.decisions.length ?? 0;
        if (prior && completedPendingRow && prior.pendingMessage === checkpoint.userPosition) {
          const last = prior.decisions.at(-1);
          state.userDecisionIndex = prior.decisions.length - 1;
          await atomicJson(path, { ...prior, userEpoch: state.userEpoch, epoch: state.epoch,
            pendingMessage: undefined, userDecisionIndex: state.userDecisionIndex,
            decisions: [...prior.decisions.slice(0, -1), { ...last, epoch: state.epoch }] }, { mode: 0o600 });
        }
        await logHookEvent(root, { hook: 'turnGate', status: 'user-message', bytesRead: checkpoint.bytesRead, modelCalls: 0 }, event);
      }
      const pendingMessage = checkpoint.partial ? checkpoint.cursor.offset : undefined;
      const notificationWake = checkpoint.notification || (!checkpoint.userMessage && state.notificationWake);
      if (feedbackChanged || JSON.stringify(checkpoint.cursor) !== JSON.stringify(state.promptCursor) || state.messageError ||
          state.pendingMessage !== pendingMessage || state.notificationWake !== notificationWake) {
        state.promptCursor = checkpoint.cursor; delete state.messageError;
        if (pendingMessage === undefined) delete state.pendingInstructions;
        else if (event.harness === 'codex' && state.pendingMessage !== pendingMessage) state.pendingInstructions = await personalInstructions();
        state.pendingMessage = pendingMessage; state.notificationWake = notificationWake;
        await atomicJson(statePath, state);
      }
    }
  }
  if (fresh && decisionsPolicy.checks.some(check => check.id === 'feedback') &&
      (checkpoint?.userMessage || event.newHumanPrompt ||
        kind === 'UserPromptSubmit' && !state.transcript_path && !event.steering && event.harness !== 'antigravity')) {
    await resetReviewFeedback(root, event.session_id, state.base);
  }
  if (kind === 'UserPromptSubmit') {
    if (classifyFeedback) await beginFeedback(root, statePath, state, event, checkpoint, previousFeedbackReply).catch(async () => {
      await logHookEvent(root, { hook: 'feedbackClassifier', status: 'failed', reason: 'setup-error', latencyMs: null, costUsd: null }, event).catch(() => {});
    });
    return hermes ? { turnChecks: hermesTurnPrompt(event, decisionsPolicy, state) } : {};
  }
  const feedbackAtStop = staged => !classifyFeedback ? {} : checkFeedback(root, statePath, state, event, staged,
    overrideFor(state, 'stop'), recordCommand(event.session_id, state.turn)).catch(async () => {
      await logHookEvent(root, { hook: 'feedbackStop', status: 'error', reason: 'state-error' }, event).catch(() => {});
      return {};
    });
  if (kind === 'Stop') {
    const staged = currentDecision(await jsonFile(decisionPath(root, event.session_id, state.turn), null));
    if (hermes) {
      try { await persistTurn(root, state, event, { status: 'not-enforced' }, staged); }
      finally { await learningGate(root, state, statePath, { ...event, stop_hook_active: true }, staged, home); }
      return {};
    }
    const learning = await learningGate(root, state, statePath, event, staged, home);
    if (learning.decision) return learning;
  }
  if (['PreToolUse', 'PostToolUse'].includes(kind)) {
    const result = await editingEvent(root, state, statePath, event, decisionsPolicy);
    if (kind !== 'PreToolUse' || !policy.enabled || result.hookSpecificOutput?.permissionDecision === 'deny') return result;
    if (reviewDispatch(event) || toolName(event) === 'spawn_agent') return { hookSpecificOutput: { hookEventName: kind,
      additionalContext: 'For review, run run_review.py here or have an authorized delegate run it and return the evidence directory. A report alone is advisory.' } };
    const target = publicationTarget(event);
    if (target === undefined) return result;
    const review = await evaluateReview(root, state, policy, startup);
    await checkPublishedCommit(root, state, policy, target, review);
    await logHookEvent(root, { hook: 'deliveryReview', phase: kind, ...review }, event);
    if (review.status === 'unresolved-target') return { hookSpecificOutput: { hookEventName: kind,
      permissionDecision: 'deny', permissionDecisionReason: 'Publish one locally resolvable source revision at a time for review.' } };
    if (review.status === 'block') return { hookSpecificOutput: { hookEventName: kind,
      permissionDecision: 'deny', permissionDecisionReason: reviewReason(event.session_id, state) } };
    return result;
  }
  if (kind !== 'Stop') return {};
  if (policy.enabled === false) {
    const staged = currentDecision(await jsonFile(decisionPath(root, event.session_id, state.turn), null));
    const feedback = await feedbackAtStop(staged);
    if (classifyFeedback && state.feedbackJob && !feedback.decision && !(await checkMemory()).decision) await persistTurn(root, state, event, { status: 'not-enforced' }, staged);
    return feedback;
  }
  const current = await evaluateReview(root, state, policy, startup);
  if (event.review_checkpoint === 'delivery' && current.status !== 'block') await checkPublishedCommit(root, state, policy, 'HEAD', current);
  const { lines, sinceReview } = current;
  let { status } = current;
  if (status === 'block' && event.review_checkpoint !== 'delivery') status = 'deferred';
  if (event.harness !== 'codex' && status === 'block' && /(?:Independent review blocked|Revisione indipendente bloccata):\s*\S.+/i.test(event.last_assistant_message ?? '')) status = 'blocker';
  const staged = currentDecision(await jsonFile(decisionPath(root, event.session_id, state.turn), null));
  const reasons = status === 'block' ? [reviewReason(event.session_id, state)] : [];
  const strict = event.harness === 'codex';
  if (strict && status === 'block' && overrideFor(state, 'stop')) { status = 'override'; reasons.length = 0; }
  let block = reasons.length > 0 && (strict || !event.stop_hook_active); const blockPath = `${statePath}.${digest(state.turn + ':' + state.epoch)}.blocked`;
  const retry = event.stop_hook_active === true || await exists(blockPath);
  const first = block && await claimFile(blockPath, status);
  if (block && !strict) block = first;
  if (status === 'block' && !block) status = 'second-stop';
  await logHookEvent(root, { hook: 'reviewGate', status, disposition: block ? (first ? 'denied' : 'retry-denied') : status === 'second-stop' ? 'unresolved' : status, retry, lines, sinceReview, hash: current.hash }, event);
  const feedback = block ? {} : await feedbackAtStop(staged);
  if (!block && !feedback.decision && !(await checkMemory()).decision) await persistTurn(root, state, event, { status, lines, sinceReview, hash: current.hash }, staged);
  let review_blocked = false; try { review_blocked = !['reviewed', 'below-threshold', 'external-change', 'waived', 'deferred'].includes(status) && (await readFile(blockPath, 'utf8')) === 'block'; } catch (error) { if (error.code !== 'ENOENT') throw error; }
  return { ...(block ? { decision: 'block', reason: [...reasons, ...(strict ? [`For an explicit override, run ${overrideCommand(event, state, 'stop')} with the real reason.`] : [])].join('\n') } : feedback), review_blocked }; }); }
async function persistTurn(root, state, event, review, staged) {
  staged ??= currentDecision(await jsonFile(decisionPath(root, event.session_id, state.turn), null));
  if (staged) {
    const marker = `${decisionPath(root, event.session_id, state.turn)}.recorded`;
    if (!await claimFile(marker)) return;
    try {
      const transcriptPath = state.transcript_path ?? null, transcriptOffset = transcriptPath ? (await lstat(transcriptPath)).size : null; const decisions = staged.decisions, first = decisions[0];
      const edited = event.harness === 'hermes' ? null : await lstat(`${decisionPath(root, event.session_id, state.turn)}.edited`).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; });
      await appendRecord(root, 'turns', { ...staged.value, requestedAt: first.requestedAt, decidedAt: first.decidedAt, decisions, userDecisionIndex: staged.userDecisionIndex ?? 0, edited, addedSeconds: decisions.reduce((sum, d) => sum + Math.max(0, Date.parse(d.decidedAt) - Date.parse(d.requestedAt)) / 1000, 0), review, sessionId: event.session_id, turnId: state.turn, previousTurnId: state.previousTurnId, ts: new Date().toISOString(), transcriptPath, transcriptOffset });
    } catch (error) { await unlink(marker); throw error; }
    await logHookEvent(root, { hook: 'turnGate', status: 'recorded' }, event);
  }
}
function queueHealthRepair(home) {
  const child = spawn(process.execPath, [fileURLToPath(new URL('./heal.mjs', import.meta.url))], { cwd: tmpdir(), detached: true, stdio: 'ignore', windowsHide: true, env: { ...process.env, HOME: home, USERPROFILE: home } });
  child.on('error', () => {});
  child.unref();
}
function hermesTurnPrompt(event, { checks }, state) {
  const semantic = checks.filter(({ id }) => id === 'feedback' || id === 'frustration');
  if (!semantic.length) return '';
  const command = recordCommand(event.session_id, event.turn_id, process.execPath);
  const powerShell = process.platform === 'win32' ? `\nIn PowerShell, run\n${recordCommand(event.session_id, event.turn_id, process.execPath, true)}` : '';
  const schema = Object.fromEntries(checks.map(({ id }) => [id, { [decisionFields(id)[0]]: false }]));
  const lesson = state.learningFiles ? 'Use lesson only for a verified edit to a shared owner. ' : state.memoryLearningFiles ? 'Use lesson only for a verified edit in the configured Git memory repository. ' : 'This profile has no verifiable lesson owner; do not use lesson. ';
  return `Geppetto turn checks: evaluate the current user message in context. Plain steering is not feedback or frustration; if neither applies, do not record anything. If either applies, apply the relevant skill and record the decision before answering, even on a direct reply. From ${event.cwd}, run\n${command}${powerShell}\nMinimal schema: ${JSON.stringify(schema)}. Set userCorrection true only when this message corrects preceding work. For a substantive correction, even when calm, use $geppetto-learn to check for reusable prevention. For frustration, close the episode before answering. ${lesson}Other outcomes are covered (existing rule path), one-off (concrete reason), or blocked (owner path, reason and signal key). Record the outcome in this same turn with the command above and a JSON payload such as {"learning":{"outcome":"one-off","reason":"<specific reason>"}}.\n${semantic.map(({ id, question, skill }) => `${id}: ${question} If true, use $${skill} and supply ${decisionFields(id).slice(1).join(' and ')}.`).join('\n')}`;
}

async function dispatch(event, { runCommand = run, now = Date.now, home, codexHome = nativeReviewHome(), queueHealthRepair: queueRepair = queueHealthRepair } = {}) {
  if (!event || typeof event !== 'object') throw new UsageError('Hook input must be an event object');
  const learningChild = process.env.GEPPETTO_LEARNING_CHILD === '1';
  if (event.harness === 'hermes') return completionEvent(event, resolve(codexHome), home);
  if (event.hook_event_name === 'SessionStart') {
    if (learningChild) return {};
    const result = await (async () => {
      if (event.session_id) await captureResources(event, { home, runCommand });
      return sessionStart(event, { home, now });
    })().catch(error => {
      console.error('Geppetto SessionStart diagnostic: ' + redact(error.message).replace(/\s+/g, ' '));
      return {};
    });
    const extra = await healthContext({ home, now: now(), queueRepair }).catch(() => '');
    if (!extra) return result;
    const additionalContext = [result.hookSpecificOutput?.additionalContext, extra].filter(Boolean).join('\n');
    return { ...result, hookSpecificOutput: { ...result.hookSpecificOutput, hookEventName: 'SessionStart', additionalContext } };
  }
  let memoryCheck;
  const checkMemory = () => memoryCheck ??= memorySyncGate(event, { home, runCommand });
  const { review_blocked, ...review } = await completionEvent(event, resolve(codexHome), home, checkMemory);
  if (!learningChild) {
    await logReads(event, { home });
    if (event.hook_event_name === 'Stop' && event.session_id && !event.stop_hook_active) await captureResources(event, { home, runCommand });
  }
  if (review.hookSpecificOutput?.permissionDecision === 'deny') return review;
  const memorySync = await checkMemory();
  if (event.hook_event_name === 'Stop' && memorySync.decision) {
    return { ...memorySync, reason: [review.reason, memorySync.reason].filter(Boolean).join('\n\n') };
  }
  const learning = review.decision === 'block' ? {} : await learningEvent({ ...event, review_blocked }, now, { runCommand });
  if (event.hook_event_name === 'PreToolUse' && review.hookSpecificOutput?.additionalContext) return review;
  const native = await nativeMemoryEvent(event, { home });
  if (event.hook_event_name === 'UserPromptSubmit') return {};
  if (event.hook_event_name === 'PostToolUse') {
    const additionalContext = [review, memorySync, native, learning].map(result => result.hookSpecificOutput?.additionalContext).filter(Boolean).join('\n');
    return additionalContext ? { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext } } : {};
  }
  if (event.hook_event_name === 'Stop') return review.decision ? review : learning;
  if (typeof event.tool_name !== 'string' || !event.tool_input) throw new UsageError('Hook input needs tool_name and tool_input');
  if (!isShellTool(event)) return {};
  const input = event.tool_input, eventName = event.hook_event_name ?? 'PreToolUse';
  const cwd = resolve(event.cwd ?? '.', input.cwd ?? input.workdir ?? '.');
  const gitPushFlags = new Set(['-C', '-c', '--git-dir', '--work-tree', '--repo', '--receive-pack', '--exec', '-o', '--push-option']);
  const commands = commandSegments(toolCommand(event)).map(segment => {
    const parsed = commandArgs(segment);
    return parsed.executable?.toLowerCase() === 'git' ? commandArgs(segment, { argumentFlags: gitPushFlags }) : parsed;
  }).filter(({ flags }) => !['--dry-run', '--help', '-h'].some(flag => flags.has(flag)));
  const create = commands.find(({ executable, positional, flags }) => executable?.toLowerCase() === 'gh' &&
    positional[0] === 'pr' && positional[1] === 'create' && !flags.has('--repo') && !flags.has('-R'));
  if (create) {
    const { flags } = create, bodyFile = flags.get('--body-file') ?? flags.get('-F'), body = flags.get('--body') ?? flags.get('-b');
    let feedback;
    if (bodyFile && bodyFile !== '-') {
      try {
        const file = resolve(cwd, bodyFile);
        if (!statSync(file).isFile()) throw new Error('Expected a regular file');
        feedback = sectionFeedback(readFileSync(file, 'utf8'), cwd, runCommand);
      } catch (error) { feedback = `Geppetto: PR body file could not be checked (${error.code ?? 'read error'}). Run gate-sections.mjs --pr <file> before creating the PR.`; }
    } else if (body !== undefined) feedback = sectionFeedback(body, cwd, runCommand);
    else feedback = 'Geppetto: provide --body-file <file> and run gate-sections.mjs --pr <file> before creating the PR. CI checks the final PR body.';
    return { hookSpecificOutput: { hookEventName: eventName, additionalContext: feedback } };   }
  const push = commands.find(({ executable, positional, flags }) => executable?.toLowerCase() === 'git' && positional[0] === 'push' && !flags.has('-n'));
  if (push) {
    const directory = resolve(cwd, push.flags.get('-C') ?? '.');
    const pr = runCommand('gh', ['pr', 'view', '--json', 'body'], { cwd: directory });
    let feedback = 'Geppetto: current PR body is unavailable. Run gate-sections.mjs --pr <body-file> before pushing; CI checks the final PR body.';
    if (pr.status === 0) {
      try { const body = JSON.parse(pr.stdout).body; if (typeof body === 'string') feedback = sectionFeedback(body, directory, runCommand); }
      catch { feedback = 'Geppetto: gh returned an unreadable PR body; run gate-sections.mjs --pr <body-file>. CI checks the final PR body.'; }
    }
    return { hookSpecificOutput: { hookEventName: eventName, additionalContext: feedback } };   }
  return {}; }
export async function handleEvent(event, options) {
  if (isAntigravityEvent(event, options?.harness)) {
    const normalized = normalizeAntigravityEvent(event);
    const context = { harness: 'antigravity', sessionId: normalized?.session_id ?? null, turnId: null, epoch: null, ...(normalized?.hook_event_name === 'Stop' && { stopAttemptId: randomUUID() }) };
    return withCommandDeadline(hookWorkBudgetMs, () =>
      recordContext.run(context, () => handleAntigravityEvent(normalized, { ...options, harness: 'antigravity' }, handleWithEvidence)));
  }
  const harness = options?.harness ?? (event?.turn_id || process.env.PLUGIN_ROOT ? 'codex'
    : process.env.CLAUDE_PLUGIN_ROOT || (event?.session_id && event.hook_event_name !== 'SessionStart') ? 'claude' : null);
  const context = { harness, sessionId: event?.session_id ?? null, turnId: event?.turn_id ?? null, epoch: null, ...(event?.hook_event_name === 'Stop' && { stopAttemptId: randomUUID() }) };
  return withCommandDeadline(hookWorkBudgetMs, () =>
    recordContext.run(context, () => handleWithEvidence(event && { ...event, harness }, options)));
}

async function handleWithEvidence(event, options) {
  try { return await dispatch(event, options); }
  catch (error) {
    const timedOut = error.code === 'GEPPETTO_HOOK_DEADLINE' || commandSignal()?.aborted;
    const phase = event?.hook_event_name;
    const promptFailure = phase === 'UserPromptSubmit' && (event.harness === 'hermes' || (event.harness === 'codex' && timedOut));
    if (!['PreToolUse', 'PostToolUse', 'Stop'].includes(phase) && !promptFailure) throw error;
    const diagnostic = error => redact(error.message).replace(/[\r\n]+/g, ' ').slice(0, 500);
    const message = promptFailure && timedOut ? 'Hook deadline exceeded. ' + diagnostic(error) : diagnostic(error);
    let journalError, stopState, firstError;
    try {
      await withCommandDeadline(2500, async () => {
        const root = await projectRoot(event.cwd ?? '.');
        const statePath = turnStatePath(root, event.session_id ?? 'unknown');
        // Recovery must tolerate the state corruption that brought the hook here.
        const state = currentState(await readTurnState(root, event.session_id ?? 'unknown', event.turn_id).catch(() => null));
        const context = recordContext.getStore();
        if (context && state && (!event.turn_id || event.turn_id === state.turn)) {
          context.turnId ??= state.turn;
          context.epoch ??= state.epoch;
          if (phase === 'Stop') stopState = state;
        }
        await ignoreLocalFiles(root, ['/hook-state/']);
        await mkdir(dirname(statePath), { recursive: true });
        const marker = statePath + '.' + digest(JSON.stringify([context?.turnId, context?.epoch, phase])) + '.error';
        firstError = await claimFile(marker);
        if (firstError) try {
          await logHookEvent(root, { hook: 'completion', phase, status: 'error', eligibleEdit: phase === 'PreToolUse' && modifyingTool(event), error: message }, event);
        } catch (cause) { await unlink(marker); throw cause; }
      }, { renew: timedOut });
    } catch (cause) {
      journalError = cause;
    }
    if (timedOut && phase === 'Stop' && !journalError && firstError && stopState &&
        !event.stop_hook_active && !overrideFor(stopState, 'stop')) {
      return { decision: 'block', reason: `Geppetto could not finish checking this turn before the hook deadline. Retry with the checkout available, or record the error with ${overrideCommand(event, stopState, 'stop')}.` };
    }
    if (phase !== 'Stop' || journalError) {
      const fallback = journalError ? ' Journal error: ' + diagnostic(journalError) : '';
      console.error('Geppetto ' + phase + ' diagnostic: ' + message + fallback);
    }
    return {};
  }
}
async function deliveryCheck(session, phase) {
  const root = await projectRoot('.'), state = currentState(await readTurnState(root, session));
  const policy = await reviewPolicy(root);
  if (!policy.enabled) return 0;
  if (!state) throw new UsageError('Review check needs an active session.');
  const startup = await jsonFile(turnStatePath(root, session) + '.startup-review.json', {});
  return recordContext.run({ sessionId: session, turnId: state.turn }, async () => {
    const current = await evaluateReview(root, state, policy, startup);
    const targets = phase === 'pre-push'
      ? readFileSync(0, 'utf8').trim().split(/\r?\n/).map(row => row.split(' ')[1]).filter(sha => sha && !/^0+$/.test(sha))
      : [phase === 'pre-commit' ? ':index' : 'HEAD'];
    for (const target of new Set(targets)) {
      const review = { ...current };
      if (phase !== 'verify' || review.status !== 'block') await checkPublishedCommit(root, state, policy, target, review);
      await logHookEvent(root, { hook: 'deliveryReview', phase, target, ...review }, { session_id: session, turn_id: state.turn });
      if (review.status === 'unresolved-target') throw new UsageError('The outgoing commit cannot be resolved for review.');
      if (review.status === 'block') {
        if (phase === 'pre-commit') {
          console.error('Geppetto: independent review required before push. You can amend this commit after review. Only skip review if the maintainer explicitly authorizes this change.');
          return 0;
        }
        console.error(reviewReason(session, state));
        return 1;
      }
      if (phase === 'verify') console.log(JSON.stringify(review));
    }
    return 0;
  });
}

export const main = async args => {
  if (args.length === 2 && args[0] === '--git-review' && ['pre-commit', 'pre-push'].includes(args[1])) {
    const session = process.env.GEPPETTO_SESSION_ID || process.env.CODEX_THREAD_ID;
    if (!session) return 0;
    try { return await deliveryCheck(session, args[1]); }
    catch (error) {
      if (args[1] === 'pre-push') throw error;
      console.error('Geppetto: review status unavailable. Run --check-review before push.');
      return 0;
    }
  }
  const nativeHarness = args.length === 2 && args[0] === '--harness' && ['codex', 'claude', 'antigravity'].includes(args[1]) ? args[1] : undefined;
  if (!args.length || nativeHarness) {
    let rawEvent;
    try {
      return await hookMain([], 'Hook', event => { rawEvent = event; return handleEvent(event, { harness: nativeHarness }); });
    } catch (error) {
      console.error(`Geppetto hook diagnostic: ${redact(error.message).replace(/[\r\n]+/g, ' ')}`);
      const failOpen = isAntigravityEvent(rawEvent, nativeHarness) && (rawEvent?.hookEventName ?? rawEvent?.hook_event_name) === 'PreToolUse' ? { decision: 'allow' } : {};
      console.log(JSON.stringify(failOpen));
      return 0;
    }
  }
  const opts = parseArgs(args, { flags: ['--current-turn', '--record-review', '--check-review'], values: ['--base', '--outcome', '--record-turn', '--session', '--turn', '--evidence', '--reason'] });
  if (opts['--check-review'] && opts['--session'] && !opts._.length && Object.keys(opts).every(key => ['_', '--check-review', '--session'].includes(key))) {
    return deliveryCheck(opts['--session'], 'verify');
  }
  if (opts['--current-turn'] && opts['--session'] && Object.keys(opts).every(key => ['_', '--current-turn', '--session'].includes(key)) && !opts._.length) {
    const state = currentState(await readTurnState(await projectRoot('.'), opts['--session']));
    if (!state) throw new UsageError('No matching active session for the requirements screen. Check hook activation and UserPromptSubmit errors in hook-events.jsonl.');
    console.log(JSON.stringify({ session: opts['--session'], turn: state.turn }));
    return 0;
  }
  if (opts['--record-turn'] && opts['--session'] && opts._.length === 0 && Object.keys(opts).every(key => ['_', '--record-turn', '--session', '--turn'].includes(key))) {
    let value; try { value = JSON.parse(opts['--record-turn'] === '-' ? readFileSync(0, 'utf8') : opts['--record-turn']); } catch { throw new UsageError('Turn decision must be JSON.'); }
    console.log(JSON.stringify(await recordTurn(await projectRoot('.'), opts['--session'], opts['--turn'], value))); return 0;
  }
  if (!opts['--record-review'] || !opts['--base'] || !opts['--outcome'] || opts._.length) throw new UsageError('Usage: hook.mjs --record-review --base <ref> --outcome <passed|findings|waived|not-mine|pre-existing> --evidence <review-output-directory> or --reason <reason>');
  const review = await recordReview(await projectRoot('.'), opts['--base'], opts['--outcome'], {
    session: opts['--session'], turn: opts['--turn'], evidence: opts['--evidence'], reason: opts['--reason'], onFindings: console.error,
  });
  console.log(JSON.stringify(review)); return 0;
};
if (isMain(import.meta.url)) await cli(main);
