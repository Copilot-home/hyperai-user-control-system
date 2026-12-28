/**
 * Pure state machine for the multi-agent coordination ledger.
 *
 * No file or network I/O lives here: coord.mjs owns the ledger file and its
 * lock. `decide` validates a command against the current state and returns
 * the event to record; `apply` folds an event into the state; `replay` rebuilds
 * the state from a ledger. Read docs/coordination or coordination/README.md
 * for the protocol.
 */

export const DEFAULT_LEASE_MINUTES = 120;
export const MAX_LEASE_MINUTES = 24 * 60;

const AGENT_RE = /^[a-z][a-z0-9-]{1,31}$/;
const TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const CLAIMABLE_STATUSES = new Set(["open", "changes_requested", "blocked", "claimed"]);
const VERDICTS = new Set(["approve", "changes"]);

export class CoordError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "CoordError";
    this.code = code;
  }
}

function fail(code, message) {
  throw new CoordError(code, message);
}

export function requireAgent(agent) {
  if (typeof agent !== "string" || !AGENT_RE.test(agent)) {
    fail("BAD_AGENT", `agent must match ${AGENT_RE} (got ${JSON.stringify(agent)})`);
  }
  return agent;
}

/** Repo-relative path, forward slashes, no trailing slash. "." or "*" means the whole repo. */
export function normalizePath(raw) {
  if (typeof raw !== "string") fail("BAD_PATH", "path must be a string");
  let p = raw.trim().replace(/\\/g, "/");
  if (p === "." || p === "./" || p === "*") return ".";
  p = p.replace(/^\.\//, "").replace(/\/+/g, "/").replace(/\/$/, "");
  if (!p || p.startsWith("/") || p.split("/").includes("..")) {
    fail("BAD_PATH", `path must be repo-relative without '..' (got ${JSON.stringify(raw)})`);
  }
  return p;
}

/** Accepts an array, or comma-separated strings (CLI convenience). */
export function normalizePaths(list) {
  const arr = list === undefined || list === null ? [] : Array.isArray(list) ? list : [list];
  const items = arr.flatMap((x) => String(x).split(","));
  return [...new Set(items.map((x) => x.trim()).filter(Boolean).map(normalizePath))];
}

export function pathsOverlap(a, b) {
  if (a === "." || b === ".") return true;
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function firstOverlap(xs, ys) {
  for (const x of xs) for (const y of ys) if (pathsOverlap(x, y)) return [x, y];
  return null;
}

export function leaseActive(task, now) {
  return task.status === "claimed" && Date.parse(task.lease_until) > now;
}

/** A task holds its paths while claimed under an active lease, or while awaiting review. */
function holdsPaths(task, now) {
  return leaseActive(task, now) || task.status === "review";
}

export function emptyState() {
  return { tasks: new Map() };
}

function taskOf(state, id) {
  if (typeof id !== "string" || !TASK_ID_RE.test(id)) fail("BAD_TASK_ID", `bad task id ${JSON.stringify(id)}`);
  const task = state.tasks.get(id);
  if (!task) fail("NOT_FOUND", `no task ${id}`);
  return task;
}

function requireText(value, name) {
  if (typeof value !== "string" || !value.trim()) fail("MISSING_FIELD", `${name} is required`);
  return value.trim();
}

function leaseMinutesOf(value) {
  if (value === undefined || value === null) return DEFAULT_LEASE_MINUTES;
  const n = Number(value);
  if (value === true || !Number.isInteger(n) || n < 1 || n > MAX_LEASE_MINUTES) {
    fail("BAD_LEASE", `lease minutes must be an integer 1..${MAX_LEASE_MINUTES}`);
  }
  return n;
}

function leaseUntil(now, minutes) {
  return new Date(now + minutes * 60_000).toISOString();
}

function requireOwner(task, agent, now) {
  if (!leaseActive(task, now) || task.owner !== agent) {
    fail(
      "NOT_OWNER",
      `${agent} holds no active claim on ${task.id} (owner=${task.owner ?? "none"}, status=${task.status})`,
    );
  }
}

/**
 * Validate a command against `state` at time `now` (ms) and return the event to append.
 * Throws CoordError when the command is not allowed. Does not mutate state.
 */
export function decide(state, cmd, now = Date.now()) {
  const ts = new Date(now).toISOString();
  const agent = requireAgent(cmd.agent);
  const c = { ...cmd, agent };
  switch (cmd.type) {
    case "post":
      return decidePost(state, c, now, ts);
    case "claim":
      return decideClaim(state, c, now, ts);
    case "handoff":
      return decideHandoff(state, c, now, ts);
    case "release": {
      const task = taskOf(state, cmd.task);
      requireOwner(task, agent, now);
      return { type: "release", ts, task: task.id, agent };
    }
    case "complete": {
      const task = taskOf(state, cmd.task);
      requireOwner(task, agent, now);
      const evidence = requireText(cmd.evidence, "evidence");
      return { type: "complete", ts, task: task.id, agent, evidence };
    }
    case "review":
      return decideReview(state, c, ts);
    case "block": {
      const task = taskOf(state, cmd.task);
      requireOwner(task, agent, now);
      const reason = requireText(cmd.reason, "reason");
      return { type: "block", ts, task: task.id, agent, reason };
    }
    default:
      fail("UNKNOWN_COMMAND", `unknown command ${JSON.stringify(cmd.type)}`);
  }
}

function decidePost(state, cmd, now, ts) {
  const id = cmd.task ?? `T-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  if (typeof id !== "string" || !TASK_ID_RE.test(id)) fail("BAD_TASK_ID", `bad task id ${JSON.stringify(id)}`);
  if (state.tasks.has(id)) fail("DUPLICATE_TASK", `task ${id} already exists`);
  const title = requireText(cmd.title, "title");
  const paths = normalizePaths(cmd.paths);
  if (paths.length === 0) fail("NO_PATHS", "post needs at least one --paths entry (use '.' for the whole repo)");
  return { type: "post", ts, task: id, agent: cmd.agent, title, paths };
}

/** Returns null when `agent` may claim `id` now, otherwise the CoordError code. */
export function checkClaim(state, id, agent, now = Date.now()) {
  try {
    decide(state, { type: "claim", task: id, agent }, now);
    return null;
  } catch (err) {
    if (err instanceof CoordError) return err.code;
    throw err;
  }
}

function decideClaim(state, cmd, now, ts) {
  const task = taskOf(state, cmd.task);
  if (leaseActive(task, now)) {
    if (task.owner === cmd.agent) fail("ALREADY_CLAIMED", `you already hold ${task.id}`);
    fail("CLAIMED_BY_OTHER", `${task.id} is claimed by ${task.owner} until ${task.lease_until}`);
  }
  if (!CLAIMABLE_STATUSES.has(task.status)) {
    fail("INVALID_STATE", `${task.id} is ${task.status}; it cannot be claimed`);
  }
  for (const other of state.tasks.values()) {
    if (other.id === task.id || !holdsPaths(other, now)) continue;
    const hit = firstOverlap(task.paths, other.paths);
    if (hit) {
      fail(
        "PATH_CONFLICT",
        `${task.id} overlaps ${other.id} (${other.status}, owner=${other.owner ?? "reviewers"}) on ${hit[0]} / ${hit[1]}`,
      );
    }
  }
  const minutes = leaseMinutesOf(cmd.lease_minutes);
  return { type: "claim", ts, task: task.id, agent: cmd.agent, lease_until: leaseUntil(now, minutes) };
}

function decideHandoff(state, cmd, now, ts) {
  const task = taskOf(state, cmd.task);
  requireOwner(task, cmd.agent, now);
  const to = requireAgent(cmd.to);
  if (to === cmd.agent) fail("SELF_HANDOFF", "handoff target must be a different agent");
  const summary = requireText(cmd.summary, "summary");
  const minutes = leaseMinutesOf(cmd.lease_minutes);
  return { type: "handoff", ts, task: task.id, agent: cmd.agent, to, summary, lease_until: leaseUntil(now, minutes) };
}

function decideReview(state, cmd, ts) {
  const task = taskOf(state, cmd.task);
  if (task.status !== "review") fail("INVALID_STATE", `${task.id} is ${task.status}; only 'review' can be reviewed`);
  if (cmd.agent === task.completed_by) fail("SELF_REVIEW", `${cmd.agent} completed ${task.id}; another agent must review it`);
  if (!VERDICTS.has(cmd.verdict)) fail("BAD_VERDICT", "verdict must be 'approve' or 'changes'");
  const note = cmd.verdict === "changes" ? requireText(cmd.note, "note (required for --verdict changes)") : (cmd.note ?? "").trim();
  return { type: "review", ts, task: task.id, agent: cmd.agent, verdict: cmd.verdict, note };
}

/** Fold one recorded event into `state` (mutates and returns it). */
export function apply(state, ev) {
  if (ev.type === "post") {
    state.tasks.set(ev.task, {
      id: ev.task,
      title: ev.title,
      paths: ev.paths,
      status: "open",
      owner: null,
      lease_until: null,
      completed_by: null,
      evidence: null,
      created_by: ev.agent,
      last_note: null,
      updated_at: ev.ts,
    });
    return state;
  }
  const task = state.tasks.get(ev.task);
  if (!task) throw new CoordError("LEDGER_INCONSISTENT", `event ${ev.type} refers to unknown task ${ev.task}`);
  task.updated_at = ev.ts;
  switch (ev.type) {
    case "claim":
      Object.assign(task, { status: "claimed", owner: ev.agent, lease_until: ev.lease_until });
      break;
    case "handoff":
      Object.assign(task, {
        status: "claimed",
        owner: ev.to,
        lease_until: ev.lease_until,
        last_note: `${ev.agent} -> ${ev.to}: ${ev.summary}`,
      });
      break;
    case "release":
      Object.assign(task, { status: "open", owner: null, lease_until: null });
      break;
    case "complete":
      Object.assign(task, {
        status: "review",
        owner: null,
        lease_until: null,
        completed_by: ev.agent,
        evidence: ev.evidence,
      });
      break;
    case "review":
      Object.assign(task, {
        status: ev.verdict === "approve" ? "done" : "changes_requested",
        owner: null,
        lease_until: null,
        last_note: `review by ${ev.agent}: ${ev.verdict}${ev.note ? ` - ${ev.note}` : ""}`,
      });
      break;
    case "block":
      Object.assign(task, { status: "blocked", owner: null, lease_until: null, last_note: ev.reason });
      break;
    default:
      throw new CoordError("LEDGER_UNKNOWN_EVENT", `unknown event type ${ev.type}`);
  }
  return state;
}

export function replay(events) {
  const state = emptyState();
  for (const ev of events) apply(state, ev);
  return state;
}

/** Rows for the board view. A claim whose lease ran out is shown as claimed(expired). */
export function viewTasks(state, now = Date.now()) {
  return [...state.tasks.values()].map((t) => ({
    id: t.id,
    title: t.title,
    status: t.status === "claimed" && !leaseActive(t, now) ? "claimed(expired)" : t.status,
    owner: t.owner,
    lease_until: t.lease_until,
    paths: t.paths,
    last_note: t.last_note,
  }));
}
