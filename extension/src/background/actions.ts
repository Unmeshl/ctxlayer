import { CtxApi } from "../api/client";
import { formatClock, formatInsert, type InsertDraft } from "../domain/format";
import { stepPost, type FailReason, type PostJob } from "../posts/job";
import { CLAIM_LEASE_MS, FLUSH_INSTANCE_ID, type PostStore } from "../posts/store";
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
  | { kind: "posted"; duplicate: boolean; at: number | null }
  | { kind: "queued" }
  | { kind: "canceled" }
  | { kind: "failed"; reason: FailReason }
  | { kind: "expired" };

export interface FlushReport {
  sent: PostJob[];
  failed: PostJob | null;
  expired: PostJob[];
}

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
    claimId: null,
    sentAt: null,
  };
  await dropExpiredSiblings(deps.posts, job);
  const stored = await deps.posts.ensureWaiting(job);
  const report = await flushPostJobs(settings, deps);
  return settleReportedPost(stored.key, report, deps.posts);
}

interface FlushFlight {
  again: boolean;
  promise: Promise<FlushReport>;
}

const flushFlights = new Map<string, FlushFlight>();

export async function flushPostJobs(
  settings: Settings,
  deps: { api: Pick<CtxApi, "ingestSummary">; raw: Pick<RawStore, "saveNow" | "makePointer">; posts: PostStore; now?: number },
): Promise<FlushReport> {
  const inflight = flushFlights.get(deps.posts.dbName);
  if (inflight) {
    inflight.again = true;
    return inflight.promise;
  }
  const flight: FlushFlight = { again: false, promise: Promise.resolve({ sent: [], failed: null, expired: [] }) };
  flushFlights.set(deps.posts.dbName, flight);
  flight.promise = drainPostJobs(flight, settings, deps).finally(() => {
    if (flushFlights.get(deps.posts.dbName) === flight) flushFlights.delete(deps.posts.dbName);
  });
  return flight.promise;
}

async function drainPostJobs(
  flight: FlushFlight,
  settings: Settings,
  deps: { api: Pick<CtxApi, "ingestSummary">; raw: Pick<RawStore, "saveNow" | "makePointer">; posts: PostStore; now?: number },
): Promise<FlushReport> {
  const sent: PostJob[] = [];
  const expired: PostJob[] = [];
  let failed: PostJob | null = null;
  const paused = new Set<string>();
  for (;;) {
    flight.again = false;
    const now = deps.now ?? Date.now();
    const waiting = (await deps.posts.waiting()).filter((job) => !paused.has(job.key) && !leaseHeldHere(job, now));
    let claimedAny = false;
    let pausedHere = false;
    for (const job of waiting) {
      const claimed = await deps.posts.claim(job.key, now);
      if (!claimed) continue;
      claimedAny = true;
      const outcome = await stepPost(claimed, postDeps(settings, deps, now));
      if (outcome.type === "done") sent.push(outcome.job);
      else if (outcome.type === "expired") expired.push(await releaseClaim(deps.posts, outcome.job));
      else if (outcome.type === "failed") {
        failed = await releaseClaim(deps.posts, outcome.job);
        return { sent, failed, expired };
      } else {
        await releaseClaim(deps.posts, outcome.job);
        paused.add(outcome.job.key);
        pausedHere = true;
        break;
      }
    }
    if (flight.again) continue;
    const more = (await deps.posts.waiting()).filter((job) => !paused.has(job.key) && !leaseHeldHere(job, deps.now ?? Date.now()));
    if (more.length > 0 && (claimedAny || pausedHere)) continue;
    await Promise.resolve();
    if (flight.again) continue;
    const late = (await deps.posts.waiting()).filter((job) => !paused.has(job.key) && !leaseHeldHere(job, deps.now ?? Date.now()));
    if (late.length > 0 && (claimedAny || pausedHere || flight.again)) continue;
    return { sent, failed, expired };
  }
}

function leaseHeldHere(job: PostJob, now: number): boolean {
  return job.claimId === FLUSH_INSTANCE_ID && typeof job.claimedAt === "number" && now - job.claimedAt < CLAIM_LEASE_MS;
}

async function releaseClaim(posts: PostStore, job: PostJob): Promise<PostJob> {
  const released = { ...job, claimedAt: null, claimId: null };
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
    remove: (key: string, sentAt?: number | null) => deps.posts.complete(key, "sent", sentAt ?? null),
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
      await posts.complete(other.key, "expired", null);
    }
  }
}

/** The flush we just awaited, or the short record of how the job ended. A missing job is not posted. */
export async function settleReportedPost(key: string, report: FlushReport, posts: PostStore): Promise<PostResult> {
  const end = await posts.endOf(key);
  if (end?.outcome === "canceled") return { kind: "canceled" };
  const sent = report.sent.find((job) => job.key === key);
  if (sent) return { kind: "posted", duplicate: false, at: sent.sentAt };
  if (end?.outcome === "sent") return { kind: "posted", duplicate: false, at: end.at };
  if (report.failed?.key === key) return { kind: "failed", reason: report.failed.failReason || "rejected" };
  if (end?.outcome === "expired" || report.expired.some((job) => job.key === key)) return { kind: "expired" };
  const job = await posts.get(key);
  if (job?.status === "failed") return { kind: "failed", reason: job.failReason || "rejected" };
  if (job?.status === "expired") return { kind: "expired" };
  return { kind: "queued" };
}
