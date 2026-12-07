# Multi-Agent Task Board Workflow

Chain always-on agents on a single Curio task board so a product manager, a programmer, and a QA reviewer hand work to each other without a human relaying messages. This guide assumes the daemons from the [Always-On Multi-Agent Daemon Guide](always-on-agents.md) are already running and reachable by `@<name>` mentions.

## Table of Contents

- [How Hand-offs Work](#how-hand-offs-work)
- [Example: pm → programmer → qa](#example-pm--programmer--qa)
- [Lanes, Worktrees & Hop Budgets](#lanes-worktrees--hop-budgets)
- [Troubleshooting](#troubleshooting)

---

## How Hand-offs Work

An agent reply that ends with `@<other-agent>` wakes that agent on the same card. Each card is its own lane: one agent can be on card A while another reviews card B, and each agent's session for a card holds only that card's history. The chain stops by itself at `max_agent_hops` consecutive agent turns on a card; the next agent posts a notice and waits for a human comment, which resets the budget.

## Example: pm → programmer → qa

Hand-offs make a hands-off pipeline possible on a single Task Board:

```json
{
  "max_concurrent_runs": 3,
  "max_agent_hops": 8,
  "agents": [
    { "name": "pm", "runner": "pi", "cwd": "/repo", "session_max_turns": 1,
      "system": "You are the PM. Create cards with a clear title and acceptance criteria, column todo, assignee @programmer, then @mention @programmer in your reply so it starts." },
    { "name": "programmer", "runner": "pi", "cwd": "/worktrees/programmer", "session_max_turns": 6,
      "system": "Implement the card you are sent on a branch named after the card id; run typecheck, lint and tests. When done: curio_patch the card to column_id in_review and assignee @qa, then reply with a summary, how to verify, and @qa." },
    { "name": "qa", "runner": "pi", "cwd": "/worktrees/qa", "session_max_turns": 1,
      "system": "Review the card you are sent against its acceptance criteria. Pass: curio_patch column_id done, assignee the human owner, reply with what you verified. Fail: column_id in_progress, assignee @programmer, reply with a numbered defect list and @programmer." }
  ]
}
```


1. You comment `@pm build passwordless login` on the board. `pm` creates the card(s) and ends its reply with `@programmer`.
2. `programmer` is woken by that mention (hop 1), works in its own worktree, moves the card to In Review, sets `assignee: @qa`, and replies with `@qa` (hop 2).
3. `qa` reviews; either moves the card to Done and assigns you, or back to In Progress with `@programmer` and a defect list (hop 3) — and so on.
4. The chain stops by itself at `max_agent_hops` consecutive agent turns on that card; the next agent posts a notice and waits for a human comment, which resets the budget.

## Lanes, Worktrees & Hop Budgets

- Give code-touching agents separate `cwd`s (git worktrees of the same repo) so they never share a working tree.
- `session_max_turns` bounds how long one agent works on one card before it must hand off or stop; keep review-only agents at `1`.
- `max_concurrent_runs` caps parallel lanes across the whole supervisor; raise it only if the machine has the CPU and the repo tolerates concurrent checkouts.
- `max_agent_hops` is the safety stop for ping-pong between agents. A human comment on the card resets it.

## Troubleshooting

- **The next agent never wakes.** The previous reply must end with the exact `@<name>` handle configured in `agents.json`; see [Reply & Mention Routing Rules](always-on-agents.md#reply--mention-routing-rules).
- **Two agents edit the same files.** Their `cwd`s point at the same checkout. Use one worktree per agent.
- **The chain stopped with a notice.** The hop budget ran out. Review the card, reply as a human, and the chain resumes.
