import type { PostJob } from "./job";
import { withQueueLock } from "./lock";

/** How long a finished job stays visible to settle. A few minutes. */
export const TERMINAL_TTL_MS = 5 * 60 * 1000;

export interface JobEnd {
  key: string;
  outcome: "sent" | "canceled" | "expired";
  at: number | null;
  until: number;
}

/** The whole queue. One storage value, so a finish cannot tear a record away from its job. */
export interface QueueState {
  jobs: PostJob[];
  records: JobEnd[];
}

interface Bag {
  get(keys: string[]): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
}

export function queueStorageKey(name = "ctxlayer"): string {
  return `${name}.queue`;
}

/**
 * The only way to change the queue. Takes the Web Lock, reads the one key, runs fn, writes that key once.
 */
export async function withQueue<T>(store: PostStore, fn: (state: QueueState) => Promise<T>): Promise<T> {
  return withQueueLock(async () => {
    const state = await store.load();
    const result = await fn(state);
    await store.save(state);
    return result;
  });
}

export function recordOf(state: QueueState, key: string, now = Date.now()): JobEnd | null {
  return state.records.find((item) => item.key === key && item.until > now) ?? null;
}

/** A sent record blocks the same job. A canceled record does not: that job is finished, and a new post uses a new id. */
export function enqueue(state: QueueState, job: PostJob, now = Date.now()): PostJob | null {
  const end = recordOf(state, job.key, now);
  if (end?.outcome === "sent") return null;
  const existing = state.jobs.find((item) => item.key === job.key);
  if (existing?.status === "waiting") return existing;
  const next: PostJob = existing?.status === "failed"
    ? { ...existing, status: "waiting", failReason: "" }
    : { ...job, status: "waiting", failReason: "" };
  state.jobs = state.jobs.filter((item) => item.key !== job.key);
  state.jobs.push(next);
  return next;
}

/** Remember how a job ended, in this state object. A canceled record is never replaced. */
export function finish(state: QueueState, key: string, outcome: JobEnd["outcome"], at: number | null, now = Date.now()): void {
  const prior = recordOf(state, key, now);
  if (!(prior?.outcome === "canceled" && outcome !== "canceled")) {
    state.records = state.records.filter((item) => item.key !== key || item.until <= now);
    state.records.push({ key, outcome, at: outcome === "sent" ? at : null, until: now + TERMINAL_TTL_MS });
  }
  if (outcome === "expired") {
    state.jobs = state.jobs.map((job) => (job.key === key ? { ...job, status: "expired" as const } : job));
    return;
  }
  state.jobs = state.jobs.filter((job) => job.key !== key);
}

export function dropJob(state: QueueState, key: string): void {
  state.jobs = state.jobs.filter((job) => job.key !== key);
}

/**
 * The post queue lives in chrome.storage.local under one key.
 * Pass a bag in tests. Two stores with the same name share that bag.
 */
export class PostStore {
  private readonly bag: Bag;
  private readonly key: string;

  constructor(name = "ctxlayer", bag?: Bag) {
    this.key = queueStorageKey(name);
    this.bag = bag ?? defaultBag(name);
  }

  async load(): Promise<QueueState> {
    const bag = await this.bag.get([this.key]);
    const value = bag[this.key];
    if (!value || typeof value !== "object") return { jobs: [], records: [] };
    const row = value as Partial<QueueState>;
    return {
      jobs: Array.isArray(row.jobs) ? row.jobs : [],
      records: Array.isArray(row.records) ? row.records : [],
    };
  }

  async save(state: QueueState): Promise<void> {
    await this.bag.set({ [this.key]: { jobs: state.jobs, records: state.records } });
  }

  async list(): Promise<PostJob[]> {
    return (await this.load()).jobs;
  }

  async waiting(): Promise<PostJob[]> {
    return (await this.list()).filter((job) => job.status === "waiting").sort((a, b) => a.enqueuedAt - b.enqueuedAt);
  }

  async get(key: string): Promise<PostJob | null> {
    return (await this.list()).find((job) => job.key === key) ?? null;
  }

  async endOf(key: string, now = Date.now()): Promise<JobEnd | null> {
    return recordOf(await this.load(), key, now);
  }

  put(job: PostJob): Promise<void> {
    return withQueue(this, async (state) => {
      state.jobs = state.jobs.filter((item) => item.key !== job.key);
      state.jobs.push(job);
    });
  }

  complete(key: string, outcome: JobEnd["outcome"], at: number | null, now = Date.now()): Promise<void> {
    return withQueue(this, async (state) => {
      finish(state, key, outcome, at, now);
    });
  }

  /** Failed Try again. Same locked read-modify-write as every other queue change. */
  markWaiting(key: string): Promise<PostJob | null> {
    return withQueue(this, async (state) => {
      const job = state.jobs.find((item) => item.key === key);
      if (!job || job.status !== "failed") return null;
      if (recordOf(state, key)?.outcome === "sent") return null;
      job.status = "waiting";
      job.failReason = "";
      return job;
    });
  }

  /** Cancel under the queue lock. Already accepted by the server stays sent. */
  cancel(key: string): Promise<"canceled" | "already_posted"> {
    return withQueue(this, async (state) => {
      if (recordOf(state, key)?.outcome === "sent") return "already_posted";
      const job = state.jobs.find((item) => item.key === key);
      if (!job) return "canceled";
      finish(state, key, "canceled", null);
      return "canceled";
    });
  }

  clear(): Promise<void> {
    return withQueue(this, async (state) => {
      state.jobs = [];
      state.records = [];
    });
  }
}

function defaultBag(name: string): Bag {
  const local = (globalThis as { chrome?: { storage?: { local?: { get: Bag["get"]; set: Bag["set"] } } } }).chrome?.storage?.local;
  if (local) return local;
  return memoryBag(name);
}

/** Shared in-memory bag for tests. Same name, same jobs, including a second store after "reload". */
const memoryBags = new Map<string, Record<string, unknown>>();

export function memoryBag(name: string): Bag {
  const host = globalThis as { __ctxlayerBags?: Map<string, Record<string, unknown>> };
  const bags = (host.__ctxlayerBags ??= memoryBags);
  const data = bags.get(name) ?? {};
  bags.set(name, data);
  return {
    async get(keys) {
      const out: Record<string, unknown> = {};
      for (const key of keys) if (key in data) out[key] = data[key];
      return out;
    },
    async set(items) {
      Object.assign(data, items);
    },
  };
}
