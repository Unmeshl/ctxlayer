/** @vitest-environment jsdom */
import { describe, expect, it } from "vitest";
import "fake-indexeddb/auto";
import { HttpError } from "../src/shared/errors";
import { MAX_AGE_MS } from "../src/raw/queue";
import { POST_COPY, waitingPopupLine, waitingToast } from "../src/domain/post-copy";
import { flushPostJobs, sendApprovedPost } from "../src/background/actions";
import { postSurface, stepPost, type PostJob } from "../src/posts/job";
import { messageSurface, PostStore, serverBase } from "../src/posts/store";
import { DEFAULT_SETTINGS } from "../src/shared/settings";
import { renderPopup } from "../src/ui/popup-view";

function conn(serverUrl: string, agent: string) {
  return { ...DEFAULT_SETTINGS, credential: "t", serverUrl, agent, thread: "room-1" };
}

function flushDeps(posts: PostStore, saved: string[]) {
  const pointer = {
    v: 1 as const, store_id: "s", device_id: "d", thread: "room-1", msg_id_from: 1, msg_id_to: 1, sha256: "ab", scope: "personal" as const, layer_id: "user:forge",
  };
  return {
    posts,
    api: { ingestSummary: async () => ({ id: 1, duplicate: false }) },
    raw: {
      saveNow: async (input: { body: string }) => {
        saved.push(input.body);
        return { localId: saved.length, created: true, queued: false, duplicate: false, layerId: "user:forge", scope: "personal" as const };
      },
      makePointer: async () => pointer,
    },
  };
}

function job(over: Partial<PostJob> = {}): PostJob {
  return {
    key: "ext-1",
    externalId: "ext-1",
    extId: "ext-1",
    thread: "room-1",
    role: "user",
    raw: "raw text",
    summary: "A short summary of the message that is longer than sixty characters so the review trims it.",
    scope: "",
    layerId: "",
    site: "claude",
    path: "/chat",
    index: 2,
    generation: 0,
    enqueuedAt: 1_000,
    phase: "save",
    localId: null,
    pointer: null,
    status: "waiting",
    failReason: "",
    sentAt: null,
    ...over,
  };
}

