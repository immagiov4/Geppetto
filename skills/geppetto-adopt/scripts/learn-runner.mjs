import { resolve, delimiter, isAbsolute } from 'node:path';
import { existsSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { redact } from './signal.mjs';
export function learningCommand(name) {
  if (!['claude', 'codex'].includes(name)) return null;
  for (const directory of (process.env.PATH ?? '').split(delimiter).filter(isAbsolute)) {
    const paths = [resolve(directory, process.platform === 'win32' ? `${name}.exe` : name), resolve(directory, name === 'codex' ? 'node_modules/@openai/codex/bin/codex.js' : 'node_modules/@anthropic-ai/claude-code/cli.js')];
    for (const path of paths) if (existsSync(path)) return path.endsWith('.js') ? { executable: process.execPath, prefix: [path] } : { executable: path, prefix: [] };
  }
  return null; }
export function stopLearningProcessTree(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    const taskkill = resolve(process.env.SystemRoot, 'System32/taskkill.exe');
    const killed = spawnSync(taskkill, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 });
    if (killed.status === 0) return;
    child.kill('SIGKILL');
    return;
  }
  try { process.kill(-child.pid, 'SIGKILL'); }
  catch (error) { if (error.code !== 'ESRCH') throw error; }
}

export const codexDisabledFeatures = ['shell_tool', 'multi_agent', 'multi_agent_v2', 'apps', 'plugins', 'browser_use', 'computer_use', 'image_generation', 'memories', 'code_mode', 'code_mode_only', 'skill_mcp_dependency_install'];
export class LearningContractError extends Error {}
export async function executeLearning({ cwd, prompt, host, output = 'ignore', maintenance = false, weeklyDraft = '', weeklyReads = [], weeklyErrors = '', trial = null }) {
  const command = learningCommand(host);
  if (!command) throw new Error(`Install ${host} CLI and sign in with your subscription account.`);
  const tools = ['Read', 'Glob', 'Grep', ...(maintenance ? ['MaintainEvidence'] : ['Write', 'Edit']), ...(weeklyDraft ? ['ProposeExperiments'] : []), ...(trial ? ['RunWeeklyCommand', 'SaveWeeklyDecision'] : [])];
  const server = { command: process.execPath, args: [fileURLToPath(new URL('./learner-tools.mjs', import.meta.url)), cwd, maintenance ? 'maintenance' : 'workspace-write', JSON.stringify(tools), trial ? '' : fileURLToPath(new URL('../../', import.meta.url)), weeklyDraft, JSON.stringify(weeklyReads), weeklyErrors, JSON.stringify(trial)] };
  const args = host === 'claude'
    ? ['-p', '--setting-sources', '', '--permission-mode', 'dontAsk', '--strict-mcp-config', '--mcp-config', JSON.stringify({ mcpServers: { geppetto_files: server } }), '--tools', '', '--allowedTools', ...tools.map(tool => `mcp__geppetto_files__${tool}`)]
    : ['exec', '--ignore-user-config', '--skip-git-repo-check', '--sandbox', 'read-only', '--config', 'forced_login_method="chatgpt"', '--config', 'approval_policy="never"', ...codexDisabledFeatures.flatMap(feature => ['--config', `features.${feature}=false`]), '--config', 'web_search="disabled"', '--config', `mcp_servers={geppetto_files={command=${JSON.stringify(server.command)},args=${JSON.stringify(server.args)},default_tools_approval_mode="approve"}}`, '-'];
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:OPENAI_API_KEY|OPENAI_BASE_URL|ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|ANTHROPIC_BASE_URL|CLAUDE_CODE_USE_.*|OPENROUTER_API_KEY|T3_.*)$/i.test(key)));
  await new Promise((done, reject) => {
    const child = spawn(command.executable, [...command.prefix, ...args], { cwd, windowsHide: true, shell: false, detached: !!trial && process.platform !== 'win32', stdio: ['pipe', output, output], env: { ...env, GEPPETTO_LEARNING_CHILD: '1' } });
    let timedOut = false;
    const timer = trial && setTimeout(() => { timedOut = true; stopLearningProcessTree(child); }, Math.max(0, trial.deadline - Date.now()));
    child.once('error', () => { clearTimeout(timer); reject(new Error('Learning CLI could not start.')); });
    child.once('close', code => {
      clearTimeout(timer);
      if (timedOut) reject(new Error('Weekly trial reached its time limit.'));
      else if (code === 0) done();
      else reject(new Error('Learning CLI failed (exit ' + (code ?? 'signal') + '); signals remain available.'));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(redact(prompt));
  });
  return 0;
}
