#!/usr/bin/env node
/**
 * Coordination CLI for every AI system working on this machine or repo
 * (Claude, Codex, GPT, Copilot, humans). Zero dependencies.
 *
 * The ledger is coordination/ledger.jsonl (override the directory with COORD_DIR,
 * e.g. a folder shared by all local tools). Writes take a lock file so two
 * processes never append decisions against the same stale state.
 *
 *   node scripts/coord/coord.mjs help
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CoordError,
  checkClaim,
  decide,
  replay,
  viewTasks,
} from "./coord-core.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(here, "..", "..");
const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 10_000;

const USAGE = `coord — shared task ledger for AI agents and humans

Usage: node scripts/coord/coord.mjs <command> [args] [--agent <name>]
       (set COORD_AGENT=<name> to omit --agent)

Commands:
  post    --title "..." --paths a/b,c [--task ID]    create a task (paths lock what it may touch)
  claim   <ID> [--lease-minutes N]                   take the task and its paths (lease, default 120)
  handoff <ID> --to <agent> --summary "..."          pass an active claim to another agent
  release <ID>                                       give the claim back to the open pool
  block   <ID> --reason "..."                        stop; releases the claim and paths
  complete <ID> --evidence "cmd -> result"           finish; moves the task to review
  review  <ID> --verdict approve|changes [--note]    independent review (not the completer)
  status  [--json]                                   board of all tasks
  next    [--json]                                   tasks this agent may claim right now
  log     [ID]                                       event history
  help                                               this text

Environment: COORD_DIR (ledger folder), COORD_AGENT (default agent name).`;

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function coordDir() {
  return process.env.COORD_DIR ? path.resolve(process.env.COORD_DIR) : path.join(REPO_ROOT, "coordination");
}

export function withLock(dir, fn) {
  fs.mkdirSync(dir, { recursive: true });
  const lock = path.join(dir, ".lock");
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      const fd = fs.openSync(lock, "wx");
      fs.writeSync(fd, `${process.pid} ${new Date().toISOString()}\n`);
      fs.closeSync(fd);
      break;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) {
          fs.unlinkSync(lock);
          continue;
        }
      } catch {
        continue; // lock vanished between checks; retry immediately
      }
      if (Date.now() > deadline) throw new CoordError("LOCK_TIMEOUT", `could not lock ${lock}`);
      sleep(25);
    }
  }
  try {
    return fn();
  } finally {
    try {
      fs.unlinkSync(lock);
    } catch {
      // already removed by a stale-lock sweep
    }
  }
}

function ledgerPath(dir) {
  return path.join(dir, "ledger.jsonl");
}

/** Parses the ledger. A trailing line without a newline is a write in progress and is ignored. */
export function parseLedger(raw) {
  const lines = raw.split("\n");
  if (!raw.endsWith("\n")) lines.pop();
  return lines
    .filter((l) => l.trim())
    .map((line, i) => {
      try {
        return JSON.parse(line);
      } catch {
        throw new CoordError("LEDGER_CORRUPT", `ledger line ${i + 1} is not JSON`);
      }
    });
}

export function readEvents(dir) {
  const file = ledgerPath(dir);
  if (!fs.existsSync(file)) return [];
  return parseLedger(fs.readFileSync(file, "utf8"));
}

/** Validate `cmd` against the ledger under lock and append the resulting event. */
export function transact(dir, cmd, now = Date.now()) {
  return withLock(dir, () => {
    const file = ledgerPath(dir);
    const raw = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    const state = replay(parseLedger(raw));
    const event = decide(state, cmd, now);
    const prefix = raw && !raw.endsWith("\n") ? "\n" : "";
    fs.appendFileSync(file, `${prefix}${JSON.stringify(event)}\n`);
    return event;
  });
}

export function parseArgs(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) {
      flags[key] = true;
    } else {
      flags[key] = next;
      i++;
    }
  }
  return { flags, positional };
}

const str = (v) => (typeof v === "string" ? v : undefined);

