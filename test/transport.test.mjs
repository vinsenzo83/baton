// By default run entirely on loopback. For an explicit deployment probe,
// BATON_PROBE_URL=https://... uses a dedicated, owner-closed room.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const remote = process.env.BATON_PROBE_URL;
const root = new URL("../", import.meta.url);
const node = process.execPath;
const read = path => readFileSync(path, "utf8");
const writeJSON = (path, obj) => writeFileSync(path, JSON.stringify(obj, null, 2));
function sandbox(t) {
  const dir = mkdtempSync(join(tmpdir(), "baton-wake-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
async function server(t, home) {
  if (remote) {
    const url = new URL(remote);
    assert.ok(url.protocol === "https:" && url.origin === remote);
    return url.origin;
  }
  const child = spawn(node, ["src/server.js"], {
    cwd: root, env: { ...process.env, BATON_HTTP: "1", BATON_HOST: "127.0.0.1",
      PORT: "0", BATON_DB: join(home, "test.sqlite"), BATON_RECEIPT_SECRET: randomUUID() }, stdio: ["ignore", "ignore", "pipe"],
  });
  t.after(() => child.kill());
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("local server startup timeout")), 6000);
    child.once("exit", () => { clearTimeout(timer); reject(new Error("local server exited")); });
    child.stderr.on("data", d => {
      const port = /on :(\d+)\/mcp/.exec(String(d))?.[1];
      if (port) { clearTimeout(timer); resolve("http://127.0.0.1:" + port); }
      else if (/EACCES|EPERM/.test(String(d))) console.error("local listener permission denied");
    });
  });
}
async function mcp(t, transport) {
  const client = new Client({ name: "baton-wake-probe", version: "1.0.0" });
  await client.connect(transport);
  t.after(async () => client.close());
  const tools = (await client.listTools()).tools.map(t => t.name);
  assert.ok(tools.includes("baton_wait"));
  return async (method, args) => {
    const response = await client.callTool({ name: "baton_" + method, arguments: args });
    assert.equal(!!response.isError, false, method + " failed");
    const result = JSON.parse(response.content[0].text);
    assert.ok(!result.error, method + " returned an error");
    return result;
  };
}

async function until(fn, label) {
  const start = Date.now();
  do {
    if (await fn()) return;
    await delay(remote ? 350 : 60);
  } while (Date.now() - start < (remote ? 15000 : 4000));
  throw new Error("Timed out waiting for " + label);
}

async function inRoom(call, exercise) {
  const api_key = randomUUID();
  const host = await call("create_room", { name: "wake-probe", api_key, alias: "host" });
  try {
    const peer = await call("join", { alias: "peer", code: host.invite_code });
    const member = { member_id: host.member_id };
    const status = async () => (await call("who", member)).members.find(m => m.alias === "peer");
    const dm = (text = "test message") => call("send", { ...member, to: "peer", text });
    await exercise({ host, peer, status, dm });
  } finally {
    const closed = await call("close_room", { api_key, room_id: host.room_id });
    assert.ok(closed.closed, "isolated probe room closed");
  }
}

async function roundTrip(call) {
  await inRoom(call, async ({ peer, status, dm }) => {
    const started = Date.now();
    const pending = call("wait", { member_id: peer.member_id, timeout_ms: 20000 });
    await until(async () => (await status()).wait_clients.includes("mcp"), "MCP wait");
    const receipt = await dm();
    const result = await pending;
    assert.deepEqual(receipt.wake, { recipients: 1, signaled: 1, queued: 0 });
    assert.ok(!result.timed_out && result.count === 1 && Date.now() - started < 20000);
    assert.match(result.messages_fenced, /BEGIN UNTRUSTED/);
    assert.match(result.messages_fenced, /test message/);
    assert.equal((await status()).listening, false);
    const empty = await call("wait", { member_id: peer.member_id, since: result.next_since, timeout_ms: 30 });
    assert.ok(empty.timed_out && !empty.count);
  });
}

function cli(home, args, payload = {}) {
  return spawnSync(node, args, { env: { ...process.env, HOME: home }, input: JSON.stringify(payload),
    cwd: root, encoding: "utf8", timeout: 4000 });
}
function configure(home, base) {
  const dir = join(home, ".claude");
  mkdirSync(dir);
  const path = join(dir, "settings.json");
  const keep = { matcher: "Other", hooks: [{ type: "command", command: "true" }] };
  writeJSON(join(home, ".claude.json"), { mcpServers: { baton: { type: "http", url: base + "/mcp" } } });
  writeJSON(path, { statusLine: { command: "keep" }, hooks: { PostToolUse: [keep, {
    matcher: "baton_create_room|baton_join|baton_leave|baton_revoke",
    hooks: [{ type: "command", command: 'node "$HOME/.claude/baton-hook.mjs"' }],
  }] } });
  for (const flag of ["--install", "--install", "--check"]) {
    assert.equal(cli(home, ["bin/baton-install.mjs", flag]).status, 0);
  }
  const config = JSON.parse(read(path));
  const [first, group] = config.hooks.PostToolUse;
  assert.deepEqual(first, keep);
  assert.equal(config.hooks.PostToolUse.length, 2);
  assert.equal(config.statusLine.command, "keep");
  assert.ok(group.hooks[0].asyncRewake && new RegExp(group.matcher).test("mcp__baton__baton_join"));
  return [join(dir, "baton-wake/baton-hook.mjs"), "--wake"];
}

