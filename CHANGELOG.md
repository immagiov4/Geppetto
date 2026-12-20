# Changelog

## 0.39.0

- Run `node skills/geppetto-adopt/scripts/update-check.mjs --verify` to compare Claude Code, Codex and Antigravity copies, including T3 profiles. The report names missing, unreadable, outdated or different copies. Disabled profiles and copies newer than a pending release stay visible without blocking weekly recovery.
- Global hooks keep their files out of folders that have not adopted Geppetto. Linked worktrees keep separate active sessions and share their Git journals.
- Examples of pushes and PR commands in search or quoted commands no longer trigger PR body warnings or GitHub lookups.
- Memory reminders now point to the indexes to read. Weekly maintenance identifies refused items and reports why it could not process them.
- Agents record inaccessible external rules as blocked and leave project instructions alone. Review guidance now ties checks to the revision being delivered.

## 0.38.5

- PRs, merge requests and tickets now use one rule for Inspectability. It explains where maintainers can follow normal operation and diagnose failures. Author checks and results go in Testing. Merge impact compares significant changes for existing users and explains what they need to do. Bug fixes omit it.
- Update the Geppetto plugins and rerun the Codex installer to approve the updated hooks.

## 0.38.4

- Specs and feature documents now use one Inspectability section. During a heading migration, the section gate checks the new heading once and keeps unrelated requirements.
- Turn entry now checks files in small batches to reduce delays in large projects. If a Codex prompt exceeds the hook deadline, check `hook-events.jsonl` for the failed turn and retry the prompt.
- Update the Geppetto plugins for Claude Code, Codex and Antigravity. If `install.mjs --check-update` reports untrusted Codex hooks, rerun the installer to approve them.

## 0.38.3

- Geppetto now asks agents to check the specification before acting on an approved plan or delegated task. The spec maps affected callers, shared limits and behaviour to preserve, even in projects without Git. A local fix can use a single row after checking its scope.
- Update the Geppetto plugins for Claude Code, Codex and Antigravity. If `install.mjs --check-update` reports untrusted Codex hooks, rerun the installer to approve them.

## 0.38.2

- Codex can verify a change to your personal `AGENTS.md` without copying the rule into a project.
- Codex now checks the turn decision before a native agent starts. T3 launches and waits appear in delegation metrics, and a completed wait for the review thread prompts the agent to assess the findings.
- The review instructions explain when to return the runner's output directory. Tests now keep their signals out of the surrounding Git project.
- Update the Geppetto plugins for Claude Code, Codex and Antigravity. If `install.mjs --check-update` reports untrusted Codex hooks, rerun the installer to approve them.

## 0.38.1

- Weekly skill maintenance now sends Codex a sample of recent resource measurements and counts unread pages. Large project histories could previously exceed the input limit and leave the project without a weekly report.
- Update the Geppetto plugins for Claude Code, Codex and Antigravity. If `install.mjs --check-update` reports untrusted Codex hooks, rerun the installer to approve them.

## 0.38.0

