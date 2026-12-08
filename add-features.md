# Recommended features for Curio

The strongest investment is checking whether an artifact works before someone shares it. The quickest win is handing a specific review item to an agent, building on the Inbox’s existing links to comments and proposals.

## 1. Check an artifact before sharing

Add **Run checks** for HTML and React artifacts. Open the exact version in Curio’s sandbox, check for startup errors, and show desktop and mobile previews. Give the agent the same findings so it can propose a fix.

Report what was verified: “This version rendered without a startup error at both sizes.” That leaves visual judgment to the reviewer. Measure usefulness by how often a failed check leads to a corrected version before sharing.

## 2. Show what changed in the rendered output

Start with slides. On the proposal review screen linked from the Inbox, show before-and-after thumbnails for each changed slide and collapse unchanged slides. Reviewers can spot a missing chart or clipped title without reading the source diff.

## 3. Hand a specific review item to an agent

Extend **Continue in any agent** to individual comments and proposals. For a comment on slide 6, include the exact comment, slide, and artifact version, with a request to return a proposal. The reviewer can start from the Inbox without having to explain where the issue is or what counts as done.

## 4. Show whether live data is fresh

For connector-backed dashboards, show the last successful refresh, the expected refresh interval, and whether the latest attempt failed. A dashboard still displaying Friday’s numbers on Monday should make that clear even if it renders perfectly.

## 5. Track which artifacts depend on one another

Let a deck declare “Based on Revenue Analysis v4.” When the analysis reaches v5, show “Source has changed” with a link to the diff. Start with explicit, permission-checked links. Automatic rewrites and a workspace-wide dependency graph can wait.
