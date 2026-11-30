import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { atomicJson, gitOutput, jsonFile, run } from './common.mjs';
import { redact } from './signal.mjs';

const execute = promisify(execFile);
const image = 'node:22-bookworm';
export const trialBudgetMs = 15 * 60_000;
const outputLimit = 256 * 1024;

export function stopWeeklyShell(name) {
  return run('docker', ['rm', '-f', name], { timeout: 10_000 });
}

export function verifyWeeklyShell(cwd) {
  const context = run('docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], { cwd });
  const endpoint = process.env.DOCKER_HOST || context.stdout?.trim();
  if (context.status !== 0 || !/^(?:unix:\/\/\/|npipe:\/\/\/)/.test(endpoint ?? '')) {
    throw new Error('A local Docker sandbox is unavailable.');
  }
  const available = run('docker', ['image', 'inspect', image], { cwd });
  if (available.status !== 0) throw new Error(`The local Docker sandbox needs ${image}.`);
}

export function weeklyTree(cwd, index) {
  const git = args => gitOutput(cwd, args, { env: { ...process.env, GIT_INDEX_FILE: index }, timeout: 15_000 });
  git(['read-tree', 'HEAD']);
  git(['add', '--all']);
  return git(['write-tree']);
}

export async function weeklyShell(cwd, command, { deadline, container, proof }) {
  if (typeof command !== 'string' || !command.trim()) throw new Error('A shell command is required.');
  if (cwd.includes(',') || cwd.includes('\n')) throw new Error('The sandbox worktree path cannot be mounted.');
  const timeout = deadline - Date.now();
  if (timeout <= 0) throw new Error('The trial reached its time limit.');
  const tree = weeklyTree(cwd, proof + '.index');
  const bind = (source, target) => `type=bind,source=${source},target=${target}`;
  const user = process.platform === 'win32' ? [] : ['--user', `${process.getuid()}:${process.getgid()}`];
  const args = ['run', '--rm', '--name', container, '--pull', 'never', '--network', 'none', '--read-only',
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--pids-limit', '128',
    ...user,
    '--tmpfs', '/tmp:rw,nosuid,nodev', '--env', 'HOME=/tmp', '--env', 'CI=1', '--env', 'GIT_OPTIONAL_LOCKS=0',
    '--mount', bind(cwd, '/workspace'), '--mount', bind(cwd + '/.git', '/workspace/.git') + ',readonly',
    '--workdir', '/workspace', image, 'timeout', '--signal=KILL', `${timeout / 1000}s`, '/bin/sh', '-c', command];
  let exit = 0, stdout, stderr;
  try { ({ stdout, stderr } = await execute('docker', args, { cwd, windowsHide: true, timeout, maxBuffer: outputLimit })); }
  catch (error) {
    exit = error.code; ({ stdout, stderr } = error);
    if (!Number.isInteger(exit) || exit === 125) throw new Error('The sandbox command failed to start, timed out or exceeded its output limit.');
  } finally { stopWeeklyShell(container); }
  const previous = await jsonFile(proof, []);
  const checkedTree = tree === weeklyTree(cwd, proof + '.index') ? tree : null;
  await atomicJson(proof, [...previous, { exit, tree: checkedTree, command: redact(command) }], { mode: 0o600 });
  return redact(`Exit ${exit}\n${stdout ?? ''}${stderr ?? ''}`);
}

export async function saveWeeklyDecision(file, decision) {
  const { adopt, reason, before, after } = decision;
  if (typeof adopt !== 'boolean' || typeof reason !== 'string' || !reason.trim() ||
      ![before, after].every(value => Number.isFinite(value) && value >= 0) || adopt && after >= before) {
    throw new Error('A trial decision needs comparable measurements and a reason.');
  }
  await atomicJson(file, { adopt, reason: redact(reason.trim()), before, after }, { mode: 0o600 });
  return 'Saved weekly trial decision';
}
