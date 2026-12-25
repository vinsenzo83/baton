#!/usr/bin/env node
// Per-session local cache only. No room code, member token or network requests.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

const dim = "\x1b[2m", green = "\x1b[32m", orange = "\x1b[38;5;208m", reset = "\x1b[0m";
function status({ session_id: sid }) {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(sid || "")) return;
  const dir = join(homedir(), ".baton", "sessions", sid + ".d");
  const rooms = readdirSync(dir).filter(n => /^[a-f0-9]{24}\.json$/.test(n)).flatMap(n => {
    try { return [JSON.parse(readFileSync(join(dir, n), "utf8"))]; } catch { return []; }
  }).filter(room => Date.now() - room.ts < 86400000);
  if (!rooms.length) return;
  const fresh = r => Date.now() - r.ts < 45000;
  const pending = rooms.filter(r => r.phase === "notified").length;
  const armed = rooms.filter(r => r.phase === "waiting" && fresh(r)).length;
  const count = rooms.length === 1 && Number.isSafeInteger(rooms[0].members)
    ? " · " + rooms[0].members + "명" : rooms.length > 1 ? " · " + rooms.length + "개 방" : "";
  if (pending) return orange + "● baton 새 알림" + count + reset;
  if (armed) return green + "● baton 수신 대기" + count + reset;
  const label = rooms.some(r => r.phase === "pending" && fresh(r)) ? "승인 대기" : "수신 대기 꺼짐";
  return dim + "○ baton " + label + count + reset;
}
let label;
try {
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  label = status(JSON.parse(input));
} catch { /* no room for this session */ }
process.stdout.write(label || dim + "○ baton" + reset);
