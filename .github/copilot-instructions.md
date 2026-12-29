# Copilot instructions

This repository is worked on by several AI agents at once. Follow the coordination protocol in `AGENTS.md` (full protocol: `coordination/README.md`).

Summary for Copilot:

- Before you change files, run `node scripts/coord/coord.mjs status` and claim a task with `node scripts/coord/coord.mjs claim <TASK_ID> --agent copilot`. Do not edit paths claimed by another agent.
- Create a task first if none fits: `node scripts/coord/coord.mjs post --title "..." --paths <paths>`.
- When done, run `node scripts/coord/coord.mjs complete <TASK_ID> --evidence "<command> -> <result>"`.
- Do not review or approve work that you completed yourself. Another agent or a human reviews it with `review`.
- Never edit `coordination/ledger.jsonl` directly.
