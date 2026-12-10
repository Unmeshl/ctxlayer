import { CtxApi } from "../api/client";
import { RawStore } from "../raw/client";
import { buildPointer } from "../raw/pointer";
import { assertSeparateStores } from "../shared/settings";
import type { Settings, Turn } from "../shared/types";
import { TrimmedExtractiveSummarizer, type Summarizer } from "./summarizer";

export interface PublishDeps {
  api: CtxApi;
  raw: RawStore;
  summarizer?: Summarizer;
}

export async function publishTurns(settings: Settings, turns: Turn[], deps: PublishDeps): Promise<{ summary: string; externalId: string }> {
  if (!settings.credential) throw new Error("missing credential");
  if (!settings.apiBase) throw new Error("missing-api");
  if (!settings.thread) throw new Error("missing-thread");
  assertSeparateStores(settings.apiBase, settings.storeUrl);
  const ordered = [...turns].filter((t) => t.text.trim()).sort((a, b) => a.order - b.order);
  if (ordered.length === 0) throw new Error("no-turns");

  const msgIds = ordered.map((turn) => `${settings.deviceId}:${turn.extId}`);
  for (let i = 0; i < ordered.length; i++) {
    const turn = ordered[i];
    await deps.raw.save({
      thread: settings.thread,
      layer_id: settings.layerId,
      ext_id: turn.extId,
      role: turn.role,
      body: turn.text,
      msg_id: msgIds[i],
      device_id: settings.deviceId,
    });
  }

  const summarizer = deps.summarizer ?? new TrimmedExtractiveSummarizer();
  const summary = summarizer.summarize(ordered.map((turn) => ({ author: turn.role, body: turn.text })));
  const pointer = await buildPointer({
    storeId: settings.storeId,
    deviceId: settings.deviceId,
    thread: settings.thread,
    layerId: settings.layerId,
    turns: ordered,
    msgIds,
  });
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