describe("queued post job", () => {
  it("cancel removes the job before ingest and does not delete the saved raw turn", async () => {
    const posts = new PostStore("cancel-posts");
    await posts.put(job({ phase: "ingest", localId: 4, pointer: {
      v: 1, store_id: "s", device_id: "d", thread: "room-1", msg_id_from: 4, msg_id_to: 4, sha256: "ab", scope: "personal", layer_id: "user:forge",
    } }));
    await posts.complete("ext-1", "canceled", null);
    let ingest = 0;
    let deletedRaw = 0;
    const report = await flushPostJobs(
      { ...DEFAULT_SETTINGS, credential: "t", serverUrl: "http://127.0.0.1:9", thread: "room-1" },
      {
        posts,
        api: { ingestSummary: async () => { ingest += 1; return { id: 1, duplicate: false }; } },
        raw: {
          saveNow: async () => { deletedRaw += 1; return { localId: 1, created: true, queued: false, duplicate: false, layerId: "user:forge", scope: "personal" }; },
          makePointer: async () => { throw new Error("no raw delete"); },
        },
      },
    );
    expect(await posts.list()).toEqual([]);
    expect(report.sent).toEqual([]);
    expect(ingest).toBe(0);
    expect(deletedRaw).toBe(0);
  });

  it("drops a job older than 24 hours without sending it", async () => {
    let calls = 0;
    const outcome = await stepPost(job({ enqueuedAt: 0 }), {
      now: MAX_AGE_MS + 1,
      put: async () => undefined,
      remove: async () => undefined,
      save: async () => {
        calls += 1;
        return { localId: 1, layerId: "user:forge", scope: "personal" };
      },
      pointer: async () => {
        throw new Error("no");
      },
      ingest: async () => {
        calls += 1;
      },
    });
    expect(calls).toBe(0);
    expect(outcome.type).toBe("expired");
    expect(MAX_AGE_MS).toBe(24 * 60 * 60 * 1000);
  });

  it("stops on 401 and does not call the server again", async () => {
    let calls = 0;
    const deps = {
      now: 1_000,
      put: async () => undefined,
      remove: async () => undefined,
      save: async () => {
        calls += 1;
        throw new HttpError(401);
      },
      pointer: async () => {
        throw new Error("no");
      },
      ingest: async () => undefined,
    };
    const first = await stepPost(job(), deps);
    expect(first.type).toBe("failed");
    if (first.type === "failed") {
      const second = await stepPost(first.job, deps);
      expect(second.type).toBe("failed");
    }
    expect(calls).toBe(1);
  });

  it("accepts a 409 only when the local id is this job's, and a stuck job does not block the next", async () => {
    const settings = { ...DEFAULT_SETTINGS, credential: "t", serverUrl: "http://127.0.0.1:9", thread: "room-1" };
    const pointer = {
      v: 1 as const, store_id: "s", device_id: "d", thread: "room-1", msg_id_from: 42, msg_id_to: 42, sha256: "ab", scope: "personal" as const, layer_id: "user:forge",
    };
    let ingests = 0;
    const api = { ingestSummary: async () => { ingests += 1; return { id: 1, duplicate: false }; } };
    const foreignPosts = new PostStore("foreign-409");
    const foreign = await sendApprovedPost(
      settings,
      { raw: "foreign raw", approved: "foreign summary", role: "user", extId: "x", externalId: "claude\u001fforeign", messageKey: "claude\u001fforeign" },
      {
        api,
        raw: {
          saveNow: async () => {
            throw new HttpError(409, { error: { code: "ext_id_conflict", message: "exists", details: { local_id: 695 } } });
          },
          makePointer: async () => pointer,
        },
        posts: foreignPosts,
      },
    );
    expect(foreign.kind).toBe("failed");
    expect(foreign.kind === "failed" && foreign.reason).toBe("conflict");
    expect(ingests).toBe(0);
    expect((await foreignPosts.list()).some((item) => item.status === "failed" && item.failReason === "conflict")).toBe(true);
    expect(await foreignPosts.waiting()).toEqual([]);

    const ownPosts = new PostStore("own-409");
    await ownPosts.put(job({ key: "own-job", externalId: "own-job", extId: "own-job", messageKey: "claude\u001fown", localId: 42, raw: "own raw", summary: "own summary", enqueuedAt: Date.now() }));
    const own = await flushPostJobs(settings, {
      api,
      raw: {
        saveNow: async () => {
          throw new HttpError(409, { error: { code: "ext_id_conflict", message: "exists", details: { local_id: 42 } } });
        },
        makePointer: async () => pointer,
      },
      posts: ownPosts,
    });
    expect(own.sent).toHaveLength(0);
    expect(own.failed?.failReason).toBe("conflict");
    expect(ingests).toBe(0);

    const posts = new PostStore("stuck-queue");
    const raw = {
      saveNow: async (input: { body: string }) => {
        if (input.body === "stuck raw") throw new HttpError(0);
        return { localId: 7, created: true, queued: false, duplicate: false, layerId: "user:forge", scope: "personal" as const };
      },
      makePointer: async () => pointer,
    };
    const stuck = await sendApprovedPost(
      settings,
      { raw: "stuck raw", approved: "stuck summary", role: "user", extId: "y", externalId: "claude\u001fmsg-stuck", messageKey: "claude\u001fmsg-stuck" },
      { api, raw, posts },
    );
    expect(stuck.kind).toBe("queued");
    const next = await sendApprovedPost(
      settings,
      { raw: "other raw", approved: "other summary", role: "user", extId: "z", externalId: "claude\u001fmsg-other", messageKey: "claude\u001fmsg-other" },
      { api, raw, posts },
    );
    expect(next.kind).toBe("posted");
    expect(ingests).toBe(1);
    const waiting = await posts.waiting();
    expect(waiting.map((item) => item.messageKey)).toEqual(["claude\u001fmsg-stuck"]);
    expect(waiting[0]?.nextAttemptAt ?? 0).toBeGreaterThan(Date.now());
  });

  it("post again after a 409 creates a new job and ingests once", async () => {
    const settings = { ...DEFAULT_SETTINGS, credential: "t", serverUrl: "http://127.0.0.1:9", thread: "room-1" };
    const pointer = {
      v: 1 as const, store_id: "s", device_id: "d", thread: "room-1", msg_id_from: 8, msg_id_to: 8, sha256: "ab", scope: "personal" as const, layer_id: "user:forge",
    };
    let ingests = 0;
    let saves = 0;
    const posts = new PostStore("again-409");
    const key = "chatgpt\u001f/c/abc\u001fassistant\u001fagain";
    const api = { ingestSummary: async () => { ingests += 1; return { id: 1, duplicate: false }; } };
    const raw = {
      saveNow: async () => {
        saves += 1;
        if (saves === 1) throw new HttpError(409, { error: { code: "ext_id_conflict", message: "exists", details: { local_id: 9 } } });
        return { localId: 8, created: true, queued: false, duplicate: false, layerId: "user:forge", scope: "personal" as const };
      },
      makePointer: async () => pointer,
    };
    const input = { raw: "the reply", approved: "the reply summary", role: "assistant" as const, extId: "x", externalId: key, messageKey: key };
    const failed = await sendApprovedPost(settings, input, { api, raw, posts });
    expect(failed.kind).toBe("failed");
    const failedId = (await posts.list()).find((item) => item.status === "failed")?.key;
    expect(failedId).toBeTruthy();
    const again = await sendApprovedPost(settings, { ...input, again: true }, { api, raw, posts });
    expect(again.kind).toBe("posted");
    expect(ingests).toBe(1);
    const state = await posts.load();
    expect(messageSurface(state, key)).toBe("posted");
    const sent = state.records.find((item) => item.outcome === "sent");
    expect(sent?.key).toBeTruthy();
    expect(sent?.key).not.toBe(failedId);
    expect((await posts.list()).some((item) => item.status === "failed")).toBe(false);
  });

  it("keeps a queued job when the server changes, and sends it after the switch back", async () => {
    const posts = new PostStore("hold-server");
    const now = Date.now();
    const home = "http://127.0.0.1:8793";
    const other = "http://10.0.0.2:8793";
    await posts.put(job({ key: "home", externalId: "home", extId: "home", messageKey: "m-home", raw: "home raw", summary: "home", serverUrl: home, agent: "forge", enqueuedAt: now, holdReason: "" }));
    await posts.put(job({ key: "there", externalId: "there", extId: "there", messageKey: "m-there", raw: "there raw", summary: "there", serverUrl: other, agent: "forge", enqueuedAt: now + 1, holdReason: "" }));
    const saved: string[] = [];
    const deps = flushDeps(posts, saved);
    const held = await flushPostJobs(conn(other, "forge"), deps);
    expect(saved).toEqual(["there raw"]);
    expect(held.sent.map((item) => item.key)).toEqual(["there"]);
    const kept = await posts.get("home");
    expect(kept?.status).toBe("waiting");
    expect(kept?.holdReason).toBe("connection");
    expect(messageSurface(await posts.load(), "m-home")).toBe("queued");
    const back = await flushPostJobs(conn(home, "forge"), deps);
    expect(saved).toEqual(["there raw", "home raw"]);
    expect(back.sent.map((item) => item.key)).toEqual(["home"]);
    expect(await posts.waiting()).toEqual([]);
  });

  it("keeps a queued job when the agent changes, and sends it after the switch back", async () => {
    const posts = new PostStore("hold-agent");
    const now = Date.now();
    const url = "http://127.0.0.1:8793";
    await posts.put(job({ key: "forge-job", externalId: "forge-job", extId: "forge-job", messageKey: "m-forge", raw: "forge raw", summary: "forge", serverUrl: url, agent: "forge", enqueuedAt: now, holdReason: "" }));
    await posts.put(job({ key: "pixel-job", externalId: "pixel-job", extId: "pixel-job", messageKey: "m-pixel", raw: "pixel raw", summary: "pixel", serverUrl: url, agent: "pixel", enqueuedAt: now + 1, holdReason: "" }));
    const saved: string[] = [];
    const deps = flushDeps(posts, saved);
    await flushPostJobs(conn(url, "pixel"), deps);
    expect(saved).toEqual(["pixel raw"]);
    expect((await posts.get("forge-job"))?.holdReason).toBe("connection");
    expect((await posts.get("forge-job"))?.status).toBe("waiting");
    await flushPostJobs(conn(url, "forge"), deps);
    expect(saved).toEqual(["pixel raw", "forge raw"]);
    expect(await posts.waiting()).toEqual([]);
  });

  it("sends a job queued with an unknown agent once that server reports one", async () => {
    const posts = new PostStore("pin-empty-agent");
    const url = "http://127.0.0.1:8793";
    const pointer = {
      v: 1 as const, store_id: "s", device_id: "d", thread: "room-1", msg_id_from: 1, msg_id_to: 1, sha256: "ab", scope: "personal" as const, layer_id: "user:forge",
    };
    let ingests = 0;
    const api = { ingestSummary: async () => { ingests += 1; return { id: 1, duplicate: false }; } };
    const started = Date.now();
    let up = false;
    const raw = {
      saveNow: async () => {
        if (!up) throw new HttpError(0);
        return { localId: 1, created: true, queued: false, duplicate: false, layerId: "user:forge", scope: "personal" as const };
      },
      makePointer: async () => pointer,
    };
    const queued = await sendApprovedPost(
      conn(url, ""),
      { raw: "one msg", approved: "one summary", role: "user", extId: "q", externalId: "m-one", messageKey: "m-one" },
      { posts, api, raw, now: started },
    );
    expect(queued.kind).toBe("queued");
    expect(ingests).toBe(0);
    const stored = (await posts.waiting())[0];
    expect(stored?.serverUrl).toBe(url);
    expect(stored?.agent).toBeUndefined();
    up = true;
    await flushPostJobs(conn("http://10.0.0.2:8793", "pixel"), { posts, api, raw, now: started + 60_000 });
    expect(ingests).toBe(0);
    expect((await posts.get(stored?.key ?? ""))?.agent).toBeUndefined();
    const sent = await flushPostJobs(conn(url, "forge"), { posts, api, raw, now: started + 60_000 });
    expect(ingests).toBe(1);
    expect(sent.sent).toHaveLength(1);
    expect(await posts.waiting()).toEqual([]);
  });

  it("treats scheme, host, and the default port as the same server", async () => {
    expect(serverBase("HTTP://Example.COM:80/")).toBe("http://example.com");
    expect(serverBase("https://Example.COM:443/ctx/")).toBe("https://example.com/ctx");
    expect(serverBase("http://127.0.0.1:8793/?token=1#room")).toBe("http://127.0.0.1:8793");
    expect(serverBase("http://127.0.0.1:8793/ctx?x=1#y")).toBe("http://127.0.0.1:8793/ctx");
    const posts = new PostStore("pin-url");
    const now = Date.now();
    await posts.put(job({
      key: "cased", externalId: "cased", extId: "cased", messageKey: "m-cased", raw: "cased raw", summary: "cased",
      serverUrl: "HTTP://127.0.0.1:8793/?token=1#room", agent: "forge", enqueuedAt: now, holdReason: "",
    }));
    const saved: string[] = [];
    await flushPostJobs(conn("http://127.0.0.1:8793", "forge"), flushDeps(posts, saved));
    expect(saved).toEqual(["cased raw"]);
    expect(await posts.waiting()).toEqual([]);
  });

  it("stamps a queued job that has no connection with the connection that first loads it", async () => {
    const posts = new PostStore("migrate-connection");
    const queued = await sendApprovedPost(
      conn("http://127.0.0.1:8793/", "forge"),
      { raw: "queued raw", approved: "queued summary", role: "user", extId: "q", externalId: "m-queued", messageKey: "m-queued" },
      { ...flushDeps(posts, []), raw: { saveNow: async () => { throw new HttpError(0); }, makePointer: async () => { throw new Error("offline"); } } },
    );
    expect(queued.kind).toBe("queued");
    const stored = (await posts.waiting())[0];
    expect(stored?.serverUrl).toBe("http://127.0.0.1:8793");
    expect(stored?.agent).toBe("forge");
    expect(stored?.holdReason ?? "").toBe("");

    const legacy = new PostStore("migrate-legacy");
    await legacy.put(job({ key: "old", externalId: "old", extId: "old", messageKey: "m-old", raw: "old raw", summary: "old", enqueuedAt: Date.now() }));
    let saves = 0;
    await flushPostJobs(conn("http://127.0.0.1:8793", "forge"), {
      ...flushDeps(legacy, []),
      raw: {
        saveNow: async () => {
          saves += 1;
          throw new HttpError(0);
        },
        makePointer: async () => { throw new Error("offline"); },
      },
    });
    const adopted = await legacy.get("old");
    expect(saves).toBe(1);
    expect(adopted?.serverUrl).toBe("http://127.0.0.1:8793");
    expect(adopted?.agent).toBe("forge");
    expect(adopted?.status).toBe("waiting");
    expect(adopted?.holdReason ?? "").toBe("");
  });

  it("shows the popup count and the queued sentences", () => {
    expect(waitingToast("studio-chat")).toBe("Not posted yet. Can’t reach ctxlayer. It will post to studio-chat when the connection is back.");
    expect(POST_COPY.waitingPill).toBe("◷ Waiting to post");
    expect(POST_COPY.canceledToast).toBe("Canceled. Nothing was posted.");
    expect(POST_COPY.failedPill).toBe("! Not posted");
    expect(POST_COPY.failedPill).not.toBe(POST_COPY.tokenRejected);
    expect(waitingPopupLine(2)).toBe("2 waiting to post · will send when ctxlayer is back");
    const popup = renderPopup({
      kind: "default",
      room: "room-1",
      rooms: ["room-1"],
      agent: "forge",
      host: "claude.ai",
      updatedLabel: "",
      lastConnectedLabel: "",
      waitingCount: 2,
      waitingPosts: [{ key: "ext-1", preview: job().summary, site: "claude", at: Date.UTC(2026, 11, 10, 17, 4) }],
    });
    expect(popup.querySelector("#waiting-row")?.textContent).toContain("2 waiting to post · will send when ctxlayer is back");
    expect(popup.querySelector("#review-posts")?.textContent).toBe("Review");
    expect(popup.querySelector("[data-cancel-post='ext-1']")?.textContent).toBe("Cancel");
    expect(popup.textContent).not.toContain(job().summary.slice(60));
    expect(postSurface({ ingested: true, job: job() })).toBe("queued");
    expect(postSurface({ ingested: true, job: null })).toBe("already");
  });
});
