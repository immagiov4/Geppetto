---
name: geppetto-reuse-it
description: "Reuse existing primitives before adding machinery. Use before a new tool, hook, prompt path, special case or natural-language heuristic."
---

# Reuse

If `~/.geppetto/integrations.md` has a section for this skill, read it.

Before adding a capability, prompt path or exception, inspect existing skills, scripts, hooks, Git and harness tools that could compose it—and check what overlapping half-mechanism or legacy surface can be **deleted or collapsed** instead of layered over. Prefer a few reusable capabilities: a correction in their shared owner improves every caller. Search the current repository and trace actual callers before deciding that a new owner is needed. Keep established behaviour and validation when reusing, collapsing or moving code.


Put a mechanically verifiable contract in a script or gate. Send meaning and context to an appropriately validated classifier or language model. A Markdown heading parser can prove that a section exists; it cannot establish that a feature's observability is adequate. Design semantic heuristics carefully and benchmark their real cases through `$geppetto-measure-it`, including omissions, noise and cost, before relying on them.

Introduce a state machine with a reducer only for a well-defined process that an ordinary skill has demonstrably failed to enforce. Choose modules where boundaries improve quality and permit independent work, rather than adding wrappers or files without a responsibility. Reuse an existing scheduler for periodic ordinary agent requests.

Complete when the proposed change has a demonstrated gap, a clear owner, and a comparison with reusing or collapsing existing primitives. If composition or deletion satisfies the contract, use it and verify the resulting behaviour. The principle remains complete even when another installed development pack teaches the same idea.
