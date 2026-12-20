# Installation

Node 22+ and Git are required. On Unix, Git must support `git worktree list --porcelain -z` so checkout paths can contain line breaks. Resolve `<adopt>` from the installed plugin or source checkout; keep using that path throughout adoption.

```sh
node <adopt>/scripts/install.mjs --target <target> --project <project> --begin
node <adopt>/scripts/install.mjs --target <target> --project <project> --plugin-hooks --dry-run
node <adopt>/scripts/install.mjs --target <target> --project <project> --plugin-hooks
```

Targets are `claude`, `codex`, `agents`, `antigravity` and [`opencode`](#opencode). OpenCode installs both the skill files and its own local plugin. Omit `--plugin-hooks` for OpenCode. For the other targets, pass `--plugin-hooks` when the Geppetto plugin is installed. In that mode the project holds configuration, the router/import and a workflow that runs a pinned Geppetto package, plus ignored runtime ownership state. Plugin mode persists on updates and reconciles owned duplicate skill copies. For other targets, a standalone installation copies the skills and sets up shared user hooks. `--user` selects user-level installation instead of project adoption. Existing user memory defaults stay authoritative; project configuration holds bucket links.

An update reconciles every installed target before retiring shared scripts. The local hash manifest is ignored and untracked, protects edits and foreign files; reruns reconcile ownership and `--uninstall` removes owned files. CI runs the package gate; local commands resolve `<adopt>/scripts/` from the installed plugin or skill. Dry runs are read-only. Exit codes: 0 success, 1 conflict/check/blocker, 2 invalid arguments. If machine registration is permission-blocked, put the installer's single retry command in the recap for execution outside the sandbox.

## OpenCode

For first-time setup, follow the [capability question](#capability-question). Replace `<choice>` with the selected [memory option](#memory) (`local`, `github`, `native` or `none`). Preview the installation, then apply it.

```bash
node <adopt>/scripts/install.mjs --target opencode --project <project> --memory <choice> --dry-run
node <adopt>/scripts/install.mjs --target opencode --project <project> --memory <choice>
```

Omit `--memory <choice>` when reusing a saved preference. Substitute `--user` for `--project <project>` for the default user directory. Use `--check-update` to compare with the published release or `--uninstall` to remove owned files. Weekly recovery uses `--check-update --source <release directory>` to check against the pending release without looking up the latest version on GitHub. Resolve local edits before retrying.

OpenCode 2.5.1 discovers [skills](https://opencode.ai/docs/skills/) and the [local plugin](https://opencode.ai/docs/plugins/) under `.opencode/` or `~/.config/opencode/`. Choose one scope per project. With both scopes installed, OpenCode 2.5.1 loads the user plugin and rejects the project plugin as a duplicate. Run `audit.mjs --project <project> --verify` to detect the conflict. Keep `--plugin-hooks` off. Installation leaves `opencode.json(c)` intact. The plugin supplies configured memory context on the first request and reuses it until the session becomes idle. Completed `read` calls contribute to the existing read journal. Edit and stop gates and automatic maintenance registration are unavailable for this target.

Inspect `audit.mjs --project <project> --json` under `opencode` for each scope, version and changed or missing paths. `--verify` fails on drift. To verify activation after installation, open the project in a fresh OpenCode instance, run `opencode debug agents` to initialize it, then check `opencode api plugin.list` for `geppetto` and `opencode api skill.list` for the intended `geppetto-adopt` path. Confirm a configured session's memory event in `hook-events.jsonl` and a successful skill read in `reads.jsonl` under the runtime directory reported by audit.

## Capability question

The person installing does not know what Geppetto does. Ask once, in their language, with the recommended settings filled in from the audit. Leave out lines already configured on this machine. Ask about source sharing only when the audit or update check reports it unset. Installation with a configured key waits for this choice before applying changes. When updating from an earlier version, check source-sharing status through the new version's installer before reconciliation. A verified public project has a default. For a private project with no user default, ask before reconciliation and record the answer in the user configuration. Fill `<runtime>` with the CLI and model that will actually run, preserving the current model and service tier.

Explain the small baseline: keep evidence of what happened, design inspectability before building new or changed behaviour, and place a verified improvement at its existing owner. Show the actual workflow defaults that will apply—decision checks, review trigger, required sections and companion choices—with the purpose of each. Compare them with the maintainer's selected skills and conventions. When they prescribe another method, agree how to preserve the baseline through that method and record the configuration or routing change; reuse it afterward. A bundled procedure is a fallback when no alternative has been selected. Repository-specific PR formats, documentation layouts and review thresholds are choices, not universal engineering rules. When migrating a project, replace the legacy Observability heading with Inspectability in `sections.featureDocs` and in any unconditional PR requirement. Keep other headings. Update local instructions and templates together. If the base branch pins a gate that still requires both headings during migration, merge the configuration change before renaming document headings.

> Install Geppetto here with these settings? Reply yes, or change any line.
>
> 1. **Memory**: where lessons are saved. A local Git folder (recommended), a private GitHub repo to share them across computers, Claude's or Codex's own memory, or none.
> 2. **Checks while working**: yes. Before editing, the agent writes down what it decided; before finishing a large change, `<runtime>` reviews it and receives that change.
> 3. **Finding the code a change touches**: yes. Your request and the project's committed code go to OpenRouter, private projects included.
> 4. **Learning from your corrections**: yes. The working agent closes mistakes in the same turn by improving the owning rule or recording why it needs no change.
> 5. **Weekly upkeep**: yes. `<runtime>` tidies skills and memory once a week.
> 6. **GitHub check**: yes. A GitHub Actions workflow checks each pull request.

When the OpenRouter key is missing, add to line 3 an offer to enter it through private secret entry. The first specification settles technical observability and any needed documentation structure before implementation, through geppetto-spec. At design time, strongly recommend Architect and Codebase Design and offer Engineering Workflow as the execution router; reuse installed copies. Extra pstack principles are optional after checking overlap. Follow the [companion catalog](integrations.md) for sources and installation.

Record the answers before installing: line 1 through `--memory`; line 2 through `turnChecks` for pre-edit decisions and `hooks.reviewGate.enabled` for independent review; line 3 through `python <screen>/scripts/screen.py --user --share-source yes|no`; line 4 through the `frustration` turn check; `hooks.learnNudge.enabled` controls reminders and `hooks.signalLearning.enabled` controls repeated-signal reminders; line 5 through `maintenance.enabled`; line 6 through `ci.enabled`. Register `.geppetto/config.json` with `--record-generated` when updating an owned configuration. The recap repeats each line with its actual value and how to change it; report a missing prerequisite (Node 22+, Git, Python 3.10+, a signed-in CLI) beside the line it blocks. Never show the key's value.

## Memory

Reuse memory from the machine registry or `~/.geppetto/config.json`, including a recorded native-only or no-memory choice. Otherwise include the four choices below in the single capability question.

| Choice | What the user gets | Installer argument |
|---|---|---|
| Local Git folder (recommended) | `~/geppetto-memory`, shared by Claude and Codex, with history of every change; link to GitHub later. | `--memory local` |
| Private GitHub repo | The same, plus sync across machines; needs GitHub access through `gh`. | `--memory github` |
| Only Claude/Codex's own memory | Separate per tool and per machine. | `--memory native` |
| No memory | A recorded choice; bucket hooks stay silent. | `--memory none` |

The first two choices seed root `index.md`, global `preferences` and a project bucket, then record `memory.repo` and `memory.localPath`. Private creation uses `gh repo create --private`. Claude's project `.claude/settings.local.json` receives `autoMemoryDirectory: <localPath>/buckets/<project-bucket>/claude/`, merging other keys. The machine registry records that key and its prior value; last project-target uninstall restores it while preserving user edits. Codex retains its native memory location. The recap includes the choice, location and `--memory` control. Read [jobs](../../geppetto-learn/references/jobs.md) before proposing scheduler attachment.

## Semantic requirements screening

The optional OpenRouter key enables semantic screening in `$requirements-blast-radius`. Supply `OPENROUTER_API_KEY` through the launching environment or its private secret mechanism. The screen reads that variable directly and reports provider usage; [screen setup](../../requirements-blast-radius/references/screen.md) owns its source boundary, modes and checks.

## Project instructions and CI

`--begin` creates `geppetto-install` for both harnesses, initializing Git when the project has no repository. `--commit` creates the first revision when needed and includes owned installation files, their recorded deletions and the removal of a tracked local registry; existing application files and unrelated staged changes stay outside that commit. Set `docs.root` to the folder that holds feature pages only, so indexes and governance pages are not checked as features. The installer renders and owns the [CI workflow](../assets/templates/ci/README.md), using the source checkout HEAD or an explicit reviewed `--gate-sha <40-character-SHA>` when the package has no Git metadata. Reruns refresh that pin while protecting owner edits. Preserve existing project rules while adapting the [router](../assets/templates/AGENTS.md), [CLAUDE import](../assets/templates/CLAUDE.md). For large instruction migrations, use `migrate-agents.mjs inventory` and `verify` to check retention. Keep inventories, instruction diffs, requirements maps and installation evidence inline in the recap or outside the project, in harness temporary storage or `~/.geppetto/`.

For standalone hook fragments, substitute `${CLAUDE_PLUGIN_ROOT}` (Claude/Codex) or `${PLUGIN_ROOT}` (Antigravity) with the absolute package root; the shared installer hooks already resolve that path. Record generated files with `--record-generated <project-relative-path>`; write only Geppetto-owned project files. Record existing project checks as `hostChecks.changed`. Follow [jobs](../../geppetto-learn/references/jobs.md) before running installation: attach available native scheduler jobs and hand their registrations to `--scheduler-jobs <external-json>`. Otherwise the installer attaches OS jobs through the subscription CLI on Claude Code and Codex, hidden on Windows; Antigravity has no headless subscription CLI fallback, so without external registrations (or an existing OS job) adoption records `needs-scheduler`.


## Verify

Run `<adopt>/scripts/audit.mjs --project <project> --verify`, a synthetic prompt hook and memory listing. Complete [hook activation](../assets/templates/hooks/README.md#activation) for the target harness and project. Then run the installer with `--target <target> --project <project> --commit`: it commits only owned installation paths on `geppetto-install`, preserving unrelated staged work. Rerun the audit after committing: the turn checks use that initial Git revision as their baseline. Include the commit and recap table in the response.

[Process execution](processes.md) governs child processes. Runtime and provider limitations are listed once in the README's Limits section.

## Update

Run `node <adopt>/scripts/install.mjs --check-update --target <claude|codex|agents|antigravity> --project <project>` for each adopted target, or use `--user` for user-level adoption. The checker reads the current published release and compares it with the installation. Read the intervening CHANGELOG entries for migration steps.

If a plugin is behind, refresh its marketplace and update through that harness before running the matching release's installer (for an Antigravity native plugin installed from a local directory or Git checkout, pull or update that plugin directory directly—for example `git -C ~/.gemini/config/plugins/geppetto pull --ff-only`—before reconciling). For generated skills, get the published package and run its installer. Use the reconciliation command printed by the check and keep the current project choices. For Codex, the installer verifies and reapproves the updated definitions. Open a fresh session and check a matching hook execution. Rerun the diagnosis and report the version before and after, including any layer still awaiting action.
