import { spawn, type ChildProcess } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CtxApi } from "../src/api/client";
import { flushPostJobs, sendApprovedPost, settleReportedPost } from "../src/background/actions";
import { probeServer } from "../src/domain/connection";
import { postSurface } from "../src/posts/job";
import { PostStore } from "../src/posts/store";
import { RawStore } from "../src/raw/client";
import { RawQueue } from "../src/raw/queue";
import { DEFAULT_SETTINGS } from "../src/shared/settings";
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

function ingestCount(body: { bodies?: { path: string }[] }): number {
  return (body.bodies ?? []).filter((row) => row.path === "/ingest").length;
}

describe("extension client against real http_server.py and mockctx", () => {
  beforeAll(start, 20000);
  afterAll(() => {
    child?.kill();
  });

  it("connects on has-new and keeps the mapped home layer", async () => {
    const ok = await probeServer({ url: base, token, room: "studio-chat", now: Date.UTC(2026, 11, 10, 17, 4) });
    expect(ok.state).toBe("connected");
    if (ok.state === "connected") {
      expect(ok.agent).toBe("forge");
      expect(ok.layerId).toBe("user:forge");
      expect(ok.scope).toBe("personal");
      expect(JSON.stringify(ok)).not.toContain(token);
    }
    const unmapped = await probeServer({ url: base, token: ghost, room: "studio-chat" });
    expect(unmapped.state).toBe("connected");
    if (unmapped.state === "connected") {
      expect(unmapped.agent).toBe("ghost");
      expect(unmapped.layerId).toBe("");
      expect(unmapped.scope).toBe("");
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

  it("saves with layer_id omitted and the server fills the home layer", async () => {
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
      thread: "home-room",
      author: "ada",
      body: "raw stays local",
      ext_id: "omit-1",
      scope: "",
      layer_id: "",
    });
    expect(status).toBe(200);
    expect(JSON.parse(sent)).not.toHaveProperty("layer_id");
    expect(JSON.parse(sent)).not.toHaveProperty("scope");
    expect(sent).not.toContain("web");
    expect(saved.queued).toBe(false);
    expect(saved.localId).toBe(1);
    expect(saved.layerId).toBe("user:forge");
    expect(saved.scope).toBe("personal");
  });

  it("posts the summary plus pointer on the reported layer, and rooms stay local", async () => {
    const before = new CtxApi({ base, token, sleep: async () => undefined, attempts: 1 });
    expect(await before.rooms()).toEqual(["home-room"]);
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
    expect(saved.localId).toBe(2);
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
    expect(await api.rooms()).toEqual(["home-room", "studio-chat"]);
    await expect(new CtxApi({ base, token: ghost, sleep: async () => undefined, attempts: 1 }).rooms()).rejects.toThrow("403");
  });

  it("two concurrent flushes ingest one waiting job once", async () => {
    const name = "flight-posts";
    const first = new PostStore(indexedDB, name);
    const second = new PostStore(indexedDB, name);
    await first.put({
      key: "flight-ext",
      externalId: "flight-ext",
      extId: "flight",
      thread: "flight-room",
      role: "user",
      raw: "flight raw",
      summary: "flight summary",
      scope: "",
      layerId: "",
      site: "claude",
      path: "/chat",
      index: 1,
      generation: 0,
      enqueuedAt: Date.now(),
      phase: "save",
      localId: null,
      pointer: null,
      status: "waiting",
      failReason: "",
      claimedAt: null,
      claimId: null,
      sentAt: null,
    });
    const rawStore = new RawStore({ base, token, queue: new RawQueue(indexedDB, () => Date.now(), "flight-raw") });
    const api = new CtxApi({ base, token, sleep: async () => undefined, attempts: 1 });
    const settings = { ...DEFAULT_SETTINGS, credential: token, serverUrl: base, thread: "flight-room", layerId: "", scope: "" as const };
    const before = ingestCount(await (await fetch(`${control}/seen`)).json());
    const [left, right] = await Promise.all([
      flushPostJobs(settings, { api, raw: rawStore, posts: first }),
      flushPostJobs(settings, { api, raw: rawStore, posts: second }),
    ]);
    expect(ingestCount(await (await fetch(`${control}/seen`)).json()) - before).toBe(1);
    expect(new Set([...left.sent, ...right.sent].map((job) => job.externalId)).size).toBe(1);
  });

  it("confirm overlapping a flush, and a double confirm, each ingest once", async () => {
    const name = "confirm-flight";
    const left = new PostStore(indexedDB, name);
    const right = new PostStore(indexedDB, name);
    const job = {
      key: "confirm-ext",
      externalId: "confirm-ext",
      extId: "confirm",
      thread: "confirm-room",
      role: "user" as const,
      raw: "confirm raw",
      summary: "confirm summary",
      scope: "" as const,
      layerId: "",
      site: "claude",
      path: "/chat",
      index: 3,
      generation: 0,
      enqueuedAt: Date.now(),
      phase: "save" as const,
      localId: null,
      pointer: null,
      status: "waiting" as const,
      failReason: "" as const,
      claimedAt: null,
      claimId: null,
      sentAt: null,
    };
    await left.put(job);
    const rawStore = new RawStore({ base, token, queue: new RawQueue(indexedDB, () => Date.now(), "confirm-raw") });
    const api = new CtxApi({ base, token, sleep: async () => undefined, attempts: 1 });
    const settings = { ...DEFAULT_SETTINGS, credential: token, serverUrl: base, thread: "confirm-room", layerId: "", scope: "" as const };
    const input = { raw: job.raw, approved: job.summary, role: job.role, extId: job.extId, externalId: job.externalId, site: job.site, path: job.path, index: job.index };
    const before = ingestCount(await (await fetch(`${control}/seen`)).json());
    const [confirmed] = await Promise.all([
      sendApprovedPost(settings, input, { api, raw: rawStore, posts: left }),
      flushPostJobs(settings, { api, raw: rawStore, posts: right }),
    ]);
    expect(confirmed.kind).toBe("posted");
    expect(ingestCount(await (await fetch(`${control}/seen`)).json()) - before).toBe(1);

    const againName = "confirm-twice";
    const a = new PostStore(indexedDB, againName);
    const b = new PostStore(indexedDB, againName);
    const second = { ...input, raw: "second raw", approved: "second summary", extId: "twice", externalId: "twice-ext" };
    const mid = ingestCount(await (await fetch(`${control}/seen`)).json());
    const [firstConfirm, secondConfirm] = await Promise.all([
      sendApprovedPost(settings, second, { api, raw: rawStore, posts: a }),
      sendApprovedPost(settings, second, { api, raw: rawStore, posts: b }),
    ]);
    expect(firstConfirm.kind).toBe("posted");
    expect(secondConfirm.kind).toBe("posted");
    expect(ingestCount(await (await fetch(`${control}/seen`)).json()) - mid).toBe(1);
  });

  it("ingests a confirm that arrives during a flush, and resolves that confirm as posted", async () => {
    let online = false;
    let releaseSave: (() => void) | undefined;
    let saveEntered: (() => void) | undefined;
    const saveEnteredP = new Promise<void>((resolve) => {
      saveEntered = resolve;
    });
    let gated = false;
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!online) throw new TypeError("down");
      if (String(input).includes("/v1/save") && !gated) {
        gated = true;
        saveEntered?.();
        await new Promise<void>((resolve) => {
          releaseSave = resolve;
        });
      }
      return fetch(input, init);
    }) as typeof fetch;
    const posts = new PostStore(indexedDB, "confirm-during-flush");
    const rawStore = new RawStore({ base, token, fetchImpl, queue: new RawQueue(indexedDB, () => Date.now(), "confirm-during-raw") });
    const api = new CtxApi({ base, token, fetchImpl, sleep: async () => undefined, attempts: 1 });
    const settings = { ...DEFAULT_SETTINGS, credential: token, serverUrl: base, thread: "during-room", layerId: "", scope: "" as const };
    const queued = await sendApprovedPost(
      settings,
      { raw: "alpha raw", approved: "alpha summary", role: "user", extId: "alpha", externalId: "during-a" },
      { api, raw: rawStore, posts },
    );
    expect(queued.kind).toBe("queued");
    online = true;
    const before = await (await fetch(`${control}/seen`)).json();
    const flushP = flushPostJobs(settings, { api, raw: rawStore, posts });
    await saveEnteredP;
    await new Promise((resolve) => setTimeout(resolve, 1));
    const confirmP = sendApprovedPost(
      settings,
      { raw: "beta raw", approved: "beta summary", role: "assistant", extId: "beta", externalId: "during-b", site: "claude", path: "/chat", index: 2 },
      { api, raw: rawStore, posts },
    );
    await new Promise((resolve) => setTimeout(resolve, 200));
    releaseSave?.();
    const [report, confirmed] = await Promise.all([flushP, confirmP]);
    expect(confirmed.kind).toBe("posted");
    expect(report.sent.map((job) => job.externalId).sort()).toEqual(["during-a", "during-b"]);
    const seen = (await (await fetch(`${control}/seen`)).json()) as { bodies: { path: string; body: Record<string, unknown> }[] };
    const ids = (seen.bodies ?? []).filter((row) => row.path === "/ingest").map((row) => String(row.body.external_id));
    const prior = ((before as { bodies?: { path: string; body: Record<string, unknown> }[] }).bodies ?? [])
      .filter((row) => row.path === "/ingest")
      .map((row) => String(row.body.external_id));
    const fresh = ids.slice(prior.length);
    expect(fresh.filter((id) => id === "during-b")).toEqual(["during-b"]);
    expect(fresh.filter((id) => id === "during-a")).toEqual(["during-a"]);
    expect(await posts.get("during-b")).toBeNull();
  });

  it("queues a post while the server is unreachable and ingests it once after flush", async () => {
    let up = false;
    const posts = new PostStore(indexedDB, "queued-post");
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!up) throw new TypeError("down");
      return fetch(input, init);
    }) as typeof fetch;
    const rawStore = new RawStore({ base, token, fetchImpl, queue: new RawQueue(indexedDB, () => Date.now(), "queued-raw") });
    const api = new CtxApi({ base, token, fetchImpl, sleep: async () => undefined, attempts: 1 });
    const settings = { ...DEFAULT_SETTINGS, credential: token, serverUrl: base, thread: "queue-room", layerId: "", scope: "" as const };
    const result = await sendApprovedPost(
      settings,
      { raw: "hello raw", approved: "hello summary", role: "user", extId: "qext", externalId: "queue-ext-1" },
      { api, raw: rawStore, posts },
    );
    expect(result.kind).toBe("queued");
    const waiting = await posts.get("queue-ext-1");
    expect(postSurface({ ingested: false, job: waiting })).toBe("queued");
    expect(postSurface({ ingested: true, job: waiting })).toBe("queued");
    const before = ingestCount(await (await fetch(`${control}/seen`)).json());
    up = true;
    const flushed = await flushPostJobs(settings, { api, raw: rawStore, posts });
    expect(flushed.sent).toHaveLength(1);
    expect(ingestCount(await (await fetch(`${control}/seen`)).json()) - before).toBe(1);
    const again = await flushPostJobs(settings, { api, raw: rawStore, posts });
    expect(again.sent).toHaveLength(0);
    expect(ingestCount(await (await fetch(`${control}/seen`)).json()) - before).toBe(1);
    expect(await posts.get("queue-ext-1")).toBeNull();
    expect(postSurface({ ingested: true, job: null })).toBe("already");
  });

  it("reclaims a dead worker's lease and posts without waiting out the two minutes", async () => {
    const posts = new PostStore(indexedDB, "dead-lease");
    const now = Date.now();
    await posts.put({
      key: "dead-ext",
      externalId: "dead-ext",
      extId: "dead",
      thread: "dead-room",
      role: "user",
      raw: "dead raw",
      summary: "dead summary",
      scope: "",
      layerId: "",
      site: "claude",
      path: "/chat",
      index: 1,
      generation: 0,
      enqueuedAt: now,
      phase: "save",
      localId: null,
      pointer: null,
      status: "waiting",
      failReason: "",
      claimedAt: now,
      claimId: "dead-worker",
      sentAt: null,
    });
    const rawStore = new RawStore({ base, token, queue: new RawQueue(indexedDB, () => Date.now(), "dead-raw") });
    const api = new CtxApi({ base, token, sleep: async () => undefined, attempts: 1 });
    const settings = { ...DEFAULT_SETTINGS, credential: token, serverUrl: base, thread: "dead-room", layerId: "", scope: "" as const };
    const before = ingestCount(await (await fetch(`${control}/seen`)).json());
    const started = Date.now();
    const report = await flushPostJobs(settings, { api, raw: rawStore, posts });
    const elapsed = Date.now() - started;
    expect(elapsed).toBeLessThan(5000);
    expect(report.sent).toHaveLength(1);
    expect(report.sent[0]?.sentAt).toEqual(expect.any(Number));
    const settled = await settleReportedPost("dead-ext", report, posts);
    expect(settled).toEqual({ kind: "posted", duplicate: false, at: report.sent[0]?.sentAt ?? null });
    expect(ingestCount(await (await fetch(`${control}/seen`)).json()) - before).toBe(1);
  });

  it("settles a canceled job as canceled and does not ingest it", async () => {
    const posts = new PostStore(indexedDB, "cancel-settle");
    await posts.put({
      key: "cancel-ext",
      externalId: "cancel-ext",
      extId: "cancel",
      thread: "cancel-room",
      role: "user",
      raw: "cancel raw",
      summary: "cancel summary",
      scope: "",
      layerId: "",
      site: "claude",
      path: "/chat",
      index: 4,
      generation: 0,
      enqueuedAt: Date.now(),
      phase: "save",
      localId: null,
      pointer: null,
      status: "waiting",
      failReason: "",
      claimedAt: null,
      claimId: null,
      sentAt: null,
    });
    await posts.complete("cancel-ext", "canceled", null);
    const rawStore = new RawStore({ base, token, queue: new RawQueue(indexedDB, () => Date.now(), "cancel-settle-raw") });
    const api = new CtxApi({ base, token, sleep: async () => undefined, attempts: 1 });
    const settings = { ...DEFAULT_SETTINGS, credential: token, serverUrl: base, thread: "cancel-room", layerId: "", scope: "" as const };
    const before = ingestCount(await (await fetch(`${control}/seen`)).json());
    const report = await flushPostJobs(settings, { api, raw: rawStore, posts });
    const settled = await settleReportedPost("cancel-ext", report, posts);
    expect(settled).toEqual({ kind: "canceled" });
    expect(report.sent).toHaveLength(0);
    expect(ingestCount(await (await fetch(`${control}/seen`)).json()) - before).toBe(0);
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
