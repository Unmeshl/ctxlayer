import { existsSync } from "node:fs";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CtxApi } from "../src/api/client";
import { cancelQueuedJob, flushPostJobs, sendApprovedPost, settleReportedPost } from "../src/background/actions";
import { probeServer } from "../src/domain/connection";
import { postSurface } from "../src/posts/job";
import { stableMessageKey } from "../src/domain/external-id";
import { bindStoredMessage, messageRef, readMessageRef, rekeyMessageRefs, rememberJob, resetMessageRefCounts, resolveMessageKey, type MessagePeer } from "../src/domain/message-ref";
import { POST_STABLE_MS, nextPillTrack, postPillReady, previewWentStale } from "../src/domain/post-ready";
import { messageSurface, PostStore } from "../src/posts/store";
import { RawStore } from "../src/raw/client";
import { RawQueue } from "../src/raw/queue";
import { DEFAULT_SETTINGS } from "../src/shared/settings";
import "fake-indexeddb/auto";

const ctxLocalDir = process.env.CTX_LOCAL_DIR?.trim() ?? "";
if (!ctxLocalDir) console.info("ctx-local-http: CTX_LOCAL_DIR is unset, skipping the real ctx-local suite");

let child: ChildProcess;
let base = "";
let token = "";
let ghost = "";
let control = "";

function pythonFor(dir: string): string {
  const venv = path.join(dir, ".venv", "bin", "python");
  return existsSync(venv) ? venv : "python3";
}

