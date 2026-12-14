import { CtxApi } from "../api/client";
import { formatClock, formatInsert, type InsertDraft } from "../domain/format";
import { stepPost, POST_BACKOFF_MS, type FailReason, type PostJob } from "../posts/job";
import { adoptQueuedConnection, dropJob, enqueue, finish, knownAgent, liveJob, messageKeyOf, recordOf, sameJobConnection, serverBase, withQueue, type PostStore, type QueueState } from "../posts/store";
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
  | { kind: "already_posted"; at: number | null }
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
    messageKey?: string;
    again?: boolean;
    pageId?: string;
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
  const messageKey = input.messageKey || input.externalId;
  const stored = await withQueue(deps.posts, async (state) => {
    const again = input.again === true;
    const live = liveJob(state, messageKey);
    if (live && !again) return live;
    const sent = state.records.find((item) => item.until > now && item.outcome === "sent" && (item.messageKey === messageKey || item.key === messageKey));
    if (sent && !again) return null;
    const jobId = crypto.randomUUID();
    const job: PostJob = {
      key: jobId,
      messageKey,
      externalId: jobId,
      extId: jobId,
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
      sentAt: null,
      nextAttemptAt: null,
      pageId: input.pageId,
      serverUrl: serverBase(settings.serverUrl),
      ...(knownAgent(settings.agent) ? { agent: settings.agent.trim() } : {}),
      holdReason: "",
    };
    dropExpiredSiblings(state, job);
    return enqueue(state, job, now, again);
  });
  if (!stored) {
    const sent = (await deps.posts.load()).records.find((item) => item.until > Date.now() && item.outcome === "sent" && (item.messageKey === messageKey || item.key === messageKey));
    if (sent) return { kind: "posted", duplicate: true, at: sent.at };
    return { kind: "queued" };
  }
  const report = await flushPostJobs(settings, deps);
  return settleReportedPost(stored.key, report, deps.posts);
}

export async function cancelQueuedJob(
  posts: PostStore,
  messageKey: string,
): Promise<{ kind: "canceled" } | { kind: "already_posted"; at: number | null } | { kind: "not_found" }> {
  return posts.cancel(messageKey);
}

export async function flushPostJobs(
  settings: Settings,
  deps: { api: Pick<CtxApi, "ingestSummary">; raw: Pick<RawStore, "saveNow" | "makePointer">; posts: PostStore; now?: number },
): Promise<FlushReport> {
  const sent: PostJob[] = [];
  const expired: PostJob[] = [];
  let failed: PostJob | null = null;
  for (;;) {
    const step = await withQueue(deps.posts, (state) => runOne(state, settings, deps));
    if (step.type === "empty") break;
    if (step.type === "deferred" || step.type === "dropped") continue;
    if (step.type === "done") sent.push(step.job);
    else if (step.type === "expired") expired.push(step.job);
    else if (step.type === "failed") {
      failed = step.job;
      break;
    }
  }
  return { sent, failed, expired };
}

async function runOne(
  state: QueueState,
  settings: Settings,
  deps: { api: Pick<CtxApi, "ingestSummary">; raw: Pick<RawStore, "saveNow" | "makePointer">; posts: PostStore; now?: number },
): Promise<{ type: "empty" | "deferred" | "dropped" } | { type: "done" | "expired" | "failed"; job: PostJob }> {
  const now = deps.now ?? Date.now();
  adoptQueuedConnection(state, settings);
  const waiting = state.jobs
    .filter((job) => job.status === "waiting" && (job.nextAttemptAt ?? 0) <= now)
    .sort((a, b) => a.enqueuedAt - b.enqueuedAt);
  if (waiting.length === 0) return { type: "empty" };
  let dropped = false;
  for (const candidate of waiting) {
    if (recordOf(state, candidate.key, now)?.outcome !== "canceled") continue;
    dropJob(state, candidate.key);
    dropped = true;
  }
  const open = waiting.filter((candidate) => state.jobs.some((item) => item.key === candidate.key));
  let job: PostJob | undefined;
  for (const candidate of open) {
    if (!sameJobConnection(candidate, settings)) {
      candidate.holdReason = "connection";
      continue;
    }
    job = candidate;
    break;
  }
  if (!job) return dropped ? { type: "dropped" } : { type: "empty" };
  job.holdReason = "";
  const outcome = await stepPost(job, postDeps(state, settings, deps, now));
  if (outcome.type === "done") return { type: "done", job: outcome.job };
  if (outcome.type === "expired") return { type: "expired", job: outcome.job };
  if (outcome.type === "failed") return { type: "failed", job: outcome.job };
  if (outcome.type === "canceled") {
    dropJob(state, job.key);
    return { type: "dropped" };
  }
  const delayed = { ...outcome.job, nextAttemptAt: now + POST_BACKOFF_MS };
  const at = state.jobs.findIndex((item) => item.key === delayed.key);
  if (at >= 0) state.jobs[at] = delayed;
  return { type: "deferred" };
}

function postDeps(
  state: QueueState,
  settings: Settings,
  deps: { api: Pick<CtxApi, "ingestSummary">; raw: Pick<RawStore, "saveNow" | "makePointer">; posts: PostStore },
  now: number,
) {
  const lineChars = new TrimmedExtractiveSummarizer().lineChars;
  return {
    now,
    put: async (job: PostJob) => {
      const at = state.jobs.findIndex((item) => item.key === job.key);
      if (at >= 0) state.jobs[at] = job;
      else state.jobs.push(job);
    },
    remove: async (key: string, sentAt?: number | null) => {
      finish(state, key, sentAt == null ? "expired" : "sent", sentAt ?? null, now);
    },
    stillOpen: async (key: string) => {
      if (recordOf(state, key, now)?.outcome === "canceled") return false;
      return state.jobs.find((job) => job.key === key)?.status === "waiting";
    },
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

function dropExpiredSiblings(state: QueueState, job: PostJob): void {
  state.jobs = state.jobs.filter(
    (other) => {
      if (other.key === job.key || other.status !== "expired") return true;
      if (job.messageKey && messageKeyOf(other) === job.messageKey) return false;
      return !(other.site === job.site && other.path === job.path && other.index === job.index);
    },
  );
}

/** The flush we just awaited, then the terminal record. A missing job is not posted. */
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
