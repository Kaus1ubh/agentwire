// Offline tests: fake homes for every agent, and no agent CLI is ever called.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "agentwire.js");
let home;

function relay(args, input, extraEnv = {}) {
  const env = { ...process.env, AGENTWIRE_HOME: home, PATH: "", LOCALAPPDATA: home, ...extraEnv };
  delete env.CLAUDE_CODE_SESSION_ID;
  delete env.CODEX_THREAD_ID;
  return spawnSync(process.execPath, [BIN, ...args], { env, encoding: "utf8", input });
}

// for tests that serve something agentwire connects to, which spawnSync would block
function relayAsync(args) {
  const env = { ...process.env, AGENTWIRE_HOME: home, PATH: "", LOCALAPPDATA: home };
  delete env.CLAUDE_CODE_SESSION_ID;
  delete env.CODEX_THREAD_ID;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], { env });
    let stdout = "", stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

const hook = (agent, event, payload) => JSON.parse(relay(["hook", agent, event], JSON.stringify(payload)).stdout);

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function agyDb(file, rows) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec("create table conversation_summaries (conversation_id, preview, last_modified_time, status, workspace_uris)");
  const insert = db.prepare("insert into conversation_summaries values (?, ?, ?, ?, ?)");
  for (const r of rows) insert.run(...r);
  db.close();
}

before(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "agentwire-"));
  const lines = (...objs) => objs.map((o) => JSON.stringify(o)).join("\n") + "\n";

  const claude = path.join(home, ".claude", "projects", "A--work");
  write(path.join(claude, "c-idle.jsonl"), lines(
    { type: "user", cwd: "A:\\work", entrypoint: "claude-desktop" },
    { type: "custom-title", customTitle: "old title" },
    { type: "custom-title", customTitle: "Idle session" }));
  const past = new Date(Date.now() - 3600_000);
  fs.utimesSync(path.join(claude, "c-idle.jsonl"), past, past);
  write(path.join(claude, "c-cli.jsonl"), lines({ type: "user", cwd: "A:\\work", entrypoint: "cli" }));
  fs.utimesSync(path.join(claude, "c-cli.jsonl"), past, past);
  write(path.join(claude, "c-busy.jsonl"), lines({ type: "user", cwd: "A:\\work" }));
  // a large transcript: the title near the end must still be found
  write(path.join(claude, "c-big.jsonl"), lines({ type: "user", cwd: "A:\\work" }) +
    lines(...Array.from({ length: 4000 }, (_, i) => ({ type: "assistant", pad: "x".repeat(200), i }))) +
    lines({ type: "custom-title", customTitle: "Big session" }));

  const codex = path.join(home, ".codex");
  write(path.join(codex, "session_index.jsonl"), lines(
    { id: "x-desk", thread_name: "Greeting", updated_at: "2026-10-22T10:36:43Z" },
    { id: "x-cli", thread_name: "Greeting", updated_at: "2026-10-22T10:37:00Z" },
    { id: "x-desk", thread_name: "Renamed", updated_at: "2026-10-22T11:00:00Z" }));
  for (const [id, origin] of [["x-desk", "Codex Desktop"], ["x-cli", "codex-tui"]])
    write(path.join(codex, "sessions", "2026", "10", "22", `rollout-2026-10-22T16-00-00-${id}.jsonl`),
      lines({ payload: { originator: origin, cwd: "A:\\work" } }));

  const g = path.join(home, ".gemini");
  const both = ["a-cli", "cli chat", "2026-10-24 10:48:00.0+00:00", "CASCADE_RUN_STATUS_IDLE", ""];
  const app = ["a-app", "app chat", "2026-09-15 13:42:15.4536982+00:00", "CASCADE_RUN_STATUS_IDLE", ""];
  agyDb(path.join(g, "antigravity", "conversation_summaries.db"), [both, app]);
  agyDb(path.join(g, "antigravity-cli", "conversation_summaries.db"), [both, app]);
  write(path.join(g, "antigravity-cli", "conversations", "a-cli.db"), "");

  fs.mkdirSync(path.join(home, ".cursor", "chats", "ws1", "u-chat"), { recursive: true });
  for (const id of ["u-chat", "u-editor"])
    write(path.join(home, ".cursor", "projects", "empty-window", "agent-transcripts", id, `${id}.jsonl`), "{}\n");
});

