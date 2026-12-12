---
name: geppetto-build
description: "Implement a unit covered by a current Geppetto Spec, starting with a failing behaviour test. If given only a request, analysis or approved plan, use geppetto-spec first."
---

# Build

Before the first implementation edit or delegation, identify the unit in a current [Geppetto Spec](../geppetto-spec/SKILL.md). Check its `Requirements map` against the live callers and intended outcome. If all you have is an approved analysis, a delegated brief or an incomplete map, run `$geppetto-spec` first, even without Git. If a new dependency or conflicting rule emerges during work, amend the affected scope before continuing.

If `~/.geppetto/integrations.md` has a section for this skill, read it.

**Local fix.** For a qualified [local fix](../geppetto-spec/references/local-fix.md), follow its red → owner correction → green path, focused checks and local observation record, then hand off to `$geppetto-verify`. Load principle skills only for an unresolved concern. Otherwise follow the full path below.

1. **Contract and red proof.** Fix the unit's approved contract and current source identity. Read `$geppetto-behaviour-tests`; write a behaviour test before product code and run it to establish failure for the intended reason. Reuse installed `tdd` when appropriate. An exploratory prototype may omit this step, with that status declared; promotion to product requires tests and refactoring. Complete when the observed failure proves the missing behaviour or the explicit prototype exemption is recorded.
2. **Implement at the owner.** Inspect callers and related implementations, then make the smallest complete change where the behaviour already belongs. Handle supported paths and stated invariants directly; honor the specification's `Non-goals` by leaving them unchanged. Leave unreachable states without speculative guards, extra config knobs or fallback matrices. Implement the specification's technical observation points alongside the behavior through `$geppetto-x-ray`; demonstrate how to inspect a normal operation and a relevant failure or interruption. Read `$geppetto-reuse-it` before adding a path or tool, `$geppetto-measure-it` before an optimisation claim or new check, and `$geppetto-living-docs` when a documented fact changes. Search siblings for the same supported defect class. Complete when the unit's tests pass, the agreed diagnostics work and each relevant sibling has a checked disposition.
3. **Prepare the handoff.** Record the available evidence and limits beside the specification or in a local handoff. A PR/ticket for changed behaviour links the design and reports diagnostic evidence in `## Inspectability`. Update the existing feature document when a documented fact or observability surface changes, using `$geppetto-x-ray`. Collect the diff, contract, rules and revision for `$geppetto-verify`, keeping implementation reasoning separate from independent review inputs. Complete when an identifiable artifact and its acceptance evidence are ready for verification.
