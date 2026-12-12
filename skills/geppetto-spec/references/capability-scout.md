# Scout the live capability

Start here before proposing a design. Read the live code in the planning session and take short notes. Cite the `path:line` and inspected revision (commit or ref, or a dated snapshot without Git) for each code claim. Record gaps where you cannot verify a path.

## 1. Capability and owners

A capability is a promise the system keeps for users or callers, regardless of how the code works.

State the promise this request affects in one or two lines. Name the files and symbols that provide or enforce it today.

## 2. Other paths that share the behavior

Search across all layers, including routes, prompt builders, services, workflows, workers, import and restore paths, shared codecs and schemas, and the UI. Follow the same data, input class or state beyond the paths named in the request.

- When a semantic screen result is available, inspect its leading ranked files beyond the paths named in the request and verify whether each shares the same state, decoder or failure mechanism before treating it as unrelated.
- Use shared state to find every parallel writer, full-snapshot writer, and import or restore decoder. For each path, check whether the changed invariant governs it or the same failure mechanism recurs, and cite any documented exception (`path:line`).
- Find sibling handlers that transform, validate, limit or render the same kind of input, including those with their own implementation, and check whether they repeat the same failure mechanism (`path:line`).
- Find callers and shared consumers that read, cache or display the result. For each path, note what it does today.

## 3. Outcomes, state and timing

List the existing outcomes and the exact fields they return. Look for success, partial success, empty results, rejection, cancellation and expiry where they apply.

Read the `if`, `catch`, `finally` and early-return branches. Mark where an outcome with higher priority can drop an earlier error, count or edit. Trace which state can change while work is in flight. Check awaits, polls, leases, timeouts, retries and dismissal handlers for an earlier call that can settle after a newer edit, submission or dismissal for the same record or operation.

## 4. Premise and constraints

Check each technical assumption against the code. Cite where the code already handles it, ties it to another rule or makes it harder than the request suggests. Note the relevant compatibility, delivery and cost limits from the request or project docs.

## 5. Existing tests and gaps

Name the tests that cover the capability and the outcomes they check. Point out gaps in sibling paths, combined failures, paths that lose an earlier result, overlapping actions and boundary inputs.
