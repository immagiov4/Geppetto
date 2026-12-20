import { readFile, mkdir, open, realpath, unlink } from 'node:fs/promises';
import { resolve } from 'node:path';
import { hostname } from 'node:os';
import { jsonFile, atomicJson, userHome, defaultConfig, exists, run, filterHooks } from './common.mjs';
import { machineProject, worktreePaths } from './project-records.mjs';
import { memorySettings } from './memory-config.mjs';
import { setupMemory, bridgeNativeMemory, pruneNativeMemory } from './memory-setup.mjs';
import { memoryJobs } from './memory-jobs.mjs';
import { scheduleMaintenance, disableMaintenance, maintenanceJobs, refreshMaintenanceLauncher } from './maintenance.mjs';
import { syncScheduledChecks, updateHealth } from './health.mjs';
async function stopJobs(machine, path, jobs, unscheduler, execute) {
  for (const name of maintenanceJobs) {
    const previous = machine.jobs[name];
    if (!['scheduled', 'needs-disable', 'starting'].includes(previous?.status)) continue;
    const confirmation = jobs[name];
    if (confirmation?.status === 'disabled' && ((previous.id && confirmation.id !== previous.id) || (previous.scheduler && confirmation.scheduler !== previous.scheduler))) throw new Error('Disabled job confirmation must match the registered scheduler and id.');
    machine.jobs[name] = { ...previous, status: 'needs-disable' };
    await atomicJson(path, machine);
    if (!await unscheduler(name, confirmation?.status === 'disabled' ? confirmation : previous, { execute })) throw new Error(`Disable ${name} in ${previous.scheduler}, then retry with its disabled confirmation through --scheduler-jobs.`);
    machine.jobs[name].status = 'disabled';
    await atomicJson(path, machine);
  }
}
async function attachJobs(machine, path, registry, { home, harness, source, jobs, scheduler, addJobs, machineName }) {
  const previousJobs = { ...machine.jobs };
  const claim = rows => maintenanceJobs.map(name => {
    const own = rows.find(row => row.job === name && row.machine === machineName);
    const owner = own ?? rows.find(row => row.job === name);
    if (owner && owner.machine !== machineName && !addJobs.includes(name) && previousJobs[name]?.status !== 'scheduled') return { name, elsewhere: { ...owner } };
    const row = { machine: machineName, job: name, scheduler: own?.scheduler ?? 'pending', cadence: own?.cadence ?? 'pending', registered: own?.registered ?? new Date().toISOString() };
    if (own) Object.assign(own, row); else rows.push(row);
    return { name };
  });
  // Claim the whole installation before the first scheduler can activate either job.
  const decisions = registry ? await registry.update(claim) : maintenanceJobs.map(name => ({ name }));
  for (const { name, elsewhere } of decisions) {
    if (elsewhere) {
      machine.jobs[name] = { ...elsewhere, status: elsewhere.scheduler === 'pending' ? 'pending-elsewhere' : 'scheduled-elsewhere' };
      await atomicJson(path, machine); continue;
    }
    const previous = previousJobs[name];
    machine.jobs[name] = { ...previous, status: 'starting' };
    await atomicJson(path, machine);
    const osJob = ['windows-task-scheduler', 'cron'].includes(previous?.scheduler);
    let attached;
    try { attached = previous?.status === 'scheduled' && !osJob ? previous : jobs[name] ??
      await scheduler(name, { home, host: previous?.host ?? harness, source, previous }); }
    catch (error) {
      if (previous) machine.jobs[name] = previous;
      else delete machine.jobs[name];
      await atomicJson(path, machine);
      throw error;
    }
    machine.jobs[name] = { ...attached, source: `skills/geppetto-adopt/assets/templates/jobs/${name}.md`, status: attached ? 'scheduled' : 'needs-scheduler' };
    await atomicJson(path, machine);
    if (registry) await registry.update(rows => {
      const index = rows.findIndex(row => row.machine === machineName && row.job === name);
      if (!attached) { if (index !== -1) rows.splice(index, 1); return; }
      const row = { machine: machineName, job: name, scheduler: attached.scheduler, cadence: attached.cadence, registered: index === -1 ? new Date().toISOString() : rows[index].registered };
      if (index === -1) rows.push(row); else rows[index] = row;
    });
  }
}
function filterAntigravityHooks(settings, keep) {
  const spec = settings?.geppetto;
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return;
  let remaining = 0;
  for (const event of ['SessionStart', 'PreInvocation', 'PostInvocation', 'Stop']) {
    if (!Array.isArray(spec[event])) continue;
    spec[event] = spec[event].filter(keep);
    if (!spec[event].length) delete spec[event];
    else remaining += spec[event].length;
  }
  for (const event of ['PreToolUse', 'PostToolUse']) {
    if (!Array.isArray(spec[event])) continue;
    spec[event] = spec[event].map(group => ({ ...group, hooks: (group.hooks ?? []).filter(keep) })).filter(group => group.hooks.length);
    if (!spec[event].length) delete spec[event];
    else remaining += spec[event].length;
  }
  if (!remaining) delete settings.geppetto;
}

