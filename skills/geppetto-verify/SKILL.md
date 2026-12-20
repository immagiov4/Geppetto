---
name: geppetto-verify
description: "Verify a candidate proportionately: current-revision checks, independent review and confirmed findings. Use before a PR, on review feedback or before calling significant work done."
---

# Verify

If `~/.geppetto/integrations.md` has a section for this skill, read it.

**Local fix.** For a qualified [local fix](../geppetto-spec/references/local-fix.md), run its focused affected-file checks and regressions, inspect the diff and validate the local observation record or PR/ticket Inspectability when applicable, then continue with steps 3–7 below. Load principle skills only for an unresolved concern. Otherwise use the full path.

Step 3 explicitly requests an independent read-only reviewer. When the harness permits delegation requested by an applicable skill, this is that request; do not ask the user to repeat it. An explicit prohibition on delegation still applies. Discover the permitted review runtimes before claiming that independent review is unavailable.

1. **Choose evidence.** State risk, change type and applicable project rules. A typo may need only a light check and no PR. For new or changed behaviour, use the requirements map and the specification's inspectability design to verify that normal operation and relevant failures can be located and explained with the agreed diagnostics through `$geppetto-x-ray`. Read `$requirements-blast-radius` when evidence exposes an uncovered surface or changes the agreed outcome. Complete when the selected verification profile and its reasons are recorded.
2. **Check deterministically.** Run relevant lint, types, tests, static analysis and the project's `<adopt>/scripts/gate-sections.mjs`; include feature docs and the instruction gate when affected. Use remote CI when it improves real elapsed time. Read `$geppetto-behaviour-tests` for tier placement and `$geppetto-measure-it` before reporting timing. For installed or modified hooks, complete [hook activation](../geppetto-adopt/assets/templates/hooks/README.md#activation) and verify the final definition in the affected harness and project. Complete when every required result is linked to the current revision or explicitly identified local diff.
3. **Review independently.** Before publishing or on explicit verification, check the [review gate](../geppetto-adopt/assets/templates/hooks/README.md#review-gate) and [select a reviewer](#review-runtime). Defer review during local iteration. Give a fresh reviewer the diff, authoritative contract and relevant rules. Keep the review blind by withholding implementation rationale, previous findings and suspected fixes. Request only broad lenses covering specification correctness, quality, project rules and applicable security risks. Justify net growth separately and have the reviewer check opportunities for removal or reuse.

   **Record the completed review immediately**, before evaluating or fixing findings. When `hook.mjs --check-review --session <id>` supplies a `--record-review` command, run it with the completed evidence and actual outcome (`passed` or `findings`). Complete when each lens has evidence or a reason it does not apply and any required record is accepted, or the handoff names the pending gap.
4. **Confirm findings.** Read `$receive-work-feedback` unless adopt explicitly configured its replacement. Validate authority, supported path, consequence and proof separately from discovery. Apply system/API/implementation zoom and the appropriate UX/performance/quality lenses. Decide each finding: fix, reject with evidence, split with authorization, or ask for a named human decision. Complete when every finding has a disposition; a pending decision keeps its affected work open.
5. **Close the class.** Fix at the owner, check supported siblings and rerun affected checks. The review gate reuses a review for small fixes below `hooks.reviewGate.threshold`. At or above it, repeat step 3 on the updated diff with the same contract. If rounds fail to converge, revisit scope through the feedback procedure. Complete when accepted defects and relevant siblings are resolved within the approved contract.
6. **Deliver evidence.** Count only verification results for the delivered HEAD SHA or the exact identified local diff. Rerun checks after edits, rebases or branch changes. For a fix, name the real user action that failed before and show it succeeding now. State what remains unverified. Obtain required human approvals. Before merging, inspect the rendered remote PR or MR body and confirm required checks passed and required reviews completed on that exact head SHA. Complete when claims, checks and approvals match the delivery and every finding has a disposition.
7. **Learn.** Send recurring findings to `$geppetto-learn` for an owning test, lint, rule or skill. Complete when each recurring pattern has a routed signal or an evidence-backed reason to retain the existing rule.

Compare reviewer engines by real defects, false positives, rounds, time, cost and harmful unnecessary fixes through `$geppetto-measure-it`. Read [process execution](../geppetto-adopt/references/processes.md) before tools; follow the configured authorization for paid or unattended work.

## Review runtime

Use the configured reviewer or the [bundled procedure](../code-review/SKILL.md#choose-the-review-runtime). If the selected runtime is unavailable, look for a permitted alternative with fresh contexts, separate confirmation and retained results. When the gate requires runner evidence, have an authorized reviewer return the `run_review.py` output directory. A native report alone leaves the gate pending.

If tools or delegation limits prevent independent review, apply the same lenses yourself. Hand off current checks and finding decisions as `self-review` with `independent review pending` and the concrete blocker. Required review stays open for integration. Record a waiver only when the maintainer explicitly declines review for this revision.

## Before opening a PR

Before calling the tool that opens a PR, record whether its final body includes Inspectability and give one concrete reason. Use the existing work log, or the conversation if there is no work log. For example, `Inspectability included: retries now emit a status event` or `Inspectability omitted: spelling correction only`. Apply this step with any publication tool.

For a PR, follow the maintainer's selected procedure. Otherwise suggest the bundled `write-pr`, paired with Writing for Humans or the chosen prose simplifier. Resolve alternatives through [optional integrations](../geppetto-adopt/references/integrations.md); preserve the host's format and show evidence where it helps the reviewer judge the change.
