import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, delimiter, dirname, isAbsolute, resolve } from 'node:path';
import { atomicJson, gitOutput, jsonFile, rejectSymlinks, run } from './common.mjs';
import { redact } from './signal.mjs';
import { learningCommand, stopLearningProcessTree } from './learn-runner.mjs';

const windows = process.platform === 'win32';
const hostPath = (process.env.PATH ?? '').split(delimiter).filter(isAbsolute);
const executableName = name => windows ? name + '.exe' : name;
const hostExecutable = name => hostPath.map(path => resolve(path, executableName(name))).find(existsSync);
const outputLimit = 256 * 1024;

export function runWeeklyHost(program, args, options) {
  const executable = isAbsolute(program) ? program : hostExecutable(program);
  if (!executable) return { status: null, error: new Error(`${program} is unavailable on the host PATH.`) };
  return run(executable, args, options);
}

function execute(program, args, { cwd, env, windowsHide, timeout, maxBuffer }) {
  return new Promise((done, reject) => {
    const executable = isAbsolute(program) ? program : hostExecutable(program);
    const child = spawn(executable, args, { cwd, env, windowsHide, detached: !windows, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = { stdout: [], stderr: [] };
    let bytes = 0, stopped = false;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      stopLearningProcessTree(child);
    };
    const timer = setTimeout(stop, timeout);
    for (const stream of ['stdout', 'stderr']) child[stream].on('data', chunk => {
      bytes += chunk.length;
      if (bytes > maxBuffer) stop();
      else chunks[stream].push(chunk);
    });
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', code => {
      clearTimeout(timer);
      const output = Object.fromEntries(Object.entries(chunks).map(([stream, buffers]) => [stream, Buffer.concat(buffers).toString('utf8')]));
      if (code === 0 && !stopped) done(output);
      else reject(Object.assign(new Error('Weekly command failed.'), output, { code: stopped ? null : code }));
    });
  });
}

export function stopWeeklyShell(name) {
  return runWeeklyHost('docker', ['rm', '-f', name], { timeout: 10_000 });
}

