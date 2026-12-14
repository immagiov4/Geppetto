---
name: geppetto-spec
description: "Create or check a Geppetto Spec before implementing or delegating software changes, even for an approved plan, a refactor, a fix or a project without Git. Trace affected callers, implicit requirements and proof."
---

# Specify

Before implementing or delegating a software change, find the **Geppetto Spec** for this unit. A request states intent. Approval settles the decisions it covers. A ticket, analysis, consultant report, task list or `Requirements map` can supply evidence, but none alone establishes that the affected paths were checked. Read-only analysis can end without a spec. When asked to proceed, start here.

If no current spec covers the unit, write a section titled `Geppetto Spec` in the conversation or a working document. Include a `Requirements map` through `$requirements-blast-radius`. Connect the intended outcome to the actual architecture, what must change or stay intact, and how to prove it. A heading alone is insufficient. Complete the local or full route below before writing implementation code or its tests. This applies with or without Git, installation or hooks.

Reuse an explicitly identified Geppetto Spec only after checking its scope, source evidence and decisions against the current files. Fill gaps and amend stale parts before building. Pass the spec or a readable reference and the covered unit to each implementer. If the reference is missing or inaccessible, obtain it or prepare the spec yourself. Keep settled decisions unless the evidence challenges them.

If `~/.geppetto/integrations.md` has a section for this skill, read it.

**Foundations.** Other code, data or users depend on these choices, or reversal is costly: storage, record formats, identities, schemas, inspectability, module boundaries and external contracts. Reuse decisions in project `.geppetto/config.json` under `foundations` or in an ADR. Discuss each new or changed foundation with the user before implementation. Recommend `grilling`, `grill-with-docs` or an equivalent. Offer installation if absent.

**Question it.** If either person says “for now”, “one file” or “we'll see”, or leaves scale, budget or access unstated, name the concrete consequence and ask for a specific answer. As fallback, ask: Who depends on this at what scale? What are two viable alternatives? For each, what are its pros, cons and risks (failure, detection, affected scope, reversal cost)? What observation would disprove the assumption? How will we inspect it? Record the approved choice and answers in the [turn record](../geppetto-adopt/assets/templates/hooks/README.md#turn-record). Until then, record the affected paths or `"pending"` if scope is unknown. Use `foundations.documentation` for audience, page structure, navigation and visuals. Start minimal-change procedures once foundations are settled.

**Local fix.** Confirm the impact first. A defect with one existing owner, unchanged contracts and UI, and no new dependency qualifies for the [compact Geppetto Spec](references/local-fix.md). Otherwise follow the full path.

## Full path

Keep the spec short and concrete. State decisions, user flows and observable outcomes. Avoid line-by-line Given/When/Then descriptions that spell out the implementation.

0. **Scout the live capability (read-only).** Follow the [capability scout](references/capability-scout.md) and `$requirements-blast-radius` before choosing an implementation. Investigate beyond the proposed edits. For example, when a limit changes, follow the value from input to consumers and search independently for the old value, equivalent units and fallback defaults. Record each relevant hit as changed or preserved with a reason, source location and check. Complete when the map covers owners, callers, parallel paths, lifecycle boundaries and discovery gaps.

1. **Challenge the approach.** The user owns the outcome. Restate it in their words and challenge both their suggested approach and your first idea. Test the premise and proposed mechanism against the scouted code or measurements, citing `path:line` for code. Separate **physics** (hard invariants, data safety) from **convention** (inherited process or stale constraints to reverse), and name what overlapping mechanism or surface to **delete or collapse** before adding. Compare two or three viable approaches under the same constraints. For each, say how it can fail, how you would detect it and what it costs to reverse. Run a pre-mortem. Imagine the change shipped and failed a month later. Map each likely cause to a design choice, test or open decision. Recommend one approach, say which parts of the request carry risk and why, and keep the reasons you rejected the others. Complete when the recommendation cites repository evidence and every pre-mortem cause maps to a design choice, test or open decision.

