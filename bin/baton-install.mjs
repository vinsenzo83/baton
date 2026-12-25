#!/usr/bin/env node
// Install only BATON's PostToolUse handler. Never rewrite MCP registration,
// replace a user's status line, change tool permissions, or create a service.
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

const root = join(homedir(), ".claude");
const path = join(root, "settings.json");
const dir = join(root, "baton-wake");
const matcher = "^mcp__baton__baton_(create_room|join|send|inbox|who|wait|leave)$";
const command = 'node "$HOME/.claude/baton-wake/baton-hook.mjs" --wake';
const previous = 'node "$HOME/.claude/baton-hook.mjs"';
const legacy = "baton_create_room|baton_join|baton_leave|baton_revoke";
const hook = { matcher, hooks: [{ type: "command", command, asyncRewake: true, timeout: 86400 }] };
const read = file => readFileSync(file, "utf8");
function atomic(file, text) {
  const tmp = file + "." + randomUUID();
  writeFileSync(tmp, text, { mode: 0o600, flag: "wx" });
  renameSync(tmp, file);
}

function main() {
  const action = process.argv[2] || "--check";
  if (!["--check", "--install", "--remove"].includes(action)) throw new Error();
  const original = existsSync(path) ? read(path) : "{}";
  const settings = JSON.parse(original);
  const groups = settings.hooks?.PostToolUse || [];
  const installed = groups.find(g => g.matcher === matcher && g.hooks.length === 1 && g.hooks[0].command === command);
  const sources = ["baton-hook.mjs", "baton-status.mjs"].map(name =>
    [join(dir, name), read(new URL(name, import.meta.url))]);
  if (action !== "--remove") {
    const mcp = JSON.parse(read(join(homedir(), ".claude.json"))).mcpServers?.baton;
    if (mcp?.type !== "http" || !mcp.url || settings.disableAllHooks) {
      console.error("Claude Code user-scope HTTP server 'baton' and enabled hooks required.");
      process.exitCode = 1; return;
    }
    const u = new URL(mcp.url);
    if (u.username || u.password || u.search || u.hash || u.pathname !== "/mcp" ||
        (u.protocol !== "https:" && !(u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)))) throw new Error();
  }
  if (action === "--check") {
    const ready = installed?.hooks[0]?.asyncRewake === true && installed.hooks[0].timeout === 86400 &&
      sources.every(([file, content]) => existsSync(file) && read(file) === content);
    console.log(ready ? "BATON wake hook configured (session activity not verified)." : "BATON wake hook not installed or outdated.");
    if (!ready) process.exitCode = 1;
    return;
  }
  if (action === "--remove" && !installed) return;
  if (existsSync(path) && !lstatSync(path).isFile()) throw new Error();
  if (action === "--install") {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!lstatSync(dir).isDirectory()) throw new Error();
    for (const [file, content] of sources) {
      if (!existsSync(file) || read(file) !== content) atomic(file, content);
    }
  }
  const replaced = group => group === installed || (action === "--install" &&
    group.matcher === legacy && group.hooks.length === 1 && group.hooks[0].command === previous);
  settings.hooks ??= {};
  settings.hooks.PostToolUse = groups.filter(g => !replaced(g));
  if (action === "--install") settings.hooks.PostToolUse.push(hook);
  if ((existsSync(path) ? read(path) : "{}") !== original) throw new Error();
  const updated = JSON.stringify(settings, null, 2) + (original.endsWith("\n") ? "\n" : "");
  if (original !== updated) atomic(path, updated);
  console.log(action === "--install" ? "BATON wake hook installed. A successful room tool call arms the session."
    : "BATON wake hook removed. Unrelated hooks and MCP registration are unchanged.");
}

try { main(); } catch {
  console.error("BATON setup stopped. Check the user MCP URL, settings JSON, file permissions and install options.");
  process.exitCode = 1;
}
