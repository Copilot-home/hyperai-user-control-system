# Agent instructions

These instructions apply to every AI agent working in this repository (Codex, Claude, GPT-based tools, Copilot, others). Existing rules in `README.md` and `backend/README.md` still apply.

## Multi-agent coordination (required for any change)

Several agents may work here at the same time. Use the shared ledger so that agents do not edit the same files and every change gets an independent review. Full protocol: `coordination/README.md`.

Before editing:

1. `node scripts/coord/coord.mjs status` — see what is claimed and by whom.
2. Find or create your task:
   - `node scripts/coord/coord.mjs post --title "<what>" --paths <dir/or/file,...>` (use `.` only for whole-repo work)
   - Or pick one from `node scripts/coord/coord.mjs next --agent <you>`.
3. `node scripts/coord/coord.mjs claim <TASK_ID> --agent <you>`. If it fails with `PATH_CONFLICT` or `CLAIMED_BY_OTHER`, do not edit those paths. Pick other work or ask the user.

Set `COORD_AGENT=<your-name>` once (for example `codex`, `claude`, `gpt`, `copilot`) so you can omit `--agent`. Names are lowercase letters, digits and hyphens.

While working, stay inside the paths of your claim. If you need a file outside them, `block` the task with a reason or post a new one.

When finished:

1. Verify your change and record the exact command and result.
2. `node scripts/coord/coord.mjs complete <TASK_ID> --evidence "<command> -> <result>"`.
3. Another agent or a human must review it: `review <TASK_ID> --verdict approve|changes --note "..."`. You must not review your own completed task (`SELF_REVIEW`).

Handoff to another agent: `handoff <TASK_ID> --to <agent> --summary "<state, what is left>"`.

Never edit `coordination/ledger.jsonl` by hand. Only the CLI appends to it.

## Working rules

- Run `npm run test:coord` after changing anything under `scripts/coord/`.
- Do not commit secrets, `.env` files, or `.lock` files.
- Do not add model names or tool names to commit messages, PR titles, or PR bodies unless the user asks.
