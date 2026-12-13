---
name: requirements-blast-radius
description: "Map a software change to owners, callers, implicit requirements and checks for a Geppetto Spec. Use before implementation, including approved changes, delegated work and local fixes, with or without Git."
---

# Requirements blast radius

Start with the intended outcome and inspect how the system delivers it. Reuse evidence from a supplied map after verifying it against the current source. A map contributes to a `Geppetto Spec`; the receiving agent still checks the specification before implementation. Standalone research, prose and work outside software development need no map.

For a potential local fix, trace the owner, callers, sibling behaviour and adjacent tests first. If that search confirms the [local-fix conditions](../geppetto-spec/references/local-fix.md), record the compact map there. Otherwise complete the steps below.

If an external installation finds a canonical `.agents/skills/requirements-blast-radius/SKILL.md` in the project, follow that copy and resolve its references from its directory. Use the project directory when there is no Git root.

Identify the source by revision and any local changes. Without a Git commit, cite the live files and locations with a snapshot date or content hash. Use local search and caller tracing throughout, record the unavailable Git screen and any remaining gaps, and resolve uncertainties that could change the implementation. Do not initialize Git just to make a map.

In Geppetto, read [process execution](../geppetto-adopt/references/processes.md) before tools. Semantic screening reads `OPENROUTER_API_KEY` from its environment; follow [screen setup](references/screen.md) and resolve credentials through the harness's private secret mechanism.

## 1. State the outcome

Describe what the user can do when the work is complete, including preserved behavior. For steering, identify the changed outcome against the agreed map and retain requirements that still apply. Treat the named screen or function as an entry point into discovery.

Complete when the outcome is observable and its scope is distinguishable from implementation choices.

## 2. Find every delivery surface

Read repository instructions and the relevant architecture references. Search for the capability's verbs, domain terms, outputs, provider calls, stored representations and alternate entry points. Search independently for duplicated limits, defaults and conversions, including code that never calls the named function. Follow each path from user action through adapters and shared owners to the delivered result. Include alternate modes, fallbacks, API/CLI callers and consumers of the same representation. Verify search or graph results in source.

For substantial work with a Git commit, run the [semantic screen](references/screen.md#run) upfront alongside lexical search and caller reading. With keep-alive connections and adaptive concurrency recovery, screening a typical repository of about 1,000 files takes roughly 25–45 seconds. With an active Geppetto turn, use its session ID and attach the qualifying `screenRun` as `requirements.screenRun`. Without hooks, omit `--session` and `--turn` and keep the result with the map. If project or user settings explicitly enable screening and the key is missing, or an authenticated OpenRouter scoring request returns HTTP 401 or 403 and no fresh score is received, the screen fails and the gate blocks edits. Stop and ask the user to supply or fix the key, or authorize skipping. The anonymous catalog lookup has its own failure diagnostics. An unconfigured repository with a verified public GitHub origin can skip when the key is absent. Read the ranked source files, starting with the leading hits and continuing through unresolved capability or lifecycle paths. Combine its candidates with lexical search and caller tracing. Treat a score as a reading priority; record incomplete inventories or provider failures as discovery gaps. For setup and evaluation, read [screen.md](references/screen.md).

Complete when every discovered delivery surface has a source-backed disposition: change, re-check, preserved by the contract, or product scope decision. Record the search boundary and remaining unknowns; an empty search establishes only what was searched.

## 3. Walk the lifecycle

Trace a representative operation from start to final delivery and later reuse. Consider each dimension below; keep applicable findings in the map and summarize grounded exclusions together.

- **Duration and limits:** compare expected work with every enclosing client, server, proxy, provider and job deadline; inspect the values and units at their owners.
- **Cancellation and interruption:** follow disconnect, navigation, replacement, shutdown and restart; determine who stops work and releases resources.
- **Retry, idempotency and cost:** identify the operation identity, completed work reused, duplicate side effects or paid calls, and error recovery.
- **Capacity:** account for admission, parallel work, memory, disk, request size and provider limits across the complete path.
- **Progress and errors:** determine what users see during long work, partial completion, rejection and recovery; retain safe diagnostics and accessibility.
- **Persistence:** inspect publication, revisions, cache identity, reload, historical results, migration and explicit regeneration boundaries.
- **Offline and devices:** check supported disconnected behavior, mobile, keyboard/touch, browser differences and responsive delivery.
- **Language and privacy:** inspect authored versus displayed/spoken forms, locale, permissions, data sent to providers and retained artifacts.

Choose technical consequences that follow from established contracts. Bring scope, changed product policy, new spending or numeric product limits to the maintainer through the task's established decision channel. Distinguish a necessary question from a discoverable technical fact. Preserve the user's authorization to implement routine choices.

Complete when each applicable lifecycle boundary has evidence, its implication and a check that could falsify the requirement.

## 4. Produce the requirements map

Use the heading `Requirements map` within the `Geppetto Spec`. Keep it short:

- **Outcome:** the user-visible result and steering delta, when applicable.
- **Non-goals:** behavior, surfaces or edge cases explicitly left unchanged or out of scope.
- **Surfaces and lifecycle:** requirement → affected surface/owner → `file:line` at the inspected revision → disposition → observable acceptance check. Group rows sharing one requirement.
- **Technical implications:** decisions the agent can make from existing contracts, with material tradeoffs.
- **Product questions:** only unresolved scope, policy or preference decisions, framed as numbered `(a) recommended vs. (b) alternative` forks (up to 3 per batch when more remain) with concrete consequences. State when there are none.
- **Discovery gaps:** uncovered consumers, unavailable evidence or incomplete screen results, and the next useful check.

Mark claims as observed in source, inferred, or runtime-verified according to the evidence. Source inspection establishes requirements and ownership; implementation verification establishes behavior. Continue authorized work independent of unresolved questions; route dependent decisions before implementing them. Update the map when later steering changes the outcome.

## Installation

For global or repository installation, use the [install and check instructions](references/screen.md#install-and-check). Repository installs carry the canonical skill and a Claude entry point; the repository copy takes precedence over the global skill.
