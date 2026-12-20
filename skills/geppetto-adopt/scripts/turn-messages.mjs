import { stateRoot } from './project-records.mjs';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { commandSignal, jsonFile, remainingCommandTime, rejectSymlinks, userHome, withCommandDeadline } from './common.mjs';
import { withLocalLock } from './local-lock.mjs';
import { recordLockRecovery } from './health.mjs';
import { randomUUID, createHash } from 'node:crypto';


// Native hooks allow 30 seconds. Leave five seconds for abort, cleanup and output.
export const hookWorkBudgetMs = 25_000;
const digest = text => createHash('sha256').update(text).digest('hex');
export const decisionPath = (root, session, turn) => resolve(stateRoot(root), 'hook-state', `decision-${digest(session)}-${digest(turn)}.json`);
export const currentDecision = decision => decision && typeof decision.epoch === 'string' && decision.value && Array.isArray(decision.decisions) && decision.decisions.length ? decision : null;
export const turnStatePath = (root, session, turn) => resolve(stateRoot(root), 'hook-state', `review-turn-${digest(session)}${turn ? '-' + digest(turn) : ''}.json`);
export const promptFingerprint = text => digest(text.trim().replace(/\r\n/g, '\n'));
export const isT3Notification = text => /^\[T3 Code: [^\r\n]+, not the user\.\]\r?\n\r?\n/.test(text);
export async function readTurnState(root, session, turn) {
  const activePath = turnStatePath(root, session);
  await rejectSymlinks(activePath);
  const active = await jsonFile(activePath, null);
  return !turn || active?.turn === turn ? active : jsonFile(turnStatePath(root, session, turn), null);
}

/** Read appended complete records, retaining only cursor and user-message identity. */
export async function messageCheckpoint(path, cursor) {
  if (!path) throw Object.assign(new Error('Transcript path unavailable.'), { code: 'TRANSCRIPT_PATH_MISSING' });
  const info = await stat(path, { bigint: true }), size = Number(info.size), identity = `${info.dev}:${info.ino}`;
  const start = cursor?.path === path && cursor.identity === identity && Number.isSafeInteger(cursor.offset) && cursor.offset >= 0 && cursor.offset <= size ? cursor.offset : 0;
  let offset = start, bytesRead = 0, pending = Buffer.alloc(0), userMessage = null, userMessages = 0;
  let userPosition, userFingerprint, notification = false;
  if (size > start) for await (const chunk of createReadStream(path, { start, end: size - 1, signal: commandSignal() })) {
    remainingCommandTime();
    bytesRead += chunk.length; pending = Buffer.concat([pending, chunk]); let end;
    while ((end = pending.indexOf(10)) !== -1) {
      const position = offset, line = pending.subarray(0, end).toString('utf8');
      pending = pending.subarray(end + 1); offset += end + 1;
      if (!line.trim()) continue;
      let record; try { record = JSON.parse(line); } catch { throw new Error('Invalid transcript JSONL record.'); }
      if (record.type === 'USER_INPUT') {
        if (record.source !== 'USER_EXPLICIT') continue;
        if (typeof record.content === 'string' && record.content.trim()) {
          userMessages++;
          userPosition = position; notification = false;
          userFingerprint = promptFingerprint(record.content);
          userMessage = createHash('sha256').update(`${path}:${identity}:${position}:${line}`).digest('hex');
        }
        continue;
      }
      const message = record.type === 'response_item' ? record.payload : record.message;
      if (!message || (message.role ?? record.type) !== 'user') continue;
      if (record.isMeta === true) continue;
      if (record.promptSource === 'system' ||
          (record.entrypoint === 't3-code' && record.promptSource === 'sdk' && typeof message.content === 'string' &&
           isT3Notification(message.content))) {
        notification = true;
        continue;
      }
      const metadata = message.internal_chat_message_metadata_passthrough?.content_item_metadata;
      if (Array.isArray(metadata) && metadata.length && !metadata.some(item => item?.provenance?.type === 'user')) continue;
      const text = typeof message.content === 'string' ? message.content : Array.isArray(message.content)
        ? message.content.filter(block => ['text', 'input_text'].includes(block?.type) && typeof block.text === 'string').map(block => block.text).join('\n') : '';
      if (text.trim()) {
        userMessages++; userPosition = position; notification = false;
        userFingerprint = promptFingerprint(text);
        userMessage = createHash('sha256').update(`${path}:${identity}:${position}:${line}`).digest('hex');
      }
    }
  }
  return { cursor: { path, identity, offset }, userMessage, userMessages, userPosition, userFingerprint, notification, partial: offset < size, bytesRead };
}

/** Serialize one session's state changes and recover a verified abandoned owner. */
export function withTurnLock(path, action, { home = userHome(), now = Date.now, timeoutMs = hookWorkBudgetMs } = {}) {
  return withCommandDeadline(timeoutMs, async () => {
    await rejectSymlinks(dirname(path));
    return withLocalLock(path, action, { wait: true, now, signal: commandSignal(),
      onRecovery: healed => recordLockRecovery(home, 'lock:turn', 'an abandoned turn lock', now(), healed).catch(() => {
        console.error('Geppetto could not record the abandoned turn lock recovery attempt.');
      }),
    });
  });
}