after(() => fs.rmSync(home, { recursive: true, force: true }));

// A stand-in `codex`: the node binary under that name. `codex exec ...` then makes node run a
// file called `exec` in the working folder, which plays the agent.
function fakeCodex(workdir, script) {
  const bin = path.join(home, "fakebin");
  const exe = path.join(bin, process.platform === "win32" ? "codex.exe" : "codex");
  if (!fs.existsSync(exe)) {
    fs.mkdirSync(bin, { recursive: true });
    try { fs.linkSync(process.execPath, exe); } catch { fs.copyFileSync(process.execPath, exe); }
  }
  write(path.join(workdir, "exec"), script);
  return bin;
}

const until = async (check, ms) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 100)))
    if (check()) return true;
  return check();
};

test("start --detach returns once the session exists, while its turn keeps running", async () => {
  const work = fs.mkdtempSync(path.join(home, "work-"));
  const bin = fakeCodex(work, `
    const fs = require("fs"), path = require("path");
    const dir = path.join(process.env.AGENTWIRE_HOME, ".codex", "sessions", "2026", "12", "09");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "rollout-2026-12-09T10-00-00-x-detached.jsonl"),
      JSON.stringify({ payload: { originator: "codex_exec", cwd: process.cwd() } }) + "\\n");
    console.log("working on it");
    setTimeout(() => fs.writeFileSync("done", JSON.stringify(process.argv.slice(2))), 4000);
  `);
  const t0 = Date.now();
  const r = relay(["start", "codex", "do the thing", "--cwd", work, "--detach", "--name", "RA mocks", "--sandbox", "workspace-write"], undefined, { PATH: bin });
  const took = Date.now() - t0;
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /started codex x-detached/);
  assert.ok(took < 4000, `took ${took} ms`);
  assert.ok(!fs.existsSync(path.join(work, "done")), "returned only after the child finished");
  const log = r.stdout.match(/log:\s+(.+)/)[1].trim();

  // the turn outlives agentwire, and its output lands in the log
  assert.ok(await until(() => fs.existsSync(path.join(work, "done")), 10_000), "the detached child did not finish");
  assert.match(fs.readFileSync(log, "utf8"), /working on it/);
  const args = JSON.parse(fs.readFileSync(path.join(work, "done"), "utf8"));
  assert.deepEqual(args.slice(0, 3), ["--skip-git-repo-check", "--sandbox", "workspace-write"]);
  assert.match(args.at(-1), /do the thing/);
  assert.match(relay(["list", "--agent", "codex"]).stdout, /x-detached .*RA mocks/);
});

test("send --detach returns while the resumed turn runs", async () => {
  const work = fs.mkdtempSync(path.join(home, "work-"));
  write(path.join(home, ".codex", "sessions", "2026", "12", "09", "rollout-2026-12-09T11-00-00-x-resume.jsonl"),
    JSON.stringify({ payload: { originator: "codex_exec", cwd: work } }) + "\n");
  const bin = fakeCodex(work, `
    setTimeout(() => require("fs").writeFileSync("done", JSON.stringify(process.argv.slice(2))), 4000);
  `);
  const t0 = Date.now();
  const r = relay(["send", "codex", "x-resume", "keep going", "--detach"], undefined, { PATH: bin });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(Date.now() - t0 < 4000);
  assert.match(r.stdout, /running: codex x-resume/);
  assert.ok(!fs.existsSync(path.join(work, "done")));
  assert.ok(await until(() => fs.existsSync(path.join(work, "done")), 10_000));
  const args = JSON.parse(fs.readFileSync(path.join(work, "done"), "utf8"));
  assert.deepEqual(args.slice(0, 3), ["--skip-git-repo-check", "resume", "x-resume"]);
  assert.match(args[3], /keep going/);
});