function hook(t, home, args, event) {
  const proc = spawn(node, args, { env: { ...process.env, HOME: home }, cwd: root, stdio: "pipe" });
  const done = once(proc, "close");
  t.after(() => { if (proc.exitCode == null) proc.kill(); });
  let out = "", err = "";
  proc.stdout.on("data", buf => out += buf);
  proc.stderr.on("data", buf => err += buf);
  proc.stdin.end(JSON.stringify(event));
  return done.then(([code]) => ({ code, out, err }));
}

test("stdio MCP client: wait and send concurrently", { skip: !!remote, timeout: 27000 }, async t => {
  const home = sandbox(t);
  const call = await mcp(t, new StdioClientTransport({ command: node,
    args: ["src/server.js"], env: { BATON_DB: join(home, "stdio.sqlite"), BATON_HTTP: "0" }, stderr: "pipe" }));
  await roundTrip(call);
});

test("HTTP MCP: live wait, delivery, no replay, scoped hooks and re-arm", { timeout: 95000 }, async t => {
  const home = sandbox(t);
  const base = await server(t, home);
  const health = await (await fetch(base + "/health")).json();
  assert.ok(health.capabilities.room_wait && health.capabilities.wake_status);
  const call = await mcp(t, new StreamableHTTPClientTransport(new URL(base + "/mcp")));
  await roundTrip(call);
  const args = configure(home, base);
  await inRoom(call, async ({ host, peer, status, dm }) => {
    const session_id = randomUUID();
    const event = { hook_event_name: "PostToolUse", session_id, tool_name: "mcp__baton__baton_join",
      mcp_server: { name: "baton", source: "user" }, tool_input: { code: host.invite_code },
      tool_response: { content: [{ type: "text", text: JSON.stringify(peer) }] } };
    const refused = await hook(t, home, args, { ...event, mcp_server: { name: "baton", source: "project" } });
    assert.deepEqual(refused, { code: 0, out: "", err: "" });
    const absent = await hook(t, home, args, { ...event, mcp_server: undefined });
    assert.deepEqual(absent, { code: 0, out: "", err: "" });
    const initial = hook(t, home, args, event);
    await until(async () => (await status()).wait_clients.includes("claude-hook"), "Claude listener");
    const line = cli(home, ["bin/baton-status.mjs"], { session_id });
    assert.match(line.stdout, /수신 대기/);
    const untrusted = "UNTRUSTED-BODY-MUST-NEVER-APPEAR";
    const receipt = await dm(untrusted);
    assert.equal(receipt.wake.signaled, 1);
    const alert = await initial;
    assert.equal(alert.code, 2);
    assert.equal(alert.out, "");
    assert.match(alert.err, /baton_inbox.+since=0/);
    const files = join(home, ".baton", "sessions", session_id + ".d");
    const stored = readdirSync(files).map(n => read(join(files, n))).join("");
    for (const s of [untrusted, peer.member_id, host.invite_code, host.room_id]) {
      assert.ok(!(alert.err + stored + line.stdout).includes(s), "private details stripped");
    }
    const inbox = await call("inbox", { member_id: peer.member_id });
    const armed = hook(t, home, args, { ...event, tool_name: "mcp__baton__baton_inbox",
      tool_input: { member_id: peer.member_id }, tool_response: [{ type: "text", text: JSON.stringify(inbox) }] });
    await until(async () => (await status()).listening, "re-armed listener");
    const replacement = hook(t, home, args, { ...event, tool_name: "mcp__baton__baton_who",
      tool_input: { member_id: peer.member_id }, tool_response: { members: [{ alias: "peer" }] } });
    assert.deepEqual(await armed, { code: 0, out: "", err: "" }, "old hook retires quietly");
    await until(async () => (await status()).wait_clients.includes("claude-hook"), "replacement hook");
    assert.ok((await call("leave", { member_id: peer.member_id })).left);
    const ended = await replacement;
    assert.deepEqual(ended, { code: 0, out: "", err: "" });
  });
  assert.equal(cli(home, ["bin/baton-install.mjs", "--remove"]).status, 0);
  const groups = JSON.parse(read(join(home, ".claude/settings.json"))).hooks.PostToolUse;
  assert.deepEqual(groups.map(g => g.matcher), ["Other"]);
});

test("HTTP metadata wait abort immediately clears presence and a reconnect recovers one DM", {
  timeout: 15000, skip: !!remote,
}, async t => {
  const home = sandbox(t);
  const base = await server(t, home);
  const call = await mcp(t, new StreamableHTTPClientTransport(new URL(base + "/mcp")));
  await inRoom(call, async ({ peer, status, dm }) => {
    const wait = (signal, since = 0) => fetch(base + "/api/wait", {
      method: "POST", headers: { "content-type": "application/json" }, signal,
      body: JSON.stringify({ member_id: peer.member_id, since, client: "mcp" }),
    });
    const ac = new AbortController();
    const pending = wait(ac.signal);
    await until(async () => (await status()).listening, "presence");
    ac.abort();
    await assert.rejects(pending, { name: "AbortError" });
    await until(async () => !(await status()).listening, "disconnect");
    const stored = await dm("queued");
    assert.equal(stored.wake.queued, 1);
    const response = await wait();
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    assert.deepEqual(await response.json(), { count: 1, next_since: stored.seq, timed_out: false });
  });
});