- With the Git hooks enabled, agents can commit and amend while a review runs. Git reminds them at commit time and checks outgoing revisions before a push. Clients that report tool calls also check pull requests. A maintainer can waive review for one exact change (#63, #64).
- Install skills and a local plugin for OpenCode. The review runner can use OpenCode sessions as evidence (#69).
- Projects with a standalone copy can opt in to weekly update pull requests. The installer prepares them in a separate checkout and waits for the project to install the update (#42).
- Run Geppetto commands and hooks through Windows junctions and directory symlinks (#72).

## 0.37.2

- `SessionStart` and resource-metrics capture no longer inject turn-recording instructions or create `.geppetto/hook-state/` in repositories that have not adopted Geppetto (missing `.geppetto/config.json`), matching the completion gate's adoption boundary (#73).
- `--record-turn` now distinguishes non-adopted repositories (without creating `.geppetto/`), missing active session state, and active-turn ID mismatches without exposing private data (#73).
- Update the plugins (Claude Code, Codex, Antigravity) and reapprove Codex hooks if `install.mjs --check-update` reports them untrusted (`hook.mjs` and `resource-metrics.mjs` changed).

## 0.37.1

- Edit gate: ignore output redirections to null devices (`/dev/null`, `NUL`, `NUL:`, `$null`) when classifying read-only shell commands, while continuing to gate real file redirections and null-prefixed filenames (#61).
- Edit gate and review-result rearming: recognize Claude Code's `PowerShell` tool alongside `Bash` and other shell tools, including upgrading legacy `turnChecks.rearmOn` configs (#62).
- Update the plugins (Claude Code, Codex, Antigravity) and reapprove Codex hooks if `install.mjs --check-update` reports them untrusted (`turn-checks.mjs` and `turn-checks.json` changed).

## 0.37.0

- Add pragmatic decision-making and anti-overengineering levers to existing skill owners and the project router template:
  - `geppetto-spec` and `requirements-blast-radius`: explicit `Non-goals`, `physics vs. convention` framing, naming overlapping mechanisms to delete or collapse before adding, and compact `1–3 numbered (a) recommended vs. (b) alternative` decision forks.
  - `geppetto-reuse-it`: inspect what overlapping half-mechanism or legacy surface can be deleted or collapsed alongside reusing existing primitives.
  - `geppetto-build`: handle supported paths, stated invariants and `Non-goals` directly; avoid speculative guards, extra config knobs or fallback matrices for unreachable states.
  - `code-review` and `receive-work-feedback`: calibrate severity to concrete consequence and blast radius without weakening evidence-based verification, and frame architecture-stop choices as `1–3 numbered (a) recommended vs. (b) alternative` forks.
  - `AGENTS.md` template and project router: add a `reversibility tie-breaker` in `## Decisions` (decide and proceed with a stated rollback on reversible, low-blast-radius technical calls within the approved contract; stop for irreversible risk or changed scope/contracts).
- Intended effect: fewer defensive guards for unreachable states, fewer inflated low-signal blockers, and faster human steering on open design choices. May worsen: autonomous models over-reaching on product scope if the approved-contract boundary is misread (mitigated by explicit stop criteria in `AGENTS.md` and `receive-work-feedback`).
- Update the plugins (Claude Code, Codex, Antigravity).

## 0.36.1

- Receive Work Feedback rejects speculative or degenerate findings that lack a concrete trigger or observable impact, keeps fixes and their tests proportionate to the validated contract, and stops review rounds that keep producing churn or no longer converge (#66).
- Update the plugins (Claude Code, Codex, Antigravity).

## 0.36.0

- Review results remind the agent to run the Scope Checkpoint. A review launch, delivered result or recorded finding can each prompt for feedback before an edit, delegated fix or repeat review. Starting with round two, the feedback record names the chosen checkpoint. Prompts and pauses appear in `hook-events.jsonl`.
- The requirements check opens Geppetto Spec and keeps screening receipts valid under the existing rules. The first implementation delegation without a turn decision asks for one, including through Antigravity.
- Stop asks once when the turn leaves bucket-memory edits uncommitted or commits unpublished. Native memory writes also get a delivery reminder.
- Learning reminders skip repeated signal sets across a session, with an exception for a new episode with recorded frustration or correction.
- Migration: set `hooks.feedbackClassifier.enabled` to `true` in `.geppetto/config.json` to enable the classifier. This replaces `GEPPETTO_FEEDBACK_CLASSIFIER=1`.
- Update the plugins (Claude Code, Codex, Antigravity) and reapprove Codex hooks if `install.mjs --check-update` reports them untrusted.

## 0.35.5

- The SessionStart memory context tells the agent that this is its memory, that pages which may apply to the task are read before other work, global buckets included, and that saving tokens or context never means skipping them. The project instruction template says the same next to "Context is a budget". Intended effect: agents read relevant memory before acting, even under token-saving requests; no test measures this yet. May worsen: about 320 more bytes of SessionStart context per session, visible as `injectedBytes` in `hook-events.jsonl`.
- Code review is blind. The reviewer never receives findings from earlier review rounds, fixes to confirm or suspected spots, and a requested focus names only a broad lens. A later review gets the updated diff and the same contract. Intended effect: follow-up reviews report defects instead of confirming the coordinator's fixes. May worsen: each round re-examines the whole diff, so review time per round does not shrink (`wall_seconds` in the runner's `metrics.json`).
- The weekly release review receives the proposal, fixed before the trial, as its contract. The trial's own decision, reason and measurements no longer reach the reviewer.
- Migration: update the plugins (Claude Code, Codex, Antigravity) and reapprove Codex hooks if `install.mjs --check-update` reports them untrusted (`memory-hook.mjs` changed).

## 0.35.4

- Review runner: pass the approval policy as `-c approval_policy="never"`. codex-cli 0.174.0 ignored the top-level `-a never` for `exec`, so every review stopped with "Effective approval policy differs" after its first model call. The refusal now names the effective policy, and `tests/review-codex-live.py` checks the runner's exact command against the installed CLI.

## 0.35.3

- Fix the project test for missing OpenRouter keys. It now checks that screening fails when project or user settings enable it, and skips when only a verified public GitHub origin enables it.
- Run the project test in Geppetto CI so it catches regressions before downstream projects do.

## 0.35.2

- When project or user settings enable semantic screening, a missing OpenRouter key blocks substantial edits. When an authenticated scoring request returns HTTP 401 or 403 and no fresh score is received, the screen records a credentials failure, even with cached scores or an expired time budget. Ask the user to fix the key or approve skipping. An unconfigured repository with a verified public GitHub origin can still proceed without a key.
- Run semantic screening at the start of substantial changes. The guide now gives a typical time of 25–45 seconds for a repository of about 1,000 files.

## 0.35.1

- Speed up semantic requirements screening by reusing keep-alive HTTPS connections per worker, recovering worker concurrency after transient HTTP 429 bursts, and retrying transient HTTP 502, 503 and 504 responses up to 5 times by default.
- Full specifications now use leading screening results and shared state to find related paths. Apply the same rule wherever the changed requirement applies or the same bug can occur, and document intentional exceptions.

## 0.35.0

- Start full specifications by reading the live code in the same planning session. Record what stays true and what changes across every affected entry point.
- Spell out what callers see when failures overlap and what survives when earlier work finishes after a newer action. Give each change concrete checks before build.

## 0.34.0

- Add an opt-in background check for missed feedback. Codex and Claude Code can ask for one decision at Stop. Hermes records the result.
- Migration: update the plugins. Reapprove Codex hooks if `install.mjs --check-update` reports them untrusted. Set `GEPPETTO_FEEDBACK_CLASSIFIER=1` and `OPENROUTER_API_KEY` in the client environment to enable the check.

## 0.33.1

- Record feedback and frustration decisions at the end of native Hermes turns using the existing turn journal.

## 0.33.0

- Challenge the proposed approach against repository evidence before drafting a full specification. Compare viable options and turn likely failures into design choices, tests or open decisions.
- Amend approved specifications when direction changes and challenge the new approach before continuing.

## 0.32.3

- Accept a requirements screen across messages in the same turn and identify the reason when a receipt is refused.
- Report screening progress on stderr while provider requests are in flight.
- Name the accepted learning fields in reminders and validation errors. Allow agent observations while a turn decision is pending.

## 0.32.2

- Weekly curation counts refused optional reads in its receipt and keeps going. Only a missing required input degrades the run, and the receipt names it.
- The curator prompt points to the supplied summaries and integration inventory, and excludes Git metadata and external skill copies.
- Proposals supported by evidence run without historical durations, under a documented 15-minute cap.
- Migration: update the plugins. Hook scripts are unchanged; reapprove Codex hooks only when `install.mjs --check-update` reports them untrusted.

## 0.32.1

- Compute weekly companion inventories without replacing the active session’s shared companion file.

## 0.32.0

- Run weekly proposals in the host OS sandbox with the project's pinned Node and Bun.
- Keep accepted proposals for projects without an origin as local branches.
- Size each trial from recorded command timings and skip oversized proposals before launch.

## 0.31.1

- Give the weekly curator the absolute reference directory and preserve valid proposals when an additional refused call degrades a run.

## 0.31.0

- Measure shell commands from process results and exclude older timings that could include hours of collection delay.
- Run useful weekly proposals in isolated worktrees and report their outcomes at the next session start. Curation receipts flag missing or refused capabilities.

## 0.30.2

- Record independent reviews and external changes on large Windows diffs. Stop offers a recorded override after a checkout timeout and lets the turn close if the timeout recurs.

## 0.30.1

- Run scheduled skill curation from plain directories with file-only tools and record the result of each scheduled job.
- Publish approved memory maintenance commits to the configured remote and report a failed publication until the commit is pushed.
- Show a separate startup alert for each blocked or broken check. Bound turn hook work before the host timeout so the process can release its lock.

## 0.30.0

- Prefer the newest paid Liquid Ultra model for semantic screening and record why the screen falls back to Perplexity.

## 0.29.6

- Use the newest paid standard Decider for repository-wide semantic screening. Respect rate limits and size the default deadline from the observed throughput.
- Record the deadline, admission waits, provider timings and reported charges in screening receipts.

## 0.29.5

- Divide the Windows Node 24 pull-request tests between two jobs. Main and version tags run the full Windows and Linux matrix, and each job reports its result even when another fails.
- Wait for the interrupted review fixture's worker threads to finish writing diagnostics before cleanup.

## 0.29.4

- Run parser and diagnostic tables in process, with end-to-end tests for the hook and CLI paths.
- Run package checks on pull requests and pushes to main, eliminating the duplicate matrix on pull request branches.

## 0.29.3

- Keep the learning outcome for a frustration episode across Stop retries and automated Claude and T3 notifications.
- Accept a learning outcome alongside the turn decisions and name the rejected field when a record is invalid.

## 0.29.2

- Exclude unchanged session-start dirty files from the independent review threshold while counting edits attributed to the current turn. A `not-mine` disposition requires a reason and expires when the reviewable diff, staged content or untracked file contents change.
- Keep reads and hook recording commands available. CI, review and delegate results preserve the current turn decision. Recognized shell writes need that decision even when chained with a read or recording command.
- Keep known file writes outside the active project out of the edit gate. Check both the link entry and its resolved destination. Semantic screening resolves its receipt context before the 120-second default budget starts, then stops the worker and its descendants on timeout and records the result.
- Accept global memory buckets and buckets linked to the project as learning owners. A new lesson still needs a change to its owner.

## 0.29.1

- Resolve Windows root junction workspaces consistently across `projectRoot`, turn-message discovery and hook-state checks, fixing Antigravity and Codex hook attribution when a repository is opened through a junction path.
- Migration: update installed plugins (`claude`, `codex`, `antigravity`) and reapprove Codex hooks if `install.mjs --check-update` reports updated hook scripts.

## 0.29.0

- Run two complementary discovery waves in both review profiles. The second wave uses uncovered hunks across files and a static map of callers and state references to find defects missed in the first wave.
- Fit up to 120,000 diff bytes per shard across five shards. Group nearby findings for verification and split eligible sets above 12 candidates into two parallel batches.
- Allow read-only in-memory probes of runtime behaviour. Record preparation time, symbol scan limits and uncovered hunk counts in the review metrics.
- Keep the symbol scan within its time budget and prioritize callers in source and build files, including CMake entry points. Launch ripgrep without opening a Windows console.
- Keep uncovered source paths and essential review context visible when the complete hunk index exceeds the gap packet budget.
- Bind parallel verification decisions to each batch's archived candidate assignments. Sharded standard uses its own gap stage to cover seams, rules and tests.
- Scheduled memory maintenance verifies a receipt tied to each run and keeps the previous cursor when a run is incomplete.
- Memory maintenance scans before invoking a model. It verifies proposed changes in an isolated Git worktree, sends them to a separate Codex reviewer, and integrates approved edits in a single local fast-forward.
- Geppetto records maintenance health and verified repairs. It can rebuild missing launchers, reclaim abandoned resources and report recurring failures at session start.
- Migration: update the plugins and reapprove the Codex hooks to accept the new discovery sequences. The machine running memory maintenance needs a signed-in Codex CLI.

## 0.28.0

- Memory writers share one checkout safely. A new [shared checkout](skills/geppetto-memory/references/shared-checkout.md) reference defines path ownership, literal pathspecs, `git pull --ff-only <remote> <branch>` before editing when a remote is configured, verified index-snapshot commits (falling back to `--only` only for non-native paths when the index is busy) and guarded push recovery with `--autostash`, `rebase --abort` and conflict cleanup. Weekly maintenance with Git access commits native memory changes left uncommitted; file-tools-only scheduled runs keep edits local and report pending Git work.
- Changeable facts in memory end with `[source: ...; added: YYYY-MM-DD]` and gain `verified:` when a save or maintenance task rechecks them, following the Agent Memory Repo format. Maintenance rechecks undated or oldest facts first and recovers missing provenance from Git history when Git access is available.
- Migration: update the plugins (Claude Code, Codex, Antigravity). Hook scripts are unchanged; reapprove Codex hooks only when `install.mjs --check-update` reports them untrusted.

## 0.27.0

- Shard large annotated diffs automatically by priority and directory, splitting oversized hunks along source lines. Dedicated lenses inspect cross-shard contracts, rules and tests. Metrics identify the inlined, excluded, omitted and truncated material.
- Verify large candidate sets in two independent module-partitioned sessions when files can stay intact. Review prompts ask reviewers to falsify each claim against current source and consolidate verified manifestations of the same root cause.
- Fingerprint immutable cases with `os.scandir` and streaming hashes, approximately 4× faster in the Review Lab measurement. Check integrity at wave boundaries.
- Validate sharded discovery and parallel verification against sealed native session archives before accepting Stop review evidence.
- Migration: update the plugins and reapprove the Codex hooks to record the new stage sequences.

## 0.26.0

- Add native Antigravity harness support: root `plugin.json` and `hooks.json` manifests, a standalone template (`skills/geppetto-adopt/assets/templates/hooks/antigravity/hooks.json`), and an Antigravity hook contract adapter (`antigravity.mjs`) handling `SessionStart`, `PreInvocation`, `PreToolUse`, `PostToolUse` and `Stop`.
- Support Antigravity tool names and argument keys (`run_command`/`CommandLine`/`IsDaemon`, `edit_file`/`write_file`/`read_file`/`Path`, `invoke_subagent`) and Antigravity `USER_INPUT` (`USER_EXPLICIT`) transcript records.
- Deliver advisory `PostToolUse` context through `PreInvocation` `injectSteps`, scope Antigravity `PreToolUse` to `edit_file|write_file` with explicit `{ decision: "allow" | "deny" }` outputs (so shell permission prompts are never bypassed and omitted decisions never fail closed), and guard `Stop` against non-normal `terminationReason` values while honoring `continuationActive`.
- Add `--target antigravity` to `install.mjs`, with supporting Antigravity handling in `machine.mjs`, `update-check.mjs`, `maintenance.mjs` and `audit.mjs`.
- Migration: update existing Claude Code and Codex plugins and reapprove Codex hooks (`hook.mjs` and supporting scripts changed). For Antigravity, install or refresh `~/.gemini/config/plugins/geppetto` so `plugin.json` and `hooks.json` load in a fresh session.

## 0.25.0

- Make `--strategy lenses` the default `code-review` procedure: three parallel orthogonal discovery lenses (`lens-adversarial`, `lens-contracts`, `lens-rules-tests`) backed by a pre-packed line-annotated diff packet (`--max-diff-bytes`, lockfile exclusion), followed by a skeptical `high`-effort verifier with aligned `before/` and `after/` candidate excerpts and a constrained dynamic candidate-ID verification schema (`additional_observations` side channel).
- Add `--profile ultra` (two parallel Stage-2 gap-hunter lenses: `gap-logic`, `gap-contracts-docs`), `--effort {low,medium,high,xhigh}`, `--verify-effort`, `--gap-effort`, `--serial-discovery`, and `wall_seconds` / inline-diff observability in `metrics.json`. Retain `--strategy questions` and `--strategy generic` for explicit requests and comparisons.
- Extend the Stop review gate (`hook.mjs`) to verify sealed native-archive evidence for `lenses` (`standard` and `ultra`) runs alongside `questions` and `generic`.
- Migration: update both plugins and reapprove Codex hooks (`hook.mjs` changed to accept `lenses` review evidence).

## 0.24.0

- Remove fixed size budgets from skill entrypoints and the router check. `gate-agents.mjs` enforces `--max-lines` or `--max-bytes` only when a deployment supplies them.
- Tests run with a temporary home and without inherited provider credentials, so a user's own Geppetto config or keys no longer fail `npm run check`.
- Migration: update both plugins. Hook scripts are unchanged; reapprove Codex hooks only when `install.mjs --check-update` reports them untrusted.

## 0.23.0

- Review completed full-path specifications in a fresh session with the design inputs, or self-review with `spec review pending` when none is available. Resolve consequential open decisions before handing the specification to build; the user decides product scope.
- Remove the test that froze the word count of the spec, living-docs and x-ray skills.
- Migration: update both plugins. Hook scripts are unchanged; reapprove Codex hooks only when `install.mjs --check-update` reports them untrusted.

## 0.22.0

- Run semantic screening as part of substantial requirements maps and retain a disposition for each attempt. Select the newest compatible Perplexity Decider through the OpenRouter Decisions catalog, with a daily cache and an explicit model override.
- Configure source sharing once at user scope or override it per project. A verified public GitHub origin supplies the default when neither is set. Startup and audit report unresolved source sharing.
- A workaround lesson records its resource costs and the follow-up for the underlying issue.
- Migration: update both plugins and reapprove Codex hooks. Use the screen command to record the existing user choice when startup or audit reports it unset.

## 0.21.0

- Weekly skill curation saves per-project metrics reports with operation times, storage, PR cycle, recorded overhead and up to two proposed experiments.
- SessionStart links to a report more than eight days old. The metrics audit reports observed reads.
- Migration: update both plugins and reapprove Codex hooks. The existing curation schedule is reused.

## 0.20.0

- Require a complete foundation decision record and a matching independent review result. Keep edit decisions active when the Stop review gate is disabled.
- Report installation drift for the running harness, including missing Codex trust and stale Windows task registrations. Older release caches no longer advertise a downgrade.
- Count anomalous operations separately from reminders, require evidence for a diagnosis and include structured GitHub PR results. The metrics audit reports errors and unknown gate coverage.
- Migration: update both plugins and reapprove Codex hooks. The contextual review recorder requires output artifacts. Previously recorded reviews remain in the journal, and earlier ADRs can be expanded using the turn record format.

## 0.19.0

- Mention unusual operation durations once per key and turn. Explicit expectations and approved thresholds take precedence over observed timings and cold-start floors.
- Keep diagnoses and efficiency signals beside their timing evidence. Summarize elapsed time, recorded reviews and unusual operations after a successful GitHub PR creation or merge.
- Migration: update both plugins and reapprove the Codex hooks. Existing timing rows remain readable and no new thresholds are installed.

## 0.18.0

- Codex requires the outstanding decision, review or learning outcome on retries. A recorded and explained override is scoped to the current decision epoch.
- Join new operation, decision and hook evidence by machine, harness, session, turn and epoch. The metrics audit reports unchecked edits, unresolved Stops and retries for each machine and harness.
- Migration: update the installed plugins and reapprove Codex hooks through the installer. Existing journal rows remain readable and may lack identity fields.

## 0.17.0

- Use the update checker to compare the published release with your installation. Adopted projects surface stale version information at session start.
- Migration: refresh the installed marketplace and plugin, then reconcile the project to refresh the launcher, maintenance registrations and CI pin. Reapprove Codex hooks through the installer and verify them in a fresh session.

## 0.16.0

- Discuss and record foundational design choices before implementation. The edit gate keeps a declared pending foundation blocked until a configuration decision or an architectural decision record is available.
- Design shared diagnostics up front, then add feature views to that shared design.
- Migration: update the installed plugin or generated skills to receive the decision checks. Existing configuration choices carry forward.

## 0.15.0

- Publish memory commits to their Git remote as soon as they are saved. Preserve existing commit hooks and report any push failure with recovery instructions.

## 0.14.0

- Record available and total disk space, Git worktree count and resident memory of new processes at Stop.
- Include bounded disk-size measurements and weekly comparisons in the metrics audit and curation context. Show merged pull request size beside cycle time.

## 0.13.0

- Record elapsed time for selected commands and delegation calls in the project journal. Use `audit.mjs --metrics` to compare timings, find decision waits, and inspect merged pull request cycle times.

## 0.12.3

- Record Windows maintenance startup errors when the launcher cannot start Node.

## 0.12.2

- Record weekly maintenance outcomes even when startup fails, and skip missing project paths.
- Register linked worktree installations under their main checkout for weekly maintenance.

## 0.12.1

- Before opening a pull request, record whether its body includes Inspectability and why. Use the existing work log or the conversation. The same step applies across publishing tools.

## 0.12.0

- Design and report Inspectability when a change introduces or alters behaviour. The specification describes how to inspect its state and diagnose failures, and the pull request points to the checks or diagnostics that make that possible.
- Omit Inspectability for changes that preserve behaviour. Include Testing when the checks or results help the reviewer assess the change.
- New Geppetto configurations no longer require an Observability heading in every pull request. Existing projects can remove that heading from `sections.pr` and update their PR templates and instructions together.

## 0.11.1

- Learning reminders and eligible signals reach the working session at the next tool result. Stop no longer returns that context, which Codex reported as a failed Stop hook and Claude Code ignores.

## 0.11.0

- Learning happens in the working turn. When the user is frustrated by the work, the agent closes it before the turn ends: it edits the owning rule (lesson), names the rule that already covers it (covered), explains why it cannot recur (one-off), or names the owner it cannot edit (blocked, which opens a signal). Stop asks once when the outcome is missing or a lesson's file did not change.
- Signals the agent records itself are offered to the working session once they reach the session threshold, and close through the same outcomes. A signal can be closed by hand with a reference and a reason.
- Stop no longer starts a background learning process. Learning branches, worktrees, delivery notices and the learning lock are gone; the weekly skill curation keeps merging duplicate signals and pruning skills. Updating removes a leftover `learn.lock` and temporary integration files; existing `geppetto/learn-*` branches and worktrees stay for review.

## 0.10.9

- Complete reviews with no candidates without an unnecessary verification model call, retaining coverage and limitations. Candidate findings still require independent confirmation.

## 0.10.8

- Make the independent-review request explicit when the host permits skill-requested delegation, while preserving explicit prohibitions.
- Require the local-fix route to read and execute the verification procedure instead of leaving the handoff implicit.

## 0.10.7

- Limit the global review gate to projects with a Geppetto configuration.
- Restrict requirements mapping to substantial software product changes; exclude tiny local edits and unrelated research or prose work.

## 0.10.6

- Remind the agent to consider reusable lessons after recorded feedback or frustration, even in short turns.

## 0.10.5

- Coordinate learning-state reads with the existing session lock so Windows state replacement does not race an open reader.
- Remove only owned JSON temporaries after failed publication, allowing recovery in the same process.

## 0.10.4

- Keep review findings anchored in unchanged consumers eligible for separate confirmation, while validating source paths and line ranges.

## 0.10.3

- Preserve parent-turn assessments and transcript cursors while subagents run in the same session, avoiding repeated full transcript reads on return.
- Resolve explicit turn recording and learning signals against their own saved state.
- Preserve learning qualification and background transcript cursors across alternating turns; report resumed transcript reads.
- Pair archived transcript positions with their source paths, keeping parent and subagent calibration evidence separate.

## 0.10.2

- Recognize user messages received during an active native turn before the next edit, and attribute learning signals to their current user assessment.
- Read appended transcript records through a local cursor, preserving separate handling for tool results and review feedback.
- Keep learning reminders eligible for qualifying steering messages within the same native turn.

## 0.10.1

- Complete authorized memory updates with commits and remote synchronization, including scheduled maintenance; preserve explicitly local-only delivery.

## 0.10.0

- Make question generation followed by investigation the default code-review strategy across runtimes and the CLI; retain the generic strategy for explicit requests and comparisons.

## 0.9.0

- Add a selectable question-generation and investigation strategy to code review, followed by independent finding confirmation.
- Retain source-anchored questions, complete dispositions, stage progress and failure evidence alongside the existing review report.

## 0.8.5

- Record background-learning attempts that are waiting for eligible evidence in the existing journal.

## 0.8.4

- Copy only Markdown companion guides when installing the integration catalog, leaving unrelated working files in the source checkout.

## 0.8.3

- Deliver retained background learning commits through internal tool context so the working session can verify and integrate them.
- Preserve pending proposals across later runs and record integration decisions separately for each checkout.

## 0.8.2

- Let background learning inspect redacted session messages, successful tool results and project configuration through its existing read-only file capability.
- Keep additional context in indexed pages loaded on demand; report missing sources and preserve the project-only write boundary.

## 0.8.1

- Record learning verification before editing, based on the actual scope of shared defaults and cross-cutting changes.
- Preserve concrete affected and unchanged behavior cases with the execution blocker when checks cannot run.

- Use existing task authority for temporary outcome checks; require approval for new standing metrics and acceptance policies.

## 0.8.0

- Add proportionate evaluation design guidance for behavioural improvements and learning.
- Finalize Codex hook approval after installation writes, preserving unrelated hooks and reporting blocked approval with a retry command.

## 0.6.0

- Personal memory buckets follow the same retrieval, maintenance and learning rules as other buckets; the name private does not block access or discard conversations.
- Independent reviews from any runtime can be recorded before small finding fixes.
- Turn decisions route first documentation and diagnostics to foundation choices.

- Installation explains capability choices and their data destinations, and reports the saved choices and controls.
- The semantic source screen uses the recorded `screen.shareSource` answer for private projects and projects without a remote.

## 0.5.3

- Learning records, evidence and progress live in the Git common directory, so every worktree of a repository shares them and they survive worktree removal. Old per-worktree records are imported once; originals stay untouched.

## 0.5.2

- Git output in large repositories no longer fails on buffer limits.

## 0.5.1

- Integration catalog: correct the skill-diet source and description, add install commands for ponytail, drop disclaimer sentences.

## 0.5.0

- Record documentation and observability foundations with the user, report unset choices and preserve agreed structure and realistic collection controls.

- Group learning evidence by stable keys and distinct sessions, with immediate action on flagged user feedback and configurable agent thresholds.
- Record one ordered, configurable problem category per episode, preserve secondary effects as attributes and retain legacy metric values as historical evidence.
- Link learning changes to evidence, retain unresolved occurrences and report recurrence and changed pages without observed reads.
- Log local skill/memory reads and compile installed companion guidance for each Geppetto skill, with a portable catalog and evidence-backed maintenance proposals.


## 0.4.0

- Decide requirements, incoming feedback and frustration before native file edits or after observed shell changes, with configurable questions and skills; edit-free turns close without a decision request.
- Renew feedback decisions after configured review-result commands and report measured decision delays and classified next-message corrections through audit.
- Keep tools available on hook errors, parse review-command arguments and help requests, and start fresh when active turn state has an incompatible shape.
- Use Liquid D1.1 for semantic requirements screening alongside lexical search and caller reading, with bounded recovery from HTTP 503 responses.

## 0.3.1

- Resolve maintenance jobs from the newest installed plugin cache at runtime, preserve scheduler registrations through updates and expose a dry run that checks job sources without executing maintenance.

## 0.3.0

- Run project CI from an immutable Geppetto package and migrate installed targets while preserving local edits and unrelated staged work. Fresh clones can update generated CI pins.
- Keep semantic requirements screening in its owning skill and remove automatic skill selection and memory classification.
- Record explicit turn decisions, combine their completion check with independent review, and learn from new transcript evidence. SessionStart supplies the recording command and schema before the first turn.
- Exclude private memory and redact secrets from learner evidence, close Stop safely on hook errors, and fingerprint large diffs through streamed Git output.