2. **State what changes across entry points.** Mark existing invariants, safeguards and sibling behavior as **PRESERVED** when unchanged; mark any changed invariant or safeguard, as well as observable results, rejections and saved data, as **ADDED**, **MODIFIED** or **REMOVED**. Use shared state and leading semantic-screen hits from step 0 to identify parallel writers, full-snapshot writers or decoders (including import and restore), and sibling handlers to inspect. Apply the same validation or fix rule by default where the changed invariant governs the path or the same failure mechanism recurs. Cite `path:line` and document any intentional difference, such as a historical restore that preserves legacy values. Raise an explicit open decision when scope is uncertain. State explicit **Non-goals** (behavior, surfaces or edge cases intentionally left unchanged or unhardened). Complete when every discovered entry point has an explicit rule or an evidenced scope decision.

3. **Map state, failure and overlapping work.** For mutable state, multi-step outcomes or async work, include a compact table in the spec covering combinations where ordering or failure changes the result:
   - **Combined failures.** When a later step fails after partial or full progress, state which outcome wins and report every active failure as stable, sanitized codes or messages alongside committed counts or rejected items in the caller-visible result; retain full causes only in authorized diagnostics.
   - **Precedence.** If lease loss, cancellation or timeout overrides later side effects after an earlier failure, keep the earlier failure in sanitized diagnostics and state explicitly whether the caller response reports it too or keeps it in diagnostics only.
   - **Overlapping work.** If an earlier call settles after a newer edit, submission or dismissal on the same record or operation (including a newer edit to the same item, not only switching to another item), state which result wins and what survives, such as the newer edit or already submitted data.

   **Design and diagnostics.** Check UX, performance and quality at the system, API and implementation levels. Strongly recommend `architect` for competing designs and `codebase-design` for module responsibilities and interfaces. Offer installation if absent. Read `$geppetto-reuse-it` before adding machinery and `$geppetto-measure-it` before making performance claims or choosing checks. Use `$geppetto-x-ray` to design a single `## Inspectability` section for every behavior change, even without a PR or issue. Cover normal operation, state transitions, failure causes, diagnostic access and blind spots. Complete when non-trivial combinations, design choices and diagnostic access are traceable.

4. **Choose proof, small units and open decisions.** Write three to six representative checks that could prove the contract is broken, and add targeted checks when separate entry points, invariants or failure combinations require them. Use a dense or boundary input, a pair that should give different results, or a real path through several modules. Name the input and the result that would fail the check. Map each requirement to an owner and proof. Give each independently verifiable unit its dependencies, a test owner for each invariant, and an observable result.
   - **Handoff and cost.** For a review or preview handoff, record the exact URL or location and the exact revision it serves. If verification or evaluation runs a real model, enforce a provider/key-side hard spending limit, record local run or token limits, or raise both as open decisions.
   - **Open decisions.** Split independent choices into numbered `(a) recommended vs. (b) alternative` forks (up to 3 per batch when more remain), naming what happens if the team guesses wrong. Complete when every invariant has a test owner, changed behavior is inspectable, and units are independently verifiable.

5. **Review the specification.** Run the [reviewer prompt](references/spec-review.md) in a fresh session. If none is available within the task restrictions, self-review and record `spec review pending` with the reason. Before build, answer each flag in the spec or record an explicit decision. Keep flags and decisions with the spec's working material. The user decides product scope. Complete when every flag has a disposition.

6. **Control growth.** Compare the evidence with the unit's contract. Route collateral work through authorized tickets and ask the user to decide changes to product scope. Reconsider an approach that keeps failing to converge. Complete when the unit stays bounded or an explicit decision owns its expansion.

**Amend on pivots.** If direction changes after approval, first record which decisions change or stay, what work can be reused, which tasks and tests are retired, and which risks are new. Rerun steps 0–6 on the affected parts before resuming build.

Use installed `grilling`, `to-spec` or `to-tickets` where applicable. Read `$geppetto-living-docs` for documentation and [process execution](../geppetto-adopt/references/processes.md) before launching tools.

## Inspectability

Track which known defects specs catch, which entry points and combined outcomes they cover, and how often the author tests the premise against code and recommends changing a risky approach. Record spec length and model token cost. For pivots, compare the amendment with the approved spec so no decision, task or test is dropped silently, and track time until build resumes. Use [evaluation design](../geppetto-measure-it/references/evaluation-design.md) to compare a process change with its baseline.
