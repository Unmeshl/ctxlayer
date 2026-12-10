import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";
import { MAX_AGE_MS, MAX_QUEUED, RawQueue } from "../src/raw/queue";

function input(ext: string, body = "raw") {
  return { thread: "room", layer_id: "web", ext_id: ext, role: "user" as const, body, msg_id: ext, device_id: "dev" };
}

describe("raw queue", () => {
  it("keeps order, ignores a duplicate key, and flushes head first", async () => {
    const queue = new RawQueue(indexedDB, Date.now, "queue-order");
    await queue.enqueue(input("a", "one"));
    await queue.enqueue(input("b", "two"));
    const dup = await queue.enqueue(input("a", "changed"));
    expect(dup.duplicate).toBe(true);
    expect((await queue.list()).map((row) => row.body)).toEqual(["one", "two"]);
    const sent: string[] = [];
    let fail = true;
    const first = await queue.flush(async (row) => {
      if (fail && row.ext_id === "b") throw new Error("down");
      sent.push(row.ext_id);
    });
    expect(first.sent).toBe(1);
    expect(sent).toEqual(["a"]);
    fail = false;
    const second = await queue.flush(async (row) => {
      sent.push(row.ext_id);
    });
    expect(second.sent).toBe(1);
    expect(sent).toEqual(["a", "b"]);
    expect((await queue.list()).length).toBe(0);
  });

  it("stops and flags at 1,000 messages", async () => {
    const queue = new RawQueue(indexedDB, Date.now, "queue-cap");
    for (let i = 0; i < MAX_QUEUED; i++) {
      const result = await queue.enqueue(input(`m${i}`));
      expect(result.accepted).toBe(true);
    }
    const blocked = await queue.enqueue(input("overflow"));
    expect(blocked).toMatchObject({ accepted: false, blocked: true, reason: "cap" });
    expect((await queue.status()).count).toBe(MAX_QUEUED);
  });

  it("stops and flags when the oldest queued message is 24h old", async () => {
    let now = 1_000;
    const queue = new RawQueue(indexedDB, () => now, "queue-age");
    expect((await queue.enqueue(input("old"))).accepted).toBe(true);
    now += MAX_AGE_MS;
    const blocked = await queue.enqueue(input("new"));
    expect(blocked).toMatchObject({ accepted: false, blocked: true, reason: "age" });
    expect((await queue.list()).map((row) => row.ext_id)).toEqual(["old"]);
  });
});
