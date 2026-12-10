import { RAW } from "../api/routes";
import type { RawPointer } from "../shared/types";
import { RawQueue, type QueuedRaw } from "./queue";

export type Scope = "org" | "team" | "personal";

export interface SaveInput {
  thread: string;
  author: string;
  body: string;
  ext_id: string;
  scope: Scope;
  layer_id: string;
}

export interface SaveResult {
  localId: number | null;
  created: boolean;
  queued: boolean;
  duplicate: boolean;
}

export interface RawStoreOptions {
  storeUrl: string;
  /** ctxlayer server origin. Raw is refused if this is the same origin. */
  apiBase: string;
  /** ctxlayer agent credential. Sent only to the raw store, never logged. */
  token: string;
  fetchImpl?: typeof fetch;
  queue?: RawQueue;
}

/**
 * ctx-local HTTP client. POST /v1/save, /v1/search, /v1/make_pointer, /v1/expand
 * with the agent bearer token. GET /v1/health has no token.
 * A failed save is queued. flush() retries it in order.
 */
export class RawStore {
  private readonly queue: RawQueue;
  constructor(private readonly options: RawStoreOptions) {
    this.queue = options.queue ?? new RawQueue();
  }

  async health(): Promise<{ ok: boolean }> {
    const data = await this.request("GET", RAW.health, undefined, false);
    return { ok: Boolean(data && typeof data === "object" && (data as { ok?: boolean }).ok) };
  }

  async save(input: SaveInput): Promise<SaveResult> {
    refuseIfSameOrigin(this.options.apiBase, this.options.storeUrl);
    try {
      const saved = await this.postSave(input);
      return { localId: saved.local_id, created: saved.created, queued: false, duplicate: !saved.created };
    } catch {
      const queued = await this.queue.enqueue(input);
      if (!queued.accepted) throw new Error("raw-queue-blocked");
      return { localId: null, created: false, queued: !queued.duplicate, duplicate: queued.duplicate };
    }
  }

  async search(query: string, thread?: string, scope?: Scope, k = 5): Promise<unknown> {
    return this.request("POST", RAW.search, { query, thread, scope, k }, true);
  }

  async makePointer(thread: string, layerId: string, msgIdFrom: number, msgIdTo: number): Promise<RawPointer> {
    const data = await this.request(
      "POST",
      RAW.makePointer,
      { thread, layer_id: layerId, msg_id_from: msgIdFrom, msg_id_to: msgIdTo },
      true,
    );
    return parsePointer(data);
  }

  async expand(pointer: RawPointer): Promise<unknown> {
    return this.request("POST", RAW.expand, { pointer }, true);
  }

  /**
   * Send queued saves in order. Called on the has-new alarm and whenever the
   * ctxlayer connection comes back. Returns how many saves landed.
   */
  async flush(): Promise<{ sent: number; blocked: boolean; reason: string }> {
    return this.queue.flush(async (row) => {
      await this.postSave(row);
    });
  }

  status() {
    return this.queue.status();
  }

  private async postSave(input: SaveInput | QueuedRaw): Promise<{ local_id: number; created: boolean }> {
    refuseIfSameOrigin(this.options.apiBase, this.options.storeUrl);
    const data = await this.request(
      "POST",
      RAW.save,
      {
        thread: input.thread,
        author: input.author,
        body: input.body,
        ext_id: input.ext_id,
        scope: input.scope,
        layer_id: input.layer_id,
      },
      true,
    );
    if (!data || typeof data !== "object" || typeof (data as { local_id?: unknown }).local_id !== "number") {
      throw new Error("raw-unreachable");
    }
    const row = data as { local_id: number; created?: boolean };
    return { local_id: row.local_id, created: row.created !== false };
  }

  private async request(method: "GET" | "POST", path: string, body: unknown, auth: boolean): Promise<unknown> {
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const headers: Record<string, string> = { "content-type": "application/json", connection: "close" };
    if (auth) {
      if (!this.options.token) throw new Error("missing credential");
      headers.authorization = `Bearer ${this.options.token}`;
    }
    let response: Response;
    try {
      response = await fetchImpl(`${this.options.storeUrl.replace(/\/+$/, "")}${path}`, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    } catch {
      throw new Error("raw-unreachable");
    }
    if (!response.ok) throw new Error("raw-unreachable");
    const text = await response.text();
    if (!text) return {};
    return JSON.parse(text) as unknown;
  }
}

export function refuseIfSameOrigin(apiBase: string, storeUrl: string): void {
  if (!apiBase || !storeUrl) return;
  const api = new URL(apiBase);
  const store = new URL(storeUrl);
  if (api.origin === store.origin) {
    throw new Error("raw store URL must not be the ctxlayer server");
  }
}

export function parsePointer(data: unknown): RawPointer {
  if (!data || typeof data !== "object") throw new Error("raw-unreachable");
  const row = data as Partial<RawPointer>;
  if (
    row.v !== 1 ||
    typeof row.store_id !== "string" ||
    typeof row.device_id !== "string" ||
    typeof row.thread !== "string" ||
    typeof row.layer_id !== "string" ||
    typeof row.msg_id_from !== "number" ||
    typeof row.msg_id_to !== "number" ||
    typeof row.sha256 !== "string" ||
    (row.scope !== "org" && row.scope !== "team" && row.scope !== "personal")
  ) {
    throw new Error("raw-unreachable");
  }
  return {
    v: 1,
    store_id: row.store_id,
    device_id: row.device_id,
    thread: row.thread,
    msg_id_from: row.msg_id_from,
    msg_id_to: row.msg_id_to,
    sha256: row.sha256,
    scope: row.scope,
    layer_id: row.layer_id,
  };
}

/** Alarm and reconnect both flush only while the ctxlayer connection is up. */
export async function flushWhenOnline(online: boolean, flush: () => Promise<unknown>): Promise<boolean> {
  if (!online) return false;
  await flush();
  return true;
}
