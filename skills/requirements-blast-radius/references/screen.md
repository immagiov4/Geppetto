# Semantic screen

Semantic screening is on by default for substantial changes, always alongside lexical search and caller reading. Use the screen to prioritize source reading for a requirements map. Source sharing uses the project boolean, then the user boolean, then a verified public GitHub origin. An unverified origin with no recorded choice requires asking once for the user default. Its provider modes send every committed non-test source file to OpenRouter; check the source inventory first. Keep credentials in `OPENROUTER_API_KEY` in the child process environment. Supply it through the shell that launches the screen or a local secret manager. A repository may document that setup in an ignored environment file and explicitly export it before launch; the program reads only the process environment. When project or user settings explicitly enable screening, a missing key fails the command and blocks edits for a substantial change. HTTP 401 or 403 from an authenticated OpenRouter scoring request also fails the command and blocks edits when no fresh scores were received, including if the time budget expires. Cached scores do not count as fresh. The anonymous model catalog lookup reports its own HTTP status as a catalog failure. Stop and ask the user how to supply or fix the key, or obtain authorization to skip. An unconfigured repository with a verified public GitHub origin and no key records a skip and can proceed with lexical search and caller tracing. Inventory-only and grep modes work without the key.

## Run

The screen needs Python 3.10+ and a Git commit. Without a commit, follow the [local discovery instructions](../SKILL.md) and record the coverage gap in the map. Otherwise run the command upfront while building the requirements map. On a typical repository of about 1,000 files, allow roughly 25–45 seconds with keep-alive connection pooling and adaptive concurrency recovery after rate limits. Supply a plain-text request, the repository/revision, an external cache directory and an external output path:

```sh
python <skill>/scripts/screen.py --repo <repo> --ref HEAD --request-file <request.txt> --mode decisions --cache <cache-dir> --output <ranked.json> --session <session-id>
```

For an active Geppetto turn, supply its session ID and attach the qualifying `screenRun` as `requirements.screenRun`. The screen resolves the active turn automatically. Add `--turn` to target a specific turn. Without an active turn, omit `--session` and `--turn` and keep the output with the map.

Record the install answer with `python <skill>/scripts/screen.py --user --share-source yes` (or `no`). Use `--repo <repo> --share-source no` to override the default locally. Provider runs record a `screenRun` ID and disposition without storing request text or source in the hook journal. Inventory-only and grep stay local. Only regular Git blobs from the selected commit are read; review current uncommitted work separately. Source suffixes and test-directory exclusions are explicit in `SOURCE_SUFFIXES` and `TEST_PARTS`. Run once with `--inventory-only` to inspect the manifest, including excluded paths, before provider calls. Add `--source-suffix .ext` for another source language; adjust the test layout classifier when needed. Completeness is relative to this explicitly enumerated source inventory. Submodules require a separate authorized scan.

