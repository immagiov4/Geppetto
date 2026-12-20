# Review metrics and files

## Decisions

- `verification.json` holds the full verifier response when verification runs. Parallel verification also saves `verify-1.json` and `verify-2.json`.
- The questions strategy saves `questions.json`, `investigate.json` and `triage.json`. The report lists each disposition and last consumer, with unresolved questions in **Limitations**. The runner checks source anchors and complete accounting. Read the source to judge whether the consumer settles the question.

## Run and cost

In `metrics.json`, check the strategy, profile, `parallel_discovery`, budgets, `candidate_count` and stage status.

- `wall_seconds` measures elapsed review time. `totals.elapsed_seconds` sums session durations, which can overlap. `prep_seconds` covers fingerprinting and packet preparation.
- `totals.usage` records token usage. Report dollar cost only with independent pricing evidence.

## Lens coverage

- `shard_count` and `shards` describe primary packets, files, hunk counts and bytes. `inline_diff_bytes` totals the primary packets.
- Compare `inline_diff_omitted_files` and `inline_diff_omitted_hunk_ranges` with `inline_diff_excluded_files` (lockfiles or paths without text hunks) and `inline_diff_truncated_hunk_ranges` to locate changes that need direct reading.
- `symbol_context_bytes` and `symbol_context_count` measure the global symbol section and reference sites. `symbol_scan_limited` marks a scan that reached its time limit.
- `uncovered_hunk_count` counts Wave 1 gap ranges before the summary cap.
