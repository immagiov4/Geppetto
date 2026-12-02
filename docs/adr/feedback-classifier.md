# Use a background model to spot maintainer feedback

## Subject

Classify maintainer feedback with a background model and one optional Stop block

## Approval

On 2026-12-02 the maintainer chose a model that judges the message independently of the agent and named D1.3 Ultra. The coordinator approved implementation after the trial. The trial missed its original 85% recall target. The measured 69.5% recall, 97.4% precision and 1.1% false-alarm rate supported trying this narrowly scoped check.

## Decision

Replace the blanket rule that hooks make no model calls. Allow one background OpenRouter call to Liquid d1.3-ultra for an explicitly enabled feedback check at prompt entry. With consent, send only the sanitized prompt and up to 600 characters from the preceding assistant reply, when available. Stop never waits on the provider. Codex and Claude Code can block once for the current turn if the result flags a correction or frustration and the agent has no positive decision. Hermes only records the result. Other diagnostics remain local. See [Feedback classifier](../../skills/geppetto-adopt/assets/templates/hooks/README.md#feedback-classifier) for the opt-in setting and the text the worker removes before sending a request.

## Alternatives

### Keep relying on the agent

- Pros: No provider call and no prompt text leaves the client.
- Cons: The hook has no independent way to spot unrecorded feedback.
- Risks: Read-only replies can close without a decision.

### Ask the agent at every turn

- Pros: Every turn gets an explicit reminder.
- Cons: Ordinary turns also carry that instruction. The earlier reminder replay showed no gain in recorded lessons.
- Risks: Extra work adds delay without improving follow-through.

## Assumption

A separate signal will increase the share of genuine feedback turns with a positive decision. Compare that share after use. This design should be revisited if the share stays flat, ordinary turns are blocked at an unacceptable rate, or running cost exceeds the measured budget of about $0.028 per 1,000 prompts.

## Inspectability

Find the worker and Stop records in hook-events.jsonl by session, turn and job ID. Records show status, label where available, model, round-trip time and reported charge. They omit message text and provider output. A late or failed worker is visible without delaying the turn. The trial found 27 of 61 calm corrections and measured 0.32 s median and 0.64 s p95. Those times exclude worker startup.

## Observability

Count how often agents record a positive decision on genuine feedback. Compare that with the false-block rate on ordinary turns and the reported cost per submitted message. The hook journal shows what the check did. To measure changes in lesson capture, match it with recorded turn decisions and sample the underlying messages within the agreed privacy scope.
