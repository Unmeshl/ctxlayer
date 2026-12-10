import { conversationIdFromUrl, isNewChatPath, normalizeMessageText, stableMessageKey } from "./external-id";

/** The key for one chat element, frozen the first time the page sees it. */
export interface MessageRef {
  key: string;
  siteId: string | null;
  occurrence: number;
}

const refs = new WeakMap<Element, MessageRef>();
const counts = new Map<string, number>();

function countId(site: string, path: string, text: string): string {
  return [site, path, normalizeMessageText(text)].join("\u001f");
}

/**
 * The only place a message key is built. The first call for an element freezes
 * the occurrence. Later calls, including after the text grows, return that same ref.
 */
export async function messageRef(
  block: Element,
  input: { site: string; url: string; siteMessageId: string | null; text: string },
): Promise<MessageRef> {
  const existing = refs.get(block);
  if (existing) return existing;
  const path = conversationIdFromUrl(input.url);
  const siteId = input.siteMessageId?.trim() || null;
  let occurrence = 0;
  if (!siteId) {
    const id = countId(input.site, path, input.text);
    occurrence = counts.get(id) ?? 0;
    counts.set(id, occurrence + 1);
  }
  const key = await stableMessageKey({
    site: input.site,
    url: input.url,
    siteMessageId: siteId,
    text: input.text,
    occurrence,
  });
  const ref: MessageRef = { key, siteId, occurrence };
  refs.set(block, ref);
  return ref;
}

export function readMessageRef(block: Element): MessageRef | null {
  return refs.get(block) ?? null;
}

/** Same moment the service worker moves live id-less jobs off a new-chat path. */
export function rekeyMessageRefs(
  blocks: Element[],
  input: { site: string; fromPath: string; toPath: string },
): number {
  if (!isNewChatPath(input.fromPath) || isNewChatPath(input.toPath) || input.fromPath === input.toPath) return 0;
  let moved = 0;
  for (const block of blocks) {
    const ref = refs.get(block);
    if (!ref || ref.siteId) continue;
    const parts = ref.key.split("\u001f");
    if (parts.length < 4 || parts[0] !== input.site || parts[1] !== input.fromPath) continue;
    parts[1] = input.toPath;
    ref.key = parts.join("\u001f");
    moved += 1;
  }
  const renamed: [string, number][] = [];
  for (const [id, count] of counts) {
    const parts = id.split("\u001f");
    if (parts[0] === input.site && parts[1] === input.fromPath) renamed.push([id, count]);
  }
  for (const [id, count] of renamed) {
    counts.delete(id);
    const parts = id.split("\u001f");
    parts[1] = input.toPath;
    const next = parts.join("\u001f");
    counts.set(next, Math.max(counts.get(next) ?? 0, count));
  }
  return moved;
}

/** Test isolation. Does not drop refs already stored on elements. */
export function resetMessageRefCounts(): void {
  counts.clear();
}
