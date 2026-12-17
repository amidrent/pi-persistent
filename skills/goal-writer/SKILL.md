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

During pursuit, inspect current files and fresh test results after compaction. Treat logs as evidence. Call `update_goal` with status `complete` only after reviewing every requirement. On a failed check, resolve the underlying failure before trying again. Report the remaining blocker and evidence if no authorized next step exists.
