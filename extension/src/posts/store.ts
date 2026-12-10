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

interface Bag {
  get(keys: string[]): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
}

/**
 * The post queue and its terminal records live in chrome.storage.local.
 * Pass a bag in tests. Two stores with the same name share that bag.
 */
export class PostStore {
  private readonly bag: Bag;
  private readonly queueKey: string;
  private readonly endsKey: string;

  constructor(name = "ctxlayer", bag?: Bag) {
    this.queueKey = `${name}.queue`;
    this.endsKey = `${name}.jobEnds`;
    this.bag = bag ?? defaultBag(name);
  }

  list(): Promise<PostJob[]> {
    return this.readJobs();
  }

  waiting(): Promise<PostJob[]> {
    return this.readJobs().then((jobs) => jobs.filter((job) => job.status === "waiting").sort((a, b) => a.enqueuedAt - b.enqueuedAt));
  }

  get(key: string): Promise<PostJob | null> {
    return this.readJobs().then((jobs) => jobs.find((job) => job.key === key) ?? null);
  }

  put(job: PostJob): Promise<void> {
    return this.writeJobs((jobs) => {
      const rest = jobs.filter((item) => item.key !== job.key);
      rest.push(job);
      return rest;
    });
  }

  /** Record a job the user approved. A waiting job is left as it is. A sent job is not created again. */
  async ensureWaiting(job: PostJob): Promise<PostJob | null> {
    const end = await this.endOf(job.key);
    if (end?.outcome === "sent" || end?.outcome === "canceled") return null;
    const existing = await this.get(job.key);
    if (existing?.status === "waiting") return existing;
    const next: PostJob = existing?.status === "failed"
      ? { ...existing, status: "waiting", failReason: "" }
      : { ...job, status: "waiting", failReason: "" };
    await this.put(next);
    return next;
  }

  /**
   * Remember how a job ended. A canceled record is never replaced.
   * Sent and canceled remove the job. Expired keeps it so the pill can still show it, but it is not waiting.
   */
  async complete(key: string, outcome: JobEnd["outcome"], at: number | null, now = Date.now()): Promise<void> {
    const ends = await this.readEnds();
    const prior = ends.find((item) => item.key === key && item.until > now);
    const keepCanceled = prior?.outcome === "canceled" && outcome !== "canceled";
    if (!keepCanceled) {
      const next = ends.filter((item) => item.key !== key || item.until <= now);
      next.push({ key, outcome, at: outcome === "sent" ? at : null, until: now + TERMINAL_TTL_MS });
      await this.writeEnds(next);
    }
    if (outcome === "expired") {
      await this.writeJobs((jobs) => jobs.map((job) => (job.key === key ? { ...job, status: "expired" as const } : job)));
      return;
    }
    await this.writeJobs((jobs) => jobs.filter((job) => job.key !== key));
  }

  endOf(key: string, now = Date.now()): Promise<JobEnd | null> {
    return this.readEnds().then((ends) => ends.find((item) => item.key === key && item.until > now) ?? null);
  }

  /** Cancel under the caller's lock. Already accepted by the server stays sent. */
  async cancel(key: string): Promise<"canceled" | "already_posted"> {
    const end = await this.endOf(key);
    if (end?.outcome === "sent") return "already_posted";
    const job = await this.get(key);
    if (!job) return "canceled";
    await this.complete(key, "canceled", null);
    return "canceled";
  }

  private async readJobs(): Promise<PostJob[]> {
    const bag = await this.bag.get([this.queueKey]);
    const value = bag[this.queueKey];
    return Array.isArray(value) ? (value as PostJob[]) : [];
  }

  private async writeJobs(change: (jobs: PostJob[]) => PostJob[]): Promise<void> {
    const jobs = change(await this.readJobs());
    await this.bag.set({ [this.queueKey]: jobs });
  }

  private async readEnds(): Promise<JobEnd[]> {
    const bag = await this.bag.get([this.endsKey]);
    const value = bag[this.endsKey];
    return Array.isArray(value) ? (value as JobEnd[]) : [];
  }

  private async writeEnds(ends: JobEnd[]): Promise<void> {
    await this.bag.set({ [this.endsKey]: ends });
  }
}

export { withQueueLock };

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
