import { CtxApi } from "../api/client";
import { formatClock, formatInsert, type InsertDraft } from "../domain/format";
import { buildPointer } from "../raw/pointer";
import type { RawStore } from "../raw/client";
import { assertSeparateStores, POST_CAP } from "../shared/settings";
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

export async function sendApprovedPost(
  settings: Settings,
  input: { raw: string; approved: string; role: "user" | "assistant"; extId: string; externalId: string },
  deps: { api: Pick<CtxApi, "ingestSummary">; raw: Pick<RawStore, "save"> },
): Promise<{ duplicate: boolean }> {
  if (!settings.credential) throw new Error("missing credential");
  if (!settings.thread) throw new Error("missing-thread");
  if (!input.approved.trim()) throw new Error("no-turns");
  assertSeparateStores(settings.apiBase, settings.storeUrl);
  const msgId = `${settings.deviceId}:${input.extId}`;
  await deps.raw.save({
    thread: settings.thread,
    layer_id: settings.layerId,
    ext_id: input.extId,
    role: input.role,
    body: input.raw,
    msg_id: msgId,
    device_id: settings.deviceId,
  });
  const pointer = await buildPointer({
    storeId: settings.storeId,
    deviceId: settings.deviceId,
    thread: settings.thread,
    layerId: settings.layerId,
    turns: [{ role: input.role, text: input.raw, extId: input.extId, order: 0, index: 0 }],
    msgIds: [msgId],
  });
  const result = await deps.api.ingestSummary({
    thread: settings.thread,
    summary: input.approved,
    externalId: input.externalId,
    pointer,
    rawBodies: [input.raw],
    lineChars: new TrimmedExtractiveSummarizer().lineChars,
  });
  return { duplicate: result.duplicate };
}