test("Codex titles skip the AGENTS.md, environment and agentwire preambles", () => {
  const user = (text) => JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } });
  write(path.join(home, ".codex", "sessions", "2026", "12", "09", "rollout-2026-12-09T12-00-00-x-agents.jsonl"), [
    JSON.stringify({ payload: { originator: "codex_exec", cwd: "A:\\work" } }),
    user("# AGENTS.md instructions for A:\\Programming\\Projects\\x\n\n<INSTRUCTIONS>\n# Workspace\nrules\n</INSTRUCTIONS>"),
    user("<environment_context>\n  <cwd>A:\\work</cwd>\n</environment_context>"),
    user("[agentwire: from claude 1234abcd; your reply goes back to them]\nBuild the RA mock tests\nmore detail"),
  ].join("\n") + "\n");
  const out = relay(["list", "--agent", "codex", "--limit", "50"]).stdout;
  assert.match(out, /x-agents .*Build the RA mock tests$/m);
  assert.doesNotMatch(out, /AGENTS\.md instructions/);
});

test("list reads every agent", () => {
  const out = relay(["list", "--limit", "50"]).stdout;
  assert.match(out, /Idle session/);           // latest custom title wins
  assert.doesNotMatch(out, /old title/);
  assert.match(out, /Big session/);            // found through the tail read
  assert.match(out, /Renamed/);                // later index line wins
  assert.equal(out.match(/x-desk/g).length, 1);
  assert.match(out, /x-cli .*cli/);
  assert.match(out, /a-cli .*cli /);
  assert.match(out, /a-app .*app /);
  assert.equal(out.match(/a-cli/g).length, 1); // listed in both indexes, shown once
  assert.match(out, /2026-09-15 13:42/);       // seven-digit fractions parse
  assert.match(out, /u-chat .*cli /);
  assert.equal(out.match(/u-chat/g).length, 1);
  assert.match(out, /u-editor .*editor/);
});

test("sessions that cannot take a turn now are queued, with the reason", () => {
  for (const [agent, id, why] of [
    ["claude", "c-busy", /mid-turn/],
    ["claude", "c-idle", /desktop chat/],
    ["agy", "a-app", /app conversation/],
    ["cursor", "u-editor", /editor chat/],
  ]) {
    const r = relay(["send", agent, id, "hi"]);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /will read it at its next step/);
    assert.match(r.stdout, why);
  }
  fs.rmSync(path.join(home, ".agentwire", "inbox"), { recursive: true, force: true });
  assert.match(relay(["send", "claude", "nope", "hi"]).stderr, /no Claude transcript/);
});

test("idle, reachable sessions get a turn now", () => {
  // PATH is empty, so each accepted send stops at the missing executable
  assert.match(relay(["send", "claude", "c-cli", "hi"]).stderr, /`claude` is not on PATH/);
  assert.match(relay(["send", "agy", "a-cli", "hi"]).stderr, /`agy` is not on PATH/);
  assert.match(relay(["send", "cursor", "u-chat", "hi"]).stderr, /`cursor-agent` is not on PATH/);
  assert.match(relay(["send", "codex", "x-desk", "hi"]).stderr, /`codex` is not on PATH/);
});

test("a running Claude session gets the message through its own inbox, as a peer", async () => {
  const pipe = process.platform === "win32" ? `\\\\.\\pipe\\agentwire-test-${process.pid}` : path.join(home, "inbox.sock");
  const received = [];
  const server = net.createServer((s) => {
    let buf = "";
    s.on("data", (d) => (buf += d));
    s.on("end", () => received.push(buf));
  });
  await new Promise((resolve) => server.listen(pipe, resolve));
  const sessions = path.join(home, ".claude", "sessions");
  write(path.join(sessions, `${process.pid}.json`),
    JSON.stringify({ pid: process.pid, sessionId: "c-live", messagingSocketPath: pipe, status: "idle" }));
  write(path.join(sessions, `${process.pid}.${"a".repeat(64)}.key`), JSON.stringify({ peerToken: "b".repeat(32) }));

  const r = await relayAsync(["send", "claude", "c-live", "token L1", "--from", "codex:abc"]);
  server.close();
  fs.rmSync(sessions, { recursive: true, force: true });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /was idle and starts a turn/);
  const [auth, frame] = received[0].trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(auth, { type: "auth", token: "b".repeat(32) }); // the peer token, never a child token
  assert.equal(frame.type, "user");
  assert.match(frame.message.content, /token L1/);
  assert.match(frame.message.content, /to reply: npx agentwire-cli send codex abc/);
});

