---
name: geppetto-x-ray
description: "Design inspectability for new or changed behaviour and implement diagnostic access with the feature. Use to inspect normal operation, state, duration, failure or interruption across system and component boundaries."
---

# X-ray

If `~/.geppetto/integrations.md` has a section for this skill, read it.

Before implementing new or changed behaviour, design how to inspect its state and diagnose failures. Omit Inspectability when behaviour stays the same. Follow `foundations.observability` in `.geppetto/config.json`. When unset, compare approaches WITH the user through `$geppetto-spec`, record the choice and reuse it.

Design the shared base upfront: operation identity, event schema, storage location, access and retention. Each feature adds diagnostic views through that base. Revisit a changed base through $geppetto-spec.

Answer the maintainer's diagnostic questions:

- **System:** what is running, available, waiting or making progress; which dependencies and resources explain its condition?
- **Operation:** which request or job is this, what path and state transitions did it take, how long did they take, and what happened on retry, cancellation or restart?
- **Component:** which invariant, input boundary or dependency explains the result; where can the maintainer query its traces, events, metrics or diagnostics?

Use the levels relevant to the change and connect them through operation identity and component ownership. Cover successful operation and intermediate states as well as failures. Reuse existing diagnostics when they answer these questions; state the remaining blind spots. Test the design with a representative normal operation and an interrupted or failed one, showing how someone locates and explains each through the agreed tools.

Choose detail for the context of use. Budget volume and performance through sampling, levels, rotation and retention; verify collection and access across supported environments. Read `$geppetto-measure-it` before instrumentation to establish benefit and overhead.

Preserve error causes and context. Recoveries retain evidence of what failed; failure must remain distinguishable from success. Keep private data and secrets out of logs, applying redaction at collection boundaries. Store technical diagnostics in their authorized location and present stable messages at the user boundary.

Explain the approach in the specification's `## Inspectability`: relevant views, linked identities, invariants, measurements, access, privacy, overhead and blind spots. The feature document retains the evolving design. A specification may be an agreed conversation or local artifact; a Git host is optional. A correction records whether the existing design still answers the diagnostic questions.

Use the existing document and [feature template](../geppetto-adopt/assets/templates/feature-doc.md). Keep declarations beside the feature; indexes link them. Add Verification when configured for significant tests. Run `<adopt>/scripts/gate-sections.mjs --docs <changed-doc-paths> --config .geppetto/config.json`; headings establish structure, while a reader assesses meaning. Complete when declarations match demonstrated behaviour and limits.

## PRs, merge requests and tickets

Omit `## Inspectability` when behaviour stays the same unless the project requires it. For new or changed behaviour, write it for the maintainer using the system. Start with a successful operation. Give the command, view or log that shows its current state and what the maintainer should see there. Silence in an error log alone cannot show success. Then explain where to find a failure and how to identify its cause. Say what remains invisible. Link the design when available.

Read the section on its own. Can the maintainer follow a live operation and diagnose a failure? Move every check the author ran and every test or trial result to `## Testing`, even when it confirms a diagnostic.

- Good — “Look up the job ID in the worker log. A normal job goes from queued to done. A failed job shows the failed step and reason. A crash before the first write leaves no trace.”
- Bad — “I forced a failure and saw the right log entry. All 42 tests passed.”

## Agent tool observability

Start with authorized harness session records and existing archives. Identify actual recorded fields: call identity, tool, duration and outcome. Report gaps; distinguish invocation errors, permission denials and executed commands with failing exits. Summarize counts and durations deterministically and retrieve detailed events for diagnosis.

Propose native OpenTelemetry only for an identified gap. Inspect existing exporters, destinations and managed configuration first; prefer read-only archive queries. Preserve existing flows when adding a destination through collector outputs. Establish the file, API, CLI or MCP access the agent needs to query collected data. Reuse storage and retention controls before adding collection machinery. Available history bounds the analysis; export cannot recover unrecorded events.
