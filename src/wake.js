// Wait requests only live for the lifetime of a connected client. Messages and
// cursors stay in SQLite. No client-provided URLs, process IDs, or commands.
export const MAX_WAIT_MS = 25_000;

export function createWakeHub(store) {
  const waiting = new Map();
  let size = 0;

  function status(id) {
    const listeners = waiting.get(id);
    return { listening: !!listeners?.size, wait_clients: [...new Set(Array.from(listeners ?? [], w => w.client))] };
  }

  function wait({ member_id, since = 0, timeout_ms = MAX_WAIT_MS }, { signal, client = "mcp" } = {}) {
    if (!Number.isSafeInteger(since) || since < 0 ||
        !Number.isSafeInteger(timeout_ms) || timeout_ms < 0 || timeout_ms > MAX_WAIT_MS)
      throw new Error("Invalid since or timeout_ms.");
    if (typeof member_id !== "string" || !member_id) throw new Error("member_id is required.");
    if (signal?.aborted) throw new Error("Wait cancelled.");
    const metadataOnly = client !== "mcp";
    function read() {
      const me = store.memberRoom(member_id);
      if (!me) throw new Error("Membership ended.");
      if (!me.approved) throw new Error("Waiting for approval.");
      const cursor = Math.max(me.joined_seq, since);
      const rows = store.inbox(me, cursor, { excludeSelf: member_id, metadataOnly });
      return { count: rows.length, next_since: rows.at(-1)?.seq ?? cursor,
        timed_out: !rows.length, ...(metadataOnly ? {} : { rows }) };
    }

    // Read and subscribe synchronously, so a send cannot fall into a gap.
    const initial = read();
    if (initial.count || !timeout_ms) return Promise.resolve(initial);
    const listeners = waiting.get(member_id) ?? new Set();
    if (listeners.size >= 3 || size >= 1024) throw new Error("Too many active waits.");
    return new Promise((resolve, reject) => {
      const abort = () => finish(new Error("Wait cancelled."));
      const waiter = { client, finish, since: initial.next_since };
      function finish(error) {
        if (!listeners.delete(waiter)) return;
        if (!listeners.size) waiting.delete(member_id);
        size--;
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        if (error) return reject(error);
        // Re-authorize on delivery and on timeout, including cross-process writes.
        try { resolve(read()); } catch (e) { reject(e); }
      }
      const timer = setTimeout(finish, timeout_ms);
      waiting.set(member_id, listeners);
      listeners.add(waiter);
      size++;
      signal?.addEventListener("abort", abort, { once: true });
    });
  }

  function end(id) {
    for (const w of waiting.get(id) ?? []) w.finish(new Error("Membership ended."));
  }

  function deliver(me, from, to, text) {
    const members = store.members(me.room_id);
    // Match the same ASCII case folding as SQLite NOCASE.
    const fold = s => s.replace(/[A-Z]/g, c => c.toLowerCase());
    const target = to && members.find(m => fold(m.alias) === fold(to));
    if (to && !target?.approved) throw new Error("Recipient not found or not approved.");
    const seq = store.send(me.room_id, from, me.alias, target?.alias, text);
    let recipients = 0, signaled = 0;
    for (const m of target ? [target] : members) {
      if (!m.approved || m.id === from) continue;
      recipients++;
      let hadWaiter = false;
      for (const w of waiting.get(m.id) ?? []) {
        if (seq <= w.since) continue;
        w.finish();
        hadWaiter = true;
      }
      if (hadWaiter) signaled++;
    }
    // A signal means a pending wait was released, never a read/response receipt.
    return { seq, wake: { recipients, signaled, queued: recipients - signaled } };
  }

  return { wait, deliver, end, status };
}
