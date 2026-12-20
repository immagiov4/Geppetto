import { stateRoot } from './project-records.mjs';
import { metricLimits, metricReminder, prTimingNote } from './metric-anomalies.mjs';
import { metricOperation, finishMetric, metricDiagnostic } from './metrics.mjs';
import { readTurnState, withTurnLock, turnStatePath, decisionPath, currentDecision } from './turn-messages.mjs';
import { appendFile, mkdir, readFile, unlink } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { atomicJson, exists, jsonFile, ignoreLocalFiles, learnNudgeDefaults, projectRoot, claimFile } from './common.mjs';
import { logHookEvent } from './hook-events.mjs';
import { eligibleSignals, learningPolicy, localRecords } from './signal.mjs';
export const learningFields = ['outcome', 'path', 'reason', 'key'];
export async function learningEvent(event, now, { runCommand } = {}) {
  if (process.env.GEPPETTO_LEARNING_CHILD === '1') return {};
  const kind = event.hook_event_name ?? 'PreToolUse';
  // Stop cannot carry additional context in Codex or Claude Code; offers reach the session at PostToolUse.
  if (!['UserPromptSubmit', 'PreToolUse', 'PostToolUse'].includes(kind) || typeof event.session_id !== 'string' || !event.session_id) return {};
  const root = await projectRoot(event.cwd ?? '.'); const configPath = resolve(root, '.geppetto/config.json');
  if (!await exists(configPath) && !(kind === 'PostToolUse' && (await localRecords(root, 'signals')).length > 0)) return {};
  const projectConfig = await jsonFile(configPath, {});
  const config = { ...learnNudgeDefaults, ...projectConfig.hooks?.learnNudge };
  const learn = config.enabled || kind === 'PostToolUse' && (await localRecords(root, 'signals')).length > 0;
  const measured = typeof event.tool_use_id === 'string' && event.tool_use_id;
  let operation;
  if (measured && kind === 'PreToolUse') {
    try { operation = metricOperation(event, projectConfig.metrics); }
    catch (error) { await metricDiagnostic(root, event, error); }
  }
  if (!learn && !operation && !(measured && kind === 'PostToolUse')) return {};
  for (const key of ['minToolCalls', 'minDurationMs']) if (!Number.isSafeInteger(config[key]) || config[key] <= 0) throw new Error(`${configPath}:1: hooks.learnNudge.${key} must be a positive integer`);
  const session = createHash('sha256').update(event.session_id).digest('hex'); const state = resolve(stateRoot(root), 'hook-state', session); const activity = resolve(state, 'activity.jsonl');
  const snapshot = turnStatePath(root, event.session_id), hasState = await exists(snapshot) || event.turn_id && await exists(turnStatePath(root, event.session_id, event.turn_id));
  const { active, decision } = hasState ? await withTurnLock(`${snapshot}.lock`, async () => {
    const active = await readTurnState(root, event.session_id, event.turn_id) ?? {}; const decision = kind === 'PostToolUse' && active.turn ? currentDecision(await jsonFile(decisionPath(root, event.session_id, active.turn), null)) : null;
    return { active, decision }; }) : { active: {}, decision: null };
  const messageTurn = active.userEpoch && (!event.turn_id || active.turn === event.turn_id) ? `${active.turn}:${active.userEpoch}` : event.turn_id || active.turn;
  if (kind !== 'PostToolUse') {
    try {
      if (operation) {
        const limits = await metricLimits(root, { sessionId: event.session_id, turnId: event.turn_id ?? active.turn, key: operation.key }, projectConfig.metrics);
        if (limits.expectedMs || limits.warnMs) operation.limits = limits;
      }
      await ignoreLocalFiles(root, ['/hook-state/', '/hook-events.jsonl']);
      await mkdir(state, { recursive: true });
      await appendFile(activity, `${JSON.stringify({ kind, at: now(), id: event.tool_use_id ?? randomUUID(), turn: messageTurn ?? null, operation })}\n`, { mode: 0o600 });
    } catch (error) {
      if (!operation) throw error;
      await metricDiagnostic(root, event, error);
    }
    return {};
  }
  let records, reminder;
  const metricOnly = () => reminder ? { hookSpecificOutput: { hookEventName: kind, additionalContext: reminder } } : {};
  try {
    records = await exists(activity) ? (await readFile(activity, 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse) : [];
    if (measured) {
      const row = await finishMetric(root, state, { ...event, turn_id: event.turn_id ?? active.turn }, records, now());
      const prNote = row || records.some(record => record.kind === 'PreToolUse' && record.id === event.tool_use_id && record.operation?.key === 'gh pr')
        ? await prTimingNote(root, event, row, runCommand) : '';
      const prNotice = prNote && await claimFile(resolve(state, 'pr-' + createHash('sha256').update(event.tool_use_id).digest('hex'))) ? prNote : '';
      reminder = [row && await metricReminder(root, row), prNotice].filter(Boolean).join('\n');
    }
  } catch (error) {
    if (!measured) throw error;
    await metricDiagnostic(root, event, error);
  }
  if (!learn || !records) return metricOnly();
  if (event.harness === 'antigravity') {
    const id = event.tool_use_id ?? randomUUID();
    if (!records.some(record => record.kind === 'PreToolUse' && record.id === id)) {
      const entry = { kind: 'PostToolUse', at: now(), id, turn: messageTurn ?? null };
      await ignoreLocalFiles(root, ['/hook-state/', '/hook-events.jsonl']);
      await mkdir(state, { recursive: true });
      await appendFile(activity, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
      records.push(entry);
    }
  }
  const lastPrompt = records.findLastIndex(record => record.kind === 'UserPromptSubmit' && (!messageTurn || record.turn === messageTurn)); const calls = records.slice(lastPrompt + 1).filter(record => (record.kind === 'PreToolUse' || (event.harness === 'antigravity' && record.kind === 'PostToolUse')) && (!messageTurn || record.turn === messageTurn)); const unique = [...new Map(calls.map(call => [call.id, call])).values()];
  const earliestCall = unique.reduce((min, call) => !min || call.at < min.at ? call : min, null);
  const startAt = earliestCall
    ? (event.harness === 'antigravity' && earliestCall.kind === 'PostToolUse' && lastPrompt >= 0
      ? Math.min(earliestCall.at, records[lastPrompt].at)
      : earliestCall.at)
    : null;
  const elapsedMs = startAt !== null ? now() - startAt : 0;
  const qualified = config.enabled && (unique.length >= config.minToolCalls || elapsedMs >= config.minDurationMs);
  const current = config.enabled && decision && !active.messageError && decision.epoch === active.epoch &&
    decision.userEpoch === active.userEpoch && (decision.userDecisionIndex ?? 0) === (active.userDecisionIndex ?? 0);
  const correction = current && (decision.value.userCorrection === true || decision.value.frustration?.applies === true);
  const assessed = correction || current && decision.value.feedback?.applies === true;
  const offersSignals = projectConfig.hooks?.signalLearning?.enabled !== false;
  if (!qualified && !assessed && (!offersSignals || !(await eligibleSignals(root)).length)) return metricOnly();
  const turn = messageTurn || unique[0]?.turn || records[lastPrompt]?.id || unique[0]?.id || 'signals';
  const lastNudge = resolve(state, 'last-nudge.json');
  await ignoreLocalFiles(root, ['/hook-state/']); await mkdir(state, { recursive: true });
  const keys = await withTurnLock(`${lastNudge}.lock`, async () => {
    const open = (await eligibleSignals(root)).map(row => row.key);
    if (!qualified && !assessed && (!offersSignals || !open.length)) return null;
    const keySet = JSON.stringify(open);
    const last = await jsonFile(lastNudge, null);
    if (last?.keySet === keySet && !correction) return null;
    const turnHash = createHash('sha256').update(turn + keySet).digest('hex');
    const fired = resolve(state, `fired-${turnHash}`);
    if (!await claimFile(fired)) return null;
    const entry = { hook: 'learnNudge', event: kind, session, turn, ts: new Date(now()).toISOString(),
      toolCalls: unique.length, elapsedMs, modelCalls: 0, costUsd: 0 };
    try {
      await logHookEvent(root, entry, event);
      await atomicJson(lastNudge, { keySet }, { mode: 0o600 });
    } catch (error) {
      await unlink(fired);
      throw error;
    }
    return open;
  });
  if (!keys) return metricOnly();
  const categories = learningPolicy(projectConfig).categories;
  return { hookSpecificOutput: { hookEventName: kind, additionalContext: `${reminder ? reminder + '\n' : ''}Use $geppetto-learn in this working turn. Close eligible signals with hook.mjs --record-turn and a learning object. Accepted fields: ${learningFields.map(field => 'learning.' + field).join(', ')}. Supply reason and set outcome to lesson with the changed owner path, covered with the existing rule path, one-off, or blocked with the inaccessible owner path. Supply key to close an offered signal or record blocked. Open keys: ${JSON.stringify(keys)}. Reuse one or open a short slug; record once per session with node "${fileURLToPath(new URL('./signal.mjs', import.meta.url)).replaceAll('\\', '/')}" "<lesson>" --key <key> --session ${JSON.stringify(event.session_id)}${event.turn_id || active.turn ? ` --turn ${JSON.stringify(event.turn_id || active.turn)}` : ''} --category <id>. Assign one primary category per episode in configured order: ${categories.map(row => row.id).join(' > ')}; secondary effects go in --attributes <json-object>. other requires --evidence. User feedback/frustration provenance comes from the turn record. Keep this check internal and continue the task.` } }; }
