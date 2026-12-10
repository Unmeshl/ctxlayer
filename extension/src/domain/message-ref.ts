import { conversationIdFromUrl, isNewChatPath, normalizeMessageText, stableMessageKey } from "./external-id";

/** The key for one chat element, frozen the first time the page sees it. */
export interface MessageRef {
  key: string;
  siteId: string | null;
  occurrence: number;
}

export interface MessagePeer {
  element: Element;
  text: string;
}

const refs = new WeakMap<Element, MessageRef>();
/** site + path + normalized text → occurrence → the element that holds it. */
const held = new Map<string, Map<number, Element>>();

function groupId(site: string, path: string, text: string): string {
  return [site, path, normalizeMessageText(text)].join("\u001f");
}

function stillHeld(slots: Map<number, Element>, occurrence: number, block: Element): boolean {
  const owner = slots.get(occurrence);
  if (!owner || owner === block) return false;
  return owner.isConnected !== false;
}

/**
 * The only place a message key is built. An id-less element takes its rank among
 * the connected copies of the same text, or the lowest rank no connected element
 * still holds. A later identical message cannot take a key a connected element has.
 * The same element keeps its key when its text grows.
 */
export async function messageRef(
  block: Element,
  input: { site: string; url: string; siteMessageId: string | null; text: string; peers?: MessagePeer[] },
): Promise<MessageRef> {
  const existing = refs.get(block);
  if (existing) return existing;
  const path = conversationIdFromUrl(input.url);
  const siteId = input.siteMessageId?.trim() || null;
  let occurrence = 0;
  if (!siteId) {
    const id = groupId(input.site, path, input.text);
    const slots = held.get(id) ?? new Map<number, Element>();
    held.set(id, slots);
    let rank = 0;
    for (const peer of input.peers ?? []) {
      if (peer.element === block) break;
      if (peer.element.isConnected === false) continue;
      if (normalizeMessageText(peer.text) !== normalizeMessageText(input.text)) continue;
      rank += 1;
    }
    occurrence = rank;
    if (stillHeld(slots, occurrence, block)) {
      occurrence = 0;
      while (stillHeld(slots, occurrence, block)) occurrence += 1;
    }
    slots.set(occurrence, block);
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
  const renamed: [string, Map<number, Element>][] = [];
  for (const [id, slots] of held) {
    const parts = id.split("\u001f");
    if (parts[0] === input.site && parts[1] === input.fromPath) renamed.push([id, slots]);
  }
  for (const [id, slots] of renamed) {
    held.delete(id);
    const parts = id.split("\u001f");
    parts[1] = input.toPath;
    const next = parts.join("\u001f");
    const dest = held.get(next) ?? new Map<number, Element>();
    for (const [occurrence, element] of slots) {
      if (!dest.has(occurrence)) dest.set(occurrence, element);
    }
    held.set(next, dest);
  }
  return moved;
}

/** Test isolation. Does not drop refs already stored on elements. */
export function resetMessageRefCounts(): void {
  held.clear();
}
