import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import {
  CoordError,
  apply,
  checkClaim,
  decide,
  emptyState,
  normalizePath,
  pathsOverlap,
  replay,
} from "./coord-core.mjs";

const T0 = Date.parse("2026-01-01T00:00:00Z");
const MIN = 60_000;

function run(state, cmd, now) {
  const ev = decide(state, cmd, now);
  apply(state, ev);
  return ev;
}

function expectCode(fn, code) {
  assert.throws(fn, (err) => err instanceof CoordError && err.code === code, `expected ${code}`);
}

function post(state, task, paths, now = T0) {
  return run(state, { type: "post", agent: "human", task, title: `task ${task}`, paths }, now);
}

test("normalizePath: canonical repo-relative paths, whole-repo markers, rejects escapes", () => {
  assert.equal(normalizePath("./backend//agent-runtime/"), "backend/agent-runtime");
  assert.equal(normalizePath("backend\\x.js"), "backend/x.js");
  assert.equal(normalizePath("."), ".");
  assert.equal(normalizePath("*"), ".");
  expectCode(() => normalizePath("../etc/passwd"), "BAD_PATH");
  expectCode(() => normalizePath("/abs/path"), "BAD_PATH");
  expectCode(() => normalizePath("   "), "BAD_PATH");
});

test("pathsOverlap respects directory boundaries", () => {
  assert.equal(pathsOverlap("backend/services", "backend/services/x.js"), true);
  assert.equal(pathsOverlap("backend/service", "backend/services"), false);
  assert.equal(pathsOverlap("src", "backend"), false);
  assert.equal(pathsOverlap(".", "anything/at/all"), true);
});

test("post creates an open task and rejects bad or duplicate input", () => {
  const s = emptyState();
  post(s, "T-1", ["backend/x"]);
  assert.equal(s.tasks.get("T-1").status, "open");
  expectCode(() => post(s, "T-1", ["src"]), "DUPLICATE_TASK");
  expectCode(() => decide(s, { type: "post", agent: "human", task: "T-2", title: "t", paths: [] }, T0), "NO_PATHS");
  expectCode(() => decide(s, { type: "post", agent: "human", task: "T-3", title: " ", paths: ["a"] }, T0), "MISSING_FIELD");
  expectCode(() => decide(s, { type: "post", agent: "Claude!", task: "T-4", title: "t", paths: ["a"] }, T0), "BAD_AGENT");
});

test("claim takes a lease; another agent is refused until it expires", () => {
  const s = emptyState();
  post(s, "T-1", ["src/a"]);
  run(s, { type: "claim", agent: "claude", task: "T-1", lease_minutes: "10" }, T0);
  expectCode(() => decide(s, { type: "claim", agent: "codex", task: "T-1" }, T0 + MIN), "CLAIMED_BY_OTHER");
  expectCode(() => decide(s, { type: "claim", agent: "claude", task: "T-1" }, T0 + MIN), "ALREADY_CLAIMED");
  assert.equal(checkClaim(s, "T-1", "codex", T0 + 11 * MIN), null);
  run(s, { type: "claim", agent: "codex", task: "T-1" }, T0 + 11 * MIN);
  assert.equal(s.tasks.get("T-1").owner, "codex");
});

test("path leases block overlapping claims but allow sibling prefixes and disjoint paths", () => {
  const s = emptyState();
  post(s, "T-A", ["backend/services"]);
  post(s, "T-B", ["backend/services/x.js"]);
  post(s, "T-C", ["backend/service"]);
  post(s, "T-D", ["src"]);
  run(s, { type: "claim", agent: "claude", task: "T-A" }, T0);
  expectCode(() => decide(s, { type: "claim", agent: "codex", task: "T-B" }, T0), "PATH_CONFLICT");
  run(s, { type: "claim", agent: "codex", task: "T-C" }, T0);
  run(s, { type: "claim", agent: "gpt", task: "T-D" }, T0);
});

