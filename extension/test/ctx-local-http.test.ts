import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { probeServer } from "../src/domain/connection";
import { RawStore } from "../src/raw/client";
import type { RawQueue } from "../src/raw/queue";
import { hashBodies } from "../src/raw/hash";

const ref = "/cursor/stores/bot/handoffs/ctxlayer-extension-ui/ctx-local-ref";
const dir = mkdtempSync(path.join(tmpdir(), "ctx-local-"));
const tokens = path.join(dir, "tokens.json");

let child: ChildProcess;
let base = "";
let token = "";

function start(): Promise<void> {
  child = spawn("python3", [path.join(process.cwd(), "test/support/run_ctx_local.py"), ref, tokens], { stdio: ["ignore", "pipe", "pipe"] });
  return new Promise((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(() => reject(new Error(`ctx-local did not start: ${buf}`)), 8000);
    child.stdout?.on("data", (chunk) => {
      buf += chunk.toString();
      const port = buf.match(/PORT (\d+)/);
      const tok = buf.match(/TOKEN (\S+)/);
      if (port && tok) {
        clearTimeout(timer);
        base = `http://127.0.0.1:${port[1]}`;
        token = tok[1];
        resolve();
      }
    });
    child.on("exit", (code) => {
      if (!base) reject(new Error(`ctx-local exited ${code}`));
    });
  });
}

describe("extension client against ctx-local http_server.py", () => {
  beforeAll(start);

  it("saves with a bearer token, is idempotent, and returns a real pointer", async () => {
    const queue = { enqueue() { throw new Error("offline"); } } as unknown as RawQueue;
    const store = new RawStore({ storeUrl: base, apiBase: "http://127.0.0.1:9", token, queue });
    const health = await fetch(`${base}/v1/health`);
    expect(await health.json()).toMatchObject({ ok: true, spec: 1 });
    const denied = await fetch(`${base}/v1/save`, { method: "POST", headers: { "content-type": "application/json", connection: "close" }, body: "{}" });
    expect(denied.status).toBe(401);

    const body = "raw turn stays on this device";
    const first = await store.save({ thread: "room-1", author: "user", body, ext_id: "ext-1", scope: "personal", layer_id: "web" });
    expect(first).toMatchObject({ localId: 1, created: true, queued: false });
    const again = await store.save({ thread: "room-1", author: "user", body, ext_id: "ext-1", scope: "personal", layer_id: "web" });
    expect(again).toMatchObject({ localId: 1, created: false });

    const pointer = await store.makePointer("room-1", "web", 1, 1);
    const expected = await hashBodies([body]);
    const oracle = createHash("sha256");
    const utf8 = Buffer.from(body);
    const len = Buffer.alloc(8);
    len.writeBigUInt64BE(BigInt(utf8.length));
    oracle.update(len);
    oracle.update(utf8);
    expect(pointer.sha256).toBe(expected);
    expect(pointer.sha256).toBe(oracle.digest("hex"));
    expect(pointer).toMatchObject({ v: 1, thread: "room-1", msg_id_from: 1, msg_id_to: 1, scope: "personal", layer_id: "web" });

    expect(await store.search("raw", "room-1", "personal", 5)).toEqual({ hits: [] });
    const expanded = await store.expand(pointer);
    expect(expanded).toMatchObject({ verified: true });

    const wrong = await fetch(`${base}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: "{}",
    });
    expect(wrong.status).toBe(404);
  });

  it("reports each connection state from the real bearer check", async () => {
    const secret = "not-the-saved-token";
    const ok = await probeServer({ url: base, token, room: "room-1", now: Date.UTC(2026, 11, 10, 17, 4) });
    expect(ok.state).toBe("connected");
    expect(JSON.stringify(ok)).not.toContain(token);

    const rejected = await probeServer({ url: base, token: secret, room: "room-1" });
    expect(rejected).toEqual({ state: "rejected" });
    expect(JSON.stringify(rejected)).not.toContain(secret);

    const wrongRoom = await probeServer({ url: base, token, room: "forbidden" });
    expect(wrongRoom).toEqual({ state: "wrong-room" });

    const other = await probeServer({ url: base, token, room: "room-1", fetchImpl: async () => new Response("no", { status: 500 }) });
    expect(other).toEqual({ state: "other", status: 500 });
  });

  it("reports can't reach once that server is gone", async () => {
    const url = base;
    child.kill();
    await new Promise((resolve) => setTimeout(resolve, 100));
    const down = await probeServer({ url, token: "ignored", room: "room-1", timeoutMs: 1000 });
    expect(down.state).toBe("unreachable");
    if (down.state === "unreachable") expect(down.host).toBe(new URL(url).host);
  });
});

afterAll(() => {
  child?.kill();
});