/** Reuse machine resources; hook commands point to the recorded package source. */
export async function reconcileMachine(project, target, source, { pluginHooks = false, uninstall = false, home = userHome(), jobs = {}, scheduler = scheduleMaintenance, unscheduler = disableMaintenance, memoryChoice, addJobs = [], machineName = hostname(), execute = run, uninstallMemory } = {}) {
  const isCheckout = await exists(resolve(project, '.git'));
  if (isCheckout) project = await realpath(project);
  const main = machineProject(project);
  for (const [name, job] of Object.entries(jobs)) if (!maintenanceJobs.includes(name) || ['id', 'scheduler', 'cadence', 'nextRun', 'disable'].some(key => typeof job?.[key] !== 'string' || !job[key].trim())) throw new Error('Scheduler registrations need name, id, scheduler, cadence, nextRun and disable command');
  const directory = resolve(home, '.geppetto');
  await mkdir(directory, { recursive: true });
  const lockPath = resolve(directory, 'machine.lock'); const lock = await open(lockPath, 'wx', 0o600);
  try {
    const path = resolve(directory, 'machine.json'); const machine = await jsonFile(path, { projects: {}, hooks: {}, jobs: {} });
    const pruned = await pruneNativeMemory(machine);
    const harness = target === 'agents' ? 'codex' : target;
    if (uninstall) {
      if (!machine.projects[main]?.[target]) {
        if (pruned) await atomicJson(path, machine);
        return machine;
      }
      let lastLocal;
      if (isCheckout) {
        // Settings are checkout-local even when a sibling keeps the machine registration.
        const local = await jsonFile(resolve(project, '.geppetto/install.json'), {});
        lastLocal = !Object.keys(local.installations ?? machine.projects[main]).some(name => name !== target);
        let siblingInstalled = false;
        for (const checkout of worktreePaths(project)) {
          const sibling = resolve(checkout);
          if (sibling === project) continue;
          const installed = (await jsonFile(resolve(sibling, '.geppetto/install.json'), {})).installations?.[target];
          if (installed && machineProject(sibling) === main) siblingInstalled = true;
        }
        if (siblingInstalled) {
          if (lastLocal) await bridgeNativeMemory(project, machine, null, main);
          if (pruned || lastLocal) await atomicJson(path, machine);
          return machine;
        }
      }
      const remaining = Object.entries(machine.projects).flatMap(([root, targets]) =>
        Object.keys(targets).filter(name => root !== main || name !== target));
      if (harness !== 'opencode' && remaining.every(name => name === 'opencode')) {
        await stopJobs(machine, path, jobs, unscheduler, execute);
        const memory = uninstallMemory === undefined ? await memorySettings(project, home) ?? machine.memory : uninstallMemory;
        const registry = await memoryJobs(memory, execute);
        if (registry) await registry.update(rows => { rows.splice(0, rows.length, ...rows.filter(row => row.machine !== machineName)); });
        delete machine.maintenanceSource;
      }
      if (!remaining.length) delete machine.memory;
      delete machine.projects[main][target];
      if (!Object.keys(machine.projects[main]).length) delete machine.projects[main];
      if (lastLocal ?? !machine.projects[main]) await bridgeNativeMemory(project, machine, null, main);
      if (!Object.values(machine.projects).some(project => project[harness] || (harness === 'codex' && project.agents))) {
        const installed = machine.hooks[harness];
        if (installed?.commands) {
          const settings = await jsonFile(installed.source, {});
          if (harness === 'antigravity') filterAntigravityHooks(settings, hook => !installed.commands.includes(hook.command));
          else filterHooks(settings, hook => !installed.commands.includes(hook.command));
          await atomicJson(installed.source, settings);
        }
        delete machine.hooks[harness];
      }
      await atomicJson(path, machine); return machine;
    }
    const configPath = resolve(project, '.geppetto/config.json');
    const local = await jsonFile(configPath, defaultConfig());
    if (!await exists(configPath)) await atomicJson(configPath, local);
    machine.projects[main] = { ...machine.projects[main], [target]: source.path };
    const memory = await setupMemory(project, machine, { home, memoryChoice, execute });
    await bridgeNativeMemory(project, machine, memory, main);
    await atomicJson(path, machine);
    // OpenCode discovers the manifest-owned plugin locally and has no scheduled learning runner.
    if (harness === 'opencode') return machine;
    const registry = await memoryJobs(memory, execute);
    const hooksPath = resolve(home, harness === 'claude' ? '.claude/settings.json' : harness === 'antigravity' ? '.gemini/config/hooks.json' : '.codex/hooks.json');
    if (pluginHooks) {
      const installed = machine.hooks[harness];
      if (installed?.commands) {
        const settings = await jsonFile(hooksPath, {});
        if (harness === 'antigravity') filterAntigravityHooks(settings, hook => !installed.commands.includes(hook.command));
        else filterHooks(settings, hook => !installed.commands.includes(hook.command));
        await atomicJson(hooksPath, settings);
      }
      machine.hooks[harness] = { source: 'plugin' };
      await atomicJson(path, machine);
    }
    else if (machine.hooks[harness]?.source !== 'plugin') {
      const settings = await jsonFile(hooksPath, {});
      if (harness === 'antigravity') {
        const template = JSON.parse(await readFile(resolve(source.path, 'skills/geppetto-adopt/assets/templates/hooks/antigravity/hooks.json'), 'utf8'));
        const commands = [];
        const rootPath = process.platform === 'win32' ? source.path.replaceAll('\\', '/') : source.path;
        const rewrite = hook => {
          const command = hook.command.replaceAll('${PLUGIN_ROOT}', () => rootPath);
          commands.push(command);
          return { ...hook, command };
        };
        const existing = settings.geppetto && typeof settings.geppetto === 'object' && !Array.isArray(settings.geppetto)
          ? structuredClone(settings.geppetto) : {};
        filterAntigravityHooks({ geppetto: existing }, hook =>
          !machine.hooks[harness]?.commands?.includes(hook.command) && !/[/\\]geppetto-adopt[/\\]scripts[/\\]hook\.mjs\b/i.test(hook.command ?? ''));
        for (const [event, entries] of Object.entries(template.geppetto)) {
          const installed = ['PreToolUse', 'PostToolUse'].includes(event)
            ? entries.map(group => ({ ...group, hooks: group.hooks.map(rewrite) }))
            : entries.map(rewrite);
          const kept = Array.isArray(existing[event]) ? existing[event] : [];
          existing[event] = [...kept, ...installed];
        }
        settings.geppetto = existing;
        await atomicJson(hooksPath, settings);
        machine.hooks[harness] = { source: hooksPath, commands };
        await atomicJson(path, machine);
      } else {
        const template = JSON.parse(await readFile(resolve(source.path, 'hooks/hooks.json'), 'utf8'));
        settings.hooks ??= {};
        const commands = [];
        for (const [event, groups] of Object.entries(template.hooks)) {
          const kept = (settings.hooks[event] ?? []).map(group => ({ ...group, hooks: group.hooks.filter(hook => !machine.hooks[harness]?.commands?.includes(hook.command) && !/geppetto[^"\n]*[/\\](?:scripts|bin)[/\\]/i.test(hook.command ?? '')) })).filter(group => group.hooks.length);
          const installed = groups.map(group => ({ ...group, hooks: group.hooks.map(hook => {
            const command = hook.command.replaceAll('${CLAUDE_PLUGIN_ROOT}', () => source.path.replaceAll('\\', '/')) + ' --harness ' + harness;
            commands.push(command);
            return { ...hook, command };
          }) }));
          settings.hooks[event] = [...kept, ...installed];
        }
        await atomicJson(hooksPath, settings);
        machine.hooks[harness] = { source: hooksPath, commands };
        await atomicJson(path, machine);
      }
    }
    delete machine.jobs.learn;
    await refreshMaintenanceLauncher(home, source);
    machine.maintenanceSource = source.path;
    if (local.maintenance?.enabled === false) await stopJobs(machine, path, jobs, unscheduler, execute); else await attachJobs(machine, path, registry, { home, harness, source, jobs, scheduler, addJobs, machineName });
    await atomicJson(path, machine);
    if (Object.keys(machine.jobs ?? {}).length) {
      const now = Date.now();
      await updateHealth(home, checks => syncScheduledChecks(checks, machine.jobs, now), now);
    }
    return machine;
  } finally { await lock.close(); await unlink(lockPath); }
}
