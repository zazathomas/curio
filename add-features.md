# Recommended next features for Curio

Build proposal previews first so reviewers can see whether a fix works before merging it. If reducing agent token use is the immediate priority, ship file-level bundle edits first instead.

## 1. Preview and check HTML or React proposals before merge

Add **Preview proposed change** to the Proposals drawer. Let a reviewer switch between the proposal’s exact base and its proposed output, even if the published artifact has moved on. Run the existing desktop and mobile startup checks on the proposed output in the reviewer’s sandboxed browser. Keep the findings on the proposal; they are not a check of the published version or proof of visual correctness.

Measure how often a proposal with a failed check is revised before merge.

## 2. Add or remove a bundle file without resending the whole artifact

Extend `curio_patch` with explicit file-add and file-remove operations. An agent adding a small component should send that file, not the entire bundle through `curio_update`. Keep the `parent_version` check and apply the batch atomically: if an add names an existing path or a remove names a missing one, leave the bundle unchanged.

Measure bytes sent per bundle edit and how often agents still need a full replacement.

## 3. Reapply a stale or superseded proposal to the current version

If two agents propose changes against v4 and the first proposal becomes v5, offer **Reapply to v5** on the second proposal. Start with search-and-replace proposals. Create a new proposal against v5 only if every hunk matches exactly once. Otherwise, identify the hunk that needs attention. Preserve the original proposal and never force-merge automatically.

Measure how many superseded proposals are recovered without a person or agent rewriting them.

## 4. Send a recorded check failure to an agent

After a reviewer chooses **Record findings**, offer **Send to agent**. Reuse the review handoff to send the exact version, affected viewport, and sanitized finding. The reviewer decides whether to request a fix; the agent does not need to poll for results or use the reviewer’s browser session.

Measure the time from a recorded failure to the first corrective proposal.

## End-to-end acceptance scenario

A reviewer records a mobile error on v4 and sends it to an agent. The agent proposes a fix. The reviewer opens the proposed output at mobile width, reruns the check, inspects the result, and then decides whether to merge. Until that decision, v4 remains unchanged.
