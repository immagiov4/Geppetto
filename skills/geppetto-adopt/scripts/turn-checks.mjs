import { UsageError } from './common.mjs';
import { readFileSync } from 'node:fs';
export const defaultTurnChecks = JSON.parse(readFileSync(new URL('./turn-checks.json', import.meta.url), 'utf8'));
const delegatedResults = '^(wait_agent|Task|Agent|task_result|invoke_subagent|task_status|t3_thread_read|t3_thread_wait)$';
const legacyRearmTools = new Map([
  ['^(Bash|exec_command|shell_command|shell)$', '^(Bash|PowerShell|exec_command|shell_command|shell|run_command)$'],
  ['^(Bash|exec_command|shell_command|shell|run_command)$', '^(Bash|PowerShell|exec_command|shell_command|shell|run_command)$'],
  ['^(wait_agent|Task|Agent|task_result)$', delegatedResults],
  ['^(wait_agent|Task|Agent|task_result|invoke_subagent)$', delegatedResults],
  ['^(wait_agent|Task|Agent|task_result|invoke_subagent|task_status|t3_thread_read)$', delegatedResults],
]);
const upgradeRearm = rules => Array.isArray(rules)
  ? rules.map(rule => rule && typeof rule.tool === 'string' && legacyRearmTools.has(rule.tool)
    ? { ...rule, tool: legacyRearmTools.get(rule.tool) } : rule)
  : rules;
const upgradeChecks = checks => Array.isArray(checks)
  ? checks.map(check => check?.id === 'requirements' && check.skill === 'requirements-blast-radius'
    ? { ...check, skill: 'geppetto-spec' } : check)
  : checks;
export const turnPolicy = ({ turnChecks }) => {
  const policy = { ...defaultTurnChecks, ...(Array.isArray(turnChecks) ? { checks: turnChecks } : turnChecks) };
  return { ...policy, checks: upgradeChecks(policy.checks), rearmOn: upgradeRearm(policy.rearmOn) };
};
export function validateTurnPolicy(config) {
  const supplied = config.turnChecks, policy = turnPolicy(config);
  const valid = text => typeof text === 'string' && text.trim() && !/[\r\n]/.test(text);
  const reserved = ['learning', 'continuation', 'review', 'userCorrection', 'requestedAt', 'decidedAt', 'decisions', 'userDecisionIndex', 'addedSeconds', 'edited', 'sessionId', 'turnId', 'previousTurnId', 'ts', 'transcriptPath', 'transcriptOffset', '__proto__', 'constructor', 'prototype'];
  if (supplied !== undefined && !Array.isArray(supplied) && (!supplied || typeof supplied !== 'object' || Object.keys(supplied).some(key => !['checks', 'rearmOn'].includes(key))) || !Array.isArray(policy.checks) || policy.checks.some(check => !check || !/^[a-z][\w-]*$/.test(check.id) || reserved.includes(check.id) || !valid(check.question) || !valid(check.skill)) || new Set(policy.checks.map(check => check.id)).size !== policy.checks.length) throw new UsageError('Invalid turnChecks: use unique {id, question, skill} checks.');
  if (!Array.isArray(policy.rearmOn)) throw new UsageError('Invalid turnChecks.rearmOn: use tool rules with optional command, gh or script intent.');
  for (const rule of policy.rearmOn) {
    if (!rule || !valid(rule.tool) || ['command', 'gh', 'script', 'path'].some(key => rule[key] !== undefined && !valid(rule[key])) || rule.flags !== undefined && (!Array.isArray(rule.flags) || rule.flags.some(flag => !/^--[\w-]+$/.test(flag))) || Object.keys(rule).some(key => !['tool', 'command', 'gh', 'script', 'path', 'flags'].includes(key))) throw new UsageError('Invalid turnChecks.rearmOn rule.');
    try { for (const pattern of [rule.tool, rule.command, rule.script, rule.path].filter(Boolean)) new RegExp(pattern); } catch { throw new UsageError('Invalid turnChecks.rearmOn regular expression.'); }
  }
}
export const decisionFields = id => ({ requirements: ['changes', 'what'], feedback: ['applies', 'on', 'action'], frustration: ['applies', 'cause', 'prevention'] })[id] ?? ['applies', 'reason'];
export const userTurnDecision = row => row?.decisions?.[0]?.decision ?? row;
export const toolName = event => typeof event.tool_name === 'string' ? event.tool_name.split(/[.:/]/).at(-1) : '';
export const toolCommand = event => typeof event.tool_input === 'string' ? event.tool_input : event.tool_input?.command ?? event.tool_input?.cmd ?? event.tool_input?.CommandLine ?? '';
export const delegationTool = event => toolName(event).replace(/^mcp__.+__/, '');
export const reviewDispatch = event => delegationTool(event) === 'delegate_task' && event.tool_input?.role === 'review';
const nativeFileWriter = /^(write|edit|multiedit|apply_patch|(?:mcp__\w+__)?(?:write_file|write_text_file|append_file|edit_file|patch_file|create_file|delete_file|move_file))$/i;
const shellTool = /^(bash|powershell|exec_command|shell_command|shell|run_command)$/i;
export const isShellTool = event => shellTool.test(toolName(event));
const fileCommands = /^(?:set-content|add-content|clear-content|out-file|new-item|remove-item|move-item|copy-item|rename-item|rm|rmdir|mkdir|mv|cp|touch|tee|truncate|del|erase|ren)$/i;
export const nativeFileTool = event => nativeFileWriter.test(toolName(event));
// Native agents have no structured role. Apply the same turn check as an untyped T3 task.
export const implementationDelegate = event => toolName(event) === 'spawn_agent' ||
  (delegationTool(event) === 'delegate_task' && [undefined, 'general', 'implementation'].includes(event.tool_input?.role));