The screen selects the newest paid `liquid/dX.Y-ultra` in the OpenRouter Decisions catalog. On 2026-11-30, Liquid d1.3-ultra scored 76.4 and d1.2-ultra scored 74.8 on the Artificial Analysis Decision Index v2.1, ahead of the previous default, Perplexity Decider v1.2 (69.8). Recheck the benchmark when revisiting the family choice. [Artificial Analysis Decision Index v2.1](https://artificialanalysis.ai/evaluations/artificial-analysis-decision-index)

If the catalog has no paid Liquid Ultra, the screen selects the newest paid standard Perplexity Decider. Automatic selection excludes `~…-latest` aliases and `:free` variants and caches the result until the next UTC day. If neither family provides an eligible model, the screen reports why it could not start. Use `--model` to select a model explicitly.

`--mode chat --model <chat-model>` evaluates a model that generates a score and one-sentence reason. `--mode grep` runs the local lexical baseline with the same inventory. Decisions models return a yes probability and a selected reason category; the displayed category is a rubric label, not a generated explanation. Scores across models are not calibrated against each other.

Large files are divided into complete fixed character windows, with no content truncation. Each window receives the whole request. File rank uses its strongest window and deterministic path ordering for ties; inspect all tied candidates when a reading cutoff crosses a tie. The screen cannot infer a whole repository's call graph from isolated windows, so follow callers and shared representations after reading candidates.

## Results and recovery

The JSON result contains the revision, file and chunk counts, ranking, originating lines, errors and wall time. Its sibling manifest lists each file hash and byte count. The supervisor prints chunks scored and total to stderr every ten seconds, including while requests are in flight. While scoring, the worker measures successful uncached chunks per second. It updates the deadline as throughput changes, allowing one additional wave at the observed rate for the tail. The first 120 seconds cover startup and calibration and are the minimum automatic budget. `--timeout-seconds` instead enforces an explicit wall-clock limit. A partial scan exits nonzero with `complete: false`. If the deadline expires, the supervisor stops the worker and its subprocesses, writes a `timed-out` receipt with the latest progress and the reason the budget ran out, then exits successfully. Attach its `screenRun` to the active turn and continue with lexical search and caller tracing. Source exclusions and provider failures remain discovery gaps until resolved.

## Inspectability

A credentials failure exits with code 1. Its result has `complete: false`, and both the result and the hook journal record `status: "failed"`, `stage: "credentials"` and the reason. The reason names the configured scope for a missing key or the HTTP status for a rejected key. The turn gate refuses these receipts. After a credentials decision is refused, repeated edits remain blocked until a valid decision or an explicit edit override is recorded.

On a Perplexity fallback, the hook journal records `modelFallbackReason`. The result file records `model_fallback_reason` when the screen completes, returns a partial ranking, or times out after selection. If the screen fails without writing a result file, use the run ID printed by the command to find the journal entry. The model fields identify the requested model and the build reported by OpenRouter.

Match the result JSON and the local hook journal by `screenRun`. Check `calibration_chunks_per_second`, `observed_chunks_per_second`, `estimated_seconds`, `budget_seconds` and `wall_seconds` against the completed chunk count. For provider runs, `queue_seconds` sums admission waits and retry pauses after work starts on a chunk. `provider_request_seconds` sums scoring HTTP round trips, including network time and any queue hidden inside OpenRouter. The Decisions response does not expose its internal wait or inference-only time. The result leaves `model_seconds` unset when there is no model timing and reports the reason. Parallel request totals can exceed wall time. Cached chunks add no request time or new charges. A timed-out receipt reflects the last checkpoint. In-flight work can still be billed, and some failed or successful responses may omit charges.

The cache identity includes the versioned screening contract, model, complete request, path, chunk offset and chunk content. Increment `VERSION` when changing the scoring contract. Cache records contain scores, reasons and usage, so keep them outside the repository. `charged_usd` counts reported charges for requests issued in this run, including validation/cache failures with available usage; `uncached_equivalent_usd` sums recorded successful-request costs including reused entries. Aliases can change behind an unchanged model ID: pin a versioned catalog model and inspect the returned model build before reusing its cache.

`--workers` sets the maximum number of concurrent scoring requests. Each thread reuses a direct HTTPS connection. With an HTTPS proxy, the standard proxy-aware transport uses a fresh request on every attempt. For a reused direct connection, the transport reconnects automatically when the HTTP client rejects a send before writing the request. An ambiguous send or response failure ends the attempt without a transparent resend. Direct HTTPS accepts only 2xx responses and keeps the received error status even when the response body cannot be read.

HTTP 429 pauses admission. A burst with any `Retry-After` response halves the starting concurrency. A burst without that header uses a short bounded jittered delay and reduces the cap to three quarters. Successful requests admitted after cooldown recover concurrency one worker at a time. Check `workers`, `min_workers`, `rate_limits` and the per-chunk errors when a scan is incomplete. Explicit free variants retain [OpenRouter's published pacing](https://openrouter.ai/collections/free-models#what-are-the-rate-limits-for-free-models).

HTTP 502, 503 and 504 retry with backoff. Each retried gateway response increments the per-chunk `retry503s` counter and contributes to `unknown_charge_errors`, even when a later attempt fails. `--retries` defaults to 5 additional attempts per chunk. Set it to zero for a single attempt. Keep each run's report before replacing an output file.

## Decide whether to keep it

Evaluate against historical requests on their pre-change revisions. Hold later failures and their file labels out of provider inputs. Compare top-20 and top-50 recall, target ranks and ties against lexical search plus the same lifecycle checklist; report the request provenance, inventory, completion, observed cost and single-run wall time. Separate independently confirmed missed files from ordinary affected-file controls. Run a similarity baseline when it could offer the same discovery more cheaply.

Keep the screen only when reading its candidates adds useful requirement discovery or materially improves the tested reading order. Preserve the requirements-map workflow with lexical search and caller tracing when the screen adds no demonstrated value. Source reading decides a requirement's disposition; ranking only chooses where to look.

## Install and check

Run `python <skill>/scripts/test_screen.py` for source-boundary, chunk-coverage, ranking, cache and installation checks. The installer merges its hook into existing settings and retains backups:

```sh
python <skill>/scripts/install.py --claude-home <claude-home> --codex-home <codex-home> --backup-dir <fresh-backup-dir>
```

For a repository install, run:

```sh
python <skill>/scripts/install.py --project <repo> --backup-dir <external-backup-dir>
```

Commit `.agents/skills/requirements-blast-radius/` and `.claude/skills/requirements-blast-radius/SKILL.md`. Codex discovers the canonical `.agents/skills` copy; the Claude entry point links to it. Re-running the installer updates owned skills, preserves unrelated settings and backs up changes outside the project. Global installs use the selected client homes (`CODEX_HOME` when configured). Prompt decisions in Geppetto belong to the [turn record](../../geppetto-adopt/assets/templates/hooks/README.md#turn-record).


Client hook review/trust remains under the client's documented mechanism. Codex's `/hooks` reviews newly installed definitions. Run both `test_screen.py` and `test_project.py` to check source screening, installation, preservation and combined global/project injection.
