import { CtxApi } from "../api/client";
import { RawStore } from "../raw/client";
import type { SaveInput } from "../raw/client";
import type { Settings, Turn } from "../shared/types";
import { TrimmedExtractiveSummarizer, type Summarizer } from "./summarizer";

export interface PublishDeps {
  api: CtxApi;
  raw: RawStore;
  summarizer?: Summarizer;
}

export async function publishTurns(settings: Settings, turns: Turn[], deps: PublishDeps): Promise<{ summary: string; externalId: string }> {
  if (!settings.credential) throw new Error("missing credential");
  if (!settings.serverUrl) throw new Error("missing-api");
  if (!settings.thread) throw new Error("missing-thread");
  const ordered = [...turns].filter((t) => t.text.trim()).sort((a, b) => a.order - b.order);
  if (ordered.length === 0) throw new Error("no-turns");

  const ids: number[] = [];
  let layerId = settings.layerId;
  for (const turn of ordered) {
    const save: SaveInput = {
      thread: settings.thread,
      author: turn.role,
      body: turn.text,
      ext_id: turn.extId,
      scope: settings.scope,
      layer_id: layerId,
    };
    const saved = await deps.raw.save(save);
    if (saved.localId == null) throw new Error("raw-queued");
    if (saved.layerId) layerId = saved.layerId;
    ids.push(saved.localId);
  }

  const summarizer = deps.summarizer ?? new TrimmedExtractiveSummarizer();
  const summary = summarizer.summarize(ordered.map((turn) => ({ author: turn.role, body: turn.text })));
  const pointer = await deps.raw.makePointer(settings.thread, layerId, ids[0], ids[ids.length - 1]);
  const lineChars = summarizer instanceof TrimmedExtractiveSummarizer ? summarizer.lineChars : 160;
  const externalId = `sum:${settings.thread}:${pointer.msg_id_from}:${pointer.msg_id_to}`;
  await deps.api.ingestSummary({
    thread: settings.thread,
    summary,
    externalId,
    pointer,
    rawBodies: ordered.map((t) => t.text),
    lineChars,
  });
  return { summary, externalId };
}
