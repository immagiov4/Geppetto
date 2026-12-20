import { createHash, randomUUID } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import { atomicJson, claimFile, jsonFile } from './common.mjs';
import { logHookEvent } from './hook-events.mjs';
import { projectRecords } from './project-records.mjs';
import { delegationTool } from './turn-checks.mjs';
import { turnStatePath } from './turn-messages.mjs';

export const checkpoints = ['local', 'contract-gap', 'architecture-stop', 'unsupported'];
export const checkpointHint = `feedback.checkpoint must be one of ${checkpoints.join(', ')} when feedback.applies is true.`;
export function feedbackReminder(round, awaitingReview = false) {
  const escalation = round > 1 ? `Review round #${round} in the consecutive findings streak${awaitingReview ? ' if this review reports findings' : ''}. Check previously patched areas before repeating the fix and review cycle. ` : '';
  return `${escalation}Use $receive-work-feedback. Classify each finding as a local defect, contract gap, architecture gap or unsupported. Run the Scope Checkpoint before editing or delegating fixes or another review. Close refuted findings unless new evidence challenges the rebuttal. Apply Architecture Stop when a supported fix exceeds scope. Ask the maintainer only for open product, authorization or contract decisions.${round > 1 ? ` ${checkpointHint}` : ''}`;
}

const feedbackPath = (root, session) => `${turnStatePath(root, session)}.review-feedback.json`;
export async function readReviewFeedback(root, session, base) {
  const saved = await jsonFile(feedbackPath(root, session), null);
  return saved?.base === base ? saved : null;
}
const save = (root, session, feedback) => atomicJson(feedbackPath(root, session), feedback, { mode: 0o600 });
export async function resetReviewFeedback(root, session, base) {
  if (await readReviewFeedback(root, session, base)) await save(root, session, { base, since: Date.now(), round: 0 });
}

function reviewKey(row) {
  return JSON.stringify(row.evidence?.sessions ? [row.outcome, [...row.evidence.sessions].sort()] : [row.outcome, row.ts, row.hash]);
}
async function reviewHistory(root, base, since = 0, recover = true) {
  const records = await projectRecords(root, 'reviews', { currentWorktree: true, recover });
  const seen = new Set();
  let round = 0, last;
  for (const record of records) {
    if (record.base !== base || !(Date.parse(record.ts) >= since) || !['passed', 'findings'].includes(record.outcome)) continue;
    const key = reviewKey(record);
    if (seen.has(key)) continue;
    seen.add(key);
    last = { key, outcome: record.outcome };
    round = record.outcome === 'passed' ? 0 : round + 1;
  }
  return { round, last };
}

function parseResponse(value) {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return undefined; }
}
function toolResponse(event) {
  const response = parseResponse(event.tool_response);
  return response?.structuredContent ?? parseResponse(response?.content?.[0]?.text) ?? response ?? {};
}

/** A delegated read matches only the review launched in this session. */
export function matchesReviewRead(event, feedback) {
  const name = delegationTool(event);
  const result = toolResponse(event);
  if (name === 'wait_agent') return !result.timed_out && !result.timedOut;
  if (name === 't3_thread_read' || name === 't3_thread_wait') {
    if (!feedback?.childThreadId || event.tool_input?.threadId !== feedback.childThreadId) return false;
    return name === 't3_thread_read' || (result.status === 'completed' && !result.timedOut);
  }
  if (name !== 'task_status') return true;
  return Boolean(feedback?.taskId && event.tool_input?.taskId === feedback.taskId &&
    (result?.workState ? result.workState === 'result_available' : result?.status === 'completed') &&
    (!result.latestTerminalStatus || result.latestTerminalStatus === 'completed'));
}

export function reviewToolFailed(event) {
  const envelope = parseResponse(event.tool_response);
  const result = toolResponse(event);
  return event.tool_error || envelope?.isError || envelope?.is_error || result?.isError || result?.is_error ||
    result?.exitCode || result?.exit_code || ['error', 'failed', 'cancelled', 'interrupted'].includes(result?.status) ||
    (typeof event.tool_response === 'string' && /(?:Process exited with code |(?:^|\n)Exit code:?\s*)-?[1-9]\d*/.test(event.tool_response));
}