function start(dir: string): Promise<void> {
  child = spawn(pythonFor(dir), [new URL("./support/run_ctx_local.py", import.meta.url).pathname, dir], {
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

describe.skipIf(!ctxLocalDir)("extension client against real http_server.py and mockctx", () => {
  beforeAll(() => start(ctxLocalDir), 20000);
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
    const first = new PostStore( name);
    const second = new PostStore( name);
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
    const left = new PostStore( name);
    const right = new PostStore( name);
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
    const a = new PostStore( againName);
    const b = new PostStore( againName);
    const second = { ...input, raw: "second raw", approved: "second summary", extId: "twice", externalId: "twice-ext" };
    const mid = ingestCount(await (await fetch(`${control}/seen`)).json());
    const [firstConfirm, secondConfirm] = await Promise.all([
      sendApprovedPost(settings, second, { api, raw: rawStore, posts: a }),
      sendApprovedPost(settings, second, { api, raw: rawStore, posts: b }),
    ]);
    expect(firstConfirm.kind).toBe("posted");
    expect(secondConfirm.kind).toBe("posted");
    expect(ingestCount(await (await fetch(`${control}/seen`)).json()) - mid).toBe(1);

    const fiveName = "confirm-five";
    const five = { ...input, raw: "five raw", approved: "five summary", extId: "five", externalId: "five-ext" };
    const fiveBefore = ingestCount(await (await fetch(`${control}/seen`)).json());
    const fiveResults = await Promise.all(
      [0, 1, 2, 3, 4].map(() => sendApprovedPost(settings, five, { api, raw: rawStore, posts: new PostStore(fiveName) })),
    );
    expect(fiveResults.every((result) => result.kind === "posted")).toBe(true);
    expect(ingestCount(await (await fetch(`${control}/seen`)).json()) - fiveBefore).toBe(1);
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
    const posts = new PostStore( "confirm-during-flush");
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
    const flushP = flushPostJobs(settings, { api, raw: rawStore, posts, now: Date.now() + 31_000 });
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
    expect(report.sent).toHaveLength(2);
    expect(new Set(report.sent.map((job) => job.externalId)).size).toBe(2);
    const seen = (await (await fetch(`${control}/seen`)).json()) as { bodies: { path: string; body: Record<string, unknown> }[] };
    const ids = (seen.bodies ?? []).filter((row) => row.path === "/ingest").map((row) => String(row.body.external_id));
    const prior = ((before as { bodies?: { path: string; body: Record<string, unknown> }[] }).bodies ?? [])
      .filter((row) => row.path === "/ingest")
      .map((row) => String(row.body.external_id));
    const fresh = ids.slice(prior.length);
    expect(fresh).toHaveLength(2);
    expect(new Set(fresh).size).toBe(2);
    expect((await posts.list()).some((job) => job.messageKey === "during-b")).toBe(false);
  });

  it("queues a post while the server is unreachable and ingests it once after flush", async () => {
    let up = false;
    const posts = new PostStore( "queued-post");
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
    const waiting = (await posts.list()).find((job) => job.messageKey === "queue-ext-1") ?? null;
    expect(postSurface({ ingested: false, job: waiting })).toBe("queued");
    expect(postSurface({ ingested: true, job: waiting })).toBe("queued");
    const before = ingestCount(await (await fetch(`${control}/seen`)).json());
    up = true;
    const flushed = await flushPostJobs(settings, { api, raw: rawStore, posts, now: Date.now() + 31_000 });
    expect(flushed.sent).toHaveLength(1);
    expect(ingestCount(await (await fetch(`${control}/seen`)).json()) - before).toBe(1);
    const again = await flushPostJobs(settings, { api, raw: rawStore, posts });
    expect(again.sent).toHaveLength(0);
    expect(ingestCount(await (await fetch(`${control}/seen`)).json()) - before).toBe(1);
    expect((await posts.list()).some((job) => job.messageKey === "queue-ext-1")).toBe(false);
    expect(postSurface({ ingested: true, job: null })).toBe("already");
  });

  it("cancel during a slow ingest is already posted, and cancel before ingest is not sent", async () => {
    const posts = new PostStore("slow-cancel");
    const other = new PostStore("slow-cancel");
    let ingestStarted: () => void = () => undefined;
    const started = new Promise<void>((resolve) => {
      ingestStarted = resolve;
    });
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes("/ingest")) {
        ingestStarted();
        await new Promise((resolve) => setTimeout(resolve, 700));
      }
      return fetch(input, init);
    }) as typeof fetch;
    await posts.put({
      key: "slow-ext",
      externalId: "slow-ext",
      extId: "slow",
      thread: "slow-room",
      role: "user",
      raw: "slow raw",
      summary: "slow summary",
      scope: "",
      layerId: "",
      site: "claude",
      path: "/chat",
      index: 8,
      generation: 0,
      enqueuedAt: Date.now(),
      phase: "save",
      localId: null,
      pointer: null,
      status: "waiting",
      failReason: "",
      sentAt: null,
    });
    const rawStore = new RawStore({ base, token, fetchImpl, queue: new RawQueue(indexedDB, () => Date.now(), "slow-raw") });
    const api = new CtxApi({ base, token, fetchImpl, sleep: async () => undefined, attempts: 1 });
    const settings = { ...DEFAULT_SETTINGS, credential: token, serverUrl: base, thread: "slow-room", layerId: "", scope: "" as const };
    const before = ingestCount(await (await fetch(`${control}/seen`)).json());
    const flushP = flushPostJobs(settings, { api, raw: rawStore, posts });
    await started;
    await new Promise((resolve) => setTimeout(resolve, 150));
    const raced = await cancelQueuedJob(other, "slow-ext");
    await flushP;
    expect(raced.kind).toBe("already_posted");
    if (raced.kind === "already_posted") expect(raced.at).toEqual(expect.any(Number));
    expect(ingestCount(await (await fetch(`${control}/seen`)).json()) - before).toBe(1);

    const early = new PostStore("early-cancel");
    await early.put({
      key: "early-ext",
      externalId: "early-ext",
      extId: "early",
      thread: "early-room",
      role: "user",
      raw: "early raw",
      summary: "early summary",
      scope: "",
      layerId: "",
      site: "claude",
      path: "/chat",
      index: 9,
      generation: 0,
      enqueuedAt: Date.now(),
      phase: "save",
      localId: null,
      pointer: null,
      status: "waiting",
      failReason: "",
      sentAt: null,
    });
    const earlyRaw = new RawStore({ base, token, queue: new RawQueue(indexedDB, () => Date.now(), "early-raw") });
    const earlyApi = new CtxApi({ base, token, sleep: async () => undefined, attempts: 1 });
    const earlySettings = { ...settings, thread: "early-room" };
    const mid = ingestCount(await (await fetch(`${control}/seen`)).json());
    const canceled = await cancelQueuedJob(early, "early-ext");
    await early.complete("early-ext", "sent", 1);
    expect((await early.endOf("early-ext"))?.outcome).toBe("canceled");
    const report = await flushPostJobs(earlySettings, { api: earlyApi, raw: earlyRaw, posts: early });
    expect(canceled.kind).toBe("canceled");
    expect(report.sent).toHaveLength(0);
    expect(ingestCount(await (await fetch(`${control}/seen`)).json()) - mid).toBe(0);
  });

  it("records an expired job and keeps a sent job after a new store opens", async () => {
    const posts = new PostStore("expire-keep");
    const enqueuedAt = Date.now() - 25 * 60 * 60 * 1000;
    await posts.put({
      key: "old-ext",
      externalId: "old-ext",
      extId: "old",
      thread: "old-room",
      role: "user",
      raw: "old raw",
      summary: "old summary",
      scope: "",
      layerId: "",
      site: "claude",
      path: "/chat",
      index: 1,
      generation: 0,
      enqueuedAt,
      phase: "save",
      localId: null,
      pointer: null,
      status: "waiting",
      failReason: "",
      sentAt: null,
    });
    const rawStore = new RawStore({ base, token, queue: new RawQueue(indexedDB, () => Date.now(), "old-raw") });
    const api = new CtxApi({ base, token, sleep: async () => undefined, attempts: 1 });
    const settings = { ...DEFAULT_SETTINGS, credential: token, serverUrl: base, thread: "old-room", layerId: "", scope: "" as const };
    const before = ingestCount(await (await fetch(`${control}/seen`)).json());
    const report = await flushPostJobs(settings, { api, raw: rawStore, posts, now: Date.now() });
    expect(report.expired).toHaveLength(1);
    expect((await posts.endOf("old-ext"))?.outcome).toBe("expired");
    expect(ingestCount(await (await fetch(`${control}/seen`)).json()) - before).toBe(0);

    const kept = new PostStore("reload-sent");
    await sendApprovedPost(
      { ...settings, thread: "reload-room" },
      { raw: "reload raw", approved: "reload summary", role: "user", extId: "reload", externalId: "reload-ext" },
      { api, raw: new RawStore({ base, token, queue: new RawQueue(indexedDB, () => Date.now(), "reload-raw") }), posts: kept },
    );
    const reopened = new PostStore("reload-sent");
    const end = (await reopened.load()).records.find((item) => item.messageKey === "reload-ext" && item.outcome === "sent");
    expect(end?.outcome).toBe("sent");
    expect(end?.at).toEqual(expect.any(Number));
  });

  it("settles a canceled job as canceled and does not ingest it", async () => {
    const posts = new PostStore( "cancel-settle");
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

  it("retries a failed job during another ingest without posting that job twice", async () => {
    const posts = new PostStore("retry-during");
    let ingestStarted: () => void = () => undefined;
    const started = new Promise<void>((resolve) => {
      ingestStarted = resolve;
    });
    const counts = new Map<string, number>();
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/ingest")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { external_id?: string };
        const id = body.external_id ?? "";
        counts.set(id, (counts.get(id) ?? 0) + 1);
        if (id === "retry-x") {
          ingestStarted();
          await new Promise((resolve) => setTimeout(resolve, 400));
        }
      }
      return fetch(input, init);
    }) as typeof fetch;
    const baseJob = {
      thread: "retry-room",
      role: "user" as const,
      scope: "" as const,
      layerId: "",
      site: "claude",
      path: "/chat",
      generation: 0,
      localId: null,
      pointer: null,
      failReason: "" as const,
      sentAt: null,
      enqueuedAt: Date.now(),
    };
    await posts.put({ ...baseJob, key: "retry-x", externalId: "retry-x", extId: "retry-x", raw: "x raw", summary: "x summary", index: 1, phase: "save", status: "waiting" });
    await posts.put({ ...baseJob, key: "retry-y", externalId: "retry-y", extId: "retry-y", raw: "y raw", summary: "y summary", index: 2, phase: "save", status: "failed", failReason: "rejected" });
    const rawStore = new RawStore({ base, token, fetchImpl, queue: new RawQueue(indexedDB, () => Date.now(), "retry-raw") });
    const api = new CtxApi({ base, token, fetchImpl, sleep: async () => undefined, attempts: 1 });
    const settings = { ...DEFAULT_SETTINGS, credential: token, serverUrl: base, thread: "retry-room", layerId: "", scope: "" as const };
    const flushP = flushPostJobs(settings, { api, raw: rawStore, posts });
    await started;
    await posts.markWaiting("retry-y");
    await flushP;
    expect(counts.get("retry-x") ?? 0).toBe(1);
    expect((await posts.list()).some((job) => job.key === "retry-x")).toBe(false);
  });

  it("posts again after cancel, and post again drops the expired sibling", async () => {
    const posts = new PostStore("post-again");
    await posts.put({
      key: "again-ext",
      externalId: "again-ext",
      extId: "again",
      thread: "again-room",
      role: "user",
      raw: "again raw",
      summary: "again summary",
      scope: "",
      layerId: "",
      site: "claude",
      path: "/chat",
      index: 3,
      generation: 0,
      enqueuedAt: Date.now(),
      phase: "save",
      localId: null,
      pointer: null,
      status: "waiting",
      failReason: "",
      sentAt: null,
    });
    const rawStore = new RawStore({ base, token, queue: new RawQueue(indexedDB, () => Date.now(), "again-raw") });
    const api = new CtxApi({ base, token, sleep: async () => undefined, attempts: 1 });
    const settings = { ...DEFAULT_SETTINGS, credential: token, serverUrl: base, thread: "again-room", layerId: "", scope: "" as const };
    await cancelQueuedJob(posts, "again-ext");
    const before = ingestCount(await (await fetch(`${control}/seen`)).json());
    const posted = await sendApprovedPost(
      settings,
      { raw: "again raw", approved: "again summary", role: "user", extId: "again", externalId: "again-ext", site: "claude", path: "/chat", index: 3, generation: 0 },
      { api, raw: rawStore, posts },
    );
    expect(posted.kind).toBe("posted");
    expect(ingestCount(await (await fetch(`${control}/seen`)).json()) - before).toBe(1);

    const expired = new PostStore("drop-expired");
    await expired.put({
      key: "old-sib",
      externalId: "old-sib",
      extId: "old-sib",
      thread: "sib-room",
      role: "user",
      raw: "sib raw",
      summary: "sib summary",
      scope: "",
      layerId: "",
      site: "claude",
      path: "/chat",
      index: 4,
      generation: 0,
      enqueuedAt: Date.now() - 25 * 60 * 60 * 1000,
      phase: "save",
      localId: null,
      pointer: null,
      status: "waiting",
      failReason: "",
      sentAt: null,
    });
    const sibRaw = new RawStore({ base, token, queue: new RawQueue(indexedDB, () => Date.now(), "sib-raw") });
    const sibApi = new CtxApi({ base, token, sleep: async () => undefined, attempts: 1 });
    await flushPostJobs({ ...settings, thread: "sib-room" }, { api: sibApi, raw: sibRaw, posts: expired, now: Date.now() });
    expect((await expired.list()).some((job) => job.status === "expired")).toBe(true);
    await sendApprovedPost(
      { ...settings, thread: "sib-room" },
      { raw: "sib raw", approved: "sib again", role: "user", extId: "sib2", externalId: "sib-gen-1", site: "claude", path: "/chat", index: 4, generation: 1 },
      { api: sibApi, raw: sibRaw, posts: expired },
    );
    expect((await expired.list()).filter((job) => job.status === "expired")).toEqual([]);
  });

  it("posts two messages in one conversation once each, with distinct job ids", async () => {
    const conv = "https://claude.ai/chat/11111111-2222-4333-8444-555555555555";
    const keyA = await stableMessageKey({ site: "claude", url: conv, text: "alpha", siteMessageId: "msg-a" });
    const keyB = await stableMessageKey({ site: "claude", url: conv, text: "beta", siteMessageId: "msg-b" });
    const idLess = await stableMessageKey({ site: "claude", url: conv, text: "only once", role: "assistant" });
    const twin = await stableMessageKey({ site: "claude", url: conv, text: "only once", role: "assistant" });
    const userYes = await stableMessageKey({ site: "claude", url: conv, text: "yes", role: "user" });
    const assistantYes = await stableMessageKey({ site: "claude", url: conv, text: "yes", role: "assistant" });
    expect(keyA).toBe("claude\u001fmsg-a");
    expect(keyB).toBe("claude\u001fmsg-b");
    const parts = idLess.split("\u001f");
    expect(parts).toHaveLength(4);
    expect(parts[0]).toBe("claude");
    expect(parts[1]).toBe("/chat/11111111-2222-4333-8444-555555555555");
    expect(parts[2]).toBe("assistant");
    expect(parts[3]).toMatch(/^[0-9a-f]{64}$/);
    expect(twin).toBe(idLess);
    expect(userYes).not.toBe(assistantYes);
    expect(userYes.split("\u001f")[2]).toBe("user");
    const posts = new PostStore("two-messages");
    const rawStore = new RawStore({ base, token, queue: new RawQueue(indexedDB, () => Date.now(), "two-raw") });
    const api = new CtxApi({ base, token, sleep: async () => undefined, attempts: 1 });
    const settings = { ...DEFAULT_SETTINGS, credential: token, serverUrl: base, thread: "two-room", layerId: "", scope: "" as const };
    const before = ingestCount(await (await fetch(`${control}/seen`)).json());
    const post = (messageKey: string, raw: string) =>
      sendApprovedPost(
        settings,
        { raw, approved: `${raw} summary`, role: "user", extId: "ignored", externalId: messageKey, messageKey, site: "claude", path: "/chat/11111111-2222-4333-8444-555555555555", index: 0 },
        { api, raw: rawStore, posts },
      );
    expect((await post(keyA, "alpha")).kind).toBe("posted");
    expect((await post(keyB, "beta")).kind).toBe("posted");
    const seen = (await (await fetch(`${control}/seen`)).json()) as { bodies?: { path: string; body: Record<string, unknown> }[] };
    const ids = (seen.bodies ?? []).filter((row) => row.path === "/ingest").map((row) => String(row.body.external_id));
    const fresh = ids.slice(ids.length - (ingestCount(seen) - before));
    expect(fresh).toHaveLength(2);
    expect(new Set(fresh).size).toBe(2);
    expect(fresh.every((id) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))).toBe(true);
    expect(fresh.some((id) => keyA.startsWith(id) || keyB.startsWith(id))).toBe(false);
  });

  it("rekeys an id-less job when /new becomes a conversation, and cancel sends nothing", async () => {
    const posts = new PostStore("rekey-new");
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes("/ingest") || String(input).includes("/v1/save")) throw new Error("down");
      return fetch(input, init);
    }) as typeof fetch;
    const rawStore = new RawStore({ base, token, fetchImpl, queue: new RawQueue(indexedDB, () => Date.now(), "rekey-raw") });
    const api = new CtxApi({ base, token, fetchImpl, sleep: async () => undefined, attempts: 1 });
    const settings = { ...DEFAULT_SETTINGS, credential: token, serverUrl: base, thread: "rekey-room", layerId: "", scope: "" as const };
    const from = await stableMessageKey({ site: "claude", url: "https://claude.ai/new", text: "Hello", role: "user" });
    const to = await stableMessageKey({ site: "claude", url: "https://claude.ai/chat/11111111-2222-4333-8444-555555555555", text: "Hello", role: "user" });
    expect(from).not.toBe(to);
    const before = ingestCount(await (await fetch(`${control}/seen`)).json());
    expect((await sendApprovedPost(
      settings,
      { raw: "Hello", approved: "Hello summary", role: "user", extId: "x", externalId: from, messageKey: from, pageId: "tab-1", site: "claude", path: "/new", index: 0 },
      { api, raw: rawStore, posts },
    )).kind).toBe("queued");
    expect(await posts.rekey({ site: "claude", fromPath: "/new", toPath: "/chat/11111111-2222-4333-8444-555555555555", pageId: "tab-1" })).toBe(1);
    expect((await posts.list())[0]?.messageKey).toBe(to);
    expect((await cancelQueuedJob(posts, to)).kind).toBe("canceled");
    expect(await posts.waiting()).toEqual([]);
    expect((await cancelQueuedJob(posts, from)).kind).toBe("not_found");
    expect(ingestCount(await (await fetch(`${control}/seen`)).json()) - before).toBe(0);
  });

  it("treats identical text in one conversation as one post", async () => {
    resetMessageRefCounts();
    const url = "https://claude.ai/chat/11111111-2222-4333-8444-555555555555";
    const ask = {} as Element;
    const other = {} as Element;
    const a = {} as Element;
    const b = {} as Element;
    const above = {} as Element;
    const thread = [
      { element: ask, text: "ask one" },
      { element: a, text: "OK" },
      { element: other, text: "ask two" },
      { element: b, text: "OK" },
    ];
    const refA = await messageRef(a, { site: "claude", url, siteMessageId: null, text: "OK", role: "assistant", peers: thread });
    const refB = await messageRef(b, { site: "claude", url, siteMessageId: null, text: "OK", role: "assistant", peers: thread });
    expect(refA.key).toBe(refB.key);
    const withHistory = [{ element: above, text: "older note" }, ...thread];
    expect((await messageRef(a, { site: "claude", url, siteMessageId: null, text: "OK", role: "assistant", peers: withHistory })).key).toBe(refA.key);
    expect((await messageRef(b, { site: "claude", url, siteMessageId: null, text: "OK", role: "assistant", peers: withHistory })).key).toBe(refB.key);
    const posts = new PostStore("two-ok");
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes("/ingest") || String(input).includes("/v1/save")) throw new Error("down");
      return fetch(input, init);
    }) as typeof fetch;
    const rawStore = new RawStore({ base, token, fetchImpl, queue: new RawQueue(indexedDB, () => Date.now(), "two-ok-raw") });
    const api = new CtxApi({ base, token, fetchImpl, sleep: async () => undefined, attempts: 1 });
    const settings = { ...DEFAULT_SETTINGS, credential: token, serverUrl: base, thread: "ok-room", layerId: "", scope: "" as const };
    const before = ingestCount(await (await fetch(`${control}/seen`)).json());
    const post = (messageKey: string) =>
      sendApprovedPost(settings, { raw: "OK", approved: "OK summary", role: "assistant", extId: "x", externalId: messageKey, messageKey, site: "claude", path: "/chat/11111111-2222-4333-8444-555555555555", index: 0 }, { api, raw: rawStore, posts });
    expect((await post(refA.key)).kind).toBe("queued");
    expect(messageSurface(await posts.load(), refB.key)).toBe("queued");
    expect((await cancelQueuedJob(posts, refB.key)).kind).toBe("canceled");
    expect(await posts.waiting()).toEqual([]);
    expect(ingestCount(await (await fetch(`${control}/seen`)).json()) - before).toBe(0);

    const online = new PostStore("two-ok-up");
    const upRaw = new RawStore({ base, token, queue: new RawQueue(indexedDB, () => Date.now(), "two-ok-up-raw") });
    const upApi = new CtxApi({ base, token, sleep: async () => undefined, attempts: 1 });
    const upBefore = ingestCount(await (await fetch(`${control}/seen`)).json());
    expect((await sendApprovedPost(settings, { raw: "OK", approved: "OK summary", role: "assistant", extId: "x", externalId: refA.key, messageKey: refA.key, site: "claude", path: "/chat/11111111-2222-4333-8444-555555555555", index: 1 }, { api: upApi, raw: upRaw, posts: online })).kind).toBe("posted");
    expect((await sendApprovedPost(settings, { raw: "OK", approved: "OK summary", role: "assistant", extId: "x", externalId: refB.key, messageKey: refB.key, site: "claude", path: "/chat/11111111-2222-4333-8444-555555555555", index: 2 }, { api: upApi, raw: upRaw, posts: online })).kind).toBe("posted");
    expect(messageSurface(await online.load(), refB.key)).toBe("posted");
    expect(ingestCount(await (await fetch(`${control}/seen`)).json()) - upBefore).toBe(1);

    const fresh = {} as Element;
    const created = await messageRef(fresh, { site: "claude", url: "https://claude.ai/new", siteMessageId: null, text: "Hello", role: "user" });
    const original = created.key;
    const rekeyPosts = new PostStore("toast-rekey");
    expect((await sendApprovedPost(settings, { raw: "Hello", approved: "Hello summary", role: "user", extId: "x", externalId: original, messageKey: original, pageId: "tab-9", site: "claude", path: "/new", index: 0 }, { api, raw: rawStore, posts: rekeyPosts })).kind).toBe("queued");
    const toPath = "/chat/11111111-2222-4333-8444-555555555555";
    expect(rekeyMessageRefs([fresh], { site: "claude", fromPath: "/new", toPath })).toBe(1);
    expect(await rekeyPosts.rekey({ site: "claude", fromPath: "/new", toPath, pageId: "tab-9" })).toBe(1);
    const toastKey = readMessageRef(fresh)?.key ?? "";
    expect(toastKey).not.toBe(original);
    expect(toastKey.split("\u001f")[1]).toBe(toPath);
    expect((await cancelQueuedJob(rekeyPosts, toastKey)).kind).toBe("canceled");
    expect(await rekeyPosts.waiting()).toEqual([]);
    expect(ingestCount(await (await fetch(`${control}/seen`)).json()) - before).toBe(1);
  });

  it("reclaims an id-less key when the site renders the message again", async () => {
    resetMessageRefCounts();
    const url = "https://claude.ai/chat/11111111-2222-4333-8444-555555555555";
    const live = new Set<Element>();
    const make = (text: string): Element => {
      const element = { get isConnected() { return live.has(element); } } as Element;
      live.add(element);
      return element;
    };
    const drop = (element: Element) => {
      live.delete(element);
    };
    const see = (element: Element, text: string, peers: MessagePeer[]) =>
      messageRef(element, { site: "claude", url, siteMessageId: null, text, role: "assistant", peers });
    let up = false;
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!up && (String(input).includes("/ingest") || String(input).includes("/v1/save"))) throw new Error("down");
      return fetch(input, init);
    }) as typeof fetch;
    const rawStore = new RawStore({ base, token, fetchImpl, queue: new RawQueue(indexedDB, () => Date.now(), "rerender-raw") });
    const api = new CtxApi({ base, token, fetchImpl, sleep: async () => undefined, attempts: 1 });
    const settings = { ...DEFAULT_SETTINGS, credential: token, serverUrl: base, thread: "rerender-room", layerId: "", scope: "" as const };
    const post = (posts: PostStore, messageKey: string, raw: string) =>
      sendApprovedPost(settings, { raw, approved: `${raw} summary`, role: "assistant", extId: "x", externalId: messageKey, messageKey, site: "claude", path: "/chat/11111111-2222-4333-8444-555555555555", index: 0 }, { api, raw: rawStore, posts });

    up = true;
    const first = make("Hello");
    const firstRef = await see(first, "Hello", [{ element: first, text: "Hello" }]);
    const posted = new PostStore("rerender-posted");
    const beforePosted = ingestCount(await (await fetch(`${control}/seen`)).json());
    expect((await post(posted, firstRef.key, "Hello")).kind).toBe("posted");
    drop(first);
    const again = make("Hello");
    const againRef = await see(again, "Hello", [{ element: again, text: "Hello" }]);
    expect(againRef.key).toBe(firstRef.key);
    expect((await post(posted, againRef.key, "Hello")).kind).toBe("posted");
    expect(ingestCount(await (await fetch(`${control}/seen`)).json()) - beforePosted).toBe(1);

    up = false;
    const queuedEl = make("Queued");
    const queuedRef = await see(queuedEl, "Queued", [{ element: queuedEl, text: "Queued" }]);
    const queued = new PostStore("rerender-queued");
    expect((await post(queued, queuedRef.key, "Queued")).kind).toBe("queued");
    drop(queuedEl);
    const queuedNext = make("Queued");
    const queuedNextRef = await see(queuedNext, "Queued", [{ element: queuedNext, text: "Queued" }]);
    expect(queuedNextRef.key).toBe(queuedRef.key);
    expect((await post(queued, queuedNextRef.key, "Queued")).kind).toBe("queued");
    expect(await queued.waiting()).toHaveLength(1);
    up = true;
    const beforeQueued = ingestCount(await (await fetch(`${control}/seen`)).json());
    const flushed = await flushPostJobs(settings, { api, raw: rawStore, posts: queued, now: Date.now() + 31_000 });
    expect(flushed.sent).toHaveLength(1);
    expect(ingestCount(await (await fetch(`${control}/seen`)).json()) - beforeQueued).toBe(1);

    up = true;
    const left = make("OK");
    const right = make("OK");
    const pair = [{ element: left, text: "OK" }, { element: right, text: "OK" }];
    const leftRef = await see(left, "OK", pair);
    const rightRef = await see(right, "OK", pair);
    expect(leftRef.key).toBe(rightRef.key);
    drop(left);
    const rightAlone = await see(right, "OK", [{ element: right, text: "OK" }]);
    expect(rightAlone.key).toBe(leftRef.key);
    const both = new PostStore("rerender-pair");
    const beforeBoth = ingestCount(await (await fetch(`${control}/seen`)).json());
    expect((await post(both, leftRef.key, "OK")).kind).toBe("posted");
    expect((await post(both, rightRef.key, "OK")).kind).toBe("posted");
    expect(messageSurface(await both.load(), rightRef.key)).toBe("posted");
    expect(ingestCount(await (await fetch(`${control}/seen`)).json()) - beforeBoth).toBe(1);
    const history = make("older note");
    const prompt = make("ask");
    const alone = [{ element: prompt, text: "ask" }, { element: right, text: "OK" }];
    const withHistory = [{ element: history, text: "older note" }, ...alone];
    expect((await see(right, "OK", alone)).key).toBe(rightRef.key);
    expect((await see(right, "OK", withHistory)).key).toBe(rightRef.key);

    up = false;
    const waitingEl = make("Hold");
    const waitingRef = await see(waitingEl, "Hold", [{ element: waitingEl, text: "Hold" }]);
    const waitingPosts = new PostStore("rerender-cancel");
    const beforeCancel = ingestCount(await (await fetch(`${control}/seen`)).json());
    expect((await post(waitingPosts, waitingRef.key, "Hold")).kind).toBe("queued");
    drop(waitingEl);
    const waitingNext = make("Hold");
    const waitingNextRef = await see(waitingNext, "Hold", [{ element: waitingNext, text: "Hold" }]);
    expect(waitingNextRef.key).toBe(waitingRef.key);
    expect((await cancelQueuedJob(waitingPosts, waitingNextRef.key)).kind).toBe("canceled");
    expect(await waitingPosts.waiting()).toEqual([]);
    expect(ingestCount(await (await fetch(`${control}/seen`)).json()) - beforeCancel).toBe(0);

    up = true;
    const away = make("Back");
    const awayRef = await see(away, "Back", [{ element: away, text: "Back" }]);
    const awayPosts = new PostStore("rerender-away");
    const beforeAway = ingestCount(await (await fetch(`${control}/seen`)).json());
    expect((await post(awayPosts, awayRef.key, "Back")).kind).toBe("posted");
    drop(away);
    const returned = make("Back");
    const returnedRef = await see(returned, "Back", [{ element: returned, text: "Back" }]);
    expect(returnedRef.key).toBe(awayRef.key);
    expect((await post(awayPosts, returnedRef.key, "Back")).kind).toBe("posted");
    expect(ingestCount(await (await fetch(`${control}/seen`)).json()) - beforeAway).toBe(1);

    const stream = make("QA partial");
    const partial = await see(stream, "QA partial", [{ element: stream, text: "QA partial" }]);
    const grown = await see(stream, "QA partial PLUS FINAL", [{ element: stream, text: "QA partial PLUS FINAL" }]);
    expect(grown.key).not.toBe(partial.key);
    const firstSight = nextPillTrack(undefined, "QA partial", 0);
    expect(postPillReady(firstSight, 0, false, true)).toBe(false);
    const edited = nextPillTrack(firstSight, "QA partial PLUS FINAL", 200);
    expect(postPillReady(edited, 200, false, true)).toBe(false);
    expect(postPillReady(edited, 200 + POST_STABLE_MS, false, true)).toBe(true);
    expect(previewWentStale("QA partial", "QA partial PLUS FINAL")).toBe(true);
    const streamPosts = new PostStore("stream-final");
    const beforeStream = ingestCount(await (await fetch(`${control}/seen`)).json());
    expect((await post(streamPosts, grown.key, "QA partial PLUS FINAL")).kind).toBe("posted");
    expect(await streamPosts.list()).toHaveLength(0);
    const seen = (await (await fetch(`${control}/seen`)).json()) as { bodies?: { path: string; body: Record<string, unknown> }[] };
    const ingests = (seen.bodies ?? []).filter((row) => row.path === "/ingest").map((row) => JSON.stringify(row.body));
    expect(ingests.some((body) => body.includes("QA partial PLUS FINAL"))).toBe(true);
    expect(ingestCount(await (await fetch(`${control}/seen`)).json()) - beforeStream).toBe(1);
  });

  it("keeps keys when a re-render overlaps, reverses, or removes a different reply", async () => {
    resetMessageRefCounts();
    const url = "https://claude.ai/chat/11111111-2222-4333-8444-555555555555";
    const live = new Set<Element>();
    const make = (text: string): Element => {
      const element = { get isConnected() { return live.has(element); } } as Element;
      live.add(element);
      return element;
    };
    const drop = (element: Element) => {
      live.delete(element);
    };
    const see = (element: Element, text: string, peers: MessagePeer[]) =>
      messageRef(element, { site: "claude", url, siteMessageId: null, text, role: "assistant", peers });
    const prompt = make("ask");
    const oldB = make("OK");
    const original = await see(oldB, "OK", [{ element: prompt, text: "ask" }, { element: oldB, text: "OK" }]);
    const copy = make("OK");
    const during = await see(copy, "OK", [{ element: prompt, text: "ask" }, { element: oldB, text: "OK" }, { element: copy, text: "OK" }]);
    expect(during.key).toBe(original.key);
    drop(oldB);
    const settled = await see(copy, "OK", [{ element: prompt, text: "ask" }, { element: copy, text: "OK" }]);
    expect(settled.key).toBe(original.key);

    const askA = make("ask A");
    const replyA = make("Yes");
    const replyB = make("No");
    const both = [
      { element: askA, text: "ask A" },
      { element: replyA, text: "Yes" },
      { element: replyB, text: "No" },
    ];
    const keyA = await see(replyA, "Yes", both);
    const keyB = await see(replyB, "No", both);
    expect(keyA.key).not.toBe(keyB.key);
    drop(askA);
    const replyB2 = make("No");
    const afterDelete = await see(replyB2, "No", [{ element: replyA, text: "Yes" }, { element: replyB2, text: "No" }]);
    expect(afterDelete.key).toBe(keyB.key);
    expect(afterDelete.key).not.toBe(keyA.key);

    const againPrompt = make("ask");
    const first = make("Yes");
    const second = make("No");
    const ordered = [{ element: againPrompt, text: "ask" }, { element: first, text: "Yes" }, { element: second, text: "No" }];
    const fullA = await see(first, "Yes", ordered);
    const fullB = await see(second, "No", ordered);
    const lateA = make("Yes");
    const lateB = make("No");
    await see(lateB, "No", [{ element: againPrompt, text: "ask" }, { element: lateB, text: "No" }]);
    const reversed = [{ element: againPrompt, text: "ask" }, { element: lateB, text: "No" }, { element: lateA, text: "Yes" }];
    expect((await see(lateA, "Yes", reversed)).key).toBe(fullA.key);
    expect((await see(lateB, "No", reversed)).key).toBe(fullB.key);

    const here = make("Nav");
    const hereKey = await see(here, "Nav", [{ element: here, text: "Nav" }]);
    const queried = await messageRef(here, { site: "claude", url: `${url}?x=1#h`, siteMessageId: null, text: "Nav", role: "assistant" });
    expect(queried.key).toBe(hereKey.key);
    const elsewhere = await messageRef({} as Element, { site: "claude", url: "https://claude.ai/chat/other-chat", siteMessageId: null, text: "Nav", role: "assistant" });
    expect(elsewhere.key).not.toBe(hereKey.key);
  });

  it("keeps one job when the text above changes, and when a queued reply grows", async () => {
    resetMessageRefCounts();
    const url = "https://claude.ai/chat/11111111-2222-4333-8444-555555555555";
    const path = "/chat/11111111-2222-4333-8444-555555555555";
    const prompt = {} as Element;
    const reply = {} as Element;
    const see = (element: Element, text: string, peers: MessagePeer[]) =>
      messageRef(element, { site: "claude", url, siteMessageId: null, text, role: "assistant", peers });
    const basePeers = [{ element: prompt, text: "ask" }, { element: reply, text: "answer" }];
    const key = await see(reply, "answer", basePeers);
    const edited = await see(reply, "answer", [{ element: prompt, text: "ask edited" }, { element: reply, text: "answer" }]);
    const inserted = await see(reply, "answer", [{ element: {} as Element, text: "between" }, { element: prompt, text: "ask" }, { element: reply, text: "answer" }]);
    const deleted = await see(reply, "answer", [{ element: reply, text: "answer" }]);
    const history = await see(reply, "answer", [{ element: {} as Element, text: "older" }, ...basePeers]);
    expect(edited.key).toBe(key.key);
    expect(inserted.key).toBe(key.key);
    expect(deleted.key).toBe(key.key);
    expect(history.key).toBe(key.key);

    let up = true;
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!up && (String(input).includes("/ingest") || String(input).includes("/v1/save"))) throw new Error("down");
      return fetch(input, init);
    }) as typeof fetch;
    const rawStore = new RawStore({ base, token, fetchImpl, queue: new RawQueue(indexedDB, () => Date.now(), "neighbour-raw") });
    const api = new CtxApi({ base, token, fetchImpl, sleep: async () => undefined, attempts: 1 });
    const settings = { ...DEFAULT_SETTINGS, credential: token, serverUrl: base, thread: "neighbour-room", layerId: "", scope: "" as const };
    const send = (posts: PostStore, messageKey: string, raw: string) =>
      sendApprovedPost(settings, { raw, approved: `${raw} summary`, role: "assistant", extId: "x", externalId: messageKey, messageKey, site: "claude", path, index: 0 }, { api, raw: rawStore, posts });

    const posted = new PostStore("neighbour-posted");
    const beforePosted = ingestCount(await (await fetch(`${control}/seen`)).json());
    expect((await send(posted, key.key, "answer")).kind).toBe("posted");
    expect((await send(posted, edited.key, "answer")).kind).toBe("posted");
    expect(ingestCount(await (await fetch(`${control}/seen`)).json()) - beforePosted).toBe(1);

    up = false;
    const queued = new PostStore("neighbour-queued");
    const beforeQueued = ingestCount(await (await fetch(`${control}/seen`)).json());
    expect((await send(queued, key.key, "answer")).kind).toBe("queued");
    expect(messageSurface(await queued.load(), history.key)).toBe("queued");
    expect((await cancelQueuedJob(queued, deleted.key)).kind).toBe("canceled");
    expect(await queued.waiting()).toEqual([]);
    expect(ingestCount(await (await fetch(`${control}/seen`)).json()) - beforeQueued).toBe(0);

    const grownEl = {} as Element;
    const partial = await see(grownEl, "partial", [{ element: grownEl, text: "partial" }]);
    rememberJob(grownEl, partial.key);
    const grown = await see(grownEl, "partial PLUS FINAL", [{ element: grownEl, text: "partial PLUS FINAL" }]);
    expect(grown.key).not.toBe(partial.key);
    expect(resolveMessageKey(grownEl, grown.key, new Set([partial.key]))).toBe(partial.key);
    const grownPosts = new PostStore("neighbour-grown");
    expect((await send(grownPosts, partial.key, "partial")).kind).toBe("queued");
    expect((await send(grownPosts, resolveMessageKey(grownEl, grown.key, new Set([partial.key])), "partial PLUS FINAL")).kind).toBe("queued");
    expect(await grownPosts.waiting()).toHaveLength(1);
    expect((await grownPosts.waiting())[0]?.raw).toBe("partial");
    up = true;
    const beforeGrown = ingestCount(await (await fetch(`${control}/seen`)).json());
    const flushed = await flushPostJobs(settings, { api, raw: rawStore, posts: grownPosts, now: Date.now() + 31_000 });
    expect(flushed.sent).toHaveLength(1);
    expect(flushed.sent[0]?.raw).toBe("partial");
    const seen = (await (await fetch(`${control}/seen`)).json()) as { bodies?: { path: string; body: Record<string, unknown> }[] };
    const bodies = (seen.bodies ?? []).filter((row) => row.path === "/ingest").map((row) => JSON.stringify(row.body));
    expect(bodies.some((body) => body.includes("partial") && !body.includes("PLUS FINAL"))).toBe(true);
    expect(ingestCount(seen) - beforeGrown).toBe(1);
  });

  it("binds a grown reply after re-render or reload, and keeps a user yes off the assistant", async () => {
    const url = "https://chatgpt.com/c/11111111-2222-4333-8444-555555555555";
    const path = "/c/11111111-2222-4333-8444-555555555555";
    const partialKey = await stableMessageKey({ site: "chatgpt", url, text: "partial", role: "assistant" });
    const grownKey = await stableMessageKey({ site: "chatgpt", url, text: "partial plus more text", role: "assistant" });
    const userKey = await stableMessageKey({ site: "chatgpt", url, text: "yes", role: "user" });
    const assistantKey = await stableMessageKey({ site: "chatgpt", url, text: "yes", role: "assistant" });
    expect(userKey).not.toBe(assistantKey);
    let up = false;
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!up && (String(input).includes("/ingest") || String(input).includes("/v1/save"))) throw new Error("down");
      return fetch(input, init);
    }) as typeof fetch;
    const rawStore = new RawStore({ base, token, fetchImpl, queue: new RawQueue(indexedDB, () => Date.now(), "grown-raw") });
    const api = new CtxApi({ base, token, fetchImpl, sleep: async () => undefined, attempts: 1 });
    const settings = { ...DEFAULT_SETTINGS, credential: token, serverUrl: base, thread: "grown-room", layerId: "", scope: "" as const };
    const posts = new PostStore("grown-rebind");
    const send = (messageKey: string, raw: string, role: "user" | "assistant") =>
      sendApprovedPost(settings, { raw, approved: `${raw} summary`, role, extId: "x", externalId: messageKey, messageKey, site: "chatgpt", path, index: 0 }, { api, raw: rawStore, posts });
    expect((await send(partialKey, "partial", "assistant")).kind).toBe("queued");
    const waiting = await posts.waiting();
    expect(waiting).toHaveLength(1);
    const stored = waiting.map((job) => ({
      messageKey: job.messageKey || job.key,
      jobId: job.key,
      role: job.role,
      path: job.path,
      site: job.site,
      text: job.raw,
      at: job.enqueuedAt,
      status: "waiting" as const,
    }));
    const rebound = bindStoredMessage({ contentKey: grownKey, site: "chatgpt", path, role: "assistant", text: "partial plus more text", stored });
    const reloaded = bindStoredMessage({ contentKey: grownKey, site: "chatgpt", path, role: "assistant", text: "partial plus more text", stored });
    expect(rebound).toEqual({ messageKey: partialKey, jobId: waiting[0]?.key });
    expect(reloaded).toEqual(rebound);
    expect((await send(rebound.messageKey, "partial plus more text", "assistant")).kind).toBe("queued");
    expect(await posts.waiting()).toHaveLength(1);
    expect((await posts.waiting())[0]?.raw).toBe("partial");
    const before = ingestCount(await (await fetch(`${control}/seen`)).json());
    expect((await cancelQueuedJob(posts, rebound.jobId)).kind).toBe("canceled");
    expect(await posts.waiting()).toEqual([]);
    expect(ingestCount(await (await fetch(`${control}/seen`)).json()) - before).toBe(0);

    up = true;
    const roles = new PostStore("role-yes");
    const upRaw = new RawStore({ base, token, queue: new RawQueue(indexedDB, () => Date.now(), "role-yes-raw") });
    const upApi = new CtxApi({ base, token, sleep: async () => undefined, attempts: 1 });
    const beforeYes = ingestCount(await (await fetch(`${control}/seen`)).json());
    const sendUp = (messageKey: string, role: "user" | "assistant") =>
      sendApprovedPost(settings, { raw: "yes", approved: "yes summary", role, extId: "x", externalId: messageKey, messageKey, site: "chatgpt", path, index: 1 }, { api: upApi, raw: upRaw, posts: roles });
    expect((await sendUp(userKey, "user")).kind).toBe("posted");
    expect(messageSurface(await roles.load(), assistantKey)).toBe("default");
    expect((await sendUp(assistantKey, "assistant")).kind).toBe("posted");
    expect(ingestCount(await (await fetch(`${control}/seen`)).json()) - beforeYes).toBe(2);
  });

  it("treats a trailing newline and a shifted position as the same message", async () => {
    const url = "https://claude.ai/chat/abc12345";
    const key = await stableMessageKey({ site: "claude", url, text: "X", siteMessageId: null, role: "user" });
    expect(await stableMessageKey({ site: "claude", url, text: "X\n", siteMessageId: null, role: "user" })).toBe(key);
    const posts = new PostStore("stable-key");
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes("/ingest")) throw new Error("down");
      return fetch(input, init);
    }) as typeof fetch;
    const rawStore = new RawStore({ base, token, fetchImpl, queue: new RawQueue(indexedDB, () => Date.now(), "stable-raw") });
    const api = new CtxApi({ base, token, fetchImpl, sleep: async () => undefined, attempts: 1 });
    const settings = { ...DEFAULT_SETTINGS, credential: token, serverUrl: base, thread: "stable-room", layerId: "", scope: "" as const };
    const input = {
      raw: "X",
      approved: "X summary",
      role: "user" as const,
      extId: "X",
      externalId: key,
      messageKey: key,
      site: "claude",
      path: "/chat/abc12345",
      index: 6,
    };
    const before = ingestCount(await (await fetch(`${control}/seen`)).json());
    expect((await sendApprovedPost(settings, input, { api, raw: rawStore, posts })).kind).toBe("queued");
    expect((await sendApprovedPost(settings, { ...input, raw: "X\n", index: 9 }, { api, raw: rawStore, posts })).kind).toBe("queued");
    expect((await posts.list()).filter((job) => job.status === "waiting")).toHaveLength(1);
    expect((await cancelQueuedJob(posts, key)).kind).toBe("canceled");
    expect(await posts.waiting()).toEqual([]);
    expect(messageSurface(await posts.load(), key)).toBe("default");
    expect(ingestCount(await (await fetch(`${control}/seen`)).json()) - before).toBe(0);
    expect((await cancelQueuedJob(posts, key)).kind).toBe("not_found");
  });

  it("cancels a re-posted message by its message key, not the old job id", async () => {
    const posts = new PostStore("repost-cancel");
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes("/ingest")) throw new Error("down");
      return fetch(input, init);
    }) as typeof fetch;
    const rawStore = new RawStore({ base, token, fetchImpl, queue: new RawQueue(indexedDB, () => Date.now(), "repost-raw") });
    const api = new CtxApi({ base, token, fetchImpl, sleep: async () => undefined, attempts: 1 });
    const settings = { ...DEFAULT_SETTINGS, credential: token, serverUrl: base, thread: "repost-room", layerId: "", scope: "" as const };
    const input = {
      raw: "E0 raw",
      approved: "E0 summary",
      role: "user" as const,
      extId: "E0",
      externalId: "E0",
      messageKey: "E0",
      site: "claude",
      path: "/chat",
      index: 0,
    };
    const before = ingestCount(await (await fetch(`${control}/seen`)).json());
    expect((await sendApprovedPost(settings, input, { api, raw: rawStore, posts })).kind).toBe("queued");
    expect((await cancelQueuedJob(posts, "E0")).kind).toBe("canceled");
    expect((await sendApprovedPost(settings, input, { api, raw: rawStore, posts })).kind).toBe("queued");
    const live = (await posts.list()).find((job) => job.messageKey === "E0" && job.status === "waiting");
    expect(live?.key).toBeTruthy();
    expect(live?.key).not.toBe("E0");
    expect((await cancelQueuedJob(posts, "E0")).kind).toBe("canceled");
    expect(await posts.waiting()).toEqual([]);
    expect(messageSurface(await posts.load(), "E0")).toBe("default");
    expect(ingestCount(await (await fetch(`${control}/seen`)).json()) - before).toBe(0);
    expect((await sendApprovedPost(settings, input, { api, raw: rawStore, posts })).kind).toBe("queued");
    expect(messageSurface(await posts.load(), "E0")).toBe("queued");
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