function verifyContainer(cwd, image) {
  const context = runWeeklyHost('docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], { cwd });
  const endpoint = process.env.DOCKER_HOST || context.stdout?.trim();
  if (context.status !== 0 || !/^(?:unix:\/\/\/|npipe:\/\/\/)/.test(endpoint ?? '')) {
    throw new Error('A local Docker sandbox is unavailable.');
  }
  const available = runWeeklyHost('docker', ['image', 'inspect', image], { cwd });
  if (available.status !== 0) throw new Error(`The local Docker sandbox needs ${image}.`);
}

export function weeklyTree(cwd, index) {
  const git = args => gitOutput(cwd, args, { execute: runWeeklyHost, env: { ...process.env, GIT_INDEX_FILE: index }, timeout: 15_000 });
  git(['read-tree', 'HEAD']);
  git(['add', '--all']);
  return git(['write-tree']);
}

function containerArgs(cwd, command, { timeout, container, image }) {
  if (cwd.includes(',') || cwd.includes('\n')) throw new Error('The sandbox worktree path cannot be mounted.');
  const bind = (source, target) => `type=bind,source=${source},target=${target}`;
  const user = windows ? [] : ['--user', `${process.getuid()}:${process.getgid()}`];
  return ['run', '--rm', '--name', container, '--pull', 'never', '--network', 'none', '--read-only',
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--pids-limit', '128', ...user,
    '--tmpfs', '/tmp:rw,nosuid,nodev', '--env', 'HOME=/tmp', '--env', 'CI=1', '--env', 'GIT_OPTIONAL_LOCKS=0',
    '--mount', bind(cwd, '/workspace'), '--mount', bind(cwd + '/.git', '/workspace/.git') + ',readonly',
    '--workdir', '/workspace', image, 'timeout', '--signal=KILL', `${timeout / 1000}s`, '/bin/sh', '-c', command];
}

function codexBinary() {
  const command = learningCommand('codex');
  if (!command || !command.prefix.length) return command?.executable;
  const require = createRequire(command.prefix[0]);
  const platforms = { win32: 'pc-windows-msvc', linux: 'unknown-linux-musl', darwin: 'apple-darwin' };
  const target = `${process.arch === 'arm64' ? 'aarch64' : 'x86_64'}-${platforms[process.platform]}`;
  const packageName = `@openai/codex-${process.platform}-${process.arch}`;
  try {
    const directory = dirname(require.resolve(packageName + '/package.json'));
    return resolve(directory, 'vendor', target, 'bin', executableName('codex'));
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
    return null;
  }
}

function installedTools(tool) {
  const name = executableName(tool);
  const candidates = hostPath.map(path => resolve(path, name));
  if (tool === 'node') {
    candidates.push(process.execPath);
    const locations = [
      [process.env.NVM_HOME, '', []],
      [process.env.NVM_DIR, 'versions/node', ['bin']],
      [process.env.FNM_DIR, 'node-versions', ['installation', ...(windows ? [] : ['bin'])]],
      [process.env.VOLTA_HOME, 'tools/image/node', [...(windows ? [] : ['bin'])]],
    ];
    for (const [location, store, bin] of locations) {
      if (!location || !isAbsolute(location)) continue;
      const root = resolve(location, store);
      if (!existsSync(root)) continue;
      for (const entry of readdirSync(root).sort()) {
        if (/^v?\d+\.\d+\.\d+$/.test(entry)) candidates.push(resolve(root, entry, ...bin, name));
      }
    }
  }
  return [...new Set(candidates.filter(existsSync))];
}

function hostSandbox(cwd, binaries, scratch) {
  const executable = codexBinary();
  if (!executable || !existsSync(executable)) throw new Error('Install the Codex CLI with native sandbox support.');
  const shell = windows ? hostExecutable('pwsh') : '/bin/sh';
  if (!shell) throw new Error('Native weekly trials on Windows need PowerShell 7.');
  const profile = 'geppetto-weekly-' + randomUUID();
  const tools = [shell, hostExecutable('git'), ...binaries].filter(Boolean);
  const directories = [...new Set(tools.flatMap(path => [dirname(path), dirname(realpathSync(path))]))];
  const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(?:SystemRoot|WINDIR|USERPROFILE|LOCALAPPDATA|APPDATA|CODEX_HOME|COMSPEC|PATHEXT|LANG|LC_ALL)$/i.test(key)));
  const env = { ...baseEnv, PATH: [...new Set([...binaries.map(dirname), ...hostPath])].join(delimiter),
    TEMP: scratch, TMP: scratch, TMPDIR: scratch, CI: '1', GIT_OPTIONAL_LOCKS: '0' };
  const root = path => JSON.stringify(path.replaceAll('\\', '/'));
  const permissions = ['":minimal"="read"', ...directories.map(path => root(path) + '="read"'),
    root(cwd) + '="write"', root(resolve(cwd, '.git')) + '="read"'];
  const args = ['sandbox', '-C', cwd, '--permission-profile', profile,
    '-c', `permissions.${profile}.filesystem={${permissions.join(',')}}`,
    '-c', `permissions.${profile}.network.enabled=false`,
    ...(windows ? ['-c', 'windows.sandbox="mxc"'] : [])];
  return { executable, args, env, shell, scratch, platform: process.platform };
}

function nativeArgs(command, { platform, shell, scratch, env: { PATH: path } }) {
  if (platform !== 'win32') return [shell, '-ec', command];
  const ps = text => "'" + text.replaceAll("'", "''") + "'";
  const env = scratch ? `$env:TEMP = ${ps(scratch)}
$env:TMP = $env:TEMP
$env:TMPDIR = $env:TEMP
$env:PATH = ${ps(path)}` : '';
  const script = `${env}
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
try {
${command}
} catch {
  if ($_.FullyQualifiedErrorId -eq 'ProgramExitedWithNonZeroCode') { exit $LASTEXITCODE }
  throw
}`;
  return [shell, '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')];
}

