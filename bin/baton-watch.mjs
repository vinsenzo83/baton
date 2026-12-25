#!/usr/bin/env node
// Desktop companion only. Claude Code sessions use baton-wake --install.
// Prefer a member credential on stdin over shell history / process arguments.
import { execFile } from "node:child_process";
import { platform } from "node:os";
import { setTimeout as delay } from "node:timers/promises";

const base = new URL(process.env.BATON_URL || "https://baton-mcp-production.up.railway.app");
const args = process.argv.slice(2);
const flag = n => args.includes(n) ? args[args.indexOf(n) + 1] : null;
async function post(path, body) {
  const r = await fetch(new URL("/api/" + path, base), {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    signal: AbortSignal.timeout(33000), redirect: "error",
  });
  if (!r.ok) throw Object.assign(new Error("BATON request failed"), { status: r.status });
  return r.json();
}

function notify() {
  const message = "새 쪽지가 도착했습니다. 바톤 수신함을 확인해 주세요.";
  console.log("\x07" + new Date().toLocaleTimeString(), message);
  if (platform() === "darwin") {
    execFile("osascript", ["-e", 'display notification "' + message + '" with title "BATON" sound name "Ping"'], () => {});
  } else if (platform() === "linux") {
    execFile("notify-send", ["BATON", message], () => {});
  }
}

async function main() {
  if (base.username || base.password || (base.protocol !== "https:" &&
      !(base.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(base.hostname))))
    throw new Error("HTTPS or loopback required");
  let member_id = flag("--member") || args.find(a => /^p_/.test(a));
  if (args.includes("--stdin")) {
    let input = "";
    for await (const chunk of process.stdin) input += chunk;
    member_id = input.trim();
  }
  const code = flag("--join") || args.find(a => /^BTN-R-/i.test(a));
  const alias = flag("--as") || flag("--name");
  if (!member_id && code && alias) ({ member_id } = await post("join", { code, alias }));
  if (!member_id) {
    console.error("Usage: baton-watch --stdin [--since <seq>] or baton-watch --join <invite> --as <alias>");
    process.exitCode = 1;
    return;
  }

  let since = Number(flag("--since") ?? 0);
  if (!Number.isSafeInteger(since) || since < 0) throw new Error("Invalid cursor");
  console.log("BATON · 새 쪽지 알림 대기 중 (Ctrl+C로 종료)");
  let retry = 1000;
  for (;;) {
    try {
      const data = await post("wait", { member_id, since, client: "watch" });
      if (!Number.isSafeInteger(data.next_since) || data.next_since < since) throw new Error();
      if (data.count && data.next_since > since) notify();
      since = data.next_since;
      retry = 1000;
    } catch (e) {
      if (e.status === 403) { console.log("BATON · 참여가 종료됐습니다."); return; }
      if ([400, 401, 404, 405].includes(e.status)) throw e;
      if (retry === 1000) console.error(e.status === 409 ? "승인 대기 중" : "재연결 중");
      await delay(retry);
      retry = Math.min(retry * 2, 30000);
    }
  }
}
main().catch(() => { console.error("BATON 연결 실패. 주소와 서버 버전을 확인하세요."); process.exitCode = 1; });
