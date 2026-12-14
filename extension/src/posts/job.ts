import { HttpError } from "../shared/errors";
import { MAX_AGE_MS } from "../raw/queue";
import type { LayerScope, RawPointer } from "../shared/types";

export type PostPhase = "save" | "pointer" | "ingest";
export type PostStatus = "waiting" | "failed" | "expired";
export type FailReason = "" | "rejected" | "forbidden" | "conflict";

/** One post the user already approved. Cleared only after ingest returns 200. */
export interface PostJob {
  key: string;
  /** Stable id of the chat message. Several job ids can belong to one message; at most one is live. */
  messageKey?: string;
  externalId: string;
  extId: string;
  thread: string;
  role: "user" | "assistant";
  raw: string;
  summary: string;
  scope: LayerScope;
  layerId: string;
  site: string;
  path: string;
  index: number;
  generation: number;
  enqueuedAt: number;
  phase: PostPhase;
  localId: number | null;
  pointer: RawPointer | null;
  status: PostStatus;
  failReason: FailReason;
  /** When ingest returned 200. Already posted shows this, not the queue time. */
  sentAt: number | null;
  /** Do not try this job again until then. Other jobs keep moving. */
  nextAttemptAt?: number | null;
  /** The tab that queued an id-less post, so a new-chat URL change rekeys only that tab. */
  pageId?: string;
  /** Server base URL at enqueue. Missing on jobs queued before this field existed. */
  serverUrl?: string;
  /** Agent name from has-new at enqueue. Not the token. Missing on older jobs. */
  agent?: string;
  /** Set when the open connection is not the one this job was queued under. The job stays waiting. */
  holdReason?: "" | "connection";
}

/** How long a retrying job waits before the flush tries it again. */
export const POST_BACKOFF_MS = 30_000;

export type StepOutcome =
  | { type: "done"; job: PostJob }
  | { type: "waiting"; job: PostJob }
  | { type: "failed"; job: PostJob }
  | { type: "expired"; job: PostJob }
  | { type: "canceled"; job: PostJob };

export function postExpired(job: PostJob, now: number): boolean {
  return now - job.enqueuedAt >= MAX_AGE_MS;
}

export function classifyPostFailure(error: unknown): "retry" | FailReason {
  if (error instanceof HttpError && error.status === 401) return "rejected";
  if (error instanceof HttpError && error.status === 403) return "forbidden";
  if (error instanceof HttpError && error.status === 409) return "conflict";
  return "retry";
}

export interface PostStepDeps {
  now: number;
  save: (job: PostJob) => Promise<{ localId: number; layerId: string; scope: LayerScope }>;
  pointer: (job: PostJob) => Promise<RawPointer>;
  ingest: (job: PostJob) => Promise<void>;
  put: (job: PostJob) => Promise<void>;
  remove: (key: string, sentAt?: number | null) => Promise<void>;
  /** Re-read under the queue lock. False means the job was canceled and must not be ingested. */
  stillOpen?: (key: string) => Promise<boolean>;
}

/** Run the next unfinished steps. A network failure stops here. 401 and 403 mark the job failed and do not retry. */
export async function stepPost(job: PostJob, deps: PostStepDeps): Promise<StepOutcome> {
  if (job.status === "failed") return { type: "failed", job };
  if (job.status === "expired" || postExpired(job, deps.now)) {
    const expired = { ...job, status: "expired" as const };
    await deps.remove(job.key, null);
    return { type: "expired", job: expired };
  }
  let current = job;
  try {
    if (current.phase === "save") {
      const saved = await deps.save(current);
      current = {
        ...current,
        localId: saved.localId,
        layerId: saved.layerId || current.layerId,
        scope: saved.scope || current.scope,
        phase: "pointer",
      };
      await deps.put(current);
    }
    if (current.phase === "pointer") {
      const pointer = await deps.pointer(current);
      current = { ...current, pointer, phase: "ingest" };
      await deps.put(current);
    }
    if (current.phase === "ingest" && current.pointer) {
      if (deps.stillOpen && !(await deps.stillOpen(current.key))) return { type: "canceled", job: current };
      await deps.ingest(current);
      const sentAt = Date.now();
      const sent = { ...current, sentAt };
      await deps.remove(current.key, sentAt);
      return { type: "done", job: sent };
    }
    return { type: "waiting", job: current };
  } catch (error) {
    const kind = classifyPostFailure(error);
    if (kind === "retry") {
      await deps.put(current);
      return { type: "waiting", job: current };
    }
    const failed = { ...current, status: "failed" as const, failReason: kind };
    await deps.put(failed);
    return { type: "failed", job: failed };
  }
}

/** What the pill may call this message. Already posted only after ingest. */
export function postSurface(input: { ingested: boolean; job: Pick<PostJob, "status"> | null }): "already" | "queued" | "failed" | "expired" | "preview" {
  if (input.job?.status === "waiting") return "queued";
  if (input.job?.status === "failed") return "failed";
  if (input.job?.status === "expired") return "expired";
  if (input.ingested) return "already";
  return "preview";
}