// A running session that skips permission prompts, in its own project folder, plus a socket that
// records whatever reaches it. `settings` goes into the project's .claude/settings.local.json.
async function heldSession(name, settings) {
  const pipe = process.platform === "win32" ? `\\\\.\\pipe\\agentwire-${name}-${process.pid}` : path.join(home, `${name}.sock`);
  const received = [];
  const server = net.createServer((s) => {
    let buf = "";
    s.on("data", (d) => (buf += d));
    s.on("end", () => received.push(buf));
  });
  await new Promise((resolve) => server.listen(pipe, resolve));
  const cwd = path.join(home, `${name}-proj`);
  fs.mkdirSync(cwd, { recursive: true });
  if (settings) write(path.join(cwd, ".claude", "settings.local.json"), JSON.stringify(settings));
  const sessions = path.join(home, ".claude", "sessions");
  const transcript = path.join(home, ".claude", "projects", `${name}-proj`, `${name}.jsonl`);
  write(path.join(sessions, `${process.pid}.json`),
    JSON.stringify({ pid: process.pid, sessionId: name, messagingSocketPath: pipe, status: "busy", cwd }));
  write(path.join(sessions, `${process.pid}.${"a".repeat(64)}.key`), JSON.stringify({ peerToken: "b".repeat(32) }));
  write(transcript, JSON.stringify({ type: "user", permissionMode: "default" }) + "\n" +
    JSON.stringify({ type: "user", permissionMode: "bypassPermissions", cwd }) + "\n" +
    // long tool output after the last prompt pushes its mode more than a read chunk back
    JSON.stringify({ type: "user", toolUseResult: "x".repeat(1536 * 1024) }) + "\n");
  return {
    cwd, received,
    done() {
      server.close();
      fs.rmSync(sessions, { recursive: true, force: true });
      fs.rmSync(path.dirname(transcript), { recursive: true, force: true });
    },
  };
}

test("a Claude session that would hold a message gets it through the hook inbox instead", async () => {
  const s = await heldSession("c-held");
  const r = await relayAsync(["send", "claude", "c-held", "token H1", "--from", "codex:abc"]);
  s.done();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^queued: claude c-held holds messages from other sessions/);
  assert.match(r.stdout, /next prompt or tool call/);
  assert.deepEqual(s.received, []); // the socket was never used
  assert.match(r.stderr, /install --hooks --project ".*c-held-proj"/); // no hook there yet
  assert.match(r.stderr, /inbound accept --project ".*c-held-proj"/);

  const ctx = hook("claude", "UserPromptSubmit", { session_id: "c-held" }).hookSpecificOutput.additionalContext;
  assert.match(ctx, /token H1/);
  assert.match(fs.readFileSync(path.join(home, ".agentwire", "deliveries.log"), "utf8"), /"id":"c-held","event":"queued"/);
});

test("crossSessionInbound accept sends straight in, and refuse fails", async () => {
  const a = await heldSession("c-accept", { crossSessionInbound: "accept" });
  const ok = await relayAsync(["send", "claude", "c-accept", "token A1"]);
  a.done();
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /delivered: claude c-accept reads it between tool calls/);
  assert.match(a.received[0], /token A1/);

  const f = await heldSession("c-refuse", { crossSessionInbound: "refuse" });
  const no = await relayAsync(["send", "claude", "c-refuse", "token F1"]);
  f.done();
  assert.equal(no.status, 1);
  assert.match(no.stderr, /refuses messages from other sessions/);
  assert.deepEqual(f.received, []);
});

