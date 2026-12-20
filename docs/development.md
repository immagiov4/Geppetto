# Development

Edit the distributable files in `skills/`, including the scripts in `skills/geppetto-adopt/scripts/`. Targets without a plugin receive generated skill copies. After a source change, refresh them with the source installer. Review a dry-run first:

```sh
node skills/geppetto-adopt/scripts/install.mjs --target <claude|codex|agents|antigravity> --project . --dry-run
node skills/geppetto-adopt/scripts/install.mjs --target <claude|codex|agents|antigravity> --project .
```

Add `--plugin-hooks` to both commands when a native plugin is installed for that target.

The install contract, targets and exit codes are in [installation](../skills/geppetto-adopt/references/installation.md). Keep third-party provenance in `THIRD_PARTY_NOTICES.md`.

Run `npm run check` for package integrity, router validation and behaviour tests. Pull requests run the same command on Linux with Node 22 and 24 and on Windows with Node 24, where two jobs divide the test files between them. Pushes to main, version tags, and manual runs check both Node versions on both platforms. A failure leaves the other matrix jobs running so their results remain available. The Node scripts have no package dependencies, so this check does not install any.

Change a behaviour in the source file that already owns it. The owner table is the [system map](system-map.md). Keep user-facing documentation in English. Write and review issues and pull requests using the [Inspectability rule](../skills/geppetto-x-ray/SKILL.md#prs-merge-requests-and-tickets). Before opening the PR, run `node skills/geppetto-adopt/scripts/gate-sections.mjs --pr <body-file>`. CI runs the same gate on the PR body. That check is separate from `npm run check`.

For installed-version drift, use the [update diagnosis](../skills/geppetto-adopt/references/installation.md#update). Use the [metrics audit](../skills/geppetto-adopt/assets/templates/hooks/README.md#duration-metrics) to inspect runtime evidence for decisions, timing and pull requests.

Tests use synthetic repositories and injected providers. The test setup gives each process a temporary home and removes inherited provider credentials before fixtures load. Paid provider comparisons run separately. After a Codex CLI upgrade, `python -B tests/review-codex-live.py --model <model>` runs one paid call with the review runner's exact command and checks the effective approval policy, sandbox, model and effort.

For changes to PR guidance, run the [live writing eval](../tests/write-pr-live.mjs) with a subscription CLI outside CI. Compare fresh drafts and revisions with the previous plugin on the same model. Keep the bodies and check the blind grades against them. This catches misplaced test results at the cost of model time and quota. It tests writing with the supplied skills, not skill discovery.

Package checks validate skill metadata, inventory and links. Review explains growth in code and instructions. For a deployment with a specific instruction limit, supply it to the router check: `--max-bytes` counts the UTF-8 bytes of the router plus every file it loads (imports and a sibling `CLAUDE.md`), and `--max-lines` counts the lines of the router file alone. Codex truncates project instructions at its own configurable `project_doc_max_bytes`.
Shell behaviour fixtures also require Git, Python and ripgrep; CI installs ripgrep explicitly and uses the runners' Git and Python.

Every change to shipped files in `skills/`, `plugin.json`, `hooks.json`, `hooks/`, `.claude-plugin/`, `.codex-plugin/` or `.agents/plugins/` reaching main carries a version bump.
Keep the same version in `package.json`, `plugin.json`, `.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json`, `.codex-plugin/plugin.json` and `.agents/plugins/marketplace.json`, and add a non-empty `## <x.y.z>` section in `CHANGELOG.md`.
Use a patch for fixes and a minor version for new or removed behaviour; run `node scripts/bump-version.mjs <x.y.z>`. Both `scripts/check-skills.mjs` (`npm run check` / CI) and `scripts/check-version.mjs` (commit and push hooks) verify manifest agreement and the matching `CHANGELOG.md` heading (improves: missing changelog entries per versioned release; may worsen: minor test-fixture and release-commit overhead).

Every pull request has a `## Version` section that starts with `Bump: yes` or `Bump: no` and gives the reason. By default each merged PR bumps the version; `no` needs a reason such as repository-only tooling. `scripts/check-version-decision.mjs` (the Version decision workflow) fails the PR when the section is missing, when `yes` comes without a higher version and changelog heading, or when `no` changes the version (improves: releases forgotten after shipped changes; may worsen: one more PR body section to fill).

## Inspectability

The package check reports inventory and pointer errors by file and line; the behaviour suite reports failed public script and hook flows. These local results cover synthetic fixtures on the running Node version. The CI matrix owns Windows/Linux and Node 22/24 coverage; installed hook activation is verified in its target harness through the linked installation procedure.