export const modifyingTool = event => nativeFileTool(event) || implementationDelegate(event) ||
  (shellTool.test(toolName(event)) && commandSegments(toolCommand(event)).some(writesFromShell));
const words = command => (command.match(/(?:[^\s"']+|"(?:\\.|[^"\\])*"|'[^']*')+/g) ?? []).map(word => word.replace(/"((?:\\.|[^"\\])*)"|'([^']*)'/g, (_, double, single) => double === undefined ? single : double.replace(/\\(["\\])/g, '$1')));
const valueFlags = new Set(['-C', '--git-dir', '--work-tree', '--prefix', '--cwd', '--registry', '--dir', '--repo', '-R', '--hostname', '--head', '--header', '-H', '--method', '-X', '--jq', '-q', '--template', '-t', '--field', '-F', '--raw-field', '-f', '--input', '--cache', '--preview', '-p', '--json', '--limit', '-L', '--branch', '-b', '--commit', '-c', '--job', '-j', '--body-file', '--body', '--record-turn', '--session', '--turn', '--match-head-commit', '--subject', '--author-email']);
export function commandArgs(command, { strictPrefix = false, argumentFlags = valueFlags } = {}) {
  const tokens = words(command), executable = tokens.shift()?.split(/[\\/]/).at(-1)?.replace(/\.exe$/i, ''), positional = [], flags = new Map();
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (strictPrefix && token === '--') { positional.push(...tokens.slice(i + 1)); break; } if (!token.startsWith('-')) { positional.push(token); continue; }
    const separator = token.indexOf('='), name = separator < 0 ? token : token.slice(0, separator);
    if (strictPrefix && !positional.length && separator < 0 && !argumentFlags.has(name) && !['-m', '--test'].includes(name)) break;
    flags.set(name, separator >= 0 ? token.slice(separator + 1) : argumentFlags.has(name) ? tokens[++i] : true);
  }
  return { executable, positional, flags };
}
export const commandSegments = command => (command.match(/(?:[<>]&[\d-]+|>\||[^"';&|\r\n]|"(?:\\.|[^"\\])*"|'[^']*')+/g) ?? ['']);
// Match direct publication commands, never prose or a read-only preview.
export function publicationTarget(event) {
  if (delegationTool(event) === 'pull_request_create') return event.tool_input?.head || 'HEAD';
  if (!shellTool.test(toolName(event))) return;
  const targets = [];
  const gitValues = new Set(['-C', '-c', '--git-dir', '--work-tree', '--repo', '--receive-pack', '--exec', '-o', '--push-option']);
  for (const command of commandSegments(toolCommand(event))) {
    const parsed = commandArgs(command);
    const executable = parsed.executable?.toLowerCase();
    const { positional, flags } = executable === 'git'
      ? commandArgs(command.replace(/\s+\d*>>?\s*(?:"[^"]*"|'[^']*'|\S+)/g, ''), { argumentFlags: gitValues }) : parsed;
    if (['--dry-run', '--help', '-h'].some(flag => flags.has(flag))) continue;
    if (executable === 'gh' && positional[0] === 'pr' && positional[1] === 'create') {
      targets.push(flags.get('--head') || flags.get('-H') || 'HEAD');
    }
    if (executable === 'git' && positional[0] === 'push' && !flags.has('-n') && !flags.has('--delete') && !flags.has('-d')) {
      if (['--all', '--branches', '--mirror', '--tags'].some(flag => flags.has(flag))) return null;
      const refs = positional.slice(2);
      if (!refs.length) targets.push('HEAD');
      for (let i = 0; i < refs.length; i++) {
        const ref = refs[i].replace(/^\+/, '');
        if (ref === ':') return null;
        if (ref === 'tag') { targets.push('refs/tags/' + refs[++i]); continue; }
        if (ref.startsWith(':')) continue;
        targets.push(ref.split(':')[0]);
      }
    }
  }
  // Ambiguous or multiple sources need separate delivery decisions.
  return targets.length > 1 ? null : targets[0];
}
const nullTarget = /^(?:\/dev\/null|nul:?|\$null)$/i;
const quotedNullTarget = /^(?:\/dev\/null|nul:?)$/i;
function writesFromShell(command) {
  const unquoted = command.replace(/"((?:\\.|[^"\\])*)"|'([^']*)'|\\[<>]/g, (_, double, single) => {
    const text = double ?? single;
    return text !== undefined && quotedNullTarget.test(text) ? text : 'x';
  });
  for (const [, target] of unquoted.matchAll(/(?:>>|>\|?)(?![>&])\s*([^\s&;|<>)}]+)/g)) {
    if (!nullTarget.test(target)) return true;
  }
  const [name, ...args] = words(command), executable = name?.split(/[\\/]/).at(-1)?.replace(/\.exe$/i, '').toLowerCase();
  if (fileCommands.test(executable ?? '')) return !args.some(arg => /^-(?:whatif|help|-help)$/i.test(arg));
  if (executable === 'tee-object') return !args.some(arg => /^-variable$/i.test(arg));
  if (executable === 'sed') return args.some(arg => /^-i|^--in-place(?:=|$)/.test(arg));
  if (executable === 'find') return args.includes('-delete');
  if (executable === 'node') {
    const inline = args.findIndex(arg => ['-e', '--eval'].includes(arg));
    return inline >= 0 && /\b(?:writeFile|appendFile|createWriteStream|unlink|rename|mkdir|rmdir|rm|copyFile|truncate)(?:Sync)?\s*\(/.test(args[inline + 1] ?? '');
  }
  if (/^(?:py|python(?:3(?:\.\d+)?)?)$/.test(executable ?? '')) {
    const inline = args.indexOf('-c');
    return inline >= 0 && /(?:\bopen\([^,\r\n]+,\s*(?:mode\s*=\s*)?['"][waxrbt]*[wax+][waxrbt+]*['"]|\.(?:write_text|write_bytes|unlink|rename|mkdir|rmdir|touch)\s*\()/.test(args[inline + 1] ?? '');
  }
  return false;
}
export const reviewResult = (event, policy) => reviewDispatch(event) || commandSegments(toolCommand(event)).some(command => {
  const { executable, positional, flags } = commandArgs(command);
  if (words(command).some(token => ['--help', '-h'].includes(token))) return false;
  return policy.rearmOn.some(rule => {
    const name = delegationTool(event);
    const pattern = new RegExp(rule.tool);
    if (!pattern.test(toolName(event)) && !(['task_status', 't3_thread_read', 't3_thread_wait'].includes(name) && pattern.test(name))) return false;
    if (!rule.gh && !rule.script) return !rule.command || new RegExp(rule.command).test(command);
    if (rule.script) return /^(python(?:3)?|py)$/.test(executable) && !flags.has('-c') && !flags.has('-m') && new RegExp(rule.script).test(positional[0] ?? '');
    const subcommand = rule.gh.split(' ');
    return executable === 'gh' && subcommand.every((word, i) => positional[i] === word) && (!rule.path || new RegExp(rule.path).test(positional[subcommand.length] ?? '')) && (!rule.flags || rule.flags.every(flag => flags.has(flag) && flags.get(flag) !== 'false'));
  });
});
export function turnMetrics(rows) {
  const edited = rows.filter(row => row.edited === true), delays = edited.filter(row => Number.isFinite(row.addedSeconds)).map(row => row.addedSeconds).sort((a, b) => a - b);
  const next = edited.map(row => rows.find(after => after.sessionId === row.sessionId && after.previousTurnId === row.turnId)); const classified = next.filter(row => typeof row?.userCorrection === 'boolean');
  return { editedTurns: edited.length, measuredTurns: delays.length, medianAddedSeconds: delays.length ? (delays[Math.floor((delays.length - 1) / 2)] + delays[Math.floor(delays.length / 2)]) / 2 : null, correctedNextMessage: classified.filter(row => row.userCorrection).length, classifiedNextMessages: classified.length, unclassifiedNextMessages: next.length - classified.length };
}
