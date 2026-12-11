import { HttpError, isRetryable } from "../shared/errors";
import type { ContextSlice, RawPointer } from "../shared/types";
import { withRetry } from "./retry";
import { ROUTES } from "./routes";

export interface IngestSummaryInput {
  thread: string;
  summary: string;
  externalId: string;
  pointer: RawPointer;
  /** Full raw bodies. Used only to refuse the request. Never serialized. */
  rawBodies: string[];
  /** Trim width of the placeholder summarizer. A raw body longer than this must not appear. */
  lineChars: number;
}

export interface CtxApiOptions {
  base: string;
  token: string;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  attempts?: number;
}

export class CtxApi {
  constructor(private readonly options: CtxApiOptions) {}

  async hasNew(thread: string, ignore?: string[]): Promise<{ count: number; agent: string }> {
    const data = await this.post(ROUTES.hasNew, {
      thread,
      ...(ignore ? { ignore } : {}),
    });
    const agent = data && typeof data === "object" && typeof (data as { agent?: unknown }).agent === "string"
      ? (data as { agent: string }).agent
      : "";
    if (typeof data === "number") return { count: data, agent };
    if (typeof data === "string" && data.trim() !== "" && Number.isFinite(Number(data))) return { count: Number(data), agent };
    if (data && typeof data === "object") {
      const row = data as { count?: unknown; n?: unknown };
      if (typeof row.count === "number") return { count: row.count, agent };
      if (typeof row.n === "number") return { count: row.n, agent };
    }
    throw new Error("ctxlayer request failed (bad has-new)");
  }

  async rooms(): Promise<string[]> {
    const data = await this.request("GET", ROUTES.rooms);
    if (!data || typeof data !== "object" || !Array.isArray((data as { rooms?: unknown }).rooms)) {
      throw new Error("ctxlayer request failed (bad rooms)");
    }
    return (data as { rooms: unknown[] }).rooms.filter((room): room is string => typeof room === "string" && room.length > 0);
  }

  async context(thread: string, onlyNew = true): Promise<ContextSlice> {
    const data = await this.post(ROUTES.context, { thread, only_new: onlyNew });
    if (!data || typeof data !== "object") throw new Error("ctxlayer request failed (bad context)");
    const row = data as Partial<ContextSlice>;
    return {
      last_id: typeof row.last_id === "number" ? row.last_id : 0,
      version: typeof row.version === "number" ? row.version : 0,
      needs_summary: Boolean(row.needs_summary),
      summary: typeof row.summary === "string" ? row.summary : "",
      messages: Array.isArray(row.messages)
        ? row.messages.map((m) => ({
            id: Number(m.id),
            author: String(m.author ?? ""),
            body: String(m.body ?? ""),
            is_new: Boolean(m.is_new),
            when: typeof m.when === "string" ? m.when : typeof (m as unknown as { ts?: unknown }).ts === "string" ? String((m as unknown as { ts: string }).ts) : "",
          }))
        : [],
    };
  }

  async ingestSummary(input: IngestSummaryInput): Promise<{ id: number | null; duplicate: boolean }> {
    const payload = summaryPayload(input);
    assertSummaryPayload(payload, input.rawBodies, input.lineChars);
    const data = await this.post(ROUTES.ingest, payload);
    if (!data || typeof data !== "object") {
      if (data === "duplicate") return { id: null, duplicate: true };
      const id = Number(data);
      return { id: Number.isFinite(id) ? id : null, duplicate: false };
    }
    const row = data as { id?: unknown; duplicate?: unknown };
    return {
      id: typeof row.id === "number" ? row.id : null,
      duplicate: row.duplicate === true,
    };
  }

  async commit(thread: string, upto: number, expectedVersion?: number): Promise<{ version: number | null }> {
    const data = await this.post(ROUTES.commit, {
      thread,
      upto,
      ...(expectedVersion != null ? { expected_version: expectedVersion } : {}),
    });
    if (!data || typeof data !== "object") return { version: null };
    const version = (data as { version?: unknown }).version;
    return { version: typeof version === "number" ? version : null };
  }

  private post(path: string, body: unknown): Promise<unknown> {
    return this.request("POST", path, body);
  }

  private async request(method: "GET" | "POST", path: string, body?: unknown): Promise<unknown> {
    const token = this.options.token;
    if (!token) throw new Error("missing credential");
    const base = this.options.base.replace(/\/+$/, "");
    if (!base) throw new Error("missing-api");
    const fetchImpl = this.options.fetchImpl ?? fetch;
    return withRetry(
      async () => {
        let response: Response;
        try {
          response = await fetchImpl(`${base}${path}`, {
            method,
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${token}`,
            },
            ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          });
        } catch {
          throw new HttpError(0);
        }
        if (!response.ok) throw new HttpError(response.status);
        const text = await response.text();
        if (!text) return {};
        try {
          return JSON.parse(text) as unknown;
        } catch {
          return text;
        }
      },
      { attempts: this.options.attempts ?? 3, sleep: this.options.sleep, isRetryable },
    );
  }
}

/** Summary text, then the spec A.1 pointer and the via-extension marker, all inside body. */
export function summaryBody(summary: string, pointer: RawPointer): string {
  const encoded = JSON.stringify({
    v: pointer.v,
    store_id: pointer.store_id,
    device_id: pointer.device_id,
    thread: pointer.thread,
    msg_id_from: pointer.msg_id_from,
    msg_id_to: pointer.msg_id_to,
    sha256: pointer.sha256,
    scope: pointer.scope,
    layer_id: pointer.layer_id,
  });
  return `${summary}\n\nvia extension\n${encoded}`;
}

export function summaryPayload(input: IngestSummaryInput): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    thread: input.thread,
    body: summaryBody(input.summary, input.pointer),
    external_id: input.externalId,
    target_scope: input.pointer.scope,
    store_id: input.pointer.store_id,
    device_id: input.pointer.device_id,
  };
  if (input.pointer.layer_id) payload.target_layer_id = input.pointer.layer_id;
  return payload;
}

export function assertSummaryPayload(payload: unknown, rawBodies: string[], lineChars: number): void {
  const json = JSON.stringify(payload);
  const record = payload as Record<string, unknown>;
  if ("raw" in record || "raw_body" in record || "transcript" in record) {
    throw new Error("refusing to send raw text to the ctxlayer server");
  }
  for (const raw of rawBodies) {
    if (raw.length > lineChars && json.includes(raw)) {
      throw new Error("refusing to send raw text to the ctxlayer server");
    }
  }
}