test("inbound shows, sets and unsets crossSessionInbound, and only when asked", () => {
  const project = path.join(home, "inbound-proj");
  const local = path.join(project, ".claude", "settings.local.json");
  write(local, JSON.stringify({ permissions: { allow: ["Read"] } }));

  assert.match(relay(["inbound", "--project", project]).stdout, /^unset/);

  const dry = relay(["inbound", "--dry-run", "accept", "--project", project]);
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /would write .*settings\.local\.json/);
  assert.match(dry.stderr, /any program on this machine/);
  assert.equal(JSON.parse(fs.readFileSync(local, "utf8")).crossSessionInbound, undefined);

  assert.equal(relay(["inbound", "accept", "--project", project]).status, 0);
  const set = JSON.parse(fs.readFileSync(local, "utf8"));
  assert.equal(set.crossSessionInbound, "accept");
  assert.deepEqual(set.permissions, { allow: ["Read"] }); // other settings kept
  assert.ok(fs.existsSync(`${local}.agentwire-backup`));
  assert.match(relay(["inbound", "--project", project]).stdout, /^accept \(set in .*settings\.local\.json\)/);

  assert.equal(relay(["inbound", "unset", "--project", project]).status, 0);
  assert.equal(JSON.parse(fs.readFileSync(local, "utf8")).crossSessionInbound, undefined);

  assert.equal(relay(["inbound", "hold"]).status, 0); // global scope
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, ".claude", "settings.json"), "utf8")).crossSessionInbound, "hold");
  relay(["inbound", "unset"]);
  assert.match(relay(["inbound", "sometimes"]).stderr, /usage: agentwire inbound/);
});

test("unreachable sessions fall back to the inbox, delivered once as context", () => {
  const r = relay(["send", "claude", "c-busy", "token N1", "--from", "codex:abc"]);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /queued: claude c-busy will read it at its next step/);
  assert.match(r.stderr, /no global agentwire hook for claude/); // its folder A:\work does not exist

  assert.deepEqual(hook("claude", "Stop", { session_id: "c-busy" }), {}); // turn end never takes `next`
  const out = hook("claude", "PostToolUse", { session_id: "c-busy" });
  const ctx = out.hookSpecificOutput.additionalContext;
  assert.match(ctx, /token N1/);
  assert.match(ctx, /not from the user/);
  assert.match(ctx, /to reply: npx agentwire-cli send codex abc/);
  assert.deepEqual(hook("claude", "PostToolUse", { session_id: "c-busy" }), {}); // only once
  assert.match(fs.readFileSync(path.join(home, ".agentwire", "deliveries.log"), "utf8"), /"from":"codex:abc"/);
});

test("only --wake lets a message make the receiver keep working", () => {
  relay(["send", "cursor", "u-editor", "token R1"]);
  assert.deepEqual(hook("cursor", "stop", { conversation_id: "u-editor" }), {}); // plain sends never wake
  assert.match(hook("cursor", "postToolUse", { conversation_id: "u-editor" }).additional_context, /token R1/);

  const r = relay(["send", "cursor", "u-editor", "token W1", "--wake"]);
  assert.match(r.stdout, /will act on it when its current turn ends/);
  assert.deepEqual(hook("cursor", "postToolUse", { conversation_id: "u-editor" }), {}); // a wake waits for turn end
  assert.match(hook("cursor", "stop", { conversation_id: "u-editor" }).followup_message, /token W1/);
});

test("each agent gets its own hook output shape", () => {
  relay(["send", "agy", "a-app", "token G1"]);
  assert.match(hook("agy", "PreInvocation", { conversationId: "a-app" }).injectSteps[0].ephemeralMessage, /token G1/);
  relay(["send", "cursor", "u-editor", "token E1"]);
  const r = hook("cursor", "beforeSubmitPrompt", { conversation_id: "u-editor" });
  assert.equal(r.continue, true);
  assert.match(r.additional_context, /token E1/);
  assert.deepEqual(hook("cursor", "beforeSubmitPrompt", { conversation_id: "u-editor" }), { continue: true });
});

test("Claude's hook ignores Cursor, which also runs .claude/settings.json hooks", () => {
  relay(["send", "claude", "c-busy", "token X1"]);
  assert.deepEqual(hook("claude", "PostToolUse", { session_id: "c-busy", cursor_version: "3.20" }), {});
  assert.match(hook("claude", "PostToolUse", { session_id: "c-busy" }).hookSpecificOutput.additionalContext, /token X1/);
});

