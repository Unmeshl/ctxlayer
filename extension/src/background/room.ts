import { CtxApi } from "../api/client";
import type { ContextSlice, Settings, SiteId } from "../shared/types";

export const ALARM_NAME = "ctxlayer-has-new";

export function formatRoomContext(slice: ContextSlice): string {
  const lines: string[] = [];
  if (slice.summary) lines.push(slice.summary);
  for (const message of slice.messages) {
    lines.push(`${message.author}: ${message.body}`);
  }
  return lines.join("\n");
}

export async function pullRoom(settings: Settings, api: CtxApi): Promise<{ count: number; text: string; lastId: number; version: number } | null> {
  if (!settings.credential || !settings.serverUrl || !settings.thread) return null;
  const gate = await api.hasNew(settings.thread);
  if (!gate.count) return null;
  const slice = await api.context(settings.thread, true);
  return {
    count: gate.count,
    text: formatRoomContext(slice),
    lastId: slice.last_id,
    version: slice.version,
  };
}

export function siteFromUrl(url: string): SiteId | null {
  try {
    const host = new URL(url).hostname;
    if (host === "claude.ai") return "claude";
    if (host === "chatgpt.com") return "chatgpt";
    if (host === "grok.com") return "grok";
    return null;
  } catch {
    return null;
  }
}
