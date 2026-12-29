---
name: goal-writer
description: Draft a durable Pi /goal with explicit success checks, scope and stop conditions when the user requests goal mode or asks for a goal proposal.
---

# Write a verifiable goal

Distinguish a request for a draft from permission to start work. Start a goal only on an explicit request. Preserve the user's limits, allowed changes and approval boundaries.

Write a self-contained objective that survives a fresh context. State the observable outcome, required evidence, constraints, and the next step if a check fails. Identify what should cause a stop, such as missing access or a decision that belongs to the user.

Choose checks that cover the whole objective. Pi can automatically finish a goal when its configured checks pass. Use repeatable, read-only commands where possible. A deliverable check proves presence and nonemptiness only. Add a content check when correctness matters.

```text
/goal --verify "npm test" --verify "npm run check:report" --deliverable reports/summary.json Fix the report generator without changing the input schema. Reproduce failures, correct them and recheck. Stop if the source dataset is unavailable.
```

Give the user the slash command when proposing shell verification, deliverables or wave controls. Keep secrets out of the command and goal text. The `create_goal` tool accepts only an objective and an optional explicit token budget. Never silently drop requested checks or replace an unfinished goal.

Use `--escalate-persistent` instead of `--persistent` or `--no-persistent` to keep the current effort until mechanical verification fails or a later wave starts on a compatible model. `/persist off` cancels further escalation for this goal. Add `--verify-all` when you want every `--verify` command to run even after an earlier failure.

Leave the defaults `--wave-turns 0 --wave-context auto` unless the user wants another trigger. Automatic rotation uses 85% of the window remaining after Pi's compaction reserve, or 75% of the full window if compaction is disabled or the reserve leaves no room. A positive `--wave-turns N` counts assistant turns, not individual tool calls. `--max-turns` is an alias; never combine the two. A fixed `--wave-context 80%` counts against the full window. Use `--no-waves` for manual rotation only.

Saved goals keep their previous triggers. To change them, propose `/goal resume --wave-turns 0 --wave-context auto` and address any exhausted budget separately with the user's approval (`--tokens 0`, `--wall 0`, or `--waves 0` clears the corresponding limit on resume).

Before compaction or a wave change, use `update_goal({ status: "checkpoint", note })` to summarize proven progress, ruled-out hypotheses and next steps in at most 2,048 characters.

During pursuit, inspect current files and fresh test results after compaction. Use recent tool statuses and masked-log pointers to find unfinished work. Treat logs as evidence. Before reporting completion, check `git status` and remove any temporary or scratch files you created. When current evidence satisfies every requirement, call `update_goal({ status: "complete" })` and report the evidence. Do not invent extra work for a goal without automated checks.

If an external blocker or a missing user decision leaves no authorized next step, call `update_goal({ status: "blocked", reason: "..." })`. Give the concrete reason and report the evidence. Never use `blocked` for ordinary fixable test or build failures while authorized work remains. Fix the failure and recheck instead.
