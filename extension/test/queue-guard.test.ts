import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { flushPostJobs } from "../src/background/actions";
import { loggedJobId, PostStore, queueStorageKey, type QueueState } from "../src/posts/store";
import { DEFAULT_SETTINGS } from "../src/shared/settings";
import type { PostJob } from "../src/posts/job";

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) out.push(...sources(full));
    else if (name.endsWith(".ts")) out.push(full);
  }
  return out;
}

describe("queue storage", () => {
  it("keeps at most one live job for a message key", async () => {
    const posts = new PostStore("one-live");
    const job = (key: string, enqueuedAt: number): PostJob => ({
      key,
      messageKey: "E0",
      externalId: key,
      extId: key,
      thread: "room",
      role: "user",
      raw: "raw",
      summary: "summary",
      scope: "",
      layerId: "",
      site: "claude",
      path: "/chat",
      index: 0,
      generation: enqueuedAt,
      enqueuedAt,
      phase: "save",
      localId: null,
      pointer: null,
      status: "waiting",
      failReason: "",
      sentAt: null,
    });
    await posts.put(job("old-job", 1));
    await posts.put(job("new-job", 2));
    expect((await posts.list()).map((item) => item.key)).toEqual(["new-job"]);
  });

  it("logs the live job id, not an older canceled one", async () => {
    const posts = new PostStore("logged-id");
    const waiting = (key: string, messageKey: string): PostJob => ({
      key,
      messageKey,
      externalId: key,
      extId: key,
      thread: "room",
      role: "user",
      raw: "raw",
      summary: "summary",
      scope: "",
      layerId: "",
      site: "claude",
      path: "/chat/abc",
      index: 3,
      generation: 1,
      enqueuedAt: 2,
      phase: "save",
      localId: null,
      pointer: null,
      status: "waiting",
      failReason: "",
      sentAt: null,
    });
    await posts.put(waiting("live-id", "E0"));
    await posts.complete("old-id", "canceled", null);
    const state = await posts.load();
    state.records.push({ key: "old-id", messageKey: "E0", outcome: "canceled", at: null, until: Date.now() + 60_000 });
    expect(loggedJobId(state, "E0")).toBe("live-id");
  });

  it("only store.ts names the queue key", () => {
    const root = path.join(process.cwd(), "src");
    const hits = sources(root).filter((file) => {
      if (file.endsWith(`${path.sep}posts${path.sep}store.ts`)) return false;
      const text = readFileSync(file, "utf8");
      return text.includes("ctxlayer.queue") || text.includes(".jobEnds") || text.includes("queueStorageKey");
    });
    expect(hits).toEqual([]);
  });

  it("builds a message key only inside the message-ref module", () => {
    const root = path.join(process.cwd(), "src");
    const hits = sources(root).filter((file) => {
      if (file.endsWith(`${path.sep}domain${path.sep}external-id.ts`)) return false;
      if (file.endsWith(`${path.sep}domain${path.sep}message-ref.ts`)) return false;
      return readFileSync(file, "utf8").includes("stableMessageKey");
    });
    expect(hits).toEqual([]);
  });

  it("writes a cancel as one set, and a canceled-plus-waiting job does not spin or send", async () => {
    const data: Record<string, unknown> = {};
    let sets = 0;
    let gets = 0;
    const bag = {
      async get(keys: string[]) {
        gets += 1;
        const out: Record<string, unknown> = {};
        for (const key of keys) if (key in data) out[key] = data[key];
        return out;
      },
      async set(items: Record<string, unknown>) {
        sets += 1;
        Object.assign(data, items);
      },
    };
    const posts = new PostStore("atomic", bag);
    await posts.put(waiting("gone"));
    const before = sets;
    await posts.complete("gone", "canceled", null);
    expect(sets - before).toBe(1);
    const saved = data[queueStorageKey("atomic")] as QueueState;
    expect(saved.records.find((item) => item.key === "gone")?.outcome).toBe("canceled");
    expect(saved.jobs.find((job) => job.key === "gone")).toBeUndefined();

    const torn: Record<string, unknown> = {};
    let tornGets = 0;
    const tornBag = {
      async get(keys: string[]) {
        tornGets += 1;
        const out: Record<string, unknown> = {};
        for (const key of keys) if (key in torn) out[key] = torn[key];
        return out;
      },
      async set(items: Record<string, unknown>) {
        Object.assign(torn, items);
      },
    };
    torn[queueStorageKey("torn")] = {
      jobs: [waiting("stuck")],
      records: [{ key: "stuck", outcome: "canceled", at: null, until: Date.now() + 60_000 }],
    };
    const stuck = new PostStore("torn", tornBag);
    let ingest = 0;
    await flushPostJobs(
      { ...DEFAULT_SETTINGS, credential: "t", serverUrl: "http://127.0.0.1:9", thread: "room" },
      {
        posts: stuck,
        api: { ingestSummary: async () => { ingest += 1; return { id: 1, duplicate: false }; } },
        raw: {
          saveNow: async () => { throw new Error("canceled job must not save"); },
          makePointer: async () => { throw new Error("canceled job must not point"); },
        },
      },
    );
    expect(ingest).toBe(0);
    expect(tornGets).toBeLessThan(20);
    expect((await stuck.list()).some((job) => job.key === "stuck" && job.status === "waiting")).toBe(false);
  });
});

function waiting(key: string): PostJob {
  return {
    key,
    externalId: key,
    extId: key,
    thread: "room",
    role: "user",
    raw: "raw",
    summary: "summary",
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
  };
}
