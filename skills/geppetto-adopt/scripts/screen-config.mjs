import { resolve } from 'node:path';
import { jsonFile, run, userHome } from './common.mjs';
import { samePath } from './codex-hook-trust.mjs';
import { projectRecords } from './project-records.mjs';

async function publicOrigin(root) {
  const git = run('git', ['config', '--get', 'remote.origin.url'], { cwd: root, timeout: 1000 });
  if (git.status !== 0) return false;
  const match = git.stdout.trim().match(/^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com(?::22)?\/|git@github\.com:)([\w.-]+\/[\w.-]+?)(?:\.git)?$/);
  if (!match) return false;
  try {
    const response = await fetch('https://api.github.com/repos/' + match[1],
      { signal: AbortSignal.timeout(2000), headers: { accept: 'application/vnd.github+json' } });
    if (!response.ok) return false;
    const repo = await response.json();
    return repo.private === false && repo.full_name?.toLowerCase() === match[1].toLowerCase();
  } catch {
    return false;
  }
}

export async function screenSourceStatus(root, { home = userHome(), config, publicWithoutKey = true } = {}) {
  config ??= await jsonFile(resolve(root, '.geppetto/config.json'), {});
  const project = root === home ? undefined : config?.screen?.shareSource;
  const key = Boolean(process.env.OPENROUTER_API_KEY);
  if (typeof project === 'boolean') return { shareSource: project, scope: 'project', key };
  const user = (await jsonFile(resolve(home, '.geppetto/config.json'), {}))?.screen?.shareSource;
  if (typeof user === 'boolean') return { shareSource: user, scope: 'user', key };
  return (key || publicWithoutKey) && await publicOrigin(root) ? { shareSource: true, scope: 'public', key }
    : { shareSource: null, scope: 'unset', key };
}

export const screenChoiceReminder = 'Geppetto semantic screening: source sharing is unset. Ask once for the user default and record the answer with screen.py --user --share-source yes|no.';

export const screenCredentialsMismatch = 'credentials failure stage does not qualify';

// Return the first failed condition for a receipt, or null when it applies.
export async function screenRunMismatch(root, runId, session, turn, started) {
  if (typeof runId !== 'string' || !/^[a-f\d]{32}$/.test(runId)) return 'missing or malformed run ID';
  const row = (await projectRecords(root, 'hook-events', { recover: false })).findLast(
    row => row.hook === 'requirementsScreen' && row.runId === runId);
  if (!row) return 'run ID not found in the hook journal';
  if (row.sessionId !== session) return 'session mismatch';
  if (row.turnId !== turn) return 'turn mismatch';
  if (typeof row.worktree !== 'string' || !samePath(root, row.worktree)) return 'worktree mismatch';
  const timestamp = Date.parse(row.ts);
  if (!(timestamp >= started)) return Number.isNaN(timestamp) ? 'invalid receipt timestamp' : 'receipt older than the turn';
  if (row.mode !== 'decisions') return 'mode must be decisions';
  const git = run('git', ['rev-parse', 'HEAD'], { cwd: root, timeout: 1500 });
  if (git.status !== 0) return 'current HEAD cannot be resolved';
  if (row.revision !== git.stdout.trim()) return 'revision must match the current HEAD';
  if (row.stage === 'credentials') return screenCredentialsMismatch;
  if (['completed', 'partial'].includes(row.status) ||
      (row.status === 'timed-out' && row.reason === 'screen timed out') ||
      (row.status === 'failed' && ['catalog', 'decisions'].includes(row.stage))) return null;
  return 'status or failure stage does not qualify';
}