export async function beginReviewFeedback(root, session, base, current, event) {
  const { taskId, childThreadId } = toolResponse(event) ?? {};
  const id = event.tool_use_id ?? taskId;
  const marker = id && `${feedbackPath(root, session)}.${createHash('sha256').update(String(id)).digest('hex')}.received`;
  if (marker && !await claimFile(marker)) return null;
  try {
    const history = await reviewHistory(root, base, current?.since);
    const passed = history.last?.outcome === 'passed' && history.last.key !== current?.lastRecord;
    const feedback = { base, since: current?.since, round: Math.max(passed ? 0 : current?.round ?? 0, history.round) + 1,
      epoch: randomUUID(), awaitingRecord: true, lastRecord: history.last?.key,
      taskId: typeof taskId === 'string' ? taskId : undefined, childThreadId: typeof childThreadId === 'string' ? childThreadId : undefined };
    await save(root, session, feedback);
    return feedback;
  } catch (error) {
    if (marker) await unlink(marker);
    throw error;
  }
}

export async function receiveReviewFeedback(root, session, base, current) {
  const history = await reviewHistory(root, base, current?.since, false);
  const passed = history.last?.outcome === 'passed' && history.last.key !== current?.lastRecord;
  const feedback = { ...current, base, round: Math.max(1, passed ? 0 : current?.round ?? 0, history.round),
    lastRecord: history.last?.key ?? current?.lastRecord, epoch: randomUUID(),
    awaitingRecord: passed || (current?.awaitingRecord ?? true), resolved: false, checkpoint: undefined };
  await save(root, session, feedback);
  return feedback;
}

export async function confirmReviewFeedback(root, record, session) {
  const current = session ? await readReviewFeedback(root, session, record.base) : null;
  const history = await reviewHistory(root, record.base, current?.since);
  const key = reviewKey(record);
  if (!session || history.last?.key !== key || current?.lastRecord === key) return Math.max(current?.round ?? 0, history.round);
  if (record.outcome === 'passed') {
    await save(root, session, { base: record.base, since: current?.since, round: 0, lastRecord: key });
    return 0;
  }
  const round = Math.max(history.round, (current?.round ?? 0) + (current?.awaitingRecord ? 0 : 1));
  await save(root, session, { ...current, base: record.base, round, lastRecord: key, awaitingRecord: false,
    epoch: current?.awaitingRecord ? current.epoch : randomUUID(), checkpoint: current?.awaitingRecord ? current.checkpoint : undefined,
    resolved: current?.awaitingRecord ? current.resolved : false });
  return round;
}

export async function requestReviewFeedback(root, session, feedback) {
  if (feedback.resolved) return false;
  const marker = `${feedbackPath(root, session)}.${feedback.epoch}.requested`;
  if (!await claimFile(marker)) return false;
  try { return Boolean(await pendingReviewFeedback(root, session, feedback)); }
  catch (error) { await unlink(marker); throw error; }
}

export async function pendingReviewFeedback(root, session, feedback) {
  if (!feedback?.epoch || feedback.resolved) return null;
  const { last } = await reviewHistory(root, feedback.base, feedback.since, false);
  // --record-review also supports callers without a session. Pick up their pass before asking for a decision.
  if (last?.outcome === 'passed' && last.key !== feedback.lastRecord) {
    await save(root, session, { base: feedback.base, since: feedback.since, round: 0, lastRecord: last.key });
    return null;
  }
  return feedback;
}

export async function resolveReviewFeedback(root, session, feedback, decision) {
  if (!feedback?.epoch || feedback.resolved) return false;
  await save(root, session, { ...feedback, resolved: true, checkpoint: decision.checkpoint });
  return true;
}

export function logReviewFeedback(root, event, status, feedback, context = '') {
  const round = feedback?.round ?? 1;
  return logHookEvent(root, { hook: 'turnGate', status, round, escalated: round > 1, checkpoint: feedback?.checkpoint ?? null,
    injectedBytes: Buffer.byteLength(context), modelCalls: 0 }, event);
}
