# System map

Source procedures live in `skills/`; root manifests expose the plugin. `install.mjs` reuses plugin skills or generates copies for targets without a plugin, pins package CI gates in the project workflow and protects ownership. `machine.mjs` reconciles shared resources. [Development](development.md) owns refresh and verification commands.

[Specify](../skills/geppetto-spec/SKILL.md) owns the handoff from intent to build. Each implementer checks the current Geppetto Spec and its requirements map, including for approved work and projects without Git. For a localized single-owner fix with no contract or UI change, the local-fix route records owner, invariant and focused proof and hands off to build (with independent review after the fix). On the full path, the author reads the live code in the same planning session, then states what changes across entry points and what callers see when failures or actions overlap. A fresh session reviews the finished full-path spec and its design inputs for open decisions. If none is available, the author self-reviews and records `spec review pending`. Each flag needs a decision before build. The user decides product scope.

| Concern | Source owner under `skills/geppetto-adopt/scripts/` |
|---|---|
| Project installation and ownership | `install.mjs` |
| Source-sharing setup and requirements screening evidence | `screen-config.mjs` and `requirements-blast-radius/scripts/screen.py` |
| Published versions, startup notices and installation drift | `update-check.mjs` |
| Operation timing, anomalies and metrics audit | `metrics.mjs`, `metric-anomalies.mjs`, `metrics-audit.mjs` |
| Shared hooks, job identities and memory | `machine.mjs` |
| Weekly analysis and experiment proposals | `weekly-report.mjs`, `maintenance.mjs` |
| Weekly trial isolation, time budget and delivery | `weekly-trial.mjs`, `weekly-executor.mjs`, `weekly-publish.mjs`, `weekly-release.mjs` and `weekly-upgrade.mjs` |
| OS maintenance attachment and subscription CLI execution | `maintenance.mjs` |
| Memory consolidation from revision scan to local fast-forward | `memory-maintenance.mjs`, `memory-scan.mjs`, `memory-ops.mjs`, `memory-runner.mjs` |
| Machine health, repair evidence and session notices | `health.mjs`, `heal.mjs`, `local-lock.mjs` |
| PR feedback, pre-edit decisions and completion review | `hook.mjs`, `turn-checks.mjs`, `review-feedback.mjs` |
| Hermes semantic turn entry and completion | `assets/templates/hooks/hermes/`, `hook.mjs` |
| Antigravity hook contract adapter and context delivery | `antigravity.mjs` |
| OpenCode skills and session context | `opencode.mjs` and `assets/templates/hooks/opencode/` |
| Learning activity and in-turn reminders | `learn-nudge.mjs` |
| Weekly subscription CLI execution | `learn-runner.mjs` |
| Bounded learner file tools | `learner-tools.mjs` |
| Memory listing and configuration | `memory-hook.mjs`, `memory-config.mjs` |
| Memory installation and Claude native directory ownership | `memory-setup.mjs` |
| Cross-machine maintenance registrations | `memory-jobs.mjs` |
| Checkout state, shared journals and legacy recovery | `project-records.mjs` |
| Hook telemetry | `hook-events.mjs` |
| Evidence keys, categories, merging and proposals | `signal.mjs`, `learning-defaults.json` |
| Read/outcome reports and companion compilation | `audit.mjs`, `maintenance.mjs` |
| Memory indexes | `memory-index.mjs` |
| Codex native hook trust | `codex-hook-trust.mjs` |
| Structural gates and instruction migration | `gate-agents.mjs`, `gate-sections.mjs`, `migrate-agents.mjs` |

Tests exercise public script and hook flows with temporary repositories and injected providers. `scripts/check-skills.mjs` checks the distributable inventory and document links. [Memory retrieval](memory-retrieval.md) describes recursive indexing; [learning](../skills/geppetto-learn/references/ingestion.md) owns the in-turn lifecycle.

## Inspectability

An adopted project keeps hook state in `.geppetto/hook-state/`. Without adoption, global hooks keep state under `geppetto/` in the checkout's Git directory (`git rev-parse --git-dir`). They leave the working tree clean. Git journals live under `geppetto/` in the shared directory (`git rev-parse --git-common-dir`), so linked worktrees share history while each keeps its own active gates.

Outside Git, adopted projects keep journals in `.geppetto/`. Other folders use `~/.geppetto/ephemeral/` for both state and journals. Each key combines the device, directory identifier and creation time. If the file system returns zero for the identifier, Geppetto uses the canonical path instead. After 30 days of inactivity, cleanup removes `hook-state/` and keeps journals so closed signals stay closed.

The Hermes adapter asks the active model to record applicable feedback or frustration using the canonical turn command. Native completion writes the result to `turns.jsonl`; correlate it with `learningGate` and `turnGate` entries in `hook-events.jsonl` by session and turn ID. Hermes completion observes unresolved outcomes but cannot block the response. Ordinary steering does not need a record. Substantive corrections prompt learning even without frustration. A non-Git profile only offers a lesson when its configured Git memory repository can verify the edit. The journal retains the session ID from turn entry even if Hermes rotates the session during inference.

Hermes records edit attribution as unknown because its native adapter does not observe the edit gate. If learning finalization fails, the turn decision remains in the journal and the hook log records the error.

The mapped scripts expose gate diagnostics, audit readiness and hook-event records at their owning boundaries. The [adoption checks](adoption.md#inspectability) describe their runtime evidence; this map records source ownership, which remains a source-review responsibility.