export async function verifyWeeklyShell(cwd, { deadline, image }, {
  findTools = installedTools, buildSandbox = hostSandbox, launch = run, now = Date.now,
} = {}) {
  if (image !== undefined) {
    if (typeof image !== 'string' || !/^[a-z0-9][a-z0-9./:_@-]*$/i.test(image)) throw new Error('Invalid weekly container image.');
    verifyContainer(cwd, image);
    return { image, runtime: { image } };
  }
  const pins = ['.node-version', '.nvmrc', '.tool-versions', 'package.json'].map(name => resolve(cwd, name));
  for (const path of pins) await rejectSymlinks(path);
  const [nodeVersion, nvmVersion, toolVersions, pkg] = await Promise.all([
    ...pins.slice(0, -1).map(path => readFile(path, 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return '';
    })), jsonFile(pins.at(-1), {}),
  ]);
  const nodePin = (nodeVersion.trim() || nvmVersion.trim() || pkg.volta?.node ||
    /^(?:nodejs|node)[ \t]+(\S+)/m.exec(toolVersions)?.[1] || '').replace(/^v/, '');
  const bunPin = /^bun@([^+]+)(?:\+.*)?$/.exec(pkg.packageManager ?? '')?.[1] ||
    /^bun[ \t]+(\S+)/m.exec(toolVersions)?.[1];
  const scratch = resolve(cwd, '.weekly-tmp-' + randomUUID());
  await mkdir(scratch);
  await appendFile(resolve(cwd, '.git/info/exclude'), '\n/' + basename(scratch) + '/\n');
  const runtime = { platform: process.platform };
  const selected = [];
  for (const [tool, pin] of [['node', nodePin], ['bun', bunPin]]) {
    const candidates = findTools(tool);
    const versions = [];
    for (const executable of candidates) {
      const remaining = deadline - now();
      if (remaining <= 0) throw new Error('The trial reached its time limit during toolchain verification.');
      const sandbox = buildSandbox(cwd, [executable], scratch);
      const { stdout, status, stderr, error } = launch(sandbox.executable,
        [...sandbox.args, '--', executable, '--version'], { cwd, env: sandbox.env, timeout: remaining });
      const version = stdout?.trim().replace(/^v/, '');
      if (status !== 0 || !/^\d+\.\d+\.\d+(?:[-+][\da-z.-]+)?$/i.test(version ?? '')) {
        throw new Error(`The native sandbox could not start ${tool}: ${stderr?.trim() || error?.message || status}`);
      }
      versions.push(version);
      if (pin && (tool === 'bun' ? version !== pin : version !== pin && !version.startsWith(pin + '.'))) continue;
      runtime[tool] = version;
      selected.push(executable);
      break;
    }
    if (pin && !runtime[tool]) {
      throw new Error(`The checkout pins ${tool} ${pin}; the host toolchain resolved ${versions.join(', ') || 'no installed version'}.`);
    }
  }
  return { ...buildSandbox(cwd, selected, scratch), runtime };
}

export async function weeklyShell(cwd, command, { deadline, container, proof, sandbox }, { execute: launch = execute } = {}) {
  if (typeof command !== 'string' || !command.trim()) throw new Error('A shell command is required.');
  if (!sandbox) throw new Error('The weekly sandbox was not verified.');
  if (deadline <= Date.now()) throw new Error('The trial reached its time limit.');
  if (sandbox.scratch) {
    await rejectSymlinks(sandbox.scratch);
    await mkdir(sandbox.scratch, { recursive: true });
  }
  const tree = weeklyTree(cwd, proof + '.index');
  const timeout = deadline - Date.now();
  if (timeout <= 0) throw new Error('The trial reached its time limit.');
  const { image } = sandbox;
  const args = image ? containerArgs(cwd, command, { timeout, container, image })
    : [...sandbox.args, '--', ...nativeArgs(command, sandbox)];
  let exit = 0, stdout, stderr;
  try { ({ stdout, stderr } = await launch(image ? 'docker' : sandbox.executable, args, { cwd, env: sandbox.env, windowsHide: true, timeout, maxBuffer: outputLimit })); }
  catch (error) {
    exit = error.code; ({ stdout, stderr } = error);
    if (!Number.isInteger(exit) || (image && [124, 125, 137].includes(exit)) || (!image && /^windows sandbox failed:/im.test(stderr ?? ''))) {
      throw new Error('The sandbox command failed to start, timed out or exceeded its output limit.');
    }
  } finally { if (image) stopWeeklyShell(container); }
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
