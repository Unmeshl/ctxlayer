export const MAX_QUEUED = 1000;
export const MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** A ctx-local POST /v1/save body, held until the store accepts it. The bearer token is not stored. */
export interface QueuedRaw {
  key: string;
  seq: number;
  thread: string;
  layer_id: string;
  ext_id: string;
  author: string;
  body: string;
  scope: "org" | "team" | "personal" | "";
  enqueued_at: number;
}

export interface EnqueueInput {
  thread: string;
  layer_id: string;
  ext_id: string;
  author: string;
  body: string;
  scope: "org" | "team" | "personal" | "";
}

export interface EnqueueResult {
  accepted: boolean;
  duplicate: boolean;
  blocked: boolean;
  reason: "" | "cap" | "age";
}

interface Meta {
  nextSeq: number;
  blocked: boolean;
  reason: "" | "cap" | "age";
}

const DB_NAME = "ctxlayer-raw";
const DB_VERSION = 1;
const ROWS = "rows";
const META = "meta";

export class RawQueue {
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly factory: IDBFactory = indexedDB,
    private readonly now: () => number = Date.now,
    private readonly dbName: string = DB_NAME,
  ) {}

  enqueue(input: EnqueueInput): Promise<EnqueueResult> {
    return this.lock(() => this.enqueueLocked(input));
  }

  list(): Promise<QueuedRaw[]> {
    return this.lock(async () => {
      const rows = await this.readRows();
      rows.sort((a, b) => a.seq - b.seq);
      return rows;
    });
  }

  status(): Promise<{ blocked: boolean; reason: "" | "cap" | "age"; count: number }> {
    return this.lock(async () => {
      const rows = await this.readRows();
      const meta = await this.readMeta();
      const reason = blockReason(rows, this.now());
      return { blocked: meta.blocked || Boolean(reason), reason: meta.blocked ? meta.reason || reason : reason, count: rows.length };
    });
  }

  flush(send: (row: QueuedRaw) => Promise<void>): Promise<{ sent: number; blocked: boolean; reason: "" | "cap" | "age" }> {
    return this.lock(async () => {
      const pending = (await this.readRows()).sort((a, b) => a.seq - b.seq);
      let sent = 0;
      for (const row of pending) {
        try {
          await send(row);
        } catch {
          const meta = await this.readMeta();
          return { sent, blocked: meta.blocked, reason: meta.reason };
        }
        await this.deleteKey(row.key);
        sent += 1;
      }
      const left = await this.readRows();
      const reason = blockReason(left, this.now());
      const meta = await this.readMeta();
      await this.writeMeta({ nextSeq: meta.nextSeq, blocked: Boolean(reason), reason });
      return { sent, blocked: Boolean(reason), reason };
    });
  }

  private async enqueueLocked(input: EnqueueInput): Promise<EnqueueResult> {
    const key = queueKey(input.thread, input.layer_id, input.ext_id);
    const rows = await this.readRows();
    const existing = rows.find((row) => row.key === key);
    const meta = await this.readMeta();
    if (existing) {
      return { accepted: true, duplicate: true, blocked: meta.blocked, reason: meta.reason };
    }
    const reason = blockReason(rows, this.now());
    if (reason) {
      await this.writeMeta({ ...meta, blocked: true, reason });
      return { accepted: false, duplicate: false, blocked: true, reason };
    }
    const row: QueuedRaw = {
      key,
      seq: meta.nextSeq,
      thread: input.thread,
      layer_id: input.layer_id,
      ext_id: input.ext_id,
      author: input.author,
      body: input.body,
      scope: input.scope,
      enqueued_at: this.now(),
    };
    await this.writeRow(row);
    const after = rows.concat(row);
    const nextReason = blockReason(after, this.now());
    await this.writeMeta({ nextSeq: meta.nextSeq + 1, blocked: Boolean(nextReason), reason: nextReason });
    return { accepted: true, duplicate: false, blocked: Boolean(nextReason), reason: nextReason };
  }

  private lock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async readRows(): Promise<QueuedRaw[]> {
    const db = await openDb(this.factory, this.dbName);
    try {
      return await txDone(db, (rows) => request<QueuedRaw[]>(rows.getAll()));
    } finally {
      db.close();
    }
  }

  private async readMeta(): Promise<Meta> {
    const db = await openDb(this.factory, this.dbName);
    try {
      const row = await txDone(db, (_rows, meta) => request<Meta | undefined>(meta.get("state")));
      return row ?? { nextSeq: 1, blocked: false, reason: "" };
    } finally {
      db.close();
    }
  }

  private async writeRow(row: QueuedRaw): Promise<void> {
    const db = await openDb(this.factory, this.dbName);
    try {
      await txDone(db, (rows) => request(rows.put(row)));
    } finally {
      db.close();
    }
  }

  private async writeMeta(meta: Meta): Promise<void> {
    const db = await openDb(this.factory, this.dbName);
    try {
      await txDone(db, (_rows, store) => request(store.put(meta, "state")));
    } finally {
      db.close();
    }
  }

  private async deleteKey(key: string): Promise<void> {
    const db = await openDb(this.factory, this.dbName);
    try {
      await txDone(db, (rows) => request(rows.delete(key)));
    } finally {
      db.close();
    }
  }
}

export function queueKey(thread: string, layerId: string, extId: string): string {
  return `${thread}\u0000${layerId}\u0000${extId}`;
}

function blockReason(rows: QueuedRaw[], now: number): "" | "cap" | "age" {
  if (rows.length >= MAX_QUEUED) return "cap";
  let oldest: number | null = null;
  for (const row of rows) {
    if (oldest == null || row.enqueued_at < oldest) oldest = row.enqueued_at;
  }
  if (oldest != null && now - oldest >= MAX_AGE_MS) return "age";
  return "";
}

function openDb(factory: IDBFactory, name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = factory.open(name, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(ROWS)) db.createObjectStore(ROWS, { keyPath: "key" });
      if (!db.objectStoreNames.contains(META)) db.createObjectStore(META);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("queue-open"));
  });
}

function request<T>(idb: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    idb.onsuccess = () => resolve(idb.result);
    idb.onerror = () => reject(idb.error ?? new Error("queue-req"));
  });
}

function txDone<T>(db: IDBDatabase, fn: (rows: IDBObjectStore, meta: IDBObjectStore) => Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction([ROWS, META], "readwrite");
    let value: T;
    let settled = false;
    let completed = false;
    let failed = false;
    const fail = (error: unknown) => {
      if (failed) return;
      failed = true;
      reject(error);
      try {
        tx.abort();
      } catch {
        /* already finished */
      }
    };
    fn(tx.objectStore(ROWS), tx.objectStore(META)).then(
      (next) => {
        value = next;
        settled = true;
        if (completed) resolve(value);
      },
      fail,
    );
    tx.oncomplete = () => {
      completed = true;
      if (!failed && settled) resolve(value);
    };
    tx.onerror = () => fail(tx.error ?? new Error("queue-tx"));
    tx.onabort = () => fail(tx.error ?? new Error("queue-tx"));
  });
}
