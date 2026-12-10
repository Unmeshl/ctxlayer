import type { PostJob } from "./job";

const DB_NAME = "ctxlayer-posts";
const DB_VERSION = 1;
const JOBS = "jobs";
export const CLAIM_LEASE_MS = 2 * 60 * 1000;

export class PostStore {
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly factory: IDBFactory = indexedDB,
    private readonly dbName: string = DB_NAME,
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
        await txDone(db, (jobs) => request(jobs.put(job)));
      } finally {
        db.close();
      }
    });
  }

  remove(key: string): Promise<void> {
    return this.lock(async () => {
      const db = await openDb(this.factory, this.dbName);
      try {
        await txDone(db, (jobs) => request(jobs.delete(key)));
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
        return await txDone(db, async (jobs) => {
          const existing = await request<PostJob | undefined>(jobs.get(job.key));
          if (existing && existing.status === "waiting") return existing;
          const next: PostJob = existing && existing.status === "failed"
            ? { ...existing, status: "waiting", failReason: "", claimedAt: null }
            : { ...job, status: "waiting", failReason: "", claimedAt: null };
          await request(jobs.put(next));
          return next;
        });
      } finally {
        db.close();
      }
    });
  }

  /**
   * Take the job for this flush. One readwrite transaction reads claimedAt and writes it,
   * so two stores cannot both win. A claim younger than the lease is left alone.
   */
  claim(key: string, now: number, leaseMs = CLAIM_LEASE_MS): Promise<PostJob | null> {
    return this.lock(async () => {
      const db = await openDb(this.factory, this.dbName);
      try {
        return await txDone(db, async (jobs) => {
          const job = await request<PostJob | undefined>(jobs.get(key));
          if (!job || job.status !== "waiting") return null;
          if (typeof job.claimedAt === "number" && now - job.claimedAt < leaseMs) return null;
          const claimed = { ...job, claimedAt: now };
          await request(jobs.put(claimed));
          return claimed;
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
      return await txDone(db, (jobs) => request<PostJob[]>(jobs.getAll()));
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

function txDone<T>(db: IDBDatabase, fn: (jobs: IDBObjectStore) => Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction([JOBS], "readwrite");
    let value: T;
    let settled = false;
    let completed = false;
    const fail = (error: unknown) => reject(error);
    fn(tx.objectStore(JOBS)).then(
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
