import { readFile, readdir } from 'node:fs/promises';
import { delimiter, isAbsolute, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { homedir } from 'node:os';
import { statSync } from 'node:fs';
import { run } from './common.mjs';

const dayMs = 86_400_000;
const codexSessionId = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;

export function reviewMaterialSeal(fingerprint) {
  const entries = Object.entries(fingerprint).sort(([left], [right]) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
  return createHash('sha256').update(JSON.stringify(entries)).digest('hex');
}

function openCodeExecutable() {
  if (process.platform !== 'win32') return 'opencode';
  for (const dir of (process.env.PATH ?? '').split(delimiter).filter(isAbsolute)) {
    for (const name of ['opencode.exe', 'node_modules/@opencode/cli/bin/opencode.exe']) {
      const file = resolve(dir, name);
      try {
        if (statSync(file, { throwIfNoEntry: false })?.isFile()) return file;
      } catch (error) {
        if (!['EACCES', 'EPERM', 'ENOTDIR'].includes(error.code)) throw error;
      }
    }
  }
  return 'opencode.exe';
}

function openCodeSession(thread, call, response, bound, events, fingerprint) {
  if (!/^ses_[A-Za-z0-9_-]+$/.test(thread) || !Number.isFinite(call.elapsed_seconds) || call.elapsed_seconds < 0 ||
      !events.length || events.some(event => event.sessionID !== thread || event.type === 'error')) return false;
  // The verifier controls the executable and reads only this stage from the native store.
  const result = run(openCodeExecutable(), ['session', 'export', thread, '--standalone'],
    { cwd: homedir(), maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0) return false;
  try {
    const { info, messages } = JSON.parse(result.stdout);
    const users = messages.filter(message => message.type === 'user');
    const assistants = messages.filter(message => message.type === 'assistant');
    const idle = messages.filter(message => message.type === 'idle');
    if (info.id !== thread || info.parentID || info.fork || info.outcome !== 'succeeded' ||
        users.length !== 1 || idle.length !== 1 || idle[0].outcome !== 'succeeded' ||
        messages.indexOf(users[0]) >= messages.indexOf(assistants[0]) ||
        messages.indexOf(assistants.at(-1)) >= messages.indexOf(idle[0]) ||
        !bound(users[0].text) || createHash('sha256').update(users[0].text).digest('hex') !== call.prompt_sha256) return false;
    for (const { agent, model, content } of assistants) {
      const id = model.providerID + '/' + model.id + (model.variant ? '#' + model.variant : '');
      if (agent !== 'geppetto-review' || !model.providerID || !model.id ||
          (id !== call.requested_model && id !== call.requested_model + '#default') || id !== call.effective?.model ||
          content.some(part => part.type === 'tool' &&
            (part.name !== 'read' || typeof part.state?.input?.path !== 'string' || !Object.hasOwn(fingerprint, part.state.input.path)))) return false;
    }
    const last = assistants.at(-1);
    const finish = events.filter(event => event.type === 'step_finish').at(-1)?.part;
    const output = events.filter(event => event.type === 'text' && event.part.messageID === last.id);
    return finish?.messageID === last.id && finish.reason === 'stop' && finish.tokens.output > 0 &&
      output.map(event => event.part.text).join('') === response &&
      last.content.filter(part => part.type === 'text').map(part => part.text).join('') === response;
  } catch { return false; }
}

/** Check native evidence without retaining the exported archive. */
export async function completedReviewSession(home, thread, call, response, materialSeal, expectedStage, expectedShards, assignedIds, runtime = 'codex', events = [], fingerprint) {
  const bound = text => {
    const materialLine = 'Review material SHA-256: ' + materialSeal;
    const shardLinePrefix = 'Review shards: ';
    const batchPrefix = 'Review candidate IDs: ';
    const matchesBatch = line => {
      if (!assignedIds) return true;
      if (!line.startsWith(batchPrefix)) return false;
      try {
        const batch = JSON.parse(line.slice(batchPrefix.length));
        return Array.isArray(batch) && isDeepStrictEqual(batch.sort(), assignedIds);
      } catch { return false; }
    };
    return text?.split(/\r?\n/).some((line, index, lines) =>
        line === materialLine && matchesBatch(lines[0]) &&
        (expectedStage === undefined || lines[index + 1] === 'Review stage: ' + expectedStage) &&
        (expectedShards !== undefined
          ? lines[index + 2] === shardLinePrefix + expectedShards
          : expectedStage === undefined || !lines[index + 2]?.startsWith(shardLinePrefix)));
  };
  if (runtime === 'opencode') return openCodeSession(thread, call, response, bound, events, fingerprint);
  if (runtime !== 'codex') return false;
  if (!codexSessionId.test(thread) || !Number.isFinite(call.started_at)) return false;
  const start = call.started_at * 1000;
  const date = instant => new Date(instant).toISOString().slice(0, 10).replaceAll('-', '/');
  for (const day of new Set([date(start), date(start - dayMs), date(start + dayMs)])) {
    const folder = resolve(home, 'sessions', day);
    const sessions = await readdir(folder).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
    const archive = sessions.find(path => path.startsWith('rollout-') && path.endsWith(thread + '.jsonl'));
    if (!archive) continue;
    const records = (await readFile(resolve(folder, archive), 'utf8')).split('\n').filter(line => line.trim()).map(JSON.parse);
    const identified = records.some(record => record.type === 'session_meta' && record.payload?.id === thread);
    const isStage = (record, type) => record.type === 'event_msg' && record.payload?.type === type;
    const starts = records.filter(record => isStage(record, 'task_started'));
    const finishes = records.filter(record => isStage(record, 'task_complete'));
    const [start] = starts, [finish] = finishes;
    if (!identified || starts.length !== 1 || finishes.length !== 1 ||
        !start.payload.turn_id || start.payload.turn_id !== finish.payload.turn_id) return false;
    const matches = records.slice(records.indexOf(start) + 1, records.indexOf(finish)).some(record => record.type === 'response_item' && record.payload?.role === 'user' &&
      record.payload.content?.some(part => part.type === 'input_text' && bound(part.text)));
    if (!matches || typeof finish.payload.last_agent_message !== 'string') return false;
    try { return isDeepStrictEqual(JSON.parse(finish.payload.last_agent_message), JSON.parse(response)); }
    catch { return false; }
  }
  return false;
}
