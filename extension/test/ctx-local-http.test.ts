import { spawn, type ChildProcess } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CtxApi } from "../src/api/client";
import { probeServer } from "../src/domain/connection";
import { RawStore } from "../src/raw/client";
import { RawQueue } from "../src/raw/queue";
import "fake-indexeddb/auto";

const ref = "/cursor/stores/bot/handoffs/ctxlayer-extension-ui/ctx-local-ref";

let child: ChildProcess;
let base = "";
let token = "";
let ghost = "";
let control = "";

function start(): Promise<void> {
  child = spawn("python3", [new URL("./support/run_ctx_local.py", import.meta.url).pathname, ref], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  return new Promise((resolve, reject) => {
    let buf = "";
    let err = "";
    const timer = setTimeout(() => reject(new Error(`ctx-local did not start: ${buf} ${err}`)), 15000);
    child.stderr?.on("data", (chunk) => {
      err += chunk.toString();
    });
    child.stdout?.on("data", (chunk) => {
      buf += chunk.toString();
      const line = buf.split("\n").find((row) => row.startsWith("{"));
      if (!line) return;
      clearTimeout(timer);
      const info = JSON.parse(line) as { base: string; token: string; ghost: string; control: string };
      base = info.base;
      token = info.token;
      ghost = info.ghost;
      control = info.control;
      resolve();
    });
    child.on("exit", (code) => {
      if (!base) reject(new Error(`ctx-local exited ${code}: ${err}`));
    });
  });
}

async function act(body: Record<string, unknown>): Promise<void> {
  const response = await fetch(control, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`control ${response.status}`);
}

describe("extension client against real http_server.py and mockctx", () => {
  beforeAll(start, 20000);
  afterAll(() => {
    child?.kill();
  });

  it("connects on has-new and reads the agent, with no layer when the server reports none", async () => {
    const ok = await probeServer({ url: base, token, room: "studio-chat", now: Date.UTC(2026, 11, 10, 17, 4) });
    expect(ok.state).toBe("connected");
    if (ok.state === "connected") {
      expect(ok.agent).toBe("forge");
      expect(ok.layerId).toBe("");
      expect(ok.scope).toBe("");
      expect(JSON.stringify(ok)).not.toContain(token);
    }
  });

  it("reports 401 for a rejected token", async () => {
    const rejected = await probeServer({ url: base, token: "not-a-credential", room: "studio-chat" });
    expect(rejected).toEqual({ state: "rejected" });
  });

  it("reports 403 when upstream forbids has-new", async () => {
    await act({ action: "force", path: "/has-new", status: 403 });
    try {
      const wrong = await probeServer({ url: base, token, room: "studio-chat" });
      expect(wrong).toEqual({ state: "wrong-room" });
    } finally {
      await act({ action: "clear-force" });
    }
  });

  it("inserts context from the upstream slice", async () => {
    const api = new CtxApi({ base, token, sleep: async () => undefined, attempts: 1 });
    const slice = await api.context("studio-chat", true);
    expect(slice).toMatchObject({ last_id: 7, version: 2, summary: "sum" });
    expect(slice.messages[0]).toMatchObject({ id: 6, author: "claude", body: "hi" });
  });

  it("omits layer_id when none was reported, and the real server does not invent one", async () => {
    let status = 0;
    let sent = "";
    const store = new RawStore({
      base,
      token,
      queue: new RawQueue(indexedDB, () => Date.now(), "omit-layer"),
      fetchImpl: async (input, init) => {
        sent = String(init?.body ?? "");
        const response = await fetch(input, init);
        status = response.status;
        return response;
      },
    });
    const saved = await store.save({
      thread: "studio-chat",
      author: "ada",
      body: "raw stays local",
      ext_id: "omit-1",
      scope: "",
      layer_id: "",
    });
    expect(status).toBe(400);
    expect(JSON.parse(sent)).not.toHaveProperty("layer_id");
    expect(sent).not.toContain("web");
    expect(saved.queued).toBe(true);
    expect(saved.localId).toBeNull();
  });

  it("posts the summary plus pointer on the reported layer, and rooms stay local", async () => {
    const before = new CtxApi({ base, token, sleep: async () => undefined, attempts: 1 });
    expect(await before.rooms()).toEqual([]);
    await act({ action: "report-layer", on: true });
    const probe = await probeServer({ url: base, token, room: "studio-chat" });
    expect(probe.state).toBe("connected");
    if (probe.state !== "connected") return;
    expect(probe.layerId).toBe("user:forge");
    expect(probe.scope).toBe("personal");

    const store = new RawStore({ base, token, queue: new RawQueue(indexedDB, () => Date.now(), "reported-layer") });
    const raw = "RAW_TAIL_DO_NOT_UPLOAD_9f3c";
    const saved = await store.save({
      thread: "studio-chat",
      author: "ada",
      body: raw,
      ext_id: "ext-1",
      scope: probe.scope,
      layer_id: probe.layerId,
    });
    expect(saved.queued).toBe(false);
    expect(saved.localId).toBe(1);
    expect(saved.layerId).toBe("user:forge");
    expect(saved.scope).toBe("personal");
    const again = await store.save({
      thread: "studio-chat",
      author: "ada",
      body: raw,
      ext_id: "ext-1",
      scope: probe.scope,
      layer_id: probe.layerId,
    });
    expect(again.duplicate).toBe(true);

    const pointer = await store.makePointer("studio-chat", saved.layerId, saved.localId!, saved.localId!);
    expect(pointer).toMatchObject({ v: 1, thread: "studio-chat", scope: "personal", layer_id: "user:forge" });
    const api = new CtxApi({ base, token, sleep: async () => undefined, attempts: 1 });
    const summary = "Launch checklist is 6 of 9.";
    const posted = await api.ingestSummary({
      thread: "studio-chat",
      summary,
      externalId: "sum-1",
      pointer,
      rawBodies: [raw],
      lineChars: 160,
    });
    expect(posted).toEqual({ id: 42, duplicate: false });
    const seen = (await (await fetch(`${control}/seen`)).json()) as { bodies: { path: string; body: Record<string, unknown> }[] };
    const ingest = seen.bodies.filter((row) => row.path === "/ingest").at(-1);
    expect(ingest).toBeTruthy();
    const body = ingest!.body;
    expect(Object.keys(body).sort()).toEqual(["body", "device_id", "external_id", "store_id", "target_layer_id", "target_scope", "thread"]);
    expect(body).not.toHaveProperty("pointer");
    expect(body).not.toHaveProperty("marker");
    expect(String(body.body)).toContain(summary);
    expect(String(body.body)).toContain("via extension");
    expect(String(body.body)).toContain(pointer.sha256);
    expect(String(body.body)).not.toContain(raw);
    expect(await api.rooms()).toEqual(["studio-chat"]);
    await expect(new CtxApi({ base, token: ghost, sleep: async () => undefined, attempts: 1 }).rooms()).rejects.toThrow("403");
  });

  it("reports can't reach on 502 and when the server is gone", async () => {
    await act({ action: "stop-upstream" });
    const upstream = await probeServer({ url: base, token, room: "studio-chat", timeoutMs: 2000 });
    expect(upstream.state).toBe("unreachable");
    child.kill();
    await new Promise((resolve) => setTimeout(resolve, 100));
    const down = await probeServer({ url: base, token, room: "studio-chat", timeoutMs: 1000 });
    expect(down.state).toBe("unreachable");
  });
});