test("a hook never breaks its agent", () => {
  assert.equal(relay(["hook", "claude", "Stop"], "not json").stdout, "{}");
  assert.equal(relay(["hook", "cursor", "beforeSubmitPrompt"], "").stdout, '{"continue":true}');
});

test("oversized messages and floods are refused", () => {
  assert.match(relay(["send", "cursor", "u-editor", "x".repeat(17 * 1024)]).stderr, /over 16 KB/);
  for (let i = 0; i < 20; i++) relay(["send", "agy", "a-app", `m${i}`]);
  assert.match(relay(["send", "agy", "a-app", "one too many"]).stderr, /20 messages are already waiting/);
});

test("start --sandbox is checked before anything runs", () => {
  assert.match(relay(["start", "claude", "hi", "--sandbox", "workspace-write"]).stderr, /--sandbox is for codex/);
  assert.match(relay(["start", "codex", "hi", "--sandbox", "write"]).stderr, /must be one of read-only, workspace-write/);
});

test("install writes hooks, keeps other hooks, and uninstall removes only ours", () => {
  const project = path.join(home, "proj");
  write(path.join(project, ".claude", "settings.json"),
    JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "echo mine" }] }] }, model: "x" }));
  assert.equal(relay(["install", "--hooks", "--project", project]).status, 0);

  const claude = JSON.parse(fs.readFileSync(path.join(project, ".claude", "settings.json"), "utf8"));
  assert.equal(claude.model, "x");
  assert.equal(claude.hooks.Stop.length, 2);
  assert.match(JSON.stringify(claude.hooks.PostToolUse), /agentwire\.mjs\\" hook claude PostToolUse/);
  const cursor = JSON.parse(fs.readFileSync(path.join(project, ".cursor", "hooks.json"), "utf8"));
  assert.match(cursor.hooks.stop[0].command, /hook cursor stop/);
  const agy = JSON.parse(fs.readFileSync(path.join(project, ".agents", "hooks.json"), "utf8"));
  // no shell runs these, so no quotes: a relative path to a copy beside the config
  assert.equal(agy.agentwire.PreInvocation[0].command, "node agentwire-hook.mjs hook agy PreInvocation");
  assert.equal(cursor.hooks.stop[0].command, "node .cursor/agentwire-hook.mjs hook cursor stop");
  assert.ok(fs.existsSync(path.join(project, ".agents", "agentwire-hook.mjs")));
  assert.ok(fs.existsSync(path.join(project, ".cursor", "agentwire-hook.mjs")));
  assert.ok(fs.existsSync(path.join(home, ".agentwire", "bin", "agentwire.mjs")));

  assert.match(relay(["install", "--hooks", "--project", project]).stdout, /unchanged/); // idempotent
  relay(["uninstall", "--project", project]);
  const left = JSON.parse(fs.readFileSync(path.join(project, ".claude", "settings.json"), "utf8"));
  assert.deepEqual(left.hooks, { Stop: [{ hooks: [{ type: "command", command: "echo mine" }] }] });
  assert.equal(JSON.parse(fs.readFileSync(path.join(project, ".agents", "hooks.json"), "utf8")).agentwire, undefined);
  assert.equal(fs.existsSync(path.join(project, ".agents", "agentwire-hook.mjs")), false);
});

test("install --dry-run writes nothing", () => {
  const out = relay(["install", "--hooks", "--dry-run"]).stdout;
  assert.match(out, /would install .*\.claude[\\/]skills/);
  assert.match(out, /would write .*\.cursor[\\/]hooks\.json/);
  assert.equal(fs.existsSync(path.join(home, ".claude", "skills")), false);
  assert.equal(fs.existsSync(path.join(home, ".cursor", "hooks.json")), false);
});