test("full lifecycle: claim, handoff, complete, self-review refused, independent approve", () => {
  const s = emptyState();
  post(s, "T-1", ["backend/agent-runtime"]);
  run(s, { type: "claim", agent: "claude", task: "T-1" }, T0);
  run(s, { type: "handoff", agent: "claude", task: "T-1", to: "codex", summary: "parser done, tests next" }, T0 + MIN);
  expectCode(() => decide(s, { type: "complete", agent: "claude", task: "T-1", evidence: "x" }, T0 + 2 * MIN), "NOT_OWNER");
  run(s, { type: "complete", agent: "codex", task: "T-1", evidence: "npm run test:agent-runtime -> 12 pass" }, T0 + 2 * MIN);
  assert.equal(s.tasks.get("T-1").status, "review");
  expectCode(() => decide(s, { type: "review", agent: "codex", task: "T-1", verdict: "approve" }, T0 + 3 * MIN), "SELF_REVIEW");
  run(s, { type: "review", agent: "gpt", task: "T-1", verdict: "approve" }, T0 + 3 * MIN);
  assert.equal(s.tasks.get("T-1").status, "done");
  assert.equal(s.tasks.get("T-1").owner, null);
});

test("review holds paths until decided; approve releases them", () => {
  const s = emptyState();
  post(s, "T-1", ["src/a"]);
  post(s, "T-2", ["src/a"]);
  run(s, { type: "claim", agent: "claude", task: "T-1" }, T0);
  run(s, { type: "complete", agent: "claude", task: "T-1", evidence: "tsc ok" }, T0 + MIN);
  expectCode(() => decide(s, { type: "claim", agent: "codex", task: "T-2" }, T0 + 2 * MIN), "PATH_CONFLICT");
  run(s, { type: "review", agent: "codex", task: "T-1", verdict: "approve" }, T0 + 2 * MIN);
  run(s, { type: "claim", agent: "codex", task: "T-2" }, T0 + 3 * MIN);
});

test("changes verdict sends the task back and it can be claimed again", () => {
  const s = emptyState();
  post(s, "T-1", ["src/a"]);
  run(s, { type: "claim", agent: "claude", task: "T-1" }, T0);
  run(s, { type: "complete", agent: "claude", task: "T-1", evidence: "unit ok" }, T0 + MIN);
  expectCode(() => decide(s, { type: "review", agent: "gpt", task: "T-1", verdict: "changes" }, T0 + MIN), "MISSING_FIELD");
  run(s, { type: "review", agent: "gpt", task: "T-1", verdict: "changes", note: "missing edge case" }, T0 + MIN);
  assert.equal(s.tasks.get("T-1").status, "changes_requested");
  assert.match(s.tasks.get("T-1").last_note, /missing edge case/);
  run(s, { type: "claim", agent: "codex", task: "T-1" }, T0 + 2 * MIN);
});

test("block releases the claim and its paths", () => {
  const s = emptyState();
  post(s, "T-1", ["src/a"]);
  post(s, "T-2", ["src/a"]);
  run(s, { type: "claim", agent: "claude", task: "T-1" }, T0);
  expectCode(() => decide(s, { type: "block", agent: "codex", task: "T-1", reason: "x" }, T0), "NOT_OWNER");
  run(s, { type: "block", agent: "claude", task: "T-1", reason: "waiting for API key" }, T0 + MIN);
  assert.equal(s.tasks.get("T-1").status, "blocked");
  run(s, { type: "claim", agent: "codex", task: "T-2" }, T0 + MIN);
});

test("release returns a task to open; invalid transitions are refused", () => {
  const s = emptyState();
  post(s, "T-1", ["src/a"]);
  run(s, { type: "claim", agent: "claude", task: "T-1" }, T0);
  run(s, { type: "release", agent: "claude", task: "T-1" }, T0 + MIN);
  assert.equal(s.tasks.get("T-1").status, "open");
  run(s, { type: "claim", agent: "codex", task: "T-1" }, T0 + 2 * MIN);
  run(s, { type: "complete", agent: "codex", task: "T-1", evidence: "ok" }, T0 + 3 * MIN);
  expectCode(() => decide(s, { type: "claim", agent: "gpt", task: "T-1" }, T0 + 3 * MIN), "INVALID_STATE");
  expectCode(() => decide(s, { type: "handoff", agent: "codex", task: "T-1", to: "gpt", summary: "x" }, T0 + 3 * MIN), "NOT_OWNER");
});

