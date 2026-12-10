import { isNewChatPath, stableMessageKey } from "./external-id";

/**
 * An id-less message is its normalized text inside this conversation.
 * Two copies of that text are one post: a duplicate carries nothing new for the room.
 * A site message id is the key by itself.
 *
 * While an element still holds the job it queued or posted, that job wins over the
 * content key. A reply that grows keeps the job, and the job keeps the text from confirm.
 */

/** The key for one chat element. */
export interface MessageRef {
  key: string;
  siteId: string | null;
}

export interface MessagePeer {
  element: Element;
  text: string;
  siteMessageId?: string | null;
}

const last = new WeakMap<Element, MessageRef>();
/** The job key captured when this element queued or posted. Dies with the element. */
const jobs = new WeakMap<Element, string>();
let pass: WeakMap<Element, MessageRef> | null = null;

/** One mutation pass shares one computation. The next pass computes again. */
export function beginMessagePass(): void {
  pass = new WeakMap();
}

export function endMessagePass(): void {
  pass = null;
}

/**
 * The only place a message key is built.
 * Id-less: site, conversation path, hash of the normalized text.
 */
export async function messageRef(
  block: Element,
  input: { site: string; url: string; siteMessageId: string | null; text: string; peers?: MessagePeer[] },
): Promise<MessageRef> {
  const cached = pass?.get(block);
  if (cached) return cached;
  const peers = [...(input.peers ?? [])];
  if (!peers.some((peer) => peer.element === block)) peers.push({ element: block, text: input.text, siteMessageId: input.siteMessageId });
  for (const peer of peers) {
    if (pass?.has(peer.element)) continue;
    const siteId = peer.siteMessageId?.trim() || null;
    const key = await stableMessageKey({ site: input.site, url: input.url, siteMessageId: siteId, text: peer.text });
    const ref = { key, siteId };
    pass?.set(peer.element, ref);
    last.set(peer.element, ref);
  }
  return pass?.get(block) ?? last.get(block)!;
}

export function readMessageRef(block: Element): MessageRef | null {
  return last.get(block) ?? null;
}

/** Set when this element queues or posts. The next pass still computes the content key separately. */
export function rememberJob(element: Element, jobKey: string): void {
  if (jobKey) jobs.set(element, jobKey);
}

export function rememberedJob(element: Element): string | null {
  return jobs.get(element) ?? null;
}

/**
 * Pill, preview, and both Cancel buttons.
 * The element's own job wins while that key is still live. Otherwise the content key.
 */
export function resolveMessageKey(element: Element, contentKey: string, liveKeys?: ReadonlySet<string>): string {
  const pointed = jobs.get(element);
  if (!pointed) return contentKey;
  if (liveKeys && !liveKeys.has(pointed)) return contentKey;
  return pointed;
}

/** Rewrite the conversation path inside an id-less key. A site-id key has no path. */
export function shiftConversationKey(key: string, site: string, fromPath: string, toPath: string): string {
  const parts = key.split("\u001f");
  if (parts.length < 3 || parts[0] !== site || parts[1] !== fromPath) return key;
  parts[1] = toPath;
  return parts.join("\u001f");
}

/** Same moment the service worker moves live id-less jobs off a new-chat path. */
export function rekeyMessageRefs(
  blocks: Element[],
  input: { site: string; fromPath: string; toPath: string },
): number {
  if (!isNewChatPath(input.fromPath) || isNewChatPath(input.toPath) || input.fromPath === input.toPath) return 0;
  let moved = 0;
  for (const block of blocks) {
    const ref = last.get(block);
    if (!ref || ref.siteId) continue;
    const next = shiftConversationKey(ref.key, input.site, input.fromPath, input.toPath);
    if (next === ref.key) continue;
    ref.key = next;
    const pointed = jobs.get(block);
    if (pointed) jobs.set(block, shiftConversationKey(pointed, input.site, input.fromPath, input.toPath));
    moved += 1;
  }
  return moved;
}

/** Test isolation. The next pass computes from the text again. Job pointers stay on their elements. */
export function resetMessageRefCounts(): void {
  pass = null;
}