export function buildCommand(name, positional, flags, agent) {
  const task = positional[0] ?? str(flags.task);
  switch (name) {
    case "post":
      return { type: "post", agent, task: str(flags.task), title: str(flags.title), paths: str(flags.paths) };
    case "claim":
      return { type: "claim", agent, task, lease_minutes: str(flags["lease-minutes"]) };
    case "handoff":
      return {
        type: "handoff",
        agent,
        task,
        to: str(flags.to),
        summary: str(flags.summary),
        lease_minutes: str(flags["lease-minutes"]),
      };
    case "release":
      return { type: "release", agent, task };
    case "block":
      return { type: "block", agent, task, reason: str(flags.reason) };
    case "complete":
      return { type: "complete", agent, task, evidence: str(flags.evidence) };
    case "review":
      return { type: "review", agent, task, verdict: str(flags.verdict), note: str(flags.note) };
    default:
      return null;
  }
}

const COMMANDS_NEEDING_AGENT = new Set(["post", "claim", "handoff", "release", "block", "complete", "review", "next"]);

function printTable(rows) {
  if (rows.length === 0) {
    console.log("(no tasks)");
    return;
  }
  const cols = ["id", "status", "owner", "lease_until", "paths", "title"];
  const cell = (r, c) => {
    if (c === "paths") return r.paths.join(",");
    return r[c] ?? "-";
  };
  const widths = cols.map((c) => Math.max(c.length, ...rows.map((r) => String(cell(r, c)).length)));
  const line = (vals) => vals.map((v, i) => String(v).padEnd(widths[i])).join("  ").trimEnd();
  console.log(line(cols.map((c) => c.toUpperCase())));
  for (const r of rows) console.log(line(cols.map((c) => cell(r, c))));
}

export function main(argv, { now = Date.now(), out = console.log } = {}) {
  const [name, ...rest] = argv;
  const { flags, positional } = parseArgs(rest);
  if (!name || name === "help" || flags.help) {
    out(USAGE);
    return 0;
  }
  const dir = coordDir();
  const agent = str(flags.agent) ?? process.env.COORD_AGENT;

  if (name === "status" || name === "next" || name === "log") {
    const state = replay(readEvents(dir));
    if (name === "status") {
      const rows = viewTasks(state, now);
      if (flags.json) out(JSON.stringify(rows, null, 2));
      else printTable(rows);
      return 0;
    }
    if (name === "next") {
      if (!agent) throw new CoordError("NO_AGENT", "pass --agent or set COORD_AGENT");
      const rows = viewTasks(state, now).filter((r) => checkClaim(state, r.id, agent, now) === null);
      if (flags.json) out(JSON.stringify(rows, null, 2));
      else printTable(rows);
      return 0;
    }
    const filter = positional[0] ?? str(flags.task);
    const events = readEvents(dir).filter((e) => !filter || e.task === filter);
    for (const e of events) {
      const detail = Object.entries(e)
        .filter(([k]) => !["ts", "type", "task", "agent"].includes(k))
        .map(([k, v]) => `${k}=${Array.isArray(v) ? v.join(",") : v}`)
        .join(" ");
      out(`${e.ts} ${e.task} ${e.type} by=${e.agent}${detail ? ` ${detail}` : ""}`);
    }
    return 0;
  }

  const cmd = buildCommand(name, positional, flags, agent);
  if (!cmd) throw new CoordError("UNKNOWN_COMMAND", `unknown command ${name} (try: help)`);
  if (COMMANDS_NEEDING_AGENT.has(name) && !agent) throw new CoordError("NO_AGENT", "pass --agent or set COORD_AGENT");
  const event = transact(dir, cmd, now);
  const extra = event.lease_until ? ` lease_until=${event.lease_until}` : "";
  out(`${event.type} ${event.task} by ${event.agent}${extra}`);
  return 0;
}

const isEntry = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    if (err instanceof CoordError) {
      console.error(`coord: [${err.code}] ${err.message}`);
      process.exitCode = 2;
    } else {
      throw err;
    }
  }
}