test("handoff rules: no self-handoff, summary required, unknown task refused", () => {
  const s = emptyState();
  post(s, "T-1", ["src/a"]);
  run(s, { type: "claim", agent: "claude", task: "T-1" }, T0);
  expectCode(() => decide(s, { type: "handoff", agent: "claude", task: "T-1", to: "claude", summary: "x" }, T0), "SELF_HANDOFF");
  expectCode(() => decide(s, { type: "handoff", agent: "claude", task: "T-1", to: "codex", summary: "" }, T0), "MISSING_FIELD");
  expectCode(() => decide(s, { type: "claim", agent: "codex", task: "T-404" }, T0), "NOT_FOUND");
});

test("complete requires evidence; lease minutes are bounded", () => {
  const s = emptyState();
  post(s, "T-1", ["src/a"]);
  run(s, { type: "claim", agent: "claude", task: "T-1" }, T0);
  expectCode(() => decide(s, { type: "complete", agent: "claude", task: "T-1", evidence: "  " }, T0), "MISSING_FIELD");
  post(s, "T-2", ["src/b"]);
  expectCode(() => decide(s, { type: "claim", agent: "codex", task: "T-2", lease_minutes: "0" }, T0), "BAD_LEASE");
  expectCode(() => decide(s, { type: "claim", agent: "codex", task: "T-2", lease_minutes: "99999" }, T0), "BAD_LEASE");
});

test("replay of recorded events reproduces the same state", () => {
  const events = [];
  const s = emptyState();
  const step = (cmd, now) => events.push(run(s, cmd, now));
  step({ type: "post", agent: "human", task: "T-1", title: "t", paths: ["a"] }, T0);
  step({ type: "claim", agent: "claude", task: "T-1" }, T0 + MIN);
  step({ type: "complete", agent: "claude", task: "T-1", evidence: "ok" }, T0 + 2 * MIN);
  const rebuilt = replay(JSON.parse(JSON.stringify(events)));
  assert.deepEqual([...rebuilt.tasks.entries()], [...s.tasks.entries()]);
});

const execFileP = promisify(execFile);
const CLI = fileURLToPath(new URL("./coord.mjs", import.meta.url));

test("CLI: parallel claims on one task — exactly one wins and the ledger stays well-formed", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "coord-test-"));
  try {
    const env = { ...process.env, COORD_DIR: dir };
    await execFileP(process.execPath, [CLI, "post", "--task", "T-race", "--title", "race", "--paths", "src/x", "--agent", "human"], { env });
    const agents = ["claude", "codex", "gpt", "copilot", "gemini", "reviewer"];
    const results = await Promise.allSettled(
      agents.map((a) => execFileP(process.execPath, [CLI, "claim", "T-race", "--agent", a], { env })),
    );
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    const lines = fs.readFileSync(path.join(dir, "ledger.jsonl"), "utf8").trim().split("\n");
    const events = lines.map((l) => JSON.parse(l));
    assert.equal(events.length, 2);
    assert.equal(events.filter((e) => e.type === "claim").length, 1);
    assert.equal(fs.existsSync(path.join(dir, ".lock")), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI: status --json reflects the ledger and errors exit with code 2", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "coord-test-"));
  try {
    const env = { ...process.env, COORD_DIR: dir, COORD_AGENT: "claude" };
    await execFileP(process.execPath, [CLI, "post", "--task", "T-9", "--title", "nine", "--paths", "docs"], { env });
    const { stdout } = await execFileP(process.execPath, [CLI, "status", "--json"], { env });
    const rows = JSON.parse(stdout);
    assert.equal(rows[0].id, "T-9");
    assert.equal(rows[0].status, "open");
    const failed = await execFileP(process.execPath, [CLI, "complete", "T-9", "--evidence", "x"], { env: { ...env, COORD_AGENT: "" } })
      .then(() => null, (err) => err);
    assert.equal(failed.code, 2);
    assert.match(failed.stderr, /NO_AGENT/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