// A copy of the package as npm installs it: no .git beside it. And a stand-in `npm` that records
// what it was asked to do, and answers `npm prefix -g` with its own folder.
function packagedCopy() {
  const root = path.join(home, "pkg");
  if (!fs.existsSync(root)) {
    const src = path.join(path.dirname(BIN), "..");
    for (const f of ["bin/agentwire.js", "package.json", "skills/agentwire/SKILL.md"])
      write(path.join(root, f), fs.readFileSync(path.join(src, f)));
  }
  return path.join(root, "bin", "agentwire.js");
}

function fakeNpm() {
  const prefix = fs.mkdtempSync(path.join(home, "npm-"));
  const win = process.platform === "win32";
  const bin = win ? prefix : path.join(prefix, "bin");
  if (win) write(path.join(bin, "npm.cmd"),
    `@if "%1"=="prefix" (echo ${prefix}) else (echo %*>>"${path.join(prefix, "calls.txt")}")\r\n`);
  else {
    write(path.join(bin, "npm"), `#!/bin/sh\nif [ "$1" = prefix ]; then echo "${prefix}"; else echo "$@" >> "${path.join(prefix, "calls.txt")}"; fi\n`);
    fs.chmodSync(path.join(bin, "npm"), 0o755);
  }
  const calls = () => (fs.existsSync(path.join(prefix, "calls.txt")) ? fs.readFileSync(path.join(prefix, "calls.txt"), "utf8").trim() : "");
  return { bin, calls };
}

function installFrom(script, args, PATH) {
  const env = { ...process.env, AGENTWIRE_HOME: home, PATH, LOCALAPPDATA: home };
  return spawnSync(process.execPath, [script, "install", ...args], { env, encoding: "utf8" });
}

test("install puts agentwire on PATH through npm install -g, at its own version", () => {
  const npm = fakeNpm();
  const { version } = JSON.parse(fs.readFileSync(path.join(path.dirname(BIN), "..", "package.json"), "utf8"));
  const r = installFrom(packagedCopy(), [], npm.bin);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /running npm install -g agentwire-cli@/);
  assert.equal(npm.calls(), `install -g agentwire-cli@${version}`);
  assert.doesNotMatch(r.stderr, /not on PATH/); // npm's folder is on PATH, so nothing to add
  assert.match(r.stdout, /installed .*SKILL\.md/); // the skill still installs
});

test("install leaves PATH alone with --no-path, with --dry-run, or when agentwire is already a command", () => {
  const npm = fakeNpm();
  assert.match(installFrom(packagedCopy(), ["--dry-run"], npm.bin).stdout, /would run npm install -g/);
  installFrom(packagedCopy(), ["--no-path"], npm.bin);
  const have = path.join(home, "have-agentwire");
  write(path.join(have, process.platform === "win32" ? "agentwire.cmd" : "agentwire"), "");
  const r = installFrom(packagedCopy(), [], [have, npm.bin].join(path.delimiter));
  assert.match(r.stdout, /already a command here/);
  assert.equal(npm.calls(), "");
});

test("install from a git checkout suggests npm link instead of installing from npm", () => {
  const npm = fakeNpm();
  const r = relay(["install"], undefined, { PATH: npm.bin });
  assert.match(r.stderr, /git checkout; .*npm link/);
  assert.equal(npm.calls(), "");
});

test("reply lines and hints name `agentwire` once it is a command, and npx until then", () => {
  const have = path.join(home, "have-agentwire-2");
  write(path.join(have, process.platform === "win32" ? "agentwire.cmd" : "agentwire"), "");
  const npxCache = path.join(home, "npm-cache", "_npx", "1a2b", "node_modules", ".bin");
  write(path.join(npxCache, process.platform === "win32" ? "agentwire.cmd" : "agentwire"), "");
  const take = (PATH) => {
    relay(["send", "claude", "c-busy", "hello", "--from", "codex:abc"]);
    const out = JSON.parse(relay(["hook", "claude", "PostToolUse"], JSON.stringify({ session_id: "c-busy" }), { PATH }).stdout);
    return out.hookSpecificOutput.additionalContext;
  };
  assert.match(take(have), /to reply: agentwire send codex abc/);
  assert.match(take(npxCache), /to reply: npx agentwire-cli send codex abc/); // npx's own folder doesn't count
  assert.match(take(""), /to reply: npx agentwire-cli send codex abc/);
});
