import { isNewChatPath } from "../domain/external-id";
import type { PostJob } from "./job";
import { withQueueLock } from "./lock";

/** How long a finished job stays visible to settle. A few minutes. */
export const TERMINAL_TTL_MS = 5 * 60 * 1000;

export interface JobEnd {
  key: string;
  /** Chat message this job belonged to. Cancel and preview resolve through this, not a stored job id. */
  messageKey?: string;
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

/** Scheme and host lowercased, default port and a trailing slash removed. */
export function serverBase(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    const path = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.origin}${path === "/" ? "" : path}${parsed.search}`;
  } catch {
    return trimmed.replace(/\/+$/, "");
  }
}

/** A blank agent is unknown. Only a non-empty name is an identity. */
export function knownAgent(agent: string | null | undefined): agent is string {
  return typeof agent === "string" && agent.trim() !== "";
}

/**
 * A waiting job with no server takes the server that first loads it.
 * A job with no agent takes the first known agent on that same server.
 * An empty agent is not an identity and is not written.
 */
export function adoptQueuedConnection(state: QueueState, current: { serverUrl: string; agent: string }): void {
  const serverUrl = serverBase(current.serverUrl);
  const agent = current.agent.trim();
  for (const job of state.jobs) {
    if (job.status !== "waiting") continue;
    const hasServer = typeof job.serverUrl === "string" && job.serverUrl.trim() !== "";
    const hasAgent = knownAgent(job.agent);
    if (hasServer && hasAgent) continue;
    if (hasServer && serverBase(job.serverUrl ?? "") !== serverUrl) continue;
    if (!hasServer && serverUrl) job.serverUrl = serverUrl;
    if (!hasAgent && knownAgent(agent)) {
      job.agent = agent;
      job.holdReason = "";
    }
  }
}

export function sameJobConnection(job: Pick<PostJob, "serverUrl" | "agent">, current: { serverUrl: string; agent: string }): boolean {
  if (serverBase(job.serverUrl ?? "") !== serverBase(current.serverUrl)) return false;
  if (!knownAgent(job.agent)) return true;
  return job.agent === current.agent.trim();
}

/**
 * The only way to change the queue. Takes the Web Lock, reads the one key, runs fn, writes that key once.
 */
export function messageKeyOf(job: Pick<PostJob, "key" | "messageKey">): string {
  return job.messageKey || job.key;
}

/** The waiting or failed job for this message, if there is one. */
export function liveJob(state: QueueState, messageKey: string): PostJob | null {
  const live = state.jobs.filter((job) => messageKeyOf(job) === messageKey && (job.status === "waiting" || job.status === "failed"));
  live.sort((a, b) => b.enqueuedAt - a.enqueuedAt);
  return live[0] ?? null;
}

function enforceOneLive(state: QueueState): void {
  const drop = new Set<string>();
  const grouped = new Map<string, PostJob[]>();
  for (const job of state.jobs) {
    if (job.status !== "waiting" && job.status !== "failed") continue;
    const id = messageKeyOf(job);
    const list = grouped.get(id) ?? [];
    list.push(job);
    grouped.set(id, list);
  }
  for (const list of grouped.values()) {
    if (list.length < 2) continue;
    list.sort((a, b) => b.enqueuedAt - a.enqueuedAt);
    for (const extra of list.slice(1)) drop.add(extra.key);
  }
  if (drop.size) state.jobs = state.jobs.filter((job) => !drop.has(job.key));
}

export async function withQueue<T>(store: PostStore, fn: (state: QueueState) => Promise<T>): Promise<T> {
  return withQueueLock(async () => {
    const state = await store.load();
    const result = await fn(state);
    enforceOneLive(state);
    await store.save(state);
    return result;
  });
}

/** The id confirm may log. The live job wins. A canceled record is never this id. */
export function loggedJobId(state: QueueState, messageKey: string, now = Date.now()): string {
  const live = liveJob(state, messageKey);
  if (live) return live.key;
  const sent = [...state.records].reverse().find((item) => item.until > now && item.outcome === "sent" && (item.messageKey === messageKey || item.key === messageKey));
  return sent?.key ?? messageKey;
}

/**
 * A new chat just received its conversation path. Live id-less jobs from that tab
 * move from the old path to the new one. Jobs that already have a site message id
 * do not include the path, so they stay put.
 */
export function rekeyNewChatJobs(
  state: QueueState,
  input: { site: string; fromPath: string; toPath: string; pageId: string },
): number {
  if (!input.pageId || !isNewChatPath(input.fromPath) || isNewChatPath(input.toPath) || input.fromPath === input.toPath) return 0;
  let moved = 0;
  for (const job of state.jobs) {
    if (job.pageId !== input.pageId) continue;
    if (job.status !== "waiting" && job.status !== "failed") continue;
    const parts = (job.messageKey ?? "").split("\u001f");
    if (parts.length < 3 || parts[0] !== input.site || parts[1] !== input.fromPath) continue;
    parts[1] = input.toPath;
    job.messageKey = parts.join("\u001f");
    job.path = input.toPath;
    moved += 1;
  }
  return moved;
}

/** What the pill shows for one message: its live job, else a posted record, else the plain Post pill. */
export function messageSurface(state: QueueState, messageKey: string, now = Date.now()): "queued" | "failed" | "expired" | "posted" | "default" {
  const live = liveJob(state, messageKey);
  if (live?.status === "waiting") return "queued";
  if (live?.status === "failed") return "failed";
  if (state.jobs.some((job) => messageKeyOf(job) === messageKey && job.status === "expired")) return "expired";
  const sent = state.records.some((item) => item.until > now && item.outcome === "sent" && (item.messageKey === messageKey || item.key === messageKey));
  return sent ? "posted" : "default";
}

export function recordOf(state: QueueState, key: string, now = Date.now()): JobEnd | null {
  return state.records.find((item) => item.key === key && item.until > now) ?? null;
}

/**
 * A sent record blocks the same job id. A canceled record does not block a different job of the same message.
 * Post again drops the live job and always stores the new uuid.
 */
export function enqueue(state: QueueState, job: PostJob, now = Date.now(), again = false): PostJob | null {
  const live = liveJob(state, messageKeyOf(job));
  if (live && !again) return live;
  if (again && live) state.jobs = state.jobs.filter((item) => item.key !== live.key);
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
  const job = state.jobs.find((item) => item.key === key);
  const messageKey = job?.messageKey || prior?.messageKey || key;
  if (!(prior?.outcome === "canceled" && outcome !== "canceled")) {
    state.records = state.records.filter((item) => item.key !== key || item.until <= now);
    state.records.push({ key, messageKey, outcome, at: outcome === "sent" ? at : null, until: now + TERMINAL_TTL_MS });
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

  /** Failed Try again. Resolves the message's live job, then the same locked write as every other change. */
  markWaiting(messageKey: string): Promise<PostJob | null> {
    return withQueue(this, async (state) => {
      const job = state.jobs.find((item) => item.key === messageKey && item.status === "failed")
        ?? state.jobs.find((item) => messageKeyOf(item) === messageKey && item.status === "failed")
        ?? null;
      if (!job) return null;
      if (recordOf(state, job.key)?.outcome === "sent") return null;
      job.status = "waiting";
      job.failReason = "";
      return job;
    });
  }

  /**
   * Cancel the message's live job. The record is read inside this lock.
   * A sent job stays sent. There is nothing to cancel when no live job remains.
   */
  cancel(messageKey: string): Promise<{ kind: "canceled" } | { kind: "already_posted"; at: number | null } | { kind: "not_found" }> {
    return withQueue(this, async (state) => {
      const now = Date.now();
      const live = liveJob(state, messageKey) ?? state.jobs.find((job) => job.key === messageKey && (job.status === "waiting" || job.status === "failed")) ?? null;
      if (live) {
        const sent = recordOf(state, live.key, now);
        if (sent?.outcome === "sent") return { kind: "already_posted", at: sent.at };
        finish(state, live.key, "canceled", null, now);
        return { kind: "canceled" };
      }
      const sent = state.records.find((item) => item.until > now && item.outcome === "sent" && (item.messageKey === messageKey || item.key === messageKey));
      if (sent) return { kind: "already_posted", at: sent.at };
      return { kind: "not_found" };
    });
  }

  rekey(input: { site: string; fromPath: string; toPath: string; pageId: string }): Promise<number> {
    return withQueue(this, async (state) => rekeyNewChatJobs(state, input));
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
