import type { PostJob } from "./job";

const DB_NAME = "ctxlayer-posts";
const DB_VERSION = 2;
const JOBS = "jobs";
const ENDS = "ends";
export const CLAIM_LEASE_MS = 2 * 60 * 1000;
/** How long a finished job stays visible to settle. A few minutes. */
export const TERMINAL_TTL_MS = 5 * 60 * 1000;

/** One id per service-worker lifetime. A new worker gets a new id, so a dead flush's lease is not live. */
export const FLUSH_INSTANCE_ID = crypto.randomUUID();

export interface JobEnd {
  key: string;
  outcome: "sent" | "canceled" | "expired";
  at: number | null;
  until: number;
}

export class PostStore {
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly factory: IDBFactory = indexedDB,
    readonly dbName: string = DB_NAME,
  ) {}

  list(): Promise<PostJob[]> {
    return this.lock(() => this.readAll());
  }

  get(key: string): Promise<PostJob | null> {
    return this.lock(async () => (await this.readAll()).find((job) => job.key === key) ?? null);
  }

  put(job: PostJob): Promise<void> {
    return this.lock(async () => {
      const db = await openDb(this.factory, this.dbName);
      try {
        await txDone(db, [JOBS], (tx) => request(tx.objectStore(JOBS).put(job)));
      } finally {
        db.close();
      }
    });
  }

  remove(key: string): Promise<void> {
    return this.lock(async () => {
      const db = await openDb(this.factory, this.dbName);
      try {
        await txDone(db, [JOBS], (tx) => request(tx.objectStore(JOBS).delete(key)));
      } finally {
        db.close();
      }
    });
  }

  waiting(): Promise<PostJob[]> {
    return this.list().then((jobs) => jobs.filter((job) => job.status === "waiting").sort((a, b) => a.enqueuedAt - b.enqueuedAt));
  }

  /**
   * Record a job the user approved. A waiting or leased job is left as it is,
   * so a second confirm cannot clear the claim and send it again.
   */
  ensureWaiting(job: PostJob): Promise<PostJob> {
    return this.lock(async () => {
      const db = await openDb(this.factory, this.dbName);
      try {
        return await txDone(db, [JOBS], async (tx) => {
          const jobs = tx.objectStore(JOBS);
          const existing = await request<PostJob | undefined>(jobs.get(job.key));
          if (existing && existing.status === "waiting") return existing;
          const next: PostJob = existing && existing.status === "failed"
            ? { ...existing, status: "waiting", failReason: "", claimedAt: null, claimId: null }
            : { ...job, status: "waiting", failReason: "", claimedAt: null, claimId: null };
          await request(jobs.put(next));
          return next;
        });
      } finally {
        db.close();
      }
    });
  }

  /**
   * Take the job for this flush. One readwrite transaction reads the lease and writes it,
   * so two stores cannot both win. A lease held by this service worker and younger than
   * two minutes is left alone. A lease from any other worker id is already dead.
   */
  claim(key: string, now: number, leaseMs = CLAIM_LEASE_MS, ownerId = FLUSH_INSTANCE_ID): Promise<PostJob | null> {
    return this.lock(async () => {
      const db = await openDb(this.factory, this.dbName);
      try {
        return await txDone(db, [JOBS], async (tx) => {
          const jobs = tx.objectStore(JOBS);
          const job = await request<PostJob | undefined>(jobs.get(key));
          if (!job || job.status !== "waiting") return null;
          if (leaseHeld(job, now, leaseMs, ownerId)) return null;
          const claimed = { ...job, claimedAt: now, claimId: ownerId };
          await request(jobs.put(claimed));
          return claimed;
        });
      } finally {
        db.close();
      }
    });
  }

  /** Remember how a job ended, then delete it. Settle reads this instead of treating a missing job as posted. */
  complete(key: string, outcome: JobEnd["outcome"], at: number | null, now = Date.now()): Promise<void> {
    return this.lock(async () => {
      const db = await openDb(this.factory, this.dbName);
      try {
        await txDone(db, [JOBS, ENDS], async (tx) => {
          const jobs = tx.objectStore(JOBS);
          const ends = tx.objectStore(ENDS);
          const prior = await request<JobEnd | undefined>(ends.get(key));
          if (!prior || prior.until <= now || outcome === "sent" || prior.outcome !== "sent") {
            const end: JobEnd = { key, outcome, at: outcome === "sent" ? at : null, until: now + TERMINAL_TTL_MS };
            await request(ends.put(end));
          }
          await request(jobs.delete(key));
        });
      } finally {
        db.close();
      }
    });
  }

  endOf(key: string, now = Date.now()): Promise<JobEnd | null> {
    return this.lock(async () => {
      const db = await openDb(this.factory, this.dbName);
      try {
        return await txDone(db, [ENDS], async (tx) => {
          const ends = tx.objectStore(ENDS);
          const row = await request<JobEnd | undefined>(ends.get(key));
          if (!row || row.until <= now) return null;
          return row;
        });
      } finally {
        db.close();
      }
    });
  }

  private lock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async readAll(): Promise<PostJob[]> {
    const db = await openDb(this.factory, this.dbName);
    try {
      return await txDone(db, [JOBS], (tx) => request<PostJob[]>(tx.objectStore(JOBS).getAll()));
    } finally {
      db.close();
    }
  }
}

function openDb(factory: IDBFactory, name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = factory.open(name, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(JOBS)) db.createObjectStore(JOBS, { keyPath: "key" });
      if (!db.objectStoreNames.contains(ENDS)) db.createObjectStore(ENDS, { keyPath: "key" });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("posts-open"));
  });
}

function request<T>(idb: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    idb.onsuccess = () => resolve(idb.result);
    idb.onerror = () => reject(idb.error ?? new Error("posts-req"));
  });
}

function leaseHeld(job: PostJob, now: number, leaseMs: number, ownerId: string): boolean {
  return job.claimId === ownerId && typeof job.claimedAt === "number" && now - job.claimedAt < leaseMs;
}

function txDone<T>(db: IDBDatabase, stores: string[], fn: (tx: IDBTransaction) => Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(stores, "readwrite");
    let value: T;
    let settled = false;
    let completed = false;
    const fail = (error: unknown) => reject(error);
    fn(tx).then(
      (next) => {
        value = next;
        settled = true;
        if (completed) resolve(value);
      },
      fail,
    );
    tx.oncomplete = () => {
      completed = true;
      if (settled) resolve(value);
    };
    tx.onerror = () => fail(tx.error ?? new Error("posts-tx"));
  });
}
