import { CtxApi } from "../api/client";
import { formatClock, formatInsert, type InsertDraft } from "../domain/format";
import { stepPost, type FailReason, type PostJob } from "../posts/job";
import type { PostStore } from "../posts/store";
import type { RawStore, SaveInput } from "../raw/client";
import { POST_CAP } from "../shared/settings";
import type { Settings } from "../shared/types";
import { HttpError } from "../shared/errors";
import { TrimmedExtractiveSummarizer } from "../summary/summarizer";

export interface InsertPreview {
  state: "preview" | "empty" | "signedout" | "unreachable" | "no-room";
  draft: InsertDraft | null;
}

/** Context only. Does not call commit, so the room is not marked read. */
export async function loadInsertPreview(api: Pick<CtxApi, "context">, settings: Settings, now: Date): Promise<InsertPreview> {
  if (!settings.credential) return { state: "signedout", draft: null };
  if (!settings.thread) return { state: "no-room", draft: null };
  try {
    const slice = await api.context(settings.thread, false);
    const draft = formatInsert({
      room: settings.thread,
      timeLabel: formatClock(now),
      summary: slice.summary,
      messages: slice.messages,
      cap: settings.cap,
    });
    return { state: draft.empty ? "empty" : "preview", draft };
  } catch (error) {
    if (error instanceof HttpError || error instanceof Error) return { state: "unreachable", draft: null };
    return { state: "unreachable", draft: null };
  }
}

export function postPrefill(role: string, raw: string): string {
  const text = new TrimmedExtractiveSummarizer().summarize([{ author: role, body: raw }]);
  return text.length > POST_CAP ? text.slice(0, POST_CAP) : text;
}

export type PostResult =
  | { kind: "posted"; duplicate: boolean }
  | { kind: "queued" }
  | { kind: "failed"; reason: FailReason }
  | { kind: "expired" };

export async function sendApprovedPost(
  settings: Settings,
  input: {
    raw: string;
    approved: string;
    role: "user" | "assistant";
    extId: string;
    externalId: string;
    site?: string;
    path?: string;
    index?: number;
    generation?: number;
  },
  deps: { api: Pick<CtxApi, "ingestSummary">; raw: Pick<RawStore, "saveNow" | "makePointer">; posts: PostStore; now?: number },
): Promise<PostResult> {
  if (!settings.credential) throw new Error("missing credential");
  if (!settings.serverUrl) throw new Error("missing-api");
  if (!settings.thread) throw new Error("missing-thread");
  if (!input.approved.trim()) throw new Error("no-turns");
  const now = deps.now ?? Date.now();
  const existing = await deps.posts.get(input.externalId);
  const job: PostJob = existing ?? {
    key: input.externalId,
    externalId: input.externalId,
    extId: input.extId,
    thread: settings.thread,
    role: input.role,
    raw: input.raw,
    summary: input.approved,
    scope: settings.scope,
    layerId: settings.layerId,
    site: input.site ?? "",
    path: input.path ?? "",
    index: input.index ?? 0,
    generation: input.generation ?? 0,
    enqueuedAt: now,
    phase: "save",
    localId: null,
    pointer: null,
    status: "waiting",
    failReason: "",
    claimedAt: null,
    sentAt: null,
  };
  await dropExpiredSiblings(deps.posts, job);
  const stored = await deps.posts.ensureWaiting(job);
  const report = await flushPostJobs(settings, deps);
  return resultFor(stored.key, report);
}

const flushFlights = new WeakMap<PostStore, Promise<{ sent: PostJob[]; failed: PostJob | null; expired: PostJob[] }>>();

export async function flushPostJobs(
  settings: Settings,
  deps: { api: Pick<CtxApi, "ingestSummary">; raw: Pick<RawStore, "saveNow" | "makePointer">; posts: PostStore; now?: number },
): Promise<{ sent: PostJob[]; failed: PostJob | null; expired: PostJob[] }> {
  const inflight = flushFlights.get(deps.posts);
  if (inflight) return inflight;
  const run = flushPostJobsOnce(settings, deps).finally(() => flushFlights.delete(deps.posts));
  flushFlights.set(deps.posts, run);
  return run;
}

async function flushPostJobsOnce(
  settings: Settings,
  deps: { api: Pick<CtxApi, "ingestSummary">; raw: Pick<RawStore, "saveNow" | "makePointer">; posts: PostStore; now?: number },
): Promise<{ sent: PostJob[]; failed: PostJob | null; expired: PostJob[] }> {
  const now = deps.now ?? Date.now();
  const waiting = await deps.posts.waiting();
  const sent: PostJob[] = [];
  const expired: PostJob[] = [];
  let failed: PostJob | null = null;
  for (const job of waiting) {
    const claimed = await deps.posts.claim(job.key, now);
    if (!claimed) continue;
    const outcome = await stepPost(claimed, postDeps(settings, deps, now));
    if (outcome.type === "done") sent.push(outcome.job);
    else if (outcome.type === "expired") expired.push(await releaseClaim(deps.posts, outcome.job));
    else if (outcome.type === "failed") {
      failed = await releaseClaim(deps.posts, outcome.job);
      break;
    } else {
      await releaseClaim(deps.posts, outcome.job);
      break;
    }
  }
  return { sent, failed, expired };
}

async function releaseClaim(posts: PostStore, job: PostJob): Promise<PostJob> {
  const released = { ...job, claimedAt: null };
  await posts.put(released);
  return released;
}

function postDeps(
  settings: Settings,
  deps: { api: Pick<CtxApi, "ingestSummary">; raw: Pick<RawStore, "saveNow" | "makePointer">; posts: PostStore },
  now: number,
) {
  const lineChars = new TrimmedExtractiveSummarizer().lineChars;
  return {
    now,
    put: (job: PostJob) => deps.posts.put(job),
    remove: (key: string) => deps.posts.remove(key),
    save: async (job: PostJob) => {
      const save: SaveInput = {
        thread: job.thread,
        author: job.role,
        body: job.raw,
        ext_id: job.extId,
        scope: job.scope || settings.scope,
        layer_id: job.layerId || settings.layerId,
      };
      const saved = await deps.raw.saveNow(save);
      if (saved.localId == null) throw new HttpError(0);
      return { localId: saved.localId, layerId: saved.layerId || save.layer_id, scope: saved.scope || save.scope };
    },
    pointer: (job: PostJob) => deps.raw.makePointer(job.thread, job.layerId, job.localId ?? 0, job.localId ?? 0),
    ingest: async (job: PostJob) => {
      if (!job.pointer) throw new HttpError(0);
      await deps.api.ingestSummary({
        thread: job.thread,
        summary: job.summary,
        externalId: job.externalId,
        pointer: job.pointer,
        rawBodies: [job.raw],
        lineChars,
      });
    },
  };
}

async function dropExpiredSiblings(posts: PostStore, job: PostJob): Promise<void> {
  for (const other of await posts.list()) {
    if (other.key !== job.key && other.status === "expired" && other.site === job.site && other.path === job.path && other.index === job.index) {
      await posts.remove(other.key);
    }
  }
}

function resultFor(key: string, report: { sent: PostJob[]; failed: PostJob | null; expired: PostJob[] }): PostResult {
  if (report.sent.some((job) => job.key === key)) return { kind: "posted", duplicate: false };
  if (report.failed?.key === key) return { kind: "failed", reason: report.failed.failReason || "rejected" };
  if (report.expired.some((job) => job.key === key)) return { kind: "expired" };
  return { kind: "queued" };
}
