import { RAW_MESSAGES_PATH } from "../api/routes";
import { RawQueue, type EnqueueResult, type QueuedRaw } from "./queue";

export interface RawMessage {
  thread: string;
  layer_id: string;
  ext_id: string;
  role: "user" | "assistant";
  body: string;
  msg_id: string;
  device_id: string;
}

export interface RawStoreOptions {
  storeUrl: string;
  /** ctxlayer server origin. Raw posts to this origin are refused. */
  apiBase: string;
  fetchImpl?: typeof fetch;
  queue?: RawQueue;
}

/**
 * Writes raw turns to the local or team raw store. On network failure, queues them.
 * Does not send the ctxlayer bearer token.
 */
export class RawStore {
  private readonly queue: RawQueue;
  constructor(private readonly options: RawStoreOptions) {
    this.queue = options.queue ?? new RawQueue();
  }

  async save(message: RawMessage): Promise<EnqueueResult & { queued: boolean }> {
    refuseIfSameOrigin(this.options.apiBase, this.options.storeUrl);
    try {
      await this.post(message);
      return { accepted: true, duplicate: false, blocked: false, reason: "", queued: false };
    } catch {
      const queued = await this.queue.enqueue(message);
      if (!queued.accepted) {
        throw new Error("raw-queue-blocked");
      }
      return { ...queued, queued: !queued.duplicate };
    }
  }

  async flush(): Promise<{ sent: number; blocked: boolean; reason: string }> {
    return this.queue.flush(async (row) => {
      await this.post(row);
    });
  }

  status() {
    return this.queue.status();
  }

  private async post(message: RawMessage | QueuedRaw): Promise<void> {
    refuseIfSameOrigin(this.options.apiBase, this.options.storeUrl);
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const url = `${this.options.storeUrl.replace(/\/+$/, "")}${RAW_MESSAGES_PATH}`;
    let response: Response;
    try {
      response = await fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          thread: message.thread,
          layer_id: message.layer_id,
          ext_id: message.ext_id,
          role: message.role,
          body: message.body,
          msg_id: message.msg_id,
          device_id: message.device_id,
        }),
      });
    } catch {
      throw new Error("raw-unreachable");
    }
    if (!response.ok) throw new Error("raw-unreachable");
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
